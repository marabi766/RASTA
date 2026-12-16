import 'reflect-metadata';
import { randomBytes } from 'node:crypto';
import { VersioningType, type INestApplication } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import {
  AllExceptionsFilter,
  AUTH_OPTIONS,
  AuthGuard,
  EXCEPTION_FILTER_LOGGER,
  RequestContextMiddleware,
  RolesGuard,
} from '@rasta/nest-common';
import request from 'supertest';
import { ProcurementAccess } from '../access/access';
import { loadProcurementEnv } from '../config/env';
import { EventPublisher } from '../events/publisher';
import { PrismaService } from '../prisma/prisma.service';
import { QuotationController } from '../quotation/quotation.controller';
import { QuotationRepository, type ReceiptSnapshot } from '../quotation/quotation.repository';
import { QuotationService } from '../quotation/quotation.service';
import { DatabaseClock } from '../shared/clock';
import { IdempotencyStore } from '../shared/idempotency';
import { ENV } from '../tokens';
import { AggregationRfqController, RfqController } from './rfq.controller';
import { RfqRepository } from './rfq.repository';
import { RfqService } from './rfq.service';

const buyer = 'ORG_BUYER';
const supplier = 'ORG_01H00000000000000000000000';
const otherSupplier = 'ORG_01H00000000000000000000001';
const rfqId = 'RFQ_01H00000000000000000000000';
const quotationId = 'QOT_01H00000000000000000000000';
const rfq = {
  id: rfqId,
  organizationId: buyer,
  issuedAt: new Date(),
  quotationClosingAt: new Date(),
};
const detail = `/v1/rfqs/${rfqId}`;
const mine = `${detail}/quotations/mine`;
const issue = '/v1/aggregations/AGG_01H00000000000000000000000/rfq';
const issueBody = {
  expectedVersion: 1,
  procurementNature: 'INQUIRY',
  quotationClosingAt: '2030-01-01T00:00:00.000Z',
  criteria: [
    {
      code: 'PRICE',
      label: 'Price',
      weightBp: 10000,
      scoringMethod: 'MANUAL_SCORE',
      maxScore: 100,
    },
  ],
  invitedSupplierOrganizationIds: [supplier],
};
const quote = {
  content: {
    unitPriceMinor: '82912345',
    answers: [{ criterionCode: 'PRICE', answer: 'sealed answer' }],
  },
};
const routes: ['get' | 'post' | 'put', string, string, number, object?][] = [
  ['get', '/v1/rfqs?side=BUYER', buyer, 200],
  ['get', '/v1/rfqs?side=SUPPLIER', supplier, 200],
  ['get', detail, buyer, 200],
  ['get', mine, supplier, 204],
  ['post', issue, buyer, 201, issueBody],
  ['put', mine, supplier, 200, quote],
  ['put', mine, supplier, 200, { ...quote, expectedRevision: 1 }],
  ['post', `${mine}/withdraw`, supplier, 200, { expectedRevision: 1 }],
  ['post', `${detail}/close`, buyer, 200],
  ['post', `${detail}/cancel`, buyer, 200, { expectedVersion: 1, reasonCode: 'BUYER_REQUEST' }],
];

function profile(...modules: string[]): string {
  return JSON.stringify({ provinceId: 'test', modules });
}

