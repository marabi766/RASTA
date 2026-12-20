import { z } from 'zod';
// main.ts loads this before initTelemetry(): nothing imported here may reach
// @rasta/nest-common or kafkajs (../audit/domain-projector-consumer.ts).
import { DOMAIN_PROJECTOR_CONSUMER } from '../audit/domain-projector-consumer';
import {
  AUDIT_SOURCE_SERVICES,
  isAuditSourceService,
  type AuditSourceService,
} from '../audit/audit-producer-topology';
import {
  authEnvSchema,
  baseEnvSchema,
  databaseEnvSchema,
  fixedEnvMessages,
  kafkaEnvSchema,
  loadEnv,
  loadProvinceProfile,
  type ProvinceProfile,
} from '@rasta/config';
import {
  DEFAULT_MAX_QUERY_WINDOW_DAYS,
  DEFAULT_MAX_VERIFICATION_RECORDS,
} from '../audit/audit.query.dto';
import { auditOperationBudgets } from './operation-budgets';

/** The fixed texts this schema refuses with; `loadEnv` keeps only these verbatim (#385 r2 F2). */
const { fixed, seal } = fixedEnvMessages();

const PRODUCER_ENTRY_EMPTY = fixed('has an entry that is empty');
const PRODUCER_ENTRY_UNKNOWN = fixed(
  `has an entry that is not a known audit producer; allowed: ${AUDIT_SOURCE_SERVICES.join(', ')}`,
);

export const SERVICE_NAME = 'audit-service';

/** The port `.env.example` (`PORT_AUDIT`) and `AUDIT_SERVICE_URL` both name. */
export const DEFAULT_PORT = '3115';

/**
 * Parses `AUDIT_EXPECTED_ACTIVE_PRODUCERS`: a comma-separated list of known
 * audit producers whose silence should alert.
 *
 * Empty (or unset) is the empty set, and that is the default on purpose: no
 * document says which services must emit audit events continuously, or how
 * long a quiet period is legitimate (Q-54), so without an explicit operational
 * expectation no producer is treated as failed for being idle.
 *
 * Entries are trimmed and deduplicated. An empty element (`a,,b`, a trailing
 * comma) and any name outside `AUDIT_SOURCE_SERVICES` — including the metric
 * fallback `unknown` and any other casing — refuse to boot rather than being
 * skipped: a typo that silently dropped a producer would disable exactly the
 * alert the operator asked for. The message is fixed: it names the allowed set,
 * never the rejected text — nor, since every environment message is now a fixed
 * text (#385 r2 F2), the entry's position or the list's length.
 */
export const expectedActiveProducersSchema = z
  .string()
  .prefault('')
  .transform((raw, context): readonly AuditSourceService[] => {
    if (raw.trim().length === 0) return Object.freeze([]);

    const parsed = new Set<AuditSourceService>();
    const entries = raw.split(',');
    entries.forEach((entry) => {
      const name = entry.trim();
      if (name.length === 0) {
        context.addIssue({ code: z.ZodIssueCode.custom, message: PRODUCER_ENTRY_EMPTY });
      } else if (!isAuditSourceService(name)) {
        context.addIssue({ code: z.ZodIssueCode.custom, message: PRODUCER_ENTRY_UNKNOWN });
      } else {
        parsed.add(name);
      }
    });
    return Object.freeze([...parsed]);
  });

/**
 * audit-service configuration.
 *
 * AUD-001 turns this service on: it owns a schema, opens a client and consumes
 * ten domain topics, so `databaseEnvSchema` and `kafkaEnvSchema` are merged
 * here now. The scaffold comment that said they were absent because nothing
 * used them was true of PR #38 and is not true any more.
 *
 * **`DATABASE_URL` resolves from `DATABASE_URL_AUDIT` and never from
 * `DATABASE_URL_AUDIT_MIGRATOR`.** That is the whole append-only design in one
 * line. The migrator role owns schema `audit` and can drop it; the runtime role
 * holds only SELECT and INSERT and, owning nothing, cannot grant itself more.
 * A fallback to the migrator url "so it works in development" would hand the
 * service exactly the powers ADR-053 § 6 exists to withhold, and it would fail
 * open — silently, and only in the environment nobody watches.
 *
 * `authEnvSchema` is merged as of AUD-002. The service now serves two private
 * read endpoints behind a global `AuthGuard` and `RolesGuard`, so it verifies
 * JWTs against the platform JWKS and mints nothing it cannot verify. The
 * scaffold comment that said it was absent because no route needed a token was
 * true of AUD-001 and is not true any more.
 */
