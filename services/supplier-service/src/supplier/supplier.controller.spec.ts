import type {
  OwnPerformance,
  PerformanceReadService,
} from '../performance/performance-read.service';
import { asOwner, OTHER_ORG, SUPPLIER_ORG } from './service-fakes';
import { SupplierController } from './supplier.controller';
import type { SupplierService } from './supplier.service';
import type { QualificationService } from './qualification.service';
import type { SuspensionService } from './suspension.service';

/**
 * The controller is HTTP ↔ DTO and nothing else (AGENTS.md A-10).
 *
 * So what is worth testing is not logic — there is none — but **wiring**:
 * that each route reaches the service method it claims to, with the path
 * parameters in the right order. Wiring `approve` to `reject`, or passing the
 * qualification id where the supplier id belongs, is a real defect that
 * typechecks perfectly: both parameters are strings.
 *
 * The tests below record what each handler forwarded and assert the exact call.
 */

type Call = { method: string; args: unknown[] };

function recorder(methods: string[], calls: Call[]) {
  const target: Record<string, unknown> = {};
  for (const method of methods) {
    target[method] = (...args: unknown[]) => {
      calls.push({ method, args });
      return Promise.resolve({ recorded: method });
    };
  }
  return target;
}

function harness() {
  const calls: Call[] = [];
  const readOwn = jest.fn<Promise<OwnPerformance>, [string]>();

  const controller = new SupplierController(
    recorder(
      ['register', 'get', 'search', 'listQualifiedFor'],
      calls,
    ) as unknown as SupplierService,
    recorder(
      ['submit', 'approve', 'reject', 'reviewQueue'],
      calls,
    ) as unknown as QualificationService,
    recorder(['suspend', 'reinstate'], calls) as unknown as SuspensionService,
    { readOwn } as unknown as PerformanceReadService,
  );

  return { controller, calls, readOwn };
}

describe('profile routes', () => {
  it('forwards registration with the body alone — the organization is the token', async () => {
    const { controller, calls } = harness();
    const dto = { displayName: 'A workshop', capabilities: ['WORKSHOP_SERVICE' as const] };

    await controller.register(dto);

    expect(calls).toEqual([{ method: 'register', args: [dto] }]);
  });

  it('forwards a read with the supplier id', async () => {
    const { controller, calls } = harness();

    await controller.get('SUP_1');

    expect(calls).toEqual([{ method: 'get', args: ['SUP_1'] }]);
  });
});

describe('directory routes', () => {
  it('forwards a search to the directory query', async () => {
    const { controller, calls } = harness();

    await controller.search({ limit: 25 });

    expect(calls).toEqual([{ method: 'search', args: [{ limit: 25 }] }]);
  });

  it('forwards ListQualifiedFor to its own query, not to search', async () => {
    // Two different queries with two different filters. Routing one to the
    // other would silently return suppliers who merely *claim* a capability.
    const { controller, calls } = harness();

    await controller.listQualifiedFor({ capability: 'WORKSHOP_SERVICE', limit: 25 });

    expect(calls).toEqual([
      { method: 'listQualifiedFor', args: [{ capability: 'WORKSHOP_SERVICE', limit: 25 }] },
    ]);
  });

  it('forwards the review queue to the qualification service', async () => {
    const { controller, calls } = harness();

    await controller.reviewQueue({ state: 'SUBMITTED', limit: 25 });

    expect(calls).toEqual([{ method: 'reviewQueue', args: [{ state: 'SUBMITTED', limit: 25 }] }]);
  });
});

