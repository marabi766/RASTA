import 'reflect-metadata';
import { VersioningType, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import {
  AllExceptionsFilter,
  EXCEPTION_FILTER_LOGGER,
  runWithContext,
  type RequestContext,
} from '@rasta/nest-common';
import request from 'supertest';
import { ProcurementAccess } from '../access/access';
import { DEFAULT_MAX_LIVE_DEMANDS, loadProcurementEnv } from '../config/env';
import type { AggregationSetting, DemandAggregation, DemandRequest } from '../generated/prisma';
import { demandIdsDigest } from '../events/events';
import { EventPublisher } from '../events/publisher';
import { PrismaService, type ExtendedPrismaClient } from '../prisma/prisma.service';
import { DatabaseClock } from '../shared/clock';
import { ResumableSha256 } from '../shared/resumable-sha256';
import { ENV } from '../tokens';
import { AggregationSettingController } from '../setting/setting.controller';
import { AggregationSettingRepository } from '../setting/setting.repository';
import { AggregationSettingService } from '../setting/setting.service';
import { completedTargetToken, hashRequest, IdempotencyStore } from '../shared/idempotency';
import {
  AggregationController,
  CANCEL_AGGREGATION_ENDPOINT,
  DemandController,
  SUBMIT_DEMAND_ENDPOINT,
  WITHDRAW_DEMAND_ENDPOINT,
} from './demand.controller';
import { DemandRepository } from './demand.repository';
import { DemandService } from './demand.service';
import { aggregationViewSchema, MAX_QUANTITY } from './dto';
import { toAggregationView, toDemandView } from './views';
import { WindowEnd } from './window-end';

const buyer: RequestContext = {
  requestId: 'req-1',
  correlationId: 'corr-1',
  startedAt: 0,
  authType: 'USER',
  roles: ['PROCUREMENT_USER'],
  organizationId: 'ORG-A',
  organizationIds: ['ORG-A'],
  userId: 'USR_1',
  subject: 'user-1',
  platformUserId: true,
};

// The same stored window predates every profile below. Reads must leave its link intact.
const issued = Object.freeze({
  id: 'AGG_1',
  organizationId: 'ORG-A',
  productId: 'PRD_1',
  status: 'RFQ_ISSUED',
  openedAt: new Date('2026-01-01T00:00:00Z'),
  closesAt: new Date('2026-01-02T00:00:00Z'),
  closedAt: new Date('2026-01-02T00:00:00Z'),
  totalQuantity: 12n,
  demandCount: 2,
  extensionCount: 0,
  windowHours: 24,
  minQuantity: 10,
  shortfallPolicy: 'EXTEND',
  settingVersion: 1,
  cancelledAt: null,
  cancelReason: null,
  rfqId: 'RFQ_prior',
  version: 4,
});
const enabled = JSON.stringify({ provinceId: 'test', modules: ['procurement', 'rfq'] });
const procurementOnly = JSON.stringify({ provinceId: 'test', modules: ['procurement'] });
const mixed = JSON.stringify({ provinceId: 'test', modules: ['procurement', 'rfq', 'rewards'] });
const path = '/v1/aggregations';

const requests = '/v1/demand-requests';
const authorization = 'Bearer synthetic-buyer-credential';
const receiptTag = expect.stringMatching(/^[0-9a-f]{64}$/);
const settings = '/v1/aggregation-settings';
const submit = {
  productId: 'PRD_01JABCDEFGHJKMNPQRSTVWXYZ3',
  quantity: 1,
  note: 'buyer private note',
};
const reason = { expectedVersion: 1, reason: 'test reason' };
const setting = {
  windowHours: 1,
  minQuantity: 10,
  shortfallPolicy: 'REFER',
  expectedCurrentVersion: null,
};
const recordedSetting: AggregationSetting = {
  organizationId: buyer.organizationId!,
  version: 1,
  windowHours: setting.windowHours,
  minQuantity: setting.minQuantity,
  shortfallPolicy: setting.shortfallPolicy,
  recordedBy: buyer.userId!,
  recordedAt: new Date('2026-01-01T10:00:00Z'),
  correlationId: 'test-setting-correlation',
};
const settingView = {
  settingVersion: recordedSetting.version,
  windowHours: setting.windowHours,
  minQuantity: setting.minQuantity,
  shortfallPolicy: setting.shortfallPolicy,
  recordedAt: recordedSetting.recordedAt.toISOString(),
};
const demand: DemandRequest = {
  ...submit,
  id: 'DMD_01JABCDEFGHJKMNPQRSTVWXYZ3',
  organizationId: issued.organizationId,
  aggregationId: issued.id,
  submittedAt: issued.openedAt,
  status: 'SUBMITTED',
  version: 1,
  submittedBy: buyer.userId!,
  submittedCorrelationId: buyer.correlationId,
  createdAt: issued.openedAt,
  updatedAt: issued.openedAt,
  closedAt: null,
  withdrawnBy: null,
  withdrawnAt: null,
  withdrawReason: null,
};

const withdrawn: DemandRequest = {
  ...demand,
  status: 'WITHDRAWN',
  withdrawnAt: new Date('2026-01-01T10:00:00Z'),
  updatedAt: new Date('2026-01-01T10:00:00Z'),
  withdrawnBy: buyer.userId!,
  withdrawReason: reason.reason,
  version: reason.expectedVersion + 1,
};
const cancel = { ...reason, expectedVersion: issued.version - 1 };
const cancelled = {
  ...issued,
  status: 'CANCELLED',
  rfqId: null,
  cancelledAt: new Date('2026-01-03T00:00:00Z'),
  cancelledBy: buyer.userId,
  cancelReason: cancel.reason,
} as DemandAggregation;
const invalidCancellationTimelines = [
  { openedAt: issued.closesAt },
  { closedAt: new Date(issued.closesAt.getTime() - 1) },
  { closedAt: new Date(cancelled.cancelledAt!.getTime() + 1) },
];

async function startApp(
  profile: string | undefined,
  context: RequestContext,
  options: { grants?: Record<string, string>; store?: IdempotencyStore } = {},
): Promise<INestApplication> {
  const env = loadProcurementEnv({
    ...options.grants,
    KAFKA_BROKERS: 'localhost:9092',
    OIDC_ISSUER_URL: 'http://localhost:8080/realms/rasta',
    OIDC_JWKS_URI: 'http://localhost:8080/realms/rasta/protocol/openid-connect/certs',
    OIDC_AUDIENCE: 'rasta-api',
    INTERNAL_TOKEN_SECRET: ['only', 'this', 'spec', 'reads', 'it'].join('-').padEnd(40, '-'),
    DATABASE_URL: 'postgresql://u:p@localhost:5433/rasta_procurement?schema=public',
    RASTA_PROVINCE_PROFILE: profile,
  });
  const module = await Test.createTestingModule({
    controllers: [AggregationController, DemandController, AggregationSettingController],
    providers: [
      DemandService,
      ProcurementAccess,
      { provide: PrismaService, useValue: {} },
      { provide: DatabaseClock, useValue: {} },
      { provide: EventPublisher, useValue: {} },
      { provide: WindowEnd, useValue: { end: jest.fn() } },
      AggregationSettingService,
      {
        provide: AggregationSettingRepository,
        useValue: {
          current: jest.fn(),
          byVersion: jest.fn().mockResolvedValue(recordedSetting),
          record: jest.fn(),
        },
      },
      {
        provide: IdempotencyStore,
        useValue: options.store ?? {
          execute: jest.fn(
            async (
              _endpoint: string,
              _key: string,
              _dto: unknown,
              _status: number,
              _work: unknown,
              replay: { project(stored: unknown, targetId: string): Promise<unknown> },
            ) => ({
              result: await replay.project(toDemandView(demand), demand.id),
              executed: false,
            }),
          ),
        },
      },
      AllExceptionsFilter,
      {
        provide: EXCEPTION_FILTER_LOGGER,
        useValue: { debug: jest.fn(), warn: jest.fn(), error: jest.fn() },
      },
      { provide: ENV, useValue: env },
      {
        provide: DemandRepository,
        useValue: {
          findDemand: jest.fn().mockResolvedValue(demand),
          listDemands: jest.fn().mockResolvedValue([demand]),
          findAggregation: jest.fn().mockResolvedValue(issued),
          listAggregations: jest
            .fn()
            .mockResolvedValue([issued, { ...issued, id: 'AGG_0', rfqId: 'RFQ_0' }]),
        },
      },
    ],
  })
    .useMocker(() => ({}))
    .compile();
  const app = module.createNestApplication({ logger: false });
  app.enableVersioning({ type: VersioningType.URI });
  app.useGlobalFilters(module.get(AllExceptionsFilter));
  app.use((_req: unknown, _res: unknown, next: () => void) => runWithContext(context, next));
  return app.init();
}

it('pages only contributions, checking the window and withdrawal even on lookahead', async () => {
  const app = await startApp(enabled, buyer);
  try {
    const api = request(app.getHttpServer());
    const repo = jest.mocked(app.get(DemandRepository));
    const query = { aggregationId: demand.aggregationId, limit: 1 };
    const older = { ...demand, id: 'DMD_01JABCDEFGHJKMNPQRSTVWXYZ2' };
    for (const aggregationId of ['bad/id', '', [query.aggregationId, 'AGG_2']]) {
      await api.get(requests).query({ aggregationId }).expect(400);
    }
    expect(repo.listDemands).not.toHaveBeenCalled();
    repo.listDemands.mockResolvedValueOnce([demand, older]).mockResolvedValueOnce([older]);
    const first = await api.get(requests).query(query).expect(200);
    expect(first.body).toEqual({
      items: [expect.objectContaining({ id: demand.id })],
      nextCursor: demand.id,
    });
    const next = { ...query, cursor: first.body.nextCursor, status: 'SUBMITTED' };
    const last = await api.get(requests).query(next).expect(200);
    expect(last.body).toEqual({
      items: [expect.objectContaining({ id: older.id })],
      nextCursor: null,
    });
    expect(repo.listDemands).toHaveBeenNthCalledWith(1, query);
    expect(repo.listDemands).toHaveBeenNthCalledWith(2, next);
    for (const invalid of [
      { ...older, aggregationId: 'AGG_2' },
      { ...withdrawn, id: older.id },
      { ...older, withdrawReason: reason.reason },
    ]) {
      repo.listDemands.mockResolvedValueOnce([demand, invalid]);
      const rejected = await api.get(requests).query(query).expect(500);
      expect(rejected.body).not.toHaveProperty('items');
      expect(rejected.text).not.toContain(reason.reason);
    }
    repo.listDemands.mockResolvedValueOnce([demand, { ...older, organizationId: 'ORG-B' }]);
    await api.get(requests).query(query).expect(404);
  } finally {
    await app.close();
  }
});

it.each([
  { url: requests, resource: 'DemandRequest', first: demand },
  { url: path, resource: 'DemandAggregation', first: cancelled },
])('checks the lookahead row before returning a page of $url', async ({ url, resource, first }) => {
  const app = await startApp(enabled, buyer);
  try {
    const api = request(app.getHttpServer());
    const repo = jest.mocked(app.get(DemandRepository));
    const page = (organizationId: string): request.Test => {
      repo.listDemands.mockResolvedValue([
        demand,
        {
          ...demand,
          id: 'DMD_01JABCDEFGHJKMNPQRSTVWXYZ2',
          organizationId,
        },
      ]);
      repo.listAggregations.mockResolvedValue([
        cancelled,
        { ...cancelled, id: 'AGG_0', organizationId },
      ]);
      return api.get(url).query({ limit: 1 });
    };

    const rejected = await page('ORG-B').expect(404);
    expect(rejected.body).toStrictEqual({
      code: 'NOT_FOUND',
      message: `${resource} not found`,
      correlationId: buyer.correlationId,
      timestamp: expect.any(String),
    });

    const valid = await page(first.organizationId).expect(200);
    expect(valid.body).toStrictEqual({
      items: [expect.objectContaining({ id: first.id })],
      nextCursor: first.id,
    });
  } finally {
    await app.close();
  }
});

describe.each([
  { url: requests, prefix: 'DMD_', status: demand.status },
  { url: path, prefix: 'AGG_', status: issued.status },
])('buyer pagination on $url', ({ url, prefix, status }) => {
  const filter = { cursor: prefix + '5', status, limit: 2 };
  const newest = prefix + '4';
  const second = prefix + '3';
  const extra = prefix + '2';
  const oldest = prefix + '1';

  function mockPage(
    repo: jest.Mocked<DemandRepository>,
    ids: string[],
    wrongStatusAt?: number,
  ): void {
    if (url === requests) {
      repo.listDemands.mockResolvedValueOnce(
        ids.map((id, index) => ({ ...(index === wrongStatusAt ? withdrawn : demand), id })),
      );
    } else {
      repo.listAggregations.mockResolvedValueOnce(
        ids.map((id, index) => ({
          ...(index === wrongStatusAt ? cancelled : issued),
          id,
        })) as DemandAggregation[],
      );
    }
  }

  it.each([
    { fault: 'duplicate visible ID', ids: [newest, newest] },
    { fault: 'duplicate lookahead', ids: [newest, second, second] },
    { fault: 'ascending visible IDs', ids: [second, newest] },
    { fault: 'ascending lookahead', ids: [newest, extra, second] },
    { fault: 'cursor equality', ids: [filter.cursor, newest] },
    { fault: 'ID above cursor', ids: [prefix + '6', newest] },
    { fault: 'blank lookahead ID', ids: [newest, second, ' '] },
    { fault: 'wrong visible status', ids: [newest, second], wrongStatusAt: 1 },
    { fault: 'wrong lookahead status', ids: [newest, second, extra], wrongStatusAt: 2 },
    { fault: 'oversized result', ids: [newest, second, extra, oldest] },
  ])('withholds the entire page for $fault', async ({ ids, wrongStatusAt }) => {
    const app = await startApp(enabled, buyer);
    try {
      mockPage(jest.mocked(app.get(DemandRepository)), ids, wrongStatusAt);
      const response = await request(app.getHttpServer()).get(url).query(filter).expect(500);
      expect(response.body).toStrictEqual({
        code: 'INTERNAL_ERROR',
        message: 'An unexpected error occurred',
        correlationId: buyer.correlationId,
        timestamp: expect.any(String),
      });
    } finally {
      await app.close();
    }
  });

  it('resumes after the last visible ID and ends on an exact-size page', async () => {
    const app = await startApp(enabled, buyer);
    try {
      const api = request(app.getHttpServer());
      const repo = jest.mocked(app.get(DemandRepository));
      const list = url === requests ? repo.listDemands : repo.listAggregations;
      mockPage(repo, [newest, second, extra]);
      const first = await api.get(url).query(filter).expect(200);
      expect(list).toHaveBeenLastCalledWith(filter);
      expect(first.body).toStrictEqual({
        items: [expect.objectContaining({ id: newest }), expect.objectContaining({ id: second })],
        nextCursor: second,
      });

      mockPage(repo, [extra, oldest]);
      const next = { ...filter, cursor: first.body.nextCursor };
      const last = await api.get(url).query(next).expect(200);
      expect(list).toHaveBeenLastCalledWith(next);
      expect(last.body).toStrictEqual({
        items: [expect.objectContaining({ id: extra }), expect.objectContaining({ id: oldest })],
        nextCursor: null,
      });
    } finally {
      await app.close();
    }
  });
});

it.each([
  { windowHours: 1, settingVersion: 1 },
  { windowHours: 8760, settingVersion: 2 },
  { windowHours: 168, settingVersion: null },
])('accepts a bounded setting snapshot %j', (setting) => {
  const view = toAggregationView(cancelled, undefined);
  expect(
    aggregationViewSchema.parse({ ...view, setting: { ...view.setting, ...setting } }),
  ).toMatchObject({ setting });
});

it.each([{ windowHours: 0 }, { windowHours: 8761 }, { settingVersion: 0 }, { settingVersion: -1 }])(
  'withholds detail and the entire list for a malformed stored snapshot %j',
  async (patch) => {
    const app = await startApp(enabled, buyer);
    try {
      const api = request(app.getHttpServer());
      const repo = jest.mocked(app.get(DemandRepository));
      const invalid = { ...cancelled, ...patch };
      repo.findAggregation.mockResolvedValue(invalid);
      repo.listAggregations.mockResolvedValue([{ ...cancelled, id: 'AGG_2' }, invalid]);
      for (const url of [path, `${path}/${invalid.id}`]) {
        const response = await api.get(url).expect(500);
        expect(response.body.code).toBe('INTERNAL_ERROR');
        expect(response.text).not.toContain(cancel.reason);
        expect(response.text).not.toContain(issued.productId);
      }
    } finally {
      await app.close();
    }
  },
);

it.each([
  { name: 'enabled', profile: enabled, expected: issued.rfqId },
  { name: 'enabled alongside rewards', profile: mixed, expected: issued.rfqId },
  {
    name: 'rewards without RFQ',
    profile: '{"provinceId":"test","modules":["procurement","rewards"]}',
    expected: null,
  },
  { name: 'procurement only', profile: procurementOnly, expected: null },
])(
  'projects an already issued window on list and detail with profile $name',
  async ({ profile, expected }) => {
    const app = await startApp(profile, buyer);
    try {
      const api = request(app.getHttpServer());
      const override = expected ? procurementOnly : enabled;
      const list = await api
        .get(path)
        .query({ status: issued.status, limit: 1 })
        .set('X-Rasta-Province-Profile', override)
        .expect(200);
      const detail = await api
        .get(`${path}/${issued.id}`)
        .set('X-Rasta-Province-Profile', override)
        .expect(200);
      const view = aggregationViewSchema.parse(detail.body);
      expect(view).toMatchObject({
        id: issued.id,
        organizationId: issued.organizationId,
        version: issued.version,
        status: issued.status,
        rfqId: expected,
        totalQuantity: 12,
        demandCount: issued.demandCount,
      });
      expect(list.body).toEqual({ items: [view], nextCursor: issued.id });
      if (expected === null) {
        expect(list.text).not.toContain(issued.rfqId);
        expect(detail.text).not.toContain(issued.rfqId);
      }
    } finally {
      await app.close();
    }
  },
);

it('withholds a different same-tenant aggregation and serves only the requested buyer detail', async () => {
  const app = await startApp(enabled, buyer);
  try {
    const api = request(app.getHttpServer());
    const url = `${path}/AGG_2`;
    const repo = jest.mocked(app.get(DemandRepository));

    // The repository fixture returns AGG_1 for every lookup.
    const mismatch = await api.get(url).expect(404);
    expect(repo.findAggregation).toHaveBeenCalledWith('AGG_2');
    repo.findAggregation.mockResolvedValueOnce(null);
    const missing = await api.get(url).expect(404);
    for (const response of [mismatch, missing]) {
      expect(response.body).toStrictEqual({
        code: 'NOT_FOUND',
        message: 'DemandAggregation not found',
        correlationId: buyer.correlationId,
        timestamp: expect.any(String),
      });
      expect(response.text).not.toContain(issued.id);
      expect(response.text).not.toContain(issued.productId);
      expect(response.text).not.toContain(issued.rfqId);
    }

    const detail = await api.get(`${path}/${issued.id}`).expect(200);
    expect(aggregationViewSchema.parse(detail.body)).toMatchObject({
      id: issued.id,
      productId: issued.productId,
      rfqId: issued.rfqId,
    });
  } finally {
    await app.close();
  }
});

it.each([
  {
    name: 'foreign tenant',
    context: { ...buyer, organizationId: 'ORG-B', organizationIds: ['ORG-B'] },
    status: 404,
  },
  { name: 'supplier', context: { ...buyer, roles: ['SUPPLIER'] }, status: 403 },
])('refuses both reads to a $name even with links enabled', async ({ context, status }) => {
  const app = await startApp(mixed, context);
  try {
    const api = request(app.getHttpServer());
    for (const url of [path, `${path}/${issued.id}`]) {
      const response = await api.get(url).expect(status);
      expect(response.text).not.toContain(issued.rfqId);
    }
  } finally {
    await app.close();
  }
});

it.each([
  { name: 'parts only', profile: '{"provinceId":"test","modules":["parts"]}' },
  { name: 'rewards only', profile: '{"provinceId":"test","modules":["rewards"]}' },
  { name: 'empty', profile: '{"provinceId":"test","modules":[]}' },
  { name: 'missing', profile: undefined },
  { name: 'invalid JSON', profile: '{' },
  { name: 'procurement off', profile: '{"provinceId":"test","modules":["rfq"]}' },
  {
    name: 'legacy flags',
    profile: '{"capabilities":{"procurement":true,"rfq":true}}',
  },
  { name: 'missing province', profile: '{"modules":["procurement","rfq"]}' },
  {
    name: 'empty province',
    profile: '{"provinceId":"","modules":["procurement","rfq"]}',
  },
  {
    name: 'string modules',
    profile: '{"provinceId":"test","modules":"procurement,rfq"}',
  },
  {
    name: 'duplicate module',
    profile: '{"provinceId":"test","modules":["procurement","rfq","rfq"]}',
  },
  {
    name: 'unknown module',
    profile: '{"provinceId":"test","modules":["procurement","rfq","extra"]}',
  },
  {
    name: 'extra flag',
    profile: '{"provinceId":"test","modules":["procurement","rfq"],"rfq":true}',
  },
])(
  'denies all demand and setting routes before storage or replay for $name',
  async ({ profile }) => {
    const app = await startApp(profile, { ...buyer, roles: ['ORGANIZATION_ADMIN'] });
    try {
      const api = request(app.getHttpServer());
      const calls = [
        () => api.get(requests),
        () => api.get(`${requests}/${demand.id}`),
        () => api.get(path),
        () => api.get(`${path}/${issued.id}`),
        () => api.get(settings),
        () => api.post(requests).set('Authorization', authorization).send(submit),
        () =>
          api
            .post(`${requests}/${demand.id}/withdraw`)
            .set('Authorization', authorization)
            .send(reason),
        () => api.post(`${path}/${issued.id}/cancel`).send(reason),
        () => api.post(settings).send(setting),
      ];
      for (const call of calls) {
        const response = await call()
          .set('Idempotency-Key', 'test-key')
          .set('X-Rasta-Province-Profile', enabled)
          .expect(403);
        expect(response.body.code).toBe('FORBIDDEN');
        expect(response.text).not.toContain(demand.note);
        expect(response.text).not.toContain(issued.rfqId);
      }
      for (const store of [
        app.get(DemandRepository),
        app.get(AggregationSettingRepository),
        app.get(IdempotencyStore),
      ]) {
        for (const operation of Object.values(store)) expect(operation).not.toHaveBeenCalled();
      }
    } finally {
      await app.close();
    }
  },
);

it.each([
  { organizationId: 'ORG-A', status: 201 },
  { organizationId: 'ORG-B', status: 404 },
])(
  'rechecks demand ownership on procurement-only replay for $organizationId',
  async ({ organizationId, status }) => {
    const app = await startApp(procurementOnly, {
      ...buyer,
      organizationId,
      organizationIds: [organizationId],
    });
    try {
      const api = request(app.getHttpServer());
      const response = await api
        .post(requests)
        .set('Authorization', authorization)
        .set('Idempotency-Key', 'test-key')
        .send(submit)
        .expect(status);
      expect(app.get(DemandRepository).findDemand).toHaveBeenCalledWith(demand.id);
      if (status === 201) expect(response.body.note).toBe(demand.note);
      else expect(response.text).not.toContain(demand.note);
      await api.get(requests).expect(status === 201 ? 200 : 404);
    } finally {
      await app.close();
    }
  },
);

const grants = {
  PROCUREMENT_DEMAND_ROLES: 'FLEET_MANAGER',
  PROCUREMENT_RFQ_ISSUER_ROLES: 'PROCUREMENT_USER',
  PROCUREMENT_AGGREGATION_SETTING_ROLES: 'OPERATOR',
};

const commands = [
  {
    url: requests,
    view: toDemandView(demand),
    corrupt: [
      { id: 'bad-id' },
      { productId: 'PRD_other' },
      { quantity: 2 },
      { note: null },
      { aggregationId: 'AGG_2' },
      { status: 'LAPSED' },
      { version: 2 },
      { submittedAt: issued.closesAt.toISOString() },
      { withdrawReason: reason.reason },
    ],
    mismatches: [
      { productId: 'PRD_other' },
      { quantity: 2 },
      { note: null },
      { submittedBy: 'USR_2' },
    ],
    role: grants.PROCUREMENT_DEMAND_ROLES,
    body: submit,
    changed: { ...submit, quantity: 2 },
    id: undefined,
    status: 201,
  },
  {
    url: `${requests}/${demand.id}/withdraw`,
    role: grants.PROCUREMENT_DEMAND_ROLES,
    body: reason,
    changed: { ...reason, reason: 'changed reason' },
    id: demand.id,
    view: toDemandView(withdrawn),
    corrupt: [
      { id: 'DMD_other' },
      { withdrawnAt: null },
      { withdrawReason: 'other reason' },
      { status: 'SUBMITTED' },
    ],
    mismatches: [
      { withdrawnBy: 'USR_2' },
      { withdrawReason: 'other reason' },
      { version: 3 },
      { withdrawnAt: null },
      { status: 'SUBMITTED' },
    ],
    status: 200,
  },
  {
    url: `${path}/${issued.id}/cancel`,
    role: grants.PROCUREMENT_RFQ_ISSUER_ROLES,
    body: cancel,
    changed: { ...cancel, reason: 'changed reason' },
    id: issued.id,
    view: toAggregationView(cancelled, undefined),
    corrupt: [
      { id: 'AGG_2' },
      { status: 'READY' },
      { totalQuantity: 13 },
      { rfqId: issued.rfqId },
      { cancelReason: 'other reason' },
      { cancelledAt: null },
      { version: 5 },
      {
        setting: { ...toAggregationView(cancelled, undefined).setting, internal: 'private extra' },
      },
    ],
    mismatches: [
      { cancelledBy: 'USR_2' },
      { cancelReason: 'other reason' },
      { version: 5 },
      { cancelledAt: null },
      { closedAt: null },
      ...invalidCancellationTimelines,
      { status: 'READY' },
      { rfqId: issued.rfqId },
    ],
    status: 200,
  },
];

function completedStore(body: object, id: string | undefined, status: number, view: object) {
  const existing = 'existing-key';
  const duplicate = Object.assign(new Error('duplicate'), { code: 'P2002' });
  const retained = {
    state: 'COMPLETED',
    claimToken:
      body === submit
        ? completedTargetToken(demand.organizationId, SUBMIT_DEMAND_ENDPOINT, existing, demand.id)
        : 'unbound',
    expiresAt: new Date('2099-01-01T00:00:00Z'),
    requestHash: hashRequest({ caller: buyer.userId, body: id ? { id, ...body } : body }),
    responseBody: view,
    responseStatus: status,
  };
  const idempotencyKey = {
    create: jest.fn(async ({ data }: { data: { key: string; claimToken: string } }) => {
      if (data.key === existing) throw duplicate;
    }),
    updateMany: jest.fn(async (_args: { data: Omit<typeof retained, 'requestHash'> }) => ({
      count: 1,
    })),
    findFirst: jest.fn().mockResolvedValue(retained),
    deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
  };
  const client = {
    idempotencyKey,
    $queryRaw: jest.fn<Promise<unknown[]>, [TemplateStringsArray, ...unknown[]]>(),
  };
  const transaction = jest.fn((work: (tx: typeof client) => Promise<unknown>) => work(client));
  const store = new IdempotencyStore(
    { client, transaction } as unknown as PrismaService,
    {
      PROCUREMENT_IDEMPOTENCY_TTL_HOURS: 24,
      PROCUREMENT_IDEMPOTENCY_CLAIM_LEASE_SECONDS: 120,
      PROCUREMENT_CLOCK_SKEW_SECONDS: 30,
    },
    { now: async () => new Date() },
  );

  return { store, existing, transaction, duplicate, idempotencyKey, retained, client };
}

function insertedDemand(row: Parameters<DemandRepository['insertDemand']>[1]): DemandRequest {
  return {
    ...demand,
    ...row,
    submittedAt: new Date(row.submittedAt),
    createdAt: new Date(row.submittedAt),
    updatedAt: new Date(row.submittedAt),
  };
}

describe.each(['join', 'open', 'extend', 'rollover'] as const)(
  'submission under lock: %s',
  (path) => {
    const key = 'test-submission-key';
    const nextClosesAt = new Date(
      path === 'rollover' ? '2026-01-02T12:00:00Z' : '2026-01-03T00:00:00Z',
    );
    const opens = path === 'open' || path === 'rollover';
    const ends = path === 'extend' || path === 'rollover';
    const open = {
      ...issued,
      productId: submit.productId,
      status: 'OPEN',
      closedAt: null,
      rfqId: null,
      totalQuantity: path === 'extend' ? 2n : issued.totalQuantity,
    };

    // The first window uses configured defaults. A replacement takes the latest setting,
    // even when it differs from both the defaults and the preceding window.
    const defaults = { windowHours: 24, minQuantity: 100, shortfallPolicy: 'CLOSE' };
    const current = { ...recordedSetting, windowHours: 12, version: 7 };
    const selected =
      path === 'open'
        ? { ...defaults, settingVersion: null }
        : {
            windowHours: current.windowHours,
            minQuantity: current.minQuantity,
            shortfallPolicy: current.shortfallPolicy,
            settingVersion: current.version,
          };
    const opening = ends ? open.closesAt : open.openedAt;
    const deadline = ends ? nextClosesAt : open.closesAt;

    async function setup(mismatch?: Partial<DemandAggregation> | null) {
      const state = completedStore(submit, undefined, 201, toDemandView(demand));
      const app = await startApp(procurementOnly, buyer, {
        store: state.store,
        grants: {
          PROCUREMENT_AGGREGATION_WINDOW_HOURS: String(defaults.windowHours),
          PROCUREMENT_AGGREGATION_MIN_QUANTITY: String(defaults.minQuantity),
          PROCUREMENT_AGGREGATION_SHORTFALL_POLICY: defaults.shortfallPolicy,
        },
      });
      jest
        .mocked(app.get(AggregationSettingRepository).current)
        .mockResolvedValue(path === 'open' ? null : current);
      // A bad initial lock must be rejected even before processing a due window.
      const now = ends || (path === 'join' && mismatch) ? open.closesAt : open.openedAt;
      const repo = Object.assign(jest.mocked(app.get(DemandRepository)), {
        lockOpenWindow: jest
          .fn()
          .mockResolvedValue(
            path === 'open' ? null : path === 'join' ? { ...open, ...mismatch } : open,
          ),
        openWindow: jest.fn().mockResolvedValue(true),
        lockWindow: jest.fn(async (_tx: unknown, organizationId: string, id: string) =>
          mismatch === null
            ? null
            : ({
                ...open,
                ...selected,
                organizationId,
                id,
                openedAt: new Date(opening),
                closesAt: new Date(deadline),
                demandCount: 0,
                totalQuantity: 0n,
                version: 1,
                createdAt: new Date(opening),
                updatedAt: new Date(opening),
                cancelledBy: null,
                demandsToFollow: 0,
                demandIdsSha256: null,
                endDigestState: null,
                endDigestCursor: null,
                endDigestCounted: 0,
                sweepLeaseUntil: null,
                sweepFence: null,
                sweepAttempts: 0,
                sweepNextAttemptAt: null,
                ...mismatch,
              } satisfies DemandAggregation),
        ),
        aggregationAfter: jest.fn().mockResolvedValue({
          ...open,
          closesAt: nextClosesAt,
          extensionCount: 1,
          version: open.version + 1,
          updatedAt: now,
          ...mismatch,
        }),
        insertDemand: jest.fn(
          async (_tx: unknown, row: Parameters<DemandRepository['insertDemand']>[1]) =>
            insertedDemand(row),
        ),
        join: jest.fn(),
      });
      const end = jest.mocked(app.get(WindowEnd).end).mockResolvedValue({
        outcome:
          path === 'extend'
            ? { command: 'extend', to: 'OPEN', windows: 1 }
            : { command: 'reachThreshold', to: 'READY' },
        pending: false,
      });
      const enqueue = jest.fn();
      state.client.$queryRaw.mockResolvedValue([{ held: 1 }]);
      Object.assign(app.get(PrismaService), { transaction: state.transaction });
      Object.assign(app.get(EventPublisher), { enqueue });
      Object.assign(app.get(DatabaseClock), { now: jest.fn().mockResolvedValue(now) });
      const send = (quantity = submit.quantity) =>
        request(app.getHttpServer())
          .post(requests)
          .set('Authorization', authorization)
          .set('Idempotency-Key', key)
          .send({ ...submit, quantity });
      return { ...state, app, repo, end, enqueue, send, now };
    }

    type Selection = Pick<DemandAggregation, 'id' | 'organizationId' | 'productId' | 'status'>;
    const selection: Selection = {
      id: open.id,
      organizationId: open.organizationId,
      productId: submit.productId,
      status: 'OPEN',
    };

    async function setupOpenLock(rows: readonly Selection[], reread: Selection | null) {
      const state = await setup();
      const { app, client, repo } = state;
      const repository = new DemandRepository(app.get(PrismaService));
      repo.lockOpenWindow.mockImplementation(repository.lockOpenWindow.bind(repository));
      client.$queryRaw.mockImplementation(async (sql) =>
        sql.join('?').includes('FROM demand_aggregation') ? [...rows] : [{ held: 1 }],
      );
      const findFirst = jest.fn().mockResolvedValue(reread);
      Object.assign(client, { demandAggregation: { findFirst } });
      return { ...state, findFirst };
    }

    if (path === 'join') {
      it.each([
        ['duplicate lock', [selection, selection], undefined],
        ['missing lock ID', [{ ...selection, id: '' }], undefined],
        ['foreign lock', [{ ...selection, organizationId: 'ORG-B' }], undefined],
        ['wrong product lock', [{ ...selection, productId: 'PRD_other' }], undefined],
        ['closed lock', [{ ...selection, status: 'READY' }], undefined],
        ['missing reread', [selection], null],
        ['swapped ID', [selection], { ...open, id: 'AGG_other' }],
        ['swapped tenant', [selection], { ...open, organizationId: 'ORG-B' }],
        ['swapped product', [selection], { ...open, productId: 'PRD_other' }],
        ['closed reread', [selection], { ...open, status: 'READY' }],
      ] as const)('rejects an inconsistent OPEN selection (%s)', async (_label, rows, reread) => {
        const { app, repo, findFirst, end, enqueue, send, idempotencyKey } = await setupOpenLock(
          rows,
          reread === undefined ? open : reread,
        );
        try {
          const response = await send().expect(409);
          expect(response.body.code).toBe('OPTIMISTIC_LOCK_FAILED');
          for (const value of ['ORG-B', 'PRD_other', 'AGG_other', open.id, submit.note])
            expect(response.text).not.toContain(value);
          expect(findFirst).toHaveBeenCalledTimes(reread === undefined ? 0 : 1);
          for (const effect of [
            repo.openWindow,
            end,
            repo.insertDemand,
            repo.join,
            enqueue,
            idempotencyKey.updateMany,
          ])
            expect(effect).not.toHaveBeenCalled();
          expect(idempotencyKey.deleteMany).toHaveBeenCalledTimes(1);
        } finally {
          await app.close();
        }
      });
    }

    if (path === 'join' || path === 'open') {
      it('creates only on empty selection and otherwise joins the locked OPEN window', async () => {
        const { app, client, repo, findFirst, enqueue, send } = await setupOpenLock(
          opens ? [] : [selection],
          open,
        );
        try {
          const response = await send().expect(201);
          const locks = client.$queryRaw.mock.calls.filter(([sql]) =>
            sql.join('?').includes('FROM demand_aggregation'),
          );
          expect(locks).toHaveLength(1);
          const [sql, ...values] = locks[0]!;
          expect(sql.join('?').replace(/\s+/g, ' ').trim()).toBe(
            'SELECT id, organization_id AS "organizationId", product_id AS "productId", status ' +
              "FROM demand_aggregation WHERE organization_id = ? AND product_id = ? AND status = 'OPEN' FOR UPDATE",
          );
          expect(values).toEqual([buyer.organizationId, submit.productId]);
          expect(findFirst).toHaveBeenCalledTimes(opens ? 0 : 1);
          if (!opens) expect(findFirst).toHaveBeenCalledWith({ where: selection });
          expect(repo.openWindow).toHaveBeenCalledTimes(opens ? 1 : 0);
          const aggregationId = opens ? repo.openWindow.mock.calls[0]![1].id : selection.id;
          expect(response.body.aggregationId).toBe(aggregationId);
          expect(repo.join).toHaveBeenCalledWith(
            client,
            expect.objectContaining({ ...selection, id: aggregationId }),
            submit.quantity,
            open.openedAt,
          );
          expect(enqueue).toHaveBeenCalledTimes(1);
        } finally {
          await app.close();
        }
      });
    }

    async function setupJoin() {
      const state = await setup();
      const { app, client, repo } = state;
      const writes = new DemandRepository(app.get(PrismaService));
      const updateMany = jest.fn().mockResolvedValue({ count: 1 });
      const findFirst = jest.fn();
      Object.assign(client, { demandAggregation: { updateMany, findFirst } });
      repo.join.mockImplementation(async (...args: Parameters<DemandRepository['join']>) => {
        const [, locked, quantity, at] = args;
        findFirst.mockResolvedValue({
          ...locked,
          totalQuantity: locked.totalQuantity + BigInt(quantity),
          demandCount: locked.demandCount + 1,
          updatedAt: new Date(at),
          version: locked.version + 1,
        });
        await writes.join(...args);
      });
      return { ...state, updateMany, findFirst };
    }

    it.each([
      ['foreign organization', { organizationId: 'ORG-B' }],
      ['wrong product', { productId: 'PRD_other' }],
      ['closed window', { status: 'READY' }],
      ['invalid window ID', { id: path === 'join' ? '' : 'AGG_other' }],
      ['empty interval', { openedAt: open.openedAt, closesAt: open.openedAt }],
      [
        'future window',
        { openedAt: new Date(open.closesAt.getTime() + 1), closesAt: nextClosesAt },
      ],
      ...(ends
        ? [
            ['reread closing exactly now', { closesAt: open.closesAt }] as const,
            [
              'reread already expired',
              { closesAt: new Date(open.closesAt.getTime() - 1) },
            ] as const,
          ]
        : []),
      ...(path === 'extend'
        ? ([
            ['changed duration', { windowHours: 1 }],
            ['changed threshold', { minQuantity: 100 }],
            ['changed policy', { shortfallPolicy: 'REFER' }],
            ['lost settings', { settingVersion: null }],
            ['changed opening', { openedAt: new Date(open.openedAt.getTime() - 1) }],
            ['shortened extension', { closesAt: new Date('2026-01-02T01:00:00Z') }],
            ['longer extension', { closesAt: new Date(deadline.getTime() + 1) }],
            ['changed quantity', { totalQuantity: 1n }],
            ['changed live count', { demandCount: 1 }],
            ['false quantity limit', { totalQuantity: BigInt(MAX_QUANTITY) }],
            ['false demand limit', { demandCount: DEFAULT_MAX_LIVE_DEMANDS }],
            ['missed extension', { extensionCount: 0 }],
            ['extra extension', { extensionCount: 2 }],
            ['stale version', { version: open.version }],
            ['skipped version', { version: open.version + 2 }],
            ['wrong update time', { updatedAt: open.openedAt }],
            ['unexpected closure', { closedAt: open.closesAt }],
            ['linked RFQ', { rfqId: issued.rfqId }],
          ] as const)
        : []),
      ...(opens
        ? ([
            ['missing inserted window', null],
            [
              'substituted terms',
              {
                windowHours: 1,
                minQuantity: 1,
                closesAt: new Date(opening.getTime() + 3_600_000),
              },
            ],
            ['wrong duration', { windowHours: 1 }],
            ['wrong threshold', { minQuantity: 1 }],
            ['wrong shortfall policy', { shortfallPolicy: 'EXTEND' }],
            ['wrong setting version', { settingVersion: 2 }],
            ['earlier opening', { openedAt: new Date(opening.getTime() - 1) }],
            ['later deadline', { closesAt: new Date(deadline.getTime() + 1) }],
            ['advanced version', { version: 2 }],
            ['existing quantity', { totalQuantity: 1n }],
            ['existing demand', { demandCount: 1 }],
            ['prior extension', { extensionCount: 1 }],
            ['pending follow-up', { demandsToFollow: 1 }],
            ['partial digest', { endDigestCounted: 1 }],
            ['prior sweep', { sweepAttempts: 1 }],
            ['linked RFQ', { rfqId: issued.rfqId }],
            ...(path === 'rollover'
              ? [['lost setting version', { settingVersion: null }] as const]
              : []),
          ] as const)
        : []),
    ] as const)('rejects %s without completing the claim', async (_label, mismatch) => {
      const { app, repo, end, enqueue, send, idempotencyKey, transaction } = await setup(mismatch);
      try {
        const response = await send().expect(500);
        expect(response.body.code).toBe('INTERNAL_ERROR');
        await expect(transaction.mock.results.at(-1)!.value).rejects.toMatchObject({
          code: 'INTERNAL_ERROR',
        });
        for (const value of ['ORG-B', 'PRD_other', 'AGG_other', open.id, submit.note])
          expect(response.text).not.toContain(value);
        expect(end).toHaveBeenCalledTimes(ends ? 1 : 0);
        expect(repo.lockWindow).toHaveBeenCalledTimes(opens ? 1 : 0);
        expect(repo.aggregationAfter).toHaveBeenCalledTimes(path === 'extend' ? 1 : 0);
        for (const effect of [repo.insertDemand, repo.join, enqueue, idempotencyKey.updateMany])
          expect(effect).not.toHaveBeenCalled();
        expect(idempotencyKey.deleteMany).toHaveBeenCalledWith({
          where: {
            organizationId: buyer.organizationId,
            endpoint: SUBMIT_DEMAND_ENDPOINT,
            key,
            state: 'IN_PROGRESS',
            claimToken: idempotencyKey.create.mock.calls[0]![0].data.claimToken,
          },
        });
      } finally {
        await app.close();
      }
    });

    if (path === 'rollover') {
      describe.each([
        ['READY', 'CLOSE', 5, 'DEMAND_AGGREGATED'],
        ['REFERRED', 'REFER', 10, 'AGGREGATION_REFERRED'],
        ['LAPSED', 'CLOSE', 10, 'AGGREGATION_LAPSED'],
      ] as const)('ending %s', (status, shortfallPolicy, minQuantity, eventName) => {
        const partial = ResumableSha256.fresh();
        partial.update(demand.id);
        const changes: Record<string, Partial<DemandAggregation>> = {
          tenant: { organizationId: 'ORG-B' },
          identity: { id: 'AGG_2' },
          product: { productId: 'PRD_other' },
          quantity: { totalQuantity: 500n },
          count: { demandCount: 2 },
          setting: { settingVersion: 2 },
          policy: { shortfallPolicy: 'EXTEND' },
          minimum: { minQuantity: 20 },
          duration: { windowHours: 12 },
          opening: { openedAt: open.closesAt },
          deadline: { closesAt: nextClosesAt },
          extensions: { extensionCount: 1 },
          outcome: { status: status === 'READY' ? 'LAPSED' : 'READY' },
          version: { version: open.version },
          close: { closedAt: nextClosesAt },
          missingDigest: { endDigestState: null },
          partialDigest: { endDigestState: partial.save() },
          publishedDigest: { demandIdsSha256: demandIdsDigest([demand.id]) },
          cursor: { endDigestCursor: demand.id },
          counted: { endDigestCounted: 1 },
          following: { demandsToFollow: status === 'READY' ? 1 : 0 },
        };
        it.each(Object.entries(changes))(
          'rejects changed %s before effects and retries once',
          async (_, change) => {
            const { app, repo, end, enqueue, send, now, transaction, client, idempotencyKey } =
              await setup();
            try {
              const locked = {
                ...open,
                shortfallPolicy,
                minQuantity,
                totalQuantity: 5n,
                demandCount: 1,
              };
              repo.lockOpenWindow.mockResolvedValue(locked);
              const ended = {
                ...locked,
                status,
                closedAt: now,
                updatedAt: now,
                version: locked.version + 1,
                demandsToFollow: status === 'READY' ? 0 : 1,
                demandIdsSha256: null,
                endDigestState: new Uint8Array(ResumableSha256.fresh().save()),
                endDigestCursor: null,
                endDigestCounted: 0,
              };
              const updateMany = jest.fn().mockResolvedValue({ count: 1 });
              Object.assign(client, { demandAggregation: { updateMany } });
              const writes = Object.assign(new DemandRepository(app.get(PrismaService)), {
                aggregationAfter: jest
                  .fn()
                  .mockResolvedValueOnce({ ...ended, ...change })
                  .mockResolvedValue(ended),
                nextDemandIds: jest.fn().mockResolvedValue([demand.id]),
                digestWritten: jest.fn(),
                followWindow: jest.fn(),
                followed: jest.fn(),
              });
              const transition = new WindowEnd(writes, app.get(EventPublisher), app.get(ENV));
              end.mockImplementation(transition.end.bind(transition));

              await send().expect(500);
              await expect(transaction.mock.results.at(-1)!.value).rejects.toMatchObject({
                code: 'INTERNAL_ERROR',
              });
              expect(updateMany).toHaveBeenCalledTimes(1);
              expect(idempotencyKey.deleteMany).toHaveBeenCalledTimes(1);
              for (const effect of [
                writes.nextDemandIds,
                writes.digestWritten,
                writes.followWindow,
                writes.followed,
                enqueue,
                repo.openWindow,
                repo.insertDemand,
                repo.join,
                idempotencyKey.updateMany,
              ])
                expect(effect).not.toHaveBeenCalled();

              await send().expect(201);
              expect(writes.digestWritten).toHaveBeenCalledTimes(1);
              expect(writes.followWindow).toHaveBeenCalledTimes(ended.demandsToFollow);
              expect(writes.followed).toHaveBeenCalledTimes(ended.demandsToFollow);
              expect(enqueue.mock.calls.map(([, event]) => event)).toMatchObject([
                {
                  eventName,
                  aggregateId: locked.id,
                  organizationId: locked.organizationId,
                  payload: {
                    productId: locked.productId,
                    totalQuantity: 5,
                    demandCount: 1,
                    demandIdsSha256: demandIdsDigest([demand.id]),
                    closedAt: now.toISOString(),
                    ...(status === 'READY' ? { settingVersion: locked.settingVersion } : {}),
                  },
                },
                { eventName: 'DEMAND_SUBMITTED' },
              ]);
              expect(idempotencyKey.updateMany).toHaveBeenCalledTimes(1);
            } finally {
              await app.close();
            }
          },
        );
      });
    }

    if (path === 'extend') {
      it.each([
        [1, '2026-01-02T00:00:00Z', '2026-01-03T00:00:00Z'],
        [3, '2026-01-04T00:00:00Z', '2026-01-05T00:00:00Z'],
      ] as const)(
        'rejects a substituted reread after %i lengths and retries once',
        async (windows, at, until) => {
          const { app, repo, client, end, enqueue, send, transaction, idempotencyKey } =
            await setup();
          try {
            const now = new Date(at);
            const closesAt = new Date(until);
            const locked = {
              ...open,
              openedAt: new Date('2025-12-30T00:00:00Z'),
              extensionCount: 2,
              minQuantity: 100,
              totalQuantity: 11n,
            };
            const extended = {
              ...locked,
              version: locked.version + 1,
              extensionCount: locked.extensionCount + windows,
              updatedAt: now,
              closesAt,
            };
            jest.mocked(app.get(DatabaseClock).now).mockResolvedValue(now);
            repo.lockOpenWindow.mockResolvedValue(locked);
            repo.aggregationAfter
              .mockResolvedValueOnce({
                ...extended,
                totalQuantity: 2n,
                closesAt: new Date(now.getTime() + 3_600_000),
              })
              .mockResolvedValue(extended);

            // Exercise the actual transition, event and both compare-and-set writes.
            const writes = new DemandRepository(app.get(PrismaService));
            const updateMany = jest.fn().mockResolvedValue({ count: 1 });
            const findFirst = jest
              .fn()
              .mockResolvedValueOnce(extended)
              .mockResolvedValueOnce(extended)
              .mockResolvedValueOnce({
                ...extended,
                totalQuantity: 12n,
                demandCount: 3,
                version: extended.version + 1,
              });
            Object.assign(client, { demandAggregation: { updateMany, findFirst } });
            const transition = new WindowEnd(writes, app.get(EventPublisher), app.get(ENV));
            end.mockImplementation(transition.end.bind(transition));
            repo.join.mockImplementation(writes.join.bind(writes));

            await send().expect(500);
            await expect(transaction.mock.results.at(-1)!.value).rejects.toMatchObject({
              code: 'INTERNAL_ERROR',
            });
            expect(idempotencyKey.deleteMany).toHaveBeenCalledTimes(1);
            for (const effect of [repo.insertDemand, repo.join, idempotencyKey.updateMany])
              expect(effect).not.toHaveBeenCalled();
            expect(updateMany).toHaveBeenCalledTimes(1);
            expect(enqueue).toHaveBeenCalledTimes(1);

            await send().expect(201);
            expect(updateMany.mock.calls[2]![0]).toMatchObject({
              where: {
                organizationId: locked.organizationId,
                id: locked.id,
                version: extended.version,
              },
              data: { totalQuantity: 12n, demandCount: 3, version: extended.version + 1 },
            });
            expect(enqueue.mock.calls.slice(1).map(([, event]) => event)).toMatchObject([
              {
                eventName: 'AGGREGATION_WINDOW_EXTENDED',
                payload: {
                  windows,
                  extensionCount: extended.extensionCount,
                  closesAt: closesAt.toISOString(),
                  totalQuantity: 11,
                },
              },
              { eventName: 'DEMAND_SUBMITTED', payload: { closesAt: closesAt.toISOString() } },
            ]);
            for (const effect of [repo.insertDemand, repo.join, idempotencyKey.updateMany])
              expect(effect).toHaveBeenCalledTimes(1);
          } finally {
            await app.close();
          }
        },
      );
    }

    const swapped = {
      id: demand.id,
      aggregationId: 'AGG_other',
      submittedBy: 'USR_other',
      note: 'other private note',
    };
    const mismatches: Partial<DemandRequest>[] = [swapped];
    if (path === 'join') {
      mismatches.push(
        { id: swapped.id },
        { organizationId: 'ORG-B' },
        { aggregationId: swapped.aggregationId },
        { productId: 'PRD_other' },
        { quantity: submit.quantity + 1 },
        { note: swapped.note },
        { note: null },
        { submittedBy: swapped.submittedBy },
        { submittedCorrelationId: 'other-correlation' },
        { submittedAt: open.closesAt },
        { createdAt: open.closesAt },
        { updatedAt: open.closesAt },
        { status: 'WITHDRAWN' },
        { version: demand.version + 1 },
        { closedAt: open.closesAt },
        { withdrawnAt: open.closesAt },
        { withdrawnBy: swapped.submittedBy },
        { withdrawReason: 'private reason' },
      );
    }

    it.each(mismatches)('rejects inconsistent insert %j before joining', async (mismatch) => {
      const { app, repo, enqueue, send, idempotencyKey, transaction } = await setup();
      try {
        repo.insertDemand.mockImplementationOnce(async (_tx, row) => ({
          ...insertedDemand(row),
          ...mismatch,
        }));
        const response = await send().expect(500);
        expect(response.body.code).toBe('INTERNAL_ERROR');
        await expect(transaction.mock.results.at(-1)!.value).rejects.toMatchObject({
          code: 'INTERNAL_ERROR',
        });
        for (const value of [...Object.values(swapped), submit.note, 'ORG-B', 'private reason'])
          expect(response.text).not.toContain(value);
        expect(repo.insertDemand).toHaveBeenCalledTimes(1);
        for (const effect of [repo.join, enqueue, idempotencyKey.updateMany])
          expect(effect).not.toHaveBeenCalled();
        expect(idempotencyKey.deleteMany).toHaveBeenCalledWith({
          where: {
            organizationId: buyer.organizationId,
            endpoint: SUBMIT_DEMAND_ENDPOINT,
            key,
            state: 'IN_PROGRESS',
            claimToken: idempotencyKey.create.mock.calls[0]![0].data.claimToken,
          },
        });

        const retry = await send().expect(201);
        const accepted = insertedDemand(repo.insertDemand.mock.calls[1]![1]);
        expect(retry.body).toStrictEqual({ ...toDemandView(accepted), receiptTag });
        expect(enqueue).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({
            aggregateId: accepted.id,
            payload: expect.objectContaining({
              demandId: accepted.id,
              aggregationId: accepted.aggregationId,
            }),
          }),
        );
        for (const effect of [repo.join, enqueue, idempotencyKey.updateMany])
          expect(effect).toHaveBeenCalledTimes(1);
      } finally {
        await app.close();
      }
    });

    if (opens) {
      it('rejects a deadline mutated during insertion and accepts a clean same-key retry', async () => {
        const override: Partial<DemandAggregation> = {};
        const { app, repo, enqueue, send, idempotencyKey, transaction } = await setup(override);
        try {
          repo.openWindow.mockImplementationOnce(
            async (_tx: unknown, row: Parameters<DemandRepository['openWindow']>[1]) => {
              row.closesAt.setTime(row.closesAt.getTime() - 1);
              override.closesAt = row.closesAt;
              return true;
            },
          );
          await send().expect(500);
          await expect(transaction.mock.results.at(-1)!.value).rejects.toMatchObject({
            code: 'INTERNAL_ERROR',
          });
          expect(idempotencyKey.deleteMany).toHaveBeenCalledTimes(1);
          const effects = [repo.insertDemand, repo.join, enqueue, idempotencyKey.updateMany];
          for (const effect of effects) expect(effect).not.toHaveBeenCalled();

          delete override.closesAt;
          await send().expect(201);
          for (const effect of effects) expect(effect).toHaveBeenCalledTimes(1);
          expect(enqueue.mock.calls[0]![1].payload).toMatchObject({
            aggregationId: repo.openWindow.mock.calls[1]![1].id,
            closesAt: deadline.toISOString(),
          });
        } finally {
          await app.close();
        }
      });
    }

    if (path === 'open') {
      it('aborts when the database clock regresses after creation', async () => {
        const { app, repo, end, enqueue, send, now, idempotencyKey } = await setup();
        try {
          const clock = jest.mocked(app.get(DatabaseClock).now);
          clock.mockResolvedValueOnce(now).mockResolvedValueOnce(new Date(now.getTime() - 1));
          await send().expect(500);
          expect(clock).toHaveBeenCalledTimes(2);
          expect(repo.openWindow).toHaveBeenCalledTimes(1);
          for (const effect of [
            end,
            repo.insertDemand,
            repo.join,
            enqueue,
            idempotencyKey.updateMany,
          ])
            expect(effect).not.toHaveBeenCalled();
          expect(idempotencyKey.deleteMany).toHaveBeenCalledTimes(1);
        } finally {
          await app.close();
        }
      });
    }

    if (path === 'join') {
      const joined = {
        ...open,
        totalQuantity: open.totalQuantity + BigInt(submit.quantity),
        demandCount: open.demandCount + 1,
        updatedAt: open.openedAt,
        version: open.version + 1,
      };
      it.each([
        ['missing row', null],
        ['stale row', open],
        ['foreign tenant', { ...joined, organizationId: 'ORG-B' }],
        ['different window', { ...joined, id: 'AGG_other' }],
        ['different product', { ...joined, productId: 'PRD_other' }],
        ['closed window', { ...joined, status: 'READY' }],
        ['changed opening', { ...joined, openedAt: open.closesAt }],
        ['changed deadline', { ...joined, closesAt: nextClosesAt }],
        ['changed length', { ...joined, windowHours: 12 }],
        ['changed threshold', { ...joined, minQuantity: 100 }],
        ['changed policy', { ...joined, shortfallPolicy: 'REFER' }],
        ['changed setting version', { ...joined, settingVersion: null }],
        ['extra extension', { ...joined, extensionCount: 1 }],
        ['wrong quantity', { ...joined, totalQuantity: joined.totalQuantity + 1n }],
        ['wrong count', { ...joined, demandCount: open.demandCount }],
        ['wrong timestamp', { ...joined, updatedAt: open.closesAt }],
        ['stale version', { ...joined, version: open.version }],
        ['skipped version', { ...joined, version: joined.version + 1 }],
        ['unexpected RFQ', { ...joined, rfqId: issued.rfqId }],
      ] as const)('rejects a post-join %s before publication or completion', async (_, row) => {
        const { app, findFirst, updateMany, enqueue, send, idempotencyKey, transaction } =
          await setupJoin();
        try {
          findFirst.mockResolvedValueOnce(row);
          const response = await send().expect(500);
          expect(response.body.code).toBe('INTERNAL_ERROR');
          await expect(transaction.mock.results.at(-1)!.value).rejects.toMatchObject({
            code: 'INTERNAL_ERROR',
          });
          for (const value of ['ORG-B', 'AGG_other', 'PRD_other', issued.rfqId, submit.note])
            expect(response.text).not.toContain(value);
          expect(updateMany).toHaveBeenCalledTimes(1);
          expect(findFirst).toHaveBeenCalledTimes(1);
          expect(enqueue).not.toHaveBeenCalled();
          expect(idempotencyKey.updateMany).not.toHaveBeenCalled();
          expect(idempotencyKey.deleteMany).toHaveBeenCalledTimes(1);

          await send().expect(201);
          expect(enqueue).toHaveBeenCalledTimes(1);
          expect(idempotencyKey.updateMany).toHaveBeenCalledTimes(1);
        } finally {
          await app.close();
        }
      });
    }

    it('joins the intended window and completes the receipt once', async () => {
      const { app, client, repo, end, enqueue, send, now, idempotencyKey, updateMany, findFirst } =
        await setupJoin();
      try {
        const quantity = 7;
        const response = await send(quantity).expect(201);
        expect(repo.lockOpenWindow).toHaveBeenCalledWith(
          client,
          buyer.organizationId,
          submit.productId,
        );
        expect(end).toHaveBeenCalledTimes(ends ? 1 : 0);
        expect(repo.openWindow).toHaveBeenCalledTimes(opens ? 1 : 0);
        const aggregationId = opens ? repo.openWindow.mock.calls[0]![1].id : open.id;
        if (opens) {
          expect(repo.openWindow).toHaveBeenCalledWith(client, {
            id: aggregationId,
            organizationId: buyer.organizationId,
            productId: submit.productId,
            openedAt: opening,
            closesAt: deadline,
            snapshot: selected,
          });
          expect(repo.lockWindow).toHaveBeenCalledWith(client, buyer.organizationId, aggregationId);
        }
        if (path === 'extend') expect(repo.aggregationAfter).toHaveBeenCalledWith(client, open);
        const scope = {
          organizationId: buyer.organizationId,
          productId: submit.productId,
          aggregationId,
        };
        expect(repo.insertDemand).toHaveBeenCalledTimes(1);
        const snapshot = toDemandView({ ...demand, ...repo.insertDemand.mock.calls[0]![1] });
        expect(snapshot).toMatchObject({ ...scope, submittedAt: now.toISOString() });
        expect(response.body).toStrictEqual({ ...snapshot, receiptTag });
        expect(repo.join).toHaveBeenCalledTimes(1);
        expect(repo.join).toHaveBeenCalledWith(
          client,
          expect.objectContaining({ id: aggregationId, status: 'OPEN' }),
          quantity,
          now,
        );
        const identity = { organizationId: buyer.organizationId, id: aggregationId };
        const version = opens ? 1 : path === 'extend' ? open.version + 1 : open.version;
        expect(updateMany).toHaveBeenCalledWith({
          where: { ...identity, status: 'OPEN', version },
          data: {
            status: 'OPEN',
            totalQuantity: (opens ? 0n : open.totalQuantity) + BigInt(quantity),
            demandCount: opens ? 1 : open.demandCount + 1,
            updatedAt: now,
            version: version + 1,
          },
        });
        expect(findFirst).toHaveBeenCalledTimes(1);
        expect(findFirst).toHaveBeenCalledWith({ where: identity });
        expect(updateMany.mock.invocationCallOrder[0]).toBeLessThan(
          findFirst.mock.invocationCallOrder[0]!,
        );
        expect(findFirst.mock.invocationCallOrder[0]).toBeLessThan(
          enqueue.mock.invocationCallOrder[0]!,
        );
        expect(enqueue).toHaveBeenCalledTimes(1);
        expect(enqueue).toHaveBeenCalledWith(
          client,
          expect.objectContaining({
            eventName: 'DEMAND_SUBMITTED',
            payload: expect.objectContaining({
              ...scope,
              aggregationOpened: opens,
              closesAt: deadline.toISOString(),
            }),
          }),
        );
        expect(idempotencyKey.updateMany).toHaveBeenCalledTimes(1);
        const stored = idempotencyKey.updateMany.mock.calls[0]![0].data;
        expect(stored.state).toBe('COMPLETED');
        expect(stored.responseBody).toStrictEqual(snapshot);
      } finally {
        await app.close();
      }
    });
  },
);

