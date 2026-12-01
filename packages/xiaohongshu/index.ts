import { isIP } from 'node:net';
import { defineApp, type AppCall, type AppContext, type AppManifest, type MediaLocation } from '../../src/app-sdk.js';
import manifestJson from './app.json' with { type: 'json' };
import {
  registerOnlineReading,
  PlatformNetwork,
  ReadingHistory,
  canShareInQq,
  qqShareChat,
  qqShareParameters,
  qqShareTarget,
  resolveCredentialEnv,
  type AppStorage,
  type NetworkSettings,
  type OnlineReader,
  type QqShareArgs,
  type ReadingEntry,
  type ReadingItem,
} from '../online-reading/index.js';

const manifest = manifestJson as AppManifest;
const DEFAULT_TOKEN_ENV = 'XIAOHONGSHU_TOKEN';

const text = (value: unknown, max = 1000) => String(value ?? '').slice(0, max);
const idPattern = /^[a-f\d]{24}$/i;
const shortLinkPath = /^\/[A-Za-z0-9/_-]{1,128}$/;
const allowedPublicHosts = new Set(['xhslink.com', 'www.xiaohongshu.com', 'xiaohongshu.com', 'm.xiaohongshu.com']);
const noteHosts = new Set(['www.xiaohongshu.com', 'xiaohongshu.com', 'm.xiaohongshu.com']);
const MAX_SHORT_LINK_HOPS = 4;
function picture(image: any): string | undefined {
  const value = image?.urlDefault || image?.infoList?.find((entry: any) => entry.imageScene === 'WB_DFT')?.url || image?.url || image?.urlPre;
  if (typeof value !== 'string') return;
  try { const url = new URL(value); if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password) return url.href; } catch { /* no usable image */ }
}
const agent = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';
/** A Xiaohongshu CDN address: the service names the hosts of a note's pictures, video, and subtitles, never another. */
function cdn(value: unknown): URL | undefined {
  if (typeof value !== 'string') return;
  try { const url = new URL(value); if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && /(^|\.)xhscdn\.com$/.test(url.hostname)) return url; } catch { /* not an address */ }
}
/**
 * The files a video note is offered in. The service keys them by codec under names it changes (EF4 was H.264 and EF5
 * HEVC in November 2026), so they are told apart by what they say of themselves.
 */
const videoStreams = (video: any): any[] => Object.values(video?.media?.stream ?? {}).flatMap(list => Array.isArray(list) ? list : []);
/** SubRip text as the lines it shows, each with when it appears. */
export function subRipLines(srt: string): { from: number; text: string }[] {
  const lines: { from: number; text: string }[] = [];
  for (const block of srt.replace(/\r/g, '').split(/\n{2,}/)) {
    const rows = block.split('\n'); const at = rows.findIndex(row => row.includes('-->'));
    const time = at < 0 ? undefined : /(\d+):(\d+):(\d+)[,.](\d+)/.exec(rows[at]!);
    const content = rows.slice(at + 1).join(' ').replace(/<[^>]*>/g, '').trim();
    if (time && content) lines.push({ from: Number(time[1]) * 3600 + Number(time[2]) * 60 + Number(time[3]) + Number(time[4]) / 1000, text: content });
  }
  return lines;
}
/**
 * The link the Xiaohongshu web page copies when a note is shared. A note opens for someone else only with its access
 * token and where that came from. In November 2026 the plain note URL led to Xiaohongshu's 404 page ("当前笔记暂时无法浏览",
 * error 300031, on the desktop site), as did a link with the token alone in QQ's mobile browser, where this link opened
 * the note without a login; the desktop site asked to log in first.
 */
export const xiaohongshuShareLink = (id: string, token: string, source = 'pc_share') =>
  `https://www.xiaohongshu.com/discovery/item/${id}?source=webshare&xhsshare=pc_web&xsec_token=${encodeURIComponent(token)}&xsec_source=${encodeURIComponent(source)}`;

