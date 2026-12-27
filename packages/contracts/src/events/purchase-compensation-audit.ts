import { z } from 'zod';
import {
  ID_PREFIXES,
  organizationIdSchema,
  prefixedIdSchema,
  ULID_REGEX,
} from '../common/identifiers';
import {
  AUDIT_EVENT_RECORDED,
  AUDIT_EVENT_RECORDED_VERSION,
  auditTrailPayloadSchemaV1,
} from './audit-trail';
import { eventEnvelopeSchema, PURCHASE_REWARD_COMPENSATED } from './envelope';

// ADR-053 / ADR-061. The broker authenticates a writer per topic. The economic
// principal must never acquire permission to write general trail or correction records.
export const PURCHASE_COMPENSATION_AUDIT = Object.freeze({
  producer: 'economic-service',
  topic: 'rasta.economic.v1',
  eventName: PURCHASE_REWARD_COMPENSATED,
  action: 'reward.purchase.compensate',
  resourceType: 'PurchaseRewardCompensation',
  streamPrefix: 'compensation:',
} as const);

const evidence = PURCHASE_COMPENSATION_AUDIT;
const orderId = prefixedIdSchema(ID_PREFIXES.order);
const reversalId = z.string().refine((id) => id.startsWith('SRV_') && ULID_REGEX.test(id.slice(4)));
const serviceActor = z.strictObject({
  type: z.literal('SERVICE'),
  id: z.literal(evidence.producer),
});
// RewardBalance.totalPoints is backed by a PostgreSQL integer.
const total = z.int32().nonnegative();
const pointsChange = z
  .strictObject({ field: z.literal('totalPoints'), from: total, to: total })
  .refine(({ from, to }) => from > to);
const level = z
  .string()
  .regex(/^[A-Za-z][A-Za-z0-9_-]{0,63}$/)
  .nullable();
const levelChange = z
  .strictObject({ field: z.literal('levelId'), from: level, to: level })
  .refine(({ from, to }) => from !== to);

// A closed subset of the explicit trail contract. In particular there is no
// free-form metadata, correction target, payment amount or user identity here.
const payload = z
  .strictObject({
    organizationId: organizationIdSchema,
    actor: serviceActor.extend({ roles: z.tuple([z.literal('SYSTEM')]) }),
    action: z.literal(evidence.action),
    resourceType: z.literal(evidence.resourceType),
    resourceId: reversalId,
    outcome: z.literal('SUCCESS'),
    occurrenceCount: z.literal(1),
    changes: z.union([z.tuple([pointsChange]), z.tuple([pointsChange, levelChange])]),
  })
  .refine((value) => auditTrailPayloadSchemaV1.safeParse(value).success);

const envelope = z.strictObject({
  eventId: z.string().regex(ULID_REGEX),
  eventVersion: z.literal(AUDIT_EVENT_RECORDED_VERSION),
  occurredAt: eventEnvelopeSchema.shape.occurredAt,
  producer: z.literal(evidence.producer),
  producerVersion: z.string().min(1).max(64),
  aggregateType: z.literal(evidence.resourceType),
  aggregateId: reversalId,
  tenantId: organizationIdSchema,
  correlationId: z.string().min(1).max(128),
  traceparent: z
    .string()
    .regex(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/)
    .optional(),
  actor: serviceActor,
  streamSeq: eventEnvelopeSchema.shape.streamSeq.unwrap(),
  streamKey: z.string(),
  payload,
});

function matchesSubject(value: z.infer<typeof envelope>, prefix: string): boolean {
  const tenantPrefix = `${prefix}${value.tenantId}:`;
  return (
    value.tenantId === value.payload.organizationId &&
    value.aggregateId === value.payload.resourceId &&
    value.streamKey.startsWith(tenantPrefix) &&
    orderId.safeParse(value.streamKey.slice(tenantPrefix.length)).success
  );
}

export const purchaseCompensationOutboxSchema = envelope
  .extend({ eventName: z.literal(AUDIT_EVENT_RECORDED) })
  .refine((value) => matchesSubject(value, ''));

export const purchaseCompensationEventSchema = envelope
  .extend({ eventName: z.literal(evidence.eventName) })
  .refine((value) => matchesSubject(value, evidence.streamPrefix));

/** Reserve the subject even when a sender changes the event name or action. */
export function claimsPurchaseCompensation(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  if (
    'eventName' in value &&
    (value.eventName === evidence.eventName || value.eventName === evidence.action)
  )
    return true;
  if ('aggregateType' in value && value.aggregateType === evidence.resourceType) return true;
  if (!('payload' in value) || !value.payload || typeof value.payload !== 'object') return false;
  return (
    ('action' in value.payload && value.payload.action === evidence.action) ||
    ('resourceType' in value.payload && value.payload.resourceType === evidence.resourceType)
  );
}
