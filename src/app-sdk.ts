/**
 * Public App SDK v3 (`apiVersion: 3`).
 * Built-in apps (`src/apps/*`) and external apps (`apps/<appId>/`) implement this exact same contract.
 */
import type { Action, EnvironmentEvent } from './domain.js';
import type {
  ActionDisplayProjection,
  DisplayImageUrlResolver,
  DisplayMessage,
  DisplayMessagePart,
  EventDisplayProjection,
} from './display-message.js';
import type { ConversationType, EventSource } from './identity.js';
import type { ChatRecordFormatter } from './record-format.js';

export {
  ActionNotDispatchedError,
  NativeApiError,
  definitelyFailed,
  isActionNotDispatched,
  isNativeApiError,
  nativeErrorResult,
} from './platform.js';
export type { ChatRecordFormatter } from './record-format.js';
export type { ConversationType, EventSource } from './identity.js';

export type JsonSchema = { type?: string | readonly string[]; [key: string]: unknown };
export type AppCategory = 'chat' | 'social' | 'creative' | 'utility';
export type AppReloadMode = 'hot' | 'restart';

/** Declares an external platform identity bound to an App Instance. */
export interface AppAccountTrait {
  /** Canonical platform identifier (e.g. 'qq', 'telegram', 'discord', 'bilibili'). */
  platform: string;
  /** Optional regular expression pattern enforced against string accountId values (e.g. Discord Snowflakes). */
  accountIdPattern?: string;
  /** Whether accountId is required when the instance is enabled (defaults to true when account trait is declared). */
  required?: boolean;
  /** Default credential environment variable name for this platform account. */
  defaultTokenEnv?: string;
}

/** Declarative runtime traits governing instantiation, reloadability, startup criticality, and identity. */
export interface AppTraits {
  /**
   * When true, multiple named instances may be configured and every tool is strictly namespaced as `<instanceId>__<op>`.
   * When false (default), the instance key must equal the App ID and tool names remain unprefixed.
   */
  multiInstance?: boolean;
  /** `'hot'` (default) allows reloading between thoughts; `'restart'` requires a daemon restart. */
  reload?: AppReloadMode;
  /**
   * Whether startup failure aborts the daemon.
   * Defaults to true when `account` is present and `reload === 'restart'`, otherwise false.
   * Operators may explicitly override this per instance in config.json.
   */
  essential?: boolean;
  /** External account trait; when an instance sets accountId, `${platform}:${accountId}` must be globally unique. */
  account?: AppAccountTrait;
}

/** Bound platform account identity for an App Instance. */
export interface AppAccount {
  readonly platform: string;
  readonly accountId: string;
}

/** Operation-level allow/deny permissions configured by the operator. */
export interface AppPermissions {
  readonly allow: '*' | readonly string[];
  readonly deny: readonly string[];
}

/** Static `app.json` contract readable offline without executing app code (ADR-0020). */
export interface AppManifest {
  id: string;
  apiVersion: 3;
  name?: string;
  version?: string;
  description?: string;
  category?: AppCategory;
  /** Upstream platform/protocol version label (e.g. 'discord-rest-v10'). */
  apiVersionLabel?: string;
  /** Bump for semantic changes not visible in tool declarations or activity instructions. */
  contextVersion?: string;
  /** Optional relative path to static catalog JSON file (e.g. 'catalog.json'). */
  catalogFile?: string;
  defaultEnabled?: boolean;
  traits?: AppTraits;
  defaults?: Record<string, unknown>;
  configSchema?: JsonSchema;
}

/** Static catalog provenance metadata. */
export interface AppCatalogSource {
  name: string;
  version: string;
  license?: string;
  url?: string;
  [key: string]: unknown;
}

/** Static operation entry in `catalog.json` or runtime `AppNativeCatalog`. */
export interface AppCatalogAction {
  name: string;
  category?: string;
  summary?: string;
  readOnly: boolean;
  stream?: boolean;
  inputSchema: JsonSchema;
  invariants?: string[];
  returns?: string;
  returnsSchema?: Record<string, unknown>;
  examples?: { summary: string; params: Record<string, unknown>; notes?: string }[];
}

