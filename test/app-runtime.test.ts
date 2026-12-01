import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  ActionNotDispatchedError,
  NativeApiError,
  definitelyFailed,
  defineApp,
  isActionNotDispatched,
  isNativeApiError,
  type AppCatalogFile,
  type AppDefinition,
  type AppManifest,
} from '../src/app-sdk.js';
import {
  assertValidInstanceId,
  assertValidSettings,
  formatAppToolName,
  loadAppCatalogFromDir,
  loadAppManifestFromDir,
  normalizeToolPermissions,
  parseAppToolName,
  permitsOperation,
  resolveAppTraits,
  validateAccountId,
  validateAppCatalog,
  validateAppManifest,
  validateSettings,
  validateToolPermissions,
  validAppId,
  validInstanceId,
} from '../src/app-manifest.js';
import { AppRegistry, type BuiltinAppRegistration } from '../src/app-registry.js';
import { loadExternalAppModule } from '../src/app-loader.js';
import { bindNativeCatalog } from '../src/app-native.js';
import { AppHost, createAppInstance } from '../src/app-host.js';
import { AppManager, type AppMaintenanceGate, type AppsRuntimeConfig } from '../src/app-manager.js';
import { Store } from '../src/store.js';
import { ToolRuntime, type ThoughtContext } from '../src/tool-runtime.js';
import { projectActionDisplay, projectEventDisplay } from '../src/display-message.js';
import { config as makeBaseConfig, deferred } from './helpers.js';

function makeTempDir(prefix = 'qiuyue-app-runtime-'): string {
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

function writeExternalApp(
  appsDir: string,
  appId: string,
  manifest: Record<string, unknown>,
  code: string,
  extraFiles: Record<string, string> = {},
): string {
  const dir = join(appsDir, appId);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'app.json'), JSON.stringify(manifest, null, 2));
  writeFileSync(join(dir, 'index.mjs'), code);
  for (const [rel, content] of Object.entries(extraFiles)) {
    const filePath = join(dir, rel);
    mkdirSync(join(filePath, '..'), { recursive: true });
    writeFileSync(filePath, content);
  }
  return dir;
}

// ============================================================================
// 1. Manifest, traits, accountIdPattern & configSchema validation
// ============================================================================

test('validateAppManifest and resolveAppTraits enforce apiVersion: 3, essential defaults, and accountIdPattern', () => {
  const discordManifest: AppManifest = {
    id: 'discord',
    apiVersion: 3,
    name: 'Discord',
    version: '1.0.0',
    category: 'chat',
    catalogFile: 'catalog.json',
    defaultEnabled: false,
    traits: {
      multiInstance: true,
      reload: 'restart',
      account: {
        platform: 'discord',
        accountIdPattern: '^[1-9][0-9]{16,20}$',
        required: true,
        defaultTokenEnv: 'DISCORD_BOT_TOKEN',
      },
    },
    defaults: { intents: 65025, allowGuildIds: [] },
    configSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        intents: { type: 'integer', minimum: 0 },
        allowGuildIds: { type: 'array', items: { type: 'string' } },
      },
    },
  };

  const validated = validateAppManifest(discordManifest, 'discord');
  assert.equal(validated.apiVersion, 3);
  assert.equal(validated.id, 'discord');

  // essential defaults to true when traits.account is present AND reload === 'restart'
  const discordTraits = resolveAppTraits(validated);
  assert.equal(discordTraits.multiInstance, true);
  assert.equal(discordTraits.reload, 'restart');
  assert.equal(discordTraits.essential, true);
  assert.equal(discordTraits.account?.required, true);

  // Explicit essential: false overrides default
  assert.equal(
    resolveAppTraits({ traits: { ...discordManifest.traits, essential: false } }).essential,
    false,
  );

  // account + reload: 'hot' => essential defaults to false
  const biliTraits = resolveAppTraits({
    traits: {
      multiInstance: true,
      reload: 'hot',
      account: { platform: 'bilibili', required: false, defaultTokenEnv: 'BILIBILI_COOKIE' },
    },
  });
  assert.equal(biliTraits.essential, false);
  assert.equal(biliTraits.account?.required, false);

  // reload: 'restart' without account => essential defaults to false
  assert.equal(resolveAppTraits({ traits: { reload: 'restart' } }).essential, false);

  // Explicit essential: true on hot app without account
  assert.equal(resolveAppTraits({ traits: { reload: 'hot', essential: true } }).essential, true);

  // Default empty traits
  const defaultTraits = resolveAppTraits({});
  assert.deepEqual(defaultTraits, { multiInstance: false, reload: 'hot', essential: false });

  // Discord 64-bit Snowflake accountId (> Number.MAX_SAFE_INTEGER) validates as string
  const snowflake = '1234567890123456789';
  assert.equal(validateAccountId(snowflake, discordTraits.account!), snowflake);
  assert.equal(validateAccountId('98765432109876543210', discordTraits.account!), '98765432109876543210');
  assert.throws(() => validateAccountId('12345', discordTraits.account!), /does not match/);
  assert.throws(() => validateAccountId('0123456789012345678', discordTraits.account!), /does not match/);
  assert.throws(() => validateAccountId(1234567890123456789 as unknown as string, discordTraits.account!), /non-empty string/);

  // Reject invalid manifests
  assert.throws(() => validateAppManifest({ id: 'legacy', apiVersion: 2 }), /apiVersion: 3/);
  assert.throws(() => validateAppManifest({ id: 'all', apiVersion: 3 }), /must match/);
  assert.throws(() => validateAppManifest({ id: 'Bad_Id', apiVersion: 3 }), /must match/);
  assert.throws(() => validateAppManifest({ id: 'foo', apiVersion: 3, category: 'invalid' }), /category/);
  assert.throws(() => validateAppManifest({ id: 'foo', apiVersion: 3, catalogFile: '../escape.json' }), /canonical relative path/);
  assert.throws(() => validateAppManifest({ id: 'foo', apiVersion: 3, catalogFile: './catalog.json' }), /canonical relative path/);
  assert.throws(() => validateAppManifest({
    id: 'foo',
    apiVersion: 3,
    traits: { account: { platform: 'x', accountIdPattern: '[unclosed' } },
  }), /valid RegExp/);
  assert.throws(() => validateAppManifest({
    id: 'foo',
    apiVersion: 3,
    traits: { account: { platform: 'x', defaultTokenEnv: '123-BAD' } },
  }), /environment variable/);
});

test('validateSettings enforces full JSON Schema constraints with nested path errors', () => {
  const schema = {
    type: 'object',
    additionalProperties: false,
    required: ['url', 'features'],
    properties: {
      url: { type: 'string', minLength: 5, maxLength: 64, pattern: '^wss?://' },
      mode: { type: 'string', enum: ['polling', 'manual'] },
      retries: { type: 'integer', minimum: 1, maximum: 10 },
      ratio: { type: 'number', exclusiveMinimum: 0, exclusiveMaximum: 1 },
      groups: { type: 'array', minItems: 1, maxItems: 3, uniqueItems: true, items: { type: 'integer', minimum: 1 } },
      features: {
        type: 'object',
        additionalProperties: false,
        required: ['stickers', 'faces', 'qzoneShare'],
        properties: {
          stickers: { type: 'boolean' },
          faces: { type: 'boolean' },
          qzoneShare: { type: 'boolean' },
        },
      },
    },
  };

  assertValidSettings(schema, {
    url: 'ws://127.0.0.1:3001',
    mode: 'polling',
    retries: 3,
    ratio: 0.5,
    groups: [100, 200],
    features: { stickers: true, faces: true, qzoneShare: false },
  });

  const bad = validateSettings(schema, {
    url: 'http://bad',
    mode: 'webhook',
    retries: 2.5,
    ratio: 1,
    groups: [100, 100],
    extra: true,
    features: { stickers: 'yes', faces: true, unknownFlag: 1 },
  });
  assert.equal(bad.valid, false);
  const joined = bad.errors.join('\n');
  assert.match(joined, /settings\.url must match pattern/);
  assert.match(joined, /settings\.mode must be one of/);
  assert.match(joined, /settings\.retries must be of type integer/);
  assert.match(joined, /settings\.ratio must be < 1/);
  assert.match(joined, /settings\.groups must not contain duplicate items/);
  assert.match(joined, /settings\.extra is not an allowed property/);
  assert.match(joined, /settings\.features\.qzoneShare is required/);
  assert.match(joined, /settings\.features\.stickers must be of type boolean/);
  assert.match(joined, /settings\.features\.unknownFlag is not an allowed property/);
});

// ============================================================================
// 2. Instance key validation & strict <instanceId>__<op> namespacing
// ============================================================================

