import { Injectable } from '@nestjs/common';
import {
  createSystemContext,
  getOrganizationId,
  RastaError,
  runUnscoped,
  runWithContext,
} from '@rasta/nest-common';
import { Prisma, type NotificationIntent } from '../generated/prisma';
import { PrismaService, type ExtendedPrismaClient } from '../prisma/prisma.service';
import {
  DISPATCH_TRANSACTION_TIMEOUT_MS,
  DISPATCH_TRANSACTION_MAX_WAIT_MS,
  INGEST_TRANSACTION_TIMEOUT_MS,
} from '../config/operation-budgets';
import { SERVICE_NAME } from '../config/env';
import type { ShipmentCursorStore } from '../intake/shipment-intake-caller';
import { SHIPMENT_CURSOR_REASON, withShipmentCursor } from './shipment-cursor';
import { newId, type IntentInput } from '../intake/intake';
import { rulesByKey, rulesForProfile, type ActiveRules } from '../rules/rules';
import type { RenderedInApp } from '../rules/render';
import { applyQuietHours } from '../channels/quiet-hours';
import { DISCARD_REASONS, SUPPRESSION_REASONS } from '../observability/metrics';
import {
  resolvePreference,
  type ChannelDefaults,
  type PreferenceRow,
  type RuleFacts,
} from '../preferences/precedence';

/**
 * Every write this service makes, and the two invariants each one protects.
 *
 * **Ingest is one transaction.** The idempotency marker, the semantic dedupe
 * decision and the intent row commit together or not at all. A crash between
 * them would either notify twice or mark an event processed that produced
 * nothing, and the second is the one nobody notices (AGENTS.md A-09).
 *
 * **Dispatch is one fenced transaction.** The claim token taken by
 * `claimPending` is checked again inside the write that spends it. A worker
 * whose lease expired while it waited on identity-service finds its fence
 * refused, the transaction rolls back, and the worker that took the lease over
 * does the work instead — the ADR-050 shape, so the platform has one
 * concurrency pattern rather than two. The unique constraint on
 * `(intent, user, channel)` is the last line if both somehow reach the table.
 */

export const DISPATCHER_CONSUMER = 'notification-service.dispatcher';

/** What one ingestion attempt did. */
export type IngestOutcome =
  | { readonly kind: 'CREATED' }
  | { readonly kind: 'DUPLICATE_EVENT' }
  | { readonly kind: 'DEDUPED'; readonly seenCount: number }
  | { readonly kind: 'DISCARDED_STALE' };

export interface ResolvedRecipient {
  readonly userId: string;
  readonly role: string;
  /** Snapshotted at resolution time; null when identity holds no address. */
  readonly email: string | null;
}

/** A render failure recorded against every delivery rather than any event. */
export interface RenderFailure {
  readonly errorClass: string;
}

/**
 * What one dispatch wrote, counted per channel.
 *
 * Deliberately not one `suppressed` number across both channels: a person who
 * turned email off and still has their in-app notification is one suppression
 * and one delivery, and a single counter makes that indistinguishable from
 * somebody who received nothing at all.
 */
export interface DispatchSummary {
  /** Every delivery row written, both channels, whatever their status. */
  readonly deliveries: number;
  /** In-app rows a person can actually see. */
  readonly inApp: number;
  readonly inAppSuppressed: number;
  readonly emailQueued: number;
  readonly emailSuppressed: number;
  /** Of the queued ones, how many wait for a quiet window to end. */
  readonly emailDeferred: number;
}

/**
 * One email delivery, with everything the sender needs and nothing else.
 *
 * Flat and joined at claim time rather than loaded through relations: the
 * worker holds a lease while it works, and three round trips per message is
 * three chances for the lease to expire mid-send.
 */
export interface SendableDelivery {
  readonly id: string;
  readonly organizationId: string;
  readonly userId: string;
  readonly intentId: string;
  readonly templateKey: string;
  readonly templateVersion: number;
  readonly attemptCount: number;
  readonly maxAttempts: number;
  readonly claimToken: string;
  /** From the resolution snapshot. Null only if the snapshot itself is missing. */
  readonly email: string | null;
  readonly locale: string;
  readonly timezone: string;
  readonly severity: 'INFO' | 'WARNING' | 'CRITICAL';
  readonly ruleKey: string;
  readonly contextData: unknown;
  readonly correlationId: string;
}

/** Thrown when the fence refuses: another worker holds this intent now. */
export class LeaseLostError extends Error {
  constructor(readonly intentId: string) {
    super(`Lease on ${intentId} was lost before the write committed`);
    this.name = 'LeaseLostError';
  }
}

type IntentClaim = Pick<NotificationIntent, 'id' | 'claimToken'>;

function pendingClaimWhere({
  id,
  claimToken,
}: IntentClaim): Prisma.NotificationIntentWhereInput | null {
  // Prisma can omit undefined filters, and null would match unclaimed intents.
  // Check for whitespace without changing the token used for exact comparison.
  if (typeof claimToken !== 'string' || claimToken.trim().length === 0) return null;
  return { id, claimToken, status: 'PENDING' };
}

const IN_APP = 'IN_APP' as const;
const EMAIL = 'EMAIL' as const;
/** In-app delivery is a database insert: one attempt, no retry ladder. */
const IN_APP_MAX_ATTEMPTS = 1;
/**
 * Six attempts for email: the five waits of ADR-054 § 7 — 1s, 5s, 30s, 2m,
 * 10m — and the attempt each one leads to. `ck_delivery_dead_exhausted`
 * refuses a `DEAD` row before they are spent, so this number and that ladder
 * cannot drift apart without the database saying so.
 */
