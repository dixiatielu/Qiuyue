import {
  api, Badge, Card, compactNumber, duration, EmptyState, failed, fullDate, html, Loading, money, number, PageHeader, percent, StatTile, Tabs, t, toast, useAsync, useEffect, useState,
} from '../lib.js';
import { Icon } from '../icons.js';

const purposeName = purpose => ({
  thought: t('Primary thinking', '主思考'),
  review: t('Memory review', '记忆复盘'),
  compaction: t('Context compaction', '上下文压缩'),
})[purpose] ?? purpose;

const purposeTone = purpose => ({
  thought: 'info',
  review: 'accent',
  compaction: 'warn',
})[purpose] ?? '';

function labelStep(length) {
  if (length <= 8) return 1;
  if (length <= 16) return 2;
  if (length <= 26) return 4;
  return 5;
}

function TokenCostChart({ series, currency, hasCost }) {
  const [mode, setMode] = useState('tokens');
  const [hoverIdx, setHoverIdx] = useState(null);
  const showCost = mode === 'cost' && hasCost;
  const W = 620, H = 224, padL = 52, padR = 16, padT = 18, padB = 32;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const maxVal = Math.max(
    1,
    ...series.map(p => showCost ? (p.estimatedCost ?? 0) : p.totalTokens),
  );
  const step = labelStep(series.length);
  const barSlot = series.length ? plotW / series.length : plotW;
  const barW = Math.max(4, Math.min(28, barSlot * 0.66));
  const active = hoverIdx != null ? series[hoverIdx] : null;
  const ticks = [0, 0.25, 0.5, 0.75, 1];

  return html`<${Card} class="chart-card"
    title=${showCost ? t('Estimated cost trend', '估算费用趋势') : t('Token volume trend', 'Token 用量趋势')}
    subtitle=${active
      ? html`<span class="mono">${active.bucket} · ${number(active.calls)} ${t('calls', '次')} · ${t('in', '入')} ${compactNumber(active.input)} · ${t('cache', '缓存')} ${compactNumber(active.cacheRead)} · ${t('out', '出')} ${compactNumber(active.output)}${active.estimatedCost != null ? ` · ${money(active.estimatedCost, currency)}` : ''}</span>`
      : t('Hover a bar to inspect bucket details.', '悬停柱状条可查看该时段明细。')}
    actions=${html`<div class="segmented">
      <button type="button" class=${!showCost ? 'active' : ''} onClick=${() => setMode('tokens')}>${t('Tokens', 'Tokens')}</button>
      <button type="button" class=${showCost ? 'active' : ''} disabled=${!hasCost} title=${hasCost ? '' : t('Configure pricing rates to chart cost', '设置模型计费单价后可按费用绘图')} onClick=${() => setMode('cost')}>${t('Cost', '费用')}</button>
    </div>`}>
    ${!series.some(p => p.calls > 0) ? html`
      <${EmptyState} compact icon=${html`<${Icon} name="analytics" />`}
        title=${t('No recorded calls in this window', '当前时间窗内暂无调用记录')}
        description=${t('Switch to 7d / 30d or wait for model activity.', '切换到 7 天 / 30 天窗口，或等待模型调用产生数据。')} />` : html`
      <div class="svg-chart-wrap">
        <svg viewBox=${`0 0 ${W} ${H}`} class="svg-chart" role="img" aria-label=${showCost ? t('Estimated cost bar chart', '费用柱状图') : t('Token usage stacked bar chart', 'Token 堆叠柱状图')}>
          ${ticks.map(ratio => {
            const y = padT + plotH * (1 - ratio);
            const val = maxVal * ratio;
            return html`<g key=${ratio}>
              <line x1=${padL} y1=${y} x2=${W - padR} y2=${y} class="chart-grid" />
              <text x=${padL - 8} y=${y + 4} text-anchor="end" class="chart-axis">${showCost ? money(val, currency) : compactNumber(val)}</text>
            </g>`;
          })}
          ${series.map((point, idx) => {
            const xCenter = padL + idx * barSlot + barSlot / 2;
            const x = xCenter - barW / 2;
            const isHover = hoverIdx === idx;
            let bars;
            if (showCost) {
              const h = ((point.estimatedCost ?? 0) / maxVal) * plotH;
              bars = html`<rect x=${x} y=${padT + plotH - h} width=${barW} height=${Math.max(h, point.estimatedCost > 0 ? 2 : 0)} rx="3" class="bar-cost" />`;
            } else {
              const hCache = (point.cacheRead / maxVal) * plotH;
              const hInput = ((point.input + point.cacheWrite) / maxVal) * plotH;
              const hOut = (point.output / maxVal) * plotH;
              const yCache = padT + plotH - hCache;
              const yInput = yCache - hInput;
              const yOut = yInput - hOut;
              bars = html`<g>
                ${hCache > 0 ? html`<rect x=${x} y=${yCache} width=${barW} height=${hCache} class="bar-cache" />` : null}
                ${hInput > 0 ? html`<rect x=${x} y=${yInput} width=${barW} height=${hInput} class="bar-input" />` : null}
                ${hOut > 0 ? html`<rect x=${x} y=${yOut} width=${barW} height=${hOut} rx="2" class="bar-output" />` : null}
              </g>`;
            }
            return html`<g key=${point.bucket} class=${`chart-col ${isHover ? 'is-hover' : ''}`}
              onMouseEnter=${() => setHoverIdx(idx)} onMouseLeave=${() => setHoverIdx(null)}>
              <rect x=${padL + idx * barSlot} y=${padT} width=${barSlot} height=${plotH} class="chart-hit" />
              ${bars}
              ${idx % step === 0 || idx === series.length - 1 ? html`<text x=${xCenter} y=${H - 10} text-anchor="middle" class="chart-axis">${point.label}</text>` : null}
              <title>${`${point.bucket}: ${point.calls} calls, ${number(point.totalTokens)} tokens${point.estimatedCost != null ? `, ${money(point.estimatedCost, currency)}` : ''}`}</title>
            </g>`;
          })}
        </svg>
      </div>
      ${!showCost ? html`<div class="chart-legend">
        <span><i class="swatch bar-cache"></i>${t('Cache read', '缓存命中读')}</span>
        <span><i class="swatch bar-input"></i>${t('Uncached input + write', '未缓存输入 + 写入')}</span>
        <span><i class="swatch bar-output"></i>${t('Output', '输出')}</span>
      </div>` : null}
    `}
  <//>`;
}

