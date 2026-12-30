import { createHash } from 'node:crypto';
import { ULID_REGEX } from '@rasta/contracts';
import { z } from 'zod';
import type { SessionRefusal } from '@/lib/session-refusal';
import type { UnconfirmedWriteState } from '@/lib/unconfirmed-write';
import { PLATFORM_ROLES } from '@/lib/transaction-dispute-fields';
import { fetchDemoMode, type DemoMode } from './demo-mode';
import { webServerEnv } from './env';
import { callGateway, GatewayRequestError, type GatewayResponse } from './gateway';
import { utcInstant } from './instant';
import { pageHref, type PageParamsResult } from './page-context';
import {
  fetchPaymentIntent,
  paymentCaseTarget,
  paymentHistoryFields,
  paymentId,
  pendingRefund,
  precedes,
  refundCreditReference,
  type PaymentDetail,
  type PaymentHistoryFields,
  type PaymentPage,
  type PaymentRow,
  type PaymentSelection,
} from './payment-intents';
import { tokenPerson } from './realm-roles';
import { rolesGuardAdmits } from './roles-guard';
import { open, seal, type WebSession } from './session';
import { actingOrganizationId, sessionAuthority, tenantCredential } from './session-organization';
import { signPayload, verifyPayload } from './signed-payload';
import { requestDigest } from './unresolved-request';
import { fetchWallet } from './wallet';
import { writeThroughGateway } from './write';

const PAGE_SIZE = 10;
const CURSOR_PURPOSE = 'wallet-refund-escalations';
const LINK_TTL_SECONDS = 15 * 60;
const SELECTION_PURPOSE = 'wallet-refund-detail';
const REQUEUE_PURPOSE = 'wallet-refund-requeue';
const REQUEUE_STATUS_PURPOSE = 'wallet-refund-requeue-receipt';
export const refundKind = z.enum(['REFUND', 'UNCREDITED_REFUND']);
const decisionTicket = z.object({
  kind: refundKind.optional(),
  selection: z.string(),
  cursor: z.string().nullable(),
  mode: z.enum(['REAL', 'SIMULATED']),
  baseline: z.string(),
  submissionId: z.string(),
});
const reviewFlag = z.enum(['true', 'false']).optional();
export const ALL_PROPOSALS = 'all';
const historyView = z.literal(ALL_PROPOSALS).optional();
const MAX_QUEUE_CURSOR_LENGTH = 4096;
const refundPaymentFields = z.object({
  refundSelection: z.string(),
  refundCursor: z.string().max(MAX_QUEUE_CURSOR_LENGTH).optional(),
  refundKind: refundKind.optional(),
  refundReview: reviewFlag,
});
type QueuePaymentFields = z.infer<typeof refundPaymentFields>;

// Carry original signed boundaries, never refreshed cursor credentials or case data.
// An absent trail on a cursor is the existing first-to-second-page link.
export const QUEUE_TRAIL_DEPTH = 6;
const trailSchema = z.object({
  previous: z.array(z.string()).max(QUEUE_TRAIL_DEPTH),
  truncated: z.boolean(),
});
type QueueTrail = z.infer<typeof trailSchema>;

function trailPurpose(cursor: string, origin: string | undefined): string {
  return `refund-queue-trail:${cursor}:${origin ?? ''}`;
}

export function signQueueTrail(
  session: WebSession,
  cursor: string,
  origin: string | undefined,
  trail: QueueTrail,
): string | undefined {
  if (!trail.previous.length && !trail.truncated) return undefined;
  return signPayload(session, trailPurpose(cursor, origin), trail, LINK_TTL_SECONDS);
}

export function readQueueTrail(
  session: WebSession,
  page: PageParamsResult,
  origin: string | undefined,
): QueueTrail | null {
  const { cursor, queueTrail: token } = page.params;
  if (token === undefined) return { previous: [], truncated: false };
  return page.kind === 'valid' &&
    typeof cursor === 'string' &&
    cursor.length <= MAX_QUEUE_CURSOR_LENGTH
    ? verifyPayload(session, trailPurpose(cursor, origin), token, trailSchema)
    : null;
}

// Keep the return view indivisible through the wallet's existing selection and
// retry forms. The original signed credentials still expire independently.
const QUEUE_VIEW_PREFIX = 'q1~';
// Two signed links (4 KiB each) and a sealed wallet origin (12 KiB), base64url encoded.
const MAX_QUEUE_VIEW_LENGTH = 28 * 1024;
const queueView = z.strictObject({
  selection: z.string(),
  queueTrail: z.string().optional(),
  history: historyView,
  origin: z.strictObject({ token: z.string(), expiresAt: z.number().int() }).optional(),
});
type QueueView = z.infer<typeof queueView>;

function queueViewKey(session: WebSession, fields: QueuePaymentFields): string {
  return requestDigest(session, 'wallet-refund-queue-view/v1', {
    organizationId: actingOrganizationId(session),
    actorId: tokenPerson(session.accessToken)?.actorId,
    csrfToken: session.csrfToken,
    cursor: fields.refundCursor,
    kind: fields.refundKind,
    review: fields.refundReview,
  });
}

export function refundQueuePaymentFields(
  session: WebSession,
  fields: QueuePaymentFields,
  view: Omit<QueueView, 'selection'>,
): QueuePaymentFields {
  if (!view.queueTrail && !view.history && !view.origin) return fields;
  const value = { ...view, selection: fields.refundSelection };
  return {
    ...fields,
    refundSelection: QUEUE_VIEW_PREFIX + seal(value, queueViewKey(session, fields)),
  };
}

function readQueueView(session: WebSession, fields: QueuePaymentFields): QueueView | null {
  const selection = fields.refundSelection;
  if (!selection.startsWith(QUEUE_VIEW_PREFIX)) return { selection };
  if (selection.length > MAX_QUEUE_VIEW_LENGTH) return null;
  const token = selection.slice(QUEUE_VIEW_PREFIX.length);
  if (Buffer.from(token, 'base64url').toString('base64url') !== token) return null;
  const view = open(token, queueViewKey(session, fields), queueView);
  if (!view || (view.origin && view.origin.expiresAt <= Date.now())) return null;
  return view;
}

const selectionPayload = z.object({ snapshot: z.string() });
const PAYMENT_CASE_PURPOSE = 'wallet-payment-refund-case';
const WALLET_CREDIT_PURPOSE = 'wallet-refund-credit';
const CASE_REVIEW_PURPOSE = 'wallet-payment-requeue-review';
const paymentCaseQuery = z.strictObject({ refundCase: z.string() });
const caseRequest = paymentCaseQuery.extend({ requeueReview: z.string().min(1).optional() });
const sealedCase = paymentCaseTarget.extend({
  history: paymentHistoryFields.optional(),
  credit: z.string().optional(),
  marker: pendingRefund.optional(),
});
const walletCaseQuery = paymentCaseQuery.extend({
  paymentRefresh: z.literal('true').optional(),
  paymentView: z.string().optional(),
});
export type RefundPaymentFields = QueuePaymentFields | z.infer<typeof paymentCaseQuery>;
const paymentCaseLink = z.object({ target: z.string() });
const refundResolution = z.enum([
  'REFUNDED',
  'REFUND_DECLINED',
  'REFUND_NOT_REACHED',
  'NOTHING_TO_RECONCILE',
]);
const PROPOSE_PURPOSE = 'wallet-refund-propose';
const proposalTicket = decisionTicket
  .omit({ baseline: true })
  .extend({ mode: z.literal('SIMULATED'), target: z.string() });
const REJECT_PURPOSE = 'wallet-refund-reject';
const rejectionLocator = z.strictObject({ paymentIntentId: paymentId });
const rejectionTicket = decisionTicket.extend({
  mode: z.literal('SIMULATED'),
  awaitingReview: z.boolean(),
  target: z.string(),
});
const TASK_PREFIX = 'PRT_';
const REQUEUE_PREFIX = 'PRQ_';
const PROPOSAL_PREFIX = 'PRR_';
// Older tasks used the payment identifier as the suffix.
const taskId = z
  .string()
  .startsWith(TASK_PREFIX)
  .refine((id) => {
    const suffix = id.slice(TASK_PREFIX.length);
    return ULID_REGEX.test(suffix) || paymentId.safeParse(suffix).success;
  });
