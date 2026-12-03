# 使用指南

[返回 README](../README.zh.md) · [English](usage.md)

完成 README 中的首次启动后，按需要查阅以下配置与管理说明。

- [SnowLuma 接口目录](#snowluma-接口目录)
- [凭据与界面语言](#凭据与界面语言)
- [模型](#模型)
- [可选能力](#可选能力)
- [人设与系统提示词](#人设与系统提示词)
- [终端管理](#终端管理)
- [管理网页](#管理网页)
- [作品库](#作品库)
- [应用与迁移](#应用与迁移)

## SnowLuma 接口目录

`npm run sync:snowluma` 将固定版本的 QQ 接口目录及其许可保存到 Git 忽略的 `.qiuyue-cache/snowluma/`。SDK 或目录源码版本变化后需要重新同步。开发命令、测试和编译后的程序读取这个本地目录；也可用 `QIUYUE_SNOWLUMA_CATALOG` 指定另行准备的目录文件。构建产物不会包含它。未启用 `snowluma` 应用实例的配置（例如仅使用 Telegram 或 Discord）不需要准备该目录。

## 凭据与界面语言

在 `credentials.json` 的 `credentials` 对象中填写 `MODEL_API_KEY`、已启用聊天应用的平台凭据（SnowLuma 按需填写 `SNOWLUMA_TOKEN`，Telegram 用 `TELEGRAM_BOT_TOKEN`，Discord 用 `DISCORD_BOT_TOKEN`），以及内置联网搜索用的 `DEEPSEEK_API_KEY`、管理网页用的 `WEBUI_TOKEN`；保留示例中的 `version` 和 `changes`。`credentialsFile` 默认指向配置旁的 `credentials.json`，可设为绝对路径放在仓库外。文件仍是明文，以 `0600` 权限保护。读取顺序为：外部环境变量 → 凭据文件；空的外部变量或文件中的 `null` 会停用该凭据。模型与 `embedding` 中的 `apiKeyEnv`、各 `apps.<instanceId>` 上的实例 `tokenEnv`，以及应用 Schema 中标记了 `credential: true` 的字段（如 `searchKeyEnv`）都是凭据名称，切勿直接填入密钥值。程序不再读取 `.env`。中文界面请在 `config.json` 设置 `uiLanguage: "zh"`，`timeZone` 可设为任意 IANA 时区（默认 `"Asia/Shanghai"`），用于观察时间戳、每日调用预算与生活日历提示；修改后重启常驻进程和查看界面。

## 模型

`model.thinkingLevel` 设置推理模型每轮思考的强度：`off`（默认）、`minimal`、`low`、`medium`、`high`、`xhigh` 或 `max`。自定义模型还需将 `model.reasoning` 设为 `true`。若当前模型不支持所选档位，系统会依据 Pi 的模型元数据自动钳制到最接近的可用档位，并在 `validate` 与管理页中给出提示。Pi 内置目录模型也支持分层覆盖（`baseUrl`、`compat`、`headers`、`thinkingLevelMap`、`thinkingBudgets`、`samplingParams`、`cacheRetention`、`maxRetries`、`maxRetryDelayMs`、`deferredTools`、`mergeConsecutiveUsers`）。

`model` 负责日常思考与行动。可选的 `review.model` 和 `compaction.model` 接受同样的完整模型配置，包括自定义端点能力、凭据名称和思考强度。`model` 与 `review.model` 须支持图片输入；`compaction.model` 支持纯文本模型（上下文中的图片会在发送摘要请求时自动降级为占位说明）。三者共享同一人格、长期记忆和持续状态。

### 自定义端点

自定义端点支持 `openai-completions`、`openai-responses`、`anthropic-messages`、Gemini 原生的 `google-generative-ai`，以及 Gemini Interactions API（`google-interactions`）。自定义端点会按 `model.baseModel`、精确 `model.id`、去除供应商前缀的 ID 或最长目录 ID 前缀自动继承 Pi 内置目录中的**模型固有元数据**（如 `thinkingLevelMap`、图片缩放限制，以及 `forceAdaptiveThinking`、`thinkingFormat`、`requiresReasoningContentOnAssistantMessages` 等模型固有 `compat`），同时不会把依赖网关行为的选项（如对话中增量工具声明或严格模式）泄漏到未知网关。`config.json` 中显式填写的字段始终优先。

管理页为供应商及主思考、复盘、压缩三项模型分配提供 **Gemini (native)** 与 **Gemini (Interactions)** 选项，支持模型列表、连接测试与自动能力探测。可以运行 `npm run dev -- models probe [main|review|compaction] --config config.json` 或在管理页「模型」点击 **探测能力**，一次性检测基础连通、关闭思考压缩、连续用户消息、图像理解、多轮工具调用回放、严格 Schema 及对话中增量工具声明，并可一键应用建议的 `compat` 与参数。

切换模型前后，还可以运行 `npm run dev -- models eval [main|review] --config config.json`（支持 `--case <id1,id2>` 筛选或 `--cases <cases.json>` 自定义用例集），在完全隔离的内存数据库与模拟适配器下离线评测行为回归（不产生真实外发消息或数据库写入）：`main` 套件覆盖群聊沉默克制、直呼回应、接梗玩闹而不泄露看图解说腔、单条消息风格、记忆来源卫生、ADR-0008 未知结果查证、ADR-0023 按需加载工具以及 ADR-0003 运行控制边界；`review` 套件覆盖外部证据约束、不因单次调侃臆造个人习惯、来源卫生与停用被证伪条目。

使用 Pi 内置的 Gemini 模型时，供应商填 `google`，从 `npm run dev -- models google` 选择模型 ID，无需填写 `api`。Gemini 原生自定义端点的完整模型配置示例如下，请将 ID 和 token 上限替换为实际模型的值：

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

`google-interactions` 使用同样的配置，只需把 `api` 改为 `"google-interactions"`；接口地址同样写到 API 版本为止，请求发往 `<baseUrl>/interactions`。更换 `model` 或修改 `api` 后，重启时会平滑交接现有工作上下文——自动清理跨模型签名（切入要求 `thoughtSignature` 的 Gemini 3+/4+ 模型时还会将历史未签名工具调用展平为便携记录），重置 token 锚点，并在新模型窗口更小时自动压缩。

### 音频、视频与文档

模型能直接听音频、看视频或读 PDF 时，在 `input` 中声明：在 `"text"`、`"image"` 之外加上 `"audio"`、`"video"` 或 `"pdf"`（[ADR-0029](adr/0029-let-a-model-hear-and-watch-what-it-can-and-fold-it-like-an-image.md)）。这些媒体只通过 `google-generative-ai`、`google-vertex` 和 `google-interactions` 发送，其他 API 上这样配置会被拒绝。Pi 的内置目录给所有模型都只标了 text 和 image，因此内置 Gemini 模型也可以填写 `input`，它会替换目录中的列表。只声明在自己的线路上验证过的能力，因为网关可能丢掉模型本身支持的内容。不具备该能力的模型（包括独立的复盘或压缩模型）会在媒体的位置读到一行文字，例如 `(12s audio omitted: model does not support audio)`。

QQ、Telegram 与 Discord 的语音消息会随观察一起送给支持音频的模型直接听（在 QQ 上，不收音频的模型在启用 `fetch_ptt_text` 时仍可查看语音转写）。视频、音频文件和 PDF 在消息行里带编号（如 `[video 0]`、`[file paper.pdf, document 0]`），由数字生命通过 `view_event_media` 按需观看、收听或阅读；PDF 需要 `input` 里有 `"pdf"`。Discord CDN 的图片、音频、视频和 PDF 附件同样接入统一的 `view_event_image` 与 `view_event_media` 链路。以文件形式发送的图片会像普通图片一样被看到，超过 5 MB 的改为通过 `view_event_image` 按需查看；动图 GIF 与动态 WebP 会自动采样为多帧拼图，让视觉模型看到动态过程。QQ Ark/JSON 卡片会在聊天记录中展开标题、摘要与链接，封面可通过 `view_event_image` 按需查看；QQ 合并转发（`get_forward_msg`）会按 `timeZone` 展开为可读记录。QQ 中的纯 UTF-8 文本与代码文件（`[file notes.txt, text]`）可通过只读、复盘可用的 `<instanceId>__read_chat_file` 工具按需阅读（上限 256 KB）；QQ 文件下载地址通过 `get_group_file_url` 或 `get_private_file_url` 获取，而压缩包、Office 文档等其他二进制文件仍只显示文件名。会占用超过 `limits.contextTokens` 四分之一的文档会被拒绝。QQ 图片和视频消息自带的地址一天内就会失效，回看较早的图片或视频时会通过 `get_msg` 重新读取该消息以取得新地址，因此该操作需要保持启用。QQ 语音由 SnowLuma 服务端通过 `get_record` 转成 MP3，因此该操作需要保持启用，且服务端要装有音频转换工具；转换失败时，该行会注明语音无法读取。Telegram 需要启用 `getFile`。`limits.maxMedia`（默认 4）是一次观察自动附带的语音条数，设为 0 则全部改为按需播放；超过 `limits.maxMediaBytes`（默认 12000000）或长于 `limits.maxMediaSeconds`（默认 300）的媒体不会取给模型；例外是应用能给出播放地址的视频（如 B 站、小红书视频），会在这两个上限内分段观看：每段注明在哪里结束，`view_event_media` 带上 `from` 即可接着看。分段由 `ffmpeg` 剪出，常驻进程的 `PATH` 里需要有它；没有时，这类视频只有能整段放下才能看。如果当前思考用的模型不收视频（例如用 Claude 模型的复盘），改为看这一段的静帧：最多 `limits.maxImages` 张（不超过 10 张），没有动态和声音。模型不收的音频和文档不会去取。媒体字节不会写入数据库。

### 按需加载工具

所有可解析的模型默认按需加载低频原生工具（`model.deferredTools: "auto"`）：低频工具仅在指令中按名称与简介列出，模型通过 `find_tools` 请求后再声明（[ADR-0023](adr/0023-load-seldom-used-tools-on-demand.md)）。所有已启用工具始终可用，操作员的允许和拒绝规则不变。在 `compat` 声明支持对话中增量工具的路由（`supportsMidConvoSystemMessages` 配合对应 API 开关）或 `google-interactions` 上，Pi 会在对话中原地追加工具定义而不破坏前缀缓存；在其他路由上则按需刷新顶层工具列表。可将 `model.deferredTools` 设为 `"in-place-only"` 或 `"never"` 来调整策略。所有声明的工具 Schema 都会自动做跨供应商清洗；瞬时 429/5xx 错误会自动重试（`maxRetries`，默认 `2`），同时启用持久会话缓存亲和（`cacheRetention`，默认 `"short"`）、确定性图片缩放，以及上下文溢出的有界自动压缩恢复。

在管理页「凭据」或 `credentials.json` 中保存 `GEMINI_API_KEY`。原生适配器使用 `x-goog-api-key` 鉴权，调用 `models/{id}:streamGenerateContent`；`baseUrl` 必须包含 API 版本路径（通常为 `/v1beta`），也可包含网关的路径前缀。Gemini 的 `compat` 请留空，Pi 会将 `thinkingLevel` 映射为模型原生的思考等级或 token 预算。模型列表按原生格式翻页，并排除明确只支持 embedding 等其他方法的模型。参见 Google 的 [API 参考](https://ai.google.dev/api)和[模型列表参考](https://aistudio.google.com/api-reference/models/list-models)。原生支持适用于思考、复盘和压缩；`embedding` 与 `apps.drawing` 仍使用各自文档说明的 OpenAI 兼容接口。

### 继承与压缩

不设置 `review.model` 时，复盘跟随主模型。不设置 `compaction.model` 时，各自使用所属上下文的模型生成摘要；显式设置后，主思考与复盘都由该模型压缩，且可使用纯文本模型。删除 override 表示跟随，空模型对象或 `null` 无效。独立配置不会与其他模型逐字段合并，请求失败也不会自动切换模型。跟随模式下的摘要请求不主动开启额外推理；独立压缩模型使用自己的 `thinkingLevel`，默认 off。

复盘可独立设置 `review.limits.contextTokens` 和 `review.limits.outputReserveTokens`，未设置的字段跟随 `limits`。`compaction.contextTokens` 限制摘要请求窗口，默认跟随所属上下文的窗口配置，并受摘要模型实际窗口限制；`compaction.summaryMaxTokens` 限制包含来源引用的摘要长度。即使摘要模型窗口更大，结果仍必须放得回原上下文。校验命令会列出模型分配、缺少的凭据和不足的预算。输出预留包含推理量；Anthropic 按预算推理需要超过 1,024 tokens 的输出空间。

主思考上下文超过输入预算的 `compaction.idleRatio`（默认 85%），空闲满 `compaction.idleAfterMs`（默认 30 秒），且没有待处理的唤醒事件时，会在后台压缩。新消息可以继续使用现有上下文回复；摘要在请求边界或思考结束后，仅替换启动时选定的旧历史，保留当前尾部、新增对话和最新运行状态。只有超过完整输入预算时才等待已有摘要；没有可用摘要时，才在前台压缩。暂停、删除和上下文重置会使后台任务失效，应用重载维护会等待它结束。

管理页的「模型」支持三种用途、继承开关、预算、连接测试与能力探测。修改后重启生效；修改模型配置会平滑交接现有主工作上下文，只有修改指令、账号或工具集时才会新建工作上下文，记忆和持续状态始终保留。「状态总览 → 模型用量」分别展示最近 24 小时主思考、复盘及两者压缩的用量。所有尝试共用每日调用上限，每次重试只计一次。缺少的用量和旧记录的用途标为未知，SDK 中的零费用不代表免费。

## 可选能力

### 语义记忆 (`embedding`)

如需让数字生命按大家正在聊的内容想起记忆，将 `enabled` 设为 `true`，并把 `baseUrl` 和 `model` 指向兼容 OpenAI 的 embeddings 接口。自动回忆结合了语义相似度、淡忘加权、当前会话/参与者上下文增强与 45 秒短连发聚合。各个阈值都取决于模型：`threshold`（消息让它想起什么）、`searchThreshold`（主动 `recall` 时的几个关键词，得分通常更低）和 `stickerThreshold`（描述与大家所说相符的已存 QQ 表情，最多 `stickerLimit` 个，配合自适应阈值、防复读冷却以及在 `snowluma` 实例启用 `settings.features.stickers` 时的主动检索工具 `<instanceId>__search_stickers`）分别按 `qwen3-vl-embedding` 校准为 `0.65`、`0.55` 和 `0.65`，其他模型需要自行校准。在 `selfNames` 中列出别人对数字生命的称呼，避免一条消息因为提到它就匹配上所有提到它的记忆。不启用时，思考不会自动想起记忆，而主动调用 `recall` 仍支持基于 `Intl.Segmenter` 的中文与分词检索。

记忆复盘在累计达到 `memory.reflectionEveryEvents` 条实质性已处理事件（排除环境/连接类事件），或距上次复盘超过 `memory.reflectionMaxHours`（默认 `24` 小时）且存在未读实质聊天记录时触发，并对每个会话采用有界的 7 天回看窗口，避免暂停期间静默漏掉复盘范围。

### 图像生成 (`apps.drawing`)

如需让数字生命通过 `imagen` 生成或基于参考图修改、再创作图片（包括写实照片、插画、表情包和示意图，支持可选 `aspect_ratio` / `size`、最多 5 张作品库或聊天/动态事件里的参考图，以及可选透明背景），将 `apps.drawing.enabled` 设为 `true`，把 `apps.drawing.settings.baseUrl` 和 `apps.drawing.settings.model` 指向兼容 OpenAI 的 `/images/generations` 与 `/images/edits` 接口，凭据名称由 `apps.drawing.tokenEnv` 指定（默认 `MODEL_API_KEY`）。生成一张图要半分钟以上，完成后会作为一条观察回到数字生命那里；请求超过 `settings.timeoutMs` 即放弃。生成的图片保存在 `settings.dir`（默认是配置文件旁的 `data/drawings`，由 `apps.gallery` 自动继承），由作品库长期保存，不随聊天记忆过期清理。`drawing` 支持热重载，修改后执行 `apps reload drawing` 即可生效。生成次数不设上限，请自行留意接口额度。

### 自主生活 (`life`)

`enabled` 决定首次启动时是否开启自主生活，`allowFiction` 允许虚构日常。自主生活开启时，`freeTime` 会在聊天安静一段时间（每次在 `quietMinMs` 到 `quietMaxMs` 之间随机）后提供一次 life wake，与其他 life wake 至少相隔 `gapMs`，每天最多 `perDay` 次。按配置的 `timeZone` 每天首次生活唤醒会附带轻量、非强制性的日历提示（日期、星期、节气/节假日提示，以及未来 48 小时内到期的未完成承诺）。数字生命可在 `schedule_activity` 上标记 `rest: true` 暂缓空闲唤醒和未点名群聊，并可附带条件唤醒 `watch`（`people`、`conversations`、`keywords`），收到匹配事件时携休息期间的群聊记录提前醒来（[ADR-0016](adr/0016-hold-group-chat-while-resting.md)）。

### 限额 (`limits`)

示例配置中四项预算均为 `null`（不限制），填入正整数即启用。

| 键 | 启用后 |
| --- | --- |
| `modelCallsPerDay` | 当天（按配置的 `timeZone` 自然日 0 点起算，默认 `Asia/Shanghai`）模型调用达到该次数后停止思考，压缩与记忆复盘的调用也计入；事件照常接收并等待。 |
| `actionsPerHour` | 一小时内超出的对外行动会被拒绝，并告知数字生命。 |
| `runTimeoutMs` | 一轮思考超过该时长即中止。 |
| `maxTurnsPerRun` | 一轮思考达到该模型调用次数后结束。 |

`debounceMs`（默认 1200）和 `maxDelayMs`（默认 4000）控制聊天安静多久后才开始思考（0 表示立即开始）。可选的 `groupDebounceMs` 和 `groupMaxDelayMs` 省略时默认沿用 `debounceMs` / `maxDelayMs`；设大一些（如 `8000` / `20000`）可合并未点名的普通群聊，同时保持私聊与直接点名快速响应。`maxPreemptions`（默认 2）是连续几次允许新的、直接对数字生命说的消息让它重新决定，0 表示关闭。

### 会话策略 (`policies`)

可选的 `policies` 允许运营者按会话粒度限制思考与外发动作，同时完整保留感知（[ADR-0011](adr/0011-perceive-all-snowluma-push-events.md)、[ADR-0030](adr/0030-conversation-action-policies-and-ignored-actors.md)）：

- `policies.conversations` 将规范会话标识、四段通配符（如 `qq:123:group:*`）、会话类型（`group`、`private`、`channel`、`thread`）或 `*` 映射为 `"normal"`、`"addressed-only"` 或 `"observe-only"`（按精确度优先匹配）。受限会话的事件照常感知与存储；未点名消息不会唤醒思考，而 `observe-only` 会话中的外发社交动作会被清晰拦截，不修改核心人格。
- `policies.ignoredActors` 列出规范人物标识（如刷屏机器人 `"qq:user:2854196310"`），其消息按环境事件静默留存，不触发思考。

## 人设与系统提示词

在 `persona.md` 中描述数字生命的身份、世界观、性格和初始偏好。示例人设（[中文](../persona.example.md) · [English](../persona.example.en.md)）提供可逐段删改的完整角色，以及常见表达和相处习惯的写法。这些是可发展的初始倾向，不是所有人物都必须遵守的表达模板；平台活动和使用说明由各应用提供，不必写进人设。

内置系统提示词位于 [`src/prompts/system.md`](../src/prompts/system.md)，随运行时代码维护，与运营者的 `personaFile` 分开。提示词在启动时读取一次，`npm run build` 会将它复制到 `dist`。修改后重新构建并重启常驻进程；开发模式只需重启。如需修改提示词而不改动仓库文件，可将 `systemPromptFile` 指向自己的副本（可在[管理网页](#管理网页)中创建和编辑）。该文件会替代内置提示词，必须保留 `{{persona}}` 占位符和 `<!-- current-context -->` 一行，同样在重启后生效。

## 终端管理

构建后，使用 `npm start -- <命令> --config config.json` 执行以下命令：

| 命令 | 用途 |
| --- | --- |
| `validate` | 离线检查配置、应用（`settings`、`accountIdPattern`、`tools`）、模型与凭据 |
| `apps list` / `apps status` | 查看已配置/运行中的应用实例、待应用修改、已发现应用与诊断信息 |
| `apps reload [ID\|all]` | 在思考间隙热重载可热重载的应用实例，无需重启常驻进程 |
| `apps migrate [--dry-run]` | 停机一次性将旧版 `adapters`/`plugins`/`extensions` 配置迁移为统一 `apps` 格式 |
| `status` / `logs` / `health` | 查看持续状态、运行记录或运行/记忆健康诊断 |
| `backup [--out <目录>] [--keep <N>]` | 创建基于 SQLite `VACUUM INTO` 的在线热备份（含作品库、配置与提示词，严格排除凭据文件） |
| `pause` / `resume` | 暂停或恢复数字生命 |
| `life on` / `life off` | 开启或关闭自主生活 |
| `memory search <查询>` | 搜索记忆和个人笔记 |
| `memory show <ID>` | 查看记忆及其来源 |
| `person link\|unlink\|list` | 管理由运营者确认的跨平台人物标识关联 |

执行 `npm start -- help` 可查看全部命令，包括记忆修正和删除。修改核心配置或需重启类应用（`snowluma`、`telegram`、`discord`）后需重启常驻进程。

### 回放记忆

`replay` 回放过去的时刻，看当时的思考能看到哪些记忆：用的是那一刻持有的记忆，和思考现在运行的代码。它只读数据库，可以在常驻进程运行时执行；只对样本里的消息做 embedding，并把这些向量存到 `<样本文件>.vectors.json`。

```bash
npm start -- replay data/eval/cases.json --config config.json
```

样本文件是一个 JSON 数组，和私有数据放在一起。每个样本有 `id`；`triggers`，那次思考看到的事件 ID；`gold`，写下了这一刻所需内容的记忆 ID（任一版本均可）。当时没有任何记忆写下它时，`gold` 留空。`query` 是主动回忆时会用的查询，`did` 是数字生命当时实际的表现（`used`、`missed`、`wrong`），`where` 和 `note` 供标注者自己使用。把一条记忆写进 `gold` 前先读它：引用了某条事件不等于写下了那里发生的事。

每个样本的结果是 `supplied`（作为个人发展随思考提供）、`recalled`（自己想起）、`listed`（标题随思考列出，读一次即可）、`findable`（只有主动回忆能找到）、`missed`（持有但两者都够不着）或 `unrecorded`（没有记下）。报告只含 ID、计数、相似度和名次，不含记忆或消息的内容。

### 实时界面

```bash
npm start -- tui --config config.json
```

退出实时界面不会停止常驻进程。

实时界面默认以交流为主：收到的消息和数字生命的对外行动在一轮结束后仍然可见，工具过程与模型输出按需展开。模型输出标明“未发送到聊天”，消息行动分别显示已发送、等待远端回执、失败或结果未知。长正文默认预览八行，可展开全文。顶部显示连接与暂停状态，底部显示当前步骤耗时和上下文用量；配色适应终端的浅色、深色背景。新收到但尚未进入模型的事件放在待纳入区域。超过两分钟没有新输出会提示“等待较久”，这不代表已经确认卡住。

用 `Alt↑↓` 选择记录、`Tab` 展开详情，或用 `/details` 查看完整记录和流式进度；`/filter errors` 查看失败和结果未知的记录，`/filter all` 清除筛选。输入 `/` 浏览管理命令，用 `↑↓` 选择、`Tab` 补全，再按回车执行；`Esc` 关闭候选列表并保留输入。`/status` 查看调用与行动统计，`Esc` 关闭状态或帮助。

## 管理网页

```bash
npm start -- webui --config config.json
```

用网页完成同样的管理：实时状态和时间线、健康诊断与热备份、暂停与自主生活开关、配置与会话策略、统一应用/账号与全平台接口权限、记忆/日记/人物（含跨平台人物关联）、人格文件与数字生命自己的发展、系统提示词、模型供应商与费用/用量分析、离线评测与记忆回放，以及单独存储的凭据。它独立于常驻进程运行，永不执行外部应用代码（[ADR-0020](adr/0020-a-management-page-apart-from-the-daemon.md)），常驻进程重启时网页不断开；配置需要迁移或修复时也能打开网页处理。

- **访问：** 监听 `webui.host`:`webui.port`（默认 `127.0.0.1:8848`）；从其他机器访问请用 SSH 隧道，例如 `ssh -L 8848:127.0.0.1:8848 <服务器>`。将 `webui.tokenEnv` 指定的凭据值（默认名称 `WEBUI_TOKEN`）粘贴到登录框；凭据名称本身不是令牌。如果未配置令牌，每次启动会在终端或服务日志中打印临时令牌，将它粘贴到登录框即可。URL 查询参数中的令牌不再用于登录。
- **外观与分区：** 九个分区按三组组织整个工作台：总览与动态、记忆与人物（日记时间轴、含跨平台关联的人物目录与全量记忆检索）、作品画廊、人格与提示词（人格、成长与系统提示词）、用量与缓存（24 小时 / 7 天 / 30 天用量与缓存命中率趋势，单价可选保存在 `data/webui/pricing.json`）、评测与诊断（只读健康诊断与在线热备份、`main`/`review` 行为评测及 `data/webui/eval-history.json` 历史对比、以及 `data/webui/replay-drafts.json` 回放样本草稿）、模型与凭据、**应用与账号（Apps）**（取代原「能力与插件」页并移除运行配置中的原始 `adapters` JSON 编辑框，提供全部 / 聊天 / 线上生活 / 创作 / 工具分类筛选、**「+ 添加实例」**动态向导，以及跨 QQ、Telegram、Discord、B 站、小红书、音乐等所有平台的统一**「接口权限」**勾选面板）、运行配置。右上角「主题色」提供六组预设、自定义 HEX 颜色，以及浅色、深色、跟随系统三种显示模式；偏好保存在当前浏览器，立即生效，无需重启。时长字段可切换毫秒、秒、分钟、小时输入，保存时统一换算为毫秒。
- **保存：** 每次保存都按常驻进程的方式校验配置；如果文件在网页读取后被其他地方改过，会拒绝保存；配置、人格和提示词的历史版本保存在 `data/webui/history`。凭据不保存旧值，只在凭据文件中记录最近 100 次变更的名称、时间和操作。可热重载应用的设置可在「应用与账号」页通过「重载」应用，需重启类应用（`snowluma`、`telegram`、`discord`）和核心设置仍在重启常驻进程后生效。网页显示实际运行版本、待应用修改与重载结果，并提示是否延续工作上下文：修改人格、系统提示词、模型、账号或工具集会让工作上下文重新开始。
- **系统提示词：** 保存时写入 `config.json` 旁的 `system-prompt.md`（不在 git 中），并设置 `systemPromptFile`；不设置时使用内置提示词。内置提示词在你保存之后有更新时，网页会提示。
- **重启：** 把 `webui.service` 设为常驻进程的 systemd 用户服务名（例如 `qiuyue-digital-life.service`），就能在网页上启动、停止和重启它。重启可以等到没有思考和记忆整理在进行时再执行。
- **日志：** 状态总览的日志卡片只有在常驻进程的输出写入数据库旁的 `runtime.log` 时才会显示其内容，例如 `npm start -- run --config config.json >> data/runtime.log 2>&1`，或在服务单元中做同样的重定向。其下的运行记录来自数据库，无需设置。
- **凭据：** 网页会自动发现核心模型、embedding、WebUI 与所有已配置应用实例声明的凭据（`tokenEnv`、`traits.account.defaultTokenEnv` 以及 Schema 中的 `credential: true` 字段），展示掩码和来源；外部环境提供的凭据只读，新值只写入 `credentialsFile`。连接测试按与常驻进程相同的优先级读取最新文件；可热重载应用的凭据可通过重载对应实例生效，需重启类应用与核心模块的凭据仍需重启常驻进程，修改网页登录令牌还需重启管理网页。
- **供应商：** 网页把供应商端点保存在 `data/webui/providers.json`；选用某个供应商时，会把它的地址、API 和密钥变量复制到当前选择的主思考、复盘、压缩模型，或 `embedding`、`apps.drawing`。常驻进程只读 `config.json`。

## 作品库

管理页面的「作品库」展示自己生成的图片，支持搜索、日期/来源/标签筛选、收藏、归档、下载和删除。生成成功即保存原图和创作信息，不依赖发送成功；关闭 `apps.drawing` 后仍可使用旧作。`gallery` 是默认开启、可单独热重载的内置单例应用，默认继承 `apps.drawing.settings.dir`（缺省为 `data/drawings`，亦可在 `apps.gallery.settings.dir` 显式覆写）。模型使用 `search_drawings` 查找、`view_drawing` 看图、`update_drawing` 整理（含 `reference: true` 标记可复用的设定图或风格参考锚点），再把原来的 `drawing:<uuid>` 交给发送、空间、Discord 附件或表情工具。提示词与实际画面描述分开记录，语义检索复用 embedding，接口不可用时回退关键词。

图库条目以目录记录为准。启动时恢复已跟踪的中断生成任务和未完成的删除操作，不再导入旧事件或未登记的图片文件；已有目录记录和原图继续可用。归档可恢复；删除会永久清除图片、缩略图和搜索索引，并在历史中保留已删除状态。服务停止时仍可浏览和下载，修改需要服务和 `gallery` 应用运行。`apps.gallery: false` 停用图库工具和索引，不删除作品。新增内置代码需要重新构建并重启一次，之后可用 `apps reload gallery` 应用开关与设置变更。

## 应用与迁移

所有内置与外部平台和能力均由 `config.json` 的四个顶层字段统一管理：`appsDirectory`（默认 `"apps"`）、`appsDataDirectory`（默认 `"data/apps"`）、`appReloadTimeoutMs`（默认 `120000`）与 `apps`。

- **内置预装应用（7 个）：** `snowluma`（QQ，内置实例级 `settings.features: { stickers, faces, qzoneShare }`）、`telegram`、预装 `discord`（支持 64 位 Snowflake `accountId`）、`drawing`、`gallery`、`web-reader` 与 `web-search`。
- **可选外部应用（5 个）：** `packages/` 下的 `bilibili`、`xiaohongshu`、`music`、`voice-tts` 与 `searxng`。执行 `npm run build:apps` 构建至 `output/apps/<id>/`（含 `index.mjs`、`app.json`、`catalog.json`），再复制到 `apps/<id>/`。
- **离线迁移：** 使用旧版 `adapters`、`plugins`、`extensions`、`web`、`drawing` 或 `snowluma` 顶层键的安装，需先停止常驻进程和管理网页，使用 `npm run dev -- apps migrate --dry-run --config config.json` 预览后执行 `npm run dev -- apps migrate --config config.json`（自动生成 `0600` 备份并完整保留 SQLite 历史），再启动新版。

完整配置、工具命名、权限、App SDK v3 开发与[停机迁移说明](apps.zh.md#offline-migration)见[应用与账号说明](apps.zh.md)；B 站、小红书、音乐与歌词、开放联网搜索及语音合成的安装与使用见[外部线上生活](online-life.zh.md)。
