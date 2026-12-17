import {
  Module,
  type DynamicModule,
  type MiddlewareConsumer,
  type NestModule,
  type OnApplicationShutdown,
  type OnModuleInit,
} from '@nestjs/common';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import {
  AllExceptionsFilter,
  AuthGuard,
  AUTH_OPTIONS,
  EXCEPTION_FILTER_LOGGER,
  InternalTokenService,
  OutboxPurgeScheduler,
  OutboxRelay,
  OutboxShutdown,
  outboxPurgeSettings,
  RequestContextMiddleware,
  RolesGuard,
  TokenVerifier,
  toLogContext,
  type AuthGuardOptions,
  kafkaConnection,
  StrictQueryParserInstaller,
} from '@rasta/nest-common';
import { outboxShutdownBudgetMs } from '@rasta/config';
import {
  createLogger,
  setLogContextProvider,
  type Logger,
  type LoggerConfig,
} from '@rasta/logging';
import {
  outboxAckFencedTotal,
  outboxClaimAttemptsTotal,
  outboxLeaseReclaimedTotal,
} from '@rasta/observability';
import { PrismaService } from './prisma/prisma.service';
import { PrismaOutboxStore } from './outbox/outbox.store';
import { KafkaEventPublisher } from './outbox/kafka.publisher';
import { LedgerRepository } from './ledger/ledger.repository';
import { LedgerService } from './ledger/ledger.service';
import { LedgerController } from './ledger/ledger.controller';
import { JournalReversalService } from './ledger/journal-reversal.service';
import { WalletRepository } from './wallet/wallet.repository';
import { WalletService } from './wallet/wallet.service';
import { EconomicGaugeSampler } from './observability/gauge-sampler';
import { WalletController } from './wallet/wallet.controller';
import { LedgerBalanceAudit } from './wallet/balance-audit';
import { TransactionRepository } from './transaction/transaction.repository';
import { TransactionService } from './transaction/transaction.service';
import { ProvinceGuard } from './province.guard';
import { TransactionController } from './transaction/transaction.controller';
import { InternalObligationController } from './transaction/internal-obligation.controller';
import { StatementObligationService } from './transaction/statement-obligation';
import { CommissionService } from './commission/commission.service';
import { CommissionController } from './commission/commission.controller';
import { RewardService } from './reward/reward.service';
import { RewardController } from './reward/reward.controller';
import { ParticipationService } from './reward/participation.service';
import { RecognitionService } from './reward/recognition.service';
import { PaymentService } from './payment/payment.service';
import { PaymentReconciliationRepository } from './payment/payment-reconciliation.repository';
import { PaymentController } from './payment/payment.controller';
import { PaymentReconciliationController } from './payment/payment-reconciliation.controller';
import { PaymentReconciliationOperator } from './payment/payment-reconciliation.operator';
import { MockPaymentProvider } from './payment/mock.provider';
import { TimedPaymentProvider } from './payment/provider-timeout';
import { PaymentReconciler } from './payment/payment-reconciler';
import { PaymentReconciliationSweeper } from './payment/payment-reconciliation.sweeper';
import { SettlementService } from './settlement/settlement.service';
import { SettlementController } from './settlement/settlement.controller';
import { IdempotencyStore } from './shared/idempotency';
import { HealthController, MetricsController } from './health/health.controller';
import { ENV, LOGGER, PAYMENT_PROVIDER } from './tokens';
import { OrganizationHierarchy } from './organization/organization-hierarchy';
import { SERVICE_NAME, type EconomicEnv } from './config/env';

/**
 * The service's logger, as `LOGGER` provides it. A function so the suite that
 * reads what the service logs (`log-disclosure.int-spec.ts`) builds the same
 * logger — level, redaction, scrubbing — with a `destination` it can read.
 */
export function economicLogger(
  env: EconomicEnv,
  destination?: LoggerConfig['destination'],
): Logger {
  const logger = createLogger({
    serviceName: SERVICE_NAME,
    serviceVersion: env.SERVICE_VERSION,
    environment: env.NODE_ENV,
    level: env.LOG_LEVEL,
    pretty: env.NODE_ENV === 'development',
    ...(destination ? { destination } : {}),
  });
  setLogContextProvider(() => toLogContext());
  return logger;
}

