import { createHmac } from 'node:crypto';
import { z } from 'zod';
import type { DemandStatus } from '@/lib/demand-commands';
import { webServerEnv } from './env';
import type { DiscoveryView } from './rfq-capability';
import { discoveryCursorSchema } from './rfq-links';
import type { RfqDiscovery } from './rfqs';
import { open, seal, type WebSession } from './session';
import { sessionAuthority } from './session-organization';

const MAX_PRIOR_POSITIONS = 3;
// Allow three ordinary 512-character cursors. Drop older positions first if
// UTF-8 or JSON escaping would make the sealed query parameter too large.
const MAX_HISTORY_LENGTH = 2304;
const positions = z.array(discoveryCursorSchema.nullable()).max(MAX_PRIOR_POSITIONS);
type Positions = z.infer<typeof positions>;
type Position = { cursor?: string; history?: string };
export type DiscoveryPagination = { previous?: Position; nextHistory?: string };

// Only prior gateway cursors are sealed. The current cursor and applied scope
// authenticate the trail, so moving it to another list resets the read to page one.
export function discoveryPosition(
  session: WebSession,
  view: DiscoveryView | 'demands',
  status: RfqDiscovery['status'] | DemandStatus | 'OPEN' | undefined,
  cursor: string | undefined,
  history: unknown,
): Position & { pagination: (nextCursor: string | null) => DiscoveryPagination } {
  const authority = sessionAuthority(session);
  const key = (target: string): string =>
    createHmac('sha256', webServerEnv().WEB_SESSION_SECRET)
      .update(
        JSON.stringify([
          'rfq-discovery-history/v1',
          session.subject,
          session.csrfToken,
          authority?.organizationId,
          [...new Set(authority?.roles)].sort(),
          view,
          status,
          target,
        ]),
      )
      .digest('base64url');

  function encode(target: string, prior: Positions): string {
    const secret = key(target);
    let remaining = prior.slice(-MAX_PRIOR_POSITIONS);
    let token = seal(remaining, secret);
    while (token.length > MAX_HISTORY_LENGTH && remaining.length) {
      remaining = remaining.slice(1);
      token = seal(remaining, secret);
    }
    return token;
  }

  // Existing deep links can carry a standalone cursor. A supplied history
  // must be canonical, unambiguous and valid for this exact position.
  function readPrior(): Positions | null {
    if (history === undefined) return [];
    if (
      !cursor ||
      typeof history !== 'string' ||
      history.length > MAX_HISTORY_LENGTH ||
      Buffer.from(history, 'base64url').toString('base64url') !== history
    )
      return null;
    return open(history, key(cursor), positions);
  }

  const prior = readPrior();
  const current = prior === null ? undefined : cursor;
  const stack = prior ?? [];
  return {
    cursor: current,
    history: current && typeof history === 'string' ? history : undefined,
    pagination(nextCursor): DiscoveryPagination {
      // null represents the first page. Exhausted history leaves only the explicit restart.
      const last = stack.at(-1);
      let previous: Position | undefined;
      if (last === null) previous = {};
      else if (last !== undefined)
        previous = { cursor: last, history: encode(last, stack.slice(0, -1)) };
      return {
        previous,
        nextHistory: nextCursor ? encode(nextCursor, [...stack, current ?? null]) : undefined,
      };
    },
  };
}
