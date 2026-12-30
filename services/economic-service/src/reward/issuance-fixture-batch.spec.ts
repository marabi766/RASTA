import { createSystemContext, runWithContext } from '@rasta/nest-common';
import { IssuanceFixtureBatch } from './issuance-fixture-batch';
import { IssuanceFixtureRecovery, type IssuanceFixtureStorage } from './issuance-fixture-recovery';

const organizationId = 'ORG-TEST-BUYER';
const foreign = 'ORG-TEST-OTHER';
const tenant = { organizationId };
const personal = { ...tenant, beneficiaryUserId: 'USR-TEST-BUYER' };
const system = createSystemContext({
  organizationId,
  callerService: 'economic-service',
  correlationId: 'test-issuance-batch',
});
const issuedAt = '2026-03-31T23:59:59Z';
const revokedAt = '2026-04-01T10:00:00Z';
const asOf = new Date('2026-04-02T00:00:00Z');
const refused = { status: 'REFUSED', reason: 'SOURCE_UNCONFIRMED' };
const unavailable = { status: 'REFUSED', reason: 'UPSTREAM_UNAVAILABLE' };

function grant(id: string, points: number, beneficiaryUserId = personal.beneficiaryUserId) {
  const issuanceId = `issuance-${id}`;
  const scope = { organizationId, issuanceId, beneficiaryUserId };
  const ruleId = `rule-${id}`;
  const reference = { ...scope, ruleId, grantId: `grant-${id}` };
  const terms = {
    ...scope,
    ruleId,
    kind: 'NEW_SALE',
    issuedAt,
    validFrom: issuedAt,
    validTo: null,
    periodType: 'MONTH',
    periodKey: '2026-03',
    points: 50,
    periodCap: 80,
    opening: 80 - points,
  };
  const row = {
    ...reference,
    terms,
    triggerEvent: 'FIXTURE_ISSUANCE_NEW_SALE',
    periodKey: terms.periodKey,
    occurredAt: new Date(issuedAt),
    grantedAt: new Date('2026-04-01T00:00:00Z'),
    frozenPoints: points,
    monetised: false,
    creditAmountMinor: 0n,
    journalId: null,
  };
  const issued = { ...scope, kind: terms.kind, issuedAt, verified: true, simulated: false };
  const revoked = { ...issued, status: 'REVOKED', revokedAt };
  const offsets: unknown[] = [];
  return {
    reference,
    issuanceId,
    row,
    revoked,
    offsets,
    offset: { ...scope, ruleId, revokedAt, points: -points },
    compensated: { issuanceId, status: 'SIMULATED', addedPoints: -points },
    replay: { issuanceId, status: 'REPLAY', addedPoints: 0 },
  };
}

function fixture() {
  const first = grant('a', 30);
  const second = grant('b', 15, 'USR-TEST-OTHER');
  const third = grant('c', 10);
  const tail = grant('d', 25);
  const grants = [first, second, third, tail];
  const references = grants.map((entry) => entry.reference);
  const readIssuance = jest.fn<Promise<unknown>, [string, string]>(
    async (org, id) =>
      grants.find((entry) => entry.row.organizationId === org && entry.issuanceId === id)?.revoked,
  );
  const profile = { provinceId: 'test', modules: ['insurance', 'rewards'] };
  const lock = jest.fn();
  const afterCommit = jest.fn();
  const storage: IssuanceFixtureStorage = {
    withLockedGrant: async (key, visit) => {
      lock(key);
      const saved = grants.find(
        ({ reference }) =>
          reference.organizationId === key.organizationId && reference.grantId === key.grantId,
      );
      if (!saved) return null;
      expect(key).toStrictEqual(saved.reference);
      const staged: unknown[] = [];
      const result = await visit(saved.row, saved.offsets, async (offset) => {
        staged.push(offset);
      });
      saved.offsets.push(...staged);
      afterCommit();
      return result;
    },
  };
  const open = (refs: unknown) =>
    IssuanceFixtureBatch.open(
      new IssuanceFixtureRecovery({ profile, readIssuance }, storage),
      refs,
    );
  function restart(refs = references): IssuanceFixtureBatch {
    const batch = open(refs);
    if (!batch) throw new Error('Invalid test manifest');
    return batch;
  }
  return {
    first,
    second,
    third,
    tail,
    references,
    readIssuance,
    profile,
    storage,
    lock,
    afterCommit,
    open,
    restart,
  };
}

