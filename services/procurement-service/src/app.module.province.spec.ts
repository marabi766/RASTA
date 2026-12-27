import 'reflect-metadata';
import { randomBytes } from 'node:crypto';
import {
  Body,
  Controller,
  Get,
  Inject,
  Injectable,
  Param,
  Post,
  VersioningType,
  type INestApplication,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { PROVINCE_MODULE_REGISTRY, type ProvinceModule } from '@rasta/config';
import { eventEnvelopeSchema } from '@rasta/contracts';
import {
  AUTH_OPTIONS,
  AllowService,
  createSystemContext,
  getContext,
  getOrganizationId,
  InternalTokenService,
  OutboxPurgeScheduler,
  OutboxRelay,
  Public,
  RastaError,
  RequirePlatformUserId,
  SkipTenantScope,
  runWithContext,
} from '@rasta/nest-common';
import request from 'supertest';
import { actor, apiAuthOptions, apiEnvironment, buyer, client, key } from '../test/api-helpers';
import { startRfqApi } from '../test/rfq-helpers';
import * as supplierStub from '../test/supplier-stub';
import { ProcurementAccess } from './access/access';
import { AppModule } from './app.module';
import { loadProcurementRuntimeEnv, SERVICE_NAME, type ProcurementRuntimeEnv } from './config/env';
import { AggregationWindowSweeper } from './demand/aggregation-window.sweeper';
import { DemandRepository } from './demand/demand.repository';
import { WindowSweepRepository } from './demand/window-sweep.repository';
import { EventPublisher } from './events/publisher';
import { HealthController } from './health/health.controller';
import { rfqCloseDue, windowSweepDue } from './observability/metrics';
import { KafkaEventPublisher } from './outbox/kafka.publisher';
import { PrismaOutboxStore } from './outbox/outbox.store';
import { PrismaService } from './prisma/prisma.service';
import * as provincialRfq from './province-rfq';
import { QuotationRepository } from './quotation/quotation.repository';
import { QuotationService } from './quotation/quotation.service';
import { criteriaDigest, rfqViewSchema, TOTAL_WEIGHT_BP, type Criterion } from './rfq/dto';
import { EnvKekProvider } from './rfq/key-provider';
import {
  BUYER_APPROVAL_STATUS_DEPENDENCIES,
  BuyerApprovalStatusController,
} from './purchase-order/approval-status.controller';
import { ApprovalDecisionController } from './purchase-order/approval-decision.controller';
import { APPROVAL_OBSERVATIONS } from './purchase-order/approval-observation';
import {
  APPROVER_INBOX_DEPENDENCIES,
  ApprovalObservationController,
  ApproverInboxReadController,
} from './purchase-order/approver-inbox.controller';
import { PurchaseOrderController } from './purchase-order/purchase-order.controller';
import { OpeningMemberships } from './rfq/opening-memberships.client';
import { RfqOpeningService } from './rfq/opening.service';
import { RfqQualificationService } from './rfq/qualification.service';
import { RfqEvidenceClient } from './rfq/rfq-evidence.client';
import { RfqCloseSweeper } from './rfq/rfq-close.sweeper';
import { RfqRepository, type RfqPageFilter } from './rfq/rfq.repository';
import { RfqService } from './rfq/rfq.service';
import { SupplierStandingClient } from './rfq/supplier-standing.client';
import { DatabaseClock } from './shared/clock';
import { IdempotencyStore } from './shared/idempotency';
import { ENV, LOGGER, RFQ_KEY_PROVIDER, SUPPLIER_STANDING } from './tokens';

// Copy the module exports so routing tests can replace the binding without a runtime injection hook.
jest.mock('./province-rfq', () => ({
  __esModule: true,
  ...jest.requireActual<typeof provincialRfq>('./province-rfq'),
}));

jest.mock('../test/supplier-stub', () => ({
  __esModule: true,
  ...jest.requireActual<typeof supplierStub>('../test/supplier-stub'),
}));

const now = new Date('2026-12-01T00:00:00Z');
const upkeepIntervalMs = 30_000;
const identityUrl = 'http://identity.test';
const buyerId = 'ORG-A';
const bidderId = 'ORG-B';
const unrelatedId = 'ORG-C';
const firstBuyer = actor(buyerId, ['ORGANIZATION_ADMIN'], { rastaUserId: 'U1' });
const secondBuyer = actor(buyerId, ['ORGANIZATION_ADMIN'], { rastaUserId: 'U2' });
const rfqId = 'RFQ_01JAAAAAAAAAAAAAAAAAAAAAAA';
const inboxPath = '/v1/purchase-order-approvals';
const inboxDetail = inboxPath + '/POA_01JAAAAAAAAAAAAAAAAAAAAAAA';
const buyerList = '/v1/rfqs?side=BUYER';
const emptyBuyerList = buyerList + '&status=CLOSED';
const criterion: Criterion = {
  code: 'QUALITY',
  label: 'کیفیت',
  scoringMethod: 'PASS_FAIL',
  maxScore: 1,
  weightBp: TOTAL_WEIGHT_BP,
};
const mixed = ['inventory', 'procurement', 'rfq'] as const;
const fullProfile = Object.keys(PROVINCE_MODULE_REGISTRY) as ProvinceModule[];
const deployments = [
  { modules: fullProfile, demands: true, rfqs: true },
  { modules: ['parts'], demands: false, rfqs: false },
  { modules: ['inventory'], demands: false, rfqs: false },
  { modules: ['procurement'], demands: true, rfqs: false },
  { modules: mixed, demands: true, rfqs: true },
  { modules: ['parts', 'procurement'], demands: true, rfqs: false },
  { modules: ['parts', 'procurement', 'rfq'], demands: true, rfqs: true },
] as const;

type RfqChange = Parameters<RfqRepository['moveRfq']>[3];
type BidderScope = { organizationId: string } & ({ ids: readonly string[] } | { id: string });

async function bidderIds(scope: BidderScope): Promise<Set<string>> {
  const { organizationId } = scope;
  const ids = 'ids' in scope ? scope.ids : [scope.id];
  if (organizationId !== buyerId || getOrganizationId() !== organizationId) {
    throw new Error('Unexpected bidder tenant');
  }
  return new Set(ids.includes(rfqId) ? [bidderId] : []);
}

it('scopes the bidder fixture to the request tenant and selected RFQs', async () => {
  const context = createSystemContext({ correlationId: 'COR_1', organizationId: buyerId });
  const scope = { organizationId: buyerId, ids: [rfqId] };
  await runWithContext(context, async () => {
    await expect(bidderIds(scope)).resolves.toEqual(new Set([bidderId]));
    await expect(bidderIds({ organizationId: buyerId, id: rfqId })).resolves.toEqual(
      new Set([bidderId]),
    );
    await expect(bidderIds({ organizationId: buyerId, id: 'R2' })).resolves.toEqual(new Set());
    await expect(bidderIds({ ...scope, ids: [] })).resolves.toEqual(new Set());
    await expect(bidderIds({ ...scope, ids: ['R2'] })).resolves.toEqual(new Set());
    await expect(bidderIds({ ...scope, organizationId: bidderId })).rejects.toThrow(
      'Unexpected bidder tenant',
    );
  });
  await runWithContext({ ...context, organizationId: bidderId }, async () => {
    await expect(bidderIds(scope)).rejects.toThrow('Unexpected bidder tenant');
    await expect(bidderIds({ ...scope, organizationId: bidderId })).rejects.toThrow(
      'Unexpected bidder tenant',
    );
  });
});

// ADR-070 §5. Return identity facts only. The buyer service decides whether to disclose a page.
function liveMemberships(): { organizations: Set<string>; readonly reads: number } {
  // An unrelated membership must neither cause a conflict nor suffice after buyer revocation.
  const organizations = new Set([buyerId, unrelatedId]);
  let reads = 0;
  jest.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    reads++;
    const req = new Request(input, init);
    if (
      req.url !== identityUrl + '/v1/users/U1/organizations' ||
      req.method !== 'GET' ||
      !req.headers.get('x-internal-token') ||
      req.headers.has('authorization')
    ) {
      throw new Error('Unexpected identity request');
    }
    return Response.json({
      userId: 'U1',
      memberships: Array.from(organizations, (organizationId) => ({
        organizationId,
        roles: ['ORGANIZATION_ADMIN'],
      })),
      asOf: now.toISOString(),
    });
  });
  return {
    organizations,
    get reads() {
      return reads;
    },
  };
}

function bootWithRoutingProbes(...modules: ProvinceModule[]): ReturnType<typeof bootProfile> {
  return bootProfile(modules, modules.includes('rfq') ? probeRegistration : undefined);
}

