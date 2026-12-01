import { readFileSync } from 'node:fs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fauxAssistantMessage as answer } from '@earendil-works/pi-ai';
import { builtinSystemPrompt, checkSystemPrompt, systemInstructions } from '../src/prompts.js';
import { AppHost } from '../src/app-host.js';
import { defineApp } from '../src/app-sdk.js';
import { Store } from '../src/store.js';
import { config, createPlugins, event, fixture, makeTestAppInstance } from './helpers.js';

test('activity instructions are literal additions to built-in and custom templates', () => {
  const cfg = config();
  cfg.persona = 'A person called $& {{persona}}.';
  cfg.systemPrompt = '{{persona}}\n<!-- current-context -->\nRules.<!-- allow-fiction --> Fiction.<!-- /allow-fiction -->';
  cfg.life.allowFiction = false;
  const instructions = 'Keep $& {{persona}} and <!-- allow-fiction -->literal<!-- /allow-fiction -->.';
  const activities = [{ plugin: 'reading', activity: 'Read a book', tools: ['read_book'], instructions }];
  const text = systemInstructions(cfg, activities);
  assert.ok(text.startsWith('A person called $& {{persona}}.\nRules.'));
  assert.ok(!text.includes('Rules. Fiction.'));
  assert.ok(text.includes(instructions));
  assert.ok(text.includes('Read a book (reading)') && text.includes('Available tools: read_book'));
  assert.equal(systemInstructions(cfg), 'A person called $& {{persona}}.\nRules.');
});

test('ordinary thoughts receive activity guidance, life wakes add state without repeating it, and unavailable activities disappear', async () => {
  let available = true;
  const instructions = 'Reading-room instructions: follow whatever book catches your interest.';
  const readingRoom = defineApp({
    id: 'reading-room',
    apiVersion: 3,
    setup(ctx) {
      ctx.tool({
        name: 'read_book',
        description: 'Read a book',
        readOnly: true,
        parameters: { type: 'object', properties: {} },
        available: () => available,
        execute: () => ({}),
      });
      ctx.activity({ activity: 'Read a book', tools: ['read_book', 'missing_tool'], instructions });
    },
  });
  const f = fixture(undefined, undefined, undefined, () => [readingRoom]);
  try {
    assert.deepEqual(f.brain.activityPrompts().find(item => item.plugin === 'reading-room')?.tools, ['read_book']);
    f.faux.setResponses([context => {
      assert.ok(f.brain.agent.state.systemPrompt.includes(instructions));
      assert.equal(JSON.stringify(context.messages).split(instructions).length - 1, 1);
      return answer('Quiet');
    }]);
    event(f.store); await f.brain.run(f.store.claim(10)!);
    f.store.setSetting('lifeEnabled', true); f.store.schedule('Free time', 'life', Date.now()); f.store.enqueueDue();
    f.faux.setResponses([context => {
      const observation = JSON.stringify(context.messages.findLast(message => JSON.stringify(message).includes('New environment observations')));
      assert.ok(observation.includes('Read a book') && observation.includes('lastDone'));
      assert.ok(!observation.includes(instructions));
      assert.ok(!observation.includes('never comes to you by itself'));
      return answer('Rest');
    }]);
    await f.brain.run(f.store.claim(10)!);
    available = false;
    assert.equal(f.brain.refreshTools(), true);
    assert.ok(!f.brain.agent.state.systemPrompt.includes(instructions));
    assert.ok(!f.plugins.activities([], new Set(f.tools.current().map(tool => tool.name))).some(item => item.activity === 'Read a book'));
    available = true; f.brain.refreshTools();
    await f.plugins.get('reading-room')!.stop();
    f.brain.refreshTools();
    assert.ok(!f.brain.agent.state.systemPrompt.includes(instructions));
  } finally { f.store.close(); }
});

