import { EnvValidationError, envEnumProbes } from '@rasta/config';
import { corsOrigins, economicEnvSchema, loadEconomicEnv, moduleSelected } from './env';
import { ECONOMIC_TEST_SOURCE as base, provinceJson, TEST_PROVINCE } from '../../test/province';
import { economicOperationBudgets } from './operation-budgets';
import { withUtcSession } from '@rasta/config';

/**
 * The configuration this service refuses to start without — and the values it
 * deliberately does **not** offer a default for.
 *
 * The absent defaults are the point. There is no commission rate here, no
 * reward conversion rate and no approval threshold: those are governance
 * decisions that live in database tables where they can be versioned and
 * audited (ADR-023). An environment variable holding a commission rate would
 * be a hard-coded rate with extra steps.
 */
describe('loadEconomicEnv', () => {
  it('exposes a single immutable deployment selection from the supplied source', () => {
    const { RASTA_PROVINCE_PROFILE: profile } = loadEconomicEnv(base);
    expect(profile).toEqual(JSON.parse(TEST_PROVINCE));
    expect(Object.isFrozen(profile)).toBe(true);
    expect(Object.isFrozen(profile.modules)).toBe(true);
  });

  it('checks each module against the supplied deployment profile', () => {
    const { RASTA_PROVINCE_PROFILE: profile } = loadEconomicEnv({
      ...base,
      RASTA_PROVINCE_PROFILE: provinceJson('parts'),
    });
    expect(moduleSelected(profile, 'parts')).toBe(true);
    expect(moduleSelected(profile, 'rfq')).toBe(false);
  });

  it.each([undefined, 'private-sentinel', '{"provinceId":"test","modules":["rfq"]}'])(
    'rejects a missing, malformed or incomplete deployment profile at startup (case %#)',
    (profile) => {
      const load = (): unknown => loadEconomicEnv({ ...base, RASTA_PROVINCE_PROFILE: profile });
      expect(load).toThrow(EnvValidationError);
      expect(load).not.toThrow(/private-sentinel/);
    },
  );

  it('fills in this service’s own identity and port', () => {
    const env = loadEconomicEnv(base);

    expect(env.SERVICE_NAME).toBe('economic-service');
    expect(env.PORT).toBe(3112);
    expect(env.KAFKA_CLIENT_ID).toBe('economic-service');
  });

  it('takes the database and port from the per-service variables the root .env names', () => {
    // The repository-root `.env` names every database explicitly, so one file
    // can describe the whole platform without any service being able to open
    // another's by accident (ADR-005).
    const env = loadEconomicEnv({
      ...base,
      DATABASE_URL: undefined,
      DATABASE_URL_ECONOMIC: 'postgresql://u:p@localhost:5432/rasta_economic',
      PORT_ECONOMIC: '4112',
    } as NodeJS.ProcessEnv);

    expect(env.DATABASE_URL).toBe(withUtcSession('postgresql://u:p@localhost:5432/rasta_economic'));
    expect(env.PORT).toBe(4112);
  });

  it('ignores excluded owners even when rewards and legacy service URLs are present', () => {
    for (const name of [
      'MAINTENANCE_SERVICE_URL',
      'FLEET_SERVICE_URL',
      'CONTRACT_SERVICE_URL',
    ] as const) {
      for (const url of [undefined, 'invalid', base[name]]) {
        expect(loadEconomicEnv({ ...base, [name]: url })).not.toHaveProperty(name);
      }
    }
    expect(loadEconomicEnv(base).ECONOMIC_SOURCE_REQUEST_TIMEOUT_MS).toBe(3000);
  });

  it.each(['99', '30001', '100.5'])(
    'rejects invalid source timeout %s even with no owners',
    (ms) => {
      expect(() => loadEconomicEnv({ ...base, ECONOMIC_SOURCE_REQUEST_TIMEOUT_MS: ms })).toThrow(
        EnvValidationError,
      );
    },
  );

  it('boots without excluded sources and ignores legacy URLs while retaining auth checks', () => {
    const legacy = {
      MAINTENANCE_SERVICE_URL: 'https://maintenance.invalid',
      FLEET_SERVICE_URL: 'https://fleet.invalid',
      CONTRACT_SERVICE_URL: 'https://contract.invalid',
    };
    const env = loadEconomicEnv(base);
    for (const name of Object.keys(legacy)) expect(env).not.toHaveProperty(name);
    expect(loadEconomicEnv({ ...base, ...legacy })).toEqual(env);
    expect(() => loadEconomicEnv({ ...base, INTERNAL_TOKEN_SECRET: undefined })).toThrow(
      EnvValidationError,
    );
  });

  it('records a statement under no business line unless one is configured (Q-130), and only a declared one', () => {
    // docs/24 Q-130 asks whether a statement is always CONSTRUCTION; until it
    // is answered no line is sent (D-057), and the answer is this setting.
    expect(loadEconomicEnv(base).ECONOMIC_STATEMENT_BUSINESS_LINE).toBeUndefined();
    expect(
      loadEconomicEnv({ ...base, ECONOMIC_STATEMENT_BUSINESS_LINE: '' })
        .ECONOMIC_STATEMENT_BUSINESS_LINE,
    ).toBeUndefined();
    expect(
      loadEconomicEnv({ ...base, ECONOMIC_STATEMENT_BUSINESS_LINE: 'CONSTRUCTION' })
        .ECONOMIC_STATEMENT_BUSINESS_LINE,
    ).toBe('CONSTRUCTION');
    expect(() =>
      loadEconomicEnv({ ...base, ECONOMIC_STATEMENT_BUSINESS_LINE: 'ROADWORKS' }),
    ).toThrow(EnvValidationError);
  });

  it('defaults the platform operator organization rather than naming one', () => {
    // Which organization operates the platform is a deployment fact. Encoding
    // "the union" here would be exactly the structural assumption AGENTS.md
    // A-05 forbids.
    expect(loadEconomicEnv(base).ECONOMIC_PLATFORM_ORGANIZATION_ID).toBe('ORG-PLATFORM');
    expect(
      loadEconomicEnv({ ...base, ECONOMIC_PLATFORM_ORGANIZATION_ID: 'ORG-OPERATOR' })
        .ECONOMIC_PLATFORM_ORGANIZATION_ID,
    ).toBe('ORG-OPERATOR');
  });

  it('refuses a payment provider it does not have, rather than falling back to the simulation', () => {
    // A silent fallback to a simulated provider in an environment that
    // expected a real one is the worst failure available here (ADR-024).
    expect(loadEconomicEnv(base).ECONOMIC_PAYMENT_PROVIDER).toBe('mock');
    expect(() => loadEconomicEnv({ ...base, ECONOMIC_PAYMENT_PROVIDER: 'zarinpal' })).toThrow(
      EnvValidationError,
    );
  });

  it('keeps cashback off until the regulatory review answers', () => {
    // docs/24 Q-07: the product document conditions cashback on a review, so
    // the flag defaults off and only a deliberate value opens it.
    //
    // This once asserted that "yes" left it off — an artefact of the
    // hand-rolled `value === 'true'` transform, not a product rule. Q-07
    // governs the default, not the spelling. Under `booleanEnv` an operator
    // who writes "yes" has deliberately opened it, and — the part that
    // actually protects the review — a value that is *not* a boolean no
    // longer reads as a quiet `false`: it stops the service (D-020).
    expect(loadEconomicEnv(base).ECONOMIC_REWARD_CASHBACK_ENABLED).toBe(false);
    expect(() => loadEconomicEnv({ ...base, ECONOMIC_REWARD_CASHBACK_ENABLED: 'ture' })).toThrow(
      EnvValidationError,
    );
    expect(
      loadEconomicEnv({ ...base, ECONOMIC_REWARD_CASHBACK_ENABLED: 'true' })
        .ECONOMIC_REWARD_CASHBACK_ENABLED,
    ).toBe(true);
  });

  it('keeps the reconciliation on unless it is switched off explicitly', () => {
    // Opt-out rather than opt-in: a deployment that forgot the variable should
    // still be checking its wallets against its ledger.
    expect(loadEconomicEnv(base).ECONOMIC_BALANCE_AUDIT_ENABLED).toBe(true);
    expect(
      loadEconomicEnv({ ...base, ECONOMIC_BALANCE_AUDIT_ENABLED: 'false' })
        .ECONOMIC_BALANCE_AUDIT_ENABLED,
    ).toBe(false);
  });

  it('refuses a reconciliation interval or idempotency window outside its bounds', () => {
    expect(() =>
      loadEconomicEnv({ ...base, ECONOMIC_BALANCE_AUDIT_INTERVAL_SECONDS: '5' }),
    ).toThrow(EnvValidationError);
    // A stored key honoured for longer than a week stops being a retry window
    // and starts being a cache of financial responses (docs/06 § 6.8).
    expect(() => loadEconomicEnv({ ...base, ECONOMIC_IDEMPOTENCY_TTL_HOURS: '999' })).toThrow(
      EnvValidationError,
    );
  });

  it('gives a refund in flight a bounded grace before its reconciliation task is due', () => {
    // ADR-064 step B1: long enough to stay clear of a provider call still
    // running, short enough that a stranded refund is looked at the same day.
    expect(loadEconomicEnv(base).ECONOMIC_PAYMENT_RECONCILER_GRACE_SECONDS).toBe(300);
    expect(
      loadEconomicEnv({ ...base, ECONOMIC_PAYMENT_RECONCILER_GRACE_SECONDS: '600' })
        .ECONOMIC_PAYMENT_RECONCILER_GRACE_SECONDS,
    ).toBe(600);
    for (const value of ['0', '29', '86401', '1.5']) {
      expect(() =>
        loadEconomicEnv({ ...base, ECONOMIC_PAYMENT_RECONCILER_GRACE_SECONDS: value }),
      ).toThrow(EnvValidationError);
    }
  });

  it('runs the payment reconciler unless it is switched off, with bounded defaults', () => {
    const env = loadEconomicEnv(base);
    expect(env).toMatchObject({
      ECONOMIC_PAYMENT_RECONCILER_ENABLED: true,
      ECONOMIC_PAYMENT_RECONCILER_INTERVAL_SECONDS: 60,
      ECONOMIC_PAYMENT_RECONCILER_BATCH_SIZE: 20,
      ECONOMIC_PAYMENT_RECONCILER_LEASE_SECONDS: 120,
      ECONOMIC_PAYMENT_RECONCILER_BACKOFF_SECONDS: 60,
      ECONOMIC_PAYMENT_RECONCILER_BACKOFF_MAX_SECONDS: 3600,
      ECONOMIC_PAYMENT_RECONCILER_MAX_ATTEMPTS: 12,
      ECONOMIC_PAYMENT_RECONCILER_MAX_AGE_HOURS: 72,
      ECONOMIC_PAYMENT_PROVIDER_TIMEOUT_MS: 10_000,
    });
    expect(
      loadEconomicEnv({ ...base, ECONOMIC_PAYMENT_RECONCILER_ENABLED: 'false' })
        .ECONOMIC_PAYMENT_RECONCILER_ENABLED,
    ).toBe(false);
  });

  it('refuses a grace that a provider call could outlast', () => {
    // The grace keeps the reconciler off a refund whose call is still running:
    // it must be more than twice the longest call (ADR-064 step B2).
    expect(() =>
      loadEconomicEnv({
        ...base,
        ECONOMIC_PAYMENT_RECONCILER_GRACE_SECONDS: '30',
        ECONOMIC_PAYMENT_PROVIDER_TIMEOUT_MS: '15000',
      }),
    ).toThrow(/ECONOMIC_PAYMENT_RECONCILER_GRACE_SECONDS/);
    expect(
      loadEconomicEnv({
        ...base,
        ECONOMIC_PAYMENT_RECONCILER_GRACE_SECONDS: '31',
        ECONOMIC_PAYMENT_PROVIDER_TIMEOUT_MS: '15000',
      }).ECONOMIC_PAYMENT_RECONCILER_GRACE_SECONDS,
    ).toBe(31);
  });

  it('refuses a provider timeout the mock’s own latency would exceed (Codex on #164, HIGH 1)', () => {
    // The stated configuration: every mock call would time out.
    expect(() =>
      loadEconomicEnv({
        ...base,
        NODE_ENV: 'test',
        ECONOMIC_MOCK_PAYMENT_LATENCY_MS: '500',
        ECONOMIC_PAYMENT_PROVIDER_TIMEOUT_MS: '100',
      }),
    ).toThrow(/ECONOMIC_PAYMENT_PROVIDER_TIMEOUT_MS/);
    expect(() =>
      loadEconomicEnv({
        ...base,
        NODE_ENV: 'development',
        ECONOMIC_MOCK_PAYMENT_LATENCY_MS: '500',
        ECONOMIC_PAYMENT_PROVIDER_TIMEOUT_MS: '500',
      }),
    ).toThrow(/ECONOMIC_PAYMENT_PROVIDER_TIMEOUT_MS/);
    expect(
      loadEconomicEnv({
        ...base,
        NODE_ENV: 'test',
        ECONOMIC_MOCK_PAYMENT_LATENCY_MS: '500',
        ECONOMIC_PAYMENT_PROVIDER_TIMEOUT_MS: '600',
      }).ECONOMIC_PAYMENT_PROVIDER_TIMEOUT_MS,
    ).toBe(600);
  });

  it('refuses a lease a provider call and its write could outlast', () => {
    expect(() =>
      loadEconomicEnv({
        ...base,
        ECONOMIC_PAYMENT_RECONCILER_LEASE_SECONDS: '19',
        ECONOMIC_PAYMENT_PROVIDER_TIMEOUT_MS: '15000',
      }),
    ).toThrow(/ECONOMIC_PAYMENT_RECONCILER_LEASE_SECONDS/);
  });

  it('refuses a backoff ceiling below its base, and out-of-range knobs', () => {
    expect(() =>
      loadEconomicEnv({
        ...base,
        ECONOMIC_PAYMENT_RECONCILER_BACKOFF_SECONDS: '600',
        ECONOMIC_PAYMENT_RECONCILER_BACKOFF_MAX_SECONDS: '60',
      }),
    ).toThrow(/ECONOMIC_PAYMENT_RECONCILER_BACKOFF_MAX_SECONDS/);
    for (const [name, value] of [
      ['ECONOMIC_PAYMENT_RECONCILER_BATCH_SIZE', '0'],
      ['ECONOMIC_PAYMENT_RECONCILER_MAX_ATTEMPTS', '0'],
      ['ECONOMIC_PAYMENT_RECONCILER_MAX_AGE_HOURS', '10000'],
      ['ECONOMIC_PAYMENT_PROVIDER_TIMEOUT_MS', '50'],
    ] as const) {
      expect(() => loadEconomicEnv({ ...base, [name]: value })).toThrow(EnvValidationError);
    }
  });

  it('lets only SYSTEM_ADMIN resolve an escalated payment by default (Q-82)', () => {
    expect(loadEconomicEnv(base).ECONOMIC_PAYMENT_RECONCILIATION_RESOLVER_ROLES).toEqual([
      'SYSTEM_ADMIN',
    ]);
    expect(
      loadEconomicEnv({
        ...base,
        ECONOMIC_PAYMENT_RECONCILIATION_RESOLVER_ROLES: 'SYSTEM_ADMIN, UNION_ADMIN',
      }).ECONOMIC_PAYMENT_RECONCILIATION_RESOLVER_ROLES,
    ).toEqual(['SYSTEM_ADMIN', 'UNION_ADMIN']);
    // Configuration may narrow or widen within the platform roles, never past them.
    for (const value of ['', 'ORGANIZATION_ADMIN', 'SYSTEM_ADMIN,AUDITOR']) {
      expect(() =>
        loadEconomicEnv({ ...base, ECONOMIC_PAYMENT_RECONCILIATION_RESOLVER_ROLES: value }),
      ).toThrow(EnvValidationError);
    }
  });

  it('keeps four-eyes on, and refuses to turn it off outside development and test (Q-B3)', () => {
    expect(loadEconomicEnv(base).ECONOMIC_PAYMENT_RECONCILIATION_RESOLUTION_FOUR_EYES).toBe(true);
    for (const NODE_ENV of ['development', 'test']) {
      expect(
        loadEconomicEnv({
          ...base,
          NODE_ENV,
          ECONOMIC_PAYMENT_RECONCILIATION_RESOLUTION_FOUR_EYES: 'false',
        }).ECONOMIC_PAYMENT_RECONCILIATION_RESOLUTION_FOUR_EYES,
      ).toBe(false);
    }
    // An unset NODE_ENV is not development: the refusal reads it as given.
    for (const NODE_ENV of ['staging', 'production', undefined]) {
      expect(() =>
        loadEconomicEnv({
          ...base,
          NODE_ENV,
          ECONOMIC_PAYMENT_RECONCILIATION_RESOLUTION_FOUR_EYES: 'false',
        }),
      ).toThrow(/ECONOMIC_PAYMENT_RECONCILIATION_RESOLUTION_FOUR_EYES/);
    }
  });

  it('fails a settlement without a rule closed by default outside development and test, and refuses to turn that off there (Q-29)', () => {
    const required = (env: NodeJS.ProcessEnv) =>
      loadEconomicEnv({ ...base, ...env }).ECONOMIC_SETTLEMENT_REQUIRE_COMMISSION_RULE;

    // Unset: on, unless NODE_ENV — as given — is development or test.
    for (const NODE_ENV of ['staging', 'production', undefined]) {
      expect(required({ NODE_ENV })).toBe(true);
      expect(required({ NODE_ENV, ECONOMIC_SETTLEMENT_REQUIRE_COMMISSION_RULE: '' })).toBe(true);
      expect(required({ NODE_ENV, ECONOMIC_SETTLEMENT_REQUIRE_COMMISSION_RULE: 'true' })).toBe(
        true,
      );
    }
    for (const NODE_ENV of ['development', 'test']) {
      expect(required({ NODE_ENV })).toBe(false);
      expect(required({ NODE_ENV, ECONOMIC_SETTLEMENT_REQUIRE_COMMISSION_RULE: '' })).toBe(false);
      // Turned on explicitly, it is on there too.
      expect(required({ NODE_ENV, ECONOMIC_SETTLEMENT_REQUIRE_COMMISSION_RULE: 'true' })).toBe(
        true,
      );
      expect(required({ NODE_ENV, ECONOMIC_SETTLEMENT_REQUIRE_COMMISSION_RULE: 'false' })).toBe(
        false,
      );
    }

    // Off is refused at boot anywhere else, an unset NODE_ENV included.
    for (const NODE_ENV of ['staging', 'production', undefined]) {
      expect(() =>
        loadEconomicEnv({
          ...base,
          NODE_ENV,
          ECONOMIC_SETTLEMENT_REQUIRE_COMMISSION_RULE: 'false',
        }),
      ).toThrow(/ECONOMIC_SETTLEMENT_REQUIRE_COMMISSION_RULE/);
    }
    // Not a boolean is refused everywhere, rather than read as either.
    expect(() =>
      loadEconomicEnv({
        ...base,
        NODE_ENV: 'test',
        ECONOMIC_SETTLEMENT_REQUIRE_COMMISSION_RULE: 'maybe',
      }),
    ).toThrow(EnvValidationError);
  });

  it('refuses to start without the identity provider or the internal secret', () => {
    // Validated once, at startup, and loudly: a service that boots without
    // these discovers it on the first request, which turns a deployment error
    // into a production incident.
    expect(() => loadEconomicEnv({ ...base, OIDC_ISSUER_URL: undefined })).toThrow(
      EnvValidationError,
    );
    expect(() => loadEconomicEnv({ ...base, INTERNAL_TOKEN_SECRET: 'too-short' })).toThrow(
      EnvValidationError,
    );
  });

  it('refuses a database URL that is not one', () => {
    // `z.string().url()` accepts `localhost:5432` — the WHATWG parser reads
    // `localhost:` as a scheme — so a typo would pass validation and fail at
    // connection time instead.
    expect(() => loadEconomicEnv({ ...base, DATABASE_URL: 'localhost:5432' })).toThrow(
      EnvValidationError,
    );
  });
});