function profileEnvironment(
  modules: readonly ProvinceModule[],
  kek?: string,
): ProcurementRuntimeEnv {
  return loadProcurementRuntimeEnv({
    PROCUREMENT_RFQ_KEKS: kek && `synthetic:${kek}`,
    PROCUREMENT_RFQ_KEK_CURRENT: kek && 'synthetic',
    RASTA_PROVINCE_PROFILE: JSON.stringify({ provinceId: 'آزمایش', modules }),
    NODE_ENV: 'test',
    KAFKA_BROKERS: 'localhost:9092',
    KAFKA_ALLOW_PLAINTEXT: 'true',
    OIDC_ISSUER_URL: 'http://localhost:8080/realms/rasta',
    OIDC_JWKS_URI: 'http://localhost:8080/realms/rasta/protocol/openid-connect/certs',
    OIDC_AUDIENCE: 'rasta-api',
    IDENTITY_SERVICE_URL: identityUrl,
    INTERNAL_TOKEN_SECRET: randomBytes(32).toString('hex'),
    DATABASE_URL: 'postgresql://u:p@localhost:5433/rasta_procurement?schema=public',
  });
}

async function bootProfile(
  modules: readonly ProvinceModule[],
  registration?: provincialRfq.RfqRegistration,
  kek?: string,
) {
  const startup = profileEnvironment(modules, kek);
  // A second read between preflight and Nest startup would fail or change the selection.
  jest.replaceProperty(process, 'env', {});
  const rfq = {
    id: rfqId,
    organizationId: buyerId,
    aggregationId: 'A1',
    productId: 'P1',
    totalQuantity: 2,
    procurementNature: 'INQUIRY',
    issuedAt: new Date('2026-11-30T00:00:00Z'),
    criteriaCount: 1,
    criteriaDigest: criteriaDigest([criterion]),
    invitationCount: 1,
    status: 'PUBLISHED',
    version: 1,
    sweepFence: 'F1',
    quotationClosingAt: new Date(now.getTime() - 1),
  };
  const enqueue = jest.fn();
  const readTenants: string[] = [];
  const emptyPage = async (): Promise<never[]> => {
    readTenants.push(getOrganizationId());
    return [];
  };
  const listDemands = jest.fn(emptyPage);
  const listAggregations = jest.fn(emptyPage);
  const scope = { organizationId: rfq.organizationId, rfqId: rfq.id };
  type Page = readonly (typeof rfq)[];
  function childrenOf<T>(rows: Page, child: T): Map<string, T[]> {
    if (
      getOrganizationId() !== buyerId ||
      rows.some(({ id, organizationId }) => id !== rfq.id || organizationId !== buyerId)
    ) {
      throw new Error('Unexpected RFQ scope');
    }
    return new Map(rows.map(({ id }) => [id, [child]]));
  }
  const repository = {
    listRfqs: jest.fn(async ({ status }: RfqPageFilter) => {
      const tenant = getOrganizationId();
      readTenants.push(tenant);
      if (tenant !== rfq.organizationId) throw new Error('Unexpected RFQ tenant');
      return status && status !== rfq.status ? [] : [rfq];
    }),
    findRfq: jest.fn(async (id: string) =>
      getOrganizationId() === buyerId && id === rfq.id ? rfq : null,
    ),
    buyerRecord: jest.fn(async (row: typeof rfq) => ({
      rfq: row,
      criteria: childrenOf([row], { ...scope, ...criterion, position: 1 }).get(row.id),
      invitations: childrenOf([row], {
        ...scope,
        supplierOrganizationId: bidderId,
        invitedAt: rfq.issuedAt,
      }).get(row.id),
    })),
    bidderIds: jest.fn(bidderIds),
    criteriaOf: jest.fn(async (rows: Page) =>
      childrenOf(rows, { ...scope, ...criterion, position: 1 }),
    ),
    invitationsOf: jest.fn(async (rows: Page) =>
      childrenOf(rows, { ...scope, supplierOrganizationId: bidderId, invitedAt: rfq.issuedAt }),
    ),
    claimDue: jest
      .fn()
      .mockResolvedValueOnce([
        { id: rfq.id, organizationId: rfq.organizationId, fence: rfq.sweepFence },
      ])
      .mockResolvedValue([]),
    // Keep the locked version stable while the close updates the stored row.
    lockRfq: jest.fn(async () => ({ ...rfq })),
    closeBacklog: jest.fn(async () => ({ due: 0, oldestDueAgeSeconds: 0 })),
    moveRfq: jest.fn(async (_tx: unknown, row: typeof rfq, status: string, change: RfqChange) => {
      Object.assign(rfq, change, { status, version: row.version + 1 });
      return { ...rfq };
    }),
    countStandingQuotations: jest.fn(async () => 0),
    release: jest.fn(),
  };
  // A different tenant's window fell behind by two full periods while disabled.
  const overdue = {
    id: 'A2',
    organizationId: 'ORG-B',
    productId: 'P2',
    status: 'OPEN',
    version: 1,
    sweepFence: 'F2',
    closesAt: new Date('2026-11-30T21:30:00Z'),
    windowHours: 1,
    shortfallPolicy: 'EXTEND',
    extensionCount: 0,
    demandCount: 1,
    totalQuantity: 1n,
    minQuantity: 2,
  };
  const writeTenants: string[] = [];
  let savedWindow: typeof overdue & { updatedAt: Date };
  const extendWindow = jest.fn(
    async (_tx: unknown, row: typeof overdue, closesAt: Date, windows: number, updatedAt: Date) => {
      writeTenants.push(getOrganizationId());
      savedWindow = {
        ...row,
        closesAt,
        updatedAt,
        extensionCount: row.extensionCount + windows,
        version: row.version + 1,
      };
    },
  );
  const aggregationAfter = jest.fn(async () => savedWindow);
  const windows = {
    claimDue: jest
      .fn()
      .mockResolvedValueOnce([
        { id: overdue.id, organizationId: overdue.organizationId, fence: overdue.sweepFence },
      ])
      .mockResolvedValue([]),
    lockForSweep: jest.fn(async () => overdue),
    release: jest.fn(),
  };
  const backlog = jest.fn(async () => ({
    due: 0,
    oldestDueAgeSeconds: 0,
    demandsToFollow: 0,
    maxAttempts: 0,
    maxExtensionCount: 0,
  }));
  const relay = { start: jest.fn(), stop: jest.fn() };
  const pendingCount = jest.fn(async () => 0);
  const purgeExpired = jest.fn();
  const databaseStop = jest.fn();
  const readApprovals = jest.fn<Promise<unknown[]>, [TemplateStringsArray, ...unknown[]]>();
  const transaction = jest.fn((work: (tx: object) => Promise<unknown>) => work({}));
  if (registration) {
    jest.spyOn(provincialRfq, 'reviewedRfqRegistration').mockReturnValue(registration);
  }
  const mod = await Test.createTestingModule({ imports: [AppModule.forRoot(startup)] })
    .overrideProvider(LOGGER)
    .useValue({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() })
    .overrideProvider(PrismaService)
    .useValue({
      assertRuntimeRole: jest.fn(),
      stop: databaseStop,
      client: { $queryRaw: readApprovals },
      transaction,
    })
    .overrideProvider(KafkaEventPublisher)
    .useValue({ stop: jest.fn() })
    .overrideProvider(OutboxRelay)
    .useValue(relay)
    .overrideProvider(OutboxPurgeScheduler)
    .useValue({ start: jest.fn(), stop: jest.fn() })
    .overrideProvider(PrismaOutboxStore)
    .useValue({
      pendingCount,
      activeLeaseCount: () => 0,
      oldestPendingAgeSeconds: () => 0,
    })
    .overrideProvider(IdempotencyStore)
    .useValue({ purgeExpired })
    .overrideProvider(DemandRepository)
    .useValue({ extendWindow, aggregationAfter, listDemands, listAggregations })
    .overrideProvider(WindowSweepRepository)
    .useValue({ ...windows, backlog })
    .overrideProvider(RfqRepository)
    .useValue(repository)
    .overrideProvider(DatabaseClock)
    .useValue({ now: () => now })
    .overrideProvider(EventPublisher)
    .useValue({ enqueue })
    .overrideProvider(AUTH_OPTIONS)
    .useValue(apiAuthOptions(startup))
    .compile();
  const app = mod.createNestApplication();
  const windowStart = jest.spyOn(mod.get(AggregationWindowSweeper), 'start');
  const rfqStart = jest.spyOn(mod.get(RfqCloseSweeper), 'start');
  const env = mod.get<ProcurementRuntimeEnv>(ENV);
  expect(env).toBe(startup);
  app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1' });
  await app.init();
  return {
    app,
    env,
    rfq,
    repository,
    enqueue,
    windows,
    extendWindow,
    aggregationAfter,
    listDemands,
    listAggregations,
    readTenants,
    writeTenants,
    windowStart,
    backlog,
    relay,
    rfqStart,
    pendingCount,
    purgeExpired,
    databaseStop,
    readApprovals,
    transaction,
  };
}

