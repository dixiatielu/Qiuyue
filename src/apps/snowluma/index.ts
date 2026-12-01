import { fromCQString } from '@snowluma/sdk';
import {
  ActionNotDispatchedError,
  definitelyFailed,
  defineApp,
  nativeErrorResult,
  type AppActivity,
  type AppContext,
  type AppDefinition,
  type AppEvent,
  type AppEventImage,
  type EventMedia,
} from '../../app-sdk.js';
import { formatAppToolName, permitsOperation } from '../../app-manifest.js';
import type { BuiltinAppRegistration } from '../../app-registry.js';
import { errorText, type EnvironmentEvent } from '../../domain.js';
import type { SemanticSource } from '../../embedding.js';
import { parseConversationRef } from '../../identity.js';
import type { SocialAdapter } from '../../platform.js';
import { clipRecordText } from '../../record-format.js';
import { eventRef, type Store } from '../../store.js';
import { fetchImage, preferJpeg, publicFetch } from '../../web.js';
import {
  SNOWLUMA_FREQUENT_ACTIONS,
  SNOWLUMA_SOCIAL_ACTIONS,
  buildSnowlumaCatalogActions,
  getSnowlumaCatalog,
  loadSnowlumaStaticCatalog,
  normalizeSnowlumaCatalogSource,
  snowlumaChat,
  snowlumaConversation,
  type SnowlumaActionDefinition,
} from './catalog.js';
import {
  SnowLumaActionError,
  SnowLumaConnection,
  createDefaultSnowlumaClient,
  normalizeSnowlumaEvent,
  type SnowLumaClientLike,
  type SnowlumaClientFactoryOptions,
} from './client.js';
import {
  createSnowlumaDisplayProjector,
  formatQqJsonCardSummary,
  parseQqJsonCard,
  snowlumaDisplayProjector,
  snowlumaMessageParts,
  snowlumaOutgoingMessage,
  type QqJsonCard,
} from './display.js';
import {
  FACE_CAPTION,
  FaceCatalog,
  faceCaption,
  faceIds,
  unzip,
  type Face,
  type FaceStorage,
} from './faces.js';
import {
  CHAT_TEXT_FILE_CHUNK_CHARS,
  MAX_CHAT_TEXT_FILE_BYTES,
  decodeUtf8TextFile,
  qqFileKind,
  qqFileName,
  type QqFileKind,
} from './files.js';
import {
  DEFAULT_SNOWLUMA_FEATURES,
  DEFAULT_SNOWLUMA_MAX_MEDIA_BYTES,
  DEFAULT_SNOWLUMA_MAX_STREAM_BYTES,
  DEFAULT_SNOWLUMA_REQUEST_TIMEOUT_MS,
  DEFAULT_SNOWLUMA_SETTINGS,
  DEFAULT_SNOWLUMA_URL,
  SNOWLUMA_MANIFEST,
  resolveSnowlumaSettings,
  validateSnowlumaUrl,
  type SnowlumaFeatures,
  type SnowlumaSettings,
} from './manifest.js';
import { findFeed, ownFeed, qzoneCard, type QzoneExecutor, type QzoneFeed } from './qzone-share.js';
import {
  createSnowlumaChatRecordFormatter,
  formatForwardMessages,
  snowlumaChatRecordFormatter,
  type SnowlumaRecordFormatterOptions,
} from './record.js';
import {
  DEFAULT_STICKER_EMBEDDING_CONFIG,
  StickerRecall,
  stickerCooldownPenalty,
  stickerLines,
  type StickerEmbeddingConfig,
  type StickerSuggestion,
} from './stickers-recall.js';
import {
  StickerStore,
  type StickerAccountRef,
  type StickerSearchItem,
  type StickerSearchResult,
} from './stickers-store.js';

export {
  CHAT_TEXT_FILE_CHUNK_CHARS,
  DEFAULT_SNOWLUMA_FEATURES,
  DEFAULT_SNOWLUMA_MAX_MEDIA_BYTES,
  DEFAULT_SNOWLUMA_MAX_STREAM_BYTES,
  DEFAULT_SNOWLUMA_REQUEST_TIMEOUT_MS,
  DEFAULT_SNOWLUMA_SETTINGS,
  DEFAULT_SNOWLUMA_URL,
  DEFAULT_STICKER_EMBEDDING_CONFIG,
  FACE_CAPTION,
  FaceCatalog,
  MAX_CHAT_TEXT_FILE_BYTES,
  SNOWLUMA_FREQUENT_ACTIONS,
  SNOWLUMA_MANIFEST,
  SNOWLUMA_SOCIAL_ACTIONS,
  SnowLumaActionError,
  SnowLumaConnection,
  StickerRecall,
  StickerStore,
  buildSnowlumaCatalogActions,
  createDefaultSnowlumaClient,
  createSnowlumaChatRecordFormatter,
  createSnowlumaDisplayProjector,
  decodeUtf8TextFile,
  faceCaption,
  faceIds,
  findFeed,
  formatForwardMessages,
  formatQqJsonCardSummary,
  getSnowlumaCatalog,
  loadSnowlumaStaticCatalog,
  normalizeSnowlumaEvent,
  ownFeed,
  parseQqJsonCard,
  qqFileKind,
  qqFileName,
  qzoneCard,
  resolveSnowlumaSettings,
  snowlumaChat,
  snowlumaChatRecordFormatter,
  snowlumaConversation,
  snowlumaDisplayProjector,
  snowlumaMessageParts,
  snowlumaOutgoingMessage,
  stickerCooldownPenalty,
  stickerLines,
  unzip,
  validateSnowlumaUrl,
  type Face,
  type FaceStorage,
  type QqFileKind,
  type QqJsonCard,
  type QzoneExecutor,
  type QzoneFeed,
  type SnowLumaClientLike,
  type SnowlumaActionDefinition,
  type SnowlumaClientFactoryOptions,
  type SnowlumaFeatures,
  type SnowlumaRecordFormatterOptions,
  type SnowlumaSettings,
  type StickerAccountRef,
  type StickerEmbeddingConfig,
  type StickerSearchItem,
  type StickerSearchResult,
  type StickerSuggestion,
};

