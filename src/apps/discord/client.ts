import { readFile, stat } from 'node:fs/promises';
import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ActionNotDispatchedError, NativeApiError } from '../../app-sdk.js';
import { DISCORD_OPERATION_MAP, type DiscordOperationSpec } from './catalog.js';

const USER_AGENT = 'DiscordBot (https://github.com/qiuyue-digital-life, 1.0.0)';
const MAX_RESPONSE_BYTES = 32_000_000;
const DEFINITE_FAILURE_STATUSES = new Set([400, 401, 403, 404]);
const ALLOWED_CDN_HOSTS = /(^|\.)(discordapp\.com|discordapp\.net|discord\.com)$/;

export function validateApiBaseUrl(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error('discord.apiBaseUrl must be a valid HTTP/HTTPS URL.');
  }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error('discord.apiBaseUrl must be an HTTP/HTTPS URL without credentials, query, or fragment.');
  }
  return parsed.href.replace(/\/+$/, '');
}

export function safeDiscordCdnUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    return undefined;
  }
  if (!['https:', 'http:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.port) return undefined;
  if (!ALLOWED_CDN_HOSTS.test(parsed.hostname.toLowerCase())) return undefined;
  return parsed.href;
}

function redactSecret(text: string, token: string): string {
  if (!token) return text;
  return text.split(token).join('[REDACTED]');
}

interface UploadSpec {
  bytes: Buffer;
  filename: string;
  contentType: string;
  description?: string;
}

export class DiscordRestClient {
  private readonly base: string;
  constructor(
    apiBaseUrl: string,
    private readonly token: string,
    private readonly fetcher: typeof fetch = fetch,
    private readonly maxFileBytes = 25_000_000,
  ) {
    this.base = validateApiBaseUrl(apiBaseUrl);
  }

  private async readUpload(item: unknown, signal?: AbortSignal): Promise<UploadSpec> {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new ActionNotDispatchedError(
        'Discord file uploads must be a resolved drawing:<uuid> reference or an upload object { file, filename?, contentType?, description? }.',
      );
    }
    const record = item as Record<string, unknown>;
    const contentType = typeof record.contentType === 'string' && record.contentType.trim() ? record.contentType.trim() : 'application/octet-stream';
    const description = typeof record.description === 'string' && record.description.trim() ? record.description.trim().slice(0, 1024) : undefined;

    if (typeof record.dataBase64 === 'string') {
      const bytes = Buffer.from(record.dataBase64, 'base64');
      if (!bytes.length || bytes.length > this.maxFileBytes) {
        throw new ActionNotDispatchedError('Upload exceeds the configured file size limit or is empty.');
      }
      const filename = typeof record.filename === 'string' && record.filename.trim() ? basename(record.filename.trim()) : 'upload.bin';
      return { bytes, filename, contentType, ...(description ? { description } : {}) };
    }

    if (typeof record.file !== 'string' || !record.file.trim()) {
      throw new ActionNotDispatchedError('Discord file upload object must specify a readable local file path.');
    }
    const filePath = record.file.startsWith('file:') ? fileURLToPath(record.file) : record.file;
    let bytes: Buffer;
    try {
      const info = await stat(filePath);
      if (!info.isFile() || info.size > this.maxFileBytes) throw new Error('limit');
      bytes = await readFile(filePath, { signal });
      if (bytes.length > this.maxFileBytes) throw new Error('limit');
    } catch {
      signal?.throwIfAborted();
      throw new ActionNotDispatchedError('Cannot read this upload file, or it exceeds the configured file size limit.');
    }
    const filename = typeof record.filename === 'string' && record.filename.trim() ? basename(record.filename.trim()) : basename(filePath) || 'upload.bin';
    return { bytes, filename, contentType, ...(description ? { description } : {}) };
  }

  private buildUrl(spec: DiscordOperationSpec, args: Record<string, unknown>): { url: string; remaining: Record<string, unknown> } {
    const remaining: Record<string, unknown> = { ...args };
    let path = spec.path;
    for (const key of spec.pathParams ?? []) {
      const raw = remaining[key];
      delete remaining[key];
      if (typeof raw !== 'string' || !raw || raw.includes('/') || raw.includes('..') || raw.includes('\\')) {
        throw new ActionNotDispatchedError(`Invalid or missing Discord path parameter: ${key}.`);
      }
      path = path.replace(`{${key}}`, encodeURIComponent(raw));
    }
    const query = new URLSearchParams();
    for (const key of spec.queryParams ?? []) {
      const raw = remaining[key];
      delete remaining[key];
      if (raw !== undefined && raw !== null) query.set(key, String(raw));
    }
    const qs = query.toString();
    return { url: `${this.base}${path}${qs ? `?${qs}` : ''}`, remaining };
  }

  async call(operation: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<any> {
    if (signal?.aborted) throw new ActionNotDispatchedError('Discord request aborted before dispatch.');
    const spec = DISCORD_OPERATION_MAP.get(operation);
    if (!spec) throw new ActionNotDispatchedError(`Unknown Discord REST operation: ${operation}.`);
    if (!this.token) throw new ActionNotDispatchedError('Discord bot token is not configured.');

    const { url, remaining } = this.buildUrl(spec, args);
    const headers: Record<string, string> = {
      'User-Agent': USER_AGENT,
      Accept: 'application/json',
    };
    // executeWebhook authenticates by webhook_token in URL; all other endpoints use Bot token.
    if (operation !== 'executeWebhook') {
      headers.Authorization = `Bot ${this.token}`;
    }

    if (spec.auditReason && typeof remaining.audit_log_reason === 'string') {
      headers['X-Audit-Log-Reason'] = encodeURIComponent(remaining.audit_log_reason);
    }
    delete remaining.audit_log_reason;

    let body: BodyInit | undefined;
    const rawFiles = spec.multipart && Array.isArray(remaining.files) ? remaining.files : undefined;
    delete remaining.files;

    if (rawFiles?.length) {
      const uploads = await Promise.all(rawFiles.map(item => this.readUpload(item, signal)));
      const form = new FormData();
      const existingMeta = Array.isArray(remaining.attachments) ? (remaining.attachments as Record<string, unknown>[]) : [];
      const mergedAttachments = uploads.map((upload, index) => ({
        ...(existingMeta[index] && typeof existingMeta[index] === 'object' ? existingMeta[index] : {}),
        id: index,
        filename: upload.filename,
        ...(upload.description ? { description: upload.description } : {}),
      }));
      const payloadJson: Record<string, unknown> = { ...remaining, attachments: mergedAttachments };
      form.append('payload_json', JSON.stringify(payloadJson));
      for (const [index, upload] of uploads.entries()) {
        form.append(`files[${index}]`, new Blob([new Uint8Array(upload.bytes)], { type: upload.contentType }), upload.filename);
      }
      body = form;
    } else if (spec.method !== 'GET' && spec.method !== 'DELETE' && Object.keys(remaining).length > 0) {
      headers['Content-Type'] = 'application/json';
      body = JSON.stringify(remaining);
    }

    if (signal?.aborted) throw new ActionNotDispatchedError('Discord request aborted before dispatch.');

    let response: Response;
    try {
      response = await this.fetcher(url, {
        method: spec.method,
        headers,
        ...(body !== undefined ? { body } : {}),
        signal: AbortSignal.any([AbortSignal.timeout(30_000), ...(signal ? [signal] : [])]),
        redirect: 'error',
      });
    } catch {
      throw new NativeApiError(
        { message: 'Discord transport failed; execution outcome is unknown.' },
        'Discord transport failed; execution outcome is unknown.',
        'unknown',
      );
    }

    if (response.status === 204) {
      await response.body?.cancel().catch(() => {});
      return { ok: true, status: 204 };
    }

    let rawText = '';
    try {
      const reader = response.body?.getReader();
      if (reader) {
        const chunks: Uint8Array[] = [];
        let size = 0;
        while (true) {
          const next = await reader.read();
          if (next.done) break;
          size += next.value.byteLength;
          if (size > MAX_RESPONSE_BYTES) {
            await reader.cancel().catch(() => {});
            throw new Error('Response too large');
          }
          chunks.push(next.value);
        }
        rawText = Buffer.concat(chunks).toString('utf8');
      }
    } catch {
      throw new NativeApiError(
        { message: 'Discord response stream failed; execution outcome is unknown.' },
        'Discord response stream failed; execution outcome is unknown.',
        'unknown',
      );
    }

    let parsed: any;
    try {
      parsed = rawText ? JSON.parse(rawText) : null;
    } catch {
      parsed = null;
    }

    if (!response.ok) {
      const outcome: 'failed' | 'unknown' = DEFINITE_FAILURE_STATUSES.has(response.status) ? 'failed' : 'unknown';
      const webhookToken = typeof args.webhook_token === 'string' ? args.webhook_token : '';
      const safeMessage = redactSecret(
        redactSecret(typeof parsed?.message === 'string' ? parsed.message : `HTTP ${response.status}`, this.token),
        webhookToken,
      );
      const safeResponse = {
        status: response.status,
        ...(parsed && typeof parsed.code === 'number' ? { code: parsed.code } : {}),
        message: safeMessage,
        ...(parsed && typeof parsed.retry_after === 'number' ? { retry_after: parsed.retry_after } : {}),
      };
      throw new NativeApiError(
        safeResponse,
        `Discord ${operation} failed (HTTP ${response.status}${typeof parsed?.code === 'number' ? `, code ${parsed.code}` : ''}): ${safeMessage}`,
        outcome,
      );
    }

    if (rawText && parsed === null) {
      throw new NativeApiError(
        { message: 'Discord returned non-JSON response; execution outcome is unknown.' },
        'Discord returned non-JSON response; execution outcome is unknown.',
        'unknown',
      );
    }
    return parsed ?? { ok: true, status: response.status };
  }

  /** Download a Discord attachment image from Discord CDN (never forwarding bot credentials). */
  async fetchAttachmentImage(urlString: string, signal: AbortSignal): Promise<{ data: Uint8Array; mimeType: string }> {
    const safeUrl = safeDiscordCdnUrl(urlString);
    if (!safeUrl) throw new Error('Discord attachment URL is not on an allowed Discord CDN host.');
    try {
      const response = await this.fetcher(safeUrl, {
        headers: { 'User-Agent': USER_AGENT },
        signal: AbortSignal.any([AbortSignal.timeout(15_000), signal]),
        redirect: 'error',
      });
      const mimeType = (response.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase();
      if (!response.ok || !['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(mimeType)) {
        await response.body?.cancel().catch(() => {});
        throw new Error('Unsupported image');
      }
      const reader = response.body?.getReader();
      if (!reader) throw new Error('Empty image');
      const chunks: Uint8Array[] = [];
      let size = 0;
      while (true) {
        const next = await reader.read();
        if (next.done) break;
        size += next.value.byteLength;
        if (size > 5_000_000) {
          await reader.cancel().catch(() => {});
          throw new Error('Image too large');
        }
        chunks.push(next.value);
      }
      return { data: Buffer.concat(chunks), mimeType };
    } catch {
      signal.throwIfAborted();
      throw new Error('Discord image unavailable; its appearance has not been perceived.');
    }
  }
}
