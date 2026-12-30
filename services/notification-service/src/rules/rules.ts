import { createHash } from 'node:crypto';
import { loadProvinceProfile, provinceServices, type ProvinceProfile } from '@rasta/config';
import {
  amountMinorSchema,
  assetIdSchema,
  businessLineSchema,
  currencySchema,
  ID_PREFIXES,
  INVENTORY_SHIPMENT_EVENTS,
  isoDateTime,
  keptTextWithin,
  orderReviewReceiptSchema,
  organizationIdSchema,
  plainText,
  prefixedIdSchema,
  PROCUREMENT_QUOTATION_EVENTS,
  PROCUREMENT_RFQ_EVENTS,
  purchaseOrderApprovalActionPayloadSchema,
  quotationSubmittedPayloadSchema,
  referenceId,
  RETURN_REQUEST_AGGREGATE,
  RETURN_REQUEST_EVENTS,
  returnAuthorizedPayloadSchema,
  returnCancelledPayloadSchema,
  returnInspectedPayloadSchema,
  returnInTransitPayloadSchema,
  returnReceivedPayloadSchema,
  returnRejectedPayloadSchema,
  returnRequestedPayloadSchema,
  returnResolvedPayloadSchema,
  RFQ_AGGREGATE,
  rfqCancelledPayloadSchema,
  rfqIssuedPayloadSchema,
  SHIPMENT_AGGREGATE,
  shipmentDispatchedPayloadSchema,
  type ShipmentDispatchedPayload,
  type ReturnAuthorizedPayload,
  type ReturnCancelledPayload,
  type ReturnInspectedPayload,
  type ReturnInTransitPayload,
  type ReturnReceivedPayload,
  type ReturnRejectedPayload,
  type ReturnRequestedPayload,
  type ReturnResolvedPayload,
  TRANSACTION_TEXT_BOUNDS,
  ULID_REGEX,
  userIdSchema,
} from '@rasta/contracts';
import { z } from 'zod';
import {
  INVENTORY_EXCLUDED_ROLES,
  inventoryConsigneeReaderRoles,
  inventoryOperatorRoles,
} from '../config/inventory-roles';
import { bandFor, EXPIRY_BANDS_DAYS } from './dedupe';
import { MAX_CONTEXT_STRING_LENGTH, type ContextData } from './context-sanitiser';
import { recordedDateSchema, type InAppTemplate } from './render';

/**
 * The rule catalogue — event → notification, as data (ADR-054 § 13).
 *
 * `docs/04` § 4.15: "the event→template mapping is a configuration table", so a
 * rule is a row here and never a branch in the consumer. NTF-001 ships the
 * three rules the story names; rules 4 and 5 of the eight-rule cut
 * (`BREAKDOWN_REPORTED`, `INSPECTION_FAILED`) are one entry each when their
 * story lands, and rules 9–30 are the same shape.
 *
 * ## What a rule decides, and what it does not
 *
 * A rule decides *how* to tell somebody: the subject, the recipients, the
 * severity, the dedupe bucket, the template. For events carrying multiple
 * outcomes, only variants covered by the rule produce an intent
 * (`docs/04` § 4.15, ADR § 14).
 *
 * Use shared wire contracts where available. Local schemas read only the
 * fields needed here (A-02) and tolerate producer additions. Financial
 * details are stripped before context sanitisation.
 */

export const SOURCE_TOPICS = {
  economic: 'rasta.economic.v1',
  insurance: 'rasta.insurance.v1',
  maintenance: 'rasta.maintenance.v1',
  marketplace: 'rasta.marketplace.v1',
  supplier: 'rasta.supplier.v1',
  procurement: 'rasta.procurement.v1',
  inventory: 'rasta.inventory.v1',
} as const;

// The consumer declaration scanner checks every possible topic across profiles.
type SourceTopic = (typeof SOURCE_TOPICS)[keyof typeof SOURCE_TOPICS];

export type Severity = 'INFO' | 'WARNING' | 'CRITICAL';
export type Classification = 'ROUTINE' | 'MANDATORY';

/**
 * The bucket a person turns off when they mean "this kind of thing"
 * (NTF-003, ADR-054 § 5, layer 3 of the ladder).
 *
 * Coarser than a `ruleKey` on purpose. Somebody who does not want expiry
 * reminders should not have to find and disable `insurance.expiring` and
 * `inspection.expiring` separately, and should not start receiving them again
 * the day a third expiry rule ships.
 *
 * A closed set rather than a free string: it is the `scope_key` of a stored
 * preference, so a typo would create a row the ladder never looks for — present
 * in the table, invisible in effect, and impossible to explain to the person
 * who set it.
 */
export const NOTIFICATION_CATEGORIES = [
  'EXPIRY',
  'MAINTENANCE',
  'FINANCE',
  'ORDERS',
  'CLAIMS',
  'POLICIES',
  'SUPPLIERS',
] as const;
export type NotificationCategory = (typeof NOTIFICATION_CATEGORIES)[number];

export interface NotificationRule<TPayload = unknown> {
  readonly ruleKey: string;
  readonly eventName: string;
  readonly eventVersion?: number;
  readonly topic: SourceTopic;
  /** When set, validate the producer, aggregate and stream against the payload. */
  readonly subjectProducer?: string;
  /** Required stream identity for rules with strict source checks. */
  sourceIdentity?(payload: TPayload): {
    /** Defaults to subjectType when the notification concerns the stream aggregate itself. */
    aggregateType?: string;
    aggregateId: string;
    streamKey: string;
    requireSequence?: boolean;
  };
  /** Opt into validating envelope provenance together with the payload. */
  readonly schemaInput?: 'payload' | 'envelope';
  /** Validates the fields this rule reads. Failure is a poison event. */
  readonly payloadSchema: z.ZodType<TPayload>;
  matches?(payload: TPayload): boolean;
  /** Must match the envelope. Platform-wide records have no recipient tenant. */
  organizationId(payload: TPayload): string | null;
  /** Only a strictly identified source can address another party. */
  recipientOrganizationId?(payload: TPayload): string;
  /** A validated set of recipients replaces the originating tenant entirely. */
  recipientOrganizationIds?(payload: TPayload): readonly string[];
  /** A second receipt based on the same validated payload and source identity. */
  readonly additionalRecipient?: AdditionalRecipient<TPayload>;
  readonly subjectType: string;
  subjectId(payload: TPayload): string;
  /** Personal notices bind the intended reader to the opaque inbox subject. */
  matchesRecipient?(
    intent: { organizationId: string; sourcePartitionKey: string; subjectId: string },
    userId: string,
    roles: readonly string[],
  ): boolean;
  /**
   * The coarse time bucket the dedupe key closes over (ADR § 3). Two events
   * with the same subject and the same bucket are one notification.
   */
  dedupeBucket(payload: TPayload, streamSeq?: number): string;
  /** The only payload keys that may enter `contextData` (ADR § 10). */
  readonly contextAllowlist: readonly string[];
  readonly severity: Severity;
  readonly classification: Classification;
  /** Layer 3 of the preference ladder. See `NotificationCategory`. */
  readonly category: NotificationCategory;
  /** Sensitive notices require rule or category consent and fresh membership. */
  readonly requiresScopedOptIn?: boolean;
  /** A disqualifying membership role takes precedence over a recipient role. */
  readonly excludedRoles?: readonly string[];
  /** Verify the recording tenant's tenure immediately before dispatch. */
  readonly requiresCurrentPolicyOwner?: true;
  /**
   * Channels a `MANDATORY` rule delivers on whatever the person prefers.
   *
   * Per rule rather than one constant, because Q-38 is a product question and
   * its recorded answer promises it can change "بدون Migration، بدون تغییر
   * دامنه". Empty on a `ROUTINE` rule, where the ladder never consults it.
   */
  readonly mandatoryChannels: readonly 'IN_APP'[];
  /**
   * Which memberships in the event's organization are recipients, resolved
   * through identity-service. A user holding several listed roles is one
   * recipient, credited to the first role that matched.
   */
  readonly recipientRoles: readonly string[];
  readonly template: InAppTemplate;
}

// ---------------------------------------------------------------------------
// Payload shapes — the fields read, with the producer's own types
// ---------------------------------------------------------------------------

// Validate asset links before context sanitisation can change the destination ID.
const insuranceExpiringPayload = z
  .object({
    assetId: assetIdSchema,
    organizationId: z.string().min(1),
    policyId: z.string().min(1),
    insurerName: z.string(),
    validTo: recordedDateSchema,
    daysRemaining: z.number().int(),
  })
  .passthrough();

const coverageLabels = {
  THIRD_PARTY: 'شخص ثالث',
  COMPREHENSIVE: 'بدنه',
  PASSENGER_ACCIDENT: 'حوادث سرنشین',
  LIABILITY: 'مسئولیت',
};

const insuranceExpiredPayload = z.object({
  assetId: assetIdSchema,
  organizationId: organizationIdSchema,
  policyId: prefixedIdSchema(ID_PREFIXES.insurancePolicy),
  coverage: z.enum(Object.keys(coverageLabels)),
  validTo: recordedDateSchema,
});

export const policyRecordingContext = z.object({
  assetId: assetIdSchema,
  ownershipGeneration: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
});

const insuranceRecordedPayload = insuranceExpiredPayload.extend({
  ...policyRecordingContext.shape,
  validFrom: recordedDateSchema,
});

const claimIdentity = z.object({
  assetId: assetIdSchema,
  organizationId: organizationIdSchema,
  claimId: prefixedIdSchema(ID_PREFIXES.insuranceClaim),
});

const insuranceClaim = claimIdentity.extend({
  policyId: prefixedIdSchema(ID_PREFIXES.insurancePolicy),
});

const insuranceClaimDocumentAttachedPayload = claimIdentity.extend({
  documentId: referenceId().min(1).max(64),
  attachedBy: referenceId().min(1),
});

const claimAmountMinor = z
  .string()
  .regex(/^\d{1,30}$/)
  .nullable();

const insuranceClaimOpenedPayload = insuranceClaim.extend({
  incidentAt: z.iso.datetime(),
  claimedAmountMinor: claimAmountMinor,
});

const insuranceClaimReviewStartedPayload = insuranceClaim.extend({
  reviewedBy: z.string().trim().min(1),
});

const insuranceClaimSettlementRecordedPayload = insuranceClaim.extend({
  approvedAmountMinor: claimAmountMinor,
  settledAt: z.iso.datetime(),
  settlementReference: plainText().min(1).max(120).nullable(),
  recordedBy: z.string().trim().min(1),
});

const insuranceClaimDecidedPayload = insuranceClaim
  .extend({
    decision: z.enum(['APPROVED', 'REJECTED']),
    approvedAmountMinor: claimAmountMinor,
    decidedBy: z.string().trim().min(1),
    decidedAt: z.iso.datetime(),
    notes: plainText().min(3).max(1000).nullable(),
  })
  .refine(
    ({ decision, approvedAmountMinor, notes }) =>
      decision === 'APPROVED' || (approvedAmountMinor === null && notes !== null),
  );

const inspectionExpiringPayload = z
  .object({
    assetId: assetIdSchema,
    organizationId: z.string().min(1),
    inspectionId: z.string().min(1),
    validTo: z.string(),
    daysRemaining: z.number().int(),
  })
  .passthrough();

const maintenanceDuePayload = z
  .object({
    scheduleId: z.string().min(1),
    assetId: assetIdSchema,
    organizationId: z.string().min(1),
    title: z.string(),
    basis: z.string(),
    /** `DUE_SOON` or `OVERDUE`; carried as the producer wrote it. */
    state: z.string().min(1),
    dueBy: z.string().nullable(),
    dueAtMeter: z.string().nullable(),
  })
  .passthrough();

// ---------------------------------------------------------------------------
// Recipients
// ---------------------------------------------------------------------------

/**
 * Who an asset-level operational warning goes to.
 *
 * `docs/09` § 9.3 gives `FLEET_MANAGER` `asset:*`, `fleet:*` and
 * `maintenance:*`; an `ORGANIZATION_ADMIN` administers the tenant those
 * assets belong to. Both are organization-scoped memberships, so a
 * cross-tenant `UNION_ADMIN` is deliberately not on the list — the
 * membership query is per organization and a union administrator's
 * memberships are elsewhere.
 */
const ASSET_WARNING_RECIPIENTS = ['FLEET_MANAGER', 'ORGANIZATION_ADMIN'] as const;

// ---------------------------------------------------------------------------
// Templates — fa-IR, plain text, Latin digits (rendering is not presentation)
// ---------------------------------------------------------------------------

/** Bumped whenever any template's text changes, so a delivery can name what it rendered. */
export const TEMPLATE_CATALOGUE_VERSION = 7;

const insuranceExpiringTemplate: InAppTemplate = {
  key: 'insurance.expiring.in-app',
  version: TEMPLATE_CATALOGUE_VERSION,
  title: 'تاریخ انقضای بیمه‌نامهٔ دستگاه',
  body: 'تاریخ انقضای ثبت‌شده برای بیمه‌نامهٔ دستگاه {{assetId}} نزد {{insurerName}}، {{validTo}} است.',
  requiredVariables: ['assetId', 'insurerName', 'validTo'],
  dateVariable: 'validTo',
  actionPath: '/assets/{{assetId}}',
};

const insuranceExpiredTemplate: InAppTemplate = {
  key: 'insurance.expired.in-app',
  version: TEMPLATE_CATALOGUE_VERSION,
  title: 'پوشش بیمهٔ {{coverage}} منقضی شد',
  body: 'اعتبار این بیمه‌نامه برای دستگاه {{assetId}} در تاریخ {{validTo}} به پایان رسید. این اعلان تمدید بیمه‌نامه را تأیید نمی‌کند. وضعیت بیمه را در پروندهٔ دستگاه بررسی کنید.',
  requiredVariables: ['assetId', 'coverage', 'validTo'],
  dateVariable: 'validTo',
  choice: { variable: 'coverage', labels: new Map(Object.entries(coverageLabels)) },
  actionPath: '/assets/{{assetId}}',
};

const inspectionExpiringTemplate: InAppTemplate = {
  key: 'inspection.expiring.in-app',
  version: TEMPLATE_CATALOGUE_VERSION,
  title: 'معاینه فنی دستگاه در حال انقضا است',
  body: 'اعتبار معاینه فنی دستگاه {{assetId}} تا {{daysRemaining}} روز دیگر ({{validTo}}) به پایان می‌رسد.',
  requiredVariables: ['assetId', 'validTo', 'daysRemaining'],
  actionPath: '/assets/{{assetId}}',
};

const maintenanceDueTemplate: InAppTemplate = {
  key: 'maintenance.due.in-app',
  version: TEMPLATE_CATALOGUE_VERSION,
  title: 'سررسید سرویس دستگاه',
  body: 'سرویس «{{title}}» دستگاه {{assetId}} بر اساس {{basis}} در وضعیت {{state}} است.',
  requiredVariables: ['assetId', 'title', 'basis', 'state'],
  actionPath: '/assets/{{assetId}}',
};

// ---------------------------------------------------------------------------
// The three NTF-001 rules
// ---------------------------------------------------------------------------

export const INSURANCE_EXPIRING_RULE: NotificationRule<z.infer<typeof insuranceExpiringPayload>> = {
  ruleKey: 'insurance.expiring',
  eventName: 'INSURANCE_EXPIRING',
  topic: SOURCE_TOPICS.insurance,
  payloadSchema: insuranceExpiringPayload,
  organizationId: (payload) => payload.organizationId,
  subjectType: 'InsurancePolicy',
  subjectId: (payload) => payload.policyId,
  // Banded on `daysRemaining`, which the producer already puts on the payload
  // so nobody recomputes a date. 120 sweeps → at most five buckets.
  dedupeBucket: (payload) => `band:${bandFor(payload.daysRemaining, EXPIRY_BANDS_DAYS)}`,
  contextAllowlist: ['assetId', 'policyId', 'insurerName', 'validTo', 'daysRemaining'],
  severity: 'WARNING',
  classification: 'ROUTINE',
  category: 'EXPIRY',
  mandatoryChannels: [],
  recipientRoles: ASSET_WARNING_RECIPIENTS,
  template: insuranceExpiringTemplate,
};

export const INSURANCE_EXPIRED_RULE: NotificationRule<z.infer<typeof insuranceExpiredPayload>> = {
  ruleKey: 'insurance.expired',
  eventName: 'INSURANCE_EXPIRED',
  eventVersion: 1,
  subjectProducer: 'asset-service',
  topic: SOURCE_TOPICS.insurance,
  payloadSchema: insuranceExpiredPayload,
  organizationId: (payload) => payload.organizationId,
  subjectType: 'InsurancePolicy',
  subjectId: (payload) => payload.policyId,
  dedupeBucket: () => 'expired',
  contextAllowlist: ['assetId', 'coverage', 'validTo'],
  severity: 'WARNING',
  classification: 'ROUTINE',
  category: 'EXPIRY',
  mandatoryChannels: [],
  recipientRoles: ASSET_WARNING_RECIPIENTS,
  template: insuranceExpiredTemplate,
};

export const INSURANCE_RECORDED_RULE: NotificationRule<z.infer<typeof insuranceRecordedPayload>> = {
  ruleKey: 'insurance.recorded',
  eventName: 'INSURANCE_RECORDED',
  eventVersion: 1,
  subjectProducer: 'asset-service',
  topic: SOURCE_TOPICS.insurance,
  payloadSchema: insuranceRecordedPayload,
  organizationId: ({ organizationId }) => organizationId,
  subjectType: 'InsurancePolicy',
  subjectId: ({ policyId }) => policyId,
  sourceIdentity: ({ policyId }) => ({
    aggregateId: policyId,
    streamKey: policyId,
    requireSequence: true,
  }),
  // A replay from a previous tenure must not consume the new owner's notice.
  dedupeBucket: ({ ownershipGeneration }) => `ownership:${ownershipGeneration}`,
  contextAllowlist: ['assetId', 'ownershipGeneration'],
  severity: 'INFO',
  classification: 'ROUTINE',
  category: 'POLICIES',
  mandatoryChannels: [],
  requiresScopedOptIn: true,
  requiresCurrentPolicyOwner: true,
  recipientRoles: ['FLEET_MANAGER', 'ORGANIZATION_ADMIN', 'UNION_ADMIN'],
  template: {
    key: 'insurance.recorded.in-app',
    version: TEMPLATE_CATALOGUE_VERSION,
    title: 'ثبت بیمه‌نامه در رستا',
    body: 'اطلاعات بیمه‌نامه در رستا ثبت شد. این پیام به معنای تأیید صدور بیمه‌نامه از سوی بیمه‌گر نیست.',
    requiredVariables: ['assetId'],
    actionPath: '/assets/{{assetId}}',
  },
};

