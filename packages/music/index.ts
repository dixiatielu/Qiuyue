import { isIP } from 'node:net';
import { defineApp, type AppCall, type AppContext, type AppManifest, type MediaLocation } from '../../src/app-sdk.js';
import manifestJson from './app.json' with { type: 'json' };
import {
  PlatformNetwork,
  canShareInQq,
  qqShareChat,
  qqShareParameters,
  qqShareTarget,
  resolveCredentialEnv,
  type AppStorage,
  type NetworkSettings,
  type QqShareArgs,
} from '../online-reading/index.js';

const manifest = manifestJson as AppManifest;
const DEFAULT_API_KEY_ENV = 'MUSIC_API_TOKEN';

export interface MusicSettings extends NetworkSettings {
  country: string;
  customApiBaseUrl: string;
  apiKeyEnv?: string;
  maxResults: number;
}

export interface MusicTrack {
  id: string;
  source: 'itunes' | 'netease';
  title: string;
  artist: string;
  album?: string;
  url: string;
  cover?: string;
  genre?: string;
  releaseDate?: string;
  durationSeconds?: number;
  previewUrl?: string;
  previewMimeType?: string;
  previewSeconds?: number;
  previewIsFullTrack?: boolean;
}

export interface MusicArtist {
  id: string;
  source: 'itunes' | 'netease';
  name: string;
  url: string;
  genre?: string;
}

export interface MusicHistoryEntry extends MusicTrack {
  discoveredAt: number;
  readAt?: number;
  sourceId?: string;
  saved?: boolean;
  savedAt?: number;
  note?: string;
}

export interface LyricsResult {
  status: 'available' | 'instrumental' | 'not_available' | 'unavailable';
  provider: 'lrclib' | 'netease';
  plain: string | null;
  synced: string | null;
  truncated?: boolean;
  error?: string;
}

const agent = 'qiuyue-digital-life/1.0 (music-app)';
const itunesApi = 'https://itunes.apple.com';
const lrclibApi = 'https://lrclib.net/api';
const allowedPreviewHosts = /(^|\.)(itunes\.apple\.com|mzstatic\.com|music\.126\.net|music\.163\.com)$/;
const allowedCoverHosts = /(^|\.)(mzstatic\.com|music\.126\.net|music\.163\.com)$/;
const allowedTrackLinkHosts = /(^|\.)(apple\.com|music\.163\.com)$/;

const cleanText = (value: unknown, max = 300) => typeof value === 'string' ? value.replace(/\s+/g, ' ').trim().slice(0, max) : '';

export function inferAudioMimeType(urlString: string): string {
  let parsed: URL;
  try { parsed = new URL(urlString); } catch { return 'audio/mpeg'; }
  const pathname = parsed.pathname.toLowerCase();
  if (pathname.endsWith('.mp3')) return 'audio/mpeg';
  if (pathname.endsWith('.m4a') || pathname.endsWith('.mp4') || pathname.endsWith('.aac')) return 'audio/mp4';
  if (pathname.endsWith('.ogg') || pathname.endsWith('.opus')) return 'audio/ogg';
  if (pathname.endsWith('.wav')) return 'audio/wav';
  if (/(^|\.)(itunes\.apple\.com|mzstatic\.com)$/.test(parsed.hostname.toLowerCase())) return 'audio/mp4';
  return 'audio/mpeg';
}

export function safePublicHostUrl(value: unknown, pattern: RegExp): string | undefined {
  if (typeof value !== 'string' || !value.trim()) return undefined;
  let parsed: URL;
  try { parsed = new URL(value.trim()); } catch { return undefined; }
  const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!['https:', 'http:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.port || isIP(host)) return undefined;
  if (!pattern.test(host)) return undefined;
  return parsed.href;
}

export function validateCustomMusicBaseUrl(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  let parsed: URL;
  try { parsed = new URL(trimmed); } catch { throw new Error('music.customApiBaseUrl must be a valid HTTP/HTTPS URL.'); }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error('music.customApiBaseUrl must be an HTTP/HTTPS service URL without credentials, query, or fragment.');
  }
  return parsed.href.replace(/\/+$/, '');
}

export function stripLrcTimestamps(lrc: string): string {
  return lrc
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map(line => line.replace(/^\s*(?:\[\d{1,3}:\d{2}(?:[.:]\d{1,3})?\]\s*)+/, '').trim())
    .filter(Boolean)
    .join('\n');
}