describe('corsOrigins', () => {
  const env = (value: string) => ({ CORS_ORIGINS: value }) as ReturnType<typeof loadEconomicEnv>;

  it('splits, trims and drops the empties', () => {
    expect(corsOrigins(env('http://a.test, http://b.test ,'))).toEqual([
      'http://a.test',
      'http://b.test',
    ]);
  });

  it('returns nothing for an unset value, which leaves CORS closed', () => {
    expect(corsOrigins(env(''))).toEqual([]);
  });
});

/**
 * The two boolean flags this service owns (D-020).
 *
 * Neither was a `z.coerce.boolean()`. They were hand-rolled transforms —
 * `value === 'true'` and `value !== 'false'` — which is the same defect at one
 * remove: each accepted exactly one spelling and silently guessed at
 * everything else. `ECONOMIC_BALANCE_AUDIT_ENABLED=0` left the reconciliation
 * running; `ECONOMIC_REWARD_CASHBACK_ENABLED=1` left cashback refused. A typo
 * in either was never an error, just a quiet decision nobody made.
 *
 * Both now read through `booleanEnv`, the platform's single boolean
 * environment parser, so the accepted spellings are the same everywhere and
 * anything else stops the service at boot.
 */
describe('ECONOMIC_REWARD_CASHBACK_ENABLED', () => {
  const load = (value?: string) =>
    loadEconomicEnv({
      ...base,
      ...(value === undefined ? {} : { ECONOMIC_REWARD_CASHBACK_ENABLED: value }),
    } as NodeJS.ProcessEnv);

  it('defaults to false — cashback stays behind its regulatory review', () => {
    // ADR-033 and docs/24 Q-07: the product document conditions cashback on a
    // regulatory review, so the default is off and creating a CASHBACK rule is
    // refused rather than silently ignored.
    expect(load().ECONOMIC_REWARD_CASHBACK_ENABLED).toBe(false);
  });

  it('reads "false" as false', () => {
    expect(load('false').ECONOMIC_REWARD_CASHBACK_ENABLED).toBe(false);
  });

  it('reads "true" as true', () => {
    expect(load('true').ECONOMIC_REWARD_CASHBACK_ENABLED).toBe(true);
  });

  it.each(['TRUE', 'True', '1', 'yes', 'on', ' true '])(
    'reads %p as true — the old `value === "true"` read every one of these as false',
    (value) => {
      expect(load(value).ECONOMIC_REWARD_CASHBACK_ENABLED).toBe(true);
    },
  );

  it.each(['maybe', 'cashback', '2'])('refuses %p rather than guessing', (value) => {
    expect(() => load(value)).toThrow(EnvValidationError);
  });
});