function isPublicXiaohongshuUrl(url: URL): boolean {
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  return ['https:', 'http:'].includes(url.protocol)
    && !url.username && !url.password && !url.port
    && !isIP(host) && allowedPublicHosts.has(host);
}

export interface XiaohongshuReference {
  id?: string;
  token?: string;
  source?: string;
  short?: string;
}

export function xiaohongshuReference(input: string): XiaohongshuReference {
  if (idPattern.test(input)) return { id: input };
  let url: URL; try { url = new URL(input); } catch { throw new Error('Use a Xiaohongshu note ID, note URL, or xhslink.com short link.'); }
  if (!isPublicXiaohongshuUrl(url)) throw new Error('Use a Xiaohongshu note URL or xhslink.com short link.');
  const host = url.hostname.toLowerCase();
  if (host === 'xhslink.com') {
    if (/(?:^|\/)\.\.(?:\/|$)|%2e%2e/i.test(input) || !shortLinkPath.test(url.pathname)) throw new Error('Invalid xhslink.com short link.');
    return { short: `https://xhslink.com${url.pathname}${url.search}` };
  }
  if (!noteHosts.has(host)) throw new Error('Use a Xiaohongshu note URL or xhslink.com short link.');
  const match = /^\/(?:explore|discovery\/item)\/([a-f\d]{24})\/?$/i.exec(url.pathname);
  if (!match) throw new Error('Use a Xiaohongshu note URL.');
  const token = url.searchParams.get('xsec_token') || undefined;
  const source = url.searchParams.get('xsec_source') || undefined;
  return { id: match[1]!, ...(token ? { token } : {}), ...(source ? { source } : {}) };
}

