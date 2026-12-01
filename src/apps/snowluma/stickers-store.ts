import { formatAppToolName } from '../../app-manifest.js';
import type { Action } from '../../domain.js';
import type { Store } from '../../store.js';
import { tokenizeSearchTerms } from '../../store/memory.js';

const parse = <T>(value: unknown): T => JSON.parse(String(value)) as T;

export interface StickerAccountRef {
  readonly instanceId: string;
  readonly accountId: string;
}

export interface StickerSearchItem {
  emoji_id: string;
  desc: string;
  similarity?: number;
}

export interface StickerSearchResult {
  items: StickerSearchItem[];
  total: number;
  retrieval: 'hybrid' | 'keywords' | 'recent';
  semanticUnavailable?: boolean;
}

/** The collection is derived from actual QQ action receipts; existing rows and vectors are retained. */
export class StickerStore {
  constructor(readonly store: Store, private readonly account: StickerAccountRef) {
    store.db.exec(
      'CREATE TABLE IF NOT EXISTS sticker_vectors(account TEXT NOT NULL, emoji_id TEXT NOT NULL, chunk INTEGER NOT NULL, model TEXT NOT NULL, desc TEXT NOT NULL, line TEXT NOT NULL, vector BLOB NOT NULL, PRIMARY KEY(account,emoji_id,chunk));',
    );
  }

  private get accountKey() {
    return `qq:${this.account.accountId}`;
  }

  private kind(operation: string) {
    return formatAppToolName(this.account.instanceId, operation, true);
  }

  changed(action: Action): boolean {
    return action.status === 'success'
      && ['add_custom_face', 'modify_custom_face', 'delete_custom_face'].some(operation => action.kind === this.kind(operation));
  }

  private get db() {
    return this.store.db;
  }

  dropOtherVectors(model: string): void {
    this.db.prepare('DELETE FROM sticker_vectors WHERE account=? AND model!=?').run(this.accountKey, model);
  }

  /** Vectors of saved stickers' descriptions for one embedding model, each with the description it was made from. */
  stickerVectors(model: string): { emojiId: string; desc: string; line: string; vector: Float32Array }[] {
    return this.db
      .prepare('SELECT * FROM sticker_vectors WHERE account=? AND model=? ORDER BY emoji_id,chunk')
      .all(this.accountKey, model)
      .map(row => ({
        emojiId: String(row.emoji_id),
        desc: String(row.desc),
        line: String(row.line),
        vector: new Float32Array(Uint8Array.from(row.vector as Uint8Array).buffer),
      }));
  }

  /** Replace a sticker's vectors, unless it was deleted or described anew while they were made. */
  saveStickerVectors(emojiId: string, model: string, desc: string, lines: { line: string; vector: Float32Array }[]): boolean {
    return this.store.transaction(() => {
      if (!this.stickerSaved(emojiId) || this.stickerNote(emojiId) !== desc) return false;
      this.db.prepare('DELETE FROM sticker_vectors WHERE account=? AND emoji_id=?').run(this.accountKey, emojiId);
      const insert = this.db.prepare('INSERT INTO sticker_vectors VALUES (?,?,?,?,?,?,?)');
      lines.forEach(({ line, vector }, chunk) =>
        insert.run(
          this.accountKey,
          emojiId,
          chunk,
          model,
          desc,
          line,
          new Uint8Array(vector.buffer, vector.byteOffset, vector.byteLength),
        ),
      );
      return true;
    });
  }

  /** Drop the vectors of stickers deleted since, or described anew. */
  keepStickerVectors(saved: Map<string, string>): void {
    for (const row of this.db.prepare('SELECT DISTINCT emoji_id, desc FROM sticker_vectors WHERE account=?').all(this.accountKey)) {
      if (saved.get(String(row.emoji_id)) !== String(row.desc)) {
        this.db.prepare('DELETE FROM sticker_vectors WHERE account=? AND emoji_id=?').run(this.accountKey, String(row.emoji_id));
      }
    }
  }

  /** The description last given to a saved sticker. */
  stickerNote(emojiId: string): string | undefined {
    const row = this.db
      .prepare("SELECT json_extract(args,'$.desc') AS note FROM actions WHERE kind=? AND status='success' AND json_extract(args,'$.emoji_id')=? ORDER BY created_at DESC, rowid DESC LIMIT 1")
      .get(this.kind('modify_custom_face'), emojiId);
    return row?.note ? String(row.note) : undefined;
  }

  /** Stickers saved through her own actions and not deleted since, each with the description last given to it. Stickers saved elsewhere, such as on a phone, are not known here. */
  savedStickers(): { emojiId: string; desc: string }[] {
    const addKind = this.kind('add_custom_face');
    const modKind = this.kind('modify_custom_face');
    const delKind = this.kind('delete_custom_face');
    const saved = new Map<string, string>();
    for (const row of this.db
      .prepare("SELECT kind, args, result FROM actions WHERE kind IN (?,?,?) AND status='success' ORDER BY created_at,rowid")
      .all(addKind, modKind, delKind)) {
      const args = parse<Record<string, unknown>>(String(row.args));
      if (row.kind === addKind) {
        const emojiId = row.result ? parse<{ emoji_id?: unknown } | null>(String(row.result))?.emoji_id : undefined;
        if (typeof emojiId === 'string' && emojiId) saved.set(emojiId, saved.get(emojiId) ?? '');
      } else if (typeof args.emoji_id === 'string' && saved.has(args.emoji_id)) {
        if (row.kind === delKind) saved.delete(args.emoji_id);
        else saved.set(args.emoji_id, typeof args.desc === 'string' ? args.desc : '');
      }
    }
    return [...saved].map(([emojiId, desc]) => ({ emojiId, desc }));
  }

