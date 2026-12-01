import {
  SnowLumaWebSocketClient,
  SnowLumaApiError,
  fromCQString,
  type SnowLumaAction,
  type SnowLumaStreamAction,
} from '@snowluma/sdk';
import {
  ActionNotDispatchedError,
  NativeApiError,
  type AppContext,
  type AppPublishEvent,
} from '../../app-sdk.js';
import { errorText, isHeartbeat } from '../../domain.js';
import { conversationRef } from '../../identity.js';
import { digest, type Store } from '../../store.js';
import type { SnowlumaActionDefinition } from './catalog.js';
import type { SnowlumaSettings } from './manifest.js';

/** Minimal SnowLuma WebSocket client contract (implemented by `SnowLumaWebSocketClient` and testable with mocks). */
export interface SnowLumaClientLike {
  readonly isConnected: boolean;
  connect(): Promise<void>;
  close(): void;
  getLoginInfo(): Promise<{ user_id: number | string; nickname?: string }>;
  raw(action: string, params?: Record<string, unknown>, options?: { signal?: AbortSignal }): Promise<any>;
  stream(action: string, params?: Record<string, unknown>, options?: { signal?: AbortSignal }): AsyncIterable<unknown>;
  onEvent(handler: (raw: Record<string, unknown>) => void): unknown;
  on(event: 'open' | 'close' | 'error', handler: (...args: any[]) => void): unknown;
}

export interface SnowlumaClientFactoryOptions {
  readonly instanceId: string;
  readonly accountId: string;
  readonly url: string;
  readonly accessToken?: string;
  readonly reconnect: boolean;
  readonly requestTimeoutMs: number;
}

/** Preserve the native error envelope and distinguish a confirmed rejection from an unknown outcome (ADR-0008). */
export class SnowLumaActionError extends NativeApiError {
  readonly retcode: number;
  readonly wording?: string;
  constructor(response: SnowLumaApiError['response'], private operation?: string) {
    super(response, response.wording || `SnowLuma API failed with retcode ${response.retcode}`);
    this.retcode = response.retcode;
    this.wording = response.wording;
  }
  override definitelyFailed(action?: string): boolean {
    // Use the native operation, even when the host dispatches an instance-prefixed tool name.
    const op = this.operation ?? (action?.includes('__') ? action.slice(action.indexOf('__') + 2) : action);
    return [400, 401, 403, 1400, 1401, 1403].includes(this.retcode)
      || (op === 'set_diy_online_status' && this.retcode === 100 && this.wording === 'set status fail');
  }
}

/**
 * Normalize a raw OneBot / SnowLuma push event into an `AppPublishEvent` for `ctx.publish(...)`.
 * Settles QQ-native addressing, own-echo detection, ambient attention, and conversation identity at ingestion.
 */