let running: INestApplication | undefined;
afterEach(async () => {
  await running?.close();
  running = undefined;
  jest.useRealTimers();
  jest.restoreAllMocks();
});

it('keeps API fixture overrides local even when profile validation fails', () => {
  const profile = JSON.stringify({ provinceId: 'آزمایش', modules: ['parts'] });
  const database = 'postgresql://u:p@localhost:5433/rasta_procurement?schema=public';
  jest.replaceProperty(process, 'env', {
    NODE_ENV: 'test',
    DATABASE_URL_PROCUREMENT: database,
    RASTA_PROVINCE_PROFILE: profile,
  });
  const selected = JSON.stringify({ provinceId: 'آزمایش', modules: ['procurement', 'rfq'] });
  const enabled = apiEnvironment({ RASTA_PROVINCE_PROFILE: selected });
  const disabled = apiEnvironment({ RASTA_PROVINCE_PROFILE: profile });
  expect(Reflect.set(enabled, 'profile', disabled.profile)).toBe(false);
  expect(Reflect.set(disabled, 'profile', enabled.profile)).toBe(false);
  expect(enabled.profile.modules).toEqual(['procurement', 'rfq']);
  expect(disabled.profile.modules).toEqual(['parts']);
  expect(() => apiEnvironment({ RASTA_PROVINCE_PROFILE: '{}' })).toThrow();
  expect(apiEnvironment({ RASTA_PROVINCE_PROFILE: profile }).profile.modules).toEqual(['parts']);
  // Explicit overrides must leave the inherited test environment intact.
  expect(apiEnvironment({}).profile.modules).toEqual(['parts']);
  expect(process.env).toEqual({
    NODE_ENV: 'test',
    DATABASE_URL_PROCUREMENT: database,
    RASTA_PROVINCE_PROFILE: profile,
  });
});

it('rejects an incomplete RFQ profile during startup', async () => {
  await expect(bootWithRoutingProbes('parts', 'rfq')).rejects.toThrow('rfq requires procurement');
});

it('boots without the RFQ service or opening dependencies when only procurement is enabled', async () => {
  const identity = liveMemberships();
  const { app, repository, enqueue } = await bootWithRoutingProbes('procurement');
  running = app;
  const rfqs = app.get(RfqService);
  expect(rfqs).not.toBeInstanceOf(RfqService);
  await expect(async () => rfqs.getRfq(rfqId)).rejects.toMatchObject({ code: 'FORBIDDEN' });
  expect(() => app.get(QuotationService).requestHasher(rfqId)).toThrow(
    expect.objectContaining({ code: 'FORBIDDEN' }),
  );
  const response = await client({ app }, firstBuyer)
    .openQuotations(rfqId, { expectedVersion: 1 })
    .expect(403);
  expect(response.body).toMatchObject({ code: 'FORBIDDEN' });
  expect(identity.reads).toBe(0);
  expect(repository.lockRfq).not.toHaveBeenCalled();
  expect(enqueue).not.toHaveBeenCalled();
});

// Exercise the integration boundary only. No opening implementation or key material in this probe.
const check = jest.fn();
const memberships = jest.fn();
const evidence = jest.fn();
const evaluation = jest.fn();
const qualify = jest.fn();
const dispatch = jest.fn();
const evidenceToken = Symbol('test-rfq-evidence');

class EvidenceProbe {
  constructor(readonly tokens: InternalTokenService) {
    evidence();
  }

  unavailable(): never {
    throw RastaError.upstreamUnavailable('rfq-evidence');
  }
}

@Injectable()
class EvaluationProbe {
  constructor(
    private readonly access: ProcurementAccess,
    @Inject(evidenceToken) private readonly client: EvidenceProbe,
  ) {
    evaluation();
  }

  check(id: string, quotationId: string): never {
    const caller = this.access.assertRfqCaller();
    this.access.assertRfqBuyerRole(caller, 'command');
    qualify(caller.organizationId, id, quotationId, getContext().userId);
    return this.client.unavailable();
  }

  accessEvaluation(id: string, operation: 'evaluation' | 'evaluate'): never {
    const caller = this.access.assertRfqCaller();
    this.access.assertRfqBuyerRole(caller, operation === 'evaluation' ? 'read' : 'command');
    dispatch(caller.organizationId, id, operation, getContext().userId);
    return this.client.unavailable();
  }
}

@Controller({ path: 'rfqs', version: '1' })
class EvaluationControllerProbe {
  constructor(private readonly evaluation: EvaluationProbe) {}

  @RequirePlatformUserId()
  @Post(':id/evaluations')
  check(@Param('id') id: string, @Body('quotationId') quotationId: string): never {
    return this.evaluation.check(id, quotationId);
  }

  @RequirePlatformUserId()
  @Get(':id/evaluation')
  read(@Param('id') id: string): never {
    return this.evaluation.accessEvaluation(id, 'evaluation');
  }

  @RequirePlatformUserId()
  @Post(':id/evaluate')
  freeze(@Param('id') id: string): never {
    return this.evaluation.accessEvaluation(id, 'evaluate');
  }
}

@Injectable()
class OpeningProbe {
  constructor(
    private readonly access: ProcurementAccess,
    identity: OpeningMemberships,
    @Inject(RFQ_KEY_PROVIDER) private readonly keys: EnvKekProvider,
  ) {
    memberships(identity);
  }

  read(id: string): never {
    const caller = this.access.assertRfqCaller();
    this.access.assertRfqBuyerRole(caller, 'read');
    dispatch(caller.organizationId, id, 'quotations', getContext().userId);
    throw RastaError.upstreamUnavailable('rfq-quotations');
  }

  check(id: string): void {
    const caller = this.access.assertRfqCaller();
    this.access.assertRfqBuyerRole(caller, 'command');
    check(caller.organizationId, id, getContext().userId);
    if (!this.keys.configured) throw RastaError.upstreamUnavailable('rfq-key-provider');
  }
}

@Controller({ path: 'rfqs', version: '1' })
class OpeningControllerProbe {
  constructor(private readonly opening: OpeningProbe) {}

  @RequirePlatformUserId()
  @Get(':id/quotations')
  quotations(@Param('id') id: string): never {
    return this.opening.read(id);
  }

  @RequirePlatformUserId()
  @Post(':id/open-quotations')
  check(@Param('id') id: string): void {
    this.opening.check(id);
  }
}

const probeRegistration: provincialRfq.RfqRegistration = {
  openingController: OpeningControllerProbe,
  evaluationController: EvaluationControllerProbe,
  buyerService: RfqService,
  memberships: OpeningMemberships,
  evidenceToken,
  evidence: {
    provide: evidenceToken,
    inject: [InternalTokenService],
    useFactory: (tokens): EvidenceProbe => new EvidenceProbe(tokens),
  },
  opening: OpeningProbe,
  evaluation: EvaluationProbe,
};

const enabledProfiles = deployments.filter(({ rfqs }) => rfqs);
const missingRegistration = 'Enabled RFQ requires the complete reviewed RFQ registration';

it.each([
  { modules: ['rfq'], reason: 'rfq requires procurement' },
  { modules: ['procurement', 'rfq'], reason: missingRegistration },
])('closes the supplier fixture when startup rejects $modules', async ({ modules, reason }) => {
  jest.replaceProperty(process, 'env', {
    NODE_ENV: 'test',
    DATABASE_URL_PROCUREMENT: 'postgresql://u:p@localhost:5433/rasta_procurement?schema=public',
  });
  jest.spyOn(provincialRfq, 'reviewedRfqRegistration').mockReturnValue(undefined);
  const start = jest.spyOn(supplierStub, 'startSupplierStub');
  const supplier = await supplierStub.startSupplierStub({ now: async () => new Date() });
  const close = jest.spyOn(supplier, 'close');
  try {
    start.mockResolvedValueOnce(supplier);
    await expect(
      startRfqApi({ RASTA_PROVINCE_PROFILE: JSON.stringify({ provinceId: 'آزمایش', modules }) }),
    ).rejects.toThrow(reason);
    expect(close).toHaveBeenCalledTimes(1);
  } finally {
    if (!close.mock.calls.length) await supplier.close();
  }
});

