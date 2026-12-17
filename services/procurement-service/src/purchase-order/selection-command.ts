import { quotationSubmittedPayloadSchema } from '@rasta/contracts';
import { currentActor, RastaError } from '@rasta/nest-common';
import { z } from 'zod';
import { rfqEnabled } from '../config/env';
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
import { bindSelection, type SelectionBinding } from './selection';

type BuyerSelectionDependencies = Parameters<typeof bindSelection>[1] & {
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
  const { access, env, memberships, prisma, repository } = deps;
  if (!rfqEnabled(env.RASTA_PROVINCE_PROFILE)) throw RastaError.forbidden('RFQ is disabled');
  access.assertProcurementEnabled();
  const caller = access.assertRfqCaller();
  const { userId } = currentActor({ requirePlatformUserId: true });
  if (!openingId.safeParse(rfqId).success) throw RastaError.validation([]);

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

  const parsed = choiceSchema.safeParse(command);
  if (!parsed.success) throw RastaError.validation([]);
  const { expectedVersion, quotationId } = parsed.data;
  if (expectedVersion !== rfq.version) throw RastaError.optimisticLockFailed('Rfq', rfqId);
  if (rfq.status !== 'EVALUATED' || rfq.cancelledAt || !rfq.closedAt)
    throw new RastaError('CONFLICT', 'Selection requires an evaluated RFQ');
  assertFreshMemberships(live.asOf, await deps.clock.now(prisma.client), env);
  const winner = await readWinner(deps, {
    organizationId: caller.organizationId,
    rfqId,
    quotationId,
  });

  return prisma.transaction(async (tx) => {
    const binding = await bindSelection(tx, deps, rfqId, { live }, parsed.data).catch(
      (error: unknown) => {
        if (error instanceof RastaError && error.code === 'OPTIMISTIC_LOCK_FAILED')
          throw selectionRefusal('PURCHASE_ORDER_INPUT_CHANGED');
        throw error;
      },
    );
    if (
      !winner ||
      binding.organizationId !== winner.key.organizationId ||
      binding.rfqId !== winner.key.rfqId ||
      binding.rfqVersion !== expectedVersion ||
      binding.quotationId !== winner.key.quotationId ||
      binding.revision !== winner.key.revision ||
      binding.supplierOrganizationId !== winner.supplierId ||
      (await receiptOf(tx, winner.key)) !== winner.receipt
    )
      throw selectionRefusal('PURCHASE_ORDER_INPUT_CHANGED');

    const now = await deps.clock.now(tx);
    assertFreshMemberships(live.asOf, now, env);
    await withStandingAudit('issue', rfqId, async () => {
      if (winner.standing instanceof RastaError) throw winner.standing;
      assertFreshStanding(winner.standing, now, env);
    });
    return consume(tx, binding);
  });
}
