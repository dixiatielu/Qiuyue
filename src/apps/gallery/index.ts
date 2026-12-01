import { resolve } from 'node:path';
import { defineApp, type AppCall, type AppDefinition, type AppManifest, type JsonSchema } from '../../app-sdk.js';
import type { BuiltinAppRegistration } from '../../app-registry.js';
import { errorText } from '../../domain.js';
import type { SemanticSource } from '../../embedding.js';
import type { Store } from '../../store.js';
import {
  DrawingLibrary,
  drawingIdPattern,
  drawingText,
  galleryImageViewer,
  galleryMediaPreviewUrl,
  parseDrawingEvent,
  resolveDrawingMedia,
  validateDrawingQuery,
  type DrawingPatch,
  type DrawingQuery,
} from './store.js';

export * from './store.js';

export const DEFAULT_GALLERY_DIR = 'data/drawings';
const DEFAULT_GALLERY_SEARCH_THRESHOLD = 0.55;

export const GALLERY_MANIFEST: AppManifest = {
  id: 'gallery',
  apiVersion: 3,
  name: 'Gallery',
  version: '1.0.0',
  description: 'Browse, search, organize, and reuse your saved generated images.',
  category: 'creative',
  defaultEnabled: true,
  traits: {
    multiInstance: false,
    reload: 'hot',
    essential: false,
  },
  defaults: {},
  configSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      dir: {
        type: 'string',
        minLength: 1,
        title: 'Gallery Directory',
        description: 'Directory where saved generated images and thumbnails live. Defaults to apps.drawing.settings.dir or data/drawings.',
      },
    },
  },
};

type LocalImageAttachCall = AppCall & {
  attachImageData?: (label: string, image: { data: Uint8Array; mimeType: string }) => void;
};

/** Indexing belongs to this app instance; disposal and a failed reload leave no duplicate workers. */
export class GalleryRecall {
  private controller = new AbortController();
  private work?: Promise<void>;
  private retry?: ReturnType<typeof setTimeout>;
  private paused = false;
  private rejected = new Set<string>();
  private unlinkLifetime?: () => void;

  constructor(
    private library: DrawingLibrary,
    private semantics: SemanticSource,
    private store: Store,
    private threshold: number,
    lifetimeSignal?: AbortSignal,
    private schedule?: (work: (signal: AbortSignal) => Promise<void>) => void,
  ) {
    if (lifetimeSignal) {
      if (lifetimeSignal.aborted) {
        this.controller.abort(lifetimeSignal.reason);
      } else {
        const onAbort = () => this.controller.abort(lifetimeSignal.reason);
        lifetimeSignal.addEventListener('abort', onAbort, { once: true });
        this.unlinkLifetime = () => lifetimeSignal.removeEventListener('abort', onAbort);
      }
    }
  }

  index() {
    if (this.paused || this.controller.signal.aborted || this.work) return;
    clearTimeout(this.retry);
    const run = async () => {
      try {
        await this.drain();
      } catch (error) {
        if (this.controller.signal.aborted) return;
        this.store.log('recall_error', { stage: 'gallery', message: errorText(error) });
        if (!this.paused) {
          this.retry = setTimeout(() => this.index(), 60_000);
          this.retry.unref();
        }
      }
    };
    if (this.schedule) {
      let entered = false;
      let settled = false;
      let done!: () => void;
      const tracker = new Promise<void>(resolvePromise => { done = resolvePromise; });
      let unlinkAbort: (() => void) | undefined;
      const finish = () => {
        if (settled) return;
        settled = true;
        unlinkAbort?.();
        unlinkAbort = undefined;
        if (this.work === tracker) this.work = undefined;
        done();
      };
      this.work = tracker;
      const abortSignal = this.controller.signal;
      const onAbort = () => {
        queueMicrotask(() => {
          if (!entered) finish();
        });
      };
      if (abortSignal.aborted) {
        onAbort();
      } else {
        abortSignal.addEventListener('abort', onAbort, { once: true });
        unlinkAbort = () => abortSignal.removeEventListener('abort', onAbort);
      }
      try {
        this.schedule(async () => {
          entered = true;
          unlinkAbort?.();
          unlinkAbort = undefined;
          try {
            await run();
          } finally {
            finish();
          }
        });
      } catch {
        // Instance is quiesced or not yet active; clear tracker without failing the caller.
        finish();
      }
    } else {
      this.work = run().finally(() => {
        this.work = undefined;
      });
    }
  }