const CLAIM_ACTION_PATH = '/assets/{{assetId}}#insurance-claims';

const claimRule = {
  eventVersion: 1,
  subjectProducer: 'asset-service',
  topic: SOURCE_TOPICS.insurance,
  organizationId: (payload: z.infer<typeof claimIdentity>) => payload.organizationId,
  subjectType: 'InsuranceClaim',
  subjectId: (payload: z.infer<typeof claimIdentity>) => payload.claimId,
  sourceIdentity: ({ claimId }: z.infer<typeof claimIdentity>) => ({
    aggregateId: claimId,
    streamKey: claimId,
    requireSequence: true,
  }),
  severity: 'INFO',
  classification: 'ROUTINE',
  category: 'CLAIMS',
  mandatoryChannels: [],
  requiresScopedOptIn: true,
  // Match the asset service's start-review guard, not the policy expiry audience.
  recipientRoles: ['FLEET_MANAGER', 'ORGANIZATION_ADMIN', 'UNION_ADMIN'],
} as const;

export const INSURANCE_CLAIM_OPENED_RULE: NotificationRule<
  z.infer<typeof insuranceClaimOpenedPayload>
> = {
  ...claimRule,
  ruleKey: 'insurance.claim-opened',
  eventName: 'INSURANCE_CLAIM_OPENED',
  payloadSchema: insuranceClaimOpenedPayload,
  dedupeBucket: () => 'opened',
  contextAllowlist: ['assetId'],
  template: {
    key: 'insurance.claim-opened.in-app',
    version: TEMPLATE_CATALOGUE_VERSION,
    title: 'پروندهٔ خسارت جدید',
    body: 'برای بررسی پروندهٔ تازه، بخش خسارت‌های بیمهٔ دستگاه را ببینید.',
    requiredVariables: ['assetId'],
    actionPath: CLAIM_ACTION_PATH,
  },
};

export const INSURANCE_CLAIM_DOCUMENT_ATTACHED_RULE: NotificationRule<
  z.infer<typeof insuranceClaimDocumentAttachedPayload>
> = {
  ...claimRule,
  ruleKey: 'insurance.claim-document-attached',
  eventName: 'INSURANCE_CLAIM_DOCUMENT_ATTACHED',
  payloadSchema: insuranceClaimDocumentAttachedPayload,
  // A claim can receive many documents. Keep the opaque reference out of the bucket.
  dedupeBucket: ({ documentId }) => createHash('sha256').update(documentId).digest('hex'),
  contextAllowlist: ['assetId'],
  template: {
    key: 'insurance.claim-document-attached.in-app',
    version: TEMPLATE_CATALOGUE_VERSION,
    title: 'پروندهٔ خسارت بیمه',
    body: 'مدرک تازه‌ای به پروندهٔ خسارت افزوده شد.',
    requiredVariables: ['assetId'],
    actionPath: CLAIM_ACTION_PATH,
  },
};

export const INSURANCE_CLAIM_REVIEW_STARTED_RULE: NotificationRule<
  z.infer<typeof insuranceClaimReviewStartedPayload>
> = {
  ...claimRule,
  ruleKey: 'insurance.claim-review-started',
  eventName: 'INSURANCE_CLAIM_REVIEW_STARTED',
  payloadSchema: insuranceClaimReviewStartedPayload,
  dedupeBucket: () => 'review-started',
  contextAllowlist: ['assetId'],
  template: {
    key: 'insurance.claim-review-started.in-app',
    version: TEMPLATE_CATALOGUE_VERSION,
    title: 'پروندهٔ خسارت بیمه',
    body: 'بررسی پروندهٔ خسارت آغاز شد.',
    requiredVariables: ['assetId'],
    actionPath: CLAIM_ACTION_PATH,
  },
};

export const INSURANCE_CLAIM_SETTLEMENT_RECORDED_RULE: NotificationRule<
  z.infer<typeof insuranceClaimSettlementRecordedPayload>
> = {
  ...claimRule,
  ruleKey: 'insurance.claim-settlement-recorded',
  eventName: 'INSURANCE_CLAIM_SETTLEMENT_RECORDED',
  payloadSchema: insuranceClaimSettlementRecordedPayload,
  dedupeBucket: () => 'settlement-recorded',
  contextAllowlist: ['assetId'],
  template: {
    key: 'insurance.claim-settlement-recorded.in-app',
    version: TEMPLATE_CATALOGUE_VERSION,
    title: 'پروندهٔ خسارت بیمه',
    body: 'وضعیت تسویه در پروندهٔ خسارت ثبت شد.',
    requiredVariables: ['assetId'],
    actionPath: CLAIM_ACTION_PATH,
  },
};

export const INSURANCE_CLAIM_DECIDED_RULE: NotificationRule<
  z.infer<typeof insuranceClaimDecidedPayload>
> = {
  ...claimRule,
  ruleKey: 'insurance.claim-decided',
  eventName: 'INSURANCE_CLAIM_DECIDED',
  payloadSchema: insuranceClaimDecidedPayload,
  dedupeBucket: () => 'decided',
  contextAllowlist: ['assetId', 'decision'],
  template: {
    key: 'insurance.claim-decided.in-app',
    version: TEMPLATE_CATALOGUE_VERSION,
    title: 'نتیجهٔ بررسی پروندهٔ خسارت',
    body: '{{decision}} برای مشاهدهٔ جزئیات، بخش خسارت‌های بیمهٔ دستگاه را ببینید.',
    requiredVariables: ['assetId', 'decision'],
    choice: {
      variable: 'decision',
      labels: new Map([
        ['APPROVED', 'درخواست خسارت تأیید شد.'],
        ['REJECTED', 'درخواست خسارت رد شد.'],
      ]),
    },
    actionPath: CLAIM_ACTION_PATH,
  },
};

export const INSPECTION_EXPIRING_RULE: NotificationRule<z.infer<typeof inspectionExpiringPayload>> =
  {
    ruleKey: 'inspection.expiring',
    eventName: 'INSPECTION_EXPIRING',
    topic: SOURCE_TOPICS.insurance,
    payloadSchema: inspectionExpiringPayload,
    organizationId: (payload) => payload.organizationId,
    subjectType: 'TechnicalInspection',
    subjectId: (payload) => payload.inspectionId,
    dedupeBucket: (payload) => `band:${bandFor(payload.daysRemaining, EXPIRY_BANDS_DAYS)}`,
    contextAllowlist: ['assetId', 'inspectionId', 'validTo', 'daysRemaining'],
    severity: 'WARNING',
    classification: 'ROUTINE',
    category: 'EXPIRY',
    mandatoryChannels: [],
    recipientRoles: ASSET_WARNING_RECIPIENTS,
    template: inspectionExpiringTemplate,
  };

export const MAINTENANCE_DUE_RULE: NotificationRule<z.infer<typeof maintenanceDuePayload>> = {
  ruleKey: 'maintenance.due',
  eventName: 'MAINTENANCE_DUE',
  topic: SOURCE_TOPICS.maintenance,
  payloadSchema: maintenanceDuePayload,
  organizationId: (payload) => payload.organizationId,
  subjectType: 'MaintenanceSchedule',
  subjectId: (payload) => payload.scheduleId,
  // The producer already guards re-announcement (`due_announced_at IS NULL`),
  // so the bucket is the state: a DUE_SOON and a later OVERDUE are two
  // different things to say, a second DUE_SOON is not.
  dedupeBucket: (payload) => `state:${payload.state}`,
  contextAllowlist: ['scheduleId', 'assetId', 'title', 'basis', 'state', 'dueBy', 'dueAtMeter'],
  severity: 'WARNING',
  classification: 'ROUTINE',
  category: 'MAINTENANCE',
  mandatoryChannels: [],
  recipientRoles: ASSET_WARNING_RECIPIENTS,
  template: maintenanceDueTemplate,
};

const FULFILLMENT_PREFIX = 'FUL_';
const DISPUTE_PREFIX = 'DSP_';
const SETTLEMENT_PREFIX = 'STL_';
const settlementIdSchema = z
  .string()
  .startsWith(SETTLEMENT_PREFIX)
  .refine((id) => ULID_REGEX.test(id.slice(SETTLEMENT_PREFIX.length)));
const orderParties = z.object({
  orderId: prefixedIdSchema(ID_PREFIXES.order),
  buyerOrganizationId: organizationIdSchema,
  supplierOrganizationId: organizationIdSchema,
});

// ADR-052 § 1-a. Older placements lack a promise and zero lead time is valid.
// Project away offer lines and prices before constructing the intent.
const orderCreatedPayload = orderParties
  .extend({
    createdAt: z.iso.datetime(),
    promisedDeliveryAt: z.iso.datetime().max(MAX_CONTEXT_STRING_LENGTH).optional(),
  })
  .refine((payload) => payload.buyerOrganizationId !== payload.supplierOrganizationId, {
    path: ['supplierOrganizationId'],
  })
  .refine(
    ({ createdAt, promisedDeliveryAt }) =>
      promisedDeliveryAt === undefined || Date.parse(promisedDeliveryAt) >= Date.parse(createdAt),
    { path: ['promisedDeliveryAt'] },
  );

const orderConfirmedPayload = orderParties
  .extend({ confirmedAt: z.iso.datetime() })
  .refine((payload) => payload.buyerOrganizationId !== payload.supplierOrganizationId, {
    path: ['supplierOrganizationId'],
  });

const orderFulfilledPayload = orderParties
  .extend({
    fulfillmentId: z
      .string()
      .startsWith(FULFILLMENT_PREFIX)
      .refine((id) => ULID_REGEX.test(id.slice(FULFILLMENT_PREFIX.length))),
    trackingReference: plainText().min(1).max(128).nullable(),
    fulfilledAt: z.iso.datetime(),
    receiptDueAt: z.iso.datetime(),
  })
  .refine((payload) => payload.buyerOrganizationId !== payload.supplierOrganizationId, {
    path: ['supplierOrganizationId'],
  })
  .refine((payload) => Date.parse(payload.receiptDueAt) > Date.parse(payload.fulfilledAt), {
    path: ['receiptDueAt'],
  });

const disputeIdSchema = z
  .string()
  .startsWith(DISPUTE_PREFIX)
  .refine((id) => ULID_REGEX.test(id.slice(DISPUTE_PREFIX.length)));

const orderDisputedPayload = orderParties
  .extend({
    disputeId: disputeIdSchema,
    // Escalations carry economic-service's original text. Validate its bounds and discard it.
    reason: keptTextWithin(z.string().trim(), TRANSACTION_TEXT_BOUNDS.disputeReason),
    raisedBy: plainText().min(1).max(128),
    raisedAt: z.iso.datetime(),
  })
  .refine((payload) => payload.buyerOrganizationId !== payload.supplierOrganizationId, {
    path: ['supplierOrganizationId'],
  });

const orderDisputeResolvedPayload = orderParties
  .extend({
    disputeId: disputeIdSchema,
    outcome: z.enum(['SETTLE', 'REFUND']),
    // Pre-D-083 events have no orderStatus. Never infer receipt from a decision.
    orderStatus: z
      .enum([
        'FUNDS_HELD',
        'CONFIRMED',
        'AWAITING_RECEIPT_CONFIRMATION',
        'RECEIPT_CONFIRMED',
        'CANCELLING',
      ])
      .optional(),
    responsibility: z.enum(['SUPPLIER', 'BUYER', 'PLATFORM', 'UNDETERMINED']),
    resolvedBy: plainText().min(1).max(128),
    resolvedAt: z.iso.datetime(),
  })
  .refine((payload) => payload.buyerOrganizationId !== payload.supplierOrganizationId, {
    path: ['supplierOrganizationId'],
  })
  .refine(
    ({ outcome, orderStatus }) =>
      orderStatus === undefined || (outcome === 'REFUND') === (orderStatus === 'CANCELLING'),
    { path: ['orderStatus'] },
  );

const orderWithAmount = orderParties.extend({
  totalAmountMinor: z.string().regex(/^\d{1,30}$/),
  currency: plainText().min(3).max(8),
});

const orderFundsHeldPayload = orderWithAmount
  .extend({
    transactionId: prefixedIdSchema(ID_PREFIXES.transaction),
    status: z.enum(['FUNDS_HELD', 'CANCELLING']),
    heldAt: z.iso.datetime(),
  })
  .refine((payload) => payload.buyerOrganizationId !== payload.supplierOrganizationId, {
    path: ['supplierOrganizationId'],
  });

const orderSettlementStartedPayload = orderWithAmount
  .extend({ startedAt: z.iso.datetime() })
  .refine((payload) => payload.buyerOrganizationId !== payload.supplierOrganizationId, {
    path: ['supplierOrganizationId'],
  });

const orderFailurePayload = orderWithAmount
  .extend({ failedAt: z.iso.datetime() })
  .refine((payload) => payload.buyerOrganizationId !== payload.supplierOrganizationId, {
    path: ['supplierOrganizationId'],
  });

const orderCancelledPayload = orderWithAmount
  .extend({
    reason: keptTextWithin(z.string().trim(), TRANSACTION_TEXT_BOUNDS.closingReason),
    cancelledBy: plainText().min(1).max(128),
    cancelledAt: z.iso.datetime(),
    cancellationCause: z.enum(['SUPPLIER', 'BUYER', 'PLATFORM', 'UNDETERMINED']).optional(),
  })
  .refine((payload) => payload.buyerOrganizationId !== payload.supplierOrganizationId, {
    path: ['supplierOrganizationId'],
  });

const orderReceiptConfirmedPayload = orderWithAmount
  .extend({
    confirmedBy: plainText().min(1).max(128),
    confirmedAt: z.iso.datetime(),
  })
  .refine((payload) => payload.buyerOrganizationId !== payload.supplierOrganizationId, {
    path: ['supplierOrganizationId'],
  });

const orderCompletedPayload = orderWithAmount
  .extend({
    commissionAmountMinor: orderWithAmount.shape.totalAmountMinor,
    netAmountMinor: orderWithAmount.shape.totalAmountMinor,
    settlementId: settlementIdSchema,
    completedAt: z.iso.datetime(),
  })
  .refine((payload) => payload.buyerOrganizationId !== payload.supplierOrganizationId, {
    path: ['supplierOrganizationId'],
  });

const reviewSubmittedPayload = orderParties
  .extend({
    reviewId: orderReviewReceiptSchema.shape.id,
    rating: orderReviewReceiptSchema.shape.rating,
    qualityRating: orderReviewReceiptSchema.shape.rating.optional(),
    submittedAt: z.iso.datetime(),
  })
  .refine((payload) => payload.buyerOrganizationId !== payload.supplierOrganizationId, {
    path: ['supplierOrganizationId'],
  });

// The supplier stream spans multiple qualifications and suspensions. Bind
// each notice to its own aggregate and link only to the supplier record.
function supplierAggregateId(prefix: string): z.ZodString {
  return z
    .string()
    .startsWith(prefix)
    .refine((id) => ULID_REGEX.test(id.slice(prefix.length)));
}

const supplierReference = z.object({
  supplierId: prefixedIdSchema(ID_PREFIXES.supplier),
  organizationId: organizationIdSchema,
});

const supplierRule = {
  eventVersion: 1,
  topic: SOURCE_TOPICS.supplier,
  subjectProducer: 'supplier-service',
  organizationId: (payload: z.infer<typeof supplierReference>) => payload.organizationId,
  contextAllowlist: ['supplierId'],
  classification: 'ROUTINE',
  category: 'SUPPLIERS',
  requiresScopedOptIn: true,
  mandatoryChannels: [],
  // Match supplier-service's own-organization access, including the auditor veto.
  recipientRoles: ['ORGANIZATION_ADMIN', 'SUPPLIER', 'WORKSHOP', 'CONTRACTOR'],
  excludedRoles: ['AUDITOR'],
} as const;

const supplierTemplate = {
  version: TEMPLATE_CATALOGUE_VERSION,
  requiredVariables: ['supplierId'],
  actionPath: '/suppliers/{{supplierId}}',
  body: 'برای بررسی وضعیت فعلی، پروندهٔ تأمین‌کننده را ببینید.',
} as const;

const supplierQualification = supplierReference.extend({
  qualificationId: supplierAggregateId('QLF_'),
});
type SupplierQualification = z.infer<typeof supplierQualification>;

// Validate the decision variant, then discard the reviewer, capabilities and
// rejection reason before the intent (including its context) is constructed.
const supplierDecision = supplierQualification.extend({
  decidedBy: referenceId().min(1).max(64),
  decidedAt: z.iso.datetime(),
});
const decidedCapabilities = z
  .array(z.enum(['GOODS_SUPPLY', 'WORKSHOP_SERVICE', 'CONTRACTING']))
  .min(1);

function qualificationReference({
  supplierId,
  organizationId,
  qualificationId,
}: SupplierQualification): SupplierQualification {
  return { supplierId, organizationId, qualificationId };
}

const supplierQualificationRule = {
  ...supplierRule,
  subjectType: 'Qualification',
  subjectId: (payload: SupplierQualification) => payload.qualificationId,
  sourceIdentity: (payload: SupplierQualification) => ({
    aggregateId: payload.qualificationId,
    streamKey: payload.supplierId,
    requireSequence: true,
  }),
} as const;

export const SUPPLIER_QUALIFIED_RULE: NotificationRule<SupplierQualification> = {
  ...supplierQualificationRule,
  ruleKey: 'supplier.qualified',
  eventName: 'SUPPLIER_QUALIFIED',
  payloadSchema: supplierDecision
    .extend({ qualifiedFor: decidedCapabilities })
    .transform(qualificationReference)
    .pipe(supplierQualification),
  severity: 'INFO',
  dedupeBucket: () => 'qualified',
  template: {
    ...supplierTemplate,
    key: 'supplier.qualified.in-app',
    title: 'درخواست احراز صلاحیت تأمین‌کننده تأیید شد',
  },
};

