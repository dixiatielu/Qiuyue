import type {
  AppActionDisplayProjection,
  AppDisplayMessagePart,
  AppDisplayProjector,
  AppEvent,
  AppEventDisplayProjection,
} from '../../app-sdk.js';
import {
  displayImageUrl,
  type DisplayImageUrlResolver,
  type DisplayProjector,
} from '../../display-message.js';
import { safeDiscordCdnUrl } from './client.js';

function attachmentPart(attachment: any): AppDisplayMessagePart {
  const type = typeof attachment?.content_type === 'string' ? attachment.content_type.toLowerCase() : '';
  const name = typeof attachment?.filename === 'string' ? attachment.filename : 'attachment';
  const safeUrl = safeDiscordCdnUrl(attachment?.url ?? attachment?.proxy_url);
  if (type.startsWith('image/')) return { kind: 'image', text: name, ...(safeUrl ? { url: safeUrl } : {}) };
  if (type.startsWith('video/')) return { kind: 'video', text: name };
  if (type.startsWith('audio/')) return { kind: 'record', text: name };
  return { kind: 'file', text: name };
}

function projectDiscordEvent(event: AppEvent): AppEventDisplayProjection | undefined {
  if (event.source?.platform !== 'discord') return undefined;
  const payload = event.payload as { t?: string; d?: any } | null;
  const data = payload?.d;
  const sender = event.source.actorName ?? event.source.actor;
  const sourceName = event.source.conversationName;

  if (event.kind === 'message' && data && typeof data === 'object') {
    const parts: AppDisplayMessagePart[] = [];
    if (data.referenced_message) {
      const snippet = String(data.referenced_message.content ?? data.referenced_message.id ?? '');
      parts.push({ kind: 'reply', text: snippet.slice(0, 120) });
    }
    if (typeof data.content === 'string' && data.content) {
      parts.push({ kind: 'text', text: data.content.slice(0, 8000) });
    }
    if (Array.isArray(data.attachments)) {
      for (const attachment of data.attachments.slice(0, 10)) parts.push(attachmentPart(attachment));
    }
    if (Array.isArray(data.sticker_items)) {
      for (const sticker of data.sticker_items.slice(0, 5)) {
        parts.push({ kind: 'face', text: String(sticker?.name ?? 'sticker') });
      }
    }
    if (Array.isArray(data.embeds)) {
      for (const embed of data.embeds.slice(0, 5)) {
        const title = [embed?.title, embed?.description].filter(Boolean).join(' — ');
        if (title) parts.push({ kind: 'card', text: String(title).slice(0, 400) });
      }
    }
    if (!parts.length && event.text) parts.push({ kind: 'text', text: event.text.slice(0, 8000) });
    return {
      sender,
      sourceName,
      message: { direction: event.source.own ? 'outgoing' : 'incoming', parts },
    };
  }

  return { sender, sourceName };
}

function projectDiscordActionParts(
  operation: string,
  args: Record<string, unknown>,
  imageUrl: DisplayImageUrlResolver = displayImageUrl,
  conversation?: string,
): AppActionDisplayProjection | undefined {
  const channelId = typeof args.channel_id === 'string' ? args.channel_id : undefined;
  const source = conversation ?? channelId;
  if (operation === 'createMessage' || operation === 'editMessage') {
    const parts: AppDisplayMessagePart[] = [];
    const ref = args.message_reference as { message_id?: unknown } | undefined;
    if (typeof ref?.message_id === 'string') parts.push({ kind: 'reply', text: ref.message_id });
    if (typeof args.content === 'string' && args.content) parts.push({ kind: 'text', text: args.content.slice(0, 8000) });
    if (Array.isArray(args.files)) {
      for (const item of args.files.slice(0, 10)) {
        if (typeof item === 'string') {
          parts.push({ kind: 'image', text: '', url: imageUrl(item) });
        } else if (item && typeof item === 'object') {
          const file = item as { filename?: unknown; contentType?: unknown };
          const isImg = typeof file.contentType === 'string' && file.contentType.startsWith('image/');
          parts.push({ kind: isImg ? 'image' : 'file', text: typeof file.filename === 'string' ? file.filename : 'attachment' });
        }
      }
    }
    if (Array.isArray(args.embeds)) {
      for (const embed of args.embeds.slice(0, 5)) {
        const label = [(embed as any)?.title, (embed as any)?.description].filter(Boolean).join(' — ');
        if (label) parts.push({ kind: 'card', text: String(label).slice(0, 400) });
      }
    }
    return {
      ...(source ? { source } : {}),
      ...(parts.length ? { message: { direction: 'outgoing', parts } } : {}),
    };
  }
  if (operation === 'createReaction' && typeof args.emoji === 'string') {
    return {
      ...(source ? { source } : {}),
      message: { direction: 'outgoing', parts: [{ kind: 'face', text: args.emoji }] },
    };
  }
  return source ? { source } : undefined;
}

/** High-level SDK v3 Discord display projector (operation-oriented). */
export const discordDisplay: AppDisplayProjector = {
  platform: 'discord',
  event: event => projectDiscordEvent(event),
  action: (operation, args, _result, imageUrl) => projectDiscordActionParts(operation, args, imageUrl),
};

/** Platform-level display projector for offline/historical Discord records. */
export const discordDisplayProjector: DisplayProjector = {
  platform: 'discord',
  projectEvent: event => projectDiscordEvent(event as AppEvent),
  projectAction(action, imageUrl) {
    const operation = action.kind.includes('__') ? action.kind.slice(action.kind.indexOf('__') + 2) : action.kind;
    if (!action.conversation?.startsWith('discord:') && typeof action.args.channel_id !== 'string') return undefined;
    return projectDiscordActionParts(operation, action.args, imageUrl, action.conversation);
  },
};

/** Instance-scoped SDK v3 display projector preserving canonical `action.conversation` when present. */
export function createDiscordDisplayProjector(instanceId: string): AppDisplayProjector {
  const prefix = `${instanceId}__`;
  return {
    platform: 'discord',
    event: event => projectDiscordEvent(event),
    projectAction(action, imageUrl) {
      if (!action.kind.startsWith(prefix)) return undefined;
      const operation = action.kind.slice(prefix.length);
      return projectDiscordActionParts(operation, action.args, imageUrl, action.conversation);
    },
  };
}
