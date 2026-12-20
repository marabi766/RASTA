import {
  Inject,
  Module,
  type FactoryProvider,
  type MiddlewareConsumer,
  type NestModule,
  type OnModuleInit,
  type Type,
} from '@nestjs/common';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { provinceServices, type ProvinceProfile } from '@rasta/config';
import { AUDIT_TRAIL_TOPIC, OPS_REPLAY_TOPIC } from '@rasta/contracts';
import {
  AllExceptionsFilter,
  AuthGuard,
  AUTH_OPTIONS,
  EventConsumer,
  EXCEPTION_FILTER_LOGGER,
  InternalTokenService,
  RequestContextMiddleware,
  RolesGuard,
  TokenVerifier,
  toLogContext,
  type AuthGuardOptions,
  kafkaConnection,
  StrictQueryParserInstaller,
} from '@rasta/nest-common';
import { createLogger, setLogContextProvider, type Logger } from '@rasta/logging';
import { HealthController } from './health/health.controller';
import { MetricsController } from './observability/metrics.controller';
import { PrismaService } from './prisma/prisma.service';
import { AuditRepository } from './audit/audit.repository';
import { AuditController } from './audit/audit.controller';
import { AuditInternalController } from './audit/audit-internal.controller';
import { AuditTargetLookupService } from './audit/audit.lookup';
import { AuditQueryService } from './audit/audit.query.service';
import { AuditVerificationService } from './audit/audit.verification.service';
import {
  AuditEventDetailQueryPipe,
  AuditEventQueryPipe,
  AuditVerifyQueryPipe,
} from './audit/audit.query.pipes';
import { DomainProjectorConsumer } from './consumers/domain-projector.consumer';
import { AuditTrailConsumer } from './consumers/audit-trail.consumer';
import { OpsReplayConsumer } from './consumers/ops-replay.consumer';
import { RfqEvidenceConsumer } from './consumers/rfq-evidence.consumer';
import { TenderEvidenceConsumer } from './consumers/tender-evidence.consumer';
import { RfqEvidenceController } from './audit/rfq-evidence.controller';
import { RfqEvidenceRepository } from './audit/rfq-evidence.repository';
import { RfqEvidenceService } from './audit/rfq-evidence.service';
import { RfqGapMonitor } from './audit/rfq-gap-monitor';
import { SamplingLoop } from './audit/sampling-loop';
import { PROCUREMENT_TOPIC, RFQ_EVIDENCE_CONSUMER } from './audit/rfq-evidence';
import { TenderEvidenceController } from './audit/tender-evidence.controller';
import { TenderEvidenceRepository } from './audit/tender-evidence.repository';
import { TenderEvidenceService } from './audit/tender-evidence.service';
import { TenderGapMonitor } from './audit/tender-gap-monitor';
import { ReconciliationEvidenceMonitor } from './audit/reconciliation-evidence-monitor';
import { CONSTRUCTION_TOPIC, TENDER_EVIDENCE_CONSUMER } from './audit/tender-evidence';
import { AUDIT_DEAD_LETTER_TOPIC, DOMAIN_PROJECTOR_CONSUMER } from './audit/audit.mapper';
import { AUDIT_DOMAIN_TOPIC_OWNERS, type AuditDomainTopic } from './audit/audit-producer-topology';
import { AUDIT_TRAIL_CONSUMER } from './audit/audit-trail.mapper';
import { OPS_REPLAY_CONSUMER } from './audit/ops-replay.mapper';
import { auditPartitionRows, initializeExpectedProducerSeries } from './observability/metrics';
import { ENV, LOGGER } from './tokens';
import { loadAuditEnv, SERVICE_NAME, type AuditEnv } from './config/env';

/** The logger the shared `EventConsumer` writes to, over the service logger. */
function consumerLogger(logger: Logger): ConstructorParameters<typeof EventConsumer>[2] {
  return {
    log: (message: string) => logger.info(message),
    warn: (message: string) => logger.warn(message),
    error: (message: string) => logger.error(message),
  };
}

function usesTenderEvidence(profile: ProvinceProfile): boolean {
  return provinceServices(profile).has('construction');
}

function usesRfqEvidence(profile: ProvinceProfile): boolean {
  // Grouped demands share the procurement topic but do not enable quotation evidence.
  return profile.modules.includes('rfq');
}

