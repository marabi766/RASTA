import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { QuotationWithdrawnPayload } from '@rasta/contracts';
import { RastaError, runUnscoped } from '@rasta/nest-common';
import { canonicalize, SealingError } from '@rasta/sealing';
import type { EventPublisher } from '../events/publisher';
import type { IdempotencyKey } from '../generated/prisma';
import type { ExtendedPrismaClient } from '../prisma/prisma.service';
import type { RfqKeyProvider } from '../rfq/key-provider';

// A terminal command has one permanent completion per quotation. This namespace is
// unreachable from HTTP claims. Insert only, never renew, reclaim or replace it.
// The expiry sentinel keeps the command outside the expired-key sweep.
const PERMANENT = new Date('9999-12-31T23:59:59.999Z');
const COMPLETED = 'COMPLETED';
const ACKNOWLEDGED = 200;

export function withdrawalEndpoint(rfqId: string): string {
  return `internal:quotation-withdrawal:v1:${rfqId}`;
}

export function withdrawalScope(
  organizationId: string,
  rfqId: string,
): {
  organizationId: string;
  endpoint: string;
} {
  return { organizationId, endpoint: withdrawalEndpoint(rfqId) };
}

function binding(payload: QuotationWithdrawnPayload, claimToken: string): string {
  const { endpoint } = withdrawalScope(payload.organizationId, payload.rfqId);
  return canonicalize({ endpoint, claimToken, payload });
}

function requester(payload: QuotationWithdrawnPayload): { organizationId: string; userId: string } {
  return { organizationId: payload.supplierOrganizationId, userId: payload.withdrawnBy };
}

/** Called after the invited supplier's locked transition, in the same transaction.
 * Authenticate exactly the validated event facts without retaining another copy of
 * the envelope, actor or supplier. This does not extend the sealed revision chain. */
export async function recordWithdrawal(
  tx: ExtendedPrismaClient,
  publisher: EventPublisher,
  keys: RfqKeyProvider,
  payload: QuotationWithdrawnPayload,
): Promise<void> {
  const createdAt = new Date(payload.withdrawnAt);
  await publisher.enqueue(tx, {
    eventName: 'QUOTATION_WITHDRAWN',
    aggregateId: payload.rfqId,
    organizationId: payload.organizationId,
    occurredAt: new Date(createdAt),
    payload: { ...payload },
  });
  const claimToken = randomUUID();
  let requestHash: string;
  try {
    requestHash = keys.requestDigest(requester(payload), binding(payload, claimToken));
  } catch (error) {
    if (error instanceof SealingError && error.code === 'KEY_UNAVAILABLE')
      throw RastaError.upstreamUnavailable('rfq-key-provider');
    throw error;
  }
  const expected = {
    ...withdrawalScope(payload.organizationId, payload.rfqId),
    key: payload.quotationId,
    claimToken,
    requestHash,
    state: COMPLETED,
    responseStatus: ACKNOWLEDGED,
    responseBody: true,
    createdAt,
    expiresAt: PERMANENT,
  } satisfies IdempotencyKey;
  // Keep the original proof and permanent expiry independent of mutable Prisma input.
  const inserted = await runUnscoped(
    'Invited supplier completes its own withdrawal under the locked RFQ buyer and quotation',
    () =>
      tx.idempotencyKey.create({
        data: {
          ...expected,
          createdAt: new Date(createdAt),
          expiresAt: new Date(PERMANENT),
        },
      }),
  );
  if (!isDeepStrictEqual(inserted, expected))
    throw RastaError.internal('Persisted quotation withdrawal proof is inconsistent');
}

export function confirmsWithdrawal(
  keys: RfqKeyProvider,
  proof: IdempotencyKey,
  payload: QuotationWithdrawnPayload,
): boolean {
  const scope = withdrawalScope(payload.organizationId, payload.rfqId);
  return (
    proof.organizationId === scope.organizationId &&
    proof.endpoint === scope.endpoint &&
    proof.key === payload.quotationId &&
    proof.state === COMPLETED &&
    proof.responseStatus === ACKNOWLEDGED &&
    proof.responseBody === true &&
    proof.createdAt.toISOString() === payload.withdrawnAt &&
    proof.expiresAt.getTime() === PERMANENT.getTime() &&
    keys.matchesRequestDigest(
      proof.requestHash,
      requester(payload),
      binding(payload, proof.claimToken),
    )
  );
}
