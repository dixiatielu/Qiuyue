import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  LEGACY_CONFIG_KEYS,
  conversationPolicyMode,
  isIgnoredActor,
  loadConfig,
  resolveDefaultGalleryDirectory,
  resolveDrawingsDirectory,
} from '../src/config.js';
import { AppHost } from '../src/app-host.js';
import { AppManager } from '../src/app-manager.js';
import { AppRegistry } from '../src/app-registry.js';
import { createBuiltinAppRegistrations } from '../src/apps/index.js';
import { DrawingLibrary } from '../src/apps/gallery/store.js';
import { Store } from '../src/store.js';

const cliUrl = new URL('../src/cli.ts', import.meta.url).pathname;

function runCli(args: string[], env: Record<string, string | undefined> = {}) {
  return spawnSync(process.execPath, ['--import', import.meta.resolve('tsx'), cliUrl, ...args], {
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
}

test('loadConfig strictly rejects all 6 legacy top-level keys with apps migrate guidance', () => {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-legacy-reject-'));
  try {
    const base = JSON.parse(readFileSync(new URL('../config.example.json', import.meta.url), 'utf8'));
    writeFileSync(join(dir, base.personaFile), 'Qiuyue');
    const path = join(dir, 'config.json');
    const legacyFixtures: Record<string, unknown> = {
      adapters: [],
      plugins: { gallery: true },
      extensions: { directory: 'plugins' },
      web: { enabled: true },
      drawing: { enabled: false },
      snowluma: { url: 'ws://127.0.0.1:3001', selfId: 123456789 },
    };
    assert.deepEqual([...LEGACY_CONFIG_KEYS].sort(), Object.keys(legacyFixtures).sort());
    for (const [key, value] of Object.entries(legacyFixtures)) {
      writeFileSync(path, JSON.stringify({ ...base, [key]: value }));
      assert.throws(
        () => loadConfig(path),
        error => error instanceof Error && error.message.includes(key) && error.message.includes('apps migrate --config'),
        `expected legacy key "${key}" to be rejected with apps migrate guidance`,
      );
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('config.example.json loads cleanly and validates unified apps, multi-instance IDs, accountIdPattern, uniqueness, configSchema, and static catalogs without running external code (ADR-0020)', () => {
  const examplePath = new URL('../config.example.json', import.meta.url).pathname;
  const example = loadConfig(examplePath);
  assert.equal(example.apps.qq_main?.app, 'snowluma');
  assert.equal(example.apps.qq_main?.enabled, true);
  assert.equal(example.apps.qq_main?.accountId, '123456789');
  assert.equal(example.apps.discord_main?.app, 'discord');
  assert.equal(example.apps.discord_main?.enabled, false);
  assert.equal(example.apps.discord_main?.accountId, '1234567890123456789');
  assert.equal(example.apps.gallery?.enabled, true);
  assert.equal(example.apps['web-reader']?.enabled, true);
  assert.equal(example.apps['web-search']?.enabled, true);

  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-apps-config-'));
  try {
    const base = JSON.parse(readFileSync(examplePath, 'utf8'));
    writeFileSync(join(dir, base.personaFile), 'Qiuyue');
    const appsDir = join(dir, 'apps');
    const extDir = join(appsDir, 'demo-ext');
    mkdirSync(extDir, { recursive: true });
    // ADR-0020: loadConfig must NEVER execute external index.mjs!
    writeFileSync(join(extDir, 'index.mjs'), 'throw new Error("EXTERNAL_CODE_MUST_NOT_EXECUTE");\n');
    writeFileSync(join(extDir, 'app.json'), JSON.stringify({
      id: 'demo-ext',
      apiVersion: 3,
      name: 'Demo External',
      version: '1.0.0',
      catalogFile: 'catalog.json',
      traits: {
        multiInstance: true,
        account: { platform: 'qq', required: true, accountIdPattern: '^[1-9][0-9]{4,15}$', defaultTokenEnv: 'DEMO_EXT_TOKEN' },
      },
      defaults: { limit: 10 },
      configSchema: {
        type: 'object',
        properties: {
          limit: { type: 'integer', minimum: 1, maximum: 50 },
          apiKeyEnv: { type: 'string', credential: true },
        },
        additionalProperties: false,
      },
    }));
    writeFileSync(join(extDir, 'catalog.json'), JSON.stringify({
      actions: [
        { name: 'ping', readOnly: true, inputSchema: { type: 'object', properties: {} } },
        { name: 'post', readOnly: false, inputSchema: { type: 'object', properties: { body: { type: 'string' } }, required: ['body'] } },
      ],
    }));

    const path = join(dir, 'config.json');
    const load = (override: Record<string, unknown>) => {
      writeFileSync(path, JSON.stringify({ ...base, ...override }));
      return loadConfig(path);
    };

    // Valid external multi-instance app + 64-bit Discord Snowflake (> Number.MAX_SAFE_INTEGER) + SnowLuma companion tools deny
    const ok = load({
      apps: {
        ...base.apps,
        qq_main: { ...base.apps.qq_main, tools: { allow: '*', deny: ['delete_msg', 'share_qzone_post', 'view_face'] } },
        discord_main: {
          app: 'discord',
          enabled: true,
          accountId: '12345678901234567890',
          tokenEnv: 'DISCORD_BOT_TOKEN',
          tools: { allow: '*', deny: ['bulkDeleteMessages'] },
          settings: { intents: 65025, allowGuildIds: [] },
        },
        demo_1: {
          app: 'demo-ext',
          enabled: true,
          accountId: '987654321',
          tokenEnv: 'CUSTOM_DEMO_TOKEN',
          tools: { allow: ['ping', 'post'], deny: ['post'] },
          settings: { limit: 25, apiKeyEnv: 'DEMO_EXTRA_KEY' },
        },
      },
    });
    assert.equal(ok.apps.discord_main?.accountId, '12345678901234567890');
    assert.equal(ok.apps.demo_1?.settings.limit, 25);
    assert.equal(ok.appsDirectory, appsDir);
    assert.equal(ok.appsDataDirectory, join(dir, 'data/apps'));
    assert.equal(ok.appReloadTimeoutMs, 120000);

    // Invalid apps top-level shape / unknown app ID
    for (const apps of [null, [], 'gallery', false]) assert.throws(() => load({ apps }), /apps must be an object/);
    assert.throws(() => load({ apps: { ghost: { app: 'no-such-app' } } }), /Unknown app "no-such-app"/);
    assert.throws(() => load({ apps: { gallery: 'yes' } }), /boolean.*object/);

    // Singleton vs multiInstance ID checks
    assert.throws(() => load({ apps: { my_gallery: { app: 'gallery', enabled: true } } }), /singleton.*gallery/i);
    assert.throws(() => load({ apps: { 'bad-id': { app: 'snowluma', accountId: '123456789' } } }), /Invalid/);

    // account.required and accountIdPattern (including bad Discord Snowflake & short QQ ID)
    assert.throws(() => load({ apps: { qq_main: { app: 'snowluma', enabled: true } } }), /requires accountId/i);
    assert.throws(() => load({ apps: { qq_main: { app: 'snowluma', enabled: true, accountId: '123' } } }), /accountId/);
    assert.throws(() => load({ apps: { discord_main: { app: 'discord', enabled: true, accountId: '12345' } } }), /accountId/);

    // Global ${platform}:${accountId} uniqueness across enabled instances (even across DIFFERENT apps sharing platform 'qq')
    assert.throws(() => load({
      apps: {
        qq_main: { app: 'snowluma', enabled: true, accountId: '123456789' },
        qq_dup: { app: 'snowluma', enabled: true, accountId: '123456789' },
      },
    }), /Duplicate platform account "qq:123456789"/);
    assert.throws(() => load({
      apps: {
        qq_main: { app: 'snowluma', enabled: true, accountId: '123456789' },
        demo_dup: { app: 'demo-ext', enabled: true, accountId: '123456789' },
      },
    }), /Duplicate platform account "qq:123456789"/);
    // Disabled duplicate is allowed
    assert.doesNotThrow(() => load({
      apps: {
        qq_main: { app: 'snowluma', enabled: true, accountId: '123456789' },
        qq_standby: { app: 'snowluma', enabled: false, accountId: '123456789' },
      },
    }));

    // Static catalog.json tools.allow / tools.deny validation (both built-in and external)
    assert.throws(() => load({ apps: { qq_main: { ...base.apps.qq_main, tools: { allow: ['not_a_real_op'], deny: [] } } } }), /Unknown operation/);
    assert.throws(() => load({ apps: { demo_1: { app: 'demo-ext', accountId: '987654321', tools: { allow: '*', deny: ['unknown_ext_op'] } } } }), /Unknown operation/);

    // configSchema validation & credential env var pattern
    assert.throws(() => load({ apps: { demo_1: { app: 'demo-ext', accountId: '987654321', settings: { limit: 999 } } } }), /limit/);
    assert.throws(() => load({ apps: { demo_1: { app: 'demo-ext', accountId: '987654321', settings: { bogus: true } } } }), /bogus|unknown|additional/i);
    assert.throws(() => load({ apps: { demo_1: { app: 'demo-ext', accountId: '987654321', tokenEnv: 'bad-env-name' } } }), /environment variable/);
    assert.throws(() => load({ apps: { demo_1: { app: 'demo-ext', accountId: '987654321', settings: { apiKeyEnv: 'bad-key' } } } }), /environment variable/);
    assert.throws(() => load({ appReloadTimeoutMs: 50 }), /appReloadTimeoutMs/);
    assert.throws(() => load({ appReloadTimeoutMs: 999_999 }), /appReloadTimeoutMs/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('CLI apps migrate --config converts legacy configs with loadConfig verification and CLI validate passes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-cli-migrate-'));
  try {
    const example = JSON.parse(readFileSync(new URL('../config.example.json', import.meta.url), 'utf8'));
    writeFileSync(join(dir, 'persona.md'), 'Qiuyue');
    const dbPath = join(dir, 'data', 'life.sqlite');
    mkdirSync(join(dir, 'data'), { recursive: true });
    const seedStore = new Store(dbPath);
    seedStore.close();

    const { apps: _a, appsDirectory: _ad, appsDataDirectory: _add, appReloadTimeoutMs: _ar, ...core } = example;
    const configPath = join(dir, 'config.json');
    const legacyRaw = {
      ...core,
      personaFile: 'persona.md',
      database: 'data/life.sqlite',
      socket: 'data/control.sock',
      model: {
        provider: 'test-gw',
        id: 'vision-1',
        api: 'openai-completions',
        apiKeyEnv: 'MODEL_API_KEY',
        baseUrl: 'https://api.example.com/v1',
        input: ['text', 'image'],
        contextWindow: 131072,
        maxTokens: 32768,
      },
      adapters: [
        { id: 'qq_main', driver: 'snowluma', accountId: '123456789', url: 'ws://127.0.0.1:3001', tokenEnv: 'SNOWLUMA_TOKEN', groups: [100] },
      ],
      plugins: { gallery: true, 'qq-main-qq-stickers': false },
      web: { enabled: true, searchUrl: 'https://api.deepseek.com/v1/tools/search', searchApiKeyEnv: 'DEEPSEEK_API_KEY' },
      drawing: { enabled: false, baseUrl: 'https://api.openai.com/v1', model: 'img-1', apiKeyEnv: 'MODEL_API_KEY', dir: 'data/drawings' },
    };
    writeFileSync(configPath, JSON.stringify(legacyRaw, null, 2));

    // Dry run reports plan without mutating legacy config.
    const dry = runCli(['apps', 'migrate', '--dry-run', '--config', configPath]);
    assert.equal(dry.status, 0, dry.stderr);
    assert.match(dry.stdout, /qq_main/);
    assert.ok('adapters' in JSON.parse(readFileSync(configPath, 'utf8')));

    // Real migration rewrites config, validates via loadConfig, and allows CLI validate to succeed.
    const mig = runCli(['apps', 'migrate', '--config', configPath]);
    assert.equal(mig.status, 0, mig.stderr);
    const migrated = loadConfig(configPath);
    assert.equal(migrated.apps.qq_main?.app, 'snowluma');
    assert.equal((migrated.apps.qq_main?.settings.features as Record<string, unknown>)?.stickers, false);

    const validated = runCli(['validate', '--config', configPath], {
      MODEL_API_KEY: 'test-model-key',
      SNOWLUMA_TOKEN: 'test-qq-token',
      DEEPSEEK_API_KEY: 'test-search-key',
    });
    assert.equal(validated.status, 0, `${validated.stdout}\n${validated.stderr}`);
    assert.match(validated.stdout, /qq_main/);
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

test('resolveDrawingsDirectory and resolveDefaultGalleryDirectory avoid double data/ paths and keep gallery fallback decoupled from gallery.settings.dir', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-gallery-dir-'));
  try {
    const base = JSON.parse(readFileSync(new URL('../config.example.json', import.meta.url), 'utf8'));
    writeFileSync(join(dir, base.personaFile), 'Qiuyue');
    const path = join(dir, 'config.json');
    const writeAndLoad = (apps: Record<string, unknown>) => {
      writeFileSync(path, JSON.stringify({ ...base, apps }));
      return loadConfig(path);
    };

    // 1. Omitted drawing + omitted gallery.settings.dir must resolve to <base>/data/drawings even when baseDir is omitted.
    const minimal = writeAndLoad({ gallery: true });
    assert.equal(resolveDrawingsDirectory(minimal), join(dir, 'data', 'drawings'));
    assert.equal(resolveDefaultGalleryDirectory(minimal), join(dir, 'data', 'drawings'));
    assert.equal(resolveDrawingsDirectory(minimal, dir), join(dir, 'data', 'drawings'));
    assert.equal(resolveDefaultGalleryDirectory(minimal, dir), join(dir, 'data', 'drawings'));

    // 2. resolveDefaultGalleryDirectory ignores apps.gallery.settings.dir and follows apps.drawing.settings.dir (or default).
    const withOverride = writeAndLoad({
      gallery: { enabled: true, settings: { dir: 'data/old-gallery' } },
      drawing: { enabled: false, settings: { dir: 'data/art-dir' } },
    });
    assert.equal(resolveDrawingsDirectory(withOverride), join(dir, 'data', 'old-gallery'));
    assert.equal(resolveDefaultGalleryDirectory(withOverride), join(dir, 'data', 'art-dir'));

    const galleryOnlyOverride = writeAndLoad({
      gallery: { enabled: true, settings: { dir: 'data/only-gallery' } },
    });
    assert.equal(resolveDrawingsDirectory(galleryOnlyOverride), join(dir, 'data', 'only-gallery'));
    assert.equal(resolveDefaultGalleryDirectory(galleryOnlyOverride), join(dir, 'data', 'drawings'));

    // 3. Hot-reloading gallery after removing gallery.settings.dir or changing drawing.settings.dir reads the fresh config.
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
    const idOld = `drawing:${crypto.randomUUID()}`;
    const idArt1 = `drawing:${crypto.randomUUID()}`;
    const idArt2 = `drawing:${crypto.randomUUID()}`;
    const store = new Store(':memory:');
    try {
      await new DrawingLibrary(store.db, join(dir, 'data', 'old-gallery')).save(idOld, png, 'png', { prompt: 'old', model: 'test', createdAt: 1, sources: [] });
      await new DrawingLibrary(store.db, join(dir, 'data', 'art-1')).save(idArt1, png, 'png', { prompt: 'art1', model: 'test', createdAt: 2, sources: [] });
      await new DrawingLibrary(store.db, join(dir, 'data', 'art-2')).save(idArt2, png, 'png', { prompt: 'art2', model: 'test', createdAt: 3, sources: [] });

      let activeConfig = writeAndLoad({
        gallery: { enabled: true, settings: { dir: 'data/old-gallery' } },
        drawing: { enabled: false, settings: { dir: 'data/art-1' } },
      });
      const host = new AppHost();
      const registry = new AppRegistry({
        builtins: createBuiltinAppRegistrations({
          store,
          host,
          baseDir: dir,
          defaultGalleryDir: () => resolveDefaultGalleryDirectory(activeConfig, dir),
        }),
        appsDirectory: activeConfig.appsDirectory,
      });
      const manager = new AppManager({
        config: activeConfig,
        registry,
        host,
        store,
        readConfig: () => (activeConfig = loadConfig(path)),
      });
      try {
        await manager.start();
        const eventFor = (id: string) => ({ id: `e:${id}`, key: `k:${id}`, kind: 'app:drawing:drawing', at: Date.now(), text: 'done', payload: { drawingId: id }, status: 'pending' as const });
        // Initially reads from gallery.settings.dir (data/old-gallery), not art-1.
        assert.ok(await host.images(eventFor(idOld))[0]!.load());
        assert.equal(await host.images(eventFor(idArt1))[0]!.load(), undefined);

        // Remove gallery.settings.dir override -> inherits drawing.settings.dir (data/art-1), NOT stale data/old-gallery!
        writeFileSync(path, JSON.stringify({
          ...base,
          apps: {
            gallery: true,
            drawing: { enabled: false, settings: { dir: 'data/art-1' } },
          },
        }));
        assert.equal((await manager.reload('gallery')).status, 'done');
        assert.ok(await host.images(eventFor(idArt1))[0]!.load());
        assert.equal(await host.images(eventFor(idOld))[0]!.load(), undefined);

        // Update drawing.settings.dir to data/art-2 and reload gallery -> switches to data/art-2!
        writeFileSync(path, JSON.stringify({
          ...base,
          apps: {
            gallery: true,
            drawing: { enabled: false, settings: { dir: 'data/art-2' } },
          },
        }));
        assert.equal((await manager.reload('gallery')).status, 'done');
        assert.ok(await host.images(eventFor(idArt2))[0]!.load());
        assert.equal(await host.images(eventFor(idArt1))[0]!.load(), undefined);
      } finally { await manager.stop(); }
    } finally { store.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
