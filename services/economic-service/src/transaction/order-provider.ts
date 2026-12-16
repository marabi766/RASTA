import { RastaError } from '@rasta/nest-common';
import { ORDER_OBLIGATION_TYPE } from '../access/access';
import { visibleTransactionTypes, type ProvinceProfileInput } from '../config/province-profile';
import type { PaymentProvider } from '../payment/provider';

export type ProviderMode = Pick<PaymentProvider, 'simulated'>;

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

// The marketplace preflight may have seen a different provider or instance.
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
