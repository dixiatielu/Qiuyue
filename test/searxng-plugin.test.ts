import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PluginHost } from '../src/plugins.js';
import { Store } from '../src/store.js';
import { ToolRuntime, type ThoughtContext } from '../src/tool-runtime.js';
import { loadUserPlugin } from '../src/plugin-loader.js';
import { inspectPluginManifests, pluginCredentialReferences } from '../src/plugin-manifest.js';
import { webSearchPlugin } from '../src/plugins/web-search.js';
import { installPackagedPlugin } from './packaged-plugins.js';
import { config } from './helpers.js';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
function fastClock(t: TestContext) { let now = Date.now(); t.mock.method(Date, 'now', () => now += 2000); }

async function loadSearchPlugin(
  t: TestContext,
  fetcher: typeof fetch,
  settings: Record<string, unknown> = {},
  credential?: string,
  existingStore?: Store,
) {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-searxng-'));
  t.mock.method(globalThis, 'fetch', fetcher);
  const cfg = config();
  cfg.extensions.directory = join(dir, 'plugins');
  cfg.extensions.dataDirectory = join(dir, 'data');
  cfg.extensions.settings.searxng = settings;
  cfg.plugins.searxng = true;
  await installPackagedPlugin(cfg.extensions.directory, 'searxng');
  const store = existingStore ?? new Store(':memory:');
  const loaded = await loadUserPlugin('searxng', cfg, store, name => name === (settings.apiKeyEnv ?? 'SEARXNG_API_KEY') ? credential : undefined, AbortSignal.timeout(5000));
  await loaded.plugin.start?.();
  t.after(async () => {
    await loaded.plugin.stop?.();
    if (!existingStore) store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const thought: ThoughtContext = { generation: store.settings().generation, sources: new Set(), triggers: new Set(), lifeOnly: false };
  const host = new PluginHost([loaded.plugin]);
  const tools = host.bind(new ToolRuntime(cfg, store, () => thought))([]);
  const run = async (args: Record<string, unknown>) => {
    const res = await tools.find(tool => tool.name === 'searxng_search')!.execute('test', args);
    return JSON.parse((res.content[0] as { text: string }).text);
  };
  return { cfg, dir, store, thought, host, tools, loaded, run };
}

test('searxng plugin manifest is opt-in, declares credential reference, and coexists cleanly with built-in web-search', async t => {
  fastClock(t);
  const requests: { url: URL; init?: RequestInit }[] = [];
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    requests.push({ url, init });
    return json({
      results: [
        { title: '<b>Qiuyue</b> Docs', url: 'https://docs.example/qiuyue', content: 'Open &amp; clean summary', engines: ['duckduckgo', 'wikipedia'], publishedDate: '2026-11-01' },
        { title: 'Duplicate', url: 'https://docs.example/qiuyue', content: 'Dup' },
        { title: 'Unsafe', url: 'javascript:alert(1)', content: 'Bad' },
      ],
    });
  }) as typeof fetch;

  const h = await loadSearchPlugin(t, fetcher, { provider: 'searxng', baseUrl: 'http://127.0.0.1:8080/', language: 'zh-CN' }, 'searx-secret');
  const inspected = inspectPluginManifests(h.cfg.extensions.directory);
  assert.equal(inspected.metadata.searxng?.defaultEnabled, false);
  const refs = pluginCredentialReferences(h.cfg.extensions);
  assert.deepEqual(refs, [{ name: 'SEARXNG_API_KEY', plugin: 'searxng' }]);

  // Coexists with built-in web-search without shadowing search_web.
  const combinedHost = new PluginHost([webSearchPlugin({ ...h.cfg, web: { ...h.cfg.web, enabled: true } }), h.loaded.plugin]);
  const combinedTools = combinedHost.bind(new ToolRuntime({ ...h.cfg, web: { ...h.cfg.web, enabled: true } }, h.store, () => h.thought))([]);
  assert.ok(combinedTools.some(tool => tool.name === 'search_web'));
  assert.ok(combinedTools.some(tool => tool.name === 'searxng_search'));
  assert.deepEqual(h.loaded.plugin.reviewTools ?? [], [], 'search plugin is not exposed to memory review');

  const out = await h.run({ query: 'Qiuyue', page: 2, category: 'it', timeRange: 'week', count: 5 });
  assert.equal(out.result.provider, 'searxng');
  assert.equal(out.result.page, 2);
  assert.equal(out.result.count, 1);
  assert.deepEqual(out.result.results[0], {
    title: 'Qiuyue Docs',
    url: 'https://docs.example/qiuyue',
    description: 'Open & clean summary',
    engine: 'duckduckgo, wikipedia',
    publishedDate: '2026-11-01',
  });
  assert.equal(h.store.event(out.sourceId)?.kind, 'plugin:searxng:search');
  assert.ok(h.thought.sources.has(out.sourceId));
  assert.equal(requests[0]!.url.origin, 'http://127.0.0.1:8080');
  assert.equal(requests[0]!.url.pathname, '/search');
  assert.equal(requests[0]!.url.searchParams.get('format'), 'json');
  assert.equal(requests[0]!.url.searchParams.get('pageno'), '2');
  assert.equal(requests[0]!.url.searchParams.get('categories'), 'it');
  assert.equal(requests[0]!.url.searchParams.get('time_range'), 'week');
  assert.equal(requests[0]!.url.searchParams.get('language'), 'zh-CN');
  assert.equal(requests[0]!.init?.redirect, 'manual');
  assert.equal(new Headers(requests[0]!.init?.headers).get('authorization'), 'Bearer searx-secret');
  assert.ok(!JSON.stringify(out).includes('searx-secret'));
});

