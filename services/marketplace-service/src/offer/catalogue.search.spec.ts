import { MAX_AMOUNT_MINOR } from '@rasta/contracts';
import { runWithContext, type RequestContext } from '@rasta/nest-common';
import type { EventPublisher } from '../events/publisher';
import type { PrismaService } from '../prisma/prisma.service';
import { CatalogueService } from './catalogue.service';
import { searchProductsQuerySchema } from './dto';

const activeProduct = { id: 'A', kind: 'GOOD', status: 'ACTIVE' };
const published = { productId: 'A', status: 'PUBLISHED' };

function catalogue(q = 'واشر') {
  const $queryRaw = jest.fn();
  const findMany = jest.fn();
  const tx = {
    $queryRaw,
    product: { findMany },
  };
  const $transaction = jest.fn((read: (client: typeof tx) => Promise<unknown>) => read(tx));
  const findOffers = jest.fn();
  const candidates = jest
    .fn()
    .mockResolvedValue(
      ['ORG_A', 'ORG_B', 'ORG_OTHER'].map((organizationId) => ({ organizationId })),
    );
  const isEligible = jest.fn().mockResolvedValue(true);
  const prisma = {
    client: { $queryRaw: candidates, $transaction, offer: { findMany: findOffers } },
  } as unknown as PrismaService;
  const service = new CatalogueService(prisma, {} as EventPublisher, { isEligible });
  const asBuyer = <T>(
    organizationId: string,
    read: () => T,
    roles = ['PROCUREMENT_USER'],
    userId = 'USR_BUY',
  ) =>
    runWithContext(
      {
        correlationId: 'COR_1',
        requestId: 'REQ_1',
        organizationId,
        userId,
        roles,
        organizationIds: [organizationId],
        authType: 'USER',
        startedAt: 0,
      } as RequestContext,
      read,
    );
  const page = (query: object, buyer = 'ORG_BUYER', userId?: string, roles?: string[]) =>
    asBuyer(
      buyer,
      () =>
        service.searchProducts(
          searchProductsQuerySchema.parse({
            q,
            category: 'PARTS',
            limit: '2',
            ...query,
          }),
        ),
      roles,
      userId,
    );
  const search = (sort?: string, roles?: string[], buyer?: string) =>
    page({ sort }, buyer, undefined, roles);
  const offersFor = (buyer: string, quantity?: number) =>
    asBuyer(buyer, () => service.offersFor('A', 'PRICE_ASC', quantity));
  return {
    candidates,
    isEligible,
    page,
    search,
    offersFor,
    findOffers,
    $queryRaw,
    findMany,
    $transaction,
  };
}

