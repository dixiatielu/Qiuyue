import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import type { EvalCaseResult, EvalReport } from '../eval.js';
import type { ReplayCase } from '../replay.js';
import { writeAtomic } from './files.js';

export interface PricingModelRate {
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
}

export interface PricingConfig {
  currency: string;
  models: Record<string, PricingModelRate>;
}

const DEFAULT_PRICING: PricingConfig = { currency: 'USD', models: {} };

function checkRate(name: string, field: string, value: unknown): number {
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0 || num > 1_000_000) {
    throw new Error(`Pricing for ${name}.${field} must be a non-negative number (per 1M tokens).`);
  }
  return Math.round(num * 1_000_000) / 1_000_000;
}

export function normalizePricing(input: unknown): PricingConfig {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('Pricing configuration must be a JSON object.');
  }
  const raw = input as Record<string, unknown>;
  const currency = typeof raw.currency === 'string' && raw.currency.trim() ? raw.currency.trim().slice(0, 12) : 'USD';
  const rawModels = raw.models ?? {};
  if (!rawModels || typeof rawModels !== 'object' || Array.isArray(rawModels)) {
    throw new Error('Pricing models must be a map of "provider/model" to token rates.');
  }
  const models: Record<string, PricingModelRate> = {};
  for (const [key, entry] of Object.entries(rawModels as Record<string, unknown>)) {
    const cleanKey = key.trim();
    if (!cleanKey || cleanKey.length > 200) throw new Error('Each model pricing key must be a non-empty "provider/model" identifier.');
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error(`Pricing for ${cleanKey} must be an object.`);
    const rate = entry as Record<string, unknown>;
    models[cleanKey] = {
      input: checkRate(cleanKey, 'input', rate.input ?? 0),
      cacheRead: checkRate(cleanKey, 'cacheRead', rate.cacheRead ?? 0),
      cacheWrite: checkRate(cleanKey, 'cacheWrite', rate.cacheWrite ?? 0),
      output: checkRate(cleanKey, 'output', rate.output ?? 0),
    };
  }
  return { currency, models };
}

export function findPricingRate(pricing: PricingConfig, provider: string, model: string): PricingModelRate | undefined {
  return pricing.models[`${provider}/${model}`] ?? pricing.models[model];
}

export function estimateUsageCost(
  pricing: PricingConfig,
  provider: string,
  model: string,
  usage: { input: number; cacheRead: number; cacheWrite: number; output: number },
): number | null {
  const rate = findPricingRate(pricing, provider, model);
  if (!rate) return null;
  const total =
    (usage.input * rate.input
      + usage.cacheRead * rate.cacheRead
      + usage.cacheWrite * rate.cacheWrite
      + usage.output * rate.output) / 1_000_000;
  return Math.round(total * 1_000_000) / 1_000_000;
}

/** Operator-owned per-1M token pricing rates, stored under data/webui/pricing.json (ADR-0020). */
export class PricingStore {
  constructor(private readonly path: string) {}
  read(): PricingConfig {
    if (!existsSync(this.path)) return { currency: DEFAULT_PRICING.currency, models: {} };
    try { return normalizePricing(JSON.parse(readFileSync(this.path, 'utf8'))); }
    catch { return { currency: DEFAULT_PRICING.currency, models: {} }; }
  }
  save(input: unknown): PricingConfig {
    const next = normalizePricing(input);
    writeAtomic(this.path, JSON.stringify(next, null, 2) + '\n');
    return next;
  }
}

export interface EvalHistoryEntry {
  runId: string;
  at: number;
  role: 'main' | 'review';
  provider: string;
  modelId: string;
  api: string;
  ok: boolean;
  passed: number;
  failed: number;
  total: number;
  score: number;
  ms: number;
  caseIds: string[];
  results: EvalCaseResult[];
}

