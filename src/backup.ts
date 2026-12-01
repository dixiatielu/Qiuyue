import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { resolveDrawingsDirectory, type Config } from './config.js';
import type { Store } from './store.js';

export interface BackupManifest {
  version: 1;
  createdAt: string;
  configFile: string;
  database: { file: string; bytes: number; method: 'vacuum-into' };
  files: string[];
  drawings: { count: number; bytes: number };
  excluded: string[];
}

export interface BackupResult {
  backupDir: string;
  manifest: BackupManifest;
  pruned: string[];
}

const BACKUP_DIR_PATTERN = /^backup-\d{8}T\d{6}-\d{3}-[0-9a-f]{6}$/;

function formatBackupStamp(now: Date): string {
  const iso = now.toISOString(); // YYYY-MM-DDTHH:mm:ss.sssZ
  return `${iso.slice(0, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}T${iso.slice(11, 13)}${iso.slice(14, 16)}${iso.slice(17, 19)}-${iso.slice(20, 23)}`;
}

function isSensitiveFilename(name: string): boolean {
  return /^(?:credentials(?:\.[^/]+)?\.json|\.env(?:\..+)?)$/i.test(name);
}

function createCredentialGuard(credentialsFile: string): (candidate: string) => boolean {
  const resolvedCred = resolve(credentialsFile);
  let realCred = resolvedCred;
  try { if (existsSync(resolvedCred)) realCred = realpathSync(resolvedCred); } catch { /* ignore */ }
  return (candidate: string) => {
    const resolved = resolve(candidate);
    if (resolved === resolvedCred || resolved === realCred) return true;
    if (isSensitiveFilename(basename(resolved))) return true;
    try {
      if (existsSync(resolved)) {
        const real = realpathSync(resolved);
        if (real === resolvedCred || real === realCred || isSensitiveFilename(basename(real))) return true;
      }
    } catch { /* ignore */ }
    return false;
  };
}

function isSubPath(parent: string, child: string): boolean {
  const rel = relative(resolve(parent), resolve(child));
  return rel === '' || (!rel.startsWith('..') && !rel.startsWith('/'));
}

function copyDrawingsRecursive(
  srcDir: string,
  destDir: string,
  isCredential: (path: string) => boolean,
): { count: number; bytes: number } {
  if (!existsSync(srcDir)) return { count: 0, bytes: 0 };
  const rootStat = lstatSync(srcDir);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return { count: 0, bytes: 0 };
  let count = 0;
  let bytes = 0;
  const walk = (currentSrc: string, currentDest: string) => {
    for (const entry of readdirSync(currentSrc)) {
      const from = join(currentSrc, entry);
      if (isCredential(from)) continue;
      const stat = lstatSync(from);
      if (stat.isSymbolicLink()) continue;
      const to = join(currentDest, entry);
      if (stat.isDirectory()) {
        mkdirSync(to, { recursive: true, mode: 0o700 });
        walk(from, to);
      } else if (stat.isFile()) {
        mkdirSync(currentDest, { recursive: true, mode: 0o700 });
        copyFileSync(from, to);
        chmodSync(to, 0o600);
        count++;
        bytes += stat.size;
      }
    }
  };
  walk(srcDir, destDir);
  return { count, bytes };
}

function copySafeFile(src: string, dest: string, isCredential: (path: string) => boolean): boolean {
  if (!existsSync(src) || isCredential(src)) return false;
  const stat = lstatSync(src);
  if (!stat.isFile() || stat.isSymbolicLink()) return false;
  mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
  copyFileSync(src, dest);
  chmodSync(dest, 0o600);
  return true;
}

/**
 * Create an online-safe hot backup using SQLite `VACUUM INTO`, plus drawings/, config.json,
 * personaFile, and optional systemPromptFile. Strictly excludes credentialsFile.
 */
