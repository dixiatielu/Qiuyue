import { qqEvent } from './helpers.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fauxAssistantMessage as answer, fauxToolCall as call, type Message } from '@earendil-works/pi-ai';
import { Store } from '../src/store.js';
import { handleControl } from '../src/control.js';
import { EmbeddingClient, SemanticRecall, adaptiveThreshold, contextBoost, fadingPenalty, memoriesInView, memoryLines, queryText } from '../src/recall.js';
import type { Embedder } from '../src/embedding.js';
import { event, fixture } from './helpers.js';
import { topics, embeddingConfig } from './embedding-helpers.js';

const updates = (messages: Message[]) => messages.flatMap(message => message.role === 'user' && typeof message.content === 'string' && message.content.startsWith('<runtime_data>')
  ? [JSON.parse(message.content.slice('<runtime_data>'.length, message.content.lastIndexOf('</runtime_data>')))] : []);

/** Each memory rests on its own source, so forgetting one leaves the others. */
const remember = (store: Store, title: string, content: string, kind: 'note' | 'experience' | 'habit' = 'note') =>
  store.writeMemory({ kind, title, content, importance: 5, sources: [event(store, `source of ${title}`).id] }, false);
const vectorRows = (store: Store) => store.db.prepare('SELECT memory_id, model FROM memory_vectors ORDER BY memory_id, chunk').all().map(row => [String(row.memory_id), String(row.model)]);
test('memories are embedded line by line, and messages without placeholders, mentions, or her names', () => {
  assert.deepEqual(memoryLines({ content: '傍晚的群聊小记：\n1. 群友们聊新番聊得很热闹，大家都在追\\n2. 太好了\r\n3. 地铁说下次带小笼包来群里分享' }), ['1. 群友们聊新番聊得很热闹，大家都在追', '3. 地铁说下次带小笼包来群里分享']);
  assert.deepEqual(memoryLines({ content: ' 短句 ' }), ['短句']);
  assert.equal(queryText('[Quoted message -42][@900] 秋月姐姐你看[face 212][face 9999][image]这个', { 212: '托腮' }, ['秋月', '秋月姐姐']), '你看 托腮 这个');
  assert.equal(queryText('[face 1][record]', {}, []), '');
});

test('what people say calls up the memory and line it is about, never development, their shared group alone, or her own messages', async () => {
  const store = new Store(':memory:'); store.bindPlatformAccount('qq_main', { platform: 'qq', accountId: String(900) });
  const song = remember(store, '日记', '晚上的小记：\n1. 练夜曲的副歌又破音了，有点烦\n2. 群友们一直在聊新番，聊得很热闹');
  const lunch = remember(store, '午饭', '地铁请大家吃小笼包，说下次还请', 'experience');
  const habit = remember(store, '习惯', '有人提到夜曲时我会多说两句', 'habit');
  const embedder = topics();
  const recall = new SemanticRecall(embeddingConfig(), store, embedder);
  const one = new SemanticRecall(embeddingConfig({ limit: 1 }), store, topics());
  try {
    recall.start(); await recall.idle();
    // Development is embedded for deliberate search, though it is supplied by scope and never called to mind.
    assert.deepEqual(new Set(vectorRows(store).map(([id]) => id)), new Set([song.id, lunch.id, habit.id]));
    assert.ok(embedder.calls.flat().includes('日记：1. 练夜曲的副歌又破音了，有点烦'));
    const asked = event(store, '秋月姐姐，昨天那首夜曲练得怎么样了');
    const mine = store.receive(qqEvent({ key: 'mine', kind: 'message', at: Date.now(), text: '小笼包真好吃', groupId: 100, actorId: 900, payload: {} }, store))!;
    const chat = event(store, '今天随便聊聊');
    await recall.idle();
    assert.ok(embedder.calls.flat().includes('，昨天那首夜曲练得怎么样了'));
    assert.ok(!embedder.calls.flat().includes('小笼包真好吃'));
    assert.deepEqual(recall.recall([asked]).map(item => [item.memory.id, item.line]), [[song.id, '1. 练夜曲的副歌又破音了，有点烦']]);
    // Every message here and both memories share group 100; only what is said brings one up.
    assert.deepEqual(recall.recall([chat, mine]), []);
    one.start(); await one.idle();
    const both = event(store, '夜曲练完去吃小笼包吧');
    await Promise.all([recall.idle(), one.idle()]);
    assert.deepEqual(new Set(recall.recall([both]).map(item => item.memory.id)), new Set([song.id, lunch.id]));
    assert.equal(one.recall([both]).length, 1);
    assert.deepEqual(one.recall([asked]), [], 'a message that arrived before it started was never embedded');
  } finally { await Promise.all([recall.stop(), one.stop()]); store.close(); }
});