test('searxng plugin supports tavily, bocha, and brave presets with strict auth and guardrails', async t => {
  fastClock(t);
  const calls: { url: URL; init?: RequestInit }[] = [];
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    calls.push({ url, init });
    if (url.hostname === 'api.tavily.com') {
      return json({ results: [{ title: 'Tavily hit', url: 'https://tavily.example/a', content: 'Snippet A', published_date: '2026-11-20' }] });
    }
    if (url.hostname === 'api.bochaai.com') {
      return json({ data: { webPages: { value: [{ name: 'Bocha hit', url: 'https://bocha.example/b', summary: 'Summary B', snippet: 'Short B', siteName: 'BochaSite', datePublished: '2026-11-21' }] } } });
    }
    if (url.hostname === 'api.search.brave.com') {
      return json({ web: { results: [{ title: 'Brave hit', url: 'https://brave.example/c', description: 'Desc C', meta_url: { hostname: 'brave.example' }, page_age: '2026-11-22' }] } });
    }
    throw new Error(`Unexpected host ${url.hostname}`);
  }) as typeof fetch;

  // Tavily
  const tavily = await loadSearchPlugin(t, fetcher, { provider: 'tavily', apiKeyEnv: 'TAVILY_API_KEY' }, 'tvly-key');
  const tOut = await tavily.run({ query: 'watercolor', category: 'news', timeRange: 'month', count: 3 });
  assert.equal(tOut.result.provider, 'tavily');
  assert.equal(tOut.result.results[0].title, 'Tavily hit');
  const tReq = calls.at(-1)!;
  assert.equal(tReq.url.href, 'https://api.tavily.com/search');
  assert.equal(new Headers(tReq.init?.headers).get('authorization'), 'Bearer tvly-key');
  assert.deepEqual(JSON.parse(String(tReq.init?.body)), { query: 'watercolor', max_results: 3, search_depth: 'basic', include_answer: false, topic: 'news', time_range: 'month' });

  // Bocha
  const bocha = await loadSearchPlugin(t, fetcher, { provider: 'bocha', apiKeyEnv: 'BOCHA_API_KEY' }, 'bocha-key');
  const bOut = await bocha.run({ query: '油画', timeRange: 'day', count: 4 });
  assert.equal(bOut.result.provider, 'bocha');
  assert.equal(bOut.result.results[0].description, 'Summary B');
  assert.equal(bOut.result.results[0].siteName, 'BochaSite');
  const bReq = calls.at(-1)!;
  assert.equal(bReq.url.href, 'https://api.bochaai.com/v1/web-search');
  assert.deepEqual(JSON.parse(String(bReq.init?.body)), { query: '油画', count: 4, summary: true, freshness: 'oneDay' });

  // Brave (en-US -> en, zh-CN -> zh-hans, zh-TW -> zh-hant)
  const brave = await loadSearchPlugin(t, fetcher, { provider: 'brave', apiKeyEnv: 'BRAVE_API_KEY', language: 'en-US' }, 'brave-key');
  const brOut = await brave.run({ query: 'synth', timeRange: 'year', count: 2 });
  assert.equal(brOut.result.provider, 'brave');
  assert.equal(brOut.result.results[0].siteName, 'brave.example');
  const brReq = calls.at(-1)!;
  assert.equal(brReq.url.hostname, 'api.search.brave.com');
  assert.equal(brReq.url.searchParams.get('freshness'), 'py');
  assert.equal(brReq.url.searchParams.get('search_lang'), 'en');
  assert.equal(new Headers(brReq.init?.headers).get('x-subscription-token'), 'brave-key');

  const braveZhCn = await loadSearchPlugin(t, fetcher, { provider: 'brave', apiKeyEnv: 'BRAVE_API_KEY', language: 'zh-CN' }, 'brave-key');
  await braveZhCn.run({ query: '秋月' });
  assert.equal(calls.at(-1)!.url.searchParams.get('search_lang'), 'zh-hans');

  const braveZhTw = await loadSearchPlugin(t, fetcher, { provider: 'brave', apiKeyEnv: 'BRAVE_API_KEY', language: 'zh-TW' }, 'brave-key');
  await braveZhTw.run({ query: '秋月' });
  assert.equal(calls.at(-1)!.url.searchParams.get('search_lang'), 'zh-hant');

  // Missing API key fails before hitting network.
  const callsBefore = calls.length;
  const unauth = await loadSearchPlugin(t, fetcher, { provider: 'tavily', apiKeyEnv: 'TAVILY_API_KEY' }, undefined);
  await assert.rejects(unauth.run({ query: 'test' }), /TAVILY_API_KEY/);
  assert.equal(calls.length, callsBefore);
});

