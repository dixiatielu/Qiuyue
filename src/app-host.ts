/**
 * Unified App runtime host (`AppHost`) and per-instance execution scope (`createAppInstance`).
 *
 * Both built-in Apps and external Apps compile through the exact same `AppContext` scope
 * with zero privilege gap: tool registration & strict namespacing, native catalogs,
 * permissions, cross-instance `call.apps.*` dispatch, ADR-0008 structured error classification,
 * ADR-0023 deferred tools, ADR-0029 multimodal media hooks, scoped storage (`app:<instanceId>:*`),
 * instance-isolated data directories, and working-context fingerprinting.
 */
import { mkdirSync } from 'node:fs';
import { Check } from 'typebox/value';
import type { TSchema } from 'typebox';
import type { AgentTool } from '@earendil-works/pi-agent-core';
import { toToolDeclaration } from '@earendil-works/pi-ai';
import { waitFor } from './async.js';
import type { CredentialReader } from './credentials.js';
import type { DisplayProjector } from './display-message.js';
import { errorText, type Action, type EnvironmentEvent, type MemoryKind } from './domain.js';
import { conversationRef, personRef } from './identity.js';
import {
  ActionNotDispatchedError,
  definitelyFailed,
  nativeErrorResult,
  type NativeActionDefinition,
} from './platform.js';
import type { ActivityPrompt } from './prompts.js';
import type { ChatRecordFormatter } from './record-format.js';
import { sanitizeToolSchema } from './schema.js';
import { digest, type Store } from './store.js';
import {
  hostMedia,
  isEventMedia,
  jsonResult,
  type AdapterInfo,
  type PluginTool,
  type ThoughtContext,
  type ToolExtensions,
  type ToolImage,
  type ToolMedia,
  type ToolRuntime,
} from './tool-runtime.js';
import { fetchImage } from './web.js';
import type {
  AppAccount,
  AppActionResult,
  AppActivity,
  AppCall,
  AppContext,
  AppDefinition,
  AppDisplayProjector,
  AppEvent,
  AppEventImage,
  AppInspector,
  AppInstanceInfo,
  AppMediaAsset,
  AppNativeCatalog,
  AppPermissions,
  AppPublishEvent,
  AppTool,
  EventMedia,
  ResolvedMedia,
  UserChatTarget,
} from './app-sdk.js';
import {
  formatAppToolName,
  normalizeToolPermissions,
  permitsOperation,
  resolveAppTraits,
  validateToolPermissions,
  type ResolvedAppTraits,
} from './app-manifest.js';
import { bindNativeCatalog, type BoundNativeCatalog } from './app-native.js';

export type { ActivityPrompt } from './prompts.js';
export type { AdapterInfo, PluginTool } from './tool-runtime.js';

export interface OnlineActivity extends AppActivity {
  memoryKind?: MemoryKind;
  currentValue?: { tool: string; read(args: Record<string, unknown>): unknown };
}

export type MediaEncoder = (media: ResolvedMedia) => unknown;
export const encodeBase64Uri: MediaEncoder = media => `base64://${media.data.toString('base64')}`;

const LOCAL_KIND_PATTERN = /^[a-z][a-z0-9_-]{0,63}$/;
const TOOL_NAME_PATTERN = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/;

interface RegisteredTool {
  readonly bareName: string;
  readonly toolName: string;
  readonly tool: AppTool;
  readonly schema: TSchema;
}

