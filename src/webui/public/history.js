import { api, Badge, Card, DiffView, failed, html, Modal, t, time, toast, useAsync, useState } from './lib.js';

/** Versions kept for one of the operator's files, newest first, each comparable with the editor. */
export function History({ kind, current, onLoad, saved }) {
  const list = useAsync(() => api(`/api/history/${kind}`), [kind, saved]);
  const [open, setOpen] = useState(null);
  const view = async item => { try { setOpen({ ...item, text: (await api(`/api/history/${kind}/${item.id}`)).text }); } catch (error) { failed(error); } };
  return html`<${Card} title=${t('Version history', '历史版本')} actions=${html`<button class="ghost tiny" aria-label=${t('Refresh versions', '刷新历史版本')} onClick=${list.reload}>${t('Refresh', '刷新')}</button>`}>
    ${list.data?.length ? html`<ul class="versions">${list.data.map((item, index) => html`<li key=${item.id}><button class="link" onClick=${() => view(item)}>${time(item.at)}</button>${index === 0 ? html` <${Badge} kind="ok">${t('latest', '最新')}<//>` : null}<span class="muted small mono"> ${item.size} B</span></li>`)}</ul>`
      : html`<p class="muted small">${t('Each save keeps the version before and after it.', '每次保存都会保留修改前后的版本。')}</p>`}
    ${open ? html`<${Modal} wide title=${`${t('Version', '版本')} · ${time(open.at)}`} onClose=${() => setOpen(null)}
      footer=${html`<button class="ghost" onClick=${() => setOpen(null)}>${t('Close', '关闭')}</button><button class="primary" onClick=${() => { onLoad(open.text); setOpen(null); toast(t('Loaded into the editor; save to use it.', '已载入编辑器，保存后生效。')); }}>${t('Load into editor', '载入编辑器')}</button>`}>
      <p class="muted small">${t('Diff from this saved version to current editor draft:', '从该历史版本到当前编辑器草稿的差异：')}</p>
      <${DiffView} before=${open.text} after=${current} />
    <//>` : null}
  <//>`;
}
