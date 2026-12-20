import type { ExtendedPrismaClient, PrismaService } from '../prisma/prisma.service';
import { asOwner, OTHER_ORG, SUPPLIER_ORG } from '../supplier/service-fakes';
import {
  assertValidScoreSnapshot,
  effectiveWeightBp,
  formatScoreCentis,
  scoreSnapshotProblems,
  type ScoreSnapshotInput,
} from './score-snapshot';
import { ScoreSnapshotRepository } from './score-snapshot.repository';

/**
 * Snapshot provenance rules (ADR-052 § 5, § 7, § 8).
 *
 * The fixture is ADR-052's own worked example: only satisfaction (20%) and
 * one other available — here the three components with producers, 70%.
 */

const PUBLISHED: ScoreSnapshotInput = {
  organizationId: 'ORG_SUPPLIER',
  formulaVersionId: 'PFV_1',
  formulaVersion: 1,
  windowStart: new Date('2026-03-30T00:00:00.000Z'),
  windowEnd: new Date('2026-09-26T00:00:00.000Z'),
  status: 'PUBLISHED',
  scoreCentis: 8750,
  eligibleSampleCount: 7,
  coverageBp: 7000,
  components: [
    {
      component: 'QUALITY',
      configuredWeightBp: 3000,
      effectiveWeightBp: null,
      componentScoreCentis: null,
      sampleCount: 0,
    },
    {
      component: 'ON_TIME',
      configuredWeightBp: 2500,
      effectiveWeightBp: 3571,
      componentScoreCentis: 9000,
      sampleCount: 7,
    },
    {
      component: 'CUSTOMER_SATISFACTION',
      configuredWeightBp: 2000,
      effectiveWeightBp: 2857,
      componentScoreCentis: 8000,
      sampleCount: 6,
    },
    {
      component: 'DISPUTE_ABSENCE',
      configuredWeightBp: 1500,
      effectiveWeightBp: 2143,
      componentScoreCentis: 10000,
      sampleCount: 2,
    },
    {
      component: 'CANCELLATION_ABSENCE',
      configuredWeightBp: 1000,
      effectiveWeightBp: 1429,
      componentScoreCentis: 10000,
      sampleCount: 1,
    },
  ],
  sourceEventIds: ['EVT_1', 'EVT_2'],
  correlationId: 'COR_1',
};

function paths(input: ScoreSnapshotInput): string[] {
  return scoreSnapshotProblems(input).map((problem) => problem.path);
}

describe('effective weight — exact pair stored, half-up for display', () => {
  it('renormalises ADR-052 § 5’s example exactly: 20% and 30% become 40% and 60%', () => {
    expect(effectiveWeightBp(2000, 5000)).toBe(4000);
    expect(effectiveWeightBp(3000, 5000)).toBe(6000);
  });

  it('rounds half up, in integers', () => {
    // 2000 / 7000 = 0.285714… → 2857.14 bp → 2857; 1000 / 7000 → 1428.57 → 1429.
    expect(effectiveWeightBp(2000, 7000)).toBe(2857);
    expect(effectiveWeightBp(1000, 7000)).toBe(1429);
    // An exact .5 goes up: 1 / 20000 of 10 000 is 0.5 bp.
    expect(effectiveWeightBp(1, 20_000)).toBe(1);
  });

  it('does not force the rounded weights to sum to 10 000', () => {
    const rounded = [2500, 2000, 1500, 1000].map((w) => effectiveWeightBp(w, 7000));

    expect(rounded.reduce((a, b) => a + b, 0)).toBe(10_000);
    expect([1, 1, 1].map((w) => effectiveWeightBp(w, 3)).reduce((a, b) => a + b, 0)).toBe(9999);
  });

  it('refuses to renormalise over no coverage', () => {
    expect(() => effectiveWeightBp(1000, 0)).toThrow(RangeError);
  });
});

describe('a score leaves as a two-decimal string (ADR-052 § 7)', () => {
  it.each([
    [8750, '87.50'],
    [0, '0.00'],
    [10_000, '100.00'],
    [5, '0.05'],
  ])('formats %s as %s', (centis, text) => {
    expect(formatScoreCentis(centis)).toBe(text);
  });

  it.each([-1, 10_001, 87.5])('refuses %s', (centis) => {
    expect(() => formatScoreCentis(centis)).toThrow(RangeError);
  });
});

