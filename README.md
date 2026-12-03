# Qiuyue Digital Life

A digital life with a persistent identity and memory, built with Pi Agent. Unified **Apps** expose native platform APIs and capabilities as tools; one Agent observes QQ, Telegram, or Discord and decides when to participate, act, or stay silent.

English | [简体中文](README.zh.md)

## What it is

A locally hosted digital life with a persistent persona and memory:

- **One soul:** Shares a single identity, memory, and ongoing activity across platforms, group chats, and private chats, keeping a unified persona everywhere.
- **Autonomous socializing:** Treats incoming messages as environmental perceptions, deciding on its own when to chime in, react, send images, or stay silent—and preempts unfinished thoughts when new replies arrive.
- **Grounded growth:** Builds on the operator's core persona through independent reviews, learning group norms, expression habits, and impressions from real interaction evidence without self-reinforcing loops.
- **Personal life:** Carries pursuits across days, spends quiet stretches browsing online feeds, communities, and the web or curating its own drawing gallery, and schedules its own sleep and rest.
- **Unified native apps:** Ships pre-installed apps for QQ (via SnowLuma, with consolidated stickers, system faces, and Qzone sharing), Telegram, Discord, drawing, gallery, and web tools alongside hot-reloadable external apps (`npm run build:apps`)—all sharing one contract, per-instance credentials, and operation permissions.
- **Local control:** Separates social requests from runtime management, with a live TUI and standalone WebUI for status, unified Apps & accounts management, separate thinking/review/compaction models, and provenance-aware memory editing.

## Quick start

