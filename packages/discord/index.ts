import { ActionNotDispatchedError } from '../../src/platform.js';
import type { AdapterContext, EventMedia, NativeAdapterDefinition, PluginContext, PluginDefinition } from '../../src/plugin-sdk.js';
import metadata from './plugin.json' with { type: 'json' };
import {
  DISCORD_API_VERSION,
  DISCORD_ENDS_THOUGHT_ACTIONS,
  DISCORD_FREQUENT_OPERATIONS,
  DISCORD_STALE_ACTIONS,
  discordCatalogActions,
} from './catalog.js';
import { DiscordRestClient, safeDiscordCdnUrl, validateApiBaseUrl } from './client.js';
import { discordDisplay } from './display.js';
import { DiscordGatewayClient, validateGatewayUrl } from './gateway.js';

export {
  DISCORD_API_VERSION,
  DISCORD_FREQUENT_OPERATIONS,
  DISCORD_OPERATIONS,
  discordCatalogActions,
} from './catalog.js';
export { DiscordRestClient, safeDiscordCdnUrl, validateApiBaseUrl } from './client.js';
export { DiscordGatewayClient, validateGatewayUrl } from './gateway.js';
export { discordDisplay } from './display.js';

export interface DiscordSettings {
  instance: string;
  accountId: string;
  tokenEnv: string;
  apiBaseUrl: string;
  gatewayUrl: string;
  intents: number;
  allowGuildIds: string[];
  denyTools: string[];
  maxFileBytes: number;
}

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

export interface DiscordAdapterDeps {
  fetcher?: typeof fetch;
  WebSocketImpl?: typeof WebSocket;
  log?: (level: 'info' | 'warn' | 'error', message: string) => void;
  connectTimeoutMs?: number;
  reconnectBaseDelayMs?: number;
}