export function createBackup(
  configPath: string,
  config: Config,
  destDir?: string,
  keepCount?: number,
  store?: Store,
): BackupResult {
  if (keepCount !== undefined && (!Number.isSafeInteger(keepCount) || keepCount < 1)) {
    throw new Error('keepCount must be a positive integer.');
  }
  const resolvedConfigPath = resolve(configPath);
  const configBase = dirname(resolvedConfigPath);
  const drawingsDir = resolveDrawingsDirectory(config, configBase);
  const rootDir = resolve(destDir ?? join(configBase, 'data', 'backups'));
  if (existsSync(drawingsDir) && isSubPath(drawingsDir, rootDir)) {
    throw new Error('Backup destination directory must not be inside drawing.dir.');
  }
  const isCredential = createCredentialGuard(config.credentialsFile);
  mkdirSync(rootDir, { recursive: true, mode: 0o700 });

  const now = new Date();
  const folderName = `backup-${formatBackupStamp(now)}-${randomBytes(3).toString('hex')}`;
  const backupDir = join(rootDir, folderName);
  mkdirSync(backupDir, { recursive: true, mode: 0o700 });

  try {
    const dbDest = join(backupDir, 'life.sqlite');
    if (store) {
      store.db.prepare('VACUUM INTO ?').run(dbDest);
    } else {
      if (config.database === ':memory:' || !existsSync(config.database)) {
        throw new Error(`Database file does not exist: ${config.database}`);
      }
      const db = new DatabaseSync(config.database);
      try {
        db.exec('PRAGMA busy_timeout=5000');
        db.prepare('VACUUM INTO ?').run(dbDest);
      } finally {
        db.close();
      }
    }
    chmodSync(dbDest, 0o600);
    const dbBytes = statSync(dbDest).size;

    const files: string[] = [];
    let rawConfig: Record<string, unknown> = {};
    if (existsSync(resolvedConfigPath) && !isCredential(resolvedConfigPath)) {
      try { rawConfig = JSON.parse(readFileSync(resolvedConfigPath, 'utf8')) as Record<string, unknown>; } catch { /* copy raw file below */ }
      if (copySafeFile(resolvedConfigPath, join(backupDir, 'config.json'), isCredential)) {
        files.push('config.json');
      }
    }

    if (typeof rawConfig.personaFile === 'string' && rawConfig.personaFile.trim()) {
      const personaSrc = resolve(configBase, rawConfig.personaFile);
      const personaName = basename(personaSrc);
      const relDest = join('persona', personaName);
      if (copySafeFile(personaSrc, join(backupDir, relDest), isCredential)) {
        files.push(relDest);
      }
    }

    if (typeof rawConfig.systemPromptFile === 'string' && rawConfig.systemPromptFile.trim()) {
      const promptSrc = resolve(configBase, rawConfig.systemPromptFile);
      const promptName = basename(promptSrc);
      const relDest = join('system-prompt', promptName);
      if (copySafeFile(promptSrc, join(backupDir, relDest), isCredential)) {
        files.push(relDest);
      }
    }

    const drawings = copyDrawingsRecursive(drawingsDir, join(backupDir, 'drawings'), isCredential);

    const manifest: BackupManifest = {
      version: 1,
      createdAt: now.toISOString(),
      configFile: basename(resolvedConfigPath),
      database: { file: 'life.sqlite', bytes: dbBytes, method: 'vacuum-into' },
      files,
      drawings,
      excluded: ['credentialsFile'],
    };
    const manifestPath = join(backupDir, 'manifest.json');
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', { mode: 0o600 });

    const pruned: string[] = [];
    if (keepCount !== undefined) {
      const existing = readdirSync(rootDir)
        .filter(name => BACKUP_DIR_PATTERN.test(name) && existsSync(join(rootDir, name, 'manifest.json')))
        .sort();
      while (existing.length > keepCount) {
        const oldest = existing.shift()!;
        if (oldest === folderName) break;
        rmSync(join(rootDir, oldest), { recursive: true, force: true });
        pruned.push(oldest);
      }
    }

    return { backupDir, manifest, pruned };
  } catch (error) {
    rmSync(backupDir, { recursive: true, force: true });
    throw error;
  }
}
