import { existsSync, statSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { alive } from './process.js';
import { developmentKinds, isDevelopment, type Memory, type MemoryKind } from '../domain.js';
import type { Config } from '../config.js';
import { DrawingLibrary, type DrawingQuery } from '../plugins/gallery-store.js';
import {
  readConversationName,
  readDaemonActivity,
  readDevelopmentMemories,
  readLatestActorName,
  readMemoryCounts,
  readMemoryDetail,
  readMemoryRow,
  readScopeName,
  readSetting,
  readTraceRows,
  readWorkingContextMeta,
  type UsageGroup,
} from '../store/queries.js';
import { nonEphemeralEventSql, parse, transportEventSql } from '../store/schema.js';
import { estimateUsageCost, type PricingConfig } from './workbench.js';

export type AnalyticsWindow = '24h' | '7d' | '30d';

export interface RecallStats {
  spontaneous: number;
  deliberate: number;
  lastAt: number | null;
}

export interface MemoryListItem extends Memory {
  scopeName?: string;
  sourceCount: number;
  recalled: RecallStats;
  supersededBy: string[];
}

export interface MemoryQuery {
  kind?: string;
  scope?: string;
  query?: string;
  active?: 'active' | 'inactive' | 'all';
  fictional?: 'all' | 'real' | 'fiction';
  limit?: number;
  offset?: number;
}

export interface DiaryQuery {
  query?: string;
  includeFiction?: boolean;
  includeHistorical?: boolean;
  limit?: number;
  offset?: number;
}

export interface DiaryEntry extends MemoryListItem {
  day: string;
  sourcePreviews: { id: string; kind: string; at: number; text: string; conversationName?: string; actorName?: string }[];
}

export interface PersonSummary {
  personRef: string;
  name: string;
  platform: string;
  impressionCount: number;
  inViewCount: number;
  foldedCount: number;
  historicalImpressionCount: number;
  relatedMemoryCount: number;
  interactionCount: number;
  lastInteractionAt: number | null;
  firstInteractionAt: number | null;
  scopeCharsUsed: number;
  scopeCharsLimit: number;
  topImpressions: string[];
  linkedCount: number;
  linkedRefs: string[];
}

export interface AnalyticsUsageGroup extends UsageGroup {
  cacheHitRate: number | null;
  estimatedCost: number | null;
}

export interface UsageSeriesPoint {
  bucket: string;
  label: string;
  startAt: number;
  endAt: number;
  calls: number;
  errors: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  cacheHitRate: number | null;
  estimatedCost: number | null;
}

export interface PurposeBreakdown {
  purpose: 'thought' | 'review' | 'compaction';
  calls: number;
  measuredCalls: number;
  errors: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning: number | null;
  totalTokens: number;
  cacheHitRate: number | null;
  estimatedCost: number | null;
}

export interface TopUsageRequest {
  callId: string;
  at: number;
  owner: string;
  purpose: 'thought' | 'review' | 'compaction';
  provider: string;
  model: string;
  api: string;
  status: string;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning: number | null;
  totalTokens: number;
  cacheHitRate: number | null;
  estimatedCost: number | null;
  durationMs: number | null;
}

export interface ModelUsageReport {
  window: AnalyticsWindow;
  since: number;
  until: number;
  total: number;
  unclassified: number;
  currency: string;
  cost: { total: number; currency: string; coveredCalls: number; unpricedCalls: number } | null;
  totals: {
    calls: number;
    measuredCalls: number;
    success: number;
    errors: number;
    aborted: number;
    unfinished: number;
    unknownUsage: number;
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    reasoning: number | null;
    totalTokens: number;
    cacheHitRate: number | null;
    estimatedCost: number | null;
  };
  groups: UsageGroup[];
  modelGroups: AnalyticsUsageGroup[];
  byPurpose: PurposeBreakdown[];
  series: UsageSeriesPoint[];
  topRequests: TopUsageRequest[];
  cacheHealth: {
    overallRate: number | null;
    recentRate: number | null;
    baselineRate: number | null;
    delta: number | null;
    dropWarning: boolean;
    reason: 'drop' | 'low' | null;
  };
}

export interface HealthReport {
  status: 'ok' | 'warn' | 'bad';
  checkedAt: number;
  db: { exists: boolean; path: string; bytes: number; walBytes: number; shmBytes: number; totalBytes: number };
  pendingEvents: { pending: number; processing: number; oldestPendingAt: number | null; oldestPendingAgeMs: number | null };
  scopeUsage: {
    limit: number;
    totalScopes: number;
    nearCapCount: number;
    criticalCount: number;
    scopes: { scope: string; scopeName?: string; kind: string; charsUsed: number; limit: number; ratio: number; entryCount: number; status: 'ok' | 'warn' | 'bad' }[];
  };
  unknownActions: {
    count: number;
    items: { id: string; kind: string; conversation?: string; conversationName?: string; createdAt: number; resultSummary: string }[];
  };
  embeddingIndex: {
    enabled: boolean;
    model: string | null;
    recallableTotal: number;
    indexedCount: number;
    unindexedCount: number;
    unindexedSamples: { id: string; kind: string; title: string; createdAt: number }[];
    rejectedMemories: { memoryId: string; title?: string; kind?: string; active?: boolean; message: string; at: number }[];
    recentRecallErrors: number;
  };
  agingExperiences: {
    thresholdDays: number;
    zeroRecallTotal: number;
    agingZeroRecallCount: number;
    samples: { id: string; title: string; importance: number; createdAt: number; ageDays: number; fictional: boolean }[];
  };
  memorySummary: { activeTotal: number; historicalTotal: number; byKind: Record<string, number> };
}

const VALID_MEMORY_KINDS: readonly MemoryKind[] = ['experience', 'note', 'understanding', 'fiction', 'habit', 'practice', 'impression'];
const CHAR_COUNT = (text: string) => [...text].length;

function safeParse<T>(value: unknown, fallback: T): T {
  try { return parse<T>(value); } catch { return fallback; }
}

function normalizePurpose(owner: unknown, purpose: unknown): 'thought' | 'review' | 'compaction' {
  if (purpose === 'compaction') return 'compaction';
  if (purpose === 'review' || owner === 'review') return 'review';
  return 'thought';
}

function cacheRate(input: number, cacheRead: number, cacheWrite: number): number | null {
  const denom = input + cacheRead + cacheWrite;
  return denom > 0 ? Math.round((cacheRead / denom) * 10_000) / 10_000 : null;
}

function dayKey(ms: number): string {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function hourKey(ms: number): string {
  const d = new Date(ms);
  return `${dayKey(ms)} ${String(d.getHours()).padStart(2, '0')}:00`;
}

function splitPersonImpressions(entries: Memory[], personChars: number): { inView: Set<string>; usedChars: number } {
  const ordered = [...entries].sort((a, b) => b.importance - a.importance || b.createdAt - a.createdAt);
  let used = 0;
  const inView = new Set<string>();
  for (const entry of ordered) {
    const len = CHAR_COUNT(entry.content);
    if (used && used + len > personChars) continue;
    used += len;
    inView.add(entry.id);
  }
  return { inView, usedChars: used };
}

function fileSize(path: string): number {
  try { return existsSync(path) ? statSync(path).size : 0; } catch { return 0; }
}

interface PersonLinkEdge { personA: string; personB: string; createdAt: number }

/** Read person_links safely; legacy SQLite v2 databases without the table return empty arrays. */
function readPersonLinkGraph(db: DatabaseSync): { edges: PersonLinkEdge[]; adj: Map<string, Set<string>> } {
  const hasTable = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='person_links'").get();
  const adj = new Map<string, Set<string>>();
  if (!hasTable) return { edges: [], adj };
  const edges: PersonLinkEdge[] = db.prepare('SELECT person_a, person_b, created_at FROM person_links ORDER BY person_a, person_b')
    .all()
    .map(row => ({ personA: String(row.person_a), personB: String(row.person_b), createdAt: Number(row.created_at) }));
  for (const { personA, personB } of edges) {
    let aSet = adj.get(personA);
    if (!aSet) { aSet = new Set(); adj.set(personA, aSet); }
    aSet.add(personB);
    let bSet = adj.get(personB);
    if (!bSet) { bSet = new Set(); adj.set(personB, bSet); }
    bSet.add(personA);
  }
  return { edges, adj };
}

function linkedPeersOf(adj: Map<string, Set<string>>, start: string): string[] {
  if (!adj.has(start)) return [];
  const visited = new Set<string>([start]);
  const queue = [start];
  while (queue.length) {
    const cur = queue.shift()!;
    for (const next of adj.get(cur) ?? []) {
      if (!visited.has(next)) { visited.add(next); queue.push(next); }
    }
  }
  visited.delete(start);
  return [...visited].sort();
}

function emptyUsageReport(now: number, window: AnalyticsWindow, pricing?: PricingConfig): ModelUsageReport {
  const spanMs = window === '30d' ? 30 * 86_400_000 : window === '7d' ? 7 * 86_400_000 : 86_400_000;
  return {
    window,
    since: now - spanMs,
    until: now,
    total: 0,
    unclassified: 0,
    currency: pricing?.currency ?? 'USD',
    cost: null,
    totals: {
      calls: 0, measuredCalls: 0, success: 0, errors: 0, aborted: 0, unfinished: 0, unknownUsage: 0,
      input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: null, totalTokens: 0, cacheHitRate: null, estimatedCost: null,
    },
    groups: [],
    modelGroups: [],
    byPurpose: (['thought', 'review', 'compaction'] as const).map(purpose => ({
      purpose, calls: 0, measuredCalls: 0, errors: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0,
      reasoning: null, totalTokens: 0, cacheHitRate: null, estimatedCost: null,
    })),
    series: [],
    topRequests: [],
    cacheHealth: { overallRate: null, recentRate: null, baselineRate: null, delta: null, dropWarning: false, reason: null },
  };
}

/**
 * Reads the life database without the daemon lease and never writes to it, so the page can look while the daemon runs or after it stops.
 * Shares read-only SQL queries with Store via src/store/queries.ts; changes to memory go through management commands (ADR-0003, ADR-0020).
 */
export class LifeReader {
  constructor(private path: string) {}
  private read<T>(work: (db: DatabaseSync) => T, fallback: T): T {
    if (!existsSync(this.path)) return fallback;
    const db = new DatabaseSync(this.path, { readOnly: true });
    try {
      if (Number(db.prepare('PRAGMA user_version').get()!.user_version) !== 2) throw new Error('Database identity format needs migration. Stop the daemon and run identities migrate --config <path>.');
      db.exec('PRAGMA busy_timeout=2000'); return work(db);
    } finally { db.close(); }
  }
  private gallery<T>(dir: string, work: (library: DrawingLibrary) => T, fallback: T) {
    return this.read(db => work(new DrawingLibrary(db, readSetting<string>(db, 'galleryDirectory') ?? dir)), fallback);
  }
  drawings(dir: string, query: DrawingQuery) {
    return this.gallery(dir, library => ({ ...library.search(query), stats: library.stats() }), { items: [], total: 0, nextOffset: null, stats: { total: 0, bytes: 0, archived: 0, missing: 0, needsDescription: 0 } });
  }
  drawing(dir: string, id: string) { return this.gallery(dir, library => library.detail(id), undefined); }
  drawingImage(dir: string, id: string, thumbnail = false) {
    return this.gallery(dir, library => library.get(id) ? library.image(id, thumbnail) : undefined, undefined);
  }
  daemon(): { pid: number } | undefined { return this.read(db => readSetting<{ pid: number }>(db, 'daemon'), undefined); }
  /** The working context the next start would continue, if its identity and the current management generation still match. */
  workingContext() { return this.read(db => readWorkingContextMeta(db), undefined); }
  /** What a restart now would cut short: a review under way, or a model call the live view may not show yet. */
  activity(now = Date.now()) {
    return this.read(db => readDaemonActivity(db, now, alive), { reviewing: undefined, lastTrace: undefined, callStarting: false });
  }
  /** The digital life's own development in use, by kind and scope (ADR-0012). */
  development(): (Memory & { scopeName?: string })[] {
    return this.read(db => readDevelopmentMemories(db), []);
  }
  /** A memory with full provenance: older versions it replaced, newer versions that replaced it, dependents citing it, and recall stats. */
  memory(memoryId: string) {
    return this.read(db => {
      const base = readMemoryDetail(db, memoryId);
      if (!base) return undefined;
      const supersededBy = db.prepare('SELECT id, kind, title, active, created_at FROM memories WHERE supersedes=? ORDER BY created_at DESC').all(memoryId).map(row => ({
        id: String(row.id), kind: String(row.kind), title: String(row.title), active: Boolean(row.active), createdAt: Number(row.created_at),
      }));
      const dependents = db.prepare("SELECT m.id, m.kind, m.title, m.active, m.created_at FROM sources s JOIN memories m ON m.id=s.owner_id WHERE s.source_id=? AND m.id!=? ORDER BY m.created_at DESC LIMIT 40").all(memoryId, memoryId).map(row => ({
        id: String(row.id), kind: String(row.kind), title: String(row.title), active: Boolean(row.active), createdAt: Number(row.created_at),
      }));
      const recallRow = db.prepare('SELECT spontaneous, deliberate, last_at FROM memory_recalls WHERE memory_id=?').get(memoryId);
      const recallStats: RecallStats = recallRow
        ? { spontaneous: Number(recallRow.spontaneous), deliberate: Number(recallRow.deliberate), lastAt: Number(recallRow.last_at) }
        : { spontaneous: 0, deliberate: 0, lastAt: null };
      const sources = base.sources.map(src => {
        if (src.id.startsWith('e:')) {
          const ev = db.prepare('SELECT conversation_ref, actor_ref, source FROM events WHERE id=?').get(src.id);
          if (ev) {
            const evSource = ev.source ? safeParse<Record<string, any>>(ev.source, {}) : {};
            const conversation = ev.conversation_ref ? String(ev.conversation_ref) : undefined;
            const actorName = typeof evSource.actorName === 'string' ? evSource.actorName : ev.actor_ref ? readLatestActorName(db, String(ev.actor_ref)) : undefined;
            const conversationName = typeof evSource.conversationName === 'string' ? evSource.conversationName : conversation ? readConversationName(db, conversation) : undefined;
            return { ...src, ...(conversation ? { conversation } : {}), ...(conversationName ? { conversationName } : {}), ...(actorName ? { actorName } : {}) };
          }
        } else if (src.id.startsWith('m:')) {
          const mem = db.prepare('SELECT active, content FROM memories WHERE id=?').get(src.id);
          if (mem) return { ...src, active: Boolean(mem.active), snippet: String(mem.content).slice(0, 300) };
        }
        return src;
      });
      return { ...base, sources, supersededBy, dependents, recallStats };
    }, undefined);
  }
  counts(): Record<string, number> { return this.read(db => readMemoryCounts(db), {}); }

  /** Browse & search all active and historical memories with filtering by kind, scope, activity state, fiction, and query. */
  memories(query: MemoryQuery = {}) {
    return this.read(db => {
      const activeMode = query.active ?? 'active';
      const fictionalMode = query.fictional ?? 'all';
      const limit = Math.min(Math.max(1, Number(query.limit) || 40), 200);
      const offset = Math.max(0, Number(query.offset) || 0);
      const kind = query.kind && (VALID_MEMORY_KINDS as readonly string[]).includes(query.kind) ? query.kind : undefined;
      const scopeFilter = query.scope?.trim() || undefined;
      const needle = query.query?.trim().toLowerCase() || '';

      const recalls = new Map<string, RecallStats>();
      for (const row of db.prepare('SELECT memory_id, spontaneous, deliberate, last_at FROM memory_recalls').all()) {
        recalls.set(String(row.memory_id), { spontaneous: Number(row.spontaneous), deliberate: Number(row.deliberate), lastAt: Number(row.last_at) });
      }
      const supersededByMap = new Map<string, string[]>();
      for (const row of db.prepare('SELECT id, supersedes FROM memories WHERE supersedes IS NOT NULL').all()) {
        const prev = String(row.supersedes);
        const list = supersededByMap.get(prev);
        if (list) list.push(String(row.id));
        else supersededByMap.set(prev, [String(row.id)]);
      }

      const scopeNameCache = new Map<string, string | undefined>();
      const resolveScopeName = (scope: string) => {
        if (!scopeNameCache.has(scope)) scopeNameCache.set(scope, readScopeName(db, scope));
        return scopeNameCache.get(scope);
      };

      const rows = db.prepare('SELECT * FROM memories ORDER BY created_at DESC, rowid DESC').all();
      const countsByKind: Record<string, number> = {};
      const scopeCounts = new Map<string, number>();
      let activeTotal = 0;
      let historicalTotal = 0;

      const matched: MemoryListItem[] = [];
      for (const row of rows) {
        const active = Boolean(row.active);
        if (active) activeTotal++; else historicalTotal++;

        if (activeMode === 'active' && !active) continue;
        if (activeMode === 'inactive' && active) continue;

        const rowKind = String(row.kind);
        countsByKind[rowKind] = (countsByKind[rowKind] ?? 0) + 1;
        const rowScope = row.scope ? String(row.scope) : undefined;
        if (rowScope) scopeCounts.set(rowScope, (scopeCounts.get(rowScope) ?? 0) + 1);

        if (kind && rowKind !== kind) continue;
        if (fictionalMode === 'real' && Boolean(row.fictional)) continue;
        if (fictionalMode === 'fiction' && !Boolean(row.fictional)) continue;

        const scopeName = rowScope ? resolveScopeName(rowScope) : undefined;
        if (scopeFilter) {
          if (scopeFilter === '__unscoped__') { if (rowScope) continue; }
          else if (rowScope !== scopeFilter && !(rowScope?.toLowerCase().includes(scopeFilter.toLowerCase()) || scopeName?.toLowerCase().includes(scopeFilter.toLowerCase()))) continue;
        }

        if (needle) {
          const hay = `${row.id}\n${row.title}\n${row.content}\n${row.subjects}\n${rowScope ?? ''}\n${scopeName ?? ''}`.toLowerCase();
          if (!hay.includes(needle)) continue;
        }

        const memory = readMemoryRow(db, row);
        matched.push({
          ...memory,
          ...(scopeName ? { scopeName } : {}),
          sourceCount: memory.sources.length,
          recalled: recalls.get(memory.id) ?? { spontaneous: 0, deliberate: 0, lastAt: null },
          supersededBy: supersededByMap.get(memory.id) ?? [],
        });
      }

      const items = matched.slice(offset, offset + limit);
      const scopes = [...scopeCounts.entries()]
        .map(([scope, count]) => ({ scope, ...(resolveScopeName(scope) ? { scopeName: resolveScopeName(scope) } : {}), count }))
        .sort((a, b) => b.count - a.count || a.scope.localeCompare(b.scope))
        .slice(0, 60);

      return {
        items,
        total: matched.length,
        nextOffset: offset + items.length < matched.length ? offset + items.length : null,
        countsByKind,
        activeTotal,
        historicalTotal,
        scopes,
      };
    }, { items: [], total: 0, nextOffset: null, countsByKind: {}, activeTotal: 0, historicalTotal: 0, scopes: [] });
  }

  /** Diary timeline of Qiuyue's `note` memories, ordered newest first with lightweight source previews. */
  diary(query: DiaryQuery = {}) {
    return this.read(db => {
      const includeFiction = query.includeFiction !== false;
      const includeHistorical = query.includeHistorical === true;
      const needle = query.query?.trim().toLowerCase() || '';
      const limit = Math.min(Math.max(1, Number(query.limit) || 30), 100);
      const offset = Math.max(0, Number(query.offset) || 0);

      const allRows = db.prepare("SELECT * FROM memories WHERE kind='note' ORDER BY created_at DESC, rowid DESC").all();
      let activeCount = 0; let historicalCount = 0; let fictionalCount = 0;
      let latestAt: number | null = null; let earliestAt: number | null = null;

      for (const row of allRows) {
        const at = Number(row.created_at);
        if (Boolean(row.active)) activeCount++; else historicalCount++;
        if (Boolean(row.fictional)) fictionalCount++;
        if (latestAt === null || at > latestAt) latestAt = at;
        if (earliestAt === null || at < earliestAt) earliestAt = at;
      }

      const filtered = allRows.filter(row => {
        if (!includeHistorical && !Boolean(row.active)) return false;
        if (!includeFiction && Boolean(row.fictional)) return false;
        if (needle) {
          const hay = `${row.title}\n${row.content}\n${row.subjects}`.toLowerCase();
          if (!hay.includes(needle)) return false;
        }
        return true;
      });

      const pageRows = filtered.slice(offset, offset + limit);
      const items: DiaryEntry[] = pageRows.map(row => {
        const memory = readMemoryRow(db, row);
        const recallRow = db.prepare('SELECT spontaneous, deliberate, last_at FROM memory_recalls WHERE memory_id=?').get(memory.id);
        const recalled: RecallStats = recallRow
          ? { spontaneous: Number(recallRow.spontaneous), deliberate: Number(recallRow.deliberate), lastAt: Number(recallRow.last_at) }
          : { spontaneous: 0, deliberate: 0, lastAt: null };
        const supersededBy = db.prepare('SELECT id FROM memories WHERE supersedes=?').all(memory.id).map(r => String(r.id));
        const sourcePreviews = memory.sources.slice(0, 6).map(id => {
          if (id.startsWith('e:')) {
            const ev = db.prepare('SELECT id, kind, at, text, conversation_ref, actor_ref, source FROM events WHERE id=?').get(id);
            if (ev) {
              const evSource = ev.source ? safeParse<Record<string, any>>(ev.source, {}) : {};
              const conversation = ev.conversation_ref ? String(ev.conversation_ref) : undefined;
              const conversationName = typeof evSource.conversationName === 'string' ? evSource.conversationName : conversation ? readConversationName(db, conversation) : undefined;
              const actorName = typeof evSource.actorName === 'string' ? evSource.actorName : ev.actor_ref ? readLatestActorName(db, String(ev.actor_ref)) : undefined;
              return { id, kind: String(ev.kind), at: Number(ev.at), text: String(ev.text).slice(0, 220), ...(conversationName ? { conversationName } : {}), ...(actorName ? { actorName } : {}) };
            }
          }
          const mem = db.prepare('SELECT id, kind, title, created_at FROM memories WHERE id=?').get(id);
          if (mem) return { id, kind: String(mem.kind), at: Number(mem.created_at), text: String(mem.title) };
          return { id, kind: 'missing', at: 0, text: '' };
        });
        return {
          ...memory,
          sourceCount: memory.sources.length,
          recalled,
          supersededBy,
          day: dayKey(memory.createdAt),
          sourcePreviews,
        };
      });

      return {
        items,
        total: filtered.length,
        nextOffset: offset + items.length < filtered.length ? offset + items.length : null,
        stats: { total: allRows.length, active: activeCount, historical: historicalCount, fictional: fictionalCount, latestAt, earliestAt },
      };
    }, { items: [], total: 0, nextOffset: null, stats: { total: 0, active: 0, historical: 0, fictional: 0, latestAt: null, earliestAt: null } });
  }

  /** Aggregated People directory combining impressions, folded impressionIndex counts, related memories, and event activity. */
  people(options: { query?: string; personChars?: number; scopeChars?: number } = {}) {
    return this.read(db => {
      const personChars = options.personChars ?? 600;
      const scopeChars = options.scopeChars ?? 2000;
      const needle = options.query?.trim().toLowerCase() || '';

      const impressionsByPerson = new Map<string, Memory[]>();
      const historicalImpressions = new Map<string, number>();
      const relatedMemories = new Map<string, number>();

      for (const row of db.prepare('SELECT * FROM memories ORDER BY created_at DESC').all()) {
        const kind = String(row.kind);
        const active = Boolean(row.active);
        const scope = row.scope ? String(row.scope) : undefined;
        if (kind === 'impression' && scope?.startsWith('person:')) {
          const ref = scope.slice('person:'.length);
          if (active) {
            const list = impressionsByPerson.get(ref);
            const mem = readMemoryRow(db, row);
            if (list) list.push(mem); else impressionsByPerson.set(ref, [mem]);
          } else {
            historicalImpressions.set(ref, (historicalImpressions.get(ref) ?? 0) + 1);
          }
          continue;
        }
        if (active) {
          const subjects = safeParse<string[]>(row.subjects, []);
          for (const subject of subjects) {
            if (typeof subject === 'string' && subject.includes(':user:')) {
              relatedMemories.set(subject, (relatedMemories.get(subject) ?? 0) + 1);
            }
          }
        }
      }

      const interactions = new Map<string, { count: number; lastAt: number; firstAt: number }>();
      for (const row of db.prepare(`SELECT actor_ref, count(*) AS n, max(at) AS last_at, min(at) AS first_at FROM events WHERE actor_ref IS NOT NULL AND coalesce(json_extract(source,'$.own'),0)=0 AND ${nonEphemeralEventSql} AND NOT ${transportEventSql} GROUP BY actor_ref`).all()) {
        const ref = String(row.actor_ref);
        interactions.set(ref, { count: Number(row.n), lastAt: Number(row.last_at), firstAt: Number(row.first_at) });
      }

      const { adj } = readPersonLinkGraph(db);
      const allRefs = new Set<string>([
        ...impressionsByPerson.keys(),
        ...historicalImpressions.keys(),
        ...relatedMemories.keys(),
        ...interactions.keys(),
        ...adj.keys(),
      ]);

      const people: PersonSummary[] = [];
      for (const personRef of allRefs) {
        const activeList = impressionsByPerson.get(personRef) ?? [];
        const { inView } = splitPersonImpressions(activeList, personChars);
        const scopeCharsUsed = activeList.reduce((sum, entry) => sum + CHAR_COUNT(entry.content), 0);
        const name = readLatestActorName(db, personRef) ?? personRef.split(':').at(-1) ?? personRef;
        const platform = personRef.split(':')[0] ?? 'unknown';
        const activity = interactions.get(personRef);
        const linkedRefs = linkedPeersOf(adj, personRef);
        const topImpressions = [...activeList]
          .sort((a, b) => b.importance - a.importance || b.createdAt - a.createdAt)
          .slice(0, 3)
          .map(entry => entry.title);

        if (needle) {
          const hay = `${name}\n${personRef}\n${linkedRefs.join('\n')}\n${activeList.map(e => `${e.title} ${e.content}`).join('\n')}`.toLowerCase();
          if (!hay.includes(needle)) continue;
        }

        people.push({
          personRef,
          name,
          platform,
          impressionCount: activeList.length,
          inViewCount: inView.size,
          foldedCount: Math.max(0, activeList.length - inView.size),
          historicalImpressionCount: historicalImpressions.get(personRef) ?? 0,
          relatedMemoryCount: relatedMemories.get(personRef) ?? 0,
          interactionCount: activity?.count ?? 0,
          lastInteractionAt: activity?.lastAt ?? null,
          firstInteractionAt: activity?.firstAt ?? null,
          scopeCharsUsed,
          scopeCharsLimit: scopeChars,
          topImpressions,
          linkedCount: linkedRefs.length,
          linkedRefs,
        });
      }

      people.sort((a, b) =>
        (b.impressionCount > 0 ? 1 : 0) - (a.impressionCount > 0 ? 1 : 0)
        || (b.lastInteractionAt ?? 0) - (a.lastInteractionAt ?? 0)
        || b.impressionCount - a.impressionCount
        || b.relatedMemoryCount - a.relatedMemoryCount
        || a.name.localeCompare(b.name),
      );

      return { people, total: people.length };
    }, { people: [], total: 0 });
  }

  /** Full person profile: active impressions, folded impressionIndex, historical impressions, related memories, and interaction summary. */
  personDetail(personRef: string, options: { personChars?: number; scopeChars?: number } = {}) {
    return this.read(db => {
      const personChars = options.personChars ?? 600;
      const scopeChars = options.scopeChars ?? 2000;
      const scope = `person:${personRef}`;

      const impressionRows = db.prepare("SELECT * FROM memories WHERE kind='impression' AND scope=? ORDER BY importance DESC, created_at DESC").all(scope);
      const activeImpressions: Memory[] = [];
      const historicalImpressions: Memory[] = [];
      for (const row of impressionRows) {
        const mem = readMemoryRow(db, row);
        if (mem.active) activeImpressions.push(mem);
        else historicalImpressions.push(mem);
      }

      const { inView, usedChars: personCharsUsed } = splitPersonImpressions(activeImpressions, personChars);
      const scopeCharsUsed = activeImpressions.reduce((sum, entry) => sum + CHAR_COUNT(entry.content), 0);

      const enrich = (mem: Memory) => {
        const recallRow = db.prepare('SELECT spontaneous, deliberate, last_at FROM memory_recalls WHERE memory_id=?').get(mem.id);
        return {
          ...mem,
          inView: inView.has(mem.id),
          sourceCount: mem.sources.length,
          recalled: recallRow
            ? { spontaneous: Number(recallRow.spontaneous), deliberate: Number(recallRow.deliberate), lastAt: Number(recallRow.last_at) }
            : { spontaneous: 0, deliberate: 0, lastAt: null },
        };
      };

      const impressions = activeImpressions.map(enrich);
      const impressionIndex = impressions.filter(item => !item.inView).map(item => ({ id: item.id, title: item.title, importance: item.importance, createdAt: item.createdAt, chars: CHAR_COUNT(item.content) }));

      const relatedRows = db.prepare("SELECT * FROM memories WHERE kind!='impression' AND EXISTS (SELECT 1 FROM json_each(subjects) WHERE value=?) ORDER BY active DESC, created_at DESC LIMIT 60").all(personRef);
      const relatedMemories = relatedRows.map(row => {
        const mem = readMemoryRow(db, row);
        const recallRow = db.prepare('SELECT spontaneous, deliberate, last_at FROM memory_recalls WHERE memory_id=?').get(mem.id);
        return {
          ...mem,
          sourceCount: mem.sources.length,
          recalled: recallRow
            ? { spontaneous: Number(recallRow.spontaneous), deliberate: Number(recallRow.deliberate), lastAt: Number(recallRow.last_at) }
            : { spontaneous: 0, deliberate: 0, lastAt: null },
        };
      });

      const agg = db.prepare(`SELECT count(*) AS n, max(at) AS last_at, min(at) AS first_at FROM events WHERE actor_ref=? AND coalesce(json_extract(source,'$.own'),0)=0 AND ${nonEphemeralEventSql} AND NOT ${transportEventSql}`).get(personRef);
      const convRows = db.prepare(`SELECT conversation_ref, count(*) AS n, max(at) AS last_at FROM events WHERE actor_ref=? AND conversation_ref IS NOT NULL AND coalesce(json_extract(source,'$.own'),0)=0 AND ${nonEphemeralEventSql} AND NOT ${transportEventSql} GROUP BY conversation_ref ORDER BY last_at DESC LIMIT 12`).all(personRef);
      const conversations = convRows.map(row => {
        const ref = String(row.conversation_ref);
        return { ref, name: readConversationName(db, ref) ?? ref, count: Number(row.n), lastAt: Number(row.last_at) };
      });
      const recentEventRows = db.prepare(`SELECT id, kind, at, text, conversation_ref, source FROM events WHERE actor_ref=? AND coalesce(json_extract(source,'$.own'),0)=0 AND ${nonEphemeralEventSql} AND NOT ${transportEventSql} ORDER BY at DESC LIMIT 20`).all(personRef);
      const recentEvents = recentEventRows.map(row => {
        const conversation = row.conversation_ref ? String(row.conversation_ref) : undefined;
        const evSource = row.source ? safeParse<Record<string, any>>(row.source, {}) : {};
        const conversationName = typeof evSource.conversationName === 'string' ? evSource.conversationName : conversation ? readConversationName(db, conversation) : undefined;
        return { id: String(row.id), kind: String(row.kind), at: Number(row.at), text: String(row.text).slice(0, 400), ...(conversation ? { conversation } : {}), ...(conversationName ? { conversationName } : {}) };
      });

      const { edges, adj } = readPersonLinkGraph(db);
      const linkedPeers = linkedPeersOf(adj, personRef);
      const directSet = adj.get(personRef) ?? new Set<string>();
      const linkedAccounts = linkedPeers.map(ref => ({
        personRef: ref,
        name: readLatestActorName(db, ref) ?? ref.split(':').at(-1) ?? ref,
        platform: ref.split(':')[0] ?? 'unknown',
        direct: directSet.has(ref),
      }));
      const directLinks = edges.filter(edge => edge.personA === personRef || edge.personB === personRef);

      const interactionTotal = Number(agg?.n ?? 0);
      if (!activeImpressions.length && !historicalImpressions.length && !relatedMemories.length && !interactionTotal && !linkedPeers.length) return undefined;

      const name = readLatestActorName(db, personRef) ?? personRef.split(':').at(-1) ?? personRef;
      return {
        personRef,
        name,
        platform: personRef.split(':')[0] ?? 'unknown',
        scopeCharsUsed,
        scopeCharsLimit: scopeChars,
        personCharsUsed,
        personCharsLimit: personChars,
        impressions,
        impressionIndex,
        historicalImpressions: historicalImpressions.map(mem => ({ ...mem, sourceCount: mem.sources.length })),
        relatedMemories,
        linkedAccounts,
        directLinks,
        interactions: {
          total: interactionTotal,
          firstAt: agg?.first_at ? Number(agg.first_at) : null,
          lastAt: agg?.last_at ? Number(agg.last_at) : null,
          conversations,
          recentEvents,
        },
      };
    }, undefined);
  }

  /** Recent non-transport events for replay draft creation when browsing offline or historical moments. */
  recentEvents(limit = 40) {
    return this.read(db => {
      const capped = Math.min(Math.max(1, Number(limit) || 40), 150);
      const rows = db.prepare(`SELECT id, kind, at, text, status, conversation_ref, actor_ref, source FROM events WHERE NOT ${transportEventSql} AND ${nonEphemeralEventSql} ORDER BY at DESC LIMIT ?`).all(capped);
      return rows.map(row => {
        const conversation = row.conversation_ref ? String(row.conversation_ref) : undefined;
        const actor = row.actor_ref ? String(row.actor_ref) : undefined;
        const evSource = row.source ? safeParse<Record<string, any>>(row.source, {}) : {};
        const conversationName = typeof evSource.conversationName === 'string' ? evSource.conversationName : conversation ? readConversationName(db, conversation) : undefined;
        const actorName = typeof evSource.actorName === 'string' ? evSource.actorName : actor ? readLatestActorName(db, actor) : undefined;
        return {
          id: String(row.id),
          kind: String(row.kind),
          at: Number(row.at),
          text: String(row.text).slice(0, 500),
          status: String(row.status),
          ...(conversation ? { conversation } : {}),
          ...(conversationName ? { conversationName } : {}),
          ...(actor ? { actor } : {}),
          ...(actorName ? { actorName } : {}),
        };
      });
    }, []);
  }

  /** Extended model usage analytics: 24h/7d/30d windows, daily/hourly series, purpose breakdown, cache-hit health, top requests, and optional cost estimates. */
  modelUsage(now = Date.now(), options: { window?: AnalyticsWindow; pricing?: PricingConfig } = {}): ModelUsageReport {
    const window: AnalyticsWindow = options.window === '7d' || options.window === '30d' ? options.window : '24h';
    const pricing = options.pricing;
    return this.read(db => {
      const spanMs = window === '30d' ? 30 * 86_400_000 : window === '7d' ? 7 * 86_400_000 : 86_400_000;
      const since = now - spanMs;
      const traceLookback = since - 3_600_000;

      const startedAtByCall = new Map<string, number>();
      const requests = new Map<string, Record<string, any>>();
      for (const row of db.prepare("SELECT at, kind, data FROM trace WHERE at>=? AND kind IN ('model_request_started','model_request_finished') ORDER BY id").all(traceLookback)) {
        const item = safeParse<Record<string, any>>(row.data, {});
        if (typeof item.callId !== 'string') continue;
        if (row.kind === 'model_request_started' && !startedAtByCall.has(item.callId)) {
          startedAtByCall.set(item.callId, Number(row.at));
        }
        requests.set(item.callId, { ...requests.get(item.callId), ...item, _traceAt: Number(row.at) });
      }

      // Build continuous time-series buckets for the requested window.
      const buckets = new Map<string, UsageSeriesPoint>();
      const bucketOrder: string[] = [];
      if (window === '24h') {
        const startHour = new Date(since);
        startHour.setMinutes(0, 0, 0);
        for (let t = startHour.getTime(); t <= now; t += 3_600_000) {
          const key = hourKey(t);
          if (buckets.has(key)) continue;
          bucketOrder.push(key);
          buckets.set(key, {
            bucket: key,
            label: `${String(new Date(t).getHours()).padStart(2, '0')}:00`,
            startAt: t,
            endAt: t + 3_600_000,
            calls: 0, errors: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cacheHitRate: null, estimatedCost: null,
          });
        }
      } else {
        const days = window === '30d' ? 30 : 7;
        const today = new Date(now);
        today.setHours(0, 0, 0, 0);
        for (let i = days - 1; i >= 0; i--) {
          const d = new Date(today.getTime() - i * 86_400_000);
          const key = dayKey(d.getTime());
          bucketOrder.push(key);
          buckets.set(key, {
            bucket: key,
            label: `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`,
            startAt: d.getTime(),
            endAt: d.getTime() + 86_400_000,
            calls: 0, errors: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cacheHitRate: null, estimatedCost: null,
          });
        }
      }

      const groups = new Map<string, AnalyticsUsageGroup>();
      const purposeMap = new Map<'thought' | 'review' | 'compaction', PurposeBreakdown>();
      for (const p of ['thought', 'review', 'compaction'] as const) {
        purposeMap.set(p, {
          purpose: p, calls: 0, measuredCalls: 0, errors: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0,
          reasoning: null, totalTokens: 0, cacheHitRate: null, estimatedCost: null,
        });
      }

      const totals = {
        calls: 0, measuredCalls: 0, success: 0, errors: 0, aborted: 0, unfinished: 0, unknownUsage: 0,
        input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: null as number | null, totalTokens: 0,
        cacheHitRate: null as number | null, estimatedCost: null as number | null,
      };
      let total = 0;
      let unclassified = 0;
      let coveredCalls = 0;
      let unpricedCalls = 0;
      let totalCost = 0;
      const topCandidates: TopUsageRequest[] = [];

      for (const row of db.prepare('SELECT id, at FROM calls WHERE at>=? AND at<=? ORDER BY at ASC').all(since, now)) {
        total++;
        const callId = String(row.id);
        const callAt = Number(row.at);
        const item = requests.get(callId);
        if (!item) { unclassified++; continue; }

        const owner = String(item.owner ?? 'main');
        const rawPurpose = String(item.purpose ?? 'thought');
        const provider = String(item.provider ?? 'unknown');
        const model = String(item.model ?? 'unknown');
        const api = String(item.api ?? '');
        const normPurpose = normalizePurpose(owner, rawPurpose);
        const status = typeof item.status === 'string' ? item.status : 'unfinished';

        const key = JSON.stringify([owner, rawPurpose, provider, model, api]);
        let group = groups.get(key);
        if (!group) {
          group = {
            owner, purpose: rawPurpose, provider, model, api,
            calls: 0, success: 0, errors: 0, aborted: 0, unfinished: 0, unknownUsage: 0,
            measuredCalls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: null,
            cacheHitRate: null, estimatedCost: null,
          };
          groups.set(key, group);
        }

        const pBucket = purposeMap.get(normPurpose)!;
        const bKey = window === '24h' ? hourKey(callAt) : dayKey(callAt);
        const seriesBucket = buckets.get(bKey);

        group.calls++;
        pBucket.calls++;
        totals.calls++;
        if (seriesBucket) seriesBucket.calls++;

        if (status === 'success') { group.success++; totals.success++; }
        else if (status === 'error') { group.errors++; pBucket.errors++; totals.errors++; if (seriesBucket) seriesBucket.errors++; }
        else if (status === 'aborted') { group.aborted++; totals.aborted++; }
        else { group.unfinished++; totals.unfinished++; }

        const usage = item.usage;
        if (!usage || !['input', 'output', 'cacheRead', 'cacheWrite'].every(field => Number.isFinite(usage[field]) && usage[field] >= 0)) {
          group.unknownUsage++;
          totals.unknownUsage++;
          continue;
        }

        const input = Number(usage.input);
        const output = Number(usage.output);
        const cacheRead = Number(usage.cacheRead);
        const cacheWrite = Number(usage.cacheWrite);
        const reasoning = Number.isFinite(usage.reasoning) && usage.reasoning >= 0 ? Number(usage.reasoning) : null;
        const reqTotal = input + output + cacheRead + cacheWrite;

        group.measuredCalls++;
        group.input += input; group.output += output; group.cacheRead += cacheRead; group.cacheWrite += cacheWrite;
        if (reasoning !== null) group.reasoning = (group.reasoning ?? 0) + reasoning;

        pBucket.measuredCalls++;
        pBucket.input += input; pBucket.output += output; pBucket.cacheRead += cacheRead; pBucket.cacheWrite += cacheWrite;
        pBucket.totalTokens += reqTotal;
        if (reasoning !== null) pBucket.reasoning = (pBucket.reasoning ?? 0) + reasoning;

        totals.measuredCalls++;
        totals.input += input; totals.output += output; totals.cacheRead += cacheRead; totals.cacheWrite += cacheWrite;
        totals.totalTokens += reqTotal;
        if (reasoning !== null) totals.reasoning = (totals.reasoning ?? 0) + reasoning;

        const reqCost = pricing ? estimateUsageCost(pricing, provider, model, { input, cacheRead, cacheWrite, output }) : null;
        if (reqCost !== null) {
          coveredCalls++;
          totalCost += reqCost;
          group.estimatedCost = Math.round(((group.estimatedCost ?? 0) + reqCost) * 1_000_000) / 1_000_000;
          pBucket.estimatedCost = Math.round(((pBucket.estimatedCost ?? 0) + reqCost) * 1_000_000) / 1_000_000;
          if (seriesBucket) seriesBucket.estimatedCost = Math.round(((seriesBucket.estimatedCost ?? 0) + reqCost) * 1_000_000) / 1_000_000;
        } else {
          unpricedCalls++;
        }

        if (seriesBucket) {
          seriesBucket.input += input;
          seriesBucket.output += output;
          seriesBucket.cacheRead += cacheRead;
          seriesBucket.cacheWrite += cacheWrite;
          seriesBucket.totalTokens += reqTotal;
        }

        const startedAt = startedAtByCall.get(callId);
        const finishedAt = Number.isFinite(item.finishedAt) ? Number(item.finishedAt) : undefined;
        const durationMs = startedAt !== undefined && finishedAt !== undefined && finishedAt >= startedAt ? finishedAt - startedAt : null;

        topCandidates.push({
          callId,
          at: callAt,
          owner,
          purpose: normPurpose,
          provider,
          model,
          api,
          status,
          input,
          output,
          cacheRead,
          cacheWrite,
          reasoning,
          totalTokens: reqTotal,
          cacheHitRate: cacheRate(input, cacheRead, cacheWrite),
          estimatedCost: reqCost,
          durationMs,
        });
      }

      const modelGroups = [...groups.values()].map(g => ({
        ...g,
        cacheHitRate: cacheRate(g.input, g.cacheRead, g.cacheWrite),
      })).sort((a, b) => (b.estimatedCost ?? -1) - (a.estimatedCost ?? -1) || (b.input + b.cacheRead + b.cacheWrite + b.output) - (a.input + a.cacheRead + a.cacheWrite + a.output));

      // Keep `groups` strictly backwards-compatible with UsageGroup (no extra fields).
      const groupList: UsageGroup[] = modelGroups.map(({ cacheHitRate: _c, estimatedCost: _e, ...base }) => base);

      const byPurpose = [...purposeMap.values()].map(p => ({
        ...p,
        cacheHitRate: cacheRate(p.input, p.cacheRead, p.cacheWrite),
      }));

      const series = bucketOrder.map(key => {
        const point = buckets.get(key)!;
        return { ...point, cacheHitRate: cacheRate(point.input, point.cacheRead, point.cacheWrite) };
      });

      const topRequests = topCandidates
        .sort((a, b) => (b.estimatedCost ?? -1) - (a.estimatedCost ?? -1) || b.totalTokens - a.totalTokens)
        .slice(0, 15);

      totals.cacheHitRate = cacheRate(totals.input, totals.cacheRead, totals.cacheWrite);
      const roundedTotalCost = coveredCalls > 0 ? Math.round(totalCost * 1_000_000) / 1_000_000 : null;
      totals.estimatedCost = roundedTotalCost;

      // Evaluate cache-hit rate stability / drop warnings across active buckets.
      const activeBuckets = series.filter(b => b.input + b.cacheRead + b.cacheWrite > 0);
      let baselineRate: number | null = null;
      let recentRate: number | null = null;
      let delta: number | null = null;
      let dropWarning = false;
      let reason: 'drop' | 'low' | null = null;

      if (activeBuckets.length >= 2) {
        const split = Math.floor(activeBuckets.length / 2);
        const early = activeBuckets.slice(0, split);
        const late = activeBuckets.slice(split);
        const sumRate = (list: UsageSeriesPoint[]) => cacheRate(
          list.reduce((s, p) => s + p.input, 0),
          list.reduce((s, p) => s + p.cacheRead, 0),
          list.reduce((s, p) => s + p.cacheWrite, 0),
        );
        baselineRate = sumRate(early);
        recentRate = sumRate(late);
        if (baselineRate !== null && recentRate !== null) {
          delta = Math.round((recentRate - baselineRate) * 10_000) / 10_000;
          if (totals.measuredCalls >= 4 && baselineRate >= 0.35 && delta <= -0.15) {
            dropWarning = true;
            reason = 'drop';
          }
        }
      }
      if (!dropWarning && totals.measuredCalls >= 4 && totals.cacheHitRate !== null && totals.cacheHitRate < 0.25 && (totals.input + totals.cacheRead + totals.cacheWrite) >= 20_000) {
        dropWarning = true;
        reason = 'low';
      }

      return {
        window,
        since,
        until: now,
        total,
        unclassified,
        currency: pricing?.currency ?? 'USD',
        cost: coveredCalls > 0 ? { total: roundedTotalCost!, currency: pricing?.currency ?? 'USD', coveredCalls, unpricedCalls } : null,
        totals,
        groups: groupList,
        modelGroups,
        byPurpose,
        series,
        topRequests,
        cacheHealth: { overallRate: totals.cacheHitRate, recentRate, baselineRate, delta, dropWarning, reason },
      };
    }, emptyUsageReport(now, window, pricing));
  }

  /** Read-only health inspection of life.sqlite: DB size, scopeCaps, unknown actions, unindexed/rejected embeddings, 0-recall aging experiences, pending backlog. */
  health(config?: Config, now = Date.now()): HealthReport {
    const scopeLimit = config?.development.scopeChars ?? 2000;
    const embeddingEnabled = Boolean(config?.embedding.enabled);
    const embeddingModel = config?.embedding.model || null;
    const bytes = fileSize(this.path);
    const walBytes = fileSize(`${this.path}-wal`);
    const shmBytes = fileSize(`${this.path}-shm`);
    const dbMeta = { exists: existsSync(this.path), path: this.path, bytes, walBytes, shmBytes, totalBytes: bytes + walBytes + shmBytes };

    const empty: HealthReport = {
      status: 'ok',
      checkedAt: now,
      db: dbMeta,
      pendingEvents: { pending: 0, processing: 0, oldestPendingAt: null, oldestPendingAgeMs: null },
      scopeUsage: { limit: scopeLimit, totalScopes: 0, nearCapCount: 0, criticalCount: 0, scopes: [] },
      unknownActions: { count: 0, items: [] },
      embeddingIndex: { enabled: embeddingEnabled, model: embeddingModel, recallableTotal: 0, indexedCount: 0, unindexedCount: 0, unindexedSamples: [], rejectedMemories: [], recentRecallErrors: 0 },
      agingExperiences: { thresholdDays: 14, zeroRecallTotal: 0, agingZeroRecallCount: 0, samples: [] },
      memorySummary: { activeTotal: 0, historicalTotal: 0, byKind: {} },
    };

    return this.read(db => {
      // 1. Pending event backlog
      const pendingRow = db.prepare(`SELECT count(*) AS n, min(coalesce(received_at, at)) AS oldest FROM events WHERE status='pending' AND NOT ${transportEventSql}`).get();
      const processingRow = db.prepare("SELECT count(*) AS n FROM events WHERE status='processing'").get();
      const pendingCount = Number(pendingRow?.n ?? 0);
      const processingCount = Number(processingRow?.n ?? 0);
      const oldestPendingAt = pendingCount > 0 && pendingRow?.oldest != null ? Number(pendingRow.oldest) : null;
      const oldestPendingAgeMs = oldestPendingAt !== null ? Math.max(0, now - oldestPendingAt) : null;

      // 2. Scopes approaching scopeChars cap
      const devRows = db.prepare(`SELECT scope, kind, content FROM memories WHERE active=1 AND kind IN (${developmentKinds.map(() => '?').join(',')}) AND scope IS NOT NULL`).all(...developmentKinds);
      const bucketMap = new Map<string, { scope: string; kind: string; charsUsed: number; entryCount: number }>();
      for (const row of devRows) {
        const scope = String(row.scope);
        const kind = String(row.kind);
        const key = `${kind}\0${scope}`;
        const cur = bucketMap.get(key) ?? { scope, kind, charsUsed: 0, entryCount: 0 };
        cur.charsUsed += CHAR_COUNT(String(row.content));
        cur.entryCount++;
        bucketMap.set(key, cur);
      }
      const scopes = [...bucketMap.values()].map(item => {
        const ratio = scopeLimit > 0 ? Math.round((item.charsUsed / scopeLimit) * 1000) / 1000 : 0;
        const status: 'ok' | 'warn' | 'bad' = ratio >= 0.9 ? 'bad' : ratio >= 0.75 ? 'warn' : 'ok';
        const scopeName = readScopeName(db, item.scope);
        return { ...item, ...(scopeName ? { scopeName } : {}), limit: scopeLimit, ratio, status };
      }).sort((a, b) => b.ratio - a.ratio || b.charsUsed - a.charsUsed);
      const nearCapCount = scopes.filter(s => s.ratio >= 0.75).length;
      const criticalCount = scopes.filter(s => s.ratio >= 0.9).length;

      // 3. Unresolved unknown actions (ADR-0008)
      const unknownRows = db.prepare("SELECT id, kind, conversation, created_at, result FROM actions WHERE status='unknown' ORDER BY created_at DESC LIMIT 30").all();
      const unknownCount = Number(db.prepare("SELECT count(*) AS n FROM actions WHERE status='unknown'").get()?.n ?? 0);
      const unknownItems = unknownRows.map(row => {
        const conversation = row.conversation ? String(row.conversation) : undefined;
        const conversationName = conversation ? readConversationName(db, conversation) : undefined;
        const parsed = row.result ? safeParse<Record<string, any>>(row.result, {}) : {};
        const resultSummary = String(parsed.reason ?? parsed.message ?? parsed.error ?? (row.result ? String(row.result).slice(0, 160) : 'Outcome unconfirmed'));
        return { id: String(row.id), kind: String(row.kind), ...(conversation ? { conversation } : {}), ...(conversationName ? { conversationName } : {}), createdAt: Number(row.created_at), resultSummary };
      });

      // 4. Unindexed & rejected memories
      const recallableRows = db.prepare(`SELECT id, kind, title, created_at FROM memories WHERE active=1 AND kind NOT IN (${developmentKinds.map(() => '?').join(',')}) ORDER BY created_at DESC`).all(...developmentKinds);
      const indexedSet = new Set(
        (embeddingModel
          ? db.prepare('SELECT DISTINCT memory_id FROM memory_vectors WHERE model=?').all(embeddingModel)
          : db.prepare('SELECT DISTINCT memory_id FROM memory_vectors').all()
        ).map(row => String(row.memory_id)),
      );
      const unindexed = recallableRows.filter(row => !indexedSet.has(String(row.id)));
      const unindexedSamples = unindexed.slice(0, 20).map(row => ({
        id: String(row.id), kind: String(row.kind), title: String(row.title), createdAt: Number(row.created_at),
      }));

      const recallErrorRows = db.prepare("SELECT at, data FROM trace WHERE kind='recall_error' ORDER BY id DESC LIMIT 200").all();
      const sevenDaysAgo = now - 7 * 86_400_000;
      let recentRecallErrors = 0;
      const rejectedById = new Map<string, { memoryId: string; message: string; at: number }>();
      for (const row of recallErrorRows) {
        const at = Number(row.at);
        if (at >= sevenDaysAgo) recentRecallErrors++;
        const data = safeParse<Record<string, any>>(row.data, {});
        if (data.stage === 'memory' && typeof data.memoryId === 'string' && !rejectedById.has(data.memoryId)) {
          rejectedById.set(data.memoryId, { memoryId: data.memoryId, message: String(data.message ?? 'Rejected during embedding').slice(0, 240), at });
        }
      }
      const rejectedMemories: HealthReport['embeddingIndex']['rejectedMemories'] = [...rejectedById.values()].slice(0, 20).map(entry => {
        const mem = db.prepare('SELECT title, kind, active FROM memories WHERE id=?').get(entry.memoryId);
        return mem
          ? { ...entry, title: String(mem.title), kind: String(mem.kind), active: Boolean(mem.active) }
          : entry;
      });

      // 5. 0-recall aging experiences
      const thresholdDays = 14;
      const agingCutoff = now - thresholdDays * 86_400_000;
      const zeroRecallRows = db.prepare(`
        SELECT m.id, m.title, m.importance, m.created_at, m.fictional
        FROM memories m
        LEFT JOIN memory_recalls r ON r.memory_id = m.id
        WHERE m.active = 1 AND m.kind = 'experience'
          AND (r.memory_id IS NULL OR (r.spontaneous + r.deliberate) = 0)
        ORDER BY m.created_at ASC
      `).all();
      const agingRows = zeroRecallRows.filter(row => Number(row.created_at) <= agingCutoff);
      const agingSamples = agingRows.slice(0, 20).map(row => ({
        id: String(row.id),
        title: String(row.title),
        importance: Number(row.importance),
        createdAt: Number(row.created_at),
        ageDays: Math.max(1, Math.floor((now - Number(row.created_at)) / 86_400_000)),
        fictional: Boolean(row.fictional),
      }));

      // 6. Memory summary
      const byKind = readMemoryCounts(db);
      const activeTotal = Object.values(byKind).reduce((a, b) => a + b, 0);
      const historicalTotal = Number(db.prepare('SELECT count(*) AS n FROM memories WHERE active=0').get()?.n ?? 0);

      let status: 'ok' | 'warn' | 'bad' = 'ok';
      if (unknownCount > 0 || criticalCount > 0 || (oldestPendingAgeMs !== null && oldestPendingAgeMs > 3_600_000)) {
        status = 'bad';
      } else if (
        nearCapCount > 0
        || rejectedMemories.some(r => r.active !== false)
        || (embeddingEnabled && unindexed.length > 0)
        || pendingCount > 20
        || agingRows.length > 25
      ) {
        status = 'warn';
      }

      return {
        status,
        checkedAt: now,
        db: dbMeta,
        pendingEvents: { pending: pendingCount, processing: processingCount, oldestPendingAt, oldestPendingAgeMs },
        scopeUsage: { limit: scopeLimit, totalScopes: scopes.length, nearCapCount, criticalCount, scopes: scopes.slice(0, 40) },
        unknownActions: { count: unknownCount, items: unknownItems },
        embeddingIndex: {
          enabled: embeddingEnabled,
          model: embeddingModel,
          recallableTotal: recallableRows.length,
          indexedCount: recallableRows.length - unindexed.length,
          unindexedCount: unindexed.length,
          unindexedSamples,
          rejectedMemories,
          recentRecallErrors,
        },
        agingExperiences: {
          thresholdDays,
          zeroRecallTotal: zeroRecallRows.length,
          agingZeroRecallCount: agingRows.length,
          samples: agingSamples,
        },
        memorySummary: { activeTotal, historicalTotal, byKind },
      };
    }, empty);
  }

  trace(limit: number) { return this.read(db => readTraceRows(db, limit), []); }
}

export { isDevelopment };
