import { fromCQString } from '@snowluma/sdk';
import type {
  AppDisplayProjector,
  AppEvent,
} from '../../app-sdk.js';
import {
  displayImageUrl,
  type DisplayImageUrlResolver,
  type DisplayMessage,
  type DisplayMessagePart,
  type DisplayProjector,
} from '../../display-message.js';
import { ui } from '../../ui-language.js';

const SEND_OPERATIONS = new Set(['send_group_msg', 'send_private_msg', 'send_msg']);

const GENERIC_CARD_DESCS = new Set(['QQ小程序', '小程序', '新闻', '分享', '链接', '卡片', 'card']);
const BARE_HOST_URL = /^[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?)+\/\S+$/;

export interface QqJsonCard {
  source?: string;
  title?: string;
  description?: string;
  url?: string;
  previewUrl?: string;
  forwardId?: string;
  prompt?: string;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function cardText(value: unknown, maxLen: number): string | undefined {
  if (typeof value !== 'string') return;
  const cleaned = value.replace(/\s+/g, ' ').trim();
  if (!cleaned) return;
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned;
}

function cleanAppDesc(value: string | undefined): string | undefined {
  return value && !GENERIC_CARD_DESCS.has(value) ? value : undefined;
}

function normalizeCardUrl(value: unknown, allowBareHost = false): string | undefined {
  if (typeof value !== 'string') return;
  const raw = value.replaceAll('&amp;', '&').trim();
  if (!raw) return;
  const candidate = raw.startsWith('//')
    ? `https:${raw}`
    : allowBareHost && !/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw) && BARE_HOST_URL.test(raw)
      ? `https://${raw}`
      : raw;
  try {
    const parsed = new URL(candidate);
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) return;
    return parsed.href;
  } catch {
    return;
  }
}

function firstCardUrl(allowBareHost: boolean, ...values: unknown[]): string | undefined {
  for (const value of values) {
    const normalized = normalizeCardUrl(value, allowBareHost);
    if (normalized) return normalized;
  }
}

/**
 * Parse common QQ Ark/JSON card payloads (`meta.detail_1`, `meta.news`, `meta.music`,
 * `meta.contact`, `meta.detail`, location cards, and generic `meta.<view>` cards) into concise fields.
 */