export const EMAIL_MAX_ATTEMPTS = 6;

const DAY_MS = 24 * 60 * 60 * 1000;

/** A partial insert must roll back the fenced DISPATCHED update as well. */
async function insertDispatchBatch<Row>(
  rows: Row[],
  insert: (data: Row[]) => Promise<Prisma.BatchPayload>,
): Promise<void> {
  if (rows.length === 0) return;
  const { count } = await insert(rows);
  if (count !== rows.length) {
    throw RastaError.internal('Unexpected notification dispatch insertion count');
  }
}

/**
 * Bounds on the two transactions, stated rather than inherited.
 *
 * Prisma waits two seconds for a connection by default. A sweep burst hands
 * the consumer hundreds of envelopes in a row and the concurrency suite hands
 * it fifty at once; queueing for a pooled connection is the expected state in
 * both, not a fault, so the wait is widened. The transaction ceiling stays
 * well below the consumer's poll interval, so a genuinely stuck write fails
 * its poll and is retried by at-least-once delivery rather than holding a
 * connection indefinitely.
 */
const INGEST_TRANSACTION = { maxWait: 15_000, timeout: INGEST_TRANSACTION_TIMEOUT_MS } as const;
const DISPATCH_TRANSACTION = {
  maxWait: DISPATCH_TRANSACTION_MAX_WAIT_MS,
  timeout: DISPATCH_TRANSACTION_TIMEOUT_MS,
} as const;

@Injectable()
export class NotificationRepository {
  private readonly activeRuleKeys: string[];

  constructor(
    private readonly prisma: PrismaService,
    rules: ActiveRules = rulesForProfile(),
  ) {
    // Filter both queues before LIMIT so paused work cannot starve enabled rules.
    this.activeRuleKeys = [...rulesByKey(rules).keys()];
  }

  // =========================================================================
  // Ingest — the consumer's write
  // =========================================================================

  /** ADR-056 § 6. The owner cursor and any consignee notice commit together. */
  shipmentCursors(dedupeRetentionDays: number): ShipmentCursorStore {
    return {
      transaction: (scope, work) =>
        this.prisma.transaction(
          (tx) =>
            withShipmentCursor(tx, scope, work, async (audit, dispatch) => {
              // A single marker for the original event, including dispatch
              // where the owner audit has its own derived receipt ID.
              if (!(await this.markProcessed(tx, dispatch?.sourceEventId ?? audit.sourceEventId))) {
                throw RastaError.internal('Shipment event receipt conflict');
              }
              await this.createIntent(tx, audit, 'SUPPRESSED');
              if (!dispatch) return;
              const outcome = await runWithContext(
                createSystemContext({
                  organizationId: dispatch.organizationId,
                  correlationId: dispatch.correlationId,
                  callerService: SERVICE_NAME,
                }),
                // Ordering was checked under the owner lock. An unrelated owner
                // can dispatch the same shipment ID to this consignee.
                () => this.insertPending(tx, dispatch, dedupeRetentionDays),
              );
              // An accepted transition has no previous dispatch. Never advance
              // its cursor if an unrelated event or receipt collided.
              if (outcome.kind !== 'CREATED') {
                throw RastaError.internal('Shipment dispatch receipt conflict');
              }
            }),
          INGEST_TRANSACTION,
        ),
    };
  }

  /**
   * Runs inside the recipient tenant context established by the dispatcher,
   * so every model write below is scoped by the guard and the raw
   * statements name the organization explicitly.
   */
  async ingest(intent: IntentInput, dedupeRetentionDays: number): Promise<IngestOutcome> {
    return this.prisma.transaction(async (tx) => {
      if (!(await this.markProcessed(tx, intent.sourceEventId))) return { kind: 'DUPLICATE_EVENT' };

      // Staleness guard (ADR-054 § 8). If a later position on the same
      // stream already produced an intent, this is an older state of it.
      if (intent.sourceStreamSeq !== null && (await this.isStale(tx, intent))) {
        await this.createIntent(tx, intent, 'DISCARDED');
        return { kind: 'DISCARDED_STALE' };
      }
      return this.insertPending(tx, intent, dedupeRetentionDays);
    }, INGEST_TRANSACTION);
  }

  private async markProcessed(tx: ExtendedPrismaClient, eventId: string): Promise<boolean> {
    // Layer 1 — this exact message. ON CONFLICT rather than a catch: a
    // unique-violation aborts the whole transaction in PostgreSQL, and the
    // consumer needs "already done" to be a result, not an exception.
    const marked = await tx.$queryRaw<{ event_id: string }[]>`
        INSERT INTO "processed_event" ("event_id", "consumer_name")
        VALUES (${eventId}, ${DISPATCHER_CONSUMER})
        ON CONFLICT DO NOTHING
        RETURNING "event_id"
      `;
    return marked.length === 1;
  }