it('reopens after a lost commit acknowledgement and offsets each frozen grant only once', () =>
  runWithContext(system, async () => {
    const { first, second, third, tail, afterCommit, restart, readIssuance } = fixture();
    const recover = () => restart().reconcileTenant(tenant, asOf);
    afterCommit.mockReturnValueOnce(undefined).mockImplementationOnce(() => {
      throw new Error('interrupted');
    });
    await expect(recover()).rejects.toThrow('interrupted');
    expect([first.offsets, second.offsets, third.offsets, tail.offsets]).toStrictEqual([
      [first.offset],
      [second.offset],
      [],
      [],
    ]);
    expect(await recover()).toStrictEqual({
      items: [first.replay, second.replay, third.compensated, tail.compensated],
    });
    const all = [first, second, third, tail];
    expect(await recover()).toStrictEqual({ items: all.map((entry) => entry.replay) });
    for (const entry of all) expect(entry.offsets).toStrictEqual([entry.offset]);
    expect(readIssuance.mock.calls).toStrictEqual(
      [first, second, ...all, ...all].map(({ issuanceId }) => [organizationId, issuanceId]),
    );
  }));

it('pins the interrupted range across restarts and rechecks even a committed sibling on outage', () =>
  runWithContext(system, async () => {
    const { first, second, third, tail, references, restart, readIssuance } = fixture();
    const batch = restart(references.slice(0, 3));
    const start = await batch.reconcileTenant({ ...tenant, limit: 1 }, asOf);
    expect(start).toStrictEqual({ items: [first.compensated], nextCursor: first.issuanceId });
    readIssuance.mockRejectedValueOnce(new Error('offline'));
    const page = await batch.reconcileTenant({ ...tenant, cursor: start?.nextCursor }, asOf);
    const retryPage = { cursor: first.issuanceId, limit: 2 };
    expect(page).toStrictEqual({
      items: [{ issuanceId: second.issuanceId, ...unavailable }, third.compensated],
      retryPage,
    });
    expect(second.offsets).toHaveLength(0);
    expect(third.offsets).toStrictEqual([third.offset]);
    readIssuance.mockResolvedValueOnce(second.revoked).mockRejectedValueOnce(new Error('offline'));
    const retry = () => restart().reconcileTenant({ ...tenant, ...page?.retryPage }, asOf);
    expect(await retry()).toStrictEqual({
      items: [second.compensated, { issuanceId: third.issuanceId, ...unavailable }],
      nextCursor: third.issuanceId,
      retryPage,
    });
    const resumed = await retry();
    expect(resumed).toStrictEqual({
      items: [second.replay, third.replay],
      nextCursor: third.issuanceId,
    });
    expect(tail.offsets).toHaveLength(0);
    expect(
      await restart().reconcileTenant({ ...tenant, cursor: resumed?.nextCursor }, asOf),
    ).toStrictEqual({ items: [tail.compensated] });
    for (const entry of [first, second, third, tail])
      expect(entry.offsets).toStrictEqual([entry.offset]);
  }));

it('uses only the snapshotted beneficiary index and rejects foreign cursors or caller grants', () =>
  runWithContext(system, async () => {
    const { references, first, second, third, tail, lock, restart } = fixture();
    const input = references.map((row) => ({ ...row }));
    const batch = restart(input);
    Object.assign(input[2], second.reference);
    expect(await batch.reconcile(tenant, asOf)).toBeNull();
    expect(await batch.reconcileTenant(personal, asOf)).toBeNull();
    expect(await batch.reconcile({ ...personal, cursor: second.issuanceId }, asOf)).toBeNull();
    expect(await batch.reconcileTenant({ ...tenant, references }, asOf)).toBeNull();
    expect(lock).not.toHaveBeenCalled();
    const page = { ...personal, cursor: first.issuanceId, limit: 1 };
    expect(await batch.reconcile(page, asOf)).toStrictEqual({
      items: [third.compensated],
      nextCursor: third.issuanceId,
    });
    expect(await batch.reconcile({ ...personal, cursor: third.issuanceId }, asOf)).toStrictEqual({
      items: [tail.compensated],
    });
    expect(lock.mock.calls).toStrictEqual([[third.reference], [tail.reference]]);
  }));

