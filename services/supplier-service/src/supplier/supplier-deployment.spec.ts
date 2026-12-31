import { QualificationService } from './qualification.service';
import { SupplierService } from './supplier.service';
import { SuspensionService } from './suspension.service';
import {
  asOperatorOf,
  asOwner,
  asService,
  FakeEvents,
  FakePrisma,
  FakeRepository,
  OTHER_ORG,
  SUPPLIER_ORG,
} from './service-fakes';

const profile = (...modules: string[]): string => JSON.stringify({ provinceId: 'نمونه', modules });
const seller = 'ORG-SELLER';
const instant = new Date('2026-01-01T00:00:00Z');

function harness(raw?: string) {
  const prisma = new FakePrisma();
  const events = new FakeEvents(prisma);
  const transaction = jest.spyOn(prisma, 'transaction');
  const enqueue = jest.spyOn(events, 'enqueue');
  const read = jest.fn().mockResolvedValue(false);
  const repository = Object.assign(new FakeRepository(), {
    isEligibleForOrder: read,
    findRegistration: read,
    listForReview: read,
    findStandingOf: jest.fn().mockResolvedValue({
      asOf: instant,
      row: null,
      goodsSupplyApprovedAt: instant,
    }),
    databaseInstant: jest.fn().mockResolvedValue(instant),
    listStandingSnapshot: jest.fn().mockResolvedValue([]),
  });
  const find = jest.spyOn(repository, 'findSupplier');
  const search = jest.spyOn(repository, 'searchDirectory');
  const deps = [
    prisma.asPrismaService(),
    repository.asRepository(),
    events.asEventPublisher(),
    { RASTA_PROVINCE_PROFILE: raw },
  ] as const;
  const suppliers = new SupplierService(...deps);
  return {
    suppliers,
    read,
    repository,
    qualifications: new QualificationService(...deps),
    suspensions: new SuspensionService(...deps),
    eligibility: () => asService('marketplace-service', () => suppliers.orderEligibility(), seller),
    expectNoEffects(): void {
      for (const effect of [
        transaction,
        enqueue,
        read,
        find,
        search,
        repository.findStandingOf,
        repository.databaseInstant,
        repository.listStandingSnapshot,
      ]) {
        expect(effect).not.toHaveBeenCalled();
      }
      expect(repository.suppliers).toEqual([]);
      expect(prisma.committed).toEqual([]);
    },
  };
}

