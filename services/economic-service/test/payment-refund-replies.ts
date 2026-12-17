import type { RefundRequest, RefundResult } from '../src/payment/provider';

/** A definite decline for this payment, including when its intent ID is the fallback reference. */
export function declinedRefund(
  failureCode: string,
): (request: RefundRequest) => Promise<RefundResult> {
  return async ({ paymentIntentId, providerReference, idempotencyKey }) => ({
    outcome: 'FAILED',
    paymentIntentId,
    providerReference,
    idempotencyKey,
    failureCode,
    simulated: true,
  });
}
