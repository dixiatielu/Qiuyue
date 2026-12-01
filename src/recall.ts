import type { Config } from './config.js';
import type { EnvironmentEvent, Memory } from './domain.js';
import { errorText, ownEvent } from './domain.js';
import type { RecallMeta, Store } from './store.js';
import { closestLine, unit, type Embedder, type Line, type SemanticSource } from './embedding.js';
export { EmbeddingClient, type Embedder } from './embedding.js';

const BATCH = 10;
const KEPT_MESSAGES = 2000;
const MAX_QUERY_CHARS = 1000;
const MAX_QUOTED_CHARS = 200;
const BURST_WINDOW_MS = 45_000;
const MAX_BURST_MESSAGES = 4;
const MAX_BURST_CONVERSATIONS = 500;
const BURST_PREFIX = 'burst:';
const DAY_MS = 86_400_000;
const FADING_GRACE_DAYS = 3;
const CONTEXT_CONVERSATION_BOOST = 0.015;
const CONTEXT_ACTOR_BOOST = 0.02;
const CONTEXT_BOOST_CAP = 0.03;
/** Per-query MAD threshold activates once the recallable corpus is large enough to estimate its background distribution reliably. */
const ADAPTIVE_MIN_MEMORIES = 20;
const ADAPTIVE_Z = 2.6;
const ADAPTIVE_DROP = 0.09;
const ADAPTIVE_RISE = 0.03;
const ADAPTIVE_TOP_GAP = 0.09;
const MAX_SPONTANEOUS_NOTES = 1;

/** Robust per-query similarity threshold clamped around the model's calibrated baseline. */
export function adaptiveThreshold(similarities: number[], baseline: number): number {
  if (similarities.length < ADAPTIVE_MIN_MEMORIES) return baseline;
  const sorted = [...similarities].sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)]!;
  const deviations = sorted.map(value => Math.abs(value - median)).sort((a, b) => a - b);
  const mad = (deviations[Math.floor(deviations.length / 2)]! * 1.4826) || 0.04;
  return Math.max(baseline - ADAPTIVE_DROP, Math.min(baseline + ADAPTIVE_RISE, median + ADAPTIVE_Z * mad));
}

export interface RecallContext {
  conversations: ReadonlySet<string>;
  actors: ReadonlySet<string>;
}

/**
 * Gentle, bounded fading penalty for spontaneous everyday recall (GLOSSARY.md, ADR-0006).
 * Old low-importance trivia gradually recedes from spontaneous recall (remaining 100% findable via deliberate recall),
 * while high-importance or frequently/recently recalled memories resist fading.
 */
export function fadingPenalty(
  meta: Pick<RecallMeta, 'importance' | 'createdAt' | 'spontaneous' | 'deliberate' | 'lastRecalledAt'>,
  now = Date.now(),
): number {
  const recalledAt = meta.lastRecalledAt !== undefined && meta.lastRecalledAt <= now ? meta.lastRecalledAt : 0;
  const lastActiveAt = Math.max(meta.createdAt, recalledAt);
  const ageDays = Math.max(0, (now - lastActiveAt) / DAY_MS);
  const dormantDays = Math.max(0, ageDays - FADING_GRACE_DAYS);
  if (dormantDays <= 0) return 0;
  const importance = Math.max(1, Math.min(10, meta.importance));
  const totalRecalls = Math.max(0, meta.spontaneous + meta.deliberate);
  const baseStabilityDays = 7 * Math.pow(1.45, importance - 1);
  const stabilityDays = baseStabilityDays * (1 + Math.log2(1 + totalRecalls));
  const retention = Math.exp(-dormantDays / stabilityDays);
  const maxPenalty = Math.max(0.015, 0.115 - 0.01 * importance);
  return maxPenalty * (1 - retention);
}

/**
 * Gentle, bounded contextual boost when a candidate memory involves the current conversation or present actors.
 * Respects ADR-0001: never isolates memory per group, only slightly prioritizes relevant shared history.
 */
export function contextBoost(
  meta: Pick<RecallMeta, 'conversations' | 'subjects'>,
  context: RecallContext,
): number {
  let boost = 0;
  if (context.conversations.size && meta.conversations.some(chat => context.conversations.has(chat))) boost += CONTEXT_CONVERSATION_BOOST;
  if (context.actors.size && meta.subjects.some(subject => context.actors.has(subject))) boost += CONTEXT_ACTOR_BOOST;
  return Math.min(CONTEXT_BOOST_CAP, boost);
}

