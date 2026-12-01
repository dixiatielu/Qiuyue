import { api, Badge, DiffView, failed, fullDate, html, Loading, Modal, t, time, toast, useAsync, useState } from './lib.js';
import { Markdown } from './markdown.js';

export const memoryKindLabel = kind => ({
  experience: t('Experience', '经历'),
  note: t('Diary note', '日记随笔'),
  understanding: t('Understanding', '理解'),
  fiction: t('Fiction', '虚构日常'),
  habit: t('Habit', '习惯'),
  practice: t('Practice', '惯例'),
  impression: t('Impression', '印象'),
})[kind] ?? kind;

export const memoryKindTone = kind => ({
  note: 'accent',
  impression: 'info',
  habit: 'ok',
  practice: 'ok',
  fiction: 'warn',
  understanding: 'info',
  experience: '',
})[kind] ?? '';

export const scopeLabel = entry => {
  if (!entry.scope) return t('Unscoped', '无限定范围');
  if (entry.scope === 'global') return t('Everywhere (global)', '全局');
  return entry.scopeName ? `${entry.scopeName} · ${entry.scope}` : entry.scope;
};

/** Full provenance & version inspector for any memory (active or historical). */
export function MemoryDetailModal({ id, onClose, onSelectMemory, onAction }) {
  const detail = useAsync(() => api(`/api/memory/${encodeURIComponent(id)}`), [id]);
  const data = detail.data;
  const mem = data?.memory;
  return html`<${Modal} wide title=${mem ? mem.title : t('Memory inspection', '记忆详情')} onClose=${onClose}
    footer=${mem && onAction ? html`
      ${mem.active ? html`
        <button class="ghost" onClick=${() => onAction('correct', mem)}>${t('Correct…', '修正…')}</button>
        ${['habit', 'practice', 'impression'].includes(mem.kind) ? html`<button class="ghost" onClick=${() => onAction('retire', mem)}>${t('Retire…', '停用…')}</button>` : null}
      ` : null}
      <button class="ghost danger" onClick=${() => onAction('forget', mem)}>${t('Forget…', '删除…')}</button>
      <span class="spacer"></span>
      <button class="primary" onClick=${onClose}>${t('Close', '关闭')}</button>
    ` : null}>
    ${!data ? html`<${Loading} state=${detail} />` : html`
      <div class="mem-meta-strip">
        <${Badge} kind=${memoryKindTone(mem.kind)}>${memoryKindLabel(mem.kind)}<//>
        ${mem.active ? html`<${Badge} kind="ok">${t('Active', '生效中')}<//>` : html`<${Badge} kind="warn">${t('Historical', '历史版本')}<//>`}
        ${mem.fictional ? html`<${Badge} kind="warn">${t('Fictional', '虚构')}<//>` : null}
        ${mem.scope ? html`<${Badge}>${scopeLabel({ scope: mem.scope, scopeName: data.scopeName })}<//>` : null}
        <span class="muted small">${t('Importance', '重要度')} <strong>${mem.importance}/10</strong></span>
        <span class="muted small">${fullDate(mem.createdAt)}</span>
      </div>

      <div class="mem-prose-box"><${Markdown} text=${mem.content} /></div>

      <div class="mem-facts-grid">
        <div><span>${t('Memory ID', '记忆 ID')}</span><code class="mono">${mem.id}</code></div>
        <div><span>${t('Recall counts', '回忆次数')}</span><strong>${t(`Spontaneous ${data.recallStats?.spontaneous ?? 0} · Deliberate ${data.recallStats?.deliberate ?? 0}`, `自然想起 ${data.recallStats?.spontaneous ?? 0} · 主动检索 ${data.recallStats?.deliberate ?? 0}`)}${data.recallStats?.lastAt ? ` · ${time(data.recallStats.lastAt, false)}` : ''}</strong></div>
        ${mem.subjects?.length ? html`<div><span>${t('Subjects', '相关人物/主体')}</span><span class="mono small">${mem.subjects.join(', ')}</span></div>` : null}
        ${mem.conversations?.length ? html`<div><span>${t('Conversations', '关联会话')}</span><span class="mono small">${mem.conversations.join(', ')}</span></div>` : null}
      </div>

      ${data.supersededBy?.length ? html`
        <div class="provenance-section">
          <h3>${t('Replaced by newer version', '已被新版本替代')}</h3>
          <div class="provenance-list">${data.supersededBy.map(next => html`
            <div key=${next.id} class="provenance-item">
              <div class="row wrap between">
                <span class="row wrap"><${Badge} kind=${next.active ? 'ok' : ''}>${next.active ? t('Current', '当前') : t('Older', '旧版')}<//>
                  <button class="link" onClick=${() => onSelectMemory?.(next.id)}>${next.title}</button></span>
                <span class="muted small mono">${time(next.createdAt)}</span>
              </div>
              <div class="mono small muted">${next.id}</div>
            </div>`)}</div>
        </div>` : null}

      <div class="provenance-section">
        <h3>${t('Provenance & sources', '依据来源')} <span class="muted small">(${data.sources.length})</span></h3>
        ${data.sources.length ? html`<div class="provenance-list">${data.sources.map(source => html`
          <div key=${source.id} class="provenance-item">
            <div class="row wrap between">
              <span class="row wrap">
                <${Badge}>${source.kind}<//>
                ${source.actorName ? html`<strong>${source.actorName}</strong>` : null}
                ${source.conversationName ? html`<span class="muted small">${source.conversationName}</span>` : null}
                ${source.id.startsWith('m:') && onSelectMemory ? html`<button class="link mono small" onClick=${() => onSelectMemory(source.id)}>${source.id}</button>` : html`<code class="mono small muted">${source.id}</code>`}
              </span>
              <span class="muted small">${source.at ? fullDate(source.at) : '—'}</span>
            </div>
            ${source.text ? html`<div class="small pre provenance-excerpt">${source.text}</div>` : null}
            ${source.snippet ? html`<div class="small muted pre provenance-excerpt">${source.snippet}</div>` : null}
          </div>`)}</div>` : html`<p class="muted small">${t('No external source records linked.', '没有关联的外部依据记录。')}</p>`}
      </div>

      ${data.dependents?.length ? html`
        <div class="provenance-section">
          <h3>${t('Derived memories citing this', '以此为依据的衍生记忆')} <span class="muted small">(${data.dependents.length})</span></h3>
          <div class="provenance-list">${data.dependents.map(dep => html`
            <div key=${dep.id} class="provenance-item">
              <div class="row wrap between">
                <span class="row wrap">
                  <${Badge} kind=${memoryKindTone(dep.kind)}>${memoryKindLabel(dep.kind)}<//>
                  ${dep.active ? null : html`<${Badge} kind="warn">${t('Historical', '历史')}<//>`}
                  <button class="link" onClick=${() => onSelectMemory?.(dep.id)}>${dep.title}</button>
                </span>
                <span class="muted small">${time(dep.createdAt)}</span>
              </div>
            </div>`)}</div>
        </div>` : null}

      ${data.versions?.length ? html`
        <div class="provenance-section">
          <h3>${t('Version history & diffs', '历史版本对比')} <span class="muted small">(${data.versions.length})</span></h3>
          ${data.versions.map((version, index) => html`<details class="version-diff" open=${index === 0}>
            <summary><span class="mono small">${fullDate(version.createdAt)}</span> · ${version.title} <span class="mono small muted">(${version.id})</span></summary>
            <${DiffView} before=${version.content} after=${index === 0 ? mem.content : data.versions[index - 1].content} />
          </details>`)}
        </div>` : null}
    `}
  <//>`;
}

