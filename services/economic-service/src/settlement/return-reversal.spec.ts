import type { ProvinceProfileInput } from '../config/province-profile';
import { SettlementService } from './settlement.service';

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

function leg(direction: string, purpose: string, organizationId: string, amountMinor: bigint) {
  return {
    direction,
    organizationId,
    amountMinor,
    currency: 'IRR',
    account: {
      purpose,
      accountType: purpose === 'COMMISSION_REVENUE' ? 'REVENUE' : 'LIABILITY',
      organizationId,
      currency: 'IRR',
    },
  };
}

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
  const original = {
    ...originalPosting,
    entries: [
      leg('DEBIT', 'WALLET', 'payer', 100n),
      leg('CREDIT', 'WALLET', 'supplier', 90n),
      leg('CREDIT', 'COMMISSION_REVENUE', 'platform', 10n),
    ],
  };
  const reversal = {
    ...originalPosting,
    id: applied.journalId,
    journalType: 'SETTLEMENT_REVERSAL',
    reversedBy: null,
    entries: [
      leg('CREDIT', 'WALLET', 'payer', 40n),
      leg('DEBIT', 'WALLET', 'supplier', 36n),
      leg('DEBIT', 'COMMISSION_REVENUE', 'platform', 4n),
    ],
  };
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
      findMany: jest.fn().mockResolvedValue([]),
      aggregate: jest.fn().mockResolvedValue({ _count: 1, _sum: amounts }),
      update: write,
    },
    journal: {
      findFirst: jest.fn<Promise<unknown>, [{ where: { id: string } }]>(
        async ({ where }) => [original, reversal].find((item) => item.id === where.id) ?? null,
      ),
      findMany: jest.fn().mockResolvedValue([]),
      create: write,
    },
    walletHold: { findMany: jest.fn().mockResolvedValue([]), update: write },
    ledgerEntry: { findMany: jest.fn().mockResolvedValue([]), createMany: write },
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
    new SettlementService(
      { client: db } as never,
      { ownerOf: () => 'platform' } as never,
      null as never,
      null as never,
      null as never,
      null as never,
      null as never,
      { RASTA_PROVINCE_PROFILE: profile } as never,
      { simulated },
    ).returnReversal(tenant, settlementId, returnRequestId);
  return { tx, db, read, settlement, transaction, write, original, reversal };
}

function siblingFixture(split = amounts) {
  const data = fixture();
  const { tx, reversal } = data;
  const sibling = { ...split, id: 'SRV_' + 'D'.repeat(26), journalId: 'sibling-journal' };
  const journal = {
    ...reversal,
    id: sibling.journalId,
    entries: [
      leg('CREDIT', 'WALLET', 'payer', split.grossMinor),
      leg('DEBIT', 'WALLET', 'supplier', split.netMinor),
      leg('DEBIT', 'COMMISSION_REVENUE', 'platform', split.commissionMinor),
    ].filter((entry) => entry.amountMinor > 0n),
  };
  const sum = {
    grossMinor: amounts.grossMinor + split.grossMinor,
    commissionMinor: amounts.commissionMinor + split.commissionMinor,
    netMinor: amounts.netMinor + split.netMinor,
  };
  tx.settlementReversal.aggregate.mockResolvedValue({ _count: 2, _sum: sum });
  tx.settlementReversal.findMany.mockResolvedValue([sibling]);
  tx.journal.findMany.mockResolvedValue([journal, reversal]);
  return { ...data, sibling, journal };
}