test('activity guidance names the correct adapter account and filters its unavailable tools', () => {
  const store = new Store(':memory:');
  try {
    const readingApp = defineApp({
      id: 'reading',
      apiVersion: 3,
      traits: { multiInstance: true, account: { platform: 'books', required: true } },
      setup(ctx) {
        ctx.tool({ name: 'read_book', description: 'Read', readOnly: true, parameters: { type: 'object', properties: {} }, execute: () => ({}) });
        ctx.tool({ name: 'save_book', description: 'Save', parameters: { type: 'object', properties: {} }, execute: () => ({}) });
        ctx.activity({ activity: 'Read a book', tools: ['read_book', 'save_book'], instructions: `Use ${ctx.instanceId}__read_book when curious.` });
      },
    });
    const host = new AppHost();
    host.install([
      makeTestAppInstance(readingApp, { instanceId: 'first', account: { platform: 'books', accountId: '1' }, store, host }),
      makeTestAppInstance(readingApp, { instanceId: 'second', account: { platform: 'books', accountId: '2' }, store, host }),
    ]);
    const prompts = host.activityPrompts(new Set(['second__read_book']));
    assert.deepEqual(prompts, [{ plugin: 'second', activity: 'Read a book', tools: ['second__read_book'], instructions: 'Use second__read_book when curious.' }]);
  } finally { store.close(); }
});

test('built-in system prompt and example persona preserve prompt markers and render cleanly', () => {
  checkSystemPrompt(builtinSystemPrompt);
  const examplePersona = readFileSync(new URL('../persona.example.md', import.meta.url), 'utf8');
  const baseCfg = { ...config(), persona: examplePersona, systemPrompt: undefined };
  const withoutFiction = systemInstructions({ ...baseCfg, life: { ...baseCfg.life, allowFiction: false } });
  const withFiction = systemInstructions({ ...baseCfg, life: { ...baseCfg.life, allowFiction: true } });

  for (const rendered of [withoutFiction, withFiction]) {
    assert.ok(rendered.includes(examplePersona));
    assert.ok(!rendered.includes('{{persona}}'));
    assert.ok(!rendered.includes('<!-- current-context -->'));
    assert.ok(!rendered.includes('<!-- allow-fiction -->'));
    assert.ok(!rendered.includes('<!-- /allow-fiction -->'));
  }
  assert.ok(!withoutFiction.includes('Save fictional daily life with remember as fiction'));
  assert.ok(withFiction.includes('Save fictional daily life with remember as fiction'));
  // Platform-specific guidance must come from enabled adapters rather than being hardcoded in system.md.
  assert.ok(!builtinSystemPrompt.includes('SnowLuma'));
  assert.ok(!builtinSystemPrompt.includes('Telegram upload objects'));
});

test('adapter platform notes are injected dynamically, deduplicated, and kept literal', async () => {
  const store = new Store(':memory:');
  try {
    const qqOnly = config();
    const qqHost = createPlugins(qqOnly, store, { execute: async () => ({}) }, undefined, () => undefined);
    assert.ok(qqHost.platformNotes().some(note => note.includes('SnowLuma')));
    assert.ok(!qqHost.platformNotes().some(note => note.includes('Telegram')));

    const tgOnly = config();
    tgOnly.apps.qq_main!.enabled = false;
    tgOnly.apps.telegram_main!.enabled = true;
    tgOnly.apps.telegram_main!.accountId = '42';
    const tgHost = createPlugins(tgOnly, store, undefined, undefined, () => '42:test');
    assert.ok(tgHost.platformNotes().some(note => note.includes('Telegram')));
    assert.ok(!tgHost.platformNotes().some(note => note.includes('SnowLuma')));

    // Deduplication and literal rendering (no {{persona}} expansion inside platform notes).
    const host = new AppHost();
    const noteApp = (id: string, notes: string[]) => defineApp({
      id,
      apiVersion: 3,
      setup(ctx) { for (const note of notes) ctx.promptNote(note); },
    });
    const instA = makeTestAppInstance(noteApp('a', ['Note for {{persona}}.', 'Shared note.']), { store, host });
    const instB = makeTestAppInstance(noteApp('b', ['Shared note.']), { store, host });
    const instC = makeTestAppInstance(noteApp('c', ['Disabled note.']), { store, host });
    await instC.stop();
    host.install([instA, instB, instC]);
    assert.deepEqual(host.platformNotes(), ['Note for {{persona}}.', 'Shared note.']);
    const rendered = systemInstructions(qqOnly, [], [], host.platformNotes());
    assert.ok(rendered.includes('## Platform Notes'));
    assert.ok(rendered.includes('- Note for {{persona}}.'));
    assert.ok(!rendered.includes('Disabled note.'));
  } finally {
    store.close();
  }
});
