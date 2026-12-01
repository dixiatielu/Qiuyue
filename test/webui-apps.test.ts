import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { loadConfig, resolveDefaultGalleryDirectory } from '../src/config.js';
import { WebUi } from '../src/webui/server.js';
import { AppManager } from '../src/app-manager.js';
import { AppRegistry } from '../src/app-registry.js';
import { AppHost } from '../src/app-host.js';
import { createBuiltinAppRegistrations } from '../src/apps/index.js';
import { createTools } from '../src/tools.js';
import { contextIdentity } from '../src/brain.js';
import { LifeRuntime } from '../src/runtime.js';
import { Store } from '../src/store.js';
import { handleControl, serveControl } from '../src/control.js';

const token = 'apps-phase5-test-token-0123456789';
const packagesDir = fileURLToPath(new URL('../packages/', import.meta.url));

type CallFn = (
  path: string,
  init?: { method?: string; body?: unknown; headers?: Record<string, string> },
) => Promise<{ status: number; body: any }>;

async function withAppsPage(
  work: (ctx: { call: CallFn; dir: string; port: number; configPath: string }) => Promise<void>,
  configMutator?: (base: Record<string, any>) => Record<string, any>,
) {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-webui-apps-'));
  const base = JSON.parse(readFileSync(new URL('../config.example.json', import.meta.url), 'utf8'));
  writeFileSync(join(dir, base.personaFile), 'Qiuyue, a thoughtful digital life.\n');
  const finalConfig = configMutator ? configMutator(base) : base;
  const configPath = join(dir, 'config.json');
  writeFileSync(configPath, JSON.stringify(finalConfig, null, 2) + '\n');
  writeFileSync(
    join(dir, 'credentials.json'),
    JSON.stringify({
      version: 1,
      credentials: {
        MODEL_API_KEY: 'sk-model-secret-value-9999',
        SNOWLUMA_TOKEN: 'snowluma-raw-secret-token-7777',
        BILIBILI_COOKIE: 'SESSDATA=raw-secret-bili-cookie-8888',
      },
      changes: [],
    }),
  );
  const app = new WebUi(configPath, token, WebUi.paths(configPath));
  const server = await app.listen('127.0.0.1', 0);
  const port = (server.address() as AddressInfo).port;
  const call: CallFn = async (path, init = {}) => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: init.method ?? 'GET',
      redirect: 'manual',
      headers: {
        Authorization: `Bearer ${token}`,
        ...(init.method && init.method !== 'GET' ? { 'Content-Type': 'application/json' } : {}),
        ...init.headers,
      },
      body: init.body === undefined ? (init.method && init.method !== 'GET' ? '{}' : undefined) : JSON.stringify(init.body),
    });
    const text = await response.text();
    let body: unknown = text;
    try { body = JSON.parse(text); } catch { /* HTML or plain text */ }
    return { status: response.status, body };
  };
  try {
    await work({ call, dir, port, configPath });
  } finally {
    app.close();
    server.closeAllConnections();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

function installExternalPackage(dir: string, appId: string, poison = true) {
  const dest = join(dir, 'apps', appId);
  mkdirSync(dest, { recursive: true });
  copyFileSync(join(packagesDir, appId, 'app.json'), join(dest, 'app.json'));
  copyFileSync(join(packagesDir, appId, 'catalog.json'), join(dest, 'catalog.json'));
  if (poison) {
    writeFileSync(
      join(dest, 'index.mjs'),
      `throw new Error("ADR-0020 violation: WebUI must never execute ${appId}/index.mjs");\n`,
    );
  }
}

test('GET /api/apps lists built-in + external templates and instances without executing external code (ADR-0020)', () => withAppsPage(async ({ call, dir }) => {
  // Install real external packages with poison index.mjs + one broken external app
  installExternalPackage(dir, 'bilibili', true);
  installExternalPackage(dir, 'voice-tts', true);
  mkdirSync(join(dir, 'apps/corrupt-app'), { recursive: true });
  writeFileSync(join(dir, 'apps/corrupt-app/app.json'), '{not-valid-json');
  writeFileSync(join(dir, 'apps/corrupt-app/index.mjs'), 'throw new Error("must never execute");');

  const res = await call('/api/apps');
  assert.equal(res.status, 200);
  const body = res.body;
  const serialized = JSON.stringify(body);
  // ADR-0003 / ADR-0020: raw credential secrets must NEVER appear in API output
  assert.ok(!serialized.includes('snowluma-raw-secret-token-7777'));
  assert.ok(!serialized.includes('SESSDATA=raw-secret-bili-cookie-8888'));
  assert.ok(!serialized.includes('sk-model-secret-value-9999'));

  assert.equal(body.daemonRunning, false);
  assert.equal(body.appsDirectory, join(dir, 'apps'));
  assert.equal(body.appsDataDirectory, join(dir, 'data/apps'));
  assert.equal(body.appReloadTimeoutMs, 120_000);
  assert.ok(typeof body.configHash === 'string' && body.configHash.length === 64);

  // Templates include all 7 built-ins + 2 valid external apps
  const templateIds = body.templates.map((tpl: any) => tpl.id);
  for (const id of ['snowluma', 'telegram', 'discord', 'drawing', 'gallery', 'web-reader', 'web-search', 'bilibili', 'voice-tts']) {
    assert.ok(templateIds.includes(id), `template ${id} discovered`);
  }
  const biliTpl = body.templates.find((tpl: any) => tpl.id === 'bilibili');
  assert.equal(biliTpl.origin, 'external');
  assert.equal(biliTpl.category, 'social');
  assert.equal(biliTpl.hasCatalog, true);
  assert.equal(biliTpl.catalogActionCount, 7);
  assert.equal(biliTpl.catalogSource?.name, 'Bilibili App');
  assert.equal(biliTpl.traits.multiInstance, true);
  assert.equal(biliTpl.traits.reload, 'hot');

  // Discovery diagnostic isolates broken external app without breaking healthy apps
  assert.ok(body.diagnostics.some((d: any) => d.id === 'corrupt-app' && d.origin === 'external'));

  // Configured instances + auto-enabled unconfigured singletons (`gallery` omitted below!)
  const qq = body.instances.find((i: any) => i.instanceId === 'qq_main');
  assert.equal(qq.appId, 'snowluma');
  assert.equal(qq.origin, 'builtin');
  assert.equal(qq.category, 'chat');
  assert.equal(qq.enabled, true);
  assert.equal(qq.essential, true);
  assert.deepEqual(qq.account, { platform: 'qq', accountId: '123456789' });
  assert.equal(qq.tokenEnv, 'SNOWLUMA_TOKEN');
  assert.equal(qq.tokenStatus.set, true);
  assert.equal(qq.tokenStatus.source, 'file');
  assert.equal(qq.tokenStatus.maskedValue, '••••7777');
  assert.equal(qq.reloadMode, 'restart');
  assert.equal(qq.restartRequired, true);
  assert.equal(qq.state, 'stopped');
  assert.equal(qq.hasCatalog, true);
  assert.ok(qq.toolCount > 0);

  // Unconfigured defaultEnabled singleton (`gallery`) automatically surfaces in instances!
  const gallery = body.instances.find((i: any) => i.instanceId === 'gallery');
  assert.ok(gallery, 'auto-enabled unconfigured singleton gallery must appear');
  assert.equal(gallery.configured, false);
  assert.equal(gallery.autoEnabled, true);
  assert.equal(gallery.enabled, true);
  assert.equal(gallery.reloadMode, 'hot');

  // Frontend asset integrity: apps.js served, legacy plugins.js returns 404
  assert.equal((await call('/app/pages/apps.js')).status, 200);
  assert.equal((await call('/app/pages/apps.js', { headers: { Authorization: '' } })).status, 401);
  assert.equal((await call('/app/pages/plugins.js')).status, 404);
}, base => {
  const next = structuredClone(base);
  delete next.apps.gallery; // verify auto-enabled default singleton discovery
  return next;
}));

test('GET /api/apps/:appId/catalog uniformly serves snowluma, telegram, discord, and external apps (bilibili)', () => withAppsPage(async ({ call, dir }) => {
  installExternalPackage(dir, 'bilibili', true);
  installExternalPackage(dir, 'xiaohongshu', true);

  // Built-in: snowluma
  const qq = await call('/api/apps/snowluma/catalog');
  assert.equal(qq.status, 200);
  assert.ok(qq.body.source?.name);
  assert.ok(Array.isArray(qq.body.actions) && qq.body.actions.some((a: any) => a.name === 'send_group_msg'));
  assert.ok(Array.isArray(qq.body.frequent) && qq.body.frequent.includes('send_group_msg'));

  // Built-in: telegram
  const tg = await call('/api/apps/telegram/catalog');
  assert.equal(tg.status, 200);
  assert.ok(Array.isArray(tg.body.actions) && tg.body.actions.some((a: any) => a.name === 'sendMessage'));

  // Built-in: discord
  const dc = await call('/api/apps/discord/catalog');
  assert.equal(dc.status, 200);
  assert.equal(dc.body.source?.name, 'Discord REST API');
  assert.ok(Array.isArray(dc.body.actions) && dc.body.actions.some((a: any) => a.name === 'createMessage'));

  // External: bilibili (with poison index.mjs!)
  const bili = await call('/api/apps/bilibili/catalog');
  assert.equal(bili.status, 200);
  assert.equal(bili.body.source?.name, 'Bilibili App');
  assert.deepEqual(
    bili.body.actions.map((a: any) => a.name),
    ['browse', 'following', 'read', 'history', 'keep', 'like', 'share'],
  );

  // External: xiaohongshu (with poison index.mjs!)
  const xhs = await call('/api/apps/xiaohongshu/catalog');
  assert.equal(xhs.status, 200);
  assert.ok(xhs.body.actions.some((a: any) => a.name === 'share'));

  // Clean 404 for unknown app or built-in without catalog
  assert.equal((await call('/api/apps/nonexistent/catalog')).status, 404);
  assert.equal((await call('/api/apps/gallery/catalog')).status, 404);
  assert.equal((await call('/api/apps/drawing/catalog')).status, 404);
}));

test('instance CRUD endpoints create, update (permissions & snowluma.features), validate, and delete multi-instance apps', () => withAppsPage(async ({ call, dir, configPath }) => {
  installExternalPackage(dir, 'bilibili', true);

  // Auth / CSRF / Content-Type checks
  assert.equal((await call('/api/apps/instances', { method: 'POST', body: { instanceId: 'bili_main', app: 'bilibili' }, headers: { Authorization: '' } })).status, 401);
  assert.equal((await call('/api/apps/instances', { method: 'POST', body: { instanceId: 'bili_main', app: 'bilibili' }, headers: { Origin: 'http://evil.example' } })).status, 403);
  assert.equal((await call('/api/apps/instances', { method: 'POST', body: { instanceId: 'bili_main', app: 'bilibili' }, headers: { 'Content-Type': 'text/plain' } })).status, 415);

  let appsRes = await call('/api/apps');
  let configHash = appsRes.body.configHash;

  // Reject invalid instance IDs (`__`, `all`, bad pattern)
  assert.equal((await call('/api/apps/instances', { method: 'POST', body: { instanceId: 'bili__bad', app: 'bilibili', hash: configHash } })).status, 400);
  assert.equal((await call('/api/apps/instances', { method: 'POST', body: { instanceId: 'all', app: 'bilibili', hash: configHash } })).status, 400);
  assert.equal((await call('/api/apps/instances', { method: 'POST', body: { instanceId: 'BadCase', app: 'bilibili', hash: configHash } })).status, 400);

  // Create external multi-instance app `bili_main` with accountId, tokenEnv, tools.deny, and settings
  const createdBili = await call('/api/apps/instances', {
    method: 'POST',
    body: {
      instanceId: 'bili_main',
      app: 'bilibili',
      enabled: true,
      accountId: '2334455',
      tokenEnv: 'BILIBILI_COOKIE',
      tools: { allow: '*', deny: ['like'] },
      settings: { requestsPerDay: 90, favoriteFolderId: 0 },
      hash: configHash,
    },
  });
  assert.equal(createdBili.status, 200);
  assert.equal(createdBili.body.instanceId, 'bili_main');
  assert.equal(createdBili.body.reloadMode, 'hot');
  assert.equal(createdBili.body.restartRequired, false);
  configHash = createdBili.body.hash;

  // Reject duplicate instance ID with 409
  assert.equal((await call('/api/apps/instances', {
    method: 'POST',
    body: { instanceId: 'bili_main', app: 'bilibili', hash: configHash },
  })).status, 409);

  // Reject duplicate `${platform}:${accountId}` across two instances (ADR-0031)
  const dupAccount = await call('/api/apps/instances', {
    method: 'POST',
    body: {
      instanceId: 'bili_alt',
      app: 'bilibili',
      enabled: true,
      accountId: '2334455',
      tokenEnv: 'BILIBILI_ALT_COOKIE',
      hash: configHash,
    },
  });
  assert.equal(dupAccount.status, 400);
  assert.match(dupAccount.body.error, /Duplicate platform account/);

  // Create a second distinct Bilibili account `bili_alt`
  const createdAlt = await call('/api/apps/instances', {
    method: 'POST',
    body: {
      instanceId: 'bili_alt',
      app: 'bilibili',
      enabled: true,
      accountId: '9988776',
      tokenEnv: 'BILIBILI_ALT_COOKIE',
      tools: { allow: ['browse', 'read', 'history'], deny: [] },
      settings: { requestsPerDay: 45 },
      hash: configHash,
    },
  });
  assert.equal(createdAlt.status, 200);
  configHash = createdAlt.body.hash;

  // Reject unknown catalog operation in tools.deny
  const badToolPerm = await call('/api/apps/instances/bili_main', {
    method: 'PUT',
    body: { tools: { allow: '*', deny: ['nonexistent_op'] }, hash: configHash },
  });
  assert.equal(badToolPerm.status, 400);
  assert.match(badToolPerm.body.error, /Unknown operation/);

  // Update `qq_main` with `settings.features` toggles & `tools.deny` (preserving other settings!)
  const updatedQq = await call('/api/apps/instances/qq_main', {
    method: 'PUT',
    body: {
      tools: { allow: '*', deny: ['send_poke', 'delete_msg'] },
      settings: {
        url: 'ws://127.0.0.1:3001',
        groups: [123456789, 987654321],
        maxStreamBytes: 32000000,
        features: { stickers: true, faces: false, qzoneShare: false },
      },
      hash: configHash,
    },
  });
  assert.equal(updatedQq.status, 200);
  assert.equal(updatedQq.body.restartRequired, true);
  assert.deepEqual(updatedQq.body.instance.settings.features, { stickers: true, faces: false, qzoneShare: false });
  assert.deepEqual(updatedQq.body.instance.tools.deny, ['delete_msg', 'send_poke']);
  configHash = updatedQq.body.hash;

  // Update `discord_main` with valid 64-bit Snowflake & tool allowlist
  const updatedDiscord = await call('/api/apps/instances/discord_main', {
    method: 'PUT',
    body: {
      enabled: true,
      accountId: '1234567890123456789',
      tools: { allow: ['getChannelMessages', 'createMessage'], deny: [] },
      hash: configHash,
    },
  });
  assert.equal(updatedDiscord.status, 200);
  assert.deepEqual(updatedDiscord.body.instance.tools, { allow: ['createMessage', 'getChannelMessages'], deny: [] });
  configHash = updatedDiscord.body.hash;

  // Stale hash refused with 409
  const stale = await call('/api/apps/instances/bili_main', {
    method: 'PUT',
    body: { enabled: false, hash: '0'.repeat(64) },
  });
  assert.equal(stale.status, 409);

  // Singleton cannot be deleted (must be disabled instead)
  const delSingleton = await call('/api/apps/instances/gallery', {
    method: 'DELETE',
    body: { hash: configHash },
  });
  assert.equal(delSingleton.status, 400);
  assert.match(delSingleton.body.error, /Singleton/);

  // Delete multi-instance entry `bili_alt` cleanly
  const deleted = await call('/api/apps/instances/bili_alt', {
    method: 'DELETE',
    body: { hash: configHash },
  });
  assert.equal(deleted.status, 200);
  assert.equal(deleted.body.deleted, true);

  // Verify config on disk loads cleanly and reflects all edits
  const reloadedCfg = loadConfig(configPath);
  assert.ok(reloadedCfg.apps.bili_main);
  assert.equal(reloadedCfg.apps.bili_alt, undefined);
  assert.deepEqual(reloadedCfg.apps.qq_main!.settings.features, { stickers: true, faces: false, qzoneShare: false });
  assert.deepEqual(reloadedCfg.apps.qq_main!.tools.deny, ['delete_msg', 'send_poke']);

  // Verify GET /api/apps reflects static toolNames & allowedOperationCount for external bili_main
  appsRes = await call('/api/apps');
  const biliView = appsRes.body.instances.find((i: any) => i.instanceId === 'bili_main');
  assert.equal(biliView.allowedOperationCount, 6);
  assert.equal(biliView.catalogActionCount, 7);
  assert.ok(biliView.toolNames.includes('bili_main__read'));
  assert.ok(!biliView.toolNames.includes('bili_main__like'));
}));

test('POST /api/apps/reload enforces offline 409 and returns structured hot vs restartRequired results', () => withAppsPage(async ({ call, dir, configPath }) => {
  // Offline daemon -> 409
  const offline = await call('/api/apps/reload', { method: 'POST', body: { target: 'all' } });
  assert.equal(offline.status, 409);

  // Install a hot-reloadable external app (`pulse`)
  mkdirSync(join(dir, 'apps/pulse'), { recursive: true });
  writeFileSync(join(dir, 'apps/pulse/app.json'), JSON.stringify({
    id: 'pulse',
    apiVersion: 3,
    name: 'Pulse',
    version: '1.0.0',
    category: 'utility',
    defaultEnabled: true,
    traits: { multiInstance: false, reload: 'hot', essential: false },
  }));
  writeFileSync(join(dir, 'apps/pulse/index.mjs'), `export default {
    id: 'pulse',
    apiVersion: 3,
    setup(ctx) {
      ctx.tool({
        name: 'pulse_ping',
        description: 'Ping',
        parameters: { type: 'object', properties: {} },
        readOnly: true,
        execute: () => ({ ok: true }),
      });
    },
  };`);

  const cfg = loadConfig(configPath);
  const store = new Store(cfg.database);
  const host = new AppHost();
  const social = { execute: async () => ({}) };
  const registry = new AppRegistry({
    appsDirectory: cfg.appsDirectory,
    builtins: createBuiltinAppRegistrations({
      store,
      host,
      snowluma: { social },
      embedding: cfg.embedding,
      defaultGalleryDir: () => resolveDefaultGalleryDirectory(cfg),
      timeZone: cfg.timeZone,
      actionsPerHour: cfg.limits.actionsPerHour,
    }),
  });
  const thought = { generation: 0, sources: new Set<string>(), triggers: new Set<string>(), lifeOnly: false };
  const tools = createTools(cfg, store, () => thought, undefined, host);
  let identity = contextIdentity(cfg, tools);
  const brain = { thought, streaming: false, run: async () => {}, review: async () => {}, steer: async () => false, consolidate: async () => {}, abort: () => {} };
  const runtime = new LifeRuntime(cfg, store, brain, brain);
  const manager = new AppManager({
    config: cfg,
    registry,
    host,
    store,
    readConfig: () => loadConfig(configPath),
  });
  manager.connect(
    runtime,
    () => { const next = contextIdentity(cfg, tools), changed = next !== identity; identity = next; return changed; },
  );
  const controlServer = await serveControl(cfg.socket, req => handleControl(store, req, runtime, manager));
  try {
    await manager.start();

    // 1. Live daemon status surfaced in GET /api/apps
    const liveList = await call('/api/apps');
    assert.equal(liveList.body.daemonRunning, true);
    const livePulse = liveList.body.instances.find((i: any) => i.instanceId === 'pulse');
    assert.equal(livePulse.state, 'running');
    assert.equal(livePulse.reloadMode, 'hot');

    // 2. Restart-required app (`qq_main`) refuses hot reload with structured restart_required result
    const qqReload = await call('/api/apps/reload', { method: 'POST', body: { target: 'qq_main' } });
    assert.equal(qqReload.status, 200);
    assert.equal(qqReload.body.status, 'restart_required');
    assert.equal(qqReload.body.restartRequired, true);
    assert.deepEqual(qqReload.body.skippedRestartRequired, ['qq_main']);
    assert.ok(qqReload.body.results.some((r: any) => r.instanceId === 'qq_main' && r.status === 'restart_required'));

    // 3. Modify both `pulse` (hot) and `qq_main` (restart) in config, then reload target: 'all'
    const upd1 = await call('/api/apps/instances/pulse', {
      method: 'PUT',
      body: { enabled: false, hash: liveList.body.configHash },
    });
    assert.equal(upd1.status, 200);
    const upd2 = await call('/api/apps/instances/qq_main', {
      method: 'PUT',
      body: { tools: { allow: '*', deny: ['send_poke'] }, hash: upd1.body.hash },
    });
    assert.equal(upd2.status, 200);

    const allReload = await call('/api/apps/reload', { method: 'POST', body: {} });
    assert.equal(allReload.status, 200);
    assert.equal(allReload.body.target, 'all');
    assert.equal(allReload.body.status, 'done');
    assert.ok(allReload.body.reloaded.includes('pulse'));
    assert.ok(allReload.body.skippedRestartRequired.includes('qq_main'));
    assert.ok(allReload.body.results.some((r: any) => r.instanceId === 'pulse' && r.status === 'reloaded'));
    assert.ok(allReload.body.results.some((r: any) => r.instanceId === 'qq_main' && r.status === 'restart_required'));
  } finally {
    await manager.stop();
    await runtime.stop();
    controlServer.closeClients();
    await new Promise<void>(resolve => controlServer.close(() => resolve()));
    store.close();
  }
}));

test('GET /api/secrets auto-discovers credentials across built-in and external multi-instance apps without revealing secrets', () => withAppsPage(async ({ call, dir }) => {
  installExternalPackage(dir, 'bilibili', true);
  installExternalPackage(dir, 'voice-tts', true);

  let hash = (await call('/api/apps')).body.configHash;
  const bili1 = await call('/api/apps/instances', {
    method: 'POST',
    body: { instanceId: 'bili_main', app: 'bilibili', enabled: true, accountId: '1001', tokenEnv: 'BILIBILI_COOKIE', hash },
  });
  assert.equal(bili1.status, 200);
  hash = bili1.body.hash;

  const bili2 = await call('/api/apps/instances', {
    method: 'POST',
    body: { instanceId: 'bili_alt', app: 'bilibili', enabled: true, accountId: '1002', tokenEnv: 'BILIBILI_ALT_COOKIE', hash },
  });
  assert.equal(bili2.status, 200);
  hash = bili2.body.hash;

  const voice = await call('/api/apps/instances', {
    method: 'POST',
    body: { instanceId: 'voice_main', app: 'voice-tts', enabled: true, tokenEnv: 'MY_VOICE_TOKEN', hash },
  });
  assert.equal(voice.status, 200);

  const secretsRes = await call('/api/secrets');
  assert.equal(secretsRes.status, 200);
  const rawJson = JSON.stringify(secretsRes.body);
  assert.ok(!rawJson.includes('snowluma-raw-secret-token-7777'));
  assert.ok(!rawJson.includes('SESSDATA=raw-secret-bili-cookie-8888'));

  const byName = new Map<string, any>(secretsRes.body.entries.map((entry: any) => [entry.name, entry]));
  // Built-in apps
  assert.ok(byName.get('SNOWLUMA_TOKEN')?.usedBy.includes('app:qq_main'));
  assert.equal(byName.get('SNOWLUMA_TOKEN')?.set, true);
  assert.equal(byName.get('SNOWLUMA_TOKEN')?.value, '••••7777');
  assert.ok(byName.get('TELEGRAM_BOT_TOKEN')?.usedBy.includes('app:telegram_main'));
  assert.ok(byName.get('DISCORD_BOT_TOKEN')?.usedBy.includes('app:discord_main'));
  assert.ok(byName.get('DEEPSEEK_API_KEY')?.usedBy.includes('app:web-search'));

  // External multi-instance apps
  assert.ok(byName.get('BILIBILI_COOKIE')?.usedBy.includes('app:bili_main'));
  assert.equal(byName.get('BILIBILI_COOKIE')?.set, true);
  assert.ok(byName.get('BILIBILI_COOKIE')?.appRefs.some((r: any) => r.instanceId === 'bili_main' && r.origin === 'external'));
  assert.ok(byName.get('BILIBILI_ALT_COOKIE')?.usedBy.includes('app:bili_alt'));
  assert.equal(byName.get('BILIBILI_ALT_COOKIE')?.set, false);
  assert.ok(byName.get('MY_VOICE_TOKEN')?.usedBy.includes('app:voice_main'));
  assert.ok(byName.get('VOICE_TTS_API_KEY')?.usedBy.includes('app:voice_main'));
}));

test('AppsPage, ConfigPage, and ModelsPage render cleanly in both English and Chinese against live WebUI APIs', () => withAppsPage(async ({ call, dir, port }) => {
  installExternalPackage(dir, 'bilibili', true);
  const hash = (await call('/api/apps')).body.configHash;
  const created = await call('/api/apps/instances', {
    method: 'POST',
    body: {
      instanceId: 'bili_main',
      app: 'bilibili',
      enabled: true,
      accountId: '554433',
      tokenEnv: 'BILIBILI_COOKIE',
      tools: { allow: '*', deny: ['like'] },
      hash,
    },
  });
  assert.equal(created.status, 200);

  const { parseHTML } = await import('linkedom');
  const { render } = await import('preact');
  const prevGlobals = {
    window: (globalThis as any).window,
    document: (globalThis as any).document,
    location: (globalThis as any).location,
    fetch: globalThis.fetch,
    addEventListener: (globalThis as any).addEventListener,
    removeEventListener: (globalThis as any).removeEventListener,
    history: (globalThis as any).history,
  };
  const baseFetch = globalThis.fetch;

  const { window, document } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
  const listeners = new Map<string, Set<(...args: any[]) => void>>();
  (globalThis as any).window = window;
  (globalThis as any).document = document;
  (globalThis as any).location = { hash: '#/apps', reload() {} };
  (globalThis as any).history = { replaceState() {} };
  (globalThis as any).addEventListener = (type: string, fn: (...args: any[]) => void) => {
    if (!listeners.has(type)) listeners.set(type, new Set());
    listeners.get(type)!.add(fn);
  };
  (globalThis as any).removeEventListener = (type: string, fn: (...args: any[]) => void) => {
    listeners.get(type)?.delete(fn);
  };
  globalThis.fetch = ((input: any, init?: any) => {
    const url = typeof input === 'string' && input.startsWith('/') ? `http://127.0.0.1:${port}${input}` : input;
    return baseFetch(url, {
      ...init,
      headers: { Authorization: `Bearer ${token}`, ...(init?.headers ?? {}) },
    });
  }) as typeof fetch;

  const waitUntil = async (predicate: () => boolean, label: string, timeoutMs = 3000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (predicate()) return;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.ok(predicate(), `Timed out waiting for: ${label}\nHTML: ${document.getElementById('root')?.innerHTML.slice(0, 600)}`);
  };

  try {
    const lib = await import('../src/webui/public/lib.js' as any);
    const { AppsPage } = await import('../src/webui/public/pages/apps.js' as any);
    const { ConfigPage } = await import('../src/webui/public/pages/config.js' as any);
    const { ModelsPage } = await import('../src/webui/public/pages/models.js' as any);
    const root = document.getElementById('root')!;

    for (const lang of ['en', 'zh'] as const) {
      lib.setLang(lang);

      // 1. Render AppsPage & verify cards, category bar, templates, and modals
      render(lib.html`<${AppsPage} />`, root);
      await waitUntil(() => root.innerHTML.includes('qq_main'), `${lang}: qq_main card rendered`);
      const htmlText = root.innerHTML;
      assert.ok(htmlText.includes('telegram_main'), `${lang}: telegram_main card rendered`);
      assert.ok(htmlText.includes('discord_main'), `${lang}: discord_main card rendered`);
      assert.ok(htmlText.includes('bili_main'), `${lang}: external bili_main card rendered`);
      assert.ok(htmlText.includes(lang === 'zh' ? '应用与账号' : 'Apps &amp; accounts'), `${lang}: page heading`);
      assert.ok(htmlText.includes(lang === 'zh' ? '线上生活' : 'Social'), `${lang}: social category filter`);
      assert.ok(htmlText.includes(lang === 'zh' ? '可用应用模板' : 'Available App Templates'), `${lang}: templates section`);

      // Verify Tool permissions buttons render for all 4 catalog-bearing instances (QQ, Telegram, Discord, Bilibili)
      const permLabel = lang === 'zh' ? '接口权限' : 'Tool permissions';
      const permButtons = [...root.querySelectorAll('button')].filter((b: any) => b.textContent.includes(permLabel));
      assert.equal(permButtons.length, 4, `${lang}: Tool permissions button rendered for qq_main, telegram_main, discord_main, bili_main`);

      // Open universal Tool permissions modal for external `bili_main`
      const biliCard = [...root.querySelectorAll('.app-card')].find((el: any) => el.textContent.includes('bili_main')) as any;
      assert.ok(biliCard, `${lang}: found bili_main card`);
      const biliPermBtn = [...biliCard.querySelectorAll('button')].find((b: any) => b.textContent.includes(permLabel)) as any;
      assert.ok(biliPermBtn);
      biliPermBtn.click();
      await waitUntil(() => root.innerHTML.includes('bili_main__read'), `${lang}: external bilibili catalog operations rendered`);
      assert.ok(root.innerHTML.includes('Bilibili App'), `${lang}: catalog source provenance rendered`);

      // Close permissions modal, then open Edit settings on `qq_main` to verify snowluma.settings.features toggles!
      const closeBtn = root.querySelector('.modal button[aria-label]') as any;
      closeBtn?.click();
      await waitUntil(() => !root.querySelector('.modal'), `${lang}: permissions modal closed`);

      const qqCard = [...root.querySelectorAll('.app-card')].find((el: any) => el.textContent.includes('qq_main')) as any;
      assert.ok(qqCard, `${lang}: found qq_main card`);
      const editLabel = lang === 'zh' ? '配置' : 'Edit settings';
      const qqEditBtn = [...qqCard.querySelectorAll('button')].find((b: any) => b.textContent.includes(editLabel)) as any;
      assert.ok(qqEditBtn, `${lang}: found qq_main edit button`);
      qqEditBtn.click();
      await waitUntil(() => root.innerHTML.includes(lang === 'zh' ? 'QQ 伴生能力' : 'QQ Companion Features'), `${lang}: snowluma features fieldset rendered`);
      assert.ok(root.innerHTML.includes(lang === 'zh' ? '收藏表情' : 'Stickers'), `${lang}: stickers toggle rendered`);
      assert.ok(root.innerHTML.includes(lang === 'zh' ? 'QQ 空间分享' : 'Qzone Share'), `${lang}: qzoneShare toggle rendered`);

      // Close edit modal, open "+ Add instance" wizard
      (root.querySelector('.modal button[aria-label]') as any)?.click();
      await waitUntil(() => !root.querySelector('.modal'), `${lang}: edit modal closed`);
      const addLabel = lang === 'zh' ? '添加实例' : 'Add instance';
      const addBtn = [...root.querySelectorAll('.page-head button')].find((b: any) => b.textContent.includes(addLabel)) as any;
      assert.ok(addBtn, `${lang}: found Add instance button`);
      addBtn.click();
      await waitUntil(() => root.innerHTML.includes('add-instance-id'), `${lang}: Add Instance wizard rendered`);
      assert.ok(root.innerHTML.includes('bilibili'), `${lang}: external bilibili template selectable in Add Instance wizard`);

      // Unmount AppsPage cleanly (clears polling interval)
      render(null, root);
      await waitUntil(() => root.innerHTML === '', `${lang}: AppsPage unmounted`);

      // 2. Render ConfigPage & verify callout + appsDirectory + no legacy adapters JSON field
      render(lib.html`<${ConfigPage} />`, root);
      await waitUntil(() => root.innerHTML.includes('field-appsDirectory'), `${lang}: ConfigPage loaded`);
      assert.ok(root.innerHTML.includes('#/apps'), `${lang}: ConfigPage links to #/apps`);
      assert.ok(root.innerHTML.includes('field-appsDataDirectory'), `${lang}: appsDataDirectory field rendered`);
      assert.ok(root.innerHTML.includes('field-appReloadTimeoutMs'), `${lang}: appReloadTimeoutMs field rendered`);
      assert.ok(!root.innerHTML.includes('field-adapters'), `${lang}: legacy adapters field removed`);
      render(null, root);
      await waitUntil(() => root.innerHTML === '', `${lang}: ConfigPage unmounted`);

      // 3. Render ModelsPage with subtab="credentials" & verify app credentials appear
      render(lib.html`<${ModelsPage} subtab="credentials" />`, root);
      await waitUntil(() => root.innerHTML.includes('BILIBILI_COOKIE'), `${lang}: ModelsPage credentials loaded`);
      assert.ok(root.innerHTML.includes('app:bili_main'), `${lang}: app instance usage badge shown`);
      assert.ok(!root.innerHTML.includes('raw-secret-bili-cookie'), `${lang}: raw secret never rendered`);
      render(null, root);
      await waitUntil(() => root.innerHTML === '', `${lang}: ModelsPage unmounted`);
    }
  } finally {
    try { render(null, document.getElementById('root')!); } catch { /* ignore */ }
    (globalThis as any).window = prevGlobals.window;
    (globalThis as any).document = prevGlobals.document;
    (globalThis as any).location = prevGlobals.location;
    globalThis.fetch = prevGlobals.fetch;
    (globalThis as any).addEventListener = prevGlobals.addEventListener;
    (globalThis as any).removeEventListener = prevGlobals.removeEventListener;
    (globalThis as any).history = prevGlobals.history;
  }
}));

test('GET /api/apps detects env-only fallback credentials on disabled singletons and preserves unset rawTokenEnv in InstanceEditorModal', async () => {
  const prevModelKey = process.env.MODEL_API_KEY;
  const prevDeepseekKey = process.env.DEEPSEEK_API_KEY;
  process.env.MODEL_API_KEY = 'env-only-model-secret-4321';
  process.env.DEEPSEEK_API_KEY = 'env-only-deepseek-secret-8765';
  try {
    await withAppsPage(async ({ call, dir, port, configPath }) => {
      // Remove MODEL_API_KEY from credentials.json so it exists ONLY in process.env
      writeFileSync(join(dir, 'credentials.json'), JSON.stringify({ version: 1, credentials: {}, changes: [] }));

      // Install external searxng (declares schema credential field apiKeyEnv, no traits.account)
      installExternalPackage(dir, 'searxng', true);

      // Create searxng_main without top-level tokenEnv (relies on settings.apiKeyEnv default 'SEARXNG_API_KEY')
      const initial = await call('/api/apps');
      assert.equal(initial.status, 200);
      const serialized = JSON.stringify(initial.body);
      assert.ok(!serialized.includes('env-only-model-secret-4321'), 'env secret must never leak');
      assert.ok(!serialized.includes('env-only-deepseek-secret-8765'), 'env secret must never leak');

      // 1. Disabled drawing & web-search without explicit tokenEnv still detect env-only fallback credentials
      const drawing = initial.body.instances.find((i: any) => i.instanceId === 'drawing');
      assert.equal(drawing.enabled, false);
      assert.equal(drawing.rawTokenEnv, null);
      assert.equal(drawing.tokenEnv, 'MODEL_API_KEY');
      assert.equal(drawing.tokenStatus.set, true);
      assert.equal(drawing.tokenStatus.source, 'environment');
      assert.equal(drawing.tokenStatus.maskedValue, '••••4321');

      const webSearch = initial.body.instances.find((i: any) => i.instanceId === 'web-search');
      assert.equal(webSearch.enabled, false);
      assert.equal(webSearch.rawTokenEnv, null);
      assert.equal(webSearch.tokenEnv, 'DEEPSEEK_API_KEY');
      assert.equal(webSearch.tokenStatus.set, true);
      assert.equal(webSearch.tokenStatus.source, 'environment');
      assert.equal(webSearch.tokenStatus.maskedValue, '••••8765');

      // 2. Create searxng_main without top-level tokenEnv and verify rawTokenEnv vs tokenEnv
      const created = await call('/api/apps/instances', {
        method: 'POST',
        body: { instanceId: 'searxng_main', app: 'searxng', enabled: true, hash: initial.body.configHash },
      });
      assert.equal(created.status, 200);

      const afterCreate = await call('/api/apps');
      const searx = afterCreate.body.instances.find((i: any) => i.instanceId === 'searxng_main');
      assert.equal(searx.tokenEnv, 'SEARXNG_API_KEY');
      assert.equal(searx.rawTokenEnv, null);

      // 3. Render AppsPage + InstanceEditorModal in Preact+linkedom, edit settings.apiKeyEnv -> TAVILY_API_KEY, save,
      //    and verify top-level tokenEnv stays unset (never silently shadowing settings.apiKeyEnv!)
      const { parseHTML } = await import('linkedom');
      const { render } = await import('preact');
      const prevGlobals = {
        window: (globalThis as any).window,
        document: (globalThis as any).document,
        location: (globalThis as any).location,
        fetch: globalThis.fetch,
        addEventListener: (globalThis as any).addEventListener,
        removeEventListener: (globalThis as any).removeEventListener,
        history: (globalThis as any).history,
      };
      const baseFetch = globalThis.fetch;
      const { window, document } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
      (globalThis as any).window = window;
      (globalThis as any).document = document;
      (globalThis as any).location = { hash: '#/apps', reload() {} };
      (globalThis as any).history = { replaceState() {} };
      (globalThis as any).addEventListener = () => {};
      (globalThis as any).removeEventListener = () => {};
      globalThis.fetch = ((input: any, init?: any) => {
        const url = typeof input === 'string' && input.startsWith('/') ? `http://127.0.0.1:${port}${input}` : input;
        return baseFetch(url, {
          ...init,
          headers: { Authorization: `Bearer ${token}`, ...(init?.headers ?? {}) },
        });
      }) as typeof fetch;

      const waitUntil = async (predicate: () => boolean, label: string, timeoutMs = 3000) => {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          if (predicate()) return;
          await new Promise(resolve => setTimeout(resolve, 25));
        }
        assert.ok(predicate(), `Timed out waiting for: ${label}`);
      };

      try {
        const lib = await import('../src/webui/public/lib.js' as any);
        const { AppsPage } = await import('../src/webui/public/pages/apps.js' as any);
        lib.setLang('en');
        const root = document.getElementById('root')!;
        render(lib.html`<${AppsPage} />`, root);
        await waitUntil(() => root.innerHTML.includes('searxng_main'), 'searxng_main card rendered');

        const searxCard = [...root.querySelectorAll('.app-card')].find((el: any) => el.textContent.includes('searxng_main')) as any;
        assert.ok(searxCard);
        const editBtn = [...searxCard.querySelectorAll('button')].find((b: any) => b.textContent.includes('Edit settings')) as any;
        assert.ok(editBtn);
        editBtn.click();
        await waitUntil(() => Boolean(root.querySelector('#edit-token-env')), 'InstanceEditorModal opened');

        const topTokenInput = root.querySelector('#edit-token-env') as any;
        assert.equal(topTokenInput.value, '', 'top-level tokenEnv input must start empty when rawTokenEnv is null');
        assert.equal(topTokenInput.getAttribute('placeholder'), 'SEARXNG_API_KEY');

        const apiKeyEnvInput = root.querySelector('#edit-searxng_main-apiKeyEnv') as any;
        assert.ok(apiKeyEnvInput, 'schema credential field apiKeyEnv rendered');
        apiKeyEnvInput.value = 'TAVILY_API_KEY';
        apiKeyEnvInput.dispatchEvent(new window.Event('input', { bubbles: true }));
        await waitUntil(() => root.innerHTML.includes('TAVILY_API_KEY') || Boolean(root.querySelector('#edit-searxng_main-apiKeyEnv')?.closest('.field')?.querySelector('button[title="Reset to default"]')), 'apiKeyEnv input state committed');

        const saveBtn = [...root.querySelectorAll('.modal-foot button')].find((b: any) => b.textContent.includes('Save settings')) as any;
        assert.ok(saveBtn);
        saveBtn.click();
        await waitUntil(() => !root.querySelector('.modal'), 'InstanceEditorModal saved and closed');

        const savedRaw = JSON.parse(readFileSync(configPath, 'utf8'));
        assert.equal(savedRaw.apps.searxng_main.tokenEnv, undefined, 'top-level tokenEnv must remain unset so it never shadows settings.apiKeyEnv');
        assert.equal(savedRaw.apps.searxng_main.settings.apiKeyEnv, 'TAVILY_API_KEY');

        const afterSave = await call('/api/apps');
        const updatedSearx = afterSave.body.instances.find((i: any) => i.instanceId === 'searxng_main');
        assert.equal(updatedSearx.rawTokenEnv, null);
        assert.equal(updatedSearx.tokenEnv, 'TAVILY_API_KEY');
      } finally {
        try { render(null, document.getElementById('root')!); } catch { /* ignore */ }
        (globalThis as any).window = prevGlobals.window;
        (globalThis as any).document = prevGlobals.document;
        (globalThis as any).location = prevGlobals.location;
        globalThis.fetch = prevGlobals.fetch;
        (globalThis as any).addEventListener = prevGlobals.addEventListener;
        (globalThis as any).removeEventListener = prevGlobals.removeEventListener;
        (globalThis as any).history = prevGlobals.history;
      }
    }, base => {
      const next = structuredClone(base);
      // Omit explicit tokenEnv on disabled drawing & web-search to exercise SINGLETON_FALLBACK_TOKENS
      delete next.apps.drawing.tokenEnv;
      next.apps.drawing.enabled = false;
      delete next.apps['web-search'].tokenEnv;
      next.apps['web-search'].enabled = false;
      return next;
    });
  } finally {
    if (prevModelKey === undefined) delete process.env.MODEL_API_KEY;
    else process.env.MODEL_API_KEY = prevModelKey;
    if (prevDeepseekKey === undefined) delete process.env.DEEPSEEK_API_KEY;
    else process.env.DEEPSEEK_API_KEY = prevDeepseekKey;
  }
});
