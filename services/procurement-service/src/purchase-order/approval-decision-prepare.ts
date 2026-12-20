import { isDeepStrictEqual } from 'node:util';
import { currentActor, getContext, RastaError, runUnscoped } from '@rasta/nest-common';
import { z } from 'zod';
import { Prisma, type Rfq } from '../generated/prisma';
import type { ExtendedPrismaClient, PrismaService } from '../prisma/prisma.service';
import type { ReviewedQuotation } from '../quotation/dto';
import {
  integrityFailure,
  lockOpeningRows,
  openingRows,
  openingSnapshot,
  verifyEnvelopes,
} from '../quotation/opening';
import { assertLocalReceipts } from '../quotation/receipt-check';
import { frozenEvaluation } from '../rfq/evaluation-record';
import { distinctFromSelector } from '../rfq/evaluator-identity';
import type { RfqKeyProvider } from '../rfq/key-provider';
import { assertFreshMemberships } from '../rfq/opening-memberships.client';
import { confirmsEvaluation, confirmsReview } from '../rfq/opening-proof';
import { CLOSED_VERSION } from '../rfq/opening-replay';
import {
  AUDIT_SERVICE,
  rfqChainSchema,
  type RfqChain,
  type RfqEvidenceSource,
} from '../rfq/rfq-evidence.client';
import type { RfqRepository } from '../rfq/rfq.repository';
import { CLOSED_RFQ_STATES } from '../rfq/rfq.state-machine';
import { inspectEvaluation } from '../rfq/scoring-record';
import {
  inviteeVerdictOf,
  standingOfOrganizationSchema,
  SUPPLIER_SERVICE,
  type StandingOfOrganization,
  type SupplierStandingSource,
} from '../rfq/supplier-standing.client';
import { applicableApprovalSteps, prepareApprovalActor } from './approval-actors';
import type { ApprovalDependencies } from './approval-command';
import { assertApprovalTermsCurrent } from './approval-terms';
import { approvalDetailSchema } from './approver-inbox';
import { selectionSchema } from './selection';

const ACCESS = 'ADR-070 §6: buyer and RFQ pinned by approval, signed authority and live step role';
const RESOURCE = 'PurchaseOrderApproval';
type Prepare = ApprovalDependencies['prepare'];
type Scope = Parameters<Prepare>[0];
type Evidence = NonNullable<
  Awaited<ReturnType<Awaited<ReturnType<Prepare>>['lockRoundAndVerify']>>
>;
type Round = Evidence['round'];
type Tx = ExtendedPrismaClient;
type Dependencies = Pick<ApprovalDependencies, 'access' | 'memberships' | 'env' | 'clock'> & {
  readonly prisma: Pick<PrismaService, 'client'>;
  readonly repository: Pick<RfqRepository, 'lockRfq'>;
  readonly keys: RfqKeyProvider;
  readonly evidence: RfqEvidenceSource;
  readonly standing: SupplierStandingSource;
};

type RequestRow = Pick<
  Round,
  'id' | 'terms' | 'policy' | 'requester' | 'status' | 'currentStepOrder'
> & {
  steps: Round['policy']['steps'];
  quotationId: string;
  receipt: string;
  contentCommitment: string;
};

// PostgreSQL resolves every joined relation before evaluating predicates. Only
// a consumed round needs the order's copy of the signed evaluation timestamp.
async function readConsumedEvaluation(
  db: Tx,
  scope: Scope,
  terms: RequestRow['terms'],
): Promise<Date> {
  const rows = await db
    .$queryRaw(
      Prisma.sql`
      SELECT po.evaluated_at AS "evaluatedAt"
      FROM purchase_order po
      WHERE po.organization_id = ${scope.organizationId} AND po.rfq_id = ${scope.rfqId}
        AND po.approval_request_id = ${scope.id} AND po.quotation_id = ${terms.quotationId}
        AND po.supplier_organization_id = ${terms.supplierOrganizationId}
        AND po.amount_minor::text = ${terms.amountMinor}`,
    )
    .catch(() => {
      throw RastaError.internal('Could not read consumed purchase order');
    });
  const result = z.tuple([z.object({ evaluatedAt: z.date() })]).safeParse(rows);
  if (!result.success) throw RastaError.notFound(RESOURCE);
  return result.data[0].evaluatedAt;
}

