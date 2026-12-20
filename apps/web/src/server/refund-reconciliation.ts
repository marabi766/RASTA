import { createHash } from 'node:crypto';
import { ID_PREFIXES, seedIdSchema, ULID_REGEX } from '@rasta/contracts';
import { z } from 'zod';
import type { SessionRefusal } from '@/lib/session-refusal';
import type { UnconfirmedWriteState } from '@/lib/unconfirmed-write';
import { PLATFORM_ROLES } from '@/lib/transaction-dispute-fields';
import { fetchDemoMode, type DemoMode } from './demo-mode';
import { webServerEnv } from './env';
import { callGateway, GatewayRequestError } from './gateway';
import { utcInstant } from './instant';
import type { PageParamsResult } from './page-context';
import { rolesGuardAdmits } from './roles-guard';
import type { WebSession } from './session';
import { actingOrganizationId, sessionAuthority, tenantCredential } from './session-organization';
import { signPayload, verifyPayload } from './signed-payload';
import { requestDigest } from './unresolved-request';
import { writeThroughGateway } from './write';

const PAGE_SIZE = 10;
const CURSOR_PURPOSE = 'wallet-refund-escalations';
const LINK_TTL_SECONDS = 15 * 60;
const SELECTION_PURPOSE = 'wallet-refund-detail';
const REQUEUE_PURPOSE = 'wallet-refund-requeue';
const requeueTicket = z.object({
  selection: z.string(),
  cursor: z.string().nullable(),
  mode: z.enum(['REAL', 'SIMULATED']),
  baseline: z.string(),
  submissionId: z.string(),
});
const reviewFlag = z.enum(['true', 'false']).optional();
const selectionPayload = z.object({ snapshot: z.string() });
const paymentId = seedIdSchema(ID_PREFIXES.payment);
const TASK_PREFIX = 'PRT_';
const PROPOSAL_PREFIX = 'PRR_';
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

const proposal = z.strictObject({
  id: z
    .string()
    .startsWith(PROPOSAL_PREFIX)
    .refine((id) => ULID_REGEX.test(id.slice(PROPOSAL_PREFIX.length))),
  paymentIntentId: paymentId,
  taskId,
  status: z.enum(['PENDING_APPROVAL', 'REJECTED', 'APPROVED']),
  providerOutcome: z.enum(['REFUNDED', 'DECLINED', 'NOT_REACHED']),
  evidenceReference: z.string(),
  reason: z.string(),
  fourEyes: z.boolean(),
  proposedBy: z.string(),
  proposedAt: utcInstant,
  decidedBy: z.string().nullable(),
  decidedAt: utcInstant.nullable(),
  decisionReason: z.string().nullable(),
});
const reconciliation = z.strictObject({
  paymentIntentId: paymentId,
  failureReason: z.string().nullable(),
  task: escalation
    .omit({ paymentIntentId: true })
    .extend({
      status: z.enum(['PENDING', 'ESCALATED', 'DONE']),
      escalatedAt: utcInstant.nullable(),
      nextAttemptAt: utcInstant,
      resolution: z.string().nullable(),
      resolvedBy: z.string().nullable(),
      doneAt: utcInstant.nullable(),
      createdAt: utcInstant,
    })
    .nullable(),
  resolutions: z.array(proposal),
  requeues: z.array(
    z.strictObject({
      id: z.string().min(1),
      taskId,
      reason: z.string(),
      requestedBy: z.string(),
      createdAt: utcInstant,
    }),
  ),
});

type Escalation = z.infer<typeof escalation>;
type QueueItem = Omit<Escalation, 'lastOutcome' | 'status'> & { selection: string };
export type RefundDetail = {
  paymentIntentId: string;
  requeuedAt: string[];
  requeue: {
    id: string;
    kind: Escalation['kind'];
    createdAt: string;
    escalatedAt: string;
    submissionId: string;
    baseline: string;
  } | null;
  proposals: {
    status: 'PENDING_APPROVAL' | 'REJECTED';
    proposedAt: string;
    decidedAt: string | null;
  }[];
};
export type RefundQueue =
  | { kind: 'OK'; items: QueueItem[]; nextCursor: string | null; detail: RefundDetail | null }
  | { kind: 'FORBIDDEN' }
  | { kind: 'STALE' }
  | { kind: 'MALFORMED'; correlationId: string }
  | { kind: 'UNAVAILABLE'; status: number; correlationId: string };

// Signed URLs are readable. Bind the selection to this escalation without putting
// payment identifiers, task identifiers or provider observations in the selection.
function snapshot({ id, paymentIntentId, kind, attempts, escalatedAt }: Escalation): string {
  return createHash('sha256')
    .update(JSON.stringify([id, paymentIntentId, kind, attempts, Date.parse(escalatedAt)]))
    .digest('base64url');
}

