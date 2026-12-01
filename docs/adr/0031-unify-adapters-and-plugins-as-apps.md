# Unify platform adapters and plugins as apps

The previous architecture conflated how code is loaded with how platform accounts are configured. Built-in chat transports lived behind a hardcoded `adapters[]` driver allowlist (`snowluma` and `telegram` only) whose `accountId` check required a JavaScript safe integer—rejecting Discord's 64-bit Snowflakes and non-numeric platform identifiers—while external platform transports registered through `ctx.adapter(...)` from `plugins/`, leaving them outside `adapters[]`, single-account by default, and absent from the management page's operation permission grid (which filtered on `driver === 'snowluma'`, leaving even built-in Telegram without unified permission controls). Online-life platforms such as Bilibili, Xiaohongshu, and music services share the same need for multiple accounts, per-instance credentials, and per-operation permissions as chat platforms, yet were forced into a separate `plugins{}` / `extensions{}` tree. Meanwhile, each QQ account fractured into four top-level entries (`snowluma-tools`, `qq-stickers`, `qq-faces`, `qzone-share`), and built-in capabilities (`web`, `drawing`) kept separate top-level configuration sections.

We therefore retire the split between **Platform Adapter** and **Plugin** and unify all platforms and capability packages under a single first-class **`App`** and **`App Instance`** model. This decision evolves and supersedes the adapter/plugin loading, configuration, and SDK split of [ADR-0021](0021-reload-scoped-plugins-between-thoughts.md) and [ADR-0022](0022-expose-complete-native-tools-through-platform-adapters.md), while preserving between-thought hot reload for stateless or reloadable capabilities, complete native catalogs, canonical platform-independent identities, and offline cutover discipline.

## Unified App Model and Zero Privilege Gap

Built-in apps under `src/apps/<appId>/` and operator-installed external apps under `apps/<appId>/` (configured by `appsDirectory`) implement the exact same contract: a static manifest (`app.json`), an optional static operation catalog (`catalog.json`), and an executable `AppDefinition` entrypoint (`index.mjs` for external apps). There is no privilege tier separating built-in and external code. Both share identical configuration syntax, multi-instance instantiation, offline schema and permission validation, credential discovery, cross-instance invocation, and WebUI management.

Seven first-class apps ship pre-installed in `src/apps/`:

- `snowluma` (QQ via SnowLuma), `telegram`, and `discord`—promoting Discord from `packages/discord` into `src/apps/discord/` so it is pre-installed on equal footing with `snowluma` and `telegram` while obeying the exact same `AppDefinition` + `app.json` + `catalog.json` contract.
- `drawing`, `gallery`, `web-reader`, and `web-search`. `gallery` defaults to `apps.drawing.settings.dir` (falling back to `data/drawings`) and may override `settings.dir` explicitly; disabling `drawing` still allows `gallery` to browse, search, and reuse existing works.

Optional external apps (`bilibili`, `xiaohongshu`, `music`, `voice-tts`, `searxng`, built into `output/apps/<id>/` with `index.mjs`, `app.json`, and optional `catalog.json`, as well as any operator-authored package) install into `appsDirectory` and participate on equal terms.

QQ's companion capabilities (`qq-stickers`, `qq-faces`, `qzone-share`) are consolidated into `snowluma` as per-instance feature flags under `settings.features` (`{ stickers, faces, qzoneShare }`) rather than separate top-level entries:

- `stickers`: adds the optional `desc` enhancement on `add_custom_face` ([ADR-0010](0010-expose-native-snowluma-actions.md)), exposes `<instanceId>__search_stickers`, maintains the sticker vector index and anti-repeat recommendations, and annotates chat records.
- `faces`: exposes `<instanceId>__view_face`, resolves system face names, and performs automatic face image lookup.
- `qzoneShare`: exposes `<instanceId>__share_qzone_post` ([ADR-0013](0013-share-qzone-posts-through-qzone-share-service.md)), gated by `get_qzone_share_ark` and message-send permissions.

Each toggle applies only inside its QQ instance without cluttering the top-level app list; disabling a feature preserves existing derived vectors and action receipts.

## Static Offline Contract (`app.json` + `catalog.json`)

Every external app directory contains `app.json` (required, `apiVersion: 3`), an optional `catalog.json` (provided by every multi-operation or permission-managed app), and `index.mjs`. Built-in apps export the exact same manifest and catalog structures so `AppRegistry`, offline `validate`, and the WebUI run a single code path without built-in special cases.

