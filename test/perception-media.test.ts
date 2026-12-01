import test from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { fauxAssistantMessage as answer } from '@earendil-works/pi-ai';
import { prepareModelImage, sampleAnimationFrames } from '../src/image.js';
import { formatQqJsonCardSummary, parseQqJsonCard, snowlumaMessageParts } from '../src/apps/snowluma/display.js';
import { formatForwardMessages, snowlumaChatRecordFormatter } from '../src/apps/snowluma/record.js';
import { CHAT_TEXT_FILE_CHUNK_CHARS, MAX_CHAT_TEXT_FILE_BYTES, qqFileKind } from '../src/apps/snowluma/files.js';
import { createSnowlumaApp } from '../src/apps/snowluma/index.js';
import { AppHost } from '../src/app-host.js';
import { createTools, forReview, isLookup } from '../src/tools.js';
import { resolveEventImage, urlsIn, type ThoughtContext } from '../src/tool-runtime.js';
import { ChatRecord } from '../src/record.js';
import { Store } from '../src/store.js';
import type { SocialAdapter } from '../src/platform.js';
import { config, fixture, makeTestAppInstance, qqEvent } from './helpers.js';

/** Build an animated GIF or WebP whose frames each have a distinct solid RGB color. */
async function animatedColors(format: 'gif' | 'webp', width: number, height: number, colors: readonly [number, number, number][]): Promise<Buffer> {
  const buf = Buffer.alloc(width * height * colors.length * 4);
  for (let p = 0; p < colors.length; p++) {
    const [r, g, b] = colors[p]!;
    for (let i = 0; i < width * height; i++) {
      const off = (p * width * height + i) * 4;
      buf[off] = r; buf[off + 1] = g; buf[off + 2] = b; buf[off + 3] = 255;
    }
  }
  const base = sharp(buf, { raw: { width, height: height * colors.length, channels: 4, pageHeight: height } });
  return format === 'gif' ? base.gif().toBuffer() : base.webp().toBuffer();
}

test('sampleAnimationFrames picks evenly spaced indices and grid layouts across frame counts', () => {
  assert.deepEqual(sampleAnimationFrames(1), { indices: [0], cols: 1, rows: 1 });
  assert.deepEqual(sampleAnimationFrames(2), { indices: [0, 1], cols: 2, rows: 1 });
  assert.deepEqual(sampleAnimationFrames(3), { indices: [0, 1, 2], cols: 3, rows: 1 });
  assert.deepEqual(sampleAnimationFrames(4), { indices: [0, 1, 2, 3], cols: 2, rows: 2 });
  assert.deepEqual(sampleAnimationFrames(5), { indices: [0, 1, 3, 4], cols: 2, rows: 2 });
  assert.deepEqual(sampleAnimationFrames(6), { indices: [0, 2, 3, 5], cols: 2, rows: 2 });
  assert.deepEqual(sampleAnimationFrames(7), { indices: [0, 1, 2, 4, 5, 6], cols: 3, rows: 2 });
  const twenty = sampleAnimationFrames(20);
  assert.equal(twenty.cols, 3); assert.equal(twenty.rows, 2);
  assert.equal(twenty.indices.length, 6);
  assert.equal(twenty.indices[0], 0);
  assert.equal(twenty.indices.at(-1), 19);
});