describe('DemandRepository.lockWindow', () => {
  const window = { organizationId: issued.organizationId, id: issued.id };

  function setup(rows: Pick<DemandAggregation, 'organizationId' | 'id'>[]) {
    const repository = new DemandRepository({} as PrismaService);
    const queryRaw = jest
      .fn<Promise<typeof rows>, [TemplateStringsArray, ...unknown[]]>()
      .mockResolvedValue(rows);
    const findFirst = jest.fn().mockResolvedValue(issued);
    const tx = {
      $queryRaw: queryRaw,
      demandAggregation: { findFirst },
    } as unknown as ExtendedPrismaClient;
    return {
      lock: () => repository.lockWindow(tx, window.organizationId, window.id),
      queryRaw,
      findFirst,
    };
  }

  it('returns null without rereading when no row was locked', async () => {
    const { lock, findFirst } = setup([]);
    await expect(lock()).resolves.toBeNull();
    expect(findFirst).not.toHaveBeenCalled();
  });

  it.each([
    { reason: 'duplicate rows', rows: [window, window] },
    { reason: 'another tenant', rows: [{ ...window, organizationId: 'ORG-B' }] },
    { reason: 'another window', rows: [{ ...window, id: 'AGG_other' }] },
  ])('rejects $reason without rereading', async ({ rows }) => {
    const { lock, findFirst } = setup(rows);
    await expect(lock()).rejects.toMatchObject({
      code: 'OPTIMISTIC_LOCK_FAILED',
      internalContext: { aggregate: 'DemandAggregation', id: window.id },
    });
    expect(findFirst).not.toHaveBeenCalled();
  });

  it('locks and rereads only the requested window in its organization', async () => {
    const { lock, queryRaw, findFirst } = setup([window]);
    await expect(lock()).resolves.toBe(issued);
    expect(queryRaw).toHaveBeenCalledTimes(1);
    const [sql, ...values] = queryRaw.mock.calls[0]!;
    expect(sql.join('?').replace(/\s+/g, ' ').trim()).toBe(
      'SELECT organization_id AS "organizationId", id FROM demand_aggregation WHERE organization_id = ? AND id = ? FOR UPDATE',
    );
    expect(values).toEqual([window.organizationId, window.id]);
    expect(findFirst).toHaveBeenCalledTimes(1);
    expect(findFirst).toHaveBeenCalledWith({ where: window });
    expect(queryRaw.mock.invocationCallOrder[0]!).toBeLessThan(
      findFirst.mock.invocationCallOrder[0]!,
    );
  });
});