// A signed boundary is readable in links, return trails and action tickets.
// Seal the task ID separately and keep the original signature and expiry checks.
const cursorPayload = z.object({ target: z.string().max(MAX_QUEUE_CURSOR_LENGTH) });

function queueCursorKey(session: WebSession, purpose: string): string {
  return requestDigest(session, purpose, {
    organizationId: actingOrganizationId(session),
    actorId: resolverId(session),
    csrfToken: session.csrfToken,
  });
}

const escalation = z.strictObject({
  id: taskId,
  paymentIntentId: paymentId,
  kind: refundKind,
  status: z.literal('ESCALATED'),
  attempts: z.number().int().nonnegative(),
  lastOutcome: z.string().nullable(),
  escalatedAt: utcInstant,
});
const proposalLocator = z.strictObject({
  paymentIntentId: paymentId,
  taskId,
  escalatedAt: utcInstant,
  historyDigest: z.string(),
  historySize: z.number().int().nonnegative().optional(),
});
const requeueTarget = escalation
  .pick({ paymentIntentId: true, id: true, kind: true, escalatedAt: true })
  .extend({ createdAt: utcInstant, credit: z.string().optional() });
const requeueTicket = decisionTicket.extend({
  target: z.string(),
  requeueReview: z.string().optional(),
});
const requeueLookup = requeueTicket.pick({ target: true, mode: true, submissionId: true }).extend({
  reasonDigest: z.string(),
  requeueDigest: z.string().optional(),
  recordedAt: utcInstant.optional(),
});
type RequeueLookup = z.infer<typeof requeueLookup>;