test('a correction replaces what is recalled, forgetting removes vectors, a restart reuses them, and another model starts over', async () => {
  const store = new Store(':memory:'); store.bindPlatformAccount('qq_main', { platform: 'qq', accountId: String(900) });
  const song = remember(store, '日记', '练夜曲的副歌又破音了，有点烦');
  const lunch = remember(store, '午饭', '地铁请大家吃小笼包，说下次还请');
  let recall = new SemanticRecall(embeddingConfig(), store, topics());
  try {
    recall.start(); await recall.idle();
    const corrected = handleControl(store, { args: ['memory', 'correct', song.id, '练夜曲终于不破音了，开心'] }) as { id: string };
    const asked = event(store, '夜曲练得怎么样');
    await recall.idle();
    assert.deepEqual(recall.recall([asked]).map(item => item.memory.id), [corrected.id]);
    store.forget(corrected.id);
    assert.deepEqual(vectorRows(store), [[lunch.id, 'topics']]);
    assert.deepEqual(recall.recall([asked]), []);
    await recall.stop();
    const again = topics();
    recall = new SemanticRecall(embeddingConfig(), store, again); recall.start(); await recall.idle();
    assert.deepEqual(again.calls, [], 'vectors saved before a restart are reused');
    const food = event(store, '下次还吃小笼包'); await recall.idle();
    assert.deepEqual(recall.recall([food]).map(item => item.memory.id), [lunch.id]);
    assert.deepEqual(again.calls, [['下次还吃小笼包']]);
    await recall.stop();
    const other = topics('other');
    recall = new SemanticRecall(embeddingConfig({ model: 'other' }), store, other); recall.start(); await recall.idle();
    assert.deepEqual(vectorRows(store), [[lunch.id, 'other']]);
    assert.deepEqual(other.calls, [['午饭：地铁请大家吃小笼包，说下次还请']]);
  } finally { await recall.stop(); store.close(); }
});

test('an unreachable endpoint leaves thoughts without recall and logs once, and a rejected memory does not hold up the rest', async () => {
  const store = new Store(':memory:'); store.bindPlatformAccount('qq_main', { platform: 'qq', accountId: String(900) });
  let down = true;
  const embedder = topics('topics', texts => down ? new Error('connect ECONNREFUSED') : texts.some(text => text.includes('坏')) ? Object.assign(new Error('HTTP 400'), { status: 400 }) : undefined);
  const errors = () => store.logs(50).filter(log => log.kind === 'recall_error').map(log => log.data as { stage: string; memoryId?: string });
  let recall = new SemanticRecall(embeddingConfig(), store, embedder);
  try {
    recall.start(); await recall.idle();
    const first = event(store, '夜曲练得怎么样'); const second = event(store, '小笼包好吃吗');
    await recall.idle();
    assert.deepEqual(recall.recall([first, second]), []);
    assert.deepEqual(errors().map(error => error.stage), ['message']);
    // Indexing still tries, and messages wait out the pause rather than each failing again.
    const song = remember(store, '日记', '练夜曲的副歌又破音了，有点烦');
    await recall.idle();
    assert.deepEqual(errors().map(error => error.stage), ['memory', 'message']);
    assert.equal(embedder.calls.length, 2);
    await recall.stop();
    down = false;
    const bad = remember(store, '坏日记', '这一条的内容会被接口拒绝掉');
    recall = new SemanticRecall(embeddingConfig(), store, embedder); recall.start(); await recall.idle();
    assert.deepEqual(vectorRows(store).map(([id]) => id), [song.id]);
    assert.equal(errors()[0]?.memoryId, bad.id);
  } finally { await recall.stop(); store.close(); }
});

