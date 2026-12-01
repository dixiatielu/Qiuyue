import { build } from 'esbuild';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = dirname(fileURLToPath(import.meta.url));
const APP_ID_PATTERN = /^[a-z][a-z0-9-]{0,63}$/;
const VALID_CATEGORIES = new Set(['chat', 'social', 'creative', 'utility']);
const VALID_RELOAD_MODES = new Set(['hot', 'restart']);

export const APPS = Object.freeze(['bilibili', 'xiaohongshu', 'music', 'voice-tts', 'searxng']);

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validateManifestJson(rawText, expectedId) {
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch (error) {
    throw new Error(`Invalid JSON in packages/${expectedId}/app.json: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!isPlainObject(parsed)) throw new Error(`packages/${expectedId}/app.json must be a JSON object.`);
  if (parsed.id !== expectedId) {
    throw new Error(`packages/${expectedId}/app.json id "${String(parsed.id)}" must match directory "${expectedId}".`);
  }
  if (parsed.apiVersion !== 3) {
    throw new Error(`packages/${expectedId}/app.json must declare apiVersion: 3 (got ${String(parsed.apiVersion)}).`);
  }
  if (parsed.category !== undefined && !VALID_CATEGORIES.has(parsed.category)) {
    throw new Error(`packages/${expectedId}/app.json has invalid category "${String(parsed.category)}".`);
  }
  if (parsed.traits !== undefined) {
    if (!isPlainObject(parsed.traits)) throw new Error(`packages/${expectedId}/app.json traits must be an object.`);
    if (parsed.traits.reload !== undefined && !VALID_RELOAD_MODES.has(parsed.traits.reload)) {
      throw new Error(`packages/${expectedId}/app.json traits.reload must be "hot" or "restart".`);
    }
  }
  if (parsed.catalogFile !== undefined) {
    if (typeof parsed.catalogFile !== 'string' || !parsed.catalogFile.trim() || parsed.catalogFile.includes('..') || parsed.catalogFile.includes('\\') || parsed.catalogFile.startsWith('/')) {
      throw new Error(`packages/${expectedId}/app.json catalogFile must be a safe relative path.`);
    }
  }
  return parsed;
}

function validateCatalogJson(rawText, label) {
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch (error) {
    throw new Error(`Invalid JSON in ${label}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!isPlainObject(parsed)) throw new Error(`${label} must be a JSON object.`);
  if (!Array.isArray(parsed.actions)) throw new Error(`${label}.actions must be an array.`);
  const names = new Set();
  for (let i = 0; i < parsed.actions.length; i++) {
    const action = parsed.actions[i];
    if (!isPlainObject(action) || typeof action.name !== 'string' || !action.name.trim()) {
      throw new Error(`${label}.actions[${i}].name must be a non-empty string.`);
    }
    if (names.has(action.name)) throw new Error(`${label} contains duplicate action "${action.name}".`);
    names.add(action.name);
    if (typeof action.readOnly !== 'boolean') {
      throw new Error(`${label}.actions["${action.name}"].readOnly must be a boolean.`);
    }
    if (!isPlainObject(action.inputSchema) || action.inputSchema.type !== 'object') {
      throw new Error(`${label}.actions["${action.name}"].inputSchema must be an object schema.`);
    }
  }
  if (parsed.frequent !== undefined) {
    if (!Array.isArray(parsed.frequent) || parsed.frequent.some(item => typeof item !== 'string' || !names.has(item))) {
      throw new Error(`${label}.frequent must only reference declared action names.`);
    }
  }
  return parsed;
}

/**
 * Bundle an external SDK v3 App package (`index.mjs`, validated `app.json`, and optional `catalog.json`).
 * When `targetDir` is supplied, writes all bundled artifacts into `targetDir`.
 */
export async function packageApp(id, targetDir) {
  if (typeof id !== 'string' || id === 'all' || !APP_ID_PATTERN.test(id)) {
    throw new Error(`Invalid app ID "${String(id)}".`);
  }
  const sourceDir = join(root, id);
  const manifestPath = join(sourceDir, 'app.json');
  const manifestText = readFileSync(manifestPath, 'utf8');
  const manifest = validateManifestJson(manifestText, id);

  const catalogName = manifest.catalogFile ?? 'catalog.json';
  const catalogPath = join(sourceDir, catalogName);
  let catalogText;
  if (existsSync(catalogPath)) {
    catalogText = readFileSync(catalogPath, 'utf8');
    validateCatalogJson(catalogText, `packages/${id}/${catalogName}`);
  } else if (manifest.catalogFile) {
    throw new Error(`packages/${id}/app.json declares catalogFile "${manifest.catalogFile}", which does not exist.`);
  }

  const result = await build({
    entryPoints: [join(sourceDir, 'index.ts')],
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node24',
    write: false,
  });

  const files = {
    'index.mjs': result.outputFiles[0].text,
    'app.json': manifestText,
    ...(catalogText !== undefined ? { [catalogName]: catalogText } : {}),
  };

  if (targetDir) {
    mkdirSync(targetDir, { recursive: true });
    for (const [name, content] of Object.entries(files)) {
      const dest = join(targetDir, name);
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, content);
    }
  }

  return files;
}

export async function buildApp(id, directory) {
  return packageApp(id, directory);
}

/** @deprecated Alias retained temporarily for legacy packaged-plugins.ts compile compatibility during cutover. */
export const packagePlugin = packageApp;

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const requested = process.argv.slice(2);
  const ids = requested.length
    ? requested
    : readdirSync(root, { withFileTypes: true })
        .filter(entry => entry.isDirectory() && existsSync(join(root, entry.name, 'app.json')))
        .map(entry => entry.name)
        .sort((a, b) => {
          const ia = APPS.indexOf(a);
          const ib = APPS.indexOf(b);
          if (ia >= 0 && ib >= 0) return ia - ib;
          if (ia >= 0) return -1;
          if (ib >= 0) return 1;
          return a.localeCompare(b);
        });
  for (const id of ids) {
    const destination = resolve(root, '../output/apps', id);
    await packageApp(id, destination);
    console.log(`${id}: ${destination}`);
  }
}