function CacheHitChart({ series, cacheHealth }) {
  const [hoverIdx, setHoverIdx] = useState(null);
  const W = 620, H = 224, padL = 48, padR = 16, padT = 18, padB = 32;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const step = labelStep(series.length);
  const slot = series.length > 1 ? plotW / (series.length - 1) : plotW;

  const points = series.map((item, idx) => ({
    ...item,
    idx,
    x: series.length > 1 ? padL + idx * slot : padL + plotW / 2,
    y: item.cacheHitRate != null ? padT + plotH * (1 - item.cacheHitRate) : null,
  }));
  const measured = points.filter(p => p.y !== null);
  const polyline = measured.map(p => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ');
  const area = measured.length >= 2
    ? `M ${measured[0].x.toFixed(1)} ${(padT + plotH).toFixed(1)} `
      + measured.map(p => `L ${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(' ')
      + ` L ${measured.at(-1).x.toFixed(1)} ${(padT + plotH).toFixed(1)} Z`
    : '';
  const active = hoverIdx != null ? points[hoverIdx] : null;

  return html`<${Card} class="chart-card"
    title=${t('Cache-hit rate trend', '提示词缓存命中率趋势')}
    subtitle=${active && active.cacheHitRate != null
      ? html`<span class="mono">${active.bucket} · ${percent(active.cacheHitRate)} (${compactNumber(active.cacheRead)} / ${compactNumber(active.input + active.cacheRead + active.cacheWrite)})</span>`
      : t('Ratio of cache-read tokens to total prompt input tokens.', '缓存读取 token 占总提示词输入的比例。')}
    actions=${cacheHealth?.dropWarning
      ? html`<${Badge} kind="warn">${t('Drop detected', '命中率下降')}<//>`
      : cacheHealth?.overallRate != null
        ? html`<${Badge} kind=${cacheHealth.overallRate >= 0.5 ? 'ok' : 'info'}>${percent(cacheHealth.overallRate)}<//>`
        : null}>
    ${!measured.length ? html`
      <${EmptyState} compact icon=${html`<${Icon} name="pulse" />`}
        title=${t('No cache metrics yet', '暂无缓存命中数据')}
        description=${t('Appears once requests report input and cache-read token usage.', '当模型返回包含输入与缓存用量的请求后将在此绘制曲线。')} />` : html`
      <div class="svg-chart-wrap">
        <svg viewBox=${`0 0 ${W} ${H}`} class="svg-chart" role="img" aria-label=${t('Cache hit rate line chart', '缓存命中率折线图')}>
          <rect x=${padL} y=${padT + plotH * 0.75} width=${plotW} height=${plotH * 0.25} class="chart-warn-zone" />
          ${[0, 0.25, 0.5, 0.75, 1].map(ratio => {
            const y = padT + plotH * (1 - ratio);
            return html`<g key=${ratio}>
              <line x1=${padL} y1=${y} x2=${W - padR} y2=${y} class=${ratio === 0.5 ? 'chart-grid dashed' : 'chart-grid'} />
              <text x=${padL - 8} y=${y + 4} text-anchor="end" class="chart-axis">${Math.round(ratio * 100)}%</text>
            </g>`;
          })}
          ${area ? html`<path d=${area} class="chart-area" />` : null}
          ${measured.length >= 2 ? html`<polyline points=${polyline} class="chart-line" />` : null}
          ${points.map(p => html`<g key=${p.bucket} onMouseEnter=${() => setHoverIdx(p.idx)} onMouseLeave=${() => setHoverIdx(null)}>
            <rect x=${p.x - Math.max(8, slot / 2)} y=${padT} width=${Math.max(16, slot)} height=${plotH} class="chart-hit" />
            ${p.y !== null ? html`<circle cx=${p.x} cy=${p.y} r=${hoverIdx === p.idx ? 5.5 : 3.5}
              class=${`chart-dot ${p.cacheHitRate < 0.25 ? 'bad' : p.cacheHitRate < 0.55 ? 'warn' : 'ok'}`} />` : null}
            ${p.idx % step === 0 || p.idx === points.length - 1 ? html`<text x=${p.x} y=${H - 10} text-anchor="middle" class="chart-axis">${p.label}</text>` : null}
            ${p.y !== null ? html`<title>${`${p.bucket}: ${percent(p.cacheHitRate)} (${number(p.cacheRead)} cache read)`}</title>` : null}
          </g>`)}
        </svg>
      </div>
      <div class="chart-legend">
        <span><i class="swatch dot-ok"></i>${t('Healthy (≥55%)', '良好（≥55%）')}</span>
        <span><i class="swatch dot-warn"></i>${t('Moderate (25–55%)', '一般（25–55%）')}</span>
        <span><i class="swatch dot-bad"></i>${t('Low (<25% warning zone)', '偏低（<25% 警戒区）')}</span>
      </div>
    `}
  <//>`;
}

function PricingEditor({ pricingState, observedModels, onSaved }) {
  const [draft, setDraft] = useState(null);
  const [newKey, setNewKey] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (pricingState.data) setDraft(structuredClone(pricingState.data));
  }, [pricingState.data]);

  if (!draft) return html`<${Loading} state=${pricingState} />`;

  const keys = Object.keys(draft.models).sort();
  const missingObserved = observedModels.filter(key => !(key in draft.models));

  const setRate = (modelKey, field, raw) => {
    const val = raw === '' ? 0 : Number(raw);
    setDraft(prev => ({
      ...prev,
      models: {
        ...prev.models,
        [modelKey]: { ...prev.models[modelKey], [field]: Number.isFinite(val) ? val : 0 },
      },
    }));
  };

  const addModel = key => {
    const clean = key.trim();
    if (!clean) return;
    if (clean in draft.models) { toast(t('Model already listed.', '该模型已在列表中。')); return; }
    setDraft(prev => ({
      ...prev,
      models: { ...prev.models, [clean]: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 } },
    }));
    setNewKey('');
  };

  const removeModel = key => {
    setDraft(prev => {
      const next = { ...prev.models };
      delete next[key];
      return { ...prev, models: next };
    });
  };

  const save = async () => {
    setBusy(true);
    try {
      const saved = await api('/api/pricing', { method: 'PUT', body: draft });
      pricingState.set(saved);
      toast(t('Pricing rates saved to data/webui/pricing.json.', '计费单价已保存到 data/webui/pricing.json。'), 'ok');
      onSaved?.();
    } catch (error) { failed(error); }
    finally { setBusy(false); }
  };

  const dirty = JSON.stringify(draft) !== JSON.stringify(pricingState.data);

  return html`<div class="stack">
    <${Card} title=${t('Per-1M token pricing rates', '模型计费单价（每百万 tokens）')}
      subtitle=${t('Stored locally in data/webui/pricing.json for operator cost estimates; never read by the daemon.', '仅保存在本地 data/webui/pricing.json 用于费用估算，常驻进程不会读取。')}
      actions=${html`
        <select aria-label=${t('Currency', '币种')} value=${draft.currency} onChange=${event => setDraft({ ...draft, currency: event.currentTarget.value })}>
          ${['USD', 'CNY', 'EUR', 'GBP'].map(c => html`<option key=${c} value=${c}>${c}</option>`)}
        </select>
        <button class="primary" disabled=${busy || !dirty} onClick=${save}>${busy ? t('Saving…', '保存中…') : t('Save rates', '保存单价')}</button>`}>

      ${missingObserved.length ? html`<div class="note" style="margin-bottom:16px">
        <div class="row wrap">
          <span class="small">${t('Models seen in usage without rates:', '用量中出现但尚未设置单价的模型：')}</span>
          ${missingObserved.map(key => html`<button key=${key} type="button" class="ghost tiny mono" onClick=${() => addModel(key)}>+ ${key}</button>`)}
        </div>
      </div>` : null}

      ${keys.length ? html`<div class="table-wrap" style="margin-top:0"><table class="table small">
        <thead><tr>
          <th>${t('Provider / model', '供应商 / 模型')}</th>
          <th>${t('Input / 1M', '未缓存输入 / 1M')}</th>
          <th>${t('Cache read / 1M', '缓存读 / 1M')}</th>
          <th>${t('Cache write / 1M', '缓存写 / 1M')}</th>
          <th>${t('Output / 1M', '输出 / 1M')}</th>
          <th></th>
        </tr></thead>
        <tbody>${keys.map(key => {
          const rate = draft.models[key];
          return html`<tr key=${key}>
            <td class="mono"><strong>${key}</strong></td>
            ${['input', 'cacheRead', 'cacheWrite', 'output'].map(field => html`<td key=${field}>
              <input type="number" min="0" step="0.001" class="price-input mono" value=${rate[field]} onInput=${event => setRate(key, field, event.currentTarget.value)} />
            </td>`)}
            <td><button type="button" class="ghost tiny danger" onClick=${() => removeModel(key)}>${t('Remove', '删除')}</button></td>
          </tr>`;
        })}</tbody>
      </table></div>` : html`<${EmptyState} compact icon=${html`<${Icon} name="analytics" />`}
        title=${t('No model pricing configured', '尚未配置模型单价')}
        description=${t('Add a "provider/model" key below to enable cost estimates across trends and top requests.', '在下方添加「供应商/模型」单价即可在趋势图与高开销请求表中估算费用。')} />`}

      <form class="row wrap pricing-add" onSubmit=${event => { event.preventDefault(); addModel(newKey); }}>
        <input class="mono" style="flex:1;min-width:220px" value=${newKey} placeholder="anthropic/claude-sonnet-4-5" onInput=${event => setNewKey(event.currentTarget.value)} spellcheck="false" />
        <button type="submit">${t('Add model rate', '添加模型单价')}</button>
      </form>
    <//>
  </div>`;
}

