/**
 * External App module snapshot loader (`index.mjs`).
 *
 * Copies the app's source files into a unique isolated temp snapshot under
 * `<appDir>/.qiuyue-cache/<uuid>/` before calling `import()`, ensuring hot reloads
 * receive fresh ESM modules (including relative helper imports) without Node cache staleness,
 * and cleans up snapshots deterministically on failure or disposal (ADR-0021).
 */
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { waitFor } from './async.js';
import type { AppCatalogFile, AppDefinition, AppManifest } from './app-sdk.js';
import {
  resolveAppTraits,
  validateAppCatalog,
  validateAppManifest,
  validAppId,
} from './app-manifest.js';

const SKIPPED_ENTRIES = new Set(['node_modules', '.qiuyue-cache', '.git']);

export interface AppSourceEntry {
  readonly name: string;
  readonly data: Buffer;
}

export interface AppSourceSnapshot {
  readonly entries: AppSourceEntry[];
  readonly hash: string;
}

export interface LoadedAppModule {
  readonly definition: AppDefinition;
  readonly manifest: AppManifest;
  readonly catalog?: AppCatalogFile;
  readonly sourceHash: string;
  readonly snapshotDir: string;
  readonly directory: string;
  cleanup(): void;
}

function collectFiles(directory: string, prefix = ''): string[] {
  return readdirSync(join(directory, prefix), { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name))
    .flatMap(entry => {
      if (SKIPPED_ENTRIES.has(entry.name)) return [];
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) {
        throw new Error(`App sources must be regular files, not symbolic links: ${relative}`);
      }
      if (entry.isDirectory()) return collectFiles(directory, relative);
      if (entry.isFile()) return [relative];
      return [];
    });
}

/**
 * Snapshot and fingerprint all regular files in an App directory (including helper files).
 * Never executes any code.
 */
export function appSource(directory: string): AppSourceSnapshot {
  const entries = collectFiles(directory).map(name => ({
    name,
    data: readFileSync(join(directory, name)),
  }));
  const hash = createHash('sha256');
  for (const { name, data } of entries) {
    hash.update(name).update('\0').update(String(data.length)).update('\0').update(data);
  }
  return { entries, hash: hash.digest('hex') };
}

/**
 * Verify that an executable `AppDefinition` matches its static `app.json` manifest:
 * same `id`, `apiVersion === 3`, valid `setup` function, and compatible `traits`.
 */
export function assertCompatibleDefinition(exported: unknown, staticManifest: AppManifest): AppDefinition {
  if (!exported || typeof exported !== 'object' || Array.isArray(exported)) {
    throw new Error(`App "${staticManifest.id}" must export a default AppDefinition object.`);
  }
  const candidate = exported as Partial<AppDefinition>;
  if (candidate.id !== staticManifest.id) {
    throw new Error(`App "${staticManifest.id}" exported id "${String(candidate.id)}" does not match app.json.`);
  }
  if (candidate.apiVersion !== 3) {
    throw new Error(`App "${staticManifest.id}" must export apiVersion: 3 (got ${String(candidate.apiVersion)}).`);
  }
  if (typeof candidate.setup !== 'function') {
    throw new Error(`App "${staticManifest.id}" must export a setup(ctx) function.`);
  }

  // Validate the module's own declared manifest fields (if any) and check traits compatibility against app.json.
  const validatedExport = validateAppManifest(candidate, staticManifest.id);
  if (validatedExport.traits !== undefined) {
    const staticTraits = resolveAppTraits(staticManifest);
    const exportTraits = resolveAppTraits(validatedExport);
    if (validatedExport.traits.multiInstance !== undefined && exportTraits.multiInstance !== staticTraits.multiInstance) {
      throw new Error(`App "${staticManifest.id}" exported traits.multiInstance (${exportTraits.multiInstance}) does not match app.json (${staticTraits.multiInstance}).`);
    }
    if (validatedExport.traits.reload !== undefined && exportTraits.reload !== staticTraits.reload) {
      throw new Error(`App "${staticManifest.id}" exported traits.reload ("${exportTraits.reload}") does not match app.json ("${staticTraits.reload}").`);
    }
    if (validatedExport.traits.essential !== undefined && exportTraits.essential !== staticTraits.essential) {
      throw new Error(`App "${staticManifest.id}" exported traits.essential (${exportTraits.essential}) does not match app.json (${staticTraits.essential}).`);
    }
    if (validatedExport.traits.account !== undefined) {
      if (!staticTraits.account) {
        throw new Error(`App "${staticManifest.id}" exported traits.account, but app.json does not declare traits.account.`);
      }
      if (validatedExport.traits.account.platform !== staticTraits.account.platform) {
        throw new Error(`App "${staticManifest.id}" exported account platform "${validatedExport.traits.account.platform}" does not match app.json "${staticTraits.account.platform}".`);
      }
      if (validatedExport.traits.account.accountIdPattern !== undefined && validatedExport.traits.account.accountIdPattern !== staticTraits.account.accountIdPattern) {
        throw new Error(`App "${staticManifest.id}" exported accountIdPattern does not match app.json.`);
      }
      if (validatedExport.traits.account.required !== undefined && validatedExport.traits.account.required !== staticTraits.account.required) {
        throw new Error(`App "${staticManifest.id}" exported traits.account.required does not match app.json.`);
      }
      if (validatedExport.traits.account.defaultTokenEnv !== undefined && validatedExport.traits.account.defaultTokenEnv !== staticTraits.account.defaultTokenEnv) {
        throw new Error(`App "${staticManifest.id}" exported traits.account.defaultTokenEnv does not match app.json.`);
      }
    }
  }

  // Static app.json fields are authoritative so runtime behavior always agrees with offline inspection (ADR-0020).
  const mergedManifest = validateAppManifest(
    {
      ...validatedExport,
      ...Object.fromEntries(Object.entries(staticManifest).filter(([, value]) => value !== undefined)),
    },
    staticManifest.id,
  );
  return {
    ...mergedManifest,
    setup: candidate.setup,
  };
}