  /** Whether a sticker was saved, apart from one save of it, and not deleted since. */
  stickerSaved(emojiId: string, except?: string): boolean {
    const added = this.db
      .prepare("SELECT created_at AS at, rowid FROM actions WHERE kind=? AND status='success' AND json_extract(result,'$.emoji_id')=? AND id IS NOT ? ORDER BY created_at DESC, rowid DESC LIMIT 1")
      .get(this.kind('add_custom_face'), emojiId, except ?? null);
    if (!added || added.at == null || added.rowid == null) return false;
    const at = Number(added.at);
    const rowid = Number(added.rowid);
    return !this.db
      .prepare("SELECT 1 FROM actions WHERE kind=? AND status='success' AND json_extract(args,'$.emoji_id')=? AND (created_at>? OR (created_at=? AND rowid>?))")
      .get(this.kind('delete_custom_face'), emojiId, at, at, rowid);
  }

  /** The saved sticker a received image already is. QQ names a saved image by its MD5, which a received image carries as its file name; a market face is known by the emoji_id in the URL it was saved from. */
  savedSticker(image: Record<string, unknown>): { emojiId: string; desc?: string } | undefined {
    const md5 = /^([0-9a-f]{32})\.\w+$/i.exec(String(image.file ?? ''))?.[1];
    const market = /^[0-9a-f]{32}$/i.test(String(image.emoji_id ?? '')) ? String(image.emoji_id) : undefined;
    if (!md5 && !market) return;
    const row = this.db
      .prepare(
        `SELECT json_extract(result,'$.emoji_id') AS id FROM actions WHERE kind=? AND status='success' AND ${
          md5 ? "instr(upper(json_extract(result,'$.emoji_id')), ?)" : "instr(json_extract(args,'$.file'), ?)"
        } ORDER BY created_at DESC LIMIT 1`,
      )
      .get(this.kind('add_custom_face'), md5 ? `_${md5.toUpperCase()}_` : market!);
    const emojiId = row?.id == null ? undefined : String(row.id);
    return emojiId && this.stickerSaved(emojiId) ? { emojiId, desc: this.stickerNote(emojiId) } : undefined;
  }

  /** Recent successful send_custom_face usage counts and latest timestamps within windowMs, for anti-repeat cooldown. */
  recentStickerUses(windowMs = 3_600_000, now = Date.now()): Map<string, { count: number; lastAt: number }> {
    const uses = new Map<string, { count: number; lastAt: number }>();
    const since = now - windowMs;
    for (const row of this.db
      .prepare("SELECT json_extract(args,'$.emoji_id') AS emoji_id, created_at FROM actions WHERE kind=? AND status='success' AND created_at>=? AND created_at<=? ORDER BY created_at DESC LIMIT 200")
      .all(this.kind('send_custom_face'), since, now)) {
      if (row.emoji_id == null) continue;
      const emojiId = String(row.emoji_id);
      if (!emojiId) continue;
      const at = Number(row.created_at);
      const prev = uses.get(emojiId);
      if (prev) {
        prev.count++;
        prev.lastAt = Math.max(prev.lastAt, at);
      } else {
        uses.set(emojiId, { count: 1, lastAt: at });
      }
    }
    return uses;
  }

  /** Search saved stickers by description keywords fused via RRF with optional semantic similarity scores, or browse recent saved stickers when query is empty. */
  searchStickers(query?: string, limit = 8, semantic: ReadonlyMap<string, number> = new Map()): { items: StickerSearchItem[]; total: number } {
    const saved = this.savedStickers();
    const normalizedQuery = (query ?? '').normalize('NFKC').toLowerCase().trim();
    if (!normalizedQuery) {
      const recent = [...saved].reverse();
      return {
        items: recent.slice(0, limit).map(({ emojiId, desc }) => ({ emoji_id: emojiId, desc })),
        total: recent.length,
      };
    }
    const tokens = tokenizeSearchTerms(normalizedQuery);
    const scored = saved.map(({ emojiId, desc }) => {
      const descNorm = desc.normalize('NFKC').toLowerCase();
      const idNorm = emojiId.toLowerCase();
      let lexical = 0;
      for (const { term, weight } of tokens) {
        if (descNorm.includes(term) || idNorm.includes(term)) lexical += weight;
      }
      if (lexical > 0 && normalizedQuery.length >= 2 && descNorm.includes(normalizedQuery)) lexical += 3;
      return { emojiId, desc, lexical, semantic: semantic.get(emojiId) ?? 0, rrf: 0 };
    });
    const lexicalRanked = scored.filter(item => item.lexical > 0).sort((a, b) => b.lexical - a.lexical);
    const semanticRanked = scored.filter(item => item.semantic > 0).sort((a, b) => b.semantic - a.semantic);
    for (const list of [semanticRanked, lexicalRanked]) {
      list.forEach((item, rank) => { item.rrf += 1 / (60 + rank); });
    }
    const ranked = scored
      .filter(item => item.rrf > 0)
      .sort((a, b) => b.rrf - a.rrf || b.semantic - a.semantic || b.lexical - a.lexical);
    return {
      items: ranked.slice(0, limit).map(({ emojiId, desc, semantic: sim }) => ({
        emoji_id: emojiId,
        desc,
        ...(sim > 0 ? { similarity: Math.round(sim * 1000) / 1000 } : {}),
      })),
      total: ranked.length,
    };
  }
}
