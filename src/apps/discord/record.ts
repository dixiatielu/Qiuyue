import type { Action, EnvironmentEvent } from '../../domain.js';
import { parsePersonRef, personRef, requireConversationRef } from '../../identity.js';
import { eventRef } from '../../store.js';
import {
  RECORD_QUOTE_LIMIT,
  actionOperation,
  clipRecordText,
  recordClock,
  recordDay,
  type ChatRecordContext,
  type ChatRecordFormatter,
  type ChatRecordPage,
  type ChatRecordSession,
} from '../../record-format.js';
import { safeDiscordCdnUrl } from './client.js';

type Item = { at: number; event?: EnvironmentEvent; action?: Action };

const IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const MESSAGE_FLAG_VOICE = 1 << 13;

const isSend = (action?: Action) => !!action && actionOperation(action) === 'createMessage';

function discordPayloadData(payload: Record<string, any>): Record<string, any> | undefined {
  const d = payload?.d;
  return d && typeof d === 'object' && !Array.isArray(d) ? (d as Record<string, any>) : undefined;
}

function formatDiscordEmoji(emoji: any): string {
  const name = typeof emoji?.name === 'string' && emoji.name ? emoji.name : 'reaction';
  const id = typeof emoji?.id === 'string' && emoji.id ? emoji.id : '';
  return id ? `:${name}:` : name;
}

function formatActionEmoji(raw: unknown): string {
  if (typeof raw !== 'string' || !raw) return 'reaction';
  const colon = raw.indexOf(':');
  return colon > 0 ? `:${raw.slice(0, colon)}:` : raw;
}

function actionResultMessageId(action: Action): string | undefined {
  const result = action.result as Record<string, any> | null;
  return typeof result?.id === 'string' && result.id ? result.id : undefined;
}

function discordActorId(event: EnvironmentEvent): string | undefined {
  const parsed = event.source?.actor && parsePersonRef(event.source.actor);
  if (parsed) return parsed.id;
  const data = discordPayloadData(event.payload as Record<string, any>);
  const id = data?.author?.id ?? data?.user_id;
  return typeof id === 'string' && id ? id : undefined;
}

class DiscordChatRecordSession implements ChatRecordSession {
  private names = new Map<string, string>();
  constructor(private readonly ctx: ChatRecordContext) {}

  heading(): string {
    const { type, id } = this.ctx.identity;
    const name = type !== 'private' ? this.ctx.store.conversationName(this.ctx.conversation) : undefined;
    const label = type === 'private'
      ? `Private chat ${id}${name ? ` (${name})` : ''}:`
      : `${type[0]!.toUpperCase()}${type.slice(1)} ${id}${name ? ` (${name})` : ''}:`;
    return `${label} [${this.ctx.conversation}]`;
  }

  title(): string {
    const { type, id } = this.ctx.identity;
    const name = this.ctx.store.conversationName(this.ctx.conversation);
    if (type === 'private') return `Chat record of DM ${id}${name ? ` (${name})` : ''}`;
    return `Chat record of ${type} ${id}${name ? ` (${name})` : ''}`;
  }

  legend(page: ChatRecordPage): string {
    if (!page.lines.length) return '';
    const people = [...this.names]
      .filter(([id]) => id !== this.ctx.identity.accountId)
      .map(([id, name]) => `${name}=${personRef('discord', id)}`)
      .join(', ');
    return `Conversation: ${this.ctx.conversation}. People: ${people || 'none'}; "me" is you. Times are +08:00. #xxxxxxxx refs can be cited as sources and opened with read_event or view_event_image.`;
  }

  private name(userId: string, hinted?: string): string {
    if (userId === this.ctx.identity.accountId) return 'me';
    let existing = this.names.get(userId);
    if (existing === undefined) {
      const base = hinted || this.ctx.store.latestActorName(personRef('discord', userId)) || userId;
      existing = this.ctx.observed
        ? (base !== userId ? `${base}(${userId})` : userId)
        : ([...this.names.values()].includes(base) ? `${base}(${userId})` : base);
      this.names.set(userId, existing);
    }
    return existing;
  }

