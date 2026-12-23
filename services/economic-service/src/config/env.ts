import { z } from 'zod';
import { businessLineSchema } from '@rasta/contracts';
import {
  authEnvSchema,
  baseEnvSchema,
  booleanEnv,
  databaseEnvSchema,
  EnvValidationError,
  fixedEnvMessages,
  kafkaEnvSchema,
  loadEnv,
  loadProvinceProfile,
  provinceServices,
  type ProvinceModule,
  type ProvinceProfile,
  outboxPurgeEnvSchema,
  serviceUrlSchema,
} from '@rasta/config';
import { economicOperationBudgets } from './operation-budgets';

/** The fixed texts this schema refuses with; `loadEnv` keeps only these verbatim (#385 r2 F2). */
const { fixed, seal } = fixedEnvMessages();

const GRACE_TOO_SHORT = fixed('must be more than twice ECONOMIC_PAYMENT_PROVIDER_TIMEOUT_MS');
const LEASE_TOO_SHORT = fixed(
  'must exceed ECONOMIC_PAYMENT_PROVIDER_TIMEOUT_MS by at least 5 seconds',
);
const MOCK_LATENCY_OVER_TIMEOUT = fixed(
  'must exceed ECONOMIC_MOCK_PAYMENT_LATENCY_MS while the mock provider is bound',
);
const BACKOFF_MAX_BELOW_BASE = fixed(
  'must not be below ECONOMIC_PAYMENT_RECONCILER_BACKOFF_SECONDS',
);

/**
 * economic-service configuration.
 *
 * Note what is *not* here: no commission rate, no reward conversion rate, no
 * approval threshold. Those are governance decisions and they live in database
 * tables where they can be versioned and audited (ADR-023). An environment
 * variable holding a commission rate would be a hard-coded rate with extra
 * steps.
 */
