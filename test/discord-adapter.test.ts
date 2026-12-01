import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { WebSocketServer, type WebSocket as WsSocket } from 'ws';
import {
  DISCORD_API_VERSION,
  DISCORD_FREQUENT_OPERATIONS,
  DISCORD_OPERATIONS,
  discordAdapter,
  type DiscordSettings,
} from '../packages/discord/index.js';
import { nativeAdapterPlugin } from '../src/adapters/native.js';
import { projectActionDisplay, projectEventDisplay } from '../src/display-message.js';
import { PluginHost, type LifePlugin } from '../src/plugins.js';
import { loadUserPlugin } from '../src/plugin-loader.js';
import { inspectPluginManifests, pluginCredentialReferences } from '../src/plugin-manifest.js';
import { Store } from '../src/store.js';
import { ToolRuntime, type ThoughtContext } from '../src/tool-runtime.js';
import { installPackagedPlugin } from './packaged-plugins.js';
import { config } from './helpers.js';

const BOT_ID = '112233445566778899';
const BOT_TOKEN = 'MTExMjIyMzMz.FAKE_DISCORD_TOKEN.SECRET_SIG';

interface RecordedRestRequest {
  method: string;
  path: string;
  headers: http.IncomingHttpHeaders;
  bodyText: string;
  bodyBuffer: Buffer;
}

async function createMockDiscordServer(t: TestContext) {
  const restRequests: RecordedRestRequest[] = [];
  const wsReceived: any[] = [];
  const sockets = new Set<WsSocket>();
  const state = {
    meId: BOT_ID,
    meUsername: 'qiuyue_bot',
    readyUserId: BOT_ID,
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
      if (override.drop) { request.socket.destroy(); return; }
      if (override.status === 204) { response.writeHead(204); response.end(); return; }
      response.writeHead(override.status, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify(override.body ?? {}));
      return;
    }

    if (record.headers.authorization !== `Bot ${BOT_TOKEN}`) {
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
        try { content = JSON.parse(record.bodyText).content ?? ''; } catch { /* ignore */ }
      }
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ id: msgId, channel_id: channelId, content, author: { id: BOT_ID, username: state.meUsername } }));
      return;
    }

    if (record.method === 'GET' && /^\/api\/v10\/channels\/\d+\/messages/.test(record.path)) {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify([{ id: '800001', channel_id: '555', content: 'Older message' }]));
      return;
    }

    if (record.method === 'PUT' && /\/reactions\/.+\/@me$/.test(record.path)) {
      response.writeHead(204); response.end(); return;
    }
    if (record.method === 'DELETE' && /\/reactions\/.+\/@me$/.test(record.path)) {
      response.writeHead(204); response.end(); return;
    }
    if (record.method === 'DELETE' && /^\/api\/v10\/channels\/\d+\/messages\/\d+$/.test(record.path)) {
      response.writeHead(204); response.end(); return;
    }
    if (record.method === 'POST' && /^\/api\/v10\/channels\/\d+\/typing$/.test(record.path)) {
      response.writeHead(204); response.end(); return;
    }
    if (record.method === 'POST' && record.path === '/api/v10/users/@me/channels') {
      const recipientId = JSON.parse(record.bodyText).recipient_id;
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ id: `dm_${recipientId}`.replace(/\D/g, '7'), type: 1, recipients: [{ id: recipientId }] }));
      return;
    }
    if (record.method === 'POST' && /^\/api\/v10\/channels\/\d+\/messages\/\d+\/threads$/.test(record.path)) {
      const name = JSON.parse(record.bodyText).name;
      response.writeHead(201, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ id: '777777', type: 11, name, guild_id: '1001' }));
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
        socket.send(JSON.stringify({
          op: 0,
          s: state.nextSeq++,
          t: 'READY',
          d: {
            v: 10,
            user: { id: state.readyUserId, username: state.meUsername, bot: true },
            session_id: 'sess-abc-123',
            resume_gateway_url: `ws://127.0.0.1:${port}/gateway`,
          },
        }));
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

