/**
 * Multi-instance App lifecycle and hot-reload manager (`AppManager`).
 *
 * Enforces:
 * - Instance key validation (`multiInstance: true` vs singleton) and `accountIdPattern` validation
 * - Global `${platform}:${accountId}` uniqueness across ALL active instances (even across apps)
 * - `essential` fail-fast startup vs non-essential fault isolation (with instance-level override)
 * - `reload: 'hot'` between-thought hot reload with fresh snapshots, AbortSignal disposal, and rollback
 * - `reload: 'restart'` gating refusing hot reload with clear `restartRequired` status/reason
 */
import { join } from 'node:path';
import { waitFor } from './async.js';
import { checkCredentialName, environmentCredential, type CredentialReader } from './credentials.js';
import { errorText } from './domain.js';
import { digest, type Store } from './store.js';
import type {
  AppAccount,
  AppCategory,
  AppDefinition,
  AppPermissions,
  AppReloadMode,
} from './app-sdk.js';
import {
  assertValidInstanceId,
  assertValidSettings,
  normalizeToolPermissions,
  resolveAppTraits,
  validateAccountId,
  validateToolPermissions,
  type ResolvedAppTraits,
} from './app-manifest.js';
import { AppRegistry, type AppOrigin, type AppRegistryEntry } from './app-registry.js';
import { appSource, assertCompatibleDefinition, loadExternalAppModule } from './app-loader.js';
import {
  AppHost,
  createAppInstance,
  createDisabledAppInstance,
  type ActivityPrompt,
  type AppRuntimeInstance,
} from './app-host.js';

const SNOWLUMA_EXTRA_OPERATIONS: ReadonlySet<string> = new Set([
  'read_chat_file',
  'search_stickers',
  'view_face',
  'share_qzone_post',
]);

export interface AppInstanceConfig {
  /** Target App ID. Optional for singleton apps (defaults to the instance key). */
  app?: string;
  enabled?: boolean;
  accountId?: string;
  tokenEnv?: string;
  /** Instance-level override of `traits.essential`. */
  essential?: boolean;
  tools?: Partial<AppPermissions>;
  settings?: Record<string, unknown>;
}

/** Singleton apps also support boolean shorthand (`"gallery": true`). */
export type AppInstanceEntryConfig = boolean | AppInstanceConfig;

export interface AppsRuntimeConfig {
  appsDirectory: string;
  appsDataDirectory: string;
  appReloadTimeoutMs: number;
  apps: Record<string, AppInstanceEntryConfig>;
}

/** Thought-boundary synchronization hook (matched by `LifeRuntime.maintain`). */
export interface AppMaintenanceGate {
  maintain<T>(signal: AbortSignal, change: () => Promise<T>): Promise<T>;
}

export interface AppInstanceStatus {
  readonly instanceId: string;
  readonly appId: string;
  readonly origin: AppOrigin | 'unknown';
  readonly name: string;
  readonly version: string | null;
  readonly category?: AppCategory;
  readonly state: 'running' | 'disabled' | 'failed' | 'unloaded';
  readonly reload: AppReloadMode;
  readonly restartRequired: boolean;
  readonly essential: boolean;
  readonly account?: AppAccount;
  readonly loadedAt: number | null;
  readonly sourceHash?: string;
  readonly pending: boolean;
  readonly error: string | null;
}

export interface AppReloadResult {
  readonly id: string;
  readonly target: string;
  readonly status: 'done' | 'restart_required' | 'failed';
  readonly startedAt: number;
  readonly finishedAt: number;
  readonly changed: string[];
  readonly skippedRestartRequired: string[];
  readonly restartRequired: boolean;
  readonly contextReset: boolean;
  readonly reason?: string;
  readonly error?: string;
  readonly cleanupErrors: string[];
}

