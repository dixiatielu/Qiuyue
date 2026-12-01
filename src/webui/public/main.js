import { Fragment, render } from 'preact';
import { api, Badge, html, setLang, t, Toasts, useEffect, useState } from './lib.js';
import { Appearance } from './appearance.js';
import { Icon } from './icons.js';
import { Overview } from './pages/overview.js';
import { MemoriesPage } from './pages/memories.js';
import { GalleryPage } from './pages/gallery.js';
import { PersonaPage } from './pages/persona.js';
import { AnalyticsPage } from './pages/analytics.js';
import { WorkbenchPage } from './pages/workbench.js';
import { ModelsPage } from './pages/models.js';
import { AppsPage } from './pages/apps.js';
import { ConfigPage } from './pages/config.js';

const navGroups = () => [
  {
    label: t('LIFE & OBSERVATION', '日常与观察'),
    items: [
      ['overview', t('Overview & live', '总览与动态'), Overview],
      ['memories', t('Memories & people', '记忆与人物'), MemoriesPage],
      ['gallery', t('Gallery', '作品画廊'), GalleryPage],
    ],
  },
  {
    label: t('IDENTITY & INSIGHT', '人格与分析'),
    items: [
      ['persona', t('Persona & prompt', '人格与提示词'), PersonaPage],
      ['analytics', t('Cost & cache', '用量与缓存'), AnalyticsPage],
      ['workbench', t('Eval & health', '评测与诊断'), WorkbenchPage],
    ],
  },
  {
    label: t('SYSTEM', '系统与设定'),
    items: [
      ['apps', t('Apps', '应用与账号'), AppsPage],
      ['models', t('Models & keys', '模型与凭据'), ModelsPage],
      ['config', t('Configuration', '运行配置'), ConfigPage],
    ],
  },
];

