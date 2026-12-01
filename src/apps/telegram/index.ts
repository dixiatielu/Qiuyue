import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import {
  ActionNotDispatchedError,
  defineApp,
  type AppContext,
  type AppDefinition,
  type AppManifest,
} from '../../app-sdk.js';
import { permitsOperation } from '../../app-manifest.js';
import type { BuiltinAppRegistration } from '../../app-registry.js';
import type { Store } from '../../store.js';
import { loadTelegramStaticCatalog, TELEGRAM_CATALOG_VERSION } from './catalog.js';
import { documentKind, TelegramClient, validateTelegramApiUrl } from './client.js';
import { createTelegramDisplayProjector, telegramDisplayProjector, telegramOutgoingMessage } from './display.js';
import { telegramChatRecordFormatter } from './record.js';

export { loadTelegramStaticCatalog, TELEGRAM_CATALOG_VERSION } from './catalog.js';
export { documentKind, TelegramClient, validateTelegramApiUrl } from './client.js';
export { createTelegramDisplayProjector, telegramDisplayProjector, telegramOutgoingMessage } from './display.js';
export { telegramChatRecordFormatter } from './record.js';

export interface TelegramSettings {
  url: string;
  receive: 'polling' | 'manual';
  maxFileBytes: number;
  pollTimeoutSeconds?: number;
}

export interface TelegramAppDeps {
  readonly fetcher?: typeof fetch;
  /** Optional Store reference for seamless legacy `adapter:telegram:<accountId>:*` cursor continuity after migration. */
  readonly store?: Store;
  /** Optional default token env override (used when AppContext.tokenEnv is absent in standalone tests). */
  readonly tokenEnv?: string;
  /** Optional per-instance token env resolver (used when AppContext.tokenEnv is absent in standalone tests). */
  readonly tokenEnvFor?: (instanceId: string) => string | undefined;
  readonly pollIdleDelayMs?: number;
  readonly pollErrorDelayMs?: number;
  readonly webhookWaitDelayMs?: number;
}

export const TELEGRAM_MANIFEST: AppManifest = {
  id: 'telegram',
  apiVersion: 3,
  name: 'Telegram',
  version: '1.0.0',
  description: 'Connect a Telegram Bot via the Telegram Bot API (HTTP, multipart uploads, and optional long polling).',
  category: 'chat',
  apiVersionLabel: `@grammyjs/types ${TELEGRAM_CATALOG_VERSION}`,
  catalogFile: 'catalog.json',
  defaultEnabled: false,
  traits: {
    multiInstance: true,
    reload: 'restart',
    essential: true,
    account: {
      platform: 'telegram',
      // Matches legacy src/config.ts decimal positive bot IDs (including short fixture IDs up to 20-digit 64-bit IDs).
      accountIdPattern: '^[1-9][0-9]{0,19}$',
      required: true,
      defaultTokenEnv: 'TELEGRAM_BOT_TOKEN',
    },
  },
  defaults: {
    url: 'https://api.telegram.org',
    receive: 'polling',
    maxFileBytes: 50_000_000,
  },
  configSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      url: {
        type: 'string',
        minLength: 1,
        pattern: '^https?://',
        title: 'API Base URL',
        description: 'Telegram Bot API base URL (defaults to https://api.telegram.org).',
      },
      receive: {
        type: 'string',
        enum: ['polling', 'manual'],
        title: 'Update Reception Mode',
        description: 'Use "polling" for background long polling or "manual" for explicit getUpdates calls.',
      },
      maxFileBytes: {
        type: 'integer',
        minimum: 1,
        title: 'Max File Bytes',
        description: 'Maximum size in bytes for a single uploaded local file.',
      },
      pollTimeoutSeconds: {
        type: 'integer',
        minimum: 0,
        maximum: 60,
        title: 'Long-Poll Timeout (Seconds)',
        description: 'Optional getUpdates long-poll timeout in seconds (defaults to 30).',
      },
    },
  },
};

