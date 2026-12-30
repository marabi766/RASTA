import { RastaError } from '@rasta/nest-common';
import { ORDER_OBLIGATION_TYPE } from '../access/access';
import type { ProvinceProfileInput } from '../config/province-profile';
import type { Journal, Settlement } from '../generated/prisma';
import type { ExtendedPrismaClient } from '../prisma/prisma.service';
import { ORDER_SOURCE_TYPE } from '../transaction/recorded-sources';
import { assertOrderProvider, type ProviderMode } from '../transaction/order-provider';
import { reversedStatus } from '../transaction/state-machine';
import { returnReversalSchema, settlementReversalIdSchema, type ReturnReversal } from './dto';

type OriginalPosting = Pick<
  Journal,
  'id' | 'organizationId' | 'transactionId' | 'journalType' | 'reversesId' | 'postedAt' | 'postedBy'
> & { quarantined: boolean };

export type PostingReader = {
  journal: Pick<ExtendedPrismaClient['journal'], 'findFirst'>;
  walletHold: Pick<ExtendedPrismaClient['walletHold'], 'findMany'>;
  ledgerEntry: Pick<ExtendedPrismaClient['ledgerEntry'], 'findMany'>;
};
export type ReversalPosting = {
  journalId: string;
  grossMinor: bigint;
  commissionMinor: bigint;
  netMinor: bigint;
};

/**
 * Q-76 / ADR-048. Read only the payer's independently authorised case. Verify
 * the case, cumulative caps (including manual corrections), funding and
 * both postings in one snapshot so a concurrent approval cannot mix versions.
 */
