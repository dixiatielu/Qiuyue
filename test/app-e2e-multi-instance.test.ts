import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { WebSocketServer, type WebSocket as WsSocket } from 'ws';
import { ActionNotDispatchedError } from '../src/app-sdk.js';
import { AppHost } from '../src/app-host.js';
import { AppManager, type AppInstanceConfig } from '../src/app-manager.js';
import { AppRegistry } from '../src/app-registry.js';
import { createDiscordRegistration } from '../src/apps/discord/index.js';
import { createSnowlumaRegistration } from '../src/apps/snowluma/index.js';
import { Store } from '../src/store.js';
import { ToolRuntime, type ThoughtContext } from '../src/tool-runtime.js';
import { createTools } from '../src/tools.js';
import { APPS, packageApp } from '../packages/build.mjs';
import {
  asToolsHost,
  installAllPackagedApps,
  installPackagedApp,
  makeAppTestConfig,
  makeMockSnowlumaClientFactory,
} from './packaged-apps.js';

const WBI_IMG = 'https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png';
const WBI_SUB = 'https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png';

function tempDir(t: TestContext, prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeThought(store: Store, sources: string[] = []): ThoughtContext {
  return {
    generation: store.settings().generation,
    triggers: new Set(['e2e-trigger']),
    sources: new Set(sources),
    lifeOnly: false,
  };
}

function parseToolResult(result: { content: { type: string; text?: string }[] }): any {
  const text = result.content.find(block => block.type === 'text')?.text ?? '';
  return JSON.parse(text);
}

function allEvents(store: Store) {
  const rows = store.db.prepare('SELECT id FROM events ORDER BY rowid ASC').all() as { id: string }[];
  return rows.map(row => store.event(row.id)!).filter(Boolean);
}

async function waitUntil(check: () => boolean, timeoutMs = 4000, message = 'condition timed out') {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise(resolve => setTimeout(resolve, 15));
  }
  assert.fail(message);
}

interface RecordedDiscordRest {
  method: string;
  path: string;
  authorization?: string;
  bodyText: string;
}

interface MultiBotIdentity {
  readonly id: string;
  readonly username: string;
  readonly token: string;
}

/**
 * Multi-bot mock Discord REST + WebSocket Gateway server.
 * Authenticates each bot independently by `Authorization: Bot <token>` (REST)
 * and `d.token` on `OP 2 IDENTIFY` (Gateway), returning that bot's 64-bit Snowflake ID.
 */
async function createMultiBotDiscordServer(t: TestContext, bots: readonly MultiBotIdentity[]) {
  const byToken = new Map(bots.map(bot => [bot.token, bot]));
  const byAuth = new Map(bots.map(bot => [`Bot ${bot.token}`, bot]));
  const restRequests: RecordedDiscordRest[] = [];
  const botSockets = new Map<string, WsSocket>();
  const allSockets = new Set<WsSocket>();
  let nextSeq = 1;
  let nextMsgId = 900_100;

  const server = http.createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    const bodyText = Buffer.concat(chunks).toString('utf8');
    const authorization = typeof request.headers.authorization === 'string' ? request.headers.authorization : undefined;
    const path = request.url ?? '/';
    const method = request.method ?? 'GET';
    restRequests.push({ method, path, authorization, bodyText });

    const bot = authorization ? byAuth.get(authorization) : undefined;
    if (!bot) {
      response.writeHead(401, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ code: 0, message: '401: Unauthorized' }));
      return;
    }

    if (method === 'GET' && path === '/api/v10/users/@me') {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ id: bot.id, username: bot.username, bot: true }));
      return;
    }

    if (method === 'POST' && /^\/api\/v10\/channels\/\d+\/messages$/.test(path)) {
      const channelId = path.split('/')[4]!;
      const parsed = bodyText ? JSON.parse(bodyText) : {};
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({
        id: String(nextMsgId++),
        channel_id: channelId,
        content: parsed.content ?? '',
        author: { id: bot.id, username: bot.username, bot: true },
      }));
      return;
    }

    if (method === 'DELETE' && /^\/api\/v10\/channels\/\d+\/messages\/\d+$/.test(path)) {
      response.writeHead(204);
      response.end();
      return;
    }

    response.writeHead(404, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ code: 10003, message: 'Unknown Channel' }));
  });

  const wss = new WebSocketServer({ server, path: '/gateway' });
  wss.on('connection', socket => {
    allSockets.add(socket);
    let identifiedId: string | undefined;
    socket.on('close', () => {
      allSockets.delete(socket);
      if (identifiedId && botSockets.get(identifiedId) === socket) {
        botSockets.delete(identifiedId);
      }
    });
    socket.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 120 } }));
    socket.on('message', bytes => {
      const frame = JSON.parse(bytes.toString('utf8'));
      if (frame.op === 1) {
        socket.send(JSON.stringify({ op: 11, d: null }));
        return;
      }
      if (frame.op === 2) {
        const bot = byToken.get(String(frame.d?.token ?? ''));
        if (!bot) {
          socket.close(4004, 'Authentication failed');
          return;
        }
        identifiedId = bot.id;
        botSockets.set(bot.id, socket);
        const addr = server.address();
        const port = addr && typeof addr === 'object' ? addr.port : 0;
        socket.send(JSON.stringify({
          op: 0,
          s: nextSeq++,
          t: 'READY',
          d: {
            v: 10,
            user: { id: bot.id, username: bot.username, bot: true },
            session_id: `sess-${bot.id}`,
            resume_gateway_url: `ws://127.0.0.1:${port}/gateway`,
          },
        }));
      }
    });
  });

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');

  t.after(async () => {
    for (const socket of allSockets) socket.terminate();
    await new Promise<void>(resolve => wss.close(() => server.close(() => resolve())));
  });

  return {
    apiBaseUrl: `http://127.0.0.1:${addr.port}/api/v10`,
    gatewayUrl: `ws://127.0.0.1:${addr.port}/gateway`,
    restRequests,
    botSockets,
    dispatchTo(botId: string, eventType: string, data: Record<string, unknown>) {
      const socket = botSockets.get(botId);
      assert.ok(socket, `expected connected gateway socket for bot ${botId}`);
      socket.send(JSON.stringify({ op: 0, s: nextSeq++, t: eventType, d: data }));
    },
  };
}

