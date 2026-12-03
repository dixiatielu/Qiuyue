import { Icon } from '../icons.js';
import {
  api,
  Badge,
  Card,
  ContextNote,
  EmptyState,
  failed,
  html,
  Loading,
  Modal,
  PageHeader,
  StatTile,
  Toggle,
  t,
  time,
  toast,
  useAsync,
  useEffect,
  useMemo,
  useState,
} from '../lib.js';

const INSTANCE_ID_RE = /^[a-z][a-z0-9_]{0,23}$/;
const CATEGORIES = ['all', 'chat', 'social', 'creative', 'utility'];

const categoryLabel = cat => ({
  all: t('All', '全部'),
  chat: t('Chat', '聊天'),
  social: t('Social', '线上生活'),
  creative: t('Creative', '创作'),
  utility: t('Utility', '工具'),
})[cat] ?? cat;

const categoryIcon = cat => ({
  chat: 'chat',
  social: 'social',
  creative: 'creative',
  utility: 'utility',
})[cat] ?? 'apps';

const stateBadge = (inst, daemonRunning) => {
  if (!daemonRunning) {
    if (inst.state === 'failed') return { kind: 'bad', text: t('Error', '异常') };
    if (!inst.enabled) return { kind: '', text: t('Disabled', '已停用') };
    return { kind: 'warn', text: t('Daemon stopped', '服务未运行') };
  }
  if (inst.state === 'running') {
    if (inst.pending && inst.restartRequired) return { kind: 'warn', text: t('Restart required', '需重启生效') };
    return { kind: 'ok', text: t('Running', '运行中') };
  }
  if (inst.state === 'failed') return { kind: 'bad', text: t('Error', '异常') };
  if (inst.state === 'disabled') {
    if (inst.pending && inst.restartRequired) return { kind: 'warn', text: t('Restart required', '需重启生效') };
    return { kind: '', text: t('Disabled', '已停用') };
  }
  if (inst.state === 'unloaded') {
    return inst.restartRequired
      ? { kind: 'warn', text: t('Restart required', '需重启生效') }
      : { kind: 'info', text: t('Pending load', '待加载') };
  }
  return { kind: '', text: inst.state };
};

const permitted = tools => name => !(tools?.deny ?? []).includes(name) && (tools?.allow === '*' || (tools?.allow ?? []).includes(name));

function suggestInstanceId(appId, takenSet) {
  const prefixMap = {
    snowluma: 'qq',
    telegram: 'telegram',
    discord: 'discord',
    bilibili: 'bili',
    xiaohongshu: 'xhs',
    music: 'music',
    'voice-tts': 'voice',
    searxng: 'searxng',
  };
  const prefix = (prefixMap[appId] ?? appId.replace(/[^a-z0-9]/g, '_')).replace(/_+/g, '_').replace(/^_|_$/g, '').slice(0, 16) || 'app';
  const main = `${prefix}_main`;
  if (!takenSet.has(main) && INSTANCE_ID_RE.test(main) && !main.includes('__')) return main;
  for (let i = 2; i < 100; i++) {
    const candidate = `${prefix}_${i}`;
    if (!takenSet.has(candidate) && INSTANCE_ID_RE.test(candidate) && !candidate.includes('__')) return candidate;
  }
  return '';
}

function validateInstanceIdInput(id, takenSet) {
  if (!id) return t('Instance ID is required.', '请填写实例 ID。');
  if (id === 'all') return t('"all" is reserved.', '“all”为保留字，不能作为实例 ID。');
  if (id.includes('__')) return t('Instance ID cannot contain "__".', '实例 ID 不能包含双下划线“__”。');
  if (!INSTANCE_ID_RE.test(id)) return t('Use 1–24 lowercase letters, digits, or single underscores, starting with a letter.', '须以小写字母开头，1–24 位小写字母、数字或单下划线。');
  if (takenSet.has(id)) return t(`Instance "${id}" already exists.`, `实例“${id}”已存在。`);
  return '';
}

function validateAccountIdInput(accountId, accountTrait, enabled) {
  if (!accountTrait) return '';
  const trimmed = (accountId ?? '').trim();
  if (!trimmed) {
    return enabled && accountTrait.required !== false
      ? t(`Account ID is required for platform "${accountTrait.platform}" when enabled.`, `启用时必须填写 ${accountTrait.platform} 平台账号 ID。`)
      : '';
  }
  if (accountTrait.accountIdPattern) {
    try {
      if (!new RegExp(accountTrait.accountIdPattern).test(trimmed)) {
        return t(`Must match pattern /${accountTrait.accountIdPattern}/.`, `格式须匹配 /${accountTrait.accountIdPattern}/。`);
      }
    } catch { /* ignore invalid regex */ }
  }
  return '';
}

function formatMsHint(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return '';
  if (ms >= 3_600_000 && ms % 3_600_000 === 0) return `= ${ms / 3_600_000}${t('h', ' 小时')}`;
  if (ms >= 60_000 && ms % 60_000 === 0) return `= ${ms / 60_000}${t('m', ' 分钟')}`;
  if (ms >= 1000) return `= ${(ms / 1000).toFixed(ms % 1000 === 0 ? 0 : 1)}${t('s', ' 秒')}`;
  return '';
}

const APP_ZH_META = {
  snowluma: ['QQ (SnowLuma)', '通过 SnowLuma OneBot WebSocket 接入 QQ 账号，内置整合收藏表情、系统表情与空间分享。'],
  telegram: ['Telegram', '通过 Telegram Bot API HTTP、文件上传与可选长轮询接入机器人账号。'],
  discord: ['Discord', '通过 Discord Gateway v10 与 REST API v10 接入机器人账号。'],
  drawing: ['图像生成 (Drawing)', '通过兼容 OpenAI 的接口异步生成或基于参考图编辑图片（imagen）。'],
  gallery: ['作品画廊 (Gallery)', '持久化管理数字生命自己创作的画作，支持语义/关键词检索与跨平台复用。'],
  'web-reader': ['网页阅读 (Web Reader)', '带 SSRF 防护的公开网页正文 Markdown 提取与分页阅读（read_webpage）。'],
  'web-search': ['联网搜索 (Web Search)', '通过可配置的搜索接口检索公开网页信息（search_web）。'],
  bilibili: ['B 站', '搜索、查看关注 UP 主动态并阅读视频简介、字幕和评论，分段观看视频，支持登录账号点赞/收藏及转发 QQ 小程序卡片。'],
  xiaohongshu: ['小红书', '通过已登录的 xiaohongshu-mcp 搜索、图文一起阅读、解析短链、分段观看视频笔记，支持原生点赞/收藏并向 QQ 分享链接。'],
  music: ['音乐与歌词', '搜索歌曲与歌手、阅读歌词、维护本地听歌记录，并提供 30 秒音频试听（可选对接自建网易云接口）与 QQ 分享。'],
  searxng: ['开放联网搜索', '可切换后端的联网搜索应用，支持自建 SearXNG 以及 Tavily、博查（Bocha）、Brave Search 预设。'],
  'voice-tts': ['自定义语音合成 (Voice TTS)', '通过兼容 OpenAI 的 /audio/speech 接口异步合成自定义语音，维护本地语音库，试听后发送到 QQ 或 Telegram。'],
};

function localizeApp(appId, name, description) {
  const zh = APP_ZH_META[appId];
  if (!zh) return { name, description };
  return {
    name: name ? t(name, zh[0]) : t(appId, zh[0]),
    description: description ? t(description, zh[1]) : description,
  };
}

function localizeManifest(appId, manifest) {
  if (!manifest) return manifest;
  const loc = localizeApp(appId, manifest.name, manifest.description);
  return { ...manifest, name: loc.name, description: loc.description };
}

const SCHEMA_ZH_COMMON = {
  timeoutMs: ['请求超时（毫秒）'],
  requestGapMs: ['最小请求间隔（毫秒）'],
  requestsPerDay: ['每日请求上限（UTC）'],
  cooldownMs: ['限流冷却时间（毫秒）'],
  maxResults: ['单次最多返回条数'],
  maxBytes: ['单次最大响应字节数'],
  maxFileBytes: ['最大文件字节数'],
  maxMediaBytes: ['最大媒体字节数'],
  maxStreamBytes: ['流式响应最大字节数'],
  requestTimeoutMs: ['单次请求超时（毫秒）'],
  reconnect: ['断线自动重连'],
};

