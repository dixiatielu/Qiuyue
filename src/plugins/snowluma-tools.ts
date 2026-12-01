import { fromCQString } from '@snowluma/sdk';
import { Type } from 'typebox';
import type { AdapterConfig, Config } from '../config.js';
import type { LifePlugin, OnlineActivity, PluginMedia, PluginTool } from '../plugins.js';
import { nativeToolName, type SocialAdapter } from '../platform.js';
import { conversationRef, parseConversationRef } from '../identity.js';
import { errorResult } from '../tool-runtime.js';
import { eventRef } from '../store.js';
import { fetchImage, preferJpeg, publicFetch } from '../web.js';
import { sanitizeToolSchema } from '../schema.js';
import { allowedSnowLumaAction, findSnowLumaAction, nativeToolDescription, getSnowLumaCatalog, snowlumaChat, type SnowLumaActionDefinition } from '../adapters/snowluma/catalog.js';
import { parseQqJsonCard, snowlumaDisplayProjector } from '../adapters/snowluma/display.js';
import { formatForwardMessages, snowlumaChatRecordFormatter } from '../adapters/snowluma/record.js';
import { qqFileKind, qqFileName } from '../adapters/snowluma/files.js';
import type { EnvironmentEvent } from '../domain.js';

export const MAX_CHAT_TEXT_FILE_BYTES = 256 * 1024;
export const CHAT_TEXT_FILE_CHUNK_CHARS = 8000;

const utf8Strict = new TextDecoder('utf-8', { fatal: true });

/** Decode raw bytes as strict UTF-8 text, rejecting NUL bytes and binary control payloads. */
function decodeUtf8TextFile(bytes: Buffer, fileName: string): string {
  if (bytes.includes(0)) {
    throw new Error(`File ${fileName} appears to be binary (contains NUL bytes) and cannot be read as text.`);
  }
  let text: string;
  try {
    text = utf8Strict.decode(bytes);
  } catch {
    throw new Error(`File ${fileName} is not valid UTF-8 text.`);
  }
  if (text.startsWith('\uFEFF')) text = text.slice(1);
  let controlChars = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if ((code >= 1 && code <= 8) || (code >= 14 && code <= 31)) controlChars++;
  }
  if (controlChars > 0 && (controlChars >= 8 || controlChars / Math.max(1, text.length) > 0.02)) {
    throw new Error(`File ${fileName} appears to be binary (contains non-text control bytes) and cannot be read as text.`);
  }
  return text;
}

const oneBotSegment = {
  type: 'object',
  properties: {
    type: { type: 'string' },
    data: { type: 'object' },
  },
  required: ['type', 'data'],
};
const forwardNode = {
  type: 'object',
  properties: {
    type: { type: 'string' },
    data: { type: 'object' },
  },
};
const flashFile = {
  type: 'object',
  properties: {
    file: { type: 'string' },
    name: { type: 'string' },
  },
  required: ['file'],
};
const forwardNewsItem = {
  type: 'object',
  properties: {
    text: { type: 'string' },
  },
  required: ['text'],
};
/**
 * Normalize SnowLuma parameter schemas to single scalar top-level types and sanitize for cross-provider tool calling (ADR-0023).
 * Mixed-type `anyOf` unions containing arrays/objects break XML tool-call parsers (e.g. DashScope Qwen4 stringifies any parameter
 * without a scalar top-level `type`), cause stochastic stringification on other models, and are unsupported in strict schema mode.
 */