/** The operator owns this service endpoint; note URLs never determine where credentials are sent. */
export class XiaohongshuReader implements OnlineReader {
  private history: ReadingHistory;
  private loggedInUntil = 0;
  private base: string;
  constructor(
    private network: PlatformNetwork,
    storage: AppStorage,
    baseUrl: string,
    private token: () => string | undefined,
    private browseToolName = 'browse',
  ) {
    const url = new URL(baseUrl);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error('xiaohongshu.baseUrl must be an HTTP/HTTPS service URL without credentials, query or fragment.');
    this.base = url.href.replace(/\/$/, ''); this.history = new ReadingHistory(storage);
  }
  private async resolveReference(input: string, signal?: AbortSignal): Promise<{ id: string; token?: string; source?: string }> {
    const parsed = xiaohongshuReference(input);
    if (parsed.id) return { id: parsed.id, ...(parsed.token ? { token: parsed.token } : {}), ...(parsed.source ? { source: parsed.source } : {}) };
    if (!parsed.short) throw new Error('Use a Xiaohongshu note ID, note URL, or xhslink.com short link.');
    let current = parsed.short;
    const visited = new Set<string>([current]);
    for (let hop = 0; hop < MAX_SHORT_LINK_HOPS; hop++) {
      // Never send service Authorization tokens or cookies to public short-link hosts.
      const response = await this.network.request(current, { headers: { 'User-Agent': agent } }, signal, true);
      const location = response.headers.get('location');
      if (!location) throw new Error('Xiaohongshu short link did not resolve to a note.');
      let next: URL;
      try { next = new URL(location, current); } catch { throw new Error('Xiaohongshu short link returned an invalid redirect URL.'); }
      if (!isPublicXiaohongshuUrl(next)) throw new Error('Xiaohongshu short link redirected to an unsupported host.');
      const nextHost = next.hostname.toLowerCase();
      if (noteHosts.has(nextHost)) {
        const match = /^\/(?:explore|discovery\/item)\/([a-f\d]{24})\/?$/i.exec(next.pathname);
        if (match) {
          const token = next.searchParams.get('xsec_token') || undefined;
          const source = next.searchParams.get('xsec_source') || undefined;
          return { id: match[1]!, ...(token ? { token } : {}), ...(source ? { source } : {}) };
        }
      }
      const nextHref = next.href;
      if (visited.has(nextHref)) throw new Error('Xiaohongshu short link redirected in a loop.');
      visited.add(nextHref);
      current = nextHref;
    }
    throw new Error('Xiaohongshu short link exceeded the redirect limit.');
  }
  private async request(path: string, signal?: AbortSignal, body?: unknown, write = false) {
    const token = this.token();
    const result = await this.network[write ? 'write' : 'json'](`${this.base}/api/v1/${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { Accept: 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }, signal);
    if (result.success !== true || !result.data || typeof result.data !== 'object') {
      this.loggedInUntil = 0;
      // Provider details can contain cookies or request URLs. Keep them out of model context and logs.
      throw new Error('Xiaohongshu read failed; check service login and availability. No automatic retry.');
    }
    return result.data;
  }
  private async login(signal?: AbortSignal) {
    if (Date.now() < this.loggedInUntil) return;
    const status = await this.request('login/status', signal);
    if (status.is_logged_in !== true) throw new Error('Xiaohongshu is not logged in. Log into the configured xiaohongshu-mcp service first.');
    this.loggedInUntil = Date.now() + 60_000;
  }
  private item(id: string, note: any, token?: string, source?: string): ReadingItem {
    if (!idPattern.test(id)) throw new Error('Xiaohongshu returned an invalid note ID.');
    const noteType = text(note.type, 50) || undefined;
    const locator = token ? { token, ...(source ? { source } : {}) } : undefined;
    return { id, title: text(note.title ?? note.displayTitle, 300), author: text(note.user?.nickname ?? note.user?.nickName, 100),
      url: `https://www.xiaohongshu.com/explore/${id}`, description: text(note.desc, 2000), cover: picture(note.cover ?? note.imageList?.[0]),
      ...(noteType ? { noteType } : {}),
      ...(locator ? { locator } : {}),
    };
  }
  async browse(query: string | undefined, page: number, signal?: AbortSignal) {
    if (page !== 1) throw new Error('This Xiaohongshu service provides one result batch, not paginated feeds. Search for another topic instead.');
    if (query !== undefined && !query.trim()) throw new Error('A search query must not be blank.');
    await this.login(signal);
    const data = await this.request(query ? `feeds/search?keyword=${encodeURIComponent(query)}` : 'feeds/list', signal);
    if (!Array.isArray(data.feeds)) throw new Error('Xiaohongshu returned an invalid feed list.');
    const notes = data.feeds.filter((entry: any) => entry.modelType === 'note' && entry.noteCard);
    return { items: notes.slice(0, 10).map((entry: any) => this.item(entry.id, entry.noteCard, entry.xsecToken)), more: false, mode: query ? 'search sample' : 'recommendation sample' };
  }
  async favorite(item: ReadingEntry, saved: boolean, call: AppCall) {
    const token = item.locator?.token;
    if (!token) throw new Error('Discover this note again to obtain its current access token before favoriting.');
    await this.login(call.signal);
    const action = await call.action('favorite', { id: item.id, saved }, async signal => {
      const result = await this.request('feeds/favorite', signal, { feed_id: item.id, xsec_token: token, unfavorite: !saved }, true);
      if (result.success !== true || result.feed_id !== item.id) throw new Error('Xiaohongshu did not confirm the requested favorite action.');
      return { id: item.id, saved, platform: 'xiaohongshu' };
    });
    // As with likes, a reused success receipt may predate a later removal.
    return { confirmed: action.outcome.status === 'success' && !action.reused, saved, action };
  }
  async like(item: ReadingEntry, liked: boolean, call: AppCall) {
    const token = item.locator?.token;
    if (!token) throw new Error('Discover this note again to obtain its current access token before liking.');
    await this.login(call.signal);
    const currentLike = async (signal: AbortSignal) => {
      const result = await this.request('feeds/detail', signal, { feed_id: item.id, xsec_token: token, load_all_comments: false });
      const note = result.data?.note;
      if (note?.noteId !== item.id || typeof note.interactInfo?.liked !== 'boolean') throw new Error('Xiaohongshu returned an invalid or different note like state.');
      return note.interactInfo.liked as boolean;
    };
    if (await currentLike(call.signal) === liked) return { confirmed: true, liked, unchanged: true };
    const action = await call.action('like', { id: item.id, liked }, async signal => {
      const result = await this.request('feeds/like', signal, { feed_id: item.id, xsec_token: token, unlike: !liked }, true);
      if (result.success !== true || result.feed_id !== item.id) throw new Error('Xiaohongshu did not confirm the requested like action.');
      if (await currentLike(signal) !== liked) throw new Error('Xiaohongshu like state could not be confirmed after dispatch.');
      return { id: item.id, liked, platform: 'xiaohongshu' };
    });
    // A reused success receipt may predate an unlike or a change in another client.
    return { confirmed: action.outcome.status === 'success' && !action.reused, liked, action };
  }
  /**
   * Send a note into a QQ chat as someone sharing it does: its share link, alone in a message. There is no card to sign
   * from a desktop QQ account, and what she says of it is a message of her own.
   */
  async share(args: { id: string } & QqShareArgs, call: AppCall) {
    const { instance, operation, target, chat } = qqShareTarget(call.apps, args);
    const reference = await this.resolveReference(args.id, call.signal);
    const entry = this.history.get(reference.id);
    const token = reference.token || entry?.locator?.token;
    if (!token) throw new Error(`This note needs a current access token to open for others. Find it again with ${this.browseToolName} before sharing.`);
    const source = reference.source || entry?.locator?.source || 'pc_share';
    const url = xiaohongshuShareLink(reference.id, token, source);
    const { outcome, reused } = await call.apps.perform('share', { instance, ...target, id: reference.id }, async dispatch => {
      const receipt = await dispatch(instance, operation, { ...target, message: [{ type: 'text', data: { text: url } }] }) as Record<string, unknown> | null;
      const messageId = typeof receipt?.message_id === 'number' ? receipt.message_id : undefined;
      return { ...(messageId === undefined ? {} : { message_id: messageId }), receipt, id: reference.id, url, instance };
    }, { target: chat });
    if (outcome.status !== 'success') throw new Error(JSON.stringify({ actionId: outcome.id, outcome: outcome.status, reused, error: outcome.result, instruction: 'Use inspect_actions to check the action record.' }));
    const saved = (outcome.result ?? {}) as { message_id?: number; receipt?: unknown; url?: string };
    const summary = {
      id: reference.id, title: entry?.title ?? '', url: saved.url ?? url, instance, ...target, actionId: outcome.id, reused,
      ...(saved.message_id === undefined ? {} : { message_id: saved.message_id }),
      receipt: saved.receipt ?? null,
    };
    const recorded = call.record('share', summary);
    return { sourceId: recorded.sourceId, outcome: 'success', ...summary };
  }
  /**
   * Where a video note's video can be played now. Its addresses are signed and lapse, so the note is read again with the
   * access token kept from browsing. Of the files that hold picture and sound together, the smallest is taken: HEVC at
   * about 0.9 Mbit/s where H.264 runs 2 to 3.4.
   */
  async locate(id: string, signal?: AbortSignal): Promise<MediaLocation> {
    const token = this.history.get(id)?.locator?.token;
    if (!token) throw new Error(`This note needs a current access token. Find it again with ${this.browseToolName} before watching.`);
    await this.login(signal);
    const result = await this.request('feeds/detail', signal, { feed_id: id, xsec_token: token, load_all_comments: false });
    const note = result.data?.note;
    if (note?.noteId !== id) throw new Error('Xiaohongshu returned an invalid or different note.');
    const files = videoStreams(note.video)
      .filter(file => file.format === 'mp4' && typeof file.audioCodec === 'string' && file.audioCodec && (cdn(file.masterUrl) || cdn(file.backupUrls?.[0])))
      .sort((a, b) => (Number(a.size) || Infinity) - (Number(b.size) || Infinity));
    const file = files[0];
    if (!file) throw new Error('Xiaohongshu offered no video file with sound for this note.');
    const url = cdn(file.masterUrl) ?? cdn(file.backupUrls[0])!;
    const seconds = Number(file.duration) / 1000, bytes = Number(file.size);
    return { url: url.href, mimeType: 'video/mp4', headers: { 'User-Agent': agent }, ...(seconds > 0 ? { seconds } : {}), ...(bytes > 0 ? { bytes } : {}) };
  }
  video(reading: Record<string, unknown>) {
    const id = reading.id, video = reading.video as { seconds?: unknown } | undefined;
    if (typeof id !== 'string' || !idPattern.test(id) || reading.noteType !== 'video') return;
    const seconds = Number(video?.seconds);
    return { ...(seconds > 0 ? { seconds } : {}), locate: (signal: AbortSignal) => this.locate(id, signal) };
  }
  /** A video note's subtitles, the Chinese ones where there are several. */
  private async subtitles(video: any, signal?: AbortSignal) {
    const tracks = video?.subtitles && typeof video.subtitles === 'object' ? video.subtitles as Record<string, any[]> : {};
    const language = ['zh-CN', 'source', ...Object.keys(tracks)].find(key => Array.isArray(tracks[key]) && tracks[key]!.length);
    if (!language) return { status: 'not_available', lines: [] };
    const url = cdn(tracks[language]![0]?.url);
    if (!url) throw new Error('Unexpected subtitle host.');
    const response = await this.network.request(url.href, { headers: { 'User-Agent': agent } }, signal);
    const lines: { from: number; text: string }[] = []; let length = 0;
    const all = subRipLines(await response.text());
    for (const line of all) { if (length + line.text.length > 10_000) break; lines.push({ from: Math.round(line.from * 10) / 10, text: text(line.text, 1000) }); length += line.text.length; }
    return { status: 'available', language, lines, total: all.length, truncated: lines.length < all.length };
  }
  async read(input: string, previous: ReadingEntry | undefined, _restart: boolean, signal?: AbortSignal) {
    const reference = await this.resolveReference(input, signal);
    previous ??= this.history.get(reference.id);
    const token = reference.token || previous?.locator?.token;
    const source = reference.source || previous?.locator?.source;
    if (!token) throw new Error(`This note needs a current access token. Discover it with ${this.browseToolName} first, or supply its full URL or xhslink.com short link including xsec_token.`);
    await this.login(signal);
    const result = await this.request('feeds/detail', signal, { feed_id: reference.id, xsec_token: token, load_all_comments: false });
    const data = result.data;
    if (!data?.note || data.note.noteId !== reference.id || typeof data.note.desc !== 'string') throw new Error('Xiaohongshu returned an invalid or different note.');
    const images = (Array.isArray(data.note.imageList) ? data.note.imageList : []).map(picture).filter((url: unknown): url is string => typeof url === 'string');
    const isVideo = data.note.type === 'video';
    const warnings: string[] = [];
    const subtitles = !isVideo ? undefined : await this.subtitles(data.note.video, signal).catch(error => {
      signal?.throwIfAborted(); warnings.push(`subtitles: ${error instanceof Error ? error.message : 'unavailable'}`); return { status: 'unavailable', lines: [] };
    });
    const seconds = Number(data.note.video?.capa?.duration ?? data.note.video?.media?.video?.duration);
    const comments = Array.isArray(data.comments?.list) ? data.comments.list.slice(0, 8).map((entry: any) => ({
      id: text(entry.id, 100), author: text(entry.userInfo?.nickname, 100), text: text(entry.content, 1000),
      replies: (Array.isArray(entry.subComments) ? entry.subComments : []).slice(0, 2).map((reply: any) => ({ author: text(reply.userInfo?.nickname, 100), text: text(reply.content, 600) })),
    })) : null;
    return { item: this.item(reference.id, data.note, token, source), imageUrls: images.slice(0, 20), content: {
      perception: isVideo
        ? 'Note text, its subtitle text where the platform has one, and a sample of comments, with its cover attached in this same tool response where there is one. The video itself has not been watched: view_event_media with this sourceId (index 0) plays it for you to see and hear, in parts when it is long.'
        : 'Note text and a sample of comments, with available images attached in this same tool response. Only URLs listed in imageDelivery.attached were delivered as images; failed or omitted images have not been perceived. Use view_event_image for those only if needed. Live Photos have not been played or heard.',
      text: text(data.note.desc, 12_000), textTruncated: data.note.desc.length > 12_000,
      noteType: text(data.note.type, 50), images: images.slice(0, 20), totalImages: images.length,
      ...(isVideo ? { video: { ...(seconds > 0 ? { seconds } : {}), index: 0 }, subtitles } : {}),
      comments, commentsAreSample: true, commentsHaveMore: data.comments?.hasMore ?? null,
      ...(warnings.length ? { warnings } : {}),
    } };
  }
}

