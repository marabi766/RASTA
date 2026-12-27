import { isDeepStrictEqual } from 'node:util';
import { organizationIdSchema } from '@rasta/contracts';
import { getContext, RastaError, runUnscoped, type ActorIdentity } from '@rasta/nest-common';
import { z } from 'zod';
import { QUOTATION_RECEIPT_CHAIN_LIMIT } from '../config/env';
import { Prisma, type Rfq } from '../generated/prisma';
import type { PolicySnapshot } from '../policy/policy.state-machine';
import type { ExtendedPrismaClient } from '../prisma/prisma.service';
import { MAX_AMOUNT_MINOR, type ReviewedQuotation } from '../quotation/dto';
import { openingRows, openingSnapshot, verifyEnvelopes } from '../quotation/opening';
import { QUOTATION_SEALING, SHA256_HEX } from '../quotation/sealing';
import { verifyReceipts } from '../quotation/verify-receipts';
import { frozenEvaluation } from '../rfq/evaluation-record';
import { distinctFromSelector } from '../rfq/evaluator-identity';
import type { RfqKeyProvider } from '../rfq/key-provider';
import { assertFreshMemberships } from '../rfq/opening-memberships.client';
import { confirmsEvaluation, confirmsReview } from '../rfq/opening-proof';
import { CLOSED_VERSION } from '../rfq/opening-replay';
import type { RfqChain } from '../rfq/rfq-evidence.client';
import { CLOSED_RFQ_STATES } from '../rfq/rfq.state-machine';
import { inspectEvaluation } from '../rfq/scoring-record';
import {
  applicableApprovalSteps,
  ApprovalActorConflict,
  prepareApprovalActor,
} from './approval-actors';
import type { ApprovalDependencies } from './approval-command';
import { approvalPreviewSchema } from './approval-preview';
import { bindApprovalTerms } from './approval-terms';
import { selectionSchema } from './selection';

const RESOURCE = 'PurchaseOrderApproval';
const PAGE_SIZE = 20;
// Bound evidence reads within one membership snapshot and repeatable-read transaction.
const MAX_SCAN_PAGES = 3;
const AMBIGUOUS_MATCH_COUNT = 2;
const approvalId = z.string().regex(/^POA_[0-7][0-9A-HJKMNP-TV-Z]{25}$/);
const detailRequest = z.strictObject({ id: approvalId, query: z.strictObject({}) });
const cursorSchema = z.strictObject({ approvalId, organizationId: organizationIdSchema });
const termsSchema = approvalPreviewSchema.omit({ steps: true }).extend({
  organizationId: organizationIdSchema,
  matrixDigest: z.string().regex(SHA256_HEX),
  rank: z.int().positive(),
  tied: z.boolean(),
  justification: z.string().min(1).nullable(),
});
export const approvalDetailSchema = z.strictObject({
  approvalId,
  currentStepOrder: z.int().positive(),
  terms: termsSchema,
});
export type ApprovalDetail = z.infer<typeof approvalDetailSchema>;
type Cursor = z.infer<typeof cursorSchema>;
export const approverInboxSchema = z.strictObject({
  items: z.array(approvalDetailSchema).max(PAGE_SIZE),
  nextCursor: cursorSchema.nullable(),
});
export type ApproverInbox = z.infer<typeof approverInboxSchema>;
type StoredRound = ApprovalDetail & {
  policy: PolicySnapshot;
  requester: ActorIdentity;
  steps: PolicySnapshot['steps'];
  organizationId: string;
  rfqId: string;
  quotationId: string;
};

const identity = z.string().regex(/\S/u);
const priorApproval = z.strictObject({
  stepOrder: z.int().positive(),
  authorityOrganizationId: organizationIdSchema,
  role: z.string(),
  actor: z.strictObject({ userId: identity, issuer: identity, subject: identity }),
  decision: z.literal('APPROVED'),
});

