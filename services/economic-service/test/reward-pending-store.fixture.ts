import { isUtf8 } from 'node:buffer';
import { lstatSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isUint8Array } from 'node:util/types';
import { organizationIdSchema } from '@rasta/contracts';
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

function bytes(record: string): Buffer | null {
  if (!record || typeof record !== 'string' || Buffer.byteLength(record) > maxPendingFixtureBytes)
    return null;
  const value = Buffer.from(record);
  return value.toString() === record ? value : null;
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

  return {
    read(organizationId) {
      return access(organizationId, null, (db) => {
        const record = db
          .prepare(
            'SELECT record FROM pending WHERE organization_id = ? AND length(record) BETWEEN 1 AND ?',
          )
          .get(organizationId, maxPendingFixtureBytes)?.record;
        return isUint8Array(record) && isUtf8(record) ? Buffer.from(record).toString() : null;
      });
    },
    create(organizationId, record) {
      return access(organizationId, false, (db) => {
        const value = bytes(record);
        if (!value) return false;
        return (
          db
            .prepare(
              'INSERT INTO pending (organization_id, record) VALUES (?, ?) ON CONFLICT(organization_id) DO NOTHING',
            )
            .run(organizationId, value).changes === 1
        );
      });
    },
    replace(organizationId, expected, record) {
      return access(organizationId, false, (db) => {
        const previous = bytes(expected);
        const next = bytes(record);
        if (!previous || !next) return false;
        return (
          db
            .prepare('UPDATE pending SET record = ? WHERE organization_id = ? AND record = ?')
            .run(next, organizationId, previous).changes === 1
        );
      });
    },
    remove(organizationId, expected) {
      return access(organizationId, false, (db) => {
        const value = bytes(expected);
        if (!value) return false;
        return (
          db
            .prepare('DELETE FROM pending WHERE organization_id = ? AND record = ?')
            .run(organizationId, value).changes === 1
        );
      });
    },
  };
}
