import { beginAction, createPlugins, deferred, event, fixture, makeTestAppInstance, qqEvent, textMsg } from './helpers.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fauxAssistantMessage as answer, fauxToolCall as call } from '@earendil-works/pi-ai';
import { SnowLumaActionError as SnowLumaApiError } from '../src/apps/snowluma/client.js';
import { Store, eventRef } from '../src/store.js';
import { SemanticRecall } from '../src/recall.js';
import { StickerStore } from '../src/apps/snowluma/stickers-store.js';
import { StickerRecall, stickerCooldownPenalty, stickerLines } from '../src/apps/snowluma/stickers-recall.js';
import { createSnowlumaApp } from '../src/apps/snowluma/index.js';
import { findSnowlumaAction } from '../src/apps/snowluma/catalog.js';
import { isLookup } from '../src/tools.js';
import type { Embedder } from '../src/embedding.js';
import { sanitizeToolSchema } from '../src/schema.js';
import { topics, embeddingConfig } from './embedding-helpers.js';

const stickerAction = (store: Store, kind: string, args: Record<string, unknown>, result: unknown = null) => {
  const { action } = beginAction(store, crypto.randomUUID(), kind, args, []);
  store.finishAction(action.id, 'success', result);
};
/** A sticker saved through her own actions, described if desc is given. */
const saveSticker = (store: Store, emojiId: string, desc?: string) => {
  stickerAction(store, 'add_custom_face', { file: `https://example.com/${emojiId}.gif` }, { emoji_id: emojiId });
  if (desc) stickerAction(store, 'modify_custom_face', { emoji_id: emojiId, desc });
};
const stickerRows = (store: Store) => {
  const exists = store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='sticker_vectors'").get();
  if (!exists) return [];
  return store.db.prepare('SELECT emoji_id, model, desc FROM sticker_vectors ORDER BY emoji_id, chunk').all().map(row => [String(row.emoji_id), String(row.model), String(row.desc)]);
};
const parseToolJson = (result: { content: { type: string; text?: string }[] }) => JSON.parse(result.content[0]!.text!);

test('a received image already saved as a sticker is seen as one, and saving it again says so', async () => {
  const md5 = 'FB1708EDC2A2803B6CA831085EBEAC29'; const market = 'ff862d42053a56c468834db523978ecb';
  const saved = `900_0_0_0_${md5}_0_0`; const marketSaved = '900_0_0_0_A02AC0D33A8A95F1C6E9D322F5EC0F6F_0_0';
  const f = fixture({ execute: async (kind: string, args: Record<string, unknown>) => kind === 'add_custom_face' ? { emoji_id: String(args.file).includes(market) ? marketSaved : saved } : null });
  f.brain.thought.lifeOnly = false;
  try {
    assert.equal(new StickerStore(f.store, { instanceId: 'qq_main', accountId: '900' }).savedSticker({ file: `${md5}.jpg` }), undefined);
    let adds: unknown[] = [];
    event(f.store);
    f.faux.setResponses([
      answer(call('qq_main__add_custom_face', { file: 'https://multimedia.nt.qq.com.cn/download?fileid=a&rkey=1' })),
      answer(call('qq_main__modify_custom_face', { emoji_id: saved, desc: 'Two dolls bopping, for silly joy' })),
      // The same image under another URL, as QQ signs each delivery anew.
      answer(call('qq_main__add_custom_face', { file: 'https://multimedia.nt.qq.com.cn/download?fileid=b&rkey=2' })),
      answer(call('qq_main__add_custom_face', { file: `https://gxh.vip.qq.com/club/item/parcel/item/ff/${market}/raw300.gif` })),
      context => { adds = context.messages.filter(message => message.role === 'toolResult' && message.toolName === 'qq_main__add_custom_face'); return answer('Done'); },
    ]);
    await f.brain.run(f.store.claim(10)!);
    assert.equal(adds.length, 3);
    assert.doesNotMatch(JSON.stringify(adds[0]), /alreadySaved/);
    assert.match(JSON.stringify(adds[1]), /\\"alreadySaved\\":true,\\"desc\\":\\"Two dolls bopping, for silly joy\\"/);
    assert.doesNotMatch(JSON.stringify(adds[2]), /alreadySaved/);
    // A received image is matched by the MD5 it is named by, a market face by its emoji_id.
    const prompts: string[] = [];
    const image = f.store.receive(qqEvent({ key: 'image', kind: 'message', at: Date.now(), text: '[image]', groupId: 100, actorId: 7, payload: { message: [
      { type: 'image', data: { file: `${md5.toLowerCase()}.jpg`, summary: '[动画表情]' } },
      { type: 'image', data: { file: `ff-${market}.gif`, emoji_id: market, summary: '[嘿嘿]' } },
      { type: 'image', data: { file: 'CA3BD9F231FC29304CE90BB45EB88482.jpg' } },
    ] } }, f.store))!;
    f.faux.setResponses([context => { prompts.push(JSON.stringify(context.messages.findLast(message => JSON.stringify(message).includes('New environment observations')))); return answer('Nice'); }]);
    await f.brain.run(f.store.claim(10)!);
    const ref = eventRef(image.id);
    assert.ok(prompts[0]!.includes(`${ref} 7: [image 0 [动画表情]][image 1 [嘿嘿]][image 2]`));
    assert.ok(prompts[0]!.includes(`Image 0 in ${ref} (already your saved sticker ${saved}: Two dolls bopping, for silly joy) has no readable URL`));
    assert.ok(prompts[0]!.includes(`Image 1 in ${ref} (already your saved sticker ${marketSaved}) has no readable URL`));
    assert.ok(prompts[0]!.includes(`Image 2 in ${ref} has no readable URL`));
    const deleted = beginAction(f.store, crypto.randomUUID(), 'qq_main__delete_custom_face', { emoji_id: saved }, []).action;
    f.store.finishAction(deleted.id, 'success', null);
    assert.equal(new StickerStore(f.store, { instanceId: 'qq_main', accountId: '900' }).savedSticker({ file: `${md5}.jpg` }), undefined);
    assert.equal(new StickerStore(f.store, { instanceId: 'qq_main', accountId: '900' }).savedSticker({ emoji_id: market })?.emojiId, marketSaved);
  } finally { f.store.close(); }
});