export interface AppRuntimeInstance {
  readonly instanceId: string;
  readonly appId: string;
  readonly manifest: Omit<AppDefinition, 'setup'>;
  readonly traits: ResolvedAppTraits;
  readonly essential: boolean;
  readonly account?: AppAccount;
  readonly contextVersion: string;
  readonly dataDirectory: string;
  readonly signal: AbortSignal;
  enabled(): boolean;
  attachHost(host: AppHost | undefined): void;
  listToolNames(): string[];
  toolDeclarations(): { name: string; description: string; parameters: TSchema; defer?: boolean }[];
  operationToolName(operation: string): string | undefined;
  operationAllowed(operation: string): boolean;
  operationReadOnly(operation: string): boolean | undefined;
  nativeDefinition(toolName: string): NativeActionDefinition | undefined;
  nativeAllowed(toolName: string): boolean;
  nativeExecute(toolName: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<unknown>;
  hasOperation(operation: string): boolean;
  executeCustomOperation(operation: string, args: Record<string, unknown>, runtime: ToolRuntime, signal: AbortSignal, readOnlyOnly: boolean): Promise<unknown>;
  buildTools(runtime: ToolRuntime): PluginTool[];
  reviewTools(): readonly string[];
  chatActions(): readonly string[];
  staleActions(): readonly string[];
  chatTarget(toolName: string, args: unknown): string | undefined;
  endsThought(toolName: string, details: unknown): boolean;
  experienceKind(toolName: string): string | undefined;
  activities(): readonly OnlineActivity[];
  promptNotes(): readonly string[];
  observation(events: EnvironmentEvent[], thought: ThoughtContext): string[];
  images(event: EnvironmentEvent): ToolImage[];
  media(event: EnvironmentEvent): ToolMedia[];
  displayProjectors(): readonly DisplayProjector[];
  recordFormatters(): readonly ChatRecordFormatter[];
  encodeMedia(toolName: string, media: ResolvedMedia): unknown | undefined;
  resolveMedia(ref: string): string | ResolvedMedia | undefined;
  imageViewer(label: string): string | undefined;
  mediaPreviewUrl(ref: string): string | undefined;
  emojiNames(events?: EnvironmentEvent[], signal?: AbortSignal): Record<string, string> | Promise<Record<string, string>>;
  knownEmojiNames(): Record<string, string>;
  actionCaption(action: Action): string | undefined;
  manage?(command: string, args: Record<string, any>): unknown;
  trackedConversations(store: Store): string[];
  decorateTool?(tool: AgentTool, runtime: ToolRuntime): AgentTool;
  start(): Promise<void>;
  quiesce(): () => void;
  idle(): Promise<void>;
  stop(): Promise<void>;
}

export interface CreateAppInstanceOptions {
  readonly definition: AppDefinition;
  readonly instanceId: string;
  readonly traits?: ResolvedAppTraits;
  readonly essential?: boolean;
  readonly enabled?: boolean | (() => boolean);
  readonly account?: AppAccount;
  readonly tokenEnv?: string;
  readonly settings: Record<string, unknown>;
  readonly permissions?: AppPermissions;
  readonly directory: string;
  readonly dataDirectory: string;
  readonly store: Store;
  readonly credential: CredentialReader;
  readonly setupSignal?: AbortSignal;
  readonly host?: AppHost;
  readonly onCleanup?: () => void;
}

const receipt = ({ id, status, result }: Action) => ({ id, status, result });

function adaptDisplayProjector(
  projector: AppDisplayProjector,
  instanceId: string,
  account: AppAccount | undefined,
  bareOpForTool: (toolName: string) => string | undefined,
): DisplayProjector {
  const ownsEvent = (event: EnvironmentEvent): boolean => {
    if (account && event.source?.platform === account.platform && event.source.accountId === account.accountId) return true;
    return event.kind.startsWith(`app:${instanceId}:`);
  };
  return {
    platform: projector.platform ?? account?.platform,
    ...(projector.projectEvent || projector.event
      ? {
          projectEvent: (event, imageUrl) => {
            if (projector.projectEvent) {
              const projected = projector.projectEvent(event, imageUrl);
              if (projected) return projected;
            }
            if (projector.event && ownsEvent(event)) {
              return projector.event(event as AppEvent, imageUrl);
            }
            return undefined;
          },
        }
      : {}),
    ...(projector.projectAction || projector.action
      ? {
          projectAction: (action, imageUrl) => {
            if (projector.projectAction) {
              const projected = projector.projectAction(action, imageUrl);
              if (projected) return projected;
            }
            if (projector.action) {
              const bare = bareOpForTool(action.kind);
              if (bare !== undefined) {
                return projector.action(bare, action.args, action.result, imageUrl);
              }
            }
            return undefined;
          },
        }
      : {}),
  };
}

/** Create a disabled placeholder instance that executes zero app code. */
export function createDisabledAppInstance(options: {
  instanceId: string;
  manifest: Omit<AppDefinition, 'setup'>;
  traits?: ResolvedAppTraits;
  essential?: boolean;
  account?: AppAccount;
  dataDirectory: string;
}): AppRuntimeInstance {
  const traits = options.traits ?? resolveAppTraits(options.manifest);
  const controller = new AbortController();
  controller.abort();
  return {
    instanceId: options.instanceId,
    appId: options.manifest.id,
    manifest: structuredClone(options.manifest),
    traits,
    essential: options.essential ?? traits.essential,
    ...(options.account ? { account: { ...options.account } } : {}),
    contextVersion: options.manifest.contextVersion ?? '1',
    dataDirectory: options.dataDirectory,
    signal: controller.signal,
    enabled: () => false,
    attachHost: () => {},
    listToolNames: () => [],
    toolDeclarations: () => [],
    operationToolName: () => undefined,
    operationAllowed: () => false,
    operationReadOnly: () => undefined,
    nativeDefinition: () => undefined,
    nativeAllowed: () => false,
    nativeExecute: async () => { throw new ActionNotDispatchedError(`App instance "${options.instanceId}" is disabled.`); },
    hasOperation: () => false,
    executeCustomOperation: async () => { throw new ActionNotDispatchedError(`App instance "${options.instanceId}" is disabled.`); },
    buildTools: () => [],
    reviewTools: () => [],
    chatActions: () => [],
    staleActions: () => [],
    chatTarget: () => undefined,
    endsThought: () => false,
    experienceKind: () => undefined,
    activities: () => [],
    promptNotes: () => [],
    observation: () => [],
    images: () => [],
    media: () => [],
    displayProjectors: () => [],
    recordFormatters: () => [],
    encodeMedia: () => undefined,
    resolveMedia: () => undefined,
    imageViewer: () => undefined,
    mediaPreviewUrl: () => undefined,
    emojiNames: () => ({}),
    knownEmojiNames: () => ({}),
    actionCaption: () => undefined,
    trackedConversations: () => [],
    start: async () => {},
    quiesce: () => () => {},
    idle: async () => {},
    stop: async () => {},
  };
}

export interface CreateAppInstanceSyncOptions extends CreateAppInstanceOptions {
  /** Activate synchronously after setup (for in-memory test fixtures); false/omitted keeps staged offline state. */
  readonly activate?: boolean;
  /** When activating synchronously, skip `onStart` hooks (useful for offline/mock fixtures without network). */
  readonly skipStartHooks?: boolean;
}

function buildAppInstanceCore(options: CreateAppInstanceOptions) {
  const {
    definition,
    instanceId,
    store,
    credential,
    directory,
    dataDirectory,
    onCleanup,
  } = options;

  const traits = options.traits ?? resolveAppTraits(definition);
  const essential = options.essential ?? traits.essential;
  const isEnabled = typeof options.enabled === 'function' ? options.enabled : () => options.enabled ?? true;
  const tokenEnv = options.tokenEnv ?? traits.account?.defaultTokenEnv;
  const permissions = normalizeToolPermissions(options.permissions);
  const frozenPermissions: Readonly<AppPermissions> = Object.freeze({
    allow: permissions.allow === '*' ? '*' : Object.freeze([...permissions.allow]),
    deny: Object.freeze([...permissions.deny]),
  });
  const account: AppAccount | undefined = options.account ? Object.freeze({ ...options.account }) : undefined;

  const controller = new AbortController();
  let state: 'staged' | 'active' | 'stopping' | 'stopped' = 'staged';
  let suspended = false;
  let stopping: Promise<void> | undefined;
  let hostRef: AppHost | undefined = options.host;

  const work = new Set<Promise<void>>();
  const timers: { ms: number; run: (signal: AbortSignal) => void | Promise<void>; timer?: ReturnType<typeof setInterval>; busy: boolean }[] = [];
  const startHooks: (() => void | Promise<void>)[] = [];
  const disposeHooks: (() => void | Promise<void>)[] = [];
  let startHooksRan = false;

  const registeredTools: RegisteredTool[] = [];
  const registeredToolsByBare = new Map<string, RegisteredTool>();
  const registeredToolsByName = new Map<string, RegisteredTool>();
  const boundCatalogs: BoundNativeCatalog[] = [];
  const rawActivities: AppActivity[] = [];
  const notes: string[] = [];
  const observations: ((events: readonly AppEvent[]) => string[])[] = [];
  const imageProviders: ((event: AppEvent) => AppEventImage[])[] = [];
  const mediaProviders: ((event: AppEvent) => EventMedia[])[] = [];
  const displayRaw: AppDisplayProjector[] = [];
  const formatters: ChatRecordFormatter[] = [];
  const mediaEncoders: ((asset: AppMediaAsset) => unknown)[] = [];
  const mediaResolvers: ((ref: string) => string | ResolvedMedia | undefined)[] = [];
  const imageViewers: ((label: string) => string | undefined)[] = [];
  const mediaPreviewResolvers: ((ref: string) => string | undefined)[] = [];
  const emojiProviders: {
    known(): Record<string, string>;
    load?(events?: readonly AppEvent[], signal?: AbortSignal): Record<string, string> | Promise<Record<string, string>>;
  }[] = [];
  const actionCaptions: ((action: Action) => string | undefined)[] = [];
  let manageHandler: ((command: string, args: Record<string, any>) => unknown) | undefined;

  const assertActive = () => {
    if (state !== 'active') throw new Error(`App instance "${instanceId}" is not active.`);
  };
  const assertStaged = () => {
    if (state !== 'staged') throw new Error(`App instance "${instanceId}" may only register capabilities during setup().`);
  };
  const storageKey = (key: string) => {
    if (typeof key !== 'string' || !key || key.length > 200) {
      throw new Error('App storage keys must be non-empty strings of at most 200 characters.');
    }
    return `app:${instanceId}:${key}`;
  };
  const log = (level: 'info' | 'warn' | 'error', message: string) => {
    if (state !== 'stopped') {
      store.log('app_log', { app: definition.id, instance: instanceId, level, message: String(message).slice(0, 2000) });
    }
  };

  const trackBackground = (run: (signal: AbortSignal) => void | Promise<void>): Promise<void> => {
    assertActive();
    if (suspended) throw new Error(`App instance "${instanceId}" is quiesced for reload.`);
    const task = Promise.resolve()
      .then(() => {
        controller.signal.throwIfAborted();
        return run(controller.signal);
      })
      .catch(error => {
        if (!controller.signal.aborted) log('error', errorText(error));
      })
      .finally(() => {
        work.delete(task);
      });
    work.add(task);
    return task;
  };

  const scheduleTimers = () => {
    for (const timer of timers) {
      timer.timer = setInterval(() => {
        if (timer.busy || suspended || state !== 'active') return;
        timer.busy = true;
        void trackBackground(timer.run).finally(() => {
          timer.busy = false;
        });
      }, timer.ms);
      timer.timer.unref();
    }
  };

  const idle = async () => {
    while (work.size) await Promise.all([...work]);
  };

  const stop = (): Promise<void> =>
    (stopping ??= (async () => {
      state = 'stopping';
      controller.abort();
      for (const timer of timers) {
        if (timer.timer !== undefined) {
          clearInterval(timer.timer);
          timer.timer = undefined;
        }
      }
      const errors: unknown[] = [];
      try {
        try {
          await waitFor(idle(), AbortSignal.timeout(5000));
        } catch (error) {
          errors.push(error);
        }
        for (const cleanup of [...disposeHooks].reverse()) {
          try {
            await cleanup();
          } catch (error) {
            errors.push(error);
          }
        }
        try {
          onCleanup?.();
        } catch (error) {
          errors.push(error);
        }
      } finally {
        state = 'stopped';
      }
      if (errors.length) {
        throw new AggregateError(errors, `App instance "${instanceId}" disposal failed.`);
      }
    })());

  const context: AppContext = {
    appId: definition.id,
    instanceId,
    ...(account ? { account } : {}),
    ...(tokenEnv !== undefined ? { tokenEnv } : {}),
    settings: Object.freeze(structuredClone(options.settings)),
    permissions: frozenPermissions,
    directory,
    dataDirectory,
    signal: controller.signal,
    credential: name => credential(name),
    log,
    storage: {
      get: <T = unknown>(key: string, fallback?: T): T | undefined => {
        if (state === 'stopped') throw new Error(`App instance "${instanceId}" is stopped.`);
        return structuredClone(store.setting<T | undefined>(storageKey(key), fallback));
      },
      set: (key, value) => {
        assertActive();
        store.setSetting(storageKey(key), value);
      },
    },
    tool: tool => {
      assertStaged();
      if (
        !tool ||
        typeof tool.name !== 'string' ||
        !TOOL_NAME_PATTERN.test(tool.name) ||
        typeof tool.description !== 'string' ||
        !tool.description.trim() ||
        typeof tool.execute !== 'function' ||
        !tool.parameters ||
        tool.parameters.type !== 'object'
      ) {
        throw new Error(`Invalid tool declaration in app instance "${instanceId}": needs valid name, description, object parameters, and execute function.`);
      }
      if (tool.review && !tool.readOnly) {
        throw new Error(`Tool "${tool.name}" in "${instanceId}": only read-only tools may run during memory review.`);
      }
      if (tool.experienceKind !== undefined && (typeof tool.experienceKind !== 'string' || !LOCAL_KIND_PATTERN.test(tool.experienceKind))) {
        throw new Error(`Tool "${tool.name}" experienceKind must be a local event kind.`);
      }
      if (tool.available !== undefined && typeof tool.available !== 'function') {
        throw new Error(`Tool "${tool.name}" available must be a function.`);
      }
      if (tool.chatTarget !== undefined && typeof tool.chatTarget !== 'function') {
        throw new Error(`Tool "${tool.name}" chatTarget must be a function.`);
      }
      if (tool.stale && !tool.chatTarget) {
        throw new Error(`Stale tool "${tool.name}" must declare chatTarget.`);
      }
      if (tool.readOnly && (tool.chatTarget || tool.stale || tool.endsThought)) {
        throw new Error(`Read-only tool "${tool.name}" cannot declare chat action hooks.`);
      }
      const schema = sanitizeToolSchema(structuredClone(tool.parameters) as TSchema);
      // Exercise TypeBox schema compilation eagerly so malformed schemas fail before activation.
      Check(schema, {});
      const toolName = formatAppToolName(instanceId, tool.name, traits.multiInstance);
      if (registeredToolsByBare.has(tool.name) || registeredToolsByName.has(toolName)) {
        throw new Error(`Duplicate tool "${tool.name}" (${toolName}) in app instance "${instanceId}".`);
      }
      const entry: RegisteredTool = {
        bareName: tool.name,
        toolName,
        tool: { ...tool, parameters: structuredClone(tool.parameters) },
        schema,
      };
      registeredTools.push(entry);
      registeredToolsByBare.set(tool.name, entry);
      registeredToolsByName.set(toolName, entry);
    },
    catalog: catalog => {
      assertStaged();
      const bound = bindNativeCatalog({
        instanceId,
        appId: definition.id,
        multiInstance: traits.multiInstance,
        account,
        catalog,
        permissions,
        isActive: () => state === 'active',
        lifetimeSignal: controller.signal,
        validatePermissions: false,
      });
      boundCatalogs.push(bound);
      for (const note of bound.promptNotes) notes.push(note);
    },
    activity: activity => {
      assertStaged();
      if (
        !activity ||
        typeof activity.activity !== 'string' ||
        !activity.activity.trim() ||
        !Array.isArray(activity.tools) ||
        !activity.tools.length ||
        activity.tools.some(name => typeof name !== 'string' || !name.trim())
      ) {
        throw new Error(`Invalid activity in app instance "${instanceId}": requires description and non-empty tool list.`);
      }
      if (activity.instructions !== undefined && (typeof activity.instructions !== 'string' || !activity.instructions.trim())) {
        throw new Error(`Activity instructions in app instance "${instanceId}" must be a non-empty string.`);
      }
      rawActivities.push({
        activity: activity.activity,
        tools: [...activity.tools],
        ...(activity.instructions !== undefined ? { instructions: activity.instructions } : {}),
        ...(activity.insertBefore !== undefined ? { insertBefore: activity.insertBefore } : {}),
        ...(activity.currentValue ? { currentValue: { tool: activity.currentValue.tool, read: activity.currentValue.read } } : {}),
      });
    },
    promptNote: note => {
      assertStaged();
      if (typeof note !== 'string' || !note.trim()) {
        throw new Error(`promptNote in app instance "${instanceId}" must be a non-empty string.`);
      }
      notes.push(note.trim());
    },
    publish: (event: AppPublishEvent) => {
      assertActive();
      if (controller.signal.aborted) throw new Error(`App instance "${instanceId}" is stopped.`);
      if (!event || typeof event.key !== 'string' || !event.key || typeof event.kind !== 'string' || !event.kind || typeof event.text !== 'string') {
        throw new Error('Published events require non-empty key, kind, and text.');
      }
      if (event.origin !== undefined) {
        if (event.origin !== 'self' && event.origin !== 'external') {
          throw new Error('Published observation origin must be "self" or "external".');
        }
        store.receive({
          key: storageKey(`event:${event.key}`),
          kind: `app:${instanceId}:${event.kind}`,
          at: event.at ?? Date.now(),
          text: event.text,
          payload: { origin: event.origin, app: definition.id, instance: instanceId, data: event.data },
        });
        return;
      }
      if (!account) {
        throw new Error(`App instance "${instanceId}" has no bound account; published observations must set origin: "self" | "external".`);
      }
      const {
        conversation,
        conversationName,
        actor,
        actorName,
        messageId,
        own = false,
        addressed = false,
        attention = 'normal',
        ephemeral,
      } = event;
      store.receive({
        key: `adapter:${account.platform}:${account.accountId}:${event.key}`,
        kind: event.kind,
        at: event.at ?? Date.now(),
        text: event.text,
        payload: event.payload ?? {},
        source: {
          ...account,
          instance: instanceId,
          own,
          addressed,
          attention,
          ...(actor === undefined ? {} : { actor: personRef(account.platform, actor), ...(actorName === undefined ? {} : { actorName }) }),
          ...(messageId === undefined ? {} : { messageId }),
          ...(ephemeral ? { ephemeral: true } : {}),
          ...(conversation
            ? {
                conversation: conversationRef(account, conversation.type, conversation.id),
                conversationType: conversation.type,
                ...(conversationName ? { conversationName } : {}),
              }
            : {}),
        },
      });
    },
    observe: provider => {
      assertStaged();
      if (typeof provider !== 'function') throw new Error('observe requires a function.');
      observations.push(provider);
    },
    images: provider => {
      assertStaged();
      if (typeof provider !== 'function') throw new Error('images requires a function.');
      imageProviders.push(provider);
    },
    media: provider => {
      assertStaged();
      if (typeof provider !== 'function') throw new Error('media requires a function.');
      mediaProviders.push(provider);
    },
    display: projector => {
      assertStaged();
      if (!projector || typeof projector !== 'object') throw new Error('display requires a projector object.');
      displayRaw.push(projector);
    },
    recordFormatter: formatter => {
      assertStaged();
      if (!formatter || typeof formatter.platform !== 'string' || typeof formatter.create !== 'function') {
        throw new Error('recordFormatter requires a valid ChatRecordFormatter.');
      }
      formatters.push(formatter);
    },
    encodeMedia: encoder => {
      assertStaged();
      if (typeof encoder !== 'function') throw new Error('encodeMedia requires a function.');
      mediaEncoders.push(encoder);
    },
    resolveMedia: resolver => {
      assertStaged();
      if (typeof resolver !== 'function') throw new Error('resolveMedia requires a function.');
      mediaResolvers.push(resolver);
    },
    imageViewer: resolver => {
      assertStaged();
      if (typeof resolver !== 'function') throw new Error('imageViewer requires a function.');
      imageViewers.push(resolver);
    },
    mediaPreviewUrl: resolver => {
      assertStaged();
      if (typeof resolver !== 'function') throw new Error('mediaPreviewUrl requires a function.');
      mediaPreviewResolvers.push(resolver);
    },
    emojiNames: provider => {
      assertStaged();
      if (!provider || typeof provider.known !== 'function') throw new Error('emojiNames requires a provider with known().');
      emojiProviders.push(provider);
    },
    actionCaption: formatter => {
      assertStaged();
      if (typeof formatter !== 'function') throw new Error('actionCaption requires a function.');
      actionCaptions.push(formatter);
    },
    manage: handler => {
      assertStaged();
      if (typeof handler !== 'function') throw new Error('manage requires a function.');
      manageHandler = handler;
    },
    onStart: hook => {
      assertStaged();
      if (typeof hook !== 'function') throw new Error('onStart requires a function.');
      startHooks.push(hook);
    },
    every: (ms, run) => {
      assertStaged();
      if (!Number.isSafeInteger(ms) || ms < 100 || ms > 2_147_483_647 || typeof run !== 'function') {
        throw new Error('every requires a function and an integer interval from 100 to 2147483647 ms.');
      }
      timers.push({ ms, run, busy: false });
    },
    background: run => {
      if (typeof run !== 'function') throw new Error('background requires a function.');
      void trackBackground(run);
    },
    onDispose: cleanup => {
      assertStaged();
      if (typeof cleanup !== 'function') throw new Error('onDispose requires a function.');
      disposeHooks.push(cleanup);
    },
  };

  const finalize = (): AppRuntimeInstance => {
    // Detect collisions between custom ctx.tool() declarations and ctx.catalog() operations.
    const allToolNames = new Set<string>(registeredToolsByName.keys());
    const allBareOps = new Set<string>(registeredToolsByBare.keys());
    for (const catalog of boundCatalogs) {
      for (const op of catalog.operations.values()) {
        if (allToolNames.has(op.toolName)) {
          throw new Error(`Duplicate tool name "${op.toolName}" across catalog and tools in app instance "${instanceId}".`);
        }
        allToolNames.add(op.toolName);
        allBareOps.add(op.operation);
      }
    }

    // Validate permissions against the combined registered operations of this instance when operations exist.
    if (allBareOps.size > 0) {
      validateToolPermissions(permissions, undefined, allBareOps);
    }

  const findCatalogByTool = (toolName: string) => boundCatalogs.find(catalog => catalog.operations.has(toolName));
  const findCatalogByOp = (operation: string) => boundCatalogs.find(catalog => catalog.byOperation.has(operation));

  const bareOpForTool = (toolName: string): string | undefined => {
    const custom = registeredToolsByName.get(toolName);
    if (custom) return custom.bareName;
    const cat = findCatalogByTool(toolName);
    return cat?.definition(toolName)?.name;
  };

  const makeInspector = (): AppInspector => ({
    list: filter => hostRef?.listInstances(filter) ?? [],
    allowed: (targetInstanceId, operation) => hostRef?.operationAllowed(targetInstanceId, operation) ?? false,
  });

  const resolveUserTarget = (target: UserChatTarget | undefined): string | undefined => {
    if (!target || typeof target.instance !== 'string' || typeof target.id !== 'string' || !target.id) return undefined;
    const info = hostRef?.listInstances().find(item => item.instanceId === target.instance);
    if (!info?.platform || !info.accountId) return undefined;
    return conversationRef({ platform: info.platform, accountId: info.accountId }, target.type, target.id);
  };

  const ownsEvent = (event: EnvironmentEvent): boolean => {
    if (account && event.source?.platform === account.platform && event.source.accountId === account.accountId) return true;
    return event.kind.startsWith(`app:${instanceId}:`);
  };
  // Account-bound and multi-instance apps only inspect events they own so instances never cross-talk.
  // Singleton apps never receive another app instance's `app:<other>:*` events (except `gallery`,
  // which explicitly indexes `app:drawing:drawing` alongside legacy `drawing` events).
  const acceptsEvent = (event: EnvironmentEvent): boolean => {
    if (account || traits.multiInstance) return ownsEvent(event);
    if (event.kind.startsWith('app:') && !event.kind.startsWith(`app:${instanceId}:`) && definition.id !== 'gallery') {
      return false;
    }
    return true;
  };

  // Qualify bare activity tool references for multiInstance apps.
  const qualifyActivityTool = (name: string): string => {
    if (!traits.multiInstance) return name;
    if (registeredToolsByBare.has(name)) return registeredToolsByBare.get(name)!.toolName;
    const cat = findCatalogByOp(name);
    if (cat) return cat.toolNameFor(name)!;
    return name;
  };
  const activities: OnlineActivity[] = rawActivities.map(act => ({
    ...act,
    tools: act.tools.map(qualifyActivityTool),
    ...(act.currentValue ? { currentValue: { ...act.currentValue, tool: qualifyActivityTool(act.currentValue.tool) } } : {}),
  }));

  const projectors: DisplayProjector[] = displayRaw.map(projector =>
    adaptDisplayProjector(projector, instanceId, account, bareOpForTool),
  );

  const executeToolEntry = async (
    entry: RegisteredTool,
    args: unknown,
    runtime: ToolRuntime,
    signal: AbortSignal | undefined,
    attachImagesCollector?: { images: { type: 'image'; data: string; mimeType: string }[]; labels: string[] },
  ): Promise<unknown> => {
    assertActive();
    if (!permitsOperation(permissions, entry.bareName)) {
      throw new ActionNotDispatchedError(`Operation "${entry.bareName}" on "${instanceId}" is disabled by operator permissions.`);
    }
    if (!Check(entry.schema, args)) {
      throw new ActionNotDispatchedError(`Invalid arguments for ${entry.toolName}.`);
    }
    const thought = runtime.context();
    const combined = AbortSignal.any([controller.signal, ...(signal ? [signal] : [])]);
    let open = true;
    const sources = new Set<string>();
    let imageSlots = Math.min(runtime.config.limits.maxImages, 20);
    let imageBytes = 0;
    let localImageCount = 0;
    let localImageBytes = 0;

    const check = () => {
      assertActive();
      if (!open || runtime.context() !== thought) throw new Error('This app tool call has ended.');
      runtime.check(combined);
    };
    const write = () => {
      check();
      if (thought.reviewing || entry.tool.readOnly) {
        throw new ActionNotDispatchedError('This read-only tool cannot perform external actions.');
      }
    };

    const inspector = makeInspector();
    const call: AppCall = {
      signal: combined,
      reviewing: thought.reviewing ?? false,
      record: (kind, value, options) => {
        check();
        const recorded = runtime.record(`app:${instanceId}:${kind}`, value, options?.origin);
        sources.add(recorded.sourceId);
        if (options?.sourceIds) {
          for (const sourceId of options.sourceIds) {
            if (typeof sourceId === 'string' && sourceId && store.event(sourceId)) {
              thought.sources.add(sourceId);
            }
          }
        }
        return recorded;
      },
      attachImages: async (sourceId, urls) => {
        check();
        if (!sources.has(sourceId) || !Array.isArray(urls) || urls.some(url => typeof url !== 'string') || urls.length > 100) {
          throw new Error('Images need URLs from a source recorded by this invocation.');
        }
        const available = new Set<string>();
        const collect = (value: unknown) => {
          if (typeof value === 'string') available.add(value);
          else if (value && typeof value === 'object') Object.values(value).forEach(collect);
        };
        collect(store.event(sourceId)?.payload);
        const unique = [...new Set(urls)];
        if (unique.some(url => !available.has(url))) {
          throw new Error('An image URL does not appear in the recorded source.');
        }
        const selected = unique.slice(0, imageSlots);
        imageSlots -= selected.length;
        const delivery = { attached: [] as string[], failed: [] as { url: string; error: string }[], omitted: unique.slice(selected.length) };
        const results = await Promise.all(
          selected.map(async url => {
            try { return { url, image: await fetchImage(url, combined) }; }
            catch { check(); return { url }; }
          }),
        );
        check();
        for (const { url, image } of results) {
          if (!image) {
            delivery.failed.push({ url, error: 'Image unavailable; its appearance has not been perceived.' });
            continue;
          }
          if (imageBytes + image.data.length > 12_000_000) {
            delivery.omitted.push(url);
            continue;
          }
          imageBytes += image.data.length;
          delivery.attached.push(url);
          attachImagesCollector?.labels.push(`Image from ${sourceId}: ${url}`);
          attachImagesCollector?.images.push({ type: 'image', data: image.data.toString('base64'), mimeType: image.type });
        }
        return delivery;
      },
      attachImageData: (label, image) => {
        check();
        if (typeof label !== 'string') {
          throw new Error('Image label must be a string.');
        }
        if (
          !image ||
          !(image.data instanceof Uint8Array) ||
          image.data.byteLength === 0 ||
          typeof image.mimeType !== 'string' ||
          !/^image\/[a-z0-9.+-]+$/i.test(image.mimeType.trim())
        ) {
          throw new Error('attachImageData requires non-empty Uint8Array data and an image/* mimeType.');
        }
        if (localImageCount >= 20) {
          throw new Error('At most 20 local images may be attached to one tool response.');
        }
        if (localImageBytes + image.data.byteLength > 20_000_000) {
          throw new Error('Attached image data exceeds the 20 MB per-response limit.');
        }
        localImageCount++;
        localImageBytes += image.data.byteLength;
        const mimeType = image.mimeType.trim().toLowerCase();
        const base64 = Buffer.from(image.data.buffer, image.data.byteOffset, image.data.byteLength).toString('base64');
        attachImagesCollector?.labels.push(label);
        attachImagesCollector?.images.push({ type: 'image', data: base64, mimeType });
      },
      action: async (kind, parameters, dispatch): Promise<AppActionResult> => {
        write();
        const actionKind = `app:${instanceId}:${kind}`;
        const target = entry.tool.chatTarget ? resolveUserTarget(entry.tool.chatTarget(args, inspector)) : undefined;
        const attempt = store.beginAction(
          `${actionKind}:${crypto.randomUUID()}`,
          actionKind,
          parameters,
          [...thought.sources],
          [...thought.triggers],
          runtime.config.limits.actionsPerHour,
          target,
        );
        if (attempt.fresh) {
          let dispatched = false;
          try {
            check();
            dispatched = true;
            const result = await dispatch(combined);
            store.finishAction(attempt.action.id, 'success', result, target);
          } catch (error) {
            const status = !dispatched || definitelyFailed(error, actionKind) ? 'failed' : 'unknown';
            store.finishAction(attempt.action.id, status, nativeErrorResult(error), target);
          }
        }
        return { outcome: receipt(store.actionById(attempt.action.id)!), reused: !attempt.fresh };
      },
      apps: {
        list: filter => {
          check();
          return inspector.list(filter);
        },
        allowed: (targetInstanceId, operation) => {
          check();
          return inspector.allowed(targetInstanceId, operation);
        },
        query: async (targetInstanceId, operation, parameters) => {
          check();
          if (!hostRef) throw new ActionNotDispatchedError('AppHost is not attached.');
          return hostRef.queryOperation(targetInstanceId, operation, parameters, runtime, combined);
        },
        action: async (targetInstanceId, operation, parameters): Promise<AppActionResult> => {
          write();
          if (!hostRef) throw new ActionNotDispatchedError('AppHost is not attached.');
          return hostRef.executeActionOperation(targetInstanceId, operation, parameters, runtime, combined);
        },
        perform: async (kind, parameters, run, performOptions): Promise<AppActionResult> => {
          write();
          if (!hostRef) throw new ActionNotDispatchedError('AppHost is not attached.');
          if (typeof kind !== 'string' || !LOCAL_KIND_PATTERN.test(kind)) {
            throw new ActionNotDispatchedError('An action kind must be a local identifier.');
          }
          const target = performOptions?.target ?? entry.tool.chatTarget?.(args, inspector);
          const conversation = resolveUserTarget(target);
          const actionKind = `app:${instanceId}:${kind}`;
          const attempt = store.beginAction(
            `${actionKind}:${crypto.randomUUID()}`,
            actionKind,
            parameters,
            [...thought.sources],
            [...thought.triggers],
            runtime.config.limits.actionsPerHour,
            conversation,
          );
          if (attempt.fresh) {
            let dispatched: string | undefined;
            try {
              const result = await run(async (targetInstanceId, operation, actionArgs) => {
                check();
                if (dispatched !== undefined) {
                  throw new Error('apps.perform may dispatch at most one operation per recorded action.');
                }
                const resolved = hostRef!.prepareDispatch(targetInstanceId, operation, actionArgs, runtime);
                dispatched = operation;
                return resolved.run(combined);
              }, combined);
              store.finishAction(attempt.action.id, 'success', result, conversation);
            } catch (error) {
              const status = dispatched === undefined || definitelyFailed(error, dispatched) ? 'failed' : 'unknown';
              store.finishAction(attempt.action.id, status, nativeErrorResult(error), conversation);
            }
          }
          return { outcome: receipt(store.actionById(attempt.action.id)!), reused: !attempt.fresh };
        },
      },
    };

    try {
      const result = await entry.tool.execute(args, call);
      check();
      return result;
    } finally {
      open = false;
    }
  };

  const { setup: _setup, ...manifestMeta } = definition;
  const contextVersion = definition.contextVersion
    ?? (boundCatalogs.length ? boundCatalogs.map(catalog => catalog.version).join(',') : '1');

  const reviewToolsList = [
    ...registeredTools.filter(item => item.tool.review).map(item => item.toolName),
    ...boundCatalogs.flatMap(catalog => catalog.reviewTools),
  ];
  const chatActionsList = [
    ...registeredTools.filter(item => item.tool.chatTarget).map(item => item.toolName),
    ...boundCatalogs.flatMap(catalog => catalog.chatActions),
  ];
  const staleActionsList = [
    ...registeredTools.filter(item => item.tool.chatTarget && item.tool.stale).map(item => item.toolName),
    ...boundCatalogs.flatMap(catalog => catalog.staleActions),
  ];
  const customEndsThought = new Set(registeredTools.filter(item => item.tool.endsThought).map(item => item.toolName));
  const experienceKinds = new Map<string, string>([
    ...registeredTools
      .filter(item => item.tool.experienceKind)
      .map((item): [string, string] => [item.toolName, `app:${instanceId}:${item.tool.experienceKind}`]),
    ...boundCatalogs.flatMap(catalog =>
      [...catalog.operations.values()].map((op): [string, string] => [op.toolName, `app:${instanceId}:${op.operation}`]),
    ),
  ]);

  return {
    instanceId,
    appId: definition.id,
    manifest: structuredClone(manifestMeta),
    traits,
    essential,
    ...(account ? { account } : {}),
    contextVersion,
    dataDirectory,
    signal: controller.signal,
    enabled: () => isEnabled() && state !== 'stopping' && state !== 'stopped',
    attachHost: host => {
      hostRef = host;
    },
    listToolNames: () => [
      ...registeredTools.map(item => item.toolName),
      ...boundCatalogs.flatMap(catalog => [...catalog.operations.keys()]),
    ],
    toolDeclarations: () => {
      const custom = registeredTools
        .filter(item => permitsOperation(permissions, item.bareName) && (item.tool.available ? (() => { try { return Boolean(item.tool.available!(makeInspector())); } catch { return false; } })() : true))
        .map(item => ({
          name: item.toolName,
          description: item.tool.description,
          parameters: item.schema,
          ...(item.tool.defer ? { defer: true } : {}),
        }));
      const native = boundCatalogs.flatMap(catalog =>
        [...catalog.operations.values()]
          .filter(op => catalog.allowed(op.toolName))
          .map(op => ({
            name: op.toolName,
            description: op.definition.summary ?? op.operation,
            parameters: op.schema,
            ...(op.deferred ? { defer: true } : {}),
          })),
      );
      return [...custom, ...native];
    },
    operationToolName: operation => {
      const custom = registeredToolsByBare.get(operation);
      if (custom) return custom.toolName;
      return findCatalogByOp(operation)?.toolNameFor(operation);
    },
    hasOperation: operation => registeredToolsByBare.has(operation) || findCatalogByOp(operation) !== undefined,
    operationAllowed: operation => {
      const custom = registeredToolsByBare.get(operation);
      if (custom) {
        if (!permitsOperation(permissions, operation)) return false;
        if (custom.tool.available) {
          try { return Boolean(custom.tool.available(makeInspector())); }
          catch (error) { log('error', errorText(error)); return false; }
        }
        return true;
      }
      const catalog = findCatalogByOp(operation);
      return catalog ? catalog.allowedOperation(operation) : false;
    },
    operationReadOnly: operation => {
      const custom = registeredToolsByBare.get(operation);
      if (custom) return Boolean(custom.tool.readOnly);
      const catalog = findCatalogByOp(operation);
      return catalog?.definitionByOp(operation)?.readOnly;
    },
    nativeDefinition: toolName => findCatalogByTool(toolName)?.definition(toolName),
    nativeAllowed: toolName => findCatalogByTool(toolName)?.allowed(toolName) ?? false,
    nativeExecute: (toolName, args, signal) => {
      const catalog = findCatalogByTool(toolName);
      if (!catalog) {
        return Promise.reject(new ActionNotDispatchedError(`Unknown native operation "${toolName}" on "${instanceId}".`));
      }
      return catalog.execute(toolName, args, signal);
    },
    executeCustomOperation: async (operation, args, runtime, signal, readOnlyOnly) => {
      const entry = registeredToolsByBare.get(operation);
      if (!entry) throw new ActionNotDispatchedError(`Unknown operation "${operation}" on "${instanceId}".`);
      if (readOnlyOnly && !entry.tool.readOnly) {
        throw new ActionNotDispatchedError('Use apps.action for external writes.');
      }
      return executeToolEntry(entry, args, runtime, signal);
    },
    buildTools: runtime => {
      const customTools: PluginTool[] = registeredTools.map(entry => {
        const insertBefore = entry.tool.insertBefore
          ? traits.multiInstance && registeredToolsByBare.has(entry.tool.insertBefore)
            ? registeredToolsByBare.get(entry.tool.insertBefore)!.toolName
            : entry.tool.insertBefore
          : undefined;
        return {
          ...runtime.tool(entry.toolName, entry.tool.description, entry.schema, async (args, signal) => {
            const collector = { images: [] as { type: 'image'; data: string; mimeType: string }[], labels: [] as string[] };
            const result = await executeToolEntry(entry, args, runtime, signal, collector);
            const response = result === undefined && collector.images.length > 0
              ? { content: [] as ({ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string })[], details: {} }
              : jsonResult(result);
            for (const [index, image] of collector.images.entries()) {
              const label = collector.labels[index];
              if (label && label.trim()) {
                response.content.push({ type: 'text', text: label });
              }
              response.content.push(image);
            }
            return response;
          }),
          available: () => {
            if (!permitsOperation(permissions, entry.bareName)) return false;
            if (!entry.tool.available) return true;
            try { return Boolean(entry.tool.available(makeInspector())); }
            catch (error) { log('error', errorText(error)); return false; }
          },
          ...(entry.tool.defer ? { defer: true } : {}),
          ...(entry.tool.documentation ? { documentation: entry.tool.documentation } : {}),
          ...(insertBefore ? { insertBefore } : {}),
        };
      });
      const catalogTools = boundCatalogs.flatMap(catalog => catalog.buildTools(runtime));
      return [...customTools, ...catalogTools];
    },
    reviewTools: () => reviewToolsList,
    chatActions: () => chatActionsList,
    staleActions: () => staleActionsList,
    chatTarget: (toolName, args) => {
      const custom = registeredToolsByName.get(toolName);
      if (custom?.tool.chatTarget) {
        try { return resolveUserTarget(custom.tool.chatTarget(args, makeInspector())); }
        catch (error) { log('error', errorText(error)); return undefined; }
      }
      const catalog = findCatalogByTool(toolName);
      if (catalog) {
        try { return catalog.chatTarget(toolName, (args ?? {}) as Record<string, unknown>); }
        catch (error) { log('error', errorText(error)); return undefined; }
      }
      return undefined;
    },
    endsThought: (toolName, details) => {
      if (customEndsThought.has(toolName)) return true;
      return findCatalogByTool(toolName)?.endsThought(toolName, details) ?? false;
    },
    experienceKind: toolName => experienceKinds.get(toolName),
    activities: () => activities,
    promptNotes: () => notes,
    observation: events =>
      observations.flatMap(provider => {
        try {
          const lines = provider(structuredClone(events));
          if (!Array.isArray(lines) || lines.some(line => typeof line !== 'string')) {
            throw new Error('observe must return an array of strings.');
          }
          return lines;
        } catch (error) {
          log('error', errorText(error));
          return [];
        }
      }),
    images: event => {
      if (!acceptsEvent(event)) return [];
      return imageProviders.flatMap(provider => {
        try {
          const items = provider(structuredClone(event));
          if (!Array.isArray(items)) throw new Error('images must return an array.');
          return items.map(img => ({
            label: img.label,
            ...(img.viewLabel !== undefined ? { viewLabel: img.viewLabel } : {}),
            autoView: img.autoView ?? true,
            priority: img.priority ?? 'message',
            unavailable: img.unavailable ?? 'This image is unavailable; its appearance has not been perceived.',
            deferred: img.deferred ?? `Use view_event_image with event ${event.id} and its image index to see it.`,
            ...(img.missingReason !== undefined ? { missingReason: img.missingReason } : {}),
            load: async signal => {
              assertActive();
              const combined = AbortSignal.any([controller.signal, ...(signal ? [signal] : [])]);
              const loaded = await img.load(combined);
              return loaded ? { ...loaded, data: Buffer.from(loaded.data) } : undefined;
            },
            ...(img.onShown ? { onShown: img.onShown } : {}),
          }));
        } catch (error) {
          log('error', errorText(error));
          return [];
        }
      });
    },
    media: event => {
      if (!acceptsEvent(event)) return [];
      return mediaProviders.flatMap(provider => {
        try {
          const items = provider(structuredClone(event));
          if (!Array.isArray(items) || !items.every(isEventMedia)) {
            throw new Error('media must return EventMedia items with a kind and load or locate function.');
          }
          return items.map(item => hostMedia(item, assertActive, controller.signal));
        } catch (error) {
          log('error', errorText(error));
          return [];
        }
      });
    },
    displayProjectors: () => projectors,
    recordFormatters: () => formatters,
    encodeMedia: (toolName, media) => {
      if (!mediaEncoders.length) return undefined;
      if (!registeredToolsByName.has(toolName) && !findCatalogByTool(toolName)) return undefined;
      return mediaEncoders[0]!(media);
    },
    resolveMedia: ref => {
      for (const resolver of mediaResolvers) {
        const resolved = resolver(ref);
        if (resolved !== undefined) return resolved;
      }
      return undefined;
    },
    imageViewer: label => {
      for (const viewer of imageViewers) {
        const result = viewer(label);
        if (result !== undefined) return result;
      }
      return undefined;
    },
    mediaPreviewUrl: ref => {
      for (const resolver of mediaPreviewResolvers) {
        const result = resolver(ref);
        if (result !== undefined) return result;
      }
      return undefined;
    },
    emojiNames: async (events, signal) => {
      if (!emojiProviders.length) return {};
      const entries = await Promise.all(
        emojiProviders.map(provider => (provider.load ? provider.load(events, signal) : provider.known())),
      );
      return Object.assign({}, ...entries);
    },
    knownEmojiNames: () => {
      if (!emojiProviders.length) return {};
      return Object.assign({}, ...emojiProviders.map(provider => provider.known()));
    },
    actionCaption: action => {
      for (const captioner of actionCaptions) {
        const caption = captioner(action);
        if (caption !== undefined) return caption;
      }
      return undefined;
    },
    ...(manageHandler ? { manage: (command: string, args: Record<string, any>) => manageHandler!(command, args) } : {}),
    trackedConversations: currentStore => (account ? currentStore.activeConversations(account, ['group', 'thread'], 10) : []),
    start: async () => {
      if (state !== 'staged' && !(state === 'active' && !startHooksRan)) {
        throw new Error(`App instance "${instanceId}" already started or stopped.`);
      }
      if (account) store.bindPlatformAccount(instanceId, account);
      mkdirSync(dataDirectory, { recursive: true, mode: 0o700 });
      state = 'active';
      startHooksRan = true;
      try {
        for (const hook of startHooks) {
          controller.signal.throwIfAborted();
          await hook();
        }
        controller.signal.throwIfAborted();
        scheduleTimers();
      } catch (error) {
        try { await waitFor(stop(), AbortSignal.timeout(5000)); } catch { /* preserve original start error */ }
        throw error;
      }
    },
    quiesce: () => {
      suspended = true;
      for (const timer of timers) {
        if (timer.timer !== undefined) {
          clearInterval(timer.timer);
          timer.timer = undefined;
        }
      }
      return () => {
        if (state === 'active') {
          suspended = false;
          scheduleTimers();
        }
      };
    },
    idle,
    stop,
  };
  };

  const activateSync = (skipStartHooks: boolean) => {
    if (state !== 'staged') return;
    if (account) store.bindPlatformAccount(instanceId, account);
    state = 'active';
    if (!skipStartHooks) {
      startHooksRan = true;
      for (const hook of startHooks) {
        const res = hook();
        if (res && typeof (res as Promise<unknown>).then === 'function') {
          void (res as Promise<unknown>).catch(error => {
            if (!controller.signal.aborted) log('error', errorText(error));
          });
        }
      }
    }
  };

  return { context, finalize, activateSync, stop };
}

/**
 * Compile an `AppDefinition` into a live-manageable `AppRuntimeInstance`.
 * Runs `definition.setup(ctx)` while staged; timers and `onStart` hooks begin only upon `start()`.
 */
export async function createAppInstance(options: CreateAppInstanceOptions): Promise<AppRuntimeInstance> {
  const { context, finalize, stop } = buildAppInstanceCore(options);
  try {
    const setupPromise = Promise.resolve(options.definition.setup(context));
    if (options.setupSignal) {
      await waitFor(setupPromise, options.setupSignal);
      options.setupSignal.throwIfAborted();
    } else {
      await setupPromise;
    }
    return finalize();
  } catch (error) {
    try {
      await waitFor(stop(), AbortSignal.timeout(5000));
    } catch {
      /* preserve original setup error */
    }
    throw error;
  }
}

/**
 * Synchronously compile a built-in `AppDefinition` whose `setup(ctx)` is synchronous
 * (used for offline `inspectConfig` and synchronous in-memory test fixtures).
 */
export function createAppInstanceSync(options: CreateAppInstanceSyncOptions): AppRuntimeInstance {
  const { context, finalize, activateSync, stop } = buildAppInstanceCore(options);
  try {
    const result = options.definition.setup(context);
    if (result && typeof (result as Promise<unknown>).then === 'function') {
      throw new Error(`App "${options.definition.id}" has an asynchronous setup() and cannot be created synchronously.`);
    }
    const instance = finalize();
    if (options.activate) {
      activateSync(options.skipStartHooks === true);
    }
    return instance;
  } catch (error) {
    void stop().catch(() => {});
    throw error;
  }
}

function availableActivities(activities: OnlineActivity[], available: ReadonlySet<string>): OnlineActivity[] {
  return activities
    .map(item => ({ ...item, tools: item.tools.filter(name => available.has(name)) }))
    .filter(item => item.tools.length > 0);
}

/**
 * Unified runtime host managing active App Instances, tool binding, cross-instance `call.apps.*`,
 * global `${platform}:${accountId}` uniqueness, media/display/record hooks, and working-context identity.
 */
export class AppHost implements ToolExtensions {
  private instances: readonly AppRuntimeInstance[] = [];
  private stopping?: Promise<void>;
  private validators: ((instances: readonly AppRuntimeInstance[]) => void)[] = [];

