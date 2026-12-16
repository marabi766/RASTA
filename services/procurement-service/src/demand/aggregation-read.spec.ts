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
import { ENV } from '../tokens';
import { AggregationSettingController } from '../setting/setting.controller';
import { AggregationSettingRepository } from '../setting/setting.repository';
import { AggregationSettingService } from '../setting/setting.service';
import { IdempotencyStore } from '../shared/idempotency';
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
): Promise<INestApplication> {
  const env = loadProcurementEnv({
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
        useValue: {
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
      const reason = { expectedVersion: 1, reason: 'test reason' };
      const calls = [
        () => api.get(requests),
        () => api.get(`${requests}/${demand.id}`),
        () => api.get(path),
        () => api.get(`${path}/${issued.id}`),
        () => api.get(settings),
        () => api.post(requests).send(submit),
        () => api.post(`${requests}/${demand.id}/withdraw`).send(reason),
        () => api.post(`${path}/${issued.id}/cancel`).send(reason),
        () =>
          api.post(settings).send({
            windowHours: 24,
            minQuantity: 10,
            shortfallPolicy: 'CLOSE',
            expectedCurrentVersion: null,
          }),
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
