import { isUtf8 } from 'node:buffer';
import { lstatSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isUint8Array } from 'node:util/types';
import { organizationIdSchema } from '@rasta/contracts';
import { z } from 'zod';
import { maxPendingFixtureBytes, type PendingFixtureStore } from '../src/reward/fixture-journal';
import { canAccessPurchaseReservation } from '../src/reward/purchase-reservation.repository';

const prefix = '.reward-fixture-';
const busyTimeoutMs = 2_000;
const privateFileMode = 0o600;
const groupOrOther = 0o077;
export const pendingFixtureFile = 'pending.sqlite';

// Only private, synthetic test fixtures. Reopening must never provision a
// replacement database if the original directory or file has been lost.
function withDatabase<T>(directory: string, operation: (db: DatabaseSync) => T): T {
  if (
    process.env.NODE_ENV !== 'test' ||
    dirname(directory) !== __dirname ||
    !basename(directory).startsWith(prefix)
  )
    throw new Error('Invalid reward fixture directory');
  const file = join(directory, pendingFixtureFile);
  const parent = lstatSync(directory);
  const entry = lstatSync(file);
  if (
    !parent.isDirectory() ||
    !entry.isFile() ||
    entry.nlink !== 1 ||
    ((parent.mode | entry.mode) & groupOrOther) !== 0
  )
    throw new Error('Unsafe reward fixture storage');

  const db = new DatabaseSync(file, { timeout: busyTimeoutMs });
  try {
    db.exec('PRAGMA trusted_schema = OFF; PRAGMA synchronous = EXTRA;');
    return operation(db);
  } finally {
    db.close();
  }
}

/** The test owns this temporary directory and removes it after all restarts. */
export function createPendingFixtureDirectory(): string {
  if (process.env.NODE_ENV !== 'test') throw new Error('Reward fixtures require test mode');
  const directory = mkdtempSync(join(__dirname, prefix));
  try {
    writeFileSync(join(directory, pendingFixtureFile), '', { flag: 'wx', mode: privateFileMode });
    withDatabase(directory, (db) =>
      db.exec(
        'CREATE TABLE pending (organization_id TEXT PRIMARY KEY, record BLOB NOT NULL) STRICT',
      ),
    );
    return directory;
  } catch {
    rmSync(directory, { recursive: true, force: true });
    throw new Error('Cannot initialize reward fixture storage');
  }
}

// Both records share the tenant's existing row. Acknowledging a delivery
// clears only pending. Bound each original record, including embedded NULs.
const record = z
  .string()
  .refine(
    (value) =>
      value.length > 0 &&
      Buffer.byteLength(value) <= maxPendingFixtureBytes &&
      Buffer.from(value).toString() === value,
  );
const fixtureRow = z.strictObject({ pending: record.nullable(), purchases: record.nullable() });
type FixtureRow = z.infer<typeof fixtureRow>;
const empty: FixtureRow = { pending: null, purchases: null };
// A single byte can take six bytes when escaped in JSON.
const maxRowBytes = Buffer.byteLength(JSON.stringify(empty)) + 2 * 6 * maxPendingFixtureBytes;

function load(
  db: DatabaseSync,
  organizationId: string,
): { raw: Uint8Array | null; row: FixtureRow } {
  const result = db
    .prepare(
      'SELECT CASE WHEN length(record) BETWEEN 1 AND ? THEN record END AS record FROM pending WHERE organization_id = ?',
    )
    .get(maxRowBytes, organizationId);
  if (!result) return { raw: null, row: empty };
  const raw = result.record;
  if (!isUint8Array(raw) || !isUtf8(raw)) throw new Error('Invalid reward fixture storage');
  const row = fixtureRow.parse(JSON.parse(Buffer.from(raw).toString()));
  if (!row.pending && !row.purchases) throw new Error('Empty reward fixture storage');
  return { raw, row };
}

/** Each write commits in one SQLite statement. No lock spans owner reads or replay. */
export function openPendingFixtureStore(directory: string): PendingFixtureStore {
  function access<T>(organizationId: string, denied: T, operation: (db: DatabaseSync) => T): T {
    if (
      !organizationIdSchema.safeParse(organizationId).success ||
      !canAccessPurchaseReservation(organizationId)
    )
      return denied;
    try {
      return withDatabase(directory, operation);
    } catch {
      // Storage errors may include private paths or content. Keep the delivery pending.
      return denied;
    }
  }

  function update(organizationId: string, change: (row: FixtureRow) => FixtureRow | null): boolean {
    return access(organizationId, false, (db) => {
      const { raw, row } = load(db, organizationId);
      const next = fixtureRow.safeParse(change(row)).data;
      if (!next) return false;
      if (!next.pending && !next.purchases)
        return (
          raw !== null &&
          db
            .prepare('DELETE FROM pending WHERE organization_id = ? AND record = ?')
            .run(organizationId, raw).changes === 1
        );
      const value = Buffer.from(JSON.stringify(next));
      if (!raw)
        return (
          db
            .prepare(
              'INSERT INTO pending (organization_id, record) VALUES (?, ?) ON CONFLICT(organization_id) DO NOTHING',
            )
            .run(organizationId, value).changes === 1
        );
      return (
        db
          .prepare('UPDATE pending SET record = ? WHERE organization_id = ? AND record = ?')
          .run(value, organizationId, raw).changes === 1
      );
    });
  }

  return {
    read(organizationId) {
      return access(organizationId, null, (db) => load(db, organizationId).row.pending);
    },
    readPurchases(organizationId) {
      return access(organizationId, undefined, (db) => load(db, organizationId).row.purchases);
    },
    create(organizationId, pending) {
      return update(organizationId, (row) =>
        row.pending === null && pending ? { ...row, pending } : null,
      );
    },
    replace(organizationId, expected, pending) {
      return update(organizationId, (row) =>
        row.pending && row.pending === expected && pending ? { ...row, pending } : null,
      );
    },
    remove(organizationId, expected) {
      return update(organizationId, (row) =>
        row.pending && row.pending === expected ? { ...row, pending: null } : null,
      );
    },
    savePurchases(organizationId, pending, expected, purchases) {
      return update(organizationId, (row) =>
        row.pending && row.pending === pending && row.purchases === expected && purchases
          ? { ...row, purchases }
          : null,
      );
    },
  };
}
