import { runWithContext, type RequestContext } from '@rasta/nest-common';
import type { EventPublisher } from '../events/publisher';
import type { PrismaService } from '../prisma/prisma.service';
import { CatalogueService } from './catalogue.service';
import { listOwnOffersQuerySchema, ownOffersPageSchema, type OwnOffersPage } from './dto';

function offer(n: number, organizationId = 'ORG_A', status = 'DRAFT') {
  return {
    organizationId,
    id: 'OFR_' + String(n).padStart(4, '0'),
    productId: 'PRD_' + n,
    product: { id: 'PRD_' + n, status: 'ACTIVE', name: 'فیلتر روغن ' + n, sku: 'OIL-' + n },
    unitPriceMinor: 9007199254740993n,
    currency: 'IRR',
    availableQuantity: 3,
    leadTimeDays: 2,
    minimumQuantity: 1,
    version: 1,
    updatedAt: new Date('2026-10-20T12:00:00.001Z'),
    status,
  };
}

function fixture(count: number) {
  const fields = { minimumQuantity: Symbol('minimumQuantity') };
  const rows = Array.from({ length: count }, (_, i) => offer(i + 1));
  rows.push(offer(102, 'ORG_B'));
  const findMany = jest.fn(
    ({
      where,
      orderBy,
      take,
    }: {
      where: {
        organizationId: string;
        productId?: string;
        status?: string;
        availableQuantity?: { lt: symbol };
        id?: { lte: string };
      };
      orderBy: { id: string };
      take: number;
    }) => {
      expect(orderBy).toEqual({ id: 'desc' });
      return rows
        .filter(
          (r) =>
            r.organizationId === where.organizationId &&
            (!where.productId || r.productId === where.productId) &&
            (!where.status || r.status === where.status) &&
            (!where.availableQuantity ||
              (where.availableQuantity.lt === fields.minimumQuantity &&
                r.availableQuantity < r.minimumQuantity)) &&
            (!where.id || r.id <= where.id.lte),
        )
        .sort((a, b) => b.id.localeCompare(a.id))
        .slice(0, take);
    },
  );
  const service = new CatalogueService(
    { client: { offer: { findMany, fields } } } as unknown as PrismaService,
    {} as EventPublisher,
    { isEligible: async () => false },
  );
  function list(
    query: unknown,
    organizationId = 'ORG_A',
    roles = ['SUPPLIER'],
  ): Promise<OwnOffersPage> {
    return runWithContext(
      {
        correlationId: 'COR_1',
        requestId: 'REQ_1',
        organizationId,
        userId: 'USR_SELLER',
        roles,
        organizationIds: ['ORG_A', 'ORG_B'],
        authType: 'USER',
        startedAt: 0,
      } as RequestContext,
      () => service.listOwnOffers(listOwnOffersQuerySchema.parse(query)),
    );
  }
  return { rows, findMany, list };
}