  constructor(initial: readonly AppRuntimeInstance[] = []) {
    if (initial.length) this.install(initial);
  }

  installed(): readonly AppRuntimeInstance[] {
    return this.instances;
  }

  enabledIds(): string[] {
    return this.instances.filter(item => item.enabled()).map(item => item.instanceId);
  }

  manage(instanceId: string, command: string, args: Record<string, any>): unknown {
    const instance = this.get(instanceId);
    if (this.stopping || !instance || !instance.enabled() || !instance.manage) {
      throw new Error(`App instance "${instanceId}" is unavailable for management.`);
    }
    return instance.manage(command, args);
  }

  get(instanceId: string): AppRuntimeInstance | undefined {
    return this.instances.find(item => item.instanceId === instanceId);
  }

  /**
   * Validate a candidate instance set before committing:
   * - Unique instance IDs
   * - Global `${platform}:${accountId}` uniqueness across ALL enabled instances (even across different apps)
   * - Unique exposed tool names across instances
   * - Bound runtime tool conflict validators
   */
  validate(instances: readonly AppRuntimeInstance[]): void {
    const ids = new Set<string>();
    const accounts = new Map<string, string>();
    const toolNames = new Map<string, string>();

    for (const instance of instances) {
      if (ids.has(instance.instanceId)) {
        throw new Error(`Duplicate app instance ID: "${instance.instanceId}".`);
      }
      ids.add(instance.instanceId);

      if (instance.enabled() && instance.account) {
        const key = `${instance.account.platform}:${instance.account.accountId}`;
        const existing = accounts.get(key);
        if (existing) {
          throw new Error(`Duplicate platform account "${key}" (claimed by both "${existing}" and "${instance.instanceId}").`);
        }
        accounts.set(key, instance.instanceId);
      }

      for (const toolName of instance.listToolNames()) {
        const existingOwner = toolNames.get(toolName);
        if (existingOwner) {
          throw new Error(`Duplicate tool name "${toolName}" (declared by both "${existingOwner}" and "${instance.instanceId}").`);
        }
        toolNames.set(toolName, instance.instanceId);
      }
    }

    for (const validator of this.validators) {
      validator(instances);
    }
  }