function sanitizeCaseResult(item: EvalCaseResult): EvalCaseResult {
  return {
    id: String(item.id).slice(0, 120),
    category: item.category,
    description: String(item.description ?? '').slice(0, 400),
    passed: Boolean(item.passed),
    ms: Number.isFinite(item.ms) ? Math.max(0, Math.round(item.ms)) : 0,
    toolCalls: Array.isArray(item.toolCalls) ? item.toolCalls.slice(0, 60).map(name => String(name).slice(0, 120)) : [],
    replies: Array.isArray(item.replies) ? item.replies.slice(0, 20).map(text => String(text).slice(0, 1000)) : [],
    notes: Array.isArray(item.notes) ? item.notes.slice(0, 20).map(note => String(note).slice(0, 400)) : [],
    ...(item.failure ? { failure: String(item.failure).slice(0, 800) } : {}),
  };
}

/** Persisted sanitized behavioral evaluation reports under data/webui/eval-history.json (ADR-0020). */
export class EvalHistoryStore {
  constructor(private readonly path: string, private readonly maxEntries = 50) {}
  list(): EvalHistoryEntry[] {
    if (!existsSync(this.path)) return [];
    try {
      const parsed = JSON.parse(readFileSync(this.path, 'utf8')) as { entries?: EvalHistoryEntry[] };
      return Array.isArray(parsed.entries) ? parsed.entries : [];
    } catch { return []; }
  }
  record(role: 'main' | 'review', report: EvalReport, requestedCaseIds?: string[]): EvalHistoryEntry {
    const at = Date.now();
    const entry: EvalHistoryEntry = {
      runId: `eval-${at}-${randomBytes(3).toString('hex')}`,
      at,
      role,
      provider: String(report.provider ?? '').slice(0, 120),
      modelId: String(report.id ?? '').slice(0, 200),
      api: String(report.api ?? '').slice(0, 80),
      ok: Boolean(report.ok),
      passed: Number(report.passed) || 0,
      failed: Number(report.failed) || 0,
      total: Number(report.total) || 0,
      score: Number(report.score) || 0,
      ms: Number(report.ms) || 0,
      caseIds: requestedCaseIds?.length ? requestedCaseIds.map(String) : report.results.map(item => item.id),
      results: report.results.map(sanitizeCaseResult),
    };
    const next = [entry, ...this.list()].slice(0, this.maxEntries);
    writeAtomic(this.path, JSON.stringify({ version: 1, entries: next }, null, 2) + '\n');
    return entry;
  }
  remove(runId: string): boolean {
    const current = this.list();
    const next = current.filter(entry => entry.runId !== runId);
    if (next.length === current.length) return false;
    writeAtomic(this.path, JSON.stringify({ version: 1, entries: next }, null, 2) + '\n');
    return true;
  }
}

export interface ReplayDraftPreview {
  conversation?: string;
  conversationName?: string;
  sender?: string;
  text?: string;
  eventKind?: string;
}

export interface ReplayDraft extends ReplayCase {
  createdAt: number;
  updatedAt: number;
  preview?: ReplayDraftPreview;
}

const DRAFT_ID_PATTERN = /^[a-zA-Z0-9._:-]{1,80}$/;

function cleanStringList(value: unknown, field: string, required = false): string[] {
  if (value === undefined) {
    if (required) throw new Error(`${field} is required.`);
    return [];
  }
  if (!Array.isArray(value)) throw new Error(`${field} must be an array of IDs.`);
  const items = [...new Set(value.map(item => String(item ?? '').trim()).filter(Boolean))];
  if (required && !items.length) throw new Error(`${field} must contain at least one ID.`);
  for (const item of items) {
    if (item.length > 160) throw new Error(`${field} contains an overly long entry.`);
  }
  return items;
}

function cleanOptionalText(value: unknown, maxLen: number): string | undefined {
  if (value === undefined || value === null) return undefined;
  const text = String(value).trim();
  return text ? text.slice(0, maxLen) : undefined;
}