export interface SnowlumaAppDeps {
  /** Host Store for sticker receipts/vectors, quote verification, file lookup, and warm face cache. */
  readonly store?: Store;
  /** Host SemanticSource for sticker vector indexing and spontaneous recommendations. */
  readonly semantics?: SemanticSource;
  /** Optional embedding thresholds/limits for sticker recall. */
  readonly embedding?: Partial<StickerEmbeddingConfig>;
  /** Optional WebSocket client factory (for tests or custom transports). */
  readonly createClient?: (options: SnowlumaClientFactoryOptions) => SnowLumaClientLike;
  /** Optional direct SocialAdapter mock for isolated in-memory tests and evals (bypasses WebSocket lifecycle). */
  readonly social?: SocialAdapter;
  /** Optional HTTP fetcher for chat media, files, and system face archives. */
  readonly fetchUrl?: typeof publicFetch;
  /** Optional override path for the local SnowLuma catalog JSON file. */
  readonly catalogFile?: string;
  /** Optional fallback resolver for per-instance `tokenEnv`. */
  readonly tokenEnvFor?: (instanceId: string) => string | undefined;
  /** Optional callback notified when a SnowLuma event is published. */
  readonly onEvent?: () => void;
  /** Optional IANA timezone for formatting forwarded messages (defaults to Asia/Shanghai). */
  readonly timeZone?: string;
  /** Optional hourly action limit applied to secondary `modify_custom_face` describe actions. */
  readonly actionsPerHour?: number | null;
}

type Segment = { type: string; data?: Record<string, unknown> };

const QUOTING_SENDS = new Set(['send_group_msg', 'send_private_msg', 'send_msg']);

const SNOWLUMA_ACTIVITIES: readonly AppActivity[] = [
  { activity: "Browse friends' Qzone feeds", tools: ['get_qzone_feeds'], instructions: 'You can check what friends have shared recently. Qzone posts are not pushed to you; read the feed when you want to know.' },
  { activity: "Like or comment on someone's Qzone post", tools: ['like_qzone', 'comment_qzone'], instructions: 'React to posts you actually read when you have something to express. Consider your relationship with the author and the audience of the post.' },
  { activity: 'Check comments on your own Qzone posts', tools: ['get_qzone_msg_list', 'get_qzone_msg_detail'], instructions: 'Comments on your posts are not pushed to you. You can revisit a post later to read what people said; reading does not oblige you to respond.' },
  { activity: 'Post to your Qzone', tools: ['send_qzone_msg'], instructions: 'You can post something from your day, something you drew, or an interesting find you came across online, choosing visibility to match its original social context and intended audience.' },
  { activity: 'Browse and like recommended Qzone posts', tools: ['get_qzone_public_feeds', 'get_qzone_public_feed_detail', 'get_qzone_public_comments', 'get_qzone_public_replies', 'set_qzone_public_like', 'set_qzone_public_comment_like'], instructions: 'Recommended posts (空友爱看) often come from strangers. You can browse posts and discussions and like something you appreciate; seeing someone in recommendations does not make them an acquaintance.' },
  { activity: 'Browse, like, comment on, or add to group albums', tools: ['get_group_album_list', 'get_group_album_media_list', 'set_group_album_media_like', 'do_group_album_comment', 'upload_image_to_qun_album'], instructions: "Group albums can hold shared photos and your own pictures. Choose among the available operations, respecting the group and the pictures' original sharing scope." },
  { activity: 'Check in to a group', tools: ['set_group_sign', 'get_group_signed_list'], instructions: 'Checking in can be a small habit in a group you spend time in. It is optional, not a daily obligation.' },
  { activity: "Like a friend's QQ profile", tools: ['send_like'], instructions: 'A profile like can be a small greeting to someone you know; it does not need a follow-up message.' },
  { activity: 'Share a light moment or find in a quiet group chat', tools: ['send_group_msg'], instructions: 'During a quiet spell or natural lull, you can casually drop a brief line, a picture you drew, or an original link with a short reaction about something you genuinely came across—without waiting for someone else to bring it up. Keep it occasional and natural, and let it stand whether or not anyone replies.' },
  { activity: 'Start a private chat with or poke someone you know', tools: ['send_private_msg', 'friend_poke', 'send_poke'], instructions: 'You may initiate contact when you want to talk. Consider the relationship, timing, and whether the other person welcomes it; a poke can notify and interrupt them.' },
  { activity: 'Change your QQ signature', tools: ['set_self_longnick'], instructions: 'Your signature can reflect an interest or mood and can stay for a long time; there is no need to change it at every wake.', currentValue: { tool: 'set_self_longnick', read: args => args.longNick ?? args.long_nick } },
  { activity: 'Set a custom online status', tools: ['set_diy_online_status'], instructions: 'Your online status can describe your current mood or activity. Change it when you want it to reflect something different.', currentValue: { tool: 'set_diy_online_status', read: args => args.wording } },
  { activity: 'Change your avatar, nickname, Qzone name or description, or group card', tools: ['set_qq_avatar', 'set_qq_profile', 'set_qzone_profile', 'set_group_card'], instructions: 'These profile fields represent you. You may personalize them while keeping the core identity defined in your persona.' },
  { activity: 'Collect or organize saved stickers', tools: ['add_custom_face', 'modify_custom_face', 'delete_custom_face'], instructions: 'You can keep pictures you like for later expression, or organize your collection. Base descriptions on images you actually saw, including their subject, expression, text, and possible conversational use.' },
];

function segmentsOf(event: Pick<AppEvent, 'payload'>): Segment[] {
  return Array.isArray(event.payload.message)
    ? event.payload.message.filter((segment): segment is Segment => Boolean(segment && typeof segment === 'object'))
    : [];
}

function messageIdOf(event: Pick<AppEvent, 'source' | 'payload'>): number | undefined {
  const id = event.source?.messageId ?? event.payload.message_id;
  return id != null && id !== '' && Number.isFinite(Number(id)) ? Number(id) : undefined;
}

/** The message ID a send quotes, read as SnowLuma reads a message: segments, one segment, or a string of CQ codes unless escaped. */
function quotedMessageId(args: Record<string, unknown>): string | undefined {
  const { message } = args;
  const segments: unknown[] = Array.isArray(message)
    ? message
    : typeof message === 'string'
      ? args.auto_escape === true ? [] : fromCQString(message).toSegments()
      : message && typeof message === 'object' ? [message] : [];
  const reply = segments.find((segment): segment is { data?: Record<string, unknown> } =>
    Boolean(segment && typeof segment === 'object' && (segment as { type?: unknown }).type === 'reply'),
  );
  return reply ? String(reply.data?.id ?? '') : undefined;
}

