/**
 * Static `app.json` and `catalog.json` parsing, validation, tool naming,
 * settings JSON Schema validation, and permission checks.
 *
 * Strictly JSON-only: never imports or executes app code (ADR-0020).
 */
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import type {
  AppAccountTrait,
  AppCatalogAction,
  AppCatalogFile,
  AppCatalogSource,
  AppCategory,
  AppManifest,
  AppPermissions,
  AppReloadMode,
  AppTraits,
  JsonSchema,
} from './app-sdk.js';

export const APP_ID_PATTERN = /^[a-z][a-z0-9-]{0,63}$/;
export const MULTI_INSTANCE_ID_PATTERN = /^[a-z][a-z0-9_]{0,23}$/;
export const PLATFORM_ID_PATTERN = /^[a-z][a-z0-9_-]{0,63}$/;
export const CREDENTIAL_ENV_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
export const VALID_APP_CATEGORIES: readonly AppCategory[] = ['chat', 'social', 'creative', 'utility'];
export const VALID_RELOAD_MODES: readonly AppReloadMode[] = ['hot', 'restart'];

export interface ResolvedAppAccountTrait {
  readonly platform: string;
  readonly accountIdPattern?: string;
  readonly required: boolean;
  readonly defaultTokenEnv?: string;
}

export interface ResolvedAppTraits {
  readonly multiInstance: boolean;
  readonly reload: AppReloadMode;
  readonly essential: boolean;
  readonly account?: ResolvedAppAccountTrait;
}