// A replay still needs the original ordinal after advancement. ApprovalCommand
// requires the current pending step for a new decision.
async function readRequest(
  db: Tx,
  scope: Scope,
  lock: boolean,
): Promise<RequestRow & { evaluatedAt: Date | null }> {
  const { organizationId, rfqId, id, currentStepOrder, authorityOrganizationId, roles } = scope;
  const rows = await db
    .$queryRaw<RequestRow[]>(
      Prisma.sql`
    SELECT r.id, r.status, r.current_step_order AS "currentStepOrder", r.requester,
           r.terms, r.steps, r.policy_snapshot AS policy, r.quotation_id AS "quotationId",
           q.content_commitment AS "contentCommitment", c.receipt
    FROM purchase_order_approval_request r
    JOIN rfq f ON f.organization_id = r.organization_id AND f.id = r.rfq_id
    JOIN quotation q ON q.organization_id = r.organization_id AND q.rfq_id = r.rfq_id
      AND q.id = r.quotation_id AND q.status = 'SUBMITTED' AND q.withdrawn_at IS NULL
      AND q.supplier_organization_id = r.terms->>'supplierOrganizationId'
      AND to_jsonb(q.revision) = r.terms->'revision'
    JOIN quotation_receipt c ON c.organization_id = q.organization_id AND c.rfq_id = q.rfq_id
      AND c.quotation_id = q.id AND c.revision = q.revision AND c.content_commitment = q.content_commitment
    CROSS JOIN LATERAL jsonb_array_elements(r.steps) AS s(item)
    WHERE r.organization_id = ${organizationId} AND r.rfq_id = ${rfqId} AND r.id = ${id}
      AND ((r.status <> 'CONSUMED' AND f.status = 'EVALUATED'
            AND to_jsonb(f.version) = r.terms->'rfqVersion')
        OR (r.status = 'CONSUMED' AND f.status = 'AWARDED'
            AND to_jsonb(f.version - 1) = r.terms->'rfqVersion'))
      AND s.item->'stepOrder' = to_jsonb(${currentStepOrder}::int)
      AND s.item->>'authorityOrganizationId' = ${authorityOrganizationId}
      AND s.item->>'role' = ANY(${roles}::text[])
    ${lock ? Prisma.sql`FOR UPDATE OF r` : Prisma.empty}`,
    )
    .catch(() => {
      throw RastaError.internal('Could not read purchase order approval');
    });
  const [row] = rows;
  if (
    !row ||
    rows.length !== 1 ||
    row.id !== id ||
    !approvalDetailSchema.safeParse({ approvalId: id, currentStepOrder, terms: row.terms })
      .success ||
    row.terms.organizationId !== organizationId ||
    row.terms.rfqId !== rfqId ||
    row.terms.quotationId !== row.quotationId ||
    !Array.isArray(row.policy?.steps) ||
    !isDeepStrictEqual(row.steps, applicableApprovalSteps(row)) ||
    !row.steps.some(
      (step) =>
        step.stepOrder === currentStepOrder &&
        step.authorityOrganizationId === authorityOrganizationId &&
        roles.includes(step.role),
    )
  )
    throw RastaError.notFound(RESOURCE);
  return {
    ...row,
    evaluatedAt:
      row.status === 'CONSUMED' ? await readConsumedEvaluation(db, scope, row.terms) : null,
  };
}

