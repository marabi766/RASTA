import { isUtf8 } from 'node:buffer';
import { lstatSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isUint8Array } from 'node:util/types';
import { organizationIdSchema } from '@rasta/contracts';
import { z } from 'zod';
import { moduleSelected } from '../config/province-profile';
import {
  maxPendingFixtureBytes,
  type PendingFixtureStore,
  RewardFixtureJournal,
} from './fixture-journal';
import type { FixtureEnv } from './fixture-recovery';
import { canAccessPurchaseReservation } from './purchase-reservation.repository';

// Keep the same private fixture location across source and compiled test runs.
const fixtureRoot = resolve(__dirname, '../../test');
const prefix = '.reward-fixture-';
const busyTimeoutMs = 2_000;
const privateFileMode = 0o600;
const groupOrOther = 0o077;
export const pendingFixtureFile = 'pending.sqlite';

// Only private, synthetic test fixtures. Reopening must never provision a
// replacement database if the original directory or file has been lost.
function withDatabase<T>(directory: string, operation: (db: DatabaseSync) => T): T {
  // Only accept the exact handle returned by createPendingFixtureDirectory.
  // A trailing separator can make lstat follow a directory symlink.
  if (
    process.env.NODE_ENV !== 'test' ||
    directory !== join(fixtureRoot, basename(directory)) ||
    !basename(directory).startsWith(prefix) ||
    !lstatSync(fixtureRoot).isDirectory()
  )
    throw new Error('Invalid reward fixture directory');
  const parent = lstatSync(directory);
  if (!parent.isDirectory() || (parent.mode & groupOrOther) !== 0)
    throw new Error('Unsafe reward fixture directory');
  const file = join(directory, pendingFixtureFile);
  const entry = lstatSync(file);
  if (!entry.isFile() || entry.nlink !== 1 || (entry.mode & groupOrOther) !== 0)
    throw new Error('Unsafe reward fixture storage');

  const db = new DatabaseSync(file, { timeout: busyTimeoutMs });
  try {
    db.exec('PRAGMA trusted_schema = OFF; PRAGMA synchronous = EXTRA;');
    return operation(db);
  } finally {
    db.close();
  }
}

/** Explicit opt-in for synthetic data. Retain the returned directory across
 * restarts and remove it only when the fixture is finished. */
export function createPendingFixtureDirectory(): string {
  if (process.env.NODE_ENV !== 'test') throw new Error('Reward fixtures require test mode');
  let directory: string | undefined;
  try {
    if (!lstatSync(fixtureRoot).isDirectory()) throw new Error('Invalid reward fixture root');
    directory = mkdtempSync(join(fixtureRoot, prefix));
    writeFileSync(join(directory, pendingFixtureFile), '', { flag: 'wx', mode: privateFileMode });
    withDatabase(directory, (db) =>
      db.exec(
        'CREATE TABLE pending (organization_id TEXT PRIMARY KEY, record BLOB NOT NULL) STRICT',
      ),
    );
    return directory;
  } catch {
    if (directory) rmSync(directory, { recursive: true, force: true });
    throw new Error('Cannot initialize reward fixture storage');
  }
}

// All records share the tenant's existing row. Acknowledging a delivery
// clears only pending. Bound each original record, including embedded NULs.
const record = z
  .string()
  .refine(
    (value) =>
      value.length > 0 &&
      Buffer.byteLength(value) <= maxPendingFixtureBytes &&
      Buffer.from(value).toString() === value,
  );
const fixtureRow = z.strictObject({
  pending: record.nullable(),
  purchases: record.nullable(),
  issuances: record.nullable(),
  refunds: record.optional(),
});
const postingChange = z.strictObject({
  expected: z.string().nullable(),
  record: z.string().nullable(),
});
const postingChanges = z.strictObject({
  purchases: postingChange.optional(),
  issuances: postingChange.optional(),
  refunds: postingChange.optional(),
  replacePending: z.string().optional(),
  clearPending: z.literal(true).optional(),
});
type FixtureRow = z.infer<typeof fixtureRow>;
const empty: FixtureRow = { pending: null, purchases: null, issuances: null };
// A single byte can take six bytes when escaped in JSON.
const maxRowBytes =
  Buffer.byteLength(JSON.stringify({ ...empty, refunds: null })) +
  Object.keys(fixtureRow.shape).length * 6 * maxPendingFixtureBytes;