export function normalizeSnowlumaEvent(
  raw: Record<string, any>,
  accountId: string,
  sent: (id: number) => boolean = () => false,
): AppPublishEvent | undefined {
  if (raw.self_id == null || String(raw.self_id) !== accountId || typeof raw.post_type !== 'string' || !raw.post_type) {
    return undefined;
  }
  const isMessage = raw.post_type === 'message' || raw.post_type === 'message_sent';
  const optionalId = (value: unknown) =>
    value != null && Number.isSafeInteger(Number(value)) && Number(value) > 0 ? Number(value) : undefined;
  const groupId = optionalId(raw.group_id);
  // A private poke names the other person as user_id even when this account poked; sender_id is who poked.
  const actorId = optionalId(raw.notice_type === 'notify' && raw.sub_type === 'poke' ? raw.sender_id ?? raw.user_id : raw.user_id);
  const segments = !isMessage ? [] : typeof raw.message === 'string' ? fromCQString(raw.message).toSegments() : raw.message;
  const message = Array.isArray(segments) ? segments : [];
  const text = message.map((segment: any) => {
    if (segment.type === 'text') return String(segment.data?.text ?? '');
    if (segment.type === 'at') return `[@${segment.data?.qq}]`;
    if (segment.type === 'reply') return `[Quoted message ${segment.data?.id}]`;
    if (segment.type === 'face') return `[face ${segment.data?.id}]`;
    return `[${segment.type}]`;
  }).join('') || String(raw.raw_message ?? raw.notice_type ?? raw.request_type ?? raw.meta_event_type ?? raw.post_type);

  const eventType = raw.notice_type ?? raw.request_type ?? raw.meta_event_type;
  const kind = isMessage
    ? 'message'
    : [raw.post_type, eventType, raw.sub_type ?? ''].filter(value => value !== undefined).join(':');

  const self = (value: unknown) => value != null && String(value) === accountId;
  // A notice names whom it is about as user_id. When someone else did it, such as recalling its message or muting it, it is not the account's own act.
  const byAnother = raw.operator_id != null && Number(raw.operator_id) > 0 && !self(raw.operator_id);
  const own = (self(actorId) && !byAnother) || raw.post_type === 'message_sent';
  const type: 'group' | 'private' = groupId !== undefined && raw.message_type !== 'private' ? 'group' : 'private';
  // A private poke belongs to the chat with the other person, whichever of the two poked.
  const peer = type === 'private' && kind === 'notice:notify:poke'
    ? [raw.user_id, raw.target_id, raw.sender_id].find(id => id != null && Number(id) > 0 && !self(id))
    : undefined;
  const target = type === 'group' ? groupId : raw.post_type === 'message_sent' ? raw.target_id ?? actorId : peer ?? actorId;

  const addressed = kind.startsWith('notice:')
    ? (self(raw.target_id) && !own) || (self(raw.user_id) && raw.operator_id != null && !self(raw.operator_id))
    : kind === 'message' && !own && (
        type === 'private'
        || message.some((segment: any) =>
          (segment.type === 'at' && self(segment.data?.qq))
          || (segment.type === 'reply' && sent(Number(segment.data?.id))),
        )
      );

  const ambient = kind === 'notice:notify:input_status'
    || kind.startsWith('notice:group_msg_emoji_like:')
    || (kind === 'notice:notify:poke' && own);
  const attention: AppPublishEvent['attention'] = isHeartbeat(kind) ? 'transport' : ambient ? 'ambient' : 'normal';
  const conversationName = typeof raw.group_name === 'string' && raw.group_name ? raw.group_name : undefined;
  const messageId = kind === 'message' && raw.message_id != null ? String(raw.message_id) : undefined;
  const ephemeral = kind === 'notice:notify:input_status' ? true : undefined;
  const hasConversation = target !== undefined && (kind === 'message' || kind.startsWith('notice:') || (groupId !== undefined && kind === 'perception_gap'));
  const conversationKey = raw.message_type !== 'private' && groupId !== undefined
    ? `group:${groupId}`
    : actorId === undefined
      ? undefined
      : `private:${actorId}`;
  const key = isMessage && raw.message_id != null && conversationKey !== undefined
    ? `${conversationKey}:message:${raw.message_id}`
    : `${isMessage ? 'message' : raw.post_type}:${digest(raw)}`;
  const actorName = typeof raw.sender?.card === 'string' && raw.sender.card
    ? raw.sender.card
    : typeof raw.sender?.nickname === 'string' && raw.sender.nickname
      ? raw.sender.nickname
      : undefined;

  return {
    key,
    kind,
    at: Number.isFinite(Number(raw.time)) ? Number(raw.time) * 1000 : Date.now(),
    text,
    payload: isMessage ? { ...raw, message } : { ...raw },
    own,
    addressed,
    attention,
    ...(actorId !== undefined ? { actor: String(actorId), ...(actorName !== undefined ? { actorName } : {}) } : {}),
    ...(messageId !== undefined ? { messageId } : {}),
    ...(ephemeral ? { ephemeral } : {}),
    ...(hasConversation
      ? {
          conversation: { type, id: String(target) },
          ...(conversationName ? { conversationName } : {}),
        }
      : {}),
  };
}

