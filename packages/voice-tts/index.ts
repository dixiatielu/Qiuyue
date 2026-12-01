import { randomUUID } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { join } from 'node:path';
import {
  defineApp,
  type AppCall,
  type AppContext,
  type AppEvent,
  type AppInspector,
  type AppManifest,
  type EventMedia,
  type ResolvedMedia,
  type UserChatTarget,
} from '../../src/app-sdk.js';
import manifestJson from './app.json' with { type: 'json' };
import { resolveCredentialEnv } from '../online-reading/index.js';

const manifest = manifestJson as AppManifest;
const DEFAULT_API_KEY_ENV = 'VOICE_TTS_API_KEY';

export const VOICE_ID_PATTERN = /^voice:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;
export const MAX_AUDIO_BYTES = 12_000_000;
const MAX_LIBRARY_ITEMS = 500;
const FORMAT_LIST = ['mp3', 'ogg', 'wav'] as const;
export type VoiceFormat = (typeof FORMAT_LIST)[number];

export interface VoiceTtsSettings {
  baseUrl: string;
  model: string;
  voice: string;
  format: VoiceFormat;
  speed: number;
  apiKeyEnv?: string;
  timeoutMs: number;
  requestsPerDay: number;
  allowLocalBaseUrl: boolean;
}

export interface VoiceUseRecord {
  actionId: string;
  platform: 'qq' | 'telegram';
  instance: string;
  target: string;
  status: 'pending' | 'success' | 'failed' | 'unknown';
  at: number;
}

export interface VoiceClipRecord {
  id: string;
  text: string;
  voice: string;
  model: string;
  format: string;
  mimeType: string;
  ext: string;
  bytes: number;
  durationSeconds?: number;
  speed: number;
  instructions?: string;
  createdAt: number;
  uses: VoiceUseRecord[];
}

export interface UnderWayVoice {
  id: string;
  text: string;
  voice: string;
  model: string;
  format: VoiceFormat;
  speed: number;
  instructions?: string;
  startedAt: number;
}

const FORMAT_INFO: Record<VoiceFormat, { requestFormat: string; ext: string; mimeType: string }> = {
  mp3: { requestFormat: 'mp3', ext: 'mp3', mimeType: 'audio/mpeg' },
  // OpenAI /audio/speech returns an Ogg Opus container for response_format="opus".
  ogg: { requestFormat: 'opus', ext: 'ogg', mimeType: 'audio/ogg' },
  wav: { requestFormat: 'wav', ext: 'wav', mimeType: 'audio/wav' },
};
const AUDIO_EXTS: Record<string, { format: string; mimeType: string }> = {
  mp3: { format: 'mp3', mimeType: 'audio/mpeg' },
  ogg: { format: 'ogg', mimeType: 'audio/ogg' },
  wav: { format: 'wav', mimeType: 'audio/wav' },
  flac: { format: 'flac', mimeType: 'audio/flac' },
};

function parseIpv6Groups(address: string): number[] | undefined {
  const clean = address.split('%', 1)[0]!.toLowerCase();
  const doubleColon = clean.indexOf('::');
  if (doubleColon !== -1 && clean.indexOf('::', doubleColon + 2) !== -1) return;

  const expandHalf = (part: string): number[] | undefined => {
    if (!part) return [];
    const tokens = part.split(':');
    const out: number[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i]!;
      if (token.includes('.')) {
        if (i !== tokens.length - 1 || isIP(token) !== 4) return;
        const [a = 0, b = 0, c = 0, d = 0] = token.split('.').map(Number);
        out.push((a << 8) | b, (c << 8) | d);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(token)) return;
        out.push(Number.parseInt(token, 16));
      }
    }
    return out;
  };

  if (doubleColon === -1) {
    const groups = expandHalf(clean);
    return groups && groups.length === 8 ? groups : undefined;
  }
  const left = expandHalf(clean.slice(0, doubleColon));
  const right = expandHalf(clean.slice(doubleColon + 2));
  if (!left || !right || left.length + right.length >= 8) return;
  const fill = 8 - left.length - right.length;
  return [...left, ...Array<number>(fill).fill(0), ...right];
}

