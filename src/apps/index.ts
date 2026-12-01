/**
 * Unified registry entry point for all 7 built-in Apps (`src/apps/*`).
 *
 * - `createStaticBuiltinRegistrations()` exposes pure offline manifests and static catalogs
 *   for `AppRegistry` (used by `validate`, `config.ts`, `inspectConfig`, and WebUI without
 *   requiring runtime dependencies or executing external code, ADR-0020).
 * - `createBuiltinAppRegistrations(deps)` wires all 7 built-in Apps with host runtime
 *   dependencies (`store`, `host`, `semantics`, `embedding`, `image`, `defaultGalleryDir`, etc.).
 */
import { fileURLToPath } from 'node:url';
import type { AppManifest } from '../app-sdk.js';
import type { BuiltinAppRegistration } from '../app-registry.js';
import type { AppHost } from '../app-host.js';
import {
  projectActionDisplay,
  type DisplayMessage,
  type DisplayProjector,
  type MediaPreviewResolver,
} from '../display-message.js';
import type { SemanticSource } from '../embedding.js';
import type { ChatRecordFormatter } from '../record-format.js';
import type { Store } from '../store.js';
import type { ThoughtContext, ToolExtensions } from '../tool-runtime.js';
import type { fetchImage, publicFetch } from '../web.js';
import {
  SNOWLUMA_MANIFEST,
  createSnowlumaRegistration,
  loadSnowlumaStaticCatalog,
  snowlumaChatRecordFormatter,
  snowlumaDisplayProjector,
  type SnowlumaAppDeps,
  type StickerEmbeddingConfig,
} from './snowluma/index.js';
import {
  TELEGRAM_MANIFEST,
  createTelegramRegistration,
  loadTelegramStaticCatalog,
  telegramChatRecordFormatter,
  telegramDisplayProjector,
  type TelegramAppDeps,
} from './telegram/index.js';
import {
  DISCORD_MANIFEST,
  createDiscordRegistration,
  loadDiscordStaticCatalog,
  discordChatRecordFormatter,
  discordDisplayProjector,
  type DiscordAppDeps,
} from './discord/index.js';
import {
  DRAWING_MANIFEST,
  createDrawingRegistration,
  type DrawingAppDeps,
  type DrawingController,
  type EventImageResolver,
  type Painter,
} from './drawing/index.js';
import {
  GALLERY_MANIFEST,
  createGalleryRegistration,
  type GalleryAppDeps,
  type GalleryController,
} from './gallery/index.js';
import {
  WEB_READER_MANIFEST,
  createWebReaderRegistration,
  type WebReaderAppDeps,
} from './web-reader/index.js';
import {
  WEB_SEARCH_MANIFEST,
  createWebSearchRegistration,
  type WebSearchAppDeps,
} from './web-search/index.js';

export const BUILTIN_APP_IDS = [
  'snowluma',
  'telegram',
  'discord',
  'drawing',
  'gallery',
  'web-reader',
  'web-search',
] as const;

export type BuiltinAppId = (typeof BUILTIN_APP_IDS)[number];

export const BUILTIN_APP_MANIFESTS: Readonly<Record<BuiltinAppId, AppManifest>> = Object.freeze({
  snowluma: SNOWLUMA_MANIFEST,
  telegram: TELEGRAM_MANIFEST,
  discord: DISCORD_MANIFEST,
  drawing: DRAWING_MANIFEST,
  gallery: GALLERY_MANIFEST,
  'web-reader': WEB_READER_MANIFEST,
  'web-search': WEB_SEARCH_MANIFEST,
});

/** Built-in display projectors for historical and live records across built-in chat apps. */
export const builtinDisplayProjectors: readonly DisplayProjector[] = [
  snowlumaDisplayProjector,
  telegramDisplayProjector,
  discordDisplayProjector,
];

/** Project an outgoing action across the given display projectors (defaulting to built-in chat apps). */
export function outgoingMessage(
  kind: string,
  args: Record<string, unknown>,
  projectors: readonly DisplayProjector[] = builtinDisplayProjectors,
  preview?: MediaPreviewResolver,
): DisplayMessage | undefined {
  return projectActionDisplay(
    { id: '', key: '', fingerprint: '', kind, args, sources: [], status: 'pending', result: null, createdAt: 0 },
    projectors,
    preview,
  ).message;
}

/** Built-in conversation record formatters for chat platforms shipped with the runtime. */
export const builtinRecordFormatters: readonly ChatRecordFormatter[] = [
  snowlumaChatRecordFormatter,
  telegramChatRecordFormatter,
  discordChatRecordFormatter,
];

export {
  SNOWLUMA_MANIFEST,
  TELEGRAM_MANIFEST,
  DISCORD_MANIFEST,
  DRAWING_MANIFEST,
  GALLERY_MANIFEST,
  WEB_READER_MANIFEST,
  WEB_SEARCH_MANIFEST,
  createSnowlumaRegistration,
  createTelegramRegistration,
  createDiscordRegistration,
  createDrawingRegistration,
  createGalleryRegistration,
  createWebReaderRegistration,
  createWebSearchRegistration,
  loadSnowlumaStaticCatalog,
  loadTelegramStaticCatalog,
  loadDiscordStaticCatalog,
};

