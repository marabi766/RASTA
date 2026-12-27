import {
  Controller,
  Get,
  Injectable,
  Module,
  Post,
  RequestMethod,
  type CanActivate,
  type DynamicModule,
  type ExecutionContext,
  type MiddlewareConsumer,
  type ModuleMetadata,
  type NestModule,
  type OnApplicationShutdown,
  type OnModuleInit,
  type Provider,
  type Type,
} from '@nestjs/common';
import {
  CONTROLLER_WATERMARK,
  METHOD_METADATA,
  PATH_METADATA,
  VERSION_METADATA,
} from '@nestjs/common/constants';
import { APP_FILTER, APP_GUARD, MetadataScanner, Reflector } from '@nestjs/core';
import { ApiExcludeController } from '@nestjs/swagger';
import {
  AllExceptionsFilter,
  AuthGuard,
  AUTH_OPTIONS,
  EXCEPTION_FILTER_LOGGER,
  InternalTokenService,
  IS_PUBLIC_KEY,
  REQUIRE_PLATFORM_USER_ID_KEY,
  SKIP_TENANT_SCOPE_KEY,
  ALLOW_SERVICE_KEY,
  OutboxPurgeScheduler,
  OutboxRelay,
  OutboxShutdown,
  outboxPurgeSettings,
  RastaError,
  RequestContextMiddleware,
  RequirePlatformUserId,
  RolesGuard,
  TokenVerifier,
  toLogContext,
  type AuthGuardOptions,
  kafkaConnection,
  StrictQueryParserInstaller,
  WorkerBoundary,
  WorkerDrain,
  workerOperation,
  type OutboxStopOptions,
} from '@rasta/nest-common';
import {
  claimedItemBudgetMs,
  PRISMA_DEFAULT_TRANSACTION_TIMEOUT_MS,
  outboxShutdownBudgetMs,
} from '@rasta/config';
import { createLogger, setLogContextProvider, type Logger } from '@rasta/logging';
import {
  outboxAckFencedTotal,
  outboxClaimAttemptsTotal,
  outboxLeaseReclaimedTotal,
  outboxLeasesActive,
  outboxPendingAgeSeconds,
  outboxPendingTotal,
} from '@rasta/observability';
import { PrismaService } from './prisma/prisma.service';
import { PrismaOutboxStore } from './outbox/outbox.store';
import { KafkaEventPublisher } from './outbox/kafka.publisher';
import { EventPublisher } from './events/publisher';
import { ProcurementAccess } from './access/access';
import { PolicyHierarchy } from './policy/policy-hierarchy.client';
import { PolicyRepository } from './policy/policy.repository';
import { PolicyReconciliation } from './policy/policy-reconciliation';
import { PolicyReadController } from './policy/policy-read.controller';
import { PolicyQueries } from './policy/policy.queries';
import { PolicyCommands } from './policy/policy.commands';
import { PurchaseOrderPolicies } from './policy/policy.service';
import { BuyerApprovalStatusController } from './purchase-order/approval-status.controller';
import { approvalStatusProvider } from './purchase-order/approval-status.providers';
import { ApproverInboxReadController } from './purchase-order/approver-inbox.controller';
import { approverInboxProvider } from './purchase-order/approver-inbox.providers';
import { DemandRepository } from './demand/demand.repository';
import { DemandService } from './demand/demand.service';
import { AggregationSettingController } from './setting/setting.controller';
import { AggregationSettingRepository } from './setting/setting.repository';
import { AggregationSettingService } from './setting/setting.service';
import { WindowEnd } from './demand/window-end';
import { WindowSweepRepository } from './demand/window-sweep.repository';
import { WindowSweepService } from './demand/window-sweep.service';
import { AggregationWindowSweeper } from './demand/aggregation-window.sweeper';
import { AggregationController, DemandController } from './demand/demand.controller';
import { DatabaseClock } from './shared/clock';
import { IdempotencyStore } from './shared/idempotency';
import { HealthController, MetricsController } from './health/health.controller';
import { ENV, LOGGER, RFQ_KEY_PROVIDER, SUPPLIER_STANDING } from './tokens';
import { AggregationRfqController, RfqController } from './rfq/rfq.controller';
import { RfqRepository } from './rfq/rfq.repository';
import { RfqClose } from './rfq/rfq-close';
import { reviewedRfqRegistration, type RfqRegistration } from './province-rfq';
import { RfqService } from './rfq/rfq.service';
import { RfqCloseService } from './rfq/rfq-close.service';
import { RfqCloseSweeper } from './rfq/rfq-close.sweeper';
import { QuotationController } from './quotation/quotation.controller';
import { QuotationRepository } from './quotation/quotation.repository';
import { QuotationService } from './quotation/quotation.service';
import { SupplierStandingClient } from './rfq/supplier-standing.client';
import { EnvKekProvider } from './rfq/key-provider';
import { SERVICE_NAME, type ProcurementEnv, type ProcurementRuntimeEnv } from './config/env';
import {
  rfqCloseDue,
  rfqCloseOldestDueAgeSeconds,
  windowDemandsToFollow,
  windowMaxExtensionCount,
  windowSweepDue,
  windowSweepMaxAttempts,
  windowSweepOldestDueAgeSeconds,
} from './observability/metrics';

