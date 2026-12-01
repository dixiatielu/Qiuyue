import { readFile, stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { ActionNotDispatchedError, NativeApiError } from '../../app-sdk.js';

const MAX_IMAGE_BYTES = 5_000_000;
const MAX_RESPONSE_BYTES = 32_000_000;
const ALLOWED_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);

export function validateTelegramApiUrl(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error('telegram.url must be a valid HTTP/HTTPS URL.');
  }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error('telegram.url must be an HTTP/HTTPS URL without credentials, query parameters, or a fragment.');
  }
  return parsed.href.replace(/\/+$/, '');
}

/** What a file sent as a document is perceived as, by the type Telegram gives it; an image document is seen as an image. */
export function documentKind(document: { mime_type?: unknown } | undefined): 'document' | 'audio' | 'video' | undefined {
  const type = typeof document?.mime_type === 'string' ? document.mime_type : '';
  return type === 'application/pdf' ? 'document' : type.startsWith('audio/') ? 'audio' : type.startsWith('video/') ? 'video' : undefined;
}

function redactSecret(text: string, token: string): string {
  if (!token) return text;
  return text.split(token).join('[REDACTED]');
}

function redactPayload(value: unknown, token: string): unknown {
  if (!token) return value;
  if (typeof value === 'string') return redactSecret(value, token);
  if (Array.isArray(value)) return value.map(item => redactPayload(item, token));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, redactPayload(item, token)]));
  }
  return value;
}

export class TelegramClient {
  private readonly base: string;
  constructor(
    baseUrl: string,
    private readonly token: string,
    private readonly fetcher: typeof fetch = fetch,
    private readonly maxFileBytes = 50_000_000,
  ) {
    this.base = validateTelegramApiUrl(baseUrl);
  }