export interface StaticBuiltinRegistrationsOptions {
  /** Optional override path for the cached SnowLuma catalog JSON file. */
  readonly snowlumaCatalogFile?: string;
}

function staticOnlyDefinition(id: BuiltinAppId): () => never {
  return () => {
    throw new Error(
      `Built-in app "${id}" was registered via createStaticBuiltinRegistrations() without runtime dependencies.`,
    );
  };
}

/**
 * Pure offline built-in registrations for `AppRegistry` (ADR-0020).
 * Reads only static manifests and static JSON catalogs; requires zero runtime dependencies.
 */
export function createStaticBuiltinRegistrations(
  options: StaticBuiltinRegistrationsOptions = {},
): BuiltinAppRegistration[] {
  return [
    {
      manifest: SNOWLUMA_MANIFEST,
      catalog: () => loadSnowlumaStaticCatalog(options.snowlumaCatalogFile),
      definition: staticOnlyDefinition('snowluma'),
      directory: fileURLToPath(new URL('./snowluma/', import.meta.url)),
    },
    {
      manifest: TELEGRAM_MANIFEST,
      catalog: () => loadTelegramStaticCatalog(),
      definition: staticOnlyDefinition('telegram'),
      directory: fileURLToPath(new URL('./telegram/', import.meta.url)),
    },
    {
      manifest: DISCORD_MANIFEST,
      catalog: () => loadDiscordStaticCatalog(),
      definition: staticOnlyDefinition('discord'),
      directory: fileURLToPath(new URL('./discord/', import.meta.url)),
    },
    {
      manifest: DRAWING_MANIFEST,
      definition: staticOnlyDefinition('drawing'),
      directory: fileURLToPath(new URL('./drawing/', import.meta.url)),
    },
    {
      manifest: GALLERY_MANIFEST,
      definition: staticOnlyDefinition('gallery'),
      directory: fileURLToPath(new URL('./gallery/', import.meta.url)),
    },
    {
      manifest: WEB_READER_MANIFEST,
      definition: staticOnlyDefinition('web-reader'),
      directory: fileURLToPath(new URL('./web-reader/', import.meta.url)),
    },
    {
      manifest: WEB_SEARCH_MANIFEST,
      definition: staticOnlyDefinition('web-search'),
      directory: fileURLToPath(new URL('./web-search/', import.meta.url)),
    },
  ];
}

export interface BuiltinAppEmbeddingDeps extends Partial<StickerEmbeddingConfig> {
  /** Cosine similarity threshold for semantic gallery search (defaults to `0.55`). */
  readonly searchThreshold?: number;
}

export interface BuiltinAppImageDeps {
  readonly painter?: Painter;
  readonly fetch?: typeof fetch;
  readonly fetchImage?: typeof fetchImage;
  readonly resolveEventImage?: EventImageResolver;
}

export interface BuiltinAppRuntimeDeps {
  readonly store: Store;
  /** Optional `AppHost` (or `ToolExtensions` subset) for event image lookup and dynamic `isDrawingEnabled` detection. */
  readonly host?: AppHost | Pick<ToolExtensions, 'images'>;
  /** Optional semantic embedding source shared by `snowluma` sticker recall and `gallery` hybrid recall. */
  readonly semantics?: SemanticSource;
  /** Optional embedding thresholds/limits shared by `snowluma` stickers and `gallery` search. */
  readonly embedding?: BuiltinAppEmbeddingDeps;
  /** Optional image generation / reference-image lookup overrides for `drawing`. */
  readonly image?: BuiltinAppImageDeps;
  /** Optional base directory (e.g. config directory) for resolving relative `drawing`/`gallery` dirs. */
  readonly baseDir?: string;
  /** Default gallery directory (typically inherited from `apps.drawing.settings.dir`). */
  readonly defaultGalleryDir?: string | (() => string | undefined);
  /** Optional accessor to the active thought context for `drawing` provenance tracking. */
  readonly getThoughtContext?: () => ThoughtContext | undefined;
  /** Optional shared `isDrawingEnabled` predicate for `gallery` (defaults to dynamic `host.listInstances` check). */
  readonly isDrawingEnabled?: () => boolean;
  /** Optional shared SSRF-protected fetcher override (for tests). */
  readonly fetchUrl?: typeof publicFetch;
  /** Optional callback invoked when a SnowLuma event is published. */
  readonly onEvent?: () => void;
  /** Optional IANA timezone for formatting forwarded QQ messages. */
  readonly timeZone?: string;
  /** Optional hourly action limit for secondary SnowLuma sticker descriptions. */
  readonly actionsPerHour?: number | null;
  /** Optional callbacks invoked when `drawing` or `gallery` start their controllers. */
  readonly onDrawingReady?: (controller: DrawingController) => void;
  readonly onGalleryReady?: (controller: GalleryController) => void;
  /** Optional per-app fine-grained overrides. */
  readonly snowluma?: Partial<SnowlumaAppDeps>;
  readonly telegram?: Partial<TelegramAppDeps>;
  readonly discord?: Partial<DiscordAppDeps>;
  readonly drawing?: Partial<DrawingAppDeps>;
  readonly gallery?: Partial<GalleryAppDeps>;
  readonly webReader?: Partial<WebReaderAppDeps>;
  readonly webSearch?: Partial<WebSearchAppDeps>;
}