test('E2E multi-instance: dual Discord bots run with distinct 64-bit Snowflakes, tokenEnvs, and independent tools.deny', async t => {
  const MAIN_BOT: MultiBotIdentity = {
    id: '1234567890123456789',
    username: 'qiuyue_main',
    token: 'MAIN_DISCORD_SECRET_TOKEN_001',
  };
  const ALT_BOT: MultiBotIdentity = {
    id: '2345678901234567890',
    username: 'qiuyue_alt',
    token: 'ALT_DISCORD_SECRET_TOKEN_002',
  };
  // Sanity-check both IDs exceed Number.MAX_SAFE_INTEGER (64-bit Snowflake string fidelity).
  assert.notEqual(String(Number(MAIN_BOT.id)), MAIN_BOT.id);
  assert.notEqual(String(Number(ALT_BOT.id)), ALT_BOT.id);

  const mock = await createMultiBotDiscordServer(t, [MAIN_BOT, ALT_BOT]);
  const dir = tempDir(t, 'qiuyue-e2e-discord-');
  const store = new Store(join(dir, 'life.sqlite'));
  t.after(() => store.close());

  const credentials: Record<string, string> = {
    DISCORD_MAIN_TOKEN: MAIN_BOT.token,
    DISCORD_ALT_TOKEN: ALT_BOT.token,
  };

  const registry = new AppRegistry({
    builtins: [
      createDiscordRegistration({
        connectTimeoutMs: 5000,
      }),
    ],
  });
  const host = new AppHost();
  const config = makeAppTestConfig({
    appsDirectory: join(dir, 'apps'),
    appsDataDirectory: join(dir, 'data'),
    apps: {
      discord_main: {
        app: 'discord',
        enabled: true,
        accountId: MAIN_BOT.id,
        tokenEnv: 'DISCORD_MAIN_TOKEN',
        settings: { apiBaseUrl: mock.apiBaseUrl, gatewayUrl: mock.gatewayUrl },
        tools: { allow: '*', deny: ['deleteMessage', 'bulkDeleteMessages'] },
      },
      discord_alt: {
        app: 'discord',
        enabled: true,
        accountId: ALT_BOT.id,
        tokenEnv: 'DISCORD_ALT_TOKEN',
        settings: { apiBaseUrl: mock.apiBaseUrl, gatewayUrl: mock.gatewayUrl },
        tools: { allow: '*', deny: [] },
      },
    },
  });

  const manager = new AppManager({
    config,
    registry,
    host,
    store,
    credential: name => credentials[name],
  });
  await manager.start();
  t.after(() => manager.stop());

  // Both bots identify on Gateway with their own tokens and Snowflakes.
  await waitUntil(
    () => mock.botSockets.has(MAIN_BOT.id) && mock.botSockets.has(ALT_BOT.id),
    4000,
    'both Discord bots should reach READY on the mock Gateway',
  );

  // Separate namespaced tool surfaces & independent tools.deny.
  assert.equal(host.operationAllowed('discord_main', 'createMessage'), true);
  assert.equal(host.operationAllowed('discord_main', 'deleteMessage'), false);
  assert.equal(host.operationAllowed('discord_main', 'bulkDeleteMessages'), false);
  assert.equal(host.operationAllowed('discord_alt', 'createMessage'), true);
  assert.equal(host.operationAllowed('discord_alt', 'deleteMessage'), true);
  assert.equal(host.operationAllowed('discord_alt', 'bulkDeleteMessages'), true);

  // Distinct instance-isolated data directories.
  assert.equal(host.get('discord_main')!.dataDirectory, join(dir, 'data', 'discord_main'));
  assert.equal(host.get('discord_alt')!.dataDirectory, join(dir, 'data', 'discord_alt'));

  // Tool execution sends per-instance tokens and tags per-account conversations.
  const thought = makeThought(store);
  const runtime = new ToolRuntime(config as any, store, () => thought, asToolsHost(host));
  const tools = createTools(config as any, store, () => thought, undefined, asToolsHost(host));
  const byName = new Map(tools.current().map(tool => [tool.name, tool]));
  assert.ok(byName.has('discord_main__createMessage'));
  assert.ok(!byName.has('discord_main__deleteMessage'));
  assert.ok(!byName.has('discord_main__bulkDeleteMessages'));
  assert.ok(byName.has('discord_alt__createMessage'));
  assert.ok(byName.has('discord_alt__deleteMessage'));
  assert.ok(byName.has('discord_alt__bulkDeleteMessages'));

  const mainSend = parseToolResult(await byName.get('discord_main__createMessage')!.execute(
    'c-main-1',
    { channel_id: '555001', content: 'hello from main' },
    new AbortController().signal,
  ));
  assert.equal(mainSend.outcome.status, 'success');

  const altSend = parseToolResult(await byName.get('discord_alt__createMessage')!.execute(
    'c-alt-1',
    { channel_id: '555001', content: 'hello from alt' },
    new AbortController().signal,
  ));
  assert.equal(altSend.outcome.status, 'success');

  const altDelete = parseToolResult(await byName.get('discord_alt__deleteMessage')!.execute(
    'c-alt-2',
    { channel_id: '555001', message_id: altSend.outcome.result.id },
    new AbortController().signal,
  ));
  assert.equal(altDelete.outcome.status, 'success');

  // Denied operation on discord_main is blocked pre-dispatch with zero REST calls.
  const countBefore = mock.restRequests.length;
  assert.throws(
    () => host.prepareDispatch('discord_main', 'deleteMessage', { channel_id: '555001', message_id: mainSend.outcome.result.id }, runtime),
    error => error instanceof ActionNotDispatchedError,
  );
  assert.equal(mock.restRequests.length, countBefore);

  // Verify exact Authorization headers used for each bot's REST calls.
  const postCalls = mock.restRequests.filter(req => req.method === 'POST' && req.path === '/api/v10/channels/555001/messages');
  assert.equal(postCalls.length, 2);
  assert.equal(postCalls[0]!.authorization, `Bot ${MAIN_BOT.token}`);
  assert.equal(postCalls[1]!.authorization, `Bot ${ALT_BOT.token}`);
  const deleteCalls = mock.restRequests.filter(req => req.method === 'DELETE' && req.path.startsWith('/api/v10/channels/555001/messages/'));
  assert.equal(deleteCalls.length, 1);
  assert.equal(deleteCalls[0]!.authorization, `Bot ${ALT_BOT.token}`);

  // Incoming Gateway MESSAGE_CREATE routes to the owning instance's Snowflake conversation with zero cross-talk.
  mock.dispatchTo(MAIN_BOT.id, 'MESSAGE_CREATE', {
    id: '7001001',
    channel_id: '555001',
    guild_id: '90001',
    content: 'ping main bot',
    author: { id: '30001', username: 'alice' },
    mentions: [{ id: MAIN_BOT.id }],
    timestamp: '2026-06-01T10:00:00.000Z',
  });
  mock.dispatchTo(ALT_BOT.id, 'MESSAGE_CREATE', {
    id: '7001002',
    channel_id: '555001',
    guild_id: '90001',
    content: 'ping alt bot',
    author: { id: '30002', username: 'bob' },
    mentions: [{ id: ALT_BOT.id }],
    timestamp: '2026-06-01T10:00:01.000Z',
  });

  await waitUntil(
    () => allEvents(store).filter(event => event.kind === 'message').length === 2,
    3000,
    'both Discord messages should arrive in store',
  );
  const messages = allEvents(store).filter(event => event.kind === 'message');
  const mainMsg = messages.find(event => event.source?.instance === 'discord_main');
  const altMsg = messages.find(event => event.source?.instance === 'discord_alt');
  assert.ok(mainMsg && altMsg);
  assert.equal(mainMsg.source?.accountId, MAIN_BOT.id);
  assert.equal(mainMsg.source?.conversation, `discord:${MAIN_BOT.id}:channel:555001`);
  assert.equal(altMsg.source?.accountId, ALT_BOT.id);
  assert.equal(altMsg.source?.conversation, `discord:${ALT_BOT.id}:channel:555001`);

  // Global `${platform}:${accountId}` collision across instances is rejected.
  const collisionHost = new AppHost();
  const collisionManager = new AppManager({
    config: makeAppTestConfig({
      appsDirectory: join(dir, 'apps'),
      appsDataDirectory: join(dir, 'data-collision'),
      apps: {
        discord_one: {
          app: 'discord',
          enabled: true,
          accountId: MAIN_BOT.id,
          tokenEnv: 'DISCORD_MAIN_TOKEN',
          settings: { apiBaseUrl: mock.apiBaseUrl, gatewayUrl: mock.gatewayUrl },
        },
        discord_dup: {
          app: 'discord',
          enabled: true,
          accountId: MAIN_BOT.id,
          tokenEnv: 'DISCORD_ALT_TOKEN',
          settings: { apiBaseUrl: mock.apiBaseUrl, gatewayUrl: mock.gatewayUrl },
        },
      },
    }),
    registry,
    host: collisionHost,
    store,
    credential: name => credentials[name],
  });
  await assert.rejects(() => collisionManager.start(), /duplicate platform account/i);
});

