import { ID_PREFIXES, seedIdSchema, ULID_REGEX } from '@rasta/contracts';
import { z } from 'zod';
import { PLATFORM_ROLES } from '@/lib/transaction-dispute-fields';
import { webServerEnv } from './env';
import { callGateway, GatewayRequestError } from './gateway';
import { utcInstant } from './instant';
import type { PageParamsResult } from './page-context';
import { rolesGuardAdmits } from './roles-guard';
import type { WebSession } from './session';
import { sessionAuthority, tenantCredential } from './session-organization';
import { signPayload, verifyPayload } from './signed-payload';

const PAGE_SIZE = 10;
const CURSOR_PURPOSE = 'wallet-refund-escalations';
const CURSOR_TTL_SECONDS = 15 * 60;
const paymentId = seedIdSchema(ID_PREFIXES.payment);
const TASK_PREFIX = 'PRT_';
// Older tasks used the payment identifier as the suffix.
const taskId = z
  .string()
  .startsWith(TASK_PREFIX)
  .refine((id) => {
    const suffix = id.slice(TASK_PREFIX.length);
    return ULID_REGEX.test(suffix) || paymentId.safeParse(suffix).success;
  });
const cursorPayload = z.object({ cursor: taskId });
const escalation = z.strictObject({
  id: taskId,
  paymentIntentId: paymentId,
  kind: z.enum(['REFUND', 'UNCREDITED_REFUND']),
  status: z.literal('ESCALATED'),
  attempts: z.number().int().nonnegative(),
  lastOutcome: z.string().nullable(),
  escalatedAt: utcInstant,
});
const queuePage = z.strictObject({
  items: z.array(escalation).max(PAGE_SIZE),
  hasMore: z.boolean(),
  nextCursor: taskId.nullable(),
});

type QueueItem = Omit<z.infer<typeof escalation>, 'lastOutcome' | 'status'>;
export type RefundQueue =
  | { kind: 'OK'; items: QueueItem[]; nextCursor: string | null }
  | { kind: 'FORBIDDEN' }
  | { kind: 'STALE' }
  | { kind: 'MALFORMED'; correlationId: string }
  | { kind: 'UNAVAILABLE'; status: number; correlationId: string };

export function mayReadRefundQueue(session: WebSession): boolean {
  const authority = sessionAuthority(session);
  return !!authority?.organizationId && rolesGuardAdmits(authority.roles, PLATFORM_ROLES);
}

export async function fetchRefundQueue(
  session: WebSession,
  page: PageParamsResult,
): Promise<RefundQueue> {
  if (!mayReadRefundQueue(session)) return { kind: 'FORBIDDEN' };
  if (page.kind === 'rejected') return { kind: 'STALE' };

  const query = new URLSearchParams({ limit: String(PAGE_SIZE) });
  const seen = new Set<string>();
  if (page.params.cursor !== undefined) {
    const payload = verifyPayload(session, CURSOR_PURPOSE, page.params.cursor, cursorPayload);
    if (!payload) return { kind: 'STALE' };
    query.set('cursor', payload.cursor);
    seen.add(payload.cursor);
  }

  try {
    // The operator scopes both cursor lookup and rows to the acting tenant.
    // The result deliberately contains no organization field.
    const response = await callGateway<unknown>({
      baseUrl: webServerEnv().API_GATEWAY_URL,
      path: `/v1/payment-intents/reconciliation/escalated?${query}`,
      method: 'GET',
      credential: tenantCredential(session),
    });
    const parsed = queuePage.safeParse(response.data);
    const malformed = { kind: 'MALFORMED', correlationId: response.correlationId } as const;
    if (!parsed.success) return malformed;
    const { items, hasMore, nextCursor } = parsed.data;
    if (
      hasMore ? items.length !== PAGE_SIZE || nextCursor !== items.at(-1)?.id : nextCursor !== null
    )
      return malformed;
    for (const row of items) {
      if (seen.has(row.id)) return malformed;
      seen.add(row.id);
    }
    return {
      kind: 'OK',
      items: items.map(({ id, paymentIntentId, kind, attempts, escalatedAt }) => ({
        id,
        paymentIntentId,
        kind,
        attempts,
        escalatedAt,
      })),
      nextCursor: nextCursor
        ? signPayload(session, CURSOR_PURPOSE, { cursor: nextCursor }, CURSOR_TTL_SECONDS)
        : null,
    };
  } catch (error) {
    if (!(error instanceof GatewayRequestError)) throw error;
    if (error.status === 401 || error.status === 403) return { kind: 'FORBIDDEN' };
    if (error.status === 400 && query.has('cursor')) return { kind: 'STALE' };
    return { kind: 'UNAVAILABLE', status: error.status, correlationId: error.correlationId };
  }
}
