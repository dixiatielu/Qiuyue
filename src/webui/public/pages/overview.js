import { ago, api, Badge, Card, ContextNote, duration, EmptyState, failed, html, Loading, Modal, number, PageHeader, StatTile, Tabs, t, time, toast, useAsync, useState } from '../lib.js';
import { Icon } from '../icons.js';
import { ActivityFeed } from '../activity-feed.js';
import { ReplayCaptureModal } from '../replay-capture.js';

const reasonLabel = reason => ({ thinking: t('a thought is under way', '正在思考'), reviewing: t('a memory review is under way', '正在整理记忆（review）'), calling: t('a model call is starting', '正在发起模型调用'), unknown: t('her state could not be read', '暂时读不到她的状态') })[reason] ?? reason;
const fileLabel = name => ({ config: 'config.json', persona: t('persona file', '人格文件'), prompt: t('system prompt file', '系统提示词文件'), credentials: t('credentials', '凭据文件') })[name] ?? name;

function recentActions(actions, liveItems) {
  const live = new Map(liveItems.map(item => [item.id, item]));
  return (actions ?? []).slice(0, 12).map(action => live.get(action.id) ?? ({
    id: action.id, at: action.createdAt, type: 'action', actionKind: action.kind, title: action.kind,
    text: JSON.stringify(action.args), state: action.status, source: action.conversation,
  }));
}

function ServiceControls({ overview, refresh }) {
  const [confirm, setConfirm] = useState(null);
  const job = overview.job;
  const waiting = job && ['waiting', 'running'].includes(job.state);
  const act = async (action, whenIdle = true) => {
    setConfirm(null);
    try { await api('/api/service', { method: 'POST', body: { action, whenIdle } }); refresh(); }
    catch (error) { failed(error); }
  };
  if (!overview.service) return html`<span class="muted small">${t('Set webui.service to manage systemd here.', '设置 webui.service 后可在此启停常驻进程。')}</span>`;
  return html`
    ${overview.daemon.running
      ? html`<button disabled=${waiting} onClick=${() => setConfirm('restart')}>${t('Restart…', '重启…')}</button><button class="ghost" disabled=${waiting} onClick=${() => setConfirm('stop')}>${t('Stop…', '停止…')}</button>`
      : html`<button class="primary" onClick=${() => act('start')}>${t('Start', '启动')}</button>`}
    ${waiting && job.state === 'waiting' ? html`<button class="ghost" onClick=${() => api('/api/service/job', { method: 'DELETE' }).then(refresh, failed)}>${t('Cancel waiting', '取消等待')}</button>` : null}
    ${confirm ? html`<${Modal} title=${confirm === 'restart' ? t('Restart the daemon', '重启常驻进程') : t('Stop the daemon', '停止常驻进程')} onClose=${() => setConfirm(null)}
      footer=${html`<button class="ghost danger" onClick=${() => act(confirm, false)}>${t('Now, cutting work short', '立即执行（中断当前工作）')}</button><button class="primary" onClick=${() => act(confirm, true)}>${t('When she is idle', '等她空闲后执行')}</button>`}>
      <p>${t('Stopping throws away the thought under way and a memory review in progress. Waiting holds the restart until both are done, for up to 15 minutes, and gives up rather than cut them short.', '停止会丢弃正在进行的思考和记忆整理。选择等待会在两者都结束后再执行，最多等 15 分钟；超时则放弃，不会强行中断。')}</p>
      ${overview.busy.length ? html`<p class="note warn">${t('Right now: ', '当前：')}${overview.busy.map(reasonLabel).join('、')}</p>` : html`<p class="note ok">${t('She is idle right now.', '她现在空闲。')}</p>`}
      ${confirm === 'restart' ? html`<${ContextNote} context=${overview.context} />` : null}
    <//>` : null}`;
}

function JobNote({ job }) {
  if (!job || (['done', 'cancelled'].includes(job.state) && Date.now() - job.startedAt > 120_000)) return null;
  const action = job.action === 'restart' ? t('Restart', '重启') : t('Stop', '停止');
  if (job.state === 'waiting') return html`<p class="note">${action} ${t('waits for: ', '等待中：')}${job.waitingFor.map(reasonLabel).join('、') || t('checking', '检查中')} · ${t('gives up at', '截止')} ${time(job.deadline, false)}</p>`;
  if (job.state === 'running') return html`<p class="note">${action} ${t('in progress…', '执行中…')}</p>`;
  if (job.state === 'failed') return html`<p class="note error">${action} ${t('did not happen: ', '未执行：')}${job.message}</p>`;
  if (job.state === 'done') return html`<p class="note ok">${action} ${t('done', '完成')} · ${ago(job.startedAt)}</p>`;
  return null;
}

