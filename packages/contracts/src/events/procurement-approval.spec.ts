import { randomUUID } from 'node:crypto';
import {
  purchaseOrderApprovalActionPayloadSchema as schema,
  type PurchaseOrderApprovalActionPayload,
} from './procurement-approval';

const request: PurchaseOrderApprovalActionPayload = {
  action: 'REQUESTED',
  organizationId: 'ORG-BUYER',
  rfqId: 'RFQ_01JABCDEFGHJKMNPQRSTVWXYZ2',
  approvalId: 'POA_01JABCDEFGHJKMNPQRSTVWXYZ3',
  actorId: 'buyer-1',
  requestedAt: '2026-10-16T10:00:00.000Z',
  requestId: '01JABCDEFGHJKMNPQRSTVWXYZ5',
  correlationId: randomUUID(),
};

describe('purchase order approval request evidence', () => {
  it('preserves both platform request identifier formats', () => {
    expect(schema.parse(request)).toStrictEqual(request);
  });

  it.each([
    { action: 'APPROVED' },
    { organizationId: undefined },
    { organizationId: request.actorId },
    { rfqId: request.approvalId },
    { approvalId: request.rfqId },
    { approvalId: 'POA_' + '8'.repeat(26) },
    { actorId: 'buyer name' },
    { requestedAt: '2026-10-16T10:00:00+03:30' },
    { requestId: 'free text' },
    { correlationId: 'prefix-' + request.correlationId },
  ])('refuses a different action or invalid evidence (%#)', (change) => {
    expect(schema.safeParse({ ...request, ...change }).success).toBe(false);
  });

  it.each([
    'quotationId',
    'supplierOrganizationId',
    'unitPriceMinor',
    'amountMinor',
    'quantity',
    'rank',
    'justification',
    'matrixDigest',
    'terms',
    'policy',
    'requester',
  ])('rejects private field %s instead of silently dropping it', (field) => {
    expect(schema.safeParse({ ...request, [field]: '100' }).success).toBe(false);
  });
});