  private async drain() {
    while (!this.paused && !this.controller.signal.aborted) {
      const item = this.library.unindexed(this.semantics.model).find(entry => !this.rejected.has(`${entry.id}:${drawingText(entry)}`));
      if (!item) return;
      try {
        const [vector] = await this.semantics.embed([drawingText(item)], this.controller.signal);
        this.controller.signal.throwIfAborted();
        this.library.saveVector(item, this.semantics.model, vector!);
      } catch (error) {
        if ([400, 413, 422].includes((error as { status?: number }).status ?? 0)) {
          this.rejected.add(`${item.id}:${drawingText(item)}`);
          continue;
        }
        throw error;
      }
    }
  }

  async search(
    options: DrawingQuery,
    signal?: AbortSignal,
  ): Promise<ReturnType<DrawingLibrary['search']> & { retrieval: 'hybrid' | 'keywords' | 'recent'; semanticUnavailable?: boolean }> {
    validateDrawingQuery(options);
    if (options.query?.trim()) {
      try {
        const [query] = await this.semantics.embed(
          [options.query],
          AbortSignal.any([this.controller.signal, ...(signal ? [signal] : [])]),
        );
        this.controller.signal.throwIfAborted();
        signal?.throwIfAborted();
        return { ...this.library.search(options, this.library.similar(this.semantics.model, query!, this.threshold)), retrieval: 'hybrid' };
      } catch {
        this.controller.signal.throwIfAborted();
        signal?.throwIfAborted();
        return { ...this.library.search(options), retrieval: 'keywords', semanticUnavailable: true };
      }
    }
    return { ...this.library.search(options), retrieval: 'recent' };
  }

  quiesce() {
    this.paused = true;
    clearTimeout(this.retry);
    return () => {
      this.paused = false;
      this.index();
    };
  }

  async idle() {
    await this.work;
  }

  async stop() {
    this.paused = true;
    clearTimeout(this.retry);
    this.unlinkLifetime?.();
    this.unlinkLifetime = undefined;
    this.controller.abort();
    await this.work;
  }
}

export interface GalleryController {
  readonly dir: string;
  readonly library: DrawingLibrary;
  readonly recall?: GalleryRecall;
  manage(command: string, args: Record<string, any>): unknown;
  imageViewer(label: string): string | undefined;
  mediaPreviewUrl(value: string): string | undefined;
}

export interface GalleryAppDeps {
  readonly store: Store;
  /**
   * Default drawings directory inherited from `apps.drawing.settings.dir` when configured,
   * falling back to `'data/drawings'`. Overridden by `apps.gallery.settings.dir` when explicitly set.
   */
  readonly defaultDir?: string | (() => string | undefined);
  /** Optional base directory (e.g. config directory) for resolving relative `dir` paths. */
  readonly baseDir?: string;
  /** Optional semantic embedding source for hybrid search and background vector indexing. */
  readonly semantics?: SemanticSource;
  /** Cosine similarity threshold for semantic gallery search (defaults to `0.55`). */
  readonly searchThreshold?: number;
  /**
   * Optional check for whether the `drawing` app is currently enabled.
   * When `drawing` is disabled, gallery's image hook serves saved pictures for drawing events.
   */
  readonly isDrawingEnabled?: () => boolean;
  /** Optional callback invoked when the gallery app instance sets up its active library and controller. */
  readonly onReady?: (controller: GalleryController) => void;
}

/**
 * Resolve the effective gallery directory:
 * - Uses explicit `apps.gallery.settings.dir` when provided,
 * - Otherwise inherits `apps.drawing.settings.dir` via `defaultDir`,
 * - Falling back to `'data/drawings'`, resolved against `baseDir` if relative.
 */
export function resolveGalleryDir(
  settings: Readonly<Record<string, unknown>>,
  options: {
    defaultDir?: string | (() => string | undefined);
    baseDir?: string;
  } = {},
): string {
  const configured = typeof settings.dir === 'string' && settings.dir.trim() ? settings.dir.trim() : undefined;
  const inheritedRaw = typeof options.defaultDir === 'function' ? options.defaultDir() : options.defaultDir;
  const inherited = typeof inheritedRaw === 'string' && inheritedRaw.trim() ? inheritedRaw.trim() : undefined;
  const chosen = configured ?? inherited ?? DEFAULT_GALLERY_DIR;
  return options.baseDir ? resolve(options.baseDir, chosen) : chosen;
}

