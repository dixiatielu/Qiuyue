# 应用与账号（Apps）

[返回 README](../README.zh.md) · [English](apps.md)

同一个 Agent 跨所有平台共享唯一的人格、长期记忆、跨日追求、持续状态与动作账本（[ADR-0001](adr/0001-one-agent-across-group-environments.md)）。本项目不再将聊天通道与功能扩展拆分为两套独立的“平台适配器（adapter）”与“插件（plugin）”，而是将所有平台和能力包统一为第一公民 **`App`（应用）** 与 **`App Instance`（应用实例）** 模型（[ADR-0031](adr/0031-unify-adapters-and-plugins-as-apps.md)、[术语表](../GLOSSARY.md)）。

`src/apps/<appId>/` 中的内置应用与 `apps/<appId>/`（由 `appsDirectory` 配置）中由运营者安装的外部应用遵循**完全相同的契约**，无任何特权区分：

- **应用（App）：** 由静态清单（`app.json`，`apiVersion: 3`）、可选静态接口目录（`catalog.json`）与可执行 `AppDefinition` 入口（外部应用为 `index.mjs`）组成的自包含平台或能力包。
- **应用实例（App Instance）：** 某个应用的一份具名配置与运行实体（例如 `qq_main`、`telegram_main`、`discord_main`、`bili_main`、`bili_alt` 或 `drawing`）。多实例应用可同时运行多个独立账号或端点，拥有各自独立的工具命名空间与 `data/apps/<instanceId>/` 数据目录；单例应用只有一个键名等于应用 ID 的实例。
- **平台账号（Platform Account）：** 由声明了 `traits.account` 的应用实例承载的外部平台身份。任一已启用实例配置 `accountId` 时，宿主会跨所有已配置实例强制校验**全局 `${platform}:${accountId}` 唯一性**（即使由不同应用实现访问同一平台也同样生效）；规范会话与人物标识均独立于具体应用实现。

运行时行为差异全部通过静态 `traits`（`multiInstance`、`reload`、`essential`、`account`）声明，而非硬编码驱动白名单。