export function setup(ctx: AppContext) {
  const options = ctx.settings as NetworkSettings & { baseUrl: string; tokenEnv?: string };
  const tokenEnv = resolveCredentialEnv(ctx, options.tokenEnv, DEFAULT_TOKEN_ENV, true);
  const toolRef = (op: string) => `${ctx.instanceId}__${op}`;
  const reader = new XiaohongshuReader(
    new PlatformNetwork(ctx.appId, ctx.storage, options),
    ctx.storage,
    options.baseUrl,
    () => ctx.credential(tokenEnv),
    toolRef('browse'),
  );
  registerOnlineReading(ctx, reader, {
    browse: `Browse Xiaohongshu recommendations or search for a topic. This service returns one bounded batch; only page 1 is supported. Each item may include noteType ("normal" image/text notes deliver text and actual pictures in ${toolRef('read')}; "video" notes deliver text, subtitles where there are some, comments and the cover, and the video can then be watched).`,
    read: 'Read a discovered Xiaohongshu note ID, full note URL, or xhslink.com short link: text, sampled comments and actual images together in one response. imageDelivery identifies attached, failed and omitted images; no extra viewing call is needed for attached images. Reading a video note is not watching it; to watch and hear it yourself, call view_event_media with the returned sourceId.',
    activity: `Browse Xiaohongshu pictures and notes that interest you, or revisit something kept in ${toolRef('history')}; stop, keep it to yourself, or share a genuine find`,
    browseGuidance: 'Search by topics you genuinely enjoy, or occasionally browse recommendations without a query.',
  });
  ctx.tool({
    name: 'share',
    experienceKind: 'share',
    stale: true,
    available: apps => canShareInQq(apps),
    chatTarget: (args, apps) => qqShareChat(apps, args),
    description: 'Share a Xiaohongshu note into a QQ group or private chat: its share link is sent alone as one message, the way a note arrives when someone shares it. The note URL in browse and read results does not open for anyone else; this link does. Pass the note ID, note URL, or xhslink.com short link, and specify exactly one of group_id or user_id; omit instance when only one QQ app instance can send. Anything you want to say about the note is a separate chat message, before or after this one, or nothing.',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', minLength: 1, maxLength: 2000, description: 'Xiaohongshu note ID, note URL, or xhslink.com short link' },
        ...qqShareParameters,
      },
      required: ['id'],
      additionalProperties: false,
    },
    execute: (args, call) => reader.share(args, call),
  });
  ctx.activity({
    activity: 'Share a Xiaohongshu note in QQ',
    tools: ['share'],
    instructions: `To share a Xiaohongshu note in a QQ group or private chat, use ${toolRef('share')}; do not paste the note URL from browse or read results yourself, since it does not open for others. Share only notes you actually read, choosing a fitting audience and timing; anything you want to say about it goes in your own chat message, sent separately. Keep sharing occasional and natural rather than routine.`,
  });
}

export default defineApp({ ...manifest, apiVersion: 3, setup });