describe('ECONOMIC_BALANCE_AUDIT_ENABLED', () => {
  const load = (value?: string) =>
    loadEconomicEnv({
      ...base,
      ...(value === undefined ? {} : { ECONOMIC_BALANCE_AUDIT_ENABLED: value }),
    } as NodeJS.ProcessEnv);

  it('defaults to true — the ledger/wallet reconciliation runs unless told not to', () => {
    expect(load().ECONOMIC_BALANCE_AUDIT_ENABLED).toBe(true);
  });

  it('reads "true" as true', () => {
    expect(load('true').ECONOMIC_BALANCE_AUDIT_ENABLED).toBe(true);
  });

  it('reads "false" as false', () => {
    expect(load('false').ECONOMIC_BALANCE_AUDIT_ENABLED).toBe(false);
  });

  it.each(['FALSE', 'False', '0', 'no', 'off', ' false '])(
    'reads %p as false — the old `value !== "false"` read every one of these as true',
    (value) => {
      expect(load(value).ECONOMIC_BALANCE_AUDIT_ENABLED).toBe(false);
    },
  );

  it.each(['maybe', 'audit', '2'])('refuses %p rather than guessing', (value) => {
    expect(() => load(value)).toThrow(EnvValidationError);
  });
});

/**
 * #268 r4: DATABASE_STATEMENT_TIMEOUT_MS is opt-in, and when set it must be
 * above every operation budget — so it can never cut the 60 s contention
 * budget a settlement's FOR UPDATE queue is allowed.
 */
