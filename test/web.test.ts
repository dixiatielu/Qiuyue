import { qqEvent } from './helpers.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import dns from 'node:dns/promises';
import { syncBuiltinESMExports } from 'node:module';
import { once } from 'node:events';
import { preferJpeg, publicFetch } from '../src/web.js';
import { WebReader, extractHtmlArticle, webReaderPlugin } from '../src/plugins/web-reader.js';
import { WebSearch } from '../src/plugins/web-search.js';
import { config, fixture } from './helpers.js';

test('Qzone image URLs drop the format selector and keep everything else as written', () => {
  // Synthetic URLs retain Qzone punctuation and parameters without identifying a real account or image.
  const url = 'https://m.qpic.cn/psc?/TEST_ALBUM/SAMPLE*IMAGE!/b&ek=1&kp=1&pt=0&bo=SAMPLE!&t=8&tl=17&vuin=123456789#sce=5-1-1&rf=v1_ht5';
  assert.equal(preferJpeg(url), 'https://m.qpic.cn/psc?/TEST_ALBUM/SAMPLE*IMAGE!/b&ek=1&kp=1&pt=0&bo=SAMPLE!&tl=17&vuin=123456789#sce=5-1-1&rf=v1_ht5');
  assert.equal(preferJpeg('https://a1.qpic.cn/psc?/SAMPLE_B!/c&t=5'), 'https://a1.qpic.cn/psc?/SAMPLE_B!/c');
  assert.equal(preferJpeg('https://a1.qpic.cn/psc?/SAMPLE_B!/c&ek=1&tl=1'), 'https://a1.qpic.cn/psc?/SAMPLE_B!/c&ek=1&tl=1');
  for (const unchanged of ['https://example.com/a.png?t=8', 'https://notqpic.cn/a?t=8', 'https://qpic.cn.example.com/a?t=8', 'base64://aGVsbG8=', 'file:///tmp/a.png', 'not a url'])
    assert.equal(preferJpeg(unchanged), unchanged);
});

test('a redirect to an address that cannot be parsed fails the request, not the process', async t => {
  const locations = ['http://[', 'http://a b/'];
  const server = http.createServer((request, response) => { response.writeHead(302, { Location: locations[Number(request.url!.slice(1))]! }); response.end(); });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const address = server.address(); assert.ok(address && typeof address === 'object');
  const originalRequest = http.request;
  t.mock.method(dns, 'lookup', async () => [{ address: '8.8.8.8', family: 4 }]);
  t.mock.method(http, 'request', (url: URL, options: http.RequestOptions, callback: (response: http.IncomingMessage) => void) => originalRequest(url, {
    ...options, lookup: (_hostname, wanted, done) => { const answer = done as (...values: unknown[]) => void; if (wanted.all) answer(null, [{ address: '127.0.0.1', family: 4 }]); else answer(null, '127.0.0.1', 4); },
  }, callback));
  syncBuiltinESMExports();
  try {
    for (const index of locations.keys()) await assert.rejects(publicFetch(`http://redirect.example:${address.port}/${index}`, { maxBytes: 1000, timeoutMs: 2000 }), /redirect address is not a valid URL/);
  } finally { t.mock.restoreAll(); syncBuiltinESMExports(); server.close(); }
});

