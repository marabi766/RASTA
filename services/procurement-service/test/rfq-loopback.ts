import 'reflect-metadata';
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { VersioningType, type Type } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import { installNestLogger, OutboxPurgeScheduler, OutboxRelay } from '@rasta/nest-common';
import type { RequestHandler } from 'express';
import { AppModule } from '../src/app.module';
import type { ProcurementEnv } from '../src/config/env';
import { AggregationWindowSweeper } from '../src/demand/aggregation-window.sweeper';
import { KafkaEventPublisher } from '../src/outbox/kafka.publisher';
import { PrismaService } from '../src/prisma/prisma.service';
import { RfqCloseSweeper } from '../src/rfq/rfq-close.sweeper';
import type { SupplierStandingSource } from '../src/rfq/supplier-standing.client';
import { useProcurementBodyParser } from '../src/shared/body-parser';
import { DatabaseClock } from '../src/shared/clock';
import { ENV, SUPPLIER_STANDING } from '../src/tokens';

const now = new Date('2026-12-20T08:00:00Z');
const buyer = 'ORG-A';
const suppliers = ['ORG-B', 'ORG-D', 'ORG-PRIVATE'];
const rfqs = [1, 0, -1].map((delta, index) => ({
  id: 'RFQ-' + (index + 1),
  organizationId: buyer,
  aggregationId: 'AGG-' + (index + 1),
  productId: 'product-marker',
  procurementNature: 'INQUIRY',
  status: 'PUBLISHED',
  totalQuantity: 3,
  version: 1,
  issuedAt: new Date('2026-12-16T08:00:00Z'),
  quotationClosingAt: new Date(now.getTime() + delta),
  criteriaDigest: 'a'.repeat(64),
  // Deliberately over-populate reads. Spreading the record into a response must fail the test.
  quotations: [
    { ciphertext: 'sealed-marker', unitPriceMinor: '987654321', answers: ['answer-marker'] },
  ],
}));
const invitations = rfqs.flatMap(({ id: rfqId, organizationId }) =>
  suppliers.map((supplierOrganizationId) => ({ organizationId, rfqId, supplierOrganizationId })),
);
const criteria = rfqs.map(({ id: rfqId, organizationId }) => ({
  organizationId,
  rfqId,
  code: 'QUALITY',
  label: 'کیفیت کالا',
  weightBp: 10000,
  scoringMethod: 'MANUAL_SCORE',
  maxScore: 10,
}));

// Only the selector forms used by discovery. Fail closed on unknown predicates.
type Row = Record<string, unknown>;
function matches(row: Row, where: Row): boolean {
  return Object.entries(where).every(([key, value]) => {
    if (key === 'OR' && Array.isArray(value)) return value.some((part: Row) => matches(row, part));
    if (value && typeof value === 'object' && 'in' in value && Array.isArray(value.in))
      return value.in.includes(row[key]);
    return Object.hasOwn(row, key) && row[key] === value;
  });
}

