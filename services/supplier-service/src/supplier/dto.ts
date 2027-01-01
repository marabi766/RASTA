import { z } from 'zod';
import { cursorPaginationSchema, isoDateTime, plainText, referenceId } from '@rasta/contracts';
import { CORRELATION_ID_MAX_LENGTH, isWellFormedCorrelationId } from '@rasta/nest-common';
import { SUPPLIER_CAPABILITIES } from './capabilities';
import { QUALIFICATION_STATES } from './qualification.state-machine';
import { SUPPLIER_STATUSES } from './suspension.state-machine';

/**
 * The request shapes, validated at the boundary (AGENTS.md § 3, `docs/06` § 6.4).
 *
 * Every one is `.strict()`, and here that is a security control rather than
 * tidiness. The fields a client is **not** allowed to send are exactly the
 * security-relevant ones:
 *
 *   organizationId    decided by the verified token, never by the body. A body
 *                     field would let a supplier register a profile for
 *                     somebody else's organization.
 *   status            decided by SuspendSupplier and ReinstateSupplier, which
 *                     are platform-operator commands. A supplier that could set
 *                     it would lift its own suspension.
 *   state             a qualification's state is decided by a reviewer. A
 *                     submitter that could set it would approve itself.
 *   decidedBy         taken from the request context, so an approval always
 *                     names the human who actually made it.
 *   score / rating    there is no such field anywhere, and `.strict()` is what
 *                     makes a client sending one get a 400 instead of having it
 *                     quietly ignored.
 *
 * `.strict()` is what makes each of those "the client cannot set it" rather
 * than merely "the service happens not to read it today".
 */

/**
 * An id this service is given and stores without resolving — a document id
 * above all. It refuses every control and format character, bidi controls
 * included, so two references never look alike while differing (#209).
 */
const identifier = referenceId().min(1).max(64);
const capability = z.enum(SUPPLIER_CAPABILITIES);

/**
 * A reason somebody will read months later.
 *
 * The eight-character floor is the same one document-service uses on a deletion
 * reason, and for the same reason: a required field that "x" satisfies answers
 * who and when but not why, which is the question an audit actually asks.
 *
 * Stored and published on the supplier events, and read by the supplier and by
 * operators, so it refuses every bidi control like any other free text (#209).
 */
const statedReason = plainText().min(8).max(500);

// ---------------------------------------------------------------------------
// RegisterSupplier
// ---------------------------------------------------------------------------

export const registerSupplierSchema = z
  .object({
    displayName: plainText().min(2).max(200),
    /**
     * What this organization claims it does. Claiming is not qualification —
     * nothing here grants anything, and `SUPPLIER_REGISTERED` names the field
     * `capabilities` rather than `qualifiedFor` for that reason.
     */
    capabilities: z.array(capability).min(1).max(SUPPLIER_CAPABILITIES.length),
  })
  .strict()
  .superRefine((value, ctx) => {
    // Also a unique index in PostgreSQL. Both, because the index makes the
    // invariant true for every write path and this makes the refusal a 400 that
    // names the field instead of a constraint violation surfacing as a 500.
    if (new Set(value.capabilities).size !== value.capabilities.length) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['capabilities'],
        message: 'A capability may be claimed only once',
      });
    }
  });

export type RegisterSupplierDto = z.infer<typeof registerSupplierSchema>;

const receiptLookupSchema = z.strictObject({
  correlationId: z.string().max(CORRELATION_ID_MAX_LENGTH).refine(isWellFormedCorrelationId),
});
export const registrationLookupSchema = receiptLookupSchema;
export type RegistrationLookupDto = z.infer<typeof registrationLookupSchema>;

// ---------------------------------------------------------------------------
// SubmitQualification
// ---------------------------------------------------------------------------

/**
 * One reference to a document held by document-service.
 *
 * `documentId` is opaque and is stored, never resolved. This service does not
 * call document-service in this phase — there is no service-to-service metadata
 * endpoint suitable for it — so nothing here checks that the id names a real
 * document, that the caller may read it, or that it is what the label says.
 *
 * `.trim().min(1)` is the DTO half of "evidence references cannot be empty
 * strings"; `ck_evidence_document_id_not_blank` is the half that holds for
 * every future write path.
 */
