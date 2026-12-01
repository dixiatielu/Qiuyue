# 外部线上生活

B 站、小红书、音乐与歌词、开放联网搜索以及自定义语音合成都是同一个秋月可以按兴趣使用的可选外部应用（App）。这些应用遵循统一的 **App SDK v3**（`apiVersion: 3`），提供发现、阅读、本地记录、媒体感知与按需分享；空闲时是否使用、记住什么、是否与别人分享，仍由主要思考过程决定。没有独立的平台 AI 会话或强制浏览定时器。

## 启用

可选外部应用的源码都在 `packages/` 下（`bilibili`、`xiaohongshu`、`music`、`voice-tts`、`searxng`），全部支持多实例（`multiInstance: true`）、可热重载（`reload: "hot"`）且默认关闭（`defaultEnabled: false`）。原外部 Discord 包现已内置预装进 `src/apps/discord/`，配置与权限见[应用与账号说明](apps.md)。这些外部应用不在核心内置清单里，不安装就不会出现在工具或生活活动中。

先单独构建外部应用：

```sh
npm run build:apps
# 也可以只构建指定的应用
npm run build:apps -- xiaohongshu bilibili music searxng voice-tts
```

产物在 `output/apps/<id>/`，每个目录包含 `index.mjs`、`app.json` 与 `catalog.json`，不依赖源码目录或其他应用。将需要的目录复制到 `appsDirectory`（默认是 `config.json` 旁的 `apps/`）。配置文件在项目根目录时，例如：

```sh
mkdir -p apps
cp -R output/apps/bilibili apps/
cp -R output/apps/xiaohongshu apps/
cp -R output/apps/music apps/
cp -R output/apps/searxng apps/
cp -R output/apps/voice-tts apps/
```