export const economicEnvSchema = baseEnvSchema
  .merge(databaseEnvSchema)
  .merge(kafkaEnvSchema)
  .merge(outboxPurgeEnvSchema)
  .merge(authEnvSchema)
  .extend({
    CORS_ORIGINS: z.string().prefault(''),

    /**
     * The organization that plays the platform operator role.
     *
     * Escrow, commission revenue, reward expense and the payment clearing
     * account belong to it. It is configuration rather than a constant because
     * the platform must stay organization-agnostic (AGENTS.md A-05): which
     * organization operates the platform is a deployment fact, and encoding
     * "the union" here would be exactly the structural assumption
     * `PROJECT_MEMORY` § 1 forbids.
     */
    ECONOMIC_PLATFORM_ORGANIZATION_ID: z.string().min(1).prefault('ORG-PLATFORM'),

    /**
     * Which payment provider is wired in.
     *
     * `mock` is the only implementation that exists (ADR-024). The variable is
     * here so that adding a real provider is a configuration change plus a new
     * class, and so that the running service can *report* which one it is
     * using — `GET /v1/payment-intents/provider` says so out loud, and the
     * value ends up on every payment intent row.
     *
     * A value other than `mock` is rejected at boot rather than falling back,
     * because a silent fallback to a simulated provider in an environment that
     * expected a real one is the worst possible failure here.
     */
    ECONOMIC_PAYMENT_PROVIDER: z.enum(['mock']).prefault('mock'),

    /**
     * Deterministic simulated latency for the mock provider, in milliseconds.
     *
     * Zero by default so tests are fast. Set it in a demo environment to make
     * the loading states real. It is a fixed delay, never a random one — a
     * random delay makes a test flaky rather than realistic.
     */
    ECONOMIC_MOCK_PAYMENT_LATENCY_MS: z.coerce.number().int().min(0).max(10_000).prefault(0),

    /**
     * How long a refund in flight is left alone before its reconciliation task
     * falls due (ADR-064 step B), in seconds.
     *
     * The task is written when the refund holds its amount, before the
     * provider is asked; the grace keeps the reconciler away from a refund
     * whose provider call is still running. An outcome the request path could
     * not record *without* an answer (`REFUND_UNKNOWN`) waits the same grace,
     * since the provider may still be processing it; a known one is due at
     * once. Step B2 adds the provider call timeout and refuses a grace of less
     * than twice it.
     */
    ECONOMIC_PAYMENT_RECONCILER_GRACE_SECONDS: z.coerce
      .number()
      .int()
      .min(30)
      .max(86_400)
      .prefault(300),

    /**
     * The payment reconciler (ADR-064 step B2): an in-process sweeper over
     * `payment_reconciliation_task`. On by default — a stranded refund keeps
     * its hold until something asks the provider — and safe on every replica
     * (`SKIP LOCKED`, a lease and a fencing token), so no leader election.
     */
    ECONOMIC_PAYMENT_RECONCILER_ENABLED: booleanEnv(true),
    /** How often a sweep runs, in seconds. */
    ECONOMIC_PAYMENT_RECONCILER_INTERVAL_SECONDS: z.coerce
      .number()
      .int()
      .min(5)
      .max(3600)
      .prefault(60),
    /** Tasks claimed per sweep. With the provider timeout, the bound on one sweep. */
    ECONOMIC_PAYMENT_RECONCILER_BATCH_SIZE: z.coerce.number().int().min(1).max(500).prefault(20),
    /** How long a claim holds before another sweeper may take the task back. */
    ECONOMIC_PAYMENT_RECONCILER_LEASE_SECONDS: z.coerce
      .number()
      .int()
      .min(10)
      .max(3600)
      .prefault(120),
    /** Delay after the first unresolved attempt; doubles per attempt up to the maximum. */
    ECONOMIC_PAYMENT_RECONCILER_BACKOFF_SECONDS: z.coerce
      .number()
      .int()
      .min(1)
      .max(86_400)
      .prefault(60),
    ECONOMIC_PAYMENT_RECONCILER_BACKOFF_MAX_SECONDS: z.coerce
      .number()
      .int()
      .min(1)
      .max(86_400)
      .prefault(3600),
    /**
     * After this many unresolved attempts, or this long since the task was
     * opened, it is escalated to a person with `PAYMENT_RECONCILIATION_ESCALATED`.
     * The hold stays: escalation changes who decides, not where the money is.
     */
    ECONOMIC_PAYMENT_RECONCILER_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(100).prefault(12),
    ECONOMIC_PAYMENT_RECONCILER_MAX_AGE_HOURS: z.coerce.number().int().min(1).max(720).prefault(72),

    /**
     * The deadline on the refund-side provider calls — `refund` and
     * `getRefundStatus` — in milliseconds (ADR-064 step B2). A call past it is
     * an unknown outcome, which the reconciler resolves by asking. Top-up
     * calls get none until step C can recover them (Codex on #164, HIGH 1).
     */
    /**
     * Who may requeue, propose, approve or reject the resolution of an
     * escalated payment (ADR-064 § 6, Q-82). Comma-separated, within the
     * platform roles only; `SYSTEM_ADMIN` by default. Governance, so it is
     * configuration and not code (ADR-023).
     */
    ECONOMIC_PAYMENT_RECONCILIATION_RESOLVER_ROLES: z
      .string()
      .prefault('SYSTEM_ADMIN')
      .transform((value) =>
        value
          .split(',')
          .map((role) => role.trim())
          .filter((role) => role.length > 0),
      )
      .pipe(z.array(z.enum(['SYSTEM_ADMIN', 'UNION_ADMIN'])).min(1)),

    /**
     * Four-eyes on an operator resolution (ADR-064 § 6, PM ruling Q-B3): a
     * proposal moves nothing until a second resolver — neither the proposer
     * nor the intent's creator — approves it. On by default; turning it off is
     * refused outside development and test (`loadEconomicEnv`).
     */
    ECONOMIC_PAYMENT_RECONCILIATION_RESOLUTION_FOUR_EYES: booleanEnv(true),

    ECONOMIC_PAYMENT_PROVIDER_TIMEOUT_MS: z.coerce
      .number()
      .int()
      .min(100)
      .max(60_000)
      .prefault(10_000),

    /**
     * Cashback rewards.
     *
     * The product document conditions cashback on a regulatory review
     * ("در صورت امکان و پس از بررسی مقرراتی"), so `RewardType.CASHBACK` sits
     * behind this flag with the default off (docs/24 Q-07, docs/10 § 10.8).
     * With it off, creating or activating a CASHBACK rule is *refused* rather
     * than silently ignored — a rule that exists and does nothing is a control
     * that claims something it does not have.
     */
    ECONOMIC_REWARD_CASHBACK_ENABLED: booleanEnv(false),

    /**
     * Whether the payee's financial administrator may return escrowed funds
     * to the payer (docs/24 Q-62).
     *
     * On by default: returning money one is owed harms nobody but the one who
     * returns it, which is the interim decision recorded in Q-62. Turned off,
     * a refund needs platform scope or the order saga. The payer is never
     * allowed either way, and a disputed transaction always needs platform
     * scope — those are controls (docs/10 § 10.5), not settings.
     */
    ECONOMIC_REFUND_BY_PAYEE_ENABLED: booleanEnv(true),

    /**
     * Whether settling a transaction whose business line has no active
     * commission rule is refused (`422 NO_ACTIVE_RULE`) rather than settled at
     * zero (docs/24 Q-29, decided 2026-10-23).
     *
     * Unset, it is on outside development and test and off in them — what
     * `loadEconomicEnv` resolves it to, reading `NODE_ENV` as given, as the
     * four-eyes opt-out does — so a local stack and the suites settle as they
     * always have unless they turn it on. Turning it off is refused outside
     * development and test: a settlement that silently charges nothing is
     * revenue that is never recorded. The pilot runs on an explicit 0% rule
     * per line (Q-08), so on, nothing is refused that was configured.
     *
     * Every business line is commission-bearing until docs/24 Q-130 says which
     * are not. A transaction its source recorded **without** a line is not
     * refused: no rule can be written for one any more (docs/23 D-057), so it
     * would never settle; it stays `NO_ACTIVE_RULE` at zero, as before, and is
     * counted (`rasta_economic_commission_applications_total{matched="false"}`).
     */
    ECONOMIC_SETTLEMENT_REQUIRE_COMMISSION_RULE: z.preprocess(
      (value) => (value === '' ? undefined : value),
      // Unset stays unset (decided by NODE_ENV below). Not `booleanEnv(false).optional()`:
      // zod 4's optional hands an absent value to a defaulted schema, which answers false.
      z.union([z.undefined(), booleanEnv(false)]),
    ),

    // Only selected owners must be reachable for confirmation (ADR-061 § 4).
    // A verified owner read is independent of subscriptions to legacy topics.
    MARKETPLACE_SERVICE_URL: serviceUrlSchema.refine((value) => !/[?#]/.test(value)).optional(),
    ECONOMIC_PURCHASE_REWARD_MODE: z.enum(['OFF', 'RESERVE', 'POINTS']).optional(),
    MAINTENANCE_SERVICE_URL: serviceUrlSchema.optional(),
    FLEET_SERVICE_URL: serviceUrlSchema.optional(),
    CONTRACT_SERVICE_URL: serviceUrlSchema.optional(),

    /**
     * The business line a contract statement's obligation is recorded under
     * (ADR-045 § 1), or none.
     *
     * Unset by default, and that default is the temporary decision of docs/24
     * Q-130 (D-057), not a guess: only a source that knows its line sends one,
     * and whether a statement is always `CONSTRUCTION` is exactly what Q-130
     * asks. Unset, a statement is priced by the type-only rules for
     * `CONSTRUCTION_STATEMENT` and, with none, recorded `NO_ACTIVE_RULE`. The
     * answer is this setting, not a code change (Q-97 note, CON-003 PR 6b).
     * Read when an obligation is recorded; the line it was recorded under never
     * changes afterwards.
     */
    ECONOMIC_STATEMENT_BUSINESS_LINE: z.preprocess(
      (value) => (value === '' ? undefined : value),
      businessLineSchema.optional(),
    ),

    /** One source read, body included. A timeout is retried, never acted on. */
    ECONOMIC_SOURCE_REQUEST_TIMEOUT_MS: z.coerce.number().int().min(100).max(30_000).prefault(3000),

    /**
     * Where a union administrator's subtree is confirmed (docs/24 Q-136):
     * organization-service, the owner of the hierarchy (A-13), asked as
     * construction-service and contract-service ask it.
     */
    ORGANIZATION_SERVICE_URL: serviceUrlSchema.prefault('http://localhost:3102'),

    /**
     * How long that question may take, body included. It is asked under the
     * transaction's row lock, so it is kept far below the transaction's own
     * timeout (`CONTENTION_TRANSACTION_TIMEOUT_MS`); no answer in time refuses
     * the command with 504 and nothing is written (fail closed).
     */
    ECONOMIC_ORGANIZATION_REQUEST_TIMEOUT_MS: z.coerce
      .number()
      .int()
      .min(100)
      .max(30_000)
      .prefault(3000),

    /** How long a stored idempotency key is honoured (docs/06 § 6.8). */
    ECONOMIC_IDEMPOTENCY_TTL_HOURS: z.coerce.number().int().min(1).max(168).prefault(24),

    /**
     * Whether this instance runs the ledger/wallet reconciliation.
     *
     * docs/10 § 10.3 asks for a daily `LedgerBalanceAuditWorkflow` that
     * recomputes every wallet balance from the ledger and raises a critical
     * alert on any deviation. Temporal is not running on this platform yet
     * (ADR-027, ADR-031), so the audit runs in-process on a timer. It is
     * read-only — it never repairs a balance, because a wallet that disagrees
     * with the ledger is an incident for a human, not a number to quietly
     * correct.
     */
    ECONOMIC_BALANCE_AUDIT_ENABLED: booleanEnv(true),

    /** How often the reconciliation runs, in seconds. */
    ECONOMIC_BALANCE_AUDIT_INTERVAL_SECONDS: z.coerce
      .number()
      .int()
      .min(30)
      .max(86_400)
      .prefault(3600),

    /** How many wallets one reconciliation pass checks. Bounds the query. */
    ECONOMIC_BALANCE_AUDIT_BATCH_SIZE: z.coerce.number().int().min(1).max(5000).prefault(500),
  })
  .superRefine((env, ctx) => {
    // The grace keeps the reconciler off a refund whose provider call is still
    // running: longer than twice the longest call.
    if (
      env.ECONOMIC_PAYMENT_RECONCILER_GRACE_SECONDS * 1000 <=
      2 * env.ECONOMIC_PAYMENT_PROVIDER_TIMEOUT_MS
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['ECONOMIC_PAYMENT_RECONCILER_GRACE_SECONDS'],
        message: GRACE_TOO_SHORT,
      });
    }
    // A claim must outlive the provider question and the write that follows,
    // or another sweeper takes the task back mid-work (the fence still holds,
    // but every such sweep is wasted).
    if (
      env.ECONOMIC_PAYMENT_RECONCILER_LEASE_SECONDS * 1000 <
      env.ECONOMIC_PAYMENT_PROVIDER_TIMEOUT_MS + 5000
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['ECONOMIC_PAYMENT_RECONCILER_LEASE_SECONDS'],
        message: LEASE_TOO_SHORT,
      });
    }
    // The mock's fixed latency must fit inside the deadline, or every mock
    // refund times out (Codex on #164, HIGH 1: the stated configuration was a
    // 500 ms latency under a 100 ms timeout). The mock is the only provider,
    // and it is what development and test run.
    if (
      env.ECONOMIC_PAYMENT_PROVIDER === 'mock' &&
      env.ECONOMIC_PAYMENT_PROVIDER_TIMEOUT_MS <= env.ECONOMIC_MOCK_PAYMENT_LATENCY_MS
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['ECONOMIC_PAYMENT_PROVIDER_TIMEOUT_MS'],
        message: MOCK_LATENCY_OVER_TIMEOUT,
      });
    }
    if (
      env.ECONOMIC_PAYMENT_RECONCILER_BACKOFF_MAX_SECONDS <
      env.ECONOMIC_PAYMENT_RECONCILER_BACKOFF_SECONDS
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['ECONOMIC_PAYMENT_RECONCILER_BACKOFF_MAX_SECONDS'],
        message: BACKOFF_MAX_BELOW_BASE,
      });
    }
  });

