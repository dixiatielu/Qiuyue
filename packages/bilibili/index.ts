import { createHash } from 'node:crypto';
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
const DEFAULT_COOKIE_ENV = 'BILIBILI_COOKIE';

/** Signing the card is what a Bilibili share needs beside sending it. */
const cardSigning = ['get_mini_app_ark'];
const api = 'https://api.bilibili.com';
const agent = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';
// Bilibili's WBI permutation, also documented by Aurabot's src/bili/api.js.
const permutation = [46,47,18,2,53,8,23,32,15,50,10,31,58,3,45,35,27,43,5,49,33,9,42,19,29,28,14,39,12,38,41,13,37,48,7,16,24,55,40,61,26,17,0,1,60,51,30,4,22,25,54,21,56,59,6,63,57,62,11,36,20,34,44,52];
export function signBilibili(parameters: Record<string, string | number>, img: string, sub: string, now = Date.now()) {
  const secret = permutation.map(index => (img + sub)[index]).join('').slice(0, 32);
  const values = { ...parameters, wts: Math.floor(now / 1000) };
  const query = Object.entries(values).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(String(value).replace(/[!'()*]/g, ''))}`).join('&');
  return `${query}&w_rid=${createHash('md5').update(query + secret).digest('hex')}`;
}
const text = (value: unknown, max = 1000) => String(value ?? '').replace(/<[^>]*>/g, '').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').slice(0, max);
const imageUrl = (value: unknown) => typeof value === 'string' ? value.startsWith('//') ? `https:${value}` : value : undefined;
/** Bilibili's own video hosts, its peer CDN, and the CDN it uses abroad. */
const videoHost = /(^|\.)(bilivideo\.com|bilivideo\.cn|szbdyd\.com|akamaized\.net)$/;
function parseDuration(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return Math.round(value);
  if (typeof value !== 'string') return undefined;
  const parts = value.trim().split(':');
  if (parts.length < 2 || parts.length > 3 || !parts.every(part => /^\d+$/.test(part))) return undefined;
  return parts.reduce((total, part) => total * 60 + Number(part), 0);
}
export function bilibiliReference(input: string): { bvid?: string; aid?: string; part?: number; short?: string } {
  if (/^BV[0-9A-Za-z]{10}$/.test(input)) return { bvid: input };
  if (/^av\d+$/i.test(input)) return { aid: input.slice(2) };
  let url: URL; try { url = new URL(input); } catch { throw new Error('Use a BV/av ID or a Bilibili video URL.'); }
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.port) throw new Error('Invalid Bilibili URL.');
  if (url.hostname === 'b23.tv' && /^\/[\da-z]+\/?$/i.test(url.pathname)) return { short: `https://b23.tv${url.pathname}` };
  if (!['www.bilibili.com', 'm.bilibili.com', 'bilibili.com'].includes(url.hostname)) throw new Error('Use a Bilibili video URL.');
  const match = /^\/video\/(BV[0-9A-Za-z]{10}|av\d+)\/?$/i.exec(url.pathname);
  if (!match) throw new Error('Only Bilibili video links are supported.');
  const part = url.searchParams.has('p') ? Number(url.searchParams.get('p')) : undefined;
  if (part !== undefined && (!Number.isSafeInteger(part) || part < 1)) throw new Error('Invalid video part.');
  return { ...(match[1]!.startsWith('BV') ? { bvid: match[1]! } : { aid: match[1]!.slice(2) }), part };
}

export function extractBilibiliMiniAppCard(response: unknown): string {
  const value = response && typeof response === 'object' && 'data' in response ? (response as { data: unknown }).data : response;
  let parsed: unknown;
  let card: string;
  if (typeof value === 'string') {
    card = value;
    try { parsed = JSON.parse(value); } catch { throw new Error('SnowLuma returned invalid JSON for the Bilibili mini-app card.'); }
  } else if (value && typeof value === 'object' && !Array.isArray(value)) {
    parsed = value;
    card = JSON.stringify(value);
  } else {
    throw new Error('SnowLuma returned no Bilibili mini-app card.');
  }
  const object = parsed as { config?: { token?: unknown }; meta?: { detail_1?: { qqdocurl?: unknown } } };
  if (typeof object.config?.token !== 'string' || !object.config.token) throw new Error('Bilibili mini-app card is missing its QQ signature token.');
  if (typeof object.meta?.detail_1?.qqdocurl !== 'string' || !object.meta.detail_1.qqdocurl) {
    throw new Error('SnowLuma get_mini_app_ark returned a card without qqdocurl; patch SnowLuma get_mini_app_ark to send verType=3 and webURL (field 17) so the card opens in the release mini-app.');
  }
  return card;
}

export class BilibiliReader implements OnlineReader {
  private signing?: { img: string; sub: string; at: number };
  private buvid?: string;
  private history: ReadingHistory;
  constructor(
    private network: PlatformNetwork,
    storage: AppStorage,
    private cookie: () => string | undefined,
    private favoriteFolderId = 0,
    private cookieEnv = DEFAULT_COOKIE_ENV,
    private expectedAccountId?: string,
  ) {
    this.history = new ReadingHistory(storage);
  }
  private headers() {
    // Do not send unrelated browser cookies, or credentials to subtitle/short-link hosts.
    const cookies = (this.cookie() ?? '').split(';').map(part => part.trim()).filter(part => /^(SESSDATA|bili_jct|DedeUserID|buvid3|buvid4|DedeUserID__ckMd5|sid)=/.test(part));
    if (this.buvid && !cookies.some(part => part.startsWith('buvid3='))) cookies.push(`buvid3=${this.buvid}`);
    return { 'User-Agent': agent, Referer: 'https://www.bilibili.com/', Cookie: cookies.join('; ') };
  }
  private async request(path: string, signal?: AbortSignal, allowGuest = false) {
    const result = await this.network.json(api + path, { headers: this.headers() }, signal);
    if ([-352, -412, -509].includes(result.code)) this.network.coolDown();
    if (result.code !== 0 && !(allowGuest && result.code === -101 && result.data?.wbi_img)) throw new Error(`Bilibili code ${Number(result.code)}${result.code === -101 ? `: login required; configure ${this.cookieEnv}` : ''}.`);
    if (!result.data || typeof result.data !== 'object') throw new Error('Bilibili returned invalid data.');
    return result.data;
  }
  private async signed(path: string, parameters: Record<string, string | number>, signal?: AbortSignal) {
    if (!this.buvid && !/(^|;\s*)buvid3=/.test(this.cookie() ?? '')) {
      const data = await this.request('/x/frontend/finger/spi', signal);
      if (typeof data.b_3 !== 'string' || !/^[\w-]+$/.test(data.b_3)) throw new Error('Bilibili guest identifier unavailable.');
      this.buvid = data.b_3;
    }
    if (!this.signing || Date.now() - this.signing.at > 3_600_000) {
      const data = await this.request('/x/web-interface/nav', signal, true);
      const key = (url: unknown) => typeof url === 'string' ? /\/([a-f\d]{32})\./i.exec(url)?.[1] : undefined;
      const img = key(data.wbi_img?.img_url), sub = key(data.wbi_img?.sub_url);
      if (!img || !sub) throw new Error('Bilibili signing keys unavailable.');
      this.signing = { img, sub, at: Date.now() };
    }
    return this.request(`${path}?${signBilibili(parameters, this.signing.img, this.signing.sub)}`, signal);
  }
  private item(value: any): ReadingItem {
    if (!/^BV[0-9A-Za-z]{10}$/.test(value.bvid)) throw new Error('Bilibili returned an invalid video ID.');
    const category = text(value.tname ?? value.typename, 80) || undefined;
    const durationSeconds = parseDuration(value.duration);
    const aid = Number(value.aid);
    return {
      id: value.bvid, title: text(value.title, 300), url: `https://www.bilibili.com/video/${value.bvid}`,
      author: text(value.owner?.name ?? value.author, 100), description: text(value.desc ?? value.description, 1500), cover: imageUrl(value.pic),
      ...(category ? { category } : {}),
      ...(durationSeconds !== undefined ? { durationSeconds } : {}),
      ...(Number.isSafeInteger(aid) && aid > 0 ? { locator: { aid: String(aid) } } : {}),
    };
  }
  async browse(query: string | undefined, page: number, signal?: AbortSignal) {
    if (query !== undefined && !query.trim()) throw new Error('A search query must not be blank.');
    const data = query
      ? await this.signed('/x/web-interface/wbi/search/type', { search_type: 'video', keyword: query, page, page_size: 10 }, signal)
      : await this.request(`/x/web-interface/popular?ps=10&pn=${page}`, signal);
    const list = query ? data.result : data.list;
    if (!Array.isArray(list)) throw new Error('Bilibili returned an invalid video list.');
    // Video search also includes paid-course cards (type=ketang), which have no BV ID.
    const videos = list.filter((value: any) => !value.type || value.type === 'video');
    return { items: videos.slice(0, 10).map(value => this.item(value)), more: query ? page < Number(data.numPages) : !data.no_more && list.length >= 10, mode: query ? 'search' : 'popular (not personalized recommendations)' };
  }
  private cookieMap() {
    return Object.fromEntries((this.cookie() ?? '').split(';').map(part => {
      const at = part.indexOf('='); return at < 0 ? ['', ''] : [part.slice(0, at).trim(), part.slice(at + 1).trim()];
    }));
  }
  async following(offset: string | undefined, signal?: AbortSignal) {
    const cookies = this.cookieMap();
    if (!cookies.SESSDATA) throw new Error(`Bilibili following feed requires a logged-in Cookie containing SESSDATA. Configure the ${this.cookieEnv} credential first.`);
    const cursor = offset?.trim();
    if (cursor !== undefined && cursor !== '' && !/^\d{1,32}$/.test(cursor)) throw new Error('Invalid Bilibili following feed offset.');
    const path = `/x/polymer/web-dynamic/v1/feed/all?type=video${cursor ? `&offset=${encodeURIComponent(cursor)}` : ''}`;
    const data = await this.request(path, signal);
    if (!Array.isArray(data.items)) throw new Error('Bilibili returned an invalid following feed.');
    const readingItems: ReadingItem[] = [];
    const items: (Omit<ReadingItem, 'locator'> & { publishedAt?: string; publishedLabel?: string })[] = [];
    for (const entry of data.items) {
      const archive = entry?.modules?.module_dynamic?.major?.archive;
      if (!archive || typeof archive.bvid !== 'string' || !/^BV[0-9A-Za-z]{10}$/.test(archive.bvid)) continue;
      const author = entry?.modules?.module_author;
      const durationSeconds = parseDuration(archive.duration_text ?? archive.duration);
      const aid = Number(archive.aid);
      const readingItem: ReadingItem = {
        id: archive.bvid,
        title: text(archive.title, 300),
        url: `https://www.bilibili.com/video/${archive.bvid}`,
        author: text(author?.name, 100),
        description: text(archive.desc || entry?.modules?.module_dynamic?.desc?.text, 1500),
        cover: imageUrl(archive.cover),
        ...(durationSeconds !== undefined ? { durationSeconds } : {}),
        ...(Number.isSafeInteger(aid) && aid > 0 ? { locator: { aid: String(aid) } } : {}),
      };
      readingItems.push(readingItem);
      const { locator: _, ...publicItem } = readingItem;
      const pubTs = Number(author?.pub_ts);
      const pubLabel = text(author?.pub_time, 60) || undefined;
      items.push({
        ...publicItem,
        ...(Number.isFinite(pubTs) && pubTs > 0 ? { publishedAt: new Date(pubTs * 1000).toISOString() } : {}),
        ...(pubLabel ? { publishedLabel: pubLabel } : {}),
      });
      if (items.length >= 15) break;
    }
    this.history.discover(readingItems);
    const nextOffset = typeof data.offset === 'string' && /^\d{1,32}$/.test(data.offset) && data.has_more === true ? data.offset : null;
    return { items, more: nextOffset !== null, nextOffset, mode: 'following' };
  }
  private async account(signal: AbortSignal) {
    const cookies = this.cookieMap();
    if (!cookies.SESSDATA || !cookies.bili_jct) throw new Error(`Bilibili native account actions require a logged-in Cookie containing SESSDATA and bili_jct. Configure the ${this.cookieEnv} credential first.`);
    const user = await this.request('/x/web-interface/nav', signal);
    if (user.isLogin !== true || !Number.isSafeInteger(user.mid) || user.mid <= 0) throw new Error('Bilibili login is unavailable; refresh the configured Cookie.');
    if (this.expectedAccountId && String(user.mid) !== this.expectedAccountId) {
      throw new Error(`Bilibili account UID (${user.mid}) does not match configured accountId (${this.expectedAccountId}).`);
    }
    return { cookies, user };
  }
  async like(item: ReadingEntry, liked: boolean, call: AppCall) {
    const { cookies } = await this.account(call.signal);
    const video = await this.signed('/x/web-interface/wbi/view', { bvid: item.id }, call.signal);
    if (video.bvid !== item.id || !Number.isSafeInteger(video.aid) || video.aid <= 0) throw new Error('Bilibili returned a different or invalid video.');
    const currentLike = async (signal: AbortSignal) => {
      const relation = await this.request(`/x/web-interface/archive/relation?aid=${video.aid}`, signal);
      if (typeof relation.like !== 'boolean') throw new Error('Bilibili returned an invalid video like state.');
      return relation.like as boolean;
    };
    if (await currentLike(call.signal) === liked) return { confirmed: true, liked, unchanged: true };
    const action = await call.action('like', { id: item.id, liked }, async signal => {
      const body = new URLSearchParams({ aid: String(video.aid), like: liked ? '1' : '2', csrf: cookies.bili_jct! });
      const result = await this.network.write(api + '/x/web-interface/archive/like', { method: 'POST', headers: { ...this.headers(), 'Content-Type': 'application/x-www-form-urlencoded' }, body: body.toString() }, signal);
      if ([-352, -412, -509].includes(result.code)) this.network.coolDown();
      if (result.code !== 0) throw new Error(`Bilibili like request failed with code ${Number(result.code)}.`);
      if (await currentLike(signal) !== liked) throw new Error('Bilibili like state could not be confirmed after dispatch.');
      return { id: item.id, liked, platform: 'bilibili' };
    });
    // A reused success receipt may predate an unlike or a change in another client.
    return { confirmed: action.outcome.status === 'success' && !action.reused, liked, action };
  }
  async favorite(item: ReadingEntry, saved: boolean, call: AppCall) {
    const { cookies, user } = await this.account(call.signal);
    const video = await this.signed('/x/web-interface/wbi/view', { bvid: item.id }, call.signal);
    if (video.bvid !== item.id || !Number.isSafeInteger(video.aid) || video.aid <= 0) throw new Error('Bilibili returned a different or invalid video.');
    const path = `/x/v3/fav/folder/created/list-all?up_mid=${user.mid}&type=2&rid=${video.aid}`;
    const folderFor = (data: any) => {
      if (!Array.isArray(data.list)) throw new Error('Bilibili favorite folders unavailable.');
      const matches = data.list.filter((folder: any) => this.favoriteFolderId ? folder.id === this.favoriteFolderId : folder.title === '默认收藏夹');
      const folder = matches.length === 1 ? matches[0] : undefined;
      if (!folder || !Number.isSafeInteger(folder.id) || folder.id <= 0 || folder.mid !== user.mid || ![0, 1].includes(folder.fav_state)) throw new Error('Configure favoriteFolderId to one of this account’s favorite folders; no unambiguous default folder was found.');
      return folder;
    };
    const folder = folderFor(await this.request(path, call.signal));
    if (Boolean(folder.fav_state) === saved) return { confirmed: true, saved, collectionId: folder.id, unchanged: true };
    const action = await call.action('favorite', { id: item.id, saved, collectionId: folder.id }, async signal => {
      const body = new URLSearchParams({ rid: String(video.aid), type: '2', add_media_ids: saved ? String(folder.id) : '', del_media_ids: saved ? '' : String(folder.id), csrf: cookies.bili_jct!, platform: 'web' });
      const result = await this.network.write(api + '/x/v3/fav/resource/deal', { method: 'POST', headers: { ...this.headers(), 'Content-Type': 'application/x-www-form-urlencoded' }, body: body.toString() }, signal);
      if ([-352, -412, -509].includes(result.code)) this.network.coolDown();
      if (result.code !== 0) throw new Error(`Bilibili favorite request failed with code ${Number(result.code)}.`);
      const confirmed = folderFor(await this.request(path, signal));
      if (confirmed.id !== folder.id || Boolean(confirmed.fav_state) !== saved) throw new Error('Bilibili favorite state could not be confirmed after dispatch.');
      return { id: item.id, saved, collectionId: folder.id, platform: 'bilibili' };
    });
    // As with likes, a reused success receipt may predate a later removal.
    return { confirmed: action.outcome.status === 'success' && !action.reused, saved, collectionId: folder.id, action };
  }
  private async resolveReference(input: string, signal?: AbortSignal) {
    let reference = bilibiliReference(input);
    if (reference.short) {
      const response = await this.network.request(reference.short, { headers: { 'User-Agent': agent } }, signal, true);
      const location = response.headers.get('location');
      if (!location) throw new Error('Bilibili short link did not resolve to a video.');
      reference = bilibiliReference(new URL(location, reference.short).href);
      if (reference.short) throw new Error('Bilibili short link did not resolve to a video.');
    }
    return reference;
  }
  async share(args: { input: string } & QqShareArgs, call: AppCall) {
    const { instance, operation, target, chat } = qqShareTarget(call.apps, args, cardSigning);
    const reference = await this.resolveReference(args.input, call.signal);
    let prefetched: ReadingItem | undefined;
    let bvid = reference.bvid;
    if (!bvid) {
      const data = await this.signed('/x/web-interface/wbi/view', { aid: reference.aid! }, call.signal);
      prefetched = this.item(data);
      bvid = prefetched.id;
      this.history.discover([prefetched]);
    }
    const actionArgs = { instance, ...target, id: bvid, ...(reference.part ? { part: reference.part } : {}) };
    const { outcome, reused } = await call.apps.perform('share', actionArgs, async (dispatch, signal) => {
      let video: ReadingItem | undefined = prefetched ?? this.history.get(bvid);
      let aid = Number(video?.locator?.aid);
      if (!video || !Number.isSafeInteger(aid) || aid <= 0 || !video.title || !video.cover) {
        const data = await this.signed('/x/web-interface/wbi/view', { bvid }, signal);
        const fetched = this.item(data);
        if (fetched.id !== bvid) throw new Error('Bilibili returned a different video.');
        aid = Number(fetched.locator?.aid);
        if (!Number.isSafeInteger(aid) || aid <= 0) throw new Error('Bilibili returned an invalid video aid.');
        if (!fetched.cover) throw new Error('Bilibili video has no cover image URL for card sharing.');
        video = fetched;
        this.history.discover([fetched]);
      }
      const webUrl = `https://www.bilibili.com/video/${bvid}${reference.part ? `?p=${reference.part}` : ''}`;
      const jumpUrl = `pages/video/video?avid=${aid}&bvid=${bvid}`;
      const desc = text(video.description || video.author || video.title, 200);
      const ark = await call.apps.query(instance, 'get_mini_app_ark', {
        type: 'bili', title: video.title, desc, pic_url: video.cover, jump_url: jumpUrl, web_url: webUrl,
      });
      const card = extractBilibiliMiniAppCard(ark);
      const receipt = await dispatch(instance, operation, { ...target, message: [{ type: 'json', data: { data: card } }] }) as Record<string, unknown> | null;
      const messageId = typeof receipt?.message_id === 'number' ? receipt.message_id : undefined;
      return { ...(messageId === undefined ? {} : { message_id: messageId }), receipt, id: bvid, title: video.title, url: webUrl, instance, card };
    }, { target: chat });
    if (outcome.status !== 'success') throw new Error(JSON.stringify({ actionId: outcome.id, outcome: outcome.status, reused, error: outcome.result, instruction: 'Use inspect_actions to check the action record.' }));
    const saved = (outcome.result ?? {}) as { message_id?: number; receipt?: unknown; id?: string; title?: string; url?: string };
    const summary = {
      id: saved.id ?? bvid, title: saved.title ?? '', url: saved.url ?? `https://www.bilibili.com/video/${bvid}`,
      instance, ...target, actionId: outcome.id, reused,
      ...(saved.message_id === undefined ? {} : { message_id: saved.message_id }),
      receipt: saved.receipt ?? null,
    };
    const recorded = call.record('share', summary);
    return { sourceId: recorded.sourceId, outcome: 'success', ...summary };
  }
  /**
   * Where a part of a video can be played now. The address lapses, so it is asked for when watching. The HTML5 player's
   * file is one MP4 holding picture and sound at 360p, about 3 MB a minute, which its CDN serves without a Referer.
   */
  async locate(bvid: string, part: number, cid: number | undefined, signal?: AbortSignal): Promise<MediaLocation> {
    if (cid === undefined) {
      const data = await this.signed('/x/web-interface/wbi/view', { bvid }, signal);
      const page = (Array.isArray(data.pages) ? data.pages : []).find((page: any) => page.page === part);
      if (!page || !Number.isSafeInteger(page.cid)) throw new Error('The requested video part is unavailable.');
      cid = page.cid as number;
    }
    const data = await this.signed('/x/player/wbi/playurl', { bvid, cid, qn: 16, fnval: 1, platform: 'html5', high_quality: 1 }, signal);
    const files = Array.isArray(data.durl) ? data.durl : [];
    if (files.length !== 1 || typeof files[0].url !== 'string' || !/^mp4/.test(String(data.format))) throw new Error('Bilibili offered no single MP4 file for this video.');
    const url = new URL(files[0].url);
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || !videoHost.test(url.hostname)) throw new Error('Unexpected video host.');
    const seconds = Number(files[0].length) / 1000, bytes = Number(files[0].size);
    // No Cookie: credentials go to Bilibili's fixed API alone.
    return { url: url.href, mimeType: 'video/mp4', headers: { 'User-Agent': agent, Referer: 'https://www.bilibili.com/' },
      ...(seconds > 0 ? { seconds } : {}), ...(bytes > 0 ? { bytes } : {}) };
  }
  video(reading: Record<string, unknown>) {
    const bvid = reading.id, part = Number(reading.part ?? 1), cid = Number(reading.cid), seconds = Number(reading.durationSeconds);
    if (typeof bvid !== 'string' || !/^BV[0-9A-Za-z]{10}$/.test(bvid) || !Number.isSafeInteger(part) || part < 1) return;
    // A reading recorded before the part's cid was kept finds it from the video's parts.
    return { ...(seconds > 0 ? { seconds } : {}), locate: (signal: AbortSignal) => this.locate(bvid, part, Number.isSafeInteger(cid) && cid > 0 ? cid : undefined, signal) };
  }
  async read(input: string, previous: ReadingEntry | undefined, restart: boolean, signal?: AbortSignal) {
    const reference = await this.resolveReference(input, signal);
    const data = await this.signed('/x/web-interface/wbi/view', reference.bvid ? { bvid: reference.bvid } : { aid: reference.aid! }, signal);
    const item = this.item(data);
    previous ??= this.history.get(item.id);
    const pages = Array.isArray(data.pages) ? data.pages : [];
    const part = reference.part ?? (restart ? undefined : previous?.cursor?.part) ?? 1;
    const page = pages.find((page: any) => page.page === part);
    if (!page || !Number.isSafeInteger(page.cid) || !Number.isSafeInteger(data.aid)) throw new Error('The requested video part is unavailable.');
    const warnings: string[] = [];
    const optional = async <T>(label: string, work: () => Promise<T>): Promise<T | undefined> => {
      try { return await work(); } catch (error) { signal?.throwIfAborted(); warnings.push(`${label}: ${error instanceof Error ? error.message : 'unavailable'}`); return undefined; }
    };
    const subtitles = await optional('subtitles', async () => {
      const player = await this.signed('/x/player/wbi/v2', { bvid: item.id, cid: page.cid }, signal);
      if (player.need_login_subtitle === true) throw new Error('Subtitle access requires login.');
      const list = player.subtitle?.subtitles;
      if (!Array.isArray(list) || !list.length) return { status: 'not_available', lines: [], total: 0, language: null };
      const selected = list.find((entry: any) => /^zh/.test(entry.lan)) ?? list[0];
      const url = new URL(imageUrl(selected.subtitle_url) ?? '');
      if (url.protocol !== 'https:' || !/(^|\.)hdslb\.com$/.test(url.hostname) || url.username || url.password || url.port) throw new Error('Unexpected subtitle host.');
      const body = await this.network.json(url.href, { headers: { 'User-Agent': agent } }, signal);
      if (!Array.isArray(body.body)) throw new Error('Invalid subtitle data.');
      const offset = !restart && previous?.cursor?.part === part ? previous.cursor.subtitleOffset ?? 0 : 0;
      let length = 0;
      const lines: { from: number; to: number; text: string }[] = [];
      for (const entry of body.body.slice(offset, offset + 80)) {
        if (!Number.isFinite(entry.from) || !Number.isFinite(entry.to) || typeof entry.content !== 'string') throw new Error('Invalid subtitle line.');
        // Reject an anomalous overlong line instead of advancing past words never returned.
        if (entry.content.length > 10_000) throw new Error('A subtitle line exceeds the reading limit.');
        const content = entry.content; if (length + content.length > 10_000) break;
        lines.push({ from: entry.from, to: entry.to, text: content }); length += content.length;
      }
      return { status: 'available', language: text(selected.lan_doc ?? selected.lan, 80), offset, lines, total: body.body.length };
    });
    const comments = await optional('comments', async () => {
      const result = await this.signed('/x/v2/reply/wbi/main', { type: 1, oid: data.aid, mode: 3, plat: 1, web_location: 1315875 }, signal);
      if (result.replies !== null && !Array.isArray(result.replies)) throw new Error('Invalid comments data.');
      return (result.replies ?? []).slice(0, 8).map((entry: any) => ({ id: String(entry.rpid_str ?? entry.rpid), author: text(entry.member?.uname, 100), text: text(entry.content?.message, 1000) }));
    });
    const offset = subtitles?.status === 'available' ? (subtitles.offset ?? 0) + subtitles.lines.length : (!restart && previous?.cursor?.part === part ? previous.cursor.subtitleOffset ?? 0 : 0);
    const complete = subtitles?.status === 'available' && subtitles.total > 0 && offset >= subtitles.total;
    const nextPart = complete && part < pages.length ? part + 1 : part;
    return {
      item, cursor: { part: nextPart, subtitleOffset: nextPart === part ? offset : 0 },
      content: {
        perception: 'Video description, available subtitle text and a sample of comments. The video itself has not been watched: view_event_media with this sourceId (index 0) plays this part for you to see and hear, in parts when it is long. A cover URL is not a viewed image; use view_event_image with this result sourceId and URL to inspect it.',
        part, partTitle: text(page.part, 300), totalParts: pages.length, durationSeconds: page.duration, cid: page.cid,
        parts: pages.slice(0, 100).map((entry: any) => ({ part: entry.page, title: text(entry.part, 200), url: `${item.url}?p=${entry.page}` })),
        subtitles: subtitles ?? { status: 'unavailable' }, comments: comments ?? null, commentsAreSample: true, warnings,
        partReadingComplete: complete, reachedLastPart: part === pages.length,
      },
    };
  }
}

export function setup(ctx: AppContext) {
  const options = ctx.settings as NetworkSettings & { cookieEnv?: string; favoriteFolderId: number };
  const cookieEnv = resolveCredentialEnv(ctx, options.cookieEnv, DEFAULT_COOKIE_ENV, true);
  const toolRef = (op: string) => `${ctx.instanceId}__${op}`;
  const reader = new BilibiliReader(
    new PlatformNetwork(ctx.appId, ctx.storage, options),
    ctx.storage,
    () => ctx.credential(cookieEnv),
    options.favoriteFolderId,
    cookieEnv,
    ctx.account?.accountId,
  );
  registerOnlineReading(ctx, reader, {
    browse: `Find Bilibili videos by your own query, or omit query to browse generic popular videos (not a personalized feed). Use ${toolRef('following')} to check new videos from creators you follow. Items may include category and durationSeconds.`,
    read: 'Read a Bilibili BV/av ID, video URL or b23.tv link: description, one chunk of subtitles and a sample of comments. Reading does not play the video; to watch and hear it yourself, call view_event_media with the returned sourceId, which plays a long video in parts. Cover images can be inspected with view_event_image using the returned sourceId and cover URL.',
    activity: `Browse Bilibili for something that interests you, or continue something kept in ${toolRef('history')}; stop, keep it to yourself, or share a genuine find`,
    browseGuidance: `Searching by your own topics or checking ${toolRef('following')} usually fits your interests better than the generic popular chart, which is not personalized.`,
  });
  ctx.tool({
    name: 'following',
    readOnly: true,
    experienceKind: 'discovery',
    description: `Check recent videos posted by Bilibili creators you follow (requires a logged-in ${cookieEnv}). Pass nextOffset from a previous call to load older updates. Results are previews, not read experiences; open a video with ${toolRef('read')}.`,
    parameters: {
      type: 'object',
      properties: {
        offset: { type: 'string', pattern: '^\\d{1,32}$', description: `Optional pagination cursor returned as nextOffset by a previous ${toolRef('following')} call` },
      },
      additionalProperties: false,
    },
    async execute({ offset }: { offset?: string }, call) {
      const result = await reader.following(offset, call.signal);
      call.signal.throwIfAborted();
      return call.record('discovery', result);
    },
  });
  ctx.activity({
    activity: 'Check new videos from Bilibili creators you follow',
    tools: ['following'],
    instructions: `Check ${toolRef('following')} occasionally when curious about updates from creators you follow; items are previews until opened with ${toolRef('read')}. Updates are seen only when you check, not pushed.`,
  });
  ctx.tool({
    name: 'share',
    experienceKind: 'share',
    stale: true,
    available: apps => canShareInQq(apps, cardSigning),
    chatTarget: (args, apps) => qqShareChat(apps, args, cardSigning),
    description: 'Share a Bilibili video into a QQ group or private chat as a Bilibili mini-app card (signed via SnowLuma get_mini_app_ark and sent as a json card). Pass a BV/av ID, video URL, or b23.tv link, and specify exactly one of group_id or user_id; omit instance when only one QQ app instance is available. Share only videos you actually read or saw, choosing a fitting audience and timing. If you want to add a brief reaction alongside the card, send a separate chat message.',
    parameters: {
      type: 'object',
      properties: {
        input: { type: 'string', minLength: 1, maxLength: 2000, description: 'Bilibili BV/av ID, video URL, or b23.tv link' },
        ...qqShareParameters,
      },
      required: ['input'],
      additionalProperties: false,
    },
    execute: (args, call) => reader.share(args, call),
  });
  ctx.activity({
    activity: 'Share a Bilibili video in QQ as a mini-app card',
    tools: ['share'],
    instructions: `When sharing a Bilibili video in a QQ group or private chat, prefer ${toolRef('share')} so it arrives as a Bilibili mini-app card rather than only a plain link. Share only videos you actually read or saw, choosing a fitting audience and timing; if you want to add a brief reaction, send it separately with your chat message tool. Keep sharing occasional and natural rather than routine.`,
  });
}

export default defineApp({ ...manifest, apiVersion: 3, setup });
