import { randomUUID } from 'node:crypto';
import {
  PROCUREMENT_APPROVAL_EVENT_SCHEMAS,
  purchaseOrderApprovalActionPayloadSchema as requestSchema,
  type PurchaseOrderApprovalActionPayload,
  type PurchaseOrderApprovalDecisionPayload,
} from '../index';

const schema = PROCUREMENT_APPROVAL_EVENT_SCHEMAS.PURCHASE_ORDER_APPROVAL_ACTION;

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

const decision: PurchaseOrderApprovalDecisionPayload = {
  action: 'DECIDED',
  organizationId: request.organizationId,
  authorityOrganizationId: 'ORG-AUTHORITY',
  rfqId: request.rfqId,
  approvalId: request.approvalId,
  actorId: 'approver-1',
  stepOrder: 1,
  decision: 'APPROVED',
  decidedAt: '2026-10-16T11:00:00.000Z',
  requestId: randomUUID(),
  correlationId: '01JABCDEFGHJKMNPQRSTVWXYZ6',
};

describe('purchase order approval request evidence', () => {
  it('preserves both platform request identifier formats', () => {
    expect(requestSchema.parse(request)).toStrictEqual(request);
    expect(schema.parse(request)).toStrictEqual(request);
  });

  it.each([
    { action: 'APPROVED' },
    { action: 'DECIDED' },
    { decidedAt: decision.decidedAt },
    { authorityOrganizationId: decision.authorityOrganizationId },
    { stepOrder: 1 },
    { decision: 'APPROVED' },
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
});

describe('purchase order approval step evidence', () => {
  it.each(['APPROVED', 'REJECTED'])('round-trips %s at every policy step', (outcome) => {
    for (let stepOrder = 1; stepOrder <= 20; stepOrder++) {
      const payload = { ...decision, decision: outcome, stepOrder };
      expect(schema.parse(payload)).toStrictEqual(payload);
    }
  });

  it('also allows the buyer to be the authority', () => {
    const payload = { ...decision, authorityOrganizationId: request.organizationId };
    expect(schema.parse(payload)).toStrictEqual(payload);
  });

  it('keeps the original request writer schema request-only', () => {
    expect(requestSchema.safeParse(decision).success).toBe(false);
  });

  it.each([
    { action: 'REQUESTED' },
    { action: 'APPROVED' },
    { decision: 'PENDING' },
    { decision: undefined },
    { stepOrder: undefined },
    { stepOrder: 0 },
    { stepOrder: 21 },
    { stepOrder: 1.5 },
    { stepOrder: '1' },
    { requestedAt: request.requestedAt },
    { decidedAt: undefined },
    { decidedAt: '2026-10-16T11:00:00+03:30' },
    { organizationId: undefined },
    { authorityOrganizationId: undefined },
    { authorityOrganizationId: 'USR-APPROVER' },
    { authorityOrganizationId: 'ORG-AUTHORITY ' },
    { authorityOrganizationId: 'ORG_' + 'I'.repeat(26) },
    { actorId: 'approver name' },
    { rfqId: request.approvalId },
    { approvalId: request.rfqId },
    { requestId: 'free text' },
    { correlationId: 'free text' },
  ])('refuses invalid or mixed decision evidence (%#)', (change) => {
    expect(schema.safeParse({ ...decision, ...change }).success).toBe(false);
  });
});

describe('purchase order approval confidentiality', () => {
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
    'reason',
    'comment',
    'ciphertext',
  ])('rejects private field %s instead of silently dropping it', (field) => {
    expect(schema.safeParse({ ...request, [field]: '100' }).success).toBe(false);
    expect(schema.safeParse({ ...decision, [field]: '100' }).success).toBe(false);
  });
});
