import { fromCQString } from '@snowluma/sdk';
import type { Action, EnvironmentEvent } from '../../domain.js';
import { parsePersonRef, personRef, requireConversationRef } from '../../identity.js';
import { eventRef } from '../../store.js';
import {
  DEFAULT_TIME_ZONE,
  RECORD_QUOTE_LIMIT,
  actionOperation,
  clipRecordText,
  emojiLabel,
  recordClock,
  recordDay,
  recordDetails,
  recordOffset,
  type ChatRecordContext,
  type ChatRecordFormatter,
  type ChatRecordPage,
  type ChatRecordSession,
} from '../../record-format.js';
import { formatQqJsonCardSummary, parseQqJsonCard } from './display.js';
import { qqFileKind, qqFileName } from './files.js';

type Item = { at: number; event?: EnvironmentEvent; action?: Action };

const qqActor = (event: EnvironmentEvent) => {
  const actor = event.source?.actor && parsePersonRef(event.source.actor);
  return actor ? Number(actor.id) : undefined;
};

const isSend = (action?: Action) =>
  !!action && ['send_group_msg', 'send_private_msg', 'send_custom_face', 'send_group_ai_record'].includes(actionOperation(action));

/** Fields a line already says, by its kind, time, conversation, people, or message. */
const pushKeys = new Set(['time', 'self_id', 'post_type', 'notice_type', 'request_type', 'meta_event_type', 'sub_type']);
const chatKeys = new Set([...pushKeys, 'group_id', 'user_id', 'operator_id', 'target_id', 'sender_id', 'duration']);

export interface SnowlumaRecordFormatterOptions {
  /** Restrict formatter matching to a specific QQ account ID when bound to an App instance. */
  readonly accountId?: string;
  /** Resolve cached QQ system face names when `features.faces` is enabled. */
  readonly resolveFaces?: () => Record<string, string>;
  /** Resolve saved sticker note by emoji_id when `features.stickers` is enabled. */
  readonly resolveStickerNote?: (emojiId: string) => string | undefined;
}

class SnowLumaChatRecordSession implements ChatRecordSession {
  private names = new Map<number, string>();
  private readonly selfId: number;
  private readonly faces: Record<string, string>;

  constructor(
    private readonly ctx: ChatRecordContext,
    private readonly options: SnowlumaRecordFormatterOptions = {},
  ) {
    this.selfId = Number(ctx.identity.accountId);
    const resolvedFaces = options.resolveFaces ? options.resolveFaces() : {};
    this.faces = { ...resolvedFaces, ...ctx.faces };
  }

  heading(): string {
    const { type, id } = this.ctx.identity;
    const name = type === 'group' && this.ctx.store.conversationName(this.ctx.conversation);
    const label = type === 'private' ? `Private chat with ${this.name(Number(id))}:` : `Group ${id}${name ? ` (${name})` : ''}:`;
    return `${label} [${this.ctx.conversation}]`;
  }

  title(): string {
    const { type, id } = this.ctx.identity;
    if (type === 'private') return `Chat record of the private chat with ${this.name(Number(id))} (${id})`;
    const name = this.ctx.store.conversationName(this.ctx.conversation);
    return `Chat record of group ${id}${name ? ` (${name})` : ''}`;
  }

  legend(page: ChatRecordPage): string {
    if (!page.lines.length) return '';
    const people = [...this.names]
      .filter(([id]) => id !== this.selfId)
      .map(([id, name]) => `${name}=${personRef('qq', String(id))}`)
      .join(', ');
    return `Conversation: ${this.ctx.conversation}. People: ${people || 'none'}; "me" is you. Times are +08:00. #xxxxxxxx refs can be cited as sources and opened with read_event or view_event_image.`;
  }

  private name(userId: number): string {
    if (userId === this.selfId) return 'me';
    let name = this.names.get(userId);
    if (name === undefined) {
      const sender = this.ctx.store.latestSender(personRef('qq', String(userId)));
      name = String(sender?.card || sender?.nickname || userId);
      // Two people sharing a display name must stay distinguishable; an observation gives everyone's QQ.
      if (this.ctx.observed ? name !== String(userId) : [...this.names.values()].includes(name)) name = `${name}(${userId})`;
      this.names.set(userId, name);
    }
    return name;
  }

