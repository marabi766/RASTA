import { HttpStatus } from '@nestjs/common';
import { ERROR_CODES, quotationSubmittedPayloadSchema } from '@rasta/contracts';
import { currentActor, RastaError } from '@rasta/nest-common';
import { z } from 'zod';
import { rfqEnabled } from '../config/env';
import type { EventPublisher } from '../events/publisher';
import type { Rfq } from '../generated/prisma';
import type { ReviewedQuotation } from '../quotation/dto';
import {
  integrityFailure,
  lockOpeningRows,
  openingRows,
  openingSnapshot,
  verifyEnvelopes,
} from '../quotation/opening';
import { recordQuotationAccess } from '../quotation/quotation-access-log';
import { assertLocalReceipts, checkReceipts } from '../quotation/receipt-check';
import { confirmsReview } from '../rfq/opening-proof';
import { CLOSED_VERSION } from '../rfq/opening-replay';
import type { RfqChain, RfqEvidenceSource } from '../rfq/rfq-evidence.client';
import { CLOSED_RFQ_STATES } from '../rfq/rfq.state-machine';
import type { ExtendedPrismaClient, PrismaService } from '../prisma/prisma.service';
import { assertFreshMemberships, type OpeningMemberships } from '../rfq/opening-memberships.client';
import { openingId } from '../rfq/opening.dto';
import { evaluateSchema, qualificationResultSchema } from '../rfq/qualification.dto';
import type { RfqRepository } from '../rfq/rfq.repository';
import {
  assertFreshStanding,
  inviteeVerdictOf,
  standingOfOrganizationSchema,
  type StandingOfOrganization,
  SUPPLIER_SERVICE,
  type SupplierStandingSource,
  withStandingAudit,
} from '../rfq/supplier-standing.client';
import { ruleRefusal } from '../shared/refusal';
import type { IdempotencyStore, IdempotentRequest } from '../shared/idempotency';
import {
  recordApprovalRequest,
  type ApprovalReceipt,
  type ApprovalRequestPreview,
  type EnqueueRequestAudit,
} from './approval-request';
import { applicableApprovalSteps } from './approval-actors';
import { prepareApprovalPolicy } from './approval-policy';
import { bindApprovalTerms, type ApprovalTerms } from './approval-terms';
import { bindLockedSelection, type SelectionBinding } from './selection';

type BuyerSelectionDependencies = Parameters<typeof bindLockedSelection>[1] & {
  readonly prisma: Pick<PrismaService, 'client' | 'transaction'>;
  readonly repository: Pick<RfqRepository, 'findRfq' | 'lockRfq'>;
  readonly memberships: Pick<OpeningMemberships, 'read'>;
  readonly standing: SupplierStandingSource;
};

// Snapshot the choice before any supplier read. The locked binder owns justification rules.
const choiceSchema = evaluateSchema.extend({
  quotationId: qualificationResultSchema.shape.quotationId,
  justification: z.string().optional(),
});
const requestChoiceSchema = choiceSchema.extend({
  expectedRevision: qualificationResultSchema.shape.revision,
});

function selectionRefusal(
  code: 'PURCHASE_ORDER_INPUT_CHANGED' | 'WINNER_NOT_ELIGIBLE',
): RastaError {
  const changed = code === 'PURCHASE_ORDER_INPUT_CHANGED';
  const message = changed ? 'Purchase order input changed' : 'Winner is not eligible';
  return new RastaError(changed ? 'CONFLICT' : 'BUSINESS_RULE_VIOLATION', message, {
    details: [{ path: 'purchaseOrder', code, message }],
    internalContext: { refusals: [code] },
  });
}

type ReceiptKey = Pick<
  SelectionBinding,
  'organizationId' | 'rfqId' | 'quotationId' | 'revision'
> & {
  readonly contentCommitment: string;
};

interface WinnerSnapshot {
  key: ReceiptKey;
  supplierId: string;
  receipt: string;
  standing: Date | RastaError;
}

async function receiptOf(db: ExtendedPrismaClient, where: ReceiptKey): Promise<string | null> {
  const row = await db.quotationReceipt.findFirst({ where, select: { receipt: true } });
  return quotationSubmittedPayloadSchema.shape.receipt.safeParse(row?.receipt).data ?? null;
}

