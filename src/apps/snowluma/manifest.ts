import type { AppManifest } from '../../app-sdk.js';

export interface SnowlumaFeatures {
  stickers: boolean;
  faces: boolean;
  qzoneShare: boolean;
}

export interface SnowlumaSettings {
  url: string;
  groups: number[];
  maxStreamBytes: number;
  requestTimeoutMs: number;
  reconnect: boolean;
  maxMediaBytes: number;
  features: SnowlumaFeatures;
}

export const DEFAULT_SNOWLUMA_URL = 'ws://127.0.0.1:3001';
export const DEFAULT_SNOWLUMA_MAX_STREAM_BYTES = 32_000_000;
export const DEFAULT_SNOWLUMA_REQUEST_TIMEOUT_MS = 20_000;
export const DEFAULT_SNOWLUMA_MAX_MEDIA_BYTES = 12_000_000;

export const DEFAULT_SNOWLUMA_FEATURES: Readonly<SnowlumaFeatures> = Object.freeze({
  stickers: true,
  faces: true,
  qzoneShare: true,
});

export const DEFAULT_SNOWLUMA_SETTINGS = {
  url: DEFAULT_SNOWLUMA_URL,
  groups: [] as number[],
  maxStreamBytes: DEFAULT_SNOWLUMA_MAX_STREAM_BYTES,
  features: {
    stickers: true,
    faces: true,
    qzoneShare: true,
  },
} as const;

export const SNOWLUMA_MANIFEST: AppManifest = {
  id: 'snowluma',
  apiVersion: 3,
  name: 'QQ (SnowLuma)',
  version: '1.0.0',
  description: 'Connect a QQ account via SnowLuma OneBot WebSocket API, including consolidated stickers, system faces, and Qzone sharing.',
  category: 'chat',
  apiVersionLabel: 'snowluma-onebot-v11',
  defaultEnabled: false,
  traits: {
    multiInstance: true,
    reload: 'restart',
    essential: true,
    account: {
      platform: 'qq',
      accountIdPattern: '^[1-9][0-9]{4,15}$',
      required: true,
      defaultTokenEnv: 'SNOWLUMA_TOKEN',
    },
  },
  defaults: {
    url: DEFAULT_SNOWLUMA_SETTINGS.url,
    groups: [...DEFAULT_SNOWLUMA_SETTINGS.groups],
    maxStreamBytes: DEFAULT_SNOWLUMA_SETTINGS.maxStreamBytes,
    features: { ...DEFAULT_SNOWLUMA_SETTINGS.features },
  },
  configSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      url: {
        type: 'string',
        minLength: 6,
        pattern: '^wss?://',
        title: 'SnowLuma WebSocket URL',
        description: 'WebSocket endpoint of the SnowLuma OneBot server (ws:// or wss://, without embedded credentials, query, or hash).',
      },
      groups: {
        type: 'array',
        items: { type: 'integer', minimum: 1 },
        title: 'Recovery Group IDs',
        description: 'QQ group IDs used for disconnect message history recovery and quietness awareness (ADR-0011).',
      },
      maxStreamBytes: {
        type: 'integer',
        minimum: 1,
        title: 'Max Stream Bytes',
        description: 'Maximum UTF-8 bytes buffered from a streaming SnowLuma operation.',
      },
      requestTimeoutMs: {
        type: 'integer',
        minimum: 1000,
        maximum: 600_000,
        title: 'Request Timeout (ms)',
        description: 'Per-request timeout in milliseconds for SnowLuma WebSocket calls (default 20000).',
      },
      reconnect: {
        type: 'boolean',
        title: 'Auto Reconnect',
        description: 'Whether to automatically reconnect the SnowLuma WebSocket client after a drop (default true).',
      },
      maxMediaBytes: {
        type: 'integer',
        minimum: 1,
        title: 'Max Media Bytes',
        description: 'Maximum bytes downloaded for image files attached to QQ messages (default 12000000).',
      },
      features: {
        type: 'object',
        additionalProperties: false,
        title: 'QQ Companion Features',
        properties: {
          stickers: {
            type: 'boolean',
            title: 'Stickers',
            description: 'Enable add_custom_face desc enhancement, search_stickers, vector recall, and chat annotations.',
          },
          faces: {
            type: 'boolean',
            title: 'System Faces',
            description: 'Enable view_face, system face name resolution, and automatic face image lookup.',
          },
          qzoneShare: {
            type: 'boolean',
            title: 'Qzone Share',
            description: 'Enable share_qzone_post for sharing Qzone posts as signed QQ cards.',
          },
        },
      },
    },
  },
};

