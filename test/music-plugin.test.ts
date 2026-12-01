import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import https from 'node:https';
import dns from 'node:dns/promises';
import { once } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AppHost } from '../src/app-host.js';
import { AppManager } from '../src/app-manager.js';
import { AppRegistry } from '../src/app-registry.js';
import { createSnowlumaRegistration } from '../src/apps/snowluma/index.js';
import { Store } from '../src/store.js';
import { createTools, forReview } from '../src/tools.js';
import type { ThoughtContext } from '../src/tool-runtime.js';
import {
  asToolsHost,
  installPackagedApp,
  makeAppTestConfig,
  makeMockSnowlumaClientFactory,
} from './packaged-apps.js';

const QQ_ACCOUNT_ID = '1000000001';
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
function fastClock(t: TestContext) { let now = Date.now(); t.mock.method(Date, 'now', () => now += 2000); }

function musicTransport() {
  const state = {
    lrclibExact404: false,
    lrclibEmpty: false,
    instrumental: false,
    lyricsFail: false,
    previewUrl: 'https://audio-ssl.itunes.apple.com/itunes-assets/sample-preview.m4a',
    neteaseAudio: { url: 'https://m7.music.126.net/preview.mp3', time: 269_000, freeTrialInfo: null } as Record<string, unknown>,
  };
  const requests: { url: URL; init?: RequestInit }[] = [];
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    requests.push({ url, init });
    if (url.hostname === 'itunes.apple.com') {
      if (url.searchParams.get('entity') === 'musicArtist') {
        return json({ resultCount: 1, results: [{ artistId: 901, artistName: 'Yorushika', artistLinkUrl: 'https://music.apple.com/cn/artist/yorushika/901', primaryGenreName: 'J-Pop' }] });
      }
      return json({
        resultCount: 1,
        results: [{
          wrapperType: 'track',
          trackId: 1440857781,
          trackName: 'Haru',
          artistName: 'Yorushika',
          collectionName: 'Haru - Single',
          trackViewUrl: 'https://music.apple.com/cn/album/haru/1440857781',
          previewUrl: state.previewUrl,
          artworkUrl100: 'https://is1-ssl.mzstatic.com/image/thumb/cover.jpg',
          trackTimeMillis: 256_000,
          releaseDate: '2024-01-05T08:00:00Z',
          primaryGenreName: 'J-Pop',
        }],
      });
    }
    if (url.hostname === 'lrclib.net') {
      if (state.lyricsFail) return new Response('err', { status: 500 });
      if (url.pathname === '/api/get') {
        if (state.lrclibExact404) return new Response('Not found', { status: 404 });
        if (state.instrumental) return json({ id: 1, instrumental: true, plainLyrics: null, syncedLyrics: null });
        return json({ id: 1, instrumental: false, plainLyrics: 'Spring wind blows\nAcross the hills', syncedLyrics: '[00:01.00] Spring wind blows\n[00:05.00] Across the hills' });
      }
      if (url.pathname === '/api/search') {
        if (state.lrclibEmpty) return json([]);
        return json([{ id: 2, instrumental: false, plainLyrics: null, syncedLyrics: '[00:02.00] Fallback lyrics line' }]);
      }
    }
    if (url.hostname === '127.0.0.1' && url.port === '19000') {
      if (url.pathname === '/cloudsearch') {
        return json({ result: { songs: [{ id: 186016, name: 'Qing Tian', ar: [{ name: 'Jay Chou' }], al: { name: 'Ye Hui Mei', picUrl: 'https://p1.music.126.net/cover.jpg' }, dt: 269_000 }] } });
      }
      if (url.pathname === '/song/detail') {
        const id = Number(url.searchParams.get('ids'));
        return json({ songs: [{ id, name: `Track ${id}`, ar: [{ name: 'Artist' }], al: { name: 'Album' }, dt: 360_000 }] });
      }
      if (url.pathname === '/song/url') {
        const id = Number(url.searchParams.get('id'));
        return json({ data: [{ id, ...state.neteaseAudio }] });
      }
      if (url.pathname === '/lyric') {
        return json({ lrc: { lyric: '[00:01.00] Story of the little yellow flower' } });
      }
    }
    throw new Error(`Unexpected request ${url.href}`);
  }) as typeof fetch;
  return { state, requests, fetcher };
}

