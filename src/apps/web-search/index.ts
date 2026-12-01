import { defineApp, type AppContext, type AppDefinition, type AppManifest } from '../../app-sdk.js';
import type { BuiltinAppRegistration } from '../../app-registry.js';
import type { CredentialReader } from '../../credentials.js';

const environmentCredential: CredentialReader = name => process.env[name];
import { ui } from '../../ui-language.js';
import { publicFetch } from '../../web.js';

export const DEFAULT_WEB_SEARCH_URL = 'https://api.deepseek.com/v1/tools/search';
export const DEFAULT_WEB_SEARCH_TIMEOUT_MS = 15_000;
export const DEFAULT_WEB_SEARCH_MAX_BYTES = 2_000_000;
export const DEFAULT_WEB_SEARCH_TOKEN_ENV = 'DEEPSEEK_API_KEY';

export const WEB_SEARCH_MANIFEST: AppManifest = {
  id: 'web-search',
  apiVersion: 3,
  name: 'Web Search',
  version: '1.0.0',
  description: 'Search the web for public information through a configured search endpoint.',
  category: 'utility',
  defaultEnabled: true,
  traits: {
    multiInstance: false,
    reload: 'hot',
    essential: false,
  },
  defaults: {
    searchUrl: DEFAULT_WEB_SEARCH_URL,
    timeoutMs: DEFAULT_WEB_SEARCH_TIMEOUT_MS,
    maxBytes: DEFAULT_WEB_SEARCH_MAX_BYTES,
  },
  configSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      searchUrl: {
        type: 'string',
        minLength: 1,
        title: 'Search Endpoint URL',
        description: 'Public HTTP/HTTPS search endpoint URL.',
      },
      timeoutMs: {
        type: 'integer',
        minimum: 1,
        title: 'Timeout (ms)',
        description: 'Maximum duration in milliseconds for a search request.',
      },
      maxBytes: {
        type: 'integer',
        minimum: 1,
        title: 'Max Response Bytes',
        description: 'Maximum response body size in bytes.',
      },
      searchKeyEnv: {
        type: 'string',
        pattern: '^[A-Za-z_][A-Za-z0-9_]*$',
        credential: true,
        title: 'Search API Key Env Var',
        description: 'Optional credential environment variable fallback if instance tokenEnv is not set.',
      },
    },
  },
};

export interface WebSearchConfig {
  readonly searchUrl: string;
  readonly searchKeyEnv: string;
  readonly timeoutMs: number;
  readonly maxBytes: number;
  readonly enabled?: boolean;
}

export interface WebSearchResultItem {
  readonly title: string;
  readonly url: string;
  readonly description: string;
}

export class WebSearch {
  constructor(
    private config: WebSearchConfig,
    private credential: CredentialReader = environmentCredential,
    private fetchUrl: typeof publicFetch = publicFetch,
  ) {}