function withRefunds(row: FixtureRow, refunds: string | null | undefined): FixtureRow {
  if (refunds === null) delete row.refunds;
  else if (refunds !== undefined) row.refunds = refunds;
  return row;
}

function isEmpty(row: FixtureRow): boolean {
  return Object.values(row).every((value) => value === null);
}

function nextPending(
  pending: string | null,
  changes: z.infer<typeof postingChanges>,
): string | null {
  return changes.clearPending ? null : (changes.replacePending ?? pending);
}

/** Recovery may only follow the revision it discovered and its own committed
 * checkpoints and promotions. A different worker can finish and stage new
 * work while we restore the posting histories. Leave that work for discovery. */
function recoveryView(
  store: PendingFixtureStore,
  organizationId: string,
  pending: string | null,
): PendingFixtureStore {
  let expected = pending;
  let attempted: string | undefined;
  return {
    read: (id) => (id === organizationId && store.read(id) === expected ? expected : null),
    readPurchases: (id) => (id === organizationId ? store.readPurchases(id) : undefined),
    readRefunds: (id) => (id === organizationId ? store.readRefunds?.(id) : undefined),
    readIssuances: (id) => (id === organizationId ? store.readIssuances(id) : undefined),
    // A recovery journal can only change work together with its posting evidence.
    create: () => false,
    replace: () => false,
    remove: () => false,
    saveRevocations: (id, head, reconcile) =>
      id === organizationId && head === expected && !!store.saveRevocations?.(id, head, reconcile),
    savePostings(id, head, changes) {
      if (id !== organizationId || head !== expected) return false;
      attempted = changes.replacePending;
      if (!store.savePostings(id, head, changes)) return false;
      attempted = undefined;
      expected = nextPending(head, changes);
      return true;
    },
    confirmPromotion(id, head, successor, matches) {
      if (
        id !== organizationId ||
        head !== expected ||
        successor !== attempted ||
        !store.confirmPromotion?.(id, head, successor, matches)
      )
        return false;
      attempted = undefined;
      expected = successor;
      return true;
    },
  };
}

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
  const encoded = Buffer.from(raw).toString();
  const row = fixtureRow.parse(JSON.parse(encoded));
  // Duplicate keys could otherwise mask a committed history as an empty one.
  if (isEmpty(row) || JSON.stringify(row) !== encoded)
    throw new Error('Invalid reward fixture storage');
  return { raw, row };
}

export interface LocalPendingFixtureStore extends PendingFixtureStore {
  /** Look up one key only. Return null for denied or idle scopes and
   * undefined for unreadable storage or an incompatible pending journal. */
  recoveryCandidate(
    organizationId: string,
    env: FixtureEnv,
    includePostings: boolean,
  ): { journal: RewardFixtureJournal; kind: 'pending' | 'postings' } | null | undefined;
}

/** Pass explicitly to RewardFixtureJournal for local tests. Each mutation
 * compares the whole tenant row and commits in one SQLite statement. No lock
 * spans owner reads or replay. Opening a handle never creates a database. */
