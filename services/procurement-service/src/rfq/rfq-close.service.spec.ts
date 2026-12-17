import type { EventPublisher } from '../events/publisher';
import type { Rfq } from '../generated/prisma';
import type { ExtendedPrismaClient, PrismaService } from '../prisma/prisma.service';
import type { DatabaseClock } from '../shared/clock';
import { RfqClose } from './rfq-close';
import { RfqCloseService, type RfqCloseTarget } from './rfq-close.service';
import type { RfqRepository } from './rfq.repository';

const target: RfqCloseTarget = {
  organizationId: 'ORG_BUYER',
  rfqId: 'RFQ_TEST',
  fence: 'sample-batch-fence',
};
const deadline = new Date('2030-01-02T00:00:00.000Z');

function fixture(overrides: Partial<Rfq> = {}) {
  const tx = {} as ExtendedPrismaClient;
  const transaction = (work: (client: ExtendedPrismaClient) => Promise<unknown>) => work(tx);
  const locked = {
    id: target.rfqId,
    organizationId: target.organizationId,
    sweepFence: target.fence,
    aggregationId: 'AGG_TEST',
    status: 'PUBLISHED',
    quotationClosingAt: deadline,
    version: 1,
    ...overrides,
  };
  const lockRfq = jest.fn().mockResolvedValue(locked);
  const moveRfq = jest.fn().mockResolvedValue({
    ...locked,
    status: 'CLOSED',
    version: locked.version + 1,
    closedAt: deadline,
    closedBy: null,
  });
  const release = jest.fn();
  const repository = {
    lockRfq,
    moveRfq,
    countStandingQuotations: jest.fn().mockResolvedValue(0),
    release,
  } as unknown as RfqRepository;
  const enqueue = jest.fn();
  const closing = new RfqClose(repository, { enqueue } as unknown as EventPublisher);
  const close = jest.spyOn(closing, 'close');
  const now = jest.fn().mockResolvedValue(deadline);
  const service = new RfqCloseService(
    { transaction } as unknown as PrismaService,
    repository,
    closing,
    { now } as DatabaseClock,
  );
  return { service, tx, locked, lockRfq, now, close, moveRfq, enqueue, release };
}

describe('RfqCloseService', () => {
  it.each<[string, Partial<Rfq>, string]>([
    ['another RFQ sharing the fence', { id: 'RFQ_OTHER' }, 'NOT_FOUND'],
    ['another tenant sharing the fence', { organizationId: 'ORG_OTHER' }, 'NOT_FOUND'],
    [
      'another tenant with a different fence',
      { organizationId: 'ORG_OTHER', sweepFence: null },
      'NOT_FOUND',
    ],
    ['a reclaimed target', { sweepFence: 'sample-new-fence' }, 'NOT_OWNER'],
  ])('does nothing for %s', async (_, overrides, result) => {
    const { service, tx, lockRfq, now, close, moveRfq, enqueue, release } = fixture(overrides);
    await expect(service.close(target)).resolves.toBe(result);
    expect(lockRfq).toHaveBeenCalledWith(tx, target.organizationId, target.rfqId);
    expect(now).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
    expect(moveRfq).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
    expect(release).not.toHaveBeenCalled();
  });

  it('closes the target once at its deadline and ignores a retry after release', async () => {
    const { service, tx, locked, lockRfq, close, moveRfq, enqueue, release } = fixture();
    await expect(service.close(target)).resolves.toBe('CLOSED');
    lockRfq.mockResolvedValueOnce({ ...locked, status: 'CLOSED', sweepFence: null });
    await expect(service.close(target)).resolves.toBe('NOT_OWNER');
    expect(close).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledWith(tx, locked, deadline, null);
    expect(moveRfq).toHaveBeenCalledTimes(1);
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(enqueue).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({
        eventName: 'RFQ_CLOSED',
        aggregateId: target.rfqId,
        organizationId: target.organizationId,
      }),
    );
    expect(release).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledWith(tx, locked, target.fence);
  });
});