it('rejects ambiguous manifests, foreign tenants and unauthorized callers before locking', () =>
  runWithContext(system, async () => {
    const { references, first, second, open, restart, profile, lock } = fixture();
    expect(open([])).toBeNull();
    expect(open([{ ...first.reference, organizationId: foreign }])).toBeNull();
    for (const patch of [
      { organizationId: foreign },
      { grantId: '' },
      { grantId: first.reference.grantId },
      { issuanceId: first.issuanceId },
      { frozenPoints: 90 },
    ])
      expect(open([first.reference, { ...second.reference, ...patch }])).toBeNull();
    const batch = restart();
    const sweep = () => batch.reconcileTenant(tenant, asOf);
    for (const context of [
      { ...system, organizationId: foreign },
      { ...system, roles: [] },
      { ...system, authType: 'USER' as const, userId: personal.beneficiaryUserId },
    ])
      expect(await runWithContext(context, sweep)).toBeNull();
    expect(
      await runWithContext({ ...system, organizationId: foreign }, () =>
        batch.reconcileTenant({ organizationId: foreign }, asOf),
      ),
    ).toBeNull();
    const mode = jest.replaceProperty(process, 'env', { NODE_ENV: 'production' });
    try {
      expect(open(references)).toBeNull();
      expect(await sweep()).toBeNull();
    } finally {
      mode.restore();
    }
    profile.modules = ['rewards'];
    expect(await sweep()).toBeNull();
    expect(lock).not.toHaveBeenCalled();
  }));

it('rejects a changed owner dependency before accessing the stored grants', () =>
  runWithContext(system, async () => {
    const { references, profile, readIssuance, storage, lock } = fixture();
    const recovery = new IssuanceFixtureRecovery({ profile, readIssuance }, storage);
    const batch = IssuanceFixtureBatch.open(recovery, references);
    const replacement = jest.replaceProperty(recovery, 'owner', { profile, readIssuance });
    try {
      expect(await batch?.reconcileTenant(tenant, asOf)).toBeNull();
      expect(lock).not.toHaveBeenCalled();
      expect(readIssuance).not.toHaveBeenCalled();
    } finally {
      replacement.restore();
    }
  }));

it('refuses foreign or monetary rows without asking the owner or appending offsets', () =>
  runWithContext(system, async () => {
    const { first, second, third, tail, restart, readIssuance } = fixture();
    first.row.monetised = true;
    second.row.creditAmountMinor = 1n;
    Object.assign(third.row, { journalId: 'test-journal' });
    tail.row.organizationId = foreign;
    const all = [first, second, third, tail];
    expect(await restart().reconcileTenant(tenant, asOf)).toStrictEqual({
      items: all.map(({ issuanceId }) => ({ issuanceId, ...refused })),
    });
    const missing = restart([{ ...first.reference, grantId: 'missing' }]);
    expect(await missing.reconcileTenant(tenant, asOf)).toStrictEqual({
      items: [{ issuanceId: first.issuanceId, ...refused }],
    });
    expect(readIssuance).not.toHaveBeenCalled();
    for (const entry of all) expect(entry.offsets).toHaveLength(0);
  }));

it('requires matching owner evidence as of the cutoff before compensating a late revocation', () =>
  runWithContext(system, async () => {
    const { first, second, third, tail, restart, readIssuance } = fixture();
    const timely = '2026-04-01T08:00:00Z';
    readIssuance
      .mockResolvedValueOnce({ ...first.revoked, organizationId: foreign, revokedAt: timely })
      .mockResolvedValueOnce({
        ...second.revoked,
        beneficiaryUserId: personal.beneficiaryUserId,
        revokedAt: timely,
      })
      .mockResolvedValueOnce({ ...third.revoked, status: 'ISSUED', revokedAt: null });
    const early = new Date('2026-04-01T09:00:00Z');
    expect(await restart().reconcileTenant(tenant, early)).toStrictEqual({
      items: [
        { issuanceId: first.issuanceId, ...refused },
        { issuanceId: second.issuanceId, ...refused },
        { issuanceId: third.issuanceId, status: 'ACTIVE', addedPoints: 0 },
        { issuanceId: tail.issuanceId, ...refused },
      ],
    });
    const all = [first, second, third, tail];
    for (const entry of all) expect(entry.offsets).toHaveLength(0);
    expect(await restart().reconcileTenant(tenant, asOf)).toStrictEqual({
      items: all.map((entry) => entry.compensated),
    });
  }));
