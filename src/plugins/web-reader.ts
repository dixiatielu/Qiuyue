import { isIP } from 'node:net';
import { Readability } from '@mozilla/readability';
import { parseHTML } from 'linkedom';
import TurndownService from 'turndown';
import { Type } from 'typebox';
import type { Config } from '../config.js';
import type { LifePlugin } from '../plugins.js';
import { publicAddress, publicFetch } from '../web.js';

const CHUNK_CHARS = 20_000;
const MAX_IMAGES = 50;

export interface WebPageRead {
  url: string;
  title: string;
  byline?: string;
  siteName?: string;
  excerpt?: string;
  text: string;
  images: string[];
  totalChars: number;
  offset: number;
  truncated: boolean;
  nextOffset: number | null;
}

interface ExtractedPage {
  title: string;
  byline?: string;
  siteName?: string;
  excerpt?: string;
  text: string;
  images: string[];
}

function cleanMeta(value: string | null | undefined, max = 500): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.replace(/\s+/g, ' ').trim();
  return trimmed ? trimmed.slice(0, max) : undefined;
}

function publicHttpUrl(raw: string | null | undefined, baseUrl: string): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed || /^(?:data|javascript|blob|file|mailto|tel):/i.test(trimmed)) return undefined;
  let parsed: URL;
  try { parsed = new URL(trimmed, baseUrl); } catch { return undefined; }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) return undefined;
  const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) return undefined;
  if (isIP(host) && !publicAddress(host)) return undefined;
  return parsed.href;
}

function firstSrcsetUrl(srcset: string | null | undefined): string | undefined {
  if (!srcset) return undefined;
  const first = srcset.split(',')[0]?.trim().split(/\s+/)[0];
  return first || undefined;
}

function ensureHtmlDocument(raw: string): string {
  if (/<html[\s>]/i.test(raw) && /<body[\s>]/i.test(raw)) return raw;
  if (/<html[\s>]/i.test(raw)) return raw;
  return `<!doctype html><html><body>${raw}</body></html>`;
}

function createTurndown(): TurndownService {
  const service = new TurndownService({ headingStyle: 'atx', codeBlockStyle: 'fenced', bulletListMarker: '-' });
  service.remove(['script', 'style', 'noscript', 'template', 'iframe']);
  return service;
}

function normalizeFragment(html: string, baseUrl: string): { markdown: string; images: string[] } {
  const { document } = parseHTML(`<!doctype html><html><body>${html}</body></html>`);
  const images: string[] = [];
  const seen = new Set<string>();

  for (const el of document.querySelectorAll('script, style, noscript, template, iframe')) el.remove();

  for (const img of document.querySelectorAll('img')) {
    const rawSrc = img.getAttribute('src');
    const candidate = (rawSrc && !/^data:/i.test(rawSrc.trim()) ? rawSrc : undefined)
      ?? img.getAttribute('data-src')
      ?? img.getAttribute('data-original')
      ?? img.getAttribute('data-lazy-src')
      ?? firstSrcsetUrl(img.getAttribute('srcset') ?? img.getAttribute('data-srcset'))
      ?? rawSrc;
    const resolved = publicHttpUrl(candidate, baseUrl);
    if (resolved) {
      img.setAttribute('src', resolved);
      if (!seen.has(resolved) && images.length < MAX_IMAGES) {
        seen.add(resolved);
        images.push(resolved);
      }
    } else {
      img.removeAttribute('src');
    }
  }

  for (const link of document.querySelectorAll('a[href]')) {
    const rawHref = link.getAttribute('href');
    if (!rawHref) continue;
    const trimmed = rawHref.trim();
    if (/^javascript:/i.test(trimmed)) {
      link.removeAttribute('href');
      continue;
    }
    try {
      const resolved = new URL(trimmed, baseUrl);
      if (['http:', 'https:'].includes(resolved.protocol)) link.setAttribute('href', resolved.href);
    } catch { /* keep relative or unparseable href untouched */ }
  }

  const markdown = createTurndown()
    .turndown(document.body.innerHTML)
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return { markdown, images };
}

function resolveBaseUrl(document: Document, pageUrl: string): string {
  const baseHref = document.querySelector('base[href]')?.getAttribute('href');
  if (!baseHref) return pageUrl;
  return publicHttpUrl(baseHref, pageUrl) ?? pageUrl;
}

function fallbackHtmlExtract(rawHtml: string, pageUrl: string): ExtractedPage {
  const { document } = parseHTML(ensureHtmlDocument(rawHtml));
  const baseUrl = resolveBaseUrl(document, pageUrl);
  const title = cleanMeta(
    document.querySelector('meta[property="og:title"]')?.getAttribute('content')
    ?? document.querySelector('title')?.textContent
    ?? document.querySelector('h1')?.textContent,
    300,
  ) ?? '';
  const byline = cleanMeta(document.querySelector('meta[name="author"]')?.getAttribute('content'), 200);
  const siteName = cleanMeta(document.querySelector('meta[property="og:site_name"]')?.getAttribute('content'), 200);
  const excerpt = cleanMeta(
    document.querySelector('meta[name="description"]')?.getAttribute('content')
    ?? document.querySelector('meta[property="og:description"]')?.getAttribute('content'),
    500,
  );

  for (const el of document.querySelectorAll('script, style, noscript, template, iframe')) el.remove();
  const root = document.querySelector('main, article') ?? (document.body?.innerHTML?.trim() ? document.body : document.documentElement);
  const fragmentHtml = root?.innerHTML ?? '';
  const { markdown, images } = normalizeFragment(fragmentHtml, baseUrl);
  const text = markdown || (root?.textContent ?? '').replace(/\s+/g, ' ').trim();
  return {
    title,
    ...(byline ? { byline } : {}),
    ...(siteName ? { siteName } : {}),
    ...(excerpt ? { excerpt } : {}),
    text,
    images,
  };
}

