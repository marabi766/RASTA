import { Logger } from '@nestjs/common';
import { runWithContext, type RequestContext } from '@rasta/nest-common';
import { attemptDelegate, attemptStore } from '../../test/insurance-attempt-store';
import type { AssetRepository } from '../asset/asset.repository';
import type { AssetService } from '../asset/asset.service';
import { assetEnvSchema } from '../config/env';
import { IN_FLIGHT_WAIT_MS } from '../config/operation-budgets';
import type { LocalInsuranceQuoteAdapters } from './insurance-quote-comparison';
import { fixtureOffers as offers, fixtureSaleWindow, fixtureWindow } from './insurance-quotes';
import { createInsuranceService } from './insurance.service';
import { type AttemptKey, NewSaleAttemptStore } from './new-sale-attempt-store';
import {
  FixtureNewSaleProvider,
  InMemoryFixtureAcknowledgements,
  NewSaleIssuanceAdapter,
} from './new-sale-issuance';
import { countsForCurrentOwner, DEFAULT_TRANSFER_INSURANCE_POLICY } from './ownership';
import {
  InsuranceSimulations,
  RenewalIssuanceAdapter,
  simulationRequestSchema,
} from './renewal-issuance';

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
const expiry = new Date('2028-03-01T00:00:00Z');
const timeoutMs = 100;
const window = fixtureWindow(expiry);
const selection = { kind: 'REVIEWED', sample: 'sampleA', window, offer: offers.sampleA } as const;
const sourceCorrections = [{ insurerName: 'بیمه اصلاحی' }, { policyNumber: 'SEED-POL-CORRECTED' }];
const command = {
  assetId: 'AST-A',
  renewalPolicyId: 'INS-A',
  ownershipGeneration: 2,
  idempotencyKey: 'sample-key',
  selection,
};
const overlappingSale = {
  assetId: command.assetId,
  idempotencyKey: command.idempotencyKey,
  selection: { ...selection, window: fixtureSaleWindow(now), coverageOverlap: true },
} as const;

function setup(localQuotes?: LocalInsuranceQuoteAdapters) {
  const policy = {
    id: command.renewalPolicyId,
    assetId: command.assetId,
    organizationId: 'ORG-A',
    ownershipGeneration: command.ownershipGeneration,
    insurerName: 'بیمه نمونه',
    policyNumber: 'SEED-POL-0001',
    status: 'ACTIVE',
    coverage: 'THIRD_PARTY',
    validFrom: new Date('2027-03-01T00:00:00Z'),
    validTo: expiry,
    deletedAt: null,
  };
  const asset = {
    organizationId: policy.organizationId,
    ownershipGeneration: command.ownershipGeneration,
    status: 'ACTIVE',
    transfers: [{ id: 'first' }, { id: 'second' }],
    policies: [policy],
  };
  const findFirst = jest.fn().mockResolvedValue(asset);
  const insurance = createInsuranceService(
    { client: { asset: { findFirst } } } as unknown as AssetRepository,
    {
      policyCountsForCurrentOwner: (generation: number, row: typeof policy) =>
        countsForCurrentOwner(row, generation, DEFAULT_TRANSFER_INSURANCE_POLICY),
    } as unknown as AssetService,
    {
      EXPIRY_WARNING_DAYS: 30,
      RASTA_PROVINCE_PROFILE: assetEnvSchema.shape.RASTA_PROVINCE_PROFILE.parse(
        '{"provinceId":"sample","modules":["insurance"]}',
      ),
    },
    undefined,
    undefined,
    undefined,
    localQuotes,
  );
  const record = jest.spyOn(insurance, 'recordPolicy');
  const acknowledgements = new InMemoryFixtureAcknowledgements();
  const provider = new FixtureNewSaleProvider(acknowledgements);
  const dispatch = provider.simulate.bind(provider);
  const simulate = jest.spyOn(provider, 'simulate');
  const loseReply = (): void => {
    simulate.mockImplementationOnce(async (binding) => {
      await dispatch(binding);
      return new Promise<never>(() => {});
    });
  };
  const lookup = jest.spyOn(provider, 'lookup');
  const store = attemptStore();
  const adapter = new RenewalIssuanceAdapter(insurance, provider, timeoutMs, store);
  const issue = (input: unknown = command, context: Partial<RequestContext> = {}) =>
    runWithContext({ ...actor, ...context }, () => adapter.issue(input));
  const status = (input: unknown = command) => runWithContext(actor, () => adapter.status(input));
  return {
    issue,
    status,
    recover: (review?: Parameters<typeof adapter.recover>[2]) =>
      runWithContext(actor, () =>
        adapter.recover(command.assetId, command.renewalPolicyId, review),
      ),
    asset,
    policy,
    insurance,
    acknowledgements,
    provider,
    dispatch,
    simulate,
    lookup,
    record,
    store,
    loseReply,
  };
}

async function reviewedSale(insurance: ReturnType<typeof setup>['insurance']) {
  const { saleBindings } = await runWithContext(actor, () =>
    insurance.compareQuotes(overlappingSale.assetId, undefined, undefined, true),
  );
  if (!saleBindings) throw new Error('Missing fixture sale bindings');
  return {
    ...overlappingSale,
    selection: { ...overlappingSale.selection, adapterBinding: saleBindings.sampleA },
  };
}