export function openPendingFixtureStore(directory: string): LocalPendingFixtureStore {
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

  function update(
    organizationId: string,
    change: (row: FixtureRow) => FixtureRow | null,
    mode: 'optimistic' | 'immediate' = 'optimistic',
  ): boolean {
    function write(db: DatabaseSync): boolean {
      const { raw, row } = load(db, organizationId);
      const next = fixtureRow.safeParse(change(row)).data;
      if (!next) return false;
      if (isEmpty(next))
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
    }
    return access(organizationId, false, (db) => {
      if (mode === 'optimistic') return write(db);
      // Only a lost claim needs a stable winner while its evidence is checked.
      // No owner reads or other asynchronous work inside this transaction.
      db.exec('BEGIN IMMEDIATE');
      try {
        const saved = write(db);
        db.exec('COMMIT');
        return saved;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    });
  }

  const store: LocalPendingFixtureStore = {
    recoveryCandidate(organizationId, env, includePostings) {
      if (
        process.env.NODE_ENV !== 'test' ||
        env.NODE_ENV !== 'test' ||
        !canAccessPurchaseReservation(organizationId) ||
        !moduleSelected(env.RASTA_PROVINCE_PROFILE, 'rewards')
      )
        return null;
      return access(organizationId, undefined, (db) => {
        const { row } = load(db, organizationId);
        const journal = new RewardFixtureJournal(
          recoveryView(store, organizationId, row.pending),
          env,
        );
        // A rejected revision still occupies the slot and must survive for retry.
        if (row.pending !== null)
          return journal.acceptsPending(organizationId, row.pending)
            ? { journal, kind: 'pending' }
            : undefined;
        return includePostings && journal.acceptsPostings(organizationId, row)
          ? { journal, kind: 'postings' }
          : null;
      });
    },
    read(organizationId) {
      return access(organizationId, null, (db) => load(db, organizationId).row.pending);
    },
    readPurchases(organizationId) {
      return access(organizationId, undefined, (db) => load(db, organizationId).row.purchases);
    },
    readRefunds(organizationId) {
      return access(
        organizationId,
        undefined,
        (db) => load(db, organizationId).row.refunds ?? null,
      );
    },
    readIssuances(organizationId) {
      return access(organizationId, undefined, (db) => load(db, organizationId).row.issuances);
    },
    readIdlePostings(organizationId) {
      return access(organizationId, null, (db) => {
        const { pending, ...snapshot } = load(db, organizationId).row;
        return pending === null ? snapshot : null;
      });
    },
    confirmPromotion(organizationId, previous, successor, matches) {
      if (previous === successor) return false;
      return access(organizationId, false, (db) => {
        const { pending, ...snapshot } = load(db, organizationId).row;
        return pending === successor && matches(snapshot);
      });
    },
    saveRefunds(organizationId, advance) {
      return update(
        organizationId,
        (row) => {
          if (row.pending !== null) return null;
          const refunds = advance(row);
          return refunds ? { ...row, refunds } : null;
        },
        'immediate',
      );
    },
    savePurchase(organizationId, advance, refunds) {
      return update(
        organizationId,
        (row) => {
          if (row.pending !== null) return null;
          const purchases = advance(row);
          return purchases ? withRefunds({ ...row, purchases }, refunds) : null;
        },
        'immediate',
      );
    },
    saveIssuance(organizationId, advance) {
      return update(
        organizationId,
        (row) => {
          if (row.pending !== null) return null;
          const issuances = advance(row);
          return issuances ? { ...row, issuances } : null;
        },
        'immediate',
      );
    },
    create(organizationId, pending, expectEmpty) {
      return update(organizationId, (row) => {
        if (row.pending !== null || !pending) return null;
        if (expectEmpty?.purchases && row.purchases !== null) return null;
        if (expectEmpty?.issuances && row.issuances !== null) return null;
        return { ...row, pending };
      });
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
    saveRevocations(organizationId, pending, reconcile) {
      return update(
        organizationId,
        (row) => {
          if (!pending || row.pending === pending || (!row.pending && !row.issuances)) return null;
          const merged = reconcile(row, row.pending);
          if (!merged || (!row.pending && merged.replacePending)) return null;
          return {
            ...row,
            issuances: merged.issuances,
            pending: merged.replacePending ?? row.pending,
          };
        },
        'immediate',
      );
    },
    savePostings(organizationId, pending, input) {
      return update(organizationId, (row) => {
        if (row.pending !== pending) return null;
        const changes = postingChanges.safeParse(input).data;
        if (!changes?.purchases && !changes?.issuances) return null;
        if (changes.clearPending && changes.replacePending !== undefined) return null;
        // Starting a scan may only claim an idle row with saved postings.
        // A live store ahead of disk cannot publish its changes this way.
        if (
          pending === null &&
          (!changes.replacePending ||
            (!changes.purchases?.expected && !changes.issuances?.expected))
        )
          return null;
        const next = {
          ...row,
          pending: nextPending(row.pending, changes),
        };
        for (const key of ['purchases', 'issuances'] as const) {
          const change = changes[key];
          if (!change) continue;
          if (pending === null && change.record !== row[key]) return null;
          if (row[key] !== change.expected || (row[key] !== null && change.record === null))
            return null;
          next[key] = change.record;
        }
        if (changes.refunds) {
          const { expected, record } = changes.refunds;
          if (!changes.purchases || (row.refunds ?? null) !== expected) return null;
          if (pending === null && record !== expected) return null;
          return withRefunds(next, record);
        }
        return next;
      });
    },
  };
  return store;
}
