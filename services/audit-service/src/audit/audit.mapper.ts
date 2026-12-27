import { ulid } from 'ulid';
import { SENSITIVE_KEYS } from '@rasta/logging';
import {
  AUDIT_EVENT_RECORDED,
  DLQ_REASONS,
  PURCHASE_COMPENSATION_AUDIT,
  claimsPurchaseCompensation,
  purchaseCompensationEventSchema,
  type AuditChange,
  type EventEnvelope,
} from '@rasta/contracts';
import { UnprocessableEventError, type EventDelivery } from '@rasta/nest-common';
import { toContractRefusalProjection } from './contract-refusal-projection';
import { toMeterReconcileChanges } from './meter-reconcile-projection';
import { toCommissionRuleChanges } from './commission-rule-change-projection';
import { toSettlementRefusalProjection } from './settlement-refusal-projection';
import { AUDIT_DOMAIN_TOPIC_OWNERS, type AuditDomainTopic } from './audit-producer-topology';

/**
 * Turns a domain envelope into the row the audit store keeps.
 *
 * Path A of ADR-053 § 1: every envelope on the ten domain topics becomes one
 * `audit_event`, without asking any of the nine producing services to change.
 *
 * Unknown events retain their own name (§ 12). Reserved projections fail
 * closed so malformed evidence cannot fall through as a generic success.
 */

/** The domain-projector consumer group. Also the `processed_event` key. */
export { DOMAIN_PROJECTOR_CONSUMER } from './domain-projector-consumer';

/**
 * The ten topics AUD-001 subscribes to.
 *
 * Exactly the topics that are produced today. `procurement`, `inventory`,
 * `construction` and `contract` have no producer yet, and subscribing to a
 * topic nothing writes would make the consumer look broader than it is while
 * `allowAutoTopicCreation: false` refused to start. `rasta.audit.trail.v1` is
 * path B and is consumed separately, under its own group, by
 * `AuditTrailConsumer` (AUD-004 Phase B): subscribing to it here would put two
 * opposite validation contracts behind one handler and one idempotency
 * namespace.
 *
 * Derived from `AUDIT_DOMAIN_TOPIC_OWNERS`, which names each topic together
 * with the service that owns it: the subscription and the metric label set
 * cannot disagree about which topics exist.
 */
export const DOMAIN_TOPICS: readonly AuditDomainTopic[] = Object.freeze(
  AUDIT_DOMAIN_TOPIC_OWNERS.map((entry) => entry.topic),
);

/**
 * The dead-letter topic both audit consumers share.
 *
 * audit's own rather than each producer's: a message that failed *this*
 * service's validation is this service's problem to replay, and routing it back
 * to `rasta.asset.v1.dlq` would put it in front of a team that has nothing to
 * fix. The original topic rides along in the `x-dlq-original-topic` header, so a
 * path-A copy and a path-B copy stay distinguishable. The topic is created by
 * `create-topics.sh` and by both CI topic lists, which matters: a dead-letter
 * write to a topic that does not exist stalls the partition.
 */
export const AUDIT_DEAD_LETTER_TOPIC = 'rasta.audit.v1.dlq';

export type AuditActorType = 'USER' | 'SERVICE' | 'SYSTEM' | 'ANONYMOUS';
export type AuditOutcome = 'SUCCESS' | 'FAILURE' | 'REFUSED';

export interface AuditEventRecord {
  id: string;
  occurredAt: Date;
  actorType: AuditActorType;
  actorId: string | null;
  actorRoles: string[];
  organizationId: string | null;
  action: string;
  resourceType: string;
  resourceId: string | null;
  outcome: AuditOutcome;
  occurrenceCount: number;
  sourceService: string;
  sourceServiceVersion: string | null;
  sourceEventId: string;
  sourceEventName: string;
  sourceTopic: string;
  correlationId: string;
  causationId: string | null;
  traceparent: string | null;
  sourceStreamSeq: bigint | null;

  // Path B (AUD-004 Phase B, `audit-trail.mapper.ts`). A path-A record carries
  // none of these keys outside the explicit projections below. They allow only
  // closed refusal reasons and bounded changes, including the points and
  // level changes from a purchase compensation. The repository writes an absent
  // key as SQL NULL, and the record hash already covers all six
  // (`CANONICAL_FIELDS`), so every other path-A row hashes exactly as before.

  errorCode?: string | null;
  reason?: string | null;
  /** Bounded, marker-redacted delta already validated against the v1 contract. */
  changes?: AuditChange[] | null;
  sourceIp?: string | null;
  sourceUserAgent?: string | null;
  /** The `AuditEvent.id` a correction points at. Never an update of that row. */
  correctionOf?: string | null;
}

