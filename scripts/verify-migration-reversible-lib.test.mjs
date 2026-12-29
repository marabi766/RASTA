import assert from 'node:assert/strict';
import childProcess, { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  symlinkSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, join, relative, sep } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { inspect } from 'node:util';
import { authoredFiles } from './authored-source-inventory.cjs';
import { parse as parseYaml } from 'yaml';

import {
  ADVISORY_LOCK_GATES,
  EXPECTED,
  HOLD_UNPROVEN_SINCE_AT_COMMIT,
  advisoryLockGateScript,
  assertionScript,
  assertSnapshotScript,
  createScratchDatabase,
  dropScratchDatabase,
  ledgerAssertionScript,
  lexSql,
  libpqInvocation,
  psqlInvocation,
  UNUSABLE_PRISMA_OPTIONS,
  UNUSABLE_PRISMA_SCHEMA,
  NO_TRANSACTION_MARKER,
  downFileMode,
  downChainProblems,
  objectsCreated,
  objectsRedefined,
  newScratchDatabase,
  psqlFileRunner,
  psqlRunner,
  recordSnapshotScript,
  scratchDatabaseSql,
  snapshotQuery,
  snapshotStoreScript,
  sqlstateFrom,
  staleScratchDatabases,
  verifierConnection,
  verifierRoleProblem,
} from './verify-migration-reversible-lib.mjs';
import { UnreadableUrlError } from '../packages/config/src/url-reader.js';
import {
  AGGREGATE_JOB,
  BY_NAME_COMMANDS,
  CHAIN_JOB,
  GUARDS_JOB,
  chainShards,
  checkMigrationReversibility,
} from './ci-migration-reversibility-lib.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

/**
 * The expectations `verify-migration-reversible.mjs` checks, tested as code.
 *
 * Two different things are proven here and they are worth keeping apart.
 *
 * `assertionScript` is a pure SQL builder, so it can be checked directly: that
 * every object kind produces a catalog lookup, that `present` really inverts
 * the test rather than only changing the wording, and that the two kinds added
 * for AUD-003 — indexes and enum types — look in the catalogs those objects
 * actually live in. A builder that emitted a `pg_tables` lookup for an index
 * would report "still present" forever and fail every rollback.
 *
 * The `EXPECTED` lists are checked against the migrations themselves. A name in
 * that map is a claim that some migration creates the object; a stale or
 * misspelled name would silently pass the up assertion's opposite — it can
 * never be present, so `down` succeeds vacuously — which is exactly the class
 * of failure this whole verifier exists to catch. So every name is required to
 * appear in the service's SQL, and the AUD-003 objects are additionally
 * required to be dropped by the migration that adds them.
 */

const SCHEMA = 'migration_check';

/** Every `migration.sql` a service ships, concatenated in application order. */
function migrationSql(service, file = 'migration.sql') {
  const dir = join(ROOT, 'services', `${service}-service`, 'prisma', 'migrations');
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()
    .map((name) => readFileSync(join(dir, name, file), 'utf8'))
    .join('\n');
}

const AUD_003 = '20260910120000_audit_chain_head';

function aud003(file) {
  return readFileSync(
    join(ROOT, 'services', 'audit-service', 'prisma', 'migrations', AUD_003, file),
    'utf8',
  );
}

// ---------------------------------------------------------------------------
// assertionScript
// ---------------------------------------------------------------------------

const SAMPLE = {
  tables: ['t_one'],
  triggers: ['g_one'],
  constraints: ['c_one'],
  indexes: ['i_one'],
  types: ['y_one'],
  functions: ['f_one'],
  enumValues: [['y_one', 'V_ONE']],
};

/** How many object kinds `SAMPLE` names — one check each. */
const SAMPLE_KINDS = Object.keys(SAMPLE).length;

test('assertionScript looks each object kind up in the catalog it lives in', () => {
  const script = assertionScript(SAMPLE, true, SCHEMA);

  assert.match(script, /pg_tables\s+WHERE schemaname = 'migration_check' AND tablename = 't_one'/);
  assert.match(script, /pg_trigger t[\s\S]*t\.tgname = 'g_one'/);
  assert.match(script, /pg_constraint con[\s\S]*con\.conname = 'c_one'/);
  // Indexes are relations, not `pg_indexes` rows: an index on a partitioned
  // parent is `relkind = 'I'`, and `audit_event_chain_idx` is exactly that.
  assert.match(script, /pg_class c[\s\S]*c\.relname = 'i_one'[\s\S]*relkind IN \('i', 'I'\)/);
  assert.match(script, /pg_type t[\s\S]*t\.typname = 'y_one'/);
  // A trigger function is a `pg_proc` row and survives `DROP TRIGGER`, so it
  // has to be asked about by name or an orphan goes unnoticed until the second
  // `up` fails to create it.
  assert.match(script, /pg_proc p[\s\S]*p\.proname = 'f_one'/);
  // A value inside an enum. The type-name check above passes whatever the
  // labels are, so a down script that rebuilt `notification_channel` and put
  // `EMAIL` back would look like a clean rollback.
  assert.match(script, /pg_enum e[\s\S]*e\.enumlabel = 'V_ONE'/);

  // And every one of them is scoped to the throwaway schema, never to the
  // search path — a check that found the object in the real schema would
  // report a rollback as complete while the real one still stood.
  const lookups = script.match(/nspname = '[^']+'|schemaname = '[^']+'/g) ?? [];
  assert.equal(lookups.length, SAMPLE_KINDS);
  assert.ok(lookups.every((lookup) => lookup.endsWith(`'${SCHEMA}'`)));
});

test('assertionScript inverts the test, not merely the wording, for absence', () => {
  const present = assertionScript(SAMPLE, true, SCHEMA);
  const absent = assertionScript(SAMPLE, false, SCHEMA);

  assert.equal((present.match(/IF NOT EXISTS/g) ?? []).length, SAMPLE_KINDS);
  assert.equal((present.match(/is missing/g) ?? []).length, SAMPLE_KINDS);

  assert.equal((absent.match(/IF NOT EXISTS/g) ?? []).length, 0);
  assert.equal((absent.match(/IF EXISTS/g) ?? []).length, SAMPLE_KINDS);
  assert.equal((absent.match(/is still present/g) ?? []).length, SAMPLE_KINDS);
});

test('assertionScript asks about an enum value in the type it belongs to', () => {
  // Two different enums may legally carry the same label, so the check has to
  // name both — otherwise removing `EMAIL` from one type would be reported as
  // done while it still stood in the other.
  const script = assertionScript(
    { tables: [], triggers: [], constraints: [], enumValues: [['a_type', 'SHARED']] },
    false,
    SCHEMA,
  );

  assert.match(script, /t\.typname = 'a_type'[\s\S]*e\.enumlabel = 'SHARED'/);
  assert.match(script, /enum value %\.% is still present/);
});

test('assertionScript stays silent about object kinds a service does not list', () => {
  // The four services that predate AUD-003 declare neither key, and adding the
  // two kinds must not make their scripts assert anything new.
  const script = assertionScript(
    { tables: ['t_one'], triggers: [], constraints: [] },
    true,
    SCHEMA,
  );

  assert.doesNotMatch(script, /pg_class/);
  assert.doesNotMatch(script, /pg_type/);
  assert.doesNotMatch(script, /pg_proc/);
  assert.doesNotMatch(script, /pg_enum/);
  assert.match(script, /tablename = 't_one'/);
});

test('supplier private snapshot DDL is covered by both deploy and reversal assertions', () => {
  const migration = serviceMigrations('supplier').read(
    '20261220090000_performance_snapshot_outcomes',
  );
  const sql = withoutComments(migration);
  const up = assertionScript(EXPECTED.supplier, true, SCHEMA);
  const down = assertionScript(EXPECTED.supplier, false, SCHEMA);
  // Pin the counts too, so a missing declaration cannot silently shrink the inventory.
  for (const [kind, pattern, count] of [
    ['table', /CREATE TABLE "(\w+)"/g, 2],
    ['trigger', /CREATE (?:CONSTRAINT )?TRIGGER "(\w+)"/g, 7],
    ['function', /CREATE FUNCTION "(\w+)"/g, 2],
    ['index', /CREATE (?:UNIQUE )?INDEX "(\w+)"/g, 5],
    ['constraint', /CONSTRAINT "(\w+)"/g, 5],
  ]) {
    const names = Array.from(sql.matchAll(pattern), (match) => match[1]);
    assert.equal(new Set(names).size, count, kind);
    for (const name of names) {
      assert.ok(up.includes(`${kind} % is missing', '${name}'`), name);
      assert.ok(down.includes(`${kind} % is still present', '${name}'`), name);
    }
  }
});

test('purchase reservation objects are checked in both directions, with data only on up', () => {
  const up = assertionScript(EXPECTED.economic, true, SCHEMA);
  const down = assertionScript(EXPECTED.economic, false, SCHEMA);
  for (const [kind, name] of [
    ['table', 'reward_source_evaluation'],
    ['table', 'reward_purchase_reservation_detail'],
    ['constraint', 'fk_purchase_detail_evaluation'],
    ['constraint', 'ck_purchase_detail_event'],
    ['constraint', 'ck_purchase_detail_rule'],
    ['constraint', 'ck_purchase_detail_points'],
    ['constraint', 'ck_purchase_detail_period'],
    ['trigger', 'tg_purchase_reward_detail_immutable'],
    ['function', 'preserve_purchase_reward_detail'],
    ['table', 'reward_purchase_reservation_compensation_detail'],
    ['index', 'ux_purchase_reservation_award'],
    ['constraint', 'pk_purchase_compensation'],
    ['constraint', 'fk_purchase_compensation_reservation'],
    ['constraint', 'ck_purchase_compensation_points'],
    ['trigger', 'tg_purchase_compensation_immutable'],
  ]) {
    assert.ok(up.includes(`${kind} % is missing', '${name}'`), name);
    assert.ok(down.includes(`${kind} % is still present', '${name}'`), name);
  }
  assert.doesNotMatch(down, /INSERT INTO|UPDATE |DELETE FROM|\$probe\$/);
  assert.doesNotMatch(assertionScript(SAMPLE, true, SCHEMA), /\$probe\$/);
  assert.match(up, /BEGIN;\s+SET LOCAL search_path TO pg_catalog, "migration_check", pg_temp;/);
  assert.match(up, /\$probe\$;\s+ROLLBACK;$/);
  assert.doesNotMatch(up, /CREATE TABLE|COMMIT;|DISABLE TRIGGER/);
  assert.match(up, /ON CONFLICT \(organization_id, trigger_event, source_reference, rule_id\)/);
  assert.match(up, /IS DISTINCT FROM ARRAY\[15, 5\]/);
  assert.match(up, /WHEN foreign_key_violation/);
  assert.match(up, /failed_constraint IS DISTINCT FROM 'fk_purchase_detail_evaluation'/);
  assert.match(up, /IS DISTINCT FROM invalid.expected THEN RAISE/);
  assert.match(up, /'OTHER_EVENT', monthly, 5, period, 'ck_purchase_detail_event'/);
  assert.match(up, /' {3}', 5, period, 'ck_purchase_detail_rule'/);
  assert.match(up, /5, ' {3}', 'ck_purchase_detail_period'/);
  assert.match(up, /UPDATE reward_purchase_reservation_detail/);
  assert.match(up, /DELETE FROM reward_purchase_reservation_detail/);
  assert.match(
    up,
    /TRUNCATE reward_purchase_reservation_detail, reward_purchase_reservation_compensation_detail/,
  );
  assert.match(
    up,
    /other_tenant, event_kind, 'ORDER-2', monthly, 5, -1, 'fk_purchase_compensation_reservation'/,
  );
  assert.match(up, /monthly, 15, -15, 'fk_purchase_compensation_reservation'/);
  assert.match(up, /monthly, 5, -6, 'ck_purchase_compensation_points'/);
  assert.match(up, /failed_constraint IS DISTINCT FROM 'pk_purchase_compensation'/);
  assert.match(up, /IS DISTINCT FROM ARRAY\[-1, -5\]/);
  assert.match(up, /UPDATE reward_purchase_reservation_compensation_detail/);
  assert.match(up, /DELETE FROM reward_purchase_reservation_compensation_detail/);
  assert.match(up, /TRUNCATE reward_purchase_reservation_compensation_detail/);
  assert.equal(up.match(/EXCEPTION WHEN restrict_violation THEN NULL;/g)?.length, 6);
});

const APPROVAL_POLICY = '20261217090000_approval_policy';
const POLICY_DOWN = join(
  ROOT,
  'services/procurement-service/prisma/migrations',
  APPROVAL_POLICY,
  'down.sql',
);
const POLICY_GUARDS = [
  ['tg_approval_policy_guard', 'UPDATE', 'approval_policy', 'ROW', 'approval_policy_guard'],
  [
    'tg_approval_policy_preserve',
    'DELETE OR TRUNCATE',
    'approval_policy',
    'STATEMENT',
    'approval_policy_preserve_history',
  ],
  [
    'tg_approval_policy_audit_guard',
    'UPDATE OR DELETE OR TRUNCATE',
    'approval_policy_audit',
    'STATEMENT',
    'approval_policy_preserve_history',
  ],
];
const POLICY_OBJECTS = {
  tables: ['approval_policy', 'approval_policy_audit'],
  functions: ['approval_policy_guard', 'approval_policy_preserve_history'],
  triggers: POLICY_GUARDS.map(([name]) => name),
  indexes: ['ux_po_policy_sequence', 'ux_po_policy_active', 'ix_po_policy_hierarchy'],
  constraints: [
    'ck_po_policy_versions',
    'ck_po_policy_status',
    'ck_po_policy_active',
    'ck_po_policy_evidence',
    'ck_po_policy_audit_versions',
    'fk_po_policy_audit_policy',
  ],
};

test('approval policy objects are checked on both deploy and reversal', () => {
  const up = assertionScript(EXPECTED.procurement, true, SCHEMA);
  const down = assertionScript(EXPECTED.procurement, false, SCHEMA);
  for (const [group, names] of Object.entries(POLICY_OBJECTS)) {
    const kind = group === 'indexes' ? 'index' : group.slice(0, -1);
    for (const name of names) {
      assert.ok(up.includes(`${kind} % is missing', '${name}'`), name);
      assert.ok(down.includes(`${kind} % is still present', '${name}'`), name);
    }
  }
});

for (const [name, events, table, scope, fn] of POLICY_GUARDS) {
  test(`approval policy requires ${name} on ${table}`, () => {
    const sql = withoutComments(serviceMigrations('procurement').read(APPROVAL_POLICY)).replace(
      /\s+/g,
      ' ',
    );
    assert.ok(
      sql.includes(
        `CREATE TRIGGER ${name} BEFORE ${events} ON ${table} FOR EACH ${scope} EXECUTE FUNCTION ${fn}();`,
      ),
    );
    assert.ok(EXPECTED.procurement.triggers.includes(name));
  });
}

test('approval policy rollback locks and checks both histories before dropping anything', () => {
  const {
    migration,
    steps: [step],
  } = EXPECTED.procurement.dataRollback;
  assert.equal(migration, APPROVAL_POLICY);
  assert.equal(step.runDownScript, true);
  assert.equal(step.mustFail, `refusing to reverse ${migration}: policy history exists`);
  assert.match(
    step.refusalFixture,
    /INSERT INTO approval_policy\s+[\s\S]+INSERT INTO approval_policy_audit\s+/,
  );
  const down = readFileSync(POLICY_DOWN, 'utf8');
  assert.deepEqual(downFileMode(down), { mode: 'single-transaction', problems: [] });
  const sql = withoutComments(down).trim().replace(/\s+/g, ' ');
  assert.ok(
    sql.startsWith(
      'LOCK TABLE approval_policy, approval_policy_audit IN ACCESS EXCLUSIVE MODE; DO $$ BEGIN ' +
        'IF EXISTS (SELECT 1 FROM approval_policy) OR EXISTS (SELECT 1 FROM approval_policy_audit) THEN ' +
        `RAISE EXCEPTION '${step.mustFail}'; END IF; END $$;`,
    ),
  );
  assert.deepEqual(ledgerDeletes(down), [migration]);
});

const REQUEST_MIGRATION = '20261219170000_purchase_order_approval_request';
const checkRequest = EXPECTED.procurement.migrationContracts[REQUEST_MIGRATION];
const REQUEST_UP = `
  CREATE TABLE purchase_order_approval_request (
    organization_id TEXT NOT NULL, id TEXT NOT NULL,
    rfq_id TEXT NOT NULL, quotation_id TEXT NOT NULL,
    status TEXT NOT NULL, current_step_order INTEGER NOT NULL,
    requester JSONB NOT NULL, terms JSONB NOT NULL,
    policy_snapshot JSONB NOT NULL, steps JSONB NOT NULL,
    requested_at TIMESTAMPTZ(3) NOT NULL, request_id TEXT NOT NULL, correlation_id TEXT NOT NULL,
    PRIMARY KEY (organization_id, id),
    FOREIGN KEY (organization_id, rfq_id, quotation_id)
      REFERENCES quotation (organization_id, rfq_id, id) ON DELETE RESTRICT
  );
  CREATE FUNCTION preserve_request() RETURNS trigger LANGUAGE plpgsql AS $$
  BEGIN RAISE EXCEPTION 'immutable'; END $$;
  CREATE TRIGGER preserve_request BEFORE DELETE OR UPDATE ON purchase_order_approval_request
    FOR EACH ROW EXECUTE FUNCTION preserve_request();`;
const REQUEST_DOWN = `
  LOCK TABLE purchase_order_approval_request IN ACCESS EXCLUSIVE MODE;
  DO $guard$ BEGIN
    IF EXISTS (SELECT 1 FROM purchase_order_approval_request) THEN
      RAISE EXCEPTION 'request history exists';
    END IF;
  END $guard$;
  DROP TABLE purchase_order_approval_request;
  DROP FUNCTION preserve_request();
  DELETE FROM "_prisma_migrations" WHERE "migration_name" = '${REQUEST_MIGRATION}';`;