// For advanced rounds, require exactly one approval per earlier applicable step.
// One extra row exposes duplicate evidence or a decision beyond the pending cursor.
async function previousApprovals(
  tx: ExtendedPrismaClient,
  { organizationId, rfqId, approvalId, currentStepOrder, steps }: StoredRound,
): Promise<z.infer<typeof priorApproval>[]> {
  const expected = steps.filter((step) => step.stepOrder < currentStepOrder);
  if (!expected.length) return [];
  const rows = await tx.$queryRaw<unknown[]>`
    SELECT step_order AS "stepOrder", authority_organization_id AS "authorityOrganizationId",
           step_role AS role, actor, decision
    FROM purchase_order_approval_decision
    WHERE organization_id = ${organizationId} AND rfq_id = ${rfqId} AND approval_id = ${approvalId}
    ORDER BY step_order LIMIT ${expected.length + 1}`;
  const history = z.array(priorApproval).safeParse(rows);
  if (
    !history.success ||
    history.data.length !== expected.length ||
    history.data.some(
      (entry, i) =>
        entry.stepOrder !== expected[i].stepOrder ||
        entry.authorityOrganizationId !== expected[i].authorityOrganizationId ||
        entry.role !== expected[i].role,
    )
  )
    throw RastaError.notFound(RESOURCE);
  return history.data;
}

export type ApproverInboxDependencies = Pick<
  ApprovalDependencies,
  'access' | 'memberships' | 'env' | 'prisma' | 'clock'
> & {
  readonly keys: RfqKeyProvider;
  /** Persist independently under the signed authority, without buyer or bid data. */
  auditInboxRefusal(event: {
    organizationId?: string;
    userId?: string;
    requestId: string;
    correlationId: string;
    code: RastaError['code'];
  }): Promise<void>;
};

// Read the local links in this same snapshot. Their head is trusted only after
// matching the signed review of the original, audit-verified opening below.
async function receiptChain(tx: ExtendedPrismaClient, rfq: Rfq): Promise<RfqChain> {
  const receipts = await tx.quotationReceipt.findMany({
    where: { organizationId: rfq.organizationId, rfqId: rfq.id },
    orderBy: { seq: 'asc' },
    take: QUOTATION_RECEIPT_CHAIN_LIMIT + 1,
  });
  const last = receipts.at(-1);
  if (!last || receipts.length > QUOTATION_RECEIPT_CHAIN_LIMIT) throw RastaError.notFound(RESOURCE);
  const chain = {
    rfqId: rfq.id,
    genesis: QUOTATION_SEALING.genesisReceipt(rfq.id),
    head: last.receipt,
    links: receipts.map(
      ({
        seq,
        quotationId,
        revision,
        receivedAt,
        ciphertextSha256,
        contentCommitment,
        previousReceipt,
        receipt,
      }) => ({
        seq,
        quotationId,
        revision,
        receivedAt: receivedAt.toISOString(),
        ciphertextSha256,
        contentCommitment,
        previousReceipt,
        receipt,
      }),
    ),
  };
  if (!verifyReceipts(rfq, receipts, chain)) throw RastaError.notFound(RESOURCE);
  return chain;
}