async function setupMusicHarness(
  t: TestContext,
  fetcher: typeof fetch,
  settings: Record<string, unknown> = {},
  qqExecute?: (action: string, args: Record<string, unknown>) => Promise<unknown>,
  credential?: string,
) {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-music-'));
  t.mock.method(globalThis, 'fetch', fetcher);
  const appsDir = join(dir, 'apps');
  const dataDir = join(dir, 'data');
  await installPackagedApp(appsDir, 'music');

  const store = new Store(':memory:');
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
      music_main: {
        app: 'music',
        enabled: true,
        settings,
      },
    },
  });

  const snowlumaReg = createSnowlumaRegistration({
    store,
    createClient: makeMockSnowlumaClientFactory(async (_inst, action, params) => {
      if (qqExecute) return qqExecute(action, params);
      if (action === 'get_group_msg_history') return { messages: [] };
      return { message_id: -42 };
    }),
  });

  const registry = new AppRegistry({ appsDirectory: appsDir, builtins: [snowlumaReg] });
  const host = new AppHost();
  const manager = new AppManager({
    config: cfg,
    registry,
    host,
    store,
    credential: name => (name === 'MUSIC_API_TOKEN' ? credential : name === 'SNOWLUMA_TOKEN' ? 'qq-token' : undefined),
  });
  await manager.start();

  const thought: ThoughtContext = { generation: store.settings().generation, sources: new Set(), triggers: new Set(), lifeOnly: false };
  const tools = createTools(cfg as any, store, () => thought, undefined, asToolsHost(host));
  const reviewTools = forReview(tools);

  t.after(async () => {
    await manager.stop();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const tool = (name: string) => tools.current().find(item => item.name === name);
  const run = async (name: string, args: Record<string, unknown> = {}) => {
    const target = tool(name);
    assert.ok(target, `tool ${name} not found`);
    const res = await target.execute('test', args);
    return JSON.parse((res.content[0] as { text: string }).text);
  };
  return { cfg, dir, store, thought, registry, host, manager, tools, reviewTools, tool, run };
}

test('music app searches iTunes, reads LRCLIB lyrics, tracks local favorites, and restricts review to history', async t => {
  fastClock(t);
  const transport = musicTransport();
  const h = await setupMusicHarness(t, transport.fetcher);

  const entry = h.registry.get('music');
  assert.ok(entry);
  assert.equal(entry.manifest.apiVersion, 3);
  assert.equal(entry.manifest.category, 'social');
  assert.equal(entry.manifest.defaultEnabled, false);
  assert.deepEqual(h.registry.catalog('music')?.actions.map(a => a.name), ['search', 'read', 'history', 'keep', 'share']);
  assert.ok(h.registry.credentialReferences().some(ref => ref.appId === 'music' && ref.name === 'MUSIC_API_TOKEN'));
  assert.deepEqual(
    h.reviewTools.current().filter(item => item.name.startsWith('music_main__')).map(item => item.name),
    ['music_main__history'],
  );

  const searched = await h.run('music_main__search', { query: 'Haru Yorushika' });
  assert.equal(searched.result.source, 'itunes');
  assert.equal(searched.result.tracks[0].id, 'itunes:1440857781');
  assert.equal(searched.result.tracks[0].durationSeconds, 256);
  assert.equal(h.store.event(searched.sourceId)?.kind, 'app:music_main:discovery');

  const artists = await h.run('music_main__search', { query: 'Yorushika', entity: 'artist' });
  assert.equal(artists.result.artists[0].name, 'Yorushika');

  const read = await h.run('music_main__read', { id: 'itunes:1440857781' });
  assert.equal(read.result.lyrics.status, 'available');
  assert.match(read.result.lyrics.plain, /Spring wind blows/);
  assert.equal(read.result.preview.available, true);
  assert.equal(read.result.preview.isFullTrack, false);
  assert.equal(read.result.preview.seconds, 30);
  assert.match(read.result.perception, /30-second preview/);
  assert.equal(h.store.event(read.sourceId)?.kind, 'app:music_main:reading');
  assert.ok(h.thought.sources.has(read.sourceId));

  // Fallback to LRCLIB /api/search when /api/get returns 404.
  transport.state.lrclibExact404 = true;
  const fallback = await h.run('music_main__read', { title: 'Haru', artist: 'Yorushika' });
  assert.equal(fallback.result.lyrics.status, 'available');
  assert.equal(fallback.result.lyrics.plain, 'Fallback lyrics line');

  // Instrumental and missing lyrics stay honest.
  transport.state.lrclibExact404 = false;
  transport.state.instrumental = true;
  assert.equal((await h.run('music_main__read', { id: 'itunes:1440857781' })).result.lyrics.status, 'instrumental');
  transport.state.instrumental = false;
  transport.state.lyricsFail = true;
  const warnRead = await h.run('music_main__read', { id: 'itunes:1440857781' });
  assert.equal(warnRead.result.lyrics.status, 'unavailable');
  assert.ok(warnRead.result.warnings.length > 0);

  // Local favorites cache with personal note.
  const kept = await h.run('music_main__keep', { id: 'itunes:1440857781', saved: true, note: 'Practice this melody' });
  assert.equal(kept.saved, true);
  assert.match(kept.scope, /Local music favorites cache/);
  const favs = await h.run('music_main__history', { favoritesOnly: true });
  assert.equal(favs.items.length, 1);
  assert.equal(favs.items[0].note, 'Practice this melody');
  assert.equal(favs.items[0].sourceId, warnRead.sourceId);
  await assert.rejects(h.run('music_main__keep', { id: 'itunes:999999', saved: true }), /Search or read/);
});

test('music app exposes 30s audio preview via ctx.media for view_event_media and blocks untrusted audio hosts', async t => {
  fastClock(t);
  const previewBytes = Buffer.from('fake-m4a-audio-preview');
  const coverBytes = Buffer.from('fake-jpeg-cover');
  const mediaRequests: string[] = [];
  const server = http.createServer((request, response) => {
    mediaRequests.push(request.url ?? '/');
    if (request.url?.endsWith('.m4a')) {
      response.writeHead(200, { 'Content-Type': 'audio/mp4' });
      response.end(previewBytes);
      return;
    }
    response.writeHead(200, { 'Content-Type': 'image/jpeg' });
    response.end(coverBytes);
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const address = server.address(); assert.ok(address && typeof address === 'object');
  const originalHttpRequest = http.request;
  t.mock.method(dns, 'lookup', async () => [{ address: '8.8.8.8', family: 4 }]);
  t.mock.method(https, 'request', (url: URL, options: http.RequestOptions, callback: (response: http.IncomingMessage) => void) => originalHttpRequest(new URL(`http://media.example:${address.port}${url.pathname}`), {
    ...options, autoSelectFamily: false, lookup: (_hostname, _options, done) => done(null, '127.0.0.1', 4),
  } as http.RequestOptions, callback));
  syncBuiltinESMExports();
  t.after(async () => {
    t.mock.restoreAll(); syncBuiltinESMExports();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });

  const transport = musicTransport();
  const h = await setupMusicHarness(t, transport.fetcher);

  const read = await h.run('music_main__read', { id: 'itunes:1440857781' });
  const event = h.store.event(read.sourceId)!;
  const mediaList = h.host.media(event);
  assert.equal(mediaList.length, 1);
  assert.equal(mediaList[0]!.kind, 'audio');
  assert.equal(mediaList[0]!.seconds, 30);

  // Non-audio model refuses cleanly without fetching the audio preview.
  h.tools.perceiveWith({ api: 'google-generative-ai', input: ['text', 'image'] } as never);
  await assert.rejects(h.tool('view_event_media')!.execute('m1', { id: read.sourceId, index: 0 }), /takes no audio/);
  assert.equal(mediaRequests.length, 0);

  // Audio-capable model listens to the 30-second preview through view_event_media (ADR-0029).
  h.tools.perceiveWith({ api: 'google-generative-ai', input: ['text', 'image', 'audio'] } as never);
  const heard = await h.tool('view_event_media')!.execute('m2', { id: read.sourceId, index: 0 });
  assert.match((heard.content[0] as { text: string }).text, /Audio 0 from event/);
  assert.deepEqual(heard.content[1], { type: 'media', mimeType: 'audio/mp4', data: previewBytes.toString('base64'), seconds: 30 });
  assert.equal(mediaRequests.length, 1);

  // Cover art in the same recorded reading works with view_event_image.
  const viewed = await h.tool('view_event_image')!.execute('img1', { id: read.sourceId, url: read.result.cover });
  assert.deepEqual(viewed.content[1], { type: 'image', data: coverBytes.toString('base64'), mimeType: 'image/jpeg' });

  // Untrusted audio host is never exposed as playable media.
  const tampered = h.store.receive({
    key: 'tampered-music',
    kind: 'app:music_main:reading',
    at: Date.now(),
    text: '{}',
    payload: { result: { preview: { available: true, url: 'https://evil.example/a.mp3', mimeType: 'audio/mpeg', seconds: 30 } } },
  }, true)!;
  assert.deepEqual(h.host.media(tampered), []);
});

test('music app supports optional custom NetEase API and QQ link sharing via call.apps.perform with ADR-0008 safety', async t => {
  fastClock(t);
  const transport = musicTransport();
  const qqCalls: { action: string; args: Record<string, unknown> }[] = [];
  let loseSend = false;
  const h = await setupMusicHarness(
    t,
    transport.fetcher,
    { customApiBaseUrl: 'http://127.0.0.1:19000' },
    async (action, args) => {
      qqCalls.push({ action, args });
      if (action === 'send_group_msg' || action === 'send_private_msg') {
        if (loseSend) throw new Error('receipt lost');
        return { message_id: -501 };
      }
      return {};
    },
    'music-secret',
  );

  const searched = await h.run('music_main__search', { query: 'Qing Tian', source: 'netease' });
  assert.equal(searched.result.tracks[0].id, 'netease:186016');
  const neteaseReq = transport.requests.find(r => r.url.port === '19000')!;
  assert.equal(new Headers(neteaseReq.init?.headers).get('authorization'), 'Bearer music-secret');

  const read = await h.run('music_main__read', { id: 'netease:186016' });
  assert.equal(read.result.lyrics.provider, 'netease');
  assert.match(read.result.lyrics.plain, /little yellow flower/);
  assert.equal(read.result.preview.available, true);
  assert.equal(read.result.preview.mimeType, 'audio/mpeg');
  assert.equal(read.result.preview.seconds, 269);
  assert.equal(read.result.preview.isFullTrack, true);
  const fullMedia = h.host.media(h.store.event(read.sourceId)!)[0]!;
  assert.equal(fullMedia.seconds, 269, 'full-length NetEase audio must not be clamped to 30s or 60s');
  assert.equal((await fullMedia.locate!()).seconds, 269);

  // Full NetEase track longer than limits.maxMediaSeconds is refused by view_event_media instead of bypassing limits.
  transport.state.neteaseAudio = { url: 'https://m7.music.126.net/long.mp3', time: 360_000, freeTrialInfo: null };
  const longRead = await h.run('music_main__read', { id: 'netease:186017' });
  assert.equal(longRead.result.preview.seconds, 360);
  assert.equal(longRead.result.preview.isFullTrack, true);
  h.tools.perceiveWith({ api: 'google-generative-ai', input: ['text', 'image', 'audio'] } as never);
  await assert.rejects(h.tool('view_event_media')!.execute('long-audio', { id: longRead.sourceId, index: 0 }), /at most \d+s can be perceived/);

  // NetEase VIP trial snippet reports exact freeTrialInfo duration and isFullTrack: false.
  transport.state.neteaseAudio = { url: 'https://m7.music.126.net/trial.mp3', freeTrialInfo: { start: 30, end: 60 } };
  const trialRead = await h.run('music_main__read', { id: 'netease:186018' });
  assert.equal(trialRead.result.preview.seconds, 30);
  assert.equal(trialRead.result.preview.isFullTrack, false);
  assert.match(trialRead.result.perception, /30-second preview snippet/);

  // When NetEase gives neither time nor freeTrialInfo, omit seconds from locate() so host measures real bytes.
  transport.state.neteaseAudio = { url: 'https://m7.music.126.net/unknown.mp3' };
  const unknownDurRead = await h.run('music_main__read', { id: 'netease:186019' });
  assert.equal(unknownDurRead.result.preview.seconds, undefined);
  assert.equal(unknownDurRead.result.preview.isFullTrack, false);
  const unknownMedia = h.host.media(h.store.event(unknownDurRead.sourceId)!)[0]!;
  assert.equal(unknownMedia.seconds, undefined);
  assert.equal((await unknownMedia.locate!()).seconds, undefined);

  // Share to QQ group.
  const shared = await h.run('music_main__share', { id: 'netease:186016', group_id: 100 });
  assert.equal(shared.outcome, 'success');
  assert.equal(shared.url, 'https://music.163.com/#/song?id=186016');
  assert.equal(qqCalls.at(-1)?.action, 'send_group_msg');
  assert.equal(h.store.actions().find(a => a.id === shared.actionId)?.kind, 'app:music_main:share');

  // Lost send receipt leaves unknown outcome and is never blindly repeated.
  loseSend = true;
  await assert.rejects(h.run('music_main__share', { id: 'netease:186016', group_id: 200 }), /"outcome":"unknown"/);
  const sendsBefore = qqCalls.length;
  await assert.rejects(h.run('music_main__share', { id: 'netease:186016', group_id: 200 }), /"reused":true/);
  assert.equal(qqCalls.length, sendsBefore);
});
