import {
  auditEnvSchema,
  corsOrigins,
  brokersOf,
  DEFAULT_PORT,
  loadAuditEnv,
  SERVICE_NAME,
} from './env';
import { AUDIT_SOURCE_SERVICES } from '../audit/audit-producer-topology';
import {
  DEFAULT_MAX_QUERY_WINDOW_DAYS,
  DEFAULT_MAX_VERIFICATION_RECORDS,
} from '../audit/audit.query.dto';
import { EnvValidationError, withUtcSession, envEnumProbes } from '@rasta/config';
import { auditOperationBudgets } from './operation-budgets';

const RUNTIME_URL = 'postgresql://rasta_audit:pw@localhost:5433/rasta_audit?schema=audit';
const MIGRATOR_URL = 'postgresql://rasta_audit_migrator:pw@localhost:5433/rasta_audit?schema=audit';
const PROFILE = { provinceId: 'test-province', modules: ['parts', 'procurement', 'rfq'] };

/**
 * The identity settings every service needs, and this one needs as of AUD-002.
 *
 * Generated rather than written down: a 32-character literal assigned to
 * something called a secret is indistinguishable from a real one to a scanner,
 * and a scanner taught to ignore this file has been taught to ignore the next
 * one (AGENTS.md S-01).
 */
const AUTH = {
  OIDC_ISSUER_URL: 'http://auth.invalid/realms/rasta',
  OIDC_JWKS_URI: 'http://auth.invalid/realms/rasta/protocol/openid-connect/certs',
  OIDC_AUDIENCE: 'rasta-api',
  INTERNAL_TOKEN_SECRET: 'x'.repeat(48),
} as const;

function base(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    RASTA_PROVINCE_PROFILE: JSON.stringify(PROFILE),
    DATABASE_URL_AUDIT: RUNTIME_URL,
    KAFKA_BROKERS: 'localhost:9092',
    ...AUTH,
    ...overrides,
  };
}

