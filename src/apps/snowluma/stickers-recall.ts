import { errorText, type EnvironmentEvent } from '../../domain.js';
import { closestLine, unit, type Line, type SemanticSource } from '../../embedding.js';
import { adaptiveThreshold } from '../../recall.js';
import type { StickerSearchResult, StickerStore } from './stickers-store.js';

const ADAPTIVE_MIN_STICKERS = 20;
const ADAPTIVE_TOP_GAP = 0.09;
const STICKER_HARD_COOLDOWN_MS = 10 * 60_000;
const STICKER_COOLDOWN_WINDOW_MS = 60 * 60_000;

export interface StickerEmbeddingConfig {
  readonly stickerThreshold: number;
  readonly stickerLimit: number;
  readonly searchThreshold: number;
}

export const DEFAULT_STICKER_EMBEDDING_CONFIG: Readonly<StickerEmbeddingConfig> = Object.freeze({
  stickerThreshold: 0.65,
  stickerLimit: 3,
  searchThreshold: 0.55,
});

/** Recent-usage cooldown for spontaneous sticker suggestions: suppresses immediate back-to-back repeats and gently demotes stickers used within the past hour. */
export function stickerCooldownPenalty(usage: { count: number; lastAt: number } | undefined, now = Date.now()): number | 'suppress' {
  if (!usage) return 0;
  const ageMs = Math.max(0, now - usage.lastAt);
  if (ageMs < STICKER_HARD_COOLDOWN_MS) return 'suppress';
  if (ageMs >= STICKER_COOLDOWN_WINDOW_MS) return 0;
  const decay = 1 - (ageMs - STICKER_HARD_COOLDOWN_MS) / (STICKER_COOLDOWN_WINDOW_MS - STICKER_HARD_COOLDOWN_MS);
  return Math.min(0.18, (0.08 + Math.min(Math.max(0, usage.count - 1), 3) * 0.03) * decay);
}

/** Match conversational use before appearance, retaining the whole description as a fallback. */
export function stickerLines(desc: string): string[] {
  const whole = desc.trim();
  const index = Math.max(...['适合', '表示', '用于'].map(word => whole.lastIndexOf(word)));
  const use = index > 0 ? whole.slice(index) : '';
  return use ? [use, whole] : [whole];
}

export interface StickerSuggestion {
  emojiId: string;
  desc: string;
  similarity: number;
}

/** Owns sticker collection indexing and reuses message vectors already made for memory recall. */
export class StickerRecall {
  private stickers = new Map<string, { desc: string; lines: Line[] }>();
  private rejected = new Set<string>();
  private indexing?: Promise<void>;
  private reindex = false;
  private retry?: ReturnType<typeof setTimeout>;
  private unsubscribe?: () => void;
  private controller = new AbortController();
  private suspended = false;
  private readonly config: StickerEmbeddingConfig;

  constructor(
    config: Partial<StickerEmbeddingConfig>,
    private readonly saved: StickerStore,
    private readonly semantics: SemanticSource,
  ) {
    this.config = {
      stickerThreshold: config.stickerThreshold ?? DEFAULT_STICKER_EMBEDDING_CONFIG.stickerThreshold,
      stickerLimit: config.stickerLimit ?? DEFAULT_STICKER_EMBEDDING_CONFIG.stickerLimit,
      searchThreshold: config.searchThreshold ?? DEFAULT_STICKER_EMBEDDING_CONFIG.searchThreshold,
    };
  }

  start(): void {
    this.saved.dropOtherVectors(this.semantics.model);
    for (const { emojiId, desc, line, vector } of this.saved.stickerVectors(this.semantics.model)) {
      this.stickers.set(emojiId, { desc, lines: [...this.stickers.get(emojiId)?.lines ?? [], { line, vector }] });
    }
    this.unsubscribe = this.saved.store.subscribe(notice => {
      if (notice.kind === 'action' && this.saved.changed(notice.action)) this.index();
    });
    this.index();
  }

  async stop(): Promise<void> {
    this.unsubscribe?.();
    clearTimeout(this.retry);
    this.controller.abort();
    await this.indexing;
  }

  async idle(): Promise<void> {
    while (this.indexing) await this.indexing;
  }

  quiesce(): () => void {
    this.suspended = true;
    clearTimeout(this.retry);
    return () => {
      this.suspended = false;
      this.index();
    };
  }

