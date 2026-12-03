# Usage guide

[Back to README](../README.md) · [简体中文](usage.zh.md)

After the first-start steps in the README, use this guide for configuration and day-to-day management.

- [SnowLuma catalog](#snowluma-catalog)
- [Credentials and interface language](#credentials-and-interface-language)
- [Models](#models)
- [Optional capabilities](#optional-capabilities)
- [Persona and system prompt](#persona-and-system-prompt)
- [Terminal management](#terminal-management)
- [Management page](#management-page)
- [Gallery](#gallery)
- [Apps and migration](#apps-and-migration)

## SnowLuma catalog

`npm run sync:snowluma` prepares the pinned QQ API catalog and its license in `.qiuyue-cache/snowluma/`, outside Git. Run it again after changing the SDK or source version. Development commands, tests, and the compiled program read this local catalog; `QIUYUE_SNOWLUMA_CATALOG` can name a separately prepared catalog. Build output does not include it. Configurations without an enabled `snowluma` app instance (such as Telegram-only or Discord-only setups) do not need this catalog.

## Credentials and interface language

In `credentials.json`, under `credentials`, set `MODEL_API_KEY`, platform credentials for enabled chat apps (`SNOWLUMA_TOKEN` if required by SnowLuma, `TELEGRAM_BOT_TOKEN` for Telegram, `DISCORD_BOT_TOKEN` for Discord), `DEEPSEEK_API_KEY` for built-in web search, and `WEBUI_TOKEN` for the management page. Keep `version` and `changes` as in the example. `credentialsFile` defaults to `credentials.json` beside the configuration; set an absolute path to keep it outside the checkout. The file is plaintext, protected by `0600` permissions. Credentials come from external environment variables first, then this file. An empty external variable or a `null` file entry disables that credential. `apiKeyEnv` (on models and `embedding`), per-instance `tokenEnv` on `apps.<instanceId>`, and optional app-schema `credential: true` fields (such as `searchKeyEnv`) are credential names, never secret values. `.env` files are not read. Set `uiLanguage` to `zh` in `config.json` for Chinese, and `timeZone` to an IANA time zone (default `"Asia/Shanghai"`) to control observation timestamps, daily call budgets, and life calendar cues; restart the daemon and viewers after changing them.

## Models

`model.thinkingLevel` controls how much a reasoning model thinks before each turn: `off` (the default), `minimal`, `low`, `medium`, `high`, `xhigh`, or `max`. A custom model also needs `model.reasoning` set to `true`. Unsupported thinking levels for a given model are automatically clamped via Pi's model metadata, and `validate` / the management page warn when clamping occurs. Built-in catalog models also accept layered overrides (`baseUrl`, `compat`, `headers`, `thinkingLevelMap`, `thinkingBudgets`, `samplingParams`, `cacheRetention`, `maxRetries`, `maxRetryDelayMs`, `deferredTools`, `mergeConsecutiveUsers`).

`model` runs everyday thinking and actions. Optional `review.model` and `compaction.model` accept the same complete model configuration, including custom endpoint capabilities, credential name, and thinking level. `model` and `review.model` must understand images; `compaction.model` may be text-only (images are downgraded to text placeholders automatically). They share one persona, long-term memory, and continuing state.

### Custom endpoints

Custom endpoints support `openai-completions`, `openai-responses`, `anthropic-messages`, Gemini's native `google-generative-ai` API, and Gemini's Interactions API as `google-interactions`. Custom endpoints automatically inherit model-intrinsic metadata from Pi's built-in catalog by matching `model.baseModel`, exact `model.id`, provider-stripped ID, or longest catalog-ID prefix (for example `thinkingLevelMap`, image resize limits, and intrinsic `compat` such as `forceAdaptiveThinking`, `thinkingFormat`, or `requiresReasoningContentOnAssistantMessages`), without assuming gateway-dependent flags like mid-conversation tool additions or strict mode. Explicit fields in `config.json` always take precedence.

The management page offers **Gemini (native)** and **Gemini (Interactions)** for providers and all three model assignments, including model listing, connection tests, and automated capability probing. Run `npm run dev -- models probe [main|review|compaction] --config config.json` (or click **Probe capabilities** on the Models page) to verify connectivity, compaction with thinking off, consecutive user turns, vision, multi-turn tool replay, strict schemas, and mid-conversation tool additions, with one-click application of suggested `compat` and options.

To benchmark cross-model behavior offline (zero external platform side effects and an in-memory database), run `npm run dev -- models eval [main|review] --config config.json` (optionally `--case <id1,id2>` or `--cases <cases.json>`). The built-in `main` suite checks group silence restraint, direct-mention engagement, playful banter without leaking synthetic image-caption prose, burst/single-message style, memory source hygiene, ADR-0008 unknown-outcome caution, ADR-0023 on-demand `find_tools` loading, and ADR-0003 runtime-control boundaries; the `review` suite checks external-evidence enforcement, avoiding hallucinated habits from single teases, source hygiene, and retiring contradicted entries.

For a built-in Gemini model, use provider `google` and a model ID from `npm run dev -- models google` without setting `api`. For a Gemini native custom endpoint, use a complete model object like this, replacing the ID and token limits with those of your model:

```json
{
  "provider": "gemini-gateway",
  "id": "your-gemini-model-id",
  "api": "google-generative-ai",
  "baseUrl": "https://generativelanguage.googleapis.com/v1beta",
  "apiKeyEnv": "GEMINI_API_KEY",
  "input": ["text", "image"],
  "contextWindow": 1048576,
  "maxTokens": 8192,
  "reasoning": true,
  "thinkingLevel": "low"
}
```

`google-interactions` takes the same object with `"api": "google-interactions"`; its base URL also ends at the API version, and requests go to `<baseUrl>/interactions`. Changing `model` or `api` hands off the existing working context seamlessly after restart—stripping provider-specific signatures (and flattening unsigned historical tool turns into portable recaps when handing off to Gemini 3+/4+ models that require thought signatures), resetting the token meter, and compacting automatically if the new model has a smaller window.

### Audio, video, and documents

A model that hears, watches, or reads PDFs for itself says so in `input`: add `"audio"`, `"video"`, or `"pdf"` beside `"text"` and `"image"` ([ADR-0029](adr/0029-let-a-model-hear-and-watch-what-it-can-and-fold-it-like-an-image.md)). They are delivered through `google-generative-ai`, `google-vertex`, and `google-interactions` only; on any other API the configuration is rejected. Pi's catalog lists text and image for every model, so a built-in Gemini model accepts `input` as well, and it replaces the catalog's list. Declare what you have checked on your own route, since a gateway may drop what the model itself accepts. A model without the capability, including a separate review or compaction model, reads a line such as `(12s audio omitted: model does not support audio)` in place of the media.

A voice message from QQ, Telegram, or Discord is heard with the observation that brings it, by a model that takes audio (on QQ, a text-only or non-audio model can still inspect voice messages with `fetch_ptt_text` when enabled). A video, an audio file, or a PDF is numbered in its line (`[video 0]`, `[file paper.pdf, document 0]`) and watched, heard, or read when the digital life asks for it with `view_event_media`; a PDF needs `"pdf"` in `input`. Discord CDN image, audio, video, and PDF attachments work through the same `view_event_image` and `view_event_media` paths. An image sent as a file is seen like any other image, and one over 5 MB waits to be asked for with `view_event_image`; animated GIF and WebP images are sampled into multi-frame contact sheets so motion is visible to vision models. QQ Ark/JSON rich cards render their title, summary, and URL directly in chat records with on-demand cover viewing via `view_event_image`, and QQ forwarded messages (`get_forward_msg`) expand into readable transcripts using `timeZone`. Plain UTF-8 text and code files on QQ (`[file notes.txt, text]`) can be read on demand with the read-only, review-allowed `<instanceId>__read_chat_file` tool (capped at 256 KB); a QQ file's download address is asked for through `get_group_file_url` or `get_private_file_url`, while binary files such as archives and Office documents remain a name in the line. A document that would take more than a quarter of `limits.contextTokens` is refused. The address a QQ image or video comes with lapses within a day, so an older one is fetched by reading its message again with `get_msg`; keep that operation enabled. QQ voice is converted to MP3 by the SnowLuma server through `get_record`, so that operation must stay enabled and the server needs its audio converter; when the conversion fails the line says the voice message could not be read. Telegram needs `getFile` enabled. `limits.maxMedia` (default 4) is how many voice messages one observation brings unasked, and 0 leaves them all to be asked for; nothing over `limits.maxMediaBytes` (default 12000000) or longer than `limits.maxMediaSeconds` (default 300) is fetched for the model, except that a video whose address an app gives, such as one found on Bilibili or Xiaohongshu, is watched in parts within those limits: each part says where it ends, and `view_event_media` with `from` goes on from there. Parts are cut by `ffmpeg`, which must be on the daemon's `PATH`; without it such a video is watched only when it fits whole. A thinking process whose model takes no video, such as a review on a Claude model, is shown stills of the part instead: up to `limits.maxImages` frames (at most 10), without motion or sound. Audio or a document its model cannot take is not fetched at all. The bytes are never written to the database.

### Tools loaded on demand

Seldom-used native operations are deferred by default (`model.deferredTools: "auto"`) across all resolvable models: they are listed in the instructions by name and declared once the model asks for them with `find_tools` ([ADR-0023](adr/0023-load-seldom-used-tools-on-demand.md)). Every enabled tool stays available, and the operator's allow and deny rules are unchanged. On routes whose `compat` advertises mid-conversation tool additions (`supportsMidConvoSystemMessages` together with `supportsMidConvoToolChanges`, `supportsAdditionalTools`, or `supportsMidConvoToolAdditions`) or `google-interactions`, Pi appends the newly loaded tool in place without breaking the prompt cache; elsewhere, the top-level tool list refreshes on demand. Set `model.deferredTools` to `"in-place-only"` or `"never"` to opt out. All declared tool schemas are sanitized automatically across providers, and transient 429/5xx provider errors are retried automatically (`maxRetries`, default `2`) alongside prompt-cache session affinity (`cacheRetention`, default `"short"`), deterministic image resizing, and bounded overflow auto-compaction.

Save `GEMINI_API_KEY` through Credentials or in `credentials.json`. The native adapter sends `x-goog-api-key` and streams `models/{id}:streamGenerateContent`; `baseUrl` must include the API version, usually `/v1beta`, including any gateway prefix. Leave `compat` empty for Gemini; Pi maps `thinkingLevel` to the model's native thinking level or token budget. Model listing follows native pagination and excludes models declared to support only other methods, such as embedding. See Google's [API reference](https://ai.google.dev/api) and [model listing reference](https://aistudio.google.com/api-reference/models/list-models). This native support covers thinking, review, and compaction; `embedding` and `apps.drawing` still use their documented OpenAI-compatible endpoints.

### Inheritance and compaction

With no `review.model`, review follows `model`. With no `compaction.model`, each context uses its own model for summaries: primary summaries follow the primary model, review summaries follow the review model. An explicit compaction model handles both and may be text-only. Omit an override to inherit; an empty model object or `null` is invalid. Overrides never merge fields with another model and failed requests never silently switch models. Inherited summaries do not explicitly enable extra reasoning; an independent summary uses its own `thinkingLevel` (off by default).

Review can separately set `review.limits.contextTokens` and `review.limits.outputReserveTokens`; omitted fields follow `limits`. `compaction.contextTokens` caps the summary request's window and defaults to the owner's configured window, bounded by the summary model. `compaction.summaryMaxTokens` bounds the saved summary including references. A summary must fit back into the owner's context even when the summarizer has a larger window. Validation reports model assignments, missing credentials, and insufficient budgets. Output reserves include reasoning; budget-based Anthropic reasoning requires more than 1,024 output tokens.

Primary context compaction starts in the background when the context exceeds `compaction.idleRatio` of its input budget (default 85%), thinking has been idle for `compaction.idleAfterMs` (default 30 seconds), and no events are waiting to wake it. New messages can be answered using the existing context while the summary runs. The summary replaces only its original history prefix at a request boundary or after a thought; the current tail, new exchanges, and latest runtime state stay. Requests wait for an existing summary only when the full input budget is exceeded, and compact in the foreground if no usable summary is available. Pause, deletion, and context resets invalidate background work; app reload maintenance drains it.

The management page's Models section offers all three assignments, inheritance controls, budgets, connection tests, and capability probing. Changes take effect after restart. Changing model settings preserves the primary working context across restarts (handing it off cleanly across different models); only changes to instructions, accounts, or tools begin a fresh working context while retaining memory and continuing state. The Overview's Model usage tab separates primary thinking, review, and each owner's compaction over the last 24 hours. Attempts share the daily call budget; retries count once each. Missing usage and historical purpose information remain unknown, and zero SDK cost is not treated as free service.

## Optional capabilities

### Semantic memory (`embedding`)

To let the digital life recall memories by what people are talking about, set `enabled` to `true` and point `baseUrl` and `model` at an OpenAI-compatible embeddings endpoint. Spontaneous recall combines semantic similarity with fading-aware ranking, active conversation/participant boosts, and short-burst (45s) message aggregation. Every threshold depends on the model: `threshold` (what messages call to mind), `searchThreshold` (the few words of a deliberate `recall`, which score lower), and `stickerThreshold` (saved QQ stickers whose descriptions fit what is said, at most `stickerLimit` of them, with adaptive thresholding, anti-repeat cooldown, and deliberate `<instanceId>__search_stickers` search when `settings.features.stickers` is enabled on a `snowluma` instance) were calibrated at `0.65`, `0.55`, and `0.65` for `qwen3-vl-embedding`, and other models need their own values. List in `selfNames` the names people call the digital life, so a message is not matched to every memory that mentions it. Without embedding, thoughts recall nothing on their own, while deliberate `recall` still supports `Intl.Segmenter` Chinese and word-boundary lexical search.

Memory review triggers after `memory.reflectionEveryEvents` substantive processed events (excluding ambient/transport traffic) or once `memory.reflectionMaxHours` (default `24`) has elapsed with unread substantive chat messages, scanning a bounded 7-day lookback per conversation so paused periods do not silently lose review coverage.

### Image generation (`apps.drawing`)

To let the digital life generate or edit images with `imagen`, including photorealistic photos, illustrations, stickers, diagrams, optional `aspect_ratio` / `size`, and reference-guided edits or new compositions (up to 5 reference images from the gallery or from chat/feed events, plus optional transparent backgrounds), set `apps.drawing.enabled` to `true`, point `apps.drawing.settings.baseUrl` and `apps.drawing.settings.model` at an OpenAI-compatible `/images/generations` and `/images/edits` endpoint, and name its credential via `apps.drawing.tokenEnv` (default `MODEL_API_KEY`). Generation takes half a minute or more, so an image comes back to the digital life as an observation when it is done, and requests give up after `settings.timeoutMs`. Generated images are kept in `settings.dir` (`data/drawings` beside the configuration by default, inherited automatically by `apps.gallery`) long term in the gallery, independently of chat-memory retention. Because `drawing` is hot-reloadable, changes apply via `apps reload drawing`. There is no limit on how often it generates images; watch the endpoint's quota.

### Autonomous life (`life`)

`enabled` turns autonomous life on at first start, and `allowFiction` permits fictional daily life. While autonomous life is on, `freeTime` offers a life wake when the chats have been quiet for a stretch between `quietMinMs` and `quietMaxMs`, at least `gapMs` from any other life wake and at most `perDay` a day. The first life wake of a day (in `timeZone`) includes light, non-prescriptive calendar context (date, weekday, seasonal/holiday markers, and active commitments due within 48 hours). The digital life holds back free-time wakes and unaddressed group chat by marking `rest: true` on `schedule_activity`, and may optionally attach a `watch` condition (`people`, `conversations`, `keywords`) so a matching incoming event wakes it early along with the rest backlog ([ADR-0016](adr/0016-hold-group-chat-while-resting.md)).

### Limits (`limits`)

Four budgets are off (`null`) in the example; a positive integer turns one on.

| Key | When set |
| --- | --- |
| `modelCallsPerDay` | Thinking stops for the rest of the day (from 00:00 in `timeZone`, default `Asia/Shanghai`) after this many model calls, counting compaction and memory review. Events are still received and wait. |
| `actionsPerHour` | A further external action within the hour is refused, and the digital life is told so. |
| `runTimeoutMs` | A thought is aborted after this long. |
| `maxTurnsPerRun` | A thought ends after this many model calls. |

`debounceMs` (default 1200) and `maxDelayMs` (default 4000) control how long chats stay quiet before a thought starts (0 starts at once). Optional `groupDebounceMs` and `groupMaxDelayMs` default to `debounceMs` and `maxDelayMs` when omitted; setting higher values (such as `8000` and `20000`) batches unaddressed group chatter while keeping private chats and directly addressed mentions responsive. `maxPreemptions` (default 2) is how many times in a row a newer message addressed to the digital life may make it decide again; 0 turns that off.

### Conversation policies (`policies`)

Optional `policies` lets the operator constrain thinking and outgoing actions per conversation without muting perception ([ADR-0011](adr/0011-perceive-all-snowluma-push-events.md), [ADR-0030](adr/0030-conversation-action-policies-and-ignored-actors.md)):

- `policies.conversations` maps canonical conversation refs, 4-part wildcards (`qq:123:group:*`), conversation types (`group`, `private`, `channel`, `thread`), or `*` to `"normal"`, `"addressed-only"`, or `"observe-only"` (most-specific rule wins). Events in constrained chats are still perceived and persisted; unaddressed messages do not wake thoughts, and outgoing social actions in `observe-only` chats are refused with a clear policy message.
- `policies.ignoredActors` lists canonical person refs (such as noisy bot accounts like `"qq:user:2854196310"`) whose messages are recorded as ambient without triggering thoughts.

## Persona and system prompt

In `persona.md`, describe the digital life's identity, world, personality, and initial preferences. The example personas ([English](../persona.example.en.md) · [Chinese](../persona.example.md)) provide complete, editable characters with examples of expression and social habits. These are starting preferences that can develop through experience, not a universal style template. Apps supply platform activities and usage guidance separately.

The built-in system instructions are [`src/prompts/system.md`](../src/prompts/system.md), maintained with the runtime and separate from the operator's `personaFile`. They are read once at startup; `npm run build` copies them into `dist`. After editing them, rebuild and restart the daemon (development runs only need a restart). To change the instructions without editing the checkout, set `systemPromptFile` to a copy of your own, which the [management page](#management-page) can create and edit. That file replaces the built-in one, must keep the `{{persona}}` placeholder and the `<!-- current-context -->` line, and also takes effect at restart.

## Terminal management

Use these commands with `npm start -- <command> --config config.json` after building:

| Command | Purpose |
| --- | --- |
| `validate` | Offline check of configuration, apps (`settings`, `accountIdPattern`, `tools`), models, and credentials |
| `apps list` / `apps status` | Inspect configured/running app instances, pending changes, discovered apps, and diagnostics |
| `apps reload [ID\|all]` | Hot-reload reloadable app instances between thoughts without restarting the daemon |
| `apps migrate [--dry-run]` | Offline one-time migration from legacy `adapters`/`plugins`/`extensions` configs to unified `apps` |
| `status` / `logs` / `health` | Inspect continuing state, logs, or runtime/memory health diagnostics |
| `backup [--out <dir>] [--keep <N>]` | Create an online SQLite `VACUUM INTO` hot backup with drawings, config, and prompts (strictly excluding `credentialsFile`) |
| `pause` / `resume` | Pause or resume the digital life |
| `life on` / `life off` | Enable or disable autonomous life |
| `memory search <query>` | Search memories and personal notes |
| `memory show <ID>` | Inspect a memory and its sources |
| `person link\|unlink\|list` | Manage operator-verified cross-platform person identity links |

Run `npm start -- help` for all commands, including memory correction and deletion. Restart the daemon after changing core configuration or restart-required apps (`snowluma`, `telegram`, `discord`).

### Replaying memory

`replay` asks of past moments what memory a thought would have had in view, with the memories held at that moment and the code a thought runs now. It reads the database only and can run beside the daemon; it embeds only the messages of the cases, and keeps those vectors in `<cases>.vectors.json`.

```bash
npm start -- replay data/eval/cases.json --config config.json
```

The cases file is a JSON array kept with the private data. Each case has an `id`; `triggers`, the event IDs the thought observed; and `gold`, the IDs of memories, in any version, that say what the moment needed. Leave `gold` empty where no memory held then said it. `query` is what a deliberate search would have asked, `did` what the digital life actually did (`used`, `missed`, `wrong`), and `where` and `note` are the labeller's own. Read a memory before naming it as gold: citing an event is not saying what happened there.

Each case comes out as `supplied` (came with the thought as development), `recalled` (came to mind by itself), `listed` (its title came with the thought, one read away), `findable` (only a deliberate search finds it), `missed` (held, but neither reaches it), or `unrecorded`. The report gives IDs, counts, similarities, and ranks, and nothing a memory or message says.

### Live view

```bash
npm start -- tui --config config.json
```

Exiting the live view does not stop the daemon.

The live view puts conversations first: received messages and external actions remain visible after a run ends, while tool activity and model output expand on demand. Model output is labeled "not sent to a conversation"; message actions distinguish sent, awaiting receipt, failed, and unknown outcomes. Long messages preview eight lines and expand to the full text. Connection and pause status stay at the top; current activity and context usage stay at the bottom. Accents adapt to the terminal's light or dark background. Received events waiting to enter the model appear separately. Two minutes without output produces a "Waiting longer than usual" hint, not a confirmed-stall diagnosis.

Use `Alt↑↓` to select records, `Tab` to expand details, and `/details` to view full records and streaming telemetry. `/filter errors` shows failures and unknown outcomes; `/filter all` clears the filter. Type `/` to browse management commands, use `↑↓` to select and `Tab` to fill the input, then press Enter to execute. `Esc` dismisses suggestions without clearing the input. `/status` shows call and action counts; `Esc` closes status or help.

## Management page

```bash
npm start -- webui --config config.json
```

A web page for the same work: live status and timeline, health and hot backup diagnostics, pause and life switches, configuration and conversation policies, unified apps/accounts and cross-platform tool permissions, memories/diary/people (including cross-platform person links), the persona file and the digital life's own development, the system prompt, model providers, cost/usage analytics, eval/replay, and the separately stored credentials. It runs apart from the daemon, never executes external app code ([ADR-0020](adr/0020-a-management-page-apart-from-the-daemon.md)), stays up while the daemon restarts, and still opens when the configuration needs migration or repair.

- **Access:** it listens on `webui.host`:`webui.port` (default `127.0.0.1:8848`); from another machine, use an SSH tunnel such as `ssh -L 8848:127.0.0.1:8848 <server>`. Use the value of the credential named by `webui.tokenEnv` (default `WEBUI_TOKEN`) in the login form. The credential name itself is not a token. If no token is configured, each start prints a temporary token in the terminal or service log; paste that token into the form. Tokens in URL query strings are not accepted.
- **Appearance:** nine sections in three groups organize the workspace: Overview & live, Memories & people (diary timeline, people directory with cross-platform links, and full memory search), Gallery, Persona & prompt (persona, growth, and system prompt), Cost & cache (24h/7d/30d usage and cache-hit trends with optional per-model rates in `data/webui/pricing.json`), Eval & health (read-only health diagnostics with online hot backup, behavioral eval runs for `main` and `review` stored in `data/webui/eval-history.json`, and replay case drafts in `data/webui/replay-drafts.json`), Models & keys, **Apps** (replacing the former Capabilities/Plugins page and removing the raw `adapters` JSON editor from Configuration—with category filters for All / Chat / Social / Creative / Utility, a **+ Add Instance** dynamic wizard, and a unified multi-platform **Tool Permissions** panel across QQ, Telegram, Discord, Bilibili, Xiaohongshu, Music, and more), and Configuration. The top-right Appearance control offers six accent presets, a custom HEX color, and light, dark, or system color modes. Preferences are saved in this browser and apply immediately without a restart. Duration fields accept milliseconds, seconds, minutes, or hours and are saved as milliseconds.
- **Saving:** every save checks the configuration the way the daemon loads it, refuses a file changed elsewhere since the page read it, and keeps earlier configuration, persona, and prompt versions under `data/webui/history`. Credentials have no value history; only the names, times, and kinds of the latest 100 changes are recorded in the credential file. Hot-reloadable app settings can be applied with **Reload** on the Apps page; restart-required apps (`snowluma`, `telegram`, `discord`) and core settings take effect when the daemon restarts. The page reports running app versions, pending edits, and whether a reload renews working context; changing the persona, system prompt, model, accounts, or tool set starts a fresh one.
- **System prompt:** saving it writes `system-prompt.md` beside `config.json` (outside git) and sets `systemPromptFile`; without that setting the built-in prompt is used. The page warns when the built-in prompt has changed since your file was saved.
- **Restarts:** set `webui.service` to the daemon's systemd user unit, such as `qiuyue-digital-life.service`, to start, stop, and restart it from the page. A restart can wait until no thought or memory review is under way.
- **Logs:** the Overview's log card shows the daemon's own output only when that output is written to `runtime.log` beside the database, for example `npm start -- run --config config.json >> data/runtime.log 2>&1`, or the equivalent in the service unit. The trace beneath it comes from the database and needs nothing.
- **Credentials:** the page automatically discovers credential keys across core models, embedding, WebUI, and every configured app instance (`tokenEnv`, `traits.account.defaultTokenEnv`, and `credential: true` schema fields). It shows masked values and their sources, refuses edits to externally injected values, and saves new values only to `credentialsFile`. Connection tests read the latest files with the same precedence as the daemon. Reload affected hot-reloadable apps to apply updated credentials; restart-required apps and core consumers require a daemon restart, and changing the login token requires a management-page restart.
- **Providers:** the page keeps provider endpoints in `data/webui/providers.json`; choosing one copies its address, API, and key variable into the selected thinking/review/compaction model, `embedding`, or `apps.drawing`. The daemon reads only `config.json`.

## Gallery

The management page's Gallery browses generated images with search, dates, origins, tags, favorites, archives, downloads and deletion. Successful generation saves the original and provenance regardless of sharing outcomes. The default-on built-in `gallery` app inherits `apps.drawing.settings.dir` (falling back to `data/drawings`, or an explicit `apps.gallery.settings.dir`) and continues working even when `apps.drawing` is disabled. The model uses `search_drawings`, `view_drawing` and `update_drawing` (including `reference: true` to mark reusable character-sheet or style anchors), then reuses the permanent `drawing:<uuid>` through existing message, Qzone, Discord attachment, and sticker tools. Prompts remain separate from observed descriptions. Semantic search reuses the embedding source and falls back to keywords if unavailable.

The catalog is the source of gallery entries. Startup recovers tracked, interrupted generations and deletions; it does not import old events or unregistered image files. Existing catalog entries and originals remain available. Archiving is reversible; explicit deletion permanently removes the original, thumbnail and search index, retaining a historical deletion marker. Browsing and downloading work with the daemon stopped; edits require the running daemon and `gallery` app. `apps.gallery: false` disables tools and indexing without deleting works. Built-in source changes require one rebuild/restart; subsequent switch or setting changes use `apps reload gallery`.

## Apps and migration

All built-in and external platforms and capabilities live under four top-level keys in `config.json`: `appsDirectory` (default `"apps"`), `appsDataDirectory` (default `"data/apps"`), `appReloadTimeoutMs` (default `120000`), and `apps`.

- **Pre-installed built-in apps (7):** `snowluma` (QQ with per-instance `settings.features: { stickers, faces, qzoneShare }`), `telegram`, pre-installed `discord` (64-bit Snowflake `accountId`), `drawing`, `gallery`, `web-reader`, and `web-search`.
- **Optional external apps (5):** `bilibili`, `xiaohongshu`, `music`, `voice-tts`, and `searxng` in `packages/`. Build with `npm run build:apps` → `output/apps/<id>/` (`index.mjs`, `app.json`, `catalog.json`) and copy into `apps/<id>/`.
- **Offline migration:** Existing installations using legacy `adapters`, `plugins`, `extensions`, `web`, `drawing`, or `snowluma` top-level keys must stop the daemon and WebUI, preview with `npm run dev -- apps migrate --dry-run --config config.json`, and run `npm run dev -- apps migrate --config config.json` before starting the new version (creating `0600` backups and preserving SQLite history).

See [Apps](apps.md) for full configuration, tool naming, permissions, SDK v3 authoring, and [offline migration](apps.md#offline-migration); see [Online life](online-life.md) for Bilibili, Xiaohongshu, Music, SearXNG, and Voice TTS setup.
