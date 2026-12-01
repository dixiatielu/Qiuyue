import { resolve } from 'node:path';
import sharp from 'sharp';
import {
  defineApp,
  type AppContext,
  type AppDefinition,
  type AppManifest,
  type AppPublishEvent,
  type JsonSchema,
} from '../../app-sdk.js';
import type { BuiltinAppRegistration } from '../../app-registry.js';
import type { CredentialReader } from '../../credentials.js';

const environmentCredential: CredentialReader = name => process.env[name];
import { errorText } from '../../domain.js';
import { eventRef, type Store } from '../../store.js';
import {
  resolveEventImage as resolveHostEventImage,
  type ResolvedEventImage,
  type ThoughtContext,
  type ToolExtensions,
} from '../../tool-runtime.js';
import { ui } from '../../ui-language.js';
import type { fetchImage } from '../../web.js';
import {
  DrawingLibrary,
  drawingIdPattern,
  parseDrawingEvent,
  resolveDrawingMedia,
  type DrawingReference,
  type DrawingSource,
} from '../gallery/store.js';

export const DEFAULT_DRAWING_BASE_URL = 'https://api.openai.com/v1';
export const DEFAULT_DRAWING_MODEL = 'REPLACE_WITH_AN_IMAGE_MODEL';
export const DEFAULT_DRAWING_TIMEOUT_MS = 300_000;
export const DEFAULT_DRAWING_DIR = 'data/drawings';
export const DEFAULT_DRAWING_TOKEN_ENV = 'MODEL_API_KEY';

export const MAX_REFERENCE_IMAGES = 5;
export const ASPECT_RATIO_SIZES = {
  '1:1': '1024x1024',
  '16:9': '1536x1024',
  '9:16': '1024x1536',
  '4:3': '1536x1024',
  '3:4': '1024x1536',
} as const;
export type AspectRatio = keyof typeof ASPECT_RATIO_SIZES;
const SIZE_PATTERN = /^(?:auto|([1-9]\d{2,3})x([1-9]\d{2,3}))$/;

export const DRAWING_MANIFEST: AppManifest = {
  id: 'drawing',
  apiVersion: 3,
  name: 'Drawing',
  version: '1.0.0',
  description: 'Generate and edit images asynchronously through an OpenAI-compatible image endpoint.',
  category: 'creative',
  defaultEnabled: false,
  traits: {
    multiInstance: false,
    reload: 'hot',
    essential: false,
  },
  defaults: {
    baseUrl: DEFAULT_DRAWING_BASE_URL,
    model: DEFAULT_DRAWING_MODEL,
    timeoutMs: DEFAULT_DRAWING_TIMEOUT_MS,
    dir: DEFAULT_DRAWING_DIR,
  },
  configSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      baseUrl: {
        type: 'string',
        minLength: 1,
        title: 'API Base URL',
        description: 'OpenAI-compatible HTTP/HTTPS base URL without credentials, query parameters, or fragment.',
      },
      model: {
        type: 'string',
        minLength: 1,
        title: 'Image Model',
        description: 'Model identifier passed to /images/generations and /images/edits.',
      },
      timeoutMs: {
        type: 'integer',
        minimum: 1,
        title: 'Request Timeout (ms)',
        description: 'Per-request timeout in milliseconds.',
      },
      dir: {
        type: 'string',
        minLength: 1,
        title: 'Drawings Directory',
        description: 'Directory where generated images and thumbnails are stored.',
      },
      apiKeyEnv: {
        type: 'string',
        pattern: '^[A-Za-z_][A-Za-z0-9_]*$',
        credential: true,
        title: 'API Key Env Var',
        description: 'Optional credential environment variable fallback if instance tokenEnv is not set.',
      },
    },
  },
};

/** Validate the OpenAI-compatible drawing endpoint URL and model ID. */
export function validateDrawingEndpoint(baseUrl: unknown, model: unknown): void {
  let url: URL | undefined;
  if (typeof baseUrl === 'string') {
    try { url = new URL(baseUrl); } catch { /* reported below */ }
  }
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('drawing.baseUrl must be an HTTP/HTTPS URL without credentials, query parameters, or a fragment, such as https://api.openai.com/v1.');
  }
  if (typeof model !== 'string' || !model.trim()) {
    throw new Error('drawing.model must not be empty.');
  }
}

