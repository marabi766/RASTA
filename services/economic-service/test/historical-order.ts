import type { BusinessLine } from '@rasta/contracts';
import { getContext } from '@rasta/nest-common';
import { SERVICE_NAME } from '../src/config/env';
import type { PrismaService } from '../src/prisma/prisma.service';
import { asActor, id, ITEST_ACTOR, testEnv, wire } from './helpers';

const modules = ['parts', 'procurement', 'rfq', 'insurance', 'rewards'];
export const orderEnvironment = {
  RASTA_PROVINCE_PROFILE: JSON.stringify({ provinceId: 'sample', modules }),
};

interface HistoricalOrder {
  organizationId: string;
  counterpartyOrganizationId: string;
  transactionType: 'MARKETPLACE_ORDER' | 'PROCUREMENT_ORDER';
  businessLine?: BusinessLine;
  grossAmountMinor: bigint;
  occurredAt?: Date;
  sourceType?: string;
  sourceReference?: string;
  idempotencyKey?: string;
}

/**
 * Reconstruct an existing obligation below the origination boundary (ADR-061).
 * Price it at the event time and post a real hold so the database must prove
 * the escrow before the normal visibility and settlement paths can use it.
 */
export async function seedHeldOrder(
  prisma: PrismaService,
  order: HistoricalOrder,
): Promise<{ id: string }> {
  const { organizationId, counterpartyOrganizationId, transactionType, grossAmountMinor } = order;
  const { wallets, walletRepository, commissions, transactionRepository } = wire(
    prisma,
    testEnv(modules),
  );
  const currency = 'IRR';
  const businessLine = order.businessLine ?? null;
  const transactionId = id('TXN');
  return asActor({ organizationId, userId: ITEST_ACTOR }, async () => {
    const wallet = await wallets.getOrOpen(currency);
    return prisma.transaction(async (tx) => {
      const occurredAt = order.occurredAt ?? new Date();
      const pricing = await commissions.pricingOf(tx, {
        organizationId: counterpartyOrganizationId,
        transactionType,
        businessLine,
        occurredAt,
        grossAmountMinor,
        currency,
      });
      const sourceType =
        order.sourceType ?? (transactionType === 'PROCUREMENT_ORDER' ? 'PURCHASE_ORDER' : 'ORDER');
      // ck_transaction_order_source requires the same author and retained key that
      // the economic service records for a marketplace-originated obligation.
      const orderSource = sourceType === 'ORDER';
      const sourceReference = order.sourceReference ?? id(orderSource ? 'ORD' : 'REF');
      const author = orderSource ? SERVICE_NAME : ITEST_ACTOR;
      const leg = { transactionId, amountMinor: grossAmountMinor, currency };
      await transactionRepository.create(
        tx,
        {
          id: transactionId,
          organizationId,
          counterpartyOrganizationId,
          transactionType,
          businessLine,
          ...pricing,
          status: 'CREATED',
          grossAmountMinor,
          currency,
          occurredAt,
          sourceType,
          sourceReference,
          idempotencyKey:
            order.idempotencyKey ?? (orderSource ? 'order:' + sourceReference + ':hold' : null),
          correlationId: getContext().correlationId,
          createdBy: author,
        },
        [
          { ...leg, id: id('TXL'), organizationId, role: 'PAYER' },
          { ...leg, id: id('TXL'), organizationId: counterpartyOrganizationId, role: 'PAYEE' },
        ],
      );
      const [locked] = await walletRepository.lock(tx, [wallet.id]);
      if (!locked) throw new Error('Missing historical payer wallet');
      await wallets.placeHold(tx, {
        wallet: locked,
        amountMinor: grossAmountMinor,
        reference: transactionId,
        referenceType: 'TRANSACTION',
        transactionId,
        placedBy: author,
      });
      const changed = await transactionRepository.transition(tx, transactionId, 'CREATED', 'HELD');
      if (changed !== 1) throw new Error('Failed to hold historical order');
      return { id: transactionId };
    });
  });
}