  /** Synchronously swap the active instance roster after validation. */
  install(instances: readonly AppRuntimeInstance[]): void {
    this.validate(instances);
    const nextSet = new Set(instances);
    for (const old of this.instances) {
      if (!nextSet.has(old)) old.attachHost(undefined);
    }
    this.instances = [...instances];
    for (const item of this.instances) {
      item.attachHost(this);
    }
  }

  /** Start all installed instances; essential failures stop already-started instances and rethrow. */
  async start(onFailure?: (instance: AppRuntimeInstance, error: unknown) => void): Promise<void> {
    const started: AppRuntimeInstance[] = [];
    for (const instance of this.instances) {
      if (!instance.enabled()) continue;
      try {
        await instance.start();
        started.push(instance);
      } catch (error) {
        if (instance.essential) {
          await Promise.allSettled(started.map(item => item.stop()));
          throw error;
        }
        onFailure?.(instance, error);
      }
    }
  }

  listInstances(filter?: { platform?: string; appId?: string }): AppInstanceInfo[] {
    return this.instances
      .filter(item => item.enabled())
      .filter(item => (!filter?.appId || item.appId === filter.appId) && (!filter?.platform || item.account?.platform === filter.platform))
      .map(item => ({
        instanceId: item.instanceId,
        appId: item.appId,
        ...(item.account ? { platform: item.account.platform, accountId: item.account.accountId } : {}),
      }));
  }