export const qualificationEvidenceInputSchema = z
  .object({
    documentId: identifier,
    /** What the submitter says this document is. Their words, not a verdict. */
    label: plainText().min(1).max(200).optional(),
  })
  .strict();

export const submitQualificationSchema = z
  .object({
    capability,
    /** What the supplier says about itself. Optional, and never a decision. */
    statement: plainText().min(1).max(2000).optional(),
    /**
     * Evidence is optional on the first attempt. Only the submission transaction
     * can tell whether a correction needs fresh references for this capability.
     */
    evidence: z.array(qualificationEvidenceInputSchema).max(20).prefault([]),
  })
  .strict()
  .superRefine((value, ctx) => {
    const ids = value.evidence.map((item) => item.documentId);
    if (new Set(ids).size !== ids.length) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['evidence'],
        message: 'The same document may be attached only once',
      });
    }
  });

export type SubmitQualificationDto = z.infer<typeof submitQualificationSchema>;

export const qualificationLookupIdSchema = identifier;
export const qualificationLookupSchema = receiptLookupSchema;
export type QualificationLookupDto = z.infer<typeof qualificationLookupSchema>;

// ---------------------------------------------------------------------------
// ApproveQualification / RejectQualification
// ---------------------------------------------------------------------------

export const approveQualificationSchema = z
  .object({
    /**
     * The reviewer's own account of the decision. **Private to reviewers**: it
     * is stored and shown to platform operators outside the supplier's
     * organization, never to the supplier's own organization, never published
     * on an event and never in the directory.
     */
    note: plainText().min(1).max(2000).optional(),
  })
  .strict();

export type ApproveQualificationDto = z.infer<typeof approveQualificationSchema>;

export const rejectQualificationSchema = z
  .object({
    /**
     * Why, stated for the supplier. Required, stored on the qualification as
     * `rejectionReason` (readable on the supplier's own record) and published
     * on `SUPPLIER_REJECTED` — a rejection the supplier cannot see the reason
     * for is a decision they can never act on.
     */
    reason: statedReason,
    /** The reviewer's private note: reviewers only, never the supplier, never published. */
    note: plainText().min(1).max(2000).optional(),
  })
  .strict();

export type RejectQualificationDto = z.infer<typeof rejectQualificationSchema>;

// ---------------------------------------------------------------------------
// SuspendSupplier / ReinstateSupplier
// ---------------------------------------------------------------------------

export const suspendSupplierSchema = z
  .object({
    reason: statedReason,
    /**
     * The newest suspension episode the operator saw on the supplier's record —
     * `suspensions[0].id` of the detail view — or `null` when it showed none.
     * Required, `null` included, so a client cannot forget it.
     *
     * Compared atomically with the suspension: if an episode was opened (and
     * closed) since, the operator decided about a record that no longer exists,
     * and the answer is `409` with `details[].code` `SUSPENSION_EPISODE_CHANGED`
     * and nothing written (Codex review of PR 366, finding 2).
     */
    latestSuspensionId: identifier.nullable(),
  })
  .strict();

export type SuspendSupplierDto = z.infer<typeof suspendSupplierSchema>;

export const reinstateSupplierSchema = z
  .object({
    /**
     * Why the suspension is being lifted. Required for the same reason the
     * suspension reason is: a lifting nobody explained is a gap in the record
     * precisely where somebody will later ask what happened.
     *
     * Stored in `suspension.reinstatement_note`, on the episode it closes.
     */
    reason: statedReason,
    /**
     * The open episode this lifts — the detail view's suspension with
     * `open: true`. Compared atomically with the lifting: if another episode is
     * open now (the one the operator read was lifted and the supplier suspended
     * again), the answer is `409` with `details[].code`
     * `SUSPENSION_EPISODE_CHANGED` and nothing is written, so one episode's
     * explanation never closes another (Codex review of PR 366, finding 2).
     */
    suspensionId: identifier,
  })
  .strict();

export type ReinstateSupplierDto = z.infer<typeof reinstateSupplierSchema>;

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------

/**
 * SearchSuppliers — the public directory.
 *
 * Deliberately narrow. There is no free-text name search and no sort parameter:
 * `docs/04` § 4.10 names OpenSearch as a dependency of the eventual service and
 * this phase has none, so an unindexed `ILIKE '%...%'` over a growing table
 * would be the denial-of-service vector `packages/contracts` pagination warns
 * about. Filtering is by the indexed enum columns only.
 *
 * `sort=RATING` is likewise absent rather than accepted-and-ignored, which is
 * the choice ADR-042 already made on the marketplace side.
 */
