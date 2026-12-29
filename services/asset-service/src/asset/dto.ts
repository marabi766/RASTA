import { z } from 'zod';
import { queryBoolean } from '@rasta/config';
import {
  amountMinorSchema,
  cursorPaginationSchema,
  displayText,
  ID_PREFIXES,
  isoDateTime,
  numberInput,
  plainText,
  referenceId,
  seedIdSchema,
  withMaxKeys,
  withoutBidiControlDeep,
} from '@rasta/contracts';
import { canonicalIdentifier } from './identifier';

/**
 * Request and response shapes for assets.
 *
 * Every input schema is `.strict()`: an unknown field is rejected rather than
 * dropped, so a client that misspells a key hears about it instead of
 * wondering why nothing saved.
 */

const organizationId = seedIdSchema(ID_PREFIXES.organization);
const assetId = seedIdSchema(ID_PREFIXES.asset);

export const ASSET_TYPES = [
  'GRADER',
  'LOADER',
  'EXCAVATOR',
  'BULLDOZER',
  'TRUCK',
  'LIGHT_TRUCK',
  'TRACTOR',
  'WATER_TANKER',
  'WASTE_COLLECTOR',
  'EMERGENCY_VEHICLE',
  'PASSENGER_VEHICLE',
  'FIXED_EQUIPMENT',
  'OTHER',
] as const;

export const OPERATIONAL_STATUSES = [
  'REGISTERED',
  'ACTIVE',
  'ASSIGNED',
  'IDLE',
  'IN_MAINTENANCE',
  'OUT_OF_SERVICE',
  'DECOMMISSIONED',
] as const;

export const DOCUMENT_KINDS = [
  'OWNERSHIP_TITLE',
  'REGISTRATION_CARD',
  'INSURANCE_POLICY',
  'TECHNICAL_INSPECTION',
  'PURCHASE_INVOICE',
  'MANUAL',
  'PHOTO',
  'OTHER',
] as const;

export const assetTypeSchema = z.enum(ASSET_TYPES);
export const operationalStatusSchema = z.enum(OPERATIONAL_STATUSES);

/**
 * A value that takes part in a uniqueness check: asset tag, serial number,
 * policy number. Canonicalised before the length check and before storage, so
 * lookups and the unique index see one spelling (audit L3-10).
 *
 * Bounded twice, because canonicalisation changes the length. The raw text as
 * sent — before trimming — is `min`..`max` code points: that is the bound the
 * OpenAPI document publishes, so a client validating the request text and the
 * service agree on it (FU-078 r2 F2: tatweel padding shrank 67 characters to 3
 * and passed, while the document refused it). The canonical form must then
 * also be `min`..`max`: NFKC can expand a character (U+FDFA becomes 18), and
 * removing tatweel or whitespace can shorten it below `min`. That second rule
 * is on a value the client never sends, so JSON Schema cannot state it; the
 * description does.
 */
const identifierText = (min: number, max: number) =>
  z
    .string()
    .min(min)
    .max(max)
    .pipe(plainText())
    .transform(canonicalIdentifier)
    .pipe(z.string().min(min).max(max))
    .describe(
      `${min}–${max} characters (code points) as sent, and again after canonicalisation ` +
        '(NFKC, Arabic ي/ك as Persian ی/ک, Persian and Arabic digits as 0–9, tatweel removed, ' +
        'whitespace runs as one space, trimmed); a value outside either is VALIDATION_FAILED.',
    );

/**
 * How many top-level attributes `specifications` may carry. A spec sheet names
 * tens of fields (engine, capacity, axles…), and no screen writes it today
 * (apps/web `asset-form-fields.ts`); a hundred is room, not a target. Counted
 * before any entry is parsed (GHSA-mrhx-c7xc-m3w5, see `withMaxKeys`).
 */
export const MAX_SPECIFICATION_KEYS = 100;