export const TELEGRAM_SOCIAL_ACTIONS: string[] = [
  'sendMessage',
  'sendPhoto',
  'sendAnimation',
  'sendSticker',
  'sendDocument',
  'sendVideo',
  'sendVideoNote',
  'sendVoice',
  'sendAudio',
  'sendMediaGroup',
  'sendLocation',
  'sendVenue',
  'sendContact',
  'sendPoll',
  'sendDice',
  'sendLivePhoto',
  'sendRichMessage',
  'forwardMessage',
  'forwardMessages',
  'copyMessage',
  'copyMessages',
  'setMessageReaction',
];

function resolveTokenEnv(ctx: AppContext, deps?: TelegramAppDeps): string {
  const ctxTokenEnv = (ctx as { tokenEnv?: string }).tokenEnv;
  return ctxTokenEnv
    ?? deps?.tokenEnvFor?.(ctx.instanceId)
    ?? deps?.tokenEnv
    ?? TELEGRAM_MANIFEST.traits!.account!.defaultTokenEnv!;
}

export function createTelegramApp(deps?: TelegramAppDeps): AppDefinition {
  return defineApp({
    ...TELEGRAM_MANIFEST,
    setup(ctx: AppContext) {
      const account = ctx.account;
      if (!account || account.platform !== 'telegram' || !account.accountId) {
        throw new Error(`Telegram app instance "${ctx.instanceId}" requires a bound telegram accountId.`);
      }
      const accountId = account.accountId;

      const rawUrl = typeof ctx.settings.url === 'string' && ctx.settings.url.trim()
        ? ctx.settings.url.trim()
        : String(TELEGRAM_MANIFEST.defaults!.url);
      const apiBaseUrl = validateTelegramApiUrl(rawUrl);
      const receive: 'polling' | 'manual' = ctx.settings.receive === 'manual' ? 'manual' : 'polling';
      const maxFileBytes =
        typeof ctx.settings.maxFileBytes === 'number' && Number.isSafeInteger(ctx.settings.maxFileBytes) && ctx.settings.maxFileBytes > 0
          ? ctx.settings.maxFileBytes
          : Number(TELEGRAM_MANIFEST.defaults!.maxFileBytes);
      const pollTimeoutSeconds =
        typeof ctx.settings.pollTimeoutSeconds === 'number' && Number.isSafeInteger(ctx.settings.pollTimeoutSeconds) && ctx.settings.pollTimeoutSeconds >= 0
          ? ctx.settings.pollTimeoutSeconds
          : 30;

      const catalog = loadTelegramStaticCatalog();
      const allowedUpdates = (
        ((catalog.actions.find(action => action.name === 'getUpdates')?.inputSchema.properties as Record<string, any> | undefined)
          ?.allowed_updates?.items?.enum ?? []) as string[]
      );

      let client: TelegramClient | undefined;
      let pollAbort: AbortController | undefined;
      let webhook = false;
      let username = '';
      let ready = false;
      let queue: Promise<unknown> = Promise.resolve();

      const serial = <T>(work: () => Promise<T>): Promise<T> => {
        const next = queue.catch(() => {}).then(work);
        queue = next;
        return next;
      };

      const legacyPrefix = `adapter:telegram:${accountId}:`;
      const readState = <T>(key: string, fallback?: T): T | undefined => {
        if (!ctx.signal.aborted) {
          try {
            const direct = ctx.storage.get<T>(key);
            if (direct !== undefined) return direct;
          } catch {
            /* fall through to legacy or fallback */
          }
        }
        if (deps?.store) {
          const legacy = deps.store.setting<T | undefined>(`${legacyPrefix}${key}`, undefined);
          if (legacy !== undefined) return structuredClone(legacy);
        }
        return fallback;
      };

      const writeState = (key: string, value: unknown): void => {
        if (ctx.signal.aborted) return;
        try {
          ctx.storage.set(key, value);
        } catch {
          /* ignore during shutdown */
        }
      };

      const rememberChat = (chat: any) => {
        if (chat?.id !== undefined && ['private', 'group', 'supergroup', 'channel'].includes(chat.type)) {
          writeState(`chat:${chat.id}`, chat.type === 'supergroup' ? 'group' : chat.type);
          if (typeof chat.username === 'string') {
            writeState(`alias:@${chat.username.toLowerCase()}`, String(chat.id));
          }
        }
      };

      const resultChats = (result: any, operation: string, args: Record<string, unknown>) => {
        for (const item of Array.isArray(result) ? result : [result]) {
          rememberChat(item?.chat);
          rememberChat(item);
          const chat = item?.chat?.id ?? args.chat_id;
          if (item?.chat?.id !== undefined && typeof args.chat_id === 'string' && args.chat_id.startsWith('@')) {
            writeState(`alias:${args.chat_id.toLowerCase()}`, String(item.chat.id));
          }
          if (/^(send|copy|forward)/.test(operation) && chat !== undefined && item?.message_id !== undefined) {
            writeState(`sent:${chat}:${item.message_id}`, true);
          }
        }
        return result;
      };

      const persist = (updates: any[]) => {
        if (!Array.isArray(updates)) throw new Error('Invalid Telegram updates.');
        for (const update of updates) {
          if (!Number.isSafeInteger(update.update_id)) throw new Error('Invalid Telegram update ID.');
          const entry = Object.entries(update).find(([name]) => name !== 'update_id');
          if (!entry) continue;
          const [kind, data] = entry as [string, any];
          const message = ['message', 'edited_message', 'channel_post', 'edited_channel_post', 'business_message', 'edited_business_message'].includes(kind)
            ? data
            : data.message;
          const chat = message?.chat ?? data.chat;
          rememberChat(chat);
          const actor = data.from ?? data.user ?? message?.from;
          const text = String(message?.text ?? message?.caption ?? data.data ?? data.query ?? `[${kind}]`);
          const thread = message?.message_thread_id ?? message?.direct_messages_topic?.topic_id;
          const type = thread !== undefined ? 'thread' : chat?.type === 'private' ? 'private' : chat?.type === 'channel' ? 'channel' : 'group';
          const own =
            String(actor?.id) === accountId
            || !!(chat && message?.message_id !== undefined && readState<boolean>(`sent:${chat.id}:${message.message_id}`, false));
          const entities = message?.entities?.length ? message.entities : (message?.caption_entities ?? []);
          const addressed =
            !own
            && (chat?.type === 'private'
              || kind === 'callback_query'
              || kind === 'inline_query'
              || String(message?.reply_to_message?.from?.id) === accountId
              || entities.some(
                (entity: any) =>
                  (entity.type === 'text_mention' && String(entity.user?.id) === accountId)
                  || (entity.type === 'mention' && username && text.slice(entity.offset, entity.offset + entity.length).toLowerCase() === `@${username.toLowerCase()}`),
              ));
          const isMessage = Boolean(message && !data.message);
          const conversationName = typeof chat?.title === 'string' && chat.title ? chat.title : undefined;
          ctx.publish({
            key: `update:${update.update_id}`,
            kind: isMessage ? 'message' : `notice:${kind}`,
            at: Number.isFinite(message?.edit_date ?? message?.date) ? (message.edit_date ?? message.date) * 1000 : Date.now(),
            text,
            payload: update,
            ...(chat ? { conversation: { type, id: thread === undefined ? String(chat.id) : `${chat.id}/${thread}` }, ...(conversationName ? { conversationName } : {}) } : {}),
            ...(actor ? { actor: String(actor.id), actorName: [actor.first_name, actor.last_name].filter(Boolean).join(' ') || actor.username } : {}),
            ...(isMessage && message?.message_id != null ? { messageId: String(message.message_id) } : {}),
            own,
            addressed,
            attention: own || ['message_reaction', 'message_reaction_count'].includes(kind) ? 'ambient' : 'normal',
          });
        }
        if (updates.length) {
          const currentOffset = readState<number>('offset', 0) ?? 0;
          writeState('offset', Math.max(currentOffset, ...updates.map(update => update.update_id + 1)));
        }
      };

      const poll = async (signal: AbortSignal) => {
        const idleDelayMs = deps?.pollIdleDelayMs ?? 50;
        const errorDelayMs = deps?.pollErrorDelayMs ?? 1000;
        const webhookWaitDelayMs = deps?.webhookWaitDelayMs ?? 1000;
        while (!signal.aborted) {
          if (webhook) {
            await delay(webhookWaitDelayMs, undefined, { signal }).catch(() => {});
            continue;
          }
          try {
            await serial(async () => {
              if (webhook || signal.aborted || !client) return;
              pollAbort = new AbortController();
              const updates = await client.call(
                'getUpdates',
                {
                  offset: readState<number>('offset', 0) ?? 0,
                  timeout: pollTimeoutSeconds,
                  allowed_updates: allowedUpdates,
                },
                AbortSignal.any([signal, pollAbort.signal]),
              );
              persist(updates);
            });
            // Also prevents a hot loop against a local server returning empty polls immediately.
            await delay(idleDelayMs, undefined, { signal });
          } catch {
            if (!signal.aborted) {
              await delay(errorDelayMs, undefined, { signal }).catch(() => {});
            }
          }
        }
      };

      ctx.catalog({
        version: `@grammyjs/types ${catalog.source?.version ?? TELEGRAM_CATALOG_VERSION}`,
        ...(catalog.source ? { source: catalog.source } : {}),
        actions: catalog.actions,
        staleActions: TELEGRAM_SOCIAL_ACTIONS,
        endsThoughtActions: TELEGRAM_SOCIAL_ACTIONS,
        promptNotes: ['Telegram upload objects ({"file": ...}) refer to local files on this host.'],
        conversation: (_operation, args) => {
          if (args.chat_id === undefined) return undefined;
          const target = String(args.chat_id);
          const chat = target.startsWith('@') ? (readState<string>(`alias:${target.toLowerCase()}`, target) ?? target) : target;
          const topic = args.message_thread_id ?? args.direct_messages_topic_id;
          if (topic !== undefined) return { type: 'thread', id: `${chat}/${topic}` };
          const known = readState<'private' | 'group' | 'channel'>(`chat:${chat}`);
          const type = known ?? (/^[1-9][0-9]*$/.test(chat) ? 'private' : undefined);
          return type ? { type, id: chat } : undefined;
        },
        execute: async (operation, args, signal) => {
          if (!ready || !client) throw new ActionNotDispatchedError('Telegram account has not been verified.');
          const activeClient = client;
          if (['getUpdates', 'setWebhook', 'deleteWebhook', 'close', 'logOut'].includes(operation)) {
            pollAbort?.abort();
            return serial(async () => {
              const result = await activeClient.call(operation, args, signal);
              if (operation === 'getUpdates') persist(result);
              if (operation === 'setWebhook') webhook = !!args.url;
              if (operation === 'deleteWebhook') webhook = false;
              if (operation === 'close' || operation === 'logOut') {
                ready = false;
                webhook = true;
              }
              return result;
            });
          }
          return resultChats(await activeClient.call(operation, args, signal), operation, args);
        },
      });

      ctx.encodeMedia(media =>
        media.path
          ? { file: media.path, ...(media.filename ? { filename: media.filename } : {}), contentType: media.mimeType }
          : `base64://${Buffer.from(media.data).toString('base64')}`,
      );

      ctx.display(createTelegramDisplayProjector(ctx.instanceId));
      ctx.recordFormatter(telegramChatRecordFormatter);

      ctx.images(event => {
        const activeClient = client;
        if (!activeClient || !permitsOperation(ctx.permissions, 'getFile')) return [];
        const payload = event.payload as Record<string, any>;
        const data =
          payload.message
          ?? payload.edited_message
          ?? payload.channel_post
          ?? payload.edited_channel_post
          ?? payload.business_message
          ?? payload.edited_business_message
          ?? payload.callback_query?.message;
        const photo = data?.photo?.at(-1);
        const media = photo ?? (data?.document?.mime_type?.startsWith('image/') ? data.document : undefined) ?? data?.sticker?.thumbnail;
        if (!media?.file_id) return [];
        return [{
          label: `Telegram ${photo ? 'photo' : data?.document ? 'image document' : 'sticker thumbnail'} from event ${event.id}`,
          load: signal => activeClient.image(media.file_id, signal),
        }];
      });

      // Telegram's own formats, Ogg Opus for a voice message and MP4 for a video, are ones a model takes (ADR-0029).
      ctx.media(event => {
        const activeClient = client;
        if (!activeClient || !permitsOperation(ctx.permissions, 'getFile')) return [];
        const payload = event.payload as Record<string, any>;
        const data =
          payload.message
          ?? payload.edited_message
          ?? payload.channel_post
          ?? payload.edited_channel_post
          ?? payload.business_message
          ?? payload.edited_business_message;
        const found = data?.voice
          ? { kind: 'voice' as const, file: data.voice, type: 'audio/ogg' }
          : data?.audio
            ? { kind: 'audio' as const, file: data.audio, type: 'audio/mpeg' }
            : data?.video ?? data?.video_note
              ? { kind: 'video' as const, file: data.video ?? data.video_note, type: 'video/mp4' }
              : documentKind(data?.document)
                ? { kind: documentKind(data.document)!, file: data.document, type: String(data.document.mime_type) }
                : undefined;
        if (!found?.file?.file_id) return [];
        const { kind, file, type } = found;
        return [{
          kind,
          ...(Number.isFinite(file.duration) ? { seconds: Number(file.duration) } : {}),
          ...(Number.isFinite(file.file_size) ? { bytes: Number(file.file_size) } : {}),
          load: async (maxBytes, signal) => ({
            data: await activeClient.media(file.file_id, maxBytes, signal),
            mimeType: typeof file.mime_type === 'string' && file.mime_type ? file.mime_type : type,
          }),
        }];
      });

      ctx.onStart(async () => {
        const tokenEnv = resolveTokenEnv(ctx, deps);
        const token = (ctx.credential(tokenEnv) ?? '').trim();
        if (!/^[0-9]+:[A-Za-z0-9_-]+$/.test(token)) {
          throw new Error(`Missing or invalid credential ${tokenEnv}.`);
        }
        const activeClient = new TelegramClient(apiBaseUrl, token, deps?.fetcher ?? fetch, maxFileBytes);
        client = activeClient;

        const me = await activeClient.call('getMe', {}, ctx.signal);
        if (String(me.id) !== accountId) {
          throw new Error(`Telegram account (${String(me.id ?? 'unknown')}) does not match app instance ${ctx.instanceId} (${accountId}).`);
        }
        username = String(me.username ?? '');
        const info = await activeClient.call('getWebhookInfo', {}, ctx.signal);
        webhook = !!info.url;
        ready = true;
        ctx.publish({
          key: `connection:${Date.now()}`,
          kind: 'perception_gap',
          text: webhook
            ? 'Telegram is connected, but an existing webhook owns incoming updates. Native tools are available. deleteWebhook resumes polling when reception is set to polling.'
            : 'Telegram connected. Polling resumes from the persisted update offset; updates that expired while offline cannot be recovered.',
          payload: { reception: receive, webhook },
        });
        if (receive !== 'manual') {
          ctx.background(signal => poll(signal));
        }
      });

      ctx.onDispose(() => {
        ready = false;
        pollAbort?.abort();
      });
    },
  });
}

export function createTelegramRegistration(deps?: TelegramAppDeps): BuiltinAppRegistration {
  return {
    manifest: TELEGRAM_MANIFEST,
    catalog: () => loadTelegramStaticCatalog(),
    definition: () => createTelegramApp(deps),
    directory: fileURLToPath(new URL('.', import.meta.url)),
  };
}

export default createTelegramApp();
