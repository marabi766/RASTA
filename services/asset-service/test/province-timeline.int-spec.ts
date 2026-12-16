import { AssetRepository } from '../src/asset/asset.repository';
import { AssetService } from '../src/asset/asset.service';
import type { Prisma, TimelineCategory } from '../src/generated/prisma';
import type { PrismaService } from '../src/prisma/prisma.service';
import { asActor, id, newPrisma, tenants } from './helpers';

describe('provincial asset timeline pagination', () => {
  const { a, b } = tenants();
  const owner = { organizationId: a };
  const assetId = id('AST');
  const empty = { items: [], nextCursor: null, hasMore: false };
  let prisma: PrismaService;
  let restricted: AssetRepository;
  let assets: AssetService;

  function repository(insurance: boolean): AssetRepository {
    const modules = ['parts', 'procurement', 'rfq'];
    if (insurance) modules.push('insurance');
    const profile = jest.replaceProperty(
      process.env,
      'RASTA_PROVINCE_PROFILE',
      JSON.stringify({ provinceId: 'example', modules }),
    );
    try {
      return new AssetRepository(prisma);
    } finally {
      profile.restore();
    }
  }

  function event(
    day: number,
    category: TimelineCategory,
    eventName: string,
    detail: Prisma.InputJsonObject = {},
  ): Prisma.AssetTimelineEntryCreateManyInput {
    return {
      id: id('EVT'),
      assetId,
      organizationId: a,
      category,
      eventName,
      detail,
      occurredAt: new Date(Date.UTC(2026, 0, day)),
      sourceService: 'asset-service',
      sourceEventId: id('SRC'),
      title: eventName,
    };
  }

  const policy = { ...event(20, 'INSURANCE', 'POLICY_CREATED'), amountMinor: 9007199254740993n };
  const inspection = event(10, 'INSPECTION', 'INSPECTION_RECORDED');
  const document = event(10, 'DOCUMENT', 'DOCUMENT_ATTACHED', { kind: 'OTHER' });
  // Force the timestamp tie and a late arrival whose id sorts above both anchors.
  inspection.id = 'B_' + assetId;
  document.id = 'A_' + assetId;
  const older = Array.from({ length: 9 }, (_, i) => ({
    ...event(9 - i, 'USAGE', 'USAGE_RECORDED'),
    id: 'Z_' + i + assetId,
  }));
  const hidden = [
    policy,
    event(19, 'COST', 'INSURANCE_CLAIM_PAID'),
    event(18, 'DOCUMENT', 'DOCUMENT_ATTACHED', { kind: 'INSURANCE_POLICY' }),
    event(17, 'DOCUMENT', 'DOCUMENT_REMOVED', { kind: 'OTHER', claimId: null }),
    event(16, 'DOCUMENT', 'DOCUMENT_ATTACHED', { kind: 'OTHER', claimId: id('CLM') }),
    event(15, 'DOCUMENT', 'DOCUMENT_ATTACHED'),
    event(14, 'DOCUMENT', 'DOCUMENT_ATTACHED', { kind: 1 }),
  ];
  const visible = [inspection, document, ...older];

  beforeAll(async () => {
    prisma = newPrisma();
    await prisma.onModuleInit();
    restricted = repository(false);
    assets = new AssetService(restricted);
    await asActor(owner, async () => {
      await prisma.client.asset.create({
        data: {
          id: assetId,
          organizationId: a,
          name: 'دستگاه آزمون',
          type: 'LOADER',
          createdBy: 'test',
          updatedBy: 'test',
        },
      });
      await prisma.client.assetTimelineEntry.createMany({
        data: [...hidden, ...visible, event(0, 'INSURANCE', 'POLICY_EXPIRED')],
      });
    });
  });

  afterAll(async () => {
    if (!prisma) return;
    try {
      await asActor(owner, async () => {
        await prisma.client.assetTimelineEntry.deleteMany({ where: { assetId } });
        await prisma.client.asset.deleteMany({ where: { id: assetId } });
      });
    } finally {
      await prisma.stop();
    }
  });

  it('walks tied and late events at limit one without revealing a hidden tail', async () => {
    await asActor(owner, async () => {
      let cursor: string | undefined;
      for (const [index, row] of visible.entries()) {
        const page = await assets.timeline(assetId, { limit: 1, cursor });
        expect(page.items.map((item) => item.id)).toEqual([row.id]);
        const more = index < visible.length - 1;
        expect(page.hasMore).toBe(more);
        expect(page.nextCursor).toBe(more ? row.id : null);
        cursor = page.nextCursor ?? undefined;
      }
    });
  });

  it('fills the dossier from the newest ten visible entries', async () => {
    const dossier = await asActor(owner, () => assets.dossier(assetId));
    expect(dossier.recentActivity.map((item) => item.id)).toEqual(
      visible.slice(0, 10).map((row) => row.id),
    );
  });

  it('ends a hidden-only range and refuses hidden or cross-tenant anchors', async () => {
    const from = '2026-01-11T00:00:00.000Z';
    expect(await asActor(owner, () => assets.timeline(assetId, { from, limit: 1 }))).toStrictEqual(
      empty,
    );
    expect(
      await asActor(owner, () => assets.timeline(assetId, { cursor: policy.id, limit: 1 })),
    ).toStrictEqual(empty);
    for (const cursor of [undefined, inspection.id]) {
      expect(
        await asActor({ organizationId: b }, () =>
          restricted.listTimeline(assetId, { cursor, limit: 1 }),
        ),
      ).toStrictEqual(empty);
    }
  });

  it('restores stored policy events and exact minor units on reactivation', async () => {
    const enabled = new AssetService(repository(true));
    const page = await asActor(owner, () => enabled.timeline(assetId, { limit: 1 }));
    expect(page.items).toMatchObject([
      { id: policy.id, amountMinor: policy.amountMinor.toString() },
    ]);
    expect(page.nextCursor).toBe(policy.id);
    expect(page.hasMore).toBe(true);
  });
});
