import { RastaError } from '@rasta/nest-common';
import { ORDER_OBLIGATION_TYPE } from '../access/access';
import type { ProvinceProfileInput } from '../config/province-profile';
import type { ExtendedPrismaClient } from '../prisma/prisma.service';
import { ORDER_SOURCE_TYPE } from '../transaction/recorded-sources';
import { assertOrderProvider, type ProviderMode } from '../transaction/order-provider';
import { reversedStatus } from '../transaction/state-machine';
import { returnReversalSchema, settlementReversalIdSchema, type ReturnReversal } from './dto';

/**
 * Q-76 / ADR-048. Read only the payer's independently authorised case. The
 * database proves four eyes and the immutable journal legs at commit. Read
 * the case, its cumulative caps (including manual corrections) and the
 * transaction in one snapshot so a concurrent approval cannot mix versions.
 */
export async function readReturnReversal(
  db: ExtendedPrismaClient,
  provider: ProviderMode,
  profile: ProvinceProfileInput,
  organizationId: string,
  settlementId: string,
  returnRequestId: string,
): Promise<ReturnReversal> {
  assertOrderProvider(ORDER_OBLIGATION_TYPE, provider, profile);
  const absent = (): never => {
    throw RastaError.notFound('Settlement', settlementId);
  };
  return db.$transaction(
    async (tx) => {
      const settlement = await tx.settlement.findFirst({
        where: { id: settlementId, organizationId, payerOrganizationId: organizationId },
      });
      if (
        !settlement ||
        settlement.currency !== 'IRR' ||
        settlement.grossAmountMinor <= 0n ||
        settlement.grossAmountMinor !== settlement.commissionAmountMinor + settlement.netAmountMinor
      )
        return absent();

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
          sourceType: ORDER_SOURCE_TYPE,
          grossAmountMinor,
          commissionAmountMinor,
          netAmountMinor,
          currency,
          status: { in: ['SETTLED', 'PARTIALLY_REVERSED', 'REVERSED'] },
        },
        select: { sourceReference: true, status: true },
      });
      if (!transaction?.sourceReference) return absent();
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
          grossMinor === null ||
          grossMinor <= 0n ||
          commissionMinor === null ||
          commissionMinor < 0n ||
          netMinor === null ||
          netMinor < 0n ||
          grossMinor !== commissionMinor + netMinor
        )
          return absent();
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
          return absent();
        const journal = await tx.journal.findFirst({
          where: {
            id: journalId,
            organizationId,
            transactionId,
            journalType: 'SETTLEMENT_REVERSAL',
          },
          select: { id: true },
        });
        if (!journal) return absent();
        outcome = { status: 'APPLIED', grossMinor: grossMinor.toString(), reversalId };
      } else return absent();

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