test('prepareModelImage renders animated GIFs and WebPs into multi-frame contact sheets within limits without mutating originals', async () => {
  const gifColors: [number, number, number][] = [[230, 30, 30], [30, 220, 30], [30, 60, 230], [240, 220, 30]];
  const gif = await animatedColors('gif', 120, 90, gifColors);
  const originalCopy = Buffer.from(gif);

  const sheet = await prepareModelImage(gif, 'image/gif');
  assert.deepEqual(gif, originalCopy, 'original animated bytes remain untouched');
  assert.equal(sheet.resized, true);
  assert.equal(sheet.mimeType, 'image/jpeg');
  const meta = await sharp(sheet.data).metadata();
  assert.equal(meta.pages ?? 1, 1);
  // 2x2 grid of 120x90 tiles + gutters + header must be clearly larger than a single 120x90 frame.
  assert.ok((meta.width ?? 0) >= 240 && (meta.height ?? 0) >= 180);

  // Verify the 4 quadrants contain distinct red, green, blue, and yellow sampled frames in reading order.
  const { data: raw, info } = await sharp(sheet.data).raw().toBuffer({ resolveWithObject: true });
  const sampleAt = (xFrac: number, yFrac: number) => {
    const x = Math.floor(info.width * xFrac);
    const y = Math.floor(info.height * yFrac);
    const off = (y * info.width + x) * info.channels;
    return [raw[off]!, raw[off + 1]!, raw[off + 2]!] as const;
  };
  const [tlR, tlG, tlB] = sampleAt(0.28, 0.36); // frame 1: red
  const [trR, trG, trB] = sampleAt(0.78, 0.36); // frame 2: green
  const [blR, blG, blB] = sampleAt(0.28, 0.80); // frame 3: blue
  const [brR, brG, brB] = sampleAt(0.78, 0.80); // frame 4: yellow
  assert.ok(tlR > 180 && tlG < 90 && tlB < 90, `top-left should be red, got ${tlR},${tlG},${tlB}`);
  assert.ok(trG > 170 && trR < 90 && trB < 90, `top-right should be green, got ${trR},${trG},${trB}`);
  assert.ok(blB > 180 && blR < 90 && blG < 110, `bottom-left should be blue, got ${blR},${blG},${blB}`);
  assert.ok(brR > 190 && brG > 180 && brB < 90, `bottom-right should be yellow, got ${brR},${brG},${brB}`);

  // Animated 10-frame WebP produces a 3x2 contact sheet respecting tight model limits.
  const webpColors: [number, number, number][] = [
    [240, 20, 20], [180, 120, 20], [20, 220, 20], [20, 200, 200], [20, 40, 240],
    [160, 30, 220], [230, 40, 160], [240, 230, 30], [100, 200, 120], [40, 180, 240],
  ];
  const webp = await animatedColors('webp', 240, 180, webpColors);
  const constrained = await prepareModelImage(webp, 'image/webp', {
    inputLimits: { images: { resize: { maxWidth: 320, maxHeight: 240, maxBytes: 25_000 } } },
  });
  assert.equal(constrained.resized, true);
  assert.equal(constrained.mimeType, 'image/jpeg');
  assert.ok(constrained.data.byteLength <= 25_000);
  const webpMeta = await sharp(constrained.data).metadata();
  assert.equal(webpMeta.pages ?? 1, 1);
  assert.ok((webpMeta.width ?? 0) <= 320 && (webpMeta.height ?? 0) <= 240);
  // 3x2 grid should be wider than tall for 4:3 tiles.
  assert.ok((webpMeta.width ?? 0) > (webpMeta.height ?? 0));
});

