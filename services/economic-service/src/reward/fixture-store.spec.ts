import { existsSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { runWithContext } from '@rasta/nest-common';
import { organizationId, system } from '../../test/reward-fixture-recovery.fixture';
import {
  createPendingFixtureDirectory,
  openPendingFixtureStore,
  pendingFixtureFile,
} from '../../test/reward-pending-store.fixture';
import { maxPendingFixtureBytes, type PendingFixtureStore } from './fixture-journal';

describe('isolated reward fixture storage', () => {
  let directory: string;
  let store: PendingFixtureStore;
  beforeEach(() => {
    directory = createPendingFixtureDirectory();
    store = openPendingFixtureStore(directory);
  });
  afterEach(() => rmSync(directory, { recursive: true, force: true }));

  it('isolates tenants even when they have identical bytes and share a handle', () => {
    const other = 'ORG-TEST-OTHER';
    const record = 'same';
    runWithContext(system, () => {
      expect(store.create(other, record)).toBe(false);
      expect(store.create(organizationId, record)).toBe(true);
    });
    runWithContext({ ...system, organizationId: other }, () => {
      expect(store.read(organizationId)).toBeNull();
      expect(store.readPurchases(organizationId)).toBeUndefined();
      expect(store.savePurchases(organizationId, record, null, 'other')).toBe(false);
      expect(store.replace(organizationId, record, 'other')).toBe(false);
      expect(store.remove(organizationId, record)).toBe(false);
      expect(store.read(other)).toBeNull();
      expect(store.create(other, record)).toBe(true);
      expect(store.remove(other, record)).toBe(true);
    });
    runWithContext(system, () => {
      expect(openPendingFixtureStore(directory).read(organizationId)).toBe(record);
    });
  });

  it('requires the economic SYSTEM context on each call and refuses non-test processes', () => {
    const denied = () => {
      expect(store.create(organizationId, 'row')).toBe(false);
      expect(store.read(organizationId)).toBeNull();
      expect(store.readPurchases(organizationId)).toBeUndefined();
      expect(store.savePurchases(organizationId, 'row', null, 'other')).toBe(false);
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

  it('requires both the current delivery and purchase version before saving a replacement', () =>
    runWithContext(system, () => {
      const reopened = openPendingFixtureStore(directory);
      expect(store.create(organizationId, 'first')).toBe(true);
      expect(reopened.savePurchases(organizationId, 'first', null, 'grant')).toBe(true);
      expect(store.savePurchases(organizationId, 'first', null, 'stale')).toBe(false);
      expect(store.replace(organizationId, 'first', 'page')).toBe(true);
      expect(reopened.savePurchases(organizationId, 'first', 'grant', 'late')).toBe(false);
      expect(reopened.readPurchases(organizationId)).toBe('grant');
      expect(store.savePurchases(organizationId, 'page', 'grant', 'offset')).toBe(true);
      expect(reopened.remove(organizationId, 'page')).toBe(true);
      expect(store.read(organizationId)).toBeNull();
      expect(store.create(organizationId, 'second')).toBe(true);
      expect(reopened.readPurchases(organizationId)).toBe('offset');
      expect(reopened.savePurchases(organizationId, 'second', 'grant', 'stale')).toBe(false);
      expect(store.readPurchases(organizationId)).toBe('offset');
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
      expect(store.read(organizationId) === exact).toBe(true);
    }));

  it.each(['invalid UTF-8', 'oversize'])(
    'preserves a corrupt %s record without replay or overwrite',
    (kind) =>
      runWithContext(system, () => {
        const raw =
          kind === 'oversize' ? Buffer.alloc(maxPendingFixtureBytes + 1, 'a') : Buffer.from([0xff]);
        const db = new DatabaseSync(join(directory, pendingFixtureFile));
        try {
          db.prepare('INSERT INTO pending (organization_id, record) VALUES (?, ?)').run(
            organizationId,
            raw,
          );
          expect(store.read(organizationId)).toBeNull();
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