export const SUPPLIER_REJECTED_RULE: NotificationRule<SupplierQualification> = {
  ...supplierQualificationRule,
  ruleKey: 'supplier.rejected',
  eventName: 'SUPPLIER_REJECTED',
  payloadSchema: supplierDecision
    .extend({ rejectedFor: decidedCapabilities, reason: z.string().min(1).max(500) })
    .transform(qualificationReference)
    .pipe(supplierQualification),
  severity: 'WARNING',
  dedupeBucket: () => 'rejected',
  template: {
    ...supplierTemplate,
    key: 'supplier.rejected.in-app',
    title: 'درخواست احراز صلاحیت تأمین‌کننده رد شد',
  },
};

const supplierSuspension = supplierReference.extend({
  suspensionId: supplierAggregateId('SSP_'),
});
type SupplierSuspension = z.infer<typeof supplierSuspension>;

const supplierSuspensionRule = {
  ...supplierRule,
  subjectType: 'Suspension',
  subjectId: (payload: SupplierSuspension) => payload.suspensionId,
  sourceIdentity: (payload: SupplierSuspension) => ({
    aggregateId: payload.suspensionId,
    streamKey: payload.supplierId,
    requireSequence: true,
  }),
} as const;

export const SUPPLIER_SUSPENDED_RULE: NotificationRule<SupplierSuspension> = {
  ...supplierSuspensionRule,
  ruleKey: 'supplier.suspended',
  eventName: 'SUPPLIER_SUSPENDED',
  payloadSchema: supplierSuspension.extend({ until: z.null(), suspendedAt: z.iso.datetime() }),
  severity: 'WARNING',
  dedupeBucket: () => 'suspended',
  template: {
    ...supplierTemplate,
    key: 'supplier.suspended.in-app',
    title: 'فعالیت تأمین‌کننده تعلیق شد',
  },
};

export const SUPPLIER_REINSTATED_RULE: NotificationRule<SupplierSuspension> = {
  ...supplierSuspensionRule,
  ruleKey: 'supplier.reinstated',
  eventName: 'SUPPLIER_REINSTATED',
  payloadSchema: supplierSuspension.extend({ reinstatedAt: z.iso.datetime() }),
  severity: 'INFO',
  dedupeBucket: () => 'reinstated',
  template: {
    ...supplierTemplate,
    key: 'supplier.reinstated.in-app',
    title: 'تعلیق تأمین‌کننده رفع شد',
  },
};

const offerTerms = z.object({
  offerId: prefixedIdSchema(ID_PREFIXES.offer),
  productId: prefixedIdSchema(ID_PREFIXES.product),
  supplierOrganizationId: organizationIdSchema,
  unitPriceMinor: z.string().regex(/^\d{1,30}$/),
  currency: plainText().min(3).max(8),
  availableQuantity: z.number().int().nonnegative(),
  leadTimeDays: z.number().int().nonnegative(),
  version: z.number().int().positive(),
});

const offerPublishedPayload = offerTerms.extend({ publishedAt: z.iso.datetime() });
const offerUpdatedPayload = offerTerms
  .extend({
    minimumQuantity: z.number().int().positive(),
    previousStatus: z.enum(['DRAFT', 'PUBLISHED', 'SUSPENDED', 'WITHDRAWN']),
    status: z.enum(['DRAFT', 'SUSPENDED', 'WITHDRAWN']),
    changedFields: z
      .array(z.enum(['unitPriceMinor', 'availableQuantity', 'leadTimeDays', 'status']))
      .min(1)
      .refine((fields) => new Set(fields).size === fields.length),
    updatedBy: plainText().min(1).max(128),
    updatedAt: z.iso.datetime(),
  })
  .refine(
    ({ previousStatus, status, changedFields }) =>
      (previousStatus !== status) === changedFields.includes('status'),
    { path: ['changedFields'] },
  );

const supplierReceipt = {
  severity: 'INFO',
  classification: 'ROUTINE',
  category: 'SUPPLIERS',
  requiresScopedOptIn: true,
  mandatoryChannels: [],
  recipientRoles: ['ORGANIZATION_ADMIN', 'SUPPLIER'],
  excludedRoles: ['AUDITOR'],
} as const;

const rfqSourceIdentity = ({ rfqId }: { rfqId: string }) => ({
  aggregateType: RFQ_AGGREGATE,
  aggregateId: rfqId,
  streamKey: rfqId,
  requireSequence: true,
});

const rfqSupplierReceipt = {
  ...supplierReceipt,
  eventVersion: 1,
  topic: SOURCE_TOPICS.procurement,
  subjectProducer: 'procurement-service',
  schemaInput: 'envelope',
  sourceIdentity: rfqSourceIdentity,
  contextAllowlist: [],
  recipientRoles: ['SUPPLIER'],
  excludedRoles: ['AUDITOR', 'SYSTEM_ADMIN', 'UNION_ADMIN'],
} as const;

// Validate the full event before projecting only the fields needed for routing.
const rfqInvitationEnvelope = z
  .object({
    actor: z.object({ type: z.literal('USER'), id: userIdSchema }),
    anonymous: z.never().optional(),
    payload: rfqIssuedPayloadSchema,
  })
  .refine(({ actor, payload }) => actor.id === payload.issuedBy, { path: ['actor'] })
  .transform(
    ({ payload: { organizationId, rfqId, rfqVersion, invitedSupplierOrganizationIds } }) => ({
      organizationId,
      rfqId,
      rfqVersion,
      invitedSupplierOrganizationIds,
    }),
  )
  .pipe(
    rfqIssuedPayloadSchema
      .pick({
        organizationId: true,
        rfqId: true,
        rfqVersion: true,
        invitedSupplierOrganizationIds: true,
      })
      .refine(
        ({ organizationId, invitedSupplierOrganizationIds }) =>
          !invitedSupplierOrganizationIds.includes(organizationId),
        { path: ['invitedSupplierOrganizationIds'] },
      ),
  );

/** ADR-070 § 3. Only invited suppliers may learn that an RFQ was issued. */
export const RFQ_ISSUED_RULE: NotificationRule<z.infer<typeof rfqInvitationEnvelope>> = {
  ...rfqSupplierReceipt,
  ruleKey: 'rfq.invited',
  eventName: PROCUREMENT_RFQ_EVENTS.RFQ_ISSUED,
  payloadSchema: rfqInvitationEnvelope,
  organizationId: ({ organizationId }) => organizationId,
  recipientOrganizationIds: ({ invitedSupplierOrganizationIds }) => invitedSupplierOrganizationIds,
  subjectType: RFQ_AGGREGATE,
  subjectId: ({ rfqId }) => rfqId,
  dedupeBucket: ({ rfqVersion }) => String(rfqVersion),
  template: {
    key: 'rfq.invited.in-app',
    version: TEMPLATE_CATALOGUE_VERSION,
    requiredVariables: [],
    title: 'دعوت به استعلام قیمت محرمانه',
    body: 'سازمان شما برای ارائهٔ پیشنهاد قیمت دعوت شده است. جزئیات و مهلت ارسال را در «دعوت‌های تأمین‌کننده» ببینید.',
    actionPath: '/procurement/discovery?view=supplier',
  },
};

function privateMemberSubject(
  organizationId: string,
  sourcePartitionKey: string,
  userId: string,
): string {
  return createHash('sha256')
    .update([organizationId, sourcePartitionKey, userId].join('|'))
    .digest('hex');
}

// ADR-070 §§ 4, 9. The buyer owns the stream. Only the submitting supplier
// member may read the acknowledgement. Discard all receipt evidence at intake.
const quotationSubmittedEnvelope = z
  .object({
    tenantId: organizationIdSchema,
    actor: z.object({ type: z.literal('USER'), id: userIdSchema }),
    anonymous: z.never().optional(),
    occurredAt: z.string().check(isoDateTime()),
    payload: quotationSubmittedPayloadSchema,
  })
  .refine(({ actor, payload }) => actor.id === payload.submittedBy, { path: ['actor'] })
  .refine(({ payload }) => payload.organizationId !== payload.supplierOrganizationId, {
    path: ['payload', 'supplierOrganizationId'],
  })
  .refine(({ occurredAt, payload }) => Date.parse(occurredAt) === Date.parse(payload.receivedAt), {
    path: ['payload', 'receivedAt'],
  })
  .transform(({ payload: { organizationId, supplierOrganizationId, rfqId, submittedBy } }) => ({
    organizationId,
    supplierOrganizationId,
    rfqId,
    submittedBy,
  }))
  .pipe(
    z.object({
      organizationId: organizationIdSchema,
      supplierOrganizationId: organizationIdSchema,
      rfqId: quotationSubmittedPayloadSchema.shape.rfqId,
      submittedBy: userIdSchema,
    }),
  );

export const QUOTATION_SUBMITTED_RULE: NotificationRule<
  z.infer<typeof quotationSubmittedEnvelope>
> = {
  ...rfqSupplierReceipt,
  ruleKey: 'quotation.submitted',
  eventName: PROCUREMENT_QUOTATION_EVENTS.QUOTATION_SUBMITTED,
  payloadSchema: quotationSubmittedEnvelope,
  organizationId: ({ organizationId }) => organizationId,
  recipientOrganizationId: ({ supplierOrganizationId }) => supplierOrganizationId,
  subjectType: 'Quotation',
  subjectId: ({ supplierOrganizationId, rfqId, submittedBy }) =>
    privateMemberSubject(supplierOrganizationId, rfqId, submittedBy),
  matchesRecipient: ({ organizationId, sourcePartitionKey, subjectId }, userId, roles) =>
    roles.includes('SUPPLIER') &&
    !rfqSupplierReceipt.excludedRoles.some((role) => roles.includes(role)) &&
    privateMemberSubject(organizationId, sourcePartitionKey, userId) === subjectId,
  dedupeBucket: () => 'submitted',
  template: {
    key: 'quotation.submitted.in-app',
    version: TEMPLATE_CATALOGUE_VERSION,
    requiredVariables: [],
    title: 'پیشنهاد قیمت شما دریافت شد',
    body: 'برای بررسی رسید پیشنهاد محرمانهٔ خود، به بخش «دعوت‌های تأمین‌کننده» بروید.',
    actionPath: '/procurement/discovery?view=supplier',
  },
};

// ADR-056. Both manual releases and expiries travel on the stock item stream.
// Keep only the routing and deduplication fields after checking the v1 facts.
const inventoryId = z.string().min(1).max(128);
const inventoryService = 'inventory-service';

// Delivery and preference metadata only. The ordered shipment caller owns intake.
export const SHIPMENT_DISPATCHED_RULE: NotificationRule<ShipmentDispatchedPayload> = {
  ruleKey: 'shipment.dispatched',
  eventName: INVENTORY_SHIPMENT_EVENTS.SHIPMENT_DISPATCHED,
  eventVersion: 1,
  topic: SOURCE_TOPICS.inventory,
  subjectProducer: inventoryService,
  payloadSchema: shipmentDispatchedPayloadSchema,
  organizationId: ({ organizationId }) => organizationId,
  recipientOrganizationId: ({ consigneeOrganizationId }) => consigneeOrganizationId,
  sourceIdentity: ({ shipmentId }) => ({
    aggregateId: shipmentId,
    streamKey: shipmentId,
    requireSequence: true,
  }),
  subjectType: SHIPMENT_AGGREGATE,
  subjectId: ({ shipmentId }) => shipmentId,
  // Two owners can address the same consignee with the same shipment ID.
  dedupeBucket: ({ organizationId }) => organizationId,
  contextAllowlist: [],
  severity: 'INFO',
  classification: 'ROUTINE',
  category: 'ORDERS',
  requiresScopedOptIn: true,
  mandatoryChannels: [],
  recipientRoles: inventoryConsigneeReaderRoles(),
  excludedRoles: INVENTORY_EXCLUDED_ROLES,
  template: {
    key: 'shipment.dispatched.in-app',
    version: TEMPLATE_CATALOGUE_VERSION,
    requiredVariables: [],
    title: 'محموله ارسال شد',
    body: 'محموله‌ای به مقصد سازمان شما ارسال شد.',
  },
};
const stockRelease = z.object({
  organizationId: organizationIdSchema,
  stockItemId: z.string().regex(/^SKI_[0-7][0-9A-HJKMNP-TV-Z]{25}$/),
  reservationId: z.string().regex(/^SRV_[0-7][0-9A-HJKMNP-TV-Z]{25}$/),
  reason: z.enum(['RELEASED', 'EXPIRED']),
});
const stockReleasedEnvelope = z
  .object({
    actor: z.discriminatedUnion('type', [
      z.object({ type: z.literal('SERVICE'), id: z.literal(inventoryService) }),
      z.object({ type: z.literal('USER'), id: userIdSchema }),
    ]),
    anonymous: z.never().optional(),
    occurredAt: z.string().check(isoDateTime({ offset: false })),
    payload: z.strictObject({
      ...stockRelease.shape,
      warehouseId: inventoryId,
      productId: inventoryId,
      movementId: inventoryId,
      itemVersion: z.number().int().positive(),
      onHandAfter: z.number().int().nonnegative(),
      reservedAfter: z.number().int().nonnegative(),
      holderOrganizationId: organizationIdSchema,
      orderReference: z
        .string()
        .regex(/^(ORD|PO|ADJ)_[0-9A-HJKMNP-TV-Z]{26}$/)
        .nullable(),
      quantity: z.number().int().positive(),
      releasedBy: userIdSchema.nullable(),
      releasedAt: z.string().check(isoDateTime({ offset: false })),
    }),
  })
  .refine(({ payload }) => payload.holderOrganizationId === payload.organizationId, {
    path: ['payload', 'holderOrganizationId'],
  })
  .refine(
    ({ actor, payload }) =>
      payload.reason === 'EXPIRED'
        ? actor.type === 'SERVICE' && payload.releasedBy === null
        : actor.type === 'USER' && actor.id === payload.releasedBy,
    { path: ['payload', 'releasedBy'] },
  )
  .refine(({ occurredAt, payload }) => Date.parse(occurredAt) === Date.parse(payload.releasedAt), {
    path: ['payload', 'releasedAt'],
  })
  .transform(({ payload: { organizationId, stockItemId, reservationId, reason } }) => ({
    organizationId,
    stockItemId,
    reservationId,
    reason,
  }))
  .pipe(stockRelease);

export const STOCK_RESERVATION_EXPIRED_RULE: NotificationRule<z.infer<typeof stockRelease>> = {
  ruleKey: 'stock-reservation.expired',
  eventName: 'STOCK_RELEASED',
  eventVersion: 1,
  topic: SOURCE_TOPICS.inventory,
  subjectProducer: inventoryService,
  schemaInput: 'envelope',
  payloadSchema: stockReleasedEnvelope,
  matches: ({ reason }) => reason === 'EXPIRED',
  organizationId: ({ organizationId }) => organizationId,
  recipientOrganizationId: ({ organizationId }) => organizationId,
  sourceIdentity: ({ stockItemId }) => ({
    aggregateType: 'StockItem',
    aggregateId: stockItemId,
    streamKey: stockItemId,
    requireSequence: true,
  }),
  // Distinct reservations on one item may expire together or arrive out of order.
  subjectType: 'StockReservation',
  subjectId: ({ reservationId }) => reservationId,
  dedupeBucket: () => 'expired',
  contextAllowlist: [],
  severity: 'WARNING',
  classification: 'ROUTINE',
  category: 'EXPIRY',
  requiresScopedOptIn: true,
  mandatoryChannels: [],
  recipientRoles: inventoryOperatorRoles(),
  excludedRoles: INVENTORY_EXCLUDED_ROLES,
  template: {
    key: 'stock-reservation.expired.in-app',
    version: TEMPLATE_CATALOGUE_VERSION,
    requiredVariables: [],
    title: 'مهلت رزرو موجودی تمام شد',
    body: 'موجودی رزروشده آزاد شد. برای تأمین سفارش‌ها، موجودی قابل تخصیص را دوباره بررسی کنید.',
    actionPath: '/inventory',
  },
};

const procurementBuyerReceipt = {
  eventVersion: 1,
  topic: SOURCE_TOPICS.procurement,
  subjectProducer: 'procurement-service',
  schemaInput: 'envelope',
  organizationId: ({ organizationId }: { organizationId: string }) => organizationId,
  // Explicit routing requires a matching service context even for same-tenant receipts.
  recipientOrganizationId: ({ organizationId }: { organizationId: string }) => organizationId,
  contextAllowlist: [],
  severity: 'INFO',
  classification: 'ROUTINE',
  category: 'ORDERS',
  requiresScopedOptIn: true,
  mandatoryChannels: [],
  recipientRoles: ['ORGANIZATION_ADMIN', 'PROCUREMENT_USER'],
  excludedRoles: ['AUDITOR', 'SYSTEM_ADMIN', 'UNION_ADMIN', 'SUPPLIER'],
} as const;

// Keep the payload owner for the intake tenant check. Cancellation details stay in procurement.
const rfqCancelledEnvelope = z
  .object({
    tenantId: organizationIdSchema,
    actor: z.object({ type: z.literal('USER'), id: userIdSchema }),
    anonymous: z.never().optional(),
    occurredAt: z.string().check(isoDateTime()),
    payload: rfqCancelledPayloadSchema,
  })
  .refine(({ actor, payload }) => actor.id === payload.cancelledBy, { path: ['actor'] })
  .refine(({ occurredAt, payload }) => Date.parse(occurredAt) === Date.parse(payload.cancelledAt), {
    path: ['payload', 'cancelledAt'],
  })
  .transform(({ payload: { organizationId, rfqId } }) => ({ organizationId, rfqId }))
  .pipe(rfqCancelledPayloadSchema.pick({ organizationId: true, rfqId: true }));

export const RFQ_CANCELLED_RULE: NotificationRule<z.infer<typeof rfqCancelledEnvelope>> = {
  ...procurementBuyerReceipt,
  ruleKey: 'rfq.cancelled',
  eventName: PROCUREMENT_RFQ_EVENTS.RFQ_CANCELLED,
  payloadSchema: rfqCancelledEnvelope,
  sourceIdentity: rfqSourceIdentity,
  subjectType: RFQ_AGGREGATE,
  subjectId: ({ rfqId }) => rfqId,
  dedupeBucket: () => 'cancelled',
  template: {
    key: 'rfq.cancelled.in-app',
    version: TEMPLATE_CATALOGUE_VERSION,
    requiredVariables: [],
    title: 'استعلام قیمت لغو شد',
    body: 'استعلام قیمت گروهی سازمان شما لغو شد. برای پیگیری، فهرست استعلام‌های خرید را ببینید.',
    actionPath: '/procurement/discovery?view=buyer',
  },
};

