import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Check } from 'typebox/value';
import { WebSocketServer, type WebSocket as WsSocket } from 'ws';
import {
  defineApp,
  NativeApiError,
  type AppDefinition,
} from '../src/app-sdk.js';
import {
  loadAppCatalogFromFile,
  validateAccountId,
  validateSettings,
} from '../src/app-manifest.js';
import { AppRegistry } from '../src/app-registry.js';
import { AppHost } from '../src/app-host.js';
import { AppManager, type AppsRuntimeConfig } from '../src/app-manager.js';
import { projectActionDisplay, projectEventDisplay } from '../src/display-message.js';
import { ChatRecord, observationText } from '../src/record.js';
import { Store } from '../src/store.js';
import { ToolRuntime, type ThoughtContext } from '../src/tool-runtime.js';
import {
  createTelegramRegistration,
  loadTelegramStaticCatalog,
  TELEGRAM_MANIFEST,
  TelegramClient,
} from '../src/apps/telegram/index.js';
import {
  createDiscordRegistration,
  DISCORD_API_VERSION,
  DISCORD_FREQUENT_OPERATIONS,
  DISCORD_MANIFEST,
  DISCORD_OPERATIONS,
  loadDiscordStaticCatalog,
} from '../src/apps/discord/index.js';
import { config as makeBaseConfig } from './helpers.js';

const DISCORD_MAIN_ID = '1234567890123456789';
const DISCORD_ALT_ID = '2345678901234567890';
const DISCORD_MAIN_TOKEN = 'MTIzNDU2Nzg5.MAIN_DISCORD_TOKEN.SECRET_MAIN';
const DISCORD_ALT_TOKEN = 'MjM0NTY3ODkw.ALT_DISCORD_TOKEN.SECRET_ALT';
const TELEGRAM_MAIN_ID = '1000000002';
const TELEGRAM_MAIN_TOKEN = '1000000002:FAKE_TELEGRAM_BOT_SECRET_TOKEN';

function makeTempDir(prefix = 'qiuyue-chat-builtins-'): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function tgJsonResponse(result: unknown): Response {
  return new Response(JSON.stringify({ ok: true, result }), {
    headers: { 'content-type': 'application/json' },
  });
}

function bindAppHost(store: Store, host: AppHost) {
  const cfg = makeBaseConfig();
  cfg.adapters = [];
  const thought: ThoughtContext = {
    generation: store.settings().generation,
    sources: new Set(),
    triggers: new Set(),
    lifeOnly: false,
  };
  const runtime = new ToolRuntime(cfg, store, () => thought, host);
  const tools = host.bind(runtime)([]);
  const run = async (name: string, args: Record<string, unknown> = {}) => {
    const tool = tools.find(item => item.name === name);
    assert.ok(tool, `tool ${name} not found`);
    const res = await tool.execute('test', args);
    return JSON.parse((res.content[0] as { text: string }).text);
  };
  return { run, tools, thought, runtime };
}

function allEvents(store: Store) {
  const rows = store.db.prepare('SELECT id FROM events ORDER BY rowid ASC').all() as { id: string }[];
  return rows.map(row => store.event(row.id)!).filter(Boolean);
}

async function waitUntil(predicate: () => boolean, timeoutMs = 3000) {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error('Timed out waiting for condition.');
    await new Promise(resolve => setTimeout(resolve, 15));
  }
}

interface RecordedRestRequest {
  method: string;
  path: string;
  headers: http.IncomingHttpHeaders;
  bodyText: string;
  bodyBuffer: Buffer;
}

async function createMockDiscordServer(t: TestContext, botId: string, botToken: string, username = 'qiuyue_bot') {
  const restRequests: RecordedRestRequest[] = [];
  const wsReceived: any[] = [];
  const sockets = new Set<WsSocket>();
  const state = {
    meId: botId,
    meUsername: username,
    readyUserId: botId,
    heartbeatInterval: 60,
    closeCodeOnIdentify: 0,
    restOverride: null as ((req: RecordedRestRequest) => { status: number; body?: unknown; drop?: boolean } | null) | null,
    nextSeq: 1,
    nextMsgId: 900001,
  };

  const server = http.createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    const bodyBuffer = Buffer.concat(chunks);
    const record: RecordedRestRequest = {
      method: request.method ?? 'GET',
      path: request.url ?? '/',
      headers: request.headers,
      bodyText: bodyBuffer.toString('utf8'),
      bodyBuffer,
    };
    restRequests.push(record);

    const override = state.restOverride?.(record);
    if (override) {
      if (override.drop) {
        request.socket.destroy();
        return;
      }
      if (override.status === 204) {
        response.writeHead(204);
        response.end();
        return;
      }
      response.writeHead(override.status, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify(override.body ?? {}));
      return;
    }

    if (record.headers.authorization !== `Bot ${botToken}`) {
      response.writeHead(401, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ code: 0, message: '401: Unauthorized' }));
      return;
    }

    if (record.method === 'GET' && record.path === '/api/v10/users/@me') {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ id: state.meId, username: state.meUsername, bot: true }));
      return;
    }

    if (record.method === 'POST' && /^\/api\/v10\/channels\/\d+\/messages$/.test(record.path)) {
      const channelId = record.path.split('/')[4]!;
      const msgId = String(state.nextMsgId++);
      let content = '';
      if ((record.headers['content-type'] ?? '').includes('application/json')) {
        try {
          content = JSON.parse(record.bodyText).content ?? '';
        } catch {
          /* ignore */
        }
      }
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ id: msgId, channel_id: channelId, content, author: { id: botId, username: state.meUsername } }));
      return;
    }

    if (record.method === 'GET' && /^\/api\/v10\/channels\/\d+\/messages/.test(record.path)) {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify([{ id: '800001', channel_id: '555', content: `History from ${username}` }]));
      return;
    }

    if (record.method === 'PUT' && /\/reactions\/.+\/@me$/.test(record.path)) {
      response.writeHead(204);
      response.end();
      return;
    }
    if (record.method === 'DELETE' && /\/reactions\/.+\/@me$/.test(record.path)) {
      response.writeHead(204);
      response.end();
      return;
    }
    if (record.method === 'DELETE' && /^\/api\/v10\/channels\/\d+\/messages\/\d+$/.test(record.path)) {
      response.writeHead(204);
      response.end();
      return;
    }
    if (record.method === 'POST' && /^\/api\/v10\/channels\/\d+\/typing$/.test(record.path)) {
      response.writeHead(204);
      response.end();
      return;
    }

    response.writeHead(404, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ code: 10003, message: 'Unknown Channel' }));
  });

  const wss = new WebSocketServer({ server, path: '/gateway' });
  wss.on('connection', socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.send(JSON.stringify({ op: 10, d: { heartbeat_interval: state.heartbeatInterval } }));
    socket.on('message', bytes => {
      const frame = JSON.parse(bytes.toString('utf8'));
      wsReceived.push(frame);
      if (frame.op === 1) {
        socket.send(JSON.stringify({ op: 11, d: null }));
        return;
      }
      if (frame.op === 2) {
        if (state.closeCodeOnIdentify) {
          socket.close(state.closeCodeOnIdentify, 'Rejected');
          return;
        }
        const address = server.address();
        const port = address && typeof address === 'object' ? address.port : 0;
        socket.send(
          JSON.stringify({
            op: 0,
            s: state.nextSeq++,
            t: 'READY',
            d: {
              v: 10,
              user: { id: state.readyUserId, username: state.meUsername, bot: true },
              session_id: `sess-${botId}`,
              resume_gateway_url: `ws://127.0.0.1:${port}/gateway`,
            },
          }),
        );
        return;
      }
      if (frame.op === 6) {
        socket.send(JSON.stringify({ op: 0, s: state.nextSeq++, t: 'RESUMED', d: {} }));
      }
    });
  });

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const port = address.port;

  t.after(async () => {
    for (const socket of sockets) socket.terminate();
    await new Promise<void>(resolve => wss.close(() => server.close(() => resolve())));
  });

  const dispatch = (eventName: string, data: unknown) => {
    const frame = JSON.stringify({ op: 0, s: state.nextSeq++, t: eventName, d: data });
    for (const socket of sockets) if (socket.readyState === 1) socket.send(frame);
  };
  const sendOp = (op: number, d: unknown) => {
    const frame = JSON.stringify({ op, d });
    for (const socket of sockets) if (socket.readyState === 1) socket.send(frame);
  };

  return {
    apiBaseUrl: `http://127.0.0.1:${port}/api/v10`,
    gatewayUrl: `ws://127.0.0.1:${port}/gateway?v=10&encoding=json`,
    state,
    restRequests,
    wsReceived,
    sockets,
    dispatch,
    sendOp,
  };
}

