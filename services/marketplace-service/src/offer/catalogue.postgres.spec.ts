import { asActor, cleanup, id, newPrisma, tenants, wire } from '../../test/helpers';
import { listOwnOffersQuerySchema, ownOffersPageSchema, type OwnOffersPage } from './dto';

// This directory also runs in the unit project. Only opt in with an isolated integration database.
const postgresTest = process.env.TEST_MARKETPLACE_POSTGRES === '1' ? it : it.skip;

postgresTest(
  'selects one seller offer by full ID and pages literal product matches in PostgreSQL',
  async () => {
    const prisma = newPrisma();
    const { supplier, other } = tenants();
    try {
      await prisma.onModuleInit();
      const { catalogue } = wire(prisma);
      const seller = { organizationId: supplier, roles: ['SUPPLIER'] };
      const createProduct = (sku: string) =>
        asActor(seller, () =>
          catalogue.createProduct({
            sku,
            name: 'فیلتر روغن',
            category: 'PARTS',
            kind: 'GOOD',
            unit: 'عدد',
          }),
        );
      const product = await createProduct(id('OIL'));
      const publish = (organizationId: string, availableQuantity: number, productId = product.id) =>
        asActor({ ...seller, organizationId }, () =>
          catalogue.createOffer({
            productId,
            unitPriceMinor: '250000',
            currency: 'IRR',
            availableQuantity,
            leadTimeDays: 3,
            minimumQuantity: 3,
            publish: true,
          }),
        );
      const low = await publish(supplier, 2);
      const full = await publish(supplier, 3);
      const foreign = await publish(other, 1);
      const read = async (
        q: string,
        filters: { status?: string; cursor?: string } = {},
      ): Promise<OwnOffersPage> =>
        ownOffersPageSchema.parse(
          await asActor(seller, () =>
            catalogue.listOwnOffers(listOwnOffersQuerySchema.parse({ q, ...filters, limit: 1 })),
          ),
        );

      const lowStock = { status: 'LOW_STOCK' };
      await expect(read('  ' + low.id + '  ', lowStock)).resolves.toMatchObject({
        items: [low],
        products: [{ id: product.id }],
        nextCursor: null,
      });
      await expect(read(full.id)).resolves.toMatchObject({ items: [full], nextCursor: null });
      const empty = { items: [], nextCursor: null };
      for (const q of [low.id.slice(0, -1), low.id.toLowerCase(), foreign.id, '%']) {
        await expect(read(q)).resolves.toEqual(empty);
      }
      await expect(read(full.id, lowStock)).resolves.toEqual(empty);
      await expect(read(low.id, { status: 'DRAFT' })).resolves.toEqual(empty);
      for (const cursor of [full.id, foreign.id]) {
        await expect(read(low.id, { cursor })).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
      }

      const [first, last] = low.id > full.id ? ([low, full] as const) : ([full, low] as const);
      for (const q of ['روغن', 'oil_']) {
        await expect(read(q)).resolves.toMatchObject({ items: [first], nextCursor: first.id });
        await expect(read(q, { cursor: first.id })).resolves.toMatchObject({
          items: [last],
          nextCursor: null,
        });
        await expect(read(q, lowStock)).resolves.toMatchObject({ items: [low], nextCursor: null });
      }

      const published = await publish(supplier, 3);
      const otherProduct = await createProduct(id('FILTER'));
      const differentSku = await publish(supplier, 3, otherProduct.id);
      for (const offer of [first, last, foreign, differentSku]) {
        await asActor({ ...seller, organizationId: offer.supplierOrganizationId }, () =>
          catalogue.updateOffer(offer.id, { status: 'SUSPENDED' }),
        );
      }
      const suspended = { status: 'SUSPENDED' };
      const sku = product.sku.toLowerCase();
      await expect(read(sku, suspended)).resolves.toMatchObject({
        items: [{ id: first.id, ...suspended, supplierOrganizationId: supplier }],
        products: [{ sku: product.sku }],
        nextCursor: first.id,
      });
      await expect(read(sku, { ...suspended, cursor: first.id })).resolves.toMatchObject({
        items: [{ id: last.id, ...suspended, supplierOrganizationId: supplier }],
        nextCursor: null,
      });
      await expect(read(sku + '-other', suspended)).resolves.toEqual(empty);
      for (const cursor of [foreign.id, published.id, differentSku.id]) {
        await expect(read(sku, { ...suspended, cursor })).rejects.toMatchObject({
          code: 'VALIDATION_FAILED',
        });
      }
    } finally {
      try {
        await cleanup(prisma, [supplier, other]);
      } finally {
        await prisma.stop();
      }
    }
  },
);