// ADR-070 §§ 6, 9. The issuing buyer is the outbox tenant. Neither the
// approving actor's organization nor the selected supplier is a destination.
const purchaseOrderIdSchema = z.string().regex(/^PO_[0-7][0-9A-HJKMNP-TV-Z]{25}$/);
const purchaseOrderIssuedEnvelope = z
  .object({
    tenantId: organizationIdSchema,
    actor: z.object({ type: z.literal('USER'), id: userIdSchema }),
    anonymous: z.never().optional(),
    occurredAt: z.string().check(isoDateTime()),
    payload: z.strictObject({
      purchaseOrderId: purchaseOrderIdSchema,
      rfqId: quotationSubmittedPayloadSchema.shape.rfqId,
      quotationId: quotationSubmittedPayloadSchema.shape.quotationId,
      supplierOrganizationId: quotationSubmittedPayloadSchema.shape.supplierOrganizationId,
      quantity: rfqIssuedPayloadSchema.shape.totalQuantity,
      approvalRequestId: purchaseOrderApprovalActionPayloadSchema.shape.approvalId,
      issuedAt: z.string().check(isoDateTime()),
    }),
  })
  .refine(({ tenantId, payload }) => tenantId !== payload.supplierOrganizationId, {
    path: ['payload', 'supplierOrganizationId'],
  })
  .refine(({ occurredAt, payload }) => Date.parse(occurredAt) === Date.parse(payload.issuedAt), {
    path: ['payload', 'issuedAt'],
  })
  .transform(({ tenantId, payload }) => ({
    organizationId: tenantId,
    purchaseOrderId: payload.purchaseOrderId,
  }))
  .pipe(z.object({ organizationId: organizationIdSchema, purchaseOrderId: purchaseOrderIdSchema }));

export const PURCHASE_ORDER_ISSUED_RULE: NotificationRule<
  z.infer<typeof purchaseOrderIssuedEnvelope>
> = {
  ...procurementBuyerReceipt,
  ruleKey: 'purchase-order.issued',
  eventName: 'PURCHASE_ORDER_ISSUED',
  payloadSchema: purchaseOrderIssuedEnvelope,
  sourceIdentity: ({ purchaseOrderId }) => ({
    aggregateId: purchaseOrderId,
    streamKey: purchaseOrderId,
    requireSequence: true,
  }),
  subjectType: 'PurchaseOrder',
  subjectId: ({ purchaseOrderId }) => purchaseOrderId,
  dedupeBucket: () => 'issued',
  template: {
    key: 'purchase-order.issued.in-app',
    version: TEMPLATE_CATALOGUE_VERSION,
    requiredVariables: [],
    title: 'سفارش خرید صادر شد',
    body: 'سفارش خرید سازمان شما صادر شد. برای پیگیری، فهرست استعلام‌های خرید را ببینید.',
    actionPath: '/procurement/discovery?view=buyer',
  },
};

const offerReceipt = {
  ...supplierReceipt,
  eventVersion: 1,
  topic: SOURCE_TOPICS.marketplace,
  subjectProducer: 'marketplace-service',
  organizationId: ({ supplierOrganizationId }) => supplierOrganizationId,
  subjectType: 'Offer',
  subjectId: ({ offerId }) => offerId,
  sourceIdentity: ({ offerId }) => ({
    aggregateId: offerId,
    streamKey: offerId,
    requireSequence: true,
  }),
  contextAllowlist: [],
} as const satisfies Partial<NotificationRule<z.infer<typeof offerTerms>>>;

const offerTemplate = {
  version: TEMPLATE_CATALOGUE_VERSION,
  requiredVariables: [],
  body: 'برای بررسی وضعیت فعلی، فهرست پیشنهادهای فروش را ببینید.',
  actionPath: '/marketplace/offers',
} as const;

export const OFFER_PUBLISHED_RULE: NotificationRule<z.infer<typeof offerPublishedPayload>> = {
  ...offerReceipt,
  ruleKey: 'offer.published',
  eventName: 'OFFER_PUBLISHED',
  payloadSchema: offerPublishedPayload,
  // Marketplace republishes visible edits. Replays of the same version share a receipt.
  dedupeBucket: ({ version }) => String(version),
  template: {
    ...offerTemplate,
    key: 'offer.published.in-app',
    title: 'پیشنهاد فروش شما منتشر شد',
  },
};

export const OFFER_UPDATED_RULE: NotificationRule<z.infer<typeof offerUpdatedPayload>> = {
  ...offerReceipt,
  ruleKey: 'offer.updated',
  eventName: 'OFFER_UPDATED',
  payloadSchema: offerUpdatedPayload,
  matches: ({ previousStatus }) => previousStatus === 'PUBLISHED',
  // Bind the delivery key and authenticated source to the same supplier before ingest.
  recipientOrganizationId: offerReceipt.organizationId,
  // Unpublishing and republishing can leave the price version unchanged.
  dedupeBucket: (_payload, streamSeq) => 'change:' + streamSeq,
  template: {
    ...offerTemplate,
    key: 'offer.updated.in-app',
    title: 'نمایش پیشنهاد فروش شما متوقف شد',
  },
};

const buyerOrderRule = {
  topic: SOURCE_TOPICS.marketplace,
  subjectProducer: 'marketplace-service',
  organizationId: (payload: z.infer<typeof orderParties>) => payload.buyerOrganizationId,
  subjectType: 'Order',
  subjectId: (payload: z.infer<typeof orderParties>) => payload.orderId,
  contextAllowlist: ['orderId'],
  severity: 'INFO',
  classification: 'ROUTINE',
  category: 'ORDERS',
  mandatoryChannels: [],
  recipientRoles: ['ORGANIZATION_ADMIN', 'PROCUREMENT_USER'],
} as const;

const orderTemplate = {
  version: TEMPLATE_CATALOGUE_VERSION,
  requiredVariables: ['orderId'],
  actionPath: '/orders/{{orderId}}',
} as const;

// ADR-048: each step, from filing through cancellation or resolution, is a separate fact per return.
const buyerReturnRule = {
  ...buyerOrderRule,
  eventVersion: 1,
  subjectType: RETURN_REQUEST_AGGREGATE,
  subjectId: (payload: { returnRequestId: string }) => payload.returnRequestId,
  contextAllowlist: ['returnRequestId'],
} as const;

const returnTemplate = {
  version: TEMPLATE_CATALOGUE_VERSION,
  requiredVariables: ['returnRequestId'],
  body: 'برای مشاهدهٔ نتیجه، صفحهٔ درخواست مرجوعی را ببینید.',
  actionPath: '/returns/{{returnRequestId}}',
} as const;

function distinctReturnParties(payload: z.infer<typeof orderParties>): boolean {
  return payload.buyerOrganizationId !== payload.supplierOrganizationId;
}

const returnSourceIdentity = ({ returnRequestId }: { returnRequestId: string }) => ({
  aggregateId: returnRequestId,
  streamKey: returnRequestId,
  requireSequence: true,
});

const returnFiling = {
  ...buyerReturnRule,
  eventName: RETURN_REQUEST_EVENTS.RETURN_REQUESTED,
  payloadSchema: returnRequestedPayloadSchema.refine(distinctReturnParties, {
    path: ['supplierOrganizationId'],
  }),
  sourceIdentity: returnSourceIdentity,
  dedupeBucket: () => 'requested',
} as const;

export const RETURN_REQUESTED_SUPPLIER_RULE: AdditionalRecipient<ReturnRequestedPayload> = {
  ...returnFiling,
  ...supplierReceipt,
  ruleKey: 'return.requested-supplier',
  recipientOrganizationId: ({ supplierOrganizationId }) => supplierOrganizationId,
  template: {
    ...returnTemplate,
    key: 'return.requested-supplier.in-app',
    title: 'درخواست مرجوعی جدید دریافت شد',
    body: 'برای بررسی درخواست خریدار، جزئیات مرجوعی را ببینید.',
  },
};

export const RETURN_REQUESTED_RULE: NotificationRule<ReturnRequestedPayload> = {
  ...returnFiling,
  ruleKey: 'return.requested',
  additionalRecipient: RETURN_REQUESTED_SUPPLIER_RULE,
  template: {
    ...returnTemplate,
    key: 'return.requested.in-app',
    title: 'درخواست مرجوعی ثبت شد',
    body: 'برای پیگیری، صفحهٔ درخواست مرجوعی را ببینید.',
  },
};

const returnAuthorization = {
  ...buyerReturnRule,
  eventName: RETURN_REQUEST_EVENTS.RETURN_AUTHORIZED,
  payloadSchema: returnAuthorizedPayloadSchema.refine(distinctReturnParties, {
    path: ['supplierOrganizationId'],
  }),
  sourceIdentity: returnSourceIdentity,
  dedupeBucket: () => 'authorized',
} as const;

export const RETURN_AUTHORIZED_SUPPLIER_RULE: AdditionalRecipient<ReturnAuthorizedPayload> = {
  ...returnAuthorization,
  ...supplierReceipt,
  ruleKey: 'return.authorized-supplier',
  recipientOrganizationId: ({ supplierOrganizationId }) => supplierOrganizationId,
  template: {
    ...returnTemplate,
    key: 'return.authorized-supplier.in-app',
    title: 'پذیرش درخواست مرجوعی ثبت شد',
    body: 'برای پیگیری ارسال کالا از سوی خریدار، جزئیات مرجوعی را ببینید.',
  },
};

export const RETURN_AUTHORIZED_RULE: NotificationRule<ReturnAuthorizedPayload> = {
  ...returnAuthorization,
  ruleKey: 'return.authorized',
  additionalRecipient: RETURN_AUTHORIZED_SUPPLIER_RULE,
  template: {
    ...returnTemplate,
    key: 'return.authorized.in-app',
    title: 'تأمین‌کننده درخواست مرجوعی را پذیرفت',
  },
};

const returnRejection = {
  ...buyerReturnRule,
  eventName: RETURN_REQUEST_EVENTS.RETURN_REJECTED,
  payloadSchema: returnRejectedPayloadSchema.refine(distinctReturnParties, {
    path: ['supplierOrganizationId'],
  }),
  sourceIdentity: returnSourceIdentity,
  dedupeBucket: () => 'rejected',
} as const;

export const RETURN_REJECTED_SUPPLIER_RULE: AdditionalRecipient<ReturnRejectedPayload> = {
  ...returnRejection,
  ...supplierReceipt,
  ruleKey: 'return.rejected-supplier',
  recipientOrganizationId: ({ supplierOrganizationId }) => supplierOrganizationId,
  template: {
    ...returnTemplate,
    key: 'return.rejected-supplier.in-app',
    title: 'رد درخواست مرجوعی ثبت شد',
  },
};

export const RETURN_REJECTED_RULE: NotificationRule<ReturnRejectedPayload> = {
  ...returnRejection,
  ruleKey: 'return.rejected',
  additionalRecipient: RETURN_REJECTED_SUPPLIER_RULE,
  template: {
    ...returnTemplate,
    key: 'return.rejected.in-app',
    title: 'تأمین‌کننده درخواست مرجوعی را رد کرد',
  },
};

const returnCancellation = {
  ...buyerReturnRule,
  eventName: RETURN_REQUEST_EVENTS.RETURN_CANCELLED,
  payloadSchema: returnCancelledPayloadSchema.refine(distinctReturnParties, {
    path: ['supplierOrganizationId'],
  }),
  sourceIdentity: returnSourceIdentity,
  dedupeBucket: () => 'cancelled',
} as const;

export const RETURN_CANCELLED_SUPPLIER_RULE: AdditionalRecipient<ReturnCancelledPayload> = {
  ...returnCancellation,
  ...supplierReceipt,
  ruleKey: 'return.cancelled-supplier',
  recipientOrganizationId: ({ supplierOrganizationId }) => supplierOrganizationId,
  template: {
    ...returnTemplate,
    key: 'return.cancelled-supplier.in-app',
    title: 'درخواست مرجوعی لغو شد',
    body: 'خریدار درخواست را لغو کرد. پردازش این مرجوعی را متوقف کنید.',
  },
};

export const RETURN_CANCELLED_RULE: NotificationRule<ReturnCancelledPayload> = {
  ...returnCancellation,
  ruleKey: 'return.cancelled',
  additionalRecipient: RETURN_CANCELLED_SUPPLIER_RULE,
  contextAllowlist: ['returnRequestId', 'cancelledFrom'],
  template: {
    ...returnTemplate,
    key: 'return.cancelled.in-app',
    title: 'درخواست مرجوعی لغو شد',
    requiredVariables: ['returnRequestId', 'cancelledFrom'],
    body: '{{cancelledFrom}}',
    choice: {
      variable: 'cancelledFrom',
      labels: new Map([
        ['REQUESTED', 'خریدار پیش از تأیید تأمین‌کننده درخواست را لغو کرد.'],
        ['AUTHORIZED', 'خریدار پس از تأیید تأمین‌کننده درخواست را لغو کرد.'],
      ]),
    },
  },
};

const returnTransit = {
  ...buyerReturnRule,
  eventName: RETURN_REQUEST_EVENTS.RETURN_IN_TRANSIT,
  payloadSchema: returnInTransitPayloadSchema.refine(distinctReturnParties, {
    path: ['supplierOrganizationId'],
  }),
  sourceIdentity: returnSourceIdentity,
  dedupeBucket: () => 'in-transit',
} as const;

export const RETURN_IN_TRANSIT_SUPPLIER_RULE: AdditionalRecipient<ReturnInTransitPayload> = {
  ...returnTransit,
  ...supplierReceipt,
  ruleKey: 'return.in-transit-supplier',
  recipientOrganizationId: ({ supplierOrganizationId }) => supplierOrganizationId,
  template: {
    ...returnTemplate,
    key: 'return.in-transit-supplier.in-app',
    title: 'مرسولهٔ مرجوعی در راه است',
    body: 'برای پیگیری مرسولهٔ ارسالی خریدار، جزئیات مرجوعی را ببینید.',
  },
};

export const RETURN_IN_TRANSIT_RULE: NotificationRule<ReturnInTransitPayload> = {
  ...returnTransit,
  ruleKey: 'return.in-transit',
  additionalRecipient: RETURN_IN_TRANSIT_SUPPLIER_RULE,
  template: {
    ...returnTemplate,
    key: 'return.in-transit.in-app',
    title: 'مرسولهٔ مرجوعی در راه است',
    body: 'برای پیگیری مرسوله، صفحهٔ درخواست مرجوعی را ببینید.',
  },
};

const returnReceipt = {
  ...buyerReturnRule,
  eventName: RETURN_REQUEST_EVENTS.RETURN_RECEIVED,
  payloadSchema: returnReceivedPayloadSchema.refine(distinctReturnParties, {
    path: ['supplierOrganizationId'],
  }),
  sourceIdentity: returnSourceIdentity,
  dedupeBucket: () => 'received',
} as const;

const returnReceiptTemplate = {
  ...returnTemplate,
  body: 'برای مشاهدهٔ جزئیات، صفحهٔ درخواست مرجوعی را ببینید.',
} as const;

export const RETURN_RECEIVED_SUPPLIER_RULE: AdditionalRecipient<ReturnReceivedPayload> = {
  ...returnReceipt,
  ...supplierReceipt,
  ruleKey: 'return.received-supplier',
  recipientOrganizationId: ({ supplierOrganizationId }) => supplierOrganizationId,
  template: {
    ...returnReceiptTemplate,
    key: 'return.received-supplier.in-app',
    title: 'دریافت مرسولهٔ مرجوعی ثبت شد',
  },
};

export const RETURN_RECEIVED_RULE: NotificationRule<ReturnReceivedPayload> = {
  ...returnReceipt,
  ruleKey: 'return.received',
  additionalRecipient: RETURN_RECEIVED_SUPPLIER_RULE,
  template: {
    ...returnReceiptTemplate,
    key: 'return.received.in-app',
    title: 'تأمین‌کننده دریافت مرسولهٔ مرجوعی را ثبت کرد',
  },
};

const returnInspection = {
  ...buyerReturnRule,
  eventName: RETURN_REQUEST_EVENTS.RETURN_INSPECTED,
  payloadSchema: returnInspectedPayloadSchema.refine(distinctReturnParties, {
    path: ['supplierOrganizationId'],
  }),
  sourceIdentity: returnSourceIdentity,
  dedupeBucket: () => 'inspected',
} as const;

const returnInspectionTemplate = {
  ...returnTemplate,
  title: 'بازرسی کالای مرجوعی ثبت شد',
  body: 'برای پیگیری، صفحهٔ درخواست مرجوعی را ببینید.',
} as const;

export const RETURN_INSPECTED_SUPPLIER_RULE: AdditionalRecipient<ReturnInspectedPayload> = {
  ...returnInspection,
  ...supplierReceipt,
  ruleKey: 'return.inspected-supplier',
  recipientOrganizationId: ({ supplierOrganizationId }) => supplierOrganizationId,
  template: {
    ...returnInspectionTemplate,
    key: 'return.inspected-supplier.in-app',
  },
};

export const RETURN_INSPECTED_RULE: NotificationRule<ReturnInspectedPayload> = {
  ...returnInspection,
  ruleKey: 'return.inspected',
  additionalRecipient: RETURN_INSPECTED_SUPPLIER_RULE,
  template: {
    ...returnInspectionTemplate,
    key: 'return.inspected.in-app',
  },
};

const returnResolution = {
  ...buyerReturnRule,
  eventName: RETURN_REQUEST_EVENTS.RETURN_RESOLVED,
  payloadSchema: returnResolvedPayloadSchema.refine(distinctReturnParties, {
    path: ['supplierOrganizationId'],
  }),
  sourceIdentity: returnSourceIdentity,
  dedupeBucket: () => 'resolved',
} as const;

const returnResolutionTemplate = {
  ...returnTemplate,
  title: 'تکلیف کالای مرجوعی مشخص شد',
} as const;

