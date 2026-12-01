import {
  ago, api, Badge, Card, editorialDate, EmptyState, failed, fullDate, html, Loading, number, PageHeader, StatTile, Tabs, t, time, toast, useAsync, useEffect, useMemo, useState,
} from '../lib.js';
import { Icon } from '../icons.js';
import { Markdown } from '../markdown.js';
import {
  CorrectMemoryModal, ForgetMemoryModal, MemoryDetailModal, memoryKindLabel, memoryKindTone, RetireMemoryModal, scopeLabel,
} from '../memory-modals.js';
import { ReplayCaptureModal } from '../replay-capture.js';

const ALL_KINDS = ['experience', 'note', 'understanding', 'fiction', 'habit', 'practice', 'impression'];

function FoldedMarkdown({ text, limit = 560 }) {
  const [open, setOpen] = useState(false);
  const long = (text?.length ?? 0) > limit || (text?.split('\n').length ?? 0) > 10;
  return html`
    <${Markdown} text=${text ?? ''} class=${long && !open ? 'folded' : ''} />
    ${long ? html`<button class="link small" aria-expanded=${open} onClick=${() => setOpen(!open)}>${open ? t('Collapse', '收起') : t(`Read all ${[...text].length} chars`, `展开全部 ${[...text].length} 字`)}</button>` : null}
  `;
}

