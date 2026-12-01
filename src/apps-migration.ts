/**
 * Offline one-time migration engine (`apps migrate`) converting legacy
 * `adapters[]` / `plugins{}` / `extensions{}` / `web` / `drawing` / `snowluma`
 * configurations and SQLite `plugin:*` settings into the unified `App` format (ADR-0031).
 *
 * Safety invariants (modeled on `src/identity-migration.ts`):
 * - Refuses to run while a live daemon holds the SQLite `daemon` lease (checked before backups and inside `BEGIN EXCLUSIVE`).
 * - Acquires an exclusive lock file (`<database>.apps-migrate.lock`, `wx` flag), released in `finally`.
 * - Idempotent: returns `{ migrated: false }` without creating backups or touching files when already migrated.
 * - Writes `0600` backups of `config.json` and SQLite (via `node:sqlite` `backup()` preserving WAL) and verifies
 *   `PRAGMA integrity_check` on the database backup before mutating anything.
 * - Executes all SQLite mutations in a single `BEGIN EXCLUSIVE` transaction and runs built-in + optional
 *   `validateCandidateConfig` checks BEFORE committing SQLite or atomically replacing `config.json` (temp file + `fsync` + `rename`).
 * - Leaves `events`, `memories`, `sources`, `actions`, `person_links`, `tombstones`, and `adapter:*` keys untouched,
 *   and preserves SQLite `PRAGMA user_version = 2`.
 */
import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync, backup } from 'node:sqlite';
import {
  CREDENTIAL_ENV_PATTERN,
  MULTI_INSTANCE_ID_PATTERN,
  assertValidInstanceId,
  loadAppManifestFromDir,
  normalizeToolPermissions,
  validAppId,
} from './app-manifest.js';
import type { AppManifest } from './app-sdk.js';

export const LEGACY_CONFIG_KEYS = ['adapters', 'plugins', 'extensions', 'web', 'drawing', 'snowluma'] as const;
export type LegacyConfigKey = (typeof LEGACY_CONFIG_KEYS)[number];

/** Canonical default instance IDs for the five first-party external multi-instance Apps (design doc §6.2). */
export const CANONICAL_MULTI_INSTANCE_IDS: Readonly<Record<string, string>> = Object.freeze({
  bilibili: 'bili_main',
  xiaohongshu: 'xhs_main',
  music: 'music_main',
  'voice-tts': 'voice_main',
  searxng: 'searxng_main',
});

/** Built-in multi-instance Apps. */
const BUILTIN_MULTI_INSTANCE_APPS = new Set(['snowluma', 'telegram', 'discord']);

/** Built-in singleton Apps. */
const BUILTIN_SINGLETON_APPS = new Set(['drawing', 'gallery', 'web-reader', 'web-search']);

/** SnowLuma legacy companion plugin suffixes folded into `snowluma.settings.features` / `enabled`. */
const SNOWLUMA_COMPANION_SUFFIXES = ['snowluma-tools', 'qq-stickers', 'qq-faces', 'qzone-share'] as const;

/** Companion collision sub-prefixes used only if two companions of the same QQ account share an identical subkey. */
const SNOWLUMA_COMPANION_COLLISION_PREFIX: Readonly<Record<string, string>> = Object.freeze({
  'qq-stickers': 'stickers',
  'qq-faces': 'faces',
  'qzone-share': 'qzone-share',
  'snowluma-tools': 'tools',
});

/** Credential setting field names hoisted to instance-level `tokenEnv` for known external packages. */
const PACKAGE_CREDENTIAL_FIELDS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  bilibili: ['tokenEnv', 'cookieEnv'],
  xiaohongshu: ['tokenEnv'],
  music: ['tokenEnv', 'apiKeyEnv'],
  'voice-tts': ['tokenEnv', 'apiKeyEnv'],
  searxng: ['tokenEnv', 'apiKeyEnv'],
});

/** Known platform names for duplicate `platform:accountId` validation. */
const KNOWN_APP_PLATFORMS: Readonly<Record<string, string>> = Object.freeze({
  snowluma: 'qq',
  telegram: 'telegram',
  discord: 'discord',
  bilibili: 'bilibili',
  xiaohongshu: 'xiaohongshu',
});

export interface MigrateConfigOptions {
  /** Directory containing `config.json`, used for static `app.json` discovery without executing code (ADR-0020). */
  readonly configDir?: string;
  /** Optional set of external app IDs known to be `multiInstance: true`, or a map of `appId -> instanceId`. */
  readonly multiInstanceApps?: ReadonlySet<string> | Readonly<Record<string, string>>;
}

export interface MigrateConfigResult {
  readonly config: Record<string, unknown>;
  /** Map from legacy plugin IDs (and adapter companion IDs) to target App instance IDs. */
  readonly instanceIdMap: Record<string, string>;
  readonly warnings: string[];
  readonly changed: boolean;
}

export interface MigrateAppsOptions {
  /**
   * Optional candidate config validator (e.g. Phase 2 `loadConfig` / `validateConfig`).
   * Executed AFTER built-in structural validation and BEFORE committing SQLite or replacing `config.json`.
   * The second argument is the path to the written temporary candidate file in the same directory as `configPath`.
   */
  readonly validateCandidateConfig?: (candidate: Record<string, unknown>, configPath: string) => void | Promise<void>;
  /** Optional override for multi-instance external app detection. */
  readonly multiInstanceApps?: ReadonlySet<string> | Readonly<Record<string, string>>;
  /** When true, computes the migration plan and runs validation without creating backups or mutating disk/SQLite. */
  readonly dryRun?: boolean;
}

export interface MigratedSettingEntry {
  readonly from: string;
  readonly to: string;
}

export interface SkippedSettingEntry {
  readonly from: string;
  readonly to: string;
  readonly reason: string;
}

export interface MigrateAppsResult {
  readonly migrated: boolean;
  readonly dryRun?: boolean;
  readonly configPath: string;
  readonly databasePath: string;
  readonly configBackup?: string;
  readonly databaseBackup?: string;
  readonly instanceIdMap: Record<string, string>;
  readonly migratedSettingsKeys: readonly MigratedSettingEntry[];
  readonly skippedSettingsKeys: readonly SkippedSettingEntry[];
  readonly archivedWorkingContextCount: number;
  readonly warnings: readonly string[];
  readonly workingContext?: string;
  readonly candidateConfig?: Record<string, unknown>;
}

interface PlannedSettingMigration {
  readonly from: string;
  readonly to: string;
  readonly value: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function sha256Digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function hasTable(db: DatabaseSync, name: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
}

function readRawSetting(db: DatabaseSync, key: string): string | undefined {
  if (!hasTable(db, 'settings')) return undefined;
  const row = db.prepare('SELECT value FROM settings WHERE key=?').get(key) as { value?: unknown } | undefined;
  return row?.value === undefined ? undefined : String(row.value);
}

/** Refuse migration if a live daemon holds the SQLite `daemon` lease (`settings.key = 'daemon'`). */
function assertDaemonStopped(db: DatabaseSync): void {
  const rawLease = readRawSetting(db, 'daemon');
  if (rawLease === undefined) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawLease);
  } catch {
    throw new Error('Invalid daemon lease; inspect it before migrating apps.');
  }
  const pid = isPlainObject(parsed) ? parsed.pid : undefined;
  if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0) {
    throw new Error('Invalid daemon lease; inspect it before migrating apps.');
  }
  try {
    process.kill(pid, 0);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ESRCH') return;
    if (code === 'EPERM') {
      throw new Error(`Stop the daemon (PID ${pid}) before migrating apps.`);
    }
    throw error;
  }
  throw new Error(`Stop the daemon (PID ${pid}) before migrating apps.`);
}

/** Detect whether a raw config object contains any legacy top-level keys. */
export function hasLegacyConfigKeys(rawConfig: Record<string, unknown>): boolean {
  return LEGACY_CONFIG_KEYS.some(key => Object.hasOwn(rawConfig, key));
}

/**
 * Sanitize an arbitrary candidate name into a valid multi-instance key matching
 * `/^[a-z][a-z0-9_]{0,23}$/` with no `__` and never `'all'`.
 */
