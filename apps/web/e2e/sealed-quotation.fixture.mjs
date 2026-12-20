/* global process:readonly */
// Private Playwright child. Run the built applications on ephemeral loopback ports.
// Infrastructure and test identities are local. Procurement responses are not seeded.
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { once } from 'node:events';

import { env, argv, exit } from 'node:process';
import { writeSync } from 'node:fs';

function report(value) {
  writeSync(3, JSON.stringify(value) + '\n');
}
process.on('disconnect', () => exit(0));
const load = createRequire(import.meta.url);
const local = /^http:\/\/127\.0\.0\.1:\d+$/;
if (!local.test(env.OIDC_ISSUER_URL)) throw new Error('Missing local issuer');

async function portal() {
  if (!local.test(env.API_GATEWAY_URL)) throw new Error('Missing local gateway');
  const next = load('next');
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  env.WEB_PUBLIC_ORIGIN = 'http://127.0.0.1:' + port;
  const app = next({ dev: false, hostname: '127.0.0.1', port });
  await app.prepare();
  server.on('request', app.getRequestHandler());
  report(env.WEB_PUBLIC_ORIGIN);
}

function matches(row, where) {
  return Object.entries(where).every(([key, value]) => {
    if (value instanceof Date)
      return row[key] instanceof Date && row[key].getTime() === value.getTime();
    if (key === 'OR' && Array.isArray(value)) return value.some((part) => matches(row, part));
    if (Array.isArray(value?.in)) return value.in.includes(row[key]);
    return Object.hasOwn(row, key) && row[key] === value;
  });
}