/** Map optional `aspect_ratio` / explicit `size` into a validated OpenAI-compatible `size` parameter; returns `{}` when both are omitted. */
export function resolvePaintSize(options?: { size?: string; aspectRatio?: AspectRatio }): { size?: string; aspectRatio?: AspectRatio } {
  const aspectRatio = options?.aspectRatio;
  if (aspectRatio !== undefined && !Object.hasOwn(ASPECT_RATIO_SIZES, aspectRatio)) {
    throw new Error(`aspect_ratio must be one of ${Object.keys(ASPECT_RATIO_SIZES).join(', ')}.`);
  }
  const rawSize = options?.size?.trim();
  if (rawSize !== undefined && rawSize !== '') {
    const match = SIZE_PATTERN.exec(rawSize);
    if (!match) throw new Error('size must be "auto" or "<width>x<height>" (e.g. 1024x1024, 1536x1024, 1024x1536).');
    if (rawSize !== 'auto') {
      const width = Number(match[1]);
      const height = Number(match[2]);
      if (width < 256 || width > 4096 || height < 256 || height > 4096) {
        throw new Error('size dimensions must each be between 256 and 4096 pixels.');
      }
    }
    return { size: rawSize, ...(aspectRatio ? { aspectRatio } : {}) };
  }
  if (aspectRatio) {
    return { size: ASPECT_RATIO_SIZES[aspectRatio], aspectRatio };
  }
  return {};
}

export interface ReferenceImageData {
  data: Buffer;
  mimeType: string;
  filename?: string;
}

export interface PaintOptions {
  images?: ReferenceImageData[];
  transparentBackground?: boolean;
  size?: string;
}

export interface PreparedReference {
  reference: DrawingReference;
  load(signal?: AbortSignal): Promise<{ data: Buffer; mimeType: string }> | { data: Buffer; mimeType: string };
}

/** Generates one image from a description, optionally guided by reference images. */
export interface Painter {
  readonly model: string;
  paint(prompt: string, signal?: AbortSignal, options?: PaintOptions): Promise<Buffer>;
}

export interface ImageClientConfig {
  readonly baseUrl: string;
  readonly model: string;
  readonly apiKeyEnv: string;
  readonly timeoutMs: number;
}

const extensions: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' };

/** An OpenAI-compatible /images/generations and /images/edits endpoint. A gateway may ignore optional parameters, so only what is needed is sent. */
export class ImageClient implements Painter {
  constructor(
    private config: ImageClientConfig,
    private request: typeof fetch = fetch,
    private credential: CredentialReader = environmentCredential,
  ) {}

  get model() {
    return this.config.model;
  }

  async paint(prompt: string, signal?: AbortSignal, options?: PaintOptions): Promise<Buffer> {
    const key = this.credential(this.config.apiKeyEnv);
    const base = this.config.baseUrl.replace(/\/+$/, '');
    const timeout = AbortSignal.any([AbortSignal.timeout(this.config.timeoutMs), ...(signal ? [signal] : [])]);
    const images = options?.images ?? [];
    let response: Response;
    if (images.length) {
      const form = new FormData();
      form.append('model', this.config.model);
      form.append('prompt', prompt);
      form.append('n', '1');
      if (options?.size) form.append('size', options.size);
      if (options?.transparentBackground) form.append('background', 'transparent');
      // OpenAI's /images/edits takes `image` for one file and `image[]` for multiple files.
      const field = images.length === 1 ? 'image' : 'image[]';
      images.forEach((image, index) => {
        const ext = extensions[image.mimeType] ?? 'png';
        form.append(field, new Blob([new Uint8Array(image.data)], { type: image.mimeType }), image.filename ?? `reference-${index + 1}.${ext}`);
      });
      response = await this.request(`${base}/images/edits`, {
        method: 'POST',
        headers: key ? { Authorization: `Bearer ${key}` } : {},
        body: form,
        signal: timeout,
      });
    } else {
      response = await this.request(`${base}/images/generations`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(key ? { Authorization: `Bearer ${key}` } : {}) },
        body: JSON.stringify({
          model: this.config.model,
          prompt,
          n: 1,
          ...(options?.size ? { size: options.size } : {}),
          ...(options?.transparentBackground ? { background: 'transparent' } : {}),
        }),
        signal: timeout,
      });
    }
    if (!response.ok) {
      // A refusal by the endpoint's safety system says why in error.message, which she needs to understand it.
      const reason = await response.json().then((body: { error?: { message?: unknown } } | null) => body?.error?.message, () => undefined);
      throw new Error(`The image request failed: HTTP ${response.status}${typeof reason === 'string' && reason ? `: ${reason.slice(0, 500)}` : '.'}`);
    }
    const body = await response.json() as { data?: { b64_json?: unknown }[] } | null;
    const data = body?.data?.[0]?.b64_json;
    if (typeof data !== 'string' || !data) throw new Error('The image response has no image data.');
    return Buffer.from(data, 'base64');
  }
}