export async function readReturnReversal(
  db: ExtendedPrismaClient,
  provider: ProviderMode,
  profile: ProvinceProfileInput,
  organizationId: string,
  settlementId: string,
  returnRequestId: string,
  verifyPostings: (
    tx: PostingReader,
    settlement: Settlement,
    reversal: ReversalPosting,
    invalid: () => RastaError,
  ) => Promise<void>,
): Promise<ReturnReversal> {
  assertOrderProvider(ORDER_OBLIGATION_TYPE, provider, profile);
  const invalid = (): RastaError => RastaError.notFound('Settlement', settlementId);
  return db.$transaction(
    async (tx) => {
      const settlement = await tx.settlement.findFirst({
        where: { id: settlementId, organizationId, payerOrganizationId: organizationId },
      });
      if (
        !settlement ||
        settlement.currency !== 'IRR' ||
        settlement.grossAmountMinor <= 0n ||
        settlement.commissionAmountMinor < 0n ||
        settlement.netAmountMinor < 0n ||
        settlement.grossAmountMinor !== settlement.commissionAmountMinor + settlement.netAmountMinor
      )
        throw invalid();

      const {
        transactionId,
        payeeOrganizationId,
        grossAmountMinor,
        commissionAmountMinor,
        netAmountMinor,
        currency,
      } = settlement;
      const transaction = await tx.transaction.findFirst({
        where: {
          id: transactionId,
          organizationId,
          counterpartyOrganizationId: payeeOrganizationId,
          transactionType: ORDER_OBLIGATION_TYPE,
          businessLine: 'PARTS',
          sourceType: ORDER_SOURCE_TYPE,
          sourceQuarantine: null,
          grossAmountMinor,
          commissionAmountMinor,
          netAmountMinor,
          currency,
          status: { in: ['SETTLED', 'PARTIALLY_REVERSED', 'REVERSED'] },
        },
        select: { sourceReference: true, status: true, settledAt: true },
      });
      if (!transaction?.sourceReference) throw invalid();
      const scope = { organizationId, transactionId, settlementId };
      const reversal = await tx.settlementReversal.findFirst({
        where: { ...scope, sourceType: 'RETURN_REQUEST', sourceReference: returnRequestId },
        select: {
          id: true,
          status: true,
          grossMinor: true,
          commissionMinor: true,
          netMinor: true,
          journalId: true,
        },
      });
      let outcome: ReturnReversal['outcome'];
      if (!reversal) outcome = { status: 'UNLINKED' };
      else if (reversal.status === 'REJECTED') outcome = { status: 'REJECTED' };
      else if (reversal.status === 'OPEN' || reversal.status === 'PROPOSED')
        outcome = { status: 'PENDING' };
      else if (reversal.status === 'APPLIED') {
        const { id: reversalId, grossMinor, commissionMinor, netMinor, journalId } = reversal;
        if (
          !settlementReversalIdSchema.safeParse(reversalId).success ||
          !journalId ||
          !settlement.journalId ||
          settlement.journalId === journalId ||
          !settlement.settledBy ||
          !settlement.settledAt ||
          transaction.settledAt?.getTime() !== settlement.settledAt.getTime() ||
          grossMinor === null ||
          grossMinor <= 0n ||
          commissionMinor === null ||
          commissionMinor < 0n ||
          netMinor === null ||
          netMinor < 0n ||
          grossMinor !== commissionMinor + netMinor
        )
          throw invalid();
        const { _sum: sum } = await tx.settlementReversal.aggregate({
          where: { ...scope, status: 'APPLIED' },
          _sum: { grossMinor: true, commissionMinor: true, netMinor: true },
        });
        if (
          sum.grossMinor === null ||
          sum.grossMinor < grossMinor ||
          sum.grossMinor > grossAmountMinor ||
          sum.commissionMinor === null ||
          sum.commissionMinor < commissionMinor ||
          sum.commissionMinor > commissionAmountMinor ||
          sum.netMinor === null ||
          sum.netMinor < netMinor ||
          sum.netMinor > netAmountMinor ||
          sum.grossMinor !== sum.commissionMinor + sum.netMinor ||
          transaction.status !==
            reversedStatus({
              settlementGrossMinor: grossAmountMinor,
              reversedGrossMinor: sum.grossMinor,
            })
        )
          throw invalid();
        // The frozen creation quarantine has no Prisma model. Mirror the
        // reversal guard for both settlements and commissions through the
        // payer's original journal.
        const [original] = await tx.$queryRaw<OriginalPosting[]>`
          SELECT j.id, j.organization_id AS "organizationId", j.transaction_id AS "transactionId",
                 j.journal_type AS "journalType", j.reverses_id AS "reversesId",
                 j.posted_at AS "postedAt", j.posted_by AS "postedBy",
                 EXISTS (SELECT 1 FROM settlement_creation_quarantine q
                          WHERE q.transaction_id = j.transaction_id) AS quarantined
            FROM journal j
           WHERE j.id = ${settlement.journalId} AND j.organization_id = ${organizationId}
             AND j.transaction_id = ${transactionId} AND j.journal_type = 'SETTLEMENT'
             AND NOT EXISTS (SELECT 1 FROM journal undo
                              WHERE undo.organization_id = j.organization_id AND undo.reverses_id = j.id)
        `;
        if (
          !original ||
          original.quarantined !== false ||
          original.id !== settlement.journalId ||
          original.organizationId !== organizationId ||
          original.transactionId !== transactionId ||
          original.journalType !== 'SETTLEMENT' ||
          original.reversesId !== null ||
          original.postedBy !== settlement.settledBy ||
          original.postedAt?.getTime() !== settlement.settledAt.getTime()
        )
          throw invalid();
        await verifyPostings(
          tx,
          settlement,
          { journalId, grossMinor, commissionMinor, netMinor },
          invalid,
        );
        outcome = { status: 'APPLIED', grossMinor: grossMinor.toString(), reversalId };
      } else throw invalid();

      return returnReversalSchema.parse({
        settlementId,
        transactionId,
        orderId: transaction.sourceReference,
        returnRequestId,
        payerOrganizationId: organizationId,
        payeeOrganizationId,
        grossAmountMinor: grossAmountMinor.toString(),
        currency,
        simulated: true,
        outcome,
      });
    },
    { isolationLevel: 'RepeatableRead' },
  );
}