function statusKey(session: WebSession, submissionId: string): string {
  return requestDigest(session, 'wallet-refund-requeue-status', {
    organizationId: actingOrganizationId(session),
    actorId: resolverId(session),
    submissionId,
  });
}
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
type QueueItem = Pick<Escalation, 'paymentIntentId' | 'kind' | 'attempts' | 'escalatedAt'> & {
  selection: string;
};
export type RefundDetail = {
  paymentIntentId: string;
  proposalTarget: {
    taskId: string;
    escalatedAt: string;
    submissionId: string;
    historyDigest: string;
    historySize: number;
    pending: { digest: string; resolutionId: string; recordedAt: string } | null;
  } | null;
  requeuedAt: string[];
  earlierRejections: {
    providerOutcome: Proposal['providerOutcome'];
    decidedAt: string;
  }[];
  rejection: { resolutionId: string; baseline: string; submissionId: string } | null;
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
    providerOutcome: Proposal['providerOutcome'];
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

type Proposal = z.infer<typeof proposal>;

function resolverId(session: WebSession): string | null {
  const person = tokenPerson(session.accessToken);
  return person?.platformUser && person.actorId?.trim() ? person.actorId : null;
}

// Bind the receipt to all immutable fields without putting the proposal,
// provider evidence, identities or free text in a browser-readable ticket.
function proposalBaseline(session: WebSession, entry: Proposal): string {
  return requestDigest(session, REJECT_PURPOSE, {
    ...entry,
    status: 'PENDING_APPROVAL',
    decidedAt: null,
    decidedBy: null,
    decisionReason: null,
  });
}

function rejectionKey(session: WebSession, entry: Proposal, actorId: string): string {
  return requestDigest(session, REJECT_PURPOSE, {
    organizationId: actingOrganizationId(session),
    actorId,
    paymentIntentId: entry.paymentIntentId,
    resolutionId: entry.id,
  });
}

function readReconciliation(
  session: WebSession,
  paymentIntentId: string,
): Promise<GatewayResponse<unknown>> {
  return callGateway<unknown>({
    baseUrl: webServerEnv().API_GATEWAY_URL,
    path: `/v1/payment-intents/${encodeURIComponent(paymentIntentId)}/reconciliation`,
    method: 'GET',
    credential: tenantCredential(session),
  });
}

type Reconciliation = z.infer<typeof reconciliation>;
type ReconciliationTask = NonNullable<Reconciliation['task']>;
export type RefundHistory = Pick<
  RefundDetail,
  'paymentIntentId' | 'proposals' | 'earlierRejections' | 'requeuedAt'
>;

function validatedHistory(
  { paymentIntentId, resolutions, requeues }: Reconciliation,
  task: ReconciliationTask,
  since: number,
  correlationId: string,
):
  | { kind: 'OK'; detail: RefundHistory; pending: Proposal | undefined }
  | { kind: 'STALE' }
  | { kind: 'MALFORMED'; correlationId: string } {
  const malformed = { kind: 'MALFORMED', correlationId } as const;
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

  // Keep previous decisions out of the current proposal list and all action targets.
  const earlierRejections: RefundDetail['earlierRejections'] = [];
  const requeueTimes = requeuedAt.map((instant) => Date.parse(instant));
  const proposals: RefundDetail['proposals'] = [];
  let pending: Proposal | undefined;
  const seen = new Set<string>();
  for (const entry of resolutions) {
    if (entry.paymentIntentId !== paymentIntentId || seen.has(entry.id)) return malformed;
    seen.add(entry.id);
    if (entry.taskId !== task.id) continue;
    const { status, providerOutcome, proposedAt, decidedAt } = entry;
    // Approval closes the task. Never present a mixed read as an open case.
    if (status === 'APPROVED') return { kind: 'STALE' };
    const proposed = Date.parse(proposedAt);
    if (proposed < created) return malformed;
    if (proposed < since) {
      // Requeue requires the pending decision to have closed. In descending
      // history the last matching requeue is the first one after this proposal.
      const boundary = requeueTimes.findLast((time) => time >= proposed);
      if (
        status !== 'REJECTED' ||
        !entry.fourEyes ||
        !entry.proposedBy.trim() ||
        !entry.decidedBy?.trim() ||
        entry.decidedBy.trim() === entry.proposedBy.trim() ||
        !entry.decisionReason?.trim() ||
        !decidedAt ||
        Date.parse(decidedAt) < proposed ||
        boundary === undefined ||
        Date.parse(decidedAt) > boundary
      )
        return malformed;
      earlierRejections.push({ providerOutcome, decidedAt });
      continue;
    }
    if (
      status === 'PENDING_APPROVAL'
        ? decidedAt !== null ||
          entry.decidedBy !== null ||
          entry.decisionReason !== null ||
          !entry.proposedBy.trim() ||
          !entry.fourEyes ||
          proposals.length > 0
        : !decidedAt || !entry.decidedBy || Date.parse(decidedAt) < proposed
    )
      return malformed;
    if (status === 'PENDING_APPROVAL') pending = entry;
    proposals.push({ status, providerOutcome, proposedAt, decidedAt });
  }
  earlierRejections.sort((a, b) => Date.parse(b.decidedAt) - Date.parse(a.decidedAt));
  return {
    kind: 'OK',
    detail: { paymentIntentId, proposals, earlierRejections, requeuedAt },
    pending,
  };
}

// Keep one idempotency key across both entry points, refreshes and tabs.
// Economic binds the key to the actor, target and reason.
function requeueTargetFor(
  session: WebSession,
  task: ReconciliationTask,
  { paymentIntentId, proposals, requeuedAt }: RefundHistory,
): RefundDetail['requeue'] {
  if (!task.escalatedAt) return null;
  return {
    id: task.id,
    kind: task.kind,
    createdAt: task.createdAt,
    escalatedAt: task.escalatedAt,
    submissionId: requestDigest(session, REQUEUE_PURPOSE, {
      organizationId: actingOrganizationId(session),
      paymentIntentId,
      taskId: task.id,
      since: Date.parse(task.escalatedAt),
    }),
    baseline: requestDigest(session, REQUEUE_PURPOSE, { task, proposals, requeuedAt }),
  };
}

async function readDetail(
  session: WebSession,
  row: Escalation,
): Promise<{ kind: 'OK'; detail: RefundDetail } | Exclude<RefundQueue, { kind: 'OK' }>> {
  const response = await readReconciliation(session, row.paymentIntentId);
  const parsed = reconciliation.safeParse(response.data);
  const malformed = { kind: 'MALFORMED', correlationId: response.correlationId } as const;
  if (!parsed.success) return malformed;
  const { paymentIntentId, task } = parsed.data;
  if (
    paymentIntentId !== row.paymentIntentId ||
    task?.id !== row.id ||
    task.kind !== row.kind ||
    !task.escalatedAt ||
    Date.parse(task.escalatedAt) !== Date.parse(row.escalatedAt) ||
    task.attempts !== row.attempts ||
    task.lastOutcome !== row.lastOutcome
  )
    return { kind: 'STALE' };
  return activeDetail(session, parsed.data, response.correlationId);
}

// A status read can offer a retry only for the same actionable target the
// queue would present. A subsequent command still revalidates the signed queue.
function activeDetail(
  session: WebSession,
  data: Reconciliation,
  correlationId: string,
): { kind: 'OK'; detail: RefundDetail } | Exclude<RefundQueue, { kind: 'OK' }> {
  const { paymentIntentId, task, resolutions, failureReason } = data;
  if (
    task?.status !== 'ESCALATED' ||
    !task.escalatedAt ||
    task.doneAt !== null ||
    task.resolution !== null ||
    task.resolvedBy !== null
  )
    return { kind: 'STALE' };

  const history = validatedHistory(data, task, Date.parse(task.escalatedAt), correlationId);
  if (history.kind !== 'OK') return history;
  const { pending } = history;
  const { requeuedAt } = history.detail;
  const actorId = resolverId(session);
  const rejection =
    pending && actorId && pending.proposedBy !== actorId
      ? {
          resolutionId: pending.id,
          baseline: proposalBaseline(session, pending),
          submissionId: rejectionKey(session, pending, actorId),
        }
      : null;
  const requeue = pending ? null : requeueTargetFor(session, task, history.detail);
  // Only an unanswered refund can take a provider observation. Economic
  // remains authoritative for resolver grants and separation of duties.
  const unanswered =
    task.kind === 'REFUND'
      ? failureReason === 'REFUND_REQUESTED' || failureReason === 'REFUND_UNKNOWN'
      : failureReason === 'CAPTURED_REFUND_UNKNOWN';
  const proposalTarget =
    unanswered && actorId && (!pending || pending.proposedBy === actorId)
      ? {
          taskId: task.id,
          escalatedAt: task.escalatedAt,
          // Stable across tabs and a lost reply. A rejection starts a new attempt.
          submissionId: requestDigest(session, PROPOSE_PURPOSE, {
            organizationId: actingOrganizationId(session),
            actorId,
            paymentIntentId,
            task,
            failureReason,
            requeuedAt,
            history: resolutions.filter((entry) => entry !== pending),
          }),
          historyDigest: requestDigest(session, PROPOSE_PURPOSE, { resolutions }),
          historySize: resolutions.length,
          pending: pending
            ? {
                resolutionId: pending.id,
                recordedAt: pending.proposedAt,
                digest: requestDigest(session, PROPOSE_PURPOSE, {
                  providerOutcome: pending.providerOutcome,
                  evidenceReference: pending.evidenceReference,
                  reason: pending.reason,
                }),
              }
            : null,
        }
      : null;
  return {
    kind: 'OK',
    detail: {
      ...history.detail,
      requeue,
      rejection,
      proposalTarget,
    },
  };
}

export function mayReadRefundQueue(session: WebSession): boolean {
  const authority = sessionAuthority(session);
  return !!authority?.organizationId && rolesGuardAdmits(authority.roles, PLATFORM_ROLES);
}

function paymentCaseKey(session: WebSession): string {
  return requestDigest(session, PAYMENT_CASE_PURPOSE, {
    organizationId: actingOrganizationId(session),
    actorId: resolverId(session),
  });
}

function creditDigest(
  session: WebSession,
  walletId: string,
  { id, amountMinor, createdAt }: PaymentRow,
  { transactionId, capturedAt }: { transactionId: string; capturedAt: string },
): string {
  return requestDigest(session, WALLET_CREDIT_PURPOSE, {
    walletId,
    id,
    amountMinor,
    createdAt,
    capturedAt,
    transactionId,
  });
}

function matchesCredit(
  session: WebSession,
  walletId: string,
  payment: PaymentDetail,
  credit: string,
): boolean {
  return (
    payment.originalCredit === 'POSTED' &&
    !!payment.capturedAt &&
    creditDigest(session, walletId, payment, {
      transactionId: payment.verifiedTransactionId,
      capturedAt: payment.capturedAt,
    }) === credit
  );
}

// Only the wallet's validated rows supply targets. Keep even the payment ID out
// of the readable signed payload and use a distinct purpose from queue actions.
export function paymentRefundCaseLinks(
  session: WebSession,
  rows: readonly PaymentRow[],
  history: PaymentHistoryFields,
  source: {
    walletId: string;
    page: PaymentPage | undefined;
    selection: PaymentSelection | undefined;
  },
): ReadonlyMap<string, string> {
  const links = new Map<string, string>();
  if (!mayReadRefundQueue(session)) return links;
  const key = paymentCaseKey(session);
  for (const row of rows) {
    const refunded = row.progress === 'REFUNDED';
    if (!refunded && !pendingRefund.safeParse(row.progress).success) continue;
    const reference = !refunded && refundCreditReference(source.page, source.selection, row.id);
    const credit = reference ? creditDigest(session, source.walletId, row, reference) : undefined;
    const target = seal(
      {
        paymentIntentId: row.id,
        createdAt: row.createdAt,
        refunded,
        history,
        credit,
        marker: credit ? row.progress : undefined,
      },
      key,
    );
    links.set(
      row.id,
      pageHref(session, '/wallet/reconciliation#refund-detail', {
        refundCase: signPayload(session, PAYMENT_CASE_PURPOSE, { target }, LINK_TTL_SECONDS),
      }),
    );
  }
  return links;
}

type CaseSelection = {
  caseTarget: z.infer<typeof paymentCaseTarget>;
  fields: z.infer<typeof paymentCaseQuery>;
  history?: PaymentHistoryFields;
};

export type PaymentRefundCase =
  | {
      kind: 'ESCALATED';
      selection: CaseSelection;
      detail: RefundHistory & {
        requeue?: NonNullable<RefundDetail['requeue']> & { credit: string };
      };
      escalatedAt: string;
      attempts: number;
      review?: string;
      reviewedMode?: 'SIMULATED';
    }
  | { kind: 'PENDING'; selection: CaseSelection; createdAt: string }
  | { kind: 'DONE'; selection: CaseSelection; doneAt: string }
  | { kind: 'MISSING' }
  | (Extract<RefundQueue, { kind: 'UNAVAILABLE' }> & { retryCase: string })
  | Exclude<RefundQueue, { kind: 'OK' | 'UNAVAILABLE' }>;

// The owner returns the latest task for this payment, including cases outside
// the escalation queue. A case alone never authorizes a queue action.
export async function fetchPaymentRefundCase(
  session: WebSession,
  page: PageParamsResult,
): Promise<PaymentRefundCase> {
  if (!mayReadRefundQueue(session)) return { kind: 'FORBIDDEN' };
  const query = caseRequest.safeParse(page.params);
  if (page.kind !== 'valid' || !query.success) return { kind: 'STALE' };
  const signed = verifyPayload(
    session,
    PAYMENT_CASE_PURPOSE,
    query.data.refundCase,
    paymentCaseLink,
  );
  const opened = signed && open(signed.target, paymentCaseKey(session), sealedCase);
  if (!opened) return { kind: 'STALE' };
  const { history: paymentHistory, credit, marker, ...target } = opened;
  const { refundCase, requeueReview } = query.data;

  try {
    const response = await readReconciliation(session, target.paymentIntentId);
    const parsed = reconciliation.safeParse(response.data);
    const malformed = { kind: 'MALFORMED', correlationId: response.correlationId } as const;
    if (!parsed.success) return malformed;
    const { paymentIntentId, failureReason, task, resolutions } = parsed.data;
    if (paymentIntentId !== target.paymentIntentId) return { kind: 'STALE' };
    if (requeueReview && task?.status !== 'ESCALATED') return { kind: 'STALE' };
    const selection = { caseTarget: target, fields: { refundCase }, history: paymentHistory };
    if (!task) return { kind: 'MISSING' };
    if (
      task.kind !== 'REFUND' ||
      (!ULID_REGEX.test(task.id.slice(TASK_PREFIX.length)) &&
        task.id !== TASK_PREFIX + paymentIntentId) ||
      precedes(task.createdAt, target.createdAt)
    )
      return { kind: 'STALE' };
    if (task.escalatedAt && precedes(task.escalatedAt, task.createdAt)) return malformed;
    if (
      resolutions.some(
        (entry) =>
          entry.paymentIntentId !== paymentIntentId ||
          (entry.taskId === task.id && (!entry.evidenceReference.trim() || !entry.reason.trim())),
      )
    )
      return malformed;
    if (task.status === 'DONE') {
      if (
        failureReason !== null ||
        !task.doneAt ||
        !task.resolvedBy?.trim() ||
        !refundResolution.safeParse(task.resolution).success ||
        (target.refunded &&
          task.resolution !== 'REFUNDED' &&
          task.resolution !== 'NOTHING_TO_RECONCILE') ||
        precedes(task.doneAt, task.escalatedAt ?? task.createdAt) ||
        resolutions.some((entry) => entry.taskId === task.id && entry.status === 'PENDING_APPROVAL')
      )
        return { kind: 'STALE' };
      return { kind: 'DONE', selection, doneAt: task.doneAt };
    }
    if (
      target.refunded ||
      !pendingRefund.safeParse(failureReason).success ||
      task.doneAt !== null ||
      task.resolvedBy !== null ||
      task.resolution !== null
    )
      return { kind: 'STALE' };
    if (task.status === 'PENDING') {
      if (resolutions.some((entry) => entry.taskId === task.id && entry.status !== 'REJECTED'))
        return { kind: 'STALE' };
      return { kind: 'PENDING', selection, createdAt: task.createdAt };
    }
    if (!task.escalatedAt) return malformed;
    const history = validatedHistory(
      parsed.data,
      task,
      Date.parse(task.escalatedAt),
      response.correlationId,
    );
    if (history.kind !== 'OK') return history;
    const review =
      credit && marker === failureReason && !history.pending && resolverId(session)
        ? requestDigest(session, CASE_REVIEW_PURPOSE, { refundCase, snapshot: parsed.data })
        : undefined;
    const result = {
      kind: 'ESCALATED',
      selection,
      detail: history.detail,
      escalatedAt: task.escalatedAt,
      attempts: task.attempts,
      review,
    } as const;
    if (!requeueReview) return result;
    if (requeueReview !== review || !credit) return { kind: 'STALE' };
    const reviewedMode = await fetchDemoMode(session);
    if (reviewedMode !== 'SIMULATED') return { kind: 'STALE' };
    const wallet = await fetchWallet(session);
    const payment =
      wallet.kind === 'OK'
        ? await fetchPaymentIntent(session, wallet.data, paymentIntentId)
        : wallet;
    if (payment.kind !== 'OK')
      return payment.kind === 'UNAVAILABLE'
        ? { ...payment, retryCase: refundCase }
        : payment.kind === 'NOT_FOUND'
          ? { kind: 'STALE' }
          : payment;
    if (
      wallet.kind !== 'OK' ||
      payment.data.progress !== failureReason ||
      !payment.data.capturedAt ||
      precedes(task.createdAt, payment.data.capturedAt) ||
      !matchesCredit(session, wallet.data.id, payment.data, credit)
    )
      return { kind: 'STALE' };
    const requeue = requeueTargetFor(session, task, history.detail);
    return requeue
      ? { ...result, reviewedMode, detail: { ...result.detail, requeue: { ...requeue, credit } } }
      : { kind: 'STALE' };
  } catch (error) {
    if (!(error instanceof GatewayRequestError)) throw error;
    if (error.status === 401 || error.status === 403) return { kind: 'FORBIDDEN' };
    if (error.status === 404) return { kind: 'MISSING' };
    // Keep the verified link's original expiry. Only an owner-confirmed selection can reopen the wallet.
    return {
      kind: 'UNAVAILABLE',
      status: error.status,
      correlationId: error.correlationId,
      retryCase: query.data.refundCase,
    };
  }
}

export async function fetchRefundQueue(
  session: WebSession,
  page: PageParamsResult,
): Promise<RefundQueue> {
  if (!mayReadRefundQueue(session)) return { kind: 'FORBIDDEN' };
  if (page.kind === 'rejected') return { kind: 'STALE' };

  const flag = reviewFlag.safeParse(page.params.awaitingReview);
  const filter = refundKind.optional().safeParse(page.params.kind);
  const history = historyView.safeParse(page.params.history);
  if (!flag.success || !filter.success || !history.success) return { kind: 'STALE' };
  const kind = filter.data;
  const awaitingReview = flag.data === 'true';
  // A task may belong to multiple queues. Bind links to the active filters.
  const scope = (awaitingReview ? ':awaitingReview' : '') + (kind ? ':kind:' + kind : '');
  const cursorPurpose = CURSOR_PURPOSE + scope;
  const query = new URLSearchParams({ limit: String(PAGE_SIZE) });
  if (awaitingReview) query.set('awaitingReview', 'true');
  if (kind) query.set('kind', kind);
  const seen = new Set<string>();
  if (page.params.cursor !== undefined) {
    const payload = verifyPayload(session, cursorPurpose, page.params.cursor, cursorPayload);
    const cursor = payload && open(payload.target, queueCursorKey(session, cursorPurpose), taskId);
    if (!cursor) return { kind: 'STALE' };
    query.set('cursor', cursor);
    seen.add(cursor);
  }
  const purpose = `${SELECTION_PURPOSE}${scope}:${query.get('cursor') ?? ''}`;
  const selection = verifyPayload(session, purpose, page.params.selection, selectionPayload);
  if (page.params.selection !== undefined && !selection) return { kind: 'STALE' };
  // History changes the projection of one verified pending case, never the queue scope.
  if (history.data && (!awaitingReview || !selection)) return { kind: 'STALE' };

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
      if (seen.has(row.id) || (kind && row.kind !== kind)) return malformed;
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
        if (!history.data) detail = { ...detail, proposals, earlierRejections: [] };
      }
    }
    return {
      kind: 'OK',
      detail,
      items: items.map((row) => ({
        paymentIntentId: row.paymentIntentId,
        kind: row.kind,
        attempts: row.attempts,
        escalatedAt: row.escalatedAt,
        selection: signPayload(session, purpose, { snapshot: snapshot(row) }, LINK_TTL_SECONDS),
      })),
      nextCursor: nextCursor
        ? signPayload(
            session,
            cursorPurpose,
            { target: seal(nextCursor, queueCursorKey(session, cursorPurpose)) },
            LINK_TTL_SECONDS,
          )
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

// The signed selection identifies a snapshot, not an entitlement to a payment.
// Resolve it against the current tenant's case or queue on every wallet read.
export async function fetchRefundPaymentTarget(
  session: WebSession,
  page: PageParamsResult,
): Promise<{
  paymentId: string;
  fields: RefundPaymentFields;
  returnHref: string;
  caseTarget?: CaseSelection['caseTarget'];
  history?: PaymentHistoryFields;
} | null> {
  if (page.kind !== 'valid' || page.params.paymentId !== undefined) return null;
  if (page.params.refundCase !== undefined) {
    const parsed = walletCaseQuery.safeParse(page.params);
    if (!parsed.success) return null;
    const result = await fetchPaymentRefundCase(session, {
      kind: page.kind,
      params: { refundCase: parsed.data.refundCase },
    });
    if (!('selection' in result)) return null;
    return {
      ...result.selection,
      paymentId: result.selection.caseTarget.paymentIntentId,
      returnHref: pageHref(
        session,
        '/wallet/reconciliation#refund-detail',
        result.selection.fields,
      ),
    };
  }
  const parsed = refundPaymentFields.safeParse(page.params);
  if (!parsed.success || !mayReadRefundQueue(session)) return null;
  const { refundCursor: cursor, refundKind: kind, refundReview: awaitingReview } = parsed.data;
  const view = readQueueView(session, parsed.data);
  if (!view) return null;
  const params = {
    selection: view.selection,
    cursor,
    kind,
    awaitingReview,
    queueTrail: view.queueTrail,
    history: view.history,
    walletOrigin: view.origin?.token,
  };
  const queuePage = { kind: page.kind, params };
  if (!readQueueTrail(session, queuePage, view.origin?.token)) return null;
  const queue = await fetchRefundQueue(session, queuePage);
  if (queue.kind !== 'OK' || !queue.detail) return null;
  return {
    paymentId: queue.detail.paymentIntentId,
    fields: parsed.data,
    returnHref: pageHref(session, '/wallet/reconciliation#refund-detail', params),
  };
}

export function proposalOffer(
  session: WebSession,
  page: PageParamsResult,
  result: RefundQueue,
  mode: DemoMode,
): { operation: 'propose'; ticket: string; submissionId: string } | null {
  const { selection, cursor, awaitingReview, kind } = page.params;
  if (
    result.kind !== 'OK' ||
    mode !== 'SIMULATED' ||
    typeof selection !== 'string' ||
    awaitingReview === 'true' ||
    !result.detail?.proposalTarget ||
    !result.detail.requeue
  )
    return null;
  const { submissionId, taskId, escalatedAt, historyDigest, historySize } =
    result.detail.proposalTarget;
  const target = seal(
    {
      paymentIntentId: result.detail.paymentIntentId,
      taskId,
      escalatedAt,
      historyDigest,
      historySize,
    },
    statusKey(session, submissionId),
  );
  return {
    operation: 'propose',
    submissionId,
    ticket: signPayload(
      session,
      PROPOSE_PURPOSE,
      { selection, kind, cursor: cursor ?? null, mode, submissionId, target },
      LINK_TTL_SECONDS,
    ),
  };
}

export function reconciliationOffer(
  session: WebSession,
  page: PageParamsResult,
  result: RefundQueue,
  mode: DemoMode,
): { operation: 'reject' | 'requeue'; ticket: string; submissionId: string } | null {
  const { selection, cursor, awaitingReview, kind } = page.params;
  if (result.kind !== 'OK' || !result.detail || mode === 'UNKNOWN' || typeof selection !== 'string')
    return null;
  if (result.detail.rejection && mode === 'SIMULATED') {
    const { baseline, submissionId } = result.detail.rejection;
    return {
      operation: 'reject',
      submissionId,
      ticket: signPayload(
        session,
        REJECT_PURPOSE,
        {
          selection,
          kind,
          cursor: cursor ?? null,
          awaitingReview: awaitingReview === 'true',
          target: seal(
            { paymentIntentId: result.detail.paymentIntentId },
            statusKey(session, submissionId),
          ),
          mode,
          baseline,
          submissionId,
        },
        LINK_TTL_SECONDS,
      ),
    };
  }
  if (!result.detail.requeue || awaitingReview === 'true') return null;
  const filter = refundKind.optional().safeParse(kind);
  if (!filter.success || Array.isArray(cursor)) return null;
  return requeueOffer(session, result.detail.paymentIntentId, result.detail.requeue, {
    selection,
    kind: filter.data,
    cursor: cursor ?? null,
    mode,
  });
}

export function paymentRequeueOffer(
  session: WebSession,
  result: PaymentRefundCase,
): ReturnType<typeof requeueOffer> | null {
  if (
    result.kind !== 'ESCALATED' ||
    !result.reviewedMode ||
    !result.review ||
    !result.detail.requeue
  )
    return null;
  return requeueOffer(session, result.detail.paymentIntentId, result.detail.requeue, {
    selection: result.selection.fields.refundCase,
    kind: 'REFUND',
    cursor: null,
    mode: result.reviewedMode,
    requeueReview: result.review,
  });
}

function requeueOffer(
  session: WebSession,
  paymentIntentId: string,
  requeue: NonNullable<RefundDetail['requeue']> & { credit?: string },
  source: Pick<
    z.infer<typeof requeueTicket>,
    'selection' | 'kind' | 'cursor' | 'mode' | 'requeueReview'
  >,
): { operation: 'requeue'; ticket: string; submissionId: string } {
  const { submissionId, baseline, ...task } = requeue;
  // A requeued task leaves the queue. Keep its exact locator private even
  // when the browser loses the entire action response.
  const target = seal({ paymentIntentId, ...task }, statusKey(session, submissionId));
  return {
    operation: 'requeue',
    submissionId,
    ticket: signPayload(
      session,
      REQUEUE_PURPOSE,
      { ...source, baseline, submissionId, target },
      LINK_TTL_SECONDS,
    ),
  };
}

export type ReconciliationState =
  | { kind: 'IDLE' | 'CONFLICT' | 'STALE' | 'INVALID' | 'UNAVAILABLE' }
  | { kind: 'CONFIRMED'; statusTicket?: string }
  | { kind: 'REQUEUE_CONFIRMED'; statusTicket: string }
  | { kind: 'REQUEUE_RECORDED'; recordedAt: string; statusTicket: string }
  | { kind: 'RESOLUTION_RECORDED'; recordedAt: string }
  | { kind: 'REFUSED'; reason: SessionRefusal | 'ACCESS' | 'CSRF' }
  | (UnconfirmedWriteState & { checked?: boolean; retryAllowed?: true });

export const refundObservation = z.strictObject({
  providerOutcome: proposal.shape.providerOutcome,
  evidenceReference: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]{2,127}$/),
  reason: z.string().trim().min(3).max(500),
});