export const MAX_DIRECTORY_ORGANIZATION_IDS = 200;

/**
 * One value arrives as a string, a repeated one as an array. Each id must be a
 * canonical organization id; more than {@link MAX_DIRECTORY_ORGANIZATION_IDS}
 * values (counted before deduplication, so the bound is on what was sent) or an
 * empty one is a 400, never a silently truncated or widened answer.
 */
/**
 * One organization id, as a schema the OpenAPI converter can publish (PR 699
 * review F2). The shared `organizationIdSchema` checks the ULID branch in a
 * `.refine()`, which no JSON-schema converter can see, so the published item
 * read `{"type":"string"}` — arbitrary strings. This is the same language as a
 * single anchored pattern (`ORG_<26 Crockford base32>` or the readable seed
 * form), so what runs and what is published come from one regex;
 * `dto.spec.ts` pins the equivalence with `organizationIdSchema`. The shared
 * schema itself is follow-up FU-073.
 */
export const DIRECTORY_ORGANIZATION_ID_PATTERN =
  /^(?:ORG_[0-9A-HJKMNP-TV-Z]{26}|ORG-[A-Z0-9-]{1,48})$/;

const directoryOrganizationId = z
  .string()
  .regex(DIRECTORY_ORGANIZATION_ID_PATTERN, 'Expected an identifier of the form ORG_<ULID>');

/** The supplier organization narrows the lookup. It never sets the caller's tenant. */
const operatorLookupSchema = qualificationLookupSchema.extend({
  supplierOrganizationId: directoryOrganizationId,
});
export const qualificationDecisionLookupSchema = operatorLookupSchema;
export type QualificationDecisionLookupDto = z.infer<typeof qualificationDecisionLookupSchema>;

const suspensionCommand = z.enum(['SUSPEND', 'REINSTATE']);
export const suspensionLookupIdSchema = identifier;
export const suspensionLookupSchema = operatorLookupSchema.extend({ command: suspensionCommand });
export type SuspensionLookupDto = z.infer<typeof suspensionLookupSchema>;

export const orderEligibilitySchema = z.strictObject({
  organizationId: directoryOrganizationId,
  eligible: z.boolean(),
});
export type OrderEligibility = z.infer<typeof orderEligibilitySchema>;

const directoryOrganizationIds = z.preprocess(
  (value) => (typeof value === 'string' ? [value] : value),
  z
    .array(directoryOrganizationId)
    .min(1)
    .max(MAX_DIRECTORY_ORGANIZATION_IDS)
    .transform((ids) => [...new Set(ids)]),
);

export const searchSuppliersQuerySchema = cursorPaginationSchema
  .extend({
    /** Suppliers that *claim* this capability. Claiming is not qualification. */
    capability: capability.optional(),
    /** Suppliers with a **current** approval for this capability. */
    qualifiedFor: capability.optional(),
    status: z.enum(SUPPLIER_STATUSES).optional(),
    /**
     * Narrows the page to these organizations' directory entries (FU-019): the
     * offer page asks for exactly the suppliers behind its offers instead of
     * walking the directory. Repeat the parameter (`?organizationId=A&organizationId=B`).
     * It only narrows the same cross-tenant, catalogue-safe list — same roles,
     * same projection; an organization with no profile is simply absent.
     */
    organizationId: directoryOrganizationIds.optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    // `qualifiedFor` implies ACTIVE: a suspended supplier is never currently
    // qualified. Asking for both is a contradiction, and the honest answer is a
    // 400 that says so rather than an empty page the caller has to interpret —
    // or, worse, one filter silently overwriting the other.
    if (value.qualifiedFor && value.status === 'SUSPENDED') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['status'],
        message:
          'qualifiedFor already implies an active supplier; a suspended supplier is never ' +
          'currently qualified, so the two filters cannot be combined',
      });
    }
  });

export type SearchSuppliersQuery = z.infer<typeof searchSuppliersQuerySchema>;

