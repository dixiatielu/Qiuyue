import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Store } from '../src/store.js';
import { canonicalLinkPair, normalizePersonRef } from '../src/store/person-links.js';
import { controlCommands, handleControl, requestControl } from '../src/control.js';
import { memoriesInView } from '../src/recall.js';
import { config, fixture, qqEvent } from './helpers.js';

test('person_links validates canonical refs, deduplicates undirected pairs, and resolves cyclic components safely', () => {
  assert.equal(normalizePersonRef('qq:user:123'), 'qq:user:123');
  assert.equal(normalizePersonRef('person:telegram:user:456'), 'telegram:user:456');
  assert.deepEqual(canonicalLinkPair('telegram:user:456', 'person:qq:user:123'), ['qq:user:123', 'telegram:user:456']);
  assert.throws(() => normalizePersonRef('123'), /Invalid person reference/);
  assert.throws(() => normalizePersonRef('person:global'), /Invalid person reference/);
  assert.throws(() => canonicalLinkPair('qq:user:123', 'person:qq:user:123'), /Cannot link a person reference to itself/);

  const store = new Store(':memory:');
  try {
    assert.deepEqual(store.linkedPersons('qq:user:123'), ['qq:user:123']);
    assert.deepEqual(store.listPersonLinks(), { links: [], groups: [] });

    // Undirected & idempotent creation.
    const first = store.linkPersons('telegram:user:456', 'qq:user:123');
    assert.equal(first.created, true);
    assert.deepEqual([first.personA, first.personB], ['qq:user:123', 'telegram:user:456']);
    assert.deepEqual(first.group, ['qq:user:123', 'telegram:user:456']);
    const duplicate = store.linkPersons('person:qq:user:123', 'person:telegram:user:456');
    assert.equal(duplicate.created, false);

    // Transitive link + explicit cycle (A-B-C-A) plus a separate component (D-E).
    store.linkPersons('telegram:user:456', 'discord:user:789');
    store.linkPersons('discord:user:789', 'qq:user:123');
    store.linkPersons('qq:user:1', 'telegram:user:2');

    assert.deepEqual(store.linkedPersons('telegram:user:456'), ['telegram:user:456', 'discord:user:789', 'qq:user:123']);
    assert.deepEqual(store.linkedPersons('person:qq:user:1'), ['qq:user:1', 'telegram:user:2']);
    const listed = store.listPersonLinks();
    assert.equal(listed.links.length, 4);
    assert.deepEqual(listed.groups, [
      ['discord:user:789', 'qq:user:123', 'telegram:user:456'],
      ['qq:user:1', 'telegram:user:2'],
    ]);

    // Unlink works regardless of argument order; removing one edge of the triangle keeps connectivity, removing two splits it.
    assert.equal(store.unlinkPersons('discord:user:789', 'qq:user:123').removed, true);
    assert.equal(store.unlinkPersons('qq:user:123', 'discord:user:789').removed, false);
    assert.deepEqual(store.linkedPersons('qq:user:123'), ['qq:user:123', 'discord:user:789', 'telegram:user:456']);
    assert.equal(store.unlinkPersons('telegram:user:456', 'discord:user:789').removed, true);
    assert.deepEqual(store.linkedPersons('qq:user:123'), ['qq:user:123', 'telegram:user:456']);
    assert.deepEqual(store.linkedPersons('discord:user:789'), ['discord:user:789']);
  } finally { store.close(); }
});