export function parseMusicId(input: string): { source: 'itunes' | 'netease'; rawId: string } | undefined {
  const trimmed = input.trim();
  const itunes = /^itunes:(\d{1,20})$/i.exec(trimmed);
  if (itunes) return { source: 'itunes', rawId: itunes[1]! };
  const netease = /^netease:(\d{1,20})$/i.exec(trimmed);
  if (netease) return { source: 'netease', rawId: netease[1]! };
  try {
    const url = new URL(trimmed);
    const host = url.hostname.toLowerCase();
    if (host === 'music.apple.com') {
      const i = url.searchParams.get('i');
      if (i && /^\d{1,20}$/.test(i)) return { source: 'itunes', rawId: i };
      const tail = /\/(\d{5,20})\/?$/.exec(url.pathname);
      if (tail) return { source: 'itunes', rawId: tail[1]! };
    }
    if (host === 'music.163.com' || host === 'y.music.163.com') {
      const fromQuery = url.searchParams.get('id');
      if (fromQuery && /^\d{1,20}$/.test(fromQuery)) return { source: 'netease', rawId: fromQuery };
      const fromHash = /[?&]id=(\d{1,20})/.exec(url.hash);
      if (fromHash) return { source: 'netease', rawId: fromHash[1]! };
    }
  } catch { /* not a URL */ }
  return undefined;
}

/** Local navigation and favorites cache for discovered/read tracks. Never claims remote account sync. */
export class MusicHistory {
  constructor(private storage: AppStorage) {}
  private entries(): MusicHistoryEntry[] { return this.storage.get<MusicHistoryEntry[]>('history', [])!; }
  get(id: string): MusicHistoryEntry | undefined { return this.entries().find(item => item.id === id || item.url === id); }
  private write(entries: MusicHistoryEntry[]) {
    const kept = entries.filter(item => item.saved).sort((a, b) => (b.savedAt ?? b.readAt ?? b.discoveredAt) - (a.savedAt ?? a.readAt ?? a.discoveredAt)).slice(0, 100);
    const recent = entries.filter(item => !item.saved).sort((a, b) => (b.readAt ?? b.discoveredAt) - (a.readAt ?? a.discoveredAt)).slice(0, 200);
    this.storage.set('history', [...kept, ...recent]);
  }
  discover(tracks: MusicTrack[]) {
    const map = new Map(this.entries().map(item => [item.id, item]));
    for (const track of tracks) {
      map.set(track.id, { discoveredAt: Date.now(), ...map.get(track.id), ...track });
    }
    this.write([...map.values()]);
  }
  markRead(track: MusicTrack, sourceId: string) {
    this.discover([track]);
    this.write(this.entries().map(item => item.id === track.id ? { ...item, readAt: Date.now(), sourceId } : item));
  }
  keep(id: string, saved: boolean, note?: string) {
    const entries = this.entries();
    const item = entries.find(entry => entry.id === id);
    if (!item) throw new Error('Search or read this track before saving it to local favorites.');
    item.saved = saved;
    item.savedAt = Date.now();
    if (note !== undefined) item.note = note.trim() ? note.trim().slice(0, 1000) : undefined;
    this.write(entries);
    return { id: item.id, title: item.title, artist: item.artist, saved, ...(item.note ? { note: item.note } : {}) };
  }
  list(favoritesOnly: boolean, offset: number) {
    const filtered = this.entries()
      .filter(item => !favoritesOnly || item.saved)
      .sort((a, b) => (b.readAt ?? b.savedAt ?? b.discoveredAt) - (a.readAt ?? a.savedAt ?? a.discoveredAt));
    return {
      items: filtered.slice(offset, offset + 20),
      nextOffset: offset + 20 < filtered.length ? offset + 20 : null,
      scope: 'Local music discovery and favorites cache only; does not sync with any external music account.',
    };
  }
}

export class MusicClient {
  private customBase?: string;
  readonly history: MusicHistory;
  constructor(
    private network: PlatformNetwork,
    storage: AppStorage,
    private settings: MusicSettings,
    private credential: () => string | undefined,
    private toolPrefix = 'music',
  ) {
    this.customBase = validateCustomMusicBaseUrl(settings.customApiBaseUrl);
    this.history = new MusicHistory(storage);
  }

  private customHeaders(): Record<string, string> {
    const token = this.credential()?.trim();
    return { Accept: 'application/json', 'User-Agent': agent, ...(token ? { Authorization: `Bearer ${token}` } : {}) };
  }

