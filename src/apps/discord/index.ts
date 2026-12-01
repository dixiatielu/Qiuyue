import { fileURLToPath } from 'node:url';
import {
  ActionNotDispatchedError,
  defineApp,
  type AppContext,
  type AppDefinition,
  type AppManifest,
  type EventMedia,
} from '../../app-sdk.js';
import type { BuiltinAppRegistration } from '../../app-registry.js';
import type { Store } from '../../store.js';
import {
  DISCORD_API_VERSION,
  DISCORD_ENDS_THOUGHT_ACTIONS,
  DISCORD_FREQUENT_OPERATIONS,
  DISCORD_STALE_ACTIONS,
  loadDiscordStaticCatalog,
} from './catalog.js';
import { DiscordRestClient, safeDiscordCdnUrl, validateApiBaseUrl } from './client.js';
import { createDiscordDisplayProjector, discordDisplay, discordDisplayProjector } from './display.js';
import { DiscordGatewayClient, validateGatewayUrl } from './gateway.js';
import { discordChatRecordFormatter } from './record.js';

export {
  DISCORD_API_VERSION,
  DISCORD_CATALOG_SOURCE,
  DISCORD_ENDS_THOUGHT_ACTIONS,
  DISCORD_FREQUENT_OPERATIONS,
  DISCORD_OPERATION_MAP,
  DISCORD_OPERATIONS,
  DISCORD_STALE_ACTIONS,
  discordCatalogActions,
  loadDiscordStaticCatalog,
} from './catalog.js';
export { DiscordRestClient, safeDiscordCdnUrl, validateApiBaseUrl } from './client.js';
export { DiscordGatewayClient, validateGatewayUrl } from './gateway.js';
export { createDiscordDisplayProjector, discordDisplay, discordDisplayProjector } from './display.js';
export { discordChatRecordFormatter } from './record.js';

export interface DiscordSettings {
  apiBaseUrl: string;
  gatewayUrl: string;
  intents: number;
  allowGuildIds: string[];
  maxFileBytes: number;
}

export interface DiscordAppDeps {
  readonly fetcher?: typeof fetch;
  readonly WebSocketImpl?: typeof WebSocket;
  readonly connectTimeoutMs?: number;
  readonly reconnectBaseDelayMs?: number;
  /** Optional Store reference for legacy `adapter:discord:<accountId>:*` state fallback after migration. */
  readonly store?: Store;
  /** Optional default token env override (used when AppContext.tokenEnv is absent in standalone tests). */
  readonly tokenEnv?: string;
  /** Optional per-instance token env resolver (used when AppContext.tokenEnv is absent in standalone tests). */
  readonly tokenEnvFor?: (instanceId: string) => string | undefined;
}

export const DISCORD_MANIFEST: AppManifest = {
  id: 'discord',
  apiVersion: 3,
  name: 'Discord',
  version: '1.0.0',
  description: 'Connect a Discord Bot via Gateway v10 and REST API v10.',
  category: 'chat',
  apiVersionLabel: DISCORD_API_VERSION,
  contextVersion: '1',
  catalogFile: 'catalog.json',
  defaultEnabled: false,
  traits: {
    multiInstance: true,
    reload: 'restart',
    essential: true,
    account: {
      platform: 'discord',
      accountIdPattern: '^[1-9][0-9]{16,20}$',
      required: true,
      defaultTokenEnv: 'DISCORD_BOT_TOKEN',
    },
  },
  defaults: {
    apiBaseUrl: 'https://discord.com/api/v10',
    gatewayUrl: 'wss://gateway.discord.gg/?v=10&encoding=json',
    intents: 65025,
    allowGuildIds: [],
    maxFileBytes: 25_000_000,
  },
  configSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      apiBaseUrl: {
        type: 'string',
        minLength: 1,
        title: 'API Base URL',
        description: 'Discord REST API v10 base URL (defaults to https://discord.com/api/v10).',
      },
      gatewayUrl: {
        type: 'string',
        minLength: 1,
        title: 'Gateway URL',
        description: 'Discord Gateway v10 WebSocket URL (defaults to wss://gateway.discord.gg/?v=10&encoding=json).',
      },
      intents: {
        type: 'integer',
        minimum: 0,
        maximum: 131071,
        title: 'Gateway Intents',
        description: 'Gateway intents bitmask (default 65025: GUILDS + messages/reactions/typing + MESSAGE_CONTENT).',
      },
      allowGuildIds: {
        type: 'array',
        items: { type: 'string', pattern: '^\\d{1,20}$' },
        title: 'Allowed Guild IDs',
        description: 'Optional list of guild Snowflake IDs to observe; empty allows all guilds (DMs are always allowed).',
      },
      maxFileBytes: {
        type: 'integer',
        minimum: 1,
        maximum: 104_857_600,
        title: 'Max File Bytes',
        description: 'Maximum upload size in bytes for a single attachment.',
      },
    },
  },
};