// Intercept below the production Prisma tenant extension. No query may reach an engine.
// Raw SQL locks are simulated. Only failed commands are supported, never commits.
function storage(url: string) {
  const claims: Row[] = [];
  const models: Record<string, Row[]> = {
    Rfq: rfqs,
    RfqCriterion: criteria,
    RfqInvitation: invitations,
    Quotation: rfqs.map(({ id: rfqId, organizationId, quotations }) => ({
      ...quotations[0],
      organizationId,
      rfqId,
      supplierOrganizationId: 'ORG-B',
      id: 'QUO-' + rfqId,
      revision: 1,
      status: 'SUBMITTED',
    })),
  };
  const db = new PrismaService(url).client.$extends({
    query: {
      $allModels: {
        async $allOperations({ model, operation, args }) {
          const { where, data } = args as { where: Row; data: Row };
          if (model === 'IdempotencyKey') {
            if (operation === 'create' && !claims.length) {
              claims.push(data);
              return data;
            }
            if (operation === 'deleteMany' && claims.length && matches(claims[0], where)) {
              claims.pop();
              return { count: 1 };
            }
          }
          if (models[model] && operation === 'findFirst')
            return models[model].find((row) => matches(row, where)) ?? null;
          if (models[model] && operation === 'findMany')
            return models[model].filter((row) => matches(row, where));
          throw new Error('Unsupported fixture operation ' + model + '.' + operation);
        },
      },
    },
  });
  const client = {
    rfq: db.rfq,
    rfqInvitation: db.rfqInvitation,
    rfqCriterion: db.rfqCriterion,
    quotation: db.quotation,
    idempotencyKey: db.idempotencyKey,
    $queryRaw(parts: TemplateStringsArray, ...values: unknown[]): Row[] {
      const sql = parts.join('?');
      if (sql.includes('set_config') || sql.includes('SELECT 1 FROM quotation')) return [];
      // Buyer commands lock only their own row before checking the issuer role.
      if (sql.trim() === 'SELECT 1 FROM rfq WHERE organization_id = ? AND id = ? FOR UPDATE')
        return rfqs
          .filter((row) => row.organizationId === values[0] && row.id === values[1])
          .map(() => ({ locked: 1 }));
      if (sql.includes('AS held')) {
        const [organizationId, endpoint, key, claimToken] = values;
        return claims.filter((row) => matches(row, { organizationId, endpoint, key, claimToken }));
      }
      // Require the tenant join and the caller's invitation even for a lock.
      if (
        sql.includes('r.organization_id = i.organization_id') &&
        sql.includes('r.id = i.rfq_id') &&
        sql.includes('WHERE i.supplier_organization_id = ?')
      )
        return invitations
          .filter((row) => row.supplierOrganizationId === values[0])
          .map((row) => ({ id: row.rfqId }));
      if (
        sql.includes('i.organization_id = r.organization_id') &&
        sql.includes('i.rfq_id = r.id') &&
        sql.includes('WHERE r.id = ? AND i.supplier_organization_id = ?') &&
        sql.includes('FOR SHARE OF r')
      )
        return rfqs.filter(
          (row) =>
            row.id === values[0] &&
            invitations.some(
              (i) =>
                i.organizationId === row.organizationId &&
                i.rfqId === row.id &&
                i.supplierOrganizationId === values[1],
            ),
        );
      throw new Error('Unsupported fixture query');
    },
  };
  return {
    client,
    stop: async () => {
      if (claims.length) throw new Error('Unreleased idempotency claim');
    },
    assertRuntimeRole: () => undefined,
    transaction: (work: (tx: typeof client) => Promise<unknown>) => work(client),
  };
}

// Observe serialized JSON before either the proxy or the web client can drop fields.
// Only send synthetic responses over the test's private IPC channel. Never copy request headers.
function observe(hop: 'gateway' | 'procurement'): RequestHandler {
  return (req, res, next) => {
    // Count arrivals independently of response completion, including aborted requests.
    process.send?.(hop);
    const url = req.originalUrl;
    const send = res.send;
    let serialized: string | undefined;
    res.send = function (body: unknown) {
      if (typeof body === 'string') serialized = body;
      return send.call(res, body);
    };
    res.once('finish', () =>
      process.send?.({
        hop,
        buyerRequest: req.get('x-organization-id') === buyer,
        url,
        status: res.statusCode,
        body: serialized,
        headers: res.getHeaders(),
      }),
    );
    next();
  };
}

