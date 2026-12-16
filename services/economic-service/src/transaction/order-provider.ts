import { RastaError } from '@rasta/nest-common';
import { ORDER_OBLIGATION_TYPE } from '../access/access';
import { assertPartsEnabled, type ProvinceProfileInput } from '../config/province-profile';
import type { PaymentProvider } from '../payment/provider';

export type ProviderMode = Pick<PaymentProvider, 'simulated'>;

export function assertOrderSelection(transactionType: string, profile: ProvinceProfileInput): void {
  if (transactionType === ORDER_OBLIGATION_TYPE) assertPartsEnabled(profile);
}

// The marketplace preflight may have seen a different provider or instance.
export function assertOrderProvider(
  transactionType: string,
  provider: ProviderMode,
  profile: ProvinceProfileInput,
): void {
  assertOrderSelection(transactionType, profile);
  if (transactionType === ORDER_OBLIGATION_TYPE && provider.simulated !== true) {
    throw RastaError.upstreamUnavailable('simulated-payment-provider');
  }
}
