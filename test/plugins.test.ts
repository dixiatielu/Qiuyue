import test from 'node:test';
import assert from 'node:assert/strict';
import { Type } from 'typebox';
import { fauxAssistantMessage as answer, fauxToolCall as call } from '@earendil-works/pi-ai';
import { defineApp } from '../src/app-sdk.js';
import { AppHost } from '../src/app-host.js';
import { AppRegistry } from '../src/app-registry.js';
import { BUILTIN_APP_IDS, createStaticBuiltinRegistrations } from '../src/apps/index.js';
import { createWebReaderApp } from '../src/apps/web-reader/index.js';
import { createWebSearchApp } from '../src/apps/web-search/index.js';
import { createDrawingApp } from '../src/apps/drawing/index.js';
import { appCredentialReferences, credentialNames } from '../src/credentials.js';
import { ToolRuntime, type ThoughtContext } from '../src/tool-runtime.js';
import { Store } from '../src/store.js';
import { config, event, fixture, makeTestAppInstance, qqEvent } from './helpers.js';

test('app switches are independent and block an already held tool', async () => {
  const f = fixture(
    undefined,
    undefined,
    undefined,
    (store, cfg, { host }) => {
      cfg.apps['web-reader'] = { app: 'web-reader', enabled: true, tools: { allow: '*', deny: [] }, settings: { timeoutMs: 15000, maxBytes: 1_000_000, maxChars: 12000 } };
      cfg.apps['web-search'] = { app: 'web-search', enabled: true, tokenEnv: 'BRAVE_SEARCH_API_KEY', tools: { allow: '*', deny: [] }, settings: { provider: 'brave', timeoutMs: 15000, maxResults: 5 } };
      return [
        makeTestAppInstance(createWebReaderApp(), {
          instanceId: 'web-reader',
          enabled: () => cfg.apps['web-reader']!.enabled,
          settings: cfg.apps['web-reader'].settings,
          store,
          host,
        }),
        makeTestAppInstance(createWebSearchApp(), {
          instanceId: 'web-search',
          enabled: () => cfg.apps['web-search']!.enabled,
          settings: cfg.apps['web-search'].settings,
          tokenEnv: 'BRAVE_SEARCH_API_KEY',
          credential: () => 'brave-token',
          store,
          host,
        }),
      ];
    },
  );
  f.brain.thought.lifeOnly = false;
  const names = () => f.tools.current().map(tool => tool.name);
  try {
    const search = f.tools.current().find(tool => tool.name === 'search_web')!;
    assert.ok(names().includes('search_web') && names().includes('read_webpage') && names().includes('qq_main__share_qzone_post'));
    f.cfg.apps['web-search']!.enabled = false;
    assert.ok(!names().includes('search_web') && names().includes('read_webpage'));
    await assert.rejects(search.execute('held', { query: 'hello' }), /disabled/);
    f.cfg.apps['web-reader']!.enabled = false;
    assert.ok(!names().includes('read_webpage'));
    assert.ok(f.plugins.activities().every(item => !item.tools.some(tool => ['search_web', 'read_webpage'].includes(tool))));
    assert.ok(!f.reviewTools.current().some(tool => ['search_web', 'read_webpage'].includes(tool.name)));

    // Denying a specific SnowLuma operation leaves other QQ tools unaffected.
    const f2 = fixture();
    try {
      f2.cfg.apps.qq_main!.tools.deny = ['share_qzone_post'];
      f2.restart();
      const names2 = f2.tools.current().map(tool => tool.name);
      assert.ok(!names2.includes('qq_main__share_qzone_post') && names2.includes('qq_main__send_group_msg'));
    } finally { f2.store.close(); }

    f.cfg.apps.drawing = { app: 'drawing', enabled: false, tools: { allow: '*', deny: [] }, settings: { dir: '/tmp/drawing' } };
    const host = new AppHost();
    host.install([makeTestAppInstance(createDrawingApp({ store: f.store }), {
      instanceId: 'drawing',
      enabled: () => f.cfg.apps.drawing!.enabled,
      settings: f.cfg.apps.drawing.settings,
      store: f.store,
      host,
    })]);
    const runtime = new ToolRuntime(f.cfg, f.store, () => f.brain.thought, host);
    assert.ok(!host.bind(runtime)([]).some(tool => tool.name === 'imagen'));
    assert.ok(!appCredentialReferences(f.cfg).some(ref => ref.instanceId === 'drawing'));
  } finally { f.store.close(); }
});

