import { createHash } from 'node:crypto';
import { Injectable, type OnApplicationShutdown } from '@nestjs/common';
import { ZodError } from 'zod';
import {
  RastaError,
  WorkerBoundary,
  workerOperation,
  claimWhenReady,
  hasClaimBudget,
  createSystemContext,
  runWithContext,
  withinDeadline,
  type OutboxStopOptions,
} from '@rasta/nest-common';
import type {
  NotificationRepository,
  SendableDelivery,
} from '../notification/notification.repository';
import { LeaseLostError } from '../notification/notification.repository';
import type { EventPublisher } from '../events/publisher';
import { NOTIFICATION_EVENTS } from '../events/published';
import type { ExtendedPrismaClient } from '../prisma/prisma.service';
import type { ScrubbedLogger } from '../logging/scrub';
import { SERVICE_NAME } from '../config/env';
import { jitteredDelaySeconds, nextResolutionAt } from '../resolution/backoff';
import {
  notificationDeliveriesTotal,
  notificationMailAttemptsTotal,
  notificationMailDeadTotal,
} from '../observability/metrics';
import type { ContextData } from '../rules/context-sanitiser';
import type { MailChannel } from './mail.channel.port';
import { applyQuietHours, type QuietWindow } from './quiet-hours';
import { renderEmail, EmailRenderError, FALLBACK_LOCALE, type EmailTemplate } from './email-render';
import type { TemplateReader } from './template.reader';

export interface MailWorkerOptions {
  readonly pollIntervalMs: number;
  readonly batchSize: number;
  readonly leaseSeconds: number;
  readonly processingBudgetMs: number;
  /** Ceiling on a single backoff wait, in seconds. */
  readonly backoffMaxSeconds: number;
  readonly owner: string;
  /** The clock the quiet-window check reads. Tests pin it; production leaves it unset. */
  readonly now?: () => Date;
}

/** Bounded error classes this worker writes. Never a server's own text. */
export const MAIL_ERROR_CLASSES = {
  RENDER_FAILED: 'RENDER_FAILED',
  TEMPLATE_MISSING: 'TEMPLATE_MISSING',
  NO_ADDRESS: 'NO_ADDRESS',
} as const;

/**
 * Sends the email deliveries the dispatch transaction queued (ADR-054 § 7).
 *
 * Separate from the resolution worker on purpose, and not merely for tidiness:
 * resolution talks to identity and dispatch writes rows, while this talks to a
 * mail server — a remote party with its own latency, its own outages and its
 * own opinion about how fast anybody may send. One worker doing both would
 * make a slow provider into a stalled dispatch queue.
 *
 * ## What one tick does, and what it refuses to do
 *
 * It claims due rows with a durable lease (ADR-050), and for each one:
 *
 *   1. **re-checks the quiet window.** The window was already applied when the
 *      row was written; it is checked again because a row can come due early
 *      after a clock shift, and because a person may have set a window since.
 *      A deferral is not an attempt: nothing is recorded against the delivery
 *      but a new due time.
 *   2. **renders from the stored template version**, not from the code
 *      catalogue. The delivery cites `(templateKey, version)`, and rendering
 *      from anything else would make that citation a lie the moment the
 *      catalogue moved on.
 *   3. **refreshes preferences, renews the lease, checks quiet hours, then sends
 *      and records.** A row marked sent
 *      before the send is a message this platform claims to have delivered
 *      without evidence. The cost of this order is stated in `claimSendable` —
 *      a crash between the two sends the message twice.
 *
 * ## What is not built here, and is not claimed
 *
 * ADR § 7 also names a per-channel circuit breaker and an outbound rate limit.
 * Neither is in NTF-004's acceptance criteria and neither is built. The
 * deviation is recorded in the implementation plan § 5 rather than implied by
 * a half-written class.
 */
@Injectable()
export class MailWorker implements OnApplicationShutdown {
  // Inherited by safe Prisma queries/callbacks, including late success and rejection.
  private readonly boundary = new WorkerBoundary((message) => this.logger.warn(message));
  private timer?: NodeJS.Timeout;
  private inFlight?: Promise<void>;
  private stopped = false;
  /** The one stop per process; later calls join it. */
  private stopping?: Promise<void>;