// Single writer, first revision only. Keep the Prisma tenant extension in the path.
// This does not exercise PostgreSQL constraints, lock contention or durability.
let successfulPuts = 0;
async function storage(database) {
  const { PrismaService } = load(
    '../../../services/procurement-service/dist/prisma/prisma.service',
  );
  const { criteriaDigest } = load('../../../services/procurement-service/dist/rfq/dto');
  const { generateSealingKeyPair } = load('@rasta/sealing');
  const { publicKeyPem, privateKeyDer } = await generateSealingKeyPair();
  privateKeyDer.fill(0);
  const scope = { organizationId: 'ORG-A', rfqId: 'RFQ_01H00000000000000000000000' };
  const invitation = { ...scope, supplierOrganizationId: 'ORG-B' };
  const criterion = {
    ...scope,
    position: 1,
    code: 'QUALITY',
    label: 'کیفیت کالا',
    weightBp: 10000,
    scoringMethod: 'MANUAL_SCORE',
    maxScore: 10,
  };
  const rfq = {
    id: scope.rfqId,
    organizationId: scope.organizationId,
    aggregationId: 'AGG-1',
    productId: 'product-marker',
    procurementNature: 'INQUIRY',
    status: 'PUBLISHED',
    totalQuantity: 3,
    version: 1,
    issuedAt: new Date(Date.now() - 60_000),
    quotationClosingAt: new Date(Date.now() + 3_600_000),
    invitationCount: 1,
    criteriaCount: 1,
    criteriaDigest: criteriaDigest([criterion]),
    keyId: 'fixture',
    publicKeyPem,
  };
  const rows = {
    sequences: [],
    Rfq: [rfq],
    RfqCriterion: [criterion],
    RfqInvitation: [invitation],
    Quotation: [],
    QuotationReceipt: [],
    IdempotencyKey: [],
    OutboxMessage: [],
  };
  const db = new PrismaService(database).client.$extends({
    query: {
      $allModels: {
        async $allOperations({ model, operation, args: { where, data } }) {
          const table = rows[model];
          const selected = (row) => matches(row, where);
          if (table && operation === 'findFirst') return table.find(selected) ?? null;
          if (table && operation === 'findMany') return table.filter(selected);
          if (
            operation === 'create' &&
            ['Quotation', 'QuotationReceipt', 'IdempotencyKey', 'OutboxMessage'].includes(model)
          ) {
            const saved = model === 'Quotation' ? { withdrawnAt: null, ...data } : data;
            table.push(saved);
            return saved;
          }
          if (model === 'IdempotencyKey' && ['updateMany', 'deleteMany'].includes(operation)) {
            const affected = table.filter(selected);
            for (const row of affected) {
              if (operation === 'updateMany') Object.assign(row, data);
              else table.splice(table.indexOf(row), 1);
            }
            return { count: affected.length };
          }
          throw new Error('Unsupported operation ' + model + '.' + operation);
        },
      },
    },
  });
  const client = {
    rfq: db.rfq,
    rfqCriterion: db.rfqCriterion,
    rfqInvitation: db.rfqInvitation,
    quotation: db.quotation,
    quotationReceipt: db.quotationReceipt,
    idempotencyKey: db.idempotencyKey,
    outboxMessage: db.outboxMessage,
    $queryRawUnsafe(sql, topic, partitionKey) {
      if (!sql.startsWith('INSERT INTO "outbox_stream_sequence"') || !topic || !partitionKey)
        throw new Error('Unsupported sequence');
      const stream = rows.sequences.find((row) => matches(row, { topic, partitionKey }));
      if (stream) return [{ allocated: ++stream.allocated }];
      rows.sequences.push({ topic, partitionKey, allocated: 1 });
      return [{ allocated: 1 }];
    },
    $executeRaw(parts) {
      if (!parts.join('?').includes('pg_advisory_xact_lock')) throw new Error('Unexpected lock');
      return 0;
    },
    $queryRaw(parts, ...values) {
      const sql = parts.join('?');
      const [organizationId, rfqId, supplierOrganizationId] = values;
      if (sql.includes('set_config')) return [];
      if (
        sql.includes('FROM rfq') &&
        sql.includes('WHERE organization_id = ? AND id = ? FOR UPDATE')
      )
        return rows.Rfq.filter((row) => matches(row, { organizationId, id: rfqId }));
      if (sql.includes('AS held')) {
        const [, endpoint, key, claimToken] = values;
        return rows.IdempotencyKey.filter((row) =>
          matches(row, { organizationId, endpoint, key, claimToken, state: 'IN_PROGRESS' }),
        );
      }
      if (
        sql.includes('WHERE i.supplier_organization_id = ?') &&
        sql.includes('r.organization_id = i.organization_id')
      )
        return organizationId === invitation.supplierOrganizationId &&
          (!values[1] || values[1] === rfq.status) &&
          (!values[3] || rfq.id < values[3])
          ? [invitation]
          : [];
      if (
        sql.includes('AS invited') &&
        sql.includes('WHERE r.id = ? AND (r.organization_id = ? OR i.rfq_id IS NOT NULL)')
      ) {
        const [caller, allowed, , id, owner] = values;
        const invited = caller === invitation.supplierOrganizationId;
        if (id !== rfq.id || caller !== owner || (!invited && owner !== rfq.organizationId))
          return [];
        const quote =
          allowed && invited ? rows.Quotation.find((row) => matches(row, invitation)) : undefined;
        const link =
          quote &&
          rows.QuotationReceipt.find((row) =>
            matches(row, {
              ...scope,
              quotationId: quote.id,
              revision: quote.revision,
              receivedAt: quote.receivedAt,
              seq: 1,
              contentCommitment: quote.contentCommitment,
              ciphertextSha256: quote.ciphertextSha256,
            }),
          );
        return [
          {
            organizationId: rfq.organizationId,
            invited,
            issuedAt: rfq.issuedAt,
            quotationClosingAt: rfq.quotationClosingAt,
            quotationId: quote?.id ?? null,
            status: null,
            revision: null,
            receivedAt: null,
            withdrawnAt: null,
            updatedAt: null,
            updatedBy: null,
            contentCommitment: null,
            receipt: null,
            seq: null,
            previousReceipt: null,
            ciphertextSha256: null,
            key: null,
            ...quote,
            ...link,
          },
        ];
      }
      if (
        sql.includes('FOR SHARE OF r') &&
        sql.includes('i.organization_id = r.organization_id') &&
        sql.includes('i.rfq_id = r.id')
      ) {
        if (sql.includes('WHERE r.id = ? AND i.supplier_organization_id = ?'))
          return values[0] === rfq.id && values[1] === invitation.supplierOrganizationId
            ? [{ ...rfq, supplierOrganizationId: values[1] }]
            : [];
        if (
          sql.includes('WHERE r.organization_id = ? AND r.id = ?') &&
          sql.includes('AND i.supplier_organization_id = ?')
        )
          return matches(invitation, { organizationId, rfqId, supplierOrganizationId }) &&
            rfq.issuedAt <= values[3] &&
            values[4] < rfq.quotationClosingAt &&
            values[5] === null
            ? [invitation]
            : [];
      }
      if (
        sql.includes('FROM rfq_criterion') &&
        sql.includes('WHERE organization_id = ? AND rfq_id = ?')
      )
        return rows.RfqCriterion.filter((row) => matches(row, { organizationId, rfqId }));
      if (
        sql.includes('FROM quotation') &&
        sql.includes('AND supplier_organization_id = ?') &&
        sql.includes('FOR UPDATE')
      )
        return rows.Quotation.filter((row) =>
          matches(row, { organizationId, rfqId, supplierOrganizationId }),
        );
      throw new Error('Unsupported fixture query ' + sql.slice(0, 90));
    },
  };
  function audited(action, organizationId) {
    return rows.IdempotencyKey.some(
      (row) =>
        row.organizationId === scope.organizationId &&
        row.endpoint === 'internal:quotation_access_log:v1:' + scope.rfqId &&
        row.state === 'COMPLETED' &&
        row.responseBody.accessorOrganizationId === organizationId &&
        row.responseBody.action === action &&
        row.responseBody.outcome === 'READ' &&
        Boolean(row.responseBody.correlationId),
    );
  }
  process.on('message', (command) => {
    if (command === 'evidence')
      report({
        quotations: rows.Quotation.length,
        receipts: rows.QuotationReceipt.length,
        revision: rows.Quotation[0]?.revision,
        receipt: rows.QuotationReceipt[0]?.receipt,
        completed: rows.IdempotencyKey.filter(
          (row) =>
            row.state === 'COMPLETED' &&
            row.organizationId === invitation.supplierOrganizationId &&
            row.endpoint === 'PUT /v1/rfqs/{id}/quotations/mine',
        ).length,
        supplierRead: audited('READ_OWN_RECEIPT', invitation.supplierOrganizationId),
        buyerRead: audited('READ_BUYER_QUOTATIONS', scope.organizationId),
        successfulPuts,
        submitted: rows.OutboxMessage.filter((row) => row.eventName === 'QUOTATION_SUBMITTED')
          .length,
      });
  });
  return {
    client,
    stop: async () => {},
    assertRuntimeRole: () => {},
    async transaction(work) {
      const snapshot = Object.fromEntries(
        Object.entries(rows).map(([key, table]) => [key, table.map((row) => ({ ...row }))]),
      );
      try {
        return await work(client);
      } catch (error) {
        Object.assign(rows, snapshot);
        throw error;
      }
    },
  };
}

