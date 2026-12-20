import { createTenantGuardExtension } from '@rasta/nest-common';
import { asActor } from '../../test/helpers';
import { Prisma } from '../generated/prisma';
import { TENANT_SCOPED_MODELS } from '../prisma/prisma.service';
import { AssetRepository } from './asset.repository';

const scope = createTenantGuardExtension({
  scalarFkFamily: 'asset',
  scopedModels: TENANT_SCOPED_MODELS,
  datamodel: Prisma.dmmf.datamodel,
}).query.$allModels.$allOperations;
const actor = { organizationId: 'org-a' };
const assetId = 'AST_sample';
const occurredAt = new Date('2026-01-02T00:00:00Z');
const sharedProducers = ['asset-service', 'document-service'];

function fixture(modules: string[] = ['parts', 'procurement', 'rfq']) {
  const findFirst = jest.fn().mockResolvedValue(null);
  const findMany = jest.fn().mockResolvedValue([]);
  const scoped =
    (operation: 'findFirst' | 'findMany', query: jest.Mock) => (args: Record<string, unknown>) =>
      scope({ model: 'AssetTimelineEntry', operation, args, query });
  const assetTimelineEntry = {
    findFirst: scoped('findFirst', findFirst),
    findMany: scoped('findMany', findMany),
  };
  const env = jest.replaceProperty(process, 'env', {
    ...process.env,
    RASTA_PROVINCE_PROFILE: JSON.stringify({ provinceId: 'example', modules }),
  });
  try {
    const repo = new AssetRepository({ client: { assetTimelineEntry } } as never);
    return { repo, findFirst, findMany };
  } finally {
    env.restore();
  }
}

describe('provincial timeline read scope', () => {
  it('applies the same visibility, organization and requested filters to anchor and lookahead', async () => {
    const { repo, findFirst, findMany } = fixture();
    const from = '2026-01-01T00:00:00Z';
    const to = '2026-02-01T00:00:00Z';
    const cursor = 'event-2';
    findFirst.mockResolvedValue({ occurredAt });
    findMany.mockResolvedValue([{ id: 'event-1' }, { id: 'late-arrival' }]);
    const page = await asActor(actor, () =>
      repo.listTimeline(assetId, { from, to, category: 'DOCUMENT', cursor, limit: 1 }),
    );
    const filters = {
      ...actor,
      assetId,
      sourceService: { in: [...sharedProducers, 'marketplace-service'] },
      category: 'DOCUMENT',
      occurredAt: { gte: new Date(from), lte: new Date(to) },
      AND: [
        {
          category: { not: 'INSURANCE' },
          eventName: { not: { startsWith: 'INSURANCE\\_' } },
          OR: [
            { category: { not: 'DOCUMENT' } },
            {
              sourceService: 'asset-service',
              eventName: 'ASSET_DOCUMENT_ATTACHED',
              detail: { path: ['claimId'], equals: Prisma.DbNull },
              OR: [
                ['OWNERSHIP_TITLE', 'OTHER'],
                ['REGISTRATION_CARD', 'OTHER'],
                ['TECHNICAL_INSPECTION', 'INSPECTION_REPORT'],
                ['PURCHASE_INVOICE', 'OTHER'],
                ['MANUAL', 'OTHER'],
                ['PHOTO', 'DAMAGE_PHOTO'],
                ['OTHER', 'OTHER'],
              ].map(([kind, documentClass]) => ({
                AND: [
                  { detail: { path: ['kind'], equals: kind } },
                  { detail: { path: ['documentClass'], equals: documentClass } },
                ],
              })),
            },
          ],
        },
      ],
    };
    expect(findFirst).toHaveBeenCalledWith({
      where: { ...filters, id: cursor },
      select: { occurredAt: true },
    });
    expect(findMany).toHaveBeenCalledWith({
      where: {
        ...filters,
        OR: [{ occurredAt: { lt: occurredAt } }, { occurredAt, id: { lt: cursor } }],
      },
      orderBy: [{ occurredAt: 'desc' }, { id: 'desc' }],
      take: 2,
    });
    expect(page).toStrictEqual({
      items: [{ id: 'event-1' }],
      nextCursor: 'event-1',
      hasMore: true,
    });
  });

  it('stops without a page query when the scoped anchor is absent', async () => {
    const { repo, findMany } = fixture();
    expect(
      await asActor(actor, () => repo.listTimeline(assetId, { cursor: 'hidden', limit: 1 })),
    ).toStrictEqual({ items: [], nextCursor: null, hasMore: false });
    expect(findMany).not.toHaveBeenCalled();
  });

  it('fills the first ten slots from local history without exposing a disabled tail', async () => {
    const { repo, findMany } = fixture(['insurance', 'procurement', 'rfq']);
    const local = Array.from({ length: 10 }, (_, index) => ({
      id: `local-${index}`,
      sourceService: 'asset-service',
    }));
    const history = [
      { id: 'assignment', sourceService: 'fleet-service', detail: { driverId: 'sample-driver' } },
      { id: 'repair', sourceService: 'maintenance-service' },
      ...local,
      { id: 'order', sourceService: 'marketplace-service' },
    ];
    findMany.mockImplementation(
      ({ where, take }: { where: { sourceService?: { in: string[] } }; take: number }) =>
        history
          .filter(
            (row) => !where.sourceService || where.sourceService.in.includes(row.sourceService),
          )
          .slice(0, take),
    );
    const page = await asActor(actor, () => repo.listTimeline(assetId, { limit: 10 }));
    expect(page).toStrictEqual({ items: local, nextCursor: null, hasMore: false });
  });

  it.each([
    { modules: ['insurance'], producers: sharedProducers },
    { modules: ['insurance', 'parts'], producers: [...sharedProducers, 'marketplace-service'] },
    { modules: ['insurance', 'procurement', 'rfq'], producers: sharedProducers },
  ])('still scopes both reads by producer with $modules', async ({ modules, producers }) => {
    const { repo, findFirst, findMany } = fixture(modules);
    const cursor = 'sample-policy';
    findFirst.mockResolvedValue({ occurredAt });
    await asActor(actor, () => repo.listTimeline(assetId, { cursor, limit: 10 }));
    const where = { assetId, ...actor, sourceService: { in: producers } };
    expect(findFirst).toHaveBeenCalledWith({
      where: { ...where, id: cursor },
      select: { occurredAt: true },
    });
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          ...where,
          OR: [{ occurredAt: { lt: occurredAt } }, { occurredAt, id: { lt: cursor } }],
        },
        take: 11,
      }),
    );
  });
});
