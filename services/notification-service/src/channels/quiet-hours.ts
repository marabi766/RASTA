/**
 * Quiet hours: a window in which an interrupting channel waits (ADR-054 § 5).
 *
 * Three rules, and the ADR states all three:
 *
 *   1. **Quiet hours defer, they never drop.** A delivery due inside the
 *      window is written with `scheduledFor` at the window's end. Nothing is
 *      lost; it arrives later.
 *   2. **They are read in the recipient's snapshot zone**, never the server's.
 *      A window of 22:00–07:00 means those hours where the person sleeps.
 *   3. **`CRITICAL` passes straight through.** *«یک خرابی در ساعت ۲ بامداد
 *      دقیقاً وقتی است که کسی باید بداند.»* A quiet window is a request not to
 *      be bothered by routine things, not a request not to be told the machine
 *      is broken.
 *
 * `IN_APP` is not subject to any of it: an in-app notification interrupts
 * nobody, it waits in an inbox, and deferring one would hide a row that
 * already exists and make the unread count wrong.
 */

export interface QuietWindow {
  /** Minutes from local midnight, inclusive. */
  readonly startMinute: number;
  /** Minutes from local midnight, exclusive. The window wraps when it is lower. */
  readonly endMinute: number;
  /** An IANA zone name. The row defaults it to `Asia/Tehran`. */
  readonly timezone: string;
}

export const MINUTES_PER_DAY = 1440;
const MS_PER_MINUTE = 60_000;

function localClock(timezone: string): Intl.DateTimeFormat {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: timezone,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

/**
 * What time it is, in minutes from midnight, where the recipient is.
 *
 * Derived through `Intl` rather than by adding a stored offset: an offset is
 * a fact about one instant, and storing one turns every later DST transition
 * into a silently wrong answer.
 */
export function localMinuteOfDay(instant: Date, timezone: string): number {
  return readMinute(instant, localClock(timezone));
}

function readMinute(instant: Date, clock: Intl.DateTimeFormat): number {
  const parts = clock.formatToParts(instant);
  const value = (type: Intl.DateTimeFormatPartTypes): number =>
    Number(parts.find((part) => part.type === type)?.value ?? '0');

  // `24:00` is how some locales spell midnight at the end of a day.
  return (value('hour') % 24) * 60 + value('minute');
}

/** Whether a local minute falls inside the window, wrap included. */
export function isInsideWindow(minute: number, window: QuietWindow): boolean {
  const { startMinute, endMinute } = window;
  return startMinute < endMinute
    ? minute >= startMinute && minute < endMinute
    : minute >= startMinute || minute < endMinute;
}

export function isQuietAt(instant: Date, window: QuietWindow): boolean {
  return isInsideWindow(localMinuteOfDay(instant, window.timezone), window);
}

function minutesUntil(current: number, end: number): number {
  return end > current ? end - current : MINUTES_PER_DAY - current + end;
}

/** First whole minute out of quiet hours. The worker still rechecks before sending. */
export function nextWindowEnd(now: Date, window: QuietWindow): Date {
  const clock = localClock(window.timezone);
  const current = readMinute(now, clock);
  const base = Math.floor(now.getTime() / MS_PER_MINUTE) * MS_PER_MINUTE;
  const at = (elapsed: number): Date => new Date(base + elapsed * MS_PER_MINUTE);
  const wait = minutesUntil(current, window.endMinute);
  const candidate = at(wait);
  if (readMinute(candidate, clock) === window.endMinute) return candidate;

  // An offset change intervened. Find the first minute that diverges from
  // the old clock. Quiet membership itself can flip twice in a repeated hour.
  let before = 0;
  let changed = wait;
  while (changed - before > 1) {
    const mid = Math.floor((before + changed) / 2);
    if (readMinute(at(mid), clock) === (current + mid) % MINUTES_PER_DAY) before = mid;
    else changed = mid;
  }

  // A gap can skip the end entirely. If we're still quiet, count the
  // remaining wall minutes from the new clock, including any repeated hour.
  const transition = at(changed);
  const local = readMinute(transition, clock);
  if (!isInsideWindow(local, window)) return transition;
  return at(changed + minutesUntil(local, window.endMinute));
}

export interface QuietDecision {
  /** When the delivery may be attempted; null means "now". */
  readonly scheduledFor: Date | null;
  readonly deferred: boolean;
}

/**
 * Whether one delivery waits, and until when.
 *
 * `severity` is taken rather than assumed because the exemption is part of the
 * rule and not an override applied elsewhere: a caller that forgot to check it
 * would silence exactly the notifications that most need to arrive.
 */
export function applyQuietHours(
  now: Date,
  severity: 'INFO' | 'WARNING' | 'CRITICAL',
  window: QuietWindow | null,
): QuietDecision {
  if (!window) return { scheduledFor: null, deferred: false };
  if (severity === 'CRITICAL') return { scheduledFor: null, deferred: false };
  if (!isQuietAt(now, window)) return { scheduledFor: null, deferred: false };
  return { scheduledFor: nextWindowEnd(now, window), deferred: true };
}