test('a sticker is described as it is saved, in the same call and batch as a send, and keeps a description it already had', async () => {
  const ids: Record<string, string> = { a: '900_0_0_0_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA_0_0', b: '900_0_0_0_BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB_0_0' };
  const calls: { kind: string; args: Record<string, unknown> }[] = [];
  let refuse = false;
  const f = fixture({ execute: async (kind: string, args: Record<string, unknown>) => {
    calls.push({ kind, args });
    if (kind === 'add_custom_face') return { emoji_id: ids[String(args.file).includes('fileid=b') ? 'b' : 'a'] };
    if (kind === 'modify_custom_face' && refuse) throw new SnowLumaApiError({ status: 'failed', retcode: 1400, data: null, wording: 'bad desc' });
    return kind === 'modify_custom_face' ? null : { message_id: -42 };
  } });
  f.brain.thought.lifeOnly = false;
  const results = (context: { messages: any[] }) =>
    context.messages
      .filter(message => message.role === 'toolResult' && message.toolName === 'qq_main__add_custom_face')
      .map(message => JSON.parse((message.content[0] as { text: string }).text) as { outcome: { status: string; result: Record<string, any> }; reused: boolean });
  try {
    assert.equal((f.tools.current().find(tool => tool.name === 'qq_main__add_custom_face')!.parameters as any).properties.desc.type, 'string');
    let seen: ReturnType<typeof results> = [];
    event(f.store);
    f.faux.setResponses([
      answer([call('qq_main__add_custom_face', { file: 'https://multimedia.nt.qq.com.cn/download?fileid=a&rkey=1', desc: '  A cat leaping, for happy moments ' }), call('qq_main__send_group_msg', { group_id: 100, message: textMsg('Saved it!') })]),
      answer('Done'),
    ]);
    await f.brain.run(f.store.claim(10)!);
    assert.deepEqual(calls.map(c => c.kind), ['add_custom_face', 'modify_custom_face', 'send_group_msg']);
    seen = results({ messages: f.brain.agent.state.messages });
    assert.deepEqual(calls[0]!.args, { file: 'https://multimedia.nt.qq.com.cn/download?fileid=a&rkey=1' });
    assert.deepEqual(calls[1]!.args, { emoji_id: ids.a, desc: 'A cat leaping, for happy moments' });
    assert.equal(seen[0]!.outcome.result.described.outcome, 'success');
    const recorded = f.store.actions().map(action => [action.kind, action.status, action.args]);
    assert.deepEqual(recorded.filter(([kind]) => kind !== 'qq_main__send_group_msg').reverse(), [['qq_main__add_custom_face', 'success', { file: 'https://multimedia.nt.qq.com.cn/download?fileid=a&rkey=1', desc: '  A cat leaping, for happy moments ' }], ['qq_main__modify_custom_face', 'success', { emoji_id: ids.a, desc: 'A cat leaping, for happy moments' }]]);
    assert.deepEqual(new StickerStore(f.store, { instanceId: 'qq_main', accountId: '900' }).savedStickers(), [{ emojiId: ids.a, desc: 'A cat leaping, for happy moments' }]);
    // Saving it again under another URL keeps the description it has; a new sticker whose description fails stays saved.
    calls.length = 0; refuse = true;
    event(f.store);
    f.faux.setResponses([
      answer([call('qq_main__add_custom_face', { file: 'https://multimedia.nt.qq.com.cn/download?fileid=a&rkey=2', desc: 'Something else' }), call('qq_main__add_custom_face', { file: 'https://multimedia.nt.qq.com.cn/download?fileid=b&rkey=3', desc: 'A dog sighing, for tired days' })]),
      // The working context carries the first thought's save too.
      context => { seen = results(context).slice(-2); return answer('Done'); },
    ]);
    await f.brain.run(f.store.claim(10)!);
    assert.deepEqual(calls.map(c => c.kind), ['add_custom_face', 'add_custom_face', 'modify_custom_face']);
    assert.deepEqual([seen[0]!.outcome.result.alreadySaved, seen[0]!.outcome.result.desc, seen[0]!.outcome.result.described], [true, 'A cat leaping, for happy moments', undefined]);
    assert.equal(seen[1]!.outcome.status, 'success');
    assert.deepEqual([seen[1]!.outcome.result.described.outcome, seen[1]!.outcome.result.described.error.wording], ['failed', 'bad desc']);
    assert.match(seen[1]!.outcome.result.described.instruction, /saved, but its description was not set/);
    assert.deepEqual(new StickerStore(f.store, { instanceId: 'qq_main', accountId: '900' }).savedStickers(), [{ emojiId: ids.a, desc: 'A cat leaping, for happy moments' }, { emojiId: ids.b, desc: '' }]);
    // Without modify_custom_face, the save takes no description.
    f.cfg.apps.qq_main!.tools = { allow: '*', deny: ['modify_custom_face'] };
    f.restart();
    const add = f.tools.current().find(tool => tool.name === 'qq_main__add_custom_face')!;
    assert.deepEqual(add.parameters, sanitizeToolSchema(findSnowlumaAction('add_custom_face').inputSchema));
  } finally { f.store.close(); }
});