function cleanPreview(value: unknown): ReplayDraftPreview | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const preview: ReplayDraftPreview = {
    ...(cleanOptionalText(raw.conversation, 200) ? { conversation: cleanOptionalText(raw.conversation, 200) } : {}),
    ...(cleanOptionalText(raw.conversationName, 200) ? { conversationName: cleanOptionalText(raw.conversationName, 200) } : {}),
    ...(cleanOptionalText(raw.sender, 120) ? { sender: cleanOptionalText(raw.sender, 120) } : {}),
    ...(cleanOptionalText(raw.text, 600) ? { text: cleanOptionalText(raw.text, 600) } : {}),
    ...(cleanOptionalText(raw.eventKind, 80) ? { eventKind: cleanOptionalText(raw.eventKind, 80) } : {}),
  };
  return Object.keys(preview).length ? preview : undefined;
}

/** Export pure ReplayCase objects compatible with `qiuyue replay` (src/replay.ts). */
export function toReplayCases(drafts: readonly ReplayDraft[]): ReplayCase[] {
  return drafts.map(draft => ({
    id: draft.id,
    triggers: [...draft.triggers],
    gold: [...draft.gold],
    ...(draft.where?.length ? { where: [...draft.where] } : {}),
    ...(draft.query ? { query: draft.query } : {}),
    ...(draft.at !== undefined ? { at: draft.at } : {}),
    ...(draft.did ? { did: draft.did } : {}),
    ...(draft.note ? { note: draft.note } : {}),
  }));
}

/** Operator-curated private replay dataset drafts under data/webui/replay-drafts.json (ADR-0020). */
export class ReplayDraftStore {
  constructor(private readonly path: string) {}
  list(): ReplayDraft[] {
    if (!existsSync(this.path)) return [];
    try {
      const parsed = JSON.parse(readFileSync(this.path, 'utf8')) as { drafts?: ReplayDraft[] };
      return Array.isArray(parsed.drafts) ? parsed.drafts : [];
    } catch { return []; }
  }
  private write(drafts: ReplayDraft[]) {
    writeAtomic(this.path, JSON.stringify({ version: 1, drafts }, null, 2) + '\n');
  }
  save(input: Record<string, unknown>, existingId?: string): ReplayDraft {
    const current = this.list();
    const now = Date.now();
    const rawId = existingId ?? (typeof input.id === 'string' && input.id.trim() ? input.id.trim() : `case-${now.toString(36)}-${randomBytes(2).toString('hex')}`);
    if (!DRAFT_ID_PATTERN.test(rawId)) {
      throw new Error('Replay case ID must be 1-80 characters of letters, digits, ".", "_", ":", or "-".');
    }
    const existing = current.find(item => item.id === rawId);
    if (existingId && !existing) throw new Error(`Replay draft "${existingId}" not found.`);
    const triggers = cleanStringList(input.triggers ?? existing?.triggers, 'triggers', true);
    const gold = cleanStringList(input.gold ?? existing?.gold ?? [], 'gold', false);
    const where = cleanStringList(input.where ?? existing?.where, 'where', false);
    const atRaw = input.at !== undefined ? input.at : existing?.at;
    let at: number | undefined;
    if (atRaw !== undefined && atRaw !== null && atRaw !== '') {
      const num = Number(atRaw);
      if (!Number.isSafeInteger(num) || num <= 0) throw new Error('at must be a positive epoch millisecond timestamp.');
      at = num;
    }
    const query = input.query !== undefined ? cleanOptionalText(input.query, 500) : existing?.query;
    const did = input.did !== undefined ? cleanOptionalText(input.did, 120) : existing?.did;
    const note = input.note !== undefined ? cleanOptionalText(input.note, 2000) : existing?.note;
    const preview = input.preview !== undefined ? cleanPreview(input.preview) : existing?.preview;
    const draft: ReplayDraft = {
      id: rawId,
      triggers,
      gold,
      ...(where.length ? { where } : {}),
      ...(query ? { query } : {}),
      ...(at !== undefined ? { at } : {}),
      ...(did ? { did } : {}),
      ...(note ? { note } : {}),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      ...(preview ? { preview } : {}),
    };
    const next = existing
      ? [draft, ...current.filter(item => item.id !== rawId)]
      : [draft, ...current];
    this.write(next);
    return draft;
  }
  remove(id: string): boolean {
    const current = this.list();
    const next = current.filter(item => item.id !== id);
    if (next.length === current.length) return false;
    this.write(next);
    return true;
  }
}