export const RETURN_RESOLVED_SUPPLIER_RULE: AdditionalRecipient<ReturnResolvedPayload> = {
  ...returnResolution,
  ...supplierReceipt,
  ruleKey: 'return.resolved-supplier',
  recipientOrganizationId: ({ supplierOrganizationId }) => supplierOrganizationId,
  template: {
    ...returnResolutionTemplate,
    key: 'return.resolved-supplier.in-app',
  },
};

export const RETURN_RESOLVED_RULE: NotificationRule<ReturnResolvedPayload> = {
  ...returnResolution,
  ruleKey: 'return.resolved',
  additionalRecipient: RETURN_RESOLVED_SUPPLIER_RULE,
  template: {
    ...returnResolutionTemplate,
    key: 'return.resolved.in-app',
  },
};

interface AdditionalRecipient<TPayload> extends NotificationRule<TPayload> {
  recipientOrganizationId(payload: TPayload): string;
  /** Preserve a primary-only legacy event when both stream fields are absent. */
  readonly skipIfStreamAbsent?: true;
  readonly additionalRecipient?: never;
}

const placementBody = 'شمارهٔ سفارش شما {{orderId}} است.';

const orderSourceIdentity = ({ orderId }: z.infer<typeof orderParties>) => ({
  aggregateId: orderId,
  streamKey: orderId,
  requireSequence: true,
});

const orderPlacement = {
  ...buyerOrderRule,
  eventName: 'ORDER_CREATED',
  eventVersion: 1,
  payloadSchema: orderCreatedPayload,
  sourceIdentity: orderSourceIdentity,
  dedupeBucket: () => 'created',
} as const;

export const ORDER_CREATED_SUPPLIER_RULE: AdditionalRecipient<z.infer<typeof orderCreatedPayload>> =
  {
    ...orderPlacement,
    ...supplierReceipt,
    ruleKey: 'order.created-supplier',
    recipientOrganizationId: ({ supplierOrganizationId }) => supplierOrganizationId,
    template: {
      ...orderTemplate,
      key: 'order.created-supplier.in-app',
      title: 'سفارش جدید قطعات دریافت شد',
      body: 'برای بررسی سفارش، جزئیات آن را ببینید.',
    },
  };

export const ORDER_CREATED_RULE: NotificationRule<z.infer<typeof orderCreatedPayload>> = {
  ...orderPlacement,
  ruleKey: 'order.created',
  additionalRecipient: ORDER_CREATED_SUPPLIER_RULE,
  contextAllowlist: ['orderId', 'promisedDeliveryAt'],
  template: {
    ...orderTemplate,
    key: 'order.created.in-app',
    title: 'سفارش قطعات ثبت شد',
    dateVariable: 'promisedDeliveryAt',
    body: `${placementBody} تاریخ وعده‌داده‌شده برای تحویل {{promisedDeliveryAt}} است.`,
    bodyWithoutDate: placementBody,
  },
};

const orderFundsHold = {
  ...buyerOrderRule,
  eventName: 'ORDER_FUNDS_HELD',
  eventVersion: 1,
  payloadSchema: orderFundsHeldPayload,
  dedupeBucket: () => 'funds-held',
} as const;

export const ORDER_FUNDS_HELD_SUPPLIER_RULE: AdditionalRecipient<
  z.infer<typeof orderFundsHeldPayload>
> = {
  ...orderFundsHold,
  ...supplierReceipt,
  ruleKey: 'order.funds-held-supplier',
  matches: ({ status }) => status === 'FUNDS_HELD',
  sourceIdentity: orderSourceIdentity,
  recipientOrganizationId: ({ supplierOrganizationId }) => supplierOrganizationId,
  template: {
    ...orderTemplate,
    key: 'order.funds-held-supplier.in-app',
    title: 'سفارش قطعات در انتظار تأیید شماست',
    body: 'جزئیات سفارش را بررسی کنید و در صورت پذیرش، آن را تأیید کنید.',
  },
};

export const ORDER_FUNDS_HELD_RULE: NotificationRule<z.infer<typeof orderFundsHeldPayload>> = {
  ...orderFundsHold,
  ruleKey: 'order.funds-held',
  additionalRecipient: ORDER_FUNDS_HELD_SUPPLIER_RULE,
  contextAllowlist: ['orderId', 'status'],
  template: {
    ...orderTemplate,
    key: 'order.funds-held.in-app',
    requiredVariables: ['orderId', 'status'],
    title: 'رزرو وجه سفارش قطعات',
    body: '{{status}}',
    choice: {
      variable: 'status',
      labels: new Map([
        ['FUNDS_HELD', 'وجه سفارش رزرو شد. برای پیگیری، جزئیات سفارش را ببینید.'],
        [
          'CANCELLING',
          'وجه سفارش رزرو شد و لغو سفارش در جریان است. آزادسازی وجه هنوز تأیید نشده است.',
        ],
      ]),
    },
  },
};

const orderConfirmation = {
  ...buyerOrderRule,
  eventName: 'ORDER_CONFIRMED',
  eventVersion: 1,
  payloadSchema: orderConfirmedPayload,
  dedupeBucket: () => 'confirmed',
} as const;

export const ORDER_CONFIRMED_SUPPLIER_RULE: AdditionalRecipient<
  z.infer<typeof orderConfirmedPayload>
> = {
  ...orderConfirmation,
  ...supplierReceipt,
  ruleKey: 'order.confirmed-supplier',
  skipIfStreamAbsent: true,
  sourceIdentity: orderSourceIdentity,
  recipientOrganizationId: ({ supplierOrganizationId }) => supplierOrganizationId,
  template: {
    ...orderTemplate,
    key: 'order.confirmed-supplier.in-app',
    title: 'پذیرش سفارش قطعات ثبت شد',
    body: 'برای پیگیری سفارش، جزئیات آن را ببینید.',
  },
};

export const ORDER_CONFIRMED_RULE: NotificationRule<z.infer<typeof orderConfirmedPayload>> = {
  ...orderConfirmation,
  ruleKey: 'order.confirmed',
  additionalRecipient: ORDER_CONFIRMED_SUPPLIER_RULE,
  template: {
    ...orderTemplate,
    key: 'order.confirmed.in-app',
    title: 'تأمین‌کننده سفارش قطعات را پذیرفت',
    body: 'برای پیگیری سفارش، جزئیات آن را ببینید.',
  },
};

const orderFulfillment = {
  ...buyerOrderRule,
  eventName: 'ORDER_FULFILLED',
  eventVersion: 1,
  payloadSchema: orderFulfilledPayload,
  dedupeBucket: () => 'fulfilled',
} as const;

export const ORDER_FULFILLED_SUPPLIER_RULE: AdditionalRecipient<
  z.infer<typeof orderFulfilledPayload>
> = {
  ...orderFulfillment,
  ...supplierReceipt,
  ruleKey: 'order.fulfilled-supplier',
  skipIfStreamAbsent: true,
  sourceIdentity: orderSourceIdentity,
  recipientOrganizationId: ({ supplierOrganizationId }) => supplierOrganizationId,
  template: {
    ...orderTemplate,
    key: 'order.fulfilled-supplier.in-app',
    title: 'سفارش قطعات در انتظار تأیید دریافت از سوی خریدار است',
    body: 'انجام سفارش ثبت شد. وضعیت تأیید دریافت را در صفحهٔ سفارش پیگیری کنید.',
  },
};

export const ORDER_FULFILLED_RULE: NotificationRule<z.infer<typeof orderFulfilledPayload>> = {
  ...orderFulfillment,
  ruleKey: 'order.fulfilled',
  additionalRecipient: ORDER_FULFILLED_SUPPLIER_RULE,
  template: {
    ...orderTemplate,
    key: 'order.fulfilled.in-app',
    title: 'سفارش قطعات در انتظار تأیید دریافت است',
    body: 'تأمین‌کننده انجام سفارش را ثبت کرده است. جزئیات سفارش را بررسی کنید و فقط پس از تحویل، دریافت آن را تأیید کنید.',
  },
};

const orderReceiptConfirmation = {
  ...buyerOrderRule,
  eventName: 'ORDER_RECEIPT_CONFIRMED',
  eventVersion: 1,
  payloadSchema: orderReceiptConfirmedPayload,
  sourceIdentity: orderSourceIdentity,
  dedupeBucket: () => 'receipt-confirmed',
} as const;

export const ORDER_RECEIPT_CONFIRMED_SUPPLIER_RULE: AdditionalRecipient<
  z.infer<typeof orderReceiptConfirmedPayload>
> = {
  ...orderReceiptConfirmation,
  ...supplierReceipt,
  ruleKey: 'order.receipt-confirmed-supplier',
  recipientOrganizationId: ({ supplierOrganizationId }) => supplierOrganizationId,
  template: {
    ...orderTemplate,
    key: 'order.receipt-confirmed-supplier.in-app',
    title: 'خریدار دریافت سفارش قطعات را تأیید کرد',
    body: 'برای بررسی جزئیات، صفحهٔ سفارش را ببینید.',
  },
};

export const ORDER_RECEIPT_CONFIRMED_RULE: NotificationRule<
  z.infer<typeof orderReceiptConfirmedPayload>
> = {
  ...orderReceiptConfirmation,
  ruleKey: 'order.receipt-confirmed',
  additionalRecipient: ORDER_RECEIPT_CONFIRMED_SUPPLIER_RULE,
  template: {
    ...orderTemplate,
    key: 'order.receipt-confirmed.in-app',
    title: 'دریافت سفارش قطعات تأیید شد',
    body: 'تأیید دریافت این سفارش ثبت شد. جزئیات را در صفحه سفارش ببینید.',
  },
};

const orderCancellation = {
  ...buyerOrderRule,
  eventName: 'ORDER_CANCELLED',
  eventVersion: 1,
  payloadSchema: orderCancelledPayload,
  dedupeBucket: () => 'cancelled',
} as const;

export const ORDER_CANCELLED_SUPPLIER_RULE: AdditionalRecipient<
  z.infer<typeof orderCancelledPayload>
> = {
  ...orderCancellation,
  ...supplierReceipt,
  ruleKey: 'order.cancelled-supplier',
  matches: ({ cancellationCause }) => cancellationCause === 'BUYER',
  sourceIdentity: orderSourceIdentity,
  recipientOrganizationId: ({ supplierOrganizationId }) => supplierOrganizationId,
  template: {
    ...orderTemplate,
    key: 'order.cancelled-supplier.in-app',
    title: 'سفارش قطعات لغو شد',
    body: 'آماده‌سازی و ارسال این سفارش را متوقف کنید. جزئیات را در صفحه سفارش ببینید.',
  },
};

export const ORDER_CANCELLED_RULE: NotificationRule<z.infer<typeof orderCancelledPayload>> = {
  ...orderCancellation,
  ruleKey: 'order.cancelled',
  additionalRecipient: ORDER_CANCELLED_SUPPLIER_RULE,
  template: {
    ...orderTemplate,
    key: 'order.cancelled.in-app',
    title: 'سفارش قطعات لغو شد',
    body: 'برای بررسی جزئیات لغو، صفحه سفارش را ببینید.',
  },
};

const orderCompletion = {
  ...buyerOrderRule,
  eventName: 'ORDER_COMPLETED',
  eventVersion: 1,
  payloadSchema: orderCompletedPayload,
  sourceIdentity: orderSourceIdentity,
  dedupeBucket: () => 'completed',
} as const;

const orderCompletionTemplate = {
  ...orderTemplate,
  title: 'سفارش قطعات تکمیل شد',
  body: 'جزئیات سفارش تکمیل‌شده را در صفحه سفارش ببینید.',
} as const;

export const ORDER_COMPLETED_SUPPLIER_RULE: AdditionalRecipient<
  z.infer<typeof orderCompletedPayload>
> = {
  ...orderCompletion,
  ...supplierReceipt,
  ruleKey: 'order.completed-supplier',
  recipientOrganizationId: ({ supplierOrganizationId }) => supplierOrganizationId,
  template: { ...orderCompletionTemplate, key: 'order.completed-supplier.in-app' },
};

export const ORDER_COMPLETED_RULE: NotificationRule<z.infer<typeof orderCompletedPayload>> = {
  ...orderCompletion,
  ruleKey: 'order.completed',
  additionalRecipient: ORDER_COMPLETED_SUPPLIER_RULE,
  template: { ...orderCompletionTemplate, key: 'order.completed.in-app' },
};

export const REVIEW_SUBMITTED_RULE: NotificationRule<z.infer<typeof reviewSubmittedPayload>> = {
  ...supplierReceipt,
  ruleKey: 'review.submitted',
  eventName: 'REVIEW_SUBMITTED',
  eventVersion: 1,
  topic: SOURCE_TOPICS.marketplace,
  subjectProducer: 'marketplace-service',
  payloadSchema: reviewSubmittedPayload,
  // The buyer submits the review. Only the supplier receives the receipt.
  organizationId: ({ buyerOrganizationId }) => buyerOrganizationId,
  recipientOrganizationId: ({ supplierOrganizationId }) => supplierOrganizationId,
  subjectType: 'Review',
  subjectId: ({ reviewId }) => reviewId,
  sourceIdentity: ({ reviewId, orderId }) => ({
    aggregateId: reviewId,
    streamKey: orderId,
    requireSequence: true,
  }),
  dedupeBucket: () => 'submitted',
  contextAllowlist: ['orderId'],
  template: {
    ...orderTemplate,
    key: 'review.submitted.in-app',
    title: 'برای سفارش شما ارزیابی ثبت شد',
    body: 'جزئیات سفارش را در صفحه سفارش ببینید.',
  },
};

const orderDispute = {
  ...buyerOrderRule,
  eventName: 'ORDER_DISPUTED',
  eventVersion: 1,
  payloadSchema: orderDisputedPayload,
  sourceIdentity: orderSourceIdentity,
  // Marketplace assigns a fresh dispute ID even when the order has been disputed before.
  dedupeBucket: ({ disputeId }: z.infer<typeof orderDisputedPayload>) => disputeId,
} as const;

const orderDisputeTemplate = {
  ...orderTemplate,
  title: 'برای سفارش قطعات اختلاف ثبت شد',
  body: 'برای بررسی وضعیت اختلاف، جزئیات سفارش را ببینید.',
} as const;

export const ORDER_DISPUTED_SUPPLIER_RULE: AdditionalRecipient<
  z.infer<typeof orderDisputedPayload>
> = {
  ...orderDispute,
  ...supplierReceipt,
  ruleKey: 'order.disputed-supplier',
  severity: 'WARNING',
  recipientOrganizationId: ({ supplierOrganizationId }) => supplierOrganizationId,
  template: { ...orderDisputeTemplate, key: 'order.disputed-supplier.in-app' },
};

export const ORDER_DISPUTED_RULE: NotificationRule<z.infer<typeof orderDisputedPayload>> = {
  ...orderDispute,
  ruleKey: 'order.disputed',
  additionalRecipient: ORDER_DISPUTED_SUPPLIER_RULE,
  severity: 'WARNING',
  template: { ...orderDisputeTemplate, key: 'order.disputed.in-app' },
};

const orderDisputeResolved = {
  ...buyerOrderRule,
  eventName: 'ORDER_DISPUTE_RESOLVED',
  eventVersion: 1,
  payloadSchema: orderDisputeResolvedPayload,
  sourceIdentity: orderSourceIdentity,
  dedupeBucket: ({ disputeId }: z.infer<typeof orderDisputeResolvedPayload>) => disputeId,
  contextAllowlist: ['orderId', 'outcome'],
} as const;

const orderDisputeResolvedTemplate = {
  ...orderTemplate,
  requiredVariables: ['orderId', 'outcome'],
  title: 'نتیجهٔ رسیدگی به اختلاف سفارش قطعات ثبت شد',
  body: '{{outcome}} برای پیگیری، جزئیات سفارش را ببینید.',
  choice: {
    variable: 'outcome',
    labels: new Map([
      ['SETTLE', 'روند انجام سفارش از سر گرفته شد.'],
      ['REFUND', 'فرایند لغو سفارش آغاز شد. این پیام تأیید بازگشت وجه نیست.'],
    ]),
  },
} as const;

export const ORDER_DISPUTE_RESOLVED_SUPPLIER_RULE: AdditionalRecipient<
  z.infer<typeof orderDisputeResolvedPayload>
> = {
  ...orderDisputeResolved,
  ...supplierReceipt,
  ruleKey: 'order.dispute-resolved-supplier',
  recipientOrganizationId: ({ supplierOrganizationId }) => supplierOrganizationId,
  template: { ...orderDisputeResolvedTemplate, key: 'order.dispute-resolved-supplier.in-app' },
};

export const ORDER_DISPUTE_RESOLVED_RULE: NotificationRule<
  z.infer<typeof orderDisputeResolvedPayload>
> = {
  ...orderDisputeResolved,
  ruleKey: 'order.dispute-resolved',
  additionalRecipient: ORDER_DISPUTE_RESOLVED_SUPPLIER_RULE,
  template: { ...orderDisputeResolvedTemplate, key: 'order.dispute-resolved.in-app' },
};

const orderFailure = {
  ...buyerOrderRule,
  eventName: 'ORDER_FAILED',
  eventVersion: 1,
  payloadSchema: orderFailurePayload,
  sourceIdentity: orderSourceIdentity,
  dedupeBucket: () => 'failed',
} as const;

export const ORDER_FAILED_SUPPLIER_RULE: AdditionalRecipient<z.infer<typeof orderFailurePayload>> =
  {
    ...orderFailure,
    ...supplierReceipt,
    ruleKey: 'order.failed-supplier',
    severity: 'WARNING',
    recipientOrganizationId: ({ supplierOrganizationId }) => supplierOrganizationId,
    template: {
      ...orderTemplate,
      key: 'order.failed-supplier.in-app',
      title: 'ادامهٔ سفارش قطعات امکان‌پذیر نیست',
      body: 'این سفارش را آماده یا ارسال نکنید. جزئیات را در صفحه سفارش ببینید.',
    },
  };

export const ORDER_FAILED_RULE: NotificationRule<z.infer<typeof orderFailurePayload>> = {
  ...orderFailure,
  ruleKey: 'order.failed',
  additionalRecipient: ORDER_FAILED_SUPPLIER_RULE,
  severity: 'WARNING',
  template: {
    ...orderTemplate,
    key: 'order.failed.in-app',
    title: 'سفارش قطعات ناموفق بود',
    body: 'رزرو وجه برای این سفارش انجام نشد. جزئیات را در صفحه سفارش ببینید.',
  },
};

