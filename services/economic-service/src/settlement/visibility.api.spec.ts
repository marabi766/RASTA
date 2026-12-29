import { VersioningType, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { Logger } from '@rasta/logging';
import { AllExceptionsFilter, RolesGuard, runWithContext } from '@rasta/nest-common';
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
  const transaction = { findFirst: jest.fn() };
  const journal = { findFirst: jest.fn() };
  const walletHold = { findMany: jest.fn() };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [SettlementController],
      providers: [
        SettlementService,
        RolesGuard,
        {
          provide: PrismaService,
          useValue: { client: { settlement, transaction, journal, walletHold } },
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
    journal.findFirst.mockReset().mockResolvedValue(posting);
    walletHold.findMany.mockReset().mockResolvedValue([]);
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
      walletHold.findMany.mockResolvedValue([
        {
          status: 'RELEASED',
          resolvedJournalId: row.journalId,
          amountMinor: row.grossAmountMinor,
          currency: row.currency,
        },
      ]);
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
        { status: 'RELEASED', resolvedJournalId: row.journalId, amountMinor, currency },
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
  ] as const)('refuses detail with %s', async (_label, payment, journalRow) => {
    settlement.findFirst.mockResolvedValue(row);
    transaction.findFirst.mockResolvedValue(payment);
    journal.findFirst.mockResolvedValue(journalRow);
    const { body } = await request(app.getHttpServer()).get(`${path}/${row.id}`).expect(404);
    expect(body.code).toBe('NOT_FOUND');
    expect(JSON.stringify(body)).not.toContain(row.grossAmountMinor.toString());
    expect(JSON.stringify(body)).not.toContain(row.journalId);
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
    expect(settlement.findFirst).toHaveBeenCalledWith({
      where: {
        id: row.id,
        OR: [{ organizationId: org }, { payeeOrganizationId: org }],
        ...procurementScope,
      },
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
    },
  );
});
