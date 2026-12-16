import { Prisma } from '../generated/prisma';
import type { ExtendedPrismaClient } from '../prisma/prisma.service';
import type { PrismaService } from '../prisma/prisma.service';
import { WalletRepository } from './wallet.repository';

describe('WalletRepository.isHoldFunded', () => {
  const asked = (rows: unknown[]) =>
    new WalletRepository({ client: {} } as unknown as PrismaService).isHoldFunded(
      { $queryRaw: async () => rows } as unknown as ExtendedPrismaClient,
      'HLD_1',
    );

  it('is funded only on an explicit yes', async () => {
    await expect(asked([{ funded: true }])).resolves.toBe(true);
    for (const rows of [[], [{ funded: false }], [{ funded: null }], [{ funded: 'true' }], [{}]]) {
      await expect(asked(rows)).resolves.toBe(false);
    }
  });
});

describe('WalletRepository.lock', () => {
  async function lock(organizationId?: string): Promise<Prisma.Sql> {
    const query = jest.fn(async (strings: TemplateStringsArray, ...values: Prisma.Sql[]) => {
      return Prisma.sql(strings, ...values);
    });
    const repository = new WalletRepository({} as PrismaService);
    await repository.lock(
      { $queryRaw: query } as unknown as ExtendedPrismaClient,
      ['b', 'a', 'b'],
      organizationId,
    );
    return query.mock.results[0]!.value;
  }

  it('binds the top-up organization before taking the wallet lock', async () => {
    const query = await lock('sample-org');
    expect(query.text).toMatch(
      /WHERE id = ANY\(\$1\) AND organization_id = \$2\s+ORDER BY id\s+FOR UPDATE/,
    );
    expect(query.values).toEqual([['a', 'b'], 'sample-org']);
  });

  it('preserves ordered settlement locks across organizations', async () => {
    const query = await lock();
    expect(query.text).toMatch(/WHERE id = ANY\(\$1\)\s+ORDER BY id\s+FOR UPDATE/);
    expect(query.values).toEqual([['a', 'b']]);
  });
});
