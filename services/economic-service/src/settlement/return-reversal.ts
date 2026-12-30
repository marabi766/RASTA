import { RastaError } from '@rasta/nest-common';
import { ORDER_OBLIGATION_TYPE } from '../access/access';
import type { ProvinceProfileInput } from '../config/province-profile';
import type { Journal, Settlement, SettlementReversal } from '../generated/prisma';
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
  journal: Pick<ExtendedPrismaClient['journal'], 'findFirst' | 'findMany'>;
  walletHold: Pick<ExtendedPrismaClient['walletHold'], 'findMany'>;
  ledgerEntry: Pick<ExtendedPrismaClient['ledgerEntry'], 'findMany'>;
};
export type ReversalPosting = {
  journalId: string;
  grossMinor: bigint;
  commissionMinor: bigint;
  netMinor: bigint;
};
export type ReversalPostings = readonly [ReversalPosting, ...ReversalPosting[]];

const reversalPostingSelect = {
  id: true,
  journalId: true,
  grossMinor: true,
  commissionMinor: true,
  netMinor: true,
} as const;

function appliedPosting(
  row: Pick<SettlementReversal, keyof typeof reversalPostingSelect>,
  originalJournalId: string,
  invalid: () => RastaError,
): ReversalPosting {
  const { id, journalId, grossMinor, commissionMinor, netMinor } = row;
  if (
    !settlementReversalIdSchema.safeParse(id).success ||
    !journalId ||
    journalId === originalJournalId ||
    typeof grossMinor !== 'bigint' ||
    grossMinor <= 0n ||
    typeof commissionMinor !== 'bigint' ||
    commissionMinor < 0n ||
    typeof netMinor !== 'bigint' ||
    netMinor < 0n ||
    grossMinor !== commissionMinor + netMinor
  )
    throw invalid();
  return { journalId, grossMinor, commissionMinor, netMinor };
}

/**
 * Q-76 / ADR-048. Read only the payer's independently authorised case. Verify
 * the case, cumulative caps (including manual corrections), funding and
 * every posting in one snapshot so a concurrent approval cannot mix versions.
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
    postings: ReversalPostings,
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
        select: { ...reversalPostingSelect, status: true },
      });
      let outcome: ReturnReversal['outcome'];
      if (!reversal) outcome = { status: 'UNLINKED' };
      else if (reversal.status === 'REJECTED') outcome = { status: 'REJECTED' };
      else if (reversal.status === 'OPEN' || reversal.status === 'PROPOSED')
        outcome = { status: 'PENDING' };
      else if (reversal.status === 'APPLIED') {
        if (
          !settlement.journalId ||
          !settlement.settledBy ||
          !settlement.settledAt ||
          transaction.settledAt?.getTime() !== settlement.settledAt.getTime()
        )
          throw invalid();
        const reversalId = reversal.id;
        const requested = appliedPosting(reversal, settlement.journalId, invalid);
        const appliedScope = { ...scope, status: 'APPLIED' } as const;
        const { _count: count, _sum: sum } = await tx.settlementReversal.aggregate({
          where: appliedScope,
          _count: true,
          _sum: { grossMinor: true, commissionMinor: true, netMinor: true },
        });
        // Include manual corrections. A plausible aggregate alone cannot prove
        // that every case has its own matching credit.
        const siblings =
          count === 1
            ? []
            : await tx.settlementReversal.findMany({
                where: { ...appliedScope, id: { not: reversalId } },
                select: reversalPostingSelect,
              });
        const postings: [ReversalPosting, ...ReversalPosting[]] = [requested];
        const caseIds = new Set([reversalId]);
        let { grossMinor, commissionMinor, netMinor } = requested;
        for (const sibling of siblings) {
          if (caseIds.has(sibling.id)) throw invalid();
          caseIds.add(sibling.id);
          const posting = appliedPosting(sibling, settlement.journalId, invalid);
          postings.push(posting);
          grossMinor += posting.grossMinor;
          commissionMinor += posting.commissionMinor;
          netMinor += posting.netMinor;
        }
        if (
          postings.length !== count ||
          sum.grossMinor !== grossMinor ||
          sum.grossMinor > grossAmountMinor ||
          sum.commissionMinor !== commissionMinor ||
          sum.commissionMinor > commissionAmountMinor ||
          sum.netMinor !== netMinor ||
          sum.netMinor > netAmountMinor ||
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
        await verifyPostings(tx, settlement, postings, invalid);
        outcome = { status: 'APPLIED', grossMinor: requested.grossMinor.toString(), reversalId };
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
