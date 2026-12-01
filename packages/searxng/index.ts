import { defineApp, type AppContext, type AppManifest } from '../../src/app-sdk.js';
import manifestJson from './app.json' with { type: 'json' };
import { PlatformNetwork, resolveCredentialEnv, type NetworkSettings } from '../online-reading/index.js';

const manifest = manifestJson as AppManifest;
const DEFAULT_API_KEY_ENV = 'SEARXNG_API_KEY';

export type SearchProvider = 'searxng' | 'tavily' | 'bocha' | 'brave';
export type SearchTimeRange = 'day' | 'week' | 'month' | 'year';
export type SearchCategory = 'general' | 'news' | 'science' | 'it' | 'music' | 'videos' | 'images';

export interface SearchSettings extends NetworkSettings {
  provider: SearchProvider;
  baseUrl: string;
  apiKeyEnv?: string;
  maxResults: number;
  language: string;
}

export interface SearchHit {
  title: string;
  url: string;
  description: string;
  siteName?: string;
  engine?: string;
  publishedDate?: string;
}

export interface SearchOptions {
  query: string;
  count?: number;
  page?: number;
  category?: SearchCategory;
  timeRange?: SearchTimeRange;
}

const agent = 'qiuyue-digital-life/1.0';
const providerEndpoints: Record<Exclude<SearchProvider, 'searxng'>, string> = {
  tavily: 'https://api.tavily.com/search',
  bocha: 'https://api.bochaai.com/v1/web-search',
  brave: 'https://api.search.brave.com/res/v1/web/search',
};

const bochaFreshness: Record<SearchTimeRange, string> = {
  day: 'oneDay',
  week: 'oneWeek',
  month: 'oneMonth',
  year: 'oneYear',
};

const braveFreshness: Record<SearchTimeRange, string> = {
  day: 'pd',
  week: 'pw',
  month: 'pm',
  year: 'py',
};

/** Map BCP-47 language tags to Brave Search API search_lang codes (Brave rejects bare "zh"). */
export function braveSearchLang(language: string): string | undefined {
  const normalized = language.trim().toLowerCase().replace(/_/g, '-');
  if (!normalized) return undefined;
  if (normalized === 'zh' || /^zh-(?:cn|sg|hans)(?:-|$)/.test(normalized)) return 'zh-hans';
  if (/^zh-(?:tw|hk|mo|hant)(?:-|$)/.test(normalized)) return 'zh-hant';
  if (normalized === 'pt-br' || normalized === 'pt-pt') return normalized;
  return normalized.split('-')[0] || undefined;
}

function cleanText(value: unknown, max = 1000): string {
  if (typeof value !== 'string') return '';
  return value
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

function safeResultUrl(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  let parsed: URL;
  try { parsed = new URL(value.trim()); } catch { return undefined; }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) return undefined;
  return parsed.href;
}

export function validateSearxngBaseUrl(raw: string): string {
  let parsed: URL;
  try { parsed = new URL(raw); } catch { throw new Error('searxng.baseUrl must be a valid HTTP/HTTPS URL.'); }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error('searxng.baseUrl must be an HTTP/HTTPS service URL without credentials, query, or fragment.');
  }
  return parsed.href.replace(/\/+$/, '');
}

function normalizeHit(raw: {
  title?: unknown;
  url?: unknown;
  description?: unknown;
  siteName?: unknown;
  engine?: unknown;
  publishedDate?: unknown;
}): SearchHit | undefined {
  const url = safeResultUrl(raw.url);
  if (!url) return undefined;
  const title = cleanText(raw.title, 300) || url;
  const description = cleanText(raw.description, 1000);
  const siteName = cleanText(raw.siteName, 120) || undefined;
  const engine = cleanText(raw.engine, 80) || undefined;
  const publishedDate = cleanText(raw.publishedDate, 80) || undefined;
  return {
    title,
    url,
    description,
    ...(siteName ? { siteName } : {}),
    ...(engine ? { engine } : {}),
    ...(publishedDate ? { publishedDate } : {}),
  };
}

export class OpenWebSearch {
  private searxngBase?: string;
  private credentialEnv: string;
  constructor(
    private network: PlatformNetwork,
    private settings: SearchSettings,
    private credential: () => string | undefined,
    credentialEnv?: string,
  ) {
    this.credentialEnv = credentialEnv ?? settings.apiKeyEnv ?? DEFAULT_API_KEY_ENV;
    if (settings.provider === 'searxng') {
      this.searxngBase = validateSearxngBaseUrl(settings.baseUrl);
    }
  }

