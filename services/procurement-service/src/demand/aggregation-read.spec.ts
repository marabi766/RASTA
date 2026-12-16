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
import { loadProcurementEnv } from '../config/env';
import type { PrismaService } from '../prisma/prisma.service';
import { ENV } from '../tokens';
import { AggregationSettingController } from '../setting/setting.controller';
import { AggregationSettingRepository } from '../setting/setting.repository';
import { AggregationSettingService } from '../setting/setting.service';
import { hashRequest, IdempotencyStore } from '../shared/idempotency';
import { AggregationController, DemandController } from './demand.controller';
import { DemandRepository } from './demand.repository';
import { DemandService } from './demand.service';
import { aggregationViewSchema } from './dto';

const buyer: RequestContext = {
  requestId: 'req-1',
  correlationId: 'corr-1',
  startedAt: 0,
  authType: 'USER',
  roles: ['PROCUREMENT_USER'],
  organizationId: 'ORG-A',
  organizationIds: ['ORG-A'],
  userId: 'USR_1',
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
const settings = '/v1/aggregation-settings';
const submit = { productId: 'PRD_01JABCDEFGHJKMNPQRSTVWXYZ3', quantity: 1 };
const reason = { expectedVersion: 1, reason: 'test reason' };
const setting = {
  windowHours: 24,
  minQuantity: 10,
  shortfallPolicy: 'CLOSE',
  expectedCurrentVersion: null,
};
const demand = {
  ...submit,
  id: 'DMR_1',
  organizationId: issued.organizationId,
  aggregationId: issued.id,
  submittedAt: issued.openedAt,
  status: 'SUBMITTED',
  version: 1,
  note: 'buyer private note',
  withdrawnAt: null,
  withdrawReason: null,
};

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
      AggregationSettingService,
      {
        provide: AggregationSettingRepository,
        useValue: { current: jest.fn(), record: jest.fn() },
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
              visible: (stored: typeof demand) => Promise<void>,
            ) => {
              await visible(demand);
              return { result: demand, executed: false };
            },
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
            .mockResolvedValue([issued, { ...issued, id: 'AGG_2', rfqId: 'RFQ_2' }]),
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
        () => api.post(requests).send(submit),
        () => api.post(`${requests}/${demand.id}/withdraw`).send(reason),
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

it.each([
  {
    url: requests,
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
    status: 200,
  },
  {
    url: `${path}/${issued.id}/cancel`,
    role: grants.PROCUREMENT_RFQ_ISSUER_ROLES,
    body: reason,
    changed: { ...reason, reason: 'changed reason' },
    id: issued.id,
    status: 200,
  },
  {
    url: settings,
    role: grants.PROCUREMENT_AGGREGATION_SETTING_ROLES,
    body: setting,
    changed: { ...setting, minQuantity: 5 },
    id: undefined,
    status: 201,
  },
])(
  'checks current grants and ownership before fresh, conflicting and replayed keys on $url',
  async ({ url, role, body, changed, id, status }) => {
    const roles = [role];
    const existing = 'existing-key';
    const duplicate = Object.assign(new Error('duplicate'), { code: 'P2002' });
    const idempotencyKey = {
      create: jest.fn(async ({ data }: { data: { key: string } }) => {
        if (data.key === existing) throw duplicate;
      }),
      findFirst: jest.fn().mockResolvedValue({
        state: 'COMPLETED',
        expiresAt: new Date('2099-01-01T00:00:00Z'),
        requestHash: hashRequest({ caller: buyer.userId, body: id ? { id, ...body } : body }),
        responseBody: { id: id ?? demand.id, note: demand.note },
        responseStatus: status,
      }),
      deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
    };
    const client = { idempotencyKey, $queryRaw: jest.fn() };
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
    const execute = jest.spyOn(store, 'execute');
    const context = { ...buyer, roles, path: url };
    const app = await startApp(enabled, context, { grants, store });
    try {
      const api = request(app.getHttpServer());
      const send = (key: string, dto: object) =>
        api.post(url).set('Idempotency-Key', key).send(dto);
      const replay = await send(existing, body).expect(status);
      expect(replay.body.note).toBe(demand.note);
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
      const demands = jest.mocked(app.get(DemandRepository));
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