export const auditEnvSchema = baseEnvSchema
  .merge(databaseEnvSchema)
  .merge(kafkaEnvSchema)
  .merge(authEnvSchema)
  .extend({
    CORS_ORIGINS: z.string().prefault(''),

    /**
     * The widest `from`..`to` an audit query may cover, in days.
     *
     * `audit_event` is partitioned monthly across years, so an unbounded range
     * scans every partition — which ADR-053 § 10 names as an accidental denial
     * of service, not merely a slow query. The ceiling is what makes partition
     * pruning effective, and exceeding it is a `400 VALIDATION_FAILED` that
     * quotes this value rather than a silent truncation (`docs/06` § 6.5).
     *
     * Configurable because retention windows and investigation practice are an
     * operator's decision, not a constant. Bounded at both ends so a
     * misconfiguration cannot disable the control: below one day no
     * investigation is possible, and 366 keeps the widest permitted query
     * inside a year of partitions.
     */
    AUDIT_MAX_QUERY_WINDOW_DAYS: z.coerce
      .number()
      .int()
      .min(1)
      .max(366)
      .prefault(DEFAULT_MAX_QUERY_WINDOW_DAYS),

    /**
     * The most chain records one verification may walk (AUD-003).
     *
     * The window ceiling above bounds the *time* a verification covers; it does
     * not bound the work, because a busy tenant can write more records in a day
     * than a quiet one writes in a quarter. Verification recomputes a SHA-256
     * per record, so an unbounded walk is the most expensive operation this
     * service offers and therefore the easiest way to take it down.
     *
     * Exceeding it is a `400 VALIDATION_FAILED` naming the configured value,
     * decided from row counts **before** the walk begins — the same discipline
     * ADR-053 § 10 applies to the window, and for the same reason: a control
     * that fires after the work has already paid for the denial of service it
     * exists to prevent.
     *
     * What is counted is the **contiguous chain interval** the walk will read,
     * not the number of records whose `occurredAt` lands inside the window.
     * Those differ whenever events arrived out of order, which ADR-053 § 8
     * tolerates by design: two records an hour apart can sit at opposite ends
     * of a month's chain, and preflighting the smaller number would let exactly
     * the most expensive request through the control.
     *
     * Bounded at both ends so a misconfiguration cannot disable the control:
     * below a thousand no useful range can be verified, and the upper bound
     * keeps the worst case to a walk a request timeout can survive.
     */
    AUDIT_MAX_VERIFICATION_RECORDS: z.coerce
      .number()
      .int()
      .min(1_000)
      .max(5_000_000)
      .prefault(DEFAULT_MAX_VERIFICATION_RECORDS),

    /**
     * Producers whose audit silence `RastaAuditProducerSilent` may report.
     *
     * Exported as `rasta_audit_expected_active_producer{source_service} 1`,
     * which gates the alert. Runtime-configurable because which services have a
     * guaranteed traffic cadence differs per environment; the quiet window
     * itself lives in the checked-in Prometheus rule. See
     * `expectedActiveProducersSchema` above for the validation contract.
     */
    AUDIT_EXPECTED_ACTIVE_PRODUCERS: expectedActiveProducersSchema,

    /**
     * How long a bid receipt may be held for a predecessor that has not arrived
     * before the gap is counted and alerted (ADR-066 § 2). An out-of-order
     * delivery resolves in seconds; one still open after this is a lost or
     * withheld event, and the externally held head is behind because of it.
     */
    AUDIT_TENDER_GAP_ALERT_SECONDS: z.coerce.number().int().min(1).max(86_400).prefault(300),
    /**
     * The same for a quotation receipt held for a predecessor that has not arrived
     * (COM-007 PR 7, ADR-070 § 4). Its own setting: the two chains are alerted on
     * their own, and a deployment may want a different patience for each.
     */
    AUDIT_RFQ_GAP_ALERT_SECONDS: z.coerce.number().int().min(1).max(86_400).prefault(300),
    /**
     * How far back the D-046 detective check looks for payment-reconciliation
     * audit rows without their evidence row, in hours (default 7 days). A
     * window rather than all history so the query stays on the recent
     * partitions; a gap is alerted for as long as it is inside it, which is long
     * enough to be seen and short enough that one investigated gap does not
     * hold the alert forever.
     */
    AUDIT_RECONCILIATION_EVIDENCE_LOOKBACK_HOURS: z.coerce
      .number()
      .int()
      .min(1)
      .max(2_160)
      .prefault(168),
  });