test('saved stickers are embedded by what they suit, come up for what is said, follow a new description, and go when deleted', async () => {
  assert.deepEqual(stickerLines('少女捧着包子流口水，适合表达想吃小笼包'), ['适合表达想吃小笼包', '少女捧着包子流口水，适合表达想吃小笼包']);
  assert.deepEqual(stickerLines('举着对勾牌子笑，表示赞同'), ['表示赞同', '举着对勾牌子笑，表示赞同']);
  assert.deepEqual(stickerLines(' A cat leaping '), ['A cat leaping']);
  const store = new Store(':memory:'); store.bindPlatformAccount('qq_main', { platform: 'qq', accountId: String(900) });
  const food = '少女捧着包子流口水，适合表达想吃小笼包'; const rain = '少女在雨里打伞，适合表达天气不好';
  saveSticker(store, 'food', food); saveSticker(store, 'rain', rain); saveSticker(store, 'plain');
  const embedder = topics();
  const cfg = embeddingConfig(); const semantics = new SemanticRecall(cfg, store, embedder);
  const recall = new StickerRecall(cfg.embedding, new StickerStore(store, { instanceId: 'qq_main', accountId: '900' }), semantics);
  try {
    semantics.start(); recall.start(); await semantics.idle(); await recall.idle();
    // A sticker without a description says nothing to match.
    assert.deepEqual(stickerRows(store), [['food', 'topics', food], ['food', 'topics', food], ['rain', 'topics', rain], ['rain', 'topics', rain]]);
    assert.ok(embedder.calls.some(texts => texts[0] === '适合表达想吃小笼包'));
    const hungry = event(store, '好想吃小笼包'); const weather = event(store, '今天天气真差'); const chat = event(store, '随便聊聊');
    await semantics.idle(); await recall.idle();
    assert.deepEqual(recall.suggestions([hungry]).map(item => [item.emojiId, item.desc]), [['food', food]]);
    assert.deepEqual(recall.suggestions([chat]), []);
    assert.deepEqual(new Set(recall.suggestions([hungry, weather, chat]).map(item => item.emojiId)), new Set(['food', 'rain']));
    assert.deepEqual(recall.suggestions([hungry, weather], new Set(['food'])).map(item => item.emojiId), ['rain']);
    stickerAction(store, 'modify_custom_face', { emoji_id: 'food', desc: '少女看着窗外，适合表达天气转晴' });
    stickerAction(store, 'delete_custom_face', { emoji_id: 'rain' });
    await semantics.idle(); await recall.idle();
    assert.deepEqual(stickerRows(store), [['food', 'topics', '少女看着窗外，适合表达天气转晴'], ['food', 'topics', '少女看着窗外，适合表达天气转晴']]);
    assert.deepEqual(recall.suggestions([hungry]), []);
    assert.deepEqual(recall.suggestions([weather]).map(item => item.emojiId), ['food']);
  } finally { await Promise.all([recall.stop(), semantics.stop()]); store.close(); }
});