  private requireKey(): string {
    const key = this.credential()?.trim();
    if (!key) {
      throw new Error(`Search credential ${this.credentialEnv} is not configured for provider "${this.settings.provider}".`);
    }
    return key;
  }

  async search(options: SearchOptions, signal?: AbortSignal) {
    const query = typeof options.query === 'string' ? options.query.trim() : '';
    if (!query || [...query].length > 256) {
      throw new Error('Search query must contain 1 to 256 Unicode characters and must not be blank.');
    }
    const count = Math.max(1, Math.min(options.count ?? this.settings.maxResults, this.settings.maxResults, 20));
    const page = options.page ?? 1;
    if (!Number.isSafeInteger(page) || page < 1 || page > 10) {
      throw new Error('page must be an integer between 1 and 10.');
    }

    let results: SearchHit[];
    switch (this.settings.provider) {
      case 'searxng':
        results = await this.searchSearxng({ ...options, query, count, page }, signal);
        break;
      case 'tavily':
        results = await this.searchTavily({ ...options, query, count }, signal);
        break;
      case 'bocha':
        results = await this.searchBocha({ ...options, query, count }, signal);
        break;
      case 'brave':
        results = await this.searchBrave({ ...options, query, count }, signal);
        break;
      default:
        throw new Error(`Unsupported search provider: ${String(this.settings.provider)}`);
    }

    return {
      provider: this.settings.provider,
      query,
      page: this.settings.provider === 'searxng' ? page : 1,
      count: results.length,
      results,
      note: 'Search results are excerpts, not full pages. Open a link with read_webpage before relying on details.',
    };
  }

  private async searchSearxng(options: Required<Pick<SearchOptions, 'query' | 'count' | 'page'>> & Pick<SearchOptions, 'category' | 'timeRange'>, signal?: AbortSignal): Promise<SearchHit[]> {
    const params = new URLSearchParams({
      q: options.query,
      format: 'json',
      pageno: String(options.page),
    });
    if (options.category) params.set('categories', options.category);
    if (options.timeRange) params.set('time_range', options.timeRange);
    const language = this.settings.language.trim();
    if (language) params.set('language', language);

    const token = this.credential()?.trim();
    const url = `${this.searxngBase}/search?${params.toString()}`;
    const data = await this.network.json(url, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        'User-Agent': agent,
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
    }, signal);