  constructor(
    private readonly repository: NotificationRepository,
    private readonly mail: MailChannel,
    private readonly publisher: EventPublisher,
    private readonly readTemplate: TemplateReader,
    private readonly options: MailWorkerOptions,
    private readonly logger: ScrubbedLogger,
  ) {}

  start(): void {
    if (this.timer || this.stopped) return;
    this.timer = setInterval(() => void this.tickGuarded(), this.options.pollIntervalMs);
    this.timer.unref?.();
  }

  async onApplicationShutdown(): Promise<void> {
    await this.stop();
  }

  /**
   * Stops polling at once and waits for the batch in flight — until
   * `deadlineAt` when the shutdown passes one (`OutboxShutdown`), else
   * for as long as it takes. One stop per process: a later call joins it.
   */
  stop(options: OutboxStopOptions = {}): Promise<void> {
    this.stopping ??= this.halt(options.deadlineAt);
    return this.stopping;
  }

  private async halt(deadlineAt: number | undefined): Promise<void> {
    this.stopped = true;
    this.boundary.stopAt(deadlineAt);
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    // A batch mid-flight finishes. Abandoning it would leave a row `SENDING`
    // with a live lease, which nobody may touch until that lease expires.
    const current = this.boundary.current;
    if (!current) return;
    if (deadlineAt === undefined) {
      await current;
      return;
    }
    // Past the shutdown's deadline it is abandoned all the same — the forced
    // exit would cut it off a moment later — and says so.
    if ((await withinDeadline(current, deadlineAt - Date.now())) === 'abandoned') {
      this.boundary.abandon();
      this.logger.warn(
        'Mail batch abandoned at shutdown deadline; submitted send is UNCONFIRMED. ' +
          'No late result is recorded; lease expiry may cause a duplicate send',
      );
    }
  }

  isRunning(): boolean {
    return this.timer !== undefined && !this.stopped;
  }

  private tickGuarded(): Promise<void> {
    if (this.inFlight || this.stopped) return Promise.resolve();
    const run = this.tick()
      .then(() => undefined)
      .catch((error: unknown) => {
        this.logger.error(`Mail tick failed: ${describe(error)}`);
      })
      .finally(() => {
        this.inFlight = undefined;
      });
    this.inFlight = run;
    return run;
  }

  /** One batch. Exposed so the suites can drive it instead of the timer. */
  tick(): Promise<number> {
    return this.boundary.run(() => this.runTick());
  }

  private async runTick(): Promise<number> {
    let processed = 0;
    const claimed = claimWhenReady(
      this.options.batchSize,
      () => this.stopped,
      () => this.repository.claimSendable(this.options.owner, 1, this.options.leaseSeconds),
      this.options,
      () => this.logger.warn('Claim acknowledgement left insufficient lease; waiting for expiry'),
    );
    for await (const delivery of claimed) {
      if (this.stopped) break;
      await runWithContext(
        createSystemContext({
          correlationId: delivery.correlationId,
          organizationId: delivery.organizationId,
          callerService: SERVICE_NAME,
        }),
        async () => this.sendOne(delivery),
      );
      processed += 1;
    }

    return processed;
  }

  sendOne(delivery: SendableDelivery): Promise<void> {
    return this.boundary.run(() => this.processOne(delivery));
  }