const SCHEMA_ZH_BY_APP = {
  snowluma: {
    url: ['SnowLuma WebSocket 地址', 'SnowLuma OneBot 服务端 WebSocket 地址（ws:// 或 wss://，不含凭据、查询参数或锚点）。'],
    groups: ['历史补查群号列表', '仅用于重连后补查群消息历史，可留空，不限制实时事件接收。'],
  },
  telegram: {
    url: ['Telegram API 地址'],
    receive: ['更新接收方式', 'polling 为长轮询拉取，manual 由显式 getUpdates 调用拉取。'],
    pollTimeoutSeconds: ['长轮询超时（秒）'],
  },
  discord: {
    apiBaseUrl: ['REST API 根地址'],
    gatewayUrl: ['Gateway WebSocket 地址'],
    intents: ['Gateway Intents 位掩码'],
    allowGuildIds: ['允许感知的服务器 ID 白名单', '留空表示感知全部已加入服务器；私信始终感知。'],
  },
  drawing: {
    baseUrl: ['图像接口 Base URL'],
    model: ['图像生成模型 ID'],
    dir: ['画作保存目录'],
    apiKeyEnv: ['API 凭据名称（可选回退）'],
  },
  gallery: {
    dir: ['作品库目录（可选覆盖）'],
  },
  'web-search': {
    searchUrl: ['搜索接口 URL'],
    searchKeyEnv: ['搜索凭据名称（可选回退）'],
  },
  bilibili: {
    cookieEnv: ['B 站 Cookie 凭据名称（可选回退）', '优先使用实例顶层 tokenEnv；公开视频可匿名读取，字幕、关注动态、点赞与收藏需登录 Cookie。'],
    favoriteFolderId: ['B 站收藏夹 ID', '0 表示唯一名为“默认收藏夹”的收藏夹；也可指定账号下的收藏夹 ID，keep 仅修改该收藏夹。'],
  },
  xiaohongshu: {
    baseUrl: ['小红书服务地址', '已部署并登录的 xpzouying/xiaohongshu-mcp HTTP 地址，支持本机服务。'],
    tokenEnv: ['服务鉴权凭据名称（可选回退）', '对应服务的 AUTH_TOKEN；优先使用实例顶层 tokenEnv，未开启鉴权可留空，切勿填浏览器 Cookie。'],
  },
  music: {
    country: ['iTunes 曲库地区', '两位大写国家或地区代码（如 CN、JP、US）。'],
    customApiBaseUrl: ['可选自建音乐接口地址', '留空仅使用公开 iTunes Search 与 LRCLIB；可填自建 NetEaseCloudMusicApi 地址（不跟随重定向）。'],
    apiKeyEnv: ['自定义接口凭据名称（可选）', '仅在 customApiBaseUrl 启用 Bearer 鉴权时使用；可由顶层 tokenEnv 覆盖。'],
  },
  searxng: {
    provider: ['搜索后端', '可选 searxng（自建 JSON API）、tavily、bocha 或 brave。'],
    baseUrl: ['SearXNG 服务地址', '仅 provider 为 searxng 时使用（支持本机或内网地址，不跟随重定向）；其余后端固定请求官方 HTTPS 接口。'],
    apiKeyEnv: ['搜索 API 凭据名称', '在凭据页保存密钥值；tavily、bocha、brave 必填，searxng 仅在开启 Bearer 鉴权时使用。'],
    language: ['默认语言（可选）', '例如 zh-CN 或 en-US；留空表示不限定语言。'],
  },
  'voice-tts': {
    baseUrl: ['TTS 接口 Base URL', '兼容 OpenAI 的接口根地址（请求 <baseUrl>/audio/speech），例如 https://api.openai.com/v1 或本地语音网关。'],
    model: ['语音模型 ID'],
    voice: ['默认音色 / 说话人 ID'],
    format: ['默认音频格式', '可选 mp3、ogg（Ogg Opus）或 wav；Telegram sendVoice 与原生听觉模型均支持 mp3 与 ogg。'],
    speed: ['默认语速（0.25 - 4.0）'],
    apiKeyEnv: ['TTS API 凭据名称', '在凭据页保存密钥值；无需鉴权的本地网关可留空，也可由顶层 tokenEnv 覆盖。'],
    timeoutMs: ['单次合成超时（毫秒）'],
    requestsPerDay: ['每日合成次数上限（UTC）'],
    allowLocalBaseUrl: ['允许访问本机 / 内网 TTS 网关', '默认关闭（仅允许公网 IP 防护 SSRF）；对接本机或局域网语音网关时显式开启。'],
  },
};

function localizedSchemaMeta(appId, key, prop, parentKey) {
  if (parentKey === 'features') {
    const featureMap = {
      stickers: [t('Stickers', '收藏表情'), t('Enable add_custom_face description enhancement, search_stickers, vector recall, and chat annotations.', '启用 add_custom_face 描述增强、search_stickers、表情向量检索与聊天标注。')],
      faces: [t('System Faces', 'QQ 系统表情'), t('Enable view_face, system face name resolution, and automatic face image lookup.', '启用 view_face、系统表情名称解析与自动补图。')],
      qzoneShare: [t('Qzone Share', 'QQ 空间分享'), t('Enable share_qzone_post for sharing Qzone posts as signed QQ cards.', '启用 share_qzone_post，将空间动态作为签名卡片分享至聊天。')],
    };
    if (featureMap[key]) return { title: featureMap[key][0], description: featureMap[key][1] };
  }
  if (key === 'features' && prop?.type === 'object') {
    return { title: t(prop.title ?? 'Features', 'QQ 伴生能力'), description: prop.description ?? '' };
  }
  const zh = SCHEMA_ZH_BY_APP[appId]?.[key] ?? SCHEMA_ZH_COMMON[key];
  return {
    title: zh?.[0] ? t(prop?.title ?? key, zh[0]) : (prop?.title ?? key),
    description: zh?.[1] ? t(prop?.description ?? '', zh[1]) : (prop?.description ?? ''),
  };
}