- [内置预装应用](#内置预装应用)
- [可选外部应用](#可选外部应用)
- [静态离线契约与特征声明](#静态离线契约与特征声明)
- [配置、工具命名、权限与凭据](#配置工具命名权限与凭据)
- [使用 App SDK v3 开发应用](#使用-app-sdk-v3-开发应用)
- [命令行、热重载与控制接口](#命令行热重载与控制接口)
- [停机迁移](#offline-migration)
- [管理网页（WebUI）](#管理网页webui)

## 内置预装应用

`src/apps/` 下预装了 7 个第一公民内置应用：

| 应用 ID | 分类 | 多实例 | 重载方式 | 默认启用 | 账号与默认凭据 | 简介 |
| --- | --- | --- | --- | --- | --- | --- |
| `snowluma` | `chat` | 是 | `restart` | 否 | `qq`（`^[1-9][0-9]{4,15}$`），`SNOWLUMA_TOKEN` | 通过官方 `@snowluma/sdk` 2.4.0 WebSocket 接入 QQ，提供完整原生接口目录，并内置整合 `stickers` / `faces` / `qzoneShare` 伴生能力 |
| `telegram` | `chat` | 是 | `restart` | 否 | `telegram`（`^[1-9][0-9]{0,19}$`），`TELEGRAM_BOT_TOKEN` | Telegram Bot API HTTP、multipart 文件上传与可选长轮询（完整覆盖 `@grammyjs/types` 5.0.0 的 187 个 `ApiMethods`） |
| `discord` | `chat` | 是 | `restart` | 否 | `discord`（`^[1-9][0-9]{16,20}$`），`DISCORD_BOT_TOKEN` | 预装 Discord 机器人，接入 Gateway v10 与 REST API v10（64 位 Snowflake `accountId`，44 个原生 REST 操作） |
| `drawing` | `creative` | 否 | `hot` | 否 | —（`MODEL_API_KEY`） | 基于 OpenAI 兼容接口的异步文生图与参考图编辑（`imagen`） |
| `gallery` | `creative` | 否 | `hot` | 是 | — | 持久化作品库（`search_drawings`、`view_drawing`、`update_drawing`）、语义/关键词检索与 `drawing:<uuid>` 媒体解析 |
| `web-reader` | `utility` | 否 | `hot` | 是 | — | 带 SSRF 防护的公开网页正文 Markdown 提取（`read_webpage`），支持 `offset` 分页与正文配图提取 |
| `web-search` | `utility` | 否 | `hot` | 是 | —（`DEEPSEEK_API_KEY`） | 基于可配置搜索端点的公开联网检索（`search_web`） |

### `snowluma`（QQ）

通过官方 `@snowluma/sdk` 2.4.0 WebSocket 客户端连接 QQ 账号（流式接口受 `settings.maxStreamBytes` 限制，默认 `32000000`）。

- **目录来源：** 使用本地准备的 212 个规范操作目录，固定对齐 SnowLuma 提交 `e44e4ced17c5911b9aa9db449ba29f2d9e567d2a`（19 个高频操作预先声明，其余按 [ADR-0023](adr/0023-load-seldom-used-tools-on-demand.md) 通过 `find_tools` 按需加载）。`npm ci` 只安装 `@snowluma/sdk`，不会启动 SnowLuma 服务端。执行 `npm run sync:snowluma` 在本地生成 `.qiuyue-cache/snowluma/`（或通过 `QIUYUE_SNOWLUMA_CATALOG` 指向现成目录文件）。未启用任何 `snowluma` 实例的配置既不需要运行 SnowLuma 服务，也不需要该目录缓存。许可说明见[第三方许可](../THIRD_PARTY_NOTICES.md)。
- **设置项（`settings`）：** `url`（`ws://` 或 `wss://`，默认 `"ws://127.0.0.1:3001"`）、`groups`（断线重连后补查历史的群号列表，不限制实时推送感知）、`maxStreamBytes`（默认 `32000000`）、`requestTimeoutMs`（默认 `20000`）、`reconnect`（默认 `true`）、`maxMediaBytes`（默认 `12000000`）与 `features`。
- **聊天文本文件：** 提供只读、复盘可用的 `<instanceId>__read_chat_file`，按需读取上限 256 KB 的 UTF-8 纯文本与代码附件。
- **整合伴生能力（`settings.features`）：** QQ 伴生功能直接内聚在每个 `snowluma` 实例下，不再拆分为顶层条目：

```json
"features": {
  "stickers": true,
  "faces": true,
  "qzoneShare": true
}
```

| 开关 | 默认值 | 实例内行为 |
| --- | --- | --- |
| `stickers` | `true` | 为 `add_custom_face` 增加可选 `desc`（同时需要启用 `modify_custom_face`），提供复盘可用的 `<instanceId>__search_stickers`，维护按账号隔离的表情向量索引与防复读推荐（`embedding.stickerThreshold` / `stickerLimit`），并在聊天记录中附注表情说明。关闭后保留已有回执与 `sticker_vectors`。 |
| `faces` | `true` | 提供复盘可用的 `<instanceId>__view_face`，解析系统表情名称，并在未缓存时自动通过 `fetch_sys_faces` 补查表情图片。关闭后保留已缓存名称，原生贴表情工具不受影响。 |
| `qzoneShare` | `true` | 提供 `<instanceId>__share_qzone_post`（[ADR-0013](adr/0013-share-qzone-posts-through-qzone-share-service.md)），同时受 `get_qzone_share_ark` 与目标会话发消息权限（`send_group_msg` 或 `send_private_msg`）门控。 |

### `telegram`

通过 HTTP、multipart 上传与可选长轮询接入 Telegram Bot，完整暴露由 MIT 许可 `@grammyjs/types` 5.0.0 生成的全部 187 个 `ApiMethods`（`src/apps/telegram/catalog.json`，可通过 `npm run sync:telegram` 重新生成）。

- **设置项：** `url`（默认 `"https://api.telegram.org"`）、`receive`（`"polling"` 或 `"manual"`，默认 `"polling"`）、`maxFileBytes`（默认 `50000000`）及可选 `pollTimeoutSeconds`（`0`–`60`，默认 `30`）。
- **媒体与上传：** 原生字符串可直接使用 file ID、URL 或 `attach://` 引用；接受 `InputFile` 的参数支持 `{ "file": "/absolute/path/picture.png", "filename": "picture.png", "contentType": "image/png" }` 本地上传（含 `media` 数组内），且永久 `drawing:<uuid>` 引用会自动解析为 multipart 上传，同时在动作账本中保留简短 ID。下载收到的照片、图片文档、贴纸缩略图、语音、音频、视频或 PDF 需要启用 `getFile` 权限；含 bot token 的下载地址不会离开应用内部。
- **轮询与 Webhook：** 长轮询在推进已保存 offset 前先持久化每条更新，并订阅目录声明的全部更新类型。`getUpdates`、`setWebhook`、`deleteWebhook`、`close` 与 `logOut` 与轮询串行化执行；已存在 webhook 时会暂停轮询直至调用 `deleteWebhook`；`receive: "manual"` 由显式 `getUpdates` 拉取；调用 `close` 或 `logOut` 后停止拉取直至常驻进程重启。
- **精简声明：** Telegram 工具声明默认省略重复参数长文以节省上下文；调用 `find_tools({"names":["telegram_main__sendMessage"]})` 可读取完整参数说明。

### `discord`

预装于 `src/apps/discord/`，与 `snowluma`、`telegram` 处于同等地位，使用 Node 24 内置 `fetch` 与 `WebSocket` 接入 Discord Gateway v10 与 REST API v10。

- **账号身份：** 接受 Discord 64 位 Snowflake `accountId` 字符串（`^[1-9][0-9]{16,20}$`），并在启动时通过 `GET /users/@me` 与 Gateway `READY` 双重核验机器人身份后才开放工具调用与事件接收。
- **接口目录：** 暴露 44 个原生 Discord REST API v10 操作（`src/apps/discord/catalog.json`，MIT）。16 个高频操作（`createMessage`、`getChannelMessages`、`getChannelMessage`、`editMessage`、`deleteMessage`、`createReaction`、`deleteOwnReaction`、`getReactions`、`triggerTypingIndicator`、`getChannel`、`getUser`、`getCurrentUser`、`getGuild`、`getGuildChannels`、`createDm`、`createThreadFromMessage`）预先声明，其余子区、置顶、服务器、成员、表情、贴纸、身份组与 Webhook 操作通过 `find_tools` 按需加载（[ADR-0023](adr/0023-load-seldom-used-tools-on-demand.md)）。
- **设置项：** `apiBaseUrl`（默认 `"https://discord.com/api/v10"`）、`gatewayUrl`（默认 `"wss://gateway.discord.gg/?v=10&encoding=json"`）、`intents`（`0`–`131071`，默认 `65025`，覆盖服务器、消息、反应、输入状态与 `MESSAGE_CONTENT`）、`allowGuildIds`（可选服务器 Snowflake 白名单；留空感知全部服务器，私信始终感知）与 `maxFileBytes`（默认 `25000000`）。
- **事件与媒体：** 处理 `MESSAGE_CREATE`/`UPDATE`/`DELETE`、反应（`ambient`）与 `TYPING_START`（`ambient` + `ephemeral`）；支持含 `files: ["drawing:<uuid>"]` 的 multipart 附件上传、WebUI/TUI 展示投影，以及通过 `ctx.images` 与 `ctx.media` 感知 Discord CDN 图片、音频、视频与 PDF。

### `drawing`、`gallery`、`web-reader` 与 `web-search`

这四个内置应用均为可热重载单例（`multiInstance: false`、`reload: "hot"`）：

- **`drawing`**（`defaultEnabled: false`）：提供 `imagen` 异步文生图（`/images/generations`）与参考图编辑/再创作（`/images/edits`，最多 5 张来自作品库或事件的参考图，支持可选 `aspect_ratio`/`size` 与 `transparent_background`）。使用 `tokenEnv`（默认 `MODEL_API_KEY`，可选回退 `settings.apiKeyEnv`）与 `settings`：`baseUrl`、`model`、`timeoutMs`（默认 `300000`）、`dir`（默认 `"data/drawings"`）。完成或失败的任务作为自源 `drawing` 事件进入队列，即使停用作品库工具也会写入作品目录。
- **`gallery`**（`defaultEnabled: true`）：提供 `search_drawings`（只读、复盘可用）、`view_drawing`（只读、复盘可用，通过 `call.attachImageData` 直接附带本地图片字节）与 `update_drawing`（含 `reference: true` 角色/画风参考锚点标记），同时注册 `resolveMedia` / `mediaPreviewUrl` / `imageViewer` 解析永久 `drawing:<uuid>` 引用及带版本校验的运营管理操作（`update`、`delete`）。省略 `apps.gallery.settings.dir` 时，**`gallery` 自动继承 `apps.drawing.settings.dir`**（缺省回退 `data/drawings`）；停用 `drawing` 后仍可正常浏览、检索、查看和复用既有作品。
- **`web-reader`**（`defaultEnabled: true`）：提供只读 `read_webpage`，经 SSRF 防护的 `publicFetch` 与 `@mozilla/readability` + `linkedom` + `turndown` 提取干净 Markdown，支持 `offset` 分页、纯文本/JSON 直读及可供 `view_event_image` 查看的去重正文图片 URL。设置项：`timeoutMs`（默认 `15000`）、`maxBytes`（默认 `2000000`）。
- **`web-search`**（`defaultEnabled: true`）：提供只读 `search_web`，请求 `settings.searchUrl`（默认 `"https://api.deepseek.com/v1/tools/search"`），`timeoutMs`（`15000`）、`maxBytes`（`2000000`），凭据名由 `tokenEnv` 指定（默认 `DEEPSEEK_API_KEY`，可选回退 `settings.searchKeyEnv`）。未配置凭据时工具仍保持可见并在调用时返回缺省提示，`validate` 会在启用状态下给出警告。

### 规范会话与人物标识

平台标识符一律使用字符串而非 JavaScript 整数。规范会话引用示例：

- `qq:1000000001:group:1000000004`
- `telegram:1000000002:private:1000000003`
- `telegram:1000000002:thread:-100123%2F17`
- `discord:1234567890123456789:channel:987654321098765432`

会话身份包含平台账号而不绑定具体应用实现名。个人发展作用域采用 `conversation:<规范会话引用>`、`person:<platform>:user:<id>` 与 `global`。禁止将已有实例 ID 改绑到其他账号；更换同一平台的接入应用时，保留原数据库、`accountId` 与 `instanceId` 即可延续同一社交关系。

## 可选外部应用

`packages/` 下提供 5 个官方可选外部应用，全部面向 SDK `apiVersion: 3`，默认关闭（`defaultEnabled: false`），声明 `multiInstance: true` 与 `reload: "hot"`，并附带静态 `app.json` 与 `catalog.json`：

| 应用 ID | 分类 | 账号 / 默认凭据 | Bare 操作名（运行时为 `<instanceId>__<op>`） |
| --- | --- | --- | --- |
| `bilibili` | `social` | `bilibili`（可选 `accountId`），`BILIBILI_COOKIE` | `browse`、`following`、`read`、`history`、`keep`、`like`、`share`（如 `bili_main__read`、`bili_alt__like`） |
| `xiaohongshu` | `social` | `xiaohongshu`（可选 `accountId`），`XIAOHONGSHU_TOKEN` | `browse`、`read`、`history`、`keep`、`like`、`share`（如 `xhs_main__read`、`xhs_main__share`） |
| `music` | `social` | —（自建网易云接口可选 `MUSIC_API_TOKEN`） | `search`、`read`、`history`、`keep`、`share`（如 `music_main__search`） |
| `voice-tts` | `creative` | —（`VOICE_TTS_API_KEY`） | `speak`、`library`、`send`（如 `voice_main__speak`） |
| `searxng` | `utility` | —（`SEARXNG_API_KEY`） | `search`（如 `searxng_main__search`） |

使用 `npm run build:apps` 构建全部或指定包：

```sh
npm run build:apps
# 或只构建指定应用：
npm run build:apps -- bilibili xiaohongshu music voice-tts searxng
```

`packages/build.mjs` 会校验每个包的 `app.json`（`apiVersion: 3`）与 `catalog.json`，使用 esbuild 将 `index.ts` 打包为 Node 24 ESM 模块，输出到 `output/apps/<id>/`：

- `index.mjs` — 自包含 ES 模块入口
- `app.json` — 静态清单与特征声明
- `catalog.json` — 供离线校验与 WebUI 权限面板读取的静态操作目录

安装外部应用时，将 `output/apps/<id>/` 复制到 `appsDirectory`（默认为 `config.json` 旁的 `apps/<id>/`），在 `config.apps` 中添加实例（或在 WebUI「应用与账号 → + 添加实例」创建），再执行 `apps reload <instanceId>`：

```sh
mkdir -p apps
cp -R output/apps/bilibili apps/
```

五个外部应用的详细配置、多账号示例、视频分段观看与运行行为见[外部线上生活](online-life.zh.md)。

## 静态离线契约与特征声明

`apps/<appId>/` 下的每个外部应用目录包含：

1. `app.json`（**必需**，`apiVersion: 3`）—— 静态元数据、`traits`、`defaults` 与 `configSchema`。
2. `catalog.json`（可选，也可通过 `catalogFile` 指定包内相对路径）—— 静态操作列表、`frequent` 列表与来源信息。
3. `index.mjs`（或 ES 模块 `index.js`）—— 可执行入口，**仅由常驻进程加载**。

内置应用导出完全一致的清单与目录结构，使 `AppRegistry`、离线 `validate` 与独立 `webui` 进程共用同一套代码路径而无需内置特判。遵循 [ADR-0020](adr/0020-a-management-page-apart-from-the-daemon.md)，**`validate` 与 `webui` 只读取静态 JSON 清单和目录，永不 import 或执行外部应用代码**，且 `webui` 永不写入生命数据库。

### `app.json`（`apiVersion: 3`）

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

`app.json` 校验规则：

- `id` 必须与目录名一致，匹配 `/^[a-z][a-z0-9-]{0,63}$/` 且不能为 `all`；外部应用不得遮蔽内置应用 ID。
- `apiVersion` 必须为 `3`。
- `category` 取值为 `"chat"`、`"social"`、`"creative"` 或 `"utility"`。
- `catalogFile` 若设置，必须是应用目录内的安全相对路径（禁止 `..`、前导 `/`、反斜杠或符号链接）。
- `configSchema.properties` 中标注 `"credential": true` 的顶层字符串属性声明凭据**环境变量/键名**（绝不填密钥明文），供凭据自动发现与脱敏使用。
- 加载时以静态 `app.json` 为准：若可执行模块同时声明了清单字段或 `traits`，必须与 `app.json` 一致。

### 声明式特征（`traits`）

| 特征 | 类型 | 默认值 | 运行时语义 |
| --- | --- | --- | --- |
| `multiInstance` | `boolean` | `false` | 为 `true` 时，`config.apps` 可声明任意数量具名实例，且**所有工具强制命名为 `<instanceId>__<op>`**；为 `false` 时，实例键名必须等于应用 ID，工具名不加前缀。 |
| `reload` | `'hot' \| 'restart'` | `'hot'` | `'hot'` 允许通过 `apps reload` 在思考间隙热重载（[ADR-0021](adr/0021-reload-scoped-plugins-between-thoughts.md)）；`'restart'` 标记持有持久连接、长轮询或独占消费流的应用（`snowluma`、`telegram`、`discord`），拒绝热重载以避免新旧实例争抢事件流。 |
| `essential` | `boolean` | 声明 `account` 且 `reload === 'restart'` 时默认 `true`，否则 `false` | 为 `true` 时，实例启动失败会干净中止常驻进程启动，避免在缺失主社交账号的情况下继续运行并意外重置工作上下文；为 `false` 时，启动错误隔离在该实例内。可在 `config.json` 按实例覆写 `essential`。 |
| `account` | `{ platform, accountIdPattern?, required?, defaultTokenEnv? }` | `undefined` | 将实例绑定到外部平台身份。`required` 默认 `true`（`bilibili`、`xiaohongshu` 等支持匿名/登录双模的应用设为 `false`）。已启用实例填写 `accountId` 时，`${platform}:${accountId}` 全局必须唯一。 |

### `catalog.json`

包含多个操作或需要精细权限管理的应用在 `app.json` 旁附带 `catalog.json`：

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

- `source` 记录上游来源信息（`name`、`version`，可选 `license` 与 `url`）。
- `frequent` 列出预先声明的 bare 操作名；其余操作在支持的模型上按需后置到 `find_tools`（[ADR-0023](adr/0023-load-seldom-used-tools-on-demand.md)）。
- `actions` 声明每个操作的 `name`、`readOnly`、`inputSchema`（`type: "object"`），以及可选 `category`、`summary`、`stream`、`invariants`、`returns`、`returnsSchema` 与 `examples`。
- 离线 `validate` 与 WebUI「接口权限」面板均直接读取 `catalog.json`，无需执行应用代码。

## 配置、工具命名、权限与凭据

`config.json` 中的四个顶层键统一管理所有内置与外部应用：

- `appsDirectory`（默认 `"apps"`）：存放外部 `apps/<appId>/` 应用包的目录，相对 `config.json` 解析。
- `appsDataDirectory`（默认 `"data/apps"`）：各实例持久化文件目录的根路径（`data/apps/<instanceId>/`）。
- `appReloadTimeoutMs`（默认 `120000`，范围 `100`–`900000`）：热重载时等待在途思考、复盘和后台任务排空的最长毫秒数。
- `apps`：将每个 `instanceId` 映射为 `{ app?, enabled?, essential?, accountId?, tokenEnv?, tools?, settings? }`（单例应用也可简写为 `true`/`false`）。

同时组合内置聊天应用、多账号外部应用与内置单例应用的完整配置示例：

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

### 实例键名与严格工具命名

- **多实例应用（`traits.multiInstance: true`）：**
  - 实例键名须匹配 `/^[a-z][a-z0-9_]{0,23}$/`，不得包含 `__`、不得为 `all`，且必须显式填写 `"app": "<appId>"`（拒绝布尔简写）。
  - **所有工具一律命名为 `<instanceId>__<op>`**，不存在单实例省略前缀的特例（因此日后增加第二个账号绝不会重命名第一个账号的工具或使工作上下文失效）。超长或含非标识符字符的原生操作名会确定性回退为 64 字符清洗/SHA-256 名称。
  - 示例：`qq_main__send_group_msg`、`qq_main__search_stickers`、`qq_main__view_face`、`qq_main__share_qzone_post`、`qq_main__read_chat_file`、`telegram_main__sendMessage`、`discord_main__createMessage`、`bili_main__read`、`bili_alt__like`、`xhs_main__share`、`music_main__search`、`voice_main__speak`、`searxng_main__search`。
- **单例应用（`traits.multiInstance: false`）：**
  - 实例键名必须等于应用 ID（`/^[a-z][a-z0-9-]{0,63}$/`），支持布尔简写（`"gallery": true`）。声明 `defaultEnabled: true` 的单例（`gallery`、`web-reader`、`web-search`）在未显式停用时自动按默认设置启用。
  - 工具名不加前缀：`imagen`、`search_drawings`、`view_drawing`、`update_drawing`、`read_webpage`、`search_web`。

### 操作权限（`tools.allow` 与 `tools.deny`）

每个实例均接受 `tools: { allow, deny }`，填写不带 `<instanceId>__` 前缀的 **bare 操作名**：

- `allow`：`default` 为 `"*"` 或允许的 bare 操作名数组。
- `deny`：拒绝的 bare 操作名数组，`deny` 始终优先于 `allow`。
- 应用提供 `catalog.json` 时，`loadConfig()` 与 `validate` 会离线拦截未知操作名（对于 `snowluma`，同时识别伴生操作 `read_chat_file`、`search_stickers`、`view_face` 与 `share_qzone_post`）。
- `allow: "*"` 包含删除、管理、付费及连接控制类接口，启动前请按需收窄 `allow` 或加入 `deny`。接口实际是否可用还取决于平台侧账号权限。

### 按实例隔离凭据（`tokenEnv`）

在任意实例上设置 `tokenEnv` 指定 `credentials.json` 或外部环境变量中的凭据键名（须匹配 `/^[A-Za-z_][A-Za-z0-9_]*$/`）。省略时，绑定账号的应用默认使用 `traits.account.defaultTokenEnv`。同一应用的多个实例（如 `bili_main` 与 `bili_alt`、或两个 Discord 机器人）只需将 `tokenEnv` 指向不同凭据名（如 `DISCORD_MAIN_TOKEN` 与 `DISCORD_ALT_TOKEN`）。切勿将密钥明文写入 `config.json` 或 `app.json`。

## 使用 App SDK v3 开发应用

公共 App SDK v3 契约定义在 [`src/app-sdk.ts`](../src/app-sdk.ts)，执行 `npm run build` 后导出为 `qiuyue-digital-life/app-sdk`。内置应用（`src/apps/*`）与外部应用（`apps/<appId>/`）使用完全相同的 `defineApp` 与 `AppContext` 接口。

### 最小外部应用示例

创建 `apps/clock/app.json`（参见 [`examples/apps/clock/`](../examples/apps/clock/)）：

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

以及 `apps/clock/index.mjs`（在仓库外也可直接默认导出普通对象，无需依赖 `qiuyue-digital-life/app-sdk`）：

```js
import { defineApp } from 'qiuyue-digital-life/app-sdk';

export default defineApp({
  id: 'clock',
  apiVersion: 3,
  setup(ctx) {
    // 在 setup 阶段校验配置；此处抛错会在热重载时保留旧运行实例不受影响。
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

随后在 `config.apps` 中启用 `"clock": true`（或 `{ "app": "clock", "enabled": true, "settings": { "timeZone": "Asia/Shanghai" } }`），执行 `apps reload clock`。

`setup(ctx)` 只声明工具、接口目录、生活活动与钩子，**不得产生外部副作用**。请勿在模块顶层或 `setup(ctx)` 内发起网络请求、写文件或启动不受管定时器：热重载准备候选实例时，旧实例仍在运行。连接建立与恢复请放在 `ctx.onStart`，周期任务放在 `ctx.every`，异步受管任务放在 `ctx.background`，资源释放放在 `ctx.onDispose`。应用以受信任本地 Node 代码身份运行并共享常驻进程权限，SDK 不是安全沙箱。

### `AppContext` 参考

| 成员 | 行为 |
| --- | --- |
| `ctx.appId`、`ctx.instanceId` | 应用包 ID 与当前实例在配置中的键名 |
| `ctx.account` | 声明并配置了 `traits.account` 时的 `{ platform, accountId }` |
| `ctx.tokenEnv` | 当前实例生效的凭据名（取自 `config.apps[id].tokenEnv` 或 `traits.account.defaultTokenEnv`） |
| `ctx.settings` | 清单 `defaults` 与 `config.apps[id].settings` 合并并通过 `configSchema` 校验后的设置对象 |
| `ctx.permissions` | 当前实例规范化后的 `{ allow, deny }` 操作权限 |
| `ctx.directory`、`ctx.dataDirectory` | 应用包目录与实例专属持久化目录（`<appsDataDirectory>/<instanceId>`） |
| `ctx.signal` | 实例生命周期 `AbortSignal`，重载或停机时触发中止 |
| `ctx.credential(name)` | 按优先级从环境变量或 `credentialsFile` 读取具名凭据；切勿打印或持久化其明文 |
| `ctx.log(level, message)` | 写入带应用标识的运行追踪日志（`'info' \| 'warn' \| 'error'`） |
| `ctx.storage.get(key, fallback?)`、`set(key, value)` | 作用域隔离在 `app:<instanceId>:*` 的 SQLite JSON 状态，跨重载与停用保留（写入需在激活后进行） |
| `ctx.tool(tool)` | 注册自定义工具；`traits.multiInstance` 为 `true` 时，bare `name` 自动加上 `<instanceId>__` 前缀 |
| `ctx.catalog(catalog)` | 注册完整原生操作目录（`version`、`source?`、`actions`、`frequent?`、`staleActions?`、`endsThoughtActions?`、`promptNotes?`、`execute`、`conversation?`） |
| `ctx.activity(activity)` | 注册生活唤醒活动与可选稳定指令 `instructions`（多实例应用中的 bare 工具名会自动补齐实例前缀） |
| `ctx.promptNote(note)` | 实例启用期间向系统提示词追加简短平台/协议说明 |
| `ctx.publish(event)` | 发布环境事件：传入 `origin: 'self' \| 'external'` 生成应用作用域观察（`app:<instanceId>:<kind>`），或在绑定账号的实例上省略 `origin` 发布规范平台事件（`message`、`notice:*`、`request:*` 等） |
| `ctx.observe(events => string[])` | 随新观察事件注入提示行 |
| `ctx.images(event => AppEventImage[])` | 为观察与 `view_event_image` 提供按需加载图片 |
| `ctx.media(event => EventMedia[])` | 为原生多模态感知列出 `voice`、`audio`、`video` 或 `document` 媒体（[ADR-0029](adr/0029-let-a-model-hear-and-watch-what-it-can-and-fold-it-like-an-image.md)） |
| `ctx.display(projector)` | 为 WebUI 与 TUI 提供纯数据消息投影，宿主会对返回的 URL 执行安全清洗 |
| `ctx.recordFormatter(formatter)` | 格式化该平台的规范聊天记录行 |
| `ctx.encodeMedia(encoder)` | 将解析后的本地媒体资产（`AppMediaAsset`）编码为平台上传载荷（如 multipart 对象或 `base64://` URI） |
| `ctx.resolveMedia(resolver)` | 在外发参数中展开应用自有的媒体引用（如 `drawing:<uuid>` 或 `voice:<uuid>`），同时在动作回执中保留简短引用 |
| `ctx.imageViewer`、`ctx.mediaPreviewUrl`、`ctx.emojiNames`、`ctx.actionCaption`、`ctx.manage` | 折叠图片查看器、浏览器预览地址、平台表情名称、聊天记录动作摘要及仅限运营者调用的 `apps manage` 维护钩子 |
| `ctx.onStart`、`ctx.every`、`ctx.background`、`ctx.onDispose` | 宿主托管生命周期钩子：激活排空后执行一次 `onStart`、`every` 执行不重叠周期任务、`background` 跟踪带 `AbortSignal` 的异步任务、`onDispose` 按逆序等待清理完成 |

### 工具执行（`AppTool` 与 `AppCall`）

`AppTool` 可声明：

- `readOnly: true`（禁止执行写入动作）与 `review: true`（允许记忆复盘调用该只读工具；工具默认不对复盘开放）。
- `defer: true` 与 `documentation()`：将低频工具后置到 `find_tools` 按需加载（[ADR-0023](adr/0023-load-seldom-used-tools-on-demand.md)）。处于活动状态的 `ctx.activity` 所列出的工具永不后置。
- `experienceKind`：将 `call.record(kind, ...)` 关联到生活唤醒展示的最近实际执行时间。
- 聊天动作动态钩子（仅限非 `readOnly` 工具）：`available(apps)` 按对端实例与权限动态控制可见性、`chatTarget(args, apps)` 返回 `{ instance, type, id }` 用于抢占转向与动作归属、`stale: true`（需配合 `chatTarget`）在目标会话收到新点名消息时跳过过期发送、`endsThought: true` 在社交动作成功后结束当轮思考。

在 `execute(args, call)` 内，`AppCall`（仅在当次调用期间有效）提供：

- `call.signal` 与 `call.reviewing`。
- `call.record(kind, result, options?)`：持久化经历记录（`app:<instanceId>:<kind>`）并返回 `{ sourceId, result }`，供上下文压缩后通过 `read_event` 读取或在 `remember` 中引用。
- `await call.attachImages(sourceId, urls)`：随 JSON 结果一并下载并附上图片块；每个 URL 必须出现在同次调用 `call.record` 保存的载荷中。宿主强制执行 SSRF 检查、MIME 校验、单图 5 MB、总计 12 MB 及单次最多 `min(limits.maxImages, 20)` 张限制，返回 `{ attached, failed, omitted }`。
- `call.attachImageData(label, { data, mimeType })`：直接向工具结果附加本地二进制图片块，无需将数 MB Base64 序列化进 JSON 文本（供 `gallery` 的 `view_drawing` 与 `snowluma` 的 `view_face` 使用）。
- `call.action(kind, args, dispatch)`：在发出外部写操作前先写入动作账本，统一执行每小时动作限额与去重，返回 `{ outcome: { id, status, result }, reused }`。
- **跨实例调用（`call.apps.*`）**—— 零内置/外部区分地发现并调用对端实例：
  - `call.apps.list(filter?)`（`{ platform?, appId? }`）→ `readonly AppInstanceInfo[]`（`instanceId`、`appId`、`platform?`、`accountId?`）
  - `call.apps.allowed(instanceId, operation)` → `boolean`
  - `call.apps.query(instanceId, operation, args)` → 在运营者权限下调用对端只读查询
  - `call.apps.action(instanceId, operation, args)` → 调用对端写操作并记入动作账本
  - `call.apps.perform(kind, args, run, options?)` → 以稳定 `args` 记录单条组合动作，允许 `run(dispatch, signal)` 先执行查询准备并最多派发一次对端写操作（可选 `{ target?: UserChatTarget }`）。由 `bilibili`、`xiaohongshu`、`music`、`voice-tts` 及 `snowluma` 的 `share_qzone_post` 共用。

### 保留未知动作结果（ADR-0008）

所有经由 `call.action` 与 `call.apps.*` 发出的外部写操作共享宿主动作账本与 [ADR-0008](adr/0008-preserve-unknown-action-outcomes.md) 语义：

- 请求派发后的超时、取消、重启或无法识别的传输错误一律记为 **`unknown`**，绝不自动重发；只有确认 `success` 后才能据此更新本地远端状态缓存。
- 若请求尚未派发即确定失败（如参数非法、本地文件缺失或本地配额耗尽），抛出 `ActionNotDispatchedError`（或携带 `dispatched = false` 的 `Error`），该次尝试记为 **`failed`**，不会阻塞后续重试。
- 原生平台应用可抛出带结构化响应与 `definitelyFailed(action)` 判断方法的 `NativeApiError`。由于外部应用经 esbuild 独立打包，宿主跨模块域按**结构特征**识别 `isActionNotDispatched` 与 `isNativeApiError` / `definitelyFailed`，任何模糊情形均保守记为 `unknown`。上述六个辅助工具均由 `qiuyue-digital-life/app-sdk` 导出。

### 编写原生聊天平台应用（`ctx.catalog`）

外部聊天或社交平台应用可采用与内置 `snowluma`、`telegram`、`discord` 完全一致的 `ctx.catalog` + `ctx.publish` + `ctx.onStart` 模式：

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
      // 在发布事件前先向平台核验配置的 ctx.account.accountId。
      await client.verifyAccount(ctx.account?.accountId, ctx.signal);
      ctx.background(signal => client.streamEvents(event => ctx.publish(event), signal));
    });

    ctx.onDispose(() => client.close());
  },
});
```

在 `app.json` 中声明 `traits: { multiInstance: true, reload: "restart", essential: true, account: { platform: "example", ... } }` 与 `catalogFile: "catalog.json"`，即可自动获得离线配置校验、`<instanceId>__<op>` 工具命名空间、全局账号唯一性保护与 WebUI 权限面板支持。

### 多模态媒体（ADR-0029）与生活活动

- **`ctx.media(event => EventMedia[])`：** 列出事件中的 `voice`、`audio`、`video` 或 `document` 条目，提供直接返回字节的 `load(maxBytes, signal)` 或返回 `{ url, mimeType, headers?, seconds?, bytes? }` 的 `locate(signal)`（切勿在 `headers` 中携带凭据；会过期的播放地址请在 `locate` 调用时实时解析）。语音消息在 `limits.maxMedia` 上限内随观察自动送达，其余媒体通过 `view_event_media` 在 `limits.maxMediaBytes` 与 `limits.maxMediaSeconds` 限制内按需感知。较长的可定位视频（如 B 站、小红书）由常驻进程 `PATH` 中的 `ffmpeg` 按范围分段剪切，不支持视频的模型会自动收到静帧。
- **`ctx.activity({ activity, tools, instructions?, insertBefore?, currentValue? })`：** 在生活唤醒中提供可选活动，并在所列工具至少有一个可用时将稳定的 `instructions` 注入系统提示词（记忆复盘仅接收复盘可用工具对应的说明）。生效的活动说明参与工作上下文身份计算；若语义变化未体现在工具 Schema 或活动文案上，请递增 `app.json` 中的 `contextVersion`。

## 命令行、热重载与控制接口

```sh
npm start -- validate --config config.json
npm start -- apps list --config config.json
npm start -- apps status --config config.json
npm start -- apps reload clock --config config.json
npm start -- apps reload all --config config.json
```

- **`validate`**：离线校验配置、所有已启用内置与外部应用（`settings` 与 `configSchema`、`accountIdPattern`、`tools.allow`/`deny` 与 `catalog.json`、全局账号唯一性、凭据）、模型与预算，不建立网络连接、不执行外部代码。
- **`apps list`**：列出所有已配置、运行中、已停用或异常的实例，包含来源（`builtin`/`external`）、版本、分类、`reload` 模式、`restartRequired`、`essential`、绑定账号、待生效修改与错误信息。
- **`apps status`**：完整管理器快照，包含实例状态、已发现应用包、注册表诊断、待重启实例与 `lastReload`。
- **`apps reload [instanceId|all]`**：在思考间隙热重载指定 `reload: "hot"` 实例（或全部可热重载实例），失败时以非零退出码返回；若目标是 `reload: "restart"` 实例则返回 `status: "restart_required"` 而不中断连接；`apps reload all` 会重载全部可热重载实例，并在 `skippedRestartRequired` 中列出有改动的需重启实例。
- 其他控制套接字子命令（`apps prompts`、`apps notes`、`apps manage <instanceId> <command> [json]`）供 WebUI 提示词预览与内置运营维护操作（如作品库带版本校验的 `update` / `delete`）使用。

### 热重载生命周期

对于 `traits.reload: "hot"` 的应用：

1. **快照与预检：** 外部应用先复制到 `<appDir>/.qiuyue-cache/<uuid>/` 隔离快照（排除 `node_modules`、`.git` 与 `.qiuyue-cache`），刷新相对模块引用与已删文件。在旧版本继续运行的同时校验设置、清单兼容性、权限、账号唯一性与工具重名；任何错误直接中止预检，不惊动常驻进程。
2. **思考边界排空：** 暂停派发新的思考、转向与记忆复盘，同时聊天感知照常接收并落库事件；在 `appReloadTimeoutMs` 内等待在途思考、复盘、后台任务与后台压缩完成。
3. **原子切换与凭据刷新：** 启动候选实例，原子替换绑定并吊销旧工具引用，新实例从 `credentialsFile` / 环境变量重新读取最新凭据。排空超时或启动失败时干净回滚并恢复原实例。
4. **工作上下文延续：** 工具声明、生效活动指令与 `contextVersion` 未变时延续现有工作上下文；任一变化则开启新工作上下文，同时完整保留长期记忆、事件、跨日追求与未完成承诺。
5. **仍需重启常驻进程的情形：** `traits.reload: "restart"` 类应用（`snowluma`、`telegram`、`discord`）、核心配置（人格、系统提示词、模型、数据库路径、`appsDirectory`、`appsDataDirectory`）、内置源码重编译，或外部应用 `node_modules` 依赖更新。

<a id="offline-migration"></a>

## 停机迁移

`loadConfig()` 严格拒绝旧版顶层键（`adapters`、`plugins`、`extensions`、`web`、`drawing`、`snowluma`），并提示执行 `apps migrate --config <path>`。常驻进程不保留任何旧版配置兼容分支。

> [!NOTE]
> 数据库仍处于 SQLite `user_version` 1 的旧安装，必须先执行 `npm run dev -- identities migrate --config config.json`，再运行 `apps migrate`。

### 升级步骤

先停止常驻进程与管理网页（包括可能自动拉起它们的 systemd 用户服务），然后按顺序执行：

```sh
npm ci
npm run sync:snowluma                                        # 仅在使用 SnowLuma (QQ) 时需要
npm run dev -- apps migrate --dry-run --config config.json   # 预览转换结果并离线校验，不写盘
npm run dev -- apps migrate --config config.json             # 生成私有备份并执行原子迁移
npm run build
npm run build:apps                                           # 重新构建可选外部应用（bilibili、xiaohongshu 等）
npm start -- validate --config config.json
```

如使用了可选外部应用（`bilibili`、`xiaohongshu`、`music`、`voice-tts`、`searxng`），请将新构建的 `output/apps/<id>/` 复制到 `appsDirectory`（默认 `apps/<id>/`；若迁移保留了原 `"plugins"` 目录作为 `appsDirectory`，可直接更新该目录下的文件，或将其移至 `apps/` 并把 `appsDirectory` 改为 `"apps"`）。原外部 `plugins/discord/` 目录可直接移除——Discord 现已内置于 `src/apps/discord/`。完成后重新启动常驻进程与管理网页。

### 安全保障

`apps migrate` 与 `identities migrate` 遵循同样的切换保护规范：

1. **进程与锁检查：** 若 SQLite `daemon` 租约仍由运行中进程持有，或存在 `<database>.identities.lock` 则拒绝执行；迁移期间获取排他锁文件 `<database>.apps-migrate.lock`。
2. **`0600` 私有备份与完整性校验：** 先写出 `<config>.pre-apps-migration.<timestamp>.bak` 与含 WAL 数据的 SQLite 备份 `<database>.pre-apps-migration.<timestamp>.bak`（基于 `node:sqlite` `backup()`），执行 `PRAGMA integrity_check` 通过后才开始修改。
3. **原子校验与提交：** 在单个 `BEGIN EXCLUSIVE` 事务内更新 SQLite，复核 `PRAGMA integrity_check`、`PRAGMA foreign_key_check` 与 `user_version === 2`，并通过 `loadConfig()` 完整校验候选配置后，才提交数据库事务并原子替换 `config.json`。
4. **幂等且无损：** 对已迁移安装重复运行会直接返回 `{ "migrated": false }` 且不重复生成备份。历史表（`events`、`memories`、`sources`、`actions`、`person_links`、`tombstones`）及 `adapter:<platform>:<accountId>:*` 游标保持原样（`user_version` 仍为 `2`）；旧 `working_context` 归档为历史 `context_records` 并在下次启动时干净重建。

### 精确转换对照表

| 旧版配置或数据 | 迁移目标 |
| --- | --- |
| `adapters[]`（`driver: "snowluma"`）或顶层 `snowluma` | `apps[id]`（`app: "snowluma"`）；`url`/`groups`/`maxStreamBytes` 移入 `settings`；`<id>-qq-stickers`、`<id>-qq-faces`、`<id>-qzone-share` 合并进 `settings.features`；`<id>-snowluma-tools` 映射为 `enabled` |
| `adapters[]`（`driver: "telegram"`） | `apps[id]`（`app: "telegram"`）；`url`/`receive`/`maxFileBytes` 移入 `settings`；`adapter-<id>` 映射为 `enabled` |
| `plugins.discord` + `extensions.settings.discord` | `apps[settings.instance ?? "discord_main"]`（`app: "discord"`）；`accountId` 与 `tokenEnv` 提升至实例顶层；`denyTools` 转为 `tools.deny` |
| `plugins.<id>` + `extensions.settings.<id>` | 多实例外部应用映射为规范实例名（`bili_main`、`xhs_main`、`music_main`、`voice_main`、`searxng_main` 或 `<app>_main`）；单例保持应用 ID |
| 顶层 `drawing` + `plugins.drawing` / `plugins.gallery` | `apps.drawing` 与 `apps.gallery`（`drawing.apiKeyEnv` 提升为 `apps.drawing.tokenEnv`） |
| 顶层 `web` + `plugins["web-reader"]` / `plugins["web-search"]` | `apps["web-reader"]` 与 `apps["web-search"]`（`web.searchKeyEnv` 提升为 `apps["web-search"].tokenEnv`） |
| `extensions.directory` / `dataDirectory` / `reloadTimeoutMs` | `appsDirectory`、`appsDataDirectory`、`appReloadTimeoutMs`（保留 `"plugins"` / `"data/plugins"` 并给出迁移提示，使现有文件在手动搬移前继续可用） |
| SQLite `settings` 键 `plugin:<oldId>:*` | 迁移为 `app:<instanceId>:*`（原有 `adapter:<platform>:<accountId>:*` 游标保持不变） |

### 将自定义外部插件从 SDK v2 升级至 SDK v3

- 将 `plugin.json` 替换为声明 `"apiVersion": 3`、可选 `"category"` 与 `"traits"` 的 `app.json`；若暴露受权限管理的操作，补充 `catalog.json`。
- 将类型/SDK 导入从 `qiuyue-digital-life/plugin-sdk` 改为 `qiuyue-digital-life/app-sdk`，并用 `defineApp(...)` 包裹导出。
- 将 `call.adapters.*` 替换为 `call.apps.*`，将 `ctx.adapter(...)` 替换为 `ctx.catalog(...)` + `ctx.publish(...)` + `ctx.onStart(...)`。
- 通过 `ctx.tokenEnv`（按需回退设置或默认值）读取实例凭据，不再硬编码单一环境变量名。
- 若自定义 `systemPromptFile` 中手写了旧版无前缀或 `bili_*`/`xhs_*` 工具名，请手动更新为 `<instanceId>__<op>`；迁移工具不会改写自定义代码或提示词文本。

### 回滚方法

停止全部进程，另行留存已迁移文件，移开迁移后数据库旁的 `-wal` 与 `-shm` 伴生文件，将终端打印的 `config.json` 与 SQLite 备份连同旧版程序与外部包一并恢复。切勿只恢复 `config.json` 而保留迁移后的数据库。

## 管理网页（WebUI）

独立管理网页（`npm start -- webui --config config.json`）通过统一的**「应用与账号」（Apps）**页面管理全部内置与外部应用，取代了原「能力与插件」页以及「运行配置」中的原始 `adapters` JSON 编辑框：

- **离线安全接口（[ADR-0020](adr/0020-a-management-page-apart-from-the-daemon.md)）：** 基于 `GET /api/apps`（汇总全部内置应用、`appsDirectory` 已发现包、已配置实例与实时运行态）、`GET /api/apps/:appId/catalog`（内置与外部统一的静态目录读取接口）与 `POST /api/apps/reload`，WebUI 永不 import 或执行外部 `index.mjs` 代码。
- **分类筛选与实例卡片：** 支持按**全部 / 聊天 / 线上生活 / 创作 / 工具**筛选，查看每个实例的实时状态、`可热重载` / `需重启生效` 标签、绑定账号、待生效改动与错误信息，通过 Schema 自动生成的表单修改设置并一键热重载单个或全部实例。
- **「+ 添加实例」向导：** 选择任意多实例应用（`snowluma`、`telegram`、`discord`、`bilibili`、`xiaohongshu`、`music`、`voice-tts`、`searxng` 或自定义外部应用），填写实例 ID、可选 `accountId` 与 `tokenEnv`，并根据 `app.json` 的 `configSchema` 动态填写设置。
- **跨平台统一「接口权限」面板：** QQ、Telegram、Discord、B 站、小红书、音乐与歌词、自定义语音合成、开放联网搜索及任意带 `catalog.json` 的应用共用同一套权限面板，支持按分类、只读属性、关键词筛选及批量允许/禁用。
- **凭据自动聚合：** 「模型与凭据」页自动从所有已配置实例的 `tokenEnv`、`traits.account.defaultTokenEnv` 及 `credential: true` Schema 字段收集凭据引用，无需针对特定平台硬编码。