  private async processOne(delivery: SendableDelivery): Promise<void> {
    this.boundary.assertActive();
    const now = this.options.now?.() ?? new Date();

    // 1 — is this person asleep?
    const window = await this.readQuietWindowOrDefer(delivery);
    if (window === undefined) return;
    const quiet = applyQuietHours(now, delivery.severity, window);
    if (quiet.deferred && quiet.scheduledFor) {
      return this.deferForQuietHours(delivery, quiet.scheduledFor);
    }

    // 2 — what exactly are we sending?
    let template: EmailTemplate;
    try {
      template = await this.loadTemplate(delivery);
    } catch (error) {
      this.boundary.assertActive();
      // Only a confirmed miss or invalid stored variables condemn the pinned
      // version. A failed read spends no send attempt, even on the last rung.
      if (!(error instanceof EmailRenderError || error instanceof ZodError)) {
        return this.deferUnavailableLookup(delivery, 'template');
      }

      this.logger.error(`Delivery ${delivery.id} template is missing or malformed`);
      await this.fail(delivery, now, MAIL_ERROR_CLASSES.TEMPLATE_MISSING, 'PERMANENT_FAILURE');
      return;
    }

    if (!delivery.email) {
      // Suppressed at dispatch when the snapshot was empty, so reaching here
      // means the snapshot was lost between then and now. Permanent: retrying
      // re-reads the same empty column.
      await this.fail(delivery, now, MAIL_ERROR_CLASSES.NO_ADDRESS, 'PERMANENT_FAILURE');
      return;
    }

    let rendered;
    try {
      rendered = renderEmail(template, (delivery.contextData ?? {}) as ContextData, {
        timezone: delivery.timezone,
        locale: delivery.locale,
      });
    } catch (error) {
      this.boundary.assertActive();
      // A template that cannot render will not render on the next attempt
      // either. Permanent, and attributable to the template rather than to the
      // event that produced the intent (ADR-054 § 9).
      this.logger.error(
        `Delivery ${delivery.id} cannot render ${delivery.templateKey}: ${describe(error)}`,
      );
      await this.fail(delivery, now, MAIL_ERROR_CLASSES.RENDER_FAILED, 'PERMANENT_FAILURE');
      return;
    }

    // The recipient may have changed preferences while the template was loading.
    // Finish this read before renewal so the claim check covers its latency too.
    const refreshedWindow = await this.readQuietWindowOrDefer(delivery);
    if (refreshedWindow === undefined) return;

    // The lookups can consume almost the entire lease. Budget from before
    // renewal so a slow acknowledgement cannot admit a stale send either.
    const renewalStarted = performance.now();
    let renewed: boolean;
    try {
      renewed = await workerOperation(() =>
        this.repository.renewMailClaim(delivery, this.options.leaseSeconds),
      );
    } catch {
      this.boundary.assertActive();
      this.logger.warn(`Delivery ${delivery.id} claim renewal unavailable; skipping send`);
      return;
    }
    if (!renewed || !hasClaimBudget(renewalStarted, this.options)) {
      this.logger.warn(`Delivery ${delivery.id} lacks a usable renewed lease; skipping send`);
      return;
    }

    // Renewal itself can cross a window boundary. Check the clock just before SMTP.
    const sendTime = this.options.now?.() ?? new Date();
    const beforeSend = applyQuietHours(sendTime, delivery.severity, refreshedWindow);
    if (beforeSend.deferred && beforeSend.scheduledFor) {
      return this.deferForQuietHours(delivery, beforeSend.scheduledFor);
    }

    const startedAt = new Date();
    const email = delivery.email;
    const result = await workerOperation(() =>
      this.mail.send({
        to: email,
        subject: rendered.subject,
        html: rendered.html,
        text: rendered.text,
      }),
    );
    const finishedAt = new Date();

    notificationMailAttemptsTotal.inc({ outcome: result.outcome });

    if (result.outcome === 'SENT') {
      const renderedHash = hashOf(rendered.subject, rendered.text);
      await this.settle(delivery, {
        outcome: 'SUCCESS',
        errorClass: null,
        startedAt,
        finishedAt,
        renderedHash,
        nextAttemptAt: null,
        publish: (tx) =>
          this.publisher.enqueue(tx, {
            eventName: NOTIFICATION_EVENTS.NOTIFICATION_SENT,
            aggregateId: delivery.id,
            organizationId: delivery.organizationId,
            payload: {
              deliveryId: delivery.id,
              intentId: delivery.intentId,
              channel: 'EMAIL',
              templateKey: delivery.templateKey,
              templateVersion: delivery.templateVersion,
              attemptNo: delivery.attemptCount + 1,
              renderedHash,
              organizationId: delivery.organizationId,
              userId: delivery.userId,
              occurredAt: finishedAt.toISOString(),
            },
          }),
      });
      return;
    }

    const isLast = delivery.attemptCount + 1 >= delivery.maxAttempts;
    const terminal = result.outcome === 'PERMANENT_FAILURE' || isLast;
    const nextAttemptAt = terminal
      ? null
      : new Date(
          Date.now() +
            jitteredDelaySeconds(delivery.attemptCount, this.options.backoffMaxSeconds) * 1000,
        );

    await this.settle(delivery, {
      outcome: result.outcome === 'PERMANENT_FAILURE' ? 'PERMANENT_FAILURE' : 'TRANSIENT_FAILURE',
      errorClass: result.failureReason,
      startedAt,
      finishedAt,
      nextAttemptAt,
      // Published once, at the end. A mail server that is briefly away would
      // otherwise fill the audit log with events about a message that arrives
      // five minutes later.
      publish: terminal
        ? (tx) =>
            this.publisher.enqueue(tx, {
              eventName: NOTIFICATION_EVENTS.NOTIFICATION_FAILED,
              aggregateId: delivery.id,
              organizationId: delivery.organizationId,
              payload: {
                deliveryId: delivery.id,
                intentId: delivery.intentId,
                channel: 'EMAIL',
                templateKey: delivery.templateKey,
                attempts: delivery.attemptCount + 1,
                errorClass: result.failureReason,
                finalStatus: result.outcome === 'PERMANENT_FAILURE' ? 'FAILED' : 'DEAD',
                organizationId: delivery.organizationId,
                userId: delivery.userId,
                occurredAt: finishedAt.toISOString(),
              },
            })
        : undefined,
    });
  }

