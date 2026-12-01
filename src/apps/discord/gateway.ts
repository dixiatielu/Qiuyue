const FATAL_CLOSE_CODES = new Set([4004, 4010, 4011, 4012, 4013, 4014]);
const RESET_SESSION_CLOSE_CODES = new Set([1000, 1001, 4003, 4005, 4007, 4009]);
const DISCORD_GATEWAY_HOSTS = /(^|\.)(discord\.gg|discord\.com)$/;

export function validateGatewayUrl(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error('discord.gatewayUrl must be a valid ws:// or wss:// URL.');
  }
  if (!['ws:', 'wss:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.hash) {
    throw new Error('discord.gatewayUrl must be a ws:// or wss:// URL without credentials or fragment.');
  }
  return parsed.href;
}

function resolveResumeUrl(raw: unknown, configuredUrl: string): string | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  let candidate: URL;
  let base: URL;
  try {
    candidate = new URL(raw.trim());
    base = new URL(configuredUrl);
  } catch {
    return undefined;
  }
  if (!['ws:', 'wss:'].includes(candidate.protocol) || candidate.username || candidate.password || candidate.hash) return undefined;
  const host = candidate.hostname.toLowerCase();
  if (host !== base.hostname.toLowerCase() && !DISCORD_GATEWAY_HOSTS.test(host)) return undefined;
  if (!candidate.searchParams.has('v')) candidate.searchParams.set('v', '10');
  if (!candidate.searchParams.has('encoding')) candidate.searchParams.set('encoding', 'json');
  return candidate.href;
}

export interface DiscordGatewayOptions {
  gatewayUrl: string;
  token: string;
  accountId: string;
  intents: number;
  onDispatch: (eventName: string, data: any, seq: number | null) => void;
  onReconnect?: (resumed: boolean) => void;
  onLog?: (level: 'info' | 'warn' | 'error', message: string) => void;
  WebSocketImpl?: typeof WebSocket;
  connectTimeoutMs?: number;
  reconnectBaseDelayMs?: number;
}

interface GatewayPayload {
  op: number;
  d: any;
  s?: number | null;
  t?: string | null;
}

export class DiscordGatewayClient {
  private readonly configuredUrl: string;
  private socket?: WebSocket;
  private heartbeatTimer?: ReturnType<typeof setInterval>;
  private initialHeartbeatTimer?: ReturnType<typeof setTimeout>;
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  private seq: number | null = null;
  private sessionId?: string;
  private resumeUrl?: string;
  private awaitingAck = false;
  private closed = false;
  private reconnectAttempt = 0;
  private readyResolved = false;
  private lifetimeSignal?: AbortSignal;
  private abortHandler?: () => void;

  constructor(private readonly options: DiscordGatewayOptions) {
    this.configuredUrl = validateGatewayUrl(options.gatewayUrl);
  }

  private clearHeartbeat() {
    if (this.initialHeartbeatTimer) {
      clearTimeout(this.initialHeartbeatTimer);
      this.initialHeartbeatTimer = undefined;
    }
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
    this.awaitingAck = false;
  }

  private clearReconnect() {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
  }

  private sendPayload(payload: { op: number; d: unknown }) {
    const ws = this.socket;
    if (!ws || ws.readyState !== 1) return;
    ws.send(JSON.stringify(payload));
  }

  private sendHeartbeat() {
    if (this.awaitingAck) {
      this.options.onLog?.('warn', 'Discord gateway heartbeat ACK missed; reconnecting.');
      this.clearHeartbeat();
      try {
        this.socket?.close(4000, 'Heartbeat timeout');
      } catch {
        /* ignore */
      }
      return;
    }
    this.awaitingAck = true;
    this.sendPayload({ op: 1, d: this.seq });
  }

