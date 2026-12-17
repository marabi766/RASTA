import { runWithContext, type RequestContext } from '@rasta/nest-common';
import type { AssetRepository } from '../asset/asset.repository';
import type { AssetService } from '../asset/asset.service';
import { assetEnvSchema } from '../config/env';
import { FixtureInsuranceComparison } from './insurance-quotes';
import { createInsuranceService } from './insurance.service';
import { FixtureNewSaleProvider, NewSaleIssuanceAdapter } from './new-sale-issuance';

const actor: RequestContext = {
  requestId: 'req-test',
  correlationId: 'corr-test',
  startedAt: 0,
  authType: 'USER',
  roles: ['FLEET_MANAGER'],
  userId: 'USR-TEST',
  organizationId: 'ORG-A',
  organizationIds: ['ORG-A', 'ORG-B'],
};
const now = new Date('2028-02-28T23:59:59.999Z');
const quotes = new FixtureInsuranceComparison();
const { window, offers } = quotes.compare(now);
const selection = { kind: 'REVIEWED', sample: 'sampleA', window, offer: offers.sampleA };
const command = { assetId: 'AST-A', idempotencyKey: 'sample-key', selection };
const timeoutMs = 100;

function setup() {
  const findFirst = jest.fn().mockResolvedValue({ organizationId: 'ORG-A', status: 'ACTIVE' });
  const insurance = createInsuranceService(
    { client: { asset: { findFirst } } } as unknown as AssetRepository,
    {} as AssetService,
    {
      EXPIRY_WARNING_DAYS: 30,
      RASTA_PROVINCE_PROFILE: assetEnvSchema.shape.RASTA_PROVINCE_PROFILE.parse(
        '{"provinceId":"sample","modules":["insurance"]}',
      ),
    },
  );
  const provider = new FixtureNewSaleProvider();
  const simulate = jest.spyOn(provider, 'simulate');
  const adapter = new NewSaleIssuanceAdapter(insurance, provider, timeoutMs);
  const issue = (input: unknown = command, context: Partial<RequestContext> = {}) =>
    runWithContext({ ...actor, ...context }, () => adapter.issue(input));
  return { issue, simulate, findFirst, insurance };
}

