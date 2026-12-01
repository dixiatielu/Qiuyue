import { readFileSync } from 'node:fs';
import type { AppCatalogAction, AppCatalogFile, AppCatalogSource, JsonSchema } from '../../app-sdk.js';
import { validateAppCatalog } from '../../app-manifest.js';

interface RawTelegramCatalog {
  source: Record<string, string>;
  definitions: Record<string, JsonSchema>;
  actions: AppCatalogAction[];
}

export const TELEGRAM_CATALOG_VERSION = '5.0.0';

let cachedCatalog: AppCatalogFile | undefined;

/** Share type definitions on disk; each model tool receives a self-contained native schema. */
function completeSchema(input: JsonSchema, allDefinitions: Record<string, JsonSchema>): JsonSchema {
  const definitions: Record<string, JsonSchema> = {};
  const visit = (value: unknown) => {
    if (!value || typeof value !== 'object') return;
    const ref = (value as { $ref?: unknown }).$ref;
    if (typeof ref === 'string' && ref.startsWith('#/definitions/')) {
      const name = decodeURIComponent(ref.slice('#/definitions/'.length)).replaceAll('~1', '/').replaceAll('~0', '~');
      if (!Object.hasOwn(definitions, name)) {
        const definition = allDefinitions[name];
        if (!definition) throw new Error(`Missing Telegram schema: ${name}`);
        definitions[name] = definition;
        visit(definition);
      }
    }
    Object.values(value).forEach(visit);
  };
  visit(input);
  return { ...input, ...(Object.keys(definitions).length ? { definitions } : {}) };
}

/**
 * Offline-safe static catalog loader (ADR-0020).
 * Reads `catalog.json` relative to `import.meta.url`, expands shared `$ref` definitions
 * into self-contained action schemas, and validates against `AppCatalogFile`.
 */
export function loadTelegramStaticCatalog(): AppCatalogFile {
  if (!cachedCatalog) {
    const rawText = readFileSync(new URL('./catalog.json', import.meta.url), 'utf8');
    const raw = JSON.parse(rawText) as RawTelegramCatalog;
    const rawSource = raw.source ?? {};
    const source: AppCatalogSource = {
      ...rawSource,
      name: rawSource.name || rawSource.package || '@grammyjs/types',
      version: rawSource.version || TELEGRAM_CATALOG_VERSION,
    };
    const actions: AppCatalogAction[] = raw.actions.map(action => ({
      ...action,
      inputSchema: completeSchema(action.inputSchema, raw.definitions ?? {}),
    }));
    cachedCatalog = validateAppCatalog({ source, actions }, 'telegram/catalog.json');
  }
  return structuredClone(cachedCatalog);
}