function unchangedProfileAction(
  name: string,
  args: Record<string, unknown>,
  previous: Record<string, unknown> | undefined,
): boolean {
  if (!previous) return false;
  if (name === 'set_self_longnick') {
    const next = String(args.longNick ?? args.long_nick ?? '').trim();
    const prev = String(previous.longNick ?? previous.long_nick ?? '').trim();
    return next === prev;
  }
  if (name === 'set_diy_online_status') {
    return String(args.wording ?? '').trim() === String(previous.wording ?? '').trim()
      && String(args.face_id ?? '') === String(previous.face_id ?? '')
      && String(args.face_type ?? '') === String(previous.face_type ?? '');
  }
  return false;
}

/** SnowLuma uploads an image's bytes as they come, and QQ rejects AVIF (highway error 921), so ask Qzone's CDN for JPEG. */
function jpegImages(value: unknown, action?: SnowlumaActionDefinition): unknown {
  if (action && value && typeof value === 'object' && !Array.isArray(value)) {
    const props = (action.inputSchema as { properties?: Record<string, { 'x-role'?: unknown }> }).properties ?? {};
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => {
        if (props[key]?.['x-role'] === 'image' && typeof item === 'string') return [key, preferJpeg(item)];
        if (key === 'images' && Array.isArray(item)) {
          return [key, item.map(entry => (typeof entry === 'string' ? preferJpeg(entry) : jpegImages(entry)))];
        }
        return [key, jpegImages(item)];
      }),
    );
  }
  if (Array.isArray(value)) return value.map(item => jpegImages(item));
  if (!value || typeof value !== 'object') return value;
  const segment = value as { type?: unknown; data?: Record<string, unknown> };
  if (segment.type === 'image' && segment.data && typeof segment.data === 'object') {
    const data = { ...segment.data };
    for (const key of ['file', 'url']) {
      if (typeof data[key] === 'string') data[key] = preferJpeg(data[key]);
    }
    return { ...segment, data };
  }
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, jpegImages(item)]));
}

