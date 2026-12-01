import { beginAction } from './helpers.js';
import { qqEvent } from './helpers.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import type { Brain } from '../src/brain.js';
import { LifeRuntime, freeTimeDue } from '../src/runtime.js';
import { Store } from '../src/store.js';
import { config, deferred, event } from './helpers.js';

for (const deadline of [null, 50]) {
  test(`run deadline ${deadline === null ? 'is unlimited and still permits pause' : 'aborts at the configured time'}`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const cfg = config(); cfg.limits.runTimeoutMs = deadline;
    const store = new Store(':memory:'); const release = deferred(); let aborts = 0;
    const brain: Brain = {
      streaming: true, thought: { generation: 0, sources: new Set(), triggers: new Set(), lifeOnly: false },
      run: async () => { await release.promise; }, review: async () => {}, steer: async () => false, consolidate: async () => {}, abort: () => { aborts++; },
    };
    const runtime = new LifeRuntime(cfg, store, brain);
    try {
      event(store); runtime.start();
      if (deadline === null) {
        t.mock.timers.tick(120001); assert.equal(aborts, 0);
        runtime.control('pause'); assert.equal(aborts, 1);
      } else {
        t.mock.timers.tick(deadline - 1); assert.equal(aborts, 0);
        t.mock.timers.tick(1); assert.equal(aborts, 1);
      }
      release.resolve(); await runtime.idle();
      assert.equal(store.pending(), 1);
    } finally { release.resolve(); await runtime.stop(); store.close(); }
  });
}

test('a failed whole run releases its observations and waits thirty seconds before retrying', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const cfg = config(); const store = new Store(':memory:'); let calls = 0;
  const brain: Brain = {
    streaming: true, thought: { generation: 0, sources: new Set(), triggers: new Set(), lifeOnly: false },
    run: async observation => {
      if (++calls === 1) throw new Error('Model request failed');
      store.acknowledge(observation.batchId);
    },
    review: async () => {}, steer: async () => false, consolidate: async () => {}, abort: () => {},
  };
  const runtime = new LifeRuntime(cfg, store, brain);
  try {
    event(store); runtime.start(); await runtime.idle();
    assert.equal(calls, 1); assert.equal(store.pending(), 1);
    assert.ok(store.logs().some(log => log.kind === 'thought_error'));
    t.mock.timers.tick(29999); await runtime.tick(); await runtime.idle(); assert.equal(calls, 1);
    t.mock.timers.tick(1); await runtime.tick(); await runtime.idle();
    assert.equal(calls, 2); assert.equal(store.pending(), 0); assert.equal(store.processedCount(), 1);
  } finally { await runtime.stop(); store.close(); }
});

const flush = () => new Promise(resolve => setImmediate(resolve));
const thought = () => ({ generation: 0, sources: new Set<string>(), triggers: new Set<string>(), lifeOnly: false });

test('maintenance waits for the thought and parallel review, saves arrivals, and prevents new dispatch until commit', async () => {
  const cfg = config(); cfg.memory.reflectionEveryEvents = 1;
  const store = new Store(':memory:');
  const thinking = deferred(), reviewing = deferred(), commit = deferred();
  let thoughts = 0, reviews = 0, applying = false;
  const brain: Brain = {
    streaming: true, thought: thought(),
    run: async observation => { thoughts++; await thinking.promise; store.acknowledge(observation.batchId); },
    review: async () => {}, steer: async () => false, consolidate: async () => {}, abort: () => {},
  };
  const reviewer: Brain = { ...brain, review: async () => { reviews++; await reviewing.promise; } };
  const runtime = new LifeRuntime(cfg, store, brain, reviewer);
  try {
    for (let i = 0; i < 3; i++) event(store);
    store.acknowledge(store.claim(10)!.batchId);
    event(store); runtime.start(); assert.equal(thoughts, 1); assert.equal(reviews, 1);
    const maintenance = runtime.maintain(new AbortController().signal, async () => { applying = true; await commit.promise; });
    const received = event(store, 'During maintenance');
    thinking.resolve(); await flush(); assert.equal(applying, false, 'the parallel review still owns old bindings');
    await runtime.tick(); assert.equal(thoughts, 1); assert.ok(store.event(received.id));
    reviewing.resolve(); await flush(); assert.equal(applying, true);
    await runtime.tick(); assert.equal(thoughts, 1, 'dispatch stays closed while the change is committed');
    commit.resolve(); await maintenance; await runtime.idle(); assert.equal(thoughts, 2);
  } finally { thinking.resolve(); reviewing.resolve(); commit.resolve(); await runtime.stop(); store.close(); }
});

test('a burst starts one thought after the environment goes quiet, and a busy environment after maxDelayMs', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const cfg = config(); cfg.limits.debounceMs = 1000; cfg.limits.maxDelayMs = 3000;
  const store = new Store(':memory:'); const runs: string[][] = [];
  const brain: Brain = {
    streaming: true, thought: thought(),
    run: async observation => { runs.push(observation.events.map(item => item.text)); store.acknowledge(observation.batchId); },
    review: async () => {}, steer: async () => false, consolidate: async () => {}, abort: () => {},
  };
  const runtime = new LifeRuntime(cfg, store, brain);
  const step = async (ms: number) => { t.mock.timers.tick(ms); await runtime.tick(); await flush(); };
  try {
    runtime.start(); await flush();
    event(store, 'One'); await step(0);
    await step(600); event(store, 'Two'); await step(0);
    await step(999); assert.deepEqual(runs, []);
    await step(1); assert.deepEqual(runs, [['One', 'Two']]);
    for (let index = 0; index < 4; index++) { event(store, `Busy ${index}`); await step(800); }
    assert.deepEqual(runs.at(-1), ['Busy 0', 'Busy 1', 'Busy 2', 'Busy 3']);
    const dispatched = store.logs().reverse().filter(log => log.kind === 'observation_dispatched').map(log => log.data as { mode: string; waitedMs: number });
    assert.deepEqual(dispatched.map(item => [item.mode, item.waitedMs]), [['run', 1600], ['run', 3200]]);
  } finally { await runtime.stop(); store.close(); }
});