function baseSettings(mock: { apiBaseUrl: string; gatewayUrl: string }, overrides: Partial<DiscordSettings> = {}): DiscordSettings {
  return {
    instance: 'discord_main',
    accountId: BOT_ID,
    tokenEnv: 'DISCORD_BOT_TOKEN',
    apiBaseUrl: mock.apiBaseUrl,
    gatewayUrl: mock.gatewayUrl,
    intents: 65025,
    allowGuildIds: [],
    denyTools: [],
    maxFileBytes: 25_000_000,
    ...overrides,
  };
}

function bindHost(store: Store, host: PluginHost) {
  const cfg = config();
  cfg.adapters = [];
  const thought: ThoughtContext = { generation: store.settings().generation, sources: new Set(), triggers: new Set(), lifeOnly: false };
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

async function waitFor(predicate: () => boolean, timeoutMs = 3000) {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error('Timed out waiting for condition.');
    await new Promise(resolve => setTimeout(resolve, 15));
  }
}

test('Discord adapter verifies bot identity via GET /users/@me and Gateway READY before allowing dispatch', async t => {
  const mock = await createMockDiscordServer(t);
  const store = new Store(':memory:');
  t.after(() => store.close());

  // Missing token fails cleanly.
  const noTokenHost = new PluginHost([nativeAdapterPlugin(discordAdapter(baseSettings(mock), () => undefined), store)]);
  await assert.rejects(noTokenHost.start(), /DISCORD_BOT_TOKEN/);
  await noTokenHost.stop();

  // Mismatched /users/@me ID fails startup.
  mock.state.meId = '999999999999999999';
  const badMeHost = new PluginHost([nativeAdapterPlugin(discordAdapter(baseSettings(mock), () => BOT_TOKEN), store)]);
  await assert.rejects(badMeHost.start(), /does not match configured accountId/);
  await badMeHost.stop();
  mock.state.meId = BOT_ID;

  // Mismatched Gateway READY user ID fails startup.
  mock.state.readyUserId = '888888888888888888';
  const badReadyHost = new PluginHost([nativeAdapterPlugin(discordAdapter(baseSettings(mock), () => BOT_TOKEN), store)]);
  await assert.rejects(badReadyHost.start(), /READY user.*does not match/);
  await badReadyHost.stop();
  mock.state.readyUserId = BOT_ID;

  // Fatal close code 4004 fails without leaking bot token.
  mock.state.closeCodeOnIdentify = 4004;
  const authFailHost = new PluginHost([nativeAdapterPlugin(discordAdapter(baseSettings(mock), () => BOT_TOKEN), store)]);
  await assert.rejects(authFailHost.start(), error => /4004/.test(String(error)) && !String(error).includes(BOT_TOKEN));
  await authFailHost.stop();
});