interface CachedChannel {
  type: 'private' | 'group' | 'channel' | 'thread';
  name?: string;
  guildId?: string;
}

const IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const THREAD_CHANNEL_TYPES = new Set([10, 11, 12]);
const MESSAGE_FLAG_VOICE = 1 << 13;

function channelTypeFromDiscord(rawType: unknown): CachedChannel['type'] | undefined {
  if (typeof rawType !== 'number') return undefined;
  if (rawType === 1) return 'private';
  if (rawType === 3) return 'group';
  if (THREAD_CHANNEL_TYPES.has(rawType)) return 'thread';
  return 'channel';
}

function actorDisplayName(user: any, member?: any): string | undefined {
  const nick = typeof member?.nick === 'string' && member.nick.trim() ? member.nick.trim() : undefined;
  const globalName = typeof user?.global_name === 'string' && user.global_name.trim() ? user.global_name.trim() : undefined;
  const username = typeof user?.username === 'string' && user.username.trim() ? user.username.trim() : undefined;
  return nick ?? globalName ?? username;
}

function messageSummaryText(data: any): string {
  const content = typeof data?.content === 'string' ? data.content.trim() : '';
  const extras: string[] = [];
  if (Array.isArray(data?.attachments)) {
    for (const att of data.attachments.slice(0, 5)) {
      const type = typeof att?.content_type === 'string' ? att.content_type.toLowerCase() : '';
      const name = typeof att?.filename === 'string' ? att.filename : 'file';
      if (type.startsWith('image/')) extras.push(`[image: ${name}]`);
      else if (type.startsWith('audio/')) extras.push(`[audio: ${name}]`);
      else if (type.startsWith('video/')) extras.push(`[video: ${name}]`);
      else extras.push(`[file: ${name}]`);
    }
  }
  if (Array.isArray(data?.sticker_items)) {
    for (const sticker of data.sticker_items.slice(0, 3)) {
      extras.push(`[sticker: ${String(sticker?.name ?? 'sticker')}]`);
    }
  }
  if (!content && Array.isArray(data?.embeds) && data.embeds.length) {
    const first = data.embeds[0];
    const title = [first?.title, first?.description].filter(Boolean).join(' — ');
    extras.push(title ? `[embed: ${String(title).slice(0, 200)}]` : '[embed]');
  }
  const combined = [content, ...extras].filter(Boolean).join(' ');
  return combined || '[message]';
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function resolveTokenEnv(ctx: AppContext, deps?: DiscordAppDeps): string {
  const ctxTokenEnv = (ctx as { tokenEnv?: string }).tokenEnv;
  return ctxTokenEnv
    ?? deps?.tokenEnvFor?.(ctx.instanceId)
    ?? deps?.tokenEnv
    ?? DISCORD_MANIFEST.traits!.account!.defaultTokenEnv!;
}

export function createDiscordApp(deps?: DiscordAppDeps): AppDefinition {
  return defineApp({
    ...DISCORD_MANIFEST,
    setup(ctx: AppContext) {
      const account = ctx.account;
      if (!account || account.platform !== 'discord' || !account.accountId) {
        throw new Error(`Discord app instance "${ctx.instanceId}" requires a bound discord accountId (Snowflake).`);
      }
      const accountId = account.accountId;

      const rawApiBaseUrl = typeof ctx.settings.apiBaseUrl === 'string' && ctx.settings.apiBaseUrl.trim()
        ? ctx.settings.apiBaseUrl.trim()
        : String(DISCORD_MANIFEST.defaults!.apiBaseUrl);
      const rawGatewayUrl = typeof ctx.settings.gatewayUrl === 'string' && ctx.settings.gatewayUrl.trim()
        ? ctx.settings.gatewayUrl.trim()
        : String(DISCORD_MANIFEST.defaults!.gatewayUrl);
      const apiBaseUrl = validateApiBaseUrl(rawApiBaseUrl);
      const gatewayUrl = validateGatewayUrl(rawGatewayUrl);
      const intents =
        typeof ctx.settings.intents === 'number' && Number.isSafeInteger(ctx.settings.intents) && ctx.settings.intents >= 0
          ? ctx.settings.intents
          : Number(DISCORD_MANIFEST.defaults!.intents);
      const allowGuilds = new Set(
        Array.isArray(ctx.settings.allowGuildIds)
          ? ctx.settings.allowGuildIds.map((id: unknown) => String(id).trim()).filter(Boolean)
          : [],
      );
      const maxFileBytes =
        typeof ctx.settings.maxFileBytes === 'number' && Number.isSafeInteger(ctx.settings.maxFileBytes) && ctx.settings.maxFileBytes > 0
          ? ctx.settings.maxFileBytes
          : Number(DISCORD_MANIFEST.defaults!.maxFileBytes);

      const staticCatalog = loadDiscordStaticCatalog();
      let client: DiscordRestClient | undefined;
      let gateway: DiscordGatewayClient | undefined;
      let ready = false;
      const channelCache = new Map<string, CachedChannel>();
      const mentionPattern = new RegExp(`<@!?${escapeRegex(accountId)}>`);

      const legacyPrefix = `adapter:discord:${accountId}:`;
      const readState = <T>(key: string, fallback?: T): T | undefined => {
        if (!ctx.signal.aborted) {
          try {
            const direct = ctx.storage.get<T>(key);
            if (direct !== undefined) return direct;
          } catch {
            /* fall through */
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

      const rememberChannel = (channel: any, guildId?: string) => {
        const id = typeof channel?.id === 'string' ? channel.id : undefined;
        if (!id) return;
        const type = channelTypeFromDiscord(channel.type);
        const existing = channelCache.get(id) ?? readState<CachedChannel>(`channel:${id}`);
        const next: CachedChannel = {
          type: type ?? existing?.type ?? (guildId || channel.guild_id ? 'channel' : 'private'),
          name: typeof channel.name === 'string' && channel.name.trim() ? channel.name.trim() : existing?.name,
          guildId: typeof (guildId ?? channel.guild_id) === 'string' ? String(guildId ?? channel.guild_id) : existing?.guildId,
        };
        channelCache.set(id, next);
        writeState(`channel:${id}`, next);
      };

      const getChannelInfo = (channelId: string, guildId?: unknown): CachedChannel => {
        const cached = channelCache.get(channelId) ?? readState<CachedChannel>(`channel:${channelId}`);
        if (cached) {
          channelCache.set(channelId, cached);
          return cached;
        }
        return {
          type: guildId ? 'channel' : 'private',
          ...(typeof guildId === 'string' ? { guildId } : {}),
        };
      };

      const guildAllowed = (guildId: unknown, channelId?: string): boolean => {
        if (!allowGuilds.size) return true;
        const resolvedGuild =
          typeof guildId === 'string'
            ? guildId
            : channelId
              ? (channelCache.get(channelId)?.guildId ?? readState<CachedChannel>(`channel:${channelId}`)?.guildId)
              : undefined;
        if (!resolvedGuild) return true; // DMs are always allowed.
        return allowGuilds.has(resolvedGuild);
      };

      const markSentMessage = (channelId: string, messageId: string) => {
        writeState(`sent:${channelId}:${messageId}`, true);
      };

      const wasSentByBot = (channelId: string, messageId: string): boolean =>
        Boolean(readState<boolean>(`sent:${channelId}:${messageId}`, false));

      const handleDispatch = (eventName: string, data: any, seq: number | null) => {
        if (ctx.signal.aborted || !data || typeof data !== 'object') return;

        if (eventName === 'GUILD_CREATE') {
          const guildId = typeof data.id === 'string' ? data.id : undefined;
          for (const ch of Array.isArray(data.channels) ? data.channels : []) rememberChannel(ch, guildId);
          for (const th of Array.isArray(data.threads) ? data.threads : []) rememberChannel(th, guildId);
          return;
        }
        if (eventName === 'CHANNEL_CREATE' || eventName === 'CHANNEL_UPDATE' || eventName === 'THREAD_CREATE' || eventName === 'THREAD_UPDATE') {
          rememberChannel(data, typeof data.guild_id === 'string' ? data.guild_id : undefined);
          return;
        }
        if (eventName === 'READY' || eventName === 'RESUMED') return;

        const channelId = typeof data.channel_id === 'string' ? data.channel_id : undefined;
        if (!channelId || !guildAllowed(data.guild_id, channelId)) return;

        const info = getChannelInfo(channelId, data.guild_id);
        const conversation = { type: info.type, id: channelId };
        const conversationName = info.name;

        if (eventName === 'MESSAGE_CREATE') {
          const messageId = typeof data.id === 'string' ? data.id : undefined;
          const authorId = typeof data.author?.id === 'string' ? data.author.id : undefined;
          const own = authorId === accountId || (messageId ? wasSentByBot(channelId, messageId) : false);
          if (own && messageId) markSentMessage(channelId, messageId);
          const content = typeof data.content === 'string' ? data.content : '';
          const mentionsSelf =
            (Array.isArray(data.mentions) && data.mentions.some((u: any) => String(u?.id) === accountId))
            || mentionPattern.test(content);
          const refMsgId = typeof data.message_reference?.message_id === 'string' ? data.message_reference.message_id : undefined;
          const refChannelId = typeof data.message_reference?.channel_id === 'string' ? data.message_reference.channel_id : channelId;
          const repliesToSelf =
            String(data.referenced_message?.author?.id ?? '') === accountId
            || Boolean(refMsgId && wasSentByBot(refChannelId, refMsgId));
          const addressed = !own && (info.type === 'private' || mentionsSelf || repliesToSelf);
          const parsedAt = typeof data.timestamp === 'string' ? Date.parse(data.timestamp) : NaN;
          ctx.publish({
            key: `msg:${messageId ?? `${channelId}:${Date.now()}:${seq ?? 0}`}`,
            kind: 'message',
            at: Number.isFinite(parsedAt) ? parsedAt : Date.now(),
            text: messageSummaryText(data),
            payload: { t: eventName, d: data },
            conversation,
            ...(conversationName ? { conversationName } : {}),
            ...(authorId ? { actor: authorId, actorName: actorDisplayName(data.author, data.member) } : {}),
            ...(messageId ? { messageId } : {}),
            own,
            addressed,
            attention: own ? 'ambient' : 'normal',
          });
          return;
        }

        if (eventName === 'MESSAGE_UPDATE') {
          const messageId = typeof data.id === 'string' ? data.id : undefined;
          const authorId = typeof data.author?.id === 'string' ? data.author.id : undefined;
          const own = authorId === accountId || (messageId ? wasSentByBot(channelId, messageId) : false);
          const content = typeof data.content === 'string' ? data.content : '';
          const mentionsSelf =
            (Array.isArray(data.mentions) && data.mentions.some((u: any) => String(u?.id) === accountId))
            || mentionPattern.test(content);
          const isEdit = Boolean(data.edited_timestamp);
          const addressed = !own && isEdit && Boolean(content) && (info.type === 'private' || mentionsSelf);
          const parsedAt = typeof (data.edited_timestamp ?? data.timestamp) === 'string' ? Date.parse(data.edited_timestamp ?? data.timestamp) : NaN;
          ctx.publish({
            key: `msg_edit:${messageId ?? channelId}:${data.edited_timestamp ?? seq ?? Date.now()}`,
            kind: 'notice:message_update',
            at: Number.isFinite(parsedAt) ? parsedAt : Date.now(),
            text: content ? `[edited] ${content}` : '[message updated]',
            payload: { t: eventName, d: data },
            conversation,
            ...(conversationName ? { conversationName } : {}),
            ...(authorId ? { actor: authorId, actorName: actorDisplayName(data.author, data.member) } : {}),
            ...(messageId ? { messageId } : {}),
            own,
            addressed,
            attention: own || !isEdit ? 'ambient' : 'normal',
          });
          return;
        }

        if (eventName === 'MESSAGE_DELETE') {
          const messageId = typeof data.id === 'string' ? data.id : undefined;
          ctx.publish({
            key: `msg_del:${channelId}:${messageId ?? seq ?? Date.now()}`,
            kind: 'notice:message_delete',
            text: `[message ${messageId ?? 'unknown'} deleted]`,
            payload: { t: eventName, d: data },
            conversation,
            ...(conversationName ? { conversationName } : {}),
            ...(messageId ? { messageId } : {}),
            own: false,
            addressed: false,
            attention: 'ambient',
          });
          return;
        }

        if (eventName === 'MESSAGE_REACTION_ADD' || eventName === 'MESSAGE_REACTION_REMOVE') {
          const userId = typeof data.user_id === 'string' ? data.user_id : undefined;
          const messageId = typeof data.message_id === 'string' ? data.message_id : undefined;
          const emojiName = typeof data.emoji?.name === 'string' ? data.emoji.name : 'reaction';
          const emojiId = typeof data.emoji?.id === 'string' ? data.emoji.id : '';
          const emojiLabel = emojiId ? `:${emojiName}:` : emojiName;
          const own = userId === accountId;
          const added = eventName === 'MESSAGE_REACTION_ADD';
          ctx.publish({
            key: `react:${added ? 'add' : 'rem'}:${channelId}:${messageId ?? '0'}:${userId ?? '0'}:${emojiId || emojiName}:${seq ?? Date.now()}`,
            kind: added ? 'notice:reaction_add' : 'notice:reaction_remove',
            text: `${added ? 'reacted' : 'removed reaction'} ${emojiLabel} on message ${messageId ?? ''}`.trim(),
            payload: { t: eventName, d: data },
            conversation,
            ...(conversationName ? { conversationName } : {}),
            ...(userId ? { actor: userId, actorName: actorDisplayName(data.member?.user, data.member) } : {}),
            own,
            addressed: false,
            attention: 'ambient',
          });
          return;
        }

        if (eventName === 'TYPING_START') {
          const userId = typeof data.user_id === 'string' ? data.user_id : undefined;
          const own = userId === accountId;
          const ts = Number(data.timestamp);
          ctx.publish({
            key: `typing:${channelId}:${userId ?? '0'}:${Number.isFinite(ts) ? ts : Date.now()}`,
            kind: 'notice:typing',
            at: Number.isFinite(ts) ? ts * 1000 : Date.now(),
            text: 'is typing...',
            payload: { t: eventName, d: data },
            conversation,
            ...(conversationName ? { conversationName } : {}),
            ...(userId ? { actor: userId, actorName: actorDisplayName(data.member?.user, data.member) } : {}),
            own,
            addressed: false,
            attention: 'ambient',
            ephemeral: true,
          });
        }
      };

      ctx.catalog({
        version: DISCORD_API_VERSION,
        ...(staticCatalog.source ? { source: staticCatalog.source } : {}),
        actions: staticCatalog.actions,
        frequent: staticCatalog.frequent ?? DISCORD_FREQUENT_OPERATIONS,
        staleActions: DISCORD_STALE_ACTIONS,
        endsThoughtActions: DISCORD_ENDS_THOUGHT_ACTIONS,
        promptNotes: [
          'Discord messages accept files: ["drawing:<uuid>"] to upload a generated gallery image, or upload objects { file, filename?, contentType?, description? } for local host files.',
          'For Discord reactions, pass a Unicode emoji directly (e.g. "🔥") or a custom guild emoji formatted as "name:id".',
        ],
        conversation: (_operation, args) => {
          if (typeof args.channel_id !== 'string' || !args.channel_id) return undefined;
          const cached = channelCache.get(args.channel_id) ?? readState<CachedChannel>(`channel:${args.channel_id}`);
          return { type: cached?.type ?? 'channel', id: args.channel_id };
        },
        execute: async (operation, args, signal) => {
          if (!ready || !client) {
            throw new ActionNotDispatchedError('Discord app is not connected or account identity has not been verified.');
          }
          const result = await client.call(operation, args, signal);
          if (operation === 'createMessage' && typeof args.channel_id === 'string' && typeof result?.id === 'string') {
            markSentMessage(args.channel_id, result.id);
          } else if (
            operation === 'getChannel'
            || operation === 'createDm'
            || operation === 'createThreadFromMessage'
            || operation === 'startThreadWithoutMessage'
            || operation === 'modifyChannel'
          ) {
            rememberChannel(result);
          } else if (operation === 'getGuildChannels' && Array.isArray(result)) {
            for (const ch of result) rememberChannel(ch, typeof args.guild_id === 'string' ? args.guild_id : undefined);
          }
          return result;
        },
      });

      ctx.encodeMedia(media =>
        media.path
          ? { file: media.path, ...(media.filename ? { filename: media.filename } : {}), contentType: media.mimeType }
          : { dataBase64: Buffer.from(media.data).toString('base64'), filename: media.filename ?? 'upload.bin', contentType: media.mimeType },
      );

      ctx.display(createDiscordDisplayProjector(ctx.instanceId));
      ctx.recordFormatter(discordChatRecordFormatter);

      ctx.images(event => {
        const activeClient = client;
        const data = (event.payload as { d?: any } | null)?.d;
        if (!Array.isArray(data?.attachments) || !activeClient) return [];
        return data.attachments
          .filter(
            (att: any) =>
              typeof att?.content_type === 'string'
              && IMAGE_MIMES.has(att.content_type.split(';')[0]!.trim().toLowerCase())
              && safeDiscordCdnUrl(att.url ?? att.proxy_url),
          )
          .slice(0, 10)
          .map((att: any, idx: number) => ({
            label: `Discord image ${idx} (${String(att.filename ?? 'image')}) from event ${event.id}`,
            load: (signal: AbortSignal) => activeClient.fetchAttachmentImage(String(att.url ?? att.proxy_url), signal),
          }));
      });

      ctx.media(event => {
        const data = (event.payload as { d?: any } | null)?.d;
        if (!Array.isArray(data?.attachments)) return [];
        const isVoiceMessage = typeof data.flags === 'number' && Boolean(data.flags & MESSAGE_FLAG_VOICE);
        const items: EventMedia[] = [];
        for (const att of data.attachments.slice(0, 10)) {
          const rawType = typeof att?.content_type === 'string' ? att.content_type.split(';')[0]!.trim().toLowerCase() : '';
          const safeUrl = safeDiscordCdnUrl(att?.url ?? att?.proxy_url);
          if (!safeUrl || !rawType) continue;
          let kind: EventMedia['kind'] | undefined;
          if (rawType.startsWith('audio/')) kind = isVoiceMessage ? 'voice' : 'audio';
          else if (rawType.startsWith('video/')) kind = 'video';
          else if (rawType === 'application/pdf') kind = 'document';
          if (!kind) continue;
          const seconds = Number(att.duration_secs);
          const bytes = Number(att.size);
          items.push({
            kind,
            ...(Number.isFinite(seconds) && seconds > 0 ? { seconds } : {}),
            ...(Number.isFinite(bytes) && bytes > 0 ? { bytes } : {}),
            locate: async () => ({
              url: safeUrl,
              mimeType: rawType,
              ...(Number.isFinite(seconds) && seconds > 0 ? { seconds } : {}),
              ...(Number.isFinite(bytes) && bytes > 0 ? { bytes } : {}),
            }),
          });
        }
        return items;
      });

      ctx.onStart(async () => {
        const tokenEnv = resolveTokenEnv(ctx, deps);
        const token = (ctx.credential(tokenEnv) ?? '').trim();
        if (!token) throw new Error(`Missing Discord bot token credential ${tokenEnv}.`);
        const restClient = new DiscordRestClient(apiBaseUrl, token, deps?.fetcher ?? fetch, maxFileBytes);
        client = restClient;

        // Verify bot identity via GET /users/@me before opening Gateway or allowing dispatch.
        const me = await restClient.call('getCurrentUser', {}, ctx.signal);
        const actualId = String(me?.id ?? '');
        if (actualId !== accountId) {
          throw new Error(`Discord bot account (${actualId || 'unknown'}) does not match configured accountId (${accountId}).`);
        }

        const gw = new DiscordGatewayClient({
          gatewayUrl,
          token,
          accountId,
          intents,
          onDispatch: handleDispatch,
          onReconnect: resumed => {
            if (!resumed && !ctx.signal.aborted) {
              ctx.publish({
                key: `connection:reconnect:${Date.now()}`,
                kind: 'perception_gap',
                text: 'Discord gateway reconnected with a fresh session; events missed while disconnected cannot be recovered automatically.',
                payload: { resumed: false },
              });
            }
          },
          onLog: (level, message) => ctx.log(level, message),
          WebSocketImpl: deps?.WebSocketImpl,
          connectTimeoutMs: deps?.connectTimeoutMs,
          reconnectBaseDelayMs: deps?.reconnectBaseDelayMs,
        });
        gateway = gw;
        await gw.start(ctx.signal);
        ready = true;
        // Persist any channels cached during READY/GUILD_CREATE before ready became true.
        for (const [id, info] of channelCache) {
          writeState(`channel:${id}`, info);
        }
        ctx.publish({
          key: `connection:${Date.now()}`,
          kind: 'perception_gap',
          text: 'Discord gateway connected. Real-time events arrive while online; messages sent while offline can be read with getChannelMessages if needed.',
          payload: { intents, username: me?.username ?? null },
        });
        // Track gateway lifetime through host background runner so shutdown drains the socket deterministically.
        ctx.background(
          signal =>
            new Promise<void>(resolve => {
              const finish = () => {
                void gw.stop().finally(resolve);
              };
              if (signal.aborted) {
                finish();
                return;
              }
              signal.addEventListener('abort', finish, { once: true });
            }),
        );
      });

      ctx.onDispose(async () => {
        ready = false;
        const gw = gateway;
        gateway = undefined;
        await gw?.stop();
      });
    },
  });
}

export function createDiscordRegistration(deps?: DiscordAppDeps): BuiltinAppRegistration {
  return {
    manifest: DISCORD_MANIFEST,
    catalog: () => loadDiscordStaticCatalog(),
    definition: () => createDiscordApp(deps),
    directory: fileURLToPath(new URL('.', import.meta.url)),
  };
}

export default createDiscordApp();