/** Join recent consecutive burst messages from the same actor, keeping the newest fragments within maxChars. */
function boundedBurstText(parts: readonly string[], maxChars: number): string {
  const kept: string[] = [];
  let total = 0;
  for (let i = parts.length - 1; i >= 0; i--) {
    const part = parts[i]!;
    const length = [...part].length;
    const sep = kept.length ? 1 : 0;
    if (kept.length && total + sep + length > maxChars) break;
    kept.unshift(part);
    total += sep + length;
  }
  const joined = kept.join(' ');
  return [...joined].length > maxChars ? [...joined].slice(0, maxChars).join('') : joined;
}

/** A memory's lines: one diary entry often holds several unrelated things. Headers ending in a colon and very short lines say too little alone. Some entries were written with a literal \n for line breaks. */
export function memoryLines(memory: Pick<Memory, 'content'>): string[] {
  const lines = memory.content.split(/\r?\n|\\n/).map(line => line.trim()).filter(line => [...line].length >= 8 && !/[:：]$/.test(line));
  return (lines.length ? lines : [memory.content.trim()]).slice(0, 40).map(line => line.slice(0, 1000));
}

/** What a message says, for recall: placeholders for what text cannot carry and mentions go, faces read as their names, and so do the names people call the digital life, which every memory about it would match. */
export function queryText(text: string, faces: Record<string, string>, selfNames: readonly string[]): string {
  let value = text.replace(/\[face (\d+)\]/g, (_match, id: string) => ` ${faces[id] ?? ''} `).replace(/\[(?:@\d+|Quoted message -?\d+|[a-z_]+)\]/g, ' ');
  for (const name of [...selfNames].sort((a, b) => b.length - a.length)) value = value.replaceAll(name, ' ');
  return value.replace(/\s+/g, ' ').trim();
}

/** A memory a thought calls to mind, with the line of it that matched. */
export interface Recollection { memory: Memory; line: string; similarity: number }
/**
 * Recall by meaning (ADR-0009). Memories are embedded line by line once written, and messages once they arrive,
 * so spontaneous recall only compares vectors and never waits on the embedding model; a message not embedded in time is left out.
 * Only a deliberate search embeds its query when it is made.
 */