/**
 * Load an external App's `index.mjs` from a fresh isolated snapshot directory.
 * Always cleans up the snapshot if loading or validation fails.
 */
export async function loadExternalAppModule(
  appId: string,
  directory: string,
  signal: AbortSignal,
): Promise<LoadedAppModule> {
  if (!validAppId(appId)) {
    throw new Error(`Invalid app ID "${String(appId)}".`);
  }
  signal.throwIfAborted();

  const source = appSource(directory);
  const manifestEntry = source.entries.find(entry => entry.name === 'app.json');
  if (!manifestEntry) {
    throw new Error(`App "${appId}" is missing required app.json in ${directory}.`);
  }

  let parsedManifest: unknown;
  try {
    parsedManifest = JSON.parse(manifestEntry.data.toString('utf8'));
  } catch (error) {
    throw new Error(`Invalid JSON in ${join(directory, 'app.json')}: ${error instanceof Error ? error.message : String(error)}`);
  }
  const manifest = validateAppManifest(parsedManifest, appId);

  // Read catalog from the SAME snapshot revision as the code.
  let catalog: AppCatalogFile | undefined;
  const catalogName = manifest.catalogFile ?? 'catalog.json';
  const catalogEntry = source.entries.find(entry => entry.name === catalogName);
  if (catalogEntry) {
    let parsedCatalog: unknown;
    try {
      parsedCatalog = JSON.parse(catalogEntry.data.toString('utf8'));
    } catch (error) {
      throw new Error(`Invalid JSON in ${join(directory, catalogName)}: ${error instanceof Error ? error.message : String(error)}`);
    }
    catalog = validateAppCatalog(parsedCatalog, join(directory, catalogName));
  } else if (manifest.catalogFile) {
    throw new Error(`App "${appId}" declares catalogFile "${manifest.catalogFile}", which was not found.`);
  }

  const entryFile = ['index.mjs', 'index.js'].find(name => source.entries.some(item => item.name === name));
  if (!entryFile) {
    throw new Error(`App "${appId}" needs index.mjs (or an ES-module index.js) in ${directory}.`);
  }

  const snapshotDir = join(directory, '.qiuyue-cache', randomUUID());
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    rmSync(snapshotDir, { recursive: true, force: true });
  };

  try {
    for (const { name, data } of source.entries) {
      const targetPath = join(snapshotDir, name);
      mkdirSync(dirname(targetPath), { recursive: true });
      writeFileSync(targetPath, data);
    }
    if (!existsSync(join(snapshotDir, 'package.json'))) {
      writeFileSync(join(snapshotDir, 'package.json'), '{"type":"module"}\n');
    }

    const imported = await waitFor(import(pathToFileURL(join(snapshotDir, entryFile)).href), signal);
    signal.throwIfAborted();

    const definition = assertCompatibleDefinition(imported.default, manifest);
    return {
      definition,
      manifest,
      ...(catalog !== undefined ? { catalog } : {}),
      sourceHash: source.hash,
      snapshotDir,
      directory,
      cleanup,
    };
  } catch (error) {
    cleanup();
    throw error;
  }
}
