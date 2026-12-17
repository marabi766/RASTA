import type { ExtendedPrismaClient, PrismaService } from '../prisma/prisma.service';
import { RfqRepository } from './rfq.repository';

const organizationId = 'ORG_BUYER';
const id = 'RFQ_SAMPLE';
const scope = { organizationId, id };

function fixture(rows: unknown[]) {
  const query = jest.fn(async (_sql: TemplateStringsArray, ..._params: string[]) => rows);
  const rfq = { ...scope, status: 'CLOSED' };
  const findFirst = jest.fn().mockResolvedValue(rfq);
  const tx = { $queryRaw: query, rfq: { findFirst } } as unknown as ExtendedPrismaClient;
  const repository = new RfqRepository({} as PrismaService);
  return { lock: () => repository.lockRfq(tx, organizationId, id), query, findFirst, rfq };
}

describe('RfqRepository.lockRfq', () => {
  it('locks and rereads the same buyer and RFQ in the transaction', async () => {
    const f = fixture([scope]);
    await expect(f.lock()).resolves.toBe(f.rfq);
    expect(f.query).toHaveBeenCalledTimes(1);
    const [sql, ...params] = f.query.mock.calls[0]!;
    expect(sql.join('?').replace(/\s+/g, ' ').trim()).toBe(
      'SELECT id, organization_id AS "organizationId" FROM rfq WHERE organization_id = ? AND id = ? FOR UPDATE',
    );
    expect(params).toEqual([organizationId, id]);
    expect(f.findFirst).toHaveBeenCalledTimes(1);
    expect(f.findFirst).toHaveBeenCalledWith({ where: scope });
    expect(f.query.mock.invocationCallOrder[0]!).toBeLessThan(
      f.findFirst.mock.invocationCallOrder[0]!,
    );
  });

  it('returns null without rereading when the lock found no row', async () => {
    const f = fixture([]);
    await expect(f.lock()).resolves.toBeNull();
    expect(f.findFirst).not.toHaveBeenCalled();
  });

  it.each([
    ['duplicate', [scope, scope]],
    ['foreign buyer', [{ ...scope, organizationId: 'ORG_OTHER' }]],
    ['different RFQ', [{ ...scope, id: 'RFQ_OTHER' }]],
    ['missing identity', [{}]],
  ] as const)('rejects a %s lock result before rereading', async (_, rows) => {
    const f = fixture([...rows]);
    await expect(f.lock()).rejects.toMatchObject({ status: 500, code: 'INTERNAL_ERROR' });
    expect(f.findFirst).not.toHaveBeenCalled();
  });
});