test('ambient events ride along with other events and never start or steer a thought alone before ambientDelayMs', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const cfg = config(); const store = new Store(':memory:'); const release = deferred();
  const runs: string[][] = []; const steers: string[][] = [];
  const kinds = (events: { kind: string }[]) => events.map(item => item.kind);
  const brain: Brain = {
    streaming: true, thought: thought(),
    run: async observation => { runs.push(kinds(observation.events)); await release.promise; store.acknowledge(observation.batchId); },
    review: async () => {}, steer: async observation => { steers.push(kinds(observation.events)); store.acknowledge(observation.batchId); return true; },
    consolidate: async () => {}, abort: () => {},
  };
  const typing = () => store.receive(qqEvent({ key: crypto.randomUUID(), kind: 'notice:notify:input_status', at: Date.now(), actorId: 7, text: 'notify', payload: { status_text: 'typing' } }, store))!;
  const runtime = new LifeRuntime(cfg, store, brain);
  const step = async (ms: number) => { t.mock.timers.tick(ms); await runtime.tick(); await flush(); };
  try {
    runtime.start(); await flush();
    typing(); await step(cfg.limits.ambientDelayMs - 1); assert.deepEqual(runs, []);
    event(store, 'The message that was being typed'); await step(0);
    assert.deepEqual(runs, [['notice:notify:input_status', 'message']]);
    store.receive(qqEvent({ key: crypto.randomUUID(), kind: 'notice:group_msg_emoji_like:add', at: Date.now(), groupId: 100, actorId: 8, text: 'group_msg_emoji_like', payload: {} }, store));
    typing(); await step(0); assert.deepEqual(steers, []);
    event(store, 'Follow-up'); await step(0);
    assert.deepEqual(steers, [['notice:group_msg_emoji_like:add', 'notice:notify:input_status', 'message']]);
    typing(); release.resolve(); await runtime.idle();
    await step(cfg.limits.ambientDelayMs - 1); assert.equal(runs.length, 1);
    await step(1); assert.deepEqual(runs.at(-1), ['notice:notify:input_status']);
    assert.equal(store.pending(), 0);
  } finally { release.resolve(); await runtime.stop(); store.close(); }
});

test('idle consolidation runs beside new thoughts and is not restarted while still running', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const cfg = config(); cfg.compaction.idleAfterMs = 1000;
  const store = new Store(':memory:'); let consolidations = 0; let runs = 0; let aborts = 0;
  let stopConsolidation = () => {}; let finishConsolidation = () => {};
  const brain: Brain = {
    streaming: true, thought: thought(),
    run: async observation => { runs++; store.acknowledge(observation.batchId); },
    review: async () => {}, steer: async () => false,
    consolidate: () => { consolidations++; return new Promise<void>((resolve, reject) => { finishConsolidation = resolve; stopConsolidation = () => reject(new Error('Yielded to a new event')); }); },
    abort: () => { aborts++; stopConsolidation(); },
  };
  const runtime = new LifeRuntime(cfg, store, brain);
  const step = async (ms: number) => { t.mock.timers.tick(ms); await runtime.tick(); await flush(); };
  try {
    runtime.start(); await flush(); assert.equal(consolidations, 1);
    event(store, 'Message during consolidation'); await step(0);
    assert.equal(runs, 1); assert.equal(aborts, 0);
    await step(5000); assert.equal(consolidations, 1);
    finishConsolidation(); await flush(); await step(0); assert.equal(consolidations, 2);
    finishConsolidation(); await flush(); await step(5000); assert.equal(consolidations, 2);
  } finally { await runtime.stop(); store.close(); }
});

test('maintenance drains background compaction before changing bindings while received messages remain pending', async () => {
  const cfg = config(); const store = new Store(':memory:'); const release = deferred();
  let started = false; let applied = false; let runs = 0;
  const brain: Brain = {
    streaming: true, thought: thought(),
    run: async observation => { runs++; store.acknowledge(observation.batchId); }, review: async () => {}, steer: async () => false,
    consolidate: async () => { started = true; await release.promise; }, abort: () => release.resolve(),
  };
  const runtime = new LifeRuntime(cfg, store, brain);
  try {
    runtime.start(); await flush(); assert.equal(started, true);
    const maintenance = runtime.maintain(new AbortController().signal, async () => { applied = true; });
    const incoming = event(store, 'During background maintenance'); await runtime.tick(); await flush();
    assert.equal(applied, false); assert.equal(runs, 0); assert.equal(store.event(incoming.id)?.status, 'pending');
    release.resolve(); await maintenance; await runtime.idle();
    assert.equal(applied, true); assert.equal(runs, 1);
  } finally { release.resolve(); await runtime.stop(); store.close(); }
});

