import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import {
  CREDENTIAL_ENV_PATTERN,
  assertValidInstanceId,
  assertValidSettings,
  manifestCredentialFields,
  normalizeToolPermissions,
  validateAccountId,
  validateToolPermissions,
} from './app-manifest.js';
import { AppRegistry } from './app-registry.js';
import type { AppInstanceConfig, AppInstanceEntryConfig, AppsRuntimeConfig } from './app-manager.js';
import { LEGACY_CONFIG_KEYS } from './apps-migration.js';
import { createStaticBuiltinRegistrations } from './apps/index.js';
import { DEFAULT_SNOWLUMA_FEATURES, validateSnowlumaUrl } from './apps/snowluma/manifest.js';
import { validateTelegramApiUrl } from './apps/telegram/client.js';
import { validateApiBaseUrl as validateDiscordApiUrl, validateGatewayUrl as validateDiscordGatewayUrl } from './apps/discord/index.js';
import {
  DEFAULT_DRAWING_DIR,
  DEFAULT_DRAWING_TOKEN_ENV,
  drawingCredentialProblems,
  validateDrawingEndpoint,
} from './apps/drawing/index.js';
import { DEFAULT_WEB_SEARCH_TOKEN_ENV, webSearchCredentialWarnings } from './apps/web-search/index.js';
import {
  coreCredentialFields,
  credentialPaths,
  environmentCredential,
  type CredentialReader,
} from './credentials.js';
import {
  conversationPolicyMode,
  isIgnoredActor,
  type ConversationPolicy,
  type ConversationPolicyMode,
  type PoliciesConfig,
} from './domain.js';
import { parseConversationRef, parsePersonRef, type ConversationType } from './identity.js';
import { atModelPath, independentModelUses, modelReadiness, validateModelConfig, type ModelConfig, type ModelPath } from './model.js';
import { checkSystemPrompt } from './prompts.js';
import { DEFAULT_TIME_ZONE, isValidTimeZone } from './record-format.js';
import { ui } from './ui-language.js';

export {
  LEGACY_CONFIG_KEYS,
  conversationPolicyMode,
  isIgnoredActor,
  type AppInstanceConfig,
  type AppInstanceEntryConfig,
  type AppsRuntimeConfig,
  type ConversationPolicy,
  type ConversationPolicyMode,
  type PoliciesConfig,
};

/** Normalized per-instance entry produced by `loadConfig()`. */
export interface NormalizedAppInstanceConfig extends AppInstanceConfig {
  app: string;
  enabled: boolean;
  essential?: boolean;
  accountId?: string;
  tokenEnv?: string;
  tools: { allow: '*' | string[]; deny: string[] };
  settings: Record<string, unknown>;
}

export interface Config {
  credentialsFile: string;
  uiLanguage: 'en' | 'zh';
  /** IANA timezone used for chat records, life rhythm, and daily call budgets (default Asia/Shanghai). */
  timeZone: string;
  database: string;
  socket: string;
  persona: string;
  /** The operator's own system prompt template from systemPromptFile, in place of the built-in one. */
  systemPrompt?: string;
  /** The management web page, a process apart from the daemon (ADR-0020); service is the systemd user unit it may restart, or null. */
  webui: { host: string; port: number; tokenEnv: string; service: string | null };
  /** Directory containing installed external App packages (`apps/<appId>/`). */
  appsDirectory: string;
  /** Base directory for per-instance isolated App data (`data/apps/<instanceId>/`). */
  appsDataDirectory: string;
  /** Maximum time in ms allowed for hot-reloading Apps between thoughts. */
  appReloadTimeoutMs: number;
  /** Unified map of configured App Instances (both built-in and external, single- and multi-instance). */
  apps: Record<string, NormalizedAppInstanceConfig>;
  /** Operator-configured conversation participation policies and ignored bot actors (ADR-0030). */
  policies: PoliciesConfig;
  model: ModelConfig;
  /** Omitted fields follow the main model and its context policy; model overrides are complete configurations. */
  review?: { model?: ModelConfig; limits?: { contextTokens?: number; outputReserveTokens?: number } };
  /** freeTime: a quiet stretch, drawn between quietMinMs and quietMaxMs each time, offers a life wake at least gapMs from any other, at most perDay a day (ADR-0015). */
  life: { enabled: boolean; allowFiction: boolean; minWakeMs: number; freeTime: { enabled: boolean; quietMinMs: number; quietMaxMs: number; gapMs: number; perDay: number } };
  limits: { batchSize: number; debounceMs: number; maxDelayMs: number; groupDebounceMs?: number; groupMaxDelayMs?: number; ambientDelayMs: number; maxPreemptions: number; tickMs: number; modelCallsPerDay: number | null; actionsPerHour: number | null; runTimeoutMs: number | null; maxTurnsPerRun: number | null; maxImages: number; maxMedia: number; maxMediaBytes: number; maxMediaSeconds: number; contextTokens: number; outputReserveTokens: number; contextSafetyTokens: number };
  compaction: { model?: ModelConfig; contextTokens?: number; keepRecentTokens: number; summaryMaxTokens: number; retries: number; idleRatio: number; idleAfterMs: number };
  memory: { retentionDays: number; recallLimit: number; recentEvents: number; reflectionEveryEvents: number; reflectionMaxHours: number; experienceChars: number; revisitBatch: number };
  development: { entryChars: number; scopeChars: number; personChars: number; people: number; recordLines: number };
  /** Recall by meaning, through an OpenAI-compatible /embeddings endpoint. */
  embedding: { enabled: boolean; baseUrl: string; model: string; apiKeyEnv: string; threshold: number; searchThreshold: number; limit: number; stickerThreshold: number; stickerLimit: number; timeoutMs: number; selfNames: string[] };
}