/**
 * Type-specific attributes: any shape, but no bidi control in any key or string
 * value at any depth (#209) — they are stored and shown like any other text.
 */
const freeFormSpecifications = withoutBidiControlDeep(
  withMaxKeys(z.record(z.string(), z.unknown()), MAX_SPECIFICATION_KEYS),
);

/**
 * A document-service id, stored as given and never resolved here. No control
 * or format character, bidi controls included (#209).
 */
const documentReference = referenceId().max(64);

const coordinate = z
  .object({
    latitude: z.number().min(-90).max(90),
    longitude: z.number().min(-180).max(180),
  })
  .strict();

// ---------------------------------------------------------------------------
// Assets
// ---------------------------------------------------------------------------

export const createAssetSchema = z
  .object({
    name: displayText(2, 200),
    type: assetTypeSchema,

    /**
     * The number a human reads — plate, fleet number, asset tag. Optional
     * because a newly delivered machine may not have one yet, and registration
     * must not be blocked on paperwork the platform does not control.
     */
    assetTag: identifierText(1, 64).optional(),

    manufacturer: displayText(1, 120).optional(),
    model: plainText().min(1).max(120).optional(),
    serialNumber: identifierText(3, 120).optional(),
    manufactureYear: numberInput(z.number().int().min(1300).max(2100)).optional(),

    /** Type-specific attributes; free-form so a new type needs no migration. */
    specifications: freeFormSpecifications.prefault({}),

    location: z
      .object({
        siteName: displayText(1, 200).optional(),
        addressLine: plainText().max(500).optional(),
        coordinate: coordinate.optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

export type CreateAssetDto = z.infer<typeof createAssetSchema>;

/**
 * The version of the asset the caller's command was made against — the
 * `version` a read returned. **Required** on every command that changes an
 * existing asset (edit, activate, change status, decommission): the command
 * applies only to that version (`UPDATE … WHERE version = ?`) and is otherwise
 * refused with `409 OPTIMISTIC_LOCK_FAILED`, and a request that does not say
 * which version it was made against is refused with `400`. Optional, it left a
 * direct API client free to overwrite whatever is current, which is the lost
 * update this field exists to prevent (PR #158 review, twice): a caller that
 * does not know the version cannot know what it is about to overwrite.
 *
 * For a status command it is also the guard against a replay. A form sent
 * twice, or a stale tab, names the version it was drawn from; once the first
 * request has committed that version is gone, so the second is a `409` and
 * writes nothing — where a bare status check would let "ACTIVE → IDLE" apply
 * again after somebody had returned the machine to ACTIVE in between.
 */
export const expectedVersion = z.number().int().min(1);

/*
 * What the published document says about these fields comes from here, through
 * the shared converter (`toJsonSchema`, @rasta/nest-common): the controller
 * publishes each command body as the converter output of the schema it
 * validates with, so there is no second, hand-typed description to drift
 * (FU-078). A `.describe()` changes the document only, never what parses.
 */

/** ISO 8601 instant in UTC only: `isoDateTime()` refuses a numeric offset. */
const utcInstant = () =>
  z
    .string()
    .check(isoDateTime())
    .describe(
      'ISO 8601 instant in UTC, ending in `Z` (`2026-11-04T06:30:00Z`). A numeric offset ' +
        '(`+03:30`) or no zone at all is refused with 400 VALIDATION_FAILED.',
    );

export const updateAssetSchema = z
  .object({
    name: displayText(2, 200).optional(),
    assetTag: identifierText(1, 64).nullable().optional(),
    manufacturer: displayText(1, 120).nullable().optional(),
    model: plainText().min(1).max(120).nullable().optional(),
    manufactureYear: numberInput(z.number().int().min(1300).max(2100)).nullable().optional(),
    specifications: freeFormSpecifications.optional(),
    expectedVersion,
  })
  .strict()
  .refine((value) => Object.keys(value).some((key) => key !== 'expectedVersion'), {
    message: 'At least one field must be provided',
  })
  .describe(
    'At least one field besides `expectedVersion` must be present. `null` clears an optional field.',
  );

export type UpdateAssetDto = z.infer<typeof updateAssetSchema>;

/**
 * `serialNumber` is absent from the update schema on purpose. It identifies a
 * physical machine worldwide, so changing it means the row now describes a
 * different object — which is a new asset, not an edit.
 */

export const listAssetsQuerySchema = cursorPaginationSchema
  .extend({
    status: operationalStatusSchema.optional(),
    type: assetTypeSchema.optional(),
    q: z.string().trim().min(1).max(100).optional(),
    /** Assets whose insurance or inspection lapses within N days. */
    expiringWithinDays: numberInput(z.number().int().min(1).max(365)).optional(),
  })
  .strict();

export type ListAssetsQuery = z.infer<typeof listAssetsQuerySchema>;

export const activateAssetSchema = z
  .object({
    commissionedAt: utcInstant().optional(),
    expectedVersion,
  })
  .strict();

export type ActivateAssetDto = z.infer<typeof activateAssetSchema>;

export const changeStatusSchema = z
  .object({
    status: z.enum(['ACTIVE', 'IDLE', 'OUT_OF_SERVICE']),
    /** Recorded on the event and the timeline. Withdrawing a machine from
     *  service without a stated why is not reviewable later. */
    reason: plainText().min(3).max(500),
    expectedVersion,
  })
  .strict();

export type ChangeStatusDto = z.infer<typeof changeStatusSchema>;

export const decommissionSchema = z
  .object({
    reason: plainText().min(10).max(1000),
    decommissionedAt: utcInstant().optional(),
    expectedVersion,
  })
  .strict();

export type DecommissionDto = z.infer<typeof decommissionSchema>;

/*
 * Field descriptions for the published bodies, attached through zod's registry
 * (what `.describe()` writes) rather than inline: apps/web's contract specs pin
 * these fields' source text (`expectedVersion` shorthand, `plainText().min().max()`).
 * Documentation only — nothing here changes what parses.
 */
const PLAIN_TEXT_DESCRIPTION =
  'Trimmed. Any text without a Unicode bidirectional control character (`\\p{Bidi_Control}`); ' +
  'one is refused with 400 VALIDATION_FAILED.';
z.globalRegistry.add(expectedVersion, {
  description:
    'The `version` of the asset the edit or command was made against, as a read returned it. ' +
    'Required: a stale version is `409 OPTIMISTIC_LOCK_FAILED` and nothing is written — ' +
    'which is also what a command sent a second time answers, because the first one ' +
    'moved the version.',
});
for (const field of [
  updateAssetSchema.shape.model,
  changeStatusSchema.shape.reason,
  decommissionSchema.shape.reason,
]) {
  z.globalRegistry.add(field, { description: PLAIN_TEXT_DESCRIPTION });
}

export const transferAssetSchema = z
  .object({
    toOrganizationId: organizationId,
    reason: plainText().min(10).max(1000),
    /** Board resolution or handover document number, where one exists. */
    referenceNo: plainText().max(120).optional(),
  })
  .strict();

export type TransferAssetDto = z.infer<typeof transferAssetSchema>;

export const recordLocationSchema = z
  .object({
    coordinate: coordinate.optional(),
    siteName: displayText(1, 200).optional(),
    addressLine: plainText().max(500).optional(),
    source: z.enum(['MANUAL', 'TELEMATICS', 'IMPORTED']).prefault('MANUAL'),
  })
  .strict()
  .refine((v) => v.coordinate || v.siteName || v.addressLine, {
    message: 'A location needs coordinates, a site name or an address',
  });

export type RecordLocationDto = z.infer<typeof recordLocationSchema>;

export const attachDocumentSchema = z
  .object({
    /** The id issued by document-service. The file never passes through here. */
    documentId: documentReference.min(1),
    kind: z.enum(DOCUMENT_KINDS),
    title: displayText(2, 200),
    issuedAt: z.string().check(isoDateTime()).optional(),
    expiresAt: z.string().check(isoDateTime()).optional(),
  })
  .strict();

export type AttachDocumentDto = z.infer<typeof attachDocumentSchema>;

export const nearbyQuerySchema = z
  .object({
    latitude: numberInput(z.number().min(-90).max(90)),
    longitude: numberInput(z.number().min(-180).max(180)),
    radiusMeters: numberInput(z.number().int().min(1).max(500_000)).prefault(50_000),
    type: assetTypeSchema.optional(),
    /**
     * Only assets that could actually be dispatched.
     *
     * `queryBoolean` rather than `z.coerce.boolean()`. The coercion applies
     * JavaScript's `Boolean()`, under which every non-empty string is true, so
     * `?availableOnly=false` narrowed the search to dispatchable assets —
     * the opposite of what the caller asked for, and invisible, because the
     * response is a plausible shorter list rather than an error.
     */
    availableOnly: queryBoolean(false),
    limit: numberInput(z.number().int().min(1).max(100)).prefault(25),
  })
  .strict();

export type NearbyQuery = z.infer<typeof nearbyQuerySchema>;

/**
 * Sections of the dossier.
 *
 * Declared once and used three ways — the query filter, the type the service
 * writes, and the grouping the dossier reports costs by — so a new section
 * cannot be added to one and forgotten in the others.
 */
export const TIMELINE_CATEGORIES = [
  'LIFECYCLE',
  'USAGE',
  'MAINTENANCE',
  'INSURANCE',
  'INSPECTION',
  'DOCUMENT',
  'COST',
  'PROJECT',
  'TRANSFER',
] as const;

export type TimelineCategory = (typeof TIMELINE_CATEGORIES)[number];

export const timelineQuerySchema = cursorPaginationSchema
  .extend({
    category: z.enum(TIMELINE_CATEGORIES).optional(),
    from: z.string().check(isoDateTime()).optional(),
    to: z.string().check(isoDateTime()).optional(),
  })
  .strict();

export type TimelineQuery = z.infer<typeof timelineQuerySchema>;

// ---------------------------------------------------------------------------
// Responses
// ---------------------------------------------------------------------------

export interface AssetView {
  id: string;
  organizationId: string;
  assetTag: string | null;
  name: string;
  type: string;
  manufacturer: string | null;
  model: string | null;
  serialNumber: string | null;
  manufactureYear: number | null;
  status: string;
  commissionedAt: string | null;
  decommissionedAt: string | null;
  specifications: Record<string, unknown>;
  /** Send it back as `expectedVersion` on an update made from this read. */
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface AssetLocationView {
  id: string;
  siteName: string | null;
  addressLine: string | null;
  coordinate: { latitude: number; longitude: number } | null;
  source: string;
  recordedAt: string;
}

/** What `POST /v1/assets/{id}/documents` answers: the reference, not the file. */
export interface AttachedDocumentView {
  id: string;
  documentId: string;
  kind: string;
  documentClass: string;
  title: string;
  issuedAt: string | null;
  expiresAt: string | null;
}

export interface InsurancePolicyView {
  id: string;
  policyNumber: string;
  insurerName: string;
  coverage: string;
  premiumMinor: string | null;
  insuredValueMinor: string | null;
  validFrom: string;
  validTo: string;
  status: string;
  /** Negative once lapsed, so a client can render "expired 3 days ago". */
  daysUntilExpiry: number;
}

export interface InspectionView {
  id: string;
  certificateNo: string;
  centerName: string | null;
  inspectedAt: string;
  validTo: string;
  result: string;
  notes: string | null;
  daysUntilExpiry: number;
}

export interface TimelineEntryView {
  id: string;
  eventName: string;
  sourceService: string;
  category: string;
  title: string;
  description: string | null;
  amountMinor: string | null;
  detail: Record<string, unknown>;
  occurredAt: string;
}

/**
 * The electronic dossier (پرونده الکترونیکی).
 *
 * The product document's central promise for fleet management: one place that
 * answers what this machine is, whether it may be used today, what it has
 * cost, and what has happened to it.
 */
export interface AssetDossierView {
  asset: AssetView;
  organizationName: string | null;
  currentLocation: AssetLocationView | null;

  compliance: {
    /** Whether the asset may legally and safely be dispatched right now. */
    operable: boolean;
    /** Every reason it is not, rather than only the first — an operator
     *  fixing one blocker should not have to re-check to find the next. */
    blockers: string[];
    activeInsurance: InsurancePolicyView | null;
    latestInspection: InspectionView | null;
  };

  costs: {
    /** Rial minor units, accumulated from timeline entries. */
    totalMinor: string;
    maintenanceMinor: string;
    partsAndOrdersMinor: string;
    entryCount: number;
  };

  documents: Array<{
    id: string;
    documentId: string;
    kind: string;
    documentClass?: string;
    title: string;
    issuedAt: string | null;
    expiresAt: string | null;
  }>;

  recentActivity: TimelineEntryView[];
  transferCount: number;
}

export const createPolicySchema = z
  .object({
    policyNumber: identifierText(3, 64),
    // Part of the policy's unique key, so it is canonicalised too.
    insurerName: displayText(2, 200).transform(canonicalIdentifier),
    coverage: z.enum(['THIRD_PARTY', 'COMPREHENSIVE', 'PASSENGER_ACCIDENT', 'LIABILITY']),
    premiumMinor: amountMinorSchema.optional(),
    insuredValueMinor: amountMinorSchema.optional(),
    validFrom: z.string().check(isoDateTime()),
    validTo: z.string().check(isoDateTime()),
    documentId: documentReference.optional(),
  })
  .strict()
  .refine((v) => new Date(v.validTo) > new Date(v.validFrom), {
    message: 'validTo must be after validFrom',
  });

export type CreatePolicyDto = z.infer<typeof createPolicySchema>;

export const createInspectionSchema = z
  .object({
    certificateNo: plainText().min(3).max(64),
    centerName: displayText(2, 200).optional(),
    inspectedAt: z.string().check(isoDateTime()),
    validTo: z.string().check(isoDateTime()),
    result: z.enum(['PASSED', 'CONDITIONAL', 'FAILED']),
    notes: plainText().max(1000).optional(),
    documentId: documentReference.optional(),
  })
  .strict()
  .refine((v) => new Date(v.validTo) > new Date(v.inspectedAt), {
    message: 'validTo must be after inspectedAt',
  });

export type CreateInspectionDto = z.infer<typeof createInspectionSchema>;

// ---------------------------------------------------------------------------
// Claims
// ---------------------------------------------------------------------------

export const CLAIM_STATUSES = [
  'SUBMITTED',
  'UNDER_REVIEW',
  'APPROVED',
  'REJECTED',
  'SETTLED',
] as const;

export type ClaimStatus = (typeof CLAIM_STATUSES)[number];

const policyId = seedIdSchema(ID_PREFIXES.insurancePolicy);

export const submitClaimSchema = z
  .object({
    /** The policy the incident is claimed under. It must belong to this asset. */
    policyId,
    /** The insurer's file number, where one has been issued already. */
    claimNumber: plainText().min(1).max(64).optional(),
    description: plainText().min(10).max(2000),
    incidentAt: z.string().check(isoDateTime()),
    claimedAmountMinor: amountMinorSchema.optional(),
  })
  .strict()
  .refine((v) => new Date(v.incidentAt) <= new Date(), {
    message: 'incidentAt cannot be in the future',
    path: ['incidentAt'],
  });

export type SubmitClaimDto = z.infer<typeof submitClaimSchema>;

// Older clients omitted this field for claims with no document references.
// The service treats an omission as an assertion that the set is empty.
const documentSetVersion = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

export const reviewClaimSchema = z
  .object({
    documentSetVersion: documentSetVersion.optional(),
    notes: plainText().min(1).max(1000).optional(),
  })
  .strict();

export type ReviewClaimDto = z.infer<typeof reviewClaimSchema>;

/**
 * The explicit decision.
 *
 * A rejection carries a reason and never an amount; an approval may carry the
 * authorised amount. Both halves are enforced here and again by CHECK
 * constraints on the row, because a rejected claim with an amount on it is the
 * one shape that could later be read as money owed.
 */
export const decideClaimSchema = z
  .object({
    decision: z.enum(['APPROVED', 'REJECTED']),
    documentSetVersion: documentSetVersion.optional(),
    approvedAmountMinor: amountMinorSchema.optional(),
    notes: plainText().min(3).max(1000).optional(),
  })
  .strict()
  .superRefine((v, ctx) => {
    if (v.decision === 'REJECTED' && v.approvedAmountMinor !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['approvedAmountMinor'],
        message: 'A rejected claim cannot carry an approved amount',
      });
    }
    if (v.decision === 'REJECTED' && !v.notes) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['notes'],
        message: 'A rejection must state its reason',
      });
    }
  });