describe('qualification routes', () => {
  it('forwards a submission with the supplier id first', async () => {
    const { controller, calls } = harness();
    const dto = { capability: 'WORKSHOP_SERVICE' as const, evidence: [] };

    await controller.submitQualification('SUP_1', dto);

    expect(calls).toEqual([{ method: 'submit', args: ['SUP_1', dto] }]);
  });

  it('forwards an approval with the supplier id, then the qualification id', async () => {
    // Both are strings, so swapping them typechecks. This is the assertion that
    // catches it.
    const { controller, calls } = harness();

    await controller.approveQualification('SUP_1', 'QLF_9', { note: 'Checked' });

    expect(calls).toEqual([{ method: 'approve', args: ['SUP_1', 'QLF_9', { note: 'Checked' }] }]);
  });

  it('forwards a rejection to reject, never to approve', async () => {
    const { controller, calls } = harness();
    const dto = { reason: 'The submission named no evidence' };

    await controller.rejectQualification('SUP_1', 'QLF_9', dto);

    expect(calls).toEqual([{ method: 'reject', args: ['SUP_1', 'QLF_9', dto] }]);
  });
});

describe('suspension routes', () => {
  it('forwards a suspension to suspend', async () => {
    const { controller, calls } = harness();
    const dto = { reason: 'Two undelivered orders in one week', latestSuspensionId: null };

    await controller.suspend('SUP_1', dto);

    expect(calls).toEqual([{ method: 'suspend', args: ['SUP_1', dto] }]);
  });

  it('forwards a reinstatement to reinstate, never to suspend', async () => {
    // The two are opposites, and both name a suspension episode.
    const { controller, calls } = harness();
    const dto = { reason: 'The orders were delivered late, not never', suspensionId: 'SSP_1' };

    await controller.reinstate('SUP_1', dto);

    expect(calls).toEqual([{ method: 'reinstate', args: ['SUP_1', dto] }]);
  });
});

describe('the controller holds no logic', () => {
  it('returns whatever the service returned, untouched', async () => {
    const { controller } = harness();

    expect(await controller.get('SUP_1')).toEqual({ recorded: 'get' });
    expect(await controller.search({ limit: 25 })).toEqual({ recorded: 'search' });
  });
});