test('sticker vectors are reused after a restart, a rejected description holds up no other, and another model starts over', async () => {
  const store = new Store(':memory:'); store.bindPlatformAccount('qq_main', { platform: 'qq', accountId: String(900) });
  saveSticker(store, 'food', '少女捧着包子，适合表达想吃小笼包');
  const saved = new StickerStore(store, { instanceId: 'qq_main', accountId: '900' });
  let semantics = new SemanticRecall(embeddingConfig(), store, topics());
  let recall = new StickerRecall(embeddingConfig().embedding, saved, semantics);
  try {
    semantics.start(); recall.start(); await semantics.idle(); await recall.idle(); await Promise.all([recall.stop(), semantics.stop()]);
    saveSticker(store, 'bad', '这一张的描述坏了，适合表达天气');
    saveSticker(store, 'rain', '少女打伞，适合表达天气不好');
    const again = topics('topics', texts => texts.some(text => text.includes('坏')) ? Object.assign(new Error('HTTP 400'), { status: 400 }) : undefined);
    semantics = new SemanticRecall(embeddingConfig(), store, again); semantics.start();
    recall = new StickerRecall(embeddingConfig().embedding, saved, semantics); recall.start(); await recall.idle();
    assert.ok(again.calls.every(texts => !texts.some(text => text.includes('小笼包'))), 'vectors saved before a restart are reused');
    assert.deepEqual([...new Set(stickerRows(store).map(([id]) => id))], ['food', 'rain']);
    assert.deepEqual(store.logs(10).filter(log => log.kind === 'recall_error').map(log => (log.data as { stage: string; emojiId: string })), [{ stage: 'sticker', emojiId: 'bad', message: 'HTTP 400' }]);
    const hungry = event(store, '小笼包'); await semantics.idle(); await recall.idle();
    assert.deepEqual(recall.suggestions([hungry]).map(item => item.emojiId), ['food']);
    await Promise.all([recall.stop(), semantics.stop()]);
    semantics = new SemanticRecall(embeddingConfig({ model: 'other' }), store, topics('other')); semantics.start();
    recall = new StickerRecall(embeddingConfig().embedding, saved, semantics); recall.start(); await recall.idle();
    assert.deepEqual(new Set(stickerRows(store).map(([, model]) => model)), new Set(['other']));
  } finally { await Promise.all([recall.stop(), semantics.stop()]); store.close(); }
});

test('an observation brings the saved stickers that fit what was said, and none when nothing fits', async () => {
  const store = new Store(':memory:'); store.bindPlatformAccount('qq_main', { platform: 'qq', accountId: String(900) });
  saveSticker(store, '900_0_0_0_F00D_0_0', '少女捧着包子流口水，适合表达想吃小笼包');
  const recall = new SemanticRecall(embeddingConfig(), store, topics());
  const f = fixture(undefined, store, recall);
  const prompts: string[] = [];
  const observe = () => f.faux.setResponses([context => { prompts.push(JSON.stringify(context.messages.findLast(message => JSON.stringify(message).includes('New environment observations')))); return answer(''); }]);
  try {
    recall.start(); await f.plugins.start(); await recall.idle(); await f.plugins.idle();
    event(store, '好想吃小笼包'); await recall.idle();
    // Wait briefly for StickerRecall's background index pass
    await new Promise(resolve => setTimeout(resolve, 40));
    observe(); await f.brain.run(store.claim(20)!);
    assert.match(prompts[0]!, /Saved stickers of yours whose descriptions fit what was just said, in case you want to send one with qq_main__send_custom_face/);
    assert.ok(prompts[0]!.includes('900_0_0_0_F00D_0_0'));
    event(store, '随便聊聊'); await recall.idle();
    observe(); await f.brain.run(store.claim(20)!);
    assert.doesNotMatch(prompts[1]!, /Saved stickers of yours/);
  } finally { await Promise.all([f.plugins.stop(), recall.stop()]); store.close(); }
});

