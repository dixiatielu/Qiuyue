import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { APPS, packageApp } from '../packages/build.mjs';
import type { AppHost } from '../src/app-host.js';
import type { AppInstanceEntryConfig, AppsRuntimeConfig } from '../src/app-manager.js';
import type { SnowLumaClientLike, SnowlumaClientFactoryOptions } from '../src/apps/snowluma/index.js';

export const PACKAGED_APP_IDS: readonly string[] = APPS;

const bundleCache = new Map<string, Promise<Record<string, string>>>();

/**
 * Install the exact self-contained SDK v3 external App bundle (`index.mjs`, `app.json`, `catalog.json`)
 * into `<appsDirectory>/<id>/`, mirroring an operator installation outside the checkout.
 */
export async function installPackagedApp(appsDirectory: string, id: string): Promise<string> {
  if (!bundleCache.has(id)) {
    bundleCache.set(id, packageApp(id) as Promise<Record<string, string>>);
  }
  const files = await bundleCache.get(id)!;
  const targetDir = join(appsDirectory, id);
  mkdirSync(targetDir, { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    const dest = join(targetDir, name);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, content);
  }
  return targetDir;
}

/** Install all 5 external optional Apps into `<appsDirectory>/`. */
export async function installAllPackagedApps(appsDirectory: string): Promise<string[]> {
  return Promise.all(PACKAGED_APP_IDS.map(id => installPackagedApp(appsDirectory, id)));
}

export interface AppTestRuntimeConfig extends AppsRuntimeConfig {
  adapters: unknown[];
  credentialsFile: string;
  uiLanguage: 'en' | 'zh';
  timeZone: string;
  database: string;
  socket: string;
  persona: string;
  webui: { host: string; port: number; tokenEnv: string; service: string | null };
  policies: { conversations: Record<string, { mode: 'normal' | 'addressed-only' | 'observe-only' }>; ignoredActors: string[] };
  model: { provider: string; id: string; apiKeyEnv: string; cacheRetention?: 'none' | 'short' | 'long' };
  life: {
    enabled: boolean;
    allowFiction: boolean;
    minWakeMs: number;
    freeTime: { enabled: boolean; quietMinMs: number; quietMaxMs: number; gapMs: number; perDay: number };
  };
  limits: {
    batchSize: number;
    debounceMs: number;
    maxDelayMs: number;
    ambientDelayMs: number;
    maxPreemptions: number;
    tickMs: number;
    modelCallsPerDay: number | null;
    actionsPerHour: number | null;
    runTimeoutMs: number | null;
    maxTurnsPerRun: number | null;
    maxImages: number;
    maxMedia: number;
    maxMediaBytes: number;
    maxMediaSeconds: number;
    contextTokens: number;
    outputReserveTokens: number;
    contextSafetyTokens: number;
  };
  compaction: {
    keepRecentTokens: number;
    summaryMaxTokens: number;
    retries: number;
    idleRatio: number;
    idleAfterMs: number;
  };
  memory: {
    retentionDays: number;
    recallLimit: number;
    recentEvents: number;
    reflectionEveryEvents: number;
    reflectionMaxHours: number;
    experienceChars: number;
    revisitBatch: number;
  };
  development: {
    entryChars: number;
    scopeChars: number;
    personChars: number;
    people: number;
    recordLines: number;
  };
  embedding: {
    enabled: boolean;
    baseUrl: string;
    model: string;
    apiKeyEnv: string;
    threshold: number;
    searchThreshold: number;
    limit: number;
    stickerThreshold: number;
    stickerLimit: number;
    timeoutMs: number;
    selfNames: string[];
  };
}

/**
 * Build a self-contained runtime config for App SDK v3 tests with zero legacy module imports.
 */