  render(events: EnvironmentEvent[], actions: Action[], today = ''): ChatRecordPage {
    for (const event of events) {
      const actorId = discordActorId(event);
      const label = event.source?.actorName;
      if (actorId && actorId !== this.ctx.identity.accountId && label && !this.names.has(actorId) && (this.ctx.observed || ![...this.names.values()].includes(label))) {
        this.names.set(actorId, this.ctx.observed ? `${label}(${actorId})` : label);
      }
    }
    const sent = new Set(actions.filter(isSend).map(actionResultMessageId).filter((id): id is string => Boolean(id)));
    const reacted = new Set(
      actions
        .filter(action => actionOperation(action) === 'createReaction' && typeof action.args.message_id === 'string')
        .map(action => `${action.args.message_id}:${formatActionEmoji(action.args.emoji)}`),
    );
    const echo = (event: EnvironmentEvent) => {
      if (event.kind === 'message') {
        const id = event.source?.messageId ?? discordPayloadData(event.payload as Record<string, any>)?.id;
        return event.source?.own === true && id != null && sent.has(String(id));
      }
      if (event.kind === 'notice:reaction_add' && event.source?.own === true) {
        const data = discordPayloadData(event.payload as Record<string, any>);
        return data?.message_id != null && reacted.has(`${data.message_id}:${formatDiscordEmoji(data.emoji)}`);
      }
      return false;
    };
    const items: Item[] = [
      ...events.filter(event => !echo(event)).map(event => ({ at: event.at, event })),
      ...actions.map(action => ({ at: action.createdAt, action })),
    ].sort((a, b) => a.at - b.at);

    const messages = new Map<string, number>();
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
      lines.push(
        `${recordClock(item.at)} ${reaction ? `${reaction.text} to ${this.target(reaction.messageId, true)}${this.messageId(reaction.messageId)}` : this.line(item)}`,
      );
      if (item.event?.kind === 'message') {
        const id = item.event.source?.messageId ?? discordPayloadData(item.event.payload as Record<string, any>)?.id;
        if (id != null) messages.set(String(id), lines.length - 1);
      } else if (isSend(item.action)) {
        const id = actionResultMessageId(item.action!);
        if (id) messages.set(id, lines.length - 1);
      }
    }
    const times = [...events.map(event => event.at), ...actions.map(action => action.createdAt)];
    return { lines, last: times.length ? Math.max(...times) : undefined };
  }

  private reaction(item: Item): { messageId: string; text: string } | undefined {
    const { event, action } = item;
    if (event?.kind === 'notice:reaction_add' || event?.kind === 'notice:reaction_remove') {
      const data = discordPayloadData(event.payload as Record<string, any>);
      if (!data?.message_id) return undefined;
      const actorId = discordActorId(event);
      const who = event.source?.own ? 'me' : actorId ? this.name(actorId, event.source?.actorName) : (event.source?.actorName || 'someone');
      const emoji = formatDiscordEmoji(data.emoji);
      const added = event.kind === 'notice:reaction_add';
      return {
        messageId: String(data.message_id),
        text: added ? `${who} reacted ${emoji}` : `${who} removed reaction ${emoji}`,
      };
    }
    if (action) {
      const op = actionOperation(action);
      if ((op === 'createReaction' || op === 'deleteOwnReaction') && typeof action.args.message_id === 'string') {
        const emoji = formatActionEmoji(action.args.emoji);
        return {
          messageId: action.args.message_id,
          text: op === 'createReaction' ? `me reacted ${emoji}` : `me removed reaction ${emoji}`,
        };
      }
    }
    return undefined;
  }

  private target(messageId: string, quote = false, fallbackReply?: Record<string, any>): string {
    const event = this.ctx.store.messageById(this.ctx.conversation, messageId);
    if (event && !event.source?.own) {
      const actorId = discordActorId(event);
      const who = actorId ? this.name(actorId, event.source?.actorName) : 'someone';
      const body = quote ? this.messageBody(event).replace(/\s+/g, ' ') : '';
      return `${eventRef(event.id)} (${who}${body ? `: ${body.length > RECORD_QUOTE_LIMIT ? `${body.slice(0, RECORD_QUOTE_LIMIT)}…` : body}` : ''})`;
    }
    if (event) return 'my message';
    if (this.ctx.store.sentMessage(messageId, requireConversationRef(this.ctx.conversation))) return 'my message';
    if (fallbackReply) {
      const author = fallbackReply.author;
      const who = author?.id != null ? this.name(String(author.id), author.global_name || author.username) : undefined;
      const snippet = String(fallbackReply.content ?? '').replace(/\s+/g, ' ');
      if (who || snippet) {
        const clipped = snippet.length > RECORD_QUOTE_LIMIT ? `${snippet.slice(0, RECORD_QUOTE_LIMIT)}…` : snippet;
        return `message ${messageId} (${[who, clipped].filter(Boolean).join(': ')})`;
      }
    }
    return `message ${messageId}`;
  }

  private messageId(id: string | undefined) {
    return this.ctx.observed && id ? ` [message_id ${id}]` : '';
  }

  private messageBody(event: EnvironmentEvent): string {
    const data = discordPayloadData(event.payload as Record<string, any>);
    if (!data) return event.text;
    const parts: string[] = [];
    const refId = data.referenced_message?.id ?? data.message_reference?.message_id;
    if (refId != null) {
      parts.push(`[reply to ${this.target(String(refId), false, data.referenced_message)}]`);
    }
    const content = typeof data.content === 'string' ? data.content.trim() : '';
    if (content) parts.push(content);

    if (Array.isArray(data.attachments)) {
      const isVoice = typeof data.flags === 'number' && Boolean(data.flags & MESSAGE_FLAG_VOICE);
      let imageIdx = 0;
      let mediaIdx = 0;
      for (const att of data.attachments.slice(0, 10)) {
        const rawType = typeof att?.content_type === 'string' ? att.content_type.split(';')[0]!.trim().toLowerCase() : '';
        const name = typeof att?.filename === 'string' && att.filename ? att.filename : 'file';
        const onCdn = Boolean(safeDiscordCdnUrl(att?.url ?? att?.proxy_url));
        if (IMAGE_MIMES.has(rawType)) {
          parts.push(this.ctx.observed && onCdn ? `[image ${imageIdx++}: ${name}]` : `[image: ${name}]`);
        } else if (rawType.startsWith('audio/')) {
          const kind = isVoice ? 'voice' : 'audio';
          parts.push(this.ctx.observed && onCdn ? `[${kind} ${mediaIdx++}: ${name}]` : `[${kind}: ${name}]`);
        } else if (rawType.startsWith('video/')) {
          parts.push(this.ctx.observed && onCdn ? `[video ${mediaIdx++}: ${name}]` : `[video: ${name}]`);
        } else if (rawType === 'application/pdf') {
          parts.push(this.ctx.observed && onCdn ? `[document ${mediaIdx++}: ${name}]` : `[file: ${name}]`);
        } else {
          parts.push(`[file: ${name}]`);
        }
      }
    }
    if (Array.isArray(data.sticker_items)) {
      for (const sticker of data.sticker_items.slice(0, 3)) {
        parts.push(`[sticker: ${String(sticker?.name ?? 'sticker')}]`);
      }
    }
    if (!content && Array.isArray(data.embeds) && data.embeds.length) {
      const first = data.embeds[0];
      const title = [first?.title, first?.description].filter(Boolean).join(' — ');
      parts.push(title ? `[embed: ${String(title).slice(0, 200)}]` : '[embed]');
    }
    return parts.join(' ').trim() || event.text;
  }

  private line(item: Item): string {
    const { event, action } = item;
    if (action) return this.actionLine(action);
    const ref = eventRef(event!.id);
    const actorId = discordActorId(event!);
    const who = event!.source?.own ? 'me' : actorId ? this.name(actorId, event!.source?.actorName) : (event!.source?.actorName || 'someone');
    if (event!.kind === 'message') {
      const id = event!.source?.messageId ?? (discordPayloadData(event!.payload as Record<string, any>)?.id != null ? String(discordPayloadData(event!.payload as Record<string, any>)!.id) : undefined);
      return `${ref}${this.messageId(id)} ${who}: ${clipRecordText(this.messageBody(event!), ref, this.ctx.observed?.limit)}`;
    }
    if (event!.kind === 'notice:message_update') {
      const data = discordPayloadData(event!.payload as Record<string, any>);
      const text = typeof data?.content === 'string' && data.content ? data.content : event!.text;
      return `${ref} ${who} edited message: ${clipRecordText(text, ref, this.ctx.observed?.limit)}`;
    }
    if (event!.kind === 'notice:message_delete') {
      const id = event!.source?.messageId ?? discordPayloadData(event!.payload as Record<string, any>)?.id;
      return `${ref} [deleted ${id ? this.target(String(id)) : 'message'}]`;
    }
    return `${ref} [${event!.kind}] ${who}: ${clipRecordText(event!.text, ref, this.ctx.observed?.limit)}`;
  }

  private actionLine(action: Action): string {
    const caption = this.ctx.actionCaption?.(action);
    if (caption !== undefined) return caption;
    const args = action.args;
    const kind = actionOperation(action);
    if (kind === 'createMessage') {
      const refId = (args.message_reference as { message_id?: unknown } | undefined)?.message_id;
      const reply = refId != null ? `[reply to ${this.target(String(refId))}] ` : '';
      const parts: string[] = [];
      if (typeof args.content === 'string' && args.content) parts.push(clipRecordText(args.content));
      if (Array.isArray(args.files) && args.files.length) {
        parts.push(args.files.length === 1 ? '[attachment]' : `[${args.files.length} attachments]`);
      }
      if (Array.isArray(args.embeds) && args.embeds.length) parts.push('[embed]');
      return `me: ${reply}${parts.join(' ') || '[message]'}`;
    }
    if (kind === 'editMessage') {
      return `me edited message ${args.message_id}: ${clipRecordText(String(args.content ?? ''))}`;
    }
    if (kind === 'deleteMessage') {
      return `me deleted ${args.message_id != null ? this.target(String(args.message_id)) : 'a message'}`;
    }
    if (kind === 'pinMessage') return `me pinned ${args.message_id != null ? this.target(String(args.message_id)) : 'a message'}`;
    if (kind === 'unpinMessage') return `me unpinned ${args.message_id != null ? this.target(String(args.message_id)) : 'a message'}`;
    if (kind === 'createThreadFromMessage' || kind === 'startThreadWithoutMessage') {
      return `me started thread "${clipRecordText(String(args.name ?? ''))}"`;
    }
    return `me used ${kind}`;
  }
}

export const discordChatRecordFormatter: ChatRecordFormatter = {
  platform: 'discord',
  create: context => new DiscordChatRecordSession(context),
};