/** Validate and normalize a SnowLuma WebSocket URL (ws:// or wss:// without credentials, query, or hash). */
export function validateSnowlumaUrl(raw: unknown): string {
  const urlString = raw === undefined ? DEFAULT_SNOWLUMA_URL : raw;
  if (typeof urlString !== 'string' || !urlString.trim()) {
    throw new Error('SnowLuma url must be a ws:// or wss:// URL.');
  }
  let parsed: URL;
  try {
    parsed = new URL(urlString);
  } catch {
    throw new Error(`Invalid SnowLuma URL: ${urlString}`);
  }
  if (!['ws:', 'wss:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error('SnowLuma URL must use ws:// or wss:// without embedded credentials, query parameters, or a fragment.');
  }
  return urlString;
}

/** Merge raw instance settings with SnowLuma defaults, supporting partial `features` objects. */
export function resolveSnowlumaSettings(raw: Readonly<Record<string, unknown>> = {}): SnowlumaSettings {
  const url = validateSnowlumaUrl(raw.url);

  const rawGroups = raw.groups ?? DEFAULT_SNOWLUMA_SETTINGS.groups;
  if (!Array.isArray(rawGroups) || rawGroups.some(id => !Number.isSafeInteger(id) || (id as number) <= 0)) {
    throw new Error('SnowLuma groups must contain positive QQ group IDs.');
  }
  const groups = [...new Set(rawGroups as number[])];

  const maxStreamBytes = raw.maxStreamBytes ?? DEFAULT_SNOWLUMA_MAX_STREAM_BYTES;
  if (!Number.isSafeInteger(maxStreamBytes) || (maxStreamBytes as number) <= 0) {
    throw new Error('SnowLuma maxStreamBytes must be a positive integer.');
  }

  const requestTimeoutMs = raw.requestTimeoutMs ?? DEFAULT_SNOWLUMA_REQUEST_TIMEOUT_MS;
  if (!Number.isSafeInteger(requestTimeoutMs) || (requestTimeoutMs as number) < 1000 || (requestTimeoutMs as number) > 600_000) {
    throw new Error('SnowLuma requestTimeoutMs must be an integer between 1000 and 600000.');
  }

  const reconnect = raw.reconnect ?? true;
  if (typeof reconnect !== 'boolean') {
    throw new Error('SnowLuma reconnect must be a boolean.');
  }

  const maxMediaBytes = raw.maxMediaBytes ?? DEFAULT_SNOWLUMA_MAX_MEDIA_BYTES;
  if (!Number.isSafeInteger(maxMediaBytes) || (maxMediaBytes as number) <= 0) {
    throw new Error('SnowLuma maxMediaBytes must be a positive integer.');
  }

  const rawFeatures = raw.features;
  if (rawFeatures !== undefined && (!rawFeatures || typeof rawFeatures !== 'object' || Array.isArray(rawFeatures))) {
    throw new Error('SnowLuma features must be an object of booleans.');
  }
  const featureObj = (rawFeatures ?? {}) as Record<string, unknown>;
  for (const key of Object.keys(featureObj)) {
    if (!['stickers', 'faces', 'qzoneShare'].includes(key)) {
      throw new Error(`Unknown SnowLuma feature "${key}".`);
    }
    if (featureObj[key] !== undefined && typeof featureObj[key] !== 'boolean') {
      throw new Error(`SnowLuma features.${key} must be a boolean.`);
    }
  }

  return {
    url,
    groups,
    maxStreamBytes: maxStreamBytes as number,
    requestTimeoutMs: requestTimeoutMs as number,
    reconnect,
    maxMediaBytes: maxMediaBytes as number,
    features: {
      stickers: (featureObj.stickers as boolean | undefined) ?? DEFAULT_SNOWLUMA_FEATURES.stickers,
      faces: (featureObj.faces as boolean | undefined) ?? DEFAULT_SNOWLUMA_FEATURES.faces,
      qzoneShare: (featureObj.qzoneShare as boolean | undefined) ?? DEFAULT_SNOWLUMA_FEATURES.qzoneShare,
    },
  };
}