test('disabling sticker enhancement restores native tools and blocks a held enhanced tool', async () => {
  const f = fixture({ execute: async () => ({ emoji_id: 'saved' }) });
  f.brain.thought.lifeOnly = false;
  const current = (name: string) => f.tools.current().find(tool => tool.name === `qq_main__${name}`)!;
  try {
    const enhanced = current('add_custom_face');
    assert.ok('desc' in (enhanced.parameters as any).properties);
    const prevHost = f.plugins;
    const features = (f.cfg.apps.qq_main!.settings.features ?? {}) as Record<string, unknown>;
    f.cfg.apps.qq_main!.settings.features = { ...features, stickers: false };
    await prevHost.stop();
    f.restart();
    f.brain.thought.lifeOnly = false;
    assert.deepEqual(current('add_custom_face').parameters, sanitizeToolSchema(findSnowlumaAction('add_custom_face').inputSchema));
    assert.doesNotMatch(current('add_custom_face').description, /alreadySaved|Pass desc/);
    await assert.rejects(enhanced.execute('held', { file: 'a', desc: 'a cat' }), /shutting down|stopped|disabled|inactive/i);
    assert.equal(f.store.actions().filter(a => a.status === 'success').length, 0);
    const saved = parseToolJson(await current('add_custom_face').execute('native', { file: 'a' }));
    assert.equal(saved.outcome.result.alreadySaved, undefined);
    assert.equal(saved.outcome.result.described, undefined);
    await current('modify_custom_face').execute('describe', { emoji_id: 'saved', desc: 'a cat' });
    await current('send_custom_face').execute('send', { emoji_id: 'saved', group_id: 100 });
    assert.equal(f.store.actions().filter(a => a.status === 'success').length, 3);
    f.cfg.apps.qq_main!.settings.features = { ...features, stickers: true };
    f.restart();
    assert.ok('desc' in (current('add_custom_face').parameters as any).properties);
  } finally { f.store.close(); }
});

test('an enhanced save rechecks description permission without leaking desc to the native request', async () => {
  const f = fixture(); f.brain.thought.lifeOnly = false;
  try {
    f.cfg.apps.qq_main!.tools = { allow: '*', deny: ['modify_custom_face'] };
    f.restart();
    f.brain.thought.lifeOnly = false;
    const result = parseToolJson(await f.tools.current().find(tool => tool.name === 'qq_main__add_custom_face')!.execute('held', { file: 'a', desc: 'a cat' }));
    assert.equal(result.outcome.status, 'failed');
    assert.match(String(result.outcome.result?.message ?? ''), /not enabled describing/);
    assert.equal(f.sent.length, 0);
  } finally { f.store.close(); }
});

test('an uncertain description leaves the save standing and is never blindly repeated', async () => {
  const calls: string[] = [];
  const f = fixture({ execute: async name => { calls.push(name); if (name === 'modify_custom_face') throw new Error('receipt lost'); return { emoji_id: 'saved' }; } });
  f.brain.thought.lifeOnly = false;
  f.brain.thought.triggers = new Set([event(f.store, 'Save a cat').id]);
  const save = () => f.tools.current().find(tool => tool.name === 'qq_main__add_custom_face')!.execute('save', { file: 'a', desc: 'a cat' });
  try {
    const first = parseToolJson(await save());
    assert.equal(first.outcome.status, 'success'); assert.equal(first.outcome.result.described.outcome, 'unknown');
    const again = parseToolJson(await save());
    assert.equal(again.reused, true); assert.equal(again.outcome.result.described.outcome, 'unknown');
    assert.deepEqual(calls, ['add_custom_face', 'modify_custom_face']);
    assert.deepEqual(f.store.actions().map(action => [action.kind, action.status]).sort(), [['qq_main__add_custom_face', 'success'], ['qq_main__modify_custom_face', 'unknown']]);
  } finally { f.store.close(); }
});

test('describing shares the core action budget and its exhaustion does not undo a save', async () => {
  const f = fixture({ execute: async () => ({ emoji_id: 'saved' }) });
  f.brain.thought.lifeOnly = false; f.cfg.limits.actionsPerHour = 1;
  f.restart();
  f.brain.thought.lifeOnly = false;
  try {
    const result = parseToolJson(await f.tools.current().find(tool => tool.name === 'qq_main__add_custom_face')!.execute('save', { file: 'a', desc: 'a cat' }));
    assert.equal(result.outcome.status, 'success'); assert.equal(result.outcome.result.described.outcome, 'failed');
    assert.match(result.outcome.result.described.error.message, /rate limit/);
    assert.deepEqual(new StickerStore(f.store, { instanceId: 'qq_main', accountId: '900' }).savedStickers(), [{ emojiId: 'saved', desc: '' }]);
    assert.equal(f.store.actions().length, 1);
  } finally { f.store.close(); }
});

