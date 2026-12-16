import { VersioningType, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { Logger } from '@rasta/logging';
import { AllExceptionsFilter, RolesGuard, runWithContext } from '@rasta/nest-common';
import type { NextFunction, Request, Response } from 'express';
import request from 'supertest';
import { PrismaService } from '../prisma/prisma.service';
import { INVALID_CURSOR_MESSAGE } from '../shared/cursor';
import type { CommissionRow } from '../shared/views';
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

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [CommissionController],
      providers: [
        CommissionService,
        RolesGuard,
        { provide: PrismaService, useValue: { client: { commission } } },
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
    env.RASTA_PROVINCE_PROFILE = profile(['procurement', 'rfq']);
    roles = ['ORGANIZATION_ADMIN'];
  });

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
      expect(commission.findFirst).not.toHaveBeenCalled();
      expect(commission.findMany).not.toHaveBeenCalled();
    },
  );
});