test('a deliberate search finds memories by meaning and by exact words, earlier versions on request, and words alone when the endpoint is down', async () => {
  const store = new Store(':memory:'); store.bindPlatformAccount('qq_main', { platform: 'qq', accountId: String(900) });
  let down = false;
  const base = topics('topics', () => down ? new Error('connect ECONNREFUSED') : undefined);
  // Treat "肖邦演奏" as semantically aligned with "夜曲" despite zero shared lexical tokens.
  const embedder: Embedder = {
    model: base.model,
    embed: (texts, signal) => base.embed(texts.map(text => text.replaceAll('肖邦演奏', '夜曲')), signal),
  };
  const recall = new SemanticRecall(embeddingConfig(), store, embedder);
  // Every memory here names a topic, so a query without one is unlike all of them.
  const song = remember(store, '日记', '练夜曲的副歌又破音了，有点烦');
  const habit = remember(store, '习惯', '有人提到夜曲时我会多说两句', 'habit');
  const repo = store.writeMemory({ kind: 'note', title: '仓库', content: '地铁开源了 dixiatielu 的仓库，大家顺便聊起新番', importance: 5, subjects: ['1397749594'], sources: [event(store, 'repo').id] }, false);
  try {
    recall.start(); await recall.idle();
    // Chinese word segmentation lets lexical search find segmented Chinese terms directly.
    assert.deepEqual(new Set(store.search('夜曲练习').map(memory => memory.id)), new Set([song.id, habit.id]));
    // A synonym with zero lexical overlap misses text search, while semantic search finds it with its matched line.
    assert.equal(store.search('肖邦演奏').length, 0);
    const byMeaning = await recall.search('肖邦演奏', 8);
    assert.deepEqual(new Set(byMeaning.map(memory => memory.id)), new Set([song.id, habit.id]));
    assert.equal(byMeaning.find(memory => memory.id === song.id)?.matchedLine, '练夜曲的副歌又破音了，有点烦');
    // Names and QQ numbers come from text search, with no matched line.
    for (const query of ['dixiatielu', '1397749594']) assert.deepEqual((await recall.search(query, 8)).map(memory => [memory.id, memory.matchedLine]), [[repo.id, undefined]]);
    // Found both ways ranks above what only one way finds first: song by meaning, and repo by its name, which its importance puts ahead in text search.
    const both = store.writeMemory({ kind: 'note', title: '伴奏', content: 'dixiatielu 给夜曲写了一段伴奏', importance: 2, sources: [event(store, 'accompaniment').id] }, false);
    await recall.idle();
    const fused = await recall.search('肖邦演奏 dixiatielu', 8);
    assert.equal(fused[0]?.id, both.id);
    assert.deepEqual(new Set(fused.map(memory => memory.id)), new Set([both.id, song.id, habit.id, repo.id]));
    const corrected = handleControl(store, { args: ['memory', 'correct', song.id, '练夜曲终于不破音了，开心'] }) as { id: string };
    await recall.idle();
    assert.deepEqual(new Set((await recall.search('肖邦演奏', 8)).map(memory => memory.id)), new Set([corrected.id, habit.id, both.id]));
    assert.ok((await recall.search('肖邦演奏', 8, [], true)).some(memory => memory.id === song.id));
    await assert.rejects(recall.search('肖邦演奏', 8, [], false, AbortSignal.abort()));
    down = true;
    assert.deepEqual(new Set((await recall.search('dixiatielu', 8)).map(memory => memory.id)), new Set([repo.id, both.id]));
    assert.deepEqual(await recall.search('肖邦演奏', 8), []);
    assert.equal(store.logs(10).filter(log => log.kind === 'recall_error' && (log.data as { stage: string }).stage === 'search').length, 1);
  } finally { await recall.stop(); store.close(); }
});

test('the recall tool searches by meaning when embedding is on, and records what it found as sources', async () => {
  const store = new Store(':memory:'); store.bindPlatformAccount('qq_main', { platform: 'qq', accountId: String(900) });
  const song = remember(store, '日记', '练夜曲的副歌又破音了，有点烦');
  const recall = new SemanticRecall(embeddingConfig(), store, topics());
  const f = fixture(undefined, store, recall);
  try {
    recall.start(); await recall.idle();
    const tool = f.tools.current().find(item => item.name === 'recall')!;
    assert.match(tool.description, /by meaning and by exact words/);
    assert.doesNotMatch(fixture().tools.current().find(item => item.name === 'recall')!.description, /by meaning/);
    f.brain.thought.lifeOnly = false; f.brain.thought.generation = store.settings().generation;
    const result = await tool.execute('call-1', { query: '夜曲练习' }, undefined);
    const found = JSON.parse((result.content[0] as { text: string }).text) as { id: string; matchedLine?: string }[];
    assert.deepEqual(found.map(memory => [memory.id, memory.matchedLine]), [[song.id, '练夜曲的副歌又破音了，有点烦']]);
    assert.ok(f.brain.thought.sources.has(song.id));
    // A search that found it counts as a deliberate recall, noted by ID alone.
    assert.deepEqual({ ...store.recalls(song.id), lastAt: 0 }, { spontaneous: 0, deliberate: 1, lastAt: 0 });
    assert.deepEqual(store.logs().find(log => log.kind === 'memory_recalled')?.data, { how: 'deliberate', memories: [{ id: song.id }] });
  } finally { await recall.stop(); store.close(); }
});