test('pause cancels background compaction even when no foreground thought is running', async () => {
  const cfg = config(); const store = new Store(':memory:'); const release = deferred(); let aborts = 0;
  const brain: Brain = {
    streaming: false, thought: thought(), run: async () => { assert.fail('paused events must not start a thought'); }, review: async () => {}, steer: async () => false,
    consolidate: () => release.promise, abort: () => { aborts++; release.resolve(); },
  };
  const runtime = new LifeRuntime(cfg, store, brain);
  try {
    runtime.start(); await flush(); runtime.control('pause'); await runtime.idle();
    assert.equal(aborts, 1);
    event(store, 'While paused'); await runtime.tick();
    assert.equal(store.pending(), 1);
  } finally { release.resolve(); await runtime.stop(); store.close(); }
});

test('a quiet stretch, its length drawn afresh each time, offers free time when nothing runs and no other life wake is near', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-10-30T02:00:00Z') });
  const cfg = config(); cfg.life.freeTime = { enabled: true, quietMinMs: 600_000, quietMaxMs: 1_200_000, gapMs: 3_600_000, perDay: 2 };
  const store = new Store(':memory:', true); const runs: Record<string, unknown>[][] = []; const draws = [0.5, 0];
  const brain: Brain = {
    streaming: true, thought: thought(),
    run: async observation => { runs.push(observation.events.map(item => item.payload)); store.acknowledge(observation.batchId); },
    review: async () => {}, steer: async () => false, consolidate: async () => {}, abort: () => {},
  };
  const runtime = new LifeRuntime(cfg, store, brain, undefined, () => draws.shift() ?? 0);
  const step = async (ms: number) => { t.mock.timers.tick(ms); await runtime.tick(); await flush(); };
  const offered = () => runs.filter(events => events.some(payload => payload.freeTime)).length;
  const minute = 60_000;
  try {
    store.schedule('Evening practice', 'life', Date.now() + 48 * 3_600_000);
    event(store, 'Hello'); runtime.start(); await flush(); assert.equal(runs.length, 1);
    // The first stretch drew 15 minutes; a reaction does not break it.
    store.receive(qqEvent({ key: 'reaction', kind: 'notice:group_msg_emoji_like:add', at: Date.now(), groupId: 100, actorId: 8, text: 'group_msg_emoji_like', payload: {} }, store));
    await step(14 * minute); assert.equal(offered(), 0);
    await step(minute); assert.equal(offered(), 1);
    assert.deepEqual(runs.at(-1), [{ wakeKind: 'life', freeTime: true }]);
    // Another comes only a gap away from the last life wake, and no more than perDay.
    await step(59 * minute); assert.equal(offered(), 1);
    await step(minute); assert.equal(offered(), 2);
    await step(3 * 60 * minute); assert.equal(offered(), 2);
    // A day later a new stretch draws anew, here its shortest, and keeps clear of a planned wake coming soon.
    t.mock.timers.tick(21 * 60 * minute); event(store, 'Morning'); await step(0);
    await step(10 * minute); assert.equal(offered(), 3);
    store.schedule('Lunch', 'life', Date.now() + 120 * minute);
    event(store, 'Back'); await step(0); await step(80 * minute);
    assert.equal(offered(), 3);
  } finally { await runtime.stop(); store.close(); }
});

test('rest marked on a planned wake holds free time back until that wake comes or is cancelled', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-10-30T15:00:00Z') });
  const cfg = config(); cfg.life.freeTime = { enabled: true, quietMinMs: 600_000, quietMaxMs: 600_000, gapMs: 3_600_000, perDay: 8 };
  const store = new Store(':memory:', true); const runs: Record<string, unknown>[][] = [];
  const brain: Brain = {
    streaming: true, thought: thought(),
    run: async observation => { runs.push(observation.events.map(item => item.payload)); store.acknowledge(observation.batchId); },
    review: async () => {}, steer: async () => false, consolidate: async () => {}, abort: () => {},
  };
  const runtime = new LifeRuntime(cfg, store, brain, undefined, () => 0);
  const step = async (ms: number) => { t.mock.timers.tick(ms); await runtime.tick(); await flush(); };
  const offered = () => runs.filter(events => events.some(payload => payload.freeTime)).length;
  const hour = 3_600_000;
  try {
    const getUp = store.schedule('Get up', 'life', Date.now() + 8 * hour, [], true);
    assert.equal(store.wakes()[0]?.rest, true);
    runtime.start(); await flush();
    for (let index = 0; index < 7; index++) await step(hour);
    assert.equal(offered(), 0);
    await step(hour); assert.deepEqual(runs.at(-1), [{ wakeId: getUp.id, wakeKind: 'life', dueAt: getUp.dueAt }]);
    store.finishWake(getUp.id, 'done');
    await step(hour); assert.equal(offered(), 1);
    const nap = store.schedule('After the nap', 'life', Date.now() + 5 * hour, [], true);
    await step(2 * hour); assert.equal(offered(), 1);
    store.finishWake(nap.id, 'cancelled');
    await step(60_000); assert.equal(offered(), 2);
  } finally { await runtime.stop(); store.close(); }
});