describe('DATABASE_STATEMENT_TIMEOUT_MS against the operation budgets', () => {
  const at = (statementTimeoutMs: string) => () =>
    loadEconomicEnv({ ...base, DATABASE_STATEMENT_TIMEOUT_MS: statementTimeoutMs });

  it('unset, applies no statement timeout', () => {
    const env = loadEconomicEnv(base);
    expect(env.DATABASE_STATEMENT_TIMEOUT_MS).toBeUndefined();
    expect(env.DATABASE_URL).not.toContain('statement_timeout');
  });

  it('declares every budget, at the defaults', () => {
    expect(
      economicOperationBudgets(loadEconomicEnv(base)).map((b) => [b.name, b.budgetMs]),
    ).toEqual([
      ['CLAIM_WAIT_MS', 7000],
      ['CONTENTION_TRANSACTION_TIMEOUT_MS', 60_000],
      ['AUDIT_TX_TIMEOUT_MS', 120_000],
      ['OUTBOX_CLAIM_LEASE_SECONDS', 12_500],
    ]);
  });

  it('refuses the old 15 s default: it would cut the contention budget', () => {
    expect(at('15000')).toThrow(/not above CONTENTION_TRANSACTION_TIMEOUT_MS, 60000 ms/);
  });

  it('set, must be above the largest: a balance-audit page, 120 s; the bound is exact', () => {
    expect(at('120000')).toThrow(
      /DATABASE_STATEMENT_TIMEOUT_MS: \(120000 ms\) is not above AUDIT_TX_TIMEOUT_MS, 120000 ms/,
    );
    expect(at('120001')).not.toThrow();
  });
});