  operationAllowed(instanceId: string, operation: string): boolean {
    const instance = this.get(instanceId);
    if (!instance || !instance.enabled()) return false;
    return instance.operationAllowed(operation);
  }

  operationToolName(instanceId: string, operation: string): string | undefined {
    return this.get(instanceId)?.operationToolName(operation);
  }

  /** Execute a read-only cross-instance query via `call.apps.query(...)`. */
  async queryOperation(
    instanceId: string,
    operation: string,
    args: Record<string, unknown>,
    runtime: ToolRuntime,
    signal: AbortSignal,
  ): Promise<unknown> {
    const instance = this.get(instanceId);
    if (!instance || !instance.enabled()) {
      throw new ActionNotDispatchedError(`App instance "${instanceId}" is unavailable or disabled.`);
    }
    if (!instance.hasOperation(operation)) {
      throw new ActionNotDispatchedError(`Unknown operation "${operation}" on app instance "${instanceId}".`);
    }
    if (!instance.operationReadOnly(operation)) {
      throw new ActionNotDispatchedError(`Operation "${operation}" on "${instanceId}" is not read-only; use apps.action for external writes.`);
    }
    if (!instance.operationAllowed(operation)) {
      throw new ActionNotDispatchedError(`The operator has not enabled "${operation}" on "${instanceId}".`);
    }
    const toolName = instance.operationToolName(operation)!;
    if (instance.nativeDefinition(toolName)) {
      return runtime.query(toolName, args, signal);
    }
    const result = await instance.executeCustomOperation(operation, args, runtime, signal, true);
    runtime.check(signal);
    return result;
  }

