import { createSystemContext, runWithContext } from '@rasta/nest-common';
import {
  type IssuanceFixtureDatabase,
  IssuanceFixtureRecovery,
  type IssuanceFixtureStorage,
  issuanceFixtureSchema,
} from './issuance-fixture-recovery';
import { IssuancePostingFixtureStore } from './issuance-posting-simulation';

const organizationId = 'ORG-TEST-BUYER';
const foreign = 'ORG-TEST-OTHER';
const scope = { organizationId, issuanceId: 'test-issuance', beneficiaryUserId: 'USR-TEST-BUYER' };
const target = { ...scope, ruleId: 'test-rule', grantId: 'test-grant' };
const issuedAt = '2026-03-31T23:59:59Z';
const asOf = new Date('2026-04-02T00:00:00Z');
const issued = {
  ...scope,
  kind: 'NEW_SALE',
  issuedAt,
  status: 'ISSUED',
  verified: true,
  simulated: false,
  revokedAt: null,
};
const revoked = { ...issued, status: 'REVOKED', revokedAt: '2026-04-01T00:00:00Z' };
const terms = {
  ...scope,
  ruleId: target.ruleId,
  kind: issued.kind,
  issuedAt,
  validFrom: issuedAt,
  validTo: null,
  periodType: 'MONTH',
  periodKey: '2026-03',
  points: 50,
  periodCap: 80,
  opening: 50,
};
const row = {
  ...target,
  terms,
  triggerEvent: 'FIXTURE_ISSUANCE_NEW_SALE',
  periodKey: terms.periodKey,
  occurredAt: new Date(issuedAt),
  grantedAt: asOf,
  frozenPoints: 30,
  monetised: false,
  creditAmountMinor: 0n,
  journalId: null,
};
const system = createSystemContext({
  organizationId,
  callerService: 'economic-service',
  correlationId: 'test-issuance-recovery',
});
const buyer = {
  ...system,
  authType: 'USER' as const,
  userId: scope.beneficiaryUserId,
  roles: ['DRIVER'],
  platformUserId: true,
};
const refused = { status: 'REFUSED', reason: 'SOURCE_UNCONFIRMED' };
const unavailable = { status: 'REFUSED', reason: 'UPSTREAM_UNAVAILABLE' };
const recovered = { status: 'SIMULATED', addedPoints: -30 };
const offset = { ...scope, ruleId: target.ruleId, revokedAt: revoked.revokedAt, points: -30 };

function fixture(saved: unknown = row) {
  const readIssuance = jest.fn<Promise<unknown>, [string, string]>().mockResolvedValue(revoked);
  const owner = {
    profile: { provinceId: 'test', modules: ['insurance', 'rewards'] },
    readIssuance,
  };
  const lock = jest.fn();
  const offsets: object[] = [];
  const append = jest.fn(async (offset: object): Promise<void> => {
    offsets.push(offset);
  });
  const storage: IssuanceFixtureStorage = {
    withLockedGrant: (key, visit) => {
      lock(key);
      return visit(saved, offsets, append);
    },
  };
  const restart = () => new IssuanceFixtureRecovery(owner, storage);
  const recover = () => restart().reconcile(target, asOf);
  return { owner, lock, offsets, append, readIssuance, restart, recover };
}

it('rechecks the owner after every restart and nets only the capped points once', async () => {
  const { owner, readIssuance, offsets, append, restart, recover } = fixture();
  const store = await runWithContext(system, async () => {
    readIssuance.mockResolvedValueOnce(issued).mockRejectedValueOnce(new Error('offline'));
    expect(await recover()).toStrictEqual({ status: 'ACTIVE', addedPoints: 0 });
    expect(await recover()).toStrictEqual(unavailable);
    expect(append).not.toHaveBeenCalled();
    expect(await recover()).toStrictEqual(recovered);
    expect(await recover()).toStrictEqual({ status: 'REPLAY', addedPoints: 0 });
    readIssuance.mockResolvedValueOnce(issued).mockRejectedValueOnce(new Error('offline'));
    expect(await recover()).toStrictEqual(refused);
    expect(await recover()).toStrictEqual(unavailable);
    const checkpoint = await restart().checkpoint(target, asOf);
    return IssuancePostingFixtureStore.restore(owner, { organizationId }, checkpoint, asOf);
  });
  expect(readIssuance).toHaveBeenCalledTimes(6);
  expect(readIssuance).toHaveBeenCalledWith(organizationId, scope.issuanceId);
  expect(append).toHaveBeenCalledTimes(1);
  expect(offsets).toStrictEqual([offset]);
  const statement = () => store?.myStatement(scope.issuanceId);
  expect(runWithContext(buyer, statement)).toStrictEqual({
    originalPoints: '30',
    compensationPoints: '-30',
    remainingPoints: '0',
  });
  expect(runWithContext({ ...buyer, organizationId: foreign }, statement)).toBeNull();
  expect(runWithContext({ ...buyer, userId: 'USR-PEER' }, statement)).toBeNull();
});