export function CorrectMemoryModal({ entry, onClose, onDone }) {
  const [content, setContent] = useState(entry.content);
  const [busy, setBusy] = useState(false);
  const save = async () => {
    setBusy(true);
    try {
      await api(`/api/memory/${encodeURIComponent(entry.id)}/correct`, { method: 'POST', body: { content } });
      toast(t('Corrected; the old version is kept in history.', '已修正，旧版本保留在历史中。'), 'ok');
      onDone();
    } catch (error) { failed(error); }
    finally { setBusy(false); }
  };
  return html`<${Modal} wide title=${`${t('Correct memory', '修正记忆')}: ${entry.title}`} onClose=${onClose}
    footer=${html`<button class="ghost" onClick=${onClose}>${t('Cancel', '取消')}</button><button class="primary" disabled=${busy || !content.trim() || content === entry.content} onClick=${save}>${busy ? t('Saving…', '保存中…') : t('Save correction', '保存修正')}</button>`}>
    <p class="note">${t('An operator correction sends a control command to the daemon, creating a new version citing your correction while preserving history. Any thought under way is interrupted.', '运营者修正会通过控制通道发给常驻进程，生成新版本并保留旧版历史。正在进行的思考会被中止。')}</p>
    <textarea class="editor short" value=${content} onInput=${event => setContent(event.currentTarget.value)}></textarea>
    <${DiffView} before=${entry.content} after=${content} />
  <//>`;
}