/** What the bytes are, from their signature; an endpoint's stated format is not always what it sends. */
export function imageType(data: Buffer): string | undefined {
  if (data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'image/jpeg';
  if (data.subarray(0, 4).toString('latin1') === 'RIFF' && data.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
}

function isGif(data: Buffer): boolean {
  const header = data.subarray(0, 6).toString('latin1');
  return header === 'GIF87a' || header === 'GIF89a';
}

/** Normalize a reference image to PNG/JPEG/WebP accepted by /images/edits; GIF stickers are converted from their first frame to PNG. */
export async function prepareReferenceImage(data: Buffer, index = 0): Promise<ReferenceImageData> {
  const detected = imageType(data);
  if (detected) return { data, mimeType: detected, filename: `reference-${index + 1}.${extensions[detected]!}` };
  if (isGif(data)) {
    const png = await sharp(data, { limitInputPixels: 80_000_000 }).png().toBuffer();
    return { data: png, mimeType: 'image/png', filename: `reference-${index + 1}.png` };
  }
  throw new Error(`Reference image ${index + 1} is not a supported PNG, JPEG, WebP, or GIF image.`);
}

function formatReference(ref: DrawingReference, index: number): string {
  const target = ref.drawingId
    ? ref.drawingId
    : ref.url !== undefined
      ? `${ref.url} from ${eventRef(ref.eventId!)}`
      : `image ${ref.index} from ${eventRef(ref.eventId!)}`;
  return `Image ${index + 1}: ${target}`;
}

type UnderWayEntry = {
  prompt: string;
  startedAt: number;
  model: string;
  sources: string[];
  context: DrawingSource[];
  references?: DrawingReference[];
  transparentBackground?: boolean;
  size?: string;
  aspectRatio?: AspectRatio;
};
type UnderWay = Record<string, UnderWayEntry>;

export interface DrawingsRuntimeHooks {
  readonly storage?: AppContext['storage'];
  readonly publish?: (event: AppPublishEvent) => void;
  readonly background?: (work: (signal: AbortSignal) => void | Promise<void>) => void;
  readonly lifetimeSignal?: AbortSignal;
}

/**
 * Generated images (ADR-0018): each is generated apart from the thought that started it, since generation takes half a minute or more,
 * and comes back as a drawing event with the picture. Its file is kept, and its ID, `drawing:<uuid>`, stands for it wherever an image file goes.
 */
export class Drawings {
  private running = new Map<string, AbortController>();
  private work = new Set<Promise<void>>();
  private stopping = false;
  readonly library: DrawingLibrary;

  constructor(
    private store: Store,
    private painter: Painter,
    dir: string,
    private hooks?: DrawingsRuntimeHooks,
  ) {
    this.library = new DrawingLibrary(store.db, dir);
  }

  private getUnderWay(): UnderWay {
    if (this.hooks?.storage) {
      return this.hooks.storage.get<UnderWay>('drawingsUnderWay', {}) ?? {};
    }
    return this.store.setting<UnderWay>('drawingsUnderWay', {});
  }

  private setUnderWay(value: UnderWay): void {
    if (this.hooks?.storage) {
      this.hooks.storage.set('drawingsUnderWay', value);
    } else {
      this.store.setSetting('drawingsUnderWay', value);
    }
  }

  start(
    prompt: string,
    sources: string[],
    options?: { references?: PreparedReference[]; transparentBackground?: boolean; size?: string; aspectRatio?: AspectRatio },
  ) {
    if (this.stopping || this.hooks?.lifetimeSignal?.aborted) {
      throw new Error('The program is shutting down; image generation is unavailable.');
    }
    const prepared = options?.references ?? [];
    if (prepared.length > MAX_REFERENCE_IMAGES) {
      throw new Error(`At most ${MAX_REFERENCE_IMAGES} reference images may be included.`);
    }
    const { size, aspectRatio } = resolvePaintSize({ size: options?.size, aspectRatio: options?.aspectRatio });
    const transparentBackground = options?.transparentBackground === true ? true : undefined;
    const references = prepared.length ? prepared.map(item => item.reference) : undefined;
    const uniqueSources = [...new Set(sources)];
    const id = `drawing:${crypto.randomUUID()}`;
    const startedAt = Date.now();
    const context = this.library.sources(uniqueSources);

    // Kept until it finishes, so a drawing a restart cut short is reported rather than awaited forever.
    this.setUnderWay({
      ...this.getUnderWay(),
      [id]: {
        prompt,
        startedAt,
        model: this.painter.model,
        sources: uniqueSources,
        context,
        ...(references ? { references } : {}),
        ...(transparentBackground ? { transparentBackground } : {}),
        ...(size ? { size } : {}),
        ...(aspectRatio ? { aspectRatio } : {}),
      },
    });

    const controller = new AbortController();
    this.running.set(id, controller);

    const runPaint = (instanceSignal?: AbortSignal) => {
      const combined = instanceSignal ? AbortSignal.any([instanceSignal, controller.signal]) : controller.signal;
      return this.paint(id, prompt, startedAt, uniqueSources, context, prepared, transparentBackground, size, aspectRatio, combined);
    };

    let task: Promise<void>;
    if (this.hooks?.background) {
      let entered = false;
      let settled = false;
      let resolveDone!: () => void;
      task = new Promise<void>(resolvePromise => { resolveDone = resolvePromise; });
      let unlinkLifetimeAbort: (() => void) | undefined;
      let unlinkControllerAbort: (() => void) | undefined;
      const finish = () => {
        if (settled) return;
        settled = true;
        unlinkLifetimeAbort?.();
        unlinkLifetimeAbort = undefined;
        unlinkControllerAbort?.();
        unlinkControllerAbort = undefined;
        this.running.delete(id);
        this.work.delete(task);
        resolveDone();
      };
      this.work.add(task);
      const onPreEntryAbort = () => {
        queueMicrotask(() => {
          if (!entered) finish();
        });
      };
      const lifetimeSignal = this.hooks.lifetimeSignal;
      if (lifetimeSignal) {
        if (lifetimeSignal.aborted) {
          onPreEntryAbort();
        } else {
          lifetimeSignal.addEventListener('abort', onPreEntryAbort, { once: true });
          unlinkLifetimeAbort = () => lifetimeSignal.removeEventListener('abort', onPreEntryAbort);
        }
      }
      controller.signal.addEventListener('abort', onPreEntryAbort, { once: true });
      unlinkControllerAbort = () => controller.signal.removeEventListener('abort', onPreEntryAbort);

      try {
        this.hooks.background(async instanceSignal => {
          entered = true;
          unlinkLifetimeAbort?.();
          unlinkLifetimeAbort = undefined;
          unlinkControllerAbort?.();
          unlinkControllerAbort = undefined;
          try {
            await runPaint(instanceSignal);
          } finally {
            finish();
          }
        });
      } catch (error) {
        const { [id]: _rolledBack, ...rest } = this.getUnderWay();
        this.setUnderWay(rest);
        finish();
        throw error;
      }
    } else {
      task = runPaint().finally(() => {
        this.running.delete(id);
        this.work.delete(task);
      });
      this.work.add(task);
    }

    return {
      drawingId: id,
      status: 'drawing',
      ...(references ? { referenceCount: references.length } : {}),
      ...(transparentBackground ? { transparentBackground } : {}),
      ...(size ? { size } : {}),
      ...(aspectRatio ? { aspectRatio } : {}),
    };
  }

  private async paint(
    id: string,
    prompt: string,
    startedAt: number,
    sources: string[],
    context: DrawingSource[],
    prepared: PreparedReference[],
    transparentBackground: boolean | undefined,
    size: string | undefined,
    aspectRatio: AspectRatio | undefined,
    signal: AbortSignal,
  ) {
    const references = prepared.length ? prepared.map(item => item.reference) : undefined;
    let failure: string | undefined;
    try {
      const images: ReferenceImageData[] = [];
      for (const [index, item] of prepared.entries()) {
        signal.throwIfAborted();
        try {
          const loaded = await item.load(signal);
          signal.throwIfAborted();
          images.push(await prepareReferenceImage(loaded.data, index));
        } catch (error) {
          if (this.stopping || signal.aborted) return;
          throw new Error(`Could not load reference image ${index + 1}: ${errorText(error)}`);
        }
      }
      const paintOptions: PaintOptions | undefined =
        images.length || transparentBackground || size
          ? {
              ...(images.length ? { images } : {}),
              ...(transparentBackground ? { transparentBackground } : {}),
              ...(size ? { size } : {}),
            }
          : undefined;
      const data = await this.painter.paint(prompt, signal, paintOptions);
      if (this.stopping || signal.aborted) return;
      const type = imageType(data);
      if (!type) throw new Error('The image endpoint returned data that is not a PNG, JPEG, or WebP image.');
      await this.library.save(id, data, extensions[type]!, {
        prompt,
        model: this.painter.model,
        createdAt: Date.now(),
        sources: context,
        ...(references ? { references } : {}),
        ...(transparentBackground ? { transparentBackground } : {}),
        ...(size ? { size } : {}),
        ...(aspectRatio ? { aspectRatio } : {}),
      });
    } catch (error) {
      // Cut short by shutdown or reload, it stays under way and is reported at the next start.
      if (this.stopping || signal.aborted) return;
      failure = errorText(error);
    }
    if (this.stopping || signal.aborted) return;
    this.store.transaction(() => {
      const { [id]: _done, ...rest } = this.getUnderWay();
      this.setUnderWay(rest);
      this.finish(id, prompt, startedAt, sources, failure, references, transparentBackground, size, aspectRatio);
    });
  }

  private finish(
    id: string,
    prompt: string,
    startedAt: number,
    sources: string[],
    failure?: string,
    references?: DrawingReference[],
    transparentBackground?: boolean,
    size?: string,
    aspectRatio?: AspectRatio,
  ) {
    const refLine = references?.length ? `\nReferenced images: ${references.map(formatReference).join('; ')}` : '';
    const text =
      failure === undefined
        ? `Your generated image ${id} is ready; it follows as an image. Its description was: ${prompt}${refLine}\nTo send or use it, put ${id} where an image file goes: the file of an image segment in send_group_msg or send_private_msg, an entry of images in send_qzone_msg, or the file of add_custom_face.`
        : `Your image ${id} could not be generated: ${failure}\nIts description was: ${prompt}${refLine}`;
    const data = {
      drawingId: id,
      prompt,
      model: this.library.get(id)?.model,
      startedAt,
      sources,
      ...(references?.length ? { references } : {}),
      ...(transparentBackground ? { transparentBackground } : {}),
      ...(size ? { size } : {}),
      ...(aspectRatio ? { aspectRatio } : {}),
      ...(failure !== undefined ? { error: failure } : {}),
    };
    if (this.hooks?.publish) {
      this.hooks.publish({
        key: id,
        kind: 'drawing',
        origin: 'self',
        at: Date.now(),
        text,
        data,
      });
    } else {
      this.store.receive({
        key: id,
        kind: 'drawing',
        at: Date.now(),
        text,
        payload: { origin: 'self', ...data },
      });
    }
  }

  /** Keep completed images across event retention, and reconcile interrupted work with durable files. */
  async recover() {
    this.library.initialize();
    const scopedUnderWay = this.getUnderWay();
    const legacyUnderWay = this.hooks?.storage ? this.store.setting<UnderWay>('drawingsUnderWay', {}) : {};
    const underWay: UnderWay = { ...legacyUnderWay, ...scopedUnderWay };
    for (const [id, item] of Object.entries(underWay)) {
      await this.library.recoverGeneration(id, {
        prompt: item.prompt,
        model: item.model,
        createdAt: item.startedAt,
        sources: item.context,
        ...(item.references?.length ? { references: item.references } : {}),
        ...(item.transparentBackground ? { transparentBackground: true } : {}),
        ...(item.size ? { size: item.size } : {}),
        ...(item.aspectRatio ? { aspectRatio: item.aspectRatio } : {}),
      });
    }
    this.store.transaction(() => {
      for (const [id, { prompt, startedAt, sources, references, transparentBackground, size, aspectRatio }] of Object.entries(underWay)) {
        this.finish(
          id,
          prompt,
          startedAt,
          sources,
          this.library.image(id) ? undefined : 'The program restarted while the image was being generated.',
          references,
          transparentBackground,
          size,
          aspectRatio,
        );
      }
      this.setUnderWay({});
      if (this.hooks?.storage && Object.keys(legacyUnderWay).length) {
        this.store.setSetting('drawingsUnderWay', {});
      }
    });
  }

  image(id: string) {
    return this.library.image(id);
  }

  media(id: string) {
    return this.library.media(id);
  }

  markSeen(id: string) {
    this.library.markSeen(id);
  }

  async stop() {
    this.stopping = true;
    for (const controller of this.running.values()) controller.abort();
    await Promise.allSettled(this.work);
  }

  async idle() {
    await Promise.allSettled(this.work);
  }
}

export type EventImageResolver = (args: { id: string; index?: number; url?: string }) => ResolvedEventImage;

function resolveReferences(
  drawings: Drawings,
  resolveEventImageFn: EventImageResolver,
  items: { drawingId?: string; event?: string; index?: number; url?: string }[] | undefined,
): { prepared: PreparedReference[]; eventIds: string[] } {
  if (!items?.length) return { prepared: [], eventIds: [] };
  if (items.length > MAX_REFERENCE_IMAGES) {
    throw new Error(`At most ${MAX_REFERENCE_IMAGES} reference images may be included.`);
  }
  const prepared: PreparedReference[] = [];
  const eventIds: string[] = [];
  for (const [i, item] of items.entries()) {
    const hasDrawing = item.drawingId !== undefined;
    const hasEvent = item.event !== undefined || item.index !== undefined || item.url !== undefined;
    if (hasDrawing === hasEvent) {
      throw new Error(`Reference image ${i + 1} must specify either drawingId or event (with index or url), not both.`);
    }
    if (hasDrawing) {
      const id = item.drawingId!;
      if (!drawingIdPattern.test(id)) throw new Error(`Reference image ${i + 1} has an invalid drawingId.`);
      const picture = drawings.image(id);
      if (!picture) throw new Error(`Image ${id} does not exist or has been removed.`);
      prepared.push({ reference: { drawingId: id }, load: () => picture });
    } else {
      if (!item.event) throw new Error(`Reference image ${i + 1} needs an event ID when using index or url.`);
      const resolved = resolveEventImageFn({ id: item.event, index: item.index, url: item.url });
      const parsedDrawing = item.index === 0 ? parseDrawingEvent(resolved.event) : undefined;
      if (parsedDrawing && !drawings.image(parsedDrawing.drawingId)) {
        throw new Error(resolved.unavailable);
      }
      eventIds.push(resolved.event.id);
      prepared.push({
        reference:
          item.url !== undefined
            ? { eventId: resolved.event.id, url: resolved.url! }
            : { eventId: resolved.event.id, index: item.index! },
        load: signal => resolved.load(signal),
      });
    }
  }
  return { prepared, eventIds };
}

const referenceImageSchema: JsonSchema = {
  type: 'object',
  properties: {
    drawingId: {
      type: 'string',
      pattern: drawingIdPattern.source,
      description: 'Permanent drawing:<uuid> ID of one of your saved gallery images',
    },
    event: {
      type: 'string',
      minLength: 1,
      maxLength: 100,
      description: 'Event ID or #xxxxxxxx ref containing the image (same as view_event_image)',
    },
    index: {
      type: 'integer',
      minimum: 0,
      description: 'Image index (starting at 0) in event, for a message image or drawing event',
    },
    url: {
      type: 'string',
      minLength: 1,
      maxLength: 2000,
      description: 'Exact image URL present in event, such as a Qzone post, note, or sticker detail',
    },
  },
};

export function drawingCredentialProblems(
  options: { enabled: boolean; tokenEnv?: string },
  credential: CredentialReader = environmentCredential,
): string[] {
  const keyEnv = options.tokenEnv || DEFAULT_DRAWING_TOKEN_ENV;
  return options.enabled && !credential(keyEnv)
    ? [ui(`Missing ${keyEnv} for image generation.`, `缺少图像生成所需的 ${keyEnv}。`)]
    : [];
}

export interface DrawingController {
  readonly dir: string;
  readonly drawings: Drawings;
  readonly tokenEnv: string;
}

export interface DrawingAppDeps {
  readonly store: Store;
  /** Optional base directory (e.g. config directory) for resolving relative `settings.dir` paths. */
  readonly baseDir?: string;
  /** Optional custom Painter override (e.g. deterministic test double). */
  readonly painter?: Painter;
  /** Optional custom `fetch` implementation for `ImageClient`. */
  readonly fetch?: typeof fetch;
  /** Optional host extensions or custom resolver used for referencing images inside events (`{ event, index | url }`). */
  readonly host?: Pick<ToolExtensions, 'images'>;
  readonly resolveEventImage?: EventImageResolver;
  readonly fetchImage?: typeof fetchImage;
  /** Optional accessor to the active thought context so referenced events join `thought.sources` and `thought.triggers` populate provenance. */
  readonly getThoughtContext?: () => ThoughtContext | undefined;
  /** Optional fallback tokenEnv when `ctx.tokenEnv` is not set (e.g. standalone tests). */
  readonly tokenEnv?: string;
  /** Optional callback invoked when the drawing instance starts with its active controller. */
  readonly onReady?: (controller: DrawingController) => void;
}

type TokenAwareContext = AppContext & { readonly tokenEnv?: string };

/** Build the unified App SDK v3 definition for the built-in `drawing` singleton App. */
export function createDrawingApp(deps: DrawingAppDeps): AppDefinition {
  return defineApp({
    ...DRAWING_MANIFEST,
    setup(ctx) {
      const baseUrl = typeof ctx.settings.baseUrl === 'string' ? ctx.settings.baseUrl : DEFAULT_DRAWING_BASE_URL;
      const model = typeof ctx.settings.model === 'string' ? ctx.settings.model : DEFAULT_DRAWING_MODEL;
      const timeoutMs =
        typeof ctx.settings.timeoutMs === 'number' && Number.isSafeInteger(ctx.settings.timeoutMs) && ctx.settings.timeoutMs > 0
          ? ctx.settings.timeoutMs
          : DEFAULT_DRAWING_TIMEOUT_MS;
      const rawDir =
        typeof ctx.settings.dir === 'string' && ctx.settings.dir.trim()
          ? ctx.settings.dir.trim()
          : DEFAULT_DRAWING_DIR;
      const dir = deps.baseDir ? resolve(deps.baseDir, rawDir) : rawDir;
      const tokenEnv =
        (ctx as TokenAwareContext).tokenEnv
        ?? deps.tokenEnv
        ?? (typeof ctx.settings.apiKeyEnv === 'string' && ctx.settings.apiKeyEnv.trim() ? ctx.settings.apiKeyEnv.trim() : undefined)
        ?? DEFAULT_DRAWING_TOKEN_ENV;

      if (!deps.painter) {
        validateDrawingEndpoint(baseUrl, model);
      }

      const painter: Painter =
        deps.painter
        ?? new ImageClient(
          { baseUrl, model, apiKeyEnv: tokenEnv, timeoutMs },
          deps.fetch ?? fetch,
          name => ctx.credential(name),
        );

      const drawings = new Drawings(deps.store, painter, dir, {
        storage: ctx.storage,
        publish: event => ctx.publish(event),
        background: work => ctx.background(work),
        lifetimeSignal: ctx.signal,
      });

      const resolveEventImageFn: EventImageResolver =
        deps.resolveEventImage
        ?? (args => resolveHostEventImage(deps.store, deps.host ?? { images: () => [] }, args, deps.fetchImage));

      ctx.tool({
        name: 'imagen',
        description:
          "Generate a new image from a text description, or edit or create a new image using reference images (photorealistic photos, illustrations, stickers, diagrams, etc.): something you want to create, or what someone asked for if you want to. Generation takes half a minute or more, so this returns at once and the finished image comes to you later as a drawing observation with its picture; carry on meanwhile. Omit images to generate from scratch; pass images (up to 5, in order as Image 1, Image 2, ...) to edit an image, transfer its style, combine references, or generate a new image inspired by them. Each reference can be one of your saved gallery images (drawingId—use search_drawings with reference:true or character-sheet tag to reuse consistent character/style anchors) or an image from any event you can view (event with index or exact url, as in view_event_image). View an image with view_event_image or view_drawing before referencing it if you have not seen it yet. The image generator sees only your prompt and the images you pass here—not your conversation—so describe subject, composition, style, lighting, colors, and any text in full; when referencing or editing images, name each image's role (Image 1, Image 2, ...) and state clearly what to keep and what to change. Optionally pass aspect_ratio (1:1, 16:9, 9:16, 4:3, 3:4) or an explicit size (such as 1024x1024, 1536x1024, 1024x1536) when framing matters, and set transparent_background true only when transparency is needed (such as stickers or cutouts). Once you have seen the finished picture, send or use it by putting its returned drawing ID where an image file goes.",
        parameters: {
          type: 'object',
          required: ['prompt'],
          properties: {
            prompt: {
              type: 'string',
              description:
                'A complete description of the image to generate, or clear editing/reference instructions naming Image 1, Image 2, ... and stating what to keep and what to change',
              minLength: 1,
              maxLength: 4000,
            },
            images: {
              type: 'array',
              items: referenceImageSchema,
              maxItems: MAX_REFERENCE_IMAGES,
              description:
                'Optional reference images (up to 5, ordered as Image 1, Image 2, ...) for editing, style transfer, composition, or generating a new image from references. Omit for text-to-image. Each item specifies either drawingId or event with exactly one of index or url.',
            },
            aspect_ratio: {
              type: 'string',
              enum: ['1:1', '16:9', '9:16', '4:3', '3:4'],
              description:
                'Optional framing aspect ratio mapped to standard OpenAI sizes (1:1 -> 1024x1024, 16:9 / 4:3 -> 1536x1024, 9:16 / 3:4 -> 1024x1536). Omit for the endpoint default.',
            },
            size: {
              type: 'string',
              pattern: '^(auto|[1-9][0-9]{2,3}x[1-9][0-9]{2,3})$',
              description:
                'Optional explicit output size such as 1024x1024, 1536x1024, 1024x1536, or auto (overrides aspect_ratio when both are provided). Omit for the endpoint default.',
            },
            transparent_background: {
              type: 'boolean',
              description:
                'Set true only when a transparent background is needed (such as stickers, cutouts, or icons); omit or set false otherwise. For edits, existing transparency is preserved unless requested otherwise.',
            },
          },
        },
        readOnly: false,
        experienceKind: 'drawing',
        execute: (args: {
          prompt: string;
          images?: { drawingId?: string; event?: string; index?: number; url?: string }[];
          aspect_ratio?: AspectRatio;
          size?: string;
          transparent_background?: boolean;
        }) => {
          // Validate size/aspect_ratio before mutating thought sources.
          const resolvedSize = resolvePaintSize({ size: args.size, aspectRatio: args.aspect_ratio });
          const { prepared, eventIds } = resolveReferences(drawings, resolveEventImageFn, args.images);
          const thought = deps.getThoughtContext?.();
          if (thought) {
            for (const eventId of eventIds) thought.sources.add(eventId);
          }
          const triggers = thought ? [...thought.triggers] : [];
          return drawings.start(args.prompt, [...triggers, ...eventIds], {
            ...(prepared.length ? { references: prepared } : {}),
            ...(args.transparent_background ? { transparentBackground: true } : {}),
            ...(resolvedSize.size ? { size: resolvedSize.size } : {}),
            ...(resolvedSize.aspectRatio ? { aspectRatio: resolvedSize.aspectRatio } : {}),
          });
        },
      });

      ctx.activity({
        activity: 'Generate or edit an image',
        tools: ['imagen'],
        instructions:
          'You can create an image from scratch, or edit or build on your own gallery works or pictures from your chats and feeds, on your own initiative or when someone asks if you want to. Generation runs in the background and the result arrives as an observation. See the finished picture before deciding whether to share it, post it, or keep it for yourself.',
      });

      ctx.images(event => {
        const parsed = parseDrawingEvent(event);
        if (!parsed) return [];
        const id = parsed.drawingId;
        const ref = eventRef(event.id);
        return [
          {
            label: `The following is your generated image ${id} from ${ref}`,
            unavailable: `There is no picture, or its file has been removed: ${id}.`,
            deferred: `Your generated image ${id} from ${ref} was not loaded due to the context limit; use view_event_image with index 0 to view it.`,
            autoView: parsed.error === undefined,
            priority: 'primary',
            load: () => drawings.image(id),
            onShown: () => drawings.markSeen(id),
          },
        ];
      });

      ctx.resolveMedia(value => resolveDrawingMedia(drawings, value));

      ctx.display({
        projectEvent: (event, imageUrl) => {
          const parsed = parseDrawingEvent(event);
          if (!parsed) return undefined;
          if (parsed.error !== undefined) {
            return {
              sourceName: 'Drawing',
              message: {
                direction: 'incoming',
                parts: [{ kind: 'text', text: event.text }],
              },
            };
          }
          const url = imageUrl(parsed.drawingId);
          return {
            sourceName: 'Drawing',
            message: {
              direction: 'incoming',
              parts: [
                { kind: 'image', text: parsed.drawingId, ...(url ? { url } : {}) },
                ...(parsed.prompt ? [{ kind: 'text' as const, text: parsed.prompt }] : []),
              ],
            },
          };
        },
      });

      ctx.onStart(async () => {
        await drawings.recover();
        deps.onReady?.({ dir, drawings, tokenEnv });
      });

      ctx.onDispose(() => drawings.stop());
    },
  });
}

/** Built-in registration entry for `AppRegistry`. */
export function createDrawingRegistration(deps: DrawingAppDeps): BuiltinAppRegistration {
  return {
    manifest: DRAWING_MANIFEST,
    definition: () => createDrawingApp(deps),
  };
}