test('the embeddings client posts the model and texts and returns vectors in input order', async () => {
  const requests: { url: string; init: RequestInit }[] = [];
  let reply = (): Response => Response.json({ data: [{ index: 1, embedding: [0, 1] }, { index: 0, embedding: [1, 0] }] });
  const client = new EmbeddingClient({ ...embeddingConfig().embedding, baseUrl: 'https://embed.example/v1/', model: 'm', apiKeyEnv: 'TEST_EMBEDDING_KEY' }, (async (url: string, init: RequestInit) => { requests.push({ url, init }); return reply(); }) as typeof fetch);
  process.env.TEST_EMBEDDING_KEY = 'secret';
  try {
    assert.deepEqual((await client.embed(['a', 'b'])).map(vector => [...vector]), [[1, 0], [0, 1]]);
    assert.equal(requests[0]!.url, 'https://embed.example/v1/embeddings');
    assert.equal((requests[0]!.init.headers as Record<string, string>).Authorization, 'Bearer secret');
    assert.deepEqual(JSON.parse(String(requests[0]!.init.body)), { model: 'm', input: ['a', 'b'] });
    reply = () => new Response('busy', { status: 503 });
    await assert.rejects(client.embed(['a']), (error: Error & { status?: number }) => error.status === 503 && /HTTP 503/.test(error.message));
    reply = () => Response.json({ data: [{ index: 0, embedding: [1, 0] }] });
    await assert.rejects(client.embed(['a', 'b']), /invalid format/);
    reply = () => Response.json({ data: [{ index: 0, embedding: [1, 0] }, { index: 1, embedding: [1] }] });
    await assert.rejects(client.embed(['a', 'b']), /invalid format/);
  } finally { delete process.env.TEST_EMBEDDING_KEY; }
});

test('a thought sees the memories its messages call up, with the matching line, instead of everything from the same group', async () => {
  const store = new Store(':memory:'); store.bindPlatformAccount('qq_main', { platform: 'qq', accountId: String(900) });
  const song = remember(store, '日记', '晚上的小记：\n1. 练夜曲的副歌又破音了，有点烦\n2. 群友们一直在聊新番');
  remember(store, '午饭', '地铁请大家吃小笼包，说下次还请');
  const recall = new SemanticRecall(embeddingConfig(), store, topics());
  const f = fixture(undefined, store, recall);
  try {
    recall.start(); await recall.idle();
    event(store, '那首夜曲你练得怎么样了');
    await recall.idle();
    let seen: unknown;
    f.faux.setResponses([context => { seen = updates(context.messages as Message[]).at(-1)?.recalled; return answer('Remembered'); }]);
    await f.brain.run(store.claim(20)!);
    assert.deepEqual((seen as { id: string; matchedLine: string }[]).map(item => [item.id, item.matchedLine]), [[song.id, '1. 练夜曲的副歌又破音了，有点烦']]);
  } finally { await recall.stop(); store.close(); }
});

test('what comes to mind is counted once a thought, with how alike it was, and the count goes when the memory is forgotten', async () => {
  const store = new Store(':memory:'); store.bindPlatformAccount('qq_main', { platform: 'qq', accountId: String(900) });
  const song = remember(store, '日记', '练夜曲的副歌又破音了，有点烦');
  const lunch = remember(store, '午饭', '地铁请大家吃小笼包，说下次还请');
  const recall = new SemanticRecall(embeddingConfig(), store, topics());
  const f = fixture(undefined, store, recall);
  const noted = () => store.logs(50).filter(log => log.kind === 'memory_recalled').reverse().map(log => log.data as { how: string; runId?: string; memories: { id: string; similarity?: number }[] });
  try {
    recall.start(); await recall.idle();
    event(store, '那首夜曲你练得怎么样了'); await recall.idle();
    // Two model calls in one thought read the same recollection; it came to mind once.
    f.faux.setResponses([answer(call('set_activity', { activity: 'Chatting' })), answer('Done')]);
    await f.brain.run(store.claim(20)!);
    assert.equal(f.faux.state.callCount, 2);
    assert.deepEqual({ ...store.recalls(song.id), lastAt: 0 }, { spontaneous: 1, deliberate: 0, lastAt: 0 });
    assert.equal(store.recalls(lunch.id), undefined);
    assert.equal(noted().length, 1);
    assert.deepEqual(noted()[0]!.memories.map(memory => memory.id), [song.id]);
    assert.ok(noted()[0]!.memories[0]!.similarity! >= embeddingConfig().embedding.threshold && noted()[0]!.runId);
    // The next thought it comes up in counts again; a thought nothing comes up in notes nothing.
    event(store, '夜曲的副歌怎么唱'); await recall.idle();
    f.faux.setResponses([answer('Again')]); await f.brain.run(store.claim(20)!);
    event(store, '今天天气不错'); await recall.idle();
    f.faux.setResponses([answer('Quiet')]); await f.brain.run(store.claim(20)!);
    assert.equal(store.recalls(song.id)?.spontaneous, 2); assert.equal(noted().length, 2);
    // Its text was never in the trace, and its count leaves with it (ADR-0003).
    assert.doesNotMatch(JSON.stringify(noted()), /夜曲|破音/);
    store.forget(song.id);
    assert.equal(store.recalls(song.id), undefined);
    assert.equal(Number(store.db.prepare('SELECT count(*) AS n FROM memory_recalls').get()!.n), 0);
  } finally { await recall.stop(); store.close(); }
});