test('Discord gateway lifecycle: HELLO, IDENTIFY, HEARTBEAT, RECONNECT/RESUME, INVALID_SESSION, and clean shutdown', async t => {
  const mock = await createMockDiscordServer(t);
  const store = new Store(':memory:');
  const adapter = discordAdapter(baseSettings(mock), () => BOT_TOKEN, { reconnectBaseDelayMs: 25 });
  const host = new PluginHost([nativeAdapterPlugin(adapter, store)]);
  try {
    await host.start();
    const identify = mock.wsReceived.find(frame => frame.op === 2);
    assert.ok(identify);
    assert.equal(identify.d.token, BOT_TOKEN);
    assert.equal(identify.d.intents, 65025);

    // Wait for at least one heartbeat to fire automatically.
    await waitFor(() => mock.wsReceived.some(frame => frame.op === 1));

    // Server-initiated Op 7 RECONNECT triggers Op 6 RESUME with session_id and seq.
    mock.sendOp(7, null);
    await waitFor(() => mock.wsReceived.some(frame => frame.op === 6));
    const resume = mock.wsReceived.find(frame => frame.op === 6);
    assert.equal(resume.d.session_id, 'sess-abc-123');
    assert.equal(typeof resume.d.seq, 'number');

    // Non-resumable Op 9 INVALID_SESSION clears session and re-IDENTIFYs, publishing a perception_gap.
    const identifiesBefore = mock.wsReceived.filter(frame => frame.op === 2).length;
    mock.sendOp(9, false);
    await waitFor(() => mock.wsReceived.filter(frame => frame.op === 2).length > identifiesBefore);
    await waitFor(() => allEvents(store).some(ev => ev.kind === 'perception_gap' && ev.text.includes('reconnected')));

    // Non-resumable close codes 4007 (invalid seq) and 4009 (session timed out) must reset session and re-IDENTIFY rather than looping RESUME.
    for (const closeCode of [4007, 4009]) {
      const identifiesBeforeClose = mock.wsReceived.filter(frame => frame.op === 2).length;
      const resumesBeforeClose = mock.wsReceived.filter(frame => frame.op === 6).length;
      for (const socket of mock.sockets) socket.close(closeCode, 'Session reset');
      await waitFor(() => mock.wsReceived.filter(frame => frame.op === 2).length > identifiesBeforeClose);
      assert.equal(mock.wsReceived.filter(frame => frame.op === 6).length, resumesBeforeClose, `close code ${closeCode} must not send RESUME`);
    }
  } finally {
    await host.stop();
    await waitFor(() => mock.sockets.size === 0);
    store.close();
  }
});

