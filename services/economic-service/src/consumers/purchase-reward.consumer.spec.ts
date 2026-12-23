import { type EventEnvelope } from '@rasta/contracts';
import { getContext, UnprocessableEventError, type EventConsumer } from '@rasta/nest-common';
import { PurchaseRewardConsumer } from './purchase-reward.consumer';
import type { PurchasePointsDecision } from '../reward/purchase-points';

const event = {
  eventName: 'ORDER_COMPLETED',
  aggregateType: 'Order',
  producer: 'marketplace-service',
  tenantId: 'ORG-A',
  correlationId: 'COR-A',
} as EventEnvelope;

function setup() {
  const processOrderRewards = jest.fn<Promise<PurchasePointsDecision>, [unknown]>();
  const stop = jest.fn(async () => undefined);
  const worker = new PurchaseRewardConsumer(() => ({ stop }) as unknown as EventConsumer, {
    processOrderRewards,
  });
  return { worker, processOrderRewards, stop };
}

describe('purchase-only consumer', () => {
  it('ignores unrelated messages and refuses unknown provenance before reading the order', async () => {
    const { worker, processOrderRewards } = setup();
    await expect(worker.handle({ ...event, eventName: 'ORDER_CANCELLED' })).resolves.toBe(
      'SKIPPED',
    );
    for (const bad of [{ tenantId: '' }, { producer: 'other' }, { aggregateType: 'Other' }]) {
      await expect(worker.handle({ ...event, ...bad })).rejects.toBeInstanceOf(
        UnprocessableEventError,
      );
    }
    expect(processOrderRewards).not.toHaveBeenCalled();
  });
  it('uses the buyer context, skips repeats, retries failed reads and dead-letters unsafe decisions', async () => {
    const { worker, processOrderRewards, stop } = setup();
    processOrderRewards.mockImplementationOnce(async () => {
      expect(getContext()).toMatchObject({
        organizationId: event.tenantId,
        correlationId: event.correlationId,
      });
      return { eligible: false, reason: 'ALREADY_EVALUATED' };
    });
    await expect(worker.handle(event)).resolves.toBe('SKIPPED');
    processOrderRewards.mockResolvedValueOnce({ eligible: false, reason: 'UPSTREAM_UNAVAILABLE' });
    await expect(worker.handle(event)).rejects.toThrow('Purchase reward unavailable');
    for (const reason of ['SOURCE_UNCONFIRMED', 'OUTSIDE_WINDOW'] as const) {
      processOrderRewards.mockResolvedValueOnce({ eligible: false, reason });
      await expect(worker.handle(event)).rejects.toBeInstanceOf(UnprocessableEventError);
    }
    await worker.stop();
    await worker.onApplicationShutdown();
    expect(stop).toHaveBeenCalledTimes(1);
    await expect(worker.handle(event)).rejects.toThrow();
    expect(processOrderRewards).toHaveBeenCalledTimes(4);
  });
});