export const ECONOMIC_ENV_MESSAGES = seal();

/** The settings as the schema parses them, before `loadEconomicEnv` resolves the defaults it alone can. */
export type EconomicEnvInput = z.infer<typeof economicEnvSchema>;

/** The profile is validated once by loadProvinceProfile, outside the scalar settings schema. */
type ResolvedEconomicSettings = {
  readonly RASTA_PROVINCE_PROFILE: ProvinceProfile;
  /** Resolved: never unset once loaded (`settlementRequiresCommissionRule`). */
  ECONOMIC_SETTLEMENT_REQUIRE_COMMISSION_RULE: boolean;
};

export type EconomicEnv = Omit<EconomicEnvInput, keyof ResolvedEconomicSettings> &
  ResolvedEconomicSettings;

/** HTTP and background work share the selection validated at startup. */
export function moduleSelected(profile: ProvinceProfile, moduleName: ProvinceModule): boolean {
  return profile.modules.includes(moduleName);
}

export function loadEconomicEnv(source: NodeJS.ProcessEnv = process.env): EconomicEnv {
  const profile = loadProvinceProfile(source);
  const services = provinceServices(profile);
  // Excluded owners leave no key in the deployment snapshot. A selected
  // owner must supply a valid URL before any consumer can start (ADR-061).
  const settings = { ...source };
  if (!moduleSelected(profile, 'parts') || !moduleSelected(profile, 'rewards')) {
    delete settings.MARKETPLACE_SERVICE_URL;
    delete settings.ECONOMIC_PURCHASE_REWARD_MODE;
  } else if (
    settings.ECONOMIC_PURCHASE_REWARD_MODE &&
    settings.ECONOMIC_PURCHASE_REWARD_MODE !== 'OFF'
  ) {
    // Refuse to boot an enabled worker without its authenticated owner.
    settings.MARKETPLACE_SERVICE_URL ??= '';
  }
  for (const [owner, key] of [
    ['maintenance', 'MAINTENANCE_SERVICE_URL'],
    ['fleet', 'FLEET_SERVICE_URL'],
    ['contract', 'CONTRACT_SERVICE_URL'],
  ] as const) {
    if (services.has(owner)) settings[key] ??= '';
    else delete settings[key];
  }
  const env = loadEnv(
    economicEnvSchema,
    {
      ...settings,
      SERVICE_NAME: source.SERVICE_NAME ?? 'economic-service',
      PORT: source.PORT ?? source.PORT_ECONOMIC ?? '3112',
      DATABASE_URL: source.DATABASE_URL ?? source.DATABASE_URL_ECONOMIC,
      KAFKA_CLIENT_ID: source.KAFKA_CLIENT_ID ?? 'economic-service',
      KAFKA_CONSUMER_GROUP: source.KAFKA_CONSUMER_GROUP ?? 'economic-service.main',
      CORS_ORIGINS: source.CORS_ORIGINS ?? source.GATEWAY_CORS_ORIGINS ?? '',
    },
    { operationBudgets: economicOperationBudgets, fixedMessages: ECONOMIC_ENV_MESSAGES },
  );
  assertFourEyesOptOut(source, env);
  return {
    ...env,
    RASTA_PROVINCE_PROFILE: profile,
    ECONOMIC_SETTLEMENT_REQUIRE_COMMISSION_RULE: settlementRequiresCommissionRule(source, env),
  };
}