/** Recursively renders JSON Schema properties (`configSchema` + `defaults`) as native controls. */
function SchemaFields({ appId = '', schema, defaults, value, onChange, secretMap, prefix = 'schema', parentKey = '' }) {
  const [draftTexts, setDraftTexts] = useState({});
  if (!schema || typeof schema !== 'object' || !schema.properties) return null;
  const entries = Object.entries(schema.properties);
  const requiredSet = new Set(Array.isArray(schema.required) ? schema.required : []);
  const currentObj = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const defaultObj = defaults && typeof defaults === 'object' && !Array.isArray(defaults) ? defaults : {};

  const setKey = (key, nextVal) => {
    const next = { ...currentObj };
    if (nextVal === undefined) delete next[key];
    else next[key] = nextVal;
    onChange(next);
  };

  const scalarEntries = entries.filter(([, prop]) => !(prop?.type === 'object' && prop?.properties));
  const nestedEntries = entries.filter(([, prop]) => prop?.type === 'object' && prop?.properties);

  return html`<div class="stack-sm">
    ${scalarEntries.length ? html`<div class="fields">
      ${scalarEntries.map(([key, prop]) => {
        const fieldId = `${prefix}-${key}`;
        const meta = localizedSchemaMeta(appId, key, prop, parentKey);
        const rawVal = currentObj[key];
        const fallback = defaultObj[key];
        const unset = rawVal === undefined;
        const shown = unset ? fallback : rawVal;
        const isReq = requiredSet.has(key);
        const type = Array.isArray(prop.type) ? prop.type[0] : prop.type;

        let control;
        let extraHelp = null;

        if (type === 'boolean') {
          control = html`<${Toggle} id=${fieldId} value=${Boolean(shown)} onChange=${next => setKey(key, next)} />`;
        } else if (Array.isArray(prop.enum)) {
          control = html`<select id=${fieldId} value=${shown ?? ''} onChange=${event => setKey(key, event.currentTarget.value)}>
            ${prop.enum.map(opt => html`<option key=${String(opt)} value=${String(opt)}>${String(opt)}</option>`)}
          </select>`;
        } else if (type === 'integer' || type === 'number') {
          const isFloat = type === 'number';
          const numHint = key.endsWith('Ms') ? formatMsHint(typeof shown === 'number' ? shown : fallback) : '';
          control = html`<div class="row">
            <input id=${fieldId} type="number" class="num"
              value=${rawVal === undefined ? '' : rawVal}
              placeholder=${fallback === undefined ? '' : String(fallback)}
              min=${prop.minimum} max=${prop.maximum} step=${isFloat ? 'any' : 1}
              onInput=${event => {
                const str = event.currentTarget.value.trim();
                if (str === '') setKey(key, undefined);
                else {
                  const parsed = isFloat ? Number(str) : Number.parseInt(str, 10);
                  if (Number.isFinite(parsed)) setKey(key, parsed);
                }
              }} />
            ${numHint ? html`<span class="muted small nowrap">${numHint}</span>` : null}
          </div>`;
        } else if (type === 'array' && (prop.items?.type === 'integer' || prop.items?.type === 'number' || prop.items?.type === 'string')) {
          const isNumericItem = prop.items?.type === 'integer' || prop.items?.type === 'number';
          const isIntegerItem = prop.items?.type === 'integer';
          const currentStr = Array.isArray(shown) ? shown.join('\n') : '';
          const draft = draftTexts[key];
          const parseItems = txt => {
            const items = txt.split(/[\n,]+/).map(item => item.trim()).filter(Boolean);
            return isNumericItem
              ? items.map(item => (isIntegerItem && /^-?\d+$/.test(item) ? Number.parseInt(item, 10) : Number.isFinite(Number(item)) ? Number(item) : item))
              : items;
          };
          control = html`<textarea id=${fieldId} rows=${Math.min(6, Math.max(2, (draft ?? currentStr).split('\n').length + 1))}
            class="mono"
            placeholder=${isNumericItem ? t('One numeric ID per line', '每行一个数字 ID') : t('One item per line', '每行一项')}
            value=${draft ?? (unset ? '' : currentStr)}
            onInput=${event => {
              const txt = event.currentTarget.value;
              setDraftTexts(prev => ({ ...prev, [key]: txt }));
              setKey(key, parseItems(txt));
            }}
            onBlur=${() => {
              setDraftTexts(prev => { const next = { ...prev }; delete next[key]; return next; });
            }}></textarea>`;
        } else if (type === 'string' && prop.credential === true) {
          const envName = typeof shown === 'string' ? shown : '';
          const credInfo = envName ? secretMap.get(envName) : null;
          control = html`<input id=${fieldId} type="text" class="mono" list="apps-secret-names" spellcheck="false"
            value=${rawVal ?? ''} placeholder=${fallback === undefined ? '' : String(fallback)}
            onInput=${event => setKey(key, event.currentTarget.value.trim() || undefined)} />`;
          extraHelp = envName ? html`<div class="row wrap small" style="margin-top:2px">
            ${credInfo?.set
              ? html`<${Badge} kind="ok">${t('Credential set', '凭据已设置')} (${credInfo.source === 'environment' ? t('env', '环境变量') : t('file', '凭据文件')})<//>`
              : html`<${Badge} kind="warn">${t('Not set', '未设置')}<//> <a href="#/models/credentials">${t('Set in Credentials ↗', '去凭据页设置 ↗')}</a>`}
          </div>` : null;
        } else if (type === 'string') {
          control = html`<input id=${fieldId} type="text" spellcheck="false"
            value=${rawVal ?? ''} placeholder=${fallback === undefined ? '' : String(fallback)}
            onInput=${event => {
              const v = event.currentTarget.value;
              setKey(key, v === '' && fallback !== '' ? undefined : v);
            }} />`;
        } else {
          const currentJson = shown === undefined ? '' : JSON.stringify(shown, null, 2);
          const draft = draftTexts[key];
          let invalid = false;
          if (draft !== undefined && draft.trim()) {
            try { JSON.parse(draft); } catch { invalid = true; }
          }
          control = html`<textarea id=${fieldId} rows="4" class=${`mono ${invalid ? 'invalid' : ''}`}
            value=${draft ?? currentJson}
            onInput=${event => {
              const txt = event.currentTarget.value;
              setDraftTexts(prev => ({ ...prev, [key]: txt }));
              if (!txt.trim()) { setKey(key, undefined); return; }
              try { setKey(key, JSON.parse(txt)); } catch { /* wait until valid JSON */ }
            }}
            onBlur=${() => {
              const txt = draftTexts[key];
              if (txt === undefined) return;
              try {
                setKey(key, txt.trim() ? JSON.parse(txt) : undefined);
                setDraftTexts(prev => { const next = { ...prev }; delete next[key]; return next; });
              } catch { /* leave invalid JSON for user to fix */ }
            }}></textarea>`;
        }

        return html`<div key=${key} class=${`field ${type === 'boolean' ? 'field-bool' : ''} ${type === 'array' || type === 'object' ? 'wide' : ''}`.trim()}>
          <div class="field-label">
            <label for=${fieldId}>${meta.title}${isReq ? html` <span class="error">*</span>` : null}</label>
            ${unset && fallback !== undefined ? html`<${Badge}>${t('default', '默认')}<//>` : null}
            ${!unset && fallback !== undefined ? html`<button type="button" class="ghost tiny" title=${t('Reset to default', '恢复默认')} onClick=${() => setKey(key, undefined)}>↺</button>` : null}
          </div>
          <div class="field-control">${control}</div>
          ${extraHelp}
          ${meta.description ? html`<div class="field-help">${meta.description}</div>` : null}
        </div>`;
      })}
    </div>` : null}

    ${nestedEntries.map(([key, prop]) => {
      const meta = localizedSchemaMeta(appId, key, prop, parentKey);
      return html`<fieldset key=${key} class="app-schema-group">
        <legend>${meta.title}</legend>
        ${meta.description ? html`<p class="muted small" style="margin:0 0 10px">${meta.description}</p>` : null}
        <${SchemaFields}
          appId=${appId}
          schema=${prop}
          defaults=${defaultObj[key] ?? {}}
          value=${currentObj[key] ?? {}}
          onChange=${nextChild => setKey(key, nextChild)}
          secretMap=${secretMap}
          prefix=${`${prefix}-${key}`}
          parentKey=${key} />
      </fieldset>`;
    })}
  </div>`;
}

/** Universal multi-platform Tool Permissions modal (works for any App with `hasCatalog === true`). */
function PermissionsModal({ instance, configHash, onClose, onSaved }) {
  const catalog = useAsync(() => api(`/api/apps/${encodeURIComponent(instance.appId)}/catalog`), [instance.appId]);
  const [tools, setTools] = useState(() => structuredClone(instance.tools ?? { allow: '*', deny: [] }));
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState('');
  const [accessFilter, setAccessFilter] = useState('all');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const actions = catalog.data?.actions ?? [];
  const frequentSet = useMemo(() => new Set(catalog.data?.frequent ?? []), [catalog.data]);
  const categories = useMemo(() => {
    const counts = new Map();
    for (const action of actions) {
      const cat = action.category || 'general';
      counts.set(cat, (counts.get(cat) ?? 0) + 1);
    }
    return [...counts.entries()];
  }, [actions]);

  const isAllowed = permitted(tools);
  const allowedCount = actions.filter(action => isAllowed(action.name)).length;
  const readOnlyCount = actions.filter(action => action.readOnly).length;
  const dirty = JSON.stringify(tools) !== JSON.stringify(instance.tools ?? { allow: '*', deny: [] });

  const needle = query.trim().toLowerCase();
  const shown = useMemo(() => actions.filter(action => {
    const actionCat = action.category || 'general';
    if (category && actionCat !== category) return false;
    if (needle && !action.name.toLowerCase().includes(needle) && !(action.summary ?? '').toLowerCase().includes(needle) && !actionCat.toLowerCase().includes(needle)) return false;
    if (accessFilter === 'readonly') return action.readOnly;
    if (accessFilter === 'write') return !action.readOnly;
    if (accessFilter === 'allowed') return isAllowed(action.name);
    if (accessFilter === 'denied') return !isAllowed(action.name);
    return true;
  }), [actions, category, needle, accessFilter, tools]);

  const toggleOne = (name, allowOn) => {
    setTools(prev => {
      if (prev.allow === '*') {
        const deny = allowOn ? prev.deny.filter(item => item !== name) : [...new Set([...prev.deny, name])].sort();
        return { allow: '*', deny };
      }
      const allow = allowOn ? [...new Set([...prev.allow, name])].sort() : prev.allow.filter(item => item !== name);
      const deny = allowOn ? prev.deny.filter(item => item !== name) : prev.deny;
      return { allow, deny };
    });
  };

  const applyBulk = (targetActions, allowOn) => {
    const names = new Set(targetActions.map(a => a.name));
    setTools(prev => {
      if (prev.allow === '*') {
        const deny = allowOn
          ? prev.deny.filter(name => !names.has(name))
          : [...new Set([...prev.deny, ...names])].sort();
        return { allow: '*', deny };
      }
      const allow = allowOn
        ? [...new Set([...prev.allow, ...names])].sort()
        : prev.allow.filter(name => !names.has(name));
      const deny = allowOn ? prev.deny.filter(name => !names.has(name)) : prev.deny;
      return { allow, deny };
    });
  };

  const setAllowAll = () => setTools({ allow: '*', deny: [] });
  const setReadOnlyOnly = () => {
    const readOnlyNames = actions.filter(a => a.readOnly).map(a => a.name).sort();
    setTools({ allow: readOnlyNames, deny: [] });
  };
  const setDenyAll = () => setTools({ allow: [], deny: [] });

  const switchMode = mode => {
    if (mode === 'all') {
      const denied = actions.filter(a => !isAllowed(a.name)).map(a => a.name).sort();
      setTools({ allow: '*', deny: denied });
    } else {
      const allowed = actions.filter(a => isAllowed(a.name)).map(a => a.name).sort();
      setTools({ allow: allowed, deny: [] });
    }
  };

  const save = async () => {
    setSaving(true);
    setError('');
    try {
      const result = await api(`/api/apps/instances/${encodeURIComponent(instance.instanceId)}`, {
        method: 'PUT',
        body: { tools, hash: configHash },
      });
      toast(
        result.restartRequired
          ? t(`Saved permissions for ${instance.instanceId}. Restart the daemon to apply.`, `已保存 ${instance.instanceId} 的接口权限，重启常驻进程后生效。`)
          : t(`Saved permissions for ${instance.instanceId}. Hot-reload to apply now.`, `已保存 ${instance.instanceId} 的接口权限，可点击热重载立即生效。`),
        'ok',
      );
      await onSaved();
      onClose();
    } catch (err) {
      setError(err.message);
    } finally {
      setSaving(false);
    }
  };

  const source = catalog.data?.source;
  const shownAllowed = shown.filter(a => isAllowed(a.name)).length;

  return html`<${Modal} wide
    title=${`${instance.name} (${instance.instanceId}) · ${t('Tool Permissions', '接口权限')}`}
    onClose=${onClose}
    footer=${html`
      <span class="muted small spacer">
        ${dirty ? t('Unsaved permission changes', '有未保存的权限改动') : t('No unsaved changes', '暂无未保存改动')}
      </span>
      ${dirty ? html`<button class="ghost" disabled=${saving} onClick=${() => setTools(structuredClone(instance.tools ?? { allow: '*', deny: [] }))}>${t('Reset', '还原')}</button>` : null}
      <button class="ghost" disabled=${saving} onClick=${onClose}>${t('Cancel', '取消')}</button>
      <button class="primary" disabled=${saving || !catalog.data || !dirty} onClick=${save}>${saving ? t('Saving…', '保存中…') : t('Save permissions', '保存权限')}</button>
    `}>
    ${!catalog.data ? html`<${Loading} state=${catalog} />` : html`
      <div class="row between wrap">
        <div class="row wrap small muted">
          ${source ? html`<${Badge} kind="info">${source.name}${source.version ? ` · ${source.version}` : ''}${source.license ? ` (${source.license})` : ''}<//>` : null}
          <span>${t(`${allowedCount} of ${actions.length} allowed`, `已允许 ${allowedCount} / ${actions.length}`)}</span>
          <span>· ${t(`${readOnlyCount} read-only`, `${readOnlyCount} 个只读`)}</span>
        </div>
        <div class="segmented" role="group" aria-label=${t('Permission mode', '权限模式')}>
          <button type="button" class=${tools.allow === '*' ? 'active' : ''} onClick=${() => switchMode('all')}>${t('Allow all (*)', '全部允许 (*)')}</button>
          <button type="button" class=${tools.allow !== '*' ? 'active' : ''} onClick=${() => switchMode('allowlist')}>${t('Allowlist only', '仅允许白名单')}</button>
        </div>
      </div>

      ${error ? html`<p class="note error">${error}</p>` : null}

      <div class="row wrap perm-bulk-bar">
        <button type="button" class="ghost tiny" onClick=${setAllowAll}>${t('Allow all', '全部允许')}</button>
        <button type="button" class="ghost tiny" onClick=${setReadOnlyOnly}>${t('Read-only only', '仅允许只读')}</button>
        <button type="button" class="ghost tiny danger" onClick=${setDenyAll}>${t('Deny all', '全部拒绝')}</button>
        <span class="spacer"></span>
        ${(category || needle || accessFilter !== 'all') ? html`
          <button type="button" class="ghost tiny" onClick=${() => applyBulk(shown, true)}>${t(`Allow shown (${shown.length})`, `允许当前筛选 (${shown.length})`)}</button>
          <button type="button" class="ghost tiny danger" onClick=${() => applyBulk(shown, false)}>${t(`Deny shown (${shown.length})`, `拒绝当前筛选 (${shown.length})`)}</button>
        ` : null}
      </div>

      ${categories.length > 1 ? html`<div class="kind-pills" role="group" aria-label=${t('Operation categories', '接口分类')}>
        <button type="button" class=${`kind-pill ${category === '' ? 'active' : ''}`} onClick=${() => setCategory('')}>
          ${t('All categories', '全部分类')} <span>${actions.length}</span>
        </button>
        ${categories.map(([cat, count]) => html`
          <button key=${cat} type="button" class=${`kind-pill ${category === cat ? 'active' : ''}`} onClick=${() => setCategory(cat)}>
            ${cat} <span>${count}</span>
          </button>
        `)}
      </div>` : null}

      <div class="row wrap filters">
        <div class="search-field" style="flex:1;min-width:200px">
          <${Icon} name="search" />
          <input type="search" placeholder=${t('Search operation name or summary…', '搜索接口名称或说明…')} value=${query} onInput=${event => setQuery(event.currentTarget.value)} />
        </div>
        <select value=${accessFilter} onChange=${event => setAccessFilter(event.currentTarget.value)} aria-label=${t('Access filter', '读写与权限筛选')}>
          <option value="all">${t('All operations', '全部接口')}</option>
          <option value="readonly">${t('Read-only only', '仅只读')}</option>
          <option value="write">${t('Write / actions only', '仅写操作')}</option>
          <option value="allowed">${t('Allowed', '已允许')}</option>
          <option value="denied">${t('Denied', '已拒绝')}</option>
        </select>
        ${category ? html`
          <button type="button" class="ghost tiny" onClick=${() => applyBulk(actions.filter(a => (a.category || 'general') === category), true)}>
            ${t(`Allow "${category}"`, `允许分类「${category}」`)}
          </button>
          <button type="button" class="ghost tiny danger" onClick=${() => applyBulk(actions.filter(a => (a.category || 'general') === category), false)}>
            ${t(`Deny "${category}"`, `拒绝分类「${category}」`)}
          </button>
        ` : null}
      </div>

      <div class="small muted">${t(`Showing ${shown.length} operations (${shownAllowed} allowed).`, `当前显示 ${shown.length} 个接口（已允许 ${shownAllowed} 个）。`)}</div>

      <div class="table-wrap perm-table-wrap">
        <table class="table small">
          <thead>
            <tr>
              <th style="width:36px"></th>
              <th>${t('Operation', '接口名')}</th>
              <th>${t('Access', '类型')}</th>
              <th>${t('Category', '分类')}</th>
              <th>${t('Summary', '说明')}</th>
            </tr>
          </thead>
          <tbody>
            ${shown.length ? shown.map(action => {
              const checked = isAllowed(action.name);
              const qualified = instance.traits?.multiInstance ? `${instance.instanceId}__${action.name}` : action.name;
              return html`<tr key=${action.name} class=${checked ? '' : 'perm-row-denied'}>
                <td><input type="checkbox" aria-label=${action.name} checked=${checked} onChange=${event => toggleOne(action.name, event.currentTarget.checked)} /></td>
                <td class="mono nowrap">
                  <div><strong>${action.name}</strong>${frequentSet.has(action.name) ? html` <${Badge} kind="accent">${t('frequent', '高频')}<//>` : null}</div>
                  ${instance.traits?.multiInstance ? html`<div class="muted" style="font-size:11px">${qualified}</div>` : null}
                </td>
                <td class="nowrap">
                  ${action.readOnly
                    ? html`<${Badge} kind="ok">${t('read-only', '只读')}<//>`
                    : html`<${Badge} kind="warn">${t('write', '写操作')}<//>`}
                </td>
                <td class="nowrap"><span class="muted">${action.category || 'general'}</span></td>
                <td>${action.summary || '—'}</td>
              </tr>`;
            }) : html`<tr><td colspan="5" class="muted" style="text-align:center;padding:24px">${t('No operations match the current filter.', '当前筛选条件下没有匹配的接口。')}</td></tr>`}
          </tbody>
        </table>
      </div>
    `}
  <//>`;
}

/** Edit settings modal for any configured or auto-enabled App Instance. */
function InstanceEditorModal({ instance, template, secretMap, configHash, initialError = '', onClose, onSaved, onOpenPermissions }) {
  const traits = template?.traits ?? instance.traits ?? {};
  const manifest = template?.manifest;
  const [enabled, setEnabled] = useState(Boolean(instance.enabled));
  const [accountId, setAccountId] = useState(instance.accountId ?? '');
  const [tokenEnv, setTokenEnv] = useState(instance.rawTokenEnv ?? '');
  const [essentialMode, setEssentialMode] = useState(
    instance.essentialOverride === null || instance.essentialOverride === undefined
      ? 'default'
      : instance.essentialOverride ? 'true' : 'false',
  );
  const [settings, setSettings] = useState(() => structuredClone(instance.rawSettings ?? {}));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(initialError);

  const accountError = validateAccountIdInput(accountId, traits.account, enabled);
  const fallbackTokenEnv = instance.tokenEnv ?? traits.account?.defaultTokenEnv ?? '';
  const effectiveTokenEnv = tokenEnv.trim() || fallbackTokenEnv;
  const credInfo = effectiveTokenEnv ? secretMap.get(effectiveTokenEnv) : null;
  const showTokenEnv = Boolean(traits.account || instance.tokenEnv || instance.rawTokenEnv || manifest?.id === 'drawing' || manifest?.id === 'web-search' || Object.values(manifest?.configSchema?.properties ?? {}).some(p => p?.credential));

  const save = async () => {
    if (accountError) { setError(accountError); return; }
    setSaving(true);
    setError('');
    try {
      const payload = {
        enabled,
        essential: essentialMode === 'default' ? null : essentialMode === 'true',
        ...(traits.account ? { accountId: accountId.trim() || null } : {}),
        ...(showTokenEnv ? { tokenEnv: tokenEnv.trim() || null } : {}),
        settings,
        hash: configHash,
      };
      const result = await api(`/api/apps/instances/${encodeURIComponent(instance.instanceId)}`, {
        method: 'PUT',
        body: payload,
      });
      toast(
        result.restartRequired
          ? t(`Saved ${instance.instanceId}. Restart the daemon to apply changes.`, `已保存 ${instance.instanceId}，重启常驻进程后生效。`)
          : t(`Saved ${instance.instanceId}. Click Hot-reload to apply now.`, `已保存 ${instance.instanceId}，可点击热重载立即生效。`),
        'ok',
      );
      await onSaved();
      onClose();
    } catch (err) {
      setError(err.message);
    } finally {
      setSaving(false);
    }
  };

  return html`<${Modal} wide
    title=${`${instance.name} · ${instance.instanceId}`}
    onClose=${onClose}
    footer=${html`
      ${instance.hasCatalog ? html`<button class="ghost" disabled=${saving} onClick=${() => { onClose(); onOpenPermissions(instance); }}><${Icon} name="shield" />${t('Tool permissions…', '接口权限…')}</button>` : null}
      <span class="spacer"></span>
      <button class="ghost" disabled=${saving} onClick=${onClose}>${t('Cancel', '取消')}</button>
      <button class="primary" disabled=${saving || Boolean(accountError)} onClick=${save}>${saving ? t('Saving…', '保存中…') : t('Save settings', '保存设置')}</button>
    `}>
    <div class="row wrap small">
      <${Badge} kind=${instance.origin === 'builtin' ? 'info' : 'accent'}>${instance.origin === 'builtin' ? t('Built-in', '内置') : t('External', '外部')}<//>
      <${Badge}>${categoryLabel(instance.category)}<//>
      <${Badge} kind=${instance.reloadMode === 'hot' ? 'ok' : 'warn'}>${instance.reloadMode === 'hot' ? t('Hot-reload', '可热重载') : t('Restart required', '需重启生效')}<//>
      <span class="mono muted">${t('App:', '应用模板:')} ${instance.appId}</span>
    </div>
    ${manifest?.description ? html`<p class="muted small">${manifest.description}</p>` : null}
    ${error ? html`<p class="note error">${error}</p>` : null}

    <div class="fields">
      <div class="field field-bool">
        <div class="field-label"><label for="edit-enabled">${t('Enabled', '启用实例')}</label></div>
        <div class="field-control"><${Toggle} id="edit-enabled" value=${enabled} onChange=${setEnabled} /></div>
        <div class="field-help">${t('Disabled instances keep their settings and historical data without exposing tools.', '停用后保留配置与历史数据，不再提供工具或接收推送。')}</div>
      </div>

      ${traits.account ? html`<div class="field">
        <div class="field-label">
          <label for="edit-account">${t('Platform account ID', '平台账号 ID')} (${traits.account.platform})${traits.account.required !== false ? html` <span class="error">*</span>` : ''}</label>
          <${Badge}>${traits.account.required !== false ? t('required', '必填') : t('optional', '可选')}<//>
        </div>
        <input id="edit-account" class=${`mono ${accountError ? 'invalid' : ''}`} spellcheck="false" value=${accountId}
          placeholder=${traits.account.accountIdPattern ? `/${traits.account.accountIdPattern}/` : t('Account identifier', '平台账号标识')}
          onInput=${event => { setAccountId(event.currentTarget.value); setError(''); }} />
        ${accountError
          ? html`<div class="field-help warn">${accountError}</div>`
          : html`<div class="field-help">${traits.account.required === false
            ? t('Leave blank for anonymous mode when supported; set to bind a specific platform account.', '支持匿名模式时可留空；填写后绑定对应的平台账号。')
            : t(`Globally unique per platform (${traits.account.platform}:<accountId>).`, `同一平台下全局唯一（${traits.account.platform}:<accountId>）。`)}</div>`}
      </div>` : null}

      ${showTokenEnv ? html`<div class="field">
        <div class="field-label">
          <label for="edit-token-env">${t('Credential env var (tokenEnv)', '凭据环境变量名（tokenEnv）')}</label>
          ${!tokenEnv.trim() && fallbackTokenEnv ? html`<${Badge}>${t('default', '默认')}<//>` : null}
          ${credInfo?.set
            ? html`<${Badge} kind="ok">${t('set', '已设置')}<//>`
            : effectiveTokenEnv ? html`<${Badge} kind="warn">${t('missing', '未设置')}<//>` : null}
        </div>
        <input id="edit-token-env" class="mono" list="apps-secret-names" spellcheck="false" value=${tokenEnv}
          placeholder=${fallbackTokenEnv || 'APP_TOKEN'}
          onInput=${event => setTokenEnv(event.currentTarget.value)} />
        <div class="field-help">${t('Optional top-level override naming a secret in credentials.json or process env (leave blank to follow app defaults / settings credential field).', '可选顶层凭据变量名覆盖（留空则沿用应用默认或下方参数中的凭据字段；切勿直接填密钥明文）。')} <a href="#/models/credentials">${t('Manage credentials ↗', '管理凭据 ↗')}</a></div>
      </div>` : null}

      <div class="field">
        <div class="field-label"><label for="edit-essential">${t('Startup policy (essential)', '启动策略（核心必需）')}</label></div>
        <select id="edit-essential" value=${essentialMode} onChange=${event => setEssentialMode(event.currentTarget.value)}>
          <option value="default">${t(`Default (${traits.essential ? 'essential' : 'isolated'})`, `默认（${traits.essential ? '核心必需' : '故障隔离'}）`)}</option>
          <option value="true">${t('Essential (abort boot on failure)', '核心必需（启动失败则中止进程）')}</option>
          <option value="false">${t('Isolated (keep daemon running on failure)', '故障隔离（失败不影响其他应用）')}</option>
        </select>
        <div class="field-help">${t('Prevents missing primary chat accounts from resetting working context with a degraded tool set.', '核心社交账号设为必需可避免残缺工具集意外重置工作上下文。')}</div>
      </div>
    </div>

    ${manifest?.configSchema ? html`
      <div class="app-modal-section">
        <h3>${t('App settings', '应用参数设置')}</h3>
        <${SchemaFields}
          appId=${instance.appId}
          schema=${manifest.configSchema}
          defaults=${manifest.defaults ?? {}}
          value=${settings}
          onChange=${setSettings}
          secretMap=${secretMap}
          prefix=${`edit-${instance.instanceId}`} />
      </div>
    ` : null}
  <//>`;
}

/** "+ Add Instance" wizard modal for instantiating any `multiInstance: true` App template. */
function AddInstanceModal({ templates, takenIds, initialAppId, secretMap, configHash, onClose, onCreated }) {
  const multiTemplates = useMemo(() => templates.filter(tpl => tpl.traits?.multiInstance), [templates]);
  const [selectedAppId, setSelectedAppId] = useState(() => initialAppId && multiTemplates.some(x => x.id === initialAppId) ? initialAppId : (multiTemplates[0]?.id ?? ''));
  const template = multiTemplates.find(tpl => tpl.id === selectedAppId) ?? multiTemplates[0];

  const [instanceId, setInstanceId] = useState(() => template ? suggestInstanceId(template.id, takenIds) : '');
  const [enabled, setEnabled] = useState(true);
  const [accountId, setAccountId] = useState('');
  const [tokenEnv, setTokenEnv] = useState(() => template?.traits?.account?.defaultTokenEnv ?? '');
  const [essentialMode, setEssentialMode] = useState('default');
  const [settings, setSettings] = useState(() => structuredClone(template?.manifest?.defaults ?? {}));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const pickTemplate = nextAppId => {
    const next = multiTemplates.find(tpl => tpl.id === nextAppId);
    setSelectedAppId(nextAppId);
    setInstanceId(next ? suggestInstanceId(next.id, takenIds) : '');
    setAccountId('');
    setTokenEnv(next?.traits?.account?.defaultTokenEnv ?? '');
    setEssentialMode('default');
    setSettings(structuredClone(next?.manifest?.defaults ?? {}));
    setError('');
  };

  const idError = validateInstanceIdInput(instanceId.trim(), takenIds);
  const accountError = validateAccountIdInput(accountId, template?.traits?.account, enabled);
  const credInfo = tokenEnv.trim() ? secretMap.get(tokenEnv.trim()) : null;
  const showTokenEnv = Boolean(template?.traits?.account || Object.values(template?.manifest?.configSchema?.properties ?? {}).some(p => p?.credential));

  const submit = async () => {
    if (!template || idError || accountError) return;
    setSaving(true);
    setError('');
    try {
      const payload = {
        instanceId: instanceId.trim(),
        app: template.id,
        enabled,
        ...(essentialMode !== 'default' ? { essential: essentialMode === 'true' } : {}),
        ...(template.traits?.account && accountId.trim() ? { accountId: accountId.trim() } : {}),
        ...(showTokenEnv && tokenEnv.trim() ? { tokenEnv: tokenEnv.trim() } : {}),
        ...(template.hasCatalog ? { tools: { allow: '*', deny: [] } } : {}),
        settings,
        hash: configHash,
      };
      const result = await api('/api/apps/instances', { method: 'POST', body: payload });
      toast(
        result.restartRequired
          ? t(`Created ${payload.instanceId}. Restart the daemon to activate.`, `已创建实例 ${payload.instanceId}，重启常驻进程后生效。`)
          : t(`Created ${payload.instanceId}. Click Hot-reload to activate now.`, `已创建实例 ${payload.instanceId}，可点击热重载立即生效。`),
        'ok',
      );
      await onCreated();
      onClose();
    } catch (err) {
      setError(err.message);
    } finally {
      setSaving(false);
    }
  };

  return html`<${Modal} wide
    title=${t('Add app instance', '添加应用实例')}
    onClose=${onClose}
    footer=${html`
      <button class="ghost" disabled=${saving} onClick=${onClose}>${t('Cancel', '取消')}</button>
      <button class="primary" disabled=${saving || !template || Boolean(idError) || Boolean(accountError)} onClick=${submit}>
        ${saving ? t('Creating…', '创建中…') : t('Create instance', '创建实例')}
      </button>
    `}>
    ${!multiTemplates.length ? html`<${EmptyState} compact title=${t('No multi-instance app templates available', '没有可用的多实例应用模板')}
      description=${t('Install an external app under appsDirectory or check built-in apps.', '请确认内置应用正常或在 appsDirectory 中安装外部应用。')} />` : html`
      <div>
        <div class="field-label" style="margin-bottom:8px"><label>${t('1. Choose an app template', '1. 选择应用模板')}</label></div>
        <div class="app-picker-grid">
          ${multiTemplates.map(tpl => html`
            <button key=${tpl.id} type="button"
              class=${`app-picker-tile ${tpl.id === template?.id ? 'selected' : ''}`}
              aria-pressed=${tpl.id === template?.id}
              onClick=${() => pickTemplate(tpl.id)}>
              <div class="row between" style="width:100%">
                <strong>${tpl.manifest.name ?? tpl.id}</strong>
                <${Badge} kind=${tpl.origin === 'builtin' ? 'info' : 'accent'}>${tpl.origin === 'builtin' ? t('Built-in', '内置') : t('External', '外部')}<//>
              </div>
              <div class="row wrap small muted">
                <span class="mono">${tpl.id}</span>
                <span>· ${categoryLabel(tpl.category)}</span>
                <span>· ${tpl.traits.reload === 'hot' ? t('Hot-reload', '热重载') : t('Restart', '需重启')}</span>
              </div>
              ${tpl.manifest.description ? html`<p class="small muted clamp" style="margin:2px 0 0">${tpl.manifest.description}</p>` : null}
            </button>
          `)}
        </div>
      </div>

      ${template ? html`
        <div class="app-modal-section">
          <h3>${t('2. Instance identity & credentials', '2. 实例标识与凭据')}</h3>
          ${error ? html`<p class="note error" style="margin-bottom:12px">${error}</p>` : null}
          <p class=${`note ${template.traits.reload === 'hot' ? 'info' : 'warn'}`} style="margin-bottom:12px">
            ${template.traits.reload === 'hot'
              ? t(`Hot-reloadable app. Tools will be namespaced as ${instanceId.trim() || '<instanceId>'}__<op>.`, `支持思考间隙热重载。工具名统一采用 ${instanceId.trim() || '<instanceId>'}__<op> 命名空间。`)
              : t(`Persistent connection app (reload: restart). Tools will be namespaced as ${instanceId.trim() || '<instanceId>'}__<op>; restart the daemon after saving.`, `常驻连接型应用（需重启生效）。工具名统一采用 ${instanceId.trim() || '<instanceId>'}__<op> 命名空间，保存后请重启常驻进程。`)}
          </p>

          <div class="fields">
            <div class="field">
              <div class="field-label"><label for="add-instance-id">${t('Instance ID', '实例 ID')} <span class="error">*</span></label></div>
              <input id="add-instance-id" class=${`mono ${idError ? 'invalid' : ''}`} spellcheck="false"
                value=${instanceId} placeholder="qq_main / bili_main / discord_alt"
                onInput=${event => { setInstanceId(event.currentTarget.value.trim()); setError(''); }} />
              ${idError
                ? html`<div class="field-help warn">${idError}</div>`
                : html`<div class="field-help">${t('Lowercase letters, digits, single underscores (1–24 chars); used as tool namespace prefix.', '1–24 位小写字母、数字或单下划线，将作为该实例的工具命名空间前缀。')}</div>`}
            </div>

            <div class="field field-bool">
              <div class="field-label"><label for="add-enabled">${t('Enable immediately', '立即启用')}</label></div>
              <div class="field-control"><${Toggle} id="add-enabled" value=${enabled} onChange=${setEnabled} /></div>
              <div class="field-help">${t('Turn off to save draft settings before credentials or endpoints are ready.', '若凭据或服务端点尚未就绪，可先关闭启用仅保存草稿配置。')}</div>
            </div>

            ${template.traits.account ? html`<div class="field">
              <div class="field-label">
                <label for="add-account-id">${t('Account ID', '平台账号 ID')} (${template.traits.account.platform})${template.traits.account.required !== false ? html` <span class="error">*</span>` : ''}</label>
                <${Badge}>${template.traits.account.required !== false ? t('required', '必填') : t('optional', '可选')}<//>
              </div>
              <input id="add-account-id" class=${`mono ${accountError ? 'invalid' : ''}`} spellcheck="false"
                value=${accountId}
                placeholder=${template.traits.account.accountIdPattern ? `/${template.traits.account.accountIdPattern}/` : t('Account ID', '账号 ID')}
                onInput=${event => { setAccountId(event.currentTarget.value); setError(''); }} />
              ${accountError
                ? html`<div class="field-help warn">${accountError}</div>`
                : html`<div class="field-help">${template.traits.account.accountIdPattern
                  ? t(`Platform "${template.traits.account.platform}" pattern: /${template.traits.account.accountIdPattern}/`, `${template.traits.account.platform} 账号格式：/${template.traits.account.accountIdPattern}/`)
                  : t('Optional platform account identifier.', '可选的平台账号标识。')}</div>`}
            </div>` : null}

            ${showTokenEnv ? html`<div class="field">
              <div class="field-label">
                <label for="add-token-env">${t('Credential env var (tokenEnv)', '凭据环境变量名（tokenEnv）')}</label>
                ${credInfo?.set
                  ? html`<${Badge} kind="ok">${t('set', '已设置')}<//>`
                  : tokenEnv.trim() ? html`<${Badge} kind="warn">${t('missing', '未设置')}<//>` : null}
              </div>
              <input id="add-token-env" class="mono" list="apps-secret-names" spellcheck="false"
                value=${tokenEnv} placeholder=${template.traits.account?.defaultTokenEnv ?? 'APP_TOKEN'}
                onInput=${event => setTokenEnv(event.currentTarget.value)} />
              <div class="field-help">${t('Store the actual secret value on the Credentials page.', '凭据明文值请在「模型与凭据 → 凭据」中单独设置。')}</div>
            </div>` : null}

            <div class="field">
              <div class="field-label"><label for="add-essential">${t('Startup policy', '启动策略')}</label></div>
              <select id="add-essential" value=${essentialMode} onChange=${event => setEssentialMode(event.currentTarget.value)}>
                <option value="default">${t(`Default (${template.traits.essential ? 'essential' : 'isolated'})`, `默认（${template.traits.essential ? '核心必需' : '故障隔离'}）`)}</option>
                <option value="true">${t('Essential', '核心必需')}</option>
                <option value="false">${t('Isolated', '故障隔离')}</option>
              </select>
            </div>
          </div>
        </div>

        ${template.manifest.configSchema ? html`
          <div class="app-modal-section">
            <h3>${t('3. Settings', '3. 应用参数设置')}</h3>
            <${SchemaFields}
              appId=${template.id}
              schema=${template.manifest.configSchema}
              defaults=${template.manifest.defaults ?? {}}
              value=${settings}
              onChange=${setSettings}
              secretMap=${secretMap}
              prefix=${`add-${template.id}`} />
          </div>
        ` : null}
      ` : null}
    `}
  <//>`;
}

function DeleteInstanceModal({ instance, configHash, onClose, onDeleted }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const confirmDelete = async () => {
    setBusy(true);
    setError('');
    try {
      const result = await api(`/api/apps/instances/${encodeURIComponent(instance.instanceId)}`, {
        method: 'DELETE',
        body: { hash: configHash },
      });
      toast(
        result.restartRequired
          ? t(`Removed ${instance.instanceId}. Restart the daemon to stop the running instance.`, `已移除实例 ${instance.instanceId}，重启常驻进程后停止旧实例。`)
          : t(`Removed ${instance.instanceId}. Hot-reload to retire the running instance.`, `已移除实例 ${instance.instanceId}，可点击热重载立即卸载运行中的实例。`),
        'ok',
      );
      await onDeleted();
      onClose();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };
  return html`<${Modal} title=${t(`Delete instance "${instance.instanceId}"`, `删除实例「${instance.instanceId}」`)} onClose=${onClose}
    footer=${html`
      <button class="ghost" disabled=${busy} onClick=${onClose}>${t('Cancel', '取消')}</button>
      <button class="danger" disabled=${busy} onClick=${confirmDelete}>${busy ? t('Deleting…', '删除中…') : t('Delete instance', '确认删除')}</button>
    `}>
    ${error ? html`<p class="note error">${error}</p>` : null}
    <p>${t(
      `Remove "${instance.instanceId}" (${instance.name}) from config.json? Existing memories, chat records, and data/apps/${instance.instanceId}/ files are preserved on disk.`,
      `将从 config.json 移除实例「${instance.instanceId}」（${instance.name}）。已有的记忆、聊天记录以及磁盘上的 data/apps/${instance.instanceId}/ 数据目录会完整保留。`,
    )}</p>
    ${instance.reloadMode === 'restart'
      ? html`<p class="note warn">${t('This app uses a persistent connection; restart the daemon for the removal to take effect.', '该应用为常驻连接模式，移除后需重启常驻进程生效。')}</p>`
      : null}
  <//>`;
}

export function AppsPage() {
  const info = useAsync(() => api('/api/apps'));
  const secrets = useAsync(() => api('/api/secrets'));
  const [category, setCategory] = useState('all');
  const [search, setSearch] = useState('');
  const [reloadingTarget, setReloadingTarget] = useState(null);
  const [togglingId, setTogglingId] = useState(null);
  const [lastReloadResult, setLastReloadResult] = useState(null);
  const [editing, setEditing] = useState(null); // { instance, initialError? }
  const [addingAppId, setAddingAppId] = useState(null); // string | '' (open wizard) | null
  const [permInstance, setPermInstance] = useState(null);
  const [deleting, setDeleting] = useState(null);

  const modalOpen = Boolean(editing || addingAppId !== null || permInstance || deleting);

  useEffect(() => {
    const timer = setInterval(() => {
      if (!document.hidden && !modalOpen) info.reload();
    }, 4000);
    return () => clearInterval(timer);
  }, [info.reload, modalOpen]);

  const reloadAllData = async () => {
    await Promise.all([info.reload(), secrets.reload()]);
  };

  if (!info.data) return html`<${Loading} state=${info} />`;

  const data = info.data;
  const templates = (data.templates ?? []).map(tpl => ({ ...tpl, manifest: localizeManifest(tpl.id, tpl.manifest) }));
  const instances = (data.instances ?? []).map(inst => {
    const loc = localizeApp(inst.appId, inst.name, inst.description);
    return { ...inst, name: loc.name, description: loc.description };
  });
  const diagnostics = data.diagnostics ?? [];
  const templateMap = new Map(templates.map(tpl => [tpl.id, tpl]));
  const takenIds = new Set(instances.filter(inst => inst.configured).map(inst => inst.instanceId));
  const secretEntries = secrets.data?.entries ?? [];
  const secretMap = new Map(secretEntries.map(entry => [entry.name, entry]));

  const countsByCategory = { all: instances.length, chat: 0, social: 0, creative: 0, utility: 0 };
  for (const inst of instances) {
    if (countsByCategory[inst.category] !== undefined) countsByCategory[inst.category]++;
  }

  const needle = search.trim().toLowerCase();
  const filteredInstances = instances.filter(inst => {
    if (category !== 'all' && inst.category !== category) return false;
    if (!needle) return true;
    return [
      inst.instanceId,
      inst.appId,
      inst.name,
      inst.description,
      inst.account?.platform,
      inst.account?.accountId,
      inst.tokenEnv,
    ].some(part => typeof part === 'string' && part.toLowerCase().includes(needle));
  });

  const filteredTemplates = templates.filter(tpl => category === 'all' || tpl.category === category);

  const runningCount = instances.filter(inst => (data.daemonRunning ? inst.state === 'running' : inst.enabled)).length;
  const errorCount = instances.filter(inst => Boolean(inst.error)).length + diagnostics.length;
  const pendingRestartIds = data.running?.restartRequired ?? [];
  const canHotReload = Boolean(data.daemonRunning && data.running?.ready);
  const activeReload = lastReloadResult ?? data.running?.lastReload;
  const credProblems = data.inspected?.credentials?.problems ?? [];
  const credWarnings = data.inspected?.credentials?.warnings ?? [];

  const handleToggleEnabled = async (inst, nextEnabled) => {
    setTogglingId(inst.instanceId);
    try {
      const result = await api(`/api/apps/instances/${encodeURIComponent(inst.instanceId)}`, {
        method: 'PUT',
        body: { enabled: nextEnabled, hash: data.configHash },
      });
      toast(
        nextEnabled
          ? (result.restartRequired
            ? t(`Enabled ${inst.instanceId}. Restart the daemon to start it.`, `已启用 ${inst.instanceId}，重启常驻进程后生效。`)
            : t(`Enabled ${inst.instanceId}. Click Hot-reload to apply now.`, `已启用 ${inst.instanceId}，可点击热重载立即生效。`))
          : (result.restartRequired
            ? t(`Disabled ${inst.instanceId}. Restart the daemon to stop it.`, `已停用 ${inst.instanceId}，重启常驻进程后生效。`)
            : t(`Disabled ${inst.instanceId}. Click Hot-reload to apply now.`, `已停用 ${inst.instanceId}，可点击热重载立即生效。`)),
        'ok',
      );
      await reloadAllData();
    } catch (err) {
      // If enabling failed due to missing required accountId or settings, open the editor immediately with the message.
      if (nextEnabled && err.status === 400) {
        setEditing({ instance: { ...inst, enabled: true }, initialError: err.message });
      } else {
        failed(err);
      }
    } finally {
      setTogglingId(null);
    }
  };

  const handleReload = async target => {
    setReloadingTarget(target);
    try {
      const result = await api('/api/apps/reload', { method: 'POST', body: { target } });
      setLastReloadResult(result);
      if (result.status === 'done') {
        const count = result.changed?.length ?? 0;
        toast(
          count > 0
            ? t(`Hot-reloaded ${count} instance(s): ${result.changed.join(', ')}.`, `已热重载 ${count} 个实例：${result.changed.join('、')}。`)
            : t('Hot-reload complete; all hot-reloadable apps are up to date.', '热重载完成，所有支持热重载的应用已是最新状态。'),
          'ok',
        );
      } else if (result.status === 'restart_required') {
        toast(result.reason ?? t('This instance requires a daemon restart.', '该实例需要重启常驻进程才能生效。'), 'info');
      } else {
        toast(result.error ?? t('Reload failed.', '热重载失败。'), 'error');
      }
      await info.reload();
    } catch (err) {
      failed(err);
    } finally {
      setReloadingTarget(null);
    }
  };

  const handleConfigureSingleton = tpl => {
    const existing = instances.find(inst => inst.instanceId === tpl.id);
    if (existing) {
      setEditing({ instance: existing });
      return;
    }
    setEditing({
      instance: {
        instanceId: tpl.id,
        appId: tpl.id,
        origin: tpl.origin,
        name: tpl.manifest.name ?? tpl.id,
        category: tpl.category,
        enabled: true,
        essential: tpl.traits.essential,
        essentialOverride: null,
        accountId: null,
        tokenEnv: tpl.traits.account?.defaultTokenEnv ?? null,
        rawTokenEnv: null,
        tools: { allow: '*', deny: [] },
        rawSettings: structuredClone(tpl.manifest.defaults ?? {}),
        traits: tpl.traits,
        hasCatalog: tpl.hasCatalog,
        reloadMode: tpl.traits.reload,
      },
    });
  };

  return html`
    <${PageHeader}
      title=${t('Apps & accounts', '应用与账号')}
      eyebrow="APPS & ACCOUNTS"
      description=${t('Built-in and external apps share one contract: configure instances, platform accounts, settings, and per-operation permissions.', '内置与外部应用遵循同一套契约：统一管理多平台账号、实例参数、热重载与细粒度接口权限。')}>
      <button class="primary" onClick=${() => setAddingAppId('')}><${Icon} name="plus" />${t('Add instance', '添加实例')}</button>
      <button disabled=${!canHotReload || reloadingTarget !== null} onClick=${() => handleReload('all')}>
        <${Icon} name="refresh" />${reloadingTarget === 'all' ? t('Reloading…', '重载中…') : t('Hot-reload all', '全部热重载')}
      </button>
      <a class="button ghost" href="#/models/credentials"><${Icon} name="key" />${t('Credentials ↗', '凭据管理 ↗')}</a>
    <//>

    <datalist id="apps-secret-names">${secretEntries.map(entry => html`<option key=${entry.name} value=${entry.name} />`)}</datalist>

    <div class="stats">
      <${StatTile} label=${t('Configured instances', '应用实例')} value=${instances.length} sub=${t(`${templates.length} templates discovered`, `已发现 ${templates.length} 个应用模板`)} />
      <${StatTile} label=${data.daemonRunning ? t('Running instances', '运行中实例') : t('Enabled in config', '配置中已启用')} kind=${runningCount > 0 ? 'ok' : ''} value=${runningCount} sub=${data.daemonRunning ? t('Live daemon status', '来自常驻进程实时状态') : t('Daemon stopped (offline mode)', '常驻进程未运行（离线编辑）')} />
      <${StatTile} label=${t('Restart pending', '待重启生效')} kind=${pendingRestartIds.length ? 'warn' : ''} value=${pendingRestartIds.length} sub=${pendingRestartIds.length ? html`<a class="small" href="#/overview">${t('Restart daemon ↗', '前往总览页重启 ↗')}</a>` : t('No restart pending', '暂无待重启变更')} />
      <${StatTile} label=${t('Diagnostics & errors', '异常与诊断')} kind=${errorCount ? 'bad' : 'ok'} value=${errorCount} sub=${errorCount ? t('Check banners below', '请查看下方诊断提示') : t('All static manifests healthy', '静态清单与配置均正常')} />
    </div>

    ${data.error ? html`<p class="note error">${t('Configuration error: ', '配置解析错误：')}${data.error} — <a href="#/config">${t('Repair in Configuration ↗', '前往配置页修复 ↗')}</a></p>` : null}
    ${!data.daemonRunning ? html`<p class="note info">${t('Daemon is currently stopped. You can still inspect manifests, add or edit instances, and adjust tool permissions offline (zero external code is executed by the WebUI).', '常驻进程当前未运行。您仍可离线查看静态清单、增删实例、编辑配置与接口权限（管理网页永不执行外部应用代码）。')}</p>` : null}
    ${pendingRestartIds.length ? html`<div class="note warn row between wrap">
      <span>${t('Saved changes on persistent-connection apps require a daemon restart: ', '以下常驻连接型应用的已保存修改需要重启常驻进程生效：')}<strong>${pendingRestartIds.join(', ')}</strong></span>
      <a class="button ghost tiny" href="#/overview">${t('Go to Overview ↗', '去总览页重启 ↗')}</a>
    </div>` : null}
    ${activeReload ? html`<p class=${`note ${activeReload.status === 'failed' ? 'error' : activeReload.status === 'restart_required' ? 'warn' : 'ok'}`} role="status">
      <strong>${t('Last reload', '最近热重载')} (${activeReload.target})</strong> · ${activeReload.status}
      ${activeReload.changed?.length ? ` · ${t('reloaded:', '已重载：')} ${activeReload.changed.join(', ')}` : ''}
      ${activeReload.skippedRestartRequired?.length ? ` · ${t('restart required:', '需重启：')} ${activeReload.skippedRestartRequired.join(', ')}` : ''}
      ${activeReload.reason ? ` · ${activeReload.reason}` : ''}
      ${activeReload.error ? ` · ${activeReload.error}` : ''}
      ${activeReload.status === 'done' ? (activeReload.contextReset ? t(' · Working context renewed.', ' · 工作上下文已更新。') : t(' · Working context kept.', ' · 工作上下文已保留。')) : ''}
    </p>` : null}
    ${credProblems.map(text => html`<p key=${text} class="note error">${text} <a href="#/models/credentials">${t('Fix credentials ↗', '前往设置凭据 ↗')}</a></p>`)}
    ${credWarnings.map(text => html`<p key=${text} class="note warn">${text} <a href="#/models/credentials">${t('Check credentials ↗', '查看凭据 ↗')}</a></p>`)}
    ${diagnostics.map(diag => html`<p key=${`${diag.origin}:${diag.id}`} class="note error"><strong>${t('App discovery issue', '应用发现异常')} (${diag.id}):</strong> ${diag.error}</p>`)}

    <div class="card filter-bar">
      <div class="row between wrap">
        <div class="kind-pills" role="tablist" aria-label=${t('Filter apps by category', '按分类筛选应用')}>
          ${CATEGORIES.map(cat => html`
            <button key=${cat} type="button" role="tab" aria-selected=${category === cat}
              class=${`kind-pill ${category === cat ? 'active' : ''}`}
              onClick=${() => setCategory(cat)}>
              ${categoryLabel(cat)} <span>${countsByCategory[cat] ?? 0}</span>
            </button>
          `)}
        </div>
        <div class="search-field" style="min-width:220px;flex:0 1 280px">
          <${Icon} name="search" />
          <input type="search" placeholder=${t('Filter by ID, name, platform, account…', '按实例 ID、名称、平台或账号搜索…')}
            value=${search} onInput=${event => setSearch(event.currentTarget.value)} />
        </div>
      </div>
    </div>

    ${filteredInstances.length ? html`<div class="apps-grid">
      ${filteredInstances.map(inst => {
        const badge = stateBadge(inst, data.daemonRunning);
        const tpl = templateMap.get(inst.appId);
        const canDelete = Boolean(inst.configured && (inst.traits?.multiInstance || inst.origin === 'unknown'));
        const canHotReloadCard = canHotReload && inst.reloadMode === 'hot' && !inst.removedFromConfig;
        const permsSummary = inst.hasCatalog
          ? (inst.tools.allow === '*' && inst.tools.deny.length === 0
            ? t(`All ${inst.catalogActionCount} ops (*)`, `全部 ${inst.catalogActionCount} 个接口 (*)`)
            : t(`${inst.allowedOperationCount ?? 0} / ${inst.catalogActionCount} ops allowed`, `已允许 ${inst.allowedOperationCount ?? 0} / ${inst.catalogActionCount} 个接口`))
          : inst.toolCount > 0
            ? t(`${inst.toolCount} tool(s)`, `${inst.toolCount} 个工具`)
            : t('No static catalog', '无静态目录');

        return html`<${Card} key=${inst.instanceId} class=${`app-card ${!inst.enabled ? 'is-disabled' : ''} ${inst.error ? 'has-error' : ''}`.trim()}
          title=${html`<span class="plugin-name">
            <${Icon} name=${categoryIcon(inst.category)} />
            <span>
              <span class="app-card-title">${inst.name}</span>
              <small class="muted mono">${inst.instanceId}${inst.instanceId !== inst.appId ? ` · ${inst.appId}` : ''}${inst.version ? ` · v${inst.version}` : ''}</small>
            </span>
          </span>`}
          actions=${!inst.removedFromConfig ? html`
            <${Toggle} value=${inst.enabled} disabled=${togglingId === inst.instanceId}
              label=${inst.enabled ? t('On', '开') : t('Off', '关')}
              onChange=${next => handleToggleEnabled(inst, next)} />
          ` : html`<${Badge} kind="warn">${t('Removed', '已移除')}<//>`}>

          <div class="row wrap app-badge-row">
            <${Badge} kind=${badge.kind}>${badge.text}<//>
            <${Badge} kind=${inst.origin === 'builtin' ? 'info' : 'accent'}>${inst.origin === 'builtin' ? t('Built-in', '内置') : inst.origin === 'external' ? t('External', '外部') : t('Unknown', '未知')}<//>
            <${Badge}>${categoryLabel(inst.category)}<//>
            <${Badge} kind=${inst.reloadMode === 'hot' ? 'ok' : ''}>${inst.reloadMode === 'hot' ? t('Hot-reload', '可热重载') : t('Restart', '需重启')}<//>
            ${inst.essential ? html`<${Badge} kind="info">${t('Essential', '核心')}<//>` : null}
            ${inst.pending && !inst.restartRequired ? html`<${Badge} kind="warn">${t('Pending reload', '待热重载')}<//>` : null}
            ${inst.autoEnabled ? html`<${Badge}>${t('Auto-enabled', '默认启用')}<//>` : null}
          </div>

          ${inst.description ? html`<p class="muted small clamp" style="margin:6px 0 8px">${inst.description}</p>` : null}

          <dl class="app-meta-list">
            ${inst.traits?.account || inst.account ? html`
              <div>
                <dt>${t('Account', '平台账号')}</dt>
                <dd class="mono">${inst.account
                  ? `${inst.account.platform}:${inst.account.accountId}`
                  : html`<span class="muted">${inst.traits.account.platform} · ${t('unbound / anonymous', '未绑定（匿名）')}</span>`}</dd>
              </div>
            ` : null}
            ${inst.tokenEnv ? html`
              <div>
                <dt>${t('Credential', '凭据')}</dt>
                <dd class="row wrap" style="gap:6px">
                  <span class="mono">${inst.tokenEnv}</span>
                  ${inst.tokenStatus?.set
                    ? html`<${Badge} kind="ok">✓ ${inst.tokenStatus.source === 'environment' ? t('env', '环境') : t('file', '文件')}<//>`
                    : html`<a href="#/models/credentials"><${Badge} kind="warn">${t('missing', '未设置')}<//></a>`}
                </dd>
              </div>
            ` : null}
            <div>
              <dt>${t('Operations', '工具与权限')}</dt>
              <dd>${permsSummary}</dd>
            </div>
            ${inst.appId === 'snowluma' && inst.settings?.features ? html`
              <div>
                <dt>${t('QQ features', 'QQ 伴生')}</dt>
                <dd class="row wrap" style="gap:5px">
                  ${[['stickers', t('Stickers', '表情')], ['faces', t('Faces', '系统表情')], ['qzoneShare', t('Qzone', '空间分享')]].map(([fkey, flabel]) => html`
                    <${Badge} key=${fkey} kind=${inst.settings.features[fkey] !== false ? 'ok' : ''}>${flabel}: ${inst.settings.features[fkey] !== false ? t('on', '开') : t('off', '关')}<//>
                  `)}
                </dd>
              </div>
            ` : null}
          </dl>

          ${inst.error ? html`<p class="note error small" style="margin:8px 0">${inst.error}</p>` : null}

          <div class="row wrap app-card-foot">
            ${!inst.removedFromConfig ? html`
              <button type="button" class="ghost tiny" onClick=${() => setEditing({ instance: inst })}>
                <${Icon} name="sliders" />${t('Edit settings', '配置')}
              </button>
            ` : null}
            ${inst.hasCatalog && !inst.removedFromConfig ? html`
              <button type="button" class="ghost tiny" onClick=${() => setPermInstance(inst)}>
                <${Icon} name="shield" />${t('Tool permissions', '接口权限')}
              </button>
            ` : null}
            ${canHotReloadCard ? html`
              <button type="button" class="ghost tiny" disabled=${reloadingTarget !== null} onClick=${() => handleReload(inst.instanceId)}>
                <${Icon} name="refresh" />${reloadingTarget === inst.instanceId ? t('Reloading…', '重载中…') : t('Hot-reload', '热重载')}
              </button>
            ` : null}
            ${inst.pending && inst.restartRequired ? html`
              <a class="button ghost tiny" href="#/overview">${t('Restart to apply ↗', '重启生效 ↗')}</a>
            ` : null}
            <span class="spacer"></span>
            ${inst.loadedAt ? html`<span class="muted small">${t('Loaded ', '加载于 ')}${time(inst.loadedAt, false)}</span>` : null}
            ${canDelete ? html`
              <button type="button" class="ghost tiny danger" onClick=${() => setDeleting(inst)} title=${t('Delete instance', '删除实例')}>
                <${Icon} name="trash" />${t('Delete', '删除')}
              </button>
            ` : null}
          </div>
        <//>`;
      })}
    </div>` : html`<${EmptyState} icon=${html`<${Icon} name="apps" />`}
      title=${t('No app instances match', '没有匹配的应用实例')}
      description=${t('Adjust the category or search filter, or add a new app instance from an installed template.', '请调整分类或搜索条件，或点击「添加实例」从可用模板创建新实例。')}
      action=${html`<button class="primary" onClick=${() => { setCategory('all'); setSearch(''); }}>${t('Clear filters', '清除筛选')}</button>`} />`}

    <${Card}
      title=${t('Available App Templates', '可用应用模板')}
      subtitle=${t('Every built-in and external app discovered statically from app.json (zero external code executed).', '所有通过静态 app.json 发现的内置与外部应用模板（管理网页永不执行外部代码）。')}
      actions=${html`<span class="mono small muted">${data.appsDirectory}</span>`}>
      <div class="apps-template-grid">
        ${filteredTemplates.map(tpl => {
          const instanceCount = instances.filter(inst => inst.appId === tpl.id && !inst.removedFromConfig).length;
          return html`<div key=${tpl.id} class="app-template-card">
            <div class="row between wrap">
              <div class="row" style="gap:8px">
                <${Icon} name=${categoryIcon(tpl.category)} />
                <strong>${tpl.manifest.name ?? tpl.id}</strong>
                <span class="mono small muted">${tpl.id}</span>
              </div>
              <div class="row wrap" style="gap:5px">
                <${Badge} kind=${tpl.origin === 'builtin' ? 'info' : 'accent'}>${tpl.origin === 'builtin' ? t('Built-in', '内置') : t('External', '外部')}<//>
                <${Badge}>${tpl.traits.multiInstance ? t('Multi-instance', '多实例') : t('Singleton', '单例')}<//>
              </div>
            </div>
            <p class="small muted clamp" style="margin:6px 0 10px">${tpl.manifest.description || t('No description provided.', '暂无说明。')}</p>
            ${tpl.catalogError ? html`<p class="note error small" style="margin:0 0 8px">${tpl.catalogError}</p>` : null}
            <div class="row between wrap" style="margin-top:auto">
              <span class="small muted">
                ${tpl.hasCatalog ? t(`${tpl.catalogActionCount} catalog ops`, `${tpl.catalogActionCount} 个目录接口`) : t('Built-in tools', '内置工具')}
                ${' · '}${tpl.traits.reload === 'hot' ? t('Hot-reload', '热重载') : t('Restart', '需重启')}
                ${instanceCount ? ` · ${t(`${instanceCount} active`, `${instanceCount} 个实例`)}` : ''}
              </span>
              ${tpl.traits.multiInstance
                ? html`<button type="button" class="ghost tiny" onClick=${() => setAddingAppId(tpl.id)}><${Icon} name="plus" />${t('Add instance', '添加实例')}</button>`
                : html`<button type="button" class="ghost tiny" onClick=${() => handleConfigureSingleton(tpl)}>${instanceCount ? t('Configure', '配置') : t('Enable', '启用')}</button>`}
            </div>
          </div>`;
        })}
      </div>
      <div class="row wrap small muted" style="margin-top:14px;padding-top:12px;border-top:1px solid var(--line)">
        <span>${t('Apps directory:', '外部应用目录：')} <code>${data.appsDirectory}</code></span>
        <span>· ${t('Data directory:', '实例数据目录：')} <code>${data.appsDataDirectory}</code></span>
        <span>· ${t('Reload timeout:', '热重载超时：')} <code>${data.appReloadTimeoutMs} ms</code></span>
        <a href="#/config" class="small">${t('Edit paths in Configuration ↗', '在运行配置中修改路径 ↗')}</a>
      </div>
    <//>

    ${data.inspected ? html`<${ContextNote} context=${data.inspected} />` : null}

    ${addingAppId !== null ? html`<${AddInstanceModal}
      templates=${templates}
      takenIds=${takenIds}
      initialAppId=${addingAppId}
      secretMap=${secretMap}
      configHash=${data.configHash}
      onClose=${() => setAddingAppId(null)}
      onCreated=${reloadAllData} />` : null}

    ${editing ? html`<${InstanceEditorModal}
      instance=${editing.instance}
      template=${templateMap.get(editing.instance.appId)}
      secretMap=${secretMap}
      configHash=${data.configHash}
      initialError=${editing.initialError ?? ''}
      onClose=${() => setEditing(null)}
      onSaved=${reloadAllData}
      onOpenPermissions=${inst => setPermInstance(inst)} />` : null}

    ${permInstance ? html`<${PermissionsModal}
      instance=${permInstance}
      configHash=${data.configHash}
      onClose=${() => setPermInstance(null)}
      onSaved=${reloadAllData} />` : null}

    ${deleting ? html`<${DeleteInstanceModal}
      instance=${deleting}
      configHash=${data.configHash}
      onClose=${() => setDeleting(null)}
      onDeleted=${reloadAllData} />` : null}
  `;
}
