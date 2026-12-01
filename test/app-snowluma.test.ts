import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateRawSync } from 'node:zlib';
import { WebSocketServer } from 'ws';
import { SnowLumaApiError } from '@snowluma/sdk';
import {
  assertValidSettings,
  resolveAppTraits,
  validateAccountId,
  validateAppManifest,
  validateSettings,
} from '../src/app-manifest.js';
import { AppRegistry } from '../src/app-registry.js';
import { AppHost } from '../src/app-host.js';
import { AppManager, type AppsRuntimeConfig } from '../src/app-manager.js';
import { projectActionDisplay, projectEventDisplay } from '../src/display-message.js';
import type { Embedder } from '../src/embedding.js';
import { SemanticRecall } from '../src/recall.js';
import { ChatRecord } from '../src/record.js';
import { Store, eventRef } from '../src/store.js';
import { ToolRuntime, loadEventMedia, type ThoughtContext } from '../src/tool-runtime.js';
import {
  SNOWLUMA_MANIFEST,
  SnowLumaActionError,
  StickerRecall,
  StickerStore,
  createSnowlumaApp,
  createSnowlumaRegistration,
  formatQqJsonCardSummary,
  getSnowlumaCatalog,
  loadSnowlumaStaticCatalog,
  normalizeSnowlumaEvent,
  parseQqJsonCard,
  resolveSnowlumaSettings,
  snowlumaDisplayProjector,
  stickerCooldownPenalty,
  stickerLines,
  unzip,
  type SnowLumaClientLike,
  type SnowlumaAppDeps,
} from '../src/apps/snowluma/index.js';
import { config as makeBaseConfig } from './helpers.js';
import { embeddingConfig, topics } from './embedding-helpers.js';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