test('approval request checks storage on deploy and reversal and permissions only on deploy', () => {
  const up = assertionScript(EXPECTED.procurement, true, SCHEMA);
  const down = assertionScript(EXPECTED.procurement, false, SCHEMA);
  assert.match(up, /table % is missing', 'purchase_order_approval_request'/);
  assert.match(down, /table % is still present', 'purchase_order_approval_request'/);
  assert.match(
    up,
    /FOREIGN KEY \(organization_id, rfq_id, quotation_id\) REFERENCES quotation\(organization_id, rfq_id, id\)/,
  );
  assert.match(
    up,
    /has_table_privilege\('rasta_procurement', requests, 'TRUNCATE, REFERENCES, TRIGGER'\)/,
  );
  assert.match(up, /acl\.is_grantable/);
  assert.match(up, /attacl IS NOT NULL/);
  assert.doesNotMatch(down, /\$probe\$/);
});

test('procurement verifies the conditional cursor and immutability on every award table', () => {
  const up = assertionScript(EXPECTED.procurement, true, SCHEMA);
  const down = assertionScript(EXPECTED.procurement, false, SCHEMA);
  for (const name of [
    'purchase_order_approval_observation',
    'purchase_order_approval_decision',
    'purchase_order',
    'purchase_order_line',
    'purchase_order_standing_check',
    'purchase_order_quotation_result',
  ]) {
    assert.ok(up.includes("table % is missing', '" + name + "'"), name);
    assert.ok(down.includes("table % is still present', '" + name + "'"), name);
    assert.ok(up.includes("'" + name + "'::regclass"), name);
  }
  assert.ok(up.includes("AND c.conname = 'ck_po_request_cursor'"));
  assert.ok(up.includes('current_step_order IS NOT NULL'));
  assert.ok(up.includes("tgname = 'tg_po_evidence_preserve'"));
  assert.ok(up.includes('tgtype = 58'));
  assert.ok(up.includes("tgfoid = 'po_request_check_cursor()'::regprocedure"));
  assert.doesNotMatch(down, /\$probe\$/);
});

test('approval request accepts the guarded pair with default or explicit runtime DML', () => {
  assert.deepEqual(checkRequest(REQUEST_UP, REQUEST_DOWN), []);
  const grant =
    'REVOKE ALL ON purchase_order_approval_request FROM PUBLIC;' +
    'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE purchase_order_approval_request TO rasta_procurement;';
  assert.deepEqual(
    checkRequest(REQUEST_UP + grant + '\n-- GRANT ALL TO PUBLIC;', REQUEST_DOWN),
    [],
  );
});

for (const [label, from, to, problem] of [
  ['missing storage', REQUEST_UP, `/* ${REQUEST_UP} */`, 'missing approval request storage'],
  ['missing terms', 'terms JSONB NOT NULL,', '', 'missing or nullable terms'],
  [
    'nullable tenant',
    'organization_id TEXT NOT NULL',
    'organization_id TEXT',
    'missing or nullable organization_id',
  ],
  [
    'global key',
    'PRIMARY KEY (organization_id, id)',
    'PRIMARY KEY (id)',
    'missing tenant primary key',
  ],
  [
    'other buyer',
    /organization_id, rfq_id, quotation_id\)\s+REFERENCES quotation \(organization_id, rfq_id, id/,
    'rfq_id, quotation_id) REFERENCES quotation (rfq_id, id',
    'missing tenant and RFQ quotation binding',
  ],
  [
    'other RFQ',
    /organization_id, rfq_id, quotation_id\)\s+REFERENCES quotation \(organization_id, rfq_id, id/,
    'organization_id, quotation_id) REFERENCES quotation (organization_id, id',
    'missing tenant and RFQ quotation binding',
  ],
]) {
  test(`approval request rejects ${label}`, () => {
    assert.ok(
      checkRequest(
        REQUEST_UP.replace(from, () => to),
        REQUEST_DOWN,
      ).includes(problem),
    );
  });
}

for (const statement of [
  'ALTER TABLE purchase_order_approval_request OWNER TO rasta_procurement',
  'REVOKE SELECT ON purchase_order_approval_request FROM rasta_procurement',
  'DO $$ BEGIN GRANT ALL ON purchase_order_approval_request TO PUBLIC; END $$',
]) {
  test(`approval request refuses unexpected permission change via ${statement.split(' ')[0]}`, () => {
    assert.deepEqual(checkRequest(REQUEST_UP + statement + ';', REQUEST_DOWN), [
      'unexpected approval request privilege change',
    ]);
  });
}

for (const grant of [
  'ALL PRIVILEGES ON purchase_order_approval_request TO rasta_procurement',
  'SELECT, TRUNCATE ON purchase_order_approval_request TO rasta_procurement',
  'SELECT ON purchase_order_approval_request TO PUBLIC',
  'SELECT ON purchase_order_approval_request TO rasta_procurement WITH GRANT OPTION',
  'SELECT (terms) ON purchase_order_approval_request TO another_role',
]) {
  test(`approval request rejects GRANT ${grant}`, () => {
    const up = REQUEST_UP + 'GRANT SELECT ON purchase_order_approval_request TO rasta_procurement;';
    assert.deepEqual(checkRequest(`${up} GRANT ${grant};`, REQUEST_DOWN), [
      'excessive approval request grant',
    ]);
  });
}

for (const [label, from, to, problem] of [
  ['weak lock', 'ACCESS EXCLUSIVE', 'ACCESS SHARE', 'missing exclusive approval request lock'],
  [
    'unprotected history',
    'RAISE EXCEPTION',
    'RAISE NOTICE',
    'missing nonempty approval request refusal',
  ],
  ['missing drop', 'DROP TABLE', '-- DROP TABLE', 'missing restrictive approval request drop'],
  [
    'cascade',
    'approval_request;',
    'approval_request CASCADE;',
    'missing restrictive approval request drop',
  ],
  [
    'leftover guard',
    'DROP FUNCTION',
    '-- DROP FUNCTION',
    'incomplete approval request function cleanup',
  ],
  [
    'missing ledger cleanup',
    'DELETE FROM',
    '-- DELETE FROM',
    'incorrect approval request ledger cleanup',
  ],
  [
    'wrong ledger row',
    REQUEST_MIGRATION,
    APPROVAL_POLICY,
    'incorrect approval request ledger cleanup',
  ],
  ['partial rollback', 'DROP TABLE', 'COMMIT; DROP TABLE', 'invalid rollback transaction'],
]) {
  test(`approval request rejects rollback with ${label}`, () => {
    assert.deepEqual(checkRequest(REQUEST_UP, REQUEST_DOWN.replace(from, to)), [problem]);
  });
}

const PURCHASE_DETAIL = '20261217170000_purchase_reward_reservation_detail';
const PURCHASE_COMPENSATION = '20261220170000_purchase_reward_reservation_compensation_detail';
const PURCHASE_DOWN = join(
  ROOT,
  'services/economic-service/prisma/migrations',
  PURCHASE_DETAIL,
  'down.sql',
);

test('purchase reservation offsets bind the signed amount to one immutable award', () => {
  const { read } = serviceMigrations('economic');
  const sql = withoutComments(read(PURCHASE_COMPENSATION)).replace(/\s+/g, ' ');
  const key = 'organization_id, trigger_event, source_reference, rule_id';
  assert.ok(
    sql.includes(
      `CREATE UNIQUE INDEX ux_purchase_reservation_award ON reward_purchase_reservation_detail (${key}, points)`,
    ),
  );
  assert.ok(sql.includes(`PRIMARY KEY (${key})`));
  assert.ok(
    sql.includes(
      `FOREIGN KEY (${key}, reserved_points) REFERENCES reward_purchase_reservation_detail (${key}, points) ON UPDATE RESTRICT ON DELETE RESTRICT`,
    ),
  );
  assert.match(sql, /CHECK \(compensation_points BETWEEN -reserved_points::bigint AND -1\)/);
  assert.match(
    sql,
    /BEFORE UPDATE OR DELETE OR TRUNCATE ON reward_purchase_reservation_compensation_detail FOR EACH STATEMENT EXECUTE FUNCTION preserve_purchase_reward_detail\(\)/,
  );
  assert.doesNotMatch(sql, /INSERT INTO|UPDATE reward_|DELETE FROM|DISABLE TRIGGER/i);
});

test('purchase reservation compensation rollback guards recorded offsets and keeps the original award', () => {
  const down = readFileSync(
    join(ROOT, 'services/economic-service/prisma/migrations', PURCHASE_COMPENSATION, 'down.sql'),
    'utf8',
  );
  assert.deepEqual(downFileMode(down), { mode: 'single-transaction', problems: [] });
  assert.deepEqual(ledgerDeletes(down), [PURCHASE_COMPENSATION]);
  const sql = withoutComments(down).trim().replace(/\s+/g, ' ');
  assert.match(
    sql,
    /^LOCK TABLE reward_purchase_reservation_compensation_detail IN ACCESS EXCLUSIVE MODE; DO \$\$ BEGIN IF EXISTS \(SELECT 1 FROM reward_purchase_reservation_compensation_detail\) THEN RAISE EXCEPTION/,
  );
  assert.match(
    sql,
    /END IF; END \$\$; DROP TABLE reward_purchase_reservation_compensation_detail; DROP INDEX ux_purchase_reservation_award; DELETE FROM "_prisma_migrations"/,
  );
  assert.doesNotMatch(sql, /CASCADE|DROP FUNCTION|DELETE FROM reward_/i);
  const step = EXPECTED.economic.dataRollback.steps.find(
    (s) => s.runDownScript?.[0] === PURCHASE_COMPENSATION,
  );
  assert.deepEqual(step.runDownScript, [PURCHASE_COMPENSATION]);
  assert.equal(step.mustFail, 'refusing rollback: purchase reward reservation compensations exist');
  assert.ok(sql.includes(`RAISE EXCEPTION '${step.mustFail}'`));
  assert.match(
    step.refusalFixture,
    /INSERT INTO reward_purchase_reservation_detail[\s\S]+INSERT INTO reward_purchase_reservation_compensation_detail/,
  );
  assert.doesNotMatch(step.refusalFixture, /COMMIT|DISABLE|TRUNCATE|DELETE|UPDATE/i);
});

test('purchase reservation rollback locks before checking for allocations and dropping objects', () => {
  const { read } = serviceMigrations('economic');
  const up = withoutComments(read(PURCHASE_DETAIL)).replace(/\s+/g, ' ');
  assert.match(
    up,
    /FOREIGN KEY \(organization_id, trigger_event, source_reference\) REFERENCES reward_source_evaluation \(organization_id, trigger_event, source_reference\) ON UPDATE RESTRICT ON DELETE RESTRICT/,
  );
  assert.match(
    up,
    /BEFORE UPDATE OR DELETE OR TRUNCATE ON reward_purchase_reservation_detail FOR EACH STATEMENT EXECUTE FUNCTION preserve_purchase_reward_detail\(\)/,
  );
  assert.match(up, /ERRCODE = '23001'/);
  const down = readFileSync(PURCHASE_DOWN, 'utf8');
  assert.deepEqual(downFileMode(down), { mode: 'single-transaction', problems: [] });
  const sql = withoutComments(down).trim().replace(/\s+/g, ' ');
  assert.match(
    sql,
    /^LOCK TABLE reward_purchase_reservation_detail IN ACCESS EXCLUSIVE MODE; DO \$\$ BEGIN IF EXISTS \(SELECT 1 FROM reward_purchase_reservation_detail\) THEN RAISE EXCEPTION/,
  );
  assert.match(
    sql,
    /END IF; END \$\$; DROP TABLE reward_purchase_reservation_detail; DROP FUNCTION preserve_purchase_reward_detail\(\); DELETE FROM "_prisma_migrations"/,
  );
  assert.deepEqual(ledgerDeletes(down), [PURCHASE_DETAIL]);
});

test('purchase reservation refusal runs the fixture and the real down file in one transaction', (t) => {
  const step = EXPECTED.economic.dataRollback.steps.find(
    (s) => s.runDownScript?.[0] === PURCHASE_DETAIL,
  );
  assert.deepEqual(step.runDownScript, [PURCHASE_DETAIL]);
  assert.equal(step.mustFail, 'refusing rollback: purchase reward reservation details exist');
  assert.ok(
    withoutComments(readFileSync(PURCHASE_DOWN, 'utf8')).includes(
      `RAISE EXCEPTION '${step.mustFail}'`,
    ),
  );
  assert.match(
    step.refusalFixture,
    /INSERT INTO reward_source_evaluation[\s\S]+INSERT INTO reward_purchase_reservation_detail/,
  );
  assert.doesNotMatch(step.refusalFixture, /COMMIT|DISABLE|TRUNCATE|DELETE|UPDATE/i);
  const seen = interceptSpawnSync(t);
  const run = psqlFileRunner('postgresql://db.example/scratch', SCHEMA);
  run(PURCHASE_DOWN, step.refusalFixture);
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0].args.slice(-8), [
    'ON_ERROR_STOP=1',
    '--single-transaction',
    '-c',
    `SET search_path TO "${SCHEMA}"`,
    '-c',
    step.refusalFixture,
    '--file',
    PURCHASE_DOWN,
  ]);
  assert.equal(run(PURCHASE_DOWN, `${step.refusalFixture} COMMIT;`).ok, false);
  const dir = mkdtempSync(join(tmpdir(), 'reservation-refusal-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const wrapped = join(dir, 'down.sql');
  writeFileSync(wrapped, 'BEGIN; SELECT 1; COMMIT;');
  assert.equal(run(wrapped, step.refusalFixture).ok, false);
  assert.equal(seen.length, 1);
  run(PURCHASE_DOWN);
  assert.deepEqual(seen[1].args.slice(-5), [
    '--single-transaction',
    '-c',
    `SET search_path TO "${SCHEMA}"`,
    '--file',
    PURCHASE_DOWN,
  ]);
});

test('purchase reservation fixtures require a single down expected to fail', () => {
  const { names, read } = serviceMigrations('economic');
  const step = EXPECTED.economic.dataRollback.steps.find((s) => s.refusalFixture);
  for (const invalid of [
    { ...step, mustFail: false },
    { ...step, runDownScript: [PURCHASE_DETAIL, names[0]] },
  ]) {
    const { problems } = downChainProblems({ steps: [invalid] }, names, read);
    assert.match(problems.join('\n'), /a refusal fixture requires a single down that must fail/);
  }
});

test('purchase reservation probe requires an isolated schema identifier', () => {
  for (const schema of ['public', 'scratch", public, "other']) {
    assert.throws(() => assertionScript(EXPECTED.economic, true, schema), /scratch schema/);
  }
});

// ---------------------------------------------------------------------------
// The AUD-003 entry
// ---------------------------------------------------------------------------

test('the audit entry names every object AUD-003 adds', () => {
  const { tables, triggers, constraints, indexes, types, functions } = EXPECTED.audit;

  assert.ok(tables.includes('audit_chain_head'));
  assert.deepEqual(triggers.filter((name) => name.startsWith('audit_chain_head')).sort(), [
    'audit_chain_head_forward_only',
    'audit_chain_head_no_truncate',
  ]);
  assert.deepEqual(indexes.toSorted(), [
    'audit_chain_head_month_idx',
    'audit_event_chain_idx',
    // The correction half, added by 20260912120000_audit_event_correction_index.
    'audit_event_correction_idx',
    // The tender-evidence projection, added by 20261001110000_tender_evidence.
    'ix_bid_access_evidence_tender',
    // D-046's evidence, added by 20261003120000_payment_reconciliation_evidence.
    'ix_payment_reconciliation_evidence_intent',
    'ix_rfq_receipt_pending_held',
    // The held receipts, added by 20261001130000_tender_receipt_pending.
    'ix_tender_receipt_pending_held',
    'ux_payment_reconciliation_evidence_audit_event',
    // The RFQ-evidence projection (20261102100000_rfq_evidence), in sorted position.
    'ux_rfq_receipt_link_event',
    'ux_rfq_receipt_link_previous',
    'ux_rfq_receipt_link_receipt',
    'ux_rfq_receipt_pending_previous',
    'ux_rfq_receipt_pending_receipt',
    'ux_tender_receipt_link_event',
    'ux_tender_receipt_link_previous',
    'ux_tender_receipt_link_receipt',
    'ux_tender_receipt_pending_previous',
    'ux_tender_receipt_pending_receipt',
  ]);
  assert.deepEqual(types, ['audit_chain_scope']);
  // Both trigger functions, not only AUD-003's: the AUD-001 one carries the
  // append-only refusal and is dropped by the same chain reversal, so leaving
  // it unasserted would let a rollback orphan it unnoticed.
  assert.deepEqual([...functions].sort(), [
    'payment_reconciliation_evidence_append_only',
    'refuse_chain_head_regression',
    'refuse_mutation',
    'rfq_evidence_append_only',
    'rfq_receipt_identity_guard',
    'tender_evidence_append_only',
  ]);

  // The rules that make the head describe a chain something could actually
  // produce. Listed by name rather than by count so a future rename fails here
  // instead of quietly reducing what the rollback proves.
  for (const name of [
    'audit_chain_head_scope_shape',
    'audit_chain_head_month_is_first_day',
    'audit_chain_head_state',
    'audit_chain_head_segment_start_ordered',
    'audit_chain_head_single_record_segment',
    'audit_chain_head_hash_is_sha256',
  ]) {
    assert.ok(constraints.includes(name), `${name} is not asserted by the verifier`);
  }
});

test('every AUD-003 object the verifier asserts is created by the AUD-003 migration', () => {
  const sql = aud003('migration.sql');
  const added = [
    'audit_chain_head',
    'audit_chain_head_forward_only',
    'audit_chain_head_no_truncate',
    'audit_chain_head_month_idx',
    'audit_event_chain_idx',
    'audit_chain_scope',
    'refuse_chain_head_regression',
    'audit_chain_head_scope_shape',
    'audit_chain_head_month_is_first_day',
    'audit_chain_head_state',
    'audit_chain_head_segment_start_ordered',
    'audit_chain_head_single_record_segment',
    'audit_chain_head_hash_is_sha256',
  ];

  for (const name of added) {
    assert.match(
      sql,
      new RegExp(`(CREATE (TABLE|TYPE|INDEX|TRIGGER|FUNCTION)|CONSTRAINT) ${name}\\b`),
    );
  }
});

test('every AUD-003 object the verifier asserts is dropped by its down script', () => {
  const down = aud003('down.sql');

  // The CHECK constraints are columns of the table and go with it; the
  // triggers, the index, the enum and the table itself each need their own
  // statement, and a missing one is a `down` that leaves an object the second
  // `up` would then fail to create.
  for (const statement of [
    /DROP TRIGGER IF EXISTS audit_chain_head_no_truncate\b/,
    /DROP TRIGGER IF EXISTS audit_chain_head_forward_only\b/,
    /DROP INDEX IF EXISTS audit_chain_head_month_idx\b/,
    /DROP TABLE IF EXISTS audit_chain_head\b/,
    /DROP FUNCTION IF EXISTS refuse_chain_head_regression\(\)/,
    /DROP TYPE IF EXISTS audit_chain_scope\b/,
    /DROP INDEX IF EXISTS audit_event_chain_idx\b/,
  ]) {
    assert.match(down, statement);
  }

  // And the row that makes the forward migration re-appliable. Without it an
  // up → down → up cycle ends without the head table it is meant to restore,
  // and the verifier's second `up` would apply nothing.
  assert.match(down, /DELETE FROM "_prisma_migrations"[\s\S]*20260910120000_audit_chain_head/);
});

// ---------------------------------------------------------------------------
// Every service's list, against its own migrations
// ---------------------------------------------------------------------------

test('no expected object names an object no migration creates', () => {
  for (const [service, expected] of Object.entries(EXPECTED)) {
    const sql = migrationSql(service);
    const names = [
      ...expected.tables,
      ...expected.triggers,
      ...expected.constraints,
      ...(expected.indexes ?? []),
      ...(expected.types ?? []),
      ...(expected.functions ?? []),
    ];

    for (const name of names) {
      assert.ok(
        sql.includes(name),
        `${service}-service: "${name}" is asserted by the verifier but appears in no migration`,
      );
    }
    for (const [migration, check] of Object.entries(expected.migrationContracts ?? {})) {
      const dir = join(ROOT, 'services', `${service}-service`, 'prisma', 'migrations', migration);
      const forward = readFileSync(join(dir, 'migration.sql'), 'utf8');
      const down = readFileSync(join(dir, 'down.sql'), 'utf8');
      assert.deepEqual(check(forward, down), [], migration);
    }
  }
});

// ---------------------------------------------------------------------------
// notification-service — NTF-001's initial migration
// ---------------------------------------------------------------------------

const NTF_001 = '20260917090000_init_notification';

function ntf001(file) {
  return readFileSync(
    join(ROOT, 'services', 'notification-service', 'prisma', 'migrations', NTF_001, file),
    'utf8',
  );
}

test('the notification dedupe foreign key is deferred, and the verifier names it', () => {
  // The consumer decides "fresh window or repeat" in one statement that names
  // the intent it is about to write. Only a deferred check lets that statement
  // precede the row; an immediate one would refuse every ingest. Asserted on
  // the SQL because a table-only check could not tell the two apart.
  const up = ntf001('migration.sql');
  assert.match(
    up,
    /ADD CONSTRAINT "notification_dedupe_intent_id_fkey"[\s\S]*?DEFERRABLE INITIALLY DEFERRED/,
  );
  assert.ok(EXPECTED.notification.constraints.includes('notification_dedupe_intent_id_fkey'));
});

test('every notification object the verifier asserts is created by a notification migration and dropped by its down script', () => {
  // Every migration's SQL, concatenated: NTF-001's tables and enums, and the
  // trigger pairs NTF-001 and NTF-002 each add.
  const up = migrationSql('notification');
  const down = migrationSql('notification', 'down.sql');
  const { tables, triggers, functions, types } = EXPECTED.notification;

  for (const name of [...tables, ...types]) {
    assert.ok(up.includes(`"${name}"`), `${name} is not created by ${NTF_001}`);
    assert.match(
      down,
      new RegExp(`DROP (TABLE|TYPE) IF EXISTS "${name}"`),
      `${name} is not dropped by down.sql`,
    );
  }
  for (const name of triggers) {
    assert.match(down, new RegExp(`DROP TRIGGER IF EXISTS "${name}"`));
  }
  for (const name of functions) {
    assert.match(up, new RegExp(`CREATE OR REPLACE FUNCTION ${name}\\(\\)`));
    assert.match(down, new RegExp(`DROP FUNCTION IF EXISTS ${name}\\(\\)`));
  }
  // NTF-004 widened an existing enum instead of creating a type, which the
  // loop above cannot see: `notification_channel` is created by NTF-001 and
  // dropped by its down script whether or not `EMAIL` was ever added to it.
  for (const [type, value] of EXPECTED.notification.enumValues) {
    assert.match(up, new RegExp(`ALTER TYPE "${type}" ADD VALUE IF NOT EXISTS '${value}'`));
    // PostgreSQL cannot drop an enum value, so the only honest reversal is a
    // rebuild — and a rebuild that forgot to move a column would leave the
    // schema unusable rather than merely un-reversed.
    assert.match(down, new RegExp(`ALTER TYPE "${type}" RENAME TO`));
    assert.match(down, new RegExp(`CREATE TYPE "${type}" AS ENUM`));
  }

  assert.match(
    down,
    new RegExp(`DELETE FROM "_prisma_migrations" WHERE "migration_name" = '${NTF_001}'`),
  );
  // NTF-002's migration is a trigger pair and nothing else, so an inventory
  // that did not name both would make that whole migration invisible to the
  // up → down → up proof.
  assert.ok(EXPECTED.notification.triggers.includes('in_app_notification_state_write_once'));
  assert.ok(EXPECTED.notification.functions.includes('refuse_in_app_state_regression'));
  assert.match(
    down,
    /DELETE FROM "_prisma_migrations" WHERE "migration_name" = '20260917150000_in_app_read_state_write_once'/,
  );
});

/**
 * This assertion used to say the opposite, and the change is the point.
 *
 * notification-service had no outbox because it consumed events and published
 * none. `NTF-002`'s audit events gave it one, which put it in front of
 * `verify-outbox-claim-migration.mjs`'s discovery guard — a guard whose whole
 * job is to refuse a service that owns an outbox and is checked by nothing. It
 * did exactly that, in CI, on the first push of this change.
 *
 * The outbox arrived in a migration of its own rather than under the shared
 * names that verifier addresses, so it is accounted for the way supplier's is:
 * named in `FOLDED_INITIAL_MIGRATION` with the gate that does check it, and
 * listed in `EXPECTED.notification` so that gate really does.
 */
test('the notification outbox is verified by this gate, since the claim verifier defers to it', () => {
  const schema = readFileSync(
    join(ROOT, 'services', 'notification-service', 'prisma', 'schema.prisma'),
    'utf8',
  );
  assert.match(schema, /model\s+OutboxMessage\b/);

  // The two tables, so a down script that forgot them fails the round trip.
  assert.ok(EXPECTED.notification.tables.includes('outbox_message'));
  assert.ok(EXPECTED.notification.tables.includes('outbox_stream_sequence'));

  // The same five claim constraints supplier is checked against. Listing the
  // tables alone would pass a table check while leaving an outbox that
  // enforces nothing.
  for (const constraint of [
    'ck_outbox_claim_triple',
    'ck_outbox_claim_count_nonneg',
    'ck_outbox_attempts_nonneg',
    'ck_outbox_published_is_clean',
    'ck_outbox_next_attempt_requires_failure',
  ]) {
    assert.ok(
      EXPECTED.notification.constraints.includes(constraint),
      `EXPECTED.notification must check ${constraint}`,
    );
  }
});

// ---------------------------------------------------------------------------
// The AUD-003 correction index
// ---------------------------------------------------------------------------
//
// `20260912120000_audit_event_correction_index` adds one index and nothing
// else, which is precisely the shape this harness was blind to. An index the
// `EXPECTED` map does not name is an index the up assertion never looks for,
// the down assertion never misses, and the second `up` never has to restore —
// so a `down.sql` that drops the index but leaves its `_prisma_migrations` row
// behind produces a green run over a schema that is missing the index for good.
// Both halves are asserted here: the name is in the inventory, and the down
// script removes its own ledger row.

const CORRECTION_INDEX_MIGRATION = '20260912120000_audit_event_correction_index';

function auditMigration(name, file) {
  return readFileSync(
    join(ROOT, 'services', 'audit-service', 'prisma', 'migrations', name, file),
    'utf8',
  );
}

test('the audit entry names the correction index AUD-003 adds', () => {
  assert.ok(
    EXPECTED.audit.indexes.includes('audit_event_correction_idx'),
    'audit_event_correction_idx is not asserted by the verifier, so the reversibility ' +
      'gate cannot notice it going missing',
  );
});

test('the correction index migration creates the index the verifier asserts', () => {
  assert.match(
    auditMigration(CORRECTION_INDEX_MIGRATION, 'migration.sql'),
    /CREATE INDEX audit_event_correction_idx\b/,
  );
});

test('the correction index down script drops the index and its own ledger row', () => {
  const down = auditMigration(CORRECTION_INDEX_MIGRATION, 'down.sql');

  assert.match(down, /DROP INDEX IF EXISTS audit_event_correction_idx\b/);
  assert.match(
    down,
    new RegExp(`DELETE FROM "_prisma_migrations"[\\s\\S]*${CORRECTION_INDEX_MIGRATION}`),
    'the down script leaves its _prisma_migrations row behind, so `migrate deploy` ' +
      'considers the migration applied and the second `up` restores nothing',
  );
});

test('every audit migration reverses its own ledger row, and only its own', () => {
  const dir = join(ROOT, 'services', 'audit-service', 'prisma', 'migrations');
  const names = readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();

  assert.ok(names.length > 0);

  for (const name of names) {
    const down = auditMigration(name, 'down.sql');
    const deleted = [...down.matchAll(/"migration_name"\s*=\s*'([^']+)'/g)].map((m) => m[1]);

    assert.deepEqual(
      deleted,
      [name],
      `${name}/down.sql must delete exactly its own _prisma_migrations row`,
    );
  }
});

// ---------------------------------------------------------------------------
// Platform-wide: every migration is reversible, and every service is verified
// ---------------------------------------------------------------------------

/** Every service directory that ships Prisma migrations. */
function servicesWithMigrations() {
  return readdirSync(join(ROOT, 'services'), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .filter((dir) => {
      try {
        return readdirSync(join(ROOT, 'services', dir, 'prisma', 'migrations')).length > 0;
      } catch {
        return false;
      }
    })
    .map((dir) => dir.replace(/-service$/, ''))
    .sort();
}

function migrationNames(service) {
  const dir = join(ROOT, 'services', `${service}-service`, 'prisma', 'migrations');
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

test('every migration of every service has a down.sql', () => {
  // The six initial migrations that had none put five whole services beyond
  // the reversibility gate; this keeps a seventh from joining them silently.
  const missing = servicesWithMigrations().flatMap((service) =>
    migrationNames(service)
      .filter((name) => {
        try {
          readFileSync(
            join(ROOT, 'services', `${service}-service`, 'prisma', 'migrations', name, 'down.sql'),
          );
          return false;
        } catch {
          return true;
        }
      })
      .map((name) => `${service}/${name}`),
  );
  assert.deepEqual(missing, []);
});

/** SQL with its comments removed, so a commented-out statement never counts. */
function withoutComments(sql) {
  return sql.replace(/\/\*[\s\S]*?\*\//g, '').replace(/--[^\n]*/g, '');
}

// PostgreSQL resolves the unquoted lowercase column to the same identifier.
const LEDGER_PREDICATE = /(?:"migration_name"|\bmigration_name)\s*=\s*'([^']+)'/g;
const LEDGER_DELETE = new RegExp(
  String.raw`^\s*DELETE\s+FROM\s+"_prisma_migrations"\s+WHERE\s+${LEDGER_PREDICATE.source}\s*;`,
  'gim',
);

/**
 * The names a script deletes from the ledger — only real `DELETE FROM
 * "_prisma_migrations" WHERE "migration_name" = '…'` statements, one or two
 * lines, outside comments.
 */
function ledgerDeletes(sql) {
  return [...withoutComments(sql).matchAll(LEDGER_DELETE)].map((m) => m[1]);
}

test('every down.sql of every service deletes exactly its own ledger row', () => {
  // supplier's blank-text hardening was the one that did not: after a
  // whole-chain rollback its row survived, `migrate deploy` skipped it, and
  // the weaker predicates came back under the same names.
  //
  // A DELETE, not merely the name next to a `migration_name` predicate (Codex
  // post-merge review of #105, finding 4): an UPDATE that marks the row rolled
  // back, or a SELECT, names it just as well and removes nothing.
  for (const service of servicesWithMigrations()) {
    for (const name of migrationNames(service)) {
      const down = readFileSync(
        join(ROOT, 'services', `${service}-service`, 'prisma', 'migrations', name, 'down.sql'),
        'utf8',
      );
      assert.deepEqual(ledgerDeletes(down), [name], `${service}/${name}/down.sql`);
      const named = [...withoutComments(down).matchAll(LEDGER_PREDICATE)];
      assert.equal(
        named.length,
        1,
        `${service}/${name}/down.sql touches the ledger other than by its one DELETE`,
      );
    }
  }
});

test('the ledger-delete matcher accepts only a real DELETE of the row', () => {
  const row = `"_prisma_migrations" WHERE "migration_name" = '20260101000000_a';`;
  assert.deepEqual(ledgerDeletes(`DELETE FROM ${row}`), ['20260101000000_a']);
  const unquoted = row.replace('"migration_name"', 'migration_name');
  assert.deepEqual(ledgerDeletes(`DELETE FROM ${unquoted}`), ['20260101000000_a']);
  assert.equal(
    [...`DELETE FROM ${row}\nSELECT 1 FROM ${unquoted}`.matchAll(LEDGER_PREDICATE)].length,
    2,
  );
  for (const column of ['other_migration_name', 'migration_name"', '"migration_name']) {
    assert.deepEqual(ledgerDeletes(`DELETE FROM ${row.replace('"migration_name"', column)}`), []);
  }
  assert.deepEqual(ledgerDeletes(`DELETE FROM ${unquoted.replace(';', ' OR true;')}`), []);
  assert.deepEqual(
    ledgerDeletes(
      `DELETE FROM "_prisma_migrations"\n WHERE "migration_name" = '20260101000000_a';`,
    ),
    ['20260101000000_a'],
  );
  assert.deepEqual(
    ledgerDeletes(
      `UPDATE "_prisma_migrations" SET rolled_back_at = now() WHERE "migration_name" = '20260101000000_a';`,
    ),
    [],
  );
  assert.deepEqual(ledgerDeletes(`SELECT 1 FROM ${row}`), []);
  assert.deepEqual(ledgerDeletes(`-- DELETE FROM ${row}`), []);
  assert.deepEqual(ledgerDeletes(`/* DELETE FROM ${row} */`), []);
});

// ---------------------------------------------------------------------------
// Extensions (Codex post-merge review of #105, finding 3)
// ---------------------------------------------------------------------------

/** Extension names a script creates, and names it drops, outside comments. */
function extensionStatements(sql) {
  const text = withoutComments(sql);
  const names = (pattern) => [...text.matchAll(pattern)].map((m) => m[1].replaceAll('"', ''));
  return {
    created: names(/CREATE\s+EXTENSION\s+(?:IF\s+NOT\s+EXISTS\s+)?("?[a-z0-9_]+"?)/gi),
    dropped: names(/DROP\s+EXTENSION\s+(?:IF\s+EXISTS\s+)?("?[a-z0-9_]+"?)/gi),
  };
}

test('an extension a migration creates is dropped by its down.sql or kept by a named allowance', () => {
  for (const service of servicesWithMigrations()) {
    const kept = EXPECTED[service].keptExtensions ?? {};
    for (const name of migrationNames(service)) {
      const dir = join(ROOT, 'services', `${service}-service`, 'prisma', 'migrations', name);
      const up = extensionStatements(readFileSync(join(dir, 'migration.sql'), 'utf8'));
      const down = extensionStatements(readFileSync(join(dir, 'down.sql'), 'utf8'));
      for (const extension of up.created) {
        assert.ok(
          down.dropped.includes(extension) || (kept[name] ?? []).includes(extension),
          `${service}/${name} creates ${extension}; its down.sql must drop it, or ` +
            `EXPECTED.${service}.keptExtensions must name it for this migration`,
        );
      }
    }
  }
});

test('every kept-extension allowance is for an extension its migration creates and its down keeps', () => {
  // The allowance cannot be required to match at run time — whether
  // `IF NOT EXISTS` created anything depends on the cluster — so it is pinned
  // here: it may not outlive the statement that justifies it.
  for (const [service, entry] of Object.entries(EXPECTED)) {
    for (const [name, extensions] of Object.entries(entry.keptExtensions ?? {})) {
      const dir = join(ROOT, 'services', `${service}-service`, 'prisma', 'migrations', name);
      const up = extensionStatements(readFileSync(join(dir, 'migration.sql'), 'utf8'));
      const down = extensionStatements(readFileSync(join(dir, 'down.sql'), 'utf8'));
      for (const extension of extensions) {
        assert.ok(
          up.created.includes(extension),
          `${service}/${name} does not create ${extension}`,
        );
        assert.ok(
          !down.dropped.includes(extension),
          `${service}/${name} drops ${extension} after all`,
        );
      }
    }
  }
});

test('the only kept-extension allowances are economic and organization btree_gist, marketplace pg_trgm', () => {
  const allowances = Object.entries(EXPECTED).flatMap(([service, entry]) =>
    Object.entries(entry.keptExtensions ?? {}).flatMap(([name, extensions]) =>
      extensions.map((extension) => `${service}/${name}: ${extension}`),
    ),
  );
  assert.deepEqual(allowances, [
    'economic/20261016120000_commission_business_lines: btree_gist',
    'marketplace/20260829185748_init_marketplace: pg_trgm',
    'organization/20260925150000_policy_timeline_and_primary_contact: btree_gist',
  ]);
});

test('the snapshot lists every extension with its version and schema, unstripped', () => {
  const sql = snapshotQuery('migration_check');
  assert.match(sql, /FROM pg_extension e JOIN pg_namespace n ON n\.oid = e\.extnamespace/);
  assert.match(sql, /'extension ' \|\| e\.extname \|\| ' version=' \|\| e\.extversion/);
  // Outside the stripped items: a scratch database's target schema is public,
  // and stripping `public.` there would rename every extension's schema.
  assert.match(sql, /AS item FROM items\s+UNION ALL[\s\S]*FROM pg_extension/);
  // The schema under test reads `(target)`; any other schema by its name.
  assert.match(
    sql,
    /CASE WHEN n\.nspname IN \('migration_check', 'migration_check'\) THEN '\(target\)'\s+ELSE n\.nspname END/,
  );
  // In a scratch database the target's deploy puts extensions in public.
  assert.match(
    snapshotQuery('migration_check_ref', 'public'),
    /IN \('migration_check_ref', 'public'\)/,
  );
  assert.throws(() => snapshotQuery('migration_check', 'bad"home'));
});

test('a kept extension is excused by exact name, and only as its exact post-deploy row', () => {
  const script = assertSnapshotScript('meta', 'after:m1', 'target', 'down: m1', undefined, {
    keptExtensions: ['btree_gist'],
    keptFrom: 'post-up',
  });
  assert.match(script, /split_part\(u, ' ', 1\) = 'extension'/);
  assert.match(script, /split_part\(u, ' ', 2\) = ANY \(ARRAY\['btree_gist'\]::text\[\]\)/);
  // The whole row — name, version and schema — must be one recorded after deploy.
  assert.match(script, /AND u IN \(SELECT item FROM "meta"\.snapshot WHERE label = 'post-up'\)/);
  assert.doesNotMatch(script, /LIKE/);
  // No allowance: an empty list, so every extension difference fails.
  assert.match(
    assertSnapshotScript('meta', 'after:m1', 'target', 'ctx'),
    /ANY \(ARRAY\[\]::text\[\]\)/,
  );
  assert.throws(() =>
    assertSnapshotScript('meta', 'l', 'target', 'ctx', undefined, {
      keptExtensions: ["x' OR 1=1"],
      keptFrom: 'post-up',
    }),
  );
  // An allowance without the state it must match is refused, not widened.
  assert.throws(
    () =>
      assertSnapshotScript('meta', 'l', 'target', 'ctx', undefined, { keptExtensions: ['citext'] }),
    /needs keptFrom/,
  );
});

// CI runs the whole-chain check as a matrix of shards (task 082), so a service
// is verified there only if a shard lists it; `test:migration` is the same set
// in one sequence, for a developer. Both are read here, from the files CI and a
// developer run.
function migrationGate() {
  const workflow = parseYaml(readFileSync(join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf8'));
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  return { workflow, testMigration: pkg.scripts['test:migration'] };
}

const gateProblems = ({ workflow, testMigration }) =>
  checkMigrationReversibility(workflow, { services: servicesWithMigrations(), testMigration });

test('every service with migrations is in EXPECTED, in one CI shard and in test:migration', () => {
  for (const service of servicesWithMigrations()) {
    assert.ok(EXPECTED[service], `${service} has no EXPECTED entry`);
  }
  assert.deepEqual(gateProblems(migrationGate()), []);
  assert.deepEqual(
    chainShards(migrationGate().workflow)
      .flatMap((shard) => shard.services)
      .sort(),
    servicesWithMigrations(),
  );
});

test('the migration gate refuses a shard list, job or aggregate that would verify less', () => {
  const refuses = (mutate, pattern) => {
    const gate = structuredClone(migrationGate());
    mutate(gate, gate.workflow.jobs);
    const problems = gateProblems(gate);
    assert.ok(
      problems.some((problem) => pattern.test(problem)),
      `expected ${pattern}, got:\n${problems.join('\n')}`,
    );
  };
  const include = (jobs) => jobs[CHAIN_JOB].strategy.matrix.include;
  const step = (job, name) => job.steps.find((candidate) => candidate.name === name);
  const dropped = (services, name) =>
    services
      .split(/\s+/)
      .filter((service) => service !== name)
      .join(' ');

  // A service dropped from its shard, moved into a second one, or a shard emptied.
  refuses((_, jobs) => {
    const entry = include(jobs).find((candidate) => candidate.services.includes('economic'));
    entry.services = dropped(entry.services, 'economic');
  }, /^economic has migrations and is in no shard/);
  refuses((_, jobs) => {
    include(jobs)[1].services += ' ' + include(jobs)[0].services.split(' ')[0];
  }, /is in shards/);
  refuses((_, jobs) => {
    include(jobs)[0].services = '';
  }, /lists no services/);
  refuses((_, jobs) => {
    include(jobs)[0].services += ' payments';
  }, /lists payments, which is not a service with migrations/);
  refuses((_, jobs) => {
    jobs[CHAIN_JOB].strategy.matrix.extra = ['a', 'b'];
  }, /beside include/);
  // The whole chain no longer run, or run so that a failure passes.
  refuses((_, jobs) => {
    step(jobs[CHAIN_JOB], 'Migration reversibility, whole chain').run += ' || true';
  }, /whole chain" must run exactly/);
  refuses((_, jobs) => {
    step(jobs[CHAIN_JOB], 'Migration reversibility, whole chain')['continue-on-error'] = true;
  }, /sets continue-on-error/);
  refuses((_, jobs) => {
    delete step(jobs[CHAIN_JOB], 'Migration reversibility, whole chain').env.MIGRATION_SERVICES;
  }, /must set MIGRATION_SERVICES/);
  // A shell that does not stop at a failed command (round 2 on #376): on the
  // step, as the job's default, or as the workflow's.
  const noErrexit = 'bash {0}';
  refuses((_, jobs) => {
    step(jobs[CHAIN_JOB], 'Migration reversibility, whole chain').shell = noErrexit;
  }, /whole chain" runs under "bash \{0\}" \(its shell\)/);
  refuses((_, jobs) => {
    step(jobs[GUARDS_JOB], 'Migration reversibility, by-name verifiers').shell = noErrexit;
  }, /by-name verifiers" runs under "bash \{0\}" \(its shell\)/);
  refuses((_, jobs) => {
    jobs[CHAIN_JOB].defaults = { run: { shell: noErrexit } };
  }, /whole chain" runs under "bash \{0\}" \(the job's defaults\.run\.shell\)/);
  refuses((_, jobs) => {
    jobs[GUARDS_JOB].defaults = { run: { shell: 'sh {0}' } };
  }, /by-name verifiers" runs under "sh \{0\}" \(the job's defaults\.run\.shell\)/);
  refuses((gate) => {
    gate.workflow.defaults = { run: { shell: noErrexit } };
  }, /whole chain" runs under "bash \{0\}" \(the workflow's defaults\.run\.shell\)/);
  refuses((gate) => {
    gate.workflow.defaults = { run: { shell: noErrexit } };
  }, /by-name verifiers" runs under "bash \{0\}" \(the workflow's/);
  // A step's own errexit shell is not overridden by an unsafe default above it.
  refuses((gate, jobs) => {
    jobs[CHAIN_JOB].defaults = { run: { shell: noErrexit } };
    step(jobs[CHAIN_JOB], 'Migration reversibility, whole chain').shell = 'bash -e {0}';
  }, /"Apply migrations" runs under "bash \{0\}"/);
  // A by-name verifier or a database guard dropped, or run before what it reads.
  refuses((_, jobs) => {
    const verifiers = step(jobs[GUARDS_JOB], 'Migration reversibility, by-name verifiers');
    verifiers.run = verifiers.run.replace(/.*--in-place.*\n/, '');
  }, /by-name verifiers" must run exactly/);
  refuses((_, jobs) => {
    const steps = jobs[GUARDS_JOB].steps;
    steps.splice(
      steps.findIndex(
        (candidate) => candidate.name === 'Demo seeds refuse outside development and test',
      ),
      1,
    );
  }, /does not run "Demo seeds refuse/);
  refuses((_, jobs) => {
    const steps = jobs[GUARDS_JOB].steps;
    const at = steps.findIndex((candidate) => candidate.name === 'Apply migrations');
    steps.push(...steps.splice(at, 1));
  }, /out of order|must be its last step/);
  refuses((_, jobs) => {
    delete step(jobs[GUARDS_JOB], 'Migration verifier library, against PostgreSQL').env
      .MIGRATION_LIB_TEST_DATABASE_REQUIRED;
  }, /must set MIGRATION_LIB_TEST_DATABASE_REQUIRED/);
  // The required check passing without every job here.
  refuses((_, jobs) => {
    jobs[AGGREGATE_JOB].needs = [CHAIN_JOB];
  }, /must need exactly/);
  refuses((_, jobs) => {
    delete jobs[AGGREGATE_JOB].if;
  }, /must run if/);
  refuses((_, jobs) => {
    jobs[AGGREGATE_JOB].name = 'Migration reversibility';
  }, /must be named "Migration reversibility and database guards"/);
  refuses((_, jobs) => {
    jobs[AGGREGATE_JOB].steps[0].run = jobs[AGGREGATE_JOB].steps[0].run.replace(
      'needs[name].result !== "success"',
      'needs[name].result === "failure"',
    );
  }, /passes when migration-reversibility-chain skipped/);
  // The developer's full run losing a service or a by-name verifier.
  refuses((gate) => {
    gate.testMigration = gate.testMigration.replace(
      'node scripts/verify-migration-reversible.mjs analytics && ',
      '',
    );
  }, /^analytics is not in the root test:migration chain/);
  refuses((gate) => {
    gate.testMigration = gate.testMigration.replace(
      ' && node scripts/verify-audit-correction-command-migration.mjs',
      '',
    );
  }, /test:migration must end with/);
});

test('a shard, services or run that YAML builds as a mapping is a problem, not a crash', () => {
  // `String({ toString: 'x' })` throws; the gate turns the value into text itself.
  const odd = { toString: 'x' };
  const gate = structuredClone(migrationGate());
  const chain = gate.workflow.jobs[CHAIN_JOB];
  chain.strategy.matrix.include[0].shard = odd;
  chain.strategy.matrix.include[0].services = '';
  chain.strategy.matrix.include[1].services = odd;
  const guards = gate.workflow.jobs[GUARDS_JOB];
  guards.steps.find((candidate) => candidate.run).run = odd;
  let problems;
  assert.doesNotThrow(() => (problems = gateProblems(gate)));
  assert.ok(
    problems.some((problem) => /which is not a service with migrations/.test(problem)),
    problems.join('\n'),
  );
  assert.ok(
    problems.some((problem) => /shard \{"toString":"x"\} lists no services/.test(problem)),
    problems.join('\n'),
  );
});

test('the gate accepts every shell that stops at a failed command, wherever it is set', () => {
  for (const shell of ['bash', 'bash -e {0}', 'bash --noprofile --norc -eo pipefail {0}']) {
    const gate = structuredClone(migrationGate());
    gate.workflow.defaults = { run: { shell } };
    gate.workflow.jobs[GUARDS_JOB].defaults = { run: { shell } };
    for (const candidate of gate.workflow.jobs[CHAIN_JOB].steps) {
      if ('run' in candidate) candidate.shell = shell;
    }
    assert.deepEqual(gateProblems(gate), [], shell);
  }
});

// The guard pins the commands and refuses a shell without errexit; this runs
// the pinned scripts themselves, as CI's run steps hold them, under such a
// shell anyway, with a verifier failing in the middle: each must still fail,
// and run nothing after it.
function runWithFailingVerifier(run, failing, env = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'migration-loop-'));
  try {
    const bin = join(directory, 'bin');
    mkdirSync(bin);
    const log = join(directory, 'ran');
    writeFileSync(log, '');
    // `node` that records its arguments and fails for the one named.
    writeFileSync(
      join(bin, 'node'),
      '#!/bin/sh\nprintf \'%s\\n\' "$*" >> "$RAN_LOG"\n' +
        'case "$*" in *"$FAILING"*) exit 3 ;; esac\nexit 0\n',
    );
    chmodSync(join(bin, 'node'), 0o755);
    const script = join(directory, 'step.sh');
    writeFileSync(script, run);
    // `bash {0}`: what GitHub runs for that shell, no -e, no pipefail.
    const outcome = spawnSync('bash', [script], {
      env: { PATH: `${bin}:/usr/bin:/bin`, RAN_LOG: log, FAILING: failing, ...env },
      encoding: 'utf8',
      timeout: 10_000,
    });
    assert.ifError(outcome.error);
    return { status: outcome.status, ran: readFileSync(log, 'utf8').split('\n').filter(Boolean) };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

test('a failed verifier mid-run fails the step even under a shell without errexit', () => {
  const { workflow } = migrationGate();
  const runOf = (job, name) => workflow.jobs[job].steps.find((step) => step.name === name).run;
  const chain = runOf(CHAIN_JOB, 'Migration reversibility, whole chain');
  const byName = runOf(GUARDS_JOB, 'Migration reversibility, by-name verifiers');
  const services = { MIGRATION_SERVICES: 'document economic notification procurement' };

  const passing = runWithFailingVerifier(chain, 'nothing-fails', services);
  assert.equal(passing.status, 0);
  assert.equal(passing.ran.length, 4);

  const chainFailed = runWithFailingVerifier(chain, 'economic', services);
  assert.notEqual(chainFailed.status, 0, 'economic failed, the shard passed');
  assert.deepEqual(chainFailed.ran, [
    'scripts/verify-migration-reversible.mjs document',
    'scripts/verify-migration-reversible.mjs economic',
  ]);
  assert.notEqual(
    runWithFailingVerifier(chain, 'nothing-fails', { MIGRATION_SERVICES: '' }).status,
    0,
  );

  const byNameFailed = runWithFailingVerifier(byName, 'verify-security-event-outbox-migration');
  assert.notEqual(byNameFailed.status, 0, 'the security-event verifier failed, the step passed');
  assert.deepEqual(
    byNameFailed.ran,
    BY_NAME_COMMANDS.slice(0, 2).map((c) => c.slice('node '.length)),
  );
  assert.equal(runWithFailingVerifier(byName, 'nothing-fails').status, 0);

  // The harness tells: round 1's loop, without `|| exit 1`, passes here.
  const round1 = chain.replaceAll(' || exit 1', '');
  assert.equal(runWithFailingVerifier(round1, 'economic', services).status, 0);
});

// ---------------------------------------------------------------------------
// The exact-inverse builders (behaviour is proven against PostgreSQL by the
// CLI; these pin the parts that are pure)
// ---------------------------------------------------------------------------

test('snapshotQuery reads only the named schema and strips its name', () => {
  const sql = snapshotQuery('migration_check');
  assert.match(sql, /nspname = 'migration_check'/);
  assert.match(sql, /'"migration_check"\.', ''/);
  assert.match(sql, /'migration_check\.', ''/);
  // Extension members and the ledger are excluded, not compared.
  assert.match(sql, /deptype = 'e'/);
  assert.match(sql, /relname = '_prisma_migrations'/);
});

/** The gates as the migrations write them: `CREATE FUNCTION name(args)` … `$$body$$`. */
function gateDefinitions(service) {
  const text = readFileSync(
    `services/${service}/prisma/migrations/20261109120000_guards_read_committed/migration.sql`,
    'utf8',
  );
  return [
    ...text.matchAll(
      /^CREATE FUNCTION (read_committed_xact_lock\w*)\(([^)]*)\)[\s\S]*?\$\$([\s\S]*?)\$\$ LANGUAGE plpgsql VOLATILE;/gm,
    ),
  ].map(([statement, name, args, body]) => ({ statement, name, args, body }));
}

test('advisoryLockGateScript binds each gate to its signature, attributes and body; nothing else is exempt (FU-268, #1016 r1 F2)', () => {
  const sql = advisoryLockGateScript('migration_check');
  // Each reviewed gate is the body the migrations write, in both services that have one.
  const md5 = (text) => createHash('md5').update(text).digest('hex');
  for (const service of ['economic-service', 'inventory-service']) {
    for (const { name, args, body } of gateDefinitions(service)) {
      const signature = `${name}(${args.replace(/BIGINT/g, 'bigint').replace(/INTEGER/g, 'integer')})`;
      assert.ok(
        ADVISORY_LOCK_GATES.some((gate) => gate.signature === signature && gate.md5 === md5(body)),
        `${service} ${signature}`,
      );
    }
  }
  for (const { signature, md5: hash } of ADVISORY_LOCK_GATES) {
    assert.ok(sql.includes(`('${signature}', '${hash}')`), signature);
  }
  // By the attributes and body reviewed, in any schema (the deployed `public` holds the same
  // gate); a name alone or a text in the body is not one, and a gate's name on anything else is
  // refused.
  assert.match(
    sql,
    /p\.prokind = 'f' AND NOT p\.prosecdef AND NOT p\.proretset AND p\.proconfig IS NULL/,
  );
  assert.match(sql, /pg_catalog\.md5\(p\.prosrc\)\) IN \(/);
  assert.match(
    sql,
    /WHEN p\.proname IN \('read_committed_xact_lock', 'read_committed_xact_lock_shared'\)/,
  );
  assert.doesNotMatch(sql, /position\(/);
  // Every schema but the catalogues, every routine's whole definition (a SQL-standard body too),
  // and every other stored expression.
  assert.doesNotMatch(sql, /pronamespace = 'migration_check'/);
  assert.match(sql, /pg_get_functiondef\(p\.oid\)/);
  for (const what of [
    'pg_get_ruledef',
    'pg_attrdef',
    'pg_get_constraintdef',
    'pg_policy',
    'pg_get_triggerdef',
    'pg_get_indexdef',
  ]) {
    assert.ok(sql.includes(what), what);
  }
  // What it cannot read is refused: U&"…" names, UESCAPE, and SQL text a routine executes.
  assert.ok(sql.includes(String.raw`pg_(try_)?advisory_|u&"|\muescape\M|`));
  assert.ok(sql.includes(String.raw`(routine AND def ~* '\mexecute\M')`));
  assert.throws(() => advisoryLockGateScript('bad"schema'));
});

test('the builders refuse identifiers that would have to be quoted into SQL', () => {
  assert.throws(() => snapshotQuery('bad"schema'));
  assert.throws(() => recordSnapshotScript('meta', "x'; DROP TABLE t; --", 'ref'));
  assert.throws(() => assertSnapshotScript('meta', 'a b', 'ref', 'ctx'));
  assert.throws(() => ledgerAssertionScript(["m'1"], 'ctx'));
});

test('an allowance is escaped, and required to match rather than merely tolerated', () => {
  const script = assertSnapshotScript('meta', 'after:m1', 'target', "down: it's", {
    missing: [`constraint t.c CHECK ((s = 'A'::"E"))`],
    unexpected: [],
  });
  assert.match(script, /'constraint t\.c CHECK \(\(s = ''A''::"E"\)\)'/);
  assert.match(script, /<@ missing/);
  assert.match(script, /no longer matches/);
  assert.match(script, /down: it''s/);
});

test('the ledger assertion reads every row: any unfinished or rolled-back one fails', () => {
  const script = ledgerAssertionScript(['20260101000000_a', '20260102000000_b'], 'after up');
  assert.match(script, /ARRAY\['20260101000000_a', '20260102000000_b'\]/);
  assert.match(script, /WHERE finished_at IS NULL OR rolled_back_at IS NOT NULL/);
  // The compared set is every row — no filter that could hide a leftover.
  assert.match(script, /INTO actual\s+FROM "_prisma_migrations";/);
  assert.doesNotMatch(script, /finished_at IS NOT NULL AND rolled_back_at IS NULL/);
  assert.doesNotMatch(script, /still has a row/);
  assert.match(ledgerAssertionScript([], 'after the last down'), /ARRAY\[\]::text\[\]/);
});

test('after a down, the ledger assertion requires that migration to have no row at all', () => {
  const script = ledgerAssertionScript(['20260101000000_a'], 'down: b', '20260102000000_b');
  assert.match(
    script,
    /IF EXISTS \(SELECT 1 FROM "_prisma_migrations" WHERE migration_name = '20260102000000_b'\)/,
  );
  assert.match(script, /still has a row for %, in any state/);
  assert.throws(() => ledgerAssertionScript([], 'ctx', "b'; DROP TABLE x; --"));
});

test('the only inexact-inverse allowances are marketplace cancel_before_hold and construction tender_approval_insert_guards', () => {
  const allowances = Object.entries(EXPECTED).flatMap(([service, entry]) =>
    Object.keys(entry.inexactInverse ?? {}).map((name) => `${service}/${name}`),
  );
  assert.deepEqual(allowances.sort(), [
    'construction/20261004120000_tender_approval_insert_guards',
    'marketplace/20260830103500_cancel_before_hold',
  ]);
});

test('each inexact-inverse allowance only turns a validated constraint into the same one NOT VALID', () => {
  for (const [service, entry] of Object.entries(EXPECTED)) {
    for (const [name, allowance] of Object.entries(entry.inexactInverse ?? {})) {
      assert.equal(allowance.missing.length, 1, `${service}/${name}`);
      assert.equal(allowance.unexpected.length, 1, `${service}/${name}`);
      const [missing] = allowance.missing;
      const [unexpected] = allowance.unexpected;
      assert.match(missing, / valid=true$/, `${service}/${name}`);
      assert.equal(
        unexpected,
        missing
          .replace(/ deferrable=/, ' NOT VALID deferrable=')
          .replace(/ valid=true$/, ' valid=false'),
        `${service}/${name}`,
      );
      // The probe that makes the allowance necessary rolls the migration back over real rows.
      assert.equal(entry.dataRollback?.migration, name, `${service}/${name}`);
    }
  }
});

// ---------------------------------------------------------------------------
// Kept extensions against PostgreSQL (Codex review of #117, finding 4)
//
// With MIGRATION_LIB_TEST_DATABASE_URL (a role that may CREATE DATABASE, as
// the development and CI service roles may), each case runs in a throwaway
// database: record the state before, "deploy" citext at one version into the
// schema under test, record that as post-up, apply the case's "down", and
// assert. CI sets MIGRATION_LIB_TEST_DATABASE_REQUIRED=true, so there the cases
// cannot be skipped by a missing URL.
// ---------------------------------------------------------------------------

const libDatabaseUrl = process.env.MIGRATION_LIB_TEST_DATABASE_URL;
if (process.env.MIGRATION_LIB_TEST_DATABASE_REQUIRED === 'true' && !libDatabaseUrl) {
  throw new Error(
    'MIGRATION_LIB_TEST_DATABASE_REQUIRED is set but MIGRATION_LIB_TEST_DATABASE_URL is not',
  );
}

/** What the scratch databases this file creates say they are for. */
const LIB_PURPOSE = 'migration-lib-test';

/** Creates and marks this run's scratch database, the way the verifier does. */
function createAsOwner(scratch) {
  const created = createScratchDatabase(psqlRunner(libDatabaseUrl), scratch);
  assert.equal(created.ok, true, created.output);
}

/** Drops this run's scratch database the way the verifier does: marked, as its owner, never FORCE. */
function dropAsOwner(scratch, options) {
  return dropScratchDatabase(psqlRunner(libDatabaseUrl), scratch, options);
}

/** `libpqInvocation` reads the URL as given, first: only its credential-free target is edited. */
function libpqInvocationAt(url, database) {
  const { target, env } = libpqInvocation(url);
  const at = new URL(target);
  at.search = '';
  if (database) at.pathname = `/${database}`;
  return { target: at.toString(), env };
}

function psqlAt(url, script, database) {
  const { target, env } = libpqInvocationAt(url, database);
  return spawnSync('psql', [target, '-X', '-q', '-v', 'ON_ERROR_STOP=1', '-c', script], {
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
}

/** Runs `down` after a citext 1.5 "deploy", then the down-script assertion. */
function keptExtensionCase(down, keptExtensions) {
  const scratch = newScratchDatabase(LIB_PURPOSE, 'kept_ext');
  const database = scratch.name;
  const must = (result, what) => {
    if (result.status !== 0) throw new Error(`${what}: ${result.stderr}`);
  };
  createAsOwner(scratch);
  // A failed cleanup fails the test — but never hides the failure the case
  // itself hit first, which stays the one reported (review of #133, finding 3).
  let primary = null;
  try {
    const run = (script) => psqlAt(libDatabaseUrl, script, database);
    must(
      run(
        'CREATE SCHEMA target; CREATE SCHEMA elsewhere;' +
          snapshotStoreScript('meta') +
          recordSnapshotScript('meta', 'before', 'target'),
      ),
      'record before',
    );
    must(
      run(
        "CREATE EXTENSION citext VERSION '1.5' SCHEMA target;" +
          recordSnapshotScript('meta', 'post-up', 'target'),
      ),
      'deploy',
    );
    if (down) must(run(down), 'down');
    return run(
      assertSnapshotScript('meta', 'before', 'target', 'down: m1', undefined, {
        keptExtensions,
        keptFrom: 'post-up',
      }),
    );
  } catch (error) {
    primary = error;
    throw error;
  } finally {
    const dropped = dropAsOwner(scratch);
    // eslint-disable-next-line no-unsafe-finally
    if (!primary && !dropped.ok) throw new Error(`cleanup failed: ${dropped.output}`);
  }
}

test(
  'a kept extension left exactly as deployed passes',
  { skip: !libDatabaseUrl && 'MIGRATION_LIB_TEST_DATABASE_URL is not set' },
  () => {
    const result = keptExtensionCase(null, ['citext']);
    assert.equal(result.status, 0, result.stderr);
  },
);

test(
  'a kept extension left at another version fails',
  { skip: !libDatabaseUrl && 'MIGRATION_LIB_TEST_DATABASE_URL is not set' },
  () => {
    const result = keptExtensionCase("ALTER EXTENSION citext UPDATE TO '1.6';", ['citext']);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /present but not expected:\s+extension citext version=1\.6/);
  },
);

test(
  'a kept extension moved to another schema fails',
  { skip: !libDatabaseUrl && 'MIGRATION_LIB_TEST_DATABASE_URL is not set' },
  () => {
    // Left at the same version, in another schema. (Recreated rather than
    // ALTER … SET SCHEMA, which a trusted extension's members refuse to a
    // non-superuser.)
    const result = keptExtensionCase(
      "DROP EXTENSION citext; CREATE EXTENSION citext VERSION '1.5' SCHEMA elsewhere;",
      ['citext'],
    );
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /extension citext version=1\.5 schema=elsewhere/);
  },
);

test(
  'an extension left behind without an allowance fails',
  { skip: !libDatabaseUrl && 'MIGRATION_LIB_TEST_DATABASE_URL is not set' },
  () => {
    const result = keptExtensionCase(null, []);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /extension citext version=1\.5 schema=\(target\)/);
  },
);

// The review's probes (#1016 r1 F2), each accepted by the check before this round, and the
// controls, against PostgreSQL: the three gates as the migration writes them, in `target`.
const GATE_PROBES = [
  [
    'a gate whose READ COMMITTED check is only a comment',
    'refused',
    String.raw`
    CREATE OR REPLACE FUNCTION target.read_committed_xact_lock(lock_key BIGINT) RETURNS VOID AS $$
    BEGIN
      -- current_setting('transaction_isolation') 'read committed'
      PERFORM pg_catalog.pg_advisory_xact_lock(lock_key);
    END; $$ LANGUAGE plpgsql VOLATILE;`,
  ],
  [
    'a lock spelled U&"pg_\\0061dvisory_xact_lock"',
    'refused',
    String.raw`
    CREATE FUNCTION target.f(lock_key BIGINT) RETURNS VOID AS $$
    BEGIN PERFORM U&"pg_\0061dvisory_xact_lock"(lock_key); END; $$ LANGUAGE plpgsql;`,
  ],
  [
    'a SQL-standard body (prosqlbody)',
    'refused',
    String.raw`
    CREATE FUNCTION target.f(lock_key BIGINT) RETURNS VOID LANGUAGE sql
    RETURN pg_catalog.pg_advisory_xact_lock(lock_key);`,
  ],
  [
    'a lock in another schema',
    'refused',
    String.raw`
    CREATE FUNCTION elsewhere.f(lock_key BIGINT) RETURNS VOID AS $$
    BEGIN PERFORM pg_advisory_xact_lock(lock_key); END; $$ LANGUAGE plpgsql;`,
  ],
  [
    "a function with a gate's name that takes no lock, in another schema",
    'refused',
    String.raw`
    CREATE FUNCTION elsewhere.read_committed_xact_lock(lock_key BIGINT) RETURNS VOID AS $$
    BEGIN END; $$ LANGUAGE plpgsql VOLATILE;`,
  ],
  [
    'a gate with another attribute (SECURITY DEFINER)',
    'refused',
    'ALTER FUNCTION target.read_committed_xact_lock(BIGINT) SECURITY DEFINER;',
  ],
  [
    'SQL text a routine executes',
    'refused',
    String.raw`
    CREATE FUNCTION target.f() RETURNS VOID AS $$
    BEGIN EXECUTE 'SELECT pg_' || 'advisory_xact_lock(1)'; END; $$ LANGUAGE plpgsql;`,
  ],
  [
    'a view that takes the lock',
    'refused',
    'CREATE VIEW target.v AS SELECT pg_catalog.pg_advisory_xact_lock(1)::text AS locked;',
  ],
  ['control: the same gate in another schema (the deployed public)', 'accepted', 'GATE_ELSEWHERE'],
  [
    'control: a guard that locks through the gate',
    'accepted',
    String.raw`
    CREATE FUNCTION target.f(lock_key BIGINT) RETURNS VOID AS $$
    BEGIN PERFORM target.read_committed_xact_lock(lock_key); END; $$ LANGUAGE plpgsql;`,
  ],
];

for (const [label, expected, probe] of GATE_PROBES) {
  test(
    `advisoryLockGateScript against PostgreSQL: ${label} is ${expected}`,
    { skip: !libDatabaseUrl && 'MIGRATION_LIB_TEST_DATABASE_URL is not set' },
    () => {
      const scratch = newScratchDatabase(LIB_PURPOSE, 'gates');
      createAsOwner(scratch);
      let primary = null;
      try {
        const gates = gateDefinitions('economic-service').map(({ statement }) =>
          statement.replace('CREATE FUNCTION ', 'CREATE FUNCTION target.'),
        );
        const setup = psqlAt(
          libDatabaseUrl,
          'CREATE SCHEMA target; CREATE SCHEMA elsewhere;' +
            gates.join('\n') +
            (probe === 'GATE_ELSEWHERE' ? gates[0].replace('target.', 'elsewhere.') : probe),
          scratch.name,
        );
        assert.equal(setup.status, 0, setup.stderr);
        const result = psqlAt(libDatabaseUrl, advisoryLockGateScript('target'), scratch.name);
        if (expected === 'accepted') assert.equal(result.status, 0, result.stderr);
        else {
          assert.notEqual(result.status, 0);
          assert.match(
            result.stderr,
            /names an advisory lock outside the reviewed READ COMMITTED gates/,
          );
        }
      } catch (error) {
        primary = error;
        throw error;
      } finally {
        const dropped = dropAsOwner(scratch);
        // eslint-disable-next-line no-unsafe-finally
        if (!primary && !dropped.ok) throw new Error(`cleanup failed: ${dropped.output}`);
      }
    },
  );
}

// ---------------------------------------------------------------------------
// Scratch databases: created marked, dropped only if marked, as their owner
//
// CI verifies as the service roles, which own their scratch databases but are
// not superusers. `DROP DATABASE … WITH (FORCE)` failed there once (main,
// cd0c39a): FORCE must terminate every backend in the database, and a role
// that is not a superuser may terminate only its own — an autovacuum worker,
// or any other role's session, fails the whole statement with "permission
// denied to terminate process". The helper drops without FORCE (PostgreSQL
// then stops autovacuum workers itself), retries only on SQLSTATE 55006, and
// touches nothing that is not this role's marked scratch database.
// ---------------------------------------------------------------------------

test('each run gets its own scratch database name, marked with its run id and creation time', () => {
  const now = new Date('2026-09-28T08:00:00.000Z');
  const a = newScratchDatabase(LIB_PURPOSE, 'organization', { now, runId: '0123456789abcdef' });
  assert.deepEqual(a, {
    name: 'rasta_scratch_organization_0123456789abcdef',
    marker: `rasta-scratch:${LIB_PURPOSE}:0123456789abcdef:2026-09-28T08:00:00.000Z`,
  });
  const b = newScratchDatabase(LIB_PURPOSE, 'organization');
  const c = newScratchDatabase(LIB_PURPOSE, 'organization');
  assert.notEqual(b.name, c.name);
  for (const [label, purpose] of [
    ['Upper', LIB_PURPOSE],
    ['a-b', LIB_PURPOSE],
    ['x'.repeat(25), LIB_PURPOSE],
    ['ok', "p'; --"],
  ]) {
    assert.throws(() => newScratchDatabase(purpose, label), /Not a scratch database/);
  }
  for (const name of ['postgres', 'template1', 'rasta_identity', 'rasta_scratch_x"; --']) {
    assert.throws(() => scratchDatabaseSql({ ...a, name }), /Not a scratch database name/);
  }
  assert.throws(
    () => scratchDatabaseSql({ ...a, marker: `rasta-scratch:${LIB_PURPOSE}` }),
    /marker/,
  );
});

test('the drop never uses FORCE, and checks this run’s marker before it changes anything', () => {
  const scratch = newScratchDatabase(LIB_PURPOSE, 'x');
  const sql = scratchDatabaseSql(scratch);
  assert.doesNotMatch(Object.values(sql).join('\n'), /FORCE/);
  assert.equal(sql.mark, `COMMENT ON DATABASE "${scratch.name}" IS '${scratch.marker}';`);
  assert.equal(sql.drop, `DROP DATABASE IF EXISTS "${scratch.name}";`);
  const refuse = sql.prepare.indexOf('RAISE EXCEPTION');
  assert.ok(refuse > 0 && refuse < sql.prepare.indexOf('ALTER DATABASE'));
  for (const check of ['current_database()', 'current_user', `'${scratch.marker}'`]) {
    assert.ok(sql.inspect.includes(check) && sql.prepare.includes(check), check);
  }
  assert.match(sql.prepare, /usename = current_user/);
});

test('psql gets libpq’s own URL parameters, and none of Prisma’s', () => {
  const { target } = libpqInvocation(
    'postgresql://u:p@db.example:5432/rasta?schema=public&sslmode=verify-full&sslrootcert=%2Fetc%2Fca.pem&connect_timeout=5&application_name=verifier&connection_limit=3&pool_timeout=10&pgbouncer=true',
  );
  const params = new URL(target).searchParams;
  assert.equal(params.get('sslmode'), 'verify-full');
  assert.equal(params.get('sslrootcert'), '/etc/ca.pem');
  assert.equal(params.get('connect_timeout'), '5');
  assert.equal(params.get('application_name'), 'verifier');
  for (const prismaOnly of ['schema', 'connection_limit', 'pool_timeout', 'pgbouncer']) {
    assert.equal(params.has(prismaOnly), false, prismaOnly);
  }
});

test('a startup option reaches psql through PGOPTIONS, never on its command line (L7-37, FU-104)', () => {
  const given = 'postgresql://u@db.example/rasta_x?schema=public&options=-c%20TimeZone%3DUTC';
  const moved = {
    target: 'postgresql://u@db.example/rasta_x',
    env: { PGOPTIONS: '-c TimeZone=UTC' },
  };
  assert.deepEqual(libpqInvocation(given), moved);
  // …including after a `URLSearchParams` edit upstream has already written `+`.
  const edited = new URL(given);
  edited.searchParams.set('schema', 'scratch');
  assert.match(edited.toString(), /options=-c\+TimeZone/);
  assert.deepEqual(libpqInvocation(edited.toString()), moved);
  // Each setting the repository's own URLs carry; a setting's name is not case-sensitive.
  for (const option of [
    '-c timezone=Asia/Tehran -c search_path=a,b',
    '-c statement_timeout=15000 -c lock_timeout=5s -c idle_in_transaction_session_timeout=1min',
    '-c default_transaction_read_only=on -c rasta.migration_statement_timeout=15min',
    '-c STATEMENT_TIMEOUT=1',
  ]) {
    const url = `postgresql://u:p@db.example/app?options=${encodeURIComponent(option)}`;
    assert.deepEqual(libpqInvocation(url), {
      target: 'postgresql://u@db.example/app',
      env: { PGPASSWORD: 'p', PGOPTIONS: option },
    });
  }
});

test('psql gets the password in its environment, never in its argv', () => {
  // Built, not written: a fixture password, set through URL so it is encoded
  // as a real one would be (and no credentialed URI sits in the source).
  const withPassword = new URL(
    'postgresql://rasta_x_migrator@db.example:5432/rasta_x?schema=public&sslmode=require',
  );
  withPassword.password = 'p@ss:w0rd';
  assert.match(withPassword.toString(), /:p%40ss%3Aw0rd@/);
  const inUserinfo = libpqInvocation(withPassword.toString());
  assert.equal(
    inUserinfo.target,
    'postgresql://rasta_x_migrator@db.example:5432/rasta_x?sslmode=require',
  );
  assert.deepEqual(inUserinfo.env, { PGPASSWORD: 'p@ss:w0rd' });

  const inQuery = libpqInvocation('postgresql://db.example/rasta_x?user=u&password=s3cret');
  assert.equal(inQuery.target, 'postgresql://db.example/rasta_x?user=u');
  assert.deepEqual(inQuery.env, { PGPASSWORD: 's3cret' });

  // No password to move: nothing is set, so an inherited PGPASSWORD or
  // ~/.pgpass still applies as it did before.
  const none = libpqInvocation('postgresql://u@db.example/rasta_x');
  assert.equal(none.target, 'postgresql://u@db.example/rasta_x');
  assert.deepEqual(none.env, {});
});

test('psqlRunner starts psql with no password in its argv', (t) => {
  // A psql on PATH that records what it was started with.
  const dir = mkdtempSync(join(tmpdir(), 'psql-argv-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const seen = join(dir, 'seen');
  writeFileSync(
    join(dir, 'psql'),
    `#!/bin/sh\nprintf '%s\\n' "$@" > '${seen}'\nprintf 'PGPASSWORD=%s\\n' "$PGPASSWORD" >> '${seen}'\necho 1\n`,
    { mode: 0o755 },
  );
  const path = process.env.PATH;
  process.env.PATH = `${dir}:${path}`;
  t.after(() => {
    process.env.PATH = path;
  });

  const secret = 'n0t-in-argv';
  const result = psqlRunner(`postgresql://rasta_x_migrator:${secret}@db.example/rasta_x`)(
    'SELECT 1',
  );

  assert.equal(result.ok, true, result.output);
  const lines = readFileSync(seen, 'utf8').trim().split('\n');
  const passed = lines.slice(0, -1);
  assert.equal(passed[0], 'postgresql://rasta_x_migrator@db.example/rasta_x');
  assert.equal(passed.join('\n').includes(secret), false, passed.join(' '));
  assert.equal(lines.at(-1), `PGPASSWORD=${secret}`);
});

test('psqlInvocation lands where Prisma would, and keeps what the operator set (FU-128)', () => {
  const base = 'postgresql://u:p%40ss@db.example:5432/rasta_x';
  assert.deepEqual(psqlInvocation(`${base}?schema=audit&connection_limit=3&sslmode=require`), {
    target: 'postgresql://u@db.example:5432/rasta_x?sslmode=require',
    env: { PGPASSWORD: 'p@ss', PGOPTIONS: '-c search_path=audit' },
  });
  // Prisma's own default, not libpq's "$user", public.
  assert.equal(psqlInvocation(base).env.PGOPTIONS, '-c search_path=public');
  // libpq lets a URL's options override PGOPTIONS, so no options may stay in the URL.
  const moved = psqlInvocation(
    `${base}?schema=audit&options=-c%20statement_timeout%3D5s`,
    '-c default_transaction_read_only=on',
  );
  assert.equal(moved.target, 'postgresql://u@db.example:5432/rasta_x');
  assert.equal(
    moved.env.PGOPTIONS,
    '-c statement_timeout=5s -c default_transaction_read_only=on -c search_path=audit',
  );
});

test('psqlInvocation refuses what could override PGOPTIONS, and repeats none of the URL', () => {
  for (const query of ['service=s3cret', 'options=-c%20a%3D1&options=-c%20b%3D2']) {
    assert.throws(
      () => psqlInvocation(`postgresql://u:s3cret@db.example/rasta_x?${query}`),
      (error) => error.message === UNUSABLE_PRISMA_OPTIONS,
      query,
    );
  }
});

test('psqlInvocation refuses a schema it cannot name, and repeats none of the URL', () => {
  for (const query of [
    'schema=',
    'schema=Audit',
    'schema=a%20b',
    'schema=a%3Bdrop',
    'schema=a&schema=b',
  ]) {
    assert.throws(
      () => psqlInvocation(`postgresql://u:s3cret@db.example/rasta_x?${query}`),
      (error) => error.message === UNUSABLE_PRISMA_SCHEMA,
      query,
    );
  }
});

const PSQL_PRISMA_URL = fileURLToPath(new URL('./psql-prisma-url.mjs', import.meta.url));

test("psql-prisma-url passes the conversion to psql, and psql's exit code back", () => {
  const dir = mkdtempSync(join(tmpdir(), 'psql-prisma-url-'));
  const seen = join(dir, 'seen');
  writeFileSync(
    join(dir, 'psql'),
    `#!/bin/sh\nprintf '%s\\n' "$@" > '${seen}'\nprintf 'PGPASSWORD=%s\\nPGOPTIONS=%s\\nstdin=%s\\n' "$PGPASSWORD" "$PGOPTIONS" "$(cat)" >> '${seen}'\nexit 7\n`,
    { mode: 0o755 },
  );
  try {
    const run = (args, env = {}) =>
      spawnSync('node', [PSQL_PRISMA_URL, ...args], {
        encoding: 'utf8',
        input: 'SELECT 1;',
        env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, PGOPTIONS: '', ...env },
      });
    const url = 'postgresql://u:s3cret@db.example/rasta_x?schema=audit';

    const ran = run(['DATABASE_URL_X', '-X', '-f', '-'], {
      DATABASE_URL_X: url,
      PGOPTIONS: '-c default_transaction_read_only=on',
    });
    assert.equal(ran.status, 7, ran.stderr);
    assert.deepEqual(readFileSync(seen, 'utf8').trim().split('\n'), [
      'postgresql://u@db.example/rasta_x',
      '-X',
      '-f',
      '-',
      'PGPASSWORD=s3cret',
      'PGOPTIONS=-c default_transaction_read_only=on -c search_path=audit',
      'stdin=SELECT 1;',
    ]);

    rmSync(seen);
    // A URL on the command line, a name not set, a schema it cannot name: psql never starts.
    for (const [args, env] of [
      [[url], {}],
      [['DATABASE_URL_UNSET'], {}],
      [['OTHER_URL'], { OTHER_URL: url }],
      [[], {}],
      [['DATABASE_URL_X'], { DATABASE_URL_X: `${url}&schema=other` }],
      [['DATABASE_URL_X'], { DATABASE_URL_X: 'not a url s3cret' }],
      [['DATABASE_URL_X'], { DATABASE_URL_X: `${url}&service=s3cret` }],
      [['DATABASE_URL_X'], { DATABASE_URL_X: url, PGSERVICE: 's3cret' }],
    ]) {
      const refused = run(args, env);
      assert.equal(refused.status, 2, args.join(' '));
      assert.equal(refused.stderr.includes('s3cret'), false, refused.stderr);
      assert.equal(existsSync(seen), false, args.join(' '));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** The command against a `psql` that records its argv and PGOPTIONS, and never connects. */
function recordingPsqlCommand(t) {
  const dir = mkdtempSync(join(tmpdir(), 'psql-forwarding-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const seen = join(dir, 'seen');
  writeFileSync(
    join(dir, 'psql'),
    `#!/bin/sh\nprintf '%s\\n' "$@" > '${seen}'\nprintf 'PGOPTIONS=%s\\n' "$PGOPTIONS" >> '${seen}'\nexit 0\n`,
    { mode: 0o755 },
  );
  return {
    seen,
    run: (args, url = 'postgresql://u:URL_SECRET@db.example/app') =>
      spawnSync('node', [PSQL_PRISMA_URL, 'DATABASE_URL_X', ...args], {
        encoding: 'utf8',
        input: '',
        env: {
          ...process.env,
          PATH: `${dir}:${process.env.PATH}`,
          PGOPTIONS: '',
          PGSERVICE: '',
          DATABASE_URL_X: url,
        },
      }),
  };
}

const CLI_URI = 'postgresql://u:CLI_SECRET@elsewhere.example/app';

test('psql-prisma-url passes on nothing that could name a connection or hold a credential', (t) => {
  const { seen, run } = recordingPsqlCommand(t);
  for (const [label, args] of [
    // PR-769-r4 F1's three probes.
    ['short -d', ['-d', CLI_URI]],
    ['long -d', [`--dbname=${CLI_URI}`]],
    ['positional', [CLI_URI]],
    // The other spellings getopt accepts for them: a check on those three would miss these.
    ['long -d, apart', ['--dbname', CLI_URI]],
    ['-d, attached', [`-d${CLI_URI}`]],
    ['-d in a cluster', ['-Xd', CLI_URI]],
    ['abbreviated long -d', [`--dbn=${CLI_URI}`]],
    ['positional after a switch', ['-X', CLI_URI]],
    ['positional after --', ['--', CLI_URI]],
    ['positional after a script', ['-f', '-', CLI_URI]],
    ['a key-value string', ['host=elsewhere.example password=CLI_SECRET']],
    ['a service', ['service=CLI_SECRET']],
    ['-h', ['-h', CLI_URI]],
    ['-p', ['-p', 'CLI_SECRET']],
    ['-U', ['-U', CLI_URI]],
    // What else takes a value: psql connects from these too, or the value is the secret.
    ['-c with \\connect', ['-c', `\\connect ${CLI_URI}`]],
    ['-c with a password', ['-c', "ALTER ROLE r PASSWORD 'CLI_SECRET'"]],
    ['-v', ['-v', `target=${CLI_URI}`]],
    ['-v with a known name', ['-v', 'ON_ERROR_STOP=CLI_SECRET']],
    ['-f a URL', ['-f', CLI_URI]],
    ['--file a key-value string', ['--file', 'password=CLI_SECRET']],
    ['-f swallowing an option', ['-f', `--dbname=${CLI_URI}`]],
    ['-o', ['-o', 'CLI_SECRET']],
    // A flag whose value is missing takes the next argument, or the next one psql is given.
    ['-v alone', ['-v']],
    ['-f alone', ['-f']],
    ['the empty string', ['']],
  ]) {
    const refused = run(args);
    assert.equal(refused.status, 2, label);
    assert.match(refused.stderr, /its value is not repeated/, label);
    assert.doesNotMatch(`${refused.stdout}${refused.stderr}`, SECRET_IN, label);
    assert.equal(existsSync(seen), false, `${label}: psql was started`);
  }
  // PR-769-r4 F1's fourth probe, through the command.
  const probe = run(
    ['-X'],
    'postgresql://u@db.example/app?options=-c%20app.password%3DOPTION_SECRET',
  );
  assert.equal(probe.status, 2);
  assert.doesNotMatch(`${probe.stdout}${probe.stderr}`, SECRET_IN);
  assert.equal(existsSync(seen), false);
});

test('psql-prisma-url passes on the flags that can hold nothing, and no URL option', (t) => {
  const { seen, run } = recordingPsqlCommand(t);
  const forwarded =
    '-X --no-psqlrc -q --quiet -At --tuples-only --no-align -1 --single-transaction -v ON_ERROR_STOP=1 --set ON_ERROR_STOP=1 -f services/x/migrations/2026_x/down.sql --file -'.split(
      ' ',
    );
  const ran = run(
    forwarded,
    'postgresql://u:URL_SECRET@db.example/app?schema=audit&options=-c%20TimeZone%3DUTC',
  );
  assert.equal(ran.status, 0, ran.stderr);
  assert.deepEqual(readFileSync(seen, 'utf8').trim().split('\n'), [
    'postgresql://u@db.example/app',
    ...forwarded,
    'PGOPTIONS=-c TimeZone=UTC -c search_path=audit',
  ]);
});

test('no document hands a database URL straight to psql (FU-128, FU-104)', (t) => {
  // Git's file lists (the inventory), never a directory walk (FU-112).
  const documents = authoredFiles(join(ROOT, 'docs')).filter((file) => file.endsWith('.md'));
  assert.ok(documents.length > 10, 'the walk found the documents');
  // A down.sql's header tells the operator how to run it.
  const downFiles = authoredFiles(join(ROOT, 'services')).filter((file) =>
    /^[^/]+\/prisma\/migrations\/[^/]+\/down\.sql$/.test(
      relative(join(ROOT, 'services'), file).split(sep).join('/'),
    ),
  );
  assert.ok(downFiles.length > 10, 'the walk found the down.sql files');
  const { seen, run } = recordingPsqlCommand(t);
  let commands = 0;
  for (const file of [...documents, ...downFiles]) {
    const text = readFileSync(file, 'utf8');
    assert.doesNotMatch(
      text,
      /\b(?:psql|pg_dump|pg_restore|psql-prisma-url\.mjs)\s[^\n]*\$\{?\w*URL/,
      file,
    );
    // Each command it gives must be one the command passes on.
    const joined = text.replace(/\\\n(?:--)?\s*/g, ' ');
    for (const [, args] of joined.matchAll(/psql-prisma-url\.mjs DATABASE_URL_\w+([^\n|`]*)/g)) {
      commands += 1;
      const ran = run(args.trim().split(/\s+/).filter(Boolean));
      assert.equal(ran.status, 0, `${file}:${args}: ${ran.stderr}`);
      rmSync(seen);
    }
  }
  assert.ok(commands >= 8, `the walk found ${commands} commands`);
  for (const [name, variable] of [
    ['marketplace-receipt-evidence.md', 'DATABASE_URL_MARKETPLACE_MIGRATOR'],
    ['marketplace-saga-deploy.md', 'DATABASE_URL_MARKETPLACE_MIGRATOR'],
    ['insurance-reprojection.md', 'DATABASE_URL_FLEET_MIGRATOR'],
  ]) {
    const runbook = readFileSync(join(ROOT, 'docs', 'runbooks', name), 'utf8');
    assert.ok(runbook.includes(`node scripts/psql-prisma-url.mjs ${variable}`), name);
  }
});

// Each hides a secret where `new URL` and libpq read a different URL, or where libpq has
// no other way to take it. The first four are PR-769-r3 F1's captures, byte for byte.
const CREDENTIAL_LEAKS = [
  ['sslpassword', 'postgresql://u@db.example/app?sslpassword=KEY_SECRET'],
  ['raw #', 'postgresql://u:123#HASH_SECRET@db.example/app?schema=audit'],
  ['raw ?', 'postgresql://u:123?QUESTION_SECRET%40db.example%2Fapp%3Fschema=audit'],
  ['raw /', 'postgresql://u:123/SLASH_SECRET@db.example/app'],
  ['encoded name', 'postgresql://u@db.example/app?sslp%61ssword=KEY_SECRET'],
  ['fragment after a query', 'postgresql://u@db.example/app?sslmode=require#HASH_SECRET'],
  ['all userinfo encoded', 'postgresql://u%3AUSER_SECRET@db.example/app'],
  ['all userinfo in user', 'postgresql://db.example/app?user=u%3AUSER_SECRET'],
  ['NUL in the username', 'postgresql://USER_SECRET%00@db.example/app'],
  ['+ in a query password', 'postgresql://u@db.example/app?password=A+PLUS_SECRET'],
  ['broken escape, query', 'postgresql://u@db.example/app?password=%ZZ_ESCAPE_SECRET'],
  ['invalid UTF-8, query', 'postgresql://u@db.example/app?password=%FFBYTE_SECRET'],
  ['a dot segment', 'postgresql://u:DOT_SECRET@db.example/..'],
  ['allowed name', 'postgresql://u:123?sslmode=VALUE_SECRET%40db.example%2Fapp'],
  ['allowed name, raw @', 'postgresql://u:123?sslmode=VALUE_SECRET@db.example/app'],
  ['raw ? in value', 'postgresql://u:123?sslmode=a?VALUE_SECRET'],
  // On a parameter that is dropped, the secret would be gone, but the host is still `u`.
  ['dropped name, raw @', 'postgresql://u:123?schema=a@VALUE_SECRET/app'],
  ['dropped name, raw ?', 'postgresql://u:123?schema=a?VALUE_SECRET'],
  ['second @', 'postgresql://u:a@VALUE_SECRET@db.example/app'],
  ['encoded host', 'postgresql://u%3AHOST_SECRET%40db.example/app'],
  ['encoded database', 'postgresql://u:123/PATH_SECRET%40db%2Fapp'],
  ['second path segment', 'postgresql://u:123/PATH_SECRET/app'],
  ['a tab new URL drops', 'postgresql://u:12\t3#TAB_SECRET@db.example/app'],
  ['a backslash', 'postgresql://u:123\\BACK_SECRET@db.example/app'],
  ['surrounding space', ' postgresql://u:SPACE_SECRET@db.example/app'],
  ['other scheme', 'mysql://u:SCHEME_SECRET@db.example/app'],
  ['broken escape', 'postgresql://u:%ZZ_ESCAPE_SECRET@db.example/app'],
  ['NUL in the password', 'postgresql://u:NUL_SECRET%00@db.example/app'],
  ['NUL in a parameter', 'postgresql://u@db.example/app?password=NUL_SECRET%00'],
  ['two passwords', 'postgresql://u:FIRST_SECRET@db.example/app?password=SECOND_SECRET'],
  ['password twice', 'postgresql://u@db.example/app?password=FIRST_SECRET&password=SECOND_SECRET'],
  ['newer libpq secret', 'postgresql://u@db.example/app?oauth_client_secret=OAUTH_SECRET'],
  ['scram key', 'postgresql://u@db.example/app?scram_client_key=SCRAM_SECRET'],
  ['a connection string', 'postgresql://u@db.example/app?dbname=postgresql%3A%2F%2Fu%3ADB_SECRET'],
  ['password file', 'postgresql://u@db.example/app?passfile=PASSFILE_SECRET'],
  ['unknown', 'postgresql://u@db.example/app?whatever=UNKNOWN_SECRET'],
  ['a key-value string', 'host=db.example password=KV_SECRET'],
  // PR-769-r4 F1's probe, then what it would take to get past a check on that one spelling.
  ...[
    '-c%20app.password%3DOPTION_SECRET',
    'OPTION_SECRET',
    '--app.pw%3DOPTION_SECRET',
    '-capp.pw%3DOPTION_SECRET',
    '-c%20TimeZone%3DUTC%20-c%20app.pw%3DOPTION_SECRET',
    '-c%20lock_timeout%3D1%20OPTION_SECRET',
    '-c%20TimeZone%3Dpw%3DOPTION_SECRET',
    '-c%20TimeZone%3D%5COPTION_SECRET',
    '-c%20TimeZone%3DUTC&options=-c%20app.pw%3DOPTION_SECRET',
  ].map((options) => [`options=${options}`, `postgresql://u@db.example/app?options=${options}`]),
  // On a parameter that does stay on the command line, nothing may read as a setting.
  [
    'a setting, plain name',
    'postgresql://u@db.example/app?application_name=-c%20a.pw%3DAPP_SECRET',
  ],
  ['a key-value, plain name', 'postgresql://u@db.example/app?user=u%20password%3DUSER_SECRET'],
];

const SECRET_IN = /[A-Z]+_SECRET/;

/** Records every `spawnSync` of the test instead of running it, the imported bindings included. */
function interceptSpawnSync(t) {
  const seen = [];
  const original = childProcess.spawnSync;
  childProcess.spawnSync = (command, args, options) => {
    seen.push({ command, args, env: options?.env });
    return { status: 0, stdout: '1\n', stderr: '' };
  };
  syncBuiltinESMExports();
  t.after(() => {
    childProcess.spawnSync = original;
    syncBuiltinESMExports();
  });
  return seen;
}

/** The refusal is thrown with a fixed text, and nothing the throw holds repeats the URL. */
function assertRefusedWithoutTheSecret(call, label) {
  let thrown;
  try {
    call();
  } catch (error) {
    thrown = error;
  }
  assert.ok(thrown, `${label}: accepted`);
  assert.ok(thrown instanceof UnreadableUrlError, `${label}: ${thrown}`);
  assert.match(thrown.message, /its value is not repeated$/, label);
  assert.equal(thrown.input, undefined, label);
  assert.doesNotMatch(inspect(thrown, { depth: null, showHidden: true }), SECRET_IN, label);
}

test('psqlRunner and psqlFileRunner refuse any URL that could leave a credential in argv', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'psql-boundary-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const down = join(dir, 'down.sql');
  writeFileSync(down, 'BEGIN;\nSELECT 1;\nCOMMIT;\n');
  const seen = interceptSpawnSync(t);

  for (const [label, url] of CREDENTIAL_LEAKS) {
    assertRefusedWithoutTheSecret(() => libpqInvocation(url), `libpqInvocation, ${label}`);
    assertRefusedWithoutTheSecret(() => psqlInvocation(url), `psqlInvocation, ${label}`);
    assertRefusedWithoutTheSecret(() => psqlRunner(url)('SELECT 1'), `psqlRunner, ${label}`);
    assertRefusedWithoutTheSecret(
      () => psqlFileRunner(url, 'public')(down),
      `psqlFileRunner, ${label}`,
    );
    assert.deepEqual(seen, [], label);
  }
});

test('a URL the boundary accepts reaches psql with its password in the environment only', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'psql-boundary-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const down = join(dir, 'down.sql');
  writeFileSync(down, 'BEGIN;\nSELECT 1;\nCOMMIT;\n');
  const seen = interceptSpawnSync(t);

  for (const [url, target, password] of [
    // The encoded spellings of F1's three passwords: the controls that must keep working.
    [
      'postgresql://u:123%23A_SECRET@db.example/app?schema=audit',
      'postgresql://u@db.example/app',
      '123#A_SECRET',
    ],
    [
      'postgresql://u:123%3FA_SECRET@db.example:5432/app?sslmode=require',
      'postgresql://u@db.example:5432/app?sslmode=require',
      '123?A_SECRET',
    ],
    [
      'postgresql://u:1%2FA_SECRET%40@[::1]:5432/app',
      'postgresql://u@[::1]:5432/app',
      '1/A_SECRET@',
    ],
    [
      'postgresql://db.example/app?password=A_SECRET%2B1',
      'postgresql://db.example/app',
      'A_SECRET+1',
    ],
    // A colon in a password is read alike by both: not ambiguous.
    ['postgresql://u:a:A_SECRET@db.example/app', 'postgresql://u@db.example/app', 'a:A_SECRET'],
    [
      'postgresql://db.example/app?user=u&password=A_SECRET',
      'postgresql://db.example/app?user=u',
      'A_SECRET',
    ],
    ['postgresql://db.example/app?p%61ssword=A_SECRET', 'postgresql://db.example/app', 'A_SECRET'],
    [
      'postgres:///app?host=%2Fvar%2Frun%2Fpostgresql&options=-c%20TimeZone%3DUTC',
      'postgres:///app?host=%2Fvar%2Frun%2Fpostgresql',
      undefined,
    ],
    // No password: nothing is set, so an inherited one still applies.
    ['postgresql://u@db.example/app', 'postgresql://u@db.example/app', undefined],
  ]) {
    seen.length = 0;
    psqlRunner(url)('SELECT 1');
    psqlFileRunner(url, 'public')(down);
    assert.equal(seen.length, 2, url);
    for (const { args, env } of seen) {
      assert.equal(args[0], target);
      assert.doesNotMatch(args.join(' '), SECRET_IN);
      assert.equal(env.PGPASSWORD, password ?? process.env.PGPASSWORD);
      assert.equal(env.PGOPTIONS, /options=/.test(url) ? '-c TimeZone=UTC' : undefined);
    }
  }
});

test('the command and the seed guard start no psql for such a URL', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'psql-boundary-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const seen = join(dir, 'seen');
  writeFileSync(join(dir, 'psql'), `#!/bin/sh\nprintf '%s\\n' "$@" >> '${seen}'\nexit 0\n`, {
    mode: 0o755,
  });
  const env = { ...process.env, PATH: `${dir}:${process.env.PATH}`, PGSERVICE: '', PGOPTIONS: '' };
  // Reached through a symlink of another name too: it must not exit 0 having done nothing.
  const linked = join(dir, 'linked.mjs');
  symlinkSync(PSQL_PRISMA_URL, linked);
  const command = (script) => (url) =>
    spawnSync('node', [script, 'DATABASE_URL_X', '-X'], {
      encoding: 'utf8',
      env: { ...env, DATABASE_URL_X: url },
    });
  const launches = [command(PSQL_PRISMA_URL), command(linked)];
  // It stops earlier on a tree with no build, which would prove nothing; CI builds first.
  if (
    existsSync(join(ROOT, 'packages', 'config', 'dist', 'seed-guard.js')) ||
    process.env.MIGRATION_LIB_TEST_DATABASE_REQUIRED === 'true'
  ) {
    launches.push((url) =>
      spawnSync('node', [join(ROOT, 'scripts', 'verify-seed-guard.mjs'), '--with-database'], {
        encoding: 'utf8',
        env: { ...env, DATABASE_URL_ASSET: url },
      }),
    );
  }
  for (const launch of launches) {
    for (const [label, url] of CREDENTIAL_LEAKS.slice(0, 4)) {
      const run = launch(url);
      assert.notEqual(run.status, 0, label);
      assert.match(run.stderr, /its value is not repeated/, label);
      assert.doesNotMatch(`${run.stdout}${run.stderr}`, SECRET_IN, label);
      assert.equal(existsSync(seen), false, `${label}: psql was started`);
    }
  }
});

test(
  'psql-prisma-url reaches the named schema, read-only when asked, against PostgreSQL (FU-128)',
  { skip: !libDatabaseUrl && 'MIGRATION_LIB_TEST_DATABASE_URL is not set' },
  () => {
    const scratch = newScratchDatabase(LIB_PURPOSE, 'prisma_url');
    createAsOwner(scratch);
    try {
      const must = (result) => assert.equal(result.status, 0, result.stderr);
      must(
        psqlAt(
          libDatabaseUrl,
          `CREATE TABLE public.place (name text); INSERT INTO public.place VALUES ('public');
           CREATE SCHEMA other; CREATE TABLE other.place (name text); INSERT INTO other.place VALUES ('other');`,
          scratch.name,
        ),
      );
      const url = new URL(libDatabaseUrl);
      url.pathname = `/${scratch.name}`;
      url.search = '?schema=other&connection_limit=3';
      const prismaUrl = url.toString();
      const psql = (env, sql) =>
        spawnSync(
          'node',
          [PSQL_PRISMA_URL, 'DATABASE_URL_X', '-X', '-At', '-v', 'ON_ERROR_STOP=1', '-f', '-'],
          {
            encoding: 'utf8',
            input: sql,
            env: { ...process.env, DATABASE_URL_X: prismaUrl, ...env },
          },
        );

      // What this replaces: psql takes neither the URL nor, cut, the schema.
      const raw = spawnSync('psql', [prismaUrl, '-X', '-c', 'SELECT 1'], { encoding: 'utf8' });
      assert.notEqual(raw.status, 0);
      assert.match(raw.stderr, /invalid URI query parameter: "schema"/);

      const read = psql({ PGOPTIONS: '' }, 'SELECT name FROM place');
      assert.equal(read.stdout.trim(), 'other', read.stderr);

      const readOnly = psql(
        { PGOPTIONS: '-c default_transaction_read_only=on' },
        "INSERT INTO place VALUES ('written')",
      );
      assert.notEqual(readOnly.status, 0);
      assert.match(readOnly.stderr, /read-only transaction/);

      const failed = psql({ PGOPTIONS: '' }, 'SELECT * FROM no_such_table');
      assert.notEqual(failed.status, 0, failed.stderr);
      assert.match(failed.stderr, /no_such_table/);
    } finally {
      assert.equal(dropAsOwner(scratch).ok, true);
    }
  },
);

/**
 * Every source file the repository runs, scripts and services alike — never
 * node_modules, build output or git-ignored generated Prisma clients (rewritten
 * by `db:generate` while checks run: listed then gone, ENOENT, FU-090; the
 * clients take their urls from the environment and are not our code).
 */
function runnableSources(root = ROOT) {
  const roots = [join(root, 'scripts')];
  for (const service of readdirSync(join(root, 'services'))) {
    for (const part of ['src', 'test', 'prisma', 'scripts']) {
      roots.push(join(root, 'services', service, part));
    }
  }
  return roots
    .flatMap((dir) => authoredFiles(dir, { optional: true, base: root }))
    .filter((path) => /\.(?:[cm]?js|ts)$/.test(basename(path)));
}

/**
 * Tests that hand `--url` to a CLI only to prove it is refused, with a
 * credential-free placeholder. Nothing else may name the flag.
 */
const URL_FLAG_REFUSAL_TESTS = new Set(['scripts/outbox-b2-vacuum.pg.test.mjs']);

/** Every shell script the repository runs, outside node_modules. */
function shellScripts() {
  return ['infrastructure', 'scripts']
    .flatMap((root) => authoredFiles(join(ROOT, root)))
    .filter((path) => /\.(?:sh|bash)$/.test(basename(path)));
}

const PG_CLIENT =
  /(?<![\w./-])(psql|pg_dump|pg_dumpall|pg_restore|createdb|createuser|dropdb|dropuser)\b/g;

/**
 * Each PostgreSQL client command in a shell script, as written: from the
 * program name to the end of the command — an unquoted newline that is not a
 * line continuation, or an unquoted `|`, `;` or `&`. Quoted text may span
 * lines. Comment lines are skipped.
 */
function pgClientCommands(source) {
  const commands = [];
  for (const match of source.matchAll(PG_CLIENT)) {
    const lineStart = source.lastIndexOf('\n', match.index) + 1;
    if (source.slice(lineStart, match.index).trimStart().startsWith('#')) continue;
    let quote = null;
    let end = match.index;
    for (; end < source.length; end += 1) {
      const char = source[end];
      if (quote) {
        if (char === '\\' && quote === '"') end += 1;
        else if (char === quote) quote = null;
      } else if (char === '"' || char === "'") quote = char;
      else if (char === '\\') end += 1;
      else if (char === '\n' || char === '|' || char === ';' || char === '&') break;
    }
    commands.push({
      text: source.slice(match.index, end),
      line: source.slice(0, match.index).split('\n').length,
    });
  }
  return commands;
}

/**
 * Why a PostgreSQL client command's argv could carry a credential, or null.
 * Its `-c` text must be literal SQL with no password in it — a bare
 * expansion (`-c "$2"`, `-c "${sql}"`) can carry anything a caller passes,
 * an ALTER ROLE … PASSWORD included, so such SQL goes on stdin (`-f -`).
 */
function pgClientArgvProblem(command) {
  if (/postgres(?:ql)?:\/\/[^\s"'/@:]+:[^\s"'@$]+@/.test(command)) return 'a credentialed URI';
  for (const [, quoted] of command.matchAll(
    /\s(?:-[A-Za-z]*c|--command)(?:\s+|=)("(?:[^"\\]|\\.)*"|'[^']*'|\S+)/g,
  )) {
    if (/PASSWORD/i.test(quoted)) return 'a PASSWORD in its -c text';
    if (/^["']?\$(?:\{?\w+\}?|\d)["']?$/.test(quoted)) {
      return `-c ${quoted}, which could carry any SQL, a password included (use -f - and stdin)`;
    }
  }
  return null;
}

test('no PostgreSQL client in a shell script gets a credential in its argv (D-045 follow-up)', () => {
  const offenders = [];
  let seen = 0;
  for (const file of shellScripts()) {
    for (const command of pgClientCommands(readFileSync(file, 'utf8'))) {
      seen += 1;
      const problem = pgClientArgvProblem(command.text);
      if (problem) offenders.push(`${file.slice(ROOT.length)}:${command.line}: ${problem}`);
    }
  }
  assert.ok(seen > 5, `only ${seen} psql invocations found — the scan is not reading the scripts`);
  assert.deepEqual(offenders, []);
});

test('the shell argv rule catches what it must and passes what it may', () => {
  for (const bad of [
    'psql -v ON_ERROR_STOP=1 --dbname "$1" -c "$2"',
    'psql -X -q -c "${sql}"',
    'psql -X -tAc "$1"',
    'psql --command="$2"',
    `psql -c "ALTER ROLE r WITH PASSWORD '\${pw}'"`,
    'psql "postgresql://u:secret@db/x" -c "SELECT 1"',
  ]) {
    assert.notEqual(pgClientArgvProblem(bad), null, bad);
  }
  for (const good of [
    'psql -v ON_ERROR_STOP=1 --dbname "$1" -f -',
    `psql -tAc "SELECT 1 FROM pg_database WHERE datname='\${db}'" --username "$POSTGRES_USER" postgres`,
    'psql -X -q -tA -h 127.0.0.1 --username "$role" -c \'SELECT 1\'',
    'psql "postgresql://rasta_economic@localhost:5432/rasta_economic" -c "SELECT 1"',
  ]) {
    assert.equal(pgClientArgvProblem(good), null, good);
  }
});

test('runnable-source discovery skips git-ignored generated output (FU-090)', () => {
  // `db:generate` rewrites src/generated while checks run: a file listed a moment ago can be
  // gone before it is read (ENOENT). The clients are not our code, so they are never listed.
  const fixture = mkdtempSync(join(tmpdir(), 'runnable-sources-'));
  try {
    for (const file of [
      'scripts/tool.mjs',
      'services/svc/src/app.ts',
      'services/svc/src/generated/prisma/index.js',
    ]) {
      mkdirSync(join(fixture, file, '..'), { recursive: true });
      writeFileSync(join(fixture, file), 'export {};\n');
    }
    assert.deepEqual(
      runnableSources(fixture)
        .map((file) => file.slice(fixture.length))
        .sort(),
      ['/scripts/tool.mjs', '/services/svc/src/app.ts'],
    );
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});

test('our code puts no database url on a command line (D-045 follow-up; Prisma itself: D-047)', () => {
  // A process's argv is readable by every local user while it runs (`ps`,
  // /proc/<pid>/cmdline). Prisma takes the url from the environment through
  // `--schema`; psql takes the password from PGPASSWORD (libpqInvocation).
  // This holds for the commands *we* start. Prisma's own schema-engine child
  // still receives the url as `--datasource` during migrate commands — a
  // third-party residual recorded as D-047 in docs/23, not covered here.
  const urlFlag = new RegExp(`['"]--${'url'}['"]`);
  const spawnsPsql = /(?:spawn|spawnSync|execFile|execFileSync)\(\s*'psql'/;
  const offenders = [];
  for (const file of runnableSources()) {
    const source = readFileSync(file, 'utf8');
    const name = file.slice(ROOT.length);
    if (urlFlag.test(source) && !URL_FLAG_REFUSAL_TESTS.has(name)) {
      offenders.push(`${name}: passes a url to Prisma as an argument`);
    }
    if (
      spawnsPsql.test(source) &&
      /\b(?:new URL|readUrl)\(/.test(source) &&
      !/(?:libpq|psql)Invocation\(/.test(source)
    ) {
      offenders.push(`${name}: builds a url and starts psql without libpqInvocation`);
    }
  }
  // A workflow's credentialed url belongs in an environment assignment
  // (`KEY: value`, `KEY=value \`), never in a command's arguments.
  const credentialed = /postgres(?:ql)?:\/\/[^:/@"\s]+:[^@"\s]+@/;
  const assignment = /^\s*-?\s*[A-Z_][A-Z0-9_]*[:=]\s*/;
  const workflows = join(ROOT, '.github', 'workflows');
  for (const name of readdirSync(workflows)) {
    readFileSync(join(workflows, name), 'utf8')
      .split('\n')
      .forEach((line, i) => {
        if (credentialed.test(line) && !assignment.test(line)) {
          offenders.push(
            `.github/workflows/${name}:${i + 1}: a credentialed url outside an env assignment`,
          );
        }
      });
  }
  assert.deepEqual(offenders, []);
});

test('the SQLSTATE is read from its field, never from the message', () => {
  assert.equal(
    sqlstateFrom(
      'ERROR:  55006: database "rasta_scratch_x" is being accessed by other users\nDETAIL:  There is 1 other session using the database.',
    ),
    '55006',
  );
  assert.equal(
    sqlstateFrom(
      'FEHLER:  55006: auf Datenbank »rasta_scratch_x« wird von anderen Benutzern zugegriffen',
    ),
    '55006',
  );
  assert.equal(
    sqlstateFrom(
      'NOTICE:  00000: database "rasta_scratch_y" does not exist, skipping\nERROR:  42501: must be owner of database rasta_scratch_d55006',
    ),
    '42501',
  );
  assert.equal(
    sqlstateFrom('ERROR:  42501: must be owner of database rasta_scratch_d55006'),
    '42501',
  );
  assert.equal(sqlstateFrom('psql: error: connection to server failed'), null);
});

test('the drop retries on SQLSTATE 55006 alone, a bounded number of times', () => {
  const marked = { ok: true, stdout: 'marked\n', output: '', sqlstate: null };
  const fine = { ok: true, stdout: '', output: '', sqlstate: null };
  const inUseLocalized = {
    ok: false,
    stdout: '',
    output: 'FEHLER:  55006: auf Datenbank »rasta_scratch_x« wird zugegriffen',
    sqlstate: '55006',
  };
  const ownerNamed55006 = {
    ok: false,
    stdout: '',
    output:
      'ERROR:  42501: must be owner of database rasta_scratch_d55006 (is being accessed by other users)',
    sqlstate: '42501',
  };
  const script = (answers) => {
    const calls = [];
    return {
      calls,
      run: (sql) => {
        calls.push(
          sql.startsWith('SELECT') ? 'inspect' : sql.startsWith('DO') ? 'prepare' : 'drop',
        );
        return answers.shift() ?? fine;
      },
    };
  };
  const pause = () => {};
  const scratch = newScratchDatabase(LIB_PURPOSE, 'x');
  const drop = (run) => dropScratchDatabase(run, scratch, { pause });

  const leaving = script([marked, fine, inUseLocalized, inUseLocalized]);
  assert.deepEqual(drop(leaving.run), { ok: true, refused: false, output: '', attempts: 3 });
  assert.deepEqual(leaving.calls, ['inspect', 'prepare', 'drop', 'drop', 'drop']);

  const notOwner = script([marked, fine, ownerNamed55006]);
  assert.equal(drop(notOwner.run).attempts, 1);
  assert.deepEqual(notOwner.calls, ['inspect', 'prepare', 'drop']);

  const staying = script([marked, fine, inUseLocalized, inUseLocalized, inUseLocalized]);
  assert.equal(drop(staying.run).attempts, 3);

  const absent = script([{ ...marked, stdout: 'absent\n' }]);
  assert.deepEqual(drop(absent.run), { ok: true, refused: false, output: '', attempts: 0 });
  assert.deepEqual(absent.calls, ['inspect']);
  const otherRun = script([
    { ...marked, stdout: "refuse:it does not carry this run's scratch marker\n" },
  ]);
  const refusal = drop(otherRun.run);
  assert.equal(refusal.refused, true);
  assert.deepEqual(otherRun.calls, ['inspect']);
});

test('a failed mark reports whether the unmarked database was cleaned up', () => {
  const scratch = newScratchDatabase(LIB_PURPOSE, 'x');
  const answers = (list) => {
    const queue = [...list];
    return () => queue.shift();
  };
  const ok = { ok: true, output: '' };
  const markFailed = { ok: false, output: 'ERROR:  42501: must be owner' };
  const cleaned = createScratchDatabase(answers([ok, markFailed, ok]), scratch);
  assert.equal(cleaned.ok, false);
  assert.match(cleaned.output, /marking .* failed[\s\S]*dropped again/);
  const stuck = createScratchDatabase(
    answers([ok, markFailed, { ok: false, output: 'ERROR:  55006: in use' }]),
    scratch,
  );
  assert.equal(stuck.ok, false);
  assert.match(stuck.output, /dropping the unmarked database failed too[\s\S]*55006/);
});

test('stale marked scratch databases are only reported, and only when older than a day', () => {
  const now = new Date('2026-09-28T12:00:00.000Z');
  const old = newScratchDatabase(LIB_PURPOSE, 'old', { now: new Date('2026-09-26T12:00:00.000Z') });
  const fresh = newScratchDatabase(LIB_PURPOSE, 'fresh', {
    now: new Date('2026-09-28T11:00:00.000Z'),
  });
  const calls = [];
  const run = (sql) => {
    calls.push(sql);
    return {
      ok: true,
      stdout: [
        `${old.name} ${old.marker}`,
        `${fresh.name} ${fresh.marker}`,
        'rasta_scratch_unmarked_x ',
      ].join('\n'),
    };
  };
  assert.deepEqual(staleScratchDatabases(run, { now }), [
    { name: old.name, createdAt: '2026-09-26T12:00:00.000Z' },
  ]);
  // Read-only: one SELECT, nothing else.
  assert.equal(calls.length, 1);
  assert.match(calls[0], /^SELECT/);
});

// Another role's session in the scratch database, as a stand-in for the
// autovacuum worker CI met (whose timing a test cannot control). CI points it
// at a second service role; REQUIRED makes a missing URL an error there.
const foreignDatabaseUrl = process.env.MIGRATION_LIB_TEST_FOREIGN_DATABASE_URL;
if (process.env.MIGRATION_LIB_TEST_DATABASE_REQUIRED === 'true' && !foreignDatabaseUrl) {
  throw new Error(
    'MIGRATION_LIB_TEST_DATABASE_REQUIRED is set but MIGRATION_LIB_TEST_FOREIGN_DATABASE_URL is not',
  );
}
const noDatabase = !libDatabaseUrl && 'MIGRATION_LIB_TEST_DATABASE_URL is not set';
const noForeign =
  (!libDatabaseUrl || !foreignDatabaseUrl) &&
  'MIGRATION_LIB_TEST_DATABASE_URL and MIGRATION_LIB_TEST_FOREIGN_DATABASE_URL are not both set';

/** Another role connected to `database` for `seconds`, once it is visibly there. */
async function foreignSession(database, seconds) {
  const { target, env } = libpqInvocationAt(foreignDatabaseUrl, database);
  const child = spawn('psql', [target, '-X', '-q', '-c', `SELECT pg_sleep(${seconds})`], {
    stdio: 'ignore',
    env: { ...process.env, ...env },
  });
  const exited = new Promise((resolveExit) => child.on('exit', resolveExit));
  for (let i = 0; i < 100; i += 1) {
    const seen = scalarAt(
      `SELECT count(*) FROM pg_stat_activity WHERE datname = '${database}' AND usename <> current_user`,
    );
    if (seen === '1') return { child, exited };
    await new Promise((r) => setTimeout(r, 50));
  }
  child.kill();
  throw new Error('the foreign session never connected');
}

/** One value, unaligned, as the dropping role, from its own database. */
function scalarAt(sql) {
  const result = psqlRunner(libDatabaseUrl)(sql);
  assert.equal(result.ok, true, result.output);
  return result.stdout.trim();
}

function freshScratch(label = 'drop') {
  const scratch = newScratchDatabase(LIB_PURPOSE, label);
  createAsOwner(scratch);
  return scratch;
}

test(
  'approval policy PostgreSQL round trip rejects missing guards and preserves committed history',
  { skip: noDatabase },
  (t) => {
    const scratch = freshScratch('approval_policy');
    t.after(() => {
      const dropped = dropAsOwner(scratch);
      assert.equal(dropped.ok, true, dropped.output);
    });
    const target = new URL(libDatabaseUrl);
    target.pathname = `/${scratch.name}`;
    const run = psqlRunner(target.toString());
    const down = psqlFileRunner(target.toString(), SCHEMA);
    const searchPath = `SET search_path TO "${SCHEMA}";`;
    const sql = (script) => {
      const result = run(searchPath + script);
      assert.equal(result.ok, true, result.output);
      return result.stdout.trim();
    };
    sql(
      `CREATE SCHEMA "${SCHEMA}"; CREATE TABLE "_prisma_migrations" (migration_name text PRIMARY KEY);`,
    );
    const present = assertionScript(POLICY_OBJECTS, true, SCHEMA);
    const up = serviceMigrations('procurement').read(APPROVAL_POLICY);
    const deploy = () =>
      sql(`${up}
    INSERT INTO "_prisma_migrations" VALUES ('${APPROVAL_POLICY}');
    ${present}`);
    deploy();
    const empty = down(POLICY_DOWN);
    assert.equal(empty.ok, true, empty.output);
    sql(assertionScript(POLICY_OBJECTS, false, SCHEMA));
    assert.equal(sql('SELECT count(*) FROM "_prisma_migrations"'), '0');
    deploy();

    for (const [name, , table] of POLICY_GUARDS) {
      // The failed assertion rolls the DROP back in the same psql command.
      const missing = run(`${searchPath} DROP TRIGGER ${name} ON ${table}; ${present}`);
      assert.equal(missing.ok, false, name);
      assert.ok(missing.output.includes(`trigger ${name} is missing`), missing.output);
    }

    // Commit in a separate session so refusal cannot roll back the fixture itself.
    const [step] = EXPECTED.procurement.dataRollback.steps;
    sql(step.refusalFixture);
    const history = () =>
      sql(`SELECT to_jsonb(p), to_jsonb(a), to_jsonb(m)
           FROM approval_policy p
           JOIN approval_policy_audit a ON a.organization_id = p.organization_id
             AND a.workflow_key = p.workflow_key AND a.policy_id = p.id
           CROSS JOIN "_prisma_migrations" m
           WHERE p.organization_id = 'ORG-MIGCHECK'`);
    const before = history();
    assert.ok(before.includes(APPROVAL_POLICY));
    const refused = down(POLICY_DOWN);
    assert.equal(refused.ok, false);
    assert.ok(refused.output.includes(step.mustFail), refused.output);
    sql(present);
    assert.equal(history(), before);
  },
);

const exists = (database) =>
  scalarAt(`SELECT count(*) FROM pg_database WHERE datname = '${database}'`) === '1';
const allowsConnections = (database) =>
  scalarAt(`SELECT datallowconn FROM pg_database WHERE datname = '${database}'`) === 't';

/** Connects to `database` as the dropping role and reads one value: proves it is still usable. */
const connectable = (database) => {
  const target = new URL(libDatabaseUrl);
  target.pathname = `/${database}`;
  return psqlRunner(target.toString())('SELECT 1').stdout.trim() === '1';
};

test(
  'a created scratch database carries this run’s marker, and the drop removes it',
  { skip: noDatabase },
  () => {
    const scratch = freshScratch();
    assert.equal(
      scalarAt(
        `SELECT shobj_description(oid, 'pg_database') FROM pg_database WHERE datname = '${scratch.name}'`,
      ),
      scratch.marker,
    );
    const dropped = dropAsOwner(scratch);
    assert.equal(dropped.ok, true, dropped.output);
    assert.equal(exists(scratch.name), false);
  },
);

test(
  'a run never drops another run’s scratch database, even under the same name and purpose',
  { skip: noDatabase },
  () => {
    // Two worktrees against one server: run B holds run A's name — which a
    // random run id makes impossible in practice — but not A's marker.
    const runA = freshScratch('shared');
    const runB = { ...newScratchDatabase(LIB_PURPOSE, 'shared'), name: runA.name };
    try {
      const refused = dropAsOwner(runB);
      assert.equal(refused.refused, true);
      assert.match(refused.output, /this run's scratch marker/);
      assert.equal(exists(runA.name), true);
      assert.equal(allowsConnections(runA.name), true);
      assert.equal(connectable(runA.name), true);
    } finally {
      assert.equal(dropAsOwner(runA).ok, true);
    }
  },
);

test(
  'a database with a scratch name but no marker is refused, and left untouched and connectable',
  { skip: noDatabase },
  () => {
    const scratch = newScratchDatabase(LIB_PURPOSE, 'unmarked');
    const created = psqlRunner(libDatabaseUrl)(
      `CREATE DATABASE "${scratch.name}" TEMPLATE template1;`,
    );
    assert.equal(created.ok, true, created.output);
    try {
      const refused = dropAsOwner(scratch);
      assert.equal(refused.refused, true);
      assert.equal(exists(scratch.name), true);
      assert.equal(allowsConnections(scratch.name), true);
      assert.equal(connectable(scratch.name), true);
    } finally {
      // Only this test knows the database is its own, so it cleans up directly.
      const cleaned = psqlRunner(libDatabaseUrl)(`DROP DATABASE IF EXISTS "${scratch.name}";`);
      assert.equal(cleaned.ok, true, cleaned.output);
    }
  },
);

test('the database the session is connected to is refused', { skip: noDatabase }, () => {
  const scratch = freshScratch('self');
  const target = new URL(libDatabaseUrl);
  target.pathname = `/${scratch.name}`;
  const fromInside = dropScratchDatabase(psqlRunner(target.toString()), scratch);
  assert.equal(fromInside.refused, true);
  assert.match(fromInside.output, /connected to/);
  assert.equal(allowsConnections(scratch.name), true);
  assert.equal(dropAsOwner(scratch).ok, true);
});

test('psql connects with libpq parameters left in the URL', { skip: noDatabase }, () => {
  const target = new URL(libDatabaseUrl);
  target.searchParams.set('schema', 'public');
  target.searchParams.set('connect_timeout', '5');
  target.searchParams.set('application_name', 'rasta_scratch_probe');
  const seen = psqlRunner(target.toString())("SELECT current_setting('application_name')");
  assert.equal(seen.ok, true, seen.output);
  assert.equal(seen.stdout.trim(), 'rasta_scratch_probe');
});

test(
  'another role’s marked scratch database is refused and left untouched; its 42501 is not retried',
  { skip: noForeign },
  () => {
    // Named with 55006 in it, so a text match on the output would have retried.
    const scratch = newScratchDatabase(LIB_PURPOSE, 'd55006');
    const foreign = psqlRunner(foreignDatabaseUrl);
    assert.equal(createScratchDatabase(foreign, scratch).ok, true);
    try {
      const refused = dropAsOwner(scratch);
      assert.equal(refused.refused, true);
      assert.match(refused.output, /owned by another role/);
      assert.equal(exists(scratch.name), true);
      assert.equal(allowsConnections(scratch.name), true);
      const direct = psqlRunner(libDatabaseUrl)(`DROP DATABASE "${scratch.name}";`);
      assert.equal(direct.ok, false);
      assert.equal(direct.sqlstate, '42501');
      assert.match(direct.output, /55006/);
    } finally {
      assert.equal(dropScratchDatabase(foreign, scratch).ok, true);
    }
  },
);

test(
  'the failure CI met: FORCE, as the owner, is refused while another role is connected',
  { skip: noForeign },
  async () => {
    const scratch = freshScratch();
    const holder = await foreignSession(scratch.name, 3);
    try {
      const forced = psqlRunner(libDatabaseUrl)(`DROP DATABASE "${scratch.name}" WITH (FORCE);`);
      assert.equal(forced.ok, false, 'FORCE dropped a database another role was connected to');
      assert.equal(forced.sqlstate, '42501');
      assert.match(forced.output, /terminate process/);
    } finally {
      await holder.exited;
      assert.equal(dropAsOwner(scratch).ok, true);
    }
  },
);

test(
  "the owner's drop waits for another role's session to leave, then drops",
  { skip: noForeign },
  async () => {
    const scratch = freshScratch();
    const holder = await foreignSession(scratch.name, 2);
    const dropped = dropAsOwner(scratch);
    await holder.exited;
    assert.equal(dropped.ok, true, dropped.output);
    assert.equal(exists(scratch.name), false);
  },
);

test(
  "the owner's drop never terminates a session that is not its own: it reports it",
  { skip: noForeign },
  async () => {
    const scratch = freshScratch();
    const holder = await foreignSession(scratch.name, 9);
    try {
      const refused = dropAsOwner(scratch, { attempts: 1 });
      assert.equal(refused.ok, false);
      assert.match(refused.output, /55006/);
      assert.equal(holder.child.exitCode, null);
      assert.equal(exists(scratch.name), true);
    } finally {
      await holder.exited;
      assert.equal(dropAsOwner(scratch).ok, true);
    }
  },
);

test('a migrator-verified service connects as its named migrator only, never DATABASE_URL (Codex on #178)', () => {
  const migratorServices = Object.entries(EXPECTED)
    .filter(([, entry]) => entry.connectAs === 'migrator')
    .map(([service]) => service);
  assert.ok(migratorServices.includes('construction'), migratorServices.join(', '));
  for (const service of migratorServices) {
    const key = `DATABASE_URL_${service.toUpperCase()}_MIGRATOR`;
    // Both set: the named migrator wins.
    assert.deepEqual(
      verifierConnection(service, {
        DATABASE_URL: 'postgresql://other@h/d',
        [key]: 'postgresql://m@h/d',
      }),
      { key, url: 'postgresql://m@h/d' },
    );
    // Only the generic one: refused, naming the variable — never a fallback.
    const refused = verifierConnection(service, {
      DATABASE_URL: 'postgresql://other@h/d',
      [`DATABASE_URL_${service.toUpperCase()}`]: 'postgresql://runtime@h/d',
    });
    assert.equal(refused.url, undefined);
    assert.equal(refused.key, key);
    assert.match(refused.error, new RegExp(`${key} is not set`));
    assert.ok(!refused.error.includes('other@'));
  }
});

test('a runtime-verified service keeps its order: DATABASE_URL, then DATABASE_URL_<SVC>', () => {
  const runtimeService = Object.entries(EXPECTED).find(([, entry]) => !entry.connectAs)?.[0];
  if (!runtimeService) return; // every service verified as its migrator — nothing to order
  const key = `DATABASE_URL_${runtimeService.toUpperCase()}`;
  assert.deepEqual(verifierConnection(runtimeService, { DATABASE_URL: 'a', [key]: 'b' }), {
    key: 'DATABASE_URL',
    url: 'a',
  });
  assert.deepEqual(verifierConnection(runtimeService, { [key]: 'b' }), { key, url: 'b' });
  assert.match(verifierConnection(runtimeService, {}).error, new RegExp(`${key} is not set`));
});

test('a migrator-verified service is verified only as exactly its migrator — never a superuser or another role (Codex round 3)', () => {
  assert.equal(
    verifierRoleProblem(
      'construction',
      'rasta_construction_migrator|rasta_construction_migrator|f\n',
    ),
    null,
  );
  assert.match(
    verifierRoleProblem('construction', 'rasta|rasta|t'),
    /rasta, a superuser — not rasta_construction_migrator/,
  );
  assert.match(
    verifierRoleProblem('construction', 'rasta_construction|rasta_construction|f'),
    /connected as rasta_construction — not rasta_construction_migrator/,
  );
  assert.match(
    verifierRoleProblem('construction', 'rasta_construction_migrator|rasta_construction|f'),
    /rasta_construction \(SET ROLE rasta_construction_migrator\) — not/,
  );
  assert.match(verifierRoleProblem('construction', ''), /could not tell/);
  const runtimeService = Object.entries(EXPECTED).find(([, entry]) => !entry.connectAs)?.[0];
  if (runtimeService) assert.equal(verifierRoleProblem(runtimeService, 'rasta|rasta|t'), null);
});

// ---------------------------------------------------------------------------
// A down.sql run as a file (psqlFileRunner)
//
// The supported rollback path (docs/runbooks/database-bootstrap.md):
//
//   psql -X -v ON_ERROR_STOP=1 --single-transaction --file <down.sql>
//
// The whole file is one transaction, so a rollback that fails late leaves
// nothing behind — not a half-dropped schema, not deleted data with the ledger
// row still present — and `SET LOCAL` works. A file that is its own
// `BEGIN … COMMIT` as a whole, or that declares `-- rasta:no-transaction` on its
// first line, runs with plain `--file` instead; `downFileMode` decides from the
// file, and a file of no recognised shape is refused rather than run.
// ---------------------------------------------------------------------------

/**
 * Builds `setup` in schema `target` of a scratch database, records an empty
 * `target` as the state before it, then runs `down` as a file. Returns
 * `{ down, still, rows, assertion }`: the file run's result, whether each named
 * table survives, how many rows each surviving table holds, and the verifier's
 * exact-inverse assertion against the empty state.
 */
function downFileCase(setup, down, tables) {
  const scratch = newScratchDatabase(LIB_PURPOSE, 'down_file');
  createAsOwner(scratch);
  const dir = mkdtempSync(join(tmpdir(), 'down-file-'));
  let primary = null;
  try {
    const run = (script) => psqlAt(libDatabaseUrl, script, scratch.name);
    const must = (result, what) => {
      if (result.status !== 0) throw new Error(`${what}: ${result.stderr}`);
    };
    must(
      run(
        'CREATE SCHEMA target;' +
          snapshotStoreScript('meta') +
          recordSnapshotScript('meta', 'before', 'target'),
      ),
      'record before',
    );
    must(run(`SET search_path TO target; ${setup}`), 'up');
    const file = join(dir, 'down.sql');
    writeFileSync(file, down);
    const target = new URL(libDatabaseUrl);
    target.pathname = `/${scratch.name}`;
    const ran = psqlFileRunner(target.toString(), 'target')(file);
    const still = {};
    const rows = {};
    for (const table of tables) {
      const seen = psqlRunner(target.toString())(
        `SELECT to_regclass('target.${table}') IS NOT NULL`,
      );
      assert.equal(seen.ok, true, seen.output);
      still[table] = seen.stdout.trim() === 't';
      if (still[table]) {
        const counted = psqlRunner(target.toString())(`SELECT count(*) FROM target.${table}`);
        assert.equal(counted.ok, true, counted.output);
        rows[table] = Number(counted.stdout.trim());
      }
    }
    const assertion = run(
      assertSnapshotScript('meta', 'before', 'target', 'down: m1', undefined, {}),
    );
    return { down: ran, still, rows, assertion };
  } catch (error) {
    primary = error;
    throw error;
  } finally {
    rmSync(dir, { recursive: true, force: true });
    const dropped = dropAsOwner(scratch);
    // eslint-disable-next-line no-unsafe-finally
    if (!primary && !dropped.ok) throw new Error(`cleanup failed: ${dropped.output}`);
  }
}

const TWO_TABLES = 'CREATE TABLE a (x int); CREATE TABLE b (x int); INSERT INTO a VALUES (1);';

test(
  'a down whose preflight raises stops there: nothing after it runs',
  { skip: noDatabase },
  () => {
    const result = downFileCase(
      TWO_TABLES,
      [
        "DO $$ BEGIN IF EXISTS (SELECT 1 FROM a) THEN RAISE EXCEPTION 'refusing to roll back: a holds rows'; END IF; END $$;",
        'DROP TABLE b;',
        'DROP TABLE a;',
      ].join('\n'),
      ['a', 'b'],
    );
    assert.equal(result.down.ok, false);
    assert.match(result.down.output, /refusing to roll back: a holds rows/);
    // Not one later statement ran — psql did not carry on past the error.
    assert.deepEqual(result.still, { a: true, b: true });
  },
);

test(
  'a down that fails on a late statement leaves nothing behind: the file is one transaction',
  { skip: noDatabase },
  () => {
    const result = downFileCase(
      TWO_TABLES,
      // Without --single-transaction `a` would be dropped, and committed, before the statement that fails.
      'DROP TABLE a;\nDROP TABLE no_such_table;\nDROP TABLE b;',
      ['a', 'b'],
    );
    assert.equal(result.down.mode, 'single-transaction');
    assert.equal(result.down.ok, false);
    assert.match(result.down.output, /no_such_table/);
    assert.deepEqual(result.still, { a: true, b: true });
  },
);

test('a down that deletes data and then fails does not lose the data', { skip: noDatabase }, () => {
  const result = downFileCase(
    TWO_TABLES,
    'DELETE FROM a;\nDROP TABLE b;\nDROP TABLE no_such_table;',
    ['a', 'b'],
  );
  assert.equal(result.down.ok, false);
  assert.deepEqual(result.still, { a: true, b: true });
  assert.deepEqual(result.rows, { a: 1, b: 0 });
});

test(
  'SET LOCAL in a down takes effect: it runs inside the transaction',
  { skip: noDatabase },
  () => {
    const result = downFileCase(
      TWO_TABLES,
      [
        "SET LOCAL lock_timeout = '1234ms';",
        "DO $$ BEGIN IF current_setting('lock_timeout') <> '1234ms' THEN RAISE EXCEPTION 'lock_timeout was not applied'; END IF; END $$;",
        'DROP TABLE a;',
        'DROP TABLE b;',
      ].join('\n'),
      ['a', 'b'],
    );
    assert.equal(result.down.ok, true, result.down.output);
    assert.deepEqual(result.still, { a: false, b: false });
  },
);

test(
  'a down that is its own BEGIN … COMMIT runs as it is, and a failure leaves the schema as it was',
  { skip: noDatabase },
  () => {
    const failing = downFileCase(
      TWO_TABLES,
      'BEGIN;\nDROP TABLE a;\nDROP TABLE no_such_table;\nDROP TABLE b;\nCOMMIT;',
      ['a', 'b'],
    );
    assert.equal(failing.down.mode, 'own-transaction');
    assert.equal(failing.down.ok, false);
    assert.deepEqual(failing.still, { a: true, b: true });

    const ok = downFileCase(TWO_TABLES, 'BEGIN;\nDROP TABLE a;\nDROP TABLE b;\nCOMMIT;', [
      'a',
      'b',
    ]);
    assert.equal(ok.down.mode, 'own-transaction');
    assert.equal(ok.down.ok, true, ok.down.output);
    assert.deepEqual(ok.still, { a: false, b: false });
  },
);

test(
  'a down with transaction control anywhere but around the whole file is refused, not run',
  { skip: noDatabase },
  () => {
    const result = downFileCase(
      TWO_TABLES,
      'BEGIN;\nDROP TABLE a;\nCOMMIT;\nDROP TABLE no_such_table;\nDROP TABLE b;',
      ['a', 'b'],
    );
    assert.equal(result.down.ok, false);
    assert.match(result.down.output, /not a runnable down\.sql/);
    assert.deepEqual(result.still, { a: true, b: true });
  },
);

test(
  'a user psqlrc cannot turn ON_ERROR_STOP off: psql is started with -X',
  { skip: noDatabase },
  () => {
    const home = mkdtempSync(join(tmpdir(), 'psqlrc-'));
    const previous = process.env.HOME;
    try {
      writeFileSync(join(home, '.psqlrc'), '\\set ON_ERROR_STOP off\n');
      process.env.HOME = home;
      process.env.PSQLRC = join(home, '.psqlrc');
      const result = downFileCase(TWO_TABLES, 'DROP TABLE no_such_table;\nDROP TABLE a;', ['a']);
      assert.equal(result.down.ok, false);
      // Had the psqlrc been read, the second statement would have run and been refused as
      // "current transaction is aborted".
      assert.doesNotMatch(result.down.output, /aborted/);
      assert.deepEqual(result.still, { a: true });
    } finally {
      if (previous === undefined) delete process.env.HOME;
      else process.env.HOME = previous;
      delete process.env.PSQLRC;
      rmSync(home, { recursive: true, force: true });
    }
  },
);

test('a schema that is not a plain identifier is refused before psql is started', () => {
  assert.throws(() => psqlFileRunner('postgresql://u@h/d', 'x"; DROP SCHEMA y; --'), /plain/);
});

// ---------------------------------------------------------------------------
// downFileMode: how a down.sql is run, and the rules a file must meet for it
// ---------------------------------------------------------------------------

const LEDGER = `DELETE FROM "_prisma_migrations" WHERE "migration_name" = '20260101000000_x';`;

test('a file without transaction control is single-transaction', () => {
  assert.deepEqual(downFileMode(`DROP TABLE a;\n${LEDGER}\n`), {
    mode: 'single-transaction',
    problems: [],
  });
});

test('transaction words inside comments, strings and DO blocks are not transaction control', () => {
  const sql = [
    '-- BEGIN; COMMIT;',
    '/* COMMIT; */',
    "SELECT 'BEGIN; COMMIT;';",
    'DO $guard$',
    'BEGIN',
    '  IF true THEN NULL; END IF;',
    'END',
    '$guard$;',
    'DROP TABLE a;',
    LEDGER,
  ].join('\n');
  assert.deepEqual(downFileMode(sql), { mode: 'single-transaction', problems: [] });
});

test('a file that is BEGIN … COMMIT as a whole is own-transaction', () => {
  assert.deepEqual(downFileMode(`-- why\nBEGIN;\nDROP TABLE a;\n${LEDGER}\nCOMMIT;\n`), {
    mode: 'own-transaction',
    problems: [],
  });
});

test('transaction control that is not exactly one BEGIN first and one COMMIT last is a problem', () => {
  for (const sql of [
    `BEGIN;\nDROP TABLE a;\nCOMMIT;\nDROP TABLE b;\n${LEDGER}`,
    `DROP TABLE a;\nBEGIN;\nDROP TABLE b;\n${LEDGER}\nCOMMIT;`,
    `DROP TABLE a;\nCOMMIT;`,
    `BEGIN;\nDROP TABLE a;\nSAVEPOINT s;\nCOMMIT;`,
    `BEGIN;\nDROP TABLE a;\nBEGIN;\nCOMMIT;\nCOMMIT;`,
    `BEGIN;\nDROP TABLE a;`,
    `BEGIN;\nDROP TABLE a;\nROLLBACK;`,
  ]) {
    const { problems } = downFileMode(sql);
    assert.equal(problems.length, 1, sql);
    assert.match(problems[0], /transaction control is allowed only as one BEGIN first/);
  }
});

test('the no-transaction marker is only the first line, exactly', () => {
  const ok = `${NO_TRANSACTION_MARKER}\nDROP INDEX CONCURRENTLY IF EXISTS ix;\n${LEDGER}\n`;
  assert.deepEqual(downFileMode(ok), { mode: 'no-transaction', problems: [] });
  const later = downFileMode(`-- why\n${ok}`);
  assert.equal(later.mode, 'single-transaction');
  assert.match(later.problems.join(), /must be the first line/);
});

test('a no-transaction file holds only the allow-listed statements and ends with its ledger DELETE', () => {
  const m = NO_TRANSACTION_MARKER;
  const problemsOf = (body) => downFileMode(`${m}\n${body}`).problems.join('\n');
  const allowed = /may hold only DROP INDEX CONCURRENTLY IF EXISTS/;
  // What is allowed.
  assert.equal(problemsOf(`DROP INDEX CONCURRENTLY IF EXISTS ix;\n${LEDGER}`), '');
  assert.equal(problemsOf(`DROP INDEX CONCURRENTLY IF EXISTS "s"."ix";\n${LEDGER}`), '');
  assert.equal(problemsOf(LEDGER), '');
  // No CREATE INDEX in any form (Codex on #237, round 3): a CONCURRENTLY build that fails leaves an
  // INVALID index, a retry's IF NOT EXISTS skips it, and the ledger row is deleted all the same.
  for (const create of [
    'CREATE INDEX CONCURRENTLY IF NOT EXISTS ix ON t (c)',
    'CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS ix ON t (a, b)',
    'CREATE INDEX CONCURRENTLY ix ON t (c)',
    'CREATE UNIQUE INDEX CONCURRENTLY ix ON t (c)',
    'CREATE INDEX IF NOT EXISTS ix ON t (c)',
  ]) {
    assert.match(problemsOf(`${create};\n${LEDGER}`), allowed, create);
    assert.match(
      problemsOf(`DROP INDEX CONCURRENTLY IF EXISTS ix;\n${create};\n${LEDGER}`),
      /no CREATE INDEX of any form/,
      create,
    );
  }
  // Re-runnability: the IF [NOT] EXISTS forms only.
  assert.match(problemsOf(`DROP INDEX CONCURRENTLY ix;\n${LEDGER}`), allowed);
  assert.match(problemsOf(`CREATE INDEX CONCURRENTLY ix ON t (c);\n${LEDGER}`), allowed);
  assert.match(problemsOf(`DROP INDEX IF EXISTS ix;\n${LEDGER}`), allowed);
  // Codex on #237 (MED): a multi-action ALTER with one IF EXISTS is not re-runnable.
  assert.match(
    problemsOf(
      `ALTER TABLE IF EXISTS t DROP COLUMN a, DROP COLUMN b;\nDROP INDEX CONCURRENTLY IF EXISTS ix;\n${LEDGER}`,
    ),
    /"ALTER TABLE IF EXISTS t DROP COLUMN a, DROP COLUMN b" is none of them/,
  );
  assert.match(problemsOf(`ALTER TABLE t ADD COLUMN IF NOT EXISTS c int;\n${LEDGER}`), allowed);
  // Everything else is refused: data, DDL of any other kind, a second ledger DELETE, a statement
  // hiding behind an allowed one.
  for (const statement of [
    'DELETE FROM t',
    'UPDATE t SET c = 1',
    'INSERT INTO t VALUES (1)',
    'TRUNCATE t',
    'DO $$ BEGIN NULL; END $$',
    'DROP TABLE IF EXISTS t',
    'CREATE TABLE IF NOT EXISTS t (c int)',
    'SELECT 1',
    'DELETE FROM "_prisma_migrations" WHERE "migration_name" = \'other\' OR true',
    `${LEDGER.slice(0, -1)}`,
  ]) {
    assert.match(
      problemsOf(`${statement};\nDROP INDEX CONCURRENTLY IF EXISTS ix;\n${LEDGER}`),
      allowed,
      statement,
    );
  }
  assert.match(
    problemsOf(
      `DROP INDEX CONCURRENTLY IF EXISTS ix; DROP INDEX CONCURRENTLY IF EXISTS "a"; SELECT 1;\n${LEDGER}`,
    ),
    /"SELECT 1" is none of them/,
  );
  // The ledger DELETE: once, last.
  assert.match(
    problemsOf(`DROP INDEX CONCURRENTLY IF EXISTS ix;`),
    /must end with its ledger DELETE/,
  );
  assert.match(
    problemsOf(`${LEDGER}\nDROP INDEX CONCURRENTLY IF EXISTS ix;`),
    /must end with its ledger DELETE/,
  );
  assert.match(
    problemsOf(`BEGIN;\nDROP INDEX CONCURRENTLY IF EXISTS ix;\n${LEDGER}\nCOMMIT;`),
    /must not contain transaction control/,
  );
});

// ---------------------------------------------------------------------------
// lexSql: what is code and what is not (Codex on #237, HIGH)
// ---------------------------------------------------------------------------

test('lexSql keeps a string, an identifier and a comment from hiding or faking a statement', () => {
  const statementsOf = (sql) => lexSql(sql).statements;
  // The case Codex found: the `--` is inside a string, so the COMMIT after it is code.
  assert.deepEqual(statementsOf("SELECT '--'; COMMIT;"), ["SELECT ''", 'COMMIT']);
  // Doubled quote, and a `;` / `--` / `/*` inside a string.
  assert.deepEqual(statementsOf("SELECT 'it''s; -- /* x'; COMMIT;"), ["SELECT ''", 'COMMIT']);
  // E'' strings: a backslash escapes the quote; a plain string's backslash escapes nothing.
  assert.deepEqual(statementsOf("SELECT E'a\\'; COMMIT;'; ROLLBACK;"), ["SELECT E''", 'ROLLBACK']);
  assert.deepEqual(statementsOf("SELECT 'a\\'; COMMIT;"), ["SELECT ''", 'COMMIT']);
  assert.deepEqual(statementsOf("SELECT e'x\\\\'; COMMIT;"), ["SELECT e''", 'COMMIT']);
  // A name that merely ends in E is not an escape-string prefix.
  assert.deepEqual(statementsOf("SELECT name_E'a\\'; COMMIT;"), ["SELECT name_E''", 'COMMIT']);
  // Double-quoted identifiers, kept verbatim; `""` for a quote; `;` and `--` inside are inert.
  assert.deepEqual(statementsOf('DROP TABLE "a;--b"; COMMIT;'), ['DROP TABLE "a;--b"', 'COMMIT']);
  assert.deepEqual(statementsOf('DROP TABLE "a""; COMMIT; --"; COMMIT;'), [
    'DROP TABLE "a""; COMMIT; --"',
    'COMMIT',
  ]);
  // Dollar quotes: $$ and $tag$, and a different tag inside does not close it.
  assert.deepEqual(statementsOf("DO $$ BEGIN PERFORM 'x'; COMMIT; END $$; COMMIT;"), [
    'DO $$',
    'COMMIT',
  ]);
  assert.deepEqual(statementsOf('DO $t$ x $$; COMMIT; $$ y $t$; COMMIT;'), ['DO $$', 'COMMIT']);
  // A `$` that continues an identifier is not a quote; a parameter is not one either.
  assert.deepEqual(statementsOf('SELECT a$b$c; COMMIT;'), ['SELECT a$b$c', 'COMMIT']);
  assert.deepEqual(statementsOf('SELECT $1; COMMIT;'), ['SELECT $1', 'COMMIT']);
  // Two dollar quotes back to back are two quotes.
  assert.deepEqual(statementsOf('DO $$a$$$$b$$; COMMIT;'), ['DO $$$$', 'COMMIT']);
  // Block comments nest; a line comment ends at its newline and hides nothing after it.
  assert.deepEqual(statementsOf('/* a /* b; COMMIT; */ c; COMMIT; */ SELECT 1; COMMIT;'), [
    'SELECT 1',
    'COMMIT',
  ]);
  assert.deepEqual(statementsOf('-- x; COMMIT;\nSELECT 1; COMMIT; -- y'), ['SELECT 1', 'COMMIT']);
  assert.deepEqual(statementsOf('SELECT 1 /* \' */; COMMIT; /* " */'), ['SELECT 1', 'COMMIT']);
  // No semicolon at the end is still a statement.
  assert.deepEqual(statementsOf('DROP TABLE a; COMMIT'), ['DROP TABLE a', 'COMMIT']);
  assert.deepEqual(lexSql('SELECT 1; COMMIT; -- done').problems, []);
});

test('lexSql refuses a backslash inside an ordinary string; an E-string keeps its explicit handling (Codex on #237, round 3, HIGH)', () => {
  const problemsOf = (sql) => lexSql(sql).problems.join();
  const plain = /a backslash inside an ordinary '…' string/;
  // With standard_conforming_strings = off, `\'` is an escaped quote and the string runs on.
  assert.match(problemsOf("SELECT 'a\\''; COMMIT; --';"), plain);
  assert.match(problemsOf("SELECT 'a\\'; COMMIT;"), plain);
  assert.match(problemsOf("SELECT 'C:\\dir';"), plain);
  assert.match(problemsOf("SELECT 'a' || 'b\\n';"), plain);
  // Not one: no backslash, an E-string, an identifier, a dollar quote, a comment.
  assert.equal(problemsOf("SELECT 'a''b', E'a\\'b\\n', \"x\\y\", 'z';"), '');
  assert.equal(problemsOf("DO $$ SELECT 'a\\n' $$; -- 'a\\n'\n/* 'a\\n' */ SELECT 1;"), '');
  assert.match(downFileMode("DROP TABLE a;\nSELECT 'a\\'';\n").problems.join(), plain);
});

test('a down.sql may not touch standard_conforming_strings or backslash_quote, in any form (Codex on #237, round 3, HIGH)', () => {
  const refused =
    /must not SET, RESET or set_config standard_conforming_strings or backslash_quote/;
  for (const sql of [
    'SET standard_conforming_strings = off;\nDROP TABLE a;',
    'set standard_conforming_strings to on;\nDROP TABLE a;',
    'SET LOCAL standard_conforming_strings = off;\nDROP TABLE a;',
    'RESET standard_conforming_strings;\nDROP TABLE a;',
    "SELECT set_config('standard_conforming_strings', 'off', true);\nDROP TABLE a;",
    "DO $$ BEGIN PERFORM set_config('standard_conforming_strings', 'off', true); END $$;",
    'SET backslash_quote = on;\nDROP TABLE a;',
    'RESET BACKSLASH_QUOTE;\nDROP TABLE a;',
    'ALTER ROLE x SET standard_conforming_strings = off;',
    'BEGIN;\nSET standard_conforming_strings = off;\nDROP TABLE a;\nCOMMIT;',
    `${NO_TRANSACTION_MARKER}\nSET standard_conforming_strings = off;\nDROP INDEX CONCURRENTLY IF EXISTS ix;\n${LEDGER}`,
  ]) {
    assert.match(downFileMode(sql).problems.join('\n'), refused, sql);
  }
  // Other settings, and the word in nothing, are fine.
  assert.deepEqual(downFileMode("SET LOCAL lock_timeout = '2s';\nDROP TABLE a;").problems, []);
});

test('lexSql reports what is left open, and every psql meta-command', () => {
  for (const [sql, what] of [
    ["SELECT 'open; COMMIT;", /unterminated string/],
    ['DROP TABLE "open; COMMIT;', /unterminated "identifier"/],
    ['SELECT 1; /* open /* nested */ COMMIT;', /unterminated \/\* comment/],
    ['DO $$ open; COMMIT;', /unterminated \$\$ quote/],
    ['DO $tag$ open $$ COMMIT;', /unterminated \$tag\$ quote/],
  ]) {
    assert.match(lexSql(sql).problems.join(), what, sql);
    assert.match(downFileMode(sql).problems.join(), /the file has an unterminated/, sql);
  }
  assert.deepEqual(lexSql('DROP TABLE a;\n\\echo hi\n').metaCommands, ['\\echo hi']);
  assert.deepEqual(lexSql('  \\i other.sql').metaCommands, ['\\i other.sql']);
  assert.deepEqual(lexSql('SELECT 1 \\gset').metaCommands, ['SELECT 1 \\gset']);
  // A backslash in a string, an escape string, an identifier, a dollar quote or a comment is no command
  // (a backslash in an ordinary string is refused as a problem instead, above).
  assert.deepEqual(
    lexSql(
      ["SELECT '\\n', E'\\n', \"a\\b\";", 'DO $$ \\q $$;', '-- \\q', '/* \\q */ SELECT 1;'].join(
        '\n',
      ),
    ).metaCommands,
    [],
  );
  assert.match(
    downFileMode('DROP TABLE a;\n\\set ON_ERROR_STOP off\n').problems.join(),
    /a psql meta-command is not allowed in a down\.sql: "\\set ON_ERROR_STOP off"/,
  );
});

test("a string cannot hide transaction control: SELECT '--'; COMMIT; is seen (Codex on #237, HIGH)", () => {
  const sql = `BEGIN;\nDROP TABLE a;\nSELECT '--'; COMMIT;\nDROP TABLE b;\n${LEDGER}\nCOMMIT;`;
  const { problems } = downFileMode(sql);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /transaction control is allowed only as one BEGIN first/);
  // And the same trick in the marked mode.
  assert.match(
    downFileMode(`${NO_TRANSACTION_MARKER}\nSELECT '--'; COMMIT;\n${LEDGER}`).problems.join('\n'),
    /transaction control/,
  );
});

test(
  'Codex’s example, run for real: the verifier refuses the file before running any of it',
  { skip: noDatabase },
  () => {
    const result = downFileCase(
      TWO_TABLES,
      // Own-transaction on its face; the string hides a COMMIT that would make `DROP TABLE a`
      // permanent before the statement that fails.
      `BEGIN;\nDROP TABLE a;\nSELECT '--'; COMMIT;\nDROP TABLE no_such_table;\nDROP TABLE b;\n${LEDGER}\nCOMMIT;`,
      ['a', 'b'],
    );
    assert.equal(result.down.ok, false);
    assert.match(result.down.output, /not a runnable down\.sql/);
    assert.match(result.down.output, /transaction control is allowed only/);
    assert.equal(result.down.mode, undefined, 'psql was never started');
    assert.deepEqual(result.still, { a: true, b: true });
    assert.deepEqual(result.rows, { a: 1, b: 0 });
  },
);

test(
  'Codex’s standard_conforming_strings example, run for real: refused before psql runs, the tables untouched (round 3)',
  { skip: noDatabase },
  () => {
    // With standard_conforming_strings = off the server reads `'x\\''` as one string, so the verifier's
    // lexer saw the COMMIT inside it as text while it was code, and `DROP TABLE a` became permanent
    // before the statement that fails.
    const down = [
      'BEGIN;',
      'DROP TABLE a;',
      'SET standard_conforming_strings = off;',
      "SELECT 'x\\''; COMMIT; --';",
      'DROP TABLE no_such_table;',
      'DROP TABLE b;',
      LEDGER,
      'COMMIT;',
    ].join('\n');
    const result = downFileCase(TWO_TABLES, down, ['a', 'b']);
    assert.equal(result.down.ok, false);
    assert.match(result.down.output, /not a runnable down\.sql/);
    assert.match(
      result.down.output,
      /must not SET, RESET or set_config standard_conforming_strings/,
    );
    assert.match(result.down.output, /a backslash inside an ordinary '…' string/);
    assert.equal(result.down.mode, undefined, 'psql was never started');
    assert.deepEqual(result.still, { a: true, b: true });
    assert.deepEqual(result.rows, { a: 1, b: 0 });

    // The backslash alone is enough, with no SET in the file: the session's own setting might be off.
    const bare = downFileCase(
      TWO_TABLES,
      "BEGIN;\nDROP TABLE a;\nSELECT 'x\\''; COMMIT; --';\nDROP TABLE no_such_table;\nCOMMIT;",
      ['a', 'b'],
    );
    assert.equal(bare.down.ok, false);
    assert.match(bare.down.output, /a backslash inside an ordinary '…' string/);
    assert.equal(bare.down.mode, undefined, 'psql was never started');
    assert.deepEqual(bare.still, { a: true, b: true });
  },
);

test(
  'a psql meta-command in a down is refused before psql is started',
  { skip: noDatabase },
  () => {
    const result = downFileCase(TWO_TABLES, 'DROP TABLE a;\n\\set ON_ERROR_STOP off\n', ['a']);
    assert.equal(result.down.ok, false);
    assert.match(result.down.output, /a psql meta-command is not allowed/);
    assert.deepEqual(result.still, { a: true });
  },
);

test('every down.sql of every service has a mode, and is valid for it', () => {
  const modes = {};
  const marked = [];
  for (const service of servicesWithMigrations()) {
    for (const name of migrationNames(service)) {
      const file = join(
        ROOT,
        'services',
        `${service}-service`,
        'prisma',
        'migrations',
        name,
        'down.sql',
      );
      const { mode, problems } = downFileMode(readFileSync(file, 'utf8'));
      assert.deepEqual(problems, [], `${service}/${name}/down.sql`);
      modes[mode] = (modes[mode] ?? 0) + 1;
      if (mode === 'no-transaction') marked.push(`${service}/${name}`);
    }
  }
  // Marker files are an exception that has to be argued for: a new one is added here on purpose.
  assert.deepEqual(marked, []);
  assert.ok((modes['single-transaction'] ?? 0) > 0);
});

test('the runbook gives exactly the verifier command: -X and --single-transaction, rollback example included', () => {
  const runbook = readFileSync(join(ROOT, 'docs', 'runbooks', 'database-bootstrap.md'), 'utf8');
  const invocations = [...runbook.matchAll(/psql "<URL[^`]*?down\.sql/g)].map((m) => m[0]);
  // The command of § «اجرای down.sql» and the guard's rollback example.
  assert.ok(invocations.length >= 2);
  for (const invocation of invocations) {
    assert.match(invocation, /-X -q -v ON_ERROR_STOP=1 --single-transaction/, invocation);
  }
  assert.doesNotMatch(runbook, /خودشان `BEGIN … COMMIT` دارند/);
});

test('the probe of 20261107120000 over used data asks what its WARNING counts, word for word', () => {
  const up = readFileSync(
    join(
      ROOT,
      'services',
      'economic-service',
      'prisma',
      'migrations',
      '20261107120000_hold_funded_at_commit',
      'migration.sql',
    ),
    'utf8',
  );
  const warning = up.slice(up.lastIndexOf('DO $$'));
  assert.match(warning, /RAISE WARNING 'wallet_hold: holds naming a journal/);
  assert.ok(warning.includes(`WHERE ${HOLD_UNPROVEN_SINCE_AT_COMMIT}`), warning);
});

// ---------------------------------------------------------------------------
// Down chains in a rollback against real data (FU-240)
// ---------------------------------------------------------------------------

/** A service's migration names, sorted (`migrationNames`), and a reader for their migration.sql. */
function serviceMigrations(service) {
  const dir = join(ROOT, 'services', `${service}-service`, 'prisma', 'migrations');
  return {
    names: migrationNames(service),
    read: (name) => readFileSync(join(dir, name, 'migration.sql'), 'utf8'),
  };
}

const UTC_CLOCK_DEFAULTS = '20261106140000_utc_clock_defaults';

test('every rollback against real data leaves no newer migration applied under what it redefines', () => {
  const checked = [];
  for (const [service, entry] of Object.entries(EXPECTED)) {
    if (!entry.dataRollback) continue;
    const { names, read } = serviceMigrations(service);
    const { problems } = downChainProblems(entry.dataRollback, names, read);
    assert.deepEqual(problems, [], service);
    checked.push(service);
  }
  // Every service that has one; a rollback the loop skipped would pass unseen.
  assert.deepEqual(checked.sort(), [
    'asset',
    'construction',
    'document',
    'economic',
    'identity',
    'maintenance',
    'marketplace',
    'procurement',
  ]);
});

test("main's economic chains before #936's sync, which skipped 20261106140000, are refused by name", () => {
  const { names, read } = serviceMigrations('economic');
  const steps = EXPECTED.economic.dataRollback.steps.map((step) =>
    Array.isArray(step.runDownScript)
      ? { ...step, runDownScript: step.runDownScript.filter((name) => name !== UTC_CLOCK_DEFAULTS) }
      : step,
  );
  const { problems } = downChainProblems({ ...EXPECTED.economic.dataRollback, steps }, names, read);
  const named = problems.filter((problem) =>
    problem.includes(`while ${UTC_CLOCK_DEFAULTS} stays applied`),
  );
  // The seven chains #936's sync completed (one of them runs twice), and its funded-hold step.
  assert.ok(named.length >= 9, problems.join('\n'));
  assert.equal(named.length, problems.length, problems.join('\n'));
  for (const problem of named) {
    assert.match(problem, /redefines [^:]*stamp_transaction_held_at/);
    // The decision's default, wherever the chain takes its migration down too.
    if (problem.includes('20261106120000_transaction_hold_decision')) {
      assert.match(problem, /redefines [^:]*\btransaction_hold_decision\b/);
    }
    assert.match(problem, new RegExp(`List ${UTC_CLOCK_DEFAULTS} in the chain, before `));
  }
});

/** Three migrations: A creates, B is independent of it, C redefines what A created. */
function chainFixture(c) {
  const sql = {
    '1_a': `-- CREATE TABLE "commented_out" (id int);
CREATE TABLE "t" ("id" INT, "x" INT);
ALTER TABLE "t" ADD COLUMN "c" INT;
CREATE OR REPLACE FUNCTION "f"() RETURNS int AS $$ SELECT 1 $$ LANGUAGE sql;`,
    '2_b': `CREATE TABLE "u" ("id" INT);`,
    '3_c': c,
  };
  return { names: Object.keys(sql), read: (name) => sql[name] };
}
const run = (fixture, steps, migration = '1_a') =>
  downChainProblems({ migration, label: 'probe', steps }, fixture.names, fixture.read);

test('a chain that leaves a redefining migration applied is refused, naming it; an independent one is not', () => {
  for (const redefinition of [
    `ALTER TABLE "t" ALTER COLUMN "x" SET DEFAULT 2;`,
    `ALTER TABLE public."t" ALTER COLUMN "c" SET DEFAULT 2;`,
    `CREATE OR REPLACE FUNCTION f() RETURNS int AS $$ SELECT 2 $$ LANGUAGE sql;`,
    `CREATE TRIGGER "g" BEFORE INSERT ON "t" FOR EACH ROW EXECUTE FUNCTION "f"();`,
    `CREATE INDEX "i" ON "t" ("x");`,
    `COMMENT ON COLUMN "t"."x" IS 'x';`,
    `DROP FUNCTION "f"();`,
  ]) {
    const fixture = chainFixture(redefinition);
    const steps = [
      { label: 'down', runDownScript: ['1_a'] },
      { label: 'up', reapply: true },
    ];
    const { problems, keptApplied } = run(fixture, steps);
    assert.equal(problems.length, 1, `${redefinition}\n${problems.join('\n')}`);
    assert.match(problems[0], /step 1 \("down"\): rolls back 1_a while 3_c stays applied/);
    assert.match(problems[0], /List 3_c in the chain, before 1_a\./);
    assert.doesNotMatch(problems[0], /2_b/);
    assert.deepEqual(keptApplied.get(0), ['2_b', '3_c']);

    // Listed, newest first: nothing to refuse, and only the independent one stays applied.
    const listed = run(fixture, [
      { label: 'down', runDownScript: ['3_c', '1_a'] },
      { label: 'up', reapply: true },
    ]);
    assert.deepEqual(listed.problems, [], redefinition);
    assert.deepEqual(listed.keptApplied.get(0), ['2_b']);
  }
  // A column A never added, of a table A never created, is not A's.
  for (const unrelated of [
    `ALTER TABLE "v" ALTER COLUMN "x" SET DEFAULT 2;`,
    `ALTER TABLE "u" ADD COLUMN "c" INT;`,
    `-- ALTER TABLE "t" ALTER COLUMN "x" SET DEFAULT 2;\nSELECT 'ALTER TABLE t';`,
  ]) {
    const { problems } = run(chainFixture(unrelated), [
      { label: 'down', runDownScript: true },
      { label: 'up', reapply: true },
    ]);
    assert.deepEqual(problems, [], unrelated);
  }
});

test('what a migration creates and redefines, read past comments and strings', () => {
  assert.deepEqual([...objectsCreated(chainFixture('').read('1_a'))].sort(), ['f', 't', 't.c']);
  assert.deepEqual(
    [
      ...objectsRedefined(
        `ALTER TABLE ONLY "Mixed"."T" ALTER COLUMN "x" DROP DEFAULT, DROP CONSTRAINT "k";
         -- DROP TABLE "gone";
         SELECT 'DROP TABLE nope';`,
      ),
    ].sort(),
    ['T', 'T.x', 'k'],
  );
  assert.throws(() => objectsCreated(`SELECT 'unterminated`), /cannot be read as SQL/);
});

test('every step whose effect on the ledger cannot be told is refused', () => {
  const fixture = chainFixture(`CREATE TABLE "w" ("id" INT);`);
  const cases = [
    [[{ label: 's', runDownScript: ['9_x'] }], /no such migration: 9_x/],
    [[{ label: 's', runDownScript: [] }], /names no migration/],
    [[{ label: 's', runDownScript: ['2_b', '3_c'] }], /runs newest first/],
    [
      [
        { label: 'd', runDownScript: ['3_c'] },
        { label: 's', runDownScript: ['3_c'] },
      ],
      /step 2 \("s"\): rolls back 3_c, which is not applied/,
    ],
    [[{ label: 's', runDownScript: ['3_c'] }], /ends with 3_c rolled back/],
    [[{ label: 's', deployMustFail: 'boom' }], /with no migration pending/],
    [
      [
        { label: 'd', runDownScript: ['3_c'] },
        { label: 'f', deployMustFail: 'boom' },
        { label: 's', runDownScript: ['2_b'] },
      ],
      /a down while a failed deploy is unresolved/,
    ],
    [
      [
        { label: 'd', runDownScript: ['3_c'] },
        { label: 'f', deployMustFail: 'boom' },
        { label: 's', reapply: true },
      ],
      /a deploy while a failed deploy is unresolved/,
    ],
    [
      [
        { label: 'd', runDownScript: ['3_c'] },
        { label: 'f', deployMustFail: 'boom' },
        { label: 's', resolveRolledBack: '2_b' },
      ],
      /resolves 2_b, which is not a pending migration/,
    ],
    [
      [
        { label: 'd', runDownScript: ['3_c'] },
        { label: 'f', deployMustFail: 'boom' },
      ],
      /ends with a failed deploy unresolved/,
    ],
    [
      [{ label: 's', sql: `DELETE FROM "_prisma_migrations" WHERE migration_name = '3_c';` }],
      /writes _prisma_migrations/,
    ],
    [
      [
        {
          label: 's',
          sql: `DELETE FROM "_prisma_migrations" WHERE migration_name = '3_c' OR true AND rolled_back_at IS NOT NULL;`,
        },
      ],
      /writes _prisma_migrations/,
    ],
    [
      [
        {
          label: 's',
          sql: `DO $$ BEGIN UPDATE _prisma_migrations SET rolled_back_at = now(); END $$;`,
        },
      ],
      /writes _prisma_migrations/,
    ],
    [
      [{ label: 's', sql: `INSERT INTO public._prisma_migrations (id) VALUES ('x');` }],
      /writes _prisma_migrations/,
    ],
    [[{ label: 's' }], /a step of no known kind/],
  ];
  for (const [steps, problem] of cases) {
    const { problems } = run(fixture, steps);
    assert.ok(
      problems.some((text) => problem.test(text)),
      `${inspect(steps)}\n${problems.join('\n')}`,
    );
  }
});

test('refusals, failed deploys resolved as the runbook says, and the rolled-back cleanup are modelled', () => {
  const fixture = chainFixture(`CREATE TABLE "w" ("id" INT);`);
  const { problems, keptApplied } = run(fixture, [
    // A refusal changes nothing, so a down of an older one under it needs no newer listed.
    { label: 'refused', runDownScript: ['2_b'], mustFail: 'refusing' },
    { label: 'down', runDownScript: ['3_c', '2_b'] },
    { label: 'fails', deployMustFail: 'boom' },
    { label: 'P3009', deployMustFail: 'P3009' },
    // The deploy applied 2_b before 3_c failed.
    { label: 'resolve', resolveRolledBack: '3_c' },
    { label: 'down again', runDownScript: ['2_b'] },
    { label: 'up', reapply: true },
    {
      label: 'cleanup',
      sql: `DELETE FROM "_prisma_migrations" WHERE migration_name IN ('3_c') AND rolled_back_at IS NOT NULL;
            SELECT count(*) FROM "_prisma_migrations";`,
    },
  ]);
  assert.deepEqual(problems, []);
  assert.equal(keptApplied.has(0), false);
  assert.deepEqual(keptApplied.get(1), []);
  assert.deepEqual(keptApplied.get(5), []);
});

test('the verifier refuses an unmodellable rollback before it runs, and proves where it ends exact', () => {
  const runner = readFileSync(join(ROOT, 'scripts', 'verify-migration-reversible.mjs'), 'utf8');
  const refusal = runner.indexOf('if (chainModel.problems.length > 0)');
  assert.ok(refusal > 0 && refusal < runner.indexOf("mustRun(\n    'clean scratch schema'"));
  const end = runner.indexOf("const context = 'the rollback against real data, at its end';");
  const wholeChain = runner.indexOf('// --- down ---');
  const dataSteps = runner.indexOf('for (const [stepIndex, step] of probe.steps.entries())');
  assert.ok(dataSteps > 0 && end > dataSteps && end < wholeChain);
  const proof = runner.slice(end, wholeChain);
  assert.match(
    proof,
    /assertSnapshotScript\(metaSchema, POST_UP, targetSchema, context, undefined, \{\n\s+extensionHome,/,
  );
  assert.match(proof, /sql\(ledgerAssertionScript\(migrations, context\)\)/);
  assert.match(proof, /if \(!exact\.ok\) fail\(/);
  assert.match(proof, /if \(!ledger\.ok\)\s+fail\(/);
});
