import { Injectable, type OnApplicationShutdown } from '@nestjs/common';
import { ERROR_CODES, INVENTORY_SHIPMENT_EVENTS, type EventEnvelope } from '@rasta/contracts';
import {
  createSystemContext,
  runWithContext,
  tryGetContext,
  type EventConsumer,
  type EventDelivery,
  type HandlerOutcome,
  type OutboxStopOptions,
} from '@rasta/nest-common';
import { SERVICE_NAME } from '../config/env';
// Type-only: this provider is built by an explicit `useFactory` in
// `app.module.ts`, so no constructor parameter doubles as an injection token.
import type { NotificationRepository } from '../notification/notification.repository';
import type { ScrubbedLogger } from '../logging/scrub';
import {
  rulesForProfile,
  SHIPMENT_DISPATCHED_RULE,
  shipmentIntakeEnabled,
  type ActiveRules,
} from '../rules/rules';
import { ShipmentIntakeCaller } from './shipment-intake-caller';
import {
  decideIntake,
  POISON_REASONS,
  PoisonEventError,
  type IntakeDecision,
  type RoutedIntent,
} from './intake';
import {
  notificationContextKeysDroppedTotal,
  notificationDedupedTotal,
  notificationDiscardedTotal,
  notificationIntentsTotal,
  notificationPoisonEventsTotal,
  DISCARD_REASONS,
} from '../observability/metrics';

const SHIPMENT_EVENTS = new Set<string>(Object.values(INVENTORY_SHIPMENT_EVENTS));

/** Builds the platform consumer this dispatcher runs on. */
export type ConsumerFactory = (
  handler: (envelope: EventEnvelope, delivery: EventDelivery) => Promise<HandlerOutcome>,
) => EventConsumer;

/**
 * The `notification-service.dispatcher` group: envelope in, intent out.
 *
 * ## The consumer's job ends at the commit
 *
 * Recipient resolution is a REST call to another service, and it fails on
 * its own schedule. Doing it here would block the partition on identity's
 * availability — every event behind this one waits, lag grows, and the
 * retry ladder of the shared consumer dead-letters a perfectly good event
 * because somebody else was slow. So the consumer writes the intent
 * `PENDING` and stops; `ResolutionWorker` does the rest on its own clock
 * (ADR-054 § 1, § 9 invariant 1).
 *
 * ## What throws and what does not
 *
 *   IGNORED     an event name no rule claims — returns `SKIPPED`, writes
 *               nothing, and is not counted as anything.
 *   POISON      thrown. The shared consumer retries three times and then
 *               dead-letters, which for a deterministic refusal is 1.5 s of
 *               wasted patience and the correct destination.
 *   database    thrown. A retry can finish an outstanding receipt even if
 *               another tenant's transaction has already committed.
 */
@Injectable()
export class DispatcherConsumer implements OnApplicationShutdown {
  private consumer?: EventConsumer;

  constructor(
    private readonly createConsumer: ConsumerFactory,
    private readonly repository: NotificationRepository,
    private readonly dedupeRetentionDays: number,
    private readonly logger: ScrubbedLogger,
    private readonly rules: ActiveRules = rulesForProfile(),
  ) {}

  async start(): Promise<void> {
    this.consumer = this.createConsumer((envelope, delivery) => this.handle(envelope, delivery));
    await this.consumer.start();
  }

  /**
   * An `OutboxShutdown` worker: stopped in Nest's destroy phase, beside the
   * relay, the purge and both workers, by the shutdown's one deadline; an
   * event still in flight is abandoned uncommitted and delivered again, and
   * its `processed_event` marker keeps a second intent out (A-09). Before, its
   * own `onModuleDestroy` stopped the consumer with no bound, and an ingest
   * transaction (up to 30 s) or a stalled dead letter could hold the close
   * into the forced exit (Codex r1 on #276).
   */
  stop(options?: OutboxStopOptions): Promise<void> {
    return this.consumer?.stop(options) ?? Promise.resolve();
  }

  /** Joins the stop `OutboxShutdown` began; returns at once. */
  onApplicationShutdown(): Promise<void> {
    return this.stop();
  }

  /** For the readiness probe. Delegated to the consumer's own flag, which is set only after `run()`. */
  isRunning(): boolean {
    return this.consumer?.isRunning() ?? false;
  }