it.each(enabledProfiles)(
  'refuses $modules without a reviewed registration even with a key',
  async ({ modules }) => {
    jest.spyOn(provincialRfq, 'reviewedRfqRegistration').mockReturnValue(undefined);
    await expect(
      bootProfile(modules, undefined, randomBytes(32).toString('base64')),
    ).rejects.toThrow(missingRegistration);
  },
);

it.each(Object.keys(probeRegistration))('rejects a registration missing %s', async (binding) => {
  const incomplete = { ...probeRegistration };
  Reflect.deleteProperty(incomplete, binding);
  await expect(bootProfile(mixed, incomplete)).rejects.toThrow(missingRegistration);
});

it('rejects a duplicated dependency in place of evaluation', async () => {
  await expect(
    bootProfile(mixed, { ...probeRegistration, evaluation: OpeningProbe }),
  ).rejects.toThrow(missingRegistration);
});

@Controller({ path: 'rfqs', version: '1' })
class EmptyControllerProbe {}

@Controller({ path: 'rfqs', version: '1' })
class UnlinkedControllerProbe {
  @Post(':id/evaluations')
  check(): never {
    throw new Error('Unexpected dispatch');
  }
}

@Public('synthetic invalid RFQ registration')
class PublicControllerProbe extends EvaluationControllerProbe {}

@AllowService('synthetic-service')
class ServiceControllerProbe extends EvaluationControllerProbe {}

@SkipTenantScope('synthetic invalid RFQ registration')
class UnscopedControllerProbe extends EvaluationControllerProbe {}

class WrongFreezeVerbProbe extends EvaluationControllerProbe {
  @RequirePlatformUserId()
  @Get(':id/evaluate')
  override freeze(id: string): never {
    return super.freeze(id);
  }
}

class ExtraComparisonProbe extends OpeningControllerProbe {
  @RequirePlatformUserId()
  @Get(':id/comparison')
  comparison(): never {
    throw new Error('Unexpected dispatch');
  }
}

it('rejects an opening controller that also exposes comparison', async () => {
  await expect(
    bootProfile(mixed, { ...probeRegistration, openingController: ExtraComparisonProbe }),
  ).rejects.toThrow(missingRegistration);
});

it.each([
  { reason: 'duplicate controller', controller: OpeningControllerProbe },
  { reason: 'service in place of a controller', controller: EvidenceProbe },
  { reason: 'missing route', controller: EmptyControllerProbe },
  { reason: 'wrong freeze verb', controller: WrongFreezeVerbProbe },
  { reason: 'missing platform user requirement', controller: UnlinkedControllerProbe },
  { reason: 'public route', controller: PublicControllerProbe },
  { reason: 'service route', controller: ServiceControllerProbe },
  { reason: 'tenant scope exemption', controller: UnscopedControllerProbe },
])('rejects an evaluation binding with a $reason', async ({ controller }) => {
  await expect(
    bootProfile(mixed, { ...probeRegistration, evaluationController: controller }),
  ).rejects.toThrow(missingRegistration);
});

it('rejects swapped opening and evaluation controllers before resolving evidence', async () => {
  await expect(
    bootProfile(mixed, {
      ...probeRegistration,
      openingController: EvaluationControllerProbe,
      evaluationController: OpeningControllerProbe,
    }),
  ).rejects.toThrow(missingRegistration);
  expect(evidence).not.toHaveBeenCalled();
});

it('rejects a factory that resolves without an evidence client during Nest startup', async () => {
  const useFactory = jest.fn(async () => undefined);
  const provider = { ...probeRegistration.evidence };
  Reflect.set(provider, 'useFactory', useFactory);
  await expect(bootProfile(mixed, { ...probeRegistration, evidence: provider })).rejects.toThrow(
    missingRegistration,
  );
  expect(useFactory).toHaveBeenCalledWith(expect.any(InternalTokenService));
});

it.each([
  ['class instead of factory', EvidenceProbe],
  ['missing provider token', { ...probeRegistration.evidence, provide: undefined }],
  [
    'different symbol with the same description',
    { ...probeRegistration.evidence, provide: Symbol('test-rfq-evidence') },
  ],
  ['missing factory', { ...probeRegistration.evidence, useFactory: undefined }],
  ['ambiguous strategy', { ...probeRegistration.evidence, useValue: {} }],
  ['missing dependencies', { ...probeRegistration.evidence, inject: undefined }],
  ['empty dependencies', { ...probeRegistration.evidence, inject: [] }],
  ['obsolete dependencies', { ...probeRegistration.evidence, inject: [ENV, InternalTokenService] }],
  ['wrong dependency', { ...probeRegistration.evidence, inject: [LOGGER] }],
  ['extra dependency', { ...probeRegistration.evidence, inject: [InternalTokenService, ENV] }],
] as const)('rejects evidence with %s before provider construction', async (_, provider) => {
  const invalid = { ...probeRegistration };
  Reflect.set(invalid, 'evidence', provider);
  await expect(bootProfile(mixed, invalid)).rejects.toThrow(missingRegistration);
  expect(evidence).not.toHaveBeenCalled();
});

it.each([
  { binding: 'memberships', token: ProcurementAccess },
  { binding: 'opening', token: IdempotencyStore },
  { binding: 'evaluation', token: QuotationService },
  { binding: 'openingController', token: HealthController },
])('rejects a conflicting $binding before building the module', ({ binding, token }) => {
  const registration = { ...probeRegistration, [binding]: token };
  jest.spyOn(provincialRfq, 'reviewedRfqRegistration').mockReturnValue(registration);
  const startup = profileEnvironment(mixed);
  expect(() => AppModule.forRoot(startup)).toThrow(missingRegistration);
});

it.each([
  { binding: 'environment', token: ENV },
  { binding: 'database', token: PrismaService },
  { binding: 'RFQ repository', token: RfqRepository },
  { binding: 'authorization', token: ProcurementAccess },
  { binding: 'approval status', token: BUYER_APPROVAL_STATUS_DEPENDENCIES },
  { binding: 'approver inbox', token: APPROVER_INBOX_DEPENDENCIES },
  { binding: 'key provider', token: RFQ_KEY_PROVIDER },
  { binding: 'opening service', token: OpeningProbe },
  { binding: 'internal tokens', token: InternalTokenService },
])('rejects an evidence token colliding with $binding', ({ token }) => {
  jest.spyOn(provincialRfq, 'reviewedRfqRegistration').mockReturnValue({
    ...probeRegistration,
    evidenceToken: token,
    evidence: { ...probeRegistration.evidence, provide: token },
  });
  const startup = profileEnvironment(mixed);
  expect(() => AppModule.forRoot(startup)).toThrow(missingRegistration);
});

async function assertProtectedRoutes(app: INestApplication, id: string): Promise<void> {
  const api = request(app.getHttpServer());
  const unlinked = actor(buyerId, ['ORGANIZATION_ADMIN'], { rastaUserId: null });
  for (const action of ['open-quotations', 'evaluations', 'evaluate']) {
    const path = `/v1/rfqs/${id}/${action}`;
    await api.post(path).expect(401);
    await api
      .post(path)
      .set('Authorization', `Bearer ${unlinked}`)
      .set('Idempotency-Key', key())
      .expect(403);
  }
  for (const path of [
    `/v1/rfqs/${id}/quotations`,
    `/v1/rfqs/${id}/evaluation`,
    `/v1/rfqs/${id}/purchase-order-approvals`,
    inboxPath,
    inboxDetail,
  ]) {
    await api.get(path).expect(401);
    await api.get(path).set('Authorization', `Bearer ${unlinked}`).expect(403);
  }
  await api
    .get(`/v1/rfqs/${id}/comparison`)
    .set('Authorization', `Bearer ${firstBuyer}`)
    .expect(404);
}