function isAppHost(host: AppHost | Pick<ToolExtensions, 'images'> | undefined): host is AppHost {
  return Boolean(host && typeof (host as AppHost).listInstances === 'function');
}

/**
 * Build full runtime registrations for all 7 built-in Apps wired to host dependencies.
 */
export function createBuiltinAppRegistrations(deps: BuiltinAppRuntimeDeps): BuiltinAppRegistration[] {
  const snowlumaDeps: SnowlumaAppDeps = {
    store: deps.store,
    ...(deps.semantics ? { semantics: deps.semantics } : {}),
    ...(deps.embedding ? { embedding: deps.embedding } : {}),
    ...(deps.fetchUrl ? { fetchUrl: deps.fetchUrl } : {}),
    ...(deps.onEvent ? { onEvent: deps.onEvent } : {}),
    ...(deps.timeZone !== undefined ? { timeZone: deps.timeZone } : {}),
    ...(deps.actionsPerHour !== undefined ? { actionsPerHour: deps.actionsPerHour } : {}),
    ...deps.snowluma,
  };

  const telegramDeps: TelegramAppDeps = {
    store: deps.store,
    ...deps.telegram,
  };

  const discordDeps: DiscordAppDeps = {
    store: deps.store,
    ...deps.discord,
  };

  const drawingDeps: DrawingAppDeps = {
    store: deps.store,
    ...(deps.baseDir !== undefined ? { baseDir: deps.baseDir } : {}),
    ...(deps.host ? { host: deps.host } : {}),
    ...(deps.getThoughtContext ? { getThoughtContext: deps.getThoughtContext } : {}),
    ...(deps.image?.painter ? { painter: deps.image.painter } : {}),
    ...(deps.image?.fetch ? { fetch: deps.image.fetch } : {}),
    ...(deps.image?.fetchImage ? { fetchImage: deps.image.fetchImage } : {}),
    ...(deps.image?.resolveEventImage ? { resolveEventImage: deps.image.resolveEventImage } : {}),
    ...(deps.onDrawingReady ? { onReady: deps.onDrawingReady } : {}),
    ...deps.drawing,
  };

  const appHost = isAppHost(deps.host) ? deps.host : undefined;
  const resolvedIsDrawingEnabled =
    deps.gallery?.isDrawingEnabled
    ?? deps.isDrawingEnabled
    ?? (appHost ? () => appHost.listInstances({ appId: 'drawing' }).length > 0 : undefined);

  const galleryDeps: GalleryAppDeps = {
    store: deps.store,
    ...(deps.baseDir !== undefined ? { baseDir: deps.baseDir } : {}),
    ...(deps.defaultGalleryDir !== undefined ? { defaultDir: deps.defaultGalleryDir } : {}),
    ...(deps.semantics ? { semantics: deps.semantics } : {}),
    ...(deps.embedding?.searchThreshold !== undefined ? { searchThreshold: deps.embedding.searchThreshold } : {}),
    ...(resolvedIsDrawingEnabled ? { isDrawingEnabled: resolvedIsDrawingEnabled } : {}),
    ...(deps.onGalleryReady ? { onReady: deps.onGalleryReady } : {}),
    ...deps.gallery,
  };

  const webReaderDeps: WebReaderAppDeps = {
    ...(deps.fetchUrl ? { fetchUrl: deps.fetchUrl } : {}),
    ...deps.webReader,
  };

  const webSearchDeps: WebSearchAppDeps = {
    ...(deps.fetchUrl ? { fetchUrl: deps.fetchUrl } : {}),
    ...deps.webSearch,
  };

  return [
    {
      ...createSnowlumaRegistration(snowlumaDeps),
      directory: fileURLToPath(new URL('./snowluma/', import.meta.url)),
    },
    createTelegramRegistration(telegramDeps),
    createDiscordRegistration(discordDeps),
    {
      ...createDrawingRegistration(drawingDeps),
      directory: fileURLToPath(new URL('./drawing/', import.meta.url)),
    },
    {
      ...createGalleryRegistration(galleryDeps),
      directory: fileURLToPath(new URL('./gallery/', import.meta.url)),
    },
    {
      ...createWebReaderRegistration(webReaderDeps),
      directory: fileURLToPath(new URL('./web-reader/', import.meta.url)),
    },
    {
      ...createWebSearchRegistration(webSearchDeps),
      directory: fileURLToPath(new URL('./web-search/', import.meta.url)),
    },
  ];
}