function useWindowLock(
  app: INestApplication,
  client: ReturnType<typeof completedStore>['client'],
  { organizationId, id }: Pick<DemandAggregation, 'organizationId' | 'id'>,
  demandRows: Pick<DemandRequest, 'organizationId' | 'id'>[] = [],
): void {
  const writes = new DemandRepository(app.get(PrismaService));
  jest
    .mocked(app.get(DemandRepository).lockWindow)
    .mockImplementation(writes.lockWindow.bind(writes));
  client.$queryRaw.mockImplementation(async (sql: TemplateStringsArray) => {
    const query = sql.join('?');
    if (query.includes('FROM demand_aggregation')) return [{ organizationId, id }];
    if (query.includes('FROM demand_request')) return demandRows;
    return [{ held: 1 }];
  });
}

describe('withdrawal under lock', () => {
  const url = `${requests}/${demand.id}/withdraw`;
  const key = 'withdraw-key';
  const open = {
    ...issued,
    productId: demand.productId,
    status: 'OPEN',
    closedAt: null,
    rfqId: null,
    updatedAt: issued.openedAt,
  };
  const afterLeave = {
    ...open,
    totalQuantity: 11n,
    demandCount: 1,
    version: open.version + 1,
    updatedAt: new Date(withdrawn.updatedAt),
  };
  const otherTenant = { organizationId: 'ORG-B' };
  const otherProduct = { productId: 'PRD_other' };
  const otherWindow = { id: 'AGG_other' };
  const moved = { aggregationId: otherWindow.id };

  async function setup() {
    const state = completedStore(reason, demand.id, 200, toDemandView(withdrawn));
    const app = await startApp(procurementOnly, { ...buyer, path: url }, { store: state.store });
    const writes = new DemandRepository(app.get(PrismaService));
    const updateMany = jest.fn().mockResolvedValue({ count: 1 });
    const findFirst = jest.fn().mockResolvedValue(afterLeave);
    Object.assign(state.client, { demandAggregation: { updateMany, findFirst } });
    const repo = Object.assign(jest.mocked(app.get(DemandRepository)), {
      lockWindow: jest.fn().mockResolvedValue(open),
      lockDemand: jest.fn().mockResolvedValue(demand),
      withdraw: jest.fn().mockResolvedValue(withdrawn),
      leave: jest.fn(writes.leave.bind(writes)),
    });
    const enqueue = jest.fn();
    state.client.$queryRaw.mockResolvedValue([{ held: 1 }]);
    Object.assign(app.get(PrismaService), { transaction: state.transaction });
    Object.assign(app.get(EventPublisher), { enqueue });
    Object.assign(app.get(DatabaseClock), {
      now: jest.fn().mockResolvedValue(withdrawn.withdrawnAt),
    });
    const send = (credential = authorization) =>
      request(app.getHttpServer())
        .post(url)
        .set('Authorization', credential)
        .set('Idempotency-Key', key)
        .send(reason);
    return { ...state, app, repo, enqueue, send, updateMany, findFirst };
  }

  const target = { organizationId: demand.organizationId, id: demand.id };

  async function setupWithLocks(rows: (typeof target)[]) {
    const state = await setup();
    const { app, client, repo, findFirst } = state;
    useWindowLock(app, client, open, rows);
    findFirst.mockResolvedValueOnce(open);
    const writes = new DemandRepository(app.get(PrismaService));
    repo.lockDemand.mockImplementation(writes.lockDemand.bind(writes));
    // A later read could succeed even when the lock missed the requested demand.
    const reread = jest.fn().mockResolvedValue(demand);
    Object.assign(client, { demandRequest: { findFirst: reread } });
    return { ...state, reread };
  }

  it.each([
    { fault: 'absent', rows: [], status: 404 },
    { fault: 'foreign tenant', rows: [{ ...target, ...otherTenant }], status: 409 },
    { fault: 'wrong ID', rows: [{ ...target, id: 'DMD_other' }], status: 409 },
    { fault: 'duplicate', rows: [target, target], status: 409 },
  ])('refuses withdrawal before reread or effects ($fault lock)', async ({ rows, status }) => {
    const { app, repo, client, reread, updateMany, enqueue, idempotencyKey, send } =
      await setupWithLocks(rows);
    try {
      const response = await send().expect(status);
      expect(response.body.code).toBe(status === 404 ? 'NOT_FOUND' : 'OPTIMISTIC_LOCK_FAILED');
      for (const value of [otherTenant.organizationId, 'DMD_other', submit.note, reason.reason])
        expect(response.text).not.toContain(value);
      expect(repo.lockDemand).toHaveBeenCalledWith(client, buyer.organizationId, demand.id);
      for (const effect of [
        reread,
        repo.withdraw,
        repo.leave,
        updateMany,
        enqueue,
        idempotencyKey.updateMany,
      ])
        expect(effect).not.toHaveBeenCalled();
      expect(idempotencyKey.deleteMany).toHaveBeenCalledTimes(1);
    } finally {
      await app.close();
    }
  });

  it.each([
    ['wrong lookup ID', { id: 'DMD_other' }, {}, {}],
    ['foreign lookup', otherTenant, {}, {}],
    ['wrong locked demand ID', {}, { id: 'DMD_other' }, {}],
    ['foreign demand', {}, otherTenant, {}],
    ['foreign window', {}, {}, otherTenant],
    ['moved demand', {}, moved, {}],
    ['wrong window', {}, {}, otherWindow],
    ['matching pair in another window', {}, moved, otherWindow],
    ['wrong demand product', {}, otherProduct, {}],
    ['wrong window product', {}, {}, otherProduct],
    ['matching pair for another product', {}, otherProduct, otherProduct],
  ] as const)('rejects %s without effects', async (_label, found, locked, window) => {
    const { app, repo, enqueue, send, idempotencyKey } = await setup();
    try {
      // The controller sees the intended demand before claiming the key.
      repo.findDemand.mockResolvedValueOnce(demand).mockResolvedValueOnce({ ...demand, ...found });
      repo.lockDemand.mockResolvedValue({ ...demand, ...locked });
      repo.lockWindow.mockResolvedValue({ ...open, ...window });
      const response = await send().expect(404);
      expect(response.body).toStrictEqual({
        code: 'NOT_FOUND',
        message: 'DemandRequest not found',
        path: url,
        correlationId: expect.any(String),
        timestamp: expect.any(String),
      });
      for (const effect of [repo.withdraw, repo.leave, enqueue, idempotencyKey.updateMany])
        expect(effect).not.toHaveBeenCalled();
      expect(idempotencyKey.deleteMany).toHaveBeenCalledWith({
        where: {
          organizationId: buyer.organizationId,
          endpoint: WITHDRAW_DEMAND_ENDPOINT,
          key,
          state: 'IN_PROGRESS',
          claimToken: idempotencyKey.create.mock.calls[0]![0].data.claimToken,
        },
      });
    } finally {
      await app.close();
    }
  });

  it.each([
    { ...otherTenant, id: 'DMD_other', note: 'foreign private note' },
    otherTenant,
    { id: 'DMD_other' },
    otherProduct,
    moved,
    { quantity: demand.quantity + 1 },
    { note: 'foreign private note' },
    { submittedAt: withdrawn.withdrawnAt },
    { submittedBy: 'USR_2' },
    { submittedCorrelationId: 'other-correlation' },
    { createdAt: withdrawn.withdrawnAt },
    { closedAt: withdrawn.withdrawnAt },
    { status: 'SUBMITTED' },
    { version: demand.version },
    { version: withdrawn.version + 1 },
    { withdrawnBy: 'USR_2' },
    { withdrawnAt: null },
    { withdrawnAt: demand.submittedAt },
    { updatedAt: demand.updatedAt },
    { withdrawReason: 'other private reason' },
  ])('aborts on a mismatched withdrawal reread %p', async (patch) => {
    const { app, repo, enqueue, send, idempotencyKey, transaction } = await setup();
    try {
      repo.withdraw.mockResolvedValueOnce({ ...withdrawn, ...patch });
      const response = await send().expect(500);
      expect(response.body).toStrictEqual({
        code: 'INTERNAL_ERROR',
        message: 'An unexpected error occurred',
        path: url,
        correlationId: expect.any(String),
        timestamp: expect.any(String),
      });
      await expect(transaction.mock.results.at(-1)!.value).rejects.toMatchObject({
        code: 'INTERNAL_ERROR',
      });
      expect(repo.withdraw).toHaveBeenCalledTimes(1);
      for (const effect of [repo.leave, enqueue, idempotencyKey.updateMany])
        expect(effect).not.toHaveBeenCalled();
      expect(idempotencyKey.deleteMany).toHaveBeenCalledWith({
        where: {
          organizationId: buyer.organizationId,
          endpoint: WITHDRAW_DEMAND_ENDPOINT,
          key,
          state: 'IN_PROGRESS',
          claimToken: idempotencyKey.create.mock.calls[0]![0].data.claimToken,
        },
      });
    } finally {
      await app.close();
    }
  });

  it.each([
    ['before opening', new Date(open.openedAt.getTime() - 1), 500],
    ['exactly at closing', open.closesAt, 422],
  ] as const)('rejects withdrawal %s without effects', async (_label, now, status) => {
    const { app, repo, enqueue, send, idempotencyKey } = await setup();
    try {
      jest.mocked(app.get(DatabaseClock).now).mockResolvedValue(now);
      repo.withdraw.mockResolvedValue({ ...withdrawn, withdrawnAt: now, updatedAt: now });
      const response = await send().expect(status);
      if (status === 422) expect(response.body.details[0].code).toBe('AGGREGATION_WINDOW_ENDED');
      else expect(response.body.code).toBe('INTERNAL_ERROR');
      for (const effect of [repo.withdraw, repo.leave, enqueue, idempotencyKey.updateMany])
        expect(effect).not.toHaveBeenCalled();
      expect(idempotencyKey.deleteMany).toHaveBeenCalledTimes(1);
    } finally {
      await app.close();
    }
  });

  it.each([
    ['missing row', null],
    ['foreign tenant', otherTenant],
    ['different window', otherWindow],
    ['different product', otherProduct],
    ['closed window', { status: 'READY' }],
    ['changed deadline', { closesAt: open.openedAt }],
    ['changed threshold', { minQuantity: open.minQuantity + 1 }],
    ['unchanged quantity', { totalQuantity: open.totalQuantity }],
    ['excess reduction', { totalQuantity: afterLeave.totalQuantity - 1n }],
    ['unchanged count', { demandCount: open.demandCount }],
    ['stale timestamp', { updatedAt: open.updatedAt }],
    ['stale version', { version: open.version }],
    ['skipped version', { version: afterLeave.version + 1 }],
    ['unexpected RFQ', { rfqId: issued.rfqId }],
    ['private cancellation reason', { cancelReason: 'private cancellation' }],
  ] as const)('rejects a post-withdrawal %s before publication or completion', async (_, patch) => {
    const { app, findFirst, updateMany, enqueue, send, idempotencyKey, transaction } =
      await setup();
    try {
      findFirst.mockResolvedValueOnce(patch && { ...afterLeave, ...patch });
      const response = await send().expect(500);
      expect(response.body).toStrictEqual({
        code: 'INTERNAL_ERROR',
        message: 'An unexpected error occurred',
        path: url,
        correlationId: expect.any(String),
        timestamp: expect.any(String),
      });
      await expect(transaction.mock.results.at(-1)!.value).rejects.toMatchObject({
        code: 'INTERNAL_ERROR',
      });
      expect(updateMany).toHaveBeenCalledTimes(1);
      expect(findFirst).toHaveBeenCalledTimes(1);
      expect(enqueue).not.toHaveBeenCalled();
      expect(idempotencyKey.updateMany).not.toHaveBeenCalled();
      expect(idempotencyKey.deleteMany).toHaveBeenCalledWith({
        where: {
          organizationId: buyer.organizationId,
          endpoint: WITHDRAW_DEMAND_ENDPOINT,
          key,
          state: 'IN_PROGRESS',
          claimToken: idempotencyKey.create.mock.calls[0]![0].data.claimToken,
        },
      });

      await send().expect(200);
      expect(enqueue).toHaveBeenCalledTimes(1);
      expect(idempotencyKey.updateMany).toHaveBeenCalledTimes(1);
    } finally {
      await app.close();
    }
  });

  it.each([
    ['partial', 2, 7n, 1],
    ['final', 1, 0n, 0],
  ] as const)('preserves exact totals on a %s withdrawal', async (_, count, remaining, left) => {
    const { app, repo, findFirst, updateMany, enqueue, send, idempotencyKey } = await setup();
    try {
      const quantity = 5;
      const locked = { ...open, totalQuantity: remaining + BigInt(quantity), demandCount: count };
      repo.lockWindow.mockResolvedValue(locked);
      repo.findDemand.mockResolvedValue({ ...demand, quantity });
      repo.lockDemand.mockResolvedValue({ ...demand, quantity });
      repo.withdraw.mockResolvedValue({ ...withdrawn, quantity });
      const change = {
        totalQuantity: remaining,
        demandCount: left,
        updatedAt: withdrawn.updatedAt,
        status: 'OPEN',
        version: locked.version + 1,
      };
      findFirst.mockResolvedValue({ ...locked, ...change });

      await send().expect(200);
      const where = { organizationId: buyer.organizationId, id: locked.id };
      expect(updateMany).toHaveBeenCalledWith({
        where: { ...where, status: 'OPEN', version: locked.version },
        data: change,
      });
      expect(findFirst).toHaveBeenCalledWith({ where });
      expect(updateMany.mock.invocationCallOrder[0]).toBeLessThan(
        findFirst.mock.invocationCallOrder[0]!,
      );
      expect(findFirst.mock.invocationCallOrder[0]).toBeLessThan(
        enqueue.mock.invocationCallOrder[0]!,
      );
      expect(enqueue.mock.calls[0]![1]).toMatchObject({
        eventName: 'DEMAND_WITHDRAWN',
        payload: { quantity },
      });
      for (const effect of [updateMany, findFirst, enqueue, idempotencyKey.updateMany])
        expect(effect).toHaveBeenCalledTimes(1);
    } finally {
      await app.close();
    }
  });

  it('allows withdrawal exactly at opening', async () => {
    const { app, repo, send, client, findFirst } = await setup();
    try {
      const now = open.openedAt;
      findFirst.mockResolvedValue({ ...afterLeave, updatedAt: now });
      jest.mocked(app.get(DatabaseClock).now).mockResolvedValue(now);
      repo.withdraw.mockResolvedValue({ ...withdrawn, withdrawnAt: now, updatedAt: now });
      await send().expect(200);
      expect(repo.leave).toHaveBeenCalledWith(client, open, demand.quantity, now);
    } finally {
      await app.close();
    }
  });

  it('withdraws once and replays the completed receipt', async () => {
    const { app, repo, client, enqueue, send, idempotencyKey, duplicate, retained, reread } =
      await setupWithLocks([target]);
    try {
      const view = toDemandView(withdrawn);
      const first = await send().expect(200);
      expect(first.body).toStrictEqual({ ...view, receiptTag });
      const receipt = idempotencyKey.updateMany.mock.calls[0]![0].data;
      expect(receipt).toMatchObject({
        state: 'COMPLETED',
        responseBody: view,
        responseStatus: 200,
      });
      expect(receipt.responseBody).toStrictEqual(view);
      repo.findDemand.mockResolvedValue(withdrawn);
      idempotencyKey.create.mockRejectedValue(duplicate);
      idempotencyKey.findFirst.mockResolvedValue({ ...retained, ...receipt });
      await send().expect(200, first.body);
      const refreshed = await send(authorization + '2').expect(200);
      expect(refreshed.body).toStrictEqual({ ...view, receiptTag });
      expect(refreshed.body.receiptTag).not.toBe(first.body.receiptTag);
      expect(repo.lockWindow).toHaveBeenCalledWith(client, buyer.organizationId, open.id);
      expect(repo.lockDemand).toHaveBeenCalledWith(client, buyer.organizationId, demand.id);
      expect(repo.lockDemand).toHaveBeenCalledTimes(1);
      const locks = client.$queryRaw.mock.calls.filter(([sql]) =>
        sql.join('?').includes('FROM demand_request'),
      );
      expect(locks).toHaveLength(1);
      const [sql, ...values] = locks[0]!;
      expect(sql.join('?').replace(/\s+/g, ' ').trim()).toBe(
        'SELECT organization_id AS "organizationId", id FROM demand_request WHERE organization_id = ? AND id = ? FOR UPDATE',
      );
      expect(values).toEqual([target.organizationId, target.id]);
      expect(reread).toHaveBeenCalledTimes(1);
      expect(reread).toHaveBeenCalledWith({ where: target });
      const lockIndex = client.$queryRaw.mock.calls.indexOf(locks[0]!);
      expect(client.$queryRaw.mock.invocationCallOrder[lockIndex]!).toBeLessThan(
        reread.mock.invocationCallOrder[0]!,
      );
      expect(repo.withdraw).toHaveBeenCalledWith(client, demand, {
        by: buyer.userId,
        reason: reason.reason,
        at: withdrawn.withdrawnAt,
      });
      expect(repo.leave).toHaveBeenCalledWith(client, open, demand.quantity, withdrawn.withdrawnAt);
      expect(enqueue).toHaveBeenCalledWith(client, {
        eventName: 'DEMAND_WITHDRAWN',
        aggregateId: demand.id,
        organizationId: buyer.organizationId,
        occurredAt: withdrawn.withdrawnAt,
        payload: {
          demandId: demand.id,
          aggregationId: open.id,
          organizationId: buyer.organizationId,
          productId: demand.productId,
          quantity: demand.quantity,
          withdrawnBy: buyer.userId,
          withdrawnAt: view.withdrawnAt,
        },
      });
      for (const effect of [repo.withdraw, repo.leave, enqueue, idempotencyKey.updateMany])
        expect(effect).toHaveBeenCalledTimes(1);
      expect(repo.lockWindow).toHaveBeenCalledTimes(1);
      expect(idempotencyKey.deleteMany).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });
});

describe('cancellation under lock', () => {
  const url = `${path}/${issued.id}/cancel`;
  const key = 'test-cancellation-key';
  const ready = {
    ...cancelled,
    status: 'READY',
    cancelledAt: null,
    cancelledBy: null,
    cancelReason: null,
    demandIdsSha256: 'a'.repeat(64),
    version: cancel.expectedVersion,
  };
  const after = { ...cancelled, demandIdsSha256: ready.demandIdsSha256 };
  const view = toAggregationView(cancelled, undefined);

  async function setup() {
    const state = completedStore(cancel, issued.id, 200, view);
    const app = await startApp(enabled, { ...buyer, path: url }, { grants, store: state.store });
    const repo = Object.assign(jest.mocked(app.get(DemandRepository)), {
      lockWindow: jest.fn().mockResolvedValue(ready),
      cancelWindow: jest.fn(),
      aggregationAfter: jest.fn().mockResolvedValue(after),
    });
    repo.findAggregation.mockResolvedValue(ready);
    const enqueue = jest.fn();
    state.client.$queryRaw.mockResolvedValue([{ held: 1 }]);
    Object.assign(app.get(PrismaService), { transaction: state.transaction });
    Object.assign(app.get(EventPublisher), { enqueue });
    Object.assign(app.get(DatabaseClock), {
      now: jest.fn().mockResolvedValue(cancelled.cancelledAt),
    });
    const send = (credential = authorization) =>
      request(app.getHttpServer())
        .post(url)
        .set('Authorization', credential)
        .set('Idempotency-Key', key)
        .send(cancel);
    return { ...state, app, repo, enqueue, send };
  }

  it('requires a bearer credential before claiming a cancellation key', async () => {
    const { app, repo, idempotencyKey, enqueue } = await setup();
    try {
      const response = await request(app.getHttpServer())
        .post(url)
        .set('Idempotency-Key', key)
        .send(cancel)
        .expect(403);
      expect(response.body).not.toHaveProperty('receiptTag');
      for (const effect of [idempotencyKey.create, repo.cancelWindow, enqueue])
        expect(effect).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it.each([
    ['another READY window', { id: 'AGG_other' }],
    ['another stale window', { id: 'AGG_other', version: issued.version }],
    ['another lifecycle state on a different window', { id: 'AGG_other', status: 'OPEN' }],
    ['another organization', { organizationId: 'ORG-B' }],
  ] as const)('rejects %s before mutation or disclosure', async (_label, patch) => {
    const { app, repo, client, enqueue, send, idempotencyKey } = await setup();
    try {
      repo.lockWindow.mockResolvedValue({ ...ready, ...patch });
      const response = await send().expect(404);
      expect(response.body).toStrictEqual({
        code: 'NOT_FOUND',
        message: 'DemandAggregation not found',
        path: url,
        correlationId: expect.any(String),
        timestamp: expect.any(String),
      });
      expect(repo.lockWindow).toHaveBeenCalledWith(client, buyer.organizationId, issued.id);
      for (const effect of [
        repo.cancelWindow,
        repo.aggregationAfter,
        enqueue,
        idempotencyKey.updateMany,
      ])
        expect(effect).not.toHaveBeenCalled();
      expect(idempotencyKey.deleteMany).toHaveBeenCalledWith({
        where: {
          organizationId: buyer.organizationId,
          endpoint: CANCEL_AGGREGATION_ENDPOINT,
          key,
          state: 'IN_PROGRESS',
          claimToken: idempotencyKey.create.mock.calls[0]![0].data.claimToken,
        },
      });
    } finally {
      await app.close();
    }
  });

  it.each([
    { ...ready, version: issued.version },
    { ...ready, ...issued },
  ])(
    'rejects a stale version of the requested $status window before lifecycle checks',
    async (locked) => {
      const { app, repo, enqueue, send, idempotencyKey } = await setup();
      try {
        repo.lockWindow.mockResolvedValue(locked);
        const response = await send().expect(409);
        expect(response.body.code).toBe('OPTIMISTIC_LOCK_FAILED');
        expect(response.text).not.toContain(issued.rfqId);
        expect(repo.cancelWindow).not.toHaveBeenCalled();
        expect(repo.aggregationAfter).not.toHaveBeenCalled();
        expect(enqueue).not.toHaveBeenCalled();
        expect(idempotencyKey.updateMany).not.toHaveBeenCalled();
        expect(idempotencyKey.deleteMany).toHaveBeenCalledTimes(1);
      } finally {
        await app.close();
      }
    },
  );

  it.each([
    { id: 'AGG_other' },
    { organizationId: 'ORG-B' },
    { productId: 'PRD_other' },
    { status: 'READY' },
    { version: ready.version },
    { totalQuantity: 13n },
    { demandCount: ready.demandCount + 1 },
    { demandIdsSha256: null },
    { windowHours: 12 },
    { minQuantity: 11 },
    { shortfallPolicy: 'REFER' },
    { settingVersion: null },
    { openedAt: new Date(issued.openedAt.getTime() + 1) },
    { closesAt: new Date(issued.closesAt.getTime() - 1) },
    { closedAt: new Date(issued.closedAt.getTime() + 1) },
    { closedAt: new Date(cancelled.cancelledAt!.getTime() + 1) },
    { extensionCount: 1 },
    { cancelledBy: 'USR_2' },
    { cancelledAt: null },
    { cancelReason: 'other reason' },
    { closedAt: null },
    { rfqId: issued.rfqId },
  ])('aborts on a mismatched cancellation reread %p', async (patch) => {
    const { app, repo, enqueue, send, idempotencyKey, transaction } = await setup();
    try {
      repo.aggregationAfter.mockResolvedValue({ ...after, ...patch });
      const response = await send().expect(500);
      expect(response.body).toStrictEqual({
        code: 'INTERNAL_ERROR',
        message: 'An unexpected error occurred',
        path: url,
        correlationId: expect.any(String),
        timestamp: expect.any(String),
      });
      for (const value of [
        'ORG-B',
        'AGG_other',
        'PRD_other',
        'USR_2',
        'other reason',
        cancel.reason,
        issued.rfqId,
        ready.demandIdsSha256,
      ])
        expect(response.text).not.toContain(value);
      // The write transaction itself must reject, even if a later HTTP check would also fail.
      await expect(transaction.mock.results.at(-1)!.value).rejects.toMatchObject({
        code: 'INTERNAL_ERROR',
      });
      expect(repo.cancelWindow).toHaveBeenCalledTimes(1);
      expect(enqueue).not.toHaveBeenCalled();
      expect(idempotencyKey.updateMany).not.toHaveBeenCalled();
      expect(idempotencyKey.deleteMany).toHaveBeenCalledTimes(1);
    } finally {
      await app.close();
    }
  });

  it.each(invalidCancellationTimelines)(
    'rejects an impossible timeline even when both reads agree %p',
    async (patch) => {
      const { app, repo, enqueue, send, idempotencyKey, transaction } = await setup();
      try {
        repo.lockWindow.mockResolvedValue({ ...ready, ...patch });
        repo.aggregationAfter.mockResolvedValue({ ...after, ...patch });
        const response = await send().expect(500);
        expect(response.body.code).toBe('INTERNAL_ERROR');
        await expect(transaction.mock.results.at(-1)!.value).rejects.toMatchObject({
          code: 'INTERNAL_ERROR',
        });
        expect(enqueue).not.toHaveBeenCalled();
        expect(idempotencyKey.updateMany).not.toHaveBeenCalled();
        expect(idempotencyKey.deleteMany).toHaveBeenCalledTimes(1);
      } finally {
        await app.close();
      }
    },
  );

  it('accepts cancellation at the instant an extended window actually ended', async () => {
    const { app, repo, enqueue, send, idempotencyKey } = await setup();
    try {
      const extended = {
        windowHours: 12,
        extensionCount: 1,
        settingVersion: null,
        closedAt: cancelled.cancelledAt,
      };
      repo.lockWindow.mockResolvedValue({ ...ready, ...extended });
      const row = { ...after, ...extended };
      repo.aggregationAfter.mockResolvedValue({
        ...row,
        openedAt: new Date(row.openedAt),
        closesAt: new Date(row.closesAt),
        closedAt: new Date(extended.closedAt!),
      });
      expect((await send().expect(200)).body).toStrictEqual({
        ...toAggregationView(row, undefined),
        receiptTag,
      });
      expect(enqueue).toHaveBeenCalledTimes(1);
      expect(idempotencyKey.updateMany).toHaveBeenCalledTimes(1);
    } finally {
      await app.close();
    }
  });

  it('cancels the requested window once across a retry', async () => {
    const { app, repo, client, enqueue, send, idempotencyKey, duplicate, retained } = await setup();
    try {
      useWindowLock(app, client, ready);
      Object.assign(client, {
        demandAggregation: { findFirst: jest.fn().mockResolvedValue(ready) },
      });
      const first = await send().expect(200);
      expect(first.body).toStrictEqual({ ...view, receiptTag });
      const receipt = idempotencyKey.updateMany.mock.calls[0]![0].data;
      expect(receipt).toMatchObject({
        state: 'COMPLETED',
        responseBody: view,
        responseStatus: 200,
      });
      repo.findAggregation.mockResolvedValue(cancelled);
      idempotencyKey.create.mockRejectedValue(duplicate);
      idempotencyKey.findFirst.mockResolvedValue({ ...retained, ...receipt });
      expect(receipt.responseBody).toStrictEqual(view);
      await send().expect(200, first.body);
      const refreshed = await send(authorization + '2').expect(200);
      expect(refreshed.body).toStrictEqual({ ...view, receiptTag });
      expect(refreshed.body.receiptTag).not.toBe(first.body.receiptTag);
      expect(repo.cancelWindow).toHaveBeenCalledWith(client, ready, {
        by: buyer.userId,
        reason: cancel.reason,
        at: cancelled.cancelledAt,
      });
      expect(enqueue).toHaveBeenCalledWith(
        client,
        expect.objectContaining({
          eventName: 'AGGREGATION_CANCELLED',
          aggregateId: issued.id,
          organizationId: buyer.organizationId,
          payload: expect.objectContaining({
            aggregationId: issued.id,
            productId: issued.productId,
          }),
        }),
      );
      for (const effect of [repo.cancelWindow, enqueue, idempotencyKey.updateMany])
        expect(effect).toHaveBeenCalledTimes(1);
      expect(repo.lockWindow).toHaveBeenCalledTimes(1);
      expect(idempotencyKey.deleteMany).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });
});

it('binds identical submissions in successive windows to their own claims across withdrawal', async () => {
  const { store, client, transaction, idempotencyKey, retained, duplicate } = completedStore(
    submit,
    undefined,
    201,
    toDemandView(demand),
  );
  const app = await startApp(procurementOnly, buyer, { store });
  try {
    const api = request(app.getHttpServer());
    const send = (key: string) =>
      api
        .post(requests)
        .set('Authorization', authorization)
        .set('Idempotency-Key', key)
        .send(submit);
    const repo = jest.mocked(app.get(DemandRepository));
    const enqueue = jest.fn();
    const join = jest.fn();
    const open = {
      ...issued,
      productId: submit.productId,
      status: 'OPEN',
      closedAt: null,
      rfqId: null,
    };
    const next = {
      ...open,
      id: 'AGG_2',
      openedAt: issued.closesAt,
      closesAt: cancelled.cancelledAt,
    };
    const insertDemand = jest.fn(
      async (_tx: unknown, data: Parameters<DemandRepository['insertDemand']>[1]) => {
        return insertedDemand(data);
      },
    );
    Object.assign(repo, {
      lockOpenWindow: jest.fn().mockResolvedValueOnce(open).mockResolvedValueOnce(next),
      insertDemand,
      join,
    });
    Object.assign(app.get(PrismaService), { transaction });
    Object.assign(app.get(EventPublisher), { enqueue });
    Object.assign(app.get(DatabaseClock), {
      now: jest.fn().mockResolvedValueOnce(open.openedAt).mockResolvedValueOnce(next.openedAt),
    });
    client.$queryRaw.mockResolvedValue([{ held: 1 }]);

    const submitOnce = async (key: string) => {
      const response = await send(key).expect(201);
      const row = { ...demand, ...insertDemand.mock.lastCall![1] };
      const snapshot = toDemandView(row);
      expect(response.body).toStrictEqual({ ...snapshot, receiptTag });
      const lease = idempotencyKey.create.mock.lastCall![0].data.claimToken;
      const scope = { organizationId: buyer.organizationId, endpoint: SUBMIT_DEMAND_ENDPOINT, key };
      expect(idempotencyKey.updateMany).toHaveBeenLastCalledWith({
        where: { ...scope, claimToken: lease, state: 'IN_PROGRESS' },
        data: expect.objectContaining({
          state: 'COMPLETED',
          claimToken: expect.any(String),
          responseBody: snapshot,
        }),
      });
      const claim = { ...retained, ...idempotencyKey.updateMany.mock.lastCall![0].data };
      return { key, lease, claim, row, receipt: response.body };
    };
    const first = await submitOnce('first-window');
    const second = await submitOnce('second-window');
    expect(first.row.aggregationId).toBe(open.id);
    expect(second.row.aggregationId).toBe(next.id);
    expect(first.row.id).not.toBe(second.row.id);
    repo.findDemand.mockImplementation(async (id) => {
      if (id === first.row.id) return { ...withdrawn, id };
      return id === second.row.id ? second.row : null;
    });
    idempotencyKey.create.mockRejectedValue(duplicate);
    const foreign = completedTargetToken('ORG-B', SUBMIT_DEMAND_ENDPOINT, first.key, first.row.id);
    for (const [key, claim] of [
      [first.key, { ...first.claim, responseBody: second.claim.responseBody }],
      [second.key, { ...second.claim, responseBody: first.claim.responseBody }],
      [first.key, second.claim],
      [first.key, { ...first.claim, claimToken: first.lease }],
      [first.key, { ...first.claim, claimToken: foreign }],
    ] as const) {
      idempotencyKey.findFirst.mockResolvedValueOnce(claim);
      const denied = await send(key).expect(500);
      expect(denied.body.code).toBe('INTERNAL_ERROR');
      for (const value of [submit.note, first.row.id, second.row.id])
        expect(denied.text).not.toContain(value);
    }
    expect(repo.findDemand).not.toHaveBeenCalled();
    for (const { key, claim, receipt } of [first, second]) {
      idempotencyKey.findFirst.mockResolvedValueOnce(claim);
      const replay = await send(key).expect(201);
      expect(replay.body).toStrictEqual(receipt);
    }
    for (const effect of [insertDemand, join, enqueue, idempotencyKey.updateMany])
      expect(effect).toHaveBeenCalledTimes(2);
    expect(idempotencyKey.deleteMany).not.toHaveBeenCalled();
  } finally {
    await app.close();
  }
});

it.each([
  ...commands,
  {
    url: settings,
    view: settingView,
    role: grants.PROCUREMENT_AGGREGATION_SETTING_ROLES,
    body: setting,
    changed: { ...setting, minQuantity: 5 },
    id: undefined,
    status: 201,
  },
])(
  'checks current grants and ownership before fresh, conflicting and replayed keys on $url',
  async ({ url, role, body, changed, id, status, view }) => {
    const roles = [role];
    const { store, existing, transaction, duplicate, idempotencyKey } = completedStore(
      body,
      id,
      status,
      view,
    );
    const execute = jest.spyOn(store, 'execute');
    const context = { ...buyer, roles, path: url };
    const app = await startApp(enabled, context, { grants, store });
    try {
      const api = request(app.getHttpServer());
      const send = (key: string, dto: object) =>
        api.post(url).set('Authorization', authorization).set('Idempotency-Key', key).send(dto);
      const demands = jest.mocked(app.get(DemandRepository));
      // A retry of submission must still return its original snapshot after withdrawal.
      demands.findDemand.mockResolvedValue(withdrawn);
      demands.findAggregation.mockResolvedValue(cancelled);
      const replay = await send(existing, body).expect(status);
      expect(replay.body).toStrictEqual({ ...view, receiptTag });
      const conflict = await send(existing, changed).expect(409);
      expect(conflict.body.code).toBe('IDEMPOTENCY_KEY_REUSED');

      jest.clearAllMocks();
      const otherGrants = Object.values(grants).filter((r) => r !== role);
      for (const remaining of [['SUPPLIER'], ['ORGANIZATION_ADMIN'], otherGrants]) {
        roles.splice(0, roles.length, ...remaining);
        const responses = [
          await send('fresh-key', body),
          await send(existing, changed),
          await send(existing, body),
        ];
        expect(responses.map((response) => response.status)).toEqual([403, 403, 403]);
        for (const response of responses) {
          expect(response.body.code).toBe('INSUFFICIENT_ROLE');
          expect(response.text).not.toContain(demand.note);
        }
      }
      for (const repo of [demands, app.get(AggregationSettingRepository)]) {
        for (const operation of Object.values(repo)) expect(operation).not.toHaveBeenCalled();
      }
      const find = id === demand.id ? demands.findDemand : demands.findAggregation;
      if (id) {
        roles.splice(0, roles.length, role);
        const resource = id === demand.id ? 'DemandRequest' : 'DemandAggregation';
        for (const [key, dto] of [
          [existing, changed],
          ['fresh-key', body],
          [existing, body],
        ] as const) {
          Object.assign(context, { organizationId: 'ORG-B', organizationIds: ['ORG-B'] });
          const foreign = await send(key, dto).expect(404);
          Object.assign(context, {
            organizationId: buyer.organizationId,
            organizationIds: buyer.organizationIds,
          });
          find.mockResolvedValueOnce(null);
          const missing = await send(key, dto).expect(404);
          for (const response of [foreign, missing]) {
            expect(response.body).toStrictEqual({
              code: 'NOT_FOUND',
              message: `${resource} not found`,
              path: url,
              correlationId: expect.any(String),
              timestamp: expect.any(String),
            });
          }
        }
        expect(find).toHaveBeenCalledWith(id);
      }
      expect(execute).not.toHaveBeenCalled();
      expect(transaction).not.toHaveBeenCalled();
      for (const operation of Object.values(idempotencyKey))
        expect(operation).not.toHaveBeenCalled();

      if (id) {
        // Visibility can change between the initial read and replay of a completed claim.
        idempotencyKey.create.mockImplementationOnce(async () => {
          find.mockResolvedValueOnce(null);
          throw duplicate;
        });
        const denied = await send(existing, body).expect(404);
        expect(denied.text).not.toContain(demand.note);
        expect(execute).toHaveBeenCalledTimes(1);
      }
    } finally {
      await app.close();
    }
  },
);

it('replays the original setting after a later version without reading or writing current settings', async () => {
  const body = { ...setting, expectedCurrentVersion: 1 };
  const view = { ...settingView, settingVersion: 2 };
  const { store, existing } = completedStore(body, undefined, 201, view);
  const roles = [grants.PROCUREMENT_AGGREGATION_SETTING_ROLES];
  const app = await startApp(enabled, { ...buyer, roles, path: settings }, { grants, store });
  try {
    const repo = jest.mocked(app.get(AggregationSettingRepository));
    repo.current.mockResolvedValue({ ...recordedSetting, version: 3, minQuantity: 500 });
    repo.byVersion.mockResolvedValue({ ...recordedSetting, version: 2 });
    const result = await request(app.getHttpServer())
      .post(settings)
      .set('Authorization', authorization)
      .set('Idempotency-Key', existing)
      .send(body)
      .expect(201);
    expect(result.body).toStrictEqual({ ...view, receiptTag });
    expect(repo.byVersion).toHaveBeenCalledWith(buyer.organizationId, 2);
    expect(repo.current).not.toHaveBeenCalled();
    expect(repo.record).not.toHaveBeenCalled();
  } finally {
    await app.close();
  }
});

it('rejects corrupted setting replays and rechecks the writer after a duplicate claim', async () => {
  const { store, existing, idempotencyKey, retained, duplicate } = completedStore(
    setting,
    undefined,
    201,
    settingView,
  );
  const roles = [grants.PROCUREMENT_AGGREGATION_SETTING_ROLES];
  const app = await startApp(enabled, { ...buyer, roles, path: settings }, { grants, store });
  try {
    const api = request(app.getHttpServer());
    const send = () =>
      api
        .post(settings)
        .set('Authorization', authorization)
        .set('Idempotency-Key', existing)
        .send(setting);
    const repo = jest.mocked(app.get(AggregationSettingRepository));
    const write = jest.spyOn(app.get(AggregationSettingService), 'record');
    const reject = async (responseBody: unknown, responseStatus = 201): Promise<void> => {
      idempotencyKey.findFirst.mockResolvedValueOnce({ ...retained, responseBody, responseStatus });
      const denied = await send().expect(500);
      expect(denied.body.code).toBe('INTERNAL_ERROR');
      expect(denied.text).not.toContain('private extra');
      expect(denied.text).not.toContain('recordedAt');
    };
    const otherTerms = { windowHours: 300, minQuantity: 500, shortfallPolicy: 'CLOSE' };
    await reject({ ...settingView, ...otherTerms, settingVersion: 98, internal: 'private extra' });
    await reject(settingView, 200);
    await reject(null);
    for (const patch of [
      { settingVersion: null },
      { settingVersion: 98 },
      { windowHours: 300 },
      { minQuantity: 500 },
      { shortfallPolicy: 'CLOSE' },
      { recordedAt: null },
      { recordedAt: '2026-02-30T00:00:00.000Z' },
      { recordedAt: '2026-01-01T10:00:01.000Z' },
      { internal: 'private extra' },
    ])
      await reject({ ...settingView, ...patch });

    // A matching retained body and row must still belong to this caller and command.
    repo.byVersion.mockResolvedValueOnce(null);
    await reject(settingView);
    for (const patch of [{ organizationId: 'ORG-B' }, { recordedBy: 'USR_2' }]) {
      repo.byVersion.mockResolvedValueOnce({ ...recordedSetting, ...patch });
      await reject(settingView);
    }
    repo.byVersion.mockResolvedValueOnce({ ...recordedSetting, version: 98 });
    await reject({ ...settingView, settingVersion: 98 });
    for (const patch of [
      { windowHours: 300 },
      { minQuantity: 500 },
      { shortfallPolicy: 'CLOSE' },
    ]) {
      repo.byVersion.mockResolvedValueOnce({ ...recordedSetting, ...patch });
      await reject({ ...settingView, ...patch });
    }
    repo.byVersion.mockClear();
    idempotencyKey.create.mockImplementationOnce(async () => {
      roles.length = 0;
      throw duplicate;
    });
    await send().expect(403);
    expect(repo.byVersion).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    expect(idempotencyKey.deleteMany).not.toHaveBeenCalled();
  } finally {
    await app.close();
  }
});

it.each(commands)(
  'rejects corrupted completed claims without disclosing or executing $url',
  async ({ url, role, body, id, status, view, corrupt, mismatches }) => {
    const { store, existing, idempotencyKey, retained, duplicate } = completedStore(
      body,
      id,
      status,
      view,
    );
    const roles = [role];
    const app = await startApp(enabled, { ...buyer, roles, path: url }, { grants, store });
    try {
      const api = request(app.getHttpServer());
      const send = () =>
        api
          .post(url)
          .set('Authorization', authorization)
          .set('Idempotency-Key', existing)
          .send(body);
      const repo = jest.mocked(app.get(DemandRepository));
      repo.findDemand.mockResolvedValue(withdrawn);
      repo.findAggregation.mockResolvedValue(cancelled);
      const service = app.get(DemandService);
      const writes = [
        jest.spyOn(service, 'submit'),
        jest.spyOn(service, 'withdraw'),
        jest.spyOn(service, 'cancelAggregation'),
      ];
      const reject = async (responseBody: unknown, responseStatus = status): Promise<void> => {
        idempotencyKey.findFirst.mockResolvedValueOnce({
          ...retained,
          responseBody,
          responseStatus,
        });
        const denied = await send().expect(500);
        expect(denied.body.code).toBe('INTERNAL_ERROR');
        for (const value of [submit.note, reason.reason, 'private extra', 'ORG-B', issued.rfqId])
          expect(denied.text).not.toContain(value);
      };
      await reject(view, 202);
      await reject(null);
      for (const patch of [
        ...corrupt,
        { organizationId: 'ORG-B' },
        { internal: 'private extra' },
      ]) {
        await reject({ ...view, ...patch });
      }
      // Even a well-formed response matching a real row must prove this caller's command.
      for (const patch of mismatches) {
        if (id === issued.id) {
          const row = { ...cancelled, ...patch };
          repo.findAggregation.mockResolvedValue(row);
          await reject(toAggregationView(row, undefined));
        } else {
          const row = { ...(id ? withdrawn : demand), ...patch };
          repo.findDemand.mockResolvedValue(row);
          await reject(toDemandView(row));
        }
      }
      repo.findDemand.mockResolvedValue(demand);
      repo.findAggregation.mockResolvedValue(cancelled);
      idempotencyKey.create.mockImplementationOnce(async () => {
        roles.length = 0;
        throw duplicate;
      });
      await send().expect(403);
      for (const write of writes) expect(write).not.toHaveBeenCalled();
      expect(idempotencyKey.deleteMany).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  },
);