it.each([
  { modules: mixed, enabled: true, register: true },
  { modules: ['parts', 'procurement', 'rfq'], enabled: true, register: true },
  { modules: ['parts', 'procurement'], enabled: false, register: true },
  { modules: ['parts', 'procurement'], enabled: false, register: false },
  { modules: ['parts'], enabled: false, register: false },
] as const)(
  'gates quotation reads, opening and evaluation with $modules and registration=$register',
  async ({ modules, enabled, register }) => {
    const resolveRegistration = jest.spyOn(provincialRfq, 'reviewedRfqRegistration');
    const identity = liveMemberships();
    const configured = jest.spyOn(EnvKekProvider.prototype, 'configured', 'get');
    const unwrap = jest.spyOn(EnvKekProvider.prototype, 'unwrap');
    const wrap = jest.spyOn(EnvKekProvider.prototype, 'wrap');
    // Even a well-formed key left in the environment must stay out of a disabled provider.
    const { app, enqueue, repository } = await bootProfile(
      modules,
      register ? probeRegistration : undefined,
      enabled ? undefined : randomBytes(32).toString('base64'),
    );
    running = app;
    expect(resolveRegistration).toHaveBeenCalledTimes(Number(enabled));
    const id = rfqId;
    const quotationId = 'QUO_PRIVATE_SYNTHETIC_1';
    const body = { quotationId, kind: 'QUALIFICATION', qualified: true };
    const opening = { expectedVersion: 1 };
    await assertProtectedRoutes(app, id);
    for (const [caller, status] of [
      [client({ app }, 'unknown'), 401],
      [client({ app }, actor(bidderId, ['SUPPLIER'])), 403],
      [client({ app }, firstBuyer, { 'X-Organization-Id': bidderId }), 403],
    ] as const) {
      await caller.openQuotations(id, opening).expect(status);
      await caller.recordEvaluation(id, body).expect(status);
      await caller.quotations(id).expect(status);
      await caller.evaluation(id).expect(status);
      await caller.evaluate(id, opening).expect(status);
    }
    const reader = client({ app }, buyer(buyerId));
    await reader.openQuotations(id, opening).expect(403);
    await reader.recordEvaluation(id, body).expect(403);
    await reader.evaluate(id, opening).expect(403);
    expect(check).not.toHaveBeenCalled();
    expect(qualify).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
    expect(configured).not.toHaveBeenCalled();

    // Routing probes stop at the dependency boundary without returning any buyer data.
    for (const token of [firstBuyer, secondBuyer]) {
      const caller = client({ app }, token);
      const evaluationKey = key();
      const freezeKey = key();
      for (const operation of [
        () => caller.openQuotations(id, opening),
        () => caller.recordEvaluation(id, body, evaluationKey),
        () => caller.quotations(id),
        () => caller.evaluation(id),
        () => caller.evaluate(id, opening, freezeKey),
      ]) {
        const result = await operation().expect(enabled ? 503 : 403);
        expect(result.body).toMatchObject({ code: enabled ? 'UPSTREAM_UNAVAILABLE' : 'FORBIDDEN' });
        expect(result.text).not.toContain(bidderId);
        expect(result.text).not.toContain(quotationId);
        expect(result.body).not.toHaveProperty('items');
      }
      if (!enabled) {
        await caller.recordEvaluation(id, body, evaluationKey).expect(403);
        await caller.evaluate(id, opening, freezeKey).expect(403);
      }
    }
    expect(dispatch.mock.calls).toEqual(
      enabled
        ? [
            [buyerId, id, 'quotations', 'U1'],
            [buyerId, id, 'evaluation', 'U1'],
            [buyerId, id, 'evaluate', 'U1'],
            [buyerId, id, 'quotations', 'U2'],
            [buyerId, id, 'evaluation', 'U2'],
            [buyerId, id, 'evaluate', 'U2'],
          ]
        : [],
    );
    expect(memberships).toHaveBeenCalledTimes(Number(enabled));
    expect(evidence).toHaveBeenCalledTimes(Number(enabled));
    expect(evaluation).toHaveBeenCalledTimes(Number(enabled));
    if (enabled) {
      expect(memberships).toHaveBeenCalledWith(app.get(OpeningMemberships));
      const client = app.get<EvidenceProbe>(evidenceToken);
      expect(client.tokens).toBe(app.get(InternalTokenService));
    } else {
      expect(() => app.get(evidenceToken)).toThrow();
    }
    expect(qualify.mock.calls).toEqual(
      enabled
        ? [
            [buyerId, id, quotationId, 'U1'],
            [buyerId, id, quotationId, 'U2'],
          ]
        : [],
    );
    expect(identity.reads).toBe(0);
    expect(check.mock.calls).toEqual(
      enabled
        ? [
            [buyerId, id, 'U1'],
            [buyerId, id, 'U2'],
          ]
        : [],
    );
    expect(configured).toHaveBeenCalledTimes(enabled ? 2 : 0);
    expect(unwrap).not.toHaveBeenCalled();
    expect(wrap).not.toHaveBeenCalled();
    expect(repository.lockRfq).not.toHaveBeenCalled();
    expect(repository.moveRfq).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
    if (!enabled) expect(app.get<EnvKekProvider>(RFQ_KEY_PROVIDER).configured).toBe(false);
  },
);

it.each(deployments)('starts workers for $modules', async ({ modules, demands, rfqs }) => {
  jest.useFakeTimers({ now });
  const active = await bootWithRoutingProbes(...modules);
  const { app, env, repository, enqueue, windows, backlog, relay, rfqStart, pendingCount } = active;
  running = app;
  await jest.advanceTimersByTimeAsync(
    Math.max(env.PROCUREMENT_WINDOW_SWEEP_INTERVAL_MS, env.PROCUREMENT_RFQ_CLOSE_SWEEP_INTERVAL_MS),
  );
  expect(relay.start).toHaveBeenCalledTimes(1);
  expect(pendingCount).toHaveBeenCalledTimes(1);
  expect(rfqStart).toHaveBeenCalledTimes(Number(rfqs));
  expect(active.windowStart).toHaveBeenCalledTimes(Number(demands));
  expect(backlog).toHaveBeenCalledTimes(Number(demands));
  expect(repository.closeBacklog).toHaveBeenCalledTimes(Number(rfqs));
  expect(enqueue).toHaveBeenCalledTimes(Number(demands) + Number(rfqs));
  if (demands) {
    expect(windows.lockForSweep).toHaveBeenCalledWith({}, 'ORG-B', 'A2');
    expect(active.writeTenants).toEqual(['ORG-B']);
    expect(active.aggregationAfter).toHaveBeenCalledWith(
      {},
      expect.objectContaining({ id: 'A2', organizationId: 'ORG-B' }),
    );
    expect(active.extendWindow).toHaveBeenCalledWith(
      {},
      expect.objectContaining({ id: 'A2', organizationId: 'ORG-B' }),
      new Date('2026-12-01T00:30:00Z'),
      3,
      now,
    );
    expect(windows.release).toHaveBeenCalledWith({}, expect.objectContaining({ id: 'A2' }), 'F2');
    expect(enqueue).toHaveBeenCalledWith(
      {},
      expect.objectContaining({
        eventName: 'AGGREGATION_WINDOW_EXTENDED',
        organizationId: 'ORG-B',
        aggregateId: 'A2',
        payload: expect.objectContaining({ windows: 3, closesAt: '2026-12-01T00:30:00.000Z' }),
      }),
    );
  } else {
    expect(windows.claimDue).not.toHaveBeenCalled();
  }
  if (!rfqs) {
    expect(repository.claimDue).not.toHaveBeenCalled();
    expect(repository.moveRfq).not.toHaveBeenCalled();
    expect(active.rfq).toMatchObject({ status: 'PUBLISHED', version: 1 });
    return;
  }
  expect(repository.lockRfq).toHaveBeenCalledWith({}, 'ORG-A', rfqId);
  expect(repository.moveRfq).toHaveBeenCalledTimes(1);
  expect(repository.moveRfq).toHaveBeenCalledWith(
    {},
    expect.objectContaining({ id: rfqId }),
    'CLOSED',
    { closedAt: now, updatedAt: now, closedBy: null },
  );
  expect(active.rfq).toMatchObject({
    status: 'CLOSED',
    version: 2,
    closedAt: now,
    closedBy: null,
    updatedAt: now,
  });
  expect(enqueue).toHaveBeenCalledWith(
    {},
    expect.objectContaining({
      eventName: 'RFQ_CLOSED',
      organizationId: 'ORG-A',
      aggregateId: rfqId,
      payload: expect.objectContaining({ trigger: 'SWEEPER', quotationCount: 0, rfqVersion: 2 }),
    }),
  );
  expect(repository.release).toHaveBeenCalledWith({}, expect.objectContaining({ id: rfqId }), 'F1');
});

it.each(['resolved', 'rejected'])(
  'drains upkeep before disconnect and ignores a late %s window sample',
  async (outcome) => {
    jest.useFakeTimers({ now });
    const active = await bootWithRoutingProbes(...mixed);
    running = active.app;
    await jest.advanceTimersByTimeAsync(0);
    const windowsDue = jest.spyOn(windowSweepDue, 'set');
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    active.backlog.mockImplementationOnce(async () => {
      await blocked;
      if (outcome === 'rejected') throw new Error('windows unavailable');
      return {
        due: 1,
        oldestDueAgeSeconds: 1,
        demandsToFollow: 0,
        maxAttempts: 0,
        maxExtensionCount: 0,
      };
    });
    await jest.advanceTimersByTimeAsync(upkeepIntervalMs);
    expect(active.backlog).toHaveBeenCalledTimes(2);
    const closing = active.app.close();
    await jest.advanceTimersByTimeAsync(0);
    const earlyDisconnects = active.databaseStop.mock.calls.length;
    await jest.advanceTimersByTimeAsync(active.env.SHUTDOWN_TIMEOUT_MS);
    await closing;
    running = undefined;
    expect(active.databaseStop).toHaveBeenCalledTimes(1);
    release();
    await jest.advanceTimersByTimeAsync(upkeepIntervalMs);
    expect(active.repository.closeBacklog).toHaveBeenCalledTimes(1);
    expect(active.purgeExpired).toHaveBeenCalledTimes(1);
    expect(windowsDue).not.toHaveBeenCalled();
    expect(active.pendingCount).toHaveBeenCalledTimes(2);
    expect(earlyDisconnects).toBe(0);
  },
);