describe('private performance projection', () => {
  const subject = { supplierId: 'SUP_OWNER', organizationId: SUPPLIER_ORG };
  const evidence = {
    formulaVersionId: 'private-formula',
    formulaVersion: 3,
    windowStart: new Date('2026-01-01T04:30:00+03:30'),
    windowEnd: new Date('2026-02-01T04:30:00+03:30'),
    calculatedAt: new Date('2026-02-01T04:30:01+03:30'),
    eligibleSampleCount: 2,
    coverageBp: 7500,
    sourceEventIds: ['private-source'],
    provenance: {
      kind: 'PRIVATE_REPLAY' as const,
      organizationId: SUPPLIER_ORG,
      performanceEventIds: ['private-event'],
      concludedOutcomeEventIds: ['private-outcome'],
    },
  };
  const components = [
    {
      component: 'QUALITY' as const,
      configuredWeightBp: 2500,
      effectiveWeightBp: null,
      componentScoreCentis: null,
      sampleCount: 0,
    },
    {
      component: 'ON_TIME' as const,
      configuredWeightBp: 7500,
      effectiveWeightBp: 10000,
      componentScoreCentis: 5000,
      sampleCount: 2,
    },
  ];

  it('exposes only the counts and thresholds from an unavailable replay with sources', async () => {
    const { controller, readOwn } = harness();
    readOwn.mockResolvedValue({
      ...evidence,
      status: 'UNAVAILABLE',
      reason: 'INSUFFICIENT_COVERAGE',
      minSampleCount: 2,
      minCoverageBp: 7501,
    });
    await expect(
      asOwner(() => controller.getPerformance(subject.supplierId)),
    ).resolves.toStrictEqual({
      ...subject,
      status: 'UNAVAILABLE',
      reason: 'INSUFFICIENT_COVERAGE',
      eligibleSampleCount: 2,
      minSampleCount: 2,
      coverageBp: 7500,
      minCoverageBp: 7501,
    });
    expect(readOwn).toHaveBeenCalledWith(subject.supplierId);
  });

  it.each([
    { provenance: { ...evidence.provenance, organizationId: OTHER_ORG } },
    { minSampleCount: 2 },
    { minSampleCount: 0 },
    { eligibleSampleCount: 0 },
    { eligibleSampleCount: -1 },
    { minCoverageBp: 10001 },
    { coverageBp: 4999.5 },
  ])('refuses foreign or inconsistent shortfalls without disclosing them %#', async (patch) => {
    const { controller, readOwn } = harness();
    readOwn.mockResolvedValue({
      ...evidence,
      status: 'UNAVAILABLE',
      reason: 'INSUFFICIENT_DATA',
      minSampleCount: 3,
      minCoverageBp: 7500,
      ...patch,
    });
    await expect(
      asOwner(() => controller.getPerformance(subject.supplierId)),
    ).rejects.toMatchObject({
      code: 'INTERNAL_ERROR',
      message: 'Invalid supplier performance summary',
    });
  });

  it('preserves configured rows and nulls, strips private fields and emits UTC', async () => {
    const { controller, readOwn } = harness();
    readOwn.mockResolvedValue({
      ...evidence,
      status: 'MEASURED',
      score: '50.00',
      components: components.map((row) => ({ ...row, sourceEventIds: ['private'] })),
    });
    await expect(
      asOwner(() => controller.getPerformance(subject.supplierId)),
    ).resolves.toStrictEqual({
      ...subject,
      status: 'MEASURED',
      score: '50.00',
      formulaVersion: 3,
      windowStart: '2026-01-01T01:00:00.000Z',
      windowEnd: '2026-02-01T01:00:00.000Z',
      calculatedAt: '2026-02-01T01:00:01.000Z',
      eligibleSampleCount: 2,
      coverageBp: 7500,
      components,
    });
  });

  it.each(['100.01', '0.0', '50', '-1.00', '1.000'])(
    'fails closed on malformed score %s',
    async (score) => {
      const { controller, readOwn } = harness();
      readOwn.mockResolvedValue({ ...evidence, status: 'MEASURED', score, components });
      await expect(asOwner(() => controller.getPerformance(subject.supplierId))).rejects.toThrow(
        'Invalid supplier performance summary',
      );
    },
  );

  const [absent, sampled] = components;
  it.each([
    { eligibleSampleCount: 0 },
    { coverageBp: 0 },
    { coverageBp: 0, components: [{ ...absent, configuredWeightBp: 10000 }] },
    // The effective weight matches the claimed coverage, but only 7500 bp were sampled.
    { coverageBp: 10000, components: [absent, { ...sampled, effectiveWeightBp: 7500 }] },
    { components: [{ ...absent, component: sampled.component }, sampled] },
    { components: [{ ...absent, configuredWeightBp: 2499 }, sampled] },
    { components: [{ ...absent, componentScoreCentis: 0 }, sampled] },
    { components: [{ ...absent, effectiveWeightBp: 0 }, sampled] },
    { components: [absent, { ...sampled, sampleCount: 3 }] },
    { components: [absent, { ...sampled, componentScoreCentis: null }] },
    { components: [absent, { ...sampled, effectiveWeightBp: null }] },
    { components: [absent, { ...sampled, effectiveWeightBp: 9999 }] },
    { windowStart: evidence.windowEnd },
    { windowStart: evidence.calculatedAt },
    { calculatedAt: evidence.windowStart },
    { windowEnd: new Date(NaN) },
    { provenance: { ...evidence.provenance, organizationId: OTHER_ORG } },
  ])('refuses inconsistent measured evidence %# without disclosing it', async (patch) => {
    const { controller, readOwn } = harness();
    readOwn.mockResolvedValue({
      ...evidence,
      status: 'MEASURED',
      score: '50.00',
      components,
      ...patch,
    });
    await expect(
      asOwner(() => controller.getPerformance(subject.supplierId)),
    ).rejects.toMatchObject({
      code: 'INTERNAL_ERROR',
      message: 'Invalid supplier performance summary',
    });
  });
});