  async search(query: string, signal?: AbortSignal): Promise<WebSearchResultItem[]> {
    if (this.config.enabled === false) throw new Error('The web tool is disabled.');
    if (typeof query !== 'string' || !query.trim() || [...query].length > 128) {
      throw new Error('The search query must contain 1 to 128 Unicode characters and must not be entirely whitespace.');
    }
    const key = this.credential(this.config.searchKeyEnv);
    if (!key) {
      throw new Error(`The search credential ${this.config.searchKeyEnv} is not configured; known webpages can still be read directly.`);
    }
    const result = await this.fetchUrl(this.config.searchUrl, {
      timeoutMs: this.config.timeoutMs,
      maxBytes: this.config.maxBytes,
      signal,
      method: 'POST',
      headers: {
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({ query, count: 5, need_content: false }),
    });
    const data = JSON.parse(result.data.toString('utf8'));
    if (
      !data
      || !Array.isArray(data.results)
      || data.results.some(
        (item: any) =>
          !item
          || typeof item.title !== 'string'
          || typeof item.url !== 'string'
          || typeof item.summary !== 'string'
          || typeof item.snippet !== 'string',
      )
    ) {
      throw new Error('The search interface returned an invalid results format.');
    }
    return data.results
      .slice(0, 5)
      .map((item: { title: string; url: string; summary: string; snippet: string }) => ({
        title: item.title,
        url: item.url,
        description: item.summary || item.snippet,
      }));
  }
}

export function webSearchCredentialWarnings(
  options: { enabled: boolean; tokenEnv?: string },
  credential: CredentialReader = environmentCredential,
): string[] {
  const keyEnv = options.tokenEnv || DEFAULT_WEB_SEARCH_TOKEN_ENV;
  return options.enabled && !credential(keyEnv)
    ? [ui(`Missing ${keyEnv}; web search is unavailable, but known webpages can still be read.`, `缺少 ${keyEnv}；联网搜索不可用，已知网页仍可阅读。`)]
    : [];
}

export interface WebSearchAppDeps {
  /** Optional HTTP fetch override (defaults to SSRF-protected `publicFetch`). */
  readonly fetchUrl?: typeof publicFetch;
  /** Optional fallback tokenEnv when `ctx.tokenEnv` is not set (e.g. standalone tests). */
  readonly tokenEnv?: string;
}

type TokenAwareContext = AppContext & { readonly tokenEnv?: string };

/** Build the unified App SDK v3 definition for the built-in `web-search` singleton App. */
export function createWebSearchApp(deps?: WebSearchAppDeps): AppDefinition {
  return defineApp({
    ...WEB_SEARCH_MANIFEST,
    setup(ctx) {
      const searchUrl =
        typeof ctx.settings.searchUrl === 'string' && ctx.settings.searchUrl.trim()
          ? ctx.settings.searchUrl.trim()
          : DEFAULT_WEB_SEARCH_URL;
      const timeoutMs =
        typeof ctx.settings.timeoutMs === 'number' && Number.isSafeInteger(ctx.settings.timeoutMs) && ctx.settings.timeoutMs > 0
          ? ctx.settings.timeoutMs
          : DEFAULT_WEB_SEARCH_TIMEOUT_MS;
      const maxBytes =
        typeof ctx.settings.maxBytes === 'number' && Number.isSafeInteger(ctx.settings.maxBytes) && ctx.settings.maxBytes > 0
          ? ctx.settings.maxBytes
          : DEFAULT_WEB_SEARCH_MAX_BYTES;
      const tokenEnv =
        (ctx as TokenAwareContext).tokenEnv
        ?? deps?.tokenEnv
        ?? (typeof ctx.settings.searchKeyEnv === 'string' && ctx.settings.searchKeyEnv.trim() ? ctx.settings.searchKeyEnv.trim() : undefined)
        ?? DEFAULT_WEB_SEARCH_TOKEN_ENV;

      const web = new WebSearch(
        { searchUrl, searchKeyEnv: tokenEnv, timeoutMs, maxBytes },
        name => ctx.credential(name),
        deps?.fetchUrl ?? publicFetch,
      );

      ctx.tool({
        name: 'search_web',
        description: 'Search the web for public information.',
        parameters: {
          type: 'object',
          required: ['query'],
          properties: {
            query: {
              type: 'string',
              description: 'Search query, at most 128 Unicode characters',
              minLength: 1,
              maxLength: 128,
            },
          },
        },
        readOnly: true,
        experienceKind: 'search',
        execute: async (args: { query: string }, call) =>
          call.record('search', await web.search(args.query, call.signal)),
      });

      ctx.activity({
        activity: 'Look things up online: news, weather, or whatever you are curious about',
        tools: ['search_web'],
        instructions:
          'You can follow your curiosity, check updates to something you follow, or find information for your own plans. Search results are excerpts; do not describe them as having read the full page.',
      });
    },
  });
}

/** Built-in registration entry for `AppRegistry`. */
export function createWebSearchRegistration(deps?: WebSearchAppDeps): BuiltinAppRegistration {
  return {
    manifest: WEB_SEARCH_MANIFEST,
    definition: () => createWebSearchApp(deps),
  };
}