/** Static `catalog.json` contract readable offline by WebUI and validate (ADR-0020). */
export interface AppCatalogFile {
  source?: AppCatalogSource;
  frequent?: string[];
  actions: AppCatalogAction[];
}

/** Runtime native operation catalog registered via `ctx.catalog(...)`. */
export interface AppNativeCatalog {
  /** Exact API/catalog version, not the agent version. */
  version: string;
  source?: AppCatalogSource;
  actions: AppCatalogAction[];
  /** Operations in everyday use; others are deferred where the model API supports on-demand loading (ADR-0023). */
  frequent?: string[];
  /** Operations skipped when a newer addressed message arrives in the same chat before they run (ADR-0002). */
  staleActions?: string[];
  /** Operations that end the thought once a batch made only of ending actions succeeds (ADR-0028). */
  endsThoughtActions?: string[];
  /** Brief platform-specific parameter or protocol notes injected into system instructions while enabled. */
  promptNotes?: string[];
  execute(operation: string, args: Record<string, unknown>, signal: AbortSignal): Promise<unknown>;
  conversation?(operation: string, args: Record<string, unknown>): { type: ConversationType; id: string } | undefined;
}

export interface AppEvent {
  id: string;
  kind: string;
  at: number;
  text: string;
  payload: Record<string, unknown>;
  source?: EventSource;
}

/**
 * Event published by an App instance:
 * - Supply `origin: 'self' | 'external'` for app-scoped observations (non-chat or background updates).
 * - Omit `origin` on an account-bound instance to publish a canonical platform event (`message`, `notice:*`, `request:*`, etc.).
 */
export interface AppPublishEvent {
  key: string;
  kind: string;
  at?: number;
  text: string;
  origin?: 'self' | 'external';
  data?: unknown;
  payload?: Record<string, unknown>;
  conversation?: { type: ConversationType; id: string };
  conversationName?: string;
  actor?: string;
  actorName?: string;
  messageId?: string;
  own?: boolean;
  addressed?: boolean;
  attention?: 'normal' | 'ambient' | 'transport';
  ephemeral?: boolean;
}

export interface AppEventImage {
  label: string;
  viewLabel?: string;
  autoView?: boolean;
  priority?: 'primary' | 'message';
  unavailable?: string;
  deferred?: string;
  missingReason?: string;
  load(signal: AbortSignal): { data: Uint8Array; mimeType: string } | undefined | Promise<{ data: Uint8Array; mimeType: string } | undefined>;
  onShown?(): void;
}

/** Where audio or video can be read over HTTP(S) at this moment (ADR-0029). */
export interface MediaLocation {
  url: string;
  mimeType: string;
  /** Sent when reading it, such as a User-Agent or Referer its host asks for. Never credentials. */
  headers?: Record<string, string>;
  seconds?: number;
  bytes?: number;
}

/** A voice message, audio, video, or PDF document in an event (ADR-0029). */
export interface EventMedia {
  kind: 'voice' | 'audio' | 'video' | 'document';
  seconds?: number;
  bytes?: number;
  load?(maxBytes: number, signal: AbortSignal): Promise<{ data: Uint8Array; mimeType: string; seconds?: number }>;
  locate?(signal: AbortSignal): Promise<MediaLocation>;
}

/** Resolved local media asset passed to platform apps for native encoding (e.g. multipart upload or base64 URI). */
export interface AppMediaAsset {
  readonly data: Uint8Array;
  readonly mimeType: string;
  readonly path?: string;
  readonly filename?: string;
}

/** Alias retained for parity with adapter terminology. */
export type AdapterMediaAsset = AppMediaAsset;

export interface ResolvedMedia extends AppMediaAsset {
  readonly data: Buffer;
}

export type AppDisplayMessagePart = DisplayMessagePart;
export type AppDisplayMessage = DisplayMessage;
export type AppEventDisplayProjection = EventDisplayProjection;
export type AppActionDisplayProjection = ActionDisplayProjection;

/**
 * Inert display projection for live monitoring (WebUI/TUI).
 * Apps may supply either high-level `{ event, action }` hooks (scoped to this instance)
 * or low-level `{ projectEvent, projectAction }` hooks; the host sanitizes every returned URL.
 */