  private async insertPending(
    tx: ExtendedPrismaClient,
    intent: IntentInput,
    dedupeRetentionDays: number,
  ): Promise<IngestOutcome> {
    // Layer 2 — the same fact. One statement decides "fresh window or
    // repeat" and, when the window has expired, reopens it for this intent.
    // The foreign key to the intent is deferred to commit, which is what
    // lets this run before the intent row exists.
    // `last_seen_at` is written as a running maximum, not as a bare `now()`.
    //
    // `now()` is `transaction_timestamp()`: fixed when the transaction
    // began, constant for its whole life, and unrelated to when this
    // statement actually runs. Conflicting ingests serialize on
    // `dedupe_key` in commit order, which is not the order they began in,
    // so a transaction that began earlier can reach `DO UPDATE` after a
    // later one has already inserted the row — writing a `last_seen_at`
    // that precedes the `first_seen_at` beside it and tripping
    // `ck_dedupe_window_ordered` (SQLSTATE 23514).
    //
    // `GREATEST` makes the invariant hold by construction in both branches,
    // without assuming the clock moves forward:
    //   repeat  `first_seen_at` is unchanged, and the stored
    //           `last_seen_at` already dominates it, so the maximum does too.
    //   reopen  `first_seen_at` becomes `now()`, which the maximum
    //           dominates by definition.
    // That independence from clock monotonicity is why this is preferred to
    // `clock_timestamp()`, which would also be re-evaluated separately in
    // each of the four window tests below and could decide them
    // inconsistently.
    //
    // Start expiry from the same transaction time as first_seen_at on
    // insert and reopen (EXCLUDED.expires_at). A fixed 24 hours keeps
    // retention independent of daylight-saving changes in the session zone.
    const decided = await tx.$queryRaw<{ fresh: boolean; seen_count: number }[]>`
        INSERT INTO "notification_dedupe"
          ("dedupe_key", "organization_id", "intent_id", "first_seen_at", "last_seen_at", "seen_count", "expires_at")
        VALUES
          (${intent.dedupeKey}, ${intent.organizationId}, ${intent.id}, now(), now(), 1,
           now() + ${dedupeRetentionDays} * INTERVAL '24 hours')
        ON CONFLICT ("dedupe_key") DO UPDATE SET
          -- GREATEST, not bare now() -- see the note above this statement.
          "last_seen_at"  = GREATEST("notification_dedupe"."last_seen_at", now()),
          "seen_count"    = CASE WHEN "notification_dedupe"."expires_at" <= now()
                                 THEN 1 ELSE "notification_dedupe"."seen_count" + 1 END,
          "first_seen_at" = CASE WHEN "notification_dedupe"."expires_at" <= now()
                                 THEN now() ELSE "notification_dedupe"."first_seen_at" END,
          "intent_id"     = CASE WHEN "notification_dedupe"."expires_at" <= now()
                                 THEN EXCLUDED."intent_id" ELSE "notification_dedupe"."intent_id" END,
          "expires_at"    = CASE WHEN "notification_dedupe"."expires_at" <= now()
                                 THEN EXCLUDED."expires_at" ELSE "notification_dedupe"."expires_at" END
        WHERE "notification_dedupe"."organization_id" = EXCLUDED."organization_id"
        RETURNING ("intent_id" = ${intent.id}) AS "fresh", "seen_count"
      `;

    const decision = decided[0];
    if (!decision) {
      // A cross-tenant collision skips the update and RETURNING. Roll back the event marker too.
      throw RastaError.internal(
        'Notification dedupe window did not match the incoming organization',
      );
    }
    if (!decision.fresh) {
      return { kind: 'DEDUPED', seenCount: decision.seen_count };
    }

    await this.createIntent(tx, intent, 'PENDING');
    return { kind: 'CREATED' };
  }

  private async createIntent(
    tx: ExtendedPrismaClient,
    intent: IntentInput,
    status: 'PENDING' | 'DISCARDED' | 'SUPPRESSED',
  ): Promise<void> {
    const terminalReason =
      status === 'SUPPRESSED'
        ? SHIPMENT_CURSOR_REASON
        : status === 'DISCARDED'
          ? DISCARD_REASONS.STALE_STREAM_SEQ
          : null;
    const created = await tx.notificationIntent.create({
      data: {
        ...toIntentRow(intent),
        status,
        terminalReason,
        // Null makes a pending intent due immediately by the database clock.
        nextResolutionAt: null,
      },
      select: {
        id: true,
        organizationId: true,
        sourceEventId: true,
        sourceEventName: true,
        sourceTopic: true,
        sourcePartitionKey: true,
        sourceStreamSeq: true,
        dedupeKey: true,
        status: true,
        terminalReason: true,
        nextResolutionAt: true,
      },
    });

    // Reject inside the transaction so the event marker cannot suppress a retry.
    if (
      !created ||
      created.id !== intent.id ||
      created.organizationId !== intent.organizationId ||
      created.sourceEventId !== intent.sourceEventId ||
      created.sourceEventName !== intent.sourceEventName ||
      created.sourceTopic !== intent.sourceTopic ||
      created.sourcePartitionKey !== intent.sourcePartitionKey ||
      created.sourceStreamSeq !== intent.sourceStreamSeq ||
      created.dedupeKey !== intent.dedupeKey ||
      created.status !== status ||
      created.terminalReason !== terminalReason ||
      created.nextResolutionAt !== null
    ) {
      throw RastaError.internal('Unexpected notification intent creation result');
    }
  }

  private async isStale(tx: ExtendedPrismaClient, intent: IntentInput): Promise<boolean> {
    const rows = await tx.$queryRaw<{ max_seq: bigint | null }[]>`
      SELECT max("source_stream_seq") AS "max_seq"
        FROM "notification_intent"
       WHERE "organization_id" = ${intent.organizationId}
         AND "source_topic" = ${intent.sourceTopic}
         AND "source_partition_key" = ${intent.sourcePartitionKey}
         AND "subject_id" = ${intent.subjectId}
    `;
    const maxSeq = rows[0]?.max_seq ?? null;
    return maxSeq !== null && intent.sourceStreamSeq !== null && maxSeq > intent.sourceStreamSeq;
  }

  // =========================================================================
  // Resolution worker — claim, defer, suppress, dispatch
  // =========================================================================