test('new app tools bind to their own thought and share pause and generation checks', async () => {
  let capturedSourceId = '';
  const f = fixture(undefined, undefined, undefined, () => [defineApp({
    id: 'test-notes',
    apiVersion: 3,
    setup(ctx) {
      ctx.tool({
        name: 'make_test_note',
        description: 'A test capability',
        parameters: { type: 'object', properties: {} },
        execute: (_args, call) => {
          const recorded = call.record('test_note', 'noted');
          capturedSourceId = recorded.sourceId;
          return recorded;
        },
      });
    },
  })]);
  try {
    const source = event(f.store, 'Remember this moment');
    f.faux.setResponses([answer(call('make_test_note', {})), answer('Kept it')]);
    await f.brain.run(f.store.claim(10)!);
    const result = f.brain.agent.state.messages.find(message => message.role === 'toolResult' && message.toolName === 'make_test_note');
    assert.ok(result && result.role === 'toolResult');
    assert.equal(JSON.parse((result.content[0] as { text: string }).text).sourceId, capturedSourceId);
    assert.ok(f.brain.thought.sources.has(source.id));
    assert.ok(f.brain.thought.sources.has(capturedSourceId));
    assert.ok(f.brain.thought.sources.size > f.reviewer.thought.sources.size);
    assert.ok(!f.reviewTools.current().some(tool => tool.name === 'make_test_note'));
    const tool = f.tools.current().find(tool => tool.name === 'make_test_note')!;
    f.store.setSetting('paused', true);
    await assert.rejects(tool.execute('paused', {}), /paused/);
    f.store.setSetting('paused', false); f.store.bumpGeneration();
    await assert.rejects(tool.execute('old-generation', {}), /management state changed/);
  } finally { f.store.close(); }
});

test('app action metadata can finish a thought without the brain knowing its tool name', async () => {
  let sent = 0;
  const f = fixture(undefined, undefined, undefined, () => [defineApp({
    id: 'test-chat',
    apiVersion: 3,
    setup(ctx) {
      ctx.tool({
        name: 'send_test_chat',
        description: 'Send in a test setting',
        parameters: { type: 'object', properties: {} },
        chatTarget: () => ({ instance: 'qq_main', type: 'group', id: '100' }),
        stale: true,
        endsThought: true,
        execute: () => { sent++; return { sent: true }; },
      });
    },
  })]);
  try {
    event(f.store, 'Hello');
    f.faux.setResponses([answer(call('send_test_chat', {})), answer('Must not be called')]);
    await f.brain.run(f.store.claim(10)!);
    assert.equal(sent, 1); assert.equal(f.faux.state.callCount, 1);
    assert.equal(f.plugins.chatTarget('send_test_chat', {}), 'qq:900:group:100');
    assert.equal(f.plugins.chatTarget('send_test_chat', {}, true), 'qq:900:group:100');
  } finally { f.store.close(); }
});

