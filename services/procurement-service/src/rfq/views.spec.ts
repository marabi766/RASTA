import { RastaError } from '@rasta/nest-common';
import { MAX_INVITEES_LIMIT } from '../config/env';
import { criteriaDigest, rfqViewSchema, type Criterion } from './dto';
import type { RfqRecord } from './rfq.repository';
import { toRfqView } from './views';

const issued: Criterion[] = [
  { code: 'QUALITY', label: 'کیفیت', weightBp: 6000, scoringMethod: 'MANUAL_SCORE', maxScore: 100 },
  { code: 'DELIVERY', label: 'تحویل', weightBp: 4000, scoringMethod: 'PASS_FAIL', maxScore: 1 },
];
const scope = { organizationId: 'ORG_BUYER', rfqId: 'RFQ_TEST' };
const issuedAt = new Date('2030-01-01T00:00:00Z');
const cancelledAt = new Date('2030-01-02T00:00:00Z');
const suppliers = ['ORG_INVITED', 'ORG_OTHER'];
const invitations = suppliers.map((supplierOrganizationId) => ({
  ...scope,
  supplierOrganizationId,
  invitedAt: issuedAt,
}));
const record: RfqRecord = {
  rfq: {
    id: scope.rfqId,
    organizationId: scope.organizationId,
    aggregationId: 'AGG_TEST',
    productId: 'PRD_TEST',
    totalQuantity: 12,
    status: 'CANCELLED',
    procurementNature: 'INQUIRY',
    quotationClosingAt: new Date('2030-01-03T00:00:00Z'),
    criteriaCount: issued.length,
    criteriaDigest: criteriaDigest(issued),
    invitationCount: suppliers.length,
    keyId: 'test-key',
    publicKeyPem: 'test-public',
    kekId: 'test-kek',
    wrapNonce: Buffer.alloc(0),
    wrappedPrivateKey: Buffer.alloc(0),
    wrapTag: Buffer.alloc(0),
    issuedAt,
    issuedBy: 'USR_ISSUER',
    issuedCorrelationId: 'req-test-issue',
    closedAt: null,
    closedBy: null,
    cancelledAt,
    cancelledBy: 'USR_BUYER',
    cancelReasonCode: 'BUYER_REQUEST',
    cancelReason: 'private buyer note',
    sweepLeaseUntil: null,
    sweepFence: null,
    sweepAttempts: 0,
    sweepNextAttemptAt: null,
    createdAt: issuedAt,
    updatedAt: cancelledAt,
    version: 2,
  },
  criteria: issued.map((criterion, index) => ({ ...scope, position: index + 1, ...criterion })),
  invitations,
};

it('preserves the issued order and restricts invitations and the cancellation note to the buyer', () => {
  const buyer = toRfqView(record, 'BUYER');
  const supplier = toRfqView(record, 'SUPPLIER');
  expect(rfqViewSchema.parse(buyer)).toStrictEqual(buyer);
  expect(rfqViewSchema.parse(supplier)).toStrictEqual(supplier);
  expect(supplier.criteria).toStrictEqual(issued);
  expect(supplier.criteriaDigest).toBe(record.rfq.criteriaDigest);
  expect(supplier.cancelReasonCode).toBe(record.rfq.cancelReasonCode);
  expect(supplier).not.toHaveProperty('cancelReason');
  expect(supplier).not.toHaveProperty('invitedSupplierOrganizationIds');
  expect(buyer).toStrictEqual({
    ...supplier,
    invitedSupplierOrganizationIds: suppliers,
    cancelReason: record.rfq.cancelReason,
  });
});

describe('buyer invitation integrity', () => {
  const [first, second] = invitations;
  const withoutInvitations = { rfq: record.rfq, criteria: record.criteria };
  const tooMany = Array.from({ length: MAX_INVITEES_LIMIT + 1 }, (_, index) => ({
    ...first,
    supplierOrganizationId: `ORG-TEST-${index}`,
  }));

  it('keeps the supplier view redacted when invitations are not loaded', () => {
    expect(toRfqView(withoutInvitations, 'SUPPLIER')).toStrictEqual(toRfqView(record, 'SUPPLIER'));
  });

  it.each([
    { change: 'another buyer', rows: [first, { ...second, organizationId: 'ORG_FOREIGN' }] },
    { change: 'another RFQ', rows: [first, { ...second, rfqId: 'RFQ_FOREIGN' }] },
    { change: 'duplicate supplier', rows: [first, { ...first }] },
    { change: 'blank supplier', rows: [first, { ...second, supplierOrganizationId: ' ' }] },
    {
      change: 'self-invitation',
      rows: [first, { ...second, supplierOrganizationId: scope.organizationId }],
    },
    { change: 'missing invitation', rows: [first] },
    { change: 'extra invitation', rows: invitations, count: 1 },
    { change: 'oversized set with matching count', rows: tooMany, count: tooMany.length },
    { change: 'empty set with zero count', rows: [], count: 0 },
    { change: 'unloaded invitations', rows: undefined },
  ])('refuses $change without disclosing IDs', ({ rows, count = record.rfq.invitationCount }) => {
    const rfq = { ...record.rfq, invitationCount: count };
    const input = rows ? { ...record, rfq, invitations: rows } : withoutInvitations;
    expect(() => toRfqView(input, 'BUYER')).toThrow(
      expect.objectContaining({
        code: 'INTERNAL_ERROR',
        message: 'RFQ invitations are inconsistent',
        clientSafe: false,
        details: undefined,
        internalContext: undefined,
      }),
    );
  });
});

describe.each(['BUYER', 'SUPPLIER'] as const)('%s criteria integrity', (side) => {
  const [first, second] = record.criteria;
  it.each([
    {
      change: 'redistributed weights with the same total',
      criteria: [
        { ...first, weightBp: 5000 },
        { ...second, weightBp: 5000 },
      ],
    },
    { change: 'altered label', criteria: [{ ...first, label: 'private alteration' }, second] },
    { change: 'missing criterion', criteria: [first] },
    { change: 'missing list rows', criteria: [] },
    { change: 'reordered criteria', criteria: [second, first] },
    // These changes leave the digest of the issued criteria intact.
    { change: 'another buyer', criteria: [first, { ...second, organizationId: 'ORG_FOREIGN' }] },
    { change: 'another RFQ', criteria: [first, { ...second, rfqId: 'RFQ_FOREIGN' }] },
    { change: 'position gap', criteria: [first, { ...second, position: 3 }] },
    { change: 'duplicate position', criteria: [first, { ...second, position: first.position }] },
    { change: 'understated count', criteria: record.criteria, count: issued.length - 1 },
    { change: 'overstated count', criteria: record.criteria, count: issued.length + 1 },
  ])('refuses $change without disclosing data', ({ criteria, count = issued.length }) => {
    const rfq = { ...record.rfq, criteriaCount: count };
    expect(() => toRfqView({ ...record, rfq, criteria }, side)).toThrow(
      expect.objectContaining({
        code: 'INTERNAL_ERROR',
        message: 'RFQ criteria are inconsistent',
        clientSafe: false,
        details: undefined,
        internalContext: undefined,
      }),
    );
  });

  it('refuses a different stored digest even when all criteria are intact', () => {
    const rfq = { ...record.rfq, criteriaDigest: '0'.repeat(64) };
    expect(() => toRfqView({ ...record, rfq }, side)).toThrow(RastaError);
  });
});
