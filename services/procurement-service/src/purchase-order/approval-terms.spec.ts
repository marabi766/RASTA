import { RastaError } from '@rasta/nest-common';
import {
  assertApprovalTermsCurrent,
  bindApprovalTerms,
  type VerifiedOpenedBid,
} from './approval-terms';
import type { SelectionBinding } from './selection';

const identity = {
  organizationId: 'ORG_' + '1'.repeat(26),
  rfqId: 'RFQ_' + '2'.repeat(26),
  quotationId: 'QOT_' + '3'.repeat(26),
  supplierOrganizationId: 'ORG_' + '4'.repeat(26),
  revision: 2,
};
const selection: SelectionBinding = {
  ...identity,
  rfqVersion: 4,
  matrixDigest: 'a'.repeat(64),
  quantity: 3,
  rank: 2,
  tied: false,
  justification: 'زمان تحویل کوتاه‌تر',
};

function opened(unitPriceMinor = '9007199254740993'): VerifiedOpenedBid {
  return {
    ...identity,
    status: 'SUBMITTED',
    withdrawnAt: null,
    receivedAt: '2026-01-01T00:00:00.000Z',
    content: {
      unitPriceMinor,
      answers: [{ criterionCode: 'fit', answer: 'پاسخ محرمانه' }],
      note: 'یادداشت محرمانه',
    },
  };
}

function refusal(run: () => void): RastaError {
  try {
    run();
  } catch (error) {
    if (error instanceof RastaError) return error;
    throw error;
  }
  throw new Error('Expected refusal');
}

const stale = {
  status: 409,
  code: 'CONFLICT',
  details: [{ path: 'purchaseOrder', code: 'APPROVAL_STALE' }],
};

describe('ADR-070 §6 purchase order approval terms', () => {
  it('round-trips the exact full amount above 2^53 and keeps the remaining bid private', () => {
    const terms = bindApprovalTerms(selection, opened());
    expect(Object.isFrozen(terms)).toBe(true);
    const stored: unknown = JSON.parse(JSON.stringify(terms));
    expect(stored).toStrictEqual({
      ...selection,
      unitPriceMinor: '9007199254740993',
      amountMinor: '27021597764222979',
    });
    assertApprovalTermsCurrent(stored, selection, opened());
    expect(bindApprovalTerms(selection, opened())).toStrictEqual(stored);
  });

  it('accepts the signed bigint limit and rejects one rial beyond it', () => {
    expect(
      bindApprovalTerms({ ...selection, quantity: 7 }, opened('1317624576693539401')).amountMinor,
    ).toBe('9223372036854775807');
    const error = refusal(() =>
      bindApprovalTerms({ ...selection, quantity: 2 }, opened('4611686018427387904')),
    );
    expect(error).toMatchObject({
      status: 422,
      details: [{ code: 'QUOTATION_AMOUNT_OUT_OF_RANGE' }],
    });
    expect(JSON.stringify(error)).not.toContain('4611686018427387904');
  });

  it.each(['0', '-1', '01', '1.2', '1e3', '9223372036854775808'])(
    'rejects invalid unit price %s',
    (price) => {
      expect(refusal(() => bindApprovalTerms(selection, opened(price)))).toMatchObject({
        code: 'VALIDATION_FAILED',
      });
    },
  );

  it.each([0, -1, 1.5, 2147483648])('rejects invalid quantity %s', (quantity) => {
    expect(refusal(() => bindApprovalTerms({ ...selection, quantity }, opened()))).toMatchObject({
      code: 'VALIDATION_FAILED',
    });
  });

  it.each([
    { organizationId: 'ORG_' + '5'.repeat(26) },
    { rfqId: 'RFQ_' + '5'.repeat(26) },
    { quotationId: 'QOT_' + '5'.repeat(26) },
    { supplierOrganizationId: 'ORG_' + '5'.repeat(26) },
  ])('does not disclose a bid from a different scope %j', (other) => {
    const error = refusal(() => bindApprovalTerms(selection, { ...opened(), ...other }));
    expect(error.status).toBe(404);
    const serialized = JSON.stringify(error);
    expect(serialized).not.toContain(opened().content.unitPriceMinor);
    expect(serialized).not.toContain('محرمانه');
    expect(serialized).not.toContain(Object.values(other)[0]);
  });

  it.each([1, 3])('rejects another revision %s of the same bid', (revision) => {
    expect(refusal(() => bindApprovalTerms(selection, { ...opened(), revision }))).toMatchObject(
      stale,
    );
  });

  it.each([
    { status: 'WITHDRAWN' },
    { withdrawnAt: new Date(0) },
    { amountMinor: '1' },
    { content: { ...opened().content, unitPriceMinor: 123 } },
  ])('rejects malformed or inactive opening evidence %#', (patch) => {
    const bid = { ...opened(), ...patch } as VerifiedOpenedBid;
    expect(refusal(() => bindApprovalTerms(selection, bid))).toMatchObject({
      code: 'VALIDATION_FAILED',
    });
  });

  it('detects a one-rial price change above 2^53 without disclosing either price', () => {
    const stored = bindApprovalTerms(selection, opened());
    const error = refusal(() =>
      assertApprovalTermsCurrent(stored, selection, opened('9007199254740992')),
    );
    expect(error).toMatchObject(stale);
    expect(JSON.stringify(error)).not.toMatch(
      /900719925474099[23]|27021597764222979|تحویل|محرمانه/,
    );
  });

  it.each([
    { justification: 'ضمانت بیشتر' },
    { matrixDigest: 'b'.repeat(64) },
    { rfqVersion: 5 },
    { rank: 1 },
    { tied: true },
    { quantity: 4 },
  ])('requires fresh approval after selection drift %j', (change) => {
    const stored = bindApprovalTerms(selection, opened());
    expect(
      refusal(() => assertApprovalTermsCurrent(stored, { ...selection, ...change }, opened())),
    ).toMatchObject(stale);
  });

  it.each([
    { amountMinor: '27021597764222980' },
    { unitPriceMinor: '9007199254740992' },
    { amountMinor: null },
    { revision: 1 },
    { organizationId: identity.supplierOrganizationId },
    { extra: 'unexpected' },
  ])('rejects altered stored terms %j', (change) => {
    const stored = { ...bindApprovalTerms(selection, opened()), ...change };
    expect(refusal(() => assertApprovalTermsCurrent(stored, selection, opened()))).toMatchObject(
      stale,
    );
  });
});
