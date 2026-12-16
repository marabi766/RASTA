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
import { AggregationController } from './demand.controller';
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
const disabled = JSON.stringify({ provinceId: 'test', modules: ['procurement'] });
const mixed = JSON.stringify({ provinceId: 'test', modules: ['procurement', 'rfq', 'rewards'] });
const path = '/v1/aggregations';

async function startReads(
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
    controllers: [AggregationController],
    providers: [
      DemandService,
      ProcurementAccess,
      AllExceptionsFilter,
      {
        provide: EXCEPTION_FILTER_LOGGER,
        useValue: { debug: jest.fn(), warn: jest.fn(), error: jest.fn() },
      },
      { provide: ENV, useValue: env },
      {
        provide: DemandRepository,
        useValue: {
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
  { name: 'procurement only', profile: disabled, expected: null },
  { name: 'missing', profile: undefined, expected: null },
  { name: 'invalid JSON', profile: '{', expected: null },
  { name: 'procurement off', profile: '{"provinceId":"test","modules":["rfq"]}', expected: null },
  {
    name: 'legacy flags',
    profile: '{"capabilities":{"procurement":true,"rfq":true}}',
    expected: null,
  },
  { name: 'missing province', profile: '{"modules":["procurement","rfq"]}', expected: null },
  {
    name: 'empty province',
    profile: '{"provinceId":"","modules":["procurement","rfq"]}',
    expected: null,
  },
  {
    name: 'string modules',
    profile: '{"provinceId":"test","modules":"procurement,rfq"}',
    expected: null,
  },
  {
    name: 'duplicate module',
    profile: '{"provinceId":"test","modules":["procurement","rfq","rfq"]}',
    expected: null,
  },
  {
    name: 'unknown module',
    profile: '{"provinceId":"test","modules":["procurement","rfq","extra"]}',
    expected: null,
  },
  {
    name: 'extra flag',
    profile: '{"provinceId":"test","modules":["procurement","rfq"],"rfq":true}',
    expected: null,
  },
])(
  'projects an already issued window on list and detail with profile $name',
  async ({ profile, expected }) => {
    const app = await startReads(profile, buyer);
    try {
      const api = request(app.getHttpServer());
      const override = expected ? disabled : enabled;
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
  const app = await startReads(mixed, context);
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
