import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import https from 'node:https';
import dns from 'node:dns/promises';
import { syncBuiltinESMExports } from 'node:module';
import { once } from 'node:events';
import { fauxAssistantMessage as answer, fauxToolCall as call } from '@earendil-works/pi-ai';
import { bilibiliReference } from '../packages/bilibili/index.js';
import { xiaohongshuReference, xiaohongshuShareLink } from '../packages/xiaohongshu/index.js';
import { PlatformNetwork, ReadingHistory, networkDefaults } from '../packages/online-reading/index.js';
import { createPlugins } from './helpers.js';
import { createPlugins as createAllPlugins } from '../src/plugins/index.js';
import { createTools as createAllTools } from '../src/tools.js';
import { ToolRuntime, type ThoughtContext } from '../src/tool-runtime.js';
import { PluginHost } from '../src/plugins.js';
import { Store } from '../src/store.js';
import { loadUserPlugin } from '../src/plugin-loader.js';
import { installPackagedPlugin } from './packaged-plugins.js';
import type { PluginContext } from '../src/plugin-sdk.js';
import { config, event, fixture } from './helpers.js';

const video = 'BV1xx411c7mD', note = '64f1a2b3c4d5e6f7a8b9c0d1';
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
function fastClock(t: TestContext) { let now = Date.now(); t.mock.method(Date, 'now', () => now += 2000); return (ms: number) => { now += ms; }; }
function biliTransport(options: { noSubtitles?: boolean; subtitleFailure?: boolean; commentFailure?: boolean; externalSubtitle?: boolean } = {}) {
  const state = { loggedIn: true, favorite: false, loseFavoriteResponse: false, failFavoriteConfirmation: false, defaultFolder: true,
    liked: false, loseLikeResponse: false, failLikeConfirmation: false, invalidLikeState: false, likeCode: 0,
    videoUrl: 'https://upos-sz-mirrorcos.bilivideo.com/upgcxcode/clouds.mp4?deadline=1' };
  const requests: { url: URL; init?: RequestInit }[] = [];
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input)); requests.push({ url, init });
    if (url.hostname === 'b23.tv') return new Response(null, { status: 302, headers: { location: `https://www.bilibili.com/video/${video}?p=2` } });
    if (url.hostname === 'i0.hdslb.com') return json({ body: Array.from({ length: 85 }, (_, i) => ({ from: i * 2, to: i * 2 + 2, content: `Cloud drawing step ${i}` })) });
    switch (url.pathname) {
      case '/x/frontend/finger/spi': return json({ code: 0, data: { b_3: 'guest-buvid' } });
      case '/x/web-interface/nav': return json({ code: state.loggedIn ? 0 : -101, data: { isLogin: state.loggedIn, mid: 900, wbi_img: { img_url: 'https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png', sub_url: 'https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png' } } });
      case '/x/v3/fav/folder/created/list-all': return json({ code: 0, data: { list: [{ id: 123, mid: 900, title: state.defaultFolder ? '默认收藏夹' : '云朵', fav_state: state.favorite ? 1 : 0 }, { id: 456, mid: 900, title: 'Other collection', fav_state: 1 }] } });
      case '/x/v3/fav/resource/deal': {
        const form = new URLSearchParams(String(init?.body));
        if (!state.failFavoriteConfirmation) state.favorite = Boolean(form.get('add_media_ids'));
        if (state.loseFavoriteResponse) throw new Error('Disconnected after changing remote state');
        return json({ code: 0, data: { prompt: false } });
      }
      case '/x/web-interface/archive/relation': return json({ code: 0, data: { like: state.invalidLikeState ? 0 : state.liked } });
      case '/x/web-interface/archive/like': {
        if (state.likeCode !== 0) return json({ code: state.likeCode });
        if (!state.failLikeConfirmation) state.liked = new URLSearchParams(String(init?.body)).get('like') === '1';
        if (state.loseLikeResponse) throw new Error('Disconnected after changing remote state');
        return json({ code: 0 });
      }
      case '/x/web-interface/popular': return json({ code: 0, data: { list: [{ bvid: video, title: 'Clouds', owner: { name: 'Painter' }, tname: '绘画', duration: 435 }], no_more: true } });
      case '/x/web-interface/wbi/search/type': return json({ code: 0, data: { result: [{ type: 'video', bvid: video, title: '<em>Clouds</em>', author: 'Painter', typename: '绘画', duration: '07:15' }, { type: 'ketang', bvid: '', title: 'Paid course' }], numPages: 2 } });
      case '/x/web-interface/wbi/view': return json({ code: 0, data: { bvid: video, aid: 42, title: 'Clouds', desc: 'Draw clouds', owner: { name: 'Painter' }, pic: 'https://i0.hdslb.com/cover.jpg', pages: [1, 2].map(page => ({ page, cid: 100 + page, part: `Part ${page}`, duration: 200 })) } });
      case '/x/player/wbi/v2': return options.subtitleFailure ? json({ code: -101 }) : json({ code: 0, data: { subtitle: { subtitles: options.noSubtitles ? [] : [{ lan: 'zh-CN', lan_doc: '中文', subtitle_url: options.externalSubtitle ? 'https://evil.example/steal' : '//i0.hdslb.com/subtitle.json' }] } } });
      case '/x/player/wbi/playurl': return json({ code: 0, data: { quality: 16, format: 'mp4', durl: [{ url: state.videoUrl, size: 9_000_000, length: 200_000 }] } });
      case '/x/v2/reply/wbi/main': return options.commentFailure ? json({ code: -352 }) : json({ code: 0, data: { replies: [{ rpid: 12, member: { uname: 'A viewer' }, content: { message: 'Useful!' } }] } });
      case '/x/polymer/web-dynamic/v1/feed/all': {
        if (!state.loggedIn) return json({ code: -101, message: '账号未登录' });
        const offset = url.searchParams.get('offset');
        if (offset === '999001') {
          return json({ code: 0, data: { has_more: false, offset: '', items: [{
            id_str: '999002',
            type: 'DYNAMIC_TYPE_AV',
            modules: {
              module_author: { mid: 88, name: 'Sketcher', pub_ts: 1730000100, pub_time: '昨天' },
              module_dynamic: {
                desc: { text: 'Second page dynamic' },
                major: { type: 'MAJOR_TYPE_ARCHIVE', archive: { aid: '43', bvid: 'BV1yy411c7mE', title: 'Sunset study', desc: 'Warm clouds', cover: '//i0.hdslb.com/sunset.jpg', duration_text: '05:10' } },
              },
            },
          }] } });
        }
        return json({ code: 0, data: { has_more: true, offset: '999001', items: [
          { id_str: '999000', type: 'DYNAMIC_TYPE_WORD', modules: { module_author: { name: 'Text only' }, module_dynamic: { desc: { text: 'No video here' } } } },
          {
            id_str: '999001',
            type: 'DYNAMIC_TYPE_AV',
            modules: {
              module_author: { mid: 77, name: 'Painter', pub_ts: 1730000200, pub_time: '2小时前' },
              module_dynamic: {
                desc: { text: 'Uploaded new cloud video' },
                major: { type: 'MAJOR_TYPE_ARCHIVE', archive: { aid: '42', bvid: video, title: 'Clouds', desc: 'Draw clouds', cover: '//i0.hdslb.com/cover.jpg', duration_text: '07:15' } },
              },
            },
          },
        ] } });
      }
      default: throw new Error(`Unexpected request ${url.pathname}`);
    }
  }) as typeof fetch;
  return { requests, fetcher, state };
}
const storage = (store: Store, id: string): PluginContext['storage'] => ({
  get: (key, fallback) => store.setting(`plugin:${id}:${key}`, fallback),
  set: (key, value) => store.setSetting(`plugin:${id}:${key}`, value),
});
async function loadedPlugin(t: TestContext, platform: string, cfg: ReturnType<typeof config>, store: Store, fetcher: typeof fetch, credential?: string) {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-online-plugin-'));
  t.mock.method(globalThis, 'fetch', fetcher);
  cfg.extensions.directory = join(dir, 'plugins'); cfg.extensions.dataDirectory = join(dir, 'data'); cfg.plugins[platform] = true;
  await installPackagedPlugin(cfg.extensions.directory, platform);
  const loaded = await loadUserPlugin(platform, cfg, store, () => credential ?? (platform === 'bilibili' ? 'SESSDATA=private-session; bili_jct=private-csrf; unrelated=secret' : 'private-token'), AbortSignal.timeout(5000));
  await loaded.plugin.start?.();
  t.after(async () => { await loaded.plugin.stop?.(); rmSync(dir, { recursive: true, force: true }); });
  return loaded.plugin;
}
async function imageTransport(t: TestContext) {
  const requests: { path: string; authorization?: string; cookie?: string }[] = [];
  const server = http.createServer((request, response) => {
    requests.push({ path: request.url!, authorization: request.headers.authorization, cookie: request.headers.cookie });
    response.writeHead(request.url!.includes('failed') ? 404 : 200, { 'Content-Type': 'image/png' });
    response.end(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jL1sAAAAASUVORK5CYII=', 'base64'));
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const address = server.address(); assert.ok(address && typeof address === 'object');
  const originalRequest = http.request;
  t.mock.method(dns, 'lookup', async () => [{ address: '8.8.8.8', family: 4 }]);
  t.mock.method(https, 'request', (url: URL, options: http.RequestOptions, callback: (response: http.IncomingMessage) => void) => originalRequest(new URL(`http://image.example:${address.port}${url.pathname}`), {
    ...options, autoSelectFamily: false, lookup: (_hostname, _options, done) => done(null, '127.0.0.1', 4),
  } as http.RequestOptions, callback));
  syncBuiltinESMExports();
  t.after(async () => { t.mock.restoreAll(); syncBuiltinESMExports(); await new Promise<void>(resolve => server.close(() => resolve())); });
  return requests;
}
async function harness(t: TestContext, platform: 'bilibili' | 'xiaohongshu', fetcher: typeof fetch, existing?: Store, settings = {}, credential?: string) {
  const imageRequests = platform === 'xiaohongshu' ? await imageTransport(t) : [];
  const store = existing ?? new Store(':memory:'), cfg = config();
  cfg.extensions.settings[platform] = settings;
  const thought: ThoughtContext = { generation: store.settings().generation, sources: new Set(), triggers: new Set(), lifeOnly: false };
  const host = new PluginHost([await loadedPlugin(t, platform, cfg, store, fetcher, credential)]);
  const tools = host.bind(new ToolRuntime(cfg, store, () => thought))([]);
  const raw = (name: string, args: Record<string, unknown> = {}, signal?: AbortSignal) => tools.find(tool => tool.name === name)!.execute('test', args, signal);
  const run = async (name: string, args: Record<string, unknown> = {}, signal?: AbortSignal) => {
    const result = await raw(name, args, signal);
    return JSON.parse((result.content[0] as { text: string }).text);
  };
  return { cfg, thought, host, store, run, raw, imageRequests };
}

test('Bilibili discovery, real sources, saved intent and subtitle cursors survive restart and finish across parts', async t => {
  fastClock(t); const transport = biliTransport(); const dir = mkdtempSync(join(tmpdir(), 'qiuyue-reading-'));
  let h = await harness(t, 'bilibili', transport.fetcher, new Store(join(dir, 'life.sqlite')));
  try {
    const found = await h.run('bili_browse', { query: 'clouds' });
    assert.equal(found.result.items[0].title, 'Clouds'); assert.equal(found.result.nextPage, 2);
    assert.equal(found.result.items[0].category, '绘画'); assert.equal(found.result.items[0].durationSeconds, 435);
    const popular = await h.run('bili_browse');
    assert.equal(popular.result.items[0].category, '绘画'); assert.equal(popular.result.items[0].durationSeconds, 435);
    assert.equal((await h.run('bili_history')).items[0].readAt, undefined, 'a search preview is not a completed read');
    const read = await h.run('bili_read', { input: video });
    assert.equal(read.result.subtitles.lines.length, 80); assert.deepEqual(read.result.nextCursor, { part: 1, subtitleOffset: 80 });
    assert.equal(h.store.event(read.sourceId)?.kind, 'plugin:bilibili:reading'); assert.ok(h.thought.sources.has(read.sourceId));
    assert.match(read.result.perception, /has not been watched: view_event_media/); assert.equal(read.result.cid, 101);
    await h.run('bili_keep', { id: video, saved: true, note: 'Try the cloud shading tomorrow' });
    h.store.close(); h = await harness(t, 'bilibili', transport.fetcher, new Store(join(dir, 'life.sqlite')));
    assert.equal((await h.run('bili_history', { savedOnly: true })).items[0].note, 'Try the cloud shading tomorrow');
    const continued = await h.run('bili_read', { input: `https://www.bilibili.com/video/${video}` });
    assert.equal(continued.result.subtitles.lines.length, 5); assert.equal(continued.result.subtitles.lines[0].from, 160);
    assert.deepEqual(continued.result.nextCursor, { part: 2, subtitleOffset: 0 });
    await h.run('bili_read', { input: video });
    const end = await h.run('bili_read', { input: video });
    assert.equal(end.result.partReadingComplete, true); assert.deepEqual(end.result.nextCursor, { part: 2, subtitleOffset: 85 });
    const restart = await h.run('bili_read', { input: video, restart: true });
    assert.equal(restart.result.part, 1); assert.equal(restart.result.subtitles.lines[0].from, 0);
    assert.equal(h.store.actions().length, 1); assert.equal(h.store.actions()[0]?.kind, 'plugin:bilibili:favorite');
    const player = transport.requests.find(r => r.url.pathname === '/x/player/wbi/v2')!;
    assert.ok(player.url.searchParams.has('w_rid')); assert.match(new Headers(player.init?.headers).get('cookie')!, /private-session/);
    assert.ok(!new Headers(player.init?.headers).get('cookie')!.includes('unrelated'));
    assert.equal(new Headers(transport.requests.find(r => r.url.hostname === 'i0.hdslb.com')!.init?.headers).get('cookie'), null);
  } finally { h.store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('missing or failed subtitles never become watched video or completed reading, and failures keep prior progress', async t => {
  fastClock(t); const options = { subtitleFailure: false, commentFailure: false }; const transport = biliTransport(options);
  const h = await harness(t, 'bilibili', transport.fetcher);
  try {
    await h.run('bili_read', { input: video }); options.subtitleFailure = true;
    const read = await h.run('bili_read', { input: video });
    assert.equal(read.result.subtitles.status, 'unavailable'); assert.equal(read.result.partReadingComplete, false);
    assert.deepEqual(read.result.nextCursor, { part: 1, subtitleOffset: 80 }); assert.match(read.result.warnings[0], /login required/);
    options.subtitleFailure = false; options.commentFailure = true;
    const partial = await h.run('bili_read', { input: video });
    assert.equal(partial.result.comments, null); assert.equal(partial.result.subtitles.lines.length, 5);
    const before = transport.requests.length;
    await assert.rejects(h.run('bili_browse'), /cooling down/); assert.equal(transport.requests.length, before);
  } finally { h.store.close(); }
  const absent = await harness(t, 'bilibili', biliTransport({ noSubtitles: true }).fetcher);
  try { const read = await absent.run('bili_read', { input: video }); assert.equal(read.result.subtitles.status, 'not_available'); assert.equal(read.result.partReadingComplete, false); }
  finally { absent.store.close(); }
});

test('video URLs are constrained, short links lose credentials, and untrusted subtitle hosts are not requested', async t => {
  fastClock(t); const transport = biliTransport({ externalSubtitle: true }); const h = await harness(t, 'bilibili', transport.fetcher);
  try {
    for (const input of [`https://evil.example/${video}`, `https://bilibili.com.evil.example/video/${video}`, `https://user:pass@www.bilibili.com/video/${video}`, `https://www.bilibili.com/video/${video}?p=-1`]) assert.throws(() => bilibiliReference(input));
    const read = await h.run('bili_read', { input: 'https://b23.tv/abc123' });
    assert.equal(read.result.part, 2); assert.match(read.result.warnings[0], /Unexpected subtitle host/);
    assert.ok(!transport.requests.some(r => r.url.hostname === 'evil.example'));
    assert.equal(new Headers(transport.requests[0]!.init?.headers).get('cookie'), null);
  } finally { h.store.close(); }
});

// As the service gave them in November 2026: keyed by codec under names it changes, the fragmented files silent.
const xhsVideo = { capa: { duration: 77 }, media: { video: { duration: 77 }, stream: {
  EF4: [{ format: 'mp4', videoCodec: 'EF4', audioCodec: 'aac', size: 21_833_628, duration: 77_368, masterUrl: 'https://sns-video-qc.xhscdn.com/stream/h264.mp4?sign=a&t=1', backupUrls: ['https://sns-bak-v6.xhscdn.com/stream/h264.mp4'] }],
  EF5: [
    { format: 'fmp4', videoCodec: 'EF5', audioCodec: '', size: 5_000_000, duration: 77_366, masterUrl: 'https://sns-video-qc.xhscdn.com/stream/silent.mp4?sign=b&t=1', backupUrls: [] },
    { format: 'mp4', videoCodec: 'EF5', audioCodec: 'aac', size: 8_822_936, duration: 77_368, masterUrl: 'https://sns-video-qc.xhscdn.com/stream/hevc.mp4?sign=c&t=1', backupUrls: ['https://sns-bak-v6.xhscdn.com/stream/hevc.mp4'] },
  ],
} }, subtitles: { 'en-US': [{ url: 'https://sns-subtitle-s1.xhscdn.com/en.srt' }], 'zh-CN': [{ url: 'https://sns-subtitle-s1.xhscdn.com/zh.srt?sign=d' }] } };
function xhsTransport() {
  const state = { loggedIn: true, failedDetail: false, differentNote: false, favorite: false, loseFavoriteResponse: false, images: ['https://sns-webpic-qc.xhscdn.com/cloud.jpg'],
    liked: false, loseLikeResponse: false, failLikeConfirmation: false, invalidLikeState: false, wrongLikeReceipt: false,
    video: false, subtitleFailure: false,
    shortLinkMode: 'ok' as 'ok' | 'multihop' | 'evil' | 'private' | 'loop' | 'too-many' | 'non-note' | 'no-location' };
  const requests: { url: URL; init?: RequestInit }[] = [];
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input)); requests.push({ url, init });
    if (url.hostname === 'xhslink.com' || (url.hostname === 'www.xiaohongshu.com' && url.pathname.startsWith('/redirect'))) {
      if (state.shortLinkMode === 'evil') return new Response(null, { status: 302, headers: { location: 'https://evil.example/steal' } });
      if (state.shortLinkMode === 'private') return new Response(null, { status: 302, headers: { location: 'http://127.0.0.1:18060/api/v1/login/status' } });
      if (state.shortLinkMode === 'loop') return new Response(null, { status: 302, headers: { location: url.href } });
      if (state.shortLinkMode === 'too-many') return new Response(null, { status: 302, headers: { location: `https://xhslink.com/hop/${requests.length}` } });
      if (state.shortLinkMode === 'non-note') return new Response(null, { status: 302, headers: { location: 'https://www.xiaohongshu.com/user/profile/12345' } });
      if (state.shortLinkMode === 'no-location') return new Response('<html>not a redirect</html>', { status: 200, headers: { 'Content-Type': 'text/html' } });
      if (state.shortLinkMode === 'multihop' && url.pathname === '/a/abc') {
        return new Response(null, { status: 302, headers: { location: 'https://xhslink.com/o/step2' } });
      }
      return new Response(null, { status: 302, headers: { location: `https://www.xiaohongshu.com/discovery/item/${note}?xsec_token=short-link-token&xsec_source=app_share` } });
    }
    if (url.hostname === 'www.xiaohongshu.com' && url.pathname.startsWith('/user/')) {
      return new Response('<html>profile</html>', { status: 200, headers: { 'Content-Type': 'text/html' } });
    }
    if (url.hostname === 'sns-subtitle-s1.xhscdn.com') return state.subtitleFailure ? new Response('', { status: 500 }) : new Response('1\r\n00:00:01,000 --> 00:00:03,000\r\n大家好\r\n\r\n2\r\n00:00:03,500 --> 00:00:05,000\r\n<i>今天画云</i>\r\n');
    switch (url.pathname) {
      case '/api/v1/login/status': return json({ success: true, data: { is_logged_in: state.loggedIn } });
      case '/api/v1/feeds/list': case '/api/v1/feeds/search': return json({ success: true, data: { feeds: [
        { modelType: 'hot_query', id: 'non-note' },
        { id: note, xsecToken: 'note-access-token', modelType: 'note', noteCard: { displayTitle: 'Cloud painting', type: 'normal', user: { nickname: 'Artist' }, cover: { urlDefault: 'https://sns-webpic-qc.xhscdn.com/cover.jpg' } } },
      ] } });
      case '/api/v1/feeds/favorite': {
        state.favorite = !JSON.parse(String(init?.body)).unfavorite;
        if (state.loseFavoriteResponse) throw new Error('Lost response after remote state changed');
        return json({ success: true, data: { feed_id: note, success: true, message: 'ok' } });
      }
      case '/api/v1/feeds/like': {
        if (!state.failLikeConfirmation) state.liked = !JSON.parse(String(init?.body)).unlike;
        if (state.loseLikeResponse) throw new Error('Lost response after remote state changed');
        return json({ success: true, data: { feed_id: state.wrongLikeReceipt ? 'another-note' : note, success: true, message: 'ok' } });
      }
      case '/api/v1/feeds/detail': return state.failedDetail ? json({ error: 'private-token private details' }) : json({ success: true, data: { feed_id: note, data: {
        note: { noteId: state.differentNote ? '74f1a2b3c4d5e6f7a8b9c0d1' : note, title: 'Cloud painting', desc: 'My watercolor method', type: state.video ? 'video' : 'normal', user: { nickname: 'Artist' }, imageList: state.images.map(urlDefault => ({ urlDefault })), interactInfo: { liked: state.invalidLikeState ? null : state.liked },
          ...(state.video ? { video: xhsVideo } : {}) },
        comments: { list: [{ id: 'c1', content: 'Nice clouds', userInfo: { nickname: 'Viewer' } }], hasMore: true },
      } } });
      default: throw new Error(`Unexpected ${url.pathname}`);
    }
  }) as typeof fetch;
  return { state, requests, fetcher };
}

test('Xiaohongshu reads text with attached images, retains private navigation tokens, and favorites on the account', async t => {
  fastClock(t); const transport = xhsTransport(), h = await harness(t, 'xiaohongshu', transport.fetcher);
  try {
    const feed = await h.run('xhs_browse'); assert.equal(feed.result.items.length, 1); assert.equal(feed.result.nextPage, null);
    assert.equal(feed.result.items[0].noteType, 'normal');
    assert.ok(!JSON.stringify(feed).includes('note-access-token'));
    await h.run('xhs_keep', { id: note, saved: true, note: 'Look at these colors later' });
    const read = await h.run('xhs_read', { input: note });
    assert.deepEqual(read.result.images, ['https://sns-webpic-qc.xhscdn.com/cloud.jpg']);
    assert.deepEqual(read.imageDelivery.attached, read.result.images); assert.equal(h.imageRequests.length, 1); assert.equal(read.result.commentsHaveMore, true);
    assert.ok(JSON.stringify(h.store.event(read.sourceId)?.payload).includes(read.result.images[0]));
    assert.equal((await h.run('xhs_history', { savedOnly: true })).items[0].sourceId, read.sourceId);
    assert.ok(!JSON.stringify(await h.run('xhs_history')).includes('note-access-token'));
    const detail = transport.requests.find(r => r.url.pathname.endsWith('/detail'))!;
    assert.deepEqual(JSON.parse(String(detail.init?.body)), { feed_id: note, xsec_token: 'note-access-token', load_all_comments: false });
    assert.equal(new Headers(detail.init?.headers).get('authorization'), 'Bearer private-token');
    assert.equal(h.store.actions().length, 1); assert.equal(h.store.actions()[0]?.kind, 'plugin:xiaohongshu:favorite'); assert.equal(transport.state.favorite, true);
    const before = transport.requests.length;
    await assert.rejects(h.run('xhs_browse', { page: 2 }), /one result batch/);
    assert.equal(transport.requests.length, before);
    assert.throws(() => xiaohongshuReference(`https://evil.example/explore/${note}`));
    transport.state.failedDetail = true;
    await assert.rejects(h.run('xhs_read', { input: note }), error => !String(error).includes('private-token') && /read failed/.test(String(error)));
    assert.equal((await h.run('xhs_history', { savedOnly: true })).items[0].sourceId, read.sourceId, 'failed reads do not advance history');
    transport.state.failedDetail = false; transport.state.differentNote = true;
    await assert.rejects(h.run('xhs_read', { input: note }), /different note/);
  } finally { h.store.close(); }
});

test('missing Xiaohongshu login and missing access tokens are actionable failures, not empty successful browsing', async t => {
  fastClock(t); const transport = xhsTransport(); transport.state.loggedIn = false;
  const h = await harness(t, 'xiaohongshu', transport.fetcher);
  try {
    await assert.rejects(h.run('xhs_read', { input: note }), /access token/); assert.equal(transport.requests.length, 0);
    await assert.rejects(h.run('xhs_browse'), /not logged in/);
    assert.equal(transport.requests.length, 1); assert.equal((await h.run('xhs_history')).items.length, 0);
    transport.state.loggedIn = true;
    const read = await h.run('xhs_read', { input: `https://www.xiaohongshu.com/explore/${note}?xsec_token=from-link` });
    assert.equal(read.result.title, 'Cloud painting');
  } finally { h.store.close(); }
});

test('a Bilibili reading holds its video, found afresh as one MP4 when watched, and the CDN gets no account Cookie', async t => {
  fastClock(t); const transport = biliTransport(); const h = await harness(t, 'bilibili', transport.fetcher);
  try {
    const read = await h.run('bili_read', { input: `https://www.bilibili.com/video/${video}?p=2` });
    const media = h.host.media(h.store.event(read.sourceId)!);
    assert.equal(media.length, 1); assert.equal(media[0]!.kind, 'video'); assert.equal(media[0]!.seconds, 200);
    assert.equal(transport.requests.some(r => r.url.pathname === '/x/player/wbi/playurl'), false, 'reading asks for no video address');
    const location = await media[0]!.locate!();
    assert.deepEqual({ ...location, headers: undefined }, { url: transport.state.videoUrl, mimeType: 'video/mp4', seconds: 200, bytes: 9_000_000, headers: undefined });
    assert.equal(location.headers?.Referer, 'https://www.bilibili.com/'); assert.equal(location.headers?.Cookie, undefined);
    const playurl = transport.requests.find(r => r.url.pathname === '/x/player/wbi/playurl')!;
    assert.deepEqual(['bvid', 'cid', 'qn', 'fnval', 'platform'].map(key => playurl.url.searchParams.get(key)), [video, '102', '16', '1', 'html5']);
    assert.ok(playurl.url.searchParams.has('w_rid'));
    // A reading recorded before its part's cid was kept finds the cid among the video's parts.
    const older = h.store.receive({ key: 'older-reading', kind: 'plugin:bilibili:reading', at: Date.now(), text: '', payload: { result: { id: video, part: 1, durationSeconds: 200 } } }, true)!;
    const views = transport.requests.filter(r => r.url.pathname === '/x/web-interface/wbi/view').length;
    await h.host.media(older)[0]!.locate!();
    assert.equal(transport.requests.filter(r => r.url.pathname === '/x/web-interface/wbi/view').length, views + 1);
    assert.equal(transport.requests.findLast(r => r.url.pathname === '/x/player/wbi/playurl')!.url.searchParams.get('cid'), '101');
    // Only Bilibili's own video hosts are taken, and only what this plugin recorded is its to describe.
    transport.state.videoUrl = 'https://evil.example/clouds.mp4';
    await assert.rejects(media[0]!.locate!(), /Unexpected video host/);
    const foreign = h.store.receive({ key: 'foreign-reading', kind: 'plugin:other:reading', at: Date.now(), text: '', payload: { result: { id: video, part: 1 } } }, true)!;
    assert.deepEqual(h.host.media(foreign), []);
    assert.deepEqual(h.host.media(h.store.event((await h.run('bili_browse')).sourceId)!), [], 'a search preview holds no video');
  } finally { h.store.close(); }
});

test('a Xiaohongshu video note is read with its subtitles and watched from the smallest file holding its sound, found afresh', async t => {
  fastClock(t); const transport = xhsTransport(); transport.state.video = true; const h = await harness(t, 'xiaohongshu', transport.fetcher);
  try {
    await h.run('xhs_browse');
    const read = await h.run('xhs_read', { input: note });
    assert.equal(read.result.noteType, 'video'); assert.deepEqual(read.result.video, { seconds: 77, index: 0 });
    assert.deepEqual(read.result.subtitles, { status: 'available', language: 'zh-CN', lines: [{ from: 1, text: '大家好' }, { from: 3.5, text: '今天画云' }], total: 2, truncated: false });
    assert.match(read.result.perception, /has not been watched: view_event_media/);
    const subtitle = transport.requests.find(r => r.url.hostname === 'sns-subtitle-s1.xhscdn.com')!;
    assert.equal(subtitle.url.pathname, '/zh.srt'); assert.equal(new Headers(subtitle.init?.headers).get('authorization'), null);
    const [media, ...rest] = h.host.media(h.store.event(read.sourceId)!);
    assert.equal(rest.length, 0); assert.equal(media!.kind, 'video'); assert.equal(media!.seconds, 77);
    const details = () => transport.requests.filter(r => r.url.pathname.endsWith('/detail')).length;
    const before = details();
    const location = await media!.locate!();
    // The fragmented file is smaller but silent; of the files with sound, HEVC is the smaller.
    assert.deepEqual({ ...location, headers: undefined }, { url: 'https://sns-video-qc.xhscdn.com/stream/hevc.mp4?sign=c&t=1', mimeType: 'video/mp4', seconds: 77.368, bytes: 8_822_936, headers: undefined });
    assert.equal(location.headers?.Authorization, undefined); assert.equal(details(), before + 1);
    // Failed subtitles leave the reading and say so; an image note holds no video.
    transport.state.subtitleFailure = true;
    assert.match((await h.run('xhs_read', { input: note })).result.warnings[0], /subtitles: xiaohongshu HTTP 500/);
    transport.state.video = false;
    const image = await h.run('xhs_read', { input: note });
    assert.equal(image.result.video, undefined); assert.deepEqual(h.host.media(h.store.event(image.sourceId)!), []);
    // A note whose access token was never kept must be found again before it can be watched.
    const stranger = h.store.receive({ key: 'stranger', kind: 'plugin:xiaohongshu:reading', at: Date.now(), text: '', payload: { result: { id: '74f1a2b3c4d5e6f7a8b9c0d1', noteType: 'video' } } }, true)!;
    await assert.rejects(h.host.media(stranger)[0]!.locate!(), /access token/);
  } finally { h.store.close(); }
});

test('rate limits and cooldown survive new clients; aborted requests, redirects and oversized responses do not become readings', async () => {
  const store = new Store(':memory:'); let calls = 0;
  const options = { ...networkDefaults, requestGapMs: 0, requestsPerDay: 1 };
  const transport = (async () => { calls++; return json({ ok: true }); }) as typeof fetch;
  try {
    const client = new PlatformNetwork('bilibili', storage(store, 'bilibili'), options, transport);
    await assert.rejects(client.json('https://api.bilibili.com/test', {}, AbortSignal.abort())); assert.equal(calls, 0);
    await client.json('https://api.bilibili.com/test');
    await assert.rejects(new PlatformNetwork('bilibili', storage(store, 'bilibili'), options, transport).json('https://api.bilibili.com/test'), /budget exhausted/); assert.equal(calls, 1);
    // A write refused by the plugin's own limits says that nothing was sent; one the platform answered does not.
    await assert.rejects(new PlatformNetwork('bilibili', storage(store, 'bilibili'), options, transport).write('https://api.bilibili.com/test'), (error: Error & { dispatched?: boolean }) => /budget exhausted/.test(error.message) && error.dispatched === false); assert.equal(calls, 1);
    await assert.rejects(new PlatformNetwork('xiaohongshu', storage(store, 'xiaohongshu-write'), { ...options, requestsPerDay: 10 }, (async () => json({}, 500)) as typeof fetch).write('http://127.0.0.1:18060/api/v1/feeds/like'), (error: Error & { dispatched?: boolean }) => /HTTP 500/.test(error.message) && error.dispatched === undefined);
    const blocked = new PlatformNetwork('xiaohongshu', storage(store, 'xiaohongshu'), { ...options, requestsPerDay: 10 }, (async () => json({}, 429)) as typeof fetch);
    await assert.rejects(blocked.json('http://127.0.0.1:18060/api/v1/feeds/list'), /HTTP 429/);
    await assert.rejects(new PlatformNetwork('xiaohongshu', storage(store, 'xiaohongshu'), options, transport).json('http://127.0.0.1:18060/api/v1/feeds/list'), /cooling down/);
    store.setSetting('plugin:bilibili:requests', { day: '', count: 0, at: 0 });
    const redirect = new PlatformNetwork('bilibili', storage(store, 'bilibili'), { ...options, requestsPerDay: 10 }, (async (_url, init) => { assert.equal(init?.redirect, 'manual'); return new Response(null, { status: 302, headers: { location: 'https://evil.example' } }); }) as typeof fetch);
    await assert.rejects(redirect.json('https://api.bilibili.com/test'), /HTTP 302/);
    const large = new PlatformNetwork('bilibili', storage(store, 'bilibili'), { ...options, requestsPerDay: 10 }, (async () => new Response('a'.repeat(4_000_001))) as typeof fetch);
    await assert.rejects(large.json('https://api.bilibili.com/test'), /size limit/);
  } finally { store.close(); }
});

test('kept items survive history eviction, local notes are not evidence, and list pagination is bounded', () => {
  const store = new Store(':memory:'), history = new ReadingHistory(storage(store, 'bilibili'));
  try {
    history.discover([{ id: 'kept', title: 'Keep this', url: 'https://example.com/keep', author: 'A' }]); history.keep('kept', true, 'My intention');
    history.discover(Array.from({ length: 240 }, (_, i) => ({ id: String(i), title: `Video ${i}`, url: `https://example.com/${i}`, author: 'B' })));
    assert.equal(history.list(false, 0).items.length, 20); assert.equal(history.list(false, 0).nextOffset, 20);
    assert.equal(history.list(true, 0).items[0]?.note, 'My intention'); assert.equal(history.list(true, 0).items[0]?.sourceId, undefined);
    assert.equal(history.get('kept')?.readAt, undefined); assert.throws(() => history.keep('invented', true), /before keeping/);
  } finally { store.close(); }
});

test('platform tools are opt-in, join the same life wake, share pause rules, and only history is available to review', async t => {
  fastClock(t); const transport = biliTransport();
  const f = fixture();
  const plugin = await loadedPlugin(t, 'bilibili', f.cfg, f.store, transport.fetcher);
  f.plugins.install([...f.plugins.installed(), plugin]); f.restart();
  try {
    assert.deepEqual(f.reviewTools.current().filter(tool => tool.name.startsWith('bili_')).map(tool => tool.name), ['bili_history']);
    f.store.setSetting('lifeEnabled', true); f.store.schedule('Some free time', 'life', Date.now() - 1000); f.store.enqueueDue();
    f.faux.setResponses([context => { assert.match(JSON.stringify(context), /Browse Bilibili/); return answer(call('bili_browse', { query: 'cloud drawing' })); }, answer(call('bili_read', { input: video })), answer('')]);
    await f.brain.run(f.store.claim(20)!);
    const source = f.store.recent(50).find(item => item.kind === 'plugin:bilibili:reading')!;
    assert.ok(source); assert.equal(f.sent.length, 0, 'browsing does not automatically share');
    await f.tools.current().find(tool => tool.name === 'remember')!.execute('memory', { kind: 'experience', title: 'Cloud drawing tutorial', content: 'I read the first 80 subtitle lines of the cloud drawing tutorial.', importance: 5, sources: [source.id] });
    await f.tools.current().find(tool => tool.name === 'update_pursuit')!.execute('pursuit', { title: 'Learn cloud drawing', progress: 'Continue the tutorial from subtitle 80 tomorrow.', fictional: false });
    f.restart();
    assert.equal(f.store.pursuits()[0]?.fictional, false); assert.ok(f.store.search('Cloud drawing tutorial', 5).length);
    f.store.schedule('Continue my reading', 'life', Date.now() - 1000); f.store.enqueueDue();
    f.faux.setResponses([context => { const text = JSON.stringify(context); assert.match(text, /Continue the tutorial from subtitle 80/); assert.ok(text.includes(new Date(source.at).toISOString()), 'the life wake knows when browsing last happened'); return answer(''); }]);
    await f.brain.run(f.store.claim(20)!);
    const held = f.tools.current().find(tool => tool.name === 'bili_browse')!;
    f.store.setSetting('paused', true); await assert.rejects(held.execute('paused', {}), /paused/);
    f.store.setSetting('paused', false);
    f.plugins.install(f.plugins.installed().filter(item => item !== plugin));
    assert.ok(!f.tools.current().some(tool => tool.name === 'bili_browse')); await assert.rejects(held.execute('old', {}), /reloaded/);
  } finally { f.store.close(); }
  const cfg = config(), store = new Store(':memory:');
  try { assert.ok(!createPlugins(cfg, store, { execute: async () => ({}) }).enabledIds().some(id => ['bilibili', 'xiaohongshu'].includes(id))); }
  finally { store.close(); }
});


test('Xiaohongshu image delivery preserves text on failure, enforces the host limit, and sends no credentials to image hosts', async t => {
  fastClock(t); const transport = xhsTransport(), h = await harness(t, 'xiaohongshu', transport.fetcher);
  try {
    transport.state.images = ['https://sns-webpic-qc.xhscdn.com/cloud.jpg', 'https://sns-webpic-qc.xhscdn.com/failed.jpg', 'https://sns-webpic-qc.xhscdn.com/omitted.jpg'];
    h.cfg.limits.maxImages = 2;
    await h.run('xhs_browse');
    const raw = await h.raw('xhs_read', { input: note });
    const read = JSON.parse((raw.content[0] as { text: string }).text);
    assert.equal(read.result.description, 'My watercolor method');
    assert.deepEqual(read.imageDelivery.attached, transport.state.images.slice(0, 1));
    assert.deepEqual(read.imageDelivery.failed.map((x: any) => x.url), transport.state.images.slice(1, 2));
    assert.deepEqual(read.imageDelivery.omitted, transport.state.images.slice(2));
    const images = raw.content.filter(item => item.type === 'image');
    assert.equal(images.length, 1); assert.equal(images[0]!.mimeType, 'image/png'); assert.ok(images[0]!.data.length > 10);
    assert.equal(h.imageRequests.length, 2);
    for (const request of h.imageRequests) { assert.equal(request.authorization, undefined); assert.equal(request.cookie, undefined); }
    assert.ok(!JSON.stringify(h.store.event(read.sourceId)).includes(images[0]!.data), 'image bytes do not enter the persisted experience');
    h.cfg.limits.maxImages = 0;
    const none = await h.run('xhs_read', { input: note });
    assert.equal(none.imageDelivery.attached.length, 0); assert.equal(none.imageDelivery.omitted.length, 3); assert.equal(h.imageRequests.length, 2);
  } finally { h.store.close(); }
});

test('the primary brain sees Xiaohongshu text and images in the response immediately after xhs_read', async t => {
  fastClock(t); await imageTransport(t); const transport = xhsTransport(), f = fixture();
  const plugin = await loadedPlugin(t, 'xiaohongshu', f.cfg, f.store, transport.fetcher);
  f.plugins.install([...f.plugins.installed(), plugin]); f.restart();
  try {
    event(f.store);
    let calls = 0;
    f.faux.setResponses([
      () => { calls++; return answer(call('xhs_read', { input: `https://www.xiaohongshu.com/explore/${note}?xsec_token=note-access-token` })); },
      context => {
        calls++;
        const result = context.messages.findLast(message => message.role === 'toolResult');
        assert.ok(result && result.role === 'toolResult'); assert.equal(result.toolName, 'xhs_read');
        assert.ok(result.content.some(item => item.type === 'image'));
        assert.ok(result.content.some(item => item.type === 'text' && item.text.includes('My watercolor method')));
        return answer('');
      },
    ]);
    await f.brain.run(f.store.claim(20)!);
    assert.equal(calls, 2, 'one model call selects the read, the next receives both text and pictures');
    assert.equal(f.sent.length, 0);
  } finally { f.store.close(); }
});

test('Xiaohongshu native favorite and unfavorite use account actions; lost receipts preserve local state and are not replayed', async t => {
  const advance = fastClock(t); const transport = xhsTransport(), h = await harness(t, 'xiaohongshu', transport.fetcher);
  try {
    await h.run('xhs_browse');
    const saved = await h.run('xhs_keep', { id: note, saved: true, note: 'Colors' });
    assert.equal(saved.confirmed, true); assert.equal(saved.localUpdated, true);
    assert.deepEqual(JSON.parse(String(transport.requests.find(r => r.url.pathname.endsWith('/favorite'))!.init?.body)), { feed_id: note, xsec_token: 'note-access-token', unfavorite: false });
    transport.state.loseFavoriteResponse = true;
    const lost = await h.run('xhs_keep', { id: note, saved: false });
    assert.equal(lost.action.outcome.status, 'unknown'); assert.equal(lost.localUpdated, false); assert.equal(transport.state.favorite, false);
    const history = (await h.run('xhs_history')).items[0];
    assert.equal('saved' in history, false); assert.equal(history.platformFavorite.saved, true);
    await h.run('xhs_keep', { id: note, saved: false });
    assert.equal(transport.requests.filter(r => r.url.pathname.endsWith('/favorite')).length, 2, 'unknown dispatch is not replayed');
    assert.ok(!JSON.stringify(h.store.actions()).includes('private-token'));
    assert.ok(!JSON.stringify(h.store.actions()).includes('note-access-token'));
    transport.state.loggedIn = false; advance(60_000);
    await assert.rejects(h.run('xhs_keep', { id: note, saved: true }), /logged in/i);
    assert.equal(h.store.actions().length, 2);
  } finally { h.store.close(); }
});

test('Bilibili favorites affect only the selected account folder, verify remote state and reconcile a lost receipt without another write', async t => {
  fastClock(t); const transport = biliTransport(), h = await harness(t, 'bilibili', transport.fetcher);
  try {
    await h.run('bili_browse');
    transport.state.loseFavoriteResponse = true;
    const lost = await h.run('bili_keep', { id: video, saved: true });
    assert.equal(lost.confirmed, false); assert.equal(lost.localUpdated, false); assert.equal(lost.action.outcome.status, 'unknown');
    assert.equal((await h.run('bili_history')).items[0].platformFavorite, undefined);
    transport.state.loseFavoriteResponse = false;
    const reconciled = await h.run('bili_keep', { id: video, saved: true });
    assert.equal(reconciled.confirmed, true); assert.equal(reconciled.unchanged, true);
    assert.equal((await h.run('bili_history')).items[0].platformFavorite.collectionId, 123);
    await h.run('bili_keep', { id: video, saved: false });
    const requests = transport.requests.filter(r => r.url.pathname.endsWith('/resource/deal'));
    assert.equal(requests.length, 2);
    const save = new URLSearchParams(String(requests[0]!.init?.body)), remove = new URLSearchParams(String(requests[1]!.init?.body));
    assert.equal(save.get('csrf'), 'private-csrf'); assert.equal(save.get('rid'), '42'); assert.equal(save.get('type'), '2');
    assert.equal(save.get('add_media_ids'), '123'); assert.equal(save.get('del_media_ids'), '');
    assert.equal(remove.get('add_media_ids'), ''); assert.equal(remove.get('del_media_ids'), '123');
    assert.equal(transport.state.favorite, false); assert.equal((await h.run('bili_history')).items[0].platformFavorite.saved, false);
    assert.ok(!JSON.stringify(h.store.actions()).includes('private-csrf')); assert.ok(!JSON.stringify(h.store.actions()).includes('private-session'));
  } finally { h.store.close(); }
});

test('Bilibili requires login and an unambiguous folder, and an unverified write never becomes a local favorite', async t => {
  fastClock(t);
  for (const scenario of ['missing-cookie', 'logged-out', 'no-default', 'configured-folder', 'unverified']) {
    const transport = biliTransport(); transport.state.loggedIn = scenario !== 'logged-out'; transport.state.defaultFolder = scenario !== 'no-default' && scenario !== 'configured-folder'; transport.state.failFavoriteConfirmation = scenario === 'unverified';
    const h = await harness(t, 'bilibili', transport.fetcher, undefined, scenario === 'configured-folder' ? { favoriteFolderId: 123 } : {}, scenario === 'missing-cookie' ? '' : undefined);
    try {
      await h.run('bili_browse');
      if (scenario === 'unverified') {
        const result = await h.run('bili_keep', { id: video, saved: true });
        assert.equal(result.action.outcome.status, 'unknown'); assert.equal(result.localUpdated, false);
        assert.equal((await h.run('bili_history')).items[0].platformFavorite, undefined);
      } else if (scenario === 'configured-folder') {
        const result = await h.run('bili_keep', { id: video, saved: true }); assert.equal(result.confirmed, true); assert.equal(result.collectionId, 123);
      } else {
        await assert.rejects(h.run('bili_keep', { id: video, saved: true }), /Cookie|login|favoriteFolderId/);
        assert.equal(h.store.actions().length, 0); assert.ok(!transport.requests.some(r => r.url.pathname.endsWith('/resource/deal')));
      }
    } finally { h.store.close(); }
  }
});

for (const platform of ['bilibili', 'xiaohongshu'] as const) {
  const prefix = platform === 'bilibili' ? 'bili' : 'xhs', id = platform === 'bilibili' ? video : note;
  const transportFor = () => platform === 'bilibili' ? biliTransport() : xhsTransport();
  const likeWrites = (transport: ReturnType<typeof transportFor>) => transport.requests.filter(r => r.url.pathname.endsWith('/like'));

  test(`${platform} likes and unlikes use explicit native state, persist across restart and remain separate from favorites`, async t => {
    fastClock(t); const transport = transportFor(), dir = mkdtempSync(join(tmpdir(), 'qiuyue-likes-'));
    let h = await harness(t, platform, transport.fetcher, new Store(join(dir, 'life.sqlite')));
    try {
      await assert.rejects(h.run(`${prefix}_like`, { id, liked: true }), /Read or discover/);
      assert.equal(transport.requests.length, 0);
      await h.run(`${prefix}_browse`);
      const liked = await h.run(`${prefix}_like`, { id, liked: true });
      assert.equal(liked.confirmed, true); assert.equal(liked.localUpdated, true); assert.equal(transport.state.liked, true);
      assert.equal(h.store.actions()[0]?.kind, `plugin:${platform}:like`);
      const repeated = await h.run(`${prefix}_like`, { id, liked: true });
      assert.equal(repeated.unchanged, true); assert.equal(likeWrites(transport).length, 1);
      assert.equal((await h.run(`${prefix}_history`, { savedOnly: true })).items.length, 0, 'a like is not a favorite');
      h.store.close(); h = await harness(t, platform, transport.fetcher, new Store(join(dir, 'life.sqlite')));
      const cached = (await h.run(`${prefix}_history`)).items[0];
      assert.equal(cached.platformLike.liked, true); assert.ok(cached.platformLike.checkedAt > 0);
      assert.equal(cached.platformFavorite, undefined); assert.equal(cached.readAt, undefined, 'liking is not reading');
      await h.run(`${prefix}_keep`, { id, saved: true });
      assert.equal((await h.run(`${prefix}_history`)).items[0].platformLike.liked, true);
      const unliked = await h.run(`${prefix}_like`, { id, liked: false });
      assert.equal(unliked.confirmed, true); assert.equal(transport.state.liked, false);
      const history = (await h.run(`${prefix}_history`)).items[0];
      assert.equal(history.platformLike.liked, false); assert.equal(history.platformFavorite.saved, true);
      const writes = likeWrites(transport); assert.equal(writes.length, 2);
      for (const [index, request] of writes.entries()) {
        assert.equal(request.init?.method, 'POST'); assert.equal(request.init?.redirect, 'manual');
        if (platform === 'bilibili') {
          const form = new URLSearchParams(String(request.init?.body));
          assert.equal(request.url.hostname, 'api.bilibili.com');
          assert.equal(form.get('aid'), '42'); assert.equal(form.get('like'), index === 0 ? '1' : '2'); assert.equal(form.get('csrf'), 'private-csrf');
          assert.match(new Headers(request.init?.headers).get('cookie')!, /SESSDATA=private-session/);
        } else {
          assert.deepEqual(JSON.parse(String(request.init?.body)), { feed_id: note, xsec_token: 'note-access-token', unlike: index === 1 });
          assert.equal(new Headers(request.init?.headers).get('authorization'), 'Bearer private-token');
        }
      }
      const publicData = JSON.stringify([h.store.actions(), await h.run(`${prefix}_history`)]);
      for (const secret of ['private-session', 'private-csrf', 'private-token', 'note-access-token']) assert.ok(!publicData.includes(secret));
    } finally { h.store.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  test(`${platform} lost like receipts survive restart, reconcile by reading and never blindly repeat a write`, async t => {
    fastClock(t); const transport = transportFor(), dir = mkdtempSync(join(tmpdir(), 'qiuyue-lost-like-'));
    let h = await harness(t, platform, transport.fetcher, new Store(join(dir, 'life.sqlite')));
    try {
      await h.run(`${prefix}_browse`); transport.state.loseLikeResponse = true;
      const lost = await h.run(`${prefix}_like`, { id, liked: true });
      assert.equal(lost.action.outcome.status, 'unknown'); assert.equal(lost.localUpdated, false); assert.equal(transport.state.liked, true);
      assert.equal((await h.run(`${prefix}_history`)).items[0].platformLike, undefined);
      h.store.close(); h = await harness(t, platform, transport.fetcher, new Store(join(dir, 'life.sqlite')));
      transport.state.loseLikeResponse = false;
      const reconciled = await h.run(`${prefix}_like`, { id, liked: true });
      assert.equal(reconciled.confirmed, true); assert.equal(reconciled.unchanged, true); assert.equal(likeWrites(transport).length, 1);
      transport.state.liked = false; // A later change cannot make the old unknown attempt safe to repeat.
      const blocked = await h.run(`${prefix}_like`, { id, liked: true });
      assert.equal(blocked.action.reused, true); assert.equal(blocked.action.outcome.status, 'unknown'); assert.equal(blocked.localUpdated, false);
      assert.equal(likeWrites(transport).length, 1);
    } finally { h.store.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  test(`${platform} malformed like state blocks dispatch and an unverified write preserves the last confirmed local state`, async t => {
    fastClock(t); const transport = transportFor(), h = await harness(t, platform, transport.fetcher);
    try {
      await h.run(`${prefix}_browse`);
      await h.run(`${prefix}_like`, { id, liked: false });
      transport.state.invalidLikeState = true;
      await assert.rejects(h.run(`${prefix}_like`, { id, liked: true }), /invalid.*like state/);
      assert.equal(likeWrites(transport).length, 0); assert.equal(h.store.actions().length, 0);
      transport.state.invalidLikeState = false; transport.state.failLikeConfirmation = true;
      const result = await h.run(`${prefix}_like`, { id, liked: true });
      assert.equal(result.action.outcome.status, 'unknown'); assert.equal(result.localUpdated, false);
      assert.equal((await h.run(`${prefix}_history`)).items[0].platformLike.liked, false);
      await h.run(`${prefix}_like`, { id, liked: true });
      assert.equal(likeWrites(transport).length, 1);
    } finally { h.store.close(); }
  });

  test(`${platform} like actions respect login, pause and the shared action budget`, async t => {
    const advance = fastClock(t); const transport = transportFor(), h = await harness(t, platform, transport.fetcher);
    try {
      await h.run(`${prefix}_browse`);
      transport.state.loggedIn = false; advance(60_000);
      await assert.rejects(h.run(`${prefix}_like`, { id, liked: true }), /login|logged in/i);
      transport.state.loggedIn = true;
      h.store.setSetting('paused', true);
      const before = transport.requests.length;
      await assert.rejects(h.run(`${prefix}_like`, { id, liked: true }), /paused/);
      assert.equal(transport.requests.length, before); h.store.setSetting('paused', false);
      h.cfg.limits.actionsPerHour = 0;
      await assert.rejects(h.run(`${prefix}_like`, { id, liked: true }), /rate limit/);
      assert.equal(likeWrites(transport).length, 0); assert.equal(h.store.actions().length, 0);
    } finally { h.store.close(); }
  });

  test(`${platform} a reused success receipt cannot confirm a like that was subsequently removed`, async t => {
    fastClock(t); const transport = transportFor(), h = await harness(t, platform, transport.fetcher);
    try {
      await h.run(`${prefix}_browse`); h.thought.triggers.add(event(h.store).id);
      await h.run(`${prefix}_like`, { id, liked: true });
      await h.run(`${prefix}_like`, { id, liked: false });
      const result = await h.run(`${prefix}_like`, { id, liked: true });
      assert.equal(result.action.reused, true); assert.equal(result.action.outcome.status, 'success');
      assert.equal(result.confirmed, false); assert.equal(result.localUpdated, false); assert.equal(likeWrites(transport).length, 2);
      assert.equal((await h.run(`${prefix}_history`)).items[0].platformLike.liked, false);
    } finally { h.store.close(); }
  });
}

test('Bilibili likes require both login cookies and cool down after a risk-control response', async t => {
  fastClock(t);
  for (const credential of ['', 'SESSDATA=private-session', 'bili_jct=private-csrf']) {
    const transport = biliTransport(), h = await harness(t, 'bilibili', transport.fetcher, undefined, {}, credential);
    try {
      await h.run('bili_browse');
      await assert.rejects(h.run('bili_like', { id: video, liked: true }), /Cookie/);
      assert.equal(h.store.actions().length, 0);
    } finally { h.store.close(); }
  }
  const transport = biliTransport(), h = await harness(t, 'bilibili', transport.fetcher);
  try {
    await h.run('bili_browse'); transport.state.likeCode = -352;
    const result = await h.run('bili_like', { id: video, liked: true });
    assert.equal(result.action.outcome.status, 'unknown'); assert.equal(result.localUpdated, false);
    const before = transport.requests.length;
    await assert.rejects(h.run('bili_like', { id: video, liked: true }), /cooling down/);
    assert.equal(transport.requests.length, before);
  } finally { h.store.close(); }
});

test('Xiaohongshu likes require a private locator and validate both note identity and the action receipt', async t => {
  fastClock(t); const transport = xhsTransport(), h = await harness(t, 'xiaohongshu', transport.fetcher);
  try {
    new ReadingHistory(storage(h.store, 'xiaohongshu')).discover([{ id: note, title: 'Note', url: `https://www.xiaohongshu.com/explore/${note}`, author: 'A' }]);
    await assert.rejects(h.run('xhs_like', { id: note, liked: true }), /access token/);
    assert.equal(transport.requests.length, 0);
    await h.run('xhs_browse'); transport.state.differentNote = true;
    await assert.rejects(h.run('xhs_like', { id: note, liked: true }), /different note/);
    assert.equal(h.store.actions().length, 0);
    transport.state.differentNote = false; transport.state.wrongLikeReceipt = true;
    const result = await h.run('xhs_like', { id: note, liked: true });
    assert.equal(result.action.outcome.status, 'unknown'); assert.equal(result.localUpdated, false);
    assert.equal((await h.run('xhs_history')).items[0].platformLike, undefined);
  } finally { h.store.close(); }
});

test('Bilibili card sharing uses cached aid, validates patched get_mini_app_ark output, preserves unknown outcomes, and obeys QQ permissions', async t => {
  fastClock(t);
  const transport = biliTransport();
  const qqCalls: { instance: string; action: string; args: Record<string, unknown> }[] = [];
  let arkMode: 'patched' | 'unpatched' | 'unsigned' = 'patched';
  let loseSend = false;
  const makeCard = (args: Record<string, unknown>) => ({
    ver: '1.0.0.19',
    prompt: `[QQ小程序]${args.title}`,
    config: arkMode === 'unsigned' ? { type: 'normal' } : { type: 'normal', token: 'sig-token-1' },
    app: 'com.tencent.miniapp_01',
    view: 'view_8C8E89B49BE609866298ADDFF2DBABA4',
    meta: {
      detail_1: {
        appid: '1109937557',
        title: '哔哩哔哩',
        desc: args.title,
        preview: 'https://qq.ugcimg.cn/preview',
        url: 'm.q.qq.com/a/s/short',
        ...(arkMode === 'patched' ? { qqdocurl: args.web_url } : {}),
      },
    },
  });
  const f = fixture({
    execute: async (action, args) => {
      qqCalls.push({ instance: 'qq_main', action, args });
      if (action === 'get_mini_app_ark') return { data: makeCard(args) };
      if (action === 'send_group_msg' || action === 'send_private_msg') {
        if (loseSend) throw new Error('receipt lost');
        return { message_id: action === 'send_group_msg' ? -101 : -202 };
      }
      return {};
    },
  });
  try {
    const bili = await loadedPlugin(t, 'bilibili', f.cfg, f.store, transport.fetcher);
    f.plugins.install([...f.plugins.installed(), bili]);
    f.brain.thought.lifeOnly = false;
    const tool = (name: string) => f.tools.current().find(item => item.name === name);
    const run = async (name: string, args: Record<string, unknown> = {}) => {
      const result = await tool(name)!.execute('test', args);
      return JSON.parse((result.content[0] as { text: string }).text);
    };

    assert.ok(tool('bili_share'));
    assert.ok(!f.reviewTools.current().some(item => item.name === 'bili_share'));
    assert.equal(f.plugins.chatTarget('bili_share', { input: video, group_id: 100 }), 'qq:900:group:100');
    assert.equal(f.plugins.chatTarget('bili_share', { input: video, group_id: 100 }, true), 'qq:900:group:100');

    // Read once so aid, title, and cover are cached locally.
    await run('bili_read', { input: video });
    const biliRequestsAfterRead = transport.requests.length;

    // Unpatched SnowLuma (missing qqdocurl) and unsigned cards fail before sending (status=failed).
    arkMode = 'unpatched';
    await assert.rejects(run('bili_share', { input: video, group_id: 100 }), /without qqdocurl/);
    assert.equal(qqCalls.filter(call => call.action === 'send_group_msg').length, 0);
    assert.equal(f.store.actions().at(-1)?.status, 'failed');
    arkMode = 'unsigned';
    await assert.rejects(run('bili_share', { input: video, group_id: 100 }), /signature token/);
    assert.equal(qqCalls.filter(call => call.action === 'send_group_msg').length, 0);
    assert.equal(f.store.actions().at(-1)?.status, 'failed');
    assert.equal(transport.requests.length, biliRequestsAfterRead, 'cached aid and cover avoid extra Bilibili HTTP reads');

    // Patched SnowLuma sends the signed json card and records one conversation-scoped action.
    arkMode = 'patched';
    const shared = await run('bili_share', { input: video, group_id: 100 });
    assert.equal(shared.outcome, 'success'); assert.equal(shared.id, video); assert.equal(shared.group_id, 100);
    assert.equal(shared.message_id, -101); assert.equal(transport.requests.length, biliRequestsAfterRead);
    const arkCall = qqCalls.filter(call => call.action === 'get_mini_app_ark').at(-1)!;
    assert.deepEqual(arkCall.args, {
      type: 'bili', title: 'Clouds', desc: 'Draw clouds', pic_url: 'https://i0.hdslb.com/cover.jpg',
      jump_url: `pages/video/video?avid=42&bvid=${video}`, web_url: `https://www.bilibili.com/video/${video}`,
    });
    const sendCall = qqCalls.filter(call => call.action === 'send_group_msg').at(-1)!;
    assert.equal(sendCall.args.group_id, 100);
    const sentSegments = sendCall.args.message as { type: string; data: { data: string } }[];
    assert.equal(sentSegments[0]!.type, 'json');
    assert.equal(JSON.parse(sentSegments[0]!.data.data).meta.detail_1.qqdocurl, `https://www.bilibili.com/video/${video}`);
    const action = f.store.actions().find(item => item.id === shared.actionId)!;
    assert.equal(action.kind, 'plugin:bilibili:share');
    assert.equal(action.conversation, 'qq:900:group:100');
    assert.equal(f.store.sentMessage(-101, { platform: 'qq', accountId: '900' }), true);

    // A short b23.tv link with ?p=2 routes to private chat and keeps the part in web_url.
    const privateShare = await run('bili_share', { input: 'https://b23.tv/abc123', user_id: 7 });
    assert.equal(privateShare.user_id, 7); assert.equal(privateShare.url, `https://www.bilibili.com/video/${video}?p=2`);
    assert.equal(f.store.actions().find(item => item.id === privateShare.actionId)?.conversation, 'qq:900:private:7');

    // A lost send receipt leaves an unknown outcome and prevents repeating get_mini_app_ark or send.
    loseSend = true;
    await assert.rejects(run('bili_share', { input: video, group_id: 200 }), /"outcome":"unknown"/);
    const callsBeforeRetry = qqCalls.length;
    await assert.rejects(run('bili_share', { input: video, group_id: 200 }), /"reused":true/);
    assert.equal(qqCalls.length, callsBeforeRetry);
    loseSend = false;

    // Input validation and operator permission boundaries.
    await assert.rejects(run('bili_share', { input: video, group_id: 100, user_id: 7 }), /exactly one/);
    f.cfg.adapters[0]!.tools = { allow: '*', deny: ['send_private_msg'] };
    assert.ok(tool('bili_share'));
    await assert.rejects(run('bili_share', { input: video, user_id: 8 }), /send_private_msg/);
    f.cfg.adapters[0]!.tools = { allow: '*', deny: ['get_mini_app_ark'] };
    assert.ok(!tool('bili_share'));
    assert.ok(!f.plugins.activityPrompts(new Set(f.tools.current().map(item => item.name))).some(item => item.tools.includes('bili_share')));
  } finally { f.store.close(); }
});

test('Bilibili card sharing requires explicit instance when multiple QQ adapters are eligible', async t => {
  fastClock(t);
  const transport = biliTransport();
  const sentTo: string[] = [];
  const cfg = config();
  cfg.adapters = [
    { ...cfg.adapters[0]!, id: 'qq_main', accountId: '900' },
    { ...cfg.adapters[0]!, id: 'qq_alt', accountId: '901' },
  ];
  const store = new Store(':memory:');
  const thought: ThoughtContext = { generation: store.settings().generation, sources: new Set(), triggers: new Set(), lifeOnly: false };
  const plugins = createAllPlugins(cfg, store, undefined, () => undefined, account => ({
    execute: async (action, args) => {
      if (action === 'get_mini_app_ark') {
        return { data: { config: { token: 'sig' }, meta: { detail_1: { qqdocurl: args.web_url } } } };
      }
      if (action === 'send_group_msg') { sentTo.push(account.id); return { message_id: -303 }; }
      return {};
    },
  }));
  const tools = createAllTools(cfg, store, () => thought, undefined, plugins);
  try {
    const bili = await loadedPlugin(t, 'bilibili', cfg, store, transport.fetcher);
    plugins.install([...plugins.installed(), bili]);
    const share = (args: Record<string, unknown>) => tools.current().find(item => item.name === 'bili_share')!.execute('test', args);
    await assert.rejects(share({ input: video, group_id: 100 }), /Multiple QQ adapters/);
    const response = await share({ input: video, group_id: 100, instance: 'qq_alt' });
    const result = JSON.parse((response.content[0] as { text: string }).text);
    assert.equal(result.instance, 'qq_alt');
    assert.deepEqual(sentTo, ['qq_alt']);
    assert.equal(store.actions().find(item => item.id === result.actionId)?.conversation, 'qq:901:group:100');
  } finally { store.close(); }
});

test('Xiaohongshu sharing sends the note link alone in one QQ message, with the token it needs to open, and preserves unknown outcomes', async t => {
  fastClock(t);
  const transport = xhsTransport();
  const qqCalls: { action: string; args: Record<string, unknown> }[] = [];
  let loseSend = false;
  const f = fixture({
    execute: async (action, args) => {
      qqCalls.push({ action, args });
      if (action === 'send_group_msg' || action === 'send_private_msg') {
        if (loseSend) throw new Error('receipt lost');
        return { message_id: action === 'send_group_msg' ? -101 : -202 };
      }
      return {};
    },
  });
  try {
    const xhs = await loadedPlugin(t, 'xiaohongshu', f.cfg, f.store, transport.fetcher);
    f.plugins.install([...f.plugins.installed(), xhs]);
    f.brain.thought.lifeOnly = false;
    const tool = (name: string) => f.tools.current().find(item => item.name === name);
    const run = async (name: string, args: Record<string, unknown> = {}) => {
      const result = await tool(name)!.execute('test', args);
      return JSON.parse((result.content[0] as { text: string }).text);
    };
    const sends = () => qqCalls.filter(call => call.action.startsWith('send_'));
    const activities = () => f.plugins.activityPrompts(new Set(f.tools.current().map(item => item.name)));

    assert.ok(tool('xhs_share'));
    assert.ok(!f.reviewTools.current().some(item => item.name === 'xhs_share'));
    assert.equal(f.plugins.chatTarget('xhs_share', { id: note, group_id: 100 }), 'qq:900:group:100');
    assert.ok(activities().some(item => item.tools.includes('xhs_share')));

    // Without the access token the link would not open for anyone, so nothing is sent.
    await assert.rejects(run('xhs_share', { id: note, group_id: 100 }), /access token/);
    assert.equal(sends().length, 0);

    await run('xhs_browse');
    const requestsAfterBrowse = transport.requests.length;
    const shared = await run('xhs_share', { id: note, group_id: 100 });
    const link = xiaohongshuShareLink(note, 'note-access-token');
    assert.equal(shared.outcome, 'success'); assert.equal(shared.url, link); assert.equal(shared.title, 'Cloud painting');
    assert.equal(shared.message_id, -101); assert.equal(transport.requests.length, requestsAfterBrowse, 'sharing asks nothing of Xiaohongshu');
    assert.deepEqual(sends().at(-1), { action: 'send_group_msg', args: { group_id: 100, message: [{ type: 'text', data: { text: link } }] } });
    const action = f.store.actions().find(item => item.id === shared.actionId)!;
    assert.equal(action.kind, 'plugin:xiaohongshu:share');
    assert.equal(action.conversation, 'qq:900:group:100');
    assert.equal(f.store.sentMessage(-101, { platform: 'qq', accountId: '900' }), true);

    // A note URL that carries its token is shared with that token.
    const privateShare = await run('xhs_share', { id: `https://www.xiaohongshu.com/explore/${note}?xsec_token=from-link`, user_id: 7 });
    assert.equal(privateShare.url, xiaohongshuShareLink(note, 'from-link'));
    assert.equal(f.store.actions().find(item => item.id === privateShare.actionId)?.conversation, 'qq:900:private:7');

    // A lost receipt leaves an unknown outcome, and the share is not sent again.
    loseSend = true;
    await assert.rejects(run('xhs_share', { id: note, group_id: 200 }), /"outcome":"unknown"/);
    const sendsBeforeRetry = sends().length;
    await assert.rejects(run('xhs_share', { id: note, group_id: 200 }), /"reused":true/);
    assert.equal(sends().length, sendsBeforeRetry);
    loseSend = false;

    await assert.rejects(run('xhs_share', { id: note, group_id: 100, user_id: 7 }), /exactly one/);
    // A valid xhslink.com short link resolves safely and carries its resolved token + xsec_source into the shared link.
    const shortShare = await run('xhs_share', { id: 'https://xhslink.com/a/abc', user_id: 9 });
    assert.equal(shortShare.url, xiaohongshuShareLink(note, 'short-link-token', 'app_share'));
    assert.equal(new Headers(transport.requests.find(r => r.url.hostname === 'xhslink.com')!.init?.headers).get('authorization'), null);
    f.cfg.adapters[0]!.tools = { allow: '*', deny: ['send_private_msg'] };
    assert.ok(tool('xhs_share'));
    await assert.rejects(run('xhs_share', { id: note, user_id: 8 }), /send_private_msg/);
    f.cfg.adapters[0]!.tools = { allow: '*', deny: ['send_private_msg', 'send_group_msg'] };
    assert.ok(!tool('xhs_share'));
    assert.ok(!activities().some(item => item.tools.includes('xhs_share')));
  } finally { f.store.close(); }
});

test('the Xiaohongshu share link carries the access token and where it came from', () => {
  assert.equal(xiaohongshuShareLink(note, 'AB+c/d='), `https://www.xiaohongshu.com/discovery/item/${note}?source=webshare&xhsshare=pc_web&xsec_token=AB%2Bc%2Fd%3D&xsec_source=pc_share`);
  assert.deepEqual(xiaohongshuReference(xiaohongshuShareLink(note, 'AB+c/d=')), { id: note, token: 'AB+c/d=', source: 'pc_share' });
  assert.deepEqual(xiaohongshuReference('http://xhslink.com/a/abc'), { short: 'https://xhslink.com/a/abc' });
});

test('Xiaohongshu resolves xhslink.com short links safely, caches token/source, and rejects unsafe redirects', async t => {
  fastClock(t);
  const transport = xhsTransport();
  transport.state.shortLinkMode = 'multihop';
  const h = await harness(t, 'xiaohongshu', transport.fetcher);
  try {
    const read = await h.run('xhs_read', { input: 'http://xhslink.com/a/abc' });
    assert.equal(read.result.id, note);
    assert.equal(read.result.title, 'Cloud painting');
    const shortRequests = transport.requests.filter(r => r.url.hostname === 'xhslink.com');
    assert.equal(shortRequests.length, 2);
    for (const req of shortRequests) {
      assert.equal(new Headers(req.init?.headers).get('authorization'), null, 'service token must never go to short-link host');
      assert.equal(new Headers(req.init?.headers).get('cookie'), null);
      assert.equal(req.init?.redirect, 'manual');
    }
    const detail = transport.requests.find(r => r.url.pathname.endsWith('/detail'))!;
    assert.deepEqual(JSON.parse(String(detail.init?.body)), { feed_id: note, xsec_token: 'short-link-token', load_all_comments: false });
    // Cached token lets a follow-up xhs_read by bare note ID succeed without exposing the token in xhs_history.
    assert.ok(!JSON.stringify(await h.run('xhs_history')).includes('short-link-token'));
    const reread = await h.run('xhs_read', { input: note });
    assert.equal(reread.result.id, note);

    // Unsafe redirect chains fail cleanly without forwarding requests to non-allowed/private hosts.
    for (const [mode, pattern] of [
      ['evil', /unsupported host/],
      ['private', /unsupported host/],
      ['loop', /loop/],
      ['too-many', /redirect limit/],
      ['non-note', /did not resolve/],
      ['no-location', /did not resolve/],
    ] as const) {
      transport.state.shortLinkMode = mode;
      await assert.rejects(h.run('xhs_read', { input: 'https://xhslink.com/a/test' }), pattern);
    }
    assert.ok(!transport.requests.some(r => r.url.hostname === 'evil.example'));
    assert.ok(!transport.requests.some(r => r.url.pathname === '/api/v1/login/status' && r.url.port === '18060' && new Headers(r.init?.headers).get('authorization') === null));
    assert.throws(() => xiaohongshuReference('https://xhslink.com/a/../secret'), /Invalid xhslink/);
  } finally { h.store.close(); }
});

test('Bilibili bili_following reads subscriptions feed with cursor pagination and requires login', async t => {
  fastClock(t);
  const transport = biliTransport();
  const h = await harness(t, 'bilibili', transport.fetcher);
  try {
    const first = await h.run('bili_following');
    assert.equal(first.result.mode, 'following');
    assert.equal(first.result.more, true);
    assert.equal(first.result.nextOffset, '999001');
    assert.equal(first.result.items.length, 1, 'non-video dynamic items are skipped');
    assert.equal(first.result.items[0].id, video);
    assert.equal(first.result.items[0].author, 'Painter');
    assert.equal(first.result.items[0].durationSeconds, 435);
    assert.equal(first.result.items[0].cover, 'https://i0.hdslb.com/cover.jpg');
    assert.equal(first.result.items[0].publishedLabel, '2小时前');
    assert.equal(h.store.event(first.sourceId)?.kind, 'plugin:bilibili:discovery');
    assert.ok(h.thought.sources.has(first.sourceId));

    // Pagination passes offset cleanly and populates local history so items can be liked/kept immediately.
    const second = await h.run('bili_following', { offset: first.result.nextOffset });
    assert.equal(second.result.more, false);
    assert.equal(second.result.nextOffset, null);
    assert.equal(second.result.items[0].id, 'BV1yy411c7mE');
    const history = await h.run('bili_history');
    assert.ok(history.items.some((item: any) => item.id === 'BV1yy411c7mE'));

    // Expired login reports actionable -101 error.
    transport.state.loggedIn = false;
    await assert.rejects(h.run('bili_following'), /login required/);
  } finally { h.store.close(); }

  // Missing SESSDATA fails before issuing any network request.
  const guestTransport = biliTransport();
  const guest = await harness(t, 'bilibili', guestTransport.fetcher, undefined, {}, '');
  try {
    await assert.rejects(guest.run('bili_following'), /SESSDATA/);
    assert.equal(guestTransport.requests.length, 0);
  } finally { guest.store.close(); }
});