test('sticker recommendations reuse message vectors, are shown once per thought, and never enter a review', async () => {
  const cfg = embeddingConfig(); const store = new Store(':memory:'); store.bindPlatformAccount('qq_main', { platform: 'qq', accountId: String(900) });
  saveSticker(store, 'food', '少女捧着包子，适合表达想吃小笼包');
  const embedder = topics(); const semantics = new SemanticRecall(cfg, store, embedder);
  const host = createPlugins(cfg, store, { execute: async () => ({}) }, semantics);
  const thought = { generation: 0, sources: new Set<string>(), triggers: new Set<string>(), lifeOnly: false };
  try {
    semantics.start(); await host.start(); await semantics.idle();
    await new Promise(resolve => setTimeout(resolve, 40));
    const hungry = event(store, '我好想吃小笼包呀'); await semantics.idle();
    assert.equal(embedder.calls.flat().filter(text => text === hungry.text).length, 1);
    assert.equal(host.observation([hungry], { ...thought, reviewing: true }).length, 0);
    assert.equal(host.observation([hungry], thought).length, 1);
    assert.equal(embedder.calls.flat().filter(text => text === hungry.text).length, 1);
  } finally { await Promise.all([host.stop(), semantics.stop()]); store.close(); }
});

test('turning off the plugin stops collection indexing while memory recall continues', async () => {
  const cfg = embeddingConfig(); const store = new Store(':memory:'); store.bindPlatformAccount('qq_main', { platform: 'qq', accountId: String(900) });
  saveSticker(store, 'food', '少女捧着包子，适合表达想吃小笼包');
  const source = event(store, '小笼包话题');
  const memory = store.writeMemory({ kind: 'note', title: '午饭', content: '昨天一起吃小笼包，非常开心', importance: 4, sources: [source.id] }, false);
  const embedder = topics(); const semantics = new SemanticRecall(cfg, store, embedder);
  const f = fixture(undefined, store, semantics, (s, c, { social, host }) => {
    const features = (c.apps.qq_main!.settings.features ?? {}) as Record<string, unknown>;
    return [
      makeTestAppInstance(
        createSnowlumaApp({ store: s, social, semantics, embedding: c.embedding }),
        { instanceId: 'qq_main', account: { platform: 'qq', accountId: '900' }, settings: { ...c.apps.qq_main!.settings, features: { ...features, stickers: false } }, store: s, host },
      ),
    ];
  });
  try {
    semantics.start(); await f.plugins.start(); await semantics.idle();
    assert.deepEqual(stickerRows(store), []);
    assert.ok(!embedder.calls.flat().some(text => text.includes('少女')));
    const hungry = event(store, '好想吃小笼包'); await semantics.idle();
    assert.deepEqual(semantics.recall([hungry]).map(item => item.memory.id), [memory.id]);
    assert.deepEqual(f.plugins.observation([hungry], f.brain.thought), []);
  } finally { await Promise.all([f.plugins.stop(), semantics.stop()]); store.close(); }
});

test('a description changed while embedding was under way never stores the old vectors, and shutdown settles it', async () => {
  const cfg = embeddingConfig(); const store = new Store(':memory:'); store.bindPlatformAccount('qq_main', { platform: 'qq', accountId: String(900) });
  const saved = new StickerStore(store, { instanceId: 'qq_main', accountId: '900' }); saveSticker(store, 'food', '少女捧着包子，适合表达想吃小笼包');
  const entered = deferred(); const release = deferred();
  const embedder = topics(); const original = embedder.embed;
  let first = true;
  embedder.embed = async (texts, signal) => {
    if (first) { first = false; entered.resolve(); await release.promise; }
    signal?.throwIfAborted(); return original(texts, signal);
  };
  const semantics = new SemanticRecall(cfg, store, embedder);
  const recommendations = new StickerRecall(cfg.embedding, saved, semantics);
  try {
    semantics.start(); recommendations.start(); await entered.promise;
    stickerAction(store, 'modify_custom_face', { emoji_id: 'food', desc: '少女打伞，适合表达天气不好' });
    release.resolve(); await recommendations.idle();
    assert.ok(stickerRows(store).every(([, , desc]) => desc === '少女打伞，适合表达天气不好'));
    await recommendations.stop();
    stickerAction(store, 'modify_custom_face', { emoji_id: 'food', desc: '少女捧着包子，适合表达想吃小笼包' });
    await recommendations.idle();
    assert.ok(stickerRows(store).every(([, , desc]) => desc === '少女打伞，适合表达天气不好'));
  } finally { release.resolve(); await Promise.all([recommendations.stop(), semantics.stop()]); store.close(); }
});