  /** null means no window is configured. On a failed read, defer and return undefined. */
  private async readQuietWindowOrDefer(
    delivery: SendableDelivery,
  ): Promise<QuietWindow | null | undefined> {
    try {
      return await workerOperation(() =>
        this.repository.quietWindowFor(delivery.organizationId, delivery.userId),
      );
    } catch {
      await this.deferUnavailableLookup(delivery, 'quiet window');
      return undefined;
    }
  }

  private async deferForQuietHours(delivery: SendableDelivery, scheduledFor: Date): Promise<void> {
    const released = await this.repository.releaseUntil(delivery, scheduledFor, scheduledFor);
    if (released) {
      this.logger.info(
        `Delivery ${delivery.id} waits until ${scheduledFor.toISOString()}: quiet hours`,
      );
    }
  }

  private async deferUnavailableLookup(
    delivery: SendableDelivery,
    lookup: 'quiet window' | 'template',
  ): Promise<void> {
    this.boundary.assertActive();
    const retryAt = nextResolutionAt(delivery.attemptCount, this.options.backoffMaxSeconds);
    const message = `Delivery ${delivery.id} ${lookup} lookup unavailable; `;
    let released: boolean;
    try {
      released = await this.repository.releaseUntil(delivery, retryAt, null);
    } catch {
      this.boundary.assertActive();
      // The write may have committed. Leave recovery to the queue or lease expiry.
      this.logger.warn(message + 'deferral unconfirmed');
      return;
    }
    this.boundary.assertActive();
    this.logger.warn(
      message + (released ? `retry at ${retryAt.toISOString()}` : 'lease lost before deferral'),
    );
  }

  /**
   * The stored version, turned back into something the renderer accepts.
   *
   * Exact locale, then `fa-IR`, then a permanent failure — never a
   * half-translated message (ADR § 10.4).
   */
  private async loadTemplate(delivery: SendableDelivery): Promise<EmailTemplate> {
    const found = await workerOperation(() =>
      this.readTemplate(delivery.templateKey, delivery.templateVersion, delivery.locale),
    );
    if (found) return found;

    if (delivery.locale !== FALLBACK_LOCALE) {
      const fallback = await workerOperation(() =>
        this.readTemplate(delivery.templateKey, delivery.templateVersion, FALLBACK_LOCALE),
      );
      if (fallback) return fallback;
    }

    throw new EmailRenderError(
      delivery.templateKey,
      'NO_TEMPLATE_FOR_LOCALE',
      `${delivery.locale} and ${FALLBACK_LOCALE} both missing at version ${delivery.templateVersion}`,
    );
  }

  private async fail(
    delivery: SendableDelivery,
    startedAt: Date,
    errorClass: string,
    outcome: 'PERMANENT_FAILURE',
  ): Promise<void> {
    const finishedAt = new Date();
    notificationMailAttemptsTotal.inc({ outcome: 'PERMANENT_FAILURE' });
    await this.settle(delivery, {
      outcome,
      errorClass,
      startedAt,
      finishedAt,
      nextAttemptAt: null,
      publish: (tx) =>
        this.publisher.enqueue(tx, {
          eventName: NOTIFICATION_EVENTS.NOTIFICATION_FAILED,
          aggregateId: delivery.id,
          organizationId: delivery.organizationId,
          payload: {
            deliveryId: delivery.id,
            intentId: delivery.intentId,
            channel: 'EMAIL',
            templateKey: delivery.templateKey,
            attempts: delivery.attemptCount + 1,
            errorClass,
            finalStatus: 'FAILED',
            organizationId: delivery.organizationId,
            userId: delivery.userId,
            occurredAt: finishedAt.toISOString(),
          },
        }),
    });
  }