it('does not acknowledge an offset that failed to persist', () =>
  runWithContext(system, async () => {
    const { append, recover, offsets } = fixture();
    append.mockRejectedValueOnce(new Error('rollback'));
    await expect(recover()).rejects.toThrow('rollback');
    expect(offsets).toHaveLength(0);
    expect(await recover()).toStrictEqual(recovered);
    expect(offsets).toHaveLength(1);
  }));

it('requires the tenant SYSTEM principal and both modules before storage', async () => {
  const { owner, lock, restart, recover } = fixture();
  for (const context of [
    buyer,
    { ...system, organizationId: foreign },
    { ...system, roles: [] },
    { ...system, callerService: 'other' },
  ]) {
    expect(await runWithContext(context, recover)).toStrictEqual(refused);
  }
  await runWithContext(system, async () => {
    expect(await restart().reconcile({ ...target, terms }, asOf)).toStrictEqual(refused);
    expect(await restart().checkpoint({ ...target, organizationId: foreign }, asOf)).toBeNull();
    for (const modules of [['insurance'], ['rewards']]) {
      owner.profile.modules = modules;
      expect(await recover()).toStrictEqual(refused);
      expect(await restart().checkpoint(target, asOf)).toBeNull();
    }
  });
  expect(lock).not.toHaveBeenCalled();
});

it('rejects mismatched, monetary or inconsistent persisted grants before owner lookup', () =>
  runWithContext(system, async () => {
    for (const patch of [
      { organizationId: foreign },
      { grantId: 'other' },
      { ruleId: 'other' },
      { issuanceId: 'other' },
      { beneficiaryUserId: 'other' },
      { triggerEvent: 'OTHER' },
      { periodKey: '2026-04' },
      { monetised: true },
      { creditAmountMinor: 1n },
      { journalId: 'linked' },
      { occurredAt: null },
      { occurredAt: asOf },
      { grantedAt: new Date('2026-04-03') },
      { grantedAt: new Date('2026-03-30') },
      { frozenPoints: 50 },
      { terms: null },
      { terms: { ...terms, opening: 0 } },
      { terms: { ...terms, organizationId: foreign } },
    ]) {
      const { readIssuance, append, recover, restart } = fixture({ ...row, ...patch });
      expect(await recover()).toStrictEqual(refused);
      expect(await restart().checkpoint(target, asOf)).toBeNull();
      expect(readIssuance).not.toHaveBeenCalled();
      expect(append).not.toHaveBeenCalled();
    }
  }));

it('never appends for foreign, future or disabled owner evidence or repairs a corrupt offset', () =>
  runWithContext(system, async () => {
    const { readIssuance, owner, recover, append, offsets, restart } = fixture();
    for (const patch of [
      { organizationId: foreign },
      { beneficiaryUserId: 'other' },
      { issuanceId: 'other' },
      { revokedAt: '2026-04-03T00:00:00Z' },
      { verified: false },
      { simulated: true },
    ]) {
      readIssuance.mockResolvedValueOnce({ ...revoked, ...patch });
      expect(await recover()).toStrictEqual(refused);
    }
    readIssuance.mockImplementationOnce(async () => {
      owner.profile.modules = ['rewards'];
      return revoked;
    });
    expect(await recover()).toStrictEqual(refused);
    expect(append).not.toHaveBeenCalled();
    owner.profile.modules = ['rewards', 'insurance'];
    expect(await recover()).toStrictEqual(recovered);
    readIssuance.mockClear();
    const [persisted] = offsets;
    if (!persisted) throw new Error('Missing fixture offset');
    offsets.push(persisted);
    expect(await recover()).toStrictEqual(refused);
    offsets.pop();
    offsets[0] = { ...persisted, organizationId: foreign };
    expect(await restart().checkpoint(target, asOf)).toBeNull();
    expect(await recover()).toStrictEqual(refused);
    expect(readIssuance).not.toHaveBeenCalled();
    expect(append).toHaveBeenCalledTimes(1);
  }));