describe('fixture renewal issuance', () => {
  beforeEach(() => {
    jest.useFakeTimers({ now });
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  describe('same-ID renewal adapter replacement', () => {
    function localAdapter(adapterId: string, offer: typeof offers.sampleA) {
      const provider = new FixtureNewSaleProvider(new InMemoryFixtureAcknowledgements());
      return {
        adapterId,
        quote: jest.fn(async () => ({ window, offer })),
        simulate: jest.fn(provider.simulate.bind(provider)),
        lookup: jest.fn(provider.lookup.bind(provider)),
      };
    }

    function pairedRenewal() {
      const sampleA = localAdapter('local-a', offers.sampleA);
      const sampleB = localAdapter('local-b', offers.sampleB);
      const replacement = localAdapter(sampleA.adapterId, offers.sampleA);
      const current = setup({ sampleA, sampleB });
      const { insurance } = current;
      const quotes = insurance['quotes'];
      if (!quotes?.newSaleAdapters) throw new Error('Missing paired quotes');
      const original = quotes.newSaleAdapters;
      const registry = jest.replaceProperty(quotes, 'newSaleAdapters', original);
      const replace = () => registry.replaceValue({ ...original, sampleA: replacement });
      const restore = () => registry.replaceValue(original);
      const { assetId, renewalPolicyId } = command;
      const compare = (service = insurance) =>
        runWithContext(actor, () =>
          service.compareQuotes(assetId, renewalPolicyId, undefined, false, true),
        );
      const reviewed = (
        quote: Awaited<ReturnType<typeof compare>>,
        sample: 'sampleA' | 'sampleB',
      ) => {
        const offer = quote.offers[sample];
        if (!quote.ownershipBinding || offer.status !== 'AVAILABLE')
          throw new Error('Missing renewal offer');
        return {
          assetId,
          renewalPolicyId,
          idempotencyKey: `renewal-${sample}`,
          ownershipBinding: quote.ownershipBinding,
          selection: { ...selection, sample, window: quote.window, offer },
        };
      };
      return { ...current, sampleA, sampleB, replacement, restore, replace, compare, reviewed };
    }

    it('withholds only the replaced quote and recovers the freshly reviewed policy after rollover', async () => {
      const {
        sampleA,
        sampleB,
        replacement,
        restore,
        replace,
        compare,
        reviewed,
        issue,
        recover,
        store,
        simulate,
        lookup,
        record,
        asset,
      } = pairedRenewal();
      const claim = jest.spyOn(store, 'claim');
      const previous = reviewed(await compare(), 'sampleA');
      sampleA.quote.mockImplementationOnce(async () => {
        await Promise.resolve();
        replace();
        return { window, offer: offers.sampleA };
      });
      const partial = await compare();
      expect(partial.offers).toEqual({
        sampleA: { status: 'UNAVAILABLE' },
        sampleB: offers.sampleB,
      });
      await expect(issue(previous)).rejects.toMatchObject({ status: 404 });
      expect(claim).not.toHaveBeenCalled();
      expect(sampleA.simulate).not.toHaveBeenCalled();
      await expect(issue(reviewed(partial, 'sampleB'))).resolves.toMatchObject({
        status: 'SIMULATED',
      });
      expect(sampleB.simulate).toHaveBeenCalledTimes(1);

      restore();
      const fresh = reviewed(await compare(), 'sampleA');
      const receipt = await issue(fresh);
      if (receipt.status !== 'SIMULATED') throw new Error('Missing renewal receipt');
      await expect(issue(fresh)).resolves.toEqual(receipt);
      jest.setSystemTime(expiry);
      const { ownershipBinding, selection: selected } = fresh;
      const review = { ownershipBinding, selection: selected };
      const recovered = {
        status: 'RECOVERED',
        reference: receipt.reference,
        ...review,
      };
      await expect(recover(review)).resolves.toEqual(recovered);
      replace();
      const saved = await recover({ ...review, savedOnly: true, includeChoices: true });
      if (saved.status !== 'CHOICES' || !saved.choices[0]) throw new Error('Missing saved receipt');
      const selectedReceipt = { ...review, savedOnly: true as const, choice: saved.choices[0] };
      await expect(recover(selectedReceipt)).resolves.toEqual(recovered);
      asset.transfers[1] = { id: 'returned' };
      await expect(recover(selectedReceipt)).resolves.toEqual({ status: 'UNVERIFIED' });
      expect(claim).toHaveBeenCalledTimes(2);
      expect(sampleA.simulate).toHaveBeenCalledTimes(1);
      for (const action of [
        replacement.quote,
        replacement.simulate,
        replacement.lookup,
        sampleA.lookup,
        sampleB.lookup,
        simulate,
        lookup,
        record,
      ])
        expect(action).not.toHaveBeenCalled();
    });

    it('requires a fresh review of changed terms on a newly bound same-ID instance', async () => {
      const { sampleA, sampleB, compare, reviewed } = pairedRenewal();
      const previous = reviewed(await compare(), 'sampleB');
      const repriced = {
        ...offers.sampleB,
        premiumMinor: (BigInt(offers.sampleB.premiumMinor) + 1n).toString(),
      };
      const replacement = localAdapter(sampleB.adapterId, repriced);
      const current = setup({ sampleA, sampleB: replacement });
      const claim = jest.spyOn(current.store, 'claim');
      await expect(current.issue(previous)).rejects.toMatchObject({
        status: 422,
        code: 'BUSINESS_RULE_VIOLATION',
        details: [{ path: 'selection.offer', code: 'RENEWAL_REPRICED_BEFORE_CLAIM' }],
      });
      expect(claim).not.toHaveBeenCalled();
      expect(replacement.simulate).not.toHaveBeenCalled();
      const fresh = reviewed(await compare(current.insurance), 'sampleB');
      expect(fresh.selection.offer).toEqual(repriced);
      await expect(current.issue(fresh)).resolves.toMatchObject({ status: 'SIMULATED' });
      expect(claim).toHaveBeenCalledTimes(1);
      expect(replacement.simulate).toHaveBeenCalledTimes(1);
      expect(sampleB.simulate).not.toHaveBeenCalled();
      expect(current.simulate).not.toHaveBeenCalled();
    });

    it('withholds a late lookup reply on quote replacement and recovers without redispatch', async () => {
      const { sampleA, replacement, replace, restore, compare, reviewed, issue, status, store } =
        pairedRenewal();
      const input = reviewed(await compare(), 'sampleA');
      const fixture = new FixtureNewSaleProvider(undefined, 'LOSE_REPLY_AFTER_ACCEPTANCE');
      const claim = jest.spyOn(store, 'claim');
      sampleA.simulate.mockImplementationOnce(fixture.simulate.bind(fixture));
      sampleA.lookup.mockImplementation(fixture.lookup.bind(fixture));
      await expect(issue(input)).resolves.toEqual({ status: 'UNVERIFIED' });
      const [request] = claim.mock.calls[0]!;
      const read = () => runWithContext(actor, () => store.read(request));
      const pending = await read();
      expect(pending).toMatchObject({ outcome: { status: 'TIMED_OUT' } });
      sampleA.lookup.mockImplementationOnce(async (binding) => {
        const reply = await fixture.lookup(binding);
        replace();
        return reply;
      });
      await expect(status(input)).rejects.toMatchObject({ status: 404 });
      await expect(read()).resolves.toEqual(pending);
      restore();
      const receipt = await status(input);
      expect(receipt).toMatchObject({ status: 'SIMULATED' });
      await expect(status(input)).resolves.toEqual(receipt);
      expect(claim).toHaveBeenCalledTimes(1);
      expect(sampleA.simulate).toHaveBeenCalledTimes(1);
      expect(sampleA.lookup.mock.calls).toEqual(Array(2).fill(sampleA.simulate.mock.calls[0]));
      expect(replacement.simulate).not.toHaveBeenCalled();
      expect(replacement.lookup).not.toHaveBeenCalled();
    });

    it.each(['dispatch only', 'both registries'])(
      'withholds the price when the same-ID replacement takes over %s before confirmation',
      async (target) => {
        const { insurance, sampleA, replacement, replace, compare, reviewed, issue, store } =
          pairedRenewal();
        const input = reviewed(await compare(), 'sampleA');
        const claim = jest.spyOn(store, 'claim');
        const pair = insurance.renewalAdapters;
        if (!pair) throw new Error('Missing renewal pair');
        jest.replaceProperty(insurance, 'renewalAdapters', { ...pair, sampleA: replacement });
        if (target === 'both registries') replace();
        await expect(compare()).resolves.toMatchObject({
          offers: { sampleA: { status: 'UNAVAILABLE' }, sampleB: offers.sampleB },
        });
        await expect(issue(input)).rejects.toMatchObject({ status: 404 });
        expect(claim).not.toHaveBeenCalled();
        expect(sampleA.simulate).not.toHaveBeenCalled();
        expect(replacement.simulate).not.toHaveBeenCalled();
      },
    );

    it.each(['before claim', 'before dispatch'] as const)(
      'refuses a quote registry swap during confirmation %s',
      async (stage) => {
        const { sampleA, replacement, replace, compare, reviewed, issue, store, simulate } =
          pairedRenewal();
        const input = reviewed(await compare(), 'sampleA');
        const claim = jest.spyOn(store, 'claim');
        if (stage === 'before dispatch')
          sampleA.quote.mockResolvedValueOnce({ window, offer: offers.sampleA });
        sampleA.quote.mockImplementationOnce(async () => {
          replace();
          return { window, offer: offers.sampleA };
        });
        await expect(issue(input)).rejects.toMatchObject({ status: 404 });
        expect(claim).toHaveBeenCalledTimes(stage === 'before claim' ? 0 : 1);
        expect(sampleA.simulate).not.toHaveBeenCalled();
        expect(replacement.simulate).not.toHaveBeenCalled();
        expect(simulate).not.toHaveBeenCalled();
      },
    );
  });

  describe('review recovery after removing the local adapter pair', () => {
    const priced = { ...offers.sampleA, premiumMinor: '9007199254740993' };
    const list = { includeChoices: true, savedOnly: true };
    const unverified = { status: 'UNVERIFIED' };

    function afterReceiptRead(change: (request: AttemptKey, token: string) => Promise<void>): void {
      const read = NewSaleAttemptStore.prototype.readReceiptAttempt;
      jest
        .spyOn(NewSaleAttemptStore.prototype, 'readReceiptAttempt')
        .mockImplementationOnce(async function (this: NewSaleAttemptStore, request) {
          const saved = await read.call(this, request);
          if (!saved) throw new Error('Missing saved attempt');
          await change(request, saved.token);
          return saved;
        });
    }

    async function restart(offer = priced) {
      jest.spyOn(Logger.prototype, 'log').mockImplementation(() => {});
      const current = setup();
      const quote = jest.fn((period: typeof window) => ({ window: period, offer }));
      const original = setup({
        sampleA: {
          adapterId: 'original-a',
          quote,
          simulate: current.provider.simulate.bind(current.provider),
          lookup: current.provider.lookup.bind(current.provider),
        },
        sampleB: {
          adapterId: 'original-b',
          capability: 'COMPARISON_ONLY',
          quote: (period) => ({ window: period, offer: offers.sampleB }),
        },
      });
      const attempts = attemptDelegate();
      const repository = { client: { idempotencyKey: attempts } } as unknown as AssetRepository;
      const fallbackDispatch = jest.spyOn(FixtureNewSaleProvider.prototype, 'simulate');
      const fallbackLookup = jest.spyOn(FixtureNewSaleProvider.prototype, 'lookup');
      const initial = new InsuranceSimulations(original.insurance, repository);
      const restarted = new InsuranceSimulations(current.insurance, repository);
      const { assetId, renewalPolicyId, idempotencyKey } = command;
      const { ownershipBinding } = await runWithContext(actor, () =>
        original.insurance.renewalReceiptContext(assetId, renewalPolicyId),
      );
      const review = { ownershipBinding, selection: { ...selection, offer } };
      const run = (
        simulations: InsuranceSimulations,
        key: string,
        body: object,
        context: Partial<RequestContext> = {},
      ) =>
        runWithContext({ ...actor, ...context }, () =>
          simulations.run(
            assetId,
            key,
            simulationRequestSchema.parse({ receipt: 'BOUND_V1', renewalPolicyId, ...body }),
            'test-token',
          ),
        );
      const issue = (key = idempotencyKey) =>
        run(initial, key, { operation: 'RENEWAL_SIMULATION', ...review });
      const recover = (options: object = {}, context: Partial<RequestContext> = {}) =>
        run(
          restarted,
          'recovery-key',
          { operation: 'RENEWAL_REVIEW_RECOVERY', review, ...options },
          context,
        );
      const withoutReview = () =>
        run(restarted, 'recovery-key', {
          operation: 'RENEWAL_RECOVERY',
          includePriceChoices: true,
          savedOnly: true,
        });
      const recoverPaired = (options: object, context: Partial<RequestContext> = {}) =>
        run(
          initial,
          'recovery-key',
          { operation: 'RENEWAL_RECOVERY', includePriceChoices: true, ...options },
          context,
        );
      const expectReadOnly = (issued = 1): void => {
        expect(current.simulate).toHaveBeenCalledTimes(issued);
        for (const action of [current.lookup, current.record, fallbackDispatch, fallbackLookup])
          expect(action).not.toHaveBeenCalled();
      };
      return {
        ...current,
        original,
        attempts,
        issue,
        recover,
        recoverPaired,
        review,
        quote,
        withoutReview,
        expectReadOnly,
      };
    }

    it('signs rollover during inspection and keeps saved receipts scoped and read-only', async () => {
      const {
        original,
        recoverPaired,
        review,
        quote,
        issue,
        loseReply,
        expectReadOnly,
        attempts,
        withoutReview,
      } = await restart();
      const first = await issue();
      if (first.status !== 'SIMULATED') throw new Error('Missing simulation receipt');
      loseReply();
      const pending = issue('timed-out');
      await jest.advanceTimersByTimeAsync(IN_FLIGHT_WAIT_MS);
      await expect(pending).resolves.toEqual(unverified);
      quote.mockClear();
      const claim = jest.spyOn(attempts, 'createMany');
      const finish = jest.spyOn(attempts, 'updateMany');
      const saved = await recoverPaired({ savedOnly: true });
      if (saved.status !== 'CHOICES' || !saved.choices[0]) throw new Error('Missing saved choice');
      const choice = saved.choices[0];
      const inspect = { pendingReview: { action: 'INSPECT', choice } };
      const open = await recoverPaired(inspect);
      if (open.status !== 'PENDING_REVIEW') throw new Error('Missing pending review');
      expect(open).toEqual({
        status: 'PENDING_REVIEW',
        ...review,
        reviewProof: expect.stringMatching(/^[\w-]{43}$/),
      });

      const read = original.insurance.renewalReceiptContext.bind(original.insurance);
      jest
        .spyOn(original.insurance, 'renewalReceiptContext')
        .mockImplementationOnce(async (...args) => {
          const snapshot = await read(...args);
          jest.setSystemTime(expiry);
          return snapshot;
        });
      const closed = await recoverPaired(inspect);
      if (closed.status !== 'PENDING_REVIEW') throw new Error('Missing closed review');
      expect(closed).toEqual({
        ...open,
        renewalWindowClosed: true,
        reviewProof: expect.stringMatching(/^[\w-]{43}$/),
      });
      expect(closed.reviewProof).not.toBe(open.reviewProof);
      await expect(recoverPaired(inspect)).resolves.toEqual(closed);
      const select = { savedOnly: true, choice };
      await expect(recoverPaired(select)).resolves.toEqual({
        status: 'RECOVERED',
        ...review,
        reference: first.reference,
        receiptProof: expect.stringMatching(/^[\w-]{43}$/),
      });
      await expect(
        recoverPaired({ pendingReview: { action: 'RECONCILE', choice, ...review } }),
      ).rejects.toMatchObject({ status: 422 });
      await expect(withoutReview()).resolves.toEqual(unverified);
      await expect(recoverPaired(inspect, { userId: 'USR-B' })).resolves.toEqual(unverified);
      await expect(recoverPaired(inspect, { organizationId: 'ORG-B' })).rejects.toMatchObject({
        status: 404,
      });
      await expect(recoverPaired(inspect, { roles: ['DRIVER'] })).rejects.toMatchObject({
        status: 403,
      });
      original.asset.ownershipGeneration += 2;
      original.policy.ownershipGeneration += 2;
      original.asset.transfers.push({ id: 'third' }, { id: 'fourth' });
      await expect(recoverPaired(inspect)).resolves.toEqual(unverified);
      await expect(recoverPaired(select)).resolves.toEqual(unverified);
      expectReadOnly(2);
      for (const action of [claim, finish, quote, original.record])
        expect(action).not.toHaveBeenCalled();
    });

    it.each([
      { terms: 'fixture', offer: offers.sampleA },
      { terms: 'protected', offer: priced },
    ])(
      'recovers one sealed $terms review without the key or a provider after rollover',
      async ({ offer }) => {
        const { issue, recover, review, expectReadOnly, quote, insurance, attempts } =
          await restart(offer);
        const first = await issue();
        if (first.status !== 'SIMULATED') throw new Error('Missing simulation receipt');
        const compare = jest.spyOn(insurance, 'compareQuotes');
        const claim = jest.spyOn(attempts, 'createMany');
        const finish = jest.spyOn(attempts, 'updateMany');
        quote.mockClear();
        jest.setSystemTime(expiry);
        const receipt = {
          status: 'RECOVERED',
          reference: first.reference,
          receiptProof: expect.stringMatching(/^[\w-]{43}$/),
          ...review,
        };
        await expect(recover()).resolves.toEqual(receipt);
        await expect(recover({ includeChoices: true })).resolves.toEqual(receipt);
        const saved = await recover(list);
        expect(saved).toEqual({
          status: 'CHOICES',
          choices: [expect.stringMatching(/^rc1_[a-f0-9]{64}$/)],
          unresolved: false,
          choicesProof: expect.stringMatching(/^[\w-]{43}$/),
        });
        if (saved.status !== 'CHOICES') throw new Error('Missing saved choice');
        await expect(recover({ savedOnly: true, choice: saved.choices[0] })).resolves.toEqual(
          receipt,
        );
        expectReadOnly();
        for (const action of [compare, quote, claim, finish]) expect(action).not.toHaveBeenCalled();
      },
    );

    it('withholds ambiguous receipts even for saved choices and invalidates a prior choice', async () => {
      const { issue, recover, expectReadOnly } = await restart();
      await expect(issue()).resolves.toMatchObject({ status: 'SIMULATED' });
      const saved = await recover(list);
      if (saved.status !== 'CHOICES') throw new Error('Missing saved choice');
      await expect(issue('another-key')).resolves.toMatchObject({ status: 'SIMULATED' });
      for (const options of [
        {},
        { includeChoices: true },
        list,
        { savedOnly: true, choice: saved.choices[0] },
      ])
        await expect(recover(options)).resolves.toEqual(unverified);
      expectReadOnly(2);
    });

    it('rechecks uniqueness when a second matching claim arrives during the read', async () => {
      const { issue, recover, expectReadOnly } = await restart();
      await expect(issue()).resolves.toMatchObject({ status: 'SIMULATED' });
      afterReceiptRead(async () => {
        await expect(issue('late-key')).resolves.toMatchObject({ status: 'SIMULATED' });
      });
      await expect(recover()).resolves.toEqual(unverified);
      expectReadOnly(2);
    });

    it('withholds a changed seal and fails closed on the damaged record', async () => {
      const { issue, recover, attempts, expectReadOnly } = await restart();
      await expect(issue()).resolves.toMatchObject({ status: 'SIMULATED' });
      afterReceiptRead(async ({ key, requestHash }, claimToken) => {
        const where = {
          organizationId: actor.organizationId!,
          endpoint: 'insurance:renewal:fixture:v1',
          key,
          requestHash,
          claimToken,
          state: 'COMPLETED' as const,
        };
        const damaged = claimToken.slice(0, -1) + (claimToken.endsWith('0') ? '1' : '0');
        await expect(
          attempts.updateMany({ where, data: { claimToken: damaged } }),
        ).resolves.toEqual({ count: 1 });
      });
      await expect(recover()).resolves.toEqual(unverified);
      await expect(recover(list)).rejects.toMatchObject({ status: 500 });
      expectReadOnly();
    });

    it('requires the original binding, policy, exact rial amounts and coverage window', async () => {
      const { issue, recover, review, insurance, policy, asset, withoutReview, expectReadOnly } =
        await restart();
      await expect(issue()).resolves.toMatchObject({ status: 'SIMULATED' });
      const { ownershipBinding } = await runWithContext(actor, () =>
        insurance.renewalReceiptContext(command.assetId, command.renewalPolicyId),
      );
      expect(ownershipBinding).not.toEqual(review.ownershipBinding);
      await expect(withoutReview()).resolves.toEqual(unverified);
      await expect(recover({ review: { ...review, ownershipBinding } })).resolves.toEqual(
        unverified,
      );
      const offer = { ...priced, premiumMinor: '9007199254740992' };
      const repriced = { ...review, selection: { ...review.selection, offer } };
      await expect(recover({ review: repriced, ...list })).resolves.toEqual(unverified);
      asset.policies.push({ ...policy, id: 'INS-B' });
      await expect(recover({ renewalPolicyId: 'INS-B' })).resolves.toEqual(unverified);
      policy.validTo = new Date('2028-03-02T00:00:00Z');
      await expect(recover()).resolves.toEqual(unverified);
      policy.validTo = expiry;
      policy.policyNumber = 'SEED-POL-CORRECTED';
      await expect(recover(list)).resolves.toEqual(unverified);
      expectReadOnly();
    });

    it('keeps actor, role and tenant checks on the saved review', async () => {
      const { issue, recover, expectReadOnly } = await restart();
      await expect(issue()).resolves.toMatchObject({ status: 'SIMULATED' });
      await expect(recover(list, { userId: 'USR-B' })).resolves.toEqual(unverified);
      await expect(recover(list, { organizationId: 'ORG-B' })).rejects.toMatchObject({
        status: 404,
      });
      await expect(recover({}, { roles: ['DRIVER'] })).rejects.toMatchObject({ status: 403 });
      await expect(recover({}, { authType: 'SERVICE' })).rejects.toMatchObject({ status: 403 });
      expectReadOnly();
    });

    it('rechecks a transfer back during recovery and rejects the previous owner history', async () => {
      const { issue, recover, asset, policy, insurance, expectReadOnly } = await restart();
      await expect(issue()).resolves.toMatchObject({ status: 'SIMULATED' });
      const read = insurance.renewalReceiptContext.bind(insurance);
      jest.spyOn(insurance, 'renewalReceiptContext').mockImplementationOnce(async (...args) => {
        const context = await read(...args);
        asset.ownershipGeneration += 2;
        policy.ownershipGeneration += 2;
        asset.transfers.push({ id: 'third' }, { id: 'fourth' });
        return context;
      });
      await expect(recover()).rejects.toMatchObject({ status: 404 });
      await expect(recover()).resolves.toEqual(unverified);
      await expect(recover(list)).resolves.toEqual(unverified);
      expectReadOnly();
    });

    it('never looks up a lost reply through a replacement even on explicit reconciliation', async () => {
      const { issue, recover, loseReply, expectReadOnly } = await restart();
      loseReply();
      const pending = issue();
      await jest.advanceTimersByTimeAsync(IN_FLIGHT_WAIT_MS);
      await expect(pending).resolves.toEqual(unverified);
      for (const options of [{}, list, { includeChoices: true, reconcileUnresolved: true }])
        await expect(recover(options)).resolves.toEqual(unverified);
      expectReadOnly();
    });
  });

  it('coalesces lost-receipt reads of the second offer and ignores unrelated attempts', async () => {
    const { issue, recover, insurance, simulate, lookup, record, loseReply } = setup();
    const { assetId, renewalPolicyId } = command;
    const { ownershipBinding } = await runWithContext(actor, () =>
      insurance.compareQuotes(assetId, renewalPolicyId, undefined, false, true),
    );
    await issue();
    await expect(recover()).resolves.toEqual({ status: 'UNVERIFIED' });
    const bound = {
      assetId,
      renewalPolicyId,
      ownershipBinding,
      idempotencyKey: 'second-offer',
      selection: { ...selection, sample: 'sampleB', offer: offers.sampleB },
    };
    loseReply();
    const pending = issue(bound);
    await jest.advanceTimersByTimeAsync(timeoutMs);
    await expect(pending).resolves.toEqual({ status: 'UNVERIFIED' });
    const [first, second] = await Promise.all([recover(), recover()]);
    expect(first).toEqual({
      status: 'RECOVERED',
      reference: expect.stringMatching(/^SIM-/),
      selection: bound.selection,
      ownershipBinding,
    });
    expect(second).toEqual(first);
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(lookup).toHaveBeenCalledWith(simulate.mock.calls[1]![0]);
    expect(simulate).toHaveBeenCalledTimes(2);
    expect(record).not.toHaveBeenCalled();
  });

  it.each(['automatic', 'reviewed'])(
    'withholds the %s receipt when a duplicate arrives during lookup',
    async (mode) => {
      const { issue, recover, insurance, simulate, lookup, record, loseReply, provider } = setup();
      const { assetId, renewalPolicyId, idempotencyKey } = command;
      const { ownershipBinding } = await runWithContext(actor, () =>
        insurance.compareQuotes(assetId, renewalPolicyId, undefined, false, true),
      );
      if (!ownershipBinding) throw new Error('Missing ownership binding');
      const target = mode === 'reviewed' ? { selection, ownershipBinding } : undefined;
      const bound = { assetId, renewalPolicyId, idempotencyKey, ownershipBinding, selection };
      loseReply();
      const pending = issue(bound);
      await jest.advanceTimersByTimeAsync(timeoutMs);
      await expect(pending).resolves.toEqual({ status: 'UNVERIFIED' });
      lookup.mockImplementationOnce(async (binding) => {
        await issue({ ...bound, idempotencyKey: 'later-review' });
        return FixtureNewSaleProvider.prototype.lookup.call(provider, binding);
      });
      await expect(recover(target)).resolves.toEqual({ status: 'UNVERIFIED' });
      await expect(recover(target)).resolves.toEqual({ status: 'UNVERIFIED' });
      expect(lookup).toHaveBeenCalledTimes(1);
      expect(simulate).toHaveBeenCalledTimes(2);
      expect(record).not.toHaveBeenCalled();
    },
  );

  it('coalesces and durably replays one opaque simulation without writing coverage', async () => {
    const { issue, status, simulate, record, lookup, store, insurance } = setup();
    const [first, second] = await Promise.all([issue(), issue()]);
    expect(first).toEqual({ status: 'SIMULATED', reference: expect.stringMatching(/^SIM-/) });
    expect(second).toEqual(first);
    const restarted = new RenewalIssuanceAdapter(
      insurance,
      new FixtureNewSaleProvider(),
      timeoutMs,
      store,
    );
    await expect(runWithContext(actor, () => restarted.issue(command))).resolves.toEqual(first);
    await expect(status()).resolves.toEqual(first);
    expect(simulate).toHaveBeenCalledTimes(1);
    expect(simulate).toHaveBeenCalledWith(expect.stringMatching(/^[a-f0-9]{64}$/));
    expect(lookup).not.toHaveBeenCalled();
    expect(record).not.toHaveBeenCalled();
  });

  it('replays a completed renewal after withdrawal but still checks a new key', async () => {
    const { issue, status, insurance, simulate, lookup, store, record } = setup();
    const saved = await issue();
    expect(saved.status).toBe('SIMULATED');
    const claim = jest.spyOn(store, 'claim');
    const compare = jest.spyOn(insurance, 'compareQuotes').mockResolvedValue({
      source: 'FIXTURE',
      window,
      offers: { ...offers, sampleA: { status: 'UNAVAILABLE' } },
    });

    await expect(issue()).resolves.toEqual(saved);
    await expect(status()).resolves.toEqual(saved);
    expect(compare).not.toHaveBeenCalled();
    await expect(issue({ ...command, idempotencyKey: 'another-key' })).rejects.toMatchObject({
      status: 422,
    });
    expect(compare).toHaveBeenCalledTimes(1);
    expect(claim).not.toHaveBeenCalled();
    expect(simulate).toHaveBeenCalledTimes(1);
    expect(lookup).not.toHaveBeenCalled();
    expect(record).not.toHaveBeenCalled();
  });

  it('withholds a stored receipt if the policy window changes during the read', async () => {
    const { issue, policy, store, simulate, lookup, insurance } = setup();
    await expect(issue()).resolves.toMatchObject({ status: 'SIMULATED' });
    const compare = jest.spyOn(insurance, 'compareQuotes');
    const read = store.read.bind(store);
    jest.spyOn(store, 'read').mockImplementationOnce(async (request) => {
      const prior = await read(request);
      policy.validTo = new Date('2028-03-02T00:00:00Z');
      return prior;
    });
    await expect(issue()).rejects.toMatchObject({ status: 422 });
    expect(compare).not.toHaveBeenCalled();
    expect(simulate).toHaveBeenCalledTimes(1);
    expect(lookup).not.toHaveBeenCalled();
  });

  it('rejects an unbound new sale after transfer before reserving the key', async () => {
    const { insurance, provider, store, simulate } = setup();
    const sale = new NewSaleIssuanceAdapter(insurance, provider, timeoutMs, store);
    const claim = jest.spyOn(store, 'claim');
    await expect(runWithContext(actor, () => sale.issue(overlappingSale))).rejects.toMatchObject({
      status: 422,
    });
    expect(claim).not.toHaveBeenCalled();
    expect(simulate).not.toHaveBeenCalled();
  });

  it('separates the renewal key from the new-sale key', async () => {
    const { issue, insurance, provider, store } = setup();
    const sale = new NewSaleIssuanceAdapter(insurance, provider, timeoutMs, store);
    const input = await reviewedSale(insurance);
    const first = await runWithContext(actor, () => sale.issue(input));
    expect(first.status).toBe('SIMULATED');
    const renewal = await issue();
    expect(renewal.status).toBe('SIMULATED');
    expect(renewal).not.toEqual(first);
  });

  const simulations = [
    ['new sale', NewSaleIssuanceAdapter, reviewedSale],
    ['renewal', RenewalIssuanceAdapter, () => command],
  ] as const;

  it.each(simulations)(
    'recovers a malformed %s reply only on bound lookup across concurrent retries',
    async (_, Adapter, review) => {
      const { insurance, provider, store, dispatch, simulate, lookup, acknowledgements, record } =
        setup();
      const input = await review(insurance);
      const write = jest.spyOn(acknowledgements, 'recordIfAbsent');
      const first = new Adapter(insurance, provider, timeoutMs, store);
      const cold = new Adapter(insurance, provider, timeoutMs, store);
      const issue = (adapter = first) => runWithContext(actor, () => adapter.issue(input));
      const status = (adapter = cold) => runWithContext(actor, () => adapter.status(input));
      simulate.mockImplementationOnce(async (binding) => ({
        ...(await dispatch(binding)),
        reference: 'malformed',
      }));

      const uncertain = { status: 'UNVERIFIED' };
      await expect(Promise.all([issue(), issue()])).resolves.toEqual([uncertain, uncertain]);
      await expect(Promise.all([issue(), issue(cold)])).resolves.toEqual([uncertain, uncertain]);
      expect(lookup).not.toHaveBeenCalled();
      const [accepted] = write.mock.calls[0];
      lookup.mockResolvedValueOnce({ ...accepted, binding: 'other' });
      await expect(status()).resolves.toEqual(uncertain);
      await expect(issue()).resolves.toEqual(uncertain);
      const receipt = { status: 'SIMULATED', reference: `SIM-${accepted.reference}` };
      await expect(Promise.all([status(), status(first)])).resolves.toEqual([receipt, receipt]);
      await expect(issue(cold)).resolves.toEqual(receipt);
      await expect(status()).resolves.toEqual(receipt);
      expect(lookup.mock.calls).toEqual(Array(3).fill([accepted.binding]));
      expect(simulate).toHaveBeenCalledTimes(1);
      expect(write).toHaveBeenCalledTimes(1);
      expect(record).not.toHaveBeenCalled();
      expect(jest.getTimerCount()).toBe(0);
    },
  );

  it.each(simulations)(
    'rejects late %s replies even when the timer has not run',
    async (_, Adapter, review) => {
      const { insurance, provider, store, dispatch, simulate, lookup, acknowledgements, record } =
        setup();
      const input = await review(insurance);
      const adapter = new Adapter(insurance, provider, timeoutMs, store);
      const issue = () => runWithContext(actor, () => adapter.issue(input));
      const status = () => runWithContext(actor, () => adapter.status(input));
      const finish = jest.spyOn(store, 'finish');
      const write = jest.spyOn(acknowledgements, 'recordIfAbsent');

      // Let promise continuations run while the timer queue and wall clock stay frozen.
      let elapsed = 0;
      jest.spyOn(performance, 'now').mockImplementation(() => elapsed);
      simulate.mockImplementationOnce((binding) => {
        elapsed += timeoutMs + 1;
        return dispatch(binding);
      });
      let lookupMs = timeoutMs + 1;
      lookup.mockImplementation(async (binding) => {
        const reply = await acknowledgements.lookup(binding);
        elapsed += lookupMs;
        return reply;
      });

      const uncertain = { status: 'UNVERIFIED' };
      await expect(issue()).resolves.toEqual(uncertain);
      await expect(issue()).resolves.toEqual(uncertain);
      expect(lookup).not.toHaveBeenCalled();
      await expect(status()).resolves.toEqual(uncertain);
      lookupMs = timeoutMs;
      await expect(status()).resolves.toEqual(uncertain);
      await expect(issue()).resolves.toEqual(uncertain);
      expect(finish.mock.calls.map((call) => call[2])).toEqual([{ status: 'TIMED_OUT' }]);

      const original = write.mock.calls[0]![0];
      const recovered = { status: 'SIMULATED', reference: `SIM-${original.reference}` };
      lookupMs = timeoutMs - 1;
      await expect(status()).resolves.toEqual(recovered);
      await expect(issue()).resolves.toEqual(recovered);
      expect(lookup.mock.calls).toEqual([
        [original.binding],
        [original.binding],
        [original.binding],
      ]);
      expect(simulate).toHaveBeenCalledTimes(1);
      expect(write).toHaveBeenCalledTimes(1);
      expect(record).not.toHaveBeenCalled();
      expect(jest.getTimerCount()).toBe(0);
    },
  );

  it('rejects a different actor, selected sample, policy or ownership generation under one key', async () => {
    const { issue, simulate, policy, asset } = setup();
    await issue();
    const conflict = { code: 'IDEMPOTENCY_KEY_REUSED' };
    await expect(issue(command, { userId: 'USR-OTHER' })).rejects.toMatchObject(conflict);
    await expect(
      issue({ ...command, selection: { ...selection, sample: 'sampleB', offer: offers.sampleB } }),
    ).rejects.toMatchObject(conflict);
    policy.id = 'INS-B';
    await expect(issue({ ...command, renewalPolicyId: policy.id })).rejects.toMatchObject(conflict);
    policy.id = command.renewalPolicyId;
    asset.ownershipGeneration++;
    asset.transfers.push({ id: 'third' });
    await expect(
      issue({ ...command, ownershipGeneration: asset.ownershipGeneration }),
    ).rejects.toMatchObject(conflict);
    expect(simulate).toHaveBeenCalledTimes(1);
  });

  it('checks user, role, organization and policy scope before returning a stored result', async () => {
    const { issue, policy, simulate } = setup();
    await issue();
    await expect(issue(command, { authType: 'SERVICE' })).rejects.toMatchObject({ status: 403 });
    await expect(issue(command, { roles: ['DRIVER'] })).rejects.toMatchObject({ status: 403 });
    await expect(issue(command, { organizationId: 'ORG-B' })).rejects.toMatchObject({
      status: 404,
    });
    policy.organizationId = 'ORG-B';
    await expect(issue()).rejects.toMatchObject({ status: 404 });
    expect(simulate).toHaveBeenCalledTimes(1);
  });

  it('blocks transfer during the claim even when the policy follows the vehicle', async () => {
    const { issue, store, asset, simulate } = setup();
    const claim = store.claim.bind(store);
    jest.spyOn(store, 'claim').mockImplementationOnce(async (request) => {
      const token = await claim(request);
      asset.ownershipGeneration++;
      return token;
    });
    await expect(issue()).rejects.toMatchObject({ status: 404 });
    expect(simulate).not.toHaveBeenCalled();
  });

  it.each(sourceCorrections)(
    'rejects a stale bound review before pending lookup %#',
    async (correction) => {
      const {
        issue,
        status,
        recover,
        insurance,
        policy,
        store,
        simulate,
        lookup,
        record,
        loseReply,
      } = setup();
      const { assetId, renewalPolicyId, idempotencyKey } = command;
      const { ownershipBinding } = await runWithContext(actor, () =>
        insurance.compareQuotes(assetId, renewalPolicyId, undefined, false, true),
      );
      const bound = { assetId, renewalPolicyId, idempotencyKey, ownershipBinding, selection };
      loseReply();
      const pending = issue(bound);
      await jest.advanceTimersByTimeAsync(timeoutMs);
      await expect(pending).resolves.toEqual({ status: 'UNVERIFIED' });

      Object.assign(policy, correction);
      const read = jest.spyOn(store, 'read');
      await expect(status(bound)).rejects.toMatchObject({ status: 404 });
      await expect(issue(bound)).rejects.toMatchObject({ status: 404 });
      expect(read).not.toHaveBeenCalled();
      await expect(recover()).resolves.toEqual({ status: 'UNVERIFIED' });
      expect(lookup).not.toHaveBeenCalled();
      expect(simulate).toHaveBeenCalledTimes(1);
      expect(record).not.toHaveBeenCalled();
    },
  );

  it.each(sourceCorrections)(
    'pins a generation-only attempt to its original source %#',
    async (correction) => {
      const { issue, status, policy, simulate, lookup, record, loseReply } = setup();
      loseReply();
      const pending = issue();
      await jest.advanceTimersByTimeAsync(timeoutMs);
      await expect(pending).resolves.toEqual({ status: 'UNVERIFIED' });

      Object.assign(policy, correction);
      const conflict = { status: 409, code: 'IDEMPOTENCY_KEY_REUSED' };
      await expect(status()).rejects.toMatchObject(conflict);
      await expect(issue()).rejects.toMatchObject(conflict);
      expect(lookup).not.toHaveBeenCalled();
      expect(simulate).toHaveBeenCalledTimes(1);
      expect(record).not.toHaveBeenCalled();
    },
  );

  it.each([{ validFrom: new Date('2027-03-02T00:00:00Z') }, ...sourceCorrections])(
    'blocks a bound renewal when the policy changes during the claim %#',
    async (correction) => {
      const { issue, insurance, policy, store, simulate, lookup, record } = setup();
      const { assetId, renewalPolicyId, idempotencyKey } = command;
      const { ownershipBinding } = await runWithContext(actor, () =>
        insurance.compareQuotes(assetId, renewalPolicyId, undefined, false, true),
      );
      const bound = { assetId, renewalPolicyId, idempotencyKey, ownershipBinding, selection };
      const finish = jest.spyOn(store, 'finish');
      const claim = store.claim.bind(store);
      jest.spyOn(store, 'claim').mockImplementationOnce(async (request) => {
        const token = await claim(request);
        Object.assign(policy, correction);
        return token;
      });
      await expect(issue(bound)).rejects.toMatchObject({ status: 404 });
      expect(finish).toHaveBeenCalledWith(expect.anything(), expect.anything(), {
        status: 'UNVERIFIED',
      });
      expect(simulate).not.toHaveBeenCalled();
      expect(lookup).not.toHaveBeenCalled();
      expect(record).not.toHaveBeenCalled();
    },
  );

  it('blocks a withdrawn offer between review and dispatch', async () => {
    const { issue, status, insurance, simulate, lookup } = setup();
    jest
      .spyOn(insurance, 'compareQuotes')
      .mockResolvedValueOnce({ source: 'FIXTURE', window, offers })
      .mockResolvedValueOnce({
        source: 'FIXTURE',
        window,
        offers: { ...offers, sampleA: { status: 'UNAVAILABLE' } },
      });
    await expect(issue()).rejects.toMatchObject({ status: 422 });
    await expect(status()).resolves.toEqual({ status: 'UNVERIFIED' });
    await expect(issue()).resolves.toEqual({ status: 'UNVERIFIED' });
    expect(simulate).not.toHaveBeenCalled();
    expect(lookup).not.toHaveBeenCalled();
  });

  it('recovers the original lost reply once on explicit status with a replacement provider', async () => {
    const {
      issue,
      insurance,
      store,
      provider,
      simulate,
      lookup,
      record,
      loseReply,
      acknowledgements,
    } = setup();
    const write = jest.spyOn(acknowledgements, 'recordIfAbsent');
    loseReply();
    const peer = new RenewalIssuanceAdapter(insurance, provider, timeoutMs, store);
    const both = Promise.all([issue(), runWithContext(actor, () => peer.issue(command))]);
    await jest.advanceTimersByTimeAsync(timeoutMs);
    const unverified = { status: 'UNVERIFIED' };
    await expect(both).resolves.toEqual([unverified, unverified]);

    expect(write).toHaveBeenCalledTimes(1);
    const original = write.mock.calls[0]![0];
    const replacement = new FixtureNewSaleProvider(acknowledgements);
    const redispatch = jest.spyOn(replacement, 'simulate');
    const read = jest.spyOn(acknowledgements, 'lookup');
    const restarted = new RenewalIssuanceAdapter(insurance, replacement, timeoutMs, store);
    const status = () => runWithContext(actor, () => restarted.status(command));
    await expect(runWithContext(actor, () => restarted.issue(command))).resolves.toEqual(
      unverified,
    );
    expect(read).not.toHaveBeenCalled();
    read
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce({ ...original, binding: 'b'.repeat(64) });
    await expect(status()).resolves.toEqual(unverified);
    await expect(status()).resolves.toEqual(unverified);
    await expect(issue()).resolves.toEqual(unverified);
    const result = { status: 'SIMULATED', reference: `SIM-${original.reference}` };
    await expect(Promise.all([status(), status()])).resolves.toEqual([result, result]);
    await expect(status()).resolves.toEqual(result);
    await expect(issue()).resolves.toEqual(result);
    expect(read.mock.calls).toEqual(Array(3).fill(simulate.mock.calls[0]));
    expect(write).toHaveBeenCalledTimes(1);
    expect(lookup).not.toHaveBeenCalled();
    expect(redispatch).not.toHaveBeenCalled();
    expect(simulate).toHaveBeenCalledTimes(1);
    expect(record).not.toHaveBeenCalled();
  });

  it('recovers a bound renewal across compositions only with the original fixture evidence', async () => {
    const { insurance, acknowledgements, record, asset } = setup();
    const audit = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => {});
    const attempts = attemptDelegate();
    const finish = jest.spyOn(attempts, 'updateMany');
    const repository = {
      client: { idempotencyKey: attempts },
    } as unknown as AssetRepository;
    const { assetId, renewalPolicyId, idempotencyKey } = command;
    const { ownershipBinding } = await runWithContext(actor, () =>
      insurance.compareQuotes(assetId, renewalPolicyId, undefined, false, true),
    );
    const body = { receipt: 'BOUND_V1', renewalPolicyId, ownershipBinding, selection };
    const status = { ...body, operation: 'RENEWAL_STATUS' };
    const run = (
      simulations: InsuranceSimulations,
      input: unknown,
      context: Partial<RequestContext> = {},
    ) =>
      runWithContext({ ...actor, ...context }, () =>
        simulations.run(
          assetId,
          idempotencyKey,
          simulationRequestSchema.parse(input),
          'test-token',
        ),
      );
    const issue = jest.spyOn(RenewalIssuanceAdapter.prototype, 'issue');
    const simulate = jest.spyOn(FixtureNewSaleProvider.prototype, 'simulate');
    const read = jest.spyOn(acknowledgements, 'lookup');
    const write = jest.spyOn(acknowledgements, 'recordIfAbsent');
    const initial = new InsuranceSimulations(
      insurance,
      repository,
      acknowledgements,
      'LOSE_REPLY_AFTER_ACCEPTANCE',
    );
    const unverified = { status: 'UNVERIFIED' };
    await expect(run(initial, { ...body, operation: 'RENEWAL_SIMULATION' })).resolves.toEqual(
      unverified,
    );
    await expect(run(new InsuranceSimulations(insurance, repository), status)).resolves.toEqual(
      unverified,
    );

    const restarted = new InsuranceSimulations(insurance, repository, acknowledgements);
    for (const context of [{ organizationId: 'ORG-B' }, { userId: 'USR-OTHER' }]) {
      await expect(run(restarted, status, context)).rejects.toMatchObject({ status: 404 });
    }
    await expect(run(restarted, status, { roles: ['DRIVER'] })).rejects.toMatchObject({
      status: 403,
    });
    await expect(
      run(restarted, {
        ...status,
        selection: { ...selection, offer: { ...selection.offer, premiumMinor: '1' } },
      }),
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });
    expect(read).not.toHaveBeenCalled();

    const original = write.mock.calls[0]![0];
    read.mockResolvedValueOnce({ ...original, binding: 'other' });
    await expect(run(restarted, status)).resolves.toEqual(unverified);
    expect(finish).toHaveBeenCalledTimes(1);
    const recovered = await run(restarted, status);
    expect(recovered).toEqual({
      status: 'SIMULATED',
      reference: `SIM-${original.reference}`,
      receiptProof: expect.stringMatching(/^[\w-]{43}$/),
    });
    await expect(run(initial, status)).resolves.toEqual(recovered);
    asset.transfers.push({ id: 'third' }, { id: 'fourth' });
    asset.ownershipGeneration += 2;
    await expect(run(restarted, status)).rejects.toMatchObject({ status: 404 });
    expect(audit).toHaveBeenCalledWith(
      expect.objectContaining({ operation: 'RENEWAL_STATUS', status: 'SIMULATED' }),
    );
    expect(JSON.stringify(audit.mock.calls)).not.toContain(original.reference);
    expect(read.mock.calls).toEqual([[original.binding], [original.binding]]);
    expect(finish).toHaveBeenCalledTimes(2);
    expect(issue).toHaveBeenCalledTimes(1);
    expect(simulate).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledTimes(1);
    expect(record).not.toHaveBeenCalled();
  });

  it('withholds renewal proof during the first lookup outage and recovers on the next restart', async () => {
    const { insurance, record } = setup();
    const audit = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => {});
    const attempts = attemptDelegate();
    const finish = jest.spyOn(attempts, 'updateMany');
    const repository = { client: { idempotencyKey: attempts } } as unknown as AssetRepository;
    const shared = new InMemoryFixtureAcknowledgements('FAIL_FIRST_LOOKUP_AFTER_ACCEPTANCE');
    const read = jest.spyOn(shared, 'lookup');
    const write = jest.spyOn(shared, 'recordIfAbsent');
    const dispatch = jest.spyOn(FixtureNewSaleProvider.prototype, 'simulate');
    const { assetId, renewalPolicyId, idempotencyKey } = command;
    const { ownershipBinding } = await runWithContext(actor, () =>
      insurance.compareQuotes(assetId, renewalPolicyId, undefined, false, true),
    );
    const body = { receipt: 'BOUND_V1', renewalPolicyId, ownershipBinding, selection };
    const run = (
      simulations: InsuranceSimulations,
      operation: 'RENEWAL_STATUS' | 'RENEWAL_SIMULATION',
    ) =>
      runWithContext(actor, () =>
        simulations.run(
          assetId,
          idempotencyKey,
          simulationRequestSchema.parse({ ...body, operation }),
          'test-token',
        ),
      );
    const initial = new InsuranceSimulations(
      insurance,
      repository,
      shared,
      'LOSE_REPLY_AFTER_ACCEPTANCE',
    );
    const uncertain = { status: 'UNVERIFIED' };
    await expect(run(initial, 'RENEWAL_SIMULATION')).resolves.toEqual(uncertain);
    const original = write.mock.calls[0]![0];
    const first = new InsuranceSimulations(insurance, repository, shared);
    await expect(run(first, 'RENEWAL_STATUS')).resolves.toEqual(uncertain);
    await expect(run(first, 'RENEWAL_SIMULATION')).resolves.toEqual(uncertain);
    expect(read.mock.calls).toEqual([[original.binding]]);
    expect(finish).toHaveBeenCalledTimes(1);

    const second = new InsuranceSimulations(insurance, repository, shared);
    const recovered = await run(second, 'RENEWAL_STATUS');
    expect(recovered).toEqual({
      status: 'SIMULATED',
      reference: `SIM-${original.reference}`,
      receiptProof: expect.stringMatching(/^[\w-]{43}$/),
    });
    await expect(run(second, 'RENEWAL_STATUS')).resolves.toStrictEqual(recovered);
    await expect(run(initial, 'RENEWAL_STATUS')).resolves.toEqual(recovered);
    expect(read.mock.calls).toEqual([[original.binding], [original.binding]]);
    expect(finish).toHaveBeenCalledTimes(2);
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledTimes(1);
    expect(record).not.toHaveBeenCalled();
    expect(JSON.stringify(audit.mock.calls)).not.toContain(original.reference);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('rejects late evidence if the policy expires during reconciliation after restart', async () => {
    const { issue, insurance, store, provider, simulate, lookup, record, loseReply } = setup();
    loseReply();
    const first = issue();
    await jest.advanceTimersByTimeAsync(timeoutMs);
    await expect(first).resolves.toEqual({ status: 'UNVERIFIED' });

    const restarted = new RenewalIssuanceAdapter(insurance, provider, timeoutMs, store);
    const reconcile = () => runWithContext(actor, () => restarted.status(command));
    const readReceipt = FixtureNewSaleProvider.prototype.lookup.bind(provider);
    lookup.mockImplementationOnce(async (binding) => {
      const receipt = await readReceipt(binding);
      jest.setSystemTime(expiry);
      return receipt;
    });
    await expect(reconcile()).rejects.toMatchObject({ status: 422 });
    // Inspect the durable outcome under the original valid review.
    jest.setSystemTime(now);
    await expect(issue()).resolves.toEqual({ status: 'UNVERIFIED' });
    await expect(reconcile()).resolves.toMatchObject({ status: 'SIMULATED' });
    expect(lookup).toHaveBeenCalledTimes(2);
    expect(simulate).toHaveBeenCalledTimes(1);
    expect(record).not.toHaveBeenCalled();
  });

  it('withholds cached evidence if ownership changes during the store read', async () => {
    const { issue, asset, store, simulate } = setup();
    await expect(issue()).resolves.toMatchObject({ status: 'SIMULATED' });
    const read = store.read.bind(store);
    jest.spyOn(store, 'read').mockImplementationOnce((request) => {
      asset.ownershipGeneration++;
      return read(request);
    });
    await expect(issue()).rejects.toMatchObject({ status: 404 });
    expect(simulate).toHaveBeenCalledTimes(1);
  });

  it('keeps a timeout unverified and blocks provider lookup after expiry', async () => {
    const { issue, status, simulate, lookup, record } = setup();
    simulate.mockImplementationOnce(() => new Promise(() => {}));
    const first = issue();
    await jest.advanceTimersByTimeAsync(timeoutMs);
    await expect(first).resolves.toEqual({ status: 'UNVERIFIED' });
    await expect(issue()).resolves.toEqual({ status: 'UNVERIFIED' });
    jest.setSystemTime(expiry);
    await expect(status()).rejects.toMatchObject({ status: 422 });
    expect(simulate).toHaveBeenCalledTimes(1);
    expect(lookup).not.toHaveBeenCalled();
    expect(record).not.toHaveBeenCalled();
  });

  it('withholds both replay and lookup after a transfer back to the original tenant', async () => {
    const { issue, status, asset, simulate, lookup } = setup();
    await issue();
    asset.ownershipGeneration += 2;
    await expect(issue()).rejects.toMatchObject({ status: 404 });
    await expect(status()).rejects.toMatchObject({ status: 404 });
    expect(simulate).toHaveBeenCalledTimes(1);
    expect(lookup).not.toHaveBeenCalled();
  });

  it('rejects an overlapping policy in the exact renewal interval', async () => {
    const { issue, asset, policy, simulate } = setup();
    asset.policies.push({
      ...policy,
      id: 'INS-B',
      validFrom: expiry,
      validTo: new Date(window.validTo),
    });
    await expect(issue()).rejects.toMatchObject({ status: 422 });
    expect(simulate).not.toHaveBeenCalled();
  });

  it('ends eligibility at the existing policy’s exclusive upper bound', async () => {
    const { issue, simulate } = setup();
    jest.setSystemTime(expiry);
    await expect(issue()).rejects.toMatchObject({ status: 422 });
    expect(simulate).not.toHaveBeenCalled();
  });

  it('rejects a moved renewal window even if the price is unchanged', async () => {
    const { issue, simulate, policy } = setup();
    policy.validTo = new Date('2028-03-01T00:00:00.001Z');
    await expect(issue()).rejects.toMatchObject({ status: 422 });
    expect(simulate).not.toHaveBeenCalled();
  });

  it.each([{ premiumMinor: '1' }, { deductibleMinor: '0' }])(
    'refuses changed monetary terms %#',
    async (change) => {
      const { issue, simulate, store } = setup();
      const read = jest.spyOn(store, 'read');
      await expect(
        issue({
          ...command,
          selection: { ...selection, offer: { ...selection.offer, ...change } },
        }),
      ).rejects.toMatchObject({ status: 422 });
      expect(read).not.toHaveBeenCalled();
      expect(simulate).not.toHaveBeenCalled();
    },
  );

  it.each([
    { renewalPolicyId: undefined },
    { ownershipGeneration: undefined },
    { ownershipGeneration: -1 },
    { organizationId: 'ORG-B' },
  ])('requires a strict, owner-bound renewal command %#', async (change) => {
    const { issue, simulate } = setup();
    await expect(issue({ ...command, ...change })).rejects.toMatchObject({ status: 400 });
    expect(simulate).not.toHaveBeenCalled();
  });
});