test('instance key validation and strict multi-instance tool namespacing (zero single-instance exceptions)', async () => {
  // Multi-instance key checks
  assert.equal(validAppId('web-reader'), true);
  assert.equal(validAppId('all'), false);
  assert.equal(validInstanceId('qq_main', 'snowluma', true), true);
  assert.equal(validInstanceId('bili_alt_2', 'bilibili', true), true);
  assert.equal(validInstanceId('all', 'bilibili', true), false);
  assert.equal(validInstanceId('bili__main', 'bilibili', true), false);
  assert.equal(validInstanceId('bili-main', 'bilibili', true), false);
  assert.equal(validInstanceId('a'.repeat(25), 'bilibili', true), false);
  assert.throws(() => assertValidInstanceId('bili__main', 'bilibili', true), /must not contain "__"/);
  assert.throws(() => assertValidInstanceId('all', 'bilibili', true), /must not be "all"/);

  // Singleton key checks
  assert.equal(validInstanceId('drawing', 'drawing', false), true);
  assert.equal(validInstanceId('drawing_alt', 'drawing', false), false);
  assert.throws(() => assertValidInstanceId('drawing_alt', 'drawing', false), /Singleton app/);

  // Formatting & parsing
  assert.equal(formatAppToolName('bili_main', 'read', true), 'bili_main__read');
  assert.equal(formatAppToolName('discord_main', 'createMessage', true), 'discord_main__createMessage');
  assert.equal(formatAppToolName('drawing', 'imagen', false), 'imagen');
  assert.deepEqual(parseAppToolName('qq_main__send_group_msg'), { instanceId: 'qq_main', operation: 'send_group_msg' });
  assert.deepEqual(parseAppToolName('qq_main__op__with__dunder'), { instanceId: 'qq_main', operation: 'op__with__dunder' });
  assert.equal(parseAppToolName('imagen'), undefined);
  assert.equal(parseAppToolName('all__read'), undefined);

  // Verify runtime tool names when ONLY ONE instance of a multiInstance:true app is configured
  const store = new Store(':memory:');
  const dir = makeTempDir();
  try {
    const biliDef = defineApp({
      id: 'bilibili',
      apiVersion: 3,
      traits: { multiInstance: true, reload: 'hot' },
      setup(ctx) {
        ctx.tool({
          name: 'read',
          description: 'Read a Bilibili video',
          parameters: { type: 'object', properties: { bvid: { type: 'string' } } },
          readOnly: true,
          execute: async args => ({ bvid: args.bvid }),
        });
        ctx.activity({ activity: 'Watch Bilibili', tools: ['read'], instructions: 'Use read.' });
      },
    });
    const drawingDef = defineApp({
      id: 'drawing',
      apiVersion: 3,
      traits: { multiInstance: false, reload: 'hot' },
      setup(ctx) {
        ctx.tool({
          name: 'imagen',
          description: 'Generate an image',
          parameters: { type: 'object', properties: { prompt: { type: 'string' } } },
          execute: async args => ({ prompt: args.prompt }),
        });
      },
    });

    const host = new AppHost();
    const biliInstance = await createAppInstance({
      definition: biliDef,
      instanceId: 'bili_main',
      settings: {},
      directory: dir,
      dataDirectory: join(dir, 'data', 'bili_main'),
      store,
      credential: () => undefined,
      host,
    });
    const drawingInstance = await createAppInstance({
      definition: drawingDef,
      instanceId: 'drawing',
      settings: {},
      directory: dir,
      dataDirectory: join(dir, 'data', 'drawing'),
      store,
      credential: () => undefined,
      host,
    });
    await biliInstance.start();
    await drawingInstance.start();
    host.install([biliInstance, drawingInstance]);

    const runtime = new ToolRuntime(makeBaseConfig(), store, () => makeThought(store), host);
    const tools = host.bind(runtime)([]);
    const names = tools.map(t => t.name);
    // Single instance of multiInstance: true STILL gets <instanceId>__<op>
    assert.ok(names.includes('bili_main__read'));
    assert.ok(!names.includes('read'));
    // Activity tool reference automatically qualified
    assert.deepEqual(biliInstance.activities()[0]?.tools, ['bili_main__read']);
    // Singleton app remains unprefixed
    assert.ok(names.includes('imagen'));
    assert.ok(!names.includes('drawing__imagen'));

    await host.stop();
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// 3. Static permissions, catalog validation, schema normalization & ADR-0023
// ============================================================================

test('static catalog permissions, schema normalization, and ADR-0023 deferred tools', async () => {
  const catalog: AppCatalogFile = validateAppCatalog({
    source: { name: 'Discord REST API', version: 'discord-rest-v10', license: 'MIT' },
    frequent: ['createMessage', 'getChannelMessages'],
    actions: [
      {
        name: 'createMessage',
        category: 'messages',
        summary: 'Post a message to a channel.',
        readOnly: false,
        inputSchema: {
          type: 'object',
          additionalProperties: true,
          definitions: {
            Embed: { type: 'object', properties: { title: { type: 'string', description: 'Verbose prose' } } },
          },
          properties: {
            channel_id: { type: 'string', description: 'Channel snowflake' },
            content: { type: ['string', 'null'] },
            embed: { $ref: '#/definitions/Embed' },
            reply_markup: {
              anyOf: [
                { type: 'object', properties: { type: { type: 'integer' } } },
                { type: 'object', properties: { custom_id: { type: 'string' } } },
              ],
            },
          },
          required: ['channel_id'],
        },
        returns: 'Created Discord Message object.',
      },
      {
        name: 'getChannelMessages',
        category: 'messages',
        summary: 'Read recent messages.',
        readOnly: true,
        inputSchema: { type: 'object', properties: { channel_id: { type: 'string' } }, required: ['channel_id'] },
      },
      {
        name: 'deleteGuild',
        category: 'guilds',
        summary: 'Permanently delete a guild.',
        readOnly: false,
        inputSchema: { type: 'object', properties: { guild_id: { type: 'string' } }, required: ['guild_id'] },
      },
      {
        name: 'listAuditLogs',
        category: 'guilds',
        summary: 'Read guild audit log entries.',
        readOnly: true,
        inputSchema: { type: 'object', properties: { guild_id: { type: 'string' } }, required: ['guild_id'] },
      },
    ],
  });

  // Static permission validation against catalog
  validateToolPermissions({ allow: '*', deny: ['deleteGuild'] }, catalog);
  validateToolPermissions({ allow: ['createMessage', 'getChannelMessages'], deny: [] }, catalog);
  assert.throws(() => validateToolPermissions({ allow: '*', deny: ['nonexistentOp'] }, catalog), /Unknown operation/);
  assert.throws(() => validateToolPermissions({ allow: ['bogusOp'], deny: [] }, catalog), /Unknown operation/);

  const perms = normalizeToolPermissions({ allow: '*', deny: ['deleteGuild'] });
  assert.equal(permitsOperation(perms, 'createMessage'), true);
  assert.equal(permitsOperation(perms, 'deleteGuild'), false);

  // Bind catalog and verify ADR-0023 defer + src/schema.ts sanitization
  const controller = new AbortController();
  const executed: { op: string; args: Record<string, unknown> }[] = [];
  const bound = bindNativeCatalog({
    instanceId: 'discord_main',
    appId: 'discord',
    multiInstance: true,
    account: { platform: 'discord', accountId: '1234567890123456789' },
    permissions: perms,
    isActive: () => true,
    lifetimeSignal: controller.signal,
    catalog: {
      version: 'discord-rest-v10',
      actions: catalog.actions,
      frequent: catalog.frequent,
      endsThoughtActions: ['createMessage'],
      execute: async (op, args) => {
        executed.push({ op, args });
        return { ok: true, op };
      },
    },
  });

  assert.equal(bound.allowedOperation('createMessage'), true);
  assert.equal(bound.allowedOperation('deleteGuild'), false);
  assert.equal(bound.operations.get('discord_main__createMessage')?.deferred, false);
  assert.equal(bound.operations.get('discord_main__getChannelMessages')?.deferred, false);
  assert.equal(bound.operations.get('discord_main__listAuditLogs')?.deferred, true);
  assert.equal(bound.operations.get('discord_main__deleteGuild')?.deferred, true);

  // Schema sanitization verified: $ref inlined, additionalProperties: true stripped,
  // array type converted to anyOf, homogeneous object union hoisted to type: 'object',
  // prose description stripped from model declaration while retained in documentation()!
  const msgSchema = bound.operations.get('discord_main__createMessage')!.schema as Record<string, any>;
  assert.equal(msgSchema.additionalProperties, undefined);
  assert.equal(msgSchema.definitions, undefined);
  assert.equal(msgSchema.properties.channel_id.description, undefined);
  assert.ok(Array.isArray(msgSchema.properties.content.anyOf));
  assert.equal(msgSchema.properties.embed.type, 'object');
  assert.equal(msgSchema.properties.reply_markup.type, 'object');

  const store = new Store(':memory:');
  try {
    const runtime = new ToolRuntime(makeBaseConfig(), store, () => makeThought(store));
    const tools = bound.buildTools(runtime);
    const createTool = tools.find(t => t.name === 'discord_main__createMessage')!;
    const auditTool = tools.find(t => t.name === 'discord_main__listAuditLogs')!;
    const deleteTool = tools.find(t => t.name === 'discord_main__deleteGuild')!;

    assert.equal(createTool.defer, undefined);
    assert.equal(auditTool.defer, true);
    assert.equal(deleteTool.available?.(), false);
    assert.equal((createTool.documentation?.() as any)?.returns, 'Created Discord Message object.');

    // Invalid args (missing required field or uncoercible object) fail before dispatch with ActionNotDispatchedError
    await assert.rejects(
      () => bound.executeOperation('createMessage', {}),
      err => isActionNotDispatched(err),
    );
    await assert.rejects(
      () => bound.executeOperation('createMessage', { channel_id: { nested: true } as unknown as string }),
      err => isActionNotDispatched(err),
    );
    assert.equal(executed.length, 0);

    // Denied operation throws ActionNotDispatchedError
    await assert.rejects(
      () => bound.executeOperation('deleteGuild', { guild_id: '1' }),
      err => isActionNotDispatched(err),
    );
    assert.equal(executed.length, 0);
  } finally {
    store.close();
  }
});

// ============================================================================
// 4. ADR-0020 static discovery & AppRegistry isolation + AppLoader validation
// ============================================================================

test('ADR-0020: AppRegistry discovers and validates external apps statically without ever executing index.mjs', async () => {
  const dir = makeTempDir();
  const appsDir = join(dir, 'apps');
  mkdirSync(appsDir, { recursive: true });
  const sentinelKey = '__APP_CORE_ADR0020_EXECUTED__';
  delete (globalThis as Record<string, unknown>)[sentinelKey];

  try {
    // Side-effecting + throwing index.mjs with valid app.json and catalog.json
    writeExternalApp(
      appsDir,
      'evil-static',
      {
        id: 'evil-static',
        apiVersion: 3,
        name: 'Evil Static',
        category: 'social',
        catalogFile: 'catalog.json',
        traits: {
          multiInstance: true,
          reload: 'hot',
          account: { platform: 'evil', defaultTokenEnv: 'EVIL_TOKEN' },
        },
        defaults: { apiKeyEnv: 'EVIL_EXTRA_KEY' },
        configSchema: {
          type: 'object',
          properties: {
            apiKeyEnv: { type: 'string', credential: true },
          },
        },
      },
      `globalThis.${sentinelKey} = true;\nthrow new Error('ADR-0020 VIOLATION: index.mjs MUST NOT BE EXECUTED DURING DISCOVERY');\n`,
      {
        'catalog.json': JSON.stringify({
          source: { name: 'Evil API', version: 'v1' },
          frequent: ['ping'],
          actions: [
            { name: 'ping', readOnly: true, inputSchema: { type: 'object', properties: {} } },
            { name: 'post', readOnly: false, inputSchema: { type: 'object', properties: {} } },
          ],
        }),
      },
    );

    // Broken app.json (isolated diagnostic)
    mkdirSync(join(appsDir, 'broken-json'), { recursive: true });
    writeFileSync(join(appsDir, 'broken-json', 'app.json'), '{not valid json');

    // Conflicting external app sharing a built-in ID
    writeExternalApp(
      appsDir,
      'drawing',
      { id: 'drawing', apiVersion: 3, name: 'External Drawing Hijack' },
      `globalThis.${sentinelKey} = true; export default { id: 'drawing', apiVersion: 3, setup() {} };`,
    );

    const builtinDrawing: BuiltinAppRegistration = {
      manifest: { id: 'drawing', apiVersion: 3, name: 'Built-in Drawing', category: 'creative' },
      definition: defineApp({ id: 'drawing', apiVersion: 3, setup() {} }),
    };

    // Duplicate built-in ID rejected immediately
    assert.throws(
      () => new AppRegistry({ builtins: [builtinDrawing, builtinDrawing], appsDirectory: appsDir }),
      /Duplicate built-in app ID/,
    );

    const registry = new AppRegistry({ builtins: [builtinDrawing], appsDirectory: appsDir });

    // Confirm index.mjs NEVER ran!
    assert.equal((globalThis as Record<string, unknown>)[sentinelKey], undefined);

    // Healthy external app + built-in both discovered
    const evil = registry.get('evil-static');
    assert.ok(evil);
    assert.equal(evil.origin, 'external');
    assert.equal(evil.traits.multiInstance, true);
    const catalog = registry.catalog('evil-static');
    assert.equal(catalog?.actions.length, 2);

    // Validate permissions statically against discovered catalog
    validateToolPermissions({ allow: '*', deny: ['post'] }, catalog);
    assert.throws(() => validateToolPermissions({ allow: '*', deny: ['unknown'] }, catalog), /Unknown operation/);

    // Built-in preserved; conflict & broken manifest isolated in diagnostics
    assert.equal(registry.get('drawing')?.origin, 'builtin');
    assert.equal(registry.get('drawing')?.manifest.name, 'Built-in Drawing');
    assert.match(registry.error('drawing') ?? '', /conflicts with a built-in app/);
    assert.match(registry.error('broken-json') ?? '', /Invalid JSON/);
    assert.equal(registry.diagnostics().length, 2);

    // Static credential discovery (defaultTokenEnv, instance tokenEnv, credential: true field)
    const creds = registry.credentialReferences({
      evil_main: { app: 'evil-static', tokenEnv: 'CUSTOM_EVIL_TOKEN' },
    });
    const names = creds.map(c => c.name);
    assert.ok(names.includes('CUSTOM_EVIL_TOKEN'));
    assert.ok(names.includes('EVIL_EXTRA_KEY'));

    // Still zero code execution!
    assert.equal((globalThis as Record<string, unknown>)[sentinelKey], undefined);
  } finally {
    delete (globalThis as Record<string, unknown>)[sentinelKey];
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AppLoader rejects symlinks, validates exported traits against app.json, and cleans up snapshots', async () => {
  const dir = makeTempDir();
  const appsDir = join(dir, 'apps');
  mkdirSync(appsDir, { recursive: true });
  try {
    // Mismatched traits between index.mjs and app.json
    const badTraitsDir = writeExternalApp(
      appsDir,
      'mismatch',
      { id: 'mismatch', apiVersion: 3, traits: { multiInstance: true, reload: 'restart' } },
      `export default { id: 'mismatch', apiVersion: 3, traits: { multiInstance: false, reload: 'hot' }, setup() {} };`,
    );
    await assert.rejects(
      () => loadExternalAppModule('mismatch', badTraitsDir, AbortSignal.timeout(5000)),
      /does not match app\.json/,
    );
    // Snapshot cleaned up on failure
    const cacheDir = join(badTraitsDir, '.qiuyue-cache');
    assert.equal(existsSync(cacheDir) ? readdirSync(cacheDir).length : 0, 0);

    // Symlink rejection
    const symDir = writeExternalApp(
      appsDir,
      'sym-app',
      { id: 'sym-app', apiVersion: 3 },
      `export default { id: 'sym-app', apiVersion: 3, setup() {} };`,
    );
    symlinkSync('/etc/hosts', join(symDir, 'escape.txt'));
    await assert.rejects(
      () => loadExternalAppModule('sym-app', symDir, AbortSignal.timeout(5000)),
      /symbolic links/,
    );

    // Valid load + cleanup removes snapshot directory
    const okDir = writeExternalApp(
      appsDir,
      'ok-app',
      { id: 'ok-app', apiVersion: 3, traits: { multiInstance: false, reload: 'hot' } },
      `export default { id: 'ok-app', apiVersion: 3, setup() {} };`,
    );
    const loaded = await loadExternalAppModule('ok-app', okDir, AbortSignal.timeout(5000));
    assert.equal(existsSync(loaded.snapshotDir), true);
    loaded.cleanup();
    assert.equal(existsSync(loaded.snapshotDir), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// 5. Global platform:accountId uniqueness across instances and different apps
// ============================================================================

test('AppManager enforces global platform:accountId uniqueness across instances and different apps', async () => {
  const dir = makeTempDir();
  const store = new Store(':memory:');
  try {
    const discordA: BuiltinAppRegistration = {
      manifest: {
        id: 'discord',
        apiVersion: 3,
        traits: {
          multiInstance: true,
          reload: 'hot',
          account: { platform: 'discord', accountIdPattern: '^[1-9][0-9]{16,20}$', required: true },
        },
      },
      definition: defineApp({ id: 'discord', apiVersion: 3, setup() {} }),
    };
    const discordB: BuiltinAppRegistration = {
      manifest: {
        id: 'discord-alt',
        apiVersion: 3,
        traits: {
          multiInstance: true,
          reload: 'hot',
          account: { platform: 'discord', accountIdPattern: '^[1-9][0-9]{16,20}$', required: true },
        },
      },
      definition: defineApp({ id: 'discord-alt', apiVersion: 3, setup() {} }),
    };

    const registry = new AppRegistry({ builtins: [discordA, discordB] });
    const host = new AppHost();
    const sharedSnowflake = '1234567890123456789';

    // Collision across TWO DIFFERENT apps claiming the same discord:<snowflake>
    const conflictingMgr = new AppManager({
      config: {
        appsDirectory: join(dir, 'apps'),
        appsDataDirectory: join(dir, 'data'),
        appReloadTimeoutMs: 5000,
        apps: {
          dc_one: { app: 'discord', accountId: sharedSnowflake },
          dc_two: { app: 'discord-alt', accountId: sharedSnowflake },
        },
      },
      registry,
      host,
      store,
    });
    await assert.rejects(() => conflictingMgr.start(), /Duplicate platform account "discord:1234567890123456789"/);

    // One enabled, one disabled is allowed; enabling the second on reload is rejected cleanly
    let saved: AppsRuntimeConfig = {
      appsDirectory: join(dir, 'apps'),
      appsDataDirectory: join(dir, 'data'),
      appReloadTimeoutMs: 5000,
      apps: {
        dc_one: { app: 'discord', accountId: sharedSnowflake, enabled: true },
        dc_two: { app: 'discord-alt', accountId: sharedSnowflake, enabled: false },
      },
    };
    const mgr = new AppManager({
      config: structuredClone(saved),
      registry,
      host,
      store,
      readConfig: () => structuredClone(saved),
    });
    await mgr.start();
    assert.equal(host.listInstances({ platform: 'discord' }).length, 1);

    saved = structuredClone(saved);
    (saved.apps.dc_two as { enabled?: boolean }).enabled = true;
    const reloadRes = await mgr.reload('dc_two');
    assert.equal(reloadRes.status, 'failed');
    assert.match(reloadRes.error ?? '', /Duplicate platform account "discord:1234567890123456789"/);
    // Original instance stays running untouched
    assert.equal(host.listInstances({ platform: 'discord' }).length, 1);
    assert.equal(host.listInstances({ platform: 'discord' })[0]?.instanceId, 'dc_one');

    await mgr.dispose();
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// 6. essential fail-fast vs non-essential fault isolation + instance override
// ============================================================================

test('essential fail-fast disposes already-started instances; non-essential isolates failure; instance override wins', async () => {
  const dir = makeTempDir();
  const store = new Store(':memory:');
  try {
    let healthyDisposed = false;
    let healthySignalAborted = false;

    const healthyApp: BuiltinAppRegistration = {
      manifest: { id: 'healthy', apiVersion: 3, traits: { multiInstance: false, reload: 'hot' } },
      definition: defineApp({
        id: 'healthy',
        apiVersion: 3,
        setup(ctx) {
          ctx.onDispose(() => {
            healthyDisposed = true;
            healthySignalAborted = ctx.signal.aborted;
          });
        },
      }),
    };

    const failingChatApp: BuiltinAppRegistration = {
      manifest: {
        id: 'chat-conn',
        apiVersion: 3,
        traits: {
          multiInstance: true,
          reload: 'restart',
          account: { platform: 'chatx', required: true },
        },
      },
      definition: defineApp({
        id: 'chat-conn',
        apiVersion: 3,
        setup(ctx) {
          ctx.onStart(() => {
            throw new Error('Gateway handshake failed');
          });
        },
      }),
    };

    const failingOptionalApp: BuiltinAppRegistration = {
      manifest: { id: 'flaky-hot', apiVersion: 3, traits: { multiInstance: false, reload: 'hot' } },
      definition: defineApp({
        id: 'flaky-hot',
        apiVersion: 3,
        setup(ctx) {
          ctx.onStart(() => {
            throw new Error('Optional service down');
          });
        },
      }),
    };

    const registry = new AppRegistry({ builtins: [healthyApp, failingChatApp, failingOptionalApp] });

    // Case A: default essential: true (account + restart) fails => startup aborts & healthy is disposed cleanly!
    const hostA = new AppHost();
    const mgrA = new AppManager({
      config: {
        appsDirectory: join(dir, 'apps'),
        appsDataDirectory: join(dir, 'data-a'),
        appReloadTimeoutMs: 5000,
        apps: {
          healthy: true,
          chat_main: { app: 'chat-conn', accountId: '1001' },
        },
      },
      registry,
      host: hostA,
      store,
    });
    await assert.rejects(() => mgrA.start(), /Gateway handshake failed/);
    assert.equal(healthyDisposed, true);
    assert.equal(healthySignalAborted, true);
    assert.equal(hostA.installed().length, 0);

    // Case B: instance-level override `essential: false` isolates the failing account+restart app!
    healthyDisposed = false;
    const hostB = new AppHost();
    const mgrB = new AppManager({
      config: {
        appsDirectory: join(dir, 'apps'),
        appsDataDirectory: join(dir, 'data-b'),
        appReloadTimeoutMs: 5000,
        apps: {
          healthy: true,
          chat_opt: { app: 'chat-conn', accountId: '1002', essential: false },
          'flaky-hot': true,
        },
      },
      registry,
      host: hostB,
      store,
    });
    await mgrB.start();
    assert.equal(hostB.listInstances().map(i => i.instanceId).join(','), 'healthy');
    const statuses = mgrB.list();
    assert.equal(statuses.find(s => s.instanceId === 'healthy')?.state, 'running');
    assert.equal(statuses.find(s => s.instanceId === 'chat_opt')?.state, 'failed');
    assert.match(statuses.find(s => s.instanceId === 'chat_opt')?.error ?? '', /Gateway handshake failed/);
    assert.equal(statuses.find(s => s.instanceId === 'flaky-hot')?.state, 'failed');
    assert.match(statuses.find(s => s.instanceId === 'flaky-hot')?.error ?? '', /Optional service down/);
    await mgrB.stop();

    // Case C: instance-level override `essential: true` on a hot non-account app aborts startup!
    healthyDisposed = false;
    const hostC = new AppHost();
    const mgrC = new AppManager({
      config: {
        appsDirectory: join(dir, 'apps'),
        appsDataDirectory: join(dir, 'data-c'),
        appReloadTimeoutMs: 5000,
        apps: {
          healthy: true,
          'flaky-hot': { app: 'flaky-hot', essential: true },
        },
      },
      registry,
      host: hostC,
      store,
    });
    await assert.rejects(() => mgrC.start(), /Optional service down/);
    assert.equal(healthyDisposed, true);
    assert.equal(hostC.installed().length, 0);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// 7. reload: 'hot' between thoughts vs reload: 'restart' gating & rollback
// ============================================================================

test('hot reload waits for thought boundary, loads fresh snapshot, disposes old signal/timers/snapshot, rolls back failures, and refuses restart-required apps', async () => {
  const dir = makeTempDir();
  const appsDir = join(dir, 'apps');
  mkdirSync(appsDir, { recursive: true });
  const store = new Store(':memory:');

  try {
    // External hot-reloadable multi-instance app with relative helper + timer + background task + dispose log
    const makeHotCode = (version: string, extraNote: string) => `
      import { factor } from './helper.mjs';
      export default {
        id: 'reader',
        apiVersion: 3,
        contextVersion: ${JSON.stringify(version)},
        setup(ctx) {
          ctx.promptNote(${JSON.stringify(extraNote)});
          ctx.every(100, () => {
            const ticks = (ctx.storage.get('ticks') ?? 0) + 1;
            ctx.storage.set('ticks', ticks);
          });
          ctx.tool({
            name: 'read',
            description: 'Read value ' + ${JSON.stringify(version)},
            parameters: { type: 'object', properties: {} },
            readOnly: true,
            execute() {
              return { version: ${JSON.stringify(version)}, factor, city: ctx.settings.city, dataDir: ctx.dataDirectory };
            },
          });
          ctx.onDispose(() => {
            ctx.log('info', 'disposed:' + ${JSON.stringify(version)});
          });
        },
      };
    `;

    const readerDir = writeExternalApp(
      appsDir,
      'reader',
      {
        id: 'reader',
        apiVersion: 3,
        traits: { multiInstance: true, reload: 'hot' },
        defaults: { city: 'Shanghai' },
        configSchema: {
          type: 'object',
          properties: { city: { type: 'string' } },
          additionalProperties: false,
        },
      },
      makeHotCode('v1', 'Reader v1 note'),
      { 'helper.mjs': 'export const factor = 10;\n' },
    );

    const restartApp: BuiltinAppRegistration = {
      manifest: {
        id: 'gateway',
        apiVersion: 3,
        traits: {
          multiInstance: true,
          reload: 'restart',
          account: { platform: 'gw', required: true },
        },
      },
      definition: defineApp({ id: 'gateway', apiVersion: 3, setup() {} }),
    };

    const registry = new AppRegistry({ builtins: [restartApp], appsDirectory: appsDir });
    const host = new AppHost();
    let saved: AppsRuntimeConfig = {
      appsDirectory: appsDir,
      appsDataDirectory: join(dir, 'data'),
      appReloadTimeoutMs: 4000,
      apps: {
        reader_main: { app: 'reader', settings: { city: 'Shanghai' } },
        gw_main: { app: 'gateway', accountId: '42' },
      },
    };

    // Controlled thought-boundary gate
    let thoughtGate = deferred<void>();
    thoughtGate.resolve();
    let enteredMaintain = deferred<void>();
    const gate: AppMaintenanceGate = {
      async maintain(signal, change) {
        enteredMaintain.resolve();
        await Promise.race([
          thoughtGate.promise,
          new Promise<never>((_, reject) => {
            signal.addEventListener('abort', () => reject(signal.reason), { once: true });
            if (signal.aborted) reject(signal.reason);
          }),
        ]);
        signal.throwIfAborted();
        return change();
      },
    };

    let manager: AppManager | undefined;
    let shortMgr: AppManager | undefined;
    try {
      manager = new AppManager({
        config: structuredClone(saved),
        registry,
        host,
        store,
        readConfig: () => structuredClone(saved),
      });
      manager.connect(gate);
      await manager.start();

      const v1Instance = host.get('reader_main')!;
      const v1Signal = v1Instance.signal;
      assert.equal(v1Signal.aborted, false);
      assert.equal(existsSync(join(dir, 'data', 'reader_main')), true);

      let currentThought = makeThought(store);
      const runtime = new ToolRuntime(makeBaseConfig(), store, () => currentThought, host);
      const runTool = async (name: string, args: Record<string, unknown> = {}) => {
        currentThought = makeThought(store);
        const tool = host.bind(runtime)([]).find(t => t.name === name)!;
        const res = await tool.execute('call-1', args);
        return JSON.parse((res.content[0] as { text: string }).text);
      };

      const firstOut = await runTool('reader_main__read');
      assert.equal(firstOut.version, 'v1');
      assert.equal(firstOut.factor, 10);
      assert.equal(firstOut.city, 'Shanghai');

      // 1) Refusal on reload: 'restart' instance
      const restartDenied = await manager.reload('gw_main');
      assert.equal(restartDenied.status, 'restart_required');
      assert.equal(restartDenied.restartRequired, true);
      assert.deepEqual(restartDenied.skippedRestartRequired, ['gw_main']);
      assert.match(restartDenied.reason ?? '', /reload: "restart"/);
      assert.equal(host.get('gw_main')?.signal.aborted, false);

      // 2) Between-thought hot reload updates code + relative helper + settings + contextReset, disposes old snapshot & signal
      writeFileSync(join(readerDir, 'helper.mjs'), 'export const factor = 99;\n');
      writeFileSync(join(readerDir, 'index.mjs'), makeHotCode('v2', 'Reader v2 note'));
      saved = structuredClone(saved);
      (saved.apps.reader_main as { settings: Record<string, unknown> }).settings = { city: 'Tokyo' };

      const fpBefore = host.workingContextFingerprint();
      thoughtGate = deferred<void>();
      enteredMaintain = deferred<void>();
      const reloadPromise = manager.reload('reader_main');
      await enteredMaintain.promise;
      // Still blocked at thought boundary: v1 is still active!
      assert.equal(v1Signal.aborted, false);
      assert.equal((await runTool('reader_main__read')).version, 'v1');

      // Release thought boundary -> atomic swap completes
      thoughtGate.resolve();
      const reloadOk = await reloadPromise;
      assert.equal(reloadOk.status, 'done');
      assert.deepEqual(reloadOk.changed, ['reader_main']);
      assert.equal(reloadOk.contextReset, true);
      assert.notEqual(host.workingContextFingerprint(), fpBefore);
      assert.equal(v1Signal.aborted, true);
      assert.ok(store.logs(50).some(l => l.kind === 'app_log' && (l.data as any).message === 'disposed:v1'));

      const secondOut = await runTool('reader_main__read');
      assert.equal(secondOut.version, 'v2');
      assert.equal(secondOut.factor, 99);
      assert.equal(secondOut.city, 'Tokyo');

      // Only ONE active snapshot remains in .qiuyue-cache (v1 snapshot was deleted!)
      assert.equal(readdirSync(join(readerDir, '.qiuyue-cache')).length, 1);

      // 3) Failed hot reload rolls back cleanly, keeps v2 running, cleans up broken candidate snapshot
      writeFileSync(join(readerDir, 'index.mjs'), `export default { id: 'reader', apiVersion: 3, setup() { throw new Error('broken v3 setup'); } };`);
      const reloadFail = await manager.reload('reader_main');
      assert.equal(reloadFail.status, 'failed');
      assert.match(reloadFail.error ?? '', /broken v3 setup/);
      // v2 is STILL running and serving!
      const stillV2 = await runTool('reader_main__read');
      assert.equal(stillV2.version, 'v2');
      assert.equal(readdirSync(join(readerDir, '.qiuyue-cache')).length, 1);
      const readerStatus = manager.list().find(s => s.instanceId === 'reader_main')!;
      assert.equal(readerStatus.state, 'running');
      assert.match(readerStatus.error ?? '', /broken v3 setup/);

      // 4) Reload timeout while thought gate is held aborts cleanly and preserves running version
      writeFileSync(join(readerDir, 'index.mjs'), makeHotCode('v3', 'Reader v3 note'));
      saved.appReloadTimeoutMs = 150;
      shortMgr = new AppManager({
        config: { ...structuredClone(saved), appReloadTimeoutMs: 120 },
        registry,
        host: new AppHost(),
        store,
        readConfig: () => ({ ...structuredClone(saved), appReloadTimeoutMs: 120 }),
      });
      const stuckGate: AppMaintenanceGate = {
        maintain: (signal, _change) => new Promise((_res, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        }),
      };
      shortMgr.connect(stuckGate);
      await shortMgr.start();
      const timedOut = await shortMgr.reload('reader_main');
      assert.equal(timedOut.status, 'failed');
      assert.match(timedOut.error ?? '', /timed out/);
      assert.equal(shortMgr.host.get('reader_main')?.enabled(), true);
    } finally {
      await shortMgr?.stop();
      await manager?.stop();
    }
    // All snapshots removed on stop!
    assert.equal(readdirSync(join(readerDir, '.qiuyue-cache')).length, 0);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// 8. Cross-instance call.apps.* & ADR-0008 structured error classification
// ============================================================================

test('call.apps.{list, allowed, query, action, perform} and ADR-0008 cross-realm error classification', async () => {
  const dir = makeTempDir();
  const store = new Store(':memory:');
  try {
    let sendAttempts = 0;
    let sendBehavior: 'ok' | 'not-dispatched-cross-realm' | 'native-failed-cross-realm' | 'native-unknown-cross-realm' | 'timeout' = 'ok';
    const receivedSendPayloads: Record<string, unknown>[] = [];

    const chatDef = defineApp({
      id: 'chat-platform',
      apiVersion: 3,
      traits: {
        multiInstance: true,
        reload: 'restart',
        account: { platform: 'qq', required: true },
      },
      setup(ctx) {
        ctx.encodeMedia(asset => ({ encodedMime: asset.mimeType, size: asset.data.byteLength }));
        ctx.catalog({
          version: 'qq-v1',
          actions: [
            {
              name: 'sign_card',
              summary: 'Sign a share card',
              readOnly: true,
              inputSchema: { type: 'object', properties: { bvid: { type: 'string' } }, required: ['bvid'] },
            },
            {
              name: 'send_group_msg',
              summary: 'Send a group message',
              readOnly: false,
              inputSchema: {
                type: 'object',
                properties: {
                  group_id: { type: 'integer' },
                  text: { type: 'string' },
                  media: { type: 'object' },
                },
                required: ['group_id'],
              },
            },
            {
              name: 'ban_member',
              summary: 'Ban a group member',
              readOnly: false,
              inputSchema: { type: 'object', properties: { group_id: { type: 'integer' } }, required: ['group_id'] },
            },
          ],
          conversation: (_op, args) => args.group_id ? { type: 'group', id: String(args.group_id) } : undefined,
          execute: async (op, args) => {
            if (op === 'sign_card') {
              return { signed: `ark:${args.bvid}` };
            }
            if (op === 'send_group_msg') {
              sendAttempts++;
              receivedSendPayloads.push(args);
              if (sendBehavior === 'not-dispatched-cross-realm') {
                // Simulate a foreign esbuild bundle error with dispatched === false
                throw Object.assign(new Error('Local cooldown refused before send'), { dispatched: false });
              }
              if (sendBehavior === 'native-failed-cross-realm') {
                // Simulate a foreign esbuild bundle NativeApiError with definitelyFailed() === true
                throw Object.assign(new Error('HTTP 400 invalid group'), {
                  response: { code: 400, reason: 'invalid_group' },
                  definitelyFailed: () => true,
                });
              }
              if (sendBehavior === 'native-unknown-cross-realm') {
                // Simulate a foreign esbuild bundle NativeApiError with definitelyFailed() === false
                throw Object.assign(new Error('HTTP 504 gateway timeout'), {
                  response: { code: 504, reason: 'gateway_timeout' },
                  definitelyFailed: () => false,
                });
              }
              if (sendBehavior === 'timeout') {
                throw new DOMException('The operation timed out', 'TimeoutError');
              }
              return { message_id: `m-${sendAttempts}` };
            }
            return {};
          },
        });
      },
    });

    const mediaResolverDef = defineApp({
      id: 'gallery',
      apiVersion: 3,
      traits: { multiInstance: false, reload: 'hot' },
      setup(ctx) {
        ctx.resolveMedia(ref =>
          ref === 'drawing:test-1'
            ? { data: Buffer.from([1, 2, 3, 4]), mimeType: 'image/png', filename: 'art.png' }
            : undefined,
        );
      },
    });

    let directActionMode: 'not-dispatched' | 'native-failed' | 'native-unknown' | 'error' | 'ok' = 'ok';
    let directAttempts = 0;

    const socialDef = defineApp({
      id: 'bilibili',
      apiVersion: 3,
      traits: { multiInstance: true, reload: 'hot' },
      setup(ctx) {
        ctx.tool({
          name: 'inspect',
          description: 'Inspect peer apps and query card',
          parameters: { type: 'object', properties: {} },
          readOnly: true,
          execute: async (_args, call) => {
            const allApps = call.apps.list();
            const qqApps = call.apps.list({ platform: 'qq' });
            const canSend = call.apps.allowed('qq_main', 'send_group_msg');
            const canBan = call.apps.allowed('qq_main', 'ban_member');
            const card = await call.apps.query('qq_main', 'sign_card', { bvid: 'BV1xx' });
            return { allApps, qqApps, canSend, canBan, card };
          },
        });
        ctx.tool({
          name: 'share',
          description: 'Share a video via call.apps.perform',
          parameters: {
            type: 'object',
            properties: {
              bvid: { type: 'string' },
              group_id: { type: 'integer' },
              op: { type: 'string' },
            },
            required: ['bvid', 'group_id'],
          },
          chatTarget: args => ({ instance: 'qq_main', type: 'group', id: String(args.group_id) }),
          execute: async (args, call) => {
            const targetOp = args.op ?? 'send_group_msg';
            return call.apps.perform('share_video', { bvid: args.bvid, group_id: args.group_id }, async dispatch => {
              const card = await call.apps.query('qq_main', 'sign_card', { bvid: args.bvid }) as { signed: string };
              return dispatch('qq_main', targetOp, {
                group_id: args.group_id,
                text: card.signed,
                media: 'drawing:test-1',
              });
            });
          },
        });
        ctx.tool({
          name: 'direct_send',
          description: 'Send directly via call.apps.action',
          parameters: { type: 'object', properties: { group_id: { type: 'integer' }, text: { type: 'string' } } },
          execute: async (args, call) => call.apps.action('qq_main', 'send_group_msg', {
            group_id: args.group_id,
            text: args.text,
            media: 'drawing:test-1',
          }),
        });
        ctx.tool({
          name: 'like',
          description: 'Like via call.action',
          parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
          execute: async (args, call) => call.action('like', { id: args.id }, async () => {
            directAttempts++;
            if (directActionMode === 'not-dispatched') throw new ActionNotDispatchedError('Rate limit before HTTP');
            if (directActionMode === 'native-failed') throw new NativeApiError({ code: -400 }, 'Bad request', 'failed');
            if (directActionMode === 'native-unknown') throw new NativeApiError({ code: -500 }, 'Server error', 'unknown');
            if (directActionMode === 'error') throw new Error('ECONNRESET');
            return { liked: args.id };
          }),
        });
      },
    });

    const host = new AppHost();
    const qq = await createAppInstance({
      definition: chatDef,
      instanceId: 'qq_main',
      account: { platform: 'qq', accountId: '900' },
      permissions: { allow: '*', deny: ['ban_member'] },
      settings: {},
      directory: dir,
      dataDirectory: join(dir, 'data', 'qq_main'),
      store,
      credential: () => undefined,
      host,
    });
    const gallery = await createAppInstance({
      definition: mediaResolverDef,
      instanceId: 'gallery',
      settings: {},
      directory: dir,
      dataDirectory: join(dir, 'data', 'gallery'),
      store,
      credential: () => undefined,
      host,
    });
    const bili = await createAppInstance({
      definition: socialDef,
      instanceId: 'bili_main',
      settings: {},
      directory: dir,
      dataDirectory: join(dir, 'data', 'bili_main'),
      store,
      credential: () => undefined,
      host,
    });
    await qq.start();
    await gallery.start();
    await bili.start();
    host.install([qq, gallery, bili]);

    const thought = makeThought(store);
    const runtime = new ToolRuntime(makeBaseConfig(), store, () => thought, host);
    const boundTools = host.bind(runtime)([]);
    const invoke = async (name: string, args: Record<string, unknown> = {}) => {
      const tool = boundTools.find(t => t.name === name)!;
      assert.ok(tool, `Expected tool ${name} to exist`);
      const res = await tool.execute('call', args);
      return JSON.parse((res.content[0] as { text: string }).text);
    };

    // Cross-realm helper unit checks
    assert.equal(isActionNotDispatched(Object.assign(new Error('x'), { dispatched: false })), true);
    assert.equal(isNativeApiError(Object.assign(new Error('x'), { response: {}, definitelyFailed: () => true })), true);
    assert.equal(definitelyFailed(Object.assign(new Error('x'), { dispatched: false })), true);
    assert.equal(definitelyFailed(new Error('network drop')), false);

    // 1) call.apps.list / allowed / query
    const inspected = await invoke('bili_main__inspect');
    assert.equal(inspected.qqApps.length, 1);
    assert.equal(inspected.qqApps[0].instanceId, 'qq_main');
    assert.equal(inspected.canSend, true);
    assert.equal(inspected.canBan, false);
    assert.deepEqual(inspected.card, { signed: 'ark:BV1xx' });

    // Refusing query on mutating operation
    await assert.rejects(
      () => host.queryOperation('qq_main', 'send_group_msg', { group_id: 100 }, runtime, new AbortController().signal),
      err => isActionNotDispatched(err) && /not read-only/.test(err.message),
    );

    // 2) call.apps.perform failure BEFORE dispatch (denied operation) => status: 'failed'
    const deniedRes = await invoke('bili_main__share', { bvid: 'BV_DENY', group_id: 100, op: 'ban_member' });
    assert.equal(deniedRes.outcome.status, 'failed');
    assert.equal(deniedRes.reused, false);
    assert.equal(sendAttempts, 0);

    // 3) call.apps.perform cross-realm ActionNotDispatchedError => status: 'failed', retryable
    sendBehavior = 'not-dispatched-cross-realm';
    const ndRes = await invoke('bili_main__share', { bvid: 'BV_ND', group_id: 100 });
    assert.equal(ndRes.outcome.status, 'failed');
    assert.equal(ndRes.reused, false);
    assert.equal(sendAttempts, 1);

    // Retry same args after confirmed 'failed' => ALLOWED (reused: false)!
    sendBehavior = 'ok';
    const retryAfterFail = await invoke('bili_main__share', { bvid: 'BV_ND', group_id: 100 });
    assert.equal(retryAfterFail.outcome.status, 'success');
    assert.equal(retryAfterFail.reused, false);
    assert.equal(sendAttempts, 2);
    // Media ref was resolved via gallery + encoded via qq_main's encodeMedia!
    assert.deepEqual(receivedSendPayloads.at(-1)?.media, { encodedMime: 'image/png', size: 4 });
    // Stored ledger action retains stable conversation reference
    assert.equal(store.actionById(retryAfterFail.outcome.id)?.conversation, 'qq:900:group:100');

    // 4) Cross-realm NativeApiError with definitelyFailed() === true => 'failed' with preserved response
    sendBehavior = 'native-failed-cross-realm';
    const nfRes = await invoke('bili_main__share', { bvid: 'BV_NF', group_id: 100 });
    assert.equal(nfRes.outcome.status, 'failed');
    assert.deepEqual(nfRes.outcome.result, { code: 400, reason: 'invalid_group' });

    // 5) Cross-realm NativeApiError with definitelyFailed() === false => 'unknown' & deduped!
    sendBehavior = 'native-unknown-cross-realm';
    const nuRes = await invoke('bili_main__share', { bvid: 'BV_NU', group_id: 100 });
    assert.equal(nuRes.outcome.status, 'unknown');
    assert.deepEqual(nuRes.outcome.result, { code: 504, reason: 'gateway_timeout' });
    const countBeforeRepeat = sendAttempts;
    const nuRepeat = await invoke('bili_main__share', { bvid: 'BV_NU', group_id: 100 });
    assert.equal(nuRepeat.outcome.status, 'unknown');
    assert.equal(nuRepeat.reused, true);
    assert.equal(sendAttempts, countBeforeRepeat, 'must NOT re-dispatch after unknown outcome (ADR-0008)');

    // 6) Timeout after dispatch => 'unknown' & deduped!
    sendBehavior = 'timeout';
    const toRes = await invoke('bili_main__share', { bvid: 'BV_TO', group_id: 100 });
    assert.equal(toRes.outcome.status, 'unknown');
    const countBeforeTimeoutRepeat = sendAttempts;
    const toRepeat = await invoke('bili_main__share', { bvid: 'BV_TO', group_id: 100 });
    assert.equal(toRepeat.outcome.status, 'unknown');
    assert.equal(toRepeat.reused, true);
    assert.equal(sendAttempts, countBeforeTimeoutRepeat);

    // 7) call.apps.action with media resolution & stable stored args
    sendBehavior = 'ok';
    const directRes = await invoke('bili_main__direct_send', { group_id: 100, text: 'hello' });
    assert.equal(directRes.outcome.status, 'success');
    assert.deepEqual(receivedSendPayloads.at(-1)?.media, { encodedMime: 'image/png', size: 4 });
    // Stored action keeps the compact ref 'drawing:test-1', not the encoded binary!
    assert.equal(store.actionById(directRes.outcome.id)?.args.media, 'drawing:test-1');

    // 8) call.action direct ADR-0008 classification (failed vs unknown & dedupe)
    directActionMode = 'not-dispatched';
    assert.equal((await invoke('bili_main__like', { id: 'vid1' })).outcome.status, 'failed');
    directActionMode = 'native-failed';
    const lnf = await invoke('bili_main__like', { id: 'vid1' });
    assert.equal(lnf.outcome.status, 'failed');
    assert.deepEqual(lnf.outcome.result, { code: -400 });
    directActionMode = 'error';
    const lerr = await invoke('bili_main__like', { id: 'vid1' });
    assert.equal(lerr.outcome.status, 'unknown');
    const attemptsBefore = directAttempts;
    const lerrRepeat = await invoke('bili_main__like', { id: 'vid1' });
    assert.equal(lerrRepeat.outcome.status, 'unknown');
    assert.equal(lerrRepeat.reused, true);
    assert.equal(directAttempts, attemptsBefore);

    await host.stop();
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// 9. ADR-0029 multimodal media, images, publish, display, recordFormatter & scoped storage
// ============================================================================

test('AppHost preserves ADR-0029 media/image hooks, scoped storage, publish, display projection, and recordFormatter', async () => {
  const dir = makeTempDir();
  const store = new Store(':memory:');
  try {
    let publishRef: ((ev: any) => void) | undefined;
    let storageRef: { get: any; set: any } | undefined;

    const appDef = defineApp({
      id: 'social-demo',
      apiVersion: 3,
      traits: {
        multiInstance: true,
        reload: 'hot',
        account: { platform: 'demo', required: true },
      },
      setup(ctx) {
        storageRef = ctx.storage;
        ctx.onStart(() => {
          publishRef = ev => ctx.publish(ev);
          ctx.storage.set('cursor', 42);
        });
        ctx.catalog({
          version: 'demo-v1',
          actions: [
            { name: 'send', readOnly: false, inputSchema: { type: 'object', properties: { text: { type: 'string' } } } },
          ],
          execute: async () => ({ ok: true }),
        });
        ctx.images(event => [{
          label: `Photo from ${event.id}`,
          load: async () => ({ data: new Uint8Array([0x89, 0x50]), mimeType: 'image/png' }),
        }]);
        ctx.media(() => [{
          kind: 'video',
          seconds: 12,
          locate: async () => ({ url: 'https://cdn.example.com/clip.mp4', mimeType: 'video/mp4', seconds: 12 }),
        }]);
        ctx.display({
          event: ev => ({ sender: 'Alice', message: { direction: 'incoming', parts: [{ kind: 'text', text: ev.text }] } }),
          action: (op, args) => ({ message: { direction: 'outgoing', parts: [{ kind: 'text', text: `${op}:${String(args.text ?? '')}` }] } }),
        });
        ctx.recordFormatter({
          platform: 'demo',
          create: () => ({
            heading: () => 'Demo Chat',
            title: () => 'Demo',
            legend: () => '',
            render: () => ({ lines: [] }),
          }),
        });
      },
    });

    const host = new AppHost();
    const inst = await createAppInstance({
      definition: appDef,
      instanceId: 'demo_main',
      account: { platform: 'demo', accountId: '777' },
      settings: {},
      directory: dir,
      dataDirectory: join(dir, 'data', 'demo_main'),
      store,
      credential: () => undefined,
      host,
    });
    await inst.start();
    host.install([inst]);

    // Scoped storage stored under `app:<instanceId>:*`
    assert.equal(storageRef!.get('cursor'), 42);
    assert.equal(store.setting('app:demo_main:cursor'), 42);

    // Publish canonical platform event + app-scoped observation event
    publishRef!({
      key: 'msg-1',
      kind: 'message',
      text: 'Hello demo!',
      payload: { raw: 1 },
      conversation: { type: 'channel', id: 'ch-1' },
      actor: 'user-9',
      actorName: 'Alice',
      messageId: 'm1',
    });
    publishRef!({
      key: 'obs-1',
      kind: 'digest',
      text: 'Background digest ready',
      origin: 'self',
      data: { count: 3 },
    });

    const events = store.db.prepare('SELECT id FROM events ORDER BY rowid').all().map(r => store.event(String(r.id))!);
    const chatEvent = events.find(e => e.kind === 'message')!;
    const obsEvent = events.find(e => e.kind === 'app:demo_main:digest')!;
    assert.ok(chatEvent);
    assert.ok(obsEvent);
    assert.equal(chatEvent.source?.conversation, 'demo:777:channel:ch-1');
    assert.equal(chatEvent.source?.actor, 'demo:user:user-9');

    // Images & ADR-0029 media hooks scoped to instance events
    const images = host.images(chatEvent);
    assert.equal(images.length, 1);
    const loadedImg = await images[0]!.load();
    assert.ok(Buffer.isBuffer(loadedImg?.data));
    assert.equal(loadedImg?.mimeType, 'image/png');

    const mediaList = host.media(chatEvent);
    assert.equal(mediaList.length, 1);
    assert.equal(mediaList[0]!.kind, 'video');
    const located = await mediaList[0]!.locate!();
    assert.equal(located.url, 'https://cdn.example.com/clip.mp4');

    // Display projectors and record formatters exposed cleanly
    const projectedEvent = projectEventDisplay(chatEvent, host.displayProjectors());
    assert.equal(projectedEvent.sender, 'Alice');
    assert.equal(projectedEvent.message?.parts[0]?.text, 'Hello demo!');

    const projectedAction = projectActionDisplay(
      { id: 'a1', key: 'k1', fingerprint: 'f1', kind: 'demo_main__send', args: { text: 'hi' }, sources: [], status: 'success', result: {}, createdAt: 0 },
      host.displayProjectors(),
    );
    assert.equal(projectedAction.message?.parts[0]?.text, 'send:hi');
    assert.equal(host.recordFormatters().length, 1);
    assert.equal(host.recordFormatters()[0]?.platform, 'demo');

    // After stop, media locate & image load refuse execution cleanly
    await host.stop();
    await assert.rejects(async () => await mediaList[0]!.locate!(), /not active/);
    await assert.rejects(async () => await images[0]!.load(), /not active/);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('hot reload drains in-flight background work and stops old every() timers cleanly', async () => {
  const dir = makeTempDir();
  const store = new Store(':memory:');
  try {
    let bgStarted = deferred<void>();
    let releaseBg = deferred<void>();
    let bgFinished = false;
    let swapStartedAt = 0;
    let bgFinishedAt = 0;
    let timerTicksV1 = 0;
    let generation = 1;

    const workerApp: BuiltinAppRegistration = {
      manifest: { id: 'bg-worker', apiVersion: 3, traits: { multiInstance: false, reload: 'hot' } },
      definition: () => defineApp({
        id: 'bg-worker',
        apiVersion: 3,
        contextVersion: `gen-${generation}`,
        setup(ctx) {
          const gen = generation;
          ctx.every(100, () => {
            if (gen === 1) timerTicksV1++;
          });
          ctx.onStart(() => {
            if (gen === 1) {
              ctx.background(async () => {
                bgStarted.resolve();
                await releaseBg.promise;
                bgFinished = true;
                bgFinishedAt = Date.now();
              });
            } else {
              swapStartedAt = Date.now();
            }
          });
        },
      }),
    };

    const registry = new AppRegistry({ builtins: [workerApp] });
    const host = new AppHost();
    const cfg: AppsRuntimeConfig = {
      appsDirectory: join(dir, 'apps'),
      appsDataDirectory: join(dir, 'data'),
      appReloadTimeoutMs: 5000,
      apps: { 'bg-worker': true },
    };
    const manager = new AppManager({ config: cfg, registry, host, store });
    await manager.start();
    await bgStarted.promise;

    // Trigger hot reload while background task is in flight
    generation = 2;
    const reloadPromise = manager.reload('bg-worker');
    await delay(50);
    // Still waiting for background task to drain; gen 2 has NOT started yet
    assert.equal(bgFinished, false);
    assert.equal(swapStartedAt, 0);

    // Release background task -> reload drains and swaps to gen 2
    releaseBg.resolve();
    const res = await reloadPromise;
    assert.equal(res.status, 'done');
    assert.equal(bgFinished, true);
    assert.ok(swapStartedAt >= bgFinishedAt, 'new instance starts only after old background task drains');

    // Verify gen-1 every() timer no longer increments after reload
    const ticksAfterReload = timerTicksV1;
    await delay(160);
    assert.equal(timerTicksV1, ticksAfterReload);

    await manager.stop();
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('loadAppManifestFromDir and loadAppCatalogFromDir reject missing explicit catalogFile, "./" segments, and symlinked parent directories', () => {
  const dir = makeTempDir();
  try {
    const appDir = join(dir, 'sample');
    const outsideDir = join(dir, 'outside');
    mkdirSync(appDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(join(outsideDir, 'catalog.json'), JSON.stringify({ actions: [] }));
    writeFileSync(join(appDir, 'app.json'), JSON.stringify({
      id: 'sample',
      apiVersion: 3,
      catalogFile: 'catalog.json',
    }));
    const manifest = loadAppManifestFromDir(appDir, 'sample');
    assert.equal(manifest.id, 'sample');
    assert.throws(() => loadAppCatalogFromDir(appDir, manifest), /ENOENT/);

    // Reject non-canonical "./catalog.json"
    assert.throws(() => loadAppCatalogFromDir(appDir, { catalogFile: './catalog.json' }), /canonical relative path/);

    // Reject intermediate symlinked parent directory escaping appDir
    symlinkSync(outsideDir, join(appDir, 'sub'));
    assert.throws(() => loadAppCatalogFromDir(appDir, { catalogFile: 'sub/catalog.json' }), /symbolic links/);

    // Verify AppRegistry isolates symlinked catalogFile traversal as a diagnostic
    const appsDir = join(dir, 'apps');
    const escapedApp = join(appsDir, 'sym-cat');
    mkdirSync(escapedApp, { recursive: true });
    writeFileSync(join(escapedApp, 'app.json'), JSON.stringify({
      id: 'sym-cat',
      apiVersion: 3,
      catalogFile: 'linked/catalog.json',
    }));
    symlinkSync(outsideDir, join(escapedApp, 'linked'));
    const registry = new AppRegistry({ appsDirectory: appsDir });
    assert.match(registry.error('sym-cat') ?? '', /symbolic links/);
    assert.throws(() => registry.catalog('sym-cat'), /symbolic links/);

    // Without explicit catalogFile, absent catalog.json returns empty cleanly
    assert.deepEqual(loadAppCatalogFromDir(appDir, {}), {});
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('removing a failed non-essential instance clears its stale error via reload(id) or reload("all")', async () => {
  const dir = makeTempDir();
  const store = new Store(':memory:');
  try {
    const flakyA: BuiltinAppRegistration = {
      manifest: { id: 'flaky-a', apiVersion: 3, traits: { multiInstance: false, reload: 'hot' } },
      definition: defineApp({
        id: 'flaky-a',
        apiVersion: 3,
        setup(ctx) { ctx.onStart(() => { throw new Error('flaky-a down'); }); },
      }),
    };
    const flakyB: BuiltinAppRegistration = {
      manifest: { id: 'flaky-b', apiVersion: 3, traits: { multiInstance: false, reload: 'hot' } },
      definition: defineApp({
        id: 'flaky-b',
        apiVersion: 3,
        setup(ctx) { ctx.onStart(() => { throw new Error('flaky-b down'); }); },
      }),
    };
    const okApp: BuiltinAppRegistration = {
      manifest: { id: 'steady', apiVersion: 3, traits: { multiInstance: false, reload: 'hot' } },
      definition: defineApp({ id: 'steady', apiVersion: 3, setup() {} }),
    };

    const registry = new AppRegistry({ builtins: [flakyA, flakyB, okApp] });
    const host = new AppHost();
    let saved: AppsRuntimeConfig = {
      appsDirectory: join(dir, 'apps'),
      appsDataDirectory: join(dir, 'data'),
      appReloadTimeoutMs: 5000,
      apps: { 'flaky-a': true, 'flaky-b': true, steady: true },
    };
    const manager = new AppManager({
      config: structuredClone(saved),
      registry,
      host,
      store,
      readConfig: () => structuredClone(saved),
    });
    try {
      await manager.start();
      assert.equal(manager.list().find(i => i.instanceId === 'flaky-a')?.state, 'failed');
      assert.equal(manager.list().find(i => i.instanceId === 'flaky-b')?.state, 'failed');

      // Remove flaky-a and clear via targeted reload('flaky-a')
      saved = structuredClone(saved);
      delete saved.apps['flaky-a'];
      const resA = await manager.reload('flaky-a');
      assert.equal(resA.status, 'done');
      assert.equal(manager.list().find(i => i.instanceId === 'flaky-a'), undefined);
      assert.equal(manager.list().find(i => i.instanceId === 'flaky-b')?.state, 'failed');

      // Remove flaky-b and clear via reload('all')
      saved = structuredClone(saved);
      delete saved.apps['flaky-b'];
      const resAll = await manager.reload('all');
      assert.equal(resAll.status, 'done');
      assert.equal(manager.list().find(i => i.instanceId === 'flaky-b'), undefined);
      assert.deepEqual(manager.list().map(i => i.instanceId), ['steady']);
    } finally {
      await manager.stop();
    }
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('buggy catalog.conversation() callback is caught defensively in chatTarget without breaking call.apps.action', async () => {
  const dir = makeTempDir();
  const store = new Store(':memory:');
  try {
    const buggyChat = defineApp({
      id: 'buggy-chat',
      apiVersion: 3,
      traits: {
        multiInstance: true,
        reload: 'hot',
        account: { platform: 'buggy', required: true },
      },
      setup(ctx) {
        ctx.catalog({
          version: 'buggy-v1',
          actions: [
            { name: 'send', readOnly: false, inputSchema: { type: 'object', properties: { text: { type: 'string' } } } },
          ],
          conversation: () => { throw new Error('buggy conversation resolver'); },
          execute: async (_op, args) => ({ sent: args.text }),
        });
      },
    });
    const host = new AppHost();
    const inst = await createAppInstance({
      definition: buggyChat,
      instanceId: 'buggy_main',
      account: { platform: 'buggy', accountId: '1' },
      settings: {},
      directory: dir,
      dataDirectory: join(dir, 'data', 'buggy_main'),
      store,
      credential: () => undefined,
      host,
    });
    await inst.start();
    host.install([inst]);

    // chatTarget catches the exception, logs app_log, and returns undefined
    assert.equal(host.chatTarget('buggy_main__send', { text: 'hi' }), undefined);
    assert.ok(store.logs(20).some(l => l.kind === 'app_log' && /buggy conversation resolver/.test(String((l.data as any).message))));

    // executeActionOperation still succeeds cleanly without crashing
    const thought = makeThought(store);
    const runtime = new ToolRuntime(makeBaseConfig(), store, () => thought, host);
    const res = await host.executeActionOperation('buggy_main', 'send', { text: 'hi' }, runtime, new AbortController().signal);
    assert.equal(res.outcome.status, 'success');
    assert.deepEqual(res.outcome.result, { sent: 'hi' });

    await host.stop();
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('AppContext exposes per-instance tokenEnv for multi-instance and singleton apps', async () => {
  const dir = makeTempDir();
  const store = new Store(':memory:');
  try {
    const seen = new Map<string, { tokenEnv: string | undefined; secret: string | undefined }>();

    const discordApp: BuiltinAppRegistration = {
      manifest: {
        id: 'discord',
        apiVersion: 3,
        traits: {
          multiInstance: true,
          reload: 'restart',
          account: {
            platform: 'discord',
            accountIdPattern: '^[0-9]{17,20}$',
            required: true,
            defaultTokenEnv: 'DISCORD_TOKEN',
          },
        },
      },
      definition: defineApp({
        id: 'discord',
        apiVersion: 3,
        traits: {
          multiInstance: true,
          reload: 'restart',
          account: {
            platform: 'discord',
            accountIdPattern: '^[0-9]{17,20}$',
            required: true,
            defaultTokenEnv: 'DISCORD_TOKEN',
          },
        },
        setup(ctx) {
          seen.set(ctx.instanceId, {
            tokenEnv: ctx.tokenEnv,
            secret: ctx.tokenEnv ? ctx.credential(ctx.tokenEnv) : undefined,
          });
        },
      }),
    };

    const drawingApp: BuiltinAppRegistration = {
      manifest: {
        id: 'drawing',
        apiVersion: 3,
        traits: { multiInstance: false, reload: 'hot' },
      },
      definition: defineApp({
        id: 'drawing',
        apiVersion: 3,
        traits: { multiInstance: false, reload: 'hot' },
        setup(ctx) {
          seen.set(ctx.instanceId, {
            tokenEnv: ctx.tokenEnv,
            secret: ctx.tokenEnv ? ctx.credential(ctx.tokenEnv) : undefined,
          });
        },
      }),
    };

    const webSearchApp: BuiltinAppRegistration = {
      manifest: {
        id: 'web-search',
        apiVersion: 3,
        traits: { multiInstance: false, reload: 'hot' },
      },
      definition: defineApp({
        id: 'web-search',
        apiVersion: 3,
        traits: { multiInstance: false, reload: 'hot' },
        setup(ctx) {
          seen.set(ctx.instanceId, {
            tokenEnv: ctx.tokenEnv,
            secret: ctx.tokenEnv ? ctx.credential(ctx.tokenEnv) : undefined,
          });
        },
      }),
    };

    const secrets: Record<string, string> = {
      DISCORD_TOKEN: 'secret-discord-main',
      DISCORD_ALT_TOKEN: 'secret-discord-alt',
      DRAWING_KEY: 'secret-drawing-1',
      DRAWING_KEY_V2: 'secret-drawing-2',
    };

    const registry = new AppRegistry({ builtins: [discordApp, drawingApp, webSearchApp] });
    const host = new AppHost();
    let cfg: AppsRuntimeConfig = {
      appsDirectory: join(dir, 'apps'),
      appsDataDirectory: join(dir, 'data'),
      appReloadTimeoutMs: 5000,
      apps: {
        discord_main: { app: 'discord', accountId: '123456789012345678' },
        discord_alt: { app: 'discord', accountId: '987654321098765432', tokenEnv: 'DISCORD_ALT_TOKEN' },
        drawing: { enabled: true, tokenEnv: 'DRAWING_KEY' },
        'web-search': true,
      },
    };
    const manager = new AppManager({
      config: structuredClone(cfg),
      registry,
      host,
      store,
      credential: name => secrets[name],
      readConfig: () => structuredClone(cfg),
      readCredentials: () => name => secrets[name],
    });

    try {
      await manager.start();
      assert.deepEqual(seen.get('discord_main'), { tokenEnv: 'DISCORD_TOKEN', secret: 'secret-discord-main' });
      assert.deepEqual(seen.get('discord_alt'), { tokenEnv: 'DISCORD_ALT_TOKEN', secret: 'secret-discord-alt' });
      assert.deepEqual(seen.get('drawing'), { tokenEnv: 'DRAWING_KEY', secret: 'secret-drawing-1' });
      assert.deepEqual(seen.get('web-search'), { tokenEnv: undefined, secret: undefined });

      // Changing tokenEnv on a hot-reloadable singleton triggers pending & updates ctx.tokenEnv on reload
      cfg = structuredClone(cfg);
      cfg.apps.drawing = { enabled: true, tokenEnv: 'DRAWING_KEY_V2' };
      assert.equal(manager.list().find(i => i.instanceId === 'drawing')?.pending, true);
      const reloadRes = await manager.reload('drawing');
      assert.equal(reloadRes.status, 'done');
      assert.deepEqual(seen.get('drawing'), { tokenEnv: 'DRAWING_KEY_V2', secret: 'secret-drawing-2' });
    } finally {
      await manager.stop();
    }
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('call.attachImageData appends image blocks cleanly without leaking base64 into JSON text', async () => {
  const dir = makeTempDir();
  const store = new Store(':memory:');
  try {
    // 1x1 PNG bytes embedded inside a larger buffer to verify byteOffset/byteLength slicing
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
    const padded = new Uint8Array(pngBytes.length + 4);
    padded.set([0xde, 0xad], 0);
    padded.set(pngBytes, 2);
    padded.set([0xbe, 0xef], 2 + pngBytes.length);
    const slicedView = padded.subarray(2, 2 + pngBytes.length);
    const expectedBase64 = pngBytes.toString('base64');

    const viewerApp = defineApp({
      id: 'viewer',
      apiVersion: 3,
      traits: { multiInstance: false, reload: 'hot' },
      setup(ctx) {
        ctx.tool({
          name: 'view_drawing',
          description: 'View a local drawing image.',
          readOnly: true,
          review: true,
          parameters: {
            type: 'object',
            properties: { id: { type: 'string' } },
            required: ['id'],
          },
          execute(args, call) {
            call.attachImageData(`Your saved image ${args.id}`, { data: slicedView, mimeType: 'IMAGE/PNG' });
            return { id: args.id, title: 'Sunset' };
          },
        });
        ctx.tool({
          name: 'view_face',
          description: 'View a local face image without extra JSON.',
          readOnly: true,
          review: true,
          parameters: {
            type: 'object',
            properties: { id: { type: 'string' } },
            required: ['id'],
          },
          execute(args, call) {
            call.attachImageData(`QQ system face [${args.id}], as it looks:`, { data: pngBytes, mimeType: 'image/png' });
          },
        });
        ctx.tool({
          name: 'bad_attach',
          description: 'Attempt invalid mime type attachment.',
          readOnly: true,
          parameters: { type: 'object', properties: {} },
          execute(_args, call) {
            call.attachImageData('bad', { data: pngBytes, mimeType: 'application/octet-stream' });
            return { ok: true };
          },
        });
      },
    });

    const host = new AppHost();
    const inst = await createAppInstance({
      definition: viewerApp,
      instanceId: 'viewer',
      settings: {},
      directory: dir,
      dataDirectory: join(dir, 'data', 'viewer'),
      store,
      credential: () => undefined,
      host,
    });
    await inst.start();
    host.install([inst]);

    const thought = makeThought(store);
    const runtime = new ToolRuntime(makeBaseConfig(), store, () => thought, host);
    const tools = host.bind(runtime)([]);

    const viewDrawing = tools.find(t => t.name === 'view_drawing')!;
    const drawingRes = await viewDrawing.execute('call-1', { id: 'drawing:12345678-1234-1234-1234-1234567890ab' });
    assert.equal(drawingRes.content.length, 3);
    assert.equal(drawingRes.content[0]?.type, 'text');
    assert.deepEqual(JSON.parse((drawingRes.content[0] as { type: 'text'; text: string }).text), {
      id: 'drawing:12345678-1234-1234-1234-1234567890ab',
      title: 'Sunset',
    });
    assert.ok(!(drawingRes.content[0] as { type: 'text'; text: string }).text.includes(expectedBase64));
    assert.deepEqual(drawingRes.content[1], {
      type: 'text',
      text: 'Your saved image drawing:12345678-1234-1234-1234-1234567890ab',
    });
    assert.deepEqual(drawingRes.content[2], {
      type: 'image',
      data: expectedBase64,
      mimeType: 'image/png',
    });

    // Returning undefined with attached image emits [label, image] cleanly (no empty/undefined JSON block)
    const viewFace = tools.find(t => t.name === 'view_face')!;
    const faceRes = await viewFace.execute('call-2', { id: '14' });
    assert.deepEqual(faceRes.content, [
      { type: 'text', text: 'QQ system face [14], as it looks:' },
      { type: 'image', data: expectedBase64, mimeType: 'image/png' },
    ]);

    // Rejects non-image MIME types
    const badAttach = tools.find(t => t.name === 'bad_attach')!;
    await assert.rejects(
      () => badAttach.execute('call-3', {}),
      /image\/\* mimeType/,
    );

    await host.stop();
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('explicitly configured instances default to enabled while defaultEnabled governs unconfigured singletons', async () => {
  const dir = makeTempDir();
  const store = new Store(':memory:');
  try {
    const started: string[] = [];

    const chatApp: BuiltinAppRegistration = {
      manifest: {
        id: 'discord',
        apiVersion: 3,
        defaultEnabled: false,
        traits: {
          multiInstance: true,
          reload: 'restart',
          account: { platform: 'discord', required: true },
        },
      },
      definition: defineApp({
        id: 'discord',
        apiVersion: 3,
        defaultEnabled: false,
        traits: {
          multiInstance: true,
          reload: 'restart',
          account: { platform: 'discord', required: true },
        },
        setup(ctx) {
          ctx.onStart(() => { started.push(ctx.instanceId); });
        },
      }),
    };

    const optOutSingleton: BuiltinAppRegistration = {
      manifest: {
        id: 'drawing',
        apiVersion: 3,
        defaultEnabled: false,
        traits: { multiInstance: false, reload: 'hot' },
      },
      definition: defineApp({
        id: 'drawing',
        apiVersion: 3,
        defaultEnabled: false,
        traits: { multiInstance: false, reload: 'hot' },
        setup(ctx) {
          ctx.onStart(() => { started.push(ctx.instanceId); });
        },
      }),
    };

    const optInSingleton: BuiltinAppRegistration = {
      manifest: {
        id: 'gallery',
        apiVersion: 3,
        defaultEnabled: true,
        traits: { multiInstance: false, reload: 'hot' },
      },
      definition: defineApp({
        id: 'gallery',
        apiVersion: 3,
        defaultEnabled: true,
        traits: { multiInstance: false, reload: 'hot' },
        setup(ctx) {
          ctx.onStart(() => { started.push(ctx.instanceId); });
        },
      }),
    };

    const registry = new AppRegistry({ builtins: [chatApp, optOutSingleton, optInSingleton] });
    const host = new AppHost();
    const manager = new AppManager({
      config: {
        appsDirectory: join(dir, 'apps'),
        appsDataDirectory: join(dir, 'data'),
        appReloadTimeoutMs: 5000,
        apps: {
          // Explicitly configured defaultEnabled:false multi-instance omitting enabled -> enabled: true
          discord_main: { app: 'discord', accountId: '111' },
          // Explicitly configured with enabled: false -> disabled
          discord_off: { app: 'discord', accountId: '222', enabled: false },
          // drawing (defaultEnabled: false) omitted -> must NOT auto-enable
          // gallery (defaultEnabled: true) omitted -> MUST auto-enable
        },
      },
      registry,
      host,
      store,
    });

    try {
      await manager.start();
      const byId = new Map(manager.list().map(item => [item.instanceId, item]));
      assert.equal(byId.get('discord_main')?.state, 'running');
      assert.equal(byId.get('discord_off')?.state, 'disabled');
      assert.equal(byId.get('drawing'), undefined);
      assert.equal(byId.get('gallery')?.state, 'running');
      assert.deepEqual(started.sort(), ['discord_main', 'gallery']);
    } finally {
      await manager.stop();
    }
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