test('parseQqJsonCard parses common QQ Ark/JSON cards, sanitizes URLs, truncates safely, and renders cleanly', () => {
  // Bilibili mini-app (meta.detail_1 with bare-host preview URL)
  const bili = parseQqJsonCard(JSON.stringify({
    app: 'com.tencent.miniapp_01',
    desc: 'QQ小程序',
    prompt: '[QQ小程序]哔哩哔哩',
    meta: {
      detail_1: {
        title: '哔哩哔哩',
        desc: '【4K】雨夜窗边白噪音 — 助眠放松',
        qqdocurl: 'https://b23.tv/rain4k?share_source=copy_web',
        preview: 'i0.hdslb.com/bfs/archive/rain-cover.jpg',
        icon: 'https://open.gtimg.cn/bili-icon.png',
      },
    },
  }))!;
  assert.equal(bili.source, '哔哩哔哩');
  assert.equal(bili.title, '【4K】雨夜窗边白噪音 — 助眠放松');
  assert.equal(bili.url, 'https://b23.tv/rain4k?share_source=copy_web');
  assert.equal(bili.previewUrl, 'https://i0.hdslb.com/bfs/archive/rain-cover.jpg');
  assert.equal(formatQqJsonCardSummary(bili), '哔哩哔哩: 【4K】雨夜窗边白噪音 — 助眠放松 | https://b23.tv/rain4k?share_source=copy_web');

  // WeChat / web article card (meta.news)
  const news = parseQqJsonCard(JSON.stringify({
    app: 'com.tencent.structmsg',
    desc: '新闻',
    prompt: '[分享]深入理解事件循环',
    meta: {
      news: {
        tag: '微信公众号',
        title: '深入理解事件循环',
        desc: '从微任务队列到定时器调度一文讲透',
        jumpUrl: 'https://mp.weixin.qq.com/s/eventloop',
        preview: '//mmbiz.qpic.cn/mmbiz_jpg/cover/0',
      },
    },
  }))!;
  assert.equal(news.source, '微信公众号');
  assert.equal(news.title, '深入理解事件循环');
  assert.equal(news.description, '从微任务队列到定时器调度一文讲透');
  assert.equal(news.url, 'https://mp.weixin.qq.com/s/eventloop');
  assert.equal(news.previewUrl, 'https://mmbiz.qpic.cn/mmbiz_jpg/cover/0');

  // Music card (meta.music with musicUrl fallback)
  const music = parseQqJsonCard(JSON.stringify({
    app: 'com.tencent.structmsg',
    meta: {
      music: {
        tag: '网易云音乐',
        title: '夜航星',
        desc: '不才 / 三体',
        musicUrl: 'https://music.163.com/song/media/outer/url?id=123.mp3',
        preview: 'https://p1.music.126.net/cover.jpg',
      },
    },
  }))!;
  assert.equal(music.source, '网易云音乐');
  assert.equal(music.title, '夜航星');
  assert.equal(music.description, '不才 / 三体');
  assert.equal(music.url, 'https://music.163.com/song/media/outer/url?id=123.mp3');
  assert.equal(music.previewUrl, 'https://p1.music.126.net/cover.jpg');

  // Contact recommendation card (meta.contact)
  const contact = parseQqJsonCard(JSON.stringify({
    meta: { contact: { tag: '推荐好友', nickname: '林夏', contact: 'QQ号: 123456', avatar: 'https://q1.qlogo.cn/g?b=qq&nk=123456&s=100' } },
  }))!;
  assert.equal(formatQqJsonCardSummary(contact), '推荐好友: 林夏 — QQ号: 123456');
  assert.equal(contact.previewUrl, 'https://q1.qlogo.cn/g?b=qq&nk=123456&s=100');

  // Multimsg forwarded card (meta.detail with news array + resid)
  const multi = parseQqJsonCard(JSON.stringify({
    app: 'com.tencent.multimsg',
    meta: { detail: { source: '群聊的聊天记录', summary: '查看3条转发消息', resid: 'res-abc', news: [{ text: 'A: 早上好' }, { text: 'B: 喝咖啡吗' }] } },
  }))!;
  assert.equal(multi.forwardId, 'res-abc');
  assert.match(formatQqJsonCardSummary(multi), /群聊的聊天记录: 查看3条转发消息 — A: 早上好 \/ B: 喝咖啡吗/);

  // Unsafe schemes and oversized bloat are rejected / truncated cleanly.
  const unsafe = parseQqJsonCard(JSON.stringify({
    meta: {
      news: {
        title: 'A'.repeat(400),
        desc: 'B'.repeat(400),
        jumpUrl: 'javascript:alert(1)',
        preview: 'file:///etc/passwd',
        icon: 'https://user:pass@example.com/icon.png',
      },
    },
  }))!;
  assert.equal(unsafe.url, undefined);
  assert.equal(unsafe.previewUrl, undefined);
  assert.ok((unsafe.title?.length ?? 0) <= 120);
  assert.ok((unsafe.description?.length ?? 0) <= 160);

  // Prompt-only fallback and malformed JSON stay backwards-compatible.
  assert.equal(formatQqJsonCardSummary(parseQqJsonCard(JSON.stringify({ prompt: '[分享]简单提示' }))!), '[分享]简单提示');
  assert.equal(parseQqJsonCard('{not-json'), undefined);

  // Display projection surfaces card summary and safe preview URL.
  const parts = snowlumaMessageParts([{
    type: 'json',
    data: { data: JSON.stringify({ meta: { news: { tag: '小红书', title: '秋日穿搭', jumpUrl: 'https://www.xiaohongshu.com/explore/1', pic: 'https://sns-img.xhscdn.com/cover.jpg' } } }) },
  }]);
  assert.deepEqual(parts, [{
    kind: 'card',
    text: '小红书: 秋日穿搭 | https://www.xiaohongshu.com/explore/1',
    url: 'https://sns-img.xhscdn.com/cover.jpg',
  }]);
});