test('a rest holds group chat not addressed to her until a thought starts, and its end brings only what waited since', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-01T14:30:00Z') });
  const cfg = config(); cfg.life.freeTime.enabled = false;
  const store = new Store(':memory:', true); store.bindPlatformAccount('qq_main', { platform: 'qq', accountId: String(900) });
  const runs: string[][] = []; const notes: Record<string, unknown>[] = [];
  const brain: Brain = {
    streaming: true, thought: thought(),
    run: async observation => {
      runs.push(observation.events.map(item => item.kind === 'message' ? item.text : item.kind));
      for (const item of observation.events) if (item.kind === 'rest_backlog') notes.push(item.payload);
      store.acknowledge(observation.batchId);
    },
    review: async () => {}, steer: async () => false, consolidate: async () => {}, abort: () => {},
  };
  const runtime = new LifeRuntime(cfg, store, brain);
  const step = async (ms: number) => { t.mock.timers.tick(ms); await runtime.tick(); await flush(); await runtime.idle(); };
  const hour = 3_600_000;
  try {
    store.schedule('Get up', 'life', Date.now() + 8 * hour, [], true);
    runtime.start(); await flush();
    const since = Date.now();
    await step(60_000);
    const night = Array.from({ length: 15 }, (_, index) => event(store, `Night ${index}`));
    event(store, 'Elsewhere', 200);
    store.receive(qqEvent({ key: crypto.randomUUID(), kind: 'notice:group_msg_emoji_like:add', at: Date.now(), groupId: 100, actorId: 8, text: 'group_msg_emoji_like', payload: { user_id: 8 } }, store));
    store.receive(qqEvent({ key: crypto.randomUUID(), kind: 'notice:notify:input_status', at: Date.now(), actorId: 7, text: 'notify', payload: {} }, store));
    await step(cfg.limits.ambientDelayMs); assert.deepEqual(runs, []);
    store.receive(qqEvent({ key: crypto.randomUUID(), kind: 'message', at: Date.now(), actorId: 7, text: 'Still up?', payload: { message_type: 'private', message: [{ type: 'text', data: { text: 'Still up?' } }] } }, store));
    await step(0); assert.deepEqual(runs, [['notice:notify:input_status', 'Still up?', 'rest_backlog']]);
    assert.deepEqual(notes, [{ since, until: Date.now(), chats: [
      { conversation: "qq:900:group:100", from: since + 60_000, messages: 15, notices: 1 },
      { conversation: "qq:900:group:200", from: since + 60_000, messages: 1, notices: 0 },
    ] }]);
    await step(1000);
    const later = event(store, 'After going back to sleep');
    await step(8 * hour); await step(0);
    assert.deepEqual(runs.slice(1), [['wake', 'rest_backlog']]);
    assert.deepEqual(notes[1], { since, until: Date.now(), chats: [
      { conversation: "qq:900:group:100", from: later.at, messages: 1, notices: 0 },
    ] });
    // What a rest held is perceived through the note, not observed event by event, so it brings no memory review closer.
    assert.equal(store.event(night[0]!.id)?.status, 'processed');
    assert.equal(store.pending(), 0); assert.equal(store.processedCount(), 5);
    assert.equal(store.setting('restingSince'), null);
  } finally { await runtime.stop(); store.close(); }
});

for (const trigger of ['mention', 'reply', 'private', 'poke', 'commitment'] as const) {
  test(`a ${trigger} during rest brings all held chats into the same thought`, async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-01T14:30:00Z') });
    const cfg = config(); cfg.life.freeTime.enabled = false; cfg.limits.batchSize = 1;
    const store = new Store(':memory:', true); store.bindPlatformAccount('qq_main', { platform: 'qq', accountId: String(900) });
    const runs: Parameters<Brain['run']>[0][] = [];
    const brain: Brain = {
      streaming: true, thought: thought(),
      run: async observation => { runs.push(observation); store.acknowledge(observation.batchId); },
      review: async () => {}, steer: async () => false, consolidate: async () => {}, abort: () => {},
    };
    const runtime = new LifeRuntime(cfg, store, brain);
    try {
      if (trigger === 'reply') {
        const { action } = beginAction(store, 'earlier-reply', "qq_main__send_group_msg", { group_id: 100, message: 'Hi' }, []);
        store.finishAction(action.id, 'success', { message_id: -42 });
      }
      store.schedule('Get up', 'life', Date.now() + 8 * 3_600_000, [], true);
      runtime.start(); await flush();
      const held = [event(store, 'Earlier context'), event(store, 'In another group', 200)];
      await runtime.tick(); await runtime.idle();
      assert.equal(runs.length, 0);
      t.mock.timers.tick(1000);
      const waking = store.receive(qqEvent({ key: 'waking', at: Date.now(), actorId: 7, text: 'Wake up',
        kind: trigger === 'poke' ? 'notice:notify:poke' : trigger === 'commitment' ? 'wake' : 'message',
        ...(trigger === 'mention' || trigger === 'reply' || trigger === 'poke' ? { groupId: 100 } : {}),
        payload: trigger === 'mention' ? { message: [{ type: 'at', data: { qq: '900' } }] }
          : trigger === 'reply' ? { message: [{ type: 'reply', data: { id: '-42' } }] }
          : trigger === 'poke' ? { target_id: 900 }
          : trigger === 'commitment' ? { wakeKind: 'commitment' } : { message_type: 'private' },
      }, store))!;
      await runtime.tick(); await runtime.idle();
      assert.equal(runs.length, 1);
      assert.ok(runs[0]!.events.some(item => item.id === waking.id));
      const backlog = runs[0]!.events.find(item => item.kind === 'rest_backlog');
      assert.ok(backlog, 'the waking thought must include the held chat record');
      assert.deepEqual((backlog.payload.chats as { conversation: string }[]).map(chat => chat.conversation), ["qq:900:group:100", "qq:900:group:200"]);
      assert.ok(held.every(item => store.event(item.id)?.status === 'processed'));
      assert.equal(store.pending(), 0);
      assert.equal(store.resting(), true);
    } finally { await runtime.stop(); store.close(); }
  });
}

