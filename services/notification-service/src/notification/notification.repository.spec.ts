import { parseProvinceProfile } from '@rasta/config';
import type { PrismaService } from '../prisma/prisma.service';
import { rulesForProfile } from '../rules/rules';
import { NotificationRepository } from './notification.repository';

describe('provincial notification claims', () => {
  it.each([
    { modules: ['parts'], keys: ['inspection.expiring'] },
    { modules: ['parts', 'insurance'], keys: ['insurance.expiring', 'inspection.expiring'] },
    { modules: [], keys: [] },
  ])('limits both candidate sets before leasing rows for $modules', async ({ modules, keys }) => {
    const query = jest.fn().mockResolvedValue([]);
    const prisma = { client: { $queryRaw: query } } as unknown as PrismaService;
    const rules = modules.length
      ? rulesForProfile(parseProvinceProfile({ provinceId: 'example', modules }))
      : new Map();
    const repository = new NotificationRepository(prisma, rules);
    await repository.claimPending('resolution', 1, 60);
    await repository.claimSendable('email', 1, 60);

    expect(query).toHaveBeenCalledTimes(2);
    const candidates = query.mock.calls.map(([sql, boundKeys]) => {
      expect(boundKeys).toEqual(keys);
      const [beforeLimit] = (sql as TemplateStringsArray).join('?').split('LIMIT');
      expect(beforeLimit).toContain('"rule_key" = ANY(?::text[])');
      return beforeLimit;
    });
    expect(candidates[0]).toContain('"status" = \'PENDING\'');
    expect(candidates[1]).toContain("\"status\" IN ('QUEUED', 'SENDING')");
    expect(candidates[1]).toContain('"i"."id" = "notification_delivery"."intent_id"');
    expect(candidates[1]).toContain(
      '"i"."organization_id" = "notification_delivery"."organization_id"',
    );
  });
});