test('E2E multi-instance: dual Bilibili accounts isolate cookies, permissions, storage, dataDirectory, and share via call.apps.perform', async t => {
  const MAIN_MID = 2334455;
  const ALT_MID = 9988776;
  const MAIN_COOKIE = `SESSDATA=main_sess_001; bili_jct=maincsrf01; DedeUserID=${MAIN_MID}; buvid3=mainbuvid3`;
  const ALT_COOKIE = `SESSDATA=alt_sess_002; bili_jct=altcsrf02; DedeUserID=${ALT_MID}; buvid3=altbuvid3`;

  const observedBiliRequests: { method: string; path: string; cookie: string; body: string }[] = [];
  const likedByCookie = new Map<string, Set<number>>([
    ['main_sess_001', new Set()],
    ['alt_sess_002', new Set()],
  ]);
  let dropNextLikePost = false;
  let malformedNextLikeRelation = false;

  const videos: Record<string, { bvid: string; aid: number; title: string; author: string; pic: string; cid: number }> = {
    BV1MAIN00001: {
      bvid: 'BV1MAIN00001',
      aid: 11101,
      title: 'Main Account Song',
      author: 'Qiuyue Studio',
      pic: 'https://i0.hdslb.com/bfs/archive/main.jpg',
      cid: 51101,
    },
    BV1ALT000002: {
      bvid: 'BV1ALT000002',
      aid: 22202,
      title: 'Alt Account Live',
      author: 'Alt Creator',
      pic: 'https://i0.hdslb.com/bfs/archive/alt.jpg',
      cid: 52202,
    },
  };

  // Real local HTTP server mocking api.bilibili.com with per-cookie session & like state.
  const biliServer = http.createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    const body = Buffer.concat(chunks).toString('utf8');
    const cookie = String(request.headers.cookie ?? '');
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    const path = `${url.pathname}${url.search}`;
    observedBiliRequests.push({ method: request.method ?? 'GET', path, cookie, body });

    const sessMatch = /SESSDATA=([^;\s]+)/.exec(cookie);
    const sess = sessMatch?.[1];
    const mid = sess === 'main_sess_001' ? MAIN_MID : sess === 'alt_sess_002' ? ALT_MID : 0;

    const sendJson = (payload: unknown) => {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify(payload));
    };

    if (url.pathname === '/x/web-interface/nav') {
      sendJson({
        code: mid ? 0 : -101,
        data: {
          isLogin: Boolean(mid),
          ...(mid ? { mid } : {}),
          wbi_img: { img_url: WBI_IMG, sub_url: WBI_SUB },
        },
      });
      return;
    }

    if (url.pathname === '/x/web-interface/wbi/view') {
      const bvid = url.searchParams.get('bvid') ?? '';
      const v = videos[bvid];
      if (!v) {
        sendJson({ code: -404, message: 'not found' });
        return;
      }
      sendJson({
        code: 0,
        data: {
          bvid: v.bvid,
          aid: v.aid,
          title: v.title,
          desc: `Description for ${v.title}`,
          pic: v.pic,
          duration: 180,
          owner: { name: v.author },
          pages: [{ page: 1, cid: v.cid, part: 'Part 1', duration: 180 }],
        },
      });
      return;
    }

    if (url.pathname === '/x/player/wbi/v2') {
      sendJson({ code: 0, data: { subtitle: { subtitles: [] } } });
      return;
    }

    if (url.pathname === '/x/v2/reply/wbi/main') {
      sendJson({ code: 0, data: { replies: [{ rpid_str: '1', member: { uname: 'fan' }, content: { message: 'nice!' } }] } });
      return;
    }

    if (url.pathname === '/x/web-interface/archive/relation') {
      const aid = Number(url.searchParams.get('aid'));
      if (malformedNextLikeRelation) {
        malformedNextLikeRelation = false;
        sendJson({ code: 0, data: { like: 'not-a-boolean' } });
        return;
      }
      const liked = Boolean(sess && likedByCookie.get(sess)?.has(aid));
      sendJson({ code: 0, data: { like: liked } });
      return;
    }

    if (request.method === 'POST' && url.pathname === '/x/web-interface/archive/like') {
      if (dropNextLikePost) {
        dropNextLikePost = false;
        request.socket.destroy();
        return;
      }
      const form = new URLSearchParams(body);
      const aid = Number(form.get('aid'));
      const like = form.get('like');
      const csrf = form.get('csrf');
      const expectedCsrf = sess === 'main_sess_001' ? 'maincsrf01' : sess === 'alt_sess_002' ? 'altcsrf02' : '';
      if (!sess || !expectedCsrf || csrf !== expectedCsrf) {
        sendJson({ code: -111, message: 'csrf check failed' });
        return;
      }
      const set = likedByCookie.get(sess)!;
      if (like === '1') set.add(aid);
      else set.delete(aid);
      sendJson({ code: 0, data: {} });
      return;
    }

    response.writeHead(404);
    response.end();
  });

  biliServer.listen(0, '127.0.0.1');
  await once(biliServer, 'listening');
  const biliAddr = biliServer.address();
  assert.ok(biliAddr && typeof biliAddr === 'object');
  t.after(() => new Promise<void>(resolve => biliServer.close(() => resolve())));

  // Redirect https://api.bilibili.com/* -> our local mock HTTP server while preserving real HTTP headers & body.
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (rawUrl.startsWith('https://api.bilibili.com/')) {
      const rewritten = `http://127.0.0.1:${biliAddr.port}${rawUrl.slice('https://api.bilibili.com'.length)}`;
      return originalFetch(rewritten, init);
    }
    return originalFetch(input, init);
  }) as typeof fetch;
  t.after(() => { globalThis.fetch = originalFetch; });

  const dir = tempDir(t, 'qiuyue-e2e-bili-');
  const appsDir = join(dir, 'apps');
  const dataDir = join(dir, 'data');
  await installPackagedApp(appsDir, 'bilibili');

  const qqCalls: { instanceId: string; action: string; params: Record<string, unknown> }[] = [];
  const signedCard = JSON.stringify({
    app: 'com.tencent.miniapp_01',
    config: { token: 'signed-tok-e2e' },
    meta: { detail_1: { qqdocurl: 'https://www.bilibili.com/video/BV1MAIN00001' } },
  });

  const registry = new AppRegistry({
    appsDirectory: appsDir,
    builtins: [
      createSnowlumaRegistration({
        createClient: makeMockSnowlumaClientFactory(async (instanceId, action, params) => {
          qqCalls.push({ instanceId, action, params });
          if (action === 'get_mini_app_ark') return { data: signedCard };
          if (action === 'send_group_msg') return { message_id: 774411 };
          return {};
        }),
      }),
    ],
  });
  assert.deepEqual(registry.diagnostics(), []);

  const store = new Store(join(dir, 'life.sqlite'));
  t.after(() => store.close());

  const credentials: Record<string, string> = {
    BILIBILI_COOKIE: MAIN_COOKIE,
    BILIBILI_ALT_COOKIE: ALT_COOKIE,
  };

  const config = makeAppTestConfig({
    appsDirectory: appsDir,
    appsDataDirectory: dataDir,
    apps: {
      qq_main: {
        app: 'snowluma',
        enabled: true,
        accountId: '1000000001',
        settings: { url: 'ws://127.0.0.1:3001' },
        tools: { allow: ['send_group_msg', 'get_mini_app_ark'] },
      },
      bili_main: {
        app: 'bilibili',
        enabled: true,
        accountId: String(MAIN_MID),
        tokenEnv: 'BILIBILI_COOKIE',
        tools: { allow: '*', deny: ['like'] },
        settings: { requestGapMs: 500, requestsPerDay: 200 },
      },
      bili_alt: {
        app: 'bilibili',
        enabled: true,
        accountId: String(ALT_MID),
        tokenEnv: 'BILIBILI_ALT_COOKIE',
        tools: { allow: '*' },
        settings: { requestGapMs: 500, requestsPerDay: 200 },
      },
    },
  });

  const host = new AppHost();
  const manager = new AppManager({
    config,
    registry,
    host,
    store,
    credential: name => credentials[name],
  });
  await manager.start();
  t.after(() => manager.stop());

  // 1. Separate tool namespaces & per-instance tools.deny.
  assert.equal(host.operationAllowed('bili_main', 'like'), false);
  assert.equal(host.operationAllowed('bili_main', 'read'), true);
  assert.equal(host.operationAllowed('bili_main', 'share'), true);
  assert.equal(host.operationAllowed('bili_alt', 'like'), true);
  assert.equal(host.operationAllowed('bili_alt', 'read'), true);

  // 2. Isolated per-instance dataDirectory.
  assert.equal(host.get('bili_main')!.dataDirectory, join(dataDir, 'bili_main'));
  assert.equal(host.get('bili_alt')!.dataDirectory, join(dataDir, 'bili_alt'));
  assert.notEqual(host.get('bili_main')!.dataDirectory, host.get('bili_alt')!.dataDirectory);

  const thought = makeThought(store);
  const runtime = new ToolRuntime(config as any, store, () => thought, asToolsHost(host));
  const tools = createTools(config as any, store, () => thought, undefined, asToolsHost(host));
  const byName = new Map(tools.current().map(tool => [tool.name, tool]));

  assert.ok(byName.has('bili_main__read'));
  assert.ok(byName.has('bili_main__history'));
  assert.ok(byName.has('bili_main__share'));
  assert.ok(!byName.has('bili_main__like'), 'bili_main__like must be omitted by tools.deny');
  assert.ok(byName.has('bili_alt__read'));
  assert.ok(byName.has('bili_alt__history'));
  assert.ok(byName.has('bili_alt__like'), 'bili_alt__like must be exposed');

  // 3. Read distinct videos through each instance and verify per-instance Cookie headers.
  const mainRead = parseToolResult(await byName.get('bili_main__read')!.execute(
    'r-main',
    { input: 'BV1MAIN00001' },
    new AbortController().signal,
  ));
  assert.equal(mainRead.result.id, 'BV1MAIN00001');
  assert.equal(store.event(mainRead.sourceId)?.kind, 'app:bili_main:reading');

  const altRead = parseToolResult(await byName.get('bili_alt__read')!.execute(
    'r-alt',
    { input: 'BV1ALT000002' },
    new AbortController().signal,
  ));
  assert.equal(altRead.result.id, 'BV1ALT000002');
  assert.equal(store.event(altRead.sourceId)?.kind, 'app:bili_alt:reading');

  const mainViewReq = observedBiliRequests.find(req => req.path.includes('BV1MAIN00001') && req.path.startsWith('/x/web-interface/wbi/view'));
  const altViewReq = observedBiliRequests.find(req => req.path.includes('BV1ALT000002') && req.path.startsWith('/x/web-interface/wbi/view'));
  assert.ok(mainViewReq?.cookie.includes('SESSDATA=main_sess_001'), 'bili_main must send BILIBILI_COOKIE');
  assert.ok(!mainViewReq?.cookie.includes('alt_sess_002'));
  assert.ok(altViewReq?.cookie.includes('SESSDATA=alt_sess_002'), 'bili_alt must send BILIBILI_ALT_COOKIE');
  assert.ok(!altViewReq?.cookie.includes('main_sess_001'));

  // 4. Isolated ctx.storage (`app:bili_main:*` vs `app:bili_alt:*`).
  const mainHistory = parseToolResult(await byName.get('bili_main__history')!.execute(
    'h-main',
    {},
    new AbortController().signal,
  ));
  const altHistory = parseToolResult(await byName.get('bili_alt__history')!.execute(
    'h-alt',
    {},
    new AbortController().signal,
  ));
  assert.deepEqual(mainHistory.items.map((item: any) => item.id), ['BV1MAIN00001']);
  assert.deepEqual(altHistory.items.map((item: any) => item.id), ['BV1ALT000002']);

  // 5. bili_alt__like executes with ALT_COOKIE + altcsrf02; bili_main__like is blocked pre-dispatch.
  const altLike = parseToolResult(await byName.get('bili_alt__like')!.execute(
    'l-alt',
    { id: 'BV1ALT000002', liked: true },
    new AbortController().signal,
  ));
  assert.equal(altLike.liked, true);
  assert.equal(altLike.confirmed, true);
  assert.equal(likedByCookie.get('alt_sess_002')!.has(22202), true);
  assert.equal(likedByCookie.get('main_sess_001')!.has(22202), false);

  const likePosts = observedBiliRequests.filter(req => req.method === 'POST' && req.path === '/x/web-interface/archive/like');
  assert.equal(likePosts.length, 1);
  assert.ok(likePosts[0]!.cookie.includes('SESSDATA=alt_sess_002'));
  assert.ok(likePosts[0]!.body.includes('csrf=altcsrf02'));

  assert.throws(
    () => host.prepareDispatch('bili_main', 'like', { id: 'BV1MAIN00001', liked: true }, runtime),
    error => error instanceof ActionNotDispatchedError,
  );

  // 6. ADR-0008 structured error preservation across esbuild bundle boundary:
  //    - Pre-dispatch invalid remote state refuses without dispatching a write.
  malformedNextLikeRelation = true;
  await assert.rejects(
    () => byName.get('bili_alt__like')!.execute('l-alt-bad', { id: 'BV1ALT000002', liked: false }, new AbortController().signal),
    /invalid video like state/i,
  );
  assert.equal(
    observedBiliRequests.filter(req => req.method === 'POST' && req.path === '/x/web-interface/archive/like').length,
    1,
    'malformed pre-check must not dispatch POST',
  );

  //    - Post-dispatch socket drop preserves `unknown` outcome in the action ledger (never blindly classified as failed).
  dropNextLikePost = true;
  const dropLike = parseToolResult(await byName.get('bili_alt__like')!.execute(
    'l-alt-drop',
    { id: 'BV1ALT000002', liked: false },
    new AbortController().signal,
  ));
  assert.equal(dropLike.confirmed, false);
  assert.equal(dropLike.localUpdated, false);
  assert.equal(dropLike.action.outcome.status, 'unknown');
  const likeActions = store.actions(20).filter(action => action.kind === 'app:bili_alt:like');
  assert.ok(likeActions.some(action => action.status === 'unknown'), 'mid-flight socket drop must be recorded as unknown');

  // 7. Cross-instance interop: bili_main__share invokes qq_main via call.apps.query + call.apps.perform.
  const shareResult = parseToolResult(await byName.get('bili_main__share')!.execute(
    's-main',
    { input: 'BV1MAIN00001', group_id: 888001 },
    new AbortController().signal,
  ));
  assert.equal(shareResult.outcome, 'success');
  assert.equal(shareResult.instance, 'qq_main');
  assert.equal(shareResult.message_id, 774411);
  assert.equal(store.event(shareResult.sourceId)?.kind, 'app:bili_main:share');

  const shareAction = store.actionById(shareResult.actionId);
  assert.ok(shareAction);
  assert.equal(shareAction.kind, 'app:bili_main:share');
  assert.equal(shareAction.status, 'success');
  assert.equal(shareAction.conversation, 'qq:1000000001:group:888001');

  assert.deepEqual(
    qqCalls.map(call => `${call.instanceId}:${call.action}`),
    ['qq_main:get_mini_app_ark', 'qq_main:send_group_msg'],
  );
  assert.equal(qqCalls[1]!.params.group_id, 888001);

  // 8. Account UID mismatch check: swapping bili_alt's cookie to MAIN_COOKIE is refused before any write.
  credentials.BILIBILI_ALT_COOKIE = MAIN_COOKIE;
  await assert.rejects(
    () => byName.get('bili_alt__like')!.execute('l-alt-mismatch', { id: 'BV1ALT000002', liked: true }, new AbortController().signal),
    /does not match configured accountId/i,
  );
});