it('recovers overdue windows and RFQs on restart and samples each backlog independently', async () => {
  jest.useFakeTimers({ now });
  const disabled = await bootWithRoutingProbes('inventory');
  running = disabled.app;
  await jest.advanceTimersByTimeAsync(upkeepIntervalMs);
  expect(disabled.repository.claimDue).not.toHaveBeenCalled();
  expect(disabled.windows.claimDue).not.toHaveBeenCalled();
  expect(disabled.repository.closeBacklog).not.toHaveBeenCalled();
  expect(disabled.backlog).not.toHaveBeenCalled();
  expect(disabled.pendingCount).toHaveBeenCalledTimes(2);
  await disabled.app.close();
  running = undefined;

  const active = await bootWithRoutingProbes(...mixed);
  running = active.app;
  const windowsDue = jest.spyOn(windowSweepDue, 'set');
  const rfqsDue = jest.spyOn(rfqCloseDue, 'set');
  const { repository, backlog, pendingCount } = active;
  // Deployment changes only apply on restart. A failed read must not disable later ticks.
  process.env.RASTA_PROVINCE_PROFILE = '{}';
  pendingCount.mockRejectedValueOnce(new Error('outbox unavailable'));
  backlog.mockRejectedValueOnce(new Error('windows unavailable'));
  repository.closeBacklog.mockResolvedValueOnce({ due: 3, oldestDueAgeSeconds: 10 });
  await jest.advanceTimersByTimeAsync(upkeepIntervalMs);
  expect(active.enqueue).toHaveBeenCalledTimes(2);
  expect(rfqsDue).toHaveBeenLastCalledWith({ service: SERVICE_NAME }, 3);

  repository.closeBacklog.mockRejectedValueOnce(new Error('RFQs unavailable'));
  await jest.advanceTimersByTimeAsync(upkeepIntervalMs);
  expect(windowsDue).toHaveBeenLastCalledWith({ service: SERVICE_NAME }, 0);
  await jest.advanceTimersByTimeAsync(upkeepIntervalMs);
  expect(rfqsDue).toHaveBeenLastCalledWith({ service: SERVICE_NAME }, 0);
  expect(active.purgeExpired).toHaveBeenCalledTimes(4);
  expect(active.rfqStart).toHaveBeenCalledTimes(1);
  expect(active.windowStart).toHaveBeenCalledTimes(1);
  expect(active.relay.start).toHaveBeenCalledTimes(1);
  expect(active.extendWindow).toHaveBeenCalledTimes(1);
  expect(repository.moveRfq).toHaveBeenCalledTimes(1);
  expect(active.enqueue).toHaveBeenCalledTimes(2);
  expect(disabled.pendingCount).toHaveBeenCalledTimes(2);
});

it.each(deployments)(
  'uses the same selection for routes, tenant queries and workers with $modules',
  async ({ modules, demands, rfqs }) => {
    const identity = liveMemberships();
    const active = await bootWithRoutingProbes(...modules);
    const { app, listDemands, listAggregations, repository, readTenants } = active;
    const demandStatus = demands ? 400 : 403;
    const rfqStatus = rfqs ? 400 : 403;
    running = app;
    expect(app.get(RfqService) instanceof RfqService).toBe(rfqs);
    expect(app.get(QuotationService) instanceof QuotationService).toBe(rfqs);
    if (rfqs) {
      expect(app.get(SUPPLIER_STANDING)).toBe(app.get(SupplierStandingClient));
      expect(app.get(QuotationRepository)).toBeInstanceOf(QuotationRepository);
    } else {
      for (const token of [
        SupplierStandingClient,
        SUPPLIER_STANDING,
        QuotationRepository,
        OpeningMemberships,
        BuyerApprovalStatusController,
        BUYER_APPROVAL_STATUS_DEPENDENCIES,
        ApproverInboxReadController,
        APPROVER_INBOX_DEPENDENCIES,
        RfqEvidenceClient,
        RfqOpeningService,
        RfqQualificationService,
      ]) {
        expect(() => app.get(token)).toThrow(/could not find/i);
      }
      for (const response of [
        await client({ app }, firstBuyer).rfq(rfqId).expect(403),
        await client({ app }, firstBuyer).get(inboxPath).expect(403),
        await client({ app }, firstBuyer).get(inboxDetail).expect(403),
        await client({ app }, firstBuyer)
          .get('/v1/rfqs/' + rfqId + '/purchase-order-approvals')
          .expect(403),
        await request(app.getHttpServer())
          .get(buyerList)
          .set('Authorization', 'Bearer ' + firstBuyer)
          .expect(403),
      ]) {
        expect(response.body).toMatchObject({ code: 'FORBIDDEN' });
        expect(response.text).not.toContain(bidderId);
        expect(response.text).not.toContain(criterion.label);
      }
      expect(repository.findRfq).not.toHaveBeenCalled();
      expect(repository.buyerRecord).not.toHaveBeenCalled();
      expect(repository.listRfqs).not.toHaveBeenCalled();
    }
    // The guard must keep the selection used at boot, even if the environment changes.
    process.env.RASTA_PROVINCE_PROFILE = '{}';
    const api = request(app.getHttpServer());
    const bearer = `Bearer ${firstBuyer}`;
    await api.get('/v1/rfqs').expect(401);
    for (const resource of ['demand-requests', 'aggregations']) {
      await api
        .get('/v1/' + resource + '?limit=bad')
        .set('Authorization', bearer)
        .expect(demandStatus);
    }
    await api.get('/v1/rfqs?limit=bad').set('Authorization', bearer).expect(rfqStatus);
    await api
      .put(`/v1/rfqs/${rfqId}/quotations/mine`)
      .set('Authorization', `Bearer ${actor(bidderId, ['SUPPLIER'])}`)
      .expect(rfqStatus);
    for (const [path, status] of [
      ['/v1/aggregation-settings', demandStatus],
      ['/v1/aggregations/A1/rfq', rfqStatus],
      [`/v1/rfqs/${rfqId}/quotations/mine/withdraw`, rfqStatus],
    ] as const) {
      const response = await api.post(path).set('Authorization', bearer).expect(status);
      if (status === 403) expect(response.body).toMatchObject({ code: 'FORBIDDEN' });
    }
    expect(active.windowStart).toHaveBeenCalledTimes(Number(demands));
    expect(active.rfqStart).toHaveBeenCalledTimes(Number(rfqs));
    expect(readTenants).toEqual([]);
    expect(repository.bidderIds).not.toHaveBeenCalled();
    expect(identity.reads).toBe(0);
    for (const [path, enabled, read] of [
      ['/v1/demand-requests', demands, listDemands],
      ['/v1/aggregations', demands, listAggregations],
      [emptyBuyerList, rfqs, repository.listRfqs],
    ] as const) {
      // The user bids on the RFQ, which is outside the filtered page.
      if (path === emptyBuyerList) identity.organizations.add(bidderId);
      const response = await api
        .get(path)
        .query({ limit: 3 })
        .set('Authorization', bearer)
        .expect(enabled ? 200 : 403);
      expect(read).toHaveBeenCalledTimes(Number(enabled));
      expect(readTenants.splice(0)).toEqual(enabled ? ['ORG-A'] : []);
      if (enabled) {
        expect(read).toHaveBeenCalledWith(
          path === emptyBuyerList ? { limit: 3, status: 'CLOSED' } : { limit: 3 },
        );
        expect(response.body).toEqual({ items: [], nextCursor: null });
      } else {
        expect(response.body).toMatchObject({ code: 'FORBIDDEN' });
        expect(response.body).not.toHaveProperty('items');
      }
    }
    expect(repository.criteriaOf).toHaveBeenCalledTimes(Number(rfqs));
    expect(repository.invitationsOf).toHaveBeenCalledTimes(Number(rfqs));
    if (rfqs) {
      expect(repository.criteriaOf).toHaveBeenCalledWith([], false);
      expect(repository.invitationsOf).toHaveBeenCalledWith([]);
      expect(identity.reads).toBe(1);
      expect(repository.bidderIds).toHaveBeenCalledTimes(3);
      for (const [scope] of repository.bidderIds.mock.calls) {
        expect(scope).toMatchObject({ organizationId: buyerId, ids: [] });
      }
    } else {
      expect(repository.bidderIds).not.toHaveBeenCalled();
      expect(identity.reads).toBe(0);
    }
  },
);