/** Where nobody's money is real, read from `NODE_ENV` as given (`assertFourEyesOptOut`). */
function isDevelopmentOrTest(source: NodeJS.ProcessEnv): boolean {
  return source.NODE_ENV === 'development' || source.NODE_ENV === 'test';
}

/**
 * Four-eyes may be off only where nobody's money is real: development and
 * test (PM ruling Q-B3). Read from `NODE_ENV` as given, as the Kafka plaintext
 * opt-out is: the schema would default an unset one to `development`, and an
 * operator who forgot it must not lose the second pair of eyes by accident.
 */
function assertFourEyesOptOut(source: NodeJS.ProcessEnv, env: EconomicEnvInput): void {
  if (env.ECONOMIC_PAYMENT_RECONCILIATION_RESOLUTION_FOUR_EYES) return;
  if (isDevelopmentOrTest(source)) return;
  throw new EnvValidationError([
    {
      path: 'ECONOMIC_PAYMENT_RECONCILIATION_RESOLUTION_FOUR_EYES',
      message: 'may be false only when NODE_ENV is development or test',
    },
  ]);
}

/**
 * Whether a settlement with no active commission rule for its line is refused
 * (docs/24 Q-29). Unset: on, except in development and test. Off is refused
 * anywhere else — the boot guard of the four-eyes opt-out, for the same
 * reason: an unset or mistyped `NODE_ENV` must not switch a control off.
 */
function settlementRequiresCommissionRule(
  source: NodeJS.ProcessEnv,
  env: EconomicEnvInput,
): boolean {
  const configured = env.ECONOMIC_SETTLEMENT_REQUIRE_COMMISSION_RULE;
  if (configured === undefined) return !isDevelopmentOrTest(source);
  if (configured || isDevelopmentOrTest(source)) return configured;
  throw new EnvValidationError([
    {
      path: 'ECONOMIC_SETTLEMENT_REQUIRE_COMMISSION_RULE',
      message: 'may be false only when NODE_ENV is development or test',
    },
  ]);
}

export function corsOrigins(env: EconomicEnv): string[] {
  return env.CORS_ORIGINS.split(',')
    .map((origin) => origin.trim())
    .filter((origin) => origin.length > 0);
}

export const SERVICE_NAME = 'economic-service';

/** Everything this service publishes goes to one topic (docs/04 § 4.1). */
export const ECONOMIC_TOPIC = 'rasta.economic.v1';

/** Where a message this service cannot process is parked (docs/07 § 7.9). */
export const ECONOMIC_DLQ_TOPIC = 'rasta.economic.v1.dlq';