function proposalBody(
  body: z.infer<typeof refundObservation>,
  target: { taskId: string; escalatedAt: string },
): Record<string, string> {
  return { ...body, expectedTaskId: target.taskId, expectedEscalatedAt: target.escalatedAt };
}

function proposalAfterSnapshot(
  session: WebSession,
  target: z.infer<typeof proposalLocator>,
  entries: Proposal[],
): Proposal | undefined {
  // Economic returns newest first. Only the first addition to the signed
  // history can be ours. Older tickets can still verify the newest entry.
  const index = target.historySize === undefined ? 0 : entries.length - target.historySize - 1;
  const candidate = entries[index];
  if (!candidate || new Set(entries.map(({ id }) => id)).size !== entries.length) return;
  const resolutions = entries.slice(index + 1);
  if (requestDigest(session, PROPOSE_PURPOSE, { resolutions }) !== target.historyDigest) return;

  // Another review can start only after a second resolver rejected its predecessor.
  let earliest = Date.parse(target.escalatedAt);
  for (let i = index; i >= 0; i--) {
    const entry = entries[i];
    if (
      !entry ||
      entry.paymentIntentId !== target.paymentIntentId ||
      entry.taskId !== target.taskId ||
      !entry.fourEyes ||
      !entry.proposedBy.trim() ||
      Date.parse(entry.proposedAt) < earliest ||
      (i > 0 && entry.status !== 'REJECTED')
    )
      return;
    if (entry.status === 'PENDING_APPROVAL') {
      if (entry.decidedBy !== null || entry.decidedAt !== null || entry.decisionReason !== null)
        return;
    } else {
      if (
        !entry.decidedBy?.trim() ||
        entry.decidedBy.trim() === entry.proposedBy.trim() ||
        !entry.decidedAt ||
        !entry.decisionReason?.trim() ||
        Date.parse(entry.decidedAt) < Date.parse(entry.proposedAt)
      )
        return;
      earliest = Date.parse(entry.decidedAt);
    }
  }
  return candidate;
}