function Logs() {
  const [data, setData] = useState(null);
  const load = () => api('/api/logs?lines=300&trace=80').then(setData, failed);
  return html`<${Card} title=${t('Runtime log & trace', '运行日志与 Trace')} actions=${html`<button class="ghost" onClick=${load}>${data ? t('Refresh', '刷新') : t('Load logs', '加载日志')}</button>`}>
    ${data ? html`<details open><summary>runtime.log</summary><pre class="log">${data.text || t('(empty)', '（空）')}</pre></details>
      <details open><summary>trace (${data.trace.length})</summary><div class="table-wrap"><table class="table small"><thead><tr><th>${t('Time', '时间')}</th><th>${t('Kind', '类型')}</th><th>${t('Payload', '数据')}</th></tr></thead><tbody>${data.trace.map(row => html`<tr key=${row.id}><td class="mono nowrap">${time(row.at)}</td><td class="mono nowrap">${row.kind}</td><td class="mono clip">${row.data}</td></tr>`)}</tbody></table></div></details>`
      : html`<p class="muted small">${t('Loads the tail of runtime.log and the latest SQLite trace rows on demand.', '按需读取 runtime.log 末尾以及最新的数据库 trace 记录。')}</p>`}
  <//>`;
}

function StoredRecentEvents({ onExpand }) {
  const state = useAsync(() => api('/api/events/recent?limit=12'));
  const [seed, setSeed] = useState(null);
  if (!state.data && state.loading) return html`<${Loading} state=${state} />`;
  const items = state.data?.items ?? [];
  return html`<${Card} title=${html`<span class="feed-heading"><${Icon} name="pulse" />${items.length ? t('Recent recorded events', '近期已保存事件') : t('Recent moments', '最近发生')}</span>`}
    subtitle=${items.length ? t('Read directly from life.sqlite so you can inspect recent context and save replay cases even offline.', '直接只读自 life.sqlite，离线时也可回顾并收藏为回放用例。') : undefined}
    actions=${items.length
      ? html`<a class="button ghost tiny" href="#/workbench/replay">${t('Replay drafts ↗', '回放样本集 ↗')}</a>`
      : onExpand ? html`<button class="feed-all" onClick=${onExpand}>${t('View all', '查看全部')} <span>↗</span></button>` : null}>
    ${items.length ? html`<div class="compact-list">
      ${items.slice(0, 6).map(ev => html`<div key=${ev.id} class="compact-list-item">
        <div class="row between wrap">
          <span class="row wrap small">
            <strong>${ev.actorName ?? ev.kind}</strong>
            ${ev.conversationName ? html`<span class="muted">${ev.conversationName}</span>` : null}
            <span class="mono muted">${time(ev.at, false)}</span>
          </span>
          <button type="button" class="feed-replay-btn" onClick=${() => setSeed({
            triggers: [ev.id], at: ev.at, query: ev.text.slice(0, 160),
            preview: { sender: ev.actorName ?? ev.kind, conversation: ev.conversation, conversationName: ev.conversationName, text: ev.text, eventKind: ev.kind },
          })}><${Icon} name="bookmark" />${t('Save as replay case', '存为回放用例')}</button>
        </div>
        <p class="small muted clamp" style="margin:5px 0 0">${ev.text}</p>
      </div>`)}
    </div>` : html`<${EmptyState} compact icon=${html`<${Icon} name="moon" />`}
      title=${t('Waiting for a new moment', '等待新的故事发生')}
      description=${t('Conversations, observations, and everyday moments will appear here once the daemon starts receiving events.', '常驻进程启动并收到消息后，对话、观察与日常片段都会自动呈现在这里。')} />`}
    ${seed ? html`<${ReplayCaptureModal} seed=${seed} onClose=${() => setSeed(null)} />` : null}
  <//>`;
}

