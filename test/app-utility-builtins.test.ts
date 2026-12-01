import test from 'node:test';
import assert from 'node:assert/strict';
import dns from 'node:dns/promises';
import { once } from 'node:events';
import http from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import sharp from 'sharp';
import { AppHost } from '../src/app-host.js';
import { AppManager, type AppsRuntimeConfig } from '../src/app-manager.js';
import { resolveAppTraits, validateAppManifest, validateSettings } from '../src/app-manifest.js';
import { AppRegistry } from '../src/app-registry.js';
import type { AppCall, AppContext, AppTool } from '../src/app-sdk.js';
import { projectEventDisplay } from '../src/display-message.js';
import type { SemanticSource } from '../src/embedding.js';
import { Store, eventRef } from '../src/store.js';
import { ToolRuntime, resolveEventImage, type ThoughtContext } from '../src/tool-runtime.js';
import {
  BUILTIN_APP_IDS,
  createBuiltinAppRegistrations,
  createStaticBuiltinRegistrations,
} from '../src/apps/index.js';
import {
  DRAWING_MANIFEST,
  ImageClient,
  createDrawingApp,
  createDrawingRegistration,
  drawingCredentialProblems,
  imageType,
  prepareReferenceImage,
  resolvePaintSize,
  type DrawingController,
  type PaintOptions,
  type Painter,
} from '../src/apps/drawing/index.js';
import {
  DrawingLibrary,
  GALLERY_MANIFEST,
  GalleryRecall,
  GalleryStore,
  createGalleryApp,
  createGalleryRegistration,
  galleryImageViewer,
  galleryMediaPreviewUrl,
  isReferenceAnchor,
  resolveGalleryDir,
  type GalleryController,
} from '../src/apps/gallery/index.js';
import {
  WEB_READER_MANIFEST,
  WebReader,
  createWebReaderApp,
  createWebReaderRegistration,
  extractHtmlArticle,
} from '../src/apps/web-reader/index.js';
import {
  WEB_SEARCH_MANIFEST,
  WebSearch,
  createWebSearchApp,
  createWebSearchRegistration,
  webSearchCredentialWarnings,
} from '../src/apps/web-search/index.js';
import { config as makeBaseConfig, deferred } from './helpers.js';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');
const jpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);

function makeTempDir(prefix = 'qiuyue-app-utility-'): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeThought(store: Store, reviewing = false): ThoughtContext {
  return {
    generation: store.settings().generation,
    sources: new Set(),
    triggers: new Set(),
    lifeOnly: false,
    reviewing,
  };
}

function makeControlledPainter(model = 'test-painter') {
  const calls: string[] = [];
  const options: (PaintOptions | undefined)[] = [];
  const pending: ReturnType<typeof deferred<Buffer | Error>>[] = [];
  const value: Painter = {
    model,
    paint: async (prompt, signal, opts) => {
      calls.push(prompt);
      options.push(opts);
      const next = deferred<Buffer | Error>();
      pending.push(next);
      signal?.addEventListener('abort', () => next.resolve(new Error('aborted')), { once: true });
      const result = await next.promise;
      if (result instanceof Error) throw result;
      return result;
    },
  };
  return {
    value,
    calls,
    options,
    finish: (result: Buffer | Error, index = 0) => pending[index]!.resolve(result),
    waitCall: async (index = 0) => {
      while (pending.length <= index) await new Promise(r => setImmediate(r));
    },
  };
}

function parseJsonResult(result: { content: { type: string; text?: string }[] }): any {
  const first = result.content[0];
  assert.ok(first && first.type === 'text' && typeof first.text === 'string');
  return JSON.parse(first.text);
}

// ============================================================================
// 1. Static Manifest, AppRegistry, configSchema & Credential Discovery
// ============================================================================

test('all 4 singleton utility/creative manifests validate via AppRegistry and validateSettings', () => {
  const store = new Store(':memory:');
  try {
    const registry = new AppRegistry({
      builtins: [
        createGalleryRegistration({ store }),
        createDrawingRegistration({ store }),
        createWebReaderRegistration(),
        createWebSearchRegistration(),
      ],
    });

    assert.deepEqual(registry.diagnostics(), []);
    assert.deepEqual(
      registry.list().map(entry => ({
        id: entry.id,
        origin: entry.origin,
        apiVersion: entry.manifest.apiVersion,
        category: entry.manifest.category,
        defaultEnabled: entry.manifest.defaultEnabled,
        traits: entry.traits,
      })),
      [
        {
          id: 'gallery',
          origin: 'builtin',
          apiVersion: 3,
          category: 'creative',
          defaultEnabled: true,
          traits: { multiInstance: false, reload: 'hot', essential: false },
        },
        {
          id: 'drawing',
          origin: 'builtin',
          apiVersion: 3,
          category: 'creative',
          defaultEnabled: false,
          traits: { multiInstance: false, reload: 'hot', essential: false },
        },
        {
          id: 'web-reader',
          origin: 'builtin',
          apiVersion: 3,
          category: 'utility',
          defaultEnabled: true,
          traits: { multiInstance: false, reload: 'hot', essential: false },
        },
        {
          id: 'web-search',
          origin: 'builtin',
          apiVersion: 3,
          category: 'utility',
          defaultEnabled: true,
          traits: { multiInstance: false, reload: 'hot', essential: false },
        },
      ],
    );

    // Every manifest round-trips validateAppManifest and its defaults pass its own configSchema.
    for (const manifest of [GALLERY_MANIFEST, DRAWING_MANIFEST, WEB_READER_MANIFEST, WEB_SEARCH_MANIFEST]) {
      const checked = validateAppManifest(manifest, manifest.id);
      assert.deepEqual(resolveAppTraits(checked), { multiInstance: false, reload: 'hot', essential: false });
      assert.ok(checked.configSchema);
      const validDefaults = validateSettings(checked.configSchema!, checked.defaults ?? {});
      assert.equal(validDefaults.valid, true, `${manifest.id} defaults should validate: ${validDefaults.errors.join(', ')}`);
    }

    // Schema rejection checks.
    assert.equal(validateSettings(GALLERY_MANIFEST.configSchema!, { dir: '' }).valid, false);
    assert.equal(validateSettings(GALLERY_MANIFEST.configSchema!, { extra: true }).valid, false);
    assert.equal(validateSettings(DRAWING_MANIFEST.configSchema!, { timeoutMs: 0 }).valid, false);
    assert.equal(validateSettings(DRAWING_MANIFEST.configSchema!, { apiKeyEnv: 'bad-env-name' }).valid, false);
    assert.equal(validateSettings(DRAWING_MANIFEST.configSchema!, { apiKeyEnv: 'CUSTOM_DRAW_KEY' }).valid, true);
    assert.equal(validateSettings(WEB_READER_MANIFEST.configSchema!, { maxBytes: -1 }).valid, false);
    assert.equal(validateSettings(WEB_READER_MANIFEST.configSchema!, { unknown: 1 }).valid, false);
    assert.equal(validateSettings(WEB_SEARCH_MANIFEST.configSchema!, { searchUrl: '' }).valid, false);
    assert.equal(validateSettings(WEB_SEARCH_MANIFEST.configSchema!, { searchKeyEnv: '123_BAD' }).valid, false);
    assert.equal(validateSettings(WEB_SEARCH_MANIFEST.configSchema!, { searchKeyEnv: 'ALT_SEARCH_KEY' }).valid, true);

    // Static credential discovery includes configured instance tokenEnv and settings credential fields.
    const refs = registry.credentialReferences({
      drawing: { app: 'drawing', enabled: true, tokenEnv: 'MY_IMAGE_KEY' },
      'web-search': { app: 'web-search', enabled: true, tokenEnv: 'MY_SEARCH_KEY', settings: { searchKeyEnv: 'FALLBACK_SEARCH_KEY' } },
    });
    assert.ok(refs.some(ref => ref.appId === 'drawing' && ref.name === 'MY_IMAGE_KEY' && ref.source === 'instance-token'));
    assert.ok(refs.some(ref => ref.appId === 'web-search' && ref.name === 'MY_SEARCH_KEY' && ref.source === 'instance-token'));
    assert.ok(refs.some(ref => ref.appId === 'web-search' && ref.name === 'FALLBACK_SEARCH_KEY' && ref.source === 'settings-field'));
  } finally {
    store.close();
  }
});