export interface AppManagerStatus {
  readonly ready: boolean;
  readonly apps: AppInstanceStatus[];
  readonly discovered: AppRegistryEntry[];
  readonly diagnostics: ReturnType<AppRegistry['diagnostics']>;
  readonly restartRequired: string[];
  readonly lastReload: AppReloadResult | null;
  readonly configError?: string;
}

export interface AppManagerOptions {
  readonly config: AppsRuntimeConfig;
  readonly registry: AppRegistry;
  readonly host: AppHost;
  readonly store: Store;
  readonly readConfig?: () => AppsRuntimeConfig;
  readonly credential?: CredentialReader;
  readonly readCredentials?: () => CredentialReader;
}

interface ResolvedInstancePlan {
  readonly instanceId: string;
  readonly appId: string;
  readonly entry?: AppRegistryEntry;
  readonly traits?: ResolvedAppTraits;
  readonly enabled: boolean;
  readonly essential: boolean;
  readonly account?: AppAccount;
  readonly tokenEnv?: string;
  readonly permissions: { allow: '*' | string[]; deny: string[] };
  readonly settings: Record<string, unknown>;
  readonly fingerprint: string;
  readonly validationError?: string;
}

interface InstalledRecord {
  readonly instance: AppRuntimeInstance;
  readonly origin: AppOrigin;
  readonly loadedAt: number;
  readonly fingerprint: string;
  readonly sourceHash?: string;
}

export class AppManager {
  private config: AppsRuntimeConfig;
  readonly registry: AppRegistry;
  readonly host: AppHost;
  private readonly store: Store;
  private readonly readConfig: () => AppsRuntimeConfig;
  private readonly credential: CredentialReader;
  private readonly readCredentials: () => CredentialReader;

  private readonly installed = new Map<string, InstalledRecord>();
  private readonly errors = new Map<string, string>();
  private gate?: AppMaintenanceGate;
  private refresh?: () => boolean;
  private prompts?: () => ActivityPrompt[];
  private activeReload?: Promise<AppReloadResult>;
  private reloadController?: AbortController;
  private ready = false;
  private stopped = false;
  private lastReload?: AppReloadResult;

  constructor(options: AppManagerOptions) {
    this.config = structuredClone(options.config);
    this.registry = options.registry;
    this.host = options.host;
    this.store = options.store;
    this.readConfig = options.readConfig ?? (() => structuredClone(this.config));
    this.credential = options.credential ?? environmentCredential;
    this.readCredentials = options.readCredentials ?? (() => this.credential);
  }

  /** Connect the thought-boundary maintenance gate (e.g. `LifeRuntime`), working-context refresh callback, and optional prompt preview callback. */
  connect(gate: AppMaintenanceGate, refresh?: () => boolean, prompts?: () => ActivityPrompt[]): void {
    this.gate = gate;
    this.refresh = refresh;
    this.prompts = prompts;
  }

  /** Wait for any in-flight reload operation to finish. */
  async settled(): Promise<void> {
    await this.activeReload?.catch(() => {});
  }

