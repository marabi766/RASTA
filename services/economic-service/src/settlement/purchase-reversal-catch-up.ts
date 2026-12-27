import { ID_PREFIXES, organizationIdSchema, ULID_REGEX } from '@rasta/contracts';
import { RastaError, tryGetContext } from '@rasta/nest-common';
import { z } from 'zod';
import { ORDER_OBLIGATION_TYPE } from '../access/access';
import { SERVICE_NAME } from '../config/env';
import { Prisma } from '../generated/prisma';
import type { ExtendedPrismaClient, PrismaService } from '../prisma/prisma.service';
import type {
  PurchaseCompensationRequest,
  PurchaseCompensationResult,
  PurchaseCompensationTransactionResult,
} from '../reward/purchase-compensation';
import { ORDER_SOURCE_TYPE } from '../transaction/recorded-sources';

/** RewardService locks and re-verifies the exact case, coverage and original grants.
 * The grant offset and its audit must both use the supplied transaction. */
export interface PurchaseReversalPort {
  reconcilePurchaseReversalInTransaction(
    tx: ExtendedPrismaClient,
    request: PurchaseCompensationRequest,
  ): Promise<PurchaseCompensationTransactionResult>;
}

const MAX_CASES = 25;
const DEFAULT_CASES = 10;
const suffix = ULID_REGEX.source.slice(1);
const reversalPattern = `^SRV_${suffix}`;
const orderPattern = `^${ID_PREFIXES.order}_${suffix}`;
const reversalId = z.string().regex(new RegExp(reversalPattern));
const checkpoint = z.strictObject({ organizationId: organizationIdSchema, reversalId });
const requestSchema = z.strictObject({
  organizationId: organizationIdSchema,
  cursor: checkpoint.nullish(),
  limit: z.number().int().min(1).max(MAX_CASES).prefault(DEFAULT_CASES),
});

export type PurchaseReversalPage = {
  results: { reversalId: string; status: PurchaseCompensationResult }[];
  nextCursor: z.output<typeof checkpoint> | null;
};

class UnconfirmedReversal extends Error {}

/**
 * Q-76. No application writer exists yet. Inject PrismaService and RewardService
 * in a worker already running as economic SYSTEM for one payer. Persist nextCursor
 * per payer after each page, including pages with failures. Null ends a sweep.
 * Start the next sweep from null to revisit failures, late approvals and grants.
 * Replaying a page is safe through the port's original-grant idempotency key.
 */
export class PurchaseReversalCatchUp {
  constructor(
    private readonly prisma: Pick<PrismaService, 'client' | 'transaction'>,
    private readonly rewards: PurchaseReversalPort,
  ) {}

  async runPage(request: unknown): Promise<PurchaseReversalPage> {
    const parsed = requestSchema.safeParse(request);
    if (!parsed.success) throw RastaError.validation([]);
    const { organizationId, cursor, limit } = parsed.data;
    const actor = tryGetContext();
    if (
      actor?.authType !== 'SERVICE' ||
      actor.callerService !== SERVICE_NAME ||
      !actor.roles.includes('SYSTEM') ||
      actor.userId !== undefined ||
      !actor.correlationId ||
      actor.organizationId !== organizationId ||
      (cursor && cursor.organizationId !== organizationId)
    ) {
      throw RastaError.forbidden();
    }

    const rows = await this.candidates(parsed.data);
    const results: PurchaseReversalPage['results'] = [];
    for (const { reversalId } of rows.slice(0, limit)) {
      const status = await this.reconcile({ organizationId, reversalId });
      results.push({ reversalId, status });
    }
    const last = results.at(-1);
    return {
      results,
      nextCursor:
        rows.length > limit && last ? { organizationId, reversalId: last.reversalId } : null,
    };
  }

  // APPLIED rows and their creation keys are immutable. Descend so a stream of
  // newer arrivals cannot keep an older case off the end of the current sweep.
  private async candidates({
    organizationId,
    cursor,
    limit,
  }: z.output<typeof requestSchema>): Promise<{ reversalId: string }[]> {
    const before = cursor
      ? Prisma.sql`AND (r.created_at, r.id) < (
          SELECT c.created_at, c.id FROM settlement_reversal c
           WHERE c.organization_id = ${organizationId} AND c.status = 'APPLIED'
             AND c.id = ${cursor.reversalId}
        )`
      : Prisma.empty;
    try {
      return await this.prisma.client.$queryRaw<{ reversalId: string }[]>`
        SELECT r.id AS "reversalId"
          FROM settlement_reversal r
          JOIN settlement s ON s.id = r.settlement_id AND s.transaction_id = r.transaction_id
           AND s.organization_id = ${organizationId} AND s.payer_organization_id = ${organizationId}
          JOIN "transaction" t ON t.id = r.transaction_id AND t.organization_id = ${organizationId}
           AND t.counterparty_organization_id = s.payee_organization_id
          JOIN journal j ON j.id = r.journal_id AND j.organization_id = ${organizationId}
           AND j.transaction_id = t.id AND j.journal_type = 'SETTLEMENT_REVERSAL'
         WHERE r.organization_id = ${organizationId} AND r.status = 'APPLIED'
           AND r.id ~ ${reversalPattern} AND t.source_reference ~ ${orderPattern}
           AND t.source_type = ${ORDER_SOURCE_TYPE}
           AND t.transaction_type = ${ORDER_OBLIGATION_TYPE}::"TransactionType"
           AND t.business_line = 'PARTS' AND t.currency = 'IRR'
           AND t.status IN ('PARTIALLY_REVERSED', 'REVERSED')
           ${before}
         ORDER BY r.created_at DESC, r.id DESC
         LIMIT ${limit + 1}
      `;
    } catch {
      throw RastaError.upstreamUnavailable(SERVICE_NAME);
    }
  }

  private async reconcile(claim: PurchaseCompensationRequest): Promise<PurchaseCompensationResult> {
    try {
      return await this.prisma.transaction(async (tx) => {
        if (typeof tx.$transaction === 'function')
          throw RastaError.upstreamUnavailable(SERVICE_NAME);
        const status = await this.rewards.reconcilePurchaseReversalInTransaction(tx, claim);
        switch (status) {
          case 'COMPENSATED':
          case 'ALREADY_COMPENSATED':
          case 'PARTIALLY_APPLIED':
          case 'NO_GRANTS':
          case 'DISABLED':
            return status;
          case 'SOURCE_UNCONFIRMED':
            throw new UnconfirmedReversal();
          default:
            throw RastaError.upstreamUnavailable(SERVICE_NAME);
        }
      });
    } catch (error) {
      return error instanceof UnconfirmedReversal ? 'SOURCE_UNCONFIRMED' : 'UPSTREAM_UNAVAILABLE';
    }
  }
}