  /** Prepare a single target operation dispatch for `call.apps.action` or `call.apps.perform` (pre-dispatch checks throw ActionNotDispatchedError). */
  prepareDispatch(
    instanceId: string,
    operation: string,
    args: Record<string, unknown>,
    runtime: ToolRuntime,
  ): { toolName: string; run: (signal: AbortSignal) => Promise<unknown> } {
    const instance = this.get(instanceId);
    if (!instance || !instance.enabled()) {
      throw new ActionNotDispatchedError(`App instance "${instanceId}" is unavailable or disabled.`);
    }
    if (!instance.hasOperation(operation)) {
      throw new ActionNotDispatchedError(`Unknown operation "${operation}" on app instance "${instanceId}".`);
    }
    if (!instance.operationAllowed(operation)) {
      throw new ActionNotDispatchedError(`The operator has not enabled "${operation}" on "${instanceId}".`);
    }
    const toolName = instance.operationToolName(operation)!;
    const resolvedArgs = this.resolveMedia(args, toolName) as Record<string, unknown>;
    if (instance.nativeDefinition(toolName)) {
      return {
        toolName,
        run: signal => instance.nativeExecute(toolName, resolvedArgs, signal),
      };
    }
    return {
      toolName,
      run: signal => instance.executeCustomOperation(operation, resolvedArgs, runtime, signal, false),
    };
  }