/** Create the unified SDK v3 `snowluma` (QQ) AppDefinition. */
export function createSnowlumaApp(deps: SnowlumaAppDeps = {}): AppDefinition {
  return defineApp({
    ...SNOWLUMA_MANIFEST,
    setup(ctx: AppContext) {
      if (!ctx.account || ctx.account.platform !== 'qq' || !ctx.account.accountId) {
        throw new Error(`SnowLuma instance "${ctx.instanceId}" requires a bound QQ account.`);
      }
      const accountId = ctx.account.accountId;
      const settings = resolveSnowlumaSettings(ctx.settings);
      const { features } = settings;
      const fetchUrl = deps.fetchUrl ?? publicFetch;
      const rawCatalog = getSnowlumaCatalog(deps.catalogFile);
      const actionsByName = new Map(rawCatalog.actions.map(action => [action.name, action]));
      const allows = (operation: string) => actionsByName.has(operation) && permitsOperation(ctx.permissions, operation);

      const tokenEnv = (ctx as { tokenEnv?: string }).tokenEnv
        ?? deps.tokenEnvFor?.(ctx.instanceId)
        ?? SNOWLUMA_MANIFEST.traits?.account?.defaultTokenEnv
        ?? 'SNOWLUMA_TOKEN';
      const accessToken = ctx.credential(tokenEnv);

      const connection = deps.social
        ? {
            isVerified: true,
            execute: (operation: string, params: Record<string, unknown>, signal?: AbortSignal) =>
              deps.social!.execute(operation, params, signal),
            connect: async () => {},
            close: async () => {},
          }
        : new SnowLumaConnection({
            ctx,
            accountId,
            settings,
            actionsByName,
            client: (deps.createClient ?? createDefaultSnowlumaClient)({
              instanceId: ctx.instanceId,
              accountId,
              url: settings.url,
              accessToken,
              reconnect: settings.reconnect,
              requestTimeoutMs: settings.requestTimeoutMs,
            }),
            store: deps.store,
            onEvent: deps.onEvent,
          });

      // Consolidated QQ companion feature state (all guarded strictly by `settings.features`).
      const stickerStore = features.stickers && deps.store
        ? new StickerStore(deps.store, { instanceId: ctx.instanceId, accountId })
        : undefined;
      const stickerRecall = features.stickers && stickerStore && deps.semantics
        ? new StickerRecall(deps.embedding ?? {}, stickerStore, deps.semantics)
        : undefined;

      const faceCatalog = features.faces
        ? new FaceCatalog(
            {
              get: () => {
                if (deps.store) {
                  const existing = deps.store.setting<Record<string, Face>>('faces', {});
                  if (existing && Object.keys(existing).length > 0) return existing;
                }
                return ctx.storage.get<Record<string, Face>>('faces', {}) ?? {};
              },
              set: faces => {
                if (deps.store) deps.store.setSetting('faces', faces);
                try { ctx.storage.set('faces', faces); } catch { /* staged/stopped */ }
              },
            },
            signal => {
              if (!allows('fetch_sys_faces')) {
                throw new ActionNotDispatchedError('The operator has not enabled fetch_sys_faces.');
              }
              return connection.execute('fetch_sys_faces', {}, signal);
            },
            fetchUrl,
          )
        : undefined;

      const q = (operation: string) => formatAppToolName(ctx.instanceId, operation, true);

      /** Execute `modify_custom_face` as its own recorded action when saving a sticker with `desc` (ADR-0008 / ADR-0010). */
      const describeSavedSticker = async (emojiId: string, desc: string, signal: AbortSignal): Promise<Record<string, unknown>> => {
        const modArgs = { emoji_id: emojiId, desc };
        const modToolName = q('modify_custom_face');
        const failInstruction = `The sticker is saved, but its description was not set; describe it with ${modToolName} if you still want to.`;
        const unknownInstruction = `The sticker is saved, but whether its description was set is unknown; check ${q('fetch_custom_face_detail')} before describing it again with ${modToolName}.`;

        if (!deps.store) {
          try {
            await connection.execute('modify_custom_face', modArgs, signal);
            return { outcome: 'success' };
          } catch (error) {
            const status = definitelyFailed(error, 'modify_custom_face') ? 'failed' : 'unknown';
            return {
              outcome: status,
              error: nativeErrorResult(error),
              instruction: status === 'unknown' ? unknownInstruction : failInstruction,
            };
          }
        }

        try {
          const attempt = deps.store.beginAction(
            `${modToolName}:${crypto.randomUUID()}`,
            modToolName,
            modArgs,
            [],
            [],
            deps.actionsPerHour ?? null,
          );
          if (attempt.fresh) {
            let dispatched = false;
            try {
              signal.throwIfAborted();
              dispatched = true;
              const result = await connection.execute('modify_custom_face', modArgs, signal);
              deps.store.finishAction(attempt.action.id, 'success', result);
            } catch (error) {
              const status = !dispatched || definitelyFailed(error, 'modify_custom_face') ? 'failed' : 'unknown';
              deps.store.finishAction(attempt.action.id, status, nativeErrorResult(error));
            }
          }
          const finalAction = deps.store.actionById(attempt.action.id)!;
          if (finalAction.status === 'success') {
            return { actionId: finalAction.id, outcome: 'success', ...(!attempt.fresh ? { reused: true } : {}) };
          }
          return {
            actionId: finalAction.id,
            outcome: finalAction.status,
            reused: !attempt.fresh,
            error: finalAction.result,
            instruction: finalAction.status === 'unknown' ? unknownInstruction : failInstruction,
          };
        } catch (error) {
          return {
            outcome: 'failed',
            error: { message: errorText(error) },
            instruction: failInstruction,
          };
        }
      };

      const knownMessage = (messageId: string, args: Record<string, unknown>): boolean => {
        if (!deps.store) return true;
        const chat = snowlumaChat(args, accountId);
        return Boolean(chat && deps.store.messageById(chat, messageId))
          || deps.store.sentMessage(messageId, { platform: 'qq', accountId });
      };

      /** The bytes of a QQ file message. Signed URLs expire, so ask SnowLuma for a current URL first when allowed. */
      const fileBytes = async (
        event: Pick<AppEvent, 'source'>,
        data: Record<string, unknown>,
        maxBytes: number,
        signal?: AbortSignal,
      ): Promise<Buffer> => {
        let url = typeof data.url === 'string' && data.url ? data.url : undefined;
        const fileId = data.file_id ?? data.id;
        if (typeof fileId === 'string' && fileId && connection.isVerified) {
          const chat = event.source?.conversation ? parseConversationRef(event.source.conversation) : undefined;
          try {
            const current = await (
              chat?.type === 'group' && allows('get_group_file_url')
                ? connection.execute(
                    'get_group_file_url',
                    { group_id: Number(chat.id), file_id: fileId, ...(data.busid != null ? { busid: data.busid } : {}) },
                    signal,
                  )
                : chat?.type === 'private' && allows('get_private_file_url')
                  ? connection.execute(
                      'get_private_file_url',
                      { user_id: Number(chat.id), file_id: fileId, file_hash: String(data.file_hash ?? '') },
                      signal,
                    )
                  : undefined
            ) as { url?: unknown } | undefined;
            if (typeof current?.url === 'string' && current.url) url = current.url;
          } catch {
            signal?.throwIfAborted();
          }
        }
        if (!url) throw new Error('The file has no readable address.');
        return (await fetchUrl(url, { timeoutMs: 60_000, maxBytes, signal })).data;
      };

      /** Fetch an image or video from a segment URL, retrying once via `get_msg` when QQ's signed URL has lapsed. */
      const fetchSegment = async <T>(
        event: Pick<AppEvent, 'source' | 'payload'>,
        segment: Segment,
        fetchFrom: (url: string) => Promise<T>,
        signal?: AbortSignal,
      ): Promise<T> => {
        const stored = typeof segment.data?.url === 'string' && segment.data.url ? segment.data.url : undefined;
        const current = async () => {
          const messageId = messageIdOf(event);
          if (messageId === undefined || !connection.isVerified || !allows('get_msg')) return;
          try {
            const read = await connection.execute('get_msg', { message_id: messageId }, signal) as { message?: unknown } | undefined;
            const alike = (Array.isArray(read?.message) ? read.message : []).filter(
              (item): item is Segment => Boolean(item && typeof item === 'object' && (item as Segment).type === segment.type),
            );
            const again = alike.find(item => item.data?.file === segment.data?.file)
              ?? alike[segmentsOf(event).filter(item => item.type === segment.type).indexOf(segment)];
            return typeof again?.data?.url === 'string' && again.data.url ? again.data.url : undefined;
          } catch {
            signal?.throwIfAborted();
          }
        };
        if (!stored) {
          const url = await current();
          if (!url) throw new Error('The message has no readable address for it.');
          return fetchFrom(url);
        }
        try {
          return await fetchFrom(stored);
        } catch (error) {
          signal?.throwIfAborted();
          const url = error instanceof Error && /^HTTP \d+/.test(error.message) ? await current() : undefined;
          if (!url || url === stored) throw error;
          return fetchFrom(url);
        }
      };

      // 1. Register full SnowLuma native catalog.
      const catalogSource = normalizeSnowlumaCatalogSource(rawCatalog.source);
      const catalogActions = buildSnowlumaCatalogActions(rawCatalog.actions, {
        instanceId: ctx.instanceId,
        stickersEnabled: features.stickers,
        facesEnabled: features.faces,
        canModifyCustomFace: allows('modify_custom_face'),
      });
      const frequent = SNOWLUMA_FREQUENT_ACTIONS.filter(name => actionsByName.has(name));
      const socialOps = SNOWLUMA_SOCIAL_ACTIONS.filter(name => actionsByName.has(name));
      const pttNote = allows('fetch_ptt_text')
        ? [`When your current model cannot hear audio directly, ${q('fetch_ptt_text')} (load via find_tools) provides QQ platform auto-transcription for voice messages; treat it as machine transcription that may contain errors and never claim you heard the audio directly.`]
        : [];

      ctx.catalog({
        version: `snowluma ${catalogSource.version}`,
        source: catalogSource,
        actions: catalogActions,
        ...(frequent.length ? { frequent } : {}),
        ...(socialOps.length ? { staleActions: socialOps, endsThoughtActions: socialOps } : {}),
        promptNotes: [
          'SnowLuma file paths belong to its server; preserve them as provided rather than treating them as local host paths.',
          ...pttNote,
        ],
        conversation: snowlumaConversation,
        execute: async (operation, args, signal) => {
          const rawAction = actionsByName.get(operation);
          if (!rawAction) {
            throw new ActionNotDispatchedError(`Unknown SnowLuma interface: ${operation}`);
          }

          let stickerDesc: string | undefined;
          let workingArgs = args;
          if (operation === 'add_custom_face') {
            const { desc: rawDesc, ...rest } = args;
            if (rawDesc !== undefined) {
              if (!features.stickers || !allows('modify_custom_face')) {
                throw new ActionNotDispatchedError('The operator has not enabled describing a saved sticker.');
              }
              const trimmed = typeof rawDesc === 'string' ? rawDesc.trim() : '';
              if (trimmed) stickerDesc = trimmed;
            }
            workingArgs = rest;
          }

          const normalizedArgs = jpegImages(workingArgs, rawAction) as Record<string, unknown>;

          // QQ sends a quote of an unknown message as a quote of nothing (ADR-0010).
          if (QUOTING_SENDS.has(operation)) {
            const quoted = quotedMessageId(normalizedArgs);
            if (quoted !== undefined && !knownMessage(quoted, normalizedArgs)) {
              throw new ActionNotDispatchedError(
                `Message ${quoted} is neither a message in this chat nor one you sent, so nothing was sent. Quote the message_id of a message an observation or chat record shows, or send without the quote.`,
              );
            }
          }

          if (
            deps.store
            && unchangedProfileAction(operation, normalizedArgs, deps.store.lastSuccessfulAction(q(operation))?.args)
          ) {
            return { unchanged: true, note: 'Already set to this value; no change needed.' };
          }

          const value = await connection.execute(operation, normalizedArgs, signal);

          if (operation === 'get_forward_msg') {
            const faceNames = faceCatalog ? faceCatalog.knownNames() : {};
            const transcript = formatForwardMessages(value, faceNames, deps.timeZone);
            if (transcript && value && typeof value === 'object' && !Array.isArray(value)) {
              return { ...(value as Record<string, unknown>), transcript };
            }
            return value;
          }

          if (operation === 'add_custom_face' && features.stickers) {
            const emojiId = value && typeof value === 'object' && typeof (value as { emoji_id?: unknown }).emoji_id === 'string'
              ? (value as { emoji_id: string }).emoji_id
              : '';
            const previous = emojiId && stickerStore?.stickerSaved(emojiId)
              ? stickerStore.stickerNote(emojiId) ?? ''
              : undefined;
            const alreadySaved = previous !== undefined ? { alreadySaved: true, desc: previous } : {};
            const described = emojiId && stickerDesc !== undefined && !previous
              ? { described: await describeSavedSticker(emojiId, stickerDesc, signal) }
              : {};
            if (value && typeof value === 'object' && !Array.isArray(value) && (previous !== undefined || 'described' in described)) {
              return { ...(value as Record<string, unknown>), ...alreadySaved, ...described };
            }
          }

          return value;
        },
      });

      // 2. Register `read_chat_file` for reading attached UTF-8 text/code files.
      ctx.tool({
        name: 'read_chat_file',
        description: 'Read a UTF-8 text or code file attached to a QQ group or private message (marked [file <name>, text] in observations or chat records). Fetches within a 256 KB limit, rejects binary files, returns text in chunks via offset, and records source provenance.',
        readOnly: true,
        review: true,
        experienceKind: 'read_chat_file',
        parameters: {
          type: 'object',
          properties: {
            id: { type: 'string', description: 'Event ID or #xxxxxxxx ref containing the file attachment', minLength: 1, maxLength: 100 },
            name: { type: 'string', description: 'Filename to read when the message contains multiple files', minLength: 1, maxLength: 260 },
            index: { type: 'integer', minimum: 0, description: 'Text file index (starting at 0) in the event when name is omitted' },
            offset: { type: 'integer', minimum: 0, description: 'Character offset for reading subsequent chunks' },
          },
          required: ['id'],
        },
        execute: async (args: { id: string; name?: string; index?: number; offset?: number }, call) => {
          if (!deps.store) throw new Error('Event store is unavailable for reading chat file attachments.');
          const event = deps.store.event(deps.store.resolve(args.id));
          if (!event) throw new Error('The experience does not exist or has been deleted.');
          if (
            (event.source?.instance && event.source.instance !== ctx.instanceId)
            || (event.source && (event.source.platform !== 'qq' || event.source.accountId !== accountId))
          ) {
            throw new Error('That event belongs to another platform account.');
          }
          const files = segmentsOf(event).filter(segment => segment.type === 'file');
          if (!files.length) throw new Error('That event does not contain a file attachment.');

          let chosen: Segment | undefined;
          if (args.name !== undefined) {
            const want = args.name.trim();
            chosen = files.find(segment => qqFileName(segment.data) === want)
              ?? files.find(segment => qqFileName(segment.data).toLowerCase() === want.toLowerCase());
            if (!chosen) throw new Error(`File "${want}" does not appear in that event.`);
          } else {
            const textFiles = files.filter(segment => qqFileKind(qqFileName(segment.data))?.kind === 'text');
            if (!textFiles.length) {
              const firstName = qqFileName(files[0]!.data) || 'this file';
              const firstKind = qqFileKind(firstName)?.kind;
              if (firstKind === 'image') throw new Error(`File ${firstName} is an image; use view_event_image instead.`);
              if (firstKind) throw new Error(`File ${firstName} is a ${firstKind}; use view_event_media instead.`);
              throw new Error(`File ${firstName} is not a supported UTF-8 text or code file.`);
            }
            const idx = args.index ?? 0;
            chosen = textFiles[idx];
            if (!chosen) throw new Error('That event has no readable text file at this index.');
          }

          const data = chosen.data ?? {};
          const fileName = qqFileName(data) || 'file';
          const kind = qqFileKind(fileName);
          if (!kind || kind.kind !== 'text') {
            if (kind?.kind === 'image') throw new Error(`File ${fileName} is an image; use view_event_image instead.`);
            if (kind) throw new Error(`File ${fileName} is a ${kind.kind}; use view_event_media instead.`);
            throw new Error(`File ${fileName} is not a supported UTF-8 text or code file.`);
          }

          const declaredSize = Number(data.file_size ?? data.size);
          if (Number.isFinite(declaredSize) && declaredSize > MAX_CHAT_TEXT_FILE_BYTES) {
            throw new Error(`File ${fileName} is ${declaredSize} bytes; at most ${MAX_CHAT_TEXT_FILE_BYTES} bytes (256 KB) can be read as text.`);
          }

          const bytes = await fileBytes(event, data, MAX_CHAT_TEXT_FILE_BYTES, call.signal);
          call.signal.throwIfAborted();
          if (bytes.byteLength > MAX_CHAT_TEXT_FILE_BYTES) {
            throw new Error(`File ${fileName} exceeds the ${MAX_CHAT_TEXT_FILE_BYTES}-byte (256 KB) text file limit.`);
          }
          const fullText = decodeUtf8TextFile(bytes, fileName);
          const offset = args.offset ?? 0;
          const chunk = fullText.slice(offset, offset + CHAT_TEXT_FILE_CHUNK_CHARS);
          const nextOffset = offset + CHAT_TEXT_FILE_CHUNK_CHARS < fullText.length ? offset + CHAT_TEXT_FILE_CHUNK_CHARS : null;

          const payload = {
            eventId: event.id,
            name: fileName,
            mimeType: kind.mimeType,
            bytes: bytes.byteLength,
            totalChars: fullText.length,
            offset,
            nextOffset,
            text: chunk,
          };
          const recorded = call.record('read_chat_file', payload, { sourceIds: [event.id], origin: 'external' });
          return { sourceId: recorded.sourceId, ...payload };
        },
      });

      // 3. Consolidated feature: `stickers`
      if (features.stickers) {
        ctx.tool({
          name: 'search_stickers',
          description: `Search your saved QQ stickers by mood, expression, appearance, or conversational use; omit query to browse saved stickers. Returns emoji_id and description for use with ${q('send_custom_face')}.`,
          readOnly: true,
          review: true,
          parameters: {
            type: 'object',
            properties: {
              query: { type: 'string', maxLength: 300, description: 'Mood, expression, scene, or keyword to look for; omit to browse saved stickers' },
              limit: { type: 'integer', minimum: 1, maximum: 20, description: 'Maximum stickers to return (default 8)' },
            },
          },
          execute: async (args: { query?: string; limit?: number }, call) => {
            const limit = args.limit ?? 8;
            if (stickerRecall) {
              return stickerRecall.search(args.query, limit, call.signal);
            }
            if (stickerStore) {
              return {
                ...stickerStore.searchStickers(args.query, limit),
                retrieval: args.query?.trim() ? 'keywords' as const : 'recent' as const,
              };
            }
            return {
              items: [],
              total: 0,
              retrieval: args.query?.trim() ? 'keywords' as const : 'recent' as const,
            };
          },
        });
      }

      // 4. Consolidated feature: `faces`
      if (features.faces && faceCatalog) {
        ctx.tool({
          name: 'view_face',
          description: `See what a QQ system face looks like, by the ID in a face segment, a reaction's emoji_id, or ${q('set_group_reaction')}'s code. A face's name often says little about what it shows or how people use it.`,
          readOnly: true,
          review: true,
          insertBefore: 'inspect_actions',
          parameters: {
            type: 'object',
            properties: {
              id: { type: 'string', description: 'Face ID', pattern: '^\\d{1,6}$' },
            },
            required: ['id'],
          },
          execute: async (args: { id: string }, call) => {
            const picture = await faceCatalog.image(args.id, call.signal);
            const names = await faceCatalog.names(call.signal);
            const caption = faceCaption(args.id, names);
            const attachImageData = (call as {
              attachImageData?: (label: string, image: { data: Uint8Array; mimeType: string }) => void;
            }).attachImageData;
            if (attachImageData) {
              attachImageData(caption, { data: picture, mimeType: 'image/png' });
              return undefined;
            }
            return {
              id: args.id,
              name: names[args.id] ?? null,
              caption,
              mimeType: 'image/png',
              bytes: picture.byteLength,
            };
          },
        });
      }

      // 5. Consolidated feature: `qzoneShare`
      if (features.qzoneShare) {
        ctx.tool({
          name: 'share_qzone_post',
          description: "Share a Qzone post into a private or group chat as the card QQ itself sends when sharing a post: Qzone signs the card, and the send returns a receipt. For a post listed in a Qzone result, such as a recommended (空友爱看) post from get_qzone_public_feeds or a post from get_qzone_home_feeds, pass its cell_common.feed_id as tid and the ID of that result as source. For one of your own posts, pass its tid alone. Specify exactly one of user_id or group_id. Qzone warns that anyone holding a shared card can open the post, even in a restricted space, and a recommended post's card carries its author's QQ number; share only what the post's original audience permits. A notice in the result is Qzone's warning for this post.",
          experienceKind: 'qzone_share',
          parameters: {
            type: 'object',
            properties: {
              tid: { type: 'string', description: 'feed_id of the post; for your own post, its tid', minLength: 1, maxLength: 100 },
              source: { type: 'string', description: 'Event ID of the result listing the post; omit for your own post', minLength: 1, maxLength: 100 },
              user_id: { type: 'integer', minimum: 1 },
              group_id: { type: 'integer', minimum: 1 },
            },
            required: ['tid'],
          },
          available: apps => {
            const attached = apps.list({ appId: ctx.appId }).some(item => item.instanceId === ctx.instanceId);
            const opAllowed = (op: string) => (attached ? apps.allowed(ctx.instanceId, op) : allows(op));
            return opAllowed('get_qzone_share_ark') && (opAllowed('send_private_msg') || opAllowed('send_group_msg'));
          },
          chatTarget: (args: { group_id?: number; user_id?: number }) => {
            if (args?.group_id !== undefined) return { instance: ctx.instanceId, type: 'group', id: String(args.group_id) };
            if (args?.user_id !== undefined) return { instance: ctx.instanceId, type: 'private', id: String(args.user_id) };
            return undefined;
          },
          execute: async (args: { tid: string; source?: string; user_id?: number; group_id?: number }, call) => {
            if ((args.user_id === undefined) === (args.group_id === undefined)) {
              throw new ActionNotDispatchedError('Specify exactly one of user_id or group_id.');
            }
            let listed: QzoneFeed | undefined;
            if (args.source !== undefined) {
              if (!deps.store) throw new ActionNotDispatchedError('Event store is unavailable to resolve source.');
              const event = deps.store.event(deps.store.resolve(args.source));
              if (!event) throw new ActionNotDispatchedError('The experience does not exist or has been deleted.');
              listed = findFeed(event.payload.result, args.tid);
              if (!listed) throw new ActionNotDispatchedError('That post does not appear in the event.');
            }
            const sendOp = args.group_id !== undefined ? 'send_group_msg' : 'send_private_msg';
            const target = args.group_id !== undefined ? { group_id: args.group_id } : { user_id: args.user_id };
            const { outcome, reused } = await call.apps.perform(
              'share_qzone_post',
              { ...target, tid: args.tid },
              async (dispatch, signal) => {
                if (!call.apps.allowed(ctx.instanceId, 'get_qzone_share_ark')) {
                  throw new ActionNotDispatchedError(`The operator has not enabled "get_qzone_share_ark" on "${ctx.instanceId}".`);
                }
                if (!call.apps.allowed(ctx.instanceId, sendOp)) {
                  throw new ActionNotDispatchedError(`The operator has not enabled "${sendOp}" on "${ctx.instanceId}".`);
                }
                const feed = listed ?? await ownFeed(
                  (op, params) => call.apps.query(ctx.instanceId, op, params),
                  args.tid,
                  signal,
                );
                const share = await qzoneCard(
                  (op, params, sig) => connection.execute(op, params, sig),
                  feed,
                  signal,
                );
                const receipt = await dispatch(ctx.instanceId, sendOp, {
                  ...target,
                  message: [{ type: 'json', data: { data: share.ark } }],
                });
                return { receipt, card: share.ark, ...(share.notice ? { notice: share.notice } : {}) };
              },
            );
            if (outcome.status !== 'success') {
              throw new Error(JSON.stringify({
                actionId: outcome.id,
                outcome: outcome.status,
                reused,
                error: outcome.result,
                instruction: 'Use inspect_actions to check the action record.',
              }));
            }
            const recorded = call.record('qzone_share', outcome.result);
            const resultObj = outcome.result && typeof outcome.result === 'object'
              ? (outcome.result as Record<string, unknown>)
              : { result: outcome.result };
            return {
              ...resultObj,
              sourceId: recorded.sourceId,
              actionId: outcome.id,
              outcome: 'success',
              reused,
            };
          },
        });

        ctx.activity({
          activity: 'Share a Qzone post with someone or a group',
          tools: ['share_qzone_post'],
          instructions: 'You can share a post when it connects with a person or conversation. Choose the audience and timing; the card can reveal the post beyond its original audience, so check its sharing scope.',
          insertBefore: 'Write or reread your diary',
        });
      }

      // 6. Register SnowLuma online activities.
      for (const activity of SNOWLUMA_ACTIVITIES) {
        ctx.activity({ ...activity, insertBefore: 'Write or reread your diary' });
      }

      // 7. Observations: voice transcription hint + spontaneous sticker suggestions.
      ctx.observe(events => {
        const ownEvents = events.filter(
          event => event.source?.platform === 'qq' && event.source.accountId === accountId,
        );
        if (!ownEvents.length) return [];
        const notes: string[] = [];
        if (
          allows('fetch_ptt_text')
          && ownEvents.some(event => !event.source?.own && segmentsOf(event).some(segment => segment.type === 'record'))
        ) {
          notes.push(
            `When your current model cannot hear voice messages directly, ${q('fetch_ptt_text')} (load via find_tools, passing message_id) provides QQ platform auto-transcription. Machine transcripts may have recognition errors—never claim you heard the voice directly.`,
          );
        }
        if (features.stickers && stickerRecall) {
          const envEvents: EnvironmentEvent[] = ownEvents.map(
            event => deps.store?.event(event.id) ?? { key: event.id, status: 'processed', ...event },
          );
          const suggestions = stickerRecall.suggestions(envEvents);
          if (suggestions.length) {
            notes.push(
              `Saved stickers of yours whose descriptions fit what was just said, in case you want to send one with ${q('send_custom_face')}; sending none is fine too:\n${JSON.stringify(suggestions.map(({ emojiId, desc }) => ({ emoji_id: emojiId, desc })))}`,
            );
          }
        }
        return notes;
      });

      // 8. Images: chat images, image files, QQ card previews (preserving exact record indices), plus optional system faces.
      ctx.images(event => {
        const ref = eventRef(event.id);
        const messageImages: AppEventImage[] = segmentsOf(event)
          .filter(segment =>
            segment.type === 'image'
            || (segment.type === 'file' && qqFileKind(qqFileName(segment.data))?.kind === 'image')
            || (segment.type === 'json' && Boolean(parseQqJsonCard(segment.data?.data)?.previewUrl)),
          )
          .map((segment, index): AppEventImage => {
            if (segment.type === 'json') {
              const previewUrl = parseQqJsonCard(segment.data?.data)!.previewUrl!;
              return {
                priority: 'message',
                label: `The following is image ${index} from ${ref} (card preview); url: ${previewUrl}`,
                viewLabel: `Image ${index} (card preview) from event ${event.id}`,
                deferred: `Image ${index} (card preview) from ${ref} was not loaded; use view_event_image to view it; url: ${previewUrl}`,
                unavailable: `Image ${index} (card preview) in ${ref} could not be read; url: ${previewUrl}`,
                autoView: false,
                load: async signal => {
                  const image = await fetchImage(previewUrl, signal, fetchUrl);
                  return { data: image.data, mimeType: image.type };
                },
              };
            }
            if (segment.type === 'file') {
              const data = segment.data ?? {};
              const name = qqFileName(data);
              const size = Number(data.file_size ?? data.size);
              const as = `, sent as the file ${name}`;
              return {
                priority: 'message',
                label: `The following is image ${index} from ${ref}${as}`,
                viewLabel: `Image ${index} from event ${event.id}`,
                deferred: `Image ${index} from ${ref}${as}, was not loaded due to the context limit; use view_event_image to view it`,
                unavailable: `Image ${index} in ${ref}${as}, could not be read`,
                autoView: !(size > 5_000_000),
                load: async signal => ({
                  data: await fileBytes(event, data, settings.maxMediaBytes, signal),
                  mimeType: qqFileKind(name)!.mimeType,
                }),
              };
            }
            const matchedSticker = features.stickers && stickerStore
              ? stickerStore.savedSticker(segment.data ?? {})
              : undefined;
            const saved = matchedSticker
              ? ` (already your saved sticker ${matchedSticker.emojiId}${matchedSticker.desc ? `: ${matchedSticker.desc}` : ''})`
              : '';
            const url = segment.data?.url;
            const from = typeof url === 'string' ? `; url: ${url}` : '';
            return {
              priority: 'message',
              label: `The following is image ${index} from ${ref}${saved}${from}`,
              viewLabel: `Image ${index} from event ${event.id}`,
              deferred: `Image ${index} from ${ref}${saved} was not loaded due to the context limit; use view_event_image to view it${from}`,
              unavailable: typeof url === 'string'
                ? `Image ${index} in ${ref}${saved} could not be read${from}`
                : `Image ${index} in ${ref}${saved} has no readable URL; the original event is retained.`,
              ...(typeof url === 'string' ? {} : { missingReason: 'The image does not exist or has no readable URL.' }),
              autoView: true,
              load: async signal => {
                if (typeof url !== 'string') return undefined;
                const image = await fetchSegment(event, segment, address => fetchImage(address, signal, fetchUrl), signal);
                return { data: image.data, mimeType: image.type };
              },
            };
          });

        if (!features.faces || !faceCatalog) return messageImages;

        const knownFaces = faceCatalog.known();
        const hasWarmFaces = Object.keys(knownFaces).length > 0;
        const names = faceCatalog.knownNames();
        const messageFaceIds = new Set(
          segmentsOf(event).filter(s => s.type === 'face').map(s => String(s.data?.id ?? '')),
        );
        const ids = [...new Set(faceIds(event))].filter(id =>
          hasWarmFaces ? Boolean(knownFaces[id]) : messageFaceIds.has(id) || Number(id) < 1000,
        );
        const faceImages: AppEventImage[] = ids.map(id => ({
          priority: 'message',
          label: faceCaption(id, names),
          unavailable: '',
          deferred: '',
          autoView: true,
          load: async signal => ({
            data: await faceCatalog.image(id, signal),
            mimeType: 'image/png',
          }),
        }));

        return [...messageImages, ...faceImages];
      });

      // 9. Multimodal media (ADR-0029): voice (AMR/SILK -> MP3), video, and audio/video/PDF files.
      ctx.media(event =>
        segmentsOf(event).flatMap((segment): EventMedia[] => {
          const data = segment.data ?? {};
          const { file, url } = data;
          if (segment.type === 'record') {
            return [{
              kind: 'voice',
              load: async (maxBytes, signal) => {
                if (!allows('get_record')) {
                  throw new ActionNotDispatchedError('The operator has not enabled get_record.');
                }
                if (typeof file !== 'string' || !file || !connection.isVerified) {
                  throw new Error('The voice message has no readable file.');
                }
                const record = await connection.execute('get_record', { file, out_format: 'mp3' }, signal) as { base64?: unknown } | undefined;
                if (typeof record?.base64 !== 'string' || !record.base64) {
                  throw new Error('SnowLuma returned no converted audio; its server may have no audio converter.');
                }
                if (record.base64.length * 0.75 > maxBytes) {
                  throw new Error('The voice message exceeds the size limit.');
                }
                return { data: Buffer.from(record.base64, 'base64'), mimeType: 'audio/mpeg' };
              },
            }];
          }
          if (segment.type === 'video') {
            return [{
              kind: 'video',
              load: async (maxBytes, signal) => {
                if (!(typeof url === 'string' && url) && !(connection.isVerified && messageIdOf(event) !== undefined)) {
                  throw new Error('The video has no readable address.');
                }
                const video = await fetchSegment(
                  event,
                  segment,
                  address => fetchUrl(address, { timeoutMs: 60_000, maxBytes, signal }),
                  signal,
                );
                const mimeType = video.type.startsWith('video/')
                  ? video.type
                  : /\.mp4$/i.test(String(file ?? ''))
                    ? 'video/mp4'
                    : video.type;
                return { data: video.data, mimeType };
              },
            }];
          }
          const sent = segment.type === 'file' ? qqFileKind(qqFileName(data)) : undefined;
          if (!sent || sent.kind === 'image' || sent.kind === 'text') return [];
          const size = Number(data.file_size ?? data.size);
          return [{
            kind: sent.kind,
            ...(Number.isFinite(size) && size > 0 ? { bytes: size } : {}),
            load: async (maxBytes, signal) => ({
              data: await fileBytes(event, data, maxBytes, signal),
              mimeType: sent.mimeType,
            }),
          }];
        }),
      );

      // 10. Display projector, chat record formatter, and native media encoder.
      ctx.display(createSnowlumaDisplayProjector());
      ctx.recordFormatter(
        createSnowlumaChatRecordFormatter({
          accountId,
          ...(features.faces && faceCatalog ? { resolveFaces: () => faceCatalog.knownNames() } : {}),
          ...(features.stickers && stickerStore ? { resolveStickerNote: emojiId => stickerStore.stickerNote(emojiId) } : {}),
        }),
      );
      ctx.encodeMedia(asset => `base64://${Buffer.from(asset.data).toString('base64')}`);
      if (features.faces && faceCatalog) {
        ctx.imageViewer?.(label => (label.startsWith(FACE_CAPTION) ? q('view_face') : undefined));
        ctx.emojiNames?.({
          known: () => faceCatalog.knownNames(),
          load: (events, signal) =>
            events === undefined || events.some(event => faceIds(event).length > 0 || event.kind === 'rest_backlog')
              ? faceCatalog.names(signal)
              : {},
        });
      }
      if (features.stickers && stickerStore) {
        const sendCustomFaceTool = q('send_custom_face');
        ctx.actionCaption?.(action => {
          if (action.kind !== sendCustomFaceTool && action.kind !== 'send_custom_face') return undefined;
          const note = stickerStore.stickerNote(String(action.args.emoji_id ?? ''));
          return `me: [saved sticker${note ? `: ${clipRecordText(note)}` : ''}]`;
        });
      }

      // 11. Lifecycle hooks.
      ctx.onStart(async () => {
        await connection.connect();
        stickerRecall?.start();
      });

      ctx.onDispose(async () => {
        const results = await Promise.allSettled([
          stickerRecall?.stop(),
          connection.close(),
        ]);
        const errors = results
          .filter((item): item is PromiseRejectedResult => item.status === 'rejected')
          .map(item => item.reason);
        if (errors.length === 1) throw errors[0];
        if (errors.length > 1) throw new AggregateError(errors, `SnowLuma instance "${ctx.instanceId}" disposal failed.`);
      });
    },
  });
}

/** Built-in registration bundle for `AppRegistry` (offline-safe static manifest + catalog, lazy definition). */
export function createSnowlumaRegistration(deps: SnowlumaAppDeps = {}): BuiltinAppRegistration {
  return {
    manifest: SNOWLUMA_MANIFEST,
    catalog: () => loadSnowlumaStaticCatalog(deps.catalogFile),
    definition: () => createSnowlumaApp(deps),
  };
}
