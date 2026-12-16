import { currentActor, RastaError } from '@rasta/nest-common';
import { assertOwnedBy, type ProcurementAccess } from '../access/access';
import { QUOTATION_RECEIPT_CHAIN_LIMIT } from '../config/env';
import type { Rfq } from '../generated/prisma';
import type { ExtendedPrismaClient } from '../prisma/prisma.service';
import { AUDIT_SERVICE, type RfqChain, type RfqEvidenceSource } from '../rfq/rfq-evidence.client';
import { verifyReceipts, type ReceiptScope } from './verify-receipts';

const UNION_ADMIN_ROLE = 'UNION_ADMIN';

interface ReceiptCheckDependencies {
  readonly access: ProcurementAccess;
  readonly evidence: RfqEvidenceSource;
  readonly quotationReceipt: Pick<ExtendedPrismaClient['quotationReceipt'], 'findMany'>;
}

/**
 * ADR-070 § 4. Run outside the write transaction on the buyer's authorized RFQ row.
 * The opening command still owns its role and four-eyes checks and must recheck the
 * locked RFQ before changing state. Return verified evidence for the locked comparison.
 */
export async function checkReceipts(
  rfq: Readonly<ReceiptScope & Pick<Rfq, 'status'>>,
  { access, evidence, quotationReceipt }: ReceiptCheckDependencies,
): Promise<RfqChain> {
  currentActor();
  access.assertProcurementEnabled();
  const caller = access.assertRfqCaller();
  const { id, organizationId, status } = rfq;
  const scope = {
    id,
    organizationId,
    issuedAt: rfq.issuedAt,
    quotationClosingAt: rfq.quotationClosingAt,
  };
  assertOwnedBy(scope, caller, 'Rfq');
  // ADR-066 § 4 excludes this role even when combined with a buyer grant.
  if (caller.roles.includes(UNION_ADMIN_ROLE)) throw RastaError.notFound('Rfq', id);
  access.assertRfqBuyerRole(caller, 'read');
  if (status !== 'CLOSED') {
    throw RastaError.invalidStateTransition('Rfq', status, 'EVALUATING');
  }

  // The audit response has no tenant field. Bind both reads to the same snapshot.
  let audit: RfqChain;
  try {
    audit = await evidence.fetchChain(organizationId, id);
  } catch {
    throw RastaError.upstreamUnavailable(AUDIT_SERVICE);
  }
  await assertLocalReceipts(scope, quotationReceipt, audit);
  return audit;
}

export async function assertLocalReceipts(
  scope: ReceiptScope,
  quotationReceipt: ReceiptCheckDependencies['quotationReceipt'],
  audit: RfqChain,
): Promise<void> {
  const { organizationId, id } = scope;
  const local = await quotationReceipt.findMany({
    where: { organizationId, rfqId: id },
    orderBy: { seq: 'asc' },
    // An extra row distinguishes overflow from a matching maximum-length prefix.
    take: QUOTATION_RECEIPT_CHAIN_LIMIT + 1,
    select: {
      organizationId: true,
      rfqId: true,
      seq: true,
      quotationId: true,
      revision: true,
      receivedAt: true,
      ciphertextSha256: true,
      contentCommitment: true,
      previousReceipt: true,
      receipt: true,
    },
  });
  if (!verifyReceipts(scope, local, audit)) {
    throw RastaError.businessRule('RFQ receipt verification failed', { reason: 'INTEGRITY' });
  }
}