export class SemanticRecall implements SemanticSource {
  private lines = new Map<string, Line[]>();
  private messages = new Map<string, Float32Array>();
  private burstVectors = new Map<string, Float32Array>();
  private bursts = new Map<string, { actor: string; lastAt: number; parts: string[]; ids: Set<string> }>();
  private waiting = new Map<string, string>();
  private embedding?: Promise<void>;
  private indexing?: Promise<void>;
  private reindex = false;
  /** Memories whose text the endpoint rejected wait for a restart rather than holding up the rest. */
  private rejected = new Set<string>();
  private pausedUntil = 0;
  private retry?: ReturnType<typeof setTimeout>;
  private unsubscribe?: () => void;
  private controller = new AbortController();
  constructor(private config: Config, private store: Store, private embedder: Embedder, private emojiNames: () => Record<string, string> = () => ({})) {}
  get model() { return this.embedder.model; }
  async embed(texts: string[], signal?: AbortSignal): Promise<Float32Array[]> { return (await this.embedder.embed(texts, signal)).map(unit); }
  queries(events: EnvironmentEvent[]): Float32Array[] { return events.map(event => this.messages.get(event.id)).filter((vector): vector is Float32Array => vector !== undefined); }
  /** Clear pending burst aggregation buffers (used by historical replay between independent cases). */
  resetBursts() { this.bursts.clear(); }
  start() {
    this.store.dropOtherVectors(this.embedder.model);
    for (const { memoryId, line, vector } of this.store.memoryVectors(this.embedder.model)) this.lines.set(memoryId, [...this.lines.get(memoryId) ?? [], { line, vector }]);
    this.unsubscribe = this.store.subscribe(notice => {
      if (notice.kind === 'environment') this.observe(notice.event);
      if (notice.kind === 'trace' && notice.name === 'memory_written') this.index();
      if (notice.kind === 'trace' && notice.name === 'memory_forgotten') for (const id of (notice.data as { ids?: string[] }).ids ?? []) this.lines.delete(id);
    });
    this.index();
  }
  async stop() { this.unsubscribe?.(); clearTimeout(this.retry); this.controller.abort(); await Promise.allSettled([this.embedding, this.indexing]); }
  /** Settles once arrived messages and written memories are embedded. */
  async idle() { while (this.embedding || this.indexing) await Promise.allSettled([this.embedding, this.indexing]); }
  /** The memories the messages of a thought most call to mind: at most embedding.limit, gated by a per-query adaptive MAD threshold around embedding.threshold, with gentle fading and contextual boosting, capping diary/fiction entries so they do not crowd out experiences. Revised versions and development never come up this way. */
  recall(events: EnvironmentEvent[], now = Date.now()): Recollection[] {
    const queries = this.recallQueries(events);
    return queries.length ? this.spontaneous(queries, this.store.recallableMeta(), this.config.embedding.threshold, this.config.embedding.limit, this.buildContext(events), now) : [];
  }
  private recallQueries(events: EnvironmentEvent[]): Float32Array[] {
    const out: Float32Array[] = [];
    for (const event of events) {
      const own = this.messages.get(event.id);
      if (own) out.push(own);
      const burst = this.burstVectors.get(event.id);
      if (burst) out.push(burst);
    }
    return out;
  }
  private buildContext(events: EnvironmentEvent[]): RecallContext {
    const conversations = new Set<string>();
    const actors = new Set<string>();
    for (const event of events) {
      if (event.source?.conversation) conversations.add(event.source.conversation);
      if (!ownEvent(event) && event.source?.actor) {
        let linked: string[];
        try { linked = this.store.linkedPersons(event.source.actor); } catch { linked = [event.source.actor]; }
        for (const ref of linked) actors.add(ref);
      }
    }
    return { conversations, actors };
  }
  /**
   * A deliberate search: memories alike in meaning, fused by rank with those sharing the query's exact words, such as names and QQ numbers,
   * which embeddings rarely place first. Text search alone answers when the endpoint cannot be reached.
   */
  async search(query: string, limit: number, subjects: string[] = [], historical = false, signal?: AbortSignal): Promise<(Memory & { matchedLine?: string })[]> {
    const lexical = this.store.search(query, limit, subjects, historical);
    let semantic: Recollection[] = [];
    if (query.trim() && Date.now() >= this.pausedUntil) {
      try {
        const [vector] = await this.embedder.embed([query.trim()], signal);
        semantic = this.closest([unit(vector!)], this.store.searchableIds(historical), this.config.embedding.searchThreshold, limit);
      } catch (error) { signal?.throwIfAborted(); this.fail(error, { stage: 'search' }); }
    }
    // Reciprocal rank fusion needs no common scale between similarity and text scores.
    const scores = new Map<string, number>();
    for (const ids of [semantic.map(item => item.memory.id), lexical.map(memory => memory.id)]) ids.forEach((id, rank) => scores.set(id, (scores.get(id) ?? 0) + 1 / (60 + rank)));
    const found = new Map<string, Memory & { matchedLine?: string }>([...lexical.map(memory => [memory.id, memory] as const), ...semantic.map(({ memory, line }) => [memory.id, { ...memory, matchedLine: line }] as const)]);
    return [...scores].sort((a, b) => b[1] - a[1]).slice(0, limit).map(([id]) => found.get(id)!);
  }
  /** Spontaneous recall: per-query adaptive threshold around config.threshold with bounded fading and contextual boost, ranked by margin above that threshold, with at most MAX_SPONTANEOUS_NOTES diary/fiction slots. */
  private spontaneous(
    queries: Float32Array[],
    metadata: Map<string, RecallMeta>,
    threshold: number,
    limit: number,
    context: RecallContext,
    now: number,
  ): Recollection[] {
    const candidates: [string, Line[], RecallMeta][] = [];
    for (const [id, lines] of this.lines) {
      const meta = metadata.get(id);
      if (meta) candidates.push([id, lines, meta]);
    }
    if (!candidates.length) return [];
    const adaptive = candidates.length >= ADAPTIVE_MIN_MEMORIES;
    const picked = new Map<string, { id: string; line: string; similarity: number; margin: number }>();
    for (const query of queries) {
      const scored = candidates.map(([id, lines, meta]) => {
        const best = closestLine([query], lines);
        const adjusted = best.similarity - fadingPenalty(meta, now) + contextBoost(meta, context);
        return { id, ...best, adjusted };
      });
      const dynThreshold = adaptive ? adaptiveThreshold(scored.map(item => item.similarity), threshold) : threshold;
      let top1 = -1;
      for (const item of scored) if (item.adjusted > top1) top1 = item.adjusted;
      for (const item of scored) {
        if (item.adjusted < dynThreshold) continue;
        if (adaptive && top1 - item.adjusted > ADAPTIVE_TOP_GAP) continue;
        const margin = item.adjusted - dynThreshold;
        const previous = picked.get(item.id);
        if (!previous || margin > previous.margin || (margin === previous.margin && item.similarity > previous.similarity)) {
          picked.set(item.id, { id: item.id, line: item.line, similarity: item.similarity, margin });
        }
      }
    }
    const ranked = [...picked.values()].sort((a, b) => b.margin - a.margin || b.similarity - a.similarity);
    const out: Recollection[] = [];
    let notes = 0;
    for (const { id, line, similarity } of ranked) {
      const memory = this.store.memory(id);
      if (!memory) continue;
      const isNoteOrFiction = memory.kind === 'note' || memory.kind === 'fiction';
      if (isNoteOrFiction && notes >= MAX_SPONTANEOUS_NOTES) continue;
      if (isNoteOrFiction) notes++;
      out.push({ memory, line, similarity });
      if (out.length >= limit) break;
    }
    return out;
  }
  /** Memories among ids whose closest line is at least threshold alike to any query, most alike first. */
  private closest(queries: Float32Array[], ids: Set<string>, threshold: number, limit: number): Recollection[] {
    const found: { id: string; line: string; similarity: number }[] = [];
    for (const [id, lines] of this.lines) {
      if (!ids.has(id)) continue;
      const best = closestLine(queries, lines);
      if (best.similarity >= threshold) found.push({ id, ...best });
    }
    return found.sort((a, b) => b.similarity - a.similarity).slice(0, limit).flatMap(({ id, line, similarity }) => {
      const memory = this.store.memory(id); return memory ? [{ memory, line, similarity }] : [];
    });
  }
  private quotedText(event: EnvironmentEvent, faces: Record<string, string>): string {
    const conversation = event.source?.conversation;
    if (!conversation) return '';
    const fromText = /\[Quoted message (-?\d+)\]/.exec(event.text)?.[1];
    const fromSegment = Array.isArray(event.payload.message)
      ? (event.payload.message as { type?: unknown; data?: { id?: unknown } }[]).find(seg => seg?.type === 'reply' && seg.data?.id != null)?.data?.id
      : undefined;
    const replyId = fromText ?? (fromSegment !== undefined ? String(fromSegment) : undefined);
    if (!replyId) return '';
    const target = this.store.messageById(conversation, replyId);
    if (!target) return '';
    const targetFaces = target.text.includes('[face ') && !Object.keys(faces).length ? this.emojiNames() : faces;
    return queryText(target.text, targetFaces, this.config.embedding.selfNames).slice(0, MAX_QUOTED_CHARS);
  }
  private observe(event: EnvironmentEvent) {
    if (event.kind !== 'message') return;
    const conversation = event.source?.conversation;
    if (conversation) {
      const existing = this.bursts.get(conversation);
      // Once a thought finishes observing a burst, clear its buffer so the next turn starts cleanly.
      if (event.status === 'processed' && existing?.ids.has(event.id)) {
        this.bursts.delete(conversation);
        return;
      }
      // Status updates (e.g. pending -> processing) for an event already seen in the active burst are no-ops.
      if (existing?.ids.has(event.id)) return;
      // Any message from self or without an actor breaks the prior actor's consecutive burst.
      if (ownEvent(event) || !event.source?.actor) {
        this.bursts.delete(conversation);
        return;
      }
    }
    if (!event.source?.actor || ownEvent(event) || this.messages.has(event.id) || this.waiting.has(event.id)) return;
    const faces = event.text.includes('[face ') ? this.emojiNames() : {};
    const own = queryText(event.text, faces, this.config.embedding.selfNames);
    let burstText = '';
    if (conversation) {
      const actor = event.source.actor;
      const prev = this.bursts.get(conversation);
      const gap = prev ? event.at - prev.lastAt : Number.POSITIVE_INFINITY;
      const continuing = prev !== undefined && prev.actor === actor && gap >= -5_000 && gap <= BURST_WINDOW_MS;
      if (continuing) {
        if (own) {
          const nextParts = [...prev.parts, own].slice(-MAX_BURST_MESSAGES);
          if (prev.parts.length && [...own].length < MAX_QUERY_CHARS) {
            const combined = boundedBurstText(nextParts, MAX_QUERY_CHARS);
            if (combined !== own && [...combined].length >= 2) burstText = combined;
          }
          prev.parts = nextParts;
        }
        prev.lastAt = Math.max(prev.lastAt, event.at);
        prev.ids.add(event.id);
      } else {
        this.bursts.delete(conversation);
        this.bursts.set(conversation, { actor, lastAt: event.at, parts: own ? [own] : [], ids: new Set([event.id]) });
        this.trimMap(this.bursts, MAX_BURST_CONVERSATIONS);
      }
    }
    if (Date.now() < this.pausedUntil) return;
    const quoted = own ? this.quotedText(event, faces) : '';
    const text = (quoted ? `${quoted} ${own}` : own).slice(0, MAX_QUERY_CHARS);
    let queued = false;
    if ([...text].length >= 2) {
      this.waiting.set(event.id, text);
      queued = true;
    }
    if (burstText && burstText !== text) {
      this.waiting.set(`${BURST_PREFIX}${event.id}`, burstText);
      queued = true;
    }
    if (queued) this.drain();
  }
  private trimMap<K, V>(map: Map<K, V>, max: number) {
    for (const key of map.keys()) { if (map.size <= max) break; map.delete(key); }
  }
  private storeQueryVector(key: string, vector: Float32Array) {
    if (key.startsWith(BURST_PREFIX)) {
      this.burstVectors.set(key.slice(BURST_PREFIX.length), vector);
      this.trimMap(this.burstVectors, KEPT_MESSAGES);
    } else {
      this.messages.set(key, vector);
      this.trimMap(this.messages, KEPT_MESSAGES);
    }
  }
  private eventIdFromKey(key: string) { return key.startsWith(BURST_PREFIX) ? key.slice(BURST_PREFIX.length) : key; }
  private drain() {
    this.embedding ??= this.embedWaiting().finally(() => { this.embedding = undefined; if (this.waiting.size) this.drain(); });
  }
  private async embedWaiting() {
    while (this.waiting.size && !this.controller.signal.aborted) {
      const batch = [...this.waiting].slice(0, BATCH);
      for (const [id] of batch) this.waiting.delete(id);
      try {
        const vectors = await this.embedder.embed(batch.map(([, text]) => text), this.controller.signal);
        batch.forEach(([id], index) => this.storeQueryVector(id, unit(vectors[index]!)));
      } catch (error) {
        if (this.rejects(error)) {
          if (batch.length > 1) {
            for (const [id, text] of batch) {
              if (this.controller.signal.aborted) return;
              try {
                const [vector] = await this.embedder.embed([text], this.controller.signal);
                this.storeQueryVector(id, unit(vector!));
              } catch (itemError) {
                if (this.rejects(itemError)) { this.store.log('recall_error', { stage: 'message', eventId: this.eventIdFromKey(id), message: errorText(itemError) }); continue; }
                this.waiting.clear(); this.fail(itemError, { stage: 'message' }); return;
              }
            }
          } else {
            this.store.log('recall_error', { stage: 'message', eventId: this.eventIdFromKey(batch[0]![0]), message: errorText(error) });
          }
          continue;
        }
        this.waiting.clear(); this.fail(error, { stage: 'message' }); return;
      }
    }
  }
  private index() {
    if (this.indexing) { this.reindex = true; return; }
    this.indexing = this.indexMemories().finally(() => { this.indexing = undefined; if (this.reindex) { this.reindex = false; this.index(); } });
  }
  /** Embeds memories not yet embedded, until caught up, stopped, or awaiting an endpoint retry. */
  private async indexMemories(): Promise<void> {
    while (!this.controller.signal.aborted) {
      const memory = this.store.unindexedMemories(this.embedder.model, this.rejected.size + 1).find(item => !this.rejected.has(item.id));
      if (!memory) return;
      const lines = memoryLines(memory);
      try {
        const vectors: Float32Array[] = [];
        for (let start = 0; start < lines.length; start += BATCH) vectors.push(...await this.embedder.embed(lines.slice(start, start + BATCH).map(line => `${memory.title}：${line}`), this.controller.signal));
        const entries = lines.map((line, index) => ({ line, vector: unit(vectors[index]!) }));
        if (this.controller.signal.aborted) return;
        if (this.store.saveMemoryVectors(memory.id, this.embedder.model, entries)) this.lines.set(memory.id, entries);
      } catch (error) {
        if (this.rejects(error)) { this.rejected.add(memory.id); this.store.log('recall_error', { stage: 'memory', memoryId: memory.id, message: errorText(error) }); continue; }
        this.fail(error, { stage: 'memory', memoryId: memory.id });
        this.retryLater();
        return;
      }
    }
  }
  /** The endpoint refuses this text itself, so retrying it would fail the same way. */
  private rejects(error: unknown) { const status = (error as { status?: number }).status; return status === 400 || status === 413 || status === 422; }
  private retryLater() { clearTimeout(this.retry); this.retry = setTimeout(() => this.index(), 60_000); this.retry.unref?.(); }
  private fail(error: unknown, detail: Record<string, string>) {
    if (this.controller.signal.aborted) return;
    // One failure pauses message embedding for a minute, so an outage logs one error rather than one per message.
    this.pausedUntil = Date.now() + 60_000;
    this.store.log('recall_error', { ...detail, message: errorText(error) });
  }
}

