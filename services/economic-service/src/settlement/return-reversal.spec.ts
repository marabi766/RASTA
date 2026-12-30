import type { ProvinceProfileInput } from '../config/province-profile';
import type { ExtendedPrismaClient } from '../prisma/prisma.service';
import { readReturnReversal } from './return-reversal';

const settlementId = 'STL_' + 'A'.repeat(26);
const returnRequestId = 'RET_' + 'B'.repeat(26);
const reversalId = 'SRV_' + 'C'.repeat(26);
const scope = { organizationId: 'payer', transactionId: 'txn', settlementId };
const amounts = { grossMinor: 40n, commissionMinor: 4n, netMinor: 36n };
const applied = { ...amounts, id: reversalId, status: 'APPLIED', journalId: 'journal' };
const settledAt = new Date('2026-01-02T03:04:05.123Z');
const originalPosting = {
  id: 'settlement-journal',
  organizationId: 'payer',
  transactionId: 'txn',
  journalType: 'SETTLEMENT',
  reversesId: null,
  postedAt: new Date(settledAt),
  postedBy: 'settler',
  quarantined: false,
};

function fixture(businessLine: string | null = 'PARTS', sourceQuarantine: object | null = null) {
  const settlement = {
    id: settlementId,
    organizationId: 'payer',
    transactionId: 'txn',
    payerOrganizationId: 'payer',
    payeeOrganizationId: 'supplier',
    currency: 'IRR',
    grossAmountMinor: 100n,
    commissionAmountMinor: 10n,
    netAmountMinor: 90n,
    journalId: originalPosting.id,
    settledBy: 'settler',
    settledAt,
  };
  const transaction = { sourceReference: 'order', status: 'PARTIALLY_REVERSED', settledAt };
  const write = jest.fn(() => {
    throw new Error('Unexpected financial mutation during a return read');
  });
  const tx = {
    settlement: {
      findFirst: jest.fn(({ where }) =>
        where.organizationId === settlement.organizationId &&
        where.payerOrganizationId === settlement.payerOrganizationId &&
        where.id === settlementId
          ? settlement
          : null,
      ),
    },
    transaction: {
      findFirst: jest.fn(async ({ where }) =>
        where.businessLine === businessLine && where.sourceQuarantine === sourceQuarantine
          ? transaction
          : null,
      ),
      update: write,
    },
    settlementReversal: {
      findFirst: jest.fn().mockResolvedValue(applied),
      aggregate: jest.fn().mockResolvedValue({ _sum: amounts }),
      update: write,
    },
    journal: { findFirst: jest.fn().mockResolvedValue({ id: 'journal' }), create: write },
    ledgerEntry: { createMany: write },
    wallet: { update: write },
    $executeRaw: write,
    $queryRaw: jest
      .fn<Promise<unknown[]>, [TemplateStringsArray, ...string[]]>()
      .mockResolvedValue([originalPosting]),
  };
  const db = { $transaction: jest.fn((read: (client: typeof tx) => unknown) => read(tx)) };
  const read = (
    tenant = 'payer',
    simulated = true,
    profile: ProvinceProfileInput = { provinceId: 'sample', modules: ['parts'] },
  ) =>
    readReturnReversal(
      db as unknown as ExtendedPrismaClient,
      { simulated },
      profile,
      tenant,
      settlementId,
      returnRequestId,
    );
  return { tx, db, read, settlement, transaction, write };
}

