import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as turn } from 'node:timers/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fauxAssistantMessage as answer } from '@earendil-works/pi-ai';
import { AppManager } from '../src/app-manager.js';
import { AppRegistry } from '../src/app-registry.js';
import { AppHost } from '../src/app-host.js';
import { loadExternalAppModule } from '../src/app-loader.js';
import { createBuiltinAppRegistrations } from '../src/apps/index.js';
import { createDrawingApp } from '../src/apps/drawing/index.js';
import { DrawingLibrary } from '../src/apps/gallery/store.js';
import { LifeRuntime } from '../src/runtime.js';
import { contextIdentity } from '../src/brain.js';
import { callControl, handleControl, serveControl } from '../src/control.js';
import type { CredentialReader } from '../src/credentials.js';
import type { SocialAdapter } from '../src/platform.js';
import { deferred, event, fixture } from './helpers.js';

function harness(readCredentials?: () => CredentialReader, adapter?: SocialAdapter, extraApps?: Record<string, any>) {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-reload-'));
  const f = fixture(adapter);
  const appsDirectory = join(dir, 'apps');
  const appsDataDirectory = join(dir, 'data');
  const drawingDir = join(dir, 'drawings');
  mkdirSync(appsDirectory, { recursive: true });
  mkdirSync(appsDataDirectory, { recursive: true });
  f.cfg.appsDirectory = appsDirectory;
  f.cfg.appsDataDirectory = appsDataDirectory;
  f.cfg.appReloadTimeoutMs = 5000;
  f.cfg.apps.qq_main!.accountId = '10001';
  f.store.db.prepare("DELETE FROM settings WHERE key='platformAccounts'").run();
  f.cfg.apps.drawing!.settings.dir = drawingDir;
  f.cfg.apps.gallery!.settings.dir = drawingDir;
  f.cfg.apps.drawing!.enabled = false;
  f.cfg.apps.gallery!.enabled = true;
  if (extraApps) Object.assign(f.cfg.apps, extraApps);

  let saved = structuredClone(f.cfg);
  const social: SocialAdapter = adapter ?? {
    execute: async (_action, _args) => ({ message_id: -42 }),
  };
  const registry = new AppRegistry({
    appsDirectory,
    builtins: createBuiltinAppRegistrations({
      store: f.store,
      host: f.plugins,
      snowluma: { social },
      embedding: f.cfg.embedding,
      defaultGalleryDir: () => drawingDir,
      timeZone: f.cfg.timeZone,
      actionsPerHour: f.cfg.limits.actionsPerHour,
    }),
  });
  const runtime = new LifeRuntime(f.cfg, f.store, f.brain, f.reviewer);
  const manager = new AppManager({
    config: f.cfg,
    registry,
    host: f.plugins,
    store: f.store,
    readConfig: () => structuredClone(saved),
    credential: readCredentials ? readCredentials() : () => undefined,
    readCredentials,
  });
  manager.connect(
    runtime,
    () => { const changed = f.brain.refreshTools(); f.reviewer.refreshTools(); return changed; },
    () => f.brain.activityPrompts(),
  );

  const writeApp = (
    id: string,
    manifest: Record<string, unknown> | string,
    code?: string,
    extraFiles: Record<string, string> = {},
  ) => {
    const appDir = join(appsDirectory, id);
    mkdirSync(appDir, { recursive: true });
    writeFileSync(join(appDir, 'app.json'), typeof manifest === 'string' ? manifest : JSON.stringify(manifest, null, 2));
    if (code !== undefined) writeFileSync(join(appDir, 'index.mjs'), code);
    for (const [name, content] of Object.entries(extraFiles)) {
      writeFileSync(join(appDir, name), content);
    }
  };
  const writeFile = (id: string, file: string, content: string) => {
    const appDir = join(appsDirectory, id);
    mkdirSync(appDir, { recursive: true });
    writeFileSync(join(appDir, file), content);
  };
  const execute = async (name: string, args = {}, review = false) => {
    const brain = review ? f.reviewer : f.brain;
    brain.thought.lifeOnly = false;
    brain.thought.generation = f.store.settings().generation;
    brain.thought.reviewing = review;
    const tool = (review ? f.reviewTools : f.tools).current().find(item => item.name === name)!;
    assert.ok(tool, `expected tool ${name} to exist`);
    const result = await tool.execute('test', args);
    return JSON.parse((result.content[0] as { text: string }).text);
  };
  return {
    ...f,
    dir,
    appsDirectory,
    appsDataDirectory,
    drawingDir,
    registry,
    manager,
    runtime,
    writeApp,
    writeFile,
    execute,
    get saved() { return saved; },
    set saved(next) { saved = next; },
    close: async () => {
      await manager.stop();
      await runtime.stop();
      f.store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

const sampleManifest = (overrides: Record<string, unknown> = {}) => ({
  id: 'sample',
  apiVersion: 3,
  name: 'Sample',
  version: '1.0.0',
  defaultEnabled: true,
  defaults: { city: 'Shanghai' },
  configSchema: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'], additionalProperties: false },
  ...overrides,
});

const sampleCode = (description = 'Read a sample', activityExtra = '') => `
import { value } from './helper.mjs';
export default {
  id: 'sample',
  apiVersion: 3,
  setup(ctx) {
    ctx.tool({
      name: 'sample_read',
      description: ${JSON.stringify(description)},
      parameters: { type: 'object', properties: {} },
      readOnly: true,
      review: true,
      execute(args, call) {
        const count = (ctx.storage.get('count') ?? 0) + 1;
        ctx.storage.set('count', count);
        return call.record('reading', { value, count, city: ctx.settings.city });
      },
    });
    ctx.observe(() => ['A sample observation']);
    ctx.activity({ activity: 'Read a sample', tools: ['sample_read']${activityExtra} });
  },
};`;

test('SDK activity prompt edits renew both contexts, failed candidates retain guidance, and disable removes it', async () => {
  const h = harness();
  try {
    h.writeApp('sample', sampleManifest(), sampleCode('Read a sample', `, instructions: ${JSON.stringify('Choose a sample when curious.')}`), {
      'helper.mjs': 'export const value = 1;',
    });
    await h.manager.start();
    assert.ok(h.brain.agent.state.systemPrompt.includes('Choose a sample when curious.'));
    assert.ok(h.reviewer.agent.state.systemPrompt.includes('Choose a sample when curious.'));
    assert.ok(JSON.stringify(h.manager.request(['prompts'])).includes('Choose a sample when curious.'));

    const identity = contextIdentity(h.cfg, h.tools);
    h.writeFile('sample', 'index.mjs', sampleCode('Read a sample', `, instructions: ${JSON.stringify('Read a sample at your own pace.')}`));
    const updated = await h.manager.reload('sample');
    assert.equal(updated.status, 'done');
    assert.equal(updated.contextReset, true);
    assert.notEqual(contextIdentity(h.cfg, h.tools), identity);
    for (const brain of [h.brain, h.reviewer]) {
      assert.ok(brain.agent.state.systemPrompt.includes('Read a sample at your own pace.'));
      assert.ok(!brain.agent.state.systemPrompt.includes('Choose a sample when curious.'));
    }

    h.writeFile('sample', 'index.mjs', sampleCode('Read a sample', ', instructions: 42'));
    const failed = await h.manager.reload('sample');
    assert.equal(failed.status, 'failed');
    assert.match(failed.error ?? '', /instructions/i);
    assert.ok(h.brain.agent.state.systemPrompt.includes('Read a sample at your own pace.'));

    h.saved.apps.sample = false as any;
    const disabled = await h.manager.reload('sample');
    assert.equal(disabled.status, 'done');
    assert.ok(!h.brain.agent.state.systemPrompt.includes('Read a sample at your own pace.'));
    assert.ok(!h.reviewer.agent.state.systemPrompt.includes('Read a sample at your own pace.'));
  } finally { await h.close(); }
});

test('manifest defaults disable arbitrary user code before import and broken metadata cannot prevent explicit disable', async () => {
  const h = harness();
  try {
    h.writeApp('reading-room', { id: 'reading-room', apiVersion: 3, name: 'Reading room', version: '1.0.0', defaultEnabled: false }, 'throw new Error("Must not import while disabled");');
    h.writeApp('broken', '{bad json');
    await h.manager.start();
    const discovered = h.manager.status().discovered.find(entry => entry.id === 'reading-room')!;
    assert.equal(discovered.manifest.name, 'Reading room');
    assert.equal(discovered.manifest.defaultEnabled, false);
    assert.equal(h.manager.status().apps.find(app => app.instanceId === 'reading-room'), undefined);
    assert.ok(h.manager.status().diagnostics.some(d => d.id === 'broken'));
    assert.ok(h.tools.current().some(tool => tool.name === 'remember'), 'a broken app does not prevent core startup');

    h.saved.apps['reading-room'] = true as any;
    const failEnable = await h.manager.reload('reading-room');
    assert.equal(failEnable.status, 'failed');
    assert.match(failEnable.error ?? '', /Must not import/);

    h.writeFile('reading-room', 'app.json', '{bad json');
    h.saved.apps['reading-room'] = false as any;
    const disableBroken = await h.manager.reload('reading-room');
    assert.equal(disableBroken.status, 'done');
    assert.equal(h.manager.status().apps.find(app => app.instanceId === 'reading-room')?.state, 'disabled');

    h.writeApp('reading-room', { id: 'reading-room', apiVersion: 3, name: 'Reading room', version: '1.0.0', defaultEnabled: true }, 'export default { id: "reading-room", apiVersion: 3, setup() {} };');
    delete h.saved.apps['reading-room'];
    const reenabled = await h.manager.reload('reading-room');
    assert.equal(reenabled.status, 'done');
    assert.equal(h.manager.status().apps.find(app => app.instanceId === 'reading-room')?.state, 'running');

    h.writeFile('reading-room', 'app.json', JSON.stringify({ id: 'reading-room', apiVersion: 3, name: 'Reading room', version: '1.0.0', defaultEnabled: false }));
    assert.equal(h.manager.status().apps.find(app => app.instanceId === 'reading-room')?.pending, true);
    const turnedOff = await h.manager.reload('reading-room');
    assert.equal(turnedOff.status, 'done');
    assert.equal(h.manager.status().apps.find(app => app.instanceId === 'reading-room'), undefined);
  } finally { await h.close(); }
});

test('external apps reload independently, retain progress and reject invalid candidates', async () => {
  const h = harness();
  const installVideoReader = () => h.writeApp(
    'video-reader',
    {
      id: 'video-reader',
      apiVersion: 3,
      name: 'Video Reader',
      version: '1.0.0',
      defaultEnabled: false,
      defaults: { cookieEnv: 'VIDEO_READER_COOKIE', requestsPerDay: 20 },
      configSchema: {
        type: 'object',
        properties: {
          cookieEnv: { type: 'string', credential: true },
          requestsPerDay: { type: 'integer', minimum: 1 },
        },
        additionalProperties: false,
      },
    },
    `export default {
      id: 'video-reader',
      apiVersion: 3,
      setup(ctx) {
        ctx.tool({
          name: 'vr_read',
          description: 'Read video details',
          parameters: { type: 'object', properties: {} },
          readOnly: true,
          execute: () => ({ limit: ctx.settings.requestsPerDay }),
        });
        ctx.tool({
          name: 'vr_history',
          description: 'Read saved video history',
          parameters: { type: 'object', properties: {} },
          readOnly: true,
          execute: () => ({ items: ctx.storage.get('history', []) }),
        });
      },
    };`,
  );
  const installNotesFeed = () => h.writeApp(
    'notes-feed',
    {
      id: 'notes-feed',
      apiVersion: 3,
      name: 'Notes Feed',
      version: '1.0.0',
      defaultEnabled: false,
      defaults: { baseUrl: 'http://127.0.0.1:18060' },
      configSchema: {
        type: 'object',
        properties: { baseUrl: { type: 'string' } },
        additionalProperties: false,
      },
    },
    `export default {
      id: 'notes-feed',
      apiVersion: 3,
      setup(ctx) {
        const parsed = new URL(ctx.settings.baseUrl);
        if (parsed.username || parsed.password) throw new Error('Invalid service URL: credentials not allowed.');
        ctx.tool({
          name: 'nf_history',
          description: 'Read notes feed history',
          parameters: { type: 'object', properties: {} },
          readOnly: true,
          execute: () => ({ items: ctx.storage.get('history', []) }),
        });
      },
    };`,
  );

  try {
    installVideoReader();
    installNotesFeed();
    await h.manager.start();
    const discovered = h.manager.status().discovered.find(entry => entry.id === 'video-reader')!;
    assert.equal(discovered.origin, 'external');
    assert.equal(discovered.manifest.defaultEnabled, false);
    assert.equal(h.manager.status().apps.find(app => app.instanceId === 'video-reader'), undefined);
    assert.equal(discovered.manifest.defaults?.cookieEnv, 'VIDEO_READER_COOKIE');
    assert.ok(discovered.manifest.configSchema?.properties);

    h.saved.apps['notes-feed'] = true as any;
    assert.equal((await h.manager.reload('notes-feed')).status, 'done');
    const nfInstance = h.plugins.get('notes-feed');
    const nfTool = h.tools.current().find(tool => tool.name === 'nf_history')!;

    h.saved.apps['video-reader'] = true as any;
    const vrEnabled = await h.manager.reload('video-reader');
    assert.equal(vrEnabled.status, 'done');
    assert.equal(vrEnabled.contextReset, true);
    assert.ok(h.tools.current().some(tool => tool.name === 'vr_read'));

    h.store.setSetting('app:video-reader:history', [{ id: 'V1', title: 'Clouds', saved: true, cursor: { subtitleOffset: 80 } }]);
    const identity = contextIdentity(h.cfg, h.tools);
    h.saved.apps['video-reader'] = { app: 'video-reader', enabled: true, tools: { allow: '*', deny: [] }, settings: { requestsPerDay: 30 } };
    assert.equal(h.manager.status().apps.find(app => app.instanceId === 'video-reader')?.pending, true);
    const updated = await h.manager.reload('video-reader');
    assert.equal(updated.status, 'done');
    assert.equal(updated.contextReset, false);
    assert.equal(contextIdentity(h.cfg, h.tools), identity);
    assert.equal((await h.execute('vr_history')).items[0].cursor.subtitleOffset, 80);

    h.saved.apps['video-reader'] = { app: 'video-reader', enabled: true, tools: { allow: '*', deny: [] }, settings: { requestsPerDay: -1 } };
    const invalid = await h.manager.reload('video-reader');
    assert.equal(invalid.status, 'failed');
    assert.match(invalid.error ?? '', /Invalid .*settings|must be >= 1/i);
    assert.equal((await h.execute('vr_history')).items.length, 1);

    h.saved.apps['video-reader'] = { app: 'video-reader', enabled: false, tools: { allow: '*', deny: [] }, settings: { requestsPerDay: -1 } };
    const disabled = await h.manager.reload('video-reader');
    assert.equal(disabled.status, 'done', 'invalid settings do not prevent disabling an app');
    assert.ok(!h.tools.current().some(tool => tool.name === 'vr_read'));
    assert.equal(h.store.setting<any[]>('app:video-reader:history', [])[0]?.saved, true);
    assert.equal(h.plugins.get('notes-feed'), nfInstance, 'reloading one app leaves the other instance alone');
    h.brain.thought.generation = h.store.settings().generation;
    assert.deepEqual(JSON.parse(((await nfTool.execute('still-valid', {})).content[0] as { text: string }).text).items, []);
    assert.deepEqual((await h.execute('nf_history')).items, []);

    delete h.saved.apps['video-reader'];
    rmSync(join(h.appsDirectory, 'video-reader'), { recursive: true });
    assert.equal((await h.manager.reload('video-reader')).status, 'done');
    assert.ok(!h.plugins.installed().some(inst => inst.instanceId === 'video-reader'));
    assert.deepEqual((await h.execute('nf_history')).items, []);

    installVideoReader();
    h.saved.apps['video-reader'] = { app: 'video-reader', enabled: true, tools: { allow: '*', deny: [] }, settings: {} };
    assert.equal((await h.manager.reload('video-reader')).status, 'done');
    assert.equal((await h.execute('vr_history')).items[0].cursor.subtitleOffset, 80);

    h.saved.apps['notes-feed'] = { app: 'notes-feed', enabled: true, tools: { allow: '*', deny: [] }, settings: { baseUrl: 'http://user:secret@localhost:18060' } };
    const badUrl = await h.manager.reload('notes-feed');
    assert.equal(badUrl.status, 'failed');
    assert.match(badUrl.error ?? '', /service URL/);
    assert.deepEqual((await h.execute('nf_history')).items, []);
    assert.equal((await h.execute('vr_history')).items.length, 1);
  } finally { await h.close(); }
});

test('user apps load and refresh helper files in both brains, keep data and compatible working context, and revoke old tools', async () => {
  const h = harness();
  try {
    h.writeApp('sample', sampleManifest(), sampleCode(), { 'helper.mjs': 'export const value = 1;' });
    await h.manager.start();
    assert.deepEqual((await h.execute('sample_read')).result, { value: 1, count: 1, city: 'Shanghai' });
    const old = h.tools.current().find(tool => tool.name === 'sample_read')!;
    event(h.store); h.faux.setResponses([answer('I remember this.')]); await h.brain.run(h.store.claim(10)!);
    const transcript = structuredClone(h.brain.agent.state.messages);
    const identity = contextIdentity(h.cfg, h.tools), generation = h.store.settings().generation;
    h.writeFile('sample', 'helper.mjs', 'export const value = 2;');
    assert.equal(h.manager.status().apps.find(app => app.instanceId === 'sample')?.pending, true);
    const reloaded = await h.manager.reload('sample');
    assert.equal(reloaded.status, 'done');
    assert.equal(reloaded.contextReset, false);
    assert.equal(contextIdentity(h.cfg, h.tools), identity);
    assert.equal(h.store.settings().generation, generation);
    assert.deepEqual(h.brain.agent.state.messages, transcript);
    assert.deepEqual((await h.execute('sample_read', {}, true)).result, { value: 2, count: 2, city: 'Shanghai' });
    await assert.rejects(old.execute('stale', {}), /old version|reloaded/);
    assert.equal(h.manager.status().apps.find(app => app.instanceId === 'sample')?.pending, false);
    assert.equal(readdirSync(join(h.appsDirectory, 'sample/.qiuyue-cache')).length, 1);
  } finally { await h.close(); }
});

test('tool declaration changes renew context once, while app settings and core settings apply separately', async () => {
  const h = harness();
  try {
    h.writeApp('sample', sampleManifest(), sampleCode(), { 'helper.mjs': 'export const value = 1;' });
    await h.manager.start();
    event(h.store); h.faux.setResponses([answer('Keep this experience.')]); await h.brain.run(h.store.claim(10)!);
    const generation = h.store.settings().generation, persona = h.cfg.persona;
    h.saved.apps.sample = { app: 'sample', enabled: true, tools: { allow: '*', deny: [] }, settings: { city: 'Beijing' } };
    h.saved.persona = 'A different persona';
    const settingsOnly = await h.manager.reload('sample');
    assert.equal(settingsOnly.status, 'done');
    assert.equal(settingsOnly.contextReset, false);
    assert.equal(h.cfg.persona, persona);
    assert.equal((await h.execute('sample_read')).result.city, 'Beijing');

    h.writeFile('sample', 'index.mjs', sampleCode('Read a different sample'));
    const toolChanged = await h.manager.reload('sample');
    assert.equal(toolChanged.status, 'done');
    assert.equal(toolChanged.contextReset, true);
    assert.equal(h.store.settings().generation, generation + 1);
    assert.equal(h.brain.agent.state.messages.length, 1);
    assert.ok(h.store.recent(20).some(item => item.text === 'Hello'));
  } finally { await h.close(); }
});

test('syntax errors, incompatible interfaces, invalid settings and conflicts keep the running version', async () => {
  const h = harness();
  try {
    h.writeApp('sample', sampleManifest(), sampleCode(), { 'helper.mjs': 'export const value = 1;' });
    await h.manager.start();
    const identity = contextIdentity(h.cfg, h.tools);
    for (const text of [
      'export default {',
      sampleCode().replace('apiVersion: 3', 'apiVersion: 1'),
      sampleCode().replace('apiVersion: 3', 'apiVersion: 9'),
      sampleCode().replace("name: 'sample_read'", "name: 'read_event'"),
    ]) {
      h.writeFile('sample', 'index.mjs', text);
      const res = await h.manager.reload('sample');
      assert.equal(res.status, 'failed');
      assert.equal((await h.execute('sample_read')).result.value, 1);
      assert.equal(contextIdentity(h.cfg, h.tools), identity);
    }
    h.writeFile('sample', 'index.mjs', sampleCode());
    h.saved.apps.sample = { app: 'sample', enabled: true, tools: { allow: '*', deny: [] }, settings: { city: 42 } };
    const badSettings = await h.manager.reload('sample');
    assert.equal(badSettings.status, 'failed');
    assert.match(badSettings.error ?? '', /Invalid settings|string/i);
    assert.equal((await h.execute('sample_read')).result.city, 'Shanghai');
    assert.equal(readdirSync(join(h.appsDirectory, 'sample/.qiuyue-cache')).length, 1, 'failed snapshots are cleaned');
  } finally { await h.close(); }
});

test('one broken user app does not prevent startup, and disabling and removing apps revokes their tools', async () => {
  const h = harness();
  try {
    h.writeApp('sample', sampleManifest(), sampleCode(), { 'helper.mjs': 'export const value = 1;' });
    h.writeApp('broken', { id: 'broken', apiVersion: 3, name: 'Broken', version: '1.0.0', defaultEnabled: true }, 'throw new Error("broken startup");');
    await h.manager.start();
    assert.match(h.manager.status().apps.find(app => app.instanceId === 'broken')?.error ?? '', /broken startup/);
    assert.equal((await h.execute('sample_read')).result.value, 1);

    // Still broken, it is left out of a reload of everything as it was left out at startup.
    const allRes = await h.manager.reload('all');
    assert.equal(allRes.status, 'done');
    assert.match(h.manager.status().apps.find(app => app.instanceId === 'broken')?.error ?? '', /broken startup/);

    h.saved.apps.sample = false as any;
    assert.equal((await h.manager.reload('sample')).status, 'done');
    assert.ok(!h.tools.current().some(tool => tool.name === 'sample_read'));
    assert.equal(h.manager.status().apps.find(app => app.instanceId === 'sample')?.state, 'disabled');

    h.saved.apps.sample = true as any;
    assert.equal((await h.manager.reload('sample')).status, 'done');
    assert.equal((await h.execute('sample_read')).result.count, 2);

    delete h.saved.apps.sample;
    rmSync(join(h.appsDirectory, 'sample'), { recursive: true });
    assert.equal((await h.manager.reload('sample')).status, 'done');
    assert.ok(!h.tools.current().some(tool => tool.name === 'sample_read'));
  } finally { await h.close(); }
});

test('host-owned timers and asynchronous disposal do not accumulate across reloads', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const h = harness();
  try {
    h.writeApp('timer', { id: 'timer', apiVersion: 3, name: 'Timer', version: '1.0.0', defaultEnabled: true }, `
      import { appendFile } from 'node:fs/promises';
      import { join } from 'node:path';
      export default {
        id: 'timer',
        apiVersion: 3,
        setup(ctx) {
          ctx.every(1000, () => ctx.storage.set('ticks', (ctx.storage.get('ticks') ?? 0) + 1));
          ctx.onDispose(async () => { await appendFile(join(ctx.dataDirectory, 'disposed'), 'x'); });
        },
      };`);
    await h.manager.start();
    t.mock.timers.tick(1000); await turn();
    assert.equal(h.store.setting('app:timer:ticks'), 1);
    for (let i = 0; i < 3; i++) {
      assert.equal((await h.manager.reload('timer')).status, 'done');
    }
    assert.equal(readFileSync(join(h.appsDataDirectory, 'timer/disposed'), 'utf8'), 'xxx');
    t.mock.timers.tick(1000); await turn();
    assert.equal(h.store.setting('app:timer:ticks'), 2);
  } finally { await h.close(); }
});

test('reload drains background tasks, preserves their observations, and does not start new timer work meanwhile', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const h = harness();
  try {
    h.writeApp('worker', { id: 'worker', apiVersion: 3, name: 'Worker', version: '1.0.0', defaultEnabled: true }, `
      export default {
        id: 'worker',
        apiVersion: 3,
        setup(ctx) {
          ctx.every(100, () => ctx.storage.set('ticks', (ctx.storage.get('ticks') ?? 0) + 1));
          ctx.tool({
            name: 'start_work',
            description: 'Start background work',
            parameters: { type: 'object' },
            execute() {
              ctx.background(async () => {
                await new Promise(resolve => setTimeout(resolve, 1000));
                ctx.publish({ key: 'result', kind: 'finished', text: 'Finished work', origin: 'self' });
              });
              return { started: true };
            },
          });
        },
      };`);
    await h.manager.start();
    await h.execute('start_work');
    const reloading = h.manager.reload('worker');
    // Allow prepare/quiesce microtasks to run so the worker enters idle drain.
    for (let i = 0; i < 10; i++) await turn();
    const before = h.store.setting('app:worker:ticks', 0);
    const arrived = event(h.store, 'Arrived during reload');
    t.mock.timers.tick(500); await turn();
    assert.equal(h.store.setting('app:worker:ticks', 0), before);
    assert.equal(h.store.event(arrived.id)?.text, 'Arrived during reload');
    t.mock.timers.tick(500);
    const result = await reloading;
    assert.equal(result.status, 'done');
    assert.equal(h.store.claim(20)?.events.find(item => item.text === 'Finished work')?.payload.origin, 'self');
    t.mock.timers.tick(100); await turn();
    assert.equal(h.store.setting('app:worker:ticks', 0), before + 1);
  } finally { t.mock.timers.tick(10000); await turn(); await h.close(); }
});

test('a drain timeout leaves the old app and config active and resumes its timers', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const h = harness();
  h.cfg.appReloadTimeoutMs = 1000;
  h.saved.appReloadTimeoutMs = 1000;
  try {
    h.writeApp('worker', { id: 'worker', apiVersion: 3, name: 'Worker', version: '1.0.0', defaultEnabled: true }, `
      export default {
        id: 'worker',
        apiVersion: 3,
        setup(ctx) {
          ctx.every(100, () => ctx.storage.set('ticks', (ctx.storage.get('ticks') ?? 0) + 1));
          ctx.tool({
            name: 'start_work',
            description: 'Start work',
            parameters: { type: 'object' },
            execute() {
              ctx.background(() => new Promise(resolve => setTimeout(resolve, 2000)));
              return true;
            },
          });
        },
      };`);
    // Rebuild manager with the 1000ms reload timeout.
    const manager = new AppManager({
      config: h.cfg,
      registry: h.registry,
      host: h.plugins,
      store: h.store,
      readConfig: () => structuredClone(h.saved),
    });
    manager.connect(h.runtime, () => { const c = h.brain.refreshTools(); h.reviewer.refreshTools(); return c; });
    try {
      await manager.start();
      await h.execute('start_work');
      h.saved.apps.worker = false as any;
      const reloading = manager.reload('worker');
      for (let i = 0; i < 10; i++) await turn();
      t.mock.timers.tick(1000);
      const res = await reloading;
      assert.equal(res.status, 'failed');
      assert.match(res.error ?? '', /timed out/i);
      assert.ok(h.tools.current().some(tool => tool.name === 'start_work'));
      t.mock.timers.tick(1000); await turn();
      assert.ok(h.store.setting('app:worker:ticks', 0) > 0);
    } finally { t.mock.timers.tick(10000); await turn(); await manager.stop(); }
  } finally { await h.close(); }
});