/**
 * ListQualifiedFor — the question another service will eventually ask.
 *
 * `capability` is required rather than optional: "list everyone qualified" is a
 * different query with a different cost, and a caller that forgot the filter
 * should get a 400 rather than the whole directory.
 */
export const listQualifiedForQuerySchema = cursorPaginationSchema
  .extend({
    capability,
  })
  .strict();

export type ListQualifiedForQuery = z.infer<typeof listQualifiedForQuerySchema>;

/** The reviewer's queue. Platform operators only — see `access.ts`. */
export const reviewQueueQuerySchema = cursorPaginationSchema
  .extend({
    state: z.enum(QUALIFICATION_STATES).prefault('SUBMITTED'),
    capability: capability.optional(),
    actionable: z
      .literal('true')
      .optional()
      .describe(
        'SUBMITTED only. Exclude the signed-in platform reviewer’s organizations and own submissions before pagination.',
      ),
  })
  .strict()
  .refine((query) => !query.actionable || query.state === 'SUBMITTED', {
    path: ['actionable'],
    message: 'Only submitted qualifications can be actionable',
  });

export type ReviewQueueQuery = z.infer<typeof reviewQueueQuerySchema>;

// ---------------------------------------------------------------------------
// Response shapes
//
// One definition, not two: the service's return types are inferred from these
// and the OpenAPI document is generated from them, so the shape the service
// sends and the shape the contract advertises cannot drift.
// ---------------------------------------------------------------------------

/**
 * What a stranger may see. The catalogue-safe projection.
 *
 * Built and tested in `views.ts`. Everything absent from it is absent
 * deliberately: no evidence document ids, no decision notes, no actor ids, no
 * suspension reason, no submitted-but-undecided qualifications.
 */
export const supplierDirectoryViewSchema = z
  .object({
    id: z.string(),
    organizationId: z.string(),
    displayName: z.string(),
    status: z.enum(SUPPLIER_STATUSES),
    /** Claimed. */
    capabilities: z.array(capability),
    /**
     * Approved **and** not suspended. Empty for a suspended supplier, because
     * "a suspended supplier cannot be returned as currently qualified".
     */
    qualifiedFor: z.array(capability),
    registeredAt: z.string(),
  })
  .strict();

export const qualificationViewSchema = z
  .object({
    id: z.string(),
    capability,
    state: z.enum(QUALIFICATION_STATES),
    statement: z.string().nullable(),
    submittedBy: z.string(),
    submittedAt: z.string(),
    decidedBy: z.string().nullable(),
    decidedAt: z.string().nullable(),
    /**
     * The reviewer's private note. **Present only for a reviewer**: a platform
     * operator who is not a member of the supplier's organization
     * (`mayReadReviewerNote`). The key is absent — not null — for the
     * supplier's own organization, so "no note" and "not yours to read" are
     * never the same answer. Never in the directory, never on an event.
     */
    decisionNote: z.string().nullable().optional(),
    /**
     * Why a rejection was made, stated for the supplier: present on a
     * `REJECTED` qualification for every reader of the detail view, and null
     * on every other state. Also null on a rejection recorded before this
     * field existed whose event had already left the outbox — nothing is
     * invented for it.
     */
    rejectionReason: z.string().nullable(),
    evidence: z.array(z.object({ documentId: z.string(), label: z.string().nullable() }).strict()),
    /**
     * Whether this approval counts right now.
     *
     * Derived, never stored: a stored flag would have to be maintained on both
     * suspension and reinstatement, and the first missed update would leave a
     * suspended supplier answering ListQualifiedFor.
     */
    current: z.boolean(),
  })
  .strict();

export const suspensionViewSchema = z
  .object({
    id: z.string(),
    reason: z.string(),
    suspendedBy: z.string(),
    suspendedAt: z.string(),
    reinstatedBy: z.string().nullable(),
    reinstatedAt: z.string().nullable(),
    reinstatementNote: z.string().nullable(),
    open: z.boolean(),
  })
  .strict();

/** The private view: the caller's own organization, or a platform operator. */
export const supplierDetailViewSchema = supplierDirectoryViewSchema
  .extend({
    registeredBy: z.string(),
    qualifications: z.array(qualificationViewSchema),
    suspensions: z.array(suspensionViewSchema),
  })
  .strict();

export type SupplierDirectoryView = z.infer<typeof supplierDirectoryViewSchema>;
export type QualificationView = z.infer<typeof qualificationViewSchema>;