export interface AppDisplayProjector {
  readonly platform?: string;
  event?(event: AppEvent, imageUrl: DisplayImageUrlResolver): AppEventDisplayProjection | undefined;
  action?(operation: string, args: Record<string, unknown>, result: unknown, imageUrl: DisplayImageUrlResolver): AppActionDisplayProjection | undefined;
  projectEvent?(event: EnvironmentEvent, imageUrl: DisplayImageUrlResolver): EventDisplayProjection | undefined;
  projectAction?(action: Action, imageUrl: DisplayImageUrlResolver): ActionDisplayProjection | undefined;
}

export interface AppActionResult {
  outcome: { id: string; status: 'pending' | 'success' | 'failed' | 'unknown'; result: unknown };
  reused: boolean;
}

/** Compatibility alias for action results. */
export type PluginActionResult = AppActionResult;

export interface AttachImagesResult {
  attached: string[];
  failed: { url: string; error: string }[];
  omitted: string[];
}

export interface UserChatTarget {
  instance: string;
  type: ConversationType;
  id: string;
}

/** Public descriptor of an enabled App Instance exposed via `call.apps.list(...)`. */
export interface AppInstanceInfo {
  readonly instanceId: string;
  readonly appId: string;
  readonly platform?: string;
  readonly accountId?: string;
}

/** Read-only inspector over currently active App Instances and their operation permissions. */
export interface AppInspector {
  list(filter?: { platform?: string; appId?: string }): readonly AppInstanceInfo[];
  allowed(instanceId: string, operation: string): boolean;
}

/** Execution context passed to an `AppTool.execute` callback. */
export interface AppCall {
  readonly signal: AbortSignal;
  readonly reviewing: boolean;
  record(kind: string, result: unknown, options?: { sourceIds?: readonly string[]; origin?: 'self' | 'external' }): { sourceId: string; result: unknown };
  /** Attach actual images to this tool response. URLs must occur in a source recorded by this invocation. */
  attachImages(sourceId: string, urls: string[]): Promise<AttachImagesResult>;
  /** Attach a local binary image block (`{ type: 'image', data, mimeType }`) to this tool response without placing base64 in JSON text. */
  attachImageData(label: string, image: { data: Uint8Array; mimeType: string }): void;
  /**
   * External writes are recorded before dispatch; errors after dispatch preserve an unknown outcome (ADR-0008)
   * unless recognized as `ActionNotDispatchedError` or a definite `NativeApiError` failure.
   */
  action(kind: string, args: Record<string, unknown>, dispatch: (signal: AbortSignal) => Promise<unknown>): Promise<AppActionResult>;
  apps: AppInspector & {
    query(instanceId: string, operation: string, args: Record<string, unknown>): Promise<unknown>;
    action(instanceId: string, operation: string, args: Record<string, unknown>): Promise<AppActionResult>;
    /**
     * Record one action keyed by stable args, prepare via queries, then dispatch at most one target app operation.
     * Failures before dispatch are definite (`failed`); errors after dispatch follow ADR-0008.
     */
    perform(
      kind: string,
      args: Record<string, unknown>,
      run: (dispatch: (instanceId: string, operation: string, params: Record<string, unknown>) => Promise<unknown>, signal: AbortSignal) => Promise<unknown>,
      options?: { target?: UserChatTarget },
    ): Promise<AppActionResult>;
  };
}

/** A tool declared by an App via `ctx.tool(...)`. */
export interface AppTool {
  /** Bare operation name. Automatically namespaced as `<instanceId>__<name>` when `traits.multiInstance` is true. */
  name: string;
  description: string;
  parameters: JsonSchema;
  readOnly?: boolean;
  /** Seldom-used tool loaded on demand via `find_tools` where supported (ADR-0023). */
  defer?: boolean;
  /** Detailed documentation returned by `find_tools`. */
  documentation?(): unknown;
  /** Local kind passed to `call.record`; lets activity suggestions show the last real experience. */
  experienceKind?: string;
  /** Only explicitly read-only tools may be offered during memory review. */
  review?: boolean;
  /** Dynamically gate tool availability against currently enabled app instances and permissions. */
  available?(apps: AppInspector): boolean;
  /** Identify the chat targeted by a call so steering, stale checks, and action records bind to that conversation. */
  chatTarget?(args: any, apps: AppInspector): UserChatTarget | undefined;
  /** Skip execution if a newer addressed message arrived in `chatTarget` before this call started. */
  stale?: boolean;
  /** End the thought once a batch made only of ending actions succeeds. */
  endsThought?: boolean;
  /** Relative ordering hint when building the tool list. */
  insertBefore?: string;
  execute(args: any, call: AppCall): unknown | Promise<unknown>;
}