// Defer disclosure until the locked proof, conflicts and justification have been checked.
async function checkStanding(
  { standing, clock, prisma, env }: BuyerSelectionDependencies,
  supplierId: string,
): Promise<Date | RastaError> {
  let result: StandingOfOrganization;
  try {
    result = await standing.fetchStanding(supplierId);
  } catch (error) {
    return error instanceof RastaError && error.code === 'UPSTREAM_TIMEOUT'
      ? RastaError.upstreamTimeout(SUPPLIER_SERVICE, env.PROCUREMENT_SUPPLIER_REQUEST_TIMEOUT_MS)
      : RastaError.upstreamUnavailable(SUPPLIER_SERVICE);
  }
  const view = standingOfOrganizationSchema.safeParse(result);
  if (!view.success || view.data.organizationId !== supplierId)
    return RastaError.upstreamUnavailable(SUPPLIER_SERVICE);
  const now = await clock.now(prisma.client);
  try {
    return inviteeVerdictOf(view.data, now, env) === 'ELIGIBLE'
      ? new Date(view.data.asOf)
      : selectionRefusal('WINNER_NOT_ELIGIBLE');
  } catch (error) {
    if (error instanceof RastaError) return error;
    throw error;
  }
}

async function readWinner(
  deps: BuyerSelectionDependencies,
  scope: Pick<ReceiptKey, 'organizationId' | 'rfqId' | 'quotationId'>,
): Promise<WinnerSnapshot | null> {
  const { organizationId, rfqId, quotationId } = scope;
  const db = deps.prisma.client;
  const bid = await db.quotation.findFirst({
    where: { organizationId, rfqId, id: quotationId, status: 'SUBMITTED', withdrawnAt: null },
    select: { supplierOrganizationId: true, revision: true, contentCommitment: true },
  });
  if (!bid) return null;
  const supplier = quotationSubmittedPayloadSchema.shape.supplierOrganizationId.safeParse(
    bid.supplierOrganizationId,
  );
  if (!supplier.success) return null;
  const key = { ...scope, revision: bid.revision, contentCommitment: bid.contentCommitment };
  const receipt = await receiptOf(db, key);
  if (!receipt) return null;
  const standing = await checkStanding(deps, supplier.data);
  return { key, supplierId: supplier.data, receipt, standing };
}