  async handle(envelope: EventEnvelope, delivery: EventDelivery): Promise<HandlerOutcome> {
    let decision: IntakeDecision;
    try {
      // Only the locked owner stream may authorize a consignee dispatch.
      if (SHIPMENT_EVENTS.has(envelope.eventName)) {
        if (!shipmentIntakeEnabled(this.rules)) return 'SKIPPED';
        return await this.handleShipment(envelope, delivery);
      }
      decision = decideIntake(envelope, delivery, this.rules);
      if (
        decision.kind === 'BATCH' ||
        (decision.kind === 'INTENT' &&
          (decision.rule.recipientOrganizationId || decision.additional))
      ) {
        const source = tryGetContext();
        if (
          source?.authType !== 'SERVICE' ||
          !source.roles.includes('SYSTEM') ||
          source.callerService !== envelope.producer ||
          source.organizationId !== envelope.tenantId
        ) {
          throw new PoisonEventError(
            POISON_REASONS.TENANT_MISMATCH,
            `${envelope.eventName} ${envelope.eventId} source context mismatch`,
          );
        }
      }
    } catch (error) {
      if (error instanceof PoisonEventError) {
        notificationPoisonEventsTotal.inc({ reason: error.reason });
        // Identifiers and the reason only; the payload is what was refused.
        this.logger.error(
          `Refusing ${envelope.eventName} ${envelope.eventId} from ${delivery.topic}: ${error.message}`,
        );
      }
      throw error;
    }

    if (decision.kind === 'IGNORED') return 'SKIPPED';

    if (decision.kind === 'BATCH') {
      // Earlier tenants may already have committed. Keep going past duplicates,
      // with only one transaction in flight even at the contract's invitee cap.
      let outcome: HandlerOutcome = 'SKIPPED';
      for (const receipt of decision.intents) {
        if ((await this.ingest(envelope, receipt)) !== 'SKIPPED') outcome = undefined;
        delivery.heartbeat?.();
      }
      return outcome;
    }

    const primary = await this.ingest(envelope, decision);
    if (!decision.additional) return primary;

    // A previous attempt may have committed only the buyer's receipt.
    const additional = await this.ingest(envelope, decision.additional);
    return primary === 'SKIPPED' && additional === 'SKIPPED' ? 'SKIPPED' : undefined;
  }

  private async handleShipment(
    envelope: EventEnvelope,
    delivery: EventDelivery,
  ): Promise<HandlerOutcome> {
    const caller = new ShipmentIntakeCaller(
      this.repository.shipmentCursors(this.dedupeRetentionDays),
    );
    const outcome = await caller.handle(envelope, delivery, tryGetContext());
    if (outcome.kind === 'DUPLICATE') return 'SKIPPED';
    if (outcome.kind === 'GAP') {
      // No marker. Use the consumer's retry/DLQ path so replay can fill the gap.
      throw new Error(`${ERROR_CODES.CONFLICT}: Shipment sequence gap for ${envelope.eventId}`);
    }
    if (envelope.eventName === SHIPMENT_DISPATCHED_RULE.eventName) {
      notificationIntentsTotal.inc({
        event_name: envelope.eventName,
        rule_key: SHIPMENT_DISPATCHED_RULE.ruleKey,
      });
    }
    this.logger.info(`Accepted ${envelope.eventName} ${envelope.eventId} in shipment order`);
    return undefined;
  }

  private async ingest(
    envelope: EventEnvelope,
    { intent, rule }: RoutedIntent,
  ): Promise<HandlerOutcome> {
    if (intent.droppedContextKeys.length > 0) {
      notificationContextKeysDroppedTotal.inc(
        { rule_key: rule.ruleKey },
        intent.droppedContextKeys.length,
      );
    }

    // Keep the tenant guard active for the supplier write and restore the
    // originating consumer context as soon as the transaction returns.
    const ingest = () => this.repository.ingest(intent, this.dedupeRetentionDays);
    const outcome =
      rule.recipientOrganizationId || rule.recipientOrganizationIds
        ? await runWithContext(
            createSystemContext({
              correlationId: intent.correlationId,
              organizationId: intent.organizationId,
              callerService: SERVICE_NAME,
            }),
            ingest,
          )
        : await ingest();

    switch (outcome.kind) {
      case 'CREATED':
        notificationIntentsTotal.inc({ event_name: envelope.eventName, rule_key: rule.ruleKey });
        this.logger.info(
          `Intent ${intent.id} for ${envelope.eventName} ${envelope.eventId} (${rule.ruleKey}) is pending resolution`,
        );
        return undefined;
      case 'DEDUPED':
        notificationDedupedTotal.inc({ rule_key: rule.ruleKey });
        this.logger.debug(
          `${envelope.eventName} ${envelope.eventId} repeats a fact already notified (${rule.ruleKey}, seen ${outcome.seenCount}x)`,
        );
        return 'SKIPPED';
      case 'DISCARDED_STALE':
        notificationDiscardedTotal.inc({ reason: DISCARD_REASONS.STALE_STREAM_SEQ });
        this.logger.warn(
          `${envelope.eventName} ${envelope.eventId} is older than an intent already recorded for its subject; discarded`,
        );
        return 'SKIPPED';
      case 'DUPLICATE_EVENT':
        this.logger.debug(`${envelope.eventName} ${envelope.eventId} was already processed`);
        return 'SKIPPED';
    }
  }
}