async function start(): Promise<void> {
  if (
    process.env.NODE_ENV !== 'test' ||
    !process.env.RASTA_PROVINCE_PROFILE ||
    !process.send ||
    !/^http:\/\/127\.0\.0\.1:\d+$/.test(process.env.OIDC_ISSUER_URL ?? '')
  )
    throw new Error('Requires the isolated web fixture');
  const load = createRequire(__filename);
  const gateway = '../../api-gateway/dist/';
  const { serviceUrlEnvSchema } = load(gateway + 'config/routes') as {
    serviceUrlEnvSchema: { shape: Row };
  };
  for (const key of Object.keys(serviceUrlEnvSchema.shape)) process.env[key] = 'http://127.0.0.1:1';
  const database = 'postgresql://127.0.0.1:1/fixture';
  Object.assign(process.env, {
    SERVICE_NAME: 'procurement-service',
    PORT: '3107',
    LOG_LEVEL: 'debug',
    OIDC_JWKS_URI: process.env.OIDC_ISSUER_URL + '/certs',
    OIDC_AUDIENCE: 'rasta-api',
    INTERNAL_TOKEN_SECRET: randomBytes(32).toString('hex'),
    PROCUREMENT_RFQ_KEK_CURRENT: 'fixture',
    PROCUREMENT_RFQ_KEKS: 'fixture:' + randomBytes(32).toString('base64'),
    DATABASE_URL: database,
    REDIS_URL: 'redis://127.0.0.1:1',
    KAFKA_ALLOW_PLAINTEXT: 'true',
    KAFKA_BROKERS: '127.0.0.1:1',
  });
  const builder = Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(PrismaService)
    .useValue(storage(database))
    .overrideProvider(SUPPLIER_STANDING)
    .useValue({
      async fetchStanding(organizationId: string) {
        if (organizationId !== 'ORG-B') throw new Error('Unexpected supplier standing lookup');
        return {
          organizationId,
          contractingApprovedAt: null,
          goodsSupplyApprovedAt: now.toISOString(),
          suspensions: [],
          asOf: now.toISOString(),
        };
      },
    } satisfies SupplierStandingSource)
    .overrideProvider(DatabaseClock)
    .useValue({ now: () => now });
  for (const provider of [
    KafkaEventPublisher,
    OutboxRelay,
    OutboxPurgeScheduler,
    AggregationWindowSweeper,
    RfqCloseSweeper,
  ])
    builder
      .overrideProvider(provider)
      .useValue({ start: () => undefined, stop: async () => undefined });
  const procurement = (await builder.compile()).createNestApplication<NestExpressApplication>({
    logger: false,
  });
  // A rejected profile must not masquerade as procurement-only mode.
  const profile = procurement.get<ProcurementEnv>(ENV).RASTA_PROVINCE_PROFILE;
  if (!profile?.modules.includes('procurement'))
    throw new Error('Invalid procurement fixture profile');
  installNestLogger(procurement);
  procurement.use(observe('procurement'));
  useProcurementBodyParser(procurement);
  procurement.enableVersioning({ type: VersioningType.URI, defaultVersion: '1' });
  await procurement.listen(0, '127.0.0.1');

  process.env.PROCUREMENT_SERVICE_URL = await procurement.getUrl();
  process.env.SERVICE_NAME = 'api-gateway';
  const { AppModule: Gateway } = load(gateway + 'app.module') as { AppModule: Type<unknown> };
  const { RateLimiter } = load(gateway + 'proxy/rate-limiter') as { RateLimiter: Type<unknown> };
  const moduleRef = await Test.createTestingModule({ imports: [Gateway] })
    .overrideProvider(RateLimiter)
    .useValue({ consume: () => ({ allowed: true, limit: 100, remaining: 99, resetAt: 1 }) })
    .compile();
  const proxy = moduleRef.createNestApplication({ logger: false });
  installNestLogger(proxy);
  proxy.use(observe('gateway'));
  await proxy.listen(0, '127.0.0.1');
  async function close(): Promise<void> {
    await proxy.close();
    await procurement.close();
  }
  process.once('disconnect', close);
  process.once('message', async (command: unknown) => {
    if (command !== 'shutdown') throw new Error('Unexpected RFQ fixture command');
    process.off('disconnect', close);
    await close();
    // Keep IPC open until the parent has received every preceding observation.
    process.send?.('drained');
  });
  process.send(await proxy.getUrl());
}

void start().catch((error) => {
  process.stderr.write(String(error) + '\n');
  process.exit(1);
});