const drawingIdSchema: JsonSchema = {
  type: 'string',
  pattern: drawingIdPattern.source,
  description: 'Permanent drawing:<uuid> ID',
};

const tagsSchema: JsonSchema = {
  type: 'array',
  items: { type: 'string', minLength: 1, maxLength: 60 },
  maxItems: 20,
};

/** Build the unified App SDK v3 definition for the built-in `gallery` singleton App. */
export function createGalleryApp(deps: GalleryAppDeps): AppDefinition {
  return defineApp({
    ...GALLERY_MANIFEST,
    setup(ctx) {
      const dir = resolveGalleryDir(ctx.settings, {
        defaultDir: deps.defaultDir,
        baseDir: deps.baseDir,
      });
      const library = new DrawingLibrary(deps.store.db, dir);
      const recall = deps.semantics
        ? new GalleryRecall(
            library,
            deps.semantics,
            deps.store,
            deps.searchThreshold ?? DEFAULT_GALLERY_SEARCH_THRESHOLD,
            ctx.signal,
            work => ctx.background(work),
          )
        : undefined;
      let unsubscribe: (() => void) | undefined;

      const changed = (id: string) => {
        deps.store.log('gallery_changed', { id });
        recall?.index();
      };

      const controller: GalleryController = {
        dir,
        library,
        ...(recall ? { recall } : {}),
        manage: (command, args) => {
          if (typeof args.id !== 'string' || !Number.isSafeInteger(args.revision)) {
            throw new Error('A drawing ID and revision are required.');
          }
          if (command === 'update') {
            const item = library.update(args.id, args.changes as DrawingPatch, args.revision);
            changed(args.id);
            return item;
          }
          if (command === 'delete') {
            const result = library.delete(args.id, args.revision);
            changed(args.id);
            return result;
          }
          throw new Error('Unknown gallery management command.');
        },
        imageViewer: galleryImageViewer,
        mediaPreviewUrl: galleryMediaPreviewUrl,
      };

      ctx.tool({
        name: 'search_drawings',
        description:
          'Find your saved images by subject, style, colors, creation prompt, or origin. Search before recreating an old image someone asks for, and pass reference:true (or tags such as reference / character-sheet) to find reusable character sheets or style anchors for reference-guided imagen calls. With no query, browse recent works. Results contain permanent IDs and text, not pictures; use view_drawing to inspect a candidate. Preserve the original social context when deciding where to share it.',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', maxLength: 500 },
            from: { type: 'string', description: 'Inclusive ISO time with timezone' },
            to: { type: 'string', description: 'Inclusive ISO time with timezone' },
            person: { type: 'string', description: 'Canonical person reference involved in the creation' },
            conversation: { type: 'string', description: 'Canonical conversation reference of the creation' },
            tags: tagsSchema,
            favorite: { type: 'boolean' },
            reference: {
              type: 'boolean',
              description: 'Filter for reusable reference anchor images such as character sheets (reference: true) or ordinary works (reference: false)',
            },
            includeArchived: { type: 'boolean' },
            needsDescription: { type: 'boolean' },
            limit: { type: 'integer', minimum: 1, maximum: 20 },
            offset: { type: 'integer', minimum: 0 },
          },
        },
        readOnly: true,
        review: true,
        execute: async (args: DrawingQuery, call) => {
          const result = recall ? await recall.search(args, call.signal) : { ...library.search(args), retrieval: 'keywords' };
          call.signal.throwIfAborted();
          return result;
        },
      });

      ctx.tool({
        name: 'view_drawing',
        description:
          'View one of your saved images, its original prompt, creation context and actual usage outcomes. Works even after its original chat record expires. A prompt says what was requested; only the attached image shows the result. Use its permanent ID in existing message image files, Qzone images or add_custom_face.',
        parameters: {
          type: 'object',
          required: ['id'],
          properties: {
            id: drawingIdSchema,
          },
        },
        readOnly: true,
        review: true,
        execute: (args: { id: string }, call) => {
          const item = library.detail(args.id);
          if (!item) throw new Error('Drawing does not exist.');
          const detail = { ...item, uses: item.uses.slice(0, 20), totalUses: item.uses.length };
          const picture = library.image(args.id);
          if (!picture) {
            return { ...detail, message: 'The image is unavailable or deleted; it cannot be viewed or reused.' };
          }
          library.markSeen(args.id);
          // Attach binary image block cleanly without serializing megabytes of base64 into JSON text (ADR-0018).
          (call as LocalImageAttachCall).attachImageData?.(`Your saved image ${args.id}`, {
            data: picture.data,
            mimeType: picture.mimeType,
          });
          return detail;
        },
      });

      ctx.tool({
        name: 'update_drawing',
        description:
          'Organize one of your images: title it, describe what you actually saw, add tags or a personal note, favorite it, mark it as a reusable reference anchor (reference:true, and tags like reference or character-sheet for consistent characters/styles), or archive it out of default searches. View it before writing a visual description; do not infer the result from its prompt. This never changes the image or its original prompt. Archived works can be restored with archived:false.',
        parameters: {
          type: 'object',
          required: ['id'],
          properties: {
            id: drawingIdSchema,
            title: { type: 'string', minLength: 1, maxLength: 160 },
            description: { type: 'string', maxLength: 2000 },
            tags: tagsSchema,
            note: { type: 'string', maxLength: 2000 },
            favorite: { type: 'boolean' },
            reference: {
              type: 'boolean',
              description: 'Mark true for reusable reference anchors (e.g. your character sheet, outfit reference, or recurring style anchor); set false to unmark',
            },
            archived: { type: 'boolean' },
          },
        },
        readOnly: false,
        execute: ({ id, ...changes }: { id: string } & DrawingPatch) => {
          const item = library.update(id, changes, undefined, true);
          changed(id);
          return { id, revision: item.revision };
        },
      });

      ctx.observe(events =>
        events.some(event => {
          const parsed = parseDrawingEvent(event);
          return parsed !== undefined && parsed.error === undefined;
        })
          ? [
              'Your completed images are saved in your gallery. After seeing the actual picture, you may use update_drawing to give it a title, description, and tags for finding it later (set reference:true and tags like character-sheet or reference for reusable character/style anchors).',
            ]
          : [],
      );

      // The generator supplies the completion picture while enabled; gallery still supplies saved images when generation is off.
      ctx.images(event => {
        const parsed = parseDrawingEvent(event);
        if (!parsed) return [];
        if (event.kind !== 'app:gallery:drawing' && deps.isDrawingEnabled?.()) return [];
        const id = parsed.drawingId;
        return [
          {
            label: `Your saved image ${id}`,
            unavailable: `Image ${id} is unavailable.`,
            deferred: `Use view_drawing with id ${id} to see this image.`,
            autoView: parsed.error === undefined,
            priority: 'primary',
            load: () => library.image(id),
            onShown: () => library.markSeen(id),
          },
        ];
      });

      ctx.resolveMedia(value => resolveDrawingMedia(library, value));
      ctx.imageViewer?.(galleryImageViewer);
      ctx.mediaPreviewUrl?.(galleryMediaPreviewUrl);
      ctx.manage?.(controller.manage);

      ctx.display({
        projectEvent: (event, imageUrl) => {
          const parsed = parseDrawingEvent(event);
          if (!parsed) return undefined;
          if (parsed.error !== undefined) {
            return {
              sourceName: 'Gallery',
              message: {
                direction: 'incoming',
                parts: [{ kind: 'text', text: event.text }],
              },
            };
          }
          const saved = library.get(parsed.drawingId);
          const url = imageUrl(parsed.drawingId);
          return {
            sourceName: 'Gallery',
            message: {
              direction: 'incoming',
              parts: [
                { kind: 'image', text: saved?.title || parsed.drawingId, ...(url ? { url } : {}) },
                ...(parsed.prompt ? [{ kind: 'text' as const, text: parsed.prompt }] : []),
              ],
            },
          };
        },
      });

      ctx.onStart(() => {
        library.initialize();
        library.recoverDeletions();
        unsubscribe = deps.store.subscribe(notice => {
          if (notice.kind === 'environment' && parseDrawingEvent(notice.event)) {
            recall?.index();
          }
        });
        recall?.index();
        deps.onReady?.(controller);
      });

      ctx.onDispose(async () => {
        unsubscribe?.();
        unsubscribe = undefined;
        await recall?.stop();
      });
    },
  });
}

/** Built-in registration entry for `AppRegistry`. */
export function createGalleryRegistration(deps: GalleryAppDeps): BuiltinAppRegistration {
  return {
    manifest: GALLERY_MANIFEST,
    definition: () => createGalleryApp(deps),
  };
}
