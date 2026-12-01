import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { loadConfig } from '../src/config.js';
import { createBackup } from '../src/backup.js';
import { Store } from '../src/store.js';
import { callControl, handleControl, requestControl, serveControl } from '../src/control.js';
import { event } from './helpers.js';

function collectFiles(dir: string, prefix = ''): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...collectFiles(join(dir, entry.name), rel));
    else out.push(rel);
  }
  return out.sort();
}

function setupWorkspace() {
  const dir = mkdtempSync(join(tmpdir(), 'qiuyue-backup-'));
  const base = JSON.parse(readFileSync(new URL('../config.example.json', import.meta.url), 'utf8'));
  const personaFile = 'persona.md';
  const systemPromptFile = 'system-prompt.md';
  const credentialsFile = 'credentials.json';
  writeFileSync(join(dir, personaFile), '# Qiuyue\nA singer with her own life.\n');
  writeFileSync(join(dir, systemPromptFile), 'Custom system prompt\n{{persona}}\n\n<!-- current-context -->\n');
  writeFileSync(join(dir, credentialsFile), JSON.stringify({ MODEL_API_KEY: 'SUPER_SECRET_KEY_NEVER_COPY' }));
  mkdirSync(join(dir, 'data', 'drawings', 'sub'), { recursive: true });
  writeFileSync(join(dir, 'data', 'drawings', 'moon.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]));
  writeFileSync(join(dir, 'data', 'drawings', 'sub', 'sketch.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 4, 5]));
  // Decoy credential files inside drawings/ must also never be copied!
  writeFileSync(join(dir, 'data', 'drawings', 'credentials.json'), '{"SECRET":"NO"}');
  symlinkSync(join(dir, credentialsFile), join(dir, 'data', 'drawings', 'linked-secret.txt'));
  const configPath = join(dir, 'config.json');
  writeFileSync(configPath, JSON.stringify({
    ...base,
    personaFile,
    systemPromptFile,
    credentialsFile,
    database: 'data/life.sqlite',
    socket: 'data/control.sock',
    apps: {
      ...base.apps,
      drawing: {
        ...base.apps.drawing,
        settings: { ...base.apps.drawing.settings, dir: 'data/drawings' },
      },
    },
  }));
  const cfg = loadConfig(configPath);
  return { dir, configPath, cfg };
}

test('createBackup performs online VACUUM INTO, copies config/prompts/drawings, writes manifest, and strictly excludes credentials', () => {
  const { dir, configPath, cfg } = setupWorkspace();
  const store = new Store(cfg.database, true);
  try {
    const ev = event(store, 'Live WAL event during backup');
    store.writeMemory({ kind: 'note', title: 'Moonlit walk', content: 'Quiet evening by the lake.', importance: 7, sources: [ev.id] }, false);
    const dest = join(dir, 'backups');
    const result = createBackup(configPath, cfg, dest, undefined, store);

    assert.equal(result.manifest.version, 1);
    assert.equal(result.manifest.database.method, 'vacuum-into');
    assert.ok(result.manifest.database.bytes > 0);
    assert.deepEqual(result.manifest.excluded, ['credentialsFile']);
    assert.equal(result.manifest.drawings.count, 2);
    assert.ok(result.manifest.files.includes('config.json'));
    assert.ok(result.manifest.files.includes('persona/persona.md'));
    assert.ok(result.manifest.files.includes('system-prompt/system-prompt.md'));

    // Verify backed-up SQLite DB opens cleanly and contains the live WAL data.
    const verifyDb = new DatabaseSync(join(result.backupDir, 'life.sqlite'), { readOnly: true });
    try {
      const rows = verifyDb.prepare('SELECT title FROM memories').all();
      assert.deepEqual(rows.map(r => r.title), ['Moonlit walk']);
    } finally { verifyDb.close(); }

    // Security check: credentialsFile and secret values must NEVER exist anywhere in the backup.
    const allFiles = collectFiles(result.backupDir);
    assert.ok(!allFiles.some(f => f.includes('credentials') || f.includes('linked-secret')));
    for (const rel of allFiles) {
      if (rel.endsWith('.sqlite') || rel.endsWith('.png')) continue;
      assert.doesNotMatch(readFileSync(join(result.backupDir, rel), 'utf8'), /SUPER_SECRET_KEY_NEVER_COPY/);
    }
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('createBackup rotates oldest backups cleanly when keepCount is set and ignores unrelated directories', async () => {
  const { dir, configPath, cfg } = setupWorkspace();
  const store = new Store(cfg.database, false);
  try {
    event(store, 'Seed');
    const dest = join(dir, 'backups');
    mkdirSync(join(dest, 'user-custom-folder'), { recursive: true });
    writeFileSync(join(dest, 'user-custom-folder', 'keep.txt'), 'do not touch');

    const b1 = createBackup(configPath, cfg, dest, 2, store);
    await new Promise(resolve => setTimeout(resolve, 10));
    const b2 = createBackup(configPath, cfg, dest, 2, store);
    await new Promise(resolve => setTimeout(resolve, 10));
    const b3 = createBackup(configPath, cfg, dest, 2, store);

    assert.equal(b1.pruned.length, 0);
    assert.equal(b2.pruned.length, 0);
    assert.equal(b3.pruned.length, 1);
    assert.equal(existsSync(b1.backupDir), false);
    assert.equal(existsSync(b2.backupDir), true);
    assert.equal(existsSync(b3.backupDir), true);
    assert.equal(existsSync(join(dest, 'user-custom-folder', 'keep.txt')), true);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('backup control command works both through live daemon socket and offline via requestControl', async () => {
  const { dir, configPath, cfg } = setupWorkspace();
  const store = new Store(cfg.database, false);
  event(store, 'Control backup event');
  const outLive = join(dir, 'live-backups');
  const outOffline = join(dir, 'offline-backups');
  const server = await serveControl(cfg.socket, req => handleControl(store, req, undefined, undefined, { config: cfg, configPath }));
  try {
    const live = await callControl(cfg.socket, { args: ['backup', '--out', outLive, '--keep', '1'] }) as { backupDir: string; manifest: { version: number } };
    assert.equal(live.manifest.version, 1);
    assert.equal(existsSync(join(live.backupDir, 'life.sqlite')), true);
  } finally {
    server.closeClients();
    await new Promise<void>(resolve => server.close(() => resolve()));
    store.close();
  }
  try {
    const offline = await requestControl(cfg, { args: ['backup', '--out', outOffline, '--keep', '2'] }, configPath) as { backupDir: string; manifest: { excluded: string[] } };
    assert.deepEqual(offline.manifest.excluded, ['credentialsFile']);
    assert.equal(existsSync(join(offline.backupDir, 'life.sqlite')), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