  suggestions(events: readonly EnvironmentEvent[], exclude: ReadonlySet<string> = new Set(), now = Date.now()): StickerSuggestion[] {
    const queries = this.semantics.queries([...events]);
    if (!queries.length || !this.stickers.size) return [];
    const recent = this.saved.recentStickerUses(STICKER_COOLDOWN_WINDOW_MS, now);
    const entries = [...this.stickers.entries()];
    const adaptive = entries.length >= ADAPTIVE_MIN_STICKERS;
    const picked = new Map<string, StickerSuggestion & { margin: number }>();
    for (const query of queries) {
      const scored = entries.map(([emojiId, { desc, lines }]) => {
        const { similarity } = closestLine([query], lines);
        const cooldown = exclude.has(emojiId) ? 'suppress' as const : stickerCooldownPenalty(recent.get(emojiId), now);
        return { emojiId, desc, similarity, cooldown, adjusted: cooldown === 'suppress' ? -Infinity : similarity - cooldown };
      });
      const dynThreshold = adaptive
        ? adaptiveThreshold(scored.map(item => item.similarity), this.config.stickerThreshold)
        : this.config.stickerThreshold;
      let top1 = -Infinity;
      for (const item of scored) if (item.adjusted > top1) top1 = item.adjusted;
      for (const item of scored) {
        if (item.cooldown === 'suppress' || item.adjusted < dynThreshold) continue;
        if (adaptive && top1 - item.adjusted > ADAPTIVE_TOP_GAP) continue;
        const margin = item.adjusted - dynThreshold;
        const prev = picked.get(item.emojiId);
        if (!prev || margin > prev.margin || (margin === prev.margin && item.similarity > prev.similarity)) {
          picked.set(item.emojiId, { emojiId: item.emojiId, desc: item.desc, similarity: item.similarity, margin });
        }
      }
    }
    return [...picked.values()]
      .sort((a, b) => b.margin - a.margin || b.similarity - a.similarity)
      .slice(0, this.config.stickerLimit)
      .map(({ emojiId, desc, similarity }) => ({ emojiId, desc, similarity }));
  }

  /** Deliberate search over saved stickers combining semantic vector similarity with lexical keyword fallback. */
  async search(query?: string, limit = 8, signal?: AbortSignal): Promise<StickerSearchResult> {
    const trimmed = query?.trim() ?? '';
    if (!trimmed) return { ...this.saved.searchStickers(undefined, limit), retrieval: 'recent' };
    try {
      const combined = AbortSignal.any([this.controller.signal, ...(signal ? [signal] : [])]);
      const [vector] = await this.semantics.embed([trimmed], combined);
      this.controller.signal.throwIfAborted();
      signal?.throwIfAborted();
      const queryVec = unit(vector!);
      const currentDesc = new Map(this.saved.savedStickers().map(item => [item.emojiId, item.desc]));
      const vectors = this.currentVectors(currentDesc);
      const semantic = new Map<string, number>();
      for (const [emojiId, lines] of vectors) {
        const { similarity } = closestLine([queryVec], lines);
        if (similarity >= this.config.searchThreshold) semantic.set(emojiId, similarity);
      }
      return { ...this.saved.searchStickers(trimmed, limit, semantic), retrieval: 'hybrid' };
    } catch {
      this.controller.signal.throwIfAborted();
      signal?.throwIfAborted();
      return { ...this.saved.searchStickers(trimmed, limit), retrieval: 'keywords', semanticUnavailable: true };
    }
  }

  private currentVectors(currentDesc: ReadonlyMap<string, string>): Map<string, Line[]> {
    if (this.stickers.size) {
      const out = new Map<string, Line[]>();
      for (const [id, entry] of this.stickers) {
        if (currentDesc.get(id) === entry.desc) out.set(id, entry.lines);
      }
      return out;
    }
    const loaded = new Map<string, Line[]>();
    for (const { emojiId, desc, line, vector } of this.saved.stickerVectors(this.semantics.model)) {
      if (currentDesc.get(emojiId) !== desc) continue;
      loaded.set(emojiId, [...loaded.get(emojiId) ?? [], { line, vector }]);
    }
    return loaded;
  }

  private index(): void {
    if (this.controller.signal.aborted || this.suspended) return;
    if (this.indexing) {
      this.reindex = true;
      return;
    }
    this.indexing = this.indexStickers().finally(() => {
      this.indexing = undefined;
      if (this.reindex) {
        this.reindex = false;
        this.index();
      }
    });
  }

  private async indexStickers(): Promise<void> {
    const saved = new Map(
      this.saved.savedStickers()
        .filter(sticker => sticker.desc.trim())
        .map(sticker => [sticker.emojiId, sticker.desc]),
    );
    for (const [emojiId, { desc }] of this.stickers) {
      if (saved.get(emojiId) !== desc) this.stickers.delete(emojiId);
    }
    this.saved.keepStickerVectors(saved);
    for (const [emojiId, desc] of saved) {
      if (this.controller.signal.aborted) return;
      if (this.stickers.has(emojiId) || this.rejected.has(`${emojiId}:${desc}`)) continue;
      const lines = stickerLines(desc);
      try {
        const vectors = await this.semantics.embed(lines, this.controller.signal);
        const entries = lines.map((line, index) => ({ line, vector: vectors[index]! }));
        if (this.controller.signal.aborted) return;
        if (this.saved.saveStickerVectors(emojiId, this.semantics.model, desc, entries)) {
          this.stickers.set(emojiId, { desc, lines: entries });
        }
      } catch (error) {
        if (this.controller.signal.aborted) return;
        this.saved.store.log('recall_error', { stage: 'sticker', emojiId, message: errorText(error) });
        const status = (error as { status?: number }).status;
        if (status === 400 || status === 413 || status === 422) {
          this.rejected.add(`${emojiId}:${desc}`);
          continue;
        }
        clearTimeout(this.retry);
        this.retry = setTimeout(() => this.index(), 60_000);
        this.retry.unref?.();
        return;
      }
    }
  }
}