// Nest initializes providers before AppModule. Excluded monitors must never
// register a Prisma stop hook or start a sampler, even for the first tick.
function monitorProvider<R, M extends OnModuleInit>(
  Monitor: new (repository: R, env: AuditEnv, prisma: PrismaService) => M,
  repository: Type<R>,
  enabled: (profile: ProvinceProfile) => boolean,
): FactoryProvider<M | null> {
  return {
    provide: Monitor,
    inject: [repository, ENV, PrismaService],
    useFactory: (repo: R, env: AuditEnv, prisma: PrismaService): M | null =>
      enabled(env.profile) ? new Monitor(repo, env, prisma) : null,
  };
}

function projectorTopics(env: AuditEnv): AuditDomainTopic[] {
  // Select by owner so the shared asset service keeps both its asset and insurance topics.
  const producers = new Set(
    Array.from(provinceServices(env.profile), (service) => `${service}-service` as const),
  );
  return AUDIT_DOMAIN_TOPIC_OWNERS.filter(({ owner }) => producers.has(owner)).map(
    ({ topic }) => topic,
  );
}

/**
 * audit-service wiring — both input paths of ADR-053 § 1 and the read API.
 *
 * ## What is here
 *
 * Separate consumer groups, each with its own name, topic set and idempotency
 * namespace:
 *
 *   path A  `audit-service.domain-projector` over all domain topics owned by
 *           services in the validated province profile (AUD-001).
 *   path B  `audit-service.trail` over `rasta.audit.trail.v1` (AUD-004 Phase
 *           B). Validating: an `AUDIT_EVENT_RECORDED` v1 message whose envelope,
 *           payload or tenant agreement fails is refused, never repaired.
 *   replay  `audit-service.ops-replay` over `rasta.ops.replay.v1`: one
 *           `REPLAY_EXECUTED` per executed DLQ replay, from the operator's
 *           replay tool alone. Validating, like path B.
 *
 * Both write through one repository that stores the audit row, its chain link,
 * its idempotency marker — and, for path A only, the organization hierarchy
 * projection — in a single transaction. Beside them: the ingestion metrics, the
 * `GET /metrics` scrape target that exposes them, and three authenticated read
 * endpoints behind the platform's global guards, one
 * of which recomputes the chain (AUD-003, ADR-053 § 6).
 *
 * ## Both group names are constants, never `KAFKA_CONSUMER_GROUP`
 *
 * The platform's Kafka environment carries one `KAFKA_CONSUMER_GROUP`, and this
 * service runs two groups. Reading that variable into either factory would let
 * one deployment setting rename a group whose name is also its `processed_event`
 * key — and a renamed path-B group would silently share, or restart, the other
 * path's idempotency namespace. Each factory therefore names its group
 * explicitly, and `app.module.spec.ts` proves the variable changes neither.
 *
 * ## The guards are global, and the operational routes are the only exception
 *
 * `AuthGuard` then `RolesGuard`, in that order: authenticate, then authorize.
 * Registered globally so an endpoint is closed unless it says otherwise
 * (AGENTS.md S-02), which is why the two probes and the metrics scrape target
 * carry `@Public` with a stated reason and nothing else does.
 *
 * ## What is deliberately still absent
 *
 *   write API      Never. `docs/04` § 4.15: writing is from Kafka only. There
 *                  is no `POST /v1/audit-events` and a caller that tries one
 *                  gets a router `404`, which is a structural proof rather than
 *                  a promise. The trail consumer does not change this: it is a
 *                  second Kafka reader, not a door.
 *   producers      Not in this service. The only producer on the trail today is
 *                  `identity-service`: nine refusal sites (AUD-004 Phases
 *                  C1–C10), aggregated per configurable window, through its
 *                  `security_event_outbox`; and the correction command, through
 *                  its standard outbox. Every other service's refusals (R-2),
 *                  refusals stopped at the Gateway and service-token refusals
 *                  are not recorded.
 *   correction     A published correction is recorded — as a fresh row whose
 *     command      `correction_of` names the record it corrects, never as an
 *                  edit. This service accepts no correction *command*: that is
 *                  `POST /v1/audit-corrections` on identity-service (ADR-053
 *                  § 7), and this service producing and consuming its own
 *                  correction would be the direct write § 7 exists to forbid.
 *                  What it offers that command is one internal, service-token
 *                  target lookup, which returns no evidence.
 *   export         Asynchronous, `SYSTEM_ADMIN`-only and audited in its own
 *                  right (ADR-053 § 10); belongs with the work that builds it.
 *   outbox         Never. audit-service is a terminal sink (ADR § 14), which is
 *                  why it owns no `OutboxMessage` model and the discovery guard
 *                  in `verify-outbox-claim-migration.mjs` correctly ignores it.
 *
 * ## `allowAutoTopicCreation: false`, and why a missing topic must be fatal
 *
 * If the broker silently created a missing topic, this service would subscribe
 * to an empty one and report perfect health while recording nothing. Startup
 * failing loudly is the only outcome that cannot be mistaken for working — and
 * that holds for the trail topic as much as for every required domain topic.
 */
