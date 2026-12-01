import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AppHost } from '../src/app-host.js';
import { AppManager } from '../src/app-manager.js';
import { AppRegistry } from '../src/app-registry.js';
import { createSnowlumaRegistration } from '../src/apps/snowluma/index.js';
import { createTelegramRegistration } from '../src/apps/telegram/index.js';
import { createTools, forReview } from '../src/tools.js';
import { Store } from '../src/store.js';
import type { ThoughtContext } from '../src/tool-runtime.js';
import {
  assertSafeEndpointUrl,
  detectAudioFormat,
  measureAudioSeconds,
  parseBaseUrl,
  setup as setupVoiceTts,
} from '../packages/voice-tts/index.js';
import {
  asToolsHost,
  installPackagedApp,
  makeAppTestConfig,
  makeMockSnowlumaClientFactory,
} from './packaged-apps.js';

const QQ_ACCOUNT_ID = '1000000001';
const TG_ACCOUNT_ID = '1000000002';

/** Constant-rate MPEG-1 Layer III stream at 44.1 kHz / 128 kbps (~2.6s for 100 frames). */
function mp3(frames = 100): Buffer {
  const frame = Buffer.alloc(Math.floor((144_000 * 128) / 44_100));
  frame.set([0xff, 0xfb, 9 << 4, 0]);
  return Buffer.concat(Array.from({ length: frames }, () => frame));
}

/** Minimal valid PCM WAV buffer of `seconds` duration (16 kHz, mono, 16-bit). */
function wav(seconds = 2): Buffer {
  const sampleRate = 16_000;
  const byteRate = sampleRate * 2;
  const dataSize = Math.round(seconds * byteRate);
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0, 'latin1');
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8, 'latin1');
  buf.write('fmt ', 12, 'latin1');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(byteRate, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'latin1');
  buf.writeUInt32LE(dataSize, 40);
  return buf;
}

/** Minimal Ogg Opus byte stream with OpusHead + final OggS page granule for `seconds`. */
function oggOpus(seconds = 3): Buffer {
  const preSkip = 312;
  const headPage = Buffer.alloc(47);
  headPage.write('OggS', 0, 'latin1');
  headPage[4] = 0;
  headPage.writeBigUInt64LE(0n, 6);
  headPage[26] = 1;
  headPage[27] = 19;
  headPage.write('OpusHead', 28, 'latin1');
  headPage.writeUInt16LE(preSkip, 38);

  const audioPage = Buffer.alloc(32);
  audioPage.write('OggS', 0, 'latin1');
  audioPage[4] = 0;
  audioPage.writeBigUInt64LE(BigInt(Math.round(seconds * 48_000) + preSkip), 6);
  audioPage[26] = 1;
  audioPage[27] = 4;
  return Buffer.concat([headPage, audioPage]);
}

const jsonOf = (result: any) => JSON.parse(result.content[0].text);

test('audio format detection and duration measurement handle MP3, WAV, and Ogg Opus and reject non-audio', () => {
  const mp3Buf = mp3(100);
  assert.deepEqual(detectAudioFormat(mp3Buf), { format: 'mp3', ext: 'mp3', mimeType: 'audio/mpeg' });
  assert.ok(Math.abs(measureAudioSeconds(mp3Buf, 'audio/mpeg')! - 2.6) <= 0.1);

  const wavBuf = wav(2);
  assert.deepEqual(detectAudioFormat(wavBuf), { format: 'wav', ext: 'wav', mimeType: 'audio/wav' });
  assert.equal(measureAudioSeconds(wavBuf, 'audio/wav'), 2);

  const oggBuf = oggOpus(3);
  assert.deepEqual(detectAudioFormat(oggBuf), { format: 'ogg', ext: 'ogg', mimeType: 'audio/ogg' });
  assert.equal(measureAudioSeconds(oggBuf, 'audio/ogg'), 3);

  assert.equal(detectAudioFormat(Buffer.from('<html>not audio</html>')), undefined);
  assert.equal(detectAudioFormat(Buffer.from('{}')), undefined);
});