/**
 * The memories a thought has in view. What is said calls memories to mind, not merely where it is said (ADR-0009); development
 * comes by scope, for the chats and people of the observations, and never by chance (ADR-0012). Cross-platform person links
 * unify impressions across a person's linked accounts under one logical person budget (ADR-0001). A review looks at the chats
 * it lists, so their groups and the people who spoke there count as present. Of what is kept about a person, the entries that
 * matter most come whole, as far as development.personChars reaches, and the others are listed for the thought to read when
 * it needs them (ADR-0026). A replay asks the same of a past moment.
 */
export function memoriesInView(
  config: Config,
  store: Store,
  recall: Pick<SemanticRecall, 'recall'> | undefined,
  observations: EnvironmentEvent[],
  now = Date.now(),
): { recalled: Recollection[]; development: Memory[]; listed: Memory[] } {
  const recalled = recall?.recall(observations, now) ?? [];
  const chats = observations.filter(event => event.kind === 'memory_maintenance').flatMap(event => (event.payload.backlog ?? []) as { conversation: string; since: number; until?: number }[]);
  const present = observations.filter(event => !ownEvent(event)).flatMap(event => event.source?.actor ? [event.source.actor] : []).reverse();
  // The limit is on logical people with impressions supplied; linked cross-platform accounts share one logical person slot and budget (ADR-0001).
  const candidates = [...new Set([...present, ...store.impressionsIn(chats, config.development.people)])];
  const groups: string[][] = [];
  const seen = new Set<string>();
  for (const person of candidates) {
    if (seen.has(person)) continue;
    let linked: string[];
    try { linked = store.linkedPersons(person); } catch { linked = [person]; }
    for (const ref of linked) seen.add(ref);
    groups.push(linked);
  }
  const known = new Set(store.development(groups.flatMap(group => group.map(ref => `person:${ref}`))).map(memory => memory.scope));
  const people = groups.filter(group => group.some(ref => known.has(`person:${ref}`))).slice(0, config.development.people);
  const conversations = [...new Set([...observations.flatMap(event => event.source?.conversation ? [event.source.conversation] : []), ...chats.map(chat => chat.conversation)])];
  const held = store.development(['global', ...conversations.map(chat => `conversation:${chat}`), ...people.flatMap(group => group.map(ref => `person:${ref}`))]);
  const whole = new Set<string>();
  for (const group of people) {
    const scopes = new Set(group.map(ref => `person:${ref}`));
    let used = 0;
    // By the importance she gave each, the newer first among equals; the first always comes, however long.
    for (const entry of held.filter(memory => memory.scope !== undefined && scopes.has(memory.scope)).sort((a, b) => b.importance - a.importance || b.createdAt - a.createdAt)) {
      const length = [...entry.content].length;
      if (used && used + length > config.development.personChars) continue;
      used += length; whole.add(entry.id);
    }
  }
  const about = (memory: Memory) => memory.scope?.startsWith('person:') ?? false;
  return { recalled, development: held.filter(memory => !about(memory) || whole.has(memory.id)), listed: held.filter(memory => about(memory) && !whole.has(memory.id)) };
}
