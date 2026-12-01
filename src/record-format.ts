import type { Action, EnvironmentEvent } from './domain.js';
import type { requireConversationRef } from './identity.js';
import type { Store } from './store.js';

export const DEFAULT_TIME_ZONE = 'Asia/Shanghai';
export const RECORD_LINE_LIMIT = 300;
export const RECORD_QUOTE_LIMIT = 40;

const formatters = new Map<string, Intl.DateTimeFormat>();
let activeTimeZone = DEFAULT_TIME_ZONE;

function dateFormatter(timeZone: string): Intl.DateTimeFormat {
  let formatter = formatters.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      weekday: 'long',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
    formatters.set(timeZone, formatter);
  }
  return formatter;
}

export function isValidTimeZone(timeZone: string): boolean {
  if (typeof timeZone !== 'string' || !timeZone.trim() || timeZone.trim() !== timeZone) return false;
  try { dateFormatter(timeZone); return true; }
  catch { return false; }
}

/** Temporarily bind a timezone for synchronous record formatters that call recordDay/recordClock without an explicit zone. */
export function withRecordTimeZone<T>(timeZone: string, fn: () => T): T {
  const previous = activeTimeZone;
  activeTimeZone = timeZone;
  try { return fn(); }
  finally { activeTimeZone = previous; }
}

export interface ZonedParts {
  year: string;
  month: string;
  day: string;
  weekday: string;
  hour: string;
  minute: string;
  second: string;
  ms: string;
  offset: string;
  offsetMs: number;
}

/** Wall-clock date/time parts and exact UTC offset for a timestamp in any IANA timezone. */
export function recordParts(at: number, timeZone = activeTimeZone): ZonedParts {
  const parts = Object.fromEntries(dateFormatter(timeZone).formatToParts(at).map(part => [part.type, part.value]));
  const year = parts.year!;
  const month = parts.month!;
  const day = parts.day!;
  const weekday = parts.weekday!;
  const hour = parts.hour === '24' ? '00' : parts.hour!;
  const minute = parts.minute!;
  const second = parts.second!;
  const wholeSeconds = Math.floor(at / 1000) * 1000;
  const localAsUtc = Date.UTC(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute), Number(second));
  const offsetMs = localAsUtc - wholeSeconds;
  const offsetMinutes = Math.round(offsetMs / 60_000);
  const sign = offsetMinutes >= 0 ? '+' : '-';
  const abs = Math.abs(offsetMinutes);
  const offset = `${sign}${String(Math.floor(abs / 60)).padStart(2, '0')}:${String(abs % 60).padStart(2, '0')}`;
  const ms = String(((at % 1000) + 1000) % 1000).padStart(3, '0');
  return { year, month, day, weekday, hour, minute, second, ms, offset, offsetMs };
}

/** Local wall-clock time; the record is read in the same zone as runtime_data (default Asia/Shanghai). */
export const recordTime = (at: number, timeZone = activeTimeZone) => {
  const p = recordParts(at, timeZone);
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}.${p.ms}${p.offset}`;
};
export const recordClock = (at: number, timeZone = activeTimeZone) => {
  const p = recordParts(at, timeZone);
  return `${p.hour}:${p.minute}:${p.second}`;
};
export const recordDay = (at: number, timeZone = activeTimeZone) => {
  const p = recordParts(at, timeZone);
  return `${p.year}-${p.month}-${p.day}`;
};
export const recordOffset = (at: number, timeZone = activeTimeZone) => recordParts(at, timeZone).offset;

/** UTC timestamp for 00:00:00.000 of the calendar day containing `at` in `timeZone` (DST-safe). */
export function dayStartMs(at: number, timeZone = DEFAULT_TIME_ZONE): number {
  const p = recordParts(at, timeZone);
  const utcMidnight = Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), 0, 0, 0);
  let midnight = utcMidnight - p.offsetMs;
  midnight = utcMidnight - recordParts(midnight, timeZone).offsetMs;
  return midnight;
}

/** An emoji's native ID and any supplied name; larger IDs can be Unicode code points. */
export function emojiLabel(id: unknown, names: Record<string, string>): string {
  const code = String(id);
  let name = names[code];
  if (!name && Number(code) >= 1000) { try { name = String.fromCodePoint(Number(code)); } catch { /* not a code point */ } }
  return name ? `${code} ${name}` : code;
}

export const actionOperation = (action: Action): string =>
  action.kind.includes('__') ? action.kind.slice(action.kind.indexOf('__') + 2) : action.kind;

export function clipRecordText(text: string, ref?: string, limit = RECORD_LINE_LIMIT): string {
  const flat = text.replace(/\s*\n\s*/g, ' ⏎ ');
  return flat.length > limit ? `${flat.slice(0, limit)}… [+${flat.length - limit} chars${ref ? `; read_event ${ref}` : ''}]` : flat;
}

/** What else an event carries, such as a request's flag or a changed card, so a line leaves out nothing a thought may act on. */
export function recordDetails(payload: Record<string, unknown>, said: ReadonlySet<string>): string {
  const rest = Object.entries(payload).filter(([key, value]) => !said.has(key) && value !== undefined);
  return rest.length ? ` ${JSON.stringify(Object.fromEntries(rest))}` : '';
}

export interface ChatRecordPage {
  lines: string[];
  last?: number;
}

export interface ChatRecordContext {
  readonly store: Store;
  readonly conversation: string;
  readonly identity: ReturnType<typeof requireConversationRef>;
  readonly faces: Record<string, string>;
  readonly observed?: { limit: number };
  readonly actionCaption?: (action: Action) => string | undefined;
  readonly timeZone?: string;
}

export interface ChatRecordSession {
  heading(): string;
  title(): string;
  legend(page: ChatRecordPage): string;
  render(events: EnvironmentEvent[], actions: Action[], today?: string): ChatRecordPage;
}

export interface ChatRecordFormatter {
  /** Platform identifier this formatter handles (e.g. 'qq', 'telegram'). */
  readonly platform: string;
  /** Optional filter when a formatter only handles certain conversation types. */
  matches?(identity: ReturnType<typeof requireConversationRef>): boolean;
  create(context: ChatRecordContext): ChatRecordSession;
}
