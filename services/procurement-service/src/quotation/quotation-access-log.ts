import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { ERROR_CODES } from '@rasta/contracts';
import { getContext, RastaError, runUnscoped } from '@rasta/nest-common';
import { canonicalize, SealingError } from '@rasta/sealing';
import type { EventPublisher } from '../events/publisher';
import type { IdempotencyKey } from '../generated/prisma';
import type { ExtendedPrismaClient } from '../prisma/prisma.service';
import type { RfqKeyProvider } from '../rfq/key-provider';

// ADR-070 §4. Use the same permanent internal record store as withdrawal evidence.
// Each attempt has its own key, outside the HTTP claim and replay namespaces.
// Only create here. The underlying table does not enforce immutability.
const PERMANENT = new Date('9999-12-31T23:59:59.999Z');
const COMPLETED = 'COMPLETED';
const ACKNOWLEDGED = 200;
type Action = 'READ_OWN_RECEIPT' | 'READ_BUYER_QUOTATIONS';

type AccessAttempt = {
  action?: Action;
  organizationId: string;
  rfqId: string;
  at: Date;
  outcome: 'READ' | 'EMPTY' | 'INCONSISTENT' | 'DENIED';
  missingRole: boolean;
};

function refusalCode({ outcome, missingRole }: AccessAttempt) {
  if (outcome === 'INCONSISTENT') return ERROR_CODES.INTERNAL_ERROR;
  if (outcome === 'DENIED')
    return missingRole ? ERROR_CODES.INSUFFICIENT_ROLE : ERROR_CODES.FORBIDDEN;
  return null;
}

/** Only after receiptSnapshot establishes the buyer or invitation. Never accept a
 * quotation, receipt, error message or client-supplied idempotency key as evidence. */
export async function recordQuotationAccess(
  tx: ExtendedPrismaClient,
  publisher: EventPublisher,
  keys: RfqKeyProvider,
  attempt: AccessAttempt,
): Promise<void> {
  const { organizationId, rfqId, at, outcome } = attempt;
  const caller = getContext();
  const accessorId = caller.authType === 'SERVICE' ? caller.callerService : caller.userId;
  if (!caller.organizationId || !accessorId || caller.authType === 'ANONYMOUS')
    throw RastaError.forbidden('An authenticated quotation accessor is required');

  const action: Action = attempt.action ?? 'READ_OWN_RECEIPT';
  const payload = { rfqId, organizationId, action, outcome, accessedAt: at.toISOString() };
  const responseBody = {
    ...payload,
    accessorType: caller.authType,
    accessorOrganizationId: caller.organizationId,
    accessorId,
    correlationId: caller.correlationId,
    refusalCode: refusalCode(attempt),
  };
  const scope = {
    organizationId,
    endpoint: `internal:quotation_access_log:v1:${rfqId}`,
    key: randomUUID(),
    claimToken: randomUUID(),
  };
  let requestHash: string;
  try {
    requestHash = keys.requestDigest(
      { organizationId: caller.organizationId, userId: accessorId },
      canonicalize({ ...scope, responseBody }),
    );
  } catch (error) {
    if (error instanceof SealingError && error.code === 'KEY_UNAVAILABLE')
      throw RastaError.upstreamUnavailable('rfq-key-provider');
    throw error;
  }

  const expected = {
    ...scope,
    requestHash,
    state: COMPLETED,
    responseStatus: ACKNOWLEDGED,
    responseBody,
    createdAt: at,
    expiresAt: PERMANENT,
  } satisfies IdempotencyKey;
  // Keep the signed evidence independent of the mutable JSON and dates sent to Prisma.
  const inserted = await runUnscoped(
    'Record a verified buyer or invited supplier access under the RFQ owner from receiptSnapshot',
    () =>
      tx.idempotencyKey.create({
        data: {
          ...expected,
          responseBody: { ...responseBody },
          createdAt: new Date(at),
          expiresAt: new Date(PERMANENT),
        },
      }),
  );
  if (!isDeepStrictEqual(inserted, expected))
    throw RastaError.internal('Persisted quotation access record is inconsistent');
  await publisher.enqueue(tx, {
    eventName: 'QUOTATION_ACCESSED',
    aggregateId: rfqId,
    organizationId,
    occurredAt: at,
    payload,
  });
}