  private mapItunesTrack(raw: any): MusicTrack | undefined {
    const idNum = Number(raw?.trackId);
    if (!Number.isSafeInteger(idNum) || idNum <= 0) return undefined;
    const title = cleanText(raw.trackName, 300);
    const artist = cleanText(raw.artistName, 200);
    if (!title || !artist) return undefined;
    const url = safePublicHostUrl(raw.trackViewUrl, allowedTrackLinkHosts) ?? `https://music.apple.com/${this.settings.country.toLowerCase()}/song/${idNum}`;
    const cover = safePublicHostUrl(raw.artworkUrl100 ?? raw.artworkUrl60, allowedCoverHosts);
    const previewUrl = safePublicHostUrl(raw.previewUrl, allowedPreviewHosts);
    const durationMs = Number(raw.trackTimeMillis);
    const album = cleanText(raw.collectionName, 250) || undefined;
    const genre = cleanText(raw.primaryGenreName, 80) || undefined;
    const releaseDate = cleanText(raw.releaseDate, 40) || undefined;
    return {
      id: `itunes:${idNum}`,
      source: 'itunes',
      title,
      artist,
      ...(album ? { album } : {}),
      url,
      ...(cover ? { cover } : {}),
      ...(genre ? { genre } : {}),
      ...(releaseDate ? { releaseDate } : {}),
      ...(Number.isFinite(durationMs) && durationMs > 0 ? { durationSeconds: Math.round(durationMs / 1000) } : {}),
      ...(previewUrl ? { previewUrl, previewMimeType: inferAudioMimeType(previewUrl), previewSeconds: 30, previewIsFullTrack: false } : {}),
    };
  }

  private mapItunesArtist(raw: any): MusicArtist | undefined {
    const idNum = Number(raw?.artistId);
    if (!Number.isSafeInteger(idNum) || idNum <= 0) return undefined;
    const name = cleanText(raw.artistName, 200);
    if (!name) return undefined;
    const url = safePublicHostUrl(raw.artistLinkUrl, allowedTrackLinkHosts) ?? `https://music.apple.com/${this.settings.country.toLowerCase()}/artist/${idNum}`;
    const genre = cleanText(raw.primaryGenreName, 80) || undefined;
    return { id: `itunes:artist:${idNum}`, source: 'itunes', name, url, ...(genre ? { genre } : {}) };
  }

  private parseNeteaseAudio(entry: any, trackDurationSeconds?: number): Pick<MusicTrack, 'previewUrl' | 'previewMimeType' | 'previewSeconds' | 'previewIsFullTrack'> {
    const safeUrl = safePublicHostUrl(entry?.url, allowedPreviewHosts);
    if (!safeUrl) return {};
    const trial = entry?.freeTrialInfo;
    const isTrial = Boolean(trial && typeof trial === 'object');
    const timeMs = Number(entry?.time);
    let previewSeconds: number | undefined;
    if (Number.isFinite(timeMs) && timeMs > 0) {
      previewSeconds = Math.round(timeMs / 1000);
    } else if (isTrial) {
      const start = Number(trial.start);
      const end = Number(trial.end);
      if (Number.isFinite(start) && Number.isFinite(end) && end > start) previewSeconds = Math.round(end - start);
    }
    const previewIsFullTrack = isTrial
      ? false
      : trial === null || (previewSeconds !== undefined && trackDurationSeconds !== undefined && previewSeconds >= trackDurationSeconds - 5);
    return {
      previewUrl: safeUrl,
      previewMimeType: inferAudioMimeType(safeUrl),
      ...(previewSeconds !== undefined ? { previewSeconds } : {}),
      previewIsFullTrack,
    };
  }

  private mapNeteaseTrack(raw: any, audioEntry?: any): MusicTrack | undefined {
    const idNum = Number(raw?.id);
    if (!Number.isSafeInteger(idNum) || idNum <= 0) return undefined;
    const title = cleanText(raw.name, 300);
    const artists = Array.isArray(raw.ar) ? raw.ar : Array.isArray(raw.artists) ? raw.artists : [];
    const artist = artists.map((entry: any) => cleanText(entry?.name, 100)).filter(Boolean).join(' / ') || 'Unknown';
    if (!title) return undefined;
    const albumObj = raw.al ?? raw.album;
    const album = cleanText(albumObj?.name, 250) || undefined;
    const cover = safePublicHostUrl(albumObj?.picUrl, allowedCoverHosts);
    const durationMs = Number(raw.dt ?? raw.duration);
    const durationSeconds = Number.isFinite(durationMs) && durationMs > 0 ? Math.round(durationMs / 1000) : undefined;
    const audioInfo = audioEntry ? this.parseNeteaseAudio(audioEntry, durationSeconds) : {};
    return {
      id: `netease:${idNum}`,
      source: 'netease',
      title,
      artist,
      ...(album ? { album } : {}),
      url: `https://music.163.com/#/song?id=${idNum}`,
      ...(cover ? { cover } : {}),
      ...(durationSeconds !== undefined ? { durationSeconds } : {}),
      ...audioInfo,
    };
  }