test('packaged voice-tts app manifest & catalog are opt-in (defaultEnabled: false) and expose credential metadata safely', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-voice-manifest-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const appsDir = join(dir, 'apps');
  await installPackagedApp(appsDir, 'voice-tts');

  const registry = new AppRegistry({ appsDirectory: appsDir });
  const entry = registry.get('voice-tts');
  assert.ok(entry);
  assert.equal(entry.manifest.id, 'voice-tts');
  assert.equal(entry.manifest.apiVersion, 3);
  assert.equal(entry.manifest.category, 'creative');
  assert.equal(entry.manifest.defaultEnabled, false);
  assert.equal(entry.traits.multiInstance, true);
  assert.equal(entry.traits.reload, 'hot');
  assert.deepEqual(registry.catalog('voice-tts')?.actions.map(a => a.name), ['speak', 'library', 'send']);
  assert.ok(registry.credentialReferences().some(ref => ref.appId === 'voice-tts' && ref.name === 'VOICE_TTS_API_KEY'));

  const store = new Store(':memory:');
  t.after(() => store.close());

  // Absent from config.apps -> not instantiated (opt-in).
  const emptyCfg = makeAppTestConfig({ appsDirectory: appsDir, appsDataDirectory: join(dir, 'data'), apps: {} });
  const emptyHost = new AppHost();
  const emptyMgr = new AppManager({ config: emptyCfg, registry, host: emptyHost, store });
  await emptyMgr.start();
  assert.equal(emptyHost.listInstances().length, 0);
  await emptyMgr.stop();

  // Explicitly enabled -> tools load namespaced, library is review-allowed, speak/send are not.
  const cfg = makeAppTestConfig({
    appsDirectory: appsDir,
    appsDataDirectory: join(dir, 'data'),
    apps: { voice_main: { app: 'voice-tts', enabled: true } },
  });
  const host = new AppHost();
  const mgr = new AppManager({ config: cfg, registry, host, store });
  await mgr.start();
  t.after(async () => { await mgr.stop(); });

  const thought: ThoughtContext = { generation: store.settings().generation, sources: new Set(), triggers: new Set(), lifeOnly: false };
  const tools = createTools(cfg as any, store, () => thought, undefined, asToolsHost(host));
  const review = forReview(tools);
  assert.ok(tools.current().some(tool => tool.name === 'voice_main__speak'));
  assert.ok(tools.current().some(tool => tool.name === 'voice_main__library'));
  // No QQ or Telegram instance registered in host -> send dynamically hidden.
  assert.equal(tools.current().some(tool => tool.name === 'voice_main__send'), false);
  assert.ok(review.current().some(tool => tool.name === 'voice_main__library'));
  assert.equal(review.current().some(tool => tool.name === 'voice_main__speak'), false);
  assert.equal(review.current().some(tool => tool.name === 'voice_main__send'), false);
});

test('SSRF validation blocks private/local hosts by default and always blocks metadata, bad schemes, credentials, and redirects', async () => {
  assert.throws(() => parseBaseUrl('file:///etc/passwd'), /HTTP\/HTTPS/);
  assert.throws(() => parseBaseUrl('https://user:pass@api.example.com/v1'), /embedded credentials/);
  assert.throws(() => parseBaseUrl('https://api.example.com/v1?token=1'), /query parameters/);

  await assert.rejects(assertSafeEndpointUrl('http://127.0.0.1:8080/v1', false), /local or private network/);
  await assert.rejects(assertSafeEndpointUrl('http://10.0.0.5:8080/v1', false), /local or private network/);
  await assert.rejects(assertSafeEndpointUrl('http://192.168.1.5:8080/v1', false), /local or private network/);
  await assert.rejects(assertSafeEndpointUrl('http://169.254.169.254/v1', false), /link-local, metadata/);
  await assert.rejects(assertSafeEndpointUrl('http://[::1]:8080/v1', false), /local or private network/);
  await assert.rejects(
    assertSafeEndpointUrl('https://rebind.example/v1', false, undefined, async () => [{ address: '127.0.0.1', family: 4 }]),
    /local or private network/,
  );

  const ok = await assertSafeEndpointUrl('https://tts.example/v1', false, undefined, async () => [{ address: '8.8.8.8', family: 4 }]);
  assert.equal(ok.href, 'https://tts.example/v1');

  const localOk = await assertSafeEndpointUrl('http://127.0.0.1:8080/v1', true);
  assert.equal(localOk.href, 'http://127.0.0.1:8080/v1');
  await assert.rejects(assertSafeEndpointUrl('http://169.254.169.254/latest', true), /link-local, metadata/);
  await assert.rejects(assertSafeEndpointUrl('http://0.0.0.0:8080/v1', true), /link-local, metadata/);
  await assert.rejects(assertSafeEndpointUrl('http://[fe80::1]:8080/v1', true), /link-local, metadata/);
  await assert.rejects(assertSafeEndpointUrl('http://[::ffff:169.254.169.254]/v1', true), /link-local, metadata/);
  await assert.rejects(assertSafeEndpointUrl('http://[::ffff:a9fe:a9fe]/v1', true), /link-local, metadata/);
  await assert.rejects(assertSafeEndpointUrl('http://[::ffff:0.0.0.0]/v1', true), /link-local, metadata/);
  await assert.rejects(assertSafeEndpointUrl('http://[64:ff9b::169.254.169.254]/v1', true), /link-local, metadata/);
  await assert.rejects(assertSafeEndpointUrl('http://[0:0:0:0:0:0:0:0]:8080/v1', true), /link-local, metadata/);
});