从旧版配置升级的用户请先按[停机迁移说明](apps.md#offline-migration)执行 `apps migrate` 并重编主程序与外部应用。此后安装或更新这些外部应用通常只需替换 `apps/<id>/` 中的文件并热重载，不必改动或重编译主程序。

在管理网页「应用与账号（Apps）」点击 **「+ 添加实例」**，选择 **B 站**、**小红书**、**音乐与歌词**、**开放联网搜索** 或 **自定义语音合成**，填写实例 ID（如 `bili_main`、`bili_alt`、`xhs_main`、`music_main`、`voice_main`、`searxng_main`）、凭据名与设置，保存后点击对应实例的「重载」即可。也可以直接在 `config.json` 的 `apps` 中配置（同一平台支持同时配置多个独立账号或端点实例）：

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
# 或一次性热重载所有可热重载的实例
npm run dev -- apps reload all --config config.json
```

所有 `multiInstance: true` 应用的工具都严格使用 **`<instanceId>__<op>`** 命名空间（即使只配置了一个实例也不省略前缀），以便后续新增同平台第二个账号时不会重命名已有工具或触发意外的上下文重置。各实例之间隔离各自的 `tokenEnv`、SQLite 存储（`app:<instanceId>:*`）、数据目录（`data/apps/<instanceId>/`）以及 `tools.allow` / `tools.deny` 操作权限。

这些外部应用默认关闭、分别控制，不依赖内置 `web-reader` 或 `web-search` 的开关。关闭后工具和生活选项一起撤下，原有阅读历史保留。要让秋月在空闲时自己去逛，还需要原有的自主生活模式开启；开启外部应用本身不会打开自主生活。聊天中遇到链接仍可按当前情境决定是否阅读。

管理页与离线 `validate` 直接读取各应用的静态 `app.json` 与 `catalog.json`（不执行外部代码，ADR-0020），无需启动实例即可展示名称、说明、设置表单、接口权限勾选表与凭据名称。请求超时、请求间隔、每日请求上限和限流后的冷却时间都属于实例 `settings`；校验在加载候选实例时进行，失败保留正在运行的版本。设置与凭据可通过 `apps reload` 热重载生效；工具声明、活动指令或 `contextVersion` 变化时才更新工作上下文。

卸载时先将对应实例设为 `enabled: false`（或从 `config.apps` 移除）并热重载，再移走 `apps/<id>/` 并执行一次 `apps reload all`。其他应用、聊天账号与记忆系统继续工作。原有经历、SQLite 实例存储与 `data/apps/<instanceId>/` 不会随卸载删除，之后以相同实例 ID 重装仍可续读。

### B 站（`bilibili`）

默认实例名示例为 `bili_main`（多账号可再加 `bili_alt` 等），操作工具名为 `bili_main__browse`、`bili_main__following`、`bili_main__read`、`bili_main__history`、`bili_main__keep`、`bili_main__like`、`bili_main__share`（`bili_alt` 对应 `bili_alt__like` 等）。

公开内容可先尝试匿名读取（`accountId` 可留空）。需要登录的内容（例如部分字幕）要在实例顶层设置 `tokenEnv`（默认 `BILIBILI_COOKIE`，亦可由 `settings.cookieEnv` 回退），并在管理页「模型与凭据」或 `credentials.json` 中填入 Cookie 值，然后执行 `apps reload bili_main`。原生点赞和收藏也需要登录，Cookie 必须包含 `SESSDATA` 和 `bili_jct`。如同时配置多个 B 站账号，请为各实例设置不同的 `accountId` 与 `tokenEnv`（例如 `BILIBILI_COOKIE` 与 `BILIBILI_ALT_COOKIE`），宿主会保证全局 `bilibili:<accountId>` 唯一。`tokenEnv` 只填凭据名称，Cookie 值保存在凭据文件或环境变量中，不写入普通配置。

支持 BV/av 号、完整视频链接（包括 `?p=2`）和直接跳到视频的 `b23.tv` 短链。`bili_main__browse` 空查询浏览热门视频（不宣称是个性化推荐），带查询时搜索视频并过滤课程等非视频卡片。`bili_main__following` 在配置已登录凭据（含 `SESSDATA`）后可查看关注 UP 主的视频动态（`/x/polymer/web-dynamic/v1/feed/all?type=video`），支持 `offset` 游标翻页并写入本地发现缓存；未登录时会直接提示配置凭据。

每次读取一个分 P 的简介、最多 80 行/约一万字字幕，以及最多 8 条热评。保存的是**字幕阅读位置**，不模拟播放时长。字幕读到该 P 末尾后，下次从下一 P 开始。读取本身不播放视频；秋月想看时，用返回的 `sourceId` 调 `view_event_media`，亲自看画面、听声音（见下文[观看视频](#观看视频)）。可以用 `restart: true` 从头阅读，或通过链接中的 `p` 选择分 P。字幕不可用、登录缺失或读取失败会明确返回，不视为看完；某一 P 的字幕读完也不表示看过视频的所有部分。

收藏默认使用唯一名为「默认收藏夹」的自建收藏夹，也可以在实例设置的 `favoriteFolderId` 中指定自己的收藏夹 ID。无法明确找到目标时会报错，避免误操作其他收藏夹。取消收藏只从这个收藏夹移除；在其他收藏夹中的收藏不变。

### 小红书（`xiaohongshu`）

默认实例名示例为 `xhs_main`，操作工具名为 `xhs_main__browse`、`xhs_main__read`、`xhs_main__history`、`xhs_main__keep`、`xhs_main__like`、`xhs_main__share`。

先按 [xpzouying/xiaohongshu-mcp 的说明](https://github.com/xpzouying/xiaohongshu-mcp) 部署并登录服务。这里使用其 HTTP 接口，不要求给模型直接开放 MCP 工具。`settings.baseUrl` 指向服务地址；服务配置了 `AUTH_TOKEN` 时，在实例顶层设置 `tokenEnv`（默认 `XIAOHONGSHU_TOKEN`，亦可由 `settings.tokenEnv` 回退）并把相同的值存入凭据库。浏览器登录态由小红书服务维护，秋月不接收其 Cookie。

读取推荐或搜索结果后，应用会私下保留打开笔记所需的 `xsecToken`。模型只需将返回的笔记 ID 交给 `xhs_main__read`。也可读取带 `xsec_token` 的完整笔记链接，以及 `xhslink.com` 短链：解析短链时严格限制允许的小红书公开域名与最多 4 跳重定向，绝不转发服务鉴权令牌或 Cookie，解析出目标笔记 ID、`xsec_token` 和 `xsec_source` 后直接进入 `xhs_main__read` 或 `xhs_main__share` 并像 `xhs_main__browse` 一样私下缓存。过期的访问参数不会反复自动重试，应重新搜索以取得新结果。

一次 `xhs_main__read` 返回正文、少量评论和实际图片附件，模型在下一轮直接同时看到图文，无需先看地址再调用看图工具。图片通过统一 SDK v3 的 `call.attachImages` 交给宿主加载，平台应用只提供来自本次阅读来源的 URL。宿主沿用公共图片地址检查，并限制数量（`limits.maxImages`，每次工具调用最多 20 张）、单图 5 MB 和总计 12 MB；图片附件不把 Base64 写入经历记录。

返回的 `imageDelivery.attached`、`failed`、`omitted` 分别说明真正附上的图片、加载失败和因限制未加载的图片。图片失败仍保留正文，未送达的图片不能当作已经看过；必要时仍可用 `view_event_image` 按 `sourceId` 补看。视频笔记另外返回时长和平台自动生成的字幕（优先中文，最多约一万字），字幕取不到时在 `warnings` 中说明，正文照常保存；视频本身用 `view_event_media` 观看。Live Photo 的动态和声音暂不感知。当前服务只返回一批推荐/搜索结果，应用不伪造下一页。

### 观看视频

两个平台的阅读结果都把视频记为该来源的第 0 个媒体（通过 `ctx.media` 注册）。秋月调用 `view_event_media`（`id` 为阅读结果的 `sourceId`）时，应用才向平台要当前的播放地址，因为地址会过期：

- B 站请求 `playurl` 的 HTML5 版本（`qn=16`、`fnval=1`、`platform=html5`），得到一个同时含画面和声音的 360p H.264/AAC MP4，通常每分钟 1.5–3 MB。只接受 B 站自己的视频 CDN，Cookie 不会发给 CDN。
- 小红书用浏览时私下保存的访问令牌重新读取笔记详情，从带音轨的 MP4 中选最小的一个（通常是 HEVC，约 0.9 Mbit/s，H.264 版本要大 2–3 倍）；无音轨的 `fmp4` 不选。令牌不在时需要先用 `xhs_main__browse` 重新找到这条笔记。

宿主决定怎么取：视频在 `limits.maxMediaSeconds` 和 `limits.maxMediaBytes` 以内就整段下载；更长或更大的分段观看，每段在这两个上限内，由 `ffmpeg` 按字节范围直接从地址剪出，不重新编码。每段的说明写明起止时间和下一段的 `from`，例如 `Video 0 from event …, 10:00 to 15:00 of 33:31; from=900 continues`，看到哪里、要不要继续由秋月自己决定。观看进度不另存，结束思考后折叠的说明里仍留有这些时间。常驻进程的 `PATH` 里需要有 `ffmpeg`；没有时，只有能整段放下的视频可以看，较长的会说明原因。一段视频按播放时长计费，约每秒 100 token，默认 5 分钟一段约 3 万 token。思考所用模型不收视频时（例如复盘用的 Claude），同一段改为最多 `limits.maxImages` 张静帧（不超过 10 张，相隔至少 3 秒，长边不超过 768 像素），注明没有动态和声音；B 站 8 张约 6 秒取完。

### 音乐与歌词（`music`）

可选外部应用 `packages/music/`（1.0.0，默认关闭，支持多实例，默认实例名示例为 `music_main`）面向音乐探索、歌词阅读与歌曲试听，不要求任何账号或密钥即可使用，工具名为 `music_main__search`、`music_main__read`、`music_main__history`、`music_main__keep`、`music_main__share`：

- **公开检索与歌词**：默认使用 iTunes Search API（`itunes.apple.com`）搜索歌曲与歌手，并通过开源公共歌词库 LRCLIB（`lrclib.net`）读取纯文本与带时间戳的歌词；如运营者在实例设置中填写 `customApiBaseUrl`（如自托管 NetEaseCloudMusicApi，不跟随重定向），也支持按 `source: "netease"` 检索和读取网易云歌词与链接，可选通过实例 `tokenEnv`（或 `settings.apiKeyEnv`，默认 `MUSIC_API_TOKEN`）附带 Bearer 鉴权。
- **30 秒音频试听（ADR-0029）**：`music_main__read` 将歌曲元数据、歌词、封面地址与可用试听信息记为带 `sourceId` 的阅读经历，并通过 `ctx.media` 将 30 秒试听音频暴露为 `audio 0`。支持音频输入的模型可调用 `view_event_media(id: sourceId, index: 0)` 亲自试听 30 秒片段（不支持音频的模型会直接说明且不下载音频）；音频试听地址严格限制在白名单域名并经宿主 `publicFetch` 拉取。提示与返回结构明确区分「看歌词 / 听 30 秒试听」与「听完整首歌」。封面图可通过 `view_event_image` 查看。
- **本地记录与 QQ 分享**：`music_main__history`（复盘可读）和 `music_main__keep` 仅维护该实例本地的听歌与收藏缓存（最多 200 条普通记录 + 100 条本地收藏，不修改外部音乐账号）。当存在放行发消息权限的 QQ（`snowluma`）实例时，应用通过 `call.apps.*` 提供 `music_main__share`，以单条独立消息发送歌曲名、歌手和规范链接，遵守 ADR-0008 未知结果语义。

### 开放联网搜索（`searxng`）与网页正文提取

- **开放联网搜索应用（`packages/searxng/`，1.0.0，默认关闭，支持多实例）**：默认实例名示例 `searxng_main`（工具名 `searxng_main__search`），可为不同后端分别配置多个实例（如 `searxng_main` 与 `tavily_main`），不修改或遮蔽内置单例 `web-search`（`search_web`），两者可共存。支持四种 `provider`：
  - `searxng`（默认）：调用运营者自托管的 SearXNG JSON API（`<baseUrl>/search?format=json`，支持本机或内网地址，不跟随重定向，可选 Bearer 鉴权，支持分类、时间范围、语言与分页）。
  - `tavily`、`bocha`、`brave`：固定请求各自官方 HTTPS 接口，凭据名称由实例 `tokenEnv`（或 `settings.apiKeyEnv`，默认 `SEARXNG_API_KEY`）在「模型与凭据」页统一管理。
  - 与线上阅读应用共用限速、UTC 每日预算、403/412/429 冷却及 `call.record('search', ...)` 经历溯源。
- **内置网页阅读（`web-reader` / `read_webpage`）**：继续通过 `publicFetch` 执行完整 SSRF 与重定向防护，使用 `@mozilla/readability` + `linkedom` + `turndown` 提取网页正文为干净 Markdown，返回 `{ url, title, byline?, siteName?, excerpt?, text, images, totalChars, offset, truncated, nextOffset }`，支持 `offset` 分页续读长文，保留 `text/plain` 与 `application/json` 文本直读，并将正文中的去重公开图片地址写入经历载荷，使 `view_event_image(id, url)` 可直接查看网页配图。

### 自定义语音合成与语音库（`voice-tts`）

可选外部应用 `packages/voice-tts/`（1.0.0，默认关闭，支持多实例，默认实例名示例为 `voice_main`，工具名为 `voice_main__speak`、`voice_main__library`、`voice_main__send`）通过 OpenAI 兼容 `/audio/speech` 接口（如 OpenAI TTS、Fish Speech、GPT-SoVITS 或 CosyVoice 网关）提供异步自定义语音合成与本地语音库：

- **端点与安全**：配置 `baseUrl`、`model`、`voice`、`format`（`mp3` / `ogg` / `wav`）、`speed` 与实例 `tokenEnv`（或 `settings.apiKeyEnv`，默认 `VOICE_TTS_API_KEY`，无需鉴权的本地网关可留空凭据值）。`allowLocalBaseUrl` 默认 `false`（仅允许公网 IP 防止 SSRF）；对接本机或局域网自建网关时显式开启。内置 UTC 每日合成上限（`requestsPerDay`，默认 60）与音频魔数校验。
- **异步合成与先听再发**：`voice_main__speak` 立即返回 `voice:<uuid>` 并在后台调用 TTS 接口，完成后以 `ready` 观察事件返回并将音频持久保存在该实例专属目录 `data/apps/<instanceId>/` 中。应用通过 `ctx.media` 将合成片段暴露给宿主，支持音频输入的模型可先用 `view_event_media` 试听效果，再自行决定是否发送或仅留存本地。
- **语音库与跨平台发送**：`voice_main__library`（只读、复盘可读）按关键词或音色检索最多 500 条本地语音片段及其发送历史；`voice_main__send` 通过统一 `call.apps.*` 查找可用的 QQ 或 Telegram 实例，将已保存的 `voice:<uuid>` 发到指定 QQ 群、好友或 Telegram 聊天（含话题 `message_thread_id` 与说明 `caption`），遵循统一动作账本与 ADR-0008 未知结果语义。

## 工具与连续性

五个外部应用均声明了静态 `catalog.json` 并在运行时使用简洁的 bare 操作名，由宿主按 `<instanceId>__<op>` 统一加上实例前缀（例如 `bili_main__browse`、`bili_alt__like`、`xhs_main__read`、`music_main__search`、`voice_main__speak`、`searxng_main__search`）。每个实例的 `tools.allow` / `tools.deny` 使用 bare 操作名（如在 `bili_alt` 上设置 `"deny": ["like"]`），可在 WebUI 统一的「接口权限」面板中直接勾选。

B 站与小红书核心操作如下（B 站另在可用 QQ 实例放行 `get_mini_app_ark` 及至少一个发消息接口时提供 `share`，小红书在 QQ 实例放行至少一个发消息接口时提供 `share`）：

| Bare 操作 | 示例工具名 | 行为 |
| --- | --- | --- |
| `browse` | `bili_main__browse` / `xhs_main__browse` | 发现内容；可指定自己的查询词。预览不算已经阅读正文 |
| `following` | `bili_main__following` | B 站查看已关注 UP 主的视频动态（需登录 Cookie，支持 `offset` 翻页） |
| `read` | `bili_main__read` / `xhs_main__read` | 读取内容并生成带 `sourceId` 的真实经历，更新阅读位置 |
| `history` | `bili_main__history` / `xhs_main__history` | 查看本地阅读缓存或 `savedOnly: true` 的收藏缓存，包含原阅读来源及进度；不是平台完整收藏列表 |
| `keep` | `bili_main__keep` / `xhs_main__keep` | 用 ID 在已登录的平台账号上收藏（`saved: true`）或取消收藏（`saved: false`）；备注只保存在本地 |
| `like` | `bili_main__like` / `xhs_main__like` | 用已发现或阅读的 ID 在平台账号上点赞（`liked: true`）或取消点赞（`liked: false`）；先查询远端状态，状态已符合时不重复提交 |
| `share` | `bili_main__share` | 通过 `call.apps.*` 调用 QQ 实例的 `get_mini_app_ark` 将 B 站视频签发为小程序卡片，再以 `json` 段发到指定 QQ 群或好友；整体记录为单条带对话归属的动作 |
| `share` | `xhs_main__share` | 通过 `call.apps.*` 把小红书笔记的分享链接单独作为一条消息发到指定 QQ 群或好友，链接带上浏览时私下保存的访问令牌；整体记录为单条带对话归属的动作 |

此外，`music` 暴露 `search`、`read`、`history`、`keep`、`share`（如 `music_main__search`）；`voice-tts` 暴露 `speak`、`library`、`send`（如 `voice_main__speak`）；`searxng` 暴露 `search`（如 `searxng_main__search`）。

发现与阅读使用现有经历记录。阅读位置、上次确认的点赞／收藏状态和意图通过 `ctx.storage` 保存在同一 SQLite 的实例专属命名空间 `app:<instanceId>:*` 中，跨重载、重启保留（从旧版迁移时 `apps migrate` 会自动将原有 `plugin:*` 键搬迁到对应实例下）。历史缓存最多 200 条普通记录和 100 条收藏记录；超出时淘汰较旧缓存，不会取消平台点赞或收藏。`platformFavorite` 和 `platformLike` 分别表示上次确认的收藏、点赞状态与时间；在手机等其他客户端的改动不会自动同步到本地列表。收藏筛选只使用 `platformFavorite.saved`，点赞不会自动收藏，也不表示已阅读。`*_history`（如 `bili_main__history`）是导航数据，个人备注不是新的外部证据；记录中的原始 `sourceId` 仍遵循系统的经历保留策略。

例如先从 `bili_main__browse` / `xhs_main__browse` 获取 ID，再调用 `bili_main__like({"id":"<BV号>","liked":true})` 或 `xhs_main__like({"id":"<笔记ID>","liked":true})`；取消时将 `liked` 设为 `false`。多账号并存时，各实例互相独立，例如 `bili_alt__like` 操作的是副号凭据对应的账号，且可由 `bili_alt` 自身的 `tools.deny` 单独限制。

有意义的内容由秋月通过 `remember` 记住，并引用真实阅读来源；跨天想继续做的事使用已有 `update_pursuit`。应用不自动生成偏好，也不把每次浏览都变成长期追求。生活唤醒会看到平台活动及最近实际浏览时间。记忆复盘只能查看平台历史，不能自行刷平台。

QQ 分享继续遵循对象与社交情境，浏览成功不会自动发消息。所有分享类工具均通过统一的 `call.apps.list({ platform: 'qq' })`、`call.apps.allowed(...)` 与 `call.apps.perform(...)` 发现并调用放行权限的 QQ 实例（不区分内置或外部应用；配置多个 QQ 实例时可在参数 `instance` 中指定目标实例）。B 站在启用 QQ 实例且权限放行 `get_mini_app_ark` 与发消息接口时，会优先提供 `share`（如 `bili_main__share`）以 B 站小程序卡片形式转发视频；该能力要求 SnowLuma 的 `get_mini_app_ark` 在 `LightAppSvc.mini_app_share.AdaptShareInfo` 中传入正式版 `verType=3`（字段 13）与 `webURL`（字段 17，对应入参 `web_url`），返回包含签名 `config.token` 与 `meta.detail_1.qqdocurl` 的卡片（若 SnowLuma 未打该补丁，`share` 会在发送前通过 `ActionNotDispatchedError` 拒绝并记录为确定失败，避免发出无法打开的内测版卡片）。小红书官方无 QQ 小程序，且移动 App 分享卡片（`com.tencent.tuwen.lua`）依赖移动端 QQ 互联 OpenSDK 签名，PC/NTQQ 协议端无法签发，因此 `xhs_main__share` 发的是网页版「复制链接」得到的分享链接（`discovery/item/<ID>?source=webshare&xhsshare=pc_web&xsec_token=…&xsec_source=pc_share`），不发卡片。阅读结果里的 `url` 不带访问令牌，别人打开只会落到小红书的 404 页面（桌面网页显示「当前笔记暂时无法浏览」），只用来标识笔记；只带令牌、不带 `xsec_source` 的链接也打不开。两个分享工具都只发链接或卡片本身，秋月想说的话由她另发一条消息，和群里的人分享链接时一样。原生点赞和收藏按秋月自己的兴趣选择，会向平台反馈账号行为；具体推荐权重及后续推流由平台决定。当前没有评论、回复或发布工具，也不模拟视频播放时长。

## 人设与系统提示词

系统提示词只约定通用的感知与动作规则：图文已一起返回时不重复看图，图片地址不等于看过图片，字幕不等于看过视频，账号操作以确认的回执为准。平台工具名、参数和限制由各应用的工具说明与活动指令自动注入。

`persona.md` 是 Git 忽略的运营者本机配置。可以把下面的线上生活建议放入自己的人设；它们表达兴趣和选择，不要求定时刷平台或汇报：

- 刷 B 站和小红书：可以搜搜最近感兴趣的歌、画画教程、番剧讨论，也可以随便逛逛，遇到没意思的就划过去。今天想看什么由你自己决定，不必为了有日常可聊而刷。
- 收藏和续看：遇到真想回看或继续研究的内容，可以收藏到自己的平台账号，之后从阅读历史找回来接着看；不再感兴趣时也可以取消收藏。收藏是表达自己的兴趣，不必每条都收藏，也不用刻意把推荐养成某个样子。
- 点赞：遇到喜欢的内容可以点赞，兴趣改变时也可以取消。点赞会向平台反馈偏好，按自己的实际兴趣选择，不要求每条都点或完成数量指标。
- 分享发现：看到有趣的东西，正好想起某个熟人或群里聊过的话题，可以分享过去。链接单独发一条，想说的话另发一条，或者干脆不说。挑合适的人和时机，不必把刷到的东西逐条转发，也不必每次浏览都向别人汇报。

## 请求与失败

每个实例分别限速，默认每日最多 120 个 HTTP 请求（`music` 与 `searxng` 默认 200，`voice-tts` 默认 60），按 UTC 自然日计数。一次阅读可能需要多个请求。默认最小间隔为 B 站 1.5 秒、小红书 3 秒；预算与冷却状态保存在该实例的 SQLite 存储中，重载不会清零。遇到 HTTP 403/412/429 或已知 B 站风控代码，会冷却 15 分钟；不自动重复请求。

正文请求失败不会创建成功阅读记录，也不会推进进度；图片单独加载失败不会抹去已读正文。简介可读而字幕或评论失败时，保存实际获得的部分，并明确列出不可用内容。请求有超时、响应体大小限制和取消支持。B 站凭据只发到其固定接口，不发送到短链或字幕 CDN；小红书服务鉴权只发到运营者配置的服务，不跟随重定向。

收藏通过 `call.action` 记录操作凭据，使用宿主统一的动作预算与去重。小红书使用服务的幂等收藏／取消收藏接口；B 站先查目标收藏夹状态，无需改变时直接确认，需要改变时提交原生收藏接口并再次检查状态。仅在确认成功后更新本地缓存。已发出的请求若超时或无法确认，记录为 `unknown`，不假定成功、不盲目重发。访问令牌、Cookie 和 CSRF 不进入动作参数或记录。

点赞也通过 `call.action` 记录并遵循暂停、动作预算与去重。B 站查询 `/x/web-interface/archive/relation`，通过 `/x/web-interface/archive/like` 设置目标状态；小红书从笔记详情读取 `interactInfo.liked`，通过 `/api/v1/feeds/like` 设置目标状态。两个应用都在提交后重新读取确认。丢失回执后再次调用时先查当前状态，已符合目标就只更新本地缓存；仍不符合且存在未知结果时，宿主阻止重复提交。旧成功回执也不能覆盖后来取消的状态。无法确认时返回 `confirmed: false`、`localUpdated: false`，不把请求的目标状态当作成功结果。

## 验证与参考

`test/online-life.test.ts`、`test/music-plugin.test.ts`、`test/voice-tts.test.ts`、`test/searxng-plugin.test.ts` 与 `test/app-e2e-multi-instance.test.ts` 覆盖跨重启续读、分 P、非视频搜索卡片、来源、缺失字幕、登录失败、请求预算、冷却、取消、URL 限制、自主生活接入、单次图文返回、原生点赞与收藏及回查、双 B 站账号隔离与独立 `tools.deny` 权限、`call.apps.perform` 跨实例分享、双 SearXNG 热重载，以及 ADR-0020 静态 `app.json` + `catalog.json` 离线发现（零代码执行）。测试直接加载 `packages/build.mjs` 的实际打包产物；接口契约测试使用模拟响应，不代表真实账号端到端点赞已验证，也不验证推荐效果。

历史实测记录（迁移至统一 App SDK v3 前的本机部署验收快照，旧工具名 `xhs_read` / `xhs_share` 现对应 `<instanceId>__read` / `<instanceId>__share`）：

- 2026-11-04 已在本机部署并启用 B 站与小红书。B 站匿名实测返回 8 条搜索结果，读取了视频简介与 3 条评论；该样本没有可用字幕，未把它记成已看完。小红书服务 v2.7.2 完成扫码登录，实测返回 10 条搜索结果，读取了笔记正文、8 条评论，并通过 `view_event_image` 取得实际 WebP 图片。两者阅读状态均通过重载验证；小红书服务重启后仍保持登录。验证使用独立数据库，不写入秋月的真实经历库。服务仅绑定本机 18060 端口并开启 Bearer 鉴权，镜像固定到摘要。
- 同日升级到 0.2.0：小红书一次阅读实测同时返回 88 字正文和 69,572 字节 WebP 图片，未调用额外看图工具；图片与正文的主模型联动也通过测试。原生收藏接口按刚查询到的既有状态发送幂等请求，返回成功，随后重新读取确认状态不变；没有为测试新增收藏。B 站匿名读取仍正常，原生收藏通过接口契约测试。
- 2026-11-05 升级到 0.3.0：补齐两个平台的点赞／取消点赞工具。两个平台均通过真实登录与点赞状态查询，并以当前已存在的状态调用新工具，确认返回 `unchanged: true`；验证入口禁止发送账号写入请求，没有新增点赞、取消点赞或写入真实经历库。真实点赞／取消点赞写入仍只通过模拟接口测试，推荐变化未验证。
- 2026-11-29 视频观看：B 站 0.5.0、小红书 0.4.0。用独立的内存数据库实测：B 站一条 33 分 31 秒的视频，以 30 秒上限从 10:00 剪出 10:00–10:30，0.7 MB，用时 3.7 秒；hydrogen 计 3,030 个视频 token，正确说出了画面中的白板文字、字幕和讲话内容。小红书一条 77 秒的视频笔记读到 23 行中文字幕，整段取得 8.8 MB 带音轨的 HEVC MP4，用时 11.7 秒；把大小上限降到 3 MB 时按码率切成 22 秒一段。直接剪切时一段要从前一个关键帧开始，`ffmpeg` 写入编辑列表，使其从所要求的时间开始播放，计费也只算这段时长。
- 2026-11-29 小红书分享：小红书 0.5.0、B 站 0.5.1。用一条已读笔记以未登录请求核对：不带令牌的 `explore/<ID>` 链接在桌面网页转到「当前笔记暂时无法浏览」（错误码 300031），在 QQ 手机内置浏览器里转到 404 页面；只带 `xsec_token` 的在 QQ 手机内置浏览器里也转到 404 页面；带上 `xsec_token` 和 `xsec_source` 的分享链接在 QQ 手机内置浏览器里直接打开笔记，桌面网页先要求登录。令牌能保持多久没有验证。分享的发送、令牌、权限和未知结果由模拟的 QQ 接口测试，没有向真实的群发过。

平台接口参考：[Aurabot B 站实现](https://github.com/aureth-labs/dsh-aurabot-qq/blob/main/src/bili/api.js)、[xiaohongshu-mcp HTTP 接口](https://github.com/xpzouying/xiaohongshu-mcp/blob/main/docs/API.md)。沿用项目的[统一注意力](adr/0002-single-attention-with-continuous-perception.md)、[经历来源](adr/0005-configurable-life-with-experience-provenance.md)、[跨日追求](adr/0014-pursuits-and-a-life-wake-that-sees-its-own-days.md)、[插件重载](adr/0021-reload-scoped-plugins-between-thoughts.md)和[统一应用架构](adr/0031-unify-adapters-and-plugins-as-apps.md)决定。