// Distinct attempts can share a timestamp. Prefer the source stream position when available.
function settlementAttemptBucket(timestamp: string, streamSeq?: number): string {
  return streamSeq === undefined ? timestamp : `attempt:${streamSeq}`;
}

const orderSettlementStart = {
  ...buyerOrderRule,
  eventName: 'ORDER_SETTLEMENT_STARTED',
  eventVersion: 1,
  payloadSchema: orderSettlementStartedPayload,
  sourceIdentity: orderSourceIdentity,
  dedupeBucket: (
    { startedAt }: z.infer<typeof orderSettlementStartedPayload>,
    streamSeq?: number,
  ) => settlementAttemptBucket(startedAt, streamSeq),
} as const;

const orderSettlementStartTemplate = {
  ...orderTemplate,
  title: 'تلاش برای تسویهٔ سفارش قطعات آغاز شد',
  body: 'برای بررسی نتیجه، جزئیات سفارش را ببینید.',
} as const;

export const ORDER_SETTLEMENT_STARTED_SUPPLIER_RULE: AdditionalRecipient<
  z.infer<typeof orderSettlementStartedPayload>
> = {
  ...orderSettlementStart,
  ...supplierReceipt,
  ruleKey: 'order.settlement-started-supplier',
  recipientOrganizationId: ({ supplierOrganizationId }) => supplierOrganizationId,
  template: {
    ...orderSettlementStartTemplate,
    key: 'order.settlement-started-supplier.in-app',
  },
};

export const ORDER_SETTLEMENT_STARTED_RULE: NotificationRule<
  z.infer<typeof orderSettlementStartedPayload>
> = {
  ...orderSettlementStart,
  ruleKey: 'order.settlement-started',
  additionalRecipient: ORDER_SETTLEMENT_STARTED_SUPPLIER_RULE,
  template: { ...orderSettlementStartTemplate, key: 'order.settlement-started.in-app' },
};

const orderSettlementFailure = {
  ...buyerOrderRule,
  eventName: 'ORDER_SETTLEMENT_FAILED',
  eventVersion: 1,
  payloadSchema: orderFailurePayload,
  sourceIdentity: orderSourceIdentity,
  dedupeBucket: ({ failedAt }: z.infer<typeof orderFailurePayload>, streamSeq?: number) =>
    settlementAttemptBucket(failedAt, streamSeq),
} as const;

const orderSettlementFailureTemplate = {
  ...orderTemplate,
  // Settlement may have committed before the reply was lost, or a retry may already have succeeded.
  title: 'نتیجهٔ تلاش برای تسویهٔ سفارش قطعات تأیید نشد',
  body: 'برای بررسی وضعیت فعلی، جزئیات سفارش را ببینید.',
} as const;

export const ORDER_SETTLEMENT_FAILED_SUPPLIER_RULE: AdditionalRecipient<
  z.infer<typeof orderFailurePayload>
> = {
  ...orderSettlementFailure,
  ...supplierReceipt,
  ruleKey: 'order.settlement-failed-supplier',
  severity: 'WARNING',
  recipientOrganizationId: ({ supplierOrganizationId }) => supplierOrganizationId,
  template: {
    ...orderSettlementFailureTemplate,
    key: 'order.settlement-failed-supplier.in-app',
  },
};

export const ORDER_SETTLEMENT_FAILED_RULE: NotificationRule<z.infer<typeof orderFailurePayload>> = {
  ...orderSettlementFailure,
  ruleKey: 'order.settlement-failed',
  additionalRecipient: ORDER_SETTLEMENT_FAILED_SUPPLIER_RULE,
  severity: 'WARNING',
  template: { ...orderSettlementFailureTemplate, key: 'order.settlement-failed.in-app' },
};

// Match the intent columns and exclude controls, whitespace and the dedupe separator.
const paymentIdentifier = z
  .string()
  .max(128)
  .regex(/^[^\s|\p{Cc}]+$/u);
const simulatedPaymentPayload = z.object({
  organizationId: paymentIdentifier,
  paymentIntentId: paymentIdentifier,
  simulated: z.literal(true),
});
const paymentAuthorizedPayload = simulatedPaymentPayload.extend({
  paymentIntentId: prefixedIdSchema(ID_PREFIXES.payment),
  walletId: paymentIdentifier,
  amountMinor: amountMinorSchema,
  currency: currencySchema,
  provider: z.string().min(1),
  authorizedAt: z.iso.datetime(),
});
const paymentCompletedPayload = simulatedPaymentPayload.extend({
  paymentIntentId: prefixedIdSchema(ID_PREFIXES.payment),
  transactionId: prefixedIdSchema(ID_PREFIXES.transaction),
  journalId: prefixedIdSchema(ID_PREFIXES.journal),
  completedAt: z.iso.datetime(),
});
const COMPENSATED = 'COMPENSATED';
const paymentFailedPayload = simulatedPaymentPayload.extend({
  reason: z
    .enum([
      'PROVIDER_DECLINED',
      'INSUFFICIENT_FUNDS',
      'ISSUER_TIMEOUT',
      'NOT_PERMITTED',
      'PROVIDER_UNAVAILABLE',
      'UNSUPPORTED_DIRECTIVE',
      'DECLINED',
      'CAPTURE_DECLINED',
      'WALLET_BALANCE_LIMIT',
      'CAPTURE_COMPENSATED',
      'CAPTURE_NOT_CREDITED',
    ])
    .transform((reason) => {
      // Keep the reconciliation signal for matches(). Only a display marker
      // may reach the inbox, never the provider's failure reason.
      if (reason === 'CAPTURE_NOT_CREDITED') return reason;
      return reason === 'CAPTURE_COMPENSATED' ? COMPENSATED : undefined;
    }),
  failedAt: z.iso.datetime(),
});
const captureUnreconciledPayload = simulatedPaymentPayload.extend({
  reason: z.enum(['WALLET_BALANCE_LIMIT', 'CAPTURE_NOT_CREDITED']),
  providerRefund: z.enum(['DECLINED', 'UNKNOWN']),
  detectedAt: z.iso.datetime(),
});
const refundUnreconciledPayload = simulatedPaymentPayload.extend({
  detectedAt: z.iso.datetime(),
});
const refundedPayload = simulatedPaymentPayload.extend({
  reversalJournalId: paymentIdentifier,
  refundedAt: z.iso.datetime(),
});
const refundFailedPayload = simulatedPaymentPayload.extend({
  reason: z.literal('PROVIDER_DECLINED'),
  failedAt: z.iso.datetime(),
});

const reconciliationKind = z.enum(['REFUND', 'UNCREDITED_REFUND']);
const reconciliationEscalatedPayload = simulatedPaymentPayload.extend({
  kind: reconciliationKind,
  marker: z
    .enum([
      'REFUND_REQUESTED',
      'REFUND_UNKNOWN',
      'REFUNDED_NOT_REVERSED',
      'REFUND_DECLINED_RELEASE_PENDING',
      'CAPTURED_REFUND_UNKNOWN',
    ])
    .nullable(),
  lastOutcome: z.string().regex(/^[A-Z][A-Z_]{0,63}$/),
  attempts: z.number().int().nonnegative(),
  escalatedAt: z.iso.datetime(),
});

const uncreditedAnswers = new Map([
  ['UNCREDITED_REFUNDED', 'REFUNDED'],
  ['UNCREDITED_DECLINED', 'DECLINED'],
  ['UNCREDITED_NOT_REACHED', 'NOT_FOUND'],
]);
export const UNCREDITED_RESOLUTIONS = [...uncreditedAnswers.keys()];
export const REFUND_NOT_REACHED = 'REFUND_NOT_REACHED';
const reconciliationResolvedPayload = simulatedPaymentPayload
  .extend({
    kind: reconciliationKind,
    marker: z.string().nullable(),
    providerRefund: z.enum(['REFUNDED', 'DECLINED', 'NOT_FOUND']).nullable(),
    resolution: z.enum([
      'REFUNDED',
      'REFUND_DECLINED',
      REFUND_NOT_REACHED,
      'UNCREDITED_REFUNDED',
      'UNCREDITED_DECLINED',
      'UNCREDITED_NOT_REACHED',
      'NOTHING_TO_RECONCILE',
    ]),
    resolvedAt: z.iso.datetime(),
  })
  .refine(
    ({ kind, marker, resolution, providerRefund }) => {
      if (resolution === 'NOTHING_TO_RECONCILE') return true;
      if (resolution === REFUND_NOT_REACHED) {
        return (
          kind === 'REFUND' &&
          providerRefund === 'NOT_FOUND' &&
          (marker === 'REFUND_UNKNOWN' || marker === 'REFUND_REQUESTED')
        );
      }
      const answer = uncreditedAnswers.get(resolution);
      if (!answer) return kind === 'REFUND';
      return (
        kind === 'UNCREDITED_REFUND' &&
        marker === 'CAPTURED_REFUND_UNKNOWN' &&
        providerRefund === answer
      );
    },
    { path: ['resolution'] },
  );

const rewardGrantedPayload = z.object({
  organizationId: organizationIdSchema,
  rewardId: prefixedIdSchema(ID_PREFIXES.reward),
  userId: userIdSchema,
});

function rewardSubject(
  organizationId: string | null,
  sourcePartitionKey: string,
  userId: string,
): string {
  if (organizationId === null) throw new Error('A reward receipt requires a tenant');
  return privateMemberSubject(organizationId, sourcePartitionKey, userId);
}

const privateReward = {
  eventVersion: 1,
  topic: SOURCE_TOPICS.economic,
  subjectProducer: 'economic-service',
  matchesRecipient: ({ organizationId, sourcePartitionKey, subjectId }, userId, roles) =>
    !roles.includes('AUDITOR') &&
    rewardSubject(organizationId, sourcePartitionKey, userId) === subjectId,
  contextAllowlist: [],
  severity: 'INFO',
  classification: 'ROUTINE',
  category: 'FINANCE',
  requiresScopedOptIn: true,
  mandatoryChannels: [],
  recipientRoles: [
    'DRIVER',
    'OPERATOR',
    'FLEET_MANAGER',
    'ORGANIZATION_ADMIN',
    'UNION_ADMIN',
    'SYSTEM_ADMIN',
  ],
} as const satisfies Partial<NotificationRule>;

export const REWARD_GRANTED_RULE: NotificationRule<z.infer<typeof rewardGrantedPayload>> = {
  ...privateReward,
  ruleKey: 'reward.granted',
  eventName: 'REWARD_GRANTED',
  payloadSchema: rewardGrantedPayload,
  organizationId: ({ organizationId }) => organizationId,
  subjectType: 'Reward',
  sourceIdentity: ({ rewardId }) => ({
    aggregateId: rewardId,
    streamKey: rewardId,
    requireSequence: true,
  }),
  subjectId: ({ organizationId, rewardId, userId }) =>
    rewardSubject(organizationId, rewardId, userId),
  dedupeBucket: () => 'granted',
  template: {
    version: TEMPLATE_CATALOGUE_VERSION,
    key: 'reward.granted.in-app',
    requiredVariables: [],
    actionPath: '/rewards',
    title: 'پاداش تازه‌ای برای شما ثبت شد',
    body: 'برای بررسی جزئیات، به بخش پاداش‌ها بروید.',
  },
};

// The producer compares level IDs. Distinct ranks can share a display name.
const levelName = z.string().trim().normalize().min(1);
const rewardLevelChangedPayload = z.object({
  organizationId: organizationIdSchema,
  userId: userIdSchema,
  from: levelName.nullable(),
  to: levelName,
  totalPoints: z.number().int().nonnegative(),
  changedAt: z.iso.datetime(),
});

function rewardBalanceKey({
  organizationId,
  userId,
}: z.infer<typeof rewardLevelChangedPayload>): string {
  return organizationId + ':' + userId;
}

export const REWARD_LEVEL_CHANGED_RULE: NotificationRule<
  z.infer<typeof rewardLevelChangedPayload>
> = {
  ...privateReward,
  ruleKey: 'reward.level-changed',
  eventName: 'REWARD_LEVEL_CHANGED',
  payloadSchema: rewardLevelChangedPayload,
  organizationId: ({ organizationId }) => organizationId,
  subjectType: 'RewardBalance',
  sourceIdentity: (payload) => {
    const key = rewardBalanceKey(payload);
    return { aggregateId: key, streamKey: key, requireSequence: true };
  },
  subjectId: (payload) =>
    rewardSubject(payload.organizationId, rewardBalanceKey(payload), payload.userId),
  // Each transition has its own sequence, including a return to a previous level.
  dedupeBucket: (_payload, streamSeq) => 'level:' + streamSeq,
  template: {
    version: TEMPLATE_CATALOGUE_VERSION,
    key: 'reward.level-changed.in-app',
    requiredVariables: [],
    actionPath: '/rewards',
    title: 'سطح مشارکت شما تغییر کرد',
    body: 'برای بررسی جزئیات، به بخش پاداش‌ها بروید.',
  },
};

const REWARD_RULE_PREFIX = 'RWR_';
const PURCHASE_TRIGGER = 'ORDER_COMPLETED';
const rewardRuleSnapshot = z
  .object({
    organizationId: organizationIdSchema.nullable(),
    triggerEvent: z.enum([PURCHASE_TRIGGER, 'USAGE_RECORDED', 'MAINTENANCE_COMPLETED']),
    rewardType: z.enum(['POINTS', 'CASHBACK']),
    creditPerPointMinor: amountMinorSchema.nullable(),
    status: z.enum(['ACTIVE', 'INACTIVE']),
  })
  .refine(
    (terms) =>
      terms.triggerEvent !== PURCHASE_TRIGGER ||
      (terms.status === 'INACTIVE' &&
        terms.rewardType === 'POINTS' &&
        terms.creditPerPointMinor === null),
    { path: ['status'] },
  );

const rewardRuleId = z
  .string()
  .startsWith(REWARD_RULE_PREFIX)
  .refine((id) => ULID_REGEX.test(id.slice(REWARD_RULE_PREFIX.length)));
const rewardRuleNotices = new Map([
  ['DRAFT_CREATED', 'پیش‌نویس قاعدهٔ پاداش خرید ثبت شد و غیرفعال است.'],
  ['DRAFT_UPDATED', 'پیش‌نویس قاعدهٔ پاداش خرید ویرایش شد و همچنان غیرفعال است.'],
  ['CREATED', 'قاعدهٔ پاداش ثبت شد.'],
  ['UPDATED', 'قاعدهٔ پاداش ویرایش شد.'],
  ['ACTIVATED', 'قاعدهٔ پاداش فعال شد.'],
  ['DEACTIVATED', 'قاعدهٔ پاداش غیرفعال شد.'],
] as const);
const rewardRuleReceipt = z.object({
  organizationId: organizationIdSchema.nullable(),
  ruleId: rewardRuleId,
  changedBy: userIdSchema,
  notice: z.enum([...rewardRuleNotices.keys()]),
});

const rewardRuleChangedPayload = z
  .object({
    ruleId: rewardRuleId,
    change: z.enum(['CREATED', 'UPDATED']),
    changedBy: userIdSchema,
    changedAt: z.iso.datetime(),
    before: rewardRuleSnapshot.nullable(),
    after: rewardRuleSnapshot,
  })
  .refine(({ change, before }) => (change === 'CREATED') === (before === null), {
    path: ['before'],
  })
  .refine(
    ({ before, after }) =>
      before === null ||
      (before.organizationId === after.organizationId &&
        before.triggerEvent === after.triggerEvent &&
        before.rewardType === after.rewardType &&
        before.creditPerPointMinor === after.creditPerPointMinor),
    { path: ['before'] },
  )
  .transform(({ ruleId, changedBy, change, before, after }) => {
    // Derive the only display field here. Never forward either snapshot or a supplied notice.
    let notice: z.infer<typeof rewardRuleReceipt>['notice'] = change;
    if (after.triggerEvent === PURCHASE_TRIGGER) notice = `DRAFT_${change}`;
    else if (before && before.status !== after.status) {
      notice = after.status === 'ACTIVE' ? 'ACTIVATED' : 'DEACTIVATED';
    }
    return { organizationId: after.organizationId, ruleId, changedBy, notice };
  })
  .pipe(rewardRuleReceipt);

type RuleChangeActor = Pick<
  z.infer<typeof rewardRuleReceipt>,
  'organizationId' | 'ruleId' | 'changedBy'
>;

const privateRuleReceipt = {
  ...privateReward,
  organizationId: ({ organizationId }) => organizationId,
  sourceIdentity: ({ ruleId }) => ({
    aggregateId: ruleId,
    streamKey: ruleId,
    requireSequence: true,
  }),
  subjectId: ({ organizationId, ruleId, changedBy }) =>
    rewardSubject(organizationId, ruleId, changedBy),
  recipientRoles: ['SYSTEM_ADMIN'],
  excludedRoles: ['AUDITOR'],
  matchesRecipient: (intent, userId, roles) =>
    roles.includes('SYSTEM_ADMIN') && privateReward.matchesRecipient(intent, userId, roles),
} as const satisfies Partial<NotificationRule<RuleChangeActor>>;

export const REWARD_RULE_CHANGED_RULE: NotificationRule<z.infer<typeof rewardRuleChangedPayload>> =
  {
    ...privateRuleReceipt,
    ruleKey: 'reward.rule-changed',
    eventName: 'REWARD_RULE_CHANGED',
    payloadSchema: rewardRuleChangedPayload,
    subjectType: 'RewardRule',
    dedupeBucket: (_payload, streamSeq) => 'change:' + streamSeq,
    contextAllowlist: ['notice'],
    template: {
      version: TEMPLATE_CATALOGUE_VERSION,
      key: 'reward.rule-changed.in-app',
      requiredVariables: ['notice'],
      actionPath: '/rewards/rules',
      title: 'رسید تغییر قاعدهٔ پاداش',
      body: '{{notice}}',
      choice: { variable: 'notice', labels: rewardRuleNotices },
    },
  };

const PARTICIPATION_RULE_PREFIX = 'PRL_';
const RECOGNITION_RULE_PREFIX = 'RCR_';
const participationRuleTerms = z.strictObject({
  version: z.number().int().positive(),
  windowDays: z.number().int().positive(),
  contributions: z
    .array(
      z.strictObject({
        triggerEvent: z.string().min(1),
        weight: z.number().int().positive(),
        maxPerWindow: z.number().int().positive().nullable(),
      }),
    )
    .min(1),
  label: z.string().nullable(),
});