  /**
   * Leases up to `batchSize` due intents to `owner` for `leaseSeconds`.
   *
   * `FOR UPDATE SKIP LOCKED` makes concurrent workers pick disjoint rows; the
   * lease makes the pick survive the transaction, which a row lock alone does
   * not (D-026). A row whose lease expired is claimable again — that is how a
   * crashed worker's work is picked up.
   *
   * Runs across every tenant by construction: the worker has no tenant until
   * it has a row. Each claimed intent is then processed inside its own
   * organization's context, and the guard scopes everything from there.
   */
  async claimPending(
    owner: string,
    batchSize: number,
    leaseSeconds: number,
  ): Promise<NotificationIntent[]> {
    return runUnscoped(
      'the resolution worker claims due intents across tenants; each is processed in its own tenant context',
      async () => {
        const claimed = await this.prisma.client.$queryRaw<
          { id: string; organizationId: string; claimToken: string }[]
        >`
          WITH "candidates" AS (
            SELECT "id", "organization_id"
              FROM "notification_intent"
             WHERE "status" = 'PENDING'
               AND "rule_key" = ANY(${this.activeRuleKeys}::text[])
               AND ("next_resolution_at" IS NULL OR "next_resolution_at" <= now())
               AND ("claim_expires_at" IS NULL OR "claim_expires_at" <= now())
             ORDER BY "next_resolution_at" ASC NULLS FIRST, "created_at" ASC
             LIMIT ${batchSize}
               FOR UPDATE SKIP LOCKED
          )
          UPDATE "notification_intent" AS "i"
             SET "claim_token"      = gen_random_uuid()::text,
                 "claim_owner"      = ${owner},
                 "claim_expires_at" = now() + make_interval(secs => ${leaseSeconds}),
                 "updated_at"       = now()
            FROM "candidates"
           WHERE "i"."id" = "candidates"."id"
             AND "i"."organization_id" = "candidates"."organization_id"
          RETURNING "i"."id", "i"."organization_id" AS "organizationId",
                    "i"."claim_token" AS "claimToken"
        `;
        if (claimed.length === 0) return [];
        // A successor may have reclaimed or completed an intent since the UPDATE.
        // Match each issued token with its own intent and tenant on reload.
        return this.prisma.client.notificationIntent.findMany({
          where: { status: 'PENDING', OR: claimed },
          orderBy: [{ nextResolutionAt: { sort: 'asc', nulls: 'first' } }, { createdAt: 'asc' }],
        });
      },
    );
  }

  /**
   * Hands a claimed intent back for a later attempt. Fenced: a worker that
   * lost its lease changes nothing.
   */
  async deferResolution(
    intent: IntentClaim,
    errorClass: string,
    nextResolutionAt: Date,
  ): Promise<boolean> {
    const where = pendingClaimWhere(intent);
    if (!where) return false;
    const result = await this.prisma.client.notificationIntent.updateMany({
      where,
      data: {
        resolutionAttempts: { increment: 1 },
        lastResolutionError: errorClass,
        nextResolutionAt,
        claimToken: null,
        claimOwner: null,
        claimExpiresAt: null,
      },
    });
    return result.count === 1;
  }

  /** Terminal, by decision: nobody is entitled, and the row says so. */
  async suppress(intent: IntentClaim, reason: string): Promise<boolean> {
    const where = pendingClaimWhere(intent);
    if (!where) return false;
    const result = await this.prisma.client.notificationIntent.updateMany({
      where,
      data: {
        status: 'SUPPRESSED',
        terminalReason: reason,
        resolvedAt: new Date(),
        nextResolutionAt: null,
        claimToken: null,
        claimOwner: null,
        claimExpiresAt: null,
      },
    });
    return result.count === 1;
  }