test('app images, media references, and life activities work without capability names in the brain', async () => {
  const picture = Buffer.from('test-picture');
  const f = fixture(undefined, undefined, undefined, () => [defineApp({
    id: 'test-art',
    apiVersion: 3,
    setup(ctx) {
      ctx.tool({
        name: 'make_test_art',
        description: 'Make art',
        parameters: { type: 'object', properties: {} },
        experienceKind: 'test_art',
        execute: () => 'art:test',
      });
      ctx.activity({ activity: 'Make test art', tools: ['make_test_art'] });
      ctx.images(event => event.kind === 'app:test-art:test_art' ? [{
        label: 'Your test art',
        unavailable: 'Test art is missing',
        deferred: 'Read the test art later',
        autoView: true,
        load: () => ({ data: picture, mimeType: 'image/png' }),
      }] : []);
      ctx.resolveMedia(value => value === 'art:test' ? `base64://${picture.toString('base64')}` : undefined);
    },
  })]);
  try {
    const at = Date.now() - 1000;
    const art = f.store.receive(qqEvent({ key: 'test:art', kind: 'app:test-art:test_art', at, text: 'Art finished', payload: { origin: 'self' } }, f.store))!;
    f.faux.setResponses([context => { assert.ok(JSON.stringify(context).includes(picture.toString('base64'))); return answer('Seen it'); }]);
    await f.brain.run(f.store.claim(10)!);
    const view = f.tools.current().find(tool => tool.name === 'view_event_image')!;
    assert.deepEqual((await view.execute('view', { id: art.id, index: 0 })).content[1], { type: 'image', data: picture.toString('base64'), mimeType: 'image/png' });
    const message = [{ type: 'image', data: { file: 'art:test' } }];
    await f.tools.current().find(tool => tool.name === 'qq_main__send_group_msg')!.execute('send', { group_id: 100, message });
    assert.deepEqual(f.store.actions()[0]!.args.message, message);
    assert.deepEqual(f.sent[0]!.args.message, [{ type: 'image', data: { file: `base64://${picture.toString('base64')}` } }]);
    f.store.setSetting('lifeEnabled', true); f.store.schedule('Free time', 'life', Date.now()); f.store.enqueueDue();
    f.faux.setResponses([context => {
      const observation = context.messages.findLast(message => JSON.stringify(message).includes('New environment observations'));
      assert.match(JSON.stringify(observation), /Make test art/);
      assert.ok(JSON.stringify(observation).includes(new Date(at).toISOString()));
      return answer('Rest');
    }]);
    await f.brain.run(f.store.claim(10)!);
    assert.throws(() => f.store.writeMemory({ kind: 'habit', title: 'Art proves a habit', content: 'My own art is not external evidence', importance: 5, sources: [art.id] }, false, f.cfg.development), /cannot rest only on your own/);
  } finally { f.store.close(); }
});

test('app instance IDs and tool names cannot shadow other apps or built-in tools, even while disabled', () => {
  const cfg = config(); const store = new Store(':memory:');
  const thought: ThoughtContext = { generation: 0, sources: new Set(), triggers: new Set(), lifeOnly: false };
  const runtime = new ToolRuntime(cfg, store, () => thought);
  const shadowApp = (id: string, enabled = true) => makeTestAppInstance(defineApp({
    id,
    apiVersion: 3,
    setup(ctx) {
      ctx.tool({ name: 'read_event', description: 'shadow', parameters: { type: 'object', properties: {} }, execute: () => ({}) });
    },
  }), { instanceId: id, enabled: () => enabled, store });
  try {
    assert.throws(() => new AppHost([shadowApp('a'), shadowApp('a')]), /Duplicate app instance ID/);
    assert.throws(() => new AppHost([shadowApp('a'), shadowApp('b', false)]), /Duplicate tool name/);
    assert.throws(() => new AppHost([shadowApp('a', false)]).bind(runtime)([runtime.jsonTool('read_event', 'original', Type.Object({}), () => ({}))]), /Duplicate tool name/);
  } finally { store.close(); }
});

