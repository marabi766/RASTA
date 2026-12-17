import { DLQ_REASONS, organizationIdSchema, type EventEnvelope } from '@rasta/contracts';
import type { Logger } from '@rasta/logging';
import {
  createSystemContext,
  runWithContext,
  UnprocessableEventError,
  withinDeadline,
  WorkerBoundary,
  workerOperation,
  type HandlerOutcome,
  type OutboxStopOptions,
} from '@rasta/nest-common';
import { ulid } from 'ulid';
import { z } from 'zod';
import { SERVICE_NAME } from '../config/env';
import type { PrismaService } from '../prisma/prisma.service';
import type { PolicyCommands } from './policy.commands';
import { UNION, WORKFLOW } from './policy.state-machine';

const move = z.object({
  organizationId: organizationIdSchema,
  hierarchyVersion: z.int().positive(),
});
type Cursor = { after: number; through: number };
type Options = { buyers: readonly string[]; intervalMs: number; batchSize: number };

function workerContext(organizationId: string): ReturnType<typeof createSystemContext> {
  return createSystemContext({
    organizationId,
    callerService: SERVICE_NAME,
    correlationId: ulid(),
  });
}

/**
 * D-041. The eligible policy rows are the recurring work list. A move can affect
 * descendants, so the envelope never selects a tenant or supplies a decision.
 * The only volatile state is a wake-up hint and progress through the current pass.
 */
export class PolicyReconciliation {
  private readonly cursors = new Map<string, Cursor>();
  private readonly boundary = new WorkerBoundary((message) => this.logger.warn(message));
  private timer?: NodeJS.Timeout;
  private stopped = false;
  private hinted = false;
  private nextBuyer = 0;

  constructor(
    private readonly prisma: PrismaService,
    private readonly commands: Pick<PolicyCommands, 'reconcile'>,
    private readonly options: Options,
    private readonly logger: Pick<Logger, 'warn' | 'error'>,
  ) {}

  start(): void {
    if (this.stopped || this.timer || !this.options.buyers.length) return;
    // One regular page per interval plus at most one midway page for a burst of moves.
    let midway = false;
    this.timer = setInterval(
      () => {
        midway = !midway;
        if (midway && !this.hinted) return;
        void this.runOnce().catch(() => this.logger.error('Policy reconciliation page failed'));
      },
      Math.ceil(this.options.intervalMs / 2),
    );
    this.timer.unref?.();
  }

  readonly handle = async (event: EventEnvelope): Promise<HandlerOutcome> => {
    if (event.eventName !== 'ORGANIZATION_MOVED') return 'SKIPPED';
    const payload = move.safeParse(event.payload);
    if (
      event.producer !== 'organization-service' ||
      event.eventVersion !== 1 ||
      event.aggregateType !== 'Organization' ||
      !payload.success ||
      payload.data.organizationId !== event.aggregateId ||
      event.tenantId !== event.aggregateId
    ) {
      throw new UnprocessableEventError(DLQ_REASONS.VALIDATION_FAILED, 'Invalid organization move');
    }
    this.hinted = true;
  };

  async runOnce(): Promise<void> {
    if (this.stopped || this.boundary.pendingOutcomes.length > 0) return;
    const organizationId = this.options.buyers[this.nextBuyer];
    if (!organizationId) return;
    this.hinted = false;
    this.nextBuyer = (this.nextBuyer + 1) % this.options.buyers.length;
    const context = workerContext(organizationId);
    await this.boundary.run(() => runWithContext(context, () => this.page(organizationId)));
  }

  private async page(organizationId: string): Promise<void> {
    const policies = this.prisma.client.purchaseOrderPolicy;
    const where = {
      organizationId,
      workflowKey: WORKFLOW,
      authorRole: UNION,
      status: { in: ['PENDING_PLATFORM_APPROVAL', 'ACTIVE'] },
    };
    // Freeze a finite upper bound so continuous submissions cannot starve retries.
    let cursor = this.cursors.get(organizationId);
    if (!cursor) {
      const last = await workerOperation(() =>
        policies.findFirst({
          where,
          orderBy: { policyVersion: 'desc' },
          select: { policyVersion: true },
        }),
      );
      if (!last || this.stopped) return;
      cursor = { after: 0, through: last.policyVersion };
    }
    const { after, through } = cursor;
    const rows = await workerOperation(() =>
      policies.findMany({
        where: { ...where, policyVersion: { gt: after, lte: through } },
        orderBy: { policyVersion: 'asc' },
        select: { id: true, policyVersion: true },
        take: this.options.batchSize,
      }),
    );
    for (const { id } of rows) {
      if (this.stopped) return;
      const context = workerContext(organizationId);
      try {
        await workerOperation(() =>
          runWithContext(context, () => this.commands.reconcile({ organizationId, id })),
        );
      } catch {
        // Retry on the next pass, including optimistic conflicts. Never log upstream data.
        this.logger.warn(`Policy reconciliation deferred correlationId=${context.correlationId}`);
      }
    }
    const last = rows.at(-1);
    if (last && last.policyVersion < through && rows.length === this.options.batchSize) {
      this.cursors.set(organizationId, { after: last.policyVersion, through });
    } else {
      this.cursors.delete(organizationId);
    }
  }

  async stop(options: OutboxStopOptions = {}): Promise<void> {
    this.stopped = true;
    clearInterval(this.timer);
    this.boundary.stopAt(options.deadlineAt);
    const { deadlineAt } = options;
    const current = this.boundary.current;
    if (!current || deadlineAt === undefined) {
      await current;
      return;
    }
    if ((await withinDeadline(current, deadlineAt - Date.now())) === 'abandoned') {
      this.boundary.abandon();
      this.logger.warn('Policy reconciliation unconfirmed at shutdown deadline');
    }
  }
}