describe('a valid snapshot', () => {
  it('accepts a PUBLISHED snapshot with an absent QUALITY component', () => {
    expect(scoreSnapshotProblems(PUBLISHED)).toEqual([]);
  });

  it('accepts INSUFFICIENT_DATA with no score but its sample count', () => {
    expect(
      scoreSnapshotProblems({
        ...PUBLISHED,
        status: 'INSUFFICIENT_DATA',
        scoreCentis: null,
        eligibleSampleCount: 4,
      }),
    ).toEqual([]);
  });

  it('accepts INSUFFICIENT_COVERAGE with nothing available', () => {
    const components = PUBLISHED.components.map((row) => ({
      ...row,
      effectiveWeightBp: null,
      componentScoreCentis: null,
    }));

    expect(
      scoreSnapshotProblems({
        ...PUBLISHED,
        status: 'INSUFFICIENT_COVERAGE',
        scoreCentis: null,
        coverageBp: 0,
        components,
      }),
    ).toEqual([]);
  });
});

describe('the score exists only when PUBLISHED', () => {
  it('refuses PUBLISHED without a score', () => {
    expect(paths({ ...PUBLISHED, scoreCentis: null })).toEqual(['scoreCentis']);
  });

  it.each(['INSUFFICIENT_DATA', 'INSUFFICIENT_COVERAGE'] as const)(
    'refuses a score — even 0 — on %s',
    (status) => {
      expect(paths({ ...PUBLISHED, status, scoreCentis: 0 })).toContain('scoreCentis');
    },
  );

  it.each([10_001, -1, 87.5])('refuses a score of %s — integers only, no float', (scoreCentis) => {
    expect(paths({ ...PUBLISHED, scoreCentis })).toEqual(['scoreCentis']);
  });
});

describe('absent is NULL, never 0 (ADR-052 § 5)', () => {
  it('refuses a component with a weight and no score', () => {
    const components = PUBLISHED.components.map((row, i) =>
      i === 0 ? { ...row, effectiveWeightBp: 1 } : row,
    );

    expect(paths({ ...PUBLISHED, components })).toContain('components[0]');
  });

  it('refuses a coverage that is not the configured weight of the available components', () => {
    expect(paths({ ...PUBLISHED, coverageBp: 10_000 })).toContain('coverageBp');
  });

  it('refuses an effective weight that is not the renormalised configured weight', () => {
    const components = PUBLISHED.components.map((row, i) =>
      i === 1 ? { ...row, effectiveWeightBp: 2500 } : row,
    );

    expect(paths({ ...PUBLISHED, components })).toEqual(['components[1].effectiveWeightBp']);
  });

  it('refuses PUBLISHED resting on no available component', () => {
    const components = PUBLISHED.components.map((row) => ({
      ...row,
      effectiveWeightBp: null,
      componentScoreCentis: null,
    }));

    expect(paths({ ...PUBLISHED, components, coverageBp: 0 })).toEqual(['status']);
  });
});

describe('a present component counted something', () => {
  it('refuses a score resting on zero samples', () => {
    const components = PUBLISHED.components.map((row, i) =>
      i === 1 ? { ...row, sampleCount: 0 } : row,
    );

    expect(paths({ ...PUBLISHED, components })).toEqual(['components[1].sampleCount']);
  });

  it('allows an absent component to have counted facts it excluded', () => {
    const components = PUBLISHED.components.map((row, i) =>
      i === 0 ? { ...row, sampleCount: 2 } : row,
    );

    expect(paths({ ...PUBLISHED, components })).toEqual([]);
  });
});

describe('shape', () => {
  it('refuses an empty window', () => {
    expect(paths({ ...PUBLISHED, windowEnd: PUBLISHED.windowStart })).toEqual(['windowStart']);
  });

  it('refuses a component listed twice, and a source event cited twice', () => {
    const components = [...PUBLISHED.components, PUBLISHED.components[0]!];

    expect(paths({ ...PUBLISHED, components, sourceEventIds: ['E', 'E'] })).toEqual(
      expect.arrayContaining(['components[5].component', 'sourceEventIds']),
    );
  });

  it('throws VALIDATION_FAILED', () => {
    expect(() => assertValidScoreSnapshot({ ...PUBLISHED, scoreCentis: null })).toThrow(
      expect.objectContaining({ code: 'VALIDATION_FAILED' }),
    );
  });
});

