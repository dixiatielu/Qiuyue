/**
 * What a QQ file message holds, told from its name: QQ's file hosts name no type. An image sent as a file is seen as
 * any image is, audio, video, and a PDF are perceived as media (ADR-0029), and common UTF-8 text/code files are
 * flagged as readable text; any other file stays a name in a line.
 */
export const MAX_CHAT_TEXT_FILE_BYTES = 256 * 1024;
export const CHAT_TEXT_FILE_CHUNK_CHARS = 8000;

const imageTypes: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
};

const mediaTypes: Record<string, { kind: 'audio' | 'video' | 'document'; mimeType: string }> = {
  pdf: { kind: 'document', mimeType: 'application/pdf' },
  mp4: { kind: 'video', mimeType: 'video/mp4' },
  mov: { kind: 'video', mimeType: 'video/quicktime' },
  webm: { kind: 'video', mimeType: 'video/webm' },
  mp3: { kind: 'audio', mimeType: 'audio/mpeg' },
  wav: { kind: 'audio', mimeType: 'audio/wav' },
  flac: { kind: 'audio', mimeType: 'audio/flac' },
  ogg: { kind: 'audio', mimeType: 'audio/ogg' },
  m4a: { kind: 'audio', mimeType: 'audio/mp4' },
  aac: { kind: 'audio', mimeType: 'audio/aac' },
};

const textTypes: Record<string, string> = {
  txt: 'text/plain',
  md: 'text/markdown',
  json: 'application/json',
  csv: 'text/csv',
  tsv: 'text/tab-separated-values',
  yaml: 'text/yaml',
  yml: 'text/yaml',
  xml: 'application/xml',
  log: 'text/plain',
  ini: 'text/plain',
  toml: 'application/toml',
  ts: 'text/typescript',
  tsx: 'text/typescript',
  js: 'text/javascript',
  jsx: 'text/javascript',
  mjs: 'text/javascript',
  cjs: 'text/javascript',
  py: 'text/x-python',
  rs: 'text/x-rust',
  go: 'text/x-go',
  java: 'text/x-java-source',
  c: 'text/x-c',
  cpp: 'text/x-c++',
  h: 'text/x-c',
  hpp: 'text/x-c++',
  sh: 'text/x-shellscript',
  sql: 'application/sql',
  html: 'text/html',
  css: 'text/css',
};

export type QqFileKind =
  | { kind: 'image'; mimeType: string }
  | { kind: 'audio' | 'video' | 'document'; mimeType: string }
  | { kind: 'text'; mimeType: string };

export function qqFileKind(name: unknown): QqFileKind | undefined {
  const extension = typeof name === 'string' ? /\.([A-Za-z0-9]{1,5})$/.exec(name)?.[1]?.toLowerCase() : undefined;
  if (!extension) return;
  if (imageTypes[extension]) return { kind: 'image', mimeType: imageTypes[extension] };
  if (mediaTypes[extension]) return mediaTypes[extension];
  if (textTypes[extension]) return { kind: 'text', mimeType: textTypes[extension] };
}

/** The name a file message shows, which SnowLuma gives as `name` and as `file`. */
export const qqFileName = (data: Record<string, unknown> | undefined) => String(data?.name ?? data?.file ?? '');

const utf8Strict = new TextDecoder('utf-8', { fatal: true });

/** Decode raw bytes as strict UTF-8 text, rejecting NUL bytes and binary control payloads. */
export function decodeUtf8TextFile(bytes: Buffer, fileName: string): string {
  if (bytes.includes(0)) {
    throw new Error(`File ${fileName} appears to be binary (contains NUL bytes) and cannot be read as text.`);
  }
  let text: string;
  try {
    text = utf8Strict.decode(bytes);
  } catch {
    throw new Error(`File ${fileName} is not valid UTF-8 text.`);
  }
  if (text.startsWith('\uFEFF')) text = text.slice(1);
  let controlChars = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if ((code >= 1 && code <= 8) || (code >= 14 && code <= 31)) controlChars++;
  }
  if (controlChars > 0 && (controlChars >= 8 || controlChars / Math.max(1, text.length) > 0.02)) {
    throw new Error(`File ${fileName} appears to be binary (contains non-text control bytes) and cannot be read as text.`);
  }
  return text;
}