export function Overview({ overview, live, refresh }) {
  const [tab, setTab] = useState('now');
  const status = overview.status ?? {};
  const display = live.status ?? {};
  const daemon = overview.daemon;
  const control = async args => {
    try { await api('/api/control', { method: 'POST', body: { args } }); toast(t('Done', '已执行'), 'ok'); refresh(); }
    catch (error) { failed(error); }
  };
  const paused = display.paused ?? status.paused;
  const lifeEnabled = display.lifeEnabled ?? status.lifeEnabled;
  const context = display.contextTokens != null ? `${number(display.contextTokens)} / ${number(display.inputBudget ?? display.contextLimit)}` : '—';
  const ratio = display.contextTokens != null ? Math.min(1, display.contextTokens / (display.inputBudget || display.contextLimit || 1)) : 0;
  const busy = display.busy;
  const available = daemon.running && live.connected;
  const totalMemories = Object.values(overview.counts ?? {}).reduce((a, b) => a + b, 0);

  return html`
    <${PageHeader} title=${t('Overview & live', '状态总览与动态')} eyebrow="QUIET MOON · OBSERVATORY" description=${t('The present moment, her continuing state, and live observations.', '她的此刻、正在继续的生活，以及实时流动的观察与行动。')}>
      <button class=${paused ? 'primary' : ''} disabled=${!available} onClick=${() => control([paused ? 'resume' : 'pause'])}>${paused ? t('Resume thinking', '恢复思考') : t('Pause thinking', '暂停思考')}</button>
      <${ServiceControls} overview=${overview} refresh=${refresh} />
    <//>
    ${!overview.config.valid ? html`<p class="note error">${t('The configuration does not load: ', '配置无法加载：')}${overview.config.error} — <a href="#/config">${t('fix it', '去修复')}</a></p>` : null}
    ${daemon.running && daemon.changed.length ? html`<div class="note warn"><div>${t('Changed since the daemon started: ', '常驻进程启动后修改过：')}${daemon.changed.map(fileLabel).join('、')}${t('. A restart puts them to use.', '。重启后生效。')}</div><${ContextNote} context=${overview.context} /></div>` : null}
    <${JobNote} job=${overview.job} />

    <${Tabs} value=${tab} onChange=${setTab} tabs=${[
      ['now', t('Now', '此刻')],
      ['timeline', t('Live activity', '实时动态'), live.items.length || undefined],
      ['logs', t('Logs & trace', '日志与追踪')],
    ]} />

    <div hidden=${tab !== 'now'} class="stack">
      <section class="activity-hero">
        <div class="hero-copy">
          <div class="row wrap">
            <${Badge} kind=${!daemon.running ? 'bad' : !live.connected ? 'warn' : paused ? 'warn' : 'ok'}>
              ${!daemon.running ? t('Service stopped', '服务未运行') : !live.connected ? t('Reconnecting', '正在重新连接') : paused ? t('Thinking paused', '思考已暂停') : display.phase ?? t('Active', '运行中')}
            <//>
            <${Badge}>${lifeEnabled ? t('Autonomous life on', '自主生活已开启') : t('Autonomous life off', '自主生活已关闭')}<//>
            <button class="link small" disabled=${!available} onClick=${() => control(['life', lifeEnabled ? 'off' : 'on'])}>${lifeEnabled ? t('Turn off', '关闭') : t('Turn on', '开启')}</button>
          </div>
          <h2>${!daemon.running ? t('Waiting for the next awakening.', '静候下一次启动。') : !live.connected ? t('Waiting for live telemetry.', '等待实时连接恢复。') : display.activity || status.activity || t('Quietly observing her surroundings.', '正安静地留意周围的动静。')}</h2>
          <p>${busy
            ? t(`Working for ${duration(Date.now() - busy.since)} · ${busy.requestCount ?? 0} requests · ${busy.completedTools ?? 0} tools`, `已进行 ${duration(Date.now() - busy.since)} · ${busy.requestCount ?? 0} 次请求 · ${busy.completedTools ?? 0} 次工具调用`)
            : overview.activity.reviewing
              ? t('Consolidating recent experiences in background memory review.', '后台记忆复盘正在整理最近的经历。')
              : paused
                ? t('Thinking and automatic wakes are paused; incoming environment events continue to be saved.', '思考与自动唤醒已暂停；收到的环境事件仍会持续记录。')
                : t('No thought or memory review is currently in flight.', '当前没有正在进行的思考或记忆整理。')}</p>
          <div class="hero-shortcuts">
            <a href="#/apps"><${Icon} name="apps" />${t('Apps & accounts', '应用与账号')}</a>
            <a href="#/memories/diary"><${Icon} name="diary" />${t('Diary timeline', '翻阅日记')}</a>
            <a href="#/memories/people"><${Icon} name="people" />${t('People & impressions', '人物图鉴')}</a>
            <a href="#/analytics"><${Icon} name="analytics" />${t('Cost & cache trends', '用量与缓存')}</a>
            <a href="#/workbench/health"><${Icon} name="health" />${t('Health check', '健康诊断')}</a>
          </div>
        </div>
        <div class="hero-orbit" aria-hidden="true"></div>
        <div class="hero-moon" aria-hidden="true"></div>
      </section>

      <div class="stats">
        <${StatTile} label=${t('Model calls today', '今日模型调用')} value=${number(display.modelCallsToday ?? status.modelCallsToday)} sub=${html`<a class="small" href="#/analytics">${t('Open analytics ↗', '查看用量分析 ↗')}</a>`} />
        <${StatTile} label=${t('Actions this hour', '本小时行动')} value=${number(display.actionsThisHour ?? status.actionsThisHour)} sub=${t('External platform actions', '平台对外行动计数')} />
        <${StatTile} label=${t('Pending events', '待处理事件')} value=${number(display.pendingEvents ?? status.pendingEvents)} sub=${t('Queued observations', '队列中的待观察事件')} />
        <${StatTile} label=${t('Working context', '工作上下文')} value=${context} meter=${ratio} sub=${overview.context?.continues === false ? t('Restart starts fresh context', '重启后将新建上下文') : t('Continuous across restarts', '跨重启连续保持')} />
      </div>

      <div class="grid2 overview-grid">
        ${tab === 'now' ? (live.items.length
          ? html`<${ActivityFeed} compact items=${live.items} connected=${live.connected} onExpand=${() => setTab('timeline')} />`
          : html`<${StoredRecentEvents} onExpand=${() => setTab('timeline')} />`) : null}
        <${Card} title=${t('Current activity & schedule', '当前活动与后续计划')} subtitle=${t('Self-directed wakes, commitments, and ongoing pursuits.', '自主安排的唤醒、对外承诺与持续在做的事。')}>
          <p class=${display.activity || status.activity ? '' : 'muted small'}>${display.activity || status.activity || t('No active focus set.', '目前没有设定特定当前活动。')}</p>
          ${status.wakes?.length ? html`<table class="table small"><tbody>${status.wakes.map(wake => html`<tr key=${wake.id}><td class="nowrap mono">${time(wake.dueAt, false)}</td><td><${Badge} kind=${wake.kind === 'commitment' ? 'info' : ''}>${wake.kind === 'commitment' ? t('commitment', '承诺') : t('life', '生活')}<//>${wake.rest ? html` <${Badge} kind="warn">${t('rest', '休息')}<//>` : null}</td><td>${wake.title}</td></tr>`)}</tbody></table>` : html`<p class="muted small">${t('No scheduled wakes.', '没有安排中的唤醒计划。')}</p>`}
          ${status.pursuits?.length ? html`<h3>${t('Ongoing pursuits', '持续在做的事')}</h3><ul class="plain">${status.pursuits.map(pursuit => html`<li key=${pursuit.id}><strong>${pursuit.title}</strong>${pursuit.fictional ? html` <${Badge} kind="warn">${t('fiction', '虚构')}<//>` : null}<div class="muted small">${pursuit.progress} · ${ago(pursuit.updatedAt)}</div></li>`)}</ul>` : null}
        <//>
      </div>

      <div class="stats secondary">
        <${StatTile} label=${t('Daemon process', '常驻进程')} kind=${daemon.running ? 'ok' : 'bad'} value=${daemon.running ? t('Running', '运行中') : t('Stopped', '未运行')} sub=${daemon.running ? `PID ${daemon.pid} · ${duration(Date.now() - daemon.startedAt)}` : (overview.service?.ActiveState ?? t('Offline read-only mode', '离线只读浏览模式'))} />
        <${StatTile} label=${t('Platform link', '平台连接')} kind=${live.connected ? '' : 'warn'} value=${display.connection ?? (live.connected ? t('Connected', '已连接') : t('Offline', '未连接'))} sub=${live.connected ? display.model : live.message} />
        <${StatTile} label=${t('Memory review', '记忆整理')} value=${overview.activity.reviewing ? t('Reviewing', '整理中') : t('Idle', '空闲')} sub=${overview.activity.reviewing ? duration(Date.now() - overview.activity.reviewing) : overview.activity.lastTrace ? `${t('Last trace', '最近记录')} ${ago(overview.activity.lastTrace.at)}` : null} />
        <${StatTile} label=${t('Active memories', '生效记忆总数')} value=${number(totalMemories)} sub=${html`<a class="small" href="#/memories/all">${['experience', 'note', 'impression', 'habit'].map(k => `${({ experience: t('exp', '经历'), note: t('notes', '日记'), impression: t('imp', '印象'), habit: t('hab', '习惯') })[k]} ${overview.counts?.[k] ?? 0}`).join(' · ')}</a>`} />
      </div>

      ${tab === 'now' && status.actions?.length ? html`<${ActivityFeed} compact title=${t('Recent actions', '最近行动')} limit=${12} items=${recentActions(status.actions, live.items)} />` : null}
    </div>

    ${tab === 'timeline' ? html`<${ActivityFeed} items=${live.items} connected=${live.connected} />` : null}
    <div hidden=${tab !== 'logs'}><${Logs} /></div>`;
}