const recognitionRuleTerms = z
  .strictObject({
    version: z.number().int().positive(),
    basis: z.enum(['REWARD_POINTS_CUMULATIVE', 'PARTICIPATION_SCORE']),
    levels: z.array(
      z.strictObject({
        rank: z.number().int().positive(),
        name: z.string().min(1),
        threshold: z.number().int().nonnegative(),
      }),
    ),
    badges: z.array(
      z.strictObject({
        code: z.string().min(1),
        name: z.string().min(1),
        threshold: z.number().int().nonnegative(),
      }),
    ),
    label: z.string().nullable(),
  })
  .refine(({ levels, badges }) => levels.length + badges.length > 0);

// These versions are platform-wide. The economic outbox records the acting
// tenant and user. Drop both snapshots before constructing the private receipt.
function versionedRuleChangedEnvelope(
  prefix: string,
  terms: z.ZodType<{ version: number }>,
): z.ZodType<RuleChangeActor & { organizationId: string }> {
  const ruleId = z
    .string()
    .startsWith(prefix)
    .refine((id) => ULID_REGEX.test(id.slice(prefix.length)));
  return z
    .object({
      tenantId: organizationIdSchema,
      actor: z.object({ type: z.literal('USER'), id: userIdSchema }),
      anonymous: z.never().optional(),
      payload: z
        .strictObject({
          ruleId,
          change: z.literal('CREATED'),
          changedBy: userIdSchema,
          changedAt: z.iso.datetime(),
          before: terms.nullable(),
          after: terms,
        })
        .refine(({ before, after }) => after.version === (before?.version ?? 0) + 1, {
          path: ['after', 'version'],
        }),
    })
    .refine(({ actor, payload }) => actor.id === payload.changedBy, { path: ['actor'] })
    .transform(({ tenantId, payload: { ruleId, changedBy } }) => ({
      organizationId: tenantId,
      ruleId,
      changedBy,
    }))
    .pipe(z.object({ organizationId: organizationIdSchema, ruleId, changedBy: userIdSchema }));
}

const participationRuleChangedEnvelope = versionedRuleChangedEnvelope(
  PARTICIPATION_RULE_PREFIX,
  participationRuleTerms,
);
const recognitionRuleChangedEnvelope = versionedRuleChangedEnvelope(
  RECOGNITION_RULE_PREFIX,
  recognitionRuleTerms,
);

const versionedRuleReceipt = {
  ...privateRuleReceipt,
  schemaInput: 'envelope',
  // Every version has its own immutable rule id (ADR-047).
  dedupeBucket: () => 'created',
} as const;

export const PARTICIPATION_RULE_CHANGED_RULE: NotificationRule<
  z.infer<typeof participationRuleChangedEnvelope>
> = {
  ...versionedRuleReceipt,
  ruleKey: 'reward.participation-rule-changed',
  eventName: 'PARTICIPATION_RULE_CHANGED',
  payloadSchema: participationRuleChangedEnvelope,
  subjectType: 'ParticipationRule',
  template: {
    version: TEMPLATE_CATALOGUE_VERSION,
    key: 'reward.participation-rule-changed.in-app',
    requiredVariables: [],
    actionPath: '/rewards/rules',
    title: 'رسید ثبت قاعدهٔ مشارکت',
    body: 'نسخهٔ جدید قاعدهٔ امتیاز مشارکت ثبت شد.',
  },
};

export const RECOGNITION_RULE_CHANGED_RULE: NotificationRule<
  z.infer<typeof recognitionRuleChangedEnvelope>
> = {
  ...versionedRuleReceipt,
  ruleKey: 'reward.recognition-rule-changed',
  eventName: 'RECOGNITION_RULE_CHANGED',
  payloadSchema: recognitionRuleChangedEnvelope,
  subjectType: 'RecognitionRule',
  template: {
    version: TEMPLATE_CATALOGUE_VERSION,
    key: 'reward.recognition-rule-changed.in-app',
    requiredVariables: [],
    actionPath: '/rewards/rules',
    title: 'رسید ثبت قاعدهٔ سطح و نشان‌ها',
    body: 'نسخهٔ جدید قاعدهٔ سطح و نشان‌ها ثبت شد.',
  },
};

const settlementParties = z
  .object({
    transactionId: prefixedIdSchema(ID_PREFIXES.transaction),
    organizationId: organizationIdSchema,
    payerOrganizationId: organizationIdSchema,
    payeeOrganizationId: organizationIdSchema,
  })
  .refine(
    ({ organizationId, payerOrganizationId, payeeOrganizationId }) =>
      organizationId === payerOrganizationId && payerOrganizationId !== payeeOrganizationId,
    { path: ['payerOrganizationId'] },
  );

const privateFinanceScope = {
  eventVersion: 1,
  topic: SOURCE_TOPICS.economic,
  subjectProducer: 'economic-service',
  classification: 'ROUTINE',
  category: 'FINANCE',
  requiresScopedOptIn: true,
  mandatoryChannels: [],
  // Mirror economic-service wallet and settlement reads, including the mixed-role auditor veto.
  recipientRoles: ['ORGANIZATION_ADMIN', 'UNION_ADMIN', 'SYSTEM_ADMIN'],
  excludedRoles: ['AUDITOR'],
} as const;

const settlementScope = {
  ...privateFinanceScope,
  organizationId: ({ payerOrganizationId }: z.infer<typeof settlementParties>): string =>
    payerOrganizationId,
  contextAllowlist: [],
} as const;

// The inbox subject is public to its reader. Keep financial references out of it.
function financialSubjectId(organizationId: string, reference: string): string {
  return createHash('sha256').update([organizationId, reference].join('|')).digest('hex');
}

const minorUnits = amountMinorSchema.transform((amount) => BigInt(amount));
const settlementCompletedPayload = settlementParties
  .safeExtend({
    settlementId: settlementIdSchema,
    journalId: prefixedIdSchema(ID_PREFIXES.journal),
    grossAmountMinor: minorUnits,
    commissionAmountMinor: minorUnits,
    netAmountMinor: minorUnits,
    currency: currencySchema,
    settledAt: z.iso.datetime(),
  })
  .refine(
    ({ grossAmountMinor, netAmountMinor, commissionAmountMinor }) =>
      grossAmountMinor > 0n && grossAmountMinor === netAmountMinor + commissionAmountMinor,
    { path: ['grossAmountMinor'] },
  );

type SettlementCompleted = z.infer<typeof settlementCompletedPayload>;

const settlementCompletion = {
  ...settlementScope,
  eventName: 'SETTLEMENT_COMPLETED',
  subjectType: 'Settlement',
  payloadSchema: settlementCompletedPayload,
  sourceIdentity: ({ settlementId, transactionId }: SettlementCompleted) => ({
    aggregateId: settlementId,
    streamKey: transactionId,
    requireSequence: true,
  }),
  dedupeBucket: () => 'completed',
  severity: 'INFO',
} as const;

const settlementCompletionTemplate = {
  version: TEMPLATE_CATALOGUE_VERSION,
  requiredVariables: [],
  title: 'تسویه در دفتر کل رستا ثبت شد',
  body: 'این اعلان وضعیت درگاه پرداخت یا واریز بانکی را تأیید نمی‌کند.',
} as const;

export const SETTLEMENT_COMPLETED_PAYEE_RULE: AdditionalRecipient<SettlementCompleted> = {
  ...settlementCompletion,
  ruleKey: 'settlement.completed-payee',
  recipientOrganizationId: ({ payeeOrganizationId }) => payeeOrganizationId,
  subjectId: ({ payeeOrganizationId, settlementId }) =>
    financialSubjectId(payeeOrganizationId, settlementId),
  template: {
    ...settlementCompletionTemplate,
    key: 'settlement.completed-payee.in-app',
  },
};

export const SETTLEMENT_COMPLETED_RULE: NotificationRule<SettlementCompleted> = {
  ...settlementCompletion,
  ruleKey: 'settlement.completed',
  additionalRecipient: SETTLEMENT_COMPLETED_PAYEE_RULE,
  subjectId: ({ payerOrganizationId, settlementId }) =>
    financialSubjectId(payerOrganizationId, settlementId),
  template: { ...settlementCompletionTemplate, key: 'settlement.completed.in-app' },
};

// Economic emits one refusal per attempted settlement, without a settlement or journal.
const settlementRefusedPayload = settlementParties
  .safeExtend({
    transactionType: z.enum([
      'MARKETPLACE_ORDER',
      'MAINTENANCE_SERVICE',
      'LOGISTICS',
      'CONSTRUCTION_STATEMENT',
      'PROCUREMENT_ORDER',
    ]),
    businessLine: businessLineSchema,
    reason: z.literal('NO_ACTIVE_RULE'),
    // The actor can be a service. It never determines the audience or enters the template.
    refusedBy: referenceId().min(1),
    refusedAt: z.iso.datetime(),
  })
  .strict();

export const SETTLEMENT_REFUSED_RULE: NotificationRule<z.infer<typeof settlementRefusedPayload>> = {
  ...settlementScope,
  ruleKey: 'settlement.refused',
  eventName: 'SETTLEMENT_REFUSED',
  subjectType: 'Transaction',
  payloadSchema: settlementRefusedPayload,
  sourceIdentity: ({ transactionId }) => ({
    aggregateId: transactionId,
    streamKey: transactionId,
    requireSequence: true,
  }),
  subjectId: ({ payerOrganizationId, transactionId }) =>
    financialSubjectId(payerOrganizationId, transactionId),
  dedupeBucket: ({ refusedAt }, streamSeq) => settlementAttemptBucket(refusedAt, streamSeq),
  severity: 'WARNING',
  template: {
    version: TEMPLATE_CATALOGUE_VERSION,
    key: 'settlement.refused.in-app',
    requiredVariables: [],
    title: 'درخواست تسویه رد شد',
    body: 'هنگام درخواست تسویه، قاعدهٔ فعالی برای محاسبهٔ کارمزد وجود نداشت.',
  },
};

// No amount, wallet id, operator or provider diagnostics in context or links.
const paymentScope = {
  organizationId: (payload: z.infer<typeof simulatedPaymentPayload>): string =>
    payload.organizationId,
  topic: SOURCE_TOPICS.economic,
  subjectProducer: 'economic-service',
  subjectType: 'PaymentIntent',
  subjectId: (payload: z.infer<typeof simulatedPaymentPayload>): string => payload.paymentIntentId,
  contextAllowlist: [],
  classification: 'ROUTINE',
  category: 'FINANCE',
  mandatoryChannels: [],
  recipientRoles: ['ORGANIZATION_ADMIN'],
} as const;
const walletTemplate = {
  version: TEMPLATE_CATALOGUE_VERSION,
  requiredVariables: [],
  actionPath: '/wallet',
} as const;

const walletOpenedPayload = z.object({
  walletId: prefixedIdSchema(ID_PREFIXES.wallet),
  organizationId: organizationIdSchema,
  currency: currencySchema,
  openedAt: z.iso.datetime(),
});

export const WALLET_OPENED_RULE: NotificationRule<z.infer<typeof walletOpenedPayload>> = {
  ...privateFinanceScope,
  ruleKey: 'wallet.opened',
  eventName: 'WALLET_OPENED',
  subjectType: 'Wallet',
  payloadSchema: walletOpenedPayload,
  organizationId: ({ organizationId }) => organizationId,
  sourceIdentity: ({ walletId }) => ({
    aggregateId: walletId,
    streamKey: walletId,
    requireSequence: true,
  }),
  subjectId: ({ organizationId, walletId }) => financialSubjectId(organizationId, walletId),
  dedupeBucket: () => 'opened',
  contextAllowlist: [],
  severity: 'INFO',
  template: {
    ...walletTemplate,
    key: 'wallet.opened.in-app',
    title: 'کیف پول سازمان ایجاد شد',
    body: 'ایجاد کیف پول به معنای واریز وجه نیست. پرداخت‌ها در رستا شبیه‌سازی می‌شوند.',
  },
};

const HOLD_PREFIX = 'HLD_';
const walletHoldPayload = z.object({
  holdId: z
    .string()
    .startsWith(HOLD_PREFIX)
    .refine((id) => ULID_REGEX.test(id.slice(HOLD_PREFIX.length))),
  walletId: prefixedIdSchema(ID_PREFIXES.wallet),
  organizationId: organizationIdSchema,
  transactionId: prefixedIdSchema(ID_PREFIXES.transaction),
  reference: referenceId().min(1),
  amountMinor: minorUnits.refine((amount) => amount > 0n),
  currency: currencySchema,
});
type WalletHold = z.infer<typeof walletHoldPayload>;

// A transaction can have several holds. Only changes to the same hold share a stale-event fence.
const walletHoldScope = {
  ...privateFinanceScope,
  subjectType: 'WalletHold',
  organizationId: ({ organizationId }: WalletHold): string => organizationId,
  sourceIdentity: ({ holdId, transactionId }: WalletHold) => ({
    aggregateId: holdId,
    streamKey: transactionId,
    requireSequence: true,
  }),
  subjectId: ({ organizationId, holdId }: WalletHold): string =>
    financialSubjectId(organizationId, holdId),
  severity: 'INFO',
} as const;

const refundReference = prefixedIdSchema(ID_PREFIXES.payment);
const fundsHeldPayload = walletHoldPayload
  .extend({
    referenceType: z.enum(['TRANSACTION', 'PAYMENT_REFUND']),
    heldAt: z.iso.datetime(),
  })
  .refine(
    ({ referenceType, reference, transactionId }) =>
      referenceType === 'TRANSACTION'
        ? reference === transactionId
        : refundReference.safeParse(reference).success,
    { path: ['reference'] },
  );

export const FUNDS_HELD_RULE: NotificationRule<z.infer<typeof fundsHeldPayload>> = {
  ...walletHoldScope,
  ruleKey: 'funds.held',
  eventName: 'FUNDS_HELD',
  payloadSchema: fundsHeldPayload,
  dedupeBucket: () => 'held',
  contextAllowlist: [],
  template: {
    ...walletTemplate,
    key: 'funds.held.in-app',
    title: 'وجه در کیف پول سازمان رزرو شد',
    body: 'این رزرو به معنای پرداخت یا تسویه نیست. جزئیات را در کیف پول سازمان ببینید.',
  },
};

const fundsReleasedPayload = walletHoldPayload.extend({
  resolution: z.enum(['RELEASED', 'REFUNDED']),
  resolvedAt: z.iso.datetime(),
});

export const FUNDS_RELEASED_RULE: NotificationRule<z.infer<typeof fundsReleasedPayload>> = {
  ...walletHoldScope,
  ruleKey: 'funds.released',
  eventName: 'FUNDS_RELEASED',
  payloadSchema: fundsReleasedPayload,
  dedupeBucket: () => 'resolved',
  contextAllowlist: ['resolution'],
  template: {
    ...walletTemplate,
    key: 'funds.released.in-app',
    requiredVariables: ['resolution'],
    title: '{{resolution}}',
    body: 'جزئیات را در کیف پول سازمان ببینید. این اعلان تسویهٔ بانکی را تأیید نمی‌کند.',
    choice: {
      variable: 'resolution',
      labels: new Map([
        ['RELEASED', 'وجه رزروشدهٔ کیف پول آزاد شد'],
        // Both a successful and a declined PAY_ refund close the hold. Neither implies a credit.
        ['REFUNDED', 'رزرو وجه در کیف پول سازمان پایان یافت'],
      ]),
    },
  },
};

// The inbox exposes subjectId. Keep it opaque and stable across replays within a tenant.
function paymentSubjectId({
  organizationId,
  paymentIntentId,
}: z.infer<typeof simulatedPaymentPayload>): string {
  return financialSubjectId(organizationId, paymentIntentId);
}

export const PAYMENT_AUTHORIZED_RULE: NotificationRule<z.infer<typeof paymentAuthorizedPayload>> = {
  ...paymentScope,
  ruleKey: 'payment.authorized',
  eventName: 'PAYMENT_AUTHORIZED',
  eventVersion: 1,
  payloadSchema: paymentAuthorizedPayload,
  sourceIdentity: ({ paymentIntentId }) => ({
    aggregateId: paymentIntentId,
    streamKey: paymentIntentId,
    requireSequence: true,
  }),
  subjectId: paymentSubjectId,
  dedupeBucket: () => 'authorized',
  severity: 'INFO',
  requiresScopedOptIn: true,
  excludedRoles: ['AUDITOR'],
  template: {
    ...walletTemplate,
    key: 'payment.authorized.in-app',
    title: 'مجوز پرداخت شبیه‌سازی‌شده صادر شد',
    // Completion travels on a different partition and may already have arrived.
    body: 'وضعیت پرداخت هنگام صدور مجوز «در انتظار تکمیل» بود. این مجوز به معنای شارژ کیف پول سازمان نیست.',
  },
};

export const PAYMENT_COMPLETED_RULE: NotificationRule<z.infer<typeof paymentCompletedPayload>> = {
  ...paymentScope,
  ruleKey: 'payment.completed',
  eventName: 'PAYMENT_COMPLETED',
  eventVersion: 1,
  payloadSchema: paymentCompletedPayload,
  // The ledger partitions completed payments by transaction, not payment intent.
  sourceIdentity: ({ paymentIntentId, transactionId }) => ({
    aggregateId: paymentIntentId,
    streamKey: transactionId,
  }),
  subjectId: paymentSubjectId,
  dedupeBucket: () => 'completed',
  severity: 'INFO',
  template: {
    ...walletTemplate,
    key: 'payment.completed.in-app',
    title: 'شارژ شبیه‌سازی‌شدهٔ کیف پول انجام شد',
    body: 'برای مشاهدهٔ جزئیات، گردش کیف پول سازمان را بررسی کنید.',
  },
};

