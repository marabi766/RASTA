import { VersioningType, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { Logger } from '@rasta/logging';
import {
  AllExceptionsFilter,
  RolesGuard,
  currentUnscopedReason,
  runWithContext,
} from '@rasta/nest-common';
import type { NextFunction, Request, Response } from 'express';
import request from 'supertest';
import { LedgerService } from '../ledger/ledger.service';
import { PrismaService } from '../prisma/prisma.service';
import { ENV } from '../tokens';
import { SettlementController } from './settlement.controller';
import { SettlementService, type SettlementRow } from './settlement.service';

const path = '/v1/settlements';
const row: SettlementRow = {
  id: 'STL_' + 'A'.repeat(26),
  transactionId: 'TX_1',
  journalId: 'JRN_1',
  organizationId: 'payer',
  payerOrganizationId: 'payer',
  payeeOrganizationId: 'payee',
  actingOrganizationId: 'payer',
  settledBy: 'USR_SETTLER',
  settledAt: new Date('2026-01-01T00:00:00Z'),
  grossAmountMinor: 9007199254740993n,
  commissionAmountMinor: 1n,
  netAmountMinor: 9007199254740992n,
  currency: 'IRR',
};
const platform = 'platform';
const commission = {
  organizationId: row.payeeOrganizationId,
  transactionId: row.transactionId,
  journalId: row.journalId,
  appliedAt: row.settledAt,
  currency: row.currency,
  businessLine: 'PROCUREMENT',
  grossAmountMinor: row.grossAmountMinor,
  amountMinor: row.commissionAmountMinor,
  ruleId: 'RULE_1',
  outcome: 'RULE_APPLIED',
};
const settled = {
  id: row.transactionId,
  organizationId: row.payerOrganizationId,
  counterpartyOrganizationId: row.payeeOrganizationId,
  status: 'SETTLED',
  settledAt: row.settledAt,
  businessLine: commission.businessLine,
  currency: row.currency,
  grossAmountMinor: row.grossAmountMinor,
  netAmountMinor: row.netAmountMinor,
  commissionAmountMinor: row.commissionAmountMinor,
  commission,
};
const leg = (direction: string, purpose: string, organizationId: string, amountMinor: bigint) => ({
  direction,
  organizationId,
  amountMinor,
  currency: row.currency,
  account: {
    purpose,
    accountType: purpose === 'COMMISSION_REVENUE' ? 'REVENUE' : 'LIABILITY',
    organizationId,
    currency: row.currency,
  },
});
const debit = leg('DEBIT', 'WALLET', row.payerOrganizationId, row.grossAmountMinor);
const credit = leg('CREDIT', 'WALLET', row.payeeOrganizationId, row.netAmountMinor);
const fee = leg('CREDIT', 'COMMISSION_REVENUE', platform, row.commissionAmountMinor);
const posting = {
  id: row.journalId,
  organizationId: row.payerOrganizationId,
  transactionId: row.transactionId,
  journalType: 'SETTLEMENT',
  reversesId: null,
  postedBy: row.settledBy,
  postedAt: row.settledAt,
  entries: [debit, credit, fee],
};

function escrowFor(item: SettlementRow) {
  const { organizationId, transactionId, grossAmountMinor, currency } = item;
  const wallet = { id: `WAL_${organizationId}`, organizationId, currency };
  const placement = {
    id: `HELD_${transactionId}`,
    organizationId,
    transactionId,
    journalType: 'FUNDS_HELD',
    reversesId: null,
    reversedBy: null,
    _count: { entries: 2 },
  };
  return {
    released: {
      organizationId,
      reference: transactionId,
      referenceType: 'TRANSACTION',
      walletId: wallet.id,
      wallet,
      status: 'RELEASED',
      placedJournalId: placement.id,
      resolvedJournalId: item.journalId,
      amountMinor: grossAmountMinor,
      currency,
    },
    funding: [
      { ...leg('DEBIT', 'WALLET', organizationId, grossAmountMinor), journal: placement },
      { ...leg('CREDIT', 'ESCROW', organizationId, grossAmountMinor), journal: placement },
    ],
  };
}

const scopeFor = (lines: string[] = [], ...types: string[]) => ({
  transaction: {
    transactionType: { in: ['WALLET_TOP_UP', ...types] },
    OR: [{ businessLine: null }, { businessLine: { in: lines } }],
  },
});
const procurementScope = scopeFor(['PROCUREMENT'], 'PROCUREMENT_ORDER');
const profile = (modules: string[]): string => JSON.stringify({ provinceId: 'sample', modules });

describe('settlement HTTP visibility and Prisma predicates', () => {
  let app: INestApplication;
  let organizationId: string;
  let roles: string[];
  const env = { RASTA_PROVINCE_PROFILE: '' };
  const settlement = { findFirst: jest.fn(), findMany: jest.fn() };
  const transaction = { findFirst: jest.fn(), findMany: jest.fn() };
  const journal = { findFirst: jest.fn(), findMany: jest.fn() };
  const walletHold = { findMany: jest.fn() };
  const ledgerEntry = { findMany: jest.fn() };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [SettlementController],
      providers: [
        SettlementService,
        RolesGuard,
        {
          provide: PrismaService,
          useValue: { client: { settlement, transaction, journal, walletHold, ledgerEntry } },
        },
        { provide: LedgerService, useValue: { ownerOf: () => platform } },
        { provide: ENV, useValue: env },
      ],
    })
      .useMocker(() => ({}))
      .compile();
    app = moduleRef.createNestApplication();
    app.enableVersioning({ type: VersioningType.URI });
    app.use((_req: Request, _res: Response, next: NextFunction) =>
      runWithContext(
        {
          correlationId: 'COR_1',
          requestId: 'REQ_1',
          startedAt: Date.now(),
          authType: 'USER',
          userId: 'USR_READER',
          organizationId,
          organizationIds: [organizationId],
          roles,
        },
        next,
      ),
    );
    app.useGlobalGuards(app.get(RolesGuard));
    app.useGlobalFilters(
      new AllExceptionsFilter({
        error: jest.fn(),
        warn: jest.fn(),
        debug: jest.fn(),
      } as unknown as Logger),
    );
    await app.init();
  });

  afterAll(async () => {
    await app?.close();
  });

  beforeEach(() => {
    settlement.findFirst.mockReset().mockResolvedValue(null);
    settlement.findMany.mockReset().mockResolvedValue([]);
    transaction.findFirst.mockReset().mockResolvedValue(settled);
    transaction.findMany.mockReset().mockResolvedValue([settled]);
    journal.findFirst.mockReset().mockResolvedValue(posting);
    journal.findMany.mockReset().mockResolvedValue([posting]);
    walletHold.findMany.mockReset().mockResolvedValue([]);
    ledgerEntry.findMany.mockReset().mockResolvedValue([]);
    env.RASTA_PROVINCE_PROFILE = profile(['procurement', 'rfq']);
    roles = ['ORGANIZATION_ADMIN'];
    organizationId = 'payer';
  });

  it.each(['SETTLED', 'PARTIALLY_REVERSED', 'REVERSED'])(
    'proves the original posting for the payee after %s without exposing its evidence',
    async (status) => {
      organizationId = row.payeeOrganizationId;
      settlement.findFirst.mockResolvedValue(row);
      transaction.findFirst.mockResolvedValue({ ...settled, status });
      const { body } = await request(app.getHttpServer()).get(`${path}/${row.id}`).expect(200);
      expect(body).toMatchObject({
        journalId: row.journalId,
        grossAmountMinor: row.grossAmountMinor.toString(),
        netAmountMinor: row.netAmountMinor.toString(),
        commissionAmountMinor: row.commissionAmountMinor.toString(),
      });
      expect(body).not.toHaveProperty('commission');
      expect(body).not.toHaveProperty('entries');
      expect(transaction.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            id: row.transactionId,
            organizationId: row.payerOrganizationId,
            counterpartyOrganizationId: row.payeeOrganizationId,
            ...procurementScope.transaction,
          },
        }),
      );
      expect(journal.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            id: row.journalId,
            transactionId: row.transactionId,
            organizationId: row.payerOrganizationId,
            journalType: 'SETTLEMENT',
          },
        }),
      );
    },
  );

  it.each([
    ['no commission', 0n, credit],
    ['full commission', row.grossAmountMinor, fee],
  ] as const)(
    'accepts a single credit against escrow with %s',
    async (_label, amount, recipient) => {
      const amounts = {
        commissionAmountMinor: amount,
        netAmountMinor: row.grossAmountMinor - amount,
      };
      settlement.findFirst.mockResolvedValue({ ...row, ...amounts });
      transaction.findFirst.mockResolvedValue({
        ...settled,
        ...amounts,
        commission: {
          ...commission,
          amountMinor: amount,
          ...(amount === 0n ? { ruleId: null, outcome: 'NO_ACTIVE_RULE' } : {}),
        },
      });
      const { released, funding } = escrowFor(row);
      walletHold.findMany.mockResolvedValue([released]);
      ledgerEntry.findMany.mockResolvedValue(funding);
      journal.findFirst.mockResolvedValue({
        ...posting,
        entries: [
          leg('DEBIT', 'ESCROW', row.payerOrganizationId, row.grossAmountMinor),
          { ...recipient, amountMinor: row.grossAmountMinor },
        ],
      });
      const { body } = await request(app.getHttpServer()).get(`${path}/${row.id}`).expect(200);
      expect(body).toMatchObject({
        commissionAmountMinor: amount.toString(),
        netAmountMinor: amounts.netAmountMinor.toString(),
      });
      expect(JSON.stringify(body)).not.toContain(released.placedJournalId);
    },
  );

  it.each([row.payerOrganizationId, row.payeeOrganizationId])(
    'hides a release without original funding from the %s',
    async (party) => {
      organizationId = party;
      const { released } = escrowFor(row);
      settlement.findFirst.mockResolvedValue(row);
      walletHold.findMany.mockResolvedValue([released]);
      journal.findFirst.mockResolvedValue({
        ...posting,
        entries: [leg('DEBIT', 'ESCROW', row.organizationId, row.grossAmountMinor), credit, fee],
      });
      const response = await request(app.getHttpServer()).get(`${path}/${row.id}`).expect(404);
      expect(response.body.code).toBe('NOT_FOUND');
      expect(response.text).not.toContain(released.placedJournalId);
      expect(response.text).not.toContain(row.grossAmountMinor.toString());
    },
  );

  it.each([
    [row.payerOrganizationId, row.grossAmountMinor - 1n, row.currency],
    [row.payeeOrganizationId, row.grossAmountMinor, 'USD'],
  ] as const)(
    'hides a wallet debit and conflicting release terms from the %s',
    async (party, amountMinor, currency) => {
      organizationId = party;
      settlement.findFirst.mockResolvedValue(row);
      walletHold.findMany.mockResolvedValue([
        { ...escrowFor(row).released, amountMinor, currency },
      ]);
      const { body } = await request(app.getHttpServer()).get(`${path}/${row.id}`).expect(404);
      expect(body.code).toBe('NOT_FOUND');
      const error = JSON.stringify(body);
      expect(error).not.toContain(row.journalId);
      expect(error).not.toContain(row.grossAmountMinor.toString());
      expect(error).not.toContain(amountMinor.toString());
      expect(error).not.toContain(currency);
    },
  );

  it('keeps a failed journal query distinguishable from missing evidence', async () => {
    settlement.findFirst.mockResolvedValue(row);
    journal.findFirst.mockRejectedValue(new Error('journal unavailable'));
    const { body } = await request(app.getHttpServer()).get(`${path}/${row.id}`).expect(500);
    expect(body.code).toBe('INTERNAL_ERROR');
    expect(JSON.stringify(body)).not.toContain('journal unavailable');
    expect(JSON.stringify(body)).not.toContain(row.grossAmountMinor.toString());
  });

  it('keeps funding lookup failures private and distinguishable from missing evidence', async () => {
    const { released } = escrowFor(row);
    settlement.findFirst.mockResolvedValue(row);
    walletHold.findMany.mockResolvedValue([released]);
    journal.findFirst.mockResolvedValue({
      ...posting,
      entries: [leg('DEBIT', 'ESCROW', row.organizationId, row.grossAmountMinor), credit, fee],
    });
    ledgerEntry.findMany.mockRejectedValue(new Error(`unavailable ${released.placedJournalId}`));
    const response = await request(app.getHttpServer()).get(`${path}/${row.id}`).expect(500);
    expect(response.body.code).toBe('INTERNAL_ERROR');
    expect(response.text).not.toContain(released.placedJournalId);
    expect(response.text).not.toContain(row.grossAmountMinor.toString());
  });

  it.each([
    ['missing transaction', null, posting],
    ['unsettled transaction', { ...settled, status: 'PENDING' }, posting],
    ['foreign counterparty', { ...settled, counterpartyOrganizationId: 'other' }, posting],
    ['different gross', { ...settled, grossAmountMinor: row.grossAmountMinor - 1n }, posting],
    ['missing commission', { ...settled, commission: null }, posting],
    [
      'foreign commission',
      { ...settled, commission: { ...commission, organizationId: 'other' } },
      posting,
    ],
    ['missing journal', settled, null],
    ['different journal', settled, { ...posting, id: 'JRN_2' }],
    ['foreign journal', settled, { ...posting, organizationId: 'other' }],
    ['different transaction', settled, { ...posting, transactionId: 'TX_2' }],
    ['wrong journal type', settled, { ...posting, journalType: 'FUNDS_HELD' }],
    ['reversal', settled, { ...posting, reversesId: 'JRN_2' }],
    ['wrong actor', settled, { ...posting, postedBy: 'other' }],
    ['wrong time', settled, { ...posting, postedAt: new Date(0) }],
    ['missing debit', settled, { ...posting, entries: [credit, fee] }],
    ['missing credit', settled, { ...posting, entries: [debit, fee] }],
    ['missing fee', settled, { ...posting, entries: [debit, credit] }],
    ['extra entry', settled, { ...posting, entries: [...posting.entries, fee] }],
    [
      'foreign debit',
      settled,
      { ...posting, entries: [{ ...debit, organizationId: 'other' }, credit, fee] },
    ],
    [
      'wrong currency',
      settled,
      { ...posting, entries: [debit, { ...credit, currency: 'USD' }, fee] },
    ],
    [
      'wrong fee account type',
      settled,
      {
        ...posting,
        entries: [debit, credit, { ...fee, account: { ...fee.account, accountType: 'LIABILITY' } }],
      },
    ],
    [
      'foreign fee account',
      settled,
      {
        ...posting,
        entries: [debit, credit, { ...fee, account: { ...fee.account, organizationId: 'other' } }],
      },
    ],
  ] as const)('refuses detail and history with %s', async (_label, payment, journalRow) => {
    settlement.findFirst.mockResolvedValue(row);
    transaction.findFirst.mockResolvedValue(payment);
    journal.findFirst.mockResolvedValue(journalRow);
    const { body } = await request(app.getHttpServer()).get(`${path}/${row.id}`).expect(404);
    expect(body.code).toBe('NOT_FOUND');
    expect(JSON.stringify(body)).not.toContain(row.grossAmountMinor.toString());
    expect(JSON.stringify(body)).not.toContain(row.journalId);

    settlement.findMany.mockResolvedValue([row]);
    transaction.findMany.mockResolvedValue(payment ? [payment] : []);
    journal.findMany.mockResolvedValue(journalRow ? [journalRow] : []);
    for (const incoming of [false, true]) {
      organizationId = incoming ? row.payeeOrganizationId : row.payerOrganizationId;
      const history = await request(app.getHttpServer()).get(path).query({ incoming }).expect(500);
      expect(history.body.code).toBe('INTERNAL_ERROR');
      expect(history.body).not.toHaveProperty('items');
      expect(history.text).not.toContain(row.grossAmountMinor.toString());
      expect(history.text).not.toContain(row.journalId);
      expect(history.text).not.toContain(row.id);
    }
  });

  it('refuses an unbalanced posting even if each entry matches its recorded amount', async () => {
    const netAmountMinor = row.netAmountMinor - 1n;
    settlement.findFirst.mockResolvedValue({ ...row, netAmountMinor });
    transaction.findFirst.mockResolvedValue({ ...settled, netAmountMinor });
    journal.findFirst.mockResolvedValue({
      ...posting,
      entries: [debit, { ...credit, amountMinor: netAmountMinor }, fee],
    });
    await request(app.getHttpServer()).get(`${path}/${row.id}`).expect(404);
  });

  it.each([
    { modules: ['procurement', 'rfq'], type: 'PROCUREMENT_ORDER', line: 'PARTS' },
    { modules: ['parts'], type: 'MARKETPLACE_ORDER', line: 'PROCUREMENT' },
  ])(
    'hides $type with disabled $line before returning settlement amounts',
    async ({ modules, type, line }) => {
      env.RASTA_PROVINCE_PROFILE = profile(modules);
      type Scope = ReturnType<typeof scopeFor>;
      function match({ where }: { where: Scope | { AND: [Scope, unknown] } }): boolean {
        const { transaction } = 'AND' in where ? where.AND[0] : where;
        return (
          transaction.transactionType.in.includes(type) &&
          transaction.OR.some(({ businessLine }) => businessLine?.in.includes(line))
        );
      }
      settlement.findFirst.mockImplementation(async (query) => (match(query) ? row : null));
      settlement.findMany.mockImplementation(async (query) => (match(query) ? [row] : []));
      await request(app.getHttpServer()).get(path).expect(200, { items: [] });
      await request(app.getHttpServer()).get(path).query({ cursor: row.id }).expect(400);
      await request(app.getHttpServer()).get(`${path}/${row.id}`).expect(404);
      expect(transaction.findFirst).not.toHaveBeenCalled();
      expect(journal.findFirst).not.toHaveBeenCalled();
      expect(ledgerEntry.findMany).not.toHaveBeenCalled();
      env.RASTA_PROVINCE_PROFILE = profile(['parts', 'procurement', 'rfq']);
      await request(app.getHttpServer()).get(`${path}/${row.id}`).expect(200);
    },
  );

  it.each(['payer', 'payee', 'foreign'])('limits detail to a visible party for %s', async (org) => {
    organizationId = org;
    const response = await request(app.getHttpServer()).get(`${path}/${row.id}`).expect(404);
    expect(response.body.code).toBe('NOT_FOUND');
    expect(response.body).not.toHaveProperty('grossAmountMinor');
    expect(response.body).not.toHaveProperty('settledBy');
    expect(ledgerEntry.findMany).not.toHaveBeenCalled();
    expect(settlement.findFirst).toHaveBeenCalledWith({
      where: {
        id: row.id,
        OR: [{ organizationId: org }, { payeeOrganizationId: org }],
        ...procurementScope,
      },
    });
  });

  describe.each([false, true])('settlement history (incoming=%s)', (incoming) => {
    const payer = incoming ? 'another-payer' : row.payerOrganizationId;
    const payee = incoming ? row.payeeOrganizationId : 'another-payee';
    const other = {
      ...row,
      id: 'STL_' + 'B'.repeat(26),
      transactionId: 'TX_2',
      journalId: 'JRN_2',
      organizationId: payer,
      payerOrganizationId: payer,
      payeeOrganizationId: payee,
      actingOrganizationId: payer,
    };
    const otherPayment = {
      ...settled,
      id: other.transactionId,
      organizationId: payer,
      counterpartyOrganizationId: payee,
      status: 'REVERSED',
      commission: {
        ...commission,
        organizationId: payee,
        transactionId: other.transactionId,
        journalId: other.journalId,
      },
    };
    const otherPosting = {
      ...posting,
      id: other.journalId,
      transactionId: other.transactionId,
      organizationId: payer,
      entries: [
        leg('DEBIT', 'ESCROW', payer, other.grossAmountMinor),
        leg('CREDIT', 'WALLET', payee, other.netAmountMinor),
        fee,
      ],
    };
    const { released, funding } = escrowFor(other);
    beforeEach(() => {
      organizationId = incoming ? row.payeeOrganizationId : row.payerOrganizationId;
      settlement.findMany.mockResolvedValue([other, row]);
      transaction.findMany.mockResolvedValue([
        { ...settled, status: 'PARTIALLY_REVERSED' },
        otherPayment,
      ]);
      journal.findMany.mockResolvedValue([posting, otherPosting]);
      walletHold.findMany.mockResolvedValue([released]);
      ledgerEntry.findMany.mockResolvedValue(funding);
    });

    function twoReleases() {
      const first = escrowFor(row);
      const escrow = leg('DEBIT', 'ESCROW', row.organizationId, row.grossAmountMinor);
      journal.findMany.mockResolvedValue([
        { ...posting, entries: [escrow, credit, fee] },
        otherPosting,
      ]);
      walletHold.findMany.mockResolvedValue([first.released, released]);
      return first;
    }

    it('refuses to count one placement toward two settlements', async () => {
      const first = twoReleases();
      first.released.placedJournalId = released.placedJournalId;
      const response = await request(app.getHttpServer()).get(path).query({ incoming }).expect(500);
      expect(response.body.code).toBe('INTERNAL_ERROR');
      expect(response.body).not.toHaveProperty('items');
      expect(ledgerEntry.findMany).not.toHaveBeenCalled();
    });

    it('batches original funding by placement, payer and transaction across the page', async () => {
      const first = twoReleases();
      ledgerEntry.findMany.mockImplementation(async () => {
        expect(currentUnscopedReason() !== undefined).toBe(incoming);
        return [first.funding[1], ...funding, first.funding[0]];
      });
      const response = await request(app.getHttpServer()).get(path).query({ incoming }).expect(200);
      expect(response.body.items).toMatchObject([{ id: other.id }, { id: row.id }]);
      expect(response.text).not.toContain(released.placedJournalId);
      expect(ledgerEntry.findMany).toHaveBeenCalledTimes(1);
      expect(ledgerEntry.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            OR: [released, first.released].map((hold) => ({
              journalId: hold.placedJournalId,
              organizationId: hold.organizationId,
              journal: {
                organizationId: hold.organizationId,
                transactionId: hold.reference,
                journalType: 'FUNDS_HELD',
              },
            })),
          },
        }),
      );
    });

    it.each([
      ['missing', []],
      [
        'voided',
        funding.map((entry) => ({
          ...entry,
          journal: { ...entry.journal, reversedBy: { id: 'VOID' } },
        })),
      ],
      ['wrong amount', funding.map((entry) => ({ ...entry, amountMinor: entry.amountMinor - 1n }))],
    ] as const)('withholds the entire page for %s hold funding', async (_label, entries) => {
      ledgerEntry.findMany.mockResolvedValue(entries);
      const response = await request(app.getHttpServer()).get(path).query({ incoming }).expect(500);
      expect(response.body.code).toBe('INTERNAL_ERROR');
      expect(response.body).not.toHaveProperty('items');
      expect(response.text).not.toContain(released.placedJournalId);
      expect(response.text).not.toContain(row.grossAmountMinor.toString());
    });

    it('pages tied original postings in order with evidence scoped to each pair of parties', async () => {
      const cursor = 'STL_' + 'C'.repeat(26);
      settlement.findFirst.mockResolvedValue({ id: cursor, settledAt: row.settledAt });
      const { body } = await request(app.getHttpServer())
        .get(path)
        .query({ incoming, limit: 2, cursor })
        .expect(200);
      const page = [other, row];
      expect(body.items).toEqual(
        page.map((item) => ({
          id: item.id,
          transactionId: item.transactionId,
          journalId: item.journalId,
          payerOrganizationId: item.payerOrganizationId,
          payeeOrganizationId: item.payeeOrganizationId,
          grossAmountMinor: item.grossAmountMinor.toString(),
          netAmountMinor: item.netAmountMinor.toString(),
          commissionAmountMinor: item.commissionAmountMinor.toString(),
          currency: item.currency,
          settledAt: item.settledAt.toISOString(),
        })),
      );
      const party = incoming ? { payeeOrganizationId: organizationId } : { organizationId };
      expect(settlement.findMany).toHaveBeenCalledWith({
        where: {
          AND: [
            { ...party, ...procurementScope },
            {
              OR: [
                { settledAt: { lt: row.settledAt } },
                { settledAt: row.settledAt, id: { lt: cursor } },
              ],
            },
          ],
        },
        take: 2,
        orderBy: [{ settledAt: 'desc' }, { id: 'desc' }],
      });
      expect(transaction.findMany).toHaveBeenCalledTimes(1);
      expect(transaction.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            AND: [
              procurementScope.transaction,
              {
                OR: page.map((item) => ({
                  id: item.transactionId,
                  organizationId: item.organizationId,
                  counterpartyOrganizationId: item.payeeOrganizationId,
                })),
              },
            ],
          },
        }),
      );
      expect(journal.findMany).toHaveBeenCalledTimes(1);
      expect(journal.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            OR: page.map((item) => ({
              id: item.journalId,
              organizationId: item.organizationId,
              transactionId: item.transactionId,
              journalType: 'SETTLEMENT',
            })),
          },
        }),
      );
      expect(walletHold.findMany).toHaveBeenCalledTimes(1);
      expect(walletHold.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            OR: page.map((item) => ({
              organizationId: item.organizationId,
              wallet: { organizationId: item.organizationId },
              reference: item.transactionId,
              referenceType: 'TRANSACTION',
              OR: [{ status: 'ACTIVE' }, { resolvedJournalId: item.journalId }],
            })),
          },
        }),
      );
    });

    it('keeps the payer guard on every outgoing evidence read for a settled payment', async () => {
      const crossings: boolean[] = [];
      const read = (records: unknown[]) => async (): Promise<unknown[]> => {
        crossings.push(currentUnscopedReason() !== undefined);
        return records;
      };
      settlement.findMany.mockImplementation(read([row]));
      transaction.findMany.mockImplementation(read([settled]));
      journal.findMany.mockImplementation(read([posting]));
      walletHold.findMany.mockImplementation(read([]));
      const { body } = await request(app.getHttpServer()).get(path).query({ incoming }).expect(200);
      expect(body.items).toHaveLength(1);
      expect(body.items[0].id).toBe(row.id);
      expect(crossings).toEqual([incoming, incoming, incoming, incoming]);
      expect(ledgerEntry.findMany).not.toHaveBeenCalled();
    });

    it('refuses another organization’s cursor before reading the page or evidence', async () => {
      organizationId = 'foreign';
      const response = await request(app.getHttpServer())
        .get(path)
        .query({ incoming, cursor: row.id })
        .expect(400);
      expect(response.body.code).toBe('VALIDATION_FAILED');
      expect(response.text).not.toContain(row.id);
      const party = incoming ? { payeeOrganizationId: organizationId } : { organizationId };
      expect(settlement.findFirst).toHaveBeenCalledWith({
        where: { AND: [{ ...party, ...procurementScope }, { id: row.id }] },
        select: { id: true, settledAt: true },
      });
      expect(settlement.findMany).not.toHaveBeenCalled();
      expect(transaction.findMany).not.toHaveBeenCalled();
      expect(journal.findMany).not.toHaveBeenCalled();
      expect(walletHold.findMany).not.toHaveBeenCalled();
    });

    it('withholds the whole page when a later journal belongs to another transaction', async () => {
      journal.findMany.mockResolvedValue([
        otherPosting,
        { ...posting, transactionId: other.transactionId },
      ]);
      const result = await request(app.getHttpServer()).get(path).query({ incoming }).expect(500);
      expect(result.body.code).toBe('INTERNAL_ERROR');
      expect(result.body).not.toHaveProperty('items');
      expect(result.text).not.toContain(other.id);
      expect(result.text).not.toContain(row.grossAmountMinor.toString());
    });

    it.each([
      ['missing release', []],
      ['duplicate release', [released, released]],
      ['foreign payer', [{ ...released, organizationId: 'foreign' }]],
      ['wrong amount', [{ ...released, amountMinor: released.amountMinor - 1n }]],
      ['active hold', [released, { ...released, status: 'ACTIVE', resolvedJournalId: null }]],
    ] as const)(
      'refuses a reversed transaction with invalid escrow evidence (%s)',
      async (_label, holds) => {
        walletHold.findMany.mockResolvedValue(holds);
        const result = await request(app.getHttpServer()).get(path).query({ incoming }).expect(500);
        expect(result.body.code).toBe('INTERNAL_ERROR');
        expect(result.body).not.toHaveProperty('items');
      },
    );

    it('does not follow a row outside the requested side to its evidence', async () => {
      organizationId = incoming ? row.payerOrganizationId : row.payeeOrganizationId;
      await request(app.getHttpServer()).get(path).query({ incoming }).expect(500);
      expect(transaction.findMany).not.toHaveBeenCalled();
      expect(journal.findMany).not.toHaveBeenCalled();
      expect(walletHold.findMany).not.toHaveBeenCalled();
    });
  });

  it.each(
    [
      { modules: ['procurement', 'rfq'], filter: procurementScope },
      { modules: ['parts', 'procurement'], filter: scopeFor(['PARTS'], 'MARKETPLACE_ORDER') },
      { modules: ['rewards', 'procurement'], filter: scopeFor() },
    ].flatMap((selection) => [false, true].map((incoming) => ({ ...selection, incoming }))),
  )(
    'filters detail, take and cursors under $modules (incoming=$incoming)',
    async ({ modules, filter, incoming }) => {
      env.RASTA_PROVINCE_PROFILE = profile(modules);
      organizationId = incoming ? 'payee' : 'payer';
      await request(app.getHttpServer()).get(`${path}/${row.id}`).expect(404);
      expect(settlement.findFirst).toHaveBeenCalledWith({
        where: {
          id: row.id,
          OR: [{ organizationId }, { payeeOrganizationId: organizationId }],
          ...filter,
        },
      });
      const party = incoming ? { payeeOrganizationId: organizationId } : { organizationId };
      const scope = { ...party, ...filter };
      const list = `${path}?incoming=${incoming}&limit=1`;
      await request(app.getHttpServer()).get(list).expect(200, { items: [] });
      expect(settlement.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: scope, take: 1 }),
      );
      const rejected = await request(app.getHttpServer())
        .get(`${list}&cursor=${row.id}`)
        .expect(400);
      expect(rejected.body.code).toBe('VALIDATION_FAILED');
      expect(JSON.stringify(rejected.body.details)).not.toContain(row.id);
      expect(settlement.findFirst).toHaveBeenCalledWith({
        where: { AND: [scope, { id: row.id }] },
        select: { id: true, settledAt: true },
      });
      expect(settlement.findMany).toHaveBeenCalledTimes(1);
      expect(transaction.findMany).not.toHaveBeenCalled();
      expect(journal.findMany).not.toHaveBeenCalled();
      expect(walletHold.findMany).not.toHaveBeenCalled();

      settlement.findFirst.mockResolvedValue(row);
      await request(app.getHttpServer()).get(`${list}&cursor=${row.id}`).expect(200);
      expect(settlement.findMany).toHaveBeenLastCalledWith(
        expect.objectContaining({
          where: { AND: [scope, expect.objectContaining({ OR: expect.any(Array) })] },
        }),
      );
    },
  );

  it.each([
    ['enabled', profile(['parts']), scopeFor(['PARTS'], 'MARKETPLACE_ORDER')],
    ['rewards', profile(['rewards']), scopeFor()],
    ['disabled', profile([]), scopeFor()],
    ['invalid', profile(['parts', 'parts']), scopeFor()],
  ] as const)('preserves visible amounts when Parts is %s', async (_label, selection, filter) => {
    env.RASTA_PROVINCE_PROFILE = selection;
    settlement.findFirst.mockResolvedValue(row);
    settlement.findMany.mockResolvedValue([row]);
    const detail = await request(app.getHttpServer()).get(`${path}/${row.id}`).expect(200);
    expect(detail.body).toMatchObject({
      settledBy: row.settledBy,
      grossAmountMinor: '9007199254740993',
    });
    expect(settlement.findFirst).toHaveBeenCalledWith({
      where: {
        id: row.id,
        OR: [{ organizationId }, { payeeOrganizationId: organizationId }],
        ...filter,
      },
    });
    const list = await request(app.getHttpServer()).get(path).expect(200);
    expect(list.body.items[0].grossAmountMinor).toBe('9007199254740993');
    expect(list.body.items[0]).not.toHaveProperty('settledBy');
    expect(settlement.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { organizationId, ...filter } }),
    );
  });

  it.each([['SUPPLIER'], ['AUDITOR', 'SYSTEM_ADMIN']])(
    'denies %s before querying',
    async (...denied) => {
      roles = denied;
      await request(app.getHttpServer()).get(path).expect(403);
      await request(app.getHttpServer()).get(`${path}/${row.id}`).expect(403);
      expect(settlement.findFirst).not.toHaveBeenCalled();
      expect(settlement.findMany).not.toHaveBeenCalled();
      expect(transaction.findFirst).not.toHaveBeenCalled();
      expect(journal.findFirst).not.toHaveBeenCalled();
      expect(transaction.findMany).not.toHaveBeenCalled();
      expect(journal.findMany).not.toHaveBeenCalled();
      expect(walletHold.findMany).not.toHaveBeenCalled();
      expect(ledgerEntry.findMany).not.toHaveBeenCalled();
    },
  );
});
