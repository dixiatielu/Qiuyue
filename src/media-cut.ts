import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mp4Seconds } from './media.js';

/** A part of a video, as an MP4 holding its picture and sound, and how long it plays. */
export interface VideoPart { data: Buffer; seconds: number }
export type VideoCutter = (source: { url: string; headers?: Record<string, string> }, from: number, seconds: number, maxBytes: number, signal?: AbortSignal) => Promise<VideoPart>;

/** A frame of a video at a point in it, as a JPEG. */
export interface VideoStill { at: number; data: Buffer }
/** Where ffmpeg reads a video: an address, or bytes already fetched. */
export type VideoInput = { url: string; headers?: Record<string, string> } | { data: Buffer };
export type StillTaker = (input: VideoInput, at: { start: number; every: number; count: number }, signal?: AbortSignal) => Promise<VideoStill[]>;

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
/** The options that open an address for ffmpeg: the network alone, so an address cannot reach local files or the other protocols ffmpeg knows. */
function networkInput(source: { url: string; headers?: Record<string, string> }): string[] {
  const url = new URL(source.url);
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('Only a video read over HTTP or HTTPS can be cut.');
  const headers = Object.entries(source.headers ?? {}).map(([name, value]) => {
    if (!headerName.test(name) || /[\r\n]/.test(value)) throw new Error('A request header for the video is malformed.');
    return `${name}: ${value}\r\n`;
  }).join('');
  return ['-protocol_whitelist', 'http,https,tcp,tls', '-rw_timeout', '30000000', ...(headers ? ['-headers', headers] : []), '-i', url.href];
}
function ffmpeg(args: string[], failure: string, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const child = spawn('ffmpeg', ['-nostdin', '-hide_banner', '-loglevel', 'error', ...args], { stdio: ['ignore', 'ignore', 'pipe'], ...(signal ? { signal } : {}), killSignal: 'SIGKILL' });
    let errors = '';
    child.stderr.on('data', (chunk: Buffer) => { errors = (errors + chunk.toString()).slice(-2000); });
    child.on('error', error => reject((error as NodeJS.ErrnoException).code === 'ENOENT'
      ? new Error('ffmpeg is not installed, so a video cannot be cut into parts or shown as stills.')
      : error));
    child.on('close', code => { if (code === 0) resolve(); else reject(new Error(`${failure}${reason(errors)}.`)); });
  });
}

export const cutVideo: VideoCutter = async (source, from, seconds, maxBytes, signal) => {
  const input = networkInput(source);
  const directory = await mkdtemp(join(tmpdir(), 'qiuyue-video-'));
  const output = join(directory, 'part.mp4');
  try {
    // The input options seek before the address is opened, so ffmpeg reads by range from the keyframe before `from`.
    const at = input.indexOf('-i');
    await ffmpeg([
      ...input.slice(0, at), '-ss', String(from), '-t', String(seconds), ...input.slice(at),
      '-map', '0:v:0', '-map', '0:a:0?', '-c', 'copy', '-sn', '-dn',
      // ffmpeg finishes the file once it passes this size, by up to a frame and the index; a 720p keyframe can be a few percent.
      '-fs', String(Math.floor(maxBytes * 0.9)),
      '-movflags', '+faststart', '-f', 'mp4', '-y', output,
    ], 'ffmpeg could not cut the video', signal);
    signal?.throwIfAborted();
    const data = await readFile(output);
    if (data.byteLength > maxBytes) throw new Error('The cut part of the video came out over the size limit.');
    const length = mp4Seconds(data);
    if (!length) throw new Error('ffmpeg produced no playable video.');
    return { data, seconds: length };
  } finally { await rm(directory, { recursive: true, force: true }); }
};

/** The longer side of a still: enough to read the words on screen, at about what one image costs. */
const STILL_EDGE = 768;
/**
 * `count` frames of a video, `every` seconds apart from `start`, as JPEGs no larger than 768 pixels a side. ffmpeg reads
 * the stretch once and keeps a frame for each interval; seeking each point on its own read a long video's index again
 * for every still, 18 s for eight where this takes 3. A point past the end gives no frame.
 */
export const videoStills: StillTaker = async (input, at, signal) => {
  const directory = await mkdtemp(join(tmpdir(), 'qiuyue-stills-'));
  try {
    const seek = ['-ss', String(at.start), '-t', String(at.every * at.count)];
    let open: string[];
    if ('data' in input) {
      const file = join(directory, 'video');
      await writeFile(file, input.data);
      open = ['-protocol_whitelist', 'file', ...seek, '-i', file];
    } else {
      const network = networkInput(input); const i = network.indexOf('-i');
      open = [...network.slice(0, i), ...seek, ...network.slice(i)];
    }
    await ffmpeg([
      ...open, '-map', '0:v:0',
      '-vf', `fps=1/${at.every},scale=w='min(${STILL_EDGE},iw)':h='min(${STILL_EDGE},ih)':force_original_aspect_ratio=decrease:force_divisible_by=2`,
      '-frames:v', String(at.count), '-q:v', '3', '-f', 'image2', '-y', join(directory, 'still-%d.jpg'),
    ], 'ffmpeg could not take stills from the video', signal);
    signal?.throwIfAborted();
    const stills: VideoStill[] = [];
    for (let index = 0; index < at.count; index++) {
      const data = await readFile(join(directory, `still-${index + 1}.jpg`)).catch(() => undefined);
      if (!data?.length) break;
      stills.push({ at: Math.round((at.start + at.every * index) * 10) / 10, data });
    }
    return stills;
  } finally { await rm(directory, { recursive: true, force: true }); }
};