async function readDetail(
  session: WebSession,
  row: Escalation,
): Promise<{ kind: 'OK'; detail: RefundDetail } | Exclude<RefundQueue, { kind: 'OK' }>> {
  const response = await callGateway<unknown>({
    baseUrl: webServerEnv().API_GATEWAY_URL,
    path: `/v1/payment-intents/${encodeURIComponent(row.paymentIntentId)}/reconciliation`,
    method: 'GET',
    credential: tenantCredential(session),
  });
  const parsed = reconciliation.safeParse(response.data);
  const malformed = { kind: 'MALFORMED', correlationId: response.correlationId } as const;
  if (!parsed.success) return malformed;
  const { paymentIntentId, task, resolutions, requeues } = parsed.data;
  const since = Date.parse(row.escalatedAt);
  if (
    paymentIntentId !== row.paymentIntentId ||
    task?.id !== row.id ||
    task.kind !== row.kind ||
    task.status !== 'ESCALATED' ||
    !task.escalatedAt ||
    Date.parse(task.escalatedAt) !== since ||
    task.attempts !== row.attempts ||
    task.lastOutcome !== row.lastOutcome ||
    task.doneAt !== null ||
    task.resolution !== null ||
    task.resolvedBy !== null
  )
    return { kind: 'STALE' };

  // Requeues span earlier escalations of this task, never other tasks on the payment.
  const requeuedAt: string[] = [];
  const requeueIds = new Set<string>();
  const created = Date.parse(task.createdAt);
  for (const entry of requeues) {
    if (requeueIds.has(entry.id)) return malformed;
    requeueIds.add(entry.id);
    if (entry.taskId !== task.id) continue;
    const time = Date.parse(entry.createdAt);
    if (time >= since) return { kind: 'STALE' };
    if (time < created) return malformed;
    requeuedAt.push(new Date(time).toISOString());
  }
  requeuedAt.sort((a, b) => Date.parse(b) - Date.parse(a));

  // Proposals belong to the current escalation only.
  const proposals: RefundDetail['proposals'] = [];
  const seen = new Set<string>();
  for (const entry of resolutions) {
    if (entry.paymentIntentId !== paymentIntentId || seen.has(entry.id)) return malformed;
    seen.add(entry.id);
    if (entry.taskId !== row.id || Date.parse(entry.proposedAt) < since) continue;
    const { status, proposedAt, decidedAt } = entry;
    // Approval closes the task. Never present a mixed read as an open case.
    if (status === 'APPROVED') return { kind: 'STALE' };
    if (
      status === 'PENDING_APPROVAL'
        ? decidedAt !== null || entry.decidedBy !== null || !entry.fourEyes || proposals.length > 0
        : !decidedAt || !entry.decidedBy || Date.parse(decidedAt) < Date.parse(proposedAt)
    )
      return malformed;
    proposals.push({ status, proposedAt, decidedAt });
  }
  const pending = resolutions.some(
    (entry) => entry.taskId === task.id && entry.status === 'PENDING_APPROVAL',
  );
  // A refresh or a second tab must not give the same operator a new key for
  // this escalation. Economic binds the key to the actor, target and reason.
  const requeue = pending
    ? null
    : {
        id: task.id,
        kind: task.kind,
        createdAt: task.createdAt,
        escalatedAt: task.escalatedAt,
        submissionId: requestDigest(session, REQUEUE_PURPOSE, {
          organizationId: actingOrganizationId(session),
          paymentIntentId,
          taskId: task.id,
          since,
        }),
        baseline: requestDigest(session, REQUEUE_PURPOSE, { task, proposals, requeuedAt }),
      };
  return { kind: 'OK', detail: { paymentIntentId, proposals, requeuedAt, requeue } };
}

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

  const flag = reviewFlag.safeParse(page.params.awaitingReview);
  if (!flag.success) return { kind: 'STALE' };
  const awaitingReview = flag.data === 'true';
  // Keep existing full-queue links valid. A task may belong to both queues.
  const scope = awaitingReview ? ':awaitingReview' : '';
  const cursorPurpose = CURSOR_PURPOSE + scope;
  const query = new URLSearchParams({ limit: String(PAGE_SIZE) });
  if (awaitingReview) query.set('awaitingReview', 'true');
  const seen = new Set<string>();
  if (page.params.cursor !== undefined) {
    const payload = verifyPayload(session, cursorPurpose, page.params.cursor, cursorPayload);
    if (!payload) return { kind: 'STALE' };
    query.set('cursor', payload.cursor);
    seen.add(payload.cursor);
  }
  const purpose = `${SELECTION_PURPOSE}${scope}:${query.get('cursor') ?? ''}`;
  const selection = verifyPayload(session, purpose, page.params.selection, selectionPayload);
  if (page.params.selection !== undefined && !selection) return { kind: 'STALE' };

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
    let detail: RefundDetail | null = null;
    if (selection) {
      const selected = items.find((row) => snapshot(row) === selection.snapshot);
      if (!selected) return { kind: 'STALE' };
      const result = await readDetail(session, selected);
      if (result.kind !== 'OK') return result;
      detail = result.detail;
      // Rejection can leave the task ESCALATED between the list and detail reads.
      if (awaitingReview) {
        const proposals = detail.proposals.filter((entry) => entry.status === 'PENDING_APPROVAL');
        if (!proposals.length) return { kind: 'STALE' };
        detail = { ...detail, proposals };
      }
    }
    return {
      kind: 'OK',
      detail,
      items: items.map((row) => ({
        id: row.id,
        paymentIntentId: row.paymentIntentId,
        kind: row.kind,
        attempts: row.attempts,
        escalatedAt: row.escalatedAt,
        selection: signPayload(session, purpose, { snapshot: snapshot(row) }, LINK_TTL_SECONDS),
      })),
      nextCursor: nextCursor
        ? signPayload(session, cursorPurpose, { cursor: nextCursor }, LINK_TTL_SECONDS)
        : null,
    };
  } catch (error) {
    if (!(error instanceof GatewayRequestError)) throw error;
    if (error.status === 401 || error.status === 403) return { kind: 'FORBIDDEN' };
    if (error.status === 404 && selection) return { kind: 'STALE' };
    if (error.status === 400 && query.has('cursor')) return { kind: 'STALE' };
    return { kind: 'UNAVAILABLE', status: error.status, correlationId: error.correlationId };
  }
}