test('QQ card preview images are numbered with message images, inspectable via view_event_image, and SSRF-protected', async () => {
  const cfg = config();
  const accountId = cfg.apps.qq_main!.accountId!;
  const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: { r: 20, g: 120, b: 220 } } }).png().toBuffer();
  const fetched: string[] = [];
  const store = new Store(':memory:');
  const host = new AppHost();
  const plugin = makeTestAppInstance(
    createSnowlumaApp({
      store,
      social: { execute: async () => ({}) },
      fetchUrl: async url => {
        fetched.push(url);
        return { data: png, type: 'image/png', url };
      },
    }),
    { instanceId: 'qq_main', account: { platform: 'qq', accountId }, settings: cfg.apps.qq_main!.settings, store, host },
  );
  host.install([plugin]);
  try {
    const biliCard = JSON.stringify({
      app: 'com.tencent.miniapp_01',
      meta: { detail_1: { title: '哔哩哔哩', desc: '夜空延时摄影', qqdocurl: 'https://b23.tv/sky', preview: 'i0.hdslb.com/bfs/sky.png' } },
    });
    const ev = store.receive(qqEvent({
      key: 'qq:card:preview',
      kind: 'message',
      at: Date.now(),
      text: '[json]',
      groupId: 100,
      actorId: 7,
      payload: {
        message_id: 90,
        message: [
          { type: 'image', data: { url: 'https://multimedia.nt.qq.com.cn/chat0.png', summary: '' } },
          { type: 'json', data: { data: biliCard } },
        ],
      },
    }, store))!;

    // Chat record observation numbers image 0 (regular image) and image 1 (card preview).
    const session = snowlumaChatRecordFormatter.create({
      store,
      conversation: ev.source!.conversation!,
      identity: { platform: 'qq', accountId, type: 'group', id: '100' },
      faces: {},
      observed: { limit: 500 },
    });
    const line = session.render([ev], []).lines.join('\n');
    assert.match(line, /\[image 0\]\[card 哔哩哔哩: 夜空延时摄影 \| https:\/\/b23\.tv\/sky, image 1\]/);

    // Non-observed chat record still shows rich card summary without observation image numbering.
    const recordText = new ChatRecord(store, ev.source!.conversation!, {}, undefined, undefined, [snowlumaChatRecordFormatter]).span(ev.at - 1000, ev.at + 1000, 2000).text;
    assert.match(recordText, /\[card 哔哩哔哩: 夜空延时摄影 \| https:\/\/b23\.tv\/sky\]/);
    assert.doesNotMatch(recordText, /, image 1/);

    // Plugin images: regular image autoViews, card preview is on-demand (autoView: false) at index 1.
    const images = host.images(ev);
    assert.equal(images.length, 2);
    assert.equal(images[0]!.autoView, true);
    assert.equal(images[1]!.autoView, false);
    const resolved = resolveEventImage(store, host, { id: ev.id, index: 1 });
    assert.deepEqual(await resolved.load(), { data: png, mimeType: 'image/png' });
    assert.deepEqual(fetched, ['https://i0.hdslb.com/bfs/sky.png']);

    // JSON-escaped \/ URLs inside raw card payloads are also extracted by urlsIn for view_event_image({ id, url }).
    const escapedEvent = store.receive(qqEvent({
      key: 'qq:card:escaped',
      kind: 'message',
      at: Date.now(),
      text: '[json]',
      groupId: 100,
      actorId: 7,
      payload: { message: [{ type: 'json', data: { data: '{"meta":{"news":{"preview":"https:\\/\\/cdn.example.com\\/thumb.png"}}}' } }] },
    }, store))!;
    assert.ok(urlsIn(escapedEvent.payload).has('https://cdn.example.com/thumb.png'));

    // Default publicFetch SSRF protection blocks localhost/private card preview URLs.
    const defaultHost = new AppHost();
    defaultHost.install([makeTestAppInstance(
      createSnowlumaApp({ store, social: { execute: async () => ({}) } }),
      { instanceId: 'qq_main', account: { platform: 'qq', accountId }, settings: cfg.apps.qq_main!.settings, store, host: defaultHost },
    )]);
    const ssrfEvent = store.receive(qqEvent({
      key: 'qq:card:ssrf',
      kind: 'message',
      at: Date.now(),
      text: '[json]',
      groupId: 100,
      actorId: 7,
      payload: { message: [{ type: 'json', data: { data: JSON.stringify({ meta: { news: { title: 'Internal', preview: 'http://127.0.0.1:8080/secret.png' } } }) } }] },
    }, store))!;
    const ssrfResolved = resolveEventImage(store, defaultHost, { id: ssrfEvent.id, index: 0 });
    await assert.rejects(ssrfResolved.load(), /local, private network, or reserved addresses/);
  } finally { store.close(); }
});