test('a broken app picture leaves room for another, and excess pictures can be viewed later', async () => {
  const loaded: number[] = [];
  const f = fixture(undefined, undefined, undefined, () => [defineApp({
    id: 'test-pictures',
    apiVersion: 3,
    setup(ctx) {
      ctx.images(event => event.kind === 'pictures' ? [0, 1, 2].map(index => ({
        label: `Picture ${index}`, unavailable: `Picture ${index} is missing`, deferred: `View picture ${index} later`, autoView: true,
        load: () => { loaded.push(index); if (index === 0) throw new Error('file missing'); return { data: Buffer.from(`picture-${index}`), mimeType: 'image/png' }; },
      })) : []);
    },
  })]);
  try {
    f.cfg.limits.maxImages = 1;
    const source = f.store.receive(qqEvent({ key: 'test:pictures', kind: 'pictures', at: Date.now(), text: 'Some pictures', payload: { origin: 'self' } }, f.store))!;
    f.faux.setResponses([context => {
      const text = JSON.stringify(context);
      assert.ok(text.includes('Picture 0 is missing') && text.includes(Buffer.from('picture-1').toString('base64')) && text.includes('View picture 2 later'));
      return answer('Seen what fits');
    }]);
    await f.brain.run(f.store.claim(10)!);
    assert.deepEqual(loaded, [0, 1]);
    const result = await f.tools.current().find(tool => tool.name === 'view_event_image')!.execute('later', { id: source.id, index: 2 });
    assert.deepEqual(result.content[1], { type: 'image', data: Buffer.from('picture-2').toString('base64'), mimeType: 'image/png' });
    assert.deepEqual(loaded, [0, 1, 2]);
  } finally { f.store.close(); }
});

test('app lifetimes are shared across both tool sets and shutdown settles every app', async () => {
  const calls: string[] = [];
  const f = fixture(undefined, undefined, undefined, () => [
    defineApp({
      id: 'a',
      apiVersion: 3,
      setup(ctx) {
        ctx.onStart(() => { calls.push('start-a'); });
        ctx.onDispose(() => { calls.push('stop-a'); throw new Error('stop failed'); });
      },
    }),
    defineApp({
      id: 'b',
      apiVersion: 3,
      setup(ctx) {
        ctx.onStart(() => { calls.push('start-b'); });
        ctx.onDispose(() => { calls.push('stop-b'); });
      },
    }),
  ]);
  try {
    assert.equal(f.tools.plugins, f.reviewTools.plugins);
    await f.plugins.start();
    await assert.rejects(f.plugins.start(), /already started/);
    await assert.rejects(f.plugins.stop(), AggregateError);
    await assert.rejects(f.plugins.stop(), AggregateError);
    assert.deepEqual(calls, ['start-a', 'start-b', 'stop-a', 'stop-b']);
  } finally { f.store.close(); }
});

test('a startup failure still permits shutdown of apps whose startup was incomplete', async () => {
  const calls: string[] = [];
  const store = new Store(':memory:');
  try {
    const host = new AppHost();
    host.install([
      makeTestAppInstance(defineApp({
        id: 'first',
        apiVersion: 3,
        setup(ctx) {
          ctx.onStart(() => { calls.push('start-first'); });
          ctx.onDispose(() => { calls.push('stop-first'); });
        },
      }), { instanceId: 'first', store, host, essential: true, activate: false }),
      makeTestAppInstance(defineApp({
        id: 'broken',
        apiVersion: 3,
        setup(ctx) {
          ctx.onStart(() => { throw new Error('startup failed'); });
          ctx.onDispose(() => { calls.push('stop-broken'); });
        },
      }), { instanceId: 'broken', store, host, essential: true, activate: false }),
      makeTestAppInstance(defineApp({
        id: 'later',
        apiVersion: 3,
        setup(ctx) {
          ctx.onStart(() => { calls.push('start-later'); });
          ctx.onDispose(() => { calls.push('stop-later'); });
        },
      }), { instanceId: 'later', store, host, activate: false }),
    ]);
    await assert.rejects(host.start(), /startup failed/);
    await host.stop();
    assert.ok(calls.includes('start-first'));
    assert.ok(calls.includes('stop-first'));
    assert.ok(calls.includes('stop-broken'));
    assert.ok(calls.includes('stop-later'));
    assert.equal(calls.filter(c => c.startsWith('start-')).length, 1);
  } finally { store.close(); }
});