test('voice-tts speak synthesizes asynchronously, supports ctx.media playback, enforces daily budget, and never leaks credentials or follows redirects', async t => {
  const secret = 'tts-super-secret-token-999';
  const requests: { path: string; auth: string | undefined; body: any }[] = [];
  let mode: 'mp3' | 'ogg' | 'redirect' | 'auth-error' | 'html' = 'mp3';
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    requests.push({
      path: req.url ?? '',
      auth: req.headers.authorization,
      body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
    });
    if (mode === 'redirect') {
      res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data/' });
      res.end();
      return;
    }
    if (mode === 'auth-error') {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: `Invalid key ${secret} rejected` } }));
      return;
    }
    if (mode === 'html') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<html>gateway error</html>');
      return;
    }
    const payload = mode === 'ogg' ? oggOpus(3) : mp3(100);
    res.writeHead(200, { 'Content-Type': mode === 'ogg' ? 'audio/ogg' : 'audio/mpeg' });
    res.end(payload);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as { port: number }).port;
  t.after(async () => { await new Promise<void>(resolve => server.close(() => resolve())); });

  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-voice-synth-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const appsDir = join(dir, 'apps');
  await installPackagedApp(appsDir, 'voice-tts');
  const registry = new AppRegistry({ appsDirectory: appsDir });

  // 1. Default allowLocalBaseUrl=false blocks localhost WITHOUT ever hitting the server or sending credentials.
  const ssrfStore = new Store(':memory:');
  t.after(() => ssrfStore.close());
  const ssrfCfg = makeAppTestConfig({
    appsDirectory: appsDir,
    appsDataDirectory: join(dir, 'data-ssrf'),
    apps: {
      voice_main: {
        app: 'voice-tts',
        enabled: true,
        settings: { baseUrl: `http://127.0.0.1:${port}/v1`, requestsPerDay: 5 },
      },
    },
  });
  const ssrfHost = new AppHost();
  const ssrfMgr = new AppManager({
    config: ssrfCfg,
    registry,
    host: ssrfHost,
    store: ssrfStore,
    credential: name => (name === 'VOICE_TTS_API_KEY' ? secret : undefined),
  });
  await ssrfMgr.start();
  const ssrfThought: ThoughtContext = { generation: ssrfStore.settings().generation, sources: new Set(), triggers: new Set(), lifeOnly: false };
  const ssrfTools = createTools(ssrfCfg as any, ssrfStore, () => ssrfThought, undefined, asToolsHost(ssrfHost));
  await ssrfTools.current().find(tool => tool.name === 'voice_main__speak')!.execute('s0', { text: 'Blocked localhost' });
  await ssrfHost.get('voice_main')!.idle();
  assert.equal(requests.length, 0, 'localhost request was blocked before sending Authorization');
  const ssrfFailEvent = ssrfStore.claim(10)!.events.find(e => e.kind === 'app:voice_main:ready')!;
  assert.match(String((ssrfFailEvent.payload.data as any).error), /local or private network/);
  await ssrfMgr.stop();

  // 2. With allowLocalBaseUrl=true, full async synthesis, ctx.media playback, redirect block, secret scrubbing, and daily budget work.
  const store = new Store(':memory:');
  t.after(() => store.close());
  const cfg = makeAppTestConfig({
    appsDirectory: appsDir,
    appsDataDirectory: join(dir, 'data'),
    apps: {
      voice_main: {
        app: 'voice-tts',
        enabled: true,
        tokenEnv: 'VOICE_CUSTOM_KEY',
        settings: {
          baseUrl: `http://127.0.0.1:${port}/v1`,
          model: 'cosyvoice-v2',
          voice: 'qiuyue-soft',
          format: 'mp3',
          speed: 1.05,
          requestsPerDay: 5,
          allowLocalBaseUrl: true,
        },
      },
    },
  });
  const host = new AppHost();
  const mgr = new AppManager({
    config: cfg,
    registry,
    host,
    store,
    credential: name => (name === 'VOICE_CUSTOM_KEY' ? secret : undefined),
  });
  await mgr.start();
  t.after(async () => { await mgr.stop(); });
  const thought: ThoughtContext = { generation: store.settings().generation, sources: new Set(), triggers: new Set(), lifeOnly: false };
  const tools = createTools(cfg as any, store, () => thought, undefined, asToolsHost(host));
  const run = (name: string, args: Record<string, unknown>) => tools.current().find(tool => tool.name === name)!.execute('call', args);
  const voiceInst = host.get('voice_main')!;

  // Synthesize an MP3 clip asynchronously.
  const started = jsonOf(await run('voice_main__speak', { text: '晚安呀，早点休息', instructions: 'gentle warm tone' }));
  assert.match(started.voiceId, /^voice:[0-9a-f-]{36}$/);
  assert.equal(started.status, 'synthesizing');
  assert.equal(started.voice, 'qiuyue-soft');
  await voiceInst.idle();

  assert.equal(requests[0]!.path, '/v1/audio/speech');
  assert.equal(requests[0]!.auth, `Bearer ${secret}`);
  assert.deepEqual(requests[0]!.body, {
    model: 'cosyvoice-v2',
    input: '晚安呀，早点休息',
    voice: 'qiuyue-soft',
    response_format: 'mp3',
    speed: 1.05,
    instructions: 'gentle warm tone',
  });

  const readyEvent = store.claim(10)!.events.find(e => e.kind === 'app:voice_main:ready')!;
  assert.equal(readyEvent.payload.origin, 'self');
  assert.equal((readyEvent.payload.data as any).voiceId, started.voiceId);
  assert.equal((readyEvent.payload.data as any).status, 'ready');
  assert.ok(host.observation([readyEvent], thought).some(line => line.includes('view_event_media')));

  // Audio-capable model can listen back via view_event_media; non-audio model is refused before reading bytes.
  tools.perceiveWith({ api: 'google-generative-ai', input: ['text', 'image', 'audio'] } as never);
  const heard = await run('view_event_media', { id: readyEvent.id, index: 0 });
  assert.equal(heard.content[1]?.type, 'media');
  assert.equal((heard.content[1] as any).mimeType, 'audio/mpeg');
  assert.ok(Math.abs((heard.content[1] as any).seconds - 2.6) <= 0.1);
  assert.equal((heard.content[1] as any).data, mp3(100).toString('base64'));

  tools.perceiveWith({ api: 'anthropic-messages', input: ['text', 'image'] } as never);
  await assert.rejects(run('view_event_media', { id: readyEvent.id, index: 0 }), /takes no audio/);

  // Synthesize an Ogg Opus clip (maps format 'ogg' -> response_format 'opus').
  mode = 'ogg';
  await run('voice_main__speak', { text: '明天见', voice: 'qiuyue-bright', format: 'ogg', speed: 1.0 });
  await voiceInst.idle();
  assert.equal(requests[1]!.body.response_format, 'opus');
  const oggEvent = store.claim(10)!.events.find(e => e.kind === 'app:voice_main:ready')!;
  assert.equal((oggEvent.payload.data as any).mimeType, 'audio/ogg');
  assert.equal((oggEvent.payload.data as any).durationSeconds, 3);

  // Library search & filtering works cleanly.
  const allClips = jsonOf(await run('voice_main__library', {}));
  assert.equal(allClips.total, 2);
  const filtered = jsonOf(await run('voice_main__library', { query: '晚安', voice: 'qiuyue-soft' }));
  assert.equal(filtered.total, 1);
  assert.equal(filtered.items[0].voiceId, started.voiceId);
  assert.equal(filtered.items[0].available, true);

  // Redirect is blocked cleanly.
  mode = 'redirect';
  await run('voice_main__speak', { text: 'Redirect test' });
  await voiceInst.idle();
  const redirectEv = store.claim(10)!.events.find(e => e.kind === 'app:voice_main:ready')!;
  assert.match(String((redirectEv.payload.data as any).error), /redirects are disabled/);

  // Auth error scrubs secret value before publishing or storing, and hints the effective tokenEnv.
  mode = 'auth-error';
  await run('voice_main__speak', { text: 'Auth test' });
  await voiceInst.idle();
  const authEv = store.claim(10)!.events.find(e => e.kind === 'app:voice_main:ready')!;
  assert.match(String((authEv.payload.data as any).error), /HTTP 401.*<REDACTED>.*VOICE_CUSTOM_KEY/);
  assert.ok(!JSON.stringify(authEv).includes(secret));
  assert.ok(!JSON.stringify(store.logs(50)).includes(secret));

  // Non-audio HTTP 200 body (e.g. HTML error page) is rejected instead of saving junk.
  mode = 'html';
  await run('voice_main__speak', { text: 'Html test' });
  await voiceInst.idle();
  const htmlEv = store.claim(10)!.events.find(e => e.kind === 'app:voice_main:ready')!;
  assert.match(String((htmlEv.payload.data as any).error), /not a recognized MP3, Ogg, WAV, or FLAC/);

  // Daily budget (5/day) is now exhausted synchronously.
  await assert.rejects(run('voice_main__speak', { text: 'Over budget' }), /daily synthesis budget/);
});

