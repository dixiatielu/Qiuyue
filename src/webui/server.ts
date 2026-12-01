import { CredentialConflictError, appCredentialReferences, coreCredentialFields } from '../credentials.js';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { dirname, extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createConfigAppRegistry, loadConfig, webuiSettings, type Config } from '../config.js';
import { modelReadiness, modelUse } from '../model.js';
import { probeModel } from '../probe.js';
import { builtinEvalCases, builtinReviewEvalCases, evalModel } from '../eval.js';
import { callControl } from '../control.js';
import { canonicalLinkPair } from '../store/person-links.js';
import { errorText } from '../domain.js';
import type { ActivityPrompt } from '../app-host.js';
import type { AppManagerStatus, AppReloadResult } from '../app-manager.js';
import {
  CREDENTIAL_ENV_PATTERN,
  assertValidInstanceId,
  formatAppToolName,
  manifestCredentialFields,
  normalizeToolPermissions,
  permitsOperation,
  type ResolvedAppTraits,
} from '../app-manifest.js';
import type { AppRegistryEntry } from '../app-registry.js';
import { BUILTIN_APP_IDS } from '../apps/index.js';
import { systemInstructions } from '../prompts.js';
import { ui } from '../ui-language.js';
import { LiveMirror, ServiceJobs, alive, busyReasons, changedSince, processStartedAt, serviceCommand, serviceState } from './daemon.js';
import { ConflictError, OperatorFiles, hash, historyKinds, type HistoryKind } from './files.js';
import { inspectConfig } from './inspect.js';
import { ProviderProfiles, catalog, remoteModels, testEmbedding, testModel, type ProviderProfile } from './providers.js';
import { LifeReader, type AnalyticsWindow } from './reader.js';
import { EvalHistoryStore, PricingStore, ReplayDraftStore, toReplayCases } from './workbench.js';
import { loginPage } from './login.js';
import { drawingIdPattern, validateDrawingPatch, validateDrawingQuery, type DrawingQuery } from '../apps/gallery/store.js';

const publicDir = resolve(fileURLToPath(new URL('./public/', import.meta.url)));
const modulesDir = resolve(fileURLToPath(new URL('../../node_modules/', import.meta.url)));
const vendored = new Set(['preact', 'htm', 'markdown-it']);
const types: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml' };
const cookie = 'qiuyue_webui';
// These contain presentation only. Management modules and every API still require authentication.
const loginAssets = new Set(['/app/style.css', '/app/favicon.svg', '/app/login.js', '/app/theme.js']);

/** Percent-decoding that answers a malformed sequence with nothing, which its caller refuses, rather than with an exception that becomes a 500. */
const decoded = (value: string) => { try { return decodeURIComponent(value); } catch { return undefined; } };
class HttpError extends Error { constructor(readonly status: number, message: string) { super(message); } }
type Handler = (request: { url: URL; body: any; params: string[] }) => unknown | Promise<unknown>;
type Paths = { database: string; socket: string; log: string };