test('E2E ADR-0020 static discovery: all 5 external app packages validate app.json + catalog.json without executing index.mjs', async t => {
  assert.deepEqual([...APPS].sort(), ['bilibili', 'music', 'searxng', 'voice-tts', 'xiaohongshu']);

  // Build all 5 packages into a fresh directory via packages/build.mjs (exact output/apps/<id>/ layout).
  const dir = tempDir(t, 'qiuyue-e2e-static-');
  const appsDir = join(dir, 'apps');
  for (const id of APPS) {
    const outDir = join(appsDir, id);
    await packageApp(id, outDir);
    assert.ok(existsSync(join(outDir, 'index.mjs')), `${id}/index.mjs should be emitted`);
    assert.ok(existsSync(join(outDir, 'app.json')), `${id}/app.json should be emitted`);
    assert.ok(existsSync(join(outDir, 'catalog.json')), `${id}/catalog.json should be emitted`);
  }

  // Replace every index.mjs with a poison module that crashes if imported or executed during static discovery.
  for (const id of APPS) {
    writeFileSync(
      join(appsDir, id, 'index.mjs'),
      `throw new Error('ADR-0020 VIOLATION: ${id}/index.mjs was executed during static AppRegistry discovery!');\n`,
    );
  }

  const registry = new AppRegistry({ appsDirectory: appsDir });
  assert.deepEqual(registry.diagnostics(), [], 'all 5 external packages must validate cleanly with zero diagnostics');

  const expectedSpecs: Record<string, {
    category: string;
    accountPlatform?: string;
    defaultTokenEnv?: string;
    ops: string[];
  }> = {
    bilibili: {
      category: 'social',
      accountPlatform: 'bilibili',
      defaultTokenEnv: 'BILIBILI_COOKIE',
      ops: ['browse', 'following', 'read', 'history', 'keep', 'like', 'share'],
    },
    xiaohongshu: {
      category: 'social',
      accountPlatform: 'xiaohongshu',
      defaultTokenEnv: 'XIAOHONGSHU_TOKEN',
      ops: ['browse', 'read', 'history', 'keep', 'like', 'share'],
    },
    music: {
      category: 'social',
      ops: ['search', 'read', 'history', 'keep', 'share'],
    },
    'voice-tts': {
      category: 'creative',
      ops: ['speak', 'library', 'send'],
    },
    searxng: {
      category: 'utility',
      ops: ['search'],
    },
  };

  for (const [id, spec] of Object.entries(expectedSpecs)) {
    const entry = registry.get(id);
    assert.ok(entry, `AppRegistry should discover external app "${id}"`);
    assert.equal(entry.origin, 'external');
    assert.equal(entry.manifest.apiVersion, 3);
    assert.equal(entry.manifest.category, spec.category);
    assert.equal(entry.traits.multiInstance, true);
    assert.equal(entry.traits.reload, 'hot');
    assert.equal(entry.traits.essential, false);
    assert.equal(entry.traits.account?.platform, spec.accountPlatform);
    assert.equal(entry.traits.account?.defaultTokenEnv, spec.defaultTokenEnv);

    const catalog = registry.catalog(id);
    assert.ok(catalog, `${id} must expose a validated static catalog.json`);
    assert.deepEqual(
      catalog.actions.map(action => action.name),
      spec.ops,
      `${id} catalog actions must use streamlined bare operation names without redundant prefix`,
    );
    const opSet = new Set(catalog.actions.map(action => action.name));
    for (const action of catalog.actions) {
      assert.ok(typeof action.category === 'string' && action.category.trim().length > 0);
      assert.ok(typeof action.summary === 'string' && action.summary.trim().length > 0);
      assert.equal(typeof action.readOnly, 'boolean');
      assert.equal(action.inputSchema.type, 'object');
    }
    assert.ok(Array.isArray(catalog.frequent));
    for (const frequent of catalog.frequent) {
      assert.ok(opSet.has(frequent), `${id} frequent op "${frequent}" must exist in catalog actions`);
    }
  }

  // Static credential discovery works offline across default & multi-instance configs without executing code.
  const refs = registry.credentialReferences({
    bili_main: { app: 'bilibili', tokenEnv: 'BILIBILI_COOKIE' },
    bili_alt: { app: 'bilibili', tokenEnv: 'BILIBILI_ALT_COOKIE' },
    xhs_alt: { app: 'xiaohongshu', tokenEnv: 'XHS_ALT_TOKEN' },
  });
  assert.ok(refs.some(ref => ref.appId === 'bilibili' && ref.instanceId === 'bili_main' && ref.name === 'BILIBILI_COOKIE'));
  assert.ok(refs.some(ref => ref.appId === 'bilibili' && ref.instanceId === 'bili_alt' && ref.name === 'BILIBILI_ALT_COOKIE'));
  assert.ok(refs.some(ref => ref.appId === 'xiaohongshu' && ref.instanceId === 'xhs_alt' && ref.name === 'XHS_ALT_TOKEN'));
  assert.ok(refs.some(ref => ref.appId === 'searxng' && ref.name === 'SEARXNG_API_KEY'));
  assert.ok(refs.some(ref => ref.appId === 'voice-tts' && ref.name === 'VOICE_TTS_API_KEY'));

  // Offline permission validation rejects unknown operation names against static catalog.json before importing index.mjs.
  const store = new Store(join(dir, 'life.sqlite'));
  t.after(() => store.close());
  const badManager = new AppManager({
    config: makeAppTestConfig({
      appsDirectory: appsDir,
      appsDataDirectory: join(dir, 'data'),
      apps: {
        bili_bad: {
          app: 'bilibili',
          enabled: true,
          tools: { allow: '*', deny: ['nonexistent_op'] },
        },
      },
    }),
    registry,
    host: new AppHost(),
    store,
  });
  await badManager.start();
  t.after(() => badManager.stop());
  const badStatus = badManager.status().apps.find(app => app.instanceId === 'bili_bad');
  assert.equal(badStatus?.state, 'failed');
  assert.match(badStatus?.error ?? '', /unknown.*nonexistent_op|nonexistent_op/i);

  // If `output/apps/` already exists on disk from `node packages/build.mjs`, also verify its static discovery directly.
  const repoOutputApps = join(process.cwd(), 'output', 'apps');
  if (APPS.every(id => existsSync(join(repoOutputApps, id, 'app.json')))) {
    const repoRegistry = new AppRegistry({ appsDirectory: repoOutputApps });
    assert.deepEqual(repoRegistry.diagnostics(), []);
    for (const id of APPS) {
      assert.ok(repoRegistry.get(id)?.catalog, `output/apps/${id} should expose a valid static catalog`);
      const manifest = JSON.parse(readFileSync(join(repoOutputApps, id, 'app.json'), 'utf8'));
      assert.equal(manifest.apiVersion, 3);
    }
  }
});