async function start(raw?: string, supplierRoles = ['SUPPLIER']) {
  const env = loadProcurementEnv({
    KAFKA_BROKERS: 'localhost:9092',
    OIDC_ISSUER_URL: 'http://localhost:8080/realms/rasta',
    OIDC_JWKS_URI: 'http://localhost:8080/realms/rasta/protocol/openid-connect/certs',
    OIDC_AUDIENCE: 'rasta-api',
    INTERNAL_TOKEN_SECRET: randomBytes(24).toString('hex'),
    DATABASE_URL: 'postgresql://localhost:5433/rasta_procurement',
    RASTA_PROVINCE_PROFILE: raw,
  });
  const tokenVerifier = {
    verifyUserToken: async (organizationId: string) => {
      const roles = [supplier, otherSupplier].includes(organizationId)
        ? supplierRoles
        : ['ORGANIZATION_ADMIN'];
      return {
        sub: 'person',
        rastaUserId: 'USR_TEST',
        organizationId,
        organizationIds: [organizationId],
        organizationRoles: roles.map((role) => `${organizationId}:${role}`),
        roles,
        username: 'test',
        expiresAt: Date.now() + 60_000,
      };
    },
  };
  // Simulate a cache hit, including the controller's real authorization check on replay.
  const execute = jest.fn(
    async (
      endpoint: string,
      _key: unknown,
      _body: unknown,
      _status: number,
      _work: unknown,
      visible: (stored: object) => Promise<void>,
    ) => {
      const result = endpoint.includes('/quotations/') ? { rfqId, quotationId } : { id: rfqId };
      await visible(result);
      return { result, executed: false };
    },
  );
  const repository = {
    listRfqs: jest.fn().mockResolvedValue([]),
    listInvited: jest.fn().mockResolvedValue([]),
    criteriaOf: jest.fn().mockResolvedValue(new Map()),
    invitationsOf: jest.fn().mockResolvedValue(new Map()),
    // Deliberately return the buyer's row even to a different tenant.
    findRfq: jest.fn().mockResolvedValue(rfq),
    buyerRecord: jest.fn().mockResolvedValue({ rfq, criteria: [] }),
    invitedRecord: jest.fn(async (org: string) => (org === supplier ? { rfq } : null)),
  };
  const findOwn = jest.fn().mockResolvedValue({ id: quotationId });
  const receiptSnapshot = jest.fn(
    async (_tx: unknown, org: string, id: string): Promise<ReceiptSnapshot | null> => {
      if (org !== supplier || id !== rfqId) return null;
      return {
        organizationId: buyer,
        invited: true,
        quotationId: null,
        status: null,
        revision: null,
        receivedAt: null,
        withdrawnAt: null,
        contentCommitment: null,
        receipt: null,
      };
    },
  );
  const enqueue = jest.fn();
  const transaction = async (work: (tx: object) => Promise<unknown>) => work({});
  const module = await Test.createTestingModule({
    controllers: [AggregationRfqController, RfqController, QuotationController],
    providers: [
      RfqService,
      ProcurementAccess,
      QuotationService,
      AllExceptionsFilter,
      { provide: ENV, useValue: env },
      { provide: AUTH_OPTIONS, useValue: { serviceName: 'procurement-service', tokenVerifier } },
      { provide: APP_GUARD, useClass: AuthGuard },
      { provide: APP_GUARD, useClass: RolesGuard },
      {
        provide: EXCEPTION_FILTER_LOGGER,
        useValue: { debug: jest.fn(), warn: jest.fn(), error: jest.fn() },
      },
      { provide: IdempotencyStore, useValue: { execute } },
      { provide: RfqRepository, useValue: repository },
      { provide: QuotationRepository, useValue: { findOwn, receiptSnapshot } },
      { provide: PrismaService, useValue: { transaction } },
      { provide: DatabaseClock, useValue: { now: () => rfq.issuedAt } },
      { provide: EventPublisher, useValue: { enqueue } },
    ],
  })
    .useMocker(() => ({}))
    .compile();
  const quotations = module.get(QuotationService);
  const receipt = jest.spyOn(quotations, 'readOwnReceipt');
  const hasher = jest.spyOn(quotations, 'requestHasher');
  const app = module.createNestApplication({ logger: false });
  app.enableVersioning({ type: VersioningType.URI });
  app.useGlobalFilters(module.get(AllExceptionsFilter));
  const context = new RequestContextMiddleware();
  app.use(context.use.bind(context));
  await app.init();
  return {
    app,
    execute,
    receiptSnapshot,
    enqueue,
    calls: [
      execute,
      receipt,
      hasher,
      findOwn,
      receiptSnapshot,
      enqueue,
      ...Object.values(repository),
    ],
  };
}

function api(app: INestApplication, org: string) {
  return request
    .agent(app.getHttpServer())
    .set('Authorization', `Bearer ${org}`)
    .set('Idempotency-Key', 'test-key');
}

it('conceals foreign invitations on receipt reads and audits only the related denial', async () => {
  const { app, receiptSnapshot, enqueue } = await start(profile('procurement', 'rfq'), [
    'FLEET_MANAGER',
  ]);
  try {
    const client = api(app, supplier);
    const invited = await client.get(mine);
    expect(enqueue).toHaveBeenCalledTimes(1);
    const uninvited = await api(app, otherSupplier).get(mine);
    const absent = mine.replace(rfqId, 'RFQ_01H00000000000000000000001');
    const missing = await client.get(absent);
    receiptSnapshot.mockResolvedValueOnce(null);
    const revoked = await client.get(mine);
    for (const response of [invited, uninvited, revoked, missing]) {
      expect(response.status).toBe(404);
      expect(response.body).toStrictEqual({
        code: 'NOT_FOUND',
        message: 'Rfq not found',
        path: response === missing ? absent : mine,
        correlationId: expect.any(String),
        timestamp: expect.any(String),
      });
    }
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(enqueue).toHaveBeenCalledWith(expect.anything(), {
      eventName: 'QUOTATION_ACCESSED',
      aggregateId: rfqId,
      organizationId: buyer,
      occurredAt: rfq.issuedAt,
      payload: {
        rfqId,
        organizationId: buyer,
        action: 'READ_OWN_RECEIPT',
        outcome: 'DENIED',
        accessedAt: rfq.issuedAt.toISOString(),
      },
    });
  } finally {
    await app.close();
  }
});