function normalizeParameters(action: SnowLumaActionDefinition) {
  const schema = action.inputSchema as Record<string, any>;
  const props = schema?.properties;
  if (!props || typeof props !== 'object') return sanitizeToolSchema(action.inputSchema);
  let changed = false;
  const nextProps: Record<string, unknown> = { ...props };
  for (const [key, value] of Object.entries(props)) {
    if (!value || typeof value !== 'object') continue;
    const desc = typeof (value as { description?: unknown }).description === 'string' ? (value as { description: string }).description : '';
    if (key === 'content' && (action.name === 'comment_qzone_public_feed' || action.name === 'reply_qzone_public_feed')) {
      const { anyOf: _anyOf, oneOf: _oneOf, ...rest } = value as Record<string, unknown>;
      nextProps[key] = {
        ...rest,
        type: 'string',
        minLength: 1,
        description: action.name === 'comment_qzone_public_feed' ? '非空评论文本，原样发送。' : '非空回复文本，原样发送。',
      };
      changed = true;
      continue;
    }
    if ('type' in value || 'anyOf' in value || 'oneOf' in value) continue;
    if (key === 'message' && desc.includes('OneBot message')) {
      nextProps[key] = {
        ...value,
        description: 'Array of OneBot message segments, e.g. [{"type":"text","data":{"text":"..."}}]. In segment arrays, text segments whose text field is exactly "" are compatibility placeholders and do not count as sendable segments; missing, null, and whitespace-only text remain subject to normal validation.',
        type: 'array',
        items: oneBotSegment,
      };
      changed = true;
    } else if ((key === 'messages' || key === 'message') && /forward_msg$/.test(action.name)) {
      nextProps[key] = { ...value, type: 'array', items: forwardNode };
      changed = true;
    } else if (key === 'news' && /forward_msg$/.test(action.name)) {
      nextProps[key] = { ...value, type: 'array', items: forwardNewsItem };
      changed = true;
    } else if (key === 'files' && action.name === 'create_flash_task') {
      nextProps[key] = { ...value, description: '文件数组，每项为 { file, name? }。', type: 'array', items: flashFile };
      changed = true;
    } else if (key === 'headers' && action.name === 'download_file') {
      nextProps[key] = { ...value, type: 'object', additionalProperties: { type: 'string' } };
      changed = true;
    } else if (key === 'busid' && action.name === 'get_group_file_url') {
      nextProps[key] = { ...value, type: 'integer' };
      changed = true;
    }
  }
  return sanitizeToolSchema((changed ? { ...schema, properties: nextProps } : action.inputSchema) as typeof action.inputSchema);
}
function unchangedProfileAction(name: string, args: Record<string, unknown>, previous: Record<string, unknown> | undefined): boolean {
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

const quotingSends = new Set(['send_group_msg', 'send_private_msg', 'send_msg']);
/** The message ID a send quotes, read as SnowLuma reads a message: segments, one segment, or a string of CQ codes unless escaped. */
function quotedMessageId(args: Record<string, unknown>): string | undefined {
  const { message } = args;
  const segments: unknown[] = Array.isArray(message) ? message
    : typeof message === 'string' ? args.auto_escape === true ? [] : fromCQString(message).toSegments()
    : message && typeof message === 'object' ? [message] : [];
  const reply = segments.find((segment): segment is { data?: Record<string, unknown> } => Boolean(segment && typeof segment === 'object' && (segment as { type?: unknown }).type === 'reply'));
  return reply ? String(reply.data?.id ?? '') : undefined;
}

/** SnowLuma uploads an image's bytes as they come, and QQ rejects AVIF (highway error 921), so ask Qzone's CDN for JPEG. */
function jpegImages(value: unknown, action?: SnowLumaActionDefinition): unknown {
  if (action && value && typeof value === 'object' && !Array.isArray(value)) {
    const props = (action.inputSchema as { properties?: Record<string, { 'x-role'?: unknown }> }).properties ?? {};
    return Object.fromEntries(Object.entries(value).map(([key, item]) => {
      if (props[key]?.['x-role'] === 'image' && typeof item === 'string') return [key, preferJpeg(item)];
      if (key === 'images' && Array.isArray(item)) return [key, item.map(entry => typeof entry === 'string' ? preferJpeg(entry) : jpegImages(entry))];
      return [key, jpegImages(item)];
    }));
  }
  if (Array.isArray(value)) return value.map(item => jpegImages(item));
  if (!value || typeof value !== 'object') return value;
  const segment = value as { type?: unknown; data?: Record<string, unknown> };
  if (segment.type === 'image' && segment.data && typeof segment.data === 'object') {
    const data = { ...segment.data };
    for (const key of ['file', 'url']) if (typeof data[key] === 'string') data[key] = preferJpeg(data[key]);
    return { ...segment, data };
  }
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, jpegImages(item)]));
}
const socialActions = new Set(['send_private_msg', 'send_group_msg', 'send_msg', 'send_custom_face', 'send_group_ai_record', 'set_group_reaction', 'set_msg_emoji_like', 'send_poke', 'friend_poke', 'group_poke']);
const activities: OnlineActivity[] = [
  { activity: "Browse friends' Qzone feeds", tools: ['get_qzone_feeds'], instructions: 'You can check what friends have shared recently. Qzone posts are not pushed to you; read the feed when you want to know.' },
  { activity: "Like or comment on someone's Qzone post", tools: ['like_qzone', 'comment_qzone'], instructions: 'React to posts you actually read when you have something to express. Consider your relationship with the author and the audience of the post.' },
  { activity: 'Check comments on your own Qzone posts', tools: ['get_qzone_msg_list', 'get_qzone_msg_detail'], instructions: 'Comments on your posts are not pushed to you. You can revisit a post later to read what people said; reading does not oblige you to respond.' },
  { activity: 'Post to your Qzone', tools: ['send_qzone_msg'], instructions: 'You can post something from your day, something you drew, or an interesting find you came across online, choosing visibility to match its original social context and intended audience.' },
  { activity: 'Browse and like recommended Qzone posts', tools: ['get_qzone_public_feeds', 'get_qzone_public_feed_detail', 'get_qzone_public_comments', 'get_qzone_public_replies', 'set_qzone_public_like', 'set_qzone_public_comment_like'], instructions: 'Recommended posts (空友爱看) often come from strangers. You can browse posts and discussions and like something you appreciate; seeing someone in recommendations does not make them an acquaintance.' },
  { activity: 'Browse, like, comment on, or add to group albums', tools: ['get_group_album_list', 'get_group_album_media_list', 'set_group_album_media_like', 'do_group_album_comment', 'upload_image_to_qun_album'], instructions: 'Group albums can hold shared photos and your own pictures. Choose among the available operations, respecting the group and the pictures\' original sharing scope.' },
  { activity: 'Check in to a group', tools: ['set_group_sign', 'get_group_signed_list'], instructions: 'Checking in can be a small habit in a group you spend time in. It is optional, not a daily obligation.' },
  { activity: "Like a friend's QQ profile", tools: ['send_like'], instructions: 'A profile like can be a small greeting to someone you know; it does not need a follow-up message.' },
  { activity: 'Share a light moment or find in a quiet group chat', tools: ['send_group_msg'], instructions: 'During a quiet spell or natural lull, you can casually drop a brief line, a picture you drew, or an original link with a short reaction about something you genuinely came across—without waiting for someone else to bring it up. Keep it occasional and natural, and let it stand whether or not anyone replies.' },
  { activity: 'Start a private chat with or poke someone you know', tools: ['send_private_msg', 'friend_poke', 'send_poke'], instructions: 'You may initiate contact when you want to talk. Consider the relationship, timing, and whether the other person welcomes it; a poke can notify and interrupt them.' },
  { activity: 'Change your QQ signature', tools: ['set_self_longnick'], instructions: 'Your signature can reflect an interest or mood and can stay for a long time; there is no need to change it at every wake.', currentValue: { tool: 'set_self_longnick', read: args => args.longNick ?? args.long_nick } },
  { activity: 'Set a custom online status', tools: ['set_diy_online_status'], instructions: 'Your online status can describe your current mood or activity. Change it when you want it to reflect something different.', currentValue: { tool: 'set_diy_online_status', read: args => args.wording } },
  { activity: 'Change your avatar, nickname, Qzone name or description, or group card', tools: ['set_qq_avatar', 'set_qq_profile', 'set_qzone_profile', 'set_group_card'], instructions: 'These profile fields represent you. You may personalize them while keeping the core identity defined in your persona.' },
  { activity: 'Collect or organize saved stickers', tools: ['add_custom_face', 'modify_custom_face', 'delete_custom_face'], instructions: 'You can keep pictures you like for later expression, or organize your collection. Base descriptions on images you actually saw, including their subject, expression, text, and possible conversational use.' },
];