async function prepareSelection(
  deps: BuyerSelectionDependencies,
  rfqId: string,
  command: unknown,
  purpose: 'inspect' | 'request',
) {
  const { access, env, memberships, prisma, repository } = deps;
  if (!rfqEnabled(env.RASTA_PROVINCE_PROFILE)) throw RastaError.forbidden('RFQ is disabled');
  access.assertProcurementEnabled();
  const caller = access.assertRfqCaller();
  const { userId } = currentActor({ requirePlatformUserId: true });
  if (!openingId.safeParse(rfqId).success) throw RastaError.validation([]);

  // Snapshot input before the first wait. Report validation errors only to authorized buyers.
  const parsed = (purpose === 'request' ? requestChoiceSchema : choiceSchema).safeParse(command);

  // Preserve the buyer's 404 for foreign RFQs before checking command roles.
  const rfq = await repository.findRfq(rfqId);
  if (!rfq || rfq.id !== rfqId || rfq.organizationId !== caller.organizationId)
    throw RastaError.notFound('Rfq');
  access.assertRfqBuyerRole(caller, 'command');

  // Keep the identity call outside the lock. bindSelection checks freshness
  // against the database clock after locking and again after verifying evidence.
  const live = await memberships.read(userId).catch(() => {
    throw RastaError.upstreamUnavailable('identity-service');
  });
  const roles = live.memberships.find((m) => m.organizationId === caller.organizationId)?.roles;
  access.assertRfqBuyerRole(
    { organizationId: caller.organizationId, roles: roles ?? [] },
    'command',
  );

  if (!parsed.success) throw RastaError.validation([]);
  const choice = parsed.data;
  const { expectedVersion, quotationId, justification } = choice;
  const reviewedRevision = 'expectedRevision' in choice ? choice.expectedRevision : undefined;
  if (expectedVersion !== rfq.version) throw RastaError.optimisticLockFailed('Rfq', rfqId);
  if (rfq.status !== 'EVALUATED' || rfq.cancelledAt || !rfq.closedAt)
    throw new RastaError('CONFLICT', 'Selection requires an evaluated RFQ');
  assertFreshMemberships(live.asOf, await deps.clock.now(prisma.client), env);
  const prefetchWinner = (): Promise<WinnerSnapshot | null> =>
    readWinner(deps, {
      organizationId: caller.organizationId,
      rfqId,
      quotationId,
    });

  async function lock(tx: ExtendedPrismaClient, winner: WinnerSnapshot | null) {
    const {
      binding,
      rfq: locked,
      contentCommitment,
    } = await bindLockedSelection(
      tx,
      deps,
      rfqId,
      { live },
      { expectedVersion, quotationId, justification },
    ).catch((error: unknown) => {
      if (error instanceof RastaError && error.code === 'OPTIMISTIC_LOCK_FAILED')
        throw selectionRefusal('PURCHASE_ORDER_INPUT_CHANGED');
      throw error;
    });
    if (
      !winner ||
      binding.organizationId !== winner.key.organizationId ||
      binding.rfqId !== winner.key.rfqId ||
      binding.rfqVersion !== expectedVersion ||
      binding.quotationId !== winner.key.quotationId ||
      // The winner may already have changed before prefetch, including on replay.
      (purpose === 'request' && binding.revision !== reviewedRevision) ||
      binding.revision !== winner.key.revision ||
      contentCommitment !== winner.key.contentCommitment ||
      binding.supplierOrganizationId !== winner.supplierId ||
      (await receiptOf(tx, winner.key)) !== winner.receipt
    )
      throw selectionRefusal('PURCHASE_ORDER_INPUT_CHANGED');

    const assertFresh = async (): Promise<void> => {
      const now = await deps.clock.now(tx);
      assertFreshMemberships(live.asOf, now, env);
      await withStandingAudit('issue', rfqId, async () => {
        if (winner.standing instanceof RastaError) throw winner.standing;
        assertFreshStanding(winner.standing, now, env);
      });
    };
    await assertFresh();
    return { binding, rfq: locked, winner, assertFresh };
  }
  return { rfq, choice, tokenRoles: caller.roles, liveRoles: roles ?? [], prefetchWinner, lock };
}

/**
 * ADR-070 §6. Only the RFQ id and choice come from the buyer. Consume the binding
 * under the same RFQ lock. It is neither an approval nor a reusable credential.
 */
export async function withBuyerSelection<T>(
  deps: BuyerSelectionDependencies,
  rfqId: string,
  command: unknown,
  consume: (tx: ExtendedPrismaClient, binding: SelectionBinding) => Promise<T>,
): Promise<T> {
  const selection = await prepareSelection(deps, rfqId, command, 'inspect');
  const winner = await selection.prefetchWinner();
  return deps.prisma.transaction(async (tx) => {
    const { binding } = await selection.lock(tx, winner);
    return consume(tx, binding);
  });
}

type ApprovalDependencies = BuyerSelectionDependencies & {
  readonly evidence: RfqEvidenceSource;
  readonly publisher: EventPublisher;
};

type PreparedSelection = Awaited<ReturnType<typeof prepareSelection>>;
type LockedSelection = Awaited<ReturnType<PreparedSelection['lock']>>;

function atClose(rfq: Rfq): Rfq {
  if (
    rfq.status !== 'EVALUATED' ||
    !rfq.closedAt ||
    rfq.cancelledAt ||
    rfq.version !== CLOSED_VERSION + CLOSED_RFQ_STATES.indexOf('EVALUATED')
  )
    integrityFailure();
  return { ...rfq, status: 'CLOSED', version: CLOSED_VERSION, updatedAt: rfq.closedAt };
}

