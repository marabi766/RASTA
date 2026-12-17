import type { EventPublisher } from '../events/publisher';
import type { Rfq } from '../generated/prisma';
import type { ExtendedPrismaClient } from '../prisma/prisma.service';
import { RfqClose } from './rfq-close';
import type { RfqRepository } from './rfq.repository';

const buyer = 'USR_BUYER';
const now = new Date('2030-01-02T00:00:01.123Z');
const locked = {
  id: 'RFQ_TEST',
  organizationId: 'ORG_BUYER',
  aggregationId: 'AGG_TEST',
  status: 'PUBLISHED',
  version: 1,
  quotationClosingAt: new Date('2030-01-02T00:00:00.000Z'),
  closedAt: null,
  closedBy: null,
} as Rfq;

function fixture(closedBy: string | null, overrides: Partial<Rfq> = {}) {
  const tx = {} as ExtendedPrismaClient;
  const persisted = {
    ...locked,
    status: 'CLOSED',
    version: locked.version + 1,
    closedAt: new Date(now.getTime()),
    closedBy,
    ...overrides,
  };
  const moveRfq = jest.fn().mockResolvedValue(persisted);
  const countStandingQuotations = jest.fn().mockResolvedValue(3);
  const enqueue = jest.fn();
  const closing = new RfqClose(
    { moveRfq, countStandingQuotations } as unknown as RfqRepository,
    { enqueue } as unknown as EventPublisher,
  );
  const close = () => closing.close(tx, locked, now, closedBy);
  return { close, tx, persisted, moveRfq, countStandingQuotations, enqueue };
}

describe('RfqClose', () => {
  it.each<[string, Partial<Rfq>]>([
    ['crossed RFQ', { id: 'RFQ_OTHER' }],
    ['crossed tenant', { organizationId: 'ORG_OTHER' }],
    ['crossed aggregation', { aggregationId: 'AGG_OTHER' }],
    ['unchanged status', { status: 'PUBLISHED' }],
    ['stale version', { version: locked.version }],
    ['skipped version', { version: locked.version + 2 }],
    ['missing close time', { closedAt: null }],
    ['stale close time', { closedAt: new Date(now.getTime() - 1) }],
    ['wrong buyer', { closedBy: 'USR_OTHER' }],
    ['missing buyer', { closedBy: null }],
  ])('rejects %s before counting or publishing', async (_, overrides) => {
    const { close, countStandingQuotations, enqueue } = fixture(buyer, overrides);
    await expect(close()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    expect(countStandingQuotations).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('rejects a sweeper close attributed to a buyer', async () => {
    const { close, enqueue } = fixture(null, { closedBy: buyer });
    await expect(close()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    expect(enqueue).not.toHaveBeenCalled();
  });

  it.each([
    { trigger: 'MANUAL', closedBy: buyer },
    { trigger: 'SWEEPER', closedBy: null },
  ])(
    'enqueues exactly one $trigger close in the same transaction',
    async ({ trigger, closedBy }) => {
      const { close, tx, persisted, moveRfq, countStandingQuotations, enqueue } = fixture(closedBy);
      await expect(close()).resolves.toBe(persisted);
      expect(moveRfq).toHaveBeenCalledWith(tx, locked, 'CLOSED', {
        closedAt: now,
        closedBy,
        updatedAt: now,
      });
      expect(countStandingQuotations).toHaveBeenCalledWith(tx, locked);
      expect(enqueue).toHaveBeenCalledTimes(1);
      expect(enqueue).toHaveBeenCalledWith(tx, {
        eventName: 'RFQ_CLOSED',
        aggregateId: locked.id,
        organizationId: locked.organizationId,
        occurredAt: now,
        payload: {
          rfqId: locked.id,
          organizationId: locked.organizationId,
          aggregationId: locked.aggregationId,
          rfqVersion: persisted.version,
          quotationClosingAt: locked.quotationClosingAt.toISOString(),
          trigger,
          closedBy,
          closedAt: now.toISOString(),
          quotationCount: 3,
        },
      });
    },
  );
});