describe('offline PostgreSQL recovery adapter', () => {
  const runId = '11111111-1111-4111-8111-111111111111';

  function adapter() {
    const { owner, readIssuance } = fixture();
    const read = jest.fn();
    const insert = jest.fn().mockResolvedValue(1);
    const commit = jest.fn();
    const transaction = jest.fn();
    const db: IssuanceFixtureDatabase = {
      $transaction: async (work, options) => {
        transaction(options);
        const result = await work({ $queryRaw: read, $executeRaw: insert });
        await commit();
        return result;
      },
    };
    const restart = (id = runId) => IssuanceFixtureRecovery.postgres(owner, db, id);
    const recover = () => restart().reconcile(target, asOf);
    return { restart, recover, read, insert, commit, transaction, readIssuance };
  }

  it('rejects arbitrary schema names, non-test use and unauthorized scopes before storage', async () => {
    const { restart, recover, transaction, readIssuance } = adapter();
    for (const id of ['public', 'issuance_' + runId, runId + '.offsets', runId + '"']) {
      expect(() => restart(id)).toThrow('Invalid issuance fixture');
    }
    expect(await runWithContext(buyer, recover)).toStrictEqual(refused);
    expect(await runWithContext({ ...system, organizationId: foreign }, recover)).toStrictEqual(
      refused,
    );
    const instance = restart();
    const mode = jest.replaceProperty(process, 'env', { NODE_ENV: 'production' });
    try {
      expect(() => restart()).toThrow('Invalid issuance fixture');
      expect(await runWithContext(system, () => instance.reconcile(target, asOf))).toStrictEqual(
        refused,
      );
    } finally {
      mode.restore();
    }
    expect(transaction).not.toHaveBeenCalled();
    expect(readIssuance).not.toHaveBeenCalled();
  });

  it('locks a scoped points-only grant before reading offsets and binds the exact append', () =>
    runWithContext(system, async () => {
      const { recover, read, insert, transaction, readIssuance } = adapter();
      const schema = issuanceFixtureSchema(runId);
      expect(schema.sql).toBe('issuance_11111111111141118111111111111111');
      read.mockResolvedValueOnce([row]).mockResolvedValueOnce([]);
      expect(await recover()).toStrictEqual(recovered);
      expect(transaction).toHaveBeenCalledWith({ isolationLevel: 'ReadCommitted' });
      expect(read).toHaveBeenNthCalledWith(
        1,
        expect.arrayContaining([
          expect.stringContaining('t.organization_id = r.organization_id'),
          expect.stringContaining(
            'NOT r.monetised AND r.credit_amount_minor = 0 AND r.journal_id IS NULL',
          ),
          expect.stringContaining('FOR UPDATE OF r, t'),
        ]),
        schema,
        organizationId,
        target.grantId,
        target.ruleId,
        scope.issuanceId,
        scope.beneficiaryUserId,
        'FIXTURE_ISSUANCE_',
      );
      expect(read).toHaveBeenNthCalledWith(
        2,
        expect.anything(),
        schema,
        organizationId,
        target.grantId,
      );
      expect(insert).toHaveBeenCalledWith(
        expect.anything(),
        schema,
        organizationId,
        target.grantId,
        expect.any(String),
      );
      const snapshot: unknown = insert.mock.calls[0]?.[4];
      if (typeof snapshot !== 'string') throw new Error('Missing fixture offset');
      expect(JSON.parse(snapshot)).toStrictEqual(offset);

      readIssuance
        .mockResolvedValueOnce({ ...revoked, organizationId: foreign })
        .mockRejectedValueOnce(new Error('offline'));
      for (const result of [refused, unavailable, { status: 'REPLAY', addedPoints: 0 }]) {
        read.mockResolvedValueOnce([row]).mockResolvedValueOnce([{ snapshot: offset }]);
        expect(await recover()).toStrictEqual(result);
      }
      expect(readIssuance).toHaveBeenCalledTimes(4);
      expect(insert).toHaveBeenCalledTimes(1);
    }));

  it('stops at the grant lock if no scoped grant matches', () =>
    runWithContext(system, async () => {
      const { recover, read, insert, readIssuance } = adapter();
      read.mockResolvedValueOnce([]);
      expect(await recover()).toStrictEqual(refused);
      expect(read).toHaveBeenCalledTimes(1);
      expect(readIssuance).not.toHaveBeenCalled();
      expect(insert).not.toHaveBeenCalled();
    }));

  it.each(['zero writes', 'insert error', 'commit error'])(
    'does not acknowledge or leak a failed transaction (%s)',
    (failure) =>
      runWithContext(system, async () => {
        const { recover, read, insert, commit } = adapter();
        if (failure === 'zero writes') insert.mockResolvedValueOnce(0);
        if (failure === 'insert error') insert.mockRejectedValueOnce(new Error('private row'));
        if (failure === 'commit error')
          commit.mockRejectedValueOnce(new Error('private transaction'));
        read.mockResolvedValueOnce([row]).mockResolvedValueOnce([]);
        await expect(recover()).rejects.toMatchObject({
          code: 'INTERNAL_ERROR',
          message: 'Issuance fixture transaction failed',
        });
        expect(commit).toHaveBeenCalledTimes(failure === 'commit error' ? 1 : 0);
        read.mockResolvedValueOnce([row]).mockResolvedValueOnce([]);
        expect(await recover()).toStrictEqual(recovered);
      }),
  );
});