  /** Execute a recorded cross-instance write action via `call.apps.action(...)` with ADR-0008 error classification. */
  async executeActionOperation(
    instanceId: string,
    operation: string,
    args: Record<string, unknown>,
    runtime: ToolRuntime,
    signal: AbortSignal,
  ): Promise<AppActionResult> {
    const thought = runtime.context();
    const targetInstance = this.get(instanceId);
    const actionKind = targetInstance?.operationToolName(operation) ?? `${instanceId}__${operation}`;
    const targetConversation = targetInstance?.chatTarget(actionKind, args);
    const attempt = runtime.store.beginAction(
      `${actionKind}:${crypto.randomUUID()}`,
      actionKind,
      args,
      [...thought.sources],
      [...thought.triggers],
      runtime.config.limits.actionsPerHour,
      targetConversation,
    );
    if (attempt.fresh) {
      let dispatched: string | undefined;
      try {
        runtime.check(signal);
        const prepared = this.prepareDispatch(instanceId, operation, args, runtime);
        dispatched = operation;
        const result = await prepared.run(signal);
        runtime.store.finishAction(attempt.action.id, 'success', result, targetConversation);
      } catch (error) {
        const status = dispatched === undefined || definitelyFailed(error, dispatched) ? 'failed' : 'unknown';
        runtime.store.finishAction(attempt.action.id, status, nativeErrorResult(error), targetConversation);
      }
    }
    return { outcome: receipt(runtime.store.actionById(attempt.action.id)!), reused: !attempt.fresh };
  }

  // --- ToolExtensions implementation ---

  nativeDefinition(name: string): NativeActionDefinition {
    for (const instance of this.instances) {
      const def = instance.nativeDefinition(name);
      if (def) return def;
    }
    throw new Error(`Unknown native interface: ${name}`);
  }

  readOnlyNative(name: string): boolean {
    for (const instance of this.instances) {
      const def = instance.nativeDefinition(name);
      if (def) return def.readOnly;
    }
    return false;
  }

  nativeAllowed(name: string): boolean {
    for (const instance of this.instances) {
      if (instance.nativeDefinition(name)) {
        return instance.enabled() && instance.nativeAllowed(name);
      }
    }
    throw new Error(`Unknown native interface: ${name}`);
  }

  hasNativeAllowed(name: string): boolean {
    for (const instance of this.instances) {
      if (instance.nativeDefinition(name)) {
        return instance.enabled() && instance.nativeAllowed(name);
      }
    }
    return false;
  }

