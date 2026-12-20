import { ulid } from 'ulid';
import { ConcludedOutcomeRepository } from '../src/performance/concluded-outcome.repository';
import { PerformanceFormulaRepository } from '../src/performance/formula.repository';
import { PerformanceEventRepository } from '../src/performance/performance-event.repository';
import { PerformanceReadService } from '../src/performance/performance-read.service';
import { transactionNow } from '../src/shared/clock';
import { asSupplier, newOrganizationId, wire, type Wiring } from './helpers';
import { ADR_052_V1, asSystemAdmin, wireFormula } from './performance-helpers';

describe('private supplier performance (ADR-052)', () => {
  let w: Wiring;
  beforeAll(() => {
    w = wire();
  });
  afterAll(async () => {
    await w.prisma.stop();
  });

  it('replays both tenant-owned stores together without exposing another profile or its sources', async () => {
    const outcomes = new ConcludedOutcomeRepository(w.prisma);
    const events = new PerformanceEventRepository(w.prisma);
    const read = new PerformanceReadService(
      w.prisma,
      new PerformanceFormulaRepository(w.prisma),
      outcomes,
      events,
      w.env,
    );
    const formula = wireFormula(w.prisma);
    const draft = await asSystemAdmin(() =>
      formula.service.createDraft({ ...ADR_052_V1, minSampleCount: 1, minCoverageBp: 4500 }),
    );
    await asSystemAdmin(() => formula.service.activate(draft.id));
    const org = newOrganizationId();
    const other = newOrganizationId();
    const register = (organizationId: string) =>
      asSupplier(organizationId, () =>
        w.suppliers.register({ displayName: 'A workshop', capabilities: ['WORKSHOP_SERVICE'] }),
      );
    const owner = await register(org);
    const stranger = await register(other);
    const done = ulid();
    const rating = ulid();
    await asSupplier(org, () =>
      w.prisma.transaction(async (tx) => {
        const occurredAt = new Date((await transactionNow(tx)).getTime() - 1000);
        const common = {
          organizationId: org,
          outcomeKind: 'ORDER' as const,
          outcomeKey: ulid(),
          occurredAt,
          correlationId: ulid(),
        };
        const completion = {
          ...common,
          sourceEventId: done,
          sourceEventName: 'ORDER_COMPLETED' as const,
        };
        expect(await outcomes.record(tx, completion)).toBe('RECORDED');
        expect(await outcomes.record(tx, completion)).toBe('DUPLICATE');
        await events.record(tx, {
          ...common,
          sourceEventId: rating,
          sourceEventName: 'REVIEW_SUBMITTED',
          rating: 3,
          component: 'CUSTOMER_SATISFACTION',
          responsibility: null,
          disputeId: null,
          promisedAt: null,
          deliveredAt: null,
          compensatesSourceEventId: null,
        });
      }),
    );
    expect(await asSupplier(org, () => read.readOwn(owner.id))).toMatchObject({
      status: 'MEASURED',
      score: '77.78',
      formulaVersionId: draft.id,
      eligibleSampleCount: 1,
      coverageBp: 4500,
      sourceEventIds: [done, rating].sort(),
      provenance: {
        kind: 'PRIVATE_REPLAY',
        organizationId: org,
        performanceEventIds: [rating],
        concludedOutcomeEventIds: [done],
      },
    });
    expect(await asSupplier(other, () => read.readOwn(stranger.id))).toMatchObject({
      status: 'UNAVAILABLE',
      reason: 'INSUFFICIENT_DATA',
      eligibleSampleCount: 0,
      sourceEventIds: [],
      provenance: {
        kind: 'PRIVATE_REPLAY',
        organizationId: other,
        performanceEventIds: [],
        concludedOutcomeEventIds: [],
      },
    });
    await expect(asSupplier(other, () => read.readOwn(owner.id))).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  });
});
