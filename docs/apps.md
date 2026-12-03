# Apps

[Back to README](../README.md) · [简体中文](apps.zh.md)

One Agent owns the persona, long-term memory, pursuits, continuing state, and action ledger across every platform ([ADR-0001](adr/0001-one-agent-across-group-environments.md)). Rather than splitting chat transports and capabilities into separate "platform adapters" and "plugins", Qiuyue unifies all platforms and capability packages under a single first-class **`App`** and **`App Instance`** model ([ADR-0031](adr/0031-unify-adapters-and-plugins-as-apps.md), [Glossary](../GLOSSARY.md)).

Built-in apps in `src/apps/<appId>/` and operator-installed external apps in `apps/<appId>/` (configured by `appsDirectory`) implement the **exact same contract** with zero privilege distinction:

- **App:** A self-contained platform or capability package described by a static manifest (`app.json`, `apiVersion: 3`), an optional static operation catalog (`catalog.json`), and an executable `AppDefinition` entrypoint (`index.mjs` for external apps).
- **App Instance:** A named configuration and running entity of an App (for example `qq_main`, `telegram_main`, `discord_main`, `bili_main`, `bili_alt`, or `drawing`). Multi-instance apps can run multiple independent accounts or endpoints at once under separate tool namespaces and isolated `data/apps/<instanceId>/` directories; singleton apps have one instance whose key equals the App ID.
- **Platform Account:** An external platform identity carried by any App Instance whose manifest declares `traits.account`. Whenever an enabled instance configures `accountId`, the host enforces **global `${platform}:${accountId}` uniqueness** across all configured instances—even across different apps targeting the same platform—and canonical conversations and contacts remain independent of which App implementation accesses them.

Runtime differences are declared through static `traits` (`multiInstance`, `reload`, `essential`, `account`) rather than hardcoded driver allowlists.