test('restart recovery reports interrupted jobs and recovers clips whose audio file committed before restart via onStart', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-voice-recover-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const appsDir = join(dir, 'apps');
  await installPackagedApp(appsDir, 'voice-tts');

  const cfg = makeAppTestConfig({
    appsDirectory: appsDir,
    appsDataDirectory: join(dir, 'data'),
    apps: { voice_main: { app: 'voice-tts', enabled: true } },
  });
  const store = new Store(':memory:');
  t.after(() => store.close());

  const cutShortId = `voice:${crypto.randomUUID()}`;
  const committedId = `voice:${crypto.randomUUID()}`;
  const committedUuid = committedId.slice('voice:'.length);
  const instanceDataDir = join(cfg.appsDataDirectory, 'voice_main');
  mkdirSync(instanceDataDir, { recursive: true });
  writeFileSync(join(instanceDataDir, `${committedUuid}.mp3`), mp3(100));

  // Seed instance storage with two unfinished jobs as if daemon stopped mid-flight.
  store.setSetting('app:voice_main:underWay', {
    [cutShortId]: { id: cutShortId, text: 'Interrupted clip', voice: 'alloy', model: 'gpt-4o-mini-tts', format: 'mp3', speed: 1, startedAt: 1000 },
    [committedId]: { id: committedId, text: 'Committed clip', voice: 'alloy', model: 'gpt-4o-mini-tts', format: 'mp3', speed: 1, startedAt: 2000 },
  });

  const registry = new AppRegistry({ appsDirectory: appsDir });
  const host = new AppHost();
  const mgr = new AppManager({ config: cfg, registry, host, store });
  await mgr.start();
  t.after(async () => { await mgr.stop(); });
  const thought: ThoughtContext = { generation: store.settings().generation, sources: new Set(), triggers: new Set(), lifeOnly: false };
  const tools = createTools(cfg as any, store, () => thought, undefined, asToolsHost(host));

  // Recovery runs deterministically during onStart() without waiting for a polling timer.
  assert.deepEqual(store.setting('app:voice_main:underWay'), {});

  const lib = jsonOf(await tools.current().find(tool => tool.name === 'voice_main__library')!.execute('lib', {}));
  assert.equal(lib.total, 1);
  assert.equal(lib.items[0].voiceId, committedId);
  assert.equal(lib.items[0].available, true);

  const events = store.claim(10)!.events.filter(e => e.kind === 'app:voice_main:ready');
  assert.equal(events.length, 2, 'exactly one ready event per unfinished job');
  const failedEv = events.find(e => (e.payload.data as any).voiceId === cutShortId)!;
  const okEv = events.find(e => (e.payload.data as any).voiceId === committedId)!;
  assert.match(String((failedEv.payload.data as any).error), /restarted/);
  assert.equal((okEv.payload.data as any).status, 'ready');

  // Recovered clip is playable via view_event_media.
  tools.perceiveWith({ api: 'google-generative-ai', input: ['text', 'image', 'audio'] } as never);
  const played = await tools.current().find(tool => tool.name === 'view_event_media')!.execute('play', { id: okEv.id });
  assert.equal(played.content[1]?.type, 'media');
  assert.equal((played.content[1] as any).data, mp3(100).toString('base64'));

  // Clean startup with empty underWay registers zero onStart hooks and zero background polling timers.
  const intervals: number[] = [];
  const startHooks: number[] = [];
  const noopCtx = (underWay: Record<string, unknown>) => ({
    appId: 'voice-tts',
    instanceId: 'voice_main',
    settings: { baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini-tts', voice: 'alloy', format: 'mp3', speed: 1, apiKeyEnv: 'VOICE_TTS_API_KEY', timeoutMs: 60_000, requestsPerDay: 60, allowLocalBaseUrl: false },
    permissions: { allow: '*', deny: [] },
    directory: dir,
    dataDirectory: dir,
    signal: new AbortController().signal,
    credential: () => undefined,
    tool: () => {},
    catalog: () => {},
    activity: () => {},
    promptNote: () => {},
    observe: () => {},
    images: () => {},
    media: () => {},
    display: () => {},
    recordFormatter: () => {},
    encodeMedia: () => {},
    resolveMedia: () => {},
    onStart: () => { startHooks.push(1); },
    every: (ms: number) => { intervals.push(ms); },
    background: () => {},
    publish: () => {},
    storage: { get: <T>(key: string, fallback?: T) => (key === 'underWay' ? underWay : fallback) as T, set: () => {} },
    log: () => {},
    onDispose: () => {},
  });
  setupVoiceTts(noopCtx({}) as never);
  assert.deepEqual(intervals, [], 'clean startup schedules no polling timer');
  assert.deepEqual(startHooks, [], 'clean startup schedules no recovery hook');
  setupVoiceTts(noopCtx({ [cutShortId]: { id: cutShortId, text: 'x', voice: 'alloy', model: 'm', format: 'mp3', speed: 1, startedAt: 1 } }) as never);
  assert.deepEqual(intervals, [], 'recovery uses onStart instead of a polling timer');
  assert.equal(startHooks.length, 1, 'pending recovery registers one onStart hook');
});