test('adaptive threshold rescues strong low-baseline matches, suppresses high-baseline noise, and caps spontaneous notes', async () => {
  assert.equal(adaptiveThreshold([0.4, 0.5, 0.6], 0.65), 0.65, 'small corpora use the configured baseline');
  // Low background (median 0.42, small MAD): adaptive threshold drops to the clamped floor (0.56).
  const low = adaptiveThreshold([...Array.from({ length: 24 }, (_, i) => 0.40 + (i % 5) * 0.01), 0.59], 0.65);
  assert.ok(low < 0.60 && low >= 0.56, `expected low adaptive threshold, got ${low}`);
  // High background (median 0.61, MAD ~0.03): adaptive threshold rises above baseline up to the clamped ceiling (0.68).
  const high = adaptiveThreshold([...Array.from({ length: 24 }, (_, i) => 0.56 + (i % 5) * 0.025), 0.67], 0.65);
  assert.ok(high >= 0.67 && high <= 0.681, `expected high adaptive threshold, got ${high}`);

  // Spontaneous recall caps note/fiction to 1 slot so experiences are not crowded out.
  const store = new Store(':memory:'); store.bindPlatformAccount('qq_main', { platform: 'qq', accountId: String(900) });
  const note1 = remember(store, '日记一', '练夜曲副歌又卡壳了', 'note');
  const note2 = remember(store, '日记二', '今晚继续练夜曲副歌', 'note');
  const exp = remember(store, '群聊', '群里聊起夜曲怎么唱', 'experience');
  const recall = new SemanticRecall(embeddingConfig({ limit: 3 }), store, topics());
  try {
    recall.start(); await recall.idle();
    const asked = event(store, '夜曲怎么样了');
    await recall.idle();
    const got = recall.recall([asked]).map(item => item.memory.id);
    assert.equal(got.filter(id => id === note1.id || id === note2.id).length, 1);
    assert.ok(got.includes(exp.id));
    // Deliberate search still returns both notes.
    const searched = (await recall.search('夜曲练习', 8)).map(memory => memory.id);
    assert.ok(searched.includes(note1.id) && searched.includes(note2.id) && searched.includes(exp.id));
  } finally { await recall.stop(); store.close(); }
});

test('quoted messages enrich incoming recall queries, long messages are truncated, and a rejected message does not wipe its batch', async () => {
  const store = new Store(':memory:'); store.bindPlatformAccount('qq_main', { platform: 'qq', accountId: String(900) });
  const song = remember(store, '经历', '练夜曲的副歌又破音了，有点烦', 'experience');
  const embedder = topics('topics', texts => texts.some(text => text.includes('BAD_INPUT')) ? Object.assign(new Error('HTTP 422'), { status: 422 }) : undefined);
  const recall = new SemanticRecall(embeddingConfig(), store, embedder);
  try {
    recall.start(); await recall.idle();
    const original = store.receive(qqEvent({ key: 'q-orig', kind: 'message', at: Date.now(), text: '那首夜曲怎么样了', groupId: 100, actorId: 7, payload: { message_id: 777, message_type: 'group', message: [{ type: 'text', data: { text: '那首夜曲怎么样了' } }] } }, store))!;
    const reply = store.receive(qqEvent({ key: 'q-reply', kind: 'message', at: Date.now() + 100, text: '[Quoted message 777]确实', groupId: 100, actorId: 8, payload: { message_id: 778, message_type: 'group', message: [{ type: 'reply', data: { id: '777' } }, { type: 'text', data: { text: '确实' } }] } }, store))!;
    await recall.idle();
    assert.ok(original.id);
    assert.deepEqual(recall.recall([reply]).map(item => item.memory.id), [song.id]);
    assert.ok(embedder.calls.flat().includes('那首夜曲怎么样了 确实'));

    // One 422-rejected message in a burst is isolated; the sibling message still embeds and recall is not paused.
    const bad = event(store, 'BAD_INPUT 触发422');
    const longGood = event(store, `夜曲${'啊'.repeat(1500)}`);
    await recall.idle();
    assert.deepEqual(recall.recall([bad]), []);
    assert.deepEqual(recall.recall([longGood]).map(item => item.memory.id), [song.id]);
    assert.ok(embedder.calls.flat().some(text => text.startsWith('夜曲') && text.length === 1000));
    const errs = store.logs(20).filter(log => log.kind === 'recall_error').map(log => log.data as { eventId?: string });
    assert.ok(errs.some(err => err.eventId === bad.id));
  } finally { await recall.stop(); store.close(); }
});

