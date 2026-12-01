import { Icon } from '../icons.js';
import { api, Card, ConfigField, failed, html, Loading, PageHeader, SaveBar, t, Tabs, toast, useConfigDraft, useState } from '../lib.js';

/** The configuration sections that have no page of their own; apps, accounts, and model endpoints live on theirs. */
const sections = () => [
  ['apps', t('Apps runtime', '应用运行目录'), [
    { path: 'appsDirectory', label: t('External apps directory', '外部应用目录'), placeholder: 'apps', help: t('Directory containing operator-installed external apps (each in apps/<appId>/ with app.json, optional catalog.json, and index.mjs).', '存放外部应用包的目录（每个应用位于 apps/<appId>/，含 app.json、可选 catalog.json 与 index.mjs）。') },
    { path: 'appsDataDirectory', label: t('App data directory', '应用数据目录'), placeholder: 'data/apps', help: t('Base directory for per-instance isolated storage (data/apps/<instanceId>/).', '各应用实例的隔离数据根目录（按实例存放在 data/apps/<instanceId>/）。') },
    { path: 'appReloadTimeoutMs', type: 'ms', min: 100, max: 900000, label: t('Hot-reload timeout (ms)', '热重载超时（毫秒）'), help: t('Maximum time to wait for in-flight thoughts and reviews before aborting a hot reload (100 ms – 15 min).', '热重载等待当前思考与复盘结束的最长时限（100 毫秒 – 15 分钟）。') },
  ]],
  ['life', t('Life', '自主生活'), [
    { path: 'timeZone', label: t('Time zone (IANA)', '时区（IANA）'), placeholder: 'Asia/Shanghai', help: t('Used for chat records, calendar rhythm, and daily call budgets (e.g. Asia/Shanghai, America/New_York, UTC).', '用于聊天记录时间、日程节律与每日调用上限统计（例如 Asia/Shanghai、UTC）。') },
    { path: 'life.enabled', type: 'bool', label: t('Life on at first start', '首次启动时开启自主生活'), help: t('Only the first start reads this; afterwards use the switch on the status page.', '只在第一次启动时读取；之后用状态页的开关。') },
    { path: 'life.allowFiction', type: 'bool', label: t('Allow fictional daily life', '允许虚构日常'), warn: t('Part of the system prompt: changing it starts a fresh working context.', '属于系统提示词：修改后工作上下文会重新开始。') },
    { path: 'life.minWakeMs', type: 'ms', label: t('Shortest wake interval (ms)', '最短唤醒间隔（毫秒）') },
    { path: 'life.freeTime.enabled', type: 'bool', label: t('Offer free time when chats go quiet', '聊天安静时提供空闲时间') },
    { path: 'life.freeTime.quietMinMs', type: 'ms', label: t('Quiet at least (ms)', '安静至少（毫秒）'), help: t('Each quiet stretch lasts a random time between these two.', '每次安静的时长在这两个值之间随机。') },
    { path: 'life.freeTime.quietMaxMs', type: 'ms', label: t('Quiet at most (ms)', '安静至多（毫秒）') },
    { path: 'life.freeTime.gapMs', type: 'ms', label: t('Gap from other life wakes (ms)', '与其他生活唤醒的间隔（毫秒）') },
    { path: 'life.freeTime.perDay', type: 'int', label: t('Free-time wakes per day', '每天空闲唤醒次数') },
  ]],
  ['policies', t('Conversation policies', '会话策略与过滤'), [
    { path: 'policies.conversations', type: 'json', label: t('Per-conversation rules', '分会话参与策略'), help: t('Map canonical conversation refs, wildcards (e.g. qq:900:group:*), types (group|private|channel|thread), or "*" to { "mode": "normal" | "addressed-only" | "observe-only" } (ADR-0030).', '将规范会话标识、通配符（如 qq:900:group:*）、类型或 "*" 映射到 { "mode": "normal" | "addressed-only" | "observe-only" }（ADR-0030）。') },
    { path: 'policies.ignoredActors', type: 'list', label: t('Ignored noisy actors', '静默忽略的账号（机器人等）'), help: t('Canonical person refs (one per line, e.g. qq:user:2854196310) whose messages are saved without waking thoughts.', '每行一个规范人物标识（如 qq:user:2854196310）；其消息仍会保存，但不会触发思考。') },
  ]],
  ['limits', t('Pace and limits', '节奏与限额'), [
    { path: 'limits.batchSize', type: 'int', label: t('Events per observation', '每次观察的事件数') },
    { path: 'limits.debounceMs', type: 'ms', label: t('Quiet before thinking (ms)', '开始思考前的静默（毫秒）'), help: t('0 starts at once. Used for private chats and direct mentions.', '0 表示立即开始，用于私聊与直接 @ 提及。') },
    { path: 'limits.maxDelayMs', type: 'ms', label: t('Longest wait before thinking (ms)', '开始思考前最长等待（毫秒）') },
    { path: 'limits.groupDebounceMs', type: 'ms', label: t('Unaddressed group quiet wait (ms)', '未 @ 群聊静默防抖（毫秒）'), help: t('Optional longer debounce for unaddressed group chatter; unset follows debounceMs.', '可选，针对未 @ 她的群聊闲聊延长防抖以减少碎轮次；留空则跟随 debounceMs。') },
    { path: 'limits.groupMaxDelayMs', type: 'ms', label: t('Unaddressed group max wait (ms)', '未 @ 群聊最长等待（毫秒）'), help: t('Optional upper bound for unaddressed group batching; unset follows maxDelayMs.', '可选，未 @ 群聊合批的最长等待时间；留空则跟随 maxDelayMs。') },
    { path: 'limits.ambientDelayMs', type: 'ms', label: t('Ambient events wait (ms)', '次要事件等待（毫秒）'), help: t('How long typing notices and reactions wait for something else before being observed alone.', '“正在输入”、表情回应等次要事件在单独被观察前最多等待多久。') },
    { path: 'limits.maxPreemptions', type: 'int', label: t('Preemptions in a row', '连续打断次数'), help: t('0 turns preemption off.', '0 表示关闭打断。') },
    { path: 'limits.tickMs', type: 'ms', label: t('Scheduler tick (ms)', '调度间隔（毫秒）') },
    { path: 'limits.modelCallsPerDay', type: 'int', nullable: true, label: t('Model calls per day', '每日模型调用上限'), help: t('Counted by the configured timeZone day.', '按配置的时区自然日计算。') },
    { path: 'limits.actionsPerHour', type: 'int', nullable: true, label: t('Actions per hour', '每小时行动上限') },
    { path: 'limits.runTimeoutMs', type: 'ms', nullable: true, label: t('Thought timeout (ms)', '单次思考超时（毫秒）') },
    { path: 'limits.maxTurnsPerRun', type: 'int', nullable: true, label: t('Turns per thought', '每次思考的轮数上限') },
    { path: 'limits.maxImages', type: 'int', label: t('Images per observation', '每次观察的图片数') },
    { path: 'limits.maxMedia', type: 'int', label: t('Voice messages per observation', '每次观察的语音数'), help: t('Heard unasked by a model that takes audio; 0 leaves every one to be played on request.', '支持音频的模型会自动听到；0 表示全部改为按需播放。') },
    { path: 'limits.maxMediaBytes', type: 'int', label: t('Largest audio or video, or part of a long video (bytes)', '单个音视频或长视频每段的大小上限（字节）') },
    { path: 'limits.maxMediaSeconds', type: 'int', label: t('Longest audio or video, or part of a long video (seconds)', '单个音视频或长视频每段的时长上限（秒）') },
    { path: 'limits.contextTokens', type: 'int', label: t('Context window used (tokens)', '使用的上下文窗口（tokens）') },
    { path: 'limits.outputReserveTokens', type: 'int', label: t('Output reserve (tokens)', '输出预留（tokens）') },
    { path: 'limits.contextSafetyTokens', type: 'int', label: t('Safety margin (tokens)', '安全余量（tokens）') },
  ]],
  ['compaction', t('Context compaction', '上下文整理'), [
    { path: 'compaction.keepRecentTokens', type: 'int', label: t('Recent tokens kept', '保留最近的 tokens') },
    { path: 'compaction.summaryMaxTokens', type: 'int', label: t('Summary length limit (tokens)', '摘要长度上限（tokens）') },
    { path: 'compaction.retries', type: 'int', min: 0, max: 3, label: t('Retries', '重试次数') },
    { path: 'compaction.idleRatio', type: 'number', step: 0.01, label: t('Compact when idle above (ratio)', '空闲时整理阈值（比例）') },
    { path: 'compaction.idleAfterMs', type: 'ms', label: t('Idle after (ms)', '空闲判定（毫秒）') },
  ]],
  ['memory', t('Memory', '记忆'), [
    { path: 'memory.retentionDays', type: 'int', label: t('Raw records kept (days)', '原始记录保留（天）') },
    { path: 'memory.recallLimit', type: 'int', label: t('Recall results', '回忆结果数') },
    { path: 'memory.recentEvents', type: 'int', label: t('Recent events in a snapshot', '快照中的最近事件数') },
    { path: 'memory.reflectionEveryEvents', type: 'int', label: t('Review every N events', '每多少事件整理一次记忆') },
    { path: 'memory.reflectionMaxHours', type: 'int', label: t('Review at least every N hours', '最长复盘间隔（小时）'), help: t('Time-based backstop so quiet chats still get consolidated periodically.', '按时间兜底触发记忆复盘，避免低频聊天长期不被整理。') },
    { path: 'memory.experienceChars', type: 'int', label: t('Characters per experience', '每条经历的字数上限') },
    { path: 'memory.revisitBatch', type: 'int', label: t('Old experiences gone back over per batch, once (0 = off)', '一次性回看旧经历时每批的条数（0 为关闭）') },
  ]],
  ['development', t('Development size', '发展容量'), [
    { path: 'development.entryChars', type: 'int', label: t('Characters per entry', '每条习惯、惯例或印象的字数上限') },
    { path: 'development.scopeChars', type: 'int', label: t('Characters per scope', '每个范围的字数上限') },
    { path: 'development.personChars', type: 'int', label: t('Characters about a person in a thought', '每人随思考提供的印象字数') },
    { path: 'development.people', type: 'int', label: t('Impressions in view', '同时提供的印象数') },
    { path: 'development.recordLines', type: 'int', label: t('Chat record lines per read', '每次读取的聊天记录行数') },
  ]],
  ['webui', t('This page', '管理网页'), [
    { path: 'uiLanguage', type: 'select', label: t('Interface language', '界面语言'), options: [['en', 'English'], ['zh', '中文']], help: t('Restart the daemon and page after changing it.', '修改后重启常驻进程和管理网页。') },
    { path: 'webui.host', label: t('Listening address', '监听地址'), help: t('127.0.0.1 keeps it on this machine; reach it through an SSH tunnel.', '127.0.0.1 只在本机可访问，请通过 SSH 隧道打开。') },
    { path: 'webui.port', type: 'int', label: t('Port', '端口') },
    { path: 'webui.tokenEnv', label: t('Credential name', '凭据名称'), help: t('When unset, each start prints a new token.', '未设置时每次启动打印一个新令牌。') },
    { path: 'webui.service', label: t('systemd user unit', 'systemd 用户服务名'), help: t('Lets this page start, stop, and restart the daemon, e.g. qiuyue-digital-life.service.', '设置后网页可以启停、重启常驻进程，例如 qiuyue-digital-life.service。') },
  ]],
  ['files', t('Files', '文件路径'), [
    { path: 'credentialsFile', label: t('Credential file', '凭据文件'), help: t('Defaults to credentials.json beside config.json. An absolute path can keep it outside the checkout. Move existing credentials before changing this path.', '默认是 config.json 旁边的 credentials.json；可用绝对路径放在仓库外。更改路径前请先迁移已有凭据。') },
    { path: 'database', label: t('Database', '数据库') },
    { path: 'socket', label: t('Management socket', '管理套接字') },
    { path: 'personaFile', label: t('Persona file', '人格文件'), help: t('Edited on the persona page.', '内容在人格页编辑。') },
    { path: 'systemPromptFile', label: t('System prompt file', '系统提示词文件'), help: t('Unset uses the built-in prompt; the system prompt page sets it.', '不设置则使用内置提示词；在系统提示词页保存时会自动设置。') },
  ]],
];