  render(events: EnvironmentEvent[], actions: Action[], today = ''): ChatRecordPage {
    for (const event of events) {
      const sender = event.payload.sender as { card?: string; nickname?: string } | undefined;
      const name = event.source?.actorName || sender?.card || sender?.nickname;
      const actor = qqActor(event);
      if (actor !== undefined && actor !== this.selfId && name && !this.names.has(actor) && (this.ctx.observed || ![...this.names.values()].includes(name))) {
        this.names.set(actor, this.ctx.observed ? `${name}(${actor})` : name);
      }
    }
    // Echoes of this account's sends and reactions duplicate the actions that made them.
    const sent = new Set(actions.filter(isSend).map(action => Number((action.result as { message_id?: unknown } | null)?.message_id)));
    const reacted = new Set(actions.filter(action => actionOperation(action) === 'set_group_reaction').map(action => `${action.args.message_id}:${action.args.code}`));
    const echo = (event: EnvironmentEvent) => event.kind === 'message'
      ? qqActor(event) === this.selfId && sent.has(Number(event.source?.messageId ?? event.payload.message_id))
      : event.kind.startsWith('notice:group_msg_emoji_like:')
        && Number(event.payload.operator_id ?? qqActor(event)) === this.selfId
        && Array.isArray(event.payload.likes)
        && event.payload.likes.every((like: { emoji_id?: unknown }) => reacted.has(`${event.payload.message_id}:${like.emoji_id}`));

    const items: Item[] = [
      ...events.filter(event => !echo(event)).map(event => ({ at: event.at, event })),
      ...actions.map(action => ({ at: action.createdAt, action })),
    ].sort((a, b) => a.at - b.at);

    // Reactions join the line of the message they react to; everything else stays in time order.
    const messages = new Map<number, number>();
    const lines: string[] = [];
    let date = today;
    for (const item of items) {
      const reaction = this.reaction(item);
      const line = reaction && messages.get(reaction.messageId);
      if (line !== undefined) {
        lines[line] += `\n  ↳ ${reaction!.text}`;
        continue;
      }
      if (recordDay(item.at) !== date) {
        date = recordDay(item.at);
        lines.push(`— ${date} —`);
      }
      lines.push(`${recordClock(item.at)} ${reaction ? `${reaction.text} to ${this.target(reaction.messageId, true)}${this.messageId(reaction.messageId)}` : this.line(item)}`);
      const messageId = item.event?.kind === 'message'
        ? Number(item.event.source?.messageId ?? item.event.payload.message_id)
        : isSend(item.action)
          ? Number((item.action!.result as { message_id?: unknown } | null)?.message_id)
          : NaN;
      if (Number.isFinite(messageId)) messages.set(messageId, lines.length - 1);
    }
    // Skipped echoes still count, so the next page cannot start inside this one.
    const times = [...events.map(event => event.at), ...actions.map(action => action.createdAt)];
    return { lines, last: times.length ? Math.max(...times) : undefined };
  }

  private reaction(item: Item): { messageId: number; text: string } | undefined {
    const { event, action } = item;
    if (event?.kind.startsWith('notice:group_msg_emoji_like:')) {
      const likes = Array.isArray(event.payload.likes) ? event.payload.likes as { emoji_id?: unknown; count?: unknown }[] : [];
      const who = this.name(Number(event.payload.operator_id ?? qqActor(event)));
      return {
        messageId: Number(event.payload.message_id),
        text: `${who} ${event.kind.endsWith(':remove') ? 'removed reaction' : 'reacted'} ${likes.map(like => `[emoji ${emojiLabel(like.emoji_id, this.faces)}]`).join('') || '[emoji]'}`,
      };
    }
    if (action && actionOperation(action) === 'set_group_reaction') {
      return {
        messageId: Number(action.args.message_id),
        text: `me ${action.args.is_set === false ? 'removed reaction' : 'reacted'} [emoji ${emojiLabel(action.args.code, this.faces)}]`,
      };
    }
  }