  async search(options: { query: string; entity?: 'song' | 'artist'; limit?: number; source?: 'itunes' | 'netease' }, signal?: AbortSignal) {
    const query = typeof options.query === 'string' ? options.query.trim() : '';
    if (!query || [...query].length > 200) throw new Error('Search query must contain 1 to 200 Unicode characters.');
    const limit = Math.max(1, Math.min(options.limit ?? this.settings.maxResults, this.settings.maxResults, 20));
    const entity = options.entity ?? 'song';
    const source = options.source ?? 'itunes';

    if (source === 'netease') {
      if (!this.customBase) throw new Error('NetEase search requires music.customApiBaseUrl to be configured.');
      const type = entity === 'artist' ? '100' : '1';
      const data = await this.network.json(
        `${this.customBase}/cloudsearch?keywords=${encodeURIComponent(query)}&type=${type}&limit=${limit}`,
        { headers: this.customHeaders() },
        signal,
      );
      if (entity === 'artist') {
        const list = Array.isArray(data?.result?.artists) ? data.result.artists : [];
        const artists: MusicArtist[] = list.slice(0, limit).map((raw: any): MusicArtist | undefined => {
          const idNum = Number(raw?.id);
          const name = cleanText(raw?.name, 200);
          if (!Number.isSafeInteger(idNum) || idNum <= 0 || !name) return undefined;
          return { id: `netease:artist:${idNum}`, source: 'netease', name, url: `https://music.163.com/#/artist?id=${idNum}` };
        }).filter((item: MusicArtist | undefined): item is MusicArtist => Boolean(item));
        return { source, entity, query, count: artists.length, artists, note: 'Search results are metadata previews, not listened tracks.' };
      }
      const songs = Array.isArray(data?.result?.songs) ? data.result.songs as unknown[] : [];
      const tracks: MusicTrack[] = songs.map(raw => this.mapNeteaseTrack(raw)).filter((item): item is MusicTrack => Boolean(item)).slice(0, limit);
      this.history.discover(tracks);
      return { source, entity, query, count: tracks.length, tracks, note: `Search results are metadata previews, not listened tracks. Open a track with ${this.toolPrefix}__read for lyrics and audio preview.` };
    }

    const params = new URLSearchParams({
      term: query,
      country: this.settings.country,
      media: 'music',
      entity: entity === 'artist' ? 'musicArtist' : 'song',
      limit: String(limit),
    });
    const data = await this.network.json(`${itunesApi}/search?${params.toString()}`, { headers: { Accept: 'application/json', 'User-Agent': agent } }, signal);
    if (!data || !Array.isArray(data.results)) throw new Error('iTunes Search API returned an invalid response.');
    const rawResults = data.results as unknown[];
    if (entity === 'artist') {
      const artists: MusicArtist[] = rawResults.map(raw => this.mapItunesArtist(raw)).filter((item): item is MusicArtist => Boolean(item)).slice(0, limit);
      return { source, entity, query, count: artists.length, artists, note: 'Artist search results; search with entity:"song" to find specific tracks.' };
    }
    const tracks: MusicTrack[] = rawResults.map(raw => this.mapItunesTrack(raw)).filter((item): item is MusicTrack => Boolean(item)).slice(0, limit);
    this.history.discover(tracks);
    return { source, entity, query, count: tracks.length, tracks, note: `Search results are metadata previews, not listened tracks. Open a track with ${this.toolPrefix}__read for lyrics and 30-second audio preview.` };
  }

