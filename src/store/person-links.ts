import type { DatabaseSync } from 'node:sqlite';
import { parsePersonRef } from '../identity.js';

export interface StorePersonLinkHost {
  readonly db: DatabaseSync;
  transaction<T>(work: () => T): T;
  log(kind: string, data: unknown): void;
}

export interface PersonLink {
  personA: string;
  personB: string;
  createdAt: number;
}

/** Validate and canonicalize a person ref, accepting either `<platform>:user:<id>` or `person:<platform>:user:<id>`. */
export function normalizePersonRef(input: string): string {
  if (typeof input !== 'string' || !input) throw new Error('Invalid person reference; use <platform>:user:<id> or person:<platform>:user:<id>.');
  const raw = input.startsWith('person:') ? input.slice('person:'.length) : input;
  if (!parsePersonRef(raw)) throw new Error(`Invalid person reference "${input}"; use <platform>:user:<id> or person:<platform>:user:<id>.`);
  return raw;
}

/** Canonical ordered pair so undirected equivalence links are deduplicated and never self-referential. */
export function canonicalLinkPair(refA: string, refB: string): [string, string] {
  const a = normalizePersonRef(refA);
  const b = normalizePersonRef(refB);
  if (a === b) throw new Error('Cannot link a person reference to itself.');
  return a < b ? [a, b] : [b, a];
}

/**
 * Operator-managed cross-platform person identity links (ADR-0001, ADR-0003).
 * Stores undirected equivalence edges between verified `<platform>:user:<id>` refs and resolves
 * transitive connected components with cycle-safe BFS.
 */
export class PersonLinkStore {
  constructor(private readonly host: StorePersonLinkHost) {}
  private get db() { return this.host.db; }

  link(refA: string, refB: string): { personA: string; personB: string; created: boolean; group: string[] } {
    const [personA, personB] = canonicalLinkPair(refA, refB);
    const write = () => {
      const result = this.db.prepare('INSERT OR IGNORE INTO person_links(person_a,person_b,created_at) VALUES (?,?,?)').run(personA, personB, Date.now());
      const created = Number(result.changes) > 0;
      if (created) this.host.log('person_linked', { personA, personB });
      return { personA, personB, created, group: this.linkedPersons(personA) };
    };
    return this.db.isTransaction ? write() : this.host.transaction(write);
  }

  unlink(refA: string, refB: string): { personA: string; personB: string; removed: boolean } {
    const [personA, personB] = canonicalLinkPair(refA, refB);
    const write = () => {
      const result = this.db.prepare('DELETE FROM person_links WHERE person_a=? AND person_b=?').run(personA, personB);
      const removed = Number(result.changes) > 0;
      if (removed) this.host.log('person_unlinked', { personA, personB });
      return { personA, personB, removed };
    };
    return this.db.isTransaction ? write() : this.host.transaction(write);
  }

  /** Cycle-safe connected-component lookup returning the canonical ref first followed by linked refs sorted lexicographically. */
  linkedPersons(personRef: string): string[] {
    const start = normalizePersonRef(personRef);
    const visited = new Set<string>([start]);
    const queue: string[] = [start];
    const neighbors = this.db.prepare('SELECT person_b AS other FROM person_links WHERE person_a=? UNION ALL SELECT person_a AS other FROM person_links WHERE person_b=?');
    while (queue.length) {
      const current = queue.shift()!;
      for (const row of neighbors.all(current, current)) {
        const other = String(row.other);
        if (!visited.has(other)) { visited.add(other); queue.push(other); }
      }
    }
    const others = [...visited].filter(ref => ref !== start).sort();
    return [start, ...others];
  }

  /** All direct links and their derived equivalence groups, deterministically sorted. */
  list(): { links: PersonLink[]; groups: string[][] } {
    const links: PersonLink[] = this.db.prepare('SELECT person_a, person_b, created_at FROM person_links ORDER BY person_a, person_b')
      .all()
      .map(row => ({ personA: String(row.person_a), personB: String(row.person_b), createdAt: Number(row.created_at) }));
    const adj = new Map<string, Set<string>>();
    for (const { personA, personB } of links) {
      if (!adj.has(personA)) adj.set(personA, new Set());
      if (!adj.has(personB)) adj.set(personB, new Set());
      adj.get(personA)!.add(personB);
      adj.get(personB)!.add(personA);
    }
    const visited = new Set<string>();
    const groups: string[][] = [];
    for (const start of [...adj.keys()].sort()) {
      if (visited.has(start)) continue;
      const component: string[] = [];
      const queue = [start];
      visited.add(start);
      while (queue.length) {
        const current = queue.shift()!;
        component.push(current);
        for (const next of adj.get(current) ?? []) {
          if (!visited.has(next)) { visited.add(next); queue.push(next); }
        }
      }
      groups.push(component.sort());
    }
    return { links, groups };
  }
}
