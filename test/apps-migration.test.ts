import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  LEGACY_CONFIG_KEYS,
  hasLegacyConfigKeys,
  migrateApps,
  migrateConfigObject,
  validateMigratedConfigShape,
} from '../src/apps-migration.js';
import { Store, actionFingerprint } from '../src/store.js';

function createTempDir(prefix = 'qiuyue-apps-migration-'): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function fileMode(filePath: string): number {
  return statSync(filePath).mode & 0o777;
}

function readJson(filePath: string): Record<string, any> {
  return JSON.parse(readFileSync(filePath, 'utf8')) as Record<string, any>;
}

function dumpTable(db: DatabaseSync, tableName: string, orderBy = 'rowid'): unknown[] {
  return db.prepare(`SELECT * FROM ${tableName} ORDER BY ${orderBy}`).all();
}

function buildComplexLegacyConfig(): Record<string, any> {
  const { apps: _apps, appsDirectory: _appsDir, appsDataDirectory: _appsDataDir, appReloadTimeoutMs: _reloadMs, ...base } = JSON.parse(
    readFileSync(new URL('../config.example.json', import.meta.url), 'utf8'),
  ) as Record<string, any>;
  return {
    ...base,
    database: 'life.sqlite',
    personaFile: 'persona.md',
    adapters: [
      {
        id: 'qq_main',
        driver: 'snowluma',
        accountId: '1000000001',
        url: 'ws://127.0.0.1:3001',
        tokenEnv: 'SNOWLUMA_TOKEN',
        groups: [123456789, 987654321],
        maxStreamBytes: 32_000_000,
        tools: { allow: '*', deny: ['delete_msg'] },
        // Simulate stray cross-driver field from an older saved config.
        receive: 'polling',
      },
      {
        id: 'qq_alt',
        driver: 'snowluma',
        accountId: '1000000099',
        url: 'ws://127.0.0.1:3002',
        tokenEnv: 'SNOWLUMA_ALT_TOKEN',
        groups: [555555],
        maxStreamBytes: 16_000_000,
        tools: { allow: ['send_group_msg'], deny: [] },
      },
      {
        id: 'telegram_main',
        driver: 'telegram',
        accountId: '1000000002',
        url: 'https://api.telegram.org',
        tokenEnv: 'TELEGRAM_BOT_TOKEN',
        receive: 'polling',
        maxFileBytes: 50_000_000,
        tools: { allow: '*', deny: ['deleteMessage'] },
      },
      {
        id: 'tg_alt',
        driver: 'telegram',
        accountId: '1000000003',
        tokenEnv: 'TELEGRAM_ALT_TOKEN',
        receive: 'manual',
        maxFileBytes: 20_000_000,
      },
    ],
    plugins: {
      'qq-main-qq-stickers': false,
      'qq-main-qq-faces': true,
      'qq-main-qzone-share': false,
      'qq-main-snowluma-tools': true,
      'qq-alt-snowluma-tools': false,
      'adapter-telegram-main': true,
      'adapter-tg-alt': false,
      discord: true,
      bilibili: true,
      xiaohongshu: false,
      music: true,
      'voice-tts': true,
      searxng: true,
      'custom-feed': true,
      'custom-notes': true,
      drawing: true,
      gallery: true,
      'web-reader': true,
      'web-search': false,
    },
    extensions: {
      directory: 'plugins',
      dataDirectory: 'data/plugins',
      reloadTimeoutMs: 45_000,
      settings: {
        discord: {
          instance: 'discord_bot',
          accountId: '1234567890123456789',
          tokenEnv: 'DISCORD_BOT_TOKEN',
          apiBaseUrl: 'https://discord.com/api/v10',
          gatewayUrl: 'wss://gateway.discord.gg/?v=10&encoding=json',
          intents: 65025,
          allowGuildIds: ['987654321098765432'],
          denyTools: ['deleteGuild', 'bulkDeleteMessages'],
          maxFileBytes: 25_000_000,
        },
        bilibili: {
          accountId: '2334455',
          cookieEnv: 'BILI_MAIN_COOKIE',
          denyTools: ['like'],
          timeoutMs: 20_000,
          requestGapMs: 1500,
          requestsPerDay: 120,
          cooldownMs: 900_000,
          favoriteFolderId: 42,
        },
        xiaohongshu: {
          tokenEnv: 'XIAOHONGSHU_TOKEN',
          baseUrl: 'http://127.0.0.1:18060',
          timeoutMs: 60_000,
          requestGapMs: 3000,
          requestsPerDay: 120,
          cooldownMs: 900_000,
        },
        music: {
          country: 'JP',
          customApiBaseUrl: '',
          apiKeyEnv: 'MUSIC_API_TOKEN',
          maxResults: 10,
          timeoutMs: 20_000,
          requestGapMs: 1000,
          requestsPerDay: 200,
          cooldownMs: 900_000,
        },
        'voice-tts': {
          baseUrl: 'https://api.openai.com/v1',
          model: 'gpt-4o-mini-tts',
          voice: 'nova',
          format: 'ogg',
          speed: 1.1,
          apiKeyEnv: 'VOICE_TTS_API_KEY',
          timeoutMs: 60_000,
          requestsPerDay: 60,
          allowLocalBaseUrl: false,
        },
        searxng: {
          provider: 'tavily',
          baseUrl: 'http://127.0.0.1:8080',
          apiKeyEnv: 'SEARXNG_API_KEY',
          maxResults: 8,
          language: 'zh-CN',
          timeoutMs: 20_000,
          requestGapMs: 1000,
          requestsPerDay: 200,
          cooldownMs: 900_000,
        },
        'custom-feed': {
          tokenEnv: 'CUSTOM_FEED_TOKEN',
          endpoint: 'https://feed.example.com',
        },
        'custom-notes': {
          maxNotes: 50,
        },
      },
    },
    drawing: {
      enabled: true,
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-image-1',
      apiKeyEnv: 'DRAWING_API_KEY',
      timeoutMs: 180_000,
      dir: 'data/my-drawings',
    },
    web: {
      enabled: true,
      searchUrl: 'https://api.deepseek.com/v1/tools/search',
      searchKeyEnv: 'DEEPSEEK_API_KEY',
      timeoutMs: 15_000,
      maxBytes: 2_000_000,
    },
  };
}