export async function proposeRefund(
  session: WebSession,
  ticket: FormDataEntryValue | null,
  submissionId: FormDataEntryValue | null,
  body: z.infer<typeof refundObservation>,
  checkOnly = false,
): Promise<ReconciliationState> {
  const actorId = resolverId(session);
  if (!mayReadRefundQueue(session) || !actorId) return { kind: 'REFUSED', reason: 'ACCESS' };
  const signed = verifyPayload(session, PROPOSE_PURPOSE, ticket, proposalTicket);
  if (!signed || signed.submissionId !== submissionId) return { kind: 'STALE' };
  const locator = open(signed.target, statusKey(session, signed.submissionId), proposalLocator);
  if (!locator || (await fetchDemoMode(session)) !== signed.mode) return { kind: 'STALE' };
  if (checkOnly) {
    // History identifies the candidate. Only economic can verify that the
    // original key, actor and request produced this exact resolution.
    try {
      const response = await readReconciliation(session, locator.paymentIntentId);
      const history = reconciliation.safeParse(response.data);
      if (
        !history.success ||
        history.data.paymentIntentId !== locator.paymentIntentId ||
        history.data.task?.id !== locator.taskId ||
        history.data.task.escalatedAt !== locator.escalatedAt
      )
        return { kind: 'STALE' };
      if (history.data.resolutions.length === locator.historySize) {
        const active = activeDetail(session, history.data, response.correlationId);
        const target = active.kind === 'OK' && active.detail.proposalTarget;
        if (
          target &&
          !target.pending &&
          target.submissionId === submissionId &&
          target.historyDigest === locator.historyDigest
        )
          return { kind: 'UNCONFIRMED', correlationId: response.correlationId, retryAllowed: true };
        return { kind: 'STALE' };
      }
      const entry = proposalAfterSnapshot(session, locator, history.data.resolutions);
      if (
        !entry ||
        entry.proposedBy !== actorId ||
        entry.providerOutcome !== body.providerOutcome ||
        entry.reason !== body.reason ||
        entry.evidenceReference !== body.evidenceReference
      )
        return { kind: 'STALE' };
      return verifyResolutionReceipt(
        session,
        {
          operation: 'propose',
          paymentIntentId: locator.paymentIntentId,
          submissionId,
          resolutionId: entry.id,
          recordedAt: entry.proposedAt,
        },
        proposalBody(body, locator),
        checkOnly,
      );
    } catch (error) {
      if (!(error instanceof GatewayRequestError)) throw error;
      return { kind: 'UNAVAILABLE' };
    }
  }
  const result = await fetchRefundQueue(session, {
    kind: 'valid',
    params: { selection: signed.selection, kind: signed.kind, cursor: signed.cursor ?? undefined },
  });
  if (result.kind === 'FORBIDDEN') return { kind: 'REFUSED', reason: 'ACCESS' };
  if (result.kind === 'UNAVAILABLE' || result.kind === 'MALFORMED') return { kind: 'UNAVAILABLE' };
  if (result.kind !== 'OK' || !result.detail?.proposalTarget) return { kind: 'STALE' };
  const { paymentIntentId, proposalTarget: target } = result.detail;
  if (target.submissionId !== submissionId) return { kind: 'STALE' };
  if (target.pending) {
    if (target.pending.digest !== requestDigest(session, PROPOSE_PURPOSE, body))
      return { kind: 'CONFLICT' };
    return verifyResolutionReceipt(
      session,
      {
        operation: 'propose',
        paymentIntentId,
        submissionId,
        resolutionId: target.pending.resolutionId,
        recordedAt: target.pending.recordedAt,
      },
      proposalBody(body, target),
      checkOnly,
    );
  }

  const receipt = proposal.refine(
    (entry) =>
      entry.paymentIntentId === paymentIntentId &&
      entry.taskId === target.taskId &&
      Date.parse(entry.proposedAt) >= Date.parse(target.escalatedAt) &&
      entry.proposedBy === actorId &&
      entry.status === 'PENDING_APPROVAL' &&
      entry.fourEyes &&
      entry.decidedBy === null &&
      entry.decidedAt === null &&
      entry.decisionReason === null &&
      entry.providerOutcome === body.providerOutcome &&
      entry.evidenceReference === body.evidenceReference &&
      entry.reason === body.reason,
  );
  return sendCommand(
    session,
    paymentIntentId,
    'resolutions',
    submissionId,
    proposalBody(body, target),
    receipt,
  );
}