/**
 * Column bounds, mirrored from the migration.
 *
 * Truncation happens here rather than being left to PostgreSQL, which would
 * raise `22001 value too long` and turn one oversized field into a lost audit
 * record. Losing the tail of a user agent is a smaller harm than losing the
 * evidence that something happened.
 */
const LIMITS = {
  actorId: 256,
  organizationId: 128,
  action: 256,
  resourceType: 128,
  resourceId: 256,
  sourceService: 128,
  sourceServiceVersion: 64,
  sourceEventId: 128,
  sourceEventName: 128,
  sourceTopic: 256,
  correlationId: 128,
  causationId: 128,
  traceparent: 256,
} as const;

function bound(value: string, max: number): string {
  return value.length <= max ? value : value.slice(0, max);
}

function boundOptional(value: string | undefined | null, max: number): string | null {
  if (value === undefined || value === null) return null;
  const trimmed = value.trim();
  // The migration refuses a blank string in these columns: a blank actor id is
  // not an actor. Absent and blank mean the same thing, so both become null.
  return trimmed.length === 0 ? null : bound(trimmed, max);
}

/**
 * Event names ADR-053 gives a stable dotted action.
 *
 * Deliberately small. A dotted action is a *promise* that the verb will not
 * change, because queries and later access rules will be written against it,
 * and inventing one for an event the ADR does not name would be inventing a
 * contract nobody agreed to (AGENTS.md § 9). Every other name falls through to
 * itself, which is honest: the row says exactly what the producer called it.
 */
const ACTION_BY_EVENT_NAME: Readonly<Record<string, string>> = Object.freeze({});

/**
 * The lower-cased sensitive-key set, reused from `@rasta/logging`.
 *
 * The *same* list the platform's log redaction uses — not a second copy that
 * would drift. ADR-053 § 5 point 4 is explicit about this, and the failure it
 * prevents is a key being added to one list and forgotten in the other.
 */
const SENSITIVE = new Set<string>(SENSITIVE_KEYS.map((key) => key.toLowerCase()));

/** True when a field name is one the platform never stores in the clear. */
export function isSensitiveKey(key: string): boolean {
  return SENSITIVE.has(key.toLowerCase());
}

// ADR-053 § 5 permits bounded, redacted deltas from explicit projections.
// The raw payload stays out of the store and producer-chosen keys stay out
// of diagnostics (refusal-diagnostics.ts, PR #378 r1 F3).

/** The columns a record takes from its envelope and delivery, on either path. */
export type AuditEnvelopeProvenance = Pick<
  AuditEventRecord,
  | 'id'
  | 'occurredAt'
  | 'sourceService'
  | 'sourceServiceVersion'
  | 'sourceEventId'
  | 'sourceEventName'
  | 'sourceTopic'
  | 'correlationId'
  | 'causationId'
  | 'traceparent'
  | 'sourceStreamSeq'
>;

/**
 * The envelope-derived half of a record — identical whichever path it came by.
 *
 * Shared by `toAuditEventRecord` below and by path B's `toAuditTrailRecord`, so
 * the two paths cannot drift on what `occurredAt`, the source event, the topic
 * or the causal chain means.
 *
 * `delivery.topic` rather than anything from the envelope, deliberately: the
 * envelope is producer-authored, so a producer could otherwise claim a topic it
 * never published to, and the topic is what tells a path-A row from a path-B
 * row for the rest of this store's life.
 */
export function toEnvelopeProvenance(
  envelope: EventEnvelope,
  delivery: EventDelivery,
): AuditEnvelopeProvenance {
  return {
    id: ulid(),
    occurredAt: new Date(envelope.occurredAt),

    sourceService: bound(envelope.producer, LIMITS.sourceService),
    sourceServiceVersion: boundOptional(envelope.producerVersion, LIMITS.sourceServiceVersion),
    sourceEventId: bound(envelope.eventId, LIMITS.sourceEventId),
    sourceEventName: bound(envelope.eventName, LIMITS.sourceEventName),
    sourceTopic: bound(delivery.topic, LIMITS.sourceTopic),

    correlationId: bound(envelope.correlationId, LIMITS.correlationId),
    causationId: boundOptional(envelope.causationId, LIMITS.causationId),
    traceparent: boundOptional(envelope.traceparent, LIMITS.traceparent),

    // Stored for detection only (ADR § 8). Nothing blocks, buffers or reorders
    // on it, and an envelope without it is processed exactly the same way.
    sourceStreamSeq:
      envelope.streamSeq === undefined || envelope.streamSeq === null
        ? null
        : BigInt(envelope.streamSeq),
  };
}

