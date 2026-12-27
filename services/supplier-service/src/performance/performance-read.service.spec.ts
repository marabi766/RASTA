import type { PrismaService } from '../prisma/prisma.service';
import {
  asOwner,
  asRole,
  asService,
  OTHER_ORG,
  PARTS_ENV,
  SUPPLIER_ORG,
} from '../supplier/service-fakes';
import shortfallSummary from './__fixtures__/performance-shortfall.json';
import replaySummary from './__fixtures__/performance-summary.json';
import type { ConcludedOutcomeInput } from './concluded-outcome';
import { ConcludedOutcomeRepository } from './concluded-outcome.repository';
import { PerformanceFormulaRepository, type FormulaVersionRow } from './formula.repository';
import type { PerformanceEventInput } from './performance-event';
import { PerformanceEventRepository } from './performance-event.repository';
import { PerformanceReadService } from './performance-read.service';
import { performanceSummary } from './performance-summary';

const id = 'SUP_OWN';
const end = new Date('2026-03-01T10:00:00Z');
const start = new Date('2026-02-01T10:00:00Z');
const active: FormulaVersionRow = {
  id: 'formula-2',
  formulaVersion: 2,
  status: 'ACTIVE',
  windowDays: 28,
  minSampleCount: 1,
  minCoverageBp: 5000,
  ratingScaleMin: 1,
  ratingScaleMax: 5,
  ratingMinScoreCentis: 0,
  ratingMaxScoreCentis: 10000,
  createdAt: start,
  createdBy: 'admin',
  activatedAt: start,
  activatedBy: 'admin',
  retiredAt: null,
  retiredBy: null,
  weights: [
    { component: 'QUALITY', weightBp: 3000 },
    { component: 'ON_TIME', weightBp: 2500 },
    { component: 'CUSTOMER_SATISFACTION', weightBp: 2000 },
    { component: 'DISPUTE_ABSENCE', weightBp: 1500 },
    { component: 'CANCELLATION_ABSENCE', weightBp: 1000 },
  ],
};

function completion(outcomeKey: string, occurredAt = start): ConcludedOutcomeInput {
  return {
    organizationId: SUPPLIER_ORG,
    outcomeKind: 'ORDER',
    outcomeKey,
    sourceEventId: 'done-' + outcomeKey,
    sourceEventName: 'ORDER_COMPLETED',
    occurredAt,
    correlationId: 'private-trace',
  };
}

function fact(
  outcomeKey: string,
  sourceEventName: string,
  component: PerformanceEventInput['component'],
  fields: Partial<PerformanceEventInput>,
): PerformanceEventInput {
  return {
    ...completion(outcomeKey),
    component,
    sourceEventName,
    sourceEventId: sourceEventName + '-' + outcomeKey,
    rating: null,
    promisedAt: null,
    deliveredAt: null,
    disputeId: null,
    responsibility: null,
    compensatesSourceEventId: null,
    ...fields,
  };
}

function timed(key: string, delayMs = 0): PerformanceEventInput[] {
  return [
    fact(key, 'ORDER_CREATED', 'ON_TIME', { promisedAt: start }),
    fact(key, 'ORDER_FULFILLED', 'ON_TIME', { deliveredAt: new Date(start.getTime() + delayMs) }),
  ];
}

function harness(
  completions: ConcludedOutcomeInput[] = [],
  events: PerformanceEventInput[] = [],
  formula: FormulaVersionRow | null = active,
  env = PARTS_ENV,
) {
  const profile = jest.fn(async ({ where }: { where: { id: string; organizationId: string } }) =>
    where.organizationId === SUPPLIER_ORG && where.id === id
      ? { id, organizationId: SUPPLIER_ORG }
      : null,
  );
  const versions = jest.fn(async () => formula);
  const outcomes = jest.fn(async () => completions);
  const facts = jest.fn(async () => events);
  const tx = {
    supplier: { findFirst: profile },
    performanceFormulaVersion: { findFirst: versions },
    performanceConcludedOutcome: { findMany: outcomes },
    performanceEvent: { findMany: facts },
    $queryRawUnsafe: jest.fn(async () => [{ now: end }]),
  };
  const transaction = jest.fn(async (fn: (client: typeof tx) => Promise<unknown>) => fn(tx));
  const prisma = { client: { $transaction: transaction } } as unknown as PrismaService;
  const service = new PerformanceReadService(
    prisma,
    new PerformanceFormulaRepository(prisma),
    new ConcludedOutcomeRepository(prisma),
    new PerformanceEventRepository(prisma),
    env,
  );
  return { read: () => service.readOwn(id), transaction, versions, outcomes, facts, service };
}