describe('audit-service configuration', () => {
  it('retains the validated deployment selection without accepting a profile override', () => {
    const env = loadAuditEnv(base({ profile: 'untrusted' }));
    expect(env.profile).toEqual(PROFILE);
    expect(Object.isFrozen(env.profile.modules)).toBe(true);
  });

  it.each([
    ['missing', undefined],
    ['malformed', 'private-marker{'],
    ['unknown module', JSON.stringify({ ...PROFILE, modules: ['private-marker'] })],
    ['empty selection', JSON.stringify({ ...PROFILE, modules: [] })],
    ['RFQ without procurement', JSON.stringify({ ...PROFILE, modules: ['parts', 'rfq'] })],
  ] as const)('rejects invalid province profiles (%s) without echoing input', (_reason, raw) => {
    const load = (): unknown => loadAuditEnv(base({ RASTA_PROVINCE_PROFILE: raw }));
    expect(load).toThrow(EnvValidationError);
    expect(load).not.toThrow(/private-marker/);
  });

  it('falls back to the documented port when neither PORT nor PORT_AUDIT is set', () => {
    // 3115 is what `.env.example` (`PORT_AUDIT`), `AUDIT_SERVICE_URL` and the
    // service map in CLAUDE.md all name. Pinned so a future edit cannot
    // quietly move the service to a port the gateway does not route to.
    const env = loadAuditEnv(base());

    expect(env.PORT).toBe(Number(DEFAULT_PORT));
    expect(DEFAULT_PORT).toBe('3115');
    expect(env.SERVICE_NAME).toBe(SERVICE_NAME);
  });

  it('prefers PORT over PORT_AUDIT, because a container sets only PORT', () => {
    expect(loadAuditEnv(base({ PORT: '4000', PORT_AUDIT: '3115' })).PORT).toBe(4000);
    expect(loadAuditEnv(base({ PORT_AUDIT: '3115' })).PORT).toBe(3115);
  });

  describe('the runtime database url, which is the append-only design in one line', () => {
    it('resolves DATABASE_URL from DATABASE_URL_AUDIT', () => {
      expect(loadAuditEnv(base()).DATABASE_URL).toBe(withUtcSession(RUNTIME_URL));
    });

    it('never falls back to the migrator url, even when it is the only one set', () => {
      // The test this file exists for. The migrator role owns schema `audit`
      // and can drop it; the runtime role holds only SELECT and INSERT. A
      // fallback "so it works in development" would hand the service exactly
      // the powers ADR-053 § 6 withholds — and would fail open, silently, in
      // the environment nobody watches.
      // Everything else valid, so the only thing this can be failing on is the
      // database url. A bare object would also throw, for four other reasons.
      expect(() =>
        loadAuditEnv({
          KAFKA_BROKERS: 'localhost:9092',
          ...AUTH,
          DATABASE_URL_AUDIT_MIGRATOR: MIGRATOR_URL,
        }),
      ).toThrow();
    });

    it('does not silently accept the migrator url alongside the runtime one', () => {
      const env = loadAuditEnv(base({ DATABASE_URL_AUDIT_MIGRATOR: MIGRATOR_URL }));

      expect(env.DATABASE_URL).toBe(withUtcSession(RUNTIME_URL));
      expect(env.DATABASE_URL).not.toContain('rasta_audit_migrator');
    });

    it('ignores the generic DATABASE_URL, even when it names another role', () => {
      // Migration tooling sets DATABASE_URL, and for audit it names the
      // migrator. An environment shared with a migrate job must not hand the
      // runtime that connection.
      const env = loadAuditEnv(base({ DATABASE_URL: MIGRATOR_URL }));
      expect(env.DATABASE_URL).toBe(withUtcSession(RUNTIME_URL));
    });

    it('refuses DATABASE_URL alone, naming the variable it needs', () => {
      expect(() =>
        loadAuditEnv({ KAFKA_BROKERS: 'localhost:9092', ...AUTH, DATABASE_URL: RUNTIME_URL }),
      ).toThrow(/DATABASE_URL_AUDIT only/);
    });

    it('refuses to start with no database url at all', () => {
      // AUD-001 opens a client and writes on every message. Starting without a
      // database would mean answering health checks while recording nothing.
      expect(() => loadAuditEnv({ KAFKA_BROKERS: 'localhost:9092', ...AUTH })).toThrow();
    });
  });

  it('looks back seven days for missing reconciliation evidence unless told otherwise (D-046)', () => {
    expect(loadAuditEnv(base()).AUDIT_RECONCILIATION_EVIDENCE_LOOKBACK_HOURS).toBe(168);
    expect(
      loadAuditEnv(base({ AUDIT_RECONCILIATION_EVIDENCE_LOOKBACK_HOURS: '24' }))
        .AUDIT_RECONCILIATION_EVIDENCE_LOOKBACK_HOURS,
    ).toBe(24);
    for (const value of ['0', '2161', 'soon', '1.5']) {
      expect(() =>
        loadAuditEnv(base({ AUDIT_RECONCILIATION_EVIDENCE_LOOKBACK_HOURS: value })),
      ).toThrow();
    }
  });

  it('requires a broker list, because the projector is the whole service', () => {
    expect(() => loadAuditEnv(base({ KAFKA_BROKERS: undefined }))).toThrow();
  });

  it('defaults the consumer group to the one ADR-053 names', () => {
    expect(loadAuditEnv(base()).KAFKA_CONSUMER_GROUP).toBe('audit-service.domain-projector');
  });

  it('reads the broker list as a trimmed, empty-free list', () => {
    expect(brokersOf(loadAuditEnv(base({ KAFKA_BROKERS: 'a:9092, b:9092 ,' })))).toEqual([
      'a:9092',
      'b:9092',
    ]);
  });

  it('rejects an out-of-range port instead of coercing it', () => {
    expect(() => loadAuditEnv(base({ PORT: '70000' }))).toThrow();
    expect(() => loadAuditEnv(base({ PORT: 'not-a-port' }))).toThrow();
  });

  it('reads cors origins as a trimmed, empty-free list', () => {
    expect(corsOrigins(loadAuditEnv(base({ CORS_ORIGINS: '' })))).toEqual([]);
    expect(
      corsOrigins(loadAuditEnv(base({ CORS_ORIGINS: 'https://a.test, https://b.test ,' }))),
    ).toEqual(['https://a.test', 'https://b.test']);
  });

  it('falls back to the gateway origin list when the service has none of its own', () => {
    expect(
      corsOrigins(loadAuditEnv(base({ GATEWAY_CORS_ORIGINS: 'https://portal.test' }))),
    ).toEqual(['https://portal.test']);
  });

  describe('identity, which AUD-002 made mandatory', () => {
    // AUD-001 deliberately omitted `authEnvSchema`: the only routes were two
    // `@Public` probes, so there was no token to verify. AUD-002 adds two
    // private read endpoints behind global guards, and a service that could
    // start without a JWKS endpoint would be a service whose guard fails at the
    // first request rather than at boot.
    it.each([['OIDC_ISSUER_URL'], ['OIDC_JWKS_URI'], ['OIDC_AUDIENCE'], ['INTERNAL_TOKEN_SECRET']])(
      'refuses to start without %s',
      (missing) => {
        const env = base();
        delete env[missing];
        expect(() => loadAuditEnv(env)).toThrow();
      },
    );

    it('refuses an internal token secret too short to be meaningful', () => {
      expect(() => loadAuditEnv(base({ INTERNAL_TOKEN_SECRET: 'short' }))).toThrow();
    });
  });

  describe('the mandatory query window ceiling', () => {
    it('defaults to the documented ninety days', () => {
      // ADR-053 § 10 names 90 and `.env.example` publishes it. Pinned against
      // the constant the schema builder also uses, so the default cannot drift
      // between the configuration and the message a 400 quotes.
      expect(loadAuditEnv(base()).AUDIT_MAX_QUERY_WINDOW_DAYS).toBe(DEFAULT_MAX_QUERY_WINDOW_DAYS);
      expect(DEFAULT_MAX_QUERY_WINDOW_DAYS).toBe(90);
    });

    it('accepts an operator-chosen ceiling', () => {
      const env = loadAuditEnv(base({ AUDIT_MAX_QUERY_WINDOW_DAYS: '7' }));

      expect(env.AUDIT_MAX_QUERY_WINDOW_DAYS).toBe(7);
    });

    it.each([['0'], ['-1'], ['367'], ['30.5'], ['unbounded']])(
      'refuses %s rather than disabling the control',
      (value) => {
        // Below one day no investigation is possible; above a year the widest
        // permitted query stops pruning to a useful set of partitions. A
        // misconfiguration must not be able to turn the ceiling off.
        expect(() => loadAuditEnv(base({ AUDIT_MAX_QUERY_WINDOW_DAYS: value }))).toThrow();
      },
    );
  });

  describe('the verification record ceiling (AUD-003)', () => {
    it('defaults to the documented hundred thousand records', () => {
      expect(loadAuditEnv(base()).AUDIT_MAX_VERIFICATION_RECORDS).toBe(
        DEFAULT_MAX_VERIFICATION_RECORDS,
      );
      expect(DEFAULT_MAX_VERIFICATION_RECORDS).toBe(100_000);
    });

    it('is a second control, not the window ceiling under another name', () => {
      // The window bounds the *time* a verification covers and says nothing
      // about the work: a busy tenant writes more records in a day than a quiet
      // one writes in a quarter, and verification recomputes a SHA-256 per
      // record.
      const env = loadAuditEnv(base({ AUDIT_MAX_QUERY_WINDOW_DAYS: '7' }));

      expect(env.AUDIT_MAX_VERIFICATION_RECORDS).toBe(DEFAULT_MAX_VERIFICATION_RECORDS);
    });

    it('accepts an operator-chosen ceiling', () => {
      expect(
        loadAuditEnv(base({ AUDIT_MAX_VERIFICATION_RECORDS: '25000' }))
          .AUDIT_MAX_VERIFICATION_RECORDS,
      ).toBe(25_000);
    });

    it.each([['0'], ['-1'], ['999'], ['5000001'], ['1000.5'], ['unbounded']])(
      'refuses %s rather than disabling the control',
      (value) => {
        // Below a thousand no useful range can be verified at all; above five
        // million the worst case outruns any request timeout. Both ends are
        // bounded so a misconfiguration cannot turn the control off.
        expect(() => loadAuditEnv(base({ AUDIT_MAX_VERIFICATION_RECORDS: value }))).toThrow();
      },
    );
  });
  describe('the expected active producer set (producer-silence alert)', () => {
    it('defaults to the empty set, so no producer is expected to be active', () => {
      const env = loadAuditEnv(base());

      expect(env.AUDIT_EXPECTED_ACTIVE_PRODUCERS).toEqual([]);
      expect(Object.isFrozen(env.AUDIT_EXPECTED_ACTIVE_PRODUCERS)).toBe(true);
    });

    it.each([[''], ['   ']])('reads %j as the empty set', (value) => {
      expect(
        loadAuditEnv(base({ AUDIT_EXPECTED_ACTIVE_PRODUCERS: value }))
          .AUDIT_EXPECTED_ACTIVE_PRODUCERS,
      ).toEqual([]);
    });

    it('trims and deduplicates known producers into a frozen list', () => {
      const env = loadAuditEnv(
        base({
          AUDIT_EXPECTED_ACTIVE_PRODUCERS:
            ' identity-service,asset-service , identity-service,supplier-service',
        }),
      );

      expect(env.AUDIT_EXPECTED_ACTIVE_PRODUCERS).toEqual([
        'identity-service',
        'asset-service',
        'supplier-service',
      ]);
      expect(Object.isFrozen(env.AUDIT_EXPECTED_ACTIVE_PRODUCERS)).toBe(true);
    });

    it('accepts every known producer', () => {
      expect(
        loadAuditEnv(base({ AUDIT_EXPECTED_ACTIVE_PRODUCERS: AUDIT_SOURCE_SERVICES.join(',') }))
          .AUDIT_EXPECTED_ACTIVE_PRODUCERS,
      ).toEqual([...AUDIT_SOURCE_SERVICES]);
    });

    it.each([
      ['identity-service,,asset-service'],
      ['identity-service,'],
      [',identity-service'],
      [' , '],
    ])('refuses the empty element in %j', (value) => {
      expect(() => loadAuditEnv(base({ AUDIT_EXPECTED_ACTIVE_PRODUCERS: value }))).toThrow(
        /AUDIT_EXPECTED_ACTIVE_PRODUCERS.*is empty/s,
      );
    });

    it.each([
      ['unknown'],
      ['audit-service'],
      // `notification-service` used to stand here as the service that exists
      // but produces nothing. It became a producer with NTF-002's audit
      // events, and `procurement-service`, the next example, with COM-007's
      // demands, so the example moved to a name that still produces nothing.
      ['analytics-service'],
      ['Identity-Service'],
      ['identity'],
      ['identity-service;asset-service'],
      ['asset-service,SENTINEL-not-a-service'],
      ['z'.repeat(4096)],
    ])('refuses %s rather than accepting an unbounded label', (value) => {
      let thrown: unknown;
      try {
        loadAuditEnv(base({ AUDIT_EXPECTED_ACTIVE_PRODUCERS: value }));
      } catch (error) {
        thrown = error;
      }

      expect(thrown).toBeInstanceOf(Error);
      const text = JSON.stringify(thrown) + String((thrown as Error).message);
      expect(text).toMatch(/not a known audit producer/);
      // Names the allowed set, never the rejected text (nor, since #385 r2, its position).
      expect(text).not.toContain('SENTINEL');
      expect(text).not.toContain('zzzz');
    });
  });
});