/** A reserved subject must never fall back to a generic SUCCESS projection. */
function toPurchaseCompensationProjection(
  envelope: EventEnvelope,
  delivery: EventDelivery,
): { action: string; changes: AuditChange[] } | null {
  if (!claimsPurchaseCompensation(envelope) && envelope.eventName !== AUDIT_EVENT_RECORDED) {
    return null;
  }
  const parsed = purchaseCompensationEventSchema.safeParse(envelope);
  if (
    !parsed.success ||
    delivery.topic !== PURCHASE_COMPENSATION_AUDIT.topic ||
    delivery.key !== parsed.data.streamKey ||
    parsed.data.payload.changes.some((change) => isSensitiveKey(change.field))
  ) {
    throw new UnprocessableEventError(
      DLQ_REASONS.VALIDATION_FAILED,
      'Invalid economic audit evidence',
    );
  }
  const { action, changes } = parsed.data.payload;
  return { action, changes };
}

/** Maps one envelope and its delivery into a record. */
export function toAuditEventRecord(
  envelope: EventEnvelope,
  delivery: EventDelivery,
): AuditEventRecord {
  const compensation = toPurchaseCompensationProjection(envelope, delivery);
  // ADR § 5: actor is assigned explicitly, never left blank. An envelope with
  // an actor keeps it. One that says its request was unauthenticated
  // (`anonymous`, PR #483 r3 F1) is ANONYMOUS with no id — never the producer,
  // and never an id the sender chose. One with neither is background work of
  // the producing service, attributed as SYSTEM, so an insurance expiry sweep
  // reads as `SYSTEM / asset-service` rather than an unexplained gap. (An
  // envelope naming no producer would be ANONYMOUS too, which today's schema
  // makes impossible — `producer` is required — but the ADR defines it.)
  const anonymous = !envelope.actor && envelope.anonymous === true;
  const actorType: AuditActorType = envelope.actor
    ? envelope.actor.type
    : anonymous
      ? 'ANONYMOUS'
      : 'SYSTEM';
  const rawActorId = envelope.actor ? envelope.actor.id : anonymous ? undefined : envelope.producer;
  const actorId = boundOptional(rawActorId, LIMITS.actorId);

  // The published events that record a refusal (S-06). Contract-service's: its closed action and
  // reason replace the event name and the default SUCCESS; nothing else of the payload is read.
  const refusal = toContractRefusalProjection(envelope, delivery);

  // Economic's refused settlement (docs/24 Q-29): REFUSED under its own name, the closed reason,
  // and the business line and transaction type, unchanged, in `changes`. Validated against
  // economic's contract and allow-listed; refused to the dead-letter topic otherwise.
  const settlementRefusal = toSettlementRefusalProjection(envelope, delivery);

  // Allow-listed before/after evidence, validated against each producer's contract.
  const meterChanges = toMeterReconcileChanges(envelope, delivery);
  const ruleChanges = toCommissionRuleChanges(envelope, delivery);

  return {
    ...toEnvelopeProvenance(envelope, delivery),

    actorType: actorId === null && !envelope.actor ? 'ANONYMOUS' : actorType,
    actorId,
    // ADR-053 § 5 reserves stored roles for path B. The fixed SYSTEM claim
    // on compensation evidence is checked at ingress only.
    actorRoles: [],

    organizationId: boundOptional(envelope.tenantId, LIMITS.organizationId),

    action: bound(
      compensation?.action ??
        refusal?.action ??
        ACTION_BY_EVENT_NAME[envelope.eventName] ??
        envelope.eventName,
      LIMITS.action,
    ),
    resourceType: bound(envelope.aggregateType, LIMITS.resourceType),
    resourceId: boundOptional(envelope.aggregateId, LIMITS.resourceId),

    // A published domain event is a change that already happened — except the refusals above.
    // Every other refusal never reaches a topic, which is why path B exists.
    outcome: refusal || settlementRefusal ? 'REFUSED' : 'SUCCESS',
    occurrenceCount: 1,
    // Absent, not null, on every other path-A record: its hash is unchanged.
    ...(refusal ? { reason: refusal.reason } : {}),
    ...(settlementRefusal
      ? { reason: settlementRefusal.reason, changes: settlementRefusal.changes }
      : {}),
    ...(meterChanges ? { changes: meterChanges } : {}),
    ...(ruleChanges ? { changes: ruleChanges } : {}),
    ...(compensation ? { changes: compensation.changes } : {}),
  };
}