@Module({
  controllers: [
    HealthController,
    MetricsController,
    AuditController,
    AuditInternalController,
    TenderEvidenceController,
    RfqEvidenceController,
  ],
  providers: [
    // Over 1000 query segments is a 400, never a silent truncation (FU-072).
    StrictQueryParserInstaller,

    { provide: ENV, useFactory: (): AuditEnv => loadAuditEnv() },

    {
      provide: LOGGER,
      inject: [ENV],
      useFactory: (env: AuditEnv): Logger => {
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
    { provide: EXCEPTION_FILTER_LOGGER, inject: [LOGGER], useFactory: (l: Logger): Logger => l },

    {
      provide: PrismaService,
      inject: [ENV],
      useFactory: (env: AuditEnv): PrismaService =>
        new PrismaService(env.DATABASE_URL, env.SHUTDOWN_TIMEOUT_MS),
    },

    AuditRepository,
    AuditQueryService,
    AuditVerificationService,
    // The one service-to-service read: the correction producer proving its
    // target (AUD-003 correction). Separate from the query service so general reads keep
    // refusing every service token unchanged.
    AuditTargetLookupService,
    // The externally held receipt chain and the record of every bid read
    // (CON-002 PR 6, ADR-066): written by its own consumer, read by construction-service alone.
    TenderEvidenceRepository,
    TenderEvidenceService,
    monitorProvider(TenderGapMonitor, TenderEvidenceRepository, usesTenderEvidence),
    RfqEvidenceRepository,
    RfqEvidenceService,
    monitorProvider(RfqGapMonitor, RfqEvidenceRepository, usesRfqEvidence),
    // D-046: payment-reconciliation audit rows that have no evidence row.
    monitorProvider(ReconciliationEvidenceMonitor, AuditRepository, (profile) =>
      provinceServices(profile).has('economic'),
    ),

    // Registered as classes, not as factory providers, because the controller
    // reaches them as `@Query(AuditEventQueryPipe)`. Nest resolves a
    // class-referenced enhancer from the metatype it scanned off the route and
    // never consults a same-token `useFactory`, so a factory here would be
    // silently ignored and the container would try to construct the class with
    // an unresolvable parameter. Each pipe injects `ENV` instead and reads
    // `AUDIT_MAX_QUERY_WINDOW_DAYS` itself, so the 400 for an over-wide window
    // still names the ceiling this deployment runs (`audit.query.pipes.ts`).
    AuditEventQueryPipe,
    AuditEventDetailQueryPipe,
    AuditVerifyQueryPipe,

    {
      provide: InternalTokenService,
      inject: [ENV],
      useFactory: (env: AuditEnv): InternalTokenService =>
        new InternalTokenService(
          env.INTERNAL_TOKEN_SECRET,
          env.INTERNAL_TOKEN_ISSUER,
          env.INTERNAL_TOKEN_TTL_SECONDS,
        ),
    },

    {
      provide: AUTH_OPTIONS,
      inject: [ENV, InternalTokenService],
      useFactory: (env: AuditEnv, internalTokens: InternalTokenService): AuthGuardOptions => ({
        serviceName: SERVICE_NAME,
        tokenVerifier: new TokenVerifier({
          jwksUri: env.OIDC_JWKS_URI,
          issuer: env.OIDC_ISSUER_URL,
          audience: env.OIDC_AUDIENCE,
        }),
        // Verifiable, and deliberately never sufficient. No route here carries
        // `@AllowService`, so a valid internal token authenticates a caller who
        // is then refused by `RolesGuard` and again by `assertNotServiceCaller()`
        // — ADR-053 § 10: nothing in MVP reads audit programmatically.
        internalTokens,
      }),
    },

    {
      provide: DomainProjectorConsumer,
      inject: [ENV, LOGGER, AuditRepository],
      useFactory: (
        env: AuditEnv,
        logger: Logger,
        repository: AuditRepository,
      ): DomainProjectorConsumer =>
        new DomainProjectorConsumer(
          (handler) =>
            new EventConsumer(
              {
                ...kafkaConnection(env, env.KAFKA_CLIENT_ID),
                // A constant, never `env.KAFKA_CONSUMER_GROUP` — see the header.
                groupId: DOMAIN_PROJECTOR_CONSUMER,
                topics: projectorTopics(env),
                // The audit store must be able to reconstruct from the start of
                // whatever the broker still holds. Safe because every write is
                // idempotent on `(eventId, consumerName)`.
                //
                // It is not a backup: domain topics retain seven days
                // (`create-topics.sh`), so replay recovers a week, not years.
                // The database and its backups are the durable record
                // (ADR § 8).
                fromBeginning: true,
                // Without this the shared consumer logs a malformed message
                // and drops it — an audit service losing the one message it
                // could not parse, which is the message most worth keeping.
                deadLetterTopic: AUDIT_DEAD_LETTER_TOPIC,
                // `allowAutoTopicCreation: false` is not passed here because
                // the platform `EventConsumer` already hard-codes it
                // (`event-consumer.ts`). Restating it as an option would imply
                // a caller could turn it back on.
              },
              handler,
              consumerLogger(logger),
            ),
          repository,
          logger,
        ),
    },

    {
      provide: AuditTrailConsumer,
      inject: [ENV, LOGGER, AuditRepository],
      useFactory: (
        env: AuditEnv,
        logger: Logger,
        repository: AuditRepository,
      ): AuditTrailConsumer =>
        new AuditTrailConsumer(
          (handler) =>
            new EventConsumer(
              {
                ...kafkaConnection(env, env.KAFKA_CLIENT_ID),
                // Fixed, for the reason in the header: this name is also the
                // path-B `processed_event` key.
                groupId: AUDIT_TRAIL_CONSUMER,
                // The trail topic alone. Never merged into `DOMAIN_TOPICS`, and
                // no domain topic is added here.
                topics: [AUDIT_TRAIL_TOPIC],
                // Replay-safe for the same reason as path A. The trail topic is
                // retained for thirty days locally and never expires in a real
                // deployment (`create-topics.sh`).
                fromBeginning: true,
                // A refused trail message is kept, not dropped: its original
                // bytes are what a fixed producer's operator replays.
                deadLetterTopic: AUDIT_DEAD_LETTER_TOPIC,
              },
              handler,
              consumerLogger(logger),
            ),
          repository,
          logger,
        ),
    },

    {
      provide: OpsReplayConsumer,
      inject: [ENV, LOGGER, AuditRepository],
      useFactory: (env: AuditEnv, logger: Logger, repository: AuditRepository): OpsReplayConsumer =>
        new OpsReplayConsumer(
          (handler) =>
            new EventConsumer(
              {
                ...kafkaConnection(env, env.KAFKA_CLIENT_ID),
                // Fixed: also the replay record's `processed_event` key.
                groupId: OPS_REPLAY_CONSUMER,
                // The replay record alone, never merged into `DOMAIN_TOPICS`.
                topics: [OPS_REPLAY_TOPIC],
                // Replay-safe as the other two: every write is idempotent on
                // `(eventId, consumerName)`, and the topic is retained as
                // evidence (`create-topics.sh`, kind `audit-trail`).
                fromBeginning: true,
                // A refused record is kept, for the operator to replay once fixed.
                deadLetterTopic: AUDIT_DEAD_LETTER_TOPIC,
              },
              handler,
              consumerLogger(logger),
            ),
          repository,
          logger,
        ),
    },

    {
      provide: TenderEvidenceConsumer,
      inject: [ENV, LOGGER, TenderEvidenceRepository],
      useFactory: (
        env: AuditEnv,
        logger: Logger,
        repository: TenderEvidenceRepository,
      ): TenderEvidenceConsumer =>
        new TenderEvidenceConsumer(
          (handler) =>
            new EventConsumer(
              {
                ...kafkaConnection(env, env.KAFKA_CLIENT_ID),
                // Fixed: also this projection's `processed_event` key.
                groupId: TENDER_EVIDENCE_CONSUMER,
                // Tender evidence has its own subscription, independent of the projector.
                topics: [CONSTRUCTION_TOPIC],
                // Replay-safe: every write is idempotent on `(eventId, consumerName)`.
                fromBeginning: true,
                // A refused link is kept for an operator, never dropped.
                deadLetterTopic: AUDIT_DEAD_LETTER_TOPIC,
              },
              handler,
              consumerLogger(logger),
            ),
          repository,
          logger,
        ),
    },

    {
      provide: RfqEvidenceConsumer,
      inject: [ENV, LOGGER, RfqEvidenceRepository],
      useFactory: (
        env: AuditEnv,
        logger: Logger,
        repository: RfqEvidenceRepository,
      ): RfqEvidenceConsumer =>
        new RfqEvidenceConsumer(
          (handler) =>
            new EventConsumer(
              {
                ...kafkaConnection(env, env.KAFKA_CLIENT_ID),
                // Fixed: also this projection's `processed_event` key.
                groupId: RFQ_EVIDENCE_CONSUMER,
                // RFQ evidence has its own subscription, independent of the projector.
                topics: [PROCUREMENT_TOPIC],
                // Replay-safe: every write is idempotent on `(eventId, consumerName)`.
                fromBeginning: true,
                // A refused link is kept for an operator, never dropped.
                deadLetterTopic: AUDIT_DEAD_LETTER_TOPIC,
              },
              handler,
              consumerLogger(logger),
            ),
          repository,
          logger,
        ),
    },

    // Authenticate, then authorize. Global, so an endpoint is closed unless it
    // opts out with `@Public` (AGENTS.md A-12, S-02).
    { provide: APP_GUARD, useClass: AuthGuard },
    { provide: APP_GUARD, useClass: RolesGuard },
    { provide: APP_FILTER, useClass: AllExceptionsFilter },
  ],
})
export class AppModule implements NestModule, OnModuleInit {
  /** The capacity sampler: tracked, and stopped before the client disconnects (`beforeDisconnect`). */
  private readonly gauges = new SamplingLoop(async (signal) => {
    try {
      const counts = await this.repository.partitionRowCounts();
      for (const { partition, rows } of counts) {
        // Abandoned at the shutdown deadline (the client may be gone): write nothing.
        signal.throwIfAbandoned();
        auditPartitionRows.set({ partition }, rows);
      }
    } catch {
      // Upkeep must never take the service down; ingestion failures have
      // their own counter and the relay's logging covers a persistent fault.
    }
  });

  constructor(
    private readonly projector: DomainProjectorConsumer,
    private readonly trail: AuditTrailConsumer,
    private readonly replay: OpsReplayConsumer,
    private readonly evidence: TenderEvidenceConsumer,
    private readonly rfqEvidence: RfqEvidenceConsumer,
    private readonly repository: AuditRepository,
    @Inject(ENV) private readonly env: AuditEnv,
    private readonly prisma: PrismaService,
  ) {}

  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(RequestContextMiddleware).forRoutes('*');
  }

  async onModuleInit(): Promise<void> {
    // First of all: nothing is consumed or served as a role that could alter
    // or drop what this service writes.
    await this.prisma.assertRuntimeRole();

    // Before either consumer starts, so every zero-seeded producer series is
    // exported before a first row could be counted, and after the environment
    // was validated, because the expected set is configuration.
    initializeExpectedProducerSeries(this.env.AUDIT_EXPECTED_ACTIVE_PRODUCERS);

    // Every selected consumer must start before we serve. Nest calls each
    // provider's onModuleDestroy even when its subscription was never started.
    await this.projector.start();
    await this.trail.start();
    await this.replay.start();

    const { profile } = this.env;
    if (usesTenderEvidence(profile)) {
      await this.evidence.start();
    }
    if (usesRfqEvidence(profile)) {
      await this.rfqEvidence.start();
    }

    // Sampled from the catalogue, never maintained by inc/dec: an arithmetic
    // gauge drifts on every restart, and a drifting capacity number is worse
    // than no capacity number.
    this.prisma.beforeDisconnect((options) => this.gauges.stop(options));
    this.gauges.start();
  }
}
