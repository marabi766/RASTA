import type { Rfq } from '../generated/prisma';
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

describe('RfqRepository.bidderIds', () => {
  const secondId = 'RFQ_SECOND';
  const batch = { organizationId, ids: [id, secondId] };
  const bid = { organizationId, rfqId: id, supplierOrganizationId: 'ORG_SUPPLIER' };

  function bidders(rows: (typeof bid)[]) {
    const findMany = jest.fn().mockResolvedValue(rows);
    const client = { quotation: { findMany } } as unknown as ExtendedPrismaClient;
    const repository = new RfqRepository({ client } as PrismaService);
    return { repository, findMany };
  }

  describe.each([
    ['single', scope as Rfq, id],
    ['batch', batch, { in: [id, secondId] }],
  ] as const)('%s read', (_, request, rfqId) => {
    it('returns an empty set for no bids and selects only scoped identities', async () => {
      const { repository, findMany } = bidders([]);
      await expect(repository.bidderIds(request)).resolves.toEqual(new Set());
      expect(findMany).toHaveBeenCalledWith({
        where: { organizationId, rfqId },
        select: { organizationId: true, rfqId: true, supplierOrganizationId: true },
      });
    });

    it.each([
      ['foreign buyer', { ...bid, organizationId: 'ORG_OTHER' }],
      ['unrequested RFQ', { ...bid, rfqId: 'RFQ_OTHER' }],
    ] as const)('rejects %s even after a valid bid from the same supplier', async (_, row) => {
      const { repository } = bidders([bid, row]);
      await expect(repository.bidderIds(request)).rejects.toMatchObject({
        status: 500,
        code: 'INTERNAL_ERROR',
      });
    });
  });

  it('deduplicates suppliers across requested RFQs without losing other bidders', async () => {
    const { repository } = bidders([
      bid,
      { ...bid, rfqId: secondId },
      { ...bid, rfqId: secondId, supplierOrganizationId: 'ORG_SECOND_SUPPLIER' },
    ]);
    await expect(repository.bidderIds(batch)).resolves.toEqual(
      new Set([bid.supplierOrganizationId, 'ORG_SECOND_SUPPLIER']),
    );
  });
});

describe('RfqRepository.release', () => {
  const fence = 'sample-batch-fence';

  function releaseFixture(changed: number) {
    const execute = jest.fn(async (_sql: TemplateStringsArray, ..._params: string[]) => changed);
    const tx = { $executeRaw: execute } as unknown as ExtendedPrismaClient;
    const repository = new RfqRepository({} as PrismaService);
    return { release: () => repository.release(tx, scope, fence), execute };
  }

  it('releases exactly one claim scoped by buyer, RFQ and fence', async () => {
    const { release, execute } = releaseFixture(1);
    await expect(release()).resolves.toBeUndefined();
    expect(execute).toHaveBeenCalledTimes(1);
    const [sql, ...params] = execute.mock.calls[0]!;
    expect(sql.join('?').replace(/\s+/g, ' ').trim()).toBe(
      'UPDATE rfq SET sweep_lease_until = NULL, sweep_fence = NULL, sweep_attempts = 0, ' +
        'sweep_next_attempt_at = NULL WHERE organization_id = ? AND id = ? AND sweep_fence = ?',
    );
    expect(params).toEqual([organizationId, id, fence]);
  });

  it.each([0, 2])('rejects when the fenced release affects %i rows', async (changed) => {
    const { release } = releaseFixture(changed);
    await expect(release()).rejects.toMatchObject({ status: 409, code: 'OPTIMISTIC_LOCK_FAILED' });
  });
});
