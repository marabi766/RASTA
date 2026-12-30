import { legacyParse, ULID_REGEX } from '@rasta/contracts';
import type { EventEnvelope } from '@rasta/contracts';
import { originalDelivery, type EventDelivery } from '@rasta/nest-common';
import { ulid } from 'ulid';
import { organizationReceiptId } from '../recipients/organization-receipts';
import { dedupeKeyFor } from '../rules/dedupe';
import { sanitiseContext, type ContextData } from '../rules/context-sanitiser';
import {
  ruleForEvent,
  type ActiveRules,
  type Classification,
  type NotificationRule,
  type Severity,
} from '../rules/rules';

/**
 * Turns one delivered envelope into the intents the consumer will try to write,
 * or into a reason not to. Pure: no I/O, no clock beyond the envelope's own.
 *
 * Outcomes:
 *
 *   IGNORED   no matching rule for this event variant.
 *             `MAINTENANCE_CREATED` and other events on subscribed topics are simply
 *             not this service's concern yet; nothing is written.
 *   POISON    the envelope carries no tenant, the payload fails the rule's
 *             schema, or the payload's organization disagrees with the
 *             envelope's. Retrying changes nothing, so the error is thrown for
 *             the shared consumer to dead-letter (ADR-054 § 7, `POISON`).
 *   INTENT    a primary receipt and optionally a second receipt.
 *   BATCH     one receipt per invited tenant, with no receipt for the source.
 */

export const ID_PREFIX = {
  intent: 'NTI',
  resolution: 'NTR',
  delivery: 'NTD',
  attempt: 'NTA',
  inApp: 'NTN',
  preference: 'NPF',
} as const;

export function newId(prefix: keyof typeof ID_PREFIX): string {
  return `${ID_PREFIX[prefix]}_${ulid()}`;
}

/** Thrown for a message no retry can fix. */
export class PoisonEventError extends Error {
  constructor(
    readonly reason: PoisonReason,
    detail: string,
  ) {
    super(`${reason}: ${detail}`);
    this.name = 'PoisonEventError';
  }
}

export const POISON_REASONS = {
  MISSING_TENANT: 'MISSING_TENANT',
  PAYLOAD_INVALID: 'PAYLOAD_INVALID',
  TENANT_MISMATCH: 'TENANT_MISMATCH',
} as const;

export type PoisonReason = (typeof POISON_REASONS)[keyof typeof POISON_REASONS];

export interface IntentInput {
  readonly id: string;
  readonly organizationId: string;
  readonly sourceEventId: string;
  readonly sourceEventName: string;
  readonly sourceTopic: string;
  readonly sourcePartitionKey: string;
  readonly sourceStreamSeq: bigint | null;
  readonly occurredAt: Date;
  readonly correlationId: string;
  readonly causationId: string | null;
  readonly ruleKey: string;
  readonly templateKey: string;
  readonly severity: Severity;
  readonly classification: Classification;
  readonly subjectType: string;
  readonly subjectId: string;
  readonly dedupeKey: string;
  readonly contextData: ContextData;
  /** Keys the sanitiser refused — counted, never logged with their values. */
  readonly droppedContextKeys: readonly string[];
}

export interface RoutedIntent {
  readonly rule: NotificationRule;
  readonly intent: IntentInput;
}

export type IntakeDecision =
  | { readonly kind: 'IGNORED' }
  | { readonly kind: 'BATCH'; readonly intents: readonly RoutedIntent[] }
  | (RoutedIntent & { readonly kind: 'INTENT'; readonly additional?: RoutedIntent });