@Module({
  controllers: [
    WalletController,
    LedgerController,
    TransactionController,
    InternalObligationController,
    SettlementController,
    CommissionController,
    RewardController,
    PaymentController,
    PaymentReconciliationController,
    HealthController,
    MetricsController,
  ],
  providers: [
    // Over 1000 query segments is a 400, never a silent truncation (FU-072).
    StrictQueryParserInstaller,

    {
      provide: LOGGER,
      inject: [ENV],
      useFactory: (env: EconomicEnv): Logger => economicLogger(env),
    },
    { provide: EXCEPTION_FILTER_LOGGER, inject: [LOGGER], useFactory: (l: Logger) => l },

    {
      provide: PrismaService,
      inject: [ENV],
      useFactory: (env: EconomicEnv) => new PrismaService(env.DATABASE_URL),
    },

    {
      provide: KafkaEventPublisher,
      inject: [ENV],
      useFactory: (env: EconomicEnv) =>
        new KafkaEventPublisher(kafkaConnection(env, env.KAFKA_CLIENT_ID)),
    },

    PrismaOutboxStore,
    IdempotencyStore,

    LedgerRepository,
    LedgerService,
    JournalReversalService,
    WalletRepository,
    WalletService,
    TransactionRepository,
    TransactionService,
    StatementObligationService,
    CommissionService,
    RewardService,
    ParticipationService,
    RecognitionService,
    PaymentService,
    PaymentReconciliationRepository,
    PaymentReconciler,
    PaymentReconciliationOperator,
    PaymentReconciliationSweeper,
    SettlementService,
    LedgerBalanceAudit,

    /**
     * The payment provider (ADR-024).
     *
     * Bound to a token rather than to a class, so the domain knows only the
     * interface. Adding a real provider is a new class and one more branch
     * here — the ledger, the wallet and the transaction lifecycle do not
     * change. `ECONOMIC_PAYMENT_PROVIDER` is validated to `mock` at boot, so
     * an environment that expected a real provider fails loudly rather than
     * falling back to a simulation.
     */
    {
      provide: PAYMENT_PROVIDER,
      inject: [ENV],
      // The refund-side calls under the deadline (ADR-064 step B2): a call
      // past it is an unknown outcome for the reconciler. Top-up calls pass
      // through until step C can recover them.
      useFactory: (env: EconomicEnv) =>
        new TimedPaymentProvider(
          new MockPaymentProvider(env.ECONOMIC_MOCK_PAYMENT_LATENCY_MS),
          env.ECONOMIC_PAYMENT_PROVIDER_TIMEOUT_MS,
        ),
    },

    /**
     * The owner of the organization hierarchy (A-13), asked whether a union
     * administrator acts for an organization within its union (docs/24 Q-136).
     */
    {
      provide: OrganizationHierarchy,
      inject: [ENV],
      useFactory: (env: EconomicEnv) =>
        new OrganizationHierarchy({
          baseUrl: env.ORGANIZATION_SERVICE_URL,
          timeoutMs: env.ECONOMIC_ORGANIZATION_REQUEST_TIMEOUT_MS,
          tokens: new InternalTokenService(
            env.INTERNAL_TOKEN_SECRET,
            env.INTERNAL_TOKEN_ISSUER,
            env.INTERNAL_TOKEN_TTL_SECONDS,
          ),
        }),
    },

    // Provincial deployments have no maintenance, contract or fleet source.
    // Nest starts every registered consumer, so omit the settlement and reward
    // subscriptions and their source client even when legacy URLs are present.
    // The economic outbox still publishes order and simulated payment events.
    {
      provide: OutboxRelay,
      inject: [PrismaOutboxStore, KafkaEventPublisher, ENV, LOGGER],
      useFactory: (
        store: PrismaOutboxStore,
        publisher: KafkaEventPublisher,
        env: EconomicEnv,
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
          // Counters only. Both outbox gauges are sampled from the database
          // below, never maintained by inc/dec — an arithmetic gauge drifts on
          // every restart and every missed error path (ADR-050).
          onFenced: (count) => outboxAckFencedTotal.inc({ service: SERVICE_NAME }, count),
          onReclaimed: (count) => outboxLeaseReclaimedTotal.inc({ service: SERVICE_NAME }, count),
          onClaimAttempt: (count) => outboxClaimAttemptsTotal.inc({ service: SERVICE_NAME }, count),
        }),
    },

    {
      // D-052: published rows past OUTBOX_PURGE_RETENTION_HOURS, in bounded batches.
      provide: OutboxPurgeScheduler,
      inject: [PrismaOutboxStore, ENV, LOGGER],
      useFactory: (store: PrismaOutboxStore, env: EconomicEnv, logger: Logger) =>
        new OutboxPurgeScheduler({
          store,
          service: SERVICE_NAME,
          logger,
          ...outboxPurgeSettings(env),
        }),
    },
    EconomicGaugeSampler,
    {
      // D-052: stop all workers by one deadline before closing the publisher
      // and database. Reconciliation can still write rows during the drain.
      provide: OutboxShutdown,
      inject: [
        OutboxRelay,
        OutboxPurgeScheduler,
        PaymentReconciliationSweeper,
        LedgerBalanceAudit,
        EconomicGaugeSampler,
        KafkaEventPublisher,
        PrismaService,
        ENV,
      ],
      useFactory: (
        relay: OutboxRelay,
        purge: OutboxPurgeScheduler,
        reconciler: PaymentReconciliationSweeper,
        audit: LedgerBalanceAudit,
        sampler: EconomicGaugeSampler,
        publisher: KafkaEventPublisher,
        prisma: PrismaService,
        env: EconomicEnv,
      ) =>
        new OutboxShutdown({
          relay,
          purge,
          workers: [reconciler, audit, sampler],
          // Closed last, once the drain has returned, by the same deadline (D-052 phase 4b).
          publishers: [publisher],
          databases: [prisma],
          budgetMs: outboxShutdownBudgetMs(env),
        }),
    },

    {
      provide: AUTH_OPTIONS,
      inject: [ENV],
      useFactory: (env: EconomicEnv): AuthGuardOptions => ({
        serviceName: SERVICE_NAME,
        tokenVerifier: new TokenVerifier({
          jwksUri: env.OIDC_JWKS_URI,
          issuer: env.OIDC_ISSUER_URL,
          audience: env.OIDC_AUDIENCE,
        }),
        internalTokens: new InternalTokenService(
          env.INTERNAL_TOKEN_SECRET,
          env.INTERNAL_TOKEN_ISSUER,
          env.INTERNAL_TOKEN_TTL_SECONDS,
        ),
      }),
    },

    // Authenticate, then authorize. Registered globally so an endpoint is
    // closed unless it opts out with @Public (AGENTS.md A-12, S-02). In this
    // service nothing opts out except the probes.
    { provide: APP_GUARD, useClass: AuthGuard },
    { provide: APP_GUARD, useClass: RolesGuard },
    { provide: APP_GUARD, useClass: ProvinceGuard },
    { provide: APP_FILTER, useClass: AllExceptionsFilter },
  ],
})
export class AppModule implements NestModule, OnModuleInit, OnApplicationShutdown {
  constructor(
    private readonly prisma: PrismaService,
    private readonly relay: OutboxRelay,
    private readonly purge: OutboxPurgeScheduler,
    private readonly outboxShutdown: OutboxShutdown,
    private readonly ledger: LedgerService,
    private readonly sampler: EconomicGaugeSampler,
  ) {}

  /** Keep guards and workers on the deployment snapshot checked before Nest starts. */
  static forRoot(env: EconomicEnv): DynamicModule {
    return { module: AppModule, providers: [{ provide: ENV, useValue: env }] };
  }

  configure(consumer: MiddlewareConsumer): void {
    // Middleware rather than an interceptor: it must wrap the guards too, so
    // the auth guard has a context to record the resolved tenant into.
    consumer.apply(RequestContextMiddleware).forRoutes('*');
  }

  async onModuleInit(): Promise<void> {
    // First of all (D-045): nothing is served, relayed or consumed as a role
    // that could lift this service's database guards.
    await this.prisma.assertRuntimeRole();

    // The platform's own accounts, before the first request needs one.
    // Creating them lazily inside a money-moving transaction would put an
    // account insert — and a possible unique-constraint race — on the
    // settlement path.
    await this.ledger.ensurePlatformAccounts('IRR');

    this.relay.start();
    this.purge.start();

    this.sampler.start();
  }

  async onApplicationShutdown(): Promise<void> {
    // The relay, purge and workers already stopped in OutboxShutdown's destroy phase,
    // concurrently and by one deadline; this joins that stop and returns at once.
    await this.outboxShutdown.stop();
  }
}