function send(response: ServerResponse, status: number, body: string | Buffer, type = 'application/json; charset=utf-8', headers: Record<string, string> = {}) {
  response.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'X-Frame-Options': 'DENY', ...headers });
  response.end(body);
}
function readBody(request: IncomingMessage, limit = 2_000_000): Promise<any> {
  return new Promise((done, fail) => {
    const chunks: Buffer[] = []; let size = 0;
    request.on('data', (chunk: Buffer) => { size += chunk.length; if (size > limit) { fail(new HttpError(413, 'The request is too large.')); request.destroy(); } else chunks.push(chunk); });
    request.on('end', () => { try { done(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); } catch { fail(new HttpError(400, 'The request body must be JSON.')); } });
    request.on('error', fail);
  });
}
/** The last lines of a log that may be large, read from its end. */
function tail(path: string, lines: number, bytes = 256_000) {
  if (!existsSync(path)) return '';
  const size = statSync(path).size; const length = Math.min(size, bytes);
  const buffer = Buffer.alloc(length); const fd = openSync(path, 'r');
  try { readSync(fd, buffer, 0, length, size - length); } finally { closeSync(fd); }
  return buffer.toString('utf8').split('\n').slice(-lines - 1).join('\n');
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const SINGLETON_FALLBACK_TOKENS: Readonly<Record<string, string>> = Object.freeze({
  drawing: 'MODEL_API_KEY',
  'web-search': 'DEEPSEEK_API_KEY',
});

function mergeAppSettings(
  defaults: Record<string, unknown> | undefined,
  rawSettings: Record<string, unknown> | undefined,
): Record<string, unknown> {
  const merged: Record<string, unknown> = {
    ...structuredClone(defaults ?? {}),
    ...structuredClone(rawSettings ?? {}),
  };
  if (isPlainObject(defaults?.features) && isPlainObject(rawSettings?.features)) {
    merged.features = {
      ...structuredClone(defaults.features),
      ...structuredClone(rawSettings.features),
    };
  }
  return merged;
}

function resolveInstanceTokenEnv(
  appId: string,
  entry: AppRegistryEntry | undefined,
  rawObj: Record<string, unknown>,
  mergedSettings: Record<string, unknown>,
): string | null {
  if (typeof rawObj.tokenEnv === 'string' && rawObj.tokenEnv.trim()) return rawObj.tokenEnv.trim();
  if (entry?.traits.account?.defaultTokenEnv) return entry.traits.account.defaultTokenEnv;
  if (entry) {
    for (const field of manifestCredentialFields(entry.manifest)) {
      const value = mergedSettings[field];
      if (typeof value === 'string' && value.trim()) return value.trim();
    }
  }
  return SINGLETON_FALLBACK_TOKENS[appId] ?? null;
}

function buildAppInstancePayload(
  appId: string,
  existing: unknown,
  patch: Record<string, unknown>,
  isCreate: boolean,
): Record<string, unknown> {
  const base: Record<string, unknown> =
    typeof existing === 'boolean'
      ? { app: appId, enabled: existing }
      : isPlainObject(existing)
        ? structuredClone(existing)
        : {};
  const next: Record<string, unknown> = { ...base, app: appId };

  if (patch.enabled !== undefined) {
    if (typeof patch.enabled !== 'boolean') throw new HttpError(400, 'enabled must be a boolean.');
    next.enabled = patch.enabled;
  } else if (isCreate && next.enabled === undefined) {
    next.enabled = true;
  }

  if (Object.hasOwn(patch, 'essential')) {
    if (patch.essential === null || patch.essential === undefined) delete next.essential;
    else if (typeof patch.essential === 'boolean') next.essential = patch.essential;
    else throw new HttpError(400, 'essential must be a boolean or null.');
  }

  if (Object.hasOwn(patch, 'accountId')) {
    if (patch.accountId === null || patch.accountId === undefined || patch.accountId === '') {
      delete next.accountId;
    } else if (typeof patch.accountId === 'string') {
      next.accountId = patch.accountId.trim();
    } else {
      throw new HttpError(400, 'accountId must be a string or null.');
    }
  }

  if (Object.hasOwn(patch, 'tokenEnv')) {
    if (patch.tokenEnv === null || patch.tokenEnv === undefined || patch.tokenEnv === '') {
      delete next.tokenEnv;
    } else if (typeof patch.tokenEnv === 'string') {
      next.tokenEnv = patch.tokenEnv.trim();
    } else {
      throw new HttpError(400, 'tokenEnv must be a string or null.');
    }
  }

  if (Object.hasOwn(patch, 'tools')) {
    if (patch.tools === null || patch.tools === undefined) {
      delete next.tools;
    } else {
      const normalized = normalizeToolPermissions(patch.tools);
      next.tools = {
        allow: normalized.allow === '*' ? '*' : [...normalized.allow].sort(),
        deny: [...normalized.deny].sort(),
      };
    }
  }

  if (Object.hasOwn(patch, 'settings')) {
    if (patch.settings === null || patch.settings === undefined) {
      delete next.settings;
    } else if (isPlainObject(patch.settings)) {
      const cleaned = Object.fromEntries(
        Object.entries(structuredClone(patch.settings)).filter(([, value]) => value !== undefined),
      );
      if (Object.keys(cleaned).length > 0) next.settings = cleaned;
      else delete next.settings;
    } else {
      throw new HttpError(400, 'settings must be an object.');
    }
  }

  return next;
}

/** The management page: reads and saves the operator's files, follows the daemon, and asks it to act through the management interface (ADR-0020). */
export class WebUi {
  readonly files: OperatorFiles;
  readonly reader: LifeReader;
  readonly mirror: LiveMirror;
  readonly jobs: ServiceJobs;
  readonly providers: ProviderProfiles;
  readonly pricing: PricingStore;
  readonly evalHistory: EvalHistoryStore;
  readonly replayDrafts: ReplayDraftStore;
  private routes: { method: string; pattern: RegExp; handler: Handler }[] = [];
  private inspected?: { key: string; result: ReturnType<typeof inspectConfig> };
  private page?: { html: string; csp: string };
  constructor(configPath: string, private token: string, readonly paths: Paths) {
    this.files = new OperatorFiles(configPath);
    this.reader = new LifeReader(paths.database);
    this.mirror = new LiveMirror(paths.socket);
    this.jobs = new ServiceJobs(this.mirror, this.reader);
    this.providers = new ProviderProfiles(resolve(this.files.dataDir, 'providers.json'));
    this.pricing = new PricingStore(resolve(this.files.dataDir, 'pricing.json'));
    this.evalHistory = new EvalHistoryStore(resolve(this.files.dataDir, 'eval-history.json'));
    this.replayDrafts = new ReplayDraftStore(resolve(this.files.dataDir, 'replay-drafts.json'));
    this.register();
  }
  static paths(configPath: string): Paths {
    const base = dirname(configPath);
    let raw: Record<string, any> = {};
    try { raw = JSON.parse(readFileSync(configPath, 'utf8')); } catch { /* defaults until the configuration is repaired */ }
    const database = resolve(base, raw.database ?? 'data/life.sqlite');
    return { database, socket: resolve(base, raw.socket ?? 'data/control.sock'), log: resolve(dirname(database), 'runtime.log') };
  }
  private current(): { raw: Record<string, any>; config?: Config; error?: string } {
    // A file that is not even JSON still opens the page, whose editor is where it gets repaired.
    let raw: Record<string, any> = {};
    try { raw = this.files.raw(); return { raw, config: loadConfig(this.files.configPath) }; } catch (error) { return { raw, error: errorText(error) }; }
  }
  /** Only the daemon changes her state (ADR-0020): with none running the page refuses rather than open the life database itself. */
  private async control(args: string[], yes = false) {
    try { return await callControl(this.paths.socket, { args, yes }); }
    catch (error) {
      if (['ENOENT', 'ECONNREFUSED'].includes((error as NodeJS.ErrnoException).code ?? '')) throw new HttpError(409, 'The daemon is not running. Start it first; the page does not change the life database itself.');
      throw error;
    }
  }
  /** Whether a start with this configuration would continue the working context saved now. */
  private continuity(config: Config) {
    const saved = this.reader.workingContext();
    const credentials = this.files.credentials();
    const key = hash(JSON.stringify(config) + credentials.revision);
    if (this.inspected?.key !== key) this.inspected = { key, result: inspectConfig(config, credentials.get) };
    const result = this.inspected.result;
    // An external app's tools are known only once its code runs, which the page never does (ADR-0020).
    const externalActive = result.hasExternalApps;
    return {
      continues: externalActive ? null : Boolean(saved?.current && result.identities.includes(saved.identity)),
      unknown: externalActive,
      saved: saved ? { at: saved.updatedAt, current: saved.current } : null,
      plugins: result.plugins,
      apps: result.apps,
      tools: result.tools.length,
      credentials: result.credentials,
      models: result.models,
    };
  }
  private on(method: string, path: string, handler: Handler) {
    this.routes.push({ method, pattern: new RegExp(`^${path.replace(/:\w+/g, '([^/]+)')}$`), handler });
  }
  private register() {
    this.on('GET', '/api/overview', async () => {
      const { raw, config, error } = this.current();
      const settings = webuiSettings(raw);
      const daemon = this.reader.daemon();
      const running = daemon !== undefined && alive(daemon.pid);
      const startedAt = running ? processStartedAt(daemon.pid) : undefined;
      let status: unknown = null;
      if (running) { try { status = await callControl(this.paths.socket, { args: ['status'] }); } catch { /* the live view says why */ } }
      return {
        lang: config?.uiLanguage ?? 'en', configPath: this.files.configPath,
        config: { valid: Boolean(config), error },
        daemon: { running, pid: running ? daemon.pid : undefined, startedAt, changed: changedSince(startedAt, { config: this.files.configPath, persona: (() => { try { return this.files.personaPath(raw); } catch { return undefined; } })(), prompt: this.files.promptPath(raw), credentials: this.files.credentials().paths.file }) },
        service: settings.service ? { unit: settings.service, ...await serviceState(settings.service) } : null,
        live: { connected: this.mirror.connected, message: this.mirror.message },
        status, busy: busyReasons(this.mirror, this.reader), activity: this.reader.activity(), counts: this.reader.counts(),
        context: config ? this.continuity(config) : null, job: this.jobs.job ?? null,
      };
    });
    this.on('POST', '/api/control', ({ body }) => {
      const args = body.args;
      if (!Array.isArray(args) || !['pause', 'resume', 'life on', 'life off'].includes(args.join(' '))) throw new HttpError(400, 'Only pause, resume, and life on|off are available here.');
      return this.control(args);
    });
    this.on('POST', '/api/service', async ({ body }) => {
      const unit = webuiSettings(this.files.raw()).service;
      if (!unit) throw new HttpError(409, 'webui.service is not set, so the page cannot start or stop the daemon.');
      if (body.action === 'start') { await serviceCommand(unit, 'start'); return { started: true }; }
      if (body.action !== 'restart' && body.action !== 'stop') throw new HttpError(400, 'Unknown service action.');
      return this.jobs.start(unit, body.action, body.whenIdle !== false);
    });
    this.on('DELETE', '/api/service/job', () => this.jobs.cancel() ?? null);
    this.on('GET', '/api/logs', ({ url }) => ({ text: tail(this.paths.log, Math.min(Math.max(1, Number(url.searchParams.get('lines')) || 200), 2000)), trace: this.reader.trace(Math.min(Math.max(1, Number(url.searchParams.get('trace')) || 50), 500)) }));
    this.on('GET', '/api/events/recent', ({ url }) => ({ items: this.reader.recentEvents(Math.min(Math.max(1, Number(url.searchParams.get('limit')) || 40), 150)) }));
    this.on('GET', '/api/model-usage', ({ url }) => {
      const rawWindow = url.searchParams.get('window');
      const window: AnalyticsWindow = rawWindow === '7d' || rawWindow === '30d' ? rawWindow : '24h';
      return this.reader.modelUsage(Date.now(), { window, pricing: this.pricing.read() });
    });
    this.on('GET', '/api/pricing', () => this.pricing.read());
    this.on('PUT', '/api/pricing', ({ body }) => this.pricing.save(body));
    this.on('GET', '/api/health', () => this.reader.health(this.current().config));
    this.on('POST', '/api/backup', ({ body }) => {
      const args = ['backup'];
      if (body.out !== undefined && body.out !== null && String(body.out).trim() !== '') {
        const out = String(body.out).trim();
        if (out.length > 500 || /[\0\r\n]/.test(out)) throw new HttpError(400, 'Invalid backup destination path.');
        args.push('--out', out);
      }
      if (body.keep !== undefined && body.keep !== null && body.keep !== '') {
        const keep = Number(body.keep);
        if (!Number.isSafeInteger(keep) || keep < 1 || keep > 1000) throw new HttpError(400, 'keep must be a positive integer (1–1000).');
        args.push('--keep', String(keep));
      }
      return this.control(args);
    });
    this.on('POST', '/api/models/resolve', ({ body }) => {
      const config = this.files.check(body.raw);
      return { main: modelUse(config, 'main'), review: modelUse(config, 'review'), readiness: modelReadiness(config, this.files.credentials().get) };
    });

    this.on('GET', '/api/config', () => {
      const text = this.files.configText();
      let raw: unknown = null;
      try { raw = this.files.raw(); } catch { /* the raw editor shows the text to repair */ }
      const { config, error } = raw ? this.current() : { config: undefined, error: 'The configuration is not valid JSON.' };
      const { persona: _persona, systemPrompt: _prompt, ...effective } = config ?? ({} as Partial<Config>);
      return { text, hash: hash(text), raw, effective: config ? effective : null, error: error ?? null };
    });
    this.on('POST', '/api/config/check', ({ body }) => {
      try { const config = this.files.check(body.raw); return { valid: true, context: this.continuity(config) }; }
      catch (error) { return { valid: false, error: errorText(error) }; }
    });
    this.on('PUT', '/api/config', ({ body }) => {
      const config = this.files.saveConfig(body.raw, body.hash);
      return { hash: hash(this.files.configText()), context: this.continuity(config) };
    });
    this.on('GET', '/api/history/:kind', ({ params }) => this.files.history(this.kind(params[0]!)));
    this.on('GET', '/api/history/:kind/:id', ({ params }) => ({ text: this.files.version(this.kind(params[0]!), params[1]!) }));

    this.on('GET', '/api/persona', () => this.files.persona());
    this.on('PUT', '/api/persona', ({ body }) => { this.files.savePersona(String(body.text ?? ''), body.hash); return this.after(); });
    this.on('GET', '/api/prompt', () => this.files.prompt());
    this.on('PUT', '/api/prompt', ({ body }) => { this.files.savePrompt(String(body.text ?? ''), body.hash); return this.after(); });
    this.on('DELETE', '/api/prompt', () => { this.files.resetPrompt(); return this.after(); });
    this.on('POST', '/api/prompt/preview', async ({ body }) => {
      const { raw, config } = this.current();
      const persona = typeof body.persona === 'string' ? body.persona : config?.persona ?? this.files.persona().text;
      const template = typeof body.template === 'string' ? body.template : config?.systemPrompt;
      let activities: ActivityPrompt[] = [], platformNotes: string[] = [], pluginSource: 'running' | 'builtin' | 'unavailable' = 'unavailable';
      try {
        activities = await callControl(this.paths.socket, { args: ['apps', 'prompts'] }) as ActivityPrompt[];
        try { platformNotes = await callControl(this.paths.socket, { args: ['apps', 'notes'] }) as string[]; } catch { platformNotes = []; }
        pluginSource = 'running';
      } catch {
        // Never import external app code in the management process just to render a preview.
        if (config) {
          const inspected = inspectConfig(config, this.files.credentials().get);
          activities = inspected.activityPrompts;
          platformNotes = inspected.platformNotes;
          pluginSource = 'builtin';
        }
      }
      const text = systemInstructions({ persona, life: { allowFiction: Boolean(config?.life.allowFiction ?? raw.life?.allowFiction) } as Config['life'], systemPrompt: template }, activities, [], platformNotes);
      return { text, chars: text.length, activities, platformNotes, pluginSource };
    });

    const listApps = async () => {
      const { raw, config, error } = this.current();
      const configHash = (() => { try { return hash(this.files.configText()); } catch { return ''; } })();
      let running: AppManagerStatus | null = null;
      let runtimeError: string | undefined;
      try { running = await callControl(this.paths.socket, { args: ['apps', 'status'] }) as AppManagerStatus; }
      catch (err) { runtimeError = errorText(err); }

      const daemon = this.reader.daemon();
      const daemonRunning = Boolean(running) || (daemon !== undefined && alive(daemon.pid));
      const baseDir = dirname(this.files.configPath);
      const appsDirectory = config?.appsDirectory ?? resolve(baseDir, typeof raw.appsDirectory === 'string' && raw.appsDirectory.trim() ? raw.appsDirectory : 'apps');
      const appsDataDirectory = config?.appsDataDirectory ?? resolve(baseDir, typeof raw.appsDataDirectory === 'string' && raw.appsDataDirectory.trim() ? raw.appsDataDirectory : 'data/apps');
      const appReloadTimeoutMs = config?.appReloadTimeoutMs ?? (typeof raw.appReloadTimeoutMs === 'number' ? raw.appReloadTimeoutMs : 120_000);

      // Strictly static discovery (app.json + catalog.json): never executes external index.mjs (ADR-0020).
      const registry = createConfigAppRegistry(appsDirectory);
      const discoveredEntries = registry.list();
      const diagnostics = registry.diagnostics();
      const metadata = Object.fromEntries(discoveredEntries.map(entry => [entry.id, entry.manifest]));
      const errors = Object.fromEntries(diagnostics.map(diag => [diag.id, diag.error]));

      const templates = discoveredEntries.map(entry => ({
        id: entry.id,
        origin: entry.origin,
        manifest: entry.manifest,
        traits: entry.traits,
        category: entry.manifest.category ?? 'utility',
        hasCatalog: Boolean(entry.catalog),
        catalogActionCount: entry.catalog?.actions.length ?? 0,
        catalogSource: entry.catalog?.source ?? null,
        ...(entry.catalogError ? { catalogError: entry.catalogError } : {}),
        directory: entry.directory ?? null,
      }));

      const rawAppsObj: Record<string, unknown> = isPlainObject(raw.apps) ? raw.apps : {};
      const inspected = config ? this.continuity(config) : null;
      const inspectedInstanceTools = config ? this.inspected?.result.instanceTools : undefined;

      // Read credential status metadata only (masked value / source / set boolean — never raw secret values).
      const credRefs = appCredentialReferences({ appsDirectory, apps: config?.apps ?? (rawAppsObj as Record<string, any>) }, registry);
      const credNames = new Set<string>([
        ...credRefs.map(ref => ref.name),
        ...Object.values(SINGLETON_FALLBACK_TOKENS),
      ]);
      for (const value of Object.values(rawAppsObj)) {
        if (isPlainObject(value) && typeof value.tokenEnv === 'string' && CREDENTIAL_ENV_PATTERN.test(value.tokenEnv)) {
          credNames.add(value.tokenEnv);
        }
      }
      const credentials = this.files.credentials();
      const credStatusMap = new Map(
        credentials.list([...credNames]).map(item => [
          item.name,
          { name: item.name, set: item.set, source: item.source, writable: item.writable, maskedValue: item.value },
        ]),
      );
      const resolveCredStatus = (name: string) => {
        const cached = credStatusMap.get(name);
        if (cached) return cached;
        const item = credentials.list([name]).find(entry => entry.name === name);
        const status = item
          ? { name: item.name, set: item.set, source: item.source, writable: item.writable, maskedValue: item.value }
          : { name, set: false, source: 'missing' as const, writable: true, maskedValue: '' };
        credStatusMap.set(name, status);
        return status;
      };

      const runningMap = new Map((running?.apps ?? []).map(app => [app.instanceId, app]));
      const orderedIds: string[] = [];
      const seenIds = new Set<string>();
      const pushId = (id: string) => { if (!seenIds.has(id)) { seenIds.add(id); orderedIds.push(id); } };

      for (const id of Object.keys(rawAppsObj)) pushId(id);
      for (const entry of discoveredEntries) {
        if (!entry.traits.multiInstance && entry.manifest.defaultEnabled === true) pushId(entry.id);
      }
      for (const live of running?.apps ?? []) pushId(live.instanceId);

      const instances = orderedIds.map(instanceId => {
        const rawEntry = Object.hasOwn(rawAppsObj, instanceId) ? rawAppsObj[instanceId] : undefined;
        const rawObj: Record<string, unknown> = isPlainObject(rawEntry) ? rawEntry : {};
        const cfgEntry = config?.apps[instanceId];
        const live = runningMap.get(instanceId);
        const appId = cfgEntry?.app
          ?? (typeof rawObj.app === 'string' && rawObj.app.trim() ? rawObj.app.trim() : undefined)
          ?? live?.appId
          ?? instanceId;
        const regEntry = registry.get(appId);
        const traits: ResolvedAppTraits = regEntry?.traits ?? {
          multiInstance: false,
          reload: live?.reload ?? 'hot',
          essential: live?.essential ?? false,
        };
        const configured = Object.hasOwn(rawAppsObj, instanceId);
        const autoEnabled = !configured && Boolean(regEntry && !regEntry.traits.multiInstance && regEntry.manifest.defaultEnabled === true);
        const removedFromConfig = !configured && !autoEnabled && Boolean(live);
        const enabled = cfgEntry
          ? cfgEntry.enabled
          : typeof rawEntry === 'boolean'
            ? rawEntry
            : isPlainObject(rawEntry)
              ? (typeof rawEntry.enabled === 'boolean' ? rawEntry.enabled : true)
              : autoEnabled
                ? true
                : false;
        const essential = cfgEntry?.essential
          ?? (typeof rawObj.essential === 'boolean' ? rawObj.essential : undefined)
          ?? live?.essential
          ?? traits.essential;
        const essentialOverride = cfgEntry?.essential !== undefined
          ? cfgEntry.essential
          : (typeof rawObj.essential === 'boolean' ? rawObj.essential : null);
        const accountId = cfgEntry?.accountId
          ?? (typeof rawObj.accountId === 'string' && rawObj.accountId.trim() ? rawObj.accountId.trim() : undefined)
          ?? live?.account?.accountId
          ?? null;
        const account = traits.account && accountId
          ? { platform: traits.account.platform, accountId }
          : (live?.account ?? null);

        const rawSettings = isPlainObject(rawObj.settings) ? structuredClone(rawObj.settings) : {};
        const settings = mergeAppSettings(regEntry?.manifest.defaults, rawSettings);
        const rawTokenEnv = typeof rawObj.tokenEnv === 'string' && rawObj.tokenEnv.trim() ? rawObj.tokenEnv.trim() : null;
        const tokenEnv = resolveInstanceTokenEnv(appId, regEntry, rawObj, settings);
        const tokenStatus = tokenEnv ? resolveCredStatus(tokenEnv) : null;

        let tools: { allow: '*' | string[]; deny: string[] } = { allow: '*', deny: [] };
        if (cfgEntry) {
          tools = cfgEntry.tools;
        } else if (rawObj.tools !== undefined) {
          try { tools = normalizeToolPermissions(rawObj.tools); } catch { /* fallback for invalid draft */ }
        }

        const hasCatalog = Boolean(regEntry?.catalog);
        const catalogActionCount = regEntry?.catalog?.actions.length ?? 0;
        const allowedOperationCount = hasCatalog && regEntry?.catalog
          ? regEntry.catalog.actions.filter(action => permitsOperation(tools, action.name)).length
          : null;

        let toolNames: string[] = [];
        if (enabled) {
          if (regEntry?.origin === 'builtin' && inspectedInstanceTools?.[instanceId]) {
            toolNames = inspectedInstanceTools[instanceId]!;
          } else if (regEntry?.catalog) {
            toolNames = regEntry.catalog.actions
              .filter(action => permitsOperation(tools, action.name))
              .map(action => formatAppToolName(instanceId, action.name, traits.multiInstance));
          }
        }

        const reloadMode = live?.reload ?? traits.reload ?? 'hot';
        const restartRequired = live ? live.restartRequired : reloadMode === 'restart';
        const pending = live?.pending ?? false;
        const state = daemonRunning
          ? (live ? live.state : (enabled ? 'unloaded' : 'disabled'))
          : (regEntry?.catalogError && enabled ? 'failed' : enabled ? 'stopped' : 'disabled');
        const instanceError = live?.error
          ?? regEntry?.catalogError
          ?? (!regEntry ? (registry.error(appId) ?? `Unknown app "${appId}".`) : null);

        return {
          instanceId,
          appId,
          origin: regEntry?.origin ?? live?.origin ?? 'unknown',
          name: regEntry?.manifest.name ?? live?.name ?? appId,
          version: regEntry?.manifest.version ?? live?.version ?? (regEntry?.origin === 'builtin' ? 'built-in' : null),
          description: regEntry?.manifest.description ?? '',
          category: regEntry?.manifest.category ?? live?.category ?? 'utility',
          configured,
          autoEnabled,
          removedFromConfig,
          enabled,
          essential,
          essentialOverride,
          account,
          accountId,
          tokenEnv,
          rawTokenEnv,
          tokenStatus,
          tools,
          settings,
          rawSettings,
          traits,
          hasCatalog,
          catalogActionCount,
          allowedOperationCount,
          reloadMode,
          restartRequired,
          pending,
          state,
          loadedAt: live?.loadedAt ?? null,
          error: instanceError,
          toolCount: toolNames.length,
          toolNames,
        };
      });

      const configuredInstances = Object.keys(config?.apps ?? rawAppsObj);
      const ids = [...new Set([...BUILTIN_APP_IDS, ...discoveredEntries.map(entry => entry.id), ...configuredInstances, ...(running?.apps.map(app => app.instanceId) ?? [])])];

      return {
        templates,
        instances,
        diagnostics,
        daemonRunning,
        appsDirectory,
        appsDataDirectory,
        appReloadTimeoutMs,
        configHash,
        // Existing compatibility fields retained for seamless consumers and tests:
        ids,
        metadata,
        errors,
        builtinIds: [...BUILTIN_APP_IDS],
        discovered: discoveredEntries,
        configured: config?.apps ?? raw.apps ?? {},
        switches: config?.apps ?? raw.apps ?? {},
        inspected,
        error: error ?? null,
        running,
        runtimeError,
        directory: appsDirectory,
      };
    };

    const reloadApps = async ({ body }: { body: any }) => {
      const target = body.target ?? body.id ?? 'all';
      if (typeof target !== 'string' || !/^[a-z][a-z0-9_-]{0,63}$/.test(target)) {
        throw new HttpError(400, 'Invalid app or instance ID.');
      }
      const result = await this.control(['apps', 'reload', target]) as AppReloadResult;
      const results: { instanceId: string; status: 'reloaded' | 'restart_required' | 'error'; reason?: string; error?: string }[] = [];
      for (const instanceId of result.changed ?? []) {
        results.push({ instanceId, status: 'reloaded' });
      }
      for (const instanceId of result.skippedRestartRequired ?? []) {
        results.push({
          instanceId,
          status: 'restart_required',
          ...(result.reason ? { reason: result.reason } : {}),
        });
      }
      if (result.status === 'failed') {
        results.push({
          instanceId: result.target,
          status: 'error',
          ...(result.error ? { error: result.error } : {}),
        });
      }
      this.inspected = undefined;
      return {
        ...result,
        reloaded: result.changed ?? [],
        results,
      };
    };

    const loadCatalog = (appId: string | undefined) => {
      if (!appId) throw new HttpError(404, 'Unknown app.');
      const { raw, config } = this.current();
      const appsDir = config?.appsDirectory ?? resolve(dirname(this.files.configPath), typeof raw.appsDirectory === 'string' && raw.appsDirectory.trim() ? raw.appsDirectory : 'apps');
      const registry = createConfigAppRegistry(appsDir);
      if (!registry.has(appId)) throw new HttpError(404, `Unknown app "${appId}".`);
      const catalog = registry.catalog(appId);
      if (!catalog) throw new HttpError(404, `No static catalog available for app "${appId}".`);
      return catalog;
    };

    const createAppInstanceConfig = ({ body }: { body: any }) => {
      const raw = this.files.raw();
      const appsDir = resolve(dirname(this.files.configPath), typeof raw.appsDirectory === 'string' && raw.appsDirectory.trim() ? raw.appsDirectory : 'apps');
      const registry = createConfigAppRegistry(appsDir);
      const appId = typeof body.app === 'string' ? body.app.trim() : '';
      const instanceId = typeof body.instanceId === 'string' ? body.instanceId.trim() : '';
      if (!appId) throw new HttpError(400, 'app is required.');
      const entry = registry.get(appId);
      if (!entry) {
        const discoveryError = registry.error(appId);
        throw new HttpError(400, discoveryError ? `App "${appId}" failed discovery: ${discoveryError}` : `Unknown app "${appId}".`);
      }
      assertValidInstanceId(instanceId, entry.id, entry.traits.multiInstance);

      const currentApps: Record<string, unknown> = isPlainObject(raw.apps) ? { ...raw.apps } : {};
      if (Object.hasOwn(currentApps, instanceId)) {
        throw new HttpError(409, `App instance "${instanceId}" already exists.`);
      }
      currentApps[instanceId] = buildAppInstancePayload(entry.id, undefined, body, true);
      const nextRaw = { ...raw, apps: currentApps };
      const saved = this.files.saveConfig(nextRaw, typeof body.hash === 'string' ? body.hash : undefined);
      this.inspected = undefined;
      return {
        instanceId,
        instance: saved.apps[instanceId],
        hash: hash(this.files.configText()),
        context: this.continuity(saved),
        reloadMode: entry.traits.reload,
        restartRequired: entry.traits.reload === 'restart',
      };
    };

    const updateAppInstanceConfig = ({ params, body }: { params: string[]; body: any }) => {
      const instanceId = decoded(params[0]!);
      if (!instanceId) throw new HttpError(400, 'Invalid instance ID.');
      const raw = this.files.raw();
      const appsDir = resolve(dirname(this.files.configPath), typeof raw.appsDirectory === 'string' && raw.appsDirectory.trim() ? raw.appsDirectory : 'apps');
      const registry = createConfigAppRegistry(appsDir);
      const currentApps: Record<string, unknown> = isPlainObject(raw.apps) ? { ...raw.apps } : {};
      const existsInConfig = Object.hasOwn(currentApps, instanceId);
      const existing = existsInConfig ? currentApps[instanceId] : undefined;

      let appId: string;
      if (existsInConfig) {
        appId = isPlainObject(existing) && typeof existing.app === 'string' && existing.app.trim()
          ? existing.app.trim()
          : instanceId;
        if (typeof body.app === 'string' && body.app.trim() && body.app.trim() !== appId) {
          throw new HttpError(400, `Cannot change app type of existing instance "${instanceId}" from "${appId}" to "${body.app}".`);
        }
      } else {
        const singleton = registry.get(instanceId);
        if (!singleton || singleton.traits.multiInstance) {
          throw new HttpError(404, `App instance "${instanceId}" was not found.`);
        }
        appId = singleton.id;
      }

      const entry = registry.get(appId);
      if (!entry) {
        const discoveryError = registry.error(appId);
        throw new HttpError(400, discoveryError ? `App "${appId}" failed discovery: ${discoveryError}` : `Unknown app "${appId}".`);
      }

      currentApps[instanceId] = buildAppInstancePayload(entry.id, existing, body, !existsInConfig);
      const nextRaw = { ...raw, apps: currentApps };
      const saved = this.files.saveConfig(nextRaw, typeof body.hash === 'string' ? body.hash : undefined);
      this.inspected = undefined;
      return {
        instanceId,
        instance: saved.apps[instanceId],
        hash: hash(this.files.configText()),
        context: this.continuity(saved),
        reloadMode: entry.traits.reload,
        restartRequired: entry.traits.reload === 'restart',
      };
    };

    const deleteAppInstanceConfig = ({ params, body }: { params: string[]; body: any }) => {
      const instanceId = decoded(params[0]!);
      if (!instanceId) throw new HttpError(400, 'Invalid instance ID.');
      const raw = this.files.raw();
      const currentApps: Record<string, unknown> = isPlainObject(raw.apps) ? { ...raw.apps } : {};
      if (!Object.hasOwn(currentApps, instanceId)) {
        throw new HttpError(404, `App instance "${instanceId}" was not found.`);
      }
      const existing = currentApps[instanceId];
      const appId = isPlainObject(existing) && typeof existing.app === 'string' && existing.app.trim()
        ? existing.app.trim()
        : instanceId;
      const appsDir = resolve(dirname(this.files.configPath), typeof raw.appsDirectory === 'string' && raw.appsDirectory.trim() ? raw.appsDirectory : 'apps');
      const registry = createConfigAppRegistry(appsDir);
      const entry = registry.get(appId);
      if (entry && !entry.traits.multiInstance) {
        throw new HttpError(400, `Singleton app "${instanceId}" cannot be deleted; disable it instead.`);
      }

      delete currentApps[instanceId];
      const nextRaw = { ...raw, apps: currentApps };
      const saved = this.files.saveConfig(nextRaw, typeof body.hash === 'string' ? body.hash : undefined);
      this.inspected = undefined;
      return {
        deleted: true,
        instanceId,
        hash: hash(this.files.configText()),
        context: this.continuity(saved),
        reloadMode: entry?.traits.reload ?? 'hot',
        restartRequired: entry?.traits.reload === 'restart',
      };
    };

    this.on('GET', '/api/apps', listApps);
    this.on('GET', '/api/plugins', listApps);
    this.on('POST', '/api/apps/reload', reloadApps);
    this.on('POST', '/api/plugins/reload', reloadApps);
    this.on('POST', '/api/apps/instances', createAppInstanceConfig);
    this.on('PUT', '/api/apps/instances/:instanceId', updateAppInstanceConfig);
    this.on('DELETE', '/api/apps/instances/:instanceId', deleteAppInstanceConfig);
    this.on('GET', '/api/apps/:appId/catalog', ({ params }) => loadCatalog(decoded(params[0]!)));
    this.on('GET', '/api/adapters/:driver/catalog', ({ params }) => loadCatalog(decoded(params[0]!)));
    this.on('GET', '/api/snowluma', () => loadCatalog('snowluma'));

    this.on('GET', '/api/gallery', ({ url }) => {
      const query: DrawingQuery = { limit: 24 };
      for (const key of ['query', 'from', 'to', 'person', 'conversation'] as const) if (url.searchParams.has(key)) query[key] = url.searchParams.get(key)!;
      for (const key of ['favorite', 'archived', 'includeArchived', 'includeDeleted', 'needsDescription'] as const) if (url.searchParams.has(key)) {
        const value = url.searchParams.get(key); if (value !== 'true' && value !== 'false') throw new HttpError(400, `Invalid ${key}.`); query[key] = value === 'true';
      }
      for (const key of ['limit', 'offset'] as const) if (url.searchParams.has(key)) query[key] = Number(url.searchParams.get(key));
      if (url.searchParams.has('tag')) query.tags = url.searchParams.getAll('tag');
      validateDrawingQuery(query);
      return this.reader.drawings(this.drawingDirectory(), query);
    });
    this.on('GET', '/api/gallery/:id', ({ params }) => {
      const item = this.reader.drawing(this.drawingDirectory(), decodeURIComponent(params[0]!));
      if (!item) throw new HttpError(404, 'Drawing not found.'); return item;
    });
    this.on('PUT', '/api/gallery/:id', ({ params, body }) => {
      validateDrawingPatch(body.changes);
      return this.manageDrawing('update', decodeURIComponent(params[0]!), body);
    });
    this.on('DELETE', '/api/gallery/:id', ({ params, body }) => this.manageDrawing('delete', decodeURIComponent(params[0]!), body));

    this.on('GET', '/api/development', () => this.reader.development());
    this.on('GET', '/api/memories', ({ url }) => {
      const activeRaw = url.searchParams.get('active');
      const active = activeRaw === 'inactive' || activeRaw === 'all' ? activeRaw : 'active';
      const fictionalRaw = url.searchParams.get('fictional');
      const fictional = fictionalRaw === 'real' || fictionalRaw === 'fiction' ? fictionalRaw : 'all';
      return this.reader.memories({
        kind: url.searchParams.get('kind') ?? undefined,
        scope: url.searchParams.get('scope') ?? undefined,
        query: url.searchParams.get('query') ?? undefined,
        active,
        fictional,
        limit: url.searchParams.has('limit') ? Number(url.searchParams.get('limit')) : 40,
        offset: url.searchParams.has('offset') ? Number(url.searchParams.get('offset')) : 0,
      });
    });
    this.on('GET', '/api/diary', ({ url }) => this.reader.diary({
      query: url.searchParams.get('query') ?? undefined,
      includeFiction: url.searchParams.get('includeFiction') !== 'false',
      includeHistorical: url.searchParams.get('includeHistorical') === 'true',
      limit: url.searchParams.has('limit') ? Number(url.searchParams.get('limit')) : 30,
      offset: url.searchParams.has('offset') ? Number(url.searchParams.get('offset')) : 0,
    }));
    this.on('GET', '/api/people', ({ url }) => {
      const { config } = this.current();
      return this.reader.people({
        query: url.searchParams.get('query') ?? undefined,
        personChars: config?.development.personChars,
        scopeChars: config?.development.scopeChars,
      });
    });
    this.on('POST', '/api/people/link', ({ body }) => {
      const [a, b] = canonicalLinkPair(String(body.refA ?? ''), String(body.refB ?? ''));
      return this.control(['person', 'link', a, b]);
    });
    this.on('POST', '/api/people/unlink', ({ body }) => {
      const [a, b] = canonicalLinkPair(String(body.refA ?? ''), String(body.refB ?? ''));
      return this.control(['person', 'unlink', a, b]);
    });
    this.on('GET', '/api/people/:ref', ({ params }) => {
      const ref = decoded(params[0]!);
      if (!ref) throw new HttpError(400, 'Invalid person reference.');
      const { config } = this.current();
      const detail = this.reader.personDetail(ref, {
        personChars: config?.development.personChars,
        scopeChars: config?.development.scopeChars,
      });
      if (!detail) throw new HttpError(404, 'Person not found.');
      return detail;
    });
    this.on('GET', '/api/memory/:id', ({ params }) => {
      const id = decoded(params[0]!);
      if (!id) throw new HttpError(400, 'Invalid memory ID.');
      return this.reader.memory(id) ?? null;
    });
    this.on('POST', '/api/memory/:id/correct', ({ params, body }) => {
      if (typeof body.content !== 'string' || !body.content.trim()) throw new HttpError(400, 'Correction content is required.');
      const id = decoded(params[0]!);
      if (!id) throw new HttpError(400, 'Invalid memory ID.');
      return this.control(['memory', 'correct', id, body.content]);
    });
    this.on('POST', '/api/memory/:id/retire', ({ params }) => {
      const id = decoded(params[0]!);
      if (!id) throw new HttpError(400, 'Invalid memory ID.');
      return this.control(['memory', 'retire', id]);
    });
    this.on('POST', '/api/memory/:id/forget', ({ params, body }) => {
      const id = decoded(params[0]!);
      if (!id) throw new HttpError(400, 'Invalid memory ID.');
      return this.control(['memory', 'forget', id], body.yes === true);
    });

    this.on('GET', '/api/providers', () => ({ providers: this.providers.list(this.files.raw()) }));
    this.on('PUT', '/api/providers', ({ body }) => ({ providers: this.providers.save(body.providers) }));
    this.on('POST', '/api/providers/models', ({ body }) => { return remoteModels(body.provider as ProviderProfile, fetch, this.files.credentials().get).then(models => ({ models })); });
    this.on('GET', '/api/catalog', ({ url }) => catalog(url.searchParams.get('provider') ?? undefined));
    this.on('POST', '/api/test/model', ({ body }) => { return testModel(body.model, 60_000, this.files.credentials().get, { requireVision: body.requireVision !== false }); });
    this.on('POST', '/api/probe/model', ({ body }) => {
      return probeModel(body.model, {
        credential: this.files.credentials().get,
        requireVision: body.requireVision !== false,
        checkMidConvoTools: body.checkMidConvoTools !== false,
      });
    });
    this.on('GET', '/api/eval/cases', ({ url }) => {
      const role = url.searchParams.get('role') === 'review' ? 'review' : 'main';
      const source = role === 'review' ? builtinReviewEvalCases : builtinEvalCases;
      return {
        role,
        cases: source.map(item => ({ id: item.id, category: item.category, description: item.description, role })),
      };
    });
    this.on('GET', '/api/eval/history', () => ({ entries: this.evalHistory.list() }));
    this.on('DELETE', '/api/eval/history/:id', ({ params }) => {
      const id = decoded(params[0]!);
      if (!id) throw new HttpError(400, 'Invalid eval run ID.');
      if (!this.evalHistory.remove(id)) throw new HttpError(404, 'Eval history entry not found.');
      return { removed: true, runId: id };
    });
    this.on('POST', '/api/eval/run', async ({ body }) => {
      const { config } = this.current();
      if (!config) throw new HttpError(400, 'Fix configuration errors before running behavioral evaluation.');
      const role = body.role === 'review' ? 'review' : 'main';
      const caseIds = Array.isArray(body.caseIds) ? body.caseIds.map(String) : undefined;
      const report = await evalModel({
        config,
        role,
        ...(body.model ? { modelOverride: body.model } : {}),
        credential: this.files.credentials().get,
        ...(caseIds?.length ? { caseIds } : {}),
      });
      const entry = this.evalHistory.record(role, report, caseIds);
      return { entry, report };
    });
    this.on('POST', '/api/eval/model', ({ body }) => {
      const { config } = this.current();
      if (!config) throw new HttpError(400, 'Fix configuration errors before running behavioral evaluation.');
      const role = body.role === 'review' ? 'review' : 'main';
      const caseIds = Array.isArray(body.caseIds) ? body.caseIds.map(String) : undefined;
      return evalModel({
        config,
        role,
        ...(body.model ? { modelOverride: body.model } : {}),
        credential: this.files.credentials().get,
        ...(caseIds?.length ? { caseIds } : {}),
      });
    });

    this.on('GET', '/api/replay-drafts', () => {
      const drafts = this.replayDrafts.list();
      return { drafts, exportCases: toReplayCases(drafts) };
    });
    this.on('POST', '/api/replay-drafts', ({ body }) => ({ draft: this.replayDrafts.save(body) }));
    this.on('PUT', '/api/replay-drafts/:id', ({ params, body }) => {
      const id = decoded(params[0]!);
      if (!id) throw new HttpError(400, 'Invalid replay draft ID.');
      return { draft: this.replayDrafts.save(body, id) };
    });
    this.on('DELETE', '/api/replay-drafts/:id', ({ params }) => {
      const id = decoded(params[0]!);
      if (!id) throw new HttpError(400, 'Invalid replay draft ID.');
      if (!this.replayDrafts.remove(id)) throw new HttpError(404, 'Replay draft not found.');
      return { removed: true, id };
    });
    this.on('POST', '/api/test/embedding', ({ body }) => {
      return testEmbedding({ enabled: true, apiKeyEnv: 'MODEL_API_KEY', threshold: 0.65, searchThreshold: 0.55, limit: 3, stickerThreshold: 0.65, stickerLimit: 3, timeoutMs: 15_000, selfNames: [], ...body.embedding }, this.files.credentials().get);
    });

    this.on('GET', '/api/secrets', () => this.secrets());
    this.on('PUT', '/api/secrets', ({ body }) => {
      if (typeof body.name !== 'string' || (body.value !== null && typeof body.value !== 'string')) throw new HttpError(400, 'A name and a value, or null to remove it, are required.');
      if (typeof body.revision !== 'string') throw new HttpError(400, 'Reload the credential list before saving.');
      this.files.credentials().set(body.name, body.value === null || body.value === '' ? null : body.value, body.revision);
      this.inspected = undefined;
      return this.secrets();
    });
  }
  private kind(value: string): HistoryKind {
    if (!(historyKinds as string[]).includes(value)) throw new HttpError(404, 'Unknown history.');
    return value as HistoryKind;
  }
  private drawingDirectory() {
    let dir = 'data/drawings';
    try {
      const raw = this.files.raw();
      const galleryDir = raw.apps?.gallery && typeof raw.apps.gallery === 'object' ? raw.apps.gallery.settings?.dir : undefined;
      const drawingDir = raw.apps?.drawing && typeof raw.apps.drawing === 'object' ? raw.apps.drawing.settings?.dir : undefined;
      dir = (typeof galleryDir === 'string' && galleryDir.trim() ? galleryDir : undefined)
        ?? (typeof drawingDir === 'string' && drawingDir.trim() ? drawingDir : undefined)
        ?? dir;
    } catch { /* saved runtime directory remains readable */ }
    return resolve(dirname(this.files.configPath), dir);
  }
  private async manageDrawing(command: string, id: string, body: any) {
    if (!drawingIdPattern.test(id) || !Number.isSafeInteger(body.revision)) throw new HttpError(400, 'A drawing ID and revision are required.');
    try { return await callControl(this.paths.socket, { args: ['apps', 'manage', 'gallery', command, JSON.stringify({ id, revision: body.revision, changes: body.changes })] }); }
    catch (error) {
      if (/drawing changed/i.test(errorText(error))) throw new HttpError(409, errorText(error));
      if (['ENOENT', 'ECONNREFUSED'].includes((error as NodeJS.ErrnoException).code ?? '')) throw new HttpError(409, 'Start the daemon with the gallery app to organize works. Browsing remains available.');
      throw error;
    }
  }
  /** What a saved persona or prompt means for the next start. */
  private after() {
    const { config, error } = this.current();
    return { context: config ? this.continuity(config) : null, error: error ?? null };
  }
  /** All managed values are secrets; source metadata never includes an unmasked value. */
  private secrets() {
    let raw: Record<string, any> = {};
    let config: Config | undefined;
    try { ({ raw, config } = this.current()); } catch { /* still allow credentials while repairing config */ }
    const usedBy = new Map<string, string[]>();
    const use = (name: unknown, by: string) => { if (typeof name === 'string' && name) usedBy.set(name, [...usedBy.get(name) ?? [], by]); };
    for (const [section, field] of coreCredentialFields) use((config as any)?.[section]?.[field] ?? raw[section]?.[field], section);
    if (config) {
      for (const owner of ['main', 'review'] as const) {
        const assigned = modelUse(config, owner);
        use(assigned.thinking.apiKeyEnv, owner === 'main' ? 'model' : 'review.model');
        use(assigned.compaction.apiKeyEnv, `compaction:${owner}`);
      }
    } else {
      use(raw.review?.model?.apiKeyEnv, 'review.model');
      use(raw.compaction?.model?.apiKeyEnv, 'compaction.model');
    }
    const appsDirectory = config?.appsDirectory ?? resolve(dirname(this.files.configPath), typeof raw.appsDirectory === 'string' && raw.appsDirectory.trim() ? raw.appsDirectory : 'apps');
    const appsMap = config?.apps ?? (raw.apps && typeof raw.apps === 'object' && !Array.isArray(raw.apps) ? raw.apps : {});
    const registry = createConfigAppRegistry(appsDirectory);
    const refsByName = new Map<string, { appId: string; instanceId?: string; origin: 'builtin' | 'external' | 'unknown'; source: string; field?: string }[]>();
    for (const ref of appCredentialReferences({ appsDirectory, apps: appsMap }, registry)) {
      use(ref.name, `app:${ref.instanceId ?? ref.appId}`);
      const list = refsByName.get(ref.name) ?? [];
      list.push({
        appId: ref.appId,
        ...(ref.instanceId !== undefined ? { instanceId: ref.instanceId } : {}),
        origin: registry.get(ref.appId)?.origin ?? 'unknown',
        source: ref.source,
        ...(ref.field !== undefined ? { field: ref.field } : {}),
      });
      refsByName.set(ref.name, list);
    }
    try { for (const profile of this.providers.list(raw)) use(profile.apiKeyEnv, `provider:${profile.name}`); } catch { /* unreadable providers add no names */ }
    const credentials = this.files.credentials();
    return {
      file: credentials.paths.file,
      revision: credentials.revision,
      entries: credentials.list([...usedBy.keys()]).map(item => ({
        ...item,
        usedBy: [...new Set(usedBy.get(item.name) ?? [])],
        appRefs: refsByName.get(item.name) ?? [],
      })),
    };
  }
  private authorized(request: IncomingMessage) {
    const expected = Buffer.from(this.token);
    const header = request.headers.authorization?.startsWith('Bearer ') ? request.headers.authorization.slice(7) : undefined;
    const fromCookie = request.headers.cookie?.split(';').map(part => part.trim().split('=')).find(([name]) => name === cookie)?.[1];
    return [header, fromCookie ? decoded(fromCookie) : undefined].some(value => {
      if (!value) return false;
      const given = Buffer.from(value);
      return given.length === expected.length && timingSafeEqual(given, expected);
    });
  }
  /** Only names that resolve here, so a page elsewhere cannot reach this one by rebinding its own name to this address. */
  private allowedHost(request: IncomingMessage, host: string) {
    if (host === '0.0.0.0' || host === '::') return true;
    const name = (request.headers.host ?? '').replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
    return ['localhost', '127.0.0.1', '::1', host].includes(name);
  }
  async handle(request: IncomingMessage, response: ServerResponse, host: string) {
    const url = new URL(request.url ?? '/', 'http://localhost');
    if (!this.allowedHost(request, host)) return send(response, 421, 'Unknown host.', 'text/plain; charset=utf-8');
    if (url.pathname === '/login') return this.login(request, response);
    if (request.method === 'GET' && loginAssets.has(url.pathname)) return this.asset(url.pathname, response);
    if (!this.authorized(request)) {
      if (url.pathname.startsWith('/api/')) return send(response, 401, JSON.stringify({ error: 'Sign in with the access token first.' }));
      return this.signInPage(response, false);
    }
    if (url.pathname.startsWith('/api/')) return this.api(request, response, url);
    if (request.method !== 'GET') return send(response, 405, 'Method not allowed.', 'text/plain; charset=utf-8');
    return this.asset(url.pathname, response);
  }
  private async login(request: IncomingMessage, response: ServerResponse) {
    if (request.method !== 'GET' && request.method !== 'POST') return send(response, 405, 'Method not allowed.', 'text/plain; charset=utf-8');
    if (request.method === 'GET') return this.signInPage(response, false);
    const origin = request.headers.origin;
    if (origin && origin !== `http://${request.headers.host}` && origin !== `https://${request.headers.host}`) return send(response, 403, 'Cross-site requests are refused.', 'text/plain; charset=utf-8');
    if (request.headers['content-type']?.split(';')[0]?.trim() !== 'application/x-www-form-urlencoded') return send(response, 415, 'Submit the login form.', 'text/plain; charset=utf-8');
    const chunks: Buffer[] = []; let length = 0;
    for await (const chunk of request) {
      length += chunk.length;
      if (length > 8192) { send(response, 413, 'The token is too long.', 'text/plain; charset=utf-8'); return; }
      chunks.push(chunk);
    }
    const value = new URLSearchParams(Buffer.concat(chunks).toString('utf8')).get('token') ?? '';
    const given = Buffer.from(value);
    const expected = Buffer.from(this.token);
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return this.signInPage(response, true);
    send(response, 303, '', 'text/plain', { Location: '/', 'Set-Cookie': `${cookie}=${encodeURIComponent(this.token)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000` });
  }
  private signInPage(response: ServerResponse, failed: boolean) {
    let tokenEnv = 'WEBUI_TOKEN';
    try { tokenEnv = webuiSettings(this.files.raw()).tokenEnv; } catch { /* The page must open even with broken configuration. */ }
    return send(response, 401, loginPage(failed, tokenEnv), types['.html'], {
      // Browsers send Origin: null for a form POST under no-referrer. Keep same-origin login verifiable.
      'Referrer-Policy': 'same-origin',
      'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    });
  }
  private async api(request: IncomingMessage, response: ServerResponse, url: URL) {
    try {
      const method = request.method ?? 'GET';
      if (method !== 'GET') {
        // A cross-site form cannot send JSON, and a cross-site script cannot pass the origin check.
        if (!request.headers['content-type']?.includes('application/json')) throw new HttpError(415, 'Requests must send JSON.');
        const origin = request.headers.origin;
        if (origin && new URL(origin).host !== request.headers.host) throw new HttpError(403, 'Cross-site requests are refused.');
      }
      if (url.pathname === '/api/live' && method === 'GET') return this.live(request, response);
      if (url.pathname === '/api/replay-drafts/export' && method === 'GET') {
        const exported = toReplayCases(this.replayDrafts.list());
        const headers: Record<string, string> = url.searchParams.get('download') === 'true'
          ? { 'Content-Disposition': 'attachment; filename="replay-cases.json"' }
          : {};
        return send(response, 200, JSON.stringify(exported, null, 2) + '\n', 'application/json; charset=utf-8', headers);
      }
      const drawingImage = /^\/api\/gallery\/([^/]+)\/image$/.exec(url.pathname);
      if (drawingImage && method === 'GET') {
        const id = decodeURIComponent(drawingImage[1]!);
        if (!drawingIdPattern.test(id)) throw new HttpError(404, 'Drawing not found.');
        const picture = this.reader.drawingImage(this.drawingDirectory(), id, url.searchParams.get('thumbnail') === 'true');
        if (!picture) throw new HttpError(404, 'The image is missing or deleted.');
        const extension = picture.mimeType === 'image/jpeg' ? 'jpg' : picture.mimeType === 'image/webp' ? 'webp' : 'png';
        return send(response, 200, picture.data, picture.mimeType, url.searchParams.get('download') === 'true' ? { 'Content-Disposition': `attachment; filename="${id.slice(8)}.${extension}"` } : {});
      }
      for (const route of this.routes) {
        const match = route.method === method && route.pattern.exec(url.pathname);
        if (!match) continue;
        const body = method === 'GET' ? {} : await readBody(request);
        const result = await route.handler({ url, body, params: match.slice(1) });
        return send(response, 200, JSON.stringify(result ?? null));
      }
      throw new HttpError(404, 'Unknown API.');
    } catch (error) {
      const status = error instanceof HttpError ? error.status : error instanceof ConflictError || error instanceof CredentialConflictError ? 409 : 400;
      send(response, status, JSON.stringify({ error: errorText(error) }));
    }
  }
  /** Server-sent events from the shared live subscription; a viewer too slow to keep up is let go. */
  private live(request: IncomingMessage, response: ServerResponse) {
    response.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    const unsubscribe = this.mirror.subscribe(packet => {
      if (response.writableLength > 2_000_000) { response.destroy(); return; }
      response.write(`data: ${JSON.stringify(packet)}\n\n`);
    });
    const heartbeat = setInterval(() => response.write(': keep-alive\n\n'), 25_000);
    request.on('close', () => { clearInterval(heartbeat); unsubscribe(); });
  }
  private asset(pathname: string, response: ServerResponse) {
    if (pathname === '/' || pathname === '/index.html') {
      const page = this.page ??= this.indexPage();
      return send(response, 200, page.html, types['.html'], { 'Content-Security-Policy': page.csp });
    }
    let root: string; let relative: string;
    if (pathname.startsWith('/app/')) { root = publicDir; relative = pathname.slice(5); }
    else if (pathname.startsWith('/vendor/')) {
      const [name, ...rest] = pathname.slice(8).split('/');
      if (!name || !vendored.has(name)) return send(response, 404, 'Not found.', 'text/plain; charset=utf-8');
      root = resolve(modulesDir, name); relative = rest.join('/');
    } else return send(response, 404, 'Not found.', 'text/plain; charset=utf-8');
    const file = decoded(relative);
    if (file === undefined) return send(response, 404, 'Not found.', 'text/plain; charset=utf-8');
    const path = resolve(root, file);
    const type = types[extname(path)];
    if (!path.startsWith(root + sep) || !type || !existsSync(path) || !statSync(path).isFile()) return send(response, 404, 'Not found.', 'text/plain; charset=utf-8');
    send(response, 200, readFileSync(path), type, { 'Cache-Control': 'no-cache' });
  }
  /** The page allows its own scripts and the import map inlined in it, by the map's hash. */
  private indexPage() {
    const html = readFileSync(resolve(publicDir, 'index.html'), 'utf8');
    const map = /<script type="importmap">([\s\S]*?)<\/script>/.exec(html)?.[1] ?? '';
    const digest = createHash('sha256').update(map).digest('base64');
    return { html, csp: `default-src 'self'; script-src 'self' 'sha256-${digest}'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https: http:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'` };
  }
  listen(host: string, port: number): Promise<Server> {
    const server = createServer((request, response) => { void this.handle(request, response, host).catch(error => { if (!response.headersSent) send(response, 500, JSON.stringify({ error: errorText(error) })); else response.destroy(); }); });
    return new Promise((done, fail) => { server.once('error', fail); server.listen(port, host, () => done(server)); });
  }
  close() { this.mirror.close(); this.jobs.close(); }
}

export async function runWebUi(configPath: string) {
  const files = new OperatorFiles(configPath);
  let raw: Record<string, any> = {};
  try { raw = files.raw(); } catch (error) { console.error(ui(`The configuration is not readable (${errorText(error)}); using default page settings.`, `配置无法读取（${errorText(error)}），网页使用默认设置。`)); }
  const settings = webuiSettings(raw);
  const configured = files.credentials().get(settings.tokenEnv);
  const token = configured || randomBytes(24).toString('base64url');
  const app = new WebUi(configPath, token, WebUi.paths(configPath));
  const server = await app.listen(settings.host, settings.port);
  const address = settings.host.includes(':') ? `[${settings.host}]` : settings.host;
  console.log(ui(`Management page: http://${address}:${settings.port}/`, `管理网页：http://${address}:${settings.port}/`));
  console.log(configured
    ? ui(`Sign in with the value of ${settings.tokenEnv}.`, `使用 ${settings.tokenEnv} 的值登录。`)
    : ui(`${settings.tokenEnv} is not set; this start's access token: ${token}`, `未设置 ${settings.tokenEnv}；本次启动的访问令牌：${token}`));
  const shutdown = () => { app.close(); server.closeAllConnections(); server.close(); };
  process.once('SIGINT', shutdown); process.once('SIGTERM', shutdown);
}