function sanitizeMultiInstanceId(raw: string, fallbackPrefix = 'app'): string {
  let cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '');
  if (!cleaned || !/^[a-z]/.test(cleaned)) {
    cleaned = cleaned ? `${fallbackPrefix}_${cleaned}` : `${fallbackPrefix}_main`;
  }
  cleaned = cleaned.replace(/_+/g, '_').replace(/_+$/g, '');
  if (cleaned.length > 24) {
    cleaned = cleaned.slice(0, 24).replace(/_+$/g, '');
  }
  if (!cleaned || cleaned === 'all' || cleaned.includes('__') || !MULTI_INSTANCE_ID_PATTERN.test(cleaned)) {
    return `${fallbackPrefix}_main`;
  }
  return cleaned;
}

/** Derive `<sanitizedId>_main` (<= 24 chars, no `__`) for a multi-instance external App ID. */
function deriveMultiInstanceId(appId: string): string {
  const canonical = CANONICAL_MULTI_INSTANCE_IDS[appId];
  if (canonical) return canonical;
  let stem = appId
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '');
  if (!stem || !/^[a-z]/.test(stem)) {
    stem = stem ? `app_${stem}` : 'app';
  }
  // Reserve 5 chars for `_main` so total length never exceeds 24.
  stem = stem.slice(0, 19).replace(/_+$/g, '');
  if (!stem) stem = 'app';
  return `${stem}_main`;
}

/** Pick a non-colliding multi-instance key when a generated ID is already taken. */
function allocateMultiInstanceId(preferred: string, used: ReadonlySet<string>, warnings: string[], appId: string): string {
  if (!used.has(preferred)) return preferred;
  for (let suffix = 2; suffix < 1000; suffix++) {
    const suffixText = `_${suffix}`;
    const stem = preferred.slice(0, 24 - suffixText.length).replace(/_+$/g, '') || 'app';
    const candidate = `${stem}${suffixText}`;
    if (!used.has(candidate) && candidate !== 'all' && !candidate.includes('__') && MULTI_INSTANCE_ID_PATTERN.test(candidate)) {
      warnings.push(`Instance ID "${preferred}" was already in use; mapped app "${appId}" to "${candidate}".`);
      return candidate;
    }
  }
  throw new Error(`Unable to allocate a unique instance ID for app "${appId}" (preferred "${preferred}").`);
}

/** Statically try reading `app.json` from candidate external directories without executing any code (ADR-0020). */
function tryReadStaticManifest(appId: string, searchDirs: readonly string[]): AppManifest | undefined {
  for (const dir of searchDirs) {
    const appDir = join(dir, appId);
    if (!existsSync(join(appDir, 'app.json'))) continue;
    try {
      return loadAppManifestFromDir(appDir, appId);
    } catch {
      // Malformed or incomplete external manifest should not crash offline migration.
    }
  }
  return undefined;
}

function resolveExternalSearchDirs(rawConfig: Record<string, unknown>, configDir?: string): string[] {
  if (!configDir) return [];
  const dirs: string[] = [];
  const add = (value: unknown) => {
    if (typeof value === 'string' && value.trim()) {
      const resolved = resolve(configDir, value);
      if (!dirs.includes(resolved)) dirs.push(resolved);
    }
  };
  add(rawConfig.appsDirectory);
  if (isPlainObject(rawConfig.extensions)) {
    add(rawConfig.extensions.directory);
  }
  add('apps');
  add('plugins');
  return dirs;
}

function isKnownMultiInstanceExternal(
  appId: string,
  manifest: AppManifest | undefined,
  options?: MigrateConfigOptions,
): { multiInstance: boolean; preferredInstanceId?: string } {
  if (options?.multiInstanceApps) {
    if (options.multiInstanceApps instanceof Set) {
      if (options.multiInstanceApps.has(appId)) return { multiInstance: true };
    } else if (Object.hasOwn(options.multiInstanceApps, appId)) {
      const custom = (options.multiInstanceApps as Record<string, string>)[appId];
      return { multiInstance: true, ...(custom ? { preferredInstanceId: custom } : {}) };
    }
  }
  if (manifest?.traits?.multiInstance !== undefined) {
    return {
      multiInstance: manifest.traits.multiInstance,
      ...(manifest.traits.multiInstance && CANONICAL_MULTI_INSTANCE_IDS[appId]
        ? { preferredInstanceId: CANONICAL_MULTI_INSTANCE_IDS[appId] }
        : {}),
    };
  }
  if (Object.hasOwn(CANONICAL_MULTI_INSTANCE_IDS, appId)) {
    return { multiInstance: true, preferredInstanceId: CANONICAL_MULTI_INSTANCE_IDS[appId] };
  }
  return { multiInstance: false };
}

function manifestHasSettingsProperty(manifest: AppManifest | undefined, propName: string): boolean {
  const props = manifest?.configSchema?.properties;
  return isPlainObject(props) && Object.hasOwn(props, propName);
}

function normalizeLegacyAccountId(value: unknown, label: string): string {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new Error(`${label} must be a positive account ID.`);
    }
    return String(value);
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) throw new Error(`${label} must be a non-empty account ID string.`);
    return trimmed;
  }
  throw new Error(`${label} must be a non-empty string or positive integer.`);
}

function registerSnowLumaCompanionMappings(
  instanceId: string,
  singleSnowLuma: boolean,
  instanceIdMap: Record<string, string>,
): void {
  const dashed = instanceId.replaceAll('_', '-');
  for (const suffix of SNOWLUMA_COMPANION_SUFFIXES) {
    instanceIdMap[`${dashed}-${suffix}`] = instanceId;
    instanceIdMap[`${instanceId}-${suffix}`] = instanceId;
    if (singleSnowLuma) {
      instanceIdMap[suffix] = instanceId;
    }
  }
}

function registerTelegramCompanionMappings(instanceId: string, instanceIdMap: Record<string, string>): void {
  const dashed = instanceId.replaceAll('_', '-');
  instanceIdMap[`adapter-${dashed}`] = instanceId;
  instanceIdMap[`adapter-${instanceId}`] = instanceId;
}

/** Build an instanceIdMap from an already-migrated `apps` block (used when only SQLite `plugin:*` keys remain). */
function inferInstanceIdMapFromApps(apps: Record<string, unknown>): Record<string, string> {
  const map: Record<string, string> = {};
  const byApp = new Map<string, string[]>();
  for (const [instanceId, entry] of Object.entries(apps)) {
    const appId = typeof entry === 'boolean' ? instanceId : isPlainObject(entry) && typeof entry.app === 'string' ? entry.app : instanceId;
    const list = byApp.get(appId) ?? [];
    list.push(instanceId);
    byApp.set(appId, list);
  }
  const snowlumaIds = byApp.get('snowluma') ?? [];
  for (const instanceId of snowlumaIds) {
    registerSnowLumaCompanionMappings(instanceId, snowlumaIds.length === 1, map);
  }
  for (const instanceId of byApp.get('telegram') ?? []) {
    registerTelegramCompanionMappings(instanceId, map);
  }
  for (const [appId, ids] of byApp.entries()) {
    if (appId === 'snowluma' || appId === 'telegram') continue;
    if (ids.length === 1) {
      map[appId] = ids[0]!;
    }
  }
  return map;
}

/**
 * Pure configuration converter from legacy format to unified `apps` format (design doc §6.2).
 * Does not touch the filesystem or SQLite (may read static `app.json` under `configDir` to inspect `traits`).
 */