/** Registration confirms identity and time. Active status alone grants no qualification. */
export const registrationReceiptSchema = z.strictObject({
  supplierId: identifier,
  registeredAt: z.string().check(isoDateTime()),
  supplierStatus: z.enum(SUPPLIER_STATUSES),
});
export type RegistrationReceipt = z.infer<typeof registrationReceiptSchema>;

/** A receipt for the submitting actor only, even after a reviewer decides. */
export const qualificationReceiptSchema = qualificationViewSchema
  .pick({ id: true, capability: true, state: true, submittedAt: true, current: true })
  .extend({ supplierId: identifier, supplierStatus: z.enum(SUPPLIER_STATUSES) });
export type QualificationReceipt = z.infer<typeof qualificationReceiptSchema>;

/** The original reviewer's decision, with the supplier's current standing. */
export const qualificationDecisionReceiptSchema = qualificationReceiptSchema
  .omit({ submittedAt: true })
  .extend({ state: z.enum(['APPROVED', 'REJECTED']), decidedAt: z.iso.datetime() });
export type QualificationDecisionReceipt = z.infer<typeof qualificationDecisionReceiptSchema>;

/** A historical command receipt. Standing is current and does not establish order eligibility. */
export const suspensionReceiptSchema = z.strictObject({
  supplierId: identifier,
  suspensionId: identifier,
  command: suspensionCommand,
  occurredAt: z.iso.datetime(),
  supplierStatus: z.enum(SUPPLIER_STATUSES),
});
export type SuspensionReceipt = z.infer<typeof suspensionReceiptSchema>;

export type SuspensionView = z.infer<typeof suspensionViewSchema>;
export type SupplierDetailView = z.infer<typeof supplierDetailViewSchema>;

// ---------------------------------------------------------------------------
// The standing snapshot (construction-service's bootstrap, CON-002 PR 5)
// ---------------------------------------------------------------------------

/**
 * A page of the snapshot. Keyset on the supplier id, like every other list here;
 * the limit is the platform's own bound.
 */
export const standingSnapshotQuerySchema = cursorPaginationSchema.strict();

export type StandingSnapshotQuery = z.infer<typeof standingSnapshotQuerySchema>;

/**
 * What one supplier organization's standing is, and nothing else: when its
 * CONTRACTING qualification was approved (the latest approval), and its
 * suspension episodes by id with their instants. **No reason, no operator, no
 * evidence, no note, no name** — the same facts the `rasta.supplier.v1` events
 * carry, and no more (`docs/07` § 7.3; ADR-066-style minimisation).
 */
export const standingSnapshotItemSchema = z
  .object({
    organizationId: z.string(),
    contractingApprovedAt: z.string().nullable(),
    suspensions: z.array(
      z
        .object({
          suspensionId: z.string(),
          suspendedAt: z.string(),
          reinstatedAt: z.string().nullable(),
        })
        .strict(),
    ),
  })
  .strict();

export type StandingSnapshotItem = z.infer<typeof standingSnapshotItemSchema>;

export const standingSnapshotPageSchema = z
  .object({
    items: z.array(standingSnapshotItemSchema),
    nextCursor: z.string().nullable(),
    hasMore: z.boolean(),
    /** The database's instant this page was read at. */
    snapshotAt: z.string(),
  })
  .strict();

export type StandingSnapshotPage = z.infer<typeof standingSnapshotPageSchema>;

/**
 * One organization's current standing, read at the moment of asking: the same
 * shape as a snapshot item, plus its GOODS_SUPPLY approval and the database
 * instant it was read at. An
 * organization with no supplier profile is a 200 with no approval and no episodes
 * (not a 404: only the owner's own not-found means "there is none", ADR-061 § 4,
 * and "nothing recorded" is already an answer — not qualified).
 */
export const standingOfSchema = standingSnapshotItemSchema
  .extend({
    /**
     * When its GOODS_SUPPLY qualification was approved (the latest approval), for
     * procurement-service (ADR-070 § 7). Additive: the paged snapshot does not carry
     * it, and construction-service reads past it.
     */
    goodsSupplyApprovedAt: z.string().nullable(),
    asOf: z.string(),
  })
  .strict();

export type StandingOf = z.infer<typeof standingOfSchema>;