  private startHeartbeat(intervalMs: number) {
    this.clearHeartbeat();
    const interval = Math.max(50, Math.floor(intervalMs));
    const firstDelay = Math.max(10, Math.min(interval, Math.floor(interval * (0.2 + Math.random() * 0.5))));
    this.initialHeartbeatTimer = setTimeout(() => {
      this.initialHeartbeatTimer = undefined;
      if (this.closed) return;
      this.sendHeartbeat();
      this.heartbeatTimer = setInterval(() => {
        if (this.closed) {
          this.clearHeartbeat();
          return;
        }
        this.sendHeartbeat();
      }, interval);
      this.heartbeatTimer.unref?.();
    }, firstDelay);
    this.initialHeartbeatTimer.unref?.();
  }

  private scheduleReconnect() {
    if (this.closed || this.lifetimeSignal?.aborted) return;
    this.clearReconnect();
    const baseDelay = Math.max(10, this.options.reconnectBaseDelayMs ?? 1000);
    const delayMs = Math.min(30_000, baseDelay * Math.pow(2, Math.min(this.reconnectAttempt, 5)));
    this.reconnectAttempt++;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      if (this.closed || this.lifetimeSignal?.aborted) return;
      this.openSocket();
    }, delayMs);
    this.reconnectTimer.unref?.();
  }

  private openSocket(onReady?: () => void, onFail?: (error: Error) => void) {
    if (this.closed || this.lifetimeSignal?.aborted) {
      onFail?.(new Error('Discord gateway stopped before connecting.'));
      return;
    }
    this.clearHeartbeat();
    const WsCtor = this.options.WebSocketImpl ?? globalThis.WebSocket;
    const url = this.sessionId && this.resumeUrl ? this.resumeUrl : this.configuredUrl;
    let ws: WebSocket;
    try {
      ws = new WsCtor(url);
    } catch {
      const error = new Error('Failed to open Discord gateway WebSocket.');
      if (!this.readyResolved) onFail?.(error);
      else this.scheduleReconnect();
      return;
    }
    this.socket = ws;

    const handleFrame = (raw: string) => {
      if (this.socket !== ws || this.closed) return;
      let payload: GatewayPayload;
      try {
        payload = JSON.parse(raw) as GatewayPayload;
      } catch {
        return;
      }

      if (typeof payload.s === 'number') this.seq = payload.s;

      switch (payload.op) {
        case 10: {
          // HELLO
          const interval = Number(payload.d?.heartbeat_interval);
          if (Number.isFinite(interval) && interval > 0) this.startHeartbeat(interval);
          if (this.sessionId && this.seq !== null) {
            this.sendPayload({
              op: 6, // RESUME
              d: { token: this.options.token, session_id: this.sessionId, seq: this.seq },
            });
          } else {
            this.sendPayload({
              op: 2, // IDENTIFY
              d: {
                token: this.options.token,
                intents: this.options.intents,
                properties: {
                  os: process.platform,
                  browser: 'qiuyue-digital-life',
                  device: 'qiuyue-digital-life',
                },
              },
            });
          }
          break;
        }
        case 1: {
          // HEARTBEAT request
          this.sendPayload({ op: 1, d: this.seq });
          break;
        }
        case 11: {
          // HEARTBEAT_ACK
          this.awaitingAck = false;
          break;
        }
        case 7: {
          // RECONNECT
          this.clearHeartbeat();
          try {
            ws.close(4000, 'Server requested reconnect');
          } catch {
            /* ignore */
          }
          break;
        }
        case 9: {
          // INVALID_SESSION
          const resumable = payload.d === true;
          if (!resumable) {
            this.sessionId = undefined;
            this.resumeUrl = undefined;
            this.seq = null;
          }
          this.clearHeartbeat();
          try {
            ws.close(4000, 'Invalid session');
          } catch {
            /* ignore */
          }
          break;
        }
        case 0: {
          // DISPATCH
          const eventName = typeof payload.t === 'string' ? payload.t : '';
          if (!eventName) break;
          if (eventName === 'READY') {
            const botId = String(payload.d?.user?.id ?? '');
            if (botId !== this.options.accountId) {
              this.closed = true;
              this.clearHeartbeat();
              try {
                ws.close(1000, 'Account mismatch');
              } catch {
                /* ignore */
              }
              const message = `Discord Gateway READY user (${botId || 'unknown'}) does not match configured accountId (${this.options.accountId}).`;
              this.options.onLog?.('error', message);
              onFail?.(new Error(message));
              return;
            }
            if (typeof payload.d?.session_id === 'string') this.sessionId = payload.d.session_id;
            this.resumeUrl = resolveResumeUrl(payload.d?.resume_gateway_url, this.configuredUrl);
            this.reconnectAttempt = 0;
            const wasReady = this.readyResolved;
            this.readyResolved = true;
            this.options.onDispatch(eventName, payload.d, this.seq);
            if (!wasReady) onReady?.();
            else this.options.onReconnect?.(false);
            break;
          }
          if (eventName === 'RESUMED') {
            this.reconnectAttempt = 0;
            this.options.onReconnect?.(true);
          }
          this.options.onDispatch(eventName, payload.d, this.seq);
          break;
        }
        default:
          break;
      }
    };

    ws.addEventListener('message', event => {
      if (typeof event.data === 'string') {
        handleFrame(event.data);
      } else if (event.data instanceof ArrayBuffer) {
        handleFrame(Buffer.from(event.data).toString('utf8'));
      } else if (event.data && typeof (event.data as Blob).text === 'function') {
        void (event.data as Blob).text().then(handleFrame).catch(() => {});
      }
    });

    ws.addEventListener('error', () => {
      // Errors are always followed by close; never leak token or internal URL details.
      this.options.onLog?.('warn', 'Discord gateway socket error.');
    });

    ws.addEventListener('close', event => {
      if (this.socket === ws) this.socket = undefined;
      this.clearHeartbeat();
      if (this.closed || this.lifetimeSignal?.aborted) return;

      const code = typeof event.code === 'number' ? event.code : 1006;
      if (FATAL_CLOSE_CODES.has(code)) {
        this.closed = true;
        const message =
          code === 4004
            ? 'Discord gateway authentication failed (close code 4004); check the configured bot token.'
            : code === 4014
              ? 'Discord gateway disallowed intents (close code 4014); enable MESSAGE_CONTENT in the Discord Developer Portal or lower intents.'
              : `Discord gateway closed with fatal code ${code}.`;
        this.options.onLog?.('error', message);
        if (!this.readyResolved) onFail?.(new Error(message));
        return;
      }

      if (!this.readyResolved) {
        onFail?.(new Error(`Discord gateway closed before READY (code ${code}).`));
        return;
      }

      if (RESET_SESSION_CLOSE_CODES.has(code)) {
        this.sessionId = undefined;
        this.resumeUrl = undefined;
        this.seq = null;
      }
      this.scheduleReconnect();
    });
  }

  start(signal: AbortSignal): Promise<void> {
    if (signal.aborted) return Promise.reject(new Error('Discord gateway aborted before start.'));
    this.lifetimeSignal = signal;
    this.closed = false;
    this.readyResolved = false;

    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const timeoutMs = this.options.connectTimeoutMs ?? 30_000;
      const connectTimer = setTimeout(() => {
        if (settled) return;
        settled = true;
        void this.stop();
        reject(new Error('Timed out waiting for Discord Gateway READY.'));
      }, timeoutMs);
      connectTimer.unref?.();

      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(connectTimer);
        if (err) reject(err);
        else resolve();
      };

      this.abortHandler = () => {
        void this.stop();
        finish(new Error('Discord gateway stopped.'));
      };
      signal.addEventListener('abort', this.abortHandler, { once: true });

      this.openSocket(() => finish(), err => finish(err));
    });
  }

  async stop(): Promise<void> {
    this.closed = true;
    this.clearHeartbeat();
    this.clearReconnect();
    if (this.lifetimeSignal && this.abortHandler) {
      this.lifetimeSignal.removeEventListener('abort', this.abortHandler);
      this.abortHandler = undefined;
    }
    const ws = this.socket;
    this.socket = undefined;
    if (ws && (ws.readyState === 0 || ws.readyState === 1)) {
      try {
        ws.close(1000, 'App shutdown');
      } catch {
        /* ignore */
      }
    }
  }
}