export function parseQqJsonCard(raw: unknown): QqJsonCard | undefined {
  let parsed: unknown = raw;
  if (typeof raw === 'string') {
    try { parsed = JSON.parse(raw); } catch { return; }
  }
  const card = asRecord(parsed);
  if (!card) return;

  const prompt = cardText(card.prompt, 160);
  const appDesc = cardText(card.desc, 40);
  const meta = asRecord(card.meta);
  let source: string | undefined;
  let title: string | undefined;
  let description: string | undefined;
  let url: string | undefined;
  let previewUrl: string | undefined;
  let forwardId: string | undefined;

  const extractGeneric = (obj: Record<string, unknown>, fallbackSource?: string) => {
    source = cardText(obj.tag ?? obj.source ?? obj.appName ?? obj.app_name, 40) ?? fallbackSource;
    title = cardText(obj.title ?? obj.nickname ?? obj.name, 120);
    description = cardText(obj.desc ?? obj.summary ?? obj.content ?? obj.text ?? obj.contact, 160);
    url = firstCardUrl(false, obj.qqdocurl, obj.jumpUrl, obj.jump_url, obj.url, obj.musicUrl, obj.music_url, obj.link);
    previewUrl = firstCardUrl(true, obj.preview, obj.pic, obj.cover, obj.coverUrl, obj.image, obj.avatar, obj.tagIcon, obj.icon);
  };

  if (meta) {
    const detail1 = asRecord(meta.detail_1);
    const news = asRecord(meta.news);
    const music = asRecord(meta.music);
    const contact = asRecord(meta.contact);
    const detail = asRecord(meta.detail);
    const location = asRecord(meta['Location.Search']) ?? asRecord(meta.location);

    if (detail1) {
      const rawTitle = cardText(detail1.title, 120);
      const rawDesc = cardText(detail1.desc, 160);
      const explicitSource = cardText(detail1.tag ?? detail1.source ?? detail1.appName, 40);
      // QQ mini-apps (Bilibili, Xiaohongshu, etc.) typically put the app name in detail_1.title and content title in detail_1.desc.
      if (!explicitSource && rawTitle && rawDesc && rawTitle.length <= 32) {
        source = rawTitle;
        title = cardText(detail1.desc, 120);
      } else {
        source = explicitSource ?? cleanAppDesc(appDesc);
        title = rawTitle ?? cardText(detail1.desc, 120);
        description = rawTitle ? rawDesc : undefined;
      }
      url = firstCardUrl(false, detail1.qqdocurl, detail1.jumpUrl, detail1.jump_url, detail1.url, detail1.musicUrl, detail1.link);
      previewUrl = firstCardUrl(true, detail1.preview, detail1.pic, detail1.cover, detail1.coverUrl, detail1.image, detail1.icon);
    } else if (news) {
      source = cardText(news.tag ?? news.source ?? news.appName, 40) ?? cleanAppDesc(appDesc);
      title = cardText(news.title, 120);
      description = cardText(news.desc ?? news.summary, 160);
      url = firstCardUrl(false, news.jumpUrl, news.jump_url, news.qqdocurl, news.url, news.link);
      previewUrl = firstCardUrl(true, news.preview, news.pic, news.cover, news.coverUrl, news.image, news.tagIcon, news.icon);
    } else if (music) {
      source = cardText(music.tag ?? music.source, 40) ?? cleanAppDesc(appDesc) ?? '音乐';
      title = cardText(music.title, 120);
      description = cardText(music.desc ?? music.singer, 160);
      url = firstCardUrl(false, music.jumpUrl, music.jump_url, music.musicUrl, music.music_url, music.url, music.qqdocurl);
      previewUrl = firstCardUrl(true, music.preview, music.pic, music.cover, music.image, music.icon);
    } else if (contact) {
      source = cardText(contact.tag, 40) ?? cleanAppDesc(appDesc) ?? '推荐';
      title = cardText(contact.nickname ?? contact.title ?? contact.name, 120);
      description = cardText(contact.contact ?? contact.desc, 160);
      url = firstCardUrl(false, contact.jumpUrl, contact.jump_url, contact.url);
      previewUrl = firstCardUrl(true, contact.avatar, contact.preview, contact.pic, contact.icon);
    } else if (detail && Array.isArray(detail.news)) {
      source = cardText(detail.source, 40) ?? '聊天记录';
      title = cardText(detail.summary, 120);
      const snippets = detail.news
        .slice(0, 3)
        .map(item => asRecord(item) ? cardText(asRecord(item)!.text, 60) : cardText(item, 60))
        .filter((item): item is string => Boolean(item));
      description = snippets.length ? cardText(snippets.join(' / '), 160) : undefined;
      forwardId = cardText(detail.resid ?? detail.resId, 120);
    } else if (detail) {
      extractGeneric(detail, cleanAppDesc(appDesc));
    } else if (location) {
      source = '位置';
      title = cardText(location.name ?? location.title, 120);
      description = cardText(location.address ?? location.desc, 160);
      url = firstCardUrl(false, location.jumpUrl, location.url);
      previewUrl = firstCardUrl(true, location.preview, location.pic, location.icon);
    } else {
      const view = typeof card.view === 'string' ? asRecord(meta[card.view]) : undefined;
      const candidate = view ?? Object.values(meta).map(asRecord).find(Boolean);
      if (candidate) extractGeneric(candidate, cleanAppDesc(appDesc));
    }
  }

  if (description && title && (description === title || title.includes(description))) description = undefined;
  if (source && title && source === title) source = undefined;

  return {
    ...(source ? { source } : {}),
    ...(title ? { title } : {}),
    ...(description ? { description } : {}),
    ...(url ? { url } : {}),
    ...(previewUrl ? { previewUrl } : {}),
    ...(forwardId ? { forwardId } : {}),
    ...(prompt ? { prompt } : {}),
  };
}

/** Format a parsed QQ JSON card into a single concise, safely truncated summary string (without outer `[card ...]`). */
export function formatQqJsonCardSummary(card: QqJsonCard): string {
  const head = card.source && card.title
    ? `${card.source}: ${card.title}`
    : (card.title ?? card.source ?? card.prompt ?? '');
  let body = head;
  if (card.description) body = body ? `${body} — ${card.description}` : card.description;
  if (card.url) {
    const link = card.url.length > 240 ? `${card.url.slice(0, 239)}…` : card.url;
    body = body ? `${body} | ${link}` : link;
  }
  return body;
}