describe('approval reads without purchase-order commands', () => {
  const command = '/v1/rfqs/' + rfqId + '/purchase-order';
  const status = command + '-approvals';

  async function bootStatus() {
    const { app, readApprovals, transaction, enqueue } = await bootProfile(mixed);
    running = app;
    const recordRefusal = jest
      .fn<Promise<void>, [{ data: { payload: unknown } }]>()
      .mockResolvedValue(undefined);
    const allocate = jest.fn().mockResolvedValue([{ allocated: 1n }]);
    transaction.mockImplementation((work) =>
      work({
        $queryRaw: readApprovals,
        $queryRawUnsafe: allocate,
        outboxMessage: { create: recordRefusal },
      }),
    );
    return { app, readApprovals, recordRefusal, enqueue };
  }

  it('scopes the inbox to the active authority and rechecks access on every read', async () => {
    const identity = liveMemberships();
    const { app, readApprovals, recordRefusal, enqueue } = await bootStatus();
    const approver = client({ app }, firstBuyer);
    const other = client(
      { app },
      actor(unrelatedId, ['ORGANIZATION_ADMIN'], { rastaUserId: 'U1' }),
    );
    readApprovals.mockResolvedValue([]);
    await approver
      .get(inboxPath)
      .expect('Cache-Control', 'private, no-store')
      .expect(200, { items: [], nextCursor: null });
    expect(readApprovals).toHaveBeenNthCalledWith(
      1,
      expect.any(Array),
      buyerId,
      ['ORGANIZATION_ADMIN'],
      expect.anything(),
    );
    expect(recordRefusal).not.toHaveBeenCalled();
    const hidden = await other.get(inboxDetail).expect(404);
    expect(hidden.text).not.toContain(buyerId);
    expect(readApprovals).toHaveBeenNthCalledWith(
      2,
      expect.any(Array),
      unrelatedId,
      ['ORGANIZATION_ADMIN'],
      expect.anything(),
    );

    identity.organizations.delete(buyerId);
    for (const path of [inboxPath, inboxDetail]) {
      const denied = await approver.get(path).expect(404);
      expect(denied.text).not.toContain(unrelatedId);
    }
    expect(identity.reads).toBe(4);
    expect(readApprovals).toHaveBeenCalledTimes(2);
    expect(recordRefusal).toHaveBeenCalledTimes(3);
    const tenants = [unrelatedId, buyerId, buyerId];
    for (const [index, [call]] of recordRefusal.mock.calls.entries()) {
      const refusal = eventEnvelopeSchema.parse(call.data.payload);
      expect(refusal.payload).toMatchObject({
        action: 'INBOX',
        organizationId: tenants[index],
        actorId: 'U1',
        refusalCode: 'NOT_FOUND',
      });
      expect(JSON.stringify(refusal)).not.toContain('POA_');
    }
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('reads the scoped approval through the registered identity and storage providers', async () => {
    const identity = liveMemberships();
    const { app, readApprovals, recordRefusal, enqueue } = await bootStatus();
    const buyer = client({ app }, firstBuyer);
    const pending = {
      status: 'PENDING',
      currentStepOrder: 2,
      steps: [
        {
          authorityOrganizationId: buyerId,
          stepOrder: 2,
          label: 'بررسی سفارش',
          role: 'ORGANIZATION_ADMIN',
        },
      ],
      terms: {
        rfqId,
        rfqVersion: 3,
        quotationId: 'QOT_' + '1'.repeat(26),
        revision: 1,
        supplierOrganizationId: bidderId,
        quantity: 2,
        unitPriceMinor: '9007199254740993',
        amountMinor: '18014398509481986',
      },
    };
    readApprovals.mockResolvedValueOnce([pending]);
    await buyer
      .get(status)
      .expect('Cache-Control', 'private, no-store')
      .expect(200, { items: [pending] });
    expect(identity.reads).toBe(1);
    expect(readApprovals).toHaveBeenCalledWith(
      expect.any(Array),
      true,
      buyerId,
      rfqId,
      expect.arrayContaining([buyerId, unrelatedId]),
    );
    await buyer.post(command, {}, key()).expect(404);
    await buyer.post(command + '/receipt', {}, key()).expect(404);
    expect(readApprovals).toHaveBeenCalledTimes(1);
    expect(recordRefusal).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('conceals foreign RFQs, audits the caller only and fails closed if the audit fails', async () => {
    const identity = liveMemberships();
    const { app, readApprovals, recordRefusal } = await bootStatus();
    const other = client(
      { app },
      actor(unrelatedId, ['ORGANIZATION_ADMIN'], { rastaUserId: 'U1' }),
    );
    readApprovals.mockResolvedValueOnce([]);
    await other.get(status).expect(404);
    expect(readApprovals).toHaveBeenCalledWith(
      expect.any(Array),
      true,
      unrelatedId,
      rfqId,
      expect.arrayContaining([buyerId, unrelatedId]),
    );
    const refusal = eventEnvelopeSchema.parse(recordRefusal.mock.calls[0]?.[0].data.payload);
    expect(refusal.payload).toMatchObject({
      action: 'STATUS',
      organizationId: unrelatedId,
      actorId: 'U1',
      refusalCode: 'NOT_FOUND',
    });
    expect(JSON.stringify(refusal)).not.toContain(rfqId);
    expect(JSON.stringify(refusal)).not.toContain(buyerId);

    identity.organizations.delete(buyerId);
    const revoked = client({ app }, firstBuyer);
    await revoked.get(status).expect(404);
    recordRefusal.mockRejectedValueOnce(new Error('private outbox failure'));
    const failure = await revoked.get(status).expect(500);
    expect(failure.text).not.toContain('private outbox failure');
    expect(readApprovals).toHaveBeenCalledTimes(1);
    expect(recordRefusal).toHaveBeenCalledTimes(3);
  });

  it('audits missing approval storage instead of returning an empty history', async () => {
    liveMemberships();
    const { app, readApprovals, recordRefusal } = await bootStatus();
    readApprovals.mockRejectedValueOnce(new Error('missing purchase_order_approval_request'));
    const failure = await client({ app }, firstBuyer).get(status).expect(500);
    expect(failure.body).toMatchObject({ code: 'INTERNAL_ERROR' });
    expect(failure.text).not.toContain('purchase_order_approval_request');
    const refusal = eventEnvelopeSchema.parse(recordRefusal.mock.calls[0]?.[0].data.payload);
    expect(refusal.payload).toMatchObject({
      action: 'STATUS',
      organizationId: buyerId,
      actorId: 'U1',
      refusalCode: 'INTERNAL_ERROR',
    });
    expect(JSON.stringify(refusal)).not.toContain('purchase_order_approval_request');
  });
});

// These HTTP contracts require the real implementation. Never substitute the routing probe.
describe.each(enabledProfiles)('reviewed RFQ routes with $modules', ({ modules }) => {
  it('boots with the reviewed controllers and protects opening, evaluation and freeze', async () => {
    const { app, repository, enqueue } = await bootProfile(modules);
    running = app;
    for (const token of [
      OpeningMemberships,
      BuyerApprovalStatusController,
      ApproverInboxReadController,
      RfqEvidenceClient,
      RfqOpeningService,
      RfqQualificationService,
    ]) {
      expect(app.get(token)).toBeInstanceOf(token);
    }
    await assertProtectedRoutes(app, rfqId);
    for (const token of [
      ApprovalObservationController,
      APPROVAL_OBSERVATIONS,
      ApprovalDecisionController,
      PurchaseOrderController,
    ]) {
      expect(() => app.get(token)).toThrow(/could not find/i);
    }
    for (const suffix of ['/observation', '/decision', '/decision/receipt']) {
      await client({ app }, firstBuyer)
        .post(inboxDetail + suffix, {}, key())
        .expect(404);
    }
    expect(repository.lockRfq).not.toHaveBeenCalled();
    expect(repository.moveRfq).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('conceals quotations and evaluation when the same buyer switches organizations', async () => {
    const identity = liveMemberships();
    const { app, repository, enqueue } = await bootProfile(modules);
    running = app;
    const receipts = jest
      .spyOn(app.get(QuotationRepository), 'receiptSnapshot')
      .mockResolvedValue(null);
    const other = client(
      { app },
      actor(unrelatedId, ['ORGANIZATION_ADMIN'], { rastaUserId: 'U1' }),
    );
    const version = { expectedVersion: 1 };
    const qualification = {
      kind: 'QUALIFICATION',
      quotationId: 'QOT_01JBBBBBBBBBBBBBBBBBBBBBBB',
      qualified: true,
    };
    const denied = [
      await other.openQuotations(rfqId, version).expect(404),
      await other.quotations(rfqId).expect(404),
      await other.evaluation(rfqId).expect(404),
      await other.recordEvaluation(rfqId, qualification).expect(404),
      await other.evaluate(rfqId, version).expect(404),
    ];
    for (const response of denied) {
      expect(response.body).toMatchObject({ code: 'NOT_FOUND' });
      for (const value of [buyerId, bidderId, criterion.label, qualification.quotationId]) {
        expect(response.text).not.toContain(value);
      }
    }
    expect(repository.findRfq.mock.calls).toEqual(denied.map(() => [rfqId]));
    expect(receipts).toHaveBeenCalledTimes(1);
    expect(receipts).toHaveBeenCalledWith(expect.anything(), unrelatedId, rfqId, false);
    expect(identity.reads).toBe(0);
    expect(repository.bidderIds).not.toHaveBeenCalled();
    expect(repository.lockRfq).not.toHaveBeenCalled();
    expect(repository.moveRfq).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();

    const owned = await client({ app }, firstBuyer).rfq(rfqId).expect(200);
    expect(owned.body).toMatchObject({ id: rfqId, organizationId: buyerId });
  });
});

const accessChanges = [
  { change: 'bidder conflict', refusalCode: 'FORBIDDEN' },
  { change: 'buyer revocation', refusalCode: 'INSUFFICIENT_ROLE' },
] as const;

describe.each(enabledProfiles)('buyer list with $modules', ({ modules }) => {
  it.each(accessChanges)(
    'refuses a new $change with the same token',
    async ({ change, refusalCode }) => {
      const identity = liveMemberships();
      const { app, repository, enqueue } = await bootProfile(modules);
      running = app;
      const api = request(app.getHttpServer());
      const clock = jest.spyOn(app.get(DatabaseClock), 'now');
      const list = () => api.get(buyerList).set('Authorization', `Bearer ${firstBuyer}`);
      const allowed = await list().expect(200);
      expect(allowed.body).toEqual({ items: [expect.any(Object)], nextCursor: null });
      expect(rfqViewSchema.parse(allowed.body.items[0])).toMatchObject({
        id: rfqId,
        organizationId: buyerId,
        criteria: [criterion],
        criteriaDigest: criteriaDigest([criterion]),
        invitedSupplierOrganizationIds: [bidderId],
      });
      const before = {
        bidders: repository.bidderIds.mock.calls.length,
        memberships: identity.reads,
        freshnessChecks: clock.mock.calls.length,
      };
      if (change === 'bidder conflict') identity.organizations.add(bidderId);
      else identity.organizations.delete(buyerId);
      const denied = await list();
      expect({
        before,
        recheckedMembership: identity.reads > before.memberships,
        status: denied.status,
        disclosedInvitation: denied.text.includes(bidderId),
        disclosedCriterion: denied.text.includes(criterion.label),
      }).toEqual({
        before: { bidders: 3, memberships: 1, freshnessChecks: 3 },
        recheckedMembership: true,
        status: 403,
        disclosedInvitation: false,
        disclosedCriterion: false,
      });
      const selected = { organizationId: buyerId, ids: [rfqId] };
      const checks = repository.bidderIds.mock.calls;
      expect(checks.slice(0, before.bidders)).toEqual([[selected], [selected], [selected]]);
      expect(identity.reads).toBe(2);
      if (change === 'bidder conflict') {
        expect(checks.slice(before.bidders)).toContainEqual([selected]);
      }
      expect(denied.body).toMatchObject({ code: refusalCode });
      expect(denied.body).not.toHaveProperty('items');
      expect(repository.criteriaOf).toHaveBeenCalledTimes(1);
      expect(repository.invitationsOf).toHaveBeenCalledTimes(1);
      expect(enqueue).toHaveBeenCalledTimes(1);
      expect(enqueue).toHaveBeenCalledWith(
        {},
        {
          eventName: 'RFQ_BUYER_LIST_DENIED',
          aggregateId: buyerId,
          organizationId: buyerId,
          occurredAt: now,
          payload: { organizationId: buyerId, actorId: 'U1', refusalCode },
        },
      );
    },
  );
});

describe.each(enabledProfiles)('confidential RFQ with $modules', ({ modules }) => {
  it.each(accessChanges)('refuses detail after $change', async ({ change, refusalCode }) => {
    const identity = liveMemberships();
    const { app, repository, enqueue } = await bootProfile(modules);
    running = app;
    const api = client({ app }, firstBuyer);
    const allowed = await api.rfq(rfqId).expect(200);
    expect(rfqViewSchema.parse(allowed.body)).toMatchObject({
      id: rfqId,
      organizationId: buyerId,
      invitedSupplierOrganizationIds: [bidderId],
    });
    const before = identity.reads;
    expect(before).toBe(1);
    expect(repository.bidderIds).toHaveBeenCalledTimes(3);
    if (change === 'bidder conflict') identity.organizations.add(bidderId);
    else identity.organizations.delete(buyerId);
    const denied = await api.rfq(rfqId);
    expect({
      status: denied.status,
      recheckedMembership: identity.reads > before,
      disclosedInvitation: denied.text.includes(bidderId),
      disclosedCriterion: denied.text.includes(criterion.label),
    }).toEqual({
      status: 403,
      recheckedMembership: true,
      disclosedInvitation: false,
      disclosedCriterion: false,
    });
    expect(denied.body).toMatchObject({ code: refusalCode });
    expect(identity.reads).toBe(2);
    expect(repository.buyerRecord).toHaveBeenCalledTimes(1);
    expect(repository.bidderIds).toHaveBeenCalledTimes(4);
    for (const [scope] of repository.bidderIds.mock.calls) {
      expect(scope).toMatchObject({ organizationId: buyerId, id: rfqId });
    }
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(enqueue).toHaveBeenCalledWith(
      {},
      {
        eventName: 'RFQ_BUYER_ACCESS_DENIED',
        aggregateId: rfqId,
        organizationId: buyerId,
        occurredAt: now,
        payload: {
          organizationId: buyerId,
          actorId: 'U1',
          refusalCode,
          rfqId,
          rfqVersion: 1,
          action: 'read',
        },
      },
    );
  });
});

it.each(['new bid', 'expired membership'])(
  'withholds the buyer page after a %s during the private read',
  async (change) => {
    const identity = liveMemberships();
    const { app, env, repository, enqueue } = await bootProfile(fullProfile);
    running = app;
    const conflict = change === 'new bid';
    if (conflict) {
      identity.organizations.add(bidderId);
      repository.bidderIds
        .mockResolvedValueOnce(new Set<string>())
        .mockResolvedValueOnce(new Set<string>());
    } else {
      const expired = new Date(now.getTime() + env.PROCUREMENT_RFQ_MEMBERSHIP_MAX_AGE_MS + 1);
      jest
        .spyOn(app.get(DatabaseClock), 'now')
        .mockResolvedValueOnce(now)
        .mockResolvedValueOnce(now)
        .mockResolvedValue(expired);
    }
    const denied = await request(app.getHttpServer())
      .get(buyerList)
      .set('Authorization', 'Bearer ' + firstBuyer)
      .expect(conflict ? 403 : 503);
    expect(identity.reads).toBe(1);
    expect(repository.bidderIds).toHaveBeenCalledTimes(3);
    const lastCheck = repository.bidderIds.mock.invocationCallOrder[2];
    for (const read of [repository.criteriaOf, repository.invitationsOf]) {
      expect(read).toHaveBeenCalledTimes(1);
      expect(lastCheck).toBeGreaterThan(read.mock.invocationCallOrder[0]!);
    }
    const refusalCode = conflict ? 'FORBIDDEN' : 'UPSTREAM_UNAVAILABLE';
    expect(denied.body).toMatchObject({ code: refusalCode });
    expect(denied.body).not.toHaveProperty('items');
    expect(denied.text).not.toContain(bidderId);
    expect(denied.text).not.toContain(criterion.label);
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(enqueue).toHaveBeenCalledWith(
      {},
      expect.objectContaining({
        eventName: 'RFQ_BUYER_LIST_DENIED',
        aggregateId: buyerId,
        organizationId: buyerId,
        payload: { organizationId: buyerId, actorId: 'U1', refusalCode },
      }),
    );
  },
);