describe('supplier deployment selection', () => {
  it.each([
    undefined,
    '',
    '{',
    'null',
    '{"modules":["parts"]}',
    '{"provinceId":"a\\u200fb","modules":["parts"]}',
    '{"provinceId":"a","modules":["procurement"],"extra":true}',
    '{"provinceId":"a b","modules":["parts"]}',
    '{"provinceId":"a","modules":"parts"}',
    '{"provinceId":"a","modules":["procurement"],"mod\\u0075les" : ["parts","procurement","rfq"]}',
    '{"\\u006dodules":["procurement"],"provinceId":"a","modules":["parts","procurement","rfq"]}',
    '{"modules":["parts","procurement","rfq"],"\\u006dodules":["procurement"],"provinceId":"a"}',
    '{"modules":["parts","procurement","rfq"],"modules":["parts","procurement","rfq"],"provinceId":"a"}',
    '{"provinceId":"a","modules":["parts","procurement","rfq"],"provinceId":"a"}',
    '{"province\\u0049d":"a","provinceId":"b","modules":["parts","procurement","rfq"]}',
    '{"provinceId":"a\\ud800","modules":["parts","procurement","rfq"]}',
    '{"provinceId":"\\udfff","modules":["parts","procurement","rfq"]}',
    profile(),
    profile('insurance'),
    profile('parts', 'unknown'),
    profile('procurement', 'procurement'),
    profile('parts', 'rfq'),
    profile('procurement', 'rfq', 'construction'),
    profile('procurement', 'rfq', 'rfq'),
    profile('parts', 'return-shipments'),
    profile('procurement', 'inventory', 'return-shipments'),
  ])('refuses every supplier entry point before storage for profile %p', async (raw) => {
    const { suppliers, qualifications, suspensions, eligibility, expectNoEffects } = harness(raw);
    const denied = (operation: Promise<unknown>) =>
      expect(operation).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await denied(eligibility());
    await asOwner(async () => {
      await denied(suppliers.register({ displayName: 'Sample', capabilities: ['GOODS_SUPPLY'] }));
      await denied(suppliers.lookupRegistration({ correlationId: '01ARZ3NDEKTSV4RRFFQ69G5FAV' }));
      await denied(suppliers.get('SUP_1'));
      await denied(qualifications.submit('SUP_1', { capability: 'GOODS_SUPPLY', evidence: [] }));
      await denied(
        qualifications.lookupSubmission('SUP_1', {
          correlationId: 'c73ae54c-10b4-4f4e-9fd0-790728f0e2d9',
        }),
      );
    });
    await asOperatorOf(OTHER_ORG, async () => {
      await denied(suppliers.search({ limit: 5 }));
      await denied(suppliers.listQualifiedFor({ capability: 'GOODS_SUPPLY', limit: 5 }));
      await denied(qualifications.reviewQueue({ state: 'SUBMITTED', limit: 5 }));
      await denied(
        qualifications.lookupDecision('SUP_1', 'QLF_1', {
          supplierOrganizationId: SUPPLIER_ORG,
          correlationId: '01ARZ3NDEKTSV4RRFFQ69G5FAV',
        }),
      );
      await denied(qualifications.approve('SUP_1', 'QLF_1', {}));
      await denied(qualifications.reject('SUP_1', 'QLF_1', { reason: 'Sample' }));
      await denied(suspensions.suspend('SUP_1', { reason: 'Sample', latestSuspensionId: null }));
      await denied(suspensions.reinstate('SUP_1', { reason: 'Sample', suspensionId: 'SUS_1' }));
      await denied(
        suspensions.lookupSuspension('SUP_1', {
          command: 'SUSPEND',
          supplierOrganizationId: SUPPLIER_ORG,
          correlationId: '01ARZ3NDEKTSV4RRFFQ69G5FAV',
        }),
      );
    });
    await denied(asService('procurement-service', () => suppliers.standingOf(seller)));
    await denied(asService('construction-service', () => suppliers.standingSnapshot({ limit: 5 })));
    expectNoEffects();
  });

  it.each([
    profile('parts'),
    profile('procurement'),
    profile('parts', 'procurement'),
    profile('parts', 'inventory', 'return-shipments'),
  ])('refuses procurement standing before storage without RFQ in %s', async (raw) => {
    const { suppliers, expectNoEffects } = harness(raw);
    await expect(
      asService('procurement-service', () => suppliers.standingOf(seller)),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expectNoEffects();
  });

  describe.each([
    profile('parts'),
    profile('procurement'),
    profile('parts', 'procurement'),
    profile('procurement', 'rfq'),
    profile('parts', 'procurement', 'rfq'),
  ])('construction excluded in %s', (raw) => {
    it('refuses single standing before storage', async () => {
      const { suppliers, expectNoEffects } = harness(raw);
      await expect(
        asService('construction-service', () => suppliers.standingOf(seller)),
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expectNoEffects();
    });

    it('refuses snapshots before database time or paging', async () => {
      const { suppliers, expectNoEffects } = harness(raw);
      await expect(
        asService('construction-service', () => suppliers.standingSnapshot({ limit: 5 })),
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expectNoEffects();
    });
  });

  it.each([profile('procurement', 'rfq'), profile('parts', 'procurement', 'rfq')])(
    'allows only platform-wide procurement to read one RFQ supplier in %s',
    async (raw) => {
      const { suppliers, repository, expectNoEffects } = harness(raw);
      const one = () => suppliers.standingOf(seller);
      const denied = { code: 'FORBIDDEN' };
      await expect(asService('procurement-service', one, OTHER_ORG)).rejects.toMatchObject(denied);
      await expect(asService('marketplace-service', one, seller)).rejects.toMatchObject(denied);
      await expect(
        asService('procurement-service', () => suppliers.standingSnapshot({ limit: 5 })),
      ).rejects.toMatchObject(denied);
      expectNoEffects();
      await expect(asService('procurement-service', one)).resolves.toEqual({
        organizationId: seller,
        contractingApprovedAt: null,
        suspensions: [],
        goodsSupplyApprovedAt: instant.toISOString(),
        asOf: instant.toISOString(),
      });
      expect(repository.findStandingOf).toHaveBeenCalledTimes(1);
      expect(repository.findStandingOf).toHaveBeenCalledWith(seller);
      expect(repository.databaseInstant).not.toHaveBeenCalled();
      expect(repository.listStandingSnapshot).not.toHaveBeenCalled();
    },
  );

  it.each([
    profile('parts'),
    '{"mod\\u0075les":["parts"],"province\\u0049d":"نمونه:\\ud83d\\ude80"}',
    profile('parts', 'procurement', 'rfq', 'inventory', 'return-shipments'),
  ])('uses only the signed seller in %s', async (raw) => {
    const { suppliers, eligibility, read, expectNoEffects } = harness(raw);
    const orderRead = () => suppliers.orderEligibility();
    await expect(asService('marketplace-service', orderRead)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await expect(asService('procurement-service', orderRead, seller)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expectNoEffects();
    await expect(eligibility()).resolves.toEqual({ organizationId: seller, eligible: false });
    expect(read).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledWith(seller);
  });

  it.each([profile('procurement'), profile('procurement', 'rfq')])(
    'allows registration and directory but refuses order reads for %s',
    async (raw) => {
      const { suppliers, eligibility, expectNoEffects } = harness(raw);
      await expect(eligibility()).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expectNoEffects();
      const supplier = await asOwner(() =>
        suppliers.register({ displayName: 'Sample', capabilities: ['GOODS_SUPPLY'] }),
      );
      const page = await asOperatorOf(OTHER_ORG, () => suppliers.search({ limit: 5 }));
      expect(page.items).toMatchObject([{ id: supplier.id }]);
    },
  );
});