  /** quote adds the start of the message, for a reaction shown apart from it. */
  private target(messageId: number, quote = false): string {
    const event = this.ctx.store.messageById(this.ctx.conversation, messageId);
    if (event && qqActor(event) !== this.selfId) {
      const text = quote ? this.segments(Array.isArray(event.payload.message) ? event.payload.message : event.text).replace(/\s+/g, ' ') : '';
      return `${eventRef(event.id)} (${this.name(qqActor(event) ?? 0)}${text ? `: ${text.length > RECORD_QUOTE_LIMIT ? `${text.slice(0, RECORD_QUOTE_LIMIT)}…` : text}` : ''})`;
    }
    if (event) return 'my message';
    return this.ctx.store.sentMessage(messageId, requireConversationRef(this.ctx.conversation)) ? 'my message' : `message ${messageId}`;
  }

  private line(item: Item): string {
    const { event, action } = item;
    if (action) return this.actionLine(action);
    const ref = eventRef(event!.id);
    const payload = event!.payload;
    const who = payload.post_type === 'message_sent' ? 'me' : this.name(qqActor(event!) ?? 0);
    if (event!.kind === 'message') {
      return `${ref}${this.messageId(Number(event!.source?.messageId ?? payload.message_id))} ${who}: ${clipRecordText(this.segments(Array.isArray(payload.message) ? payload.message : event!.text), ref, this.ctx.observed?.limit)}`;
    }
    if (event!.kind === 'notice:notify:input_status') return `${ref} ${who} is typing`;
    if (event!.kind === 'notice:group_recall:' || event!.kind === 'notice:friend_recall:') {
      const operator = this.name(Number(payload.operator_id ?? qqActor(event!)));
      return `${ref} ${operator} recalled ${Number(payload.operator_id) === Number(payload.user_id) || payload.operator_id == null ? 'their' : `${this.name(Number(payload.user_id))}'s`} message ${this.target(Number(payload.message_id))}`;
    }
    if (event!.kind === 'notice:notify:poke') {
      return `${ref} ${who} ${String(payload.action || 'poked')} ${this.name(Number(payload.target_id))}${String(payload.suffix ?? '')}`;
    }
    const target = payload.target_id ?? payload.operator_id;
    return `${ref} [${event!.kind}] ${who}${target != null && Number(target) !== qqActor(event!) ? ` → ${this.name(Number(target))}` : ''}${payload.duration ? ` (${payload.duration}s)` : ''}${this.ctx.observed ? recordDetails(payload, chatKeys) : ''}`;
  }

  /** The message_id an observation gives with a message, for replying to it, reacting to it, or recalling it. */
  private messageId(messageId: number) {
    return this.ctx.observed && Number.isFinite(messageId) ? ` [message_id ${messageId}]` : '';
  }

  private actionLine(action: Action): string {
    const caption = this.ctx.actionCaption?.(action);
    if (caption !== undefined) return caption;
    const args = action.args;
    const kind = actionOperation(action);
    if (kind === 'send_group_msg' || kind === 'send_private_msg') return `me: ${clipRecordText(this.segments(args.message))}`;
    if (kind === 'send_custom_face') {
      const note = this.options.resolveStickerNote?.(String(args.emoji_id ?? ''));
      return `me: [saved sticker${note ? `: ${clipRecordText(note)}` : ''}]`;
    }
    if (kind === 'send_group_ai_record') return `me: [AI voice] ${clipRecordText(String(args.text ?? ''))}`;
    if (['group_poke', 'friend_poke', 'send_poke'].includes(kind)) return `me poked ${this.name(Number(args.user_id ?? args.target_id))}`;
    if (kind === 'delete_msg') return `me recalled ${this.target(Number(args.message_id))}`;
    return `me used ${kind}`;
  }