- `app.json` declares static identity, metadata (`name`, `version`, `description`, `category`: `'chat' | 'social' | 'creative' | 'utility'`, `apiVersionLabel`, `contextVersion`, `catalogFile`, `defaultEnabled`), declarative `traits`, `defaults`, and JSON Schema `configSchema`.
- `catalog.json` declares upstream provenance (`source`: `name`, `version`, `license`), the `frequent` operation list for deferred loading ([ADR-0023](0023-load-seldom-used-tools-on-demand.md)), and `actions` (`name`, `category`, `summary`, `readOnly`, `inputSchema`, etc.). SnowLuma continues reading its generated catalog from `.qiuyue-cache/snowluma/` (or `QIUYUE_SNOWLUMA_CATALOG`) so upstream definitions remain outside tracked source and build output ([ADR-0010](0010-expose-native-snowluma-actions.md), [ADR-0022](0022-expose-complete-native-tools-through-platform-adapters.md)).

This preserves [ADR-0020](0020-a-management-page-apart-from-the-daemon.md): the management page (`webui`) and offline `validate` command inspect only static `app.json` and `catalog.json` files to validate `settings`, `accountIdPattern`, `tools.allow`/`tools.deny`, credentials, and working-context identity, and to render the unified Apps page (instance cards, add-instance wizard, unified cross-platform operation permission grid, and aggregated credentials). Neither `webui` nor `validate` ever imports or executes external `index.mjs` code, and `webui` never writes the life database.

## Declarative Traits

Runtime behavior is declared through `traits` in `app.json` rather than inferred from an adapter-versus-plugin class:

- `multiInstance` (`boolean`, default `false`): when `true`, `config.apps` may declare any number of named instances whose keys match `/^[a-z][a-z0-9_]{0,23}$/` (forbidding `__` and reserved `all`). When `false`, the instance key must equal the app ID (`/^[a-z][a-z0-9-]{0,63}$/`) and supports `true`/`false` boolean shorthand.
- `reload` (`'hot' | 'restart'`, default `'hot'`): `'hot'` allows between-thought reload through daemon control operations (`apps reload [instanceId|all]`) using whole-directory source snapshots, side-effect-free preparation, thought and review draining, `AbortSignal` cancellation, cleanup, and retention of the running instance on preparation error or drain timeout ([ADR-0021](0021-reload-scoped-plugins-between-thoughts.md)). `'restart'` marks apps with persistent connections, long-polling, or exclusive update consumption (`snowluma`, `telegram`, `discord`), rejecting hot reload so overlapping consumers cannot compete for or acknowledge each other's updates ([ADR-0022](0022-expose-complete-native-tools-through-platform-adapters.md)).
- `essential` (`boolean`, defaulting to `true` when `traits.account` is declared and `traits.reload === 'restart'`, otherwise `false`; overridable per instance by the operator): when `true`, startup failure aborts daemon boot rather than continuing with a missing primary social account and resetting the working context with a degraded tool set; when `false`, failures stay isolated to that instance.
- `account` (`{ platform, accountIdPattern?, required?, defaultTokenEnv? } | undefined`, default `undefined`): declares external platform account binding across both chat and online-life platforms. `accountIdPattern` validates platform-native string identifiers (including Discord 64-bit Snowflakes and non-numeric handles), and `required: false` supports dual anonymous/authenticated apps such as `bilibili`. Whenever an instance configures `accountId`, the host enforces **global `${platform}:${accountId}` uniqueness** across all configured instances—even across different apps targeting the same platform—and verifies identity on startup. Canonical platform accounts and conversations remain independent of which app implementation accesses them ([ADR-0022](0022-expose-complete-native-tools-through-platform-adapters.md)).

## Strict Tool Namespacing

Tool naming follows a single rule with no single-instance exception:

