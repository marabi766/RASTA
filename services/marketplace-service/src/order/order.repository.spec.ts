import type { ExtendedPrismaClient, PrismaService } from '../prisma/prisma.service';
import { OrderRepository } from './order.repository';

describe('OrderRepository.consumeAvailability', () => {
  const supplier = 'ORG-UNIT-SELLER';
  const lines = [
    { offerId: 'OFR_1', quantity: 2 },
    { offerId: 'OFR_2', quantity: 3 },
  ];

  function setup() {
    const execute = jest.fn<Promise<number>, [TemplateStringsArray, ...unknown[]]>();
    const tx = { $executeRaw: execute } as unknown as ExtendedPrismaClient;
    const repository = new OrderRepository({} as PrismaService);
    return { execute, tx, repository };
  }

  it('binds the supplier and the same quantity to the debit and stock guard on every line', async () => {
    const { execute, tx, repository } = setup();
    execute.mockResolvedValue(1);
    await repository.consumeAvailability(tx, lines, supplier);

    expect(execute).toHaveBeenCalledTimes(lines.length);
    for (const [index, [query, ...values]] of execute.mock.calls.entries()) {
      const { offerId, quantity } = lines[index]!;
      const sql = query.join('?').replace(/\s+/g, ' ').trim();
      expect(sql).toContain('UPDATE "offer" SET available_quantity = available_quantity - ?');
      expect(sql).toMatch(/WHERE id = \? AND organization_id = \? AND available_quantity >= \?$/);
      expect(values).toEqual([quantity, offerId, supplier, quantity]);
    }
  });

  it.each([0, 2])('stops immediately when a debit affects %i rows', async (count) => {
    const { execute, tx, repository } = setup();
    execute.mockResolvedValueOnce(count);
    await expect(repository.consumeAvailability(tx, lines, supplier)).rejects.toMatchObject({
      code: 'NOT_FOUND',
      message: 'Offer not found',
    });
    expect(execute).toHaveBeenCalledTimes(1);
  });
});