test('image generation finishes before disabling its app, without being reported as restart-interrupted', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-reload-drawing-'));
  const painting = deferred<Buffer>();
  const f = fixture();
  f.cfg.appsDirectory = join(dir, 'apps');
  f.cfg.appsDataDirectory = join(dir, 'data');
  f.cfg.appReloadTimeoutMs = 5000;
  f.cfg.apps.drawing = {
    app: 'drawing',
    enabled: true,
    tokenEnv: 'DRAWING_API_KEY',
    tools: { allow: '*', deny: [] },
    settings: { dir: join(dir, 'drawings'), baseUrl: 'https://images.example/v1', model: 'test', timeoutMs: 30000 },
  };
  f.cfg.apps.gallery!.settings.dir = join(dir, 'drawings');
  const saved = structuredClone(f.cfg);
  saved.apps.drawing = false as any;

  const host = new AppHost();
  const registry = new AppRegistry({
    appsDirectory: f.cfg.appsDirectory,
    builtins: [
      {
        manifest: createDrawingApp({ store: f.store }),
        definition: () => createDrawingApp({
          store: f.store,
          painter: { model: 'test', paint: () => painting.promise },
        }),
      },
    ],
  });
  // Only configure drawing in this isolated test.
  f.cfg.apps = { drawing: f.cfg.apps.drawing };
  saved.apps = { drawing: false as any };
  const runtime = new LifeRuntime(f.cfg, f.store, f.brain, f.reviewer);
  const manager = new AppManager({
    config: f.cfg,
    registry,
    host,
    store: f.store,
    readConfig: () => structuredClone(saved),
    credential: () => 'sk-draw',
  });
  const { createTools } = await import('../src/tools.js');
  const tools = createTools(f.cfg, f.store, () => f.brain.thought, undefined, host);
  manager.connect(runtime, () => false);
  try {
    await manager.start();
    f.brain.thought.lifeOnly = false;
    await tools.current().find(tool => tool.name === 'imagen')!.execute('draw', { prompt: 'A flower' });
    const reloading = manager.reload('drawing');
    await turn();
    painting.resolve(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    const res = await reloading;
    assert.equal(res.status, 'done');
    assert.ok(!tools.current().some(tool => tool.name === 'imagen'));
    const drawn = f.store.claim(20)?.events.find(item => item.kind === 'app:drawing:drawing');
    assert.ok(drawn);
    assert.equal(drawn.payload.error, undefined);
    assert.deepEqual(f.store.setting('app:drawing:drawingsUnderWay'), {});
  } finally {
    painting.resolve(Buffer.alloc(0));
    await manager.stop();
    await runtime.stop();
    f.store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('an app action that gave up before sending anything failed, and does not hold back the next attempt', async () => {
  const h = harness();
  try {
    h.writeApp('writer', { id: 'writer', apiVersion: 3, name: 'Writer', version: '1.0.0', defaultEnabled: true }, `
      export default {
        id: 'writer',
        apiVersion: 3,
        setup(ctx) {
          ctx.tool({
            name: 'write_later',
            description: 'Write externally',
            parameters: { type: 'object' },
            execute(args, call) {
              return call.action('post', { text: 'hello' }, async () => {
                const attempts = (ctx.storage.get('attempts') ?? 0) + 1;
                ctx.storage.set('attempts', attempts);
                if (attempts === 1) throw Object.assign(new Error('Daily request budget spent'), { dispatched: false });
                return { posted: true };
              });
            },
          });
        },
      };`);
    await h.manager.start();
    const refused = await h.execute('write_later');
    assert.equal(refused.outcome.status, 'failed');
    assert.match(JSON.stringify(refused.outcome.result), /budget spent/);
    const sent = await h.execute('write_later');
    assert.equal(sent.reused, false);
    assert.equal(sent.outcome.status, 'success');
    assert.equal(h.store.setting('app:writer:attempts'), 2);
  } finally { await h.close(); }
});

test('app actions keep unknown outcomes and do not repeat a dispatch; read-only tools cannot send through query', async () => {
  const h = harness();
  try {
    h.writeApp('writer', { id: 'writer', apiVersion: 3, name: 'Writer', version: '1.0.0', defaultEnabled: true }, `
      export default {
        id: 'writer',
        apiVersion: 3,
        setup(ctx) {
          ctx.tool({
            name: 'write_once',
            description: 'Write externally',
            parameters: { type: 'object' },
            execute(args, call) {
              return call.action('post', { text: 'hello' }, async () => {
                ctx.storage.set('sent', (ctx.storage.get('sent') ?? 0) + 1);
                throw new Error('Connection lost after sending');
              });
            },
          });
          ctx.tool({
            name: 'bad_read',
            description: 'A misdeclared read',
            parameters: { type: 'object' },
            readOnly: true,
            review: true,
            execute(args, call) {
              return call.apps.query('qq_main', 'send_group_msg', { group_id: 100, message: [{ type: 'text', data: { text: 'hello' } }] });
            },
          });
        },
      };`);
    await h.manager.start();
    assert.equal((await h.execute('write_once')).outcome.status, 'unknown');
    assert.equal((await h.execute('write_once')).reused, true);
    assert.equal(h.store.setting('app:writer:sent'), 1);
    assert.ok(!h.reviewTools.current().some(tool => tool.name === 'write_once'));
    await assert.rejects(h.execute('bad_read', {}, true), /not read-only|use apps\.action/i);
  } finally { await h.close(); }
});

test('restart-required apps (snowluma) refuse hot reload and keep the running tools', async () => {
  const h = harness();
  try {
    await h.manager.start();
    h.brain.thought.lifeOnly = false;
    const held = h.tools.current().find(tool => tool.name === 'qq_main__send_group_msg')!;
    h.saved.apps.qq_main!.tools.deny = ['send_group_msg', 'modify_custom_face'];
    const result = await h.manager.reload('qq_main');
    assert.equal(result.status, 'restart_required');
    assert.equal(result.restartRequired, true);
    assert.match(result.reason ?? '', /restart/i);
    assert.ok(h.tools.current().some(tool => tool.name === 'qq_main__send_group_msg'));
    assert.ok((h.tools.current().find(tool => tool.name === 'qq_main__add_custom_face')!.parameters as any).properties.desc);
    await held.execute('still-running', { group_id: 100, message: [{ type: 'text', data: { text: 'hello' } }] });
  } finally { await h.close(); }
});

test('management socket reports actual loaded versions and completes asynchronous handlers without serializing a Promise', async () => {
  const h = harness();
  const path = join(h.dir, 'control.sock');
  const server = await serveControl(path, async request => handleControl(h.store, request, h.runtime, h.manager));
  try {
    h.writeApp('sample', sampleManifest(), sampleCode(), { 'helper.mjs': 'export const value = 1;' });
    await h.manager.start();
    const before = await callControl(path, { args: ['apps', 'list'] }) as ReturnType<AppManager['list']>;
    assert.equal(before.find(app => app.instanceId === 'sample')?.state, 'running');
    h.writeFile('sample', 'helper.mjs', 'export const value = 2;');
    const reloaded = await callControl(path, { args: ['apps', 'reload', 'sample'] }) as { id: string; status: string };
    assert.equal(reloaded.status, 'done');
    const after = await callControl(path, { args: ['apps', 'status'] }) as ReturnType<AppManager['status']>;
    assert.equal(after.lastReload?.id, reloaded.id);
    assert.equal(after.lastReload?.status, 'done');
    assert.notEqual(
      after.apps.find(app => app.instanceId === 'sample')?.sourceHash,
      before.find(app => app.instanceId === 'sample')?.sourceHash,
    );
  } finally { server.closeClients(); await new Promise<void>(resolve => server.close(() => resolve())); await h.close(); }
});

test('the reload CLI waits for completion and exits unsuccessfully when the running version is kept', async () => {
  const h = harness();
  const socket = join(h.dir, 'control.sock');
  const configPath = join(h.dir, 'config.json');
  writeFileSync(join(h.dir, 'persona.md'), h.cfg.persona);
  const { persona: _p, ...rawCfg } = h.cfg;
  writeFileSync(configPath, JSON.stringify({ ...rawCfg, socket, personaFile: 'persona.md' }));
  const server = await serveControl(socket, request => handleControl(h.store, request, h.runtime, h.manager));
  const reload = () => promisify(execFile)(process.execPath, [
    '--import', 'tsx',
    new URL('../src/cli.ts', import.meta.url).pathname,
    'apps', 'reload', 'sample', '--config', configPath,
  ], { timeout: 15_000 });
  try {
    h.writeApp('sample', sampleManifest(), sampleCode(), { 'helper.mjs': 'export const value = 1;' });
    await h.manager.start();
    h.writeFile('sample', 'helper.mjs', 'export const value = 2;');
    const result = JSON.parse((await reload()).stdout);
    assert.equal(result.status, 'done');
    assert.equal((await h.execute('sample_read')).result.value, 2);
    h.writeFile('sample', 'index.mjs', 'export default {');
    await assert.rejects(reload(), (error: any) => {
      assert.equal(error.code, 1);
      assert.equal(JSON.parse(error.stdout).status, 'failed');
      return true;
    });
    assert.equal((await h.execute('sample_read')).result.value, 2);
  } finally { server.closeClients(); await new Promise<void>(resolve => server.close(() => resolve())); await h.close(); }
});

test('an app with invalid initial settings still exposes its manifest and can be repaired without restarting', async () => {
  const h = harness();
  try {
    h.writeApp('sample', sampleManifest({ defaults: {} }), sampleCode(), { 'helper.mjs': 'export const value = 1;' });
    await h.manager.start();
    const status = h.manager.status();
    const failed = status.apps.find(app => app.instanceId === 'sample')!;
    const discovered = status.discovered.find(entry => entry.id === 'sample')!;
    assert.equal(failed.state, 'failed');
    assert.equal((discovered.manifest.configSchema?.properties as any).city.type, 'string');
    h.saved.apps.sample = { app: 'sample', enabled: true, tools: { allow: '*', deny: [] }, settings: { city: 'Beijing' } };
    const repaired = await h.manager.reload('sample');
    assert.equal(repaired.status, 'done');
    assert.equal((await h.execute('sample_read')).result.city, 'Beijing');
  } finally { await h.close(); }
});

test('disabling an app does not require importing its broken edited code, and disabled code is skipped at startup', async () => {
  const h = harness(undefined, undefined, { broken: false });
  try {
    h.writeApp('broken', { id: 'broken', apiVersion: 3, name: 'Broken', version: '1.0.0', defaultEnabled: true }, 'throw new Error("must not run");');
    h.writeApp('sample', sampleManifest(), sampleCode(), { 'helper.mjs': 'export const value = 1;' });
    await h.manager.start();
    assert.equal(h.manager.status().apps.find(app => app.instanceId === 'broken')?.state, 'disabled');
    h.writeFile('sample', 'index.mjs', 'export default {');
    h.saved.apps.sample = false as any;
    assert.equal((await h.manager.reload('sample')).status, 'done');
    assert.ok(!h.tools.current().some(tool => tool.name === 'sample_read'));
    h.saved.apps.sample = true as any;
    assert.equal((await h.manager.reload('sample')).status, 'failed');
    assert.ok(!h.tools.current().some(tool => tool.name === 'sample_read'));
  } finally { await h.close(); }
});

test('reloading an app refreshes its credential snapshot without changing core configuration or context', async () => {
  let key = '';
  const h = harness(() => { const snapshot = key; return () => snapshot; });
  try {
    h.writeApp('key-check', { id: 'key-check', apiVersion: 3, name: 'Key check', version: '1.0.0', defaultEnabled: true }, `
      export default {
        id: 'key-check',
        apiVersion: 3,
        setup(ctx) {
          ctx.tool({
            name: 'key_check',
            description: 'Check a credential',
            parameters: { type: 'object' },
            readOnly: true,
            execute() { return { changed: ctx.credential('APP_KEY') === 'rotated-test-key' }; },
          });
        },
      };`);
    await h.manager.start();
    assert.equal((await h.execute('key_check')).changed, false);
    key = 'rotated-test-key';
    const res = await h.manager.reload('key-check');
    assert.equal(res.status, 'done');
    assert.equal(res.contextReset, false);
    assert.equal((await h.execute('key_check')).changed, true);
  } finally { await h.close(); }
});

test('gallery reload retains organized works and vectors, revokes old tools, and survives drawing being disabled', async () => {
  const h = harness();
  try {
    await h.manager.start();
    assert.equal((await h.manager.reload('gallery')).status, 'done');
    const library = new DrawingLibrary(h.store.db, h.drawingDir);
    const key = `drawing:${crypto.randomUUID()}`;
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');
    await library.save(key, png, 'png', { prompt: '雨夜', model: 'test', createdAt: Date.now(), sources: [] });
    library.update(key, { title: '雨夜街景', tags: ['夜景'] });
    library.saveVector(library.get(key)!, 'test-vectors', new Float32Array([1, 0]));
    const old = h.tools.current().find(tool => tool.name === 'search_drawings')!;
    const res = await h.manager.reload('gallery');
    assert.equal(res.status, 'done');
    assert.equal(res.contextReset, false);
    assert.equal((await h.execute('search_drawings', { query: '雨夜' })).items[0].id, key);
    assert.equal(library.similar('test-vectors', new Float32Array([1, 0]), 0.7).size, 1);
    await assert.rejects(old.execute('stale', {}), /old version|reloaded/);

    h.saved.apps.gallery = false as any;
    assert.equal((await h.manager.reload('gallery')).status, 'done');
    assert.ok(!h.tools.current().some(tool => tool.name === 'view_drawing'));
    assert.deepEqual(library.image(key)?.data, png);

    h.saved.apps.gallery = { app: 'gallery', enabled: true, tools: { allow: '*', deny: [] }, settings: { dir: h.drawingDir } };
    assert.equal((await h.manager.reload('gallery')).status, 'done');
    assert.equal((await h.execute('search_drawings', {})).items[0].id, key);
    assert.equal(h.cfg.apps.drawing!.enabled, false);
  } finally { await h.close(); }
});

test('SDK image attachments require a current recorded source and reject late use after the call ends', async () => {
  const h = harness();
  try {
    h.cfg.limits.maxImages = 0;
    h.writeApp('images', { id: 'images', apiVersion: 3, name: 'Images', version: '1.0.0', defaultEnabled: true }, `
      let previous, held;
      export default {
        id: 'images',
        apiVersion: 3,
        setup(ctx) {
          ctx.tool({
            name: 'sample_images',
            description: 'Read images',
            readOnly: true,
            parameters: { type: 'object', properties: { mode: { type: 'string' } } },
            async execute({ mode }, call) {
              const url = 'https://example.com/image.png';
              if (mode === 'old') return call.attachImages(previous, [url]);
              if (mode === 'late') return held(previous, [url]);
              const recorded = call.record('reading', { nested: { images: [url] } });
              previous = recorded.sourceId; held = call.attachImages;
              return call.attachImages(recorded.sourceId, [mode === 'absent' ? 'https://example.com/missing.png' : url]);
            },
          });
        },
      };`);
    await h.manager.start();
    await assert.rejects(h.execute('sample_images', { mode: 'absent' }), /does not appear/);
    assert.deepEqual(await h.execute('sample_images'), { attached: [], failed: [], omitted: ['https://example.com/image.png'] });
    await assert.rejects(h.execute('sample_images', { mode: 'old' }), /recorded by this invocation/);
    await assert.rejects(h.execute('sample_images', { mode: 'late' }), /call has ended/);
  } finally { await h.close(); }
});

test('app.json manifest is authoritative for static discovery and merged cleanly with exported module metadata', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-sidecar-'));
  const roomDir = join(dir, 'apps/room');
  mkdirSync(roomDir, { recursive: true });
  try {
    writeFileSync(join(roomDir, 'index.mjs'), `export default {
      id: 'room',
      apiVersion: 3,
      name: 'Inline name',
      contextVersion: '7',
      defaults: { city: 'Shanghai' },
      configSchema: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'], additionalProperties: false },
      setup() {},
    };`);
    writeFileSync(join(roomDir, 'app.json'), JSON.stringify({
      id: 'room',
      apiVersion: 3,
      name: 'Sidecar name',
      version: '1.0.0',
      defaultEnabled: true,
      defaults: { city: 'Shanghai' },
      configSchema: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'], additionalProperties: false },
    }));
    const loaded = await loadExternalAppModule('room', roomDir, AbortSignal.timeout(5000));
    try {
      assert.equal(loaded.manifest.name, 'Sidecar name');
      assert.deepEqual(loaded.manifest.defaults, { city: 'Shanghai' });
      assert.equal(loaded.definition.contextVersion, '7');
      assert.ok(loaded.manifest.configSchema);
    } finally { loaded.cleanup(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('SDK v3 exposes app inspection, dynamic availability, chat targets, and atomic perform actions', async () => {
  const calls: { action: string; args: Record<string, unknown> }[] = [];
  let failSend = false;
  const h = harness(undefined, {
    execute: async (action, args) => {
      calls.push({ action, args });
      if (action === 'get_login_info') return { user_id: 10001, nickname: 'Qiuyue' };
      if (action === 'send_group_msg' && failSend) throw new Error('receipt lost');
      return { message_id: -88 };
    },
  });
  try {
    h.writeApp('bad-stale', { id: 'bad-stale', apiVersion: 3, name: 'Bad Stale', version: '1.0.0', defaultEnabled: true }, `export default { id: 'bad-stale', apiVersion: 3, setup(ctx) {
      ctx.tool({ name: 'bad_stale_tool', description: 'Invalid', parameters: { type: 'object' }, stale: true, execute: () => ({}) });
    } };`);
    h.writeApp('bad-ro', { id: 'bad-ro', apiVersion: 3, name: 'Bad RO', version: '1.0.0', defaultEnabled: true }, `export default { id: 'bad-ro', apiVersion: 3, setup(ctx) {
      ctx.tool({ name: 'bad_ro_tool', description: 'Invalid', parameters: { type: 'object' }, readOnly: true, endsThought: true, execute: () => ({}) });
    } };`);
    h.writeApp('sharer', { id: 'sharer', apiVersion: 3, name: 'Sharer', version: '1.0.0', defaultEnabled: true }, `export default { id: 'sharer', apiVersion: 3, setup(ctx) {
      ctx.tool({
        name: 'share_note',
        description: 'Share a note through QQ',
        parameters: { type: 'object', properties: { group_id: { type: 'integer' }, id: { type: 'string' }, mode: { type: 'string' } }, required: ['group_id', 'id'], additionalProperties: false },
        available: apps => apps.list().some(item => item.platform === 'qq' && apps.allowed(item.instanceId, 'send_group_msg')),
        chatTarget: (args, apps) => {
          const qq = apps.list().find(item => item.platform === 'qq');
          return qq && args?.group_id ? { instance: qq.instanceId, type: 'group', id: String(args.group_id) } : undefined;
        },
        stale: true,
        endsThought: true,
        async execute(args, call) {
          const qq = call.apps.list().find(item => item.platform === 'qq');
          if (!qq) throw new Error('no qq');
          return call.apps.perform('share_note', { instance: qq.instanceId, group_id: args.group_id, id: args.id }, async dispatch => {
            const info = await call.apps.query(qq.instanceId, 'get_login_info', {});
            if (args.mode === 'prep_fail') throw new Error('card preparation failed');
            const receipt = await dispatch(qq.instanceId, 'send_group_msg', { group_id: args.group_id, message: [{ type: 'text', data: { text: args.id } }] });
            if (args.mode === 'double') await dispatch(qq.instanceId, 'send_group_msg', { group_id: args.group_id, message: [{ type: 'text', data: { text: 'second' } }] });
            return { message_id: receipt.message_id, who: info.user_id };
          });
        },
      });
    } };`);
    await h.manager.start();
    assert.match(h.manager.status().apps.find(app => app.instanceId === 'bad-stale')?.error ?? '', /stale.*chatTarget/i);
    assert.match(h.manager.status().apps.find(app => app.instanceId === 'bad-ro')?.error ?? '', /Read-only.*chat action hooks|cannot end/i);
    assert.ok(h.tools.current().some(tool => tool.name === 'share_note'));
    assert.equal(h.plugins.chatTarget('share_note', { group_id: 100, id: 'n1' }), 'qq:10001:group:100');
    assert.equal(h.plugins.chatTarget('share_note', { group_id: 100, id: 'n1' }, true), 'qq:10001:group:100');
    assert.equal(h.plugins.endsThought('share_note', {}), true);

    const prepFail = await h.execute('share_note', { group_id: 100, id: 'n1', mode: 'prep_fail' });
    assert.equal(prepFail.outcome.status, 'failed');
    assert.equal(calls.filter(item => item.action === 'send_group_msg').length, 0);

    const ok = await h.execute('share_note', { group_id: 100, id: 'n1' });
    assert.equal(ok.outcome.status, 'success');
    assert.equal(ok.reused, false);
    const saved = h.store.actions().find(action => action.id === ok.outcome.id)!;
    assert.equal(saved.kind, 'app:sharer:share_note');
    assert.equal(saved.conversation, 'qq:10001:group:100');
    assert.equal(h.store.sentMessage(-88, { platform: 'qq', accountId: '10001' }), true);

    failSend = true;
    const lost = await h.execute('share_note', { group_id: 100, id: 'n2' });
    assert.equal(lost.outcome.status, 'unknown');
    assert.equal(lost.reused, false);
    const beforeRetry = calls.length;
    const retry = await h.execute('share_note', { group_id: 100, id: 'n2' });
    assert.equal(retry.outcome.status, 'unknown');
    assert.equal(retry.reused, true);
    assert.equal(calls.length, beforeRetry);

    failSend = false;
    const doubled = await h.execute('share_note', { group_id: 100, id: 'n3', mode: 'double' });
    assert.equal(doubled.outcome.status, 'unknown');
    assert.match(JSON.stringify(doubled.outcome.result), /at most one/i);
  } finally { await h.close(); }
});