  nativeExecute(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> | undefined {
    for (const instance of this.instances) {
      if (instance.nativeDefinition(name)) {
        if (!instance.enabled()) {
          return Promise.reject(new ActionNotDispatchedError(`App instance "${instance.instanceId}" is disabled.`));
        }
        return instance.nativeExecute(name, args, signal);
      }
    }
    return undefined;
  }

  adapters(): readonly AdapterInfo[] {
    return this.instances
      .filter(item => item.enabled() && item.account)
      .map(item => ({
        instance: item.instanceId,
        platform: item.account!.platform,
        accountId: item.account!.accountId,
      }));
  }

  bind(runtime: ToolRuntime): (builtins: AgentTool[], following?: AgentTool[]) => AgentTool[] {
    const cache = new WeakMap<AppRuntimeInstance, PluginTool[]>();
    const register = (instance: AppRuntimeInstance) => {
      let tools = cache.get(instance);
      if (tools) return { instance, tools };
      tools = instance.buildTools(runtime).map(tool => ({
        ...tool,
        parameters: sanitizeToolSchema(tool.parameters),
        execute: async (...args: Parameters<AgentTool['execute']>) => {
          runtime.check(args[2]);
          if (this.stopping) throw new Error('The program is shutting down; app tools are unavailable.');
          if (!this.instances.includes(instance)) throw new Error(`App instance "${instance.instanceId}" was reloaded; this tool belongs to an old version.`);
          if (!instance.enabled()) throw new Error(`App instance "${instance.instanceId}" is disabled.`);
          if (tool.available && !tool.available()) throw new Error('The operator has not enabled this tool.');
          return tool.execute(...args);
        },
      }));
      cache.set(instance, tools);
      return { instance, tools };
    };

    const build = (instances: readonly AppRuntimeInstance[], builtins: AgentTool[], following: AgentTool[]) => {
      const registered = instances.map(register);
      const names = new Set<string>();
      for (const tool of [...builtins, ...registered.flatMap(item => item.tools), ...following]) {
        if (names.has(tool.name)) throw new Error(`Duplicate tool name: ${tool.name}`);
        names.add(tool.name);
      }
      const additions = registered
        .filter(item => item.instance.enabled())
        .flatMap(item => item.tools)
        .filter(tool => tool.available?.() ?? true);
      const ordered: AgentTool[] = [...builtins, ...additions, ...following];
      for (const tool of additions) {
        if (tool.insertBefore && tool.insertBefore !== tool.name && ordered.some(item => item.name === tool.insertBefore)) {
          ordered.splice(ordered.findIndex(item => item === tool), 1);
          ordered.splice(ordered.findIndex(item => item.name === tool.insertBefore), 0, tool);
        }
      }
      return ordered.map(tool => {
        const decorated: PluginTool = this.decorate(tool, runtime, instances);
        const { defer, documentation }: PluginTool = tool;
        return decorated.defer === defer && decorated.documentation === documentation
          ? decorated
          : { ...decorated, defer, documentation };
      });
    };

    let base: AgentTool[] = [];
    let after: AgentTool[] = [];
    this.validators.push(instances => {
      build(instances, base, after);
    });
    return (builtins, following = []) => {
      base = builtins;
      after = following;
      return build(this.instances, builtins, following);
    };
  }

  decorate(original: AgentTool, runtime: ToolRuntime, instances = this.instances): AgentTool {
    let result = original;
    for (const instance of instances) {
      if (!instance.enabled() || !instance.decorateTool) continue;
      const decorated = instance.decorateTool(result, runtime);
      if (decorated.name !== result.name) {
        throw new Error(`App instance "${instance.instanceId}" cannot rename tool "${result.name}".`);
      }
      if (decorated === result) continue;
      result = {
        ...decorated,
        parameters: sanitizeToolSchema(decorated.parameters),
        execute: async (...args: Parameters<AgentTool['execute']>) => {
          runtime.check(args[2]);
          if (this.stopping || !this.instances.includes(instance) || !instance.enabled()) {
            throw new Error(`App instance "${instance.instanceId}" is disabled, reloaded, or stopping.`);
          }
          return decorated.execute(...args);
        },
      };
    }
    return result;
  }

  reviewAllowed(tool: string): boolean {
    return this.instances.some(instance => instance.enabled() && instance.reviewTools().includes(tool));
  }

  endsThought(tool: string, details: unknown): boolean {
    return this.instances.some(instance => instance.enabled() && instance.endsThought(tool, details));
  }

  experienceKind(tool: string): string {
    for (const instance of this.instances) {
      const kind = instance.experienceKind(tool);
      if (kind !== undefined) return kind;
    }
    return tool;
  }

  chatTarget(tool: string, args: unknown, staleOnly = false): string | undefined {
    for (const instance of this.instances) {
      if (!instance.enabled()) continue;
      const list = staleOnly ? instance.staleActions() : instance.chatActions();
      if (!list.includes(tool)) continue;
      const chat = instance.chatTarget(tool, args);
      if (chat) return chat;
    }
    return undefined;
  }

  observation(events: EnvironmentEvent[], thought: ThoughtContext): string[] {
    if (thought.reviewing) return [];
    return this.instances.filter(item => item.enabled()).flatMap(item => item.observation(events, thought));
  }

  async idle(): Promise<void> {
    await Promise.all(this.instances.map(item => item.idle()));
  }

  activities(builtins: OnlineActivity[] = [], available?: ReadonlySet<string>): OnlineActivity[] {
    const additions = this.instances.filter(item => item.enabled()).flatMap(item => item.activities());
    const ordered = [...builtins, ...additions];
    for (const activity of additions) {
      if (activity.insertBefore && ordered.some(item => item.activity === activity.insertBefore)) {
        ordered.splice(ordered.indexOf(activity), 1);
        ordered.splice(ordered.findIndex(item => item.activity === activity.insertBefore), 0, activity);
      }
    }
    return available ? availableActivities(ordered, available) : ordered;
  }

  activityPrompts(available: ReadonlySet<string>): ActivityPrompt[] {
    return this.instances.filter(item => item.enabled()).flatMap(item =>
      availableActivities([...item.activities()], available).flatMap(({ activity, tools, instructions }) =>
        instructions?.trim() ? [{ plugin: item.instanceId, activity, tools, instructions }] : [],
      ),
    );
  }

  platformNotes(): string[] {
    const seen = new Set<string>();
    const notes: string[] = [];
    for (const instance of this.instances) {
      if (!instance.enabled()) continue;
      for (const raw of instance.promptNotes()) {
        const note = raw.trim();
        if (note && !seen.has(note)) {
          seen.add(note);
          notes.push(note);
        }
      }
    }
    return notes;
  }

  displayProjectors(): DisplayProjector[] {
    return this.instances.filter(item => item.enabled()).flatMap(item => item.displayProjectors());
  }

  recordFormatters(): ChatRecordFormatter[] {
    return this.instances.filter(item => item.enabled()).flatMap(item => item.recordFormatters());
  }

  trackedConversations(store: Store): string[] {
    return this.instances.filter(item => item.enabled()).flatMap(item => item.trackedConversations(store));
  }

  images(event: EnvironmentEvent): ToolImage[] {
    return this.instances.filter(item => item.enabled()).flatMap(item => item.images(event));
  }

  media(event: EnvironmentEvent): ToolMedia[] {
    return this.instances.filter(item => item.enabled()).flatMap(item => item.media(event));
  }

  async emojiNames(events?: EnvironmentEvent[], signal?: AbortSignal): Promise<Record<string, string>> {
    const entries = await Promise.all(
      this.instances.filter(item => item.enabled()).map(item => item.emojiNames(events, signal)),
    );
    return Object.assign({}, ...entries);
  }

  knownEmojiNames(): Record<string, string> {
    return Object.assign({}, ...this.instances.filter(item => item.enabled()).map(item => item.knownEmojiNames()));
  }

  imageViewer(label: string): string | undefined {
    for (const instance of this.instances) {
      if (!instance.enabled()) continue;
      const viewer = instance.imageViewer(label);
      if (viewer !== undefined) return viewer;
    }
    return undefined;
  }

  actionCaption(action: Action): string | undefined {
    for (const instance of this.instances) {
      if (!instance.enabled()) continue;
      const caption = instance.actionCaption(action);
      if (caption !== undefined) return caption;
    }
    return undefined;
  }

  mediaPreviewUrl(value: string): string | undefined {
    for (const instance of this.instances) {
      if (!instance.enabled()) continue;
      const url = instance.mediaPreviewUrl(value);
      if (url !== undefined) return url;
    }
    return undefined;
  }

  private mediaEncoder(actionName?: string): MediaEncoder {
    if (actionName) {
      for (const instance of this.instances) {
        if (!instance.enabled()) continue;
        const probe = instance.nativeDefinition(actionName) || instance.listToolNames().includes(actionName);
        if (probe) {
          return media => instance.encodeMedia(actionName, media) ?? encodeBase64Uri(media);
        }
      }
    }
    return encodeBase64Uri;
  }

  resolveMedia(value: unknown, actionName?: string): unknown {
    return this.resolveMediaWith(value, this.mediaEncoder(actionName));
  }

  private resolveMediaWith(value: unknown, encode: MediaEncoder): unknown {
    if (typeof value === 'string') {
      for (const instance of this.instances) {
        if (!instance.enabled()) continue;
        const resolved = instance.resolveMedia(value);
        if (resolved !== undefined) return typeof resolved === 'string' ? resolved : encode(resolved);
      }
      return value;
    }
    if (Array.isArray(value)) return value.map(item => this.resolveMediaWith(item, encode));
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, this.resolveMediaWith(item, encode)]));
    }
    return value;
  }

  /**
   * Compute a deterministic working-context fingerprint covering active instances,
   * accounts, `contextVersion`, exposed tool schemas (including deferred flag),
   * activity instructions, and platform prompt notes.
   */
  workingContextFingerprint(boundTools?: readonly AgentTool[]): string {
    const active = this.instances.filter(item => item.enabled());
    const instances = active.map(item => ({
      instanceId: item.instanceId,
      appId: item.appId,
      contextVersion: item.contextVersion,
      ...(item.account ? { account: item.account } : {}),
    }));
    const accounts = active
      .filter(item => item.account)
      .map(item => ({
        instanceId: item.instanceId,
        appId: item.appId,
        platform: item.account!.platform,
        accountId: item.account!.accountId,
      }));
    const tools = boundTools
      ? boundTools.map(tool => ({
          ...toToolDeclaration(tool),
          ...((tool as PluginTool).defer ? { defer: true } : {}),
        }))
      : active.flatMap(item => item.toolDeclarations());
    const availableNames = new Set(tools.map(tool => tool.name));
    const activityPrompts = this.activityPrompts(availableNames);
    const platformNotes = this.platformNotes();
    return digest({ instances, accounts, tools, activityPrompts, platformNotes });
  }

  async stop(): Promise<void> {
    return (this.stopping ??= (async () => {
      const results = await Promise.allSettled(this.instances.map(instance => instance.stop()));
      const errors = results
        .filter((result): result is PromiseRejectedResult => result.status === 'rejected')
        .map(result => result.reason);
      for (const item of this.instances) item.attachHost(undefined);
      this.instances = [];
      if (errors.length) {
        throw new AggregateError(errors, 'Not all app instances could be stopped cleanly.');
      }
    })());
  }
}
