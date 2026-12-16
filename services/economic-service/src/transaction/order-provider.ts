import { RastaError } from '@rasta/nest-common';
import { ORDER_OBLIGATION_TYPE } from '../access/access';
import {
  visibleHistoryDimensions,
  visibleTransactionTypes,
  type ProvinceProfileInput,
} from '../config/province-profile';
import type { BusinessLine } from '../generated/prisma';
import type { PaymentProvider } from '../payment/provider';

export type ProviderMode = Pick<PaymentProvider, 'simulated'>;

export interface OrderDimensions {
  transactionType: string;
  businessLine: BusinessLine | null;
  commission?: { businessLine: BusinessLine | null } | null;
}

// ADR-045: the transaction type does not determine the commission line.
// Only an explicit null represents a transaction recorded without a line.
export function assertTransactionLines(
  transaction: OrderDimensions,
  profile: ProvinceProfileInput,
): void {
  const { lines } = visibleHistoryDimensions(profile);
  const recordedLines = [transaction.businessLine, transaction.commission?.businessLine ?? null];
  if (recordedLines.some((line) => line !== null && !lines.includes(line))) {
    throw RastaError.forbidden('Transaction business line is disabled');
  }
}

export function assertOrderSelection(transactionType: string, profile: ProvinceProfileInput): void {
  if (
    transactionType === 'WALLET_TOP_UP' ||
    !visibleTransactionTypes(profile).some((type) => type === transactionType)
  ) {
    throw RastaError.forbidden(
      transactionType === ORDER_OBLIGATION_TYPE
        ? 'Parts orders are disabled for this deployment'
        : 'This transaction type is disabled for this deployment',
    );
  }
}

export function assertOrderCommand(
  transaction: OrderDimensions,
  provider: ProviderMode,
  profile: ProvinceProfileInput,
): void {
  assertTransactionLines(transaction, profile);
  assertOrderProvider(transaction.transactionType, provider, profile);
}

// Type-only preflight for return evidence. Financial commands require the row above.
export function assertOrderProvider(
  transactionType: string,
  provider: ProviderMode,
  profile: ProvinceProfileInput,
): void {
  assertOrderSelection(transactionType, profile);
  if (provider.simulated !== true) {
    throw RastaError.upstreamUnavailable('simulated-payment-provider');
  }
}