function makeZip(files: Record<string, { data: Buffer; deflate?: boolean }>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const [name, file] of Object.entries(files)) {
    const body = file.deflate ? deflateRawSync(file.data) : file.data;
    const path = Buffer.from(name);
    const method = file.deflate ? 8 : 0;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(file.data.length, 22);
    local.writeUInt16LE(path.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(file.data.length, 24);
    central.writeUInt16LE(path.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, path, body);
    centrals.push(central, path);
    offset += 30 + path.length + body.length;
  }
  const directory = Buffer.concat(centrals);
  const count = Object.keys(files).length;
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(count, 8);
  end.writeUInt16LE(count, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

function makeMockClient(options: {
  userId?: string | number;
  raw?: (action: string, params?: Record<string, unknown>, opts?: { signal?: AbortSignal }) => Promise<unknown>;
  stream?: (action: string, params?: Record<string, unknown>, opts?: { signal?: AbortSignal }) => AsyncIterable<unknown>;
} = {}) {
  let connected = false;
  const eventHandlers: ((raw: Record<string, unknown>) => void)[] = [];
  const lifecycle = new Map<string, ((...args: any[]) => void)[]>();
  const calls: { action: string; params: Record<string, unknown> }[] = [];
  let closedCount = 0;

  const client: SnowLumaClientLike = {
    get isConnected() { return connected; },
    async connect() { connected = true; },
    close() { connected = false; closedCount++; },
    async getLoginInfo() { return { user_id: Number(options.userId ?? 1000000001), nickname: 'Qiuyue' }; },
    async raw(action, params = {}, opts) {
      calls.push({ action, params });
      if (options.raw) return options.raw(action, params, opts);
      if (action === 'get_group_msg_history') return { messages: [] };
      if (action === 'get_msg') return { group_id: 123456, message_id: params.message_id ?? -42, message: [] };
      return { message_id: -42 };
    },
    stream(action, params = {}, opts) {
      calls.push({ action, params });
      if (options.stream) return options.stream(action, params, opts);
      return (async function* () { yield { chunk: 1 }; })();
    },
    onEvent(handler) { eventHandlers.push(handler); return () => {}; },
    on(event, handler) {
      lifecycle.set(event, [...(lifecycle.get(event) ?? []), handler]);
      return () => {};
    },
  };

  return {
    client,
    calls,
    get closedCount() { return closedCount; },
    pushEvent(raw: Record<string, unknown>) {
      for (const handler of eventHandlers) handler(raw);
    },
    emit(event: 'open' | 'close' | 'error', ...args: any[]) {
      if (event === 'close') connected = false;
      if (event === 'open') connected = true;
      for (const handler of lifecycle.get(event) ?? []) handler(...args);
    },
  };
}

function makeHarness(options: {
  apps: AppsRuntimeConfig['apps'];
  store?: Store;
  deps?: SnowlumaAppDeps;
  credentials?: Record<string, string | undefined>;
}) {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-app-snowluma-'));
  const store = options.store ?? new Store(':memory:');
  const registry = new AppRegistry({
    builtins: [createSnowlumaRegistration({ store, ...options.deps })],
  });
  const host = new AppHost();
  const apps = Object.fromEntries(
    Object.entries(options.apps).map(([id, entry]) => [
      id,
      typeof entry === 'boolean' ? entry : { enabled: true, ...entry },
    ]),
  );
  const runtimeCfg: AppsRuntimeConfig = {
    appsDirectory: join(dir, 'apps'),
    appsDataDirectory: join(dir, 'data'),
    appReloadTimeoutMs: 15_000,
    apps,
  };
  const creds = options.credentials ?? { SNOWLUMA_TOKEN: 'secret-token' };
  const manager = new AppManager({
    config: runtimeCfg,
    registry,
    host,
    store,
    credential: name => creds[name],
  });
  const baseCfg = makeBaseConfig();
  baseCfg.adapters = [];
  const thought: ThoughtContext = {
    generation: store.settings().generation,
    sources: new Set(),
    triggers: new Set(),
    lifeOnly: false,
    reviewing: false,
  };
  const runtime = new ToolRuntime(baseCfg, store, () => thought, host);
  const bindTools = host.bind(runtime);

  const runTool = async (name: string, args: Record<string, unknown> = {}) => {
    const tool = bindTools([]).find(item => item.name === name);
    assert.ok(tool, `Expected tool ${name} to be registered`);
    const res = await tool.execute(`call-${name}`, args);
    const firstText = res.content.find(block => block.type === 'text');
    let json: any;
    if (firstText && firstText.type === 'text') {
      try { json = JSON.parse(firstText.text); } catch { /* non-JSON text block (e.g. image caption) */ }
    }
    return { raw: res, json };
  };

  return {
    dir,
    store,
    registry,
    host,
    manager,
    thought,
    runtime,
    tools: () => bindTools([]),
    runTool,
    async cleanup(closeStore = true) {
      await manager.stop();
      if (closeStore) store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

// ============================================================================
// 1. Static Manifest, Traits, accountIdPattern, configSchema & Offline Catalog
// ============================================================================

test('SNOWLUMA_MANIFEST declares valid SDK v3 traits, QQ accountIdPattern, defaults, and configSchema', () => {
  const validated = validateAppManifest(SNOWLUMA_MANIFEST, 'snowluma');
  assert.equal(validated.id, 'snowluma');
  assert.equal(validated.apiVersion, 3);
  assert.equal(validated.category, 'chat');
  assert.equal(validated.defaultEnabled, false);

  const traits = resolveAppTraits(validated);
  assert.equal(traits.multiInstance, true);
  assert.equal(traits.reload, 'restart');
  assert.equal(traits.essential, true);
  assert.deepEqual(traits.account, {
    platform: 'qq',
    accountIdPattern: '^[1-9][0-9]{4,15}$',
    required: true,
    defaultTokenEnv: 'SNOWLUMA_TOKEN',
  });

  // Valid QQ account IDs (5 to 16 digits) pass; malformed IDs fail.
  assert.equal(validateAccountId('10000', traits.account!), '10000');
  assert.equal(validateAccountId('1000000001', traits.account!), '1000000001');
  assert.equal(validateAccountId('1234567890123456', traits.account!), '1234567890123456');
  assert.throws(() => validateAccountId('900', traits.account!), /does not match/);
  assert.throws(() => validateAccountId('012345', traits.account!), /does not match/);
  assert.throws(() => validateAccountId('abc12345', traits.account!), /does not match/);
  assert.throws(() => validateAccountId('1'.repeat(17), traits.account!), /does not match/);

  // Defaults & migrated settings validate cleanly.
  assert.deepEqual(validated.defaults, {
    url: 'ws://127.0.0.1:3001',
    groups: [],
    maxStreamBytes: 32_000_000,
    features: { stickers: true, faces: true, qzoneShare: true },
  });
  assertValidSettings(validated.configSchema!, validated.defaults);
  assertValidSettings(validated.configSchema!, {
    url: 'wss://qq.example.com/ws',
    groups: [123456789, 987654321],
    maxStreamBytes: 16_000_000,
    requestTimeoutMs: 30_000,
    reconnect: false,
    maxMediaBytes: 8_000_000,
    features: { stickers: false },
  });

  // Partial features default cleanly to true.
  const resolved = resolveSnowlumaSettings({ features: { stickers: false } });
  assert.deepEqual(resolved.features, { stickers: false, faces: true, qzoneShare: true });
  assert.equal(resolved.url, 'ws://127.0.0.1:3001');
  assert.equal(resolved.maxStreamBytes, 32_000_000);
  assert.equal(resolved.requestTimeoutMs, 20_000);
  assert.equal(resolved.reconnect, true);

  // Invalid settings are rejected by configSchema and URL validator.
  const bad = validateSettings(validated.configSchema!, {
    url: 'http://127.0.0.1:3001',
    groups: [-5],
    maxStreamBytes: 0,
    features: { stickers: 'yes', unknownFlag: true },
    extra: 1,
  });
  assert.equal(bad.valid, false);
  const joined = bad.errors.join('\n');
  assert.match(joined, /settings\.url/);
  assert.match(joined, /settings\.groups\[0\]/);
  assert.match(joined, /settings\.maxStreamBytes/);
  assert.match(joined, /settings\.features\.stickers/);
  assert.match(joined, /settings\.features\.unknownFlag/);
  assert.match(joined, /settings\.extra/);
  assert.throws(() => resolveSnowlumaSettings({ url: 'ws://user:pass@127.0.0.1:3001' }), /embedded credentials/);
  assert.throws(() => resolveSnowlumaSettings({ url: 'ws://127.0.0.1:3001?token=x' }), /query parameters/);
});

test('loadSnowlumaStaticCatalog & AppRegistry support offline discovery, custom paths, and missing-cache safety (ADR-0020)', () => {
  let setupCalled = false;
  const reg = createSnowlumaRegistration();
  const registry = new AppRegistry({
    builtins: [{
      ...reg,
      definition: () => {
        setupCalled = true;
        return createSnowlumaApp();
      },
    }],
  });

  const entry = registry.get('snowluma');
  assert.ok(entry);
  assert.equal(entry.origin, 'builtin');
  assert.equal(entry.catalogError, undefined);
  assert.equal(setupCalled, false, 'static discovery must never instantiate or run setup()');

  const catalog = registry.catalog('snowluma');
  assert.ok(catalog);
  assert.equal(catalog.actions.length, 212);
  assert.equal(catalog.source?.name, 'SnowLuma');
  assert.ok(catalog.source?.version);
  assert.ok(catalog.frequent?.includes('send_group_msg'));
  assert.ok(catalog.frequent?.includes('get_forward_msg'));

  // ADR-0010/0023 schema narrowing verified on offline static catalog too.
  const sendGroup = catalog.actions.find(action => action.name === 'send_group_msg')!;
  const msgSchema = (sendGroup.inputSchema.properties as Record<string, any>).message;
  assert.equal(msgSchema.type, 'array');
  assert.equal(msgSchema.items?.type, 'object');
  assert.equal(msgSchema.anyOf, undefined);

  // Offline credential discovery works for default and overridden tokenEnv.
  const refs = registry.credentialReferences({
    qq_main: { app: 'snowluma' },
    qq_alt: { app: 'snowluma', tokenEnv: 'QQ_ALT_TOKEN' },
  });
  assert.ok(refs.some(r => r.instanceId === 'qq_main' && r.name === 'SNOWLUMA_TOKEN' && r.source === 'account-default'));
  assert.ok(refs.some(r => r.instanceId === 'qq_alt' && r.name === 'QQ_ALT_TOKEN' && r.source === 'instance-token'));

  // Missing cache file returns undefined offline (does not break non-QQ deployments), while getSnowlumaCatalog throws instructions.
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-snowluma-cat-'));
  try {
    const missing = join(dir, 'missing.json');
    assert.equal(loadSnowlumaStaticCatalog(missing), undefined);
    const offlineReg = new AppRegistry({ builtins: [createSnowlumaRegistration({ catalogFile: missing })] });
    assert.equal(offlineReg.get('snowluma')?.catalog, undefined);
    assert.equal(offlineReg.diagnostics().length, 0);
    assert.throws(() => getSnowlumaCatalog(missing), /npm run sync:snowluma.*QIUYUE_SNOWLUMA_CATALOG/);

    // Custom synthetic catalog outside checkout loads cleanly and filters frequent to present actions.
    const custom = join(dir, 'catalog.json');
    writeFileSync(custom, JSON.stringify({
      source: { repository: 'https://example.com/snowluma', commit: 'abc123', sdkVersion: '2.4.0' },
      actions: [
        { name: 'get_login_info', readOnly: true, inputSchema: { type: 'object', properties: {} }, invariants: [] },
        { name: 'send_group_msg', readOnly: false, inputSchema: { type: 'object', properties: { group_id: { type: 'integer' } } }, invariants: [] },
      ],
    }));
    const loaded = loadSnowlumaStaticCatalog(custom);
    assert.ok(loaded);
    assert.deepEqual(loaded.actions.map(a => a.name), ['get_login_info', 'send_group_msg']);
    assert.deepEqual(loaded.frequent, ['send_group_msg']);
    assert.equal(loaded.source?.name, 'SnowLuma');
    assert.equal(loaded.source?.version, '2.4.0');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// 2. AppManager + AppHost Instantiation, Namespacing, Reload Gating & Dual Accounts
// ============================================================================

test('instantiating snowluma via AppManager exposes strict <instanceId>__<op> tools, restart-only reload, and dual-account isolation', async () => {
  const clients = new Map<string, { url: string; accessToken?: string }>();
  const mocks = new Map<string, ReturnType<typeof makeMockClient>>();
  const h = makeHarness({
    apps: {
      qq_main: {
        app: 'snowluma',
        accountId: '1000000001',
        tokenEnv: 'SNOWLUMA_TOKEN',
        settings: { url: 'ws://127.0.0.1:3001', groups: [20001] },
      },
      qq_alt: {
        app: 'snowluma',
        accountId: '1000000002',
        tokenEnv: 'QQ_ALT_TOKEN',
        settings: { url: 'ws://127.0.0.1:3002', features: { stickers: false, faces: false, qzoneShare: false } },
      },
    },
    credentials: { SNOWLUMA_TOKEN: 'main-secret', QQ_ALT_TOKEN: 'alt-secret' },
    deps: {
      tokenEnvFor: id => (id === 'qq_alt' ? 'QQ_ALT_TOKEN' : 'SNOWLUMA_TOKEN'),
      createClient: opts => {
        clients.set(opts.instanceId, { url: opts.url, accessToken: opts.accessToken });
        const mock = makeMockClient({ userId: opts.accountId });
        mocks.set(opts.instanceId, mock);
        return mock.client;
      },
    },
  });

  try {
    await h.manager.start();
    assert.deepEqual(clients.get('qq_main'), { url: 'ws://127.0.0.1:3001', accessToken: 'main-secret' });
    assert.deepEqual(clients.get('qq_alt'), { url: 'ws://127.0.0.1:3002', accessToken: 'alt-secret' });

    const names = new Set(h.tools().map(tool => tool.name));
    // All qq_main native + consolidated tools are strictly namespaced under qq_main__*.
    for (const expected of [
      'qq_main__send_group_msg',
      'qq_main__send_private_msg',
      'qq_main__get_forward_msg',
      'qq_main__add_custom_face',
      'qq_main__read_chat_file',
      'qq_main__search_stickers',
      'qq_main__view_face',
      'qq_main__share_qzone_post',
    ]) {
      assert.ok(names.has(expected), `missing ${expected}`);
    }
    // qq_alt has all 3 companion features off, keeping its native tools cleanly isolated.
    assert.ok(names.has('qq_alt__send_group_msg'));
    assert.ok(!names.has('qq_alt__search_stickers'));
    assert.ok(!names.has('qq_alt__view_face'));
    assert.ok(!names.has('qq_alt__share_qzone_post'));

    // Deferred loading (ADR-0023): frequent tools are non-deferred, seldom-used tools are deferred.
    const sendTool = h.tools().find(t => t.name === 'qq_main__send_group_msg') as { defer?: boolean };
    const memberTool = h.tools().find(t => t.name === 'qq_main__get_group_member_info') as { defer?: boolean; documentation?: () => unknown };
    assert.equal(sendTool.defer ?? false, false);
    assert.equal(memberTool.defer, true);
    assert.ok(memberTool.documentation?.());

    // reload: 'restart' refuses hot reload cleanly.
    const reloadResult = await h.manager.reload('qq_main');
    assert.equal(reloadResult.status, 'restart_required');
    assert.equal(reloadResult.restartRequired, true);
    assert.deepEqual(reloadResult.skippedRestartRequired, ['qq_main']);

    // Chat target & stale/endsThought hooks work through AppHost.
    assert.equal(h.host.chatTarget('qq_main__send_group_msg', { group_id: 20001 }, true), 'qq:1000000001:group:20001');
    assert.equal(h.host.chatTarget('qq_main__send_private_msg', { user_id: 777 }, true), 'qq:1000000001:private:777');
    assert.equal(h.host.chatTarget('qq_main__share_qzone_post', { group_id: 20001, tid: 't1' }, false), 'qq:1000000001:group:20001');
    assert.equal(h.host.endsThought('qq_main__send_group_msg', { outcome: 'success' }), true);
    assert.equal(h.host.reviewAllowed('qq_main__search_stickers'), true);
    assert.equal(h.host.reviewAllowed('qq_main__view_face'), true);
    assert.equal(h.host.reviewAllowed('qq_main__read_chat_file'), true);
    assert.equal(h.host.reviewAllowed('qq_main__send_group_msg'), false);
  } finally {
    await h.cleanup();
  }
  assert.equal(mocks.get('qq_main')!.closedCount, 1);
  assert.equal(mocks.get('qq_alt')!.closedCount, 1);
});

test('self-ID mismatch on connect aborts essential startup cleanly', async () => {
  const mock = makeMockClient({ userId: 999999999 });
  const h = makeHarness({
    apps: {
      qq_main: { app: 'snowluma', accountId: '1000000001' },
    },
    deps: { createClient: () => mock.client },
  });
  try {
    await assert.rejects(h.manager.start(), /does not match the configured account/);
    assert.ok(mock.closedCount >= 1);
    assert.equal(h.host.installed().length, 0);
  } finally {
    await h.cleanup();
  }
});

// ============================================================================
// 3. Real WebSocket Server: Events, Perception Gaps, Quoting, AVIF->JPEG, Streaming & ADR-0008
// ============================================================================

test('real SnowLuma WebSocket client handles connect, history recovery, push events, quoting, AVIF->JPEG, streaming limits, and ADR-0008 errors', async () => {
  const server = createServer();
  const wss = new WebSocketServer({ server });
  const received: any[] = [];
  let clientSocket: any;

  wss.on('connection', socket => {
    clientSocket = socket;
    socket.on('message', bytes => {
      const req = JSON.parse(bytes.toString());
      received.push(req);
      if (req.action === 'get_login_info') {
        socket.send(JSON.stringify({ status: 'ok', retcode: 0, echo: req.echo, data: { user_id: 1000000001, nickname: 'Qiuyue' } }));
        return;
      }
      if (req.action === 'get_group_msg_history') {
        socket.send(JSON.stringify({
          status: 'ok',
          retcode: 0,
          echo: req.echo,
          data: {
            messages: [
              {
                message_id: 501,
                time: 1764500000,
                user_id: 20001,
                sender: { user_id: 20001, nickname: 'Lin', card: '阿林' },
                message: [{ type: 'text', data: { text: 'Recovered history line' } }],
              },
            ],
          },
        }));
        return;
      }
      if (req.action === 'set_diy_online_status' && req.params?.wording === 'bad-status') {
        socket.send(JSON.stringify({ status: 'failed', retcode: 100, wording: 'set status fail', data: null, echo: req.echo }));
        return;
      }
      if (req.action === 'group_poke' && req.params?.user_id === 403) {
        socket.send(JSON.stringify({ status: 'failed', retcode: 1403, wording: 'Permission denied', data: null, echo: req.echo }));
        return;
      }
      if (req.action === 'send_group_msg' && req.params?.group_id === 9999) {
        socket.send(JSON.stringify({ status: 'failed', retcode: 100, wording: 'set status fail', data: null, echo: req.echo }));
        return;
      }
      if (req.action === 'get_forward_msg') {
        socket.send(JSON.stringify({
          status: 'ok',
          retcode: 0,
          echo: req.echo,
          data: {
            messages: [
              {
                user_id: 20001,
                time: 1764500000,
                sender: { user_id: 20001, nickname: 'Lin', card: '阿林' },
                message: [{ type: 'text', data: { text: 'Look here' } }, { type: 'face', data: { id: '424' } }],
              },
            ],
          },
        }));
        return;
      }
      socket.send(JSON.stringify({ status: 'ok', retcode: 0, echo: req.echo, data: { message_id: -42 } }));
    });
  });

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;

  let notified = 0;
  const h = makeHarness({
    apps: {
      qq_main: {
        app: 'snowluma',
        accountId: '1000000001',
        settings: {
          url: `ws://127.0.0.1:${port}`,
          groups: [50001],
          maxStreamBytes: 64,
        },
      },
    },
    deps: {
      onEvent: () => { notified++; },
    },
  });
  h.store.setSetting('faces', { '424': { name: '续标识' } });

  try {
    await h.manager.start();
    assert.ok(notified >= 1);

    // Perception gaps and recovered group history message were published.
    const claimed = h.store.claim(20)!;
    assert.ok(claimed.events.some(e => e.kind === 'perception_gap' && !e.source?.conversation));
    assert.ok(claimed.events.some(e => e.kind === 'perception_gap' && e.source?.conversation === 'qq:1000000001:group:50001'));
    const recoveredMsg = claimed.events.find(e => e.kind === 'message' && e.source?.messageId === '501');
    assert.ok(recoveredMsg);
    assert.equal(recoveredMsg.source?.actor, 'qq:user:20001');

    // Push live group @self message & typing notice over WebSocket.
    clientSocket.send(JSON.stringify({
      post_type: 'message',
      message_type: 'group',
      self_id: 1000000001,
      group_id: 50001,
      user_id: 20001,
      message_id: 502,
      time: 1764500060,
      sender: { user_id: 20001, nickname: 'Lin', card: '阿林' },
      message: [{ type: 'at', data: { qq: '1000000001' } }, { type: 'text', data: { text: ' hello!' } }],
    }));
    clientSocket.send(JSON.stringify({
      post_type: 'notice',
      notice_type: 'notify',
      sub_type: 'input_status',
      self_id: 1000000001,
      user_id: 20001,
      time: 1764500065,
    }));
    await new Promise(resolve => setTimeout(resolve, 100));

    const live = h.store.claim(20)!;
    const mention = live.events.find(e => e.source?.messageId === '502');
    assert.ok(mention);
    assert.equal(mention.source?.addressed, true);
    assert.equal(mention.source?.attention, 'normal');
    const typing = live.events.find(e => e.kind === 'notice:notify:input_status');
    assert.ok(typing);
    assert.equal(typing.source?.attention, 'ambient');
    assert.equal(typing.source?.ephemeral, true);

    // Quoting unknown message ID is rejected pre-dispatch (ADR-0010/0008 -> failed, never hits WS).
    const beforeSent = received.length;
    const badQuote = await h.runTool('qq_main__send_group_msg', {
      group_id: 50001,
      message: [{ type: 'reply', data: { id: '9999999' } }, { type: 'text', data: { text: 'bad quote' } }],
    });
    assert.equal(badQuote.json.outcome.status, 'failed');
    assert.match(JSON.stringify(badQuote.json.outcome.result), /neither a message in this chat nor one you sent/);
    assert.equal(received.length, beforeSent);

    // Quoting recovered message 501 + Qzone AVIF image -> JPEG succeeds!
    const avif = 'https://m.qpic.cn/psc?/V52K/bqQf!/b&ek=1&pt=0&bo=QAZV!&t=8&tl=17&vuin=900#sce=5-1-1&rf=v1';
    const expectedJpeg = 'https://m.qpic.cn/psc?/V52K/bqQf!/b&ek=1&pt=0&bo=QAZV!&tl=17&vuin=900#sce=5-1-1&rf=v1';
    const goodSend = await h.runTool('qq_main__send_group_msg', {
      group_id: 50001,
      message: [
        { type: 'reply', data: { id: '501' } },
        { type: 'image', data: { file: avif } },
      ],
    });
    assert.equal(goodSend.json.outcome.status, 'success');
    const sentReq = received.findLast(item => item.action === 'send_group_msg');
    assert.deepEqual(sentReq.params.message[1], { type: 'image', data: { file: expectedJpeg } });

    // Unchanged set_diy_online_status returns unchanged noop without hitting WS a second time.
    const status1 = await h.runTool('qq_main__set_diy_online_status', { face_id: 21, wording: '听歌中' });
    assert.equal(status1.json.outcome.status, 'success');
    const wsCountAfterFirst = received.filter(r => r.action === 'set_diy_online_status').length;
    const status2 = await h.runTool('qq_main__set_diy_online_status', { face_id: 21, wording: ' 听歌中 ' });
    assert.equal(status2.json.outcome.result.unchanged, true);
    assert.equal(received.filter(r => r.action === 'set_diy_online_status').length, wsCountAfterFirst);

    // ADR-0008 error classification:
    // - set_diy_online_status retcode 100 'set status fail' => failed
    // - group_poke retcode 1403 => failed
    // - send_group_msg retcode 100 => unknown!
    const statusRejected = await h.runTool('qq_main__set_diy_online_status', { face_id: 21, wording: 'bad-status' });
    assert.equal(statusRejected.json.outcome.status, 'failed');
    const pokeDenied = await h.runTool('qq_main__group_poke', { group_id: 50001, user_id: 403 });
    assert.equal(pokeDenied.json.outcome.status, 'failed');
    const sendUncertain = await h.runTool('qq_main__send_group_msg', {
      group_id: 9999,
      message: [{ type: 'text', data: { text: 'uncertain' } }],
    });
    assert.equal(sendUncertain.json.outcome.status, 'unknown');

    // get_forward_msg preserves native messages array and appends formatted transcript with face names.
    const fwd = await h.runTool('qq_main__get_forward_msg', { id: 'fwd-1' });
    assert.equal(fwd.json.result.messages.length, 1);
    assert.match(fwd.json.result.transcript, /阿林\(20001\): Look here\[face 424 续标识\]/);
  } finally {
    await h.cleanup();
    for (const sock of wss.clients) sock.terminate();
    await new Promise<void>(resolve => wss.close(() => server.close(() => resolve())));
  }
});

test('streaming maxStreamBytes overflow preserves unknown outcome (ADR-0008) and normalizeSnowlumaEvent handles private pokes', async () => {
  // Streaming overflow check via mock client on a known stream action.
  const streamAction = getSnowlumaCatalog().actions.find(a => a.stream);
  assert.ok(streamAction, 'SnowLuma catalog should contain at least one stream action');

  const mock = makeMockClient({
    stream: async function* () {
      yield { payload: 'x'.repeat(200) };
    },
  });
  const h = makeHarness({
    apps: {
      qq_main: {
        app: 'snowluma',
        accountId: '1000000001',
        settings: { maxStreamBytes: 50 },
      },
    },
    deps: { createClient: () => mock.client },
  });
  try {
    await h.manager.start();
    const toolName = `qq_main__${streamAction.name}`;
    if (streamAction.readOnly) {
      await assert.rejects(h.runTool(toolName, {}), /exceeded maxStreamBytes/);
    } else {
      const res = await h.runTool(toolName, {});
      assert.equal(res.json.outcome.status, 'unknown');
    }
  } finally {
    await h.cleanup();
  }

  // Private poke normalization attributes conversation to the peer even when self poked.
  const poke = normalizeSnowlumaEvent({
    self_id: 1000000001,
    post_type: 'notice',
    notice_type: 'notify',
    sub_type: 'poke',
    sender_id: 1000000001,
    user_id: 20002,
    target_id: 20002,
    time: 1764500100,
  }, '1000000001');
  assert.ok(poke);
  assert.equal(poke.own, true);
  assert.equal(poke.attention, 'ambient');
  assert.deepEqual(poke.conversation, { type: 'private', id: '20002' });

  // SnowLumaActionError handles prefixed action names cleanly.
  const err = new SnowLumaActionError({ status: 'failed', retcode: 100, data: null, wording: 'set status fail' });
  assert.equal(err.definitelyFailed('qq_main__set_diy_online_status'), true);
  assert.equal(err.definitelyFailed('qq_main__send_group_msg'), false);
});

// ============================================================================
// 4. Independent Feature Toggling (stickers / faces / qzoneShare) & SQLite Preservation
// ============================================================================

test('toggling settings.features.{stickers, faces, qzoneShare} independently disables tools/hooks while preserving existing SQLite data', async () => {
  const store = new Store(':memory:');
  const md5 = 'FB1708EDC2A2803B6CA831085EBEAC29';
  const emojiId = `1000000001_0_0_0_${md5}_0_0`;

  // Phase 1: All features enabled -> populate sticker receipts, sticker_vectors, and faces setting.
  const mock1 = makeMockClient({
    raw: async action => {
      if (action === 'add_custom_face') return { emoji_id: emojiId };
      if (action === 'modify_custom_face') return null;
      return { message_id: -1 };
    },
  });
  const cfg = embeddingConfig();
  const semantics = new SemanticRecall(cfg, store, topics());
  const h1 = makeHarness({
    store,
    apps: {
      qq_main: {
        app: 'snowluma',
        accountId: '1000000001',
        settings: { features: { stickers: true, faces: true, qzoneShare: true } },
      },
    },
    deps: { createClient: () => mock1.client, semantics, embedding: cfg.embedding },
  });

  try {
    semantics.start();
    await h1.manager.start();
    store.setSetting('faces', { '424': { name: '续标识', url: 'https://wa.qq.com/sysemoji/424.zip' } });

    const saved = await h1.runTool('qq_main__add_custom_face', {
      file: 'https://example.com/baozi.gif',
      desc: '少女捧着包子流口水，适合表达想吃小笼包',
    });
    assert.equal(saved.json.outcome.status, 'success');
    assert.equal(saved.json.outcome.result.emoji_id, emojiId);
    assert.equal(saved.json.outcome.result.described.outcome, 'success');
    await new Promise(resolve => setTimeout(resolve, 60));

    const vectorCountBefore = Number(store.db.prepare('SELECT count(*) AS n FROM sticker_vectors').get()!.n);
    assert.ok(vectorCountBefore >= 1, 'sticker vectors should be indexed');

    // Phase 2: Disable stickers only.
    await h1.cleanup(false);
    const mock2 = makeMockClient({ raw: async () => ({ emoji_id: 'other_id' }) });
    const h2 = makeHarness({
      store,
      apps: {
        qq_main: {
          app: 'snowluma',
          accountId: '1000000001',
          settings: { features: { stickers: false, faces: true, qzoneShare: true } },
        },
      },
      deps: { createClient: () => mock2.client, semantics, embedding: cfg.embedding },
    });
    try {
      await h2.manager.start();
      const names = new Set(h2.tools().map(t => t.name));
      assert.equal(names.has('qq_main__search_stickers'), false);
      assert.equal(names.has('qq_main__view_face'), true);
      assert.equal(names.has('qq_main__share_qzone_post'), true);

      const addTool = h2.tools().find(t => t.name === 'qq_main__add_custom_face')!;
      assert.equal((addTool.parameters as any).properties.desc, undefined);
      assert.doesNotMatch(addTool.description, /Pass desc|alreadySaved/);

      // Incoming image matching saved sticker MD5 gets NO sticker caption when stickers=false.
      const imgEvent = store.receive({
        key: 'img-stickers-off',
        kind: 'message',
        at: Date.now(),
        text: '[image]',
        payload: { message: [{ type: 'image', data: { file: `${md5.toLowerCase()}.jpg` } }] },
        source: {
          platform: 'qq',
          accountId: '1000000001',
          instance: 'qq_main',
          conversation: 'qq:1000000001:group:50001',
          conversationType: 'group',
          actor: 'qq:user:20001',
          own: false,
          addressed: false,
          attention: 'normal',
        },
      })!;
      const imgs = h2.host.images(imgEvent);
      assert.equal(imgs.length, 1);
      assert.doesNotMatch(imgs[0]!.label, /already your saved sticker/);

      // SQLite sticker_vectors & action receipts remain untouched!
      assert.equal(Number(store.db.prepare('SELECT count(*) AS n FROM sticker_vectors').get()!.n), vectorCountBefore);
    } finally {
      await h2.cleanup(false);
    }

    // Phase 3: Disable faces only -> view_face gone, ChatRecord does not resolve face names, faces SQLite setting preserved!
    const mock3 = makeMockClient();
    const h3 = makeHarness({
      store,
      apps: {
        qq_main: {
          app: 'snowluma',
          accountId: '1000000001',
          settings: { features: { stickers: true, faces: false, qzoneShare: true } },
        },
      },
      deps: { createClient: () => mock3.client, semantics, embedding: cfg.embedding },
    });
    try {
      await h3.manager.start();
      const names = new Set(h3.tools().map(t => t.name));
      assert.equal(names.has('qq_main__view_face'), false);
      assert.equal(names.has('qq_main__search_stickers'), true);
      assert.equal(names.has('qq_main__share_qzone_post'), true);

      // Existing stickers are immediately searchable again when stickers is back on!
      const found = await h3.runTool('qq_main__search_stickers', { query: '小笼包' });
      assert.equal(found.json.items[0]?.emoji_id, emojiId);

      // Face name NOT resolved when faces=false, and face image NOT attached.
      const faceEvent = store.receive({
        key: 'face-off-msg',
        kind: 'message',
        at: Date.now(),
        text: '[face 424]',
        payload: { message: [{ type: 'face', data: { id: '424' } }] },
        source: {
          platform: 'qq',
          accountId: '1000000001',
          instance: 'qq_main',
          conversation: 'qq:1000000001:group:50001',
          conversationType: 'group',
          actor: 'qq:user:20001',
          own: false,
          addressed: false,
          attention: 'normal',
        },
      })!;
      const rec = new ChatRecord(store, 'qq:1000000001:group:50001', {}, undefined, undefined, h3.host.recordFormatters()).observe([faceEvent]);
      assert.match(rec, /\[face 424\]/);
      assert.doesNotMatch(rec, /续标识/);
      assert.equal(h3.host.images(faceEvent).length, 0);
      assert.deepEqual(store.setting('faces'), { '424': { name: '续标识', url: 'https://wa.qq.com/sysemoji/424.zip' } });
    } finally {
      await h3.cleanup(false);
    }

    // Phase 4: Disable qzoneShare only -> share_qzone_post and its activity removed.
    const mock4 = makeMockClient();
    const h4 = makeHarness({
      store,
      apps: {
        qq_main: {
          app: 'snowluma',
          accountId: '1000000001',
          settings: { features: { stickers: true, faces: true, qzoneShare: false } },
        },
      },
      deps: { createClient: () => mock4.client },
    });
    try {
      await h4.manager.start();
      const names = new Set(h4.tools().map(t => t.name));
      assert.equal(names.has('qq_main__share_qzone_post'), false);
      assert.equal(names.has('qq_main__search_stickers'), true);
      assert.equal(names.has('qq_main__view_face'), true);
      assert.equal(h4.host.activities().some(a => a.tools.includes('qq_main__share_qzone_post')), false);
    } finally {
      await h4.cleanup(false);
    }
  } finally {
    await semantics.stop();
    store.close();
  }
});

// ============================================================================
// 5. Stickers: add_custom_face desc, alreadySaved, permissions, recall & cooldown
// ============================================================================

test('add_custom_face desc enhancement strips desc from native call, keeps existing desc, handles failed/unknown describe, and respects modify_custom_face denial', async () => {
  const ids: Record<string, string> = {
    a: '1000000001_0_0_0_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA_0_0',
    b: '1000000001_0_0_0_BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB_0_0',
    c: '1000000001_0_0_0_CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC_0_0',
  };
  let modBehavior: 'ok' | 'reject' | 'lost' = 'ok';
  const mock = makeMockClient({
    raw: async (action, params = {}) => {
      if (action === 'add_custom_face') {
        assert.equal('desc' in params, false, 'desc must never leak into native SnowLuma add_custom_face call');
        const file = String(params.file);
        const key = file.includes('/b') ? 'b' : file.includes('/c') ? 'c' : 'a';
        return { emoji_id: ids[key] };
      }
      if (action === 'modify_custom_face') {
        if (modBehavior === 'reject') {
          throw new SnowLumaApiError({ status: 'failed', retcode: 1400, data: null, wording: 'bad desc' });
        }
        if (modBehavior === 'lost') throw new Error('receipt lost');
        return null;
      }
      return { message_id: -1 };
    },
  });

  const h = makeHarness({
    apps: { qq_main: { app: 'snowluma', accountId: '1000000001' } },
    deps: { createClient: () => mock.client },
  });

  try {
    await h.manager.start();
    const addTool = h.tools().find(t => t.name === 'qq_main__add_custom_face')!;
    assert.equal((addTool.parameters as any).properties.desc.type, 'string');

    // Save + describe succeeds as two recorded actions.
    const r1 = await h.runTool('qq_main__add_custom_face', { file: 'https://example.com/a.gif', desc: '  Happy cat  ' });
    assert.equal(r1.json.outcome.status, 'success');
    assert.equal(r1.json.outcome.result.described.outcome, 'success');
    assert.equal(r1.json.outcome.result.alreadySaved, undefined);

    // Re-saving same sticker under a new URL keeps its existing description.
    const r2 = await h.runTool('qq_main__add_custom_face', { file: 'https://example.com/a2.gif', desc: 'Override attempt' });
    assert.equal(r2.json.outcome.result.alreadySaved, true);
    assert.equal(r2.json.outcome.result.desc, 'Happy cat');
    assert.equal(r2.json.outcome.result.described, undefined);

    // Definite describe failure leaves save standing.
    modBehavior = 'reject';
    const r3 = await h.runTool('qq_main__add_custom_face', { file: 'https://example.com/b.gif', desc: 'Tired dog' });
    assert.equal(r3.json.outcome.status, 'success');
    assert.equal(r3.json.outcome.result.described.outcome, 'failed');
    assert.equal(r3.json.outcome.result.described.error.wording, 'bad desc');

    // Uncertain describe outcome leaves save standing and marks modify_custom_face as unknown.
    modBehavior = 'lost';
    const r4 = await h.runTool('qq_main__add_custom_face', { file: 'https://example.com/c.gif', desc: 'Sleepy bear' });
    assert.equal(r4.json.outcome.status, 'success');
    assert.equal(r4.json.outcome.result.described.outcome, 'unknown');

    // Retrying same sticker+desc reuses the unknown describe receipt without dispatching modify_custom_face again!
    const modCallsBefore = mock.calls.filter(c => c.action === 'modify_custom_face').length;
    const r4Retry = await h.runTool('qq_main__add_custom_face', { file: 'https://example.com/c2.gif', desc: 'Sleepy bear' });
    assert.equal(r4Retry.json.outcome.result.alreadySaved, true);
    assert.equal(r4Retry.json.outcome.result.described.outcome, 'unknown');
    assert.equal(r4Retry.json.outcome.result.described.reused, true);
    assert.equal(mock.calls.filter(c => c.action === 'modify_custom_face').length, modCallsBefore);

    // Saved sticker image caption & chat record annotation both work!
    const imgEvent = h.store.receive({
      key: 'sticker-caption-check',
      kind: 'message',
      at: Date.now(),
      text: '[image]',
      payload: { message: [{ type: 'image', data: { file: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.jpg' } }] },
      source: {
        platform: 'qq',
        accountId: '1000000001',
        instance: 'qq_main',
        conversation: 'qq:1000000001:group:50002',
        conversationType: 'group',
        actor: 'qq:user:20001',
        own: false,
        addressed: false,
        attention: 'normal',
      },
    })!;
    assert.match(h.host.images(imgEvent)[0]!.label, /already your saved sticker .*Happy cat/);

    const sendSticker = await h.runTool('qq_main__send_custom_face', { group_id: 50001, emoji_id: ids.a });
    assert.equal(sendSticker.json.outcome.status, 'success');
    const recordText = new ChatRecord(h.store, 'qq:1000000001:group:50001', {}, undefined, undefined, h.host.recordFormatters()).page(0, 50).text;
    assert.match(recordText, /me: \[saved sticker: Happy cat\]/);
  } finally {
    await h.cleanup();
  }

  // Denying modify_custom_face omits desc from schema and blocks passing desc.
  const deniedMock = makeMockClient();
  const hDenied = makeHarness({
    apps: {
      qq_main: {
        app: 'snowluma',
        accountId: '1000000001',
        tools: { allow: '*', deny: ['modify_custom_face'] },
      },
    },
    deps: { createClient: () => deniedMock.client },
  });
  try {
    await hDenied.manager.start();
    const addTool = hDenied.tools().find(t => t.name === 'qq_main__add_custom_face')!;
    assert.equal((addTool.parameters as any).properties.desc, undefined);
    const blocked = await hDenied.runTool('qq_main__add_custom_face', { file: 'https://example.com/x.gif', desc: 'nope' });
    assert.equal(blocked.json.outcome.status, 'failed');
    assert.equal(deniedMock.calls.filter(c => c.action === 'add_custom_face').length, 0);
  } finally {
    await hDenied.cleanup();
  }
});

test('search_stickers & StickerRecall fuse semantic/lexical matches, fall back on outage, and apply anti-repeat cooldown', async () => {
  assert.deepEqual(stickerLines('少女捧着包子流口水，适合表达想吃小笼包'), ['适合表达想吃小笼包', '少女捧着包子流口水，适合表达想吃小笼包']);
  const now = Date.now();
  assert.equal(stickerCooldownPenalty({ count: 1, lastAt: now - 2 * 60_000 }, now), 'suppress');
  const soft = stickerCooldownPenalty({ count: 2, lastAt: now - 25 * 60_000 }, now);
  assert.ok(typeof soft === 'number' && soft > 0);
  assert.equal(stickerCooldownPenalty({ count: 5, lastAt: now - 65 * 60_000 }, now), 0);

  let embedDown = false;
  const base = topics('topics', () => (embedDown ? new Error('ECONNREFUSED') : undefined));
  const embedder: Embedder = {
    model: base.model,
    embed: (texts, signal) => base.embed(texts.map(t => t.replaceAll('馋嘴', '小笼包')), signal),
  };
  const store = new Store(':memory:');
  const cfg = embeddingConfig();
  const semantics = new SemanticRecall(cfg, store, embedder);
  const mock = makeMockClient({
    raw: async (action, params = {}) => {
      if (action === 'add_custom_face') return { emoji_id: String(params.file).includes('rain') ? 'rain_id' : 'food_id' };
      return null;
    },
  });

  const h = makeHarness({
    store,
    apps: { qq_main: { app: 'snowluma', accountId: '1000000001' } },
    deps: { createClient: () => mock.client, semantics, embedding: cfg.embedding },
  });

  try {
    semantics.start();
    await h.manager.start();
    await h.runTool('qq_main__add_custom_face', { file: 'https://example.com/food.gif', desc: '少女捧着包子流口水，适合表达想吃小笼包' });
    await h.runTool('qq_main__add_custom_face', { file: 'https://example.com/rain.gif', desc: '少女在雨里打伞，适合表达天气不好' });
    await semantics.idle();
    await new Promise(resolve => setTimeout(resolve, 60));

    // Hybrid semantic search matches "馋嘴" -> "小笼包" without lexical overlap.
    const byMeaning = await h.runTool('qq_main__search_stickers', { query: '馋嘴' });
    assert.equal(byMeaning.json.retrieval, 'hybrid');
    assert.equal(byMeaning.json.items[0]?.emoji_id, 'food_id');

    // Empty query browses recent saved stickers.
    const recent = await h.runTool('qq_main__search_stickers', { limit: 1 });
    assert.equal(recent.json.retrieval, 'recent');
    assert.equal(recent.json.total, 2);
    assert.equal(recent.json.items[0]?.emoji_id, 'rain_id');

    // Spontaneous observation recommends food_id referencing qq_main__send_custom_face.
    const hungry = store.receive({
      key: 'hungry-msg',
      kind: 'message',
      at: Date.now(),
      text: '好想吃小笼包',
      payload: { message: [{ type: 'text', data: { text: '好想吃小笼包' } }] },
      source: {
        platform: 'qq',
        accountId: '1000000001',
        instance: 'qq_main',
        conversation: 'qq:1000000001:group:50002',
        conversationType: 'group',
        actor: 'qq:user:20001',
        own: false,
        addressed: false,
        attention: 'normal',
      },
    })!;
    await semantics.idle();
    const obs = h.host.observation([hungry], h.thought).join('\n');
    assert.match(obs, /qq_main__send_custom_face/);
    assert.ok(obs.includes('food_id'));

    // After sending food_id, anti-repeat hard cooldown suppresses immediate re-suggestion!
    await h.runTool('qq_main__send_custom_face', { group_id: 50001, emoji_id: 'food_id' });
    const obsAfterSend = h.host.observation([hungry], h.thought).join('\n');
    assert.equal(obsAfterSend.includes('food_id'), false);

    // Outage falls back gracefully to lexical keyword search.
    embedDown = true;
    const fallback = await h.runTool('qq_main__search_stickers', { query: '打伞天气' });
    assert.equal(fallback.json.retrieval, 'keywords');
    assert.equal(fallback.json.semanticUnavailable, true);
    assert.equal(fallback.json.items[0]?.emoji_id, 'rain_id');
  } finally {
    await semantics.stop();
    await h.cleanup();
  }
});

// ============================================================================
// 6. System Faces: view_face, unzip, record resolution & non-shifting image indices
// ============================================================================

test('view_face unzips face archives without leaking base64 in JSON, resolves names in records, and appends face images after message images', async () => {
  const archive = makeZip({
    '424/png/424.png': { data: PNG, deflate: true },
    '424/png/424_0.png': { data: Buffer.concat([PNG, Buffer.from([9, 9])]) },
  });
  assert.deepEqual(unzip(archive, '424/png/424.png'), PNG);
  assert.equal(unzip(archive, '999/png/999.png'), undefined);

  let catalogReads = 0;
  let zipReads = 0;
  const mock = makeMockClient({
    raw: async action => {
      if (action === 'fetch_sys_faces') {
        catalogReads++;
        return {
          packs: [{
            emojis: [
              { q_sid: '424', q_des: '/续标识', url: 'https://wa.qq.com/sysemoji/424.zip' },
            ],
          }],
        };
      }
      return { message_id: -1 };
    },
  });

  const h = makeHarness({
    apps: { qq_main: { app: 'snowluma', accountId: '1000000001' } },
    deps: {
      createClient: () => mock.client,
      fetchUrl: async url => {
        zipReads++;
        if (url.endsWith('/424.zip')) return { data: archive, type: 'application/zip', url };
        return { data: PNG, type: 'image/png', url };
      },
    },
  });

  try {
    await h.manager.start();

    // view_face fetches catalog once, unzips PNG, and NEVER leaks raw base64 into any text/JSON block (ADR-0018).
    const viewed = await h.runTool('qq_main__view_face', { id: '424' });
    assert.equal(catalogReads, 1);
    assert.equal(zipReads, 1);
    const textBlocks = viewed.raw.content.filter(b => b.type === 'text').map(b => (b as { text: string }).text);
    const imageBlocks = viewed.raw.content.filter(b => b.type === 'image') as { type: 'image'; data: string; mimeType: string }[];
    for (const text of textBlocks) {
      assert.doesNotMatch(text, new RegExp(PNG.toString('base64')));
    }
    if (imageBlocks.length > 0) {
      assert.deepEqual(textBlocks, ['QQ system face 424 续标识, as it looks:']);
      assert.deepEqual(imageBlocks, [{ type: 'image', data: PNG.toString('base64'), mimeType: 'image/png' }]);
    } else {
      assert.equal(viewed.json.id, '424');
      assert.equal(viewed.json.name, '续标识');
      assert.equal(viewed.json.caption, 'QQ system face 424 续标识, as it looks:');
    }

    // Second view_face reuses cached PNG and warm catalog!
    await h.runTool('qq_main__view_face', { id: '424' });
    assert.equal(catalogReads, 1);
    assert.equal(zipReads, 1);

    // ChatRecord formatter resolves [face 424 续标识] and reaction [emoji 424 续标识][emoji 128077 👍].
    const msg = h.store.receive({
      key: 'face-and-img',
      kind: 'message',
      at: Date.now(),
      text: '[image][face 424]',
      payload: {
        message_id: 601,
        message: [
          { type: 'image', data: { url: 'https://example.com/photo.png' } },
          { type: 'face', data: { id: '424' } },
        ],
      },
      source: {
        platform: 'qq',
        accountId: '1000000001',
        instance: 'qq_main',
        conversation: 'qq:1000000001:group:50001',
        conversationType: 'group',
        actor: 'qq:user:20001',
        messageId: '601',
        own: false,
        addressed: false,
        attention: 'normal',
      },
    })!;
    const reaction = h.store.receive({
      key: 'face-reaction',
      kind: 'notice:group_msg_emoji_like:',
      at: Date.now() + 1000,
      text: 'group_msg_emoji_like',
      payload: { message_id: 601, operator_id: 20001, likes: [{ emoji_id: '424', count: 1 }, { emoji_id: '128077', count: 1 }] },
      source: {
        platform: 'qq',
        accountId: '1000000001',
        instance: 'qq_main',
        conversation: 'qq:1000000001:group:50001',
        conversationType: 'group',
        actor: 'qq:user:20001',
        own: false,
        addressed: false,
        attention: 'ambient',
      },
    })!;

    const observed = new ChatRecord(h.store, 'qq:1000000001:group:50001', {}, { limit: 300 }, undefined, h.host.recordFormatters())
      .observe([msg, reaction]);
    assert.match(observed, /\[image 0\]\[face 424 续标识\]/);
    assert.match(observed, /reacted \[emoji 424 续标识\]\[emoji 128077 👍\]/);

    // ctx.images keeps message image at index 0 and appends face image at index 1!
    const imgs = h.host.images(msg);
    assert.equal(imgs.length, 2);
    assert.match(imgs[0]!.label, /image 0/);
    assert.equal(imgs[1]!.label, 'QQ system face 424 续标识, as it looks:');
    assert.deepEqual(await imgs[1]!.load(), { data: PNG, mimeType: 'image/png' });
  } finally {
    await h.cleanup();
  }
});

// ============================================================================
// 7. Qzone Share: share_qzone_post, permission gating, & ADR-0008/0013
// ============================================================================

test('share_qzone_post shares listed/own posts verbatim, preserves notice, enforces ADR-0008 outcomes, and obeys permission gating', async () => {
  const post = (tid: string) => ({
    cell_common: { feed_id: tid },
    cell_operation: { share_outside: { share_access_resource: { resource_id: `v2_${tid}` } } },
  });
  const card = '{"app":"com.tencent.miniapp.lua","meta":{"miniapp":{"legacyUrl":"https://mobile.qzone.qq.com/l?a=311\\u0026i=bb"}},"config":{"token":"t"}}';
  const notice = '你的空间有权限，如继续分享，该内容可通过链接查看。';
  let shareFail = false;
  let sendFail = false;

  const mock = makeMockClient({
    raw: async (action, params = {}) => {
      if (action === 'get_qzone_public_feeds') return { feeds: [post('aa'), post('bb')], next_cursor: 'c1' };
      if (action === 'get_qzone_feed_detail') return { feed: post(String(params.tid)) };
      if (action === 'get_qzone_share_ark') {
        if (shareFail) throw new SnowLumaApiError({ status: 'failed', retcode: 100, data: null, wording: '该空间动态暂不支持分享' });
        const own = (params.feed as ReturnType<typeof post>).cell_common.feed_id === 'own';
        return { ark: card, notice: own ? notice : null };
      }
      if (action === 'send_private_msg' && sendFail) throw new Error('receipt lost');
      return { message_id: -7 };
    },
  });

  const h = makeHarness({
    apps: { qq_main: { app: 'snowluma', accountId: '1000000001' } },
    deps: { createClient: () => mock.client },
  });

  try {
    await h.manager.start();

    // 1. Share listed post from recorded get_qzone_public_feeds source.
    const feedsRes = await h.runTool('qq_main__get_qzone_public_feeds', {});
    const sourceId = feedsRes.json.sourceId;
    const shared = await h.runTool('qq_main__share_qzone_post', { tid: 'bb', source: sourceId, user_id: 20001 });
    assert.equal(shared.json.outcome, 'success');
    assert.equal(shared.json.card, card);
    assert.deepEqual(shared.json.receipt, { message_id: -7 });
    const sendCall = mock.calls.findLast(c => c.action === 'send_private_msg');
    assert.deepEqual(sendCall?.params, { user_id: 20001, message: [{ type: 'json', data: { data: card } }] });

    // Validation errors reject pre-dispatch.
    await assert.rejects(h.runTool('qq_main__share_qzone_post', { tid: 'zz', source: sourceId, user_id: 20001 }), /does not appear/);
    await assert.rejects(h.runTool('qq_main__share_qzone_post', { tid: 'bb', user_id: 20001, group_id: 50001 }), /exactly one/);

    // 2. Share own post with Qzone notice.
    const ownShared = await h.runTool('qq_main__share_qzone_post', { tid: 'own', group_id: 50001 });
    assert.equal(ownShared.json.notice, notice);
    assert.equal(ownShared.json.card, card);

    // 3. Refused share fails before sending (ADR-0008 -> failed, no send_* dispatched).
    const sendsBefore = mock.calls.filter(c => c.action.startsWith('send_')).length;
    shareFail = true;
    await assert.rejects(h.runTool('qq_main__share_qzone_post', { tid: 'refused', user_id: 20001 }), /暂不支持分享/);
    assert.equal(mock.calls.filter(c => c.action.startsWith('send_')).length, sendsBefore);
    assert.equal(h.store.actions().find(a => a.args.tid === 'refused')?.status, 'failed');
    shareFail = false;

    // 4. Lost send receipt stays unknown and deduplicates on retry without re-signing or re-sending!
    sendFail = true;
    await assert.rejects(h.runTool('qq_main__share_qzone_post', { tid: 'lost1', user_id: 20001 }), /"outcome":"unknown"/);
    const callsAfterFirstLost = mock.calls.length;
    await assert.rejects(h.runTool('qq_main__share_qzone_post', { tid: 'lost1', user_id: 20001 }), /"reused":true/);
    assert.equal(mock.calls.length, callsAfterFirstLost);
  } finally {
    await h.cleanup();
  }

  // Permission gating checks:
  // (a) Denying get_qzone_share_ark hides share_qzone_post.
  for (const [deny, expectOffered] of [
    [['get_qzone_share_ark'], false],
    [['send_private_msg', 'send_group_msg'], false],
    [['send_private_msg'], true],
  ] as const) {
    const m = makeMockClient();
    const g = makeHarness({
      apps: { qq_main: { app: 'snowluma', accountId: '1000000001', tools: { allow: '*', deny: [...deny] } } },
      deps: { createClient: () => m.client },
    });
    try {
      await g.manager.start();
      const offered = g.tools().some(t => t.name === 'qq_main__share_qzone_post');
      assert.equal(offered, expectOffered, `deny=${deny.join(',')}`);
      if (deny.length === 1 && deny[0] === 'send_private_msg') {
        // Offered for groups, but attempting to send to private fails pre-dispatch without sending!
        await assert.rejects(g.runTool('qq_main__share_qzone_post', { tid: 'own', user_id: 20001 }), /"outcome":"failed"/);
        assert.equal(m.calls.filter(c => c.action === 'send_private_msg').length, 0);
      }
    } finally {
      await g.cleanup();
    }
  }
});

// ============================================================================
// 8. Media (ADR-0029), Chat Files, Display Projection, encodeMedia & Import Hygiene
// ============================================================================

test('media hooks, read_chat_file, display projection, encodeMedia, and strict zero-legacy-import hygiene all work', async () => {
  const voiceBytes = Buffer.concat([Buffer.from([0xff, 0xfb, 0x90, 0x00]), Buffer.alloc(413)]);
  const fakePdf = Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Page >>\nendobj\n%%EOF\n');
  let videoAttempts = 0;

  const mock = makeMockClient({
    raw: async (action, params = {}) => {
      if (action === 'get_record') return { base64: voiceBytes.toString('base64') };
      if (action === 'get_msg') {
        return { message: [{ type: 'video', data: { file: 'clip.mp4', url: 'https://fresh.qq.com/clip.mp4' } }] };
      }
      if (action === 'get_group_file_url') {
        return { url: `https://files.qq.com/${params.file_id}` };
      }
      return { message_id: -1 };
    },
  });

  const h = makeHarness({
    apps: { qq_main: { app: 'snowluma', accountId: '1000000001' } },
    deps: {
      createClient: () => mock.client,
      fetchUrl: async url => {
        if (url === 'https://expired.qq.com/clip.mp4') {
          videoAttempts++;
          throw new Error('HTTP 403 Forbidden');
        }
        if (url === 'https://fresh.qq.com/clip.mp4') {
          videoAttempts++;
          return { data: Buffer.from('mp4-bytes'), type: 'application/octet-stream', url };
        }
        if (url.endsWith('/pdf-id')) return { data: fakePdf, type: 'application/pdf', url };
        if (url.endsWith('/notes-id')) return { data: Buffer.from('Hello UTF-8 notes!\nLine 2'), type: 'text/plain', url };
        if (url.endsWith('/bin-id')) return { data: Buffer.from([0, 1, 2, 3]), type: 'application/octet-stream', url };
        return { data: PNG, type: 'image/png', url };
      },
    },
  });

  try {
    await h.manager.start();

    // Voice, video (with HTTP 403 -> get_msg retry), and PDF file media hooks (ADR-0029).
    const mediaEvent = h.store.receive({
      key: 'qq-media-bundle',
      kind: 'message',
      at: Date.now(),
      text: '[record][video][file]',
      payload: {
        message_id: 701,
        message: [
          { type: 'record', data: { file: 'voice.amr' } },
          { type: 'video', data: { file: 'clip.mp4', url: 'https://expired.qq.com/clip.mp4' } },
          { type: 'file', data: { name: 'paper.pdf', file_id: 'pdf-id', file_size: fakePdf.length } },
        ],
      },
      source: {
        platform: 'qq',
        accountId: '1000000001',
        instance: 'qq_main',
        conversation: 'qq:1000000001:group:50001',
        conversationType: 'group',
        actor: 'qq:user:20001',
        messageId: '701',
        own: false,
        addressed: false,
        attention: 'normal',
      },
    })!;
    const media = h.host.media(mediaEvent);
    assert.deepEqual(media.map(m => m.kind), ['voice', 'video', 'document']);
    const loadedVoice = await loadEventMedia({ maxMediaBytes: 1_000_000, maxMediaSeconds: 60 }, media[0]!);
    assert.equal(loadedVoice.mimeType, 'audio/mpeg');
    const loadedVideo = await media[1]!.load!(1_000_000);
    assert.equal(loadedVideo.mimeType, 'video/mp4');
    assert.equal(videoAttempts, 2, 'expired video URL must retry once via get_msg');
    const loadedPdf = await loadEventMedia({ maxMediaBytes: 1_000_000, maxMediaSeconds: 60 }, media[2]!);
    assert.equal(loadedPdf.mimeType, 'application/pdf');

    // read_chat_file reads UTF-8 text and rejects binary NUL payloads.
    const fileEvent = h.store.receive({
      key: 'qq-text-file',
      kind: 'message',
      at: Date.now(),
      text: '[file]',
      payload: {
        message: [
          { type: 'file', data: { name: 'notes.md', file_id: 'notes-id', file_size: 25 } },
          { type: 'file', data: { name: 'broken.txt', file_id: 'bin-id', file_size: 4 } },
        ],
      },
      source: {
        platform: 'qq',
        accountId: '1000000001',
        instance: 'qq_main',
        conversation: 'qq:1000000001:group:50002',
        conversationType: 'group',
        actor: 'qq:user:20001',
        own: false,
        addressed: false,
        attention: 'normal',
      },
    })!;
    const readText = await h.runTool('qq_main__read_chat_file', { id: eventRef(fileEvent.id) });
    assert.equal(readText.json.name, 'notes.md');
    assert.equal(readText.json.text, 'Hello UTF-8 notes!\nLine 2');
    await assert.rejects(h.runTool('qq_main__read_chat_file', { id: fileEvent.id, name: 'broken.txt' }), /binary/);

    // Display projection for QQ Ark JSON card events & outgoing actions.
    const cardJson = JSON.stringify({
      app: 'com.tencent.miniapp_01',
      meta: {
        detail_1: {
          title: '哔哩哔哩',
          desc: '雨夜窗边白噪音',
          qqdocurl: 'https://b23.tv/rain',
          preview: 'i0.hdslb.com/bfs/archive/rain.jpg',
        },
      },
    });
    const parsedCard = parseQqJsonCard(cardJson)!;
    assert.equal(formatQqJsonCardSummary(parsedCard), '哔哩哔哩: 雨夜窗边白噪音 | https://b23.tv/rain');

    const cardEvent = h.store.receive({
      key: 'qq-card-event',
      kind: 'message',
      at: Date.now(),
      text: '[json]',
      payload: {
        sender: { card: '阿林' },
        group_name: '音乐群',
        message: [{ type: 'json', data: { data: cardJson } }],
      },
      source: {
        platform: 'qq',
        accountId: '1000000001',
        instance: 'qq_main',
        conversation: 'qq:1000000001:group:50001',
        conversationType: 'group',
        conversationName: '音乐群',
        actor: 'qq:user:20001',
        actorName: '阿林',
        own: false,
        addressed: false,
        attention: 'normal',
      },
    })!;
    const projectedEvent = projectEventDisplay(cardEvent, h.host.displayProjectors());
    assert.equal(projectedEvent.sender, '阿林');
    assert.equal(projectedEvent.sourceName, '音乐群');
    assert.equal(projectedEvent.message?.parts[0]?.kind, 'card');
    assert.match(projectedEvent.message?.parts[0]?.text ?? '', /哔哩哔哩: 雨夜窗边白噪音/);

    const projectedAction = projectActionDisplay(
      {
        id: 'a:1',
        key: 'k:1',
        fingerprint: 'f:1',
        kind: 'qq_main__send_group_msg',
        args: { group_id: 50001, message: [{ type: 'text', data: { text: 'Hi!' } }] },
        sources: [],
        status: 'success',
        result: { message_id: -1 },
        createdAt: Date.now(),
      },
      [...h.host.displayProjectors(), snowlumaDisplayProjector],
    );
    assert.equal(projectedAction.message?.direction, 'outgoing');
    assert.deepEqual(projectedAction.message?.parts, [{ kind: 'text', text: 'Hi!' }]);

    // encodeMedia encodes binary assets as base64:// URIs.
    const inst = h.host.get('qq_main')!;
    assert.equal(
      inst.encodeMedia('qq_main__send_group_msg', { data: PNG, mimeType: 'image/png' }),
      `base64://${PNG.toString('base64')}`,
    );

    // Static import hygiene: src/apps/snowluma/** has zero imports from src/adapters/*, src/plugins/*, or packages/*.
    const snowlumaDir = new URL('../src/apps/snowluma/', import.meta.url);
    const files = readdirSync(snowlumaDir).filter(name => name.endsWith('.ts'));
    assert.ok(files.length >= 9);
    for (const file of files) {
      const content = readFileSync(new URL(file, snowlumaDir), 'utf8');
      assert.doesNotMatch(content, /from\s+['"][^'"]*(?:\/adapters\/|\/plugins\/|\/packages\/)/, `${file} must not import legacy adapters/plugins`);
    }
  } finally {
    await h.cleanup();
  }
});

test('reconnect recovery captures group anchor, guards unverified calls pre-dispatch, and respects fetch_ptt_text/get_record denial', async () => {
  let historyCalls = 0;
  const mock = makeMockClient({
    raw: async (action, params = {}) => {
      if (action === 'get_group_msg_history') {
        historyCalls++;
        if (historyCalls === 1) {
          return {
            messages: [
              { message_id: 801, time: 1764500100, user_id: 20001, message: [{ type: 'text', data: { text: 'Before drop' } }] },
            ],
          };
        }
        assert.equal(params.message_id, 801, 'reconnect recovery must pass captured anchor');
        return {
          messages: [
            { message_id: 802, time: 1764500200, user_id: 20001, message: [{ type: 'text', data: { text: 'Missed while offline' } }] },
          ],
        };
      }
      return { message_id: -42 };
    },
  });

  const h = makeHarness({
    apps: {
      qq_main: {
        app: 'snowluma',
        accountId: '1000000001',
        tools: { allow: '*', deny: ['fetch_ptt_text', 'get_record'] },
        settings: { groups: [50001] },
      },
    },
    deps: { createClient: () => mock.client },
  });

  try {
    await h.manager.start();
    assert.equal(historyCalls, 1);

    // Denying fetch_ptt_text suppresses both platformNotes and incoming voice observation hints.
    assert.equal(h.host.platformNotes().some(line => line.includes('fetch_ptt_text')), false);
    const voiceEvent = h.store.receive({
      key: 'qq-denied-voice',
      kind: 'message',
      at: Date.now(),
      text: '[record]',
      payload: { message: [{ type: 'record', data: { file: 'v.amr' } }] },
      source: {
        platform: 'qq',
        accountId: '1000000001',
        instance: 'qq_main',
        conversation: 'qq:1000000001:group:50002',
        conversationType: 'group',
        actor: 'qq:user:20001',
        own: false,
        addressed: false,
        attention: 'normal',
      },
    })!;
    assert.equal(h.host.observation([voiceEvent], h.thought).some(line => line.includes('fetch_ptt_text')), false);
    await assert.rejects(h.host.media(voiceEvent)[0]!.load!(1_000_000), /not enabled get_record/);

    // Simulate connection drop: sends fail pre-dispatch (ADR-0008 -> failed, never unknown).
    mock.emit('close');
    const whileDown = await h.runTool('qq_main__send_group_msg', {
      group_id: 50001,
      message: [{ type: 'text', data: { text: 'Offline send' } }],
    });
    assert.equal(whileDown.json.outcome.status, 'failed');
    assert.match(JSON.stringify(whileDown.json.outcome.result), /not connected/);

    // Simulate reconnect: background recovery re-verifies account and recovers missed message 802 from anchor 801.
    mock.emit('open');
    await h.host.get('qq_main')!.idle();
    assert.equal(historyCalls, 2);
    const recovered = h.store.messageById('qq:1000000001:group:50001', 802);
    assert.ok(recovered, 'missed message 802 should be recovered after reconnect');

    const backOnline = await h.runTool('qq_main__send_group_msg', {
      group_id: 50001,
      message: [{ type: 'text', data: { text: 'Back online' } }],
    });
    assert.equal(backOnline.json.outcome.status, 'success');
  } finally {
    await h.cleanup();
  }
});

test('view_face delegates binary PNG attachment to call.attachImageData when provided by AppHost', async () => {
  const archive = makeZip({ '424/png/424.png': { data: PNG, deflate: true } });
  const mock = makeMockClient({
    raw: async action => action === 'fetch_sys_faces'
      ? { packs: [{ emojis: [{ q_sid: '424', q_des: '/续标识', url: 'https://wa.qq.com/sysemoji/424.zip' }] }] }
      : {},
  });
  const app = createSnowlumaApp({
    createClient: () => mock.client,
    fetchUrl: async url => ({ data: archive, type: 'application/zip', url }),
  });

  const tools = new Map<string, any>();
  const starts: (() => Promise<void> | void)[] = [];
  const disposes: (() => Promise<void> | void)[] = [];
  const storage = new Map<string, unknown>();
  const controller = new AbortController();

  await app.setup({
    appId: 'snowluma',
    instanceId: 'qq_main',
    account: { platform: 'qq', accountId: '1000000001' },
    settings: { features: { stickers: false, faces: true, qzoneShare: false } },
    permissions: { allow: '*', deny: [] },
    directory: '.',
    dataDirectory: '.',
    signal: controller.signal,
    credential: () => undefined,
    log: () => {},
    storage: {
      get: <T = unknown>(key: string, fallback?: T) => (storage.has(key) ? storage.get(key) as T : fallback),
      set: (key, value) => { storage.set(key, value); },
    },
    tool: tool => { tools.set(tool.name, tool); },
    catalog: () => {},
    activity: () => {},
    promptNote: () => {},
    publish: () => {},
    observe: () => {},
    images: () => {},
    media: () => {},
    display: () => {},
    recordFormatter: () => {},
    encodeMedia: () => {},
    resolveMedia: () => {},
    onStart: fn => { starts.push(fn); },
    every: () => {},
    background: () => {},
    onDispose: fn => { disposes.push(fn); },
  });

  try {
    for (const start of starts) await start();
    const attached: { label: string; data: Uint8Array; mimeType: string }[] = [];
    const viewFace = tools.get('view_face');
    assert.ok(viewFace);
    const result = await viewFace.execute(
      { id: '424' },
      {
        signal: controller.signal,
        reviewing: false,
        record: () => ({ sourceId: 'e:1', result: null }),
        attachImages: async () => ({ attached: [], failed: [], omitted: [] }),
        attachImageData: (label: string, image: { data: Uint8Array; mimeType: string }) => {
          attached.push({ label, data: image.data, mimeType: image.mimeType });
        },
        action: async () => { throw new Error('unexpected action'); },
        apps: {
          list: () => [],
          allowed: () => true,
          query: async () => null,
          action: async () => { throw new Error('unexpected apps.action'); },
          perform: async () => { throw new Error('unexpected apps.perform'); },
        },
      },
    );
    assert.equal(result, undefined, 'image-only tool returns undefined so AppHost emits caption + image without JSON noise');
    assert.equal(attached.length, 1);
    assert.equal(attached[0]!.label, 'QQ system face 424 续标识, as it looks:');
    assert.equal(attached[0]!.mimeType, 'image/png');
    assert.deepEqual(Buffer.from(attached[0]!.data), PNG);
  } finally {
    for (const dispose of disposes) await dispose();
  }
});