export function makeAppTestConfig(overrides: {
  appsDirectory?: string;
  appsDataDirectory?: string;
  appReloadTimeoutMs?: number;
  apps?: Record<string, AppInstanceEntryConfig>;
  limits?: Partial<AppTestRuntimeConfig['limits']>;
} = {}): AppTestRuntimeConfig {
  const scratch = join(tmpdir(), `qiuyue-app-test-${process.pid}-${crypto.randomUUID()}`);
  return {
    appsDirectory: overrides.appsDirectory ?? join(scratch, 'apps'),
    appsDataDirectory: overrides.appsDataDirectory ?? join(scratch, 'data'),
    appReloadTimeoutMs: overrides.appReloadTimeoutMs ?? 30_000,
    apps: overrides.apps ?? {},
    adapters: [],
    credentialsFile: join(scratch, 'credentials.json'),
    uiLanguage: 'en',
    timeZone: 'Asia/Shanghai',
    database: join(scratch, 'life.sqlite'),
    socket: join(scratch, 'control.sock'),
    persona: 'Qiuyue, a virtual singer with her own interests and daily life.',
    webui: { host: '127.0.0.1', port: 0, tokenEnv: 'WEBUI_TOKEN', service: null },
    policies: { conversations: {}, ignoredActors: [] },
    model: { provider: 'openai', id: 'faux-model', apiKeyEnv: 'MODEL_API_KEY', cacheRetention: 'none' },
    life: {
      enabled: false,
      allowFiction: false,
      minWakeMs: 60_000,
      freeTime: { enabled: true, quietMinMs: 600_000, quietMaxMs: 1_200_000, gapMs: 3_600_000, perDay: 8 },
    },
    limits: {
      batchSize: 20,
      debounceMs: 0,
      maxDelayMs: 4000,
      ambientDelayMs: 120_000,
      maxPreemptions: 2,
      tickMs: 10_000,
      modelCallsPerDay: null,
      actionsPerHour: null,
      runTimeoutMs: null,
      maxTurnsPerRun: null,
      maxImages: 4,
      maxMedia: 4,
      maxMediaBytes: 12_000_000,
      maxMediaSeconds: 300,
      contextTokens: 262_144,
      outputReserveTokens: 32_768,
      contextSafetyTokens: 2048,
      ...overrides.limits,
    },
    compaction: {
      keepRecentTokens: 12_000,
      summaryMaxTokens: 2048,
      retries: 1,
      idleRatio: 0.85,
      idleAfterMs: 30_000,
    },
    memory: {
      retentionDays: 90,
      recallLimit: 8,
      recentEvents: 30,
      reflectionEveryEvents: 100,
      reflectionMaxHours: 24,
      experienceChars: 600,
      revisitBatch: 4,
    },
    development: {
      entryChars: 200,
      scopeChars: 2000,
      personChars: 600,
      people: 8,
      recordLines: 200,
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
    },
  };
}

/**
 * Transparently adapt `AppHost` for `createTools` / `PiBrain` across both pre- and post-cutover host interfaces.
 */
export function asToolsHost(host: AppHost): any {
  return new Proxy(host as any, {
    get(target, prop, receiver) {
      if (prop in target) {
        const value = Reflect.get(target, prop, target);
        return typeof value === 'function' ? value.bind(target) : value;
      }
      if (prop === 'emojiNames') return async () => ({});
      if (prop === 'supplementalImages') return () => [];
      if (prop === 'actionCaption') return () => undefined;
      if (prop === 'imageViewer') return () => undefined;
      return Reflect.get(target, prop, receiver);
    },
  });
}

/** Build a lightweight mock SnowLuma WebSocket client factory for built-in `snowluma` App tests. */
export function makeMockSnowlumaClientFactory(
  handler: (instanceId: string, action: string, params: Record<string, unknown>) => Promise<unknown>,
) {
  return (options: SnowlumaClientFactoryOptions): SnowLumaClientLike => {
    let connected = false;
    return {
      get isConnected() { return connected; },
      async connect() { connected = true; },
      close() { connected = false; },
      async getLoginInfo() { return { user_id: Number(options.accountId), nickname: 'Qiuyue' }; },
      async raw(action, params = {}) {
        return handler(options.instanceId, action, params);
      },
      stream() {
        return (async function* () {})();
      },
      onEvent() { return () => {}; },
      on() { return () => {}; },
    };
  };
}