function DiaryTimeline({ onInspect, onAction, version }) {
  const [query, setQuery] = useState('');
  const [search, setSearch] = useState('');
  const [includeFiction, setIncludeFiction] = useState(true);
  const [includeHistorical, setIncludeHistorical] = useState(false);
  const [offset, setOffset] = useState(0);

  const state = useAsync(() => {
    const params = new URLSearchParams({
      limit: '25',
      offset: String(offset),
      includeFiction: String(includeFiction),
      includeHistorical: String(includeHistorical),
    });
    if (search.trim()) params.set('query', search.trim());
    return api(`/api/diary?${params}`);
  }, [search, includeFiction, includeHistorical, offset, version]);

  const submit = event => { event.preventDefault(); setOffset(0); setSearch(query); };
  const data = state.data;
  const grouped = useMemo(() => {
    const map = new Map();
    for (const item of data?.items ?? []) {
      const list = map.get(item.day) ?? [];
      list.push(item);
      map.set(item.day, list);
    }
    return [...map.entries()];
  }, [data]);

  return html`<div class="stack">
    ${data?.stats ? html`<div class="stats compact-stats">
      <${StatTile} label=${t('Diary entries', '日记篇数')} value=${number(data.stats.active)} sub=${data.stats.historical ? t(`${data.stats.historical} earlier revisions`, `另有 ${data.stats.historical} 条历史修订`) : t('Active journal notes', '当前生效的日记随笔')} />
      <${StatTile} label=${t('Fictional notes', '虚构日常随笔')} value=${number(data.stats.fictional)} sub=${t('Marked as fictional daily life', '标记为虚构日常')} />
      <${StatTile} label=${t('Latest entry', '最近一篇')} value=${data.stats.latestAt ? time(data.stats.latestAt, false) : '—'} sub=${data.stats.latestAt ? ago(data.stats.latestAt) : t('No entries yet', '尚无记录')} />
      <${StatTile} label=${t('Earliest entry', '最早一篇')} value=${data.stats.earliestAt ? time(data.stats.earliestAt, false) : '—'} sub=${data.stats.earliestAt ? fullDate(data.stats.earliestAt).slice(0, 10) : '—'} />
    </div>` : null}

    <form class="filter-bar card" onSubmit=${submit}>
      <div class="row wrap">
        <div class="search-field">
          <${Icon} name="search" />
          <input type="search" value=${query} placeholder=${t('Search diary titles and prose…', '搜索日记标题或正文…')} onInput=${event => setQuery(event.currentTarget.value)} />
        </div>
        <label class="check small"><input type="checkbox" checked=${includeFiction} onChange=${event => { setOffset(0); setIncludeFiction(event.currentTarget.checked); }} />${t('Include fictional', '含虚构日常')}</label>
        <label class="check small"><input type="checkbox" checked=${includeHistorical} onChange=${event => { setOffset(0); setIncludeHistorical(event.currentTarget.checked); }} />${t('Include historical', '含历史版本')}</label>
        <button type="submit">${t('Search', '搜索')}</button>
        <button type="button" class="ghost" disabled=${state.loading} onClick=${state.reload}>${t('Refresh', '刷新')}</button>
      </div>
    </form>

    ${!data ? html`<${Loading} state=${state} />` : !data.items.length ? html`
      <${Card}>
        <${EmptyState} icon=${html`<${Icon} name="diary" />`}
          title=${search ? t('No matching diary entries', '没有找到匹配的日记') : t('Her journal is quiet so far', '她的日记本暂时还是空白')}
          description=${search ? t('Try another keyword or include historical revisions.', '换个关键词，或勾选包含历史版本。') : t('Long-form reflections and notes Qiuyue writes for herself will gather here chronologically.', '秋月写下的长篇日记与随笔，会按时间顺序收纳在这里。')} />
      <//>` : html`
      <div class="diary-timeline">
        ${grouped.map(([day, entries]) => html`
          <section key=${day} class="diary-day-group">
            <div class="diary-day-rail">
              <span class="diary-day-dot" aria-hidden="true"></span>
              <time class="diary-day-heading">${editorialDate(entries[0].createdAt)}</time>
              <span class="diary-day-code mono muted">${day}</span>
            </div>
            <div class="diary-day-entries">
              ${entries.map(entry => html`
                <article key=${entry.id} class=${`diary-card card ${entry.active ? '' : 'is-historical'}`}>
                  <header class="diary-card-head">
                    <div class="row wrap">
                      <h3>${entry.title || t('Untitled note', '未命名随笔')}</h3>
                      ${entry.fictional ? html`<${Badge} kind="warn">${t('Fictional', '虚构')}<//>` : null}
                      ${!entry.active ? html`<${Badge} kind="warn">${t('Historical', '历史版本')}<//>` : null}
                    </div>
                    <div class="row wrap muted small mono">
                      <span>${time(entry.createdAt, false)}</span>
                      <span>·</span>
                      <span>${t('imp', '重要度')} ${entry.importance}</span>
                    </div>
                  </header>
                  <div class="diary-prose"><${FoldedMarkdown} text=${entry.content} limit=${900} /></div>
                  ${entry.sourcePreviews?.length ? html`
                    <div class="diary-sources">
                      <span class="muted small">${t('Grounded in:', '关联依据：')}</span>
                      ${entry.sourcePreviews.map(src => html`<span key=${src.id} class="source-pill" title=${src.text}>
                        ${src.actorName ? `${src.actorName}: ` : ''}${src.text ? src.text.slice(0, 48) + (src.text.length > 48 ? '…' : '') : src.id}
                      </span>`)}
                    </div>` : null}
                  <footer class="diary-card-foot row wrap">
                    <span class="muted small mono">${entry.id.slice(0, 14)} · ${t(`${entry.sourceCount} sources`, `${entry.sourceCount} 条依据`)} · ${t(`recalled ${entry.recalled.spontaneous + entry.recalled.deliberate}×`, `回忆 ${entry.recalled.spontaneous + entry.recalled.deliberate} 次`)}</span>
                    <span class="spacer"></span>
                    <button class="ghost tiny" onClick=${() => onInspect(entry.id)}>${t('Provenance', '溯源详情')}</button>
                    ${entry.active ? html`<button class="ghost tiny" onClick=${() => onAction('correct', entry)}>${t('Correct', '修正')}</button>` : null}
                    <button class="ghost tiny danger" onClick=${() => onAction('forget', entry)}>${t('Forget', '删除')}</button>
                  </footer>
                </article>`)}
            </div>
          </section>`)}
      </div>
      ${data.total > 25 ? html`<div class="row between pagination-bar">
        <button class="ghost" disabled=${offset === 0 || state.loading} onClick=${() => setOffset(v => Math.max(0, v - 25))}>${t('Newer entries', '较新日记')}</button>
        <span class="muted small">${offset + 1}–${Math.min(offset + data.items.length, data.total)} / ${data.total}</span>
        <button class="ghost" disabled=${data.nextOffset === null || state.loading} onClick=${() => setOffset(data.nextOffset)}>${t('Older entries', '较早日记')}</button>
      </div>` : null}
    `}
  </div>`;
}