  /** Control-socket command dispatcher for `apps list|status|reload|prompts|notes|manage`. */
  request(args: string[]): unknown {
    const [sub, target, ...rest] = args;
    if (sub === 'list') {
      if (target !== undefined) throw new Error('Usage: apps list');
      return this.list();
    }
    if (sub === 'status') {
      if (target !== undefined) throw new Error('Usage: apps status');
      return this.status();
    }
    if (sub === 'prompts') {
      if (target !== undefined) throw new Error('Usage: apps prompts');
      return this.prompts?.() ?? [];
    }
    if (sub === 'notes') {
      if (target !== undefined) throw new Error('Usage: apps notes');
      return this.host.platformNotes();
    }
    if (sub === 'manage') {
      const [command, payload] = rest;
      if (!target || !command || rest.length > 2) throw new Error('Usage: apps manage <instanceId> <command> [json]');
      const parsed = payload ? JSON.parse(payload) : {};
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('Management arguments must be a JSON object.');
      }
      return this.host.manage(target, command, parsed as Record<string, any>);
    }
    if (sub === 'reload') {
      if (rest.length > 0) throw new Error('Usage: apps reload [instanceId|all]');
      return this.reload(target ?? 'all');
    }
    throw new Error('Usage: apps list | apps status | apps reload [instanceId|all]');
  }

  private planInstance(instanceId: string, raw: AppInstanceEntryConfig): ResolvedInstancePlan {
    const isBool = typeof raw === 'boolean';
    const obj: AppInstanceConfig = isBool ? { enabled: raw } : (raw ?? {});
    const requestedAppId = obj.app ?? instanceId;
    const entry = this.registry.get(requestedAppId);
    const baseFingerprint = digest({ instanceId, raw });

    if (!entry) {
      const regError = this.registry.error(requestedAppId);
      const enabled = isBool ? raw : (obj.enabled ?? true);
      return {
        instanceId,
        appId: requestedAppId,
        enabled,
        essential: obj.essential ?? false,
        permissions: { allow: '*', deny: [] },
        settings: {},
        fingerprint: baseFingerprint,
        validationError: regError
          ? `App "${requestedAppId}" failed discovery: ${regError}`
          : `Unknown app "${requestedAppId}" referenced by instance "${instanceId}".`,
      };
    }

    const traits = entry.traits;
    const enabled = isBool ? raw : (obj.enabled ?? true);
    const essential = obj.essential ?? traits.essential;

    try {
      if (isBool && traits.multiInstance) {
        throw new Error(`Multi-instance app "${entry.id}" cannot use boolean shorthand; provide an object with "app: \\"${entry.id}\\"".`);
      }
      if (!isBool && traits.multiInstance && obj.app === undefined) {
        throw new Error(`Multi-instance entry "${instanceId}" must explicitly specify "app: \\"${entry.id}\\"".`);
      }
      assertValidInstanceId(instanceId, entry.id, traits.multiInstance);

      if (obj.tokenEnv !== undefined) {
        if (typeof obj.tokenEnv !== 'string') {
          throw new Error(`Invalid tokenEnv for "${instanceId}": must be a credential environment variable name.`);
        }
        checkCredentialName(obj.tokenEnv);
      }
      const tokenEnv = obj.tokenEnv ?? traits.account?.defaultTokenEnv;

      if (entry.catalogError && enabled) {
        throw new Error(`Invalid catalog for app "${entry.id}": ${entry.catalogError}`);
      }

      const permissions = normalizeToolPermissions(obj.tools);
      if (enabled && entry.catalog) {
        validateToolPermissions(permissions, entry.catalog, entry.id === 'snowluma' ? SNOWLUMA_EXTRA_OPERATIONS : undefined);
      }

      let account: AppAccount | undefined;
      if (traits.account) {
        if (obj.accountId !== undefined) {
          const validAccountId = validateAccountId(obj.accountId, traits.account, `${instanceId}.accountId`);
          account = { platform: traits.account.platform, accountId: validAccountId };
        } else if (traits.account.required && enabled) {
          throw new Error(`App instance "${instanceId}" (${entry.id}) requires accountId for platform "${traits.account.platform}".`);
        }
      } else if (obj.accountId !== undefined) {
        throw new Error(`App "${entry.id}" does not declare an account trait; remove accountId from "${instanceId}".`);
      }

      const settings = { ...entry.manifest.defaults, ...(obj.settings ?? {}) };
      if (enabled && entry.manifest.configSchema) {
        assertValidSettings(entry.manifest.configSchema, settings, `${instanceId}.settings`);
      }

      const fingerprint = digest({
        app: entry.id,
        enabled,
        accountId: account?.accountId,
        tokenEnv,
        essential,
        permissions,
        settings,
      });

      return {
        instanceId,
        appId: entry.id,
        entry,
        traits,
        enabled,
        essential,
        ...(account ? { account } : {}),
        ...(tokenEnv ? { tokenEnv } : {}),
        permissions,
        settings,
        fingerprint,
      };
    } catch (error) {
      return {
        instanceId,
        appId: entry.id,
        entry,
        traits,
        enabled,
        essential,
        permissions: { allow: '*', deny: [] },
        settings: {},
        fingerprint: baseFingerprint,
        validationError: errorText(error),
      };
    }
  }

  private collectPlans(cfg: AppsRuntimeConfig): ResolvedInstancePlan[] {
    const plans: ResolvedInstancePlan[] = [];
    const seen = new Set<string>();

    for (const [instanceId, raw] of Object.entries(cfg.apps)) {
      seen.add(instanceId);
      plans.push(this.planInstance(instanceId, raw));
    }

    // Unconfigured singletons that explicitly declare `defaultEnabled: true` participate automatically.
    for (const entry of this.registry.list()) {
      if (!entry.traits.multiInstance && entry.manifest.defaultEnabled === true && !seen.has(entry.id)) {
        seen.add(entry.id);
        plans.push(this.planInstance(entry.id, { app: entry.id, enabled: true }));
      }
    }

    return plans;
  }

  /** Enforce global `${platform}:${accountId}` uniqueness across ALL enabled instances (even across different apps). */
  private assertGlobalAccountUniqueness(plans: readonly ResolvedInstancePlan[]): void {
    const claimed = new Map<string, string>();
    for (const plan of plans) {
      if (!plan.enabled || !plan.account) continue;
      const key = `${plan.account.platform}:${plan.account.accountId}`;
      const existing = claimed.get(key);
      if (existing) {
        throw new Error(`Duplicate platform account "${key}" configured on both "${existing}" and "${plan.instanceId}".`);
      }
      claimed.set(key, plan.instanceId);
    }
  }

  private async instantiatePlan(
    plan: ResolvedInstancePlan,
    cfg: AppsRuntimeConfig,
    credential: CredentialReader,
    signal: AbortSignal,
  ): Promise<InstalledRecord> {
    const dataDirectory = join(cfg.appsDataDirectory, plan.instanceId);

    if (!plan.enabled) {
      const manifest = plan.entry?.manifest ?? { id: plan.appId, apiVersion: 3 as const };
      return {
        instance: createDisabledAppInstance({
          instanceId: plan.instanceId,
          manifest,
          traits: plan.entry?.traits,
          essential: plan.essential,
          account: plan.account,
          dataDirectory,
        }),
        origin: plan.entry?.origin ?? 'external',
        loadedAt: Date.now(),
        fingerprint: plan.fingerprint,
      };
    }

    if (plan.validationError) {
      throw new Error(plan.validationError);
    }
    const entry = plan.entry!;

    let definition: AppDefinition;
    let sourceHash: string | undefined;
    let onCleanup: (() => void) | undefined;
    let appDirectory = entry.directory ?? cfg.appsDirectory;

    if (entry.origin === 'builtin') {
      const resolved = await this.registry.resolveBuiltinDefinition(entry.id);
      if (!resolved) throw new Error(`Built-in app "${entry.id}" has no executable definition.`);
      definition = assertCompatibleDefinition(resolved, entry.manifest);
    } else {
      if (!entry.directory) throw new Error(`External app "${entry.id}" has no source directory.`);
      const loaded = await loadExternalAppModule(entry.id, entry.directory, signal);
      definition = loaded.definition;
      sourceHash = loaded.sourceHash;
      onCleanup = loaded.cleanup;
      appDirectory = loaded.directory;
      // Validate tools against the snapshot's catalog too in case catalog.json changed between scan and snapshot.
      if (loaded.catalog) {
        try {
          validateToolPermissions(plan.permissions, loaded.catalog);
        } catch (error) {
          loaded.cleanup();
          throw error;
        }
      }
    }

    const instance = await createAppInstance({
      definition,
      instanceId: plan.instanceId,
      traits: entry.traits,
      essential: plan.essential,
      enabled: true,
      account: plan.account,
      tokenEnv: plan.tokenEnv,
      settings: plan.settings,
      permissions: plan.permissions,
      directory: appDirectory,
      dataDirectory,
      store: this.store,
      credential,
      setupSignal: signal,
      host: this.host,
      onCleanup,
    });

    return {
      instance,
      origin: entry.origin,
      loadedAt: Date.now(),
      fingerprint: plan.fingerprint,
      ...(sourceHash !== undefined ? { sourceHash } : {}),
    };
  }

  private recordError(instanceId: string, error: unknown): void {
    const message = errorText(error);
    this.errors.set(instanceId, message);
    this.store.log('app_error', { instance: instanceId, message });
  }

  /**
   * Start all configured App Instances:
   * - Enforces global `${platform}:${accountId}` uniqueness before activating any instance.
   * - If an `essential` instance fails setup or `onStart`, aborts startup cleanly and disposes already-started instances.
   * - If a non-essential instance fails, isolates the error, cleans it up, records its error status, and keeps the daemon healthy.
   */
  async start(): Promise<void> {
    if (this.ready || this.stopped) {
      throw new Error('AppManager has already started or stopped.');
    }
    this.registry.refresh();
    const plans = this.collectPlans(this.config);
    this.assertGlobalAccountUniqueness(plans);

    const staged: InstalledRecord[] = [];
    const started: InstalledRecord[] = [];

    const abortStartup = async () => {
      const toStop = [...new Set([...started, ...staged].map(record => record.instance))];
      await Promise.allSettled(toStop.map(instance => waitFor(instance.stop(), AbortSignal.timeout(5000))));
      this.host.install([]);
      this.installed.clear();
    };

    for (const plan of plans) {
      let record: InstalledRecord | undefined;
      try {
        record = await this.instantiatePlan(
          plan,
          this.config,
          this.credential,
          AbortSignal.timeout(this.config.appReloadTimeoutMs),
        );
        staged.push(record);
        // Validate against already staged instances before starting (catches tool name collisions early).
        this.host.validate(staged.map(item => item.instance));
        if (plan.enabled) {
          await waitFor(record.instance.start(), AbortSignal.timeout(this.config.appReloadTimeoutMs));
          started.push(record);
        }
        this.errors.delete(plan.instanceId);
      } catch (error) {
        if (record) {
          const idx = staged.indexOf(record);
          if (idx >= 0) staged.splice(idx, 1);
          try { await waitFor(record.instance.stop(), AbortSignal.timeout(5000)); } catch { /* preserve startup error */ }
        }
        if (plan.essential) {
          this.recordError(plan.instanceId, error);
          await abortStartup();
          throw error;
        }
        this.recordError(plan.instanceId, error);
      }
    }

    try {
      this.host.install(staged.map(item => item.instance));
    } catch (error) {
      await abortStartup();
      throw error;
    }

    for (const record of staged) {
      this.installed.set(record.instance.instanceId, record);
    }
    this.refresh?.();
    this.ready = true;
  }

  /** List status for every configured, running, or failed App Instance. */
  list(): AppInstanceStatus[] {
    let desired = this.config;
    try { desired = this.readConfig(); } catch { /* fall back to running config when saved config is invalid */ }
    this.registry.refresh();

    const desiredPlans = new Map(this.collectPlans(desired).map(plan => [plan.instanceId, plan]));
    const ids = [...new Set([...this.installed.keys(), ...desiredPlans.keys(), ...this.errors.keys()])];

    return ids.map(instanceId => {
      const running = this.installed.get(instanceId);
      const desiredPlan = desiredPlans.get(instanceId);
      const entry = desiredPlan?.entry ?? (running ? this.registry.get(running.instance.appId) : undefined);
      const appId = running?.instance.appId ?? desiredPlan?.appId ?? instanceId;
      const origin: AppOrigin | 'unknown' = running?.origin ?? entry?.origin ?? 'unknown';
      const reload: AppReloadMode = running?.instance.traits.reload ?? entry?.traits.reload ?? 'hot';
      const essential = running?.instance.essential ?? desiredPlan?.essential ?? entry?.traits.essential ?? false;
      const account = running?.instance.account ?? desiredPlan?.account;

      let pending = false;
      let sourceError: string | undefined;
      if (running && !desiredPlan) {
        pending = true;
      } else if (!running && desiredPlan?.enabled) {
        pending = true;
      } else if (running && desiredPlan) {
        if (running.fingerprint !== desiredPlan.fingerprint) pending = true;
        if (running.origin === 'external' && desiredPlan.enabled && entry?.directory) {
          try {
            if (appSource(entry.directory).hash !== running.sourceHash) pending = true;
          } catch (error) {
            sourceError = errorText(error);
            pending = true;
          }
        }
      }

      const state: AppInstanceStatus['state'] = running
        ? running.instance.enabled() ? 'running' : 'disabled'
        : this.errors.has(instanceId) ? 'failed' : 'unloaded';

      return {
        instanceId,
        appId,
        origin,
        name: entry?.manifest.name ?? running?.instance.manifest.name ?? appId,
        version: entry?.manifest.version ?? running?.instance.manifest.version ?? (origin === 'builtin' ? 'built-in' : null),
        ...(entry?.manifest.category !== undefined ? { category: entry.manifest.category } : {}),
        state,
        reload,
        restartRequired: reload === 'restart',
        essential,
        ...(account ? { account } : {}),
        loadedAt: running?.loadedAt ?? null,
        ...(running?.sourceHash !== undefined ? { sourceHash: running.sourceHash } : {}),
        pending,
        error: this.errors.get(instanceId) ?? desiredPlan?.validationError ?? sourceError ?? null,
      };
    });
  }

  /** Full manager status snapshot (instances, discovered apps, diagnostics, restart-required list, last reload). */
  status(): AppManagerStatus {
    let configError: string | undefined;
    try { this.readConfig(); } catch (error) { configError = errorText(error); }
    const apps = this.list();
    const restartRequired = apps
      .filter(item => item.restartRequired && item.pending)
      .map(item => item.instanceId);
    return {
      ready: this.ready && !this.stopped,
      apps,
      discovered: this.registry.list(),
      diagnostics: this.registry.diagnostics(),
      restartRequired,
      lastReload: this.lastReload ?? null,
      ...(configError !== undefined ? { configError } : {}),
    };
  }

  /**
   * Reload a single hot-reloadable App Instance or `'all'` hot-reloadable instances between thoughts.
   *
   * - Instances with `reload: 'restart'` refuse hot reload with `status: 'restart_required'` and clear `reason`.
   * - Waits on the connected `AppMaintenanceGate` (`LifeRuntime.maintain`) honoring `appReloadTimeoutMs`.
   * - On any preparation, startup, or validation failure, rolls back cleanly and preserves the running version.
   */
  async reload(target: string | 'all' = 'all'): Promise<AppReloadResult> {
    if (!this.ready || this.stopped) {
      throw new Error('AppManager is not ready or is stopping.');
    }
    if (this.activeReload) {
      throw new Error('An app reload is already in progress.');
    }

    const startedAt = Date.now();
    const id = crypto.randomUUID();
    const controller = new AbortController();
    this.reloadController = controller;
    const timeout = setTimeout(
      () => controller.abort(new Error('App reload timed out; the running version was kept.')),
      this.config.appReloadTimeoutMs,
    );

    const run = this.performReload(id, target, startedAt, controller.signal)
      .catch(error => {
        const message = errorText(error);
        if (target !== 'all') this.recordError(target, error);
        else this.store.log('app_error', { instance: 'all', message });
        return {
          id,
          target,
          status: 'failed' as const,
          startedAt,
          finishedAt: Date.now(),
          changed: [],
          skippedRestartRequired: [],
          restartRequired: false,
          contextReset: false,
          error: message,
          cleanupErrors: [],
        };
      })
      .finally(() => {
        clearTimeout(timeout);
        this.activeReload = undefined;
        this.reloadController = undefined;
      });

    this.activeReload = run;
    const result = await run;
    this.lastReload = result;
    return result;
  }

  private isRestartRequired(instanceId: string, desiredPlan?: ResolvedInstancePlan): boolean {
    const running = this.installed.get(instanceId);
    if (running?.instance.traits.reload === 'restart') return true;
    if (desiredPlan?.traits?.reload === 'restart') return true;
    return false;
  }

  private async performReload(
    id: string,
    target: string | 'all',
    startedAt: number,
    signal: AbortSignal,
  ): Promise<AppReloadResult> {
    this.registry.refresh();
    const desired = this.readConfig();
    const freshCredential = this.readCredentials();
    const desiredPlans = new Map(this.collectPlans(desired).map(plan => [plan.instanceId, plan]));

    if (target !== 'all') {
      const desiredPlan = desiredPlans.get(target);
      const running = this.installed.get(target);
      const hadError = this.errors.has(target);
      if (!running && !desiredPlan && !hadError) {
        throw new Error(`App instance "${target}" is not configured or installed.`);
      }
      if (this.isRestartRequired(target, desiredPlan)) {
        const appLabel = running?.instance.appId ?? desiredPlan?.appId ?? target;
        const reason = `App instance "${target}" (${appLabel}) declares reload: "restart" and requires a daemon restart.`;
        return {
          id,
          target,
          status: 'restart_required',
          startedAt,
          finishedAt: Date.now(),
          changed: [],
          skippedRestartRequired: [target],
          restartRequired: true,
          contextReset: false,
          reason,
          cleanupErrors: [],
        };
      }
    }

    const skippedRestartRequired: string[] = [];
    const targetIds = new Set<string>();

    if (target === 'all') {
      const allIds = new Set([...this.installed.keys(), ...desiredPlans.keys(), ...this.errors.keys()]);
      for (const instanceId of allIds) {
        const desiredPlan = desiredPlans.get(instanceId);
        const running = this.installed.get(instanceId);
        if (this.isRestartRequired(instanceId, desiredPlan)) {
          // Track restart-required instances whose configuration or source changed.
          let changed = !running || !desiredPlan || running.fingerprint !== desiredPlan.fingerprint;
          if (!changed && running?.origin === 'external' && desiredPlan?.enabled && desiredPlan.entry?.directory) {
            try { changed = appSource(desiredPlan.entry.directory).hash !== running.sourceHash; }
            catch { changed = true; }
          }
          if (changed) skippedRestartRequired.push(instanceId);
          continue;
        }
        targetIds.add(instanceId);
      }
    } else {
      targetIds.add(target);
    }

    // Build effective candidate config (updating only hot-reloaded target IDs, preserving restart-required instances).
    const nextConfig = structuredClone(this.config);
    nextConfig.appReloadTimeoutMs = desired.appReloadTimeoutMs;
    for (const instanceId of targetIds) {
      if (Object.hasOwn(desired.apps, instanceId)) {
        nextConfig.apps[instanceId] = structuredClone(desired.apps[instanceId]!);
      } else {
        delete nextConfig.apps[instanceId];
      }
    }

    const candidates = new Map<string, InstalledRecord>();
    const leftOut = new Map<string, unknown>();
    const previousInstances = [...this.host.installed()];
    let committed = false;

    try {
      for (const instanceId of targetIds) {
        signal.throwIfAborted();
        const plan = desiredPlans.get(instanceId);
        if (!plan) continue; // Removed from config -> will be retired.
        try {
          const built = await this.instantiatePlan(plan, nextConfig, freshCredential, signal);
          candidates.set(instanceId, built);
        } catch (error) {
          // For `reload('all')`, an un-running optional instance failing should not block healthy instances from reloading.
          if (target !== 'all' || this.installed.has(instanceId) || plan.essential || signal.aborted) {
            throw error;
          }
          leftOut.set(instanceId, error);
        }
      }

      // Assemble full replacement roster preserving untouched & restart-required instances.
      const replacement: AppRuntimeInstance[] = previousInstances.flatMap(inst =>
        targetIds.has(inst.instanceId)
          ? candidates.has(inst.instanceId)
            ? [candidates.get(inst.instanceId)!.instance]
            : []
          : [inst],
      );
      for (const [instanceId, record] of candidates) {
        if (!previousInstances.some(inst => inst.instanceId === instanceId)) {
          replacement.push(record.instance);
        }
      }

      // Validate global `${platform}:${accountId}` uniqueness, unique instance IDs, and unique tool names BEFORE entering thought boundary.
      this.host.validate(replacement);

      const retiring = previousInstances.filter(inst => targetIds.has(inst.instanceId));
      const executeSwap = async () => {
        const resumeCallbacks: (() => void)[] = [];
        try {
          for (const inst of retiring) {
            resumeCallbacks.push(inst.quiesce());
          }
          await waitFor(Promise.all(retiring.map(inst => inst.idle())), signal);
          signal.throwIfAborted();

          for (const record of candidates.values()) {
            if (record.instance.enabled()) {
              await waitFor(record.instance.start(), signal);
            }
            signal.throwIfAborted();
          }

          const beforeFingerprint = this.host.workingContextFingerprint();
          const oldConfig = structuredClone(this.config);
          let contextReset = false;
          try {
            this.config = nextConfig;
            this.host.install(replacement);
            const afterFingerprint = this.host.workingContextFingerprint();
            const refreshed = this.refresh?.() ?? false;
            contextReset = refreshed || beforeFingerprint !== afterFingerprint;
            if (contextReset) this.store.bumpGeneration();
          } catch (error) {
            this.config = oldConfig;
            this.host.install(previousInstances);
            this.refresh?.();
            throw error;
          }

          committed = true;
          for (const instanceId of targetIds) {
            this.installed.delete(instanceId);
            this.errors.delete(instanceId);
          }
          for (const [instanceId, record] of candidates) {
            this.installed.set(instanceId, record);
          }
          for (const [instanceId, err] of leftOut) {
            this.recordError(instanceId, err);
          }

          const cleanupResults = await Promise.allSettled(
            retiring.map(inst => waitFor(inst.stop(), AbortSignal.timeout(5000))),
          );
          const cleanupErrors = cleanupResults.flatMap(res => (res.status === 'rejected' ? [errorText(res.reason)] : []));
          const changed = [...targetIds].filter(instanceId => !leftOut.has(instanceId));

          this.store.log('apps_reloaded', {
            instances: changed,
            skippedRestartRequired,
            contextReset,
            cleanupErrors,
          });

          return {
            id,
            target,
            status: 'done' as const,
            startedAt,
            finishedAt: Date.now(),
            changed,
            skippedRestartRequired,
            restartRequired: skippedRestartRequired.length > 0,
            contextReset,
            ...(skippedRestartRequired.length
              ? { reason: `Restart required for: ${skippedRestartRequired.join(', ')}.` }
              : {}),
            cleanupErrors,
          };
        } finally {
          if (!committed) {
            for (const resume of resumeCallbacks.reverse()) {
              try { resume(); } catch { /* best-effort resume on rollback */ }
            }
          }
        }
      };

      if (this.gate) {
        return await this.gate.maintain(signal, executeSwap);
      }
      return await executeSwap();
    } finally {
      if (!committed) {
        await Promise.allSettled(
          [...candidates.values()].map(record => waitFor(record.instance.stop(), AbortSignal.timeout(5000))),
        );
      }
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.ready = false;
    this.reloadController?.abort(new Error('AppManager is shutting down.'));
    if (this.activeReload) {
      await this.activeReload.catch(() => {});
    }
    await this.host.stop();
    this.installed.clear();
  }

  /** Alias for `stop()`. */
  dispose(): Promise<void> {
    return this.stop();
  }
}