  private async lookupTrack(input: { id?: string; title?: string; artist?: string }, signal?: AbortSignal): Promise<MusicTrack> {
    if (input.id) {
      const parsed = parseMusicId(input.id);
      if (!parsed) throw new Error(`Use a track ID from ${this.toolPrefix}__search (such as itunes:123456 or netease:123456), or pass title and artist.`);
      const canonicalId = `${parsed.source}:${parsed.rawId}`;
      const cached = this.history.get(canonicalId);
      if (cached) return cached;
      if (parsed.source === 'itunes') {
        const data = await this.network.json(`${itunesApi}/lookup?id=${encodeURIComponent(parsed.rawId)}&country=${encodeURIComponent(this.settings.country)}`, { headers: { Accept: 'application/json', 'User-Agent': agent } }, signal);
        const match = Array.isArray(data?.results) ? data.results.find((entry: any) => entry?.wrapperType === 'track' || entry?.trackId) : undefined;
        const track = match ? this.mapItunesTrack(match) : undefined;
        if (!track) throw new Error('Track not found on iTunes.');
        return track;
      }
      if (!this.customBase) throw new Error('Reading a netease track requires music.customApiBaseUrl to be configured.');
      const data = await this.network.json(`${this.customBase}/song/detail?ids=${encodeURIComponent(parsed.rawId)}`, { headers: this.customHeaders() }, signal);
      const raw = Array.isArray(data?.songs) ? data.songs[0] : undefined;
      let audioEntry: any;
      try {
        const audio = await this.network.json(`${this.customBase}/song/url?id=${encodeURIComponent(parsed.rawId)}`, { headers: this.customHeaders() }, signal);
        audioEntry = audio?.data?.[0];
      } catch { signal?.throwIfAborted(); /* audio preview optional */ }
      const track = raw ? this.mapNeteaseTrack(raw, audioEntry) : undefined;
      if (!track) throw new Error('Track not found on the configured NetEase music service.');
      return track;
    }

    const title = cleanText(input.title, 200);
    const artist = cleanText(input.artist, 150);
    if (!title) throw new Error('Specify either a track id or a song title.');
    const found = await this.search({ query: artist ? `${title} ${artist}` : title, entity: 'song', limit: 5, source: 'itunes' }, signal);
    const tracks = found.tracks ?? [];
    if (tracks.length) {
      const lowerTitle = title.toLowerCase();
      const lowerArtist = artist.toLowerCase();
      const exact = tracks.find(track => track.title.toLowerCase() === lowerTitle && (!lowerArtist || track.artist.toLowerCase().includes(lowerArtist)))
        ?? tracks.find(track => track.title.toLowerCase().includes(lowerTitle) && (!lowerArtist || track.artist.toLowerCase().includes(lowerArtist)))
        ?? tracks[0]!;
      return exact;
    }
    // Fall back to a metadata-only placeholder so LRCLIB can still try to return lyrics by title/artist.
    return {
      id: `itunes:query:${encodeURIComponent(`${title}|${artist}`).slice(0, 80)}`,
      source: 'itunes',
      title,
      artist: artist || 'Unknown',
      url: `https://music.apple.com/${this.settings.country.toLowerCase()}/search?term=${encodeURIComponent(artist ? `${title} ${artist}` : title)}`,
    };
  }

  private formatLyrics(provider: 'lrclib' | 'netease', rawPlain: unknown, rawSynced: unknown, instrumental = false): LyricsResult {
    if (instrumental) return { status: 'instrumental', provider, plain: null, synced: null };
    const syncedRaw = typeof rawSynced === 'string' && rawSynced.trim() ? rawSynced.trim() : null;
    const plainSource = typeof rawPlain === 'string' && rawPlain.trim() ? rawPlain.trim() : syncedRaw ? stripLrcTimestamps(syncedRaw) : null;
    if (!plainSource && !syncedRaw) return { status: 'not_available', provider, plain: null, synced: null };
    const MAX_LYRICS = 12_000;
    const plain = plainSource ? plainSource.slice(0, MAX_LYRICS) : null;
    const synced = syncedRaw ? syncedRaw.slice(0, MAX_LYRICS) : null;
    const truncated = Boolean((plainSource && plainSource.length > MAX_LYRICS) || (syncedRaw && syncedRaw.length > MAX_LYRICS));
    return { status: 'available', provider, plain, synced, truncated };
  }

  private async fetchLrclibLyrics(track: MusicTrack, signal?: AbortSignal): Promise<LyricsResult> {
    const exactParams = new URLSearchParams({ track_name: track.title, artist_name: track.artist });
    if (track.album) exactParams.set('album_name', track.album);
    if (track.durationSeconds) exactParams.set('duration', String(track.durationSeconds));

    try {
      const exact = await this.network.json(`${lrclibApi}/get?${exactParams.toString()}`, { headers: { Accept: 'application/json', 'User-Agent': agent } }, signal);
      if (exact && typeof exact === 'object') {
        const result = this.formatLyrics('lrclib', exact.plainLyrics, exact.syncedLyrics, exact.instrumental === true);
        if (result.status !== 'not_available') return result;
      }
    } catch (error) {
      signal?.throwIfAborted();
      const message = error instanceof Error ? error.message : '';
      // Only fall back on 404/not found; rethrow rate limits/cooldowns/network failures.
      if (!/HTTP 404/.test(message)) throw error;
    }

    const searchParams = new URLSearchParams({ track_name: track.title });
    if (track.artist && track.artist !== 'Unknown') searchParams.set('artist_name', track.artist);
    const list = await this.network.json(`${lrclibApi}/search?${searchParams.toString()}`, { headers: { Accept: 'application/json', 'User-Agent': agent } }, signal);
    if (!Array.isArray(list) || !list.length) return { status: 'not_available', provider: 'lrclib', plain: null, synced: null };
    const best = list.find((entry: any) => entry?.plainLyrics || entry?.syncedLyrics) ?? list[0];
    return this.formatLyrics('lrclib', best?.plainLyrics, best?.syncedLyrics, best?.instrumental === true);
  }