describe('supplier offer pages', () => {
  it('pages only this seller’s exact product across statuses despite identical names', async () => {
    const { rows, list } = fixture(0);
    const first = offer(4);
    const { productId, product } = first;
    const second = { ...offer(1, 'ORG_A', 'PUBLISHED'), productId, product };
    const sibling = offer(3);
    sibling.product.name = product.name;
    const foreign = { ...offer(5, 'ORG_B'), productId, product };
    rows.push(first, second, sibling, foreign);
    const query = { productId, limit: 1 };
    await expect(list(query)).resolves.toMatchObject({
      items: [{ id: first.id }],
      products: [product],
      nextCursor: first.id,
    });
    await expect(list({ ...query, cursor: first.id })).resolves.toMatchObject({
      items: [{ id: second.id }],
      products: [product],
      nextCursor: null,
    });
    for (const { id: cursor } of [sibling, foreign]) {
      await expect(list({ ...query, cursor })).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    }
  });

  it('rejects a mismatched product even in the cursor or lookahead', async () => {
    const { findMany, list } = fixture(0);
    const { productId } = offer(2);
    findMany.mockReturnValueOnce([offer(2), offer(1)]);
    await expect(list({ productId, limit: 1 })).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    findMany.mockReturnValueOnce([offer(1)]);
    await expect(list({ productId, cursor: offer(1).id })).rejects.toMatchObject({
      code: 'VALIDATION_FAILED',
    });
  });

  it('compares each published offer with its own minimum before paging and checking cursors', async () => {
    const { rows, list } = fixture(0);
    const zero = { ...offer(2, 'ORG_A', 'PUBLISHED'), availableQuantity: 0 };
    const low = { ...offer(1, 'ORG_A', 'PUBLISHED'), minimumQuantity: 4 };
    const excluded = [
      { ...offer(6, 'ORG_B', 'PUBLISHED'), availableQuantity: 0 },
      { ...offer(5), availableQuantity: 0 },
      { ...offer(4, 'ORG_A', 'PUBLISHED'), minimumQuantity: 3 },
      offer(3, 'ORG_A', 'PUBLISHED'),
    ];
    rows.push(zero, low, ...excluded);
    const query = { status: 'LOW_STOCK', limit: 1 };
    await expect(list(query)).resolves.toMatchObject({
      items: [{ id: zero.id, availableQuantity: 0, status: 'PUBLISHED' }],
      nextCursor: zero.id,
    });
    await expect(list({ ...query, cursor: zero.id })).resolves.toMatchObject({
      items: [{ id: low.id }],
      nextCursor: null,
    });
    for (const { id } of excluded) {
      await expect(list({ ...query, cursor: id })).rejects.toMatchObject({
        code: 'VALIDATION_FAILED',
      });
    }
    zero.availableQuantity = zero.minimumQuantity;
    await expect(list({ ...query, cursor: zero.id })).rejects.toMatchObject({
      code: 'VALIDATION_FAILED',
    });
    await expect(list(query)).resolves.toMatchObject({ items: [{ id: low.id }], nextCursor: null });
  });

  it('scopes exact offer ID and literal product search together including anchor and lookahead', async () => {
    const { findMany, list } = fixture(2);
    await list({ q: '  A%_\\B  ', status: 'DRAFT', cursor: offer(2).id, limit: '1' });
    const match = { contains: 'A\\%\\_\\\\B', mode: 'insensitive' };
    expect(findMany).toHaveBeenCalledWith({
      where: {
        organizationId: 'ORG_A',
        status: 'DRAFT',
        product: { status: 'ACTIVE' },
        OR: [{ id: 'A%_\\B' }, { product: { OR: [{ name: match }, { sku: match }] } }],
        id: { lte: offer(2).id },
      },
      include: { product: { select: { id: true, status: true, name: true, sku: true } } },
      orderBy: { id: 'desc' },
      take: 3,
    });
  });

  it('only projects the visible seller products across filtered pages', async () => {
    const { rows, list } = fixture(2);
    rows.push(offer(3, 'ORG_A', 'WITHDRAWN'));
    const query = { q: 'فیلتر روغن', status: 'DRAFT', limit: '1' };
    const first = ownOffersPageSchema.parse(await list(query));
    expect(first.products).toEqual([offer(2).product]);
    expect(first.items[0]?.productId).toBe(offer(2).product.id);
    expect(first.items[0]).not.toHaveProperty('product');
    const last = await list({ ...query, cursor: first.nextCursor });
    expect(last.products).toEqual([offer(1).product]);
    expect(last.items[0]?.productId).toBe(offer(1).product.id);
    expect(last.nextCursor).toBeNull();
  });

  it('keeps historical offers but never discloses archived names or SKUs', async () => {
    const { rows, list } = fixture(1);
    rows[0]!.product.status = 'ARCHIVED';
    const page = await list({});
    expect(page.items[0]?.id).toBe(offer(1).id);
    expect(page.products).toBeUndefined();
    expect(JSON.stringify(page)).not.toMatch(/فیلتر|OIL-/);
    // Even an inconsistent search result must not confirm an archived match.
    await expect(list({ q: 'OIL-1' })).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
  });

  it('rejects a catalogue entry unrelated to the offer', async () => {
    const { rows, list } = fixture(1);
    rows[0]!.product.id = 'PRD_OTHER';
    await expect(list({})).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
  });

  it.each(['DRAFT', 'PUBLISHED', 'SUSPENDED', 'WITHDRAWN'])(
    'paginates only the active seller’s %s offers across mixed inventory',
    async (status) => {
      const { rows, list, findMany } = fixture(0);
      const otherStatus = status === 'SUSPENDED' ? 'PUBLISHED' : 'SUSPENDED';
      rows.push(
        offer(9, 'ORG_A', otherStatus),
        offer(8, 'ORG_A', status),
        offer(7, 'ORG_B', status),
        offer(6, 'ORG_A', status === 'DRAFT' ? 'PUBLISHED' : 'DRAFT'),
        offer(5, 'ORG_A', status),
        offer(4, 'ORG_B', status),
        offer(3, 'ORG_A', status),
        offer(2, 'ORG_A', otherStatus),
        offer(1, 'ORG_A', status),
        offer(0, 'ORG_B', status),
      );
      const query = { status, q: 'oil-', limit: '2' };
      const first = ownOffersPageSchema.parse(await list(query));
      expect(first.items.map((row) => row.id)).toEqual([offer(8).id, offer(5).id]);
      expect(first.nextCursor).toBe(offer(5).id);
      const last = await list({ ...query, cursor: first.nextCursor });
      expect(last.items.map((row) => row.id)).toEqual([offer(3).id, offer(1).id]);
      expect(last.nextCursor).toBeNull();
      const match = { contains: query.q, mode: 'insensitive' };
      for (const [{ where }] of findMany.mock.calls) {
        expect(where).toMatchObject({
          organizationId: 'ORG_A',
          status,
          product: { status: 'ACTIVE' },
          OR: [{ id: query.q }, { product: { OR: [{ name: match }, { sku: match }] } }],
        });
      }
      expect((await list({})).items).toHaveLength(7);
      for (const cursor of [offer(7).id, offer(6).id]) {
        await expect(list({ ...query, cursor })).rejects.toMatchObject({
          status: 400,
          code: 'VALIDATION_FAILED',
        });
      }
    },
  );

  it('rejects a lookahead outside the requested status', async () => {
    const { list, findMany } = fixture(0);
    findMany.mockReturnValueOnce([offer(2), offer(1, 'ORG_A', 'PUBLISHED')]);
    await expect(list({ status: 'DRAFT', limit: '1' })).rejects.toMatchObject({ status: 500 });
  });

  it('reads restored units up to the storage limit in the seller organization only', async () => {
    const { rows, list } = fixture(2);
    rows[0]!.availableQuantity = 10_000_001;
    rows[1]!.availableQuantity = 2_147_483_647;
    const { items } = ownOffersPageSchema.parse(await list({}));
    expect(items.map((item) => item.availableQuantity)).toEqual([2_147_483_647, 10_000_001]);
  });

  it.each([-1, 1.5, 2_147_483_648])(
    'rejects invalid persisted quantity %p',
    async (availableQuantity) => {
      const { rows, list } = fixture(1);
      rows[0]!.availableQuantity = availableQuantity;
      expect(ownOffersPageSchema.safeParse(await list({})).success).toBe(false);
    },
  );

  it('reaches offer 101 exactly once despite a newer insert between reads', async () => {
    const { rows, list, findMany } = fixture(101);
    const first = ownOffersPageSchema.parse(await list({}));
    expect(first.items).toHaveLength(100);
    expect(first.nextCursor).toBe(offer(2).id);
    expect(first.items[0]?.unitPriceMinor).toBe('9007199254740993');
    rows.push(offer(103));
    const last = await list({ cursor: first.nextCursor });
    expect(last.nextCursor).toBeNull();
    expect([...first.items, ...last.items].map((row) => row.id)).toEqual(
      Array.from({ length: 101 }, (_, i) => offer(101 - i).id),
    );
    expect(findMany.mock.calls.map(([args]) => args.take)).toEqual([101, 102]);
  });

  it('ends a full final page without an empty continuation', async () => {
    const { list } = fixture(4);
    const first = await list({ limit: '2' });
    expect(first.nextCursor).toBe(offer(3).id);
    const last = await list({ limit: '2', cursor: first.nextCursor });
    expect(last.items.map((row) => row.id)).toEqual([offer(2).id, offer(1).id]);
    expect(last.nextCursor).toBeNull();
  });

  it('uses the last visible offer as the next anchor on a middle page', async () => {
    const { list } = fixture(5);
    const page = await list({ cursor: offer(4).id, limit: '2' });
    expect(page.items.map((row) => row.id)).toEqual([offer(3).id, offer(2).id]);
    expect(page.nextCursor).toBe(offer(2).id);
  });

  it.each([
    { fault: 'repeated anchor', cursor: offer(4).id, ids: [4, 4, 3] },
    { fault: 'row above anchor', cursor: offer(4).id, ids: [4, 5, 3] },
    { fault: 'duplicate visible rows', ids: [3, 3] },
    { fault: 'reversed visible rows', ids: [2, 3] },
    { fault: 'duplicate lookahead', ids: [3, 2, 2] },
    { fault: 'reversed lookahead', cursor: offer(5).id, ids: [5, 4, 2, 3] },
    { fault: 'excess first page', ids: [4, 3, 2, 1] },
    { fault: 'excess continuation', cursor: offer(5).id, ids: [5, 4, 3, 2, 1] },
  ])('rejects the entire seller page for $fault', async ({ cursor, ids }) => {
    const { list, findMany } = fixture(5);
    findMany.mockReturnValueOnce(ids.map((id) => offer(id)));
    await expect(list({ cursor, limit: '2' })).rejects.toMatchObject({
      code: 'INTERNAL_ERROR',
      message: 'Invalid seller offer page',
    });
  });

  it('rejects missing and foreign anchors identically after switching organizations', async () => {
    const { list } = fixture(3);
    const b = await list({}, 'ORG_B');
    expect(b.items.map((row) => row.id)).toEqual([offer(102).id]);
    for (const cursor of [b.items[0]?.id, offer(999).id]) {
      await expect(list({ cursor })).rejects.toMatchObject({
        code: 'VALIDATION_FAILED',
        status: 400,
        message: 'Invalid offer cursor',
      });
    }
  });

  it('rejects a matching cursor ID owned by another membership as an invalid anchor', async () => {
    const { list, findMany } = fixture(2);
    const anchor = offer(3, 'ORG_B');
    findMany.mockReturnValueOnce([anchor, offer(2), offer(1)]);
    await expect(list({ cursor: anchor.id, limit: '1' })).rejects.toMatchObject({
      code: 'VALIDATION_FAILED',
      message: 'Invalid offer cursor',
    });
  });

  it.each([
    { position: 'first', rows: [offer(2, 'ORG_B')] },
    { position: 'mixed', rows: [offer(2), offer(1, 'ORG_B')] },
    { position: 'lookahead', rows: [offer(3), offer(2), offer(1, 'ORG_B')] },
    { position: 'after cursor', cursor: offer(3).id, rows: [offer(3), offer(2, 'ORG_B')] },
    {
      position: 'lookahead after cursor',
      cursor: offer(4).id,
      rows: [offer(4), offer(3), offer(2), offer(1, 'ORG_B')],
    },
  ])('rejects the entire page for a foreign draft ($position)', async ({ rows, cursor }) => {
    const { list, findMany } = fixture(3);
    findMany.mockReturnValueOnce(rows);
    await expect(list({ cursor, limit: '2' })).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
  });

  it('vetoes auditors before listing', async () => {
    const { list, findMany } = fixture(1);
    await expect(list({}, 'ORG_A', ['SUPPLIER', 'AUDITOR'])).rejects.toMatchObject({ status: 403 });
    expect(findMany).not.toHaveBeenCalled();
  });

  it.each([
    { status: ['DRAFT', 'PUBLISHED'] },
    { status: 'UNKNOWN' },
    { status: '' },
    { q: '   ' },
    { q: ['one', 'two'] },
    { q: 'AB\u202eCD' },
    { q: 'AB\u0000CD' },
    { q: 'x'.repeat(201) },
    { limit: '0' },
    { limit: '101' },
    { limit: '1.2' },
    { productId: ['PRD_1', 'PRD_2'] },
    { productId: '' },
    { productId: 'PRD_%' },
    { productId: 'x'.repeat(65) },
    { cursor: ['a', 'b'] },
    { cursor: 'a/b' },
    { cursor: 'x'.repeat(65) },
    { organizationId: 'ORG_B' },
  ])('refuses invalid pagination or a tenant override (case %#)', (query) => {
    expect(listOwnOffersQuerySchema.safeParse(query).success).toBe(false);
  });
});