it('returns only receipt metadata to the invited supplier and conceals a revoked invitation', async () => {
  const { app, receiptSnapshot, enqueue } = await start(profile('procurement', 'rfq'));
  try {
    const metadata = {
      quotationId,
      status: 'SUBMITTED',
      revision: 1,
      receivedAt: rfq.issuedAt,
      withdrawnAt: null,
      receipt: 'a'.repeat(64),
      contentCommitment: 'b'.repeat(64),
    };
    receiptSnapshot.mockResolvedValueOnce({ ...metadata, organizationId: buyer, invited: true });
    const client = api(app, supplier);
    const response = await client.get(mine).expect(200);
    expect(response.headers['cache-control']).toBe('private, no-store');
    expect(response.body).toStrictEqual({
      ...metadata,
      rfqId,
      receivedAt: rfq.issuedAt.toISOString(),
    });
    expect(enqueue.mock.calls[0][1].payload.outcome).toBe('READ');
    receiptSnapshot.mockResolvedValueOnce(null);
    await client.get(mine).expect(404);
    await api(app, otherSupplier).get(mine).expect(404);
    expect(enqueue).toHaveBeenCalledTimes(1);
  } finally {
    await app.close();
  }
});

it.each(['UNION_ADMIN', 'SYSTEM_ADMIN', 'AUDITOR'])(
  'blocks an invited supplier with %s before claiming or replaying a quotation key',
  async (role) => {
    const { app, execute } = await start(profile('procurement', 'rfq'), ['SUPPLIER', role]);
    try {
      const client = api(app, supplier);
      const responses = [
        await client.put(mine).send(quote),
        await client.put(mine).send({ ...quote, expectedRevision: 1 }),
        await client.post(`${mine}/withdraw`).send({ expectedRevision: 1 }),
      ];
      expect(execute).not.toHaveBeenCalled();
      for (const response of responses) {
        expect(response.status).toBe(403);
        expect(response.text).not.toMatch(/(?<![\w-])82912345(?!\w)|sealed answer|QOT_/);
      }
    } finally {
      await app.close();
    }
  },
);

it.each([
  undefined,
  '{',
  profile('procurement'),
  profile('procurement', 'rewards'),
  profile('rfq'),
  profile('procurement', 'rfq', 'unknown'),
  profile('rfq', 'procurement', 'rfq'),
])('blocks every RFQ route without storage or replay for profile %s', async (raw) => {
  const { app, calls } = await start(raw);
  try {
    await request(app.getHttpServer()).get(detail).expect(401);
    await request(app.getHttpServer())
      .post(issue)
      .set('Authorization', `Bearer ${buyer}`)
      .send(issueBody)
      .expect(403);
    for (const [method, path, org, , body] of routes) {
      const response = await api(app, org)[method](path).send(body).expect(403);
      expect(response.body.code).toBe('FORBIDDEN');
      expect(response.text).not.toMatch(/(?<![\w-])82912345(?!\w)|sealed answer|QOT_/);
    }
    for (const call of calls) expect(call).not.toHaveBeenCalled();
  } finally {
    await app.close();
  }
});

it.each([profile('procurement', 'rfq'), profile('rfq', 'rewards', 'procurement')])(
  'allows authorized reads and replays while keeping tenant and role checks for %s',
  async (raw) => {
    const { app, execute } = await start(raw);
    try {
      for (const [method, path, org, status, body] of routes) {
        const response = await api(app, org)[method](path).send(body).expect(status);
        expect(response.text).not.toMatch(/(?<![\w-])82912345(?!\w)|sealed answer/);
      }
      expect(execute).toHaveBeenCalledTimes(6);
      await request(app.getHttpServer())
        .post(issue)
        .set('Authorization', `Bearer ${buyer}`)
        .send(issueBody)
        .expect(400);
      const other = api(app, 'ORG_OTHER');
      await other.get(detail).expect(404);
      await other.post(issue).send(issueBody).expect(404);
      await other.post(`${detail}/close`).expect(404);
      await other
        .post(`${detail}/cancel`)
        .send({ expectedVersion: 1, reasonCode: 'BUYER_REQUEST' })
        .expect(404);
      await api(app, otherSupplier).put(mine).send(quote).expect(404);
      await api(app, otherSupplier)
        .post(`${mine}/withdraw`)
        .send({ expectedRevision: 1 })
        .expect(404);
      await api(app, buyer).put(mine).send(quote).expect(403);
      await api(app, supplier).get('/v1/rfqs?side=BUYER').expect(403);
    } finally {
      await app.close();
    }
  },
);
