import { eligibilityClockSql } from '../packages/testing/src/eligibility-clock.ts';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { libpqInvocation } from './psql-prisma-url.mjs';

export {
  UNREADABLE_DATABASE_URL,
  UNSAFE_DATABASE_PARAMETER,
  UNUSABLE_PRISMA_OPTIONS,
  UNUSABLE_PRISMA_SCHEMA,
  libpqInvocation,
  psqlInvocation,
} from './psql-prisma-url.mjs';

// -----------------------------------------------------------------------------
// What each service's migration chain must leave behind, and the SQL that
// checks it.
//
// Extracted from `verify-migration-reversible.mjs` for the same reason
// `verify-outbox-b1-lib.mjs` and `ci-image-matrix-lib.mjs` exist: the verifier
// is a CLI that does its work at import time, so nothing inside it can be
// unit-tested in place. Everything here is a pure function of constants, the
// verifier imports it, and `verify-migration-reversible-lib.test.mjs` exercises
// the same code the verifier runs rather than a copy of it.
//
// The split is along one line: this file is *what is expected*, the CLI is
// *how it is executed*.
// -----------------------------------------------------------------------------

/**
 * A cancelled-before-hold order, as the running service writes one.
 *
 * Every column the other CHECK constraints demand is populated, because a row
 * that only satisfies the constraint under test would not prove anything about
 * a real database: it has to be an order the service could genuinely have
 * produced.
 *
 * `cancellation_cause` is filled in for a `CANCELLED` row (never for
 * `FUNDS_HELD`, which this helper also produces at the last step below) so
 * that `ck_order_cancelled_has_cause` — added later by
 * `20260917192908_supplier_performance_signals` and, unlike
 * `ck_order_held_has_transaction`, not the constraint this probe exists to
 * test — never fires here and is mistaken for it.
 */
export const CANCELLED_BEFORE_HOLD = (id, status = 'CANCELLED') => `
INSERT INTO "order" (
  "id", "organization_id", "supplier_organization_id", "placed_by", "status",
  "total_amount_minor", "currency", "economic_transaction_id",
  "idempotency_key", "correlation_id",
  "cancelled_at", "cancellation_reason", "cancellation_cause",
  "created_by", "updated_at"
) VALUES (
  '${id}', 'ORG-MIGCHECK-BUYER', 'ORG-MIGCHECK-SUPPLIER', 'USR-MIGCHECK', '${status}',
  250000, 'IRR', NULL,
  'KEY-${id}', 'COR-${id}',
  NOW(), 'cancelled before the saga created the obligation',
  ${status === 'CANCELLED' ? `'BUYER'` : 'NULL'},
  'USR-MIGCHECK', NOW()
);`;

/**
 * The rollback of `20260830103500_cancel_before_hold`, run against data only
 * the migration it reverses permits.
 *
 * The whole-chain reversal below cannot test this. It runs every `down.sql` in
 * order against a schema that was created seconds earlier and holds no rows, so
 * a down script that works on an empty table and fails on a real one passes it
 * — and a constraint-restoring rollback is exactly the kind that does. This
 * one restores a *narrower* CHECK, which PostgreSQL validates against every
 * existing row unless told otherwise.
 *
 * The step that matters is `down` itself succeeding. With a plain
 * `ADD CONSTRAINT`, it aborts here with a constraint violation naming the
 * seeded order, and the rollback is left part-applied.
 */
export const MARKETPLACE_DATA_ROLLBACK = {
  migration: '20260830103500_cancel_before_hold',
  label: 'a cancellation that happened before the hold',
  steps: [
    {
      label: 'seed: the widened constraint accepts a cancellation before the hold',
      sql: CANCELLED_BEFORE_HOLD('ORD_MIGCHECK_BEFORE'),
    },
    {
      // Run alone rather than as part of the chain: the init down script drops
      // the table, which would destroy the evidence this probe exists to check.
      label: 'down: the rollback succeeds with that order in the table',
      runDownScript: true,
    },
    {
      label: 'down: the order is still there, unaltered',
      sql: `
        DO $$
        DECLARE row_count INT;
        BEGIN
          SELECT count(*) INTO row_count FROM "order"
           WHERE id = 'ORD_MIGCHECK_BEFORE'
             AND status = 'CANCELLED'
             AND economic_transaction_id IS NULL
             AND cancellation_reason = 'cancelled before the saga created the obligation';
          IF row_count <> 1 THEN
            RAISE EXCEPTION
              'the rollback did not preserve the cancelled-before-hold order (found %)', row_count;
          END IF;
        END
        $$;`,
    },
    {
      label: 'down: the restored constraint still refuses a new violating insert',
      sql: CANCELLED_BEFORE_HOLD('ORD_MIGCHECK_AFTER'),
      mustFail: 'ck_order_held_has_transaction',
    },
    {
      // NOT VALID skips existing rows; it does not skip updates to them.
      // PostgreSQL checks the new row version, so a surviving row cannot be
      // edited into staying violating.
      label: 'down: the restored constraint still checks an update to the surviving row',
      sql: `UPDATE "order" SET cancellation_reason = 'edited'
             WHERE id = 'ORD_MIGCHECK_BEFORE';`,
      mustFail: 'ck_order_held_has_transaction',
    },
    { label: 'up again: the forward migration re-applies over the surviving order', reapply: true },
    {
      label: 'up again: the order survived the whole round trip',
      sql: `
        DO $$
        DECLARE row_count INT;
        BEGIN
          SELECT count(*) INTO row_count FROM "order"
           WHERE id = 'ORD_MIGCHECK_BEFORE'
             AND status = 'CANCELLED'
             AND economic_transaction_id IS NULL;
          IF row_count <> 1 THEN
            RAISE EXCEPTION 'the order did not survive down → up (found %)', row_count;
          END IF;
        END
        $$;`,
    },
    {
      label: 'up again: the widened constraint accepts a cancellation before the hold',
      sql: CANCELLED_BEFORE_HOLD('ORD_MIGCHECK_AFTER'),
    },
    {
      // The constraint is genuinely restored and not merely absent: a status
      // that does hold money is still required to name a transaction.
      label: 'up again: the widened constraint is not vacuous',
      sql: CANCELLED_BEFORE_HOLD('ORD_MIGCHECK_HELD', 'FUNDS_HELD'),
      mustFail: 'ck_order_held_has_transaction',
    },
    {
      label: 'clean up the probe rows',
      sql: `DELETE FROM "order" WHERE id LIKE 'ORD_MIGCHECK%';`,
    },
  ],
};

/**
 * An infected document as the **init** schema permitted one: no quarantine
 * record, because the columns did not exist yet.
 *
 * Every column the init CHECK constraints demand is populated, so the row is
 * one the service of that era could genuinely have written.
 */
export const INFECTED_WITHOUT_QUARANTINE = (id) => `
INSERT INTO "document" (
  "id", "organization_id", "object_key", "document_class", "status",
  "content_type", "size_bytes", "filename",
  "scan_state", "scan_engine", "scan_version", "scan_signature", "scanned_at",
  "upload_intent_id", "created_by", "updated_at"
) VALUES (
  '${id}', 'ORG-MIGCHECK-DOC', 'ORG-MIGCHECK-DOC/CONTRACT/${id}', 'CONTRACT', 'REGISTERED',
  'application/pdf', 4096, 'infected.pdf',
  'INFECTED', 'clamav', '1.5.4', 'Eicar-Test-Signature', NOW(),
  'UPI_MIGCHECK_${id}', 'USR-MIGCHECK', NOW()
);`;

/**
 * The forward migration applied over data the schema it upgrades allowed.
 *
 * `ck_document_infected_is_quarantined` is validated against every existing
 * row the moment it is added, and the init schema permitted an `INFECTED`
 * document with no quarantine record. Nothing ever produced one — the only
 * scanner was a stub that inspects nothing — but "no deployment happens to
 * hold that row" is a different claim from "this migration is safe", and the
 * difference only surfaces on the deployment that does hold one.
 *
 * The whole-chain reversal below cannot test this. It runs against a schema
 * created seconds earlier holding no rows, so a forward migration that works
 * on an empty table and aborts halfway on a populated one passes it — leaving
 * the columns added and the constraints missing, which is the worst of the
 * three possible outcomes.
 *
 * The steps run in the order the harness executes them: roll this migration
 * back to the init schema, seed the row that schema allowed, re-apply, and
 * assert the row came back **quarantined** rather than merely surviving.
 *
 * D-048's conversion (`20261012120000`) changes four of the columns this
 * migration adds, so it is rolled back first and re-applied with it. Rolled
 * back alone, the scan migration would drop the converted columns and its
 * re-apply add them back as `timestamp(3)`, under a ledger still listing the
 * conversion — which the chain reversal after this probe cannot see, since it
 * compares each down with the state *before* that migration. The last step
 * asserts the type.
 */
const DOCUMENT_INSTANTS_TIMESTAMPTZ = '20261012120000_document_instants_timestamptz';

export const DOCUMENT_DATA_ROLLBACK = {
  migration: '20260831180000_document_scan_lifecycle',
  label: 'an infected document registered before quarantine was recorded',
  steps: [
    {
      // Run alone rather than as part of the chain: the init down script drops
      // the table, and this probe needs the init schema still standing.
      label: 'down: the rollback succeeds and leaves the init schema behind',
      runDownScript: [DOCUMENT_INSTANTS_TIMESTAMPTZ, '20260831180000_document_scan_lifecycle'],
    },
    {
      label: 'down: the init schema accepts an infected document with no quarantine',
      sql: INFECTED_WITHOUT_QUARANTINE('DOC_MIGCHECK_INFECTED'),
    },
    { label: 'up again: the forward migration applies over that row', reapply: true },
    {
      label: 'up again: the row survived and was quarantined rather than left mid-policy',
      sql: `
        DO $$
        DECLARE row_count INT;
        BEGIN
          SELECT count(*) INTO row_count FROM "document"
           WHERE id = 'DOC_MIGCHECK_INFECTED'
             AND scan_state = 'INFECTED'
             AND scan_signature = 'Eicar-Test-Signature'
             AND quarantined_at IS NOT NULL
             AND quarantine_reason IS NOT NULL;
          IF row_count <> 1 THEN
            RAISE EXCEPTION
              'the infected document was not carried through and quarantined (found %)', row_count;
          END IF;
        END
        $$;`,
    },
    {
      label: 'up again: a new infected document with no quarantine is refused',
      sql: INFECTED_WITHOUT_QUARANTINE('DOC_MIGCHECK_REFUSED'),
      mustFail: 'ck_document_infected_is_quarantined',
    },
    {
      label: 'up again: a worker lease cannot be attached to a document that is not pending',
      sql: eligibilityClockSql`UPDATE "document" SET scan_lease_owner = 'worker-1',
              scan_lease_expires_at = NOW() + INTERVAL '1 minute'
             WHERE id = 'DOC_MIGCHECK_INFECTED';`,
      mustFail: 'ck_document_scan_lease_only_when_pending',
    },
    {
      label: 'up again: every instant is timestamptz again, the re-added scan columns included',
      sql: `
        DO $$
        DECLARE wrong TEXT;
        BEGIN
          SELECT string_agg(table_name || '.' || column_name, ', ') INTO wrong
            FROM information_schema.columns
           WHERE table_schema = current_schema()
             AND data_type = 'timestamp without time zone'
             AND table_name <> '_prisma_migrations';
          IF wrong IS NOT NULL THEN
            RAISE EXCEPTION 'still timestamp(3) after the re-apply: %', wrong;
          END IF;
        END
        $$;`,
    },
    {
      label: 'cleanup: the probe rows are removed before the chain reversal',
      sql: `DELETE FROM "document" WHERE id LIKE 'DOC_MIGCHECK_%';`,
    },
  ],
};

/** A payment intent as the schema before `20260930200000` holds it. */
const PAYMENT_INTENT_MIGCHECK = (id, status, failureReason) => `
INSERT INTO "payment_intent" (
  "id", "organization_id", "wallet_id", "provider", "amount_minor", "currency", "status",
  "failure_reason", "idempotency_key", "correlation_id", "authorized_at", "captured_at",
  "created_by"
) VALUES (
  '${id}', 'ORG-MIGCHECK', 'WLT_MIGCHECK', 'mock', 1000, 'IRR', '${status}',
  ${failureReason ? `'${failureReason}'` : 'NULL'}, 'KEY-${id}', 'COR-${id}', NOW(),
  ${status === 'CAPTURED' ? 'NOW()' : 'NULL'}, 'USR-MIGCHECK'
);`;

/**
 * The rollback of `20260930200000_payment_reconciliation_task`, against rows.
 *
 * Two things only data can show. The forward migration **backfills** a task
 * for every intent B0 (#143) already left marked, and nothing else; and the
 * down script **refuses** while a task is open, because dropping the queue
 * then would leave a held refund that nothing ever looks at again (ADR-064
 * step B1). The whole-chain reversal below runs on an empty table and sees
 * neither.
 *
 * Every later migration that hangs off the task table is rolled back first,
 * newest first (a `runDownScript` list runs in order), and re-applied with it:
 * B2's heal-window index and B3's resolution table. Rolling back the task
 * table alone dropped B2's index with it and the re-deploy never put it back
 * (the ledger still listed B2) — caught once B3's snapshot expected it. The
 * probe also shows B3's down script refusing while ANY resolution exists — a
 * decided one included, since those rows are the only record of the evidence
 * (Codex on #175, HIGH 2) — and the table refusing to delete one.
 */
const MEMBERSHIP_GUARD = '20261004100000_membership_live_duplicates_guard';
const MEMBERSHIP_GUARD_SQL = readFileSync(
  new URL(
    `../services/identity-service/prisma/migrations/${MEMBERSHIP_GUARD}/migration.sql`,
    import.meta.url,
  ),
  'utf8',
);
const LIVE_MEMBERSHIP = (id) => `
  INSERT INTO "membership" (id, user_id, organization_id, roles, updated_at, created_by, updated_by)
  VALUES ('${id}', 'USR_MIGCHECK', 'ORG-MIGCHECK', ARRAY['FLEET_MANAGER'], now(), 'MIGCHECK', 'MIGCHECK');`;

const MEMBERSHIP_INDEX = '20261004100100_membership_one_live_index';

/** Raises unless ux_membership_live_user_org is there and in the state named. */
const LIVE_INDEX_IS = (valid) => `
  DO $$
  BEGIN
    IF NOT EXISTS (
      SELECT 1 FROM pg_index i
       WHERE i.indexrelid = to_regclass('ux_membership_live_user_org')
         AND i.indisvalid = ${valid}
    ) THEN
      RAISE EXCEPTION 'ux_membership_live_user_org is not there ${valid ? 'and VALID' : 'as an INVALID leftover'}';
    END IF;
  END $$;`;

/**
 * One live membership per (user, organization): fix/identity-one-live-membership.
 *
 * The schema before it accepts two live memberships for one user and
 * organization (NULL deleted_at values are distinct in the old unique index).
 *
 * Run as it fails in production (#219 r1): the guard has passed, and a
 * duplicate arrives before the CONCURRENTLY build, which then fails and leaves
 * an INVALID index. Every deploy is refused until the failure is resolved; a
 * leftover is never taken for the real index; and the recovery the runbook
 * gives — resolve the duplicate, let the guard run again, resolve the failed
 * build, deploy — ends with a VALID index and no grant deleted or merged.
 * The guard itself refuses over duplicates, naming the index it will not add.
 */
export const IDENTITY_DATA_ROLLBACK = {
  migration: MEMBERSHIP_GUARD,
  label: 'two live memberships for one user and organization, and a failed CONCURRENTLY build',
  steps: [
    {
      label: 'rows the old key refuses: two revocations of one pair at the same instant',
      sql: `
        INSERT INTO "user" (id, username, email, first_name, last_name, updated_at, created_by, updated_by)
        VALUES ('USR_MIGCHECK', 'migcheck', 'migcheck@example.test', 'M', 'C', now(), 'MIGCHECK', 'MIGCHECK');
        INSERT INTO "membership" (id, user_id, organization_id, roles, deleted_at, status, updated_at, created_by, updated_by)
        VALUES ('MBR_MIGCHECK_R1', 'USR_MIGCHECK', 'ORG-MIGCHECK', ARRAY['DRIVER'], '2026-01-01', 'REVOKED', now(), 'MIGCHECK', 'MIGCHECK'),
               ('MBR_MIGCHECK_R2', 'USR_MIGCHECK', 'ORG-MIGCHECK', ARRAY['DRIVER'], '2026-01-01', 'REVOKED', now(), 'MIGCHECK', 'MIGCHECK');`,
    },
    {
      label: '(the pre-build itself, alone)',
      sql: 'CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "membership_user_id_organization_id_deleted_at_key" ON "membership" ("user_id", "organization_id", "deleted_at");',
      // `prisma db execute` reports the failed build by its columns, not its name.
      mustFail:
        'Unique constraint failed on the fields: (`user_id`,`organization_id`,`deleted_at`)',
    },
    {
      label: '(and it is there, INVALID)',
      sql: `
        DO $$
        BEGIN
          IF NOT EXISTS (
            SELECT 1 FROM pg_index i
             WHERE i.indexrelid = to_regclass('membership_user_id_organization_id_deleted_at_key')
               AND NOT i.indisvalid
          ) THEN
            RAISE EXCEPTION 'the failed pre-build left no INVALID index';
          END IF;
        END $$;`,
    },
    {
      label: 'down: the drop of the old key refuses to roll back onto the INVALID pre-build',
      runDownScript: ['20261004100200_drop_membership_deleted_at_unique'],
      mustFail: 'is INVALID; refusing to roll back onto it',
    },
    {
      label: 'clear the pre-build and its rows, as the runbook says',
      sql: `DROP INDEX "membership_user_id_organization_id_deleted_at_key";
            DELETE FROM "membership" WHERE user_id = 'USR_MIGCHECK';
            DELETE FROM "user" WHERE id = 'USR_MIGCHECK';`,
    },
    {
      label: 'down: the old key comes back and the new index goes; the guard stays applied',
      runDownScript: ['20261004100200_drop_membership_deleted_at_unique', MEMBERSHIP_INDEX],
    },
    {
      label: 'a duplicate arrives after the guard: the old key accepts two live memberships',
      sql: `
        INSERT INTO "user" (id, username, email, first_name, last_name, updated_at, created_by, updated_by)
        VALUES ('USR_MIGCHECK', 'migcheck', 'migcheck@example.test', 'M', 'C', now(), 'MIGCHECK', 'MIGCHECK');
        ${LIVE_MEMBERSHIP('MBR_MIGCHECK_1')}
        ${LIVE_MEMBERSHIP('MBR_MIGCHECK_2')}`,
    },
    {
      label: 'up again: the CONCURRENTLY build fails over them (P3018)',
      deployMustFail: 'could not create unique index "ux_membership_live_user_org"',
    },
    {
      label: 'it leaves ux_membership_live_user_org behind, INVALID',
      sql: LIVE_INDEX_IS(false),
    },
    {
      label: 'every deploy is refused until the failure is resolved (P3009)',
      deployMustFail: 'P3009',
    },
    {
      label: 'the guard refuses over them rather than choosing one',
      sql: MEMBERSHIP_GUARD_SQL,
      mustFail: 'refusing to add ux_membership_live_user_org',
    },
    {
      label: "recovery 1: resolve the pair as the guard's HINT says — revoke one",
      sql: `UPDATE "membership" SET deleted_at = now(), status = 'REVOKED' WHERE id = 'MBR_MIGCHECK_2';`,
    },
    {
      label: 'resolve the failed build, but skip the guard: prisma migrate resolve --rolled-back',
      resolveRolledBack: MEMBERSHIP_INDEX,
    },
    {
      label:
        'up again: the build fails on the leftover with "already exists" — never taken for the real index',
      deployMustFail: 'already exists',
    },
    { label: 'resolve that failure too', resolveRolledBack: MEMBERSHIP_INDEX },
    {
      label: "recovery 2: the guard's down script removes its ledger row, so it runs again",
      runDownScript: [MEMBERSHIP_GUARD],
    },
    {
      label:
        'recovery 3: deploy — the guard drops the INVALID leftover and checks again, the build succeeds',
      reapply: true,
    },
    { label: 'ux_membership_live_user_org is VALID', sql: LIVE_INDEX_IS(true) },
    {
      label: 'a second live membership for the pair is refused',
      sql: LIVE_MEMBERSHIP('MBR_MIGCHECK_3'),
      // `prisma db execute` reports the violation by its columns, not its name.
      mustFail: 'Unique constraint failed on the fields: (`organization_id`,`user_id`)',
    },
    {
      label: 'no grant was deleted: both memberships are still there',
      sql: `
        DO $$
        BEGIN
          IF (SELECT count(*) FROM "membership" WHERE user_id = 'USR_MIGCHECK') <> 2 THEN
            RAISE EXCEPTION 'a membership was deleted or added by the recovery';
          END IF;
        END $$;`,
    },
    {
      // Prisma keeps a failed attempt as a rolled-back ledger row; the
      // whole-chain reversal below asserts a ledger with none.
      label: 'clean up the probe rows and its rolled-back ledger rows',
      sql: `DELETE FROM "membership" WHERE user_id = 'USR_MIGCHECK';
            DELETE FROM "user" WHERE id = 'USR_MIGCHECK';
            DELETE FROM "_prisma_migrations"
             WHERE migration_name = '${MEMBERSHIP_INDEX}' AND rolled_back_at IS NOT NULL;`,
    },
  ],
};

const MONEY_ADD = '20261005120000_insurance_money_non_negative';
const MONEY_VALIDATE = '20261005120100_insurance_money_non_negative_validate';
const MONEY_CONSTRAINTS = [
  'ck_policy_premium_non_negative',
  'ck_policy_insured_value_non_negative',
  'ck_claim_claimed_amount_non_negative',
  'ck_claim_approved_amount_non_negative',
];
/** Raises unless each money constraint is there and validated (or there and NOT VALID). */
const MONEY_CONSTRAINTS_ARE = (validated) => `
  DO $$
  BEGIN
    IF (SELECT count(*) FROM pg_constraint
         WHERE conname IN (${MONEY_CONSTRAINTS.map((name) => `'${name}'`).join(', ')})
           AND convalidated = ${validated}) <> ${MONEY_CONSTRAINTS.length} THEN
      RAISE EXCEPTION 'expected all four money constraints present with convalidated = ${validated}';
    END IF;
  END $$;`;
/** Raises unless the probe rows still hold exactly the amounts they were given. */
const MONEY_ROWS_UNTOUCHED = (premium) => `
  DO $$
  BEGIN
    IF NOT EXISTS (SELECT 1 FROM "insurance_policy" WHERE id = 'INS_MIGCHECK'
                    AND premium_minor = ${premium} AND insured_value_minor = -2)
       OR NOT EXISTS (SELECT 1 FROM "insurance_claim" WHERE id = 'CLM_MIGCHECK'
                    AND claimed_amount_minor = -3 AND approved_amount_minor = -4) THEN
      RAISE EXCEPTION 'a stored amount was rewritten';
    END IF;
  END $$;`;
/**
 * A negative write must be refused by the named constraint, by the database's
 * own report of it (GET STACKED DIAGNOSTICS) — not by anything else, and never
 * accepted. Raises otherwise.
 */
const NEGATIVE_REFUSED_BY = (constraint, statement) => `
  DO $$
  DECLARE
    refused_by text;
  BEGIN
    BEGIN
      ${statement};
    EXCEPTION WHEN check_violation THEN
      GET STACKED DIAGNOSTICS refused_by = CONSTRAINT_NAME;
      IF refused_by <> '${constraint}' THEN
        RAISE EXCEPTION 'refused by %, not ${constraint}', refused_by;
      END IF;
      RETURN;
    END;
    RAISE EXCEPTION 'a negative amount was accepted; ${constraint} refused nothing';
  END $$;`;

/**
 * asset-service's non-negative money constraints (audit L7-36), against rows.
 *
 * The migrations exist to refuse what an empty schema cannot hold: a negative
 * amount already stored. So: both migrations rolled back, negative rows
 * written, and the add migration must refuse — naming counts, changing nothing
 * — until an operator corrects the rows. Then the state the second migration's
 * check is there for: a NOT VALID constraint over a negative row. The shipped
 * chain cannot reach it — the first migration checks and adds under one lock
 * (#222 r1; the race itself is run in asset-service's
 * insurance-money-stored.int-spec.ts) — but constraints re-added by hand can,
 * and the validation must refuse in words, not as a raw check violation, and
 * leave the constraints NOT VALID. Last, the runtime shape: NULL and zero
 * accepted, each negative refused by its own constraint.
 */
export const ASSET_DATA_ROLLBACK = {
  migration: MONEY_ADD,
  label: 'negative insurance amounts stored before the constraints',
  steps: [
    {
      label: 'down: validation, then the constraints, go',
      runDownScript: [MONEY_VALIDATE, MONEY_ADD],
    },
    {
      label: 'rows a write around the API could leave: one negative value in each column',
      sql: `
        INSERT INTO "asset" (id, organization_id, name, type, updated_at, created_by, updated_by)
        VALUES ('AST_MIGCHECK', 'ORG-MIGCHECK', 'migcheck', 'GRADER', now(), 'MIGCHECK', 'MIGCHECK');
        INSERT INTO "insurance_policy" (id, asset_id, organization_id, policy_number, insurer_name, coverage,
                                        premium_minor, insured_value_minor, valid_from, valid_to,
                                        updated_at, created_by, updated_by)
        VALUES ('INS_MIGCHECK', 'AST_MIGCHECK', 'ORG-MIGCHECK', 'MIG-1', 'migcheck', 'THIRD_PARTY',
                -1, -2, now(), now() + interval '1 year', now(), 'MIGCHECK', 'MIGCHECK');
        INSERT INTO "insurance_claim" (id, policy_id, asset_id, organization_id, description, incident_at,
                                       claimed_amount_minor, approved_amount_minor,
                                       updated_at, created_by, updated_by)
        VALUES ('CLM_MIGCHECK', 'INS_MIGCHECK', 'AST_MIGCHECK', 'ORG-MIGCHECK', 'migcheck', now(),
                -3, -4, now(), 'MIGCHECK', 'MIGCHECK');`,
    },
    {
      label: 'up again: the add migration refuses over them, counting each column',
      deployMustFail:
        'negative amounts stored (premium_minor 1, insured_value_minor 1, claimed_amount_minor 1, approved_amount_minor 1); refusing to add',
    },
    {
      label: 'nothing changed: no money constraint, every amount as stored',
      sql: `
        DO $$
        BEGIN
          IF EXISTS (SELECT 1 FROM pg_constraint
                      WHERE conname IN (${MONEY_CONSTRAINTS.map((name) => `'${name}'`).join(', ')})) THEN
            RAISE EXCEPTION 'a refused migration left a money constraint behind';
          END IF;
        END $$;
        ${MONEY_ROWS_UNTOUCHED(-1)}`,
    },
    {
      label: 'every deploy is refused until the failure is resolved (P3009)',
      deployMustFail: 'P3009',
    },
    {
      label: 'an operator corrects the rows (in the probe: the sign)',
      sql: `UPDATE "insurance_policy" SET premium_minor = 1, insured_value_minor = 2 WHERE id = 'INS_MIGCHECK';
            UPDATE "insurance_claim" SET claimed_amount_minor = 3, approved_amount_minor = 4 WHERE id = 'CLM_MIGCHECK';`,
    },
    { label: 'resolve the refused migration', resolveRolledBack: MONEY_ADD },
    { label: 'up again: both migrations apply', reapply: true },
    { label: 'all four constraints are validated', sql: MONEY_CONSTRAINTS_ARE(true) },
    {
      label: 'down: the validation only — the constraints are NOT VALID again',
      runDownScript: [MONEY_VALIDATE],
    },
    { label: '(and they are NOT VALID)', sql: MONEY_CONSTRAINTS_ARE(false) },
    {
      // A NOT VALID constraint over a row it never checked — reached by hand,
      // since the first migration's lock closes the race (#222 r1).
      label: 'by hand: negative rows under constraints re-added NOT VALID',
      sql: `
        ALTER TABLE "insurance_policy" DROP CONSTRAINT "ck_policy_premium_non_negative",
                                       DROP CONSTRAINT "ck_policy_insured_value_non_negative";
        ALTER TABLE "insurance_claim" DROP CONSTRAINT "ck_claim_claimed_amount_non_negative",
                                      DROP CONSTRAINT "ck_claim_approved_amount_non_negative";
        UPDATE "insurance_policy" SET premium_minor = -1, insured_value_minor = -2 WHERE id = 'INS_MIGCHECK';
        UPDATE "insurance_claim" SET claimed_amount_minor = -3, approved_amount_minor = -4 WHERE id = 'CLM_MIGCHECK';
        ALTER TABLE "insurance_policy"
          ADD CONSTRAINT "ck_policy_premium_non_negative" CHECK ("premium_minor" >= 0) NOT VALID,
          ADD CONSTRAINT "ck_policy_insured_value_non_negative" CHECK ("insured_value_minor" >= 0) NOT VALID;
        ALTER TABLE "insurance_claim"
          ADD CONSTRAINT "ck_claim_claimed_amount_non_negative" CHECK ("claimed_amount_minor" >= 0) NOT VALID,
          ADD CONSTRAINT "ck_claim_approved_amount_non_negative" CHECK ("approved_amount_minor" >= 0) NOT VALID;`,
    },
    {
      label: 'up again: the validation refuses in words, not as a raw check violation',
      deployMustFail:
        'negative amounts stored (premium_minor 1, insured_value_minor 1, claimed_amount_minor 1, approved_amount_minor 1); refusing to validate',
    },
    {
      label: 'nothing changed: the constraints still NOT VALID, every amount as stored',
      sql: MONEY_CONSTRAINTS_ARE(false) + MONEY_ROWS_UNTOUCHED(-1),
    },
    {
      label: 'an operator corrects the rows again',
      sql: `UPDATE "insurance_policy" SET premium_minor = 1, insured_value_minor = 2 WHERE id = 'INS_MIGCHECK';
            UPDATE "insurance_claim" SET claimed_amount_minor = 3, approved_amount_minor = 4 WHERE id = 'CLM_MIGCHECK';`,
    },
    { label: 'resolve the refused validation', resolveRolledBack: MONEY_VALIDATE },
    { label: 'up again: the validation applies', reapply: true },
    { label: 'all four constraints are validated again', sql: MONEY_CONSTRAINTS_ARE(true) },
    {
      label: 'NULL ("not stated") and zero are accepted in every column',
      sql: `UPDATE "insurance_policy" SET premium_minor = NULL, insured_value_minor = 0 WHERE id = 'INS_MIGCHECK';
            UPDATE "insurance_policy" SET premium_minor = 0, insured_value_minor = NULL WHERE id = 'INS_MIGCHECK';
            UPDATE "insurance_claim" SET claimed_amount_minor = NULL, approved_amount_minor = 0 WHERE id = 'CLM_MIGCHECK';
            UPDATE "insurance_claim" SET claimed_amount_minor = 0, approved_amount_minor = NULL WHERE id = 'CLM_MIGCHECK';`,
    },
    {
      label: 'each negative amount is refused by its own constraint',
      sql: [
        NEGATIVE_REFUSED_BY(
          'ck_policy_premium_non_negative',
          `UPDATE "insurance_policy" SET premium_minor = -1 WHERE id = 'INS_MIGCHECK'`,
        ),
        NEGATIVE_REFUSED_BY(
          'ck_policy_insured_value_non_negative',
          `UPDATE "insurance_policy" SET insured_value_minor = -1 WHERE id = 'INS_MIGCHECK'`,
        ),
        NEGATIVE_REFUSED_BY(
          'ck_claim_claimed_amount_non_negative',
          `UPDATE "insurance_claim" SET claimed_amount_minor = -1 WHERE id = 'CLM_MIGCHECK'`,
        ),
        NEGATIVE_REFUSED_BY(
          'ck_claim_approved_amount_non_negative',
          `UPDATE "insurance_claim" SET approved_amount_minor = -1 WHERE id = 'CLM_MIGCHECK'`,
        ),
      ].join('\n'),
    },
    {
      // Prisma keeps a failed attempt as a rolled-back ledger row; the
      // whole-chain reversal below asserts a ledger with none.
      label: 'clean up the probe rows and the rolled-back ledger rows',
      sql: `DELETE FROM "insurance_claim" WHERE id = 'CLM_MIGCHECK';
            DELETE FROM "insurance_policy" WHERE id = 'INS_MIGCHECK';
            DELETE FROM "asset" WHERE id = 'AST_MIGCHECK';
            DELETE FROM "_prisma_migrations"
             WHERE migration_name IN ('${MONEY_ADD}', '${MONEY_VALIDATE}') AND rolled_back_at IS NOT NULL;`,
    },
  ],
};

const COMMISSION_BUSINESS_LINES = '20261016120000_commission_business_lines';
// Sits on top of the chain, and refuses a bare probe row: the steps writing one take it down first.
const SETTLEMENT_CREATION_PROOF = '20261105120000_settlement_creation_proof';
const TRANSACTION_HOLD_DECISION = '20261106120000_transaction_hold_decision';
const TRANSACTION_FUNDED_HOLD = '20261106130000_transaction_funded_hold';
// Between the two (#906, FU-188): it redefines 20261106130000's held_at stamp and the decision
// default, so any rollback below it takes it down first, or the re-deploy would skip it.
const UTC_CLOCK_DEFAULTS = '20261106140000_utc_clock_defaults';
const HOLD_FUNDED_AT_COMMIT = '20261107120000_hold_funded_at_commit';
// FU-268: it redefines guards of 20261016120000, 20261105120000 and 20261107120000 (each now locks
// through the READ COMMITTED gate), so any rollback below one of them takes it down first.
const GUARDS_READ_COMMITTED = '20261109120000_guards_read_committed';
// FU-308 B: it redefines 20261104120000's `trg_ledger_account_identity_fixed` (the same condition,
// in the form a restore prints), so a rollback of 20261104120000 takes it down first.
const LEDGER_IDENTITY_RESTORE_STABLE = '20261109200000_ledger_account_identity_restore_stable';

/**
 * The `held_at` of every probe row with no hold of its own, cleared with its stamp lifted: what an
 * operator accepting its loss would do, since 20261106130000's down refuses it (FU-182).
 */
const HELD_AT_UNHELD_CLEARED = `
ALTER TABLE "transaction" DISABLE TRIGGER "trg_transaction_held_at";
UPDATE "transaction" t SET held_at = NULL
 WHERE t.id LIKE 'TXN_MIGCHECK_%' AND NOT EXISTS (SELECT 1 FROM transaction_holds(t.id, t.organization_id));
ALTER TABLE "transaction" ENABLE TRIGGER "trg_transaction_held_at";`;
const HELD_AT_ACCEPTED = (probe) => ({
  label: `${probe}: held_at's loss accepted for rows with no hold (in the probe: cleared)`,
  sql: HELD_AT_UNHELD_CLEARED,
});

/** A transaction as the schema before business lines holds it (or after, with a line). */
const TRANSACTION_MIGCHECK = (id, line = null) => `
INSERT INTO "transaction" ("id", "organization_id", "counterparty_organization_id", "transaction_type",
  ${line ? '"business_line", ' : ''}"gross_amount_minor", "occurred_at", "correlation_id", "updated_at", "created_by")
VALUES ('${id}', 'ORG-MIGCHECK', 'ORG-MIGCHECK-PAYEE', 'LOGISTICS', ${line ? `'${line}', ` : ''}1000,
  now(), 'COR-MIGCHECK', now(), 'USR-MIGCHECK');`;

/** A commission row; `extra` is the post-migration columns, when they exist. */
const COMMISSION_MIGCHECK = (id, transactionId, ruleId, rate, amount, extra = null) => `
INSERT INTO "commission" ("id", "organization_id", "transaction_id", "rule_id", "rate_basis_points",
  "gross_amount_minor", "amount_minor", "currency", "applied_at"${extra ? ', "business_line", "outcome"' : ''})
VALUES ('${id}', 'ORG-MIGCHECK-PAYEE', '${transactionId}', ${ruleId ? `'${ruleId}'` : 'NULL'}, ${rate},
  1000, ${amount}, 'IRR', now()${extra ? `, ${extra}` : ''});`;

/**
 * The append-only trigger in the schema under test — never another schema's.
 * In a scratch schema the service's own `public` holds the same objects, so an
 * unscoped catalogue lookup would count both.
 */
const COMMISSION_TRIGGER_HERE = `SELECT 1 FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
   WHERE t.tgname = 'trg_commission_append_only' AND c.relnamespace = current_schema()::regnamespace`;

/**
 * `sql`, probe rules written in the past, with `trg_commission_rule_effective_dated` (where it
 * exists) lifted for this one statement: since 20261109120000 no rule starts in the past and no rule
 * that has started is deleted (#1016 r1 F1), so the probes plant their history around it.
 */
const AROUND_COMMISSION_HISTORY = (sql) => `DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
              WHERE t.tgname = 'trg_commission_rule_effective_dated'
                AND c.relnamespace = current_schema()::regnamespace) THEN
    EXECUTE 'ALTER TABLE "commission_rule" DISABLE TRIGGER "trg_commission_rule_effective_dated"';
    ${sql}
    EXECUTE 'ALTER TABLE "commission_rule" ENABLE TRIGGER "trg_commission_rule_effective_dated"';
  ELSE
    ${sql}
  END IF;
END $$;`;

/** `sql`, a probe commission row, with the proof of a settlement's creation (FU-097) out of its way. */
const WITHOUT_COMMISSION_PROOF = (sql) => {
  const toggle = (action) => `DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
              WHERE t.tgname = 'trg_commission_creation_proven'
                AND c.relnamespace = current_schema()::regnamespace) THEN
    EXECUTE 'ALTER TABLE "commission" ${action} TRIGGER "trg_commission_creation_proven"';
  END IF;
END $$;`;
  return `${toggle('DISABLE')}\n${sql}\n${toggle('ENABLE')}`;
};

const TERMS_TRIGGER_HERE = `SELECT 1 FROM pg_trigger
  WHERE tgname = 'trg_transaction_terms_fixed' AND tgrelid = '"transaction"'::regclass`;

/** Removes probe obligations; an obligation is never deleted, so the owner lifts the guard, where it stands. */
const TRANSACTION_MIGCHECK_REMOVE = (where) => `
DO $$
BEGIN
  IF EXISTS (${TERMS_TRIGGER_HERE}) THEN
    EXECUTE 'ALTER TABLE "transaction" DISABLE TRIGGER "trg_transaction_terms_fixed"';
  END IF;
  DELETE FROM "transaction" WHERE ${where};
  IF EXISTS (${TERMS_TRIGGER_HERE}) THEN
    EXECUTE 'ALTER TABLE "transaction" ENABLE TRIGGER "trg_transaction_terms_fixed"';
  END IF;
END $$;`;

/** Removes every commission probe row; the owner lifts the append-only trigger for them only. */
const COMMISSION_MIGCHECK_CLEANUP = `
DO $$
BEGIN
  IF EXISTS (${COMMISSION_TRIGGER_HERE}) THEN
    EXECUTE 'ALTER TABLE "commission" DISABLE TRIGGER "trg_commission_append_only"';
  END IF;
  DELETE FROM "commission" WHERE organization_id = 'ORG-MIGCHECK-PAYEE';
  IF EXISTS (${COMMISSION_TRIGGER_HERE}) THEN
    EXECUTE 'ALTER TABLE "commission" ENABLE TRIGGER "trg_commission_append_only"';
  END IF;
END $$;
${AROUND_COMMISSION_HISTORY(`DELETE FROM "commission_rule" WHERE id LIKE 'CMR_MIGCHECK_%';`)}
${TRANSACTION_MIGCHECK_REMOVE(`organization_id = 'ORG-MIGCHECK' AND id LIKE 'TXN_MIGCHECK_%'`)}`;

/**
 * Commission by business line (ADR-045, docs/23 D-057), rolled back and
 * re-applied over rows rather than an empty schema.
 *
 * Rows from before business lines survive the round trip exactly: their
 * outcome is derived from `rule_id`, the only fact that already said it, and
 * dropped again without loss. Rows that carry a line cannot be expressed by
 * the earlier schema — a line-wide rule has no type to fall back to — so the
 * rollback refuses them before it changes anything. The forward migration
 * refuses, in words, a charge with no rule it cannot classify honestly.
 */
const COMMISSION_BUSINESS_LINES_STEPS = [
  {
    label: 'commission: down to the schema before business lines (empty)',
    runDownScript: [
      GUARDS_READ_COMMITTED,
      HOLD_FUNDED_AT_COMMIT,
      UTC_CLOCK_DEFAULTS,
      TRANSACTION_FUNDED_HOLD,
      TRANSACTION_HOLD_DECISION,
      SETTLEMENT_CREATION_PROOF,
      COMMISSION_BUSINESS_LINES,
    ],
  },
  {
    label: 'commission: a priced and an unpriced charge, as the old engine wrote them',
    sql: [
      `INSERT INTO "commission_rule" ("id", "organization_id", "transaction_type", "rate_basis_points",
         "valid_from", "status", "created_by", "updated_at", "updated_by")
       VALUES ('CMR_MIGCHECK_OLD', 'ORG-MIGCHECK-PAYEE', 'LOGISTICS', 250, now(), 'ACTIVE',
         'USR-MIGCHECK', now(), 'USR-MIGCHECK');`,
      TRANSACTION_MIGCHECK('TXN_MIGCHECK_PRICED'),
      TRANSACTION_MIGCHECK('TXN_MIGCHECK_UNPRICED'),
      COMMISSION_MIGCHECK(
        'CMS_MIGCHECK_PRICED',
        'TXN_MIGCHECK_PRICED',
        'CMR_MIGCHECK_OLD',
        250,
        25,
      ),
      COMMISSION_MIGCHECK('CMS_MIGCHECK_UNPRICED', 'TXN_MIGCHECK_UNPRICED', null, 0, 0),
    ].join('\n'),
  },
  { label: 'commission: up again over them', reapply: true },
  {
    label: 'commission: outcomes derived from the rule, no line invented anywhere',
    sql: `
      DO $$
      DECLARE found INT;
      BEGIN
        SELECT count(*) INTO found FROM "commission"
         WHERE (id, outcome::text) IN (('CMS_MIGCHECK_PRICED', 'RULE_APPLIED'),
                                       ('CMS_MIGCHECK_UNPRICED', 'NO_ACTIVE_RULE'))
           AND business_line IS NULL;
        IF found <> 2 THEN RAISE EXCEPTION 'the outcome backfill is wrong (found %)', found; END IF;
        SELECT count(*) INTO found FROM "transaction"
         WHERE id LIKE 'TXN_MIGCHECK_%' AND business_line IS NOT NULL;
        IF found <> 0 THEN RAISE EXCEPTION 'a line was inferred for % transaction(s)', found; END IF;
        SELECT count(*) INTO found FROM "commission_rule"
         WHERE id = 'CMR_MIGCHECK_OLD' AND business_line IS NULL AND transaction_type = 'LOGISTICS';
        IF found <> 1 THEN RAISE EXCEPTION 'the type-only rule changed meaning'; END IF;
      END $$;`,
  },
  {
    label: 'commission: the pricing cutover is recorded once, by this migration',
    sql: `
      DO $$
      DECLARE found INT;
      BEGIN
        SELECT count(*) INTO found FROM "commission_pricing_cutover"
         WHERE id = 1 AND migration_name = '${COMMISSION_BUSINESS_LINES}';
        IF found <> 1 THEN RAISE EXCEPTION 'the pricing cutover is not recorded (found %)', found; END IF;
      END $$;`,
  },
  {
    label: 'commission: a rule that has been in force keeps its status (D-057)',
    sql: `${AROUND_COMMISSION_HISTORY(`INSERT INTO "commission_rule" ("id", "organization_id", "transaction_type", "rate_basis_points",
            "valid_from", "valid_to", "status", "created_by", "updated_at", "updated_by")
          VALUES ('CMR_MIGCHECK_PAST', 'ORG-MIGCHECK-OTHER', 'LOGISTICS', 100,
            '2020-01-01', '2020-02-01', 'ACTIVE', 'USR-MIGCHECK', now(), 'USR-MIGCHECK');`)}
          UPDATE "commission_rule" SET "status" = 'INACTIVE' WHERE id = 'CMR_MIGCHECK_PAST';`,
    mustFail: 'keeps its status',
  },
  {
    label: 'commission: two active rules of one scope never overlap (D-057)',
    sql: AROUND_COMMISSION_HISTORY(`INSERT INTO "commission_rule" ("id", "organization_id", "transaction_type", "rate_basis_points",
            "valid_from", "valid_to", "status", "created_by", "updated_at", "updated_by")
          VALUES ('CMR_MIGCHECK_EARLIER', 'ORG-MIGCHECK-OVERLAP', 'LOGISTICS', 100,
            '2020-01-01', '2020-02-01', 'ACTIVE', 'USR-MIGCHECK', now(), 'USR-MIGCHECK'),
                 ('CMR_MIGCHECK_OVERLAP', 'ORG-MIGCHECK-OVERLAP', 'LOGISTICS', 500,
            '2020-01-15', NULL, 'ACTIVE', 'USR-MIGCHECK', now(), 'USR-MIGCHECK');`),
    mustFail: 'ex_commission_rule_type_only_no_overlap',
  },
  {
    label: 'commission: a posted charge is append-only',
    sql: `UPDATE "commission" SET amount_minor = 0 WHERE id = 'CMS_MIGCHECK_PRICED';`,
    mustFail: 'append-only',
  },
  {
    label: 'commission: an outcome that contradicts its rule is refused',
    sql: COMMISSION_MIGCHECK(
      'CMS_MIGCHECK_LIE',
      'TXN_MIGCHECK_UNPRICED',
      null,
      0,
      0,
      `NULL, 'RULE_APPLIED'`,
    ),
    mustFail: 'ck_commission_outcome',
  },
  {
    label: 'commission: a rule naming neither a line nor a type is refused',
    sql: `INSERT INTO "commission_rule" ("id", "rate_basis_points", "valid_from", "created_by", "updated_at", "updated_by")
          VALUES ('CMR_MIGCHECK_NONE', 1, now(), 'USR-MIGCHECK', now(), 'USR-MIGCHECK');`,
    mustFail: 'ck_commission_rule_scope',
  },
  {
    label: 'commission: down succeeds over rows without a line, and keeps them',
    runDownScript: [GUARDS_READ_COMMITTED, COMMISSION_BUSINESS_LINES],
  },
  {
    label: 'commission: every row as it was, the rule still named, the type NOT NULL again',
    sql: `
      DO $$
      DECLARE found INT;
      BEGIN
        SELECT count(*) INTO found FROM "commission"
         WHERE (id, rule_id, amount_minor) IN (('CMS_MIGCHECK_PRICED', 'CMR_MIGCHECK_OLD', 25))
            OR (id = 'CMS_MIGCHECK_UNPRICED' AND rule_id IS NULL AND amount_minor = 0);
        IF found <> 2 THEN RAISE EXCEPTION 'the rollback lost a charge (found %)', found; END IF;
        SELECT count(*) INTO found FROM information_schema.columns
         WHERE table_schema = current_schema() AND table_name = 'commission_rule'
           AND column_name = 'transaction_type' AND is_nullable = 'NO';
        IF found <> 1 THEN RAISE EXCEPTION 'commission_rule.transaction_type is nullable after down'; END IF;
      END $$;`,
  },
  { label: 'commission: up again', reapply: true },
  {
    label: 'commission: a line-wide rule, and a transaction and its charge under a line',
    sql: [
      `INSERT INTO "commission_rule" ("id", "organization_id", "business_line", "rate_basis_points",
         "valid_from", "status", "created_by", "updated_at", "updated_by")
       VALUES ('CMR_MIGCHECK_LINE', 'ORG-MIGCHECK-PAYEE', 'PARTS', 100,
         commission_rule_scope_change('ORG-MIGCHECK-PAYEE', 'PARTS', NULL), 'ACTIVE',
         'USR-MIGCHECK', now(), 'USR-MIGCHECK');`,
      TRANSACTION_MIGCHECK('TXN_MIGCHECK_LINE', 'PARTS'),
      WITHOUT_COMMISSION_PROOF(
        COMMISSION_MIGCHECK(
          'CMS_MIGCHECK_LINE',
          'TXN_MIGCHECK_LINE',
          'CMR_MIGCHECK_LINE',
          100,
          10,
          `'PARTS', 'RULE_APPLIED'`,
        ),
      ),
    ].join('\n'),
  },
  {
    label: 'commission: the rollback refuses while any row carries a line',
    runDownScript: [COMMISSION_BUSINESS_LINES],
    mustFail: 'carry a business line; refusing to roll back beneath them',
  },
  {
    label: 'commission: …and changed nothing — columns, trigger and ledger row all there',
    sql: `
      DO $$
      DECLARE found INT;
      BEGIN
        SELECT count(*) INTO found FROM "commission" WHERE id = 'CMS_MIGCHECK_LINE' AND business_line = 'PARTS';
        IF found <> 1 THEN RAISE EXCEPTION 'the refused rollback touched the rows'; END IF;
        SELECT count(*) INTO found FROM (${COMMISSION_TRIGGER_HERE}) here;
        IF found <> 1 THEN RAISE EXCEPTION 'the refused rollback dropped the trigger'; END IF;
        SELECT count(*) INTO found FROM "_prisma_migrations"
         WHERE migration_name = '${COMMISSION_BUSINESS_LINES}' AND rolled_back_at IS NULL;
        IF found <> 1 THEN RAISE EXCEPTION 'the refused rollback left the ledger'; END IF;
      END $$;`,
  },
  {
    label: 'commission: clear the line rows, and down again',
    sql: COMMISSION_MIGCHECK_CLEANUP,
  },
  {
    label: 'commission: down (no line anywhere)',
    runDownScript: [GUARDS_READ_COMMITTED, COMMISSION_BUSINESS_LINES],
  },
  {
    label: 'commission: two active type-only rules for one organization and type, overlapping',
    sql: `INSERT INTO "commission_rule" ("id", "organization_id", "transaction_type", "rate_basis_points",
            "valid_from", "status", "created_by", "updated_at", "updated_by")
          VALUES ('CMR_MIGCHECK_DUP_A', 'ORG-MIGCHECK-DUP', 'LOGISTICS', 100, '2020-01-01', 'ACTIVE',
                  'USR-MIGCHECK', now(), 'USR-MIGCHECK'),
                 ('CMR_MIGCHECK_DUP_B', 'ORG-MIGCHECK-DUP', 'LOGISTICS', 500, '2020-06-01', 'ACTIVE',
                  'USR-MIGCHECK', now(), 'USR-MIGCHECK');`,
  },
  {
    label: 'commission: the forward migration refuses them, naming the query that finds them',
    deployMustFail:
      'pair(s) of active rules for one organization and type in force at the same time',
  },
  {
    label: 'commission: an operator closes one (in the probe: removes both)',
    sql: `DELETE FROM "commission_rule" WHERE id LIKE 'CMR_MIGCHECK_DUP_%';`,
  },
  {
    label: 'commission: resolve the migration refused for overlap',
    resolveRolledBack: COMMISSION_BUSINESS_LINES,
  },
  {
    label: 'commission: a charge with no rule behind it, which nothing can classify',
    sql: [
      TRANSACTION_MIGCHECK('TXN_MIGCHECK_ORPHAN'),
      WITHOUT_COMMISSION_PROOF(
        COMMISSION_MIGCHECK('CMS_MIGCHECK_ORPHAN', 'TXN_MIGCHECK_ORPHAN', null, 100, 10),
      ),
    ].join('\n'),
  },
  {
    label: 'commission: the forward migration refuses it in words',
    deployMustFail: 'carry a charge but no rule; refusing to classify them',
  },
  {
    label: 'commission: …having changed nothing',
    sql: `
      DO $$
      BEGIN
        IF EXISTS (SELECT 1 FROM information_schema.columns
                    WHERE table_schema = current_schema() AND table_name = 'commission'
                      AND column_name IN ('outcome', 'business_line')) THEN
          RAISE EXCEPTION 'the refused migration left a column behind';
        END IF;
        IF EXISTS (SELECT 1 FROM pg_type
                    WHERE typname IN ('BusinessLine', 'CommissionOutcome')
                      AND typnamespace = current_schema()::regnamespace) THEN
          RAISE EXCEPTION 'the refused migration left a type behind';
        END IF;
        IF EXISTS (SELECT 1 FROM pg_tables
                    WHERE schemaname = current_schema() AND tablename = 'commission_pricing_cutover') THEN
          RAISE EXCEPTION 'the refused migration left the pricing cutover behind';
        END IF;
      END $$;`,
  },
  {
    label: 'commission: an operator settles the row (in the probe: removes it)',
    sql: `DELETE FROM "commission" WHERE id = 'CMS_MIGCHECK_ORPHAN';`,
  },
  {
    label: 'commission: resolve the refused migration',
    resolveRolledBack: COMMISSION_BUSINESS_LINES,
  },
  { label: 'commission: up again: it applies', reapply: true },
  {
    label: 'commission: clean up the probe rows and the rolled-back ledger row',
    sql: `${COMMISSION_MIGCHECK_CLEANUP}
          DELETE FROM "_prisma_migrations"
           WHERE migration_name = '${COMMISSION_BUSINESS_LINES}' AND rolled_back_at IS NOT NULL;`,
  },
];

const TRANSACTION_DISPUTE_RESOLUTION = '20261016160000_transaction_dispute_resolution';

/** A transaction's dispute fields, as `resolve-dispute` and `dispute` wrote them. */
const DISPUTE_MIGCHECK = (id, reason, disputedAt, resolvedAt) => `
UPDATE "transaction"
   SET status = '${resolvedAt ? 'PENDING_SETTLEMENT' : 'DISPUTED'}',
       disputed_at = '${disputedAt}', disputed_by = 'USR-MIGCHECK', dispute_reason = '${reason}',
       dispute_resolved_at = ${resolvedAt ? `'${resolvedAt}'` : 'NULL'},
       dispute_resolved_by = ${resolvedAt ? `'USR-MIGCHECK-PLATFORM'` : 'NULL'}
 WHERE id = '${id}';`;

/** Every dispute probe row, exactly as the release before the migration left it. */
const DISPUTE_ROWS_UNTOUCHED = `
DO $$
DECLARE found INT;
BEGIN
  SELECT count(*) INTO found FROM "transaction"
   WHERE (id, dispute_reason, dispute_resolved_at IS NOT NULL) IN (
           ('TXN_MIGCHECK_DSP_RESOLVED', 'resolution text written over the reason', true),
           ('TXN_MIGCHECK_DSP_AGAIN', 'a second objection after the first was resolved', true),
           ('TXN_MIGCHECK_DSP_OPEN', 'an objection nobody has resolved yet', false));
  IF found <> 3 THEN RAISE EXCEPTION 'a dispute row changed (found % of 3 as they were)', found; END IF;
END $$;`;

/**
 * The resolution's own column (docs/23 D-060), rolled back and re-applied over
 * disputes the previous release wrote: one resolved (its reason overwritten by
 * the resolution), one disputed again after a resolution, one still open. Up
 * guesses nothing — every reason stays as it was and every resolution starts
 * NULL. Down refuses while any row holds a resolution, before changing
 * anything, and once none does it drops the column and leaves the reasons.
 */
const TRANSACTION_DISPUTE_RESOLUTION_STEPS = [
  {
    label: 'dispute resolution: down to the schema before the column (empty)',
    runDownScript: [TRANSACTION_DISPUTE_RESOLUTION],
  },
  {
    label: 'dispute resolution: disputes as the previous release wrote them',
    sql: [
      TRANSACTION_MIGCHECK('TXN_MIGCHECK_DSP_RESOLVED'),
      TRANSACTION_MIGCHECK('TXN_MIGCHECK_DSP_AGAIN'),
      TRANSACTION_MIGCHECK('TXN_MIGCHECK_DSP_OPEN'),
      DISPUTE_MIGCHECK(
        'TXN_MIGCHECK_DSP_RESOLVED',
        'resolution text written over the reason',
        '2026-10-01T10:00:00Z',
        '2026-10-02T10:00:00Z',
      ),
      DISPUTE_MIGCHECK(
        'TXN_MIGCHECK_DSP_AGAIN',
        'a second objection after the first was resolved',
        '2026-10-03T10:00:00Z',
        '2026-10-02T10:00:00Z',
      ),
      DISPUTE_MIGCHECK(
        'TXN_MIGCHECK_DSP_OPEN',
        'an objection nobody has resolved yet',
        '2026-10-01T10:00:00Z',
        null,
      ),
    ].join('\n'),
  },
  { label: 'dispute resolution: up again over them', reapply: true },
  {
    label: 'dispute resolution: no row guessed — every reason as it was, every resolution NULL',
    sql: `${DISPUTE_ROWS_UNTOUCHED}
      DO $$
      DECLARE found INT;
      BEGIN
        SELECT count(*) INTO found FROM "transaction"
         WHERE id LIKE 'TXN_MIGCHECK_DSP_%' AND dispute_resolution IS NOT NULL;
        IF found <> 0 THEN RAISE EXCEPTION 'a resolution was backfilled for % row(s)', found; END IF;
      END $$;`,
  },
  {
    label: 'dispute resolution: a resolution recorded beside its reason, as the new release does',
    sql: `UPDATE "transaction" SET dispute_resolution = 'decided in the supplier''s favour'
           WHERE id = 'TXN_MIGCHECK_DSP_OPEN';`,
  },
  {
    label: 'dispute resolution: the rollback refuses while any row holds a resolution',
    runDownScript: [TRANSACTION_DISPUTE_RESOLUTION],
    mustFail: 'hold a dispute resolution; refusing to drop dispute_resolution',
  },
  {
    label: 'dispute resolution: …and changed nothing — the column, the resolution, the ledger row',
    sql: `
      DO $$
      DECLARE found INT;
      BEGIN
        SELECT count(*) INTO found FROM "transaction"
         WHERE id = 'TXN_MIGCHECK_DSP_OPEN' AND dispute_resolution = 'decided in the supplier''s favour';
        IF found <> 1 THEN RAISE EXCEPTION 'the refused rollback touched the resolution'; END IF;
        SELECT count(*) INTO found FROM "_prisma_migrations"
         WHERE migration_name = '${TRANSACTION_DISPUTE_RESOLUTION}' AND rolled_back_at IS NULL;
        IF found <> 1 THEN RAISE EXCEPTION 'the refused rollback left the ledger'; END IF;
      END $$;`,
  },
  {
    label: 'dispute resolution: the resolution cleared (in the probe), and down again',
    sql: `UPDATE "transaction" SET dispute_resolution = NULL WHERE id = 'TXN_MIGCHECK_DSP_OPEN';`,
  },
  {
    label: 'dispute resolution: down succeeds with no resolution anywhere',
    runDownScript: [TRANSACTION_DISPUTE_RESOLUTION],
  },
  {
    label: 'dispute resolution: the column is gone and every reason is still there',
    sql: `${DISPUTE_ROWS_UNTOUCHED}
      DO $$
      BEGIN
        IF EXISTS (SELECT 1 FROM information_schema.columns
                    WHERE table_schema = current_schema() AND table_name = 'transaction'
                      AND column_name = 'dispute_resolution') THEN
          RAISE EXCEPTION 'dispute_resolution survived its rollback';
        END IF;
        IF EXISTS (SELECT 1 FROM "_prisma_migrations"
                    WHERE migration_name = '${TRANSACTION_DISPUTE_RESOLUTION}') THEN
          RAISE EXCEPTION 'the rollback left its ledger row';
        END IF;
      END $$;`,
  },
  { label: 'dispute resolution: up again', reapply: true },
  {
    label: 'dispute resolution: clean up the probe rows',
    sql: `DELETE FROM "transaction_leg" WHERE transaction_id LIKE 'TXN_MIGCHECK_DSP_%';
          ${TRANSACTION_MIGCHECK_REMOVE(`organization_id = 'ORG-MIGCHECK' AND id LIKE 'TXN_MIGCHECK_DSP_%'`)}`,
  },
];

const TRANSACTION_RESOLVED_DISPUTE = '20261022120000_transaction_resolved_dispute';
/**
 * Rolled back with it, newest first: both replace its function, so a re-apply
 * of 20261022120000 alone would leave its own body under them, and the
 * whole-chain check of the newest one would find the chain changed.
 */
const RESOLVED_DISPUTE_DOWNS = [
  // These probes move a transaction to SETTLED with no settlement behind it.
  GUARDS_READ_COMMITTED,
  HOLD_FUNDED_AT_COMMIT,
  UTC_CLOCK_DEFAULTS,
  TRANSACTION_FUNDED_HOLD,
  TRANSACTION_HOLD_DECISION,
  SETTLEMENT_CREATION_PROOF,
  '20261103121000_transaction_settlement_authority',
  '20261103120000_transaction_dispute_resolution_by_authority',
  TRANSACTION_RESOLVED_DISPUTE,
];

/** One lifecycle move of a probe row, as the service writes it: the dispute triggers see a status change. */
const RSD_MOVE = (id, set) => `UPDATE "transaction" SET ${set} WHERE id = '${id}';`;
const RSD_DISPUTE = (id, reason, at) =>
  RSD_MOVE(
    id,
    `status = 'DISPUTED', disputed_at = '${at}', disputed_by = 'USR-MIGCHECK', dispute_reason = '${reason}'`,
  );
const RSD_RESOLVE = (id, decision, at) =>
  RSD_MOVE(
    id,
    `status = 'PENDING_SETTLEMENT', dispute_resolved_at = '${at}', dispute_resolved_by = 'USR-MIGCHECK-PLATFORM', dispute_resolution = '${decision}'`,
  );

/** Each probe row's `resolved_dispute_id` against its `dispute_id`: `same`, `null`, or `kept` (the value in `RSD_KEPT`). */
const RSD_EXPECT = (label, rows) => `
DO $$
DECLARE r RECORD;
BEGIN
  FOR r IN SELECT id, dispute_id, resolved_dispute_id FROM "transaction"
            WHERE id LIKE 'TXN_MIGCHECK_RSD_%' ORDER BY id LOOP
    IF r.id IN (${rows.same.map((id) => `'${id}'`).join(', ') || "''"})
       AND (r.resolved_dispute_id IS NULL OR r.resolved_dispute_id <> r.dispute_id) THEN
      RAISE EXCEPTION '${label}: % should name its own dispute (%), names %', r.id, r.dispute_id, r.resolved_dispute_id;
    END IF;
    IF r.id IN (${rows.none.map((id) => `'${id}'`).join(', ') || "''"}) AND r.resolved_dispute_id IS NOT NULL THEN
      RAISE EXCEPTION '${label}: % should have no resolved dispute, has %', r.id, r.resolved_dispute_id;
    END IF;
  END LOOP;
END $$;`;

const RSD_ROWS = ['PENDING', 'SETTLED', 'REFUNDED', 'OPEN', 'NEVER'].map(
  (row) => `TXN_MIGCHECK_RSD_${row}`,
);

/** The backfill's write, to every probe row and without its filter: the trigger decides what is kept. */
const RSD_ATTRIBUTE_ALL = `UPDATE "transaction" SET resolved_dispute_id = dispute_id
  WHERE id LIKE 'TXN_MIGCHECK_RSD_%';`;

/** The dispute fields of every probe row, exactly as the previous release wrote them. */
const RSD_FIELDS_UNTOUCHED = `
DO $$
DECLARE found INT;
BEGIN
  SELECT count(*) INTO found FROM "transaction"
   WHERE (id, status::text, dispute_reason, dispute_resolution, dispute_id IS NOT NULL) IN (
           ('TXN_MIGCHECK_RSD_PENDING', 'PENDING_SETTLEMENT', 'short on arrival', 'counted again: complete', true),
           ('TXN_MIGCHECK_RSD_SETTLED', 'SETTLED', 'short on arrival', 'counted again: complete', true),
           ('TXN_MIGCHECK_RSD_REFUNDED', 'REFUNDED', 'the invoice names another supplier', 'counted again: complete', true),
           ('TXN_MIGCHECK_RSD_OPEN', 'DISPUTED', 'the invoice names another supplier', 'counted again: complete', true))
     AND disputed_at IS NOT NULL AND dispute_resolved_at IS NOT NULL;
  IF found <> 4 THEN RAISE EXCEPTION 'a dispute probe row changed (found % of 4 as they were)', found; END IF;
  SELECT count(*) INTO found FROM "transaction"
   WHERE id = 'TXN_MIGCHECK_RSD_NEVER' AND status = 'HELD' AND disputed_at IS NULL AND dispute_id IS NULL;
  IF found <> 1 THEN RAISE EXCEPTION 'the undisputed probe row changed'; END IF;
END $$;`;

/**
 * Which dispute a resolution decided (docs/23 D-060), rolled back and
 * re-applied over transactions the previous release wrote: resolved and
 * waiting for settlement, resolved and settled, resolved then disputed again
 * and refunded from DISPUTED, resolved then disputed again and still open,
 * and one never disputed. Up changes the catalogue and no row (Codex on #352,
 * finding 1): every row NULL, the reasons and resolutions as they were. A
 * write to every row — what the backfill (economic-service
 * resolved-dispute-backfill.ts) and a later move do — attributes only what is
 * certain, the first two, whose latest dispute was resolved, whatever it
 * sets, and leaves the refunded and the open ones NULL. The trigger then
 * attributes a resolution written by anyone, and a write can neither forge nor
 * clear one. Down refuses nothing and leaves every other dispute field; after
 * a second up the same write attributes the same rows again.
 */
const TRANSACTION_RESOLVED_DISPUTE_STEPS = [
  {
    label: 'resolved dispute: down to the schema before the column (empty)',
    runDownScript: RESOLVED_DISPUTE_DOWNS,
  },
  {
    label: 'resolved dispute: disputes as the previous release wrote them',
    sql: [
      ...['PENDING', 'SETTLED', 'REFUNDED', 'OPEN', 'NEVER'].map((row) =>
        TRANSACTION_MIGCHECK(`TXN_MIGCHECK_RSD_${row}`),
      ),
      RSD_MOVE('TXN_MIGCHECK_RSD_NEVER', `status = 'HELD'`),
      ...['PENDING', 'SETTLED', 'REFUNDED', 'OPEN'].flatMap((row) => [
        RSD_MOVE(`TXN_MIGCHECK_RSD_${row}`, `status = 'HELD'`),
        RSD_DISPUTE(`TXN_MIGCHECK_RSD_${row}`, 'short on arrival', '2026-10-20T10:00:00Z'),
        RSD_RESOLVE(`TXN_MIGCHECK_RSD_${row}`, 'counted again: complete', '2026-10-20T11:00:00Z'),
      ]),
      RSD_MOVE(
        'TXN_MIGCHECK_RSD_SETTLED',
        `status = 'SETTLED', settled_at = '2026-10-20T12:00:00Z', net_amount_minor = gross_amount_minor`,
      ),
      // Disputed again, dated before the resolution: the previous release read
      // its clock before the row lock (Codex on #322 round 4, finding 1).
      ...['REFUNDED', 'OPEN'].map((row) =>
        RSD_DISPUTE(
          `TXN_MIGCHECK_RSD_${row}`,
          'the invoice names another supplier',
          '2026-10-20T10:59:00Z',
        ),
      ),
      RSD_MOVE(
        'TXN_MIGCHECK_RSD_REFUNDED',
        `status = 'REFUNDED', refunded_at = '2026-10-20T13:00:00Z', refunded_by = 'USR-MIGCHECK-PLATFORM'`,
      ),
    ].join('\n'),
  },
  { label: 'resolved dispute: up again over them', reapply: true },
  {
    label: 'resolved dispute: up writes no row; every field as it was',
    sql: `${RSD_FIELDS_UNTOUCHED}
      ${RSD_EXPECT('after up', { same: [], none: RSD_ROWS })}`,
  },
  {
    label: 'resolved dispute: a write to every row attributes only the certain ones',
    sql: `${RSD_ATTRIBUTE_ALL}
      ${RSD_FIELDS_UNTOUCHED}
      ${RSD_EXPECT('after the backfill’s write', {
        same: ['TXN_MIGCHECK_RSD_PENDING', 'TXN_MIGCHECK_RSD_SETTLED'],
        none: ['TXN_MIGCHECK_RSD_REFUNDED', 'TXN_MIGCHECK_RSD_OPEN', 'TXN_MIGCHECK_RSD_NEVER'],
      })}`,
  },
  {
    label:
      'resolved dispute: a resolution written by anyone is attributed; a forged one is not kept',
    sql: `${RSD_MOVE('TXN_MIGCHECK_RSD_OPEN', `status = 'PENDING_SETTLEMENT', dispute_resolved_at = '2026-10-20T14:00:00Z', resolved_dispute_id = 'TXD_FORGED'`)}
      ${RSD_MOVE('TXN_MIGCHECK_RSD_PENDING', `resolved_dispute_id = 'TXD_FORGED'`)}
      ${RSD_MOVE('TXN_MIGCHECK_RSD_NEVER', `resolved_dispute_id = 'TXD_FORGED'`)}
      ${RSD_EXPECT('after the trigger', {
        same: ['TXN_MIGCHECK_RSD_PENDING', 'TXN_MIGCHECK_RSD_SETTLED', 'TXN_MIGCHECK_RSD_OPEN'],
        none: ['TXN_MIGCHECK_RSD_REFUNDED', 'TXN_MIGCHECK_RSD_NEVER'],
      })}`,
  },
  HELD_AT_ACCEPTED('resolved dispute'),
  {
    label: 'resolved dispute: down succeeds over attributed rows',
    runDownScript: RESOLVED_DISPUTE_DOWNS,
  },
  {
    label:
      'resolved dispute: the column and its trigger are gone; every dispute and its identity stay',
    sql: `
      DO $$
      DECLARE found INT;
      BEGIN
        IF EXISTS (SELECT 1 FROM information_schema.columns
                    WHERE table_schema = current_schema() AND table_name = 'transaction'
                      AND column_name = 'resolved_dispute_id') THEN
          RAISE EXCEPTION 'resolved_dispute_id survived its rollback';
        END IF;
        IF EXISTS (SELECT 1 FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
                    WHERE t.tgname = 'trg_transaction_resolved_dispute'
                      AND c.relnamespace = current_schema()::regnamespace) THEN
          RAISE EXCEPTION 'the resolved-dispute trigger survived its rollback';
        END IF;
        SELECT count(*) INTO found FROM "transaction"
         WHERE id LIKE 'TXN_MIGCHECK_RSD_%' AND dispute_id IS NOT NULL AND dispute_reason IS NOT NULL
           AND dispute_resolution = 'counted again: complete';
        IF found <> 4 THEN RAISE EXCEPTION 'the rollback touched a dispute (found % of 4)', found; END IF;
        IF EXISTS (SELECT 1 FROM "_prisma_migrations"
                    WHERE migration_name = '${TRANSACTION_RESOLVED_DISPUTE}') THEN
          RAISE EXCEPTION 'the rollback left its ledger row';
        END IF;
      END $$;`,
  },
  { label: 'resolved dispute: up again', reapply: true },
  {
    label: 'resolved dispute: after the second up, the same write attributes the same rows again',
    sql: `${RSD_EXPECT('after the second up', { same: [], none: RSD_ROWS })}
      ${RSD_ATTRIBUTE_ALL}
      ${RSD_EXPECT('after the second backfill’s write', {
        same: ['TXN_MIGCHECK_RSD_PENDING', 'TXN_MIGCHECK_RSD_SETTLED', 'TXN_MIGCHECK_RSD_OPEN'],
        none: ['TXN_MIGCHECK_RSD_REFUNDED', 'TXN_MIGCHECK_RSD_NEVER'],
      })}`,
  },
  {
    label: 'resolved dispute: clean up the probe rows',
    sql: `DELETE FROM "transaction_leg" WHERE transaction_id LIKE 'TXN_MIGCHECK_RSD_%';
          ${TRANSACTION_MIGCHECK_REMOVE(`organization_id = 'ORG-MIGCHECK' AND id LIKE 'TXN_MIGCHECK_RSD_%'`)}`,
  },
];

const PARTICIPATION_RULE = '20261016190000_participation_rule';

/**
 * A reward evaluation row; `subject` adds the two columns this migration
 * brings. `occurred_at` is compared with the database clock (the participation
 * window), so the row with it is its own static, reviewed probe.
 */
const EVALUATION_MIGCHECK = (sourceReference, outcome, subject) =>
  subject
    ? eligibilityClockSql`
INSERT INTO "reward_source_evaluation"
  ("organization_id", "trigger_event", "source_reference", "origin", "event_id", "outcome", "subject_user_id", "occurred_at")
VALUES ('ORG-MIGCHECK', 'USAGE_RECORDED', '${sourceReference}', 'EVENT', 'EVT-${sourceReference}', '${outcome}', '${subject}', now());`
    : `
INSERT INTO "reward_source_evaluation"
  ("organization_id", "trigger_event", "source_reference", "origin", "event_id", "outcome")
VALUES ('ORG-MIGCHECK', 'USAGE_RECORDED', '${sourceReference}', 'EVENT', 'EVT-${sourceReference}', '${outcome}');`;

const PARTICIPATION_RULE_MIGCHECK = (id, version) => `
INSERT INTO "participation_rule" ("id", "version", "window_days", "contributions", "created_by")
VALUES ('${id}', ${version}, 30, '[{"triggerEvent":"USAGE_RECORDED","weight":1,"maxPerWindow":null}]', 'USR-MIGCHECK');`;

/**
 * The participation score (ADR-047, docs/24 Q-139), rolled back and re-applied
 * over rows. Evaluations written before it keep no subject and count for
 * nobody; the rule's versions are append-only, and the rollback refuses while
 * one exists rather than erase the record of what was in force. Once none
 * does, it drops the two columns and keeps every evaluation row.
 */
const PARTICIPATION_RULE_STEPS = [
  {
    label: 'participation: down to the schema before it (empty)',
    runDownScript: [PARTICIPATION_RULE],
  },
  {
    label: 'participation: an evaluation as the previous release wrote it',
    sql: EVALUATION_MIGCHECK('USG_MIGCHECK_OLD', 'NO_RULE'),
  },
  { label: 'participation: up again over it', reapply: true },
  {
    label: 'participation: the old evaluation names nobody; a new one names its subject',
    sql: `${EVALUATION_MIGCHECK('USG_MIGCHECK_NEW', 'NO_RULE', 'USR-MIGCHECK-SUBJECT')}
      DO $$
      DECLARE found INT;
      BEGIN
        SELECT count(*) INTO found FROM "reward_source_evaluation"
         WHERE source_reference = 'USG_MIGCHECK_OLD' AND subject_user_id IS NULL AND occurred_at IS NULL;
        IF found <> 1 THEN RAISE EXCEPTION 'the old evaluation was given a subject'; END IF;
      END $$;`,
  },
  {
    label: 'participation: a subject without an instant is refused',
    sql: eligibilityClockSql`UPDATE "reward_source_evaluation" SET occurred_at = NULL WHERE source_reference = 'USG_MIGCHECK_NEW';`,
    mustFail: 'ck_reward_source_evaluation_subject',
  },
  {
    label: 'participation: a fact recorded by nobody names no subject',
    sql: EVALUATION_MIGCHECK('USG_MIGCHECK_NOBODY', 'NO_SUBJECT', 'USR-MIGCHECK-SUBJECT'),
    mustFail: 'ck_reward_source_evaluation_subject',
  },
  {
    label: 'participation: a version that counts nothing is refused',
    sql: `INSERT INTO "participation_rule" ("id", "version", "window_days", "contributions", "created_by")
          VALUES ('PRL_MIGCHECK_EMPTY', 1, 30, '[]', 'USR-MIGCHECK');`,
    mustFail: 'ck_participation_rule_contributions',
  },
  {
    label: 'participation: a first version',
    sql: PARTICIPATION_RULE_MIGCHECK('PRL_MIGCHECK_1', 1),
  },
  {
    label: 'participation: a version is never edited',
    sql: `UPDATE "participation_rule" SET window_days = 1 WHERE id = 'PRL_MIGCHECK_1';`,
    mustFail: 'append-only',
  },
  {
    label: 'participation: a version is never deleted',
    sql: `DELETE FROM "participation_rule" WHERE id = 'PRL_MIGCHECK_1';`,
    mustFail: 'append-only',
  },
  {
    label: 'participation: the rollback refuses while a version exists',
    runDownScript: [PARTICIPATION_RULE],
    mustFail: 'refusing to drop the record of what was in force',
  },
  {
    label: 'participation: …and changed nothing',
    sql: `
      DO $$
      DECLARE found INT;
      BEGIN
        SELECT count(*) INTO found FROM "participation_rule" WHERE id = 'PRL_MIGCHECK_1';
        IF found <> 1 THEN RAISE EXCEPTION 'the refused rollback dropped the version'; END IF;
        SELECT count(*) INTO found FROM "reward_source_evaluation"
         WHERE source_reference = 'USG_MIGCHECK_NEW' AND subject_user_id = 'USR-MIGCHECK-SUBJECT';
        IF found <> 1 THEN RAISE EXCEPTION 'the refused rollback dropped the subject'; END IF;
      END $$;`,
  },
  {
    label: 'participation: the owner removes the probe version (guard lifted in this script only)',
    sql: `ALTER TABLE "participation_rule" DISABLE TRIGGER "trg_participation_rule_append_only";
          DELETE FROM "participation_rule" WHERE id LIKE 'PRL_MIGCHECK_%';
          ALTER TABLE "participation_rule" ENABLE TRIGGER "trg_participation_rule_append_only";`,
  },
  {
    label: 'participation: down succeeds with no version, and keeps every evaluation',
    runDownScript: [PARTICIPATION_RULE],
  },
  {
    label: 'participation: both evaluations still there, the subject columns gone',
    sql: `
      DO $$
      DECLARE found INT;
      BEGIN
        SELECT count(*) INTO found FROM "reward_source_evaluation"
         WHERE source_reference IN ('USG_MIGCHECK_OLD', 'USG_MIGCHECK_NEW');
        IF found <> 2 THEN RAISE EXCEPTION 'the rollback lost an evaluation (found %)', found; END IF;
        SELECT count(*) INTO found FROM information_schema.columns
         WHERE table_schema = current_schema() AND table_name = 'reward_source_evaluation'
           AND column_name IN ('subject_user_id', 'occurred_at');
        IF found <> 0 THEN RAISE EXCEPTION 'the rollback left a subject column'; END IF;
      END $$;`,
  },
  { label: 'participation: up again', reapply: true },
  {
    label: 'participation: clean up the probe rows',
    sql: `DELETE FROM "reward_source_evaluation" WHERE organization_id = 'ORG-MIGCHECK';`,
  },
];

const RECOGNITION_RULE = '20261017120000_recognition_rule';

const RECOGNITION_RULE_MIGCHECK = (id, version, basis, levels, badges) => `
INSERT INTO "recognition_rule" ("id", "version", "basis", "levels", "badges", "created_by")
VALUES ('${id}', ${version}, '${basis}', '${levels}', '${badges}', 'USR-MIGCHECK');`;

/**
 * Levels and badges (COM-012 criterion 2, docs/24 Q-140), rolled back and
 * re-applied over rows. A version names its basis from a closed set and at
 * least one level or badge; it is append-only, and the rollback refuses while
 * one exists rather than erase the record of what was in force.
 */
const RECOGNITION_RULE_STEPS = [
  {
    label: 'recognition: down to the schema before it (empty)',
    runDownScript: [RECOGNITION_RULE],
  },
  {
    label: 'recognition: the reward balances it reads on, as the previous release wrote them',
    sql: `INSERT INTO "reward_balance" ("organization_id", "user_id", "total_points", "updated_at")
          VALUES ('ORG-MIGCHECK', 'USR-MIGCHECK-HOLDER', 40, now());`,
  },
  { label: 'recognition: up again over them', reapply: true },
  {
    label: 'recognition: a basis outside the two is refused',
    sql: RECOGNITION_RULE_MIGCHECK(
      'RCR_MIGCHECK_X',
      1,
      'LOGINS',
      '[{"rank":1,"name":"L1","threshold":0}]',
      '[]',
    ),
    mustFail: 'ck_recognition_rule_basis',
  },
  {
    label: 'recognition: a version that recognises nothing is refused',
    sql: RECOGNITION_RULE_MIGCHECK('RCR_MIGCHECK_X', 1, 'PARTICIPATION_SCORE', '[]', '[]'),
    mustFail: 'ck_recognition_rule_terms',
  },
  {
    label: 'recognition: a first version',
    sql: RECOGNITION_RULE_MIGCHECK(
      'RCR_MIGCHECK_1',
      1,
      'REWARD_POINTS_CUMULATIVE',
      '[{"rank":1,"name":"L1","threshold":0}]',
      '[{"code":"B1","name":"B1","threshold":10}]',
    ),
  },
  {
    label: 'recognition: a version number is used once',
    sql: RECOGNITION_RULE_MIGCHECK(
      'RCR_MIGCHECK_2',
      1,
      'PARTICIPATION_SCORE',
      '[]',
      '[{"code":"B2","name":"B2","threshold":1}]',
    ),
    mustFail: 'Unique constraint failed on the fields: (`version`)',
  },
  {
    label: 'recognition: a version is never edited',
    sql: `UPDATE "recognition_rule" SET basis = 'PARTICIPATION_SCORE' WHERE id = 'RCR_MIGCHECK_1';`,
    mustFail: 'append-only',
  },
  {
    label: 'recognition: a version is never deleted',
    sql: `DELETE FROM "recognition_rule" WHERE id = 'RCR_MIGCHECK_1';`,
    mustFail: 'append-only',
  },
  {
    label: 'recognition: the rollback refuses while a version exists',
    runDownScript: [RECOGNITION_RULE],
    mustFail: 'refusing to drop the record of what was in force',
  },
  {
    label: 'recognition: …and changed nothing',
    sql: `
      DO $$
      DECLARE found INT;
      BEGIN
        SELECT count(*) INTO found FROM "recognition_rule" WHERE id = 'RCR_MIGCHECK_1';
        IF found <> 1 THEN RAISE EXCEPTION 'the refused rollback dropped the version'; END IF;
      END $$;`,
  },
  {
    label: 'recognition: the owner removes the probe version (guard lifted in this script only)',
    sql: `ALTER TABLE "recognition_rule" DISABLE TRIGGER "trg_recognition_rule_append_only";
          DELETE FROM "recognition_rule" WHERE id LIKE 'RCR_MIGCHECK_%';
          ALTER TABLE "recognition_rule" ENABLE TRIGGER "trg_recognition_rule_append_only";`,
  },
  {
    label: 'recognition: down succeeds with no version, and keeps every reward balance',
    runDownScript: [RECOGNITION_RULE],
  },
  {
    label: 'recognition: the balance is still there, the table gone',
    sql: `
      DO $$
      DECLARE found INT;
      BEGIN
        SELECT count(*) INTO found FROM "reward_balance"
         WHERE organization_id = 'ORG-MIGCHECK' AND user_id = 'USR-MIGCHECK-HOLDER' AND total_points = 40;
        IF found <> 1 THEN RAISE EXCEPTION 'the rollback lost a reward balance'; END IF;
        IF to_regclass('recognition_rule') IS NOT NULL THEN
          RAISE EXCEPTION 'the rollback left the recognition_rule table';
        END IF;
      END $$;`,
  },
  { label: 'recognition: up again', reapply: true },
  {
    label: 'recognition: clean up the probe rows',
    sql: `DELETE FROM "reward_balance" WHERE organization_id = 'ORG-MIGCHECK';`,
  },
];

const SETTLEMENT_REVERSAL = '20261104120000_settlement_reversal';

/**
 * The rollback of `20261104120000_settlement_reversal` (RLG-002-1). Down refuses
 * while a case exists, in words and before changing anything: it records a
 * decision about money. With none, it rebuilds both enums under the rows that
 * hold them, and up again adds the values back.
 */
const SETTLEMENT_REVERSAL_STEPS = [
  {
    label: 'settlement reversal: the proof of creation goes first, these probes are bare rows',
    runDownScript: [
      GUARDS_READ_COMMITTED,
      HOLD_FUNDED_AT_COMMIT,
      UTC_CLOCK_DEFAULTS,
      TRANSACTION_FUNDED_HOLD,
      TRANSACTION_HOLD_DECISION,
      SETTLEMENT_CREATION_PROOF,
    ],
  },
  {
    label: 'settlement reversal: a settled transaction, its settlement, and one open case',
    sql: `INSERT INTO "transaction" ("id", "organization_id", "counterparty_organization_id", "transaction_type",
            "status", "gross_amount_minor", "commission_amount_minor", "net_amount_minor", "occurred_at",
            "settled_at", "correlation_id", "updated_at", "created_by")
          VALUES ('TXN_MIGCHECK_SRV', 'ORG-MIGCHECK', 'ORG-MIGCHECK-PAYEE', 'LOGISTICS', 'SETTLED', 1000, 0, 1000,
            now(), now(), 'COR-MIGCHECK', now(), 'USR-MIGCHECK');
          INSERT INTO "settlement" ("id", "organization_id", "transaction_id", "journal_id", "payer_organization_id",
            "payee_organization_id", "gross_amount_minor", "commission_amount_minor", "net_amount_minor",
            "currency", "settled_at", "settled_by")
          VALUES ('STL_MIGCHECK_SRV', 'ORG-MIGCHECK', 'TXN_MIGCHECK_SRV', 'JRN_MIGCHECK_SRV', 'ORG-MIGCHECK',
            'ORG-MIGCHECK-PAYEE', 1000, 0, 1000, 'IRR', now(), 'USR-MIGCHECK');
          INSERT INTO "settlement_reversal" ("id", "organization_id", "transaction_id", "settlement_id",
            "source_type", "source_reference")
          VALUES ('SRV_01MIGCHECK0000000000000000', 'ORG-MIGCHECK', 'TXN_MIGCHECK_SRV', 'STL_MIGCHECK_SRV',
            'MANUAL', 'MIGCHECK-1');`,
  },
  {
    label: 'settlement reversal: the rollback refuses while a case exists',
    runDownScript: [SETTLEMENT_REVERSAL],
    mustFail: 'a settlement reversal exists',
  },
  {
    label: 'settlement reversal: a case is never deleted',
    sql: `DELETE FROM "settlement_reversal" WHERE id = 'SRV_01MIGCHECK0000000000000000';`,
    mustFail: 'never removed',
  },
  {
    label:
      'settlement reversal: the owner removes the probe case (guard lifted in this script only)',
    sql: `ALTER TABLE "settlement_reversal" DISABLE TRIGGER "trg_settlement_reversal_no_delete";
          DELETE FROM "settlement_reversal" WHERE id = 'SRV_01MIGCHECK0000000000000000';
          ALTER TABLE "settlement_reversal" ENABLE TRIGGER "trg_settlement_reversal_no_delete";`,
  },
  {
    label: 'settlement reversal: with no case, the rollback rebuilds both enums under the rows',
    runDownScript: [LEDGER_IDENTITY_RESTORE_STABLE, SETTLEMENT_REVERSAL],
  },
  {
    label: 'settlement reversal: the row keeps its status through the rebuild',
    sql: `DO $$
          BEGIN
            IF NOT EXISTS (SELECT 1 FROM "transaction" WHERE id = 'TXN_MIGCHECK_SRV' AND status = 'SETTLED') THEN
              RAISE EXCEPTION 'the rebuild lost the probe row';
            END IF;
          END $$;`,
  },
  { label: 'settlement reversal: up again', reapply: true },
  {
    label: 'settlement reversal: up again, a settlement is append-only once more',
    sql: `DELETE FROM "settlement" WHERE id = 'STL_MIGCHECK_SRV';`,
    mustFail: 'append-only',
  },
  HELD_AT_ACCEPTED('settlement reversal'),
  {
    label: 'settlement reversal: the proof of creation goes again, before the probe rows do',
    runDownScript: [
      GUARDS_READ_COMMITTED,
      HOLD_FUNDED_AT_COMMIT,
      UTC_CLOCK_DEFAULTS,
      TRANSACTION_FUNDED_HOLD,
      TRANSACTION_HOLD_DECISION,
      SETTLEMENT_CREATION_PROOF,
    ],
  },
  {
    label: 'settlement reversal: the probe rows are removed before the chain reversal',
    sql: `ALTER TABLE "settlement" DISABLE TRIGGER "trg_settlement_append_only";
          DELETE FROM "settlement" WHERE id = 'STL_MIGCHECK_SRV';
          ALTER TABLE "settlement" ENABLE TRIGGER "trg_settlement_append_only";
          DELETE FROM "transaction" WHERE id = 'TXN_MIGCHECK_SRV';`,
  },
];

/**
 * One hand-written settlement: transaction, commission, journal and legs, written
 * with the proof of creation off, as a row from before it would be. Every field that
 * is not told agrees, so each probe disagrees by exactly what it was told.
 */
const CREATION_PROOF_ROW = (suffix, options = {}) => {
  const {
    status = 'SETTLED',
    payee = 'ORG-MIGCHECK-PAYEE',
    settlementGross = 1000,
    legGross = 1000,
    journalId = `JRN_MIGCHECK_${suffix}`,
    commissionJournal = `'JRN_MIGCHECK_${suffix}'`,
    commission = true,
    settlement = true,
  } = options;
  return `
INSERT INTO "transaction" ("id", "organization_id", "counterparty_organization_id", "transaction_type",
  "status", "gross_amount_minor", "commission_amount_minor", "net_amount_minor", "occurred_at",
  "settled_at", "correlation_id", "updated_at", "created_by")
VALUES ('TXN_MIGCHECK_${suffix}', 'ORG-MIGCHECK', 'ORG-MIGCHECK-PAYEE', 'LOGISTICS', '${status}', 1000, 0, 1000,
  now(), ${status === 'SETTLED' ? 'now()' : 'NULL'}, 'COR-MIGCHECK', now(), 'USR-MIGCHECK');
INSERT INTO "journal" ("id", "organization_id", "transaction_id", "journal_type", "description", "posted_at",
  "posted_by", "correlation_id")
VALUES ('JRN_MIGCHECK_${suffix}', 'ORG-MIGCHECK', 'TXN_MIGCHECK_${suffix}', 'SETTLEMENT', 'probe', now(),
  'USR-MIGCHECK', 'COR-MIGCHECK');
INSERT INTO "ledger_entry" ("id", "journal_id", "account_id", "organization_id", "direction", "amount_minor",
  "currency", "posted_at")
VALUES ('ENT_MIGCHECK_${suffix}_D', 'JRN_MIGCHECK_${suffix}', 'ACC_MIGCHECK_PAYER', 'ORG-MIGCHECK', 'DEBIT',
        ${legGross}, 'IRR', now()),
       ('ENT_MIGCHECK_${suffix}_C', 'JRN_MIGCHECK_${suffix}', 'ACC_MIGCHECK_PAYEE', 'ORG-MIGCHECK-PAYEE', 'CREDIT',
        ${legGross}, 'IRR', now());
${
  commission
    ? `INSERT INTO "commission" ("id", "organization_id", "transaction_id", "outcome", "rate_basis_points",
  "gross_amount_minor", "amount_minor", "currency", "journal_id", "applied_at")
VALUES ('CMS_MIGCHECK_${suffix}', 'ORG-MIGCHECK-PAYEE', 'TXN_MIGCHECK_${suffix}', 'NO_ACTIVE_RULE', 0,
  1000, 0, 'IRR', ${commissionJournal}, now());`
    : ''
}
${
  settlement
    ? `INSERT INTO "settlement" ("id", "organization_id", "transaction_id", "journal_id", "payer_organization_id",
  "payee_organization_id", "gross_amount_minor", "commission_amount_minor", "net_amount_minor", "currency",
  "settled_at", "settled_by")
VALUES ('STL_MIGCHECK_${suffix}', 'ORG-MIGCHECK', 'TXN_MIGCHECK_${suffix}', '${journalId}', 'ORG-MIGCHECK',
  '${payee}', ${settlementGross}, 0, ${settlementGross}, 'IRR', now(), 'USR-MIGCHECK');`
    : ''
}`;
};

const CREATION_PROOF_FORGED = [
  'UNCHARGED',
  'RESERVED_GONE',
  'NOJOURNAL',
  'UNSETTLED',
  'FIGURES',
  'PARTY',
  'LEGS',
  'RESERVED',
  'NOJ_COMMISSION',
];

/** Removes probe rows by suffix; the owner lifts each guard in this one transaction only. */
const CREATION_PROOF_REMOVE = (suffixes) => {
  const ids = (prefix) => suffixes.map((suffix) => `'${prefix}_MIGCHECK_${suffix}'`).join(', ');
  return `
ALTER TABLE "settlement" DISABLE TRIGGER "trg_settlement_append_only";
ALTER TABLE "commission" DISABLE TRIGGER "trg_commission_append_only";
ALTER TABLE "ledger_entry" DISABLE TRIGGER "trg_ledger_entry_immutable";
ALTER TABLE "journal" DISABLE TRIGGER "trg_journal_immutable";
DELETE FROM "settlement" WHERE "id" IN (${ids('STL')});
DELETE FROM "commission" WHERE "id" IN (${ids('CMS')});
DELETE FROM "ledger_entry" WHERE "journal_id" IN (${ids('JRN')});
DELETE FROM "journal" WHERE "id" IN (${ids('JRN')});
${TRANSACTION_MIGCHECK_REMOVE(`"id" IN (${ids('TXN')})`)}
ALTER TABLE "settlement" ENABLE TRIGGER "trg_settlement_append_only";
ALTER TABLE "commission" ENABLE TRIGGER "trg_commission_append_only";
ALTER TABLE "ledger_entry" ENABLE TRIGGER "trg_ledger_entry_immutable";
ALTER TABLE "journal" ENABLE TRIGGER "trg_journal_immutable";`;
};

const CREATION_PROOF_FKS_VALIDATED = (validated) => `DO $$
BEGIN
  IF (SELECT count(*) FROM pg_constraint
       WHERE conname IN ('settlement_journal_id_fkey', 'commission_journal_id_fkey')
         AND connamespace = current_schema()::regnamespace AND convalidated = ${validated}) <> 2 THEN
    RAISE EXCEPTION 'expected both journal foreign keys with convalidated = ${validated}';
  END IF;
END $$;`;

/**
 * `20261105120000_settlement_creation_proof` over rows it would now refuse, which CI's
 * empty database never holds (FU-097): applied over them it changes none, records
 * each with its reason, keeps them out of a reversal and leaves only the foreign key
 * they break unvalidated; with them gone, up again validates both.
 */
const SETTLEMENT_CREATION_PROOF_STEPS = [
  {
    label: 'creation proof: rows from before it, one borne out and each kind of the unprovable',
    sql: [
      `INSERT INTO "ledger_account" ("id", "organization_id", "account_type", "account_code", "purpose", "currency", "created_by")
       VALUES ('ACC_MIGCHECK_PAYER', 'ORG-MIGCHECK', 'LIABILITY', 'MIGCHECK-PAYER', 'WALLET', 'IRR', 'USR-MIGCHECK'),
              ('ACC_MIGCHECK_PAYEE', 'ORG-MIGCHECK-PAYEE', 'LIABILITY', 'MIGCHECK-PAYEE', 'WALLET', 'IRR', 'USR-MIGCHECK'),
              ('ACC_MIGCHECK_CLEARING', 'ORG-MIGCHECK', 'ASSET', 'MIGCHECK-CLEARING', 'PAYMENT_CLEARING', 'IRR', 'USR-MIGCHECK');
       -- The payer's wallet holds what the rows debit: it never sums below zero (FU-228).
       INSERT INTO "journal" ("id", "organization_id", "journal_type", "description", "posted_at", "posted_by", "correlation_id")
       VALUES ('JRN_MIGCHECK_FUND', 'ORG-MIGCHECK', 'WALLET_TOP_UP', 'probe', now(), 'USR-MIGCHECK', 'COR-MIGCHECK');
       INSERT INTO "ledger_entry" ("id", "journal_id", "account_id", "organization_id", "direction", "amount_minor", "currency", "posted_at")
       VALUES ('ENT_MIGCHECK_FUND_D', 'JRN_MIGCHECK_FUND', 'ACC_MIGCHECK_CLEARING', 'ORG-MIGCHECK', 'DEBIT', 100000, 'IRR', now()),
              ('ENT_MIGCHECK_FUND_C', 'JRN_MIGCHECK_FUND', 'ACC_MIGCHECK_PAYER', 'ORG-MIGCHECK', 'CREDIT', 100000, 'IRR', now());`,
      CREATION_PROOF_ROW('BORNE'),
      CREATION_PROOF_ROW('NOJOURNAL', { journalId: 'JRN_MIGCHECK_GONE' }),
      CREATION_PROOF_ROW('UNSETTLED', { status: 'CREATED' }),
      CREATION_PROOF_ROW('FIGURES', { settlementGross: 2000 }),
      CREATION_PROOF_ROW('PARTY', { payee: 'ORG-MIGCHECK-ELSEWHERE' }),
      CREATION_PROOF_ROW('LEGS', { legGross: 500 }),
      CREATION_PROOF_ROW('RESERVED', { status: 'CREATED', settlement: false }),
      CREATION_PROOF_ROW('NOJ_COMMISSION', { commissionJournal: 'NULL' }),
      CREATION_PROOF_ROW('UNCHARGED', { commission: false }),
      CREATION_PROOF_ROW('RESERVED_GONE', {
        status: 'CREATED',
        settlement: false,
        commissionJournal: `'JRN_MIGCHECK_NEVER_POSTED'`,
      }),
    ].join('\n'),
  },
  { label: 'creation proof: up over them: the deploy goes through', reapply: true },
  {
    label: 'creation proof: each is found, with its reason, and the borne-out row is not',
    sql: `DO $$
          DECLARE
            found TEXT;
          BEGIN
            SELECT string_agg(source_table || ':' || row_id || ':' || reason, ' '
                              ORDER BY source_table, row_id COLLATE "C")
              INTO found FROM "settlement_creation_quarantine";
            IF found IS DISTINCT FROM
               'commission:CMS_MIGCHECK_FIGURES:SETTLEMENT_DISAGREES '
               || 'commission:CMS_MIGCHECK_NOJOURNAL:SETTLEMENT_DISAGREES '
               || 'commission:CMS_MIGCHECK_NOJ_COMMISSION:SETTLEMENT_DISAGREES '
               || 'commission:CMS_MIGCHECK_PARTY:SETTLEMENT_DISAGREES '
               || 'commission:CMS_MIGCHECK_RESERVED:SETTLEMENT_MISSING '
               || 'commission:CMS_MIGCHECK_RESERVED_GONE:SETTLEMENT_MISSING '
               || 'settlement:STL_MIGCHECK_FIGURES:TRANSACTION_DISAGREES '
               || 'settlement:STL_MIGCHECK_LEGS:LEGS_DISAGREE '
               || 'settlement:STL_MIGCHECK_NOJOURNAL:JOURNAL_MISSING '
               || 'settlement:STL_MIGCHECK_PARTY:TRANSACTION_DISAGREES '
               || 'settlement:STL_MIGCHECK_UNCHARGED:COMMISSION_MISSING '
               || 'settlement:STL_MIGCHECK_UNSETTLED:TRANSACTION_NOT_SETTLED' THEN
              RAISE EXCEPTION 'the quarantine holds: %', found;
            END IF;
            IF (SELECT count(*) FROM "settlement" WHERE "id" LIKE 'STL_MIGCHECK_%') <> 8 THEN
              RAISE EXCEPTION 'the migration changed the rows it judged';
            END IF;
          END $$;
          ${CREATION_PROOF_FKS_VALIDATED(false)}`,
  },
  {
    label: 'creation proof: a foreign key left unvalidated still refuses a new row',
    sql: `INSERT INTO "settlement" ("id", "organization_id", "transaction_id", "journal_id", "payer_organization_id",
            "payee_organization_id", "gross_amount_minor", "commission_amount_minor", "net_amount_minor", "currency",
            "settled_at", "settled_by")
          VALUES ('STL_MIGCHECK_NEW', 'ORG-MIGCHECK', 'TXN_MIGCHECK_RESERVED', 'JRN_MIGCHECK_NEVER', 'ORG-MIGCHECK',
            'ORG-MIGCHECK-PAYEE', 1000, 0, 1000, 'IRR', now(), 'USR-MIGCHECK');`,
    mustFail: 'settlement_journal_id_fkey',
  },
  {
    label: 'creation proof: a new row with a real journal is refused at commit',
    sql: `INSERT INTO "settlement" ("id", "organization_id", "transaction_id", "journal_id", "payer_organization_id",
            "payee_organization_id", "gross_amount_minor", "commission_amount_minor", "net_amount_minor", "currency",
            "settled_at", "settled_by")
          VALUES ('STL_MIGCHECK_NEW', 'ORG-MIGCHECK', 'TXN_MIGCHECK_RESERVED', 'JRN_MIGCHECK_RESERVED', 'ORG-MIGCHECK',
            'ORG-MIGCHECK-PAYEE', 1000, 0, 1000, 'IRR', now(), 'USR-MIGCHECK');`,
    mustFail: 'written together, by one transaction',
  },
  {
    label: 'creation proof: a quarantined row backs no reversal',
    sql: `INSERT INTO "settlement_reversal" ("id", "organization_id", "transaction_id", "settlement_id",
            "source_type", "source_reference")
          VALUES ('SRV_01MIGCHECK0000000000000001', 'ORG-MIGCHECK', 'TXN_MIGCHECK_FIGURES', 'STL_MIGCHECK_FIGURES',
            'MANUAL', 'MIGCHECK-2');`,
    mustFail: 'could not be proven',
  },
  {
    label: 'creation proof: the borne-out row still opens a case, which is then removed',
    sql: `INSERT INTO "settlement_reversal" ("id", "organization_id", "transaction_id", "settlement_id",
            "source_type", "source_reference")
          VALUES ('SRV_01MIGCHECK0000000000000002', 'ORG-MIGCHECK', 'TXN_MIGCHECK_BORNE', 'STL_MIGCHECK_BORNE',
            'MANUAL', 'MIGCHECK-3');
          ALTER TABLE "settlement_reversal" DISABLE TRIGGER "trg_settlement_reversal_no_delete";
          DELETE FROM "settlement_reversal" WHERE id = 'SRV_01MIGCHECK0000000000000002';
          ALTER TABLE "settlement_reversal" ENABLE TRIGGER "trg_settlement_reversal_no_delete";`,
  },
  {
    label: 'creation proof: the quarantine is frozen',
    sql: `DELETE FROM "settlement_creation_quarantine";`,
    mustFail: 'fixed by its migration',
  },
  HELD_AT_ACCEPTED('creation proof'),
  {
    label: 'creation proof: down over them refuses nothing, and leaves every row',
    runDownScript: [
      GUARDS_READ_COMMITTED,
      HOLD_FUNDED_AT_COMMIT,
      UTC_CLOCK_DEFAULTS,
      TRANSACTION_FUNDED_HOLD,
      TRANSACTION_HOLD_DECISION,
      SETTLEMENT_CREATION_PROOF,
    ],
  },
  {
    label: 'creation proof: the rows are all there, and an owner clears the unprovable',
    sql: `DO $$
          BEGIN
            IF (SELECT count(*) FROM "settlement" WHERE "id" LIKE 'STL_MIGCHECK_%') <> 8 THEN
              RAISE EXCEPTION 'the rollback changed the rows';
            END IF;
          END $$;
          ${CREATION_PROOF_REMOVE(CREATION_PROOF_FORGED)}`,
  },
  { label: 'creation proof: up with them gone', reapply: true },
  {
    label: 'creation proof: no quarantine, both foreign keys validated over the borne-out row',
    sql: `DO $$
          BEGIN
            IF EXISTS (SELECT 1 FROM "settlement_creation_quarantine") THEN
              RAISE EXCEPTION 'the quarantine holds a row that is borne out';
            END IF;
          END $$;
          ${CREATION_PROOF_FKS_VALIDATED(true)}`,
  },
  {
    label: 'creation proof: the last probe rows are removed before the chain reversal',
    sql: `${CREATION_PROOF_REMOVE(['BORNE', 'FUND'])}
          DELETE FROM "ledger_account"
           WHERE "id" IN ('ACC_MIGCHECK_PAYER', 'ACC_MIGCHECK_PAYEE', 'ACC_MIGCHECK_CLEARING');`,
  },
];

const HOLD_DECISION_DOWNS = [
  LEDGER_IDENTITY_RESTORE_STABLE,
  GUARDS_READ_COMMITTED,
  HOLD_FUNDED_AT_COMMIT,
  UTC_CLOCK_DEFAULTS,
  TRANSACTION_FUNDED_HOLD,
  TRANSACTION_HOLD_DECISION,
  SETTLEMENT_CREATION_PROOF,
  SETTLEMENT_REVERSAL,
  '20261103121000_transaction_settlement_authority',
];
/** A hold of `organization`, on `walletId`, naming a probe transaction. */
const HOLD_DECISION_HOLD = (suffix, organization, walletId, type = 'TRANSACTION') => `
INSERT INTO "wallet_hold" ("id", "organization_id", "wallet_id", "amount_minor", "currency", "reference",
  "reference_type", "placed_at", "placed_by")
VALUES ('HLD_MIGCHECK_HD_${suffix}_${organization === 'ORG-MIGCHECK' ? 'OWN' : 'FOREIGN'}', '${organization}',
  '${walletId}', 1000, 'IRR', 'TXN_MIGCHECK_HD_${suffix}', '${type}', now(), 'USR-MIGCHECK');`;
const HOLD_DECISION_FOREIGN = (suffix) =>
  HOLD_DECISION_HOLD(suffix, 'ORG-MIGCHECK-PAYEE', 'WLT_MIGCHECK_HD_PAYEE');
const HOLD_DECISION_FOUND = (expected) => `DO $$
DECLARE
  found TEXT;
BEGIN
  SELECT string_agg(replace(c.transaction_id, 'TXN_MIGCHECK_HD_', '') || ':' || c.outcome || ':' || t.status,
                    ' ' ORDER BY c.transaction_id COLLATE "C")
    INTO found
    FROM "transaction_hold_reconciliation" c JOIN "transaction" t ON t.id = c.transaction_id
   WHERE c.transaction_id LIKE 'TXN_MIGCHECK_HD_%';
  IF found IS DISTINCT FROM '${expected}' THEN
    RAISE EXCEPTION 'the reconciliation holds: %', found;
  END IF;
  IF (SELECT string_agg(status::text, ' ' ORDER BY id COLLATE "C") FROM "transaction"
       WHERE id IN ('TXN_MIGCHECK_HD_OWN', 'TXN_MIGCHECK_HD_PURPOSE')) IS DISTINCT FROM 'HELD PENDING_SETTLEMENT' THEN
    RAISE EXCEPTION 'a row whose decision was not another''s hold moved';
  END IF;
END $$;`;

/**
 * The rows 20261107120000's WARNING counts (its own WHERE, word for word; the lib test holds the
 * two together): a hold naming a journal the new predicate no longer calls funding.
 */
export const HOLD_UNPROVEN_SINCE_AT_COMMIT = `h."placed_journal_id" IS NOT NULL AND NOT wallet_hold_funded(h."id")`;

/**
 * 20261107120000 over used data (#936 r1, F3): a hold placed before it, whose FUNDS_HELD journal
 * credits escrow from PAYMENT_CLEARING, funded by 20261106130000's predicate. After the upgrade
 * the WARNING counts it, and it is not funded: `WalletService.refundHold` answers HOLD_NOT_FUNDED
 * (`wallet_hold_funded`, wallet.service.ts), and the database refuses the refund itself.
 */
const FUNDED_FROM_ELSEWHERE_STEPS = [
  {
    label: 'funded from elsewhere: down to the predicate before',
    runDownScript: [GUARDS_READ_COMMITTED, HOLD_FUNDED_AT_COMMIT],
  },
  {
    label: 'funded from elsewhere: a hold whose journal credits escrow from PAYMENT_CLEARING',
    sql: `${TRANSACTION_MIGCHECK('TXN_MIGCHECK_HD_CLEARING')}
INSERT INTO "ledger_account" ("id", "organization_id", "account_type", "account_code", "purpose", "currency", "created_by")
VALUES ('ACC_MIGCHECK_HD_ESCROW', 'ORG-MIGCHECK', 'LIABILITY', 'MIGCHECK-HD-ESCROW', 'ESCROW', 'IRR', 'USR-MIGCHECK'),
       ('ACC_MIGCHECK_HD_CLEARING', 'ORG-MIGCHECK', 'ASSET', 'MIGCHECK-HD-CLEARING', 'PAYMENT_CLEARING', 'IRR', 'USR-MIGCHECK');
INSERT INTO "journal" ("id", "organization_id", "transaction_id", "journal_type", "description", "posted_at",
  "posted_by", "correlation_id")
VALUES ('JRN_MIGCHECK_HD_CLEARING', 'ORG-MIGCHECK', 'TXN_MIGCHECK_HD_CLEARING', 'FUNDS_HELD', 'probe', now(),
  'USR-MIGCHECK', 'COR-MIGCHECK');
INSERT INTO "ledger_entry" ("id", "journal_id", "account_id", "organization_id", "direction", "amount_minor",
  "currency", "posted_at")
VALUES ('ENT_MIGCHECK_HD_CLEARING_D', 'JRN_MIGCHECK_HD_CLEARING', 'ACC_MIGCHECK_HD_CLEARING', 'ORG-MIGCHECK',
        'DEBIT', 1000, 'IRR', now()),
       ('ENT_MIGCHECK_HD_CLEARING_C', 'JRN_MIGCHECK_HD_CLEARING', 'ACC_MIGCHECK_HD_ESCROW', 'ORG-MIGCHECK',
        'CREDIT', 1000, 'IRR', now());
INSERT INTO "wallet_hold" ("id", "organization_id", "wallet_id", "amount_minor", "currency", "reference",
  "reference_type", "placed_at", "placed_by", "placed_journal_id")
VALUES ('HLD_MIGCHECK_HD_CLEARING_OWN', 'ORG-MIGCHECK', 'WLT_MIGCHECK_HD_PAYER', 1000, 'IRR',
  'TXN_MIGCHECK_HD_CLEARING', 'TRANSACTION', now(), 'USR-MIGCHECK', 'JRN_MIGCHECK_HD_CLEARING');
DO $$
BEGIN
  IF NOT wallet_hold_funded('HLD_MIGCHECK_HD_CLEARING_OWN') THEN
    RAISE EXCEPTION 'the predicate before 20261107120000 does not call the probe hold funded';
  END IF;
END $$;`,
  },
  { label: 'funded from elsewhere: up', reapply: true },
  {
    label: 'funded from elsewhere: the WARNING counts it, and it is not funded (HOLD_NOT_FUNDED)',
    sql: `DO $$
BEGIN
  IF (SELECT string_agg(h.id || ' ' || h.status, ', ') FROM "wallet_hold" h
       WHERE h.id LIKE 'HLD_MIGCHECK_HD_%' AND ${HOLD_UNPROVEN_SINCE_AT_COMMIT})
     IS DISTINCT FROM 'HLD_MIGCHECK_HD_CLEARING_OWN ACTIVE' THEN
    RAISE EXCEPTION 'the WARNING does not count exactly the hold funded from PAYMENT_CLEARING';
  END IF;
  IF wallet_hold_funded('HLD_MIGCHECK_HD_CLEARING_OWN') IS NOT FALSE THEN
    RAISE EXCEPTION 'a hold funded from PAYMENT_CLEARING is still funded';
  END IF;
END $$;`,
  },
  {
    label: 'funded from elsewhere: its refund is refused',
    sql: `UPDATE "wallet_hold" SET status = 'REFUNDED', resolved_at = now(), resolved_by = 'USR-MIGCHECK'
           WHERE id = 'HLD_MIGCHECK_HD_CLEARING_OWN';`,
    mustFail: 'A hold never funded moves no money',
  },
  {
    label:
      'funded from elsewhere: its rows removed, the owner lifting each guard in this transaction only',
    sql: `ALTER TABLE "wallet_hold" DISABLE TRIGGER "trg_wallet_hold_reference_bound";
ALTER TABLE "ledger_entry" DISABLE TRIGGER "trg_ledger_entry_immutable";
ALTER TABLE "journal" DISABLE TRIGGER "trg_journal_immutable";
DELETE FROM "wallet_hold" WHERE id = 'HLD_MIGCHECK_HD_CLEARING_OWN';
DELETE FROM "ledger_entry" WHERE journal_id = 'JRN_MIGCHECK_HD_CLEARING';
DELETE FROM "journal" WHERE id = 'JRN_MIGCHECK_HD_CLEARING';
ALTER TABLE "wallet_hold" ENABLE TRIGGER "trg_wallet_hold_reference_bound";
ALTER TABLE "ledger_entry" ENABLE TRIGGER "trg_ledger_entry_immutable";
ALTER TABLE "journal" ENABLE TRIGGER "trg_journal_immutable";`,
  },
];

/**
 * What 20261103121000's own backfill decides from another organization's hold, run for
 * real on rows from before it (#762 r2, F2): the one row provably put there is put back;
 * the rest are left where they are and listed; a row with a hold of its own, or with only
 * a hold for something else, is no such decision.
 */
const HOLD_DECISION_STEPS = [
  {
    label: 'hold decisions: down past the backfill',
    runDownScript: HOLD_DECISION_DOWNS,
  },
  {
    label: 'hold decisions: rows the backfill will judge, and one a resolution left in HELD',
    sql: [
      `INSERT INTO "ledger_account" ("id", "organization_id", "account_type", "account_code", "purpose", "currency", "created_by")
       VALUES ('ACC_MIGCHECK_HD_PAYER', 'ORG-MIGCHECK', 'LIABILITY', 'MIGCHECK-HD-PAYER', 'WALLET', 'IRR', 'USR-MIGCHECK'),
              ('ACC_MIGCHECK_HD_PAYEE', 'ORG-MIGCHECK-PAYEE', 'LIABILITY', 'MIGCHECK-HD-PAYEE', 'WALLET', 'IRR', 'USR-MIGCHECK');
       INSERT INTO "wallet" ("id", "organization_id", "currency", "ledger_account_id", "updated_at")
       VALUES ('WLT_MIGCHECK_HD_PAYER', 'ORG-MIGCHECK', 'IRR', 'ACC_MIGCHECK_HD_PAYER', now()),
              ('WLT_MIGCHECK_HD_PAYEE', 'ORG-MIGCHECK-PAYEE', 'IRR', 'ACC_MIGCHECK_HD_PAYEE', now());`,
      ...['RESTORED', 'OWN', 'PURPOSE', 'MOVED', 'GONE', 'TERMINAL', 'AUTHED', 'CLAIMED'].flatMap(
        (suffix) => [
          TRANSACTION_MIGCHECK(`TXN_MIGCHECK_HD_${suffix}`),
          DISPUTE_MIGCHECK(
            `TXN_MIGCHECK_HD_${suffix}`,
            'resolved by a release that asked nothing',
            '2026-10-01T10:00:00Z',
            '2026-10-02T10:00:00Z',
          ),
        ],
      ),
      TRANSACTION_MIGCHECK('TXN_MIGCHECK_HD_AUTHORISED'),
      `UPDATE "transaction" SET status = 'PENDING_SETTLEMENT' WHERE id = 'TXN_MIGCHECK_HD_AUTHORISED';`,
      TRANSACTION_MIGCHECK('TXN_MIGCHECK_HD_HELD'),
      `UPDATE "transaction" SET status = 'HELD' WHERE id = 'TXN_MIGCHECK_HD_HELD';`,
      ...['RESTORED', 'OWN', 'MOVED', 'GONE', 'TERMINAL', 'AUTHED', 'AUTHORISED', 'HELD'].map(
        HOLD_DECISION_FOREIGN,
      ),
      HOLD_DECISION_HOLD('CLAIMED', 'ORG-MIGCHECK', 'WLT_MIGCHECK_HD_PAYEE'),
      HOLD_DECISION_HOLD('OWN', 'ORG-MIGCHECK', 'WLT_MIGCHECK_HD_PAYER'),
      HOLD_DECISION_HOLD('PURPOSE', 'ORG-MIGCHECK', 'WLT_MIGCHECK_HD_PAYER', 'OTHER'),
    ].join('\n'),
  },
  { label: 'hold decisions: up, the real backfill first', reapply: true },
  {
    label: 'hold decisions: every row where it was proven to belong, or listed',
    sql: HOLD_DECISION_FOUND(
      'AUTHED:RESTORED_TO_PENDING_SETTLEMENT:PENDING_SETTLEMENT ' +
        'AUTHORISED:AUTHORISED_UNRECORDED_UNPROVEN:PENDING_SETTLEMENT ' +
        'CLAIMED:RETURNED_TO_HELD_UNPROVEN:HELD ' +
        'GONE:RESTORED_TO_PENDING_SETTLEMENT:PENDING_SETTLEMENT ' +
        'HELD:HELD_UNPROVEN:HELD ' +
        'MOVED:RESTORED_TO_PENDING_SETTLEMENT:PENDING_SETTLEMENT ' +
        'RESTORED:RESTORED_TO_PENDING_SETTLEMENT:PENDING_SETTLEMENT ' +
        'TERMINAL:RESTORED_TO_PENDING_SETTLEMENT:PENDING_SETTLEMENT',
    ),
  },
  {
    label: 'hold decisions: the list is frozen',
    sql: `DELETE FROM "transaction_hold_reconciliation" WHERE transaction_id LIKE 'TXN_MIGCHECK_HD_%';`,
    mustFail: 'fixed by its migration',
  },
  {
    label: 'hold decisions: an operator decides a listed row',
    sql: `SELECT decide_transaction_hold('TXN_MIGCHECK_HD_AUTHORISED', 'CONFIRMED', 'the verifier decides this');`,
  },
  {
    label: 'hold decisions: a decision is not undone by a rollback',
    runDownScript: [TRANSACTION_HOLD_DECISION],
    mustFail: 'refusing to drop the decisions',
  },
  {
    label: 'hold decisions: the decision is removed with its guard lifted',
    sql: `ALTER TABLE "transaction_hold_decision" DISABLE TRIGGER "trg_transaction_hold_decision_guard";
          DELETE FROM "transaction_hold_decision" WHERE transaction_id = 'TXN_MIGCHECK_HD_AUTHORISED';
          ALTER TABLE "transaction_hold_decision" ENABLE TRIGGER "trg_transaction_hold_decision_guard";`,
  },
  {
    label: 'hold decisions: a later move is not undone by the rollback',
    sql: `UPDATE "transaction" SET settlement_authorised_at = now() WHERE id = 'TXN_MIGCHECK_HD_RESTORED';`,
  },
  HELD_AT_ACCEPTED('hold decisions'),
  {
    label: 'hold decisions: down',
    runDownScript: [
      GUARDS_READ_COMMITTED,
      HOLD_FUNDED_AT_COMMIT,
      UTC_CLOCK_DEFAULTS,
      TRANSACTION_FUNDED_HOLD,
      TRANSACTION_HOLD_DECISION,
      SETTLEMENT_CREATION_PROOF,
    ],
  },
  {
    label: 'hold decisions: down puts back only what up moved and nothing moved since',
    sql: `DO $$
          BEGIN
            IF (SELECT string_agg(status::text, ' ' ORDER BY id COLLATE "C") FROM "transaction"
                 WHERE id IN ('TXN_MIGCHECK_HD_AUTHED', 'TXN_MIGCHECK_HD_GONE', 'TXN_MIGCHECK_HD_MOVED',
                              'TXN_MIGCHECK_HD_RESTORED', 'TXN_MIGCHECK_HD_TERMINAL'))
               IS DISTINCT FROM 'HELD HELD HELD PENDING_SETTLEMENT HELD' THEN
              RAISE EXCEPTION 'the rollback did not put them back as it should';
            END IF;
          END $$;`,
  },
  {
    label:
      'hold decisions: disputed again, foreign hold gone, refunded, authorised, and one with no record',
    sql: `${TRANSACTION_MIGCHECK('TXN_MIGCHECK_HD_RESOLVED')}
          ${DISPUTE_MIGCHECK('TXN_MIGCHECK_HD_RESOLVED', 'resolved since the backfill', '2026-10-03T10:00:00Z', '2026-10-04T10:00:00Z')}
          UPDATE "transaction" SET status = 'REFUNDED' WHERE id = 'TXN_MIGCHECK_HD_RESOLVED';
          ${HOLD_DECISION_FOREIGN('RESOLVED')}
          UPDATE "transaction" SET status = 'REFUNDED' WHERE id = 'TXN_MIGCHECK_HD_TERMINAL';
          UPDATE "transaction" SET settlement_authorised_at = now() WHERE id = 'TXN_MIGCHECK_HD_AUTHED';
          ${RSD_DISPUTE('TXN_MIGCHECK_HD_MOVED', 'disputed again', '2026-10-05T10:00:00Z')}
          ${RSD_MOVE('TXN_MIGCHECK_HD_MOVED', `status = 'HELD', dispute_resolved_at = '2026-10-06T10:00:00Z', dispute_resolved_by = 'USR-MIGCHECK-PLATFORM'`)}
          DELETE FROM "wallet_hold" WHERE id = 'HLD_MIGCHECK_HD_GONE_FOREIGN';`,
  },
  { label: 'hold decisions: up over them', reapply: true },
  {
    label: 'hold decisions: none of those moved since is proven now: each stands, listed',
    sql: HOLD_DECISION_FOUND(
      'AUTHED:RETURNED_TO_HELD_UNPROVEN:HELD ' +
        'AUTHORISED:AUTHORISED_UNRECORDED_UNPROVEN:PENDING_SETTLEMENT ' +
        'CLAIMED:RETURNED_TO_HELD_UNPROVEN:HELD ' +
        'GONE:RETURNED_TO_HELD_UNPROVEN:HELD ' +
        'HELD:HELD_UNPROVEN:HELD ' +
        'MOVED:RETURNED_TO_HELD_UNPROVEN:HELD ' +
        'RESOLVED:DISPUTE_RESOLVED_UNPROVEN:REFUNDED ' +
        'RESTORED:RETURNED_TO_HELD_UNPROVEN:PENDING_SETTLEMENT ' +
        'TERMINAL:RETURNED_TO_HELD_UNPROVEN:REFUNDED',
    ),
  },
  {
    label:
      'funded holds, over rows in use: a hold with no journal proves nothing, and whatever claimed escrow is stamped and barred',
    sql: `DO $$
          BEGIN
            IF EXISTS (SELECT 1 FROM "wallet_hold" WHERE id LIKE 'HLD_MIGCHECK_HD_%' AND wallet_hold_funded(id))
               OR EXISTS (SELECT 1 FROM "transaction" WHERE id LIKE 'TXN_MIGCHECK_HD_%' AND transaction_held_proven(id)) THEN
              RAISE EXCEPTION 'a hold no journal funded still counts';
            END IF;
            IF EXISTS (SELECT 1 FROM "transaction" WHERE id LIKE 'TXN_MIGCHECK_HD_%' AND status = 'HELD' AND held_at IS NULL) THEN
              RAISE EXCEPTION 'a row HELD when the migration ran was not stamped';
            END IF;
            IF EXISTS (SELECT 1 FROM "transaction" t
                         JOIN "transaction_hold_reconciliation" c ON c.transaction_id = t.id
                        WHERE t.id LIKE 'TXN_MIGCHECK_HD_%'
                          AND t.status IN ('HELD', 'PENDING_SETTLEMENT')
                          AND NOT transaction_settlement_barred(t.id)) THEN
              RAISE EXCEPTION 'a listed row with no funded hold is payable';
            END IF;
            IF NOT transaction_settlement_barred('TXN_MIGCHECK_HD_OWN') THEN
              RAISE EXCEPTION 'a row on no list with an unfunded hold of its own is payable';
            END IF;
            -- Its only hold is for something else: it never claimed escrow, and stays as it was.
            IF transaction_settlement_barred('TXN_MIGCHECK_HD_PURPOSE')
               OR (SELECT held_at FROM "transaction" WHERE id = 'TXN_MIGCHECK_HD_PURPOSE') IS NOT NULL THEN
              RAISE EXCEPTION 'a row that never claimed escrow was barred';
            END IF;
          END $$;`,
  },
  {
    label: 'funded holds: the newest rollback first',
    runDownScript: [GUARDS_READ_COMMITTED, HOLD_FUNDED_AT_COMMIT],
  },
  {
    label:
      'funded holds: the rollback refuses while a row stamped HELD has no hold of its own (FU-182)',
    runDownScript: [TRANSACTION_FUNDED_HOLD],
    mustFail: 'refusing to drop held_at',
  },
  {
    label:
      'funded holds: an operator accepts the loss for those rows (in the probe: stamps cleared)',
    sql: HELD_AT_UNHELD_CLEARED,
  },
  {
    label: 'funded holds: down, over a row with a hold of its own',
    runDownScript: [UTC_CLOCK_DEFAULTS, TRANSACTION_FUNDED_HOLD],
  },
  { label: 'funded holds: up again', reapply: true },
  {
    label: 'funded holds: up restamps the row with a hold of its own, and the row HELD now',
    sql: `DO $$
          BEGIN
            IF EXISTS (SELECT 1 FROM "transaction"
                        WHERE id IN ('TXN_MIGCHECK_HD_OWN', 'TXN_MIGCHECK_HD_HELD') AND held_at IS NULL) THEN
              RAISE EXCEPTION 'a row the backfill can tell was not restamped';
            END IF;
          END $$;`,
  },
  ...FUNDED_FROM_ELSEWHERE_STEPS,
  {
    label: 'hold decisions: the stamps cleared again, before the probe rows go',
    sql: HELD_AT_UNHELD_CLEARED,
  },
  {
    label: 'hold decisions: down past the backfill, before the probe rows go',
    runDownScript: HOLD_DECISION_DOWNS,
  },
  {
    label: 'hold decisions: the probe rows are removed',
    sql: `DELETE FROM "wallet_hold" WHERE id LIKE 'HLD_MIGCHECK_HD_%';
          DELETE FROM "wallet" WHERE id LIKE 'WLT_MIGCHECK_HD_%';
          DELETE FROM "ledger_account" WHERE id LIKE 'ACC_MIGCHECK_HD_%';
          DELETE FROM "transaction_leg" WHERE transaction_id LIKE 'TXN_MIGCHECK_HD_%';
          DELETE FROM "transaction" WHERE id LIKE 'TXN_MIGCHECK_HD_%';`,
  },
  { label: 'hold decisions: up with them gone', reapply: true },
];

const PURCHASE_DETAIL_FIXTURE = `
  INSERT INTO reward_source_evaluation
    (organization_id, trigger_event, source_reference, origin, event_id, outcome, rule_ids)
  VALUES ('ORG-MIGCHECK', 'ORDER_COMPLETED', 'ORDER-DOWN', 'EVENT', 'EVT-DOWN',
          'EVALUATED', ARRAY['RULE-DOWN']);
  INSERT INTO reward_purchase_reservation_detail
    (organization_id, trigger_event, source_reference, rule_id, points, period_key)
  VALUES ('ORG-MIGCHECK', 'ORDER_COMPLETED', 'ORDER-DOWN', 'RULE-DOWN', 5, '2026-03');`;

export const ECONOMIC_DATA_ROLLBACK = {
  migration: '20260930200000_payment_reconciliation_task',
  label:
    'intents B0 left marked, and the open tasks they get; then charges and rules before and under business lines; then disputes before and beside their resolution column',
  steps: [
    {
      label: 'down: a recorded purchase offset prevents removal of its compensation detail',
      runDownScript: ['20261220170000_purchase_reward_reservation_compensation_detail'],
      mustFail: 'refusing rollback: purchase reward reservation compensations exist',
      refusalFixture: `${PURCHASE_DETAIL_FIXTURE}
        INSERT INTO reward_purchase_reservation_compensation_detail
          (organization_id, trigger_event, source_reference, rule_id, reserved_points, compensation_points)
        VALUES ('ORG-MIGCHECK', 'ORDER_COMPLETED', 'ORDER-DOWN', 'RULE-DOWN', 5, -5);`,
    },
    {
      label: 'down: recorded purchase points prevent removal of their reservation details',
      runDownScript: ['20261217170000_purchase_reward_reservation_detail'],
      mustFail: 'refusing rollback: purchase reward reservation details exist',
      // The refusal rolls both inserts back, leaving the immutable trigger in force.
      refusalFixture: PURCHASE_DETAIL_FIXTURE,
    },
    {
      label: 'down: the rollback succeeds while no task is open (the resolutions first)',
      runDownScript: [
        // FU-230: its evidence trigger reads the task table 20260930200000's down drops, and
        // refuses the marked intents planted below; rolled back first, re-applied with them.
        '20261109130000_payment_intent_terms_fixed',
        // An index on the resolution table, which 20261001100000's down drops:
        // rolled back with it, or its ledger row stays and the re-apply below
        // never recreates the index — masked while it was the newest
        // migration, exposed by the next one's exact-inverse check (#287 r2).
        '20261004120000_payment_resolution_intent_index',
        // Its foreign key needs the intent's (organization_id, id) index,
        // which 20260930200000's down script drops.
        '20261003100000_payment_refund_decline',
        '20261001100000_payment_reconciliation_resolution',
        '20260930210000_payment_intent_unfinished_refund_index',
        '20260930200000_payment_reconciliation_task',
      ],
    },
    {
      label: 'down: the schema before the queue holds marked intents',
      sql: [
        PAYMENT_INTENT_MIGCHECK('PAY_MIGCHECK_REFUND', 'CAPTURED', 'REFUND_UNKNOWN'),
        PAYMENT_INTENT_MIGCHECK('PAY_MIGCHECK_UNCREDITED', 'AUTHORIZED', 'CAPTURED_REFUND_UNKNOWN'),
        PAYMENT_INTENT_MIGCHECK('PAY_MIGCHECK_DECLINED', 'AUTHORIZED', 'CAPTURED_NOT_CREDITED'),
        PAYMENT_INTENT_MIGCHECK('PAY_MIGCHECK_PLAIN', 'CAPTURED', null),
      ].join('\n'),
    },
    { label: 'up again: the forward migration applies over them', reapply: true },
    {
      label: 'up again: a task for each unknown refund, and none for the rest',
      sql: `
        DO $$
        DECLARE row_count INT;
        BEGIN
          SELECT count(*) INTO row_count FROM "payment_reconciliation_task"
           WHERE organization_id = 'ORG-MIGCHECK';
          IF row_count <> 2 THEN
            RAISE EXCEPTION 'the backfill wrote % task(s), expected 2', row_count;
          END IF;
          SELECT count(*) INTO row_count FROM "payment_reconciliation_task"
           WHERE (id, payment_intent_id, kind::text, last_outcome) IN (
                   ('PRT_PAY_MIGCHECK_REFUND', 'PAY_MIGCHECK_REFUND', 'REFUND', 'REFUND_UNKNOWN'),
                   ('PRT_PAY_MIGCHECK_UNCREDITED', 'PAY_MIGCHECK_UNCREDITED',
                    'UNCREDITED_REFUND', 'CAPTURED_REFUND_UNKNOWN'))
             AND status = 'PENDING' AND next_attempt_at <= NOW();
          IF row_count <> 2 THEN
            RAISE EXCEPTION 'the backfilled tasks are not the expected ones (found %)', row_count;
          END IF;
        END
        $$;`,
    },
    {
      label: 'up again: the down script refuses while a task is open',
      runDownScript: true,
      mustFail: 'refusing to drop the queue',
    },
    {
      label: 'up again: an intent cannot have a second open task',
      sql: eligibilityClockSql`INSERT INTO "payment_reconciliation_task"
              ("id", "organization_id", "payment_intent_id", "kind", "next_attempt_at",
               "correlation_id", "created_at", "updated_at")
            VALUES ('PRT_MIGCHECK_SECOND', 'ORG-MIGCHECK', 'PAY_MIGCHECK_REFUND', 'REFUND',
                    NOW(), 'COR-MIGCHECK', NOW(), NOW());`,
      // Reported by the key, not the index name; `ux_payment_reconciliation_open`
      // is the only unique index on the intent id alone.
      mustFail: 'Unique constraint failed on the fields: (`payment_intent_id`)',
    },
    {
      label: 'up again: a DECIDED resolution on the backfilled task (history, not pending)',
      sql: `INSERT INTO "payment_reconciliation_resolution"
              ("id", "organization_id", "payment_intent_id", "task_id", "status", "provider_outcome",
               "evidence_reference", "reason", "four_eyes", "proposed_by", "proposed_by_issuer",
               "proposed_by_subject", "proposed_at", "decided_by", "decided_by_issuer",
               "decided_by_subject", "decided_at", "decision_reason", "correlation_id",
               "created_at", "updated_at")
            VALUES ('PRR_MIGCHECK', 'ORG-MIGCHECK', 'PAY_MIGCHECK_REFUND', 'PRT_PAY_MIGCHECK_REFUND',
                    'REJECTED', 'DECLINED', 'TICKET-MIGCHECK', 'a migration probe', true,
                    'USR-MIGCHECK-A', 'https://idp.migcheck', 'sub-a', NOW(),
                    'USR-MIGCHECK-B', 'https://idp.migcheck', 'sub-b', NOW(), 'checked',
                    'COR-MIGCHECK', NOW(), NOW());`,
    },
    {
      label: 'up again: the rollback refuses while any resolution exists, decided or not',
      runDownScript: ['20261001100000_payment_reconciliation_resolution'],
      mustFail: 'refusing to drop its history',
    },
    {
      label: 'up again: a resolution is never deleted',
      sql: `DELETE FROM "payment_reconciliation_resolution" WHERE id = 'PRR_MIGCHECK';`,
      mustFail: 'append-only',
    },
    {
      // Codex round 3 on #175: newest-first, the creator-identity rollbacks
      // run before B3's. Each refuses first, so the sequence stops before
      // changing anything — never a half-rolled-back schema.
      label:
        'up again: the newest-first rollback refuses at its first script while operator history exists',
      runDownScript: [
        '20261002100100_payment_intent_creator_identity_validate',
        '20261002100000_payment_intent_creator_identity',
        '20261001100000_payment_reconciliation_resolution',
      ],
      mustFail: 'refusing to roll back beneath it',
    },
    {
      label: 'up again: the creator-identity rollback refuses on its own as well',
      runDownScript: ['20261002100000_payment_intent_creator_identity'],
      mustFail: 'refusing to roll back beneath it',
    },
    {
      label:
        'up again: the schema is intact — creator columns, validated CHECK, both migrations applied',
      sql: `
        DO $$
        DECLARE found INT;
        BEGIN
          SELECT count(*) INTO found FROM information_schema.columns
           WHERE table_schema = current_schema() AND table_name = 'payment_intent'
             AND column_name IN ('created_by_issuer', 'created_by_subject');
          IF found <> 2 THEN
            RAISE EXCEPTION 'the creator columns were dropped (found %)', found;
          END IF;
          SELECT count(*) INTO found FROM pg_constraint
           WHERE conname = 'ck_payment_intent_creator_identity' AND convalidated
             AND conrelid = 'payment_intent'::regclass;
          IF found <> 1 THEN
            RAISE EXCEPTION 'the creator CHECK is no longer validated';
          END IF;
          SELECT count(*) INTO found FROM "_prisma_migrations"
           WHERE migration_name IN ('20261002100000_payment_intent_creator_identity',
                                    '20261002100100_payment_intent_creator_identity_validate')
             AND finished_at IS NOT NULL AND rolled_back_at IS NULL;
          IF found <> 2 THEN
            RAISE EXCEPTION 'a creator-identity migration left the ledger (found %)', found;
          END IF;
          SELECT count(*) INTO found FROM "payment_reconciliation_resolution" WHERE id = 'PRR_MIGCHECK';
          IF found <> 1 THEN
            RAISE EXCEPTION 'the operator history is gone';
          END IF;
        END
        $$;`,
    },
    ...PARTICIPATION_RULE_STEPS,
    ...RECOGNITION_RULE_STEPS,
    {
      label: 'cleanup: the probe rows are removed before the chain reversal',
      // The append-only trigger is lifted for the probe's own row only, in this
      // one script; the owner may do that, the service's runtime role may not.
      sql: `ALTER TABLE "payment_reconciliation_resolution" DISABLE TRIGGER "trg_payment_resolution_append_only";
            DELETE FROM "payment_reconciliation_resolution" WHERE organization_id = 'ORG-MIGCHECK';
            ALTER TABLE "payment_reconciliation_resolution" ENABLE TRIGGER "trg_payment_resolution_append_only";
            DELETE FROM "payment_reconciliation_task" WHERE organization_id = 'ORG-MIGCHECK';
            -- Never erased either (FU-230): lifted the same way, for the probe's own rows.
            ALTER TABLE "payment_intent" DISABLE TRIGGER "trg_payment_intent_terms_fixed";
            DELETE FROM "payment_intent" WHERE organization_id = 'ORG-MIGCHECK';
            ALTER TABLE "payment_intent" ENABLE TRIGGER "trg_payment_intent_terms_fixed";`,
    },
    ...COMMISSION_BUSINESS_LINES_STEPS,
    ...TRANSACTION_DISPUTE_RESOLUTION_STEPS,
    ...TRANSACTION_RESOLVED_DISPUTE_STEPS,
    ...SETTLEMENT_REVERSAL_STEPS,
    ...SETTLEMENT_CREATION_PROOF_STEPS,
    ...HOLD_DECISION_STEPS,
  ],
};

/** One refused read of an award approval: the log row `20261004120000` let the log hold. */
const TENDER_READ_LOG_ROW = (id) => `
INSERT INTO "tender_approval_log" ("id", "organization_id", "tender_id", "request_id", "workflow_key",
  "action", "outcome", "refusal_code", "step_order", "actor_user_id", "actor_organization_id",
  "occurred_at")
VALUES ('${id}', 'ORG-MIGCHECK-CON', 'TND_MIGCHECK_READ', NULL, 'tender.award', 'READ', 'REFUSED',
  'READ_ROLE_NOT_HELD', 1, 'USR_MIGCHECK', 'ORG-MIGCHECK-CON', now());`;

/** A project, a DRAFT tender and a refused award-approval READ, as the schema with the insert guards holds them. */
const TENDER_READ_LOG_MIGCHECK = `
INSERT INTO "project" ("id", "organization_id", "title", "operation_type", "scope_of_work",
  "location_description", "status", "status_changed_at", "status_changed_by", "created_at",
  "created_by", "created_correlation_id", "updated_at", "updated_by")
VALUES ('PRJ_MIGCHECK_READ', 'ORG-MIGCHECK-CON', 'Road', 'road', 'Resurface', 'North', 'APPROVED',
  now(), 'USR_MIGCHECK', now(), 'USR_MIGCHECK', 'COR-MIGCHECK', now(), 'USR_MIGCHECK');
INSERT INTO "tender" ("id", "organization_id", "project_id", "title", "scope_of_work", "status",
  "status_changed_at", "status_changed_by", "created_at", "created_by", "created_correlation_id",
  "updated_at", "updated_by")
VALUES ('TND_MIGCHECK_READ', 'ORG-MIGCHECK-CON', 'PRJ_MIGCHECK_READ', 'Road resurfacing',
  'Two kilometres', 'DRAFT', now(), 'USR_MIGCHECK', now(), 'USR_MIGCHECK', 'COR-MIGCHECK', now(),
  'USR_MIGCHECK');
${TENDER_READ_LOG_ROW('TAL_MIGCHECK_READ')}`;

/**
 * The rollback of `20261004120000_tender_approval_insert_guards` with a refused award-approval READ logged
 * (CON-002 PR 11, review round 2). The log is append-only audit evidence, so the down neither deletes nor
 * rewrites that row and is not refused by it: the older log constraint comes back `NOT VALID` (as marketplace's
 * `cancel_before_hold` does), keeping the READ row while checking every new one, and the insert guards go.
 * Up again validates the forward constraint over the same row.
 */
export const CONSTRUCTION_DATA_ROLLBACK = {
  migration: '20261004120000_tender_approval_insert_guards',
  label: 'a refused read of an award approval in the append-only log',
  steps: [
    {
      label: 'seed: a DRAFT tender and one refused READ of its award approval',
      sql: TENDER_READ_LOG_MIGCHECK,
    },
    { label: 'down: the rollback succeeds with the READ row in the log', runDownScript: true },
    {
      label: 'down: the READ row is still there, unaltered',
      sql: `
        DO $$
        DECLARE row_count INT;
        BEGIN
          SELECT count(*) INTO row_count FROM "tender_approval_log"
           WHERE id = 'TAL_MIGCHECK_READ' AND action = 'READ' AND outcome = 'REFUSED'
             AND refusal_code = 'READ_ROLE_NOT_HELD';
          IF row_count <> 1 THEN
            RAISE EXCEPTION 'the rollback did not keep the logged READ (found %)', row_count;
          END IF;
        END
        $$;`,
    },
    {
      label: 'down: the older log constraint refuses a new READ row',
      sql: TENDER_READ_LOG_ROW('TAL_MIGCHECK_AFTER_DOWN'),
      mustFail: 'ck_tender_approval_log_shape',
    },
    {
      label: 'down: the insert guard is gone (a tender may be inserted past DRAFT again)',
      sql: `
        INSERT INTO "tender" ("id", "organization_id", "project_id", "title", "scope_of_work", "status",
          "status_reason", "status_reason_code", "status_changed_at", "status_changed_by", "created_at",
          "created_by", "created_correlation_id", "updated_at", "updated_by")
        VALUES ('TND_MIGCHECK_CANCELLED', 'ORG-MIGCHECK-CON', 'PRJ_MIGCHECK_READ', 'Road resurfacing',
          'Two kilometres', 'CANCELLED', 'Funding was withdrawn', 'OWNER_REQUEST', now(), 'USR_MIGCHECK',
          now(), 'USR_MIGCHECK', 'COR-MIGCHECK', now(), 'USR_MIGCHECK');`,
    },
    { label: 'up again: the forward migration applies over the READ row', reapply: true },
    {
      label: 'up again: the READ row survived the round trip',
      sql: `
        DO $$
        DECLARE row_count INT;
        BEGIN
          SELECT count(*) INTO row_count FROM "tender_approval_log" WHERE id = 'TAL_MIGCHECK_READ';
          IF row_count <> 1 THEN
            RAISE EXCEPTION 'the logged READ did not survive down → up (found %)', row_count;
          END IF;
        END
        $$;`,
    },
    {
      label: 'up again: the log accepts a new READ row',
      sql: TENDER_READ_LOG_ROW('TAL_MIGCHECK_AFTER_UP'),
    },
    {
      label: 'up again: a tender is inserted only as a DRAFT',
      sql: `
        INSERT INTO "tender" ("id", "organization_id", "project_id", "title", "scope_of_work", "status",
          "status_reason", "status_reason_code", "status_changed_at", "status_changed_by", "created_at",
          "created_by", "created_correlation_id", "updated_at", "updated_by")
        VALUES ('TND_MIGCHECK_REFUSED', 'ORG-MIGCHECK-CON', 'PRJ_MIGCHECK_READ', 'Road resurfacing',
          'Two kilometres', 'CANCELLED', 'Funding was withdrawn', 'OWNER_REQUEST', now(), 'USR_MIGCHECK',
          now(), 'USR_MIGCHECK', 'COR-MIGCHECK', now(), 'USR_MIGCHECK');`,
      mustFail: 'ck_tender_insert_draft',
    },
    {
      // As the database owner, the append-only log is lifted for this one script (DDL is transactional), as
      // the suites' own cleanup does: the probe rows must not hold up the chain reversal that follows.
      label: 'cleanup: the probe rows are removed before the chain reversal',
      sql: `
        ALTER TABLE "tender_approval_log" DISABLE TRIGGER "tg_tender_approval_log_append_only";
        DELETE FROM "tender_approval_log" WHERE id LIKE 'TAL_MIGCHECK_%';
        ALTER TABLE "tender_approval_log" ENABLE TRIGGER "tg_tender_approval_log_append_only";
        DELETE FROM "tender" WHERE id LIKE 'TND_MIGCHECK_%';
        DELETE FROM "project" WHERE id = 'PRJ_MIGCHECK_READ';`,
    },
  ],
};

// Exercise the migrated tables on each deploy. The points are already clipped
// by the caller. A retry must retain the original split, even if it proposes
// more points. No fixture DDL or committed rows may outlive this probe.
const PURCHASE_RESERVATION_PROBE = `
DECLARE
  tenant CONSTANT text := 'ORG-MIGCHECK';
  other_tenant CONSTANT text := 'ORG-MIGCHECK-OTHER';
  event_kind CONSTANT text := 'ORDER_COMPLETED';
  monthly CONSTANT text := 'RULE-MIGCHECK';
  period CONSTANT text := '2026-03';
  invalid record;
  failed_table text;
  failed_constraint text;
  failed_column text;
BEGIN
  INSERT INTO reward_source_evaluation
    (organization_id, trigger_event, source_reference, origin, event_id, outcome, rule_ids)
  VALUES
    (tenant, event_kind, 'ORDER-1', 'EVENT', 'EVT-1', 'EVALUATED', ARRAY[monthly, 'RULE-2']),
    (tenant, event_kind, 'ORDER-2', 'EVENT', 'EVT-2', 'EVALUATED', ARRAY[monthly]),
    (other_tenant, event_kind, 'ORDER-1', 'EVENT', 'EVT-3', 'EVALUATED', ARRAY[monthly]);

  INSERT INTO reward_purchase_reservation_detail
    (organization_id, trigger_event, source_reference, rule_id, points, period_key)
  VALUES
    (tenant, event_kind, 'ORDER-1', monthly, 15, period),
    (tenant, event_kind, 'ORDER-2', monthly, 5, period),
    (tenant, event_kind, 'ORDER-1', 'RULE-2', 1, period),
    (other_tenant, event_kind, 'ORDER-1', monthly, 1, period);

  INSERT INTO reward_source_evaluation
    (organization_id, trigger_event, source_reference, origin, event_id, outcome, rule_ids)
  VALUES (tenant, event_kind, 'ORDER-2', 'EVENT', 'EVT-2', 'EVALUATED', ARRAY[monthly])
  ON CONFLICT (organization_id, trigger_event, source_reference) DO NOTHING;
  IF FOUND THEN RAISE EXCEPTION 'purchase replay created another evaluation'; END IF;

  INSERT INTO reward_purchase_reservation_detail
    (organization_id, trigger_event, source_reference, rule_id, points, period_key)
  VALUES (tenant, event_kind, 'ORDER-2', monthly, 15, period)
  ON CONFLICT (organization_id, trigger_event, source_reference, rule_id) DO NOTHING;
  IF FOUND THEN RAISE EXCEPTION 'purchase replay created another detail'; END IF;

  BEGIN
    INSERT INTO reward_purchase_reservation_detail
      (organization_id, trigger_event, source_reference, rule_id, points, period_key)
    VALUES (other_tenant, event_kind, 'ORDER-2', monthly, 5, period);
    RAISE EXCEPTION 'purchase detail accepted a cross-tenant evaluation';
  EXCEPTION WHEN foreign_key_violation THEN
    GET STACKED DIAGNOSTICS failed_constraint = CONSTRAINT_NAME;
    IF failed_constraint IS DISTINCT FROM 'fk_purchase_detail_evaluation' THEN RAISE; END IF;
  END;

  -- Each refused detail must undo the evaluation written in its subtransaction.
  -- Supply a matching parent even for the wrong event so the FK cannot mask it.
  FOR invalid IN SELECT * FROM (VALUES
    ('OTHER_EVENT', monthly, 5, period, 'ck_purchase_detail_event'),
    (event_kind, '', 5, period, 'ck_purchase_detail_rule'),
    (event_kind, '   ', 5, period, 'ck_purchase_detail_rule'),
    (event_kind, NULL, 5, period, 'rule_id'),
    (event_kind, monthly, 0, period, 'ck_purchase_detail_points'),
    (event_kind, monthly, -1, period, 'ck_purchase_detail_points'),
    (event_kind, monthly, NULL, period, 'points'),
    (event_kind, monthly, 5, '', 'ck_purchase_detail_period'),
    (event_kind, monthly, 5, '   ', 'ck_purchase_detail_period'),
    (event_kind, monthly, 5, NULL, 'period_key')
  ) AS bad(kind, rule, amount, bucket, expected)
  LOOP
    BEGIN
      INSERT INTO reward_source_evaluation
        (organization_id, trigger_event, source_reference, origin, event_id, outcome, rule_ids)
      VALUES (tenant, invalid.kind, 'ORDER-BAD', 'EVENT', 'EVT-BAD', 'EVALUATED', ARRAY[monthly]);
      INSERT INTO reward_purchase_reservation_detail
        (organization_id, trigger_event, source_reference, rule_id, points, period_key)
      VALUES (tenant, invalid.kind, 'ORDER-BAD', invalid.rule, invalid.amount, invalid.bucket);
      RAISE EXCEPTION 'purchase detail did not enforce %', invalid.expected;
    EXCEPTION WHEN check_violation OR not_null_violation THEN
      GET STACKED DIAGNOSTICS failed_table = TABLE_NAME, failed_constraint = CONSTRAINT_NAME,
                              failed_column = COLUMN_NAME;
      IF failed_table IS DISTINCT FROM 'reward_purchase_reservation_detail'
         OR (CASE WHEN SQLSTATE = '23502' THEN failed_column ELSE failed_constraint END)
            IS DISTINCT FROM invalid.expected THEN RAISE; END IF;
    END;
    IF EXISTS (SELECT FROM reward_source_evaluation WHERE organization_id = tenant
               AND trigger_event = invalid.kind AND source_reference = 'ORDER-BAD') THEN
      RAISE EXCEPTION 'failed purchase left an evaluation';
    END IF;
  END LOOP;

  BEGIN
    UPDATE reward_purchase_reservation_detail SET points = 10
      WHERE organization_id = tenant AND trigger_event = event_kind
        AND source_reference = 'ORDER-2' AND rule_id = monthly;
    RAISE assert_failure USING MESSAGE = 'purchase detail allowed update';
  EXCEPTION WHEN restrict_violation THEN NULL;
  END;
  BEGIN
    DELETE FROM reward_purchase_reservation_detail
      WHERE organization_id = tenant AND trigger_event = event_kind
        AND source_reference = 'ORDER-2' AND rule_id = monthly;
    RAISE assert_failure USING MESSAGE = 'purchase detail allowed delete';
  EXCEPTION WHEN restrict_violation THEN NULL;
  END;
  BEGIN
    -- Include the referencing table so PostgreSQL reaches the immutable trigger.
    TRUNCATE reward_purchase_reservation_detail, reward_purchase_reservation_compensation_detail;
    RAISE assert_failure USING MESSAGE = 'purchase detail allowed truncate';
  EXCEPTION WHEN restrict_violation THEN NULL;
  END;

  -- Try each invalid tuple before inserting valid offsets: a duplicate key
  -- must never mask a missing FK column or a weakened amount check.
  FOR invalid IN SELECT * FROM (VALUES
    (other_tenant, event_kind, 'ORDER-2', monthly, 5, -1, 'fk_purchase_compensation_reservation'),
    (tenant, 'OTHER_EVENT', 'ORDER-2', monthly, 5, -1, 'fk_purchase_compensation_reservation'),
    (tenant, event_kind, 'ORDER-3', monthly, 5, -1, 'fk_purchase_compensation_reservation'),
    (tenant, event_kind, 'ORDER-2', 'RULE-2', 5, -1, 'fk_purchase_compensation_reservation'),
    (tenant, event_kind, 'ORDER-2', monthly, 15, -15, 'fk_purchase_compensation_reservation'),
    (tenant, event_kind, 'ORDER-2', monthly, 5, -6, 'ck_purchase_compensation_points'),
    (tenant, event_kind, 'ORDER-2', monthly, 5, 0, 'ck_purchase_compensation_points'),
    (tenant, event_kind, 'ORDER-2', monthly, 5, 1, 'ck_purchase_compensation_points'),
    (tenant, event_kind, 'ORDER-2', monthly, NULL, -1, 'reserved_points'),
    (tenant, event_kind, 'ORDER-2', monthly, 5, NULL, 'compensation_points')
  ) AS bad(org, kind, source_ref, rule, award, amount, expected)
  LOOP
    BEGIN
      INSERT INTO reward_purchase_reservation_compensation_detail
        (organization_id, trigger_event, source_reference, rule_id, reserved_points, compensation_points)
      VALUES (invalid.org, invalid.kind, invalid.source_ref, invalid.rule, invalid.award, invalid.amount);
      RAISE EXCEPTION 'purchase offset did not enforce %', invalid.expected;
    EXCEPTION WHEN foreign_key_violation OR check_violation OR not_null_violation THEN
      GET STACKED DIAGNOSTICS failed_table = TABLE_NAME, failed_constraint = CONSTRAINT_NAME,
                              failed_column = COLUMN_NAME;
      IF failed_table IS DISTINCT FROM 'reward_purchase_reservation_compensation_detail'
         OR (CASE WHEN SQLSTATE = '23502' THEN failed_column ELSE failed_constraint END)
            IS DISTINCT FROM invalid.expected THEN RAISE; END IF;
    END;
  END LOOP;

  INSERT INTO reward_purchase_reservation_compensation_detail
    (organization_id, trigger_event, source_reference, rule_id, reserved_points, compensation_points)
  VALUES
    (tenant, event_kind, 'ORDER-1', monthly, 15, -1),
    (tenant, event_kind, 'ORDER-2', monthly, 5, -5),
    (tenant, event_kind, 'ORDER-1', 'RULE-2', 1, -1),
    (other_tenant, event_kind, 'ORDER-1', monthly, 1, -1);

  BEGIN
    INSERT INTO reward_purchase_reservation_compensation_detail
      (organization_id, trigger_event, source_reference, rule_id, reserved_points, compensation_points)
    VALUES (tenant, event_kind, 'ORDER-1', monthly, 15, -15);
    RAISE EXCEPTION 'second offset accepted for one purchase reservation';
  EXCEPTION WHEN unique_violation THEN
    GET STACKED DIAGNOSTICS failed_constraint = CONSTRAINT_NAME;
    IF failed_constraint IS DISTINCT FROM 'pk_purchase_compensation' THEN RAISE; END IF;
  END;
  BEGIN
    UPDATE reward_purchase_reservation_compensation_detail SET compensation_points = -2
      WHERE organization_id = tenant AND trigger_event = event_kind
        AND source_reference = 'ORDER-1' AND rule_id = monthly;
    RAISE assert_failure USING MESSAGE = 'purchase offset allowed update';
  EXCEPTION WHEN restrict_violation THEN NULL;
  END;
  BEGIN
    DELETE FROM reward_purchase_reservation_compensation_detail
      WHERE organization_id = tenant AND trigger_event = event_kind
        AND source_reference = 'ORDER-1' AND rule_id = monthly;
    RAISE assert_failure USING MESSAGE = 'purchase offset allowed delete';
  EXCEPTION WHEN restrict_violation THEN NULL;
  END;
  BEGIN
    TRUNCATE reward_purchase_reservation_compensation_detail;
    RAISE assert_failure USING MESSAGE = 'purchase offset allowed truncate';
  EXCEPTION WHEN restrict_violation THEN NULL;
  END;

  IF (SELECT array_agg(compensation_points ORDER BY source_reference)
      FROM reward_purchase_reservation_compensation_detail
      WHERE organization_id = tenant AND trigger_event = event_kind AND rule_id = monthly)
      IS DISTINCT FROM ARRAY[-1, -5] THEN
    RAISE EXCEPTION 'purchase offsets changed';
  END IF;
  IF (SELECT array_agg(points ORDER BY source_reference)
      FROM reward_purchase_reservation_detail
      WHERE organization_id = tenant AND trigger_event = event_kind
        AND rule_id = monthly AND period_key = period) IS DISTINCT FROM ARRAY[15, 5] THEN
    RAISE EXCEPTION 'purchase reservation split changed';
  END IF;
END`;

const APPROVAL_REQUEST = 'purchase_order_approval_request';
const AWARD_TABLES = [
  'purchase_order_approval_decision',
  'purchase_order_approval_observation',
  'purchase_order',
  'purchase_order_line',
  'purchase_order_quotation_result',
  'purchase_order_standing_check',
];
const APPROVAL_MIGRATION = '20261219170000_purchase_order_approval_request';
const APPROVAL_COLUMNS = [
  'organization_id',
  'id',
  'rfq_id',
  'quotation_id',
  'status',
  'current_step_order',
  'requester',
  'terms',
  'policy_snapshot',
  'steps',
  'requested_at',
  'request_id',
  'correlation_id',
];
const PROCUREMENT_DML = ['select', 'insert', 'update', 'delete'];

// Static checks for the procurement pair, independent of PostgreSQL. Only
// consider top-level statements. The catalog probe checks the resulting state.
function approvalStatement(statement) {
  return statement
    .replace(/"([a-z_][a-z0-9_]*)"/g, '$1')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(/\s*([(),=])\s*/g, '$1');
}

function approvalRequestProblems(upSql, downSql) {
  const problems = [];
  const up = lexSql(upSql);
  if (up.problems.length || up.metaCommands.length) problems.push('invalid forward SQL');
  const statements = up.statements.map(approvalStatement);
  const create = statements.filter((s) => s.startsWith(`create table ${APPROVAL_REQUEST}(`));
  if (create.length !== 1) {
    problems.push('missing approval request storage');
  } else {
    for (const column of APPROVAL_COLUMNS) {
      if (!new RegExp(`[(,]${column} [^,]*\\bnot null\\b`).test(create[0])) {
        problems.push(`missing or nullable ${column}`);
      }
    }
    const keys = [
      ...create,
      ...statements.filter((s) => s.startsWith(`alter table ${APPROVAL_REQUEST} add `)),
    ];
    if (!keys.some((s) => s.includes('primary key(organization_id,id)'))) {
      problems.push('missing tenant primary key');
    }
    const binding =
      'foreign key(organization_id,rfq_id,quotation_id)references quotation(organization_id,rfq_id,id)';
    if (!keys.some((s) => s.includes(binding) && !s.includes('not valid'))) {
      problems.push('missing tenant and RFQ quotation binding');
    }
  }

  // The bootstrap grants runtime DML by default in schema public. An explicit grant must
  // stay within that set and cannot delegate access to any other principal.
  for (const statement of statements) {
    if (
      /^revoke all(?: privileges)? on (?:table )?purchase_order_approval_request from public$/.test(
        statement,
      )
    ) {
      continue;
    }
    if (/^grant\b/.test(statement)) {
      const grant =
        /^grant ([a-z,]+) on (?:table )?purchase_order_approval_request to rasta_procurement$/.exec(
          statement,
        );
      if (!grant || !grant[1].split(',').every((p) => PROCUREMENT_DML.includes(p))) {
        problems.push('excessive approval request grant');
      }
    } else if (/^(?:revoke|alter default privileges|do)\b|\bowner to\b/.test(statement)) {
      problems.push('unexpected approval request privilege change');
    }
  }
  return [...problems, ...approvalRequestRollbackProblems(statements, downSql)];
}

function approvalRequestRollbackProblems(forward, sql) {
  const { mode, problems } = downFileMode(sql);
  if (mode !== 'single-transaction' || problems.length) return ['invalid rollback transaction'];

  const [lock, guard, drop, ...cleanup] = splitSql(sql, true).statements;
  if (approvalStatement(lock ?? '') !== `lock table ${APPROVAL_REQUEST} in access exclusive mode`) {
    return ['missing exclusive approval request lock'];
  }
  const body = /^DO\s+(\$\w*\$)([\s\S]*)\1$/i.exec(guard ?? '')?.[2] ?? '';
  const block = lexSql(body);
  const refusal = `begin if exists(select 1 from ${APPROVAL_REQUEST})then raise exception ''`;
  if (
    block.problems.length ||
    block.metaCommands.length ||
    block.statements.map(approvalStatement).join(';') !== `${refusal};end if;end`
  ) {
    return ['missing nonempty approval request refusal'];
  }
  if (approvalStatement(drop ?? '') !== `drop table ${APPROVAL_REQUEST}`) {
    return ['missing restrictive approval request drop'];
  }
  const ledger = cleanup.pop() ?? '';
  if (
    !ledger.endsWith(`'${APPROVAL_MIGRATION}'`) ||
    approvalStatement(ledger) !==
      `delete from _prisma_migrations where migration_name='${APPROVAL_MIGRATION}'`
  ) {
    return ['incorrect approval request ledger cleanup'];
  }
  const functions = forward.flatMap((s) => {
    const name = /^create (?:or replace )?function (\w+)\(\)/.exec(s)?.[1];
    return name ? [`drop function ${name}()`] : [];
  });
  if (functions.sort().join(';') !== cleanup.map(approvalStatement).sort().join(';')) {
    return ['incomplete approval request function cleanup'];
  }
  return [];
}

// Check the actual keys on both deployments. A constraint name alone says
// nothing about the buyer or whether the quotation belongs to this RFQ.
const APPROVAL_REQUEST_PROBE = `
DECLARE
  requests regclass := 'purchase_order_approval_request'::regclass;
  evidence regclass;
BEGIN
  IF EXISTS (
    SELECT 1 FROM unnest(ARRAY['${APPROVAL_COLUMNS.filter((col) => col !== 'current_step_order').join("', '")}']) AS required(col)
    WHERE NOT EXISTS (SELECT FROM pg_attribute
      WHERE attrelid = requests AND attname = required.col AND attnotnull AND NOT attisdropped)
  ) THEN
    RAISE EXCEPTION 'missing or nullable approval request column';
  END IF;
  IF NOT EXISTS (
    SELECT FROM pg_constraint c
    WHERE c.conrelid = requests AND c.contype = 'p'
      AND pg_get_constraintdef(c.oid) = 'PRIMARY KEY (organization_id, id)'
  ) OR NOT EXISTS (
    SELECT FROM pg_constraint c
    WHERE c.conrelid = requests AND c.contype = 'f' AND c.convalidated
      AND c.confrelid = 'quotation'::regclass
      AND starts_with(pg_get_constraintdef(c.oid),
        'FOREIGN KEY (organization_id, rfq_id, quotation_id) REFERENCES quotation(organization_id, rfq_id, id)')
  ) THEN
    RAISE EXCEPTION 'missing tenant or RFQ binding on approval request';
  END IF;
  -- The cursor is mandatory for every pending step, and absent at terminal states.
  IF NOT EXISTS (
    SELECT FROM pg_attribute a JOIN pg_constraint c ON c.conrelid = a.attrelid
    WHERE a.attrelid = requests AND a.attname = 'current_step_order' AND NOT a.attisdropped
      AND a.atttypid = 'integer'::regtype AND NOT a.attnotnull
      AND c.conname = 'ck_po_request_cursor' AND c.contype = 'c' AND c.convalidated
      AND pg_get_expr(c.conbin,c.conrelid) = '((status = ''PENDING''::text) = (current_step_order IS NOT NULL))'
  ) OR NOT EXISTS (
    SELECT FROM pg_trigger WHERE tgrelid = requests AND tgname = 'tg_po_request_cursor'
      AND tgenabled IN ('O','A') AND tgtype = 23 AND tgfoid = 'po_request_check_cursor()'::regprocedure
  ) THEN
    RAISE EXCEPTION 'missing or unguarded approval cursor';
  END IF;
  FOREACH evidence IN ARRAY ARRAY['${AWARD_TABLES.join("'::regclass, '")}'::regclass] LOOP
    -- 58 = BEFORE UPDATE OR DELETE OR TRUNCATE, statement-level.
    IF NOT EXISTS (
      SELECT FROM pg_trigger WHERE tgrelid = evidence AND tgname = 'tg_po_evidence_preserve'
        AND tgenabled IN ('O','A') AND tgtype = 58 AND tgfoid = 'po_request_preserve_history()'::regprocedure
    ) THEN RAISE EXCEPTION 'missing immutable order evidence on %', evidence;
    END IF;
  END LOOP;
  -- The bootstrap's default DML grants apply only in public. In the scratch
  -- schema check the ceiling, including PUBLIC, grant options and column ACLs.
  FOREACH requests IN ARRAY ARRAY['purchase_order_approval_request'::regclass,
    '${AWARD_TABLES.join("'::regclass, '")}'::regclass] LOOP
    IF has_table_privilege('rasta_procurement', requests, 'TRUNCATE, REFERENCES, TRIGGER')
    OR EXISTS (
      SELECT FROM pg_class t, LATERAL aclexplode(t.relacl) acl
      WHERE t.oid = requests AND acl.grantee <> t.relowner
        AND (acl.grantee <> 'rasta_procurement'::regrole OR acl.is_grantable
             OR lower(acl.privilege_type) NOT IN ('${PROCUREMENT_DML.join("', '")}'))
    ) OR EXISTS (
      SELECT FROM pg_attribute WHERE attrelid = requests AND attacl IS NOT NULL
    ) THEN
      RAISE EXCEPTION 'excessive approval request privileges';
    END IF;
  END LOOP;
END`;

/**
 * What each service's schema must contain after `up`, and must not contain
 * after `down`.
 *
 * Named objects rather than "some tables exist", because the objects listed
 * here are the ones that carry the invariants: an immutability trigger that
 * the down script drops but the forward migration forgets to recreate would
 * leave a ledger that is append-only in name only.
 *
 * `upProbe` is an optional PL/pgSQL block run inside a rolled-back transaction
 * after both forward deployments.
 * `migrationContracts` maps migration names to static checks of both SQL files
 * run by the repository tests before a database is needed.
 * `dataRollback` is optional and describes a rollback that has to be tested
 * against **rows**, not just against an empty schema.
 */
export const EXPECTED = {
  /**
   * audit-service, registered here the moment it had a real migration to
   * verify and not before.
   *
   * PR #38 deliberately left it out: `verify-migration-reversible.mjs` refuses
   * a service with no `EXPECTED` entry, and the only ways to make it pass then
   * were an empty entry that succeeds vacuously or a fabricated migration.
   * This is the entry that debt was waiting for.
   *
   * The tables list names every partition, not just the parent. `DROP TABLE
   * audit_event` would take all nineteen with it, so a down script that
   * dropped only the parent would still pass a parent-only check while leaving
   * nothing behind to notice — and, more to the point, a *forward* migration
   * that quietly stopped creating `audit_event_2028_02` would go unseen. The
   * eighteen months plus DEFAULT are the capacity claim ADR-053 § 11 makes, so
   * they are the thing asserted.
   *
   * The triggers list carries both halves of the append-only control, and the
   * second one is not redundant. PostgreSQL clones a row-level BEFORE UPDATE
   * OR DELETE trigger to every partition but does **not** clone a
   * statement-level BEFORE TRUNCATE trigger, so `audit_event_append_only`
   * alone leaves `TRUNCATE audit_event_2026_09` working. Both names must
   * survive a down/up cycle or the store is append-only in name only.
   *
   * The constraints are the ones that make a row evidence rather than a shape:
   * a blank source event id is not an idempotency key, a blank correlation id
   * joins to nothing, and `audit_event_changes_is_array` is what stops a
   * future writer putting a raw object where ADR-053 § 5 requires a bounded
   * array of redacted deltas.
   *
   * AUD-003 adds the chain head, and with it the two object kinds this list
   * could not express before. `audit_event_chain_idx` is the order the
   * verification walk reads in: without it the walk still returns the right
   * answer and does so by sequential scan over a month's partition, which is a
   * regression nothing else here would notice. `audit_chain_scope` is the
   * discriminator that keeps the platform chain from colliding with a tenant's;
   * a down script that dropped its table but left the type behind would leave
   * the second `up` to fail on a name that already exists.
   */
  audit: {
    // D-045: rasta_audit_migrator owns database rasta_audit, and the runtime
    // role lost CREATE on it — the scratch schema is the migrator's to create.
    connectAs: 'migrator',
    tables: [
      'audit_event',
      'audit_event_2026_09',
      'audit_event_2026_10',
      'audit_event_2026_11',
      'audit_event_2026_12',
      'audit_event_2027_01',
      'audit_event_2027_02',
      'audit_event_2027_03',
      'audit_event_2027_04',
      'audit_event_2027_05',
      'audit_event_2027_06',
      'audit_event_2027_07',
      'audit_event_2027_08',
      'audit_event_2027_09',
      'audit_event_2027_10',
      'audit_event_2027_11',
      'audit_event_2027_12',
      'audit_event_2028_01',
      'audit_event_2028_02',
      'audit_event_default',
      'processed_event',
      'organization_ref',
      // AUD-003. The chain's tip, and the one object in this service the
      // runtime role may UPDATE.
      'audit_chain_head',
      // 20261001110000_tender_evidence: the externally held receipt chain and the
      // record of who read which bid.
      'tender_receipt_link',
      'bid_access_evidence',
      // 20261001130000_tender_receipt_pending: receipts held until their predecessor arrives.
      'tender_receipt_pending',
      // 20261102100000_rfq_evidence (COM-007 PR 7): the quotation-receipt chain and its work queue.
      'rfq_receipt_link',
      'rfq_receipt_pending',
      // 20261003120000_payment_reconciliation_evidence (D-046): who proposed and
      // approved a payment-reconciliation resolution, on which evidence.
      'payment_reconciliation_evidence',
    ],
    triggers: [
      'tg_tender_receipt_link_append_only',
      'tg_tender_receipt_link_no_truncate',
      'tg_bid_access_evidence_append_only',
      'tg_bid_access_evidence_no_truncate',
      'tg_rfq_receipt_link_append_only',
      'tg_rfq_receipt_link_no_truncate',
      // One identity across the placed and the held state (20261102100000_rfq_evidence).
      'tg_rfq_receipt_link_identity',
      'tg_rfq_receipt_pending_identity',
      'audit_event_append_only',
      'audit_event_append_only_truncate',
      // AUD-003, and the same asymmetry as above: the row-level trigger is what
      // refuses a rewind, a re-key and a multi-record advance, and it never
      // sees a TRUNCATE. Both names or the head is forward-only in name only.
      'audit_chain_head_forward_only',
      'audit_chain_head_no_truncate',
      'tg_payment_reconciliation_evidence_append_only',
      'tg_payment_reconciliation_evidence_no_truncate',
    ],
    indexes: [
      // Verification walks one chain in `sequence_no` order within a partition.
      'audit_event_chain_idx',
      // "Which chains does this month hold" — the parent index, not a clone.
      'audit_chain_head_month_idx',
      // AUD-003's correction half: the access path for `correctedBy`. Every
      // read publishes both directions of a correction link, and the reverse
      // direction is "which later rows name this one" — an index probe per
      // partition with this, a scan of every partition since the target
      // without it. It is listed for a second reason too: its migration adds
      // one index and nothing else, so an inventory that does not name it
      // makes that whole migration invisible to the up → down → up proof.
      'audit_event_correction_idx',
      // A receipt is one link and a link has one successor: the fork refusal is an index.
      'ux_tender_receipt_link_receipt',
      'ux_tender_receipt_link_previous',
      'ux_tender_receipt_link_event',
      'ix_bid_access_evidence_tender',
      'ux_tender_receipt_pending_previous',
      'ux_tender_receipt_pending_receipt',
      'ix_tender_receipt_pending_held',
      'ux_rfq_receipt_link_receipt',
      'ux_rfq_receipt_link_previous',
      'ux_rfq_receipt_link_event',
      'ux_rfq_receipt_pending_previous',
      'ux_rfq_receipt_pending_receipt',
      'ix_rfq_receipt_pending_held',
      'ux_payment_reconciliation_evidence_audit_event',
      'ix_payment_reconciliation_evidence_intent',
    ],
    types: ['audit_chain_scope'],
    // The two trigger functions, named separately from the triggers that call
    // them. A `DROP TRIGGER` without the matching `DROP FUNCTION` leaves a
    // `refuse_*()` behind that the second `up` then fails to `CREATE`, and a
    // `DROP FUNCTION` the forward migration forgets to restore leaves a trigger
    // definition pointing at nothing -- which PostgreSQL refuses to create, so
    // the rollback and the re-apply are the only place either shows up.
    functions: [
      'refuse_mutation',
      'refuse_chain_head_regression',
      'tender_evidence_append_only',
      'rfq_evidence_append_only',
      'rfq_receipt_identity_guard',
      'payment_reconciliation_evidence_append_only',
    ],
    constraints: [
      'audit_event_source_event_id_not_blank',
      'audit_event_source_topic_not_blank',
      'audit_event_correlation_id_not_blank',
      'audit_event_occurrence_count_positive',
      'audit_event_changes_is_array',
      // AUD-002. The hierarchy projection is what `UNION_ADMIN` scoping is
      // decided from, so its integrity rules are listed for the same reason the
      // evidence table's are: a rollback that dropped them while the forward
      // migration forgot to restore them would leave a projection that can hold
      // a self-parented row -- a cycle the subtree walk would meet -- and a
      // PROJECTED row with no observation behind it, which accepts every stale
      // event that arrives after it.
      'organization_ref_parent_not_self',
      'organization_ref_projected_has_observation',
      'organization_ref_parent_not_blank',
      // AUD-003. Each of these is a rule that stops the head from describing a
      // chain nothing could produce, and each is invisible to a table-only
      // check: the scope shape is what makes "one head per tenant-or-platform
      // month" structural rather than conventional; the state rule refuses a
      // head that claims a length but names no record, which the next writer
      // would read as an empty chain and silently restart; the two segment
      // rules stop the recorded boundary between pre-chain legacy and removed
      // links from being placed after the record it opens; and the digest
      // length rule stops a short hash from being stored as if it were SHA-256.
      'audit_chain_head_scope_shape',
      'audit_chain_head_month_is_first_day',
      'audit_chain_head_state',
      'audit_chain_head_segment_start_ordered',
      'audit_chain_head_single_record_segment',
      'audit_chain_head_hash_is_sha256',
      'ck_tender_receipt_link_shape',
      'ck_bid_access_evidence_shape',
      'ck_bid_access_evidence_refusal_code',
      'ck_tender_receipt_pending_shape',
      'ck_rfq_receipt_link_shape',
      'ck_rfq_receipt_pending_shape',
      // D-046: the version, the allow-listed values and which fields each event carries.
      'ck_payment_reconciliation_evidence_version',
      'ck_payment_reconciliation_evidence_values',
      'ck_payment_reconciliation_evidence_shape',
    ],
  },
  /**
   * notification-service, registered the moment it had a real migration to
   * verify and not before (ADR-053 plan, Step Zero: a vacuous entry is worse
   * than none).
   *
   * The constraints listed are ADR-054 § 4's delivery invariants made
   * structural, plus the two the semantic dedupe and the claim worker rest on.
   * `ck_delivery_suppressed_shape` is what makes "suppression is a decision,
   * not a failure" true of the row; `ux_delivery_intent_user_channel` is
   * invariant 6, the last line against a replayed consumer; and
   * `ck_in_app_action_path_relative` is the open-redirect refusal ADR § 10
   * wants at the database, not only in a DTO. A down script that dropped any
   * of them while the forward migration forgot to restore it would leave a
   * delivery table that enforces nothing while looking untouched.
   *
   * `notification_dedupe_intent_id_fkey` is listed by name for a reason the
   * others are not: it is the one foreign key hand-written after Prisma's
   * block, because it must be DEFERRABLE INITIALLY DEFERRED for the consumer's
   * single-statement dedupe decision to precede the intent row. A forward
   * migration that recreated it as an immediate constraint would pass a
   * table-only check and break every ingest.
   *
   * The trigger and its function are named separately, for the same reason
   * audit's are: a `DROP TRIGGER` without the matching `DROP FUNCTION` leaves a
   * `refuse_attempt_update()` behind that the second `up` then fails to CREATE.
   */
  notification: {
    // D-045: the runtime role owns nothing and cannot create the scratch schema
    // or database; the migrator owns rasta_notification.
    connectAs: 'migrator',
    tables: [
      'processed_event',
      'notification_intent',
      'notification_dedupe',
      'recipient_resolution',
      'notification_delivery',
      'delivery_attempt',
      'in_app_notification',
      // NTF-003.
      'notification_preference',
      // NTF-004. The templates the email channel renders from, their immutable
      // published versions, and the quiet window a delivery defers into.
      'notification_template',
      'notification_template_version',
      'notification_quiet_hours',
      // The outbox arrived with NTF-002's audit events. Before them this
      // service consumed and never produced, so it had none — which is the
      // deviation ADR-054 § 3 recorded against AGENTS.md S-06. Listed here so
      // a down script that forgot to drop them, or a forward migration that
      // forgot to recreate them, fails the round trip rather than a review.
      'outbox_message',
      'outbox_stream_sequence',
    ],
    // NTF-002 adds the second pair: read state is write-once. The trigger and
    // its function are named separately for the same reason as the first pair.
    triggers: [
      'delivery_attempt_append_only',
      'in_app_notification_state_write_once',
      // NTF-004. A published template version is immutable; editing means
      // publishing a new version, because a delivery cites `(key, version)`.
      'trg_template_version_immutable',
    ],
    functions: [
      'refuse_attempt_update',
      'refuse_in_app_state_regression',
      'notification_template_version_immutable',
    ],
    indexes: [
      'ix_intent_claimable',
      'ix_in_app_unread',
      'ux_delivery_intent_user_channel',
      // NTF-003. The partial unique index is the half of the uniqueness rule
      // the composite one cannot express, because PostgreSQL treats NULLs as
      // distinct: without it two GLOBAL rows for one channel are both legal and
      // the winning layer depends on row order.
      'ux_preference_global_channel',
      // NTF-004. The predicate the mail worker claims on. Without it the
      // sweep is a sequential scan of every delivery this service has ever
      // written, most of which are in-app rows it will never send.
      'ix_delivery_sendable',
    ],
    types: [
      'preference_scope',
      'notification_severity',
      'notification_classification',
      'intent_status',
      'resolution_source',
      'notification_channel',
      'delivery_status',
      'attempt_outcome',
    ],
    // NTF-004 widened `notification_channel` with `EMAIL`, and the down script
    // has to rebuild the type to take it away again. A type-name check cannot
    // see that; this can.
    enumValues: [['notification_channel', 'EMAIL']],
    constraints: [
      'notification_dedupe_intent_id_fkey',
      'ck_intent_terminal_reason',
      'ck_intent_dispatched_is_resolved',
      'ck_intent_claim_triple',
      'ck_intent_claim_only_when_pending',
      'ck_intent_attempts_nonneg',
      'ck_intent_dedupe_key_is_sha256',
      'ck_dedupe_seen_count_positive',
      'ck_dedupe_window_ordered',
      'ck_delivery_suppressed_shape',
      'ck_delivery_sent_has_timestamp',
      'ck_delivery_dead_exhausted',
      'ck_delivery_attempts_bounded',
      'ck_delivery_next_attempt_only_when_open',
      'ck_attempt_no_positive',
      'ck_attempt_ordered',
      'ck_attempt_error_class_shape',
      'ck_in_app_dismiss_implies_read',
      'ck_in_app_action_path_relative',
      'ck_in_app_text_not_blank',
      'ck_in_app_expires_after_created',
      // NTF-003. `ck_preference_scope_key_shape` is what keeps a GLOBAL row
      // from carrying a key, or a RULE row from lacking one — either of which
      // would sit in the unique index under a shape the ladder never looks for.
      'ck_preference_scope_key_shape',
      // The outbox's own invariants, listed for the same reason supplier's are:
      // this is the gate that verifies them. `verify-outbox-claim-migration.mjs`
      // addresses migrations by name and this service's outbox arrived in one of
      // its own (`20260919060000_notification_outbox`), so that verifier defers
      // here — and a claim triple or a published-row rule that a down script
      // dropped and a forward migration forgot would otherwise be invisible.
      'ck_outbox_claim_triple',
      'ck_outbox_claim_count_nonneg',
      'ck_outbox_attempts_nonneg',
      'ck_outbox_published_is_clean',
      'ck_outbox_next_attempt_requires_failure',
    ],
  },
  economic: {
    upProbe: PURCHASE_RESERVATION_PROBE,
    // D-045: the runtime role owns nothing and cannot create the scratch schema
    // or database; the migrator owns rasta_economic.
    connectAs: 'migrator',
    // `CREATE EXTENSION IF NOT EXISTS btree_gist` for the commission rules'
    // no-overlap exclusions (docs/23 D-057); its down script leaves it, as
    // organization-service's does, because the bootstrap installs it too.
    keptExtensions: {
      '20261016120000_commission_business_lines': ['btree_gist'],
    },
    tables: [
      'wallet',
      'ledger_account',
      'journal',
      'ledger_entry',
      'transaction',
      'settlement',
      'payment_reconciliation_task',
      'payment_reconciliation_resolution',
      'payment_reconciliation_requeue',
      'payment_refund_decline',
      'reward_source_evaluation',
      'reward_purchase_reservation_detail',
      'reward_purchase_reservation_compensation_detail',
      // What the provider answered, and how each task was decided (#1017 r3).
      'payment_provider_outcome',
      'payment_reconciliation_decision',
      // The instant line rules began to price (docs/23 D-057).
      'commission_pricing_cutover',
      // The instant each rule change was decided at, which no session sets (#1016 r1 F1).
      'commission_rule_scope_decision',
      // The participation rule's versions (ADR-047, docs/24 Q-139).
      'participation_rule',
      // The levels-and-badges versions (COM-012, docs/24 Q-140).
      'recognition_rule',
      // A source key taken off a transaction, kept with its decision (#334 r3).
      'transaction_source_quarantine',
      // What 20261103121000 found and did about legacy settlement authority (D-083).
      'settlement_authority_reconciliation',
      // A correction case on a settlement (RLG-002-1, docs/24 Q-76).
      'settlement_reversal',
      // What 20261105120000 found on rows from before it could prove them (FU-097).
      'settlement_creation_quarantine',
      // What 20261105120000 found standing on a decision read from another's hold (#762 r2, F2).
      'transaction_hold_reconciliation',
      // Who decided a row of it, and why (FU-138).
      'transaction_hold_decision',
    ],
    triggers: [
      'tg_purchase_reward_detail_immutable',
      'tg_purchase_compensation_immutable',
      'trg_ledger_entry_immutable',
      'trg_journal_immutable',
      'trg_journal_balanced',
      // The operator path's history (ADR-064 § 6): never deleted, decided once.
      'trg_payment_resolution_append_only',
      'trg_payment_requeue_append_only',
      // A posted commission is corrected by a reversal entry, never edited (ADR-045 § 3).
      'trg_commission_append_only',
      // What was in force at an instant stays what it was (docs/23 D-057).
      'trg_commission_rule_effective_dated',
      'trg_commission_pricing_cutover_fixed',
      'trg_transaction_pricing_fixed',
      // A statement's obligation is never changed nor deleted (ADR-068 § 6).
      'trg_transaction_statement_obligation_fixed',
      // A participation rule version is never edited: the next one replaces it.
      'trg_participation_rule_append_only',
      'trg_participation_rule_no_truncate',
      // Nor is a levels-and-badges version.
      'trg_recognition_rule_append_only',
      'trg_recognition_rule_no_truncate',
      // A quarantined source key is never changed nor deleted.
      'trg_transaction_source_quarantine_append_only',
      'trg_transaction_source_quarantine_no_truncate',
      // A resolved dispute goes back to where its settlement authority stands (D-083).
      'trg_transaction_dispute_resolution',
      // Escrowed money settles only on a recorded authorisation (D-083, #623 r1 F1).
      'trg_transaction_settlement_authority',
      'trg_wallet_hold_release_settlement_authority',
      'trg_settlement_authority_reconciliation_frozen',
      'trg_settlement_authority_reconciliation_no_truncate',
      // The case's transitions and cap; never removed; the transaction and the
      // journal each follow the money.
      'trg_settlement_reversal_guard',
      'trg_settlement_reversal_no_delete',
      'trg_settlement_reversal_no_truncate',
      'trg_settlement_reversal_status_moved',
      'trg_transaction_reversal_status',
      'trg_journal_settlement_reversal_owned',
      'trg_journal_settlement_reversal_final',
      'trg_ledger_entry_settlement_reversal_closed',
      'trg_settlement_append_only',
      'trg_settlement_no_truncate',
      'trg_ledger_account_identity_fixed',
      // A settlement proves it happened when it is written (FU-097).
      'trg_settlement_creation_quarantine_frozen',
      'trg_settlement_creation_quarantine_no_truncate',
      'trg_settlement_reversal_not_quarantined',
      'trg_settlement_creation_proven',
      'trg_commission_creation_proven',
      'trg_commission_no_truncate',
      'trg_transaction_settled_proven',
      'trg_transaction_terms_fixed',
      'trg_transaction_status_edges',
      'trg_transaction_no_truncate',
      'trg_wallet_hold_no_truncate',
      'trg_wallet_hold_reference_bound',
      'trg_wallet_owner_fixed',
      'trg_transaction_id_unclaimed',
      'trg_transaction_hold_reconciliation_frozen',
      'trg_transaction_hold_reconciliation_no_truncate',
      'trg_transaction_hold_decision_guard',
      'trg_transaction_hold_decision_no_truncate',
      // Money moves only against a funded hold of its own (FU-163, FU-164).
      'trg_transaction_held_at',
      'trg_wallet_hold_resolved_only_funded',
      'trg_wallet_hold_inserted_only_funded',
      'trg_wallet_hold_terms_fixed',
      // A hold is funded at commit, by the payer's own money (FU-182).
      'trg_wallet_hold_funded_at_commit',
      'trg_ledger_entry_hold_journal_closed',
      'trg_journal_hold_funding_final',
      // A wallet or escrow account never sums below zero at commit (FU-228).
      'trg_ledger_entry_wallet_covered',
      // ...checked in account id order, once per account (FU-268).
      'trg_ledger_entry_wallet_debits_noted',
      // A commission scope decision is the database's, and kept; rules are never truncated
      // (#1016 r1 F1).
      'trg_commission_rule_scope_decided',
      'trg_commission_rule_scope_decision_kept',
      'trg_commission_rule_history_kept',
      // A payment intent's terms never change once written; it is never erased (FU-230).
      'trg_payment_intent_terms_fixed',
      'trg_payment_intent_no_truncate',
      // ...its lifecycle moves only on the service's evidence (#1017 r1 F1), which is kept for good
      // and finishes a task only through its decision (#1017 r3).
      'trg_payment_intent_evidenced',
      'trg_payment_provider_outcome_kept',
      'trg_payment_provider_outcome_no_truncate',
      'trg_payment_reconciliation_decision_kept',
      'trg_payment_reconciliation_decision_no_truncate',
      'trg_payment_reconciliation_task_decided',
    ],
    // ADR-045: the business line a commission is charged under, and what the step decided.
    types: [
      'BusinessLine',
      'CommissionOutcome',
      'SettlementReversalSource',
      'SettlementReversalStatus',
    ],
    // Added by 20261104120000; its down script rebuilds both types to take them away.
    enumValues: [
      ['TransactionStatus', 'PARTIALLY_REVERSED'],
      ['TransactionStatus', 'REVERSED'],
      ['JournalType', 'SETTLEMENT_REVERSAL'],
    ],
    functions: [
      'preserve_purchase_reward_detail',
      'reject_commission_mutation',
      'commission_rule_effective_dated',
      // One scope's rule changes and the pricings that read them take turns (D-057).
      'commission_rule_scope_key',
      'commission_rule_scope_change',
      'commission_pricing_scope_lock',
      'reject_commission_pricing_cutover_mutation',
      'reject_transaction_repricing',
      'reject_statement_obligation_change',
      'reject_participation_rule_mutation',
      'reject_recognition_rule_mutation',
      'reject_transaction_source_quarantine_mutation',
      // The correction 20261017130000's preflight names (an operator's tool).
      'quarantine_transaction_source',
      'enforce_transaction_dispute_resolution',
      'enforce_transaction_settlement_authority',
      'enforce_hold_release_settlement_authority',
      'reject_settlement_authority_reconciliation_change',
      'enforce_settlement_reversal_change',
      'reject_settlement_reversal_removal',
      'assert_settlement_reversal_status_moved',
      'enforce_transaction_reversal_status',
      'assert_settlement_reversal_journal_owned',
      'reject_settlement_reversal_journal_leg',
      'reject_settlement_reversal_journal_undo',
      'reject_settlement_mutation',
      'reject_ledger_account_identity_change',
      'assert_settlement_creation_proven',
      'reject_settlement_creation_quarantine_change',
      'reject_settlement_reversal_of_quarantined',
      'reject_commission_truncate',
      'reject_transaction_terms_change',
      'enforce_transaction_settlement_edges',
      'transaction_holds',
      'wallet_hold_funded',
      'stamp_transaction_held_at',
      'enforce_wallet_hold_resolved_only_funded',
      'enforce_wallet_hold_terms_fixed',
      'assert_wallet_hold_funded_at_commit',
      'reject_hold_journal_leg',
      'reject_hold_journal_reversal',
      'assert_wallet_account_covered',
      // FU-268: the lock-then-read gate, and the wallet check's lock order and once-per-account.
      'read_committed_xact_lock',
      'read_committed_xact_lock_shared',
      'note_wallet_account_debits',
      'wallet_account_debited_later',
      'commission_rule_scope_decided',
      'reject_payment_intent_rewrite',
      'assert_payment_intent_evidenced',
      'record_payment_provider_outcome',
      'finish_payment_reconciliation_task',
      'guard_payment_reconciliation_task',
      'reject_obligation_record_truncate',
      'enforce_wallet_hold_reference',
      'reject_wallet_owner_change',
      'enforce_transaction_id_unclaimed',
      'reject_transaction_hold_reconciliation_change',
    ],
    // The queue's: a finished task names its resolution and holds no lease.
    constraints: [
      'ck_wallet_balances',
      // A rule names a line or a type; an outcome never contradicts its rule (ADR-045 § 2).
      'ck_commission_rule_scope',
      'ck_commission_outcome',
      // Two active rules of one scope never overlap in time (docs/23 D-057).
      'ex_commission_rule_type_only_no_overlap',
      'ex_commission_rule_line_no_overlap',
      'ex_commission_rule_line_type_no_overlap',
      'ck_commission_rule_organization_not_blank',
      // An obligation's recorded pricing names a rule exactly when one applied.
      'ck_transaction_pricing',
      'transaction_pricing_rule_id_fkey',
      // Only economic-service records MAINTENANCE_REQUEST / PAYMENT_INTENT rows (recorded-sources.ts).
      'ck_transaction_recorded_source',
      // ORDER is recorded by a service over the API, never by a person (recorded-sources.ts).
      'ck_transaction_order_source',
      'ck_transaction_source_quarantine_decision',
      'ck_settlement_authority_reconciliation_outcome',
      'ck_settlement_reversal_id',
      'ck_settlement_reversal_source_reference',
      'ck_settlement_reversal_amounts',
      'ck_settlement_reversal_proposal',
      'ck_settlement_reversal_approval',
      'ck_settlement_reversal_rejection',
      'ck_settlement_reversal_text',
      'ck_settlement_reversal_four_eyes',
      'ck_transaction_reversed_settled',
      'settlement_reversal_transaction_id_fkey',
      'settlement_reversal_settlement_id_fkey',
      'settlement_reversal_journal_id_fkey',
      'ck_settlement_creation_quarantine_source',
      'ck_settlement_creation_quarantine_reason',
      'ck_transaction_hold_reconciliation_outcome',
      'transaction_hold_reconciliation_transaction_id_fkey',
      'settlement_journal_id_fkey',
      'commission_journal_id_fkey',
      'ck_commission_pricing_cutover_single',
      'ck_payment_reconciliation_done_complete',
      'ck_payment_reconciliation_lease_pair',
      // Separation of duties on an operator resolution (ADR-064 § 6).
      'ck_payment_resolution_four_eyes',
      // The creator's stable identity: both or neither (ADR-064 § 6).
      'ck_payment_intent_creator_identity',
      // Only the STATEMENT_APPROVED consumer records a statement's obligation (ADR-068 § 6).
      'ck_transaction_statement_obligation',
      'fk_purchase_detail_evaluation',
      'ck_purchase_detail_event',
      'ck_purchase_detail_rule',
      'ck_purchase_detail_points',
      'ck_purchase_detail_period',
      'pk_purchase_compensation',
      'fk_purchase_compensation_reservation',
      'ck_purchase_compensation_points',
      // A participation subject is a person with an instant; versions are numbered once.
      'ck_reward_source_evaluation_subject',
      'ck_participation_rule_contributions',
      'ux_participation_rule_version',
      // A version's basis is one of two, it recognises something, and is numbered once.
      'ck_recognition_rule_basis',
      'ck_recognition_rule_terms',
      'ux_recognition_rule_version',
    ],
    // One obligation per business fact per payer. A down script that dropped
    // it without the forward migration restoring it would bring back the
    // double-settlement race it closes, silently.
    indexes: [
      'ux_purchase_reservation_award',
      'ux_transaction_source_fact',
      'ux_payment_reconciliation_open',
      'ux_payment_resolution_pending',
      // The operator view's tenant-leading access path (#218 r1).
      'ix_payment_resolution_org_intent',
      // A person's verified facts in one organization: the breakdown's access path.
      'ix_reward_source_evaluation_subject',
      // A quarantined key, per tenant, as the row carried it (#334 r3).
      'ix_transaction_source_quarantine_key',
      'ux_settlement_reversal_source',
      'ux_settlement_reversal_journal',
      'ix_settlement_reversal_org_status',
      'ix_settlement_reversal_transaction',
    ],
    dataRollback: ECONOMIC_DATA_ROLLBACK,
  },
  /**
   * The constraints listed are the ones carrying a financial invariant, not a
   * sample: `ck_order_settled_after_receipt` is what makes "no settlement
   * without a recorded confirmation" true of the *row* as well as of the state
   * machine, and a down script that dropped it without the forward migration
   * restoring it would leave an order table that enforces nothing.
   */
  marketplace: {
    // D-045: the runtime role owns nothing and cannot create the scratch schema
    // or database; the migrator owns rasta_marketplace.
    connectAs: 'migrator',
    /**
     * The init migration runs `CREATE EXTENSION IF NOT EXISTS pg_trgm` and its
     * down script deliberately leaves it: the bootstrap installs pg_trgm into
     * template1 for every database, so dropping it could remove an extension
     * the migration did not add (its header explains). Leaving it installed is
     * the one extension difference this rollback may make.
     */
    keptExtensions: {
      '20260829185748_init_marketplace': ['pg_trgm'],
    },
    /**
     * The one documented exception to "down.sql is the exact inverse".
     *
     * `20260830103500_cancel_before_hold/down.sql` restores the narrower
     * `ck_order_held_has_transaction` as `NOT VALID`, on purpose: by the time
     * anyone rolls it back the table may hold cancelled-before-hold orders only
     * the widened rule allowed, and validating would abort the rollback or
     * force someone to delete or falsify real orders (its header explains).
     * Same predicate, enforced on every write; only the retroactive claim
     * differs. Exactly this difference is allowed — nothing else, and if it
     * ever stops occurring the allowance itself fails.
     */
    inexactInverse: {
      '20260830103500_cancel_before_hold': {
        missing: [
          `constraint order.ck_order_held_has_transaction CHECK (((status = ANY (ARRAY['PENDING'::"OrderStatus", 'FAILED'::"OrderStatus"])) OR (economic_transaction_id IS NOT NULL))) deferrable=false/false valid=true`,
        ],
        unexpected: [
          `constraint order.ck_order_held_has_transaction CHECK (((status = ANY (ARRAY['PENDING'::"OrderStatus", 'FAILED'::"OrderStatus"])) OR (economic_transaction_id IS NOT NULL))) NOT VALID deferrable=false/false valid=false`,
        ],
      },
    },
    tables: [
      'product',
      'offer',
      'order',
      'order_line',
      'fulfillment',
      'order_status_history',
      // 20261015120000_saga_step (D-053): replay records of saga activities.
      'saga_step',
      // 20261105130000_saga_unconfirmed_call (FU-104): the record of unconfirmed economic calls.
      'saga_unconfirmed_call',
      // 20261106120000_saga_monitor_clock (#792 r1 F2): the forward-only reference of the money gauges.
      'saga_monitor_clock',
      // 20261016100000_return_request (RUN-005, ADR-048): the return request, its lines, its history.
      'return_request',
      'return_line',
      'return_status_history',
      // 20261017160000_return_dispatch_reservation (Q-133 (9)(a)): a reconciliation's release.
      'return_dispatch_release',
      // 20261107130000_order_hold_deadline_backfill (FU-234): the backfill's append-only record.
      'order_hold_deadline_backfill',
      'order_hold_deadline_revocation',
    ],
    triggers: [
      'tg_return_request_guard',
      'tg_return_request_no_truncate',
      'tg_return_request_history_check',
      'tg_return_line_guard',
      'tg_return_line_no_truncate',
      'tg_return_status_history_guard',
      'tg_return_status_history_no_truncate',
      'tg_return_dispatch_release_guard',
      'tg_return_dispatch_release_no_truncate',
      // 20261103130000_order_dispute_origin (D-083): where a dispute found its order.
      'trg_order_dispute_origin',
      'tg_order_hold_deadline_backfill_guard',
      'tg_order_hold_deadline_backfill_no_truncate',
      'tg_order_hold_deadline_revocation_guard',
      'tg_order_hold_deadline_revocation_no_truncate',
      // 20261108120200_order_line_price_immutable (D-156): an order's money is sealed at placement.
      'tg_order_lines_seal',
      'tg_order_line_admission',
      'tg_order_financial_guard',
      'tg_order_line_price_guard',
      'tg_order_line_no_truncate',
      'tg_offer_price_history_guard',
      'tg_offer_price_history_no_truncate',
    ],
    functions: [
      'assign_order_dispute_origin',
      'return_request_guard',
      'return_request_history_check',
      'return_line_guard',
      'return_status_history_guard',
      'return_dispatch_release_guard',
      'order_hold_deadline_audit_guard',
      'order_lines_seal',
      'order_line_admission',
      'order_financial_guard',
      'order_line_price_guard',
      'offer_price_history_guard',
    ],
    constraints: [
      'ck_review_quality_rating',
      'ck_return_request_status',
      'ck_return_request_status_coherent',
      'ck_return_request_version_matches_status',
      'ck_return_request_parties',
      'ck_return_line_quantity_positive',
      'ck_return_history_status',
      // 20261016140000_return_request_physical (RUN-005 PR 3): which shipment, and its report.
      'ck_return_request_shipment_id',
      'ck_return_request_report_document_id',
      // 20261017160000_return_dispatch_reservation (Codex r1 on #336, F2): the reservation's columns.
      'ck_return_request_dispatch_reservation',
      'ck_return_dispatch_release_ids',
      'ck_return_dispatch_release_actors',
      'fk_return_dispatch_release_request',
      'ck_saga_step_key_not_blank',
      'ck_saga_unconfirmed_call_not_blank',
      'ck_saga_unconfirmed_call_command_whole',
      'ck_saga_monitor_clock_single_row',
      'ck_order_settled_after_receipt',
      'ck_order_completed_has_settlement',
      'ck_order_line_total_consistent',
      'ck_offer_available_non_negative',
      // Added by 20260917192908_supplier_performance_signals (ADR-052 § 1-b,
      // 1-c). Each keeps a structured attribution from ever being silently
      // absent once the row reaches the state that requires one — the same
      // shape as the constraints above, for a fact this step introduces
      // rather than one the init migration already carried.
      'ck_order_cancelled_has_cause',
      'ck_dispute_resolved_has_responsibility',
      // 20261103130000_order_dispute_origin (D-083): the dispute's origin, and no
      // RECEIPT_CONFIRMED without the buyer's recorded receipt.
      'ck_order_dispute_raised_from',
      'ck_order_receipt_confirmed_has_evidence',
      'ck_order_hold_deadline_backfill_actor',
      'ck_order_hold_deadline_revocation_actor',
      'fk_order_hold_deadline_backfill_tenant',
      'fk_order_hold_deadline_revocation_assignment',
      // 20261108120100_order_line_price_history_fk (D-156): a line's price is a published one.
      'fk_order_line_price_history',
    ],
    // Added by 20260929120100_order_idempotency_key_unique (review of #141):
    // one Idempotency-Key places at most one order per organization, even
    // after its idempotency record is gone.
    indexes: [
      'uq_order_org_idempotency_key',
      'ux_return_request_org_id',
      'ux_return_request_command',
      'ux_return_history_command',
      'ux_return_history_version',
      'ux_return_line_order_line',
      'ux_return_request_shipment',
      'ux_return_dispatch_release_reservation',
      'ux_return_dispatch_release_command',
      'ix_return_dispatch_release_request',
      'uq_offer_price_history_price',
    ],
    types: ['ResponsibilityAttribution'],
    dataRollback: MARKETPLACE_DATA_ROLLBACK,
  },
  /**
   * The constraints listed carry the claims a reader would otherwise have to
   * take on trust.
   *
   * `ck_document_scan_attributable` is what makes "we know which engine said
   * this" true of the row: any state but `PENDING` must name an engine and a
   * time. `ck_document_signature_only_when_infected` stops a clean document
   * from carrying a signature a consumer would act on.
   * `ck_document_deleted_has_actor` is the tombstone rule — a deletion with no
   * actor, time or reason is not an audit record. A down script that dropped
   * any of them without the forward migration restoring it would leave a
   * document table that enforces nothing while looking untouched.
   */
  document: {
    // D-045: the runtime role owns nothing and cannot create the scratch schema
    // or database; the migrator owns rasta_document.
    connectAs: 'migrator',
    tables: ['upload_intent', 'document', 'access_grant', 'outbox_message'],
    triggers: [],
    constraints: [
      'ck_document_scan_attributable',
      'ck_document_signature_only_when_infected',
      'ck_document_deleted_has_actor',
      'ck_document_size_positive',
      'ck_document_owner_reference_complete',
      'ck_upload_intent_consumed_complete',
      'ck_grant_revoked_has_actor',
      // Added by 20260831180000_document_scan_lifecycle (ADR-049). The first
      // two are the quarantine policy expressed as a rule the database keeps:
      // an infection is held, and a hold belongs to an infection. The third
      // stops a FAILED scan from being undiagnosable, and the last two stop a
      // worker lease from outliving the work it claims.
      'ck_document_quarantine_complete',
      'ck_document_infected_is_quarantined',
      'ck_document_failure_reason_only_when_failed',
      'ck_document_scan_lease_complete',
      'ck_document_scan_lease_only_when_pending',
    ],
    dataRollback: DOCUMENT_DATA_ROLLBACK,
  },
  /**
   * supplier-service, and the reason it is verified **here** rather than by the
   * outbox verifiers.
   *
   * This service ships one initial migration that folds the domain schema,
   * ADR-050's durable claim and ADR-051 Phase B1 together, because it had no
   * previous deployed state to stay compatible with.
   * `verify-outbox-claim-migration.mjs` and `verify-outbox-b1-lib.test.mjs`
   * both address migrations *by name* — five separately named files — so adding
   * `supplier` to their service lists does not weaken them, it makes them throw
   * `20260902120000_outbox_durable_claim/migration.sql is missing`. They are
   * left alone deliberately, and each now carries an explicit exclusion entry
   * naming this service so the omission is a recorded decision rather than a
   * service nobody noticed was unverified.
   *
   * That means the outbox objects have to be verified somewhere, and this is
   * that somewhere: the constraint list below carries ADR-050's claim triple
   * and the published-row rule alongside the domain invariants, so a down
   * script that dropped any of them without the forward migration restoring it
   * fails here.
   *
   * The domain constraints listed are the ones carrying a claim a reader would
   * otherwise take on trust. `ck_qualification_decision_complete` is what makes
   * "a decision names its actor and its time" true of the row rather than of
   * the service that happens to write it; `ck_qualification_decided_after_submitted`
   * and `ck_suspension_reinstated_after_suspended` are what stop a decision from
   * predating the thing it decides.
   */
  supplier: {
    // The runtime role owns nothing and cannot create the scratch schema
    // (lib/supplier-privilege-split.bash); the migrator owns the database.
    connectAs: 'migrator',
    tables: [
      'supplier',
      'supplier_capability',
      'qualification',
      'qualification_evidence',
      'suspension',
      'outbox_message',
      'outbox_stream_sequence',
      'processed_event',
      // ADR-052 step 2: the platform-wide performance formula.
      'performance_formula_version',
      'performance_formula_weight',
      // ADR-052 step 3: the append-only performance-event store.
      'performance_event',
      // ADR-052 step 4: the score snapshot and its provenance.
      'performance_score_snapshot',
      'performance_score_component',
      'performance_score_source_event',
      // ADR-052 step 5: orders that concluded, for the Q-78 denominator.
      'performance_concluded_outcome',
      // ADR-052 §§8,12,15. A marker distinguishes an empty outcome set from unknown history.
      'performance_score_private_snapshot',
      'performance_score_source_outcome',
    ],
    // ADR-052 step 2. The freeze, the no-truncate pair, the deferred 100% sum
    // and the successor rule. A round trip that lost any one of them would
    // leave a formula table that accepts exactly the edit it exists to refuse.
    triggers: [
      'trg_performance_formula_version_guard',
      'trg_performance_formula_version_no_truncate',
      'trg_performance_formula_weight_guard',
      'trg_performance_formula_weight_no_truncate',
      'trg_performance_formula_weight_sum',
      'trg_performance_formula_version_sum',
      'trg_performance_formula_successor',
      // ADR-052 step 3. Both, because the row trigger never sees a TRUNCATE.
      'trg_performance_event_append_only',
      'trg_performance_event_no_truncate',
      // ADR-052 step 4. Insert-only on all three tables, the seal that keeps
      // provenance from being added after the fact, and the commit-time check
      // that the snapshot agrees with its formula version.
      'trg_performance_score_snapshot_append_only',
      'trg_performance_score_snapshot_no_truncate',
      'trg_performance_score_component_append_only',
      'trg_performance_score_component_no_truncate',
      'trg_performance_score_source_event_append_only',
      'trg_performance_score_source_event_no_truncate',
      'trg_performance_score_component_sealed',
      'trg_performance_score_source_event_sealed',
      'trg_performance_score_snapshot_consistent',
      // ADR-052 step 5. The concluded-outcome store is append-only too.
      'trg_performance_concluded_outcome_append_only',
      'trg_performance_concluded_outcome_no_truncate',
      'trg_performance_score_private_snapshot_append_only',
      'trg_performance_score_private_snapshot_no_truncate',
      'trg_performance_score_private_snapshot_sealed',
      'trg_performance_score_source_outcome_append_only',
      'trg_performance_score_source_outcome_no_truncate',
      'trg_performance_score_source_outcome_sealed',
      'trg_performance_score_private_sources',
    ],
    functions: [
      'performance_formula_version_guard',
      'performance_formula_weight_guard',
      'performance_formula_weight_sum_check',
      'performance_formula_successor_check',
      'performance_event_append_only',
      'performance_score_append_only',
      'performance_score_child_sealed',
      'performance_score_snapshot_consistent',
      'performance_concluded_outcome_append_only',
      'performance_score_private_sealed',
      'performance_score_private_sources',
    ],
    indexes: [
      'ux_performance_formula_version_number',
      // "At most one ACTIVE" is this partial index and nothing else.
      'ux_performance_formula_single_active',
      // ADR-052 rule 8: the idempotency key. Without it a redelivery is
      // counted twice and the score moves.
      'ux_performance_event_source',
      'ux_performance_event_compensation_target',
      // ADR-052 step 4: the targets of the composite foreign keys that keep a
      // snapshot's version number and cited events consistent and in-tenant.
      'ux_performance_formula_version_identity',
      'ux_performance_event_tenant_source',
      'ux_performance_score_snapshot_tenant',
      // ADR-052 step 5: rule 8 for concluded outcomes.
      'ux_performance_concluded_outcome_source',
      'ux_supplier_tenant_id',
      'ux_performance_concluded_outcome_tenant_source',
      'ux_performance_score_snapshot_supplier',
      'ux_performance_score_snapshot_replay',
      'ix_performance_score_source_outcome_source',
    ],
    types: [
      'PerformanceFormulaStatus',
      'PerformanceComponent',
      'ResponsibilityAttribution',
      'PerformanceOutcomeKind',
      'PerformanceScoreStatus',
    ],
    constraints: [
      // Domain invariants.
      'ck_supplier_display_name_not_blank',
      'ck_supplier_actor_recorded',
      'ck_supplier_capability_actor_recorded',
      'ck_qualification_decision_complete',
      'ck_qualification_decided_after_submitted',
      'ck_qualification_note_requires_decision',
      'ck_qualification_text_not_blank',
      'ck_evidence_document_id_not_blank',
      'ck_evidence_text_not_blank',
      'ck_suspension_reinstatement_complete',
      'ck_suspension_reinstated_after_suspended',
      'ck_suspension_note_requires_reinstatement',
      'ck_suspension_text_not_blank',
      // ADR-050 / ADR-051 B1, folded into the initial migration and therefore
      // out of reach of the by-name outbox verifiers.
      'ck_outbox_claim_triple',
      'ck_outbox_claim_count_nonneg',
      'ck_outbox_attempts_nonneg',
      'ck_outbox_next_attempt_requires_failure',
      'ck_outbox_published_is_clean',
      // ADR-052 step 2.
      'ck_formula_version_positive',
      'ck_formula_window_positive',
      'ck_formula_min_sample_positive',
      'ck_formula_min_coverage_range',
      'ck_formula_rating_mapping',
      'ck_formula_activation_complete',
      'ck_formula_retirement_complete',
      'ck_formula_status_stamps',
      'ck_formula_chronology',
      'ck_formula_text_not_blank',
      'ck_formula_weight_bp_range',
      // ADR-052 step 3.
      'performance_event_compensates_fkey',
      'ck_performance_event_not_self_compensating',
      'ck_performance_event_quality_unmeasured',
      'ck_performance_event_responsibility',
      'ck_performance_event_rating',
      'ck_performance_event_timeliness',
      'ck_performance_event_text_not_blank',
      // ADR-052 step 4.
      'performance_score_snapshot_version_fkey',
      'performance_score_component_snapshot_fkey',
      'performance_score_source_event_snapshot_fkey',
      'performance_score_source_event_event_fkey',
      'ck_score_snapshot_window',
      'ck_score_snapshot_score_only_when_published',
      'ck_score_snapshot_ranges',
      'ck_score_snapshot_text_not_blank',
      'ck_score_component_absent_is_null',
      'ck_score_component_ranges',
      'ck_score_component_present_has_samples',
      // ADR-052 step 5.
      'ck_performance_event_dispute',
      'ck_performance_concluded_outcome_text_not_blank',
      'ck_performance_score_snapshot_replay',
      'performance_score_private_snapshot_snapshot_fkey',
      'performance_score_private_snapshot_supplier_fkey',
      'performance_score_source_outcome_snapshot_fkey',
      'performance_score_source_outcome_outcome_fkey',
    ],
  },
  /**
   * construction-service (CON-001, ADR-063). One initial migration that folds
   * the domain schema and the outbox together, as supplier's does, so its
   * outbox objects are verified here rather than by the by-name outbox
   * verifiers (`verify-outbox-claim-migration.mjs` lists it as folded).
   *
   * A scratch database, because `project.area` is `geography` and the
   * migration names it unqualified: it resolves only where PostGIS is on the
   * search path, which a throwaway schema in the service database is not.
   *
   * The domain constraints listed are the ones carrying a claim a reader would
   * otherwise take on trust: a cancellation always has a reason, a withdrawal
   * names who, when and why, a submission names its actor, and an operating
   * area is valid geometry.
   */
  construction: {
    // D-045: the runtime role owns nothing and lost CREATEDB, so the scratch
    // database is created — and migrated — as the migrator, which owns
    // rasta_construction (lib/service-privilege-split.bash).
    dataRollback: CONSTRUCTION_DATA_ROLLBACK,
    // The down of the insert guards restores the older log constraint NOT VALID, so a READ already logged is
    // kept (audit evidence is never deleted or rewritten) while every new row is checked: the one difference
    // from the state before the migration (CON-002 PR 11, review round 2; CONSTRUCTION_DATA_ROLLBACK).
    inexactInverse: {
      '20261004120000_tender_approval_insert_guards': {
        missing: [
          `constraint tender_approval_log.ck_tender_approval_log_shape CHECK (((workflow_key = ANY (ARRAY['tender.publication'::text, 'tender.award'::text, 'tender.cancellation'::text])) AND (action = ANY (ARRAY['REQUEST'::text, 'GRANT'::text, 'REJECT'::text, 'EXECUTE'::text, 'STALE'::text])) AND (outcome = ANY (ARRAY['GRANTED'::text, 'REFUSED'::text])) AND ((outcome = 'REFUSED'::text) = (refusal_code IS NOT NULL)) AND (btrim(actor_user_id) <> ''::text) AND (btrim(actor_organization_id) <> ''::text) AND ((step_order IS NULL) OR (step_order >= 1)))) deferrable=false/false valid=true`,
        ],
        unexpected: [
          `constraint tender_approval_log.ck_tender_approval_log_shape CHECK (((workflow_key = ANY (ARRAY['tender.publication'::text, 'tender.award'::text, 'tender.cancellation'::text])) AND (action = ANY (ARRAY['REQUEST'::text, 'GRANT'::text, 'REJECT'::text, 'EXECUTE'::text, 'STALE'::text])) AND (outcome = ANY (ARRAY['GRANTED'::text, 'REFUSED'::text])) AND ((outcome = 'REFUSED'::text) = (refusal_code IS NOT NULL)) AND (btrim(actor_user_id) <> ''::text) AND (btrim(actor_organization_id) <> ''::text) AND ((step_order IS NULL) OR (step_order >= 1)))) NOT VALID deferrable=false/false valid=false`,
        ],
      },
    },
    connectAs: 'migrator',
    scratchDatabase: true,
    tables: [
      'approval',
      'approval_policy',
      'approval_policy_step',
      'idempotency_key',
      'outbox_message',
      'outbox_stream_sequence',
      'policy_reconciliation_task',
      'processed_event',
      'progress_report',
      'project',
      'project_need',
      'tender',
      'criteria_template',
      'tender_criterion',
      'tender_invitation',
      'tender_key',
      // 20260930190000_contractor_standing, 20261001100000_tender_bids.
      'contractor_standing',
      'contractor_suspension',
      'standing_bootstrap',
      'bid',
      'bid_receipt',
      'bid_access_log',
      // 20261002150000_tender_evaluation (CON-002 PR 9).
      'bid_qualification',
      'bid_evaluation',
      'bid_evaluation_recusal',
      'bid_evaluation_score',
      // 20261003100000_tender_award (CON-002 PR 10).
      'tender_award',
      'tender_award_standing_check',
    ],
    // 20261003120000_actor_stable_identity (#188): one person is one evaluator of a bid.
    indexes: ['ux_bid_evaluation_person', 'ux_bid_recusal_person'],
    // 20260930170000_tender_criteria: a tender's criteria freeze with publication.
    // Also the publish-needs-criteria pair on `tender` and the template's append-only pair.
    // 20260930180000_tender_publication: a tender's key is never deleted and its
    // public half never changes.
    triggers: [
      'tg_approval_threshold_snapshot',
      'tg_tender_procurement_estimate',
      'tg_tender_criterion_freeze',
      'tg_tender_publish_requires_criteria',
      'tg_tender_status_transition',
      'tg_criteria_template_append_only',
      'tg_criteria_template_no_truncate',
      'tg_tender_key_guard',
      // 20261001100000_tender_bids: the bid's deadline and edges, and two append-only logs.
      'tg_standing_bootstrap_guard',
      'tg_bid_guard',
      'tg_bid_receipt_append_only',
      'tg_bid_receipt_no_truncate',
      'tg_bid_access_log_append_only',
      'tg_bid_access_log_no_truncate',
      // 20261002150000_tender_evaluation: what evaluation records is append-only and only while EVALUATING.
      'tg_bid_qualification_guard',
      'tg_bid_status_requires_decision',
      'tg_bid_evaluation_guard',
      'tg_bid_recusal_guard',
      'tg_bid_score_guard',
      'tg_bid_qualification_append_only',
      'tg_bid_qualification_no_truncate',
      'tg_bid_evaluation_append_only',
      'tg_bid_evaluation_no_truncate',
      'tg_bid_recusal_append_only',
      'tg_bid_recusal_no_truncate',
      'tg_bid_score_append_only',
      'tg_bid_score_no_truncate',
      // 20261003100000_tender_award: an award only for an EVALUATED tender and a QUALIFIED bid of it,
      // the tender and the bids move only with it, and it commits only with both moved; append-only.
      'tg_tender_award_guard',
      'tg_tender_status_requires_award',
      'tg_bid_status_requires_award',
      'tg_tender_award_consistent',
      'tg_tender_award_append_only',
      'tg_tender_award_no_truncate',
      // The standing check of an award: its guard, and never deleted.
      'tg_award_standing_check_guard',
      'tg_award_standing_check_no_delete',
      'tg_award_standing_check_no_truncate',
      'tg_award_standing_check_conflict_announced',
    ],
    functions: [
      'tender_criterion_freeze',
      'tender_publish_requires_criteria',
      'tender_status_transition_guard',
      'criteria_template_append_only',
      'tender_key_guard',
      'standing_bootstrap_guard',
      'bid_guard',
      'bid_append_only',
      'bid_qualification_guard',
      'bid_decision_recorded',
      'bid_evaluation_guard',
      'bid_recusal_guard',
      'bid_score_guard',
      'guard_tender_procurement_estimate',
      'tender_award_guard',
      'tender_award_recorded',
      'bid_award_recorded',
      'tender_award_consistent',
      'award_standing_check_guard',
      'award_standing_check_conflict_announced',
    ],
    constraints: [
      'ck_project_text_not_blank',
      'ck_project_actor_recorded',
      'ck_project_estimate_nonneg',
      'ck_project_cancellation_has_reason',
      'ck_project_version_positive',
      'ck_project_timestamps_ordered',
      'ck_project_area_valid',
      'ck_need_text_not_blank',
      'ck_need_actor_recorded',
      'ck_need_quantity_positive',
      'ck_need_estimate_nonneg',
      'ck_need_version_positive',
      'ck_need_submission_complete',
      'ck_need_withdrawal_complete',
      'ck_need_timestamps_ordered',
      // A completed idempotency key always names the resource it created.
      'ck_idempotency_completed_has_result',
      'ck_idempotency_claim_token_not_blank',
      // 20261024120000_idempotency_replay_deadline (PM decision D-065): a stored replay deadline never
      // lies past its record's own expiry.
      'ck_idempotency_replay_deadline_within_expiry',
      // The tenant-bound foreign key: a need can only reference a project of
      // its own organization.
      'project_need_organization_id_project_id_fkey',
      // 20260926180000_approvals_and_progress (CON-001 PR 2): the authority is
      // never the oversight role, a decision names who and when and never
      // predates its request, a rejection says why, and every child is bound
      // to its parent's tenant.
      'ck_project_approval_round_nonneg',
      'ck_policy_author_role',
      'ck_policy_submission_complete',
      'ck_policy_rejection_complete',
      'ck_policy_activation_complete',
      'ck_policy_retirement_complete',
      // 20260930130000_policy_suspension (Q-83): a suspension names who, when
      // and why, exactly when the policy is SUSPENDED.
      'ck_policy_suspension_complete',
      // 20260930150000_policy_reconciliation_task (Q-83, D-041): a task's
      // lease is a time and its token or neither, DONE names when, and the
      // task is bound to its policy's tenant.
      'ck_reconciliation_text_not_blank',
      'ck_reconciliation_attempts_nonneg',
      'ck_reconciliation_done_complete',
      'ck_reconciliation_lease_pair',
      'policy_reconciliation_task_organization_id_policy_id_fkey',
      'ck_step_authority_not_oversight',
      'ck_step_amount_range',
      'ck_approval_decision_complete',
      'ck_approval_rejection_has_reason',
      'ck_approval_superseded_complete',
      'ck_approval_authority_not_oversight',
      'ck_progress_basis_points_range',
      'ck_progress_submission_complete',
      'ck_progress_submission_sequence_positive',
      'ck_progress_discard_complete',
      'approval_organization_id_project_id_fkey',
      'approval_organization_id_policy_id_fkey',
      'approval_policy_step_organization_id_policy_id_fkey',
      'progress_report_organization_id_project_id_fkey',
      // 20260930160000_tender_core (CON-002 PR 2, ADR-065): a tender is bound to
      // its project's tenant, names who acted, has a real bidding window, is
      // never published on a default, and a cancellation says why.
      'tender_organization_id_project_id_fkey',
      'ck_tender_estimate_nonnegative',
      'ck_tender_threshold_warning',
      'ck_tender_text_not_blank',
      'ck_tender_actor_recorded',
      'ck_tender_version_positive',
      'ck_tender_timestamps_ordered',
      'ck_tender_window_ordered',
      'ck_tender_published_complete',
      'ck_tender_cancellation_has_reason',
      // 20260930170000_tender_criteria (CON-002 PR 4a, ADR-067 § 1).
      'tender_criterion_organization_id_tender_id_fkey',
      'ck_criteria_template_text_not_blank',
      'ck_criteria_template_version_positive',
      'ck_criteria_template_is_array',
      'ck_criteria_template_actor_recorded',
      'ck_criterion_text_not_blank',
      'ck_criterion_weight_range',
      'ck_criterion_position_positive',
      'ck_criterion_max_score',
      'ck_criterion_actor_recorded',
      // 20260930180000_tender_publication (CON-002 PR 4b, ADR-065, ADR-066 § 2).
      'ck_tender_publication_complete',
      'ck_tender_published_after_created',
      'tender_invitation_organization_id_tender_id_fkey',
      'ck_invitation_not_self',
      'ck_invitation_text_not_blank',
      'tender_key_organization_id_tender_id_fkey',
      'ck_tender_key_wrap_shape',
      'ck_tender_key_text_not_blank',
      'ck_standing_org_not_blank',
      'ck_suspension_text_not_blank',
      'ck_suspension_order',
      'ck_standing_bootstrap_singleton',
      'ck_standing_bootstrap_complete',
      'bid_organization_id_tender_id_fkey',
      'bid_receipt_organization_id_tender_id_fkey',
      'bid_access_log_organization_id_tender_id_fkey',
      'ck_bid_not_own_tender',
      'ck_bid_revision_positive',
      'ck_bid_seal_shape',
      'ck_bid_text_not_blank',
      'ck_bid_withdrawal_recorded',
      'ck_bid_received_after_submitted',
      'ck_bid_receipt_shape',
      'ck_bid_access_outcome',
      'ck_tender_evaluation_complete',
      'ck_bid_access_refusal_code',
      'ck_bid_qualification_reason',
      'ck_bid_qualification_text_not_blank',
      'ck_bid_evaluation_text_not_blank',
      'ck_bid_recusal_text_not_blank',
      'ck_bid_score_shape',
      'bid_qualification_organization_id_tender_id_fkey',
      'bid_evaluation_organization_id_tender_id_fkey',
      'bid_evaluation_recusal_organization_id_tender_id_fkey',
      'bid_evaluation_score_organization_id_tender_id_fkey',
      'bid_evaluation_score_organization_id_evaluation_id_fkey',
      'ck_tender_award_shape',
      'ck_tender_award_not_own',
      'ck_tender_award_justified',
      'ck_tender_award_actor_pair',
      'tender_award_organization_id_tender_id_fkey',
      'tender_award_bid_id_fkey',
      'ck_award_standing_check_shape',
      'tender_award_standing_check_organization_id_tender_id_fkey',
      // 20261003120000_actor_stable_identity (#188 part B): each person a later check compares
      // carries the token's issuer and subject, both or neither, never blank.
      'ck_tender_created_by_identity',
      'ck_tender_published_by_identity',
      'ck_tender_evaluated_by_identity',
      'ck_tender_opening_proposed_by_identity',
      'ck_policy_created_by_identity',
      'ck_policy_submitted_by_identity',
      'ck_bid_qualification_decided_by_identity',
      'ck_bid_evaluation_evaluator_identity',
      'ck_bid_recusal_evaluator_identity',
      'ck_outbox_claim_triple',
      'ck_outbox_claim_count_nonneg',
      'ck_outbox_attempts_nonneg',
      'ck_outbox_next_attempt_requires_failure',
      'ck_outbox_published_is_clean',
    ],
  },
  /**
   * contract-service (CON-003 PR 1, ADR-068). One initial migration that folds the
   * domain schema and the outbox together, as supplier's and construction's do, so its
   * outbox objects are verified here rather than by the by-name outbox verifiers
   * (`verify-outbox-claim-migration.mjs` lists it as folded).
   *
   * The domain objects listed are the ones carrying a claim a reader would otherwise
   * take on trust: the price is positive, the parties are two organizations, and what a
   * contract was made from never changes and the contract is never erased.
   *
   * CON-003 PR 2 adds `contract_sign_cancel` (signatures, the cancellation, the idempotency
   * store; the lifecycle the database keeps) and `signing_policy` (the approval policy a
   * signature rests on). Both `down.sql` refuse once their data exists, so the whole-chain
   * check here is on an unused database; the refusals are proven by
   * `services/contract-service/test/migration-rollback.int-spec.ts`.
   */
  contract: {
    // D-045: the runtime role owns nothing and lost CREATEDB, so the scratch schema is
    // created — and migrated — as the migrator, which owns rasta_contract.
    connectAs: 'migrator',
    tables: [
      'contract',
      'contract_signature',
      'approval_policy',
      'approval_policy_step',
      'idempotency_key',
      'outbox_message',
      'outbox_stream_sequence',
      // 20261104100000_deduction_rule_changes (CON-003-1): rule changes under four eyes.
      'deduction_rule_change',
    ],
    types: [
      'ContractStatus',
      'ContractSide',
      'ApprovalPolicyStatus',
      'DeductionRuleChangeKind',
      'DeductionRuleChangeStatus',
    ],
    triggers: [
      'tg_contract_guard',
      'tg_contract_no_truncate',
      'tg_contract_signature_insert',
      'tg_contract_signature_immutable',
      'tg_contract_signature_no_truncate',
      'tg_approval_policy_guard',
      'tg_approval_policy_no_truncate',
      'tg_approval_policy_step_insert',
      'tg_approval_policy_step_immutable',
      'tg_approval_policy_step_no_truncate',
      'tg_deduction_rule_change_insert',
      'tg_deduction_rule_change_guard',
      'tg_deduction_rule_change_no_truncate',
      'tg_deduction_rule_change_effect',
      'tg_deduction_rule_insert',
      'tg_statement_deduction_00_lock_rule',
    ],
    functions: [
      'contract_guard',
      'contract_signature_guard',
      'approval_policy_guard',
      'approval_policy_step_guard',
      'deduction_rule_change_insert_guard',
      'deduction_rule_change_guard',
      'deduction_rule_change_effect',
      'deduction_rule_insert_guard',
      'statement_deduction_lock_rule',
      'deduction_rule_name_is_canonical',
      'deduction_rule_name_key',
    ],
    indexes: [
      'ux_contract_org_tender',
      'ux_contract_org_id',
      'ix_contract_org_status',
      'ix_contract_contractor',
      'ux_contract_signature_side',
      'ux_approval_policy_org_id',
      'ux_approval_policy_version',
      'ux_approval_policy_active',
      'ux_approval_policy_step_order',
      // `ux_approval_policy_step_authority` is dropped by 20261016120000 (CON-003 PR 5): one step
      // per authority holds for signing policies only, in `approval_policy_step_guard`.
      'ux_deduction_rule_change_org_id',
      'ux_deduction_rule_change_pending_create',
      'ux_deduction_rule_change_pending_retire',
      'ux_deduction_rule_approved_change',
    ],
    constraints: [
      'ck_contract_cancellation',
      'ck_signature_text_not_blank',
      'ck_signature_identity',
      'ck_signature_authority_role',
      'ck_signature_policy',
      'ck_policy_text_not_blank',
      'ck_policy_author_role',
      'ck_policy_workflow_key',
      'ck_policy_versions_positive',
      'ck_policy_identity',
      'ck_policy_submission_complete',
      'ck_policy_activation_complete',
      'ck_policy_rejection_complete',
      'ck_policy_retirement_complete',
      'ck_step_order_positive',
      'ck_step_text_not_blank',
      'ck_step_authority_not_oversight',
      'ck_contract_text_not_blank',
      'ck_contract_amount_positive',
      'ck_contract_parties_distinct',
      'ck_contract_matrix_digest',
      'ck_contract_actor_recorded',
      'ck_contract_version_positive',
      'ck_contract_timestamps_ordered',
      'ck_outbox_claim_triple',
      'ck_outbox_claim_count_nonneg',
      'ck_outbox_attempts_nonneg',
      'ck_outbox_next_attempt_requires_failure',
      'ck_outbox_published_is_clean',
      'deduction_rule_change_rule_fkey',
      'deduction_rule_approved_change_fkey',
      'ck_deduction_rule_change_text_not_blank',
      'ck_deduction_rule_change_kind',
      'ck_deduction_rule_change_name',
      'ck_deduction_rule_change_rate',
      'ck_deduction_rule_change_base',
      'ck_deduction_rule_change_reason',
      'ck_deduction_rule_change_decision',
      'ck_deduction_rule_change_timestamps',
      'ck_deduction_rule_change_version',
      'ck_deduction_rule_change_four_eyes',
      'ck_deduction_rule_change_withdrawn_by_proposer',
      'ck_deduction_rule_name_canonical',
    ],
  },
  /**
   * inventory-service (COM-006 PR 1, ADR-056). One initial migration that folds the domain
   * schema, the idempotency store and the outbox together, as contract's does, so its outbox
   * objects are verified here rather than by the by-name outbox verifiers
   * (`verify-outbox-claim-migration.mjs` lists it as folded).
   *
   * The domain objects listed are the ones carrying a claim a reader would otherwise take on
   * trust: no balance is ever negative or over-reserved, a balance moves only with its movement
   * and the ledger is a verified, append-only chain, a reservation ends once, and a key applies a
   * command once per stock item. The generated `available_quantity` goes with its table.
   *
   * The second migration (COM-006 PR 2) adds shipments, their legs and tracking: a shipment moves
   * CREATED → DISPATCHED → DELIVERED once each, its status always has its tracking event, its legs
   * are written with it and never changed, and its history is append-only and in order.
   */
  inventory: {
    // D-045: the runtime role owns nothing and lost CREATEDB, so the scratch schema is
    // created — and migrated — as the migrator, which owns rasta_inventory.
    connectAs: 'migrator',
    // geography, unqualified in its migration (`warehouse.location`): see `scratchDatabase`
    // in verify-migration-reversible.mjs.
    scratchDatabase: true,
    tables: [
      'warehouse',
      'stock_item',
      'stock_reservation',
      'stock_movement',
      'idempotency_key',
      'outbox_message',
      'outbox_stream_sequence',
      'shipment',
      'shipment_leg',
      'tracking_event',
      // 20261016120000_return_shipments (RUN-005): goods coming back, their lines and tracking.
      'return_shipment',
      'return_shipment_line',
      'return_tracking_event',
      // 20261016130000_return_inspection_resolution: what becomes of received goods.
      'return_disposition',
      // 20261017170000_return_dispatch_withdrawal: reservations withdrawn on reconciliation.
      'return_dispatch_withdrawal',
    ],
    types: ['StockMovementType', 'StockReservationStatus'],
    triggers: [
      'tg_warehouse_guard',
      'tg_warehouse_no_truncate',
      'tg_stock_item_guard',
      'tg_stock_item_no_truncate',
      'tg_stock_item_ledger_check',
      'tg_stock_movement_append_only',
      'tg_stock_movement_no_truncate',
      'tg_stock_movement_chain',
      'tg_stock_reservation_guard',
      'tg_stock_reservation_no_truncate',
      'tg_stock_reservation_ledger_check',
      'tg_shipment_guard',
      'tg_shipment_no_truncate',
      'tg_shipment_history_check',
      'tg_shipment_leg_guard',
      'tg_shipment_leg_no_truncate',
      'tg_tracking_event_guard',
      'tg_tracking_event_no_truncate',
      'tg_return_shipment_guard',
      'tg_return_shipment_no_truncate',
      'tg_return_shipment_history_check',
      'tg_return_shipment_line_guard',
      'tg_return_shipment_line_no_truncate',
      'tg_return_tracking_event_guard',
      'tg_return_tracking_event_no_truncate',
      'tg_return_disposition_guard',
      'tg_return_disposition_no_truncate',
      'tg_return_shipment_dispatch_fence',
      'tg_return_dispatch_withdrawal_guard',
      'tg_return_dispatch_withdrawal_no_truncate',
    ],
    functions: [
      'warehouse_guard',
      'stock_item_guard',
      'stock_item_ledger_check',
      'stock_movement_append_only',
      'stock_movement_chain',
      'stock_reservation_guard',
      'stock_reservation_ledger_check',
      'shipment_guard',
      'shipment_history_check',
      'shipment_leg_guard',
      'tracking_event_guard',
      'return_shipment_guard',
      'return_shipment_history_check',
      'return_shipment_line_guard',
      'return_tracking_event_guard',
      'return_disposition_guard',
      'return_shipment_dispatch_fence',
      'return_dispatch_withdrawal_guard',
      // FU-268: the fence takes its lock through the READ COMMITTED gate.
      'read_committed_xact_lock',
    ],
    indexes: [
      'ux_warehouse_org_id',
      'ux_stock_item_org_warehouse_id',
      'ux_stock_item_org_warehouse_product',
      'ux_stock_item_org_id',
      'ux_stock_reservation_org_item_id',
      'ux_stock_movement_command',
      'ux_stock_reservation_command',
      'ux_stock_movement_item_version',
      'ux_stock_movement_reserve_once',
      'ux_stock_movement_end_once',
      'ix_stock_reservation_due',
      'ux_shipment_org_id',
      'ux_shipment_command',
      'ux_tracking_event_command',
      'ux_shipment_leg_sequence',
      'ux_tracking_event_once',
      'ux_return_shipment_org_id',
      'ux_return_shipment_command',
      'ux_return_shipment_request',
      'ux_return_shipment_line_order_line',
      'ux_return_tracking_event_command',
      'ux_return_tracking_event_sequence',
      'ux_return_disposition_line',
      'ux_return_dispatch_withdrawal_reservation',
      'ix_return_dispatch_withdrawal_request',
    ],
    constraints: [
      'fk_stock_item_warehouse',
      'fk_stock_reservation_item',
      'fk_stock_movement_item',
      'fk_stock_movement_reservation',
      'ck_warehouse_id',
      'ck_warehouse_name',
      'ck_warehouse_status',
      'ck_stock_item_id',
      'ck_stock_item_product_id',
      'ck_stock_item_on_hand_nonneg',
      'ck_stock_item_reserved_nonneg',
      'ck_stock_item_reserved_within_on_hand',
      'ck_stock_item_version_nonneg',
      'ck_stock_reservation_quantity_positive',
      'ck_stock_reservation_order_reference',
      'ck_stock_reservation_end_coherent',
      'ck_stock_reservation_expired_had_expiry',
      'ck_stock_movement_type_deltas',
      'ck_stock_movement_after_valid',
      'ck_stock_movement_source_reference',
      'fk_shipment_origin_warehouse',
      'fk_shipment_leg_shipment',
      'fk_tracking_event_shipment',
      'ck_shipment_status',
      'ck_shipment_status_coherent',
      'ck_shipment_version_matches_status',
      'ck_shipment_consignee',
      'ck_shipment_leg_carrier',
      'ck_tracking_event_type',
      'ck_tracking_event_occurred_before_recorded',
      'fk_return_shipment_destination_warehouse',
      'fk_return_shipment_line_shipment',
      'fk_return_tracking_event_shipment',
      'ck_return_shipment_status',
      'ck_return_shipment_status_coherent',
      'ck_return_shipment_version_matches_status',
      'ck_return_shipment_buyer',
      'ck_return_shipment_carrier',
      'ck_return_shipment_line_quantities',
      'ck_return_tracking_event_type',
      'fk_return_disposition_shipment',
      'ck_return_shipment_inspection',
      'ck_return_disposition_value',
      'ck_return_disposition_quantity_positive',
      // 20261017170000_return_dispatch_withdrawal (Q-133 (9)(a)): the dispatch fence.
      'ck_return_shipment_dispatch_reservation',
      'ck_return_dispatch_withdrawal_ids',
      'ck_return_dispatch_withdrawal_actor_recorded',
      'ck_idempotency_state',
      'ck_idempotency_completed_has_response',
      'ck_outbox_claim_triple',
      'ck_outbox_claim_count_nonneg',
      'ck_outbox_attempts_nonneg',
      'ck_outbox_next_attempt_requires_failure',
      'ck_outbox_published_is_clean',
    ],
  },
  /**
   * analytics-service (RUN-001 PR 1, ADR-071). The first fact and the consumer's idempotency
   * marker; no outbox — the service publishes nothing — so `verify-outbox-claim-migration.mjs`
   * has nothing of it to fold.
   *
   * The objects listed carry the claims a dashboard rests on: one fact per completion
   * (`fact_maintenance_pkey` on organization + request), a fact is never changed or erased (both
   * halves of the append-only control, since a row trigger does not cover TRUNCATE), and nothing
   * stored is a negative cost or downtime, a non-code type or a non-ISO currency.
   */
  analytics: {
    // D-045: the runtime role owns nothing and lost CREATEDB, so the scratch schema is created —
    // and migrated — as the migrator, which owns rasta_analytics.
    connectAs: 'migrator',
    tables: ['fact_maintenance', 'processed_event', 'projection_coverage'],
    types: [],
    triggers: [
      'tg_fact_maintenance_append_only',
      'tg_fact_maintenance_no_truncate',
      'tg_fact_maintenance_recorded_at',
      // Q-154: the projection's coverage start is stamped by the database and never moved.
      'tg_projection_coverage_append_only',
      'tg_projection_coverage_no_truncate',
      'tg_projection_coverage_started_at',
    ],
    functions: [
      'fact_maintenance_append_only',
      'fact_recorded_at_now',
      'projection_coverage_append_only',
      'projection_coverage_started_now',
    ],
    indexes: [
      'fact_maintenance_pkey',
      'ix_fact_maintenance_org_completed',
      'processed_event_pkey',
      'projection_coverage_pkey',
    ],
    constraints: [
      'ck_projection_coverage_name',
      'ck_processed_event_ids',
      'ck_fact_maintenance_ids',
      'ck_fact_maintenance_type',
      'ck_fact_maintenance_downtime_nonneg',
      'ck_fact_maintenance_cost_nonneg',
      'ck_fact_maintenance_currency',
    ],
  },
  /**
   * procurement-service (COM-007 PR 1, ADR-070). One initial migration that folds the domain
   * schema, the idempotency store and the outbox together, as inventory's does, so its outbox
   * objects are verified here rather than by the by-name outbox verifiers
   * (`verify-outbox-claim-migration.mjs` lists it as folded).
   *
   * The domain objects listed are the ones carrying a claim a reader would otherwise take on
   * trust: one OPEN window per (organization, product), a demand only in a window of its own
   * organization and product and only inside it, a window that ended keeps its contents, its
   * totals are always its demands', and neither table is ever erased. Every status is text under
   * a CHECK: there is no type to list.
   */
  procurement: {
    // D-045: the runtime role owns nothing and lost CREATEDB, so the scratch schema is
    // created — and migrated — as the migrator, which owns rasta_procurement.
    connectAs: 'migrator',
    upProbe: APPROVAL_REQUEST_PROBE,
    migrationContracts: { [APPROVAL_MIGRATION]: approvalRequestProblems },
    dataRollback: {
      migration: '20261217090000_approval_policy',
      label: 'a draft approval policy and its audit history',
      steps: [
        {
          label: 'refuse to discard approval policy history',
          runDownScript: true,
          mustFail: 'refusing to reverse 20261217090000_approval_policy: policy history exists',
          // Insert inside the refused transaction so the empty reversal needs no guard bypass.
          refusalFixture: `
            INSERT INTO approval_policy
              (organization_id, workflow_key, id, policy_version, author_organization_id,
               author_role, author, steps, created_at, status, version, hierarchy_version)
            VALUES ('ORG-MIGCHECK', 'WF-MIGCHECK', 'POLICY-MIGCHECK', 1, 'ORG-MIGCHECK',
                    'TEST-AUTHOR', '{}', '[{}]', '2026-03-01T00:00:00Z', 'DRAFT', 1, 1);
            INSERT INTO approval_policy_audit
              (organization_id, workflow_key, policy_id, version, status, hierarchy_version,
               action, actor_id, actor_organization_id, correlation_id, occurred_at)
            VALUES ('ORG-MIGCHECK', 'WF-MIGCHECK', 'POLICY-MIGCHECK', 1, 'DRAFT', 1,
                    'CREATED', 'ACTOR-MIGCHECK', 'ORG-MIGCHECK', 'CORR-MIGCHECK', '2026-03-01T00:00:00Z');`,
        },
      ],
    },
    tables: [
      'demand_aggregation',
      'demand_request',
      'idempotency_key',
      'outbox_message',
      'outbox_stream_sequence',
      // COM-007 PR 6: an RFQ, its frozen criteria and its explicit invitations.
      'rfq',
      'rfq_criterion',
      'rfq_invitation',
      // COM-007 PR 8: a supplier's sealed quotation and the RFQ's receipt chain.
      'quotation',
      'quotation_receipt',
      'approval_policy',
      'approval_policy_audit',
      APPROVAL_REQUEST,
      ...AWARD_TABLES,
    ],
    types: [],
    triggers: [
      'tg_demand_aggregation_guard',
      'tg_demand_aggregation_no_truncate',
      'tg_demand_aggregation_totals_check',
      'tg_demand_request_guard',
      'tg_demand_request_no_truncate',
      'tg_demand_request_totals_check',
      // COM-007 PR 6: born PUBLISHED of a READY aggregation, its lifecycle and deadline, issued
      // atomically with its aggregation's READY -> RFQ_ISSUED, its criteria and invitations frozen.
      'tg_rfq_born',
      'tg_rfq_guard',
      'tg_rfq_no_truncate',
      'tg_rfq_issue_check',
      'tg_rfq_criterion_guard',
      'tg_rfq_criterion_no_truncate',
      'tg_rfq_criterion_count_check',
      'tg_rfq_invitation_guard',
      'tg_rfq_invitation_no_truncate',
      'tg_rfq_invitation_count_check',
      // COM-007 PR 8: a quotation only before its RFQ's deadline on the database clock, sealed bytes
      // only with a new revision, each revision receipted; the chain append-only and continuous.
      'tg_quotation_guard',
      'tg_quotation_no_truncate',
      'tg_quotation_receipt_check',
      'tg_quotation_receipt_guard',
      'tg_quotation_receipt_no_truncate',
      'tg_approval_policy_guard',
      'tg_approval_policy_preserve',
      'tg_approval_policy_audit_guard',
      'tg_po_request_preserve',
      'tg_po_observation_bind',
      'tg_po_decision_bind',
      'tg_po_request_cursor',
      'tg_po_decision_cursor',
      'tg_po_check_consumption',
      'tg_po_check_issue',
      'tg_po_check_quotation',
      'tg_po_evidence_preserve',
    ],
    functions: [
      'demand_aggregation_guard',
      'demand_request_guard',
      'demand_aggregation_totals_check',
      'rfq_born_guard',
      'rfq_guard',
      'rfq_child_guard',
      'rfq_issue_check',
      'quotation_guard',
      'quotation_receipt_guard',
      'quotation_receipt_check',
      'approval_policy_guard',
      'approval_policy_preserve_history',
      'po_request_preserve_history',
      'po_verify_step_binding',
      'po_request_check_cursor',
      'po_decision_require_cursor',
      'po_check_issued_set',
      'po_check_quotation_scope',
    ],
    indexes: [
      'ux_demand_aggregation_org_id',
      'ux_demand_aggregation_open',
      'ux_demand_aggregation_org_id_product',
      'ix_demand_aggregation_org_status',
      'ux_demand_request_org_id',
      'ix_demand_request_org_status',
      'ix_demand_request_aggregation',
      // COM-007 PR 2: the window sweeper's two queues.
      'ix_demand_aggregation_sweep_open',
      'ix_demand_aggregation_sweep_follow',
      // COM-007 PR 6: one RFQ per aggregation, the RFQ close sweeper's queue, the supplier's reads.
      'ux_rfq_aggregation',
      'ux_rfq_org_id_aggregation',
      'ix_rfq_close_due',
      'ix_rfq_invitation_supplier',
      // COM-007 PR 8: one quotation per invited supplier and RFQ; no fork in a chain.
      'ux_quotation_rfq_supplier',
      'ux_quotation_receipt_receipt',
      'ux_quotation_receipt_previous',
      'ux_quotation_receipt_revision',
      'ux_po_policy_sequence',
      'ux_po_policy_active',
      'ix_po_policy_hierarchy',
      'ux_po_request_live',
      'ux_po_single_selected',
    ],
    constraints: [
      'fk_demand_request_aggregation',
      // COM-007 PR 6: an RFQ and its aggregation name each other; the buyer never invites itself.
      'fk_rfq_aggregation',
      'fk_demand_aggregation_rfq',
      'ck_rfq_status',
      'ck_rfq_closed',
      'ck_rfq_cancelled',
      'ck_rfq_invitation_not_buyer',
      'ck_rfq_criterion_values',
      // COM-007 PR 8: only an invited supplier quotes; a receipt names its quotation.
      'fk_quotation_invitation',
      'fk_quotation_receipt_quotation',
      'ck_quotation_status',
      'ck_quotation_revision',
      'ck_quotation_seal',
      'ck_quotation_withdrawn',
      'ck_quotation_receipt_shape',
      'ck_po_policy_versions',
      'ck_po_policy_status',
      'ck_po_policy_active',
      'ck_po_policy_evidence',
      'ck_po_policy_audit_versions',
      'fk_po_policy_audit_policy',
      'ck_po_request_policy',
      'ck_po_request_cursor',
      'uq_po_request_scope',
      'fk_po_request_quotation',
      'fk_po_observation_scope',
      'fk_po_decision_scope',
      // COM-007 PR 2: demands still to follow an ended window, the sweeper's claim, a cancellation.
      'ck_demand_aggregation_follow',
      'ck_demand_aggregation_sweep_claim',
      'ck_demand_aggregation_cancelled',
      'ck_demand_aggregation_status',
      'ck_demand_aggregation_identifiers',
      'ck_demand_aggregation_window',
      'ck_demand_aggregation_snapshot',
      'ck_demand_aggregation_counts',
      'ck_demand_aggregation_closed',
      'ck_demand_aggregation_rfq',
      'ck_demand_aggregation_version_positive',
      'ck_demand_aggregation_timestamps_ordered',
      'ck_demand_request_status',
      'ck_demand_request_identifiers',
      'ck_demand_request_quantity_positive',
      'ck_demand_request_note',
      'ck_demand_request_actor_recorded',
      'ck_demand_request_withdrawal',
      'ck_demand_request_closed',
      'ck_demand_request_version_positive',
      'ck_demand_request_timestamps_ordered',
      'ck_idempotency_state',
      'ck_idempotency_completed_has_response',
      'ck_outbox_claim_triple',
      'ck_outbox_claim_count_nonneg',
      'ck_outbox_attempts_nonneg',
      'ck_outbox_next_attempt_requires_failure',
      'ck_outbox_published_is_clean',
    ],
  },
  /*
   * The five services whose initial migration had no down.sql until the
   * platform-safety pass (lane 6), so the whole-chain check could not reach
   * any of their migrations. The lists name the tables and the hand-written
   * invariants; the exact-inverse snapshot (see `snapshotQuery`) covers every
   * other object without having to be listed here.
   */
  identity: {
    // D-045: the runtime role owns nothing and cannot create the scratch schema
    // or database; the migrator owns rasta_identity.
    connectAs: 'migrator',
    tables: [
      'audit_correction_command',
      'idempotency_key',
      'membership',
      'organization_ref',
      'outbox_message',
      'outbox_stream_sequence',
      'permission',
      'processed_event',
      'registration_request',
      'role',
      'role_permission',
      'security_event_outbox',
      'user',
    ],
    triggers: ['tg_security_event_outbox_guard'],
    functions: ['security_event_outbox_guard'],
    // One live membership per (user, organization): a down script that dropped
    // it without the forward migration restoring it would bring back the
    // concurrent double membership it closes, silently.
    indexes: ['ux_membership_live_user_org'],
    dataRollback: IDENTITY_DATA_ROLLBACK,
    constraints: [
      'ck_outbox_claim_triple',
      'ck_outbox_claim_count_nonneg',
      'ck_outbox_attempts_nonneg',
      'ck_outbox_next_attempt_requires_failure',
      'ck_outbox_published_is_clean',
      'ck_security_event_outbox_claim_triple',
      'ck_security_event_outbox_published_was_claimed',
      'ck_security_event_outbox_window_bounds',
      'ck_security_event_outbox_occurrence_count_range',
    ],
  },
  organization: {
    // D-045: the runtime role owns nothing and cannot create the scratch schema
    // or database; the migrator owns rasta_organization.
    connectAs: 'migrator',
    // ltree / geography, unqualified in its migrations: see `scratchDatabase`
    // in verify-migration-reversible.mjs.
    scratchDatabase: true,
    // `CREATE EXTENSION IF NOT EXISTS btree_gist` for the policy no-overlap
    // exclusion; its down script leaves it, for the reason its header gives
    // (the bootstrap installs it too, so the migration may not have added it).
    keptExtensions: {
      '20260925150000_policy_timeline_and_primary_contact': ['btree_gist'],
    },
    tables: [
      'idempotency_key',
      'organization',
      'organization_contact',
      'organization_location',
      'organization_policy',
      'outbox_message',
      'outbox_stream_sequence',
      'processed_event',
    ],
    triggers: [],
    constraints: [
      'ck_outbox_claim_triple',
      'ck_outbox_claim_count_nonneg',
      'ck_outbox_attempts_nonneg',
      'ck_outbox_next_attempt_requires_failure',
      'ck_outbox_published_is_clean',
      'ck_policy_effective_range',
      'ex_policy_no_overlap',
    ],
  },
  asset: {
    // D-045: the runtime role owns nothing and cannot create the scratch schema
    // or database; the migrator owns rasta_asset.
    connectAs: 'migrator',
    // ltree / geography, unqualified in its migrations: see `scratchDatabase`
    // in verify-migration-reversible.mjs.
    scratchDatabase: true,
    tables: [
      'asset',
      'asset_document_ref',
      'asset_location',
      'asset_timeline_entry',
      'asset_transfer',
      'idempotency_key',
      'insurance_claim',
      'insurance_claim_document',
      'insurance_policy',
      'organization_ref',
      'outbox_message',
      'outbox_stream_sequence',
      'processed_event',
      'technical_inspection',
    ],
    triggers: [],
    dataRollback: ASSET_DATA_ROLLBACK,
    constraints: [
      'ck_claim_approved_amount_non_negative',
      'ck_claim_claimed_amount_non_negative',
      'ck_claim_document_ids_not_blank',
      'ck_claim_decided_iff_decision_recorded',
      'ck_claim_rejected_has_no_approved_amount',
      'ck_claim_settled_iff_settlement_recorded',
      'ck_idempotency_claim_token_not_blank',
      'ck_idempotency_completed_has_response',
      'ck_idempotency_key_not_blank',
      'ck_idempotency_state',
      'ck_outbox_claim_triple',
      'ck_outbox_claim_count_nonneg',
      'ck_outbox_attempts_nonneg',
      'ck_outbox_next_attempt_requires_failure',
      'ck_outbox_published_is_clean',
      'ck_policy_insured_value_non_negative',
      'ck_policy_premium_non_negative',
    ],
  },
  fleet: {
    // D-045: the runtime role owns nothing and cannot create the scratch schema
    // or database; the migrator owns rasta_fleet.
    connectAs: 'migrator',
    tables: [
      'meter_refusal_history',
      'meter_drift_overflow',
      'meter_drift_quarantine',
      'meter_drift_capacity',
      'meter_inventory_seal_asset',
      'meter_inventory_seal',
      'asset_ref',
      'assignment',
      'availability_window',
      'driver',
      'outbox_message',
      'outbox_stream_sequence',
      'processed_event',
      'usage_record',
    ],
    triggers: [
      'meter_refusal_history_fixed',
      'meter_refusal_history_no_truncate',
      'meter_activation_holder_guard',
      'meter_drift_evidence_identity',
      'meter_drift_capacity_guard',
      'meter_drift_capacity_no_truncate',
      'meter_drift_overflow_guard',
      'meter_drift_overflow_no_truncate',
      'meter_drift_quarantine_guard',
      'meter_drift_quarantine_no_truncate',
      'meter_inventory_seal_asset_fixed',
      'meter_inventory_seal_asset_no_truncate',
      'meter_inventory_creation_fence',
      'meter_inventory_seal_fixed',
      'meter_inventory_seal_no_truncate',
    ],
    functions: [
      'meter_refusal_history_fixed',
      'meter_activation_holder_guard',
      'meter_drift_quarantine_guard',
      'meter_drift_evidence_guard',
      'meter_inventory_creation_fence',
      'meter_inventory_seal_fixed',
      'meter_inventory_seal_asset_fixed',
    ],
    constraints: [
      'source_drift_evidence_size',
      'ck_assignment_period',
      'ck_availability_period',
      'ck_driver_status_reason',
      'ck_usage_has_measure',
      'ck_usage_non_negative',
      'ck_usage_period',
      'ck_outbox_claim_triple',
      'ck_outbox_claim_count_nonneg',
      'ck_outbox_attempts_nonneg',
      'ck_outbox_next_attempt_requires_failure',
      'ck_outbox_published_is_clean',
    ],
    // Added by 20261005130000_availability_window_one_live (review #225 r1):
    // one live window per machine, a partial index only the migration holds.
    indexes: [
      'ux_availability_window_live',
      'usage_record_asset_id_period_end_id_idx',
      'meter_drift_overflow_oldest',
      'meter_drift_quarantine_run',
    ],
  },
  maintenance: {
    // D-045: the runtime role owns nothing and cannot create the scratch schema
    // or database; the migrator owns rasta_maintenance.
    connectAs: 'migrator',
    dataRollback: {
      migration: '20261112070000_usage_ledger',
      label: 'expanded cumulative meters and schedule anchors',
      steps: [
        {
          label: 'seed the largest expanded meter',
          sql: `
          INSERT INTO asset_usage_meter(asset_id, organization_id, hour_meter, odometer, updated_at)
          VALUES ('AST_METER_MIGCHECK', 'ORG-MIGCHECK', 999999999999999999.99, 0, now());`,
        },
        {
          label: 'down refuses narrowing the hour meter without schema/data changes',
          runDownScript: true,
          mustFail: 'usage ledger rollback requires meters and anchors within NUMERIC(12,2)',
        },
        {
          label: 'isolate the odometer boundary',
          sql: `UPDATE asset_usage_meter
          SET hour_meter = 0, odometer = 10000000000.99 WHERE asset_id = 'AST_METER_MIGCHECK';`,
        },
        {
          label: 'down refuses narrowing the odometer',
          runDownScript: true,
          mustFail: 'usage ledger rollback requires meters and anchors within NUMERIC(12,2)',
        },
        {
          label: 'seed expanded anchors with a small meter',
          sql: `
          UPDATE asset_usage_meter SET odometer = 0 WHERE asset_id = 'AST_METER_MIGCHECK';
          INSERT INTO maintenance_schedule(id, organization_id, asset_id, title, interval_hours,
            last_serviced_hour_meter, last_serviced_odometer, updated_at, created_by, updated_by)
          VALUES ('MSC_METER_MIGCHECK', 'ORG-MIGCHECK', 'AST_METER_MIGCHECK', 'Meter', 1,
            10000000000.99, 0, now(), 'MIGCHECK', 'MIGCHECK');`,
        },
        {
          label: 'down refuses narrowing a copied hour anchor',
          runDownScript: true,
          mustFail: 'usage ledger rollback requires meters and anchors within NUMERIC(12,2)',
        },
        {
          label: 'isolate the odometer anchor boundary',
          sql: `UPDATE maintenance_schedule
          SET last_serviced_hour_meter = 0, last_serviced_odometer = 10000000000.99 WHERE id = 'MSC_METER_MIGCHECK';`,
        },
        {
          label: 'down refuses narrowing a copied odometer anchor',
          runDownScript: true,
          mustFail: 'usage ledger rollback requires meters and anchors within NUMERIC(12,2)',
        },
        {
          label: 'remove probe rows before the full reversible chain',
          sql: `
          DELETE FROM maintenance_schedule WHERE id = 'MSC_METER_MIGCHECK';
          DELETE FROM asset_usage_meter WHERE asset_id = 'AST_METER_MIGCHECK';`,
        },
      ],
    },
    tables: [
      'asset_ref',
      'asset_usage_meter',
      'asset_usage_entry',
      'labor_entry',
      'maintenance_cost',
      'maintenance_request',
      'maintenance_schedule',
      'outbox_message',
      'outbox_stream_sequence',
      'part_usage',
      'processed_event',
      'repair_order',
    ],
    triggers: ['usage_meter_insert_fence', 'usage_meter_mode_fixed'],
    functions: ['set_usage_meter_source', 'usage_meter_mode_fixed'],
    indexes: ['asset_usage_entry_asset_id_period_end_idx', 'asset_usage_entry_organization_id_idx'],
    constraints: [
      'ck_cost_provenance',
      'ck_labor_entry_amounts',
      'ck_part_usage_amounts',
      'ck_repair_order_cancellation',
      'ck_repair_order_period',
      'ck_repair_order_totals',
      'ck_request_downtime',
      'ck_request_period',
      'ck_request_severity_matches_type',
      'ck_request_terminal_attribution',
      'ck_request_total_non_negative',
      'ck_schedule_anchors_non_negative',
      'ck_schedule_has_interval',
      'ck_schedule_intervals_positive',
      'ck_usage_meter_non_negative',
      'ck_usage_meter_source',
      'ck_usage_entry_non_negative',
      'ck_usage_entry_interval',
      'ck_outbox_claim_triple',
      'ck_outbox_claim_count_nonneg',
      'ck_outbox_attempts_nonneg',
      'ck_outbox_next_attempt_requires_failure',
      'ck_outbox_published_is_clean',
    ],
  },
};

/**
 * A DO block that raises unless every named object is present (or absent).
 *
 * `prisma db execute` reports no rows, only an exit status — so the assertion
 * has to be expressed as an error the database raises. That is a feature here:
 * the failure message names the object, not just "expected 6, got 5".
 *
 * `indexes`, `types` and `functions` are optional and were added for AUD-003,
 * where the objects carrying the claim are neither tables nor constraints: the
 * chain-order index the verification walk depends on, the enum that
 * discriminates a tenant chain from the platform chain, and the trigger
 * function that actually refuses a rewind. A down script that dropped the
 * enum's table but left the enum behind, a forward migration that quietly
 * stopped creating the index, or a rollback that dropped a trigger and orphaned
 * its function all pass a table-and-constraint check while leaving a store
 * whose verification either cannot run, runs by sequential scan, or cannot be
 * re-applied at all.
 */
/**
 * The connection a verification runs on, and the variable it came from.
 *
 * A service whose EXPECTED entry says `connectAs: 'migrator'` is verified as its
 * migrator — the role that owns its database and runs its migrations (D-045) —
 * and **only** as that: `DATABASE_URL_<SVC>_MIGRATOR` is required, and the
 * generic `DATABASE_URL` is never used in its place (Codex review of #178).
 * A shell's DATABASE_URL naming some other role would otherwise be taken
 * silently, and the scratch schema made — or refused — by the wrong owner.
 * Every other service keeps the old order: DATABASE_URL, then
 * DATABASE_URL_<SVC>.
 *
 * Returns `{ key, url }`, or `{ key, error }` naming what to set.
 */
export function verifierConnection(service, env = process.env) {
  const serviceKey = `DATABASE_URL_${service.replaceAll('-', '_').toUpperCase()}`;
  if (EXPECTED[service]?.connectAs === 'migrator') {
    const key = `${serviceKey}_MIGRATOR`;
    if (env[key]) return { key, url: env[key] };
    return {
      key,
      error:
        `${key} is not set. ${service}-service is verified as its migrator only — DATABASE_URL ` +
        'is not used in its place. Copy .env.migrator.example to .env.migrator, or export it.',
    };
  }
  if (env.DATABASE_URL) return { key: 'DATABASE_URL', url: env.DATABASE_URL };
  if (env[serviceKey]) return { key: serviceKey, url: env[serviceKey] };
  return {
    key: serviceKey,
    error: `${serviceKey} is not set. Copy .env.example to .env, or set DATABASE_URL.`,
  };
}

/** Who a verification is connected as; `psql -At` prints `current|session|superuser`. */
export const CONNECTED_ROLE_PROBE =
  'SELECT current_user, session_user, rolsuper FROM pg_roles WHERE rolname = current_user';

/**
 * For a `connectAs: 'migrator'` service, the reason the connection behind
 * `probeOutput` (CONNECTED_ROLE_PROBE's) is not exactly that service's
 * migrator, or null when it is (Codex round 3 on #176). A superuser — or any
 * other role the URL happened to name — would make the scratch schemas and pass
 * checks the migrator itself might fail, so the verification would prove
 * nothing about the role migrations really run as. Other services: always null.
 */
export function verifierRoleProblem(service, probeOutput) {
  if (EXPECTED[service]?.connectAs !== 'migrator') return null;
  const expected = `rasta_${service.replaceAll('-', '_')}_migrator`;
  const [current, session, superuser] = String(probeOutput).trim().split('|');
  if (!current) return `could not tell which role the ${service} verification is connected as`;
  if (superuser === 't') return `connected as ${current}, a superuser — not ${expected}`;
  if (current !== expected || session !== expected) {
    return `connected as ${session === current ? current : `${session} (SET ROLE ${current})`} — not ${expected}`;
  }
  return null;
}

export function assertionScript(expected, present, schema) {
  const {
    tables,
    triggers,
    constraints,
    indexes = [],
    types = [],
    functions = [],
    enumValues = [],
  } = expected;
  const not = present ? 'NOT ' : '';
  const verb = present ? 'missing' : 'still present';

  const checks = [
    ...tables.map(
      (name) => `
      IF ${not}EXISTS (SELECT 1 FROM pg_tables
                       WHERE schemaname = '${schema}' AND tablename = '${name}') THEN
        RAISE EXCEPTION 'table % is ${verb}', '${name}';
      END IF;`,
    ),
    ...triggers.map(
      (name) => `
      IF ${not}EXISTS (SELECT 1 FROM pg_trigger t
                         JOIN pg_class c ON c.oid = t.tgrelid
                         JOIN pg_namespace n ON n.oid = c.relnamespace
                       WHERE n.nspname = '${schema}' AND t.tgname = '${name}') THEN
        RAISE EXCEPTION 'trigger % is ${verb}', '${name}';
      END IF;`,
    ),
    ...constraints.map(
      (name) => `
      IF ${not}EXISTS (SELECT 1 FROM pg_constraint con
                         JOIN pg_namespace n ON n.oid = con.connamespace
                       WHERE n.nspname = '${schema}' AND con.conname = '${name}') THEN
        RAISE EXCEPTION 'constraint % is ${verb}', '${name}';
      END IF;`,
    ),
    // `pg_class`/`pg_namespace` rather than `pg_indexes`, because an index on a
    // *partitioned* parent has no `pg_indexes` row of its own in every server
    // version, and `audit_event_chain_idx` is exactly that shape.
    ...indexes.map(
      (name) => `
      IF ${not}EXISTS (SELECT 1 FROM pg_class c
                         JOIN pg_namespace n ON n.oid = c.relnamespace
                       WHERE n.nspname = '${schema}' AND c.relname = '${name}'
                         AND c.relkind IN ('i', 'I')) THEN
        RAISE EXCEPTION 'index % is ${verb}', '${name}';
      END IF;`,
    ),
    ...types.map(
      (name) => `
      IF ${not}EXISTS (SELECT 1 FROM pg_type t
                         JOIN pg_namespace n ON n.oid = t.typnamespace
                       WHERE n.nspname = '${schema}' AND t.typname = '${name}') THEN
        RAISE EXCEPTION 'type % is ${verb}', '${name}';
      END IF;`,
    ),
    ...functions.map(
      (name) => `
      IF ${not}EXISTS (SELECT 1 FROM pg_proc p
                         JOIN pg_namespace n ON n.oid = p.pronamespace
                       WHERE n.nspname = '${schema}' AND p.proname = '${name}') THEN
        RAISE EXCEPTION 'function % is ${verb}', '${name}';
      END IF;`,
    ),
    // A *value* inside an enum, which a type-name check cannot see. PostgreSQL
    // has no `ALTER TYPE ... DROP VALUE`, so a down script that has to remove
    // one rebuilds the whole type and re-points every column at the new one.
    // That is several statements in a specific order, and every way of getting
    // it wrong leaves a type with the right name — which is all the check above
    // ever asked about.
    ...enumValues.map(
      ([type, value]) => `
      IF ${not}EXISTS (SELECT 1 FROM pg_enum e
                         JOIN pg_type t ON t.oid = e.enumtypid
                         JOIN pg_namespace n ON n.oid = t.typnamespace
                       WHERE n.nspname = '${schema}' AND t.typname = '${type}'
                         AND e.enumlabel = '${value}') THEN
        RAISE EXCEPTION 'enum value %.% is ${verb}', '${type}', '${value}';
      END IF;`,
    ),
  ].join('\n');

  const catalog = `DO $$\nBEGIN\n${checks}\nEND\n$$;`;
  if (!present || !expected.upProbe) return catalog;
  if (!/^[a-z_][a-z0-9_]*$/.test(schema) || schema === 'public') {
    throw new Error('A forward data probe requires a scratch schema');
  }
  return `${catalog}
BEGIN;
SET LOCAL search_path TO pg_catalog, "${schema}", pg_temp;
DO $probe$
${expected.upProbe}
$probe$;
ROLLBACK;`;
}

// -----------------------------------------------------------------------------
// Lock, then read: only under READ COMMITTED (FU-268)
//
// A guard that takes a transaction lock and then reads what a writer holding
// the same lock may just have committed protects nothing under REPEATABLE READ
// or SERIALIZABLE: their reads use the transaction's first snapshot, from
// before the wait (#936 r1 F1, #983 r1 F3). So nothing stored in the database
// names an advisory lock but the gates, `read_committed_xact_lock` and
// `read_committed_xact_lock_shared`, which refuse every other isolation level
// once they hold the lock. Read from the catalogue after the deploy, in every
// schema: every routine's whole definition (`pg_get_functiondef`, so a
// SQL-standard body too) and every view, rule, default, constraint, policy,
// trigger and index as PostgreSQL prints it back.
//
// What it cannot read it refuses (#1016 r1 F2): a `U&"…"` name or a UESCAPE,
// whose spelling is not the name PostgreSQL reads, and SQL text a routine
// executes (EXECUTE, query_to_xml, ts_stat, dblink, pg_background, cron), whose
// names it cannot see. A comment counts as text, so it can only refuse. A gate
// is one only as reviewed: by signature, attributes and the md5 of its body, in
// whichever schema holds it (the deployed `public` beside `migration_check` is
// the same gate). A routine with a gate's name that is not that gate is refused
// even if it locks nothing: a guard calling the name would get no lock and no
// check. There is no other exemption. Extension members are the extension's.
// -----------------------------------------------------------------------------

/** The reviewed gates: what each review read (economic and inventory 20261109120000). */
export const ADVISORY_LOCK_GATES = [
  {
    signature: 'read_committed_xact_lock(lock_key bigint)',
    md5: '31d208b4fd46ad6f26fb7ed4674693c9',
  },
  {
    signature: 'read_committed_xact_lock(lock_key integer, lock_subkey integer)',
    md5: '59691e094f935c798ff9c6eac023df63',
  },
  {
    signature: 'read_committed_xact_lock_shared(lock_key bigint)',
    md5: '999ff87c73fb2252697b136d50c0df3f',
  },
];

/** Text that names an advisory lock, or that this cannot read. */
const ADVISORY_OR_UNREADABLE = String.raw`pg_(try_)?advisory_|u&"|\muescape\M|\m(query_to_xml\w*|ts_stat|ts_rewrite|dblink\w*|pg_background_\w*)\M|\mcron\s*\.`;

export function advisoryLockGateScript(schema) {
  assertSchemaName(schema);
  const gates = ADVISORY_LOCK_GATES.map(({ signature, md5 }) => `('${signature}', '${md5}')`).join(
    ', ',
  );
  const names = [...new Set(ADVISORY_LOCK_GATES.map(({ signature }) => signature.split('(')[0]))]
    .map((name) => `'${name}'`)
    .join(', ');
  // Not the catalogues', not an extension's.
  const own = (classid, objid) =>
    `NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend e WHERE e.classid = '${classid}'::regclass
                    AND e.objid = ${objid} AND e.deptype = 'e')`;
  return `DO $$
DECLARE offenders TEXT;
BEGIN
  WITH gate AS (
    SELECT p.oid, (p.proname || '(' || pg_catalog.pg_get_function_identity_arguments(p.oid) || ')',
                   pg_catalog.md5(p.prosrc)) IN (${gates})
             AND p.prokind = 'f' AND NOT p.prosecdef AND NOT p.proretset AND p.proconfig IS NULL
             AND p.provolatile = 'v' AND p.prorettype = 'pg_catalog.void'::regtype
             AND p.prolang = (SELECT l.oid FROM pg_catalog.pg_language l WHERE l.lanname = 'plpgsql') AS reviewed
      FROM pg_catalog.pg_proc p
  ), rel AS (
    SELECT c.oid FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname NOT IN ('pg_catalog', 'information_schema', 'pg_toast')
       AND ${own('pg_catalog.pg_class', 'c.oid')}
  ), stored(what, def, routine) AS (
    SELECT 'function ' || p.oid::regprocedure::text,
           CASE WHEN p.proname IN (${names}) THEN 'pg_advisory_ (a gate''s name, not the reviewed gate)'
                ELSE pg_catalog.pg_get_functiondef(p.oid) END, true
      FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
      JOIN gate g ON g.oid = p.oid
     WHERE n.nspname NOT IN ('pg_catalog', 'information_schema') AND p.prokind <> 'a'
       AND ${own('pg_catalog.pg_proc', 'p.oid')} AND NOT g.reviewed
    UNION ALL
    SELECT 'rule ' || r.rulename || ' on ' || r.ev_class::regclass::text, pg_catalog.pg_get_ruledef(r.oid), false
      FROM pg_catalog.pg_rewrite r WHERE r.ev_class IN (SELECT oid FROM rel)
    UNION ALL
    SELECT 'default of ' || a.adrelid::regclass::text, pg_catalog.pg_get_expr(a.adbin, a.adrelid), false
      FROM pg_catalog.pg_attrdef a WHERE a.adrelid IN (SELECT oid FROM rel)
    UNION ALL
    SELECT 'constraint ' || c.conname, pg_catalog.pg_get_constraintdef(c.oid), false
      FROM pg_catalog.pg_constraint c JOIN pg_catalog.pg_namespace n ON n.oid = c.connamespace
     WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
       AND (c.conrelid IN (SELECT oid FROM rel) OR (c.conrelid = 0 AND ${own('pg_catalog.pg_type', 'c.contypid')}))
    UNION ALL
    SELECT 'policy ' || p.polname || ' on ' || p.polrelid::regclass::text,
           COALESCE(pg_catalog.pg_get_expr(p.polqual, p.polrelid), '') || ' ' ||
           COALESCE(pg_catalog.pg_get_expr(p.polwithcheck, p.polrelid), ''), false
      FROM pg_catalog.pg_policy p WHERE p.polrelid IN (SELECT oid FROM rel)
    UNION ALL
    SELECT 'trigger ' || t.tgname || ' on ' || t.tgrelid::regclass::text, pg_catalog.pg_get_triggerdef(t.oid), false
      FROM pg_catalog.pg_trigger t WHERE NOT t.tgisinternal AND t.tgrelid IN (SELECT oid FROM rel)
    UNION ALL
    SELECT 'index ' || i.indexrelid::regclass::text, pg_catalog.pg_get_indexdef(i.indexrelid), false
      FROM pg_catalog.pg_index i WHERE i.indrelid IN (SELECT oid FROM rel)
  )
  SELECT string_agg(what, ', ' ORDER BY what) INTO offenders FROM stored
   WHERE def ~* '${ADVISORY_OR_UNREADABLE}' OR (routine AND def ~* '\\mexecute\\M');
  IF offenders IS NOT NULL THEN
    RAISE EXCEPTION 'names an advisory lock outside the reviewed READ COMMITTED gates, or SQL this cannot read (FU-268, #1016 r1 F2): %', offenders;
  END IF;
END
$$;`;
}

// -----------------------------------------------------------------------------
// Exact inverse
//
// `assertionScript` checks that *named* objects exist or do not. That catches a
// down script that forgot a table, but not one that restored an object with a
// different definition, restored a weaker CHECK under the same name, or left
// its `_prisma_migrations` row behind so a later `migrate deploy` silently
// skipped it — which is exactly how supplier's blank-text hardening could
// "pass" while its rollback was incomplete: after the whole-chain reversal,
// its ledger row survived, the re-deploy applied only the initial migration,
// and every constraint was back under its old name with the old predicate.
//
// So each migration's down.sql is also held to the state *before* that
// migration, compared as a whole: a catalogue snapshot of the schema — every
// relation, column, constraint, index, trigger, function, enum, domain,
// sequence, view, policy, rule and comment, each rendered by PostgreSQL's own
// `pg_get_*def` — taken from a reference schema built by applying each
// migration.sql in turn.
// -----------------------------------------------------------------------------

/** A schema name safe to interpolate into SQL. */
export function assertSchemaName(schema) {
  if (!/^[a-z_][a-z0-9_]*$/.test(schema)) {
    throw new Error(`Refusing schema name ${JSON.stringify(schema)}: lowercase identifiers only.`);
  }
  return schema;
}

/**
 * One row per catalogue object in `schema`, each a single line of text with
 * the schema's own name removed, so two schemas holding the same objects
 * produce identical rows. Prisma's `_prisma_migrations` table is excluded: its
 * rows are asserted separately, and its structure belongs to Prisma.
 * Extension members are excluded too — they are the extension's, not a
 * migration's.
 *
 * The extensions themselves are not (Codex post-merge review of #105,
 * finding 3): one row per `pg_extension` — name, version and schema — for the
 * whole database, since that is where an extension lives. A down script that
 * leaves behind an extension its migration created, drops one that was there
 * before, or leaves one at another version, differs here like any other
 * object. These rows are not stripped of the schema name — they are not the
 * schema's — but an extension in the schema under test, or in
 * `extensionHome`, reads `schema=(target)`: a migration's
 * `CREATE EXTENSION IF NOT EXISTS` lands in the first schema on the search
 * path, which is the reference schema when the reference is built and the
 * target schema (`public`, in a scratch database) when Prisma deploys. The
 * two runs put the same extension in different places by construction, and
 * only a difference a down script makes should show.
 */
export function snapshotQuery(schema, extensionHome = schema) {
  assertSchemaName(schema);
  assertSchemaName(extensionHome);
  const strip = (expression) =>
    `replace(replace(${expression}, '"${schema}".', ''), '${schema}.', '')`;
  return `
    WITH ns AS (SELECT oid FROM pg_namespace WHERE nspname = '${schema}'),
    ext AS (SELECT objid FROM pg_depend WHERE deptype = 'e'),
    ledger AS (
      SELECT c.oid FROM pg_class c
      WHERE c.relnamespace = (SELECT oid FROM ns) AND c.relname = '_prisma_migrations'
    ),
    owned AS (
      -- Relations a migration created: not the ledger, and not an extension's
      -- (postgis puts spatial_ref_sys, geometry_columns and its composite
      -- types into public). A composite type's membership is recorded on its
      -- pg_type row, not on the relation.
      SELECT c.* FROM pg_class c
      WHERE c.relnamespace = (SELECT oid FROM ns)
        AND c.relkind NOT IN ('i', 'I')
        AND c.oid NOT IN (SELECT objid FROM ext)
        AND c.reltype NOT IN (SELECT objid FROM ext)
        AND c.oid NOT IN (SELECT oid FROM ledger)
    ),
    rel AS (
      -- Plus the indexes on those relations — and only those, so an
      -- extension's index or the ledger's primary key never appears.
      SELECT * FROM owned
      UNION ALL
      SELECT c.* FROM pg_class c
      JOIN pg_index i ON i.indexrelid = c.oid
      WHERE i.indrelid IN (SELECT oid FROM owned)
    ),
    items AS (
      SELECT 'relation ' || r.relname || ' kind=' || r.relkind::text
             || ' persistence=' || r.relpersistence::text
             || ' rls=' || r.relrowsecurity || '/' || r.relforcerowsecurity
             -- NULL means "the owner's default privileges"; a GRANT followed
             -- by its REVOKE leaves the same privileges spelled out. Compared
             -- through acldefault so that exact inverse is not a false failure
             -- (supplier's runtime-privileges migration).
             || ' acl=' || coalesce(
                  r.relacl,
                  acldefault(CASE WHEN r.relkind = 'S' THEN 's' ELSE 'r' END::"char", r.relowner)
                )::text
             || ' partkey=' || coalesce(pg_get_partkeydef(r.oid), '-')
             || ' bound=' || coalesce(pg_get_expr(r.relpartbound, r.oid), '-') AS item
      FROM rel r WHERE r.relkind IN ('r', 'p', 'v', 'm', 'S', 'f', 'c')
      UNION ALL
      SELECT 'column ' || r.relname || '.' || a.attname
             || ' ' || format_type(a.atttypid, a.atttypmod)
             || ' notnull=' || a.attnotnull
             || ' default=' || coalesce(pg_get_expr(d.adbin, d.adrelid), '-')
             || ' identity=' || a.attidentity::text || ' generated=' || a.attgenerated::text
             || ' collation=' || coalesce(co.collname, '-')
      FROM rel r
      JOIN pg_attribute a ON a.attrelid = r.oid AND a.attnum > 0 AND NOT a.attisdropped
      LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
      LEFT JOIN pg_collation co ON co.oid = a.attcollation AND a.attcollation <> 0
        AND co.collname <> 'default'
      WHERE r.relkind IN ('r', 'p', 'v', 'm', 'f', 'c')
      UNION ALL
      SELECT 'constraint ' || coalesce(r.relname, t.typname) || '.' || con.conname
             || ' ' || pg_get_constraintdef(con.oid)
             || ' deferrable=' || con.condeferrable || '/' || con.condeferred
             || ' valid=' || con.convalidated
      FROM pg_constraint con
      LEFT JOIN pg_class r ON r.oid = con.conrelid
      LEFT JOIN pg_type t ON t.oid = con.contypid
      WHERE con.connamespace = (SELECT oid FROM ns)
        AND (con.conrelid = 0 OR con.conrelid IN (SELECT oid FROM rel))
      UNION ALL
      SELECT 'index ' || r.relname || ' ' || pg_get_indexdef(r.oid)
      FROM rel r WHERE r.relkind IN ('i', 'I')
      UNION ALL
      SELECT 'trigger ' || r.relname || '.' || tg.tgname || ' ' || pg_get_triggerdef(tg.oid)
             || ' enabled=' || tg.tgenabled::text
      FROM pg_trigger tg JOIN rel r ON r.oid = tg.tgrelid
      WHERE NOT tg.tgisinternal
      UNION ALL
      SELECT 'function ' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')'
             || ' kind=' || p.prokind::text
             || ' ' || CASE WHEN p.prokind IN ('f', 'p') THEN pg_get_functiondef(p.oid) ELSE '' END
      FROM pg_proc p
      WHERE p.pronamespace = (SELECT oid FROM ns) AND p.oid NOT IN (SELECT objid FROM ext)
      UNION ALL
      SELECT 'enum ' || t.typname || ' '
             || (SELECT string_agg(e.enumlabel, ',' ORDER BY e.enumsortorder)
                 FROM pg_enum e WHERE e.enumtypid = t.oid)
      FROM pg_type t
      WHERE t.typnamespace = (SELECT oid FROM ns) AND t.typtype = 'e'
        AND t.oid NOT IN (SELECT objid FROM ext)
      UNION ALL
      SELECT 'domain ' || t.typname || ' ' || format_type(t.typbasetype, t.typtypmod)
             || ' notnull=' || t.typnotnull || ' default=' || coalesce(t.typdefault, '-')
      FROM pg_type t
      WHERE t.typnamespace = (SELECT oid FROM ns) AND t.typtype = 'd'
        AND t.oid NOT IN (SELECT objid FROM ext)
      UNION ALL
      SELECT 'sequence ' || r.relname || ' ' || format_type(s.seqtypid, NULL)
             || ' start=' || s.seqstart || ' increment=' || s.seqincrement
             || ' min=' || s.seqmin || ' max=' || s.seqmax
             || ' cache=' || s.seqcache || ' cycle=' || s.seqcycle
      FROM pg_sequence s JOIN rel r ON r.oid = s.seqrelid
      UNION ALL
      SELECT 'sequence-owner ' || s.relname || ' ' || t.relname || '.' || a.attname
      FROM pg_depend dep
      JOIN rel s ON s.oid = dep.objid AND s.relkind = 'S'
      JOIN pg_class t ON t.oid = dep.refobjid
      JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = dep.refobjsubid
      WHERE dep.classid = 'pg_class'::regclass AND dep.deptype IN ('a', 'i')
      UNION ALL
      SELECT 'view ' || r.relname || ' ' || pg_get_viewdef(r.oid)
      FROM rel r WHERE r.relkind IN ('v', 'm')
      UNION ALL
      SELECT 'policy ' || pol.tablename || '.' || pol.policyname || ' ' || pol.permissive
             || ' ' || pol.roles::text || ' ' || pol.cmd
             || ' using=' || coalesce(pol.qual, '-') || ' check=' || coalesce(pol.with_check, '-')
      FROM pg_policies pol
      JOIN owned r ON r.relname = pol.tablename
      WHERE pol.schemaname = '${schema}'
      UNION ALL
      SELECT 'rule ' || ru.tablename || '.' || ru.rulename || ' ' || ru.definition
      FROM pg_rules ru
      JOIN owned r ON r.relname = ru.tablename
      WHERE ru.schemaname = '${schema}'
      UNION ALL
      SELECT 'comment ' || r.relname || coalesce('.' || a.attname, '') || ' ' || dsc.description
      FROM pg_description dsc
      JOIN rel r ON r.oid = dsc.objoid AND dsc.classoid = 'pg_class'::regclass
      LEFT JOIN pg_attribute a ON a.attrelid = r.oid AND a.attnum = dsc.objsubid AND dsc.objsubid > 0
    )
    SELECT ${strip('item')} AS item FROM items
    UNION ALL
    -- Database-wide, so rendered as they are, outside the schema stripping.
    SELECT 'extension ' || e.extname || ' version=' || e.extversion || ' schema='
           || CASE WHEN n.nspname IN ('${schema}', '${extensionHome}') THEN '(target)'
                   ELSE n.nspname END
    FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace`;
}

/** The table snapshots are recorded into, in a schema of the verifier's own. */
export function snapshotStoreScript(metaSchema) {
  assertSchemaName(metaSchema);
  return `DROP SCHEMA IF EXISTS "${metaSchema}" CASCADE;
CREATE SCHEMA "${metaSchema}";
CREATE TABLE "${metaSchema}".snapshot (label text NOT NULL, item text NOT NULL);`;
}

/** Records `schema`'s current state under `label`. */
export function recordSnapshotScript(metaSchema, label, schema, extensionHome = schema) {
  assertSchemaName(metaSchema);
  if (!/^[A-Za-z0-9_:.-]+$/.test(label)) throw new Error(`Unsafe snapshot label ${label}`);
  return `INSERT INTO "${metaSchema}".snapshot (label, item)
SELECT '${label}', item FROM (${snapshotQuery(schema, extensionHome)}) s;`;
}

/**
 * Raises unless `schema` is exactly the state recorded under `label`, listing
 * what is missing and what is extra — as PostgreSQL renders each — so a
 * failure says which object a down script got wrong, not just that one did.
 *
 * `keptExtensions` names extensions this down script may leave installed
 * (`EXPECTED[service].keptExtensions`). Such an extension is tolerated as
 * extra only as the **exact** row recorded under `keptFrom` — the target's own
 * state right after `prisma migrate deploy` — name, version and schema alike
 * (Codex review of #117, finding 4): a down script that leaves it at another
 * version, or moves it to another schema, still fails. Nothing else is
 * tolerated — not another extension, and not a missing one. Unlike
 * `allowance`, it cannot be required to match: whether the migration's
 * `CREATE EXTENSION IF NOT EXISTS` created anything depends on the cluster
 * (the bootstrap pre-installs it into template1), so it is pinned statically
 * instead — see the lib test.
 *
 * `extensionHome`: see `snapshotQuery`.
 */
export function assertSnapshotScript(
  metaSchema,
  label,
  schema,
  context,
  allowance = { missing: [], unexpected: [] },
  { keptExtensions = [], keptFrom = null, extensionHome = schema } = {},
) {
  assertSchemaName(metaSchema);
  if (!/^[A-Za-z0-9_:.-]+$/.test(label)) throw new Error(`Unsafe snapshot label ${label}`);
  for (const name of keptExtensions) {
    if (!/^[a-z0-9_]+$/.test(name)) throw new Error(`Unsafe extension name ${name}`);
  }
  if (keptExtensions.length > 0 && keptFrom === null) {
    throw new Error('keptExtensions needs keptFrom: the snapshot whose exact rows it may keep');
  }
  if (keptFrom !== null && !/^[A-Za-z0-9_:.-]+$/.test(keptFrom)) {
    throw new Error(`Unsafe snapshot label ${keptFrom}`);
  }
  const safeContext = context.replaceAll("'", "''");
  const literalArray = (items) =>
    items.length === 0
      ? 'ARRAY[]::text[]'
      : `ARRAY[${items.map((item) => `'${item.replaceAll("'", "''")}'`).join(', ')}]::text[]`;
  const allowedMissing = literalArray(allowance.missing ?? []);
  const allowedUnexpected = literalArray(allowance.unexpected ?? []);
  const kept = literalArray(keptExtensions);
  const live = snapshotQuery(schema, extensionHome);
  const recorded = `SELECT item FROM "${metaSchema}".snapshot WHERE label = '${label}'`;
  return `DO $exact$
DECLARE
  missing text[];
  unexpected text[];
BEGIN
  IF NOT EXISTS (${recorded}) AND EXISTS (${live}) THEN
    RAISE EXCEPTION '${safeContext}: no reference snapshot "${label}", and the schema is not empty';
  END IF;
  missing := ARRAY(${recorded} EXCEPT ALL SELECT item FROM (${live}) l);
  unexpected := ARRAY(SELECT item FROM (${live}) l EXCEPT ALL ${recorded});

  -- A documented allowance must match exactly: its items must really be part
  -- of the difference, or it has gone stale — which is itself a failure, so
  -- the exception cannot outlive the reason for it.
  IF NOT (${allowedMissing} <@ missing) OR NOT (${allowedUnexpected} <@ unexpected) THEN
    RAISE EXCEPTION E'${safeContext}: a documented inexact-inverse allowance no longer matches\\n expected but missing:\\n  %\\n present but not expected:\\n  %',
      array_to_string(missing, E'\\n  '), array_to_string(unexpected, E'\\n  ');
  END IF;
  missing := ARRAY(SELECT unnest(missing) EXCEPT ALL SELECT unnest(${allowedMissing}));
  unexpected := ARRAY(SELECT unnest(unexpected) EXCEPT ALL SELECT unnest(${allowedUnexpected}));
  -- An extension this down script is documented to leave installed: by exact
  -- name (btree_gist must not also excuse btree_gin), and only as the exact
  -- row the target had right after its deploy — same version, same schema.
  unexpected := ARRAY(
    SELECT u FROM unnest(unexpected) u
    WHERE NOT (
      split_part(u, ' ', 1) = 'extension'
      AND split_part(u, ' ', 2) = ANY (${kept})
      AND u IN (SELECT item FROM "${metaSchema}".snapshot WHERE label = ${keptFrom === null ? 'NULL' : `'${keptFrom}'`})
    )
  );

  IF cardinality(missing) > 0 OR cardinality(unexpected) > 0 THEN
    RAISE EXCEPTION E'${safeContext}: not the exact expected schema\\n expected but missing:\\n  %\\n present but not expected:\\n  %',
      coalesce(nullif(array_to_string(ARRAY(SELECT unnest(missing) ORDER BY 1), E'\\n  '), ''), '(none)'),
      coalesce(nullif(array_to_string(ARRAY(SELECT unnest(unexpected) ORDER BY 1), E'\\n  '), ''), '(none)');
  END IF;
END
$exact$;`;
}

/**
 * Raises unless the ledger holds exactly `applied`, one row each, every one
 * finished and none rolled back. After a down script, that is every earlier
 * migration and not this one; after a re-deploy, all of them.
 *
 * Every row counts (Codex post-merge review of #105, finding 4). Reading only
 * finished, non-rolled-back rows let a down script that marked its row rolled
 * back — or a half-applied deploy's unfinished row — pass as removed, and
 * `migrate deploy` treats neither like an absent row. So: an unfinished or
 * rolled-back row anywhere fails, a duplicate fails, and `removed` (the
 * migration whose down script just ran) must have no row at all.
 */
export function ledgerAssertionScript(applied, context, removed = null) {
  const safeName = (name) => {
    if (!/^[A-Za-z0-9_]+$/.test(name)) throw new Error(`Unsafe migration name ${name}`);
    return `'${name}'`;
  };
  const names = applied.map(safeName);
  const expected = names.length > 0 ? `ARRAY[${names.join(', ')}]::text[]` : `ARRAY[]::text[]`;
  const removedCheck =
    removed === null
      ? ''
      : `
  IF EXISTS (SELECT 1 FROM "_prisma_migrations" WHERE migration_name = ${safeName(removed)}) THEN
    RAISE EXCEPTION E'${context.replaceAll("'", "''")}: _prisma_migrations still has a row for %, in any state', ${safeName(removed)};
  END IF;`;
  const safeContext = context.replaceAll("'", "''");
  return `DO $ledger$
DECLARE
  actual text[];
  irregular text[];
BEGIN${removedCheck}
  irregular := ARRAY(
    SELECT migration_name || CASE WHEN finished_at IS NULL THEN ' (unfinished)' ELSE ' (rolled back)' END
    FROM "_prisma_migrations"
    WHERE finished_at IS NULL OR rolled_back_at IS NOT NULL
    ORDER BY 1
  );
  IF cardinality(irregular) > 0 THEN
    RAISE EXCEPTION E'${safeContext}: _prisma_migrations holds rows that are not cleanly applied: %', irregular;
  END IF;
  -- Every row, duplicates included: two rows for one name is not one migration.
  SELECT coalesce(array_agg(migration_name ORDER BY migration_name), ARRAY[]::text[]) INTO actual
  FROM "_prisma_migrations";
  IF actual IS DISTINCT FROM (SELECT coalesce(array_agg(x ORDER BY x), ARRAY[]::text[]) FROM unnest(${expected}) x) THEN
    RAISE EXCEPTION E'${safeContext}: _prisma_migrations holds %, expected %', actual, ${expected};
  END IF;
END
$ledger$;`;
}

// ---------------------------------------------------------------------------
// Down chains in a rollback against real data (FU-240)
//
// A step's `runDownScript` list is run as written, and nothing made it name
// every migration it has to. One that rolls back a migration while a newer one
// stays applied leaves that newer one's ledger row in place: the next
// `migrate deploy` re-applies only what the chain removed, and an object the
// newer migration had redefined — a column default, a function body — comes
// back in its older form. #906's 20261106140000_utc_clock_defaults sat above
// economic's chains that way, and the whole-chain reversal after them compared
// its down against the same lost state, so the check stayed green and proved
// nothing (found on #936).
//
// Two guards, one before anything runs and one against the database:
//
//   - `downChainProblems` walks the steps against the ledger they leave (every
//     migration applied at first, a deploy re-applies whatever is pending) and
//     refuses a chain that rolls back a migration while a newer one that
//     redefines one of its objects stays applied — naming that newer migration
//     — and every step whose effect on the ledger it cannot tell: a down of a
//     migration that is not applied, a chain out of order, a deploy or a down
//     while a failed deploy is unresolved, a SQL step that writes the ledger.
//     The rollback must also end with every migration applied, which the
//     whole-chain reversal starts from. A newer migration that redefines
//     nothing the chain rolls back may stay applied: most probes take one old
//     migration down under many unrelated ones, and that state is the point.
//   - the runner then asserts that the rollback ends where it began: exactly
//     the deployed schema, every migration in the ledger. What the name
//     matching below cannot see — a redefinition inside dynamic SQL, a probe's
//     leftover — fails there, naming the migrations the chains left applied.
// ---------------------------------------------------------------------------

const SQL_NAME = String.raw`((?:"(?:[^"]|"")+"|[A-Za-z_][A-Za-z0-9_$]*)(?:\s*\.\s*(?:"(?:[^"]|"")+"|[A-Za-z_][A-Za-z0-9_$]*))*)`;
const SQL_KIND = String.raw`(?:TABLE|(?:UNIQUE\s+)?INDEX|TYPE|FUNCTION|PROCEDURE|(?:CONSTRAINT\s+)?TRIGGER|(?:MATERIALIZED\s+)?VIEW|SEQUENCE|DOMAIN|POLICY|RULE)`;

/** The parts of a possibly qualified, possibly quoted name, unquoted; unquoted parts folded. */
function nameParts(text) {
  const parts = [];
  for (const [, quoted, bare] of text.matchAll(/"((?:[^"]|"")+)"|([A-Za-z_][A-Za-z0-9_$]*)/g)) {
    parts.push(quoted === undefined ? bare.toLowerCase() : quoted.replaceAll('""', '"'));
  }
  return parts;
}
/** An object's own name: the last part, its schema dropped (each service owns one). */
const objectName = (text) => nameParts(text).at(-1);

/**
 * A forward migration's statements, read as Prisma's deploy ran it: with
 * standard_conforming_strings on, so a backslash in a plain string is only a character
 * (which `lexSql` reports, for the down files it vets). Anything else it cannot read
 * throws: then nothing can be said about what the migration changes.
 */
function lexedStatements(sql, what) {
  const lexed = lexSql(sql);
  const problems = lexed.problems.filter(
    (problem) => !problem.startsWith('a backslash inside an ordinary'),
  );
  if (problems.length > 0) {
    throw new Error(`${what} cannot be read as SQL: ${problems.join('; ')}`);
  }
  return lexed.statements;
}

/**
 * What a migration creates: every object a `CREATE [OR REPLACE] <kind>` names, every
 * constraint an `ADD CONSTRAINT` names, and `table.column` for every `ADD COLUMN`.
 */
export function objectsCreated(sql, what = 'migration.sql') {
  const created = new Set();
  for (const statement of lexedStatements(sql, what)) {
    const create = new RegExp(
      String.raw`^CREATE\s+(?:OR\s+REPLACE\s+)?${SQL_KIND}\s+(?:CONCURRENTLY\s+)?(?:IF\s+NOT\s+EXISTS\s+)?${SQL_NAME}`,
      'i',
    ).exec(statement);
    if (create) created.add(objectName(create[1]));
    for (const [, name] of statement.matchAll(
      new RegExp(String.raw`\bADD\s+CONSTRAINT\s+${SQL_NAME}`, 'gi'),
    )) {
      created.add(objectName(name));
    }
    const table = new RegExp(
      String.raw`^ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?${SQL_NAME}`,
      'i',
    ).exec(statement);
    if (table) {
      for (const [, column] of statement.matchAll(
        new RegExp(String.raw`\bADD\s+COLUMN\s+(?:IF\s+NOT\s+EXISTS\s+)?${SQL_NAME}`, 'gi'),
      )) {
        created.add(`${objectName(table[1])}.${objectName(column)}`);
      }
    }
  }
  return created;
}

/**
 * What a migration changes of objects that exist before it: every object a
 * `CREATE OR REPLACE`, `ALTER`, `DROP` or `COMMENT ON` names, every table a trigger,
 * index, policy or rule is created `ON`, every constraint named anywhere, and
 * `table.column` for a column it alters, drops, renames or comments on.
 */
export function objectsRedefined(sql, what = 'migration.sql') {
  const touched = new Set();
  for (const statement of lexedStatements(sql, what)) {
    const head = new RegExp(
      String.raw`^(?:CREATE\s+OR\s+REPLACE|ALTER|DROP|COMMENT\s+ON)\s+${SQL_KIND}\s+(?:CONCURRENTLY\s+)?(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?${SQL_NAME}`,
      'i',
    ).exec(statement);
    if (head) touched.add(objectName(head[1]));
    const column = new RegExp(String.raw`^COMMENT\s+ON\s+COLUMN\s+${SQL_NAME}`, 'i').exec(
      statement,
    );
    if (column) {
      const parts = nameParts(column[1]);
      touched.add(parts.at(-2));
      touched.add(`${parts.at(-2)}.${parts.at(-1)}`);
    }
    if (/^(?:CREATE|COMMENT)\b/i.test(statement)) {
      for (const [, table] of statement.matchAll(
        new RegExp(String.raw`\bON\s+(?:ONLY\s+)?${SQL_NAME}`, 'gi'),
      )) {
        touched.add(objectName(table));
      }
    }
    for (const [, name] of statement.matchAll(
      new RegExp(String.raw`\bCONSTRAINT\s+(?:IF\s+EXISTS\s+)?${SQL_NAME}`, 'gi'),
    )) {
      touched.add(objectName(name));
    }
    const table = new RegExp(
      String.raw`^ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?${SQL_NAME}`,
      'i',
    ).exec(statement);
    if (table) {
      for (const [, name] of statement.matchAll(
        new RegExp(
          String.raw`\b(?:ALTER|DROP|RENAME)\s+COLUMN\s+(?:IF\s+EXISTS\s+)?${SQL_NAME}`,
          'gi',
        ),
      )) {
        touched.add(`${objectName(table[1])}.${objectName(name)}`);
      }
    }
  }
  return touched;
}

const LEDGER_WRITE =
  /\b(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM|TRUNCATE(?:\s+TABLE)?)\s+(?:ONLY\s+)?(?:"?[A-Za-z_][A-Za-z0-9_]*"?\s*\.\s*)?"?_prisma_migrations\b/gi;
/** The one ledger write a probe may make: dropping the rows a resolved failure left. */
const ROLLED_BACK_CLEANUP =
  /^DELETE\s+FROM\s+"?_prisma_migrations"?\s+WHERE\s+(?:(?!\bOR\b)[\s\S])*\bAND\s+rolled_back_at\s+IS\s+NOT\s+NULL$/i;

/** Whether a SQL step writes the ledger in any way but the rolled-back cleanup. */
function writesLedger(sql) {
  const written = [...sql.matchAll(LEDGER_WRITE)].length;
  if (written === 0) return false;
  const lexed = lexSql(sql);
  if (lexed.problems.length > 0) return true;
  // A write inside a DO body is invisible to the lexer, so counted on the raw text:
  // every one must be a top-level cleanup statement.
  return (
    lexed.statements.filter((statement) => ROLLED_BACK_CLEANUP.test(statement)).length !== written
  );
}

/**
 * Every problem with a rollback's steps, as the ledger they leave tells it (see the
 * section comment), and for each down step the newer migrations it leaves applied.
 *
 * `migrations` is the service's migration directory, sorted; `readSql(name)` returns a
 * migration's migration.sql (and throws if there is none).
 *
 * @returns {{ problems: string[], keptApplied: Map<number, string[]> }}
 */
export function downChainProblems(dataRollback, migrations, readSql) {
  const problems = [];
  const keptApplied = new Map();
  const known = new Set(migrations);
  const applied = new Set(migrations);
  let unresolvedFailure = false;
  const sqlOf = new Map();
  const read = (name) => {
    if (!sqlOf.has(name)) sqlOf.set(name, readSql(name));
    return sqlOf.get(name);
  };
  const created = (name) => objectsCreated(read(name), `${name}/migration.sql`);
  const redefined = (name) => objectsRedefined(read(name), `${name}/migration.sql`);

  for (const [index, step] of dataRollback.steps.entries()) {
    const where = `step ${index + 1} ("${step.label}")`;
    if (
      step.refusalFixture &&
      (!step.mustFail ||
        !step.runDownScript ||
        (Array.isArray(step.runDownScript) && step.runDownScript.length !== 1))
    ) {
      problems.push(`${where}: a refusal fixture requires a single down that must fail`);
      continue;
    }
    if (step.runDownScript) {
      const chain = Array.isArray(step.runDownScript)
        ? step.runDownScript
        : [dataRollback.migration];
      if (chain.length === 0) {
        problems.push(`${where}: a down chain names no migration`);
        continue;
      }
      if (unresolvedFailure) {
        problems.push(
          `${where}: a down while a failed deploy is unresolved — which migrations that deploy applied cannot be told`,
        );
        continue;
      }
      const unknown = chain.filter((name) => !known.has(name));
      if (unknown.length > 0) {
        problems.push(`${where}: no such migration: ${unknown.join(', ')}`);
        continue;
      }
      const notApplied = chain.filter((name) => !applied.has(name));
      if (notApplied.length > 0) {
        problems.push(
          `${where}: rolls back ${notApplied.join(', ')}, which is not applied at that point`,
        );
        continue;
      }
      if (chain.some((name, at) => at > 0 && chain[at - 1] <= name)) {
        problems.push(`${where}: a down chain runs newest first: ${chain.join(', ')}`);
        continue;
      }
      const oldest = chain.at(-1);
      const kept = migrations.filter(
        (name) => name > oldest && applied.has(name) && !chain.includes(name),
      );
      // A refusal must change nothing (the runner proves it), so it leaves the ledger as it was.
      if (step.mustFail) continue;
      keptApplied.set(index, kept);
      for (const newer of kept) {
        const rolledBelow = chain.filter((name) => name < newer);
        const ours = new Set(rolledBelow.flatMap((name) => [...created(name)]));
        const lost = [...redefined(newer)].filter((object) => ours.has(object)).sort();
        if (lost.length > 0) {
          problems.push(
            `${where}: rolls back ${rolledBelow.join(', ')} while ${newer} stays applied, and ` +
              `${newer} redefines ${lost.join(', ')}: the re-deploy would skip it and bring those back ` +
              `in their older form. List ${newer} in the chain, before ${rolledBelow[0]}.`,
          );
        }
      }
      for (const name of chain) applied.delete(name);
    } else if (step.reapply) {
      if (unresolvedFailure) {
        problems.push(
          `${where}: a deploy while a failed deploy is unresolved is refused (P3009), not applied`,
        );
        continue;
      }
      for (const name of migrations) applied.add(name);
    } else if (step.deployMustFail) {
      if (unresolvedFailure) continue; // P3009: nothing is applied.
      if (migrations.every((name) => applied.has(name))) {
        problems.push(`${where}: a deploy that must fail, with no migration pending`);
        continue;
      }
      unresolvedFailure = true;
    } else if (step.resolveRolledBack) {
      const name = step.resolveRolledBack;
      if (!unresolvedFailure || !known.has(name) || applied.has(name)) {
        problems.push(
          `${where}: resolves ${name}, which is not a pending migration of a failed deploy`,
        );
        continue;
      }
      // The deploy applied, in order, everything pending before the one that failed.
      for (const earlier of migrations) if (earlier < name) applied.add(earlier);
      unresolvedFailure = false;
    } else if (typeof step.sql === 'string') {
      if (writesLedger(step.sql)) {
        problems.push(
          `${where}: writes _prisma_migrations other than by removing rolled-back rows, so what it leaves applied cannot be told`,
        );
      }
    } else {
      problems.push(`${where}: a step of no known kind`);
    }
  }
  if (unresolvedFailure) {
    problems.push('the rollback ends with a failed deploy unresolved');
  }
  const pending = migrations.filter((name) => !applied.has(name));
  if (pending.length > 0) {
    problems.push(
      `the rollback ends with ${pending.join(', ')} rolled back; the whole-chain reversal starts from every migration applied`,
    );
  }
  return { problems, keptApplied };
}

// ---------------------------------------------------------------------------
// Scratch databases: one per run, marked, dropped only by the run that made it
// ---------------------------------------------------------------------------

/** Every scratch database's name starts with this. */
export const SCRATCH_DATABASE_PREFIX = 'rasta_scratch_';

/** The comment a scratch database carries: `rasta-scratch:<purpose>:<run id>:<created at>`. */
export const SCRATCH_MARKER_PREFIX = 'rasta-scratch:';

const SCRATCH_NAME = /^rasta_scratch_[a-z0-9_]{1,49}$/;
const LABEL = /^[a-z0-9_]{1,24}$/;
const PURPOSE = /^[a-z0-9-]{1,40}$/;
const RUN_ID = /^[a-z0-9]{16}$/;
const MARKER =
  /^rasta-scratch:([a-z0-9-]{1,40}):([a-z0-9]{16}):(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)$/;

/**
 * A new scratch database for this run: a name no other run can hold (the
 * reserved prefix, `label` and a random run id) and the marker it is created
 * with, which repeats that run id and records when it was made.
 *
 * Unique per run on purpose (review of #133, round 2): two runs against one
 * server — two worktrees sharing the development PostgreSQL — must never be
 * able to drop each other's database, and a crash between CREATE and COMMENT
 * must not leave behind a name the next run needs.
 */
export function newScratchDatabase(
  purpose,
  label,
  { now = new Date(), runId = randomRunId() } = {},
) {
  if (typeof label !== 'string' || !LABEL.test(label)) {
    throw new Error(`Not a scratch database label: ${label}`);
  }
  assertPurpose(purpose);
  if (!RUN_ID.test(runId)) throw new Error(`Not a scratch run id: ${runId}`);
  const name = `${SCRATCH_DATABASE_PREFIX}${label}_${runId}`;
  assertScratchDatabaseName(name);
  return { name, marker: `${SCRATCH_MARKER_PREFIX}${purpose}:${runId}:${now.toISOString()}` };
}

function randomRunId() {
  return randomBytes(10).toString('hex').slice(0, 16);
}

function assertScratchDatabaseName(database) {
  if (
    typeof database !== 'string' ||
    !SCRATCH_NAME.test(database) ||
    database === 'postgres' ||
    database.startsWith('template')
  ) {
    throw new Error(`Not a scratch database name: ${database}`);
  }
}

function assertPurpose(purpose) {
  if (typeof purpose !== 'string' || !PURPOSE.test(purpose)) {
    throw new Error(`Not a scratch database purpose: ${purpose}`);
  }
}

function assertScratch(scratch) {
  assertScratchDatabaseName(scratch?.name);
  if (typeof scratch.marker !== 'string' || !MARKER.test(scratch.marker)) {
    throw new Error(`Not a scratch database marker: ${scratch.marker}`);
  }
}

/**
 * The SQL of one scratch database's life, for a caller that owns it but is not
 * a superuser — the service roles CI verifies as.
 *
 * **Only the run that made it drops it.** `inspect` reads — and changes
 * nothing — whether the database is absent, or carries exactly this run's
 * marker, is owned by this role and is not the one the session is connected
 * to; `prepare` checks the same again before it alters anything. Anything else
 * is refused and left as it is, connectable.
 *
 * **Why not `DROP DATABASE … WITH (FORCE)`.** FORCE must terminate every
 * backend in the database, and a role that is not a superuser may terminate
 * only its own: an autovacuum worker — which a freshly migrated database
 * attracts within a second and which runs under no ordinary role — fails the
 * whole statement with "permission denied to terminate process" (main,
 * cd0c39a; reproduced on PostgreSQL 16.13). Instead, `prepare` closes the
 * database to new connections and terminates only this role's own sessions
 * there, and `drop` is a plain `DROP DATABASE`: PostgreSQL itself signals
 * autovacuum workers and waits up to five seconds for every other backend.
 * Another role's session is waited for, never killed.
 */
export function scratchDatabaseSql(scratch) {
  assertScratch(scratch);
  const { name, marker } = scratch;
  const notOurs = `d.datname = current_database()
      OR pg_get_userbyid(d.datdba) <> current_user
      OR shobj_description(d.oid, 'pg_database') IS DISTINCT FROM '${marker}'`;
  return {
    create: `CREATE DATABASE "${name}" TEMPLATE template1;`,
    mark: `COMMENT ON DATABASE "${name}" IS '${marker}';`,
    inspect: `SELECT CASE
  WHEN d.oid IS NULL THEN 'absent'
  WHEN d.datname = current_database() THEN 'refuse:it is the database this session is connected to'
  WHEN pg_get_userbyid(d.datdba) <> current_user THEN 'refuse:it is owned by another role'
  WHEN shobj_description(d.oid, 'pg_database') IS DISTINCT FROM '${marker}'
    THEN 'refuse:it does not carry this run''s scratch marker'
  ELSE 'marked'
END
FROM (SELECT 1) AS one LEFT JOIN pg_database AS d ON d.datname = '${name}';`,
    prepare: `DO $drop$
DECLARE
  d record;
BEGIN
  SELECT oid, datname, datdba INTO d FROM pg_database WHERE datname = '${name}';
  IF NOT FOUND THEN
    RETURN;
  END IF;
  IF ${notOurs} THEN
    RAISE EXCEPTION 'rasta-scratch: refusing to touch database %: not this run''s scratch database', '${name}';
  END IF;
  EXECUTE format('ALTER DATABASE %I ALLOW_CONNECTIONS false', '${name}');
  PERFORM pg_terminate_backend(pid)
    FROM pg_stat_activity
   WHERE datname = '${name}' AND usename = current_user AND pid <> pg_backend_pid();
END
$drop$;`,
    drop: `DROP DATABASE IF EXISTS "${name}";`,
  };
}

/**
 * The SQLSTATE of the error psql reported, from the structured field — never
 * the message text, which is localized and may contain anything, a database
 * name included. Needs `VERBOSITY=verbose`, where an error line is
 * `<severity>:  <SQLSTATE>: <message>`; the severity is localized, the code
 * is not. Notices and warnings (classes 00 and 01) are skipped.
 */
export function sqlstateFrom(stderr) {
  let found = null;
  for (const match of String(stderr ?? '').matchAll(/^[^\s:]+:\s+([0-9A-Z]{5}):/gm)) {
    const code = match[1];
    if (!code.startsWith('00') && !code.startsWith('01')) found = code;
  }
  return found;
}

/**
 * Runs one SQL script with psql against `url`'s database. Returns
 * `{ ok, stdout, output, sqlstate }`; `stdout` is unaligned tuples only.
 */
export function psqlRunner(url) {
  const { target, env } = libpqInvocation(url);
  return (script) => {
    const result = spawnSync(
      'psql',
      [target, '-X', '-q', '-At', '-v', 'ON_ERROR_STOP=1', '-v', 'VERBOSITY=verbose', '-c', script],
      { encoding: 'utf8', env: { ...process.env, ...env } },
    );
    const stdout = result.stdout ?? '';
    const stderr = result.stderr ?? (result.error ? String(result.error) : '');
    return {
      ok: result.status === 0,
      stdout,
      output: `${stdout}${stderr}`,
      sqlstate: result.status === 0 ? null : sqlstateFrom(stderr),
    };
  };
}

/**
 * The first line of a down.sql that must run outside a transaction (`DROP INDEX
 * CONCURRENTLY`, …). Such a file is run with plain `--file` and must be safe to
 * run again — see `downFileProblems`.
 */
export const NO_TRANSACTION_MARKER = '-- rasta:no-transaction';

const IDENTIFIER_CHAR = /[A-Za-z0-9_$\u0080-￿]/;
const DOLLAR_QUOTE_OPEN = /\$(?:[A-Za-z_\u0080-￿][A-Za-z0-9_\u0080-￿]*)?\$/y;

/**
 * Splits a SQL script into its top-level statements the way PostgreSQL's and psql's lexers see
 * it, so that nothing inside a string, an identifier, a comment or a dollar-quoted body can be
 * mistaken for code, and nothing that is code can hide in one.
 *
 *   - `'…'` strings, with `''` for a quote, and backslash escapes in an `E'…'` string only. A
 *     backslash inside an ordinary `'…'` string is a **problem**: with
 *     `standard_conforming_strings = off` it escapes the next character (`\'` is a quote), so the
 *     server would read the string as closing later than this lexer does, and a COMMIT or `\q`
 *     after it would be hidden (Codex on #237, round 3). The setting itself is refused too
 *     (`downFileMode`), but the lexer does not rely on that;
 *   - `"…"` identifiers, with `""` for a quote (kept verbatim: a name is part of a statement);
 *   - `$$…$$` and `$tag$…$tag$` bodies (a `$` straight after an identifier character is part of
 *     that identifier, not a quote);
 *   - block comments (opened by slash-star), which nest, and `-- …` line comments.
 *
 * Returns `statements` (trimmed, in order: a string is reduced to `''`, a dollar-quoted body to
 * `$$`, a comment to a space), `metaCommands` (every backslash met in code — psql would run it as
 * a command, outside the server's SQL altogether) and `problems` (an unterminated string,
 * identifier, comment or dollar quote). A script with a problem is never to be run.
 */
export function lexSql(sql) {
  return splitSql(sql, false);
}

// The rollback contract also needs the actual ledger literal and DO body.
// Retain them only there, without changing how statements are separated.
function splitSql(sql, keepLiterals) {
  const statements = [];
  const metaCommands = [];
  const problems = [];
  let current = '';
  let i = 0;
  let dollarEnd = -1;
  const length = sql.length;
  const flush = () => {
    const statement = current.trim();
    if (statement) statements.push(statement);
    current = '';
  };
  const continuesIdentifier = (at) =>
    at >= 0 && at !== dollarEnd - 1 && IDENTIFIER_CHAR.test(sql[at] ?? '');

  while (i < length) {
    const c = sql[i];
    const next = sql[i + 1];

    if (c === '-' && next === '-') {
      while (i < length && sql[i] !== '\n') i += 1;
      current += ' ';
      continue;
    }

    if (c === '/' && next === '*') {
      let depth = 1;
      i += 2;
      while (i < length && depth > 0) {
        if (sql[i] === '/' && sql[i + 1] === '*') {
          depth += 1;
          i += 2;
        } else if (sql[i] === '*' && sql[i + 1] === '/') {
          depth -= 1;
          i += 2;
        } else {
          i += 1;
        }
      }
      if (depth > 0) problems.push('an unterminated /* comment');
      current += ' ';
      continue;
    }

    if (c === "'") {
      const start = i;
      const escapes = /[eE]/.test(sql[i - 1] ?? '') && !continuesIdentifier(i - 2);
      let closed = false;
      let backslash = false;
      i += 1;
      while (i < length) {
        if (escapes && sql[i] === '\\') {
          i += 2;
        } else if (!escapes && sql[i] === '\\') {
          backslash = true;
          i += 1;
        } else if (sql[i] === "'" && sql[i + 1] === "'") {
          i += 2;
        } else if (sql[i] === "'") {
          i += 1;
          closed = true;
          break;
        } else {
          i += 1;
        }
      }
      if (!closed) problems.push('an unterminated string');
      if (backslash) {
        problems.push(
          "a backslash inside an ordinary '…' string (write E'…' if an escape is meant; the " +
            'meaning of a plain string depends on standard_conforming_strings)',
        );
      }
      current += keepLiterals ? sql.slice(start, i) : "''";
      continue;
    }

    if (c === '"') {
      let name = '"';
      let closed = false;
      i += 1;
      while (i < length) {
        if (sql[i] === '"' && sql[i + 1] === '"') {
          name += '""';
          i += 2;
        } else if (sql[i] === '"') {
          name += '"';
          i += 1;
          closed = true;
          break;
        } else {
          name += sql[i];
          i += 1;
        }
      }
      if (!closed) problems.push('an unterminated "identifier"');
      current += name;
      continue;
    }

    if (c === '$' && !continuesIdentifier(i - 1)) {
      DOLLAR_QUOTE_OPEN.lastIndex = i;
      const open = DOLLAR_QUOTE_OPEN.exec(sql);
      if (open) {
        const start = i;
        const end = sql.indexOf(open[0], i + open[0].length);
        if (end < 0) {
          problems.push(`an unterminated ${open[0]} quote`);
          i = length;
        } else {
          i = end + open[0].length;
        }
        dollarEnd = i;
        current += keepLiterals ? sql.slice(start, i) : '$$';
        continue;
      }
    }

    if (c === '\\') {
      const lineStart = sql.lastIndexOf('\n', i) + 1;
      const lineEnd = sql.indexOf('\n', i);
      metaCommands.push(sql.slice(lineStart, lineEnd < 0 ? length : lineEnd).trim());
    }

    if (c === ';') {
      flush();
    } else {
      current += c;
    }
    i += 1;
  }
  flush();
  return { statements, metaCommands, problems };
}

const TRANSACTION_CONTROL =
  /^(BEGIN|START\s+TRANSACTION|COMMIT|END|ROLLBACK|ABORT|SAVEPOINT|RELEASE|PREPARE\s+TRANSACTION)\b/i;
const LEDGER_DELETE = /^DELETE\s+FROM\s+"_prisma_migrations"\s+WHERE\s+"migration_name"\s*=\s*''$/i;
/** An index name, plain or quoted, with an optional schema before it. */
const INDEX_NAME = String.raw`(?:(?:[a-z_][a-z0-9_$]*|"[^"]+")\.)?(?:[a-z_][a-z0-9_$]*|"[^"]+")`;
/**
 * The only statements a no-transaction file may hold besides its one final ledger DELETE: one
 * that does nothing, or finishes the job, when run again.
 *
 * No `CREATE INDEX`, in any form (Codex on #237, round 3): `CREATE INDEX CONCURRENTLY IF NOT
 * EXISTS` that fails part-way leaves an INVALID index, a retry skips it as "already there", and
 * the ledger row is deleted all the same — the index is then neither valid nor rebuilt.
 */
const NO_TRANSACTION_ALLOWED = [
  new RegExp(`^DROP\\s+INDEX\\s+CONCURRENTLY\\s+IF\\s+EXISTS\\s+${INDEX_NAME}$`, 'i'),
];

/**
 * The two settings that change how psql's and the server's lexers read a string. A down file has
 * no business with either, so their names are refused anywhere in the file — in code, in a string
 * or dollar-quoted body (`set_config(…)`), in a comment — rather than argued about case by case.
 */
const STRING_LEXING_SETTINGS = /\b(?:standard_conforming_strings|backslash_quote)\b/i;

/**
 * How a down.sql is to be run, and what is wrong with it for that mode.
 * Returns `{ mode, problems }`, `mode` being one of
 *
 *   `single-transaction` — the default: `psql --single-transaction`, the whole file
 *                          atomic, `SET LOCAL` effective, no partial rollback;
 *   `own-transaction`    — the file is itself `BEGIN; … COMMIT;` as a whole. Run with
 *                          plain `--file`: under `--single-transaction` its COMMIT would
 *                          end psql's transaction early, and a statement after it would
 *                          then run on its own;
 *   `no-transaction`     — the first line is `-- rasta:no-transaction`: for a statement
 *                          that cannot run in a transaction. Run with plain `--file`,
 *                          so it must be safe to run again.
 */
export function downFileMode(sql) {
  const lexed = lexSql(sql);
  const { statements } = lexed;
  const problems = [
    ...lexed.problems.map((problem) => `the file has ${problem}`),
    ...lexed.metaCommands.map(
      (line) => `a psql meta-command is not allowed in a down.sql: "${line.slice(0, 60)}"`,
    ),
  ];
  if (STRING_LEXING_SETTINGS.test(sql)) {
    problems.push(
      'a down.sql must not SET, RESET or set_config standard_conforming_strings or backslash_quote ' +
        '(they change how a string is read, so what this check saw is not what would run)',
    );
  }
  const control = statements.filter((statement) => TRANSACTION_CONTROL.test(statement));
  const marked = sql.split('\n', 1)[0].trim() === NO_TRANSACTION_MARKER;
  if (/rasta:no-transaction/.test(sql) && !marked) {
    problems.push(`the ${NO_TRANSACTION_MARKER} marker must be the first line of the file`);
  }

  if (marked) {
    if (control.length > 0) {
      problems.push(
        'a no-transaction file must not contain transaction control (BEGIN, COMMIT, …)',
      );
    }
    // Plain --file: a failure part-way leaves what ran, so what ran must be harmless to run again.
    // An allow-list, not a deny-list: anything not named here is refused.
    const last = statements.at(-1);
    const ledgerLast = last !== undefined && LEDGER_DELETE.test(last);
    if (!ledgerLast) {
      problems.push(
        'a no-transaction file must end with its ledger DELETE, so a failure leaves the row',
      );
    }
    for (const statement of ledgerLast ? statements.slice(0, -1) : statements) {
      if (!NO_TRANSACTION_ALLOWED.some((allowed) => allowed.test(statement))) {
        problems.push(
          `a no-transaction file may hold only DROP INDEX CONCURRENTLY IF EXISTS <name> and its one ` +
            `final ledger DELETE (no CREATE INDEX of any form: a retry would skip an INVALID leftover ` +
            `while the ledger row is gone): "${statement.slice(0, 60)}" is none of them`,
        );
      }
    }
    return { mode: 'no-transaction', problems };
  }

  if (control.length === 0) return { mode: 'single-transaction', problems };

  const wrapped =
    control.length === 2 &&
    /^(BEGIN|START\s+TRANSACTION)\b/i.test(statements[0]) &&
    /^(COMMIT|END)\b/i.test(statements.at(-1));
  if (!wrapped) {
    problems.push(
      'transaction control is allowed only as one BEGIN first and one COMMIT last (the whole file), ' +
        'or not at all; a file that must run outside a transaction declares ' +
        `${NO_TRANSACTION_MARKER} on its first line`,
    );
  }
  return { mode: 'own-transaction', problems };
}

/**
 * Runs one SQL **file** the way the runbook runs a rollback by hand:
 *
 *   psql -X -v ON_ERROR_STOP=1 --single-transaction --file <down.sql>
 *
 * The whole file is one transaction: it applies completely or not at all, so a
 * down that fails on a late statement cannot leave data deleted and the ledger
 * row present, and `SET LOCAL lock_timeout` (which has no effect outside a
 * transaction) works. `-X` keeps a user's `.psqlrc` from changing ON_ERROR_STOP
 * or autocommit.
 *
 * Two kinds of file run with plain `--file` instead, decided by `downFileMode`
 * from the file itself: one that is wrapped in its own `BEGIN … COMMIT` as a
 * whole (its COMMIT would end psql's transaction early, and anything after it
 * would run on its own), and one that declares `-- rasta:no-transaction` on its
 * first line. A file that fits none of the shapes is refused, not run.
 *
 * `schema` becomes the session's `search_path`, as Prisma's `?schema=` does for
 * the commands it runs; psql has no such parameter, and an unqualified name in
 * a down would otherwise resolve against `public`. A separate `-c`, run before
 * the file in the same session, rather than `PGOPTIONS`, which a URL's own
 * `options` parameter would replace.
 */
export function psqlFileRunner(url, schema) {
  if (!/^[a-z_][a-z0-9_]*$/.test(schema)) {
    throw new Error(`psqlFileRunner: "${schema}" is not a plain lowercase identifier`);
  }
  const { target, env } = libpqInvocation(url);
  return (file, refusalFixture) => {
    const { mode, problems } = downFileMode(readFileSync(file, 'utf8'));
    // psql wraps the -c fixture and --file together only in this mode.
    if (refusalFixture) {
      if (mode !== 'single-transaction') {
        return { ok: false, output: 'A refusal fixture requires --single-transaction.' };
      }
      const fixture = lexSql(refusalFixture);
      if (
        fixture.problems.length ||
        fixture.metaCommands.length ||
        !fixture.statements.length ||
        fixture.statements.some((sql) => !/^INSERT\s+INTO\b/i.test(sql))
      ) {
        return { ok: false, output: 'A refusal fixture may only insert synthetic rows.' };
      }
    }
    if (problems.length > 0) {
      return {
        ok: false,
        output: `${file}: not a runnable down.sql:\n  ${problems.join('\n  ')}\n`,
      };
    }
    const result = spawnSync(
      'psql',
      [
        target,
        '-X',
        '-q',
        '-v',
        'ON_ERROR_STOP=1',
        ...(mode === 'single-transaction' ? ['--single-transaction'] : []),
        '-c',
        `SET search_path TO "${schema}"`,
        ...(refusalFixture ? ['-c', refusalFixture] : []),
        '--file',
        file,
      ],
      { encoding: 'utf8', env: { ...process.env, ...env } },
    );
    const stderr = result.stderr ?? (result.error ? String(result.error) : '');
    return { ok: result.status === 0, output: `${result.stdout ?? ''}${stderr}`, mode };
  };
}

/** SQLSTATE 55006 — `object_in_use`: another backend is still in the database after PostgreSQL's own wait. */
const OBJECT_IN_USE = '55006';

/**
 * Creates this run's scratch database and marks it. `run(sql)` executes
 * against a database other than the new one (see `psqlRunner`). If the mark
 * fails, the database this call has just created is dropped again — it is the
 * one case where provenance is certain without the marker — and the result of
 * that cleanup is reported with the failure, never ignored.
 */
export function createScratchDatabase(run, scratch) {
  const sql = scratchDatabaseSql(scratch);
  const created = run(sql.create);
  if (!created.ok) return { ok: false, output: created.output };
  const marked = run(sql.mark);
  if (!marked.ok) {
    const cleaned = run(sql.drop);
    return {
      ok: false,
      output:
        `marking ${scratch.name} failed:\n${marked.output}` +
        (cleaned.ok
          ? `\n(the unmarked database was dropped again)`
          : `\nand dropping the unmarked database failed too — remove ${scratch.name} by hand:\n${cleaned.output}`),
    };
  }
  return { ok: true, output: '' };
}

/**
 * Drops this run's scratch database: `inspect`, and only if it carries this
 * run's marker, `prepare` and `drop` — retrying the drop while another backend
 * is still leaving, decided on SQLSTATE 55006 alone. Returns `{ ok, refused,
 * output, attempts }` and never throws, so a caller's cleanup path can report
 * and carry on. An absent database is `ok` with 0 attempts.
 */
export function dropScratchDatabase(
  run,
  scratch,
  { attempts = 3, pauseMs = 1000, pause = sleepSync } = {},
) {
  const sql = scratchDatabaseSql(scratch);
  const inspected = run(sql.inspect);
  if (!inspected.ok) return { ok: false, refused: false, output: inspected.output, attempts: 0 };
  const state = inspected.stdout.trim();
  if (state === 'absent') return { ok: true, refused: false, output: '', attempts: 0 };
  if (state !== 'marked') {
    return {
      ok: false,
      refused: true,
      output: `refusing to drop "${scratch.name}": ${state.replace(/^refuse:/, '')}`,
      attempts: 0,
    };
  }
  const prepared = run(sql.prepare);
  if (!prepared.ok) return { ok: false, refused: false, output: prepared.output, attempts: 0 };
  let last = { ok: false, output: '' };
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    last = run(sql.drop);
    if (last.ok) return { ok: true, refused: false, output: last.output, attempts: attempt };
    if (last.sqlstate !== OBJECT_IN_USE) {
      return { ok: false, refused: false, output: last.output, attempts: attempt };
    }
    if (attempt < attempts) pause(pauseMs);
  }
  return { ok: false, refused: false, output: last.output, attempts };
}

/**
 * Marked scratch databases older than `maxAgeMs` — a crashed run's leftovers.
 * Read-only: they are reported for a person to remove, never dropped here,
 * since nothing proves the run that made them has finished.
 */
export function staleScratchDatabases(
  run,
  { now = new Date(), maxAgeMs = 24 * 60 * 60 * 1000 } = {},
) {
  const listed = run(`SELECT datname || ' ' || coalesce(shobj_description(oid, 'pg_database'), '')
  FROM pg_database WHERE datname LIKE 'rasta\\_scratch\\_%' ORDER BY datname;`);
  if (!listed.ok) return [];
  const stale = [];
  for (const line of listed.stdout.split('\n')) {
    const [name, marker] = line.trim().split(' ');
    const match = MARKER.exec(marker ?? '');
    if (!name || !match) continue;
    const createdAt = new Date(match[3]);
    if (now.getTime() - createdAt.getTime() > maxAgeMs) stale.push({ name, createdAt: match[3] });
  }
  return stale;
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}