function RawEditor({ form }) {
  const [text, setText] = useState(null);
  const [error, setError] = useState('');
  const current = form.draft ? JSON.stringify(form.draft, null, 2) : form.state.data.text;
  const apply = async () => {
    let parsed;
    try { parsed = JSON.parse(text ?? current); } catch (problem) { setError(problem.message); return; }
    setError('');
    if (form.raw) { form.replace(parsed); setText(null); toast(t('Applied to the draft; review and save below.', '已应用到草稿，请在下方检查并保存。')); return; }
    // The file on disk is not JSON, so there is no draft to merge into: check and save directly.
    try {
      const check = await api('/api/config/check', { method: 'POST', body: { raw: parsed } });
      if (!check.valid) { setError(check.error); return; }
      await api('/api/config', { method: 'PUT', body: { raw: parsed, hash: form.hash } });
      toast(t('Saved.', '已保存。'), 'ok'); setText(null); form.reload();
    } catch (problem) { failed(problem); }
  };
  return html`<${Card} title=${t('Raw JSON', '原始 JSON')} actions=${html`<button onClick=${apply} disabled=${text === null && Boolean(form.raw)}>${form.raw ? t('Apply to draft', '应用到草稿') : t('Check and save', '检查并保存')}</button>`}>
    <p class="muted small">${t('Every key, including ones without a form field. Keys the daemon does not know are kept as they are.', '包含所有键，也包括表单里没有的。常驻进程不认识的键会原样保留。')}</p>
    ${error ? html`<p class="note error">${error}</p>` : null}
    <textarea class="mono editor" spellcheck="false" value=${text ?? current} onInput=${event => setText(event.currentTarget.value)}></textarea>
  <//>`;
}

