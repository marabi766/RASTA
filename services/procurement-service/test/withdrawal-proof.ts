import type { QuotationWithdrawnPayload } from '@rasta/contracts';
import { canonicalize } from '@rasta/sealing';
import type { IdempotencyKey } from '../src/generated/prisma';
import { withdrawalScope } from '../src/quotation/withdrawal-evidence';
import type { RfqKeyProvider } from '../src/rfq/key-provider';

/** A retained completion, with no relay row or HTTP response needed to authenticate it. */
export function withdrawalProof(
  keys: RfqKeyProvider,
  payload: QuotationWithdrawnPayload,
): IdempotencyKey {
  const scope = withdrawalScope(payload.organizationId, payload.rfqId);
  const claimToken = 'synthetic-claim';
  return {
    ...scope,
    key: payload.quotationId,
    claimToken,
    requestHash: keys.requestDigest(
      { organizationId: payload.supplierOrganizationId, userId: payload.withdrawnBy },
      canonicalize({ endpoint: scope.endpoint, claimToken, payload }),
    ),
    state: 'COMPLETED',
    responseStatus: 200,
    responseBody: true,
    createdAt: new Date(payload.withdrawnAt),
    expiresAt: new Date('9999-12-31T23:59:59.999Z'),
  };
}
