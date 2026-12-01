import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspectHealth } from '../src/health.js';
import { Store } from '../src/store.js';
import { callControl, handleControl, requestControl, serveControl } from '../src/control.js';
import { beginAction, config, event, qqEvent } from './helpers.js';

test('inspectHealth reports healthy clean state on a fresh store', () => {
  const cfg = config();
  cfg.database = ':memory:';
  const store = new Store(':memory:');
  try {
    const report = inspectHealth(cfg, store);
    assert.equal(report.ok, true);
    assert.ok(report.database.bytes > 0);
    assert.equal(report.pendingBacklog.total, 0);
    assert.deepEqual(report.scopesNearCap, []);
    assert.equal(report.unknownActions.count, 0);
    assert.equal(report.embeddings.unindexedCount, 0);
    assert.equal(report.embeddings.rejectedCount, 0);
    assert.equal(report.agingZeroRecallMemories.count, 0);
    assert.deepEqual(report.warnings, []);
  } finally { store.close(); }
});

test('inspectHealth reports DB size, backlog, scopes >= 75% cap, unknown actions, unindexed/rejected embeddings, and 0-recall aging memories', () => {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-health-'));
  const cfg = config();
  cfg.database = join(dir, 'life.sqlite');
  cfg.development.scopeChars = 100;
  cfg.development.entryChars = 100;
  cfg.embedding.enabled = true;
  cfg.embedding.model = 'embed-v1';
  const now = Date.parse('2026-12-01T12:00:00Z');
  const store = new Store(cfg.database);
  try {
    // 1. Pending backlog: 1 stale waking event + 1 ambient event.
    const waking = event(store, 'Stale pending message');
    store.db.prepare('UPDATE events SET received_at=? WHERE id=?').run(now - 600_000, waking.id);
    const ambient = store.receive(qqEvent({ key: 'amb-1', kind: 'notice:notify:input_status', at: now - 10_000, actorId: 7, text: 'typing', payload: {} }, store))!;
    assert.ok(ambient);

    // 2. Development scopes: habit:global at 82% (>= 75%, reported) and practice:global at 40% (< 75%, omitted).
    const src = store.receive(qqEvent({ key: 'src-1', kind: 'message', at: now - 30 * 86_400_000, groupId: 100, actorId: 7, text: 'Source', payload: { message_type: 'group', group_name: 'Music Room', message: [{ type: 'text', data: { text: 'Source' } }] } }, store), true)!;
    const habit = store.writeMemory({ kind: 'habit', scope: 'global', title: 'Short replies', content: 'a'.repeat(82), importance: 6, sources: [src.id] }, false);
    store.writeMemory({ kind: 'practice', scope: 'global', title: 'Group slang', content: 'b'.repeat(40), importance: 5, sources: [src.id] }, false);
    store.writeMemory({ kind: 'impression', scope: 'person:qq:user:7', title: 'Close friend', content: 'c'.repeat(96), importance: 7, sources: [src.id] }, false);

    // 3. Unresolved unknown action.
    const unknown = beginAction(store, 'unk-1', 'qq_main__send_group_msg', { group_id: 100, message: 'Hello?' }, [src.id]);
    store.finishAction(unknown.action.id, 'unknown', { message: 'timeout' });
    const okAct = beginAction(store, 'ok-1', 'qq_main__send_group_msg', { group_id: 100, message: 'Confirmed' }, [src.id]);
    store.finishAction(okAct.action.id, 'success', { message_id: 1 });

    // 4. Aging 0-recall memories (> 14d with 0 recalls) vs recalled aging memory vs recent memory.
    const oldZero = store.writeMemory({ kind: 'experience', title: 'Forgotten picnic', content: 'Went to the park.', importance: 5, sources: [src.id] }, false);
    const oldRecalled = store.writeMemory({ kind: 'experience', title: 'Remembered show', content: 'Live gig.', importance: 8, sources: [src.id] }, false);
    const young = store.writeMemory({ kind: 'experience', title: 'Yesterday tea', content: 'Oolong tea.', importance: 5, sources: [src.id] }, false);
    store.db.prepare('UPDATE memories SET created_at=? WHERE id IN (?,?)').run(now - 25 * 86_400_000, oldZero.id, oldRecalled.id);
    store.db.prepare('UPDATE memories SET created_at=? WHERE id=?').run(now - 2 * 86_400_000, young.id);
    store.noteRecalled('spontaneous', [{ id: oldRecalled.id, similarity: 0.9 }]);

    // 5. Embeddings: index 2 memories, leave others unindexed, and log 1 rejected memory in trace.
    store.saveMemoryVectors(habit.id, 'embed-v1', [{ line: 'Short replies', vector: new Float32Array([1, 0]) }]);
    store.saveMemoryVectors(oldRecalled.id, 'embed-v1', [{ line: 'Remembered show', vector: new Float32Array([0, 1]) }]);
    store.log('recall_error', { stage: 'memory', memoryId: oldZero.id, message: '400 content policy' });

    const report = inspectHealth(cfg, store, { now });
    assert.equal(report.ok, false);
    assert.ok(report.database.bytes > 0);
    assert.equal(report.pendingBacklog.total, 2);
    assert.equal(report.pendingBacklog.waking, 1);
    assert.equal(report.pendingBacklog.ambient, 1);
    assert.equal(report.pendingBacklog.oldestPendingAgeMs, 600_000);

    assert.equal(report.scopesNearCap.length, 2);
    assert.equal(report.scopesNearCap[0]!.scope, 'person:qq:user:7');
    assert.equal(report.scopesNearCap[0]!.percent, 96);
    assert.equal(report.scopesNearCap[1]!.scope, 'global');
    assert.equal(report.scopesNearCap[1]!.kind, 'habit');
    assert.equal(report.scopesNearCap[1]!.percent, 82);

    assert.equal(report.unknownActions.count, 1);
    assert.equal(report.unknownActions.items[0]!.id, unknown.action.id);

    assert.equal(report.embeddings.enabled, true);
    assert.equal(report.embeddings.indexedMemories, 2);
    assert.equal(report.embeddings.unindexedCount, report.embeddings.totalMemories - 2);
    assert.equal(report.embeddings.rejectedCount, 1);
    assert.deepEqual(report.embeddings.rejectedMemoryIds, [oldZero.id]);

    assert.equal(report.agingZeroRecallMemories.count, 1);
    assert.equal(report.agingZeroRecallMemories.items[0]!.id, oldZero.id);
    assert.equal(report.agingZeroRecallMemories.items[0]!.ageDays, 25);
    assert.ok(report.warnings.length >= 4);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('health control command works through live socket and offline requestControl', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-health-ctl-'));
  const cfg = config();
  cfg.database = join(dir, 'life.sqlite');
  cfg.socket = join(dir, 'control.sock');
  const store = new Store(cfg.database);
  const server = await serveControl(cfg.socket, req => handleControl(store, req, undefined, undefined, { config: cfg }));
  try {
    const live = await callControl(cfg.socket, { args: ['health'] }) as { ok: boolean; database: { bytes: number } };
    assert.equal(live.ok, true);
    assert.ok(live.database.bytes > 0);
  } finally {
    server.closeClients();
    await new Promise<void>(resolve => server.close(() => resolve()));
    store.close();
  }
  try {
    const offline = await requestControl(cfg, { args: ['health'] }) as { ok: boolean; pendingBacklog: { total: number } };
    assert.equal(offline.ok, true);
    assert.equal(offline.pendingBacklog.total, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