type RequeueTarget = Omit<z.infer<typeof requeueTarget>, 'paymentIntentId'>;

function requeueBody(
  target: Pick<RequeueTarget, 'id' | 'escalatedAt'>,
  reason: string,
): Record<string, string> {
  return {
    reason,
    expectedTaskId: target.id,
    expectedStatus: 'ESCALATED',
    expectedEscalatedAt: target.escalatedAt,
  };
}

function isRequeueId(id: string): boolean {
  return id.startsWith(REQUEUE_PREFIX) && ULID_REGEX.test(id.slice(REQUEUE_PREFIX.length));
}

function sameEscalation(task: ReconciliationTask, target: RequeueTarget): boolean {
  return (
    task.id === target.id &&
    task.kind === target.kind &&
    task.createdAt === target.createdAt &&
    task.escalatedAt === target.escalatedAt &&
    !precedes(target.escalatedAt, task.createdAt)
  );
}

function pendingTask(task: ReconciliationTask): boolean {
  return (
    task.status === 'PENDING' &&
    task.doneAt === null &&
    task.resolution === null &&
    task.resolvedBy === null
  );
}

function justRequeued(task: ReconciliationTask): boolean {
  return task.attempts === 0 && task.lastOutcome === 'REQUEUED';
}

function requeueReceipt(target: RequeueTarget): z.ZodType<ReconciliationTask> {
  return reconciliation.shape.task
    .unwrap()
    .refine((task) => sameEscalation(task, target) && pendingTask(task) && justRequeued(task));
}

// PaymentReconciler.retry updates the attempt counter and outcome together.
// Only the read path may observe this later state. A deferral is not a retry.
const workerRetryOutcomes = new Set([
  'PROVIDER_OUTCOME_UNKNOWN',
  'PROVIDER_UNREACHABLE',
  'PROVIDER_NOT_FOUND_UNCERTAIN',
  'APPLY_FAILED',
]);

function retriedByWorker(task: ReconciliationTask): boolean {
  return (
    task.attempts > 0 && task.lastOutcome !== null && workerRetryOutcomes.has(task.lastOutcome)
  );
}

// A receipt carries the sealed locator and a keyed comparison for the reason.
// Neither the write offer nor free text needs to travel on a status refresh.
function receiptLookup(
  session: WebSession,
  { target, mode, submissionId }: z.infer<typeof requeueTicket>,
  reason: string,
): RequeueLookup {
  return {
    target,
    mode,
    submissionId,
    reasonDigest: requestDigest(session, REQUEUE_STATUS_PURPOSE, { target, reason }),
  };
}

interface RequeueHistory {
  paymentIntentId: string;
  task: ReconciliationTask;
  failureReason: string | null;
  recordedAt: string;
  credit?: string;
}

interface AuthorizedRequeue {
  actorId: string;
  target: z.infer<typeof requeueTarget>;
}

async function authorizeRequeueLookup(
  session: WebSession,
  lookup: RequeueLookup,
): Promise<AuthorizedRequeue | null> {
  const actorId = resolverId(session);
  if (!mayReadRefundQueue(session) || !actorId) return null;
  const target = open(lookup.target, statusKey(session, lookup.submissionId), requeueTarget);
  if (!target || (await fetchDemoMode(session)) !== lookup.mode) return null;
  return { actorId, target };
}