test('a failed waking thought keeps its backlog for retry, including after runtime restart', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-01T14:30:00Z') });
  const cfg = config(); cfg.life.freeTime.enabled = false; cfg.limits.batchSize = 1;
  const store = new Store(':memory:', true); store.bindPlatformAccount('qq_main', { platform: 'qq', accountId: String(900) });
  const runs: Parameters<Brain['run']>[0][] = [];
  const brain: Brain = {
    streaming: true, thought: thought(),
    run: async observation => {
      runs.push(observation);
      if (runs.length === 1) throw new Error('Model unavailable');
      store.acknowledge(observation.batchId);
    },
    review: async () => {}, steer: async () => false, consolidate: async () => {}, abort: () => {},
  };
  let runtime = new LifeRuntime(cfg, store, brain);
  try {
    store.schedule('Get up', 'life', Date.now() + 8 * 3_600_000, [], true);
    runtime.start(); await flush();
    event(store, 'Waiting during sleep');
    store.receive(qqEvent({ key: 'waking', kind: 'message', at: Date.now(), actorId: 7, text: 'Wake up', payload: { message_type: 'private' } }, store));
    await runtime.tick(); await runtime.idle();
    const backlog = runs[0]!.events.find(item => item.kind === 'rest_backlog')!;
    assert.ok(backlog); assert.equal(store.event(backlog.id)?.status, 'pending');
    await runtime.stop();
    runtime = new LifeRuntime(cfg, store, brain);
    runtime.start(); await runtime.idle();
    assert.equal(runs.length, 2);
    assert.deepEqual(runs[1]!.events.map(item => item.id), runs[0]!.events.map(item => item.id));
    assert.equal(store.pending(), 0);
  } finally { await runtime.stop(); store.close(); }
});

test('a life wake waiting out a thought during rest does not steer held chat early', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-01T14:30:00Z') });
  const cfg = config(); cfg.life.freeTime.enabled = false;
  const store = new Store(':memory:', true); const release = deferred();
  const runs: string[][] = []; const steers: string[][] = [];
  const brain: Brain = {
    streaming: true, thought: thought(),
    run: async observation => { runs.push(observation.events.map(item => item.kind)); if (runs.length === 1) await release.promise; store.acknowledge(observation.batchId); },
    review: async () => {}, steer: async observation => { steers.push(observation.events.map(item => item.kind)); store.acknowledge(observation.batchId); return true; },
    consolidate: async () => {}, abort: () => {},
  };
  const runtime = new LifeRuntime(cfg, store, brain);
  try {
    store.schedule('Get up', 'life', Date.now() + 8 * 3_600_000, [], true);
    store.schedule('Another planned activity', 'life', Date.now() + 1000);
    runtime.start(); await flush();
    store.receive(qqEvent({ key: 'waking', kind: 'message', at: Date.now(), actorId: 7, text: 'Wake up', payload: { message_type: 'private' } }, store));
    await runtime.tick(); await flush();
    const held = event(store, 'While the thought runs');
    t.mock.timers.tick(1000); await runtime.tick(); await flush();
    assert.deepEqual(runs, [['message']]); assert.deepEqual(steers, []);
    assert.equal(store.event(held.id)?.status, 'pending');
    release.resolve(); await runtime.idle(); await runtime.tick(); await runtime.idle();
    assert.deepEqual(runs, [['message'], ['wake', 'rest_backlog']]);
    assert.equal(store.pending(), 0);
  } finally { release.resolve(); await runtime.stop(); store.close(); }
});

test('a life wake starts a thought of its own: it waits out a running thought and is not claimed with chat', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const cfg = config(); cfg.life.freeTime.enabled = false;
  const store = new Store(':memory:', true); const release = deferred();
  const runs: string[][] = []; const steers: string[][] = [];
  const brain: Brain = {
    streaming: true, thought: thought(),
    run: async observation => { runs.push(observation.events.map(item => item.kind)); if (runs.length === 1) await release.promise; store.acknowledge(observation.batchId); },
    review: async () => {}, steer: async observation => { steers.push(observation.events.map(item => item.kind)); store.acknowledge(observation.batchId); return true; },
    consolidate: async () => {}, abort: () => {},
  };
  const runtime = new LifeRuntime(cfg, store, brain);
  const step = async (ms: number) => { t.mock.timers.tick(ms); await runtime.tick(); await flush(); };
  try {
    store.schedule('Draw clouds', 'life', Date.now() + 1000);
    runtime.start(); event(store, 'First'); await step(0);
    await step(1000); event(store, 'During'); await step(0);
    assert.deepEqual(steers, [['message']]);
    release.resolve(); await runtime.idle();
    event(store, 'After'); await step(0); await runtime.idle(); await step(0); await runtime.idle();
    assert.deepEqual(runs, [['message'], ['wake'], ['message']]);
  } finally { release.resolve(); await runtime.stop(); store.close(); }
});

