import { parseConversationRef, type EventSource } from './identity.js';

export type ConversationPolicyMode = 'normal' | 'addressed-only' | 'observe-only';
export interface ConversationPolicy { mode: ConversationPolicyMode }
export interface PoliciesConfig {
  /** Per-conversation or pattern overrides: exact canonical conversation ref, 4-part wildcard ref (e.g. qq:900:group:*), conversation type (group|private|channel|thread), or *. */
  conversations: Record<string, ConversationPolicy>;
  /** Canonical person refs of noisy bots/actors whose events are persisted without waking thoughts. */
  ignoredActors: string[];
}
export interface EnvironmentEvent {
  id: string;
  key: string;
  kind: string;
  at: number;
  text: string;
  payload: Record<string, unknown>;
  status: 'pending' | 'processing' | 'processed';
  receivedAt?: number;
  /** Present on platform events; internal life events have no platform source. */
  source?: EventSource;
}
export type MemoryKind = 'experience' | 'understanding' | 'fiction' | 'note' | DevelopmentKind;
/** The digital life's own development (ADR-0012): always supplied by scope, never left to chance recall. */
export type DevelopmentKind = 'habit' | 'practice' | 'impression';
export const developmentKinds: readonly DevelopmentKind[] = ['habit', 'practice', 'impression'];
export const isDevelopment = (kind: string): kind is DevelopmentKind => (developmentKinds as readonly string[]).includes(kind);
export interface Memory {
  id: string;
  kind: MemoryKind;
  title: string;
  content: string;
  importance: number;
  subjects: string[];
  conversations: string[];
  fictional: boolean;
  sources: string[];
  supersedes?: string;
  /** Where development applies: global, conversation:<canonical ref>, or person:<canonical ref>. Absent for other kinds. */
  scope?: string;
  active: boolean;
  createdAt: number;
}
export interface RestWatch {
  people?: string[];
  conversations?: string[];
  keywords?: string[];
}
export interface Wake {
  id: string;
  title: string;
  kind: 'life' | 'commitment';
  dueAt: number;
  status: 'pending' | 'queued' | 'done' | 'cancelled';
  /** The digital life rests until this wake: no free-time wake comes before it (ADR-0015). */
  rest?: boolean;
  /** Optional early-wake conditions while resting (ADR-0016). */
  watch?: RestWatch;
}
/** Something pursued over days, such as a song being learned or a series being followed, with where it stands now. */
export interface Pursuit {
  id: string;
  title: string;
  progress: string;
  fictional: boolean;
  status: 'active' | 'done' | 'dropped';
  startedAt: number;
  updatedAt: number;
}
export interface Action {
  id: string;
  key: string;
  fingerprint: string;
  kind: string;
  args: Record<string, unknown>;
  sources: string[];
  status: 'pending' | 'success' | 'failed' | 'unknown';
  result: unknown;
  createdAt: number;
  conversation?: string;
}
export interface Observation {
  batchId: string;
  events: EnvironmentEvent[];
}
export interface LifeSettings {
  paused: boolean;
  lifeEnabled: boolean;
  generation: number;
  activity: string;
}
export const errorText = (error: unknown): string => error instanceof Error ? error.message : String(error);
export const isHeartbeat = (kind: string): boolean => kind === 'meta_event:heartbeat' || kind.startsWith('meta_event:heartbeat:');
/** Canonical platform context is normalized by the adapter before persistence. */
export const eventChat = (event: Pick<EnvironmentEvent, 'source'>): string | undefined => event.source?.conversation;
export const ambientEvent = (event: Pick<EnvironmentEvent, 'source'>): boolean => event.source !== undefined && event.source.attention !== 'normal';
export const ownEvent = (event: Pick<EnvironmentEvent, 'source'>): boolean => event.source?.own === true;

export function conversationPolicyMode(policies: PoliciesConfig | undefined, conversation: string | undefined): ConversationPolicyMode {
  if (!policies || !conversation) return 'normal';
  const rules = policies.conversations;
  if (!rules) return 'normal';
  if (rules[conversation]) return rules[conversation]!.mode;
  const parsed = parseConversationRef(conversation);
  if (!parsed) return rules['*']?.mode ?? 'normal';
  const refParts = [parsed.platform, encodeURIComponent(parsed.accountId), parsed.type, encodeURIComponent(parsed.id)];
  let bestScore = -1;
  let bestMode: ConversationPolicyMode | undefined;
  for (const [pattern, policy] of Object.entries(rules)) {
    const parts = pattern.split(':');
    if (parts.length !== 4) continue;
    let matches = true;
    let score = 0;
    for (let i = 0; i < 4; i++) {
      if (parts[i] === '*') continue;
      if (parts[i] !== refParts[i]) { matches = false; break; }
      score++;
    }
    if (matches && score > bestScore) { bestScore = score; bestMode = policy.mode; }
  }
  if (bestMode) return bestMode;
  if (rules[parsed.type]) return rules[parsed.type]!.mode;
  return rules['*']?.mode ?? 'normal';
}

export function isIgnoredActor(policies: PoliciesConfig | undefined, actor: string | undefined): boolean {
  return Boolean(actor && policies?.ignoredActors?.includes(actor));
}