  async image(fileId: string, signal: AbortSignal): Promise<{ data: Uint8Array; mimeType: string }> {
    try {
      const info = await this.call('getFile', { file_id: fileId }, signal);
      if (typeof info.file_path !== 'string' || info.file_path.split('/').some((part: string) => part === '..') || info.file_size > MAX_IMAGE_BYTES) {
        throw new Error('Unavailable file');
      }
      const response = await this.fetcher(
        `${this.base}/file/bot${this.token}/${info.file_path.split('/').map(encodeURIComponent).join('/')}`,
        { signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]), redirect: 'error' },
      );
      const mimeType = (response.headers.get('content-type')?.split(';')[0] ?? '').trim().toLowerCase();
      if (!response.ok || !ALLOWED_IMAGE_MIMES.has(mimeType)) {
        await response.body?.cancel().catch(() => {});
        throw new Error('Unsupported image');
      }
      const reader = response.body?.getReader();
      if (!reader) throw new Error('No image');
      const chunks: Uint8Array[] = [];
      let size = 0;
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        size += chunk.value.length;
        if (size > MAX_IMAGE_BYTES) {
          await reader.cancel().catch(() => {});
          throw new Error('Image too large');
        }
        chunks.push(chunk.value);
      }
      return { data: Buffer.concat(chunks), mimeType };
    } catch {
      // Fetch errors can contain the request URL, which includes the bot token.
      throw new Error('Telegram image unavailable; its appearance has not been perceived.');
    }
  }

  /** A file as Telegram holds it. Its download names no type, so the caller takes that from the message. */
  async media(fileId: string, maxBytes: number, signal: AbortSignal): Promise<Uint8Array> {
    try {
      const info = await this.call('getFile', { file_id: fileId }, signal);
      if (typeof info.file_path !== 'string' || info.file_path.split('/').some((part: string) => part === '..') || info.file_size > maxBytes) {
        throw new Error('Unavailable file');
      }
      const response = await this.fetcher(
        `${this.base}/file/bot${this.token}/${info.file_path.split('/').map(encodeURIComponent).join('/')}`,
        { signal: AbortSignal.any([signal, AbortSignal.timeout(60_000)]), redirect: 'error' },
      );
      const reader = response.ok ? response.body?.getReader() : undefined;
      if (!reader) {
        await response.body?.cancel().catch(() => {});
        throw new Error('No file');
      }
      const chunks: Uint8Array[] = [];
      let size = 0;
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        size += chunk.value.length;
        if (size > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new Error('File too large');
        }
        chunks.push(chunk.value);
      }
      return Buffer.concat(chunks);
    } catch {
      // Fetch errors can contain the request URL, which includes the bot token.
      throw new Error('Telegram media unavailable; it has not been perceived.');
    }
  }

  async call(operation: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<any> {
    if (signal?.aborted) throw new ActionNotDispatchedError('Telegram request aborted before dispatch.');
    const form = new FormData();
    let files = 0;
    const convert = async (value: unknown): Promise<unknown> => {
      if (Array.isArray(value)) return Promise.all(value.map(convert));
      if (!value || typeof value !== 'object') return value;
      const item = value as Record<string, unknown>;
      if (typeof item.file === 'string' && Object.keys(item).every(key => ['file', 'filename', 'contentType'].includes(key))) {
        const path = item.file.startsWith('file:') ? fileURLToPath(item.file) : item.file;
        let bytes: Buffer;
        try {
          const info = await stat(path);
          if (!info.isFile() || info.size > this.maxFileBytes) throw new Error('size');
          bytes = await readFile(path, { signal });
          if (bytes.length > this.maxFileBytes) throw new Error('size');
        } catch {
          throw new ActionNotDispatchedError('Cannot read this upload, or it exceeds the configured file limit.');
        }
        const name = `upload_${files++}`;
        form.append(
          name,
          new Blob([new Uint8Array(bytes)], { type: typeof item.contentType === 'string' ? item.contentType : 'application/octet-stream' }),
          typeof item.filename === 'string' ? item.filename : path.split('/').at(-1)!,
        );
        return `attach://${name}`;
      }
      return Object.fromEntries(await Promise.all(Object.entries(item).map(async ([key, val]) => [key, await convert(val)])));
    };
    const body = (await convert(args)) as Record<string, unknown>;
    if (files) {
      for (const [key, value] of Object.entries(body)) {
        if (value !== undefined) form.append(key, typeof value === 'string' ? value : JSON.stringify(value));
      }
    }
    if (signal?.aborted) throw new ActionNotDispatchedError('Telegram request aborted before dispatch.');
    try {
      const response = await this.fetcher(`${this.base}/bot${this.token}/${operation}`, {
        method: 'POST',
        headers: files ? {} : { 'Content-Type': 'application/json' },
        body: files ? form : JSON.stringify(body),
        signal: AbortSignal.any([AbortSignal.timeout(90_000), ...(signal ? [signal] : [])]),
        redirect: 'error',
      });
      const reader = response.body?.getReader();
      if (!reader) throw new Error('Empty response');
      let length = 0;
      const chunks: Uint8Array[] = [];
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        length += chunk.value.length;
        if (length > MAX_RESPONSE_BYTES) {
          await reader.cancel().catch(() => {});
          throw new Error('Response too large');
        }
        chunks.push(chunk.value);
      }
      const result = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (result.ok === false) {
        const safeResult = redactPayload(result, this.token);
        const outcome: 'failed' | 'unknown' = response.status < 500 && Number(result.error_code) < 500 ? 'failed' : 'unknown';
        throw new NativeApiError(safeResult, `Telegram ${operation} failed (code ${result.error_code ?? response.status}).`, outcome);
      }
      if (!response.ok || result.ok !== true || !Object.hasOwn(result, 'result')) throw new Error('Invalid response');
      return result.result;
    } catch (error) {
      if (error instanceof NativeApiError) throw error;
      // Fetch errors can contain the request URL, which includes the bot token.
      throw new NativeApiError(
        { message: 'Telegram transport failed; execution outcome is unknown.' },
        'Telegram transport failed; execution outcome is unknown.',
        'unknown',
      );
    }
  }
}