describe('private supplier performance replay', () => {
  it('projects one order across three sampled components into the portal contract', async () => {
    const h = harness(
      [completion('a')],
      [
        ...timed('a', 1),
        fact('a', 'REVIEW_SUBMITTED', 'CUSTOMER_SATISFACTION', { rating: 1 }),
        fact('a', 'ORDER_DISPUTE_RESOLVED', 'DISPUTE_ABSENCE', {
          disputeId: 'd',
          responsibility: 'SUPPLIER',
        }),
      ],
      {
        ...active,
        weights: [
          { component: 'QUALITY', weightBp: 2500 },
          { component: 'ON_TIME', weightBp: 2500 },
          { component: 'CUSTOMER_SATISFACTION', weightBp: 2500 },
          { component: 'DISPUTE_ABSENCE', weightBp: 2500 },
        ],
      },
    );
    // Each third rounds to 3333 bp. A genuine zero still has nonzero coverage.
    expect(performanceSummary(id, SUPPLIER_ORG, await asOwner(h.read))).toStrictEqual(
      replaySummary,
    );
  });

  it.each([
    ['NO_ACTIVE_FORMULA', harness([], [], null)],
    ['INCOMPATIBLE_FORMULA', harness([], [], { ...active, minSampleCount: 0 })],
    ['INCOMPATIBLE_EVIDENCE', harness([completion('a'), completion('a')])],
  ] as const)('projects only identity and reason for %s', async (reason, h) => {
    const result = await asOwner(h.read);
    expect(performanceSummary(id, SUPPLIER_ORG, result)).toStrictEqual({
      supplierId: id,
      organizationId: SUPPLIER_ORG,
      status: 'UNAVAILABLE',
      reason,
    });
  });

  it.each([['PROCUREMENT_USER'], ['SYSTEM_ADMIN'], ['UNION_ADMIN'], ['AUDITOR', 'SUPPLIER']])(
    'denies %s before reading',
    async (...roles) => {
      const h = harness();
      await expect(asOwner(h.read, roles)).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(h.transaction).not.toHaveBeenCalled();
    },
  );

  it.each(['SUPPLIER', 'ORGANIZATION_ADMIN', 'CONTRACTOR', 'WORKSHOP'])(
    'returns no score when %s owns an empty history',
    async (role) => {
      const h = harness();
      const result = await asOwner(h.read, [role]);
      expect(result).toMatchObject({
        status: 'UNAVAILABLE',
        reason: 'INSUFFICIENT_DATA',
        coverageBp: 0,
        eligibleSampleCount: 0,
        sourceEventIds: [],
        provenance: {
          kind: 'PRIVATE_REPLAY',
          organizationId: SUPPLIER_ORG,
          performanceEventIds: [],
          concludedOutcomeEventIds: [],
        },
      });
      expect(result).not.toHaveProperty('score');
      expect(performanceSummary(id, SUPPLIER_ORG, result)).toStrictEqual({
        supplierId: id,
        organizationId: SUPPLIER_ORG,
        status: 'UNAVAILABLE',
        reason: 'INSUFFICIENT_DATA',
        eligibleSampleCount: 0,
        minSampleCount: active.minSampleCount,
        coverageBp: 0,
        minCoverageBp: active.minCoverageBp,
      });
    },
  );

  it('denies a disabled province before querying', async () => {
    const h = harness([], [], active, {
      RASTA_PROVINCE_PROFILE: JSON.stringify({ provinceId: 'sample', modules: [] }),
    });
    await expect(asOwner(h.read)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(h.transaction).not.toHaveBeenCalled();
  });

  it('refuses service identities even with a tenant', async () => {
    const h = harness();
    await expect(asService('marketplace-service', h.read, SUPPLIER_ORG)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(h.transaction).not.toHaveBeenCalled();
  });

  it('makes a foreign profile indistinguishable from an unregistered one', async () => {
    const h = harness();
    await expect(asRole(OTHER_ORG, ['SUPPLIER'], h.read)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    await expect(asOwner(() => h.service.readOwn('unknown'))).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    expect(h.versions).not.toHaveBeenCalled();
    expect(h.outcomes).not.toHaveBeenCalled();
    expect(h.facts).not.toHaveBeenCalled();
  });

  it('never returns foreign evidence even if a repository violates its scope', async () => {
    const h = harness(
      [completion('a')],
      [
        ...timed('a'),
        fact('b', 'ORDER_CREATED', 'ON_TIME', { promisedAt: start, organizationId: OTHER_ORG }),
      ],
    );
    expect(await asOwner(h.read)).toEqual({
      status: 'UNAVAILABLE',
      reason: 'INCOMPATIBLE_EVIDENCE',
    });
  });

  it('withholds all evidence when a foreign completion shares a local order key', async () => {
    const h = harness([{ ...completion('a'), organizationId: OTHER_ORG }], timed('a'));
    expect(await asOwner(h.read)).toEqual({
      status: 'UNAVAILABLE',
      reason: 'INCOMPATIBLE_EVIDENCE',
    });
  });

  it('does not fall back to a draft, retired or missing formula', async () => {
    for (const formula of [
      null,
      { ...active, status: 'DRAFT' as const },
      { ...active, status: 'RETIRED' as const },
    ]) {
      const h = harness([], [], formula);
      expect(await asOwner(h.read)).toEqual({ status: 'UNAVAILABLE', reason: 'NO_ACTIVE_FORMULA' });
      expect(h.facts).not.toHaveBeenCalled();
      expect(h.outcomes).not.toHaveBeenCalled();
    }
  });

  it.each([
    { weights: active.weights.slice(1) },
    { activatedAt: new Date(end.getTime() + 1) },
    { activatedBy: null },
    { retiredAt: start },
  ])('rejects incompatible formula metadata %j before accessing history', async (invalid) => {
    const h = harness([], [], { ...active, ...invalid });
    expect(await asOwner(h.read)).toEqual({
      status: 'UNAVAILABLE',
      reason: 'INCOMPATIBLE_FORMULA',
    });
    expect(h.facts).not.toHaveBeenCalled();
  });

  it('filters both stores by tenant and the same half-open UTC window, with no score for stale or unfinished orders', async () => {
    const h = harness(
      [completion('old', new Date(start.getTime() - 1)), completion('future', end)],
      timed('pending'),
    );
    const result = await asOwner(h.read);
    expect(h.transaction).toHaveBeenCalledWith(expect.any(Function), {
      isolationLevel: 'RepeatableRead',
    });
    expect(h.versions).toHaveBeenCalledWith(
      expect.objectContaining({ where: { status: 'ACTIVE' } }),
    );
    for (const read of [h.facts, h.outcomes]) {
      expect(read).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { organizationId: SUPPLIER_ORG, occurredAt: { gte: start, lt: end } },
        }),
      );
    }
    expect(result).toMatchObject({
      status: 'UNAVAILABLE',
      reason: 'INSUFFICIENT_DATA',
      eligibleSampleCount: 0,
      sourceEventIds: [],
    });
    expect(result).not.toHaveProperty('score');
  });

  it('counts orders once and checks sample size before coverage', async () => {
    const h = harness([completion('a')], timed('a'), {
      ...active,
      minSampleCount: 2,
      minCoverageBp: 6000,
    });
    expect(performanceSummary(id, SUPPLIER_ORG, await asOwner(h.read))).toStrictEqual(
      shortfallSummary,
    );
    expect(h.versions).toHaveBeenCalledTimes(1);
  });

  it('measures at both exact thresholds without changing the measured contract', async () => {
    const h = harness([completion('a')], timed('a'));
    const summary = performanceSummary(id, SUPPLIER_ORG, await asOwner(h.read));
    expect(summary).toMatchObject({
      status: 'MEASURED',
      score: '100.00',
      eligibleSampleCount: active.minSampleCount,
      coverageBp: active.minCoverageBp,
    });
    expect(summary).not.toHaveProperty('minSampleCount');
    expect(summary).not.toHaveProperty('minCoverageBp');
  });

  it('reports zero covered weight even when the configured minimum is zero', async () => {
    const h = harness([completion('a')], [], {
      ...active,
      minCoverageBp: 0,
      weights: [{ component: 'ON_TIME', weightBp: 10000 }],
    });
    expect(performanceSummary(id, SUPPLIER_ORG, await asOwner(h.read))).toStrictEqual({
      supplierId: id,
      organizationId: SUPPLIER_ORG,
      status: 'UNAVAILABLE',
      reason: 'INSUFFICIENT_COVERAGE',
      eligibleSampleCount: 1,
      minSampleCount: 1,
      coverageBp: 0,
      minCoverageBp: 0,
    });
  });

  it('leaves unpaired promises and missing quality out of coverage', async () => {
    const h = harness([completion('a')], timed('a').slice(0, 1));
    const result = await asOwner(h.read);
    expect(result).toMatchObject({ sourceEventIds: ['done-a'] });
    expect(performanceSummary(id, SUPPLIER_ORG, result)).toStrictEqual({
      supplierId: id,
      organizationId: SUPPLIER_ORG,
      status: 'UNAVAILABLE',
      reason: 'INSUFFICIENT_COVERAGE',
      eligibleSampleCount: 1,
      minSampleCount: 1,
      coverageBp: 2500,
      minCoverageBp: 5000,
    });
    expect(result).not.toHaveProperty('score');
  });

  it('uses the exact 2/3 rate, including equality, before half-up division, independent of input order', async () => {
    const orders = [completion('a'), completion('b'), completion('c')];
    const events = [...timed('a'), ...timed('b'), ...timed('c', 1)];
    const result = await asOwner(harness(orders, events).read);
    expect(result).toMatchObject({
      status: 'MEASURED',
      score: '83.33',
      formulaVersion: 2,
      formulaVersionId: active.id,
      eligibleSampleCount: 3,
      coverageBp: 5000,
      windowStart: start,
      windowEnd: end,
      calculatedAt: end,
      sourceEventIds: [...orders, ...events].map((row) => row.sourceEventId).sort(),
      components: expect.arrayContaining([
        {
          component: 'ON_TIME',
          configuredWeightBp: 2500,
          effectiveWeightBp: 5000,
          componentScoreCentis: 6667,
          sampleCount: 3,
        },
        {
          component: 'QUALITY',
          configuredWeightBp: 3000,
          effectiveWeightBp: null,
          componentScoreCentis: null,
          sampleCount: 0,
        },
      ]),
    });
    // Combining the rounded components again would incorrectly yield 83.34.
    expect(performanceSummary(id, SUPPLIER_ORG, result)).toMatchObject({
      status: 'MEASURED',
      score: '83.33',
    });
    expect(await asOwner(harness(orders.reverse(), events.reverse()).read)).toEqual(result);
    expect(JSON.stringify(result)).not.toContain('private-trace');
  });

  it('maps ratings by the active version and rounds an exact half cent up', async () => {
    const h = harness(
      [completion('a')],
      [fact('a', 'REVIEW_SUBMITTED', 'CUSTOMER_SATISFACTION', { rating: 3 })],
      {
        ...active,
        ratingMinScoreCentis: 1000,
        ratingMaxScoreCentis: 9001,
        weights: [{ component: 'CUSTOMER_SATISFACTION', weightBp: 10000 }],
      },
    );
    expect(await asOwner(h.read)).toMatchObject({ status: 'MEASURED', score: '50.01' });
  });

  it('uses concluded orders for both absence rates, excluding unknown attribution only where relevant', async () => {
    const dispute = fact('a', 'ORDER_DISPUTE_RESOLVED', 'DISPUTE_ABSENCE', {
      disputeId: 'd',
      responsibility: 'SUPPLIER',
      sourceEventId: 'earlier',
    });
    const h = harness(
      [completion('a')],
      [
        { ...dispute, sourceEventId: 'later', responsibility: 'BUYER' },
        dispute,
        fact('b', 'ORDER_CANCELLED', 'CANCELLATION_ABSENCE', { responsibility: 'SUPPLIER' }),
        fact('c', 'ORDER_CANCELLED', 'CANCELLATION_ABSENCE', { responsibility: 'UNDETERMINED' }),
      ],
      { ...active, minCoverageBp: 2500 },
    );
    expect(await asOwner(h.read)).toMatchObject({
      status: 'MEASURED',
      score: '80.00',
      eligibleSampleCount: 3,
      sourceEventIds: ['ORDER_CANCELLED-b', 'ORDER_CANCELLED-c', 'done-a', 'later'],
      provenance: {
        kind: 'PRIVATE_REPLAY',
        organizationId: SUPPLIER_ORG,
        performanceEventIds: ['ORDER_CANCELLED-b', 'ORDER_CANCELLED-c', 'later'],
        concludedOutcomeEventIds: ['done-a'],
      },
      components: expect.arrayContaining([
        expect.objectContaining({
          component: 'DISPUTE_ABSENCE',
          sampleCount: 3,
          componentScoreCentis: 10000,
        }),
        expect.objectContaining({
          component: 'CANCELLATION_ABSENCE',
          sampleCount: 2,
          componentScoreCentis: 5000,
        }),
      ]),
    });
  });

  it('fails closed on a source id shared across evidence stores', async () => {
    const h = harness([{ ...completion('a'), sourceEventId: 'ORDER_CREATED-a' }], timed('a'));
    expect(await asOwner(h.read)).toEqual({
      status: 'UNAVAILABLE',
      reason: 'INCOMPATIBLE_EVIDENCE',
    });
  });

  it('uses only configured components and their supporting facts', async () => {
    const h = harness([completion('a')], timed('a'), {
      ...active,
      weights: [{ component: 'CANCELLATION_ABSENCE', weightBp: 10000 }],
    });
    expect(await asOwner(h.read)).toMatchObject({
      status: 'MEASURED',
      score: '100.00',
      coverageBp: 10000,
      sourceEventIds: ['done-a'],
    });
  });

  it('does not choose between contradictory terminal facts', async () => {
    const h = harness(
      [completion('a')],
      [
        ...timed('a'),
        fact('a', 'ORDER_CANCELLED', 'CANCELLATION_ABSENCE', { responsibility: 'BUYER' }),
      ],
    );
    expect(await asOwner(h.read)).toEqual({
      status: 'UNAVAILABLE',
      reason: 'INCOMPATIBLE_EVIDENCE',
    });
  });
});