- Every instance of a `multiInstance: true` app **always** namespaces all of its tools as `<instanceId>__<op>` (applying the 64-character sanitized/hashed fallback for long or non-identifier native names). Even when only one instance is configured, tools remain prefixed so adding a second account later never renames the first instance's tools, invalidates learned practices, or forces an unexpected working-context reset.
- To avoid stuttering names (such as `bili_main__bilibili_read`), non-chat multi-instance apps streamline their bare operation names: `bilibili` (`browse`, `following`, `read`, `history`, `keep`, `like`, `share` → `bili_main__read`, `bili_alt__like`), `xiaohongshu` (`browse`, `read`, `history`, `keep`, `like`, `share` → `xhs_main__share`), `music` (`search`, `read`, `history`, `keep`, `share` → `music_main__search`), `voice-tts` (`speak`, `library`, `send` → `voice_main__speak`), and `searxng` (`search` → `searxng_main__search`).
- Chat platform apps retain complete native operation identifiers under `<instanceId>__<op>` (`qq_main__send_group_msg`, `telegram_main__sendMessage`, `discord_main__createMessage`), and `snowluma`'s consolidated companion tools live in the same namespace (`qq_main__view_face`, `qq_main__search_stickers`, `qq_main__share_qzone_post`).
- Singleton apps (`multiInstance: false`) keep unprefixed tool names (`imagen`, `search_drawings`, `view_drawing`, `update_drawing`, `read_webpage`, `search_web`).

## Unified Configuration and Offline Migration (`apps migrate`)

`config.json` replaces `adapters[]`, `plugins{}`, `extensions{}`, and the top-level `web`, `drawing`, and legacy `snowluma` sections with four unified top-level keys: `appsDirectory` (default `"apps"`), `appsDataDirectory` (default `"data/apps"`, giving each instance an isolated `data/apps/<instanceId>/`), `appReloadTimeoutMs` (default `120000`), and `apps` (mapping each `instanceId` to `{ app, enabled?, essential?, accountId?, tokenEnv?, tools?, settings? }`, or `true`/`false` for singletons).

Following the cutover discipline of [ADR-0022](0022-expose-complete-native-tools-through-platform-adapters.md), `loadConfig()` strictly rejects any configuration containing legacy top-level keys (`adapters`, `plugins`, `extensions`, `web`, `drawing`, `snowluma`) and directs the operator to run `apps migrate --config <path>`. The running daemon carries zero legacy compatibility loading branches.

`apps migrate` performs a safe one-time offline conversion modeled on `identities migrate`:

1. Checks the SQLite `daemon` lease and refuses to run while the daemon is active; acquires an exclusive lock file (`<database>.apps-migrate.lock`).
2. Writes mode `0600` backups of `config.json` and `life.sqlite` (using `node:sqlite` `backup()` including WAL) and runs `PRAGMA integrity_check` before making changes.
3. Translates `adapters[]` (`snowluma` and `telegram`) into `apps[id]`—folding `<id>-qq-stickers`, `<id>-qq-faces`, and `<id>-qzone-share` into `settings.features` and `<id>-snowluma-tools` / `adapter-<id>` into `enabled`—lifts `plugins.discord` and `extensions.settings.discord` (`accountId`, `tokenEnv`, `denyTools` → `tools.deny`) into `apps[instance ?? "discord_main"]`, maps external multi-instance plugins to canonical instance keys (`bili_main`, `xhs_main`, `music_main`, `voice_main`, `searxng_main`) while keeping singletons under their app ID, folds top-level `drawing` and `web` into `apps.drawing`/`apps.gallery`/`apps["web-reader"]`/`apps["web-search"]`, and moves `extensions.*` paths and reload timeout to `appsDirectory`, `appsDataDirectory`, and `appReloadTimeoutMs`.
4. Moves SQLite `settings` keys from `plugin:<oldId>:*` to `app:<instanceId>:*`, preserves `adapter:<platform>:<accountId>:*` cursors unchanged, and archives `working_context` so it rebuilds cleanly on next startup against the updated tool declarations.
5. Validates the candidate configuration through `loadConfig()` and commits the database transaction before atomically replacing `config.json`. Repeated runs are idempotent (`{ migrated: false }`).

Historical SQLite tables (`events`, `memories`, `sources`, `actions`, `person_links`, `tombstones`) require zero rewriting, and SQLite `PRAGMA user_version` stays at `2`.

## App SDK v3 and Cross-Instance Calls (`call.apps.*`)

SDK v2 (`plugin-sdk.ts`) and internal plugin interfaces merge into a single public **App SDK v3** (`src/app-sdk.ts`, exported via `./app-sdk`, `apiVersion: 3`). `AppContext` supplies `appId`, `instanceId`, optional `account`, `settings`, `permissions`, `directory`, per-instance `dataDirectory`, `signal`, `credential()`, `log()`, scoped `storage`, unified capability hooks (`tool`, `catalog`, `activity`, `promptNote`), perception/media/display hooks (`publish`, `observe`, `images`, `media`, `display`, `recordFormatter`, `encodeMedia`, `resolveMedia`), and host-managed lifecycle hooks (`onStart`, `every`, `background`, `onDispose`).