test('fading gradually recedes old low-importance trivia from spontaneous recall while preserving high-importance, recalled, and deliberate recall', async () => {
  const DAY = 86_400_000;
  const now = Date.now();
  // Pure helper invariants: zero within grace period, grows with age, resists high importance and recalls, strictly bounded.
  assert.equal(fadingPenalty({ importance: 1, createdAt: now - 2 * DAY, spontaneous: 0, deliberate: 0 }, now), 0);
  const oldTrivia = fadingPenalty({ importance: 1, createdAt: now - 90 * DAY, spontaneous: 0, deliberate: 0 }, now);
  const oldImportant = fadingPenalty({ importance: 9, createdAt: now - 90 * DAY, spontaneous: 0, deliberate: 0 }, now);
  const oldRecalled = fadingPenalty({ importance: 1, createdAt: now - 90 * DAY, spontaneous: 3, deliberate: 2, lastRecalledAt: now - 5 * DAY }, now);
  assert.ok(oldTrivia > 0.08 && oldTrivia <= 0.11, `expected bounded trivia penalty, got ${oldTrivia}`);
  assert.ok(oldImportant < 0.02, `expected low high-importance penalty, got ${oldImportant}`);
  assert.ok(oldRecalled < oldTrivia / 4, `expected recalled memory to resist fading, got ${oldRecalled} vs ${oldTrivia}`);

  // End-to-end: cosine similarity 0.70 against threshold 0.65 -> old trivia fades out, while important & recalled stay in view.
  const store = new Store(':memory:'); store.bindPlatformAccount('qq_main', { platform: 'qq', accountId: String(900) });
  const embedder: Embedder = {
    model: 'fading-test',
    async embed(texts) {
      return texts.map(text => {
        if (text.includes('触发词')) return Float32Array.from([1, 0, 0]);
        if (text.includes('琐事') || text.includes('重要') || text.includes('常想')) return Float32Array.from([0.70, Math.sqrt(1 - 0.70 * 0.70), 0]);
        return Float32Array.from([0, 0, 1]);
      });
    },
  };
  const cfg = embeddingConfig({ model: 'fading-test', threshold: 0.65, searchThreshold: 0.55, limit: 5 });
  const recall = new SemanticRecall(cfg, store, embedder);
  try {
    const src = event(store, '旧消息', 200);
    const trivia = store.writeMemory({ kind: 'experience', title: '琐事', content: '九十天前的一点小琐事记录', importance: 1, sources: [src.id] }, false);
    const important = store.writeMemory({ kind: 'experience', title: '重要', content: '九十天前的一次重要约定记录', importance: 9, sources: [src.id] }, false);
    const recalled = store.writeMemory({ kind: 'experience', title: '常想', content: '九十天前但经常被提起的琐事', importance: 1, sources: [src.id] }, false);
    for (const m of [trivia, important, recalled]) store.db.prepare('UPDATE memories SET created_at=? WHERE id=?').run(now - 90 * DAY, m.id);
    store.db.prepare('INSERT INTO memory_recalls(memory_id,spontaneous,deliberate,last_at) VALUES (?,?,?,?)').run(recalled.id, 4, 2, now - 2 * DAY);
    recall.start(); await recall.idle();
    // Ask from a different group/actor so contextual boost is 0.
    const query = store.receive(qqEvent({ key: 'fade-q', kind: 'message', at: now, text: '聊聊触发词吧', groupId: 100, actorId: 8, payload: {} }, store))!;
    await recall.idle();
    const got = recall.recall([query], now).map(item => item.memory.id);
    assert.ok(!got.includes(trivia.id), 'old low-importance trivia should recede from spontaneous recall');
    assert.ok(got.includes(important.id), 'old high-importance memory should resist fading');
    assert.ok(got.includes(recalled.id), 'frequently/recently recalled memory should resist fading');
    // At day 1 (before fading), the trivia WOULD have come to mind spontaneously.
    assert.ok(recall.recall([query], now - 89 * DAY).some(item => item.memory.id === trivia.id));
    // Even after fading, deliberate recall still finds the trivia reliably!
    const deliberate = (await recall.search('触发词', 8)).map(memory => memory.id);
    assert.ok(deliberate.includes(trivia.id));
  } finally { await recall.stop(); store.close(); }
});