/** Parse OneBot segment arrays or CQ strings into inert display parts; never carries image bytes. */
export function snowlumaMessageParts(
  message: unknown,
  fallback = '',
  imageUrl: DisplayImageUrlResolver = displayImageUrl,
): DisplayMessagePart[] {
  if (typeof message === 'string') {
    if (!message.includes('[CQ:')) return [{ kind: 'text', text: message }];
    try { message = fromCQString(message).toSegments(); } catch { return [{ kind: 'text', text: message as string }]; }
  }
  if (!Array.isArray(message) || !message.length) return fallback ? [{ kind: 'text', text: fallback }] : [];
  return message.slice(0, 80).map((part): DisplayMessagePart => {
    const data = part?.data ?? {};
    const text = (value: unknown) => typeof value === 'string' || typeof value === 'number' ? String(value).slice(0, 8000) : '';
    switch (part?.type) {
      case 'text': return { kind: 'text', text: text(data.text) };
      case 'image': case 'mface': return { kind: 'image', text: text(data.summary), url: imageUrl(data.url) ?? imageUrl(data.file) };
      case 'at': return { kind: 'mention', text: text(data.name || data.qq) };
      case 'reply': return { kind: 'reply', text: text(data.text || data.id) };
      case 'face': return { kind: 'face', text: text(data.name || data.id) };
      case 'record': case 'video': case 'file': case 'forward': return { kind: part.type, text: text(data.name || data.summary) };
      case 'json': {
        const card = parseQqJsonCard(data.data);
        const summary = card ? formatQqJsonCardSummary(card) : '';
        const cardUrl = card ? imageUrl(card.previewUrl) ?? imageUrl(card.url) : undefined;
        return { kind: 'card', text: summary, ...(cardUrl ? { url: cardUrl } : {}) };
      }
      default: return { kind: 'attachment', text: text(part?.type) };
    }
  });
}

export function snowlumaOutgoingMessage(
  kind: string,
  args: Record<string, unknown>,
  imageUrl: DisplayImageUrlResolver = displayImageUrl,
  result?: unknown,
): DisplayMessage | undefined {
  const operation = kind.includes('__') ? kind.slice(kind.indexOf('__') + 2) : kind;
  if (SEND_OPERATIONS.has(operation)) {
    return { direction: 'outgoing', parts: snowlumaMessageParts(args.message, '', imageUrl) };
  }
  if (operation === 'share_qzone_post' || operation === 'share_qzone_feed') {
    const card = result && typeof result === 'object' ? (result as { card?: unknown }).card : undefined;
    if (typeof card === 'string' && card) {
      return { direction: 'outgoing', parts: snowlumaMessageParts([{ type: 'json', data: { data: card } }], '', imageUrl) };
    }
  }
  return undefined;
}

function projectQqEvent(event: AppEvent, imageUrl: DisplayImageUrlResolver) {
  if (event.source && event.source.platform !== 'qq') return;
  const payload = event.payload as Record<string, any>;
  if (!event.source && typeof payload.post_type !== 'string') return;
  const sender = payload.sender as { card?: string; nickname?: string } | undefined;
  const senderName = event.source?.actorName || sender?.card || sender?.nickname || event.source?.actor;
  const sourceName = event.source?.conversationName || (typeof payload.group_name === 'string' ? payload.group_name : undefined);
  const parts = event.kind === 'message' ? snowlumaMessageParts(payload.message, event.text, imageUrl) : undefined;
  return {
    sender: senderName,
    sourceName,
    ...(parts ? { message: { direction: event.source?.own ? 'outgoing' as const : 'incoming' as const, parts } } : {}),
  };
}

function projectQqActionFields(
  operation: string,
  args: Record<string, unknown>,
  result: unknown,
  imageUrl: DisplayImageUrlResolver,
  conversation?: string,
) {
  const message = snowlumaOutgoingMessage(operation, args, imageUrl, result);
  const source = args.group_id
    ? ui(`Group ${args.group_id}`, `群 ${args.group_id}`)
    : args.user_id
      ? ui(`Private chat ${args.user_id}`, `私聊 ${args.user_id}`)
      : undefined;
  if (!message && !source && !conversation?.startsWith('qq:')) return;
  return {
    source: source ?? conversation,
    ...(message ? { message } : {}),
  };
}

/** Create an App SDK v3 display projector scoped to a SnowLuma instance. */
export function createSnowlumaDisplayProjector(): AppDisplayProjector {
  return {
    platform: 'qq',
    event(event, imageUrl) {
      return projectQqEvent(event, imageUrl);
    },
    action(operation, args, result, imageUrl) {
      return projectQqActionFields(operation, args, result, imageUrl);
    },
  };
}

/** Standalone low-level DisplayProjector for offline/historical QQ event & action projection. */
export const snowlumaDisplayProjector: DisplayProjector = {
  platform: 'qq',
  projectEvent(event, imageUrl) {
    return projectQqEvent(event as AppEvent, imageUrl);
  },
  projectAction(action, imageUrl) {
    const operation = action.kind.includes('__')
      ? action.kind.slice(action.kind.indexOf('__') + 2)
      : action.kind.startsWith('app:')
        ? action.kind.split(':').at(-1) ?? action.kind
        : action.kind;
    return projectQqActionFields(operation, action.args, action.result, imageUrl, action.conversation);
  },
};