describe('isolated new-sale simulation', () => {
  beforeEach(() => {
    jest.useFakeTimers({ now });
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it('coalesces concurrent and subsequent retries without disclosing the request', async () => {
    const { issue, simulate, findFirst } = setup();
    const [first, retry] = await Promise.all([issue(), issue()]);
    expect(first).toEqual({ status: 'SIMULATED', reference: expect.stringMatching(/^SIM-/) });
    expect(retry).toEqual(first);
    expect(await issue({ ...command, idempotencyKey: ' sample-key ' })).toEqual(first);
    expect(simulate.mock.calls).toEqual([[expect.stringMatching(/^[a-f0-9]{64}$/)]]);
    expect(findFirst).toHaveBeenCalledTimes(3);
    expect(await issue({ ...command, idempotencyKey: 'sample-other' })).not.toEqual(first);
  });

  it('rechecks authorization before replay and separates the same key across tenants', async () => {
    const { issue, simulate, findFirst } = setup();
    const first = await issue();
    await expect(issue(command, { roles: ['DRIVER'] })).rejects.toMatchObject({ status: 403 });
    await expect(issue(command, { authType: 'SERVICE' })).rejects.toMatchObject({ status: 403 });
    const tenantB = { organizationId: 'ORG-B' };
    await expect(issue(command, tenantB)).rejects.toMatchObject({ status: 404 });
    expect(findFirst).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: { id: command.assetId, organizationId: 'ORG-B', deletedAt: null },
      }),
    );
    findFirst.mockResolvedValue({ organizationId: 'ORG-B', status: 'ACTIVE' });
    await expect(issue()).rejects.toMatchObject({ status: 404 });
    expect(simulate).toHaveBeenCalledTimes(1);
    expect(await issue(command, tenantB)).not.toEqual(first);
    expect(simulate.mock.calls[0]).not.toEqual(simulate.mock.calls[1]);
  });

  it('only replays the original reference after the quote expires', async () => {
    const { issue, simulate } = setup();
    const first = await issue();
    jest.setSystemTime(new Date(window.validFrom));
    await expect(issue()).resolves.toEqual(first);
    await expect(issue({ ...command, idempotencyKey: 'sample-other' })).rejects.toMatchObject({
      code: 'BUSINESS_RULE_VIOLATION',
    });
    expect(simulate).toHaveBeenCalledTimes(1);
  });

  it('rejects key reuse across actors, assets, offers, prices and coverage windows', async () => {
    const { issue, simulate } = setup();
    const first = issue();
    const conflict = { code: 'IDEMPOTENCY_KEY_REUSED' };
    await expect(issue({ ...command, assetId: 'AST-B' })).rejects.toMatchObject(conflict);
    await first;
    await expect(issue(command, { userId: 'USR-OTHER' })).rejects.toMatchObject(conflict);
    for (const change of [
      { sample: 'sampleB', offer: offers.sampleB },
      { offer: { ...selection.offer, premiumMinor: '1' } },
      { window: quotes.compare(new Date(window.validFrom)).window },
    ]) {
      await expect(
        issue({ ...command, selection: { ...selection, ...change } }),
      ).rejects.toMatchObject(conflict);
    }
    expect(simulate).toHaveBeenCalledTimes(1);
  });

  it.each([
    { sample: 'sampleB' },
    { offer: { ...selection.offer, premiumMinor: '12000001' } },
    { offer: { ...selection.offer, deductibleMinor: '2000001' } },
    { window: quotes.compare(new Date(window.validFrom)).window },
  ])('refuses changed terms before reserving a request %#', async (change) => {
    const { issue, simulate } = setup();
    await expect(
      issue({ ...command, selection: { ...selection, ...change } }),
    ).rejects.toMatchObject({
      code: 'BUSINESS_RULE_VIOLATION',
    });
    expect(simulate).not.toHaveBeenCalled();
    await expect(issue()).resolves.toMatchObject({ status: 'SIMULATED' });
  });

  it('refuses a stale selection across UTC midnight and an unavailable selected offer', async () => {
    const { issue, simulate, insurance } = setup();
    jest.setSystemTime(new Date(window.validFrom));
    await expect(issue()).rejects.toMatchObject({ status: 422 });
    jest.setSystemTime(now);
    const compare = jest.spyOn(insurance, 'compareQuotes').mockResolvedValue({
      source: 'FIXTURE',
      window,
      offers: { ...offers, sampleA: { status: 'UNAVAILABLE' } },
    });
    await expect(issue()).rejects.toMatchObject({ status: 422 });
    expect(simulate).not.toHaveBeenCalled();
    await expect(
      issue({ ...command, selection: { ...selection, sample: 'sampleB', offer: offers.sampleB } }),
    ).resolves.toMatchObject({ status: 'SIMULATED' });
    expect(compare).toHaveBeenCalledWith(command.assetId);
  });

  it.each([
    { renewalPolicyId: 'INS-TEST' },
    { organizationId: 'ORG-B' },
    { idempotencyKey: ' ' },
    { selection: { ...selection, offer: { ...selection.offer, premiumMinor: 12000000 } } },
    { selection: { ...selection, offer: { ...selection.offer, currency: 'USD' } } },
  ])('rejects malformed or out-of-scope requests %#', async (change) => {
    const { issue, simulate, findFirst } = setup();
    await expect(issue({ ...command, ...change })).rejects.toMatchObject({ status: 400 });
    expect(findFirst).not.toHaveBeenCalled();
    expect(simulate).not.toHaveBeenCalled();
  });

  it('keeps a timeout unverified across UTC midnight and a late response', async () => {
    const { issue, simulate } = setup();
    let finish!: () => void;
    simulate.mockImplementationOnce(
      (binding) =>
        new Promise((resolve) => {
          finish = () => resolve(new FixtureNewSaleProvider().simulate(binding));
        }),
    );
    const attempt = issue();
    await jest.advanceTimersByTimeAsync(timeoutMs);
    await expect(attempt).resolves.toEqual({ status: 'UNVERIFIED' });
    finish();
    await expect(issue()).resolves.toEqual({ status: 'UNVERIFIED' });
    await expect(issue({ ...command, assetId: 'AST-B' })).rejects.toMatchObject({ status: 409 });
    expect(simulate).toHaveBeenCalledTimes(1);
  });

  it('withholds references for misbound replies and suppresses provider errors', async () => {
    const { issue, simulate } = setup();
    simulate
      .mockResolvedValueOnce(await new FixtureNewSaleProvider().simulate('other'))
      .mockRejectedValueOnce(new Error('confidential'));
    await expect(issue()).resolves.toEqual({ status: 'UNVERIFIED' });
    await expect(issue({ ...command, idempotencyKey: 'sample-other' })).resolves.toEqual({
      status: 'UNVERIFIED',
    });
    expect(jest.getTimerCount()).toBe(0);
  });
});