test('a life plan that was woken and never finished does not hold free time back', () => {
  const now = Date.now(); const hour = 3_600_000; const free = config().life.freeTime;
  const view = { now, heardAt: now - 2 * hour, quietMs: hour, lifeWakes: [{ at: now - 5 * hour, freeTime: false }] };
  const plan = { id: 'w:1', title: 'Morning walk', kind: 'life' as const, dueAt: now - 5 * hour };
  assert.equal(freeTimeDue({ ...view, plans: [{ ...plan, status: 'queued' }] }, free), true);
  // One still to come, or overdue and about to be woken, does.
  assert.equal(freeTimeDue({ ...view, plans: [{ ...plan, status: 'pending' }] }, free), false);
  assert.equal(freeTimeDue({ ...view, plans: [{ ...plan, status: 'pending', dueAt: now + free.gapMs / 2 }] }, free), false);
});

test('memory forget and correct through control abort both main brain and reviewer', async () => {
  const { handleControl } = await import('../src/control.js');
  const cfg = config(); const store = new Store(':memory:');
  let brainAborts = 0; let reviewAborts = 0;
  const stub = (onAbort: () => void): Brain => ({
    streaming: false, thought: thought(),
    run: async () => {}, review: async () => {}, steer: async () => false, consolidate: async () => {}, abort: onAbort,
  });
  const runtime = new LifeRuntime(cfg, store, stub(() => { brainAborts++; }), stub(() => { reviewAborts++; }));
  try {
    const source = event(store, 'Note this');
    const memory = store.writeMemory({ kind: 'experience', title: 'Moment', content: 'Something happened', importance: 5, sources: [source.id] }, false);
    const corrected = handleControl(store, { args: ['memory', 'correct', memory.id, 'Corrected fact'] }, runtime) as { id: string };
    assert.equal(brainAborts, 1); assert.equal(reviewAborts, 1);
    handleControl(store, { args: ['memory', 'forget', corrected.id], yes: true }, runtime);
    assert.equal(brainAborts, 2); assert.equal(reviewAborts, 2);
  } finally { await runtime.stop(); store.close(); }
});

test('tiered debounce holds unaddressed group chatter longer while addressed and private messages stay snappy', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-10T04:00:00Z') });
  const cfg = config();
  cfg.limits.debounceMs = 1200;
  cfg.limits.maxDelayMs = 4000;
  cfg.limits.groupDebounceMs = 8000;
  cfg.limits.groupMaxDelayMs = 20000;
  const store = new Store(':memory:');
  const runs: string[][] = [];
  const brain: Brain = {
    streaming: true, thought: thought(),
    run: async observation => { runs.push(observation.events.map(item => item.text)); store.acknowledge(observation.batchId); },
    review: async () => {}, steer: async () => false, consolidate: async () => {}, abort: () => {},
  };
  const runtime = new LifeRuntime(cfg, store, brain);
  const step = async (ms: number) => { t.mock.timers.tick(ms); await runtime.tick(); await flush(); };
  try {
    runtime.start(); await flush();
    // Unaddressed group chatter waits groupDebounceMs (8000ms), not debounceMs (1200ms).
    event(store, 'Group line 1'); await step(0);
    await step(1200); assert.deepEqual(runs, []);
    await step(6799); assert.deepEqual(runs, []);
    await step(1); assert.deepEqual(runs, [['Group line 1']]);

    // Continuous unaddressed group chatter caps at groupMaxDelayMs (20000ms).
    event(store, 'Busy A'); await step(0);
    await step(6000); event(store, 'Busy B'); await step(0);
    await step(6000); event(store, 'Busy C'); await step(0);
    await step(7999); assert.equal(runs.length, 1);
    await step(1); assert.deepEqual(runs.at(-1), ['Busy A', 'Busy B', 'Busy C']);

    // Addressed group mention stays snappy at debounceMs (1200ms), even after earlier unaddressed chatter.
    event(store, 'Earlier chatter'); await step(0);
    await step(2000);
    store.receive(qqEvent({ key: 'mention-1', kind: 'message', at: Date.now(), groupId: 100, actorId: 8, text: 'Hey Qiuyue', payload: { message_type: 'group', message: [{ type: 'at', data: { qq: '900' } }, { type: 'text', data: { text: ' Hey Qiuyue' } }] } }, store));
    await step(1199); assert.equal(runs.length, 2);
    await step(1); assert.deepEqual(runs.at(-1), ['Earlier chatter', 'Hey Qiuyue']);

    // Private chat caps at maxDelayMs (4000ms) even while unaddressed group chatter keeps arriving faster than debounceMs.
    store.receive(qqEvent({ key: 'dm-1', kind: 'message', at: Date.now(), actorId: 9, text: 'Private ping', payload: { message_type: 'private', message: [{ type: 'text', data: { text: 'Private ping' } }] } }, store));
    await step(1000); event(store, 'Noise 1'); await step(0);
    await step(1000); event(store, 'Noise 2'); await step(0);
    await step(1000); event(store, 'Noise 3'); await step(0);
    await step(999); assert.equal(runs.length, 3);
    await step(1); assert.deepEqual(runs.at(-1), ['Private ping', 'Noise 1', 'Noise 2', 'Noise 3']);
  } finally { await runtime.stop(); store.close(); }
});

