/**
 * Unified static registry for built-in (`src/apps/*`) and external (`apps/<appId>/`) Apps.
 *
 * Strictly static (ADR-0020): discovers and validates `app.json` and `catalog.json`
 * without ever importing or executing external `index.mjs` code.
 */
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { AppCatalogFile, AppDefinition, AppManifest } from './app-sdk.js';
import {
  CREDENTIAL_ENV_PATTERN,
  loadAppCatalogFromDir,
  loadAppManifestFromDir,
  manifestCredentialFields,
  resolveAppTraits,
  validateAppCatalog,
  validateAppManifest,
  validAppId,
  type ResolvedAppTraits,
} from './app-manifest.js';

export type AppOrigin = 'builtin' | 'external';

export interface BuiltinAppRegistration {
  readonly manifest: AppManifest;
  /** Optional static catalog or lazy catalog reader (e.g. local cache). */
  readonly catalog?: AppCatalogFile | (() => AppCatalogFile | undefined);
  /** Direct or lazy AppDefinition — only invoked by the daemon runtime, never during static discovery. */
  readonly definition: AppDefinition | (() => AppDefinition | Promise<AppDefinition>);
  readonly directory?: string;
}

export interface AppRegistryEntry {
  readonly id: string;
  readonly origin: AppOrigin;
  readonly manifest: AppManifest;
  readonly traits: ResolvedAppTraits;
  readonly directory?: string;
  readonly catalogFile?: string;
  readonly catalog?: AppCatalogFile;
  readonly catalogError?: string;
}

export interface AppDiscoveryDiagnostic {
  readonly id: string;
  readonly origin: AppOrigin;
  readonly directory?: string;
  readonly error: string;
}

export interface AppCredentialReference {
  readonly name: string;
  readonly appId: string;
  readonly instanceId?: string;
  readonly source: 'account-default' | 'instance-token' | 'settings-field';
  readonly field?: string;
}

export interface AppRegistryOptions {
  readonly builtins?: readonly BuiltinAppRegistration[];
  readonly appsDirectory?: string;
}

export interface InstanceCredentialHint {
  readonly app?: string;
  readonly enabled?: boolean;
  readonly tokenEnv?: string;
  readonly settings?: Record<string, unknown>;
}

const SKIPPED_DIRS = new Set(['node_modules', '.qiuyue-cache', '.git']);

