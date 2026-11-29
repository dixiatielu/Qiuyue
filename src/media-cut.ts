import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mp4Seconds } from './media.js';

/** A part of a video, as an MP4 holding its picture and sound, and how long it plays. */
export interface VideoPart { data: Buffer; seconds: number }
export type VideoCutter = (source: { url: string; headers?: Record<string, string> }, from: number, seconds: number, maxBytes: number, signal?: AbortSignal) => Promise<VideoPart>;

const headerName = /^[!#$%&'*+.^_`|~\w-]+$/;
/** The last thing ffmpeg said, without the addresses it names, which can carry a host's signature. */
const reason = (errors: string) => {
  const line = errors.trim().split('\n').at(-1)?.replace(/\w+:\/\/\S+/g, '<url>').slice(0, 200);
  return line ? `: ${line}` : '';
};

/**
 * Cut `seconds` of a video from `from` with ffmpeg, which reads it over HTTP(S) and seeks by range, copying its streams
 * into an MP4 without encoding them again. The part holds the frames from the keyframe before `from`, which its edit list
 * hides, so it plays from `from` and its header says how long it plays. It ends early rather than grow past `maxBytes`.
 */
export const cutVideo: VideoCutter = async (source, from, seconds, maxBytes, signal) => {
  const url = new URL(source.url);
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('Only a video read over HTTP or HTTPS can be cut.');
  const headers = Object.entries(source.headers ?? {}).map(([name, value]) => {
    if (!headerName.test(name) || /[\r\n]/.test(value)) throw new Error('A request header for the video is malformed.');
    return `${name}: ${value}\r\n`;
  }).join('');
  const directory = await mkdtemp(join(tmpdir(), 'qiuyue-video-'));
  const output = join(directory, 'part.mp4');
  try {
    await new Promise<void>((resolve, reject) => {
      const child = spawn('ffmpeg', [
        '-nostdin', '-hide_banner', '-loglevel', 'error',
        // The network alone: an address must not reach local files or the other protocols ffmpeg knows.
        '-protocol_whitelist', 'http,https,tcp,tls', '-rw_timeout', '30000000',
        ...(headers ? ['-headers', headers] : []),
        '-ss', String(from), '-t', String(seconds), '-i', url.href,
        '-map', '0:v:0', '-map', '0:a:0?', '-c', 'copy', '-sn', '-dn',
        // ffmpeg finishes the file once it passes this size, a little beyond it.
        '-fs', String(Math.floor(maxBytes * 0.95)),
        '-movflags', '+faststart', '-f', 'mp4', '-y', output,
      ], { stdio: ['ignore', 'ignore', 'pipe'], ...(signal ? { signal } : {}), killSignal: 'SIGKILL' });
      let errors = '';
      child.stderr.on('data', (chunk: Buffer) => { errors = (errors + chunk.toString()).slice(-2000); });
      child.on('error', error => reject((error as NodeJS.ErrnoException).code === 'ENOENT'
        ? new Error('ffmpeg is not installed, so a video longer or larger than the limits cannot be watched in parts.')
        : error));
      child.on('close', code => { if (code === 0) resolve(); else reject(new Error(`ffmpeg could not cut the video${reason(errors)}.`)); });
    });
    signal?.throwIfAborted();
    const data = await readFile(output);
    if (data.byteLength > maxBytes) throw new Error('The cut part of the video came out over the size limit.');
    const length = mp4Seconds(data);
    if (!length) throw new Error('ffmpeg produced no playable video.');
    return { data, seconds: length };
  } finally { await rm(directory, { recursive: true, force: true }); }
};