test('Discord events map canonical conversations, addressing, ambient/ephemeral flags, guild allowlist, display, and media', async t => {
  const mock = await createMockDiscordServer(t);
  const store = new Store(':memory:');
  const adapter = discordAdapter(baseSettings(mock, { allowGuildIds: ['1001'] }), () => BOT_TOKEN);
  const host = new PluginHost([nativeAdapterPlugin(adapter, store)]);
  try {
    const h = bindHost(store, host);
    await host.start();

    // Register guild channel and thread metadata.
    mock.dispatch('GUILD_CREATE', {
      id: '1001',
      channels: [{ id: '2001', type: 0, name: 'general' }],
      threads: [{ id: '3001', type: 11, name: 'sketch-thread' }],
    });

    // Send a bot message first so replies to it are recognized as addressed even without referenced_message.
    const sent = await h.run('discord_main__createMessage', { channel_id: '2001', content: 'Hi everyone' });
    assert.equal(sent.outcome.status, 'success');
    const botMsgId = sent.outcome.result.id as string;

    // 1. Ordinary guild channel message (not addressed).
    mock.dispatch('MESSAGE_CREATE', {
      id: 'm1', channel_id: '2001', guild_id: '1001', content: 'hello channel',
      timestamp: '2026-12-01T12:00:00.000Z',
      author: { id: '4001', username: 'alice', global_name: 'Alice G' },
      member: { nick: 'AliceNick' },
      attachments: [
        { id: 'a1', filename: 'voice.ogg', content_type: 'audio/ogg', size: 12000, duration_secs: 5, url: 'https://cdn.discordapp.com/attachments/1/2/voice.ogg' },
        { id: 'a2', filename: 'evil.ogg', content_type: 'audio/ogg', size: 1000, url: 'https://evil.example/evil.ogg' },
      ],
      flags: 1 << 13,
    });
    // 2. Guild message mentioning bot -> addressed: true.
    mock.dispatch('MESSAGE_CREATE', {
      id: 'm2', channel_id: '2001', guild_id: '1001', content: `hey <@${BOT_ID}> look`,
      author: { id: '4001', username: 'alice' },
      mentions: [{ id: BOT_ID }],
    });
    // 3. Thread message replying to bot's sent message -> conversation type thread, addressed: true.
    mock.dispatch('MESSAGE_CREATE', {
      id: 'm3', channel_id: '3001', guild_id: '1001', content: 'replied in thread',
      author: { id: '4002', username: 'bob' },
      message_reference: { message_id: botMsgId, channel_id: '2001' },
      referenced_message: { id: botMsgId, content: 'Hi everyone', author: { id: BOT_ID } },
    });
    // 4. Direct message (no guild_id) -> conversation type private, addressed: true.
    mock.dispatch('MESSAGE_CREATE', {
      id: 'm4', channel_id: '9001', content: 'secret dm',
      author: { id: '4003', username: 'carol' },
    });
    // 5. Disallowed guild -> ignored by allowGuildIds.
    mock.dispatch('MESSAGE_CREATE', {
      id: 'm5', channel_id: '8001', guild_id: '9999', content: 'other guild',
      author: { id: '4004', username: 'dave' },
    });
    // 6. Bot's own echo -> own: true, ambient.
    mock.dispatch('MESSAGE_CREATE', {
      id: botMsgId, channel_id: '2001', guild_id: '1001', content: 'Hi everyone',
      author: { id: BOT_ID, username: 'qiuyue_bot' },
    });
    // 7. Reactions, edit, delete, typing.
    mock.dispatch('MESSAGE_REACTION_ADD', { channel_id: '2001', guild_id: '1001', message_id: 'm1', user_id: '4001', emoji: { name: '🔥', id: null } });
    mock.dispatch('MESSAGE_REACTION_REMOVE', { channel_id: '2001', guild_id: '1001', message_id: 'm1', user_id: '4001', emoji: { name: '🔥', id: null } });
    mock.dispatch('MESSAGE_UPDATE', { id: 'm1', channel_id: '2001', guild_id: '1001', content: 'edited hello', edited_timestamp: '2026-12-01T12:01:00.000Z', author: { id: '4001', username: 'alice' } });
    mock.dispatch('MESSAGE_DELETE', { id: 'm1', channel_id: '2001', guild_id: '1001' });
    mock.dispatch('TYPING_START', { channel_id: '2001', guild_id: '1001', user_id: '4001', timestamp: 1764590400 });

    await waitFor(() => allEvents(store).some(ev => ev.kind === 'notice:typing'));
    const events = allEvents(store);

    const byMsg = (id: string) => events.find(ev => ev.kind === 'message' && ev.source?.messageId === id);
    const m1 = byMsg('m1')!;
    assert.equal(m1.source?.conversation, `discord:${BOT_ID}:channel:2001`);
    assert.equal(m1.source?.conversationName, 'general');
    assert.equal(m1.source?.actor, 'discord:user:4001');
    assert.equal(m1.source?.actorName, 'AliceNick');
    assert.equal(m1.source?.addressed, false);
    assert.equal(m1.source?.attention, 'normal');

    // Media hook exposes only Discord CDN attachments and labels voice messages as voice.
    const media = host.media(m1);
    assert.equal(media.length, 1);
    assert.equal(media[0]!.kind, 'voice');
    assert.equal(media[0]!.seconds, 5);

    // Display projector renders structured incoming & outgoing Discord messages.
    const projectedIn = projectEventDisplay(m1, host.displayProjectors());
    assert.equal(projectedIn.sender, 'AliceNick');
    assert.equal(projectedIn.sourceName, 'general');
    assert.equal(projectedIn.message?.direction, 'incoming');
    assert.ok(projectedIn.message?.parts.some(p => p.kind === 'text' && p.text === 'hello channel'));

    const m2 = byMsg('m2')!;
    assert.equal(m2.source?.addressed, true);
    const m3 = byMsg('m3')!;
    assert.equal(m3.source?.conversation, `discord:${BOT_ID}:thread:3001`);
    assert.equal(m3.source?.conversationName, 'sketch-thread');
    assert.equal(m3.source?.addressed, true);
    const m4 = byMsg('m4')!;
    assert.equal(m4.source?.conversation, `discord:${BOT_ID}:private:9001`);
    assert.equal(m4.source?.addressed, true);
    assert.equal(byMsg('m5'), undefined, 'disallowed guild events are filtered');
    const ownEcho = byMsg(botMsgId)!;
    assert.equal(ownEcho.source?.own, true);
    assert.equal(ownEcho.source?.attention, 'ambient');

    const reactAdd = events.find(ev => ev.kind === 'notice:reaction_add')!;
    assert.equal(reactAdd.source?.attention, 'ambient');
    assert.equal(reactAdd.source?.addressed, false);
    assert.ok(events.some(ev => ev.kind === 'notice:reaction_remove' && ev.source?.attention === 'ambient'));
    assert.ok(events.some(ev => ev.kind === 'notice:message_update'));
    assert.ok(events.some(ev => ev.kind === 'notice:message_delete' && ev.source?.attention === 'ambient'));
    const typing = events.find(ev => ev.kind === 'notice:typing')!;
    assert.equal(typing.source?.attention, 'ambient');
    assert.equal(typing.source?.ephemeral, true);

    const sentAction = store.actions().find(a => a.kind === 'discord_main__createMessage')!;
    const projectedOut = projectActionDisplay(sentAction, host.displayProjectors());
    assert.equal(projectedOut.message?.direction, 'outgoing');
    assert.equal(projectedOut.message?.parts[0]?.text, 'Hi everyone');
  } finally {
    await host.stop();
    store.close();
  }
});