export function requeueOffer(
  session: WebSession,
  page: PageParamsResult,
  result: RefundQueue,
  mode: DemoMode,
): { ticket: string; submissionId: string } | null {
  const { selection, cursor, awaitingReview } = page.params;
  if (
    result.kind !== 'OK' ||
    !result.detail?.requeue ||
    mode === 'UNKNOWN' ||
    typeof selection !== 'string' ||
    awaitingReview === 'true'
  )
    return null;
  const { submissionId, baseline } = result.detail.requeue;
  return {
    submissionId,
    ticket: signPayload(
      session,
      REQUEUE_PURPOSE,
      { selection, cursor: cursor ?? null, mode, baseline, submissionId },
      LINK_TTL_SECONDS,
    ),
  };
}

export type RequeueState =
  | { kind: 'IDLE' | 'CONFIRMED' | 'CONFLICT' | 'STALE' | 'INVALID' | 'UNAVAILABLE' }
  | { kind: 'REFUSED'; reason: SessionRefusal | 'ACCESS' | 'CSRF' }
  | UnconfirmedWriteState;

export async function requeueRefund(
  session: WebSession,
  ticket: FormDataEntryValue | null,
  submissionId: FormDataEntryValue | null,
  reason: string,
): Promise<RequeueState> {
  if (!mayReadRefundQueue(session)) return { kind: 'REFUSED', reason: 'ACCESS' };
  const signed = verifyPayload(session, REQUEUE_PURPOSE, ticket, requeueTicket);
  if (!signed || signed.submissionId !== submissionId) return { kind: 'STALE' };
  if ((await fetchDemoMode(session)) !== signed.mode) return { kind: 'STALE' };
  // Re-read both the original queue page and this exact escalation. Neither
  // a posted payment ID nor a link from the review queue is a write target.
  const result = await fetchRefundQueue(session, {
    kind: 'valid',
    params: { selection: signed.selection, cursor: signed.cursor ?? undefined },
  });
  if (result.kind === 'FORBIDDEN') return { kind: 'REFUSED', reason: 'ACCESS' };
  if (result.kind === 'UNAVAILABLE' || result.kind === 'MALFORMED') return { kind: 'UNAVAILABLE' };
  if (result.kind !== 'OK' || !result.detail?.requeue) return { kind: 'STALE' };
  const { paymentIntentId, requeue } = result.detail;
  if (requeue.baseline !== signed.baseline || requeue.submissionId !== submissionId)
    return { kind: 'STALE' };

  const receipt = reconciliation.shape.task
    .unwrap()
    .refine(
      (task) =>
        task.id === requeue.id &&
        task.kind === requeue.kind &&
        task.createdAt === requeue.createdAt &&
        task.escalatedAt === requeue.escalatedAt &&
        task.status === 'PENDING' &&
        task.attempts === 0 &&
        task.lastOutcome === 'REQUEUED' &&
        task.doneAt === null &&
        task.resolution === null &&
        task.resolvedBy === null,
    );
  const answer = await writeThroughGateway(session, {
    path: `/v1/payment-intents/${encodeURIComponent(paymentIntentId)}/reconciliation/requeue`,
    submissionId,
    body: { reason },
    schema: receipt,
    mapping: { paths: {}, byCode: { INVALID_STATE_TRANSITION: 'وضعیت درخواست تغییر کرده است.' } },
  });
  switch (answer.kind) {
    case 'CREATED':
      return { kind: 'CONFIRMED' };
    case 'FORBIDDEN':
      return { kind: 'REFUSED', reason: 'ACCESS' };
    case 'NOT_FOUND':
      return { kind: 'STALE' };
    case 'INVALID':
      return { kind: 'CONFLICT' };
    case 'UNAVAILABLE':
      return { kind: 'UNAVAILABLE' };
    case 'IN_PROGRESS':
    case 'UNKNOWN_OUTCOME':
      return { kind: 'UNCONFIRMED', correlationId: answer.correlationId, submissionId };
  }
}