function seedPopulatedStore(dbPath: string) {
  const store = new Store(dbPath);
  try {
    store.setSetting('generation', 7);
    store.setSetting('plugin:bilibili:history', [{ id: 'BV1xx411c7mD', title: 'Clouds' }]);
    store.setSetting('plugin:bilibili:requests', { day: '2026-12-01', count: 5, at: 1700000000000 });
    store.setSetting('plugin:xiaohongshu:history', [{ id: 'xhs-note-1', title: 'Tea' }]);
    store.setSetting('plugin:music:history', [{ id: 'track-1', title: 'Nocturne' }]);
    store.setSetting('plugin:voice-tts:library', [{ id: 'clip-1', format: 'ogg' }]);
    store.setSetting('plugin:searxng:requests', { day: '2026-12-01', count: 2, at: 1700000000000 });
    store.setSetting('plugin:discord:customCache', { ok: true });
    store.setSetting('plugin:qq-main-qq-stickers:recent', ['emoji-1']);
    store.setSetting('plugin:qq-main-qq-faces:cached', { count: 12 });
    store.setSetting('plugin:adapter-telegram-main:note', 'migrated-tg-note');
    store.setSetting('plugin:custom-feed:cursor', 'cur-99');
    store.setSetting('plugin:custom-notes:items', ['hello']);

    // Platform adapter cursors must stay untouched.
    store.setSetting('adapter:telegram:1000000002:offset', 424242);
    store.setSetting('adapter:telegram:1000000002:chat:555', 'group');
    store.setSetting('adapter:discord:1234567890123456789:channel:777', { type: 'channel', name: 'general' });

    const event1 = store.receive({
      key: 'qq:1000000001:group:123456789:message:101',
      kind: 'message',
      at: 1700000001000,
      text: 'Hello Qiuyue!',
      payload: { message_id: 101, message: [{ type: 'text', data: { text: 'Hello Qiuyue!' } }] },
      source: {
        platform: 'qq',
        accountId: '1000000001',
        instance: 'qq_main',
        conversation: 'qq:1000000001:group:123456789',
        conversationType: 'group',
        conversationName: 'Friends',
        actor: 'qq:user:77',
        actorName: 'Seven',
        messageId: '101',
        own: false,
        addressed: true,
        attention: 'normal',
      },
    }, true)!;

    const event2 = store.receive({
      key: 'adapter:telegram:1000000002:msg:202',
      kind: 'message',
      at: 1700000002000,
      text: 'Hi from Telegram',
      payload: { message_id: 202 },
      source: {
        platform: 'telegram',
        accountId: '1000000002',
        instance: 'telegram_main',
        conversation: 'telegram:1000000002:private:88',
        conversationType: 'private',
        actor: 'telegram:user:88',
        actorName: 'SevenTG',
        messageId: '202',
        own: false,
        addressed: true,
        attention: 'normal',
      },
    }, true)!;

    store.writeMemory(
      {
        kind: 'experience',
        title: 'Greeted in Friends',
        content: 'Seven greeted Qiuyue in the Friends group.',
        importance: 3,
        subjects: ['qq:user:77'],
        sources: [event1.id],
      },
      false,
    );

    store.linkPersons('qq:user:77', 'telegram:user:88');

    const actionArgs = { group_id: 123456789, message: 'Hi!' };
    const { action } = store.beginAction(
      'act-1',
      'qq_main__send_group_msg',
      actionArgs,
      [event1.id],
      [event1.id],
      null,
      'qq:1000000001:group:123456789',
    );
    store.finishAction(action.id, 'success', { message_id: 999 });
    assert.equal(action.fingerprint, actionFingerprint('qq_main__send_group_msg', actionArgs));

    store.db.prepare('INSERT INTO tombstones(source_key) VALUES (?)').run('forgotten-event-key');

    // Seed an active working_context checkpoint.
    store.db
      .prepare('INSERT INTO working_context(id, identity, generation, data, updated_at) VALUES (1, ?, ?, ?, ?)')
      .run(
        'legacy-identity-hash',
        7,
        JSON.stringify({ identity: 'legacy-identity-hash', generation: 7, sources: [event1.id, event2.id], messageIds: [] }),
        1700000005000,
      );
  } finally {
    store.close();
  }
}