describe('simulated post-settlement return evidence', () => {
  const selection = (provinceId: string, ...dependencies: string[]): string =>
    JSON.stringify({ provinceId, modules: ['parts', 'return-shipments', ...dependencies] });

  it.each([
    'یزد',
    'ir.yazd',
    'ir.یزد',
    'region:01',
    'ir+01',
    'ir..yazd',
    '.یزد',
    'ir.yazd.',
    'ir/یزد',
  ])('keeps return evidence scoped to the payer for %s', async (id) => {
    const { tx, read } = fixture();
    const profile = selection(id, 'inventory');
    await expect(read('other', true, profile)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(read('payer', false, profile)).rejects.toMatchObject({
      code: 'UPSTREAM_UNAVAILABLE',
    });
    expect(tx.settlementReversal.findFirst).not.toHaveBeenCalled();
    tx.settlementReversal.findFirst.mockResolvedValue({
      ...amounts,
      status: 'PROPOSED',
      journalId: null,
    });
    expect((await read('payer', true, profile)).outcome).toEqual({ status: 'PENDING' });
  });

  it.each([
    selection('', 'inventory'),
    selection(' region:01', 'inventory'),
    selection('ir+01\n', 'inventory'),
    selection('ir\u00a001', 'inventory'),
    selection('ir\u000001', 'inventory'),
    selection('ir\u008001', 'inventory'),
    selection('ir\u202e01', 'inventory'),
    selection('region:01', 'inventory', 'parts'),
    selection('ir+01'),
    selection('region:01', 'inventory', 'rfq'),
    selection('یزد'),
    selection('ir.yazd', 'inventory', 'rfq'),
  ])(
    'rejects malformed or incomplete return profiles before a financial read for %s',
    async (profile) => {
      const { db, read } = fixture();
      await expect(read('payer', true, profile)).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(db.$transaction).not.toHaveBeenCalled();
    },
  );

  it('reads the same partial credit on replay, scoped through the transaction and posted journal', async () => {
    const { tx, db, read, write } = fixture();
    const first = await read();
    expect(first).toEqual({
      settlementId,
      transactionId: 'txn',
      payerOrganizationId: 'payer',
      payeeOrganizationId: 'supplier',
      orderId: 'order',
      returnRequestId,
      currency: 'IRR',
      simulated: true,
      grossAmountMinor: '100',
      outcome: { status: 'APPLIED', grossMinor: '40', reversalId },
    });
    await expect(read()).resolves.toEqual(first);
    expect(db.$transaction).toHaveBeenCalledWith(expect.any(Function), {
      isolationLevel: 'RepeatableRead',
    });
    expect(tx.transaction.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: 'txn',
          organizationId: 'payer',
          counterpartyOrganizationId: 'supplier',
          transactionType: 'MARKETPLACE_ORDER',
          businessLine: 'PARTS',
          sourceType: 'ORDER',
          sourceQuarantine: null,
          grossAmountMinor: 100n,
          commissionAmountMinor: 10n,
          netAmountMinor: 90n,
          currency: 'IRR',
        }),
        select: expect.objectContaining({ settledAt: true }),
      }),
    );
    expect(tx.settlementReversal.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { ...scope, sourceType: 'RETURN_REQUEST', sourceReference: returnRequestId },
        select: expect.objectContaining({ id: true, journalId: true }),
      }),
    );
    expect(tx.settlementReversal.aggregate).toHaveBeenCalledWith(
      expect.objectContaining({ where: { ...scope, status: 'APPLIED' } }),
    );
    expect(tx.journal.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: 'journal',
          organizationId: 'payer',
          transactionId: 'txn',
          journalType: 'SETTLEMENT_REVERSAL',
        },
      }),
    );
    expect(tx.$queryRaw).toHaveBeenCalledTimes(2);
    for (const [sql, ...parameters] of tx.$queryRaw.mock.calls) {
      const statement = sql.join('?').replace(/\s+/g, ' ').trim();
      expect(statement).toMatch(/^SELECT /);
      expect(statement).toContain(
        'EXISTS (SELECT 1 FROM settlement_creation_quarantine q WHERE q.transaction_id = j.transaction_id) AS quarantined',
      );
      expect(statement).toContain(
        "FROM journal j WHERE j.id = ? AND j.organization_id = ? AND j.transaction_id = ? AND j.journal_type = 'SETTLEMENT'",
      );
      expect(parameters).toEqual([originalPosting.id, 'payer', 'txn']);
    }
    expect(write).not.toHaveBeenCalled();
  });

  it.each([
    ['another business line', 'INSURANCE', null],
    ['an unclassified order', null, null],
    ['a quarantined order source', 'PARTS', { transactionId: 'txn' }],
  ] as const)('conceals %s before looking up a return', async (_, businessLine, quarantine) => {
    const { tx, read, write } = fixture(businessLine, quarantine);
    await expect(read()).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(tx.settlementReversal.findFirst).not.toHaveBeenCalled();
    expect(tx.$queryRaw).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
  });

  it.each(['supplier', 'other'])(
    'conceals the case from %s before looking it up',
    async (tenant) => {
      const { tx, read } = fixture();
      await expect(read(tenant)).rejects.toMatchObject({ code: 'NOT_FOUND' });
      expect(tx.settlementReversal.findFirst).not.toHaveBeenCalled();
    },
  );

  it('withholds reversal evidence before access when parts are off', async () => {
    const { db, read } = fixture();
    const profile = { provinceId: 'sample', modules: ['rewards'] };
    await expect(read('payer', true, profile)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it('refuses other providers before access', async () => {
    const { db, read } = fixture();
    await expect(read('payer', false)).rejects.toMatchObject({ code: 'UPSTREAM_UNAVAILABLE' });
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it.each([
    [null, 'UNLINKED'],
    ['OPEN', 'PENDING'],
    ['PROPOSED', 'PENDING'],
    ['REJECTED', 'REJECTED'],
  ])('withholds both amount and case reference for %s', async (status, expected) => {
    const { tx, read } = fixture();
    tx.settlementReversal.findFirst.mockResolvedValue(
      status ? { ...applied, status, journalId: null } : null,
    );
    expect((await read()).outcome).toEqual({ status: expected });
    expect(tx.journal.findFirst).not.toHaveBeenCalled();
    expect(tx.$queryRaw).not.toHaveBeenCalled();
  });

  it('allows the exact cumulative cap, showing only this return', async () => {
    const { tx, read, transaction } = fixture();
    tx.settlementReversal.aggregate.mockResolvedValue({
      _sum: { grossMinor: 100n, commissionMinor: 10n, netMinor: 90n },
    });
    transaction.status = 'REVERSED';
    expect((await read()).outcome).toEqual({ status: 'APPLIED', grossMinor: '40', reversalId });
  });

  it.each([
    undefined,
    settlementId,
    returnRequestId,
    reversalId + '/extra',
    'SRV_' + 'I'.repeat(26),
  ])('withholds an applied claim with an invalid case ID %#', async (id) => {
    const { tx, read } = fixture();
    tx.settlementReversal.findFirst.mockResolvedValue({ ...applied, id });
    await expect(read()).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(tx.journal.findFirst).not.toHaveBeenCalled();
  });

  it.each([
    [101n, 10n, 91n],
    [99n, 11n, 88n],
    [99n, 8n, 91n],
    [100n, 10n, 90n],
    [39n, 4n, 35n],
    [50n, 5n, 40n],
  ])(
    'withholds inconsistent cumulative evidence %s / %s / %s',
    async (grossMinor, commissionMinor, netMinor) => {
      const { tx, read } = fixture();
      tx.settlementReversal.aggregate.mockResolvedValue({
        _sum: { grossMinor, commissionMinor, netMinor },
      });
      await expect(read()).rejects.toMatchObject({ code: 'NOT_FOUND' });
    },
  );

  it('withholds an applied claim without matching journal evidence', async () => {
    const { tx, read } = fixture();
    tx.journal.findFirst.mockResolvedValue(null);
    await expect(read()).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it.each([
    ['missing journal', null],
    ['quarantined creation', { quarantined: true }],
    ['unknown quarantine state', { quarantined: undefined }],
    ['another journal', { id: 'different' }],
    ['another tenant', { organizationId: 'other' }],
    ['another transaction', { transactionId: 'other' }],
    ['no transaction', { transactionId: null }],
    ['wrong journal type', { journalType: 'SETTLEMENT_REVERSAL' }],
    ['reversal of another posting', { reversesId: 'other' }],
    ['another posting actor', { postedBy: 'other' }],
    ['missing posting time', { postedAt: null }],
    ['another posting time', { postedAt: new Date(settledAt.getTime() + 1) }],
  ] as const)(
    'withholds an applied return for an invalid original posting (%s)',
    async (_, patch) => {
      const { tx, read, write } = fixture();
      tx.$queryRaw.mockResolvedValue(patch ? [{ ...originalPosting, ...patch }] : []);
      await expect(read()).rejects.toMatchObject({ code: 'NOT_FOUND' });
      expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
      expect(write).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['missing original reference', { journalId: '' }],
    ['reused reversal journal', { journalId: applied.journalId }],
    ['missing settlement actor', { settledBy: '' }],
    ['different transaction settlement time', { settledAt: new Date(settledAt.getTime() + 1) }],
    ['non-IRR settlement', { currency: 'USD' }],
    ['negative commission', { commissionAmountMinor: -1n, netAmountMinor: 101n }],
    ['negative net', { commissionAmountMinor: 101n, netAmountMinor: -1n }],
  ] as const)('withholds an applied return for %s', async (_, patch) => {
    const { tx, read, settlement, write } = fixture();
    Object.assign(settlement, patch);
    await expect(read()).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(tx.$queryRaw).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
  });
});