const UPKEEP_INTERVAL_MS = 30_000;
const MODULE_DISABLED = 'Module disabled for this deployment';
const INCOMPLETE_RFQ = 'Enabled RFQ requires the complete reviewed RFQ registration';
const RFQ_ROOT = { path: 'rfqs', version: '1' };
const OPENING_ROUTES = {
  reads: [':id/quotations'],
  commands: [':id/open-quotations'],
} as const;
const EVALUATION_ROUTES = {
  reads: [':id/evaluation'],
  commands: [':id/evaluations', ':id/evaluate'],
} as const;

const APPROVAL_STATUS_ROUTES = {
  reads: [':id/purchase-order-approvals'],
  commands: [],
} as const;
const APPROVER_INBOX_ROOT = { path: 'purchase-order-approvals', version: '1' };
const APPROVER_INBOX_ROUTES = {
  reads: ['/', ':id'],
  commands: [],
} as const;

function denyDisabledRfq(): never {
  throw RastaError.forbidden(MODULE_DISABLED);
}

// Keep the controllers resolvable for authenticated denials without constructing RFQ
// or quotation services. A new public operation must also fail closed here.
const disabledRfqService = Object.freeze({
  issue: denyDisabledRfq,
  assertIssueVisible: denyDisabledRfq,
  replayIssue: denyDisabledRfq,
  replayCommand: denyDisabledRfq,
  listRfqs: denyDisabledRfq,
  getRfq: denyDisabledRfq,
  close: denyDisabledRfq,
  cancel: denyDisabledRfq,
  assertCommandVisible: denyDisabledRfq,
} satisfies Pick<RfqService, keyof RfqService>);

const disabledQuotationService = Object.freeze({
  requestHasher: denyDisabledRfq,
  put: denyDisabledRfq,
  withdraw: denyDisabledRfq,
  readOwnReceipt: denyDisabledRfq,
  replayReceipt: denyDisabledRfq,
} satisfies Pick<QuotationService, keyof QuotationService>);

// Preserve the authenticated denial without constructing opening, identity or evidence clients.
// ProvinceGuard rejects these routes before dispatch. Fail closed even if invoked directly.
@ApiExcludeController()
@Controller(RFQ_ROOT)
class DisabledRfqController {
  @RequirePlatformUserId()
  @Get([...OPENING_ROUTES.reads, ...EVALUATION_ROUTES.reads, ...APPROVAL_STATUS_ROUTES.reads])
  denyRead(): never {
    return denyDisabledRfq();
  }

  @RequirePlatformUserId()
  @Post([...OPENING_ROUTES.commands, ...EVALUATION_ROUTES.commands])
  denyCommand(): never {
    return denyDisabledRfq();
  }
}

@ApiExcludeController()
@Controller(APPROVER_INBOX_ROOT)
class DisabledApproverInboxController {
  @RequirePlatformUserId()
  @Get([...APPROVER_INBOX_ROUTES.reads])
  denyRead(): never {
    return denyDisabledRfq();
  }
}

const evidenceDependencies = [InternalTokenService] as const;