async function verifyRound(
  tx: ExtendedPrismaClient,
  keys: RfqKeyProvider,
  round: StoredRound,
  checkEvaluator: boolean,
  authorize: Awaited<ReturnType<typeof prepareApprovalActor>>,
  now: Date,
): Promise<ApprovalActorConflict | undefined> {
  const { organizationId, rfqId, quotationId, terms } = round;
  if (
    terms.organizationId !== organizationId ||
    terms.rfqId !== rfqId ||
    terms.quotationId !== quotationId
  )
    throw RastaError.notFound(RESOURCE);
  const rfq = await tx.rfq.findFirst({
    where: { organizationId, id: rfqId, version: terms.rfqVersion, status: 'EVALUATED' },
  });
  if (
    !rfq ||
    rfq.cancelledAt ||
    !rfq.closedAt ||
    rfq.status !== 'EVALUATED' ||
    rfq.organizationId !== organizationId ||
    rfq.id !== rfqId ||
    rfq.version !== terms.rfqVersion ||
    rfq.version !== CLOSED_VERSION + CLOSED_RFQ_STATES.indexOf('EVALUATED') ||
    rfq.totalQuantity !== terms.quantity
  )
    throw RastaError.notFound(RESOURCE);
  const bids = await openingRows(tx, rfq);
  const submitted = bids.filter((bid) => bid.status === 'SUBMITTED' && bid.withdrawnAt === null);
  const row = submitted.find((bid) => bid.id === quotationId);
  if (
    !row ||
    row.revision !== terms.revision ||
    row.supplierOrganizationId !== terms.supplierOrganizationId
  )
    throw RastaError.notFound(RESOURCE);
  const frozen = await frozenEvaluation(tx, keys, rfq);
  const rank = frozen.rows.find((bid) => bid.quotationId === quotationId);
  const chosen = selectionSchema.safeParse({
    expectedVersion: rfq.version,
    quotationId,
    justification: terms.justification ?? undefined,
  }).data;
  if (
    !rank ||
    rank.rank !== terms.rank ||
    rank.tied !== terms.tied ||
    frozen.matrixDigest !== terms.matrixDigest ||
    !chosen ||
    (chosen.justification !== undefined &&
      !/[^\p{White_Space}\p{Default_Ignorable_Code_Point}\p{C}\p{M}]/u.test(
        chosen.justification,
      )) ||
    ((rank.rank !== 1 || rank.tied) && !chosen.justification)
  )
    throw RastaError.notFound(RESOURCE);
  const opening = {
    ...rfq,
    status: 'EVALUATING',
    version: rfq.version - 1,
    updatedAt: new Date(frozen.openedAt),
  };
  if (!(await confirmsEvaluation(tx, keys, opening, bids))) throw RastaError.notFound(RESOURCE);
  const verified = await inspectEvaluation(tx, keys, opening, submitted, checkEvaluator);
  if (
    !verified.matrix.ready ||
    verified.evidenceDigest !== frozen.evidenceDigest ||
    !isDeepStrictEqual(verified.matrix.rows, frozen.rows)
  )
    throw RastaError.notFound(RESOURCE);

  // Only actor exclusion is configurable. Never open a price for a conflicted actor.
  try {
    authorize(
      {
        ...round,
        previous: await previousApprovals(tx, round),
        bidderOrganizationIds: bids.map((bid) => bid.supplierOrganizationId),
        selectorConflict:
          checkEvaluator && (!distinctFromSelector(keys, rfq, frozen) || verified.selectorConflict),
      },
      now,
    );
  } catch (error) {
    if (error instanceof ApprovalActorConflict) return error;
    throw error;
  }
  const chain = await receiptChain(tx, rfq);
  const closed = { ...rfq, status: 'CLOSED', version: CLOSED_VERSION, updatedAt: rfq.closedAt };
  const snapshot = await openingSnapshot(tx, closed, bids, chain, keys);
  if (!(await confirmsReview(tx, keys, rfq, snapshot))) throw RastaError.notFound(RESOURCE);
  const reviewed: ReviewedQuotation[] = [];
  verifyEnvelopes(keys, rfq, [row], chain, reviewed);
  const [bid] = reviewed;
  if (!bid || reviewed.length !== 1) throw RastaError.notFound(RESOURCE);
  const expected = bindApprovalTerms(
    {
      organizationId: rfq.organizationId,
      rfqId: rfq.id,
      rfqVersion: rfq.version,
      quantity: rfq.totalQuantity,
      matrixDigest: frozen.matrixDigest,
      quotationId: row.id,
      revision: row.revision,
      supplierOrganizationId: row.supplierOrganizationId,
      rank: rank.rank,
      tied: rank.tied,
      justification: chosen.justification ?? null,
    },
    {
      ...bid,
      organizationId: row.organizationId,
      rfqId: row.rfqId,
      revision: row.revision,
      withdrawnAt: null,
    },
  );
  if (!isDeepStrictEqual(terms, expected)) throw RastaError.notFound(RESOURCE);
  return undefined;
}