function PeopleDirectory({ onInspect, onAction, onCaptureReplay, onChanged, daemonRunning, version }) {
  const [query, setQuery] = useState('');
  const [selectedRef, setSelectedRef] = useState(null);
  const [linkTarget, setLinkTarget] = useState('');
  const [linkBusy, setLinkBusy] = useState(false);
  const directory = useAsync(() => api(`/api/people${query.trim() ? `?query=${encodeURIComponent(query.trim())}` : ''}`), [query, version]);
  const people = directory.data?.people ?? [];

  useEffect(() => {
    if (!people.length) { setSelectedRef(null); return; }
    if (!selectedRef || !people.some(p => p.personRef === selectedRef)) {
      setSelectedRef(people[0].personRef);
    }
  }, [people, selectedRef]);

  const detail = useAsync(
    () => selectedRef ? api(`/api/people/${encodeURIComponent(selectedRef)}`) : Promise.resolve(null),
    [selectedRef, version],
  );
  const profile = detail.data;

  const linkPerson = async event => {
    event.preventDefault();
    if (!selectedRef || !linkTarget.trim()) return;
    setLinkBusy(true);
    try {
      await api('/api/people/link', { method: 'POST', body: { refA: selectedRef, refB: linkTarget.trim() } });
      setLinkTarget('');
      toast(t('Linked cross-platform identities.', '已关联跨平台人物身份。'), 'ok');
      onChanged?.();
    } catch (error) { failed(error); }
    finally { setLinkBusy(false); }
  };

  const unlinkPerson = async peerRef => {
    if (!selectedRef) return;
    if (!confirm(t(`Unlink ${selectedRef} and ${peerRef}?`, `解除 ${selectedRef} 与 ${peerRef} 的身份关联？`))) return;
    setLinkBusy(true);
    try {
      await api('/api/people/unlink', { method: 'POST', body: { refA: selectedRef, refB: peerRef } });
      toast(t('Identity link removed.', '已解除身份关联。'), 'ok');
      onChanged?.();
    } catch (error) { failed(error); }
    finally { setLinkBusy(false); }
  };

  return html`<div class="people-split">
    <aside class="people-list-panel card">
      <div class="people-list-head">
        <div class="search-field">
          <${Icon} name="search" />
          <input type="search" value=${query} placeholder=${t('Filter people or impressions…', '搜索人物昵称、ID 或印象…')} onInput=${event => setQuery(event.currentTarget.value)} />
        </div>
        <div class="row between muted small" style="margin-top:8px">
          <span>${t(`${people.length} people`, `${people.length} 位人物`)}</span>
          <button class="ghost tiny" onClick=${directory.reload}>${t('Refresh', '刷新')}</button>
        </div>
      </div>

      ${!directory.data ? html`<${Loading} state=${directory} />` : !people.length ? html`
        <${EmptyState} compact icon=${html`<${Icon} name="people" />`}
          title=${t('No people found', '没有找到人物')}
          description=${t('Impressions and social interactions from chats appear here automatically.', '聊天互动与她对大家的印象会自动汇总到这里。')} />` : html`
        <div class="people-items" role="listbox" aria-label=${t('People directory', '人物列表')}>
          ${people.map(person => {
            const capRatio = person.scopeCharsLimit ? Math.min(1, person.scopeCharsUsed / person.scopeCharsLimit) : 0;
            const active = person.personRef === selectedRef;
            return html`<button key=${person.personRef} type="button" role="option" aria-selected=${active}
              class=${`person-row ${active ? 'active' : ''}`} onClick=${() => setSelectedRef(person.personRef)}>
              <span class="person-avatar" aria-hidden="true">${[...person.name][0] ?? '?'}</span>
              <span class="person-row-main">
                <span class="row between">
                  <strong class="person-name">${person.name}</strong>
                  <span class="muted small mono">${person.lastInteractionAt ? time(person.lastInteractionAt, false) : '—'}</span>
                </span>
                <span class="person-row-sub muted small">
                  ${person.impressionCount ? t(`${person.impressionCount} impressions`, `${person.impressionCount} 条印象`) : t('No impressions yet', '尚无印象')}
                  ${person.foldedCount ? html` · <span class="warn-text">${t(`${person.foldedCount} folded`, `${person.foldedCount} 折叠`)}</span>` : null}
                  ${person.linkedCount ? html` · <span>${t(`${person.linkedCount} linked`, `${person.linkedCount} 跨平台关联`)}</span>` : null}
                  ${person.interactionCount ? ` · ${t(`${person.interactionCount} msgs`, `${person.interactionCount} 条互动`)}` : ''}
                </span>
                ${person.scopeCharsUsed > 0 ? html`<span class="mini-bar"><span class=${capRatio >= 0.9 ? 'bad' : capRatio >= 0.75 ? 'warn' : ''} style=${`width:${Math.round(capRatio * 100)}%`}></span></span>` : null}
              </span>
            </button>`;
          })}
        </div>`}
    </aside>

    <section class="people-detail-panel stack">
      ${!selectedRef ? html`<${Card}><${EmptyState} icon=${html`<${Icon} name="people" />`} title=${t('Select a person', '选择一位人物')} description=${t('Inspect impressions, folded index titles, related experiences, and recent conversations.', '查看秋月对 TA 的印象、折叠索引、相关经历与近期互动。')} /><//>`
        : !profile ? html`<${Loading} state=${detail} />` : html`
        <${Card} class="person-hero-card">
          <div class="person-hero">
            <div class="person-avatar lg" aria-hidden="true">${[...profile.name][0] ?? '?'}</div>
            <div class="person-hero-copy">
              <div class="row wrap">
                <h2>${profile.name}</h2>
                <${Badge} kind="info">${profile.platform}<//>
                <code class="mono small muted">${profile.personRef}</code>
              </div>
              <div class="person-hero-stats row wrap muted small">
                <span>${t(`${profile.impressions.length} active impressions`, `${profile.impressions.length} 条当前印象`)}</span>
                <span>·</span>
                <span>${t(`${profile.impressionIndex.length} folded in index`, `${profile.impressionIndex.length} 条折叠于索引`)}</span>
                <span>·</span>
                <span>${t(`${profile.relatedMemories.length} related memories`, `${profile.relatedMemories.length} 条关联记忆`)}</span>
                <span>·</span>
                <span>${t(`${profile.interactions.total} interactions`, `${profile.interactions.total} 次互动`)}${profile.interactions.lastAt ? ` (${ago(profile.interactions.lastAt)})` : ''}</span>
              </div>
            </div>
          </div>
          <div class="person-budgets">
            <div>
              <div class="row between small">
                <span class="muted">${t('In-view budget (personChars)', '单轮上下文完整展示预算（personChars）')}</span>
                <span class="mono">${profile.personCharsUsed} / ${profile.personCharsLimit}</span>
              </div>
              <div class="meter"><span style=${`width:${Math.min(100, Math.round((profile.personCharsUsed / (profile.personCharsLimit || 1)) * 100))}%`}></span></div>
            </div>
            <div>
              <div class="row between small">
                <span class="muted">${t('Scope capacity (scopeChars)', '人物范围总容量（scopeChars）')}</span>
                <span class="mono">${profile.scopeCharsUsed} / ${profile.scopeCharsLimit}</span>
              </div>
              <div class="meter"><span class=${profile.scopeCharsUsed / (profile.scopeCharsLimit || 1) >= 0.9 ? 'bad' : profile.scopeCharsUsed / (profile.scopeCharsLimit || 1) >= 0.75 ? 'warn' : ''} style=${`width:${Math.min(100, Math.round((profile.scopeCharsUsed / (profile.scopeCharsLimit || 1)) * 100))}%`}></span></div>
            </div>
          </div>
        <//>

        <${Card} title=${t('Cross-platform identity links', '跨平台身份关联')}
          subtitle=${t('Verified accounts belonging to the same person share impressions across platforms (ADR-0001, ADR-0003).', '已确认属于同一人的跨平台账号会在思考时共享印象与记忆（ADR-0001 / ADR-0003）。')}>
          ${profile.linkedAccounts?.length ? html`<div class="compact-list" style="margin-bottom:12px">
            ${profile.linkedAccounts.map(peer => html`<div key=${peer.personRef} class="compact-list-item row between wrap">
              <span class="row wrap">
                <${Badge} kind="info">${peer.platform}<//>
                <button type="button" class="link" onClick=${() => setSelectedRef(peer.personRef)}><strong>${peer.name}</strong></button>
                <code class="mono small muted">${peer.personRef}</code>
                ${!peer.direct ? html`<${Badge}>${t('transitive', '传递关联')}<//>` : null}
              </span>
              ${peer.direct ? html`<button type="button" class="ghost tiny danger" disabled=${!daemonRunning || linkBusy} onClick=${() => unlinkPerson(peer.personRef)}>${t('Unlink', '解除关联')}</button>` : null}
            </div>`)}
          </div>` : html`<p class="muted small" style="margin-bottom:12px">${t('No linked accounts on other platforms yet.', '暂未关联其他平台的账号。')}</p>`}
          <form class="row wrap" onSubmit=${linkPerson}>
            <input class="mono" style="flex:1;min-width:220px" list="people-link-candidates" value=${linkTarget}
              disabled=${!daemonRunning || linkBusy}
              placeholder=${daemonRunning ? t('Link canonical ref, e.g. telegram:user:12345', '输入规范人物标识，例如 telegram:user:12345') : t('Start the daemon to manage identity links', '请先启动常驻进程以管理身份关联')}
              onInput=${event => setLinkTarget(event.currentTarget.value)} spellcheck="false" />
            <datalist id="people-link-candidates">
              ${people.filter(p => p.personRef !== selectedRef && !(profile.linkedAccounts ?? []).some(a => a.personRef === p.personRef)).map(p => html`<option key=${p.personRef} value=${p.personRef}>${p.name}</option>`)}
            </datalist>
            <button type="submit" disabled=${!daemonRunning || linkBusy || !linkTarget.trim()}>${linkBusy ? t('Working…', '处理中…') : t('Link account', '关联账号')}</button>
          </form>
        <//>

        <${Card} title=${t('Active impressions', '当前印象')} subtitle=${t('Supplied directly in thoughts up to personChars; lower-priority items fold into impressionIndex.', '按重要度优先完整带入思考（受 personChars 约束）；其余条目折叠进印象索引按需查阅。')}>
          ${profile.impressions.filter(i => i.inView).length ? html`<div class="mem-card-list">
            ${profile.impressions.filter(i => i.inView).map(entry => html`
              <article key=${entry.id} class="mem-row">
                <div class="row wrap between">
                  <div class="row wrap">
                    <${Badge} kind="ok">${t('In view', '直接可见')}<//>
                    <strong>${entry.title}</strong>
                  </div>
                  <span class="muted small mono">${t('imp', '重要度')} ${entry.importance} · ${[...entry.content].length} ${t('chars', '字')} · ${time(entry.createdAt, false)}</span>
                </div>
                <${FoldedMarkdown} text=${entry.content} limit=${360} />
                <div class="row wrap mem-row-foot">
                  <span class="muted small mono">${entry.sourceCount} ${t('sources', '条依据')}</span>
                  <span class="spacer"></span>
                  <button class="ghost tiny" onClick=${() => onInspect(entry.id)}>${t('Provenance', '溯源')}</button>
                  <button class="ghost tiny" onClick=${() => onAction('correct', entry)}>${t('Correct', '修正')}</button>
                  <button class="ghost tiny" onClick=${() => onAction('retire', entry)}>${t('Retire', '停用')}</button>
                  <button class="ghost tiny danger" onClick=${() => onAction('forget', entry)}>${t('Forget', '删除')}</button>
                </div>
              </article>`)}
          </div>` : html`<p class="muted small">${t('No active impressions recorded for this person yet.', '还没有关于这位朋友的当前印象。')}</p>`}

          ${profile.impressionIndex.length ? html`
            <div class="folded-index-box">
              <div class="row between wrap" style="margin-bottom:10px">
                <h3 style="margin:0">${t('Folded impression index (impressionIndex)', '折叠印象索引（impressionIndex）')}</h3>
                <${Badge}>${profile.impressionIndex.length} ${t('titles one recall away', '条按需展开')}<//>
              </div>
              <div class="folded-index-list">
                ${profile.impressions.filter(i => !i.inView).map(entry => html`
                  <div key=${entry.id} class="folded-index-item">
                    <div class="row wrap between">
                      <button class="link" onClick=${() => onInspect(entry.id)}>${entry.title}</button>
                      <span class="row wrap">
                        <span class="muted small mono">${t('imp', '重要度')} ${entry.importance} · ${[...entry.content].length} ${t('chars', '字')}</span>
                        <button class="ghost tiny" onClick=${() => onAction('correct', entry)}>${t('Correct', '修正')}</button>
                        <button class="ghost tiny" onClick=${() => onAction('retire', entry)}>${t('Retire', '停用')}</button>
                      </span>
                    </div>
                  </div>`)}
              </div>
            </div>` : null}
        <//>

        <div class="grid2">
          <${Card} title=${t('Related memories', '关联记忆与经历')} subtitle=${t('Experiences, notes, and understandings referencing this person.', '主题中提及此人的经历、随笔与理解。')}>
            ${profile.relatedMemories.length ? html`<div class="compact-list">
              ${profile.relatedMemories.map(mem => html`
                <div key=${mem.id} class="compact-list-item">
                  <div class="row wrap between">
                    <span class="row wrap">
                      <${Badge} kind=${memoryKindTone(mem.kind)}>${memoryKindLabel(mem.kind)}<//>
                      ${!mem.active ? html`<${Badge} kind="warn">${t('Historical', '历史')}<//>` : null}
                      <button class="link" onClick=${() => onInspect(mem.id)}>${mem.title}</button>
                    </span>
                    <span class="muted small mono">${time(mem.createdAt, false)}</span>
                  </div>
                  <p class="small muted clamp" style="margin:6px 0 0">${mem.content}</p>
                </div>`)}
            </div>` : html`<p class="muted small">${t('No related experiences or notes yet.', '还没有关联的经历或随笔。')}</p>`}
          <//>

          <${Card} title=${t('Recent activity', '近期互动')} subtitle=${t('Conversations and recent messages observed from this person.', '参与过的会话与最近观察到的消息。')}>
            ${profile.interactions.conversations.length ? html`<div class="chips" style="margin:0 0 14px">
              ${profile.interactions.conversations.map(conv => html`<span key=${conv.ref} class="chip small">${conv.name} <strong>${conv.count}</strong></span>`)}
            </div>` : null}
            ${profile.interactions.recentEvents.length ? html`<div class="compact-list">
              ${profile.interactions.recentEvents.map(ev => html`
                <div key=${ev.id} class="compact-list-item">
                  <div class="row wrap between">
                    <span class="muted small">${ev.conversationName ?? ev.conversation ?? ev.kind} · <span class="mono">${time(ev.at, false)}</span></span>
                    <button class="ghost tiny" onClick=${() => onCaptureReplay({
                      id: ev.id, triggers: [ev.id], at: ev.at, query: ev.text.slice(0, 140),
                      preview: { sender: profile.name, conversation: ev.conversation, conversationName: ev.conversationName, text: ev.text, eventKind: ev.kind },
                    })}>${t('+ Replay case', '+ 存为回放')}</button>
                  </div>
                  <p class="small pre clamp" style="margin:5px 0 0">${ev.text}</p>
                </div>`)}
            </div>` : html`<p class="muted small">${t('No recent chat events stored.', '数据库内没有近期互动事件。')}</p>`}
          <//>
        </div>

        ${profile.historicalImpressions.length ? html`<${Card} title=${t(`Historical / retired impressions (${profile.historicalImpressions.length})`, `历史或已停用印象（${profile.historicalImpressions.length}）`)}>
          <div class="compact-list">
            ${profile.historicalImpressions.map(mem => html`
              <div key=${mem.id} class="compact-list-item">
                <div class="row wrap between">
                  <button class="link" onClick=${() => onInspect(mem.id)}>${mem.title}</button>
                  <span class="muted small mono">${fullDate(mem.createdAt)}</span>
                </div>
                <p class="small muted clamp" style="margin:4px 0 0">${mem.content}</p>
              </div>`)}
          </div>
        <//>` : null}
      `}
    </section>
  </div>`;
}

function AllMemoriesExplorer({ onInspect, onAction, version }) {
  const [queryInput, setQueryInput] = useState('');
  const [query, setQuery] = useState('');
  const [kind, setKind] = useState('');
  const [active, setActive] = useState('active');
  const [fictional, setFictional] = useState('all');
  const [scope, setScope] = useState('');
  const [offset, setOffset] = useState(0);

  const state = useAsync(() => {
    const params = new URLSearchParams({ limit: '30', offset: String(offset), active, fictional });
    if (kind) params.set('kind', kind);
    if (scope) params.set('scope', scope);
    if (query.trim()) params.set('query', query.trim());
    return api(`/api/memories?${params}`);
  }, [query, kind, active, fictional, scope, offset, version]);

  const data = state.data;
  const submit = event => { event.preventDefault(); setOffset(0); setQuery(queryInput); };

  return html`<div class="stack">
    <form class="filter-bar card stack-sm" onSubmit=${submit}>
      <div class="row wrap">
        <div class="search-field">
          <${Icon} name="search" />
          <input type="search" value=${queryInput} placeholder=${t('Search ID, title, prose, person, or scope…', '搜索 ID、标题、正文、人物或范围…')} onInput=${event => setQueryInput(event.currentTarget.value)} />
        </div>
        <div class="segmented" role="group" aria-label=${t('Lifecycle', '状态筛选')}>
          ${[['active', t('Active', '生效中')], ['inactive', t('Historical', '历史')], ['all', t('All', '全部')]].map(([id, label]) => html`
            <button type="button" class=${active === id ? 'active' : ''} onClick=${() => { setOffset(0); setActive(id); }}>${label}</button>`)}
        </div>
        <select aria-label=${t('Scope filter', '范围筛选')} value=${scope} onChange=${event => { setOffset(0); setScope(event.currentTarget.value); }}>
          <option value="">${t('All scopes', '全部范围')}</option>
          <option value="__unscoped__">${t('Unscoped (experiences/notes)', '无范围限定（经历/随笔等）')}</option>
          ${(data?.scopes ?? []).map(item => html`<option key=${item.scope} value=${item.scope}>${item.scopeName ? `${item.scopeName} (${item.count})` : `${item.scope} (${item.count})`}</option>`)}
        </select>
        <select aria-label=${t('Reality filter', '虚构筛选')} value=${fictional} onChange=${event => { setOffset(0); setFictional(event.currentTarget.value); }}>
          <option value="all">${t('Actual & fiction', '全部（实际+虚构）')}</option>
          <option value="real">${t('Actual only', '仅实际经历')}</option>
          <option value="fiction">${t('Fictional only', '仅虚构日常')}</option>
        </select>
        <button type="submit">${t('Search', '搜索')}</button>
        <button type="button" class="ghost" disabled=${state.loading} onClick=${state.reload}>${t('Refresh', '刷新')}</button>
      </div>
      <div class="kind-pills">
        <button type="button" class=${`kind-pill ${kind === '' ? 'active' : ''}`} onClick=${() => { setOffset(0); setKind(''); }}>
          ${t('All kinds', '全部类型')} <span>${Object.values(data?.countsByKind ?? {}).reduce((a, b) => a + b, 0)}</span>
        </button>
        ${ALL_KINDS.map(item => html`
          <button key=${item} type="button" class=${`kind-pill ${kind === item ? 'active' : ''}`} onClick=${() => { setOffset(0); setKind(item); }}>
            ${memoryKindLabel(item)} <span>${data?.countsByKind?.[item] ?? 0}</span>
          </button>`)}
      </div>
    </form>

    ${!data ? html`<${Loading} state=${state} />` : html`
      <div class="row between wrap muted small">
        <span>${t(`Showing ${data.items.length} of ${data.total} matching memories`, `当前展示 ${data.items.length} / 共匹配 ${data.total} 条记忆`)}</span>
        <span>${t(`Database holds ${data.activeTotal} active · ${data.historicalTotal} historical`, `库中共 ${data.activeTotal} 条生效 · ${data.historicalTotal} 条历史`)}</span>
      </div>

      ${!data.items.length ? html`<${Card}>
        <${EmptyState} icon=${html`<${Icon} name="memories" />`}
          title=${t('No memories match these filters', '没有符合条件的记忆')}
          description=${t('Adjust the kind, scope, or search term to widen the view.', '尝试切换类型、范围或清空搜索关键词。')} />
      <//>` : html`<div class="mem-explorer-list">
        ${data.items.map(entry => html`
          <article key=${entry.id} class=${`card mem-card ${entry.active ? '' : 'is-historical'}`}>
            <header class="row wrap between">
              <div class="row wrap">
                <${Badge} kind=${memoryKindTone(entry.kind)}>${memoryKindLabel(entry.kind)}<//>
                ${!entry.active ? html`<${Badge} kind="warn">${t('Historical', '历史')}<//>` : null}
                ${entry.fictional ? html`<${Badge} kind="warn">${t('Fictional', '虚构')}<//>` : null}
                ${entry.scope ? html`<span class="scope-tag">${scopeLabel(entry)}</span>` : null}
              </div>
              <span class="muted small mono">${fullDate(entry.createdAt)} · ${t('imp', '重要度')} ${entry.importance}</span>
            </header>
            <h3 class="mem-card-title">${entry.title || t('Untitled memory', '未命名记忆')}</h3>
            <${FoldedMarkdown} text=${entry.content} limit=${420} />
            <footer class="row wrap mem-row-foot">
              <span class="muted small mono">
                ${entry.id.slice(0, 14)} · ${t(`${entry.sourceCount} sources`, `${entry.sourceCount} 条依据`)}
                · ${t(`recalled ${entry.recalled.spontaneous + entry.recalled.deliberate}×`, `回忆 ${entry.recalled.spontaneous + entry.recalled.deliberate} 次`)}
                ${entry.supersededBy?.length ? html` · <button class="link small" onClick=${() => onInspect(entry.supersededBy[0])}>${t('Superseded →', '查看新版 →')}</button>` : null}
              </span>
              <span class="spacer"></span>
              <button class="ghost tiny" onClick=${() => onInspect(entry.id)}>${t('Provenance & diffs', '溯源与版本')}</button>
              ${entry.active ? html`<button class="ghost tiny" onClick=${() => onAction('correct', entry)}>${t('Correct', '修正')}</button>` : null}
              ${entry.active && ['habit', 'practice', 'impression'].includes(entry.kind) ? html`<button class="ghost tiny" onClick=${() => onAction('retire', entry)}>${t('Retire', '停用')}</button>` : null}
              <button class="ghost tiny danger" onClick=${() => onAction('forget', entry)}>${t('Forget', '删除')}</button>
            </footer>
          </article>`)}
      </div>`}

      ${data.total > 30 ? html`<div class="row between pagination-bar">
        <button class="ghost" disabled=${offset === 0 || state.loading} onClick=${() => setOffset(v => Math.max(0, v - 30))}>${t('Previous', '上一页')}</button>
        <span class="muted small">${Math.floor(offset / 30) + 1} / ${Math.max(1, Math.ceil(data.total / 30))}</span>
        <button class="ghost" disabled=${data.nextOffset === null || state.loading} onClick=${() => setOffset(data.nextOffset)}>${t('Next', '下一页')}</button>
      </div>` : null}
    `}
  </div>`;
}

export function MemoriesPage({ overview, subtab }) {
  const [tab, setTab] = useState(subtab || 'diary');
  const [version, setVersion] = useState(0);
  const [inspectId, setInspectId] = useState(null);
  const [actionDialog, setActionDialog] = useState(null);
  const [replaySeed, setReplaySeed] = useState(null);

  useEffect(() => { if (subtab && ['diary', 'people', 'all'].includes(subtab)) setTab(subtab); }, [subtab]);

  const bump = () => setVersion(v => v + 1);
  const openAction = (type, entry) => { setInspectId(null); setActionDialog({ type, entry }); };
  const finishAction = () => { setActionDialog(null); bump(); };

  return html`
    <${PageHeader} title=${t('Memories & people', '记忆与人物')} eyebrow="MEMORY ARCHIVE"
      description=${t('Read her journal, browse the people she knows, and inspect provenance across every active or historical memory.', '翻阅她的日记随笔、查看她认识的朋友，并按溯源链检索每一条生效与历史记忆。')} />
    <${Tabs} value=${tab} onChange=${setTab} tabs=${[
      ['diary', t('Diary timeline', '日记时间轴')],
      ['people', t('People & impressions', '人物与印象')],
      ['all', t('All memories', '全部记忆')],
    ]} />
    ${tab === 'diary' ? html`<${DiaryTimeline} onInspect=${setInspectId} onAction=${openAction} version=${version} />` : null}
    ${tab === 'people' ? html`<${PeopleDirectory} onInspect=${setInspectId} onAction=${openAction} onCaptureReplay=${setReplaySeed} onChanged=${bump} daemonRunning=${Boolean(overview?.daemon?.running)} version=${version} />` : null}
    ${tab === 'all' ? html`<${AllMemoriesExplorer} onInspect=${setInspectId} onAction=${openAction} version=${version} />` : null}

    ${inspectId ? html`<${MemoryDetailModal} id=${inspectId} onClose=${() => setInspectId(null)} onSelectMemory=${setInspectId} onAction=${openAction} />` : null}
    ${actionDialog?.type === 'correct' ? html`<${CorrectMemoryModal} entry=${actionDialog.entry} onClose=${() => setActionDialog(null)} onDone=${finishAction} />` : null}
    ${actionDialog?.type === 'retire' ? html`<${RetireMemoryModal} entry=${actionDialog.entry} onClose=${() => setActionDialog(null)} onDone=${finishAction} />` : null}
    ${actionDialog?.type === 'forget' ? html`<${ForgetMemoryModal} entry=${actionDialog.entry} onClose=${() => setActionDialog(null)} onDone=${finishAction} />` : null}
    ${replaySeed ? html`<${ReplayCaptureModal} seed=${replaySeed} onClose=${() => setReplaySeed(null)} />` : null}
  `;
}
