import { VersioningType, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { Logger } from '@rasta/logging';
import { AllExceptionsFilter, RolesGuard, runWithContext } from '@rasta/nest-common';
import type { NextFunction, Request, Response } from 'express';
import request from 'supertest';
import { commissionRuleChangedPayloadV2, ECONOMIC_EVENTS } from '../events/events';
import { LedgerService } from '../ledger/ledger.service';
import { PrismaService } from '../prisma/prisma.service';
import { IdempotencyStore } from '../shared/idempotency';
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
const crossed = { ...parts, id: 'CMS_F', transactionId: 'TX_PARTS_RFQ' };
const reverse = {
  ...order,
  id: 'CMS_G',
  transactionId: 'TX_RFQ_PARTS',
  businessLine: 'PROCUREMENT',
};
const scopeFor = (lines: string[] = [], ...types: string[]) => {
  const line = { OR: [{ businessLine: null }, { businessLine: { in: lines } }] };
  return {
    AND: line,
    transaction: { transactionType: { in: ['WALLET_TOP_UP', ...types] }, ...line },
  };
};
const procurementScope = scopeFor(['PROCUREMENT'], 'PROCUREMENT_ORDER');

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

function matchesScope(
  row: Pick<CommissionRuleRow, 'organizationId' | 'businessLine' | 'transactionType'>,
  where: RuleWhere,
): boolean {
  for (const field of ['organizationId', 'businessLine', 'transactionType'] as const) {
    const condition = where[field];
    const value = row[field];
    if (condition === undefined) continue;
    if (condition !== null && typeof condition === 'object') {
      if (value === null || !condition.in.includes(value)) return false;
    } else if (condition !== value) return false;
  }
  if (where.AND && !matchesScope(row, where.AND)) return false;
  return !where.OR || where.OR.some((branch) => matchesScope(row, branch));
}

// All fixtures share appliedAt and are already in descending id order.
interface Query {
  where: {
    id?: string;
    organizationId?: string;
    transaction?: RuleWhere;
    AND?: RuleWhere;
    businessLine?: string;
    outcome?: string;
    OR?: [unknown, { id: { lt: string } }];
  };
  take?: number;
}

function visible({ where, take }: Query): CommissionRow[] {
  const fixtures = [
    [{ ...shared, id: 'CMS_I', transactionId: 'TX_LINK_ONLY' }, 'PROCUREMENT_ORDER', 'PARTS'],
    [{ ...parts, id: 'CMS_H', transactionId: 'TX_COPY_ONLY' }, 'PROCUREMENT_ORDER', null],
    [reverse, 'MARKETPLACE_ORDER'],
    [crossed, 'PROCUREMENT_ORDER'],
    [{ ...shared, id: 'CMS_E', transactionId: 'TX_LEGACY' }, 'LOGISTICS'],
    [foreign, 'PROCUREMENT_ORDER'],
    [parts, 'MARKETPLACE_ORDER'],
    [order, 'MARKETPLACE_ORDER'],
    [shared, 'PROCUREMENT_ORDER'],
  ] as const;
  return fixtures
    .filter(
      ([row, transactionType, businessLine = row.businessLine]) =>
        (!where.id || where.id === row.id) &&
        (!where.organizationId || where.organizationId === row.organizationId) &&
        (!where.businessLine || where.businessLine === row.businessLine) &&
        (!where.outcome || where.outcome === row.outcome) &&
        (!where.AND || matchesScope({ ...row, transactionType }, where.AND)) &&
        (!where.transaction ||
          matchesScope({ ...row, transactionType, businessLine }, where.transaction)) &&
        (!where.OR || row.id < where.OR[1].id.lt),
    )
    .map(([row]) => row)
    .slice(0, take);
}

describe('commission HTTP visibility', () => {
  let app: INestApplication;
  let roles: string[];
  let subject: string;
  let organizationId: string;
  const env = {
    RASTA_PROVINCE_PROFILE: undefined as string | undefined,
    ECONOMIC_IDEMPOTENCY_TTL_HOURS: 24,
  };
  type Key = { organizationId: string; endpoint: string; key: string };
  const index = (k: Key) => JSON.stringify([k.organizationId, k.endpoint, k.key]);
  const receipts = new Map<string, Key>();
  const idempotencyKey = {
    create: ({ data }: { data: Key }) => {
      if (receipts.has(index(data))) throw Object.assign(new Error('duplicate'), { code: 'P2002' });
      receipts.set(index(data), data);
    },
    findUnique: ({ where }: { where: { organizationId_endpoint_key: Key } }) =>
      receipts.get(index(where.organizationId_endpoint_key)),
    deleteMany: ({ where }: { where: Key }) => {
      expect(receipts.get(index(where))).toMatchObject(where);
      receipts.delete(index(where));
      return { count: 1 };
    },
  };
  // Only the mutation transaction can finish the receipt.
  const complete = jest.fn(({ where, data }: { where: Key; data: object }) => {
    const row = receipts.get(index(where));
    expect(row).toMatchObject(where);
    if (!row) throw new Error('Missing claim');
    Object.assign(row, data);
    return { count: 1 };
  });
  const claimTx = { $queryRaw: jest.fn(), idempotencyKey };
  const commission = {
    findFirst: jest.fn(async (query: Query) => visible(query)[0] ?? null),
    findMany: jest.fn(async (query: Query) => visible(query)),
  };
  const commissionRule = {
    create: jest.fn(async ({ data }: { data: CommissionRuleRow }) => ({
      ...data,
      updatedAt: shared.appliedAt,
    })),
    findUnique: jest.fn(),
    findUniqueOrThrow: jest.fn(),
    update: jest.fn(),
    findMany: jest.fn(async ({ where }: { where: RuleWhere }) =>
      rules.filter((row) => matchesScope(row, where)),
    ),
  };
  const tx = { idempotencyKey: { updateMany: complete }, commissionRule, $queryRaw: jest.fn() };
  const transaction = jest.fn((work: (client: typeof tx) => Promise<unknown>) => work(tx));
  const enqueue = jest.fn<Promise<void>, [unknown, { payload: unknown }]>();

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [CommissionController],
      providers: [
        CommissionService,
        IdempotencyStore,
        RolesGuard,
        {
          provide: PrismaService,
          useValue: {
            client: {
              commission,
              commissionRule,
              idempotencyKey,
              $transaction: (work: (client: typeof claimTx) => Promise<unknown>) => work(claimTx),
            },
            transaction,
          },
        },
        { provide: LedgerService, useValue: { enqueue } },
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
          subject,
          issuer: 'synthetic',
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
    receipts.clear();
    complete.mockClear();
    commissionRule.findUnique.mockReset();
    subject = 'subject-1';
    organizationId = shared.organizationId;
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

  describe('rule writes', () => {
    const tenant = 'ORG-SAMPLE';
    const partsOnly = profile(['parts']);
    const rfq = profile(['procurement', 'rfq']);
    const both = profile(['parts', 'procurement', 'rfq']);
    const partsWide = rule('parts-wide', 'PARTS', null, null);
    const partsOwn = rule('parts-own', 'PARTS', 'MARKETPLACE_ORDER', tenant);
    const rfqWide = rule('rfq-wide', 'PROCUREMENT', null, null);
    const rfqOwn = rule('rfq-own', 'PROCUREMENT', 'PROCUREMENT_ORDER', tenant);
    const mixed = rule('mixed', 'PARTS', 'PROCUREMENT_ORDER', null);
    const denied = [
      { selection: partsOnly, row: rfqOwn },
      { selection: partsOnly, row: rule('platform', 'PROCUREMENT', 'PROCUREMENT_ORDER', null) },
      { selection: partsOnly, row: rfqWide },
      { selection: profile(['procurement']), row: rfqWide },
      { selection: profile(['parts', 'procurement']), row: mixed },
      { selection: partsOnly, row: rule('line', 'PROCUREMENT', 'MARKETPLACE_ORDER', tenant) },
      { selection: rfq, row: partsOwn },
      { selection: undefined, row: partsWide },
      { selection: profile(['rfq']), row: rfqOwn },
    ];
    const enabled = [
      { selection: partsOnly, row: partsWide },
      { selection: partsOnly, row: partsOwn },
      { selection: rfq, row: rfqWide },
      { selection: rfq, row: rfqOwn },
      { selection: both, row: mixed },
      { selection: profile(['insurance']), row: rule('insurance', 'INSURANCE', null, tenant) },
    ];

    beforeEach(() => {
      roles = ['SYSTEM_ADMIN'];
      tx.$queryRaw.mockReset().mockResolvedValue([{ at: shared.appliedAt }]);
      transaction.mockClear();
      commissionRule.create.mockClear();
      commissionRule.findUniqueOrThrow.mockReset();
      commissionRule.update.mockReset();
      enqueue.mockReset();
    });

    const key = 'commission-write';
    function create(row: CommissionRuleRow): request.Test {
      return request(app.getHttpServer())
        .post(`${path}/rules`)
        .set('Idempotency-Key', key)
        .send({
          organizationId: row.organizationId ?? undefined,
          businessLine: row.businessLine ?? undefined,
          transactionType: row.transactionType ?? undefined,
          rateBasisPoints: row.rateBasisPoints,
          maxAmountMinor: row.maxAmountMinor?.toString(),
          status: 'ACTIVE',
        });
    }

    function edit(row: CommissionRuleRow, body: object = { label: 'نمونه' }): request.Test {
      const { organizationId, businessLine, transactionType } = row;
      tx.$queryRaw.mockResolvedValueOnce([{ organizationId, businessLine, transactionType }]);
      commissionRule.findUniqueOrThrow.mockResolvedValue(row);
      commissionRule.update.mockImplementation(
        async ({ data }: { data: Partial<CommissionRuleRow> }) => ({
          ...row,
          ...data,
          updatedAt: shared.appliedAt,
        }),
      );
      return request(app.getHttpServer())
        .patch(`${path}/rules/${row.id}`)
        .set('Idempotency-Key', key)
        .send(body);
    }

    function expectNoChanges(): void {
      expect(commissionRule.create).not.toHaveBeenCalled();
      expect(commissionRule.update).not.toHaveBeenCalled();
      expect(enqueue).not.toHaveBeenCalled();
    }

    function expectChange(row: CommissionRuleRow, change: 'CREATED' | 'UPDATED'): void {
      expect(enqueue).toHaveBeenCalledTimes(1);
      expect(enqueue).toHaveBeenCalledWith(
        tx,
        expect.objectContaining({
          eventName: ECONOMIC_EVENTS.COMMISSION_RULE_CHANGED,
          organizationId: row.organizationId ?? shared.organizationId,
        }),
      );
      const payload = commissionRuleChangedPayloadV2.parse(enqueue.mock.calls[0]?.[1].payload);
      expect(payload).toMatchObject({
        change,
        changedBy: 'USR_READER',
        before: change === 'CREATED' ? null : { label: null },
        after: {
          organizationId: row.organizationId,
          businessLine: row.businessLine,
          transactionType: row.transactionType,
          maxAmountMinor: '9007199254740993',
          label: change === 'CREATED' ? null : 'نمونه',
        },
      });
    }

    async function raceRetry(
      command: request.Test,
      retry: () => request.Test,
    ): Promise<request.Response> {
      let release!: () => void;
      let started!: () => void;
      const blocked = new Promise<void>((resolve) => {
        release = resolve;
      });
      const pending = new Promise<void>((resolve) => {
        started = resolve;
      });
      enqueue.mockImplementationOnce(async () => {
        started();
        await blocked;
      });
      const first = command.then((response) => response);
      try {
        await Promise.race([pending, first]);
        await retry()
          .expect(409)
          .expect('Retry-After', /[0-9]+/);
      } finally {
        release();
      }
      return first;
    }

    it('returns one receipt and publishes one event for concurrent keyed creates', async () => {
      env.RASTA_PROVINCE_PROFILE = partsOnly;
      const post = (row = partsOwn) => create(row).set('Idempotency-Key', 'create-1');
      const { body } = await raceRetry(post().expect(201), post);
      expect(body.maxAmountMinor).toBe('9007199254740993');
      expect(body).not.toHaveProperty('actor');
      commissionRule.findUnique.mockResolvedValue({ ...partsOwn, id: body.id });
      await post().expect(201, body);
      await post({ ...partsOwn, rateBasisPoints: 126 }).expect(409);
      subject = 'admin-two';
      await post().expect(409);
      subject = 'subject-1';
      env.RASTA_PROVINCE_PROFILE = rfq;
      await post().expect(403);
      expect(commissionRule.create).toHaveBeenCalledTimes(1);
      expectChange(partsOwn, 'CREATED');
    });

    it('publishes one update for concurrent edits and blocks replay when only the type is disabled', async () => {
      env.RASTA_PROVINCE_PROFILE = both;
      const key = 'mixed-edit';
      const retry = () =>
        request(app.getHttpServer())
          .patch(path + '/rules/' + mixed.id)
          .set('Idempotency-Key', key)
          .send({ label: 'نمونه' });
      const first = await raceRetry(edit(mixed).set('Idempotency-Key', key).expect(200), retry);
      commissionRule.findUnique.mockResolvedValue(mixed);
      await retry().expect(200, first.body);
      env.RASTA_PROVINCE_PROFILE = profile(['parts', 'procurement']);
      await retry().expect(403);
      expect(commissionRule.update).toHaveBeenCalledTimes(1);
      expectChange(mixed, 'UPDATED');
    });

    it('replays a withdrawal after reinstatement without ending the active rate', async () => {
      env.RASTA_PROVINCE_PROFILE = partsOnly;
      const future = { ...partsOwn, validFrom: new Date('2027-01-01T00:00:00Z') };
      const withdrawal = { status: 'INACTIVE' };
      const key = 'withdraw-1';
      const first = await edit(future, withdrawal).set('Idempotency-Key', key).expect(200);
      expect(first.body.status).toBe('INACTIVE');
      const restored = await edit({ ...future, ...withdrawal }, { status: 'ACTIVE' })
        .set('Idempotency-Key', 'restore-1')
        .expect(200);
      expect(restored.body.status).toBe('ACTIVE');
      commissionRule.findUnique.mockResolvedValue(future);
      const retry = (id = future.id, body: object = withdrawal) =>
        request(app.getHttpServer())
          .patch(path + '/rules/' + id)
          .set('Idempotency-Key', key)
          .send(body);
      await retry().expect(200, first.body);
      expect(commissionRule.findUnique).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: future.id, organizationId: tenant } }),
      );
      await retry('other-rule').expect(409);
      await retry(future.id, { status: 'ACTIVE' }).expect(409);
      subject = 'admin-two';
      await retry().expect(409);
      subject = 'subject-1';
      roles = ['SYSTEM_ADMIN', 'AUDITOR'];
      await retry().expect(403);
      roles = ['SYSTEM_ADMIN'];
      env.RASTA_PROVINCE_PROFILE = rfq;
      await retry().expect(403);
      expect(commissionRule.update).toHaveBeenCalledTimes(2);
      expect(enqueue).toHaveBeenCalledTimes(2);
    });

    it('isolates keys by requesting tenant and refuses damaged receipts', async () => {
      const post = () => create(rfqWide).set('Idempotency-Key', 'create-2');
      const { body } = await post().expect(201);
      commissionRule.findUnique.mockResolvedValue(rfqWide);
      const [record] = receipts.values();
      if (!record) throw new Error('Missing receipt');
      Object.assign(record, {
        responseBody: { actor: 'USR_READER', rule: { ...body, rateBasisPoints: 999 } },
      });
      await post().expect(500);
      organizationId = 'another-tenant';
      const other = await post().expect(201);
      expect(other.body.id).not.toBe(body.id);
      expect(enqueue).toHaveBeenCalledTimes(2);
    });

    it('rejects invalid keys and releases a disabled command without effects', async () => {
      for (const key of ['short', 'x'.repeat(129)])
        await create(partsOwn).set('Idempotency-Key', key).expect(400);
      await create(partsOwn).set('Idempotency-Key', 'disabled-1').expect(403);
      expect(receipts.size).toBe(0);
      expectNoChanges();
    });

    it('requires a valid key on both writes', async () => {
      await create(rfqOwn).unset('Idempotency-Key').expect(400);
      await edit(rfqOwn).set('Idempotency-Key', 'short').expect(400);
      expectNoChanges();
    });

    it('admits one concurrent create and binds replay to principal, scope and terms', async () => {
      commissionRule.findUnique.mockResolvedValue(rfqOwn);
      const responses = await Promise.all([create(rfqOwn), create(rfqOwn)]);
      const first = responses.find((r) => r.status === 201);
      expect(first?.body).toMatchObject({ maxAmountMinor: '9007199254740993' });
      expect(first?.body).not.toHaveProperty('actor');
      for (const r of responses) {
        if (r.status === 409) expect(r.headers['retry-after']).toBeDefined();
        else expect(r.body).toEqual(first?.body);
      }
      await create(rfqOwn).expect(201, first?.body);
      commissionRule.findUnique.mockResolvedValueOnce(null);
      await create(rfqOwn).expect(403);
      await create({ ...rfqOwn, rateBasisPoints: 126 }).expect(409);
      await create({ ...rfqOwn, organizationId: null }).expect(409);
      subject = 'different';
      await create(rfqOwn).expect(409);
      subject = 'subject-1';
      env.RASTA_PROVINCE_PROFILE = partsOnly;
      await create(rfqOwn).expect(403);
      env.RASTA_PROVINCE_PROFILE = rfq;
      roles = ['SYSTEM_ADMIN', 'AUDITOR'];
      await create(rfqOwn).expect(403);
      expect(commissionRule.create).toHaveBeenCalledTimes(1);
      expect(complete).toHaveBeenCalledTimes(1);
      expectChange(rfqOwn, 'CREATED');
    });

    it('isolates identical command keys by acting tenant', async () => {
      const first = await create(rfqWide).expect(201);
      organizationId = 'ORG-SECOND';
      const second = await create({ ...rfqOwn, organizationId }).expect(201);
      expect(second.body.organizationId).toBe(organizationId);
      expect(second.body.id).not.toBe(first.body.id);
      expect(receipts.size).toBe(2);
    });

    it('rejects altered terms in a stored response without a second effect', async () => {
      const first = await create(rfqOwn).expect(201);
      commissionRule.findUnique.mockResolvedValue(rfqOwn);
      const [row] = receipts.values();
      if (!row) throw new Error('Missing receipt');
      Object.assign(row, {
        responseBody: { actor: 'USR_READER', rule: { ...first.body, rateBasisPoints: 999 } },
      });
      await create(rfqOwn).expect(500);
      expectChange(rfqOwn, 'CREATED');
    });

    it('replays the withdrawal after reinstatement without touching the live rule', async () => {
      await create(rfqWide).expect(201); // Same key, different operation.
      let live = { ...rfqOwn, validFrom: new Date(shared.appliedAt.getTime() + 60000) };
      commissionRule.findUnique.mockImplementation(async () => live);
      commissionRule.findUniqueOrThrow.mockImplementation(async () => live);
      commissionRule.update.mockImplementation(
        async ({ data }: { data: Partial<CommissionRuleRow> }) => {
          live = { ...live, ...data };
          return { ...live, updatedAt: shared.appliedAt };
        },
      );
      const patch = (status: string, command = key, id = live.id) =>
        request(app.getHttpServer())
          .patch(`${path}/rules/${id}`)
          .set('Idempotency-Key', command)
          .send({ status });
      tx.$queryRaw.mockResolvedValueOnce([live]);
      const first = await patch('INACTIVE').expect(200);
      expect(first.body.status).toBe('INACTIVE');
      tx.$queryRaw.mockResolvedValueOnce([live]);
      await patch('ACTIVE', 'reinstate').expect(200);
      await patch('INACTIVE').expect(200, first.body);
      await patch('ACTIVE').expect(409);
      await patch('INACTIVE', key, rfqWide.id).expect(409);
      env.RASTA_PROVINCE_PROFILE = partsOnly;
      await patch('INACTIVE').expect(403);
      roles = ['ORGANIZATION_ADMIN'];
      env.RASTA_PROVINCE_PROFILE = rfq;
      await patch('INACTIVE').expect(403);
      expect(live.status).toBe('ACTIVE');
      expect(commissionRule.update).toHaveBeenCalledTimes(2);
      expect(complete).toHaveBeenCalledTimes(3);
      expect(
        enqueue.mock.calls.map(
          ([, event]) => commissionRuleChangedPayloadV2.parse(event.payload).after.status,
        ),
      ).toEqual(['ACTIVE', 'INACTIVE', 'ACTIVE']);
    });

    it('requires a business line for new rules even when the legacy type is enabled', async () => {
      env.RASTA_PROVINCE_PROFILE = partsOnly;
      await create(rule('legacy', null, 'MARKETPLACE_ORDER', tenant)).expect(400);
      expect(transaction).not.toHaveBeenCalled();
      expectNoChanges();
    });

    it.each(denied)(
      'rejects new $row.id under $selection before locking',
      async ({ selection, row }) => {
        env.RASTA_PROVINCE_PROFILE = selection;
        await create(row).expect(403);
        expect(transaction).not.toHaveBeenCalled();
        expectNoChanges();
      },
    );

    it.each([
      ...denied,
      { selection: partsOnly, row: rule('legacy', null, 'PROCUREMENT_ORDER', null) },
      { selection: both, row: rule('wallet', null, 'WALLET_TOP_UP', tenant) },
      { selection: both, row: rule('empty', null, null, tenant) },
    ])(
      'rejects locked $row.id under $selection before reading terms',
      async ({ selection, row }) => {
        env.RASTA_PROVINCE_PROFILE = selection;
        await edit(row).expect(403);
        expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
        expect(commissionRule.findUniqueOrThrow).not.toHaveBeenCalled();
        expectNoChanges();
      },
    );

    it.each(enabled)('creates enabled $row.id under $selection', async ({ selection, row }) => {
      env.RASTA_PROVINCE_PROFILE = selection;
      await create(row).expect(201);
      expect(commissionRule.create).toHaveBeenCalledTimes(1);
      expectChange(row, 'CREATED');
    });

    it.each([
      ...enabled,
      { selection: partsOnly, row: rule('legacy', null, 'MARKETPLACE_ORDER', tenant) },
      { selection: rfq, row: rule('legacy', null, 'PROCUREMENT_ORDER', null) },
    ])('edits enabled $row.id under $selection', async ({ selection, row }) => {
      env.RASTA_PROVINCE_PROFILE = selection;
      await edit(row).expect(200);
      expect(commissionRule.update).toHaveBeenCalledTimes(1);
      expectChange(row, 'UPDATED');
    });

    it.each([['ORGANIZATION_ADMIN'], ['UNION_ADMIN'], ['SYSTEM_ADMIN', 'AUDITOR']])(
      'denies %s before accessing a tenant rule',
      async (...deniedRoles) => {
        roles = deniedRoles;
        await create(rfqOwn).expect(403);
        await edit(rfqOwn).expect(403);
        expect(transaction).not.toHaveBeenCalled();
        expectNoChanges();
      },
    );
  });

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

  it.each([order.id, parts.id, crossed.id, 'CMS_H', 'CMS_I', foreign.id, 'CMS_UNKNOWN'])(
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

  it('excludes a disabled procurement line even on an enabled marketplace order', async () => {
    env.RASTA_PROVINCE_PROFILE = profile(['parts']);
    const filter = { businessLine: reverse.businessLine };
    await request(app.getHttpServer()).get(path).query(filter).expect(200, { items: [] });
    await request(app.getHttpServer()).get(path).query({ cursor: reverse.id }).expect(400);
  });

  it('allows crossed history when both dimensions are enabled', async () => {
    env.RASTA_PROVINCE_PROFILE = profile(['parts', 'procurement', 'rfq']);
    const response = await request(app.getHttpServer())
      .get(path)
      .query({ businessLine: 'PARTS', cursor: crossed.id })
      .expect(200);
    expect(response.body.items).toEqual([
      expect.objectContaining({ transactionId: parts.transactionId }),
    ]);
  });

  it('keeps filters and the line exclusion on cursor and subsequent page', async () => {
    const filters = { businessLine: 'PARTS', outcome: 'NO_ACTIVE_RULE' };
    const scope = { organizationId: shared.organizationId, ...filters, ...procurementScope };
    await request(app.getHttpServer()).get(path).query(filters).expect(200, { items: [] });
    await request(app.getHttpServer())
      .get(path)
      .query({ ...filters, cursor: crossed.id })
      .expect(400);
    expect(commission.findFirst).toHaveBeenCalledWith({
      where: { ...scope, id: crossed.id },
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