// Keep enabled bindings aligned with the disabled HTTP surface. A decorated
// class alone can be empty, point to the wrong operation or bypass a guard.
function hasRfqRoutes(
  controller: Type,
  routes: { readonly reads: readonly string[]; readonly commands: readonly string[] },
  root = RFQ_ROOT,
): boolean {
  if (
    Reflect.getMetadata(CONTROLLER_WATERMARK, controller) !== true ||
    Reflect.getMetadata(PATH_METADATA, controller) !== root.path ||
    Reflect.getMetadata(VERSION_METADATA, controller) !== root.version
  )
    return false;

  const missing = new Map<string, RequestMethod>();
  for (const path of routes.commands) missing.set(path, RequestMethod.POST);
  for (const path of routes.reads) missing.set(path, RequestMethod.GET);
  const metadata = new Reflector();
  for (const name of new MetadataScanner().getAllMethodNames(controller.prototype)) {
    const handler = Reflect.get(controller.prototype, name);
    if (typeof handler !== 'function') continue;
    const method: unknown = Reflect.getMetadata(METHOD_METADATA, handler);
    if (method === undefined) continue;
    const targets = [handler, controller];
    if (
      metadata.getAllAndOverride(IS_PUBLIC_KEY, targets) ||
      metadata.getAllAndOverride(ALLOW_SERVICE_KEY, targets) ||
      metadata.getAllAndOverride(SKIP_TENANT_SCOPE_KEY, targets) ||
      metadata.getAllAndOverride(REQUIRE_PLATFORM_USER_ID_KEY, targets) !== true ||
      (metadata.get(VERSION_METADATA, handler) ?? root.version) !== root.version
    )
      return false;
    const paths: unknown = Reflect.getMetadata(PATH_METADATA, handler);
    for (const path of Array.isArray(paths) ? paths : [paths]) {
      if (typeof path !== 'string') return false;
      const normalized = path.replace(/^:\w+\//, ':id/');
      if (missing.get(normalized) !== method) return false;
      missing.delete(normalized);
    }
  }
  return missing.size === 0;
}

// Check the runtime bindings too. An incomplete import must fail before Nest builds providers.
function completeRegistration(
  registration: RfqRegistration,
  controllers: readonly Type[],
): boolean {
  const reviewedControllers = [registration.openingController, registration.evaluationController];
  // Nest combines the static and dynamic providers. A duplicate token could silently
  // replace access checks, idempotency or persistence before a request reaches a guard.
  const reservedTokens = new Set<unknown>([
    ...procurementModule.controllers,
    ...procurementModule.providers.map((provider) =>
      typeof provider === 'function' ? provider : provider.provide,
    ),
    ENV,
    ProcurementSelection,
    approvalStatusProvider.provide,
    approverInboxProvider.provide,
    SUPPLIER_STANDING,
    SupplierStandingClient,
    QuotationRepository,
    QuotationService,
  ]);
  // Only the buyer implementation may itself be the RfqService injection token.
  if (
    typeof registration.buyerService !== 'function' ||
    reservedTokens.has(registration.buyerService)
  ) {
    return false;
  }
  reservedTokens.add(registration.buyerService);
  reservedTokens.add(RfqService);
  const bindings = [
    ...controllers,
    ...reviewedControllers,
    registration.memberships,
    registration.opening,
    registration.evaluation,
  ];
  for (const binding of bindings) {
    if (typeof binding !== 'function' || reservedTokens.has(binding)) return false;
    reservedTokens.add(binding);
  }

  const { evidence, evidenceToken } = registration;
  return (
    hasRfqRoutes(registration.openingController, OPENING_ROUTES) &&
    hasRfqRoutes(registration.evaluationController, EVALUATION_ROUTES) &&
    hasRfqRoutes(BuyerApprovalStatusController, APPROVAL_STATUS_ROUTES) &&
    hasRfqRoutes(ApproverInboxReadController, APPROVER_INBOX_ROUTES, APPROVER_INBOX_ROOT) &&
    (typeof evidenceToken === 'symbol' || typeof evidenceToken === 'function') &&
    !reservedTokens.has(evidenceToken) &&
    !!evidence &&
    typeof evidence === 'object' &&
    evidence.provide === evidenceToken &&
    typeof evidence.useFactory === 'function' &&
    !('useClass' in evidence || 'useExisting' in evidence || 'useValue' in evidence) &&
    Array.isArray(evidence.inject) &&
    evidence.inject.length === evidenceDependencies.length &&
    evidenceDependencies.every((token, index) => token === evidence.inject[index])
  );
}

/** Project the validated startup environment once, before HTTP or workers can run. */
class ProcurementSelection {
  readonly procurement: boolean;
  readonly rfq: boolean;
  readonly rfqControllers: ReadonlySet<Type>;

  readonly registration: RfqRegistration | undefined;

  constructor(env: ProcurementRuntimeEnv) {
    const { profile } = env;
    this.procurement = profile.modules.includes('procurement');
    this.rfq = profile.modules.includes('rfq');
    const controllers: Type[] = [AggregationRfqController, RfqController, QuotationController];
    if (this.rfq) {
      controllers.push(BuyerApprovalStatusController, ApproverInboxReadController);
      const registration = reviewedRfqRegistration(env);
      if (!registration || !completeRegistration(registration, controllers)) {
        throw new Error(INCOMPLETE_RFQ);
      }
      this.registration = registration;
      controllers.push(registration.openingController, registration.evaluationController);
    } else {
      controllers.push(DisabledRfqController, DisabledApproverInboxController);
    }
    this.rfqControllers = new Set(controllers);
  }
}

@Injectable()
class ProvinceGuard implements CanActivate {
  constructor(private readonly selection: ProcurementSelection) {}

  canActivate(context: ExecutionContext): boolean {
    // Issuance shares the aggregations prefix. Use the matched controller, never a URL prefix.
    const controller = context.getClass();
    switch (controller) {
      case HealthController:
      case MetricsController:
        return true;
      case DemandController:
      case AggregationController:
      case AggregationSettingController:
        if (this.selection.procurement) return true;
        break;
      default:
        if (this.selection.rfq && this.selection.rfqControllers.has(controller)) return true;
    }
    throw RastaError.forbidden(MODULE_DISABLED);
  }
}

/** Stop polling with the sweepers and join outstanding database work before disconnect. */
@Injectable()
export class ProcurementUpkeep {
  private timer?: NodeJS.Timeout;
  private readonly worker = new WorkerBoundary(() => undefined);
  private readonly drain = new WorkerDrain(
    this.worker,
    { stop: async () => clearInterval(this.timer) },
    () => undefined,
  );

  constructor(
    private readonly store: PrismaOutboxStore,
    private readonly idempotency: IdempotencyStore,
    private readonly sweeps: WindowSweepRepository,
    private readonly rfqs: RfqRepository,
    private readonly selection: ProcurementSelection,
  ) {}

  start(): void {
    if (this.timer || this.worker.abandoned) return;
    const tick = (): void => {
      if (!this.worker.abandoned) void this.worker.run(() => this.sample());
    };
    tick();
    this.timer = setInterval(tick, UPKEEP_INTERVAL_MS);
    this.timer.unref?.();
  }

  stop(options: OutboxStopOptions = {}): Promise<void> {
    // Drop results immediately. Still wait for the in-flight query up to the shared deadline.
    this.worker.abandon();
    return this.drain.stop(options);
  }

  private async publish(
    gauge: { set(labels: { service: string }, value: number): void },
    read: () => Promise<number>,
  ): Promise<void> {
    const value = await workerOperation(read);
    this.worker.assertActive();
    gauge.set({ service: SERVICE_NAME }, value);
  }

  private async sample(): Promise<void> {
    try {
      await this.publish(outboxPendingTotal, () => this.store.pendingCount());
      await this.publish(outboxLeasesActive, () => this.store.activeLeaseCount());
      await this.publish(outboxPendingAgeSeconds, () => this.store.oldestPendingAgeSeconds());
    } catch {
      // A failed sample must not suppress the other backlogs or idempotency upkeep.
    }
    try {
      if (this.selection.procurement) {
        const backlog = await workerOperation(() => this.sweeps.backlog());
        this.worker.assertActive();
        windowSweepDue.set({ service: SERVICE_NAME }, backlog.due);
        windowSweepOldestDueAgeSeconds.set({ service: SERVICE_NAME }, backlog.oldestDueAgeSeconds);
        windowDemandsToFollow.set({ service: SERVICE_NAME }, backlog.demandsToFollow);
        windowSweepMaxAttempts.set({ service: SERVICE_NAME }, backlog.maxAttempts);
        windowMaxExtensionCount.set({ service: SERVICE_NAME }, backlog.maxExtensionCount);
      }
    } catch {
      // Retry the window gauges on the next tick, independently of RFQ closing.
    }
    try {
      if (this.selection.rfq) {
        const rfqBacklog = await workerOperation(() => this.rfqs.closeBacklog());
        this.worker.assertActive();
        rfqCloseDue.set({ service: SERVICE_NAME }, rfqBacklog.due);
        rfqCloseOldestDueAgeSeconds.set({ service: SERVICE_NAME }, rfqBacklog.oldestDueAgeSeconds);
      }
    } catch {
      // Retry the RFQ gauges on the next tick.
    }
    try {
      // Expired Idempotency-Key records, removed by age alone: unscoped by necessity, safe
      // because they are already unusable.
      await workerOperation(() => this.idempotency.purgeExpired());
    } catch {
      // Upkeep must never take the service down either.
    }
  }
}
// ADR-070 PR 11. Keep routes out of the running API and OpenAPI until the
// policy migration and its isolation checks have been approved.
const POLICY_STORAGE_READY = false;

/**
 * procurement-service wiring (COM-007 PRs 1 to 3 and 6, ADR-070).
 *
 * ## Demand windows and policy reconciliation
 *
 * The procurement boundary starts with an organization's demands and the window each joins: a
 * command API for the buyer and the outbox that announces every change. No Temporal (ADR-070
 * § 11: a window is a column and every decision reads the database clock after the lock). Policy
 * reconciliation checks hierarchy on a bounded schedule. A window whose end has passed is ended
 * on time by the leased, fenced `AggregationWindowSweeper` (plan PR 2) — or first by the next
 * demand for its product, in that demand's transaction, with the same transition.
 *
 * ## Supplier checks via supplier-service, at an RFQ's issue (plan PR 6)
 *
 * Issuing an RFQ asks supplier-service for each invitee's standing now — an authoritative read
 * before the issue's transaction, fail closed (ADR-070 § 7) — with a tenant-less internal token.
 * An RFQ closes at its deadline by the leased, fenced `RfqCloseSweeper`, or by a person of the
 * buyer after it: the same command.
 *
 * The profile is read at boot. Drain all enabled replicas before treating automatic closure
 * as paused. Disabling procurement preserves open windows and their original deadlines.
 * Disabling RFQ leaves published rows, sealed quotations and deadlines intact.
 * The relay still delivers committed events. On re-enable the normal fenced sweep picks up
 * overdue windows and RFQs as leases expire and rechecks the deadline under lock (ADR-070 § 3).
 */
const procurementModule = {
  controllers: [
    ...(POLICY_STORAGE_READY ? [PolicyReadController] : []),
    DemandController,
    AggregationController,
    AggregationSettingController,
    HealthController,
    MetricsController,
  ],
  providers: [
    // Over 1000 query segments is a 400, never a silent truncation (FU-072).
    StrictQueryParserInstaller,

    ProcurementUpkeep,

    {
      provide: LOGGER,
      inject: [ENV],
      useFactory: (env: ProcurementEnv): Logger => {
        const logger = createLogger({
          serviceName: SERVICE_NAME,
          serviceVersion: env.SERVICE_VERSION,
          environment: env.NODE_ENV,
          level: env.LOG_LEVEL,
          pretty: env.NODE_ENV === 'development',
        });
        setLogContextProvider(() => toLogContext());
        return logger;
      },
    },
    { provide: EXCEPTION_FILTER_LOGGER, inject: [LOGGER], useFactory: (l: Logger) => l },

    {
      provide: PrismaService,
      inject: [ENV],
      useFactory: (env: ProcurementEnv) => new PrismaService(env.DATABASE_URL),
    },

    {
      provide: KafkaEventPublisher,
      inject: [ENV],
      useFactory: (env: ProcurementEnv) =>
        new KafkaEventPublisher(kafkaConnection(env, env.KAFKA_CLIENT_ID)),
    },

    PrismaOutboxStore,
    EventPublisher,
    DatabaseClock,
    ProcurementAccess,
    PolicyHierarchy,
    PurchaseOrderPolicies,
    PolicyRepository,
    PolicyCommands,
    ...(POLICY_STORAGE_READY ? [PolicyQueries] : []),
    {
      provide: PolicyReconciliation,
      inject: [PrismaService, PolicyCommands, ENV, LOGGER],
      useFactory: (
        prisma: PrismaService,
        commands: PolicyCommands,
        env: ProcurementEnv,
        logger: Logger,
      ) =>
        new PolicyReconciliation(
          prisma,
          commands,
          {
            buyers: env.PROCUREMENT_POLICY_RECONCILE_BUYERS,
            intervalMs: env.PROCUREMENT_POLICY_RECONCILE_INTERVAL_MS,
            batchSize: env.PROCUREMENT_POLICY_RECONCILE_BATCH_SIZE,
          },
          logger,
        ),
    },
    DemandRepository,
    AggregationSettingRepository,
    AggregationSettingService,
    WindowEnd,
    DemandService,

    // ADR-070 § 2 (plan PR 2): a bounded, leased, fenced sweep ends windows past their end. A
    // demand stays out of an ended window by the clock whether or not it runs.
    WindowSweepRepository,
    WindowSweepService,
    {
      provide: AggregationWindowSweeper,
      inject: [WindowSweepRepository, WindowSweepService, ENV],
      useFactory: (
        repository: WindowSweepRepository,
        service: WindowSweepService,
        env: ProcurementEnv,
      ) =>
        new AggregationWindowSweeper(repository, service, {
          intervalMs: env.PROCUREMENT_WINDOW_SWEEP_INTERVAL_MS,
          batchSize: env.PROCUREMENT_WINDOW_SWEEP_BATCH_SIZE,
          leaseSeconds: env.PROCUREMENT_WINDOW_SWEEP_LEASE_SECONDS,
          processingBudgetMs: claimedItemBudgetMs(PRISMA_DEFAULT_TRANSACTION_TIMEOUT_MS),
          retryBackoffBaseSeconds: env.PROCUREMENT_WINDOW_SWEEP_BACKOFF_BASE_SECONDS,
          retryBackoffMaxSeconds: env.PROCUREMENT_WINDOW_SWEEP_BACKOFF_MAX_SECONDS,
        }),
    },

    // The close worker stays available for lifecycle management across profiles.
    RfqRepository,
    RfqClose,
    RfqCloseService,
    {
      provide: RFQ_KEY_PROVIDER,
      inject: [ENV, ProcurementSelection],
      useFactory: (env: ProcurementEnv, selection: ProcurementSelection): EnvKekProvider =>
        selection.rfq
          ? new EnvKekProvider(env.PROCUREMENT_RFQ_KEKS, env.PROCUREMENT_RFQ_KEK_CURRENT)
          : new EnvKekProvider(undefined, undefined),
    },
    {
      provide: RfqCloseSweeper,
      inject: [RfqRepository, RfqCloseService, ENV],
      useFactory: (repository: RfqRepository, service: RfqCloseService, env: ProcurementEnv) =>
        new RfqCloseSweeper(repository, service, {
          intervalMs: env.PROCUREMENT_RFQ_CLOSE_SWEEP_INTERVAL_MS,
          batchSize: env.PROCUREMENT_RFQ_CLOSE_SWEEP_BATCH_SIZE,
          leaseSeconds: env.PROCUREMENT_RFQ_CLOSE_SWEEP_LEASE_SECONDS,
          processingBudgetMs: claimedItemBudgetMs(PRISMA_DEFAULT_TRANSACTION_TIMEOUT_MS),
          retryBackoffBaseSeconds: env.PROCUREMENT_RFQ_CLOSE_SWEEP_BACKOFF_BASE_SECONDS,
          retryBackoffMaxSeconds: env.PROCUREMENT_RFQ_CLOSE_SWEEP_BACKOFF_MAX_SECONDS,
        }),
    },

    // Idempotent commands (docs/06 § 6.8): this service's own store for every command.
    {
      provide: IdempotencyStore,
      inject: [PrismaService, ENV, DatabaseClock],
      // The database clock is the replay fence's last word (FU-156): read after the claim's insert.
      useFactory: (prisma: PrismaService, env: ProcurementEnv, clock: DatabaseClock) =>
        new IdempotencyStore(prisma, env, clock),
    },

    {
      // The auth guard verifies a service's internal token too: no route accepts one today
      // (ProcurementAccess refuses a service caller), but a request bearing one is judged, not
      // misread as anonymous. The same service mints the token supplier-service is asked with.
      provide: InternalTokenService,
      inject: [ENV],
      useFactory: (env: ProcurementEnv) =>
        new InternalTokenService(
          env.INTERNAL_TOKEN_SECRET,
          env.INTERNAL_TOKEN_ISSUER,
          env.INTERNAL_TOKEN_TTL_SECONDS,
        ),
    },

    {
      provide: OutboxRelay,
      inject: [PrismaOutboxStore, KafkaEventPublisher, ENV, LOGGER],
      useFactory: (
        store: PrismaOutboxStore,
        publisher: KafkaEventPublisher,
        env: ProcurementEnv,
        logger: Logger,
      ) =>
        new OutboxRelay({
          store,
          publisher,
          pollIntervalMs: env.OUTBOX_POLL_INTERVAL_MS,
          batchSize: env.OUTBOX_BATCH_SIZE,
          leaseSeconds: env.OUTBOX_CLAIM_LEASE_SECONDS,
          backoff: {
            baseSeconds: env.OUTBOX_CLAIM_BACKOFF_SECONDS,
            maxSeconds: env.OUTBOX_CLAIM_BACKOFF_MAX_SECONDS,
          },
          shutdownGraceSeconds: env.OUTBOX_SHUTDOWN_GRACE_SECONDS,
          logger,
          // Counters only. Both outbox gauges are sampled from the database below, never
          // maintained by inc/dec — an arithmetic gauge drifts on every restart and every
          // missed error path (ADR-050).
          onFenced: (count) => outboxAckFencedTotal.inc({ service: SERVICE_NAME }, count),
          onReclaimed: (count) => outboxLeaseReclaimedTotal.inc({ service: SERVICE_NAME }, count),
          onClaimAttempt: (count) => outboxClaimAttemptsTotal.inc({ service: SERVICE_NAME }, count),
        }),
    },

    {
      // D-052: published rows past OUTBOX_PURGE_RETENTION_HOURS, in bounded batches.
      provide: OutboxPurgeScheduler,
      inject: [PrismaOutboxStore, ENV, LOGGER],
      useFactory: (store: PrismaOutboxStore, env: ProcurementEnv, logger: Logger) =>
        new OutboxPurgeScheduler({
          store,
          service: SERVICE_NAME,
          logger,
          ...outboxPurgeSettings(env),
        }),
    },
    {
      // D-052: the relay, the purge and the workers stop together in the destroy phase, by
      // one deadline inside SHUTDOWN_TIMEOUT_MS — so no sweep writes an outbox row after the relay
      // drained; the publisher closes last, by the same deadline (D-052 phase 4b).
      provide: OutboxShutdown,
      inject: [
        OutboxRelay,
        OutboxPurgeScheduler,
        AggregationWindowSweeper,
        RfqCloseSweeper,
        ProcurementUpkeep,
        PolicyReconciliation,
        KafkaEventPublisher,
        PrismaService,
        ENV,
      ],
      useFactory: (
        relay: OutboxRelay,
        purge: OutboxPurgeScheduler,
        sweeper: AggregationWindowSweeper,
        rfqSweeper: RfqCloseSweeper,
        upkeep: ProcurementUpkeep,
        reconciliation: PolicyReconciliation,
        publisher: KafkaEventPublisher,
        prisma: PrismaService,
        env: ProcurementEnv,
      ) =>
        new OutboxShutdown({
          relay,
          purge,
          workers: [sweeper, rfqSweeper, upkeep, reconciliation],
          publishers: [publisher],
          databases: [prisma],
          budgetMs: outboxShutdownBudgetMs(env),
        }),
    },

    {
      provide: AUTH_OPTIONS,
      inject: [ENV, InternalTokenService],
      useFactory: (
        env: ProcurementEnv,
        internalTokens: InternalTokenService,
      ): AuthGuardOptions => ({
        serviceName: SERVICE_NAME,
        tokenVerifier: new TokenVerifier({
          jwksUri: env.OIDC_JWKS_URI,
          issuer: env.OIDC_ISSUER_URL,
          audience: env.OIDC_AUDIENCE,
        }),
        internalTokens,
      }),
    },

    // Authenticate, then authorize. Registered globally so an endpoint is closed unless it
    // opts out with @Public (AGENTS.md A-12, S-02).
    { provide: APP_GUARD, useClass: AuthGuard },
    { provide: APP_GUARD, useClass: RolesGuard },
    { provide: APP_GUARD, useClass: ProvinceGuard },
    { provide: APP_FILTER, useClass: AllExceptionsFilter },
  ],
} satisfies ModuleMetadata;

@Module(procurementModule)
export class AppModule implements NestModule, OnModuleInit, OnApplicationShutdown {
  constructor(
    private readonly prisma: PrismaService,
    private readonly relay: OutboxRelay,
    private readonly purge: OutboxPurgeScheduler,
    private readonly outboxShutdown: OutboxShutdown,
    private readonly upkeep: ProcurementUpkeep,
    private readonly sweeper: AggregationWindowSweeper,
    private readonly rfqSweeper: RfqCloseSweeper,
    private readonly reconciliation: PolicyReconciliation,
    private readonly selection: ProcurementSelection,
  ) {}

  static forRoot(env: ProcurementRuntimeEnv): DynamicModule {
    // Keep routes mounted for authenticated 403s. The same explicit list scopes ProvinceGuard.
    const selection = new ProcurementSelection(env);
    const { registration } = selection;
    // Both issuing an RFQ and sealing a quotation require live supplier standing (ADR-070).
    const rfqProviders: Provider[] = registration
      ? [
          SupplierStandingClient,
          { provide: SUPPLIER_STANDING, useExisting: SupplierStandingClient },
          { provide: RfqService, useClass: registration.buyerService },
          QuotationRepository,
          QuotationService,
          registration.memberships,
          {
            provide: registration.evidenceToken,
            inject: [...evidenceDependencies],
            useFactory: async (tokens: InternalTokenService): Promise<object> => {
              const client = await registration.evidence.useFactory(tokens);
              if (!client || typeof client !== 'object' || Array.isArray(client)) {
                throw new Error(INCOMPLETE_RFQ);
              }
              return client;
            },
          },
          registration.opening,
          registration.evaluation,
          approvalStatusProvider,
          approverInboxProvider,
        ]
      : [
          { provide: RfqService, useValue: disabledRfqService },
          { provide: QuotationService, useValue: disabledQuotationService },
        ];
    return {
      module: AppModule,
      controllers: [...selection.rfqControllers],
      providers: [
        { provide: ENV, useValue: env },
        { provide: ProcurementSelection, useValue: selection },
        ...rfqProviders,
      ],
    };
  }

  configure(consumer: MiddlewareConsumer): void {
    // Middleware rather than an interceptor: it must wrap the guards too, so the auth guard
    // has a context to record the resolved tenant into, and so every mutation below it can
    // read the correlation id it stamps on rows.
    consumer.apply(RequestContextMiddleware).forRoutes('*');
  }

  async onModuleInit(): Promise<void> {
    // First of all (D-045): nothing is served or relayed as a role that could lift this
    // service's database guards.
    await this.prisma.assertRuntimeRole();

    if (this.selection.procurement) this.sweeper.start();
    if (this.selection.rfq) {
      this.reconciliation.start();
      this.rfqSweeper.start();
    }
    // Module changes must never strand events committed under an earlier profile.
    this.relay.start();
    this.purge.start();

    this.upkeep.start();
  }

  async onApplicationShutdown(): Promise<void> {
    // All workers already stopped in OutboxShutdown's onModuleDestroy,
    // by one deadline; this joins that stop and returns at once.
    await this.outboxShutdown.stop();
  }
}
