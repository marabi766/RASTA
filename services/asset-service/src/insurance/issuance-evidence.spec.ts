import {
  ERROR_CODES,
  insuranceIssuanceEvidenceSchema,
  insuranceIssuanceSignalSchema,
} from '@rasta/contracts';
import {
  RastaError,
  createSystemContext,
  runWithContext,
  type RequestContext,
} from '@rasta/nest-common';
import {
  OfflineInsuranceIssuance,
  type OfflineIssuanceSnapshot,
  type OfflineIssuanceSource,
} from './issuance-evidence';
import { simulationSchema } from './new-sale-attempt-store';

const key = { organizationId: 'ORG-ALPHA', issuanceId: 'issuance_001' };
const owner = { organizationId: key.organizationId, assetId: 'AST-ALPHA', ownershipGeneration: 3 };
const issuedAt = '2026-03-01T00:00:00.000Z';
const revokedAt = '2026-03-02T00:00:00.000Z';
const future = '2026-03-02T00:00:00.001Z';
const now = (): Date => new Date(revokedAt);
const system = { correlationId: 'test-issuance', organizationId: key.organizationId };
const producer = createSystemContext({ ...system, callerService: 'asset-service' });
const reader = createSystemContext({ ...system, callerService: 'economic-service' });
const profile = { provinceId: 'sample-north', modules: ['insurance', 'rewards'] } as const;
const enabled = { NODE_ENV: 'test', profile } as const;
const reference = '00000000-0000-4000-8000-000000000001';

function snapshot(
  kind: OfflineIssuanceSnapshot['record']['kind'],
  revoked: boolean,
): OfflineIssuanceSnapshot {
  const binding = { ...key, kind, beneficiaryUserId: 'USR-BUYER', issuedAt };
  const proof = { ...binding, verified: true, simulated: false } as const;
  return {
    owner,
    record: { ...owner, ...binding, revokedAt: revoked ? revokedAt : null },
    response: revoked
      ? { ...proof, status: 'REVOKED', revokedAt }
      : { ...proof, status: 'ISSUED', revokedAt: null },
  };
}

function harness(
  value: unknown,
  config: ConstructorParameters<typeof OfflineInsuranceIssuance>[2] = enabled,
) {
  const store: jest.Mocked<OfflineIssuanceSource> = { lookup: jest.fn().mockResolvedValue(value) };
  const adapter = new OfflineInsuranceIssuance(store, now, config);
  const { readIssuance } = adapter;
  const produce = (context = producer) => runWithContext(context, () => adapter.produceSignal(key));
  const read = (scope = key, context = reader) =>
    runWithContext(context, () => readIssuance(scope.organizationId, scope.issuanceId));
  return { adapter, lookup: store.lookup, produce, read };
}

async function expectDenied({ produce, read }: ReturnType<typeof harness>): Promise<void> {
  await expect(produce()).resolves.toBeNull();
  await expect(read()).resolves.toBeNull();
}