function escrowFixture() {
  const data = fixture();
  const { settlement, original, tx } = data;
  const { organizationId, currency, grossAmountMinor, transactionId } = settlement;
  const wallet = { id: 'payer-wallet', organizationId, currency };
  const placement = {
    id: 'placement',
    organizationId,
    transactionId,
    journalType: 'FUNDS_HELD',
    reversesId: null,
    reversedBy: null,
    _count: { entries: 2 },
  };
  const release = {
    organizationId,
    wallet,
    walletId: wallet.id,
    amountMinor: grossAmountMinor,
    currency,
    referenceType: 'TRANSACTION',
    reference: transactionId,
    status: 'RELEASED',
    placedJournalId: placement.id,
    resolvedJournalId: original.id,
  };
  const funding = [
    { ...leg('DEBIT', 'WALLET', organizationId, grossAmountMinor), journal: placement },
    { ...leg('CREDIT', 'ESCROW', organizationId, grossAmountMinor), journal: placement },
  ];
  original.entries[0] = leg('DEBIT', 'ESCROW', organizationId, grossAmountMinor);
  tx.walletHold.findMany.mockResolvedValue([release]);
  tx.ledgerEntry.findMany.mockResolvedValue(funding);
  return { ...data, release, funding, placement };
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
      expect(statement).toContain(
        'NOT EXISTS (SELECT 1 FROM journal undo WHERE undo.organization_id = j.organization_id AND undo.reverses_id = j.id)',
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
    expect(tx.settlementReversal.findMany).not.toHaveBeenCalled();
    expect(tx.journal.findMany).not.toHaveBeenCalled();
    expect(tx.journal.findFirst).not.toHaveBeenCalled();
    expect(tx.$queryRaw).not.toHaveBeenCalled();
  });

  it('allows the exact cumulative cap, showing only this return', async () => {
    const { tx, read, transaction, sibling, write } = siblingFixture({
      grossMinor: 60n,
      commissionMinor: 6n,
      netMinor: 54n,
    });
    transaction.status = 'REVERSED';
    expect((await read()).outcome).toEqual({ status: 'APPLIED', grossMinor: '40', reversalId });
    expect(tx.settlementReversal.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { ...scope, status: 'APPLIED', id: { not: reversalId } } }),
    );
    expect(tx.journal.findMany).toHaveBeenCalledTimes(1);
    expect(tx.journal.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          organizationId: scope.organizationId,
          transactionId: scope.transactionId,
          journalType: 'SETTLEMENT_REVERSAL',
          id: { in: [applied.journalId, sibling.journalId] },
        },
      }),
    );
    expect(write).not.toHaveBeenCalled();
  });

  it('reconciles equal partial credits only with separate journals', async () => {
    const { tx, read, sibling, write } = siblingFixture();
    expect((await read()).outcome).toEqual({ status: 'APPLIED', grossMinor: '40', reversalId });
    sibling.journalId = applied.journalId;
    await expect(read()).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(tx.journal.findMany).toHaveBeenCalledTimes(1);
    expect(write).not.toHaveBeenCalled();
  });

  it('rejects a journal reused by two siblings even when the requested credit is distinct', async () => {
    const { tx, read, sibling, write } = siblingFixture({
      grossMinor: 20n,
      commissionMinor: 2n,
      netMinor: 18n,
    });
    tx.settlementReversal.aggregate.mockResolvedValue({
      _count: 3,
      _sum: { grossMinor: 80n, commissionMinor: 8n, netMinor: 72n },
    });
    tx.settlementReversal.findMany.mockResolvedValue([
      sibling,
      { ...sibling, id: 'SRV_' + 'E'.repeat(26) },
    ]);
    await expect(read()).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(tx.journal.findMany).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
  });

  it.each([
    ['missing journal', null],
    ['unrelated journal', { id: 'other' }],
    ['another tenant', { organizationId: 'other' }],
    ['another transaction', { transactionId: 'other' }],
    ['wrong type', { journalType: 'SETTLEMENT' }],
    ['generic reversal', { reversesId: originalPosting.id }],
    ['already undone', { reversedBy: { id: 'undo' } }],
  ] as const)('withholds the requested return for a sibling with %s', async (_, patch) => {
    const { tx, read, reversal, journal, write } = siblingFixture();
    tx.journal.findMany.mockResolvedValue(
      patch ? [reversal, { ...journal, ...patch }] : [reversal],
    );
    await expect(read()).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(write).not.toHaveBeenCalled();
  });

  it('rejects a repeated journal row even when both cases have equal amounts', async () => {
    const { tx, read, reversal, write } = siblingFixture();
    tx.journal.findMany.mockResolvedValue([reversal, reversal]);
    await expect(read()).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(write).not.toHaveBeenCalled();
  });

  it('rejects a balanced sibling posting with the wrong split', async () => {
    const { read, journal, write } = siblingFixture();
    journal.entries[1]!.amountMinor -= 1n;
    journal.entries[2]!.amountMinor += 1n;
    await expect(read()).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(write).not.toHaveBeenCalled();
  });

  it.each([
    ['missing case', null],
    ['repeated case', { id: reversalId }],
    ['missing journal reference', { journalId: null }],
    ['original settlement journal', { journalId: originalPosting.id }],
    ['missing gross', { grossMinor: null }],
    ['missing commission', { commissionMinor: undefined }],
    ['invalid split', { netMinor: 37n }],
    ['valid split inconsistent with the aggregate', { commissionMinor: 5n, netMinor: 35n }],
  ] as const)('rejects inconsistent applied sibling evidence (%s)', async (_, patch) => {
    const { tx, read, sibling, write } = siblingFixture();
    tx.settlementReversal.findMany.mockResolvedValue(patch ? [{ ...sibling, ...patch }] : []);
    await expect(read()).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(tx.journal.findMany).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
  });

  it.each([
    [61n, 6n, 55n],
    [59n, 7n, 52n],
    [59n, 4n, 55n],
    [60n, 6n, 54n],
  ])(
    'checks cumulative caps and status even when every posting matches (%#)',
    async (grossMinor, commissionMinor, netMinor) => {
      const { read, write } = siblingFixture({ grossMinor, commissionMinor, netMinor });
      await expect(read()).rejects.toMatchObject({ code: 'NOT_FOUND' });
      expect(write).not.toHaveBeenCalled();
    },
  );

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
        _count: 1,
        _sum: { grossMinor, commissionMinor, netMinor },
      });
      await expect(read()).rejects.toMatchObject({ code: 'NOT_FOUND' });
    },
  );

  it('proves escrow placement and release in the same snapshot as the exact wallet credit', async () => {
    const { read, tx, db, write } = escrowFixture();
    expect((await read()).outcome).toEqual({ status: 'APPLIED', grossMinor: '40', reversalId });
    expect(db.$transaction).toHaveBeenCalledTimes(1);
    expect(tx.walletHold.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          organizationId: 'payer',
          referenceType: 'TRANSACTION',
          reference: 'txn',
          wallet: { organizationId: 'payer' },
        }),
      }),
    );
    expect(tx.ledgerEntry.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          OR: [
            {
              journalId: 'placement',
              organizationId: 'payer',
              journal: { organizationId: 'payer', transactionId: 'txn', journalType: 'FUNDS_HELD' },
            },
          ],
        },
      }),
    );
    expect(write).not.toHaveBeenCalled();
  });

  it.each([
    ['no release', ({ tx }) => tx.walletHold.findMany.mockResolvedValue([])],
    ['missing escrow credit', ({ funding }) => funding.pop()],
    [
      'another payer wallet',
      ({ release }) => {
        release.wallet.organizationId = 'other';
      },
    ],
    [
      'unrelated placement',
      ({ placement }) => {
        placement.transactionId = 'other';
      },
    ],
    [
      'hidden placement leg',
      ({ placement }) => {
        placement._count.entries++;
      },
    ],
    [
      'refunded to escrow',
      ({ reversal }) => {
        reversal.entries[0] = leg('CREDIT', 'ESCROW', 'payer', 40n);
      },
    ],
  ] satisfies [string, (data: ReturnType<typeof escrowFixture>) => void][])(
    'withholds a return with invalid escrow evidence (%s)',
    async (_, corrupt) => {
      const data = escrowFixture();
      corrupt(data);
      await expect(data.read()).rejects.toMatchObject({ code: 'NOT_FOUND' });
      expect(data.write).not.toHaveBeenCalled();
    },
  );

  it.each(['original', 'reversal'] as const)(
    'rejects a balanced %s journal with the wrong supplier and commission split',
    async (which) => {
      const data = fixture();
      const { entries } = data[which];
      entries[1]!.amountMinor -= 1n;
      entries[2]!.amountMinor += 1n;
      await expect(data.read()).rejects.toMatchObject({ code: 'NOT_FOUND' });
      expect(data.write).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['wrong payer', 0, leg('CREDIT', 'WALLET', 'other', 40n)],
    ['wrong payer amount', 0, leg('CREDIT', 'WALLET', 'payer', 39n)],
    ['wrong supplier', 1, leg('DEBIT', 'WALLET', 'other', 36n)],
    ['wrong direction', 1, leg('CREDIT', 'WALLET', 'supplier', 36n)],
    ['wrong revenue owner', 2, leg('DEBIT', 'COMMISSION_REVENUE', 'payer', 4n)],
    [
      'another currency',
      2,
      { ...leg('DEBIT', 'COMMISSION_REVENUE', 'platform', 4n), currency: 'USD' },
    ],
    ['extra entry', 3, leg('DEBIT', 'WALLET', 'supplier', 36n)],
  ] as const)('rejects a reversal with a valid header and %s', async (_, index, entry) => {
    const { read, reversal, write } = fixture();
    reversal.entries[index] = entry;
    await expect(read()).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(write).not.toHaveBeenCalled();
  });

  it.each([
    ['wrong account owner', { organizationId: 'other' }],
    ['wrong account type', { accountType: 'REVENUE' }],
    ['wrong account currency', { currency: 'USD' }],
  ])('withholds an otherwise exact wallet credit with %s', async (_, patch) => {
    const { read, reversal, write } = fixture();
    Object.assign(reversal.entries[0]!.account, patch);
    await expect(read()).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(write).not.toHaveBeenCalled();
  });

  it.each([
    [0n, 40n],
    [10n, 0n],
  ])(
    'requires only nonzero reversal legs for commission %s and net %s',
    async (commissionMinor, netMinor) => {
      const { read, tx, reversal, write } = fixture();
      const split = { grossMinor: netMinor + commissionMinor, commissionMinor, netMinor };
      tx.settlementReversal.findFirst.mockResolvedValue({ ...applied, ...split });
      tx.settlementReversal.aggregate.mockResolvedValue({ _count: 1, _sum: split });
      reversal.entries = [
        leg('CREDIT', 'WALLET', 'payer', split.grossMinor),
        leg('DEBIT', 'WALLET', 'supplier', netMinor),
        leg('DEBIT', 'COMMISSION_REVENUE', 'platform', commissionMinor),
      ].filter((entry) => entry.amountMinor > 0n);
      expect((await read()).outcome).toEqual({
        status: 'APPLIED',
        grossMinor: String(split.grossMinor),
        reversalId,
      });
      expect(write).not.toHaveBeenCalled();
    },
  );

  it('withholds an applied claim without matching journal evidence', async () => {
    const { tx, read } = fixture();
    tx.journal.findFirst.mockResolvedValue(null);
    await expect(read()).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it.each([
    ['missing journal', null],
    ['another journal', { id: 'other' }],
    ['another tenant', { organizationId: 'other' }],
    ['another transaction', { transactionId: 'other' }],
    ['wrong type', { journalType: 'SETTLEMENT' }],
    ['generic reversal', { reversesId: originalPosting.id }],
    ['already undone', { reversedBy: { id: 'undo' } }],
  ] as const)('rejects invalid reversal evidence (%s)', async (_, patch) => {
    const { tx, read, original, reversal, write } = fixture();
    tx.journal.findFirst
      .mockResolvedValueOnce(original)
      .mockResolvedValueOnce(patch ? { ...reversal, ...patch } : null);
    await expect(read()).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(write).not.toHaveBeenCalled();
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