async function readRequeueHistory(
  session: WebSession,
  lookup: RequeueLookup,
  { actorId, target }: AuthorizedRequeue,
): Promise<RequeueHistory | null> {
  try {
    const response = await readReconciliation(session, target.paymentIntentId);
    const parsed = reconciliation.safeParse(response.data);
    if (!parsed.success) return null;
    const { paymentIntentId, task, resolutions, requeues } = parsed.data;
    if (
      paymentIntentId !== target.paymentIntentId ||
      !task ||
      !sameEscalation(task, target) ||
      (task.status !== 'DONE' &&
        (!pendingTask(task) || (!justRequeued(task) && !retriedByWorker(task)))) ||
      new Set(resolutions.map((entry) => entry.id)).size !== resolutions.length ||
      new Set(requeues.map((entry) => entry.id)).size !== requeues.length
    )
      return null;
    const current = requeues.filter(
      (entry) => entry.taskId === target.id && !precedes(entry.createdAt, target.escalatedAt),
    );
    const [entry] = current;
    if (
      current.length !== 1 ||
      !entry ||
      !isRequeueId(entry.id) ||
      (lookup.requeueDigest !== undefined &&
        requestDigest(session, REQUEUE_STATUS_PURPOSE, {
          target: lookup.target,
          requeueId: entry.id,
        }) !== lookup.requeueDigest) ||
      !precedes(target.escalatedAt, entry.createdAt) ||
      (lookup.recordedAt !== undefined && entry.createdAt !== lookup.recordedAt) ||
      entry.requestedBy !== actorId ||
      requestDigest(session, REQUEUE_STATUS_PURPOSE, {
        target: lookup.target,
        reason: entry.reason,
      }) !== lookup.reasonDigest
    )
      return null;

    // The detail reads can straddle a new escalation. All decisions on this
    // task must have closed before it could have been put back in the queue.
    for (const decision of resolutions) {
      if (decision.paymentIntentId !== paymentIntentId) return null;
      if (decision.taskId !== target.id) continue;
      if (
        decision.status !== 'REJECTED' ||
        !decision.decidedAt ||
        precedes(decision.decidedAt, decision.proposedAt) ||
        precedes(entry.createdAt, decision.decidedAt)
      )
        return null;
    }
    return {
      paymentIntentId,
      task,
      failureReason: parsed.data.failureReason,
      recordedAt: entry.createdAt,
      credit: target.credit,
    };
  } catch (error) {
    if (!(error instanceof GatewayRequestError)) throw error;
    return null;
  }
}

// The original command can be verified even after the case moves on. A
// matching history entry alone can never confirm which command produced it.
export async function readRequeueRecord(
  session: WebSession,
  ticket: FormDataEntryValue | null,
  submissionId: FormDataEntryValue | null,
  reason: string,
): Promise<Extract<
  ReconciliationState,
  { kind: 'REQUEUE_CONFIRMED' | 'REQUEUE_RECORDED' }
> | null> {
  const signed = verifyPayload(session, REQUEUE_PURPOSE, ticket, requeueTicket);
  if (!signed || signed.submissionId !== submissionId) return null;
  const lookup = receiptLookup(session, signed, reason);
  const authorized = await authorizeRequeueLookup(session, lookup);
  if (!authorized) return null;
  const { target } = authorized;
  const answer = await writeThroughGateway(session, {
    path: `/v1/payment-intents/${encodeURIComponent(target.paymentIntentId)}/reconciliation/requeue/receipt`,
    submissionId: lookup.submissionId,
    body: requeueBody(target, reason),
    schema: z.strictObject({
      operation: z.literal('requeue'),
      submissionId: z.literal(lookup.submissionId),
      paymentIntentId: z.literal(target.paymentIntentId),
      requeueId: z.string().refine(isRequeueId),
      taskId: z.literal(target.id),
      kind: z.literal(target.kind),
      taskCreatedAt: z.literal(target.createdAt),
      escalatedAt: z.literal(target.escalatedAt),
    }),
    mapping: { paths: {} },
  });
  if (answer.kind === 'CREATED') {
    const requeueDigest = requestDigest(session, REQUEUE_STATUS_PURPOSE, {
      target: lookup.target,
      requeueId: answer.data.requeueId,
    });
    return {
      kind: 'REQUEUE_CONFIRMED',
      statusTicket: signPayload(
        session,
        REQUEUE_STATUS_PURPOSE,
        { ...lookup, requeueDigest },
        LINK_TTL_SECONDS,
      ),
    };
  }
  const history = await readRequeueHistory(session, lookup, authorized);
  if (
    !history ||
    (history.task.status !== 'PENDING' && !(history.credit && completedRefund(history)))
  )
    return null;
  const { recordedAt } = history;
  return {
    kind: 'REQUEUE_RECORDED',
    recordedAt,
    statusTicket: signPayload(
      session,
      REQUEUE_STATUS_PURPOSE,
      { ...lookup, recordedAt },
      LINK_TTL_SECONDS,
    ),
  };
}

export type RequeueStatus =
  | { kind: 'PENDING'; attempts: number; nextAttemptAt: string }
  | { kind: 'POSTED'; doneAt: string; postedAt: string; progress: 'REFUNDED' }
  | { kind: 'CLOSED'; doneAt: string; progress?: 'CAPTURED' | null }
  | { kind: 'UNAVAILABLE' };

function completedRefund({ task, recordedAt, failureReason }: RequeueHistory): boolean {
  return (
    task.status === 'DONE' &&
    task.kind === 'REFUND' &&
    !!task.doneAt &&
    !!task.resolvedBy?.trim() &&
    !precedes(task.doneAt, recordedAt) &&
    failureReason === null &&
    refundResolution.safeParse(task.resolution).success
  );
}

function closedWithoutReversalProof(history: RequeueHistory): boolean {
  const { task, failureReason } = history;
  if (task.kind === 'REFUND')
    return (
      failureReason === null &&
      refundResolution.safeParse(task.resolution).success &&
      task.resolution !== 'REFUNDED'
    );
  switch (task.resolution) {
    case 'UNCREDITED_REFUNDED':
      return failureReason === 'CAPTURED_REFUND_UNKNOWN';
    case 'UNCREDITED_DECLINED':
    case 'UNCREDITED_NOT_REACHED':
      return failureReason === 'CAPTURED_NOT_CREDITED';
    case 'NOTHING_TO_RECONCILE':
      return failureReason === null;
    default:
      return false;
  }
}

export async function fetchRequeueStatus(
  session: WebSession,
  ticket: FormDataEntryValue | null,
): Promise<RequeueStatus> {
  const unavailable = { kind: 'UNAVAILABLE' } as const;
  const lookup = verifyPayload(session, REQUEUE_STATUS_PURPOSE, ticket, requeueLookup);
  if (!lookup) return unavailable;
  const authorized = await authorizeRequeueLookup(session, lookup);
  if (!authorized) return unavailable;
  const history = await readRequeueHistory(session, lookup, authorized);
  if (!history) return unavailable;
  const { task, recordedAt, failureReason, paymentIntentId } = history;
  if (task.status === 'PENDING') {
    const active =
      task.kind === 'REFUND'
        ? pendingRefund.safeParse(failureReason).success
        : failureReason === 'CAPTURED_REFUND_UNKNOWN';
    // The initial schedule is set before the requeue history is inserted.
    // A worker retry, however, can only be scheduled after that record.
    const earliest = task.attempts === 0 ? task.escalatedAt : recordedAt;
    if (!active || !earliest || precedes(task.nextAttemptAt, earliest)) return unavailable;
    return { kind: 'PENDING', attempts: task.attempts, nextAttemptAt: task.nextAttemptAt };
  }
  if (
    task.status !== 'DONE' ||
    !task.doneAt ||
    !task.resolvedBy?.trim() ||
    precedes(task.doneAt, recordedAt)
  )
    return unavailable;
  const closed = closedWithoutReversalProof(history)
    ? ({ kind: 'CLOSED', doneAt: task.doneAt } as const)
    : null;
  if (task.kind !== 'REFUND' || lookup.mode !== 'SIMULATED') return closed ?? unavailable;
  if (!closed && (task.resolution !== 'REFUNDED' || failureReason !== null)) return unavailable;

  // Only queue receipts can prove closure independently of wallet access.
  // Wallet-originated checks must still match the selected credit.
  const unreadable = closed ? { ...closed, progress: null } : unavailable;
  const wallet = await fetchWallet(session);
  if (wallet.kind !== 'OK') return history.credit ? unavailable : unreadable;
  const payment = await fetchPaymentIntent(session, wallet.data, paymentIntentId);
  if (
    history.credit &&
    (payment.kind !== 'OK' || !matchesCredit(session, wallet.data.id, payment.data, history.credit))
  )
    return unavailable;
  if (
    payment.kind !== 'OK' ||
    payment.data.originalCredit !== 'POSTED' ||
    !payment.data.capturedAt ||
    precedes(task.createdAt, payment.data.capturedAt)
  )
    return unreadable;
  const { progress } = payment.data;
  // Never attribute a subsequent refund on this payment to a closed attempt.
  if (closed) return progress === 'CAPTURED' ? { ...closed, progress } : unreadable;
  if (
    progress !== 'REFUNDED' ||
    payment.data.refundJournal !== 'POSTED' ||
    precedes(payment.data.refundJournalPostedAt, recordedAt)
  )
    return unavailable;
  return {
    kind: 'POSTED',
    doneAt: task.doneAt,
    postedAt: payment.data.refundJournalPostedAt,
    progress,
  };
}