describe('DATABASE_STATEMENT_TIMEOUT_MS against the operation budgets (#268 r4)', () => {
  it('unset, applies no statement timeout', () => {
    const env = loadAuditEnv(base());
    expect(env.DATABASE_STATEMENT_TIMEOUT_MS).toBeUndefined();
    expect(env.DATABASE_URL).toBe(withUtcSession(RUNTIME_URL));
  });

  it('declares every budget', () => {
    expect(auditOperationBudgets(loadAuditEnv(base())).map((b) => [b.name, b.budgetMs])).toEqual([
      ['PRISMA_DEFAULT_TRANSACTION_TIMEOUT_MS', 5000],
      ['INGEST_TRANSACTION_TIMEOUT_MS', 30_000],
    ]);
  });

  it('set, must be above the largest: a chain ingest, 30 s; the bound is exact', () => {
    expect(() => loadAuditEnv(base({ DATABASE_STATEMENT_TIMEOUT_MS: '30000' }))).toThrow(
      /DATABASE_STATEMENT_TIMEOUT_MS: \(30000 ms\) is not above INGEST_TRANSACTION_TIMEOUT_MS, 30000 ms/,
    );
    expect(loadAuditEnv(base({ DATABASE_STATEMENT_TIMEOUT_MS: '30001' })).DATABASE_URL).toContain(
      'statement_timeout%3D30001',
    );
  });
});

/**
 * Refusals never carry the value written (S-09, #385 r2 F2): every enum setting, found by
 * walking the schema rather than listed, set to each of two sentinels, is refused alike, with
 * neither in the issues, the error's message or its stack (what the startup log prints).
 */
describe('enum settings are refused without the value written (#385 r2 F2)', () => {
  const SENTINELS = ['private-sentinel-79', 'JZ97-another-secret'] as const;
  const probes = envEnumProbes(auditEnvSchema, (source) => loadAuditEnv(source), base(), SENTINELS);

  it('are found by walking the schema, the ones the r2 review named among them', () => {
    expect(probes.map((probe) => probe.name)).toEqual(
      expect.arrayContaining(['NODE_ENV', 'LOG_LEVEL', 'KAFKA_SASL_MECHANISM']),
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