async function readInbox(
  { access, memberships, env, prisma, clock, keys }: ApproverInboxDependencies,
  target: { cursor: Cursor | undefined } | { id: string },
): Promise<ApproverInbox & { refused: boolean }> {
  const { organizationId, roles } = getContext();
  if (!organizationId) throw RastaError.notFound(RESOURCE);
  // One identity read before the transaction for both SQL narrowing and object checks.
  let asOf = '';
  let eligibleRoles: string[] = [];
  const check = await prepareApprovalActor(
    access,
    {
      async read(userId) {
        const live = await memberships.read(userId).catch(() => {
          throw RastaError.upstreamUnavailable('identity-service');
        });
        asOf = live.asOf;
        const grant = live.memberships.find((m) => m.organizationId === organizationId);
        eligibleRoles = roles.filter((role) => grant?.roles.includes(role));
        return live;
      },
    },
    env,
  );
  if (!eligibleRoles.length) throw RastaError.notFound(RESOURCE);

  // IDs are buyer-scoped. Never pick an arbitrary buyer for an ambiguous detail URL.
  const position = (cursor: Cursor | undefined): Prisma.Sql =>
    'id' in target
      ? Prisma.sql`AND a.id = ${target.id} LIMIT ${AMBIGUOUS_MATCH_COUNT}`
      : Prisma.sql`AND (a.id, a.organization_id) > (${cursor?.approvalId ?? ''}, ${cursor?.organizationId ?? ''})
                   ORDER BY a.id, a.organization_id LIMIT ${PAGE_SIZE}`;
  return runUnscoped(
    'ADR-070 §6: signed authority and live current-step role scope cross-buyer pending requests',
    () =>
      prisma.transaction(
        async (tx) => {
          const now = await clock.now(tx);
          assertFreshMemberships(asOf, now, env);
          let cursor = 'cursor' in target ? target.cursor : undefined;
          let refusal: ApprovalActorConflict | undefined;
          for (let page = 1; ; page++) {
            // Count the ordinal before testing authority and role. A second match
            // owned by a different authority must also disqualify the request.
            const rows: StoredRound[] = await tx.$queryRaw`
        SELECT a.id AS "approvalId", a.current_step_order AS "currentStepOrder",
               a.organization_id AS "organizationId", a.rfq_id AS "rfqId",
               a.quotation_id AS "quotationId", a.terms, a.policy_snapshot AS policy, a.steps, a.requester
        FROM purchase_order_approval_request a
        JOIN quotation chosen ON chosen.organization_id = a.organization_id
          AND chosen.rfq_id = a.rfq_id AND chosen.id = a.quotation_id
          AND chosen.supplier_organization_id = a.terms->>'supplierOrganizationId'
          AND to_jsonb(chosen.revision) = a.terms->'revision'
          AND chosen.status = 'SUBMITTED' AND chosen.withdrawn_at IS NULL
        WHERE a.status = 'PENDING'
          AND (
            SELECT count(*) = 1 AND bool_and(
              s.item->>'authorityOrganizationId' = ${organizationId}
              AND s.item->>'role' = ANY(${eligibleRoles}::text[])
            )
            FROM jsonb_array_elements(a.steps) AS s(item)
            WHERE s.item->'stepOrder' = to_jsonb(a.current_step_order)
          )
          ${position(cursor)}`;
            if ('id' in target && (rows.length !== 1 || rows[0]?.approvalId !== target.id))
              throw RastaError.notFound(RESOURCE);
            const items: ApprovalDetail[] = [];
            for (const row of rows) {
              const { approvalId, currentStepOrder, terms } = row;
              const item = approvalDetailSchema.safeParse({ approvalId, currentStepOrder, terms });
              if (!item.success) {
                if ('id' in target) throw RastaError.notFound(RESOURCE);
                throw RastaError.internal('Invalid approval inbox item');
              }
              const amount = BigInt(terms.unitPriceMinor) * BigInt(terms.quantity);
              if (
                amount > MAX_AMOUNT_MINOR ||
                amount.toString() !== terms.amountMinor ||
                !isDeepStrictEqual(row.steps, applicableApprovalSteps(row))
              )
                throw RastaError.notFound(RESOURCE);
              const matches = row.steps.filter((step) => step.stepOrder === currentStepOrder);
              if (
                matches.length !== 1 ||
                matches[0].authorityOrganizationId !== organizationId ||
                !eligibleRoles.includes(matches[0].role)
              )
                throw RastaError.notFound(RESOURCE);
              const conflict = await verifyRound(
                tx,
                keys,
                row,
                env.PROCUREMENT_COI_RULES.includes('SELECTOR_NOT_EVALUATOR'),
                check,
                now,
              );
              if (conflict) {
                if ('id' in target) throw conflict;
                refusal ??= conflict;
                continue;
              }
              items.push(item.data);
            }
            assertFreshMemberships(asOf, await clock.now(tx), env);
            const last = items.at(-1);
            const full = rows.length === PAGE_SIZE;
            if (last || !full || page >= MAX_SCAN_PAGES) {
              if (!last && refusal) throw refusal;
              // Public continuation must always identify a returned, authorized pair.
              return {
                items,
                nextCursor:
                  last && full
                    ? { approvalId: last.approvalId, organizationId: last.terms.organizationId }
                    : null,
                refused: !!refusal,
              };
            }
            // A full page of conflicts can only advance privately, including buyer ties.
            const tail = rows[rows.length - 1];
            if (
              !tail ||
              (cursor &&
                (tail.approvalId < cursor.approvalId ||
                  (tail.approvalId === cursor.approvalId &&
                    tail.organizationId <= cursor.organizationId)))
            )
              throw RastaError.internal('Invalid approval inbox continuation');
            cursor = { approvalId: tail.approvalId, organizationId: tail.organizationId };
          }
        },
        { isolationLevel: 'RepeatableRead' },
      ),
  );
}