/** Extract clean Markdown, metadata, and public article image URLs from an HTML document. */
export function extractHtmlArticle(rawHtml: string, pageUrl: string): ExtractedPage {
  const html = ensureHtmlDocument(rawHtml);
  const { document } = parseHTML(html);
  const baseUrl = resolveBaseUrl(document, pageUrl);
  const fallbackTitle = cleanMeta(document.querySelector('title')?.textContent, 300) ?? '';
  const fallbackSiteName = cleanMeta(document.querySelector('meta[property="og:site_name"]')?.getAttribute('content'), 200);
  const fallbackExcerpt = cleanMeta(document.querySelector('meta[name="description"]')?.getAttribute('content'), 500);

  let parsed: ReturnType<Readability['parse']> = null;
  try {
    parsed = new Readability(document as unknown as Document).parse();
  } catch {
    parsed = null;
  }

  if (parsed?.content) {
    const { markdown, images } = normalizeFragment(parsed.content, baseUrl);
    if (markdown) {
      const title = cleanMeta(parsed.title, 300) ?? fallbackTitle;
      const byline = cleanMeta(parsed.byline, 200);
      const siteName = cleanMeta(parsed.siteName, 200) ?? fallbackSiteName;
      const excerpt = cleanMeta(parsed.excerpt, 500) ?? fallbackExcerpt;
      return {
        title,
        ...(byline ? { byline } : {}),
        ...(siteName ? { siteName } : {}),
        ...(excerpt ? { excerpt } : {}),
        text: markdown,
        images,
      };
    }
  }

  return fallbackHtmlExtract(rawHtml, pageUrl);
}

export class WebReader {
  constructor(private config: Config['web'], private fetchUrl: typeof publicFetch = publicFetch) {}
  async read(url: string, signal?: AbortSignal, offset = 0): Promise<WebPageRead> {
    if (!this.config.enabled) throw new Error('The web tool is disabled.');
    if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('offset must be a non-negative integer.');
    const result = await this.fetchUrl(url, { ...this.config, signal });
    const type = result.type.trim().toLowerCase();
    if (!/^(text\/|application\/(json|xml|xhtml\+xml))/.test(type)) throw new Error('The resource is not readable text.');

    const raw = result.data.toString('utf8');
    let extracted: ExtractedPage;
    if (type === 'text/html' || type === 'application/xhtml+xml') {
      extracted = extractHtmlArticle(raw, result.url);
    } else if (type === 'application/json') {
      let formatted: string;
      try { formatted = JSON.stringify(JSON.parse(raw), null, 2); } catch { formatted = raw.trim(); }
      extracted = { title: '', text: formatted, images: [] };
    } else {
      const text = raw.replace(/\r\n/g, '\n').replace(/[ \t]+\n/g, '\n').replace(/\n{4,}/g, '\n\n').trim();
      extracted = { title: '', text, images: [] };
    }

    const totalChars = extracted.text.length;
    const chunk = extracted.text.slice(offset, offset + CHUNK_CHARS);
    const truncated = offset + chunk.length < totalChars;
    return {
      url: result.url,
      title: extracted.title,
      ...(extracted.byline ? { byline: extracted.byline } : {}),
      ...(extracted.siteName ? { siteName: extracted.siteName } : {}),
      ...(extracted.excerpt ? { excerpt: extracted.excerpt } : {}),
      text: chunk,
      images: extracted.images,
      totalChars,
      offset,
      truncated,
      nextOffset: truncated ? offset + chunk.length : null,
    };
  }
}

export function webReaderPlugin(config: Config): LifePlugin {
  const web = new WebReader(config.web);
  return {
    id: 'web-reader',
    enabled: () => config.web.enabled && config.plugins['web-reader'] !== false,
    tools: runtime => [
      runtime.jsonTool(
        'read_webpage',
        'Read a public webpage as clean Markdown with title, metadata, and article image URLs. Pass offset to continue reading a truncated page. Image URLs returned in images can be viewed with view_event_image using the returned sourceId and URL.',
        Type.Object({
          url: Type.String({ description: 'Public webpage URL', minLength: 1, maxLength: 2000 }),
          offset: Type.Optional(Type.Integer({ minimum: 0, description: 'Character offset for continuing a truncated page; 0 if omitted' })),
        }),
        async (args, signal) => runtime.record('reading', await web.read(args.url, signal, args.offset ?? 0)),
      ),
    ],
    activities: [{
      activity: 'Read online: something you follow, news, or whatever you are curious about',
      tools: ['read_webpage'],
      instructions: 'You can open public pages you want to read. Share a discovery with its original link when it matters to someone or a conversation; browsing does not require a report.',
    }],
    experienceKinds: { read_webpage: 'reading' },
  };
}