    if (!data || !Array.isArray(data.results)) {
      throw new Error('SearXNG returned an invalid results format (ensure search.formats includes json in SearXNG settings).');
    }
    const seen = new Set<string>();
    const hits: SearchHit[] = [];
    for (const item of data.results) {
      if (!item || typeof item !== 'object') continue;
      const hit = normalizeHit({
        title: item.title,
        url: item.url,
        description: item.content ?? item.snippet,
        engine: Array.isArray(item.engines) && item.engines.length ? item.engines.join(', ') : item.engine,
        publishedDate: item.publishedDate ?? item.pubdate,
      });
      if (!hit || seen.has(hit.url)) continue;
      seen.add(hit.url);
      hits.push(hit);
      if (hits.length >= options.count) break;
    }
    return hits;
  }

  private async searchTavily(options: Required<Pick<SearchOptions, 'query' | 'count'>> & Pick<SearchOptions, 'category' | 'timeRange'>, signal?: AbortSignal): Promise<SearchHit[]> {
    const key = this.requireKey();
    const body: Record<string, unknown> = {
      query: options.query,
      max_results: options.count,
      search_depth: 'basic',
      include_answer: false,
      ...(options.category === 'news' ? { topic: 'news' } : {}),
      ...(options.timeRange ? { time_range: options.timeRange } : {}),
    };
    const data = await this.network.json(providerEndpoints.tavily, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'User-Agent': agent,
        Authorization: `Bearer ${key}`,
      },
      body: JSON.stringify(body),
    }, signal);

    if (!data || !Array.isArray(data.results)) {
      throw new Error('Tavily returned an invalid results format.');
    }
    const hits: SearchHit[] = [];
    for (const item of data.results) {
      if (!item || typeof item !== 'object') continue;
      const hit = normalizeHit({
        title: item.title,
        url: item.url,
        description: item.content,
        publishedDate: item.published_date,
      });
      if (hit) hits.push(hit);
      if (hits.length >= options.count) break;
    }
    return hits;
  }

  private async searchBocha(options: Required<Pick<SearchOptions, 'query' | 'count'>> & Pick<SearchOptions, 'timeRange'>, signal?: AbortSignal): Promise<SearchHit[]> {
    const key = this.requireKey();
    const body: Record<string, unknown> = {
      query: options.query,
      count: options.count,
      summary: true,
      ...(options.timeRange ? { freshness: bochaFreshness[options.timeRange] } : {}),
    };
    const data = await this.network.json(providerEndpoints.bocha, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'User-Agent': agent,
        Authorization: `Bearer ${key}`,
      },
      body: JSON.stringify(body),
    }, signal);

    const list = data?.data?.webPages?.value ?? data?.webPages?.value;
    if (!Array.isArray(list)) {
      throw new Error('Bocha returned an invalid results format.');
    }
    const hits: SearchHit[] = [];
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      const hit = normalizeHit({
        title: item.name ?? item.title,
        url: item.url,
        description: item.summary || item.snippet,
        siteName: item.siteName,
        publishedDate: item.datePublished ?? item.dateLastCrawled,
      });
      if (hit) hits.push(hit);
      if (hits.length >= options.count) break;
    }
    return hits;
  }

  private async searchBrave(options: Required<Pick<SearchOptions, 'query' | 'count'>> & Pick<SearchOptions, 'timeRange'>, signal?: AbortSignal): Promise<SearchHit[]> {
    const key = this.requireKey();
    const params = new URLSearchParams({
      q: options.query,
      count: String(options.count),
    });
    if (options.timeRange) params.set('freshness', braveFreshness[options.timeRange]);
    const searchLang = braveSearchLang(this.settings.language);
    if (searchLang) params.set('search_lang', searchLang);

    const data = await this.network.json(`${providerEndpoints.brave}?${params.toString()}`, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        'User-Agent': agent,
        'X-Subscription-Token': key,
      },
    }, signal);

    const list = data?.web?.results;
    if (!Array.isArray(list)) {
      throw new Error('Brave Search returned an invalid results format.');
    }
    const hits: SearchHit[] = [];
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      const hit = normalizeHit({
        title: item.title,
        url: item.url,
        description: item.description,
        siteName: item.meta_url?.hostname,
        publishedDate: item.page_age ?? item.age,
      });
      if (hit) hits.push(hit);
      if (hits.length >= options.count) break;
    }
    return hits;
  }
}

export function setup(ctx: AppContext) {
  const settings = ctx.settings as SearchSettings;
  const credentialEnv = resolveCredentialEnv(ctx, settings.apiKeyEnv, DEFAULT_API_KEY_ENV);
  const network = new PlatformNetwork(ctx.appId, ctx.storage, settings);
  const client = new OpenWebSearch(network, settings, () => ctx.credential(credentialEnv), credentialEnv);
  const searchTool = `${ctx.instanceId}__search`;

  ctx.tool({
    name: 'search',
    readOnly: true,
    experienceKind: 'search',
    description: 'Search the public web through the configured open search provider (SearXNG, Tavily, Bocha, or Brave). Results are titles, URLs, and short excerpts—not full webpages; open promising URLs with read_webpage before relying on their full content.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', minLength: 1, maxLength: 256, description: 'Search query (1 to 256 characters)' },
        count: { type: 'integer', minimum: 1, maximum: 20, description: 'Maximum results to return (bounded by app maxResults)' },
        page: { type: 'integer', minimum: 1, maximum: 10, description: 'Result page number (used by SearXNG; defaults to 1)' },
        category: { type: 'string', enum: ['general', 'news', 'science', 'it', 'music', 'videos', 'images'], description: 'Optional category filter (SearXNG categories; news also maps to Tavily news topic)' },
        timeRange: { type: 'string', enum: ['day', 'week', 'month', 'year'], description: 'Optional recency filter' },
      },
      required: ['query'],
      additionalProperties: false,
    },
    async execute(args: SearchOptions, call) {
      const result = await client.search(args, call.signal);
      call.signal.throwIfAborted();
      return call.record('search', result);
    },
  });

  ctx.activity({
    activity: 'Look things up online via open web search: news, references, or whatever you are curious about',
    tools: ['search'],
    instructions: `Use ${searchTool} when you want to find public pages, references, or news. Search results are excerpts, not full reading experiences—open a page with read_webpage before describing its full content.`,
  });
}

export default defineApp({ ...manifest, apiVersion: 3, setup });