export function decideIntake(
  envelope: EventEnvelope,
  delivery: EventDelivery,
  rules?: ActiveRules,
): IntakeDecision {
  const rule = ruleForEvent(envelope.eventName, rules);
  if (!rule) return { kind: 'IGNORED' };

  if (!envelope.tenantId) {
    throw new PoisonEventError(
      POISON_REASONS.MISSING_TENANT,
      `${envelope.eventName} ${envelope.eventId} carries no tenantId`,
    );
  }

  const parsed = legacyParse(
    rule.payloadSchema,
    rule.schemaInput === 'envelope' ? envelope : envelope.payload,
  );
  if (!parsed.success) {
    // Paths only, never values: the payload is the thing being refused.
    const paths = parsed.refusal.issues.map((issue) => issue.path.join('.') || '(root)');
    throw new PoisonEventError(
      POISON_REASONS.PAYLOAD_INVALID,
      `${envelope.eventName} ${envelope.eventId} payload rejected at ${paths.join(', ')}`,
    );
  }

  const payload = parsed.data;
  // An administrator's envelope tenant does not make a platform-wide rule tenant-owned.
  const sourceTenant = rule.organizationId(payload);
  if (sourceTenant === null) return { kind: 'IGNORED' };
  if (sourceTenant !== envelope.tenantId) {
    throw new PoisonEventError(
      POISON_REASONS.TENANT_MISMATCH,
      `${envelope.eventName} ${envelope.eventId} names a different organization in its payload than its envelope`,
    );
  }

  const sourceSubjectId = rule.subjectId(payload);
  // Only an applicable second receipt requires cross-tenant stream binding.
  // Older buyer-only events may omit the cause and stream metadata.
  const candidate =
    rule.additionalRecipient?.matches?.(payload) === false ? undefined : rule.additionalRecipient;
  const additional =
    candidate?.skipIfStreamAbsent &&
    envelope.streamKey === undefined &&
    envelope.streamSeq === undefined
      ? undefined
      : candidate;
  const source = rule.sourceIdentity?.(payload) ?? additional?.sourceIdentity?.(payload);
  const sourceTopic = originalDelivery(delivery).topic;
  // Envelope-routed receipts also bind the original event ID when there is
  // just one destination and no derived receipt ID.
  const envelopeRecipient =
    rule.schemaInput === 'envelope' && rule.recipientOrganizationId !== undefined;
  if (
    sourceTopic !== rule.topic ||
    ((candidate || rule.recipientOrganizationIds || envelopeRecipient) &&
      !ULID_REGEX.test(envelope.eventId)) ||
    ((rule.recipientOrganizationId || rule.recipientOrganizationIds || additional) &&
      (!rule.subjectProducer ||
        !rule.eventVersion ||
        !source?.requireSequence ||
        (delivery.key !== undefined && delivery.key !== source.streamKey))) ||
    (source?.requireSequence &&
      (!Number.isSafeInteger(envelope.streamSeq) || (envelope.streamSeq ?? 0) <= 0)) ||
    (rule.eventVersion !== undefined && envelope.eventVersion !== rule.eventVersion) ||
    (rule.subjectProducer !== undefined &&
      (envelope.producer !== rule.subjectProducer ||
        envelope.aggregateType !== (source?.aggregateType ?? rule.subjectType) ||
        envelope.aggregateId !== (source?.aggregateId ?? sourceSubjectId) ||
        (source
          ? envelope.streamKey !== source.streamKey
          : envelope.streamKey !== undefined && envelope.streamKey !== sourceSubjectId)))
  ) {
    throw new PoisonEventError(
      POISON_REASONS.PAYLOAD_INVALID,
      `${envelope.eventName} ${envelope.eventId} source or aggregate mismatch`,
    );
  }
  if (rule.matches && !rule.matches(payload)) return { kind: 'IGNORED' };
  // Route only after the originating tenant, aggregate and stream agree.
  const forRecipient = (
    recipient: NotificationRule,
    sourceEventId: string,
    organizationId = recipient.recipientOrganizationId?.(payload) ?? sourceTenant,
  ): RoutedIntent => {
    // Financial inbox subjects are private to each recipient organization.
    const subjectId = recipient === rule ? sourceSubjectId : recipient.subjectId(payload);
    const bucket = recipient.dedupeBucket(payload, envelope.streamSeq);
    const { context, dropped } = sanitiseContext(payload, recipient.contextAllowlist);

    return {
      rule: recipient,
      intent: {
        id: newId('intent'),
        organizationId,
        sourceEventId,
        sourceEventName: envelope.eventName,
        // A replay arrives on `<topic>.retry` but is the same stream: the
        // staleness check below the intake compares within one source topic, so
        // the retry twin must not open a stream of its own (D-039).
        sourceTopic,
        // The stream is `topic + partitionKey` (ADR-051 § C-7). The envelope's
        // `streamKey` is that key when the producer sent one; the aggregate id
        // is what every producer here partitions on when it did not.
        sourcePartitionKey: envelope.streamKey ?? envelope.aggregateId,
        sourceStreamSeq: envelope.streamSeq === undefined ? null : BigInt(envelope.streamSeq),
        occurredAt: new Date(envelope.occurredAt),
        correlationId: envelope.correlationId,
        causationId: envelope.causationId ?? null,
        ruleKey: recipient.ruleKey,
        templateKey: recipient.template.key,
        severity: recipient.severity,
        classification: recipient.classification,
        subjectType: recipient.subjectType,
        subjectId,
        dedupeKey: dedupeKeyFor({
          organizationId,
          ruleKey: recipient.ruleKey,
          subjectType: recipient.subjectType,
          subjectId,
          bucket,
        }),
        contextData: context,
        droppedContextKeys: dropped,
      },
    };
  };

  if (rule.recipientOrganizationIds) {
    return {
      kind: 'BATCH',
      intents: rule
        .recipientOrganizationIds(payload)
        .map((organizationId) =>
          forRecipient(
            rule,
            organizationReceiptId(envelope.eventId, rule.ruleKey, organizationId),
            organizationId,
          ),
        ),
    };
  }

  const primary = forRecipient(rule, envelope.eventId);
  if (!additional) return { kind: 'INTENT', ...primary };

  // Both processed_event and notification_intent use globally unique event IDs.
  // Preserve the original ULID for existing primary receipts. The
  // second key retains that ULID and a stable rule suffix, within VARCHAR(64).
  return {
    kind: 'INTENT',
    ...primary,
    additional: forRecipient(additional, `${envelope.eventId}:${additional.ruleKey}`),
  };
}