export interface SettingsValidationResult {
  readonly valid: boolean;
  readonly errors: string[];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function validAppId(id: string): boolean {
  return typeof id === 'string' && id !== 'all' && APP_ID_PATTERN.test(id);
}

/**
 * Validate an App Instance key against its App ID and `multiInstance` trait:
 * - `multiInstance: true`: 1-24 chars `[a-z][a-z0-9_]*`, must NOT contain `__`, must NOT be `'all'`.
 * - `multiInstance: false`: must exactly equal `appId`.
 */
export function validInstanceId(instanceId: string, appId: string, multiInstance: boolean): boolean {
  if (typeof instanceId !== 'string' || !validAppId(appId)) return false;
  if (multiInstance) {
    return instanceId !== 'all' && MULTI_INSTANCE_ID_PATTERN.test(instanceId) && !instanceId.includes('__');
  }
  return instanceId === appId;
}

export function assertValidInstanceId(instanceId: string, appId: string, multiInstance: boolean): void {
  if (!validAppId(appId)) throw new Error(`Invalid app ID "${String(appId)}".`);
  if (!multiInstance) {
    if (instanceId !== appId) {
      throw new Error(`Singleton app "${appId}" must use instance key "${appId}", got "${String(instanceId)}".`);
    }
    return;
  }
  if (typeof instanceId !== 'string' || instanceId === 'all' || instanceId.includes('__') || !MULTI_INSTANCE_ID_PATTERN.test(instanceId)) {
    throw new Error(
      `Invalid multi-instance key "${String(instanceId)}" for app "${appId}": must match /^[a-z][a-z0-9_]{0,23}$/, must not contain "__", and must not be "all".`,
    );
  }
}

/**
 * Format a model-facing tool name for an App Instance operation:
 * - `multiInstance: true`: ALWAYS `<instanceId>__<op>` (no single-instance unprefixed exceptions).
 * - `multiInstance: false`: unprefixed `<op>`.
 */
export function formatAppToolName(instanceId: string, op: string, multiInstance: boolean): string {
  if (typeof op !== 'string' || !op || op.length > 512) {
    throw new Error('Operation identifiers must be non-empty strings of at most 512 characters.');
  }
  if (multiInstance) {
    if (typeof instanceId !== 'string' || instanceId === 'all' || instanceId.includes('__') || !MULTI_INSTANCE_ID_PATTERN.test(instanceId)) {
      throw new Error(`Invalid multi-instance ID "${String(instanceId)}": must use 1-24 lowercase letters, digits, or single underscores (not "all").`);
    }
    const readable = `${instanceId}__${op.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
    return readable.length <= 64 && /^[a-zA-Z0-9_-]+$/.test(op)
      ? readable
      : `${readable.slice(0, 51)}_${createHash('sha256').update(op).digest('hex').slice(0, 12)}`;
  }
  if (!validAppId(instanceId)) {
    throw new Error(`Invalid singleton instance ID "${String(instanceId)}".`);
  }
  if (op.length <= 64 && /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(op)) {
    return op;
  }
  const sanitized = op.replace(/[^a-zA-Z0-9_-]/g, '_');
  const prefixed = /^[a-zA-Z]/.test(sanitized) ? sanitized : `op_${sanitized}`;
  return `${prefixed.slice(0, 51)}_${createHash('sha256').update(op).digest('hex').slice(0, 12)}`;
}

/**
 * Split a namespaced multi-instance tool name (`<instanceId>__<op>`) safely.
 * Returns `undefined` for unprefixed (singleton) or malformed tool names.
 */
export function parseAppToolName(toolName: string): { instanceId: string; operation: string } | undefined {
  if (typeof toolName !== 'string') return undefined;
  const separator = toolName.indexOf('__');
  if (separator <= 0) return undefined;
  const instanceId = toolName.slice(0, separator);
  const operation = toolName.slice(separator + 2);
  if (!operation || instanceId === 'all' || instanceId.includes('__') || !MULTI_INSTANCE_ID_PATTERN.test(instanceId)) {
    return undefined;
  }
  return { instanceId, operation };
}

/**
 * Compute resolved runtime traits with defaults:
 * - `multiInstance`: `false`
 * - `reload`: `'hot'`
 * - `essential`: defaults to `true` when `traits.account` is declared AND `reload === 'restart'`, otherwise `false`
 * - `account.required`: defaults to `true` when `traits.account` is declared
 */
export function resolveAppTraits(manifest: Pick<AppManifest, 'traits'>): ResolvedAppTraits {
  const traits = manifest.traits;
  const multiInstance = traits?.multiInstance ?? false;
  const reload: AppReloadMode = traits?.reload ?? 'hot';
  const account: ResolvedAppAccountTrait | undefined = traits?.account
    ? {
        platform: traits.account.platform,
        ...(traits.account.accountIdPattern !== undefined ? { accountIdPattern: traits.account.accountIdPattern } : {}),
        required: traits.account.required ?? true,
        ...(traits.account.defaultTokenEnv !== undefined ? { defaultTokenEnv: traits.account.defaultTokenEnv } : {}),
      }
    : undefined;
  const essential = traits?.essential ?? (account !== undefined && reload === 'restart');
  return {
    multiInstance,
    reload,
    essential,
    ...(account ? { account } : {}),
  };
}

function validateSafeRelativePath(filePath: string, label: string): string {
  if (!filePath.trim() || filePath.includes('\0') || filePath.includes('\\') || isAbsolute(filePath)) {
    throw new Error(`${label} must be a safe relative path without backslashes or leading "/".`);
  }
  const normalized = filePath.split('/');
  if (normalized.some(segment => segment === '.' || segment === '..' || segment === '')) {
    throw new Error(`${label} must be a canonical relative path without ".", "..", or empty segments.`);
  }
  return filePath;
}

const VALID_JSON_TYPES = new Set(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null']);

function validateSchemaStructure(schema: unknown, label: string): void {
  if (!isPlainObject(schema)) throw new Error(`${label} must be an object schema.`);
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.length || types.some(t => typeof t !== 'string' || !VALID_JSON_TYPES.has(t))) {
      throw new Error(`${label}.type must be a valid JSON Schema type or array of types.`);
    }
  }
  if (schema.pattern !== undefined) {
    if (typeof schema.pattern !== 'string') throw new Error(`${label}.pattern must be a string.`);
    try { new RegExp(schema.pattern); } catch (error) {
      throw new Error(`${label}.pattern is not a valid RegExp: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (schema.properties !== undefined) {
    if (!isPlainObject(schema.properties)) throw new Error(`${label}.properties must be an object.`);
    for (const [key, prop] of Object.entries(schema.properties)) {
      validateSchemaStructure(prop, `${label}.properties.${key}`);
    }
  }
  if (schema.items !== undefined) {
    if (Array.isArray(schema.items)) {
      schema.items.forEach((item, index) => validateSchemaStructure(item, `${label}.items[${index}]`));
    } else {
      validateSchemaStructure(schema.items, `${label}.items`);
    }
  }
  if (schema.additionalProperties !== undefined && typeof schema.additionalProperties !== 'boolean') {
    validateSchemaStructure(schema.additionalProperties, `${label}.additionalProperties`);
  }
  for (const key of ['anyOf', 'oneOf', 'allOf'] as const) {
    if (schema[key] !== undefined) {
      if (!Array.isArray(schema[key])) throw new Error(`${label}.${key} must be an array.`);
      (schema[key] as unknown[]).forEach((branch, index) => validateSchemaStructure(branch, `${label}.${key}[${index}]`));
    }
  }
  if (schema.not !== undefined) {
    validateSchemaStructure(schema.not, `${label}.not`);
  }
}

/** Validate and normalize a static `app.json` manifest (SDK `apiVersion: 3`). */
export function validateAppManifest(value: unknown, expectedId?: string): AppManifest {
  if (!isPlainObject(value)) {
    throw new Error(`App manifest${expectedId ? ` for "${expectedId}"` : ''} must be a JSON object.`);
  }
  const id = value.id;
  if (typeof id !== 'string' || !validAppId(id)) {
    throw new Error(`App manifest id "${String(id)}" must match /^[a-z][a-z0-9-]{0,63}$/ and not be "all".`);
  }
  if (expectedId !== undefined && id !== expectedId) {
    throw new Error(`App manifest id "${id}" does not match expected app directory "${expectedId}".`);
  }
  if (value.apiVersion !== 3) {
    throw new Error(`App "${id}" must declare apiVersion: 3 (got ${String(value.apiVersion)}).`);
  }

  for (const key of ['name', 'version', 'description', 'apiVersionLabel', 'contextVersion'] as const) {
    if (value[key] !== undefined && typeof value[key] !== 'string') {
      throw new Error(`App "${id}".${key} must be a string.`);
    }
  }
  if (value.category !== undefined) {
    if (typeof value.category !== 'string' || !(VALID_APP_CATEGORIES as readonly string[]).includes(value.category)) {
      throw new Error(`App "${id}".category must be one of ${VALID_APP_CATEGORIES.join(', ')}.`);
    }
  }
  if (value.catalogFile !== undefined) {
    if (typeof value.catalogFile !== 'string') throw new Error(`App "${id}".catalogFile must be a string.`);
    validateSafeRelativePath(value.catalogFile, `App "${id}".catalogFile`);
  }
  if (value.defaultEnabled !== undefined && typeof value.defaultEnabled !== 'boolean') {
    throw new Error(`App "${id}".defaultEnabled must be a boolean.`);
  }

  let traits: AppTraits | undefined;
  if (value.traits !== undefined) {
    if (!isPlainObject(value.traits)) throw new Error(`App "${id}".traits must be an object.`);
    const rawTraits = value.traits;
    if (rawTraits.multiInstance !== undefined && typeof rawTraits.multiInstance !== 'boolean') {
      throw new Error(`App "${id}".traits.multiInstance must be a boolean.`);
    }
    if (rawTraits.reload !== undefined && (typeof rawTraits.reload !== 'string' || !(VALID_RELOAD_MODES as readonly string[]).includes(rawTraits.reload))) {
      throw new Error(`App "${id}".traits.reload must be "hot" or "restart".`);
    }
    if (rawTraits.essential !== undefined && typeof rawTraits.essential !== 'boolean') {
      throw new Error(`App "${id}".traits.essential must be a boolean.`);
    }
    let account: AppAccountTrait | undefined;
    if (rawTraits.account !== undefined) {
      if (!isPlainObject(rawTraits.account)) throw new Error(`App "${id}".traits.account must be an object.`);
      const rawAccount = rawTraits.account;
      if (typeof rawAccount.platform !== 'string' || !PLATFORM_ID_PATTERN.test(rawAccount.platform)) {
        throw new Error(`App "${id}".traits.account.platform must match /^[a-z][a-z0-9_-]{0,63}$/.`);
      }
      if (rawAccount.accountIdPattern !== undefined) {
        if (typeof rawAccount.accountIdPattern !== 'string' || !rawAccount.accountIdPattern.trim()) {
          throw new Error(`App "${id}".traits.account.accountIdPattern must be a non-empty RegExp string.`);
        }
        try {
          new RegExp(rawAccount.accountIdPattern);
        } catch (error) {
          throw new Error(`App "${id}".traits.account.accountIdPattern is not a valid RegExp: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      if (rawAccount.required !== undefined && typeof rawAccount.required !== 'boolean') {
        throw new Error(`App "${id}".traits.account.required must be a boolean.`);
      }
      if (rawAccount.defaultTokenEnv !== undefined) {
        if (typeof rawAccount.defaultTokenEnv !== 'string' || !CREDENTIAL_ENV_PATTERN.test(rawAccount.defaultTokenEnv)) {
          throw new Error(`App "${id}".traits.account.defaultTokenEnv must use environment variable name syntax.`);
        }
      }
      account = {
        platform: rawAccount.platform,
        ...(rawAccount.accountIdPattern !== undefined ? { accountIdPattern: rawAccount.accountIdPattern } : {}),
        ...(rawAccount.required !== undefined ? { required: rawAccount.required } : {}),
        ...(rawAccount.defaultTokenEnv !== undefined ? { defaultTokenEnv: rawAccount.defaultTokenEnv } : {}),
      };
    }
    traits = {
      ...(rawTraits.multiInstance !== undefined ? { multiInstance: rawTraits.multiInstance } : {}),
      ...(rawTraits.reload !== undefined ? { reload: rawTraits.reload as AppReloadMode } : {}),
      ...(rawTraits.essential !== undefined ? { essential: rawTraits.essential } : {}),
      ...(account !== undefined ? { account } : {}),
    };
  }

  if (value.defaults !== undefined && !isPlainObject(value.defaults)) {
    throw new Error(`App "${id}".defaults must be an object.`);
  }
  if (value.configSchema !== undefined) {
    if (!isPlainObject(value.configSchema) || value.configSchema.type !== 'object') {
      throw new Error(`App "${id}".configSchema must be an object schema with type: "object".`);
    }
    validateSchemaStructure(value.configSchema, `App "${id}".configSchema`);
  }

  const manifest: AppManifest = {
    id,
    apiVersion: 3,
    ...(value.name !== undefined ? { name: value.name as string } : {}),
    ...(value.version !== undefined ? { version: value.version as string } : {}),
    ...(value.description !== undefined ? { description: value.description as string } : {}),
    ...(value.category !== undefined ? { category: value.category as AppCategory } : {}),
    ...(value.apiVersionLabel !== undefined ? { apiVersionLabel: value.apiVersionLabel as string } : {}),
    ...(value.contextVersion !== undefined ? { contextVersion: value.contextVersion as string } : {}),
    ...(value.catalogFile !== undefined ? { catalogFile: value.catalogFile as string } : {}),
    ...(value.defaultEnabled !== undefined ? { defaultEnabled: value.defaultEnabled as boolean } : {}),
    ...(traits !== undefined ? { traits } : {}),
    ...(value.defaults !== undefined ? { defaults: value.defaults as Record<string, unknown> } : {}),
    ...(value.configSchema !== undefined ? { configSchema: value.configSchema as JsonSchema } : {}),
  };

  return structuredClone(manifest);
}

/** Validate a string accountId against an App's declared `traits.account` specification. */
export function validateAccountId(accountId: unknown, trait: AppAccountTrait, label = 'accountId'): string {
  if (typeof accountId !== 'string' || !accountId.trim() || accountId.length > 256) {
    throw new Error(`${label} must be a non-empty string of at most 256 characters.`);
  }
  if (trait.accountIdPattern) {
    const pattern = new RegExp(trait.accountIdPattern);
    if (!pattern.test(accountId)) {
      throw new Error(`${label} "${accountId}" does not match platform "${trait.platform}" pattern /${trait.accountIdPattern}/.`);
    }
  }
  return accountId;
}

/** Validate a static `catalog.json` document (ADR-0020). */
export function validateAppCatalog(value: unknown, label = 'catalog.json'): AppCatalogFile {
  if (!isPlainObject(value)) throw new Error(`${label} must be a JSON object.`);

  let source: AppCatalogSource | undefined;
  if (value.source !== undefined) {
    if (!isPlainObject(value.source)) throw new Error(`${label}.source must be an object.`);
    if (typeof value.source.name !== 'string' || !value.source.name.trim()) {
      throw new Error(`${label}.source.name must be a non-empty string.`);
    }
    if (typeof value.source.version !== 'string' || !value.source.version.trim()) {
      throw new Error(`${label}.source.version must be a non-empty string.`);
    }
    if (value.source.license !== undefined && typeof value.source.license !== 'string') {
      throw new Error(`${label}.source.license must be a string.`);
    }
    if (value.source.url !== undefined && typeof value.source.url !== 'string') {
      throw new Error(`${label}.source.url must be a string.`);
    }
    source = value.source as AppCatalogSource;
  }

  if (!Array.isArray(value.actions)) {
    throw new Error(`${label}.actions must be an array.`);
  }
  const seen = new Set<string>();
  const actions: AppCatalogAction[] = [];
  for (let i = 0; i < value.actions.length; i++) {
    const raw = value.actions[i];
    if (!isPlainObject(raw)) throw new Error(`${label}.actions[${i}] must be an object.`);
    if (typeof raw.name !== 'string' || !raw.name.trim() || raw.name.length > 512) {
      throw new Error(`${label}.actions[${i}].name must be a non-empty string of at most 512 characters.`);
    }
    if (seen.has(raw.name)) {
      throw new Error(`${label} contains duplicate action "${raw.name}".`);
    }
    seen.add(raw.name);
    if (typeof raw.readOnly !== 'boolean') {
      throw new Error(`${label}.actions["${raw.name}"].readOnly must be a boolean.`);
    }
    if (!isPlainObject(raw.inputSchema) || raw.inputSchema.type !== 'object') {
      throw new Error(`${label}.actions["${raw.name}"].inputSchema must be an object schema with type: "object".`);
    }
    for (const key of ['category', 'summary', 'returns'] as const) {
      if (raw[key] !== undefined && typeof raw[key] !== 'string') {
        throw new Error(`${label}.actions["${raw.name}"].${key} must be a string.`);
      }
    }
    if (raw.stream !== undefined && typeof raw.stream !== 'boolean') {
      throw new Error(`${label}.actions["${raw.name}"].stream must be a boolean.`);
    }
    if (raw.invariants !== undefined && (!Array.isArray(raw.invariants) || raw.invariants.some(item => typeof item !== 'string'))) {
      throw new Error(`${label}.actions["${raw.name}"].invariants must be an array of strings.`);
    }
    if (raw.returnsSchema !== undefined && !isPlainObject(raw.returnsSchema)) {
      throw new Error(`${label}.actions["${raw.name}"].returnsSchema must be an object.`);
    }
    if (raw.examples !== undefined) {
      if (!Array.isArray(raw.examples) || raw.examples.some(ex => !isPlainObject(ex) || typeof ex.summary !== 'string' || !isPlainObject(ex.params) || (ex.notes !== undefined && typeof ex.notes !== 'string'))) {
        throw new Error(`${label}.actions["${raw.name}"].examples must be an array of { summary, params, notes? }.`);
      }
    }
    actions.push(raw as unknown as AppCatalogAction);
  }

  let frequent: string[] | undefined;
  if (value.frequent !== undefined) {
    if (!Array.isArray(value.frequent) || value.frequent.some(item => typeof item !== 'string')) {
      throw new Error(`${label}.frequent must be an array of action names.`);
    }
    for (const name of value.frequent as string[]) {
      if (!seen.has(name)) {
        throw new Error(`${label}.frequent references unknown action "${name}".`);
      }
    }
    frequent = value.frequent as string[];
  }

  return structuredClone({
    ...(source !== undefined ? { source } : {}),
    ...(frequent !== undefined ? { frequent } : {}),
    actions,
  });
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, index) => deepEqual(item, b[index]));
  }
  if (typeof a === 'object') {
    const objA = a as Record<string, unknown>;
    const objB = b as Record<string, unknown>;
    const keysA = Object.keys(objA);
    const keysB = Object.keys(objB);
    if (keysA.length !== keysB.length) return false;
    return keysA.every(key => Object.hasOwn(objB, key) && deepEqual(objA[key], objB[key]));
  }
  return false;
}

function matchesJsonType(value: unknown, expected: string): boolean {
  switch (expected) {
    case 'null': return value === null;
    case 'boolean': return typeof value === 'boolean';
    case 'string': return typeof value === 'string';
    case 'number': return typeof value === 'number' && Number.isFinite(value);
    case 'integer': return typeof value === 'number' && Number.isInteger(value);
    case 'array': return Array.isArray(value);
    case 'object': return isPlainObject(value);
    default: return true;
  }
}

function validateAgainstSchema(schema: JsonSchema, value: unknown, path: string, errors: string[]): void {
  if (Object.hasOwn(schema, 'const') && !deepEqual(value, schema.const)) {
    errors.push(`${path} must equal ${JSON.stringify(schema.const)}.`);
  }
  if (Array.isArray(schema.enum) && !schema.enum.some(candidate => deepEqual(value, candidate))) {
    errors.push(`${path} must be one of ${schema.enum.map(item => JSON.stringify(item)).join(', ')}.`);
  }

  if (schema.type !== undefined) {
    const allowedTypes = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!allowedTypes.some(typeName => typeof typeName === 'string' && matchesJsonType(value, typeName))) {
      errors.push(`${path} must be of type ${allowedTypes.join(' | ')}.`);
      return;
    }
  }

  if (typeof value === 'string') {
    const length = [...value].length;
    if (typeof schema.minLength === 'number' && length < schema.minLength) {
      errors.push(`${path} must have length >= ${schema.minLength}.`);
    }
    if (typeof schema.maxLength === 'number' && length > schema.maxLength) {
      errors.push(`${path} must have length <= ${schema.maxLength}.`);
    }
    if (typeof schema.pattern === 'string') {
      const regex = new RegExp(schema.pattern);
      if (!regex.test(value)) {
        errors.push(`${path} must match pattern /${schema.pattern}/.`);
      }
    }
  }

  if (typeof value === 'number' && Number.isFinite(value)) {
    if (typeof schema.minimum === 'number' && value < schema.minimum) {
      errors.push(`${path} must be >= ${schema.minimum}.`);
    }
    if (typeof schema.maximum === 'number' && value > schema.maximum) {
      errors.push(`${path} must be <= ${schema.maximum}.`);
    }
    if (typeof schema.exclusiveMinimum === 'number' && value <= schema.exclusiveMinimum) {
      errors.push(`${path} must be > ${schema.exclusiveMinimum}.`);
    }
    if (typeof schema.exclusiveMaximum === 'number' && value >= schema.exclusiveMaximum) {
      errors.push(`${path} must be < ${schema.exclusiveMaximum}.`);
    }
    if (typeof schema.multipleOf === 'number' && schema.multipleOf > 0) {
      const quotient = value / schema.multipleOf;
      if (Math.abs(quotient - Math.round(quotient)) > 1e-9) {
        errors.push(`${path} must be a multiple of ${schema.multipleOf}.`);
      }
    }
  }

  if (Array.isArray(value)) {
    if (typeof schema.minItems === 'number' && value.length < schema.minItems) {
      errors.push(`${path} must contain at least ${schema.minItems} item(s).`);
    }
    if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) {
      errors.push(`${path} must contain at most ${schema.maxItems} item(s).`);
    }
    if (schema.uniqueItems === true) {
      for (let i = 0; i < value.length; i++) {
        for (let j = i + 1; j < value.length; j++) {
          if (deepEqual(value[i], value[j])) {
            errors.push(`${path} must not contain duplicate items (index ${i} and ${j}).`);
            break;
          }
        }
      }
    }
    if (Array.isArray(schema.items)) {
      for (let i = 0; i < schema.items.length && i < value.length; i++) {
        const itemSchema = schema.items[i];
        if (isPlainObject(itemSchema)) {
          validateAgainstSchema(itemSchema as JsonSchema, value[i], `${path}[${i}]`, errors);
        }
      }
    } else if (isPlainObject(schema.items)) {
      for (let i = 0; i < value.length; i++) {
        validateAgainstSchema(schema.items as JsonSchema, value[i], `${path}[${i}]`, errors);
      }
    }
  }

  if (isPlainObject(value)) {
    const keys = Object.keys(value);
    if (typeof schema.minProperties === 'number' && keys.length < schema.minProperties) {
      errors.push(`${path} must have at least ${schema.minProperties} properties.`);
    }
    if (typeof schema.maxProperties === 'number' && keys.length > schema.maxProperties) {
      errors.push(`${path} must have at most ${schema.maxProperties} properties.`);
    }
    if (Array.isArray(schema.required)) {
      for (const reqKey of schema.required) {
        if (typeof reqKey === 'string' && (!Object.hasOwn(value, reqKey) || value[reqKey] === undefined)) {
          errors.push(`${path}.${reqKey} is required.`);
        }
      }
    }
    const properties = isPlainObject(schema.properties) ? (schema.properties as Record<string, JsonSchema>) : undefined;
    for (const [key, item] of Object.entries(value)) {
      if (item === undefined) continue;
      if (properties && Object.hasOwn(properties, key)) {
        validateAgainstSchema(properties[key]!, item, `${path}.${key}`, errors);
      } else if (schema.additionalProperties === false) {
        errors.push(`${path}.${key} is not an allowed property.`);
      } else if (isPlainObject(schema.additionalProperties)) {
        validateAgainstSchema(schema.additionalProperties as JsonSchema, item, `${path}.${key}`, errors);
      }
    }
  }

  if (Array.isArray(schema.allOf)) {
    for (const branch of schema.allOf) {
      if (isPlainObject(branch)) validateAgainstSchema(branch as JsonSchema, value, path, errors);
    }
  }
  if (Array.isArray(schema.anyOf)) {
    const matched = schema.anyOf.some(branch => isPlainObject(branch) && validateSettings(branch as JsonSchema, value, path).valid);
    if (!matched) errors.push(`${path} did not match any allowed schema in anyOf.`);
  }
  if (Array.isArray(schema.oneOf)) {
    const matches = schema.oneOf.filter(branch => isPlainObject(branch) && validateSettings(branch as JsonSchema, value, path).valid).length;
    if (matches !== 1) errors.push(`${path} must match exactly one schema in oneOf (matched ${matches}).`);
  }
  if (isPlainObject(schema.not)) {
    if (validateSettings(schema.not as JsonSchema, value, path).valid) {
      errors.push(`${path} must not match disallowed schema.`);
    }
  }
}

/** Validate an App instance's `settings` object against `manifest.configSchema`. */
export function validateSettings(schema: JsonSchema, settings: unknown, path = 'settings'): SettingsValidationResult {
  const errors: string[] = [];
  validateAgainstSchema(schema, settings, path, errors);
  return { valid: errors.length === 0, errors };
}

export function assertValidSettings(schema: JsonSchema, settings: unknown, label = 'settings'): void {
  const result = validateSettings(schema, settings, label);
  if (!result.valid) {
    throw new Error(`Invalid ${label}: ${result.errors.join(' ')}`);
  }
}

/** Normalize optional `tools: { allow, deny }` configuration into a canonical object. */
export function normalizeToolPermissions(raw?: unknown): { allow: '*' | string[]; deny: string[] } {
  if (raw === undefined) return { allow: '*', deny: [] };
  if (!isPlainObject(raw)) throw new Error('tools permissions must be an object with allow and/or deny.');
  const rawAllow = raw.allow ?? '*';
  let allow: '*' | string[];
  if (rawAllow === '*') {
    allow = '*';
  } else if (Array.isArray(rawAllow) && rawAllow.every(item => typeof item === 'string' && item.trim().length > 0)) {
    allow = [...new Set(rawAllow as string[])];
  } else {
    throw new Error('tools.allow must be "*" or an array of non-empty operation names.');
  }
  const rawDeny = raw.deny ?? [];
  if (!Array.isArray(rawDeny) || rawDeny.some(item => typeof item !== 'string' || !item.trim())) {
    throw new Error('tools.deny must be an array of non-empty operation names.');
  }
  return { allow, deny: [...new Set(rawDeny as string[])] };
}

/** Static `tools.allow` / `tools.deny` matcher (deny always wins over allow). */
export function permitsOperation(permissions: AppPermissions, operation: string): boolean {
  return !permissions.deny.includes(operation) && (permissions.allow === '*' || permissions.allow.includes(operation));
}

/**
 * Validate `tools.allow` and `tools.deny` entries against a static catalog (when present)
 * and/or an explicit set of known operation names.
 */
export function validateToolPermissions(
  permissions: AppPermissions,
  catalog?: Pick<AppCatalogFile, 'actions'>,
  extraKnownOperations?: ReadonlySet<string>,
): void {
  const normalized = normalizeToolPermissions(permissions);
  if (!catalog && !extraKnownOperations) return;
  const known = new Set<string>(extraKnownOperations ?? []);
  if (catalog) {
    for (const action of catalog.actions) known.add(action.name);
  }
  const listed = [...(normalized.allow === '*' ? [] : normalized.allow), ...normalized.deny];
  const unknown = listed.filter(name => !known.has(name));
  if (unknown.length) {
    throw new Error(`Unknown operation(s) in tools permissions: ${[...new Set(unknown)].join(', ')}.`);
  }
}

/** Extract property names in `configSchema` annotated with `credential: true` (containing env var names, never values). */
export function manifestCredentialFields(manifest: Pick<AppManifest, 'configSchema'>): string[] {
  const properties = isPlainObject(manifest.configSchema?.properties)
    ? (manifest.configSchema!.properties as Record<string, JsonSchema>)
    : undefined;
  if (!properties) return [];
  return Object.entries(properties)
    .filter(([, field]) => isPlainObject(field) && field.type === 'string' && field.credential === true)
    .map(([key]) => key);
}

/** Statically read and validate `app.json` from an App directory without executing any code (ADR-0020). */
export function loadAppManifestFromDir(dir: string, expectedId?: string): AppManifest {
  const filePath = join(dir, 'app.json');
  const stats = lstatSync(filePath);
  if (stats.isSymbolicLink() || !stats.isFile()) {
    throw new Error(`App manifest must be a regular file: ${filePath}`);
  }
  const rawText = readFileSync(filePath, 'utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (error) {
    throw new Error(`Invalid JSON in ${filePath}: ${error instanceof Error ? error.message : String(error)}`);
  }
  return validateAppManifest(parsed, expectedId);
}

/** Statically read and validate a `catalog.json` file without executing any code (ADR-0020). */
export function loadAppCatalogFromFile(filePath: string): AppCatalogFile {
  const stats = lstatSync(filePath);
  if (stats.isSymbolicLink() || !stats.isFile()) {
    throw new Error(`App catalog must be a regular file: ${filePath}`);
  }
  const rawText = readFileSync(filePath, 'utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (error) {
    throw new Error(`Invalid JSON in ${filePath}: ${error instanceof Error ? error.message : String(error)}`);
  }
  return validateAppCatalog(parsed, filePath);
}

/** Statically load an app directory's `catalog.json` (or explicit `manifest.catalogFile`) if present. */
export function loadAppCatalogFromDir(
  dir: string,
  manifest?: Pick<AppManifest, 'catalogFile'>,
): { catalog?: AppCatalogFile; catalogFile?: string } {
  const relFile = manifest?.catalogFile ?? 'catalog.json';
  validateSafeRelativePath(relFile, 'catalogFile');
  const resolvedDir = resolve(dir);
  const resolvedFile = resolve(resolvedDir, relFile);
  const relCheck = relative(resolvedDir, resolvedFile);
  if (relCheck.startsWith('..') || isAbsolute(relCheck)) {
    throw new Error(`Catalog path "${relFile}" escapes app directory "${dir}".`);
  }
  try {
    const segments = relFile.split('/');
    let cursor = resolvedDir;
    for (let i = 0; i < segments.length; i++) {
      cursor = join(cursor, segments[i]!);
      const stats = lstatSync(cursor);
      if (stats.isSymbolicLink()) {
        throw new Error(`Catalog path "${relFile}" must not traverse symbolic links.`);
      }
      if (i < segments.length - 1 && !stats.isDirectory()) {
        throw new Error(`Catalog path "${relFile}" has a non-directory parent segment.`);
      }
    }
    const realDir = realpathSync(resolvedDir);
    const realFile = realpathSync(resolvedFile);
    const realRel = relative(realDir, realFile);
    if (realRel.startsWith('..') || isAbsolute(realRel)) {
      throw new Error(`Catalog path "${relFile}" escapes app directory "${dir}".`);
    }
    return { catalog: loadAppCatalogFromFile(resolvedFile), catalogFile: resolvedFile };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' && !manifest?.catalogFile) {
      return {};
    }
    throw error;
  }
}
