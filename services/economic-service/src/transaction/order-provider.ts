import { RastaError } from '@rasta/nest-common';
import { ORDER_OBLIGATION_TYPE } from '../access/access';
import type { PaymentProvider } from '../payment/provider';

export type ProviderMode = Pick<PaymentProvider, 'simulated'>;

// The marketplace preflight may have seen a different provider or instance.
export function assertOrderProvider(transactionType: string, provider: ProviderMode): void {
  if (transactionType === ORDER_OBLIGATION_TYPE && provider.simulated !== true) {
    throw RastaError.upstreamUnavailable('simulated-payment-provider');
  }
}