  /**
   * The dispatch write: snapshot, deliveries, attempts and the rows a person
   * sees, in one transaction fenced on the claim.
   *
   * The two channels leave this transaction in different states, and that
   * asymmetry is the design rather than an accident of implementation.
   *
   *   `IN_APP`  the delivery *is* the insert, so the row is written already
   *             `SENT` with its one `SUCCESS` attempt — invariant 1 holds from
   *             the moment it exists. A render failure writes `FAILED` with a
   *             `PERMANENT_FAILURE` attempt and no in-app row: the event was
   *             fine and the template was not (ADR-054 § 9).
   *   `EMAIL`   the row is written `QUEUED` with zero attempts and a due time.
   *             Nothing is sent here. A mail server is a remote party with its
   *             own latency and its own outages, and holding a database
   *             transaction open across one is how a slow provider becomes a
   *             connection-pool outage (ADR § 7).
   *
   * Quiet hours are applied here rather than at send time because the decision
   * belongs with the row: `scheduledFor` records *why* a delivery is not due
   * yet, and the worker re-checks the window before it sends anyway.
   */
  async dispatch(input: {
    intent: NotificationIntent;
    recipients: readonly ResolvedRecipient[];
    rendered: RenderedInApp | RenderFailure;
    templateVersion: number;
    inAppTtlDays: number;
    /**
     * What the preference ladder needs to know about the rule that fired
     * (NTF-003, ADR-054 § 5). Passed in rather than looked up here, so this
     * repository stays a writer and the rule catalogue stays the caller's.
     */
    rule: RuleFacts;
    /** The channel defaults of ADR-054 § 5 — configuration, not a constant. */
    channelDefaults: ChannelDefaults;
    /**
     * The email text this rule renders, or null when it has none.
     *
     * Null is not "skip email": it writes a suppressed row naming
     * `NO_EMAIL_TEMPLATE`, because a rule added without email text would
     * otherwise produce a silence indistinguishable from an outage.
     */
    emailTemplate: { key: string; version: number } | null;
  }): Promise<DispatchSummary> {
    const { intent, recipients, rendered } = input;
    const where = pendingClaimWhere(intent);
    if (!where) throw new LeaseLostError(intent.id);
    const now = new Date();
    const failure = 'errorClass' in rendered ? rendered : null;
    const content = 'errorClass' in rendered ? null : rendered;

    return this.prisma.transaction(async (tx) => {
      const fenced = await tx.notificationIntent.updateMany({
        where,
        data: {
          status: 'DISPATCHED',
          resolvedAt: now,
          dispatchedAt: now,
          nextResolutionAt: null,
          claimToken: null,
          claimOwner: null,
          claimExpiresAt: null,
        },
      });
      if (fenced.count !== 1) throw new LeaseLostError(intent.id);

      const resolutions: Prisma.RecipientResolutionCreateManyInput[] = [];
      const deliveries: Prisma.NotificationDeliveryCreateManyInput[] = [];
      const attempts: Prisma.DeliveryAttemptCreateManyInput[] = [];
      const inApp: Prisma.InAppNotificationCreateManyInput[] = [];
      let inAppSuppressed = 0;
      let emailSuppressed = 0;
      let emailQueued = 0;
      let emailDeferred = 0;

      const userIds = recipients.map((recipient) => recipient.userId);

      // One read for the whole dispatch rather than one per recipient per
      // layer. Preferences are per tenant, so this is already scoped to the
      // intent's organization by the guard as well as by the predicate. Both
      // channels are read in the same statement: the ladder filters by channel
      // itself, and two queries would be two round trips for one decision.
      const preferenceRows = await tx.notificationPreference.findMany({
        where: { organizationId: intent.organizationId, userId: { in: userIds } },
        select: { userId: true, scope: true, scopeKey: true, channel: true, enabled: true },
      });
      const preferencesByUser = new Map<string, PreferenceRow[]>();
      for (const stored of preferenceRows) {
        const own = preferencesByUser.get(stored.userId) ?? [];
        own.push(stored);
        preferencesByUser.set(stored.userId, own);
      }

      // Quiet windows, read once for the same reason.
      const quietRows = await tx.notificationQuietHours.findMany({
        where: { organizationId: intent.organizationId, userId: { in: userIds } },
        select: { userId: true, startMinute: true, endMinute: true, timezone: true },
      });
      const quietByUser = new Map(quietRows.map((row) => [row.userId, row]));

      for (const recipient of recipients) {
        const deliveryId = newId('delivery');

        // The resolution is written whichever way the ladder falls. It records
        // that this person *was* entitled to the notification, which stays true
        // even when they have asked not to receive it — and without it a
        // suppressed delivery would have no explanation of why it existed.
        resolutions.push({
          id: newId('resolution'),
          intentId: intent.id,
          organizationId: intent.organizationId,
          userId: recipient.userId,
          resolvedRole: recipient.role,
          // Snapshotted at resolution, never read again from identity: a
          // message has to be answerable for where it went, and an address
          // looked up at send time answers a different question than the one
          // the notification was resolved against (ADR-054 § 2).
          emailSnapshot: recipient.email,
          resolvedAt: now,
          resolutionSource: 'IDENTITY_API',
        });

        // --- the email half, decided but not sent -------------------------
        const emailDecision = resolvePreference(
          preferencesByUser.get(recipient.userId) ?? [],
          input.rule,
          EMAIL,
          input.channelDefaults,
        );
        const emailSuppression = !emailDecision.enabled
          ? emailDecision.suppressionReason
          : !input.emailTemplate
            ? SUPPRESSION_REASONS.NO_EMAIL_TEMPLATE
            : !recipient.email
              ? SUPPRESSION_REASONS.NO_ADDRESS
              : null;

        const emailDeliveryId = newId('delivery');
        if (emailSuppression) {
          emailSuppressed += 1;
          deliveries.push({
            id: emailDeliveryId,
            intentId: intent.id,
            organizationId: intent.organizationId,
            userId: recipient.userId,
            channel: EMAIL,
            status: 'SUPPRESSED',
            templateKey: input.emailTemplate?.key ?? intent.templateKey,
            templateVersion: input.emailTemplate?.version ?? input.templateVersion,
            attemptCount: 0,
            maxAttempts: EMAIL_MAX_ATTEMPTS,
            suppressionReason: emailSuppression,
          });
        } else {
          const quiet = quietByUser.get(recipient.userId);
          const { scheduledFor, deferred } = applyQuietHours(
            now,
            intent.severity,
            quiet
              ? {
                  startMinute: quiet.startMinute,
                  endMinute: quiet.endMinute,
                  timezone: quiet.timezone,
                }
              : null,
          );
          if (deferred) emailDeferred += 1;
          emailQueued += 1;

          deliveries.push({
            id: emailDeliveryId,
            intentId: intent.id,
            organizationId: intent.organizationId,
            userId: recipient.userId,
            channel: EMAIL,
            status: 'QUEUED',
            // `input.emailTemplate` is non-null here: a null one produced a
            // suppressed row above.
            templateKey: (input.emailTemplate as { key: string; version: number }).key,
            templateVersion: (input.emailTemplate as { key: string; version: number }).version,
            attemptCount: 0,
            maxAttempts: EMAIL_MAX_ATTEMPTS,
            scheduledFor,
            nextAttemptAt: scheduledFor ?? now,
          });
        }

        // --- the in-app half, decided and delivered in the same breath -----
        const decision = resolvePreference(
          preferencesByUser.get(recipient.userId) ?? [],
          input.rule,
          IN_APP,
          input.channelDefaults,
        );

        if (!decision.enabled) {
          // Suppression is a decision, not a failure: zero attempts, a bounded
          // reason, and no in-app row (`ck_delivery_suppressed_shape`). The row
          // exists so the person can be told *why* nothing arrived, which is
          // the difference between a preference system and a silent drop.
          inAppSuppressed += 1;
          deliveries.push({
            id: deliveryId,
            intentId: intent.id,
            organizationId: intent.organizationId,
            userId: recipient.userId,
            channel: IN_APP,
            status: 'SUPPRESSED',
            templateKey: intent.templateKey,
            templateVersion: input.templateVersion,
            attemptCount: 0,
            maxAttempts: IN_APP_MAX_ATTEMPTS,
            suppressionReason: decision.suppressionReason,
          });
          continue;
        }

        deliveries.push({
          id: deliveryId,
          intentId: intent.id,
          organizationId: intent.organizationId,
          userId: recipient.userId,
          channel: IN_APP,
          status: failure ? 'FAILED' : 'SENT',
          templateKey: intent.templateKey,
          templateVersion: input.templateVersion,
          attemptCount: 1,
          maxAttempts: IN_APP_MAX_ATTEMPTS,
          lastErrorClass: failure ? failure.errorClass : null,
          sentAt: failure ? null : now,
        });

        attempts.push({
          id: newId('attempt'),
          deliveryId,
          organizationId: intent.organizationId,
          attemptNo: 1,
          outcome: failure ? 'PERMANENT_FAILURE' : 'SUCCESS',
          errorClass: failure ? failure.errorClass : null,
          startedAt: now,
          finishedAt: now,
        });

        if (content) {
          inApp.push({
            id: newId('inApp'),
            deliveryId,
            intentId: intent.id,
            organizationId: intent.organizationId,
            userId: recipient.userId,
            ruleKey: intent.ruleKey,
            severity: intent.severity,
            classification: intent.classification,
            subjectType: intent.subjectType,
            subjectId: intent.subjectId,
            title: content.title,
            body: content.body,
            actionPath: content.actionPath,
            occurredAt: intent.occurredAt,
            expiresAt: new Date(now.getTime() + input.inAppTtlDays * DAY_MS),
          });
        }
      }

      await insertDispatchBatch(resolutions, (data) => tx.recipientResolution.createMany({ data }));
      await insertDispatchBatch(deliveries, (data) => tx.notificationDelivery.createMany({ data }));
      await insertDispatchBatch(attempts, (data) => tx.deliveryAttempt.createMany({ data }));
      await insertDispatchBatch(inApp, (data) => tx.inAppNotification.createMany({ data }));

      return {
        deliveries: deliveries.length,
        inApp: inApp.length,
        inAppSuppressed,
        emailQueued,
        emailSuppressed,
        emailDeferred,
      };
    }, DISPATCH_TRANSACTION);
  }

