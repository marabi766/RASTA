import { z } from 'zod';
import { isoDateTime } from '@rasta/contracts';
import { inboxRuleKeySchema, IN_APP_STATES, type ListNotificationsQuery } from './notification.dto';

type CursorFilters = Pick<ListNotificationsQuery, 'ruleKey' | 'state'>;

/**
 * The opaque page cursor for `GET /v1/notifications`.
 *
 * The position is the last row's (createdAt, id). Optional filter fields
 * detect accidental reuse across feeds. The cursor is unsigned and supplies
 * no authority. Only the position reaches the repository. Each request
 * derives ownership from the verified token and checks its own filters
 * against the active deployment. Page size can change between requests.
 *
 * ## Opaque, and meant to stay that way
 *
 * base64url over a compact JSON object, so clients page by echoing the value
 * back rather than by constructing timestamps — which is what lets the
 * ordering change later without breaking a client that never knew what was
 * inside. Every malformed cursor, whatever went wrong inside, is one
 * `400 VALIDATION_FAILED` with no detail, so the parameter cannot be used to
 * probe which layer a forgery reached.
 */

const cursorPayload = z
  .object({
    /** `createdAt` of the last row of the previous page, as an ISO instant. */
    c: z
      .string()
      .check(isoDateTime())
      .regex(/^(?!0000)\d{4}-.*\.\d{3}(?:\d{3})?Z$/),
    /** `id` of that row — the deterministic tie-breaker. */
    i: z
      .string()
      .min(1)
      .max(64)
      // The column is `VARCHAR(64)` holding a prefixed ULID. Constrained to the
      // alphabet so a decoded cursor cannot smuggle a 10 KB string into a
      // parameter binding.
      .regex(/^[0-9A-Za-z_-]+$/),
    r: inboxRuleKeySchema.optional(),
    s: z.enum(IN_APP_STATES).optional(),
  })
  .strict();

export interface NotificationCursor {
  /** Fixed-width UTC with six fractional digits, ordered like timestamptz(6). */
  readonly createdAtUtc: string;
  readonly id: string;
}

/** Verify the database projection without rounding the key used for pagination. */
export function matchesCreatedAt(instant: string, createdAt: Date): boolean {
  return (
    typeof instant === 'string' &&
    /\.\d{6}Z$/.test(instant) &&
    instant.replace(/(\.\d{3})\d{3}Z$/, '$1Z') === createdAt.toISOString()
  );
}

export class InvalidCursorError extends Error {
  constructor() {
    super('The cursor is not valid');
    this.name = 'InvalidCursorError';
  }
}

export function encodeCursor(cursor: NotificationCursor, filters: CursorFilters = {}): string {
  const payload = { c: cursor.createdAtUtc, i: cursor.id, r: filters.ruleKey, s: filters.state };
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

export function decodeCursor(raw: string, filters: CursorFilters = {}): NotificationCursor {
  let parsed: unknown;
  try {
    const decoded = Buffer.from(raw, 'base64url').toString('utf8');
    parsed = JSON.parse(decoded);
  } catch {
    throw new InvalidCursorError();
  }

  const result = cursorPayload.safeParse(parsed);
  if (!result.success) throw new InvalidCursorError();

  const cursor = { createdAtUtc: result.data.c, id: result.data.i };
  // Re-encode with the request's filters to reject added, removed or changed
  // filters as well as noncanonical JSON or lenient base64url decoding.
  if (encodeCursor(cursor, filters) !== raw) throw new InvalidCursorError();

  // Older clients may still hold cursors with only milliseconds.
  return { ...cursor, createdAtUtc: cursor.createdAtUtc.replace(/(?<=\.\d{3})Z$/, '000Z') };
}