/** Activity suggestion contributed by an App. */
export interface AppActivity {
  activity: string;
  /** Bare or qualified tool names; host qualifies bare names declared by this instance when `multiInstance` is true. */
  tools: string[];
  /** Stable activity guidance, injected into system instructions while available. No persona or changing state. */
  instructions?: string;
  insertBefore?: string;
  /** Optional readout of the latest successful arguments for a state-setting tool (shown in life wakes). */
  currentValue?: { tool: string; read: (args: Record<string, unknown>) => unknown };
}

/** Unified runtime context supplied to `AppDefinition.setup(ctx)`. */
export interface AppContext {
  readonly appId: string;
  readonly instanceId: string;
  readonly account?: AppAccount;
  readonly tokenEnv?: string;
  readonly settings: Readonly<Record<string, any>>;
  readonly permissions: Readonly<AppPermissions>;
  readonly directory: string;
  /** Instance-isolated data directory: `<appsDataDirectory>/<instanceId>`. */
  readonly dataDirectory: string;
  readonly signal: AbortSignal;

  credential(name: string): string | undefined;
  log(level: 'info' | 'warn' | 'error', message: string): void;
  storage: {
    get<T = unknown>(key: string, fallback?: T): T | undefined;
    set(key: string, value: unknown): void;
  };

  // 1. Capabilities (freely composable; host enforces namespacing and permissions from traits)
  tool(tool: AppTool): void;
  catalog(catalog: AppNativeCatalog): void;
  activity(activity: AppActivity): void;
  promptNote(note: string): void;

  // 2. Perception, media, and display hooks
  publish(event: AppPublishEvent): void;
  observe(provider: (events: readonly AppEvent[]) => string[]): void;
  images(provider: (event: AppEvent) => AppEventImage[]): void;
  media(provider: (event: AppEvent) => EventMedia[]): void;
  display(projector: AppDisplayProjector): void;
  recordFormatter(formatter: ChatRecordFormatter): void;
  encodeMedia(encoder: (asset: AppMediaAsset) => unknown): void;
  resolveMedia(resolver: (ref: string) => string | ResolvedMedia | undefined): void;
  /** Optional hook mapping a folded image label back to the tool instruction used to view it again. */
  imageViewer?(resolver: (label: string) => string | undefined): void;
  /** Optional hook mapping an app-owned media reference (e.g. `drawing:<uuid>`) to a browser-safe preview URL. */
  mediaPreviewUrl?(resolver: (ref: string) => string | undefined): void;
  /** Optional hook supplying platform system emoji/face names for chat records and recall embeddings. */
  emojiNames?(provider: {
    known(): Record<string, string>;
    load?(events?: readonly AppEvent[], signal?: AbortSignal): Record<string, string> | Promise<Record<string, string>>;
  }): void;
  /** Optional hook formatting a custom caption for an action in chat records. */
  actionCaption?(formatter: (action: Action) => string | undefined): void;
  /** Optional operator-only management command handler (dispatched by daemon control; never exposed as a model tool). */
  manage?(handler: (command: string, args: Record<string, any>) => unknown): void;

  // 3. Lifecycle and background work
  onStart(work: () => void | Promise<void>): void;
  every(ms: number, work: (signal: AbortSignal) => void | Promise<void>): void;
  background(work: (signal: AbortSignal) => void | Promise<void>): void;
  onDispose(cleanup: () => void | Promise<void>): void;
}

/** Unified App package definition exported by both built-in and external apps. */
export interface AppDefinition extends AppManifest {
  setup(ctx: AppContext): void | Promise<void>;
}

/** Identity helper for type-checked App definitions. */
export const defineApp = <T extends AppDefinition>(definition: T): T => definition;