test('formatForwardMessages handles truncation and empty results cleanly', () => {
  assert.equal(formatForwardMessages({ messages: [] }), undefined);
  assert.equal(formatForwardMessages({}), undefined);
  const many = {
    messages: Array.from({ length: 80 }, (_, idx) => ({
      user_id: 100 + idx,
      time: 1764500000 + idx * 10,
      sender: { nickname: `User${idx}` },
      message: [{ type: 'text', data: { text: `Message ${idx}` } }],
    })),
  };
  const formatted = formatForwardMessages(many)!;
  assert.match(formatted, /^Forwarded chat \(80 messages, times \+08:00\):/);
  assert.match(formatted, /additional forwarded lines omitted; inspect sourceId with read_event/);
});

test('UTF-8 text/code extensions are recognized in file lines without disturbing image or media indices', async () => {
  const required = [
    '.txt', '.md', '.json', '.csv', '.tsv', '.yaml', '.yml', '.xml', '.log', '.ini', '.toml',
    '.ts', '.js', '.mjs', '.py', '.rs', '.go', '.java', '.c', '.cpp', '.h', '.sh', '.sql', '.html', '.css',
  ];
  for (const ext of required) {
    assert.equal(qqFileKind(`sample${ext}`)?.kind, 'text', `expected ${ext} to be recognized as text`);
    assert.equal(qqFileKind(`SAMPLE${ext.toUpperCase()}`)?.kind, 'text', `expected uppercase ${ext} to be recognized as text`);
  }
  assert.equal(qqFileKind('archive.zip'), undefined);
  assert.equal(qqFileKind('paper.pdf')?.kind, 'document');
  assert.equal(qqFileKind('photo.png')?.kind, 'image');

  const f = fixture();
  try {
    const file = (name: string) => ({ type: 'file', data: { file: name, name, file_id: name, id: name, file_size: 200, size: 200, url: '', file_hash: '' } });
    const ev = f.store.receive(qqEvent({
      key: 'qq:text-file-line',
      kind: 'message',
      at: Date.now(),
      text: 'files',
      groupId: 100,
      actorId: 7,
      payload: { message: [file('notes.md'), file('photo.png'), file('paper.pdf'), file('main.ts'), file('clip.mp4')] },
    }, f.store))!;
    // Text files do not enter plugin.media or plugin.images.
    assert.deepEqual(f.plugins.media(ev).map(item => item.kind), ['document', 'video']);
    assert.equal(f.plugins.images(ev).length, 1);

    let obs = '';
    f.faux.setResponses([context => { obs = JSON.stringify(context.messages); return answer('Quiet'); }]);
    await f.brain.run(f.store.claim(10)!);
    assert.match(obs, /\[file notes\.md, text\]\[file photo\.png, image 0\]\[file paper\.pdf, document 0\]\[file main\.ts, text\]\[file clip\.mp4, video 1\]/);
  } finally { f.store.close(); }
});