  private async fetchNeteaseLyrics(rawId: string, signal?: AbortSignal): Promise<LyricsResult> {
    if (!this.customBase) return { status: 'not_available', provider: 'netease', plain: null, synced: null };
    const data = await this.network.json(`${this.customBase}/lyric?id=${encodeURIComponent(rawId)}`, { headers: this.customHeaders() }, signal);
    const synced = typeof data?.lrc?.lyric === 'string' ? data.lrc.lyric : null;
    const translated = typeof data?.tlyric?.lyric === 'string' && data.tlyric.lyric.trim() ? data.tlyric.lyric.trim() : null;
    const plain = synced ? stripLrcTimestamps(synced) : null;
    const combinedPlain = plain && translated ? `${plain}\n\n---\n${stripLrcTimestamps(translated)}` : plain;
    return this.formatLyrics('netease', combinedPlain, synced, data?.nolyric === true);
  }

  async read(input: { id?: string; title?: string; artist?: string }, signal?: AbortSignal) {
    let track = await this.lookupTrack(input, signal);
    // For cached netease tracks without a preview URL yet, optionally query /song/url if customBase is configured.
    if (track.source === 'netease' && !track.previewUrl && this.customBase) {
      const parsed = parseMusicId(track.id);
      if (parsed) {
        try {
          const audio = await this.network.json(`${this.customBase}/song/url?id=${encodeURIComponent(parsed.rawId)}`, { headers: this.customHeaders() }, signal);
          const audioInfo = this.parseNeteaseAudio(audio?.data?.[0], track.durationSeconds);
          if (audioInfo.previewUrl) track = { ...track, ...audioInfo };
        } catch { signal?.throwIfAborted(); }
      }
    }

    const warnings: string[] = [];
    let lyrics: LyricsResult;
    try {
      const parsed = parseMusicId(track.id);
      if (track.source === 'netease' && parsed && this.customBase) {
        const neteaseLyrics = await this.fetchNeteaseLyrics(parsed.rawId, signal);
        lyrics = neteaseLyrics.status === 'not_available' ? await this.fetchLrclibLyrics(track, signal) : neteaseLyrics;
      } else {
        lyrics = await this.fetchLrclibLyrics(track, signal);
      }
    } catch (error) {
      signal?.throwIfAborted();
      const message = error instanceof Error ? error.message : 'unavailable';
      warnings.push(`lyrics: ${message}`);
      lyrics = { status: 'unavailable', provider: track.source === 'netease' ? 'netease' : 'lrclib', plain: null, synced: null, error: message };
    }

    const hasPreview = Boolean(track.previewUrl);
    const previewSeconds = track.source === 'itunes' ? 30 : track.previewSeconds;
    const isFullTrack = track.source === 'itunes' ? false : Boolean(track.previewIsFullTrack);
    const preview = hasPreview ? {
      available: true,
      index: 0,
      ...(previewSeconds !== undefined ? { seconds: previewSeconds } : {}),
      url: track.previewUrl!,
      mimeType: track.previewMimeType ?? inferAudioMimeType(track.previewUrl!),
      isFullTrack,
      note: isFullTrack
        ? 'Full track audio from the configured music service (subject to host media duration and size limits).'
        : previewSeconds !== undefined
          ? `${previewSeconds}-second audio preview snippet only, not the full song.`
          : 'Audio stream from the configured music service (duration is measured from audio bytes when fetched).',
    } : {
      available: false,
      isFullTrack: false,
      note: 'No audio preview URL is available for this track.',
    };

    const perception = !hasPreview
      ? 'Track metadata and available lyrics only. No audio preview is available, so you have NOT heard the song. Cover art can be viewed with view_event_image using this sourceId and cover URL.'
      : isFullTrack
        ? 'Track metadata and available lyrics. You have NOT heard this song yet. Audio 0 on this sourceId is the track audio from the configured service: call view_event_media with this sourceId and index 0 to listen if your model supports audio (subject to host media duration and size limits). Cover art can be viewed with view_event_image using this sourceId and cover URL.'
        : previewSeconds !== undefined
          ? `Track metadata and available lyrics. You have NOT heard this song yet. Audio 0 on this sourceId is a ${previewSeconds}-second preview snippet (not the full track): call view_event_media with this sourceId and index 0 to listen to the ${previewSeconds}-second preview if your model supports audio. Do not describe a preview snippet as having heard the full track. Cover art can be viewed with view_event_image using this sourceId and cover URL.`
          : 'Track metadata and available lyrics. You have NOT heard this song yet. Audio 0 on this sourceId is playable audio from the configured service (duration is verified from its bytes when fetched; do not assume it is the full track unless confirmed): call view_event_media with this sourceId and index 0 to listen if your model supports audio. Cover art can be viewed with view_event_image using this sourceId and cover URL.';

    return {
      track,
      payload: {
        ...track,
        perception,
        lyrics,
        preview,
        ...(warnings.length ? { warnings } : {}),
      },
    };
  }

