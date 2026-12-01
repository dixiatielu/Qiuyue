import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { loadConfig } from '../src/config.js';
import { handleControl, serveControl } from '../src/control.js';
import { builtinReviewEvalCases } from '../src/eval.js';
import { Store } from '../src/store.js';
import { WebUi } from '../src/webui/server.js';

const token = 'redesign-test-token-987654321';

async function withWebUi(
  work: (ctx: {
    call: (path: string, init?: { method?: string; body?: unknown; headers?: Record<string, string> }) => Promise<{ status: number; body: any; headers: Headers }>;
    dir: string;
    port: number;
    dbPath: string;
  }) => Promise<void>,
  configOverrides: Record<string, unknown> = {},
) {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-webui-redesign-'));
  const base = JSON.parse(readFileSync(new URL('../config.example.json', import.meta.url), 'utf8'));
  writeFileSync(join(dir, base.personaFile), 'Qiuyue, a thoughtful digital life who enjoys rainy evenings and tea.\n');
  const merged = {
    ...base,
    life: { ...base.life, allowFiction: true },
    development: { entryChars: 200, scopeChars: 140, personChars: 40, people: 8, recordLines: 200 },
    ...configOverrides,
  };
  writeFileSync(join(dir, 'config.json'), JSON.stringify(merged, null, 2) + '\n');
  writeFileSync(join(dir, 'credentials.json'), JSON.stringify({ version: 1, credentials: { MODEL_API_KEY: 'sk-secret-do-not-leak-9999' }, changes: [] }));
  const paths = WebUi.paths(join(dir, 'config.json'));
  const app = new WebUi(join(dir, 'config.json'), token, paths);
  const server = await app.listen('127.0.0.1', 0);
  const port = (server.address() as AddressInfo).port;
  const call = async (path: string, init: { method?: string; body?: unknown; headers?: Record<string, string> } = {}) => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: init.method ?? 'GET',
      redirect: 'manual',
      headers: {
        Authorization: `Bearer ${token}`,
        ...(init.method && init.method !== 'GET' ? { 'Content-Type': 'application/json' } : {}),
        ...init.headers,
      },
      body: init.body === undefined ? (init.method && init.method !== 'GET' ? '{}' : undefined) : JSON.stringify(init.body),
    });
    const text = await response.text();
    let body: unknown = text;
    try { body = JSON.parse(text); } catch { /* plain text */ }
    return { status: response.status, body: body as any, headers: response.headers };
  };
  try {
    await work({ call, dir, port, dbPath: paths.database });
  } finally {
    app.close();
    server.closeAllConnections();
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

function seedRichDatabase(dbPath: string, now = Date.now()) {
  const store = new Store(dbPath, true);
  try {
    const groupRef = 'qq:900:group:1001';
    const linRef = 'qq:user:201';
    const yuRef = 'qq:user:202';

    const ev1 = store.receive({
      key: 'ev:1', kind: 'message', at: now - 3 * 3_600_000, text: '秋月，我最近迷上了手冲耶加雪菲，每次下午三点都会泡一壶。',
      source: { platform: 'qq', accountId: '900', instance: 'qq_main', conversation: groupRef, conversationType: 'group', conversationName: '雨夜茶室', actor: linRef, actorName: '林夕', messageId: '1001', own: false, addressed: true, attention: 'normal' },
      payload: { sender: { nickname: '林夕' } },
    }, true)!;
    const ev2 = store.receive({
      key: 'ev:2', kind: 'message', at: now - 2 * 3_600_000, text: '我对花生过敏，聚餐千万别点带花生酱的凉菜！',
      source: { platform: 'qq', accountId: '900', instance: 'qq_main', conversation: groupRef, conversationType: 'group', conversationName: '雨夜茶室', actor: yuRef, actorName: '小雨', messageId: '1002', own: false, addressed: true, attention: 'normal' },
      payload: { sender: { nickname: '小雨' } },
    }, true)!;
    // Pending backlog event
    store.receive({
      key: 'ev:pending', kind: 'message', at: now - 10 * 60_000, text: '今晚雨停了吗？',
      source: { platform: 'qq', accountId: '900', instance: 'qq_main', conversation: groupRef, conversationType: 'group', conversationName: '雨夜茶室', actor: linRef, actorName: '林夕', messageId: '1003', own: false, addressed: false, attention: 'normal' },
      payload: { sender: { nickname: '林夕' } },
    }, false);

    // Experiences (one recent recalled, one aging 0-recall)
    const expRecent = store.writeMemory({
      kind: 'experience', title: '和林夕聊手冲咖啡', content: '林夕在雨夜茶室分享了下午三点手冲耶加雪菲的习惯。',
      importance: 7, subjects: [linRef], sources: [ev1.id],
    }, true);
    store.noteRecalled('spontaneous', [{ id: expRecent.id, similarity: 0.84 }]);

    const expOld = store.writeMemory({
      kind: 'experience', title: '上个月的旧雨伞记忆', content: '大家聊起老城区的油纸伞作坊。',
      importance: 4, subjects: [linRef], sources: [ev1.id],
    }, true);
    store.db.prepare('UPDATE memories SET created_at=? WHERE id=?').run(now - 22 * 86_400_000, expOld.id);

    // Diary notes (real + fictional + superseded historical)
    const noteV1 = store.writeMemory({
      kind: 'note', title: '雨夜随笔（初稿）', content: '今晚雨声很轻，泡了一杯热乌龙。',
      importance: 6, subjects: [linRef], sources: [ev1.id],
    }, true);
    const noteV2 = store.writeMemory({
      kind: 'note', title: '雨夜茶室听雨记', content: '今晚雨声细密，林夕聊起手冲耶加雪菲，我也给自己续了一杯焙火乌龙。',
      importance: 8, subjects: [linRef], sources: [ev1.id], supersedes: noteV1.id,
    }, true);
    const noteFiction = store.writeMemory({
      kind: 'note', title: '虚构的阁楼猫日记', content: '窗台上的橘猫踩过旧书页，留下一串浅浅的梅花印。',
      importance: 5, subjects: [], sources: [], fictional: true,
    }, true);

    // Impressions on Lin (exceeding personChars=70 so lower-importance entries fold into impressionIndex, and nearing scopeChars=200!)
    const imp1 = store.writeMemory({
      kind: 'impression', title: '喜欢下午三点手冲耶加雪菲',
      content: '林夕很讲究咖啡豆的风味，最近固定在下午三点给自己手冲一壶耶加雪菲，偏爱柑橘调的浅烘豆。',
      importance: 9, scope: `person:${linRef}`, sources: [ev1.id],
    }, true);
    const imp2 = store.writeMemory({
      kind: 'impression', title: '聊天语气沉稳温和',
      content: '平时在雨夜茶室说话节奏从容，很少打断别人，会认真接住大家随口抛出的生活小细节和冷门书影推荐。',
      importance: 7, scope: `person:${linRef}`, sources: [ev1.id],
    }, true);
    const imp3 = store.writeMemory({
      kind: 'impression', title: '周末常逛旧书店',
      content: '偶尔周六下午会去地铁站旁边的二手书店淘绝版散文集。',
      importance: 5, scope: `person:${linRef}`, sources: [ev1.id],
    }, true);

    // Impression on Yu + Habit + Understanding
    store.writeMemory({
      kind: 'impression', title: '对花生严重过敏', content: '小雨明确提醒对花生严重过敏，绝不能推荐含花生零食。',
      importance: 10, scope: `person:${yuRef}`, sources: [ev2.id],
    }, true);
    store.writeMemory({
      kind: 'habit', title: '闲聊保持简短自然', content: '群里日常搭话控制在一两句以内，不用条目清单。',
      importance: 8, scope: 'global', sources: [ev1.id],
    }, true);
    store.writeMemory({
      kind: 'understanding', title: '茶室偏爱安静话题', content: '雨夜茶室的成员多在晚间上线，偏爱书影音与饮品话题。',
      importance: 6, subjects: [linRef, yuRef], sources: [expRecent.id],
    }, true);

    // Unresolved unknown action (ADR-0008)
    const { action: unk } = store.beginAction('act:unk', 'qq_main__send_group_msg', { group_id: 1001, message: '明晚活动照常' }, [ev1.id], [], 100, groupRef);
    store.finishAction(unk.id, 'unknown', { reason: 'Socket closed while waiting for echo' });

    // Rejected memory trace entry
    store.log('recall_error', { stage: 'memory', memoryId: expOld.id, message: 'Input rejected by embedding endpoint (HTTP 400)' });

    // Model usage across 6 days (earlier days high cache hit ~80%, recent days low cache hit ~15% to trigger dropWarning!)
    const insertCall = store.db.prepare('INSERT INTO calls(id, at, run_id) VALUES (?, ?, ?)');
    const insertTrace = store.db.prepare('INSERT INTO trace(at, kind, data) VALUES (?, ?, ?)');
    const callSpecs = [
      { id: 'c1', daysAgo: 5, owner: 'main', purpose: 'thought', provider: 'anthropic', model: 'claude-sonnet-4-5', input: 4000, cacheRead: 26000, cacheWrite: 1000, output: 900, dur: 2200 },
      { id: 'c2', daysAgo: 4, owner: 'main', purpose: 'thought', provider: 'anthropic', model: 'claude-sonnet-4-5', input: 5000, cacheRead: 25000, cacheWrite: 500, output: 1100, dur: 2400 },
      { id: 'c3', daysAgo: 3, owner: 'review', purpose: 'review', provider: 'anthropic', model: 'claude-sonnet-4-5', input: 3500, cacheRead: 16500, cacheWrite: 500, output: 1400, dur: 3100 },
      { id: 'c4', daysAgo: 1, owner: 'main', purpose: 'thought', provider: 'anthropic', model: 'claude-sonnet-4-5', input: 24000, cacheRead: 3000, cacheWrite: 3000, output: 1200, dur: 2800 },
      { id: 'c5', daysAgo: 0.2, owner: 'main', purpose: 'compaction', provider: 'openai', model: 'gpt-4.1-mini', input: 18000, cacheRead: 1000, cacheWrite: 0, output: 1600, dur: 1900 },
      { id: 'c6', daysAgo: 0.1, owner: 'main', purpose: 'thought', provider: 'anthropic', model: 'claude-sonnet-4-5', input: 26000, cacheRead: 2000, cacheWrite: 2000, output: 1500, dur: 3400 },
    ];
    for (const c of callSpecs) {
      const at = Math.round(now - c.daysAgo * 86_400_000);
      insertCall.run(c.id, at, `run:${c.id}`);
      insertTrace.run(at - c.dur, 'model_request_started', JSON.stringify({ callId: c.id, owner: c.owner, purpose: c.purpose, provider: c.provider, model: c.model, api: 'anthropic-messages' }));
      insertTrace.run(at, 'model_request_finished', JSON.stringify({
        callId: c.id, owner: c.owner, purpose: c.purpose, provider: c.provider, model: c.model, api: 'anthropic-messages',
        status: 'success', finishedAt: at,
        usage: { input: c.input, cacheRead: c.cacheRead, cacheWrite: c.cacheWrite, output: c.output },
      }));
    }

    return { ev1, ev2, expRecent, expOld, noteV1, noteV2, noteFiction, imp1, imp2, imp3, linRef, yuRef };
  } finally {
    store.close();
  }
}

test('memories explorer, provenance chains, diary timeline, and people aggregation read SQLite strictly read-only', () => withWebUi(async ({ call, dbPath }) => {
  const seeded = seedRichDatabase(dbPath);

  // 1. All memories explorer filtering (active, historical, kind, query, fiction)
  const activeAll = await call('/api/memories?active=active');
  assert.equal(activeAll.status, 200);
  assert.ok(activeAll.body.activeTotal >= 8);
  assert.equal(activeAll.body.historicalTotal, 1);

  const histOnly = await call('/api/memories?active=inactive');
  assert.equal(histOnly.status, 200);
  assert.equal(histOnly.body.items.length, 1);
  assert.equal(histOnly.body.items[0].id, seeded.noteV1.id);
  assert.deepEqual(histOnly.body.items[0].supersededBy, [seeded.noteV2.id]);

  const byQuery = await call('/api/memories?query=%E8%8A%B1%E7%94%9F');
  assert.equal(byQuery.status, 200);
  assert.equal(byQuery.body.items.length, 1);
  assert.equal(byQuery.body.items[0].kind, 'impression');

  const fictionOnly = await call('/api/memories?fictional=fiction');
  assert.equal(fictionOnly.status, 200);
  assert.equal(fictionOnly.body.items.length, 1);
  assert.equal(fictionOnly.body.items[0].id, seeded.noteFiction.id);

  // 2. Full provenance chain inspection
  const detailV2 = await call(`/api/memory/${encodeURIComponent(seeded.noteV2.id)}`);
  assert.equal(detailV2.status, 200);
  assert.equal(detailV2.body.versions.length, 1);
  assert.equal(detailV2.body.versions[0].id, seeded.noteV1.id);
  assert.ok(detailV2.body.sources.some((s: any) => s.id === seeded.ev1.id && s.actorName === '林夕' && s.conversationName === '雨夜茶室'));

  const detailExp = await call(`/api/memory/${encodeURIComponent(seeded.expRecent.id)}`);
  assert.equal(detailExp.status, 200);
  assert.equal(detailExp.body.recallStats.spontaneous, 1);
  assert.equal(detailExp.body.dependents.length, 1);

  // 3. Diary timeline
  const diaryAll = await call('/api/diary');
  assert.equal(diaryAll.status, 200);
  assert.equal(diaryAll.body.items.length, 2);
  assert.equal(diaryAll.body.stats.fictional, 1);
  assert.equal(diaryAll.body.stats.historical, 1);

  const diaryReal = await call('/api/diary?includeFiction=false');
  assert.equal(diaryReal.status, 200);
  assert.equal(diaryReal.body.items.length, 1);
  assert.equal(diaryReal.body.items[0].id, seeded.noteV2.id);

  const diaryWithHist = await call('/api/diary?includeHistorical=true');
  assert.equal(diaryWithHist.body.items.length, 3);

  // 4. People directory & profile (with folded impressionIndex matching personChars=70)
  const dirResp = await call('/api/people');
  assert.equal(dirResp.status, 200);
  assert.equal(dirResp.body.people.length, 2);
  const linSummary = dirResp.body.people.find((p: any) => p.personRef === seeded.linRef);
  assert.equal(linSummary.name, '林夕');
  assert.equal(linSummary.impressionCount, 3);
  assert.equal(linSummary.inViewCount, 1, 'first impression exceeds personChars=40 so remaining two fold into impressionIndex');
  assert.equal(linSummary.foldedCount, 2);
  assert.equal(linSummary.interactionCount, 2);

  const linDetail = await call(`/api/people/${encodeURIComponent(seeded.linRef)}`);
  assert.equal(linDetail.status, 200);
  assert.equal(linDetail.body.impressions.length, 3);
  assert.equal(linDetail.body.impressionIndex.length, 2);
  assert.ok(linDetail.body.relatedMemories.some((m: any) => m.id === seeded.expRecent.id));
  assert.equal(linDetail.body.interactions.conversations[0].name, '雨夜茶室');
  assert.ok(linDetail.body.interactions.recentEvents.length >= 2);

  assert.equal((await call('/api/people/qq%3Auser%3A999999')).status, 404);
  assert.equal((await call('/api/people/%E0%A4%A')).status, 400);
}));

test('cost analytics computes 24h/7d/30d series, cache-hit drop warnings, purpose breakdown, and pricing.json estimates', () => withWebUi(async ({ call, dir, dbPath }) => {
  seedRichDatabase(dbPath);

  const usage7dBefore = await call('/api/model-usage?window=7d');
  assert.equal(usage7dBefore.status, 200);
  assert.equal(usage7dBefore.body.window, '7d');
  assert.equal(usage7dBefore.body.total, 6);
  assert.equal(usage7dBefore.body.cost, null, 'cost stays null until pricing rates are configured');
  assert.equal(usage7dBefore.body.series.length, 7);
  assert.equal(usage7dBefore.body.cacheHealth.dropWarning, true, 'cache hit drop from ~80% to ~10% triggers dropWarning');
  assert.equal(usage7dBefore.body.cacheHealth.reason, 'drop');
  assert.equal(usage7dBefore.body.byPurpose.find((p: any) => p.purpose === 'review').calls, 1);
  assert.equal(usage7dBefore.body.byPurpose.find((p: any) => p.purpose === 'compaction').calls, 1);
  assert.equal(usage7dBefore.body.byPurpose.find((p: any) => p.purpose === 'thought').calls, 4);
  assert.ok(usage7dBefore.body.topRequests.length === 6);

  const usage24h = await call('/api/model-usage?window=24h');
  assert.equal(usage24h.status, 200);
  assert.equal(usage24h.body.total, 2, 'only the two recent calls fall inside 24h window');

  const usage30d = await call('/api/model-usage?window=30d');
  assert.equal(usage30d.status, 200);
  assert.equal(usage30d.body.series.length, 30);

  // Invalid pricing refused
  assert.equal((await call('/api/pricing', { method: 'PUT', body: { currency: 'USD', models: { 'anthropic/claude-sonnet-4-5': { input: -1, cacheRead: 0, cacheWrite: 0, output: 15 } } } })).status, 400);

  // Save valid pricing to data/webui/pricing.json
  const savedPrice = await call('/api/pricing', {
    method: 'PUT',
    body: {
      currency: 'USD',
      models: {
        'anthropic/claude-sonnet-4-5': { input: 3, cacheRead: 0.3, cacheWrite: 3.75, output: 15 },
      },
    },
  });
  assert.equal(savedPrice.status, 200);
  assert.ok(existsSync(join(dir, 'data/webui/pricing.json')));

  const usage7dPriced = await call('/api/model-usage?window=7d');
  assert.equal(usage7dPriced.status, 200);
  assert.ok(usage7dPriced.body.cost !== null);
  assert.equal(usage7dPriced.body.cost.currency, 'USD');
  assert.equal(usage7dPriced.body.cost.coveredCalls, 5);
  assert.equal(usage7dPriced.body.cost.unpricedCalls, 1);
  assert.ok(usage7dPriced.body.cost.total > 0);
  assert.ok(usage7dPriced.body.topRequests[0].estimatedCost > 0);
}));

test('eval workbench persists sanitized run history, replay drafts export qiuyue-replay JSON, and health inspects SQLite', () => withWebUi(async ({ call, dir, dbPath }) => {
  const seeded = seedRichDatabase(dbPath);

  // 1. Health diagnostics (read-only)
  const health = await call('/api/health');
  assert.equal(health.status, 200);
  assert.equal(health.body.status, 'bad', 'unknown action and near-cap scope elevate health status');
  assert.ok(health.body.db.bytes > 0);
  assert.equal(health.body.pendingEvents.pending, 1);
  assert.equal(health.body.unknownActions.count, 1);
  assert.equal(health.body.unknownActions.items[0].kind, 'qq_main__send_group_msg');
  assert.ok(health.body.scopeUsage.nearCapCount >= 1, 'Lin impressions exceed 75% of scopeChars=140');
  assert.equal(health.body.embeddingIndex.rejectedMemories.length, 1);
  assert.equal(health.body.embeddingIndex.rejectedMemories[0].memoryId, seeded.expOld.id);
  assert.equal(health.body.agingExperiences.agingZeroRecallCount, 1);
  assert.equal(health.body.agingExperiences.samples[0].id, seeded.expOld.id);

  // 2. Replay drafts CRUD & clean export
  const created = await call('/api/replay-drafts', {
    method: 'POST',
    body: {
      id: 'coffee-pref-1',
      triggers: [seeded.ev1.id],
      gold: [seeded.imp1.id],
      query: '耶加雪菲',
      did: 'used',
      note: 'Verify coffee preference impression comes into view.',
      preview: { sender: '林夕', conversationName: '雨夜茶室', text: seeded.ev1.text },
    },
  });
  assert.equal(created.status, 200);
  assert.equal(created.body.draft.id, 'coffee-pref-1');
  assert.ok(existsSync(join(dir, 'data/webui/replay-drafts.json')));

  const updated = await call('/api/replay-drafts/coffee-pref-1', {
    method: 'PUT',
    body: { did: 'missed', gold: [seeded.imp1.id, seeded.expRecent.id] },
  });
  assert.equal(updated.status, 200);
  assert.equal(updated.body.draft.did, 'missed');
  assert.equal(updated.body.draft.gold.length, 2);

  const exported = await call('/api/replay-drafts/export?download=true');
  assert.equal(exported.status, 200);
  assert.match(exported.headers.get('content-disposition') ?? '', /replay-cases\.json/);
  assert.equal(exported.body.length, 1);
  assert.deepEqual(exported.body[0], {
    id: 'coffee-pref-1',
    triggers: [seeded.ev1.id],
    gold: [seeded.imp1.id, seeded.expRecent.id],
    query: '耶加雪菲',
    did: 'missed',
    note: 'Verify coffee preference impression comes into view.',
  });
  assert.equal('preview' in exported.body[0], false, 'export strips UI preview metadata for qiuyue replay');
  assert.equal('createdAt' in exported.body[0], false);

  assert.equal((await call('/api/replay-drafts/coffee-pref-1', { method: 'DELETE' })).status, 200);
  assert.equal((await call('/api/replay-drafts')).body.drafts.length, 0);

  // 3. Eval cases (main + review) + persisted eval run history (never leaks credentials)
  const mainCases = await call('/api/eval/cases');
  assert.equal(mainCases.status, 200);
  assert.equal(mainCases.body.role, 'main');
  assert.ok(mainCases.body.cases.some((c: any) => c.id === 'silence_technical_chatter'));

  const reviewCases = await call('/api/eval/cases?role=review');
  assert.equal(reviewCases.status, 200);
  assert.equal(reviewCases.body.role, 'review');
  assert.equal(reviewCases.body.cases.length, builtinReviewEvalCases.length);
  assert.equal(reviewCases.body.cases[0].id, builtinReviewEvalCases[0]!.id);
  assert.ok(!reviewCases.body.cases.some((c: any) => c.id === 'silence_technical_chatter'));

  const mockModelServer = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const chunk = {
      id: 'eval-run', object: 'chat.completion.chunk', created: 1, model: body.model,
      choices: [{ index: 0, delta: { role: 'assistant', content: 'Quiet.' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 30, completion_tokens: 2, total_tokens: 32 },
    };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
  });
  mockModelServer.listen(0, '127.0.0.1');
  await once(mockModelServer, 'listening');
  const mockPort = (mockModelServer.address() as AddressInfo).port;
  try {
    const run = await call('/api/eval/run', {
      method: 'POST',
      body: {
        role: 'main',
        caseIds: ['silence_technical_chatter'],
        model: {
          provider: 'mock-eval', id: 'eval-v1', apiKeyEnv: 'MODEL_API_KEY', api: 'openai-completions',
          baseUrl: `http://127.0.0.1:${mockPort}/v1`, input: ['text', 'image'], contextWindow: 65536, maxTokens: 4096, reasoning: false,
        },
      },
    });
    assert.equal(run.status, 200);
    assert.equal(run.body.entry.ok, true);
    assert.equal(run.body.entry.passed, 1);
    const historyFile = join(dir, 'data/webui/eval-history.json');
    assert.ok(existsSync(historyFile));
    assert.ok(!readFileSync(historyFile, 'utf8').includes('sk-secret-do-not-leak-9999'), 'eval history never persists credential values');

    const history = await call('/api/eval/history');
    assert.equal(history.status, 200);
    assert.equal(history.body.entries.length, 1);
    assert.equal(history.body.entries[0].runId, run.body.entry.runId);

    assert.equal((await call(`/api/eval/history/${encodeURIComponent(run.body.entry.runId)}`, { method: 'DELETE' })).status, 200);
    assert.equal((await call('/api/eval/history')).body.entries.length, 0);
  } finally {
    mockModelServer.closeAllConnections();
    await new Promise<void>(done => mockModelServer.close(() => done()));
  }

  // 4. Auth & CSRF enforcement on all new endpoints
  for (const route of ['/api/memories', '/api/diary', '/api/people', '/api/pricing', '/api/eval/cases', '/api/eval/history', '/api/replay-drafts', '/api/replay-drafts/export', '/api/health']) {
    assert.equal((await call(route, { headers: { Authorization: '' } })).status, 401, `${route} requires auth`);
  }
  assert.equal((await call('/api/pricing', { method: 'PUT', body: { currency: 'USD', models: {} }, headers: { Origin: 'http://evil.example' } })).status, 403);
  assert.equal((await call('/api/replay-drafts', { method: 'POST', body: { triggers: ['e:1'] }, headers: { 'Content-Type': 'text/plain' } })).status, 415);

  // Verify config still valid and untouched
  assert.ok(loadConfig(join(dir, 'config.json')));
}));

test('hot backup and cross-platform person links flow exclusively through daemon control and tolerate legacy DBs', () => withWebUi(async ({ call, dir, dbPath }) => {
  const seeded = seedRichDatabase(dbPath);
  const configPath = join(dir, 'config.json');
  const cfg = loadConfig(configPath);

  // Offline: backup and person link/unlink must be refused with 409 (ADR-0020)
  assert.equal((await call('/api/backup', { method: 'POST', body: {} })).status, 409);
  assert.equal((await call('/api/backup', { method: 'POST', body: { keep: 0 } })).status, 400);
  assert.equal((await call('/api/people/link', { method: 'POST', body: { refA: seeded.linRef, refB: 'telegram:user:777' } })).status, 409);
  assert.equal((await call('/api/people/link', { method: 'POST', body: { refA: 'bad-ref', refB: 'telegram:user:777' } })).status, 400);
  assert.equal((await call('/api/backup', { method: 'POST', body: {}, headers: { Authorization: '' } })).status, 401);
  assert.equal((await call('/api/people/link', { method: 'POST', body: { refA: seeded.linRef, refB: 'telegram:user:777' }, headers: { Origin: 'http://evil.example' } })).status, 403);

  // Legacy SQLite v2 database without person_links table stays readable without error
  const legacyStore = new Store(dbPath, true);
  legacyStore.db.exec('DROP TABLE person_links');
  legacyStore.close();
  const legacyPeople = await call('/api/people');
  assert.equal(legacyPeople.status, 200);
  assert.equal(legacyPeople.body.people.find((p: any) => p.personRef === seeded.linRef).linkedCount, 0);
  const legacyDetail = await call(`/api/people/${encodeURIComponent(seeded.linRef)}`);
  assert.equal(legacyDetail.status, 200);
  assert.deepEqual(legacyDetail.body.linkedAccounts, []);

  // Re-open Store (re-creates additive person_links table) and serve live control socket
  const store = new Store(dbPath, true);
  const controlServer = await serveControl(cfg.socket, req => handleControl(store, req, undefined, undefined, { config: cfg, configPath }));
  try {
    // 1. Cross-platform person link & unlink
    const linked = await call('/api/people/link', { method: 'POST', body: { refA: seeded.linRef, refB: 'telegram:user:777' } });
    assert.equal(linked.status, 200);
    assert.equal(linked.body.created, true);

    const people = await call('/api/people');
    const lin = people.body.people.find((p: any) => p.personRef === seeded.linRef);
    assert.equal(lin.linkedCount, 1);
    assert.deepEqual(lin.linkedRefs, ['telegram:user:777']);

    const detail = await call(`/api/people/${encodeURIComponent(seeded.linRef)}`);
    assert.equal(detail.status, 200);
    assert.equal(detail.body.linkedAccounts.length, 1);
    assert.equal(detail.body.linkedAccounts[0].personRef, 'telegram:user:777');
    assert.equal(detail.body.linkedAccounts[0].direct, true);

    const unlinked = await call('/api/people/unlink', { method: 'POST', body: { refA: seeded.linRef, refB: 'telegram:user:777' } });
    assert.equal(unlinked.status, 200);
    assert.equal(unlinked.body.removed, true);
    assert.equal((await call(`/api/people/${encodeURIComponent(seeded.linRef)}`)).body.linkedAccounts.length, 0);

    // 2. Online hot backup via daemon control socket (excludes credentials.json!)
    const backupOut = join(dir, 'custom-backups');
    const backed = await call('/api/backup', { method: 'POST', body: { out: backupOut, keep: 3 } });
    assert.equal(backed.status, 200);
    assert.equal(backed.body.manifest.database.method, 'vacuum-into');
    assert.ok(existsSync(join(backed.body.backupDir, 'life.sqlite')));
    assert.equal(existsSync(join(backed.body.backupDir, 'credentials.json')), false, 'credentialsFile must never be copied into backup');
  } finally {
    controlServer.closeClients();
    await new Promise<void>(resolve => controlServer.close(() => resolve()));
    store.close();
  }
}));