test('read_chat_file reads group/private UTF-8 files in chunks, records provenance, is review-allowed, and rejects binary/oversized/SSRF inputs', async () => {
  const cfg = config();
  const accountId = cfg.apps.qq_main!.accountId!;
  const store = new Store(':memory:');
  const asked: { action: string; args: Record<string, unknown> }[] = [];
  const filesByUrl = new Map<string, Buffer>();
  const adapter: SocialAdapter = {
    execute: async (action, args) => {
      asked.push({ action, args });
      if (action === 'get_group_file_url') return { url: `https://files.example/group/${args.file_id}` };
      if (action === 'get_private_file_url') return { url: `https://files.example/private/${args.file_id}` };
      return {};
    },
  };
  const host = new AppHost();
  host.install([makeTestAppInstance(
    createSnowlumaApp({
      store,
      social: adapter,
      fetchUrl: async (url, options) => {
        const data = filesByUrl.get(url);
        if (!data) throw new Error('HTTP 404');
        if (data.byteLength > options.maxBytes) throw new Error('The response exceeds the size limit.');
        return { data, type: 'application/octet-stream', url };
      },
    }),
    { instanceId: 'qq_main', account: { platform: 'qq', accountId }, settings: cfg.apps.qq_main!.settings, store, host },
  )]);
  const thought: ThoughtContext = { generation: store.settings().generation, sources: new Set(), triggers: new Set(), lifeOnly: false };
  const tools = createTools(cfg, store, () => thought, undefined, host);
  const reviewTools = forReview(tools);
  const readFile = tools.current().find(tool => tool.name === 'qq_main__read_chat_file')!;
  const jsonOf = (result: any) => JSON.parse(result.content[0].text);

  try {
    assert.ok(readFile, 'read_chat_file is exposed under account prefix');
    assert.ok(reviewTools.current().some(tool => tool.name === 'qq_main__read_chat_file'), 'read_chat_file is review-allowed');
    assert.equal(isLookup(tools, 'qq_main__read_chat_file'), true, 'read_chat_file counts as a read-only lookup');

    // Group file with BOM + multi-chunk UTF-8 content + busid forwarding
    const longContent = `\uFEFF# Notes\n${'你好世界 line\n'.repeat(1000)}`;
    filesByUrl.set('https://files.example/group/f-notes', Buffer.from(longContent, 'utf8'));
    const groupEvent = store.receive(qqEvent({
      key: 'qq:grp:notes',
      kind: 'message',
      at: Date.now(),
      text: '[file]',
      groupId: 100,
      actorId: 7,
      payload: { message: [{ type: 'file', data: { name: 'notes.md', file_id: 'f-notes', busid: 102, file_size: Buffer.byteLength(longContent) } }] },
    }, store))!;

    const first = jsonOf(await readFile.execute('r1', { id: groupEvent.id }));
    assert.equal(first.name, 'notes.md');
    assert.equal(first.mimeType, 'text/markdown');
    assert.equal(first.offset, 0);
    assert.equal(first.nextOffset, CHAT_TEXT_FILE_CHUNK_CHARS);
    assert.ok(first.text.startsWith('# Notes\n'), 'UTF-8 BOM is stripped');
    assert.equal(first.text.length, CHAT_TEXT_FILE_CHUNK_CHARS);
    assert.ok(typeof first.sourceId === 'string' && first.sourceId.length > 0);
    assert.ok(thought.sources.has(groupEvent.id));
    assert.ok(thought.sources.has(first.sourceId));
    assert.deepEqual(asked[0], { action: 'get_group_file_url', args: { group_id: 100, file_id: 'f-notes', busid: 102 } });
    assert.equal(store.event(first.sourceId)?.payload.origin, 'external');

    const second = jsonOf(await readFile.execute('r2', { id: groupEvent.id, offset: first.nextOffset }));
    assert.equal(second.offset, CHAT_TEXT_FILE_CHUNK_CHARS);
    assert.equal(second.nextOffset, null);
    assert.equal(first.text + second.text, longContent.slice(1));

    // Private chat file uses get_private_file_url with file_hash
    filesByUrl.set('https://files.example/private/f-py', Buffer.from('print("hi")\n', 'utf8'));
    const privateEvent = store.receive(qqEvent({
      key: 'qq:priv:py',
      kind: 'message',
      at: Date.now(),
      text: '[file]',
      actorId: 7,
      payload: { message: [{ type: 'file', data: { name: 'hello.py', file_id: 'f-py', file_hash: 'HASH123', file_size: 12 } }] },
    }, store))!;
    const py = jsonOf(await readFile.execute('r3', { id: privateEvent.id }));
    assert.equal(py.text, 'print("hi")\n');
    assert.deepEqual(asked.at(-1), { action: 'get_private_file_url', args: { user_id: 7, file_id: 'f-py', file_hash: 'HASH123' } });

    // Rejects NUL bytes / binary payloads and invalid UTF-8
    filesByUrl.set('https://files.example/group/f-nul', Buffer.from([0x68, 0x69, 0x00, 0x21]));
    const nulEvent = store.receive(qqEvent({
      key: 'qq:grp:nul', kind: 'message', at: Date.now(), text: '[file]', groupId: 100, actorId: 7,
      payload: { message: [{ type: 'file', data: { name: 'fake.txt', file_id: 'f-nul', file_size: 4 } }] },
    }, store))!;
    await assert.rejects(readFile.execute('r4', { id: nulEvent.id }), /binary \(contains NUL bytes\)/);

    filesByUrl.set('https://files.example/group/f-badutf8', Buffer.from([0xff, 0xfe, 0x80]));
    const badUtf8Event = store.receive(qqEvent({
      key: 'qq:grp:badutf8', kind: 'message', at: Date.now(), text: '[file]', groupId: 100, actorId: 7,
      payload: { message: [{ type: 'file', data: { name: 'bad.log', file_id: 'f-badutf8', file_size: 3 } }] },
    }, store))!;
    await assert.rejects(readFile.execute('r5', { id: badUtf8Event.id }), /not valid UTF-8 text/);

    // Rejects declared oversized file before fetching, AND actual oversized response exceeding 256 KB
    const countBefore = asked.length;
    const declaredBig = store.receive(qqEvent({
      key: 'qq:grp:declbig', kind: 'message', at: Date.now(), text: '[file]', groupId: 100, actorId: 7,
      payload: { message: [{ type: 'file', data: { name: 'huge.log', file_id: 'f-huge', file_size: MAX_CHAT_TEXT_FILE_BYTES + 1 } }] },
    }, store))!;
    await assert.rejects(readFile.execute('r6', { id: declaredBig.id }), /256 KB/);
    assert.equal(asked.length, countBefore, 'oversized declared file is rejected before asking adapter for URL');

    filesByUrl.set('https://files.example/group/f-sneaky', Buffer.alloc(MAX_CHAT_TEXT_FILE_BYTES + 16, 0x41));
    const sneakyBig = store.receive(qqEvent({
      key: 'qq:grp:sneaky', kind: 'message', at: Date.now(), text: '[file]', groupId: 100, actorId: 7,
      payload: { message: [{ type: 'file', data: { name: 'sneaky.txt', file_id: 'f-sneaky' } }] },
    }, store))!;
    await assert.rejects(readFile.execute('r7', { id: sneakyBig.id }), /exceeds the size limit/);

    // Non-text files give clear guidance
    const pdfEvent = store.receive(qqEvent({
      key: 'qq:grp:pdf', kind: 'message', at: Date.now(), text: '[file]', groupId: 100, actorId: 7,
      payload: { message: [{ type: 'file', data: { name: 'paper.pdf', file_id: 'f-pdf' } }] },
    }, store))!;
    await assert.rejects(readFile.execute('r8', { id: pdfEvent.id }), /use view_event_media instead/);

    // Default publicFetch enforces SSRF protection when falling back to message URL
    const defaultHost = new AppHost();
    defaultHost.install([makeTestAppInstance(
      createSnowlumaApp({ store, social: { execute: async () => { throw new Error('denied'); } } }),
      { instanceId: 'qq_main', account: { platform: 'qq', accountId }, settings: cfg.apps.qq_main!.settings, store, host: defaultHost },
    )]);
    const defaultTools = createTools(cfg, store, () => thought, undefined, defaultHost);
    const defaultReadFile = defaultTools.current().find(tool => tool.name === 'qq_main__read_chat_file')!;
    const ssrfFileEvent = store.receive(qqEvent({
      key: 'qq:grp:ssrf', kind: 'message', at: Date.now(), text: '[file]', groupId: 100, actorId: 7,
      payload: { message: [{ type: 'file', data: { name: 'secret.txt', file_id: 'f-ssrf', url: 'http://127.0.0.1:9999/secret.txt' } }] },
    }, store))!;
    await assert.rejects(defaultReadFile.execute('r9', { id: ssrfFileEvent.id }), /local, private network, or reserved addresses/);
  } finally { store.close(); }
});