  /** Expose playable audio from a recorded music reading to view_event_media (ADR-0029). */
  audioPreview(reading: Record<string, unknown>): { seconds?: number; locate(signal: AbortSignal): Promise<MediaLocation> } | undefined {
    const preview = reading.preview as { available?: unknown; url?: unknown; mimeType?: unknown; seconds?: unknown } | undefined;
    if (!preview || preview.available !== true) return undefined;
    const url = safePublicHostUrl(preview.url, allowedPreviewHosts);
    if (!url) return undefined;
    const mimeType = typeof preview.mimeType === 'string' && preview.mimeType.startsWith('audio/') ? preview.mimeType : inferAudioMimeType(url);
    const seconds = typeof preview.seconds === 'number' && Number.isFinite(preview.seconds) && preview.seconds > 0 ? preview.seconds : undefined;
    return {
      ...(seconds !== undefined ? { seconds } : {}),
      locate: async () => ({
        url,
        mimeType,
        ...(seconds !== undefined ? { seconds } : {}),
        headers: { 'User-Agent': agent },
      }),
    };
  }

  async share(args: { id: string } & QqShareArgs, call: AppCall) {
    const { instance, operation, target, chat } = qqShareTarget(call.apps, args);
    const parsed = parseMusicId(args.id);
    if (!parsed) throw new Error(`Pass a track ID from ${this.toolPrefix}__search / ${this.toolPrefix}__read (such as itunes:123456 or netease:123456) or a track URL.`);
    const canonicalId = `${parsed.source}:${parsed.rawId}`;
    const entry = this.history.get(canonicalId) ?? await this.lookupTrack({ id: canonicalId }, call.signal);
    const shareText = `${entry.title} - ${entry.artist}\n${entry.url}`;
    const { outcome, reused } = await call.apps.perform('share', { instance, ...target, id: entry.id }, async dispatch => {
      const receipt = await dispatch(instance, operation, { ...target, message: [{ type: 'text', data: { text: shareText } }] }) as Record<string, unknown> | null;
      const messageId = typeof receipt?.message_id === 'number' ? receipt.message_id : undefined;
      return { ...(messageId === undefined ? {} : { message_id: messageId }), receipt, id: entry.id, title: entry.title, artist: entry.artist, url: entry.url, instance };
    }, { target: chat });
    if (outcome.status !== 'success') {
      throw new Error(JSON.stringify({ actionId: outcome.id, outcome: outcome.status, reused, error: outcome.result, instruction: 'Use inspect_actions to check the action record.' }));
    }
    const saved = (outcome.result ?? {}) as { message_id?: number; receipt?: unknown; url?: string };
    const summary = {
      id: entry.id, title: entry.title, artist: entry.artist, url: saved.url ?? entry.url,
      instance, ...target, actionId: outcome.id, reused,
      ...(saved.message_id === undefined ? {} : { message_id: saved.message_id }),
      receipt: saved.receipt ?? null,
    };
    const recorded = call.record('share', summary);
    return { sourceId: recorded.sourceId, outcome: 'success', ...summary };
  }
}