const identity = z.string().regex(/\S/u);
const previousApprovals = z.array(
  z.strictObject({
    stepOrder: z.number().int().positive(),
    authorityOrganizationId: z.string(),
    role: z.string(),
    actor: z.strictObject({ userId: identity, issuer: identity, subject: identity }),
    decision: z.literal('APPROVED'),
  }),
);

// Under the request lock, use the observed ordinal even after a replay has
// advanced. Amount thresholds can leave gaps in the frozen applicable steps.
async function readPrevious(
  tx: Tx,
  scope: Scope,
  steps: RequestRow['steps'],
): Promise<Round['previous']> {
  const { organizationId, rfqId, id, currentStepOrder } = scope;
  const expected = steps.filter((step) => step.stepOrder < currentStepOrder);
  if (expected.length === 0) return [];
  const rows = await tx
    .$queryRaw(
      Prisma.sql`
      SELECT step_order AS "stepOrder", authority_organization_id AS "authorityOrganizationId",
             step_role AS role, actor, decision
      FROM purchase_order_approval_decision
      WHERE organization_id = ${organizationId} AND rfq_id = ${rfqId}
        AND approval_id = ${id} AND step_order < ${currentStepOrder}
      ORDER BY step_order`,
    )
    .catch(() => {
      throw RastaError.internal('Could not read purchase order approval history');
    });
  const history = previousApprovals.safeParse(rows);
  if (
    !history.success ||
    history.data.length !== expected.length ||
    history.data.some(
      (row, index) =>
        row.stepOrder !== expected[index].stepOrder ||
        row.authorityOrganizationId !== expected[index].authorityOrganizationId ||
        row.role !== expected[index].role,
    )
  )
    throw RastaError.businessRule('Purchase order approval history verification failed', {
      reason: 'INTEGRITY',
    });
  return history.data.map(({ stepOrder, actor, decision }) => ({ stepOrder, actor, decision }));
}

async function remoteProofs(
  deps: Dependencies,
  request: RequestRow,
): Promise<{
  audit: RfqChain;
  standing: StandingOfOrganization;
}> {
  const { organizationId, rfqId, supplierOrganizationId, quotationId, revision } = request.terms;
  const audit = rfqChainSchema.safeParse(
    await deps.evidence.fetchChain(organizationId, rfqId).catch(() => {
      throw RastaError.upstreamUnavailable(AUDIT_SERVICE);
    }),
  ).data;
  if (!audit || audit.rfqId !== rfqId) throw RastaError.upstreamUnavailable(AUDIT_SERVICE);
  if (
    !audit.links.some(
      (link) =>
        link.quotationId === quotationId &&
        link.revision === revision &&
        link.receipt === request.receipt &&
        link.contentCommitment === request.contentCommitment,
    )
  )
    integrityFailure();

  const standing = standingOfOrganizationSchema.safeParse(
    await deps.standing.fetchStanding(supplierOrganizationId).catch((error: unknown) => {
      if (error instanceof RastaError && error.code === 'UPSTREAM_TIMEOUT')
        throw RastaError.upstreamTimeout(
          SUPPLIER_SERVICE,
          deps.env.PROCUREMENT_SUPPLIER_REQUEST_TIMEOUT_MS,
        );
      throw RastaError.upstreamUnavailable(SUPPLIER_SERVICE);
    }),
  ).data;
  if (!standing || standing.organizationId !== supplierOrganizationId)
    throw RastaError.upstreamUnavailable(SUPPLIER_SERVICE);
  return { audit, standing };
}