export async function requeueRefund(
  session: WebSession,
  ticket: FormDataEntryValue | null,
  submissionId: FormDataEntryValue | null,
  reason: string,
): Promise<ReconciliationState> {
  if (!mayReadRefundQueue(session)) return { kind: 'REFUSED', reason: 'ACCESS' };
  const signed = verifyPayload(session, REQUEUE_PURPOSE, ticket, requeueTicket);
  if (!signed || signed.submissionId !== submissionId) return { kind: 'STALE' };
  // Repeat the exact source review. No client-supplied payment ID is a target.
  if (
    signed.requeueReview
      ? signed.mode !== 'SIMULATED'
      : (await fetchDemoMode(session)) !== signed.mode
  )
    return { kind: 'STALE' };
  const result = signed.requeueReview
    ? await fetchPaymentRefundCase(session, {
        kind: 'valid',
        params: { refundCase: signed.selection, requeueReview: signed.requeueReview },
      })
    : await fetchRefundQueue(session, {
        kind: 'valid',
        params: {
          selection: signed.selection,
          kind: signed.kind,
          cursor: signed.cursor ?? undefined,
        },
      });
  if (result.kind === 'FORBIDDEN') return { kind: 'REFUSED', reason: 'ACCESS' };
  if (result.kind === 'UNAVAILABLE' || result.kind === 'MALFORMED') return { kind: 'UNAVAILABLE' };
  if ((result.kind !== 'OK' && result.kind !== 'ESCALATED') || !result.detail?.requeue)
    return { kind: 'STALE' };
  const { paymentIntentId, requeue } = result.detail;
  if (requeue.baseline !== signed.baseline || requeue.submissionId !== submissionId)
    return { kind: 'STALE' };

  const resultState = await sendCommand(
    session,
    paymentIntentId,
    'requeue',
    submissionId,
    requeueBody(requeue, reason),
    requeueReceipt(requeue),
  );
  if (resultState.kind !== 'CONFIRMED') return resultState;
  return {
    kind: 'CONFIRMED',
    statusTicket: signPayload(
      session,
      REQUEUE_STATUS_PURPOSE,
      receiptLookup(session, signed, reason),
      LINK_TTL_SECONDS,
    ),
  };
}

export async function rejectRefundProposal(
  session: WebSession,
  ticket: FormDataEntryValue | null,
  submissionId: FormDataEntryValue | null,
  reason: string,
  retry: boolean,
  checkOnly = false,
): Promise<ReconciliationState> {
  const actorId = resolverId(session);
  if (!mayReadRefundQueue(session) || !actorId) return { kind: 'REFUSED', reason: 'ACCESS' };
  const signed = verifyPayload(session, REJECT_PURPOSE, ticket, rejectionTicket);
  if (!signed || signed.submissionId !== submissionId) return { kind: 'STALE' };
  const locator = open(signed.target, statusKey(session, signed.submissionId), rejectionLocator);
  if (!locator || (await fetchDemoMode(session)) !== signed.mode) return { kind: 'STALE' };

  const result = checkOnly
    ? null
    : await fetchRefundQueue(session, {
        kind: 'valid',
        params: {
          selection: signed.selection,
          kind: signed.kind,
          cursor: signed.cursor ?? undefined,
          awaitingReview: signed.awaitingReview ? 'true' : undefined,
        },
      });
  if (result?.kind === 'FORBIDDEN') return { kind: 'REFUSED', reason: 'ACCESS' };
  if (result?.kind === 'UNAVAILABLE' || result?.kind === 'MALFORMED')
    return { kind: 'UNAVAILABLE' };

  const receipt = proposal.refine(
    (entry) =>
      entry.status === 'REJECTED' &&
      entry.decidedBy === actorId &&
      entry.decisionReason === reason &&
      entry.decidedAt !== null &&
      Date.parse(entry.decidedAt) >= Date.parse(entry.proposedAt) &&
      rejectionKey(session, entry, actorId) === submissionId &&
      proposalBaseline(session, entry) === signed.baseline,
  );
  const target = result?.kind === 'OK' ? result.detail?.rejection : null;
  if (!target || target.baseline !== signed.baseline || target.submissionId !== submissionId) {
    if (!retry) return { kind: 'STALE' };
    // A committed rejection disappears from awaitingReview. A retry may
    // reconcile against economic's history, never write to a stale target.
    try {
      const response = await readReconciliation(session, locator.paymentIntentId);
      const history = reconciliation.safeParse(response.data);
      if (history.success && history.data.paymentIntentId === locator.paymentIntentId) {
        const matches = history.data.resolutions.filter(
          (entry) => rejectionKey(session, entry, actorId) === submissionId,
        );
        const entry = matches[0];
        if (checkOnly && matches.length === 1 && entry?.status === 'PENDING_APPROVAL') {
          const active = activeDetail(session, history.data, response.correlationId);
          const pending = active.kind === 'OK' && active.detail.rejection;
          if (
            pending &&
            pending.submissionId === submissionId &&
            pending.baseline === signed.baseline
          )
            return {
              kind: 'UNCONFIRMED',
              correlationId: response.correlationId,
              retryAllowed: true,
            };
        }
        if (matches.length === 1 && entry?.decidedAt && receipt.safeParse(entry).success)
          return verifyResolutionReceipt(
            session,
            {
              operation: 'reject',
              paymentIntentId: locator.paymentIntentId,
              submissionId,
              resolutionId: entry.id,
              recordedAt: entry.decidedAt,
            },
            { reason },
            checkOnly,
          );
      }
    } catch (error) {
      if (!(error instanceof GatewayRequestError)) throw error;
      return { kind: 'UNAVAILABLE' };
    }
    return { kind: 'STALE' };
  }
  return sendCommand(
    session,
    locator.paymentIntentId,
    `resolutions/${encodeURIComponent(target.resolutionId)}/reject`,
    submissionId,
    { reason },
    receipt,
  );
}

// The receipt endpoints only read completed, bound commands. A miss, a lost
// grant or any disagreement must leave the original outcome unconfirmed.
async function verifyResolutionReceipt(
  session: WebSession,
  expected: {
    operation: 'propose' | 'reject';
    paymentIntentId: string;
    submissionId: string;
    resolutionId: string;
    recordedAt: string;
  },
  body: Record<string, string>,
  checkOnly: boolean,
): Promise<ReconciliationState> {
  const command =
    expected.operation === 'propose'
      ? 'resolutions'
      : `resolutions/${encodeURIComponent(expected.resolutionId)}/reject`;
  const answer = await writeThroughGateway(session, {
    path: `/v1/payment-intents/${encodeURIComponent(expected.paymentIntentId)}/reconciliation/${command}/receipt`,
    submissionId: expected.submissionId,
    body,
    schema: z.strictObject({
      operation: z.literal(expected.operation),
      submissionId: z.literal(expected.submissionId),
      paymentIntentId: z.literal(expected.paymentIntentId),
      resolutionId: z.literal(expected.resolutionId),
      recordedAt: z.literal(expected.recordedAt),
    }),
    mapping: { paths: {} },
  });
  if (answer.kind !== 'CREATED') return { kind: 'UNAVAILABLE' };
  return checkOnly
    ? { kind: 'RESOLUTION_RECORDED', recordedAt: answer.data.recordedAt }
    : { kind: 'CONFIRMED' };
}

async function sendCommand(
  session: WebSession,
  paymentIntentId: string,
  command: 'requeue' | 'resolutions' | `resolutions/${string}/reject`,
  submissionId: string,
  body: Record<string, string>,
  receipt: z.ZodTypeAny,
): Promise<ReconciliationState> {
  const answer = await writeThroughGateway(session, {
    path: `/v1/payment-intents/${encodeURIComponent(paymentIntentId)}/reconciliation/${command}`,
    submissionId,
    body,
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
