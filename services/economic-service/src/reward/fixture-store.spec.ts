import { once } from 'node:events';
import { existsSync, renameSync, rmSync, statSync, symlinkSync, watch } from 'node:fs';
import { join, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { runWithContext } from '@rasta/nest-common';
import { organizationId, system } from '../../test/reward-fixture-recovery.fixture';
import { startPendingWriter } from '../../test/reward-pending-writer.fixture';
import { maxPendingFixtureBytes, type PendingFixtureStore } from './fixture-journal';
import {
  createPendingFixtureDirectory,
  openPendingFixtureStore,
  pendingFixtureFile,
} from './fixture-store';

describe('isolated reward fixture storage', () => {
  const postings = {
    purchases: { expected: null, record: 'grant' },
    issuances: { expected: null, record: 'award' },
  };
  let directory: string;
  let store: PendingFixtureStore;
  beforeEach(() => {
    directory = createPendingFixtureDirectory();
    store = openPendingFixtureStore(directory);
  });
  afterEach(() => rmSync(directory, { recursive: true, force: true }));

  it('claims an idle scan only over unchanged saved postings and preserves a racing delivery', () =>
    runWithContext(system, () => {
      const purchases = { expected: 'grant', record: 'grant' };
      const issuances = { expected: 'award', record: 'award' };
      const scan = { purchases, issuances, replacePending: 'scan' };
      expect(
        store.savePostings(organizationId, null, { ...postings, replacePending: 'scan' }),
      ).toBe(false);
      expect(store.create(organizationId, 'delivery')).toBe(true);
      expect(store.savePostings(organizationId, 'delivery', postings)).toBe(true);
      expect(store.readIdlePostings?.(organizationId)).toBeNull();
      expect(store.remove(organizationId, 'delivery')).toBe(true);
      expect(store.readIdlePostings?.(organizationId)).toEqual({
        purchases: 'grant',
        issuances: 'award',
      });
      expect(store.savePostings(organizationId, null, { purchases, issuances })).toBe(false);
      expect(store.savePostings(organizationId, null, { purchases, clearPending: true })).toBe(
        false,
      );
      expect(
        store.savePostings(organizationId, null, {
          ...scan,
          purchases: { ...purchases, record: 'unsaved grant' },
        }),
      ).toBe(false);
      expect(
        store.savePostings(organizationId, null, {
          ...scan,
          issuances: { ...issuances, expected: 'stale award' },
        }),
      ).toBe(false);
      expect(store.read(organizationId)).toBeNull();
      expect(openPendingFixtureStore(directory).create(organizationId, 'arrival')).toBe(true);
      expect(store.savePostings(organizationId, null, scan)).toBe(false);
      expect(store.read(organizationId)).toBe('arrival');
      expect(store.readPurchases(organizationId)).toBe('grant');
      expect(store.readIssuances(organizationId)).toBe('award');
    }));

  it('isolates tenants even when they have identical bytes and share a handle', () => {
    const other = 'ORG-TEST-OTHER';
    const record = 'same';
    runWithContext(system, () => {
      expect(store.create(other, record)).toBe(false);
      expect(store.create(organizationId, record)).toBe(true);
      expect(store.savePostings(organizationId, record, postings)).toBe(true);
    });
    runWithContext({ ...system, organizationId: other }, () => {
      const matches = jest.fn(() => true);
      expect(store.confirmPromotion?.(organizationId, 'previous', record, matches)).toBe(false);
      expect(matches).not.toHaveBeenCalled();
      expect(store.read(organizationId)).toBeNull();
      expect(store.readPurchases(organizationId)).toBeUndefined();
      expect(store.readIssuances(organizationId)).toBeUndefined();
      expect(
        store.savePostings(organizationId, record, {
          purchases: { expected: 'grant', record: 'other grant' },
          issuances: { expected: 'award', record: 'other award' },
          clearPending: true,
        }),
      ).toBe(false);
      expect(store.replace(organizationId, record, 'other')).toBe(false);
      expect(store.remove(organizationId, record)).toBe(false);
      expect(store.read(other)).toBeNull();
      expect(store.readPurchases(other)).toBeNull();
      expect(store.readIssuances(other)).toBeNull();
      expect(store.readIdlePostings?.(other)).toEqual({ purchases: null, issuances: null });
      expect(store.create(other, record)).toBe(true);
      expect(
        store.savePostings(other, record, {
          purchases: { expected: null, record: 'other grant' },
          issuances: { expected: null, record: 'other award' },
          clearPending: true,
        }),
      ).toBe(true);
      expect(store.read(other)).toBeNull();
      expect(store.readPurchases(other)).toBe('other grant');
      expect(store.readIssuances(other)).toBe('other award');
    });
    runWithContext(system, () => {
      const reopened = openPendingFixtureStore(directory);
      expect(reopened.readIdlePostings?.(other)).toBeNull();
      expect(reopened.read(organizationId)).toBe(record);
      expect(reopened.readPurchases(organizationId)).toBe('grant');
      expect(reopened.readIssuances(organizationId)).toBe('award');
    });
  });

  it('requires the economic SYSTEM context on each call and refuses non-test processes', () => {
    const denied = () => {
      expect(store.create(organizationId, 'row')).toBe(false);
      expect(store.read(organizationId)).toBeNull();
      expect(store.readPurchases(organizationId)).toBeUndefined();
      expect(store.readIssuances(organizationId)).toBeUndefined();
      expect(store.readIdlePostings?.(organizationId)).toBeNull();
      expect(store.confirmPromotion?.(organizationId, 'previous', 'row', () => true)).toBe(false);
      expect(store.savePostings(organizationId, 'row', postings)).toBe(false);
      expect(store.replace(organizationId, 'row', 'other')).toBe(false);
      expect(store.remove(organizationId, 'row')).toBe(false);
    };
    denied();
    runWithContext(system, () => expect(store.create(organizationId, 'row')).toBe(true));
    runWithContext({ ...system, roles: [] }, denied);
    runWithContext({ ...system, callerService: 'other-service' }, denied);
    const mode = jest.replaceProperty(process, 'env', { NODE_ENV: 'production' });
    try {
      expect(createPendingFixtureDirectory).toThrow('Reward fixtures require test mode');
      runWithContext(system, denied);
    } finally {
      mode.restore();
    }
    runWithContext(system, () => expect(store.read(organizationId)).toBe('row'));
  });

  it('matches every byte across independent handles and cannot remove a replacement', () =>
    runWithContext(system, () => {
      const current = 'پاداش\u0000۲';
      const stale = 'پاداش\u0000۱';
      const reopened = openPendingFixtureStore(directory);
      expect(store.create(organizationId, stale)).toBe(true);
      expect(reopened.create(organizationId, current)).toBe(false);
      expect(reopened.read(organizationId)).toBe(stale);
      expect(reopened.replace(organizationId, stale, current)).toBe(true);
      expect(store.replace(organizationId, stale, 'lost update')).toBe(false);
      expect(store.remove(organizationId, stale)).toBe(false);
      expect(store.read(organizationId)).toBe(current);
      expect(store.remove(organizationId, current)).toBe(true);
      expect(reopened.remove(organizationId, current)).toBe(false);
    }));

  it.each(['advance', 'clear'])('rolls back an interrupted pending %s on reopen', (action) =>
    runWithContext(system, async () => {
      expect(store.create(organizationId, 'first')).toBe(true);
      expect(
        store.savePostings(organizationId, 'first', { ...postings, replacePending: 'second' }),
      ).toBe(true);
      const write = {
        kind: 'postings',
        pending: 'second',
        changes: {
          purchases: { expected: 'grant', record: 'offset' },
          issuances: { expected: 'award', record: 'revocation' },
          ...(action === 'clear' ? { clearPending: true as const } : { replacePending: 'third' }),
        },
      } as const;

      // The reader lets SQLite write its rollback journal but prevents commit.
      // Interrupt only the disposable writer, after its first journal write.
      const file = join(directory, pendingFixtureFile);
      const journal = file + '-journal';
      const reader = new DatabaseSync(file, { readOnly: true });
      try {
        reader.exec('BEGIN');
        expect(
          reader.prepare('SELECT 1 FROM pending WHERE organization_id = ?').get(organizationId),
        ).toBeDefined();
        const watcher = watch(directory);
        try {
          const writer = startPendingWriter(directory, write);
          watcher.on('change', (_event, name) => {
            if (
              name === pendingFixtureFile + '-journal' &&
              statSync(journal, { throwIfNoEntry: false })?.size
            )
              writer.kill('SIGKILL');
          });
          expect(await once(writer, 'exit')).toEqual([null, 'SIGKILL']);
          expect(statSync(journal).size).toBeGreaterThan(0);
        } finally {
          watcher.close();
        }
      } finally {
        reader.close();
      }

      const reopened = openPendingFixtureStore(directory);
      expect(reopened.read(organizationId)).toBe('second');
      expect(reopened.readPurchases(organizationId)).toBe('grant');
      expect(reopened.readIssuances(organizationId)).toBe('award');
      const retry = startPendingWriter(directory, write);
      expect(await once(retry, 'exit')).toEqual([0, null]);
      expect(store.replace(organizationId, 'second', 'stale')).toBe(false);
      expect(store.remove(organizationId, 'second')).toBe(false);
      expect(store.savePostings(organizationId, 'second', write.changes)).toBe(false);
      expect(store.read(organizationId)).toBe(action === 'clear' ? null : 'third');
      expect(store.readPurchases(organizationId)).toBe('offset');
      expect(store.readIssuances(organizationId)).toBe('revocation');
    }),
  );

  it('compares the delivery and both histories atomically, preserving disabled streams', () =>
    runWithContext(system, () => {
      const reopened = openPendingFixtureStore(directory);
      const purchases = { expected: 'grant', record: 'offset' };
      const issuances = { expected: 'award', record: 'revocation' };
      expect(store.create(organizationId, 'first')).toBe(true);
      expect(reopened.savePostings(organizationId, 'first', postings)).toBe(true);
      const finish = { ...postings, clearPending: true } as const;
      expect(store.savePostings(organizationId, 'first', { ...finish, purchases })).toBe(false);
      expect(store.savePostings(organizationId, 'first', { ...finish, issuances })).toBe(false);
      expect(store.replace(organizationId, 'first', 'page')).toBe(true);
      expect(
        reopened.savePostings(organizationId, 'first', {
          purchases,
          issuances,
          clearPending: true,
        }),
      ).toBe(false);
      expect(reopened.readPurchases(organizationId)).toBe('grant');
      expect(reopened.readIssuances(organizationId)).toBe('award');
      expect(store.savePostings(organizationId, 'page', { purchases, clearPending: true })).toBe(
        true,
      );
      expect(store.read(organizationId)).toBeNull();
      expect(store.create(organizationId, 'second')).toBe(true);
      expect(reopened.readPurchases(organizationId)).toBe('offset');
      expect(reopened.savePostings(organizationId, 'second', { purchases, issuances })).toBe(false);
      expect(
        reopened.savePostings(organizationId, 'second', {
          issuances: { ...issuances, record: null },
        }),
      ).toBe(false);
      expect(store.readIssuances(organizationId)).toBe('award');
      expect(reopened.savePostings(organizationId, 'second', { issuances })).toBe(true);
      expect(store.readIssuances(organizationId)).toBe('revocation');
      expect(store.readPurchases(organizationId)).toBe('offset');
    }));

  it('rejects malformed or conflicting changes without saving their valid peers', () =>
    runWithContext(system, () => {
      expect(store.create(organizationId, 'first')).toBe(true);
      expect(store.savePostings(organizationId, 'first', { clearPending: true })).toBe(false);
      for (const invalid of [
        { ...postings, issuances: null, replacePending: 'second' },
        { ...postings, replacePending: null },
        { ...postings, replacePending: 'second', clearPending: true },
        { ...postings, clearPending: false },
      ]) {
        // @ts-expect-error A malformed runtime request must fail as a unit.
        expect(store.savePostings(organizationId, 'first', invalid)).toBe(false);
      }
      expect(store.read(organizationId)).toBe('first');
      expect(store.readPurchases(organizationId)).toBeNull();
      expect(store.readIssuances(organizationId)).toBeNull();
    }));

  it('bounds UTF-8 bytes and rejects lossy encodings before comparison', () =>
    runWithContext(system, () => {
      const exact = 'ر'.repeat(maxPendingFixtureBytes / Buffer.byteLength('ر'));
      expect(store.create(organizationId, exact + 'a')).toBe(false);
      expect(store.create(organizationId, '')).toBe(false);
      expect(store.create(organizationId, '\ud800')).toBe(false);
      expect(store.create(organizationId, '\ufffd')).toBe(true);
      expect(store.replace(organizationId, '\ud800', 'other')).toBe(false);
      expect(store.replace(organizationId, '\ufffd', '\ud800')).toBe(false);
      expect(store.replace(organizationId, '\ufffd', exact + 'a')).toBe(false);
      expect(store.remove(organizationId, '\ud800')).toBe(false);
      expect(store.remove(organizationId, '\ufffd')).toBe(true);
      expect(store.create(organizationId, exact)).toBe(true);
      expect(
        store.savePostings(organizationId, exact, {
          ...postings,
          issuances: { expected: null, record: exact + 'a' },
        }),
      ).toBe(false);
      expect(store.readPurchases(organizationId)).toBeNull();
      expect(store.readIssuances(organizationId)).toBeNull();
      expect(store.read(organizationId) === exact).toBe(true);
    }));

  it.each([
    ['invalid UTF-8', Buffer.from([0xff])],
    [
      'oversize',
      Buffer.from(
        JSON.stringify({
          pending: 'first',
          purchases: 'a'.repeat(maxPendingFixtureBytes + 1),
          issuances: null,
        }),
      ),
    ],
    [
      'duplicate history',
      Buffer.from('{"pending":"first","purchases":"grant","purchases":null,"issuances":null}'),
    ],
  ] as const)('preserves a corrupt %s record without replay or overwrite', (_kind, raw) =>
    runWithContext(system, () => {
      const db = new DatabaseSync(join(directory, pendingFixtureFile));
      try {
        db.prepare('INSERT INTO pending (organization_id, record) VALUES (?, ?)').run(
          organizationId,
          raw,
        );
        expect(store.read(organizationId)).toBeNull();
        expect(store.readPurchases(organizationId)).toBeUndefined();
        expect(store.readIssuances(organizationId)).toBeUndefined();
        expect(store.readIdlePostings?.(organizationId)).toBeNull();
        expect(store.confirmPromotion?.(organizationId, 'previous', 'first', () => true)).toBe(
          false,
        );
        expect(store.savePostings(organizationId, 'first', postings)).toBe(false);
        expect(store.remove(organizationId, raw.toString())).toBe(false);
        expect(store.create(organizationId, 'replacement')).toBe(false);
        const row = db
          .prepare('SELECT record = ? AS intact FROM pending WHERE organization_id = ?')
          .get(raw, organizationId);
        expect(row?.intact).toBe(1);
      } finally {
        db.close();
      }
    }),
  );

  it('refuses redirected fixture directories even with a trailing separator', () =>
    runWithContext(system, () => {
      expect(store.create(organizationId, 'first')).toBe(true);
      expect(store.savePostings(organizationId, 'first', postings)).toBe(true);
      const link = directory + '-alias';
      symlinkSync(directory, link, 'dir');
      try {
        for (const path of [link, link + sep]) {
          const redirected = openPendingFixtureStore(path);
          expect(redirected.read(organizationId)).toBeNull();
          expect(redirected.readPurchases(organizationId)).toBeUndefined();
          expect(redirected.readIssuances(organizationId)).toBeUndefined();
          expect(redirected.remove(organizationId, 'first')).toBe(false);
        }
        expect(store.read(organizationId)).toBe('first');
      } finally {
        rmSync(link);
      }
    }));

  it('never initializes an empty replacement when the file is missing', () =>
    runWithContext(system, () => {
      const path = join(directory, pendingFixtureFile);
      renameSync(path, path + '.unavailable');
      expect(store.read(organizationId)).toBeNull();
      expect(store.create(organizationId, 'row')).toBe(false);
      expect(store.remove(organizationId, 'row')).toBe(false);
      expect(existsSync(path)).toBe(false);
    }));
});