async function services() {
  if (env.NODE_ENV !== 'test') throw new Error('Requires test mode');

  load('reflect-metadata');
  const { Test } = load('@nestjs/testing');
  const { VersioningType } = load('@nestjs/common');
  const { OutboxRelay, OutboxPurgeScheduler, installNestLogger } = load('@rasta/nest-common');
  const { AppModule } = load('../../../services/procurement-service/dist/app.module');
  const { AggregationWindowSweeper } = load(
    '../../../services/procurement-service/dist/demand/aggregation-window.sweeper',
  );
  const { KafkaEventPublisher } = load(
    '../../../services/procurement-service/dist/outbox/kafka.publisher',
  );
  const { PrismaService } = load(
    '../../../services/procurement-service/dist/prisma/prisma.service',
  );
  const { RfqCloseSweeper } = load(
    '../../../services/procurement-service/dist/rfq/rfq-close.sweeper',
  );
  const { useProcurementBodyParser } = load(
    '../../../services/procurement-service/dist/shared/body-parser',
  );
  const { DatabaseClock } = load('../../../services/procurement-service/dist/shared/clock');
  const { ENV, SUPPLIER_STANDING } = load('../../../services/procurement-service/dist/tokens');

  const { SERVICE_NAMES } = load('../../../services/api-gateway/dist/config/routes');
  const now = new Date();
  for (const service of SERVICE_NAMES)
    env[service.toUpperCase() + '_SERVICE_URL'] = 'http://127.0.0.1:1';
  const database = 'postgresql://127.0.0.1:1/fixture';
  Object.assign(env, {
    SERVICE_NAME: 'procurement-service',
    PORT: '3107',
    LOG_LEVEL: 'error',
    OIDC_JWKS_URI: env.OIDC_ISSUER_URL + '/certs',
    OIDC_AUDIENCE: 'rasta-api',
    INTERNAL_TOKEN_SECRET: randomBytes(32).toString('hex'),
    PROCUREMENT_RFQ_KEK_CURRENT: 'fixture',
    PROCUREMENT_RFQ_KEKS: 'fixture:' + randomBytes(32).toString('base64'),
    DATABASE_URL: database,
    REDIS_URL: 'redis://127.0.0.1:1',
    KAFKA_ALLOW_PLAINTEXT: 'true',
    KAFKA_BROKERS: '127.0.0.1:1',
  });
  const builder = Test.createTestingModule({
    imports: [
      AppModule.forRoot(
        load('../../../services/procurement-service/dist/config/env').loadProcurementRuntimeEnv(),
      ),
    ],
  })
    .overrideProvider(PrismaService)
    .useValue(await storage(database))
    .overrideProvider(SUPPLIER_STANDING)
    .useValue({
      async fetchStanding(organizationId) {
        if (organizationId !== 'ORG-B') throw new Error('Unexpected supplier standing lookup');
        return {
          organizationId,
          contractingApprovedAt: null,
          goodsSupplyApprovedAt: now.toISOString(),
          suspensions: [],
          asOf: now.toISOString(),
        };
      },
    })
    .overrideProvider(
      load('../../../services/procurement-service/dist/rfq/opening-memberships.client')
        .OpeningMemberships,
    )
    .useValue({
      async read(userId) {
        if (userId !== 'USR-APITEST-12345680') throw new Error('Unexpected identity lookup');
        return {
          asOf: now.toISOString(),
          memberships: [{ organizationId: 'ORG-A', roles: ['ORGANIZATION_ADMIN'] }],
        };
      },
    })
    .overrideProvider(DatabaseClock)
    .useValue({ now: () => now });
  for (const provider of [
    load('../../../services/procurement-service/dist/app.module').ProcurementUpkeep,
    load('../../../services/procurement-service/dist/policy/policy-reconciliation')
      .PolicyReconciliation,
    KafkaEventPublisher,
    OutboxRelay,
    OutboxPurgeScheduler,
    AggregationWindowSweeper,
    RfqCloseSweeper,
  ])
    builder
      .overrideProvider(provider)
      .useValue({ start: () => undefined, stop: async () => undefined });
  const procurement = (await builder.compile()).createNestApplication({
    logger: false,
  });
  // A rejected profile must not masquerade as procurement-only mode.
  const profile = procurement.get(ENV).RASTA_PROVINCE_PROFILE;
  if (!profile?.modules.includes('rfq')) throw new Error('Invalid procurement fixture profile');
  installNestLogger(procurement);

  useProcurementBodyParser(procurement);
  procurement.enableVersioning({ type: VersioningType.URI, defaultVersion: '1' });
  await procurement.listen(0, '127.0.0.1');

  env.IDENTITY_SERVICE_URL = env.OIDC_ISSUER_URL;
  env.PROCUREMENT_SERVICE_URL = await procurement.getUrl();
  env.SERVICE_NAME = 'api-gateway';
  const { AppModule: Gateway } = load('../../../services/api-gateway/dist/app.module');
  const { RateLimiter } = load('../../../services/api-gateway/dist/proxy/rate-limiter');
  const moduleRef = await Test.createTestingModule({
    imports: [
      Gateway.forRoot(load('../../../services/api-gateway/dist/config/env').loadGatewayEnv()),
    ],
  })
    .overrideProvider(RateLimiter)
    .useValue({ consume: () => ({ allowed: true, limit: 100, remaining: 99, resetAt: 1 }) })
    .compile();
  const proxy = moduleRef.createNestApplication({ logger: false });
  installNestLogger(proxy);
  proxy.use((req, res, next) => {
    if (req.method === 'PUT' && req.path.endsWith('/quotations/mine')) {
      res.on('finish', () => {
        if (res.statusCode === 200) successfulPuts++;
      });
    }
    next();
  });

  await proxy.listen(0, '127.0.0.1');
  report(await proxy.getUrl());
}
if (argv[2] === 'web') await portal();
else await services();