describe('sealed snapshot provenance (ADR-052 § 8)', () => {
  const input = { ...PUBLISHED, organizationId: SUPPLIER_ORG };

  it.each(['PRIVATE_REPLAY', 'LEGACY_EVENT_ONLY'])(
    'refuses a %s read spread into a write command',
    (kind) => {
      const command = { ...input, provenance: { kind } };
      // @ts-expect-error Read evidence is forbidden even before runtime validation.
      expect(paths(command)).toEqual(['provenance']);
    },
  );

  it('rejects a foreign tenant before looking up sources and rejects a local collision on every retry', async () => {
    const findFirst = jest.fn(async () => ({ id: 'completion' }));
    const create = jest.fn();
    const tx = {
      performanceConcludedOutcome: { findFirst },
      performanceScoreSnapshot: { create },
    } as unknown as ExtendedPrismaClient;
    const snapshots = new ScoreSnapshotRepository({ client: tx } as unknown as PrismaService);
    await asOwner(async () => {
      await expect(
        snapshots.insert(tx, { ...input, organizationId: OTHER_ORG }),
      ).rejects.toMatchObject({
        code: 'TENANT_MISMATCH',
      });
      expect(findFirst).not.toHaveBeenCalled();
      for (let attempt = 0; attempt < 2; attempt++) {
        await expect(snapshots.insert(tx, input)).rejects.toMatchObject({
          code: 'BUSINESS_RULE_VIOLATION',
        });
      }
      expect(findFirst).toHaveBeenCalledTimes(2);
      expect(findFirst).toHaveBeenCalledWith({
        where: { organizationId: SUPPLIER_ORG, sourceEventId: { in: input.sourceEventIds } },
        select: { id: true },
      });
      expect(create).not.toHaveBeenCalled();
    });
  });

  const evidence = {
    supplierId: 'SUP_1',
    replayKey: 'operation',
    provenance: {
      kind: 'PRIVATE_REPLAY' as const,
      organizationId: SUPPLIER_ORG,
      performanceEventIds: ['EVT_1'],
      concludedOutcomeEventIds: ['EVT_2'],
    },
  };

  function fixture() {
    const { sourceEventIds, ...data } = input;
    const reserve = jest.fn().mockResolvedValue({ count: 0 }).mockResolvedValueOnce({ count: 1 });
    const supplier = jest.fn().mockResolvedValue({ id: evidence.supplierId });
    const create = jest.fn();
    const events = jest.fn();
    const outcomes = jest.fn();
    const components = jest.fn();
    const findFirst = jest.fn().mockResolvedValue({
      ...data,
      id: 'existing',
      calculatedAt: input.windowEnd,
      sourceEvents: [{ sourceEventId: sourceEventIds[0] }],
      privateSnapshot: {
        supplierId: evidence.supplierId,
        replayKey: evidence.replayKey,
        sourceOutcomes: [{ sourceEventId: sourceEventIds[1] }],
      },
    });
    const tx = {
      $queryRawUnsafe: jest.fn(async () => [{ now: input.windowEnd }]),
      supplier: { findFirst: supplier },
      performanceScorePrivateSnapshot: { createMany: reserve },
      performanceScoreSnapshot: { create, findFirst },
      performanceScoreSourceEvent: { createMany: events },
      performanceScoreSourceOutcome: { createMany: outcomes },
      performanceScoreComponent: { createMany: components },
    } as unknown as ExtendedPrismaClient;
    const snapshots = new ScoreSnapshotRepository({ client: tx } as unknown as PrismaService);
    return { tx, snapshots, supplier, reserve, create, events, outcomes, components, findFirst };
  }

  it('partitions opaque IDs, retries without writes and rejects key reuse with changed evidence', async () => {
    const { tx, snapshots, reserve, create, events, outcomes, components, findFirst } = fixture();
    await asOwner(async () => {
      const snapshotId = await snapshots.insertPrivate(tx, input, evidence);
      const ref = { organizationId: SUPPLIER_ORG, snapshotId };
      expect(reserve).toHaveBeenCalledWith({
        data: [{ ...ref, supplierId: evidence.supplierId, replayKey: evidence.replayKey }],
        skipDuplicates: true,
      });
      expect(events).toHaveBeenCalledWith({ data: [{ ...ref, sourceEventId: 'EVT_1' }] });
      expect(outcomes).toHaveBeenCalledWith({
        data: [{ ...ref, supplierId: evidence.supplierId, sourceEventId: 'EVT_2' }],
      });
      const retry = {
        ...input,
        correlationId: 'retry',
        components: [...input.components].reverse(),
      };
      await expect(snapshots.insertPrivate(tx, retry, evidence)).resolves.toBe('existing');
      expect(findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            organizationId: SUPPLIER_ORG,
            privateSnapshot: {
              is: {
                organizationId: SUPPLIER_ORG,
                supplierId: evidence.supplierId,
                replayKey: evidence.replayKey,
              },
            },
          },
        }),
      );
      await expect(
        snapshots.insertPrivate(tx, { ...input, scoreCentis: 6000 }, evidence),
      ).rejects.toMatchObject({ code: 'BUSINESS_RULE_VIOLATION' });
      await expect(
        snapshots.insertPrivate(tx, input, {
          ...evidence,
          provenance: {
            ...evidence.provenance,
            performanceEventIds: ['EVT_2'],
            concludedOutcomeEventIds: ['EVT_1'],
          },
        }),
      ).rejects.toMatchObject({ code: 'BUSINESS_RULE_VIOLATION' });
      for (const write of [create, events, outcomes, components])
        expect(write).toHaveBeenCalledTimes(1);
      const stored = await snapshots.findById('existing');
      expect(stored?.provenance).toEqual({
        ...evidence.provenance,
        kind: 'PRIVATE_SNAPSHOT',
        supplierId: evidence.supplierId,
      });
      expect(stored).not.toHaveProperty('privateSnapshot');
      expect(stored).not.toHaveProperty('replayKey');
    });
  });

  it('refuses foreign, missing or overlapping sources and unknown suppliers before reserving a key', async () => {
    const { tx, snapshots, reserve, supplier } = fixture();
    await asOwner(async () => {
      for (const override of [
        { organizationId: OTHER_ORG },
        { concludedOutcomeEventIds: [] },
        { performanceEventIds: ['EVT_2'] },
      ]) {
        await expect(
          snapshots.insertPrivate(tx, input, {
            ...evidence,
            provenance: { ...evidence.provenance, ...override },
          }),
        ).rejects.toMatchObject({ code: 'BUSINESS_RULE_VIOLATION' });
      }
      expect(supplier).not.toHaveBeenCalled();
      supplier.mockResolvedValue(null);
      await expect(snapshots.insertPrivate(tx, input, evidence)).rejects.toThrow();
      expect(supplier).toHaveBeenCalledWith({
        where: { organizationId: SUPPLIER_ORG, id: evidence.supplierId },
        select: { id: true },
      });
      expect(reserve).not.toHaveBeenCalled();
    });
  });

  it('reports only recorded links on both reads, never inferring completions from a sample count', async () => {
    const { sourceEventIds, ...scalars } = input;
    const row = {
      ...scalars,
      id: 'snapshot',
      calculatedAt: input.windowEnd,
      sourceEvents: sourceEventIds.map((sourceEventId) => ({ sourceEventId })),
    };
    const findFirst = jest.fn(async () => ({ ...row, privateSnapshot: null }));
    const snapshots = new ScoreSnapshotRepository({
      client: { performanceScoreSnapshot: { findFirst } },
    } as unknown as PrismaService);
    const expected = {
      ...row,
      provenance: {
        kind: 'LEGACY_EVENT_ONLY',
        organizationId: SUPPLIER_ORG,
        performanceEventIds: sourceEventIds,
        concludedOutcomeEventIds: null,
      },
    };
    await asOwner(async () => {
      expect(await snapshots.findById(row.id)).toEqual(expected);
      expect(await snapshots.findLatest()).toEqual(expected);
      findFirst.mockResolvedValue({ ...row, organizationId: OTHER_ORG, privateSnapshot: null });
      expect(await snapshots.findById(row.id)).toBeNull();
      expect(await snapshots.findLatest()).toBeNull();
    });
  });
});