test('person link/unlink/list are operator control commands only (ADR-0003) and bump generation when state changes', async () => {
  assert.ok(controlCommands.includes('person'));
  const f = fixture();
  try {
    // Strictly administrative: never exposed as model tools.
    assert.ok(!f.tools.current().some(tool => /person.*link|link.*person/i.test(tool.name)));
    assert.ok(!f.reviewTools.current().some(tool => /person.*link|link.*person/i.test(tool.name)));

    const gen0 = f.store.settings().generation;
    const linked = handleControl(f.store, { args: ['person', 'link', 'qq:user:123', 'telegram:user:456'] }) as { created: boolean; group: string[] };
    assert.equal(linked.created, true);
    assert.deepEqual(linked.group, ['qq:user:123', 'telegram:user:456']);
    assert.equal(f.store.settings().generation, gen0 + 1);

    // Repeating an existing link is a no-op and does not bump generation.
    const repeat = handleControl(f.store, { args: ['person', 'link', 'person:telegram:user:456', 'person:qq:user:123'] }) as { created: boolean };
    assert.equal(repeat.created, false);
    assert.equal(f.store.settings().generation, gen0 + 1);

    // List all and list for one specific ref.
    const all = handleControl(f.store, { args: ['person', 'list'] }) as { links: unknown[]; groups: string[][] };
    assert.equal(all.links.length, 1);
    assert.deepEqual(all.groups, [['qq:user:123', 'telegram:user:456']]);
    const one = handleControl(f.store, { args: ['person', 'list', 'person:telegram:user:456'] }) as { person: string; linked: string[] };
    assert.deepEqual(one, { person: 'telegram:user:456', linked: ['telegram:user:456', 'qq:user:123'] });

    // Unlink bumps generation once.
    const unlinked = handleControl(f.store, { args: ['person', 'unlink', 'telegram:user:456', 'qq:user:123'] }) as { removed: boolean };
    assert.equal(unlinked.removed, true);
    assert.equal(f.store.settings().generation, gen0 + 2);
    const missing = handleControl(f.store, { args: ['person', 'unlink', 'telegram:user:456', 'qq:user:123'] }) as { removed: boolean };
    assert.equal(missing.removed, false);
    assert.equal(f.store.settings().generation, gen0 + 2);

    // Usage errors.
    assert.throws(() => handleControl(f.store, { args: ['person'] }), /Usage: person link/);
    assert.throws(() => handleControl(f.store, { args: ['person', 'link', 'qq:user:123'] }), /Usage: person link/);
    assert.throws(() => handleControl(f.store, { args: ['person', 'unlink', 'qq:user:123'] }), /Usage: person unlink/);
    assert.throws(() => handleControl(f.store, { args: ['person', 'link', 'bad-ref', 'qq:user:123'] }), /Invalid person reference/);
  } finally { f.store.close(); }

  // Works offline via requestControl against an existing SQLite database.
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-person-ctrl-'));
  try {
    const cfg = config();
    cfg.database = join(dir, 'life.sqlite');
    cfg.socket = join(dir, 'control.sock');
    new Store(cfg.database).close();
    const res = await requestControl(cfg, { args: ['person', 'link', 'qq:user:10', 'telegram:user:20'] }) as { created: boolean };
    assert.equal(res.created, true);
    const listed = await requestControl(cfg, { args: ['person', 'list'] }) as { groups: string[][] };
    assert.deepEqual(listed.groups, [['qq:user:10', 'telegram:user:20']]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('forget() cascades cleanly when person_links exist and deleted impressions never reappear through linked accounts (ADR-0003)', () => {
  const store = new Store(':memory:'); store.bindPlatformAccount('qq_main', { platform: 'qq', accountId: String(900) });
  try {
    const cfg = config();
    const qqEvent1 = store.receive(qqEvent({ key: 'qq-secret', kind: 'message', at: 1000, text: '秘密口令草莓派', groupId: 100, actorId: 7, payload: {} }, store), true)!;
    const qqEvent2 = store.receive(qqEvent({ key: 'qq-keep', kind: 'message', at: 2000, text: '喜欢喝绿茶', groupId: 100, actorId: 7, payload: {} }, store), true)!;
    const tgEvent = store.receive({
      key: 'tg-hi', kind: 'message', at: 3000, text: '你好呀',
      source: { platform: 'telegram', accountId: '900', instance: 'tg_main', conversation: 'telegram:900:private:42', conversationType: 'private', actor: 'telegram:user:42', own: false, addressed: true, attention: 'normal' },
      payload: {},
    }, true)!;

    store.linkPersons('qq:user:7', 'telegram:user:42');
    const secretImp = store.writeMemory({ kind: 'impression', title: '秘密口令', content: '提过秘密口令草莓派', importance: 8, scope: 'person:qq:user:7', sources: [qqEvent1.id] }, false);
    const derived = store.writeMemory({ kind: 'understanding', title: '衍生理解', content: '记得他的草莓派口令', importance: 6, sources: [secretImp.id] }, false);
    const keptImp = store.writeMemory({ kind: 'impression', title: '喝茶习惯', content: '平时喜欢喝绿茶', importance: 5, scope: 'person:qq:user:7', sources: [qqEvent2.id] }, false);

    // Before forgetting: both impressions appear when telegram:user:42 speaks.
    const before = memoriesInView(cfg, store, undefined, [tgEvent]);
    assert.deepEqual(new Set(before.development.map(m => m.id)), new Set([secretImp.id, keptImp.id]));

    // Forget secretImp -> cascades to qqEvent1 and derived, keeps person_links and unrelated keptImp intact!
    const forgotten = store.forget(secretImp.id);
    assert.ok(forgotten.includes(secretImp.id) && forgotten.includes(qqEvent1.id) && forgotten.includes(derived.id));
    assert.ok(!forgotten.includes(keptImp.id));
    assert.equal(store.search('草莓派', 10, [], true).length, 0);
    assert.deepEqual(store.linkedPersons('telegram:user:42'), ['telegram:user:42', 'qq:user:7']);

    // After forgetting: telegram:user:42 sees ONLY keptImp; deleted secretImp cannot reappear.
    const after = memoriesInView(cfg, store, undefined, [tgEvent]);
    assert.deepEqual(after.development.map(m => m.id), [keptImp.id]);
    assert.deepEqual(after.listed, []);
  } finally { store.close(); }
});

test('existing SQLite v2 databases without person_links upgrade seamlessly in place', () => {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-v2-compat-'));
  const dbPath = join(dir, 'life.sqlite');
  try {
    // Create a v2 database and drop person_links to simulate a pre-change v2 DB.
    const initial = new Store(dbPath);
    initial.db.exec('DROP TABLE person_links;');
    assert.equal(Number(initial.db.prepare('PRAGMA user_version').get()!.user_version), 2);
    initial.close();

    // Reopening initializes person_links cleanly while preserving user_version=2.
    const reopened = new Store(dbPath);
    try {
      assert.equal(Number(reopened.db.prepare('PRAGMA user_version').get()!.user_version), 2);
      assert.equal(reopened.linkPersons('qq:user:7', 'telegram:user:42').created, true);
      assert.deepEqual(reopened.linkedPersons('qq:user:7'), ['qq:user:7', 'telegram:user:42']);
    } finally { reopened.close(); }

    const ro = new DatabaseSync(dbPath, { readOnly: true });
    try {
      assert.equal(Number(ro.prepare('SELECT count(*) AS n FROM person_links').get()!.n), 1);
    } finally { ro.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