export async function listApproverInbox(
  deps: ApproverInboxDependencies,
  after?: unknown,
): Promise<ApproverInbox> {
  const { items, nextCursor, refused } = await withRefusalAudit(deps, 'list', async () => {
    const cursor = cursorSchema.optional().safeParse(after);
    if (!cursor.success) throw RastaError.validation([]);
    return readInbox(deps, { cursor: cursor.data });
  });
  // As for a denied read, persist one sanitized refusal outside the read transaction.
  if (refused) await auditRefusal(deps, 'FORBIDDEN');
  return { items, nextCursor };
}

export async function getApproverInboxDetail(
  deps: ApproverInboxDependencies,
  id: unknown,
  query: unknown = {},
): Promise<ApprovalDetail> {
  return withRefusalAudit(deps, 'detail', async () => {
    const input = detailRequest.safeParse({ id, query });
    if (!input.success) throw RastaError.validation([]);
    const {
      items: [item],
    } = await readInbox(deps, { id: input.data.id });
    if (!item) throw RastaError.notFound(RESOURCE);
    return item;
  });
}

async function auditRefusal(
  deps: ApproverInboxDependencies,
  code: RastaError['code'],
): Promise<void> {
  const { organizationId, userId, requestId, correlationId } = getContext();
  try {
    await deps.auditInboxRefusal({
      organizationId,
      userId,
      requestId,
      correlationId,
      code,
    });
  } catch {
    throw RastaError.internal('Could not audit approval inbox read');
  }
}

async function withRefusalAudit<T>(
  deps: ApproverInboxDependencies,
  operation: 'list' | 'detail',
  read: () => Promise<T>,
): Promise<T> {
  try {
    return await read();
  } catch (error) {
    const failure =
      error instanceof RastaError ? error : RastaError.internal('Could not read approval inbox');
    await auditRefusal(deps, failure.code);
    // Keep the reason in the audit without confirming a guessed ID to the caller.
    if (
      operation === 'detail' &&
      [
        'NOT_FOUND',
        'FORBIDDEN',
        'CONFLICT',
        'ACTOR_IDENTITY_UNKNOWN',
        'BUSINESS_RULE_VIOLATION',
      ].includes(failure.code)
    )
      throw RastaError.notFound(RESOURCE);
    throw failure;
  }
}