test('view_event_image reads an image URL found in a tool result, asking Qzone for JPEG', async t => {
  const requests: string[] = [];
  const server = http.createServer((request, response) => {
    requests.push(request.url!);
    const avif = /[?&]t=8/.test(request.url!);
    response.writeHead(200, { 'Content-Type': avif ? 'image/avif' : 'image/jpeg' }); response.end(avif ? 'avif' : 'jpeg');
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const address = server.address(); assert.ok(address && typeof address === 'object');
  const originalRequest = http.request;
  t.mock.method(dns, 'lookup', async () => [{ address: '8.8.8.8', family: 4 }]);
  t.mock.method(http, 'request', (url: URL, options: http.RequestOptions, callback: (response: http.IncomingMessage) => void) => originalRequest(url, {
    ...options, autoSelectFamily: false, lookup: (_hostname, _options, done) => done(null, '127.0.0.1', 4),
  } as http.RequestOptions, callback));
  syncBuiltinESMExports();
  const f = fixture();
  f.brain.thought.lifeOnly = false;
  const image = `http://m.qpic.cn:${address.port}/psc?/SAMPLE_A!/b&ek=1&t=8&tl=17#sce=5-1-1`;
  const page = `http://m.qpic.cn:${address.port}/psc?/SAMPLE_B!/c&ek=1&tl=1`;
  const feeds = f.store.receive(qqEvent({ key: 'tool:feeds', kind: 'adapter:qq_main:get_qzone_public_feeds', at: Date.now(), text: '{}', payload: { result: { feeds: [{ cell_media: { media_items: [{ image: { default_url: { url: image } } }] }, html: `<img src="${page.replaceAll('&', '&amp;')}">` }] } } }, f.store), true)!;
  const view = f.tools.current().find(tool => tool.name === 'view_event_image')!;
  try {
    const seen = await view.execute('view', { id: feeds.id, url: image });
    assert.deepEqual(seen.content[1], { type: 'image', data: Buffer.from('jpeg').toString('base64'), mimeType: 'image/jpeg' });
    assert.equal(requests[0], '/psc?/SAMPLE_A!/b&ek=1&tl=17');
    assert.match((seen.content[0] as { text: string }).text, new RegExp(`Image ${image.replace(/[?.*+()|[\]\\^$]/g, '\\$&')} from event ${feeds.id}`));
    assert.ok(f.brain.thought.sources.has(feeds.id));
    // An image inside HTML is found whether its &amp; is written decoded or not.
    for (const url of [page, page.replaceAll('&', '&amp;')]) assert.equal((await view.execute('view', { id: feeds.id, url })).content[1]?.type, 'image');
    const count = requests.length;
    await assert.rejects(view.execute('view', { id: feeds.id, url: `http://m.qpic.cn:${address.port}/psc?/SAMPLE_A!/b` }), /does not appear in the event/);
    await assert.rejects(view.execute('view', { id: feeds.id, url: image, index: 0 }), /exactly one of index or url/);
    await assert.rejects(view.execute('view', { id: feeds.id }), /exactly one of index or url/);
    await assert.rejects(view.execute('view', { id: feeds.id, index: 0 }), /does not exist or has no readable URL/);
    assert.equal(requests.length, count);
  } finally {
    f.store.close();
    t.mock.restoreAll(); syncBuiltinESMExports();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

// Keep the real HTTP transport while mapping a public test hostname to a local fixture.
test('DeepSeek search sends authenticated JSON and handles results and failures', async t => {
  let status = 200; let body: unknown = { results: [] }; let redirect = false;
  const requests: { method?: string; url?: string; headers: http.IncomingHttpHeaders; body: unknown }[] = [];
  const server = http.createServer(async (request, response) => {
    let data = ''; for await (const chunk of request) data += chunk;
    requests.push({ method: request.method, url: request.url, headers: request.headers, body: JSON.parse(data) });
    response.writeHead(status, { 'Content-Type': 'application/json', ...(redirect ? { Location: '/other' } : {}) });
    response.end(JSON.stringify(body));
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const address = server.address(); assert.ok(address && typeof address === 'object');
  const originalRequest = http.request;
  t.mock.method(dns, 'lookup', async () => [{ address: '8.8.8.8', family: 4 }]);
  t.mock.method(http, 'request', (url: URL, options: http.RequestOptions, callback: (response: http.IncomingMessage) => void) => originalRequest(url, {
    ...options, autoSelectFamily: false, lookup: (_hostname, _options, done) => done(null, '127.0.0.1', 4),
  } as http.RequestOptions, callback));
  syncBuiltinESMExports();
  const cfg = { ...config().web, enabled: true, searchUrl: `http://search.example:${address.port}/v1/tools/search`, searchKeyEnv: 'TEST_DEEPSEEK_KEY' };
  const oldKey = process.env.TEST_DEEPSEEK_KEY; process.env.TEST_DEEPSEEK_KEY = 'test-key';
  const reader = new WebSearch(cfg);
  try {
    const result = { title: 'Reference', url: 'https://example.com', summary: 'Detailed summary', snippet: 'Short summary' };
    body = { results: [result, { ...result, summary: '' }, ...Array(5).fill(result)] };
    const results = await reader.search('Qiuyue site:example.com');
    assert.equal(results.length, 5);
    assert.deepEqual(results[0], { title: result.title, url: result.url, description: result.summary });
    assert.equal(results[1]!.description, result.snippet);
    assert.deepEqual(requests[0], {
      method: 'POST', url: '/v1/tools/search',
      headers: { ...requests[0]!.headers, authorization: 'Bearer test-key', 'content-type': 'application/json', accept: 'application/json' },
      body: { query: 'Qiuyue site:example.com', count: 5, need_content: false },
    });
    assert.equal((requests[0]!.headers as Record<string, unknown>)['x-subscription-token'], undefined);
    body = { results: [] }; assert.deepEqual(await reader.search('No match'), []);
    body = { web: { results: [] } }; await assert.rejects(reader.search('Invalid format'), /invalid results format/);
    body = { results: [{ title: 'Missing link' }] }; await assert.rejects(reader.search('Invalid format'), /invalid results format/);
    status = 401; await assert.rejects(reader.search('Authentication error'), /HTTP 401/);
    status = 429; await assert.rejects(reader.search('Rate limited'), /HTTP 429/);
    status = 302; redirect = true;
    const count = requests.length; await assert.rejects(reader.search('Redirect'), /cannot redirect/);
    assert.equal(requests.length, count + 1);
    status = 200; redirect = false; body = { results: [] };
    await reader.search('😀'.repeat(128));
    const before = requests.length;
    for (const query of ['', '   ', 'a'.repeat(129), '😀'.repeat(129)]) await assert.rejects(reader.search(query), /128/);
    delete process.env.TEST_DEEPSEEK_KEY;
    await assert.rejects(reader.search('Missing credential'), /search credential.*not configured/);
    assert.equal(requests.length, before);
    await assert.rejects(new WebSearch({ ...cfg, enabled: false }).search('Disabled'), /disabled/);
    process.env.TEST_DEEPSEEK_KEY = 'test-key';
    await assert.rejects(new WebSearch({ ...cfg, maxBytes: 1 }).search('Response too large'), /size limit/);
    await assert.rejects(reader.search('Cancel', AbortSignal.abort()), /abort/i);
  } finally {
    if (oldKey === undefined) delete process.env.TEST_DEEPSEEK_KEY; else process.env.TEST_DEEPSEEK_KEY = oldKey;
    t.mock.restoreAll(); syncBuiltinESMExports();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test('extractHtmlArticle extracts clean Markdown, metadata, and deduplicated public article images', () => {
  const html = `<!doctype html>
  <html>
    <head>
      <title>Cloud Watercolor Tutorial - Sketchbook</title>
      <meta property="og:site_name" content="Sketchbook">
      <meta name="description" content="Learn soft wet-on-wet watercolor clouds.">
    </head>
    <body>
      <nav><a href="/">Home</a><img src="/assets/nav-logo.png" alt="Logo"></nav>
      <article>
        <h1>Cloud Watercolor Tutorial</h1>
        <p class="byline">By Lin Qi</p>
        <p>Start by wetting cold-pressed cotton paper evenly with clean water so soft pigment edges bloom naturally across the sky. Keep enough unpainted paper for bright cloud tops.</p>
        <figure>
          <img src="/images/step-1.jpg" alt="First wash">
          <figcaption>First light wash</figcaption>
        </figure>
        <p>Mix ultramarine blue with a hint of burnt sienna to paint gentle underside shadows while the paper stays damp. Avoid overworking the wash once it starts drying.</p>
        <img data-src="https://cdn.example.com/step-2.png" src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==" alt="Second wash">
        <img src="/images/step-1.jpg" alt="Duplicate">
        <img src="http://127.0.0.1/internal.png" alt="Internal">
        <img src="http://user:pass@cdn.example.com/secret.png" alt="Creds">
        <p>See the <a href="/palettes">palette guide</a> for pigment swatches.</p>
        <script>window.evil = 'must not appear';</script>
      </article>
      <footer>Copyright 2026</footer>
    </body>
  </html>`;

  const extracted = extractHtmlArticle(html, 'https://art.example/guides/clouds');
  assert.equal(extracted.title, 'Cloud Watercolor Tutorial - Sketchbook');
  assert.equal(extracted.byline, 'By Lin Qi');
  assert.equal(extracted.siteName, 'Sketchbook');
  assert.ok(extracted.excerpt);
  assert.match(extracted.text, /wetting cold-pressed cotton paper/);
  assert.match(extracted.text, /\[palette guide\]\(https:\/\/art\.example\/palettes\)/);
  assert.ok(!extracted.text.includes('must not appear'));
  assert.ok(!extracted.text.includes('data:image/gif'));
  assert.ok(!extracted.text.includes('127.0.0.1'));
  assert.ok(!extracted.text.includes('user:pass'));
  assert.deepEqual(extracted.images, [
    'https://art.example/images/step-1.jpg',
    'https://cdn.example.com/step-2.png',
  ]);

  // Short HTML fragments where Readability returns null still fall back cleanly.
  const short = extractHtmlArticle('<p>Quick <strong>status</strong> note with <img src="/ok.png" alt="ok">.</p>', 'https://status.example/now');
  assert.match(short.text, /Quick \*\*status\*\* note/);
  assert.deepEqual(short.images, ['https://status.example/ok.png']);
});

test('WebReader paginates long articles, handles JSON and plain text, preserves SSRF checks, and wires view_event_image', async t => {
  const longParagraph = 'Watercolor pigments settle gently into cotton fibers when the paper is damp. '.repeat(350);
  let route = '/article';
  const server = http.createServer((request, response) => {
    const path = request.url ?? '/';
    if (path === '/article') {
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      response.end(`<!doctype html><html><head><title>Long Essay</title><meta property="og:site_name" content="Studio"></head><body><article><h1>Long Essay</h1><p class="byline">Author A</p><img src="/pic.jpg" alt="Pic"><p>${longParagraph}</p></article></body></html>`);
      return;
    }
    if (path === '/pic.jpg') {
      response.writeHead(200, { 'Content-Type': 'image/jpeg' });
      response.end(Buffer.from('fake-jpeg-bytes'));
      return;
    }
    if (path === '/plain') {
      response.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      response.end('Line one\r\nLine two');
      return;
    }
    if (path === '/data.json') {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ ok: true, count: 3 }));
      return;
    }
    if (path === '/bin') {
      response.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      response.end(Buffer.from([0, 1, 2, 3]));
      return;
    }
    response.writeHead(404);
    response.end();
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const address = server.address(); assert.ok(address && typeof address === 'object');
  const originalRequest = http.request;
  t.mock.method(dns, 'lookup', async () => [{ address: '8.8.8.8', family: 4 }]);
  t.mock.method(http, 'request', (url: URL, options: http.RequestOptions, callback: (response: http.IncomingMessage) => void) => originalRequest(url, {
    ...options, autoSelectFamily: false, lookup: (_hostname, _options, done) => done(null, '127.0.0.1', 4),
  } as http.RequestOptions, callback));
  syncBuiltinESMExports();

  const f = fixture(undefined, undefined, undefined, (_store, cfg) => {
    cfg.web.enabled = true;
    return [webReaderPlugin(cfg)];
  });
  f.brain.thought.lifeOnly = false;
  const reader = new WebReader({ ...config().web, enabled: true });
  const base = `http://essay.example:${address.port}`;
  try {
    // Paginated reading through the registered read_webpage tool + view_event_image verification.
    const readTool = f.tools.current().find(tool => tool.name === 'read_webpage')!;
    const firstRaw = await readTool.execute('read-1', { url: `${base}${route}` });
    const first = JSON.parse((firstRaw.content[0] as { text: string }).text);
    assert.equal(first.result.title, 'Long Essay');
    assert.equal(first.result.siteName, 'Studio');
    assert.equal(first.result.offset, 0);
    assert.equal(first.result.truncated, true);
    assert.equal(first.result.text.length, 20_000);
    assert.equal(first.result.nextOffset, 20_000);
    assert.ok(first.result.totalChars > 20_000);
    assert.deepEqual(first.result.images, [`${base}/pic.jpg`]);
    assert.ok(f.brain.thought.sources.has(first.sourceId));

    const secondRaw = await readTool.execute('read-2', { url: `${base}/article`, offset: first.result.nextOffset });
    const second = JSON.parse((secondRaw.content[0] as { text: string }).text);
    assert.equal(second.result.offset, 20_000);
    assert.equal(second.result.truncated, false);
    assert.equal(second.result.nextOffset, null);
    assert.equal(second.result.text.length, first.result.totalChars - 20_000);

    // Article image URL recorded in the reading event works seamlessly with view_event_image.
    const viewImage = f.tools.current().find(tool => tool.name === 'view_event_image')!;
    const viewed = await viewImage.execute('img-1', { id: first.sourceId, url: `${base}/pic.jpg` });
    assert.deepEqual(viewed.content[1], { type: 'image', data: Buffer.from('fake-jpeg-bytes').toString('base64'), mimeType: 'image/jpeg' });
    await assert.rejects(viewImage.execute('img-bad', { id: first.sourceId, url: `${base}/other.jpg` }), /does not appear in the event/);

    // Plain text, JSON, binary rejection, and invalid offset.
    const plain = await reader.read(`${base}/plain`);
    assert.equal(plain.text, 'Line one\nLine two');
    assert.deepEqual(plain.images, []);
    const jsonPage = await reader.read(`${base}/data.json`);
    assert.deepEqual(JSON.parse(jsonPage.text), { ok: true, count: 3 });
    assert.deepEqual(jsonPage.images, []);
    await assert.rejects(reader.read(`${base}/bin`), /not readable text/);
    await assert.rejects(reader.read(`${base}/plain`, undefined, -1), /non-negative integer/);
    await assert.rejects(reader.read(`http://127.0.0.1:${address.port}/plain`), /local, private network, or reserved/);
  } finally {
    f.store.close();
    t.mock.restoreAll(); syncBuiltinESMExports();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
