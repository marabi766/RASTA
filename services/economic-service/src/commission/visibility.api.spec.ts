import { VersioningType, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { Logger } from '@rasta/logging';
import { AllExceptionsFilter, RolesGuard, runWithContext } from '@rasta/nest-common';
import type { NextFunction, Request, Response } from 'express';
import request from 'supertest';
import { PrismaService } from '../prisma/prisma.service';
import { INVALID_CURSOR_MESSAGE } from '../shared/cursor';
import type { CommissionRow, CommissionRuleRow } from '../shared/views';
import { ENV } from '../tokens';
import { CommissionController } from './commission.controller';
import { CommissionService } from './commission.service';

const path = '/v1/commissions';
const profile = (modules: string[]): string => JSON.stringify({ provinceId: 'sample', modules });
const shared: CommissionRow = {
  id: 'CMS_A',
  organizationId: 'payee',
  transactionId: 'TX_SHARED',
  businessLine: null,
  outcome: 'NO_ACTIVE_RULE',
  ruleId: null,
  rateBasisPoints: 0,
  grossAmountMinor: 9007199254740993n,
  amountMinor: 0n,
  currency: 'IRR',
  appliedAt: new Date('2026-01-01T00:00:00Z'),
};
const order = { ...shared, id: 'CMS_B', transactionId: 'TX_ORDER', grossAmountMinor: 125000n };
const parts = { ...order, id: 'CMS_C', transactionId: 'TX_PARTS', businessLine: 'PARTS' };
const foreign = { ...shared, id: 'CMS_D', organizationId: 'foreign', transactionId: 'TX_FOREIGN' };
const scopeFor = (...types: string[]) => ({
  transaction: { transactionType: { in: ['WALLET_TOP_UP', ...types] } },
});
const procurementScope = scopeFor('PROCUREMENT_ORDER');

function rule(
  id: string,
  businessLine: string | null,
  transactionType: string | null,
  organizationId: string | null = shared.organizationId,
): CommissionRuleRow {
  return {
    id,
    organizationId,
    businessLine,
    transactionType,
    rateBasisPoints: 125,
    minAmountMinor: null,
    maxAmountMinor: 9007199254740993n,
    validFrom: shared.appliedAt,
    validTo: null,
    status: 'ACTIVE',
    label: null,
  };
}

const rules = [
  rule('parts-wide', 'PARTS', null, null),
  rule('parts-own', 'PARTS', 'MARKETPLACE_ORDER'),
  rule('parts-legacy', null, 'MARKETPLACE_ORDER'),
  rule('rfq-wide', 'PROCUREMENT', null),
  rule('rfq-own', 'PROCUREMENT', 'PROCUREMENT_ORDER'),
  rule('rfq-legacy', null, 'PROCUREMENT_ORDER', null),
  rule('parts-rfq', 'PARTS', 'PROCUREMENT_ORDER', null),
  rule('rfq-parts', 'PROCUREMENT', 'MARKETPLACE_ORDER'),
  rule('insurance-wide', 'INSURANCE', null),
  rule('other-parts', 'PARTS', null, foreign.organizationId),
  rule('other-rfq', 'PROCUREMENT', 'PROCUREMENT_ORDER', foreign.organizationId),
  rule('disabled', 'LOGISTICS', null, null),
  rule('wallet', null, 'WALLET_TOP_UP'),
  rule('unclassified', null, null),
];

type Criterion = string | null | { in: string[] };
interface RuleWhere {
  organizationId?: Criterion;
  businessLine?: Criterion;
  transactionType?: Criterion;
  OR?: RuleWhere[];
  AND?: RuleWhere;
}

function matchesRule(row: CommissionRuleRow, where: RuleWhere): boolean {
  for (const field of ['organizationId', 'businessLine', 'transactionType'] as const) {
    const condition = where[field];
    const value = row[field];
    if (condition === undefined) continue;
    if (condition !== null && typeof condition === 'object') {
      if (value === null || !condition.in.includes(value)) return false;
    } else if (condition !== value) return false;
  }
  if (where.AND && !matchesRule(row, where.AND)) return false;
  return !where.OR || where.OR.some((branch) => matchesRule(row, branch));
}

// All fixtures share appliedAt and are already in descending id order.
interface Query {
  where: {
    id?: string;
    organizationId?: string;
    transaction?: { transactionType: { in: string[] } };
    businessLine?: string;
    outcome?: string;
    OR?: [unknown, { id: { lt: string } }];
  };
  take?: number;
}

function visible({ where, take }: Query): CommissionRow[] {
  const fixtures = [
    [{ ...shared, id: 'CMS_E', transactionId: 'TX_LEGACY' }, 'LOGISTICS'],
    [foreign, 'PROCUREMENT_ORDER'],
    [parts, 'MARKETPLACE_ORDER'],
    [order, 'MARKETPLACE_ORDER'],
    [shared, 'PROCUREMENT_ORDER'],
  ] as const;
  return fixtures
    .filter(
      ([row, type]) =>
        (!where.id || where.id === row.id) &&
        (!where.organizationId || where.organizationId === row.organizationId) &&
        (!where.businessLine || where.businessLine === row.businessLine) &&
        (!where.outcome || where.outcome === row.outcome) &&
        (!where.transaction || where.transaction.transactionType.in.includes(type)) &&
        (!where.OR || row.id < where.OR[1].id.lt),
    )
    .map(([row]) => row)
    .slice(0, take);
}

describe('commission HTTP visibility', () => {
  let app: INestApplication;
  let roles: string[];
  const env: { RASTA_PROVINCE_PROFILE?: string } = {};
  const commission = {
    findFirst: jest.fn(async (query: Query) => visible(query)[0] ?? null),
    findMany: jest.fn(async (query: Query) => visible(query)),
  };
  const commissionRule = {
    findMany: jest.fn(async ({ where }: { where: RuleWhere }) =>
      rules.filter((row) => matchesRule(row, where)),
    ),
  };

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [CommissionController],
      providers: [
        CommissionService,
        RolesGuard,
        { provide: PrismaService, useValue: { client: { commission, commissionRule } } },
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
          organizationId: shared.organizationId,
          organizationIds: [shared.organizationId],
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
    commission.findFirst.mockClear();
    commission.findMany.mockClear();
    commissionRule.findMany.mockClear();
    env.RASTA_PROVINCE_PROFILE = profile(['procurement', 'rfq']);
    roles = ['ORGANIZATION_ADMIN'];
  });

  async function ruleIds(query: Record<string, string> = {}): Promise<string[]> {
    const response = await request(app.getHttpServer())
      .get(`${path}/rules`)
      .query(query)
      .expect(200);
    return response.body.items.map((item: { id: string; maxAmountMinor: string }) => {
      expect(item.maxAmountMinor).toBe('9007199254740993');
      return item.id;
    });
  }

  it.each([profile(['parts']), profile(['parts', 'procurement'])])(
    'limits rules to parts without RFQ under %s',
    async (selection) => {
      env.RASTA_PROVINCE_PROFILE = selection;
      expect(await ruleIds({ transactionType: 'PROCUREMENT_ORDER' })).toEqual([]);
      expect(await ruleIds({ businessLine: 'PROCUREMENT' })).toEqual([]);
      expect(commissionRule.findMany).not.toHaveBeenCalled();
      expect(await ruleIds()).toEqual(['parts-wide', 'parts-own', 'parts-legacy']);
      expect(await ruleIds({ businessLine: 'PARTS' })).toEqual(['parts-wide', 'parts-own']);
      expect(await ruleIds({ transactionType: 'MARKETPLACE_ORDER' })).toEqual([
        'parts-own',
        'parts-legacy',
      ]);
    },
  );

  it('scopes RFQ rules to the caller and platform, including line-wide rules', async () => {
    expect(await ruleIds()).toEqual(['rfq-wide', 'rfq-own', 'rfq-legacy']);
    expect(await ruleIds({ businessLine: 'PROCUREMENT' })).toEqual(['rfq-wide', 'rfq-own']);
    expect(await ruleIds({ transactionType: 'PROCUREMENT_ORDER' })).toEqual([
      'rfq-own',
      'rfq-legacy',
    ]);
    expect(await ruleIds({ businessLine: 'PARTS' })).toEqual([]);
  });

  it('intersects independent line and type filters when both domains are enabled', async () => {
    env.RASTA_PROVINCE_PROFILE = profile(['parts', 'procurement', 'rfq']);
    expect(await ruleIds({ businessLine: 'PARTS', transactionType: 'PROCUREMENT_ORDER' })).toEqual([
      'parts-rfq',
    ]);
  });

  it('allows insurance line-wide rules only with insurance selected', async () => {
    env.RASTA_PROVINCE_PROFILE = profile(['insurance']);
    expect(await ruleIds()).toEqual(['insurance-wide']);
  });

  it.each([undefined, profile(['procurement']), profile(['rfq']), profile(['parts', 'parts'])])(
    'returns no rules for an absent, invalid or demand-only selection %s',
    async (selection) => {
      env.RASTA_PROVINCE_PROFILE = selection;
      expect(await ruleIds()).toEqual([]);
      expect(commissionRule.findMany).not.toHaveBeenCalled();
    },
  );

  it.each([profile(['rewards']), profile(['parts', 'parts']), undefined])(
    'excludes all order and legacy charges under %s',
    async (selection) => {
      env.RASTA_PROVINCE_PROFILE = selection;
      const response = await request(app.getHttpServer()).get(path).query({ limit: 1 }).expect(200);
      expect(response.body.items).toEqual([]);
      expect(commission.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { organizationId: shared.organizationId, ...scopeFor() },
          take: 1,
        }),
      );
    },
  );

  it.each(['parts', 'rewards'])(
    'rejects grouped cursors with %s and procurement alone',
    async (name) => {
      env.RASTA_PROVINCE_PROFILE = profile([name, 'procurement']);
      await request(app.getHttpServer()).get(path).query({ cursor: shared.id }).expect(400);
      expect(commission.findMany).not.toHaveBeenCalled();
      const list = await request(app.getHttpServer()).get(path).expect(200);
      expect(list.text).not.toContain(shared.transactionId);
      expect(list.body.items).toHaveLength(name === 'parts' ? 2 : 0);
    },
  );

  it('filters before limiting and preserves exact procurement amounts', async () => {
    const response = await request(app.getHttpServer()).get(path).query({ limit: 1 }).expect(200);
    expect(response.body.items).toEqual([
      expect.objectContaining({
        transactionId: shared.transactionId,
        grossAmountMinor: '9007199254740993',
      }),
    ]);
  });

  it.each([order.id, parts.id, foreign.id, 'CMS_UNKNOWN'])(
    'refuses cursor %s identically without reading the page',
    async (cursor) => {
      const response = await request(app.getHttpServer()).get(path).query({ cursor }).expect(400);
      expect(response.body).toMatchObject({
        code: 'VALIDATION_FAILED',
        details: [{ path: 'cursor', message: INVALID_CURSOR_MESSAGE }],
      });
      expect(JSON.stringify(response.body)).not.toContain(cursor);
      expect(commission.findMany).not.toHaveBeenCalled();
    },
  );

  it('keeps filters and the order exclusion on cursor and subsequent page', async () => {
    const filters = { businessLine: 'PARTS', outcome: 'NO_ACTIVE_RULE' };
    const scope = { organizationId: shared.organizationId, ...filters, ...procurementScope };
    await request(app.getHttpServer()).get(path).query(filters).expect(200, { items: [] });
    await request(app.getHttpServer())
      .get(path)
      .query({ ...filters, cursor: parts.id })
      .expect(400);
    expect(commission.findFirst).toHaveBeenCalledWith({
      where: { ...scope, id: parts.id },
      select: { id: true, appliedAt: true },
    });
    await request(app.getHttpServer())
      .get(path)
      .query({ outcome: shared.outcome, cursor: shared.id })
      .expect(200, { items: [] });
    expect(commission.findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: {
          organizationId: shared.organizationId,
          ...procurementScope,
          outcome: shared.outcome,
          OR: expect.any(Array),
        },
      }),
    );
  });

  it('accepts order cursors with Parts enabled and still isolates the payee', async () => {
    env.RASTA_PROVINCE_PROFILE = profile(['parts']);
    const page = await request(app.getHttpServer())
      .get(path)
      .query({ cursor: parts.id })
      .expect(200);
    expect(page.body.items).toEqual([
      expect.objectContaining({ transactionId: order.transactionId, grossAmountMinor: '125000' }),
    ]);
    await request(app.getHttpServer()).get(path).query({ cursor: foreign.id }).expect(400);
  });

  it.each([['SUPPLIER'], ['AUDITOR', 'SYSTEM_ADMIN']])(
    'denies %s before querying',
    async (...denied) => {
      roles = denied;
      await request(app.getHttpServer()).get(path).expect(403);
      await request(app.getHttpServer()).get(`${path}/rules`).expect(403);
      expect(commissionRule.findMany).not.toHaveBeenCalled();
      expect(commission.findFirst).not.toHaveBeenCalled();
      expect(commission.findMany).not.toHaveBeenCalled();
    },
  );
});
