import { randomUUID } from 'node:crypto';
import { runWithContext, type RequestContext } from '@rasta/nest-common';
import type { AssetRepository } from '../asset/asset.repository';
import type { AssetService } from '../asset/asset.service';
import { hashRequest } from '../asset/idempotency';
import { assetEnvSchema } from '../config/env';
import { IN_FLIGHT_WAIT_MS } from '../config/operation-budgets';
import { attemptDelegate } from '../../test/insurance-attempt-store';
import type { LocalInsuranceQuoteAdapters, SaleAdapters } from './insurance-quote-comparison';
import {
  fixtureOffers as offers,
  fixtureSaleWindow,
  type InsuranceQuoteResponse,
  type NewSaleSelection,
} from './insurance-quotes';
import { createInsuranceService } from './insurance.service';
import { NewSaleAttemptStore } from './new-sale-attempt-store';
import {
  FixtureNewSaleProvider,
  InMemoryFixtureAcknowledgements,
  maxReceiptChoices,
  NewSaleIssuanceAdapter,
  type FixtureDispatchScenario,
  type FixtureReply,
  type PendingSaleReview,
} from './new-sale-issuance';
import {
  InsuranceSimulations,
  simulationRequestSchema,
  simulationResponseSchema,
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
const window = fixtureSaleWindow(now);
const selection = { kind: 'REVIEWED', sample: 'sampleA', window, offer: offers.sampleA } as const;
const command = { assetId: 'AST-A', idempotencyKey: 'sample-key', selection };
const timeoutMs = 100;
const originalAsset = {
  organizationId: 'ORG-A',
  status: 'ACTIVE',
  ownershipGeneration: 0,
  transfers: [],
  policies: [],
};
const returnedAsset = {
  ...originalAsset,
  ownershipGeneration: 2,
  transfers: [{ id: 'moved' }, { id: 'returned' }],
};

function gate(): { wait: Promise<void>; release: () => void } {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { wait, release };
}

function delayRead(store: NewSaleAttemptStore, wait: Promise<void>): void {
  const read = store.read.bind(store);
  jest.spyOn(store, 'read').mockImplementationOnce(async (request) => {
    const row = await read(request);
    await wait;
    return row;
  });
}

function setup(
  scenario?: FixtureDispatchScenario,
  acknowledgements = new InMemoryFixtureAcknowledgements(),
  adapters?: LocalInsuranceQuoteAdapters & SaleAdapters,
  idempotencyKey = attemptDelegate(),
) {
  const findFirst = jest.fn().mockResolvedValue(originalAsset);
  const provider = new FixtureNewSaleProvider(acknowledgements, scenario);
  const repository = {
    client: { asset: { findFirst }, idempotencyKey },
  } as unknown as AssetRepository;
  const insurance = createInsuranceService(
    repository,
    {} as AssetService,
    {
      EXPIRY_WARNING_DAYS: 30,
      RASTA_PROVINCE_PROFILE: assetEnvSchema.shape.RASTA_PROVINCE_PROFILE.parse(
        '{"provinceId":"sample","modules":["insurance"]}',
      ),
    },
    undefined,
    provider,
    undefined,
    adapters,
  );
  const acknowledge = provider.simulate.bind(provider);
  const simulate = jest.spyOn(provider, 'simulate');
  const lookup = jest.spyOn(provider, 'lookup');
  const store = new NewSaleAttemptStore(repository);
  const adapter = new NewSaleIssuanceAdapter(insurance, provider, timeoutMs, store, adapters);
  const issue = (input: unknown = command, context: Partial<RequestContext> = {}) =>
    runWithContext({ ...actor, ...context }, () => adapter.issue(input));
  const status = (input: unknown = command, context: Partial<RequestContext> = {}) =>
    runWithContext({ ...actor, ...context }, () => adapter.status(input));
  const recover = (
    review?: Parameters<typeof adapter.recover>[1],
    context: Partial<RequestContext> = {},
    choice?: string,
    includePriceChoices?: true,
    savedOnly?: true,
    quoteDay?: string,
  ) =>
    runWithContext({ ...actor, ...context }, () =>
      adapter.recover(
        command.assetId,
        review,
        choice,
        includePriceChoices,
        savedOnly,
        undefined,
        quoteDay,
      ),
    );
  return {
    issue,
    status,
    recover,
    idempotencyKey,
    simulate,
    lookup,
    acknowledge,
    findFirst,
    insurance,
    store,
    provider,
    acknowledgements,
  };
}

async function reviewedCommand(
  insurance: ReturnType<typeof setup>['insurance'],
  context: Partial<RequestContext> = {},
) {
  const { saleBindings } = await runWithContext({ ...actor, ...context }, () =>
    insurance.compareQuotes(command.assetId, undefined, undefined, true),
  );
  if (!saleBindings) throw new Error('Missing fixture sale bindings');
  return { ...command, selection: { ...selection, adapterBinding: saleBindings.sampleA } };
}

async function competingSales(scenario?: FixtureDispatchScenario) {
  // Only the attempt rows are shared. Each service has its own in-flight map and provider.
  const attempts = attemptDelegate();
  const inserts = jest.spyOn(attempts, 'createMany');
  const replica = (requestId: string, acknowledgements?: InMemoryFixtureAcknowledgements) => {
    const fixture = setup(scenario, acknowledgements, undefined, attempts);
    const context = { ...actor, requestId };
    const { insurance } = fixture;
    return {
      ...fixture,
      record: jest.spyOn(insurance, 'recordPolicy'),
      confirm: (terms: NewSaleSelection, key = command.idempotencyKey) =>
        runWithContext(context, () => insurance.simulateNewSale(command.assetId, key, terms)),
      recover: () => runWithContext(context, () => insurance.recoverNewSale(command.assetId)),
    };
  };
  const first = replica('first');
  const second = replica('second');
  const review = await runWithContext(actor, () =>
    first.insurance.compareQuotes(command.assetId, undefined, undefined, true, true),
  );
  const reviewed = (sample: NewSaleSelection['sample']): NewSaleSelection => {
    const offer = review.offers[sample];
    if (!review.saleBindings || offer.status !== 'AVAILABLE') throw new Error('Missing fixture');
    return {
      kind: 'REVIEWED',
      sample,
      offer,
      window: review.window,
      adapterBinding: review.saleBindings[sample],
    };
  };
  const checking = gate();
  const delay = gate();
  const compare = second.insurance.compareQuotes.bind(second.insurance);
  jest.spyOn(second.insurance, 'compareQuotes').mockImplementationOnce(async (...args) => {
    checking.release();
    await delay.wait;
    return compare(...args);
  });
  return {
    first,
    second,
    replica,
    inserts,
    checking: checking.wait,
    resume: delay.release,
    terms: reviewed('sampleA'),
    other: reviewed('sampleB'),
    ownershipBinding: review.ownershipBinding,
  };
}

function offlineAdapter(
  adapterId: string,
  offer: typeof offers.sampleA,
  provider = new FixtureNewSaleProvider(),
) {
  return {
    adapterId,
    quote: jest.fn(async () => ({ window, offer })),
    simulate: jest.fn(provider.simulate.bind(provider)),
    lookup: jest.fn(provider.lookup.bind(provider)),
  };
}

async function twoPricedSales() {
  const acknowledgements = new InMemoryFixtureAcknowledgements();
  const accepted = jest.spyOn(acknowledgements, 'recordIfAbsent');
  const dropped = new FixtureNewSaleProvider(acknowledgements, 'LOSE_REPLY_AFTER_ACCEPTANCE');
  const sampleA = offlineAdapter(
    'offline-a',
    offers.sampleA,
    new FixtureNewSaleProvider(acknowledgements),
  );
  const sampleB = offlineAdapter('offline-b', offers.sampleB);
  const attempts = attemptDelegate();
  const scope = {
    organizationId: originalAsset.organizationId,
    endpoint: 'insurance:new-sale:fixture:v1',
  };
  const history = () => attempts.findMany({ where: scope, take: 3 });
  const restart = () => setup(undefined, undefined, { sampleA, sampleB }, attempts);
  const { insurance, issue } = restart();
  const review = async (premiumMinor: string) => {
    const current = fixtureSaleWindow(new Date());
    sampleA.quote.mockResolvedValue({
      window: current,
      offer: { ...offers.sampleA, premiumMinor },
    });
    sampleB.quote.mockResolvedValue({ window: current, offer: offers.sampleB });
    const quote = await runWithContext(actor, () =>
      insurance.compareQuotes(command.assetId, undefined, undefined, true, true),
    );
    if (
      !quote.ownershipBinding ||
      !quote.saleBindings ||
      quote.offers.sampleA.status !== 'AVAILABLE'
    ) {
      throw new Error('Missing reviewed sale');
    }
    return {
      ownershipBinding: quote.ownershipBinding,
      selection: {
        ...selection,
        window: quote.window,
        offer: quote.offers.sampleA,
        adapterBinding: quote.saleBindings.sampleA,
      },
    };
  };
  const lost = await review('12000001');
  sampleA.simulate.mockImplementationOnce(dropped.simulate.bind(dropped));
  await expect(issue({ ...command, selection: lost.selection })).resolves.toEqual({
    status: 'UNVERIFIED',
  });
  jest.setSystemTime(new Date(lost.selection.window.validFrom));
  const other = await review('12000002');
  const sealed = await issue({
    ...command,
    selection: other.selection,
    idempotencyKey: 'next-day',
  });
  expect(sealed).toMatchObject({ status: 'SIMULATED' });
  jest.setSystemTime(new Date(other.selection.window.validFrom));
  sampleA.quote.mockClear();
  sampleB.quote.mockClear();
  return { restart, attempts, history, scope, sampleA, sampleB, accepted, lost, other, sealed };
}

async function pairedSale(offer = offers.sampleA) {
  const sampleA = offlineAdapter('offline-a', offer);
  const sampleB = offlineAdapter('offline-b', offers.sampleB);
  const adapters = { sampleA, sampleB };
  const fixture = setup(undefined, undefined, adapters);
  const review = await runWithContext(actor, () =>
    fixture.insurance.compareQuotes(command.assetId),
  );
  if (!review.saleBindings || review.offers.sampleA.status !== 'AVAILABLE') {
    throw new Error('Missing bound local offer');
  }
  const input = {
    ...command,
    selection: {
      ...selection,
      window: review.window,
      offer: review.offers.sampleA,
      adapterBinding: review.saleBindings.sampleA,
    },
  };
  const compare = jest.spyOn(fixture.insurance, 'compareQuotes');
  return { ...fixture, adapters, input, compare };
}

async function mixedSale(
  state: 'TIMED_OUT' | 'IN_PROGRESS' = 'TIMED_OUT',
  pendingOffer?: NewSaleSelection['offer'],
) {
  const { issue, input, adapters, idempotencyKey: attempts, insurance } = await pairedSale();
  const { ownershipBinding } = await runWithContext(actor, () =>
    insurance.newSaleStatusAccess(command.assetId),
  );
  const review = { selection: input.selection, ownershipBinding };
  const sealed = await issue({ ...input, idempotencyKey: 'sealed-sale' });
  if (sealed.status !== 'SIMULATED') throw new Error('Missing sealed sibling');
  const { sampleA, sampleB } = adapters;
  if (pendingOffer) sampleA.quote.mockResolvedValue({ window, offer: pendingOffer });
  const acknowledgements = new InMemoryFixtureAcknowledgements();
  const accepted = jest.spyOn(acknowledgements, 'recordIfAbsent');
  const dropped = new FixtureNewSaleProvider(acknowledgements, 'LOSE_REPLY_AFTER_ACCEPTANCE');
  const loseReply = (idempotencyKey: string) => {
    sampleA.simulate.mockImplementationOnce(dropped.simulate.bind(dropped));
    const selection = pendingOffer ? { ...input.selection, offer: pendingOffer } : input.selection;
    return issue({ ...input, idempotencyKey, selection });
  };
  sampleA.lookup.mockImplementation(dropped.lookup.bind(dropped));
  if (state === 'IN_PROGRESS') {
    jest.spyOn(attempts, 'updateMany').mockRejectedValueOnce(new Error('Lost completion'));
    await expect(loseReply(input.idempotencyKey)).rejects.toMatchObject({ status: 500 });
  } else {
    await expect(loseReply(input.idempotencyKey)).resolves.toEqual({ status: 'UNVERIFIED' });
  }
  const [{ binding, reference }] = accepted.mock.calls[0]!;
  const receipt = { status: 'SIMULATED', reference: `SIM-${reference}` } as const;
  sampleA.quote.mockClear();
  sampleB.quote.mockClear();
  const restart = () => setup(undefined, undefined, adapters, attempts);
  const history = () =>
    attempts.findMany({
      where: {
        organizationId: originalAsset.organizationId,
        endpoint: 'insurance:new-sale:fixture:v1',
      },
      orderBy: { key: 'asc' },
      take: 4,
    });
  return {
    input,
    review,
    sealed,
    sampleA,
    sampleB,
    dropped,
    binding,
    receipt,
    attempts,
    restart,
    history,
    loseReply,
  };
}

function retireSaleSimulator(
  { adapters: { sampleA, sampleB }, idempotencyKey }: Awaited<ReturnType<typeof pairedSale>>,
  mode: 'COMPARISON_ONLY' | 'REMOVED',
) {
  const adapters =
    mode === 'REMOVED'
      ? undefined
      : {
          sampleA: { adapterId: sampleA.adapterId, quote: sampleA.quote, capability: mode },
          sampleB,
        };
  return setup(undefined, undefined, adapters, idempotencyKey);
}

async function timedOutSale() {
  const fixture = setup();
  const record = jest.spyOn(fixture.insurance, 'recordPolicy');
  let finish!: () => ReturnType<typeof fixture.acknowledge>;
  fixture.simulate.mockImplementationOnce(
    (binding) =>
      new Promise((resolve) => {
        finish = () => {
          const reply = fixture.acknowledge(binding);
          resolve(reply);
          return reply;
        };
      }),
  );
  const attempt = fixture.issue();
  await jest.advanceTimersByTimeAsync(timeoutMs);
  await expect(attempt).resolves.toEqual({ status: 'UNVERIFIED' });
  return { ...fixture, finish, record };
}

describe('isolated new-sale simulation', () => {
  beforeEach(() => {
    jest.useFakeTimers({ now });
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it.each(['COMPARISON_ONLY', 'REMOVED'] as const)(
    'reads only the sealed sale after simulator retirement (%s) and UTC rollover',
    async (mode) => {
      const original = await pairedSale();
      const { input, adapters, idempotencyKey } = original;
      const receipt = await original.issue(input);
      expect(receipt.status).toBe('SIMULATED');
      jest.setSystemTime(new Date(input.selection.window.validFrom));
      const retired = retireSaleSimulator(original, mode);
      const reads = jest.spyOn(idempotencyKey, 'findFirst');
      const claim = jest.spyOn(idempotencyKey, 'createMany');
      const complete = jest.spyOn(idempotencyKey, 'updateMany');
      const compare = jest.spyOn(retired.insurance, 'compareQuotes');
      for (const replay of [retired.status, retired.issue]) {
        await expect(replay(input)).resolves.toEqual(receipt);
        expect(reads).toHaveBeenLastCalledWith({
          where: {
            organizationId: actor.organizationId,
            endpoint: 'insurance:new-sale:fixture:v1',
            key: hashRequest({ organizationId: actor.organizationId, key: input.idempotencyKey }),
            requestHash: expect.any(String),
          },
        });
        for (const changed of [
          { ...input.selection, offer: offers.sampleB },
          { ...input.selection, window: fixtureSaleWindow(new Date()) },
          { ...input.selection, coverageOverlap: true },
          { ...input.selection, adapterBinding: 'a'.repeat(43) },
        ]) {
          await expect(replay({ ...input, selection: changed })).rejects.toMatchObject({
            status: 422,
          });
        }
        await expect(replay(input, { userId: 'USR-OTHER' })).rejects.toMatchObject({ status: 422 });
        await expect(replay({ ...input, idempotencyKey: 'missing-key' })).rejects.toMatchObject({
          status: 422,
        });
      }
      expect(compare).not.toHaveBeenCalled();
      expect(claim).not.toHaveBeenCalled();
      expect(complete).not.toHaveBeenCalled();
      expect(adapters.sampleA.simulate).toHaveBeenCalledTimes(1);
      expect(adapters.sampleA.lookup).not.toHaveBeenCalled();
      for (const provider of [adapters.sampleB, retired]) {
        expect(provider.simulate).not.toHaveBeenCalled();
        expect(provider.lookup).not.toHaveBeenCalled();
      }
    },
  );

  it('recovers a retired sale from the original bound review alone after coverage expires', async () => {
    const original = await pairedSale({
      ...offers.sampleA,
      premiumMinor: '9007199254740993',
      deductibleMinor: '3456789',
    });
    const { input, adapters, idempotencyKey } = original;
    const { assetId, selection: reviewed } = input;
    const { ownershipBinding } = await runWithContext(actor, () =>
      original.insurance.newSaleStatusAccess(assetId),
    );
    const receipt = await original.issue(input);
    expect(receipt.status).toBe('SIMULATED');
    jest.setSystemTime(new Date(reviewed.window.validTo));
    const retired = retireSaleSimulator(original, 'COMPARISON_ONLY');
    const { sampleA, sampleB } = adapters;
    sampleA.quote.mockClear().mockResolvedValue({
      window: fixtureSaleWindow(new Date()),
      offer: offers.sampleA,
    });
    sampleB.quote.mockClear();
    const policy = jest.spyOn(retired.insurance, 'recordPolicy');
    const claim = jest.spyOn(idempotencyKey, 'createMany');
    const complete = jest.spyOn(idempotencyKey, 'updateMany');
    const recover = (
      selection: NewSaleSelection = reviewed,
      context: Partial<RequestContext> = {},
    ) =>
      runWithContext({ ...actor, ...context }, () =>
        retired.insurance.recoverNewSale(assetId, { selection }),
      );
    const recovered = { ...receipt, status: 'RECOVERED', selection: reviewed, ownershipBinding };
    const refused = { status: 'UNVERIFIED' };
    await expect(recover()).resolves.toEqual(recovered);
    await expect(retired.recover()).resolves.toEqual(refused);
    const changes: Partial<NewSaleSelection>[] = [
      { offer: { ...reviewed.offer, premiumMinor: '9007199254740992' } },
      { offer: { ...reviewed.offer, deductibleMinor: '3456790' } },
      { window: fixtureSaleWindow(new Date()) },
      { coverageOverlap: true },
      { adapterBinding: 'X'.repeat(43) },
      { sample: 'sampleB' },
    ];
    for (const change of changes) {
      await expect(recover({ ...reviewed, ...change })).resolves.toEqual(refused);
    }
    await expect(recover(reviewed, { userId: 'USR-OTHER' })).resolves.toEqual(refused);
    await expect(recover(reviewed, { roles: ['DRIVER'] })).rejects.toMatchObject({ status: 403 });
    await expect(recover(reviewed, { organizationId: 'ORG-B' })).rejects.toMatchObject({
      status: 404,
    });
    await expect(recover()).resolves.toEqual(recovered);
    retired.findFirst.mockResolvedValue(returnedAsset);
    await expect(recover()).resolves.toEqual(refused);
    expect(claim).not.toHaveBeenCalled();
    expect(complete).not.toHaveBeenCalled();
    expect(policy).not.toHaveBeenCalled();
    expect(sampleA.quote).not.toHaveBeenCalled();
    expect(sampleB.quote).not.toHaveBeenCalled();
    expect(sampleA.simulate).toHaveBeenCalledTimes(1);
    expect(sampleA.lookup).not.toHaveBeenCalled();
    for (const provider of [sampleB, retired]) {
      expect(provider.simulate).not.toHaveBeenCalled();
      expect(provider.lookup).not.toHaveBeenCalled();
    }
  });

  it('withholds a retired sale across a transfer during the owner read', async () => {
    const original = await pairedSale();
    await expect(original.issue(original.input)).resolves.toMatchObject({ status: 'SIMULATED' });
    const retired = retireSaleSimulator(original, 'COMPARISON_ONLY');
    retired.findFirst.mockResolvedValueOnce(originalAsset).mockResolvedValueOnce(returnedAsset);
    await expect(retired.status(original.input)).rejects.toMatchObject({ status: 404 });

    const { assetId, selection } = original.input;
    const read = original.idempotencyKey.findFirst.bind(original.idempotencyKey);
    jest.spyOn(original.idempotencyKey, 'findFirst').mockImplementationOnce((args) => {
      const pending = read(args);
      retired.findFirst.mockResolvedValue(returnedAsset);
      return pending;
    });
    await expect(
      runWithContext(actor, () => retired.insurance.recoverNewSale(assetId, { selection })),
    ).rejects.toMatchObject({ status: 404 });
  });

  it('rejects a substituted receipt and a claim outside the original UTC day after retirement', async () => {
    const original = await pairedSale();
    const { input, idempotencyKey } = original;
    await expect(original.issue(input)).resolves.toMatchObject({ status: 'SIMULATED' });
    const [saved] = await idempotencyKey.findMany({
      where: {
        organizationId: originalAsset.organizationId,
        endpoint: 'insurance:new-sale:fixture:v1',
      },
      take: 1,
    });
    if (!saved) throw new Error('Missing sale attempt');
    const retired = retireSaleSimulator(original, 'COMPARISON_ONLY');
    const read = jest.spyOn(idempotencyKey, 'findFirst');
    const complete = jest.spyOn(idempotencyKey, 'updateMany');
    const substituted = {
      ...saved,
      responseBody: { status: 'SIMULATED', reference: 'SIM-' + randomUUID() },
    };
    read.mockResolvedValueOnce(substituted);
    await expect(retired.status(input)).rejects.toMatchObject({ status: 500 });
    read.mockResolvedValueOnce(substituted);
    await expect(
      runWithContext(actor, () =>
        retired.insurance.recoverNewSale(input.assetId, { selection: input.selection }),
      ),
    ).rejects.toMatchObject({ status: 500 });
    read.mockResolvedValueOnce({ ...saved, createdAt: new Date(input.selection.window.validFrom) });
    await expect(retired.issue(input)).rejects.toMatchObject({ status: 422 });
    expect(complete).not.toHaveBeenCalled();
    expect(retired.simulate).not.toHaveBeenCalled();
    expect(retired.lookup).not.toHaveBeenCalled();
  });

  it('never reconciles an unresolved sale after simulator retirement', async () => {
    const original = await pairedSale();
    const { input, adapters } = original;
    adapters.sampleA.simulate.mockRejectedValueOnce(new Error('lost reply'));
    await expect(original.issue(input)).resolves.toEqual({ status: 'UNVERIFIED' });
    const retired = retireSaleSimulator(original, 'COMPARISON_ONLY');
    const complete = jest.spyOn(original.idempotencyKey, 'updateMany');
    await expect(retired.status(input)).rejects.toMatchObject({ status: 422 });
    await expect(retired.issue(input)).rejects.toMatchObject({ status: 422 });
    await expect(
      runWithContext(actor, () =>
        retired.insurance.recoverNewSale(input.assetId, { selection: input.selection }),
      ),
    ).resolves.toEqual({ status: 'UNVERIFIED' });
    expect(complete).not.toHaveBeenCalled();
    expect(adapters.sampleA.simulate).toHaveBeenCalledTimes(1);
    expect(adapters.sampleA.lookup).not.toHaveBeenCalled();
    for (const provider of [adapters.sampleB, retired]) {
      expect(provider.simulate).not.toHaveBeenCalled();
      expect(provider.lookup).not.toHaveBeenCalled();
    }
  });

  it('refuses malformed binding pairs before sale, lookup or recovery can fall back', async () => {
    const { insurance, issue, status, recover, input, store, adapters, simulate, lookup } =
      await pairedSale();
    const access = await runWithContext(actor, () =>
      insurance.newSaleStatusAccess(command.assetId),
    );
    const { saleBindings } = access;
    const current = jest.spyOn(insurance, 'newSaleStatusAccess');
    const claim = jest.spyOn(store, 'claim');
    const policy = jest.spyOn(insurance, 'recordPolicy');
    for (const invalid of [
      { ...saleBindings, sampleB: 'bad' },
      { ...saleBindings, sampleB: 'COMPARISON_ONLY' },
      { ...saleBindings, sampleB: saleBindings.sampleA },
      { ...saleBindings, extra: saleBindings.sampleB },
      { sampleA: saleBindings.sampleA },
    ]) {
      current.mockResolvedValue({ ...access, saleBindings: invalid as typeof saleBindings });
      await expect(issue(input)).rejects.toMatchObject({ status: 422 });
      await expect(status(input)).rejects.toMatchObject({ status: 422 });
      await expect(recover()).resolves.toEqual({ status: 'UNVERIFIED' });
    }
    expect(claim).not.toHaveBeenCalled();
    for (const provider of [adapters.sampleA, adapters.sampleB, { simulate, lookup }]) {
      expect(provider.simulate).not.toHaveBeenCalled();
      expect(provider.lookup).not.toHaveBeenCalled();
    }
    expect(policy).not.toHaveBeenCalled();
  });

  it('pins each sale adapter while pricing and permits a fresh review after replacement', async () => {
    const started = gate();
    const pending = gate();
    const original = offlineAdapter('offline-a', offers.sampleA);
    const replacement = offlineAdapter('offline-c', offers.sampleA);
    const sampleB = offlineAdapter('offline-b', offers.sampleB);
    const { insurance } = setup(undefined, undefined, { sampleA: original, sampleB });
    const quotes = insurance['quotes'];
    if (!quotes?.newSaleAdapters) throw new Error('Missing fixture quotes');
    // Emulate a mutable registry while the original provider is still pricing.
    const adapters = { ...quotes.newSaleAdapters };
    jest.replaceProperty(quotes, 'newSaleAdapters', adapters);
    const compare = (service: typeof insurance): Promise<InsuranceQuoteResponse> =>
      runWithContext(actor, () =>
        service.compareQuotes(command.assetId, undefined, undefined, true, true),
      );
    const before = await runWithContext(actor, () =>
      insurance.newSaleStatusAccess(command.assetId),
    );
    const previous = await compare(insurance);
    original.quote.mockImplementationOnce(async () => {
      started.release();
      await pending.wait;
      return { window, offer: offers.sampleA };
    });
    const comparing = compare(insurance);
    await started.wait;
    adapters.sampleA = replacement;
    pending.release();
    const review = await comparing;
    expect(review.saleBindings).toEqual(before.saleBindings);
    expect(review.offers).toEqual({ sampleA: { status: 'UNAVAILABLE' }, sampleB: offers.sampleB });
    const reviewed = (quote: InsuranceQuoteResponse, sample: NewSaleSelection['sample']) => {
      const offer = quote.offers[sample];
      if (!quote.saleBindings || offer.status !== 'AVAILABLE') throw new Error('Missing fixture');
      return {
        ...command,
        idempotencyKey: `${command.idempotencyKey}-${sample}`,
        selection: {
          ...selection,
          window: quote.window,
          sample,
          offer,
          adapterBinding: quote.saleBindings[sample],
        },
      };
    };
    const current = setup(undefined, undefined, { sampleA: replacement, sampleB });
    const claim = jest.spyOn(current.store, 'claim');
    const record = jest.spyOn(current.insurance, 'recordPolicy');
    await expect(current.issue(reviewed(previous, 'sampleA'))).rejects.toMatchObject({
      status: 422,
      code: 'BUSINESS_RULE_VIOLATION',
    });
    expect(claim).not.toHaveBeenCalled();
    expect(replacement.quote).not.toHaveBeenCalled();
    expect(replacement.simulate).not.toHaveBeenCalled();
    expect(original.simulate).not.toHaveBeenCalled();
    await expect(current.issue(reviewed(review, 'sampleB'))).resolves.toMatchObject({
      status: 'SIMULATED',
    });
    expect(sampleB.simulate).toHaveBeenCalledTimes(1);
    const fresh = await compare(current.insurance);
    expect(fresh.saleBindings?.sampleA).not.toBe(before.saleBindings.sampleA);
    expect(fresh.saleBindings?.sampleB).toBe(before.saleBindings.sampleB);
    await expect(current.issue(reviewed(fresh, 'sampleA'))).resolves.toMatchObject({
      status: 'SIMULATED',
    });
    expect(replacement.simulate).toHaveBeenCalledTimes(1);
    expect(current.simulate).not.toHaveBeenCalled();
    expect(record).not.toHaveBeenCalled();
  });

  it('withholds a same-ID swap during the final ownership read until the pinned adapter returns', async () => {
    const { insurance, adapters, findFirst } = await pairedSale();
    const quotes = insurance['quotes'];
    if (!quotes?.newSaleAdapters) throw new Error('Missing fixture quotes');
    const rechecking = gate();
    const pending = gate();
    findFirst.mockResolvedValueOnce(originalAsset).mockImplementationOnce(async () => {
      rechecking.release();
      await pending.wait;
      return originalAsset;
    });
    const compare = () => runWithContext(actor, () => insurance.compareQuotes(command.assetId));
    const comparing = compare();
    await rechecking.wait;
    const replacement = offlineAdapter(adapters.sampleA.adapterId, offers.sampleA);
    const registry = jest.replaceProperty(quotes, 'newSaleAdapters', {
      ...quotes.newSaleAdapters,
      sampleA: replacement,
    });
    pending.release();
    const review = await comparing;
    expect(review.offers).toEqual({ sampleA: { status: 'UNAVAILABLE' }, sampleB: offers.sampleB });
    expect(replacement.quote).not.toHaveBeenCalled();
    registry.restore();
    await expect(compare()).resolves.toMatchObject({ offers });
  });

  it('coalesces concurrent and subsequent retries without disclosing the request', async () => {
    const { issue, status, simulate, findFirst, insurance } = setup();
    const access = jest.spyOn(insurance, 'newSaleStatusAccess');
    const compare = jest.spyOn(insurance, 'compareQuotes');
    const [first, retry] = await Promise.all([issue(), issue()]);
    expect(first).toEqual({ status: 'SIMULATED', reference: expect.stringMatching(/^SIM-/) });
    expect(retry).toEqual(first);
    expect(await issue({ ...command, idempotencyKey: ' sample-key ' })).toEqual(first);
    expect(simulate.mock.calls).toEqual([[expect.stringMatching(/^[a-f0-9]{64}$/)]]);
    // Each caller checks entry and disclosure. Only the dispatching caller checks prices.
    const comparisons = 2;
    const ownershipReadsPerComparison = 2;
    const issuanceCalls = 3;
    expect(access).toHaveBeenCalledTimes(issuanceCalls * 2);
    expect(findFirst).toHaveBeenCalledTimes(
      issuanceCalls * 2 + comparisons * ownershipReadsPerComparison,
    );
    await expect(Promise.all([status(), status()])).resolves.toEqual([first, first]);
    const callers = issuanceCalls + 2;
    expect(access).toHaveBeenCalledTimes(callers * 2);
    expect(compare).toHaveBeenCalledTimes(comparisons);
    expect(findFirst).toHaveBeenCalledTimes(
      callers * 2 + comparisons * ownershipReadsPerComparison,
    );
    expect(await issue({ ...command, idempotencyKey: 'sample-other' })).not.toEqual(first);
  });

  it.each(['ACKNOWLEDGE', 'LOSE_REPLY_AFTER_ACCEPTANCE'] as const)(
    'dispatches one reviewed sale across competing services and recovers only its evidence (%s)',
    async (scenario) => {
      const { first, second, replica, inserts, checking, resume, terms, ownershipBinding } =
        await competingSales(scenario);
      const accepted = jest.spyOn(first.acknowledgements, 'recordIfAbsent');
      const dispatched = gate();
      const dispatch = gate();
      first.simulate.mockImplementationOnce(async (binding) => {
        dispatched.release();
        await dispatch.wait;
        return first.acknowledge(binding);
      });

      // Both reads miss. Keep the winning claim open until the other insert loses.
      const retry = second.confirm(terms);
      await checking;
      const original = first.confirm(terms);
      await dispatched.wait;
      resume();
      await jest.advanceTimersByTimeAsync(0);
      expect(inserts.mock.calls.map(([args]) => args.skipDuplicates)).toEqual([true, true]);
      await expect(
        second.confirm({ ...terms, offer: { ...terms.offer, premiumMinor: '1' } }),
      ).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });
      dispatch.release();
      const results = await Promise.all([original, retry]);

      expect(accepted).toHaveBeenCalledTimes(1);
      const [[reply]] = accepted.mock.calls;
      const receipt = { status: 'SIMULATED', reference: `SIM-${reply.reference}` };
      const outcome = scenario === 'ACKNOWLEDGE' ? receipt : { status: 'UNVERIFIED' };
      expect(results).toEqual([outcome, outcome]);
      expect(first.lookup).not.toHaveBeenCalled();
      expect(second.lookup).not.toHaveBeenCalled();

      jest.setSystemTime(new Date(terms.window.validFrom));
      const recovered = {
        status: 'RECOVERED',
        reference: receipt.reference,
        selection: terms,
        ownershipBinding,
      };
      // The second service has no provider evidence of its own.
      await expect(second.recover()).resolves.toEqual(
        scenario === 'ACKNOWLEDGE' ? recovered : { status: 'UNVERIFIED' },
      );
      const restarted = replica('restart', first.acknowledgements);
      await expect(restarted.recover()).resolves.toEqual(recovered);
      expect(restarted.lookup.mock.calls).toEqual(
        scenario === 'ACKNOWLEDGE' ? [] : [[reply.binding]],
      );
      await expect(second.confirm(terms)).resolves.toEqual(receipt);
      expect(first.simulate.mock.calls).toEqual([[reply.binding]]);
      expect(second.simulate).not.toHaveBeenCalled();
      expect(restarted.simulate).not.toHaveBeenCalled();
      for (const service of [first, second, restarted])
        expect(service.record).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['same quote', true],
    ['different quote', true],
    ['different quote', false],
  ] as const)('resolves a concurrent claim for the %s (expired %s)', async (review, expired) => {
    const { first, second, inserts, checking, resume, terms, other } = await competingSales();
    const retry = second.confirm(review === 'same quote' ? terms : other);
    await checking;
    const receipt = await first.confirm(terms);
    expect(receipt.status).toBe('SIMULATED');
    if (expired) jest.setSystemTime(new Date(terms.window.validFrom));
    resume();
    if (review === 'same quote') {
      await expect(retry).resolves.toEqual(receipt);
    } else {
      await expect(retry).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });
    }
    if (expired) {
      await expect(second.confirm(terms, 'fresh-key')).rejects.toMatchObject({
        code: 'BUSINESS_RULE_VIOLATION',
      });
    }
    expect(inserts).toHaveBeenCalledTimes(expired ? 1 : 2);
    expect(first.simulate).toHaveBeenCalledTimes(1);
    expect(second.simulate).not.toHaveBeenCalled();
    expect(second.lookup).not.toHaveBeenCalled();
  });

  it('does not turn a failed ownership check into a concurrent replay', async () => {
    const { first, second, checking, resume, terms } = await competingSales();
    const retry = second.confirm(terms);
    await checking;
    await expect(first.confirm(terms)).resolves.toMatchObject({ status: 'SIMULATED' });
    // A later read could succeed, but the failed access check must still deny this caller.
    second.findFirst.mockResolvedValueOnce(null);
    resume();
    await expect(retry).rejects.toMatchObject({ status: 404 });
    expect(second.simulate).not.toHaveBeenCalled();
    expect(second.lookup).not.toHaveBeenCalled();
  });

  it.each(['claim', 'dispatch'])(
    'refuses a comparison that expires just before %s',
    async (stage) => {
      const { first, inserts, terms } = await competingSales();
      const compare = first.insurance.compareQuotes.bind(first.insurance);
      const checks = jest.spyOn(first.insurance, 'compareQuotes');
      if (stage === 'dispatch') checks.mockImplementationOnce(compare);
      checks.mockImplementationOnce(async (...args) => {
        const current = await compare(...args);
        jest.setSystemTime(new Date(terms.window.validFrom));
        return current;
      });

      await expect(first.confirm(terms)).rejects.toMatchObject({ code: 'BUSINESS_RULE_VIOLATION' });
      expect(inserts).toHaveBeenCalledTimes(stage === 'claim' ? 0 : 1);
      await expect(first.recover()).resolves.toEqual({ status: 'UNVERIFIED' });
      expect(first.simulate).not.toHaveBeenCalled();
      expect(first.lookup).not.toHaveBeenCalled();
      expect(first.record).not.toHaveBeenCalled();
    },
  );

  it.each([false, true])(
    'stops dispatch if overlap changes after claiming (reviewed overlap %s)',
    async (disclosed) => {
      const { issue, status, input, store, adapters, compare, findFirst, simulate } =
        await pairedSale();
      const covered = {
        ...originalAsset,
        policies: [
          {
            organizationId: actor.organizationId,
            assetId: command.assetId,
            ownershipGeneration: 0,
            deletedAt: null,
            status: 'ACTIVE',
            coverage: window.coverage,
            validFrom: new Date(window.validFrom),
            validTo: new Date(window.validTo),
          },
        ],
      };
      const reviewed = {
        ...input,
        selection: { ...input.selection, ...(disclosed && { coverageOverlap: true }) },
      };
      findFirst.mockResolvedValue(disclosed ? covered : originalAsset);
      const claim = store.claim.bind(store);
      const claims = jest.spyOn(store, 'claim').mockImplementationOnce(async (request) => {
        const token = await claim(request);
        findFirst.mockResolvedValue(disclosed ? originalAsset : covered);
        return token;
      });

      await expect(issue(reviewed)).rejects.toMatchObject({
        status: 422,
        code: 'BUSINESS_RULE_VIOLATION',
      });
      await expect(issue(reviewed)).resolves.toEqual({ status: 'UNVERIFIED' });
      await expect(status(reviewed)).resolves.toEqual({ status: 'UNVERIFIED' });
      expect(claims).toHaveBeenCalledTimes(1);
      expect(compare).toHaveBeenCalledTimes(2);
      expect(adapters.sampleA.simulate).not.toHaveBeenCalled();
      expect(adapters.sampleA.lookup).not.toHaveBeenCalled();
      expect(simulate).not.toHaveBeenCalled();
    },
  );

  it('rejects a late re-quote before claiming and dispatches only the timely sibling', async () => {
    const sampleA = offlineAdapter('offline-a', offers.sampleA);
    const sampleB = offlineAdapter('offline-b', offers.sampleB);
    const { issue, insurance, store, simulate } = setup(undefined, undefined, {
      sampleA,
      sampleB,
      timeoutMs,
    });
    const claim = jest.spyOn(store, 'claim');
    const record = jest.spyOn(insurance, 'recordPolicy');
    const review = await runWithContext(actor, () => insurance.compareQuotes(command.assetId));
    const reviewed = (sample: NewSaleSelection['sample']) => ({
      ...command,
      selection: {
        kind: 'REVIEWED',
        sample,
        window: review.window,
        offer: review.offers[sample],
        adapterBinding: review.saleBindings?.[sample],
      },
    });
    let elapsed = 0;
    const clock = jest.spyOn(performance, 'now').mockImplementation(() => elapsed);
    sampleB.quote.mockResolvedValue({
      window,
      get offer(): typeof offers.sampleB {
        elapsed += timeoutMs;
        return offers.sampleB;
      },
    });
    try {
      await expect(issue(reviewed('sampleB'))).rejects.toMatchObject({
        code: 'BUSINESS_RULE_VIOLATION',
      });
      expect(claim).not.toHaveBeenCalled();
      await expect(issue(reviewed('sampleA'))).resolves.toMatchObject({ status: 'SIMULATED' });
      expect(claim).toHaveBeenCalledTimes(1);
      expect(sampleA.simulate).toHaveBeenCalledTimes(1);
      expect(sampleB.simulate).not.toHaveBeenCalled();
      expect(simulate).not.toHaveBeenCalled();
      expect(record).not.toHaveBeenCalled();
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      clock.mockRestore();
    }
  });

  it('dispatches once on concurrent retry when the reviewed price returns and the other quote stays offline', async () => {
    const offer = { ...offers.sampleA, premiumMinor: '9007199254740993' };
    const sampleA = offlineAdapter('offline-a', offer);
    const sampleB = offlineAdapter('offline-b', offers.sampleB);
    const adapters = { sampleA, sampleB };
    const attempts = attemptDelegate();
    const claims = jest.spyOn(attempts, 'createMany');
    const live = setup(undefined, undefined, adapters, attempts);
    const record = jest.spyOn(live.insurance, 'recordPolicy');
    const review = await runWithContext(actor, () =>
      live.insurance.compareQuotes(command.assetId, undefined, undefined, true, true),
    );
    expect(review.offers).toEqual({ sampleA: offer, sampleB: offers.sampleB });
    if (!review.saleBindings || review.offers.sampleA.status !== 'AVAILABLE') {
      throw new Error('Missing bound local offer');
    }
    const reviewed = {
      ...selection,
      window: review.window,
      offer: review.offers.sampleA,
      adapterBinding: review.saleBindings.sampleA,
    };
    const input = { ...command, selection: reviewed };
    const confirm = () =>
      runWithContext(actor, () =>
        live.insurance.simulateNewSale(input.assetId, input.idempotencyKey, reviewed),
      );
    sampleB.quote.mockRejectedValue(new Error('Pricing is offline'));
    sampleA.quote.mockResolvedValueOnce({
      window,
      offer: { ...offer, premiumMinor: '9007199254740992' },
    });
    await expect(confirm()).rejects.toMatchObject({
      status: 422,
      code: 'BUSINESS_RULE_VIOLATION',
    });
    expect(claims).not.toHaveBeenCalled();
    expect(sampleA.simulate).not.toHaveBeenCalled();

    const [receipt, duplicate] = await Promise.all([confirm(), confirm()]);
    expect(receipt).toEqual({ status: 'SIMULATED', reference: expect.stringMatching(/^SIM-/) });
    expect(duplicate).toEqual(receipt);
    jest.setSystemTime(new Date(window.validFrom));
    sampleA.quote.mockRejectedValue(new Error('Pricing is offline'));
    const cold = setup(undefined, undefined, adapters, attempts);
    const replayRecord = jest.spyOn(cold.insurance, 'recordPolicy');
    await expect(cold.issue(input, { roles: ['DRIVER'] })).rejects.toMatchObject({ status: 403 });
    // The local adapter binding is user-specific and checked before any receipt read.
    await expect(cold.issue(input, { userId: 'USR-OTHER' })).rejects.toMatchObject({
      status: 422,
      code: 'BUSINESS_RULE_VIOLATION',
    });
    await expect(cold.issue(input)).resolves.toEqual(receipt);
    await expect(cold.status(input)).resolves.toEqual(receipt);
    await expect(
      runWithContext(actor, () => cold.insurance.recoverNewSale(input.assetId)),
    ).resolves.toEqual({
      ...receipt,
      status: 'RECOVERED',
      ownershipBinding: review.ownershipBinding,
      selection: input.selection,
    });
    for (const local of [sampleA, sampleB]) {
      expect(local.quote).toHaveBeenCalledTimes(4);
      expect(local.lookup).not.toHaveBeenCalled();
    }
    // The same price in the new UTC window cannot authorize an expired review.
    sampleA.quote.mockResolvedValue({ window: fixtureSaleWindow(new Date()), offer });
    await expect(cold.issue({ ...input, idempotencyKey: 'expired-key' })).rejects.toMatchObject({
      status: 422,
      code: 'BUSINESS_RULE_VIOLATION',
    });
    expect(claims).toHaveBeenCalledTimes(1);
    expect(sampleA.simulate).toHaveBeenCalledTimes(1);
    expect(sampleB.simulate).not.toHaveBeenCalled();
    expect(record).not.toHaveBeenCalled();
    expect(replayRecord).not.toHaveBeenCalled();
    expect(live.simulate).not.toHaveBeenCalled();
    expect(cold.simulate).not.toHaveBeenCalled();
  });

  it('persists only the reselected terms after refusing a stale sale before claim', async () => {
    const { issue, insurance, input, idempotencyKey, adapters, simulate } = await pairedSale();
    const record = jest.spyOn(insurance, 'recordPolicy');
    const history = () =>
      idempotencyKey.findMany({
        where: {
          organizationId: originalAsset.organizationId,
          endpoint: 'insurance:new-sale:fixture:v1',
        },
        take: 3,
      });
    const offer = {
      ...offers.sampleA,
      premiumMinor: '9007199254740993',
      deductibleMinor: '2000001',
    };
    adapters.sampleA.quote.mockResolvedValue({ window, offer });
    adapters.sampleB.quote.mockRejectedValue(new Error('Pricing is offline'));
    const refusal = {
      status: 422,
      code: 'BUSINESS_RULE_VIOLATION',
      message: 'Insurance offer changed or unavailable',
    };
    await expect(issue(input)).rejects.toMatchObject(refusal);
    expect(await history()).toHaveLength(0);
    expect(adapters.sampleA.simulate).not.toHaveBeenCalled();

    const current = await runWithContext(actor, () =>
      insurance.compareQuotes(command.assetId, undefined, undefined, true),
    );
    expect(current.offers).toEqual({ sampleA: offer, sampleB: { status: 'UNAVAILABLE' } });
    if (!current.saleBindings) throw new Error('Missing refreshed adapter bindings');
    const reselected = {
      ...command,
      idempotencyKey: 'reselected-key',
      selection: {
        ...selection,
        window: current.window,
        offer: current.offers.sampleA,
        adapterBinding: current.saleBindings.sampleA,
      },
    };
    const [receipt, duplicate] = await Promise.all([issue(reselected), issue(reselected)]);
    expect(receipt).toEqual({ status: 'SIMULATED', reference: expect.stringMatching(/^SIM-/) });
    expect(duplicate).toEqual(receipt);
    await expect(issue(input)).rejects.toMatchObject(refusal);
    const restarted = setup(undefined, undefined, adapters, idempotencyKey);
    const replayRecord = jest.spyOn(restarted.insurance, 'recordPolicy');
    await expect(restarted.status(reselected)).resolves.toEqual(receipt);
    await expect(restarted.issue(reselected)).resolves.toEqual(receipt);
    expect(await history()).toHaveLength(1);
    expect(adapters.sampleA.simulate).toHaveBeenCalledTimes(1);
    expect(adapters.sampleB.simulate).not.toHaveBeenCalled();
    expect(simulate).not.toHaveBeenCalled();
    expect(record).not.toHaveBeenCalled();
    expect(replayRecord).not.toHaveBeenCalled();
  });

  it('seals a changed deductible after claim even when the unselected quote drops out', async () => {
    const { issue, status, insurance, input, store, adapters, simulate } = await pairedSale();
    const record = jest.spyOn(insurance, 'recordPolicy');
    const claim = store.claim.bind(store);
    const claims = jest.spyOn(store, 'claim').mockImplementationOnce(async (request, at) => {
      const token = await claim(request, at);
      adapters.sampleB.quote.mockRejectedValueOnce(new Error('Pricing is offline'));
      adapters.sampleA.quote.mockResolvedValueOnce({
        window,
        offer: { ...offers.sampleA, deductibleMinor: '2000001' },
      });
      return token;
    });
    await expect(issue(input)).rejects.toMatchObject({
      status: 422,
      code: 'BUSINESS_RULE_VIOLATION',
    });
    const unverified = { status: 'UNVERIFIED' };
    await expect(issue(input)).resolves.toEqual(unverified);
    await expect(status(input)).resolves.toEqual(unverified);
    await expect(
      runWithContext(actor, () => insurance.recoverNewSale(input.assetId)),
    ).resolves.toEqual(unverified);
    expect(claims).toHaveBeenCalledTimes(1);
    for (const local of [adapters.sampleA, adapters.sampleB]) {
      expect(local.simulate).not.toHaveBeenCalled();
      expect(local.lookup).not.toHaveBeenCalled();
    }
    expect(simulate).not.toHaveBeenCalled();
    expect(record).not.toHaveBeenCalled();
  });

  it.each(['TIMED_OUT', 'IN_PROGRESS'] as const)(
    'recovers one %s sale among sealed matches after UTC rollover and replays both receipts',
    async (state) => {
      const {
        input,
        review,
        sealed,
        sampleA,
        sampleB,
        binding,
        receipt,
        attempts,
        restart,
        history,
      } = await mixedSale(state);
      const before = await history();
      expect(before).toHaveLength(2);
      const pending = before.findIndex((row) => row.requestHash === binding);
      expect(before[pending]).toMatchObject(
        state === 'IN_PROGRESS' ? { state } : { responseBody: { status: state } },
      );
      jest.setSystemTime(new Date(input.selection.window.validFrom));
      const writes = jest.spyOn(attempts, 'updateMany').mockClear();
      const claims = jest.spyOn(attempts, 'createMany');
      const first = restart();
      const record = jest.spyOn(first.insurance, 'recordPolicy');
      if (state === 'IN_PROGRESS') {
        await expect(first.recover(undefined, {}, undefined, true, true)).resolves.toEqual({
          status: 'UNVERIFIED',
        });
        expect(sampleA.lookup).not.toHaveBeenCalled();
      }
      const discovering = first.recover();
      if (state === 'IN_PROGRESS') await jest.advanceTimersByTimeAsync(IN_FLIGHT_WAIT_MS);
      const listed = await discovering;
      if (listed.status !== 'CHOICES') throw new Error('Missing recovered sale choices');
      expect(listed.choices).toHaveLength(2);
      const after = await history();
      expect(after).toHaveLength(2);
      expect(after[1 - pending]).toEqual(before[1 - pending]);
      expect(after[pending]).toMatchObject({
        key: before[pending]!.key,
        requestHash: binding,
        state: 'COMPLETED',
        responseBody: receipt,
      });
      expect(after[pending]!.claimToken).not.toEqual(before[pending]!.claimToken);

      const cold = restart();
      const replayRecord = jest.spyOn(cold.insurance, 'recordPolicy');
      await expect(cold.recover()).resolves.toEqual(listed);
      for (const [index, choice] of listed.choices.entries()) {
        expect(choice).toMatch(/^sc1_[a-f0-9]{64}$/);
        await expect(cold.recover(undefined, {}, choice)).resolves.toEqual({
          status: 'RECOVERED',
          ...review,
          reference: (index === pending ? receipt : sealed).reference,
        });
      }
      await expect(cold.status(input)).resolves.toEqual(receipt);
      await expect(cold.issue(input)).resolves.toEqual(receipt);
      await expect(history()).resolves.toEqual(after);
      expect(writes).toHaveBeenCalledTimes(1);
      expect(claims).not.toHaveBeenCalled();
      expect(sampleA.lookup.mock.calls).toEqual([[binding]]);
      expect(sampleA.simulate).toHaveBeenCalledTimes(2);
      expect(sampleA.quote).not.toHaveBeenCalled();
      expect(sampleB.quote).not.toHaveBeenCalled();
      expect(sampleB.lookup).not.toHaveBeenCalled();
      expect(sampleB.simulate).not.toHaveBeenCalled();
      expect(first.lookup).not.toHaveBeenCalled();
      expect(cold.lookup).not.toHaveBeenCalled();
      expect(record).not.toHaveBeenCalled();
      expect(replayRecord).not.toHaveBeenCalled();
    },
  );

  it('refuses two unresolved deliveries alongside a sealed sibling without looking up either', async () => {
    const { review, sampleA, restart, history, loseReply } = await mixedSale();
    const refused = { status: 'UNVERIFIED' };
    await expect(loseReply('third-sale')).resolves.toEqual(refused);
    const before = await history();
    expect(before).toHaveLength(3);
    const { recover } = restart();
    await expect(recover(undefined, {}, undefined, true, true)).resolves.toEqual(refused);
    await expect(recover(review)).resolves.toEqual(refused);
    await expect(recover()).resolves.toEqual(refused);
    await expect(recover(undefined, {}, undefined, true)).resolves.toEqual(refused);
    expect(sampleA.lookup).not.toHaveBeenCalled();
    expect(sampleA.simulate).toHaveBeenCalledTimes(3);
    await expect(history()).resolves.toEqual(before);
  });

  it('keeps discovery scoped to the original owner and refuses a transfer during lookup', async () => {
    const { review, sampleA, dropped, binding, restart, history } = await mixedSale();
    const { recover, findFirst } = restart();
    const before = await history();
    const refused = { status: 'UNVERIFIED' };
    await expect(recover(review, { userId: 'USR-OTHER' })).resolves.toEqual(refused);
    await expect(recover(review, { organizationId: 'ORG-B' })).rejects.toMatchObject({
      status: 404,
    });
    await expect(recover(undefined, { userId: 'USR-OTHER' })).resolves.toEqual(refused);
    await expect(recover(undefined, { organizationId: 'ORG-B' })).rejects.toMatchObject({
      status: 404,
    });
    await expect(recover(review)).resolves.toEqual(refused);
    await expect(recover(undefined, {}, 'sc1_' + '0'.repeat(64), true)).resolves.toEqual(refused);
    expect(sampleA.lookup).not.toHaveBeenCalled();
    sampleA.lookup.mockImplementationOnce(async (request) => {
      findFirst.mockResolvedValue(returnedAsset);
      return dropped.lookup(request);
    });
    await expect(recover()).rejects.toMatchObject({ status: 404 });
    await expect(recover(review)).resolves.toEqual(refused);
    await expect(recover()).resolves.toEqual(refused);
    expect(sampleA.lookup.mock.calls).toEqual([[binding]]);
    expect(sampleA.simulate).toHaveBeenCalledTimes(2);
    await expect(history()).resolves.toEqual(before);
  });

  it('withholds choices until the lookup receipt can be read back from the original claim', async () => {
    const { sampleA, attempts, restart, history } = await mixedSale();
    const before = await history();
    jest.spyOn(attempts, 'updateMany').mockResolvedValueOnce({ count: 1 });
    await expect(restart().recover()).resolves.toEqual({ status: 'UNVERIFIED' });
    await expect(history()).resolves.toEqual(before);
    await expect(restart().recover()).resolves.toMatchObject({ status: 'CHOICES' });
    expect(sampleA.lookup).toHaveBeenCalledTimes(2);
    expect(sampleA.simulate).toHaveBeenCalledTimes(2);
  });

  it('withholds a stale set when another purchase arrives during the lookup', async () => {
    const { input, restart, sampleA, dropped, binding, history } = await mixedSale();
    const concurrent = restart();
    sampleA.lookup.mockImplementationOnce(async (request) => {
      await concurrent.issue({ ...input, idempotencyKey: 'third-sale' });
      return dropped.lookup(request);
    });
    await expect(restart().recover()).resolves.toEqual({ status: 'UNVERIFIED' });
    const after = await history();
    expect(after).toHaveLength(3);
    const fresh = await restart().recover();
    if (fresh.status !== 'CHOICES') throw new Error('Missing refreshed sale choices');
    expect(new Set(fresh.choices).size).toBe(3);
    expect(sampleA.lookup.mock.calls).toEqual([[binding]]);
    expect(sampleA.simulate).toHaveBeenCalledTimes(3);
    await expect(history()).resolves.toEqual(after);
  });

  it('selects one sealed purchase after restart and invalidates the entire set on a new match', async () => {
    jest.setSystemTime(now.getTime() - 1000);
    const { issue, input, adapters, idempotencyKey } = await pairedSale();
    const first = await issue(input);
    jest.setSystemTime(now);
    const second = await issue({ ...input, idempotencyKey: 'second-sale' });
    if (first.status !== 'SIMULATED' || second.status !== 'SIMULATED')
      throw new Error('Missing persisted receipts');
    expect(first.reference).not.toEqual(second.reference);
    const { recover, insurance, findFirst } = setup(undefined, undefined, adapters, idempotencyKey);
    const compare = jest.spyOn(insurance, 'compareQuotes');
    const { ownershipBinding } = await runWithContext(actor, () =>
      insurance.newSaleStatusAccess(command.assetId),
    );
    const review = {
      selection: { ...selection, adapterBinding: input.selection.adapterBinding },
      ownershipBinding,
    };
    const offered = await recover(review);
    if (offered.status !== 'CHOICES') throw new Error('Missing receipt choices');
    const [older, newer] = offered.choices;
    expect(offered.choices).toHaveLength(2);
    expect(older).not.toEqual(newer);
    await expect(recover(review, {}, newer)).resolves.toEqual({
      status: 'RECOVERED',
      ...review,
      reference: second.reference,
    });
    await expect(recover(review, {}, older)).resolves.toEqual({
      status: 'RECOVERED',
      ...review,
      reference: first.reference,
    });
    const refused = { status: 'UNVERIFIED' };
    await expect(recover(undefined, {}, older)).resolves.toEqual(refused);
    await expect(recover(review, { userId: 'USR-OTHER' }, newer)).resolves.toEqual(refused);
    await expect(recover(review, {}, 'sc1_' + '0'.repeat(64))).resolves.toEqual(refused);
    await expect(recover(review, {}, 'second-sale')).rejects.toMatchObject({ status: 400 });
    expect(adapters.sampleA.simulate).toHaveBeenCalledTimes(2);
    await issue({ ...input, idempotencyKey: 'another-sale' });
    await expect(recover(review, {}, newer)).resolves.toEqual(refused);
    await expect(recover(review)).resolves.toMatchObject({
      status: 'CHOICES',
      choices: expect.any(Array),
    });
    findFirst.mockResolvedValue(returnedAsset);
    await expect(recover(review, {}, older)).resolves.toEqual(refused);
    expect(adapters.sampleA.simulate).toHaveBeenCalledTimes(3);
    expect(adapters.sampleB.simulate).not.toHaveBeenCalled();
    expect(adapters.sampleA.lookup).not.toHaveBeenCalled();
    expect(adapters.sampleB.lookup).not.toHaveBeenCalled();
    expect(compare).not.toHaveBeenCalled();
  });

  it.each(['sealed', 'unsealed'])(
    'invalidates stale price choices without reconciling a third %s revision',
    async (state) => {
      const {
        issue,
        input,
        recover,
        adapters,
        idempotencyKey: attempts,
        insurance,
        compare,
      } = await pairedSale();
      const { sampleA, sampleB } = adapters;
      const record = jest.spyOn(insurance, 'recordPolicy');
      const purchase = (idempotencyKey: string, premiumMinor: string) => {
        const offer = { ...input.selection.offer, premiumMinor };
        sampleA.quote.mockResolvedValue({ window, offer });
        return issue({ ...input, idempotencyKey, selection: { ...input.selection, offer } });
      };
      await expect(purchase('first-sale', '12000001')).resolves.toMatchObject({
        status: 'SIMULATED',
      });
      await expect(purchase('second-sale', '12000002')).resolves.toMatchObject({
        status: 'SIMULATED',
      });
      const recoverPrice = (choice?: string) => recover(undefined, {}, choice, true);
      const refused = { status: 'UNVERIFIED' };
      await expect(recover()).resolves.toEqual(refused);
      const listed = await recoverPrice();
      if (listed.status !== 'CHOICES') throw new Error('Missing price revision choices');
      expect(listed.choices).toHaveLength(2);
      await expect(recover(undefined, {}, listed.choices[0])).resolves.toEqual(refused);
      if (state === 'unsealed') {
        const dropped = new FixtureNewSaleProvider(undefined, 'LOSE_REPLY_AFTER_ACCEPTANCE');
        sampleA.simulate.mockImplementationOnce(dropped.simulate.bind(dropped));
        await expect(purchase('lost-sale', '12000003')).resolves.toEqual(refused);
      } else {
        await expect(purchase('third-sale', '12000003')).resolves.toMatchObject({
          status: 'SIMULATED',
        });
      }
      const history = () =>
        attempts.findMany({
          where: {
            organizationId: originalAsset.organizationId,
            endpoint: 'insurance:new-sale:fixture:v1',
          },
          take: 4,
        });
      const before = await history();
      expect(before).toHaveLength(3);
      const update = jest.spyOn(attempts, 'updateMany');
      compare.mockClear();
      const refreshed = await recoverPrice();
      if (state === 'unsealed') {
        expect(refreshed).toEqual(refused);
      } else {
        if (refreshed.status !== 'CHOICES') throw new Error('Missing refreshed price choices');
        expect(refreshed.choices).toHaveLength(3);
        expect(new Set([...listed.choices, ...refreshed.choices]).size).toBe(5);
      }
      for (const choice of listed.choices) {
        await expect(recoverPrice(choice)).resolves.toEqual(refused);
      }
      expect(compare).not.toHaveBeenCalled();
      expect(sampleA.simulate).toHaveBeenCalledTimes(3);
      expect(sampleA.lookup).not.toHaveBeenCalled();
      expect(sampleB.simulate).not.toHaveBeenCalled();
      expect(sampleB.lookup).not.toHaveBeenCalled();
      expect(update).not.toHaveBeenCalled();
      expect(record).not.toHaveBeenCalled();
      await expect(history()).resolves.toEqual(before);
    },
  );

  it('withholds both choices and the intact receipt if its sibling is missing or substituted', async () => {
    const { issue, input, recover, adapters, idempotencyKey: attempts } = await pairedSale();
    await issue(input);
    await issue({ ...input, idempotencyKey: 'second-sale' });
    const offered = await recover();
    if (offered.status !== 'CHOICES') throw new Error('Missing receipt choices');
    const [first, second] = await attempts.findMany({
      where: {
        organizationId: originalAsset.organizationId,
        endpoint: 'insurance:new-sale:fixture:v1',
      },
      orderBy: { key: 'asc' },
      take: 2,
    });
    const choice = offered.choices[1];
    if (!first || !second || !choice) throw new Error('Missing sale attempt');
    // At the same instant, the second receipt in key order is the intact one.
    const choose = () => recover(undefined, {}, choice);
    const read = jest.spyOn(attempts, 'findFirst');
    const update = jest.spyOn(attempts, 'updateMany');
    for (const check of [recover, choose]) {
      read.mockResolvedValueOnce(null);
      await expect(check()).resolves.toEqual({ status: 'UNVERIFIED' });
      read.mockResolvedValueOnce({ ...first, responseBody: second.responseBody });
      await expect(check()).rejects.toMatchObject({ status: 500 });
    }
    expect(update).not.toHaveBeenCalled();
    expect(adapters.sampleA.simulate).toHaveBeenCalledTimes(2);
    expect(adapters.sampleA.lookup).not.toHaveBeenCalled();
    expect(adapters.sampleB.simulate).not.toHaveBeenCalled();
    expect(adapters.sampleB.lookup).not.toHaveBeenCalled();
  });

  it('limits verified attempts per original UTC quote day without truncating or redispatching', async () => {
    const { issue, input, adapters, idempotencyKey: attempts } = await pairedSale();
    const { sampleA, sampleB } = adapters;
    const { insurance, findFirst } = setup(undefined, undefined, adapters, attempts);
    const record = jest.spyOn(insurance, 'recordPolicy');
    const simulations = new InsuranceSimulations(insurance);
    const request = {
      operation: 'NEW_SALE_RECOVERY',
      receipt: 'BOUND_V1',
      includePriceChoices: true,
    };
    const read = async (
      quoteDay?: string,
      choice?: string,
      savedOnly?: true,
      context: Partial<RequestContext> = {},
    ) => {
      const body = simulationRequestSchema.parse({ ...request, quoteDay, choice, savedOnly });
      const result = await runWithContext({ ...actor, ...context }, () =>
        simulations.run(command.assetId, 'day-read', body, 'test-token'),
      );
      return simulationResponseSchema.parse(result);
    };
    for (const quoteDay of ['', null, '2027-02-29', '2028-2-29', window.validFrom]) {
      expect(simulationRequestSchema.safeParse({ ...request, quoteDay }).success).toBe(false);
    }
    const firstDay = '2028-02-28';
    const leapDay = '2028-02-29';
    const refused = { status: 'UNVERIFIED' };
    expect(maxReceiptChoices).toBe(20);
    for (let i = 0; i < maxReceiptChoices; i++) {
      await expect(issue({ ...input, idempotencyKey: `day-sale-${i}` })).resolves.toMatchObject({
        status: 'SIMULATED',
      });
    }
    const full = await read(firstDay);
    if (full.status !== 'CHOICES') throw new Error('Missing full day');
    expect(new Set(full.choices).size).toBe(maxReceiptChoices);
    await expect(read(undefined, full.choices[0])).resolves.toEqual(refused);
    await expect(issue({ ...input, idempotencyKey: 'overflow' })).resolves.toMatchObject({
      status: 'SIMULATED',
    });

    jest.setSystemTime(new Date(window.validFrom));
    const nextWindow = fixtureSaleWindow(new Date());
    sampleB.quote.mockResolvedValue({ window: nextWindow, offer: offers.sampleB });
    const purchase = async (premiumMinor: string) => {
      const offer = { ...input.selection.offer, premiumMinor };
      sampleA.quote.mockResolvedValue({ window: nextWindow, offer });
      const selection = { ...input.selection, window: nextWindow, offer };
      const receipt = await issue({ ...input, selection, idempotencyKey: `leap-${premiumMinor}` });
      if (receipt.status !== 'SIMULATED') throw new Error('Missing stored sale');
      return { reference: receipt.reference, selection: { offer, window: nextWindow } };
    };
    const earlier = await purchase('9007199254740992');
    jest.setSystemTime(new Date('2028-02-29T23:59:59.999Z'));
    const later = await purchase('9007199254740993');
    jest.setSystemTime(new Date(nextWindow.validTo));
    sampleA.quote.mockClear();
    sampleB.quote.mockClear();
    const writes = jest.spyOn(attempts, 'updateMany');
    const claims = jest.spyOn(attempts, 'createMany');
    for (const savedOnly of [undefined, true] as const) {
      await expect(read(undefined, undefined, savedOnly)).resolves.toEqual(refused);
      await expect(read(firstDay, undefined, savedOnly)).resolves.toEqual(refused);
      await expect(read(firstDay, full.choices[0], savedOnly)).resolves.toEqual(refused);
      await expect(read('2028-03-01', undefined, savedOnly)).resolves.toEqual(refused);
      const list = await read(leapDay, undefined, savedOnly);
      if (list.status !== 'CHOICES') throw new Error('Missing filtered choices');
      expect(list.choices).toHaveLength(2);
      const [first, last] = list.choices;
      await expect(read(leapDay, last, savedOnly)).resolves.toMatchObject({
        status: 'RECOVERED',
        ...later,
      });
      await expect(read(leapDay, first, savedOnly)).resolves.toMatchObject({
        status: 'RECOVERED',
        ...earlier,
      });
      await expect(read(leapDay, last, savedOnly, { userId: 'USR-OTHER' })).resolves.toEqual(
        refused,
      );
      await expect(
        read(leapDay, last, savedOnly, { organizationId: 'ORG-B' }),
      ).rejects.toMatchObject({ status: 404 });
      await expect(read(leapDay, last, savedOnly, { roles: ['DRIVER'] })).rejects.toMatchObject({
        status: 403,
      });
      findFirst.mockResolvedValueOnce(returnedAsset);
      await expect(read(leapDay, last, savedOnly)).resolves.toEqual(refused);
    }
    expect(sampleA.simulate).toHaveBeenCalledTimes(maxReceiptChoices + 3);
    expect(sampleB.simulate).not.toHaveBeenCalled();
    for (const adapter of [sampleA, sampleB]) {
      expect(adapter.quote).not.toHaveBeenCalled();
      expect(adapter.lookup).not.toHaveBeenCalled();
    }
    expect(record).not.toHaveBeenCalled();
    expect(writes).not.toHaveBeenCalled();
    expect(claims).not.toHaveBeenCalled();
  });

  it('binds saved-only choices to the owner and every attempt including a repriced timeout', async () => {
    const { issue, input, adapters, idempotencyKey: attempts } = await pairedSale();
    const { sampleA, sampleB } = adapters;
    const sealed = await issue(input);
    if (sealed.status !== 'SIMULATED') throw new Error('Missing saved purchase');
    const replica = () => setup(undefined, undefined, adapters, attempts);
    const request = {
      operation: 'NEW_SALE_RECOVERY',
      receipt: 'BOUND_V1',
      includePriceChoices: true,
      savedOnly: true,
    };
    const read = async (choice?: string, context: Partial<RequestContext> = {}) => {
      const simulations = new InsuranceSimulations(replica().insurance);
      const body = simulationRequestSchema.parse({ ...request, choice });
      const response = await runWithContext({ ...actor, ...context }, () =>
        simulations.run(command.assetId, 'saved-sale-read', body, 'test-token'),
      );
      return simulationResponseSchema.parse(response);
    };
    expect(
      simulationRequestSchema.safeParse({ ...request, includePriceChoices: undefined }).success,
    ).toBe(false);
    const first = await read();
    if (first.status !== 'CHOICES') throw new Error('Missing original choice');
    expect(first).toMatchObject({ choices: [expect.stringMatching(/^sc1_/)], unresolved: false });
    const offer = { ...input.selection.offer, premiumMinor: '9007199254740993' };
    sampleA.quote.mockResolvedValue({ window, offer });
    const dropped = new FixtureNewSaleProvider(undefined, 'LOSE_REPLY_AFTER_ACCEPTANCE');
    sampleA.simulate.mockImplementationOnce(dropped.simulate.bind(dropped));
    const refused = { status: 'UNVERIFIED' };
    await expect(
      issue({ ...input, idempotencyKey: 'lost-sale', selection: { ...input.selection, offer } }),
    ).resolves.toEqual(refused);
    const history = () =>
      attempts.findMany({
        where: {
          organizationId: originalAsset.organizationId,
          endpoint: 'insurance:new-sale:fixture:v1',
        },
        orderBy: { key: 'asc' },
        take: 3,
      });
    const before = await history();
    expect(before).toHaveLength(2);
    expect(before.map((row) => row.responseBody)).toContainEqual({ status: 'TIMED_OUT' });
    jest.setSystemTime(new Date(window.validFrom));
    sampleA.quote.mockClear();
    sampleB.quote.mockClear();
    const writes = jest.spyOn(attempts, 'updateMany');
    const claims = jest.spyOn(attempts, 'createMany');
    const current = await read();
    if (current.status !== 'CHOICES') throw new Error('Missing saved choice');
    expect(current).toEqual({
      status: 'CHOICES',
      unresolved: true,
      choices: [expect.stringMatching(/^sc1_/)],
      choicesProof: expect.any(String),
    });
    const [choice] = current.choices;
    expect(choice).not.toBe(first.choices[0]);
    await expect(read(first.choices[0])).resolves.toEqual(refused);
    await expect(read(choice, { roles: ['DRIVER'] })).rejects.toMatchObject({ status: 403 });
    await expect(read(choice, { organizationId: 'ORG-B' })).rejects.toMatchObject({ status: 404 });
    await expect(read(choice, { userId: 'USR-OTHER' })).resolves.toEqual(refused);
    await expect(replica().recover(undefined, {}, choice, true)).resolves.toEqual(refused);
    const { sample, offer: original, window: originalWindow } = input.selection;
    const recovered = await read(choice);
    expect(recovered).toEqual({
      ...sealed,
      status: 'RECOVERED',
      selection: { kind: 'REVIEWED', sample, window: originalWindow, offer: original },
      ownershipBinding: expect.any(String),
      saleAdapterProof: expect.any(String),
      receiptProof: expect.any(String),
    });
    await expect(read(choice)).resolves.toEqual(recovered);
    await expect(history()).resolves.toEqual(before);
    expect(writes).not.toHaveBeenCalled();
    expect(claims).not.toHaveBeenCalled();
    expect(sampleA.simulate).toHaveBeenCalledTimes(2);
    expect(sampleB.simulate).not.toHaveBeenCalled();
    for (const adapter of [sampleA, sampleB]) {
      expect(adapter.lookup).not.toHaveBeenCalled();
      expect(adapter.quote).not.toHaveBeenCalled();
    }
  });

  it('inspects a persisted repriced timeout after rollover and seals only its confirmed status', async () => {
    const offer = { ...offers.sampleA, premiumMinor: '9007199254740993', deductibleMinor: '763' };
    const {
      input,
      review,
      sealed,
      sampleA,
      sampleB,
      binding,
      receipt,
      restart,
      history,
      attempts,
    } = await mixedSale('TIMED_OUT', offer);
    const before = await history();
    jest.setSystemTime(new Date(input.selection.window.validFrom));
    const writes = jest.spyOn(attempts, 'updateMany');
    const claims = jest.spyOn(attempts, 'createMany');
    const saved = await restart().recover(undefined, {}, undefined, true, true);
    if (saved.status !== 'CHOICES' || !saved.unresolved) throw new Error('Missing mixed choices');
    const [choice] = saved.choices;
    const request = {
      operation: 'NEW_SALE_RECOVERY',
      receipt: 'BOUND_V1',
      includePriceChoices: true,
    };
    const run = async (pendingReview: unknown, context: Partial<RequestContext> = {}) => {
      const { insurance } = restart();
      const record = jest.spyOn(insurance, 'recordPolicy');
      const body = simulationRequestSchema.parse({ ...request, pendingReview });
      try {
        const response = await runWithContext({ ...actor, ...context }, () =>
          new InsuranceSimulations(insurance).run(
            command.assetId,
            randomUUID(),
            body,
            'test-token',
          ),
        );
        return simulationResponseSchema.parse(response);
      } finally {
        expect(record).not.toHaveBeenCalled();
      }
    };
    const inspect = { action: 'INSPECT', choice };
    const { ownershipBinding } = review;
    const original = { ...selection, offer };
    const reconcile = { action: 'RECONCILE', choice, selection: original, ownershipBinding };
    const refused = { status: 'UNVERIFIED' };
    for (const pendingReview of [inspect, reconcile]) {
      for (const extra of [{ savedOnly: true }, { choice }, { includePriceChoices: undefined }]) {
        expect(
          simulationRequestSchema.safeParse({ ...request, pendingReview, ...extra }).success,
        ).toBe(false);
      }
      await expect(run(pendingReview, { roles: ['DRIVER'] })).rejects.toMatchObject({
        status: 403,
      });
      await expect(run(pendingReview, { organizationId: 'ORG-B' })).rejects.toMatchObject({
        status: 404,
      });
      await expect(run(pendingReview, { userId: 'USR-OTHER' })).resolves.toEqual(refused);
      await expect(run({ ...pendingReview, choice: 'sc1_' + '0'.repeat(64) })).resolves.toEqual(
        refused,
      );
    }
    expect(
      simulationRequestSchema.safeParse({
        ...request,
        pendingReview: {
          ...reconcile,
          selection: { ...original, adapterBinding: input.selection.adapterBinding },
        },
      }).success,
    ).toBe(false);
    await expect(run(inspect)).resolves.toEqual({
      status: 'PENDING_REVIEW',
      selection: original,
      ownershipBinding,
      reviewProof: expect.any(String),
    });
    for (const change of [
      { ownershipBinding: 'x'.repeat(43) },
      { selection },
      { selection: { ...original, coverageOverlap: true } },
      { selection: { ...original, offer: { ...offer, deductibleMinor: '764' } } },
    ])
      await expect(run({ ...reconcile, ...change })).resolves.toEqual(refused);
    await expect(history()).resolves.toEqual(before);
    expect(sampleA.lookup).not.toHaveBeenCalled();
    expect(writes).not.toHaveBeenCalled();
    sampleA.lookup.mockResolvedValueOnce(undefined);
    await expect(run(reconcile)).resolves.toEqual(refused);
    await expect(history()).resolves.toEqual(before);
    await expect(run(reconcile)).resolves.toEqual({
      status: 'RECOVERED',
      selection: original,
      ownershipBinding,
      reference: receipt.reference,
      saleAdapterProof: expect.any(String),
      receiptProof: expect.any(String),
    });
    const after = await history();
    expect(after).toHaveLength(2);
    expect(after.find((row) => row.requestHash === binding)?.responseBody).toEqual(receipt);
    const sibling = before.find((row) => row.requestHash !== binding);
    expect(sibling?.responseBody).toEqual(sealed);
    expect(after).toContainEqual(sibling);
    await expect(run(inspect)).resolves.toEqual(refused);
    await expect(run(reconcile)).resolves.toEqual(refused);
    expect(writes).toHaveBeenCalledTimes(1);
    expect(claims).not.toHaveBeenCalled();
    expect(sampleA.lookup.mock.calls).toEqual([[binding], [binding]]);
    expect(sampleA.simulate).toHaveBeenCalledTimes(2);
    expect(sampleA.quote).not.toHaveBeenCalled();
    expect(sampleB.quote).not.toHaveBeenCalled();
    expect(sampleB.lookup).not.toHaveBeenCalled();
    expect(sampleB.simulate).not.toHaveBeenCalled();
  });

  it('rejects a saved sale snapshot when another sealed sale appears after inspection', async () => {
    const offer = { ...offers.sampleA, deductibleMinor: '324' };
    const { input, review, restart, sampleA, history } = await mixedSale('TIMED_OUT', offer);
    const saved = await restart().recover(undefined, {}, undefined, true, true);
    if (saved.status !== 'CHOICES' || !saved.choices[0]) throw new Error('Missing choices');
    const choice = saved.choices[0];
    const read = (pending: PendingSaleReview) =>
      runWithContext(actor, () =>
        restart().insurance.recoverNewSale(
          command.assetId,
          undefined,
          undefined,
          true,
          undefined,
          pending,
        ),
      );
    const inspect = { action: 'INSPECT', choice } as const;
    await expect(read(inspect)).resolves.toMatchObject({ status: 'PENDING_REVIEW' });
    sampleA.quote.mockResolvedValue({ window, offer: input.selection.offer });
    await expect(
      restart().issue({ ...input, idempotencyKey: 'extra-sale' }),
    ).resolves.toMatchObject({
      status: 'SIMULATED',
    });
    const changed = await history();
    expect(changed).toHaveLength(3);
    await expect(read(inspect)).resolves.toEqual({ status: 'UNVERIFIED' });
    await expect(
      read({
        action: 'RECONCILE',
        choice,
        selection: { ...selection, offer },
        ownershipBinding: review.ownershipBinding,
      }),
    ).resolves.toEqual({ status: 'UNVERIFIED' });
    expect(sampleA.lookup).not.toHaveBeenCalled();
    await expect(history()).resolves.toEqual(changed);
  });

  it('recovers a sealed sale despite a stale status read and a different pending price', async () => {
    const original = await pairedSale();
    const { issue, input, adapters, idempotencyKey: attempts, insurance } = original;
    const { sampleA, sampleB } = adapters;
    const { ownershipBinding } = await runWithContext(actor, () =>
      insurance.newSaleStatusAccess(command.assetId),
    );
    const review = { ownershipBinding, selection: input.selection };
    const replica = setup(undefined, undefined, adapters, attempts);
    // The local status read missed the row before the other replica committed.
    const stale = gate();
    delayRead(replica.store, stale.wait);
    const status = replica.status(input);
    await jest.advanceTimersByTimeAsync(0);
    const sealed = await issue(input);
    expect(sealed).toMatchObject({ status: 'SIMULATED' });
    const offer = { ...input.selection.offer, premiumMinor: '9007199254740993' };
    sampleA.quote.mockResolvedValue({ window, offer });
    const dropped = new FixtureNewSaleProvider(undefined, 'LOSE_REPLY_AFTER_ACCEPTANCE');
    sampleA.simulate.mockImplementationOnce(dropped.simulate.bind(dropped));
    const pending = { ...input.selection, offer };
    const refused = { status: 'UNVERIFIED' };
    await expect(
      issue({ ...input, idempotencyKey: 'repriced-sale', selection: pending }),
    ).resolves.toEqual(refused);
    const history = () =>
      attempts.findMany({
        where: {
          organizationId: originalAsset.organizationId,
          endpoint: 'insurance:new-sale:fixture:v1',
        },
        orderBy: { key: 'asc' },
        take: 3,
      });
    const before = await history();
    expect(before).toHaveLength(2);
    expect(before.map((row) => row.responseBody)).toContainEqual({ status: 'TIMED_OUT' });
    const writes = jest.spyOn(attempts, 'updateMany');
    sampleA.quote.mockClear();
    sampleB.quote.mockClear();
    await expect(replica.recover()).resolves.toEqual(refused);
    await expect(replica.recover(undefined, {}, undefined, true)).resolves.toEqual(refused);
    const selected = replica.recover(review);
    await jest.advanceTimersByTimeAsync(0);
    stale.release();
    await expect(status).resolves.toEqual(refused);
    await expect(selected).resolves.toEqual({ ...sealed, status: 'RECOVERED', ...review });
    const retired = retireSaleSimulator(original, 'COMPARISON_ONLY');
    await expect(retired.recover(review)).resolves.toEqual({
      ...sealed,
      status: 'RECOVERED',
      ...review,
    });
    await expect(retired.recover({ ownershipBinding, selection: pending })).resolves.toEqual(
      refused,
    );
    expect(retired.lookup).not.toHaveBeenCalled();
    expect(retired.simulate).not.toHaveBeenCalled();
    replica.findFirst.mockResolvedValue(returnedAsset);
    await expect(replica.recover(review)).resolves.toEqual(refused);
    await expect(history()).resolves.toEqual(before);
    expect(writes).not.toHaveBeenCalled();
    expect(sampleA.simulate).toHaveBeenCalledTimes(2);
    expect(sampleB.simulate).not.toHaveBeenCalled();
    expect(sampleA.lookup).not.toHaveBeenCalled();
    expect(sampleB.lookup).not.toHaveBeenCalled();
    expect(sampleA.quote).not.toHaveBeenCalled();
    expect(sampleB.quote).not.toHaveBeenCalled();
  });

  it('withholds a sealed sale if its claim or ownership changes during recovery', async () => {
    const { restart, history, other, sampleA } = await twoPricedSales();
    const { recover, store, findFirst } = restart();
    const before = await history();
    const read = store.readReceiptAttempt.bind(store);
    const inspect = jest.spyOn(store, 'readReceiptAttempt');
    inspect.mockImplementationOnce(async (request) => {
      const saved = await read(request);
      return saved && { ...saved, token: 'different-claim' };
    });
    await expect(recover(other)).resolves.toEqual({ status: 'UNVERIFIED' });
    inspect.mockImplementationOnce(async (request) => {
      const saved = await read(request);
      jest.spyOn(store, 'recoveryCandidates').mockResolvedValueOnce([
        {
          key: request.key,
          requestHash: request.requestHash,
          claimToken: 'changed',
          review: other.selection,
        },
      ]);
      return saved;
    });
    await expect(recover(other)).resolves.toEqual({ status: 'UNVERIFIED' });
    inspect.mockImplementationOnce(async (request) => {
      const saved = await read(request);
      findFirst.mockResolvedValue(returnedAsset);
      return saved;
    });
    await expect(recover(other)).rejects.toMatchObject({ status: 404 });
    await expect(history()).resolves.toEqual(before);
    expect(sampleA.simulate).toHaveBeenCalledTimes(2);
    expect(sampleA.lookup).not.toHaveBeenCalled();
  });

  it('reconciles only a timeout from the requested quote day after UTC rollover', async () => {
    const { restart, history, sampleA, accepted, lost, other, sealed } = await twoPricedSales();
    const { recover } = restart();
    const before = await history();
    await expect(recover(undefined, {}, undefined, true, undefined, '2028-02-29')).resolves.toEqual(
      {
        ...sealed,
        status: 'RECOVERED',
        ...other,
      },
    );
    await expect(
      recover(other, {}, undefined, undefined, undefined, '2028-02-29'),
    ).rejects.toMatchObject({ status: 400 });
    expect(sampleA.lookup).not.toHaveBeenCalled();
    await expect(history()).resolves.toEqual(before);
    const original = accepted.mock.calls[0]![0];
    const receipt = { status: 'RECOVERED', reference: `SIM-${original.reference}`, ...lost };
    for (const replica of [recover, restart().recover]) {
      await expect(
        replica(undefined, {}, undefined, true, undefined, '2028-02-28'),
      ).resolves.toEqual(receipt);
    }
    expect(sampleA.lookup.mock.calls).toEqual([[original.binding]]);
    expect(sampleA.simulate).toHaveBeenCalledTimes(2);
  });

  it('recovers only the explicitly reviewed sale across two persisted price windows', async () => {
    const { restart, history, sampleA, sampleB, accepted, lost, other, sealed } =
      await twoPricedSales();
    const { recover, insurance } = restart();
    const record = jest.spyOn(insurance, 'recordPolicy');
    const before = await history();
    expect(before).toHaveLength(2);
    expect(lost.selection.window.validFrom).toBe('2028-02-29T00:00:00.000Z');
    expect(other.selection.window.validFrom).toBe('2028-03-01T00:00:00.000Z');
    await expect(recover()).resolves.toEqual({ status: 'UNVERIFIED' });
    await expect(recover(undefined, {}, undefined, true, true)).resolves.toEqual({
      status: 'UNVERIFIED',
    });
    const otherReceipt = { ...sealed, status: 'RECOVERED', ...other };
    await expect(recover(other)).resolves.toEqual(otherReceipt);
    expect(sampleA.lookup).not.toHaveBeenCalled();
    await expect(history()).resolves.toEqual(before);

    const original = accepted.mock.calls[0]![0];
    const receipt = { status: 'RECOVERED', reference: `SIM-${original.reference}`, ...lost };
    await expect(Promise.all([recover(lost), recover(lost)])).resolves.toEqual([receipt, receipt]);
    const restarted = restart();
    await expect(restarted.recover(lost)).resolves.toEqual(receipt);
    await expect(restarted.recover(other)).resolves.toEqual(otherReceipt);
    await expect(recover()).resolves.toEqual({ status: 'UNVERIFIED' });
    await expect(restarted.recover(undefined, {}, undefined, true)).resolves.toEqual({
      status: 'UNVERIFIED',
    });
    await expect(restarted.recover(lost, {}, undefined, true)).rejects.toMatchObject({
      status: 400,
    });
    expect(sampleA.lookup.mock.calls).toEqual([[original.binding]]);
    expect(sampleA.simulate).toHaveBeenCalledTimes(2);
    expect(sampleB.simulate).not.toHaveBeenCalled();
    expect(sampleB.lookup).not.toHaveBeenCalled();
    expect(sampleA.quote).not.toHaveBeenCalled();
    expect(sampleB.quote).not.toHaveBeenCalled();
    expect(record).not.toHaveBeenCalled();
    await expect(history()).resolves.toHaveLength(2);
  });

  it('refuses mixed windows, prices and other changes to the exact sale review', async () => {
    const { restart, history, sampleA, sampleB, lost, other } = await twoPricedSales();
    const { recover } = restart();
    const before = await history();
    const changes: Partial<NewSaleSelection>[] = [
      { window: other.selection.window },
      { offer: other.selection.offer },
      { offer: { ...lost.selection.offer, deductibleMinor: '2000001' } },
      { coverageOverlap: true },
      { sample: 'sampleB' },
      { adapterBinding: 'X'.repeat(43) },
    ];
    for (const change of changes) {
      await expect(
        recover({ ...lost, selection: { ...lost.selection, ...change } }),
      ).resolves.toEqual({
        status: 'UNVERIFIED',
      });
    }
    const extra = { ...lost, idempotencyKey: command.idempotencyKey };
    await expect(recover(extra)).rejects.toMatchObject({ status: 400 });
    await expect(recover({ ...lost, ownershipBinding: '' })).rejects.toMatchObject({ status: 400 });
    await expect(history()).resolves.toEqual(before);
    expect(sampleA.lookup).not.toHaveBeenCalled();
    expect(sampleB.lookup).not.toHaveBeenCalled();
    expect(sampleA.simulate).toHaveBeenCalledTimes(2);
  });

  it('keeps an explicit review scoped to its actor, tenant and ownership episode', async () => {
    const { restart, history, lost, sampleA } = await twoPricedSales();
    const { recover, findFirst, insurance } = restart();
    const before = await history();
    const unverified = { status: 'UNVERIFIED' };
    await expect(recover(lost, { roles: ['DRIVER'] })).rejects.toMatchObject({ status: 403 });
    await expect(recover(lost, { authType: 'SERVICE' })).rejects.toMatchObject({ status: 403 });
    await expect(recover(lost, { organizationId: 'ORG-B' })).rejects.toMatchObject({ status: 404 });
    const foreign = { userId: 'USR-OTHER' };
    const withCurrentBindings = async (context: Partial<RequestContext>) => {
      const { ownershipBinding, saleBindings } = await runWithContext(
        { ...actor, ...context },
        () => insurance.newSaleStatusAccess(command.assetId),
      );
      return recover(
        {
          ownershipBinding,
          selection: { ...lost.selection, adapterBinding: saleBindings.sampleA },
        },
        context,
      );
    };
    await expect(recover(lost, foreign)).resolves.toEqual(unverified);
    await expect(withCurrentBindings(foreign)).resolves.toEqual(unverified);
    await expect(recover({ ...lost, ownershipBinding: 'X'.repeat(43) })).resolves.toEqual(
      unverified,
    );
    findFirst.mockResolvedValue(returnedAsset);
    await expect(recover(lost)).resolves.toEqual(unverified);
    await expect(withCurrentBindings({})).resolves.toEqual(unverified);
    await expect(history()).resolves.toEqual(before);
    expect(sampleA.lookup).not.toHaveBeenCalled();
    expect(sampleA.simulate).toHaveBeenCalledTimes(2);
  });

  it('cannot dismiss a damaged scoped claim as a different sale review', async () => {
    const { attempts, history, scope, restart, sampleA, lost } = await twoPricedSales();
    const later = (await history()).find(
      (row) => row.createdAt.toISOString() === lost.selection.window.validFrom,
    );
    if (!later) throw new Error('Missing second claim');
    const { key, requestHash, claimToken, state } = later;
    await expect(
      attempts.updateMany({
        where: { ...scope, key, requestHash, claimToken, state },
        data: { createdAt: now },
      }),
    ).resolves.toEqual({ count: 1 });
    await expect(restart().recover(lost)).resolves.toEqual({ status: 'UNVERIFIED' });
    await expect(
      restart().recover(undefined, {}, undefined, true, undefined, '2028-02-28'),
    ).resolves.toEqual({ status: 'UNVERIFIED' });
    expect(sampleA.lookup).not.toHaveBeenCalled();
    expect(sampleA.simulate).toHaveBeenCalledTimes(2);
  });

  it('withholds a reviewed receipt when another identical attempt arrives during lookup', async () => {
    const { issue, recover, insurance, simulate, lookup, acknowledgements } = setup(
      'LOSE_REPLY_AFTER_ACCEPTANCE',
    );
    const { ownershipBinding } = await runWithContext(actor, () =>
      insurance.newSaleStatusAccess(command.assetId),
    );
    const review = { selection, ownershipBinding };
    const unverified = { status: 'UNVERIFIED' };
    await expect(issue()).resolves.toEqual(unverified);
    await expect(
      recover({ ...review, selection: { ...selection, coverageOverlap: true } }),
    ).resolves.toEqual(unverified);
    expect(lookup).not.toHaveBeenCalled();
    lookup.mockImplementationOnce(async (binding) => {
      await issue({ ...command, idempotencyKey: 'duplicate-review' });
      return acknowledgements.lookup(binding);
    });
    await expect(recover(review)).resolves.toEqual(unverified);
    await expect(recover(review)).resolves.toEqual(unverified);
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(simulate).toHaveBeenCalledTimes(2);
  });

  it.each([
    { state: 'IN_PROGRESS' },
    { responseStatus: 500 },
    { responseBody: { status: 'TIMED_OUT' } },
  ])('blocks recovery if a sealed pre-dispatch refusal disagrees with %j', async (damage) => {
    const { idempotencyKey: attempts, issue, input, adapters, insurance } = await pairedSale();
    const { sampleA } = adapters;
    sampleA.quote
      .mockResolvedValueOnce({ window, offer: offers.sampleA })
      .mockRejectedValueOnce(new Error('withdrawn'));
    await expect(issue(input)).rejects.toMatchObject({ status: 422 });
    const scope = {
      organizationId: originalAsset.organizationId,
      endpoint: 'insurance:new-sale:fixture:v1',
    };
    const [row] = await attempts.findMany({ where: scope, take: 1 });
    if (!row) throw new Error('Missing refusal');
    expect(row.responseBody).toEqual({ status: 'UNVERIFIED' });
    const reviewStatus = () =>
      runWithContext(actor, () =>
        insurance.simulateNewSale(
          input.assetId,
          input.idempotencyKey,
          input.selection,
          'NEW_SALE_STATUS',
        ),
      );
    await expect(reviewStatus()).resolves.toEqual({ status: 'PRE_DISPATCH_REFUSED' });

    await expect(issue({ ...input, idempotencyKey: 'another-key' })).resolves.toMatchObject({
      status: 'SIMULATED',
    });
    const recover = () => runWithContext(actor, () => insurance.recoverNewSale(input.assetId));
    await expect(recover()).resolves.toMatchObject({
      status: 'RECOVERED',
      selection: input.selection,
    });
    const { key, requestHash, claimToken, state } = row;
    await expect(
      attempts.updateMany({
        where: { ...scope, key, requestHash, claimToken, state },
        data: damage,
      }),
    ).resolves.toEqual({ count: 1 });
    await expect(reviewStatus()).rejects.toMatchObject({ status: 500 });
    await expect(recover()).resolves.toEqual({ status: 'UNVERIFIED' });
    expect(sampleA.simulate).toHaveBeenCalledTimes(1);
    expect(sampleA.lookup).not.toHaveBeenCalled();
  });

  it('requires the selected quote before claiming and again before dispatch', async () => {
    const { issue, status, input, store, adapters, compare, simulate } = await pairedSale();
    const claim = store.claim.bind(store);
    const outage = new Error('private quote outage');
    const claims = jest.spyOn(store, 'claim').mockImplementationOnce(async (request) => {
      const token = await claim(request);
      adapters.sampleA.quote.mockRejectedValueOnce(outage);
      return token;
    });

    adapters.sampleA.quote.mockRejectedValueOnce(outage);
    await expect(issue(input)).rejects.toMatchObject({ status: 422 });
    expect(claims).not.toHaveBeenCalled();
    expect(compare).toHaveBeenCalledTimes(1);

    await expect(issue(input)).rejects.toMatchObject({ status: 422 });
    await expect(issue(input)).resolves.toEqual({ status: 'UNVERIFIED' });
    await expect(status(input)).resolves.toEqual({ status: 'UNVERIFIED' });
    expect(claims).toHaveBeenCalledTimes(1);
    expect(compare).toHaveBeenCalledTimes(3);
    expect(adapters.sampleA.simulate).not.toHaveBeenCalled();
    expect(adapters.sampleA.lookup).not.toHaveBeenCalled();
    expect(adapters.sampleB.simulate).not.toHaveBeenCalled();
    expect(simulate).not.toHaveBeenCalled();
  });

  it('discloses and recovers the same receipt when pricing fails after dispatch', async () => {
    const { issue, insurance, provider, store, adapters, input, compare, simulate } =
      await pairedSale();
    const record = jest.spyOn(insurance, 'recordPolicy');
    const reference = randomUUID();
    adapters.sampleA.simulate.mockImplementationOnce(async (binding) => {
      compare.mockRejectedValue(new Error('private quote outage'));
      jest.setSystemTime(new Date(window.validFrom));
      return { source: 'FIXTURE', binding, reference };
    });
    const receipt = { status: 'SIMULATED', reference: `SIM-${reference}` };
    await expect(Promise.all([issue(input), issue(input)])).resolves.toEqual([receipt, receipt]);
    const restarted = new NewSaleIssuanceAdapter(insurance, provider, timeoutMs, store, adapters);
    await expect(runWithContext(actor, () => restarted.issue(input))).resolves.toEqual(receipt);
    await expect(runWithContext(actor, () => restarted.status(input))).resolves.toEqual(receipt);
    await expect(runWithContext(actor, () => restarted.recover(input.assetId))).resolves.toEqual({
      status: 'RECOVERED',
      reference: receipt.reference,
      selection: { ...selection, adapterBinding: input.selection.adapterBinding },
      ownershipBinding: expect.any(String),
    });
    expect(compare).toHaveBeenCalledTimes(2);
    expect(adapters.sampleA.simulate).toHaveBeenCalledTimes(1);
    expect(adapters.sampleA.lookup).not.toHaveBeenCalled();
    expect(adapters.sampleB.simulate).not.toHaveBeenCalled();
    expect(simulate).not.toHaveBeenCalled();
    expect(record).not.toHaveBeenCalled();
  });

  it('leaves a delayed lookup unresolved until the reviewed adapter is restored', async () => {
    const { issue, status, insurance, provider, store, adapters, input, compare, simulate } =
      await pairedSale();
    const { sampleA, sampleB } = adapters;
    const acknowledgements = new InMemoryFixtureAcknowledgements();
    const selected = new FixtureNewSaleProvider(acknowledgements, 'LOSE_REPLY_AFTER_ACCEPTANCE');
    const accepted = jest.spyOn(acknowledgements, 'recordIfAbsent');
    const claims = jest.spyOn(store, 'claim');
    sampleA.simulate.mockImplementation(selected.simulate.bind(selected));
    const delay = gate();
    sampleA.lookup.mockImplementation(async (binding) => {
      await delay.wait;
      return selected.lookup(binding);
    });

    await expect(issue(input)).resolves.toEqual({ status: 'UNVERIFIED' });
    const [request] = claims.mock.calls[0];
    const read = () => runWithContext(actor, () => store.read(request));
    const pending = await read();
    expect(pending?.outcome).toEqual({ status: 'TIMED_OUT' });
    jest.setSystemTime(new Date(window.validFrom));
    compare.mockRejectedValue(new Error('private quote outage'));
    const restarted = new NewSaleIssuanceAdapter(insurance, provider, timeoutMs, store, adapters);
    const recover = () => runWithContext(actor, () => restarted.recover(input.assetId));
    const recovery = recover();
    await jest.advanceTimersByTimeAsync(0);
    expect(sampleA.lookup).toHaveBeenCalledTimes(1);
    const withdrawn = setup().insurance;
    const access = jest
      .spyOn(insurance, 'newSaleStatusAccess')
      .mockImplementation(withdrawn.newSaleStatusAccess.bind(withdrawn));
    delay.release();
    await expect(recovery).rejects.toMatchObject({ status: 422 });
    await expect(read()).resolves.toEqual(pending);

    access.mockRestore();
    await expect(issue(input)).resolves.toEqual({ status: 'UNVERIFIED' });
    const reference = `SIM-${accepted.mock.calls[0][0].reference}`;
    await expect(recover()).resolves.toEqual({
      status: 'RECOVERED',
      reference,
      selection: input.selection,
      ownershipBinding: expect.any(String),
    });
    const receipt = { status: 'SIMULATED', reference };
    await expect(status(input)).resolves.toEqual(receipt);
    await expect(issue(input)).resolves.toEqual(receipt);
    expect(sampleA.lookup.mock.calls).toEqual([[request.requestHash], [request.requestHash]]);
    expect(sampleA.simulate).toHaveBeenCalledTimes(1);
    expect(accepted).toHaveBeenCalledTimes(1);
    expect(claims).toHaveBeenCalledTimes(1);
    expect(compare).toHaveBeenCalledTimes(2);
    expect(sampleB.simulate).not.toHaveBeenCalled();
    expect(sampleB.lookup).not.toHaveBeenCalled();
    expect(simulate).not.toHaveBeenCalled();
  });

  it.each(['owner', 'adapter'])(
    'withholds completion and replay after a change of %s',
    async (change) => {
      const { issue, input, adapters, insurance, compare, findFirst, store } = await pairedSale();
      const access = jest.spyOn(insurance, 'newSaleStatusAccess');
      const replacement = offlineAdapter('offline-c', offers.sampleA);
      const other = setup(undefined, undefined, { ...adapters, sampleA: replacement }).insurance;
      const invalidate = () => {
        if (change === 'owner') findFirst.mockResolvedValueOnce(returnedAsset);
        else access.mockImplementationOnce(other.newSaleStatusAccess.bind(other));
      };
      const reference = randomUUID();
      adapters.sampleA.simulate.mockImplementationOnce(async (binding) => {
        compare.mockRejectedValue(new Error('private quote outage'));
        invalidate();
        return { source: 'FIXTURE', binding, reference };
      });
      const error =
        change === 'owner'
          ? { status: 404 }
          : {
              status: 422,
              code: 'BUSINESS_RULE_VIOLATION',
              message: 'Insurance sale receipt unavailable',
            };
      await expect(issue(input)).rejects.toMatchObject(error);
      const delay = gate();
      delayRead(store, delay.wait);
      const replay = issue(input);
      await jest.advanceTimersByTimeAsync(0);
      invalidate();
      delay.release();
      await expect(replay).rejects.toMatchObject(error);
      await expect(issue(input)).resolves.toEqual({
        status: 'SIMULATED',
        reference: `SIM-${reference}`,
      });
      expect(compare).toHaveBeenCalledTimes(2);
      expect(adapters.sampleA.simulate).toHaveBeenCalledTimes(1);
      expect(adapters.sampleA.lookup).not.toHaveBeenCalled();
      expect(replacement.quote).not.toHaveBeenCalled();
      expect(replacement.simulate).not.toHaveBeenCalled();
      expect(replacement.lookup).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['transfer', 404],
    ['A→B→A', 404],
    ['midnight', 422],
    ['repricing', 422],
  ] as const)('blocks dispatch after %s during a delayed claim', async (change, statusCode) => {
    const { issue, status, store, simulate, lookup, findFirst, insurance } = setup();
    const claim = store.claim.bind(store);
    const delay = gate();
    const claimed = gate();
    jest.spyOn(store, 'claim').mockImplementationOnce(async (request) => {
      const token = await claim(request);
      claimed.release();
      await delay.wait;
      return token;
    });
    const attempt = issue();
    await claimed.wait;
    if (change === 'transfer') findFirst.mockResolvedValueOnce(null);
    if (change === 'A→B→A') findFirst.mockResolvedValue(returnedAsset);
    if (change === 'midnight') jest.setSystemTime(new Date(window.validFrom));
    if (change === 'repricing') {
      const current = offers.sampleA;
      if (current.status !== 'AVAILABLE') throw new Error('Expected available fixture');
      jest.spyOn(insurance, 'compareQuotes').mockResolvedValueOnce({
        source: 'FIXTURE',
        window,
        offers: { ...offers, sampleA: { ...current, premiumMinor: '1' } },
      });
    }
    delay.release();
    await expect(attempt).rejects.toMatchObject({ status: statusCode });
    jest.setSystemTime(now);
    if (change === 'A→B→A') {
      await expect(issue()).rejects.toMatchObject({ status: 409 });
      await expect(status()).rejects.toMatchObject({ status: 409 });
    } else {
      await expect(issue()).resolves.toEqual({ status: 'UNVERIFIED' });
      await expect(status()).resolves.toEqual({ status: 'UNVERIFIED' });
    }
    expect(simulate).not.toHaveBeenCalled();
    expect(lookup).not.toHaveBeenCalled();
  });

  it('withholds a delayed provider result from both callers after transfer', async () => {
    const { issue, simulate, acknowledge, findFirst } = setup();
    const delay = gate();
    let reference: string | undefined;
    simulate.mockImplementationOnce(async (binding) => {
      const reply = await acknowledge(binding);
      reference = reply.reference;
      await delay.wait;
      return reply;
    });
    const calls = [issue(), issue()];
    await jest.advanceTimersByTimeAsync(0);
    expect(simulate).toHaveBeenCalledTimes(1);
    findFirst.mockResolvedValue(null);
    delay.release();
    await Promise.all(calls.map((call) => expect(call).rejects.toMatchObject({ status: 404 })));
    findFirst.mockResolvedValue(originalAsset);
    await expect(issue()).resolves.toEqual({ status: 'SIMULATED', reference: `SIM-${reference}` });
    expect(simulate).toHaveBeenCalledTimes(1);
  });

  it.each(['before status', 'during read', 'during lookup'] as const)(
    'blocks late acknowledgements after A→B→A %s',
    async (step) => {
      const { issue, status, store, lookup, finish, findFirst, simulate } = await timedOutSale();
      const receipt = await finish();
      if (step === 'before status') {
        findFirst.mockResolvedValue(returnedAsset);
      } else {
        const delay = gate();
        if (step === 'during read') {
          delayRead(store, delay.wait);
        } else {
          lookup.mockImplementationOnce(async () => {
            await delay.wait;
            return receipt;
          });
        }
        const pending = status();
        await jest.advanceTimersByTimeAsync(0);
        findFirst.mockResolvedValue(returnedAsset);
        delay.release();
        await expect(pending).rejects.toMatchObject({ status: 404 });
      }
      await expect(status()).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });
      await expect(issue()).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });
      expect(lookup).toHaveBeenCalledTimes(step === 'during lookup' ? 1 : 0);
      expect(simulate).toHaveBeenCalledTimes(1);
    },
  );

  it('binds provider evidence to transfer IDs even with identical generation counts', async () => {
    const first = setup();
    first.findFirst.mockResolvedValue(returnedAsset);
    const reviewed = await reviewedCommand(first.insurance);
    await first.issue(reviewed);
    const second = setup();
    second.findFirst.mockResolvedValue({
      ...returnedAsset,
      transfers: [{ id: 'different' }, { id: 'returned' }],
    });
    const claim = jest.spyOn(second.store, 'claim');
    await expect(second.issue(reviewed)).rejects.toMatchObject({ status: 422 });
    await expect(second.issue()).rejects.toMatchObject({ status: 422 });
    expect(claim).not.toHaveBeenCalled();
    expect(second.simulate).not.toHaveBeenCalled();
    const fresh = await reviewedCommand(second.insurance);
    expect(fresh.selection.adapterBinding).not.toBe(reviewed.selection.adapterBinding);
    second.simulate.mockResolvedValueOnce(await first.acknowledge(first.simulate.mock.calls[0][0]));
    await expect(second.issue(fresh)).resolves.toEqual({ status: 'UNVERIFIED' });
    expect(second.simulate.mock.calls[0]).not.toEqual(first.simulate.mock.calls[0]);
  });

  it('refuses incomplete transfer history before claiming', async () => {
    const { issue, store, findFirst, simulate } = setup();
    const claim = jest.spyOn(store, 'claim');
    findFirst.mockResolvedValue({ ...returnedAsset, transfers: [{ id: 'moved' }] });
    await expect(issue()).rejects.toMatchObject({ status: 404 });
    expect(claim).not.toHaveBeenCalled();
    expect(simulate).not.toHaveBeenCalled();
  });

  it.each(['read', 'lookup'] as const)(
    'blocks late evidence after transfer during %s',
    async (step) => {
      const { issue, status, store, lookup, finish, findFirst, simulate } = await timedOutSale();
      const receipt = await finish();
      const delay = gate();
      if (step === 'read') {
        delayRead(store, delay.wait);
      } else {
        lookup.mockImplementationOnce(async () => {
          await delay.wait;
          return receipt;
        });
      }
      const pending = status();
      await jest.advanceTimersByTimeAsync(0);
      findFirst.mockResolvedValueOnce(null);
      delay.release();
      await expect(pending).rejects.toMatchObject({ status: 404 });
      expect(lookup).toHaveBeenCalledTimes(step === 'read' ? 0 : 1);
      const original = { status: 'SIMULATED', reference: `SIM-${receipt.reference}` };
      await expect(status()).resolves.toEqual(original);
      await expect(issue()).resolves.toEqual(original);
      expect(simulate).toHaveBeenCalledTimes(1);
      expect(lookup).toHaveBeenCalledTimes(1);
    },
  );

  it('never takes over a legacy claim without ownership history', async () => {
    const { issue, status, store, simulate, lookup } = setup();
    const scope = hashRequest({
      organizationId: actor.organizationId,
      key: command.idempotencyKey,
    });
    const requestHash = hashRequest({
      scope,
      userId: actor.userId,
      assetId: command.assetId,
      selection,
    });
    const token = await runWithContext(actor, () =>
      store.claim({ key: scope, requestHash, recheckNewSale: async () => undefined }),
    );
    expect(token).toEqual(expect.any(String));
    await expect(status()).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });
    await expect(issue()).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' });
    expect(simulate).not.toHaveBeenCalled();
    expect(lookup).not.toHaveBeenCalled();
  });

  it('blocks both callers when A→B→A happens during a shared replay read', async () => {
    const { issue, status, store, simulate, lookup, findFirst } = setup();
    await issue();
    const delay = gate();
    delayRead(store, delay.wait);
    const callers = [status(), status()];
    await jest.advanceTimersByTimeAsync(0);
    findFirst.mockResolvedValue(returnedAsset);
    delay.release();
    await Promise.all(callers.map((call) => expect(call).rejects.toMatchObject({ status: 404 })));
    expect(simulate).toHaveBeenCalledTimes(1);
    expect(lookup).not.toHaveBeenCalled();
  });

  it('checks access after a delayed replay read', async () => {
    const { issue, status, simulate, store, findFirst } = setup();
    const original = await issue();
    const delay = gate();
    delayRead(store, delay.wait);
    const replay = status();
    await jest.advanceTimersByTimeAsync(0);
    findFirst.mockResolvedValueOnce(null);
    delay.release();
    await expect(replay).rejects.toMatchObject({ status: 404 });
    await expect(issue()).resolves.toEqual(original);
    expect(simulate).toHaveBeenCalledTimes(1);
  });

  it('rechecks authorization before replay and separates the same key across tenants', async () => {
    const { issue, simulate, findFirst, insurance } = setup();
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
    findFirst.mockResolvedValue({
      organizationId: 'ORG-B',
      status: 'ACTIVE',
      ownershipGeneration: 1,
      transfers: [{ id: 'moved' }],
      policies: [],
    });
    await expect(issue()).rejects.toMatchObject({ status: 404 });
    expect(simulate).toHaveBeenCalledTimes(1);
    await expect(issue(command, tenantB)).rejects.toMatchObject({ status: 422 });
    const current = await reviewedCommand(insurance, tenantB);
    expect(await issue(current, tenantB)).not.toEqual(first);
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

  it('rejects key reuse across actors, assets, offers, prices, overlap and coverage windows', async () => {
    const { issue, simulate } = setup();
    const first = issue();
    const conflict = { code: 'IDEMPOTENCY_KEY_REUSED' };
    await expect(issue({ ...command, assetId: 'AST-B' })).rejects.toMatchObject(conflict);
    await first;
    await expect(issue(command, { userId: 'USR-OTHER' })).rejects.toMatchObject(conflict);
    for (const change of [
      { sample: 'sampleB', offer: offers.sampleB },
      { offer: { ...selection.offer, premiumMinor: '1' } },
      { coverageOverlap: true },
      { window: fixtureSaleWindow(new Date(window.validFrom)) },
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
    { window: fixtureSaleWindow(new Date(window.validFrom)) },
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

  it('requires the exact coverage end even if the comparison repeats a noncanonical date', async () => {
    const { issue, simulate, insurance } = setup();
    const shifted = { ...window, validTo: window.validTo.replace('.000Z', 'Z') };
    const compareQuotes = insurance.compareQuotes.bind(insurance);
    jest.spyOn(insurance, 'compareQuotes').mockImplementation(async (...args) => ({
      ...(await compareQuotes(...args)),
      window: shifted,
    }));
    await expect(
      issue({ ...command, selection: { ...selection, window: shifted } }),
    ).rejects.toMatchObject({ status: 422 });
    expect(simulate).not.toHaveBeenCalled();
  });

  it('refuses a stale selection across UTC midnight and an unavailable selected offer', async () => {
    const { issue, simulate, insurance } = setup();
    jest.setSystemTime(new Date(window.validFrom));
    await expect(issue()).rejects.toMatchObject({ status: 422 });
    jest.setSystemTime(now);
    const compareQuotes = insurance.compareQuotes.bind(insurance);
    const compare = jest.spyOn(insurance, 'compareQuotes').mockImplementation(async (...args) => ({
      ...(await compareQuotes(...args)),
      offers: { ...offers, sampleA: { status: 'UNAVAILABLE' as const } },
    }));
    await expect(issue()).rejects.toMatchObject({ status: 422 });
    expect(simulate).not.toHaveBeenCalled();
    await expect(
      issue({ ...command, selection: { ...selection, sample: 'sampleB', offer: offers.sampleB } }),
    ).resolves.toMatchObject({ status: 'SIMULATED' });
    expect(compare).toHaveBeenCalledWith(command.assetId, undefined, expect.any(String), true);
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

  it('does not reserve a key or contact the fixture for an unknown status', async () => {
    const { issue, status, simulate, lookup } = setup();
    await expect(status()).resolves.toEqual({ status: 'UNVERIFIED' });
    expect(lookup).not.toHaveBeenCalled();
    expect(simulate).not.toHaveBeenCalled();
    await expect(issue()).resolves.toMatchObject({ status: 'SIMULATED' });
  });

  it('retains the first acknowledgement across providers only when storage is shared', async () => {
    const shared = new InMemoryFixtureAcknowledgements();
    const first = new FixtureNewSaleProvider(shared);
    const second = new FixtureNewSaleProvider(shared);
    const binding = 'a'.repeat(64);
    const original = await first.simulate(binding);
    await expect(second.simulate(binding)).resolves.toEqual(original);
    await expect(first.lookup(binding)).resolves.toEqual(original);
    await expect(new FixtureNewSaleProvider().lookup(binding)).resolves.toBeUndefined();
  });

  it('loses the dispatch reply only after the store accepts it and keeps lookup available', async () => {
    const shared = new InMemoryFixtureAcknowledgements();
    const pending = gate();
    const provider = new FixtureNewSaleProvider(
      {
        async recordIfAbsent(reply) {
          await pending.wait;
          return shared.recordIfAbsent(reply);
        },
        lookup: (binding) => shared.lookup(binding),
      },
      'LOSE_REPLY_AFTER_ACCEPTANCE',
    );
    const binding = 'a'.repeat(64);
    const disconnect = jest.fn();
    const dispatch = provider.simulate(binding).catch(disconnect);
    await jest.advanceTimersByTimeAsync(0);
    expect(disconnect).not.toHaveBeenCalled();
    await expect(provider.lookup(binding)).resolves.toBeUndefined();
    pending.release();
    await dispatch;
    expect(disconnect).toHaveBeenCalledWith(
      expect.objectContaining({ code: 'UPSTREAM_UNAVAILABLE' }),
    );
    const accepted = await provider.lookup(binding);
    expect(accepted).toMatchObject({ source: 'FIXTURE', binding });
    await expect(new FixtureNewSaleProvider(shared).lookup(binding)).resolves.toEqual(accepted);
  });

  it('fails exactly one lookup per accepted binding even across competing readers', async () => {
    const shared = new InMemoryFixtureAcknowledgements('FAIL_FIRST_LOOKUP_AFTER_ACCEPTANCE');
    const writer = new FixtureNewSaleProvider(shared);
    const reader = new FixtureNewSaleProvider(shared);
    const first = 'a'.repeat(64);
    const second = 'b'.repeat(64);
    await expect(reader.lookup(first)).resolves.toBeUndefined();
    const original = await writer.simulate(first);
    const other = await writer.simulate(second);
    const outage = { code: 'UPSTREAM_UNAVAILABLE' };
    await expect(reader.lookup(second)).rejects.toMatchObject(outage);
    const failed = reader.lookup(first);
    const recovered = writer.lookup(first);
    await expect(failed).rejects.toMatchObject(outage);
    await expect(recovered).resolves.toEqual(original);
    await expect(writer.simulate(first)).resolves.toEqual(original);
    await expect(reader.lookup(first)).resolves.toEqual(original);
    await expect(reader.lookup(second)).resolves.toEqual(other);
  });

  it('accepts only a snapshot of the strict fixture reply from an independent writer', async () => {
    const shared = new InMemoryFixtureAcknowledgements();
    const reader = new FixtureNewSaleProvider(shared);
    const binding = 'a'.repeat(64);
    const original = await new FixtureNewSaleProvider().simulate(binding);
    const extra = { ...original, premiumMinor: '1' };
    await expect(shared.recordIfAbsent(extra)).rejects.toMatchObject({ status: 400 });
    await expect(reader.lookup(binding)).resolves.toBeUndefined();
    const candidate = { ...original };
    await shared.recordIfAbsent(candidate);
    candidate.binding = 'b'.repeat(64);
    await expect(reader.lookup(binding)).resolves.toEqual(original);
  });

  it('reconciles once across UTC midnight after replacing the adapter and provider', async () => {
    const { issue, simulate, lookup, finish, record, insurance, store, acknowledgements } =
      await timedOutSale();
    const replacement = new FixtureNewSaleProvider(acknowledgements);
    const redispatch = jest.spyOn(replacement, 'simulate');
    const read = jest.spyOn(acknowledgements, 'lookup');
    const restarted = new NewSaleIssuanceAdapter(insurance, replacement, timeoutMs, store);
    const status = (input: unknown = command) =>
      runWithContext(actor, () => restarted.status(input));
    await expect(status()).resolves.toEqual({ status: 'UNVERIFIED' });
    const late = await finish();
    read.mockResolvedValueOnce({ ...late, binding: 'b'.repeat(64) });
    await expect(status()).resolves.toEqual({ status: 'UNVERIFIED' });
    await expect(runWithContext(actor, () => restarted.issue(command))).resolves.toEqual({
      status: 'UNVERIFIED',
    });
    await expect(issue({ ...command, assetId: 'AST-B' })).rejects.toMatchObject({ status: 409 });
    expect(read).toHaveBeenCalledTimes(2);
    const [first, concurrent] = await Promise.all([status(), status()]);
    expect(first).toEqual({ status: 'SIMULATED', reference: `SIM-${late.reference}` });
    expect(concurrent).toEqual(first);
    await expect(issue()).resolves.toEqual(first);
    await expect(status({ ...command, idempotencyKey: ' sample-key ' })).resolves.toEqual(first);
    expect(read.mock.calls).toEqual(Array(3).fill(simulate.mock.calls[0]));
    expect(lookup).not.toHaveBeenCalled();
    expect(redispatch).not.toHaveBeenCalled();
    expect(record).not.toHaveBeenCalled();
    expect(simulate).toHaveBeenCalledTimes(1);
  });

  it('shares a delayed status lookup across service calls without quoting or redispatching', async () => {
    const { insurance, simulate, lookup, finish } = await timedOutSale();
    const late = await finish();
    const quotes = jest.spyOn(insurance, 'compareQuotes');
    const delay = gate();
    lookup.mockImplementationOnce(async () => {
      await delay.wait;
      return late;
    });
    const status = (requestId: string, roles = actor.roles) =>
      runWithContext({ ...actor, requestId, roles }, () =>
        insurance.simulateNewSale(
          command.assetId,
          command.idempotencyKey,
          selection,
          'NEW_SALE_STATUS',
        ),
      );
    const first = status('first');
    const duplicate = status('duplicate');
    await jest.advanceTimersByTimeAsync(0);
    await expect(status('denied', ['DRIVER'])).rejects.toMatchObject({ status: 403 });
    delay.release();
    const receipt = { status: 'SIMULATED', reference: `SIM-${late.reference}` };
    await expect(Promise.all([first, duplicate])).resolves.toEqual([receipt, receipt]);
    await expect(status('replay')).resolves.toEqual(receipt);
    expect(lookup.mock.calls).toEqual(simulate.mock.calls);
    expect(simulate).toHaveBeenCalledTimes(1);
    expect(quotes).not.toHaveBeenCalled();
  });

  it('returns only the stored receipt if another replica confirms during a delayed lookup', async () => {
    const { insurance, store, status, lookup, simulate, acknowledgements, finish } =
      await timedOutSale();
    const confirmed = await finish();
    const quotes = jest.spyOn(insurance, 'compareQuotes').mockRejectedValue(new Error('offline'));
    const delay = gate();
    const replica = new FixtureNewSaleProvider(acknowledgements);
    const redispatch = jest.spyOn(replica, 'simulate');
    const restarted = new NewSaleIssuanceAdapter(insurance, replica, timeoutMs, store);
    lookup.mockImplementationOnce(async () => {
      await delay.wait;
      return { ...confirmed, reference: randomUUID() };
    });
    const slow = status();
    await jest.advanceTimersByTimeAsync(0);
    expect(lookup.mock.calls).toEqual(simulate.mock.calls);
    const winner = await runWithContext(actor, () => restarted.status(command));
    delay.release();
    expect(winner).toEqual({ status: 'SIMULATED', reference: `SIM-${confirmed.reference}` });
    await expect(slow).resolves.toEqual(winner);
    await expect(status()).resolves.toEqual(winner);
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(simulate).toHaveBeenCalledTimes(1);
    expect(redispatch).not.toHaveBeenCalled();
    expect(quotes).not.toHaveBeenCalled();
  });

  it('uses the same lookup when the original worker records a timeout during recovery', async () => {
    const { issue, status, store, simulate, lookup, acknowledgements } = setup(
      'LOSE_REPLY_AFTER_ACCEPTANCE',
    );
    const record = jest.spyOn(acknowledgements, 'recordIfAbsent');
    const delayed = gate();
    const finish = store.finish.bind(store);
    jest.spyOn(store, 'finish').mockImplementationOnce(async (...args) => {
      await delayed.wait;
      return finish(...args);
    });
    const pending = issue();
    await jest.advanceTimersByTimeAsync(0);
    const [accepted] = record.mock.calls[0];
    jest.setSystemTime(new Date('2028-03-02T00:00:00Z'));
    // Let the reader reach its polling deadline while the first claim is still open.
    const clock = jest
      .spyOn(performance, 'now')
      .mockReturnValueOnce(0)
      .mockReturnValue(IN_FLIGHT_WAIT_MS);
    lookup.mockImplementationOnce(async (binding) => {
      delayed.release();
      await pending;
      return acknowledgements.lookup(binding);
    });
    const recovered = await status().finally(() => clock.mockRestore());
    await expect(pending).resolves.toEqual({ status: 'UNVERIFIED' });
    expect(recovered).toEqual({ status: 'SIMULATED', reference: `SIM-${accepted.reference}` });
    await expect(status()).resolves.toEqual(recovered);
    expect(lookup.mock.calls).toEqual(simulate.mock.calls);
    expect(simulate).toHaveBeenCalledTimes(1);
  });

  it('rechecks the reviewed sale if ownership changes while reading a competing timeout', async () => {
    const { issue, insurance, store, findFirst, acknowledgements } = setup(
      'LOSE_REPLY_AFTER_ACCEPTANCE',
    );
    const input = await reviewedCommand(insurance);
    const accepted = jest.spyOn(acknowledgements, 'recordIfAbsent');
    const writes = jest.spyOn(store, 'finish');
    await expect(issue(input)).resolves.toEqual({ status: 'UNVERIFIED' });
    // The lookup observed the original open claim before the dispatch sealed its timeout.
    const [request, token] = writes.mock.calls[0];
    const reference = `SIM-${accepted.mock.calls[0][0].reference}` as const;
    await runWithContext(actor, async () => {
      const timeout = await store.read(request);
      const delay = gate();
      delayRead(store, delay.wait);
      const recovery = store.confirmLookup(
        request,
        { token, outcome: null },
        { status: 'SIMULATED', reference },
      );
      await jest.advanceTimersByTimeAsync(0);
      expect(writes).toHaveBeenCalledTimes(2);
      findFirst.mockResolvedValueOnce(returnedAsset);
      delay.release();
      await expect(recovery).rejects.toMatchObject({ status: 404 });
      await expect(store.read(request)).resolves.toEqual(timeout);
    });
  });

  it('withholds a matching receipt until the store confirms it and permits a later lookup', async () => {
    const { status, store, finish, lookup, simulate } = await timedOutSale();
    const confirmed = await finish();
    jest.spyOn(store, 'finish').mockResolvedValueOnce(false);
    await expect(status()).resolves.toEqual({ status: 'UNVERIFIED' });
    const receipt = { status: 'SIMULATED', reference: `SIM-${confirmed.reference}` };
    await expect(status()).resolves.toEqual(receipt);
    await expect(status()).resolves.toEqual(receipt);
    expect(simulate).toHaveBeenCalledTimes(1);
    expect(lookup.mock.calls).toEqual([simulate.mock.calls[0], simulate.mock.calls[0]]);
  });

  it('checks current ownership, role and original request before lookup and replay', async () => {
    const { status, lookup, finish, findFirst } = await timedOutSale();
    await finish();
    await expect(status(command, { roles: ['DRIVER'] })).rejects.toMatchObject({ status: 403 });
    await expect(status(command, { authType: 'SERVICE' })).rejects.toMatchObject({ status: 403 });
    await expect(status(command, { organizationId: 'ORG-B' })).rejects.toMatchObject({
      status: 404,
    });
    expect(findFirst).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: { id: command.assetId, organizationId: 'ORG-B', deletedAt: null },
      }),
    );
    const conflict = { code: 'IDEMPOTENCY_KEY_REUSED' };
    await expect(status(command, { userId: 'USR-OTHER' })).rejects.toMatchObject(conflict);
    await expect(status({ ...command, assetId: 'AST-B' })).rejects.toMatchObject(conflict);
    const offer = { ...selection.offer, premiumMinor: '1' };
    await expect(status({ ...command, selection: { ...selection, offer } })).rejects.toMatchObject(
      conflict,
    );
    findFirst.mockResolvedValueOnce(null);
    await expect(status()).rejects.toMatchObject({ status: 404 });
    expect(lookup).not.toHaveBeenCalled();
    await expect(status()).resolves.toMatchObject({ status: 'SIMULATED' });
    findFirst.mockResolvedValue({
      organizationId: 'ORG-B',
      status: 'ACTIVE',
      ownershipGeneration: 1,
      transfers: [{ id: 'moved' }],
    });
    await expect(status()).rejects.toMatchObject({ status: 404 });
    await expect(status(command, { organizationId: 'ORG-B' })).resolves.toEqual({
      status: 'UNVERIFIED',
    });
    expect(lookup).toHaveBeenCalledTimes(1);
  });

  it('withholds invalid evidence and bounds a stalled lookup without resubmitting', async () => {
    const { issue, status, simulate, lookup, finish, record } = await timedOutSale();
    const late = await finish();
    for (const change of [
      { binding: 'other' },
      { source: 'OTHER' },
      { reference: 'invalid' },
      { premiumMinor: '1' },
    ]) {
      lookup.mockResolvedValueOnce({ ...late, ...change });
      await expect(status()).resolves.toEqual({ status: 'UNVERIFIED' });
      await expect(issue()).resolves.toEqual({ status: 'UNVERIFIED' });
    }
    lookup.mockRejectedValueOnce(new Error('confidential'));
    await expect(status()).resolves.toEqual({ status: 'UNVERIFIED' });
    lookup.mockImplementationOnce(() => new Promise(() => {}));
    const stalled = status();
    await jest.advanceTimersByTimeAsync(timeoutMs);
    await expect(stalled).resolves.toEqual({ status: 'UNVERIFIED' });
    await expect(status()).resolves.toMatchObject({ status: 'SIMULATED' });
    expect(record).not.toHaveBeenCalled();
    expect(simulate).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);
  });

  it('recovers a recorded dispatch after disconnect only by authorized matching lookup', async () => {
    const { issue, simulate, insurance, store, acknowledgements, findFirst } = setup(
      'LOSE_REPLY_AFTER_ACCEPTANCE',
    );
    const record = jest.spyOn(insurance, 'recordPolicy');
    const write = jest.spyOn(acknowledgements, 'recordIfAbsent');
    const lookup = jest.spyOn(acknowledgements, 'lookup');
    const finish = jest.spyOn(store, 'finish');
    const uncertain = { status: 'UNVERIFIED' };
    await expect(issue()).resolves.toEqual(uncertain);
    expect(write).toHaveBeenCalledTimes(1);
    const original = write.mock.calls[0]![0];
    const replacement = new FixtureNewSaleProvider(acknowledgements);
    const redispatch = jest.spyOn(replacement, 'simulate');
    const cold = new NewSaleIssuanceAdapter(insurance, replacement, timeoutMs, store);
    const check = () => cold.status(command);
    await expect(runWithContext(actor, () => cold.issue(command))).resolves.toEqual(uncertain);
    await expect(runWithContext({ ...actor, roles: ['DRIVER'] }, check)).rejects.toMatchObject({
      status: 403,
    });
    await expect(
      runWithContext({ ...actor, organizationId: 'ORG-B' }, check),
    ).rejects.toMatchObject({
      status: 404,
    });
    expect(lookup).not.toHaveBeenCalled();

    lookup.mockRejectedValueOnce(new Error('confidential'));
    lookup.mockResolvedValueOnce({ ...original, binding: 'other' });
    await expect(runWithContext(actor, check)).resolves.toEqual(uncertain);
    await expect(runWithContext(actor, check)).resolves.toEqual(uncertain);
    await expect(issue()).resolves.toEqual(uncertain);
    const receipt = { status: 'SIMULATED', reference: `SIM-${original.reference}` };
    await expect(runWithContext(actor, check)).resolves.toEqual(receipt);
    await expect(runWithContext(actor, check)).resolves.toEqual(receipt);
    await expect(issue()).resolves.toEqual(receipt);
    findFirst.mockResolvedValue(returnedAsset);
    await expect(runWithContext(actor, check)).rejects.toMatchObject({ status: 409 });
    expect(finish.mock.calls.map(([, , outcome]) => outcome)).toEqual([
      { status: 'TIMED_OUT' },
      receipt,
    ]);
    expect(redispatch).not.toHaveBeenCalled();
    expect(write).toHaveBeenCalledTimes(1);
    expect(simulate).toHaveBeenCalledTimes(1);
    expect(lookup.mock.calls).toEqual(Array(3).fill(simulate.mock.calls[0]));
    expect(record).not.toHaveBeenCalled();
    expect(jest.getTimerCount()).toBe(0);
  });

  it('recovers the lost sale receipt on the second cold lookup without redispatch', async () => {
    const shared = new InMemoryFixtureAcknowledgements('FAIL_FIRST_LOOKUP_AFTER_ACCEPTANCE');
    const { issue, simulate, insurance, store } = setup('LOSE_REPLY_AFTER_ACCEPTANCE', shared);
    const write = jest.spyOn(shared, 'recordIfAbsent');
    const read = jest.spyOn(shared, 'lookup');
    const finish = jest.spyOn(store, 'finish');
    const record = jest.spyOn(insurance, 'recordPolicy');
    const restart = () => {
      const provider = new FixtureNewSaleProvider(shared);
      const dispatch = jest.spyOn(provider, 'simulate');
      const adapter = new NewSaleIssuanceAdapter(insurance, provider, timeoutMs, store);
      return { adapter, dispatch };
    };
    const uncertain = { status: 'UNVERIFIED' };
    await expect(issue()).resolves.toEqual(uncertain);
    const original = write.mock.calls[0]![0];
    const authorized = await runWithContext(actor, () =>
      insurance.compareQuotes(command.assetId, undefined, undefined, false, true),
    );
    expect(authorized.offers.sampleA).toEqual(selection.offer);
    const scope = hashRequest({
      organizationId: actor.organizationId,
      key: command.idempotencyKey,
    });
    const requestBinding = hashRequest({
      scope,
      userId: actor.userId,
      assetId: command.assetId,
      selection,
      ownershipBinding: authorized.ownershipBinding,
    });
    expect(original.binding).toBe(requestBinding);
    expect(simulate).toHaveBeenCalledWith(requestBinding);
    const first = restart();
    await expect(runWithContext(actor, () => first.adapter.status(command))).resolves.toEqual(
      uncertain,
    );
    await expect(runWithContext(actor, () => first.adapter.issue(command))).resolves.toEqual(
      uncertain,
    );
    expect(read.mock.calls).toEqual([[original.binding]]);
    expect(finish).toHaveBeenCalledTimes(1);

    const second = restart();
    const receipt = { status: 'SIMULATED', reference: `SIM-${original.reference}` };
    await expect(runWithContext(actor, () => second.adapter.status(command))).resolves.toEqual(
      receipt,
    );
    expect(read).toHaveBeenNthCalledWith(2, requestBinding);
    expect(finish).toHaveBeenLastCalledWith(
      expect.objectContaining({ key: scope, requestHash: requestBinding }),
      expect.any(String),
      receipt,
    );
    await expect(runWithContext(actor, () => second.adapter.issue(command))).resolves.toEqual(
      receipt,
    );
    await expect(issue()).resolves.toEqual(receipt);
    expect(finish.mock.calls.map(([, , outcome]) => outcome)).toEqual([
      { status: 'TIMED_OUT' },
      receipt,
    ]);
    expect(read.mock.calls).toEqual([[original.binding], [original.binding]]);
    expect(simulate).toHaveBeenCalledTimes(1);
    expect(first.dispatch).not.toHaveBeenCalled();
    expect(second.dispatch).not.toHaveBeenCalled();
    expect(write).toHaveBeenCalledTimes(1);
    expect(record).not.toHaveBeenCalled();
    expect(jest.getTimerCount()).toBe(0);
  });

  it('refuses to replace a recoverable dispatch with a terminal refusal', async () => {
    const { issue, status, store } = setup('LOSE_REPLY_AFTER_ACCEPTANCE');
    const claim = jest.spyOn(store, 'claim');
    const refusal = { status: 'UNVERIFIED' } as const;
    await expect(issue()).resolves.toEqual(refusal);
    const [request] = claim.mock.calls[0];
    await runWithContext(actor, async () => {
      const saved = await store.read(request);
      if (!saved) throw new Error('Expected a persisted attempt');
      await expect(store.finish(request, saved.token, refusal)).resolves.toBe(false);
    });
    await expect(status()).resolves.toMatchObject({ status: 'SIMULATED' });
  });

  it('keeps sale evidence that expires during reply validation unresolved until a timely lookup', async () => {
    const { issue, status, simulate, lookup, acknowledge, acknowledgements, insurance, store } =
      setup();
    const input = await reviewedCommand(insurance);
    const record = jest.spyOn(insurance, 'recordPolicy');
    const finish = jest.spyOn(store, 'finish');
    const confirm = jest.spyOn(store, 'confirmLookup');
    const write = jest.spyOn(acknowledgements, 'recordIfAbsent');
    const unresolved = { status: 'UNVERIFIED' };
    let elapsed = 0;
    const clock = jest.spyOn(performance, 'now').mockImplementation(() => elapsed);
    const slowReply = (reply: FixtureReply, delayMs: number): FixtureReply => ({
      ...reply,
      get reference(): string {
        elapsed += delayMs;
        return reply.reference;
      },
    });
    simulate.mockImplementationOnce(async (binding) =>
      slowReply(await acknowledge(binding), timeoutMs),
    );
    try {
      await expect(issue(input)).resolves.toEqual(unresolved);
      const [accepted] = write.mock.calls[0];
      jest.setSystemTime(new Date(window.validFrom));
      await expect(issue(input)).resolves.toEqual(unresolved);
      await expect(issue({ ...input, idempotencyKey: 'sample-other' })).rejects.toMatchObject({
        code: 'BUSINESS_RULE_VIOLATION',
      });
      expect(lookup).not.toHaveBeenCalled();

      lookup.mockResolvedValueOnce(slowReply(accepted, timeoutMs + 1));
      await expect(status(input)).resolves.toEqual(unresolved);
      await expect(issue(input)).resolves.toEqual(unresolved);
      expect(finish.mock.calls.map(([, , outcome]) => outcome)).toEqual([{ status: 'TIMED_OUT' }]);
      expect(confirm).not.toHaveBeenCalled();

      const receipt = { status: 'SIMULATED', reference: `SIM-${accepted.reference}` };
      await expect(status(input)).resolves.toEqual(receipt);
      await expect(issue(input)).resolves.toEqual(receipt);
      await expect(status(input)).resolves.toEqual(receipt);
      expect(confirm).toHaveBeenCalledTimes(1);
      expect(lookup.mock.calls).toEqual([[accepted.binding], [accepted.binding]]);
      expect(simulate).toHaveBeenCalledTimes(1);
      expect(write).toHaveBeenCalledTimes(1);
      expect(record).not.toHaveBeenCalled();
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      clock.mockRestore();
    }
  });

  it('recovers unreadable dispatch evidence only through a separate bound lookup', async () => {
    const { issue, status, simulate, lookup, acknowledge, acknowledgements } = setup();
    const write = jest.spyOn(acknowledgements, 'recordIfAbsent');
    simulate.mockImplementationOnce(async (binding) => ({
      ...(await acknowledge(binding)),
      get reference(): string {
        throw new Error('confidential');
      },
    }));
    await expect(issue()).resolves.toEqual({ status: 'UNVERIFIED' });
    await expect(issue()).resolves.toEqual({ status: 'UNVERIFIED' });
    expect(lookup).not.toHaveBeenCalled();
    const [accepted] = write.mock.calls[0];
    await expect(status()).resolves.toEqual({
      status: 'SIMULATED',
      reference: `SIM-${accepted.reference}`,
    });
    expect(lookup.mock.calls).toEqual([[accepted.binding]]);
    expect(simulate).toHaveBeenCalledTimes(1);
  });

  it('withholds references for misbound replies and suppresses provider errors', async () => {
    const { issue, status, lookup, simulate } = setup();
    simulate
      .mockResolvedValueOnce(await new FixtureNewSaleProvider().simulate('other'))
      .mockRejectedValueOnce(new Error('confidential'));
    await expect(issue()).resolves.toEqual({ status: 'UNVERIFIED' });
    await expect(status()).resolves.toEqual({ status: 'UNVERIFIED' });
    expect(lookup.mock.calls).toEqual(simulate.mock.calls);
    const other = { ...command, idempotencyKey: 'sample-other' };
    await expect(issue(other)).resolves.toEqual({ status: 'UNVERIFIED' });
    await expect(issue(other)).resolves.toEqual({ status: 'UNVERIFIED' });
    expect(simulate).toHaveBeenCalledTimes(2);
    expect(jest.getTimerCount()).toBe(0);
  });
});