export type DecideClaimDto = z.infer<typeof decideClaimSchema>;

export const recordClaimSettlementSchema = z
  .object({
    settledAt: z.string().check(isoDateTime()).optional(),
    /** The reference under which settlement happened elsewhere — the insurer's
     *  payment reference or an economic-service transaction id. */
    settlementReference: plainText().min(1).max(120).optional(),
    notes: plainText().min(1).max(1000).optional(),
  })
  .strict()
  .refine((v) => !v.settledAt || new Date(v.settledAt) <= new Date(), {
    message: 'settledAt cannot be in the future',
    path: ['settledAt'],
  });

export type RecordClaimSettlementDto = z.infer<typeof recordClaimSettlementSchema>;

export interface InsuranceClaimView {
  id: string;
  assetId: string;
  policyId: string;
  claimNumber: string | null;
  description: string;
  incidentAt: string;
  claimedAmountMinor: string | null;
  approvedAmountMinor: string | null;
  status: string;
  decidedAt: string | null;
  decidedBy: string | null;
  decisionNotes: string | null;
  settledAt: string | null;
  settlementReference: string | null;
  submittedBy: string;
  createdAt: string;
  updatedAt: string;
}

/** One status the claim has been in, as the dossier recorded it. */
export interface ClaimHistoryEntryView {
  status: string;
  occurredAt: string;
  actor: string | null;
  notes: string | null;
}

/**
 * Attaches a document document-service already holds to a claim (docs/24 Q-128).
 * The file never passes through here; the id is checked against document-service.
 */
export const attachClaimDocumentSchema = z
  .object({
    documentId: documentReference.min(1),
  })
  .strict();

export type AttachClaimDocumentDto = z.infer<typeof attachClaimDocumentSchema>;

export interface ClaimDocumentView {
  id: string;
  documentId: string;
  attachedBy: string;
  attachedAt: string;
  /**
   * `DOCUMENT_REMOVED` once document-service has said the file was deleted
   * after it was attached; the reference itself is kept (Q-128).
   */
  state: 'ATTACHED' | 'DOCUMENT_REMOVED';
  documentRemovedAt: string | null;
}

export interface InsuranceClaimDetailView extends InsuranceClaimView {
  /** Opaque precondition for this actor, claim state and exact document set. */
  documentSetVersion: string;
  /** Oldest first: the story of the claim in the order it happened. */
  history: ClaimHistoryEntryView[];
  /** References to the documents of the caller's organization, oldest first (Q-128). */
  documents: ClaimDocumentView[];
}

export { assetId as assetIdSchema };