async function reviewEvidence(
  deps: ApprovalDependencies,
  { rfq, tokenRoles, liveRoles }: PreparedSelection,
): Promise<RfqChain> {
  // Buyer command authority alone never grants access to sealed prices.
  for (const roles of [tokenRoles, liveRoles]) {
    deps.access.assertRfqBuyerRole({ organizationId: rfq.organizationId, roles }, 'read');
    if (
      roles.includes('UNION_ADMIN') ||
      !deps.env.PROCUREMENT_RFQ_OPEN_ROLES.some((role) => roles.includes(role))
    )
      throw RastaError.forbidden('RFQ opening role required');
  }
  return checkReceipts(atClose(rfq), {
    access: deps.access,
    evidence: deps.evidence,
    quotationReceipt: deps.prisma.client.quotationReceipt,
  });
}

async function verifiedTerms(
  tx: ExtendedPrismaClient,
  { keys }: ApprovalDependencies,
  { binding, rfq, winner, assertFresh }: LockedSelection,
  audit: RfqChain,
): Promise<ApprovalTerms> {
  const closed = atClose(rfq);
  await lockOpeningRows(tx, rfq);
  const rows = await openingRows(tx, rfq);
  await assertLocalReceipts(closed, tx.quotationReceipt, audit);
  const snapshot = await openingSnapshot(tx, closed, rows, audit, keys);
  if (!(await confirmsReview(tx, keys, rfq, snapshot))) integrityFailure();

  // Verify the whole opening, but decrypt only the selected envelope.
  const row = rows.find((bid) => bid.id === binding.quotationId);
  if (
    !row ||
    row.status !== 'SUBMITTED' ||
    row.withdrawnAt !== null ||
    row.revision !== binding.revision ||
    row.supplierOrganizationId !== binding.supplierOrganizationId ||
    row.contentCommitment !== winner.key.contentCommitment ||
    !audit.links.some(
      (link) =>
        link.quotationId === row.id &&
        link.revision === row.revision &&
        link.receipt === winner.receipt,
    )
  )
    throw selectionRefusal('PURCHASE_ORDER_INPUT_CHANGED');
  await assertFresh();
  const items: ReviewedQuotation[] = [];
  verifyEnvelopes(keys, rfq, [row], audit, items);
  const [opened] = items;
  if (!opened || items.length !== 1) integrityFailure();
  return bindApprovalTerms(binding, {
    ...opened,
    organizationId: row.organizationId,
    rfqId: row.rfqId,
    revision: row.revision,
    withdrawnAt: row.withdrawnAt,
  });
}

/** ADR-070 §§4,6. Internal only. No price-bearing command result or reusable grant. */
export async function withBuyerApprovalTerms(
  deps: ApprovalDependencies,
  rfqId: string,
  command: unknown,
  consume: (tx: ExtendedPrismaClient, terms: ApprovalTerms) => Promise<void>,
): Promise<void> {
  const selection = await prepareSelection(deps, rfqId, command, 'inspect');
  await withPreparedApprovalTerms(deps, selection, consume);
}

async function withPreparedApprovalTerms<T>(
  deps: ApprovalDependencies,
  selection: PreparedSelection,
  consume: (
    tx: ExtendedPrismaClient,
    terms: ApprovalTerms,
    assertFresh: LockedSelection['assertFresh'],
  ) => Promise<T>,
  hold?: (tx: ExtendedPrismaClient) => Promise<void>,
): Promise<T> {
  const rfqId = selection.rfq.id;
  const { organizationId } = selection.rfq;
  const log = async (tx: ExtendedPrismaClient, error?: RastaError): Promise<void> => {
    await recordQuotationAccess(tx, deps.publisher, deps.keys, {
      action: 'READ_BUYER_QUOTATIONS',
      organizationId,
      rfqId,
      at: await deps.clock.now(tx),
      outcome: !error ? 'READ' : error.status === 422 ? 'INCONSISTENT' : 'DENIED',
      missingRole: error?.code === ERROR_CODES.INSUFFICIENT_ROLE,
    });
  };

  let disclosed = false;
  try {
    const audit = await reviewEvidence(deps, selection);
    const winner = await selection.prefetchWinner();
    return await deps.prisma.transaction(
      async (tx) => {
        await hold?.(tx);
        const locked = await selection.lock(tx, winner);
        const terms = await verifiedTerms(tx, deps, locked, audit);
        await log(tx);
        await locked.assertFresh();
        disclosed = true;
        return consume(tx, terms, locked.assertFresh);
      },
      { timeoutMs: deps.env.PROCUREMENT_RFQ_OPEN_TIMEOUT_MS },
    );
  } catch (error) {
    // Roll back consumer work first. Retain the access attempt even on rollback.
    if (disclosed) await deps.prisma.transaction((tx) => log(tx));
    else if (error instanceof RastaError) await deps.prisma.transaction((tx) => log(tx, error));
    throw error;
  }
}

