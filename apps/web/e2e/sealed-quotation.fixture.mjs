/* global process:readonly */
// Private Playwright child. Run the built applications on ephemeral loopback ports.
// Infrastructure and test identities are local. Procurement responses are not seeded.
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { once } from 'node:events';
import { isDeepStrictEqual } from 'node:util';
import { env, argv, exit } from 'node:process';
import { writeSync } from 'node:fs';
import { auditHandler } from './sealed-quotation.audit.mjs';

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
    if (value?.lte instanceof Date) return row[key] instanceof Date && row[key] <= value.lte;
    if (value?.equals !== undefined) {
      const field = (value.path ?? []).reduce((item, part) => item?.[part], row[key]);
      return isDeepStrictEqual(field, value.equals);
    }
    if (key === 'OR' && Array.isArray(value)) return value.some((part) => matches(row, part));
    if (Array.isArray(value?.in)) return value.in.includes(row[key]);
    return Object.hasOwn(row, key) && row[key] === value;
  });
}

const suppliers = ['ORG-B', 'ORG-D', 'ORG-E'];
const approvedSuppliers = new Set(suppliers);
const approvalChecks = [];
const buyers = ['USR-APITEST-12345680', 'USR-APITEST-12345683'];
const putStatuses = [];

// Mirror only the named columns of the receipt read, including nulls from its left joins.
function columns(row, names) {
  return Object.fromEntries(names.map((name) => [name, row?.[name] ?? null]));
}