// ============================================================================
// 1. Offline static manifest, catalog, accountIdPattern, and isolation checks
// ============================================================================

test('TELEGRAM_MANIFEST and DISCORD_MANIFEST plus static catalogs validate offline through AppRegistry (ADR-0020)', () => {
  const registry = new AppRegistry({
    builtins: [createTelegramRegistration(), createDiscordRegistration()],
  });

  assert.deepEqual(registry.diagnostics(), []);
  assert.deepEqual(registry.list().map(entry => entry.id), ['telegram', 'discord']);

  const tgEntry = registry.get('telegram')!;
  assert.equal(tgEntry.origin, 'builtin');
  assert.equal(tgEntry.manifest.apiVersion, 3);
  assert.equal(tgEntry.manifest.category, 'chat');
  assert.equal(tgEntry.manifest.defaultEnabled, false);
  assert.equal(tgEntry.manifest.catalogFile, 'catalog.json');
  assert.equal(tgEntry.traits.multiInstance, true);
  assert.equal(tgEntry.traits.reload, 'restart');
  assert.equal(tgEntry.traits.essential, true);
  assert.equal(tgEntry.traits.account?.platform, 'telegram');
  assert.equal(tgEntry.traits.account?.required, true);
  assert.equal(tgEntry.traits.account?.defaultTokenEnv, 'TELEGRAM_BOT_TOKEN');

  const dcEntry = registry.get('discord')!;
  assert.equal(dcEntry.origin, 'builtin');
  assert.equal(dcEntry.manifest.apiVersion, 3);
  assert.equal(dcEntry.manifest.name, 'Discord');
  assert.equal(dcEntry.manifest.version, '1.0.0');
  assert.equal(dcEntry.manifest.category, 'chat');
  assert.equal(dcEntry.manifest.apiVersionLabel, DISCORD_API_VERSION);
  assert.equal(dcEntry.manifest.defaultEnabled, false);
  assert.equal(dcEntry.manifest.catalogFile, 'catalog.json');
  assert.equal(dcEntry.traits.multiInstance, true);
  assert.equal(dcEntry.traits.reload, 'restart');
  assert.equal(dcEntry.traits.essential, true);
  assert.equal(dcEntry.traits.account?.platform, 'discord');
  assert.equal(dcEntry.traits.account?.accountIdPattern, '^[1-9][0-9]{16,20}$');
  assert.equal(dcEntry.traits.account?.required, true);
  assert.equal(dcEntry.traits.account?.defaultTokenEnv, 'DISCORD_BOT_TOKEN');

  // Verify static Telegram catalog matches @grammyjs/types ApiMethods and expands $ref schemas
  const tgCatalog = registry.catalog('telegram')!;
  assert.equal(tgCatalog.source?.name, '@grammyjs/types');
  assert.equal(tgCatalog.source?.license, 'MIT');
  const declarations = readFileSync(new URL('../node_modules/@grammyjs/types/methods.d.ts', import.meta.url), 'utf8');
  const methodNames = [...declarations.matchAll(/^    ([a-zA-Z0-9_]+)(?:\(|: ApiMethods<F>)/gm)].map(m => m[1]);
  assert.equal(methodNames.length, 187);
  assert.deepEqual(tgCatalog.actions.map(a => a.name).sort(), methodNames.sort());
  const sendMediaGroup = tgCatalog.actions.find(a => a.name === 'sendMediaGroup')!;
  assert.equal(Check(sendMediaGroup.inputSchema as any, { chat_id: '-100123', media: [{ type: 'photo', media: { file: '/tmp/photo.png' }, caption: 'ok' }] }), true);
  assert.equal(Check(sendMediaGroup.inputSchema as any, { chat_id: '-100123', media: [{ type: 'not_real', media: 'id' }] }), false);
  assert.equal(loadAppCatalogFromFile(fileURLToPath(new URL('../src/apps/telegram/catalog.json', import.meta.url))).actions.length, 187);

  // Verify static Discord catalog.json matches DISCORD_OPERATIONS & DISCORD_FREQUENT_OPERATIONS
  const dcCatalog = registry.catalog('discord')!;
  assert.equal(dcCatalog.source?.name, 'Discord REST API');
  assert.equal(dcCatalog.source?.version, 'discord-rest-v10');
  assert.equal(dcCatalog.actions.length, DISCORD_OPERATIONS.length);
  assert.deepEqual(dcCatalog.actions.map(a => a.name), DISCORD_OPERATIONS.map(op => op.name));
  assert.deepEqual(dcCatalog.frequent, DISCORD_FREQUENT_OPERATIONS);
  assert.ok(dcCatalog.actions.every(a => typeof a.category === 'string' && a.category.length > 0));
  assert.equal(loadAppCatalogFromFile(fileURLToPath(new URL('../src/apps/discord/catalog.json', import.meta.url))).actions.length, 44);
  assert.equal(loadDiscordStaticCatalog().actions.length, 44);
  assert.equal(loadTelegramStaticCatalog().actions.length, 187);

  // Settings schema validation
  assert.equal(validateSettings(TELEGRAM_MANIFEST.configSchema!, TELEGRAM_MANIFEST.defaults).valid, true);
  assert.equal(validateSettings(TELEGRAM_MANIFEST.configSchema!, { receive: 'webhook' }).valid, false);
  assert.equal(validateSettings(TELEGRAM_MANIFEST.configSchema!, { unknownKey: true }).valid, false);

  assert.equal(validateSettings(DISCORD_MANIFEST.configSchema!, DISCORD_MANIFEST.defaults).valid, true);
  assert.equal(validateSettings(DISCORD_MANIFEST.configSchema!, { intents: -1 }).valid, false);
  assert.equal(validateSettings(DISCORD_MANIFEST.configSchema!, { denyTools: ['deleteMessage'] }).valid, false);

  // Credential reference discovery
  const creds = registry.credentialReferences({
    telegram_main: { app: 'telegram' },
    discord_main: { app: 'discord', tokenEnv: 'DISCORD_MAIN_TOKEN' },
    discord_alt: { app: 'discord', tokenEnv: 'DISCORD_ALT_TOKEN' },
  });
  assert.ok(creds.some(c => c.appId === 'telegram' && c.instanceId === 'telegram_main' && c.name === 'TELEGRAM_BOT_TOKEN'));
  assert.ok(creds.some(c => c.appId === 'discord' && c.instanceId === 'discord_main' && c.name === 'DISCORD_MAIN_TOKEN'));
  assert.ok(creds.some(c => c.appId === 'discord' && c.instanceId === 'discord_alt' && c.name === 'DISCORD_ALT_TOKEN'));
});

test('accountIdPattern accepts 64-bit Discord Snowflakes and valid Telegram IDs, rejecting malformed IDs', () => {
  const dcAccount = DISCORD_MANIFEST.traits!.account!;
  assert.equal(validateAccountId(DISCORD_MAIN_ID, dcAccount), DISCORD_MAIN_ID);
  assert.equal(validateAccountId('98765432109876543210', dcAccount), '98765432109876543210');
  assert.equal(validateAccountId('112233445566778899', dcAccount), '112233445566778899');
  for (const bad of ['12345', '0123456789012345678', 'discord_bot', '', '-123456789012345678', '1234567890123456789012']) {
    assert.throws(() => validateAccountId(bad, dcAccount), /does not match|non-empty/);
  }
  assert.throws(() => validateAccountId(1234567890123456789 as unknown as string, dcAccount), /non-empty string/);

  const tgAccount = TELEGRAM_MANIFEST.traits!.account!;
  for (const good of ['42', '900', '1000000002', '7123456789']) {
    assert.equal(validateAccountId(good, tgAccount), good);
  }
  for (const bad of ['0', '0900', '-100', 'bot_user', '', '123456789012345678901']) {
    assert.throws(() => validateAccountId(bad, tgAccount), /does not match|non-empty/);
  }
});

test('built-in chat apps have zero imports from legacy src/adapters/*, src/plugins/*, or packages/*', () => {
  for (const dirName of ['telegram', 'discord']) {
    const dir = fileURLToPath(new URL(`../src/apps/${dirName}/`, import.meta.url));
    for (const file of readdirSync(dir)) {
      if (!file.endsWith('.ts')) continue;
      const content = readFileSync(join(dir, file), 'utf8');
      assert.doesNotMatch(content, /from\s+['"][^'"]*(?:adapters|plugins|packages)\//, `${dirName}/${file} must not import legacy paths`);
    }
  }
});

// ============================================================================
// 2. Telegram built-in App: polling, offset continuity, media, display, record, ADR-0008
// ============================================================================

test('Telegram App runs via AppManager/AppHost with strict namespacing, legacy offset continuity, polling, media, display, record, and ADR-0008 errors', async t => {
  const dir = makeTempDir('qiuyue-app-tg-');
  const store = new Store(':memory:');
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  // Seed legacy adapter cursor in SQLite to verify seamless post-migration offset continuity.
  store.setSetting(`adapter:telegram:${TELEGRAM_MAIN_ID}:offset`, 44);

  const drawingPath = join(dir, 'starry.png');
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);
  writeFileSync(drawingPath, pngBytes);
  const fakeDrawingId = 'drawing:11111111-2222-3333-4444-555555555555';

  const photoUpdate = {
    update_id: 44,
    message: {
      date: Math.floor(Date.parse('2026-10-28T13:00:00Z') / 1000),
      message_id: 101,
      chat: { id: -100555, type: 'supergroup', title: 'Stargazers' },
      from: { id: 7, first_name: 'Lin' },
      photo: [{ file_id: 'photo_1', width: 64, height: 64 }],
      caption: '@qiuyue_tg_bot Look at the sky',
      entities: [],
      caption_entities: [{ type: 'mention', offset: 0, length: 14 }],
    },
  };
  const voiceUpdate = {
    update_id: 45,
    message: {
      date: Math.floor(Date.parse('2026-10-28T13:00:05Z') / 1000),
      message_id: 102,
      chat: { id: -100555, type: 'supergroup', title: 'Stargazers' },
      message_thread_id: 17,
      from: { id: 7, first_name: 'Lin' },
      voice: { file_id: 'voice_1', duration: 4, file_size: 2048, mime_type: 'audio/ogg' },
    },
  };

  let pollReturnedFirst = false;
  let inFlightPolls = 0;
  let maxConcurrentPolls = 0;
  let sendMode: 'ok' | 'rejected' | 'unknown' = 'ok';
  let sendRequests = 0;
  let lastUploadForm: FormData | undefined;
  const pollOffsets: number[] = [];

  const fetcher = (async (url, init) => {
    const rawUrl = String(url);
    if (rawUrl.includes('/file/bot')) {
      if (rawUrl.endsWith('photos/p1.png')) {
        return new Response(new Uint8Array([1, 2, 3, 4]), { headers: { 'content-type': 'image/png' } });
      }
      if (rawUrl.endsWith('voice/v1.ogg')) {
        return new Response(new Uint8Array([9, 8, 7]), { headers: { 'content-type': 'application/octet-stream' } });
      }
    }
    const op = rawUrl.split('/').at(-1)!;
    if (op === 'getMe') return tgJsonResponse({ id: Number(TELEGRAM_MAIN_ID), username: 'qiuyue_tg_bot' });
    if (op === 'getWebhookInfo') return tgJsonResponse({ url: '' });
    if (op === 'getFile') {
      const body = JSON.parse(String(init?.body));
      if (body.file_id === 'photo_1') return tgJsonResponse({ file_id: 'photo_1', file_path: 'photos/p1.png', file_size: 4 });
      return tgJsonResponse({ file_id: 'voice_1', file_path: 'voice/v1.ogg', file_size: 3 });
    }
    if (op === 'getUpdates') {
      const body = JSON.parse(String(init?.body));
      inFlightPolls++;
      maxConcurrentPolls = Math.max(maxConcurrentPolls, inFlightPolls);
      try {
        if (body.timeout > 0) {
          pollOffsets.push(body.offset);
          if (!pollReturnedFirst) {
            pollReturnedFirst = true;
            return tgJsonResponse([photoUpdate, voiceUpdate]);
          }
          return await new Promise<Response>((_resolve, reject) => {
            init!.signal!.addEventListener('abort', () => reject(new Error('poll aborted')), { once: true });
          });
        }
        return tgJsonResponse([]);
      } finally {
        inFlightPolls--;
      }
    }
    if (op === 'sendPhoto') {
      lastUploadForm = init?.body as FormData;
      return tgJsonResponse({ message_id: 201, chat: { id: -100555, type: 'supergroup', title: 'Stargazers' } });
    }
    if (op === 'sendMessage') {
      sendRequests++;
      if (sendMode === 'rejected') {
        return new Response(
          JSON.stringify({ ok: false, error_code: 400, description: `Bad Request (${TELEGRAM_MAIN_TOKEN})` }),
          { status: 400, headers: { 'content-type': 'application/json' } },
        );
      }
      if (sendMode === 'unknown') {
        throw new Error(`network fail https://api.telegram.org/bot${TELEGRAM_MAIN_TOKEN}/sendMessage`);
      }
      return tgJsonResponse({ message_id: 200 + sendRequests, chat: { id: -100555, type: 'supergroup', title: 'Stargazers' } });
    }
    if (op === 'setMessageReaction') return tgJsonResponse(true);
    return tgJsonResponse(true);
  }) as typeof fetch;

  const drawingResolverApp: AppDefinition = defineApp({
    id: 'test-gallery',
    apiVersion: 3,
    traits: { multiInstance: false, reload: 'hot', essential: false },
    setup(ctx) {
      ctx.resolveMedia(ref =>
        ref === fakeDrawingId
          ? { data: pngBytes, mimeType: 'image/png', path: drawingPath, filename: 'starry.png' }
          : undefined,
      );
    },
  });

  const registry = new AppRegistry({
    builtins: [
      { manifest: drawingResolverApp, definition: drawingResolverApp },
      createTelegramRegistration({ fetcher, store, pollIdleDelayMs: 20, pollErrorDelayMs: 50, webhookWaitDelayMs: 50 }),
    ],
  });
  const host = new AppHost();
  const cfg: AppsRuntimeConfig = {
    appsDirectory: join(dir, 'apps'),
    appsDataDirectory: join(dir, 'data'),
    appReloadTimeoutMs: 5000,
    apps: {
      'test-gallery': true,
      telegram_main: {
        app: 'telegram',
        enabled: true,
        accountId: TELEGRAM_MAIN_ID,
        tokenEnv: 'TELEGRAM_BOT_TOKEN',
        tools: { allow: '*', deny: ['deleteChatPhoto'] },
        settings: { receive: 'polling', maxFileBytes: 1_000_000, pollTimeoutSeconds: 10 },
      },
    },
  };
  const manager = new AppManager({
    config: cfg,
    registry,
    host,
    store,
    credential: name => (name === 'TELEGRAM_BOT_TOKEN' ? TELEGRAM_MAIN_TOKEN : undefined),
  });

  await manager.start();
  t.after(async () => {
    await manager.stop();
  });

  // Strict <instanceId>__<op> naming & permissions
  const h = bindAppHost(store, host);
  assert.ok(h.tools.some(tool => tool.name === 'telegram_main__sendMessage'));
  assert.ok(!h.tools.some(tool => tool.name === 'telegram_main__deleteChatPhoto'));
  assert.equal(host.reviewAllowed('telegram_main__getMe'), true);
  assert.equal(host.reviewAllowed('telegram_main__sendMessage'), false);
  assert.equal(host.endsThought('telegram_main__sendMessage', { outcome: 'success' }), true);
  assert.equal(host.endsThought('telegram_main__sendMessage', { outcome: 'failed' }), false);

  // reload: 'restart' gating
  const reloadRes = await manager.reload('telegram_main');
  assert.equal(reloadRes.status, 'restart_required');
  assert.equal(reloadRes.restartRequired, true);

  // Wait for background polling to consume updates starting from legacy offset 44 and advance to 46
  await waitUntil(() => allEvents(store).some(ev => ev.source?.messageId === '102'));
  assert.equal(pollOffsets[0], 44, 'resumes polling from legacy adapter:telegram:<accountId>:offset');
  assert.equal(store.setting('app:telegram_main:offset'), 46);
  assert.equal(maxConcurrentPolls, 1);

  const events = allEvents(store);
  const photoEvent = events.find(ev => ev.source?.messageId === '101')!;
  const voiceEvent = events.find(ev => ev.source?.messageId === '102')!;
  assert.equal(photoEvent.source?.conversation, `telegram:${TELEGRAM_MAIN_ID}:group:-100555`);
  assert.equal(photoEvent.source?.conversationName, 'Stargazers');
  assert.equal(photoEvent.source?.actor, 'telegram:user:7');
  assert.equal(photoEvent.source?.addressed, true);
  assert.equal(voiceEvent.source?.conversation, `telegram:${TELEGRAM_MAIN_ID}:thread:-100555%2F17`);

  // Image & multimodal media perception (ADR-0029) without token leakage
  const imgs = host.images(photoEvent);
  assert.equal(imgs.length, 1);
  assert.ok(!imgs[0]!.label.includes(TELEGRAM_MAIN_TOKEN));
  const loadedImg = await imgs[0]!.load();
  assert.equal(loadedImg?.mimeType, 'image/png');

  const media = host.media(voiceEvent);
  assert.equal(media.length, 1);
  assert.equal(media[0]!.kind, 'voice');
  assert.equal(media[0]!.seconds, 4);
  const loadedVoice = await media[0]!.load!(100_000);
  assert.equal(loadedVoice.mimeType, 'audio/ogg');

  // Multipart upload via drawing:<uuid> preserves compact ref in ledger
  const photoSent = await h.run('telegram_main__sendPhoto', {
    chat_id: -100555,
    photo: fakeDrawingId,
    caption: 'My drawing!',
  });
  assert.equal(photoSent.outcome.status, 'success');
  assert.equal(store.actionById(photoSent.outcome.id)!.args.photo, fakeDrawingId);
  assert.ok(lastUploadForm instanceof FormData);
  assert.equal(lastUploadForm.get('photo'), 'attach://upload_0');

  // Display projection (incoming + outgoing)
  const projectedIn = projectEventDisplay(photoEvent, host.displayProjectors());
  assert.equal(projectedIn.sender, 'Lin');
  assert.equal(projectedIn.sourceName, 'Stargazers');
  assert.equal(projectedIn.message?.direction, 'incoming');
  assert.ok(projectedIn.message?.parts.some(p => p.kind === 'image'));

  const sentAction = store.actionById(photoSent.outcome.id)!;
  const projectedOut = projectActionDisplay(sentAction, host.displayProjectors());
  assert.equal(projectedOut.source, `telegram:${TELEGRAM_MAIN_ID}:group:-100555`);
  assert.equal(projectedOut.message?.direction, 'outgoing');
  assert.ok(projectedOut.message?.parts.some(p => p.kind === 'image' && p.url === `/api/gallery/${encodeURIComponent(fakeDrawingId)}/image`));

  // Record formatting through host.recordFormatters()
  const tgReply = await h.run('telegram_main__sendMessage', {
    chat_id: -100555,
    text: 'So clear tonight!',
    reply_parameters: { message_id: 101 },
  });
  assert.equal(tgReply.outcome.status, 'success');
  const conv = `telegram:${TELEGRAM_MAIN_ID}:group:-100555`;
  const recordPage = new ChatRecord(store, conv, {}, undefined, undefined, host.recordFormatters()).page(0, 50).text;
  assert.match(recordPage, /Chat record of group -100555 \(Stargazers\)/);
  assert.match(recordPage, /Lin: \[image\] @qiuyue_tg_bot Look at the sky/);
  assert.match(recordPage, /me: \[reply to #\w{8} \(Lin\)\] So clear tonight!/);

  // ADR-0008 error handling & token redaction
  const countBeforeMissing = sendRequests;
  const missingFile = await h.run('telegram_main__sendPhoto', {
    chat_id: -100555,
    photo: { file: join(dir, 'does-not-exist.png') },
  });
  assert.equal(missingFile.outcome.status, 'failed');
  assert.equal(sendRequests, countBeforeMissing);

  sendMode = 'rejected';
  const rejected = await h.run('telegram_main__sendMessage', { chat_id: -100555, text: 'bad-req' });
  assert.equal(rejected.outcome.status, 'failed');
  assert.ok(!JSON.stringify(rejected).includes(TELEGRAM_MAIN_TOKEN), 'token must be scrubbed from 4xx receipt');

  sendMode = 'unknown';
  const countBeforeUnknown = sendRequests;
  const unknown = await h.run('telegram_main__sendMessage', { chat_id: -100555, text: 'maybe-sent' });
  assert.equal(unknown.outcome.status, 'unknown');
  assert.ok(!JSON.stringify(unknown).includes(TELEGRAM_MAIN_TOKEN), 'token must be scrubbed from transport error');
  const retryUnknown = await h.run('telegram_main__sendMessage', { chat_id: -100555, text: 'maybe-sent' });
  assert.equal(retryUnknown.reused, true);
  assert.equal(sendRequests, countBeforeUnknown + 1, 'unknown outcome must not re-dispatch');

  // Direct TelegramClient transport check
  const brokenClient = new TelegramClient('https://api.telegram.org', TELEGRAM_MAIN_TOKEN, (async () => {
    throw new Error(`https://api.telegram.org/bot${TELEGRAM_MAIN_TOKEN}/sendMessage`);
  }) as typeof fetch);
  await assert.rejects(
    brokenClient.call('sendMessage', { chat_id: 1, text: 'x' }),
    error => error instanceof NativeApiError && !error.definitelyFailed() && !error.message.includes(TELEGRAM_MAIN_TOKEN),
  );
});

test('Telegram polling yields to setWebhook/deleteWebhook, resolves @alias channels, respects getFile deny, and classifies PDF/audio/video documents', async t => {
  const dir = makeTempDir('qiuyue-app-tg-edge-');
  const store = new Store(':memory:');
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  let pollCount = 0;
  let inFlight = 0;
  let maxInFlight = 0;
  let onPollStarted!: () => void;
  let pollStarted = new Promise<void>(resolve => { onPollStarted = resolve; });

  const fetcher = (async (url, init) => {
    const op = String(url).split('/').at(-1)!;
    const body = init?.body && typeof init.body === 'string' ? JSON.parse(init.body) : {};
    if (op === 'getMe') return tgJsonResponse({ id: Number(TELEGRAM_MAIN_ID), username: 'edge_bot' });
    if (op === 'getWebhookInfo') return tgJsonResponse({ url: '' });
    if (op === 'getUpdates') {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        if (body.timeout > 0) {
          pollCount++;
          onPollStarted();
          return await new Promise<Response>((_resolve, reject) => {
            init!.signal!.addEventListener('abort', () => reject(new Error('poll aborted')), { once: true });
          });
        }
        return tgJsonResponse([
          {
            update_id: 10,
            message: {
              message_id: 1,
              date: Math.floor(Date.now() / 1000),
              chat: { id: 77, type: 'private' },
              from: { id: 77, first_name: 'Sam' },
              document: { file_id: 'pdf_1', file_name: 'paper.pdf', mime_type: 'application/pdf', file_size: 4096 },
            },
          },
        ]);
      } finally {
        inFlight--;
      }
    }
    if (op === 'sendMessage') {
      return tgJsonResponse({ message_id: 99, chat: { id: -100777, type: 'channel' } });
    }
    return tgJsonResponse(true);
  }) as typeof fetch;

  // Instance 1: polling enabled + getFile allowed
  const registry = new AppRegistry({
    builtins: [createTelegramRegistration({ fetcher, pollIdleDelayMs: 15, pollErrorDelayMs: 25, webhookWaitDelayMs: 30 })],
  });
  const host = new AppHost();
  const manager = new AppManager({
    config: {
      appsDirectory: join(dir, 'apps'),
      appsDataDirectory: join(dir, 'data'),
      appReloadTimeoutMs: 5000,
      apps: {
        tg_poll: {
          app: 'telegram',
          enabled: true,
          accountId: TELEGRAM_MAIN_ID,
          tokenEnv: 'TELEGRAM_BOT_TOKEN',
          settings: { receive: 'polling', pollTimeoutSeconds: 10 },
        },
      },
    },
    registry,
    host,
    store,
    credential: () => TELEGRAM_MAIN_TOKEN,
  });

  await manager.start();
  try {
    const h = bindAppHost(store, host);
    await pollStarted;
    assert.equal(pollCount, 1);

    // Explicit getUpdates yields running long poll and persists PDF document event
    const manualUpdates = await h.run('tg_poll__getUpdates', { timeout: 0 });
    assert.equal(manualUpdates.outcome.status, 'success');
    assert.equal(maxInFlight, 1, 'no overlapping update consumers');
    const pdfEvent = allEvents(store).find(ev => ev.source?.messageId === '1')!;
    const pdfMedia = host.media(pdfEvent);
    assert.equal(pdfMedia.length, 1);
    assert.equal(pdfMedia[0]!.kind, 'document');

    // @channel alias resolves canonical conversation after sendMessage
    const channelSend = await h.run('tg_poll__sendMessage', { chat_id: '@night_sky', text: 'hello channel' });
    assert.equal(channelSend.outcome.status, 'success');
    assert.equal(store.actionById(channelSend.outcome.id)!.conversation, `telegram:${TELEGRAM_MAIN_ID}:channel:-100777`);

    // setWebhook suspends polling; deleteWebhook resumes it
    assert.equal((await h.run('tg_poll__setWebhook', { url: 'https://example.com/hook' })).outcome.status, 'success');
    const countAfterWebhook = pollCount;
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(pollCount, countAfterWebhook, 'webhook suspends polling');

    pollStarted = new Promise<void>(resolve => { onPollStarted = resolve; });
    assert.equal((await h.run('tg_poll__deleteWebhook', {})).outcome.status, 'success');
    await pollStarted;
    assert.equal(pollCount, countAfterWebhook + 1, 'deleteWebhook resumes polling');
  } finally {
    await manager.stop();
    assert.equal(inFlight, 0);
  }

  // Instance 2: denying getFile suppresses image/media hooks
  const store2 = new Store(':memory:');
  t.after(() => store2.close());
  const host2 = new AppHost();
  const manager2 = new AppManager({
    config: {
      appsDirectory: join(dir, 'apps'),
      appsDataDirectory: join(dir, 'data2'),
      appReloadTimeoutMs: 5000,
      apps: {
        tg_no_file: {
          app: 'telegram',
          enabled: true,
          accountId: TELEGRAM_MAIN_ID,
          tokenEnv: 'TELEGRAM_BOT_TOKEN',
          tools: { allow: '*', deny: ['getFile'] },
          settings: { receive: 'manual' },
        },
      },
    },
    registry,
    host: host2,
    store: store2,
    credential: () => TELEGRAM_MAIN_TOKEN,
  });
  await manager2.start();
  try {
    const h2 = bindAppHost(store2, host2);
    await h2.run('tg_no_file__getUpdates', { timeout: 0 });
    const pdfEv2 = allEvents(store2).find(ev => ev.source?.messageId === '1')!;
    assert.deepEqual(host2.media(pdfEv2), [], 'denying getFile suppresses Telegram media downloads');
  } finally {
    await manager2.stop();
  }
});

test('Telegram essential startup aborts cleanly on missing token or mismatched getMe bot ID', async t => {
  const dir = makeTempDir('qiuyue-app-tg-fail-');
  const store = new Store(':memory:');
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const makeManager = (token: string | undefined, meId: number) => {
    const fetcher = (async url => {
      const op = String(url).split('/').at(-1);
      if (op === 'getMe') return tgJsonResponse({ id: meId, username: 'wrong_bot' });
      return tgJsonResponse({ url: '' });
    }) as typeof fetch;
    const registry = new AppRegistry({ builtins: [createTelegramRegistration({ fetcher })] });
    const host = new AppHost();
    return new AppManager({
      config: {
        appsDirectory: join(dir, 'apps'),
        appsDataDirectory: join(dir, 'data'),
        appReloadTimeoutMs: 5000,
        apps: {
          telegram_main: {
            app: 'telegram',
            enabled: true,
            accountId: TELEGRAM_MAIN_ID,
            tokenEnv: 'TELEGRAM_BOT_TOKEN',
            settings: { receive: 'manual' },
          },
        },
      },
      registry,
      host,
      store,
      credential: () => token,
    });
  };

  await assert.rejects(makeManager(undefined, Number(TELEGRAM_MAIN_ID)).start(), /TELEGRAM_BOT_TOKEN/);
  await assert.rejects(makeManager(TELEGRAM_MAIN_TOKEN, 999999999).start(), /does not match app instance/);
});

// ============================================================================
// 3. Dual Discord bots + Telegram coexisting in one AppHost / AppManager
// ============================================================================

test('Dual Discord bots (discord_main + discord_alt) and telegram_main coexist with independent Snowflakes, tokens, permissions, display, records, and ADR-0008 semantics', async t => {
  const dir = makeTempDir('qiuyue-app-dual-discord-');
  const store = new Store(':memory:');
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const mockMain = await createMockDiscordServer(t, DISCORD_MAIN_ID, DISCORD_MAIN_TOKEN, 'qiuyue_main');
  const mockAlt = await createMockDiscordServer(t, DISCORD_ALT_ID, DISCORD_ALT_TOKEN, 'qiuyue_alt');

  const drawingPath = join(dir, 'sketch.png');
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x02]);
  writeFileSync(drawingPath, pngBytes);
  const fakeDrawingId = 'drawing:aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

  const tgFetcher = (async url => {
    const op = String(url).split('/').at(-1);
    if (op === 'getMe') return tgJsonResponse({ id: Number(TELEGRAM_MAIN_ID), username: 'qiuyue_tg' });
    if (op === 'getWebhookInfo') return tgJsonResponse({ url: '' });
    return tgJsonResponse({ message_id: 501, chat: { id: 77, type: 'private' } });
  }) as typeof fetch;

  const drawingApp: AppDefinition = defineApp({
    id: 'test-gallery',
    apiVersion: 3,
    traits: { multiInstance: false, reload: 'hot', essential: false },
    setup(ctx) {
      ctx.resolveMedia(ref =>
        ref === fakeDrawingId
          ? { data: pngBytes, mimeType: 'image/png', path: drawingPath, filename: 'sketch.png' }
          : undefined,
      );
    },
  });

  const tokenEnvMap: Record<string, string> = {
    discord_main: 'DISCORD_MAIN_TOKEN',
    discord_alt: 'DISCORD_ALT_TOKEN',
  };

  const registry = new AppRegistry({
    builtins: [
      { manifest: drawingApp, definition: drawingApp },
      createTelegramRegistration({ fetcher: tgFetcher }),
      createDiscordRegistration({
        reconnectBaseDelayMs: 25,
        tokenEnvFor: id => tokenEnvMap[id],
      }),
    ],
  });

  const host = new AppHost();
  const cfg: AppsRuntimeConfig = {
    appsDirectory: join(dir, 'apps'),
    appsDataDirectory: join(dir, 'data'),
    appReloadTimeoutMs: 5000,
    apps: {
      'test-gallery': true,
      telegram_main: {
        app: 'telegram',
        enabled: true,
        accountId: TELEGRAM_MAIN_ID,
        tokenEnv: 'TELEGRAM_BOT_TOKEN',
        settings: { receive: 'manual' },
      },
      discord_main: {
        app: 'discord',
        enabled: true,
        accountId: DISCORD_MAIN_ID,
        tokenEnv: 'DISCORD_MAIN_TOKEN',
        tools: { allow: '*', deny: ['bulkDeleteMessages', 'deleteMessage'] },
        settings: {
          apiBaseUrl: mockMain.apiBaseUrl,
          gatewayUrl: mockMain.gatewayUrl,
          allowGuildIds: ['1001'],
        },
      },
      discord_alt: {
        app: 'discord',
        enabled: true,
        accountId: DISCORD_ALT_ID,
        tokenEnv: 'DISCORD_ALT_TOKEN',
        tools: { allow: '*', deny: ['createWebhook', 'executeWebhook'] },
        settings: {
          apiBaseUrl: mockAlt.apiBaseUrl,
          gatewayUrl: mockAlt.gatewayUrl,
        },
      },
    },
  };

  const credentials: Record<string, string> = {
    TELEGRAM_BOT_TOKEN: TELEGRAM_MAIN_TOKEN,
    DISCORD_MAIN_TOKEN: DISCORD_MAIN_TOKEN,
    DISCORD_ALT_TOKEN: DISCORD_ALT_TOKEN,
  };
  const manager = new AppManager({
    config: cfg,
    registry,
    host,
    store,
    credential: name => credentials[name],
  });

  await manager.start();
  t.after(async () => {
    await manager.stop();
  });

  const h = bindAppHost(store, host);

  // Strict <instanceId>__<op> naming and independent per-instance tools.deny
  assert.ok(h.tools.some(tool => tool.name === 'telegram_main__sendMessage'));
  assert.ok(h.tools.some(tool => tool.name === 'discord_main__createMessage'));
  assert.ok(h.tools.some(tool => tool.name === 'discord_alt__createMessage'));

  // discord_main denies bulkDeleteMessages & deleteMessage, allows createWebhook
  assert.ok(!h.tools.some(tool => tool.name === 'discord_main__bulkDeleteMessages'));
  assert.ok(!h.tools.some(tool => tool.name === 'discord_main__deleteMessage'));
  assert.ok(h.tools.some(tool => tool.name === 'discord_main__createWebhook'));

  // discord_alt denies createWebhook & executeWebhook, allows bulkDeleteMessages & deleteMessage
  assert.ok(h.tools.some(tool => tool.name === 'discord_alt__bulkDeleteMessages'));
  assert.ok(h.tools.some(tool => tool.name === 'discord_alt__deleteMessage'));
  assert.ok(!h.tools.some(tool => tool.name === 'discord_alt__createWebhook'));
  assert.ok(!h.tools.some(tool => tool.name === 'discord_alt__executeWebhook'));

  // ADR-0023 deferred vs frequent split
  const mainCreate = h.tools.find(tool => tool.name === 'discord_main__createMessage') as { defer?: boolean };
  const mainPin = h.tools.find(tool => tool.name === 'discord_main__pinMessage') as { defer?: boolean };
  assert.equal(mainCreate.defer, undefined);
  assert.equal(mainPin.defer, true);

  // Read-only review tools & endsThought
  assert.equal(host.reviewAllowed('discord_main__getChannelMessages'), true);
  assert.equal(host.reviewAllowed('discord_main__createMessage'), false);
  assert.equal(host.endsThought('discord_main__createMessage', { outcome: 'success' }), true);
  assert.equal(host.endsThought('discord_main__createMessage', { outcome: 'failed' }), false);

  // Gateway IDENTIFY used distinct tokens
  assert.equal(mockMain.wsReceived.find(f => f.op === 2)?.d.token, DISCORD_MAIN_TOKEN);
  assert.equal(mockAlt.wsReceived.find(f => f.op === 2)?.d.token, DISCORD_ALT_TOKEN);

  // Register guild channels on discord_main and dispatch events
  mockMain.dispatch('GUILD_CREATE', {
    id: '1001',
    channels: [{ id: '2001', type: 0, name: 'general' }],
    threads: [{ id: '3001', type: 11, name: 'sketch-thread' }],
  });

  // Send message from discord_main (with multipart drawing:<uuid>) and from discord_alt
  const mainUpload = await h.run('discord_main__createMessage', {
    channel_id: '2001',
    content: 'Here is my sketch',
    files: [fakeDrawingId],
  });
  assert.equal(mainUpload.outcome.status, 'success');
  const mainUploadReq = mockMain.restRequests.at(-1)!;
  assert.match(String(mainUploadReq.headers['content-type']), /^multipart\/form-data;/);
  assert.ok(mainUploadReq.bodyText.includes('name="payload_json"'));
  assert.ok(mainUploadReq.bodyText.includes('"filename":"sketch.png"'));
  assert.ok(mainUploadReq.bodyBuffer.includes(pngBytes));
  assert.deepEqual(store.actionById(mainUpload.outcome.id)!.args.files, [fakeDrawingId]);

  const altSent = await h.run('discord_alt__createMessage', {
    channel_id: '7001',
    content: 'Hello from alt bot',
  });
  assert.equal(altSent.outcome.status, 'success');
  assert.ok(mockAlt.restRequests.some(r => r.path === '/api/v10/channels/7001/messages'));

  // Read-only query routes independently to each bot
  const altHistory = await h.run('discord_alt__getChannelMessages', { channel_id: '555', limit: 5 });
  assert.equal(altHistory.result[0].content, 'History from qiuyue_alt');

  // Gateway events on discord_main: channel msg + voice attachment + disallowed guild + mention + thread reply + reaction + typing
  const botMsgId = mainUpload.outcome.result.id as string;
  mockMain.dispatch('MESSAGE_CREATE', {
    id: 'dm1',
    channel_id: '2001',
    guild_id: '1001',
    content: 'hello general',
    timestamp: '2026-12-01T12:00:00.000Z',
    author: { id: '4001', username: 'alice', global_name: 'Alice G' },
    member: { nick: 'AliceNick' },
    attachments: [
      { id: 'a1', filename: 'voice.ogg', content_type: 'audio/ogg', size: 12000, duration_secs: 5, url: 'https://cdn.discordapp.com/attachments/1/2/voice.ogg' },
      { id: 'a2', filename: 'untrusted.ogg', content_type: 'audio/ogg', size: 1000, url: 'https://evil.example/untrusted.ogg' },
    ],
    flags: 1 << 13,
  });
  mockMain.dispatch('MESSAGE_CREATE', {
    id: 'dm2',
    channel_id: '3001',
    guild_id: '1001',
    content: 'replied in thread',
    author: { id: '4002', username: 'bob' },
    message_reference: { message_id: botMsgId, channel_id: '2001' },
    referenced_message: { id: botMsgId, content: 'Here is my sketch', author: { id: DISCORD_MAIN_ID } },
  });
  mockMain.dispatch('MESSAGE_CREATE', {
    id: 'dm3',
    channel_id: '8001',
    guild_id: '9999',
    content: 'blocked by allowGuildIds',
    author: { id: '4004', username: 'dave' },
  });
  mockMain.dispatch('MESSAGE_REACTION_ADD', {
    channel_id: '2001',
    guild_id: '1001',
    message_id: botMsgId,
    user_id: '4001',
    emoji: { name: '🔥', id: null },
  });
  mockMain.dispatch('TYPING_START', {
    channel_id: '2001',
    guild_id: '1001',
    user_id: '4001',
    timestamp: 1764590400,
  });

  // Also dispatch a DM on discord_alt
  mockAlt.dispatch('MESSAGE_CREATE', {
    id: 'alt_m1',
    channel_id: '9001',
    content: 'hi alt dm',
    author: { id: '4003', username: 'carol' },
  });

  await waitUntil(() => allEvents(store).some(ev => ev.kind === 'notice:typing') && allEvents(store).some(ev => ev.source?.messageId === 'alt_m1'));
  const events = allEvents(store);
  const byMsg = (id: string) => events.find(ev => ev.kind === 'message' && ev.source?.messageId === id);

  const dm1 = byMsg('dm1')!;
  assert.equal(dm1.source?.conversation, `discord:${DISCORD_MAIN_ID}:channel:2001`);
  assert.equal(dm1.source?.conversationName, 'general');
  assert.equal(dm1.source?.actor, 'discord:user:4001');
  assert.equal(dm1.source?.actorName, 'AliceNick');
  assert.equal(dm1.source?.addressed, false);

  // Voice attachment on Discord CDN exposed via ADR-0029 media hook; untrusted host ignored
  const voiceMedia = host.media(dm1);
  assert.equal(voiceMedia.length, 1);
  assert.equal(voiceMedia[0]!.kind, 'voice');
  assert.equal(voiceMedia[0]!.seconds, 5);

  const dm2 = byMsg('dm2')!;
  assert.equal(dm2.source?.conversation, `discord:${DISCORD_MAIN_ID}:thread:3001`);
  assert.equal(dm2.source?.conversationName, 'sketch-thread');
  assert.equal(dm2.source?.addressed, true);
  assert.equal(byMsg('dm3'), undefined, 'allowGuildIds filters disallowed guild');

  const altMsg = byMsg('alt_m1')!;
  assert.equal(altMsg.source?.conversation, `discord:${DISCORD_ALT_ID}:private:9001`);
  assert.equal(altMsg.source?.addressed, true);

  const typing = events.find(ev => ev.kind === 'notice:typing')!;
  assert.equal(typing.source?.attention, 'ambient');
  assert.equal(typing.source?.ephemeral, true);

  // Display projection for both incoming & outgoing Discord messages
  const projIn = projectEventDisplay(dm1, host.displayProjectors());
  assert.equal(projIn.sender, 'AliceNick');
  assert.equal(projIn.sourceName, 'general');
  assert.equal(projIn.message?.direction, 'incoming');
  assert.ok(projIn.message?.parts.some(p => p.kind === 'text' && p.text === 'hello general'));
  assert.ok(projIn.message?.parts.some(p => p.kind === 'record' && p.text === 'voice.ogg'));

  const mainAction = store.actionById(mainUpload.outcome.id)!;
  const projOut = projectActionDisplay(mainAction, host.displayProjectors());
  assert.equal(projOut.source, `discord:${DISCORD_MAIN_ID}:channel:2001`);
  assert.equal(projOut.message?.direction, 'outgoing');
  assert.ok(projOut.message?.parts.some(p => p.kind === 'text' && p.text === 'Here is my sketch'));
  assert.ok(projOut.message?.parts.some(p => p.kind === 'image' && p.url === `/api/gallery/${encodeURIComponent(fakeDrawingId)}/image`));

  // Record formatting via host.recordFormatters() (Discord formatter)
  const discordConv = `discord:${DISCORD_MAIN_ID}:channel:2001`;
  const dcRecord = new ChatRecord(store, discordConv, {}, undefined, undefined, host.recordFormatters()).page(0, 50).text;
  assert.match(dcRecord, /Chat record of channel 2001 \(general\)/);
  assert.match(dcRecord, /People: AliceNick=discord:user:4001; "me" is you/);
  assert.match(dcRecord, /me: Here is my sketch \[attachment\]\n  ↳ AliceNick reacted 🔥/);
  assert.match(dcRecord, /AliceNick: hello general \[voice: voice\.ogg\]/);
  assert.ok(!dcRecord.includes('notice:typing'), 'ephemeral typing excluded from ChatRecord');

  const dcObs = observationText(store, [dm1], {}, 300, host.recordFormatters());
  assert.match(dcObs, /Channel 2001 \(general\): \[discord:1234567890123456789:channel:2001\]/);
  assert.match(dcObs, /\[message_id dm1\] AliceNick\(4001\): hello general \[voice 0: voice\.ogg\]/);

  // Reaction URL-encodes Unicode emoji and handles 204 No Content; deleteMessage forwards X-Audit-Log-Reason
  const reacted = await h.run('discord_alt__createReaction', { channel_id: '7001', message_id: '800001', emoji: '🔥' });
  assert.equal(reacted.outcome.status, 'success');
  assert.equal(mockAlt.restRequests.at(-1)!.path, '/api/v10/channels/7001/messages/800001/reactions/%F0%9F%94%A5/@me');

  const deleted = await h.run('discord_alt__deleteMessage', {
    channel_id: '7001',
    message_id: '800001',
    audit_log_reason: 'cleanup test',
  });
  assert.equal(deleted.outcome.status, 'success');
  assert.equal(mockAlt.restRequests.at(-1)!.headers['x-audit-log-reason'], 'cleanup%20test');

  // Gateway lifecycle: Op 7 RECONNECT -> Op 6 RESUME, Op 9 INVALID_SESSION -> perception_gap, and close 4007/4009 reset
  mockMain.sendOp(7, null);
  await waitUntil(() => mockMain.wsReceived.some(f => f.op === 6));
  assert.equal(mockMain.wsReceived.find(f => f.op === 6)?.d.session_id, `sess-${DISCORD_MAIN_ID}`);

  const identifiesBefore = mockMain.wsReceived.filter(f => f.op === 2).length;
  mockMain.sendOp(9, false);
  await waitUntil(() => mockMain.wsReceived.filter(f => f.op === 2).length > identifiesBefore);
  await waitUntil(() => allEvents(store).some(ev => ev.kind === 'perception_gap' && ev.text.includes('reconnected')));

  for (const closeCode of [4007, 4009]) {
    const idBefore = mockMain.wsReceived.filter(f => f.op === 2).length;
    const resBefore = mockMain.wsReceived.filter(f => f.op === 6).length;
    for (const socket of mockMain.sockets) socket.close(closeCode, 'Session reset');
    await waitUntil(() => mockMain.wsReceived.filter(f => f.op === 2).length > idBefore);
    assert.equal(mockMain.wsReceived.filter(f => f.op === 6).length, resBefore, `close code ${closeCode} must re-IDENTIFY`);
  }

  // ADR-0008 error handling on discord_main: pre-dispatch failure, 403 definite failure (token scrubbed), 503 unknown + dedup, dropped socket unknown
  const countBeforeMissing = mockMain.restRequests.length;
  const badUpload = await h.run('discord_main__createMessage', {
    channel_id: '2001',
    files: [{ file: join(dir, 'missing.png') }],
  });
  assert.equal(badUpload.outcome.status, 'failed');
  assert.equal(mockMain.restRequests.length, countBeforeMissing);

  mockMain.state.restOverride = () => ({ status: 403, body: { code: 50013, message: `Missing Permissions (${DISCORD_MAIN_TOKEN})` } });
  const forbidden = await h.run('discord_main__createMessage', { channel_id: '2001', content: 'denied' });
  assert.equal(forbidden.outcome.status, 'failed');
  assert.ok(!JSON.stringify(forbidden).includes(DISCORD_MAIN_TOKEN));

  mockMain.state.restOverride = () => ({ status: 503, body: { message: 'Service Unavailable' } });
  const countBefore503 = mockMain.restRequests.length;
  const unknown503 = await h.run('discord_main__createMessage', { channel_id: '2001', content: 'maybe-sent' });
  assert.equal(unknown503.outcome.status, 'unknown');
  const retry503 = await h.run('discord_main__createMessage', { channel_id: '2001', content: 'maybe-sent' });
  assert.equal(retry503.reused, true);
  assert.equal(mockMain.restRequests.length, countBefore503 + 1);

  mockMain.state.restOverride = () => ({ status: 0, drop: true });
  const dropped = await h.run('discord_main__createMessage', { channel_id: '2001', content: 'dropped' });
  assert.equal(dropped.outcome.status, 'unknown');
  assert.ok(!JSON.stringify(store.actions()).includes(DISCORD_MAIN_TOKEN));

  // Clean shutdown drains all WebSockets
  await manager.stop();
  await waitUntil(() => mockMain.sockets.size === 0 && mockAlt.sockets.size === 0);
});

test('Discord essential startup verifies /users/@me, Gateway READY, fatal close 4004, and rejects duplicate platform:accountId', async t => {
  const dir = makeTempDir('qiuyue-app-dc-fail-');
  const store = new Store(':memory:');
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const mock = await createMockDiscordServer(t, DISCORD_MAIN_ID, DISCORD_MAIN_TOKEN);

  const makeManager = (apps: AppsRuntimeConfig['apps'], token: string | undefined) => {
    const registry = new AppRegistry({ builtins: [createDiscordRegistration({ reconnectBaseDelayMs: 25 })] });
    const host = new AppHost();
    return new AppManager({
      config: {
        appsDirectory: join(dir, 'apps'),
        appsDataDirectory: join(dir, 'data'),
        appReloadTimeoutMs: 5000,
        apps,
      },
      registry,
      host,
      store,
      credential: () => token,
    });
  };

  const singleInstance = {
    discord_main: {
      app: 'discord',
      enabled: true,
      accountId: DISCORD_MAIN_ID,
      tokenEnv: 'DISCORD_BOT_TOKEN',
      settings: { apiBaseUrl: mock.apiBaseUrl, gatewayUrl: mock.gatewayUrl },
    },
  };

  // Duplicate platform:accountId across two instances is rejected before boot
  await assert.rejects(
    makeManager(
      {
        discord_main: singleInstance.discord_main,
        discord_dup: singleInstance.discord_main,
      },
      DISCORD_MAIN_TOKEN,
    ).start(),
    /Duplicate platform account "discord:1234567890123456789"/,
  );

  // Missing token fails cleanly
  await assert.rejects(makeManager(singleInstance, undefined).start(), /DISCORD_BOT_TOKEN/);

  // Mismatched /users/@me fails startup
  mock.state.meId = '9999999999999999999';
  await assert.rejects(makeManager(singleInstance, DISCORD_MAIN_TOKEN).start(), /does not match configured accountId/);
  mock.state.meId = DISCORD_MAIN_ID;

  // Mismatched Gateway READY user ID fails startup
  mock.state.readyUserId = '8888888888888888888';
  await assert.rejects(makeManager(singleInstance, DISCORD_MAIN_TOKEN).start(), /READY user.*does not match/);
  mock.state.readyUserId = DISCORD_MAIN_ID;

  // Fatal close code 4004 fails without leaking bot token
  mock.state.closeCodeOnIdentify = 4004;
  await assert.rejects(
    makeManager(singleInstance, DISCORD_MAIN_TOKEN).start(),
    error => /4004/.test(String(error)) && !String(error).includes(DISCORD_MAIN_TOKEN),
  );
});