test('Discord REST v10 catalog, multipart drawing:<uuid> uploads, and ADR-0008 failed vs unknown classification', async t => {
  const mock = await createMockDiscordServer(t);
  const store = new Store(':memory:');
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-discord-upload-'));
  const drawingPath = join(dir, 'sketch.png');
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);
  writeFileSync(drawingPath, pngBytes);

  // Lightweight drawing resolver plugin exercising encodeMedia on the Discord adapter.
  const fakeDrawingId = 'drawing:11111111-2222-3333-4444-555555555555';
  const drawingPlugin: LifePlugin = {
    id: 'test-drawing-resolver',
    tools: () => [],
    resolveMedia: value => value === fakeDrawingId
      ? { data: pngBytes, mimeType: 'image/png', path: drawingPath, filename: 'sketch.png' }
      : undefined,
  };

  const adapterPlugin = nativeAdapterPlugin(discordAdapter(baseSettings(mock), () => BOT_TOKEN), store);
  const host = new PluginHost([drawingPlugin, adapterPlugin]);
  try {
    const h = bindHost(store, host);
    await host.start();

    // Verify frequent vs deferred split (ADR-0023) and reviewTools (readOnly only).
    assert.equal(h.tools.length, DISCORD_OPERATIONS.length);
    for (const op of DISCORD_FREQUENT_OPERATIONS) {
      const tool = h.tools.find(item => item.name === `discord_main__${op}`);
      assert.ok(tool, op);
      assert.equal((tool as { defer?: boolean }).defer, undefined, `${op} should be frequent (not deferred)`);
    }
    const bulkDelete = h.tools.find(item => item.name === 'discord_main__bulkDeleteMessages') as { defer?: boolean };
    assert.equal(bulkDelete.defer, true, 'non-frequent operation should be deferred');
    assert.ok(adapterPlugin.reviewTools?.includes('discord_main__getChannelMessages'));
    assert.ok(!adapterPlugin.reviewTools?.includes('discord_main__createMessage'));
    assert.equal(host.endsThought('discord_main__createMessage', { outcome: 'success' }), true);
    assert.equal(host.endsThought('discord_main__createMessage', { outcome: 'failed' }), false);

    // Read-only query records experience provenance.
    const history = await h.run('discord_main__getChannelMessages', { channel_id: '555', limit: 10 });
    assert.ok(history.sourceId);
    assert.equal(history.result[0].content, 'Older message');
    assert.ok(h.thought.sources.has(history.sourceId));

    // Reaction URL-encodes Unicode emoji and handles 204 No Content.
    const reacted = await h.run('discord_main__createReaction', { channel_id: '555', message_id: '800001', emoji: '🔥' });
    assert.equal(reacted.outcome.status, 'success');
    assert.equal(mock.restRequests.at(-1)!.path, '/api/v10/channels/555/messages/800001/reactions/%F0%9F%94%A5/@me');

    // Audit log reason header on deleteMessage.
    const deleted = await h.run('discord_main__deleteMessage', { channel_id: '555', message_id: '800001', audit_log_reason: 'cleanup test' });
    assert.equal(deleted.outcome.status, 'success');
    assert.equal(mock.restRequests.at(-1)!.headers['x-audit-log-reason'], 'cleanup%20test');

    // Multipart upload via drawing:<uuid> -> encodeMedia -> FormData with payload_json + files[0].
    const uploaded = await h.run('discord_main__createMessage', {
      channel_id: '555',
      content: 'Here is my sketch',
      files: [fakeDrawingId],
    });
    assert.equal(uploaded.outcome.status, 'success');
    const uploadReq = mock.restRequests.at(-1)!;
    assert.match(String(uploadReq.headers['content-type']), /^multipart\/form-data;/);
    assert.ok(uploadReq.bodyText.includes('name="payload_json"'));
    assert.ok(uploadReq.bodyText.includes('"content":"Here is my sketch"'));
    assert.ok(uploadReq.bodyText.includes('"filename":"sketch.png"'));
    assert.ok(uploadReq.bodyText.includes('name="files[0]"'));
    assert.ok(uploadReq.bodyBuffer.includes(pngBytes));
    // Action ledger keeps compact drawing:<uuid> reference, not file bytes!
    const storedUploadAction = store.actionById(uploaded.outcome.id)!;
    assert.deepEqual(storedUploadAction.args.files, [fakeDrawingId]);

    // Pre-dispatch unreadable file fails definitely without sending HTTP request.
    const countBeforeMissing = mock.restRequests.length;
    const badFile = await h.run('discord_main__createMessage', {
      channel_id: '555',
      files: [{ file: join(dir, 'does-not-exist.png') }],
    });
    assert.equal(badFile.outcome.status, 'failed');
    assert.equal(mock.restRequests.length, countBeforeMissing);

    // ADR-0008: 400/403/404 are definite failures; 500 and dropped connections remain unknown and deduplicate retries.
    mock.state.restOverride = () => ({ status: 403, body: { code: 50013, message: `Missing Permissions (${BOT_TOKEN})` } });
    const forbidden = await h.run('discord_main__createMessage', { channel_id: '555', content: 'denied' });
    assert.equal(forbidden.outcome.status, 'failed');
    assert.ok(!JSON.stringify(forbidden).includes(BOT_TOKEN), 'bot token must be scrubbed from error receipts');

    mock.state.restOverride = () => ({ status: 503, body: { message: 'Service Unavailable' } });
    const countBefore503 = mock.restRequests.length;
    const unknown503 = await h.run('discord_main__createMessage', { channel_id: '555', content: 'maybe-sent' });
    assert.equal(unknown503.outcome.status, 'unknown');
    const retry503 = await h.run('discord_main__createMessage', { channel_id: '555', content: 'maybe-sent' });
    assert.equal(retry503.reused, true);
    assert.equal(mock.restRequests.length, countBefore503 + 1, 'unknown outcome must not be re-dispatched');

    mock.state.restOverride = () => ({ status: 0, drop: true });
    const dropped = await h.run('discord_main__createMessage', { channel_id: '555', content: 'dropped-conn' });
    assert.equal(dropped.outcome.status, 'unknown');
    assert.ok(!JSON.stringify(store.actions()).includes(BOT_TOKEN));
  } finally {
    await host.stop();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('packaged Discord plugin builds cleanly with packages/build.mjs, exposes manifest/credential metadata, and runs end-to-end', async t => {
  const mock = await createMockDiscordServer(t);
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-discord-pkg-'));
  const store = new Store(':memory:');
  const cfg = config();
  cfg.extensions.directory = join(dir, 'plugins');
  cfg.extensions.dataDirectory = join(dir, 'data');
  cfg.extensions.settings.discord = {
    instance: 'discord_main',
    accountId: BOT_ID,
    tokenEnv: 'DISCORD_BOT_TOKEN',
    apiBaseUrl: mock.apiBaseUrl,
    gatewayUrl: mock.gatewayUrl,
    denyTools: ['bulkDeleteMessages', 'executeWebhook'],
  };
  cfg.plugins.discord = true;
  await installPackagedPlugin(cfg.extensions.directory, 'discord');

  const inspected = inspectPluginManifests(cfg.extensions.directory);
  assert.equal(inspected.metadata.discord?.defaultEnabled, false);
  assert.equal(inspected.metadata.discord?.apiVersion, 2);
  assert.deepEqual(pluginCredentialReferences(cfg.extensions), [{ name: 'DISCORD_BOT_TOKEN', plugin: 'discord' }]);

  const loaded = await loadUserPlugin('discord', cfg, store, name => name === 'DISCORD_BOT_TOKEN' ? BOT_TOKEN : undefined, AbortSignal.timeout(5000));
  assert.equal(loaded.plugin.requiresRestart, true, 'platform adapter plugins must require restart');
  const host = new PluginHost([loaded.plugin]);
  try {
    const h = bindHost(store, host);
    await host.start();

    assert.ok(h.tools.some(tool => tool.name === 'discord_main__createMessage'));
    assert.ok(!h.tools.some(tool => tool.name === 'discord_main__bulkDeleteMessages'));
    assert.ok(!h.tools.some(tool => tool.name === 'discord_main__executeWebhook'));

    mock.dispatch('MESSAGE_CREATE', {
      id: 'pkg_m1', channel_id: '6001', content: 'ping from packaged test',
      author: { id: '5001', username: 'tester' },
    });
    await waitFor(() => allEvents(store).some(ev => ev.source?.messageId === 'pkg_m1'));
    const reply = await h.run('discord_main__createMessage', { channel_id: '6001', content: 'pong!' });
    assert.equal(reply.outcome.status, 'success');
    assert.equal(loaded.plugin.nativeActions?.accounts?.[0]?.platform, 'discord');
    assert.equal(DISCORD_API_VERSION, 'discord-rest-v10');

    // Bundled plugin ADR-0008 classification across esbuild realm boundary:
    // pre-dispatch failure and 4xx rejection map to 'failed', while 5xx and dropped connections remain 'unknown'.
    const countBeforeMissing = mock.restRequests.length;
    const pkgMissing = await h.run('discord_main__createMessage', { channel_id: '6001', files: [{ file: join(dir, 'missing.png') }] });
    assert.equal(pkgMissing.outcome.status, 'failed');
    assert.equal(mock.restRequests.length, countBeforeMissing);

    mock.state.restOverride = () => ({ status: 403, body: { code: 50013, message: `Missing Permissions (${BOT_TOKEN})` } });
    const pkg403 = await h.run('discord_main__createMessage', { channel_id: '6001', content: 'bundled-403' });
    assert.equal(pkg403.outcome.status, 'failed');
    assert.equal((pkg403.outcome.result as { status?: number })?.status, 403);
    assert.ok(!JSON.stringify(pkg403).includes(BOT_TOKEN));

    mock.state.restOverride = () => ({ status: 503, body: { message: 'Upstream Down' } });
    const countBefore503 = mock.restRequests.length;
    const pkg503 = await h.run('discord_main__createMessage', { channel_id: '6001', content: 'bundled-503' });
    assert.equal(pkg503.outcome.status, 'unknown');
    const pkg503Retry = await h.run('discord_main__createMessage', { channel_id: '6001', content: 'bundled-503' });
    assert.equal(pkg503Retry.reused, true);
    assert.equal(mock.restRequests.length, countBefore503 + 1);

    mock.state.restOverride = () => ({ status: 0, drop: true });
    const pkgDropped = await h.run('discord_main__createMessage', { channel_id: '6001', content: 'bundled-drop' });
    assert.equal(pkgDropped.outcome.status, 'unknown');
  } finally {
    await host.stop();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
