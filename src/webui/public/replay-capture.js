import { api, Badge, failed, fullDate, html, Modal, t, toast, useState } from './lib.js';

const splitIds = text => text.split(/[\s,，\n]+/).map(item => item.trim()).filter(Boolean);

/** Quick modal to capture an event from Live Feed / People / Recent Events as a private ReplayCase draft. */
export function ReplayCaptureModal({ seed, onClose, onSaved }) {
  const defaultTriggers = Array.isArray(seed?.triggers) ? seed.triggers : seed?.id ? [seed.id] : [];
  const [id, setId] = useState(seed?.draftId ?? '');
  const [triggersText, setTriggersText] = useState(defaultTriggers.join('\n'));
  const [goldText, setGoldText] = useState((seed?.gold ?? []).join('\n'));
  const [query, setQuery] = useState(seed?.query ?? '');
  const [did, setDid] = useState(seed?.did ?? '');
  const [note, setNote] = useState(seed?.note ?? '');
  const [busy, setBusy] = useState(false);

  const save = async () => {
    const triggers = splitIds(triggersText);
    if (!triggers.length) { failed(new Error(t('At least one trigger event ID is required.', '至少需要一个触发事件 ID。'))); return; }
    setBusy(true);
    try {
      const payload = {
        ...(id.trim() ? { id: id.trim() } : {}),
        triggers,
        gold: splitIds(goldText),
        ...(query.trim() ? { query: query.trim() } : {}),
        ...(did.trim() ? { did: did.trim() } : {}),
        ...(note.trim() ? { note: note.trim() } : {}),
        ...(seed?.at ? { at: seed.at } : {}),
        ...(seed?.preview ? { preview: seed.preview } : {}),
      };
      const result = seed?.editing
        ? await api(`/api/replay-drafts/${encodeURIComponent(seed.draftId)}`, { method: 'PUT', body: payload })
        : await api('/api/replay-drafts', { method: 'POST', body: payload });
      toast(t(`Saved replay case "${result.draft.id}".`, `已保存回放用例「${result.draft.id}」。`), 'ok');
      onSaved?.(result.draft);
      onClose();
    } catch (error) { failed(error); }
    finally { setBusy(false); }
  };

  return html`<${Modal} wide title=${seed?.editing ? t(`Edit replay case · ${seed.draftId}`, `编辑回放用例 · ${seed.draftId}`) : t('Save as replay case', '存为回放用例')} onClose=${onClose}
    footer=${html`<button class="ghost" onClick=${onClose}>${t('Cancel', '取消')}</button><button class="primary" disabled=${busy} onClick=${save}>${busy ? t('Saving…', '保存中…') : t('Save to replay dataset', '保存到回放样本集')}</button>`}>
    ${seed?.preview ? html`<div class="note">
      <div class="row wrap between">
        <span>${seed.preview.sender ? html`<strong>${seed.preview.sender}</strong>` : null}${seed.preview.conversationName ? html` · ${seed.preview.conversationName}` : null}</span>
        ${seed.at ? html`<span class="muted small mono">${fullDate(seed.at)}</span>` : null}
      </div>
      ${seed.preview.text ? html`<div class="small pre" style="margin-top:6px">${seed.preview.text}</div>` : null}
    </div>` : null}
    <div class="fields" style="margin-top:0">
      <div class="field">
        <div class="field-label"><label>${t('Case ID', '用例 ID')}</label><${Badge}>${t('optional', '可选')}<//></div>
        <input class="mono" value=${id} disabled=${Boolean(seed?.editing)} placeholder=${t('Auto-generated if blank, e.g. tea-allergy-1', '留空自动生成，例如 tea-allergy-1')} onInput=${event => setId(event.currentTarget.value)} spellcheck="false" />
      </div>
      <div class="field">
        <div class="field-label"><label>${t('What she actually did (did)', '当时的实际表现（did）')}</label></div>
        <select value=${did} onChange=${event => setDid(event.currentTarget.value)}>
          <option value="">${t('— Unlabeled —', '— 暂不标注 —')}</option>
          <option value="used">${t('used — recalled and used properly', 'used — 成功想起并自然用上')}</option>
          <option value="missed">${t('missed — should have remembered but missed', 'missed — 应该想起但遗漏了')}</option>
          <option value="wrong">${t('wrong — recalled wrong or stale memory', 'wrong — 想起错误或过期记忆')}</option>
          <option value="restraint">${t('restraint — stayed quiet appropriately', 'restraint — 恰当保持沉默')}</option>
        </select>
      </div>
      <div class="field">
        <div class="field-label"><label>${t('Trigger event IDs (triggers)', '触发事件 ID（triggers）')}</label></div>
        <textarea class="mono" rows="3" value=${triggersText} placeholder="e:..." onInput=${event => setTriggersText(event.currentTarget.value)} spellcheck="false"></textarea>
        <div class="field-help">${t('One event ID per line (the events observed at that moment).', '每行一个事件 ID（该轮观察到的事件）。')}</div>
      </div>
      <div class="field">
        <div class="field-label"><label>${t('Expected memory IDs (gold)', '期望命中的记忆 ID（gold）')}</label></div>
        <textarea class="mono" rows="3" value=${goldText} placeholder="m:..." onInput=${event => setGoldText(event.currentTarget.value)} spellcheck="false"></textarea>
        <div class="field-help">${t('Memory IDs that should be in view then; leave empty if none held.', '当时应进入视野的记忆 ID；若当时尚无记录可留空。')}</div>
      </div>
      <div class="field wide">
        <div class="field-label"><label>${t('Deliberate search query (optional)', '主动检索词（可选）')}</label></div>
        <input value=${query} placeholder=${t('Defaults to the trigger event text during replay', '留空则回放时直接使用触发消息文本')} onInput=${event => setQuery(event.currentTarget.value)} />
      </div>
      <div class="field wide">
        <div class="field-label"><label>${t('Operator note', '标注说明')}</label></div>
        <textarea rows="2" value=${note} placeholder=${t('Why this moment matters for future recall regression checks…', '记录为什么这个瞬间值得放进私密回放评测集…')} onInput=${event => setNote(event.currentTarget.value)}></textarea>
      </div>
    </div>
  <//>`;
}