export function AnalyticsPage() {
  const [tab, setTab] = useState('trends');
  const [win, setWin] = useState('7d');
  const usage = useAsync(() => api(`/api/model-usage?window=${win}`), [win]);
  const pricing = useAsync(() => api('/api/pricing'));

  const data = usage.data;
  const modelGroups = data?.modelGroups ?? data?.groups ?? [];
  const observedModels = [...new Set(modelGroups.map(g => `${g.provider}/${g.model}`))];
  const totalPurposeTokens = Math.max(1, ...(data?.byPurpose ?? []).map(p => p.totalTokens));

  return html`
    <${PageHeader} title=${t('Cost & cache analytics', '用量与缓存分析')} eyebrow="OBSERVABILITY & COST"
      description=${t('Track token spend, prompt cache-hit stability, purpose breakdown, and heaviest thoughts across 24h, 7d, and 30d windows.', '追踪 24 小时、7 天与 30 天内的 token 消耗、提示词缓存命中率波动、按用途分布与最耗资源调用。')}>
      <div class="segmented" role="group" aria-label=${t('Time window', '时间范围')}>
        ${[['24h', t('24 hours', '24 小时')], ['7d', t('7 days', '7 天')], ['30d', t('30 days', '30 天')]].map(([id, label]) => html`
          <button type="button" class=${win === id ? 'active' : ''} onClick=${() => setWin(id)}>${label}</button>`)}
      </div>
      <button class="ghost" disabled=${usage.loading} onClick=${usage.reload}>${t('Refresh', '刷新')}</button>
    <//>

    <${Tabs} value=${tab} onChange=${setTab} tabs=${[
      ['trends', t('Usage & cache trends', '趋势与明细')],
      ['pricing', t('Pricing rates', '计费单价'), Object.keys(pricing.data?.models ?? {}).length],
    ]} />

    ${tab === 'pricing' ? html`<${PricingEditor} pricingState=${pricing} observedModels=${observedModels} onSaved=${usage.reload} />` : null}

    ${tab === 'trends' ? !data ? html`<${Loading} state=${usage} />` : html`
      ${data.cacheHealth?.dropWarning ? html`<div class="note warn alert-banner">
        <${Icon} name="alert" />
        <div>
          <strong>${data.cacheHealth.reason === 'drop'
            ? t('Prompt cache-hit rate dropped noticeably in the second half of this window.', '提示词缓存命中率在本周期后半段明显下滑。')
            : t('Prompt cache-hit rate is unusually low (< 25%).', '提示词缓存命中率偏低（低于 25%）。')}</strong>
          <div class="small muted">${data.cacheHealth.baselineRate != null && data.cacheHealth.recentRate != null
            ? t(`Baseline ${percent(data.cacheHealth.baselineRate)} → Recent ${percent(data.cacheHealth.recentRate)} (${(data.cacheHealth.delta * 100).toFixed(1)} pp). Check whether system prompt edits, plugin reloads, or gateway cache retention settings reset the prefix.`,
              `前期基准 ${percent(data.cacheHealth.baselineRate)} → 近期 ${percent(data.cacheHealth.recentRate)}（${(data.cacheHealth.delta * 100).toFixed(1)} 个百分点）。请检查提示词/插件变更或网关缓存策略是否导致前缀失效。`)
            : t('Check model cacheRetention and gateway prompt-caching support.', '请检查模型的 cacheRetention 策略及网关缓存支持。')}</div>
        </div>
      </div>` : null}

      <div class="stats">
        <${StatTile} label=${t('Total tokens', '总 Token 用量')} value=${compactNumber(data.totals.totalTokens)}
          sub=${t(`In ${compactNumber(data.totals.input)} · Cache ${compactNumber(data.totals.cacheRead)} · Out ${compactNumber(data.totals.output)}`, `入 ${compactNumber(data.totals.input)} · 缓存 ${compactNumber(data.totals.cacheRead)} · 出 ${compactNumber(data.totals.output)}`)} />
        <${StatTile} label=${t('Estimated cost', '估算费用')}
          kind=${data.cost ? 'info' : ''}
          value=${data.cost ? money(data.cost.total, data.cost.currency) : '—'}
          badge=${!data.cost ? html`<button class="link small" onClick=${() => setTab('pricing')}>${t('Set rates', '配置单价')}</button>` : html`<${Badge}>${data.cost.currency}<//>`}
          sub=${data.cost
            ? t(`${data.cost.coveredCalls} priced calls${data.cost.unpricedCalls ? ` · ${data.cost.unpricedCalls} unpriced` : ''}`, `已计费 ${data.cost.coveredCalls} 次${data.cost.unpricedCalls ? ` · ${data.cost.unpricedCalls} 次无单价` : ''}`)
            : t('Configure per-1M rates to compute spend', '设置每百万 token 单价以计算费用')} />
        <${StatTile} label=${t('Cache-hit rate', '缓存命中率')}
          kind=${data.cacheHealth.dropWarning ? 'warn' : data.cacheHealth.overallRate >= 0.55 ? 'ok' : ''}
          value=${percent(data.cacheHealth.overallRate)}
          meter=${data.cacheHealth.overallRate ?? 0}
          sub=${data.cacheHealth.delta != null
            ? t(`Trend: ${data.cacheHealth.delta >= 0 ? '+' : ''}${(data.cacheHealth.delta * 100).toFixed(1)} pp vs earlier half`, `趋势：较前期 ${data.cacheHealth.delta >= 0 ? '+' : ''}${(data.cacheHealth.delta * 100).toFixed(1)} pp`)
            : t(`${compactNumber(data.totals.cacheRead)} tokens served from cache`, `命中缓存 ${compactNumber(data.totals.cacheRead)} tokens`)} />
        <${StatTile} label=${t('Model attempts', '模型调用次数')} value=${number(data.total)}
          kind=${data.totals.errors > 0 ? 'warn' : ''}
          sub=${t(`${data.totals.success} ok · ${data.totals.errors} err · ${data.totals.aborted} aborted`, `成功 ${data.totals.success} · 错误 ${data.totals.errors} · 中止 ${data.totals.aborted}`)} />
      </div>

      <div class="grid2">
        <${TokenCostChart} series=${data.series} currency=${data.currency} hasCost=${Boolean(data.cost)} />
        <${CacheHitChart} series=${data.series} cacheHealth=${data.cacheHealth} />
      </div>

      <${Card} title=${t('Breakdown by purpose', '按用途分布')} subtitle=${t('Separate primary thinking, background memory review, and working-context compaction.', '区分主思考、后台记忆复盘与上下文压缩的资源占用。')}>
        <div class="purpose-grid">
          ${data.byPurpose.map(item => {
            const share = data.totals.totalTokens ? item.totalTokens / data.totals.totalTokens : 0;
            return html`<div key=${item.purpose} class="purpose-tile">
              <div class="row between wrap">
                <${Badge} kind=${purposeTone(item.purpose)}>${purposeName(item.purpose)}<//>
                <span class="mono small muted">${percent(share, 0)} ${t('of tokens', '占比')}</span>
              </div>
              <div class="purpose-value mono">${compactNumber(item.totalTokens)} <small class="muted">tokens</small></div>
              <div class="meter"><span style=${`width:${Math.round((item.totalTokens / totalPurposeTokens) * 100)}%`}></span></div>
              <div class="row between small muted mono">
                <span>${number(item.calls)} ${t('calls', '次')}</span>
                <span>${t('Cache', '缓存')} ${percent(item.cacheHitRate)}</span>
                <span>${item.estimatedCost != null ? money(item.estimatedCost, data.currency) : '—'}</span>
              </div>
            </div>`;
          })}
        </div>
      <//>

      <${Card} title=${t('Breakdown by model & purpose', '按模型与用途汇总')}
        actions=${html`<button class="ghost tiny" onClick=${() => setTab('pricing')}>${t('Edit pricing rates', '编辑单价')}</button>`}>
        ${modelGroups.length ? html`<div class="table-wrap" style="margin-top:0"><table class="table small">
          <thead><tr>
            <th>${t('Purpose / model', '用途 / 模型')}</th>
            <th>${t('Attempts', '调用')}</th>
            <th>${t('Uncached input', '未缓存输入')}</th>
            <th>${t('Cache read / write', '缓存读 / 写')}</th>
            <th>${t('Output', '输出')}</th>
            <th>${t('Cache hit', '缓存命中')}</th>
            <th>${t('Est. cost', '估算费用')}</th>
          </tr></thead>
          <tbody>${modelGroups.map(row => html`<tr>
            <td><strong>${purposeName(row.purpose === 'compaction' ? 'compaction' : row.owner === 'review' ? 'review' : 'thought')}</strong><div class="mono muted">${row.provider}/${row.model}</div></td>
            <td class="mono">${number(row.calls)}<div class="muted">${row.errors ? `${row.errors} err` : `${row.success} ok`}</div></td>
            <td class="mono">${row.measuredCalls ? number(row.input) : '—'}</td>
            <td class="mono">${row.measuredCalls ? `${number(row.cacheRead)} / ${number(row.cacheWrite)}` : '—'}</td>
            <td class="mono">${row.measuredCalls ? number(row.output) : '—'}${row.reasoning !== null ? html`<div class="muted">${t('reasoning', '推理')}: ${number(row.reasoning)}</div>` : null}</td>
            <td class="mono">${percent(row.cacheHitRate)}</td>
            <td class="mono">${row.estimatedCost != null ? money(row.estimatedCost, data.currency) : html`<button class="link small" onClick=${() => setTab('pricing')}>${t('Set rate', '设单价')}</button>`}</td>
          </tr>`)}</tbody>
        </table></div>` : html`<p class="muted small">${t('No classified model attempts in this time window.', '当前时间窗内尚无按用途记录的模型请求。')}</p>`}
      <//>

      <${Card} title=${t('Heaviest thoughts & requests', '高开销调用排行')} subtitle=${t('Top 15 requests in this window ranked by estimated cost or total tokens.', '按估算费用或总 token 数排列的前 15 次请求。')}>
        ${data.topRequests.length ? html`<div class="table-wrap" style="margin-top:0"><table class="table small">
          <thead><tr>
            <th>${t('Time', '时间')}</th>
            <th>${t('Purpose', '用途')}</th>
            <th>${t('Model', '模型')}</th>
            <th>${t('Total tokens', '总 Tokens')}</th>
            <th>${t('In / Cache / Out', '入 / 缓存 / 出')}</th>
            <th>${t('Cache hit', '命中率')}</th>
            <th>${t('Latency', '耗时')}</th>
            <th>${t('Est. cost', '费用')}</th>
          </tr></thead>
          <tbody>${data.topRequests.map(req => html`<tr key=${req.callId}>
            <td class="mono nowrap">${fullDate(req.at)}</td>
            <td><${Badge} kind=${purposeTone(req.purpose)}>${purposeName(req.purpose)}<//></td>
            <td class="mono">${req.provider}/${req.model}</td>
            <td class="mono"><strong>${number(req.totalTokens)}</strong></td>
            <td class="mono muted">${compactNumber(req.input)} / ${compactNumber(req.cacheRead)} / ${compactNumber(req.output)}</td>
            <td class="mono">${percent(req.cacheHitRate)}</td>
            <td class="mono muted">${req.durationMs != null ? duration(req.durationMs) : '—'}</td>
            <td class="mono">${req.estimatedCost != null ? money(req.estimatedCost, data.currency) : '—'}</td>
          </tr>`)}</tbody>
        </table></div>` : html`<p class="muted small">${t('No measured requests yet.', '还没有记录到带 token 用量的请求。')}</p>`}
      <//>
    ` : null}
  `;
}