test('searxng plugin enforces daily budget, rate-limit cooldown, and blocks redirects and invalid baseUrl', async t => {
  fastClock(t);
  let status = 200;
  let calls = 0;
  const fetcher = (async () => {
    calls++;
    if (status === 302) return new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/latest' } });
    if (status === 429) return json({ error: 'too many requests' }, 429);
    return json({ results: [{ title: 'Ok', url: 'https://example.com', content: 'Fine' }] });
  }) as typeof fetch;

  const h = await loadSearchPlugin(t, fetcher, { provider: 'searxng', baseUrl: 'http://127.0.0.1:8080', requestsPerDay: 2 });
  await h.run({ query: 'one' });
  status = 302;
  await assert.rejects(h.run({ query: 'redirect' }), /HTTP 302/);
  assert.equal(calls, 2);
  status = 200;
  await assert.rejects(h.run({ query: 'over-budget' }), /budget exhausted/);
  assert.equal(calls, 2);

  // Cooldown on HTTP 429 blocks follow-up queries.
  status = 429;
  const cool = await loadSearchPlugin(t, fetcher, { provider: 'searxng', baseUrl: 'http://127.0.0.1:8080', requestsPerDay: 10 });
  await assert.rejects(cool.run({ query: 'limit' }), /HTTP 429/);
  const beforeCool = calls;
  await assert.rejects(cool.run({ query: 'blocked' }), /cooling down/);
  assert.equal(calls, beforeCool);

  // Invalid baseUrl with embedded credentials is rejected at setup.
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-searxng-bad-'));
  const cfg = config();
  cfg.extensions.directory = join(dir, 'plugins');
  cfg.extensions.dataDirectory = join(dir, 'data');
  cfg.extensions.settings.searxng = { provider: 'searxng', baseUrl: 'http://user:pass@127.0.0.1:8080' };
  cfg.plugins.searxng = true;
  await installPackagedPlugin(cfg.extensions.directory, 'searxng');
  const store = new Store(':memory:');
  try {
    await assert.rejects(loadUserPlugin('searxng', cfg, store, () => undefined, AbortSignal.timeout(5000)), /without credentials/);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