type PolicyDependencies = Parameters<typeof prepareApprovalPolicy>[0];

export type { ApprovalRequestPreview } from './approval-request';

type RequestDependencies = ApprovalDependencies & {
  readonly policyRepository: PolicyDependencies['repository'];
  readonly policies: PolicyDependencies['policies'];
};

/** ADR-070 §6. Internal inspection only, with no request, decision or issuance. */
export async function withBuyerApprovalRequestPreview<T>(
  deps: RequestDependencies,
  rfqId: string,
  command: unknown,
  inspect: (preview: ApprovalRequestPreview) => Promise<T>,
): Promise<T> {
  const selection = await prepareSelection(deps, rfqId, command, 'inspect');
  return withLockedRequest(deps, selection, (_tx, preview) => inspect(preview));
}

async function withLockedRequest<T>(
  deps: RequestDependencies,
  selection: PreparedSelection,
  consume: (
    tx: ExtendedPrismaClient,
    preview: ApprovalRequestPreview,
    assertFresh: LockedSelection['assertFresh'],
  ) => Promise<T>,
  hold?: (tx: ExtendedPrismaClient) => Promise<void>,
): Promise<T> {
  const bind = await prepareApprovalPolicy({ ...deps, repository: deps.policyRepository });
  return withPreparedApprovalTerms(
    deps,
    selection,
    async (tx, terms, assertFresh) => {
      const policy = await bind(tx, terms);
      const steps = applicableApprovalSteps({ policy, terms });
      if (!steps.length)
        throw ruleRefusal('An applicable policy is required', 'purchaseOrder', [
          'APPROVAL_POLICY_REQUIRED',
        ]);
      // Waiting for a policy replacement can outlive membership or supplier evidence.
      await assertFresh();
      return consume(
        tx,
        Object.freeze({ terms, policy, steps: Object.freeze(steps) }),
        assertFresh,
      );
    },
    hold,
  );
}

const REQUEST_ENDPOINT = 'POST /v1/rfqs/{id}/purchase-order';

/** Internal opening command only. Never approve, consume a round or issue a PO. */
export async function requestBuyerApproval(
  deps: RequestDependencies & {
    readonly store: Pick<IdempotencyStore, 'execute'>;
    readonly enqueueAudit: EnqueueRequestAudit;
  },
  rfqId: string,
  command: unknown,
  request: IdempotentRequest,
): Promise<ApprovalReceipt> {
  const selection = await prepareSelection(deps, rfqId, command, 'request');
  const actor = currentActor({ requirePlatformUserId: true });
  const { result } = await deps.store.execute<ApprovalReceipt>(
    REQUEST_ENDPOINT,
    request,
    { rfqId, actor, command: selection.choice },
    HttpStatus.ACCEPTED,
    (fence) =>
      withLockedRequest(
        deps,
        selection,
        async (tx, preview, assertFresh) => {
          const receipt = await recordApprovalRequest(tx, preview, deps);
          // The round lock and audit outbox can both wait.
          await assertFresh();
          return fence.complete(tx, receipt, receipt.approvalId);
        },
        fence.hold,
      ),
    {
      project: (stored, targetId) =>
        withLockedRequest(deps, selection, async (tx, preview, assertFresh) => {
          const receipt = await recordApprovalRequest(tx, preview, deps, { stored, targetId });
          await assertFresh();
          return receipt;
        }),
    },
  );
  return result;
}
