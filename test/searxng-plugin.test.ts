import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AppHost } from '../src/app-host.js';
import { AppManager, type AppInstanceEntryConfig } from '../src/app-manager.js';
import { AppRegistry } from '../src/app-registry.js';
import { createWebSearchRegistration } from '../src/apps/web-search/index.js';
import { Store } from '../src/store.js';
import { ToolRuntime, type ThoughtContext } from '../src/tool-runtime.js';
import { installPackagedApp, makeAppTestConfig } from './packaged-apps.js';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
function fastClock(t: TestContext) { let now = Date.now(); t.mock.method(Date, 'now', () => now += 2000); }

async function loadSearchApp(
  t: TestContext,
  fetcher: typeof fetch,
  settings: Record<string, unknown> = {},
  credential?: string,
  options: {
    instanceId?: string;
    tokenEnv?: string;
    existingStore?: Store;
    includeWebSearch?: boolean;
    extraApps?: Record<string, AppInstanceEntryConfig>;
  } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-searxng-'));
  t.mock.method(globalThis, 'fetch', fetcher);
  const appsDir = join(dir, 'apps');
  const dataDir = join(dir, 'data');
  await installPackagedApp(appsDir, 'searxng');

  const instanceId = options.instanceId ?? 'searxng_main';
  const expectedEnv = options.tokenEnv ?? (typeof settings.apiKeyEnv === 'string' ? settings.apiKeyEnv : 'SEARXNG_API_KEY');
  const store = options.existingStore ?? new Store(':memory:');
  const cfg = makeAppTestConfig({
    appsDirectory: appsDir,
    appsDataDirectory: dataDir,
    apps: {
      [instanceId]: {
        app: 'searxng',
        enabled: true,
        ...(options.tokenEnv ? { tokenEnv: options.tokenEnv } : {}),
        settings,
      },
      ...(options.includeWebSearch ? { 'web-search': { app: 'web-search', enabled: true } } : {}),
      ...options.extraApps,
    },
  });

  const registry = new AppRegistry({
    appsDirectory: appsDir,
    builtins: options.includeWebSearch ? [createWebSearchRegistration()] : [],
  });
  const host = new AppHost();
  const manager = new AppManager({
    config: cfg,
    registry,
    host,
    store,
    credential: name => (name === expectedEnv ? credential : undefined),
  });
  await manager.start();

  t.after(async () => {
    await manager.stop();
    if (!options.existingStore) store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const thought: ThoughtContext = { generation: store.settings().generation, sources: new Set(), triggers: new Set(), lifeOnly: false };
  const tools = host.bind(new ToolRuntime(cfg as any, store, () => thought, host))([]);
  const run = async (args: Record<string, unknown>, toolName = `${instanceId}__search`) => {
    const tool = tools.find(item => item.name === toolName);
    assert.ok(tool, `tool ${toolName} not found`);
    const res = await tool.execute('test', args);
    return JSON.parse((res.content[0] as { text: string }).text);
  };
  return { cfg, dir, appsDir, store, thought, registry, host, manager, tools, instanceId, run };
}

test('searxng app manifest & catalog are static/opt-in, declare credentials, and coexist with built-in web-search', async t => {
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

  const h = await loadSearchApp(
    t,
    fetcher,
    { provider: 'searxng', baseUrl: 'http://127.0.0.1:8080/', language: 'zh-CN' },
    'searx-secret',
    { includeWebSearch: true },
  );

  // Static ADR-0020 metadata & catalog inspection without code execution.
  const entry = h.registry.get('searxng');
  assert.ok(entry);
  assert.equal(entry.origin, 'external');
  assert.equal(entry.manifest.apiVersion, 3);
  assert.equal(entry.manifest.category, 'utility');
  assert.equal(entry.manifest.defaultEnabled, false);
  assert.equal(entry.traits.multiInstance, true);
  assert.equal(entry.traits.reload, 'hot');
  assert.deepEqual(h.registry.catalog('searxng')?.actions.map(a => a.name), ['search']);
  assert.ok(h.registry.credentialReferences().some(ref => ref.appId === 'searxng' && ref.name === 'SEARXNG_API_KEY'));

  // Coexists with built-in web-search without shadowing search_web; multiInstance tool is namespaced.
  assert.ok(h.tools.some(tool => tool.name === 'search_web'));
  assert.ok(h.tools.some(tool => tool.name === 'searxng_main__search'));
  assert.equal(h.host.reviewAllowed('searxng_main__search'), false, 'search app is not exposed to memory review');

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
  assert.equal(h.store.event(out.sourceId)?.kind, 'app:searxng_main:search');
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

test('searxng app supports tavily, bocha, and brave presets with per-instance tokenEnv and strict guardrails', async t => {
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

  // Tavily via top-level instance tokenEnv
  const tavily = await loadSearchApp(t, fetcher, { provider: 'tavily' }, 'tvly-key', { instanceId: 'tavily_main', tokenEnv: 'TAVILY_API_KEY' });
  const tOut = await tavily.run({ query: 'watercolor', category: 'news', timeRange: 'month', count: 3 });
  assert.equal(tOut.result.provider, 'tavily');
  assert.equal(tOut.result.results[0].title, 'Tavily hit');
  const tReq = calls.at(-1)!;
  assert.equal(tReq.url.href, 'https://api.tavily.com/search');
  assert.equal(new Headers(tReq.init?.headers).get('authorization'), 'Bearer tvly-key');
  assert.deepEqual(JSON.parse(String(tReq.init?.body)), { query: 'watercolor', max_results: 3, search_depth: 'basic', include_answer: false, topic: 'news', time_range: 'month' });

  // Bocha via settings.apiKeyEnv fallback
  const bocha = await loadSearchApp(t, fetcher, { provider: 'bocha', apiKeyEnv: 'BOCHA_API_KEY' }, 'bocha-key', { instanceId: 'bocha_main' });
  const bOut = await bocha.run({ query: '油画', timeRange: 'day', count: 4 });
  assert.equal(bOut.result.provider, 'bocha');
  assert.equal(bOut.result.results[0].description, 'Summary B');
  assert.equal(bOut.result.results[0].siteName, 'BochaSite');
  const bReq = calls.at(-1)!;
  assert.equal(bReq.url.href, 'https://api.bochaai.com/v1/web-search');
  assert.deepEqual(JSON.parse(String(bReq.init?.body)), { query: '油画', count: 4, summary: true, freshness: 'oneDay' });

  // Brave (en-US -> en, zh-CN -> zh-hans, zh-TW -> zh-hant)
  const brave = await loadSearchApp(t, fetcher, { provider: 'brave', apiKeyEnv: 'BRAVE_API_KEY', language: 'en-US' }, 'brave-key', { instanceId: 'brave_en' });
  const brOut = await brave.run({ query: 'synth', timeRange: 'year', count: 2 });
  assert.equal(brOut.result.provider, 'brave');
  assert.equal(brOut.result.results[0].siteName, 'brave.example');
  const brReq = calls.at(-1)!;
  assert.equal(brReq.url.hostname, 'api.search.brave.com');
  assert.equal(brReq.url.searchParams.get('freshness'), 'py');
  assert.equal(brReq.url.searchParams.get('search_lang'), 'en');
  assert.equal(new Headers(brReq.init?.headers).get('x-subscription-token'), 'brave-key');

  const braveZhCn = await loadSearchApp(t, fetcher, { provider: 'brave', apiKeyEnv: 'BRAVE_API_KEY', language: 'zh-CN' }, 'brave-key', { instanceId: 'brave_cn' });
  await braveZhCn.run({ query: '秋月' });
  assert.equal(calls.at(-1)!.url.searchParams.get('search_lang'), 'zh-hans');

  const braveZhTw = await loadSearchApp(t, fetcher, { provider: 'brave', apiKeyEnv: 'BRAVE_API_KEY', language: 'zh-TW' }, 'brave-key', { instanceId: 'brave_tw' });
  await braveZhTw.run({ query: '秋月' });
  assert.equal(calls.at(-1)!.url.searchParams.get('search_lang'), 'zh-hant');

  // Missing API key fails before hitting network.
  const callsBefore = calls.length;
  const unauth = await loadSearchApp(t, fetcher, { provider: 'tavily' }, undefined, { instanceId: 'tavily_unauth', tokenEnv: 'TAVILY_API_KEY' });
  await assert.rejects(unauth.run({ query: 'test' }), /TAVILY_API_KEY/);
  assert.equal(calls.length, callsBefore);
});

test('searxng app enforces daily budget, rate-limit cooldown, and blocks redirects and invalid baseUrl', async t => {
  fastClock(t);
  let status = 200;
  let calls = 0;
  const fetcher = (async () => {
    calls++;
    if (status === 302) return new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/latest' } });
    if (status === 429) return json({ error: 'too many requests' }, 429);
    return json({ results: [{ title: 'Ok', url: 'https://example.com', content: 'Fine' }] });
  }) as typeof fetch;

  const h = await loadSearchApp(t, fetcher, { provider: 'searxng', baseUrl: 'http://127.0.0.1:8080', requestsPerDay: 2 });
  await h.run({ query: 'one' });
  status = 302;
  await assert.rejects(h.run({ query: 'redirect' }), /HTTP 302/);
  assert.equal(calls, 2);
  status = 200;
  await assert.rejects(h.run({ query: 'over-budget' }), /budget exhausted/);
  assert.equal(calls, 2);

  // Cooldown on HTTP 429 blocks follow-up queries.
  status = 429;
  const cool = await loadSearchApp(t, fetcher, { provider: 'searxng', baseUrl: 'http://127.0.0.1:8080', requestsPerDay: 10 }, undefined, { instanceId: 'searxng_cool' });
  await assert.rejects(cool.run({ query: 'limit' }), /HTTP 429/);
  const beforeCool = calls;
  await assert.rejects(cool.run({ query: 'blocked' }), /cooling down/);
  assert.equal(calls, beforeCool);

  // Invalid baseUrl with embedded credentials is rejected at setup (isolated as non-essential failed instance).
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-searxng-bad-'));
  const appsDir = join(dir, 'apps');
  await installPackagedApp(appsDir, 'searxng');
  const store = new Store(':memory:');
  try {
    const cfg = makeAppTestConfig({
      appsDirectory: appsDir,
      appsDataDirectory: join(dir, 'data'),
      apps: {
        searxng_bad: {
          app: 'searxng',
          enabled: true,
          essential: true,
          settings: { provider: 'searxng', baseUrl: 'http://user:pass@127.0.0.1:8080' },
        },
      },
    });
    const registry = new AppRegistry({ appsDirectory: appsDir });
    const host = new AppHost();
    const manager = new AppManager({ config: cfg, registry, host, store });
    await assert.rejects(manager.start(), /without credentials/);
    await manager.stop();
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