test('contextual boost gently prioritizes shared conversation and present/linked actors without isolating groups (ADR-0001)', async () => {
  const ctx = { conversations: new Set(['qq:900:group:100']), actors: new Set(['qq:user:7', 'telegram:user:42']) };
  assert.equal(contextBoost({ conversations: [], subjects: [] }, ctx), 0);
  assert.equal(contextBoost({ conversations: ['qq:900:group:100'], subjects: [] }, ctx), 0.015);
  assert.equal(contextBoost({ conversations: [], subjects: ['telegram:user:42'] }, ctx), 0.02);
  assert.equal(contextBoost({ conversations: ['qq:900:group:100'], subjects: ['qq:user:7'] }, ctx), 0.03);

  const store = new Store(':memory:'); store.bindPlatformAccount('qq_main', { platform: 'qq', accountId: String(900) });
  store.linkPersons('qq:user:7', 'telegram:user:42');
  const embedder: Embedder = {
    model: 'ctx-test',
    async embed(texts) {
      return texts.map(text => {
        if (text.includes('咖啡')) return Float32Array.from([1, 0, 0]);
        if (text.includes('远群强相关')) return Float32Array.from([0.92, Math.sqrt(1 - 0.92 * 0.92), 0]);
        if (text.includes('同人历史')) return Float32Array.from([0.74, Math.sqrt(1 - 0.74 * 0.74), 0]);
        if (text.includes('别群相近')) return Float32Array.from([0.75, Math.sqrt(1 - 0.75 * 0.75), 0]);
        return Float32Array.from([0, 1, 0]);
      });
    },
  };
  const cfg = embeddingConfig({ model: 'ctx-test', threshold: 0.65, limit: 2 });
  const recall = new SemanticRecall(cfg, store, embedder);
  try {
    const srcOther = store.receive(qqEvent({ key: 'ctx-other', kind: 'message', at: Date.now(), text: '别群聊过', groupId: 200, actorId: 8, payload: {} }, store))!;
    const srcSame = store.receive(qqEvent({ key: 'ctx-same', kind: 'message', at: Date.now(), text: '同群聊过', groupId: 100, actorId: 7, payload: {} }, store))!;
    const shared = store.writeMemory({ kind: 'experience', title: '同人历史', content: '同人历史里提过一起喝拿铁的事', importance: 5, subjects: ['qq:user:7'], sources: [srcSame.id] }, false);
    const nearOther = store.writeMemory({ kind: 'experience', title: '别群相近', content: '别群相近的话题里提过美式', importance: 5, subjects: ['qq:user:8'], sources: [srcOther.id] }, false);
    const strongOther = store.writeMemory({ kind: 'experience', title: '远群强相关', content: '远群强相关的手冲咖啡体验记录', importance: 5, subjects: ['qq:user:8'], sources: [srcOther.id] }, false);
    const unrelated = store.writeMemory({ kind: 'experience', title: '无关', content: '完全无关的雨天散步记录', importance: 5, subjects: ['qq:user:7'], sources: [srcSame.id] }, false);
    recall.start(); await recall.idle();
    // Telegram user 42 is linked to qq:user:7; asking from another chat still boosts shared history with qq:user:7, while strongOther (0.92) still ranks #1!
    const tgAsk = store.receive({
      key: 'tg-ctx-ask', kind: 'message', at: Date.now(), text: '今天想喝咖啡',
      source: { platform: 'telegram', accountId: '900', instance: 'tg_main', conversation: 'telegram:900:private:42', conversationType: 'private', actor: 'telegram:user:42', own: false, addressed: true, attention: 'normal' },
      payload: {},
    })!;
    await recall.idle();
    const got = recall.recall([tgAsk]).map(item => item.memory.id);
    assert.deepEqual(got, [strongOther.id, shared.id], 'strong cross-group memory ranks #1, and linked-actor shared history beats nearOther (0.74+0.02 > 0.75)');
    assert.ok(!got.includes(unrelated.id) && !got.includes(nearOther.id));
  } finally { await recall.stop(); store.close(); }
});

test('short-burst message aggregation combines consecutive same-actor messages within 45s and resets across gaps, other actors, self, or completed thoughts', async () => {
  const store = new Store(':memory:'); store.bindPlatformAccount('qq_main', { platform: 'qq', accountId: String(900) });
  // Needs BOTH "昨天" and "小笼包" to exceed threshold 0.65 (each alone scores 0.50).
  const embedder: Embedder = {
    model: 'burst-test',
    async embed(texts) {
      return texts.map(text => {
        const a = text.includes('昨天') ? 1 : 0;
        const b = text.includes('小笼包') ? 1 : 0;
        const c = a || b ? 0 : 1;
        return Float32Array.from([a, b, c]);
      });
    },
  };
  const cfg = embeddingConfig({ model: 'burst-test', threshold: 0.85, limit: 3 });
  const recall = new SemanticRecall(cfg, store, embedder);
  try {
    const shop = remember(store, '小笼包', '昨天大家推荐了春熙路老字号小笼包店', 'experience');
    recall.start(); await recall.idle();
    const t0 = Date.now();
    const say = (key: string, text: string, actorId: number, at: number) =>
      store.receive(qqEvent({ key, kind: 'message', at, text, groupId: 100, actorId, payload: {} }, store))!;

    // Fragmented two-line burst within 45s: neither message alone reaches 0.85 (each is 0.707), combined reaches 1.0!
    const m1 = say('b1', '昨天那个', 7, t0);
    const m2 = say('b2', '你说的那家小笼包店', 7, t0 + 8_000);
    await recall.idle();
    assert.deepEqual(recall.recall([m1]), []);
    assert.deepEqual(recall.recall([m1, m2]).map(item => item.memory.id), [shop.id]);
    assert.deepEqual(recall.recall([m2]).map(item => item.memory.id), [shop.id]);

    // Gap > 45s does NOT aggregate.
    const m3 = say('b3', '昨天那个', 7, t0 + 100_000);
    const m4 = say('b4', '你说的那家小笼包店', 7, t0 + 150_000);
    await recall.idle();
    assert.deepEqual(recall.recall([m3, m4]), []);

    // Intervening message from another actor breaks the burst.
    const m5 = say('b5', '昨天那个', 7, t0 + 200_000);
    say('b5-other', '插句话', 8, t0 + 202_000);
    const m6 = say('b6', '你说的那家小笼包店', 7, t0 + 204_000);
    await recall.idle();
    assert.deepEqual(recall.recall([m5, m6]), []);

    // Intervening message from self breaks the burst.
    const m7 = say('b7', '昨天那个', 7, t0 + 300_000);
    say('b7-self', '怎么啦', 900, t0 + 302_000);
    const m8 = say('b8', '你说的那家小笼包店', 7, t0 + 304_000);
    await recall.idle();
    assert.deepEqual(recall.recall([m7, m8]), []);

    // Once a burst is observed/processed by a thought, the next turn starts fresh.
    const m9 = say('b9', '昨天那个', 7, t0 + 400_000);
    store.acknowledge(store.claim(20)!.batchId);
    const m10 = say('b10', '你说的那家小笼包店', 7, t0 + 403_000);
    await recall.idle();
    assert.deepEqual(recall.recall([m10]), []);
    void m9;
  } finally { await recall.stop(); store.close(); }
});