  /**
   * Retry only the fenced transaction once. A rollback leaves SENDING with
   * our token. A commit clears it, so even a lost acknowledgement cannot
   * write a second attempt or outbox event. A subsequent fence rejection
   * cannot distinguish that commit from takeover by another worker.
   */
  private async recordAccepted(
    attempt: Parameters<NotificationRepository['settleAttempt']>[0],
  ): Promise<'SENT'> {
    const record = () => workerOperation(() => this.repository.settleAttempt(attempt));
    const unconfirmed = () =>
      RastaError.internal(
        `Delivery ${attempt.delivery.id} accepted by SMTP; settlement UNCONFIRMED`,
      );
    let reported;
    try {
      reported = await record();
    } catch (error) {
      this.boundary.assertActive();
      if (error instanceof LeaseLostError) throw error;
      this.logger.warn(
        `Delivery ${attempt.delivery.id} accepted by SMTP; retrying settlement only`,
      );
      try {
        reported = await record();
      } catch {
        this.boundary.assertActive();
        throw unconfirmed();
      }
    }
    if (reported !== 'SENT') throw unconfirmed();
    return reported;
  }

  private async settle(
    delivery: SendableDelivery,
    input: {
      outcome: 'SUCCESS' | 'TRANSIENT_FAILURE' | 'PERMANENT_FAILURE';
      errorClass: string | null;
      startedAt: Date;
      finishedAt: Date;
      renderedHash?: string;
      nextAttemptAt: Date | null;
      publish?: (tx: ExtendedPrismaClient) => Promise<unknown>;
    },
  ): Promise<void> {
    try {
      const attempt = { delivery, ...input };
      const reported =
        input.outcome === 'SUCCESS'
          ? await this.recordAccepted(attempt)
          : await this.repository.settleAttempt(attempt);

      if (reported === 'SENT') {
        notificationDeliveriesTotal.inc({ channel: 'EMAIL', status: 'SENT' });
        this.logger.info(`Delivery ${delivery.id} sent on attempt ${delivery.attemptCount + 1}`);
        return;
      }
      if (reported === 'RETRY') {
        this.logger.warn(
          `Delivery ${delivery.id} attempt ${delivery.attemptCount + 1} failed ` +
            `(${input.errorClass}); retry at ${input.nextAttemptAt?.toISOString() ?? 'unset'}`,
        );
        return;
      }

      notificationDeliveriesTotal.inc({ channel: 'EMAIL', status: reported });
      if (reported === 'DEAD') {
        // The signal an operator is alerted on. A dead delivery is a person
        // who was meant to be told something and was not.
        notificationMailDeadTotal.inc({ error_class: input.errorClass ?? 'UNKNOWN' });
      }
      this.logger.error(
        `Delivery ${delivery.id} is ${reported} after ${delivery.attemptCount + 1} attempts ` +
          `(${input.errorClass})`,
      );
    } catch (error) {
      this.boundary.assertActive();
      if (error instanceof LeaseLostError) {
        // Another worker took the row over while this one was talking to the
        // mail server. Its attempt is not recorded, deliberately: an attempt
        // written by a worker that no longer owns the row is a second opinion
        // in an append-only table.
        this.logger.warn(
          input.outcome === 'SUCCESS'
            ? `Delivery ${delivery.id} accepted by SMTP; lease lost, settlement UNCONFIRMED`
            : `Delivery ${delivery.id} lease was taken over before its attempt landed`,
        );
        return;
      }
      throw error;
    }
  }
}

/**
 * What was sent, as a fingerprint.
 *
 * The subject and the plain-text body, separated by a byte neither can
 * contain, so a subject ending where a body begins cannot collide with the
 * other way round. The HTML part is not hashed: it is the same content in a
 * wrapper this repository generates, and including it would make the hash
 * change when the stylesheet did.
 */
function hashOf(subject: string, text: string): string {
  return createHash('sha256').update(subject).update('\x00').update(text).digest('hex');
}

function describe(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}