const ALLOWED_APP_INSTANCE_KEYS = new Set(['app', 'enabled', 'essential', 'accountId', 'tokenEnv', 'tools', 'settings']);
export const SNOWLUMA_EXTRA_OPERATIONS: ReadonlySet<string> = new Set([
  'read_chat_file',
  'search_stickers',
  'view_face',
  'share_qzone_post',
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Build an offline-safe static AppRegistry (built-ins + external `appsDirectory`, zero code execution per ADR-0020). */
export function createConfigAppRegistry(appsDirectory?: string): AppRegistry {
  return new AppRegistry({
    builtins: createStaticBuiltinRegistrations(),
    ...(appsDirectory ? { appsDirectory } : {}),
  });
}

function configBaseDir(
  config: Pick<Config, 'appsDirectory' | 'appsDataDirectory'>,
  baseDir?: string,
): string {
  return baseDir ?? dirname(config.appsDirectory);
}

/**
 * Resolve the fallback directory that `gallery` inherits when its own `settings.dir` is unset
 * (`drawing.settings.dir` -> `data/drawings`). Intentionally ignores `gallery.settings.dir` so
 * removing an explicit gallery override falls back cleanly to `drawing.settings.dir` or the default.
 */
export function resolveDefaultGalleryDirectory(
  config: Pick<Config, 'apps' | 'appsDirectory' | 'appsDataDirectory'>,
  baseDir?: string,
): string {
  const drawingDir = typeof config.apps.drawing?.settings?.dir === 'string' && config.apps.drawing.settings.dir.trim()
    ? config.apps.drawing.settings.dir.trim()
    : undefined;
  return resolve(configBaseDir(config, baseDir), drawingDir ?? DEFAULT_DRAWING_DIR);
}

/** Resolve the effective drawings/gallery directory from unified `config.apps` (`gallery.settings.dir` -> `drawing.settings.dir` -> `data/drawings`). */
export function resolveDrawingsDirectory(
  config: Pick<Config, 'apps' | 'appsDirectory' | 'appsDataDirectory'>,
  baseDir?: string,
): string {
  const galleryDir = typeof config.apps.gallery?.settings?.dir === 'string' && config.apps.gallery.settings.dir.trim()
    ? config.apps.gallery.settings.dir.trim()
    : undefined;
  if (galleryDir) return resolve(configBaseDir(config, baseDir), galleryDir);
  return resolveDefaultGalleryDirectory(config, baseDir);
}

function validateWebSearchUrl(value: unknown): void {
  let url: URL | undefined;
  if (typeof value === 'string') {
    try { url = new URL(value); } catch { /* reported below */ }
  }
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash) {
    throw new Error('web-search.settings.searchUrl must be an HTTP/HTTPS URL without embedded credentials or a fragment.');
  }
}

function readApps(rawApps: unknown, registry: AppRegistry, base: string): Record<string, NormalizedAppInstanceConfig> {
  if (rawApps === undefined) return {};
  if (!isPlainObject(rawApps)) {
    throw new Error('apps must be an object mapping instance IDs to app configurations.');
  }

  const normalized: Record<string, NormalizedAppInstanceConfig> = {};
  const claimedAccounts = new Map<string, string>();

  for (const [instanceId, rawEntry] of Object.entries(rawApps)) {
    const isBool = typeof rawEntry === 'boolean';
    if (!isBool && !isPlainObject(rawEntry)) {
      throw new Error(`apps.${instanceId} must be a boolean (for singletons) or a configuration object.`);
    }

    const obj: Record<string, unknown> = isBool ? { enabled: rawEntry } : rawEntry;
    for (const key of Object.keys(obj)) {
      if (!ALLOWED_APP_INSTANCE_KEYS.has(key)) {
        throw new Error(`Unknown field apps.${instanceId}.${key}.`);
      }
    }

    if (obj.app !== undefined && (typeof obj.app !== 'string' || !obj.app.trim())) {
      throw new Error(`apps.${instanceId}.app must be a non-empty app ID string.`);
    }
    if (obj.enabled !== undefined && typeof obj.enabled !== 'boolean') {
      throw new Error(`apps.${instanceId}.enabled must be a boolean.`);
    }
    if (obj.essential !== undefined && typeof obj.essential !== 'boolean') {
      throw new Error(`apps.${instanceId}.essential must be a boolean.`);
    }
    if (obj.settings !== undefined && !isPlainObject(obj.settings)) {
      throw new Error(`apps.${instanceId}.settings must be an object.`);
    }

    const appId = (obj.app as string | undefined) ?? instanceId;
    const entry = registry.get(appId);
    if (!entry) {
      const discoveryError = registry.error(appId);
      throw new Error(
        discoveryError
          ? `App "${appId}" referenced by apps.${instanceId} failed discovery: ${discoveryError}`
          : `Unknown app "${appId}" referenced by apps.${instanceId}.`,
      );
    }

    const traits = entry.traits;
    if (isBool && traits.multiInstance) {
      throw new Error(
        `Multi-instance app "${entry.id}" cannot use boolean shorthand; configure apps.${instanceId} as an object with "app": "${entry.id}".`,
      );
    }
    if (!isBool && traits.multiInstance && obj.app === undefined) {
      throw new Error(`Multi-instance entry apps.${instanceId} must explicitly specify "app": "${entry.id}".`);
    }
    assertValidInstanceId(instanceId, entry.id, traits.multiInstance);

    const enabled = isBool ? rawEntry : ((obj.enabled as boolean | undefined) ?? true);
    const essential = obj.essential as boolean | undefined;

    if (obj.tokenEnv !== undefined) {
      if (typeof obj.tokenEnv !== 'string' || !CREDENTIAL_ENV_PATTERN.test(obj.tokenEnv)) {
        throw new Error(`apps.${instanceId}.tokenEnv must be an environment variable name.`);
      }
    }
    const tokenEnv = (obj.tokenEnv as string | undefined) ?? traits.account?.defaultTokenEnv;

    let accountId: string | undefined;
    if (traits.account) {
      if (obj.accountId !== undefined) {
        accountId = validateAccountId(obj.accountId, traits.account, `apps.${instanceId}.accountId`);
      } else if (traits.account.required && enabled) {
        throw new Error(`apps.${instanceId} (${entry.id}) requires accountId for platform "${traits.account.platform}".`);
      }
    } else if (obj.accountId !== undefined) {
      throw new Error(`App "${entry.id}" does not declare an account trait; remove accountId from apps.${instanceId}.`);
    }

    if (enabled && traits.account && accountId !== undefined) {
      const key = `${traits.account.platform}:${accountId}`;
      const existing = claimedAccounts.get(key);
      if (existing) {
        throw new Error(`Duplicate platform account "${key}" configured on both "${existing}" and "${instanceId}".`);
      }
      claimedAccounts.set(key, instanceId);
    }

    if (entry.catalogError && enabled) {
      throw new Error(`Invalid catalog for app "${entry.id}": ${entry.catalogError}`);
    }

    const tools = normalizeToolPermissions(obj.tools);
    if (entry.catalog) {
      validateToolPermissions(tools, entry.catalog, entry.id === 'snowluma' ? SNOWLUMA_EXTRA_OPERATIONS : undefined);
    }

    const rawSettings = (obj.settings as Record<string, unknown> | undefined) ?? {};
    const mergedSettings: Record<string, unknown> = {
      ...structuredClone(entry.manifest.defaults ?? {}),
      ...structuredClone(rawSettings),
    };

    if (entry.id === 'snowluma' && isPlainObject(rawSettings.features)) {
      mergedSettings.features = {
        ...DEFAULT_SNOWLUMA_FEATURES,
        ...structuredClone(rawSettings.features),
      };
    }

    if (entry.manifest.configSchema) {
      if (enabled) {
        assertValidSettings(entry.manifest.configSchema, mergedSettings, `apps.${instanceId}.settings`);
      } else if (Object.keys(rawSettings).length > 0) {
        // Still validate user-supplied settings on disabled instances except empty placeholder strings on disabled drawing.
        const candidate =
          entry.id === 'drawing'
            ? {
                ...mergedSettings,
                ...(mergedSettings.baseUrl === '' ? { baseUrl: entry.manifest.defaults?.baseUrl } : {}),
                ...(mergedSettings.model === '' ? { model: entry.manifest.defaults?.model } : {}),
              }
            : mergedSettings;
        assertValidSettings(entry.manifest.configSchema, candidate, `apps.${instanceId}.settings`);
      }
    }

    for (const credField of manifestCredentialFields(entry.manifest)) {
      const fieldValue = mergedSettings[credField];
      if (fieldValue !== undefined && (typeof fieldValue !== 'string' || !CREDENTIAL_ENV_PATTERN.test(fieldValue))) {
        throw new Error(`apps.${instanceId}.settings.${credField} must be an environment variable name.`);
      }
    }

    if (enabled) {
      if (entry.id === 'snowluma') validateSnowlumaUrl(mergedSettings.url);
      else if (entry.id === 'telegram') validateTelegramApiUrl(typeof mergedSettings.url === 'string' ? mergedSettings.url : '');
      else if (entry.id === 'discord') {
        validateDiscordApiUrl(typeof mergedSettings.apiBaseUrl === 'string' ? mergedSettings.apiBaseUrl : '');
        validateDiscordGatewayUrl(typeof mergedSettings.gatewayUrl === 'string' ? mergedSettings.gatewayUrl : '');
      } else if (entry.id === 'drawing') {
        validateDrawingEndpoint(mergedSettings.baseUrl, mergedSettings.model);
      } else if (entry.id === 'web-search') {
        validateWebSearchUrl(mergedSettings.searchUrl);
      }
    }

    if ((entry.id === 'drawing' || entry.id === 'gallery') && typeof mergedSettings.dir === 'string' && mergedSettings.dir.trim()) {
      mergedSettings.dir = resolve(base, mergedSettings.dir.trim());
    }

    normalized[instanceId] = {
      app: entry.id,
      enabled,
      ...(essential !== undefined ? { essential } : {}),
      ...(accountId !== undefined ? { accountId } : {}),
      ...(tokenEnv !== undefined ? { tokenEnv } : {}),
      tools,
      settings: mergedSettings,
    };
  }

  return normalized;
}

/** Validate credentials and static diagnostics across all configured/enabled Apps (used by `validate` and `inspectConfig`). */
export function appCredentials(
  config: Config,
  credential: CredentialReader = environmentCredential,
  registry?: AppRegistry,
): { problems: string[]; warnings: string[] } {
  const effectiveRegistry = registry ?? createConfigAppRegistry(config.appsDirectory);
  const problems: string[] = [];
  const warnings: string[] = [];

  for (const diag of effectiveRegistry.diagnostics()) {
    warnings.push(`App discovery issue (${diag.id}): ${diag.error}`);
  }

  const configuredApps = new Map<string, NormalizedAppInstanceConfig>();
  for (const [id, entry] of Object.entries(config.apps)) {
    configuredApps.set(id, entry);
  }
  // Unconfigured singletons with defaultEnabled: true participate automatically at runtime.
  for (const regEntry of effectiveRegistry.list()) {
    if (!regEntry.traits.multiInstance && regEntry.manifest.defaultEnabled === true && !configuredApps.has(regEntry.id)) {
      configuredApps.set(regEntry.id, {
        app: regEntry.id,
        enabled: true,
        tools: { allow: '*', deny: [] },
        settings: structuredClone(regEntry.manifest.defaults ?? {}),
      });
    }
  }

  for (const [instanceId, instance] of configuredApps) {
    if (!instance.enabled) continue;
    if (instance.app === 'drawing') {
      const tokenEnv =
        instance.tokenEnv
        ?? (typeof instance.settings.apiKeyEnv === 'string' && instance.settings.apiKeyEnv ? instance.settings.apiKeyEnv : undefined)
        ?? DEFAULT_DRAWING_TOKEN_ENV;
      problems.push(...drawingCredentialProblems({ enabled: true, tokenEnv }, credential));
    } else if (instance.app === 'web-search') {
      const tokenEnv =
        instance.tokenEnv
        ?? (typeof instance.settings.searchKeyEnv === 'string' && instance.settings.searchKeyEnv ? instance.settings.searchKeyEnv : undefined)
        ?? DEFAULT_WEB_SEARCH_TOKEN_ENV;
      warnings.push(...webSearchCredentialWarnings({ enabled: true, tokenEnv }, credential));
    } else if (instance.app === 'telegram') {
      const tokenEnv = instance.tokenEnv ?? 'TELEGRAM_BOT_TOKEN';
      if (!/^[0-9]+:[A-Za-z0-9_-]+$/.test(credential(tokenEnv) ?? '')) {
        problems.push(ui(`Missing or invalid credential ${tokenEnv} for ${instanceId}.`, `缺少或无效的 ${instanceId} 凭据 ${tokenEnv}。`));
      }
    } else if (instance.app === 'discord') {
      const tokenEnv = instance.tokenEnv ?? 'DISCORD_BOT_TOKEN';
      if (!credential(tokenEnv)?.trim()) {
        problems.push(ui(`Missing credential ${tokenEnv} for ${instanceId}.`, `缺少 ${instanceId} 所需的凭据 ${tokenEnv}。`));
      }
    } else if (instance.app !== 'snowluma') {
      const regEntry = effectiveRegistry.get(instance.app);
      const tokenEnv = instance.tokenEnv ?? regEntry?.traits.account?.defaultTokenEnv;
      if (regEntry?.traits.account?.required && tokenEnv && !credential(tokenEnv)) {
        warnings.push(ui(`Missing credential ${tokenEnv} for ${instanceId}.`, `缺少 ${instanceId} 所需的凭据 ${tokenEnv}。`));
      }
    }
  }

  return { problems, warnings };
}

export function loadConfig(path: string): Config {
  const parsed = JSON.parse(readFileSync(path, 'utf8'));
  if (!isPlainObject(parsed)) throw new Error('Configuration must be a JSON object.');
  const raw = parsed as Record<string, any>;

  const legacyFound = LEGACY_CONFIG_KEYS.filter(key => Object.hasOwn(raw, key));
  if (legacyFound.length > 0) {
    throw new Error(
      `Configuration contains legacy key(s) (${legacyFound.join(', ')}) and must be migrated to unified apps: stop the daemon and run apps migrate --config <path>.`,
    );
  }

  const base = dirname(resolve(path));
  if (typeof raw.personaFile !== 'string' || !raw.personaFile.trim()) {
    throw new Error('The personaFile configuration must be a non-empty file path.');
  }
  const persona = readFileSync(resolve(base, raw.personaFile), 'utf8');

  for (const field of ['review', 'compaction'] as const) {
    if (raw[field] !== undefined && (!raw[field] || typeof raw[field] !== 'object' || Array.isArray(raw[field]))) {
      throw new Error(`${field} must be an object.`);
    }
  }
  const readModel = (value: any, modelPath: ModelPath) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${modelPath} must be a model configuration object.`);
    const model = { provider: 'openai', id: '', apiKeyEnv: 'MODEL_API_KEY', ...value } as ModelConfig;
    atModelPath(modelPath, () => validateModelConfig(model));
    return model;
  };
  const review = raw.review;
  if (review?.limits !== undefined) {
    if (!review.limits || typeof review.limits !== 'object' || Array.isArray(review.limits)) throw new Error('review.limits must be an object.');
    for (const [key, value] of Object.entries(review.limits)) {
      if (!['contextTokens', 'outputReserveTokens'].includes(key)) throw new Error(`Unknown review.limits.${key}.`);
      if (!Number.isSafeInteger(value) || (value as number) <= 0) throw new Error(`review.limits.${key} must be a positive integer.`);
    }
  }
  if (raw.systemPromptFile !== undefined && (typeof raw.systemPromptFile !== 'string' || !raw.systemPromptFile.trim())) {
    throw new Error('systemPromptFile must be a non-empty file path when set.');
  }

  if (raw.appsDirectory !== undefined && (typeof raw.appsDirectory !== 'string' || !raw.appsDirectory.trim())) {
    throw new Error('appsDirectory must be a non-empty directory path.');
  }
  if (raw.appsDataDirectory !== undefined && (typeof raw.appsDataDirectory !== 'string' || !raw.appsDataDirectory.trim())) {
    throw new Error('appsDataDirectory must be a non-empty directory path.');
  }
  const appsDirectory = resolve(base, raw.appsDirectory ?? 'apps');
  const appsDataDirectory = resolve(base, raw.appsDataDirectory ?? 'data/apps');
  const appReloadTimeoutMs = raw.appReloadTimeoutMs ?? 120_000;
  if (!Number.isSafeInteger(appReloadTimeoutMs) || appReloadTimeoutMs < 100 || appReloadTimeoutMs > 900_000) {
    throw new Error('appReloadTimeoutMs must be between 100 and 900000.');
  }

  const registry = createConfigAppRegistry(appsDirectory);
  const apps = readApps(raw.apps, registry, base);

  const config: Config = {
    credentialsFile: credentialPaths(path, raw.credentialsFile).file,
    uiLanguage: raw.uiLanguage ?? 'en',
    timeZone: raw.timeZone ?? DEFAULT_TIME_ZONE,
    database: resolve(base, raw.database ?? 'data/life.sqlite'),
    socket: resolve(base, raw.socket ?? 'data/control.sock'),
    persona,
    ...(raw.systemPromptFile === undefined ? {} : { systemPrompt: readFileSync(resolve(base, raw.systemPromptFile), 'utf8') }),
    webui: webuiSettings(raw),
    appsDirectory,
    appsDataDirectory,
    appReloadTimeoutMs,
    apps,
    policies: readPolicies(raw.policies),
    model: { provider: 'openai', id: '', apiKeyEnv: 'MODEL_API_KEY', ...raw.model },
    ...(review === undefined
      ? {}
      : {
          review: {
            ...(review.model === undefined ? {} : { model: readModel(review.model, 'review.model') }),
            ...(review.limits === undefined ? {} : { limits: review.limits }),
          },
        }),
    life: {
      enabled: false,
      allowFiction: false,
      minWakeMs: 60_000,
      ...raw.life,
      freeTime: {
        enabled: true,
        quietMinMs: 600_000,
        quietMaxMs: 1_200_000,
        gapMs: 3_600_000,
        perDay: 8,
        ...raw.life?.freeTime,
      },
    },
    limits: {
      batchSize: 20,
      debounceMs: 1200,
      maxDelayMs: 4000,
      ambientDelayMs: 120_000,
      maxPreemptions: 2,
      tickMs: 500,
      modelCallsPerDay: null,
      actionsPerHour: null,
      runTimeoutMs: null,
      maxTurnsPerRun: null,
      maxImages: 4,
      maxMedia: 4,
      maxMediaBytes: 12_000_000,
      maxMediaSeconds: 300,
      contextTokens: 262144,
      outputReserveTokens: 32768,
      contextSafetyTokens: 2048,
      ...raw.limits,
    },
    compaction: {
      keepRecentTokens: 12000,
      summaryMaxTokens: 2048,
      retries: 1,
      idleRatio: 0.85,
      idleAfterMs: 30_000,
      ...raw.compaction,
      ...(raw.compaction?.model === undefined ? {} : { model: readModel(raw.compaction.model, 'compaction.model') }),
    },
    memory: {
      retentionDays: 90,
      recallLimit: 8,
      recentEvents: 30,
      reflectionEveryEvents: 100,
      reflectionMaxHours: 24,
      experienceChars: 600,
      revisitBatch: 4,
      ...raw.memory,
    },
    development: {
      entryChars: 200,
      scopeChars: 2000,
      personChars: 600,
      people: 8,
      recordLines: 200,
      ...raw.development,
    },
    embedding: {
      enabled: false,
      baseUrl: '',
      model: '',
      apiKeyEnv: 'MODEL_API_KEY',
      threshold: 0.65,
      searchThreshold: 0.55,
      limit: 3,
      stickerThreshold: 0.65,
      stickerLimit: 3,
      timeoutMs: 15_000,
      selfNames: [],
      ...raw.embedding,
    },
  };

  if (!['en', 'zh'].includes(config.uiLanguage)) throw new Error('uiLanguage must be en or zh.');
  if (!isValidTimeZone(config.timeZone)) throw new Error(`Invalid timeZone "${String(config.timeZone)}": use an IANA timezone name such as Asia/Shanghai.`);
  if (!config.persona.trim()) throw new Error('The persona content in personaFile must not be empty.');
  if (config.systemPrompt !== undefined) checkSystemPrompt(config.systemPrompt);

  for (const field of ['id', 'provider', 'apiKeyEnv'] as const) {
    if (typeof config.model[field] !== 'string' || !config.model[field]) throw new Error(`model.${field} must not be empty.`);
  }
  validateModelConfig(config.model);

  for (const name of coreCredentialFields.map(([section, field]) => (config as Record<string, any>)[section]?.[field])) {
    if (typeof name !== 'string' || !CREDENTIAL_ENV_PATTERN.test(name)) {
      throw new Error('Credential settings must be environment variable names.');
    }
  }

  const { modelCallsPerDay, actionsPerHour, runTimeoutMs, maxTurnsPerRun, debounceMs, groupDebounceMs, groupMaxDelayMs, maxPreemptions, maxMedia, ...runLimits } = config.limits;
  for (const [key, value] of Object.entries({ modelCallsPerDay, actionsPerHour, runTimeoutMs, maxTurnsPerRun })) {
    if (value !== null && (!Number.isSafeInteger(value) || value <= 0)) throw new Error(`${key} must be a positive integer or null (unlimited).`);
  }
  if (!Number.isSafeInteger(debounceMs) || debounceMs < 0) throw new Error('debounceMs must be a non-negative integer; 0 starts thinking without waiting for quiet.');
  if (groupDebounceMs !== undefined && (!Number.isSafeInteger(groupDebounceMs) || groupDebounceMs < 0)) throw new Error('groupDebounceMs must be a non-negative integer.');
  if (groupMaxDelayMs !== undefined && (!Number.isSafeInteger(groupMaxDelayMs) || groupMaxDelayMs <= 0)) throw new Error('groupMaxDelayMs must be a positive integer.');
  if (!Number.isSafeInteger(maxPreemptions) || maxPreemptions < 0) throw new Error('maxPreemptions must be a non-negative integer; 0 turns preemption off.');
  if (!Number.isSafeInteger(maxMedia) || maxMedia < 0) throw new Error('maxMedia must be a non-negative integer; 0 leaves every voice message to be played on request.');

  const { enabled: _freeTime, ...freeTime } = config.life.freeTime;
  const { revisitBatch, reflectionMaxHours, ...memory } = config.memory;
  if (!Number.isSafeInteger(revisitBatch) || revisitBatch < 0) throw new Error('revisitBatch must be a non-negative integer; 0 stops going back over old memories.');
  if (!Number.isSafeInteger(reflectionMaxHours) || reflectionMaxHours < 0) throw new Error('reflectionMaxHours must be a non-negative integer; 0 disables time-based review fallback.');
  for (const values of [runLimits, memory, config.development, { minWakeMs: config.life.minWakeMs }, freeTime]) {
    for (const [key, value] of Object.entries(values)) {
      if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`${key} must be a positive integer.`);
    }
  }
  if (config.limits.outputReserveTokens + config.limits.contextSafetyTokens >= config.limits.contextTokens) {
    throw new Error('The output reserve and safety margin must sum to less than contextTokens.');
  }
  for (const key of ['keepRecentTokens', 'summaryMaxTokens', 'idleAfterMs'] as const) {
    if (!Number.isSafeInteger(config.compaction[key]) || config.compaction[key] <= 0) throw new Error(`compaction.${key} must be a positive integer.`);
  }
  if (!Number.isSafeInteger(config.compaction.retries) || config.compaction.retries < 0 || config.compaction.retries > 3) {
    throw new Error('compaction.retries must be between 0 and 3.');
  }
  if (typeof config.compaction.idleRatio !== 'number' || !(config.compaction.idleRatio > 0 && config.compaction.idleRatio <= 1)) {
    throw new Error('compaction.idleRatio must be greater than 0 and at most 1.');
  }
  if (config.compaction.contextTokens !== undefined && (!Number.isSafeInteger(config.compaction.contextTokens) || config.compaction.contextTokens <= 0)) {
    throw new Error('compaction.contextTokens must be a positive integer.');
  }
  if (!independentModelUses(config) && config.compaction.summaryMaxTokens > config.limits.outputReserveTokens) {
    throw new Error('summaryMaxTokens cannot exceed outputReserveTokens without an independent compaction budget.');
  }
  if (independentModelUses(config)) {
    const { problems } = modelReadiness(config);
    if (problems.length) throw new Error(problems.join('\n'));
  }

  for (const value of [config.life.enabled, config.life.allowFiction, config.life.freeTime.enabled, config.embedding.enabled]) {
    if (typeof value !== 'boolean') throw new Error('Switches must be boolean values.');
  }
  if (freeTime.quietMinMs > freeTime.quietMaxMs) throw new Error('life.freeTime.quietMinMs cannot exceed quietMaxMs.');

  const embedding = config.embedding;
  if (embedding.enabled) {
    let url: URL | undefined;
    try { url = new URL(embedding.baseUrl); } catch { /* reported below */ }
    if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
      throw new Error('embedding.baseUrl must be an HTTP/HTTPS URL without credentials, query parameters, or a fragment, such as https://api.openai.com/v1.');
    }
    if (typeof embedding.model !== 'string' || !embedding.model.trim()) throw new Error('embedding.model must not be empty.');
  }
  for (const key of ['threshold', 'searchThreshold', 'stickerThreshold'] as const) {
    if (typeof embedding[key] !== 'number' || !(embedding[key] > 0 && embedding[key] < 1)) {
      throw new Error(`embedding.${key} must be between 0 and 1; calibrate it for the embedding model.`);
    }
  }
  for (const key of ['limit', 'stickerLimit'] as const) {
    if (!Number.isSafeInteger(embedding[key]) || embedding[key] <= 0 || embedding[key] > 20) {
      throw new Error(`embedding.${key} must be an integer from 1 to 20.`);
    }
  }
  if (!Number.isSafeInteger(embedding.timeoutMs) || embedding.timeoutMs <= 0) {
    throw new Error('embedding.timeoutMs must be a positive integer.');
  }
  if (!Array.isArray(embedding.selfNames) || embedding.selfNames.some(name => typeof name !== 'string' || !name.trim())) {
    throw new Error('embedding.selfNames must be an array of the names people call the digital life.');
  }
  return config;
}

/** The web page's own settings, readable even when the rest of the configuration is not, so the page can still open to repair it. */
export function webuiSettings(raw: Record<string, any>): Config['webui'] {
  const webui = { host: '127.0.0.1', port: 8848, tokenEnv: 'WEBUI_TOKEN', service: null, ...raw.webui };
  if (typeof webui.host !== 'string' || !webui.host.trim()) throw new Error('webui.host must be a listening address such as 127.0.0.1.');
  if (!Number.isSafeInteger(webui.port) || webui.port <= 0 || webui.port > 65535) throw new Error('webui.port must be a port number.');
  if (typeof webui.tokenEnv !== 'string' || !CREDENTIAL_ENV_PATTERN.test(webui.tokenEnv)) throw new Error('Credential settings must be environment variable names.');
  if (webui.service !== null && (typeof webui.service !== 'string' || !/^[\w@.:-]+$/.test(webui.service))) throw new Error('webui.service must be a systemd user unit name or null.');
  return webui;
}

const policyModes = new Set<ConversationPolicyMode>(['normal', 'addressed-only', 'observe-only']);
const policyTypes = new Set<ConversationType>(['private', 'group', 'channel', 'thread']);

function isValidPolicyPattern(pattern: string): boolean {
  if (pattern === '*' || policyTypes.has(pattern as ConversationType)) return true;
  if (parseConversationRef(pattern)) return true;
  const parts = pattern.split(':');
  if (parts.length !== 4) return false;
  const [platform, account, type, id] = parts as [string, string, string, string];
  if (platform !== '*' && !/^[a-z][a-z0-9_-]*$/.test(platform)) return false;
  if (!account || (account !== '*' && account.length > 256)) return false;
  if (type !== '*' && !policyTypes.has(type as ConversationType)) return false;
  if (!id || (id !== '*' && id.length > 256)) return false;
  return true;
}

function readPolicies(raw: unknown): PoliciesConfig {
  if (raw === undefined) return { conversations: {}, ignoredActors: [] };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('policies must be an object.');
  const obj = raw as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!['conversations', 'ignoredActors'].includes(key)) throw new Error(`Unknown policies.${key}.`);
  }
  const conversations: Record<string, ConversationPolicy> = {};
  if (obj.conversations !== undefined) {
    if (!obj.conversations || typeof obj.conversations !== 'object' || Array.isArray(obj.conversations)) throw new Error('policies.conversations must be an object.');
    for (const [pattern, entry] of Object.entries(obj.conversations as Record<string, unknown>)) {
      if (!isValidPolicyPattern(pattern)) throw new Error(`Invalid policies.conversations key "${pattern}": use a canonical conversation ref, a 4-part wildcard pattern (e.g. qq:900:group:*), a conversation type (group|private|channel|thread), or *.`);
      let mode: unknown;
      if (typeof entry === 'string') mode = entry;
      else if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
        const entryKeys = Object.keys(entry);
        if (entryKeys.some(k => k !== 'mode')) throw new Error(`Unknown field in policies.conversations["${pattern}"].`);
        mode = (entry as Record<string, unknown>).mode;
      } else throw new Error(`policies.conversations["${pattern}"] must be a mode string or { mode }.`);
      if (typeof mode !== 'string' || !policyModes.has(mode as ConversationPolicyMode)) throw new Error(`policies.conversations["${pattern}"].mode must be normal, addressed-only, or observe-only.`);
      conversations[pattern] = { mode: mode as ConversationPolicyMode };
    }
  }
  const ignoredActors: string[] = [];
  if (obj.ignoredActors !== undefined) {
    if (!Array.isArray(obj.ignoredActors)) throw new Error('policies.ignoredActors must be an array of canonical person references.');
    const seen = new Set<string>();
    for (const actor of obj.ignoredActors) {
      if (typeof actor !== 'string' || !parsePersonRef(actor)) throw new Error(`Invalid policies.ignoredActors entry "${String(actor)}": use a canonical person reference such as qq:user:12345.`);
      if (!seen.has(actor)) { seen.add(actor); ignoredActors.push(actor); }
    }
  }
  return { conversations, ignoredActors };
}