In tool callbacks, `AppCall` replaces `call.adapters.*` with general **`call.apps.*`** (`list(filter?)`, `allowed(instanceId, operation)`, `query`, `action`, `perform`). Online-life and utility apps such as `bilibili`, `xiaohongshu`, `music`, and `voice-tts` discover and invoke peer instances by `platform` or `appId` without distinguishing built-in from external implementations. Cross-realm structured error classification (`isActionNotDispatched`, `isNativeApiError`, `definitelyFailed`) remains enforced at the host boundary so bundled external apps preserve exact [ADR-0008](0008-preserve-unknown-action-outcomes.md) outcome semantics.

## Preserved Architectural Invariants

- **Single unified digital life ([ADR-0001](0001-one-agent-across-group-environments.md))**: Every app and platform account feeds the same Agent, persona, long-term memory, and continuing state.
- **Administrative control boundary ([ADR-0003](0003-separate-runtime-control-from-social-requests.md))**: App configuration, permissions, pause, and reload remain strictly inside the operator's CLI, control socket (`apps list`, `apps status`, `apps reload`, `apps migrate`), and WebUI; incoming events continue to be saved during pause and reload drains.
- **Unknown action outcomes ([ADR-0008](0008-preserve-unknown-action-outcomes.md))**: Every app's external writes and `call.apps.*` dispatches share the action ledger, budgets, and deduplication. Timeouts, cancellations, restarts, or unrecognized transport errors remain `unknown`; only explicit pre-dispatch rejections (`ActionNotDispatchedError` / `dispatched === false`) or confirmed native rejections (`definitelyFailed() === true`) record `failed`.
- **Isolated management process ([ADR-0020](0020-a-management-page-apart-from-the-daemon.md))**: `webui` and offline `validate` never execute external app code and never write the life database.
- **Deferred tool loading and schema hygiene ([ADR-0023](0023-load-seldom-used-tools-on-demand.md))**: Seldom-used operations from any app's `catalog.json` or tool registrations defer uniformly behind `find_tools` and pass through cross-provider JSON Schema sanitization (`src/schema.ts`); deferral never changes operator permissions.
- **Native multimodal perception ([ADR-0029](0029-let-a-model-hear-and-watch-what-it-can-and-fold-it-like-an-image.md))**: `ctx.media`, `ctx.images`, `encodeMedia`, `resolveMedia`, and `view_event_media` are uniformly available across built-in and external apps.

## Relationship to ADR-0021 and ADR-0022

- **Supersedes**: the two-tier loading and configuration split between `adapters[]` and `plugins{}`/`extensions{}`, the hardcoded built-in adapter driver allowlist, external `ctx.adapter(...)` registration, SDK v2 (`call.adapters.*`), and splitting QQ companion features into separate top-level plugin entries.
- **Retains and generalizes**: [ADR-0021](0021-reload-scoped-plugins-between-thoughts.md)'s between-thought source-snapshot hot-reload lifecycle for `traits.reload: 'hot'` apps, and [ADR-0022](0022-expose-complete-native-tools-through-platform-adapters.md)'s complete native catalogs, canonical platform-independent identities, license-isolated SnowLuma catalog storage, restart requirement for persistent connections (`traits.reload: 'restart'`), and clean offline migration cutover.

## Considered and Set Aside

- **Omitting `<instanceId>__` when a `multiInstance: true` app has only one instance**: Adding a second account later would silently rename every tool on the first instance, resetting the working context and invalidating practices referencing tool names. Always prefixing multi-instance tools keeps identifiers stable from the first instance onward.
- **Dual-reading legacy `adapters[]`/`plugins{}` alongside `apps` at runtime**: Maintaining parallel configuration loaders, validation paths, and WebUI editors would double maintenance surface and obscure incomplete migrations. A safe, idempotent offline `apps migrate` with backups and integrity verification keeps runtime code single-path while leaving SQLite history untouched.
- **Keeping `qq-stickers`, `qq-faces`, and `qzone-share` as separate top-level apps**: Each is bound to a specific SnowLuma QQ instance and its native operations; consolidating them under `snowluma`'s `settings.features` removes top-level fragmentation while preserving per-instance toggles and existing data.
- **Leaving Discord external-only**: Keeping Discord outside the pre-installed set would delay proving that the unified contract handles non-integer 64-bit Snowflake IDs, Gateway + REST transport, and static `catalog.json` permissions out of the box alongside `snowluma` and `telegram`.