/**
 * Refusals never carry the value written (S-09, #385 r2 F2): every enum setting, found by
 * walking the schema rather than listed, set to each of two sentinels, is refused alike, with
 * neither in the issues, the error's message or its stack (what the startup log prints).
 */
describe('enum settings are refused without the value written (#385 r2 F2)', () => {
  const SENTINELS = ['private-sentinel-79', 'JZ97-another-secret'] as const;
  const probes = envEnumProbes(
    economicEnvSchema,
    (source) => loadEconomicEnv(source),
    base,
    SENTINELS,
  );

  it('are found by walking the schema, the ones the r2 review named among them', () => {
    expect(probes.map((probe) => probe.name)).toEqual(
      expect.arrayContaining([
        'NODE_ENV',
        'LOG_LEVEL',
        'KAFKA_SASL_MECHANISM',
        'ECONOMIC_PAYMENT_PROVIDER',
        'ECONOMIC_PAYMENT_RECONCILIATION_RESOLVER_ROLES',
        'ECONOMIC_STATEMENT_BUSINESS_LINE',
      ]),
    );
  });

  it.each(probes.map((probe) => [probe.name, probe] as const))('%s', (name, probe) => {
    expect(probe.codes).toContain('invalid_enum_value');
    const [a, b] = probe.refusals;
    expect(a).toEqual(b);
    for (const sentinel of SENTINELS) expect(JSON.stringify(a)).not.toContain(sentinel);
    expect(a.issues.some((issue) => issue.path === name || issue.path.startsWith(`${name}.`))).toBe(
      true,
    );
  });
});