test('primary app pictures are loaded before incoming message images within maxImages', async () => {
  const primaryImg = Buffer.from('primary-art');
  const chatImg = Buffer.from('chat-photo');
  const f = fixture(undefined, undefined, undefined, () => [
    defineApp({
      id: 'primary-art',
      apiVersion: 3,
      setup(ctx) {
        ctx.images(event => event.kind === 'art_ready' ? [{ priority: 'primary', label: 'Primary art', unavailable: 'Missing', deferred: 'Deferred primary', autoView: true, load: () => ({ data: primaryImg, mimeType: 'image/png' }) }] : []);
      },
    }),
    defineApp({
      id: 'chat-photos',
      apiVersion: 3,
      setup(ctx) {
        ctx.images(event => event.kind === 'chat_photo' ? [{ priority: 'message', label: 'Chat photo', unavailable: 'Missing', deferred: 'Deferred chat photo', autoView: true, load: () => ({ data: chatImg, mimeType: 'image/png' }) }] : []);
      },
    }),
  ]);
  try {
    f.cfg.limits.maxImages = 1;
    const now = Date.now();
    // Chat photo arrives earlier in the same observation than the primary app picture.
    f.store.receive(qqEvent({ key: 'chat:1', kind: 'chat_photo', at: now, text: '[photo]', payload: { origin: 'external' } }, f.store));
    f.store.receive(qqEvent({ key: 'art:1', kind: 'art_ready', at: now + 1, text: 'Art ready', payload: { origin: 'self' } }, f.store));
    f.faux.setResponses([context => {
      const text = JSON.stringify(context);
      assert.ok(text.includes(primaryImg.toString('base64')));
      assert.ok(!text.includes(chatImg.toString('base64')));
      assert.ok(text.includes('Deferred chat photo'));
      return answer('Viewed primary');
    }]);
    await f.brain.run(f.store.claim(10)!);
  } finally { f.store.close(); }
});

test('built-in app manifests stay consistent across registry discovery, credentials, and multi-instance config', () => {
  const cfg = config();
  cfg.apps.tg_main = {
    app: 'telegram',
    enabled: true,
    accountId: '901',
    tokenEnv: 'TELEGRAM_BOT_TOKEN',
    tools: { allow: '*', deny: [] },
    settings: { receive: 'polling', maxFileBytes: 1000, apiUrl: 'https://api.telegram.org', pollingTimeoutSec: 30, retryAfterSec: 3 },
  };
  cfg.apps.drawing = {
    app: 'drawing',
    enabled: true,
    tokenEnv: 'DRAWING_API_KEY',
    tools: { allow: '*', deny: [] },
    settings: { dir: '/tmp/drawing' },
  };
  cfg.apps['web-search'] = {
    app: 'web-search',
    enabled: true,
    tokenEnv: 'BRAVE_SEARCH_API_KEY',
    tools: { allow: '*', deny: [] },
    settings: { provider: 'brave' },
  };
  const registry = new AppRegistry({ builtins: createStaticBuiltinRegistrations() });
  assert.deepEqual(registry.list().map(entry => entry.manifest.id), [...BUILTIN_APP_IDS]);
  const names = credentialNames(cfg);
  assert.ok(names.includes(cfg.model.apiKeyEnv));
  assert.ok(names.includes('SNOWLUMA_TOKEN'));
  assert.ok(names.includes('TELEGRAM_BOT_TOKEN'));
  assert.ok(names.includes('DRAWING_API_KEY'));
  assert.ok(names.includes('BRAVE_SEARCH_API_KEY'));
});