export function RetireMemoryModal({ entry, onClose, onDone }) {
  const [busy, setBusy] = useState(false);
  const retire = async () => {
    setBusy(true);
    try {
      await api(`/api/memory/${encodeURIComponent(entry.id)}/retire`, { method: 'POST', body: {} });
      toast(t('Retired; history and sources are kept.', '已停用，历史记录与依据均保留。'), 'ok');
      onDone();
    } catch (error) { failed(error); }
    finally { setBusy(false); }
  };
  return html`<${Modal} title=${`${t('Retire entry', '停用条目')}: ${entry.title}`} onClose=${onClose}
    footer=${html`<button class="ghost" onClick=${onClose}>${t('Cancel', '取消')}</button><button class="primary" disabled=${busy} onClick=${retire}>${busy ? t('Retiring…', '处理中…') : t('Retire entry', '确认停用')}</button>`}>
    <p class="note">${t('Retiring removes this habit, practice, or impression from everyday use without deleting its history, sources, or sibling entries.', '停用会让该习惯、惯例或印象退出日常使用，但完整保留历史版本、原始依据及其他关联条目。')}</p>
    <div class="mem-prose-box"><${Markdown} text=${entry.content} /></div>
  <//>`;
}

export function ForgetMemoryModal({ entry, onClose, onDone }) {
  const plan = useAsync(() => api(`/api/memory/${encodeURIComponent(entry.id)}/forget`, { method: 'POST', body: {} }), [entry.id]);
  const [busy, setBusy] = useState(false);
  const forget = async () => {
    setBusy(true);
    try {
      const result = await api(`/api/memory/${encodeURIComponent(entry.id)}/forget`, { method: 'POST', body: { yes: true } });
      toast(t(`Forgot ${result.forgotten.length} records.`, `已删除 ${result.forgotten.length} 条记录。`), 'ok');
      onDone();
    } catch (error) { failed(error); }
    finally { setBusy(false); }
  };
  return html`<${Modal} title=${`${t('Forget memory', '遗忘记忆')}: ${entry.title}`} onClose=${onClose}
    footer=${html`<button class="ghost" onClick=${onClose}>${t('Cancel', '取消')}</button><button class="danger" disabled=${busy || !plan.data} onClick=${forget}>${busy ? t('Forgetting…', '删除中…') : t('Forget all affected', '确认全部删除')}</button>`}>
    ${!plan.data ? html`<${Loading} state=${plan} />` : html`
      <p class="note warn">${plan.data.message}</p>
      <p class="small">${t(`${plan.data.affectedIds.length} records (including dependent indexes/understandings) will be removed:`, `将级联删除以下 ${plan.data.affectedIds.length} 条记录（含依赖索引与理解）：`)}</p>
      <ul class="plain mono small forget-list">${plan.data.affectedIds.map(id => html`<li key=${id}>${id}</li>`)}</ul>`}
  <//>`;
}