test('search_stickers is read-only and review-allowed, fuses semantic and lexical matches, falls back on outage, and hides when disabled', async () => {
  const store = new Store(':memory:'); store.bindPlatformAccount('qq_main', { platform: 'qq', accountId: String(900) });
  saveSticker(store, 'food', '少女捧着包子流口水，适合表达想吃小笼包');
  saveSticker(store, 'rain', '少女在雨里打伞，适合表达天气不好');
  saveSticker(store, 'joy', '小猫欢呼跳跃，适合表达开心');
  let down = false;
  const base = topics('topics', () => down ? new Error('connect ECONNREFUSED') : undefined);
  // Treat "馋嘴" as semantically aligned with "小笼包" even without lexical overlap.
  const embedder: Embedder = {
    model: base.model,
    embed: (texts, signal) => base.embed(texts.map(text => text.replaceAll('馋嘴', '小笼包')), signal),
  };
  const semantics = new SemanticRecall(embeddingConfig(), store, embedder);
  const f = fixture(undefined, store, semantics);
  f.brain.thought.lifeOnly = false;
  f.reviewer.thought.lifeOnly = false;
  const runSearch = async (args: Record<string, unknown>, review = false) => {
    const tool = (review ? f.reviewTools : f.tools).current().find(item => item.name === 'qq_main__search_stickers')!;
    assert.ok(tool, 'qq_main__search_stickers must be registered');
    const res = await tool.execute('s', args);
    return JSON.parse((res.content[0] as { text: string }).text) as { items: { emoji_id: string; desc: string; similarity?: number }[]; total: number; retrieval: string; semanticUnavailable?: boolean };
  };
  try {
    semantics.start(); await f.plugins.start(); await semantics.idle();
    await new Promise(resolve => setTimeout(resolve, 40));
    // Read-only lookup and review-allowed.
    assert.ok(isLookup(f.tools, 'qq_main__search_stickers'));
    assert.ok(f.reviewTools.current().some(item => item.name === 'qq_main__search_stickers'));
    assert.match(f.tools.current().find(item => item.name === 'qq_main__search_stickers')!.description, /qq_main__send_custom_face/);

    // Semantic match without lexical overlap (in review context too).
    const byMeaning = await runSearch({ query: '馋嘴' }, true);
    assert.equal(byMeaning.retrieval, 'hybrid');
    assert.equal(byMeaning.items[0]?.emoji_id, 'food');
    assert.ok((byMeaning.items[0]?.similarity ?? 0) >= 0.65);

    // Keyword match via Chinese segmentation.
    const byWords = await runSearch({ query: '小猫开心' });
    assert.equal(byWords.items[0]?.emoji_id, 'joy');

    // Empty query browses saved collection most-recent-first, respecting limit.
    const browse = await runSearch({ limit: 2 });
    assert.equal(browse.retrieval, 'recent');
    assert.equal(browse.total, 3);
    assert.deepEqual(browse.items.map(i => i.emoji_id), ['joy', 'rain']);

    // Embedding outage falls back gracefully to keyword search.
    down = true;
    const fallback = await runSearch({ query: '打伞天气' });
    assert.equal(fallback.retrieval, 'keywords');
    assert.equal(fallback.semanticUnavailable, true);
    assert.equal(fallback.items[0]?.emoji_id, 'rain');

    // Deleted stickers never appear, and no external action was created by read-only search.
    const actionsBefore = store.actions().length;
    stickerAction(store, 'delete_custom_face', { emoji_id: 'rain' });
    assert.equal((await runSearch({ query: '打伞' })).total, 0);
    assert.equal(store.actions().length, actionsBefore + 1);

    // Disabling qq-stickers hides the tool from main and review.
    const features = (f.cfg.apps.qq_main!.settings.features ?? {}) as Record<string, unknown>;
    f.cfg.apps.qq_main!.settings.features = { ...features, stickers: false };
    f.restart();
    assert.ok(!f.tools.current().some(item => item.name === 'qq_main__search_stickers'));
    assert.ok(!f.reviewTools.current().some(item => item.name === 'qq_main__search_stickers'));
  } finally { await Promise.all([f.plugins.stop(), semantics.stop()]); store.close(); }
});