export function setup(ctx: AppContext) {
  const settings = ctx.settings as MusicSettings;
  const credentialEnv = resolveCredentialEnv(ctx, settings.apiKeyEnv, DEFAULT_API_KEY_ENV);
  const network = new PlatformNetwork(ctx.appId, ctx.storage, settings);
  const client = new MusicClient(network, ctx.storage, settings, () => ctx.credential(credentialEnv), ctx.instanceId);
  const toolRef = (op: string) => `${ctx.instanceId}__${op}`;
  const readingKind = `app:${ctx.instanceId}:reading`;

  ctx.media(event => {
    if (event.kind !== readingKind) return [];
    const result = (event.payload as { result?: unknown } | null)?.result;
    const preview = result && typeof result === 'object' ? client.audioPreview(result as Record<string, unknown>) : undefined;
    return preview ? [{ kind: 'audio', ...preview }] : [];
  });

  ctx.tool({
    name: 'search',
    readOnly: true,
    experienceKind: 'discovery',
    description: `Search public music tracks or artists (iTunes Search API by default; optionally netease when customApiBaseUrl is configured). Results are metadata previews only; use ${toolRef('read')} to fetch lyrics and access the 30-second audio preview.`,
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', minLength: 1, maxLength: 200, description: 'Song title, artist name, or keywords' },
        entity: { type: 'string', enum: ['song', 'artist'], description: 'Search songs (default) or artists' },
        limit: { type: 'integer', minimum: 1, maximum: 20, description: 'Maximum items to return' },
        source: { type: 'string', enum: ['itunes', 'netease'], description: 'Music catalog source (default: itunes; netease requires customApiBaseUrl)' },
      },
      required: ['query'],
      additionalProperties: false,
    },
    async execute(args, call) {
      const result = await client.search(args, call.signal);
      call.signal.throwIfAborted();
      return call.record('discovery', result);
    },
  });

  ctx.tool({
    name: 'read',
    readOnly: true,
    experienceKind: 'reading',
    description: 'Read a song’s metadata and full lyrics (from LRCLIB or configured NetEase service) by track id (e.g. itunes:123456) or by title and artist. When a 30-second audio preview is available, call view_event_media with the returned sourceId (index 0) to listen to the 30-second snippet yourself. Lyrics and 30-second previews are not the full song.',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', minLength: 1, maxLength: 500, description: `Track ID from ${toolRef('search')} (itunes:... or netease:...) or track URL` },
        title: { type: 'string', minLength: 1, maxLength: 200, description: 'Song title (used when id is omitted)' },
        artist: { type: 'string', minLength: 1, maxLength: 150, description: 'Optional artist name to refine lookup by title' },
      },
      additionalProperties: false,
    },
    async execute(args, call) {
      const { track, payload } = await client.read(args, call.signal);
      call.signal.throwIfAborted();
      const recorded = call.record('reading', payload);
      client.history.markRead(track, recorded.sourceId);
      return recorded;
    },
  });

  ctx.tool({
    name: 'history',
    readOnly: true,
    review: true,
    description: 'Browse your local music discovery history or local favorites cache (favoritesOnly:true), including saved notes and original reading sourceId. Local navigation state only, not a synced music account.',
    parameters: {
      type: 'object',
      properties: {
        favoritesOnly: { type: 'boolean', description: 'When true, list only locally saved favorite tracks' },
        offset: { type: 'integer', minimum: 0, description: 'Pagination offset' },
      },
      additionalProperties: false,
    },
    execute: ({ favoritesOnly = false, offset = 0 }) => client.history.list(favoritesOnly, offset),
  });

  ctx.tool({
    name: 'keep',
    description: 'Save (saved:true) or remove (saved:false) a discovered track in your local music favorites cache, with an optional personal note. This updates local app storage only and does not modify any external music account.',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', minLength: 1, maxLength: 200, description: `Track ID from ${toolRef('search')} or ${toolRef('read')}` },
        saved: { type: 'boolean', description: 'true to save in local favorites, false to remove' },
        note: { type: 'string', maxLength: 1000, description: 'Optional personal note (stored locally)' },
      },
      required: ['id', 'saved'],
      additionalProperties: false,
    },
    execute: ({ id, saved, note }) => ({
      ...client.history.keep(id, saved, note),
      scope: 'Local music favorites cache only; no external music account was modified.',
    }),
  });

  ctx.tool({
    name: 'share',
    experienceKind: 'share',
    stale: true,
    available: apps => canShareInQq(apps),
    chatTarget: (args, apps) => qqShareChat(apps, args),
    description: 'Share a song link into a QQ group or private chat as one standalone message (title, artist, and canonical link). Specify a track id or URL and exactly one of group_id or user_id; omit instance when only one QQ app instance can send. Share only songs you actually checked, and send any personal comment as a separate chat message.',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', minLength: 1, maxLength: 500, description: 'Track ID (itunes:... or netease:...) or Apple Music / NetEase song URL' },
        ...qqShareParameters,
      },
      required: ['id'],
      additionalProperties: false,
    },
    execute: (args, call) => client.share(args, call),
  });

  ctx.activity({
    activity: 'Explore music, read lyrics, or listen to 30-second track previews',
    tools: ['search', 'read'],
    instructions: `Follow your own musical tastes and curiosity. Search results are metadata only; use ${toolRef('read')} for lyrics and to expose a 30-second audio preview on sourceId (listen with view_event_media if your model supports audio). Be honest about provenance: reading lyrics is not hearing the song, and a 30-second preview is a snippet rather than the full track. Keep memorable finds in memory with remember (citing sourceId) or track multi-day song goals with update_pursuit.`,
  });

  ctx.activity({
    activity: 'Revisit songs in your local music history and favorites cache',
    tools: ['history', 'keep'],
    instructions: 'Local music history and favorites help you remember songs you explored or want to return to. They are local navigation state only, not a synced external account or new external evidence.',
  });

  ctx.activity({
    activity: 'Share a song link in QQ',
    tools: ['share'],
    instructions: `When a song genuinely fits a conversation or reminds you of a friend, use ${toolRef('share')} to send the song link cleanly as its own message; send any thoughts about it in a separate chat message. Keep sharing occasional and natural.`,
  });
}

export default defineApp({ ...manifest, apiVersion: 3, setup });