test('voice-tts send resolves voice:<uuid> via ctx.resolveMedia to QQ & Telegram, obeys permissions/chatTarget/stale/endsThought, and preserves ADR-0008 unknown outcomes', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-voice-send-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const appsDir = join(dir, 'apps');
  await installPackagedApp(appsDir, 'voice-tts');

  const store = new Store(':memory:');
  t.after(() => store.close());

  const voiceId = `voice:${crypto.randomUUID()}`;
  const uuid = voiceId.slice('voice:'.length);
  const audioBytes = oggOpus(3);
  const dataDir = join(dir, 'data');
  const instanceDataDir = join(dataDir, 'voice_main');
  mkdirSync(instanceDataDir, { recursive: true });
  const audioFile = join(instanceDataDir, `${uuid}.ogg`);
  writeFileSync(audioFile, audioBytes);
  store.setSetting('app:voice_main:library', [{
    id: voiceId,
    text: '早安，今天天气不错',
    voice: 'qiuyue',
    model: 'cosyvoice-v2',
    format: 'ogg',
    mimeType: 'audio/ogg',
    ext: 'ogg',
    bytes: audioBytes.byteLength,
    durationSeconds: 3,
    speed: 1,
    createdAt: Date.now(),
    uses: [],
  }]);

  const qqSent: { action: string; args: Record<string, unknown> }[] = [];
  let failQqNext = false;
  const snowlumaReg = createSnowlumaRegistration({
    store,
    createClient: makeMockSnowlumaClientFactory(async (_inst, action, params) => {
      qqSent.push({ action, args: params });
      if (action === 'get_group_msg_history') return { messages: [] };
      if (failQqNext) throw new Error('websocket disconnected mid-send');
      return { message_id: -55 };
    }),
  });

  const tgUploads: { url: string; fields: Record<string, unknown>; file?: { name: string; type: string; bytes: Buffer } }[] = [];
  const telegramReg = createTelegramRegistration({
    store,
    fetcher: (async (url: string | URL | Request, init?: RequestInit) => {
      const href = String(url);
      if (href.endsWith('/getMe')) return new Response(JSON.stringify({ ok: true, result: { id: Number(TG_ACCOUNT_ID) } }), { headers: { 'content-type': 'application/json' } });
      if (href.endsWith('/getWebhookInfo')) return new Response(JSON.stringify({ ok: true, result: { url: '' } }), { headers: { 'content-type': 'application/json' } });
      const form = init?.body as FormData;
      assert.ok(form instanceof FormData, 'Telegram sendVoice uses multipart/form-data');
      const fields: Record<string, unknown> = {};
      let file: { name: string; type: string; bytes: Buffer } | undefined;
      for (const [k, v] of form.entries()) {
        if (v instanceof File) {
          file = { name: v.name, type: v.type, bytes: Buffer.from(await v.arrayBuffer()) };
        } else {
          fields[k] = v;
        }
      }
      tgUploads.push({ url: href, fields, file });
      return new Response(JSON.stringify({ ok: true, result: { message_id: 777, chat: { id: -100123, type: 'supergroup' } } }), { headers: { 'content-type': 'application/json' } });
    }) as typeof fetch,
  });

  const cfg = makeAppTestConfig({
    appsDirectory: appsDir,
    appsDataDirectory: dataDir,
    apps: {
      qq_main: {
        app: 'snowluma',
        enabled: true,
        accountId: QQ_ACCOUNT_ID,
        settings: { features: { stickers: false, faces: false, qzoneShare: false } },
      },
      tg_main: {
        app: 'telegram',
        enabled: true,
        accountId: TG_ACCOUNT_ID,
        tokenEnv: 'TG_TOKEN',
        settings: { receive: 'manual' },
      },
      voice_main: {
        app: 'voice-tts',
        enabled: true,
      },
    },
  });

  const registry = new AppRegistry({ appsDirectory: appsDir, builtins: [snowlumaReg, telegramReg] });
  const host = new AppHost();
  const mgr = new AppManager({
    config: cfg,
    registry,
    host,
    store,
    credential: name => (name === 'TG_TOKEN' ? `${TG_ACCOUNT_ID}:test` : name === 'SNOWLUMA_TOKEN' ? 'qq-token' : undefined),
  });
  await mgr.start();
  t.after(async () => { await mgr.stop(); });

  const thought: ThoughtContext = { generation: store.settings().generation, sources: new Set(), triggers: new Set(), lifeOnly: false };
  const tools = createTools(cfg as any, store, () => thought, undefined, asToolsHost(host));
  const sendTool = tools.current().find(tool => tool.name === 'voice_main__send')!;
  assert.ok(sendTool);

  // Verify ctx.resolveMedia works for voice:<uuid> across chat apps.
  assert.equal(host.resolveMedia(voiceId, 'qq_main__send_group_msg'), `base64://${audioBytes.toString('base64')}`);
  assert.deepEqual(host.resolveMedia(voiceId, 'tg_main__sendVoice'), {
    file: audioFile,
    filename: `${uuid}.ogg`,
    contentType: 'audio/ogg',
  });

  // Verify stale, endsThought, and chatTarget hooks across QQ and Telegram.
  assert.equal(host.endsThought('voice_main__send', {}), true);
  assert.equal(host.chatTarget('voice_main__send', { voiceId, group_id: 100 }, true), `qq:${QQ_ACCOUNT_ID}:group:100`);
  assert.equal(host.chatTarget('voice_main__send', { voiceId, user_id: 7 }, true), `qq:${QQ_ACCOUNT_ID}:private:7`);
  assert.equal(host.chatTarget('voice_main__send', { voiceId, chat_id: -100123, message_thread_id: 5 }, true), `telegram:${TG_ACCOUNT_ID}:thread:-100123%2F5`);

  // 1. Send to QQ group chat -> resolved to base64:// via ctx.resolveMedia + snowluma encodeMedia; action ledger stores only voiceId.
  const grpRes = jsonOf(await sendTool.execute('s1', { voiceId, group_id: 100 }));
  assert.equal(grpRes.outcome, 'success');
  assert.equal(qqSent.at(-1)!.action, 'send_group_msg');
  assert.deepEqual(qqSent.at(-1)!.args, {
    group_id: 100,
    message: [{ type: 'record', data: { file: `base64://${audioBytes.toString('base64')}` } }],
  });
  const grpAction = store.actionById(grpRes.actionId)!;
  assert.equal(grpAction.status, 'success');
  assert.equal(grpAction.conversation, `qq:${QQ_ACCOUNT_ID}:group:100`);
  assert.equal(grpAction.args.voiceId, voiceId);
  assert.ok(!JSON.stringify(grpAction.args).includes('base64://'), 'action args never store raw audio bytes');

  // 2. Send to QQ private chat -> send_private_msg.
  const privRes = jsonOf(await sendTool.execute('s2', { voiceId, user_id: 7 }));
  assert.equal(privRes.outcome, 'success');
  assert.equal(qqSent.at(-1)!.action, 'send_private_msg');
  assert.equal(qqSent.at(-1)!.args.user_id, 7);
  assert.equal(store.actionById(privRes.actionId)?.conversation, `qq:${QQ_ACCOUNT_ID}:private:7`);

  // 3. Send to Telegram chat -> sendVoice multipart upload resolved via ctx.resolveMedia + telegram encodeMedia.
  const tgRes = jsonOf(await sendTool.execute('s3', { voiceId, chat_id: -100123, message_thread_id: 5, caption: '早安' }));
  assert.equal(tgRes.outcome, 'success');
  assert.equal(tgUploads.length, 1);
  assert.equal(tgUploads[0]!.fields.chat_id, '-100123');
  assert.equal(tgUploads[0]!.fields.message_thread_id, '5');
  assert.equal(tgUploads[0]!.fields.caption, '早安');
  assert.equal(tgUploads[0]!.fields.duration, '3');
  assert.equal(tgUploads[0]!.fields.voice, 'attach://upload_0');
  assert.equal(tgUploads[0]!.file?.name, `${uuid}.ogg`);
  assert.equal(tgUploads[0]!.file?.type, 'audio/ogg');
  assert.deepEqual(tgUploads[0]!.file?.bytes, audioBytes);
  assert.equal(store.actionById(tgRes.actionId)?.conversation, `telegram:${TG_ACCOUNT_ID}:thread:-100123%2F5`);

  // 4. ADR-0008 unknown outcome preservation: transport error after dispatch records status='unknown' and points to inspect_actions.
  failQqNext = true;
  let unknownActionId = '';
  await assert.rejects(sendTool.execute('s4', { voiceId, group_id: 100 }), err => {
    const body = JSON.parse((err as Error).message);
    assert.equal(body.outcome, 'unknown');
    assert.match(body.instruction, /inspect_actions/);
    unknownActionId = body.actionId;
    return true;
  });
  assert.equal(store.actionById(unknownActionId)?.status, 'unknown');
  failQqNext = false;

  // Library records all uses including unknown outcomes, while useCount counts only confirmed successes.
  const lib = jsonOf(await tools.current().find(tool => tool.name === 'voice_main__library')!.execute('lib', {}));
  assert.equal(lib.items[0].useCount, 3);
  assert.ok(lib.items[0].uses.some((use: any) => use.actionId === unknownActionId && use.status === 'unknown'));

  // 5. Permission checks block denied operations before dispatch (re-instantiating qq_main with send_group_msg denied).
  const deniedCfg = makeAppTestConfig({
    appsDirectory: appsDir,
    appsDataDirectory: dataDir,
    apps: {
      qq_main: {
        app: 'snowluma',
        enabled: true,
        accountId: QQ_ACCOUNT_ID,
        tools: { allow: '*', deny: ['send_group_msg'] },
        settings: { features: { stickers: false, faces: false, qzoneShare: false } },
      },
      voice_main: {
        app: 'voice-tts',
        enabled: true,
      },
    },
  });
  const deniedHost = new AppHost();
  const deniedMgr = new AppManager({
    config: deniedCfg,
    registry,
    host: deniedHost,
    store,
    credential: name => (name === 'SNOWLUMA_TOKEN' ? 'qq-token' : undefined),
  });
  await deniedMgr.start();
  t.after(async () => { await deniedMgr.stop(); });
  const deniedTools = createTools(deniedCfg as any, store, () => thought, undefined, asToolsHost(deniedHost));
  const deniedSend = deniedTools.current().find(tool => tool.name === 'voice_main__send')!;
  await assert.rejects(deniedSend.execute('s5', { voiceId, group_id: 100 }), /has send_group_msg enabled|not enabled/);

  // Missing audio file fails cleanly before recording an action.
  rmSync(audioFile);
  assert.equal(existsSync(audioFile), false);
  await assert.rejects(deniedSend.execute('s6', { voiceId, user_id: 7 }), /does not exist or its audio file is unavailable/);
});