test('conditional wake watch during rest wakes early on matching person, conversation, or keyword and delivers rest_backlog', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-10T15:00:00Z') });
  const cfg = config(); cfg.life.freeTime.enabled = false;
  const store = new Store(':memory:', true); store.bindPlatformAccount('qq_main', { platform: 'qq', accountId: '900' });
  const runs: string[][] = [];
  const brain: Brain = {
    streaming: true, thought: thought(),
    run: async observation => { runs.push(observation.events.map(item => item.kind === 'message' ? item.text : item.kind)); store.acknowledge(observation.batchId); },
    review: async () => {}, steer: async () => false, consolidate: async () => {}, abort: () => {},
  };
  const runtime = new LifeRuntime(cfg, store, brain);
  const step = async (ms: number) => { t.mock.timers.tick(ms); await runtime.tick(); await flush(); await runtime.idle(); };
  try {
    // Watch validation rejects invalid inputs and non-rest wakes.
    assert.throws(() => store.schedule('No rest', 'life', Date.now() + 3_600_000, [], false, { keywords: ['urgent'] }), /watch may only be set when rest is true/);
    assert.throws(() => store.schedule('Empty watch', 'life', Date.now() + 3_600_000, [], true, {}), /at least one/);
    assert.throws(() => store.schedule('Bad person', 'life', Date.now() + 3_600_000, [], true, { people: ['not-a-person'] }), /Invalid watch\.people/);
    assert.throws(() => store.schedule('Bad conv', 'life', Date.now() + 3_600_000, [], true, { conversations: ['group:100'] }), /Invalid watch\.conversations/);

    store.schedule('Morning alarm', 'life', Date.now() + 8 * 3_600_000, [], true, {
      people: ['qq:user:42'],
      conversations: ['qq:900:group:300'],
      keywords: ['Rehearsal'],
    });
    runtime.start(); await flush();

    // Non-matching group chatter stays held.
    event(store, 'Ordinary night chatter', 100);
    await step(5000); assert.deepEqual(runs, []);

    // Ambient event from watched person does NOT wake rest.
    store.receive(qqEvent({ key: 'watched-reaction', kind: 'notice:group_msg_emoji_like:add', at: Date.now(), groupId: 100, actorId: 42, text: 'emoji', payload: { user_id: 42 } }, store));
    await step(cfg.limits.ambientDelayMs); assert.deepEqual(runs, []);

    // 1) Matching person wakes early alongside rest_backlog of earlier held chatter.
    store.receive(qqEvent({ key: 'watched-person', kind: 'message', at: Date.now(), groupId: 100, actorId: 42, text: 'I am back', payload: { message_type: 'group', message: [{ type: 'text', data: { text: 'I am back' } }] } }, store));
    await step(0);
    assert.deepEqual(runs, [['I am back', 'rest_backlog']]);
    assert.equal(store.resting(), true, 'early watch wake does not automatically end rest');

    // 2) Matching keyword (case-insensitive) in another group wakes early with new held chatter.
    event(store, 'More quiet chatter', 100);
    await step(1000); assert.equal(runs.length, 1);
    store.receive(qqEvent({ key: 'watched-kw', kind: 'message', at: Date.now(), groupId: 200, actorId: 9, text: 'Tomorrow rehearsal moved to 3pm', payload: { message_type: 'group', message: [{ type: 'text', data: { text: 'Tomorrow rehearsal moved to 3pm' } }] } }, store));
    await step(0);
    assert.deepEqual(runs.at(-1), ['Tomorrow rehearsal moved to 3pm', 'rest_backlog']);

    // 3) Matching conversation wakes early directly when nothing else was held.
    event(store, 'Message in watched group 300', 300);
    await step(0);
    assert.deepEqual(runs.at(-1), ['Message in watched group 300']);
  } finally { await runtime.stop(); store.close(); }
});

test('conversation policies and ignoredActors persist events (ADR-0011) while controlling which events wake thoughts', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-10T04:00:00Z') });
  const cfg = config();
  cfg.policies = {
    conversations: {
      'qq:900:group:100': { mode: 'addressed-only' },
      'qq:900:group:200': { mode: 'observe-only' },
    },
    ignoredActors: ['qq:user:888'],
  };
  const store = new Store(':memory:');
  const runs: string[][] = [];
  const brain: Brain = {
    streaming: true, thought: thought(),
    run: async observation => { runs.push(observation.events.map(item => item.text)); store.acknowledge(observation.batchId); },
    review: async () => {}, steer: async () => false, consolidate: async () => {}, abort: () => {},
  };
  const runtime = new LifeRuntime(cfg, store, brain);
  const step = async (ms: number) => { t.mock.timers.tick(ms); await runtime.tick(); await flush(); await runtime.idle(); };
  try {
    runtime.start(); await flush();
    // Ignored bot in a normal group (300) is persisted as processed without waking or inflating substantive count.
    const botMsg = store.receive(qqEvent({ key: 'bot-1', kind: 'message', at: Date.now(), groupId: 300, actorId: 888, text: 'Bot broadcast', payload: { message_type: 'group', message: [{ type: 'text', data: { text: 'Bot broadcast' } }] } }, store))!;
    // Unaddressed message in addressed-only group 100 is persisted without waking.
    const unaddressed = event(store, 'Unaddressed in 100', 100);
    // Even an @mention in observe-only group 200 is persisted without waking.
    const observedMention = store.receive(qqEvent({ key: 'obs-mention', kind: 'message', at: Date.now(), groupId: 200, actorId: 7, text: 'Mention in observe-only', payload: { message_type: 'group', message: [{ type: 'at', data: { qq: '900' } }, { type: 'text', data: { text: ' Mention in observe-only' } }] } }, store))!;
    await step(cfg.limits.ambientDelayMs + 1000);
    assert.deepEqual(runs, []);
    assert.equal(store.pending(), 0);
    assert.equal(store.substantiveProcessedCount(), 0);
    // ADR-0011: all three events remain persisted in SQLite!
    for (const persisted of [botMsg, unaddressed, observedMention]) {
      assert.equal(store.event(persisted.id)?.status, 'processed');
    }

    // Addressed message in addressed-only group 100 DOES wake thoughts.
    store.receive(qqEvent({ key: 'addr-100', kind: 'message', at: Date.now(), groupId: 100, actorId: 7, text: 'Direct mention in 100', payload: { message_type: 'group', message: [{ type: 'at', data: { qq: '900' } }, { type: 'text', data: { text: ' Direct mention in 100' } }] } }, store));
    await step(0);
    assert.deepEqual(runs, [['Direct mention in 100']]);
    assert.equal(store.substantiveProcessedCount(), 1);
  } finally { await runtime.stop(); store.close(); }
});