test('sticker suggestions apply adaptive MAD threshold on large collections and recent-usage cooldown/demotion', async () => {
  const MIN = 60_000;
  const now = Date.now();
  assert.equal(stickerCooldownPenalty(undefined, now), 0);
  assert.equal(stickerCooldownPenalty({ count: 1, lastAt: now - 2 * MIN }, now), 'suppress');
  const midOnce = stickerCooldownPenalty({ count: 1, lastAt: now - 25 * MIN }, now);
  const midRepeated = stickerCooldownPenalty({ count: 3, lastAt: now - 25 * MIN }, now);
  assert.ok(typeof midOnce === 'number' && midOnce > 0.04 && typeof midRepeated === 'number' && midRepeated > midOnce);
  assert.equal(stickerCooldownPenalty({ count: 5, lastAt: now - 65 * MIN }, now), 0);

  // Build 22 described stickers: 20 low-background (sim 0.40..0.44) + 2 target matches (sim 0.60, below baseline 0.65 -> rescued by adaptive threshold!).
  const store = new Store(':memory:'); store.bindPlatformAccount('qq_main', { platform: 'qq', accountId: String(900) });
  const embedder: Embedder = {
    model: 'sticker-adaptive',
    async embed(texts) {
      return texts.map(text => {
        if (text.includes('触发心情')) return Float32Array.from([1, 0, 0]);
        if (text.includes('目标甲')) return Float32Array.from([0.61, Math.sqrt(1 - 0.61 * 0.61), 0]);
        if (text.includes('目标乙')) return Float32Array.from([0.59, Math.sqrt(1 - 0.59 * 0.59), 0]);
        const idx = Number(/背景(\d+)/.exec(text)?.[1] ?? 0);
        const sim = 0.40 + (idx % 5) * 0.01;
        return Float32Array.from([sim, Math.sqrt(1 - sim * sim), 0]);
      });
    },
  };
  for (let i = 0; i < 20; i++) saveSticker(store, `bg-${i}`, `背景${i}普通表情`);
  saveSticker(store, 'target-a', '目标甲表情');
  saveSticker(store, 'target-b', '目标乙表情');
  const cfg = embeddingConfig({ model: 'sticker-adaptive', stickerThreshold: 0.65, stickerLimit: 2 });
  const semantics = new SemanticRecall(cfg, store, embedder);
  const saved = new StickerStore(store, { instanceId: 'qq_main', accountId: '900' });
  const recall = new StickerRecall(cfg.embedding, saved, semantics);
  try {
    semantics.start(); recall.start(); await semantics.idle(); await recall.idle();
    const msg = event(store, '今天这个触发心情太真实了');
    await semantics.idle();
    // Adaptive MAD threshold rescues both target-a (0.61) and target-b (0.59) over the 0.40-0.44 background, ranking target-a first.
    assert.deepEqual(recall.suggestions([msg], new Set(), now).map(item => item.emojiId), ['target-a', 'target-b']);

    // Failed/unknown sends do NOT trigger cooldown.
    const failed = beginAction(store, 'fail-send', 'send_custom_face', { group_id: 100, emoji_id: 'target-a' }, []).action;
    store.finishAction(failed.id, 'failed', { error: 'network' });
    assert.deepEqual(recall.suggestions([msg], new Set(), now).map(item => item.emojiId), ['target-a', 'target-b']);

    // Successful send puts target-a into immediate hard cooldown (10 min): suppressed in suggestions, still searchable via search().
    const sent = beginAction(store, 'ok-send', 'send_custom_face', { group_id: 100, emoji_id: 'target-a' }, []).action;
    store.finishAction(sent.id, 'success', { message_id: 1 });
    store.db.prepare('UPDATE actions SET created_at=? WHERE id=?').run(now - 3 * MIN, sent.id);
    assert.deepEqual(recall.suggestions([msg], new Set(), now).map(item => item.emojiId), ['target-b']);
    assert.ok((await recall.search('目标甲')).items.some(item => item.emoji_id === 'target-a'));

    // At 25 min ago (soft demotion): target-a gets penalized (~0.056) and drops below target-b / threshold, so target-b still leads.
    store.db.prepare('UPDATE actions SET created_at=? WHERE id=?').run(now - 25 * MIN, sent.id);
    assert.equal(recall.suggestions([msg], new Set(), now)[0]?.emojiId, 'target-b');

    // Past 60 min cooldown: target-a returns to #1 cleanly.
    store.db.prepare('UPDATE actions SET created_at=? WHERE id=?').run(now - 65 * MIN, sent.id);
    assert.deepEqual(recall.suggestions([msg], new Set(), now).map(item => item.emojiId), ['target-a', 'target-b']);
  } finally { await Promise.all([recall.stop(), semantics.stop()]); store.close(); }
});