function embeddedIpv4(groups: readonly number[]): string | undefined {
  const toV4 = (hi: number, lo: number) => `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;
  // ::ffff:0:0/96 (IPv4-mapped, both dotted-quad and Node URL hex normalized forms)
  if (groups[0] === 0 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0 && groups[4] === 0 && groups[5] === 0xffff) {
    return toV4(groups[6]!, groups[7]!);
  }
  // ::ffff:0:0:0/96 (IPv4-translated)
  if (groups[0] === 0 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0 && groups[4] === 0xffff && groups[5] === 0) {
    return toV4(groups[6]!, groups[7]!);
  }
  // 64:ff9b::/96 (NAT64 well-known prefix)
  if (groups[0] === 0x0064 && groups[1] === 0xff9b && groups[2] === 0 && groups[3] === 0 && groups[4] === 0 && groups[5] === 0) {
    return toV4(groups[6]!, groups[7]!);
  }
  // ::/96 deprecated IPv4-compatible (excluding :: and ::1)
  if (groups[0] === 0 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0 && groups[4] === 0 && groups[5] === 0 && (groups[6]! !== 0 || groups[7]! > 1)) {
    return toV4(groups[6]!, groups[7]!);
  }
  return undefined;
}

function isLinkLocalOrBlockedAlways(address: string): boolean {
  if (isIP(address) === 4) {
    const [a = 0, b = 0] = address.split('.').map(Number);
    // Always block unspecified (0.0.0.0/8), link-local / cloud metadata (169.254.0.0/16), and multicast/reserved (>=224).
    return a === 0 || (a === 169 && b === 254) || a >= 224;
  }
  if (isIP(address) === 6) {
    const groups = parseIpv6Groups(address);
    if (!groups) return true;
    const allZero = groups.every(g => g === 0);
    // Always block unspecified (::), link-local (fe80::/10), and multicast (ff00::/8).
    if (allZero || (groups[0]! & 0xffc0) === 0xfe80 || (groups[0]! & 0xff00) === 0xff00) return true;
    const v4 = embeddedIpv4(groups);
    if (v4) return isLinkLocalOrBlockedAlways(v4);
    return false;
  }
  return true;
}

export function isPublicIpAddress(address: string): boolean {
  if (isIP(address) === 4) {
    const [a = 0, b = 0, c = 0] = address.split('.').map(Number);
    return !(
      a === 0 ||
      a === 10 ||
      a === 127 ||
      a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && (b === 168 || (b === 0 && (c === 0 || c === 2)) || (b === 88 && c === 99))) ||
      (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
      (a === 203 && b === 0 && c === 113)
    );
  }
  if (isIP(address) === 6) {
    const lower = address.toLowerCase();
    const parts = lower.split(':');
    const second = Number.parseInt(parts[1] || '0', 16);
    return /^[23]/.test(lower) && !(parts[0] === '2001' && (second < 0x200 || second === 0xdb8)) && !lower.startsWith('2002:');
  }
  return false;
}

/** Validate the configured TTS baseUrl syntax synchronously (HTTP/HTTPS only, no credentials, query, or fragment). */
export function parseBaseUrl(baseUrl: string): URL {
  let url: URL;
  try {
    url = new URL(baseUrl.trim());
  } catch {
    throw new Error('voice-tts baseUrl must be a valid HTTP/HTTPS URL.');
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('voice-tts baseUrl must be an HTTP/HTTPS URL without embedded credentials, query parameters, or fragments.');
  }
  return url;
}

export type HostLookup = (hostname: string, options: { all: true }) => Promise<{ address: string; family: number }[]>;

/** Verify the TTS endpoint target passes SSRF policy before dispatching any request or credential. */
export async function assertSafeEndpointUrl(
  baseUrl: string,
  allowLocalBaseUrl: boolean,
  signal?: AbortSignal,
  lookupHost: HostLookup = lookup,
): Promise<URL> {
  const url = parseBaseUrl(baseUrl);
  const host = url.hostname.replace(/^\[|\]$/g, '');
  signal?.throwIfAborted();
  const addresses = isIP(host)
    ? [{ address: host, family: isIP(host) }]
    : await lookupHost(host, { all: true });
  signal?.throwIfAborted();
  if (!addresses.length) throw new Error('voice-tts baseUrl host could not be resolved.');
  for (const item of addresses) {
    if (isLinkLocalOrBlockedAlways(item.address)) {
      throw new Error('voice-tts cannot access link-local, metadata, unspecified, or reserved addresses.');
    }
    if (!allowLocalBaseUrl && !isPublicIpAddress(item.address)) {
      throw new Error('voice-tts baseUrl resolves to a local or private network address; enable allowLocalBaseUrl explicitly for self-hosted gateways.');
    }
  }
  return url;
}

/** Detect actual audio format from byte signature; rejects non-audio payloads such as HTML error pages. */
export function detectAudioFormat(data: Buffer): { format: string; ext: string; mimeType: string } | undefined {
  if (data.byteLength < 4) return;
  if (data.subarray(0, 4).toString('latin1') === 'OggS') return { format: 'ogg', ext: 'ogg', mimeType: 'audio/ogg' };
  if (data.byteLength >= 12 && data.subarray(0, 4).toString('latin1') === 'RIFF' && data.subarray(8, 12).toString('latin1') === 'WAVE') {
    return { format: 'wav', ext: 'wav', mimeType: 'audio/wav' };
  }
  if (data.subarray(0, 4).toString('latin1') === 'fLaC') return { format: 'flac', ext: 'flac', mimeType: 'audio/flac' };
  if (data[0] === 0x49 && data[1] === 0x44 && data[2] === 0x33) return { format: 'mp3', ext: 'mp3', mimeType: 'audio/mpeg' };
  if (data[0] === 0xff && (data[1]! & 0xe0) === 0xe0) return { format: 'mp3', ext: 'mp3', mimeType: 'audio/mpeg' };
  return undefined;
}

const MP3_KBPS = {
  1: [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320],
  2: [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
} as const;
const MP3_HZ = { 3: [44_100, 48_000, 32_000], 2: [22_050, 24_000, 16_000], 0: [11_025, 12_000, 8_000] } as const;

function mp3Frame(data: Uint8Array, at: number): { kbps: number; length: number } | undefined {
  if (at + 4 > data.length || data[at] !== 0xff || (data[at + 1]! & 0xe0) !== 0xe0) return;
  const version = (data[at + 1]! >> 3) & 3;
  const layer = (data[at + 1]! >> 1) & 3;
  const rate = data[at + 2]! >> 4;
  const hz = (data[at + 2]! >> 2) & 3;
  if (version === 1 || layer !== 1 || rate === 0 || rate === 15 || hz === 3) return;
  const kbps = MP3_KBPS[version === 3 ? 1 : 2][rate]!;
  return {
    kbps,
    length: Math.floor(((version === 3 ? 144_000 : 72_000) * kbps) / MP3_HZ[version as 0 | 2 | 3][hz]!) + ((data[at + 2]! >> 1) & 1),
  };
}

function mp3Duration(data: Buffer): number | undefined {
  let start = 0;
  if (data.length > 10 && data[0] === 0x49 && data[1] === 0x44 && data[2] === 0x33) {
    start = 10 + (((data[6]! & 0x7f) << 21) | ((data[7]! & 0x7f) << 14) | ((data[8]! & 0x7f) << 7) | (data[9]! & 0x7f));
  }
  for (let at = start; at + 4 <= data.length && at < start + 65_536; at++) {
    const first = mp3Frame(data, at);
    if (!first) continue;
    const frame = mp3Frame(data, at + first.length) ?? first;
    return ((data.length - at) * 8) / (frame.kbps * 1000);
  }
}

function wavDuration(data: Buffer): number | undefined {
  if (data.length < 44 || data.subarray(0, 4).toString('latin1') !== 'RIFF' || data.subarray(8, 12).toString('latin1') !== 'WAVE') return;
  let byteRate: number | undefined;
  let dataBytes: number | undefined;
  for (let offset = 12; offset + 8 <= data.length;) {
    const chunkId = data.subarray(offset, offset + 4).toString('latin1');
    const chunkSize = data.readUInt32LE(offset + 4);
    const bodyStart = offset + 8;
    if (chunkId === 'fmt ' && chunkSize >= 16 && bodyStart + 12 <= data.length) {
      byteRate = data.readUInt32LE(bodyStart + 8);
    } else if (chunkId === 'data') {
      dataBytes = Math.min(chunkSize, Math.max(0, data.length - bodyStart));
    }
    offset = bodyStart + chunkSize + (chunkSize % 2);
  }
  if (byteRate && byteRate > 0 && dataBytes !== undefined) return dataBytes / byteRate;
}

function oggOpusDuration(data: Buffer): number | undefined {
  const opusHead = data.indexOf('OpusHead', 0, 'latin1');
  if (opusHead < 0 || opusHead + 12 > data.length) return;
  const preSkip = data.readUInt16LE(opusHead + 10);
  // Scan backwards for the last valid OggS page to read its granule position (48 kHz for Opus).
  for (let at = data.length - 27; at >= 0; at--) {
    if (data[at] === 0x4f && data[at + 1] === 0x67 && data[at + 2] === 0x67 && data[at + 3] === 0x53 && data[at + 4] === 0) {
      const granule = data.readBigUInt64LE(at + 6);
      if (granule === 0xffffffffffffffffn) continue;
      const samples = Number(granule) - preSkip;
      return samples > 0 ? samples / 48_000 : undefined;
    }
  }
}

/** Measure playing time in seconds from audio bytes (MP3, WAV, or Ogg Opus). */
export function measureAudioSeconds(data: Buffer, mimeType: string): number | undefined {
  const raw = mimeType === 'audio/mpeg'
    ? mp3Duration(data)
    : mimeType === 'audio/wav'
      ? wavDuration(data)
      : mimeType === 'audio/ogg'
        ? oggOpusDuration(data)
        : undefined;
  return raw !== undefined && Number.isFinite(raw) && raw > 0 ? Math.round(raw * 10) / 10 : undefined;
}

function scrubSecret(message: string, secret: string | undefined): string {
  const trimmed = secret?.trim();
  const clean = trimmed && trimmed.length >= 4 ? message.replaceAll(trimmed, '<REDACTED>') : message;
  return clean.slice(0, 300);
}

export interface VoiceSendArgs {
  voiceId: string;
  platform?: 'qq' | 'telegram';
  instance?: string;
  group_id?: number;
  user_id?: number;
  chat_id?: number | string;
  message_thread_id?: number;
  caption?: string;
}

export interface ResolvedVoiceTarget {
  platform: 'qq' | 'telegram';
  instance: string;
  operation: 'send_group_msg' | 'send_private_msg' | 'sendVoice';
  targetFields: Record<string, unknown>;
  chat: UserChatTarget;
  targetLabel: string;
}

export function canSendVoice(apps: AppInspector): boolean {
  return apps.list().some(item =>
    (item.platform === 'qq' && (apps.allowed(item.instanceId, 'send_group_msg') || apps.allowed(item.instanceId, 'send_private_msg')))
    || (item.platform === 'telegram' && apps.allowed(item.instanceId, 'sendVoice')),
  );
}

/** Resolve and validate the target chat + app instance + permission for `send`. */
export function resolveVoiceTarget(apps: AppInspector, args: VoiceSendArgs): ResolvedVoiceTarget {
  const targetCount = Number(args.group_id !== undefined) + Number(args.user_id !== undefined) + Number(args.chat_id !== undefined);
  if (targetCount !== 1) {
    throw new Error('Specify exactly one target: group_id (QQ group), user_id (QQ private), or chat_id (Telegram).');
  }
  const isTelegram = args.chat_id !== undefined;
  const platform: 'qq' | 'telegram' = isTelegram ? 'telegram' : 'qq';
  if (args.platform && args.platform !== platform) {
    throw new Error(`Target field conflicts with platform "${args.platform}".`);
  }
  const operation: ResolvedVoiceTarget['operation'] = isTelegram
    ? 'sendVoice'
    : args.group_id !== undefined
      ? 'send_group_msg'
      : 'send_private_msg';

  let instance: string;
  if (args.instance !== undefined) {
    const account = apps.list({ platform }).find(item => item.instanceId === args.instance);
    if (!account) throw new Error(`${platform === 'qq' ? 'QQ' : 'Telegram'} app instance ${args.instance} is not available.`);
    if (!apps.allowed(account.instanceId, operation)) {
      throw new Error(`The operator has not enabled ${operation} on ${account.instanceId}.`);
    }
    instance = account.instanceId;
  } else {
    const eligible = apps.list({ platform }).filter(item => apps.allowed(item.instanceId, operation));
    if (eligible.length > 1) {
      throw new Error(`Multiple ${platform === 'qq' ? 'QQ' : 'Telegram'} app instances can send voice (${eligible.map(item => item.instanceId).join(', ')}); specify instance.`);
    }
    if (!eligible[0]) {
      throw new Error(`No ${platform === 'qq' ? 'QQ' : 'Telegram'} app instance has ${operation} enabled.`);
    }
    instance = eligible[0].instanceId;
  }

  if (isTelegram) {
    const chatId = args.chat_id!;
    const chatStr = String(chatId);
    const type: UserChatTarget['type'] = args.message_thread_id !== undefined
      ? 'thread'
      : chatStr.startsWith('-')
        ? 'group'
        : chatStr.startsWith('@')
          ? 'channel'
          : 'private';
    const id = args.message_thread_id !== undefined ? `${chatStr}/${args.message_thread_id}` : chatStr;
    return {
      platform: 'telegram',
      instance,
      operation: 'sendVoice',
      targetFields: { chat_id: chatId, ...(args.message_thread_id !== undefined ? { message_thread_id: args.message_thread_id } : {}) },
      chat: { instance, type, id },
      targetLabel: `telegram:${id}`,
    };
  }

  const targetFields = args.group_id !== undefined ? { group_id: args.group_id } : { user_id: args.user_id! };
  const chat: UserChatTarget = {
    instance,
    type: args.group_id !== undefined ? 'group' : 'private',
    id: String(args.group_id ?? args.user_id!),
  };
  return {
    platform: 'qq',
    instance,
    operation,
    targetFields,
    chat,
    targetLabel: `qq:${chat.type}:${chat.id}`,
  };
}

export function voiceSendChat(apps: AppInspector, args: VoiceSendArgs | undefined): UserChatTarget | undefined {
  try {
    return args ? resolveVoiceTarget(apps, args).chat : undefined;
  } catch {
    return undefined;
  }
}

export class VoiceTtsService {
  private recovered = false;
  readonly readyKind: string;
  constructor(
    private ctx: AppContext,
    private settings: VoiceTtsSettings,
    private credentialEnv = DEFAULT_API_KEY_ENV,
    private fetcher: typeof fetch = fetch,
    private lookupHost: HostLookup = lookup,
  ) {
    this.readyKind = `app:${ctx.instanceId}:ready`;
  }

  private toolRef(op: string): string {
    return `${this.ctx.instanceId}__${op}`;
  }

  private clipPath(voiceId: string, ext: string): string {
    const uuid = VOICE_ID_PATTERN.exec(voiceId)?.[1];
    if (!uuid || !AUDIO_EXTS[ext]) throw new Error('Invalid voiceId or audio format.');
    return join(this.ctx.dataDirectory, `${uuid}.${ext}`);
  }

  private getLibrary(): VoiceClipRecord[] {
    return this.ctx.storage.get<VoiceClipRecord[]>('library', []) ?? [];
  }

  private saveLibrary(items: VoiceClipRecord[]) {
    this.ctx.storage.set('library', items.slice(0, MAX_LIBRARY_ITEMS));
  }

  private getUnderWay(): Record<string, UnderWayVoice> {
    return this.ctx.storage.get<Record<string, UnderWayVoice>>('underWay', {}) ?? {};
  }

  private setUnderWay(items: Record<string, UnderWayVoice>) {
    this.ctx.storage.set('underWay', items);
  }

  private consumeDailyBudget() {
    const day = new Date().toISOString().slice(0, 10);
    const current = this.ctx.storage.get<{ day: string; count: number }>('budget', { day, count: 0 })!;
    const used = current.day === day ? current.count : 0;
    if (used >= this.settings.requestsPerDay) {
      throw new Error(`voice-tts daily synthesis budget (${this.settings.requestsPerDay}/day UTC) exhausted.`);
    }
    this.ctx.storage.set('budget', { day, count: used + 1 });
  }

  private clipFileAvailable(clip: VoiceClipRecord): boolean {
    try {
      return lstatSync(this.clipPath(clip.id, clip.ext)).isFile();
    } catch {
      return false;
    }
  }

  private publishReady(clip: VoiceClipRecord) {
    const durationText = clip.durationSeconds !== undefined ? ` (${clip.durationSeconds}s)` : '';
    const text = `Your synthesized voice clip ${clip.id}${durationText} is ready; voice="${clip.voice}", format=${clip.format}. Text: ${clip.text.slice(0, 400)}\nListen back with view_event_media (if your model takes audio) before deciding whether to send it with ${this.toolRef('send')} or keep it in ${this.toolRef('library')}.`;
    this.ctx.publish({
      key: clip.id,
      kind: 'ready',
      origin: 'self',
      text,
      data: {
        voiceId: clip.id,
        status: 'ready',
        text: clip.text,
        voice: clip.voice,
        model: clip.model,
        format: clip.format,
        mimeType: clip.mimeType,
        bytes: clip.bytes,
        ...(clip.durationSeconds !== undefined ? { durationSeconds: clip.durationSeconds } : {}),
      },
    });
  }

  private publishFailure(job: UnderWayVoice, error: string) {
    const text = `Your voice clip ${job.id} could not be synthesized: ${error}\nRequested text: ${job.text.slice(0, 400)}`;
    this.ctx.publish({
      key: job.id,
      kind: 'ready',
      origin: 'self',
      text,
      data: {
        voiceId: job.id,
        status: 'failed',
        text: job.text,
        voice: job.voice,
        model: job.model,
        format: job.format,
        error,
      },
    });
  }

  /** Whether any unfinished synthesis jobs are waiting to be reconciled after startup. */
  hasPendingRecovery(): boolean {
    return Object.keys(this.getUnderWay()).length > 0;
  }

  /** Reconcile any synthesis jobs interrupted by a restart or reload (mirrors ADR-0018). */
  recoverPending() {
    if (this.recovered) return;
    const underWay = this.getUnderWay();
    const entries = Object.values(underWay);
    this.recovered = true;
    if (!entries.length) return;

    const library = this.getLibrary();
    let libraryChanged = false;
    for (const job of entries) {
      const existing = library.find(item => item.id === job.id);
      if (existing) {
        this.publishReady(existing);
        continue;
      }
      const uuid = VOICE_ID_PATTERN.exec(job.id)?.[1];
      let recoveredClip: VoiceClipRecord | undefined;
      if (uuid) {
        for (const [ext, info] of Object.entries(AUDIO_EXTS)) {
          const candidate = join(this.ctx.dataDirectory, `${uuid}.${ext}`);
          if (!existsSync(candidate)) continue;
          try {
            if (!lstatSync(candidate).isFile()) continue;
            const bytes = readFileSync(candidate);
            const detected = detectAudioFormat(bytes);
            const mimeType = detected?.mimeType ?? info.mimeType;
            const durationSeconds = measureAudioSeconds(bytes, mimeType);
            recoveredClip = {
              id: job.id,
              text: job.text,
              voice: job.voice,
              model: job.model,
              format: detected?.format ?? info.format,
              mimeType,
              ext,
              bytes: bytes.byteLength,
              ...(durationSeconds !== undefined ? { durationSeconds } : {}),
              speed: job.speed,
              ...(job.instructions ? { instructions: job.instructions } : {}),
              createdAt: job.startedAt,
              uses: [],
            };
            break;
          } catch {
            // Treat an unreadable partial file as interrupted.
          }
        }
      }
      if (recoveredClip) {
        library.unshift(recoveredClip);
        libraryChanged = true;
        this.publishReady(recoveredClip);
      } else {
        this.publishFailure(job, 'The program restarted while the voice clip was being synthesized.');
      }
    }
    if (libraryChanged) this.saveLibrary(library);
    this.setUnderWay({});
  }

  /** Resolve a `voice:<uuid>` reference to a local audio asset for cross-app media encoding (`ctx.resolveMedia`). */
  resolveMedia(ref: string): ResolvedMedia | undefined {
    const match = VOICE_ID_PATTERN.exec(ref);
    if (!match) return undefined;
    this.recoverPending();
    const clip = this.getLibrary().find(item => item.id === ref);
    if (!clip || !this.clipFileAvailable(clip)) return undefined;
    const path = this.clipPath(clip.id, clip.ext);
    return {
      data: readFileSync(path),
      mimeType: clip.mimeType,
      path,
      filename: `${match[1]!}.${clip.ext}`,
    };
  }

  private async requestSpeech(job: UnderWayVoice, signal: AbortSignal): Promise<{ data: Buffer; format: string; ext: string; mimeType: string }> {
    const base = await assertSafeEndpointUrl(this.settings.baseUrl, this.settings.allowLocalBaseUrl, signal, this.lookupHost);
    const key = this.ctx.credential(this.credentialEnv)?.trim();
    const formatInfo = FORMAT_INFO[job.format];
    const endpoint = `${base.href.replace(/\/+$/, '')}/audio/speech`;
    const timeout = AbortSignal.any([AbortSignal.timeout(this.settings.timeoutMs), signal]);

    let response: Response;
    try {
      response = await this.fetcher(endpoint, {
        method: 'POST',
        redirect: 'manual',
        headers: {
          'Content-Type': 'application/json',
          ...(key ? { Authorization: `Bearer ${key}` } : {}),
        },
        body: JSON.stringify({
          model: job.model,
          input: job.text,
          voice: job.voice,
          response_format: formatInfo.requestFormat,
          speed: job.speed,
          ...(job.instructions ? { instructions: job.instructions } : {}),
        }),
        signal: timeout,
      });
    } catch (error) {
      signal.throwIfAborted();
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`TTS connection failed: ${scrubSecret(message, key)}`);
    }

    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`TTS endpoint redirected (HTTP ${response.status}); redirects are disabled for credential and SSRF safety.`);
    }

    if (!response.ok) {
      const raw = await response.text().catch(() => '');
      let reason = '';
      try {
        const parsed = JSON.parse(raw) as { error?: { message?: unknown }; detail?: unknown };
        if (typeof parsed?.error?.message === 'string') reason = parsed.error.message;
        else if (typeof parsed?.detail === 'string') reason = parsed.detail;
      } catch {
        reason = raw.trim();
      }
      const clean = reason ? scrubSecret(reason, key) : '';
      const hint = response.status === 401 || response.status === 403 ? ` (check credential ${this.credentialEnv})` : '';
      throw new Error(`TTS request failed: HTTP ${response.status}${clean ? `: ${clean}` : ''}${hint}`);
    }

    const reader = response.body?.getReader();
    if (!reader) throw new Error('TTS endpoint returned an empty response body.');
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        timeout.throwIfAborted();
        const next = await reader.read();
        if (next.done) break;
        total += next.value.byteLength;
        if (total > MAX_AUDIO_BYTES) throw new Error(`TTS audio exceeds the ${Math.round(MAX_AUDIO_BYTES / 1_000_000)} MB size limit.`);
        chunks.push(next.value);
      }
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }

    const data = Buffer.concat(chunks);
    if (!data.byteLength) throw new Error('TTS endpoint returned 0 bytes of audio.');
    const detected = detectAudioFormat(data);
    if (!detected) throw new Error('TTS endpoint returned data that is not a recognized MP3, Ogg, WAV, or FLAC audio file.');
    return { data, ...detected };
  }

  /** Start asynchronous speech synthesis via `ctx.background` and return `voiceId` immediately. */
  speak(args: { text: string; voice?: string; speed?: number; format?: VoiceFormat; instructions?: string }) {
    this.recoverPending();
    const text = args.text.trim();
    if (!text) throw new Error('Text to synthesize must not be blank.');
    parseBaseUrl(this.settings.baseUrl);
    const format = args.format ?? this.settings.format;
    if (!FORMAT_LIST.includes(format)) throw new Error(`format must be one of ${FORMAT_LIST.join(', ')}.`);
    const voice = (args.voice ?? this.settings.voice).trim();
    if (!voice) throw new Error('voice must not be empty.');
    const speed = args.speed ?? this.settings.speed;
    if (!Number.isFinite(speed) || speed < 0.25 || speed > 4) throw new Error('speed must be between 0.25 and 4.0.');
    const instructions = args.instructions?.trim() || undefined;

    this.consumeDailyBudget();
    const id = `voice:${randomUUID()}`;
    const job: UnderWayVoice = {
      id,
      text,
      voice,
      model: this.settings.model,
      format,
      speed,
      ...(instructions ? { instructions } : {}),
      startedAt: Date.now(),
    };
    this.setUnderWay({ ...this.getUnderWay(), [id]: job });

    this.ctx.background(async signal => {
      try {
        const audio = await this.requestSpeech(job, signal);
        signal.throwIfAborted();
        const durationSeconds = measureAudioSeconds(audio.data, audio.mimeType);
        mkdirSync(this.ctx.dataDirectory, { recursive: true, mode: 0o700 });
        const dest = this.clipPath(id, audio.ext);
        const tmp = `${dest}.${randomUUID()}.tmp`;
        try {
          writeFileSync(tmp, audio.data, { mode: 0o600 });
          renameSync(tmp, dest);
        } finally {
          rmSync(tmp, { force: true });
        }
        if (signal.aborted) return;

        const clip: VoiceClipRecord = {
          id,
          text: job.text,
          voice: job.voice,
          model: job.model,
          format: audio.format,
          mimeType: audio.mimeType,
          ext: audio.ext,
          bytes: audio.data.byteLength,
          ...(durationSeconds !== undefined ? { durationSeconds } : {}),
          speed: job.speed,
          ...(job.instructions ? { instructions: job.instructions } : {}),
          createdAt: Date.now(),
          uses: [],
        };
        const library = this.getLibrary().filter(item => item.id !== id);
        library.unshift(clip);
        this.saveLibrary(library);
        const { [id]: _done, ...rest } = this.getUnderWay();
        this.setUnderWay(rest);
        this.publishReady(clip);
      } catch (error) {
        // Cut short by app stop/reload: keep job in underWay so next startup recovers or reports interruption.
        if (signal.aborted) return;
        const { [id]: _done, ...rest } = this.getUnderWay();
        this.setUnderWay(rest);
        const reason = error instanceof Error ? error.message : String(error);
        this.publishFailure(job, reason);
      }
    });

    return { voiceId: id, status: 'synthesizing', voice, model: job.model, format, speed };
  }

  /** List or search saved voice clips (read-only and review-safe). */
  listLibrary(args: { query?: string; voice?: string; limit?: number; offset?: number }) {
    this.recoverPending();
    const query = args.query?.trim().toLowerCase() ?? '';
    const voiceFilter = args.voice?.trim().toLowerCase() ?? '';
    const all = this.getLibrary().filter(item => {
      if (voiceFilter && item.voice.toLowerCase() !== voiceFilter) return false;
      if (!query) return true;
      const hay = `${item.id}\n${item.text}\n${item.voice}\n${item.model}\n${item.instructions ?? ''}`.toLowerCase();
      return hay.includes(query);
    });
    const offset = args.offset ?? 0;
    const limit = args.limit ?? 10;
    const page = all.slice(offset, offset + limit).map(item => ({
      voiceId: item.id,
      text: item.text,
      voice: item.voice,
      model: item.model,
      format: item.format,
      mimeType: item.mimeType,
      bytes: item.bytes,
      ...(item.durationSeconds !== undefined ? { durationSeconds: item.durationSeconds } : {}),
      speed: item.speed,
      createdAt: new Date(item.createdAt).toISOString(),
      available: this.clipFileAvailable(item),
      useCount: item.uses.filter(use => use.status === 'success').length,
      uses: item.uses.slice(0, 10),
    }));
    return {
      items: page,
      total: all.length,
      nextOffset: offset + limit < all.length ? offset + limit : null,
    };
  }

  /** Expose synthesized audio on `app:<instanceId>:ready` events so models can listen via `view_event_media` (ADR-0029). */
  eventMedia(event: AppEvent): EventMedia[] {
    if (event.kind !== this.readyKind) return [];
    const data = (event.payload as { data?: Record<string, unknown> } | null)?.data;
    if (!data || data.error !== undefined || typeof data.voiceId !== 'string' || !VOICE_ID_PATTERN.test(data.voiceId)) {
      return [];
    }
    this.recoverPending();
    const clip = this.getLibrary().find(item => item.id === data.voiceId);
    if (!clip || !this.clipFileAvailable(clip)) return [];
    const path = this.clipPath(clip.id, clip.ext);
    return [{
      kind: 'voice',
      ...(clip.durationSeconds !== undefined ? { seconds: clip.durationSeconds } : {}),
      bytes: clip.bytes,
      load: async (maxBytes, signal) => {
        signal.throwIfAborted();
        const bytes = readFileSync(path);
        if (bytes.byteLength > maxBytes) throw new Error('The voice clip exceeds the size limit.');
        return {
          data: new Uint8Array(bytes),
          mimeType: clip.mimeType,
          ...(clip.durationSeconds !== undefined ? { seconds: clip.durationSeconds } : {}),
        };
      },
    }];
  }

  /** Send a saved voice clip to QQ (group/private) or Telegram via `call.apps.perform` + `ctx.resolveMedia` (ADR-0008). */
  async send(args: VoiceSendArgs, call: AppCall) {
    this.recoverPending();
    if (!VOICE_ID_PATTERN.test(args.voiceId)) throw new Error('Invalid voiceId.');
    const resolved = resolveVoiceTarget(call.apps, args);
    const clip = this.getLibrary().find(item => item.id === args.voiceId);
    if (!clip || !this.clipFileAvailable(clip)) {
      throw new Error(`Voice clip ${args.voiceId} does not exist or its audio file is unavailable.`);
    }
    const path = this.clipPath(clip.id, clip.ext);
    const recordedArgs: Record<string, unknown> = {
      voiceId: clip.id,
      platform: resolved.platform,
      instance: resolved.instance,
      ...resolved.targetFields,
      ...(args.caption !== undefined ? { caption: args.caption } : {}),
    };

    const { outcome, reused } = await call.apps.perform(
      'send',
      recordedArgs,
      async (dispatch, signal) => {
        signal.throwIfAborted();
        if (!existsSync(path)) throw new Error(`Voice clip ${clip.id} audio file is missing.`);
        if (resolved.platform === 'qq') {
          const receipt = await dispatch(resolved.instance, resolved.operation, {
            ...resolved.targetFields,
            message: [{ type: 'record', data: { file: clip.id } }],
          });
          return { voiceId: clip.id, platform: 'qq', instance: resolved.instance, ...resolved.targetFields, receipt };
        }
        const receipt = await dispatch(resolved.instance, 'sendVoice', {
          ...resolved.targetFields,
          voice: clip.id,
          ...(clip.durationSeconds !== undefined ? { duration: Math.max(1, Math.round(clip.durationSeconds)) } : {}),
          ...(args.caption !== undefined ? { caption: args.caption } : {}),
        });
        return { voiceId: clip.id, platform: 'telegram', instance: resolved.instance, ...resolved.targetFields, receipt };
      },
      { target: resolved.chat },
    );

    if (!this.ctx.signal.aborted) {
      try {
        const library = this.getLibrary();
        const targetClip = library.find(item => item.id === clip.id);
        if (targetClip) {
          targetClip.uses.unshift({
            actionId: outcome.id,
            platform: resolved.platform,
            instance: resolved.instance,
            target: resolved.targetLabel,
            status: outcome.status,
            at: Date.now(),
          });
          targetClip.uses = targetClip.uses.slice(0, 50);
          this.saveLibrary(library);
        }
      } catch {
        // Do not mask the action outcome if the app stopped mid-dispatch.
      }
    }

    if (outcome.status !== 'success') {
      throw new Error(JSON.stringify({
        actionId: outcome.id,
        outcome: outcome.status,
        reused,
        error: outcome.result,
        instruction: 'Use inspect_actions to check the action record.',
      }));
    }

    const summary = {
      voiceId: clip.id,
      platform: resolved.platform,
      instance: resolved.instance,
      ...resolved.targetFields,
      actionId: outcome.id,
      reused,
      receipt: (outcome.result as { receipt?: unknown } | null)?.receipt ?? null,
    };
    const recorded = call.record('send', summary);
    return { sourceId: recorded.sourceId, outcome: 'success', ...summary };
  }
}

export function setup(ctx: AppContext) {
  const settings = ctx.settings as VoiceTtsSettings;
  parseBaseUrl(settings.baseUrl);
  const credentialEnv = resolveCredentialEnv(ctx, settings.apiKeyEnv, DEFAULT_API_KEY_ENV);
  const service = new VoiceTtsService(ctx, settings, credentialEnv);
  const toolRef = (op: string) => `${ctx.instanceId}__${op}`;

  // Only register a startup recovery hook when unfinished jobs actually exist in storage;
  // normal clean startups schedule no extra startup work or background polling timer at all.
  if (service.hasPendingRecovery()) {
    ctx.onStart(() => {
      service.recoverPending();
    });
  }

  ctx.media(event => service.eventMedia(event));
  ctx.resolveMedia(ref => service.resolveMedia(ref));

  ctx.observe(events => events.some(event =>
    event.kind === service.readyKind && (event.payload as { data?: { error?: unknown } } | null)?.data?.error === undefined)
    ? [`Your synthesized voice clip is saved in ${toolRef('library')}. If your model supports audio, listen via view_event_media before deciding whether to send it with ${toolRef('send')} or keep it to yourself.`]
    : []);

  ctx.tool({
    name: 'speak',
    experienceKind: 'ready',
    description: `Synthesize a custom voice audio clip asynchronously via the configured OpenAI-compatible TTS endpoint. Returns a voice:<uuid> ID immediately while synthesis runs in the background; when done, a ready observation arrives with the clip saved in ${toolRef('library')}. Listen back (via view_event_media if your model supports audio) before deciding whether to send it with ${toolRef('send')}.`,
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string', minLength: 1, maxLength: 2000, description: 'Spoken text to synthesize' },
        voice: { type: 'string', minLength: 1, maxLength: 120, description: 'Optional voice/speaker ID overriding the configured default' },
        speed: { type: 'number', minimum: 0.25, maximum: 4, description: 'Optional playback speed (0.25 to 4.0)' },
        format: { type: 'string', enum: ['mp3', 'ogg', 'wav'], description: 'Optional audio format overriding the configured default' },
        instructions: { type: 'string', minLength: 1, maxLength: 500, description: 'Optional style or tone instructions for endpoints that support them' },
      },
      required: ['text'],
      additionalProperties: false,
    },
    execute: args => service.speak(args),
  });

  ctx.tool({
    name: 'library',
    readOnly: true,
    review: true,
    description: 'List or search saved synthesized voice clips (text, duration, voice, timestamp, and usage history).',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', maxLength: 200, description: 'Optional keyword filter matching text, voice, model, or voiceId' },
        voice: { type: 'string', maxLength: 120, description: 'Optional exact voice/speaker filter' },
        limit: { type: 'integer', minimum: 1, maximum: 50, description: 'Maximum clips to return (default 10)' },
        offset: { type: 'integer', minimum: 0, description: 'Pagination offset (default 0)' },
      },
      additionalProperties: false,
    },
    execute: args => service.listLibrary(args),
  });

  ctx.tool({
    name: 'send',
    experienceKind: 'send',
    stale: true,
    endsThought: true,
    available: apps => canSendVoice(apps),
    chatTarget: (args, apps) => voiceSendChat(apps, args),
    description: `Send a saved voice:<uuid> clip from ${toolRef('library')} to a QQ group/private chat or Telegram chat. Specify exactly one of group_id (QQ group), user_id (QQ private), or chat_id (Telegram). Omit instance when only one matching chat app instance is available.`,
    parameters: {
      type: 'object',
      properties: {
        voiceId: { type: 'string', pattern: VOICE_ID_PATTERN.source, description: `Saved voice:<uuid> ID from ${toolRef('speak')} or ${toolRef('library')}` },
        platform: { type: 'string', enum: ['qq', 'telegram'], description: 'Optional platform disambiguator (qq or telegram)' },
        instance: { type: 'string', minLength: 1, maxLength: 64, description: 'Optional chat app instance ID when multiple instances on that platform are enabled' },
        group_id: { type: 'integer', minimum: 1, description: 'Target QQ group ID' },
        user_id: { type: 'integer', minimum: 1, description: 'Target QQ friend user ID' },
        chat_id: { anyOf: [{ type: 'integer' }, { type: 'string', minLength: 1, maxLength: 128 }], description: 'Target Telegram chat ID or @username' },
        message_thread_id: { type: 'integer', minimum: 1, description: 'Optional Telegram forum topic ID' },
        caption: { type: 'string', maxLength: 1024, description: 'Optional Telegram voice caption' },
      },
      required: ['voiceId'],
      additionalProperties: false,
    },
    execute: (args, call) => service.send(args, call),
  });

  ctx.activity({
    activity: 'Synthesize and send a custom voice clip',
    tools: ['speak', 'library', 'send'],
    instructions: `When a short spoken message fits the moment or someone asks for a voice clip and you want to, synthesize it with ${toolRef('speak')}, listen back when your model supports audio, and decide whether to send it with ${toolRef('send')}.`,
  });
}

export default defineApp({ ...manifest, apiVersion: 3, setup });