test('memory review counts substantive events (excluding ambient), supports reflectionMaxHours fallback, and keeps 7-day lookback', async t => {
  const baseNow = Date.parse('2026-11-10T04:00:00Z');
  t.mock.timers.enable({ apis: ['Date'], now: baseNow });
  const cfg = config();
  cfg.memory.reflectionEveryEvents = 2;
  cfg.memory.reflectionMaxHours = 24;
  cfg.compaction.idleAfterMs = 0;
  cfg.memory.revisitBatch = 0;
  const store = new Store(':memory:');
  const reviewedPrompts: string[] = [];
  const brain: Brain = {
    streaming: true, thought: thought(),
    run: async observation => { store.acknowledge(observation.batchId); },
    review: async () => {}, steer: async () => false, consolidate: async () => {}, abort: () => {},
  };
  const reviewer: Brain = {
    ...brain,
    review: async observation => { reviewedPrompts.push(observation.events[0]!.text); },
  };
  const runtime = new LifeRuntime(cfg, store, brain, reviewer);
  const step = async (ms: number) => { t.mock.timers.tick(ms); await runtime.tick(); await flush(); await runtime.idle(); };
  try {
    runtime.start(); await flush();
    // Five ambient typing notices do NOT trigger reflectionEveryEvents=2.
    for (let i = 0; i < 5; i++) {
      store.receive(qqEvent({ key: `typing-${i}`, kind: 'notice:notify:input_status', at: Date.now(), actorId: 7, text: 'typing', payload: {} }, store));
    }
    store.acknowledge(store.claim(10)!.batchId);
    assert.equal(store.processedCount(), 5);
    assert.equal(store.substantiveProcessedCount(), 0);
    await step(1000);
    assert.equal(reviewedPrompts.length, 0);

    // One substantive message (below reflectionEveryEvents=2) does not trigger immediately...
    event(store, 'Quiet day message');
    await step(0);
    assert.equal(store.substantiveProcessedCount(), 1);
    assert.equal(reviewedPrompts.length, 0);

    // ...but DOES trigger via reflectionMaxHours fallback after 24h while idle!
    await step(23 * 3_600_000);
    assert.equal(reviewedPrompts.length, 0);
    await step(3_600_000 + 1000);
    assert.equal(reviewedPrompts.length, 1);
    assert.match(reviewedPrompts[0]!, /## Unreviewed Chats/);
    assert.match(reviewedPrompts[0]!, /## 1\. What Happened First/);

    // Messages from 3 days ago during a long pause are NOT silently dropped by reviewBacklog (7-day lookback).
    const threeDaysAgo = Date.now() - 3 * 86_400_000;
    store.receive(qqEvent({ key: 'paused-old', kind: 'message', at: threeDaysAgo, groupId: 200, actorId: 8, text: 'While daemon was paused', payload: { message_type: 'group', message: [{ type: 'text', data: { text: 'While daemon was paused' } }] } }, store), true);
    const backlog = store.reviewBacklog(Date.now());
    assert.ok(backlog.some(item => item.conversation === 'qq:900:group:200' && item.messages === 1 && item.since === threeDaysAgo));
    assert.ok(store.reviewMark('qq:900:group:200', Date.now()) <= threeDaysAgo);
  } finally { await runtime.stop(); store.close(); }
});

test('existing SQLite v2 databases without wakes.watch migrate additively on open while keeping user_version=2', async () => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { DatabaseSync } = await import('node:sqlite');
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-v2-upgrade-'));
  const dbPath = join(dir, 'life.sqlite');
  try {
    // Build a v2 database with the legacy wakes table (without watch column).
    const initial = new Store(dbPath, true);
    initial.close();
    const raw = new DatabaseSync(dbPath);
    raw.exec(`CREATE TABLE wakes_old(id TEXT PRIMARY KEY, title TEXT NOT NULL, kind TEXT NOT NULL, due_at INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'pending', rest INTEGER NOT NULL DEFAULT 0);
      INSERT INTO wakes_old(id,title,kind,due_at,status,rest) VALUES ('w:legacy','Old alarm','life',9999999999999,'pending',1);
      DROP TABLE wakes;
      ALTER TABLE wakes_old RENAME TO wakes;
      PRAGMA user_version=2;`);
    raw.close();

    const upgraded = new Store(dbPath, true);
    try {
      assert.equal(Number(upgraded.db.prepare('PRAGMA user_version').get()!.user_version), 2);
      const wakes = upgraded.wakes();
      assert.equal(wakes.length, 1);
      assert.equal(wakes[0]!.id, 'w:legacy');
      assert.equal(wakes[0]!.watch, undefined);
      const watched = upgraded.schedule('Nap with watch', 'life', Date.now() + 3_600_000, [], true, { keywords: ['ping'] });
      assert.deepEqual(watched.watch, { keywords: ['ping'] });
    } finally { upgraded.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
