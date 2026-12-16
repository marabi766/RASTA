import { VersioningType, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { Logger } from '@rasta/logging';
import { AllExceptionsFilter, RolesGuard, runWithContext } from '@rasta/nest-common';
import type { NextFunction, Request, Response } from 'express';
import request from 'supertest';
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

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [SettlementController],
      providers: [
        SettlementService,
        RolesGuard,
        { provide: PrismaService, useValue: { client: { settlement } } },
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
    env.RASTA_PROVINCE_PROFILE = profile(['procurement', 'rfq']);
    roles = ['ORGANIZATION_ADMIN'];
    organizationId = 'payer';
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
    },
  );
});