describe('catalogue ranking', () => {
  const listing = {
    ...published,
    product: activeProduct,
    organizationId: 'ORG_A',
    minimumQuantity: 1,
    availableQuantity: 2,
    unitPriceMinor: 5n,
  };

  it.each([
    { reason: 'wrong offer product', change: { productId: 'B' } },
    { reason: 'wrong joined product', change: { product: { ...activeProduct, id: 'B' } } },
    { reason: 'archived', change: { product: { ...activeProduct, status: 'ARCHIVED' } } },
    { reason: 'mixed kinds', change: { product: { ...activeProduct, kind: 'SERVICE' } } },
    { reason: 'missing product', change: { product: null } },
    { reason: 'draft', change: { status: 'DRAFT' } },
    { reason: 'withdrawn without stock', change: { status: 'WITHDRAWN', availableQuantity: 0 } },
  ])('rejects mixed comparisons before checking any supplier ($reason)', async ({ change }) => {
    const { offersFor, findOffers, isEligible } = catalogue();
    findOffers.mockResolvedValue([listing, { ...listing, organizationId: 'ORG_B', ...change }]);
    await expect(offersFor('ORG_BUYER')).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    expect(isEligible).not.toHaveBeenCalled();
  });

  it.each([
    { ...listing, product: null },
    { ...listing, product: { ...activeProduct, kind: 'UNKNOWN' } },
    { ...listing, productId: 'B', product: { ...activeProduct, id: 'B' } },
  ])('does not trust the first row as the requested product (case %#)', async (row) => {
    const { offersFor, findOffers, isEligible } = catalogue();
    findOffers.mockResolvedValue([row]);
    await expect(offersFor('ORG_BUYER')).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    expect(isEligible).not.toHaveBeenCalled();
  });

  it.each([
    { ...activeProduct, offers: [listing, { ...listing, status: 'DRAFT' }] },
    { ...activeProduct, offers: [{ ...listing, productId: 'B' }] },
    { ...activeProduct, status: 'ARCHIVED', offers: [listing] },
    { ...activeProduct, kind: 'UNKNOWN', offers: [listing] },
  ])('rejects inconsistent ranked comparisons before projection (case %#)', async (row) => {
    const { search, $queryRaw, findMany } = catalogue();
    $queryRaw.mockResolvedValue([{ productId: 'A' }]);
    findMany.mockResolvedValue([row]);
    await expect(search()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
  });

  it('binds the same literal substring for supplier discovery and product ranking', async () => {
    const { search, candidates, $queryRaw } = catalogue('B_12%\\A_\\');
    $queryRaw.mockResolvedValue([]);

    await search();

    for (const query of [candidates, $queryRaw]) {
      const { sql, values } = query.mock.calls[0][0];
      expect(sql).toContain('p.search_text ILIKE ?');
      expect(values).toContain('%B\\_12\\%\\\\A\\_\\\\%');
    }
  });

  it.each([
    { sort: undefined, key: { unitPriceMinor: 'asc' } },
    { sort: 'PRICE_DESC', key: { unitPriceMinor: 'desc' } },
    { sort: 'LEAD_TIME_ASC', key: { leadTimeDays: 'asc' } },
  ])(
    'limits matching published groups by $key and restores rank after loading',
    async ({ sort, key }) => {
      const { search, $queryRaw, findMany, $transaction } = catalogue();
      $queryRaw.mockResolvedValue([{ productId: 'PRD_3' }, { productId: 'PRD_1' }]);
      const firstPrice = sort === 'PRICE_DESC' ? 9007199254740997n : 9007199254740995n;
      findMany.mockResolvedValue([
        {
          ...activeProduct,
          id: 'PRD_1',
          offers: [
            {
              ...published,
              productId: 'PRD_1',
              unitPriceMinor: 9007199254740996n,
              leadTimeDays: 2,
            },
          ],
        },
        {
          ...activeProduct,
          id: 'PRD_3',
          offers: [
            { ...published, productId: 'PRD_3', unitPriceMinor: firstPrice, leadTimeDays: 1 },
          ],
        },
      ]);

      const { items } = await search(sort);
      expect($transaction).toHaveBeenCalledWith(expect.any(Function), {
        isolationLevel: 'RepeatableRead',
      });
      expect($queryRaw).toHaveBeenCalledTimes(1);

      const { sql, values } = $queryRaw.mock.calls[0][0];
      const statement = sql.replace(/\s+/g, ' ');
      expect(statement).toContain(
        "WHERE o.status = 'PUBLISHED' AND p.status = 'ACTIVE' AND p.category = ? AND p.search_text ILIKE ?",
      );
      const field = sort === 'LEAD_TIME_ASC' ? 'lead_time_days' : 'unit_price_minor';
      const direction = sort === 'PRICE_DESC' ? 'DESC' : 'ASC';
      expect(statement).toContain(
        `MIN(o.${field}) FILTER ( ` +
          "WHERE p.kind = 'GOOD' AND o.organization_id <> ? " +
          'AND o.minimum_quantity BETWEEN 1 AND ? ' +
          'AND o.available_quantity >= o.minimum_quantity ' +
          'AND o.unit_price_minor <= CAST(? AS BIGINT) / NULLIF(o.minimum_quantity, 0) ' +
          'AND o.organization_id = ANY(?::text[]) ' +
          ') AS "rankKey"',
      );
      expect(statement).toContain('GROUP BY o.product_id');
      expect(statement).toContain(
        `ORDER BY r."rankKey" ${direction} NULLS LAST, r."productId" ASC LIMIT ?`,
      );
      expect(values).toEqual([
        'ORG_BUYER',
        1_000_000,
        MAX_AMOUNT_MINOR,
        ['ORG_A', 'ORG_B', 'ORG_OTHER'],
        'PARTS',
        '%واشر%',
        3,
      ]);
      expect(findMany).toHaveBeenCalledWith({
        where: { status: 'ACTIVE', id: { in: ['PRD_3', 'PRD_1'] } },
        include: { offers: { where: { status: 'PUBLISHED' }, orderBy: [key, { id: 'asc' }] } },
      });
      expect(items.map(({ id }) => id)).toEqual(['PRD_3', 'PRD_1']);
      expect(items[0].offers?.[0].unitPriceMinor).toBe(firstPrice.toString());
    },
  );

  it.each([
    { kind: 'GOOD', buyer: 'ORG_A', expected: ['ORG_B', 'ORG_A'] },
    { kind: 'GOOD', buyer: 'ORG_B', expected: ['ORG_A', 'ORG_B'] },
    { kind: 'SERVICE', buyer: 'ORG_A', expected: ['ORG_A', 'ORG_B'] },
  ])(
    'keeps both sellers and prioritizes direct orders for $kind and $buyer',
    async ({ kind, buyer, expected }) => {
      const { search, offersFor, findOffers, $queryRaw, findMany } = catalogue();
      const stock = { ...published, minimumQuantity: 1, availableQuantity: 1 };
      const offers = [
        { ...stock, organizationId: 'ORG_A', unitPriceMinor: 1n },
        { ...stock, organizationId: 'ORG_B', unitPriceMinor: 2n },
      ];
      $queryRaw.mockResolvedValue([{ productId: 'A' }]);
      const product = { ...activeProduct, kind };
      findMany.mockResolvedValue([{ ...product, offers }]);
      findOffers.mockResolvedValue(offers.map((offer) => ({ ...offer, product })));
      const { items } = await search('PRICE_ASC', undefined, buyer);
      expect($queryRaw.mock.calls[0][0].values).toContain(buyer);
      expect(items[0].offers?.map((row) => row.supplierOrganizationId)).toEqual(expected);
      const detail = await offersFor(buyer);
      expect(findOffers).toHaveBeenCalledWith(
        expect.objectContaining({
          include: { product: { select: { id: true, status: true, kind: true } } },
        }),
      );
      expect(detail).toEqual(items[0].offers);
      expect(detail[0]).not.toHaveProperty('product');
    },
  );

  it('fills only spare slots by ID and retains unavailable offers after exact-stock offers', async () => {
    const { search, $queryRaw, findMany } = catalogue();
    $queryRaw.mockResolvedValueOnce([{ productId: 'B' }, { productId: 'A' }]);
    const empty = { minimumQuantity: 1, availableQuantity: 0, unitPriceMinor: 1n };
    const short = { minimumQuantity: 3, availableQuantity: 2, unitPriceMinor: 2n };
    const exact = { minimumQuantity: 3, availableQuantity: 3, unitPriceMinor: 9007199254740995n };
    const ceiling = { minimumQuantity: 1, availableQuantity: 1, unitPriceMinor: MAX_AMOUNT_MINOR };
    const overflow = {
      minimumQuantity: 2,
      availableQuantity: 2,
      unitPriceMinor: MAX_AMOUNT_MINOR / 2n + 1n,
    };
    const overCap = {
      minimumQuantity: 1_000_001,
      availableQuantity: 1_000_001,
      unitPriceMinor: 3n,
    };
    findMany.mockResolvedValue([
      { ...activeProduct, offers: [{ ...published, ...empty }] },
      {
        ...activeProduct,
        id: 'B',
        offers: [empty, short, overCap, exact, overflow, ceiling].map((offer) => ({
          ...published,
          productId: 'B',
          ...offer,
          organizationId: 'ORG_OTHER',
        })),
      },
    ]);
    const { items } = await search();
    expect(items.map(({ id }) => id)).toEqual(['B', 'A']);
    expect(items[0].offers?.map((o) => o.unitPriceMinor)).toEqual([
      '9007199254740995',
      String(ceiling.unitPriceMinor),
      '1',
      '2',
      '3',
      String(overflow.unitPriceMinor),
    ]);
    expect(items[1].offers?.[0].availableQuantity).toBe(0);
  });

  it('still returns comparisons when no product has sufficient stock', async () => {
    const { search, $queryRaw, findMany } = catalogue();
    $queryRaw.mockResolvedValueOnce([{ productId: 'A' }]);
    findMany.mockResolvedValue([
      {
        ...activeProduct,
        offers: [{ ...published, minimumQuantity: 2, availableQuantity: 1, unitPriceMinor: 2n }],
      },
    ]);
    expect((await search('PRICE_DESC')).items).toMatchObject([
      { id: 'A', offers: [{ unitPriceMinor: '2' }] },
    ]);
  });

  const ranked = (...ids: string[]) => ids.map((productId) => ({ productId }));
  const products = (...ids: string[]) =>
    ids.map((id) => ({ ...activeProduct, id, offers: [{ ...listing, productId: id }] }));

  it('uses the requested quantity in supplier discovery and ranking before the page limit', async () => {
    const { page, candidates, $queryRaw, findMany } = catalogue();
    $queryRaw.mockResolvedValue(ranked('A', 'B'));
    findMany.mockResolvedValue(products('A'));
    const first = await page({ quantity: '3', limit: '1' });
    expect(first.nextCursor).toMatch(/^A\./);
    const attainable =
      'o.minimum_quantity BETWEEN 1 AND ? AND o.available_quantity >= ? ' +
      'AND o.unit_price_minor <= CAST(? AS BIGINT) / NULLIF(?, 0)';
    const bounds = ['ORG_BUYER', 3, 3, MAX_AMOUNT_MINOR, 3];
    const discovery = candidates.mock.calls[0][0];
    expect(discovery.sql.replace(/\s+/g, ' ')).toContain(attainable);
    expect(discovery.values).toEqual(['PARTS', '%واشر%', ...bounds]);
    const ranking = $queryRaw.mock.calls[0][0];
    expect(ranking.sql.replace(/\s+/g, ' ')).toContain(
      "MIN(o.unit_price_minor) FILTER ( WHERE p.kind = 'GOOD' AND o.organization_id <> ? AND " +
        attainable +
        ' AND o.organization_id = ANY(?::text[]) )',
    );
    expect(ranking.values).toEqual([
      ...bounds,
      ['ORG_A', 'ORG_B', 'ORG_OTHER'],
      'PARTS',
      '%واشر%',
      2,
    ]);
  });

  it('qualifies the same exact-stock offer on search and detail at the requested amount ceiling', async () => {
    const { page, offersFor, findOffers, isEligible, $queryRaw, findMany } = catalogue();
    const ceiling = MAX_AMOUNT_MINOR / 3n;
    const offers = [
      { ...listing, id: 'short' },
      { ...listing, id: 'bulk', availableQuantity: 4, minimumQuantity: 4, unitPriceMinor: 6n },
      {
        ...listing,
        id: 'exact',
        organizationId: 'ORG_B',
        availableQuantity: 3,
        unitPriceMinor: ceiling,
      },
      { ...listing, id: 'over', availableQuantity: 3, unitPriceMinor: ceiling + 1n },
    ];
    $queryRaw.mockResolvedValue(ranked('A'));
    findMany.mockResolvedValue([{ ...activeProduct, offers }]);
    findOffers.mockResolvedValue(offers);
    const { items } = await page({ quantity: '3', limit: '1' });
    expect(items[0].offers).toMatchObject([
      { id: 'exact', supplierQualification: 'QUALIFIED', unitPriceMinor: String(ceiling) },
      { id: 'short', supplierQualification: 'UNAVAILABLE' },
      { id: 'bulk', supplierQualification: 'UNAVAILABLE' },
      { id: 'over', supplierQualification: 'UNAVAILABLE' },
    ]);
    isEligible.mockClear();
    expect(await offersFor('ORG_BUYER', 3)).toEqual(items[0].offers);
    expect(isEligible.mock.calls).toEqual([['ORG_B']]);
    expect((await offersFor('ORG_BUYER'))[0]).toMatchObject({
      id: 'short',
      supplierQualification: 'QUALIFIED',
    });
  });

  it('binds continuation to the parsed quantity before any new supplier or database read', async () => {
    const { page, candidates, $queryRaw, findMany } = catalogue();
    $queryRaw.mockResolvedValue(ranked('A', 'B'));
    findMany.mockResolvedValueOnce(products('A')).mockResolvedValueOnce(products('B'));
    const { nextCursor: cursor } = await page({ quantity: '02', limit: '1' });
    expect(cursor).toMatch(/^A\./);
    for (const quantity of [undefined, '1', '3']) {
      await expect(page({ cursor, quantity })).rejects.toMatchObject({
        code: 'VALIDATION_FAILED',
        details: [{ path: 'cursor', message: 'cursor is not a row of this list' }],
      });
    }
    expect(candidates).toHaveBeenCalledTimes(1);
    expect($queryRaw).toHaveBeenCalledTimes(1);
    const last = await page({ cursor, quantity: 2 });
    expect(last.items.map(({ id }) => id)).toEqual(['B']);
    expect(last.nextCursor).toBeNull();
  });

  it.each(['PRICE_ASC', 'PRICE_DESC', 'LEAD_TIME_ASC'])(
    'seeks from the displayed row, keeping the anchor and lookahead out of details (%s)',
    async (sort) => {
      const { page, $queryRaw, findMany } = catalogue();
      $queryRaw
        .mockResolvedValueOnce(ranked('A', 'B', 'C'))
        .mockResolvedValueOnce(ranked('B', 'C', 'D'));
      findMany.mockResolvedValueOnce(products('A', 'B')).mockResolvedValueOnce(products('D', 'C'));

      const { nextCursor: cursor } = await page({ sort });
      expect(cursor).toMatch(/^B\.[a-f0-9]{64}$/);
      const last = await page({ sort, cursor, q: ' واشر ' });
      expect(last.items.map(({ id }) => id)).toEqual(['C', 'D']);
      expect(last.nextCursor).toBeNull();
      const { sql, values } = $queryRaw.mock.calls[1][0];
      expect(sql).toContain('JOIN ranked a ON a."productId" = ?');
      expect(sql).toContain(`r."rankKey" ${sort === 'PRICE_DESC' ? '<' : '>'} a."rankKey"`);
      expect(sql).toContain('r."rankKey" IS NULL AND a."rankKey" IS NOT NULL');
      expect(sql).toContain('r."rankKey" IS NOT DISTINCT FROM a."rankKey"');
      expect(sql).toContain('r."productId" >= a."productId"');
      expect(values.slice(-2)).toEqual(['B', 4]);
      expect(findMany.mock.calls.map(([args]) => args.where.id.in)).toEqual([
        ['A', 'B'],
        ['C', 'D'],
      ]);
    },
  );

  it('refuses a different search, buyer, actor or anchor without disclosing the cursor', async () => {
    const { page, candidates, $queryRaw, findMany } = catalogue();
    $queryRaw.mockResolvedValueOnce(ranked('A', 'B', 'C')).mockResolvedValueOnce([]);
    findMany.mockResolvedValueOnce(products('A', 'B'));
    const { nextCursor: cursor } = await page({});
    if (!cursor) throw new Error('Expected continuation');
    const refusal = {
      code: 'VALIDATION_FAILED',
      details: [{ path: 'cursor', message: 'cursor is not a row of this list' }],
    };
    for (const change of [
      { q: 'واش' },
      { category: undefined },
      { sort: 'PRICE_DESC' },
      { quantity: 1 },
      { cursor: cursor.replace(/^B/, 'A') },
      { cursor: cursor.slice(0, -1) + (cursor.endsWith('0') ? '1' : '0') },
    ]) {
      await expect(page({ cursor, ...change })).rejects.toMatchObject(refusal);
    }
    await expect(page({ cursor }, 'ORG_OTHER')).rejects.toMatchObject(refusal);
    await expect(page({ cursor }, 'ORG_BUYER', 'USR_OTHER')).rejects.toMatchObject(refusal);
    expect(candidates).toHaveBeenCalledTimes(1);
    // A real cursor whose anchor disappeared from the filtered catalogue.
    await expect(page({ cursor, sort: 'PRICE_ASC' })).rejects.toMatchObject(refusal);
    expect($queryRaw).toHaveBeenCalledTimes(2);
    expect(findMany).toHaveBeenCalledTimes(1);
  });

  it('skips the detail read for an empty page', async () => {
    const { search, $queryRaw, findMany } = catalogue();
    $queryRaw.mockResolvedValue([]);
    await expect(search()).resolves.toEqual({ items: [], nextCursor: null });
    expect(findMany).not.toHaveBeenCalled();
  });

  it('checks all candidates before ranking, keeping suspended, expired and unknown comparisons', async () => {
    const { candidates, isEligible, search, offersFor, findOffers, $queryRaw, findMany } =
      catalogue();
    const sellers = ['SUSPENDED', 'EXPIRED', 'UNKNOWN', 'ELIGIBLE'];
    const offers = [...sellers, 'NEW'].map((organizationId, index) => ({
      ...published,
      organizationId,
      minimumQuantity: 1,
      availableQuantity: 1,
      unitPriceMinor: BigInt(index + 1),
      leadTimeDays: index,
    }));
    candidates.mockResolvedValue(sellers.map((organizationId) => ({ organizationId })));
    isEligible.mockImplementation(async (id: string) => {
      if (id === 'UNKNOWN') throw new Error('unavailable');
      return id === 'ELIGIBLE';
    });
    $queryRaw.mockResolvedValue([{ productId: 'A' }]);
    findMany.mockResolvedValue([{ ...activeProduct, offers }]);
    findOffers.mockResolvedValue(offers.map((offer) => ({ ...offer, product: activeProduct })));

    const { items } = await search('LEAD_TIME_ASC');
    const discovery = candidates.mock.calls[0][0];
    expect(discovery.sql).toContain('SELECT DISTINCT o.organization_id');
    expect(discovery.sql).toContain("o.status = 'PUBLISHED'");
    expect(discovery.sql).not.toContain('LIMIT');
    expect(discovery.values).toEqual(['PARTS', '%واشر%', 'ORG_BUYER', 1_000_000, MAX_AMOUNT_MINOR]);
    expect(isEligible.mock.calls).toEqual(sellers.map((id) => [id]));
    expect($queryRaw.mock.calls[0][0].values).toContainEqual(['ELIGIBLE']);
    const expected = ['ELIGIBLE', 'SUSPENDED', 'EXPIRED', 'UNKNOWN', 'NEW'].map((id) => ({
      supplierOrganizationId: id,
      supplierQualification: id === 'ELIGIBLE' ? 'QUALIFIED' : 'UNAVAILABLE',
    }));
    expect(items[0].offers).toMatchObject(expected);
    expect(await offersFor('ORG_BUYER')).toMatchObject(expected);
  });

  it('rechecks standing on each search and preserves comparisons after approval lapses', async () => {
    const { candidates, isEligible, search, $queryRaw, findMany } = catalogue();
    const seller = { organizationId: 'ORG_A' };
    candidates.mockResolvedValue([seller, seller]);
    isEligible.mockResolvedValueOnce(true).mockResolvedValue(false);
    $queryRaw.mockResolvedValue([{ productId: 'A' }]);
    findMany.mockResolvedValue([
      {
        ...activeProduct,
        offers: [
          { ...published, ...seller, minimumQuantity: 1, availableQuantity: 1, unitPriceMinor: 5n },
        ],
      },
    ]);
    expect((await search()).items[0].offers?.[0].supplierQualification).toBe('QUALIFIED');
    expect((await search()).items[0].offers?.[0].supplierQualification).toBe('UNAVAILABLE');
    expect(isEligible).toHaveBeenCalledTimes(2);
    expect($queryRaw.mock.calls[1][0].values).toContainEqual([]);
  });

  it('denies auditors before ranking offers', async () => {
    const { search, $transaction, candidates, isEligible } = catalogue();
    await expect(search(undefined, ['AUDITOR'])).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(candidates).not.toHaveBeenCalled();
    expect(isEligible).not.toHaveBeenCalled();
    expect($transaction).not.toHaveBeenCalled();
  });
});