export function migrateConfigObject(rawConfig: Record<string, unknown>, options: MigrateConfigOptions = {}): MigrateConfigResult {
  if (!isPlainObject(rawConfig)) {
    throw new Error('Configuration root must be a JSON object.');
  }

  const warnings: string[] = [];
  if (!hasLegacyConfigKeys(rawConfig)) {
    const existingApps = isPlainObject(rawConfig.apps) ? rawConfig.apps : {};
    return {
      config: structuredClone(rawConfig),
      instanceIdMap: inferInstanceIdMapFromApps(existingApps),
      warnings,
      changed: false,
    };
  }

  // Validate legacy container types before transforming.
  if (rawConfig.adapters !== undefined && !Array.isArray(rawConfig.adapters)) {
    throw new Error('Legacy "adapters" must be an array.');
  }
  if (rawConfig.plugins !== undefined && !isPlainObject(rawConfig.plugins)) {
    throw new Error('Legacy "plugins" must be an object.');
  }
  if (rawConfig.extensions !== undefined && !isPlainObject(rawConfig.extensions)) {
    throw new Error('Legacy "extensions" must be an object.');
  }
  if (rawConfig.web !== undefined && !isPlainObject(rawConfig.web)) {
    throw new Error('Legacy "web" must be an object.');
  }
  if (rawConfig.drawing !== undefined && !isPlainObject(rawConfig.drawing)) {
    throw new Error('Legacy "drawing" must be an object.');
  }
  if (rawConfig.snowluma !== undefined && !isPlainObject(rawConfig.snowluma)) {
    throw new Error('Legacy "snowluma" must be an object.');
  }
  if (rawConfig.apps !== undefined && !isPlainObject(rawConfig.apps)) {
    throw new Error('"apps" must be an object when present.');
  }

  const legacyPlugins: Record<string, unknown> = isPlainObject(rawConfig.plugins) ? rawConfig.plugins : {};
  for (const [id, enabled] of Object.entries(legacyPlugins)) {
    if (typeof enabled !== 'boolean') {
      throw new Error(`Legacy plugins["${id}"] must be a boolean.`);
    }
  }

  const legacyExtensions: Record<string, unknown> = isPlainObject(rawConfig.extensions) ? rawConfig.extensions : {};
  const legacyExtSettings: Record<string, Record<string, unknown>> = {};
  if (legacyExtensions.settings !== undefined) {
    if (!isPlainObject(legacyExtensions.settings)) {
      throw new Error('Legacy "extensions.settings" must be an object.');
    }
    for (const [id, val] of Object.entries(legacyExtensions.settings)) {
      if (!isPlainObject(val)) {
        throw new Error(`Legacy extensions.settings["${id}"] must be an object.`);
      }
      legacyExtSettings[id] = val;
    }
  }

  // Start output with all non-legacy top-level keys preserved.
  const next: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(rawConfig)) {
    if ((LEGACY_CONFIG_KEYS as readonly string[]).includes(key)) continue;
    next[key] = structuredClone(value);
  }

  const apps: Record<string, unknown> = isPlainObject(next.apps) ? (next.apps as Record<string, unknown>) : {};
  const usedIds = new Set<string>(Object.keys(apps));
  const instanceIdMap: Record<string, string> = {};
  const consumedPluginKeys = new Set<string>();
  const searchDirs = resolveExternalSearchDirs(rawConfig, options.configDir);

  // 1. Migrate `extensions.directory` / `dataDirectory` / `reloadTimeoutMs`.
  if (legacyExtensions.directory !== undefined) {
    if (typeof legacyExtensions.directory !== 'string' || !legacyExtensions.directory.trim()) {
      throw new Error('Legacy "extensions.directory" must be a non-empty string.');
    }
    if (next.appsDirectory === undefined) {
      next.appsDirectory = legacyExtensions.directory;
    }
    const normalizedDir = legacyExtensions.directory.replace(/^\.\//, '').replace(/\/+$/, '');
    if (normalizedDir === 'plugins') {
      warnings.push(
        'Preserved legacy extensions.directory ("plugins") as appsDirectory so existing external packages continue loading; move them to "apps" and update appsDirectory when ready.',
      );
    }
  }
  if (legacyExtensions.dataDirectory !== undefined) {
    if (typeof legacyExtensions.dataDirectory !== 'string' || !legacyExtensions.dataDirectory.trim()) {
      throw new Error('Legacy "extensions.dataDirectory" must be a non-empty string.');
    }
    if (next.appsDataDirectory === undefined) {
      next.appsDataDirectory = legacyExtensions.dataDirectory;
    }
    const normalizedDataDir = legacyExtensions.dataDirectory.replace(/^\.\//, '').replace(/\/+$/, '');
    if (normalizedDataDir === 'data/plugins') {
      warnings.push(
        'Preserved legacy extensions.dataDirectory ("data/plugins") as appsDataDirectory; move per-instance data into "data/apps/<instanceId>" when ready.',
      );
    }
  }
  if (legacyExtensions.reloadTimeoutMs !== undefined) {
    if (
      typeof legacyExtensions.reloadTimeoutMs !== 'number' ||
      !Number.isSafeInteger(legacyExtensions.reloadTimeoutMs) ||
      legacyExtensions.reloadTimeoutMs < 100 ||
      legacyExtensions.reloadTimeoutMs > 900_000
    ) {
      throw new Error('Legacy "extensions.reloadTimeoutMs" must be an integer between 100 and 900000.');
    }
    if (next.appReloadTimeoutMs === undefined) {
      next.appReloadTimeoutMs = legacyExtensions.reloadTimeoutMs;
    }
  }

  // 2. Collect adapters (including legacy top-level `snowluma` block when present).
  const rawAdapters: Record<string, unknown>[] = [];
  if (Array.isArray(rawConfig.adapters)) {
    for (let i = 0; i < rawConfig.adapters.length; i++) {
      const item = rawConfig.adapters[i];
      if (!isPlainObject(item)) {
        throw new Error(`Legacy adapters[${i}] must be an object.`);
      }
      rawAdapters.push(item);
    }
  }
  if (isPlainObject(rawConfig.snowluma)) {
    const { selfId, accountId: legacyAccountId, ...restSnowluma } = rawConfig.snowluma;
    const resolvedAccountId = normalizeLegacyAccountId(selfId ?? legacyAccountId, 'snowluma.selfId');
    const alreadyInAdapters = rawAdapters.some(
      a => a.driver === 'snowluma' && String(a.accountId ?? '') === resolvedAccountId,
    );
    if (alreadyInAdapters) {
      warnings.push(`Ignored redundant legacy top-level "snowluma" block for QQ account ${resolvedAccountId} (already configured in adapters[]).`);
    } else {
      rawAdapters.unshift({
        ...restSnowluma,
        id: 'qq_main',
        driver: 'snowluma',
        accountId: resolvedAccountId,
      });
    }
  }

  const snowlumaCount = rawAdapters.filter(a => a.driver === 'snowluma').length;
  const singleSnowLuma = snowlumaCount === 1;

  // Helper to read and consume a legacy plugin boolean toggle from multiple candidate keys.
  const takePluginToggle = (keys: readonly string[]): boolean | undefined => {
    let found: boolean | undefined;
    for (const key of keys) {
      if (Object.hasOwn(legacyPlugins, key)) {
        consumedPluginKeys.add(key);
        if (found === undefined) found = legacyPlugins[key] as boolean;
      }
    }
    return found;
  };

  // 3. Migrate `adapters[]` (`snowluma` and `telegram`).
  for (const adapter of rawAdapters) {
    const id = adapter.id;
    if (typeof id !== 'string') {
      throw new Error('Each legacy adapter must have a string id.');
    }
    const driver = adapter.driver;
    if (driver !== 'snowluma' && driver !== 'telegram') {
      throw new Error(`Unsupported legacy adapter driver "${String(driver)}" on adapter "${id}".`);
    }
    assertValidInstanceId(id, driver, true);
    if (usedIds.has(id)) {
      throw new Error(`Duplicate App instance ID "${id}" during migration.`);
    }
    usedIds.add(id);

    const accountId = normalizeLegacyAccountId(adapter.accountId, `adapters["${id}"].accountId`);
    const dashed = id.replaceAll('_', '-');

    const {
      id: _id,
      driver: _driver,
      accountId: _accountId,
      tokenEnv,
      tools,
      enabled: rawAdapterEnabled,
      ...restSettings
    } = adapter;

    if (tokenEnv !== undefined && (typeof tokenEnv !== 'string' || !CREDENTIAL_ENV_PATTERN.test(tokenEnv))) {
      throw new Error(`Adapter "${id}" tokenEnv must be an environment variable name.`);
    }
    if (rawAdapterEnabled !== undefined && typeof rawAdapterEnabled !== 'boolean') {
      throw new Error(`Adapter "${id}" enabled must be a boolean.`);
    }

    const instance: Record<string, unknown> = { app: driver };

    if (driver === 'snowluma') {
      const snowlumaKeys = (suffix: string) => {
        const keys = [`${dashed}-${suffix}`];
        if (id !== dashed) keys.push(`${id}-${suffix}`);
        if (singleSnowLuma) keys.push(suffix);
        return keys;
      };
      const toolsToggle = takePluginToggle(snowlumaKeys('snowluma-tools'));
      const stickersToggle = takePluginToggle(snowlumaKeys('qq-stickers'));
      const facesToggle = takePluginToggle(snowlumaKeys('qq-faces'));
      const qzoneToggle = takePluginToggle(snowlumaKeys('qzone-share'));

      const explicitlyDisabled = rawAdapterEnabled === false || toolsToggle === false;
      if (explicitlyDisabled) {
        instance.enabled = false;
      }
      instance.accountId = accountId;
      if (tokenEnv !== undefined) instance.tokenEnv = tokenEnv;
      if (tools !== undefined) instance.tools = normalizeToolPermissions(tools);

      const { receive: crossReceive, maxFileBytes: crossMaxFileBytes, ...snowlumaRest } = restSettings;
      if (crossReceive !== undefined || crossMaxFileBytes !== undefined) {
        warnings.push(`Dropped Telegram-only adapter field(s) from SnowLuma instance "${id}".`);
      }
      const existingFeatures = isPlainObject(snowlumaRest.features) ? snowlumaRest.features : {};
      const settingsObj: Record<string, unknown> = {
        ...structuredClone(snowlumaRest),
        features: {
          ...existingFeatures,
          stickers: stickersToggle ?? (typeof existingFeatures.stickers === 'boolean' ? existingFeatures.stickers : true),
          faces: facesToggle ?? (typeof existingFeatures.faces === 'boolean' ? existingFeatures.faces : true),
          qzoneShare: qzoneToggle ?? (typeof existingFeatures.qzoneShare === 'boolean' ? existingFeatures.qzoneShare : true),
        },
      };
      instance.settings = settingsObj;
      registerSnowLumaCompanionMappings(id, singleSnowLuma, instanceIdMap);
    } else {
      const telegramKeys = [`adapter-${dashed}`];
      if (id !== dashed) telegramKeys.push(`adapter-${id}`);
      const adapterToggle = takePluginToggle(telegramKeys);
      const explicitlyDisabled = rawAdapterEnabled === false || adapterToggle === false;
      if (explicitlyDisabled) {
        instance.enabled = false;
      }
      instance.accountId = accountId;
      if (tokenEnv !== undefined) instance.tokenEnv = tokenEnv;
      if (tools !== undefined) instance.tools = normalizeToolPermissions(tools);
      const { groups: crossGroups, maxStreamBytes: crossMaxStreamBytes, ...telegramRest } = restSettings;
      if (crossGroups !== undefined || crossMaxStreamBytes !== undefined) {
        warnings.push(`Dropped SnowLuma-only adapter field(s) from Telegram instance "${id}".`);
      }
      const settingsObj = structuredClone(telegramRest);
      if (Object.keys(settingsObj).length > 0) {
        instance.settings = settingsObj;
      }
      registerTelegramCompanionMappings(id, instanceIdMap);
    }

    apps[id] = instance;
  }

  // Consume any orphaned unprefixed QQ companion switches so they are not misclassified as external apps.
  for (const suffix of SNOWLUMA_COMPANION_SUFFIXES) {
    if (Object.hasOwn(legacyPlugins, suffix) && !consumedPluginKeys.has(suffix)) {
      consumedPluginKeys.add(suffix);
      warnings.push(
        snowlumaCount === 0
          ? `Dropped legacy plugin switch "${suffix}" because no SnowLuma (QQ) adapter is configured.`
          : `Dropped ambiguous unprefixed plugin switch "${suffix}" (${snowlumaCount} SnowLuma accounts configured; configure settings.features per instance instead).`,
      );
    }
  }

  // Consume orphaned scoped adapter switches (e.g. from previously removed QQ/Telegram adapters) when no external package exists.
  const orphanedAdapterSwitchPattern = /^(?:adapter-.+|.+-(?:snowluma-tools|qq-stickers|qq-faces|qzone-share))$/;
  for (const key of Object.keys(legacyPlugins)) {
    if (consumedPluginKeys.has(key)) continue;
    if (
      orphanedAdapterSwitchPattern.test(key) &&
      !Object.hasOwn(legacyExtSettings, key) &&
      !tryReadStaticManifest(key, searchDirs)
    ) {
      consumedPluginKeys.add(key);
      warnings.push(`Dropped orphaned legacy adapter plugin switch "${key}" (no matching adapter in adapters[]).`);
    }
  }

  // 4. Migrate `plugins.discord` + `extensions.settings.discord` into built-in `discord` App.
  if (Object.hasOwn(legacyPlugins, 'discord') || Object.hasOwn(legacyExtSettings, 'discord')) {
    consumedPluginKeys.add('discord');
    const discordRawSettings = legacyExtSettings.discord ?? {};
    const rawInstance = typeof discordRawSettings.instance === 'string' && discordRawSettings.instance.trim()
      ? discordRawSettings.instance.trim()
      : 'discord_main';
    let discordInstanceId = rawInstance;
    if (discordInstanceId === 'all' || discordInstanceId.includes('__') || !MULTI_INSTANCE_ID_PATTERN.test(discordInstanceId)) {
      discordInstanceId = sanitizeMultiInstanceId(rawInstance, 'discord');
      warnings.push(`Sanitized invalid Discord instance name "${rawInstance}" to "${discordInstanceId}".`);
    }
    discordInstanceId = allocateMultiInstanceId(discordInstanceId, usedIds, warnings, 'discord');
    usedIds.add(discordInstanceId);

    const {
      instance: _ignoredInstance,
      accountId: rawDiscordAccountId,
      tokenEnv: rawDiscordTokenEnv,
      denyTools: rawDiscordDenyTools,
      ...restDiscordSettings
    } = discordRawSettings;

    const discordEntry: Record<string, unknown> = { app: 'discord' };
    if (Object.hasOwn(legacyPlugins, 'discord')) {
      const discordEnabled = legacyPlugins.discord as boolean;
      // Preserve explicit enabled state (note discord manifest defaults to defaultEnabled: false).
      discordEntry.enabled = discordEnabled;
    }

    if (rawDiscordAccountId !== undefined && rawDiscordAccountId !== null && String(rawDiscordAccountId).trim() !== '') {
      discordEntry.accountId = String(rawDiscordAccountId).trim();
    }
    if (typeof rawDiscordTokenEnv === 'string' && rawDiscordTokenEnv.trim()) {
      if (!CREDENTIAL_ENV_PATTERN.test(rawDiscordTokenEnv.trim())) {
        throw new Error(`Discord tokenEnv "${rawDiscordTokenEnv}" must be an environment variable name.`);
      }
      discordEntry.tokenEnv = rawDiscordTokenEnv.trim();
    }
    if (rawDiscordDenyTools !== undefined) {
      if (!Array.isArray(rawDiscordDenyTools) || rawDiscordDenyTools.some(item => typeof item !== 'string' || !item.trim())) {
        throw new Error('Legacy extensions.settings.discord.denyTools must be an array of non-empty strings.');
      }
      if (rawDiscordDenyTools.length > 0) {
        discordEntry.tools = normalizeToolPermissions({ allow: '*', deny: rawDiscordDenyTools });
      }
    }
    const cleanDiscordSettings = structuredClone(restDiscordSettings);
    if (Object.keys(cleanDiscordSettings).length > 0) {
      discordEntry.settings = cleanDiscordSettings;
    }

    apps[discordInstanceId] = discordEntry;
    instanceIdMap.discord = discordInstanceId;
  }

  // 5. Migrate top-level `drawing` + `plugins.drawing` / `plugins.gallery`.
  const hasDrawing = rawConfig.drawing !== undefined || Object.hasOwn(legacyPlugins, 'drawing');
  const hasGallery = Object.hasOwn(legacyPlugins, 'gallery') || Object.hasOwn(legacyExtSettings, 'gallery') || rawConfig.drawing !== undefined;
  if (hasDrawing) {
    consumedPluginKeys.add('drawing');
    const rawDrawing = isPlainObject(rawConfig.drawing) ? rawConfig.drawing : {};
    const {
      enabled: rawDrawingEnabled,
      apiKeyEnv: rawDrawingApiKeyEnv,
      tokenEnv: rawDrawingTokenEnv,
      ...restDrawingSettings
    } = rawDrawing;
    if (rawDrawingEnabled !== undefined && typeof rawDrawingEnabled !== 'boolean') {
      throw new Error('Legacy "drawing.enabled" must be a boolean.');
    }
    const effectiveEnabled = (rawDrawingEnabled ?? false) && (legacyPlugins.drawing !== false);
    const drawingTokenEnv = typeof rawDrawingTokenEnv === 'string' && rawDrawingTokenEnv.trim()
      ? rawDrawingTokenEnv.trim()
      : typeof rawDrawingApiKeyEnv === 'string' && rawDrawingApiKeyEnv.trim()
        ? rawDrawingApiKeyEnv.trim()
        : undefined;
    if (drawingTokenEnv !== undefined && !CREDENTIAL_ENV_PATTERN.test(drawingTokenEnv)) {
      throw new Error(`drawing credential env "${drawingTokenEnv}" must be an environment variable name.`);
    }
    const drawingEntry: Record<string, unknown> = {
      app: 'drawing',
      enabled: effectiveEnabled,
      ...(drawingTokenEnv !== undefined ? { tokenEnv: drawingTokenEnv } : {}),
    };
    const cleanDrawingSettings = structuredClone(restDrawingSettings);
    if (Object.keys(cleanDrawingSettings).length > 0) {
      drawingEntry.settings = cleanDrawingSettings;
    }
    apps.drawing = drawingEntry;
    usedIds.add('drawing');
    instanceIdMap.drawing = 'drawing';
  }
  if (hasGallery) {
    consumedPluginKeys.add('gallery');
    const galleryEnabled = Object.hasOwn(legacyPlugins, 'gallery') ? (legacyPlugins.gallery as boolean) : true;
    const gallerySettings = legacyExtSettings.gallery;
    if (gallerySettings && Object.keys(gallerySettings).length > 0) {
      apps.gallery = {
        app: 'gallery',
        enabled: galleryEnabled,
        settings: structuredClone(gallerySettings),
      };
    } else {
      apps.gallery = galleryEnabled;
    }
    usedIds.add('gallery');
    instanceIdMap.gallery = 'gallery';
  }

  // 6. Migrate top-level `web` + `plugins["web-reader"]` / `plugins["web-search"]`.
  const hasWebBlock = isPlainObject(rawConfig.web);
  const rawWeb = hasWebBlock ? (rawConfig.web as Record<string, unknown>) : {};
  if (rawWeb.enabled !== undefined && typeof rawWeb.enabled !== 'boolean') {
    throw new Error('Legacy "web.enabled" must be a boolean.');
  }
  const baseWebEnabled = (rawWeb.enabled as boolean | undefined) ?? true;

  if (hasWebBlock || Object.hasOwn(legacyPlugins, 'web-reader')) {
    consumedPluginKeys.add('web-reader');
    const readerEnabled = baseWebEnabled && (legacyPlugins['web-reader'] !== false);
    const readerSettings: Record<string, unknown> = {};
    if (rawWeb.timeoutMs !== undefined) readerSettings.timeoutMs = rawWeb.timeoutMs;
    if (rawWeb.maxBytes !== undefined) readerSettings.maxBytes = rawWeb.maxBytes;
    const readerEntry: Record<string, unknown> = {
      app: 'web-reader',
      enabled: readerEnabled,
      ...(Object.keys(readerSettings).length > 0 ? { settings: structuredClone(readerSettings) } : {}),
    };
    apps['web-reader'] = readerEntry;
    usedIds.add('web-reader');
    instanceIdMap['web-reader'] = 'web-reader';
  }

  if (hasWebBlock || Object.hasOwn(legacyPlugins, 'web-search')) {
    consumedPluginKeys.add('web-search');
    const searchEnabled = baseWebEnabled && (legacyPlugins['web-search'] !== false);
    const {
      enabled: _webEnabled,
      searchKeyEnv,
      searchApiKeyEnv,
      tokenEnv: webTokenEnv,
      ...restWebSearchSettings
    } = rawWeb;
    const rawSearchToken =
      (typeof webTokenEnv === 'string' && webTokenEnv.trim() ? webTokenEnv.trim() : undefined) ??
      (typeof searchKeyEnv === 'string' && searchKeyEnv.trim() ? searchKeyEnv.trim() : undefined) ??
      (typeof searchApiKeyEnv === 'string' && searchApiKeyEnv.trim() ? searchApiKeyEnv.trim() : undefined);
    if (rawSearchToken !== undefined && !CREDENTIAL_ENV_PATTERN.test(rawSearchToken)) {
      throw new Error(`web search credential env "${rawSearchToken}" must be an environment variable name.`);
    }
    const cleanSearchSettings = structuredClone(restWebSearchSettings);
    const searchEntry: Record<string, unknown> = {
      app: 'web-search',
      enabled: searchEnabled,
      ...(rawSearchToken !== undefined ? { tokenEnv: rawSearchToken } : {}),
      ...(Object.keys(cleanSearchSettings).length > 0 ? { settings: cleanSearchSettings } : {}),
    };
    apps['web-search'] = searchEntry;
    usedIds.add('web-search');
    instanceIdMap['web-search'] = 'web-search';
  }

  // 7. Migrate remaining external / user plugins (`plugins.<userId>` + `extensions.settings.<userId>`).
  const remainingUserIds = new Set<string>();
  for (const id of Object.keys(legacyPlugins)) {
    if (!consumedPluginKeys.has(id) && !BUILTIN_SINGLETON_APPS.has(id) && id !== 'discord') {
      remainingUserIds.add(id);
    }
  }
  for (const id of Object.keys(legacyExtSettings)) {
    if (!consumedPluginKeys.has(id) && !BUILTIN_SINGLETON_APPS.has(id) && id !== 'discord') {
      remainingUserIds.add(id);
    }
  }

  let migratedExternalCount = 0;
  for (const userId of remainingUserIds) {
    if (!validAppId(userId)) {
      throw new Error(`Invalid legacy plugin ID "${userId}".`);
    }
    migratedExternalCount++;
    const manifest = tryReadStaticManifest(userId, searchDirs);
    const { multiInstance, preferredInstanceId } = isKnownMultiInstanceExternal(userId, manifest, options);
    const rawSettings = structuredClone(legacyExtSettings[userId] ?? {});

    let instanceId: string;
    if (multiInstance) {
      const explicitInstance = typeof rawSettings.instance === 'string' && rawSettings.instance.trim()
        ? sanitizeMultiInstanceId(rawSettings.instance, deriveMultiInstanceId(userId).replace(/_main$/, ''))
        : undefined;
      if (Object.hasOwn(rawSettings, 'instance')) delete rawSettings.instance;
      const preferred = explicitInstance ?? preferredInstanceId ?? deriveMultiInstanceId(userId);
      instanceId = allocateMultiInstanceId(preferred, usedIds, warnings, userId);
    } else {
      instanceId = userId;
      if (usedIds.has(instanceId)) {
        throw new Error(`Duplicate App instance ID "${instanceId}" during migration.`);
      }
    }
    usedIds.add(instanceId);

    const entry: Record<string, unknown> = { app: userId };
    if (Object.hasOwn(legacyPlugins, userId)) {
      entry.enabled = legacyPlugins[userId] as boolean;
    }

    // Hoist accountId if present and non-empty.
    if (Object.hasOwn(rawSettings, 'accountId')) {
      const rawAcc = rawSettings.accountId;
      delete rawSettings.accountId;
      if (rawAcc !== undefined && rawAcc !== null && String(rawAcc).trim() !== '') {
        entry.accountId = String(rawAcc).trim();
      }
    }

    // Hoist credential env field (`tokenEnv`, or package-specific `cookieEnv` / `apiKeyEnv` when not retained by schema).
    const credCandidates = PACKAGE_CREDENTIAL_FIELDS[userId] ?? ['tokenEnv'];
    let hoistedTokenEnv: string | undefined;
    for (const field of credCandidates) {
      if (!Object.hasOwn(rawSettings, field)) continue;
      if (field !== 'tokenEnv' && manifestHasSettingsProperty(manifest, field)) {
        continue;
      }
      const val = rawSettings[field];
      delete rawSettings[field];
      if (hoistedTokenEnv === undefined && typeof val === 'string' && val.trim()) {
        hoistedTokenEnv = val.trim();
      }
    }
    if (hoistedTokenEnv !== undefined) {
      if (!CREDENTIAL_ENV_PATTERN.test(hoistedTokenEnv)) {
        throw new Error(`Plugin "${userId}" credential env "${hoistedTokenEnv}" must be an environment variable name.`);
      }
      entry.tokenEnv = hoistedTokenEnv;
    }

    // Map `denyTools` -> `tools: { allow: '*', deny }`.
    if (Object.hasOwn(rawSettings, 'denyTools')) {
      const rawDeny = rawSettings.denyTools;
      delete rawSettings.denyTools;
      if (rawDeny !== undefined) {
        if (!Array.isArray(rawDeny) || rawDeny.some(item => typeof item !== 'string' || !item.trim())) {
          throw new Error(`Legacy extensions.settings["${userId}"].denyTools must be an array of non-empty strings.`);
        }
        if (rawDeny.length > 0) {
          entry.tools = normalizeToolPermissions({ allow: '*', deny: rawDeny });
        }
      }
    }

    if (Object.keys(rawSettings).length > 0) {
      entry.settings = rawSettings;
    }

    apps[instanceId] = entry;
    instanceIdMap[userId] = instanceId;
  }

  // If external plugins were migrated without an explicit `extensions.directory`, preserve an existing `plugins/` folder on disk.
  if (
    migratedExternalCount > 0 &&
    next.appsDirectory === undefined &&
    options.configDir &&
    existsSync(resolve(options.configDir, 'plugins')) &&
    !existsSync(resolve(options.configDir, 'apps'))
  ) {
    next.appsDirectory = 'plugins';
    warnings.push(
      'Detected an existing "plugins" directory alongside migrated external apps; set appsDirectory to "plugins" so existing external packages keep loading until moved to "apps".',
    );
  }

  next.apps = apps;
  return {
    config: next,
    instanceIdMap,
    warnings,
    changed: true,
  };
}

/**
 * Built-in structural validation of a migrated candidate configuration.
 * Ensures zero remaining legacy keys, valid `apps` entries, valid instance IDs,
 * string `accountId` values, valid `tokenEnv` syntax, valid `tools`, and unique `platform:accountId` pairs.
 */
export function validateMigratedConfigShape(
  candidate: Record<string, unknown>,
  options: MigrateConfigOptions = {},
): void {
  if (!isPlainObject(candidate)) {
    throw new Error('Migrated configuration must be a JSON object.');
  }
  const leftover = LEGACY_CONFIG_KEYS.filter(key => Object.hasOwn(candidate, key));
  if (leftover.length > 0) {
    throw new Error(`Migrated configuration still contains legacy key(s): ${leftover.join(', ')}.`);
  }
  if (candidate.appsDirectory !== undefined && (typeof candidate.appsDirectory !== 'string' || !candidate.appsDirectory.trim())) {
    throw new Error('appsDirectory must be a non-empty string.');
  }
  if (candidate.appsDataDirectory !== undefined && (typeof candidate.appsDataDirectory !== 'string' || !candidate.appsDataDirectory.trim())) {
    throw new Error('appsDataDirectory must be a non-empty string.');
  }
  if (
    candidate.appReloadTimeoutMs !== undefined &&
    (typeof candidate.appReloadTimeoutMs !== 'number' ||
      !Number.isSafeInteger(candidate.appReloadTimeoutMs) ||
      candidate.appReloadTimeoutMs < 100 ||
      candidate.appReloadTimeoutMs > 900_000)
  ) {
    throw new Error('appReloadTimeoutMs must be an integer between 100 and 900000.');
  }
  if (!isPlainObject(candidate.apps)) {
    throw new Error('Migrated configuration must contain an "apps" object.');
  }

  const searchDirs = resolveExternalSearchDirs(candidate, options.configDir);
  const seenAccounts = new Set<string>();

  for (const [instanceId, rawEntry] of Object.entries(candidate.apps)) {
    if (typeof rawEntry === 'boolean') {
      if (!validAppId(instanceId)) {
        throw new Error(`Invalid singleton App key "${instanceId}".`);
      }
      if (BUILTIN_MULTI_INSTANCE_APPS.has(instanceId) || Object.hasOwn(CANONICAL_MULTI_INSTANCE_IDS, instanceId)) {
        throw new Error(`Multi-instance app "${instanceId}" cannot use boolean shorthand.`);
      }
      const manifest = tryReadStaticManifest(instanceId, searchDirs);
      if (manifest?.traits?.multiInstance) {
        throw new Error(`Multi-instance app "${instanceId}" cannot use boolean shorthand.`);
      }
      continue;
    }

    if (!isPlainObject(rawEntry)) {
      throw new Error(`apps["${instanceId}"] must be a boolean or configuration object.`);
    }

    const appId = rawEntry.app === undefined ? instanceId : rawEntry.app;
    if (typeof appId !== 'string' || !validAppId(appId)) {
      throw new Error(`apps["${instanceId}"].app "${String(appId)}" is not a valid App ID.`);
    }

    const manifest = tryReadStaticManifest(appId, searchDirs);
    const multiFromKnown =
      BUILTIN_MULTI_INSTANCE_APPS.has(appId) ||
      isKnownMultiInstanceExternal(appId, manifest, options).multiInstance ||
      (rawEntry.app !== undefined && appId !== instanceId);

    if (multiFromKnown && rawEntry.app === undefined) {
      throw new Error(`Multi-instance entry "${instanceId}" must explicitly declare "app": "${appId}".`);
    }
    assertValidInstanceId(instanceId, appId, multiFromKnown);

    if (rawEntry.enabled !== undefined && typeof rawEntry.enabled !== 'boolean') {
      throw new Error(`apps["${instanceId}"].enabled must be a boolean.`);
    }
    if (rawEntry.essential !== undefined && typeof rawEntry.essential !== 'boolean') {
      throw new Error(`apps["${instanceId}"].essential must be a boolean.`);
    }
    if (rawEntry.accountId !== undefined) {
      if (typeof rawEntry.accountId !== 'string' || !rawEntry.accountId.trim() || rawEntry.accountId.length > 256) {
        throw new Error(`apps["${instanceId}"].accountId must be a non-empty string of at most 256 characters.`);
      }
      const platform = manifest?.traits?.account?.platform ?? KNOWN_APP_PLATFORMS[appId];
      if (platform) {
        const accountKey = `${platform}:${rawEntry.accountId}`;
        if (seenAccounts.has(accountKey)) {
          throw new Error(`Duplicate platform account "${accountKey}" in migrated apps configuration.`);
        }
        seenAccounts.add(accountKey);
      }
    }
    if (rawEntry.tokenEnv !== undefined) {
      if (typeof rawEntry.tokenEnv !== 'string' || !CREDENTIAL_ENV_PATTERN.test(rawEntry.tokenEnv)) {
        throw new Error(`apps["${instanceId}"].tokenEnv must use environment variable name syntax.`);
      }
    }
    if (rawEntry.tools !== undefined) {
      normalizeToolPermissions(rawEntry.tools);
    }
    if (rawEntry.settings !== undefined && !isPlainObject(rawEntry.settings)) {
      throw new Error(`apps["${instanceId}"].settings must be an object.`);
    }
  }
}

/** Identify whether a legacy plugin ID is a SnowLuma companion plugin and extract its collision prefix. */
function snowlumaCompanionPrefix(oldPluginId: string): string | undefined {
  for (const suffix of SNOWLUMA_COMPANION_SUFFIXES) {
    if (oldPluginId === suffix || oldPluginId.endsWith(`-${suffix}`)) {
      return SNOWLUMA_COMPANION_COLLISION_PREFIX[suffix];
    }
  }
  return undefined;
}

/** Resolve a legacy `plugin:<oldId>:*` plugin ID to its target App instance ID. */
function resolveTargetInstanceIdForSetting(
  oldPluginId: string,
  instanceIdMap: Readonly<Record<string, string>>,
  searchDirs: readonly string[],
  options?: MigrateConfigOptions,
): string {
  if (Object.hasOwn(instanceIdMap, oldPluginId)) {
    return instanceIdMap[oldPluginId]!;
  }
  if (oldPluginId === 'discord') {
    return 'discord_main';
  }
  if (Object.hasOwn(CANONICAL_MULTI_INSTANCE_IDS, oldPluginId)) {
    return CANONICAL_MULTI_INSTANCE_IDS[oldPluginId]!;
  }
  if (validAppId(oldPluginId)) {
    const manifest = tryReadStaticManifest(oldPluginId, searchDirs);
    const { multiInstance, preferredInstanceId } = isKnownMultiInstanceExternal(oldPluginId, manifest, options);
    if (multiInstance) {
      return preferredInstanceId ?? deriveMultiInstanceId(oldPluginId);
    }
  }
  return oldPluginId;
}

/**
 * Compute deterministic SQLite `settings` migrations (`plugin:<oldId>:*` -> `app:<instanceId>:*`),
 * guaranteeing pre-existing `app:*` rows are never overwritten and sibling companion collisions
 * preserve data via companion sub-prefixes.
 */
function planSettingsMigration(
  db: DatabaseSync,
  instanceIdMap: Readonly<Record<string, string>>,
  searchDirs: readonly string[],
  options: MigrateConfigOptions,
  warnings: string[],
): { planned: PlannedSettingMigration[]; skipped: SkippedSettingEntry[] } {
  const planned: PlannedSettingMigration[] = [];
  const skipped: SkippedSettingEntry[] = [];
  if (!hasTable(db, 'settings')) {
    return { planned, skipped };
  }

  const existingAppKeys = new Set<string>(
    (db.prepare("SELECT key FROM settings WHERE key LIKE 'app:%'").all() as { key: string }[]).map(row => String(row.key)),
  );
  const pluginRows = db
    .prepare("SELECT key, value FROM settings WHERE key LIKE 'plugin:%' ORDER BY key")
    .all() as { key: string; value: string }[];

  const claimedTargets = new Set<string>();

  for (const row of pluginRows) {
    const fromKey = String(row.key);
    const rest = fromKey.slice('plugin:'.length);
    const colon = rest.indexOf(':');
    if (colon <= 0 || colon === rest.length - 1) {
      warnings.push(`Ignored malformed legacy settings key "${fromKey}".`);
      continue;
    }
    const oldPluginId = rest.slice(0, colon);
    const subKey = rest.slice(colon + 1);
    const targetInstanceId = resolveTargetInstanceIdForSetting(oldPluginId, instanceIdMap, searchDirs, options);

    let targetKey = `app:${targetInstanceId}:${subKey}`;

    // Never overwrite a pre-existing `app:*` row.
    if (existingAppKeys.has(targetKey)) {
      skipped.push({
        from: fromKey,
        to: targetKey,
        reason: 'target key already exists',
      });
      warnings.push(`Skipped migrating "${fromKey}" to "${targetKey}" because "${targetKey}" already exists.`);
      continue;
    }

    // If two legacy companion plugins for the same SnowLuma instance wrote the same subKey,
    // disambiguate the second one under its companion sub-prefix instead of overwriting or dropping it.
    if (claimedTargets.has(targetKey)) {
      const companionPrefix = snowlumaCompanionPrefix(oldPluginId);
      if (companionPrefix) {
        const disambiguated = `app:${targetInstanceId}:${companionPrefix}:${subKey}`;
        if (!existingAppKeys.has(disambiguated) && !claimedTargets.has(disambiguated)) {
          warnings.push(
            `Disambiguated colliding companion setting "${fromKey}" to "${disambiguated}" to avoid overwriting "${targetKey}".`,
          );
          targetKey = disambiguated;
        } else {
          skipped.push({
            from: fromKey,
            to: disambiguated,
            reason: 'target key already exists or collided',
          });
          warnings.push(`Skipped migrating "${fromKey}" because "${disambiguated}" already exists.`);
          continue;
        }
      } else {
        skipped.push({
          from: fromKey,
          to: targetKey,
          reason: 'collided with another migrated plugin setting',
        });
        warnings.push(`Skipped migrating "${fromKey}" to "${targetKey}" due to key collision.`);
        continue;
      }
    }

    claimedTargets.add(targetKey);
    planned.push({
      from: fromKey,
      to: targetKey,
      value: String(row.value),
    });
  }

  return { planned, skipped };
}

function archiveWorkingContext(db: DatabaseSync): number {
  if (!hasTable(db, 'working_context')) return 0;
  const checkpoints = db.prepare('SELECT * FROM working_context').all() as Record<string, unknown>[];
  if (checkpoints.length === 0) return 0;

  db.exec(
    'CREATE TABLE IF NOT EXISTS context_records(id TEXT PRIMARY KEY, at INTEGER NOT NULL, message TEXT NOT NULL, source_ids TEXT NOT NULL)',
  );

  const insert = db.prepare('INSERT OR IGNORE INTO context_records VALUES (?,?,?,?)');
  for (const row of checkpoints) {
    let data: unknown;
    try {
      data = JSON.parse(String(row.data));
    } catch {
      data = String(row.data);
    }
    const updatedAt = Number(row.updated_at);
    const sources = isPlainObject(data) && Array.isArray(data.sources) ? data.sources : [];
    const message = {
      role: 'user',
      content: `Archived pre-apps-migration working context (historical only):\n${JSON.stringify({
        identity: row.identity,
        generation: row.generation,
        data,
      })}`,
      timestamp: updatedAt,
    };
    insert.run(`ctx:${sha256Digest(message)}`, updatedAt, JSON.stringify(message), JSON.stringify(sources));
  }

  db.exec('DELETE FROM working_context');
  if (hasTable(db, 'settings')) {
    db.exec("UPDATE settings SET value=CAST(CAST(value AS INTEGER)+1 AS TEXT) WHERE key='generation'");
  }
  return checkpoints.length;
}

function writeFilePrivateSync(filePath: string, content: string): void {
  const fd = openSync(filePath, 'wx', 0o600);
  try {
    writeFileSync(fd, content, 'utf8');
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  chmodSync(filePath, 0o600);
}

function backupTimestamp(): string {
  const iso = new Date().toISOString().replace(/[:.]/g, '').replace('Z', 'Z');
  return `${iso}-${randomUUID().slice(0, 8)}`;
}

/**
 * Perform the safe one-time offline migration from legacy config + SQLite `plugin:*` settings
 * into the unified `App` format (ADR-0031).
 */
export async function migrateApps(configPath: string, options: MigrateAppsOptions = {}): Promise<MigrateAppsResult> {
  const resolvedConfigPath = resolve(configPath);
  const configDir = dirname(resolvedConfigPath);
  const beforeText = readFileSync(resolvedConfigPath, 'utf8');

  let rawConfig: unknown;
  try {
    rawConfig = JSON.parse(beforeText);
  } catch (error) {
    throw new Error(`Invalid JSON in ${resolvedConfigPath}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!isPlainObject(rawConfig)) {
    throw new Error(`Configuration in ${resolvedConfigPath} must be a JSON object.`);
  }

  const rawDatabase = rawConfig.database ?? 'data/life.sqlite';
  if (typeof rawDatabase !== 'string' || !rawDatabase.trim()) {
    throw new Error('database must be a non-empty file path when specified.');
  }
  const databasePath = resolve(configDir, rawDatabase);

  const configOptions: MigrateConfigOptions = {
    configDir,
    ...(options.multiInstanceApps !== undefined ? { multiInstanceApps: options.multiInstanceApps } : {}),
  };

  let lockFd: number | undefined;
  let lockPath: string | undefined;
  let db: DatabaseSync | undefined;
  let tempConfigPath: string | undefined;

  try {
    if (!options.dryRun) {
      if (existsSync(`${databasePath}.identities.lock`)) {
        throw new Error('Identity migration is in progress; wait for it to finish before migrating apps.');
      }
      lockPath = existsSync(dirname(databasePath))
        ? `${databasePath}.apps-migrate.lock`
        : `${resolvedConfigPath}.apps-migrate.lock`;
      lockFd = openSync(lockPath, 'wx', 0o600);
    }

    const dbExists = existsSync(databasePath);
    if (dbExists) {
      db = options.dryRun ? new DatabaseSync(databasePath, { readOnly: true }) : new DatabaseSync(databasePath);
      db.exec('PRAGMA busy_timeout=5000');
      assertDaemonStopped(db);
      if (hasTable(db, 'events')) {
        const version = Number((db.prepare('PRAGMA user_version').get() as { user_version?: unknown } | undefined)?.user_version ?? 0);
        if (version !== 2) {
          throw new Error(
            `Database identity format (user_version=${version}) must be migrated first. Stop the daemon and run identities migrate --config <path> before apps migrate.`,
          );
        }
      }
    }

    // Step 1: Compute pure config conversion.
    const configResult = migrateConfigObject(rawConfig, configOptions);
    const preSettingsWarnings: string[] = [];
    const searchDirs = resolveExternalSearchDirs(configResult.config, configDir);

    // Step 2: Plan SQLite `plugin:*` -> `app:*` settings renames.
    const settingsPlan = db
      ? planSettingsMigration(db, configResult.instanceIdMap, searchDirs, configOptions, preSettingsWarnings)
      : { planned: [], skipped: [] };

    const needsMigration = configResult.changed || settingsPlan.planned.length > 0;
    if (!needsMigration) {
      return {
        migrated: false,
        ...(options.dryRun ? { dryRun: true, candidateConfig: configResult.config } : {}),
        configPath: resolvedConfigPath,
        databasePath,
        instanceIdMap: configResult.instanceIdMap,
        migratedSettingsKeys: [],
        skippedSettingsKeys: settingsPlan.skipped,
        archivedWorkingContextCount: 0,
        warnings: [...configResult.warnings, ...preSettingsWarnings],
      };
    }

    // Step 3: Validate candidate config shape before creating backups or mutating anything.
    validateMigratedConfigShape(configResult.config, configOptions);

    const candidateText = JSON.stringify(configResult.config, null, 2) + '\n';
    const token = randomUUID();

    if (options.dryRun) {
      if (options.validateCandidateConfig) {
        tempConfigPath = `${resolvedConfigPath}.apps-migrate-${token}.tmp`;
        writeFilePrivateSync(tempConfigPath, candidateText);
        await options.validateCandidateConfig(structuredClone(configResult.config), tempConfigPath);
      }
      const pendingContextCount = db && hasTable(db, 'working_context')
        ? Number((db.prepare('SELECT count(*) AS n FROM working_context').get() as { n?: unknown } | undefined)?.n ?? 0)
        : 0;
      return {
        migrated: false,
        dryRun: true,
        configPath: resolvedConfigPath,
        databasePath,
        instanceIdMap: configResult.instanceIdMap,
        migratedSettingsKeys: settingsPlan.planned.map(({ from, to }) => ({ from, to })),
        skippedSettingsKeys: settingsPlan.skipped,
        archivedWorkingContextCount: pendingContextCount,
        warnings: [...configResult.warnings, ...preSettingsWarnings],
        candidateConfig: configResult.config,
      };
    }

    // Step 4: Create `0600` backups before any mutation, including WAL-safe SQLite backup + integrity check.
    const stamp = backupTimestamp();
    let configBackup: string | undefined;
    if (configResult.changed) {
      configBackup = `${resolvedConfigPath}.pre-apps-migration.${stamp}.bak`;
      writeFilePrivateSync(configBackup, beforeText);
    }

    let databaseBackup: string | undefined;
    if (db) {
      databaseBackup = `${databasePath}.pre-apps-migration.${stamp}.bak`;
      await backup(db, databaseBackup);
      chmodSync(databaseBackup, 0o600);
      const checkDb = new DatabaseSync(databaseBackup, { readOnly: true });
      try {
        const integrity = (checkDb.prepare('PRAGMA integrity_check').get() as { integrity_check?: unknown } | undefined)?.integrity_check;
        if (integrity !== 'ok') {
          throw new Error('Database backup failed integrity verification.');
        }
      } finally {
        checkDb.close();
      }
    }

    // Step 5: Write temp candidate config file (same dir, mode 0600, fsynced).
    tempConfigPath = `${resolvedConfigPath}.apps-migrate-${token}.tmp`;
    writeFilePrivateSync(tempConfigPath, candidateText);

    // Step 6: Execute SQLite updates in a single transaction, validate candidate BEFORE commit, then commit & rename.
    let archivedWorkingContextCount = 0;
    const migratedSettingsKeys: MigratedSettingEntry[] = [];
    let skippedSettingsKeys: SkippedSettingEntry[] = settingsPlan.skipped;
    let finalSettingsWarnings: string[] = preSettingsWarnings;

    if (db) {
      db.exec('BEGIN EXCLUSIVE');
      try {
        assertDaemonStopped(db);

        // Re-plan inside the exclusive transaction so concurrent writers cannot have drifted the settings set.
        const txWarnings: string[] = [];
        const txPlan = planSettingsMigration(db, configResult.instanceIdMap, searchDirs, configOptions, txWarnings);
        skippedSettingsKeys = txPlan.skipped;
        finalSettingsWarnings = txWarnings;

        const insertSetting = db.prepare('INSERT INTO settings(key, value) VALUES (?, ?)');
        const deleteSetting = db.prepare('DELETE FROM settings WHERE key=?');
        for (const item of txPlan.planned) {
          insertSetting.run(item.to, item.value);
          deleteSetting.run(item.from);
          migratedSettingsKeys.push({ from: item.from, to: item.to });
        }

        archivedWorkingContextCount = archiveWorkingContext(db);

        // Verify database integrity, foreign keys, and preserved user_version = 2 prior to commit.
        const integrity = (db.prepare('PRAGMA integrity_check').get() as { integrity_check?: unknown } | undefined)?.integrity_check;
        if (integrity !== 'ok') {
          throw new Error('Migrated database failed integrity verification.');
        }
        if (db.prepare('PRAGMA foreign_key_check').all().length > 0) {
          throw new Error('Migrated database has broken foreign keys.');
        }
        if (hasTable(db, 'events')) {
          const version = Number((db.prepare('PRAGMA user_version').get() as { user_version?: unknown } | undefined)?.user_version ?? 0);
          if (version !== 2) {
            throw new Error(`Unexpected SQLite user_version after migration: expected 2, got ${version}.`);
          }
        }

        // Run caller's full candidate config validator BEFORE committing SQLite or touching config.json!
        if (options.validateCandidateConfig) {
          await options.validateCandidateConfig(structuredClone(configResult.config), tempConfigPath);
        }

        if (readFileSync(resolvedConfigPath, 'utf8') !== beforeText) {
          throw new Error('Configuration file changed during migration; aborted without committing.');
        }

        db.exec('COMMIT');
      } catch (error) {
        if (db.isTransaction) {
          db.exec('ROLLBACK');
        }
        throw error;
      }
    } else {
      // Config-only migration (no SQLite DB yet): still run candidate validator and change check before rename.
      if (options.validateCandidateConfig) {
        await options.validateCandidateConfig(structuredClone(configResult.config), tempConfigPath);
      }
      if (readFileSync(resolvedConfigPath, 'utf8') !== beforeText) {
        throw new Error('Configuration file changed during migration; aborted without replacing config.');
      }
    }

    // Step 7: Atomically replace config.json only after DB transaction committed and validation succeeded.
    if (configResult.changed) {
      renameSync(tempConfigPath, resolvedConfigPath);
    }

    return {
      migrated: true,
      configPath: resolvedConfigPath,
      databasePath,
      ...(configBackup !== undefined ? { configBackup } : {}),
      ...(databaseBackup !== undefined ? { databaseBackup } : {}),
      instanceIdMap: configResult.instanceIdMap,
      migratedSettingsKeys,
      skippedSettingsKeys,
      archivedWorkingContextCount,
      warnings: [...configResult.warnings, ...finalSettingsWarnings],
      ...(archivedWorkingContextCount > 0 ? { workingContext: 'archived; rebuilt on next thought' } : {}),
    };
  } finally {
    db?.close();
    if (lockFd !== undefined) {
      try {
        closeSync(lockFd);
      } finally {
        rmSync(lockPath!, { force: true });
      }
    }
    if (tempConfigPath !== undefined) {
      rmSync(tempConfigPath, { force: true });
    }
  }
}

/** Alias exported for CLI and design-doc terminology consistency. */
export const migrateToApps = migrateApps;