test('memoriesInView unifies cross-platform linked person impressions under one logical person budget (ADR-0001)', () => {
  const store = new Store(':memory:'); store.bindPlatformAccount('qq_main', { platform: 'qq', accountId: String(900) });
  try {
    const cfg = embeddingConfig();
    cfg.development.personChars = 25;
    cfg.development.people = 2;
    const qqMsg = store.receive(qqEvent({ key: 'link-qq', kind: 'message', at: 1000, text: 'hi from qq', groupId: 100, actorId: 7, payload: {} }, store), true)!;
    const tgMsg = store.receive({
      key: 'link-tg', kind: 'message', at: 2000, text: 'hi from tg',
      source: { platform: 'telegram', accountId: '900', instance: 'tg_main', conversation: 'telegram:900:private:42', conversationType: 'private', actor: 'telegram:user:42', own: false, addressed: true, attention: 'normal' },
      payload: {},
    }, true)!;
    const otherMsg = store.receive(qqEvent({ key: 'link-other', kind: 'message', at: 3000, text: 'hi from other', groupId: 100, actorId: 8, payload: {} }, store), true)!;

    // Link a 3-way cycle: qq:user:7 <-> telegram:user:42 <-> discord:user:99 <-> qq:user:7.
    store.linkPersons('qq:user:7', 'telegram:user:42');
    store.linkPersons('telegram:user:42', 'discord:user:99');
    store.linkPersons('discord:user:99', 'qq:user:7');

    const impQQ = store.writeMemory({ kind: 'impression', title: 'QQ印象', content: 'QQ上爱聊夜曲的老朋友', importance: 9, scope: 'person:qq:user:7', sources: [qqMsg.id] }, false);
    const impTG = store.writeMemory({ kind: 'impression', title: 'TG印象', content: 'TG上常分享摄影作品', importance: 7, scope: 'person:telegram:user:42', sources: [tgMsg.id] }, false);
    const impDC = store.writeMemory({ kind: 'impression', title: 'DC印象', content: 'Discord上经常一起打联机游戏', importance: 4, scope: 'person:discord:user:99', sources: [qqMsg.id] }, false);
    const impOther = store.writeMemory({ kind: 'impression', title: 'P8印象', content: '爱吃小笼包', importance: 6, scope: 'person:qq:user:8', sources: [otherMsg.id] }, false);

    // When telegram:user:42 speaks alone, impressions from ALL linked refs are unified and budgeted to personChars=25.
    const viewTG = memoriesInView(cfg, store, undefined, [tgMsg]);
    assert.deepEqual(viewTG.development.map(m => m.id).sort(), [impQQ.id, impTG.id].sort(), 'top two entries fit within 25 chars (11 + 10 <= 25)');
    assert.deepEqual(viewTG.listed.map(m => m.id), [impDC.id], 'overflow entry goes into impressionIndex');

    // When BOTH qq:user:7 and telegram:user:42 appear with qq:user:8, linked accounts take only ONE of development.people=2 slots (so P8 still fits) and emit no duplicates.
    const viewBoth = memoriesInView(cfg, store, undefined, [otherMsg, qqMsg, tgMsg]);
    const devIds = viewBoth.development.map(m => m.id);
    assert.equal(new Set(devIds).size, devIds.length, 'no duplicate impressions');
    assert.deepEqual(new Set(devIds), new Set([impQQ.id, impTG.id, impOther.id]));
    assert.deepEqual(viewBoth.listed.map(m => m.id), [impDC.id]);
  } finally { store.close(); }
});