test('E2E multi-instance hot-reload: dual SearXNG instances isolate endpoints/tokens and hot-reload independently', async t => {
  const hitsA: string[] = [];
  const hitsB: string[] = [];
  const hitsB2: string[] = [];

  const startMockSearch = async (label: string, log: string[]) => {
    const server = http.createServer((req, res) => {
      log.push(`${req.headers.authorization ?? ''}|${req.url ?? ''}`);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        results: [{ title: `Hit from ${label}`, url: `https://example.com/${label}`, content: `snippet-${label}` }],
      }));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
    return `http://127.0.0.1:${addr.port}`;
  };

  const urlA = await startMockSearch('A', hitsA);
  const urlB1 = await startMockSearch('B1', hitsB);
  const urlB2 = await startMockSearch('B2', hitsB2);

  const dir = tempDir(t, 'qiuyue-e2e-searxng-');
  const appsDir = join(dir, 'apps');
  await installAllPackagedApps(appsDir);

  const store = new Store(join(dir, 'life.sqlite'));
  t.after(() => store.close());

  const credentials: Record<string, string> = {
    SEARCH_A_KEY: 'token-alpha',
    SEARCH_B_KEY: 'token-beta',
  };

  let currentApps: Record<string, AppInstanceConfig> = {
    search_a: {
      app: 'searxng',
      enabled: true,
      tokenEnv: 'SEARCH_A_KEY',
      settings: { provider: 'searxng', baseUrl: urlA, requestGapMs: 200 },
    },
    search_b: {
      app: 'searxng',
      enabled: true,
      tokenEnv: 'SEARCH_B_KEY',
      settings: { provider: 'searxng', baseUrl: urlB1, requestGapMs: 200 },
    },
  };

  const config = makeAppTestConfig({
    appsDirectory: appsDir,
    appsDataDirectory: join(dir, 'data'),
    apps: currentApps,
  });

  const registry = new AppRegistry({ appsDirectory: appsDir });
  const host = new AppHost();
  const manager = new AppManager({
    config,
    registry,
    host,
    store,
    readConfig: () => ({ ...config, apps: structuredClone(currentApps) }),
    credential: name => credentials[name],
  });
  await manager.start();
  t.after(() => manager.stop());

  const thought = makeThought(store);
  const tools = createTools(config as any, store, () => thought, undefined, asToolsHost(host));

  const callSearch = async (toolName: string, query: string) => {
    const tool = tools.current().find(item => item.name === toolName);
    assert.ok(tool, `expected tool ${toolName}`);
    return parseToolResult(await tool.execute(`call-${toolName}`, { query }, new AbortController().signal));
  };

  const resA = await callSearch('search_a__search', 'vocaloid');
  const resB = await callSearch('search_b__search', 'synthesizer');
  assert.equal(resA.result.results[0].title, 'Hit from A');
  assert.equal(resB.result.results[0].title, 'Hit from B1');
  assert.ok(hitsA[0]!.startsWith('Bearer token-alpha|'));
  assert.ok(hitsB[0]!.startsWith('Bearer token-beta|'));

  // Hot-reload only search_b to point at urlB2; search_a remains untouched.
  currentApps = {
    ...currentApps,
    search_b: {
      ...currentApps.search_b!,
      settings: { provider: 'searxng', baseUrl: urlB2, requestGapMs: 200 },
    },
  };
  const reload = await manager.reload('search_b');
  assert.equal(reload.status, 'done');
  assert.deepEqual(reload.changed, ['search_b']);
  assert.equal(reload.restartRequired, false);

  const resA2 = await callSearch('search_a__search', 'still-a');
  const resB2 = await callSearch('search_b__search', 'now-b2');
  assert.equal(resA2.result.results[0].title, 'Hit from A');
  assert.equal(resB2.result.results[0].title, 'Hit from B2');
  assert.equal(hitsB2.length, 1);
  assert.ok(hitsB2[0]!.startsWith('Bearer token-beta|'));
});