/** Discover candidate external app directories under `appsDirectory` without reading or importing code. */
export function discoverExternalAppDirs(appsDirectory: string): string[] {
  try {
    return readdirSync(appsDirectory, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && !SKIPPED_DIRS.has(entry.name) && validAppId(entry.name))
      .map(entry => entry.name)
      .sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

export class AppRegistry {
  readonly appsDirectory?: string;
  private readonly builtinRegs = new Map<string, BuiltinAppRegistration>();
  private readonly builtinOrder: string[] = [];
  private readonly entries = new Map<string, AppRegistryEntry>();
  private readonly externalErrors = new Map<string, AppDiscoveryDiagnostic>();
  private readonly builtinErrors = new Map<string, AppDiscoveryDiagnostic>();

  constructor(options: AppRegistryOptions = {}) {
    this.appsDirectory = options.appsDirectory;
    for (const reg of options.builtins ?? []) {
      this.registerBuiltin(reg);
    }
    this.refresh();
  }

  /** Register a built-in app statically. Rejects duplicate built-in IDs immediately. */
  registerBuiltin(registration: BuiltinAppRegistration): void {
    const manifest = validateAppManifest(registration.manifest);
    if (this.builtinRegs.has(manifest.id)) {
      throw new Error(`Duplicate built-in app ID: ${manifest.id}`);
    }
    this.builtinRegs.set(manifest.id, { ...registration, manifest });
    this.builtinOrder.push(manifest.id);
    this.loadBuiltinEntry(manifest.id);
  }

  private loadBuiltinEntry(appId: string): void {
    const reg = this.builtinRegs.get(appId);
    if (!reg) return;
    this.builtinErrors.delete(appId);
    const traits = resolveAppTraits(reg.manifest);
    let catalog: AppCatalogFile | undefined;
    let catalogError: string | undefined;
    if (reg.catalog !== undefined) {
      try {
        const raw = typeof reg.catalog === 'function' ? reg.catalog() : reg.catalog;
        if (raw !== undefined) catalog = validateAppCatalog(raw, `builtin:${appId}:catalog`);
      } catch (error) {
        catalogError = error instanceof Error ? error.message : String(error);
        this.builtinErrors.set(appId, { id: appId, origin: 'builtin', directory: reg.directory, error: catalogError });
      }
    }
    this.entries.set(appId, {
      id: appId,
      origin: 'builtin',
      manifest: reg.manifest,
      traits,
      ...(reg.directory !== undefined ? { directory: reg.directory } : {}),
      ...(catalog !== undefined ? { catalog } : {}),
      ...(catalogError !== undefined ? { catalogError } : {}),
    });
  }

  /**
   * Re-scan `appsDirectory` statically (`app.json` + optional `catalog.json`).
   * External conflicts with built-ins and malformed manifests/catalogs are isolated per app.
   */
  refresh(): void {
    this.entries.clear();
    this.externalErrors.clear();
    this.builtinErrors.clear();

    for (const id of this.builtinOrder) {
      this.loadBuiltinEntry(id);
    }

    if (!this.appsDirectory) return;

    let appIds: string[];
    try {
      appIds = discoverExternalAppDirs(this.appsDirectory);
    } catch (error) {
      this.externalErrors.set('*', {
        id: '*',
        origin: 'external',
        directory: this.appsDirectory,
        error: error instanceof Error ? error.message : String(error),
      });
      return;
    }

    for (const id of appIds) {
      const dir = join(this.appsDirectory, id);
      if (this.builtinRegs.has(id)) {
        this.externalErrors.set(id, {
          id,
          origin: 'external',
          directory: dir,
          error: `External app "${id}" conflicts with a built-in app of the same ID.`,
        });
        continue;
      }

      let manifest: AppManifest;
      try {
        manifest = loadAppManifestFromDir(dir, id);
      } catch (error) {
        this.externalErrors.set(id, {
          id,
          origin: 'external',
          directory: dir,
          error: error instanceof Error ? error.message : String(error),
        });
        continue;
      }

      let catalog: AppCatalogFile | undefined;
      let catalogFile: string | undefined;
      let catalogError: string | undefined;
      try {
        const loaded = loadAppCatalogFromDir(dir, manifest);
        catalog = loaded.catalog;
        catalogFile = loaded.catalogFile;
      } catch (error) {
        catalogError = error instanceof Error ? error.message : String(error);
        this.externalErrors.set(id, {
          id,
          origin: 'external',
          directory: dir,
          error: catalogError,
        });
      }

      this.entries.set(id, {
        id,
        origin: 'external',
        manifest,
        traits: resolveAppTraits(manifest),
        directory: dir,
        ...(catalogFile !== undefined ? { catalogFile } : {}),
        ...(catalog !== undefined ? { catalog } : {}),
        ...(catalogError !== undefined ? { catalogError } : {}),
      });
    }
  }

  has(appId: string): boolean {
    return this.entries.has(appId);
  }

  get(appId: string): AppRegistryEntry | undefined {
    return this.entries.get(appId);
  }

  /** All discovered apps (built-ins in registration order, followed by sorted external apps). */
  list(): AppRegistryEntry[] {
    const builtins = this.builtinOrder
      .map(id => this.entries.get(id))
      .filter((entry): entry is AppRegistryEntry => entry !== undefined);
    const externals = [...this.entries.values()]
      .filter(entry => entry.origin === 'external')
      .sort((a, b) => a.id.localeCompare(b.id));
    return [...builtins, ...externals];
  }

  /** All isolated discovery diagnostics (conflicts, malformed `app.json`, malformed `catalog.json`). */
  diagnostics(): AppDiscoveryDiagnostic[] {
    return [...this.builtinErrors.values(), ...this.externalErrors.values()];
  }

  error(appId: string): string | undefined {
    return this.externalErrors.get(appId)?.error ?? this.builtinErrors.get(appId)?.error;
  }

  /** Retrieve the static catalog for an App without executing any external code (ADR-0020). */
  catalog(appId: string): AppCatalogFile | undefined {
    const entry = this.entries.get(appId);
    if (!entry) return undefined;
    if (entry.catalogError) {
      throw new Error(`Invalid catalog for app "${appId}": ${entry.catalogError}`);
    }
    return entry.catalog ? structuredClone(entry.catalog) : undefined;
  }

  /** Resolve a built-in app's executable `AppDefinition`. Never touches external modules. */
  async resolveBuiltinDefinition(appId: string): Promise<AppDefinition | undefined> {
    const reg = this.builtinRegs.get(appId);
    if (!reg) return undefined;
    return typeof reg.definition === 'function' ? await reg.definition() : reg.definition;
  }

  /**
   * Statically discover credential environment variable references across discovered apps
   * and configured app instances (`defaultTokenEnv`, configured `tokenEnv`, and `credential: true` schema fields).
   */
  credentialReferences(instances: Record<string, boolean | InstanceCredentialHint> = {}): AppCredentialReference[] {
    const refs: AppCredentialReference[] = [];
    const seen = new Set<string>();
    const add = (ref: AppCredentialReference) => {
      if (!CREDENTIAL_ENV_PATTERN.test(ref.name)) return;
      const key = `${ref.name}\0${ref.appId}\0${ref.instanceId ?? ''}\0${ref.source}\0${ref.field ?? ''}`;
      if (seen.has(key)) return;
      seen.add(key);
      refs.push(ref);
    };

    const configuredApps = new Set<string>();
    for (const [instanceId, raw] of Object.entries(instances)) {
      const hint: InstanceCredentialHint = typeof raw === 'boolean' ? { enabled: raw } : (raw ?? {});
      const appId = hint.app ?? instanceId;
      const entry = this.entries.get(appId);
      if (!entry) continue;
      configuredApps.add(appId);

      const tokenEnv = hint.tokenEnv ?? entry.traits.account?.defaultTokenEnv;
      if (typeof tokenEnv === 'string' && tokenEnv) {
        add({
          name: tokenEnv,
          appId,
          instanceId,
          source: hint.tokenEnv ? 'instance-token' : 'account-default',
        });
      }

      const mergedSettings = { ...entry.manifest.defaults, ...hint.settings };
      for (const field of manifestCredentialFields(entry.manifest)) {
        const name = mergedSettings[field];
        if (typeof name === 'string' && name) {
          add({ name, appId, instanceId, source: 'settings-field', field });
        }
      }
    }

    // Also include default credential references for discovered apps that are not yet instantiated
    // so WebUI / offline credential discovery can surface them without executing app code.
    for (const entry of this.list()) {
      if (configuredApps.has(entry.id)) continue;
      if (entry.traits.account?.defaultTokenEnv) {
        add({
          name: entry.traits.account.defaultTokenEnv,
          appId: entry.id,
          source: 'account-default',
        });
      }
      for (const field of manifestCredentialFields(entry.manifest)) {
        const name = entry.manifest.defaults?.[field];
        if (typeof name === 'string' && name) {
          add({ name, appId: entry.id, source: 'settings-field', field });
        }
      }
    }

    return refs;
  }
}