  // =========================================================================
  // The email queue (NTF-004)
  // =========================================================================

  /**
   * Claims email deliveries that are due, across every tenant.
   *
   * The same shape as `claimPending` and for the same reasons (ADR-050): a
   * durable lease rather than a row lock, so the claim survives the
   * transaction and a crashed worker's rows become claimable again when the
   * lease runs out. `SENDING` is claimable too, and that is deliberate — a
   * worker that died between marking a row `SENDING` and recording its attempt
   * would otherwise leave it stuck there for ever.
   *
   * What this can cost is stated rather than hidden: a process that sent a
   * message and died before committing the attempt will send that message
   * again when the lease expires. The alternative — marking sent before
   * sending — loses messages instead, and a duplicate expiry reminder is a
   * smaller harm than a missing one (ADR § 7).
   */
  async claimSendable(
    owner: string,
    batchSize: number,
    leaseSeconds: number,
  ): Promise<SendableDelivery[]> {
    return runUnscoped(
      'the mail worker claims due deliveries across tenants; each is sent in its own tenant context',
      async () => {
        const claimed = await this.prisma.client.$queryRaw<
          Pick<SendableDelivery, 'id' | 'organizationId' | 'claimToken'>[]
        >`
          WITH "candidates" AS (
            SELECT "id", "organization_id"
              FROM "notification_delivery"
             WHERE "channel" = 'EMAIL'
               AND "status" IN ('QUEUED', 'SENDING')
               AND EXISTS (
                 SELECT 1 FROM "notification_intent" AS "i"
                  WHERE "i"."id" = "notification_delivery"."intent_id"
                    AND "i"."organization_id" = "notification_delivery"."organization_id"
                    AND "i"."rule_key" = ANY(${this.activeRuleKeys}::text[])
               )
               AND ("next_attempt_at" IS NULL OR "next_attempt_at" <= now())
               AND ("claim_expires_at" IS NULL OR "claim_expires_at" <= now())
             ORDER BY "next_attempt_at" ASC NULLS FIRST, "created_at" ASC
             LIMIT ${batchSize}
               FOR UPDATE SKIP LOCKED
          )
          UPDATE "notification_delivery" AS "d"
             SET "claim_token"      = gen_random_uuid()::text,
                 "claim_owner"      = ${owner},
                 "claim_expires_at" = now() + make_interval(secs => ${leaseSeconds}),
                 "status"           = 'SENDING',
                 "updated_at"       = now()
            FROM "candidates"
           WHERE "d"."id" = "candidates"."id"
             AND "d"."organization_id" = "candidates"."organization_id"
          RETURNING "d"."id", "d"."organization_id" AS "organizationId",
                    "d"."claim_token" AS "claimToken"
        `;
        if (claimed.length === 0) return [];

        // A takeover between statements must never hand this worker its successor's token.
        const leases = claimed.map(
          ({ id, organizationId, claimToken }) =>
            Prisma.sql`(${id}, ${organizationId}, ${claimToken})`,
        );

        // The address and the locale come from the resolution snapshot, joined
        // here rather than looked up from identity: the snapshot is what this
        // notification was resolved against, and asking identity again would
        // answer a different question (ADR § 2).
        return this.prisma.client.$queryRaw<SendableDelivery[]>`
          SELECT "d"."id",
                 "d"."organization_id"  AS "organizationId",
                 "d"."user_id"          AS "userId",
                 "d"."intent_id"        AS "intentId",
                 "d"."template_key"     AS "templateKey",
                 "d"."template_version" AS "templateVersion",
                 "d"."attempt_count"    AS "attemptCount",
                 "d"."max_attempts"     AS "maxAttempts",
                 "d"."claim_token"      AS "claimToken",
                 "r"."email_snapshot"   AS "email",
                 "r"."locale_snapshot"  AS "locale",
                 "r"."timezone_snapshot" AS "timezone",
                 "i"."severity"::text   AS "severity",
                 "i"."rule_key"         AS "ruleKey",
                 "i"."context_data"     AS "contextData",
                 "i"."correlation_id"   AS "correlationId"
            FROM "notification_delivery" AS "d"
            JOIN "notification_intent" AS "i" ON "i"."id" = "d"."intent_id"
             AND "i"."organization_id" = "d"."organization_id"
            LEFT JOIN "recipient_resolution" AS "r"
              ON "r"."intent_id" = "d"."intent_id" AND "r"."user_id" = "d"."user_id"
             AND "r"."organization_id" = "d"."organization_id"
           WHERE "d"."status" = 'SENDING'
             AND ("d"."id", "d"."organization_id", "d"."claim_token") IN (${Prisma.join(leases)})
           ORDER BY "d"."next_attempt_at" ASC NULLS FIRST, "d"."created_at" ASC
        `;
      },
    );
  }