test('end-to-end offline apps migration converts full legacy config and SQLite settings while preserving history and WAL backups', async () => {
  const dir = createTempDir();
  try {
    const configPath = join(dir, 'config.json');
    const dbPath = join(dir, 'life.sqlite');
    writeFileSync(join(dir, 'persona.md'), 'Qiuyue');

    // Place a static external `app.json` for `custom-feed` (multiInstance: true) AND a throwing `index.mjs`
    // to prove migration NEVER executes external app code (ADR-0020).
    const customFeedDir = join(dir, 'plugins', 'custom-feed');
    mkdirSync(customFeedDir, { recursive: true });
    writeFileSync(
      join(customFeedDir, 'app.json'),
      JSON.stringify({
        id: 'custom-feed',
        apiVersion: 3,
        name: 'Custom Feed',
        traits: { multiInstance: true },
      }),
    );
    writeFileSync(join(customFeedDir, 'index.mjs'), 'throw new Error("MUST NOT EXECUTE EXTERNAL CODE DURING MIGRATION");\n');

    const legacy = buildComplexLegacyConfig();
    writeFileSync(configPath, JSON.stringify(legacy, null, 2) + '\n');
    seedPopulatedStore(dbPath);

    // Snapshot every history/evidence table before migration to verify bit-for-bit preservation.
    const beforeDb = new DatabaseSync(dbPath, { readOnly: true });
    const snapshotBefore = {
      events: dumpTable(beforeDb, 'events', 'id'),
      memories: dumpTable(beforeDb, 'memories', 'id'),
      sources: dumpTable(beforeDb, 'sources', 'owner_id, source_id'),
      actions: dumpTable(beforeDb, 'actions', 'id'),
      actionTriggers: dumpTable(beforeDb, 'action_triggers', 'action_id, event_id'),
      personLinks: dumpTable(beforeDb, 'person_links', 'person_a, person_b'),
      tombstones: dumpTable(beforeDb, 'tombstones', 'source_key'),
    };
    beforeDb.close();

    let validatorCalled = 0;
    let validatedPath = '';
    const result = await migrateApps(configPath, {
      validateCandidateConfig: (candidate, candidatePath) => {
        validatorCalled++;
        validatedPath = candidatePath;
        assert.equal(dirname(candidatePath), dir);
        assert.equal(existsSync(candidatePath), true);
        assert.equal(hasLegacyConfigKeys(candidate), false);
        assert.ok(candidate.apps && typeof candidate.apps === 'object');
      },
    });

    assert.equal(result.migrated, true);
    assert.equal(validatorCalled, 1);
    assert.equal(existsSync(validatedPath), false, 'temporary candidate file must be cleaned up or renamed');
    assert.equal(existsSync(`${dbPath}.apps-migrate.lock`), false, 'exclusive lock must be released');
    assert.ok(result.configBackup && existsSync(result.configBackup));
    assert.ok(result.databaseBackup && existsSync(result.databaseBackup));
    assert.equal(fileMode(result.configBackup!), 0o600, 'config backup must be mode 0600');
    assert.equal(fileMode(result.databaseBackup!), 0o600, 'database backup must be mode 0600');

    // Verify SQLite backup passed integrity check and actually captured WAL state including pre-migration plugin:* keys.
    const backupDb = new DatabaseSync(result.databaseBackup!, { readOnly: true });
    try {
      assert.equal(backupDb.prepare('PRAGMA integrity_check').get()!.integrity_check, 'ok');
      const oldBili = backupDb.prepare("SELECT value FROM settings WHERE key='plugin:bilibili:history'").get();
      assert.deepEqual(JSON.parse(String(oldBili!.value)), [{ id: 'BV1xx411c7mD', title: 'Clouds' }]);
      assert.equal(backupDb.prepare('SELECT count(*) AS n FROM working_context').get()!.n, 1);
    } finally {
      backupDb.close();
    }

    // Verify migrated config.json contents thoroughly.
    const migrated = readJson(configPath);
    for (const legacyKey of LEGACY_CONFIG_KEYS) {
      assert.equal(Object.hasOwn(migrated, legacyKey), false, `legacy key "${legacyKey}" must be removed`);
    }
    assert.equal(migrated.appsDirectory, 'plugins');
    assert.equal(migrated.appsDataDirectory, 'data/plugins');
    assert.equal(migrated.appReloadTimeoutMs, 45_000);
    assert.ok(result.warnings.some(w => w.includes('extensions.directory') && w.includes('plugins')));
    assert.ok(result.warnings.some(w => w.includes('Telegram-only')));

    // SnowLuma main & alt
    assert.deepEqual(migrated.apps.qq_main, {
      app: 'snowluma',
      accountId: '1000000001',
      tokenEnv: 'SNOWLUMA_TOKEN',
      tools: { allow: '*', deny: ['delete_msg'] },
      settings: {
        url: 'ws://127.0.0.1:3001',
        groups: [123456789, 987654321],
        maxStreamBytes: 32_000_000,
        features: { stickers: false, faces: true, qzoneShare: false },
      },
    });
    assert.deepEqual(migrated.apps.qq_alt, {
      app: 'snowluma',
      enabled: false,
      accountId: '1000000099',
      tokenEnv: 'SNOWLUMA_ALT_TOKEN',
      tools: { allow: ['send_group_msg'], deny: [] },
      settings: {
        url: 'ws://127.0.0.1:3002',
        groups: [555555],
        maxStreamBytes: 16_000_000,
        features: { stickers: true, faces: true, qzoneShare: true },
      },
    });

    // Telegram main & alt
    assert.deepEqual(migrated.apps.telegram_main, {
      app: 'telegram',
      accountId: '1000000002',
      tokenEnv: 'TELEGRAM_BOT_TOKEN',
      tools: { allow: '*', deny: ['deleteMessage'] },
      settings: {
        url: 'https://api.telegram.org',
        receive: 'polling',
        maxFileBytes: 50_000_000,
      },
    });
    assert.deepEqual(migrated.apps.tg_alt, {
      app: 'telegram',
      enabled: false,
      accountId: '1000000003',
      tokenEnv: 'TELEGRAM_ALT_TOKEN',
      settings: {
        receive: 'manual',
        maxFileBytes: 20_000_000,
      },
    });

    // Discord promoted to built-in app with hoisted instance/accountId/tokenEnv/denyTools
    assert.deepEqual(migrated.apps.discord_bot, {
      app: 'discord',
      enabled: true,
      accountId: '1234567890123456789',
      tokenEnv: 'DISCORD_BOT_TOKEN',
      tools: { allow: '*', deny: ['deleteGuild', 'bulkDeleteMessages'] },
      settings: {
        apiBaseUrl: 'https://discord.com/api/v10',
        gatewayUrl: 'wss://gateway.discord.gg/?v=10&encoding=json',
        intents: 65025,
        allowGuildIds: ['987654321098765432'],
        maxFileBytes: 25_000_000,
      },
    });

    // Five canonical external multi-instance packages
    assert.deepEqual(migrated.apps.bili_main, {
      app: 'bilibili',
      enabled: true,
      accountId: '2334455',
      tokenEnv: 'BILI_MAIN_COOKIE',
      tools: { allow: '*', deny: ['like'] },
      settings: {
        timeoutMs: 20_000,
        requestGapMs: 1500,
        requestsPerDay: 120,
        cooldownMs: 900_000,
        favoriteFolderId: 42,
      },
    });
    assert.deepEqual(migrated.apps.xhs_main, {
      app: 'xiaohongshu',
      enabled: false,
      tokenEnv: 'XIAOHONGSHU_TOKEN',
      settings: {
        baseUrl: 'http://127.0.0.1:18060',
        timeoutMs: 60_000,
        requestGapMs: 3000,
        requestsPerDay: 120,
        cooldownMs: 900_000,
      },
    });
    assert.deepEqual(migrated.apps.music_main, {
      app: 'music',
      enabled: true,
      tokenEnv: 'MUSIC_API_TOKEN',
      settings: {
        country: 'JP',
        customApiBaseUrl: '',
        maxResults: 10,
        timeoutMs: 20_000,
        requestGapMs: 1000,
        requestsPerDay: 200,
        cooldownMs: 900_000,
      },
    });
    assert.deepEqual(migrated.apps.voice_main, {
      app: 'voice-tts',
      enabled: true,
      tokenEnv: 'VOICE_TTS_API_KEY',
      settings: {
        baseUrl: 'https://api.openai.com/v1',
        model: 'gpt-4o-mini-tts',
        voice: 'nova',
        format: 'ogg',
        speed: 1.1,
        timeoutMs: 60_000,
        requestsPerDay: 60,
        allowLocalBaseUrl: false,
      },
    });
    assert.deepEqual(migrated.apps.searxng_main, {
      app: 'searxng',
      enabled: true,
      tokenEnv: 'SEARXNG_API_KEY',
      settings: {
        provider: 'tavily',
        baseUrl: 'http://127.0.0.1:8080',
        maxResults: 8,
        language: 'zh-CN',
        timeoutMs: 20_000,
        requestGapMs: 1000,
        requestsPerDay: 200,
        cooldownMs: 900_000,
      },
    });

    // Custom multi-instance app (from static app.json) & custom singleton app
    assert.deepEqual(migrated.apps.custom_feed_main, {
      app: 'custom-feed',
      enabled: true,
      tokenEnv: 'CUSTOM_FEED_TOKEN',
      settings: { endpoint: 'https://feed.example.com' },
    });
    assert.deepEqual(migrated.apps['custom-notes'], {
      app: 'custom-notes',
      enabled: true,
      settings: { maxNotes: 50 },
    });

    // Drawing, gallery, web-reader, web-search
    assert.deepEqual(migrated.apps.drawing, {
      app: 'drawing',
      enabled: true,
      tokenEnv: 'DRAWING_API_KEY',
      settings: {
        baseUrl: 'https://api.openai.com/v1',
        model: 'gpt-image-1',
        timeoutMs: 180_000,
        dir: 'data/my-drawings',
      },
    });
    assert.equal(migrated.apps.gallery, true);
    assert.deepEqual(migrated.apps['web-reader'], {
      app: 'web-reader',
      enabled: true,
      settings: { timeoutMs: 15_000, maxBytes: 2_000_000 },
    });
    assert.deepEqual(migrated.apps['web-search'], {
      app: 'web-search',
      enabled: false,
      tokenEnv: 'DEEPSEEK_API_KEY',
      settings: {
        searchUrl: 'https://api.deepseek.com/v1/tools/search',
        timeoutMs: 15_000,
        maxBytes: 2_000_000,
      },
    });

    // Non-legacy top-level config preserved
    assert.deepEqual(migrated.model, legacy.model);
    assert.deepEqual(migrated.webui, legacy.webui);
    assert.deepEqual(migrated.policies, legacy.policies);
    assert.deepEqual(migrated.embedding, legacy.embedding);

    // Verify SQLite state after migration
    const afterDb = new DatabaseSync(dbPath, { readOnly: true });
    try {
      assert.equal(afterDb.prepare('PRAGMA user_version').get()!.user_version, 2);
      assert.equal(afterDb.prepare('PRAGMA integrity_check').get()!.integrity_check, 'ok');

      // Zero leftover `plugin:*` keys
      assert.equal(afterDb.prepare("SELECT count(*) AS n FROM settings WHERE key LIKE 'plugin:%'").get()!.n, 0);

      const getSetting = (key: string) => {
        const row = afterDb.prepare('SELECT value FROM settings WHERE key=?').get(key);
        return row ? JSON.parse(String(row.value)) : undefined;
      };
      assert.deepEqual(getSetting('app:bili_main:history'), [{ id: 'BV1xx411c7mD', title: 'Clouds' }]);
      assert.deepEqual(getSetting('app:bili_main:requests'), { day: '2026-12-01', count: 5, at: 1700000000000 });
      assert.deepEqual(getSetting('app:xhs_main:history'), [{ id: 'xhs-note-1', title: 'Tea' }]);
      assert.deepEqual(getSetting('app:music_main:history'), [{ id: 'track-1', title: 'Nocturne' }]);
      assert.deepEqual(getSetting('app:voice_main:library'), [{ id: 'clip-1', format: 'ogg' }]);
      assert.deepEqual(getSetting('app:searxng_main:requests'), { day: '2026-12-01', count: 2, at: 1700000000000 });
      assert.deepEqual(getSetting('app:discord_bot:customCache'), { ok: true });
      assert.deepEqual(getSetting('app:qq_main:recent'), ['emoji-1']);
      assert.deepEqual(getSetting('app:qq_main:cached'), { count: 12 });
      assert.equal(getSetting('app:telegram_main:note'), 'migrated-tg-note');
      assert.equal(getSetting('app:custom_feed_main:cursor'), 'cur-99');
      assert.deepEqual(getSetting('app:custom-notes:items'), ['hello']);

      // Adapter cursors 100% untouched
      assert.equal(getSetting('adapter:telegram:1000000002:offset'), 424242);
      assert.equal(getSetting('adapter:telegram:1000000002:chat:555'), 'group');
      assert.deepEqual(getSetting('adapter:discord:1234567890123456789:channel:777'), { type: 'channel', name: 'general' });

      // working_context archived into context_records and cleared; generation bumped
      assert.equal(result.archivedWorkingContextCount, 1);
      assert.equal(afterDb.prepare('SELECT count(*) AS n FROM working_context').get()!.n, 0);
      assert.equal(
        afterDb.prepare("SELECT count(*) AS n FROM context_records WHERE message LIKE '%Archived pre-apps-migration working context%'").get()!.n,
        1,
      );
      assert.equal(getSetting('generation'), 8);

      // All history / evidence tables preserved bit-for-bit
      assert.deepEqual(dumpTable(afterDb, 'events', 'id'), snapshotBefore.events);
      assert.deepEqual(dumpTable(afterDb, 'memories', 'id'), snapshotBefore.memories);
      assert.deepEqual(dumpTable(afterDb, 'sources', 'owner_id, source_id'), snapshotBefore.sources);
      assert.deepEqual(dumpTable(afterDb, 'actions', 'id'), snapshotBefore.actions);
      assert.deepEqual(dumpTable(afterDb, 'action_triggers', 'action_id, event_id'), snapshotBefore.actionTriggers);
      assert.deepEqual(dumpTable(afterDb, 'person_links', 'person_a, person_b'), snapshotBefore.personLinks);
      assert.deepEqual(dumpTable(afterDb, 'tombstones', 'source_key'), snapshotBefore.tombstones);
    } finally {
      afterDb.close();
    }

    // Simulate a new post-migration working_context written by the new daemon before running a second time.
    const postDb = new DatabaseSync(dbPath);
    try {
      postDb
        .prepare('INSERT INTO working_context(id, identity, generation, data, updated_at) VALUES (1, ?, ?, ?, ?)')
        .run('new-app-identity', 8, JSON.stringify({ messageIds: [] }), 1700000099000);
    } finally {
      postDb.close();
    }

    // Verify idempotency: second run does NOT modify config, SQLite, or create additional backups!
    const filesBeforeSecondRun = readdirSync(dir).sort();
    const configTextBeforeSecondRun = readFileSync(configPath, 'utf8');
    const secondResult = await migrateApps(configPath);
    assert.equal(secondResult.migrated, false);
    assert.equal(secondResult.configBackup, undefined);
    assert.equal(secondResult.databaseBackup, undefined);
    assert.equal(secondResult.archivedWorkingContextCount, 0);
    assert.equal(readFileSync(configPath, 'utf8'), configTextBeforeSecondRun);
    assert.deepEqual(readdirSync(dir).sort(), filesBeforeSecondRun, 'idempotent re-run must create zero new backup files');

    const checkPostDb = new DatabaseSync(dbPath, { readOnly: true });
    try {
      assert.equal(checkPostDb.prepare('SELECT count(*) AS n FROM working_context').get()!.n, 1, 'idempotent re-run must preserve post-migration working_context');
    } finally {
      checkPostDb.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('active daemon lease blocks migration cleanly without mutating files or creating backups; stale lease succeeds', async () => {
  const dir = createTempDir();
  try {
    const configPath = join(dir, 'config.json');
    const dbPath = join(dir, 'life.sqlite');
    const legacy = buildComplexLegacyConfig();
    const originalConfigText = JSON.stringify(legacy, null, 2) + '\n';
    writeFileSync(configPath, originalConfigText);
    seedPopulatedStore(dbPath);

    // Acquire a real daemon lease via Store.acquireDaemon() (holds current live PID).
    const store = new Store(dbPath);
    const releaseDaemon = store.acquireDaemon();
    try {
      await assert.rejects(() => migrateApps(configPath), /Stop the daemon/);

      // Config, DB, backups, and lock file must all be clean.
      assert.equal(readFileSync(configPath, 'utf8'), originalConfigText);
      assert.equal(existsSync(`${dbPath}.apps-migrate.lock`), false);
      const backups = readdirSync(dir).filter(name => name.includes('.pre-apps-migration.'));
      assert.deepEqual(backups, []);
      assert.deepEqual(store.setting('plugin:bilibili:history'), [{ id: 'BV1xx411c7mD', title: 'Clouds' }]);
      assert.equal(store.db.prepare('SELECT count(*) AS n FROM working_context').get()!.n, 1);

      // Corrupted daemon lease must also be refused.
      store.db.prepare("UPDATE settings SET value='not-json' WHERE key='daemon'").run();
      await assert.rejects(() => migrateApps(configPath), /Invalid daemon lease/);

      store.setSetting('daemon', { pid: -1 });
      await assert.rejects(() => migrateApps(configPath), /Invalid daemon lease/);

      // Stale daemon lease (non-existent PID returning ESRCH) should allow migration to proceed.
      store.setSetting('daemon', { pid: 2147483000, owner: 'stale-owner' });
    } finally {
      releaseDaemon();
      store.close();
    }

    // Re-seed stale lease since releaseDaemon removed it only if owner matched (it didn't, owner was 'stale-owner').
    const result = await migrateApps(configPath);
    assert.equal(result.migrated, true);
    assert.equal(hasLegacyConfigKeys(readJson(configPath)), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('exclusive lock file and concurrent identity migration lock block migration safely', async () => {
  const dir = createTempDir();
  try {
    const configPath = join(dir, 'config.json');
    const dbPath = join(dir, 'life.sqlite');
    const legacy = buildComplexLegacyConfig();
    const originalConfigText = JSON.stringify(legacy, null, 2) + '\n';
    writeFileSync(configPath, originalConfigText);
    seedPopulatedStore(dbPath);

    const appsLockPath = `${dbPath}.apps-migrate.lock`;
    writeFileSync(appsLockPath, 'other-process');
    await assert.rejects(() => migrateApps(configPath), /EEXIST/);
    assert.equal(existsSync(appsLockPath), true, 'must not remove lock owned by another process');
    assert.equal(readFileSync(configPath, 'utf8'), originalConfigText);
    rmSync(appsLockPath);

    const identitiesLockPath = `${dbPath}.identities.lock`;
    writeFileSync(identitiesLockPath, 'identities-in-progress');
    await assert.rejects(() => migrateApps(configPath), /Identity migration is in progress/);
    assert.equal(existsSync(identitiesLockPath), true);
    assert.equal(readFileSync(configPath, 'utf8'), originalConfigText);
    rmSync(identitiesLockPath);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('rollback safety: when validateCandidateConfig throws, SQLite transaction rolls back and config.json stays untouched', async () => {
  const dir = createTempDir();
  try {
    const configPath = join(dir, 'config.json');
    const dbPath = join(dir, 'life.sqlite');
    const legacy = buildComplexLegacyConfig();
    const originalConfigText = JSON.stringify(legacy, null, 2) + '\n';
    writeFileSync(configPath, originalConfigText);
    seedPopulatedStore(dbPath);

    await assert.rejects(
      () =>
        migrateApps(configPath, {
          validateCandidateConfig: async (candidate, tempPath) => {
            assert.equal(existsSync(tempPath), true);
            assert.equal(hasLegacyConfigKeys(candidate), false);
            throw new Error('simulated candidate config rejection');
          },
        }),
      /simulated candidate config rejection/,
    );

    // config.json must be byte-for-byte untouched
    assert.equal(readFileSync(configPath, 'utf8'), originalConfigText);
    // lock file and temporary candidate file must be cleaned up
    assert.equal(existsSync(`${dbPath}.apps-migrate.lock`), false);
    const tmpFiles = readdirSync(dir).filter(name => name.endsWith('.tmp'));
    assert.deepEqual(tmpFiles, []);

    // SQLite must have rolled back every single change
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      assert.equal(db.prepare('PRAGMA user_version').get()!.user_version, 2);
      assert.equal(db.prepare("SELECT count(*) AS n FROM settings WHERE key LIKE 'app:%'").get()!.n, 0);
      assert.deepEqual(
        JSON.parse(String(db.prepare("SELECT value FROM settings WHERE key='plugin:bilibili:history'").get()!.value)),
        [{ id: 'BV1xx411c7mD', title: 'Clouds' }],
      );
      assert.equal(db.prepare('SELECT count(*) AS n FROM working_context').get()!.n, 1);
      assert.equal(db.prepare('SELECT count(*) AS n FROM context_records').get()!.n, 0);
      assert.equal(JSON.parse(String(db.prepare("SELECT value FROM settings WHERE key='generation'").get()!.value)), 7);
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('pre-existing app:* keys are never overwritten and colliding SnowLuma companion keys are disambiguated cleanly', async () => {
  const dir = createTempDir();
  try {
    const configPath = join(dir, 'config.json');
    const dbPath = join(dir, 'life.sqlite');
    writeFileSync(
      configPath,
      JSON.stringify(
        {
          database: 'life.sqlite',
          adapters: [{ id: 'qq_main', driver: 'snowluma', accountId: '1000000001' }],
          plugins: { bilibili: true },
        },
        null,
        2,
      ) + '\n',
    );

    const store = new Store(dbPath);
    try {
      store.setSetting('app:bili_main:history', ['already-migrated-newer']);
      store.setSetting('plugin:bilibili:history', ['older-legacy-copy']);
      store.setSetting('plugin:bilibili:requests', { day: '2026-12-01', count: 3, at: 1 });
      // Two different SnowLuma companions writing the exact same subkey `shared`
      store.setSetting('plugin:qq-main-qq-faces:shared', { from: 'faces' });
      store.setSetting('plugin:qq-main-qq-stickers:shared', { from: 'stickers' });
    } finally {
      store.close();
    }

    const first = await migrateApps(configPath);
    assert.equal(first.migrated, true);
    assert.equal(first.skippedSettingsKeys.length, 1);
    assert.equal(first.skippedSettingsKeys[0]!.from, 'plugin:bilibili:history');
    assert.equal(first.skippedSettingsKeys[0]!.to, 'app:bili_main:history');

    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const get = (k: string) => {
        const row = db.prepare('SELECT value FROM settings WHERE key=?').get(k);
        return row ? JSON.parse(String(row.value)) : undefined;
      };
      // Pre-existing app:* key was NOT overwritten
      assert.deepEqual(get('app:bili_main:history'), ['already-migrated-newer']);
      // Non-colliding key WAS migrated
      assert.deepEqual(get('app:bili_main:requests'), { day: '2026-12-01', count: 3, at: 1 });
      assert.equal(get('plugin:bilibili:requests'), undefined);
      // Both SnowLuma companions survived without overwriting each other (sorted ORDER BY key: faces first, stickers second)
      assert.deepEqual(get('app:qq_main:shared'), { from: 'faces' });
      assert.deepEqual(get('app:qq_main:stickers:shared'), { from: 'stickers' });
    } finally {
      db.close();
    }

    // Re-running must still be idempotent even though the skipped `plugin:bilibili:history` row remains safely preserved
    const second = await migrateApps(configPath);
    assert.equal(second.migrated, false);
    assert.equal(second.skippedSettingsKeys.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('legacy single-account snowluma block, unprefixed QQ companion switches, and pre-v2 DB guard', async () => {
  const dir = createTempDir();
  try {
    const configPath = join(dir, 'config.json');
    const dbPath = join(dir, 'life.sqlite');
    const raw = {
      database: 'life.sqlite',
      snowluma: {
        selfId: 900123,
        url: 'ws://127.0.0.1:3001',
        tokenEnv: 'SNOWLUMA_TOKEN',
        groups: [100],
        maxStreamBytes: 12_000_000,
        tools: { allow: '*', deny: ['delete_msg'] },
      },
      plugins: {
        'qq-stickers': false,
        'qq-faces': true,
        'qzone-share': false,
      },
    };
    writeFileSync(configPath, JSON.stringify(raw, null, 2) + '\n');

    // A v0 database (pre-identity-migration) with an events table must be refused before any mutation.
    const oldDb = new DatabaseSync(dbPath);
    oldDb.exec('CREATE TABLE events(id TEXT PRIMARY KEY); PRAGMA user_version=0;');
    oldDb.close();

    await assert.rejects(() => migrateApps(configPath), /identities migrate/);
    assert.equal(hasLegacyConfigKeys(readJson(configPath)), true);

    // Replace with a v2 database and verify migration of legacy snowluma block -> apps.qq_main.
    rmSync(dbPath);
    const store = new Store(dbPath);
    store.setSetting('plugin:qq-stickers:memo', 'kept');
    store.close();

    const result = await migrateApps(configPath);
    assert.equal(result.migrated, true);
    const migrated = readJson(configPath);
    assert.equal('snowluma' in migrated, false);
    assert.equal('plugins' in migrated, false);
    assert.deepEqual(migrated.apps.qq_main, {
      app: 'snowluma',
      accountId: '900123',
      tokenEnv: 'SNOWLUMA_TOKEN',
      tools: { allow: '*', deny: ['delete_msg'] },
      settings: {
        url: 'ws://127.0.0.1:3001',
        groups: [100],
        maxStreamBytes: 12_000_000,
        features: { stickers: false, faces: true, qzoneShare: false },
      },
    });

    const checkDb = new DatabaseSync(dbPath, { readOnly: true });
    try {
      assert.equal(
        JSON.parse(String(checkDb.prepare("SELECT value FROM settings WHERE key='app:qq_main:memo'").get()!.value)),
        'kept',
      );
    } finally {
      checkDb.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('pure migrateConfigObject, dryRun preview, config.example.json compatibility, and edge cases', async () => {
  // 1. config.example.json is already in unified Apps format (idempotent no-op) and passes built-in shape validation
  const example = JSON.parse(readFileSync(new URL('../config.example.json', import.meta.url), 'utf8')) as Record<string, any>;
  const converted = migrateConfigObject(example);
  assert.equal(converted.changed, false);
  assert.equal(hasLegacyConfigKeys(converted.config), false);
  validateMigratedConfigShape(converted.config);
  assert.equal((converted.config.apps as Record<string, any>).qq_main.app, 'snowluma');
  assert.equal((converted.config.apps as Record<string, any>).qq_main.accountId, '123456789');
  assert.equal((converted.config.apps as Record<string, any>).drawing.enabled, false);
  assert.equal((converted.config.apps as Record<string, any>).drawing.tokenEnv, 'MODEL_API_KEY');
  assert.equal((converted.config.apps as Record<string, any>).gallery, true);
  assert.equal((converted.config.apps as Record<string, any>)['web-reader'].enabled, true);
  assert.equal((converted.config.apps as Record<string, any>)['web-search'].tokenEnv, 'DEEPSEEK_API_KEY');

  // 2. drawing.enabled && plugins.drawing === false -> disabled; web.enabled === false -> both web apps disabled
  const disabledCombos = migrateConfigObject({
    adapters: [],
    drawing: { enabled: true, apiKeyEnv: 'IMG_KEY', model: 'dall-e' },
    web: { enabled: false, searchApiKeyEnv: 'FALLBACK_SEARCH_KEY', searchUrl: 'https://search.example', timeoutMs: 9000 },
    plugins: { drawing: false, gallery: false, 'web-reader': true, 'web-search': true },
  });
  const apps = disabledCombos.config.apps as Record<string, any>;
  assert.equal(apps.drawing.enabled, false);
  assert.equal(apps.drawing.tokenEnv, 'IMG_KEY');
  assert.equal(apps.gallery, false);
  assert.equal(apps['web-reader'].enabled, false);
  assert.equal(apps['web-reader'].settings.timeoutMs, 9000);
  assert.equal(apps['web-search'].enabled, false);
  assert.equal(apps['web-search'].tokenEnv, 'FALLBACK_SEARCH_KEY');

  // 3. Discord invalid instance name sanitization & empty accountId omitted
  const discordSanitized = migrateConfigObject({
    adapters: [],
    plugins: { discord: false },
    extensions: {
      settings: {
        discord: {
          instance: 'My-Discord__Bot',
          accountId: '',
          tokenEnv: 'DISCORD_TOKEN',
          denyTools: [],
          intents: 32257,
        },
      },
    },
  });
  const dApps = discordSanitized.config.apps as Record<string, any>;
  assert.ok(dApps.my_discord_bot);
  assert.equal(dApps.my_discord_bot.enabled, false);
  assert.equal('accountId' in dApps.my_discord_bot, false);
  assert.equal('tools' in dApps.my_discord_bot, false);
  assert.equal(discordSanitized.instanceIdMap.discord, 'my_discord_bot');
  assert.ok(discordSanitized.warnings.some(w => w.includes('Sanitized invalid Discord instance name')));
  validateMigratedConfigShape(discordSanitized.config);

  // 4. Duplicate platform:accountId rejected by validateMigratedConfigShape
  const dup = migrateConfigObject({
    adapters: [
      { id: 'qq_one', driver: 'snowluma', accountId: '10001' },
      { id: 'qq_two', driver: 'snowluma', accountId: '10001' },
    ],
  });
  assert.throws(() => validateMigratedConfigShape(dup.config), /Duplicate platform account/);

  // 5. dryRun preview validates without writing backups or mutating files/DB, and config-only migration works without a DB
  const dir = createTempDir();
  try {
    const configPath = join(dir, 'config.json');
    const rawText = JSON.stringify({ database: 'missing/life.sqlite', adapters: [], plugins: { bilibili: true } }, null, 2) + '\n';
    writeFileSync(configPath, rawText);

    const preview = await migrateApps(configPath, { dryRun: true });
    assert.equal(preview.migrated, false);
    assert.equal(preview.dryRun, true);
    assert.equal((preview.candidateConfig!.apps as Record<string, any>).bili_main.app, 'bilibili');
    assert.equal(readFileSync(configPath, 'utf8'), rawText, 'dryRun must not mutate config.json');
    assert.deepEqual(readdirSync(dir), ['config.json'], 'dryRun must not leave backups or lock files');

    // Real config-only migration when DB parent directory does not yet exist
    const real = await migrateApps(configPath);
    assert.equal(real.migrated, true);
    assert.equal(real.databaseBackup, undefined);
    assert.ok(real.configBackup && existsSync(real.configBackup));
    assert.equal(fileMode(real.configBackup!), 0o600);
    assert.equal((readJson(configPath).apps as Record<string, any>).bili_main.app, 'bilibili');
    assert.equal(existsSync(`${configPath}.apps-migrate.lock`), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('orphaned adapter companion switches, SQLite-only remaining plugin:* migration, and active WAL backup preservation', async () => {
  // 1. Orphaned scoped adapter switches from removed adapters are dropped with warnings instead of creating invalid apps
  const orphanResult = migrateConfigObject({
    adapters: [{ id: 'qq_main', driver: 'snowluma', accountId: '10001' }],
    plugins: {
      'qq-old-qq-stickers': false,
      'adapter-tg-removed': false,
    },
  });
  const orphanApps = orphanResult.config.apps as Record<string, any>;
  assert.deepEqual(Object.keys(orphanApps), ['qq_main']);
  assert.ok(orphanResult.warnings.some(w => w.includes('qq-old-qq-stickers')));
  assert.ok(orphanResult.warnings.some(w => w.includes('adapter-tg-removed')));
  validateMigratedConfigShape(orphanResult.config);

  // 2. Already-migrated config.json + unmigrated SQLite `plugin:*` keys with active WAL frames
  const dir = createTempDir();
  try {
    const configPath = join(dir, 'config.json');
    const dbPath = join(dir, 'life.sqlite');
    const alreadyMigratedConfig = {
      database: 'life.sqlite',
      apps: {
        discord_custom: {
          app: 'discord',
          enabled: true,
          accountId: '1234567890123456789',
          tokenEnv: 'DISCORD_BOT_TOKEN',
        },
        bili_main: {
          app: 'bilibili',
          enabled: true,
          tokenEnv: 'BILIBILI_COOKIE',
        },
      },
    };
    const configText = JSON.stringify(alreadyMigratedConfig, null, 2) + '\n';
    writeFileSync(configPath, configText);

    const store = new Store(dbPath);
    // Disable WAL autocheckpoint and write fresh settings so uncheckpointed WAL frames live in `life.sqlite-wal`.
    store.db.exec('PRAGMA wal_autocheckpoint = 0');
    store.setSetting('plugin:discord:walKey', { fromWal: true });
    store.setSetting('plugin:bilibili:history', [{ id: 'BV-wal-frame' }]);
    // Keep a separate read-only handle open momentarily to verify WAL exists before closing writer.
    const walCheckReader = new DatabaseSync(dbPath, { readOnly: true });
    walCheckReader.prepare('BEGIN').run();
    walCheckReader.prepare('SELECT count(*) FROM settings').get();
    store.close();
    assert.equal(existsSync(`${dbPath}-wal`), true, 'WAL file should exist with uncheckpointed frames');
    walCheckReader.prepare('COMMIT').run();
    walCheckReader.close();

    const result = await migrateApps(configPath);
    assert.equal(result.migrated, true);
    assert.equal(result.configBackup, undefined, 'untouched config.json needs no config backup');
    assert.ok(result.databaseBackup && existsSync(result.databaseBackup));
    assert.equal(fileMode(result.databaseBackup!), 0o600);
    assert.equal(readFileSync(configPath, 'utf8'), configText);

    // Backup MUST contain the rows that lived in WAL prior to migration!
    const backupDb = new DatabaseSync(result.databaseBackup!, { readOnly: true });
    try {
      assert.equal(backupDb.prepare('PRAGMA integrity_check').get()!.integrity_check, 'ok');
      assert.deepEqual(
        JSON.parse(String(backupDb.prepare("SELECT value FROM settings WHERE key='plugin:discord:walKey'").get()!.value)),
        { fromWal: true },
      );
      assert.deepEqual(
        JSON.parse(String(backupDb.prepare("SELECT value FROM settings WHERE key='plugin:bilibili:history'").get()!.value)),
        [{ id: 'BV-wal-frame' }],
      );
    } finally {
      backupDb.close();
    }

    // Live DB must have renamed both keys cleanly using inferred instanceIdMap (`discord_custom`, `bili_main`)
    const liveDb = new DatabaseSync(dbPath, { readOnly: true });
    try {
      assert.deepEqual(
        JSON.parse(String(liveDb.prepare("SELECT value FROM settings WHERE key='app:discord_custom:walKey'").get()!.value)),
        { fromWal: true },
      );
      assert.deepEqual(
        JSON.parse(String(liveDb.prepare("SELECT value FROM settings WHERE key='app:bili_main:history'").get()!.value)),
        [{ id: 'BV-wal-frame' }],
      );
      assert.equal(liveDb.prepare("SELECT count(*) AS n FROM settings WHERE key LIKE 'plugin:%'").get()!.n, 0);
    } finally {
      liveDb.close();
    }

    // Second run is idempotent
    const second = await migrateApps(configPath);
    assert.equal(second.migrated, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
