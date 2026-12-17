import { z } from 'zod';
import { getContext, RastaError } from '@rasta/nest-common';
import { hashRequest, requiredIdempotencyKey } from '../asset/idempotency';
import { insuranceQuoteQuerySchema } from './insurance-quotes';
import {
  FixtureIssuanceAdapter,
  fixtureCommandSchema,
  type PreparedSimulation,
} from './new-sale-issuance';

const renewalSchema = fixtureCommandSchema.extend({
  renewalPolicyId: insuranceQuoteQuerySchema.shape.renewalPolicyId.unwrap(),
  ownershipGeneration: z.int32().nonnegative(),
});

// ADR-046: isolated fixture only. No issuance, policy write, event or payment.
export class RenewalIssuanceAdapter extends FixtureIssuanceAdapter {
  protected async prepare(input: unknown): Promise<PreparedSimulation> {
    const { organizationId, userId, authType } = getContext();
    if (authType !== 'USER' || !organizationId || !userId) throw RastaError.forbidden();
    const { data } = renewalSchema.safeParse(input);
    if (!data) throw RastaError.validation([], 'Invalid renewal selection');
    const { idempotencyKey, ...review } = data;
    const { assetId, renewalPolicyId, ownershipGeneration, selection } = review;
    const key = requiredIdempotencyKey(idempotencyKey);
    const scope = hashRequest({ organizationId, key });
    const requestHash = hashRequest({ scope, userId, ...review });

    // Unlike a new sale, even a replay depends on the policy still being
    // renewable. Check before joining an in-flight call or reading its outcome.
    const recheck = async (): Promise<void> => {
      const current = await this.insurance.compareQuotes(
        assetId,
        renewalPolicyId,
        ownershipGeneration,
      );
      this.assertFresh(current, selection);
    };
    await recheck();
    return {
      request: { key: scope, requestHash, recheckRenewal: recheck },
      beforeDispatch: recheck,
    };
  }
}