export const AUDIT_ENV_MESSAGES = seal();

export type AuditEnv = z.infer<typeof auditEnvSchema> & { readonly profile: ProvinceProfile };

/**
 * Loads and validates the environment, once, at startup.
 *
 * `PORT` falls back to `PORT_AUDIT` and then to 3115, which is the platform
 * convention: the repo-root `.env` names every service's port separately so one
 * file describes the whole platform, while a container sets `PORT` alone.
 */
export function loadAuditEnv(source: NodeJS.ProcessEnv = process.env): AuditEnv {
  // Only DATABASE_URL_AUDIT. The generic DATABASE_URL is what migration
  // tooling sets (`scripts/prisma.mjs` points it at the migrator for `migrate
  // deploy`), so an environment shared between a migrate job and the service
  // could hand the runtime the owner's connection through it. It is ignored
  // here, and its presence alone is not accepted as configuration.
  if (!source.DATABASE_URL_AUDIT) {
    throw new Error(
      'audit-service reads its database url from DATABASE_URL_AUDIT only, and it is not set. ' +
        'DATABASE_URL is deliberately ignored: migration tooling sets it, and it may name the ' +
        'migrator role, which owns schema audit (ADR-053 § 6).',
    );
  }
  const profile = loadProvinceProfile(source);
  return loadEnv(
    auditEnvSchema.transform((env) => ({ ...env, profile })),
    {
      ...source,
      SERVICE_NAME: source.SERVICE_NAME ?? SERVICE_NAME,
      PORT: source.PORT ?? source.PORT_AUDIT ?? DEFAULT_PORT,
      // Never DATABASE_URL_AUDIT_MIGRATOR, and never the generic DATABASE_URL.
      // The migrator owns the schema and may drop it; this process must only
      // ever hold the role that can insert and select. `AppModule` also checks
      // the connected role at startup (PrismaService.assertRuntimeRole).
      DATABASE_URL: source.DATABASE_URL_AUDIT,
      KAFKA_CLIENT_ID: source.KAFKA_CLIENT_ID ?? SERVICE_NAME,
      KAFKA_CONSUMER_GROUP: source.KAFKA_CONSUMER_GROUP ?? DOMAIN_PROJECTOR_CONSUMER,
      CORS_ORIGINS: source.CORS_ORIGINS ?? source.GATEWAY_CORS_ORIGINS ?? '',
    },
    { operationBudgets: auditOperationBudgets, fixedMessages: AUDIT_ENV_MESSAGES },
  );
}

export function corsOrigins(env: AuditEnv): string[] {
  return env.CORS_ORIGINS.split(',')
    .map((origin) => origin.trim())
    .filter((origin) => origin.length > 0);
}

/** The broker list, as the platform's Kafka clients expect it. */
export function brokersOf(env: AuditEnv): string[] {
  return env.KAFKA_BROKERS.split(',')
    .map((broker) => broker.trim())
    .filter((broker) => broker.length > 0);
}