  /**
   * Lock before testing expiry so a concurrent claimant cannot leave us
   * renewing a stale snapshot. A busy row is ineligible for this send.
   * Settlement still fences on the original token after SMTP submission.
   */
  async renewMailClaim(
    delivery: Pick<SendableDelivery, 'organizationId' | 'id' | 'claimToken'>,
    leaseSeconds: number,
  ): Promise<boolean> {
    if (getOrganizationId() !== delivery.organizationId) return false;
    const rows = await this.prisma.client.$queryRaw<{ id: string }[]>`
      WITH "candidate" AS (
        SELECT "id" AS "delivery_id", "organization_id" AS "tenant_id",
               "claim_expires_at" AS "expires_at"
          FROM "notification_delivery"
         WHERE "organization_id" = ${delivery.organizationId}
           AND "id" = ${delivery.id}
           AND "channel" = 'EMAIL'
           AND "status" = 'SENDING'
           AND "claim_token" = ${delivery.claimToken}
           FOR UPDATE SKIP LOCKED
      )
      UPDATE "notification_delivery" AS "d"
         SET "claim_expires_at" = clock_timestamp() + make_interval(secs => ${leaseSeconds}),
             "updated_at" = clock_timestamp()
        FROM "candidate"
       WHERE "d"."organization_id" = "candidate"."tenant_id"
         AND "d"."id" = "candidate"."delivery_id"
         AND "candidate"."expires_at" > clock_timestamp()
      RETURNING "id"
    `;
    return rows.length === 1 && rows[0]?.id === delivery.id;
  }

  /**
   * Records one attempt and whatever it decided about the delivery.
   *
   * Every write is fenced on the claim token, so a worker whose lease was
   * taken over while it talked to a mail server changes nothing — including
   * the attempt row, which is written inside the same transaction as the
   * status change rather than before it. An attempt recorded by a worker that
   * no longer owns the row would be a second opinion in an append-only table.
   *
   * `publish` runs in the same transaction, so the outcome and the event
   * announcing it commit together (AGENTS.md A-08).
   */
  async settleAttempt(input: {
    delivery: Pick<
      SendableDelivery,
      'id' | 'organizationId' | 'claimToken' | 'attemptCount' | 'maxAttempts'
    >;
    outcome: 'SUCCESS' | 'TRANSIENT_FAILURE' | 'PERMANENT_FAILURE';
    errorClass: string | null;
    startedAt: Date;
    finishedAt: Date;
    /** Set only on success — the SHA-256 of what was sent, never the text. */
    renderedHash?: string;
    /** When to try again. Null on a terminal outcome. */
    nextAttemptAt: Date | null;
    publish?: (tx: ExtendedPrismaClient) => Promise<unknown>;
  }): Promise<'SENT' | 'FAILED' | 'DEAD' | 'RETRY' | 'LEASE_LOST'> {
    const { delivery } = input;
    const attemptNo = delivery.attemptCount + 1;

    return this.prisma.transaction(async (tx) => {
      const settled = await this.resolveTerminal(input, attemptNo);

      const fenced = await tx.notificationDelivery.updateMany({
        where: {
          id: delivery.id,
          organizationId: delivery.organizationId,
          claimToken: delivery.claimToken,
          status: 'SENDING',
        },
        data: {
          status: settled.status,
          attemptCount: attemptNo,
          lastErrorClass: input.errorClass,
          renderedHash: input.renderedHash ?? undefined,
          sentAt: settled.status === 'SENT' ? input.finishedAt : undefined,
          // A retry keeps its due time; a terminal row must not carry one
          // (`ck_delivery_next_attempt_only_when_open`).
          nextAttemptAt: settled.status === 'QUEUED' ? input.nextAttemptAt : null,
          claimToken: null,
          claimOwner: null,
          claimExpiresAt: null,
        },
      });
      if (fenced.count !== 1) throw new LeaseLostError(delivery.id);

      const attemptId = newId('attempt');
      const created = await tx.deliveryAttempt.create({
        data: {
          id: attemptId,
          deliveryId: delivery.id,
          organizationId: delivery.organizationId,
          attemptNo,
          outcome: input.outcome,
          errorClass: input.errorClass,
          startedAt: input.startedAt,
          finishedAt: input.finishedAt,
        },
      });

      // Roll back the fenced update before any outbox write if the attempt is unconfirmed.
      if (
        !created ||
        created.id !== attemptId ||
        created.organizationId !== delivery.organizationId ||
        created.deliveryId !== delivery.id ||
        created.attemptNo !== attemptNo ||
        created.outcome !== input.outcome ||
        created.errorClass !== input.errorClass ||
        !(created.startedAt instanceof Date) ||
        created.startedAt.getTime() !== input.startedAt.getTime() ||
        !(created.finishedAt instanceof Date) ||
        created.finishedAt.getTime() !== input.finishedAt.getTime()
      ) {
        throw RastaError.internal('Unexpected notification attempt creation result');
      }

      if (input.publish) await input.publish(tx);
      return settled.reported;
    }, DISPATCH_TRANSACTION);
  }