export function createDefaultSnowlumaClient(options: SnowlumaClientFactoryOptions): SnowLumaClientLike {
  const client = new SnowLumaWebSocketClient({
    url: options.url,
    accessToken: options.accessToken,
    reconnect: options.reconnect,
    requestTimeoutMs: options.requestTimeoutMs,
  });
  return {
    get isConnected() { return client.isConnected; },
    connect: () => client.connect(),
    close: () => client.close(),
    getLoginInfo: () => client.getLoginInfo(),
    raw: (action, params, opts) => client.raw(action as SnowLumaAction, params as never, opts),
    stream: (action, params, opts) => client.stream(action as SnowLumaStreamAction, params as never, opts),
    onEvent: handler => client.onEvent(raw => handler(raw as Record<string, unknown>)),
    on: (event, handler) => client.on(event, handler as never),
  };
}

export interface SnowLumaConnectionOptions {
  readonly ctx: AppContext;
  readonly accountId: string;
  readonly settings: SnowlumaSettings;
  readonly actionsByName: ReadonlyMap<string, SnowlumaActionDefinition>;
  readonly client: SnowLumaClientLike;
  readonly store?: Store;
  readonly onEvent?: () => void;
}

/**
 * Manages the SnowLuma WebSocket lifecycle: self-ID verification, reconnect & perception-gap
 * recovery (ADR-0007 / ADR-0011), streaming byte limits, and ADR-0008 error classification.
 */
export class SnowLumaConnection {
  private verified = false;
  private connectedOnce = false;
  private closing = false;
  private recovery?: Promise<void>;
  /** Counts connection drops so a recovery can detect that the connection it verified is gone. */
  private drops = 0;
  private anchors = new Map<number, number | undefined>();

  constructor(private readonly options: SnowLumaConnectionOptions) {
    const { client, ctx, accountId, store, onEvent } = options;
    client.onEvent(raw => {
      if (this.closing || !this.verified) return;
      const event = normalizeSnowlumaEvent(
        raw,
        accountId,
        id => store?.sentMessage(id, { platform: 'qq', accountId }) ?? false,
      );
      if (!event) return;
      try {
        ctx.publish(event);
        onEvent?.();
      } catch (error) {
        if (!this.closing) ctx.log('error', `publish_error: ${errorText(error)}`);
      }
    });
    client.on('close', () => {
      this.verified = false;
      this.drops++;
      if (!this.closing) {
        this.captureAnchors();
        ctx.log('warn', 'connection_closed');
      }
    });
    client.on('error', error => {
      if (!this.closing) {
        ctx.log('error', `connection_error: ${errorText(error)}`);
      }
    });
    client.on('open', () => {
      if (this.connectedOnce && !this.closing) {
        try {
          ctx.background(async () => {
            await this.recover();
          });
        } catch (error) {
          if (!this.closing) ctx.log('error', `recovery_error: ${errorText(error)}`);
        }
      }
    });
  }

  get isVerified(): boolean {
    return this.verified && this.options.client.isConnected;
  }

  private captureAnchors(): void {
    const { settings, store, accountId } = this.options;
    if (!store) return;
    for (const group of settings.groups) {
      this.anchors.set(
        group,
        store.latestGroupMessage(conversationRef({ platform: 'qq', accountId }, 'group', String(group))),
      );
    }
  }

  async connect(): Promise<void> {
    this.captureAnchors();
    await this.options.client.connect();
    this.connectedOnce = true;
    await this.recover();
  }

  async close(): Promise<void> {
    this.closing = true;
    this.verified = false;
    this.options.client.close();
    await this.recovery?.catch(() => {});
  }

  recover(): Promise<void> {
    this.recovery ??= (async () => {
      let drops: number;
      do {
        drops = this.drops;
        await this.verifyAndRecover(() => this.closing || drops !== this.drops);
      } while (drops !== this.drops && !this.closing && this.options.client.isConnected);
    })().finally(() => {
      this.recovery = undefined;
    });
    return this.recovery;
  }