export const PAYMENT_FAILED_RULE: NotificationRule<z.infer<typeof paymentFailedPayload>> = {
  ...paymentScope,
  ruleKey: 'payment.failed',
  eventName: 'PAYMENT_FAILED',
  eventVersion: 1,
  payloadSchema: paymentFailedPayload,
  // Reconciliation has its own UNCREDITED_REFUNDED notice. Immediate
  // compensation emits CAPTURE_COMPENSATED and needs this failure warning.
  matches: ({ reason }) => reason !== 'CAPTURE_NOT_CREDITED',
  contextAllowlist: ['reason'],
  // A failed top-up is terminal. A new attempt has its own payment intent.
  dedupeBucket: () => 'failed',
  severity: 'WARNING',
  template: {
    ...walletTemplate,
    key: 'payment.failed.in-app',
    title: 'شارژ شبیه‌سازی‌شدهٔ کیف پول ناموفق بود',
    body: '{{reason}} وضعیت درخواست شارژ را در کیف پول سازمان بررسی کنید.',
    choice: {
      variable: 'reason',
      labels: new Map([[COMPENSATED, 'در شبیه‌سازی، مبلغ پرداخت به پرداخت‌کننده بازگردانده شد.']]),
      // Older pending intents and ordinary failures have no display marker.
      labelWhenAbsent: 'برای پیگیری،',
    },
  },
};

export const PAYMENT_CAPTURE_UNRECONCILED_RULE: NotificationRule<
  z.infer<typeof captureUnreconciledPayload>
> = {
  ...paymentScope,
  ruleKey: 'payment.capture-unreconciled',
  eventName: 'PAYMENT_CAPTURE_UNRECONCILED',
  payloadSchema: captureUnreconciledPayload,
  dedupeBucket: () => 'pending',
  severity: 'WARNING',
  template: {
    ...walletTemplate,
    key: 'payment.capture-unreconciled.in-app',
    title: 'پرداخت شبیه‌سازی‌شده نیاز به بررسی دارد',
    body: 'واریز به کیف پول سازمان تأیید نشده است. برای پیگیری، گردش حساب را بررسی کنید.',
  },
};

export const PAYMENT_REFUND_UNRECONCILED_RULE: NotificationRule<
  z.infer<typeof refundUnreconciledPayload>
> = {
  ...paymentScope,
  ruleKey: 'payment.refund-unreconciled',
  eventName: 'PAYMENT_REFUND_UNRECONCILED',
  payloadSchema: refundUnreconciledPayload,
  // REFUND_NOT_REACHED retires only the previous attempt. A later one can
  // share its detection time, so use that time only for unsequenced events.
  dedupeBucket: ({ detectedAt }, streamSeq) =>
    streamSeq === undefined ? detectedAt : `attempt:${streamSeq}`,
  severity: 'WARNING',
  template: {
    ...walletTemplate,
    key: 'payment.refund-unreconciled.in-app',
    title: 'بازپرداخت شبیه‌سازی‌شده در انتظار بررسی است',
    body: 'نتیجهٔ بازپرداخت هنوز قطعی نیست. برای پیگیری، کیف پول سازمان را بررسی کنید.',
  },
};

export const PAYMENT_REFUNDED_RULE: NotificationRule<z.infer<typeof refundedPayload>> = {
  ...paymentScope,
  ruleKey: 'payment.refunded',
  eventName: 'PAYMENT_REFUNDED',
  payloadSchema: refundedPayload,
  dedupeBucket: () => 'refunded',
  severity: 'INFO',
  template: {
    ...walletTemplate,
    key: 'payment.refunded.in-app',
    title: 'بازپرداخت شبیه‌سازی‌شده انجام شد',
    body: 'جزئیات بازپرداخت را در گردش حساب کیف پول سازمان ببینید.',
  },
};

export const PAYMENT_REFUND_FAILED_RULE: NotificationRule<z.infer<typeof refundFailedPayload>> = {
  ...paymentScope,
  ruleKey: 'payment.refund-failed',
  eventName: 'PAYMENT_REFUND_FAILED',
  payloadSchema: refundFailedPayload,
  // ADR-064 § 9: distinct declines can share a timestamp. Only legacy
  // envelopes without a stream position need the producer's failure time.
  dedupeBucket: (payload, streamSeq) =>
    streamSeq === undefined ? payload.failedAt : `attempt:${streamSeq}`,
  severity: 'WARNING',
  template: {
    ...walletTemplate,
    key: 'payment.refund-failed.in-app',
    title: 'بازپرداخت شبیه‌سازی‌شده ناموفق بود',
    body: 'درخواست بازپرداخت رد شد. برای پیگیری، کیف پول سازمان را بررسی کنید.',
  },
};

export const PAYMENT_RECONCILIATION_ESCALATED_RULE: NotificationRule<
  z.infer<typeof reconciliationEscalatedPayload>
> = {
  ...paymentScope,
  ruleKey: 'payment.reconciliation-escalated',
  eventName: 'PAYMENT_RECONCILIATION_ESCALATED',
  payloadSchema: reconciliationEscalatedPayload,
  dedupeBucket: ({ kind, escalatedAt }, streamSeq) => `${kind}:${streamSeq ?? escalatedAt}`,
  severity: 'WARNING',
  contextAllowlist: ['kind'],
  template: {
    ...walletTemplate,
    key: 'payment.reconciliation-escalated.in-app',
    requiredVariables: ['kind'],
    title: 'بازپرداخت شبیه‌سازی‌شده به بررسی انسانی ارجاع شد',
    body: '{{kind}} این ارجاع به معنی آزاد شدن وجه نیست.',
    choice: {
      variable: 'kind',
      labels: new Map([
        ['REFUND', 'بررسی بازپرداخت عادی هنوز کامل نشده است.'],
        ['UNCREDITED_REFUND', 'بازپرداخت مربوط به پرداختی است که به کیف پول واریز نشده است.'],
      ]),
    },
  },
};

// Completed and declined refunds have dedicated events. A request that never
// reached the provider has only the resolution event. Ignore no-op resolutions.
export const PAYMENT_RECONCILIATION_RESOLVED_RULE: NotificationRule<
  z.infer<typeof reconciliationResolvedPayload>
> = {
  ...paymentScope,
  ruleKey: 'payment.reconciliation-resolved',
  eventName: 'PAYMENT_RECONCILIATION_RESOLVED',
  payloadSchema: reconciliationResolvedPayload,
  matches: ({ resolution }) =>
    resolution === REFUND_NOT_REACHED || uncreditedAnswers.has(resolution),
  dedupeBucket: ({ resolution, resolvedAt }, streamSeq) =>
    resolution === REFUND_NOT_REACHED ? `${resolution}:${streamSeq ?? resolvedAt}` : resolution,
  severity: 'INFO',
  contextAllowlist: ['resolution'],
  template: {
    ...walletTemplate,
    key: 'payment.reconciliation-resolved.in-app',
    requiredVariables: ['resolution'],
    title: 'نتیجهٔ بازپرداخت شبیه‌سازی‌شده',
    body: '{{resolution}}',
    choice: {
      variable: 'resolution',
      labels: new Map([
        [REFUND_NOT_REACHED, 'درخواست بازپرداخت عادی به مقصد نرسید.'],
        ['UNCREDITED_REFUNDED', 'مبلغ پرداخت به پرداخت‌کننده بازگردانده شد.'],
        ['UNCREDITED_DECLINED', 'درخواست بازپرداخت رد شد.'],
        ['UNCREDITED_NOT_REACHED', 'درخواست بازپرداخت به ارائه‌دهندهٔ خدمات پرداخت نرسید.'],
      ]),
    },
  },
};

/** Complete catalogue for historical lookups. Intake uses the deployment selection. */
export const RULES_BY_EVENT: ReadonlyMap<string, NotificationRule> = new Map<
  string,
  NotificationRule
>([
  [INSURANCE_EXPIRING_RULE.eventName, INSURANCE_EXPIRING_RULE as NotificationRule],
  [INSURANCE_EXPIRED_RULE.eventName, INSURANCE_EXPIRED_RULE as NotificationRule],
  [INSURANCE_RECORDED_RULE.eventName, INSURANCE_RECORDED_RULE as NotificationRule],
  [INSURANCE_CLAIM_OPENED_RULE.eventName, INSURANCE_CLAIM_OPENED_RULE as NotificationRule],
  [
    INSURANCE_CLAIM_DOCUMENT_ATTACHED_RULE.eventName,
    INSURANCE_CLAIM_DOCUMENT_ATTACHED_RULE as NotificationRule,
  ],
  [
    INSURANCE_CLAIM_REVIEW_STARTED_RULE.eventName,
    INSURANCE_CLAIM_REVIEW_STARTED_RULE as NotificationRule,
  ],
  [INSURANCE_CLAIM_DECIDED_RULE.eventName, INSURANCE_CLAIM_DECIDED_RULE as NotificationRule],
  [
    INSURANCE_CLAIM_SETTLEMENT_RECORDED_RULE.eventName,
    INSURANCE_CLAIM_SETTLEMENT_RECORDED_RULE as NotificationRule,
  ],
  [INSPECTION_EXPIRING_RULE.eventName, INSPECTION_EXPIRING_RULE as NotificationRule],
  [MAINTENANCE_DUE_RULE.eventName, MAINTENANCE_DUE_RULE as NotificationRule],
  [SETTLEMENT_COMPLETED_RULE.eventName, SETTLEMENT_COMPLETED_RULE as NotificationRule],
  [SETTLEMENT_REFUSED_RULE.eventName, SETTLEMENT_REFUSED_RULE as NotificationRule],
  [WALLET_OPENED_RULE.eventName, WALLET_OPENED_RULE as NotificationRule],
  [FUNDS_HELD_RULE.eventName, FUNDS_HELD_RULE as NotificationRule],
  [FUNDS_RELEASED_RULE.eventName, FUNDS_RELEASED_RULE as NotificationRule],
  [PAYMENT_AUTHORIZED_RULE.eventName, PAYMENT_AUTHORIZED_RULE as NotificationRule],
  [PAYMENT_COMPLETED_RULE.eventName, PAYMENT_COMPLETED_RULE as NotificationRule],
  [PAYMENT_FAILED_RULE.eventName, PAYMENT_FAILED_RULE as NotificationRule],
  [
    PAYMENT_REFUND_UNRECONCILED_RULE.eventName,
    PAYMENT_REFUND_UNRECONCILED_RULE as NotificationRule,
  ],
  [PAYMENT_REFUNDED_RULE.eventName, PAYMENT_REFUNDED_RULE as NotificationRule],
  [PAYMENT_REFUND_FAILED_RULE.eventName, PAYMENT_REFUND_FAILED_RULE as NotificationRule],
  [
    PAYMENT_CAPTURE_UNRECONCILED_RULE.eventName,
    PAYMENT_CAPTURE_UNRECONCILED_RULE as NotificationRule,
  ],
  [
    PAYMENT_RECONCILIATION_RESOLVED_RULE.eventName,
    PAYMENT_RECONCILIATION_RESOLVED_RULE as NotificationRule,
  ],
  [
    PAYMENT_RECONCILIATION_ESCALATED_RULE.eventName,
    PAYMENT_RECONCILIATION_ESCALATED_RULE as NotificationRule,
  ],
  [REWARD_GRANTED_RULE.eventName, REWARD_GRANTED_RULE as NotificationRule],
  [REWARD_LEVEL_CHANGED_RULE.eventName, REWARD_LEVEL_CHANGED_RULE as NotificationRule],
  [REWARD_RULE_CHANGED_RULE.eventName, REWARD_RULE_CHANGED_RULE as NotificationRule],
  [PARTICIPATION_RULE_CHANGED_RULE.eventName, PARTICIPATION_RULE_CHANGED_RULE as NotificationRule],
  [RECOGNITION_RULE_CHANGED_RULE.eventName, RECOGNITION_RULE_CHANGED_RULE as NotificationRule],
  [OFFER_PUBLISHED_RULE.eventName, OFFER_PUBLISHED_RULE as NotificationRule],
  [OFFER_UPDATED_RULE.eventName, OFFER_UPDATED_RULE as NotificationRule],
  [ORDER_CREATED_RULE.eventName, ORDER_CREATED_RULE as NotificationRule],
  [ORDER_FUNDS_HELD_RULE.eventName, ORDER_FUNDS_HELD_RULE as NotificationRule],
  [ORDER_CONFIRMED_RULE.eventName, ORDER_CONFIRMED_RULE as NotificationRule],
  [ORDER_FULFILLED_RULE.eventName, ORDER_FULFILLED_RULE as NotificationRule],
  [ORDER_RECEIPT_CONFIRMED_RULE.eventName, ORDER_RECEIPT_CONFIRMED_RULE as NotificationRule],
  [ORDER_CANCELLED_RULE.eventName, ORDER_CANCELLED_RULE as NotificationRule],
  [ORDER_COMPLETED_RULE.eventName, ORDER_COMPLETED_RULE as NotificationRule],
  [REVIEW_SUBMITTED_RULE.eventName, REVIEW_SUBMITTED_RULE as NotificationRule],
  [ORDER_FAILED_RULE.eventName, ORDER_FAILED_RULE as NotificationRule],
  [ORDER_SETTLEMENT_STARTED_RULE.eventName, ORDER_SETTLEMENT_STARTED_RULE as NotificationRule],
  [ORDER_SETTLEMENT_FAILED_RULE.eventName, ORDER_SETTLEMENT_FAILED_RULE as NotificationRule],
  [ORDER_DISPUTED_RULE.eventName, ORDER_DISPUTED_RULE as NotificationRule],
  [ORDER_DISPUTE_RESOLVED_RULE.eventName, ORDER_DISPUTE_RESOLVED_RULE as NotificationRule],
  [RETURN_REQUESTED_RULE.eventName, RETURN_REQUESTED_RULE as NotificationRule],
  [RETURN_AUTHORIZED_RULE.eventName, RETURN_AUTHORIZED_RULE as NotificationRule],
  [RETURN_REJECTED_RULE.eventName, RETURN_REJECTED_RULE as NotificationRule],
  [RETURN_CANCELLED_RULE.eventName, RETURN_CANCELLED_RULE as NotificationRule],
  [RETURN_IN_TRANSIT_RULE.eventName, RETURN_IN_TRANSIT_RULE as NotificationRule],
  [RETURN_RECEIVED_RULE.eventName, RETURN_RECEIVED_RULE as NotificationRule],
  [RETURN_INSPECTED_RULE.eventName, RETURN_INSPECTED_RULE as NotificationRule],
  [RETURN_RESOLVED_RULE.eventName, RETURN_RESOLVED_RULE as NotificationRule],
  [SUPPLIER_QUALIFIED_RULE.eventName, SUPPLIER_QUALIFIED_RULE as NotificationRule],
  [SUPPLIER_REJECTED_RULE.eventName, SUPPLIER_REJECTED_RULE as NotificationRule],
  [SUPPLIER_SUSPENDED_RULE.eventName, SUPPLIER_SUSPENDED_RULE as NotificationRule],
  [SUPPLIER_REINSTATED_RULE.eventName, SUPPLIER_REINSTATED_RULE as NotificationRule],
  [RFQ_ISSUED_RULE.eventName, RFQ_ISSUED_RULE as NotificationRule],
  [RFQ_CANCELLED_RULE.eventName, RFQ_CANCELLED_RULE as NotificationRule],
  [QUOTATION_SUBMITTED_RULE.eventName, QUOTATION_SUBMITTED_RULE as NotificationRule],
  [PURCHASE_ORDER_ISSUED_RULE.eventName, PURCHASE_ORDER_ISSUED_RULE as NotificationRule],
  [STOCK_RESERVATION_EXPIRED_RULE.eventName, STOCK_RESERVATION_EXPIRED_RULE as NotificationRule],
]);

export type ActiveRules = ReadonlyMap<string, NotificationRule>;

const rewardEvents = new Set([
  REWARD_GRANTED_RULE.eventName,
  REWARD_LEVEL_CHANGED_RULE.eventName,
  REWARD_RULE_CHANGED_RULE.eventName,
  PARTICIPATION_RULE_CHANGED_RULE.eventName,
  RECOGNITION_RULE_CHANGED_RULE.eventName,
]);

export function rulesForProfile(profile: ProvinceProfile = loadProvinceProfile()): ActiveRules {
  const services = provinceServices(profile);
  // Inspection notices share the insurance topic, independently of policy coverage.
  return new Map(
    [...RULES_BY_EVENT].filter(
      ([event, rule]) =>
        event === INSPECTION_EXPIRING_RULE.eventName ||
        (rule.topic === SOURCE_TOPICS.marketplace && profile.modules.includes('parts')) ||
        (rule.topic === SOURCE_TOPICS.supplier && services.has('supplier')) ||
        (rule.topic === SOURCE_TOPICS.procurement && profile.modules.includes('rfq')) ||
        (rule.topic === SOURCE_TOPICS.inventory && profile.modules.includes('inventory')) ||
        (rule.category === 'FINANCE' &&
          (rewardEvents.has(event)
            ? profile.modules.includes('rewards')
            : services.has('economic'))) ||
        ((event === INSURANCE_EXPIRING_RULE.eventName ||
          event === INSURANCE_EXPIRED_RULE.eventName ||
          event === INSURANCE_RECORDED_RULE.eventName ||
          rule.category === 'CLAIMS') &&
          profile.modules.includes('insurance')),
    ),
  );
}

export function subscribedTopics(rules: ActiveRules): SourceTopic[] {
  return [...new Set(Array.from(rules.values(), (rule) => rule.topic))];
}

export function shipmentIntakeEnabled(rules: ActiveRules): boolean {
  return subscribedTopics(rules).includes(SOURCE_TOPICS.inventory);
}

/** Keep inbox, claims and preference keys scoped to the enabled source events. */
export function rulesByKey(rules: ActiveRules): ReadonlyMap<string, NotificationRule> {
  const byKey = new Map<string, NotificationRule>();
  for (const rule of rules.values()) {
    byKey.set(rule.ruleKey, rule);
    if (rule.additionalRecipient) {
      byKey.set(rule.additionalRecipient.ruleKey, rule.additionalRecipient);
    }
  }
  if (shipmentIntakeEnabled(rules)) {
    byKey.set(SHIPMENT_DISPATCHED_RULE.ruleKey, SHIPMENT_DISPATCHED_RULE);
  }
  return byKey;
}

export const RULES_BY_KEY = rulesByKey(RULES_BY_EVENT);

export function ruleForEvent(
  eventName: string,
  rules: ActiveRules = rulesForProfile(),
): NotificationRule | undefined {
  return rules.get(eventName);
}

export function ruleForKey(ruleKey: string): NotificationRule | undefined {
  return RULES_BY_KEY.get(ruleKey);
}

/** Type helper for tests: the context a rule's template needs. */
export type RuleContext = ContextData;
