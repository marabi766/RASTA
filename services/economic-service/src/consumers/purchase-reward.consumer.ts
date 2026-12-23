import { Logger, type OnModuleInit, type OnApplicationShutdown } from '@nestjs/common';
import { DLQ_REASONS, type EventEnvelope } from '@rasta/contracts';
import {
  createSystemContext,
  runWithContext,
  type EventConsumer,
  type HandlerOutcome,
  type OutboxStopOptions,
  UnprocessableEventError,
  WorkerAbandonedError,
  WorkerBoundary,
  WorkerDrain,
  workerOperation,
} from '@rasta/nest-common';
import { SERVICE_NAME } from '../config/env';
import type { RewardService } from '../reward/reward.service';

/** Separate offset group. Only the authenticated owner and settled transaction
 * establish an entitlement. The broker supplies a hint, never a subject or amount. */
export class PurchaseRewardConsumer implements OnModuleInit, OnApplicationShutdown {
  private readonly logger = new Logger(PurchaseRewardConsumer.name);
  private readonly worker = new WorkerBoundary(() =>
    this.logger.warn('Purchase reward outcome unconfirmed'),
  );
  private readonly consumer: EventConsumer;
  private readonly drain: WorkerDrain;
  private stopped = false;

  constructor(
    build: (handler: (event: EventEnvelope) => Promise<HandlerOutcome>) => EventConsumer,
    private readonly rewards: Pick<RewardService, 'processOrderRewards'>,
  ) {
    this.consumer = build((event) => this.handle(event));
    this.drain = new WorkerDrain(this.worker, this.consumer, () =>
      this.logger.warn('Purchase reward drain timed out'),
    );
  }

  async onModuleInit(): Promise<void> {
    await this.consumer.start();
  }
  stop(options: OutboxStopOptions = {}): Promise<void> {
    this.stopped = true;
    return this.drain.stop(options);
  }
  onApplicationShutdown(): Promise<void> {
    return this.stop();
  }

  handle(event: EventEnvelope): Promise<HandlerOutcome> {
    return this.worker.run(async () => {
      this.worker.assertActive();
      if (this.stopped) throw new WorkerAbandonedError();
      if (event.eventName !== 'ORDER_COMPLETED') return 'SKIPPED';
      if (
        !event.tenantId ||
        event.producer !== 'marketplace-service' ||
        event.aggregateType !== 'Order'
      ) {
        throw new UnprocessableEventError(DLQ_REASONS.SOURCE_UNCONFIRMED, 'Invalid order source');
      }
      const ctx = createSystemContext({
        callerService: SERVICE_NAME,
        organizationId: event.tenantId,
        correlationId: event.correlationId,
      });
      const result = await workerOperation(() =>
        runWithContext(ctx, () => this.rewards.processOrderRewards(event)),
      );
      this.worker.assertActive();
      if (result.eligible || result.reason === 'NO_ELIGIBLE_RULE') return;
      switch (result.reason) {
        case 'ALREADY_EVALUATED':
          return 'SKIPPED';
        case 'OUTSIDE_WINDOW':
          throw new UnprocessableEventError(
            DLQ_REASONS.BACKFILL_REQUIRED,
            'Purchase outside evaluation window',
          );
        case 'SOURCE_UNCONFIRMED':
          throw new UnprocessableEventError(DLQ_REASONS.SOURCE_UNCONFIRMED, 'Unverified purchase');
        default:
          throw new Error('Purchase reward unavailable');
      }
    });
  }
}