function parseRoute() {
  const parts = location.hash.replace(/^#\/?/, '').split('/').filter(Boolean);
  const head = parts[0] || 'overview';
  // Backwards-compatible aliases for old bookmarks pointing at #/prompt or #/plugins.
  if (head === 'prompt') return { id: 'persona', subtab: 'prompt' };
  if (head === 'plugins') {
    const rest = parts.slice(1).join('/');
    try { history.replaceState(null, '', rest ? `#/apps/${rest}` : '#/apps'); } catch { /* ignore */ }
    return { id: 'apps', subtab: parts[1] || '' };
  }
  return { id: head, subtab: parts[1] || '' };
}

/** The overview, polled, and the daemon's live view, pushed: every page reads both. */
function useLive() {
  const [live, setLive] = useState({ connected: false, message: '', status: undefined, items: [] });
  useEffect(() => {
    const source = new EventSource('/api/live');
    source.onmessage = message => {
      const packet = JSON.parse(message.data);
      setLive(current => {
        if (packet.type === 'snapshot') return { connected: packet.connected, message: packet.message, status: packet.status, items: packet.items };
        if (packet.type === 'connection') return { ...current, connected: packet.connected, message: packet.message, ...(packet.connected ? {} : { status: undefined }) };
        const { change } = packet;
        if (change.type === 'status') return { ...current, status: change.status };
        const items = current.items.filter(item => item.id !== change.item.id);
        items.push(change.item);
        return { ...current, items: items.slice(-300) };
      });
    };
    source.onerror = () => setLive(current => ({ ...current, connected: false, message: t('Page connection lost; reconnecting', '网页连接中断，正在重连') }));
    return () => source.close();
  }, []);
  return live;
}

function App({ initial }) {
  const [route, setRoute] = useState(parseRoute);
  const [overview, setOverview] = useState(initial);
  const live = useLive();

  useEffect(() => {
    const change = () => setRoute(parseRoute());
    addEventListener('hashchange', change);
    return () => removeEventListener('hashchange', change);
  }, []);

  const refresh = () => api('/api/overview').then(setOverview, () => {});
  // A tab nobody is looking at asks nothing; it catches up when it is shown again.
  useEffect(() => {
    const timer = setInterval(() => { if (!document.hidden) refresh(); }, 5000);
    const shown = () => { if (!document.hidden) refresh(); };
    document.addEventListener('visibilitychange', shown);
    return () => { clearInterval(timer); document.removeEventListener('visibilitychange', shown); };
  }, []);

  const groups = navGroups();
  const flat = groups.flatMap(g => g.items.map(item => ({ group: g.label, id: item[0], label: item[1], Page: item[2] })));
  const current = flat.find(item => item.id === route.id) ?? flat[0];
  const Page = current.Page;
  const daemon = overview.daemon;
  const paused = live.status?.paused ?? overview.status?.paused;
  const pending = daemon.running && daemon.changed.length > 0;

  return html`<div class="shell">
    <aside class="side">
      <a class="brand" href="#/overview">
        <span class="brand-moon" aria-hidden="true"></span>
        <span>${t('Qiuyue', '洛秋月')}<small>QUIET MOON WORKBENCH</small></span>
      </a>
      <nav aria-label=${t('Main navigation', '主导航')}>
        ${groups.map(group => html`<${Fragment} key=${group.label}>
          <div class="nav-label">${group.label}</div>
          ${group.items.map(([id, label]) => html`
            <a key=${id} href=${`#/${id}`} class=${id === current.id ? 'active' : ''} aria-current=${id === current.id ? 'page' : undefined}>
              <${Icon} name=${id} /><span>${label}</span>
            </a>`)}
        <//>`)}
      </nav>
      <div class="side-foot">
        <div class="side-status-card">
          <div class="row">
            <span class=${`dot ${daemon.running ? (paused ? 'warn' : live.connected ? 'ok' : 'warn') : 'bad'}`}></span>
            <strong>${!daemon.running ? t('Daemon stopped', '服务未运行') : paused ? t('Paused', '思考已暂停') : t('Daemon running', '服务运行中')}</strong>
          </div>
          <span class="side-muted">${live.connected ? t('Live telemetry connected', '实时动态流已连接') : t('Read-only database view', '数据库只读视图可用')}</span>
          ${pending || !overview.config.valid ? html`<div class="row wrap" style="margin-top:6px">
            ${pending ? html`<a href="#/overview"><${Badge} kind="warn">${t('Restart needed', '待重启')}<//></a>` : null}
            ${!overview.config.valid ? html`<a href="#/config"><${Badge} kind="bad">${t('Config invalid', '配置无效')}<//></a>` : null}
          </div>` : null}
        </div>
      </div>
    </aside>

    <div class="workspace">
      <header class="topbar">
        <div class="breadcrumb">
          <span class="crumb-root">${t('Qiuyue', '洛秋月')}</span>
          <span class="crumb-sep">/</span>
          <span class="crumb-group">${current.group}</span>
          <span class="crumb-sep">/</span>
          <strong>${current.label}</strong>
        </div>
        <div class="row wrap topbar-right">
          <${Badge} kind=${!daemon.running ? 'bad' : paused ? 'warn' : live.connected ? 'ok' : 'warn'}>
            <span class=${`dot ${!daemon.running ? 'bad' : paused ? 'warn' : live.connected ? 'ok' : 'warn'}`}></span>
            ${!daemon.running ? t('Offline', '离线') : paused ? t('Paused', '已暂停') : live.connected ? t('Live', '实时') : t('Reconnecting', '重连中')}
          <//>
          <${Appearance} />
        </div>
      </header>
      <main class="content">
        <${Page} overview=${overview} live=${live} refresh=${refresh} subtab=${route.subtab} />
      </main>
    </div>
    <${Toasts} />
  </div>`;
}

const root = document.getElementById('app');
api('/api/overview').then(initial => {
  setLang(initial.lang);
  document.title = t('Qiuyue · Operator Workbench', '洛秋月 · 运营工作台');
  render(html`<${App} initial=${initial} />`, root);
}, error => { root.textContent = error.message; });