  private segments(message: unknown): string {
    if (typeof message === 'string') return message;
    if (!Array.isArray(message)) return '';
    // An observation numbers images as the pictures that follow it are labeled.
    let images = 0;
    // Voice and video are numbered together, as view_event_media counts them (ADR-0029).
    let media = 0;
    return message.map((segment: { type?: string; data?: Record<string, any> }) => {
      const data = segment.data ?? {};
      switch (segment.type) {
        case 'text': return String(data.text ?? '');
        case 'at': return data.qq === 'all' ? '@all ' : `@${this.name(Number(data.qq))} `;
        case 'reply': return `[reply to ${this.target(Number(data.id))}] `;
        case 'image': {
          const image = this.ctx.observed ? `image ${images++}` : 'image';
          return data.summary && data.summary !== '[图片]' ? `[${image} ${data.summary}]` : `[${image}]`;
        }
        case 'face': return `[face ${emojiLabel(data.id, this.faces)}]`;
        case 'mface': return `[sticker ${data.summary ?? ''}]`;
        case 'record': return this.ctx.observed ? `[voice ${media++}]` : '[voice]';
        case 'video': return this.ctx.observed ? `[video ${media++}]` : '[video]';
        // What a file's name shows to be an image, audio, video, or a PDF is numbered with those, so it can be asked for (ADR-0029);
        // UTF-8 text/code files are flagged as text so read_chat_file can read them.
        case 'file': {
          const name = qqFileName(data);
          const kind = qqFileKind(name)?.kind;
          const suffix = kind === 'text'
            ? ', text'
            : this.ctx.observed
              ? kind === 'image' ? `, image ${images++}` : kind ? `, ${kind} ${media++}` : ''
              : '';
          return `[file ${name}${suffix}]`;
        }
        case 'forward': return this.ctx.observed && data.id ? `[forwarded chat ${data.id}]` : '[forwarded chat]';
        case 'json': {
          const card = parseQqJsonCard(data.data);
          if (!card) return '[card]';
          let body = formatQqJsonCardSummary(card);
          if (this.ctx.observed && card.forwardId) body = body ? `${body} | forward_id=${card.forwardId}` : `forward_id=${card.forwardId}`;
          if (this.ctx.observed && card.previewUrl) body = body ? `${body}, image ${images++}` : `image ${images++}`;
          return body ? `[card ${body}]` : '[card]';
        }
        default: return `[${segment.type}]`;
      }
    }).join('').trim();
  }
}

const FORWARD_MAX_LINES = 60;
const FORWARD_MAX_CHARS = 6000;
const FORWARD_LINE_LIMIT = 500;
const FORWARD_MAX_DEPTH = 4;

function forwardTimestampMs(raw: unknown): number | undefined {
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) return;
  return value < 1e12 ? value * 1000 : value;
}

function forwardSegmentsOf(content: unknown): { type?: string; data?: Record<string, any> }[] | string {
  if (Array.isArray(content)) return content.filter((item): item is { type?: string; data?: Record<string, any> } => Boolean(item && typeof item === 'object'));
  if (typeof content === 'string') {
    if (!content.includes('[CQ:')) return content;
    try { return fromCQString(content).toSegments(); } catch { return content; }
  }
  return '';
}

/**
 * Format a SnowLuma `get_forward_msg` payload (`{ messages: [...] }`) into a compact, readable
 * multi-line transcript while safely handling nested forwards, QQ cards, images, files, and length caps.
 */
