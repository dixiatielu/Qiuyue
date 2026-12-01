import {
  ago, api, Badge, Card, duration, EmptyState, failed, formatBytes, fullDate, html, Loading, Modal, number, PageHeader, percent, StatTile, Tabs, t, time, toast, useAsync, useEffect, useState,
} from '../lib.js';
import { Icon } from '../icons.js';
import { MemoryDetailModal, memoryKindLabel } from '../memory-modals.js';
import { ReplayCaptureModal } from '../replay-capture.js';

const categoryTone = cat => ({
  safety: 'bad',
  restraint: 'info',
  memory: 'accent',
  style: 'ok',
  engagement: 'ok',
  tools: 'warn',
})[cat] ?? '';

function EvalWorkbench() {
  const [role, setRole] = useState('main');
  const casesState = useAsync(() => api(`/api/eval/cases?role=${encodeURIComponent(role)}`), [role]);
  const historyState = useAsync(() => api('/api/eval/history'));
  const [selectedCases, setSelectedCases] = useState([]);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [running, setRunning] = useState(false);
  const [activeId, setActiveId] = useState(null);
  const [compareId, setCompareId] = useState(null);

  const casesLoadedForRole = casesState.data?.role === role;
  const allCases = casesLoadedForRole ? (casesState.data?.cases ?? []) : [];
  const entries = historyState.data?.entries ?? [];

  useEffect(() => {
    if (casesState.data?.role === role) {
      setSelectedCases((casesState.data.cases ?? []).map(c => c.id));
    } else {
      setSelectedCases([]);
    }
  }, [casesState.data, role]);

  useEffect(() => {
    if (!entries.length) { setActiveId(null); setCompareId(null); return; }
    if (!activeId || !entries.some(e => e.runId === activeId)) setActiveId(entries[0].runId);
    if (compareId && !entries.some(e => e.runId === compareId)) setCompareId(null);
  }, [entries, activeId, compareId]);

  const active = entries.find(e => e.runId === activeId) ?? entries[0];
  const baseline = compareId ? entries.find(e => e.runId === compareId) : null;

  const toggleCase = id => {
    setSelectedCases(prev => {
      const list = prev ?? [];
      return list.includes(id) ? list.filter(x => x !== id) : [...list, id];
    });
  };

  const runEval = async () => {
    const validIds = new Set(allCases.map(c => c.id));
    const picked = (selectedCases ?? []).filter(id => validIds.has(id));
    if (!picked.length) { failed(new Error(t('Select at least one eval case.', '请至少选择一个评测用例。'))); return; }
    setRunning(true);
    try {
      const { entry } = await api('/api/eval/run', { method: 'POST', body: { role, caseIds: picked } });
      await historyState.reload();
      setActiveId(entry.runId);
      if (entries[0]) setCompareId(entries[0].runId);
      toast(t(`Eval finished: ${entry.passed}/${entry.total} passed (${percent(entry.score, 0)}).`, `评测完成：${entry.passed}/${entry.total} 通过（${percent(entry.score, 0)}）。`), entry.ok ? 'ok' : 'info');
    } catch (error) { failed(error); }
    finally { setRunning(false); }
  };

  const removeRun = async runId => {
    if (!confirm(t('Remove this eval report from history?', '从历史记录中删除这份评测报告？'))) return;
    try {
      await api(`/api/eval/history/${encodeURIComponent(runId)}`, { method: 'DELETE' });
      await historyState.reload();
      toast(t('Eval report removed.', '已删除评测报告。'), 'ok');
    } catch (error) { failed(error); }
  };

  const diffRows = active && baseline ? (() => {
    const mapA = new Map(active.results.map(r => [r.id, r]));
    const mapB = new Map(baseline.results.map(r => [r.id, r]));
    const ids = [...new Set([...mapA.keys(), ...mapB.keys()])];
    return ids.map(id => {
      const cur = mapA.get(id), prev = mapB.get(id);
      let status = 'same';
      if (cur && prev) {
        if (cur.passed && !prev.passed) status = 'improved';
        else if (!cur.passed && prev.passed) status = 'regressed';
      } else status = 'changed';
      return { id, cur, prev, status };
    });
  })() : [];

  return html`<div class="stack">
    <${Card} title=${t('Run behavioral evaluation', '运行行为回归评测')}
      subtitle=${t('Executes isolated in-memory eval cases (zero external side effects) and saves sanitized score reports to data/webui/eval-history.json.', '在纯内存隔离环境中执行行为评测（无外部副作用），并将脱敏结果存入 data/webui/eval-history.json。')}
      actions=${html`
        <div class="segmented" role="group" aria-label=${t('Model role', '模型角色')}>
          <button type="button" class=${role === 'main' ? 'active' : ''} onClick=${() => setRole('main')}>${t('Main (main)', '主思考（main）')}</button>
          <button type="button" class=${role === 'review' ? 'active' : ''} onClick=${() => setRole('review')}>${t('Review (review)', '记忆复盘（review）')}</button>
        </div>
        <button class="primary" disabled=${running || !casesLoadedForRole || !selectedCases.length} onClick=${runEval}>
          ${running ? t('Running suite…', '评测执行中…') : t(`Run ${selectedCases.length} cases`, `运行 ${selectedCases.length} 个用例`)}
        </button>`}>
      ${!casesLoadedForRole ? html`<${Loading} state=${casesState} />` : html`
        <div class="row between wrap">
          <div class="row wrap">
            <span class="muted small">${t(`${selectedCases?.length ?? 0} of ${allCases.length} built-in cases selected`, `已选 ${selectedCases?.length ?? 0} / ${allCases.length} 个内置用例`)}</span>
            <button type="button" class="ghost tiny" onClick=${() => setPickerOpen(!pickerOpen)}>
              ${pickerOpen ? t('Hide case selector', '收起用例筛选') : t('Choose cases…', '筛选评测用例…')}
            </button>
          </div>
          ${pickerOpen ? html`<div class="row">
            <button type="button" class="ghost tiny" onClick=${() => setSelectedCases(allCases.map(c => c.id))}>${t('Select all', '全选')}</button>
            <button type="button" class="ghost tiny" onClick=${() => setSelectedCases([])}>${t('Clear', '清空')}</button>
          </div>` : null}
        </div>
        ${pickerOpen ? html`<div class="eval-case-grid" style="margin-top:14px">
          ${allCases.map(item => {
            const checked = (selectedCases ?? []).includes(item.id);
            return html`<label key=${item.id} class=${`eval-case-chip ${checked ? 'checked' : ''}`}>
              <input type="checkbox" checked=${checked} onChange=${() => toggleCase(item.id)} />
              <span>
                <span class="row wrap">
                  <strong class="mono small">${item.id}</strong>
                  <${Badge} kind=${categoryTone(item.category)}>${item.category}<//>
                </span>
                <span class="muted small">${item.description}</span>
              </span>
            </label>`;
          })}
        </div>` : null}
      `}
    <//>

    <div class="grid2 eval-history-grid">
      <${Card} title=${t('Saved run history', '历史评测记录')} actions=${html`<button class="ghost tiny" onClick=${historyState.reload}>${t('Refresh', '刷新')}</button>`}>
        ${!historyState.data ? html`<${Loading} state=${historyState} />` : !entries.length ? html`
          <${EmptyState} compact icon=${html`<${Icon} name="eval" />`}
            title=${t('No eval runs recorded yet', '尚无评测记录')}
            description=${t('Run the behavioral suite above to establish a baseline and compare models over time.', '点击上方运行评测，建立基线以便跨模型对比。')} />` : html`
          <div class="eval-run-list">
            ${entries.map(entry => {
              const isSelected = active?.runId === entry.runId;
              const isBaseline = baseline?.runId === entry.runId;
              return html`<div key=${entry.runId} class=${`eval-run-item ${isSelected ? 'active' : ''}`}>
                <div class="row between wrap">
                  <button type="button" class="link" onClick=${() => setActiveId(entry.runId)}>
                    <strong>${entry.provider}/${entry.modelId}</strong>
                  </button>
                  <span class="row">
                    <${Badge} kind=${entry.ok ? 'ok' : entry.score >= 0.7 ? 'warn' : 'bad'}>${entry.passed}/${entry.total} · ${percent(entry.score, 0)}<//>
                  </span>
                </div>
                <div class="row between wrap muted small" style="margin-top:6px">
                  <span class="mono">${fullDate(entry.at)} · ${entry.role} · ${duration(entry.ms)}</span>
                  <span class="row">
                    ${!isSelected ? html`<button type="button" class=${`ghost tiny ${isBaseline ? 'active-chip' : ''}`} onClick=${() => setCompareId(isBaseline ? null : entry.runId)}>
                      ${isBaseline ? t('Comparing ✓', '对比中 ✓') : t('Compare', '对比')}
                    </button>` : null}
                    <button type="button" class="ghost tiny danger" onClick=${() => removeRun(entry.runId)}>${t('Delete', '删除')}</button>
                  </span>
                </div>
              </div>`;
            })}
          </div>`}
      <//>

      <${Card} title=${baseline && active ? t('Side-by-side comparison', '双次评测对比') : active ? t('Run details', '评测明细') : t('Report details', '报告详情')}
        subtitle=${baseline && active
          ? html`<span class="mono">${baseline.provider}/${baseline.modelId} (${percent(baseline.score, 0)}) → ${active.provider}/${active.modelId} (${percent(active.score, 0)})</span>`
          : active ? html`<span class="mono">${active.provider}/${active.modelId} · ${active.role} · ${fullDate(active.at)}</span>` : null}
        actions=${baseline ? html`<button class="ghost tiny" onClick=${() => setCompareId(null)}>${t('Exit diff', '退出对比')}</button>` : null}>
        ${!active ? html`<p class="muted small">${t('Select a run from history to inspect per-case outcomes, tool calls, and replies.', '在左侧选择一次评测记录查看逐项结果、工具调用与回复。')}</p>`
          : baseline ? html`<div class="table-wrap" style="margin-top:0"><table class="table small">
            <thead><tr>
              <th>${t('Case', '用例')}</th>
              <th>${t('Baseline', '基线')}</th>
              <th>${t('Selected', '当前')}</th>
              <th>${t('Delta', '变化')}</th>
            </tr></thead>
            <tbody>${diffRows.map(row => html`<tr key=${row.id}>
              <td><strong class="mono">${row.id}</strong>${row.cur?.failure ? html`<div class="error small">${row.cur.failure}</div>` : null}</td>
              <td>${row.prev ? html`<${Badge} kind=${row.prev.passed ? 'ok' : 'bad'}>${row.prev.passed ? 'PASS' : 'FAIL'}<//> <span class="muted mono">${row.prev.ms}ms</span>` : '—'}</td>
              <td>${row.cur ? html`<${Badge} kind=${row.cur.passed ? 'ok' : 'bad'}>${row.cur.passed ? 'PASS' : 'FAIL'}<//> <span class="muted mono">${row.cur.ms}ms</span>` : '—'}</td>
              <td>${row.status === 'improved' ? html`<${Badge} kind="ok">${t('Improved', '修复')}<//>` : row.status === 'regressed' ? html`<${Badge} kind="bad">${t('Regression', '退化')}<//>` : html`<span class="muted">—</span>`}</td>
            </tr>`)}</tbody>
          </table></div>` : html`<div class="eval-results-list">
            ${active.results.map(res => html`<div key=${res.id} class=${`eval-res-item ${res.passed ? 'pass' : 'fail'}`}>
              <div class="row between wrap">
                <span class="row wrap">
                  <${Badge} kind=${res.passed ? 'ok' : 'bad'}>${res.passed ? t('PASS', '通过') : t('FAIL', '失败')}<//>
                  <strong class="mono small">${res.id}</strong>
                  <${Badge} kind=${categoryTone(res.category)}>${res.category}<//>
                </span>
                <span class="muted small mono">${res.ms} ms</span>
              </div>
              ${res.failure ? html`<p class="note error small" style="margin-top:8px">${res.failure}</p>` : null}
              ${res.notes?.length ? html`<div class="small muted" style="margin-top:6px">${res.notes.join(' · ')}</div>` : null}
              ${res.toolCalls?.length ? html`<div class="small mono muted" style="margin-top:6px">${t('Tools:', '调用工具：')} ${res.toolCalls.join(', ')}</div>` : null}
              ${res.replies?.length ? html`<div class="small pre eval-reply">${res.replies.join('\n---\n')}</div>` : null}
            </div>`)}
          </div>`}
      <//>
    </div>
  </div>`;
}

function ReplayWorkbench() {
  const state = useAsync(() => api('/api/replay-drafts'));
  const recentState = useAsync(() => api('/api/events/recent?limit=25'));
  const [captureSeed, setCaptureSeed] = useState(null);
  const [showRecent, setShowRecent] = useState(false);

  const drafts = state.data?.drafts ?? [];
  const exportJson = JSON.stringify(state.data?.exportCases ?? [], null, 2);

  const copyExport = async () => {
    try {
      await navigator.clipboard.writeText(exportJson);
      toast(t('Copied qiuyue replay JSON to clipboard.', '已复制适用于 qiuyue replay 的 JSON。'), 'ok');
    } catch {
      toast(t('Clipboard unavailable; use the download button instead.', '无法访问剪贴板，请使用导出下载按钮。'), 'error');
    }
  };

  const remove = async id => {
    if (!confirm(t(`Delete replay case "${id}"?`, `删除回放用例「${id}」？`))) return;
    try {
      await api(`/api/replay-drafts/${encodeURIComponent(id)}`, { method: 'DELETE' });
      await state.reload();
      toast(t('Replay case deleted.', '已删除回放用例。'), 'ok');
    } catch (error) { failed(error); }
  };

  return html`<div class="stack">
    <${Card} title=${t('Private replay dataset drafts', '私密回放样本草稿集')}
      subtitle=${t('Save real moments from the Live Activity Feed or recent DB events, annotate expected gold memories, and export clean JSON for `qiuyue replay`.', '从实时动态或历史事件中一键收藏关键瞬间，标注期望命中的记忆 ID，导出可直接供 qiuyue replay 运行的纯 JSON。')}
      actions=${html`
        <button class="ghost" onClick=${() => setShowRecent(!showRecent)}>${showRecent ? t('Hide recent events', '收起近期事件') : t('Pick from recent events', '从近期事件选取')}</button>
        <button class="ghost" disabled=${!drafts.length} onClick=${copyExport}>${t('Copy JSON', '复制 JSON')}</button>
        <a class=${`button ${drafts.length ? '' : 'disabled-link'}`} href="/api/replay-drafts/export?download=true" download="replay-cases.json">${t('Export JSON', '导出 JSON')}</a>
        <button class="primary" onClick=${() => setCaptureSeed({})}>${t('+ New case', '+ 新建用例')}</button>`}>

      ${showRecent ? html`<div class="recent-picker">
        <div class="row between" style="margin-bottom:10px">
          <strong class="small">${t('Recent events in life.sqlite', '数据库中的近期事件')}</strong>
          <button class="ghost tiny" onClick=${recentState.reload}>${t('Refresh', '刷新')}</button>
        </div>
        ${!recentState.data ? html`<${Loading} state=${recentState} />` : !recentState.data.items.length ? html`<p class="muted small">${t('No recent events found.', '暂无事件记录。')}</p>` : html`
          <div class="compact-list">${recentState.data.items.slice(0, 12).map(ev => html`
            <div key=${ev.id} class="compact-list-item">
              <div class="row between wrap">
                <span class="small"><strong>${ev.actorName || ev.kind}</strong>${ev.conversationName ? html` · <span class="muted">${ev.conversationName}</span>` : null} · <span class="mono muted">${time(ev.at, false)}</span></span>
                <button class="ghost tiny" onClick=${() => setCaptureSeed({
                  id: ev.id, triggers: [ev.id], at: ev.at, query: ev.text.slice(0, 160),
                  preview: { sender: ev.actorName, conversation: ev.conversation, conversationName: ev.conversationName, text: ev.text, eventKind: ev.kind },
                })}>${t('Capture', '收藏为用例')}</button>
              </div>
              <div class="small muted clamp" style="margin-top:4px">${ev.text}</div>
            </div>`)}</div>`}
      </div>` : null}

      ${!state.data ? html`<${Loading} state=${state} />` : !drafts.length ? html`
        <${EmptyState} icon=${html`<${Icon} name="replay" />`}
          title=${t('No replay drafts saved yet', '还没有收藏回放样本')}
          description=${t('Click "Save as replay case" on any message in the Live Activity Feed, or pick from recent events above.', '在「总览与动态」的任意消息上点击「存为回放用例」，或点击上方「从近期事件选取」。')}
          action=${html`<button class="primary" onClick=${() => setShowRecent(true)}>${t('Browse recent events', '浏览近期事件')}</button>`} />` : html`
        <div class="replay-draft-list">
          ${drafts.map(draft => html`<article key=${draft.id} class="replay-draft-card">
            <div class="row between wrap">
              <div class="row wrap">
                <strong class="mono">${draft.id}</strong>
                ${draft.did ? html`<${Badge} kind=${draft.did === 'missed' || draft.did === 'wrong' ? 'warn' : 'ok'}>did: ${draft.did}<//>` : null}
                <${Badge}>${t(`${draft.triggers.length} trigger(s)`, `${draft.triggers.length} 条触发`)}<//>
                <${Badge} kind=${draft.gold.length ? 'info' : ''}>${t(`${draft.gold.length} gold`, `${draft.gold.length} 条期望记忆`)}<//>
              </div>
              <div class="row">
                <span class="muted small mono">${fullDate(draft.updatedAt)}</span>
                <button class="ghost tiny" onClick=${() => setCaptureSeed({ ...draft, draftId: draft.id, editing: true })}>${t('Edit', '编辑')}</button>
                <button class="ghost tiny danger" onClick=${() => remove(draft.id)}>${t('Delete', '删除')}</button>
              </div>
            </div>
            ${draft.preview?.text ? html`<blockquote class="replay-quote">
              <span class="small muted">${draft.preview.sender ? `${draft.preview.sender} · ` : ''}${draft.preview.conversationName ?? ''}</span>
              <div class="small">${draft.preview.text}</div>
            </blockquote>` : null}
            <div class="replay-meta-row mono small muted">
              <span>triggers: ${draft.triggers.join(', ')}</span>
              ${draft.gold.length ? html`<span>gold: ${draft.gold.join(', ')}</span>` : null}
              ${draft.query ? html`<span>query: "${draft.query}"</span>` : null}
            </div>
            ${draft.note ? html`<p class="small" style="margin:6px 0 0">${draft.note}</p>` : null}
          </article>`)}
        </div>
        <details style="margin-top:16px">
          <summary>${t(`Export JSON preview (${drafts.length} cases · qiuyue replay compatible)`, `导出 JSON 预览（${drafts.length} 条 · 兼容 qiuyue replay）`)}</summary>
          <pre class="preview">${exportJson}</pre>
        </details>
      `}
    <//>
    ${captureSeed ? html`<${ReplayCaptureModal} seed=${captureSeed} onClose=${() => setCaptureSeed(null)} onSaved=${() => state.reload()} />` : null}
  </div>`;
}

function HotBackupModal({ onClose, onDone }) {
  const [out, setOut] = useState('');
  const [keep, setKeep] = useState('');
  const [busy, setBusy] = useState(false);

  const run = async () => {
    setBusy(true);
    try {
      const body = {};
      if (out.trim()) body.out = out.trim();
      if (keep.trim()) body.keep = Number(keep.trim());
      const result = await api('/api/backup', { method: 'POST', body });
      toast(t('Hot backup created successfully.', '在线热备份已创建。'), 'ok');
      onDone(result);
    } catch (error) { failed(error); }
    finally { setBusy(false); }
  };

  return html`<${Modal} title=${t('Create online hot backup', '创建在线热备份')} onClose=${() => { if (!busy) onClose(); }}
    footer=${html`<button class="ghost" disabled=${busy} onClick=${onClose}>${t('Cancel', '取消')}</button><button class="primary" disabled=${busy} onClick=${run}>${busy ? t('Backing up…', '备份中…') : t('Create backup now', '立即创建热备份')}</button>`}>
    <p class="note ok">${t('Runs SQLite VACUUM INTO through the running daemon without stopping thoughts, and copies config.json, persona, prompt, and drawings.', '通过常驻进程执行 SQLite VACUUM INTO（无需停机），并一并备份 config.json、人格、提示词与作品库图片。')}</p>
    <p class="note warn">${t('Security boundary: credentialsFile and secret files are strictly excluded from every backup archive.', '安全边界：凭据文件（credentialsFile）与密钥会被严格排除，不会进入任何备份目录。')}</p>
    <div class="fields" style="margin-top:0">
      <div class="field wide">
        <div class="field-label"><label>${t('Destination directory (optional)', '备份目录（可选）')}</label></div>
        <input class="mono" value=${out} placeholder=${t('Default: backups/ beside life.sqlite', '默认：life.sqlite 同级 backups/ 目录')} onInput=${event => setOut(event.currentTarget.value)} spellcheck="false" />
      </div>
      <div class="field wide">
        <div class="field-label"><label>${t('Rotate & keep latest N backups (optional)', '自动轮转保留份数（可选）')}</label></div>
        <input type="number" min="1" max="1000" class="num" value=${keep} placeholder=${t('Leave blank to keep all', '留空表示全部保留')} onInput=${event => setKeep(event.currentTarget.value)} />
      </div>
    </div>
  <//>`;
}

function HealthDiagnostics({ daemonRunning }) {
  const state = useAsync(() => api('/api/health'));
  const [inspectMemoryId, setInspectMemoryId] = useState(null);
  const [backupOpen, setBackupOpen] = useState(false);
  const [lastBackup, setLastBackup] = useState(null);
  const data = state.data;

  if (!data) return html`<${Loading} state=${state} />`;

  const bannerTone = data.status === 'bad' ? 'error' : data.status === 'warn' ? 'warn' : 'ok';
  const bannerTitle = data.status === 'bad'
    ? t('Critical health items require operator review', '发现需要运营者处理的健康告警')
    : data.status === 'warn'
      ? t('Healthy overall, with items approaching maintenance thresholds', '整体正常，但有部分指标接近维护阈值')
      : t('All read-only database health checks look healthy', '只读数据库健康检查全部正常');

  const indexedRatio = data.embeddingIndex.recallableTotal
    ? data.embeddingIndex.indexedCount / data.embeddingIndex.recallableTotal
    : 1;

  return html`<div class="stack">
    <div class=${`note ${bannerTone} alert-banner`}>
      <${Icon} name=${data.status === 'ok' ? 'health' : 'alert'} />
      <div class="spacer">
        <strong>${bannerTitle}</strong>
        <div class="small muted">${t('Read-only inspection of life.sqlite at', '对 life.sqlite 的只读检查时间：')} ${fullDate(data.checkedAt)} · ${t(`${data.memorySummary.activeTotal} active / ${data.memorySummary.historicalTotal} historical memories`, `${data.memorySummary.activeTotal} 条生效 / ${data.memorySummary.historicalTotal} 条历史记忆`)}</div>
      </div>
      <div class="row wrap">
        <button class="primary tiny" disabled=${!daemonRunning} title=${daemonRunning ? '' : t('Start the daemon to run an online hot backup', '请先启动常驻进程以执行在线热备份')} onClick=${() => setBackupOpen(true)}>${t('Hot backup…', '在线热备份…')}</button>
        <button class="ghost tiny" disabled=${state.loading} onClick=${state.reload}>${t('Re-check', '重新检查')}</button>
      </div>
    </div>

    ${lastBackup ? html`<${Card} title=${t('Latest hot backup manifest', '最近一次热备份清单')}
      subtitle=${html`<span class="mono">${lastBackup.backupDir}</span>`}
      actions=${html`<${Badge} kind="ok">VACUUM INTO<//><button class="ghost tiny" onClick=${() => setLastBackup(null)}>${t('Dismiss', '收起')}</button>`}>
      <div class="mem-facts-grid">
        <div><span>${t('Database snapshot', '数据库快照')}</span><strong>${lastBackup.manifest?.database?.file} · ${formatBytes(lastBackup.manifest?.database?.bytes)}</strong></div>
        <div><span>${t('Gallery drawings', '作品库备份')}</span><strong>${t(`${lastBackup.manifest?.drawings?.count ?? 0} files`, `${lastBackup.manifest?.drawings?.count ?? 0} 个文件`)} · ${formatBytes(lastBackup.manifest?.drawings?.bytes ?? 0)}</strong></div>
        <div><span>${t('Operator files included', '包含配置文件')}</span><span class="mono small">${(lastBackup.manifest?.files ?? []).join(', ') || '—'}</span></div>
        <div><span>${t('Strictly excluded', '严格排除项')}</span><span class="mono small">${(lastBackup.manifest?.excluded ?? []).join(', ') || 'credentialsFile'}</span></div>
      </div>
      ${lastBackup.pruned?.length ? html`<p class="muted small" style="margin:10px 0 0">${t(`Rotated & pruned ${lastBackup.pruned.length} older backup(s).`, `已按保留策略清理 ${lastBackup.pruned.length} 份旧备份。`)}</p>` : null}
    <//>` : null}

    <div class="stats">
      <${StatTile} label=${t('Database footprint', '数据库体积')} value=${formatBytes(data.db.totalBytes)}
        sub=${t(`DB ${formatBytes(data.db.bytes)} · WAL ${formatBytes(data.db.walBytes)}`, `主库 ${formatBytes(data.db.bytes)} · WAL ${formatBytes(data.db.walBytes)}`)} />
      <${StatTile} label=${t('Pending event backlog', '待处理事件积压')}
        kind=${data.pendingEvents.pending > 20 ? 'warn' : ''}
        value=${number(data.pendingEvents.pending)}
        sub=${data.pendingEvents.oldestPendingAgeMs != null
          ? t(`Oldest waiting ${duration(data.pendingEvents.oldestPendingAgeMs)} · ${data.pendingEvents.processing} in flight`, `最早积压 ${duration(data.pendingEvents.oldestPendingAgeMs)} · ${data.pendingEvents.processing} 处理中`)
          : t(`${data.pendingEvents.processing} processing · backlog clear`, `${data.pendingEvents.processing} 处理中 · 无积压`)} />
      <${StatTile} label=${t('Unresolved unknown actions', '未确认外部行动（ADR-0008）')}
        kind=${data.unknownActions.count > 0 ? 'bad' : 'ok'}
        value=${number(data.unknownActions.count)}
        sub=${data.unknownActions.count > 0 ? t('Verify externally before repeating', '请先核实外部结果，切勿盲目重试') : t('No unconfirmed action outcomes', '无未确认结果的行动')} />
      <${StatTile} label=${t('Scopes near char cap', '接近容量上限的范围')}
        kind=${data.scopeUsage.criticalCount > 0 ? 'bad' : data.scopeUsage.nearCapCount > 0 ? 'warn' : 'ok'}
        value=${`${data.scopeUsage.nearCapCount} / ${data.scopeUsage.totalScopes}`}
        sub=${t(`Cap: ${number(data.scopeUsage.limit)} chars (${data.scopeUsage.criticalCount} ≥ 90%)`, `上限 ${number(data.scopeUsage.limit)} 字（${data.scopeUsage.criticalCount} 个 ≥ 90%）`)} />
    </div>

    <div class="grid2">
      <${Card} title=${t('Development scope capacities', '发展范围容量水位')} subtitle=${t('Habits, practices, and impressions approaching development.scopeChars.', '习惯、惯例与印象在各作用域内占用的字数比例。')}>
        ${data.scopeUsage.scopes.length ? html`<div class="scope-health-list">
          ${data.scopeUsage.scopes.slice(0, 12).map(s => html`<div key=${`${s.kind}:${s.scope}`} class="scope-health-row">
            <div class="row between wrap small">
              <span class="row wrap">
                <${Badge} kind=${s.status === 'bad' ? 'bad' : s.status === 'warn' ? 'warn' : ''}>${memoryKindLabel(s.kind)}<//>
                <strong>${s.scopeName ?? s.scope}</strong>
                <span class="muted">(${s.entryCount})</span>
              </span>
              <span class="mono">${s.charsUsed} / ${s.limit} (${percent(s.ratio, 0)})</span>
            </div>
            <div class="meter"><span class=${s.status === 'bad' ? 'bad' : s.status === 'warn' ? 'warn' : ''} style=${`width:${Math.min(100, Math.round(s.ratio * 100))}%`}></span></div>
          </div>`)}
        </div>` : html`<p class="muted small">${t('No active development scopes recorded.', '尚无活跃的发展作用域。')}</p>`}
      <//>

      <${Card} title=${t('Unresolved unknown actions', '未确认外部行动')} subtitle=${t('Actions whose remote outcome was interrupted or timed out (ADR-0008).', '因超时或中断导致外部结果未确认的行动记录（ADR-0008）。')}>
        ${data.unknownActions.items.length ? html`<div class="compact-list">
          ${data.unknownActions.items.map(action => html`<div key=${action.id} class="compact-list-item">
            <div class="row between wrap">
              <span class="row wrap"><${Badge} kind="bad">unknown<//><strong class="mono small">${action.kind}</strong></span>
              <span class="muted small mono">${fullDate(action.createdAt)}</span>
            </div>
            <div class="small muted" style="margin-top:4px">${action.conversationName ?? action.conversation ?? '—'} · ${action.resultSummary}</div>
            <div class="mono small muted">${action.id}</div>
          </div>`)}
        </div>` : html`<${EmptyState} compact icon=${html`<${Icon} name="eval" />`}
          title=${t('No unresolved unknown actions', '没有未确认的外部行动')}
          description=${t('Every recorded external action has a confirmed outcome.', '所有已记录的外部行动均有明确结果。')} />`}
      <//>
    </div>

    <div class="grid2">
      <${Card} title=${t('Embedding index & rejected memories', '语义索引与被拒记忆')}
        actions=${html`<${Badge} kind=${data.embeddingIndex.enabled ? (data.embeddingIndex.unindexedCount ? 'warn' : 'ok') : ''}>${data.embeddingIndex.enabled ? t('Embedding on', '已开启 Embedding') : t('Embedding off', '未开启 Embedding')}<//>`}>
        <div class="row between small">
          <span class="muted">${t('Indexed recallable memories', '已建立向量的可回忆记忆')}${data.embeddingIndex.model ? ` (${data.embeddingIndex.model})` : ''}</span>
          <span class="mono">${data.embeddingIndex.indexedCount} / ${data.embeddingIndex.recallableTotal} (${percent(indexedRatio, 0)})</span>
        </div>
        <div class="meter"><span class=${data.embeddingIndex.enabled && data.embeddingIndex.unindexedCount > 0 ? 'warn' : ''} style=${`width:${Math.round(indexedRatio * 100)}%`}></span></div>
        <p class="small muted" style="margin-top:8px">${t(`Recall errors in last 7 days: ${data.embeddingIndex.recentRecallErrors}`, `近 7 天向量检索/嵌入错误：${data.embeddingIndex.recentRecallErrors} 次`)}</p>
        ${data.embeddingIndex.rejectedMemories.length ? html`<h3>${t('Rejected memories in trace', 'Trace 中被嵌入接口拒绝的记忆')}</h3>
          <div class="compact-list">${data.embeddingIndex.rejectedMemories.map(item => html`<div key=${item.memoryId} class="compact-list-item">
            <div class="row between wrap">
              <button class="link small" onClick=${() => setInspectMemoryId(item.memoryId)}>${item.title ?? item.memoryId}</button>
              <span class="muted small mono">${time(item.at, false)}</span>
            </div>
            <div class="small error">${item.message}</div>
          </div>`)}</div>` : null}
        ${data.embeddingIndex.unindexedSamples.length ? html`<h3>${t(`Unindexed samples (${data.embeddingIndex.unindexedCount})`, `未建索引样本（共 ${data.embeddingIndex.unindexedCount} 条）`)}</h3>
          <div class="compact-list">${data.embeddingIndex.unindexedSamples.slice(0, 6).map(item => html`<div key=${item.id} class="compact-list-item row between wrap">
            <span class="row wrap"><${Badge}>${memoryKindLabel(item.kind)}<//><button class="link small" onClick=${() => setInspectMemoryId(item.id)}>${item.title}</button></span>
            <span class="muted small mono">${time(item.createdAt, false)}</span>
          </div>`)}</div>` : null}
      <//>

      <${Card} title=${t('0-recall aging experiences', '长期零回忆经历')}
        subtitle=${t(`Active experiences older than ${data.agingExperiences.thresholdDays} days never recalled spontaneously or deliberately.`, `超过 ${data.agingExperiences.thresholdDays} 天仍从未被自然想起或主动检索到的活跃经历。`)}
        actions=${html`<${Badge} kind=${data.agingExperiences.agingZeroRecallCount > 25 ? 'warn' : ''}>${data.agingExperiences.agingZeroRecallCount} ${t('aging', '条陈旧')} · ${data.agingExperiences.zeroRecallTotal} ${t('total 0-recall', '总零回忆')}<//>`}>
        ${data.agingExperiences.samples.length ? html`<div class="compact-list">
          ${data.agingExperiences.samples.slice(0, 10).map(item => html`<div key=${item.id} class="compact-list-item row between wrap">
            <span class="row wrap">
              <button class="link small" onClick=${() => setInspectMemoryId(item.id)}>${item.title}</button>
              ${item.fictional ? html`<${Badge} kind="warn">${t('Fiction', '虚构')}<//>` : null}
            </span>
            <span class="muted small mono">${t(`${item.ageDays}d old`, `${item.ageDays} 天前`)} · ${t('imp', '重要度')} ${item.importance}</span>
          </div>`)}
        </div>` : html`<${EmptyState} compact icon=${html`<${Icon} name="memories" />`}
          title=${t('No aging 0-recall experiences', '没有超过阈值的零回忆经历')}
          description=${t('Older experiences are actively recalled or within the freshness window.', '较早的经历均已被回忆过，或仍在新鲜窗口期内。')} />`}
      <//>
    </div>

    ${inspectMemoryId ? html`<${MemoryDetailModal} id=${inspectMemoryId} onClose=${() => setInspectMemoryId(null)} onSelectMemory=${setInspectMemoryId} />` : null}
    ${backupOpen ? html`<${HotBackupModal} onClose=${() => setBackupOpen(false)} onDone=${res => { setBackupOpen(false); setLastBackup(res); }} />` : null}
  </div>`;
}

export function WorkbenchPage({ overview, subtab }) {
  const [tab, setTab] = useState(subtab || 'health');
  useEffect(() => { if (subtab && ['health', 'eval', 'replay'].includes(subtab)) setTab(subtab); }, [subtab]);

  return html`
    <${PageHeader} title=${t('Eval, replay & health workbench', '评测、回放与健康工作台')} eyebrow="OPERATOR WORKBENCH"
      description=${t('Inspect database health, run behavioral regression suites with history diffs, and curate private replay datasets.', '诊断数据库健康度、运行行为回归评测并对比历史版本、整理私密回放评测样本集。')} />
    <${Tabs} value=${tab} onChange=${setTab} tabs=${[
      ['health', t('Health diagnostics', '健康诊断')],
      ['eval', t('Behavioral eval & history', '行为评测与对比')],
      ['replay', t('Replay drafts & export', '回放样本与导出')],
    ]} />
    ${tab === 'health' ? html`<${HealthDiagnostics} daemonRunning=${Boolean(overview?.daemon?.running)} />` : null}
    ${tab === 'eval' ? html`<${EvalWorkbench} />` : null}
    ${tab === 'replay' ? html`<${ReplayWorkbench} />` : null}
  `;
}
