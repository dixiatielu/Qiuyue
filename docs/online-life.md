# Online life

[Back to README](../README.md) · [简体中文](online-life.zh.md)

Bilibili, Xiaohongshu, Music & Lyrics, Open Web Search, and Custom Voice TTS are optional external apps that the same digital life can use according to its own interests. All five follow **App SDK v3** (`apiVersion: 3`), supplying discovery, reading, local history, multimodal perception, and optional chat sharing; whether to browse during free time, what to remember, and whether to share something with others remain decisions of the single primary thinking process. There are no separate platform AI sessions or forced browsing timers.

## Enabling external apps

Source packages live under `packages/` (`bilibili`, `xiaohongshu`, `music`, `voice-tts`, `searxng`). All declare `multiInstance: true`, `reload: "hot"`, and `defaultEnabled: false`. (Discord is pre-installed as a built-in app in `src/apps/discord/`; see [Apps](apps.md).) External apps are absent from tools and life activities unless installed and enabled.

Build external apps into standalone bundles:

```sh
npm run build:apps
# Or build selected packages only:
npm run build:apps -- xiaohongshu bilibili music searxng voice-tts
```

Each bundle in `output/apps/<id>/` contains `index.mjs`, `app.json`, and `catalog.json` with no runtime dependency on `src/` or sibling packages. Copy the apps you want into `appsDirectory` (default `apps/` beside `config.json`):

```sh
mkdir -p apps
cp -R output/apps/bilibili apps/
cp -R output/apps/xiaohongshu apps/
cp -R output/apps/music apps/
cp -R output/apps/searxng apps/
cp -R output/apps/voice-tts apps/
```