describe('offline issuance contract (ADR-046, ADR-061)', () => {
  const issued = snapshot('NEW_SALE', false);
  const revoked = snapshot('NEW_SALE', true);
  const { record, response } = issued;

  it.each([
    snapshot('NEW_SALE', false),
    snapshot('NEW_SALE', true),
    snapshot('RENEWAL', false),
    snapshot('RENEWAL', true),
  ])('round-trips $response.kind $response.status with a minimal signal', async (value) => {
    const { produce, read, lookup } = harness(value);
    const signal = await produce();
    expect(signal).toStrictEqual({ ...key, status: value.response.status });
    const wire = insuranceIssuanceSignalSchema.parse(JSON.parse(JSON.stringify(signal)));
    const proof = await read(wire);
    expect(insuranceIssuanceEvidenceSchema.parse(JSON.parse(JSON.stringify(proof)))).toStrictEqual(
      value.response,
    );
    expect(proof).not.toBe(value.response);
    expect(lookup.mock.calls).toStrictEqual([[key], [key]]);
  });

  it('replays without mutations and rechecks revocation and transfer after delivery', async () => {
    const fixture = harness(issued);
    const { produce, read, lookup } = fixture;
    const original = await produce();
    expect(await produce()).toStrictEqual(original);
    lookup.mockResolvedValue(revoked);
    expect(await read()).toStrictEqual(revoked.response);
    expect(await produce()).toStrictEqual({ ...key, status: 'REVOKED' });
    expect(original).toStrictEqual({ ...key, status: 'ISSUED' });
    lookup.mockResolvedValue({ ...revoked, owner: { ...owner, ownershipGeneration: 5 } });
    await expectDenied(fixture);
  });

  it.each<[string, unknown]>([
    ['a fixture acknowledgement', { source: 'FIXTURE', binding: 'x'.repeat(43), reference }],
    [
      'a simulated receipt',
      simulationSchema.parse({ status: 'SIMULATED', reference: `SIM-${reference}` }),
    ],
    ['an unresolved attempt', simulationSchema.parse({ status: 'UNVERIFIED' })],
    ['an unconfirmed policy match', { source: 'FIXTURE', live: 'UNCONFIRMED', result: 'MATCH' }],
    ['simulated evidence', { ...response, simulated: true }],
    ['unverified evidence', { ...response, verified: false }],
    ['missing confirmation', { ...response, verified: undefined }],
    ['missing simulation marker', { ...response, simulated: undefined }],
    ['a private extra field', { ...response, premiumMinor: '1000' }],
    ['another tenant', { ...response, organizationId: 'ORG-BETA' }],
    ['another issuance', { ...response, issuanceId: 'issuance_002' }],
    ['another beneficiary', { ...response, beneficiaryUserId: 'USR-OTHER' }],
    ['another kind', { ...response, kind: 'RENEWAL' }],
    ['another issuance time', { ...response, issuedAt: revokedAt }],
    ['a premature revocation', revoked.response],
  ])('rejects %s in the confirmation', async (_, invalid) => {
    await expectDenied(harness({ ...issued, response: invalid }));
  });

  it.each<[string, unknown]>([
    ['a missing record', null],
    ['a foreign owner', { ...issued, owner: { ...owner, organizationId: 'ORG-BETA' } }],
    ['another asset', { ...issued, owner: { ...owner, assetId: 'AST-OTHER' } }],
    ['an earlier generation', { ...issued, record: { ...record, ownershipGeneration: 1 } }],
    ['an absent generation', { ...issued, record: { ...record, ownershipGeneration: undefined } }],
    [
      'a foreign record even with matching evidence',
      {
        owner,
        record: { ...record, organizationId: 'ORG-BETA' },
        response: { ...response, organizationId: 'ORG-BETA' },
      },
    ],
    [
      'a different key even with matching evidence',
      {
        ...issued,
        record: { ...record, issuanceId: 'another' },
        response: { ...response, issuanceId: 'another' },
      },
    ],
    ['an old issued response after revocation', { ...revoked, response }],
    [
      'a different revocation time',
      { ...revoked, response: { ...revoked.response, revokedAt: issuedAt } },
    ],
    [
      'an unconfirmed revocation',
      { ...revoked, response: { ...revoked.response, verified: false } },
    ],
    ['a simulated revocation', { ...revoked, response: { ...revoked.response, simulated: true } }],
    [
      'revocation before issuance',
      {
        owner,
        record: { ...record, issuedAt: revokedAt, revokedAt: issuedAt },
        response: { ...revoked.response, issuedAt: revokedAt, revokedAt: issuedAt },
      },
    ],
    [
      'future issuance',
      {
        owner,
        record: { ...record, issuedAt: future },
        response: { ...response, issuedAt: future },
      },
    ],
    [
      'future revocation',
      {
        owner,
        record: { ...record, revokedAt: future },
        response: { ...revoked.response, revokedAt: future },
      },
    ],
  ])('withholds both projections for %s', async (_, invalid) => {
    await expectDenied(harness(invalid));
  });

  it.each<Partial<RequestContext>>([
    { organizationId: 'ORG-BETA', organizationIds: [key.organizationId] },
    { roles: ['SYSTEM_ADMIN'] },
    { authType: 'USER' },
    { callerService: 'notification-service' },
  ])('rejects unauthorized scope %j before lookup', async (overrides) => {
    const { produce, read, lookup } = harness(issued);
    expect(await produce({ ...producer, ...overrides })).toBeNull();
    expect(await read(key, { ...reader, ...overrides })).toBeNull();
    expect(lookup).not.toHaveBeenCalled();
  });

  it('requires separate authenticated callers and accepts only strict lookup keys', async () => {
    const { adapter, produce, read, lookup } = harness(issued);
    expect(await adapter.produceSignal(key)).toBeNull();
    expect(await adapter.readIssuance(key.organizationId, key.issuanceId)).toBeNull();
    expect(await produce(reader)).toBeNull();
    expect(await read(key, producer)).toBeNull();
    expect(await runWithContext(producer, () => adapter.produceSignal(response))).toBeNull();
    expect(await read({ ...key, issuanceId: '../id' })).toBeNull();
    expect(lookup).not.toHaveBeenCalled();
  });

  it.each([
    { NODE_ENV: 'production', profile },
    { NODE_ENV: 'development', profile },
    { NODE_ENV: 'test', profile: { ...profile, modules: ['insurance'] } },
    { NODE_ENV: 'test', profile: { ...profile, modules: ['rewards'] } },
  ] as const)('is offline and opt-in for %j', async (config) => {
    const fixture = harness(issued, config);
    await expectDenied(fixture);
    expect(fixture.lookup).not.toHaveBeenCalled();
  });

  it('distinguishes an owner outage from absent evidence without leaking the cause', async () => {
    const { produce, read, lookup } = harness(issued);
    lookup.mockRejectedValue(new Error('private owner details'));
    const failure = {
      code: ERROR_CODES.UPSTREAM_UNAVAILABLE,
      message: expect.not.stringContaining('private'),
    };
    await expect(produce()).rejects.toMatchObject(failure);
    await expect(read()).rejects.toMatchObject(failure);
  });

  describe.each(['produce', 'read'] as const)('%s lookup deadline', (operation) => {
    const timeoutMs = 1_000;
    const unavailable = RastaError.upstreamUnavailable('insurance');
    const failure = {
      code: ERROR_CODES.UPSTREAM_UNAVAILABLE,
      message: unavailable.message,
      internalContext: unavailable.internalContext,
    };
    const latest = operation === 'produce' ? { ...key, status: 'REVOKED' } : revoked.response;

    beforeEach(() => {
      jest.useFakeTimers();
    });

    afterEach(() => {
      jest.restoreAllMocks();
      jest.useRealTimers();
    });

    it.each(['resolve', 'reject'])(
      'rejects a held lookup at the deadline, ignores a late %s and reads revocation on retry',
      async (outcome) => {
        const fixture = harness(revoked);
        const invoke = fixture[operation];
        let settle!: () => void;
        fixture.lookup.mockReturnValueOnce(
          new Promise((resolve, reject) => {
            settle =
              outcome === 'resolve'
                ? () => resolve(issued)
                : () => reject(new Error('private owner details'));
          }),
        );

        const pending = invoke();
        const finished = jest.fn();
        void pending.then(finished, finished);
        await jest.advanceTimersByTimeAsync(timeoutMs - 1);
        expect(finished).not.toHaveBeenCalled();
        await jest.advanceTimersByTimeAsync(1);
        expect(finished).toHaveBeenCalledTimes(1);
        await expect(pending).rejects.toMatchObject(failure);
        expect(jest.getTimerCount()).toBe(0);

        settle();
        await jest.advanceTimersByTimeAsync(timeoutMs);
        expect(fixture.lookup.mock.calls).toStrictEqual([[key]]);
        await expect(invoke()).resolves.toStrictEqual(latest);
        expect(fixture.lookup.mock.calls).toStrictEqual([[key], [key]]);
        expect(jest.getTimerCount()).toBe(0);
      },
    );

    it('refuses overdue evidence even when the event loop has not run the timer', async () => {
      const fixture = harness(issued);
      const clock = jest.spyOn(performance, 'now').mockReturnValue(0);
      fixture.lookup.mockImplementationOnce(async () => {
        clock.mockReturnValue(timeoutMs);
        return issued;
      });
      await expect(fixture[operation]()).rejects.toMatchObject(failure);
      expect(fixture.lookup).toHaveBeenCalledTimes(1);
      expect(jest.getTimerCount()).toBe(0);
    });

    it('clears the timer on immediate evidence, absence, rejection and synchronous failure', async () => {
      const fixture = harness(revoked);
      const invoke = fixture[operation];
      await expect(invoke()).resolves.toStrictEqual(latest);
      expect(jest.getTimerCount()).toBe(0);
      fixture.lookup.mockResolvedValueOnce(null);
      await expect(invoke()).resolves.toBeNull();
      expect(jest.getTimerCount()).toBe(0);
      const privateError = new Error('private owner details');
      fixture.lookup.mockRejectedValueOnce(privateError).mockImplementationOnce(() => {
        throw privateError;
      });
      await expect(invoke()).rejects.toMatchObject(failure);
      expect(jest.getTimerCount()).toBe(0);
      await expect(invoke()).rejects.toMatchObject(failure);
      expect(jest.getTimerCount()).toBe(0);
      expect(fixture.lookup).toHaveBeenCalledTimes(4);
    });
  });
});