- [Built-in pre-installed apps](#built-in-pre-installed-apps)
- [External optional apps](#external-optional-apps)
- [Static offline contract and traits](#static-offline-contract-and-traits)
- [Configuration, tool naming, permissions, and credentials](#configuration-tool-naming-permissions-and-credentials)
- [Authoring apps with App SDK v3](#authoring-apps-with-app-sdk-v3)
- [CLI, hot reload, and control operations](#cli-hot-reload-and-control-operations)
- [Offline migration](#offline-migration)
- [WebUI management](#webui-management)

## Built-in pre-installed apps

Seven first-class apps ship pre-installed in `src/apps/`:

| App ID | Category | Multi-instance | Reload | Default enabled | Account & default credential | Summary |
| --- | --- | --- | --- | --- | --- | --- |
| `snowluma` | `chat` | Yes | `restart` | No | `qq` (`^[1-9][0-9]{4,15}$`), `SNOWLUMA_TOKEN` | QQ via official `@snowluma/sdk` 2.4.0 WebSocket client, complete native catalog, and consolidated `stickers` / `faces` / `qzoneShare` features |
| `telegram` | `chat` | Yes | `restart` | No | `telegram` (`^[1-9][0-9]{0,19}$`), `TELEGRAM_BOT_TOKEN` | Telegram Bot API HTTP, multipart uploads, and optional long polling (all 187 `ApiMethods` from `@grammyjs/types` 5.0.0) |
| `discord` | `chat` | Yes | `restart` | No | `discord` (`^[1-9][0-9]{16,20}$`), `DISCORD_BOT_TOKEN` | Pre-installed Discord Bot via Gateway v10 and REST API v10 (64-bit Snowflake `accountId`, 44 native REST operations) |
| `drawing` | `creative` | No | `hot` | No | — (`MODEL_API_KEY`) | Asynchronous text-to-image generation and reference-guided image editing (`imagen`) via OpenAI-compatible endpoints |
| `gallery` | `creative` | No | `hot` | Yes | — | Persistent gallery (`search_drawings`, `view_drawing`, `update_drawing`), semantic/keyword retrieval, and `drawing:<uuid>` media resolution |
| `web-reader` | `utility` | No | `hot` | Yes | — | SSRF-protected public webpage extraction (`read_webpage`) as clean Markdown with `offset` pagination and article image URLs |
| `web-search` | `utility` | No | `hot` | Yes | — (`DEEPSEEK_API_KEY`) | Public web search (`search_web`) via a configurable search endpoint |

### `snowluma` (QQ)

Connects a QQ account through the official `@snowluma/sdk` 2.4.0 WebSocket client (including streaming operations bounded by `settings.maxStreamBytes`, default `32000000`).

- **Catalog provenance:** Uses a user-local catalog of 212 canonical operations pinned to SnowLuma commit `e44e4ced17c5911b9aa9db449ba29f2d9e567d2a` (19 frequent operations declared up front; the rest defer behind `find_tools` under [ADR-0023](adr/0023-load-seldom-used-tools-on-demand.md)). `npm ci` installs `@snowluma/sdk` but does not start the SnowLuma server. Run `npm run sync:snowluma` to prepare `.qiuyue-cache/snowluma/` (or point `QIUYUE_SNOWLUMA_CATALOG` at a separately prepared catalog). A configuration without an enabled `snowluma` instance needs neither a SnowLuma service nor its catalog cache. See [dependency licenses](../THIRD_PARTY_NOTICES.md).
- **Settings:** `url` (`ws://` or `wss://`, default `"ws://127.0.0.1:3001"`), `groups` (QQ group IDs used for disconnect history recovery; does not restrict live push events), `maxStreamBytes` (default `32000000`), `requestTimeoutMs` (default `20000`), `reconnect` (default `true`), `maxMediaBytes` (default `12000000`), and `features`.
- **Chat files:** Exposes `<instanceId>__read_chat_file` (read-only, review-allowed) for UTF-8 text and code chat attachments up to 256 KB.
- **Consolidated `settings.features`:** QQ companion capabilities live inside each `snowluma` instance rather than as separate top-level entries:

```json
"features": {
  "stickers": true,
  "faces": true,
  "qzoneShare": true
}
```

| Feature flag | Default | Behavior inside that QQ instance |
| --- | --- | --- |
| `stickers` | `true` | Adds optional `desc` to `add_custom_face` (saving a description also requires `modify_custom_face`), exposes review-allowed `<instanceId>__search_stickers`, maintains the per-account sticker vector index and anti-repeat recommendations (`embedding.stickerThreshold` / `stickerLimit`), and annotates chat records. Disabling preserves existing action receipts and `sticker_vectors`. |
| `faces` | `true` | Exposes review-allowed `<instanceId>__view_face`, resolves system face names, and performs automatic face image lookup (`fetch_sys_faces` when uncached). Disabling preserves cached face names and leaves native reaction tools intact. |
| `qzoneShare` | `true` | Exposes `<instanceId>__share_qzone_post` ([ADR-0013](adr/0013-share-qzone-posts-through-qzone-share-service.md)), gated by `get_qzone_share_ark` and the target conversation's message-send permission (`send_group_msg` or `send_private_msg`). |

### `telegram`

Connects a Telegram Bot over HTTP with multipart uploads and optional long polling, exposing all 187 `ApiMethods` members (including aliases) generated from MIT-licensed `@grammyjs/types` 5.0.0 (`src/apps/telegram/catalog.json`; regenerate with `npm run sync:telegram`).

- **Settings:** `url` (default `"https://api.telegram.org"`), `receive` (`"polling"` or `"manual"`, default `"polling"`), `maxFileBytes` (default `50000000`), and optional `pollTimeoutSeconds` (`0`–`60`, default `30`).
- **Media and uploads:** Native strings keep file IDs, URLs, and `attach://` references. Local files upload where an `InputFile` is accepted using `{ "file": "/absolute/path/picture.png", "filename": "picture.png", "contentType": "image/png" }` (including inside `media` arrays), and permanent `drawing:<uuid>` IDs resolve automatically to multipart uploads while retaining the compact ID in the action ledger. Downloading incoming photos, image documents, sticker thumbnails, voice, audio, video, or PDFs requires `getFile` permission; bot-token URLs stay inside the app.
- **Polling and webhooks:** Long polling persists each update before advancing the saved offset and requests every update type declared in the catalog. Calls to `getUpdates`, `setWebhook`, `deleteWebhook`, `close`, and `logOut` serialize with polling. An existing webhook suspends polling until `deleteWebhook` is called; `receive: "manual"` leaves updates to explicit `getUpdates` calls. Calling `close` or `logOut` stops dispatch until daemon restart.
- **Documentation brevity:** Telegram tool declarations omit repeated parameter prose to save context; `find_tools({"names":["telegram_main__sendMessage"]})` returns the full parameter documentation.

### `discord`

Pre-installed in `src/apps/discord/` on equal footing with `snowluma` and `telegram`, using Node 24's built-in `fetch` and `WebSocket` to connect to Discord Gateway v10 and REST API v10.

- **Account identity:** Accepts Discord's 64-bit Snowflake `accountId` strings (`^[1-9][0-9]{16,20}$`) and verifies the bot's identity via both `GET /users/@me` and Gateway `READY` before allowing tool dispatch or event ingestion.
- **Catalog:** Exposes 44 native Discord REST API v10 operations (`src/apps/discord/catalog.json`, MIT). Sixteen frequent operations (`createMessage`, `getChannelMessages`, `getChannelMessage`, `editMessage`, `deleteMessage`, `createReaction`, `deleteOwnReaction`, `getReactions`, `triggerTypingIndicator`, `getChannel`, `getUser`, `getCurrentUser`, `getGuild`, `getGuildChannels`, `createDm`, `createThreadFromMessage`) are declared up front; the remaining thread, pin, guild, member, emoji, sticker, role, and webhook operations load on demand via `find_tools` ([ADR-0023](adr/0023-load-seldom-used-tools-on-demand.md)).
- **Settings:** `apiBaseUrl` (default `"https://discord.com/api/v10"`), `gatewayUrl` (default `"wss://gateway.discord.gg/?v=10&encoding=json"`), `intents` (`0`–`131071`, default `65025` for guilds, messages, reactions, typing, and `MESSAGE_CONTENT`), `allowGuildIds` (optional Snowflake allowlist; empty observes all guilds, DMs are always observed), and `maxFileBytes` (default `25000000`).
- **Events and media:** Handles `MESSAGE_CREATE`/`UPDATE`/`DELETE`, reactions (`ambient`), and `TYPING_START` (`ambient` + `ephemeral`). Supports multipart attachment uploads including `files: ["drawing:<uuid>"]` via `encodeMedia`, WebUI/TUI display projection, and Discord CDN image/audio/video/PDF perception via `ctx.images` and `ctx.media`.

### `drawing`, `gallery`, `web-reader`, and `web-search`

These four built-in apps are hot-reloadable singletons (`multiInstance: false`, `reload: "hot"`):

- **`drawing`** (`defaultEnabled: false`): Exposes `imagen` for asynchronous text-to-image generation (`/images/generations`) and reference-guided editing/generation (`/images/edits`, up to 5 reference images from the gallery or viewable events, optional `aspect_ratio`/`size` and `transparent_background`). Uses `tokenEnv` (default `MODEL_API_KEY`, optional fallback `settings.apiKeyEnv`) and `settings`: `baseUrl`, `model`, `timeoutMs` (default `300000`), `dir` (default `"data/drawings"`). Completed or failed jobs enter the event queue as self-originated `drawing` events and persist into the gallery catalog even when gallery tools are disabled.
- **`gallery`** (`defaultEnabled: true`): Exposes `search_drawings` (read-only, review-allowed), `view_drawing` (read-only, review-allowed, attaches local image bytes via `call.attachImageData`), and `update_drawing` (including `reference: true` for reusable character/style anchors), plus `resolveMedia` / `mediaPreviewUrl` / `imageViewer` for permanent `drawing:<uuid>` references and revision-checked operator `manage` commands (`update`, `delete`). When `apps.gallery.settings.dir` is omitted, **`gallery` inherits `apps.drawing.settings.dir`** (falling back to `data/drawings`). Disabling `drawing` still leaves `gallery` fully functional for browsing, searching, viewing, and reusing saved works—and serving saved pictures for drawing events.
- **`web-reader`** (`defaultEnabled: true`): Exposes `read_webpage` (read-only) with SSRF-protected `publicFetch`, `@mozilla/readability` + `linkedom` + `turndown` Markdown extraction, `offset` pagination, plain-text/JSON passthrough, and deduplicated article image URLs for `view_event_image`. Settings: `timeoutMs` (default `15000`), `maxBytes` (default `2000000`).
- **`web-search`** (`defaultEnabled: true`): Exposes `search_web` (read-only) against `settings.searchUrl` (default `"https://api.deepseek.com/v1/tools/search"`), `timeoutMs` (`15000`), `maxBytes` (`2000000`), using `tokenEnv` (default `DEEPSEEK_API_KEY`, optional fallback `settings.searchKeyEnv`). Without its credential the tool remains visible and reports the missing credential when called, while `validate` emits a warning unless `apps["web-search"]` is disabled.

### Canonical conversation and person identity

Platform identifiers are strings, never JavaScript integers. Examples of canonical conversation references:

- `qq:1000000001:group:1000000004`
- `telegram:1000000002:private:1000000003`
- `telegram:1000000002:thread:-100123%2F17`
- `discord:1234567890123456789:channel:987654321098765432`

Conversation identity includes the platform account and excludes the App implementation name. Development scopes use `conversation:<canonical conversation ref>`, `person:<platform>:user:<id>`, and `global`. Reusing an instance ID for a different account is rejected; when switching to another App implementation for the same platform, keep the same database, `accountId`, and `instanceId`.

## External optional apps

Five first-party optional external apps live in `packages/`. All target SDK `apiVersion: 3`, default to `defaultEnabled: false`, declare `multiInstance: true` and `reload: "hot"`, and ship static `app.json` and `catalog.json` files:

| App ID | Category | Account / default credential | Bare operations (e.g. `<instanceId>__<op>`) |
| --- | --- | --- | --- |
| `bilibili` | `social` | `bilibili` (optional `accountId`), `BILIBILI_COOKIE` | `browse`, `following`, `read`, `history`, `keep`, `like`, `share` (e.g. `bili_main__read`, `bili_alt__like`) |
| `xiaohongshu` | `social` | `xiaohongshu` (optional `accountId`), `XIAOHONGSHU_TOKEN` | `browse`, `read`, `history`, `keep`, `like`, `share` (e.g. `xhs_main__read`, `xhs_main__share`) |
| `music` | `social` | — (`MUSIC_API_TOKEN` optional for custom NetEase API) | `search`, `read`, `history`, `keep`, `share` (e.g. `music_main__search`) |
| `voice-tts` | `creative` | — (`VOICE_TTS_API_KEY`) | `speak`, `library`, `send` (e.g. `voice_main__speak`) |
| `searxng` | `utility` | — (`SEARXNG_API_KEY`) | `search` (e.g. `searxng_main__search`) |

Build all five (or selected IDs) with `npm run build:apps`:

```sh
npm run build:apps
# Or build specific apps:
npm run build:apps -- bilibili xiaohongshu music voice-tts searxng
```

`packages/build.mjs` validates each package's `app.json` (`apiVersion: 3`) and `catalog.json`, bundles `index.ts` for Node 24 ESM with esbuild, and writes `output/apps/<id>/` containing:

- `index.mjs` — self-contained ES module entrypoint
- `app.json` — static manifest and traits
- `catalog.json` — static operation catalog for offline validation and WebUI permissions

Install an external app by copying `output/apps/<id>/` into `appsDirectory` (default `apps/<id>/` beside `config.json`), adding an instance under `config.apps` (or using WebUI **Apps → + Add Instance**), and running `apps reload <instanceId>`:

```sh
mkdir -p apps
cp -R output/apps/bilibili apps/
```

See [Online life](online-life.md) for detailed configuration, multi-account examples, media watching, and operational behavior for all five packages.

## Static offline contract and traits

Every external app directory under `apps/<appId>/` contains:

1. `app.json` (**required**, `apiVersion: 3`) — static metadata, `traits`, `defaults`, and `configSchema`.
2. `catalog.json` (optional, or custom relative path via `catalogFile`) — static operation list, `frequent` list, and provenance.
3. `index.mjs` (or ES-module `index.js`) — executable entrypoint, loaded **only** by the daemon.

Built-in apps export the exact same manifest and catalog shapes, so `AppRegistry`, offline `validate`, and the standalone `webui` process use one unified code path without built-in special cases. Following [ADR-0020](adr/0020-a-management-page-apart-from-the-daemon.md), **`validate` and `webui` read only static JSON manifests and catalogs and never import or execute external app code**, and `webui` never writes the life database.

### `app.json` (`apiVersion: 3`)

```json
{
  "id": "discord",
  "apiVersion": 3,
  "name": "Discord",
  "version": "1.0.0",
  "description": "Connect a Discord Bot via Gateway v10 and REST API v10.",
  "category": "chat",
  "apiVersionLabel": "discord-rest-v10",
  "contextVersion": "1",
  "catalogFile": "catalog.json",
  "defaultEnabled": false,
  "traits": {
    "multiInstance": true,
    "reload": "restart",
    "essential": true,
    "account": {
      "platform": "discord",
      "accountIdPattern": "^[1-9][0-9]{16,20}$",
      "required": true,
      "defaultTokenEnv": "DISCORD_BOT_TOKEN"
    }
  },
  "defaults": {
    "apiBaseUrl": "https://discord.com/api/v10",
    "gatewayUrl": "wss://gateway.discord.gg/?v=10&encoding=json",
    "intents": 65025,
    "allowGuildIds": [],
    "maxFileBytes": 25000000
  },
  "configSchema": {
    "type": "object",
    "additionalProperties": false,
    "properties": {
      "apiBaseUrl": { "type": "string", "minLength": 1, "title": "API Base URL" },
      "gatewayUrl": { "type": "string", "minLength": 1, "title": "Gateway URL" },
      "intents": { "type": "integer", "minimum": 0, "maximum": 131071, "title": "Gateway Intents" },
      "allowGuildIds": { "type": "array", "items": { "type": "string", "pattern": "^\\d{1,20}$" }, "title": "Allowed Guild IDs" },
      "maxFileBytes": { "type": "integer", "minimum": 1, "title": "Max File Bytes" }
    }
  }
}
```

Rules enforced on `app.json`:

- `id` must match the directory name, match `/^[a-z][a-z0-9-]{0,63}$/`, and must not be `all`. External apps cannot shadow built-in IDs.
- `apiVersion` must be `3`.
- `category` is one of `"chat"`, `"social"`, `"creative"`, or `"utility"`.
- `catalogFile`, if set, must be a safe relative path inside the app directory (no `..`, leading `/`, backslashes, or symlinks).
- Top-level string properties in `configSchema.properties` annotated with `"credential": true` declare credential **environment variable names** (never secret values), enabling automatic credential discovery and redaction.
- Static `app.json` fields are authoritative at load time: if the exported module also specifies manifest fields or `traits`, they must agree with `app.json`.

### Declarative traits

| Trait | Type | Default | Runtime semantics |
| --- | --- | --- | --- |
| `multiInstance` | `boolean` | `false` | When `true`, `config.apps` may declare any number of named instances and **all tools are strictly namespaced as `<instanceId>__<op>`**. When `false`, the instance key must equal the App ID and tool names remain unprefixed. |
| `reload` | `'hot' \| 'restart'` | `'hot'` | `'hot'` allows between-thought reload via `apps reload` ([ADR-0021](adr/0021-reload-scoped-plugins-between-thoughts.md)). `'restart'` marks apps with persistent connections, long polling, or exclusive update streams (`snowluma`, `telegram`, `discord`), refusing hot reload so overlapping consumers cannot compete for updates. |
| `essential` | `boolean` | `true` when `account` is set and `reload === 'restart'`; otherwise `false` | When `true`, startup failure aborts daemon boot cleanly instead of continuing with a missing primary social account and resetting working context. When `false`, startup errors stay isolated to that instance. Operators can override `essential` per instance in `config.json`. |
| `account` | `{ platform, accountIdPattern?, required?, defaultTokenEnv? }` | `undefined` | Binds an instance to an external platform identity. `required` defaults to `true` (set `false` for dual anonymous/logged-in apps like `bilibili` and `xiaohongshu`). When `accountId` is present on an enabled instance, `${platform}:${accountId}` must be globally unique across all instances. |

### `catalog.json`

Multi-operation and permission-managed apps ship `catalog.json` alongside `app.json`:

```json
{
  "source": {
    "name": "Discord REST API",
    "version": "discord-rest-v10",
    "license": "MIT"
  },
  "frequent": ["createMessage", "getChannelMessages", "createReaction"],
  "actions": [
    {
      "name": "createMessage",
      "category": "messages",
      "summary": "Post a message to a guild text or DM channel.",
      "readOnly": false,
      "inputSchema": { "type": "object", "properties": {}, "required": [] }
    }
  ]
}
```

- `source` records upstream provenance (`name`, `version`, optional `license` and `url`).
- `frequent` lists bare operation names declared up front; remaining catalog actions defer behind `find_tools` where supported ([ADR-0023](adr/0023-load-seldom-used-tools-on-demand.md)).
- `actions` declares each operation's `name`, `readOnly`, `inputSchema` (`type: "object"`), and optional `category`, `summary`, `stream`, `invariants`, `returns`, `returnsSchema`, and `examples`.
- Both offline `validate` and the WebUI **Tool Permissions** panel read `catalog.json` directly without running app code.

## Configuration, tool naming, permissions, and credentials

Four top-level keys in `config.json` govern all built-in and external apps:

- `appsDirectory` (default `"apps"`): directory holding external `apps/<appId>/` packages, resolved relative to `config.json`.
- `appsDataDirectory` (default `"data/apps"`): base directory for persistent per-instance storage (`data/apps/<instanceId>/`).
- `appReloadTimeoutMs` (default `120000`, range `100`–`900000`): maximum time in milliseconds to drain active thoughts, reviews, and background work during a hot reload.
- `apps`: object mapping each `instanceId` to `{ app?, enabled?, essential?, accountId?, tokenEnv?, tools?, settings? }` (or `true`/`false` boolean shorthand for singleton apps).

Example configuration combining built-in chat apps, multi-account external apps, and built-in singletons:

```json
{
  "appsDirectory": "apps",
  "appsDataDirectory": "data/apps",
  "appReloadTimeoutMs": 120000,
  "apps": {
    "qq_main": {
      "app": "snowluma",
      "accountId": "1000000001",
      "tokenEnv": "SNOWLUMA_TOKEN",
      "tools": { "allow": "*", "deny": [] },
      "settings": {
        "url": "ws://127.0.0.1:3001",
        "groups": [123456789],
        "maxStreamBytes": 32000000,
        "features": { "stickers": true, "faces": true, "qzoneShare": true }
      }
    },
    "telegram_main": {
      "app": "telegram",
      "enabled": false,
      "accountId": "1000000002",
      "tokenEnv": "TELEGRAM_BOT_TOKEN",
      "tools": { "allow": "*", "deny": [] },
      "settings": { "receive": "polling", "maxFileBytes": 50000000 }
    },
    "discord_main": {
      "app": "discord",
      "enabled": false,
      "accountId": "1234567890123456789",
      "tokenEnv": "DISCORD_BOT_TOKEN",
      "tools": { "allow": "*", "deny": ["bulkDeleteMessages", "modifyChannel", "createWebhook"] },
      "settings": { "intents": 65025, "allowGuildIds": [] }
    },
    "bili_main": {
      "app": "bilibili",
      "accountId": "2334455",
      "tokenEnv": "BILIBILI_COOKIE",
      "tools": { "allow": "*", "deny": [] },
      "settings": { "requestsPerDay": 120 }
    },
    "bili_alt": {
      "app": "bilibili",
      "accountId": "9988776",
      "tokenEnv": "BILIBILI_ALT_COOKIE",
      "tools": { "allow": "*", "deny": ["like"] },
      "settings": { "requestsPerDay": 60 }
    },
    "drawing": {
      "app": "drawing",
      "enabled": false,
      "tokenEnv": "MODEL_API_KEY",
      "settings": {
        "baseUrl": "https://api.openai.com/v1",
        "model": "REPLACE_WITH_AN_IMAGE_MODEL",
        "timeoutMs": 300000,
        "dir": "data/drawings"
      }
    },
    "gallery": true,
    "web-reader": {
      "app": "web-reader",
      "enabled": true,
      "settings": { "timeoutMs": 15000, "maxBytes": 2000000 }
    },
    "web-search": {
      "app": "web-search",
      "enabled": true,
      "tokenEnv": "DEEPSEEK_API_KEY",
      "settings": {
        "searchUrl": "https://api.deepseek.com/v1/tools/search",
        "timeoutMs": 15000,
        "maxBytes": 2000000
      }
    }
  }
}
```

### Instance keys and strict tool naming

- **Multi-instance apps (`traits.multiInstance: true`):**
  - Instance keys must match `/^[a-z][a-z0-9_]{0,23}$/`, must not contain `__`, must not be `all`, and must explicitly set `"app": "<appId>"` (boolean shorthand is rejected).
  - **Every tool is always namespaced as `<instanceId>__<op>`**, with no single-instance unprefixed exception (so adding a second account later never renames the first account's tools or invalidates working context). Long or non-identifier native operation names fall back deterministically to a 64-character sanitized/SHA-256 form.
  - Examples: `qq_main__send_group_msg`, `qq_main__search_stickers`, `qq_main__view_face`, `qq_main__share_qzone_post`, `qq_main__read_chat_file`, `telegram_main__sendMessage`, `discord_main__createMessage`, `bili_main__read`, `bili_alt__like`, `xhs_main__share`, `music_main__search`, `voice_main__speak`, `searxng_main__search`.
- **Singleton apps (`traits.multiInstance: false`):**
  - The instance key must equal the App ID (`/^[a-z][a-z0-9-]{0,63}$/`), and boolean shorthand (`"gallery": true`) is allowed. Unconfigured singletons declaring `defaultEnabled: true` (`gallery`, `web-reader`, `web-search`) participate automatically with their default settings unless explicitly disabled.
  - Tool names remain unprefixed: `imagen`, `search_drawings`, `view_drawing`, `update_drawing`, `read_webpage`, `search_web`.

### Operation permissions (`tools.allow` and `tools.deny`)

Every instance accepts `tools: { allow, deny }`, using **bare** operation names (without `<instanceId>__`):

- `allow`: `"*"` (default) or an array of permitted bare operation names.
- `deny`: array of denied bare operation names. `deny` always wins over `allow`.
- When an app provides `catalog.json`, `loadConfig()` and `validate` reject unknown operation names offline (for `snowluma`, `read_chat_file`, `search_stickers`, `view_face`, and `share_qzone_post` are also recognized).
- `allow: "*"` includes destructive, administrative, paid, and connection-management operations; narrow `allow` or add operations to `deny` before starting. Tool availability also depends on platform-side account permissions.

### Per-instance credentials (`tokenEnv`)

Set `tokenEnv` on any instance to name the credential key in `credentials.json` or external environment variables (must match `/^[A-Za-z_][A-Za-z0-9_]*$/`). When omitted, account-bound apps default to `traits.account.defaultTokenEnv`. Multiple instances of the same app (such as `bili_main` and `bili_alt`, or two Discord bots) simply point `tokenEnv` at different credential names (for example `DISCORD_MAIN_TOKEN` and `DISCORD_ALT_TOKEN`). Never put secret values in `config.json` or `app.json`.

## Authoring apps with App SDK v3

The public App SDK v3 contract lives in [`src/app-sdk.ts`](../src/app-sdk.ts) and is exported as `qiuyue-digital-life/app-sdk` after `npm run build`. Both built-in apps (`src/apps/*`) and external apps (`apps/<appId>/`) use the same `defineApp` and `AppContext` interface.

### Minimal external app example

Create `apps/clock/app.json` (see [`examples/apps/clock/`](../examples/apps/clock/)):

```json
{
  "id": "clock",
  "apiVersion": 3,
  "name": "Clock",
  "version": "1.0.0",
  "description": "Read the current local date and time in a configured timezone.",
  "category": "utility",
  "defaultEnabled": false,
  "traits": {
    "multiInstance": false,
    "reload": "hot",
    "essential": false
  },
  "defaults": { "timeZone": "Asia/Shanghai" },
  "configSchema": {
    "type": "object",
    "additionalProperties": false,
    "properties": {
      "timeZone": { "type": "string", "title": "Time zone" }
    },
    "required": ["timeZone"]
  }
}
```

And `apps/clock/index.mjs` (a plain default-exported object also works outside the checkout without resolving `qiuyue-digital-life/app-sdk`):

```js
import { defineApp } from 'qiuyue-digital-life/app-sdk';

export default defineApp({
  id: 'clock',
  apiVersion: 3,
  setup(ctx) {
    // Validate configuration during setup; throwing here keeps the running version intact on reload.
    const format = new Intl.DateTimeFormat('zh-CN', {
      timeZone: ctx.settings.timeZone,
      dateStyle: 'full',
      timeStyle: 'long',
    });

    ctx.tool({
      name: 'clock_read',
      description: 'Read the current local date and time.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      readOnly: true,
      review: true,
      execute(_args, call) {
        return call.record('reading', { time: format.format(new Date()) });
      },
    });
  },
});
```

Then enable `"clock": true` (or `{ "app": "clock", "enabled": true, "settings": { "timeZone": "Asia/Shanghai" } }`) under `config.apps` and run `apps reload clock`.

`setup(ctx)` declares tools, catalogs, activities, and hooks **without side effects**. Do not perform network I/O, write files, or start unmanaged timers at module top level or inside `setup(ctx)`: during a hot reload, candidates are prepared while the old instance is still running. Start connections or recovery work inside `ctx.onStart`, periodic work inside `ctx.every`, and ad-hoc tracked jobs inside `ctx.background`; release owned resources in `ctx.onDispose`. Apps run as trusted local Node code with the daemon's privileges; the SDK is not a sandbox.

### `AppContext` reference

| Member | Behavior |
| --- | --- |
| `ctx.appId`, `ctx.instanceId` | The App package ID and this instance's configured key |
| `ctx.account` | Optional `{ platform, accountId }` when `traits.account` is declared and configured |
| `ctx.tokenEnv` | Effective credential environment variable name for this instance (from `config.apps[id].tokenEnv` or `traits.account.defaultTokenEnv`) |
| `ctx.settings` | Manifest `defaults` merged with `config.apps[id].settings`, validated against `configSchema` |
| `ctx.permissions` | Normalized `{ allow, deny }` operator tool permissions for this instance |
| `ctx.directory`, `ctx.dataDirectory` | App package directory and persistent per-instance directory (`<appsDataDirectory>/<instanceId>`) |
| `ctx.signal` | Instance lifetime `AbortSignal`, aborted on reload or shutdown |
| `ctx.credential(name)` | Reads a named credential from environment variables or `credentialsFile`; never log or store its value |
| `ctx.log(level, message)` | Writes an app-labelled trace entry (`'info' \| 'warn' \| 'error'`) |
| `ctx.storage.get(key, fallback?)`, `set(key, value)` | JSON state in SQLite scoped to `app:<instanceId>:*`, preserved across reloads and disables (writes require activation) |
| `ctx.tool(tool)` | Registers a custom tool; bare `name` is auto-namespaced as `<instanceId>__<name>` when `traits.multiInstance` is `true` |
| `ctx.catalog(catalog)` | Registers a complete native operation catalog (`version`, `source?`, `actions`, `frequent?`, `staleActions?`, `endsThoughtActions?`, `promptNotes?`, `execute`, `conversation?`) |
| `ctx.activity(activity)` | Contributes a life-wake activity and optional stable `instructions` (bare tool names are auto-qualified for multi-instance apps) |
| `ctx.promptNote(note)` | Appends a concise platform/protocol note to system instructions while the instance is enabled |
| `ctx.publish(event)` | Publishes an environment event: pass `origin: 'self' \| 'external'` for app-scoped observations (`app:<instanceId>:<kind>`), or omit `origin` on an account-bound instance for canonical platform events (`message`, `notice:*`, `request:*`, etc.) |
| `ctx.observe(events => string[])` | Contributes observation hints alongside incoming events |
| `ctx.images(event => AppEventImage[])` | Supplies lazy-loaded images for observations and `view_event_image` |
| `ctx.media(event => EventMedia[])` | Lists `voice`, `audio`, `video`, or `document` media for native multimodal perception ([ADR-0029](adr/0029-let-a-model-hear-and-watch-what-it-can-and-fold-it-like-an-image.md)) |
| `ctx.display(projector)` | Inert message projection (`event` / `action` or `projectEvent` / `projectAction`) for WebUI and TUI; host sanitizes returned URLs |
| `ctx.recordFormatter(formatter)` | Formats canonical chat record lines for this platform |
| `ctx.encodeMedia(encoder)` | Encodes resolved local media assets (`AppMediaAsset`) into platform upload payloads (e.g. multipart object or `base64://` URI) |
| `ctx.resolveMedia(resolver)` | Expands app-owned media references (such as `drawing:<uuid>` or `voice:<uuid>`) in outgoing parameters while keeping compact refs in receipts |
| `ctx.imageViewer`, `ctx.mediaPreviewUrl`, `ctx.emojiNames`, `ctx.actionCaption`, `ctx.manage` | Optional hooks for folded-image viewers, browser-safe preview URLs, platform emoji names, custom chat-record action captions, and operator-only `apps manage` handlers |
| `ctx.onStart`, `ctx.every`, `ctx.background`, `ctx.onDispose` | Host-managed lifecycle hooks: startup runs once after activation/draining, `every` runs non-overlapping periodic work, `background` tracks async jobs with `AbortSignal`, and `onDispose` awaits cleanup in reverse order |

### Tool execution (`AppTool` and `AppCall`)

An `AppTool` may declare:

- `readOnly: true` (forbids SDK actions) and `review: true` (exposes a `readOnly: true` tool to memory review; tools are unavailable to review by default).
- `defer: true` and `documentation()` to defer seldom-used tools behind `find_tools` ([ADR-0023](adr/0023-load-seldom-used-tools-on-demand.md)). Tools listed by an active `ctx.activity` are never deferred.
- `experienceKind` mapping `call.record(kind, ...)` to the last actual experience timestamp shown in life wakes.
- Dynamic chat-action hooks (only on non-`readOnly` tools): `available(apps)` to gate visibility on active peer instances and permissions, `chatTarget(args, apps)` returning `{ instance, type, id }` for steering and action records, `stale: true` (requires `chatTarget`) to skip when a newer addressed message arrived in that conversation, and `endsThought: true` for terminal social actions.

Inside `execute(args, call)`, `AppCall` provides (valid only during the tool call):

- `call.signal` and `call.reviewing`.
- `call.record(kind, result, options?)`: persists an experience record (`app:<instanceId>:<kind>`) and returns `{ sourceId, result }` so `read_event` and `remember` can cite it after context compaction.
- `await call.attachImages(sourceId, urls)`: downloads and attaches actual images alongside JSON output. Each URL must appear in the payload stored by `call.record` in the same invocation. Host enforces SSRF checks, MIME validation, 5 MB per image, 12 MB total, and `min(limits.maxImages, 20)` images per call; returns `{ attached, failed, omitted }`.
- `call.attachImageData(label, { data, mimeType })`: attaches a local binary image block directly to the tool response without serializing megabytes of base64 into JSON text (used by `gallery`'s `view_drawing` and `snowluma`'s `view_face`).
- `call.action(kind, args, dispatch)`: records an external write before dispatch, enforces the shared hourly action budget and deduplication, and returns `{ outcome: { id, status, result }, reused }`.
- **Cross-instance calls (`call.apps.*`)** — discover and invoke peer app instances with zero built-in/external distinction:
  - `call.apps.list(filter?)` (`{ platform?, appId? }`) → `readonly AppInstanceInfo[]` (`instanceId`, `appId`, `platform?`, `accountId?`)
  - `call.apps.allowed(instanceId, operation)` → `boolean`
  - `call.apps.query(instanceId, operation, args)` → read-only query against a peer instance under operator permissions
  - `call.apps.action(instanceId, operation, args)` → recorded external action against a peer instance
  - `call.apps.perform(kind, args, run, options?)` → records one composite action keyed by stable `args`, lets `run(dispatch, signal)` prepare via queries, and dispatches at most one peer operation (with optional `{ target?: UserChatTarget }`). Used by `bilibili`, `xiaohongshu`, `music`, `voice-tts`, and `snowluma`'s `share_qzone_post`.

### Preserving unknown action outcomes (ADR-0008)

All external writes through `call.action` and `call.apps.*` share the host's action ledger and [ADR-0008](adr/0008-preserve-unknown-action-outcomes.md) semantics:

- Any timeout, cancellation, restart, or unrecognized transport error after dispatch is recorded as **`unknown`** and never retried automatically. Only a confirmed `success` may update local state to reflect an external write.
- To signal a definite pre-dispatch failure (such as invalid arguments, missing local file, or spent local budget before sending a request), throw `ActionNotDispatchedError` (or an `Error` with `dispatched = false`); that attempt records as **`failed`** and does not block retries.
- Native platform apps can throw `NativeApiError` with a structured `response` and `definitelyFailed(action)` method. Because external apps are bundled separately with esbuild, the host classifies both `isActionNotDispatched` and `isNativeApiError` / `definitelyFailed` **structurally** across module realms, defaulting conservatively to `unknown` whenever classification is ambiguous. All six helpers (`ActionNotDispatchedError`, `NativeApiError`, `definitelyFailed`, `isActionNotDispatched`, `isNativeApiError`, `nativeErrorResult`) are exported from `qiuyue-digital-life/app-sdk`.

### Writing a native platform app (`ctx.catalog`)

External chat or platform apps use the same `ctx.catalog` + `ctx.publish` + `ctx.onStart` pattern as built-in `snowluma`, `telegram`, and `discord`:

```js
import { defineApp } from 'qiuyue-digital-life/app-sdk';

export default defineApp({
  id: 'example-chat',
  apiVersion: 3,
  setup(ctx) {
    const client = createClient({
      token: ctx.credential(ctx.tokenEnv ?? 'EXAMPLE_BOT_TOKEN'),
      baseUrl: ctx.settings.apiBaseUrl,
    });

    ctx.catalog({
      version: 'example-api-v1',
      actions: completeCatalog.actions,
      frequent: ['sendMessage', 'getMessages'],
      staleActions: ['sendMessage'],
      endsThoughtActions: ['sendMessage'],
      conversation: (_op, args) =>
        args.channel_id ? { type: 'channel', id: String(args.channel_id) } : undefined,
      execute: (operation, args, signal) => client.call(operation, args, signal),
    });

    ctx.encodeMedia(asset =>
      asset.path ? { file: asset.path, filename: asset.filename, contentType: asset.mimeType } : undefined,
    );

    ctx.onStart(async () => {
      // Verify ctx.account.accountId against the platform before publishing events.
      await client.verifyAccount(ctx.account?.accountId, ctx.signal);
      ctx.background(signal => client.streamEvents(event => ctx.publish(event), signal));
    });

    ctx.onDispose(() => client.close());
  },
});
```

Declare `traits: { multiInstance: true, reload: "restart", essential: true, account: { platform: "example", ... } }` and `catalogFile: "catalog.json"` in `app.json` so offline validation, tool namespacing (`<instanceId>__<op>`), global account uniqueness, and WebUI permissions work out of the box.

### Multimodal media (ADR-0029) and life activities

- **`ctx.media(event => EventMedia[])`:** Lists `voice`, `audio`, `video`, or `document` items in an event, with either `load(maxBytes, signal)` returning bytes or `locate(signal)` returning `{ url, mimeType, headers?, seconds?, bytes? }` (never put credentials in `headers`; resolve expiring URLs inside `locate`). Voice messages arrive automatically with observations up to `limits.maxMedia`; other media is perceived on demand through `view_event_media` within `limits.maxMediaBytes` and `limits.maxMediaSeconds`. Long located videos (such as Bilibili and Xiaohongshu) are range-cut into parts by `ffmpeg` on the daemon's `PATH`, and non-video models receive still frames automatically.
- **`ctx.activity({ activity, tools, instructions?, insertBefore?, currentValue? })`:** Offers an activity at life wakes and appends stable `instructions` to the system prompt while at least one listed tool is available (reviews receive only contributions whose tools are review-allowed). Exact effective instructions participate in working-context identity; bump `contextVersion` in `app.json` for semantic changes not reflected in tool schemas or activity text.

## CLI, hot reload, and control operations

```sh
npm start -- validate --config config.json
npm start -- apps list --config config.json
npm start -- apps status --config config.json
npm start -- apps reload clock --config config.json
npm start -- apps reload all --config config.json
```

- **`validate`**: Offline check of configuration, all enabled built-in and external apps (`settings` against `configSchema`, `accountIdPattern`, `tools.allow`/`deny` against `catalog.json`, global account uniqueness, credentials), models, and budgets without starting connections or executing external code.
- **`apps list`**: Lists every configured, running, disabled, or failed instance with origin (`builtin`/`external`), version, category, `reload` mode, `restartRequired`, `essential`, account binding, pending changes, and errors.
- **`apps status`**: Full manager snapshot including instances, discovered app packages, registry diagnostics, pending `restartRequired` instances, and `lastReload`.
- **`apps reload [instanceId|all]`**: Hot-reloads one `reload: "hot"` instance (or all hot-reloadable instances) between thoughts; exits non-zero if `status === "failed"`. Targeting a `reload: "restart"` instance returns `status: "restart_required"` without interrupting it; `apps reload all` reloads all hot-reloadable instances and lists changed restart-required instances in `skippedRestartRequired`.
- Additional daemon control-socket subcommands (`apps prompts`, `apps notes`, `apps manage <instanceId> <command> [json]`) support WebUI prompt previews and built-in operator maintenance (such as revision-checked gallery `update` and `delete`).

### Hot-reload lifecycle

For `traits.reload: "hot"` apps:

1. **Snapshot & prepare:** External apps are copied into an isolated snapshot under `<appDir>/.qiuyue-cache/<uuid>/` (excluding `node_modules`, `.git`, and `.qiuyue-cache`), refreshing relative imports and deleted files. Settings, manifest compatibility, permissions, account uniqueness, and tool-name conflicts are validated while the running version stays active; any error aborts preparation without disturbing the daemon.
2. **Drain at thought boundary:** New thought, steering, and review dispatch pauses while chat perception continues saving incoming events. In-flight thoughts, reviews, background tasks, and background compaction drain within `appReloadTimeoutMs`.
3. **Atomic swap & credential refresh:** Candidate instances start, bindings swap together, old tool references are revoked, and replacement instances reread credentials from `credentialsFile` / environment variables. A drain timeout or startup failure rolls back cleanly and resumes the previous instance.
4. **Working context:** Changes that keep tool declarations, effective activity instructions, and `contextVersion` unchanged preserve working context; changes to any of those start a fresh working context while retaining memory, events, pursuits, and commitments.
5. **Restarts still required for:** `traits.reload: "restart"` apps (`snowluma`, `telegram`, `discord`), core configuration (persona, system prompt, model, database, `appsDirectory`, `appsDataDirectory`), built-in source rebuilds, or updated npm dependencies inside an external app's `node_modules`.

## Offline migration

`loadConfig()` strictly rejects legacy top-level keys (`adapters`, `plugins`, `extensions`, `web`, `drawing`, `snowluma`) and directs the operator to run `apps migrate --config <path>`. The daemon carries zero legacy compatibility branches.

> [!NOTE]
> Installations still on SQLite database `user_version` 1 must run `npm run dev -- identities migrate --config config.json` first before running `apps migrate`.

### Upgrade procedure

Stop the daemon and management page (including any systemd user service that would restart them), then run:

```sh
npm ci
npm run sync:snowluma                                        # Only if using SnowLuma (QQ)
npm run dev -- apps migrate --dry-run --config config.json   # Preview conversion & validate without writing
npm run dev -- apps migrate --config config.json             # Perform offline migration with backups
npm run build
npm run build:apps                                           # Rebuild optional external apps (bilibili, xiaohongshu, etc.)
npm start -- validate --config config.json
```

If you use optional external apps (`bilibili`, `xiaohongshu`, `music`, `voice-tts`, `searxng`), copy the newly built `output/apps/<id>/` directories into your `appsDirectory` (default `apps/<id>/`; if migration preserved `"plugins"` as `appsDirectory`, update the files there or move them to `apps/` and update `appsDirectory` to `"apps"`). If you had `plugins/discord/`, you can remove it—Discord is now pre-installed in `src/apps/discord/`. Then restart the daemon and management page.

### Safety guarantees

`apps migrate` follows the same cutover discipline as `identities migrate`:

1. **Daemon & lock check:** Refuses to run while the SQLite `daemon` lease is held by a running process or while `<database>.identities.lock` exists; acquires an exclusive lock file (`<database>.apps-migrate.lock`).
2. **Private `0600` backups + integrity check:** Writes `<config>.pre-apps-migration.<timestamp>.bak` and a WAL-inclusive SQLite backup `<database>.pre-apps-migration.<timestamp>.bak` (via `node:sqlite` `backup()`), then verifies `PRAGMA integrity_check` before mutating anything.
3. **Atomic validation & commit:** Runs SQLite updates in a single `BEGIN EXCLUSIVE` transaction, checks `PRAGMA integrity_check`, `PRAGMA foreign_key_check`, and `user_version === 2`, validates the candidate config through `loadConfig()`, and only then commits SQLite and atomically replaces `config.json`.
4. **Idempotent & non-destructive:** Re-running on an already-migrated installation returns `{ "migrated": false }` without creating extra backups. Historical tables (`events`, `memories`, `sources`, `actions`, `person_links`, `tombstones`) and `adapter:<platform>:<accountId>:*` cursors are untouched (`user_version` remains `2`). `working_context` is archived as a historical `context_records` entry and rebuilt cleanly on next startup.

### Exact conversion mapping

| Legacy configuration or data | Migrated target |
| --- | --- |
| `adapters[]` (`driver: "snowluma"`) or legacy top-level `snowluma` | `apps[id]` (`app: "snowluma"`); `url`/`groups`/`maxStreamBytes` move into `settings`; `<id>-qq-stickers`, `<id>-qq-faces`, and `<id>-qzone-share` fold into `settings.features`; `<id>-snowluma-tools` maps to `enabled` |
| `adapters[]` (`driver: "telegram"`) | `apps[id]` (`app: "telegram"`); `url`/`receive`/`maxFileBytes` move into `settings`; `adapter-<id>` maps to `enabled` |
| `plugins.discord` + `extensions.settings.discord` | `apps[settings.instance ?? "discord_main"]` (`app: "discord"`); `accountId` and `tokenEnv` lift to instance top level; `denyTools` converts to `tools.deny` |
| `plugins.<id>` + `extensions.settings.<id>` | Multi-instance external apps map to canonical keys (`bili_main`, `xhs_main`, `music_main`, `voice_main`, `searxng_main`, or `<app>_main`); singletons keep their App ID |
| Top-level `drawing` + `plugins.drawing` / `plugins.gallery` | `apps.drawing` and `apps.gallery` (`drawing.apiKeyEnv` lifts to `apps.drawing.tokenEnv`) |
| Top-level `web` + `plugins["web-reader"]` / `plugins["web-search"]` | `apps["web-reader"]` and `apps["web-search"]` (`web.searchKeyEnv` lifts to `apps["web-search"].tokenEnv`) |
| `extensions.directory` / `dataDirectory` / `reloadTimeoutMs` | `appsDirectory`, `appsDataDirectory`, `appReloadTimeoutMs` (preserves `"plugins"` / `"data/plugins"` with a warning so existing files keep loading until moved) |
| SQLite `settings` keys `plugin:<oldId>:*` | Migrated to `app:<instanceId>:*` (existing `adapter:<platform>:<accountId>:*` cursors preserved unchanged) |

### Upgrading custom external apps from SDK v2 to v3

- Replace `plugin.json` with `app.json` declaring `"apiVersion": 3`, optional `"category"`, and declarative `"traits"`; add `catalog.json` if the app exposes permission-managed operations.
- Update type/SDK imports from `qiuyue-digital-life/plugin-sdk` to `qiuyue-digital-life/app-sdk` and wrap exports with `defineApp(...)`.
- Replace `call.adapters.*` with `call.apps.*` and `ctx.adapter(...)` with `ctx.catalog(...)` + `ctx.publish(...)` + `ctx.onStart(...)`.
- Read per-instance credentials via `ctx.tokenEnv` (falling back to settings/default as needed) instead of hardcoding one env var name.
- If a custom `systemPromptFile` names old unprefixed or `bili_*`/`xhs_*` tool names, update them to the `<instanceId>__<op>` names; migration never rewrites custom code or prompt text.

### Rollback

Stop all processes, retain the migrated files separately, move aside any `-wal` and `-shm` companion files next to the migrated database, and restore the printed `config.json` and SQLite backups together with the previous code and external packages. Never restore only `config.json` while leaving the migrated database in place.

## WebUI management

The standalone management page (`npm start -- webui --config config.json`) manages all built-in and external apps through the unified **Apps** (**应用与账号**) page, replacing both the former Capabilities/Plugins page and the raw `adapters` JSON editor in Configuration:

- **Offline-safe APIs (ADR-0020):** Backed by `GET /api/apps` (all built-in apps, discovered `appsDirectory` packages, configured instances, and live runtime state), `GET /api/apps/:appId/catalog` (unified static catalog reader for both built-in and external apps), and `POST /api/apps/reload`. The WebUI never imports or executes external `index.mjs` code.
- **Category filter & instance cards:** Filter by **All / Chat / Social / Creative / Utility**, inspect each instance's live status, `Hot reload` vs `Restart required` badge, bound account, pending edits, and errors, edit settings through schema-generated forms, and trigger per-instance or all-instance hot reloads.
- **"+ Add Instance" wizard:** Pick any multi-instance app (`snowluma`, `telegram`, `discord`, `bilibili`, `xiaohongshu`, `music`, `voice-tts`, `searxng`, or your own external app), enter an instance ID, optional `accountId`, and `tokenEnv`, and configure settings dynamically from `app.json`'s `configSchema`.
- **Unified multi-platform Tool Permissions panel:** QQ, Telegram, Discord, Bilibili, Xiaohongshu, Music, Voice TTS, SearXNG, and any other app with `catalog.json` share one permission editor with category filter, read-only filter, search, and bulk allow/deny toggles.
- **Automatic credential discovery:** The Models & Credentials page automatically aggregates credential references from `tokenEnv`, `traits.account.defaultTokenEnv`, and `credential: true` schema fields across all configured instances without platform-specific hardcoding.