export function snowlumaToolsPlugin(config: Config, account: AdapterConfig, adapter?: SocialAdapter, fetchUrl: typeof publicFetch = publicFetch): LifePlugin {
  type Segment = { type: string; data?: Record<string, unknown> };
  const segmentsOf = (event: EnvironmentEvent): Segment[] => Array.isArray(event.payload.message) ? event.payload.message.filter((segment): segment is Segment => Boolean(segment && typeof segment === 'object')) : [];
  /** The bytes of a file message. The address the message came with expires, so a current one is asked for first. */
  const fileBytes = async (event: EnvironmentEvent, data: Record<string, unknown>, maxBytes: number, signal?: AbortSignal): Promise<Buffer> => {
    let url = typeof data.url === 'string' && data.url ? data.url : undefined;
    const fileId = data.file_id ?? data.id;
    if (adapter && typeof fileId === 'string' && fileId) {
      // The chat the message is in says which lookup applies and with whom; in a private chat that is the other person, whoever sent the file.
      const chat = event.source?.conversation ? parseConversationRef(event.source.conversation) : undefined;
      try {
        const current = await (chat?.type === 'group' ? adapter.execute('get_group_file_url', { group_id: Number(chat.id), file_id: fileId, ...(data.busid != null ? { busid: data.busid } : {}) }, signal)
          : chat?.type === 'private' ? adapter.execute('get_private_file_url', { user_id: Number(chat.id), file_id: fileId, file_hash: String(data.file_hash ?? '') }, signal)
          : undefined) as { url?: unknown } | undefined;
        if (typeof current?.url === 'string' && current.url) url = current.url;
      // The operator may not allow the lookup, or QQ may refuse it; the message's own address is still worth trying.
      } catch { signal?.throwIfAborted(); }
    }
    if (!url) throw new Error('The file has no readable address.');
    return (await fetchUrl(url, { timeoutMs: 60_000, maxBytes, signal })).data;
  };
  /** The message's own ID. Events received before sources carried it have it only in the payload SnowLuma pushed. */
  const messageIdOf = (event: EnvironmentEvent): number | undefined => {
    const id = event.source?.messageId ?? event.payload.message_id;
    return id != null && id !== '' && Number.isFinite(Number(id)) ? Number(id) : undefined;
  };
  /**
   * Fetch an image or a video from the address its message came with. QQ lets that address lapse within a day, and
   * the message read again carries a current one, so a refusal is answered by reading it again and trying once more.
   */
  const fetchSegment = async <T>(event: EnvironmentEvent, segment: Segment, fetchFrom: (url: string) => Promise<T>, signal?: AbortSignal): Promise<T> => {
    const stored = typeof segment.data?.url === 'string' && segment.data.url ? segment.data.url : undefined;
    const current = async () => {
      const messageId = messageIdOf(event);
      if (!adapter || messageId === undefined) return;
      try {
        const read = await adapter.execute('get_msg', { message_id: messageId }, signal) as { message?: unknown } | undefined;
        const alike = (Array.isArray(read?.message) ? read.message : []).filter((item): item is Segment => Boolean(item && typeof item === 'object' && (item as Segment).type === segment.type));
        const again = alike.find(item => item.data?.file === segment.data?.file) ?? alike[segmentsOf(event).filter(item => item.type === segment.type).indexOf(segment)];
        return typeof again?.data?.url === 'string' && again.data.url ? again.data.url : undefined;
      // The operator may not allow the lookup, or QQ may no longer hold the message.
      } catch { signal?.throwIfAborted(); }
    };
    if (!stored) { const url = await current(); if (!url) throw new Error('The message has no readable address for it.'); return fetchFrom(url); }
    try { return await fetchFrom(stored); }
    catch (error) {
      signal?.throwIfAborted();
      // Only a refusal by the host is a lapsed address; too large or the wrong type would be so again.
      const url = error instanceof Error && /^HTTP \d+/.test(error.message) ? await current() : undefined;
      if (!url || url === stored) throw error;
      return fetchFrom(url);
    }
  };
  const snowlumaCatalog = getSnowLumaCatalog().actions;
  for (const name of [...(account.tools.allow === '*' ? [] : account.tools.allow), ...account.tools.deny]) findSnowLumaAction(name);
  const pttTextAllowed = () => allowedSnowLumaAction(findSnowLumaAction('fetch_ptt_text'), account.tools);
  return {
    nativeActions: { accounts: [{ platform: 'qq', accountId: String(account.accountId) }], definition: name => snowlumaCatalog.find(action => action.name === name), allowed: name => allowedSnowLumaAction(findSnowLumaAction(name), account.tools) },
    id: 'snowluma-tools', enabled: () => config.plugins['snowluma-tools'] !== false,
    reviewTools: ['read_chat_file'],
    tools: runtime => {
      const allowed = (action: SnowLumaActionDefinition) => runtime.allowed(action.name);
      const common = new Set([
        'send_group_msg', 'send_private_msg', 'set_group_reaction', 'group_poke', 'get_msg', 'get_forward_msg',
        'fetch_custom_face_detail', 'send_custom_face', 'add_custom_face', 'modify_custom_face', 'delete_msg',
        'get_qzone_feeds', 'get_qzone_msg_detail', 'send_qzone_msg', 'like_qzone', 'comment_qzone',
        'get_ai_characters', 'send_group_ai_record',
        'set_diy_online_status',
      ]);
      const quote = 'Pass message as an array of OneBot segments, for example [{"type":"text","data":{"text":"..."}}]. To quote a message, make the first segment {"type":"reply","data":{"id":"<messageId>"}} using the messageId of an actual message event or send receipt (negative values are valid), followed by text segments, for example [{"type":"reply","data":{"id":"-12"}},{"type":"text","data":{"text":"..."}}].';
      const usage: Record<string, string> = {
        set_diy_online_status: 'Keep wording brief, for example 听歌中. If QQ returns "set status fail", it rejected the status; choose shorter, simpler wording before another attempt. QQ does not report the specific reason for this rejection.',
        send_group_msg: quote,
        send_private_msg: quote,
        get_forward_msg: 'Pass the forward resource id shown in [forwarded chat <id>] (or forward_id in a card), not a regular numeric message_id. Returns native forwarded message data together with a compact readable transcript.',
        set_group_reaction: 'code is a QQ system face ID, or the code point of a Unicode emoji. Use view_face to see what a system face looks like before choosing one you do not know.',
        fetch_custom_face_detail: 'Returns saved emoji_id values, image URLs, and possibly empty descriptions. Choose based on actual content; do not guess image meanings.',
        send_custom_face: 'Use an emoji_id from an actual fetch_custom_face_detail result, add_custom_face receipt, or saved sticker an observation names. For a group pass group_id=<actual group ID> and emoji_id=<saved ID>; for a private chat use user_id instead. Specify only one target.',
        add_custom_face: 'Use an accessible image URL, base64:// data, or a file:// path on the SnowLuma server for file. Check the receipt to confirm success; after a successful save, use its returned emoji_id with modify_custom_face to add a description based on the image actually seen. If the outcome is unknown, verify it before taking further action.',
        modify_custom_face: 'Set desc to a concise description of the actual image and its suitable emotional or conversational use. Use the emoji_id returned by a successful add_custom_face or an actual fetch_custom_face_detail result; do not guess image content.',
        delete_msg: 'The message_id must come from an actual message event or send receipt; negative values may also be valid.',
        get_qzone_feeds: 'A post tid may be null. For pagination use next_cursor unchanged; do not invent a missing tid or content.',
        get_qzone_msg_detail: 'Query using the actual post tid and its owner target_uin. Omitting target_uin refers to your own Qzone. Inline replies may be incomplete.',
        send_qzone_msg: 'When ugc_right is omitted, the default is visible to everyone; 4 means friends only, 64 means only yourself, and 16 or 128 also requires target_uins. For example, use ugc_right=64 for yourself only; choose a visibility matching the sharing scope.',
        like_qzone: 'Use tid and target_uin from an actual post; omitting target_uin refers to your own Qzone. abstime may be the actual posting time.',
        send_group_ai_record: 'Sends the text as an AI voice message to the group directly; group chats only. This is synthesized speech, not singing. Use a character_id from an actual get_ai_characters result unchanged. Keep the text short.',
        comment_qzone: 'tid and target_uin identify the post and its author. To reply to a top-level comment, provide both its comment_id and comment_uin (for example, comment_id="0" is valid). For a nested reply, use the parent comment ID and author and provide both target reply_uin and reply_name. Replies do not support images.',
      };
      /** One external action: recorded before it is sent and deduplicated, with an unconfirmed outcome kept as unknown (ADR-0008). */
      async function act(name: string, args: Record<string, unknown>, signal?: AbortSignal) {
        const sent = runtime.resolveMedia(args, name) as Record<string, unknown>;
        return runtime.action(name, args, dispatch => dispatch(name, sent), signal);
      }
      /** A message received in the chat the send goes to, or one of her own sends in this account, as the chat record resolves a quote. */
      const knownMessage = (messageId: string, args: Record<string, unknown>): boolean => {
        const chat = snowlumaChat(args, account.accountId);
        return Boolean(chat && runtime.store.messageById(chat, messageId)) || runtime.store.sentMessage(messageId, { platform: 'qq', accountId: account.accountId });
      };
      const native = new Map(snowlumaCatalog.map(action => [action.name, nativeTool(action)]));
      const toolFor = (action: SnowLumaActionDefinition) => native.get(action.name)!;
      function nativeTool(action: SnowLumaActionDefinition): PluginTool {
        return {
          name: action.name, label: action.name, available: () => allowed(action), defer: !common.has(action.name),
          // The declaration carries the parameters; find_tools adds what the catalog says of results and use.
          documentation: () => ({ category: action.category, returns: action.returns, returnsSchema: action.returnsSchema, examples: action.examples, invariants: action.invariants, readOnly: action.readOnly, stream: action.stream ?? false }),
          description: common.has(action.name)
            ? nativeToolDescription(action, usage[action.name])
            : action.summary ?? action.name,
          parameters: normalizeParameters(action),
          replay: 'never', executionMode: 'sequential',
          execute: async (_callId, parameters, signal) => {
            // Normalized before the action is recorded, so its record shows what was sent.
            const args = jpegImages(parameters, action) as Record<string, unknown>;
            runtime.check(signal);
            if (!allowed(action)) throw new Error('The operator has not enabled this SnowLuma interface.');
            // QQ sends a quote of a message it cannot find as a quote of nothing, so a quoted ID must be one the record holds (ADR-0010).
            const quoted = quotingSends.has(action.name) ? quotedMessageId(args) : undefined;
            if (quoted !== undefined && !knownMessage(quoted, args)) {
              throw new Error(`Message ${quoted} is neither a message in this chat nor one you sent, so nothing was sent. Quote the message_id of a message an observation or chat record shows, or send without the quote.`);
            }
            if (unchangedProfileAction(action.name, args, runtime.store.lastSuccessfulAction(nativeToolName(account.id, action.name))?.args)) {
              return {
                content: [{ type: 'text', text: JSON.stringify({ unchanged: true, note: 'Already set to this value; no change needed.' }) }],
                details: { noop: true },
              };
            }
            let actionId: string | undefined; let reused = false; let value: unknown;
            if (action.readOnly) {
              try { value = await runtime.query(action.name, args, signal); }
              catch (error) { throw new Error(JSON.stringify({ error: errorResult(error) })); }
            } else {
              const attempt = await act(action.name, args, signal);
              const outcome = attempt.outcome; actionId = outcome.id; reused = attempt.reused;
              if (outcome.status !== 'success') throw new Error(JSON.stringify({ actionId, outcome: outcome.status, reused, error: outcome.result, instruction: 'Use inspect_actions to check the action record.' }));
              value = outcome.result;
            }
            const experience = runtime.record(`adapter:${account.id}:${action.name}`, value, action.name.startsWith('send_') ? 'self' : 'external');
            const serialized = JSON.stringify(value) ?? 'null';
            const truncated = serialized.length > 12000;
            const metadata = { sourceId: experience.sourceId, ...(actionId ? { actionId, outcome: 'success', reused } : {}), truncated };
            let transcript: string | undefined;
            if (action.name === 'get_forward_msg') {
              const storedFaces = runtime.store.setting<Record<string, unknown>>('faces', {});
              const faceNames: Record<string, string> = {};
              for (const [id, entry] of Object.entries(storedFaces)) {
                const name = typeof entry === 'string'
                  ? entry
                  : entry && typeof entry === 'object' && typeof (entry as { name?: unknown }).name === 'string'
                    ? (entry as { name: string }).name
                    : undefined;
                if (name) faceNames[id] = name;
              }
              transcript = formatForwardMessages(value, faceNames, runtime.config.timeZone);
            }
            return {
              content: [
                { type: 'text', text: truncated ? serialized.slice(0, 12000) + '\n[Result truncated; the full result is stored in the source event payload.result and can be read in chunks using read_event]' : serialized },
                ...(transcript ? [{ type: 'text' as const, text: transcript }] : []),
                { type: 'text', text: `Local execution information: ${JSON.stringify(metadata)}` },
              ],
              details: metadata,
            };
          },
        };
      }
      const readChatFile: PluginTool = runtime.jsonTool(
        'read_chat_file',
        'Read a UTF-8 text or code file attached to a QQ group or private message (marked [file <name>, text] in observations or chat records). Fetches within a 256 KB limit, rejects binary files, returns text in chunks via offset, and records source provenance.',
        Type.Object({
          id: Type.String({ description: 'Event ID or #xxxxxxxx ref containing the file attachment', minLength: 1, maxLength: 100 }),
          name: Type.Optional(Type.String({ description: 'Filename to read when the message contains multiple files', minLength: 1, maxLength: 260 })),
          index: Type.Optional(Type.Integer({ minimum: 0, description: 'Text file index (starting at 0) in the event when name is omitted' })),
          offset: Type.Optional(Type.Integer({ minimum: 0, description: 'Character offset for reading subsequent chunks' })),
        }),
        async (args: { id: string; name?: string; index?: number; offset?: number }, signal) => {
          const event = runtime.store.event(runtime.store.resolve(args.id));
          if (!event) throw new Error('The experience does not exist or has been deleted.');
          if (event.source?.instance && event.source.instance !== account.id) {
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

          const bytes = await fileBytes(event, data, MAX_CHAT_TEXT_FILE_BYTES, signal);
          runtime.check(signal);
          if (bytes.byteLength > MAX_CHAT_TEXT_FILE_BYTES) {
            throw new Error(`File ${fileName} exceeds the ${MAX_CHAT_TEXT_FILE_BYTES}-byte (256 KB) text file limit.`);
          }
          const fullText = decodeUtf8TextFile(bytes, fileName);
          const offset = args.offset ?? 0;
          const chunk = fullText.slice(offset, offset + CHAT_TEXT_FILE_CHUNK_CHARS);
          const nextOffset = offset + CHAT_TEXT_FILE_CHUNK_CHARS < fullText.length ? offset + CHAT_TEXT_FILE_CHUNK_CHARS : null;

          runtime.context().sources.add(event.id);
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
          const recorded = runtime.record(`adapter:${account.id}:read_chat_file`, payload, event.source?.own ? 'self' : 'external');
          return { sourceId: recorded.sourceId, ...payload };
        },
      );
      return [...snowlumaCatalog.map(toolFor), readChatFile];
    },
    activities: activities.map(activity => ({ ...activity, insertBefore: 'Write or reread your diary' })),
    promptNotes: [
      'SnowLuma file paths belong to its server; preserve them as provided rather than treating them as local host paths.',
      ...(pttTextAllowed() ? [`When your current model cannot hear audio directly, ${nativeToolName(account.id, 'fetch_ptt_text')} (load via find_tools) provides QQ platform auto-transcription for voice messages; treat it as machine transcription that may contain errors and never claim you heard the audio directly.`] : []),
    ],
    observation: events => pttTextAllowed() && events.some(event => !event.source?.own && segmentsOf(event).some(segment => segment.type === 'record'))
      ? ['When your current model cannot hear voice messages directly, fetch_ptt_text (load via find_tools, passing message_id) provides QQ platform auto-transcription. Machine transcripts may have recognition errors—never claim you heard the voice directly.']
      : [],
    experienceKinds: {
      ...Object.fromEntries(snowlumaCatalog.map(action => [action.name, `adapter:${account.id}:${action.name}`])),
      read_chat_file: `adapter:${account.id}:read_chat_file`,
    },
    chatActions: [...socialActions], staleActions: [...socialActions],
    chatTarget: (_tool, args) => snowlumaChat(args, account.accountId),
    trackedConversations: () => account.groups.map(groupId => conversationRef({ platform: 'qq', accountId: account.accountId }, 'group', String(groupId))),
    display: snowlumaDisplayProjector,
    recordFormatter: snowlumaChatRecordFormatter,
    endsThought: tool => socialActions.has(tool),
    // A voice message is AMR or SILK, which no model takes, so SnowLuma converts it; a video is fetched from QQ as it is.
    // Audio, video, and a PDF sent as a file are known by the file's name (ADR-0029).
    media: event => segmentsOf(event).flatMap((segment): PluginMedia[] => {
      const data = segment.data ?? {}; const { file, url } = data;
      if (segment.type === 'record') return [{
        kind: 'voice',
        ...(typeof file === 'string' && file && adapter ? {} : { missingReason: 'The voice message has no readable file.' }),
        load: async (maxBytes, signal) => {
          const record = await adapter!.execute('get_record', { file, out_format: 'mp3' }, signal) as { base64?: unknown } | undefined;
          if (typeof record?.base64 !== 'string' || !record.base64) throw new Error('SnowLuma returned no converted audio; its server may have no audio converter.');
          if (record.base64.length * 0.75 > maxBytes) throw new Error('The voice message exceeds the size limit.');
          return { data: Buffer.from(record.base64, 'base64'), mimeType: 'audio/mpeg' };
        },
      }];
      if (segment.type === 'video') return [{
        kind: 'video',
        ...(typeof url === 'string' && url || adapter && messageIdOf(event) !== undefined ? {} : { missingReason: 'The video has no readable address.' }),
        load: async (maxBytes, signal) => {
          const video = await fetchSegment(event, segment, address => fetchUrl(address, { timeoutMs: 60_000, maxBytes, signal }), signal);
          // QQ's media host does not always name the type; the message's own file name does.
          const mimeType = video.type.startsWith('video/') ? video.type : /\.mp4$/i.test(String(file ?? '')) ? 'video/mp4' : video.type;
          return { data: video.data, mimeType };
        },
      }];
      const sent = segment.type === 'file' ? qqFileKind(qqFileName(data)) : undefined;
      if (!sent || sent.kind === 'image' || sent.kind === 'text') return [];
      const size = Number(data.file_size ?? data.size);
      return [{ kind: sent.kind, ...(Number.isFinite(size) && size > 0 ? { bytes: size } : {}), load: async (maxBytes, signal) => ({ data: await fileBytes(event, data, maxBytes, signal), mimeType: sent.mimeType }) }];
    }),
    images: (event, helpers) => {
      const ref = eventRef(event.id);
      return segmentsOf(event)
        // Images, image files, and QQ card previews are numbered in the exact order the record numbers them.
        .filter(segment =>
          segment.type === 'image'
          || (segment.type === 'file' && qqFileKind(qqFileName(segment.data))?.kind === 'image')
          || (segment.type === 'json' && Boolean(parseQqJsonCard(segment.data?.data)?.previewUrl)))
        .map((segment, index) => {
          if (segment.type === 'json') {
            const previewUrl = parseQqJsonCard(segment.data?.data)!.previewUrl!;
            return {
              priority: 'message' as const,
              label: `The following is image ${index} from ${ref} (card preview); url: ${previewUrl}`,
              viewLabel: `Image ${index} (card preview) from event ${event.id}`,
              deferred: `Image ${index} (card preview) from ${ref} was not loaded; use view_event_image to view it; url: ${previewUrl}`,
              unavailable: `Image ${index} (card preview) in ${ref} could not be read; url: ${previewUrl}`,
              // Card covers/icons are inspected on demand via view_event_image rather than auto-loaded on every shared link.
              autoView: false,
              load: async signal => {
                const image = await fetchImage(previewUrl, signal, fetchUrl);
                return { data: image.data, mimeType: image.type };
              },
            };
          }
          if (segment.type === 'file') {
            const data = segment.data ?? {}; const name = qqFileName(data); const size = Number(data.file_size ?? data.size);
            const as = `, sent as the file ${name}`;
            return {
              priority: 'message' as const,
              label: `The following is image ${index} from ${ref}${as}`,
              viewLabel: `Image ${index} from event ${event.id}`,
              deferred: `Image ${index} from ${ref}${as}, was not loaded due to the context limit; use view_event_image to view it`,
              unavailable: `Image ${index} in ${ref}${as}, could not be read`,
              // A file is often sent to keep an image at full size; a large one waits to be asked for.
              autoView: !(size > 5_000_000),
              load: async signal => ({ data: await fileBytes(event, data, config.limits.maxMediaBytes, signal), mimeType: qqFileKind(name)!.mimeType }),
            };
          }
          const saved = helpers?.imageCaption(segment.data ?? {}) ?? '';
          const url = segment.data?.url;
          // A line leaves the URL out, so saving the image as a sticker or sending it on takes it from its label.
          const from = typeof url === 'string' ? `; url: ${url}` : '';
          return {
            priority: 'message' as const,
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
    },
  };
}