export function ConfigPage() {
  const form = useConfigDraft();
  const [tab, setTab] = useState('form');
  const [section, setSection] = useState('apps');
  if (!form.state.data) return html`<${Loading} state=${form.state} />`;
  const all = sections();
  return html`
    <${PageHeader} title=${t('Configuration', '运行配置')} eyebrow="CONFIGURATION" description=${t('App directories, daily rhythm, conversation policies, memory budgets, and operating limits.', '统一管理应用目录、生活节奏、会话策略、记忆容量与运行边界。')}>
      <a class="button ghost" href="#/apps">${t('Apps & accounts ↗', '应用与账号 ↗')}</a>
      <a class="button ghost" href="#/models">${t('Models & keys ↗', '模型与凭据 ↗')}</a>
    <//>
    ${form.error ? html`<p class="note error">${t('The configuration on disk does not load: ', '磁盘上的配置无法加载：')}${form.error}</p>` : null}
    <div class="card callout-card">
      <div class="row between wrap">
        <div class="row" style="gap:12px">
          <span class="callout-icon"><${Icon} name="apps" /></span>
          <div>
            <strong>${t('Manage platform accounts, app instances, and tool permissions', '统一管理平台账号、应用实例与接口权限')}</strong>
            <div class="muted small">${t('Built-in and external apps (QQ, Telegram, Discord, Bilibili, Xiaohongshu, Drawing, Web, etc.) are configured visually on the Apps & Accounts page.', '内置与外部应用（QQ、Telegram、Discord、B 站、小红书、画画、联网等）均在「应用与账号」页进行可视化配置与权限勾选。')}</div>
          </div>
        </div>
        <a class="button primary tiny" href="#/apps">${t('Open Apps & accounts ↗', '前往应用与账号 ↗')}</a>
      </div>
    </div>
    <p class="muted small">${t('Saved changes take effect when the daemon restarts. Grey values are defaults; ↺ goes back to one.', '保存后在常驻进程重启时生效。灰色的值是默认值，↺ 恢复默认。')}
      ${' '}${t('Models and credentials are on the Models & keys page; app instances and operation permissions on the Apps page.', '模型与凭据在「模型与凭据」页；应用实例和全平台接口权限在「应用与账号」页。')}</p>
    <${Tabs} value=${form.raw ? tab : 'raw'} onChange=${setTab} tabs=${[['form', t('Grouped settings', '分组配置')], ['raw', t('Raw JSON', '原始 JSON')]]} />
    <div hidden=${!form.raw || tab !== 'form'} class="config-layout">
      <nav class="toc" aria-label=${t('Configuration groups', '配置分类')}>${all.map(([id, title]) => html`<button key=${id} class=${section === id ? 'active' : ''} aria-pressed=${section === id} onClick=${() => setSection(id)}>${title}</button>`)}</nav>
      <div>${all.map(([id, title, fields]) => html`<section key=${id} hidden=${section !== id}><${Card} title=${title}><div class="fields">${[...fields].sort((a, b) => Number(b.type === 'bool') - Number(a.type === 'bool')).map(field => html`<${ConfigField} key=${field.path} form=${form} ...${field} />`)}</div><//></section>`)}</div>
    </div>
    <div hidden=${Boolean(form.raw) && tab !== 'raw'}><${RawEditor} form=${form} /></div>
    <${SaveBar} form=${form} />`;
}
