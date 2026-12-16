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
} from './service-fakes';

const profile = (...modules: string[]): string => JSON.stringify({ provinceId: 'نمونه', modules });
const seller = 'ORG-SELLER';

function harness(raw?: string) {
  const prisma = new FakePrisma();
  const events = new FakeEvents(prisma);
  const transaction = jest.spyOn(prisma, 'transaction');
  const enqueue = jest.spyOn(events, 'enqueue');
  const read = jest.fn().mockResolvedValue(false);
  const repository = Object.assign(new FakeRepository(), {
    isEligibleForOrder: read,
    listForReview: read,
    findStandingOf: read,
    databaseInstant: read,
    listStandingSnapshot: read,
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
    qualifications: new QualificationService(...deps),
    suspensions: new SuspensionService(...deps),
    eligibility: () => asService('marketplace-service', () => suppliers.orderEligibility(), seller),
    expectNoEffects(): void {
      for (const effect of [transaction, enqueue, read, find, search]) {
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
    profile(),
    profile('insurance'),
    profile('parts', 'unknown'),
    profile('procurement', 'procurement'),
    profile('parts', 'rfq'),
    profile('parts', 'return-shipments'),
    profile('procurement', 'inventory', 'return-shipments'),
  ])('refuses every supplier entry point before storage for profile %p', async (raw) => {
    const { suppliers, qualifications, suspensions, eligibility, expectNoEffects } = harness(raw);
    const denied = (operation: Promise<unknown>) =>
      expect(operation).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await denied(eligibility());
    await asOwner(async () => {
      await denied(suppliers.register({ displayName: 'Sample', capabilities: ['GOODS_SUPPLY'] }));
      await denied(suppliers.get('SUP_1'));
      await denied(qualifications.submit('SUP_1', { capability: 'GOODS_SUPPLY', evidence: [] }));
    });
    await asOperatorOf(OTHER_ORG, async () => {
      await denied(suppliers.search({ limit: 5 }));
      await denied(suppliers.listQualifiedFor({ capability: 'GOODS_SUPPLY', limit: 5 }));
      await denied(qualifications.reviewQueue({ state: 'SUBMITTED', limit: 5 }));
      await denied(qualifications.approve('SUP_1', 'QLF_1', {}));
      await denied(qualifications.reject('SUP_1', 'QLF_1', { reason: 'Sample' }));
      await denied(suspensions.suspend('SUP_1', { reason: 'Sample', latestSuspensionId: null }));
      await denied(suspensions.reinstate('SUP_1', { reason: 'Sample', suspensionId: 'SUS_1' }));
    });
    await denied(asService('procurement-service', () => suppliers.standingOf(seller)));
    await denied(asService('construction-service', () => suppliers.standingSnapshot({ limit: 5 })));
    expectNoEffects();
  });

  it('uses only the signed seller for a valid combined deployment', async () => {
    const { suppliers, eligibility, read, expectNoEffects } = harness(
      profile('parts', 'procurement', 'rfq', 'inventory', 'return-shipments'),
    );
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