Existing installations upgrading from legacy configs should run `apps migrate` first ([offline migration](apps.md#offline-migration)) and rebuild both the main project and external apps. Subsequent updates to external apps only require replacing `apps/<id>/` and running a hot reload—no daemon recompile or restart is needed.

On the management page under **Apps**, click **+ Add Instance**, choose **Bilibili**, **Xiaohongshu**, **Music & Lyrics**, **Open Web Search**, or **Voice TTS**, enter an instance ID (such as `bili_main`, `bili_alt`, `xhs_main`, `music_main`, `voice_main`, or `searxng_main`), credential name, and settings, save, and click **Reload**. You can also configure instances directly under `apps` in `config.json` (multiple accounts or endpoints can run side by side):

```json
{
  "appsDirectory": "apps",
  "appsDataDirectory": "data/apps",
  "apps": {
    "bili_main": {
      "app": "bilibili",
      "accountId": "2334455",
      "tokenEnv": "BILIBILI_COOKIE",
      "tools": { "allow": "*", "deny": [] },
      "settings": { "requestsPerDay": 120 }
    },
    "bili_alt": {
      "app": "bilibili",
      "enabled": false,
      "accountId": "9988776",
      "tokenEnv": "BILIBILI_ALT_COOKIE",
      "tools": { "allow": "*", "deny": ["like"] },
      "settings": { "requestsPerDay": 60 }
    },
    "xhs_main": {
      "app": "xiaohongshu",
      "enabled": false,
      "tokenEnv": "XIAOHONGSHU_TOKEN",
      "settings": { "baseUrl": "http://127.0.0.1:18060" }
    }
  }
}
```

```sh
npm run dev -- apps reload bili_main --config config.json
npm run dev -- apps reload xhs_main --config config.json
# Or hot-reload every hot-reloadable instance at once:
npm run dev -- apps reload all --config config.json
```

All `multiInstance: true` apps strictly namespace their tools as **`<instanceId>__<op>`** (even when only one instance is configured), so adding a second account later never renames existing tools or triggers an unexpected working-context reset. Each instance isolates its own `tokenEnv`, SQLite storage (`app:<instanceId>:*`), data directory (`data/apps/<instanceId>/`), and `tools.allow` / `tools.deny` permissions.

External apps default to off, are controlled independently of built-in `web-reader` and `web-search`, and retain local reading history when disabled. Spontaneous browsing during quiet stretches also requires autonomous life mode (`life.enabled`); enabling an external app alone does not turn autonomous life on. Links encountered in chat can still be read whenever context warrants.

Both the management page and offline `validate` read only static `app.json` and `catalog.json` files without executing external code ([ADR-0020](adr/0020-a-management-page-apart-from-the-daemon.md)). Request timeouts, minimum request gaps, daily request caps, and rate-limit cooldowns live in each instance's `settings`; candidate validation runs before swap so invalid settings leave the running version untouched. Settings and credentials apply via `apps reload`; working context renews only when tool declarations, activity instructions, or `contextVersion` change.

To uninstall an external app cleanly, set its instances to `enabled: false` (or remove them from `config.apps`) and reload, then remove `apps/<id>/` and run `apps reload all`. Existing experience records, SQLite `app:<instanceId>:*` state, and `data/apps/<instanceId>/` remain intact if you reinstall under the same instance ID later.

### Bilibili (`bilibili`)

With example instance ID `bili_main` (add `bili_alt`, etc. for extra accounts), exposed tools are `bili_main__browse`, `bili_main__following`, `bili_main__read`, `bili_main__history`, `bili_main__keep`, `bili_main__like`, and `bili_main__share`.

Public videos can be read anonymously (`accountId` may be omitted). Features requiring login (such as many subtitle tracks, following feeds, native likes, and favorites) use the instance's `tokenEnv` (default `BILIBILI_COOKIE`, with optional fallback `settings.cookieEnv`). Save the cookie string (`SESSDATA` and `bili_jct` required for likes/favorites) in **Models & Keys** or `credentials.json`, then run `apps reload bili_main`. When configuring multiple Bilibili accounts, give each instance a distinct `accountId` and `tokenEnv` (for example `BILIBILI_COOKIE` and `BILIBILI_ALT_COOKIE`); the host enforces global `bilibili:<accountId>` uniqueness. `tokenEnv` always holds a credential name, never the cookie value itself.

`bili_main__read` accepts BV/av IDs, full video URLs (including `?p=2`), and direct `b23.tv` video short links. `bili_main__browse` fetches popular videos when called without a query (without claiming personalized recommendations) or searches videos while filtering non-video course cards. `bili_main__following` (requires login cookie with `SESSDATA`) lists recent video posts from followed creators (`/x/polymer/web-dynamic/v1/feed/all?type=video`) with `offset` cursor pagination.

Each `read` call returns one part's description, up to 80 lines / ~10,000 characters of subtitles, and up to 8 top comments, saving the **subtitle reading offset** rather than simulating playback duration. Finishing a part's subtitles advances the next read to the next part. Reading text does not play video: when the digital life wants to watch frames and hear audio, it calls `view_event_media` with the returned `sourceId` (see [Watching video](#watching-video)). Pass `restart: true` to reread from the start, or `?p=` in a URL to pick a part. Missing subtitles, missing login, or fetch errors are reported explicitly rather than treated as finished.

Favorites default to the unique self-created folder named `"默认收藏夹"` ("Default Favorites"), or a specific folder ID in `settings.favoriteFolderId`. Ambiguous or missing target folders fail cleanly so other folders are never modified; unfavoriting removes the video only from that configured folder.

### Xiaohongshu (`xiaohongshu`)

With example instance ID `xhs_main`, exposed tools are `xhs_main__browse`, `xhs_main__read`, `xhs_main__history`, `xhs_main__keep`, `xhs_main__like`, and `xhs_main__share`.

Deploy and sign in to [xpzouying/xiaohongshu-mcp](https://github.com/xpzouying/xiaohongshu-mcp) separately. This app talks to its HTTP API directly without exposing raw MCP tools to the model. Point `settings.baseUrl` at the service; if the service enables `AUTH_TOKEN`, set `tokenEnv` (default `XIAOHONGSHU_TOKEN`, optional fallback `settings.tokenEnv`) and store the matching secret in credentials. Browser session cookies stay inside the `xiaohongshu-mcp` service and never enter the digital life process.

After `xhs_main__browse` fetches feed or search results, the app privately caches each note's `xsecToken` so the model only passes the note ID to `xhs_main__read`. Full note URLs carrying `xsec_token` and `xhslink.com` short links are also accepted: short-link resolution restricts redirects to public Xiaohongshu hosts (at most 4 hops) without forwarding service auth tokens or cookies, extracts the note ID, `xsec_token`, and `xsec_source`, and caches them privately just like `browse`. Expired tokens are not retried in loops; search again to obtain fresh tokens.

A single `xhs_main__read` returns body text, sampled comments, and actual image attachments together via SDK v3's `call.attachImages`, so vision models see text and images in the next turn without extra view calls. The host enforces public-URL SSRF checks and bounds attachments to `min(limits.maxImages, 20)` images, 5 MB per image, and 12 MB total without writing base64 into experience payloads.

`imageDelivery.attached`, `failed`, and `omitted` report which images were delivered, failed, or skipped due to limits; undelivered images must not be treated as seen, and `view_event_image` remains available by `sourceId`. Video notes also return duration and platform-generated subtitles (preferring Chinese, up to ~10,000 characters, with `warnings` when unavailable), while the video itself is watched on demand via `view_event_media`. Live Photo motion/audio is not perceived, and single-page feed responses do not fabricate pagination.

### Watching video

Both Bilibili and Xiaohongshu register a read item's video as media index `0` via `ctx.media`. Because platform stream URLs expire, the app resolves a fresh playback URL only when the digital life calls `view_event_media` with the reading's `sourceId`:

- **Bilibili** requests the HTML5 `playurl` stream (`qn=16`, `fnval=1`, `platform=html5`), yielding a single 360p H.264/AAC MP4 with both video and audio (~1.5–3 MB/min) from verified Bilibili CDN hosts without sending account cookies to the CDN.
- **Xiaohongshu** reloads note details using its privately cached token and picks the smallest MP4 stream carrying an audio track (typically HEVC at ~0.9 Mbit/s, versus 2–3× larger H.264; silent `fmp4` streams are skipped). If the token is no longer cached, find the note again with `xhs_main__browse` first.

The host governs delivery: videos within `limits.maxMediaSeconds` and `limits.maxMediaBytes` download whole; longer or larger videos are range-cut without re-encoding by `ffmpeg` on the daemon's `PATH` into segments within both limits. Each segment's label states its time span and the `from` offset to continue (for example `Video 0 from event …, 10:00 to 15:00 of 33:31; from=900 continues`), leaving the digital life free to stop or keep watching. Without `ffmpeg`, only videos that fit whole can be played. Video input costs roughly 100 tokens per second (~30,000 tokens per 5-minute segment). When a thinking process uses a model without video support (such as a vision-only review model), the host extracts up to `limits.maxImages` still frames (at most 10, at least 3 seconds apart, max 768 px on the long side) and labels them as stills without motion or sound.

### Music & Lyrics (`music`)

Optional external app `packages/music/` (`1.0.0`, `defaultEnabled: false`, `multiInstance: true`, example instance `music_main`) supports music discovery, lyrics reading, and 30-second audio previews with zero required credentials. Tools: `music_main__search`, `music_main__read`, `music_main__history`, `music_main__keep`, and `music_main__share`:

- **Public search & lyrics:** Searches tracks and artists via the public iTunes Search API (`itunes.apple.com`) and fetches plain and synced lyrics from LRCLIB (`lrclib.net`). Setting `customApiBaseUrl` (for example a self-hosted NetEaseCloudMusicApi, no redirects followed) also enables `source: "netease"` search and lyrics, with optional Bearer auth via `tokenEnv` / `settings.apiKeyEnv` (default `MUSIC_API_TOKEN`).
- **30-second audio preview ([ADR-0029](adr/0029-let-a-model-hear-and-watch-what-it-can-and-fold-it-like-an-image.md)):** `music_main__read` records metadata, lyrics, cover URL, and preview availability with a `sourceId`, exposing the 30-second preview clip as `audio 0` via `ctx.media`. Audio-capable models can listen via `view_event_media(id: sourceId, index: 0)` (fetched through `publicFetch` from allowlisted hosts), while prompts and outputs distinguish reading lyrics or hearing a 30-second preview from hearing a full track. Cover art is viewable via `view_event_image`.
- **Local history & QQ sharing:** `music_main__history` (review-allowed) and `music_main__keep` maintain per-instance local history (up to 200 recent entries + 100 saved tracks, without mutating external music accounts). When a QQ (`snowluma`) instance permits message sending, `music_main__share` sends the song title, artist, and canonical link as one standalone message under [ADR-0008](adr/0008-preserve-unknown-action-outcomes.md) unknown-outcome semantics.

### Open Web Search (`searxng`) and webpage extraction

- **Open Web Search (`packages/searxng/`, `1.0.0`, `defaultEnabled: false`, `multiInstance: true`):** Example instance `searxng_main` (`searxng_main__search`). Multiple instances can run side by side for different backends (for example `searxng_main` and `tavily_main`) alongside built-in singleton `web-search` (`search_web`). Supports four `provider` backends:
  - `searxng` (default): queries an operator-hosted SearXNG JSON API (`<baseUrl>/search?format=json`, supporting loopback/LAN URLs without following redirects, optional Bearer auth, categories, time ranges, language, and pagination).
  - `tavily`, `bocha`, `brave`: call each provider's fixed official HTTPS endpoint using the credential named in `tokenEnv` (or `settings.apiKeyEnv`, default `SEARXNG_API_KEY`).
  - Shares rate limiting, UTC daily request budgets, 403/412/429 cooldowns, and `call.record('search', ...)` provenance with the online-reading packages.
- **Built-in webpage reader (`web-reader` / `read_webpage`):** Fetches public pages via SSRF-protected `publicFetch` and extracts clean Markdown with `@mozilla/readability` + `linkedom` + `turndown`, returning `{ url, title, byline?, siteName?, excerpt?, text, images, totalChars, offset, truncated, nextOffset }` with `offset` pagination, `text/plain` and `application/json` passthrough, and deduplicated public image URLs viewable via `view_event_image(id, url)`.

### Custom Voice TTS (`voice-tts`)

Optional external app `packages/voice-tts/` (`1.0.0`, `defaultEnabled: false`, `multiInstance: true`, example instance `voice_main`, tools `voice_main__speak`, `voice_main__library`, `voice_main__send`) provides asynchronous speech synthesis and a persistent local voice library over OpenAI-compatible `/audio/speech` endpoints (such as OpenAI TTS, Fish Speech, GPT-SoVITS, or CosyVoice gateways):

- **Endpoint & SSRF safety:** Configure `baseUrl`, `model`, `voice`, `format` (`mp3` / `ogg` / `wav`), `speed`, and `tokenEnv` (or `settings.apiKeyEnv`, default `VOICE_TTS_API_KEY`; leave the credential unset for unauthenticated local gateways). `allowLocalBaseUrl` defaults to `false` (public IPs only); enable it explicitly for loopback or LAN TTS servers. Enforces a UTC daily synthesis cap (`requestsPerDay`, default `60`) and audio magic-byte checks.
- **Asynchronous synthesis & listen-before-send:** `voice_main__speak` returns `voice:<uuid>` immediately, synthesizes audio in the background into `data/apps/<instanceId>/`, and publishes a `ready` observation event when done. Audio-capable models can audition the clip via `view_event_media` before deciding whether to send or keep it locally.
- **Voice library & cross-platform sending:** `voice_main__library` (read-only, review-allowed) searches up to 500 local clips and their send history by keyword or voice; `voice_main__send` discovers permitted QQ or Telegram instances via `call.apps.*` and sends `voice:<uuid>` to a QQ group/friend or Telegram chat (including `message_thread_id` and `caption`) under the shared action ledger and [ADR-0008](adr/0008-preserve-unknown-action-outcomes.md).

## Tools and continuity

All five external apps ship static `catalog.json` files with bare operation names, which the host qualifies as `<instanceId>__<op>` (for example `bili_main__browse`, `bili_alt__like`, `xhs_main__read`, `music_main__search`, `voice_main__speak`, `searxng_main__search`). Per-instance `tools.allow` / `tools.deny` rules use bare operation names (such as `"deny": ["like"]` on `bili_alt`) and appear in the unified WebUI **Tool Permissions** panel.

Core Bilibili and Xiaohongshu operations (`bili_main__share` requires a QQ instance permitting `get_mini_app_ark` plus a message-send operation; `xhs_main__share` requires a QQ instance permitting a message-send operation):

| Bare operation | Example tool | Behavior |
| --- | --- | --- |
| `browse` | `bili_main__browse` / `xhs_main__browse` | Discover items with an optional query. Previews do not count as having read the body |
| `following` | `bili_main__following` | List recent video posts from followed Bilibili creators (requires login cookie, supports `offset` pagination) |
| `read` | `bili_main__read` / `xhs_main__read` | Read content, record an actual experience with `sourceId`, and advance local reading progress |
| `history` | `bili_main__history` / `xhs_main__history` | Inspect local reading cache or `savedOnly: true` favorite cache with original `sourceId` and progress (not a full remote account listing) |
| `keep` | `bili_main__keep` / `xhs_main__keep` | Favorite (`saved: true`) or unfavorite (`saved: false`) an item on the logged-in platform account; personal notes stay local |
| `like` | `bili_main__like` / `xhs_main__like` | Like (`liked: true`) or unlike (`liked: false`) a discovered/read item on the platform account after checking remote state |
| `share` | `bili_main__share` | Sign a Bilibili mini-app card via a QQ instance's `get_mini_app_ark` (`call.apps.*`) and send it as a `json` segment to a QQ group or friend as one composite action |
| `share` | `xhs_main__share` | Send a Xiaohongshu web-share URL (carrying its cached access token) as a standalone message to a QQ group or friend via `call.apps.*` as one composite action |

In addition, `music` exposes `search`, `read`, `history`, `keep`, `share`; `voice-tts` exposes `speak`, `library`, `send`; and `searxng` exposes `search`.

Discovery and reading persist standard experience records. Reading offsets and last-confirmed like/favorite state live in SQLite under `app:<instanceId>:*` via `ctx.storage`, surviving reloads and restarts (`apps migrate` automatically moves legacy `plugin:*` keys to the migrated instance). Local history caches keep up to 200 regular entries and 100 favorited entries; evicting old cache entries never unlikes or unfavorites on the remote platform. `platformFavorite` and `platformLike` reflect the last verified remote state and do not poll changes made on other devices. `*_history` is navigation state rather than external social evidence, while cited `sourceId` records follow normal memory retention.

Meaningful finds are saved by the digital life with `remember` citing the reading's `sourceId`, and multi-day interests use `update_pursuit`. Apps never fabricate preferences or turn every browse into a pursuit. Life wakes display available platform activities and when each was last done; memory reviews can inspect local reading history (`*_history`) without browsing live feeds.

QQ sharing respects social context and never sends messages automatically on read. Share tools discover permitted QQ instances via `call.apps.list({ platform: 'qq' })`, `call.apps.allowed(...)`, and `call.apps.perform(...)` (when multiple QQ instances exist, `instance` selects which account sends). Bilibili's `share` requires SnowLuma's `get_mini_app_ark` to request release mini-app cards (`verType=3` and `webURL` in `LightAppSvc.mini_app_share.AdaptShareInfo`, returning signed `config.token` and `meta.detail_1.qqdocurl`); if the server returns an unsigned or incomplete card, `share` throws `ActionNotDispatchedError` before sending so no broken card goes out. Because Xiaohongshu has no QQ mini-app and mobile OpenSDK cards cannot be signed by PC/NTQQ clients, `xhs_main__share` sends the canonical web share link (`discovery/item/<ID>?source=webshare&xhsshare=pc_web&xsec_token=…&xsec_source=pc_share`)—bare URLs without `xsec_token` and `xsec_source` return 404 on Xiaohongshu. Both share tools send only the card or link itself; any comment goes in a separate message if the digital life chooses. Commenting, replying, and publishing on external feeds are not exposed.

## Persona and system prompt

Built-in system instructions state only general perception and action invariants: do not re-fetch images already attached with text, an image URL alone is not a viewed image, subtitles are not watched video, and external account mutations require confirmed receipts. Tool names, parameters, and limits come from each app's tool declarations and activity guidance.

`persona.md` stays local and gitignored. Optional online-life preferences in a persona might look like:

- **Browsing Bilibili and Xiaohongshu:** Search for songs, drawing tutorials, or show discussions that catch your interest, or browse casually and skip anything dull—choose for yourself rather than browsing just to have something to report.
- **Saving and continuing:** Favorite items worth revisiting on your account and pick them back up from reading history; unfavorite when interest fades, without trying to curate an algorithmic feed.
- **Likes:** Like what genuinely appeals to you and unlike if your mind changes, without treating likes as a quota.
- **Sharing finds:** Share something only when it genuinely fits a friend or a recent group topic—send the link or card on its own line, add a short remark separately if you want, and never forward feeds mechanically.

## Requests, rate limits, and failure boundaries

Each instance enforces its own rate limits: by default 120 HTTP requests per UTC day (`200` for `music` and `searxng`, `60` for `voice-tts`), with minimum gaps of 1.5 s on Bilibili and 3 s on Xiaohongshu. Budgets and cooldowns persist in SQLite across hot reloads. HTTP 403/412/429 responses or known Bilibili risk-control codes trigger a 15-minute cooldown without automatic retries.

Failed content fetches neither create experience records nor advance offsets; failed image attachments leave retrieved body text intact, and missing subtitles or comments are listed explicitly alongside partial content. Bilibili cookies go only to fixed Bilibili API hosts (never short-link or subtitle CDNs), and Xiaohongshu service tokens go only to the configured `baseUrl` without following redirects.

Favorites and likes run through `call.action` under the host's shared action budget and deduplication. Xiaohongshu uses idempotent service endpoints; Bilibili checks current folder/archive relation state first, skips redundant writes, and re-queries after mutation (`archive/relation` + `archive/like`, `xhs` `interactInfo.liked` + `/api/v1/feeds/like`). Local cache state updates only after confirmed success; timeouts or ambiguous responses record as `unknown` without blind retries, and secrets/cookies/CSRF tokens never enter action arguments or receipts.

## Validation and references

`test/online-life.test.ts`, `test/music-plugin.test.ts`, `test/voice-tts.test.ts`, `test/searxng-plugin.test.ts`, and `test/app-e2e-multi-instance.test.ts` cover cross-restart reading offsets, multi-part videos, non-video card filtering, provenance, missing subtitles, login failures, daily budgets, cooldowns, cancellation, URL/SSRF guards, life-wake integration, combined text-and-image delivery, verified likes/favorites, dual Bilibili account isolation with independent `tools.deny`, `call.apps.perform` cross-instance sharing, dual SearXNG hot reload, and [ADR-0020](adr/0020-a-management-page-apart-from-the-daemon.md) static `app.json` + `catalog.json` discovery against bundled `packages/build.mjs` output.

External API references: [Aurabot Bilibili client](https://github.com/aureth-labs/dsh-aurabot-qq/blob/main/src/bili/api.js) and [xiaohongshu-mcp HTTP API](https://github.com/xpzouying/xiaohongshu-mcp/blob/main/docs/API.md). Architectural foundations: [single attention](adr/0002-single-attention-with-continuous-perception.md), [experience provenance](adr/0005-configurable-life-with-experience-provenance.md), [pursuits across days](adr/0014-pursuits-and-a-life-wake-that-sees-its-own-days.md), [between-thought reload](adr/0021-reload-scoped-plugins-between-thoughts.md), and [unified apps](adr/0031-unify-adapters-and-plugins-as-apps.md).
