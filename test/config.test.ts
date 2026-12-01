import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { conversationPolicyMode, isIgnoredActor, loadConfig } from '../src/config.js';

test('plugin overrides are optional and validate names and independent boolean switches', () => {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-plugin-config-'));
  try {
    const base = JSON.parse(readFileSync(new URL('../config.example.json', import.meta.url), 'utf8'));
    writeFileSync(join(dir, base.personaFile), 'Qiuyue');
    const path = join(dir, 'config.json');
    const load = (plugins?: unknown) => { writeFileSync(path, JSON.stringify({ ...base, plugins })); return loadConfig(path); };
    assert.deepEqual(load().plugins, {});
    assert.throws(() => load({ 'snowluma-tools': false }), /identities migrate/);
    assert.deepEqual(load({ 'web-search': false, 'web-reader': true, 'qq-main-qzone-share': false, drawing: false, 'qq-main-qq-stickers': false, 'qq-main-qq-faces': false, 'qq-main-snowluma-tools': false }).plugins, { 'web-search': false, 'web-reader': true, 'qq-main-qzone-share': false, drawing: false, 'qq-main-qq-stickers': false, 'qq-main-qq-faces': false, 'qq-main-snowluma-tools': false });
    for (const plugins of [null, [], 'drawing', false]) assert.throws(() => load(plugins), /plugins must be an object/);
    assert.equal(load({ 'my-weather': true }).plugins['my-weather'], true, 'user plugin IDs need no source registration');
    assert.throws(() => load({ '../weather': true }), /Invalid plugin ID/);
    assert.throws(() => load({ drawing: 'yes' }), /must be boolean/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('context budgets use tokens with validated reserves and bounded compaction settings', () => {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-context-config-'));
  try {
    const base = JSON.parse(readFileSync(new URL('../config.example.json', import.meta.url), 'utf8'));
    writeFileSync(join(dir, base.personaFile), 'Qiuyue');
    const path = join(dir, 'config.json');
    const load = (raw: typeof base) => { writeFileSync(path, JSON.stringify(raw)); return loadConfig(path); };
    const defaults = load(base);
    assert.equal(defaults.limits.contextTokens, 262144);
    assert.equal(defaults.limits.outputReserveTokens, 32768);
    delete base.limits.outputReserveTokens;
    assert.equal(load(base).limits.outputReserveTokens, 32768);
    assert.equal(defaults.compaction.keepRecentTokens, 12000);
    assert.equal(defaults.compaction.summaryMaxTokens, 2048);
    assert.throws(() => load({ ...base, limits: { ...base.limits, contextTokens: 5000 } }), /output reserve and safety margin/);
    for (const value of [0, -1, 1.5]) {
      assert.throws(() => load({ ...base, compaction: { ...base.compaction, keepRecentTokens: value } }), /keepRecentTokens/);
    }
    assert.throws(() => load({ ...base, compaction: { ...base.compaction, summaryMaxTokens: 40000 } }), /summaryMaxTokens/);
    assert.throws(() => load({ ...base, compaction: { ...base.compaction, retries: 4 } }), /retries/);
    assert.equal(load({ ...base, compaction: { ...base.compaction, retries: 0 } }).compaction.retries, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('persona files resolve relative to the configuration and preserve multiline UTF-8 content', () => {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-persona-'));
  try {
    const raw = JSON.parse(readFileSync(new URL('../config.example.json', import.meta.url), 'utf8'));
    const path = join(dir, 'config.json');
    mkdirSync(join(dir, 'prompts'));
    const personaPath = join(dir, 'prompts', 'persona.md');
    const persona = '# Identity\n\n秋月\n\n## Style\nNatural and concise.\n';
    writeFileSync(personaPath, persona);
    for (const file of ['prompts/persona.md', personaPath]) {
      raw.personaFile = file;
      writeFileSync(path, JSON.stringify(raw));
      assert.equal(loadConfig(path).persona, persona);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('persona configuration rejects invalid paths and missing or blank content', () => {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-persona-invalid-'));
  try {
    const raw = JSON.parse(readFileSync(new URL('../config.example.json', import.meta.url), 'utf8'));
    const path = join(dir, 'config.json');
    const load = () => { writeFileSync(path, JSON.stringify(raw)); return loadConfig(path); };
    for (const value of ['', '  ', null, false, 42]) {
      raw.personaFile = value;
      assert.throws(load, /personaFile.*non-empty file path/);
    }
    raw.personaFile = 'missing.md';
    assert.throws(load, /ENOENT/);
    raw.personaFile = 'persona.md';
    writeFileSync(join(dir, raw.personaFile), ' \n\t');
    assert.throws(load, /persona content.*must not be empty/);
    writeFileSync(join(dir, raw.personaFile), 'Qiuyue');
    delete raw.personaFile;
    assert.throws(load, /personaFile.*non-empty file path/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('custom model configuration requires explicit protocol, endpoint and capability metadata', () => {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-model-config-'));
  try {
    const raw = JSON.parse(readFileSync(new URL('../config.example.json', import.meta.url), 'utf8'));
    writeFileSync(join(dir, raw.personaFile), 'Qiuyue');
    const path = join(dir, 'config.json');
    const model = {
      provider: 'my-gateway', id: 'private-model', api: 'openai-completions', apiKeyEnv: 'MODEL_API_KEY',
      baseUrl: 'https://gateway.example/v1', input: ['text', 'image'], contextWindow: 131072, maxTokens: 32768,
    };
    const load = (override: Record<string, unknown>) => {
      writeFileSync(path, JSON.stringify({ ...raw, model: { ...model, ...override } }));
      return loadConfig(path);
    };
    assert.equal(load({}).model.provider, 'my-gateway');
    for (const baseUrl of [undefined, null, '', ['https://gateway.example'], 'ftp://gateway.example', 'https://user:secret@gateway.example', 'https://gateway.example?key=secret']) assert.throws(() => load({ baseUrl }), /baseUrl/);
    for (const api of ['unknown', 'toString', {}, null]) assert.throws(() => load({ api }), /model.api/);
    assert.throws(() => load({ api: undefined }), /model.api/);
    for (const input of [undefined, [], ['audio'], ['image'], 'text']) assert.throws(() => load({ input }), /model.input/);
    for (const field of ['contextWindow', 'maxTokens']) for (const value of [undefined, 0, -1, 1.5, '1000']) assert.throws(() => load({ [field]: value }), new RegExp(`model.${field}`));
    assert.throws(() => load({ maxTokens: 200000 }), /maxTokens.*contextWindow/);
    assert.throws(() => load({ reasoning: 'true' }), /reasoning/);
    for (const thinkingLevel of ['deep', 'none', true]) assert.throws(() => load({ thinkingLevel }), /model.thinkingLevel/);
    for (const compat of [null, [], { maxTokensField: 'tokens' }, { supportsStore: 'false' }, { typo: true }]) assert.throws(() => load({ compat }), /compat/);
    assert.deepEqual(load({ compat: { maxTokensField: 'max_tokens' } }).model.compat, { maxTokensField: 'max_tokens' });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('embedding is off by default and, when on, needs an endpoint, a model, and a threshold for that model', () => {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-embedding-config-'));
  try {
    const base = JSON.parse(readFileSync(new URL('../config.example.json', import.meta.url), 'utf8'));
    writeFileSync(join(dir, base.personaFile), 'Qiuyue');
    const path = join(dir, 'config.json');
    const load = (embedding: Record<string, unknown>) => { writeFileSync(path, JSON.stringify({ ...base, embedding })); return loadConfig(path); };
    const on = { enabled: true, baseUrl: 'https://llm.example/v1', model: 'embedder' };
    delete base.embedding;
    assert.deepEqual(load({}).embedding, { enabled: false, baseUrl: '', model: '', apiKeyEnv: 'MODEL_API_KEY', threshold: 0.65, searchThreshold: 0.55, limit: 3, stickerThreshold: 0.65, stickerLimit: 3, timeoutMs: 15_000, selfNames: [] });
    assert.equal(load({ ...on, selfNames: ['秋月'] }).embedding.selfNames[0], '秋月');
    for (const baseUrl of ['', 'ftp://llm.example', 'https://user:pass@llm.example/v1', 'https://llm.example/v1?key=1']) assert.throws(() => load({ ...on, baseUrl }), /embedding.baseUrl/);
    assert.throws(() => load({ ...on, model: ' ' }), /embedding.model/);
    for (const threshold of [0, 1, '0.6']) assert.throws(() => load({ ...on, threshold }), /embedding.threshold/);
    for (const searchThreshold of [0, 1.2, null]) assert.throws(() => load({ ...on, searchThreshold }), /embedding.searchThreshold/);
    for (const limit of [0, 21, 1.5]) assert.throws(() => load({ ...on, limit }), /embedding.limit/);
    for (const stickerThreshold of [0, 1, '0.65']) assert.throws(() => load({ ...on, stickerThreshold }), /embedding.stickerThreshold/);
    for (const stickerLimit of [0, 21, 2.5]) assert.throws(() => load({ ...on, stickerLimit }), /embedding.stickerLimit/);
    assert.throws(() => load({ ...on, selfNames: [''] }), /selfNames/);
    assert.throws(() => load({ ...on, apiKeyEnv: 'not-a-name' }), /environment variable/);
    assert.throws(() => load({ ...on, enabled: 'yes' }), /boolean/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('free time defaults on within life, merges partial settings, and rejects a quiet range that runs backwards', () => {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-free-time-config-'));
  try {
    const base = JSON.parse(readFileSync(new URL('../config.example.json', import.meta.url), 'utf8'));
    writeFileSync(join(dir, base.personaFile), 'Qiuyue');
    const path = join(dir, 'config.json');
    const load = (raw: typeof base) => { writeFileSync(path, JSON.stringify(raw)); return loadConfig(path); };
    const { freeTime: _example, ...life } = base.life;
    assert.deepEqual(load({ ...base, life }).life.freeTime, { enabled: true, quietMinMs: 600_000, quietMaxMs: 1_200_000, gapMs: 3_600_000, perDay: 8 });
    assert.equal(load({ ...base, life: { ...life, freeTime: { perDay: 3 } } }).life.freeTime.gapMs, 3_600_000);
    assert.throws(() => load({ ...base, life: { ...life, freeTime: { quietMinMs: 1_300_000 } } }), /quietMinMs cannot exceed quietMaxMs/);
    assert.throws(() => load({ ...base, life: { ...life, freeTime: { gapMs: 0 } } }), /gapMs must be a positive integer/);
    assert.throws(() => load({ ...base, life: { ...life, freeTime: { enabled: 'yes' } } }), /Switches must be boolean/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('timeZone, tiered group debounce, reflectionMaxHours, and conversation policies validate cleanly with backwards-compatible defaults', () => {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-new-config-'));
  try {
    const base = JSON.parse(readFileSync(new URL('../config.example.json', import.meta.url), 'utf8'));
    writeFileSync(join(dir, base.personaFile), 'Qiuyue');
    const path = join(dir, 'config.json');
    const load = (override: Record<string, unknown>) => { writeFileSync(path, JSON.stringify({ ...base, ...override })); return loadConfig(path); };

    // Defaults preserve existing behavior when omitted.
    const defaults = load({});
    assert.equal(defaults.timeZone, 'Asia/Shanghai');
    assert.equal(defaults.limits.groupDebounceMs, undefined);
    assert.equal(defaults.limits.groupMaxDelayMs, undefined);
    assert.equal(defaults.memory.reflectionMaxHours, 24);
    assert.deepEqual(defaults.policies, { conversations: {}, ignoredActors: [] });

    // Valid overrides.
    const custom = load({
      timeZone: 'America/New_York',
      limits: { ...base.limits, groupDebounceMs: 8000, groupMaxDelayMs: 20000 },
      memory: { ...base.memory, reflectionMaxHours: 12 },
      policies: {
        conversations: {
          '*': 'normal',
          group: 'addressed-only',
          'qq:900:group:*': { mode: 'observe-only' },
          'qq:900:group:100': 'normal',
        },
        ignoredActors: ['qq:user:2854196310', 'qq:user:2854196310', 'telegram:user:77'],
      },
    });
    assert.equal(custom.timeZone, 'America/New_York');
    assert.equal(custom.limits.groupDebounceMs, 8000);
    assert.equal(custom.limits.groupMaxDelayMs, 20000);
    assert.equal(custom.memory.reflectionMaxHours, 12);
    assert.deepEqual(custom.policies.ignoredActors, ['qq:user:2854196310', 'telegram:user:77']);
    assert.equal(isIgnoredActor(custom.policies, 'qq:user:2854196310'), true);
    assert.equal(isIgnoredActor(custom.policies, 'qq:user:7'), false);
    // Specificity: exact ref > 4-part wildcard > type > *.
    assert.equal(conversationPolicyMode(custom.policies, 'qq:900:group:100'), 'normal');
    assert.equal(conversationPolicyMode(custom.policies, 'qq:900:group:200'), 'observe-only');
    assert.equal(conversationPolicyMode(custom.policies, 'telegram:1:group:-100'), 'addressed-only');
    assert.equal(conversationPolicyMode(custom.policies, 'qq:900:private:7'), 'normal');

    // Validation errors.
    for (const tz of ['', ' Mars/Olympus', 'Mars/Olympus', 123]) assert.throws(() => load({ timeZone: tz }), /Invalid timeZone/);
    assert.throws(() => load({ limits: { ...base.limits, groupDebounceMs: -1 } }), /groupDebounceMs/);
    assert.throws(() => load({ limits: { ...base.limits, groupMaxDelayMs: 0 } }), /groupMaxDelayMs/);
    assert.equal(load({ memory: { ...base.memory, reflectionMaxHours: 0 } }).memory.reflectionMaxHours, 0);
    assert.throws(() => load({ memory: { ...base.memory, reflectionMaxHours: -2 } }), /reflectionMaxHours/);
    assert.throws(() => load({ policies: [] }), /policies must be an object/);
    assert.throws(() => load({ policies: { extra: true } }), /Unknown policies\.extra/);
    assert.throws(() => load({ policies: { conversations: { 'bad:pattern': 'observe-only' } } }), /Invalid policies\.conversations key/);
    assert.throws(() => load({ policies: { conversations: { group: 'silent' } } }), /mode must be normal, addressed-only, or observe-only/);
    assert.throws(() => load({ policies: { conversations: { group: { mode: 'normal', extra: 1 } } } }), /Unknown field/);
    assert.throws(() => load({ policies: { ignoredActors: ['12345'] } }), /Invalid policies\.ignoredActors/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
