import { api, Badge, Card, ContextNote, DiffView, failed, html, Loading, Modal, PageHeader, Tabs, t, time, toast, useAsync, useEffect, useMemo, useState } from '../lib.js';
import { Markdown } from '../markdown.js';
import { History } from '../history.js';
import { CorrectMemoryModal, ForgetMemoryModal, MemoryDetailModal, memoryKindLabel, memoryKindTone, RetireMemoryModal, scopeLabel } from '../memory-modals.js';
import { PromptWorkspace } from './prompt.js';
export { History };

function PersonaFile() {
  const file = useAsync(() => api('/api/persona'));
  const [text, setText] = useState(null);
  const [review, setReview] = useState(false);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState(null);
  if (!file.data) return html`<${Loading} state=${file} />`;
  const value = text ?? file.data.text;
  const dirty = text !== null && text !== file.data.text;
  const save = async () => {
    setBusy(true);
    try {
      const saved = await api('/api/persona', { method: 'PUT', body: { text: value, hash: file.data.hash } });
      setResult(saved); setReview(false); setText(null); await file.reload();
      toast(t('Persona saved. Restart the daemon to use it.', '人格已保存，重启常驻进程后生效。'), 'ok');
    } catch (error) { failed(error); } finally { setBusy(false); }
  };
  return html`<div class="editor-layout">
    <div class="stack">
      <${Card} class="editor-surface" title=${html`<span class="mono">${file.data.path}</span>`}
        actions=${dirty ? html`<${Badge} kind="warn">${t('Modified', '已修改')}<//>` : html`<${Badge} kind="ok">${t('Synced', '已同步')}<//>`}>
        <textarea class="editor" aria-label=${t('Core persona editor', '核心人格编辑器')} spellcheck="false" value=${value} onInput=${event => setText(event.currentTarget.value)}></textarea>
        <div class="editor-status"><span>Markdown · UTF-8</span><span class="mono">${t(`${[...value].length} characters`, `${[...value].length} 字`)}</span></div>
        <div class="editor-actions"><span class="muted small spacer">${dirty ? t('Unsaved changes', '有未保存的修改') : t('No unsaved changes', '没有未保存的修改')}</span>
          <button class="ghost" disabled=${!dirty} onClick=${() => setText(null)}>${t('Discard', '放弃')}</button>
          <button class="primary" disabled=${!dirty || !value.trim()} onClick=${() => setReview(true)}>${t('Review and save…', '检查并保存…')}</button>
        </div>
      <//>
      ${result ? html`<${ContextNote} context=${result.context} />` : null}
    </div>
    <aside class="stack">
      <${Card} title=${t('Core persona boundary', '核心人格边界')}>
        <p class="muted small">${t('You set her identity, background, and core values. Habits, practices, and impressions develop autonomously through experience without overriding this file (ADR-0003, ADR-0012).', '她的身份、背景和核心价值观由运营者设定。她从经历中自主形成习惯、惯例和印象，不会覆盖此文件（ADR-0003 / ADR-0012）。')}</p>
        <h3>${t('After saving', '修改如何生效')}</h3>
        <p class="muted small">${t('Restart to apply. The working context starts afresh; memories, development, and continuing state are kept.', '重启后生效，工作上下文会重新开始；记忆、发展和持续状态均完整保留。')}</p>
      <//>
      <${History} kind="persona" current=${value} onLoad=${setText} saved=${file.data.hash} />
    </aside>
    ${review ? html`<${Modal} wide title=${t('Save core persona', '保存核心人格')} onClose=${() => setReview(false)}
      footer=${html`<button class="ghost" onClick=${() => setReview(false)}>${t('Cancel', '取消')}</button><button class="primary" disabled=${busy} onClick=${save}>${t('Save', '保存')}</button>`}>
      <p class="note warn">${t('The next start begins a fresh working context. Memories, development, and continuing state are kept.', '下次启动时工作上下文会重新开始。记忆、发展和持续状态都保留。')}</p>
      <${DiffView} before=${file.data.text} after=${value} />
    <//>` : null}
  </div>`;
}

function Folded({ text }) {
  const [open, setOpen] = useState(false);
  const long = text.length > 600 || text.split('\n').length > 12;
  return html`<${Markdown} text=${text} class=${long && !open ? 'folded' : ''} />${long ? html`<button class="link small" aria-expanded=${open} onClick=${() => setOpen(!open)}>${open ? t('Fold', '收起') : t(`Show all ${[...text].length} characters`, `展开全部 ${[...text].length} 字`)}</button>` : null}`;
}

function Development() {
  const list = useAsync(() => api('/api/development'));
  const [kind, setKind] = useState('');
  const [query, setQuery] = useState('');
  const [inspectId, setInspectId] = useState(null);
  const [dialog, setDialog] = useState(null);
  const entries = list.data ?? [];
  const shown = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return entries.filter(entry => (!kind || entry.kind === kind) && (!needle || `${entry.title}\n${entry.content}\n${entry.scope}\n${entry.scopeName ?? ''}`.toLowerCase().includes(needle)));
  }, [entries, kind, query]);
  if (!list.data) return html`<${Loading} state=${list} />`;
  const close = () => setDialog(null);
  const done = () => { setDialog(null); list.reload(); };
  return html`<div class="stack">
    <div class="note row between wrap">
      <span>${t('Active habits, practices, and impressions formed through experience. For Diary Timeline, People Profiles, and Historical versions, open Memories & People.', '她从经历中自主形成的当前习惯、惯例与印象。如需查看日记时间轴、人物图鉴或历史版本，可前往「记忆与人物」。')}</span>
      <a class="button ghost tiny" href="#/memories/people">${t('Open People & Memories ↗', '打开记忆与人物 ↗')}</a>
    </div>
    <div class="row wrap filters">
      <${Tabs} value=${kind} onChange=${setKind} tabs=${[['', t('All', '全部'), entries.length], ...['habit', 'practice', 'impression'].map(item => [item, memoryKindLabel(item), entries.filter(entry => entry.kind === item).length])]} />
      <input type="search" placeholder=${t('Search', '搜索')} value=${query} onInput=${event => setQuery(event.currentTarget.value)} />
      <button class="ghost" onClick=${list.reload}>${t('Refresh', '刷新')}</button>
    </div>
    ${shown.length ? html`<div class="dev-list">${shown.map(entry => html`<article class="dev" key=${entry.id}>
      <header><${Badge} kind=${memoryKindTone(entry.kind)}>${memoryKindLabel(entry.kind)}<//> <strong>${entry.title}</strong> <span class="scope-tag">${scopeLabel(entry)}</span></header>
      <${Folded} text=${entry.content} />
      <footer class="row wrap"><span class="muted small mono">${time(entry.createdAt)} · ${t('imp', '重要度')} ${entry.importance} · ${t(`${entry.sources.length} sources`, `${entry.sources.length} 条依据`)}</span>
        <span class="spacer"></span>
        <button class="ghost tiny" onClick=${() => setInspectId(entry.id)}>${t('Provenance', '溯源')}</button>
        <button class="ghost tiny" onClick=${() => setDialog({ type: 'correct', entry })}>${t('Correct', '修正')}</button>
        <button class="ghost tiny" onClick=${() => setDialog({ type: 'retire', entry })}>${t('Retire', '停用')}</button>
        <button class="ghost tiny danger" onClick=${() => setDialog({ type: 'forget', entry })}>${t('Forget', '删除')}</button></footer>
    </article>`)}</div>` : html`<${Card}><p class="muted small" style="margin:0">${t('Nothing matches this filter.', '当前筛选下没有内容。')}</p><//>`}
    ${inspectId ? html`<${MemoryDetailModal} id=${inspectId} onClose=${() => setInspectId(null)} onSelectMemory=${setInspectId} onAction=${(type, entry) => { setInspectId(null); setDialog({ type, entry }); }} />` : null}
    ${dialog?.type === 'correct' ? html`<${CorrectMemoryModal} entry=${dialog.entry} onClose=${close} onDone=${done} />` : null}
    ${dialog?.type === 'retire' ? html`<${RetireMemoryModal} entry=${dialog.entry} onClose=${close} onDone=${done} />` : null}
    ${dialog?.type === 'forget' ? html`<${ForgetMemoryModal} entry=${dialog.entry} onClose=${close} onDone=${done} />` : null}
  </div>`;
}

export function PersonaPage({ subtab }) {
  const [tab, setTab] = useState(subtab || 'file');
  useEffect(() => { if (subtab && ['file', 'prompt', 'development'].includes(subtab)) setTab(subtab); }, [subtab]);
  return html`
    <${PageHeader} title=${t('Persona & prompt', '人格与提示词')} eyebrow="IDENTITY & CRAFT"
      description=${t('Shape her core persona, inspect or override the system prompt template, and review self-developed habits.', '编排她的核心人格、编辑或预览系统提示词模板，并审视她的自主成长。')} />
    <${Tabs} value=${tab} onChange=${setTab} tabs=${[
      ['file', t('Core persona', '核心人格')],
      ['prompt', t('System prompt', '系统提示词')],
      ['development', t('Self-development', '自主成长')],
    ]} />
    <div hidden=${tab !== 'file'}><${PersonaFile} /></div>
    <div hidden=${tab !== 'prompt'}><${PromptWorkspace} /></div>
    <div hidden=${tab !== 'development'}><${Development} /></div>`;
}