  private async verifyAndRecover(stale: () => boolean): Promise<void> {
    const { client, ctx, accountId, settings, store, onEvent } = this.options;
    const login = await client.getLoginInfo();
    if (stale()) return;
    if (String(login.user_id) !== accountId) {
      client.close();
      throw new Error('The SnowLuma account does not match the configured account.');
    }
    this.verified = true;
    ctx.log('info', 'connection_opened');
    ctx.publish({
      key: `gap:snowluma:${accountId}:${Date.now()}`,
      kind: 'perception_gap',
      at: Date.now(),
      own: true,
      addressed: false,
      attention: 'normal',
      text: 'Connection established or restored: receiving all SnowLuma pushes for the current account. Private chats, requests, notices, meta events, and other pushes during the offline period may not be recovered; group message history recovery is attempted only for configured groups.',
      payload: { historyGroups: settings.groups },
    });

    for (const groupId of settings.groups) {
      const anchor = this.anchors.get(groupId);
      try {
        let messageId = anchor;
        for (let page = 0; page < 10; page++) {
          const history = await client.raw('get_group_msg_history', {
            group_id: groupId,
            message_id: messageId,
            count: 100,
            reverse_order: !anchor,
          });
          if (stale()) return;
          const messages = Array.isArray(history?.messages) ? history.messages : [];
          for (const message of messages) {
            const event = normalizeSnowlumaEvent(
              { ...message, post_type: 'message', self_id: Number(accountId), group_id: groupId },
              accountId,
              id => store?.sentMessage(id, { platform: 'qq', accountId }) ?? false,
            );
            if (event) ctx.publish(event);
          }
          const next = messages.at(-1)?.message_id;
          if (!anchor || messages.length < 100 || next === messageId || next == null) break;
          messageId = Number(next);
        }
      } catch (error) {
        if (stale()) return;
        ctx.log('warn', `history_unavailable (${groupId}): ${errorText(error)}`);
      }
      if (stale()) return;
      ctx.publish({
        key: `gap:qq:${accountId}:${groupId}:${Date.now()}`,
        kind: 'perception_gap',
        at: Date.now(),
        conversation: { type: 'group', id: String(groupId) },
        own: true,
        addressed: false,
        attention: 'normal',
        text: 'Connection established or restored: message history recovery was attempted. Notices and messages outside the recovery scope during the offline period may be incomplete.',
        payload: { anchor: anchor ?? null },
      });
    }
    onEvent?.();
  }

  /** Execute a raw SnowLuma native operation with connection guard, stream byte cap, and ADR-0008 error wrapping. */
  async execute(operation: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    if (signal?.aborted) {
      throw new ActionNotDispatchedError(signal.reason instanceof Error ? signal.reason.message : 'Aborted before dispatch.');
    }
    const action = this.options.actionsByName.get(operation);
    if (!action) {
      throw new ActionNotDispatchedError(`Unknown SnowLuma interface: ${operation}`);
    }
    if (!this.verified || !this.options.client.isConnected) {
      throw new ActionNotDispatchedError('SnowLuma is not connected or the account has not been verified.');
    }
    try {
      if (action.stream) {
        const frames: unknown[] = [];
        let bytes = 0;
        for await (const frame of this.options.client.stream(action.name, args, { signal })) {
          bytes += Buffer.byteLength(JSON.stringify(frame), 'utf8');
          if (bytes > this.options.settings.maxStreamBytes) {
            throw new Error('The SnowLuma stream exceeded maxStreamBytes; remote outcome may be unknown.');
          }
          frames.push(frame);
        }
        return frames;
      }
      return await this.options.client.raw(action.name, args, { signal });
    } catch (error) {
      // Keep SDK-specific errors inside this app; the host sees a structured NativeApiError (ADR-0008).
      if (error instanceof SnowLumaApiError) {
        throw new SnowLumaActionError(error.response, action.name);
      }
      throw error;
    }
  }
}