  /**
   * Which terminal state one attempt leaves behind.
   *
   * `DEAD` only once the attempts are genuinely spent, which the database also
   * refuses to accept otherwise (`ck_delivery_dead_exhausted`): the ladder and
   * the constraint have to agree, and the constraint is the one that cannot be
   * forgotten.
   */
  private async resolveTerminal(
    input: { outcome: string; delivery: Pick<SendableDelivery, 'maxAttempts'> },
    attemptNo: number,
  ): Promise<{
    status: 'SENT' | 'FAILED' | 'DEAD' | 'QUEUED';
    reported: 'SENT' | 'FAILED' | 'DEAD' | 'RETRY';
  }> {
    if (input.outcome === 'SUCCESS') return { status: 'SENT', reported: 'SENT' };
    if (input.outcome === 'PERMANENT_FAILURE') return { status: 'FAILED', reported: 'FAILED' };
    if (attemptNo >= input.delivery.maxAttempts) return { status: 'DEAD', reported: 'DEAD' };
    return { status: 'QUEUED', reported: 'RETRY' };
  }

  /** The quiet window a recipient holds, if any. Read again at send time. */
  async quietWindowFor(
    organizationId: string,
    userId: string,
  ): Promise<{ startMinute: number; endMinute: number; timezone: string } | null> {
    const row = await this.prisma.client.notificationQuietHours.findUnique({
      where: { organizationId_userId: { organizationId, userId } },
      select: {
        organizationId: true,
        userId: true,
        startMinute: true,
        endMinute: true,
        timezone: true,
      },
    });
    // Only a confirmed miss permits delivery without a window. Failed reads defer.
    if (row === null) return null;
    if (!row || row.organizationId !== organizationId || row.userId !== userId) {
      throw RastaError.internal('Unexpected quiet window recipient');
    }
    return { startMinute: row.startMinute, endMinute: row.endMinute, timezone: row.timezone };
  }

  /** Hands a claimed delivery back untouched — a deferral is not an attempt. */
  async releaseUntil(
    delivery: Pick<SendableDelivery, 'id' | 'claimToken'>,
    nextAttemptAt: Date,
    scheduledFor: Date | null,
  ): Promise<boolean> {
    const result = await this.prisma.client.notificationDelivery.updateMany({
      where: { id: delivery.id, claimToken: delivery.claimToken, status: 'SENDING' },
      data: {
        status: 'QUEUED',
        nextAttemptAt,
        scheduledFor: scheduledFor ?? undefined,
        claimToken: null,
        claimOwner: null,
        claimExpiresAt: null,
      },
    });
    return result.count === 1;
  }

  // =========================================================================
  // Sampled gauges
  // =========================================================================

  async pendingSummary(): Promise<{ pending: number; oldestAgeSeconds: number }> {
    const rows = await this.prisma.client.$queryRaw<
      { pending: bigint; oldest_age_seconds: number | null }[]
    >`
      SELECT count(*) AS "pending",
             EXTRACT(EPOCH FROM (now() - min("created_at")))::float8 AS "oldest_age_seconds"
        FROM "notification_intent"
       WHERE "status" = 'PENDING'
    `;
    const row = rows[0];
    return {
      pending: Number(row?.pending ?? 0),
      oldestAgeSeconds: row?.oldest_age_seconds ?? 0,
    };
  }
}

function toIntentRow(intent: IntentInput): Prisma.NotificationIntentCreateInput {
  return {
    id: intent.id,
    organizationId: intent.organizationId,
    sourceEventId: intent.sourceEventId,
    sourceEventName: intent.sourceEventName,
    sourceTopic: intent.sourceTopic,
    sourcePartitionKey: intent.sourcePartitionKey,
    sourceStreamSeq: intent.sourceStreamSeq,
    occurredAt: intent.occurredAt,
    correlationId: intent.correlationId,
    causationId: intent.causationId,
    ruleKey: intent.ruleKey,
    templateKey: intent.templateKey,
    severity: intent.severity,
    classification: intent.classification,
    subjectType: intent.subjectType,
    subjectId: intent.subjectId,
    dedupeKey: intent.dedupeKey,
    contextData: intent.contextData as Prisma.InputJsonValue,
  };
}