// Single writer. Keep the Prisma tenant extension in the path.
// This does not exercise PostgreSQL constraints, lock contention or durability.
async function storage(database, advanceClock) {
  const { PrismaService } = load(
    '../../../services/procurement-service/dist/prisma/prisma.service',
  );
  const { criteriaDigest } = load('../../../services/procurement-service/dist/rfq/dto');
  const { EnvKekProvider } = load('../../../services/procurement-service/dist/rfq/key-provider');
  const { generateSealingKeyPair } = load('@rasta/sealing');
  const { QUOTATION_SEALING } = load(
    '../../../services/procurement-service/dist/quotation/sealing',
  );
  const scope = { organizationId: 'ORG-A', rfqId: 'RFQ_01H00000000000000000000000' };
  const keyId = 'fixture';
  const keys = new EnvKekProvider(env.PROCUREMENT_RFQ_KEKS, env.PROCUREMENT_RFQ_KEK_CURRENT);
  const { publicKeyPem, privateKeyDer } = await generateSealingKeyPair();
  const wrapped = keys.wrap(privateKeyDer, { rfqId: scope.rfqId, keyId });
  privateKeyDer.fill(0);
  const invitations = suppliers.map((supplierOrganizationId) => ({
    ...scope,
    supplierOrganizationId,
  }));
  const criterion = {
    ...scope,
    position: 1,
    code: 'QUALITY',
    label: 'کیفیت کالا',
    weightBp: 10000,
    scoringMethod: 'MANUAL_SCORE',
    maxScore: 10,
  };
  const published = {
    id: scope.rfqId,
    organizationId: scope.organizationId,
    aggregationId: 'AGG_' + '5'.repeat(26),
    productId: 'product-marker',
    procurementNature: 'INQUIRY',
    status: 'PUBLISHED',
    totalQuantity: 3,
    version: 1,
    issuedAt: new Date(Date.now() - 60_000),
    // Keep the simulated deadline inside the portal's signed replay window.
    quotationClosingAt: new Date(Date.now() + 2 * 60_000),
    closedAt: null,
    closedBy: null,
    cancelledAt: null,
    issuedBy: buyers[0],
    issuedCorrelationId: 'fixture-issue',
    updatedAt: new Date(),
    invitationCount: invitations.length,
    criteriaCount: 1,
    criteriaDigest: criteriaDigest([criterion]),
    keyId,
    kekId: wrapped.kekId,
    wrapNonce: wrapped.nonce,
    wrapTag: wrapped.tag,
    wrappedPrivateKey: wrapped.ciphertext,
    publicKeyPem,
  };
  const rows = {
    sequences: [],
    Rfq: [published],
    RfqCriterion: [criterion],
    RfqInvitation: invitations,
    Quotation: [],
    QuotationReceipt: [],
    IdempotencyKey: [],
    OutboxMessage: [],
  };
  const invitedSupplier = (supplierOrganizationId) =>
    rows.RfqInvitation.find((row) => matches(row, { ...scope, supplierOrganizationId }));
  const db = new PrismaService(database).client.$extends({
    query: {
      $allModels: {
        async $allOperations({ model, operation, args: { where, data, orderBy, take, select } }) {
          const table = rows[model];
          const selected = (row) => matches(row, where);
          if (model === 'Quotation' && operation === 'count') return table.filter(selected).length;
          if (model === 'IdempotencyKey' && operation === 'createMany') {
            for (const row of data) {
              const { organizationId, endpoint, key } = row;
              if (table.some((existing) => matches(existing, { organizationId, endpoint, key })))
                throw new Error('Duplicate fixture key');
              table.push({ ...row });
            }
            return { count: data.length };
          }
          if (table && ['findFirst', 'findMany'].includes(operation)) {
            const found = table.filter(selected);
            // Prisma permits several sort keys. Apply stable sorts, least significant first.
            for (const order of [orderBy ?? {}].flat().reverse())
              for (const [key, sort] of Object.entries(order).reverse())
                found.sort((a, b) => {
                  if (a[key] === b[key]) return 0;
                  return (a[key] < b[key] ? -1 : 1) * (sort === 'asc' ? 1 : -1);
                });
            // The scoring contract parses a strict selection, while storage rows
            // also hold the tenant, RFQ and criterion position.
            const result = found.slice(0, take).map((row) => {
              if (model !== 'RfqCriterion' || !select) return { ...row };
              return Object.fromEntries(
                Object.entries(select)
                  .filter(([, include]) => include === true)
                  .map(([field]) => [field, row[field]]),
              );
            });
            return operation === 'findFirst' ? (result[0] ?? null) : result;
          }
          if (
            operation === 'create' &&
            ['Quotation', 'QuotationReceipt', 'IdempotencyKey', 'OutboxMessage'].includes(model)
          ) {
            const saved = { ...data };
            if (model === 'Quotation') saved.withdrawnAt ??= null;
            // Prisma reads the allocated stream sequence back from a bigint column.
            if (model === 'OutboxMessage') saved.streamSeq = BigInt(data.streamSeq);
            table.push(saved);
            return saved;
          }
          if (
            (model === 'IdempotencyKey' && operation === 'deleteMany') ||
            (['IdempotencyKey', 'Quotation', 'Rfq'].includes(model) && operation === 'updateMany')
          ) {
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
      const [rfq] = rows.Rfq;
      const [organizationId, rfqId, supplierOrganizationId] = values;
      if (sql.includes('set_config')) return [];
      // This quotation-only fixture has no pending purchase order approvals.
      // Account for the buyer's inbox read without accepting arbitrary SQL.
      if (
        sql.includes('SELECT a.id AS "approvalId", a.current_step_order AS "currentStepOrder"') &&
        sql.includes('FROM purchase_order_approval_request a') &&
        sql.includes("WHERE a.status = 'PENDING'") &&
        sql.includes("s.item->>'authorityOrganizationId' = ?") &&
        sql.includes("s.item->>'role' = ANY(?::text[])")
      )
        return [];
      // The service locks the scoped rows before comparing them to the audit chain.
      if (sql.includes('WHERE organization_id=? AND rfq_id=? ORDER BY')) {
        const inRfq = (row) => matches(row, { organizationId, rfqId });
        if (sql.startsWith('SELECT id FROM quotation ')) return rows.Quotation.filter(inRfq);
        if (sql.startsWith('SELECT seq FROM quotation_receipt '))
          return rows.QuotationReceipt.filter(inRfq);
        if (sql.startsWith('SELECT position FROM rfq_criterion '))
          return rows.RfqCriterion.filter(inRfq);
      }
      if (
        sql.includes(
          'FROM idempotency_key WHERE organization_id=? AND endpoint=? ORDER BY key FOR SHARE',
        )
      )
        return rows.IdempotencyKey.filter((row) =>
          matches(row, { organizationId, endpoint: values[1] }),
        );
      if (
        sql.includes('FROM rfq') &&
        sql.includes('WHERE organization_id = ? AND id = ? FOR UPDATE')
      )
        return rows.Rfq.filter((row) => matches(row, { organizationId, id: rfqId })).map((row) => ({
          ...row,
        }));
      if (sql.includes('AS held')) {
        const [, endpoint, key, claimToken] = values;
        return rows.IdempotencyKey.filter((row) =>
          matches(row, { organizationId, endpoint, key, claimToken, state: 'IN_PROGRESS' }),
        );
      }
      if (
        sql.includes('WHERE i.supplier_organization_id = ?') &&
        sql.includes('r.organization_id = i.organization_id')
      ) {
        const invitation = invitedSupplier(organizationId);
        return invitation &&
          (!values[1] || values[1] === rfq.status) &&
          (!values[3] || rfq.id < values[3])
          ? [invitation]
          : [];
      }
      if (
        sql.includes('AS invited') &&
        sql.includes('WHERE r.id = ? AND (r.organization_id = ? OR i.rfq_id IS NOT NULL)')
      ) {
        const [caller, allowed, endpoint, id, owner] = values;
        const invitation = invitedSupplier(caller);
        const invited = Boolean(invitation);
        if (id !== rfq.id || caller !== owner || (!invited && owner !== rfq.organizationId))
          return [];
        const quote =
          allowed && invited ? rows.Quotation.find((row) => matches(row, invitation)) : undefined;
        const link =
          quote &&
          rows.QuotationReceipt.find(
            (row) =>
              matches(row, {
                ...scope,
                quotationId: quote.id,
                revision: quote.revision,
                receivedAt: quote.receivedAt,
                contentCommitment: quote.contentCommitment,
                ciphertextSha256: quote.ciphertextSha256,
              }) &&
              (row.seq === 1 ||
                rows.QuotationReceipt.some((previous) =>
                  matches(previous, { ...scope, seq: row.seq - 1, receipt: row.previousReceipt }),
                )),
          );
        const proof =
          quote &&
          rows.IdempotencyKey.find((row) =>
            matches(row, { organizationId: scope.organizationId, endpoint, key: quote.id }),
          );
        return [
          {
            organizationId: rfq.organizationId,
            invited,
            issuedAt: rfq.issuedAt,
            quotationClosingAt: rfq.quotationClosingAt,
            quotationId: quote?.id ?? null,
            ...columns(quote, [
              'status',
              'revision',
              'receivedAt',
              'withdrawnAt',
              'updatedAt',
              'updatedBy',
              'contentCommitment',
            ]),
            ...columns(link, ['receipt', 'seq', 'previousReceipt', 'ciphertextSha256']),
            ...columns(proof, [
              'key',
              'endpoint',
              'claimToken',
              'requestHash',
              'state',
              'responseStatus',
              'createdAt',
              'expiresAt',
            ]),
            responseBody: proof ? proof.responseBody === true : null,
          },
        ];
      }
      if (
        sql.includes('FOR SHARE OF r') &&
        sql.includes('i.organization_id = r.organization_id') &&
        sql.includes('i.rfq_id = r.id')
      ) {
        if (sql.includes('WHERE r.id = ? AND i.supplier_organization_id = ?'))
          return values[0] === rfq.id && invitedSupplier(values[1])
            ? [{ ...rfq, supplierOrganizationId: values[1] }]
            : [];
        if (
          sql.includes('WHERE r.organization_id = ? AND r.id = ?') &&
          sql.includes('AND i.supplier_organization_id = ?')
        ) {
          const invitation = invitedSupplier(supplierOrganizationId);
          return invitation &&
            matches(invitation, { organizationId, rfqId, supplierOrganizationId }) &&
            rfq.status === 'PUBLISHED' &&
            rfq.issuedAt <= values[3] &&
            values[4] < rfq.quotationClosingAt &&
            (values[5] === null ||
              rows.Quotation.some(
                (quote) =>
                  matches(quote, { ...invitation, id: values[6] }) &&
                  rfq.issuedAt <= quote.submittedAt &&
                  quote.submittedAt <= quote.receivedAt &&
                  (quote.revision > 1 || +quote.submittedAt === +quote.receivedAt) &&
                  +quote.receivedAt === +quote.updatedAt &&
                  quote.receivedAt <= values[7],
              ))
            ? [invitation]
            : [];
        }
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
        ).map((row) => ({ ...row }));
      throw new Error('Unsupported fixture query ' + sql.slice(0, 90));
    },
  };
  function audited(action, organizationId, outcome = 'READ') {
    return rows.IdempotencyKey.some(
      (row) =>
        row.organizationId === scope.organizationId &&
        row.endpoint === 'internal:quotation_access_log:v1:' + scope.rfqId &&
        row.state === 'COMPLETED' &&
        row.responseBody.accessorOrganizationId === organizationId &&
        row.responseBody.action === action &&
        row.responseBody.outcome === outcome &&
        Boolean(row.responseBody.correlationId),
    );
  }
  const events = (...names) =>
    rows.OutboxMessage.filter(
      (row) =>
        row.organizationId === scope.organizationId &&
        row.aggregateId === scope.rfqId &&
        names.includes(row.eventName),
    );
  const supplierWrites = () =>
    rows.IdempotencyKey.filter(
      (row) =>
        row.organizationId === suppliers[0] && row.endpoint === 'PUT /v1/rfqs/{id}/quotations/mine',
    );
  // Compare the entire sealed row in the child. Never send ciphertext or keys over IPC.
  function sealedState() {
    return globalThis.structuredClone({
      quotations: rows.Quotation.filter((row) => matches(row, scope)),
      receipts: rows.QuotationReceipt.filter((row) => matches(row, scope)),
      writes: supplierWrites(),
      events: events('QUOTATION_SUBMITTED', 'QUOTATION_REVISED', 'QUOTATION_WITHDRAWN'),
    });
  }
  let original;
  process.on('message', (command) => {
    if (command === 'rememberOriginal') {
      original = sealedState();
      report({
        quotations: original.quotations.length,
        receipts: original.receipts.length,
        writes: original.writes.length,
        events: original.events.length,
      });
    }
    if (command === 'amendmentEvidence') {
      report({
        originalIntact: isDeepStrictEqual(original, sealedState()),
        receiptDenied: audited('READ_OWN_RECEIPT', suppliers[0], 'DENIED'),
        approvalChecks,
        putStatuses,
      });
    }
    if (command === 'withdrawApproval' || command === 'restoreApproval') {
      if (command === 'withdrawApproval') approvedSuppliers.delete(suppliers[0]);
      else approvedSuppliers.add(suppliers[0]);
      report(approvedSuppliers.has(suppliers[0]));
    }
    if (command === 'deadline') {
      advanceClock(published.quotationClosingAt);
      report('deadline');
    }
    if (command === 'evidence') {
      const current = rows.Quotation.find((row) =>
        matches(row, { ...scope, supplierOrganizationId: suppliers[0] }),
      );
      report({
        quotations: rows.Quotation.length,
        receipts: rows.QuotationReceipt.length,
        revision: current?.revision,
        history: rows.QuotationReceipt.filter((link) =>
          matches(link, { ...scope, quotationId: current?.id }),
        ).map((link) => columns(link, ['quotationId', 'revision', 'receipt', 'previousReceipt'])),
        completed: supplierWrites().filter((row) => row.state === 'COMPLETED').length,
        supplierRead: audited('READ_OWN_RECEIPT', suppliers[0]),
        buyerRead: audited('READ_BUYER_QUOTATIONS', scope.organizationId),
        putStatuses,
        submitted: events('QUOTATION_SUBMITTED').length,
        revised: events('QUOTATION_REVISED').length,
        withdrawn: events('QUOTATION_WITHDRAWN').length,
      });
    }
    if (command === 'opening') {
      const endpoint = 'internal:rfq-qualification-head:v1:' + scope.rfqId;
      report({
        opened: events('QUOTATIONS_OPENED').map(({ payload: { payload } }) => {
          const { proposedBy, actorId, quotationCount } = payload;
          return { proposedBy, actorId, quotationCount };
        }),
        evaluation: rows.IdempotencyKey.filter((row) =>
          matches(row, { organizationId: scope.organizationId, endpoint, state: 'COMPLETED' }),
        )
          .map((row) => row.key)
          .sort(),
      });
    }
  });
  return {
    client,
    audit: { scope, events, genesis: QUOTATION_SEALING.genesisReceipt(scope.rfqId) },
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
  const { OutboxRelay, OutboxPurgeScheduler, installNestLogger, InternalTokenService } =
    load('@rasta/nest-common');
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
  let deadline;
  const clock = { now: () => deadline ?? new Date() };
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
  const store = await storage(database, (at) => {
    deadline = at;
  });
  const audit = createServer();
  audit.listen(0, '127.0.0.1');
  await once(audit, 'listening');
  env.AUDIT_SERVICE_URL = 'http://127.0.0.1:' + audit.address().port;
  const builder = Test.createTestingModule({
    imports: [
      AppModule.forRoot(
        load('../../../services/procurement-service/dist/config/env').loadProcurementRuntimeEnv(),
      ),
    ],
  })
    .overrideProvider(PrismaService)
    .useValue(store)
    .overrideProvider(SUPPLIER_STANDING)
    .useValue({
      async fetchStanding(organizationId) {
        if (!suppliers.includes(organizationId))
          throw new Error('Unexpected supplier standing lookup');
        const now = clock.now();
        const approved = approvedSuppliers.has(organizationId);
        if (organizationId === suppliers[0]) approvalChecks.push(approved);
        return {
          organizationId,
          contractingApprovedAt: null,
          goodsSupplyApprovedAt: approved ? now.toISOString() : null,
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
        if (!buyers.includes(userId)) throw new Error('Unexpected identity lookup');
        return {
          asOf: clock.now().toISOString(),
          memberships: [{ organizationId: 'ORG-A', roles: ['ORGANIZATION_ADMIN'] }],
        };
      },
    })
    .overrideProvider(DatabaseClock)
    .useValue(clock);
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
  audit.on('request', auditHandler(store.audit, procurement.get(InternalTokenService)));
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
        putStatuses.push(res.statusCode);
      });
    }
    next();
  });

  await proxy.listen(0, '127.0.0.1');
  report(await proxy.getUrl());
}
if (argv[2] === 'web') await portal();
else await services();