The steps below use QQ through the built-in `snowluma` app. For Telegram, pre-installed Discord, multiple accounts, or optional external apps (`npm run build:apps`), see [Apps](docs/apps.md). Existing installations upgrading from legacy configs should follow the [offline migration instructions](docs/apps.md#offline-migration) (`apps migrate`) before starting the new version.

### 1. Prepare the environment

Use the Node.js version in [`.nvmrc`](.nvmrc). Start and log in to [SnowLuma](https://snowluma.github.io/en/docs/sdk) separately, enable its forward OneBot WebSocket service, and prepare credentials for a model that supports image input.

```bash
nvm install
nvm use
npm ci
npm run sync:snowluma
```

### 2. Configure

```bash
cp config.example.json config.json
cp persona.example.md persona.md
install -m 600 credentials.example.json credentials.json
npm run dev -- models openai
```

Replace `openai` with your provider when listing models, then edit:

- **`config.json`:** Set `apps.qq_main.settings.url`, the logged-in QQ account as a decimal string in `apps.qq_main.accountId`, and `model.provider` / `model.id`. Set `personaFile` to `persona.md`. `apps.qq_main.settings.groups` selects groups for history recovery; it can be empty and does not restrict live events. (Enable `apps.telegram_main` or `apps.discord_main` instead if using Telegram or Discord.) `uiLanguage` defaults to `"en"` (set `"zh"` for a Chinese management interface).
- **`persona.md`:** Describe the identity, personality, and initial preferences you want the digital life to have (see [`persona.example.en.md`](persona.example.en.md) for an English template or [`persona.example.md`](persona.example.md) for Chinese).
- **`credentials.json`:** Fill in the values under `credentials`, keeping `version` and `changes`: `MODEL_API_KEY`, `SNOWLUMA_TOKEN` (or `TELEGRAM_BOT_TOKEN` / `DISCORD_BOT_TOKEN` for Telegram / Discord), `DEEPSEEK_API_KEY` for web search, and optionally `WEBUI_TOKEN` for management-page login. External environment variables take precedence; `.env` files are not read.

> The example allows all SnowLuma APIs and sets no limits on model calls or actions. Adjust `apps.qq_main.tools` and `limits` before starting. Autonomous life is off by default.

Optional models, semantic recall, image generation, and autonomous life are covered in the [usage guide](docs/usage.md).

### 3. Start and manage

```bash
npm run dev -- validate --config config.json
npm run build
npm start -- run --config config.json
```

To build optional external apps (`bilibili`, `xiaohongshu`, `music`, `voice-tts`, `searxng`) into `output/apps/<id>/`, run `npm run build:apps` and copy the desired folders into `apps/`.

Validation checks configuration, apps, models, and credentials offline without connecting to platforms or executing external code. In a separate terminal, open either management interface:

```bash
npm start -- tui --config config.json
# Or open the management page:
npm start -- webui --config config.json
```

The management page defaults to `http://127.0.0.1:8848`. Log in with the `WEBUI_TOKEN` value, or the temporary token printed at startup if none is configured. Exiting either interface leaves the daemon running.

Use `npm start -- help` for CLI commands such as `status`, `apps list`, `apps reload`, `pause`, `resume`, and memory management. Core configuration and restart-required chat apps require a daemon restart; see the [usage guide](docs/usage.md) for daily operation.

## How it works

```mermaid
flowchart LR
  QQ["QQ (SnowLuma)"] --> AP["Unified Apps"]
  TG["Telegram Bot API"] --> AP
  DC["Discord Gateway & REST"] --> AP
  EXT["External Apps"] --> AP
  AP --> DB[(SQLite)]
  DB --> RT["Perception and scheduling"]
  RT --> PI["Single Pi Agent"]
  PI -->|Memory and continuing state| DB
  PI --> Tools["Actions and receipts"]
  Tools --> AP
  CLI["Local management"] --> RT
```

The TypeScript service keeps receiving events while the Agent thinks. Built-in and external apps share one contract: multi-instance apps expose permitted operations as `<instanceId>__<operation>` with native parameters unchanged, each instance's `tools` controls permissions, and catalogs remain searchable and readable at runtime.

## Documentation

- [Usage guide](docs/usage.md) — models, credentials, optional capabilities, TUI, WebUI, and gallery.
- [Apps](docs/apps.md) — built-in QQ / Telegram / Discord / creative / web apps, external apps (`npm run build:apps`), permissions, SDK v3, and `apps migrate`.
- [Online life](docs/online-life.md) — optional Bilibili, Xiaohongshu, Music, SearXNG, and Voice TTS setup.
- [Glossary](GLOSSARY.md) · [Architecture decisions](docs/adr/) — domain model and design rationale.
- [Contributing](CONTRIBUTING.md) — issues, pull requests, and local checks. Chinese and English are welcome.

## Acknowledgments and inspiration

Thanks to the following projects and their contributors for the ideas and design references explored in our [research notes](docs/research/):

- [Letta / MemGPT](https://github.com/letta-ai/letta) and [Letta Code](https://github.com/letta-ai/letta-code): external memory, memory consolidation, and context compaction.
- [Koishi](https://github.com/koishijs/koishi): plugin composition and lifecycle, configuration schemas, platform adapters, and testing tools.
- [Pi](https://github.com/earendil-works/pi): the embedded Agent runtime used by this project, tool interfaces, and on-demand skill loading.
- [OpenClaw](https://github.com/openclaw/openclaw): layered memory, saving memories before compaction, and skill organization.
- [Generative Agents](https://arxiv.org/abs/2304.03442): experience-based reflection, memory importance, and continuing plans.
- [Mem0](https://github.com/mem0ai/mem0), [Graphiti](https://github.com/getzep/graphiti), and [Hindsight](https://github.com/vectorize-io/hindsight): memory organization, hybrid retrieval, and associations between experiences.
- [MaiBot](https://github.com/MaiM-with-u/MaiBot) and [AstrBot](https://docs.astrbot.app/use/skills.html): sticker resources, social tool use, and the separation of skills and plugins.
- [Aurabot](https://github.com/aureth-labs/dsh-aurabot-qq) and [qq-bridge](https://github.com/Derpyu520/qq-bridge): conversational expression, proactive participation, online activities, and plugin design.
- [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness): token budgeting, tool-result pruning, and context compaction.

## License

[MIT](LICENSE) for this project's original code. The SnowLuma SDK and locally prepared API catalog retain their [upstream licenses](THIRD_PARTY_NOTICES.md).