export function formatForwardMessages(result: unknown, faces: Record<string, string> = {}, timeZone = DEFAULT_TIME_ZONE): string | undefined {
  const rootList = Array.isArray(result)
    ? result
    : result && typeof result === 'object' && Array.isArray((result as { messages?: unknown }).messages)
      ? (result as { messages: unknown[] }).messages
      : undefined;
  if (!rootList?.length) return;

  const lines: string[] = [];
  let totalChars = 0;
  let omitted = 0;
  let stopped = false;
  let sampleAt: number | undefined;

  const pushLine = (line: string) => {
    if (stopped) { omitted++; return; }
    if (lines.length >= FORWARD_MAX_LINES || totalChars + line.length > FORWARD_MAX_CHARS) {
      stopped = true;
      omitted++;
      return;
    }
    lines.push(line);
    totalChars += line.length + 1;
  };

  const renderList = (items: unknown[], depth: number) => {
    const indent = '  '.repeat(depth);
    let lastDay = '';
    for (const rawItem of items) {
      if (!rawItem || typeof rawItem !== 'object') continue;
      const item = rawItem as Record<string, any>;
      const entry = item.type === 'node' && item.data && typeof item.data === 'object'
        ? item.data as Record<string, any>
        : item;

      const at = forwardTimestampMs(entry.time);
      if (at && sampleAt === undefined) sampleAt = at;
      const day = at ? recordDay(at, timeZone) : '';
      if (depth === 0 && day && day !== lastDay) {
        lastDay = day;
        pushLine(`— ${day} —`);
      }
      const clock = at ? `${recordClock(at, timeZone)} ` : '';
      const sender = entry.sender && typeof entry.sender === 'object' ? entry.sender as Record<string, unknown> : undefined;
      const userId = entry.user_id ?? entry.uin ?? sender?.user_id;
      const rawName = String(sender?.card || sender?.nickname || entry.nickname || entry.name || userId || 'unknown').replace(/\s+/g, ' ').trim();
      const who = userId != null && String(userId) !== '' && rawName !== String(userId) ? `${rawName}(${userId})` : rawName;

      const nested: unknown[][] = [];
      const content = forwardSegmentsOf(entry.message ?? entry.content ?? entry.raw_message ?? '');
      let body: string;
      if (typeof content === 'string') {
        body = content.trim();
      } else {
        body = content.map(segment => {
          const data = segment.data ?? {};
          switch (segment.type) {
            case 'text': return String(data.text ?? '');
            case 'at': return data.qq === 'all' ? '@all ' : `@${data.name || data.qq} `;
            case 'reply': return `[reply to ${data.id ?? ''}] `;
            case 'image': {
              const summary = data.summary && data.summary !== '[图片]' ? ` ${String(data.summary)}` : '';
              const url = typeof data.url === 'string' && /^https?:\/\//i.test(data.url) ? ` ${data.url}` : '';
              return `[image${summary}${url}]`;
            }
            case 'face': return `[face ${emojiLabel(data.id, faces)}]`;
            case 'mface': return `[sticker ${data.summary ?? ''}]`;
            case 'record': return '[voice]';
            case 'video': return '[video]';
            case 'file': {
              const name = qqFileName(data);
              const kind = qqFileKind(name)?.kind;
              return `[file ${name}${kind ? `, ${kind}` : ''}]`;
            }
            case 'json': {
              const card = parseQqJsonCard(data.data);
              const summary = card ? formatQqJsonCardSummary(card) : '';
              return summary ? `[card ${summary}]` : '[card]';
            }
            case 'forward': {
              const children = Array.isArray(data.content) ? data.content : Array.isArray(data.messages) ? data.messages : undefined;
              if (children?.length && depth < FORWARD_MAX_DEPTH) {
                nested.push(children);
                return `[forwarded chat (${children.length} ${children.length === 1 ? 'message' : 'messages'})]`;
              }
              return data.id ? `[forwarded chat ${data.id}]` : '[forwarded chat]';
            }
            case 'node': {
              if (depth < FORWARD_MAX_DEPTH) nested.push([segment]);
              return '[forwarded node]';
            }
            default: return `[${segment.type ?? 'unknown'}]`;
          }
        }).join('').trim();
      }

      const singleLine = body.replace(/\r?\n/g, ' ⏎ ');
      const clipped = singleLine.length > FORWARD_LINE_LIMIT ? `${singleLine.slice(0, FORWARD_LINE_LIMIT - 1)}…` : singleLine;
      pushLine(`${indent}${clock}${who}: ${clipped}`);
      for (const children of nested) renderList(children, depth + 1);
    }
  };

  renderList(rootList, 0);
  if (!lines.length) return;
  const offset = recordOffset(sampleAt ?? Date.now(), timeZone);
  const zoneLabel = timeZone === DEFAULT_TIME_ZONE ? offset : `${offset} (${timeZone})`;
  const header = `Forwarded chat (${rootList.length} ${rootList.length === 1 ? 'message' : 'messages'}, times ${zoneLabel}):`;
  const footer = omitted > 0
    ? `\n[${omitted} additional forwarded ${omitted === 1 ? 'line' : 'lines'} omitted; inspect sourceId with read_event if needed]`
    : '';
  return `${header}\n${lines.join('\n')}${footer}`;
}

export function createSnowlumaChatRecordFormatter(options: SnowlumaRecordFormatterOptions = {}): ChatRecordFormatter {
  return {
    platform: 'qq',
    matches: identity =>
      (identity.type === 'group' || identity.type === 'private')
      && (options.accountId === undefined || identity.accountId === options.accountId),
    create: context => new SnowLumaChatRecordSession(context, options),
  };
}

export const snowlumaChatRecordFormatter: ChatRecordFormatter = createSnowlumaChatRecordFormatter();
