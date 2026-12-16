import { runWithContext, type RequestContext } from '@rasta/nest-common';
import type { EventPublisher } from '../events/publisher';
import type { PrismaService } from '../prisma/prisma.service';
import { CatalogueService } from './catalogue.service';
import { searchProductsQuerySchema } from './dto';

function catalogue() {
  const groupBy = jest.fn();
  const findMany = jest.fn();
  const tx = {
    offer: { groupBy, fields: { minimumQuantity: 'minimumQuantity' } },
    product: { findMany },
  };
  const $transaction = jest.fn((read: (client: typeof tx) => Promise<unknown>) => read(tx));
  const prisma = { client: { $transaction } } as unknown as PrismaService;
  const service = new CatalogueService(prisma, {} as EventPublisher);
  const search = (sort?: string, roles = ['PROCUREMENT_USER']) =>
    runWithContext(
      {
        correlationId: 'COR_1',
        requestId: 'REQ_1',
        organizationId: 'ORG_BUYER',
        userId: 'USR_BUY',
        roles,
        organizationIds: [],
        authType: 'USER',
        startedAt: 0,
      } as RequestContext,
      () =>
        service.searchProducts(
          searchProductsQuerySchema.parse({
            sort,
            q: 'واشر',
            category: 'PARTS',
            limit: '2',
          }),
        ),
    );
  return { search, groupBy, findMany, $transaction };
}

describe('catalogue ranking', () => {
  it.each([
    { sort: undefined, key: { unitPriceMinor: 'asc' } },
    { sort: 'PRICE_DESC', key: { unitPriceMinor: 'desc' } },
    { sort: 'LEAD_TIME_ASC', key: { leadTimeDays: 'asc' } },
  ])(
    'limits matching published groups by $key and restores rank after loading',
    async ({ sort, key }) => {
      const { search, groupBy, findMany, $transaction } = catalogue();
      groupBy.mockResolvedValue([{ productId: 'PRD_3' }, { productId: 'PRD_1' }]);
      const firstPrice = sort === 'PRICE_DESC' ? 9007199254740997n : 9007199254740995n;
      findMany.mockResolvedValue([
        { id: 'PRD_1', offers: [{ unitPriceMinor: 9007199254740996n, leadTimeDays: 2 }] },
        { id: 'PRD_3', offers: [{ unitPriceMinor: firstPrice, leadTimeDays: 1 }] },
      ]);

      const { items } = await search(sort);
      expect($transaction).toHaveBeenCalledWith(expect.any(Function), {
        isolationLevel: 'RepeatableRead',
      });
      expect(groupBy).toHaveBeenCalledTimes(1);
      expect(groupBy).toHaveBeenCalledWith({
        by: ['productId'],
        where: {
          status: 'PUBLISHED',
          minimumQuantity: { gte: 1, lte: 1_000_000 },
          availableQuantity: { gte: 'minimumQuantity' },
          product: {
            status: 'ACTIVE',
            category: 'PARTS',
            searchText: { contains: 'واشر', mode: 'insensitive' },
          },
        },
        orderBy: [{ _min: key }, { productId: 'asc' }],
        take: 2,
      });
      expect(findMany).toHaveBeenCalledWith({
        where: { status: 'ACTIVE', id: { in: ['PRD_3', 'PRD_1'] } },
        include: { offers: { where: { status: 'PUBLISHED' }, orderBy: [key, { id: 'asc' }] } },
      });
      expect(items.map(({ id }) => id)).toEqual(['PRD_3', 'PRD_1']);
      expect(items[0].offers?.[0].unitPriceMinor).toBe(firstPrice.toString());
    },
  );

  it('fills only spare slots by ID and retains unavailable offers after exact-stock offers', async () => {
    const { search, groupBy, findMany } = catalogue();
    groupBy.mockResolvedValueOnce([{ productId: 'B' }]).mockResolvedValueOnce([{ productId: 'A' }]);
    const empty = { minimumQuantity: 1, availableQuantity: 0, unitPriceMinor: 1n };
    const short = { minimumQuantity: 3, availableQuantity: 2, unitPriceMinor: 2n };
    const exact = { minimumQuantity: 3, availableQuantity: 3, unitPriceMinor: 9007199254740995n };
    const overCap = {
      minimumQuantity: 1_000_001,
      availableQuantity: 1_000_001,
      unitPriceMinor: 3n,
    };
    findMany.mockResolvedValue([
      { id: 'A', offers: [empty] },
      { id: 'B', offers: [empty, short, overCap, exact] },
    ]);
    const { items } = await search();
    expect(groupBy).toHaveBeenNthCalledWith(2, {
      by: ['productId'],
      where: {
        status: 'PUBLISHED',
        product: {
          status: 'ACTIVE',
          category: 'PARTS',
          searchText: { contains: 'واشر', mode: 'insensitive' },
        },
        productId: { notIn: ['B'] },
      },
      orderBy: { productId: 'asc' },
      take: 1,
    });
    expect(items.map(({ id }) => id)).toEqual(['B', 'A']);
    expect(items[0].offers?.map((o) => o.unitPriceMinor)).toEqual([
      '9007199254740995',
      '1',
      '2',
      '3',
    ]);
    expect(items[1].offers?.[0].availableQuantity).toBe(0);
  });

  it('still returns comparisons when no product has sufficient stock', async () => {
    const { search, groupBy, findMany } = catalogue();
    groupBy.mockResolvedValueOnce([]).mockResolvedValueOnce([{ productId: 'A' }]);
    findMany.mockResolvedValue([
      { id: 'A', offers: [{ minimumQuantity: 2, availableQuantity: 1, unitPriceMinor: 2n }] },
    ]);
    expect((await search('PRICE_DESC')).items).toMatchObject([
      { id: 'A', offers: [{ unitPriceMinor: '2' }] },
    ]);
  });

  it('skips the detail read for an empty page', async () => {
    const { search, groupBy, findMany } = catalogue();
    groupBy.mockResolvedValue([]);
    await expect(search()).resolves.toEqual({ items: [] });
    expect(findMany).not.toHaveBeenCalled();
  });

  it('denies auditors before ranking offers', async () => {
    const { search, $transaction } = catalogue();
    await expect(search(undefined, ['AUDITOR'])).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect($transaction).not.toHaveBeenCalled();
  });
});