export function discordAdapter(
  settings: DiscordSettings,
  readToken: () => string | undefined,
  deps: DiscordAdapterDeps = {},
): NativeAdapterDefinition {
  if (!/^[a-z][a-z0-9_]{0,23}$/.test(settings.instance)) {
    throw new Error('discord.instance must use 1–24 lowercase letters, digits, or underscores.');
  }
  if (!/^\d{1,20}$/.test(settings.accountId)) {
    throw new Error('discord.accountId must be set to the Discord bot user Snowflake ID before enabling this plugin.');
  }
  const apiBaseUrl = validateApiBaseUrl(settings.apiBaseUrl);
  const gatewayUrl = validateGatewayUrl(settings.gatewayUrl);
  const allowGuilds = new Set(settings.allowGuildIds.map(id => id.trim()).filter(Boolean));

  let context: AdapterContext | undefined;
  let client: DiscordRestClient | undefined;
  let gateway: DiscordGatewayClient | undefined;
  let ready = false;
  const channelCache = new Map<string, CachedChannel>();
  const mentionPattern = new RegExp(`<@!?${escapeRegex(settings.accountId)}>`);

  const rememberChannel = (channel: any, guildId?: string) => {
    const id = typeof channel?.id === 'string' ? channel.id : undefined;
    if (!id) return;
    const type = channelTypeFromDiscord(channel.type);
    const existing = channelCache.get(id) ?? context?.storage.get<CachedChannel>(`channel:${id}`);
    const next: CachedChannel = {
      type: type ?? existing?.type ?? (guildId || channel.guild_id ? 'channel' : 'private'),
      name: typeof channel.name === 'string' && channel.name.trim() ? channel.name.trim() : existing?.name,
      guildId: typeof (guildId ?? channel.guild_id) === 'string' ? String(guildId ?? channel.guild_id) : existing?.guildId,
    };
    channelCache.set(id, next);
    if (context && !context.signal.aborted) {
      try { context.storage.set(`channel:${id}`, next); } catch { /* ignore during shutdown */ }
    }
  };

  const getChannelInfo = (channelId: string, guildId?: unknown): CachedChannel => {
    const cached = channelCache.get(channelId) ?? context?.storage.get<CachedChannel>(`channel:${channelId}`);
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
    const resolvedGuild = typeof guildId === 'string'
      ? guildId
      : channelId
        ? (channelCache.get(channelId)?.guildId ?? context?.storage.get<CachedChannel>(`channel:${channelId}`)?.guildId)
        : undefined;
    if (!resolvedGuild) return true; // DMs are always allowed.
    return allowGuilds.has(resolvedGuild);
  };

  const markSentMessage = (channelId: string, messageId: string) => {
    if (!context || context.signal.aborted) return;
    try { context.storage.set(`sent:${channelId}:${messageId}`, true); } catch { /* ignore */ }
  };

  const wasSentByBot = (channelId: string, messageId: string): boolean => {
    if (!context) return false;
    return Boolean(context.storage.get(`sent:${channelId}:${messageId}`, false));
  };

  const handleDispatch = (eventName: string, data: any, seq: number | null) => {
    if (!context || !data || typeof data !== 'object') return;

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
      const own = authorId === settings.accountId || (messageId ? wasSentByBot(channelId, messageId) : false);
      if (own && messageId) markSentMessage(channelId, messageId);
      const content = typeof data.content === 'string' ? data.content : '';
      const mentionsSelf = (Array.isArray(data.mentions) && data.mentions.some((u: any) => String(u?.id) === settings.accountId))
        || mentionPattern.test(content);
      const refMsgId = typeof data.message_reference?.message_id === 'string' ? data.message_reference.message_id : undefined;
      const refChannelId = typeof data.message_reference?.channel_id === 'string' ? data.message_reference.channel_id : channelId;
      const repliesToSelf = String(data.referenced_message?.author?.id ?? '') === settings.accountId
        || Boolean(refMsgId && wasSentByBot(refChannelId, refMsgId));
      const addressed = !own && (info.type === 'private' || mentionsSelf || repliesToSelf);
      const parsedAt = typeof data.timestamp === 'string' ? Date.parse(data.timestamp) : NaN;
      context.publish({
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
      const own = authorId === settings.accountId || (messageId ? wasSentByBot(channelId, messageId) : false);
      const content = typeof data.content === 'string' ? data.content : '';
      const mentionsSelf = (Array.isArray(data.mentions) && data.mentions.some((u: any) => String(u?.id) === settings.accountId))
        || mentionPattern.test(content);
      const isEdit = Boolean(data.edited_timestamp);
      const addressed = !own && isEdit && Boolean(content) && (info.type === 'private' || mentionsSelf);
      const parsedAt = typeof (data.edited_timestamp ?? data.timestamp) === 'string' ? Date.parse(data.edited_timestamp ?? data.timestamp) : NaN;
      context.publish({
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
      context.publish({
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
      const own = userId === settings.accountId;
      const added = eventName === 'MESSAGE_REACTION_ADD';
      context.publish({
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
      const own = userId === settings.accountId;
      const ts = Number(data.timestamp);
      context.publish({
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

  return {
    instance: settings.instance,
    platform: 'discord',
    accountId: settings.accountId,
    version: DISCORD_API_VERSION,
    actions: discordCatalogActions,
    frequent: DISCORD_FREQUENT_OPERATIONS,
    staleActions: DISCORD_STALE_ACTIONS,
    endsThoughtActions: DISCORD_ENDS_THOUGHT_ACTIONS,
    promptNotes: [
      'Discord messages accept files: ["drawing:<uuid>"] to upload a generated gallery image, or upload objects { file, filename?, contentType?, description? } for local host files.',
      'For Discord reactions, pass a Unicode emoji directly (e.g. "🔥") or a custom guild emoji formatted as "name:id".',
    ],
    permissions: { allow: '*', deny: settings.denyTools },
    encodeMedia: media => media.path
      ? { file: media.path, ...(media.filename ? { filename: media.filename } : {}), contentType: media.mimeType }
      : { dataBase64: Buffer.from(media.data).toString('base64'), filename: media.filename ?? 'upload.bin', contentType: media.mimeType },
    conversation: (_operation, args) => {
      if (typeof args.channel_id !== 'string' || !args.channel_id) return undefined;
      const cached = channelCache.get(args.channel_id) ?? context?.storage.get<CachedChannel>(`channel:${args.channel_id}`);
      return { type: cached?.type ?? 'channel', id: args.channel_id };
    },
    display: discordDisplay,
    images: event => {
      const data = (event.payload as { d?: any } | null)?.d;
      if (!Array.isArray(data?.attachments) || !client) return [];
      const activeClient = client;
      return data.attachments
        .filter((att: any) => typeof att?.content_type === 'string' && IMAGE_MIMES.has(att.content_type.split(';')[0]!.trim().toLowerCase()) && safeDiscordCdnUrl(att.url ?? att.proxy_url))
        .slice(0, 10)
        .map((att: any, idx: number) => ({
          label: `Discord image ${idx} (${String(att.filename ?? 'image')}) from event ${event.id}`,
          load: (signal: AbortSignal) => activeClient.fetchAttachmentImage(String(att.url ?? att.proxy_url), signal),
        }));
    },
    media: event => {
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
    },
    start: async ctx => {
      const token = readToken()?.trim() ?? '';
      if (!token) throw new Error(`Missing Discord bot token credential ${settings.tokenEnv}.`);
      context = ctx;
      const restClient = new DiscordRestClient(apiBaseUrl, token, deps.fetcher, settings.maxFileBytes);
      client = restClient;

      // Verify bot identity via GET /users/@me before opening Gateway or allowing dispatch.
      const me = await restClient.call('getCurrentUser', {}, ctx.signal);
      const actualId = String(me?.id ?? '');
      if (actualId !== settings.accountId) {
        throw new Error(`Discord bot account (${actualId || 'unknown'}) does not match configured accountId (${settings.accountId}).`);
      }

      const gw = new DiscordGatewayClient({
        gatewayUrl,
        token,
        accountId: settings.accountId,
        intents: settings.intents,
        onDispatch: handleDispatch,
        onReconnect: resumed => {
          if (!resumed && context && !context.signal.aborted) {
            context.publish({
              key: `connection:reconnect:${Date.now()}`,
              kind: 'perception_gap',
              text: 'Discord gateway reconnected with a fresh session; events missed while disconnected cannot be recovered automatically.',
              payload: { resumed: false },
            });
          }
        },
        onLog: deps.log,
        WebSocketImpl: deps.WebSocketImpl,
        connectTimeoutMs: deps.connectTimeoutMs,
        reconnectBaseDelayMs: deps.reconnectBaseDelayMs,
      });
      gateway = gw;
      await gw.start(ctx.signal);
      ready = true;
      // Persist any channels cached during READY/GUILD_CREATE before ready became true.
      for (const [id, info] of channelCache) {
        try { ctx.storage.set(`channel:${id}`, info); } catch { /* ignore */ }
      }
      ctx.publish({
        key: `connection:${Date.now()}`,
        kind: 'perception_gap',
        text: 'Discord gateway connected. Real-time events arrive while online; messages sent while offline can be read with getChannelMessages if needed.',
        payload: { intents: settings.intents, username: me?.username ?? null },
      });
    },
    execute: async (operation, args, signal) => {
      if (!ready || !client) throw new ActionNotDispatchedError('Discord adapter is not connected or account identity has not been verified.');
      const result = await client.call(operation, args, signal);
      // Track channel metadata & sent message IDs from REST responses.
      if (operation === 'createMessage' && typeof args.channel_id === 'string' && typeof result?.id === 'string') {
        markSentMessage(args.channel_id, result.id);
      } else if (operation === 'getChannel' || operation === 'createDm' || operation === 'createThreadFromMessage' || operation === 'startThreadWithoutMessage' || operation === 'modifyChannel') {
        rememberChannel(result);
      } else if (operation === 'getGuildChannels' && Array.isArray(result)) {
        for (const ch of result) rememberChannel(ch, typeof args.guild_id === 'string' ? args.guild_id : undefined);
      }
      return result;
    },
    stop: async () => {
      ready = false;
      const gw = gateway;
      gateway = undefined;
      await gw?.stop();
    },
  };
}

export function setup(ctx: PluginContext) {
  const settings = ctx.settings as DiscordSettings;
  ctx.adapter(discordAdapter(settings, () => ctx.credential(settings.tokenEnv), {
    log: (level, message) => ctx.log(level, message),
  }));
}

export default { ...metadata, apiVersion: 2, setup } satisfies PluginDefinition;