// ============================================================================
// 2. AppManager & AppHost Instantiation + Unprefixed Tool Names & Metadata
// ============================================================================

test('all 4 singleton apps instantiate via AppManager/AppHost with unprefixed tools, review gates, activities, and experienceKinds', async () => {
  const dir = makeTempDir();
  const store = new Store(join(dir, 'life.sqlite'));
  const drawingsDir = join(dir, 'drawings');
  const painter = makeControlledPainter();
  try {
    const registry = new AppRegistry({
      builtins: [
        createDrawingRegistration({ store, painter: painter.value }),
        createGalleryRegistration({ store, defaultDir: drawingsDir }),
        createWebReaderRegistration(),
        createWebSearchRegistration(),
      ],
    });
    const host = new AppHost();
    const appsConfig: AppsRuntimeConfig = {
      appsDirectory: join(dir, 'apps'),
      appsDataDirectory: join(dir, 'data/apps'),
      appReloadTimeoutMs: 5000,
      apps: {
        drawing: {
          app: 'drawing',
          enabled: true,
          settings: { baseUrl: 'https://api.openai.com/v1', model: 'gpt-image-2.5', timeoutMs: 30000, dir: drawingsDir },
        },
        gallery: true,
        'web-reader': true,
        'web-search': true,
      },
    };
    const manager = new AppManager({ config: appsConfig, registry, host, store });
    await manager.start();

    const thought = makeThought(store);
    const runtime = new ToolRuntime(makeBaseConfig(), store, () => thought, host);
    const tools = host.bind(runtime)([]);
    const toolNames = tools.map(tool => tool.name);

    assert.deepEqual(
      toolNames,
      ['imagen', 'search_drawings', 'view_drawing', 'update_drawing', 'read_webpage', 'search_web'],
    );
    // Strict singleton guarantee: zero `__` prefixes on any of the 6 tools.
    assert.ok(toolNames.every(name => !name.includes('__')));

    // Review gates: only gallery search/view are review-safe read-only tools.
    assert.equal(host.reviewAllowed('search_drawings'), true);
    assert.equal(host.reviewAllowed('view_drawing'), true);
    assert.equal(host.reviewAllowed('update_drawing'), false);
    assert.equal(host.reviewAllowed('imagen'), false);
    assert.equal(host.reviewAllowed('read_webpage'), false);
    assert.equal(host.reviewAllowed('search_web'), false);

    // Experience kinds map cleanly to app-scoped event kinds.
    assert.equal(host.experienceKind('imagen'), 'app:drawing:drawing');
    assert.equal(host.experienceKind('read_webpage'), 'app:web-reader:reading');
    assert.equal(host.experienceKind('search_web'), 'app:web-search:search');

    // Activities expose imagen, read_webpage, and search_web.
    const activityTools = host.activities().flatMap(item => item.tools);
    assert.ok(activityTools.includes('imagen'));
    assert.ok(activityTools.includes('read_webpage'));
    assert.ok(activityTools.includes('search_web'));

    // Reloading a hot-reloadable singleton app succeeds without restart.
    const reload = await manager.reload('web-reader');
    assert.equal(reload.status, 'done');
    assert.deepEqual(reload.changed, ['web-reader']);

    await manager.stop();

    // Unconfigured singletons: defaultEnabled: true apps auto-participate while drawing (defaultEnabled: false) stays off.
    const defaultHost = new AppHost();
    const defaultManager = new AppManager({
      config: {
        appsDirectory: join(dir, 'apps'),
        appsDataDirectory: join(dir, 'data/apps'),
        appReloadTimeoutMs: 5000,
        apps: {},
      },
      registry,
      host: defaultHost,
      store,
    });
    await defaultManager.start();
    const defaultRuntime = new ToolRuntime(makeBaseConfig(), store, () => thought, defaultHost);
    const defaultTools = defaultHost.bind(defaultRuntime)([]).map(tool => tool.name);
    assert.deepEqual(defaultTools, ['search_drawings', 'view_drawing', 'update_drawing', 'read_webpage', 'search_web']);
    assert.equal(defaultTools.includes('imagen'), false);
    await defaultManager.stop();
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// 3. Gallery Directory Inheritance, Explicit Override & Independence from Drawing
// ============================================================================

test('gallery inherits drawing dir by default, supports explicit dir override, and works when drawing is disabled', async () => {
  const dir = makeTempDir();
  const store = new Store(join(dir, 'life.sqlite'));
  const drawingDir = join(dir, 'custom-drawings');
  const overrideDir = join(dir, 'override-gallery');
  try {
    // Seed a saved work directly into drawingDir (simulating works created before drawing was disabled).
    const seededLib = new GalleryStore(store.db, drawingDir);
    seededLib.initialize();
    const workId = `drawing:${crypto.randomUUID()}`;
    await seededLib.save(workId, png, 'png', {
      prompt: 'Moonlit lakeside cabin in watercolor',
      model: 'gpt-image-2.5',
      createdAt: Date.now(),
      sources: [{ id: 'e:src1', person: 'qq:user:7', conversation: 'qq:900:group:100', text: 'Draw a cabin' }],
    });

    // Case A: drawing is disabled; gallery: true inherits drawingDir via defaultDir.
    let activeGallery: GalleryController | undefined;
    const registryA = new AppRegistry({
      builtins: [
        createDrawingRegistration({ store }),
        createGalleryRegistration({
          store,
          defaultDir: drawingDir,
          isDrawingEnabled: () => false,
          onReady: ctrl => { activeGallery = ctrl; },
        }),
      ],
    });
    const hostA = new AppHost();
    const managerA = new AppManager({
      config: {
        appsDirectory: join(dir, 'apps'),
        appsDataDirectory: join(dir, 'data/apps'),
        appReloadTimeoutMs: 5000,
        apps: {
          drawing: { app: 'drawing', enabled: false, settings: { dir: drawingDir } },
          gallery: true,
        },
      },
      registry: registryA,
      host: hostA,
      store,
    });
    await managerA.start();

    assert.equal(activeGallery?.dir, drawingDir);
    const thought = makeThought(store);
    const runtime = new ToolRuntime(makeBaseConfig(), store, () => thought, hostA);
    const toolsA = hostA.bind(runtime)([]);
    assert.equal(toolsA.some(t => t.name === 'imagen'), false);
    assert.deepEqual(toolsA.map(t => t.name), ['search_drawings', 'view_drawing', 'update_drawing']);

    const run = (name: string, args: Record<string, unknown>) =>
      toolsA.find(t => t.name === name)!.execute('call', args);

    // Search finds the seeded work from drawingDir.
    const found = parseJsonResult(await run('search_drawings', { query: 'lakeside cabin' }));
    assert.equal(found.total, 1);
    assert.equal(found.items[0].id, workId);

    // Writing a visual description before viewing is rejected (ADR-0018).
    await assert.rejects(run('update_drawing', { id: workId, description: 'A quiet cabin' }), /View the drawing/);

    // Viewing marks it seen and never leaks raw base64 bytes into JSON text.
    const viewedRaw = await run('view_drawing', { id: workId });
    const viewedText = (viewedRaw.content[0] as { text: string }).text;
    assert.ok(!viewedText.includes(png.toString('base64')));
    const viewed = JSON.parse(viewedText);
    assert.equal(viewed.id, workId);
    assert.equal(viewed.available, true);

    // After viewing, update_drawing succeeds including reference anchor marking.
    const updated = parseJsonResult(
      await run('update_drawing', {
        id: workId,
        title: 'Moonlit Cabin',
        description: 'A cozy wooden cabin beside a calm lake at night',
        tags: ['character-sheet', 'night'],
        reference: true,
        favorite: true,
      }),
    );
    assert.equal(updated.id, workId);
    assert.equal(updated.revision, 2);
    assert.equal(isReferenceAnchor(seededLib.get(workId)!), true);

    // Filtering by reference: true works cleanly.
    const refs = parseJsonResult(await run('search_drawings', { reference: true }));
    assert.equal(refs.total, 1);
    assert.equal(refs.items[0].id, workId);

    // resolveMedia resolves drawing:<uuid> even with drawing disabled, and rejects missing IDs.
    assert.equal(hostA.resolveMedia(workId), `base64://${png.toString('base64')}`);
    const missingId = 'drawing:00000000-0000-4000-8000-000000000000';
    assert.throws(() => hostA.resolveMedia(missingId), /does not exist/);

    // Helpers & controller management operations (optimistic revision check).
    assert.equal(galleryMediaPreviewUrl(workId), `/api/gallery/${encodeURIComponent(workId)}/image`);
    assert.equal(galleryImageViewer(`Your saved image ${workId}`), `view_drawing with id ${workId}`);
    assert.throws(() => activeGallery!.manage('update', { id: workId, revision: 1, changes: { title: 'stale' } }), /changed/);
    activeGallery!.manage('update', { id: workId, revision: 2, changes: { title: 'Updated via manage' } });
    assert.equal(seededLib.get(workId)?.title, 'Updated via manage');

    await managerA.stop();

    // Case B: Explicit apps.gallery.settings.dir overrides inherited drawingDir.
    let overrideGallery: GalleryController | undefined;
    const registryB = new AppRegistry({
      builtins: [
        createGalleryRegistration({
          store,
          defaultDir: drawingDir,
          onReady: ctrl => { overrideGallery = ctrl; },
        }),
      ],
    });
    const hostB = new AppHost();
    const managerB = new AppManager({
      config: {
        appsDirectory: join(dir, 'apps'),
        appsDataDirectory: join(dir, 'data/apps'),
        appReloadTimeoutMs: 5000,
        apps: {
          gallery: { app: 'gallery', enabled: true, settings: { dir: overrideDir } },
        },
      },
      registry: registryB,
      host: hostB,
      store,
    });
    await managerB.start();
    assert.equal(overrideGallery?.dir, overrideDir);
    // In overrideDir, the original file from drawingDir is not present so available is false.
    assert.equal(overrideGallery!.library.available(seededLib.get(workId)!), false);
    await managerB.stop();

    // Case C: Dynamic getter `defaultDir: () => drawingDir` inherits `drawingDir` when `gallery: true`,
    // and honors explicit `{ app: 'gallery', enabled: true, settings: { dir: 'data/drawings' } }` without silently overwriting it.
    const explicitDefault = resolveGalleryDir(
      { dir: 'data/drawings' },
      { defaultDir: () => drawingDir, baseDir: dir },
    );
    assert.equal(explicitDefault, resolve(dir, 'data/drawings'));

    let dynamicInheritedGallery: GalleryController | undefined;
    const registryDynamicA = new AppRegistry({
      builtins: [
        createGalleryRegistration({
          store,
          defaultDir: () => drawingDir,
          baseDir: dir,
          onReady: ctrl => { dynamicInheritedGallery = ctrl; },
        }),
      ],
    });
    const hostDynamicA = new AppHost();
    const managerDynamicA = new AppManager({
      config: {
        appsDirectory: join(dir, 'apps'),
        appsDataDirectory: join(dir, 'data/apps'),
        appReloadTimeoutMs: 5000,
        apps: { gallery: true },
      },
      registry: registryDynamicA,
      host: hostDynamicA,
      store,
    });
    await managerDynamicA.start();
    assert.equal(dynamicInheritedGallery?.dir, drawingDir);
    await managerDynamicA.stop();

    let dynamicExplicitDefaultGallery: GalleryController | undefined;
    const registryDynamicB = new AppRegistry({
      builtins: [
        createGalleryRegistration({
          store,
          defaultDir: () => drawingDir,
          baseDir: dir,
          onReady: ctrl => { dynamicExplicitDefaultGallery = ctrl; },
        }),
      ],
    });
    const hostDynamicB = new AppHost();
    const managerDynamicB = new AppManager({
      config: {
        appsDirectory: join(dir, 'apps'),
        appsDataDirectory: join(dir, 'data/apps'),
        appReloadTimeoutMs: 5000,
        apps: { gallery: { app: 'gallery', enabled: true, settings: { dir: 'data/drawings' } } },
      },
      registry: registryDynamicB,
      host: hostDynamicB,
      store,
    });
    await managerDynamicB.start();
    assert.equal(dynamicExplicitDefaultGallery?.dir, resolve(dir, 'data/drawings'));
    await managerDynamicB.stop();

    // Case D: Direct `attachImageData` contract verification on view_drawing (without leaking base64 in JSON).
    const attachedImages: { label: string; mimeType: string; data: Uint8Array }[] = [];
    let viewTool!: AppTool;
    const def = createGalleryApp({ store, defaultDir: drawingDir });
    await def.setup({
      appId: 'gallery',
      instanceId: 'gallery',
      settings: { dir: drawingDir },
      permissions: { allow: '*', deny: [] },
      directory: dir,
      dataDirectory: join(dir, 'data/apps/gallery'),
      signal: new AbortController().signal,
      credential: () => undefined,
      log: () => {},
      storage: { get: () => undefined, set: () => {} },
      tool: tool => { if (tool.name === 'view_drawing') viewTool = tool; },
      catalog: () => {},
      activity: () => {},
      promptNote: () => {},
      publish: () => {},
      observe: () => {},
      images: () => {},
      media: () => {},
      display: () => {},
      recordFormatter: () => {},
      encodeMedia: () => {},
      resolveMedia: () => {},
      onStart: () => {},
      every: () => {},
      background: () => {},
      onDispose: () => {},
    });
    const mockCall = {
      signal: new AbortController().signal,
      reviewing: false,
      record: () => { throw new Error('unused'); },
      attachImages: async () => ({ attached: [], failed: [], omitted: [] }),
      attachImageData: (label: string, image: { data: Uint8Array; mimeType: string }) => {
        attachedImages.push({ label, ...image });
      },
      action: async () => { throw new Error('unused'); },
      apps: {
        list: () => [],
        allowed: () => false,
        query: async () => undefined,
        action: async () => { throw new Error('unused'); },
        perform: async () => { throw new Error('unused'); },
      },
    } as AppCall;
    const viewPayload = await viewTool.execute({ id: workId }, mockCall);
    assert.ok(!JSON.stringify(viewPayload).includes(png.toString('base64')));
    assert.equal(attachedImages.length, 1);
    assert.equal(attachedImages[0]!.label, `Your saved image ${workId}`);
    assert.equal(attachedImages[0]!.mimeType, 'image/png');
    assert.deepEqual(Buffer.from(attachedImages[0]!.data), png);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('GalleryRecall indexes semantically, falls back to keywords when offline, and invalidates vectors on update/delete', async () => {
  const dir = makeTempDir();
  const store = new Store(join(dir, 'life.sqlite'));
  const library = new DrawingLibrary(store.db, join(dir, 'images'));
  library.initialize();
  let offline = false;
  const semantics: SemanticSource = {
    model: 'test-embed',
    queries: () => [],
    embed: async () => {
      if (offline) throw new Error('offline');
      return [new Float32Array([1, 0])];
    },
  };
  const recall = new GalleryRecall(library, semantics, store, 0.7);
  try {
    const key = `drawing:${crypto.randomUUID()}`;
    await library.save(key, png, 'png', { prompt: '月光下的湖边', model: 'test', createdAt: Date.now(), sources: [] });
    recall.index();
    await recall.idle();
    const hybrid = await recall.search({ query: '安静夜景' });
    assert.equal(hybrid.retrieval, 'hybrid');
    assert.equal(hybrid.items[0]?.id, key);

    offline = true;
    const fallback = await recall.search({ query: '湖边' });
    assert.equal(fallback.retrieval, 'keywords');
    assert.equal(fallback.semanticUnavailable, true);
    assert.equal(fallback.items[0]?.id, key);

    library.update(key, { title: '湖畔月色' });
    assert.equal(library.similar('test-embed', new Float32Array([1, 0]), 0.7).size, 0);

    offline = false;
    recall.index();
    await recall.idle();
    library.delete(key, 2);
    assert.equal((await recall.search({ query: '夜景' })).total, 0);
  } finally {
    await recall.stop();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// 4. Drawing App Async Generation, References, Recovery, Credentials & Display
// ============================================================================

test('drawing generates asynchronously, publishes observation with primary image, resolves media, and recovers interrupted work', async () => {
  const dir = makeTempDir();
  const store = new Store(join(dir, 'life.sqlite'));
  const drawingsDir = join(dir, 'drawings');
  const painter = makeControlledPainter('gpt-image-2.6');
  const thought = makeThought(store);
  thought.triggers = new Set(['e:ask']);

  let controller: DrawingController | undefined;
  const host = new AppHost();
  const registry = new AppRegistry({
    builtins: [
      createDrawingRegistration({
        store,
        painter: painter.value,
        host,
        getThoughtContext: () => thought,
        onReady: ctrl => { controller = ctrl; },
      }),
      createGalleryRegistration({ store, defaultDir: drawingsDir, isDrawingEnabled: () => true }),
    ],
  });
  const manager = new AppManager({
    config: {
      appsDirectory: join(dir, 'apps'),
      appsDataDirectory: join(dir, 'data/apps'),
      appReloadTimeoutMs: 5000,
      apps: {
        drawing: {
          app: 'drawing',
          enabled: true,
          settings: { baseUrl: 'https://api.openai.com/v1', model: 'gpt-image-2.6', timeoutMs: 30000, dir: drawingsDir },
        },
        gallery: true,
      },
    },
    registry,
    host,
    store,
  });

  try {
    await manager.start();
    assert.equal(controller?.dir, drawingsDir);

    const runtime = new ToolRuntime(makeBaseConfig(), store, () => thought, host);
    const tools = host.bind(runtime)([]);
    const imagen = tools.find(t => t.name === 'imagen')!;

    const waitDrawingEvent = () =>
      new Promise<void>(resolvePromise => {
        const stop = store.subscribe(notice => {
          if (notice.kind === 'environment' && notice.event.kind === 'app:drawing:drawing') {
            stop();
            resolvePromise();
          }
        });
      });

    // 1. Start text-to-image generation with aspect_ratio and transparent_background.
    const started = parseJsonResult(
      await imagen.execute('draw-1', {
        prompt: 'An orange cat asleep on a sunny windowsill',
        aspect_ratio: '16:9',
        transparent_background: true,
      }),
    );
    assert.match(started.drawingId, /^drawing:[0-9a-f-]{36}$/);
    assert.equal(started.status, 'drawing');
    assert.equal(started.size, '1536x1024');
    assert.equal(started.aspectRatio, '16:9');
    assert.equal(started.transparentBackground, true);
    assert.equal(store.pending(), 0);

    await painter.waitCall(0);
    assert.deepEqual(painter.options[0], { transparentBackground: true, size: '1536x1024' });

    // Complete generation.
    const done1 = waitDrawingEvent();
    painter.finish(png, 0);
    await done1;

    const obs = store.claim(20)!;
    const ev = obs.events[0]!;
    assert.equal(ev.kind, 'app:drawing:drawing');
    assert.equal(ev.payload.origin, 'self');
    const data = ev.payload.data as Record<string, any>;
    assert.equal(data.drawingId, started.drawingId);
    assert.equal(data.size, '1536x1024');
    assert.equal(data.aspectRatio, '16:9');
    assert.equal(data.transparentBackground, true);
    assert.deepEqual(data.sources, ['e:ask']);
    assert.equal(data.error, undefined);

    // Host image provider returns primary-priority image with bytes & onShown hook.
    const images = host.images(ev);
    assert.equal(images.length, 1);
    assert.equal(images[0]!.priority, 'primary');
    assert.equal(images[0]!.autoView, true);
    assert.match(images[0]!.label, new RegExp(`generated image ${started.drawingId} from ${eventRef(ev.id)}`));
    const loaded = await images[0]!.load();
    assert.deepEqual(loaded?.data, png);
    images[0]!.onShown?.();
    assert.ok(new DrawingLibrary(store.db, drawingsDir).get(started.drawingId)?.seenAt);

    // Gallery observation recognizes completed app:drawing:drawing events.
    const notes = host.observation([ev], thought).join('\n');
    assert.match(notes, /update_drawing/);

    // Display projector produces an inert preview URL without raw image bytes.
    const projected = projectEventDisplay(ev, host.displayProjectors());
    assert.equal(projected.message?.parts[0]?.kind, 'image');
    assert.equal(projected.message?.parts[0]?.url, `/api/gallery/${encodeURIComponent(started.drawingId)}/image`);

    // Media resolver resolves drawing:<uuid> to base64://...
    assert.equal(host.resolveMedia(started.drawingId), `base64://${png.toString('base64')}`);

    // 2. Reference-guided edit referencing both the gallery drawing and an event image (#xxxxxxxx ref) + synchronous invalid reference rejection.
    await assert.rejects(
      imagen.execute('bad-ref', { prompt: 'bad', images: [{ drawingId: 'drawing:00000000-0000-4000-8000-000000000000' }] }),
      /does not exist/,
    );
    const editStarted = parseJsonResult(
      await imagen.execute('draw-2', {
        prompt: 'Turn Image 1 into a rainy night scene using Image 2',
        images: [{ drawingId: started.drawingId }, { event: eventRef(ev.id), index: 0 }],
      }),
    );
    assert.equal(editStarted.referenceCount, 2);
    assert.ok(thought.sources.has(ev.id));
    await painter.waitCall(1);
    assert.equal(painter.options[1]?.images?.length, 2);
    assert.deepEqual(painter.options[1]?.images?.[0]?.data, png);
    assert.deepEqual(painter.options[1]?.images?.[1]?.data, png);
    const done2 = waitDrawingEvent();
    painter.finish(png, 1);
    await done2;
    store.claim(20);

    // 3. Shutdown while an image is still generating preserves drawingsUnderWay for next start recovery (ADR-0018).
    const cutShort = parseJsonResult(await imagen.execute('draw-3', { prompt: 'Cut short by restart' }));
    const writtenBeforeRestart = parseJsonResult(await imagen.execute('draw-4', { prompt: 'Written right before crash' }));
    await painter.waitCall(2);
    await painter.waitCall(3);

    await manager.stop();
    // Neither was reported as failed during shutdown.
    assert.equal(store.pending(), 0);
    const underWay = store.setting<Record<string, any>>('app:drawing:drawingsUnderWay', {});
    assert.ok(underWay[cutShort.drawingId]);
    assert.ok(underWay[writtenBeforeRestart.drawingId]);

    // Also seed a legacy unscoped drawingsUnderWay entry to confirm upgrade recovery continuity.
    const legacyId = `drawing:${crypto.randomUUID()}`;
    store.setSetting('drawingsUnderWay', {
      [legacyId]: { prompt: 'Legacy interrupted work', startedAt: Date.now(), model: 'legacy-model', sources: [], context: [] },
    });

    // Simulate one file having been written to disk before crash.
    mkdirSync(drawingsDir, { recursive: true });
    writeFileSync(join(drawingsDir, `${writtenBeforeRestart.drawingId.slice(8)}.png`), png);

    // Restart with a fresh AppManager & AppHost -> recovers scoped + legacy entries cleanly!
    const host2 = new AppHost();
    const registry2 = new AppRegistry({
      builtins: [createDrawingRegistration({ store, painter: makeControlledPainter().value })],
    });
    const manager2 = new AppManager({
      config: {
        appsDirectory: join(dir, 'apps'),
        appsDataDirectory: join(dir, 'data/apps'),
        appReloadTimeoutMs: 5000,
        apps: {
          drawing: {
            app: 'drawing',
            enabled: true,
            settings: { baseUrl: 'https://api.openai.com/v1', model: 'gpt-image-2.6', timeoutMs: 30000, dir: drawingsDir },
          },
        },
      },
      registry: registry2,
      host: host2,
      store,
    });
    await manager2.start();

    const recoveredEvents = store.claim(20)!.events;
    const failedEv = recoveredEvents.find(item => (item.payload.data as any)?.drawingId === cutShort.drawingId)!;
    const okEv = recoveredEvents.find(item => (item.payload.data as any)?.drawingId === writtenBeforeRestart.drawingId)!;
    const legacyEv = recoveredEvents.find(item => (item.payload.data as any)?.drawingId === legacyId)!;
    assert.match(String((failedEv.payload.data as any).error), /restarted/);
    assert.equal((okEv.payload.data as any).error, undefined);
    assert.match(String((legacyEv.payload.data as any).error), /restarted/);
    assert.deepEqual(store.setting('app:drawing:drawingsUnderWay'), {});
    assert.deepEqual(store.setting('drawingsUnderWay'), {});
    assert.ok(existsSync(join(drawingsDir, `${writtenBeforeRestart.drawingId.slice(8)}.png`)));

    // Legacy `kind: 'drawing'` events also project cleanly when only `drawing` is enabled (`gallery` disabled).
    const legacyProjected = projectEventDisplay(
      {
        id: 'e:legacy-drawing',
        key: writtenBeforeRestart.drawingId,
        kind: 'drawing',
        at: Date.now(),
        text: 'Legacy drawing ready',
        payload: { origin: 'self', drawingId: writtenBeforeRestart.drawingId, prompt: 'Legacy prompt' },
        status: 'pending',
      },
      host2.displayProjectors(),
    );
    assert.equal(legacyProjected.message?.parts[0]?.kind, 'image');
    assert.equal(
      legacyProjected.message?.parts[0]?.url,
      `/api/gallery/${encodeURIComponent(writtenBeforeRestart.drawingId)}/image`,
    );

    await manager2.stop();
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('immediate stop after gallery start or imagen call and synchronous background throw never deadlock or leak', async () => {
  const dir = makeTempDir('qiuyue-app-abort-');
  const store = new Store(join(dir, 'life.sqlite'));
  const drawingsDir = join(dir, 'drawings');
  try {
    // Seed an unindexed work so gallery onStart immediately schedules recall.index() via ctx.background().
    const lib = new DrawingLibrary(store.db, drawingsDir);
    lib.initialize();
    await lib.save(`drawing:${crypto.randomUUID()}`, png, 'png', {
      prompt: 'Pre-abort gallery work',
      model: 'test-model',
      createdAt: Date.now(),
      sources: [],
    });

    const slowSemantics: SemanticSource = {
      model: 'slow-embed',
      queries: () => [],
      embed: async (_texts, signal) =>
        new Promise<Float32Array[]>((_resolve, reject) => {
          signal?.addEventListener('abort', () => reject(signal.reason ?? new Error('aborted')), { once: true });
        }),
    };

    // A) Gallery-only: immediate manager.stop() right after manager.start() (where onStart scheduled recall.index() via ctx.background).
    const galleryOnlyHost = new AppHost();
    const galleryOnlyManager = new AppManager({
      config: {
        appsDirectory: join(dir, 'apps'),
        appsDataDirectory: join(dir, 'data/apps'),
        appReloadTimeoutMs: 5000,
        apps: { gallery: true },
      },
      registry: new AppRegistry({
        builtins: [createGalleryRegistration({ store, defaultDir: drawingsDir, semantics: slowSemantics })],
      }),
      host: galleryOnlyHost,
      store,
    });
    await galleryOnlyManager.start();
    await Promise.race([
      galleryOnlyManager.stop(),
      new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error('galleryOnlyManager.stop() deadlocked')), 2000).unref()),
    ]);

    // B) Gallery + Drawing: immediate manager.stop() right after imagen returns (before ctx.background enters runPaint).
    const host = new AppHost();
    const painter = makeControlledPainter();
    const registry = new AppRegistry({
      builtins: [
        createGalleryRegistration({ store, defaultDir: drawingsDir, semantics: slowSemantics }),
        createDrawingRegistration({ store, painter: painter.value }),
      ],
    });
    const manager = new AppManager({
      config: {
        appsDirectory: join(dir, 'apps'),
        appsDataDirectory: join(dir, 'data/apps'),
        appReloadTimeoutMs: 5000,
        apps: {
          gallery: true,
          drawing: {
            app: 'drawing',
            enabled: true,
            settings: { baseUrl: 'https://api.openai.com/v1', model: 'gpt-image-2.6', timeoutMs: 30000, dir: drawingsDir },
          },
        },
      },
      registry,
      host,
      store,
    });

    await manager.start();
    // Immediately invoke imagen and call manager.stop() BEFORE ctx.background microtasks enter their callbacks.
    const thought = makeThought(store);
    const runtime = new ToolRuntime(makeBaseConfig(), store, () => thought, host);
    const imagen = host.bind(runtime)([]).find(tool => tool.name === 'imagen')!;
    const started = parseJsonResult(await imagen.execute('imm-1', { prompt: 'Aborted before microtask entry' }));

    // Must complete promptly without hitting the 5s AppHost stop timeout or deadlocking.
    await Promise.race([
      manager.stop(),
      new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error('manager.stop() deadlocked')), 2000).unref()),
    ]);

    // Interrupted drawing remains recorded in drawingsUnderWay for restart recovery.
    const underWay = store.setting<Record<string, any>>('app:drawing:drawingsUnderWay', {});
    assert.ok(underWay[started.drawingId]);

    // Synchronous throw from hooks.background (e.g. quiesced instance) rolls back drawingsUnderWay and does not deadlock stop().
    const { Drawings } = await import('../src/apps/drawing/index.js');
    const storageMap = new Map<string, unknown>();
    const quiescedDrawings = new Drawings(store, painter.value, drawingsDir, {
      storage: {
        get: <T>(key: string, fb?: T) => (storageMap.has(key) ? (storageMap.get(key) as T) : fb),
        set: (key, value) => { storageMap.set(key, value); },
      },
      background: () => { throw new Error('App instance "drawing" is quiesced for reload.'); },
    });
    assert.throws(() => quiescedDrawings.start('Should roll back', []), /quiesced for reload/);
    assert.deepEqual(storageMap.get('drawingsUnderWay'), {});
    await Promise.race([
      quiescedDrawings.stop(),
      new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error('quiescedDrawings.stop() deadlocked')), 2000).unref()),
    ]);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('drawing resolves credentials via ctx.tokenEnv/apiKeyEnv/MODEL_API_KEY and ImageClient handles generations & edits', async () => {
  const requests: { url: string; init: RequestInit }[] = [];
  const ok = () => new Response(JSON.stringify({ data: [{ b64_json: png.toString('base64') }] }));
  const client = new ImageClient(
    { baseUrl: 'https://images.example/v1/', model: 'gpt-image-2.6', apiKeyEnv: 'CUSTOM_IMG_KEY', timeoutMs: 5000 },
    async (url, init) => {
      requests.push({ url: String(url), init: init! });
      return ok();
    },
    name => (name === 'CUSTOM_IMG_KEY' ? 'secret-img-token' : undefined),
  );

  assert.deepEqual(await client.paint('a bluebird', undefined, { size: '1024x1024', transparentBackground: true }), png);
  assert.equal(requests[0]!.url, 'https://images.example/v1/images/generations');
  assert.equal((requests[0]!.init.headers as Record<string, string>).Authorization, 'Bearer secret-img-token');
  assert.deepEqual(JSON.parse(String(requests[0]!.init.body)), {
    model: 'gpt-image-2.6',
    prompt: 'a bluebird',
    n: 1,
    size: '1024x1024',
    background: 'transparent',
  });

  // Multipart /images/edits with 2 reference images (uses `image[]`).
  assert.deepEqual(
    await client.paint('combine', undefined, {
      images: [
        { data: png, mimeType: 'image/png' },
        { data: jpg, mimeType: 'image/jpeg' },
      ],
    }),
    png,
  );
  assert.equal(requests[1]!.url, 'https://images.example/v1/images/edits');
  const form = requests[1]!.init.body as FormData;
  assert.equal(form.getAll('image[]').length, 2);

  // Helpers: prepareReferenceImage (including GIF -> PNG), resolvePaintSize, imageType, credential problems.
  const gif = await sharp({ create: { width: 2, height: 2, channels: 4, background: { r: 10, g: 20, b: 30, alpha: 1 } } }).gif().toBuffer();
  const preparedGif = await prepareReferenceImage(gif, 0);
  assert.equal(preparedGif.mimeType, 'image/png');
  assert.equal(imageType(preparedGif.data), 'image/png');
  assert.deepEqual(resolvePaintSize({ aspectRatio: '16:9' }), { size: '1536x1024', aspectRatio: '16:9' });
  assert.equal(drawingCredentialProblems({ enabled: true, tokenEnv: 'MISSING_KEY' }, () => undefined).length, 1);
  assert.equal(drawingCredentialProblems({ enabled: true, tokenEnv: 'PRESENT_KEY' }, name => (name === 'PRESENT_KEY' ? 'ok' : undefined)).length, 0);

  // Verify ctx.tokenEnv takes precedence inside createDrawingApp setup().
  const store = new Store(':memory:');
  try {
    let seenAuth: string | undefined;
    const def = createDrawingApp({
      store,
      fetch: async (_url, init) => {
        seenAuth = (init?.headers as Record<string, string>)?.Authorization;
        return ok();
      },
    });
    let imagenTool!: AppTool;
    let readyCtrl: DrawingController | undefined;
    const backgroundWork: Promise<void>[] = [];
    const ctx = {
      appId: 'drawing',
      instanceId: 'drawing',
      tokenEnv: 'INSTANCE_IMAGE_TOKEN',
      settings: { baseUrl: 'https://images.example/v1', model: 'gpt-image-2.6', timeoutMs: 5000, dir: makeTempDir('qiuyue-draw-tok-'), apiKeyEnv: 'SETTINGS_KEY' },
      permissions: { allow: '*', deny: [] },
      directory: tmpdir(),
      dataDirectory: tmpdir(),
      signal: new AbortController().signal,
      credential: (name: string) => (name === 'INSTANCE_IMAGE_TOKEN' ? 'tok-from-ctx' : undefined),
      log: () => {},
      storage: { get: <T>(_k: string, fb?: T) => fb, set: () => {} },
      tool: (tool: AppTool) => { imagenTool = tool; },
      catalog: () => {},
      activity: () => {},
      promptNote: () => {},
      publish: () => {},
      observe: () => {},
      images: () => {},
      media: () => {},
      display: () => {},
      recordFormatter: () => {},
      encodeMedia: () => {},
      resolveMedia: () => {},
      onStart: (fn: () => void | Promise<void>) => { void fn(); },
      every: () => {},
      background: (fn: (sig: AbortSignal) => void | Promise<void>) => {
        backgroundWork.push(Promise.resolve(fn(new AbortController().signal)));
      },
      onDispose: () => {},
    } as AppContext & { tokenEnv: string };
    try {
      await def.setup(ctx);
      await imagenTool.execute({ prompt: 'a lantern' }, {} as AppCall);
      await Promise.all(backgroundWork);
      assert.equal(seenAuth, 'Bearer tok-from-ctx');
      assert.equal(readyCtrl, undefined); // not passed onReady in this check
    } finally {
      rmSync(String(ctx.settings.dir), { recursive: true, force: true });
    }

    // Invalid endpoint URL or blank model is rejected during setup when using the real ImageClient.
    await assert.rejects(
      Promise.resolve().then(() => def.setup({ ...ctx, settings: { ...ctx.settings, baseUrl: 'ftp://bad.example' } })),
      /drawing\.baseUrl/,
    );
    await assert.rejects(
      Promise.resolve().then(() => def.setup({ ...ctx, settings: { ...ctx.settings, model: '   ' } })),
      /drawing\.model/,
    );
  } finally {
    store.close();
  }
});

// ============================================================================
// 5. Web Reader App: Mock HTTP Parsing, Pagination, SSRF & Event Image Lookup
// ============================================================================

test('web-reader fetches and parses mock HTTP HTML/JSON/text pages via AppHost and preserves SSRF checks', async t => {
  const longParagraph = 'Watercolor pigments settle gently into cotton fibers when damp. '.repeat(350);
  const server = http.createServer((request, response) => {
    const path = request.url ?? '/';
    if (path === '/article') {
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      response.end(
        `<!doctype html><html><head><title>Cloud Study</title><meta property="og:site_name" content="Atelier"></head>`
        + `<body><article><h1>Cloud Study</h1><p class="byline">Lin Qi</p>`
        + `<img src="/pic.jpg" alt="Pic"><img src="http://127.0.0.1/private.png" alt="Internal">`
        + `<p>${longParagraph}</p><script>window.bad = 1;</script></article></body></html>`,
      );
      return;
    }
    if (path === '/pic.jpg') {
      response.writeHead(200, { 'Content-Type': 'image/jpeg' });
      response.end(jpg);
      return;
    }
    if (path === '/plain') {
      response.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      response.end('Line A\r\nLine B');
      return;
    }
    if (path === '/data.json') {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ ok: true, items: [1, 2] }));
      return;
    }
    if (path === '/bin') {
      response.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      response.end(Buffer.from([0, 1, 2]));
      return;
    }
    response.writeHead(404);
    response.end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');

  const originalRequest = http.request;
  t.mock.method(dns, 'lookup', async () => [{ address: '8.8.8.8', family: 4 }]);
  t.mock.method(http, 'request', (url: URL, options: http.RequestOptions, callback: (response: http.IncomingMessage) => void) =>
    originalRequest(
      url,
      { ...options, autoSelectFamily: false, lookup: (_hostname, _options, done) => done(null, '127.0.0.1', 4) } as http.RequestOptions,
      callback,
    ),
  );
  syncBuiltinESMExports();

  const dir = makeTempDir();
  const store = new Store(join(dir, 'life.sqlite'));
  const host = new AppHost();
  const registry = new AppRegistry({ builtins: [createWebReaderRegistration()] });
  const manager = new AppManager({
    config: {
      appsDirectory: join(dir, 'apps'),
      appsDataDirectory: join(dir, 'data/apps'),
      appReloadTimeoutMs: 5000,
      apps: { 'web-reader': { app: 'web-reader', enabled: true, settings: { timeoutMs: 5000, maxBytes: 2_000_000 } } },
    },
    registry,
    host,
    store,
  });

  try {
    await manager.start();
    const thought = makeThought(store);
    const runtime = new ToolRuntime(makeBaseConfig(), store, () => thought, host);
    const readTool = host.bind(runtime)([]).find(tool => tool.name === 'read_webpage')!;
    const base = `http://atelier.example:${address.port}`;

    // First page chunk via read_webpage tool.
    const first = parseJsonResult(await readTool.execute('r1', { url: `${base}/article` }));
    assert.ok(thought.sources.has(first.sourceId));
    assert.equal(store.event(first.sourceId)?.kind, 'app:web-reader:reading');
    assert.equal(first.result.title, 'Cloud Study');
    assert.equal(first.result.siteName, 'Atelier');
    assert.equal(first.result.truncated, true);
    assert.equal(first.result.nextOffset, 20_000);
    assert.deepEqual(first.result.images, [`${base}/pic.jpg`]);
    assert.ok(!first.result.text.includes('window.bad'));
    assert.ok(!first.result.text.includes('127.0.0.1'));

    // Second page chunk with offset.
    const second = parseJsonResult(await readTool.execute('r2', { url: `${base}/article`, offset: first.result.nextOffset }));
    assert.equal(second.result.offset, 20_000);
    assert.equal(second.result.truncated, false);
    assert.equal(second.result.nextOffset, null);

    // Recorded article image URL resolves cleanly via resolveEventImage (shared with view_event_image).
    const resolvedImg = resolveEventImage(store, host, { id: first.sourceId, url: `${base}/pic.jpg` });
    const loadedImg = await resolvedImg.load();
    assert.deepEqual(loadedImg.data, jpg);
    assert.equal(loadedImg.mimeType, 'image/jpeg');

    // Cross-instance read-only query via AppHost.queryOperation works.
    const queried = (await host.queryOperation('web-reader', 'read_webpage', { url: `${base}/plain` }, runtime, new AbortController().signal)) as {
      result: { text: string };
    };
    assert.equal(queried.result.text, 'Line A\nLine B');

    // Direct WebReader & extractHtmlArticle checks (JSON, binary rejection, SSRF rejection).
    const reader = new WebReader({ timeoutMs: 5000, maxBytes: 2_000_000 });
    const jsonPage = await reader.read(`${base}/data.json`);
    assert.deepEqual(JSON.parse(jsonPage.text), { ok: true, items: [1, 2] });
    await assert.rejects(reader.read(`${base}/bin`), /not readable text/);
    await assert.rejects(reader.read(`http://127.0.0.1:${address.port}/plain`), /local, private network, or reserved/);

    const fragment = extractHtmlArticle('<p>Quick <strong>note</strong></p>', 'https://example.com/p');
    assert.match(fragment.text, /Quick \*\*note\*\*/);

    await manager.stop();
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
    t.mock.restoreAll();
    syncBuiltinESMExports();
    await new Promise<void>(resolveClose => server.close(() => resolveClose()));
  }
});

// ============================================================================
// 6. Web Search App: Mock Endpoint + Credential Resolution via ctx.credential
// ============================================================================

test('web-search calls mock search endpoint with credential from ctx.credential and handles errors cleanly', async t => {
  let status = 200;
  let body: unknown = { results: [] };
  let redirect = false;
  const requests: { method?: string; url?: string; auth?: string; body: unknown }[] = [];

  const server = http.createServer(async (request, response) => {
    let raw = '';
    for await (const chunk of request) raw += chunk;
    requests.push({
      method: request.method,
      url: request.url,
      auth: request.headers.authorization,
      body: JSON.parse(raw),
    });
    response.writeHead(status, { 'Content-Type': 'application/json', ...(redirect ? { Location: '/other' } : {}) });
    response.end(JSON.stringify(body));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');

  const originalRequest = http.request;
  t.mock.method(dns, 'lookup', async () => [{ address: '8.8.8.8', family: 4 }]);
  t.mock.method(http, 'request', (url: URL, options: http.RequestOptions, callback: (response: http.IncomingMessage) => void) =>
    originalRequest(
      url,
      { ...options, autoSelectFamily: false, lookup: (_hostname, _options, done) => done(null, '127.0.0.1', 4) } as http.RequestOptions,
      callback,
    ),
  );
  syncBuiltinESMExports();

  const dir = makeTempDir();
  const store = new Store(join(dir, 'life.sqlite'));
  const searchUrl = `http://search.example:${address.port}/v1/tools/search`;
  const secrets: Record<string, string | undefined> = {
    DEEPSEEK_API_KEY: 'ds-default-secret',
    CUSTOM_SEARCH_TOKEN: 'ds-custom-secret',
  };

  try {
    // 1. Run via AppManager/AppHost with default DEEPSEEK_API_KEY credential from ctx.credential(...).
    const host = new AppHost();
    const registry = new AppRegistry({ builtins: [createWebSearchRegistration()] });
    const manager = new AppManager({
      config: {
        appsDirectory: join(dir, 'apps'),
        appsDataDirectory: join(dir, 'data/apps'),
        appReloadTimeoutMs: 5000,
        apps: {
          'web-search': {
            app: 'web-search',
            enabled: true,
            settings: { searchUrl, timeoutMs: 5000, maxBytes: 2_000_000 },
          },
        },
      },
      registry,
      host,
      store,
      credential: name => secrets[name],
    });
    await manager.start();

    const thought = makeThought(store);
    const runtime = new ToolRuntime(makeBaseConfig(), store, () => thought, host);
    const searchTool = host.bind(runtime)([]).find(tool => tool.name === 'search_web')!;

    const item = { title: 'Qiuyue Docs', url: 'https://example.com/docs', summary: 'Detailed summary', snippet: 'Short snippet' };
    body = { results: [item, { ...item, summary: '' }, ...Array(5).fill(item)] };

    const found = parseJsonResult(await searchTool.execute('s1', { query: 'Qiuyue architecture' }));
    assert.ok(thought.sources.has(found.sourceId));
    assert.equal(store.event(found.sourceId)?.kind, 'app:web-search:search');
    assert.equal(found.result.length, 5);
    assert.deepEqual(found.result[0], { title: item.title, url: item.url, description: item.summary });
    assert.equal(found.result[1].description, item.snippet);
    assert.deepEqual(requests[0], {
      method: 'POST',
      url: '/v1/tools/search',
      auth: 'Bearer ds-default-secret',
      body: { query: 'Qiuyue architecture', count: 5, need_content: false },
    });

    // Missing credential fails cleanly before making any HTTP call.
    secrets.DEEPSEEK_API_KEY = undefined;
    const beforeMissing = requests.length;
    await assert.rejects(searchTool.execute('s2', { query: 'no key' }), /search credential DEEPSEEK_API_KEY is not configured/);
    assert.equal(requests.length, beforeMissing);

    // Invalid response format, HTTP 401, and redirect refusal.
    secrets.DEEPSEEK_API_KEY = 'ds-default-secret';
    body = { web: { results: [] } };
    await assert.rejects(searchTool.execute('s3', { query: 'bad shape' }), /invalid results format/);

    status = 401;
    await assert.rejects(searchTool.execute('s4', { query: 'unauth' }), /HTTP 401/);

    status = 302;
    redirect = true;
    await assert.rejects(searchTool.execute('s5', { query: 'redir' }), /cannot redirect/);

    await manager.stop();

    // 2. Verify ctx.tokenEnv takes precedence over settings.searchKeyEnv and default DEEPSEEK_API_KEY.
    status = 200;
    redirect = false;
    body = { results: [{ title: 'Custom', url: 'https://example.com', summary: 'ok', snippet: '' }] };
    const def = createWebSearchApp();
    let registeredSearchTool!: AppTool;
    await def.setup({
      appId: 'web-search',
      instanceId: 'web-search',
      tokenEnv: 'CUSTOM_SEARCH_TOKEN',
      settings: { searchUrl, timeoutMs: 5000, maxBytes: 2_000_000, searchKeyEnv: 'DEEPSEEK_API_KEY' },
      permissions: { allow: '*', deny: [] },
      directory: dir,
      dataDirectory: join(dir, 'data/apps/web-search'),
      signal: new AbortController().signal,
      credential: name => secrets[name],
      log: () => {},
      storage: { get: () => undefined, set: () => {} },
      tool: tool => { registeredSearchTool = tool; },
      catalog: () => {},
      activity: () => {},
      promptNote: () => {},
      publish: () => {},
      observe: () => {},
      images: () => {},
      media: () => {},
      display: () => {},
      recordFormatter: () => {},
      encodeMedia: () => {},
      resolveMedia: () => {},
      onStart: () => {},
      every: () => {},
      background: () => {},
      onDispose: () => {},
    } as AppContext & { tokenEnv: string });

    const customResult = await registeredSearchTool.execute(
      { query: 'custom token test' },
      {
        signal: new AbortController().signal,
        reviewing: false,
        record: (_kind, result) => ({ sourceId: 'e:custom', result }),
        attachImages: async () => ({ attached: [], failed: [], omitted: [] }),
        attachImageData: () => {},
        action: async () => { throw new Error('unused'); },
        apps: {
          list: () => [],
          allowed: () => false,
          query: async () => undefined,
          action: async () => { throw new Error('unused'); },
          perform: async () => { throw new Error('unused'); },
        },
      } as AppCall,
    );
    assert.equal((customResult as any).result[0].title, 'Custom');
    assert.equal(requests.at(-1)?.auth, 'Bearer ds-custom-secret');

    // Direct WebSearch query length validation & credential warnings helper.
    const direct = new WebSearch({ searchUrl, searchKeyEnv: 'CUSTOM_SEARCH_TOKEN', timeoutMs: 5000, maxBytes: 2_000_000 }, name => secrets[name]);
    await assert.rejects(direct.search('   '), /128/);
    await assert.rejects(direct.search('😀'.repeat(129)), /128/);
    assert.equal(webSearchCredentialWarnings({ enabled: true, tokenEnv: 'MISSING_SEARCH_KEY' }, () => undefined).length, 1);
    assert.equal(webSearchCredentialWarnings({ enabled: true, tokenEnv: 'CUSTOM_SEARCH_TOKEN' }, name => secrets[name]).length, 0);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
    t.mock.restoreAll();
    syncBuiltinESMExports();
    await new Promise<void>(resolveClose => server.close(() => resolveClose()));
  }
});

test('createStaticBuiltinRegistrations registers all 7 built-in apps offline with valid catalogs', () => {
  const registry = new AppRegistry({ builtins: createStaticBuiltinRegistrations() });
  assert.deepEqual(registry.diagnostics(), []);
  assert.deepEqual(
    registry.list().map(entry => entry.id),
    [...BUILTIN_APP_IDS],
  );
  assert.ok((registry.get('telegram')?.catalog?.actions.length ?? 0) > 100);
  assert.ok((registry.get('discord')?.catalog?.actions.length ?? 0) >= 40);
  for (const id of BUILTIN_APP_IDS) {
    assert.equal(registry.get(id)?.origin, 'builtin');
    assert.equal(registry.get(id)?.manifest.apiVersion, 3);
  }
});

test('AppHost.images serves app:drawing:drawing and legacy drawing events through gallery when drawing is disabled', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-apps-index-gallery-'));
  const store = new Store(':memory:');
  try {
    const drawingsDir = join(dir, 'drawings');
    const library = new DrawingLibrary(store.db, drawingsDir);
    library.initialize();
    const png = await sharp({
      create: { width: 8, height: 8, channels: 4, background: { r: 220, g: 120, b: 60, alpha: 1 } },
    }).png().toBuffer();
    const idNew = 'drawing:11111111-1111-4111-8111-111111111111';
    const idLegacy = 'drawing:22222222-2222-4222-8222-222222222222';
    await library.save(idNew, png, 'png', { prompt: 'new', model: 'm', createdAt: 1000, sources: [] });
    await library.save(idLegacy, png, 'png', { prompt: 'legacy', model: 'm', createdAt: 2000, sources: [] });

    const newEvent = store.receive({
      key: 'draw:new',
      kind: 'app:drawing:drawing',
      at: 1000,
      text: 'Drawing completed',
      payload: { drawingId: idNew, prompt: 'new' },
    })!;
    const legacyEvent = store.receive({
      key: 'draw:legacy',
      kind: 'drawing',
      at: 2000,
      text: 'Legacy drawing completed',
      payload: { drawingId: idLegacy, prompt: 'legacy' },
    })!;

    const host = new AppHost();
    const painter: Painter = { model: 'test-model', paint: async () => png };
    const registry = new AppRegistry({
      builtins: createBuiltinAppRegistrations({
        store,
        host,
        defaultGalleryDir: drawingsDir,
        image: { painter },
      }),
    });

    let cfg: AppsRuntimeConfig = {
      appsDirectory: join(dir, 'apps'),
      appsDataDirectory: join(dir, 'apps-data'),
      appReloadTimeoutMs: 5000,
      apps: {
        drawing: { enabled: true, settings: { dir: drawingsDir } },
        gallery: { enabled: true },
        'web-reader': false,
        'web-search': false,
      },
    };
    const manager = new AppManager({
      config: structuredClone(cfg),
      registry,
      host,
      store,
      readConfig: () => structuredClone(cfg),
    });

    try {
      await manager.start();

      // While drawing is enabled, drawing supplies the single image for both new and legacy drawing events (no gallery duplicate).
      const enabledNew = host.images(newEvent);
      assert.equal(enabledNew.length, 1);
      assert.match(enabledNew[0]!.label, /generated image/);
      assert.ok((await enabledNew[0]!.load())?.data.length);

      const enabledLegacy = host.images(legacyEvent);
      assert.equal(enabledLegacy.length, 1);
      assert.match(enabledLegacy[0]!.label, /generated image/);
      assert.ok((await enabledLegacy[0]!.load())?.data.length);

      // Disable drawing via hot reload -> gallery immediately takes over both app:drawing:drawing and legacy drawing events.
      cfg = structuredClone(cfg);
      cfg.apps.drawing = { enabled: false, settings: { dir: drawingsDir } };
      const reloadRes = await manager.reload('drawing');
      assert.equal(reloadRes.status, 'done');

      const fallbackNew = host.images(newEvent);
      assert.equal(fallbackNew.length, 1);
      assert.equal(fallbackNew[0]!.label, `Your saved image ${idNew}`);
      assert.ok((await fallbackNew[0]!.load())?.data.length);

      const fallbackLegacy = host.images(legacyEvent);
      assert.equal(fallbackLegacy.length, 1);
      assert.equal(fallbackLegacy[0]!.label, `Your saved image ${idLegacy}`);
      assert.ok((await fallbackLegacy[0]!.load())?.data.length);
    } finally {
      await manager.stop();
    }
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