async function verifyLocked(
  tx: Tx,
  deps: Dependencies,
  scope: Scope,
  rfq: Rfq,
  request: RequestRow,
  proofs: Awaited<ReturnType<typeof remoteProofs>>,
  authorize: Awaited<ReturnType<typeof prepareApprovalActor>>,
): Promise<Evidence> {
  const { keys, env, clock } = deps;
  const { terms, policy, requester, id, status, currentStepOrder } = request;
  const { audit, standing } = proofs;
  if (!rfq.closedAt) integrityFailure();
  await lockOpeningRows(tx, rfq);
  const rows = await openingRows(tx, rfq);
  const closed = { ...rfq, status: 'CLOSED', version: CLOSED_VERSION, updatedAt: rfq.closedAt };
  await assertLocalReceipts(closed, tx.quotationReceipt, audit);
  const snapshot = await openingSnapshot(tx, closed, rows, audit, keys);
  if (!(await confirmsReview(tx, keys, rfq, snapshot))) integrityFailure();

  const frozen = await frozenEvaluation(tx, keys, rfq);
  const opening = {
    ...rfq,
    status: 'EVALUATING',
    version: rfq.version - 1,
    updatedAt: new Date(frozen.openedAt),
  };
  if (!(await confirmsEvaluation(tx, keys, opening, rows))) integrityFailure();
  const check = env.PROCUREMENT_COI_RULES.includes('SELECTOR_NOT_EVALUATOR');
  const submitted = rows.filter((bid) => bid.status === 'SUBMITTED' && bid.withdrawnAt === null);
  const verified = await inspectEvaluation(tx, keys, opening, submitted, check);
  if (
    !verified.matrix.ready ||
    verified.evidenceDigest !== frozen.evidenceDigest ||
    !isDeepStrictEqual(verified.matrix.rows, frozen.rows)
  )
    integrityFailure();

  const round: Round = {
    id,
    status,
    currentStepOrder,
    policy,
    terms,
    requester,
    previous: await readPrevious(tx, scope, request.steps),
    bidderOrganizationIds: rows.map((bid) => bid.supplierOrganizationId),
    selectorConflict:
      check && (!distinctFromSelector(keys, rfq, frozen) || verified.selectorConflict),
  };
  // No envelope may be opened for a conflicted actor, even on a receipt replay.
  const now = await clock.now(tx);
  authorize({ ...round, currentStepOrder: scope.currentStepOrder }, now);
  if (inviteeVerdictOf(standing, now, env) !== 'ELIGIBLE') {
    const message = 'Winner is not eligible';
    const code = 'WINNER_NOT_ELIGIBLE';
    throw new RastaError('BUSINESS_RULE_VIOLATION', message, {
      details: [{ path: 'purchaseOrder', code, message }],
      internalContext: { refusals: [code] },
    });
  }

  const row = submitted.find((bid) => bid.id === request.quotationId);
  const rank = frozen.rows.find((bid) => bid.quotationId === request.quotationId);
  const chosen = selectionSchema.safeParse({
    expectedVersion: rfq.version,
    quotationId: request.quotationId,
    justification: terms.justification ?? undefined,
  }).data;
  if (
    !row ||
    !rank ||
    !chosen ||
    row.revision !== terms.revision ||
    row.supplierOrganizationId !== terms.supplierOrganizationId ||
    row.contentCommitment !== request.contentCommitment ||
    rank.rank !== terms.rank ||
    rank.tied !== terms.tied ||
    frozen.matrixDigest !== terms.matrixDigest ||
    (chosen.justification !== undefined &&
      !/[^\p{White_Space}\p{Default_Ignorable_Code_Point}\p{C}\p{M}]/u.test(
        chosen.justification,
      )) ||
    ((rank.rank !== 1 || rank.tied) && !chosen.justification)
  )
    integrityFailure();

  const selection = {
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
  };
  const reviewed: ReviewedQuotation[] = [];
  verifyEnvelopes(keys, rfq, [row], audit, reviewed);
  const [bid] = reviewed;
  if (!bid || reviewed.length !== 1) integrityFailure();
  const opened = {
    ...bid,
    organizationId: row.organizationId,
    rfqId: row.rfqId,
    revision: row.revision,
    withdrawnAt: null,
  };
  assertApprovalTermsCurrent(terms, selection, opened);
  return {
    round,
    selection,
    opened,
    evaluatedAt: rfq.updatedAt,
    standingAsOf: standing.asOf,
    qualifiedIds: frozen.rows.map(({ quotationId }) => quotationId),
  };
}

