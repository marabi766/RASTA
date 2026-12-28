import { z } from 'zod';

import { RETURN_LIST_SIDES, RETURN_STATUSES } from '@/lib/return-fields';
import { webServerEnv } from './env';
import { pageHref, type PageParams } from './page-context';
import {
  canReadReturns,
  RETURN_ID_PATTERN,
  RETURN_ORDER_ID_PATTERN,
  sideOf,
  type ReturnCaller,
  type ReturnRequest,
} from './returns';
import type { WebSession } from './session';
import { signPayload, verifyPayload } from './signed-payload';

export const returnListFilters = z.strictObject({
  role: z.enum(RETURN_LIST_SIDES).prefault('BUYER'),
  status: z.enum(RETURN_STATUSES).optional(),
  orderId: z.string().trim().regex(RETURN_ORDER_ID_PATTERN).optional(),
  // The marketplace pages by the last return ID on the previous page.
  cursor: z.string().trim().regex(RETURN_ID_PATTERN).optional(),
});

// Keep the row, parties and acting roles in the signing purpose, outside the URL payload.
// The status can change during review. The original filter still describes the queue.
function queuePurpose(caller: ReturnCaller, request: ReturnRequest): string {
  return JSON.stringify([
    'return-queue/v1',
    request.id,
    request.orderId,
    request.buyerOrganizationId,
    request.supplierOrganizationId,
    [...caller.roles].sort(),
  ]);
}

export function returnQueueTickets(
  session: WebSession,
  caller: ReturnCaller,
  filters: z.infer<typeof returnListFilters>,
  requests: readonly ReturnRequest[],
): ReadonlyMap<string, string> {
  const tickets = new Map<string, string>();
  if (!canReadReturns(caller.roles)) return tickets;
  const ttl = webServerEnv().WEB_SESSION_MAX_AGE_SECONDS;
  for (const request of requests) {
    if (sideOf(caller, request) !== filters.role) continue;
    tickets.set(request.id, signPayload(session, queuePurpose(caller, request), filters, ttl));
  }
  return tickets;
}

export function returnQueueOrigin(
  session: WebSession,
  caller: ReturnCaller,
  request: ReturnRequest,
  params: PageParams,
): { href: string; token: string } | undefined {
  const token = params.returnQueue;
  if (typeof token !== 'string' || Object.keys(params).length !== 1) return undefined;
  const filters = verifyPayload(session, queuePurpose(caller, request), token, returnListFilters);
  if (
    !filters ||
    request.buyerOrganizationId === request.supplierOrganizationId ||
    filters.role !== sideOf(caller, request) ||
    (filters.orderId && filters.orderId !== request.orderId) ||
    filters.cursor === request.id
  )
    return undefined;
  return { href: pageHref(session, '/returns', filters), token };
}