/** ADR-070 §6. Internal adapter only. Requires durable scoped history before registration. */
export function createPrepareApprovalDecision(deps: Dependencies): Prepare {
  return async (input) => {
    const context = getContext();
    const actor = currentActor({ requirePlatformUserId: true });
    const { authorityOrganizationId, organizationId, rfqId, id, currentStepOrder } = input;
    if (
      context.organizationId !== authorityOrganizationId ||
      !isDeepStrictEqual(actor, input.actor)
    )
      throw RastaError.notFound(RESOURCE);
    // ApprovalCommand's own live check runs after opening. Narrow the read and
    // authorize before decryption here, without trusting the supplied roles.
    const signed = context.roles.filter((role) => input.roles.includes(role));
    let asOf = '';
    let roles: string[] = [];
    const authorize = await prepareApprovalActor(
      deps.access,
      {
        async read(userId) {
          const live = await deps.memberships.read(userId).catch(() => {
            throw RastaError.upstreamUnavailable('identity-service');
          });
          asOf = live.asOf;
          const grant = live.memberships.find((m) => m.organizationId === authorityOrganizationId);
          roles = signed.filter((role) => grant?.roles.includes(role));
          return live;
        },
      },
      deps.env,
    );
    if (!roles.length) throw RastaError.notFound(RESOURCE);
    const scope = {
      authorityOrganizationId,
      organizationId,
      rfqId,
      id,
      currentStepOrder,
      roles,
      actor,
    };
    assertFreshMemberships(asOf, await deps.clock.now(deps.prisma.client), deps.env);
    const observed = await readRequest(deps.prisma.client, scope, false);
    const proofs = await remoteProofs(deps, observed);
    let locked: { tx: Tx; rfq: Rfq } | undefined;
    return {
      async lockRfq(tx) {
        if (getContext() !== context || typeof tx.$transaction === 'function' || locked)
          return false;
        const rfq = await runUnscoped(ACCESS, () =>
          deps.repository.lockRfq(tx, organizationId, rfqId),
        );
        const awarded = rfq?.status === 'AWARDED';
        const version = observed.terms.rfqVersion;
        if (
          !rfq ||
          rfq.organizationId !== organizationId ||
          rfq.id !== rfqId ||
          (!awarded && rfq.status !== 'EVALUATED') ||
          !rfq.closedAt ||
          rfq.cancelledAt ||
          rfq.version !== version + Number(awarded) ||
          version !== CLOSED_VERSION + CLOSED_RFQ_STATES.indexOf('EVALUATED') ||
          rfq.totalQuantity !== observed.terms.quantity
        )
          return false;
        locked = { tx, rfq };
        return true;
      },
      async lockRoundAndVerify(tx) {
        if (getContext() !== context || !locked || tx !== locked.tx) return null;
        let { rfq } = locked;
        locked = undefined;
        const request = await readRequest(tx, scope, true);
        // A concurrent final grant can commit while this caller waits for the RFQ.
        // Reconstruct the signed evaluation only from that round's locked order.
        if (rfq.status === 'AWARDED') {
          if (request.status !== 'CONSUMED' || !request.evaluatedAt) return null;
          rfq = {
            ...rfq,
            status: 'EVALUATED',
            version: observed.terms.rfqVersion,
            updatedAt: request.evaluatedAt,
          };
        } else if (request.status === 'CONSUMED') return null;
        if (
          !isDeepStrictEqual(request, {
            ...observed,
            ...(observed.status === 'PENDING' && request.status === 'CONSUMED'
              ? { evaluatedAt: request.evaluatedAt }
              : {}),
            status: request.status,
            currentStepOrder: request.currentStepOrder,
          })
        )
          return null;
        return runUnscoped(ACCESS, () =>
          verifyLocked(tx, deps, scope, rfq, request, proofs, authorize),
        );
      },
    };
  };
}
