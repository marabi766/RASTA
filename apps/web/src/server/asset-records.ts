import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { EncryptJWT, errors as joseErrors, jwtDecrypt } from 'jose';
import { redirect } from 'next/navigation';
import { z } from 'zod';
import {
  amountMinorSchema,
  assetIdSchema,
  displayText as contractDisplayText,
  ID_PREFIXES,
  insuranceIssuanceEvidenceSchema,
  legacyParse,
  referenceId,
  seedIdSchema,
} from '@rasta/contracts';
import { scopedPolicyReceiptSchema } from '@rasta/contracts/dist/common/insurance-policy-receipt';
import { EnvValidationError } from '@rasta/config';
import {
  INSURANCE_FIXTURE_DAYS,
  insuranceComparisonSchema,
  insuranceOfferSchema,
  type InsuranceComparison,
} from '@rasta/contracts/dist/common/insurance-quotes';

import { DOCUMENT_KINDS } from '@/lib/asset-document-fields';
import {
  POLICY_COVERAGES,
  RECORD_INSPECTION_FIELDS,
  RECORD_POLICY_FIELDS,
  type RecordInspectionField,
  type RecordInspectionFormValues,
  type RecordPolicyField as BasePolicyField,
  type RecordPolicyFormValues as BasePolicyValues,
  type ValidityWindow,
} from '@/lib/asset-record-fields';
import { ASSET_STATUSES, INSPECTION_RESULTS } from '@/lib/asset-fields';
import { BASELINE_FIELD, CSRF_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
import {
  IRR,
  MoneyInputError,
  formatJalaliDate,
  moneyInputMessage,
  normalizePersianText,
  parseMoneyInput,
  toPersianDigits,
} from '@/lib/format';
import { documentKindLabel } from '@/lib/labels';
import { contextHref } from '@/lib/page-context';
import { MAX_AMOUNT_MINOR } from '@/lib/repair-order-fields';
import type { SessionRefusal } from '@/lib/session-refusal';
import {
  CLAIM_DOCUMENT_SEPARATOR,
  MAX_CLAIM_DOCUMENTS,
  MAX_VERIFICATION_SELECTIONS,
} from '@/app/assets/[id]/insurance-form-fields';

import {
  ASSET_DISPLAY_TEXT,
  canonicalAssetIdentifier,
  firstIssuePerField,
  readFields,
} from './asset-commands';
import {
  assetDocumentSchema,
  fetchDossier,
  readFromGateway,
  type AssetDocumentSummary,
  type ReadResult,
} from './assets';
import { BIDI_CONTROL, localDateFromIso, localDateToIso } from './drivers';
import { verifyCsrf } from './csrf';
import { isBoundSubmissionId } from './submission';
import { webServerEnv } from './env';
import { moduleEnabled } from './province';
import { renderableDate, utcInstant } from './instant';
import { signPayload, verifyPayload } from './signed-payload';
import { writeThroughGateway, type FieldMapping, type WriteResult } from './write';
import type { WebSession } from './session';
import { pageContext, pageHref, type PageParamsResult } from './page-context';
import { actingOrganizationId, sessionWriteRoles } from './session-organization';
import { tokenPerson } from './realm-roles';
import type { OfflineIssuanceEvidence } from './rewards';
import { rolesGuardAdmits } from './roles-guard';
import { localDateTimeToIso } from './usage';
import { formMessage } from '@/lib/form-issues';

/**
 * Insurance policies and technical inspections of a machine, through the
 * gateway (EXP-002, slice 6; ADR-058 § 3, ADR-059 § 3).
 *
 * Same split as `asset-lifecycle-commands.ts`: the form's own schema says what a
 * person may type and in what words a mistake is reported; asset-service decides
 * what is true. A rule copied here saves a round trip and is never the
 * enforcement — the service refuses again, and a rule this file forgets is still
 * refused there. `asset-records.contract.spec.ts` pins every copy to its source.
 *
 * ## Dates
 *
 * A date is typed as a calendar day (`type="date"`) and sent as **Tehran
 * midnight** of that day (`localDateToIso`, the driver-licence precedent): it
 * round-trips into the form and onto the page as the day that was typed and
 * never moves by one. The consequence a reader must know — recorded as a
 * question to the PM, not decided here — is that a "valid to" instant is the
 * **start** of the typed day, so a policy stops counting as in force when that
 * day begins. That errs towards "not covered", the safe side of a dispatch gate.
 *
 * ## Replay
 *
 * Both writes are sent with the bound submission id as `Idempotency-Key`, and
 * asset-service stores the answer under it: a second send of the same form is
 * the first one's response and records nothing, and the same key with a changed
 * body is refused (`IDEMPOTENCY_KEY_REUSED`). A request that came back
 * unconfirmed is therefore safe to send again from the same form.
 */

// ---------------------------------------------------------------------------
// Who is offered the forms
// ---------------------------------------------------------------------------

/**
 * The roles `POST /v1/assets/:id/insurance-policies` and `…/inspections` admit
 * (`asset.controller.ts`): the same three, pinned by the contract spec.
 *
 * A Route Guard as UX, exactly as `canManageAssets` documents: it hides forms
 * nobody in another role could use, and is never the check.
 */
const RECORD_ROLES: readonly string[] = ['ORGANIZATION_ADMIN', 'FLEET_MANAGER', 'UNION_ADMIN'];

export const canRecordAssetCompliance = (roles: readonly string[]): boolean =>
  rolesGuardAdmits(roles, RECORD_ROLES);

// ---------------------------------------------------------------------------
// Which asset a form is for
// ---------------------------------------------------------------------------

const RECORD_BASELINE_PURPOSE = 'asset-record-baseline';

/** The two records a machine's page takes. */
export const ASSET_RECORD_KINDS = ['policy', 'inspection'] as const;
export type AssetRecordKind = (typeof ASSET_RECORD_KINDS)[number];

const recordBaselineSchema = z.object({
  assetId: z.string().min(1).max(200),
  record: z.enum(ASSET_RECORD_KINDS),
});

export type AssetRecordBaseline = z.infer<typeof recordBaselineSchema>;

/**
 * The asset a record form was drawn for, and which of the two forms it is,
 * signed for this session.
 *
 * The forms bind the action to the page's asset with `action.bind(null,
 * assetId)` in a client component, and a value bound there is one the browser
 * sends back: nothing about it is signed. This token is what makes "a post can
 * only address the page's own asset" true — the runner refuses a bound id that
 * is not the one signed here — the same binding the lifecycle baseline gives
 * its commands. Unlike that one it carries no version or status: a record is
 * not made against what the page showed of the machine, so nothing in it can go
 * stale, and it lives as long as the session that could post it (the CSRF token
 * it is keyed over ends with the login anyway). A form left open while a paper
 * policy is copied out is not refused for being slow.
 *
 * asset-service still decides on every send, and answers another
 * organization's machine as a missing one.
 */
export function sealAssetRecordBaseline(
  session: WebSession,
  baseline: AssetRecordBaseline,
): string {
  return signPayload(
    session,
    RECORD_BASELINE_PURPOSE,
    { ...baseline },
    webServerEnv().WEB_SESSION_MAX_AGE_SECONDS,
  );
}

/**
 * The baseline, if `token` is one this session was given for `record`;
 * otherwise `null` — one answer for forged, somebody else's, expired, minted for
 * the other form, and from an earlier login.
 */
export function openAssetRecordBaseline(
  session: WebSession,
  token: unknown,
  record: AssetRecordKind,
): AssetRecordBaseline | null {
  const payload = verifyPayload(session, RECORD_BASELINE_PURPOSE, token, recordBaselineSchema);
  if (!payload || payload.record !== record) return null;
  return payload;
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

// Bound canonical digits before the contract's BigInt check. Keep exact strings for formatMoney.
const policyAmount = z
  .string()
  .regex(/^(0|[1-9]\d{0,18})$/)
  .pipe(amountMinorSchema)
  .nullable()
  .prefault(null);

export const POLICY_COMPARISON_FIELDS = [
  'policyNumber',
  'insurerName',
  'coverage',
  'validFrom',
  'validTo',
] as const;

const verificationSchema = z
  .strictObject({
    source: z.literal('FIXTURE'),
    result: z.enum(['MATCH', 'MISMATCH', 'UNAVAILABLE']),
    live: z.literal('UNCONFIRMED'),
    // A legacy MATCH says nothing about whether the dates were compared.
    scope: z.enum(['IDENTITY_ONLY', 'IDENTITY_AND_PERIOD']).optional(),
    // Older services report a mismatch without naming the affected fields.
    mismatchedFields: z
      .array(z.enum(POLICY_COMPARISON_FIELDS))
      .min(1)
      .max(POLICY_COMPARISON_FIELDS.length)
      .refine((fields) => new Set(fields).size === fields.length)
      .optional(),
  })
  .refine(({ result, scope, mismatchedFields }) => {
    if (result === 'UNAVAILABLE') return !scope && !mismatchedFields;
    if (result === 'MATCH') return !mismatchedFields;
    if (!mismatchedFields) return !scope;
    return (
      scope !== 'IDENTITY_ONLY' ||
      !mismatchedFields.some((field) => field === 'validFrom' || field === 'validTo')
    );
  });

export type PolicyComparisonResult = z.infer<typeof verificationSchema>['result'];
export type PolicyComparisonScope = NonNullable<z.infer<typeof verificationSchema>['scope']>;

const policyId = seedIdSchema(ID_PREFIXES.insurancePolicy);
const policyIssuance = z.strictObject({
  source: z.literal('OFFLINE'),
  policyId,
  assetId: assetIdSchema,
  status: z.enum(['ISSUED', 'REVOKED']),
  verified: z.literal(true),
  simulated: z.literal(false),
});
export type PolicyIssuanceStatus = z.infer<typeof policyIssuance>['status'] | 'UNAVAILABLE';

const policySchema = z
  .object({
    id: z.string(),
    policyNumber: z.string(),
    insurerName: z.string(),
    coverage: z.string(),
    premiumMinor: policyAmount,
    insuredValueMinor: policyAmount,
    validFrom: renderableDate,
    validTo: renderableDate,
    status: z.enum(['ACTIVE', 'EXPIRED', 'CANCELLED']),
    verification: verificationSchema.optional(),
    renewalEligible: z.boolean().optional(),
    renewalOpensAt: utcInstant.optional(),
    renewalBlockingPolicyIds: z.array(policyId).min(1).optional(),
    renewalUnavailableReason: z
      .enum(['NOT_STARTED', 'TOO_EARLY', 'EXPIRED', 'INACTIVE', 'UNSUPPORTED_COVERAGE', 'OVERLAP'])
      .optional(),
    daysUntilExpiry: z.number().int(),
  })
  .refine((policy) => {
    const { renewalEligible, renewalOpensAt, renewalUnavailableReason: reason } = policy;
    if (
      policy.verification?.scope === 'IDENTITY_AND_PERIOD' &&
      !policyCoveragePeriod.safeParse({ validFrom: policy.validFrom, validTo: policy.validTo })
        .success
    )
      return false;
    if (reason && renewalEligible !== false) return false;
    const ids = policy.renewalBlockingPolicyIds;
    if (
      ids &&
      (reason !== 'OVERLAP' || ids.includes(policy.id) || new Set(ids).size !== ids.length)
    )
      return false;
    const hasWindow = reason === 'NOT_STARTED' || reason === 'TOO_EARLY' || reason === 'OVERLAP';
    // Older lists give only a boolean. New opening times must fall inside the policy.
    if (!renewalOpensAt) return !hasWindow;
    return (
      (renewalEligible === true || hasWindow) &&
      policy.status === 'ACTIVE' &&
      policy.coverage === 'THIRD_PARTY' &&
      validityWindowOf(policy.validFrom, policy.validTo, new Date(renewalOpensAt)) === 'CURRENT'
    );
  });

export type InsurancePolicySummary = z.infer<typeof policySchema> & {
  readonly issuance?: PolicyIssuanceStatus;
  readonly verificationRefresh?: {
    assetId: string;
    policyId: string;
    csrfToken: string;
    token: string;
    receiptSnapshot?: string;
  };
  readonly historyAnchor?: string;
  readonly renewalRecoveryKey?: string;
};

const fieldList = new Intl.ListFormat('fa-IR');
const FIELD_LABELS: Record<(typeof POLICY_COMPARISON_FIELDS)[number], string> = {
  policyNumber: 'شمارهٔ بیمه‌نامه',
  insurerName: 'بیمه‌گر',
  coverage: 'نوع پوشش',
  validFrom: 'تاریخ شروع اعتبار',
  validTo: 'تاریخ پایان اعتبار',
};

export function comparisonMessage(
  verification: NonNullable<InsurancePolicySummary['verification']>,
): string {
  if (verification.result === 'UNAVAILABLE') return 'اطلاعات نمونه در دسترس نیست.';
  const undated = 'تاریخ‌های شروع و پایان اعتبار بررسی نشده‌اند.';
  if (verification.result === 'MATCH') {
    if (verification.scope === 'IDENTITY_AND_PERIOD')
      return 'شمارهٔ بیمه‌نامه، بیمه‌گر، نوع پوشش و تاریخ‌های شروع و پایان اعتبار با نمونه مطابقت دارند.';
    const identity = 'شمارهٔ بیمه‌نامه، بیمه‌گر و نوع پوشش با نمونه مطابقت دارند.';
    return verification.scope === 'IDENTITY_ONLY' ? `${identity} ${undated}` : identity;
  }
  const labels = POLICY_COMPARISON_FIELDS.filter((field) =>
    verification.mismatchedFields?.includes(field),
  ).map((field) => FIELD_LABELS[field]);
  if (!labels.length) return 'اطلاعات ثبت‌شده با نمونه مغایرت دارد.';
  const message = `مغایرت با نمونه در ${fieldList.format(labels)}`;
  if (verification.scope === 'IDENTITY_ONLY') return `${message}. ${undated}`;
  if (verification.scope === 'IDENTITY_AND_PERIOD')
    return `${message}. تاریخ‌های شروع و پایان اعتبار نیز بررسی شده‌اند.`;
  return message;
}

const policyListSchema = z.array(policySchema).refine((rows) => {
  const ids = new Set(rows.map((row) => row.id));
  return (
    ids.size === rows.length &&
    rows.every((row) => row.renewalBlockingPolicyIds?.every((id) => ids.has(id)) ?? true)
  );
});

const inspectionSchema = z.object({
  id: z.string(),
  certificateNo: z.string(),
  centerName: z.string().nullable().prefault(null),
  inspectedAt: renderableDate,
  validTo: renderableDate,
  result: z.string(),
  notes: z.string().nullable().prefault(null),
  daysUntilExpiry: z.number().int(),
});

export type InspectionSummary = z.infer<typeof inspectionSchema>;

// Keep incomplete rows in history, but never use them to identify a renewal or a receipt match.
function hasPolicyIdentity(policy: InsurancePolicySummary): boolean {
  return Boolean(policy.insurerName.trim() && policy.policyNumber.trim());
}

// Older policy lists carry no decision. Recheck dates in case the policy expired in transit.
export function canPreviewRenewal(policy: InsurancePolicySummary, now: Date): boolean {
  return (
    policy.renewalEligible === true &&
    hasPolicyIdentity(policy) &&
    policy.renewalUnavailableReason === undefined &&
    policy.renewalBlockingPolicyIds === undefined &&
    (policy.renewalOpensAt === undefined || Date.parse(policy.renewalOpensAt) <= now.getTime()) &&
    policyId.safeParse(policy.id).success &&
    policy.status === 'ACTIVE' &&
    policy.coverage === 'THIRD_PARTY' &&
    validityWindowOf(policy.validFrom, policy.validTo, now) === 'CURRENT'
  );
}

const COMPARISON_ONLY = 'COMPARISON_ONLY';
const saleCapability = z.enum([COMPARISON_ONLY, 'SIMULATION']);
const publicQuoteSchema = insuranceComparisonSchema.extend({
  coverageOverlap: z.literal(true).optional(),
  saleCapabilities: z.strictObject({ sampleA: saleCapability, sampleB: saleCapability }).optional(),
});
export type InsuranceQuoteView = z.infer<typeof publicQuoteSchema>;
const opaqueBinding = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const saleBinding = z.union([opaqueBinding, z.literal(COMPARISON_ONLY)]);
const quoteResponseSchema = publicQuoteSchema
  .extend({
    ownershipBinding: opaqueBinding.optional(),
    saleBindings: z
      .strictObject({ sampleA: saleBinding, sampleB: saleBinding })
      .refine(({ sampleA, sampleB }) => sampleA === COMPARISON_ONLY || sampleA !== sampleB)
      .optional(),
  })
  .refine(
    ({ saleBindings, saleCapabilities }) =>
      !saleBindings ||
      (['sampleA', 'sampleB'] as const).every(
        (sample) =>
          (saleBindings[sample] === COMPARISON_ONLY) ===
          (saleCapabilities?.[sample] === COMPARISON_ONLY),
      ),
  );
type InsuranceQuoteResponse = z.infer<typeof quoteResponseSchema>;

function renewalStart(validTo: string): number {
  const expiry = new Date(validTo);
  const midnight = new Date(expiry).setUTCHours(0, 0, 0, 0);
  return midnight === expiry.getTime() ? midnight : expiry.setUTCHours(24, 0, 0, 0);
}

export function activeOverlaps(
  policies: readonly InsurancePolicySummary[],
  coverage: string,
  start: number,
  end: number,
): InsurancePolicySummary[] {
  return policies.filter((policy) => {
    if (policy.status !== 'ACTIVE' || policy.coverage !== coverage) return false;
    const from = Date.parse(policy.validFrom);
    const to = Date.parse(policy.validTo);
    return from < to && from < end && start < to;
  });
}

export function renewalBlockers(
  policy: InsurancePolicySummary,
  policies: readonly InsurancePolicySummary[],
): Array<{ policy: InsurancePolicySummary; start: number; end: number }> {
  if (
    policy.status !== 'ACTIVE' ||
    policy.coverage !== 'THIRD_PARTY' ||
    policy.renewalEligible !== false ||
    policy.renewalUnavailableReason !== 'OVERLAP' ||
    !policy.renewalBlockingPolicyIds
  )
    return [];
  // History can include prior owners. Dates can narrow the service's list, never expand it.
  const ids = new Set(policy.renewalBlockingPolicyIds);
  const start = renewalStart(policy.validTo);
  const end = new Date(start);
  end.setUTCDate(end.getUTCDate() + INSURANCE_FIXTURE_DAYS);
  return activeOverlaps(
    policies.filter((row) => ids.has(row.id)),
    policy.coverage,
    start,
    end.getTime(),
  ).map((blocker) => ({
    policy: blocker,
    start: Math.max(start, Date.parse(blocker.validFrom)),
    end: Math.min(end.getTime(), Date.parse(blocker.validTo)),
  }));
}

// ADR-046. Read the server clock at validation time, including on requests spanning midnight.
export function insuranceComparisonSchemaFor(
  clock: () => Date,
  renewal?: InsurancePolicySummary,
): typeof quoteResponseSchema {
  return quoteResponseSchema.refine(
    ({ window, coverageOverlap, ownershipBinding, saleBindings }) => {
      if (renewal ? saleBindings : ownershipBinding) return false;
      const now = clock();
      if (renewal && (coverageOverlap || !canPreviewRenewal(renewal, now))) return false;
      const expected = renewal
        ? renewalStart(renewal.validTo)
        : new Date(now).setUTCHours(24, 0, 0, 0);
      return Date.parse(window.validFrom) === expected;
    },
  );
}

function insuranceEnabled(): boolean {
  try {
    return moduleEnabled('insurance');
  } catch (error) {
    if (error instanceof EnvValidationError) return false;
    throw error;
  }
}

async function readInsuranceQuotes(
  session: WebSession,
  assetId: string,
  renewal?: InsurancePolicySummary,
): Promise<ReadResult<InsuranceQuoteResponse> | undefined> {
  if (!insuranceEnabled()) return undefined;
  if (renewal && !canPreviewRenewal(renewal, new Date())) return { kind: 'NOT_FOUND' };
  const query = renewal
    ? `?renewalPolicyId=${encodeURIComponent(renewal.id)}&bindOwnership=true`
    : '?includeOverlap=true';
  return readFromGateway(
    session,
    `/v1/assets/${encodeURIComponent(assetId)}/insurance-quotes${query}`,
    insuranceComparisonSchemaFor(() => new Date(), renewal).refine(
      ({ saleCapabilities, saleBindings }) => !!renewal || !saleCapabilities || !!saleBindings,
    ),
  );
}

const HTTP_UNAUTHORIZED = 401;
const HTTP_UNPROCESSABLE_ENTITY = 422;
// new-sale-issuance refuses a stale offer even after the portal's final read.
const STALE_SALE_OFFER = 'Insurance offer changed or unavailable';
const STALE_SALE_REFUSAL = 'شرایط پیشنهاد تغییر کرده یا دیگر در دسترس نیست.';
const REPRICED_RENEWAL = 'مبلغ پیشنهاد تمدید پیش از ثبت درخواست تغییر کرد.';
const WITHHELD_SALE_RECEIPT = 'Insurance sale receipt unavailable';
const SALE_RECEIPT_RETRY = 'نتیجهٔ شبیه‌سازی را دوباره پیگیری کنید.';
const REVIEW_PURPOSE = 'insurance-fixture-review';
const SIMULATION_PURPOSE = 'insurance-fixture-simulation';
const RECEIPT_POLICIES_PURPOSE = 'insurance-receipt-policies';
const RECEIPT_SELECTION_PURPOSE = 'insurance-receipt-selection';
const RECOVERY_MAX_LENGTH = 2048;
const RECOVERY_HEADER = { alg: 'dir', enc: 'A256GCM' };
const MILLISECONDS_PER_SECOND = 1_000;

// Separate both public identifiers from the server-only status encryption key.
function insuranceDigest(
  purpose:
    | 'slot'
    | 'status'
    | 'sale-draft'
    | 'sale-selection'
    | 'renewal-selection'
    | 'individual-sale-selection'
    | 'sale-choice'
    | 'sale-pending'
    | 'renewal-choice'
    | 'renewal-pending'
    | 'history'
    | 'verification'
    | 'claim'
    | 'claim-document'
    | 'claim-filing-document'
    | 'claim-correction-document'
    | 'claim-filing-facts'
    | 'claim-attachment-key'
    | 'claim-form'
    | 'claim-review'
    | 'receipt-policy'
    | 'receipt-window'
    | 'renewal-source',
  session: WebSession,
  assetId: string,
  recordId: string | null,
): Buffer {
  return createHmac('sha256', webServerEnv().WEB_SESSION_SECRET)
    .update(
      JSON.stringify([
        'rasta-web/insurance/v1',
        purpose,
        session.subject,
        session.csrfToken,
        actingOrganizationId(session),
        assetId,
        recordId,
      ]),
    )
    .digest();
}

// Navigation only. A fragment cannot confirm a write or authorize a policy read.
export function policyHistoryAnchor(session: WebSession, assetId: string, id: string): string {
  return `policy-${insuranceDigest('history', session, assetId, id).toString('base64url')}`;
}

export function claimHistoryAnchor(session: WebSession, assetId: string, id: string): string {
  return `claim-${insuranceDigest('claim', session, assetId, id).toString('base64url')}`;
}

/** An opaque React identity per login and target. A submission-specific key
 * matches its own redirect only. Neither key confirms or authorizes a write. */
export function claimFormKey(
  session: WebSession,
  assetId: string,
  anchor: string | null,
  submissionId?: string,
): string {
  const target = JSON.stringify([anchor, submissionId ?? null]);
  return insuranceDigest('claim-form', session, assetId, target).toString('base64url');
}

function claimDocumentChoice(
  session: WebSession,
  assetId: string,
  anchor: string,
  file: AssetDocumentSummary,
): string {
  const { id, documentId, kind, title, issuedAt, expiresAt } = file;
  const evidence = JSON.stringify([anchor, id, documentId, kind, title, issuedAt, expiresAt]);
  return insuranceDigest('claim-document', session, assetId, evidence).toString('base64url');
}

export interface ClaimOption {
  value: string;
  label: string;
}

export function claimPolicyOptions(policies: readonly InsurancePolicySummary[]): ClaimOption[] {
  return policies.flatMap(({ id, historyAnchor, status, policyNumber, insurerName }) =>
    historyAnchor && status !== 'CANCELLED' && policyId.safeParse(id).success
      ? [{ value: historyAnchor, label: `${policyNumber} — ${insurerName}` }]
      : [],
  );
}

function canReviewInsurance(session: WebSession, assetId: string): boolean {
  return (
    assetIdSchema.safeParse(assetId).success &&
    canRecordAssetCompliance(sessionWriteRoles(session) ?? [])
  );
}

const CLAIM_BASELINE_PURPOSE = 'insurance-claim-record';
const CLAIM_CORRECTION_PURPOSE = 'insurance-claim-correction';
// The shortest asset-service idempotency window is an hour. Allow five minutes for transit and clock skew.
const CLAIM_FORM_MAX_AGE_SECONDS = 55 * 60;
const claimAnchorSchema = z.string().regex(/^claim-[\w-]{43}$/);
const claimBaselineSchema = z.object({
  assetId: assetIdSchema,
  submissionId: z.string(),
  claimAnchor: claimAnchorSchema.nullable(),
  correctionAnchor: claimAnchorSchema.optional(),
});

/** Filing and attaching have separate keys. An attachment can never switch to a filing. */
export function sealClaimBaseline(
  session: WebSession,
  baseline: z.infer<typeof claimBaselineSchema>,
  mode: 'standard' | 'correction' = 'standard',
): string {
  return signPayload(
    session,
    mode === 'correction' ? CLAIM_CORRECTION_PURPOSE : CLAIM_BASELINE_PURPOSE,
    baseline,
    Math.min(webServerEnv().WEB_SESSION_MAX_AGE_SECONDS, CLAIM_FORM_MAX_AGE_SECONDS),
  );
}

export function openClaimBaseline(
  session: WebSession,
  token: unknown,
  submissionId: string,
  claimAnchor: string | null,
): { assetId: string; requiresDocument: boolean; correctionAnchor?: string } | null {
  // The signed filing, never a posted flag, determines whether omitting the
  // document is permitted. A correction cannot target an existing claim.
  const standard = verifyPayload(session, CLAIM_BASELINE_PURPOSE, token, claimBaselineSchema);
  const payload =
    standard ??
    (claimAnchor === null
      ? verifyPayload(session, CLAIM_CORRECTION_PURPOSE, token, claimBaselineSchema)
      : null);
  if (
    !payload ||
    (standard ? !!payload.correctionAnchor : !payload.correctionAnchor) ||
    payload.submissionId !== submissionId ||
    payload.claimAnchor !== claimAnchor ||
    !insuranceEnabled() ||
    !actingOrganizationId(session) ||
    !canReviewInsurance(session, payload.assetId)
  )
    return null;
  return {
    assetId: payload.assetId,
    requiresDocument: !standard,
    ...(payload.correctionAnchor && { correctionAnchor: payload.correctionAnchor }),
  };
}

export const CLAIM_FORM_ID = 'insurance-claim-form';
const CLAIM_DOCUMENT_RETURN_PURPOSE = 'insurance-claim-document-return';
const FILING_SELECTION_PURPOSE = 'insurance-claim-filing-selection';
const claimDocumentToken = z
  .string()
  .regex(/^[\w-]{43}$/, formMessage('سند را از پروندهٔ همین دارایی انتخاب کنید.'));
const claimDocumentSelection = z.string().refine((value) => {
  const choices = value.split(CLAIM_DOCUMENT_SEPARATOR, MAX_CLAIM_DOCUMENTS + 1);
  return (
    choices.length <= MAX_CLAIM_DOCUMENTS &&
    new Set(choices).size === choices.length &&
    choices.every((choice) => claimDocumentToken.safeParse(choice).success)
  );
}, formMessage('مدارک متمایز را از پروندهٔ همین دارایی انتخاب کنید.'));
const claimDocumentReturnSchema = z.object({
  assetId: assetIdSchema,
  claimAnchor: claimBaselineSchema.shape.claimAnchor,
  filingKey: claimDocumentToken.optional(),
});
const filingSelectionSchema = z.object({
  filingKey: claimDocumentToken,
  value: claimDocumentToken,
});

export function sealClaimDocumentReturn(
  session: WebSession,
  assetId: string,
  target: string | { filingKey: string },
): string {
  return signPayload(
    session,
    CLAIM_DOCUMENT_RETURN_PURPOSE,
    typeof target === 'string'
      ? { assetId, claimAnchor: target }
      : { assetId, claimAnchor: null, filingKey: target.filingKey },
    Math.min(webServerEnv().WEB_SESSION_MAX_AGE_SECONDS, CLAIM_FORM_MAX_AGE_SECONDS),
  );
}

// Navigation only. The destination rebuilds the choices from the current dossier and claim.
export function claimDocumentReturn(
  session: WebSession,
  assetId: string,
  token: unknown,
  file: AssetDocumentSummary,
): { claimFocus: string; claimDocument: string } | undefined {
  const target = verifyPayload(
    session,
    CLAIM_DOCUMENT_RETURN_PURPOSE,
    token,
    claimDocumentReturnSchema,
  );
  if (
    !target ||
    target.assetId !== assetId ||
    !insuranceEnabled() ||
    !actingOrganizationId(session) ||
    !canReviewInsurance(session, assetId)
  ) {
    return undefined;
  }
  const parsed = reviewDocument.safeParse(file);
  if (!parsed.success || parsed.data.title !== file.title) return undefined;
  if (target.claimAnchor === null) {
    if (!target.filingKey) return undefined;
    // Both fields are opaque and bound to this login, tenant and asset. Never
    // put a submission token, document identifier or incident in navigation.
    return {
      claimFocus: CLAIM_FORM_ID,
      claimDocument: signPayload(
        session,
        FILING_SELECTION_PURPOSE,
        { filingKey: target.filingKey, value: filingDocumentChoice(session, assetId, parsed.data) },
        Math.min(webServerEnv().WEB_SESSION_MAX_AGE_SECONDS, CLAIM_FORM_MAX_AGE_SECONDS),
      ),
    };
  }
  return {
    claimFocus: target.claimAnchor,
    claimDocument: claimDocumentChoice(session, assetId, target.claimAnchor, parsed.data),
  };
}

/** A return can only select an option that survived both current dossier reads. */
export function filingDocumentReturn(
  session: WebSession,
  token: unknown,
  options: readonly ClaimOption[],
): z.infer<typeof filingSelectionSchema> | null {
  const hint = verifyPayload(session, FILING_SELECTION_PURPOSE, token, filingSelectionSchema);
  return hint && options.some(({ value }) => value === hint.value) ? hint : null;
}

const claimStatus = z.enum(['SUBMITTED', 'UNDER_REVIEW', 'APPROVED', 'REJECTED', 'SETTLED']);
function canAttachClaimDocument(status: z.infer<typeof claimStatus>): boolean {
  return status === 'SUBMITTED' || status === 'UNDER_REVIEW';
}

// Asset timestamps have millisecond precision. Date.parse would hide finer differences.
const claimInstant = utcInstant.refine((value) => !/\.\d{3}0*[1-9]/.test(value));
const exactDocumentId = z.string().refine(validDocumentId);
const policyCoveragePeriod = z
  .strictObject({ validFrom: claimInstant, validTo: claimInstant })
  .refine(({ validFrom, validTo }) => Date.parse(validFrom) < Date.parse(validTo));

interface ReviewAttachment {
  attachedAt: string;
  documentRemovedAt: string | null;
  document: Pick<AssetDocumentSummary, 'kind' | 'title'> | null;
}

/** Only opaque choices cross the client boundary. A removed reference blocks
 * the ordinary dossier choice too, even if the file was linked again. */
export interface CorrectionDocument {
  readonly filingValue: string;
  readonly reuseValue: string | null;
}

export interface ClaimFollowUp {
  anchor: string;
  incidentAt: string;
  status: z.infer<typeof claimStatus>;
  policy: { number: string; href: string } | null;
  canStartReview: boolean;
  evidenceHref: string | null;
  attachmentOptions?: ClaimOption[];
  correctionDocuments?: readonly CorrectionDocument[];
  reviewForm?: ClaimReviewFormData;
  evidence?: ReadResult<{
    coveragePeriod: z.infer<typeof policyCoveragePeriod>;
    attached: number;
    removed: number;
    reviewUnavailable?: boolean;
    attachments?: ReviewAttachment[];
  }>;
}

/** A missing or inconsistent detail is never an empty file. */
function claimDocumentSchema(organizationId: string, assetId: string, claimId: string) {
  return z
    .object({
      organizationId: z.literal(organizationId).optional(),
      assetId: z.literal(assetId).optional(),
      claimId: z.literal(claimId).optional(),
      id: exactDocumentId,
      documentId: exactDocumentId,
      state: z.enum(['ATTACHED', 'DOCUMENT_REMOVED']),
      attachedBy: z.string().min(1).optional(),
      attachedAt: claimInstant.optional(),
      documentRemovedAt: utcInstant.nullable(),
    })
    .refine((row) => (row.state === 'ATTACHED') === (row.documentRemovedAt === null));
}

function claimEvidenceSchema(organizationId: string, assetId: string, claimId: string) {
  return z
    .array(claimDocumentSchema(organizationId, assetId, claimId))
    .refine(
      (rows) =>
        new Set(rows.map((row) => row.id)).size === rows.length &&
        new Set(rows.map((row) => row.documentId)).size === rows.length,
    );
}

export type InsuranceClaimRead = ReadResult<ClaimFollowUp[]> & {
  readonly retryHref?: string;
  readonly filingDocuments?: readonly ClaimOption[];
};

const RETRYABLE_CLAIM_ERRORS = new Set([408, 429]);

export function canRetryClaimRead(result: ReadResult<unknown>): boolean {
  return (
    result.kind === 'UNAVAILABLE' &&
    ((result.status >= 500 && result.status < 600) || RETRYABLE_CLAIM_ERRORS.has(result.status))
  );
}

async function readClaimList(
  session: WebSession,
  assetId: string,
  organizationId: string,
  projection: 'summary' | 'review' = 'summary',
) {
  const claim = z.object({
    id: seedIdSchema(ID_PREFIXES.insuranceClaim),
    organizationId: z.literal(organizationId).optional(),
    assetId: z.literal(assetId),
    policyId,
    incidentAt: claimInstant,
    status: claimStatus,
  });
  // Only the server-side review check needs to compare additional receipt fields.
  const row = projection === 'review' ? claim.loose() : claim;
  const path = `/v1/assets/${encodeURIComponent(assetId)}/insurance-claims`;
  const list = await readFromGateway(
    session,
    path,
    z.array(row).refine((rows) => new Set(rows.map((item) => item.id)).size === rows.length),
  );
  return { path, list, claim };
}

const CLAIM_REVIEW_PURPOSE = 'insurance-claim-review';
const reviewBaseline = claimBaselineSchema.extend({
  claimAnchor: claimBaselineSchema.shape.claimAnchor.unwrap(),
  status: z.enum(['SUBMITTED', 'UNDER_REVIEW']),
  version: z.string().regex(/^[\w-]{43}$/),
});

export type ClaimReviewFormData = {
  version: string;
  submissionId: string;
  csrfToken: string;
  baseline: string;
  refreshHref: string;
} & (
  | { status: 'SUBMITTED' }
  | { status: 'UNDER_REVIEW'; canApprove: boolean; description: string | null }
);

const CLAIM_DESCRIPTION_MIN = 10;
const CLAIM_DESCRIPTION_MAX = 2000;

// The owner returns trimmed plain text. Reject malformed or invisible evidence
// without rewriting the words covered by the review digest and write receipt.
const reviewDescription = z
  .string()
  .min(CLAIM_DESCRIPTION_MIN)
  .max(CLAIM_DESCRIPTION_MAX)
  .refine((text) => text === text.trim() && !BIDI_CONTROL.test(text))
  .refine((text) => /[^\s\p{M}\p{Cf}]/u.test(text) && !/(?![\t\r\n])[\p{Cc}\p{Cs}]/u.test(text));

// Only the narrative of a decision-ready claim may leave these server-side facts.
// A partial response can still support the read-only evidence view.
const reviewFacts = z.object({
  canDecide: z.boolean().optional(),
  documentSetVersion: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  documents: z.array(
    z
      .object({
        documentId: exactDocumentId,
        attachedAt: claimInstant,
        documentRemovedAt: claimInstant.nullable(),
      })
      .refine(
        ({ attachedAt, documentRemovedAt }) =>
          documentRemovedAt === null || Date.parse(documentRemovedAt) >= Date.parse(attachedAt),
      ),
  ),
  updatedAt: claimInstant,
  createdAt: claimInstant,
  submittedBy: z.string().min(1),
  claimNumber: z.string().nullable(),
  description: reviewDescription,
  claimedAmountMinor: amountMinorSchema.nullable(),
  approvedAmountMinor: z.null(),
  decidedAt: z.null(),
  decidedBy: z.null(),
  decisionNotes: z.null(),
  settledAt: z.null(),
  settlementReference: z.null(),
});

interface ReviewTarget {
  id: string;
  policyId: string;
  incidentAt: string;
  status: ClaimReviewFormData['status'];
  version: string;
  facts: z.infer<typeof reviewFacts>;
}

function reviewVersion(
  session: WebSession,
  assetId: string,
  { id, policyId, incidentAt, status, facts }: Omit<ReviewTarget, 'version'>,
  { policyNumber, validFrom, validTo }: InsurancePolicySummary,
  documents: z.infer<ReturnType<typeof claimEvidenceSchema>>,
  files: readonly AssetDocumentSummary[],
): string {
  return insuranceDigest(
    'claim-review',
    session,
    assetId,
    JSON.stringify([
      id,
      policyId,
      policyNumber,
      { validFrom, validTo },
      incidentAt,
      status,
      facts,
      documents,
      files,
    ]),
  ).toString('base64url');
}

function readClaimDossier(session: WebSession, organizationId: string, assetId: string) {
  const scope = { organizationId: z.literal(organizationId), assetId: z.literal(assetId) };
  const schema = z.object({
    asset: z.object({
      id: scope.assetId,
      organizationId: scope.organizationId,
      status: z.enum(ASSET_STATUSES),
    }),
    documents: z
      .array(
        assetDocumentSchema.extend({
          organizationId: scope.organizationId.optional(),
          assetId: scope.assetId.optional(),
          deletedAt: z.null().optional(),
          removed: z.literal(false).optional(),
          removedAt: z.null().optional(),
          documentRemovedAt: z.null().optional(),
          state: z.literal('ATTACHED').optional(),
          verified: z.literal(true).optional(),
        }),
      )
      .prefault([]),
  });
  return readFromGateway(session, `/v1/assets/${encodeURIComponent(assetId)}/dossier`, schema);
}

const reviewDocumentInstant = claimInstant
  .transform((time) => new Date(time).toISOString())
  .nullable();
const reviewDocument = assetDocumentSchema.extend({
  id: exactDocumentId,
  documentId: exactDocumentId,
  kind: z.enum(DOCUMENT_KINDS),
  title: contractDisplayText(2, 200).refine((title) => /[^\s\p{M}\p{Cf}]/u.test(title)),
  issuedAt: reviewDocumentInstant,
  expiresAt: reviewDocumentInstant,
});

function uniqueDossierIndex(
  dossier: readonly AssetDocumentSummary[],
  keyOf: (file: AssetDocumentSummary) => string,
): Map<string, AssetDocumentSummary | null> {
  const index = new Map<string, AssetDocumentSummary | null>();
  for (const file of dossier) {
    const key = keyOf(file);
    index.set(key, index.has(key) ? null : file);
  }
  return index;
}

function documentTitleKey({ title }: Pick<AssetDocumentSummary, 'title'>): string {
  return normalizePersianText(title.normalize('NFC').replaceAll('\u200c', ''));
}

function filingDocumentChoice(
  session: WebSession,
  assetId: string,
  { id, documentId, kind, title, issuedAt, expiresAt }: AssetDocumentSummary,
): string {
  return insuranceDigest(
    'claim-filing-document',
    session,
    assetId,
    JSON.stringify([id, documentId, kind, title, issuedAt, expiresAt]),
  ).toString('base64url');
}

interface FilingDocument extends ClaimOption {
  documentId: string;
  issuedAt: string | null;
  expiresAt: string | null;
}

// Only the title is visible at filing. A duplicate label, padded alias or
// relinked file must not silently change which document the claimant chose.
function filingDocumentChoices(
  session: WebSession,
  assetId: string,
  dossier: readonly AssetDocumentSummary[],
): FilingDocument[] {
  const byFile = uniqueDossierIndex(dossier, (file) => file.documentId.trim());
  const byLink = uniqueDossierIndex(dossier, (file) => file.id.trim());
  const byTitle = uniqueDossierIndex(dossier, documentTitleKey);
  return dossier.flatMap((file) => {
    const parsed = reviewDocument.safeParse(file);
    if (
      !parsed.success ||
      parsed.data.title !== file.title ||
      !byFile.get(file.documentId) ||
      !byLink.get(file.id) ||
      byLink.has(file.documentId) ||
      byFile.has(file.id) ||
      !byTitle.get(documentTitleKey(file))
    )
      return [];
    const value = filingDocumentChoice(session, assetId, parsed.data);
    const { title, documentId, issuedAt, expiresAt } = parsed.data;
    return [{ value, label: title, documentId, issuedAt, expiresAt }];
  });
}

// Resolve the rejection through the authorized history, then bind each choice
// to both the original reference and the current, unambiguous dossier link.
// Neither the incident narrative nor the decision is part of this projection.
async function readCorrectionDocuments(
  session: WebSession,
  organizationId: string,
  assetId: string,
  source: { id: string; policyId: string; incidentAt: string },
  choices: readonly FilingDocument[],
  period?: z.infer<typeof policyCoveragePeriod>,
): Promise<ReadResult<{ options: CorrectionDocument[]; referenceIds: string[] }>> {
  const { id, policyId, incidentAt } = source;
  const incident = Date.parse(incidentAt);
  const detail = await readFromGateway(
    session,
    `/v1/assets/${encodeURIComponent(assetId)}/insurance-claims/${encodeURIComponent(id)}`,
    z.object({
      id: z.literal(id),
      organizationId: z.literal(organizationId).optional(),
      assetId: z.literal(assetId),
      policyId: z.literal(policyId),
      incidentAt: z.literal(incidentAt),
      status: z.literal('REJECTED'),
      coveragePeriod: policyCoveragePeriod.refine(
        ({ validFrom, validTo }) =>
          Date.parse(validFrom) <= incident &&
          incident <= Date.parse(validTo) &&
          (!period ||
            (Date.parse(validFrom) === Date.parse(period.validFrom) &&
              Date.parse(validTo) === Date.parse(period.validTo))),
      ),
      documents: claimEvidenceSchema(organizationId, assetId, id),
    }),
  );
  if (detail.kind !== 'OK') return detail;
  const { documents, coveragePeriod } = detail.data;
  const byFile = new Map(documents.map((reference) => [reference.documentId, reference]));
  const now = Date.now();
  const options = choices.flatMap(({ documentId, value, issuedAt, expiresAt }) => {
    const reference = byFile.get(documentId);
    if (!reference) return [];
    const live =
      reference.state === 'ATTACHED' &&
      (!issuedAt || Date.parse(issuedAt) <= now) &&
      (!expiresAt || now < Date.parse(expiresAt));
    const reuseValue = live
      ? insuranceDigest(
          'claim-correction-document',
          session,
          assetId,
          JSON.stringify([
            id,
            policyId,
            incidentAt,
            coveragePeriod,
            reference.id,
            reference.attachedAt,
            value,
          ]),
        ).toString('base64url')
      : null;
    return [{ filingValue: value, reuseValue }];
  });
  return { kind: 'OK', data: { options, referenceIds: documents.map((row) => row.id) } };
}

// Resolve the entire selection before any write, in the claimant's original
// order even if the dossier has been reordered since the form was shown.
function resolveFilingDocuments(
  choices: readonly FilingDocument[],
  selection: string,
  correction: readonly CorrectionDocument[] = [],
): { value: string; documentId: string }[] | null {
  if (!claimDocumentSelection.safeParse(selection).success) return null;
  const overrides = new Map(correction.map((row) => [row.filingValue, row.reuseValue]));
  const available = new Map<string, string>();
  for (const { value, documentId } of choices) {
    const token = overrides.has(value) ? overrides.get(value) : value;
    if (token) available.set(token, documentId);
  }
  const documents = [];
  for (const token of selection.split(CLAIM_DOCUMENT_SEPARATOR)) {
    const documentId = available.get(token);
    if (!documentId) return null;
    documents.push({ value: token, documentId });
  }
  return documents;
}

// Compare the labels people can actually distinguish, including the displayed
// Tehran day. The opaque choice still covers both exact instants and both IDs.
function attachmentDocumentChoices(
  session: WebSession,
  assetId: string,
  anchor: string,
  dossier: readonly AssetDocumentSummary[],
): (ClaimOption & { documentId: string })[] {
  const byFile = uniqueDossierIndex(dossier, (file) => file.documentId.trim());
  const byLink = uniqueDossierIndex(dossier, (file) => file.id.trim());
  const byTitle = uniqueDossierIndex(dossier, documentTitleKey);
  const byLabel = new Map<string, (ClaimOption & { documentId: string }) | null>();
  for (const file of dossier) {
    const parsed = reviewDocument.safeParse(file);
    if (!parsed.success || parsed.data.title !== file.title) continue;
    const { id, documentId, title, kind, issuedAt, expiresAt } = parsed.data;
    const label = byTitle.get(documentTitleKey(file))
      ? title
      : [
          title,
          documentKindLabel(kind),
          issuedAt && `صدور ${formatJalaliDate(issuedAt)}`,
          expiresAt && `انقضا ${formatJalaliDate(expiresAt)}`,
        ]
          .filter(Boolean)
          .join(' — ');
    const key = documentTitleKey({ title: label });
    if (
      byLabel.has(key) ||
      !byFile.get(documentId) ||
      !byLink.get(id) ||
      byLink.has(documentId) ||
      byFile.has(id)
    ) {
      byLabel.set(key, null);
      continue;
    }
    const value = claimDocumentChoice(session, assetId, anchor, parsed.data);
    byLabel.set(key, { value, label, documentId });
  }
  return [...byLabel.values()].filter((choice) => choice !== null);
}

// A dossier link and a claim attachment have different IDs. Only the exact file ID
// joins them. Never resolve a tombstone, even if the file was linked again.
function matchReviewDocuments(
  references: ReviewTarget['facts']['documents'],
  dossier: readonly AssetDocumentSummary[],
): { files: AssetDocumentSummary[]; attachments: ReviewAttachment[] } | null {
  // The reviewer sees kind and title, never opaque document or link IDs.
  const label = (file: AssetDocumentSummary): string =>
    JSON.stringify([file.kind, documentTitleKey(file)]);
  // Count padded aliases as collisions. A selected record still needs exact IDs.
  const byFile = uniqueDossierIndex(dossier, (file) => file.documentId.trim());
  const byLink = uniqueDossierIndex(dossier, (file) => file.id.trim());
  const byLabel = uniqueDossierIndex(dossier, label);
  const files: AssetDocumentSummary[] = [];
  const attachments: ReviewAttachment[] = [];
  for (const { documentId, attachedAt, documentRemovedAt } of references) {
    if (documentRemovedAt !== null) {
      attachments.push({ attachedAt, documentRemovedAt, document: null });
      continue;
    }
    const file = byFile.get(documentId);
    if (!file || !byLink.get(file.id) || !byLabel.get(label(file))) return null;
    const parsed = reviewDocument.safeParse(file);
    if (!parsed.success || parsed.data.title !== file.title) return null;
    const { kind, title } = parsed.data;
    files.push(parsed.data);
    attachments.push({ attachedAt, documentRemovedAt, document: { kind, title } });
  }
  return { files, attachments };
}

function refreshClaimHref(session: WebSession, assetId: string, anchor: string): string {
  return pageHref(session, `/assets/${encodeURIComponent(assetId)}#${anchor}`, {
    claimFocus: anchor,
    claimRetry: randomUUID(),
  });
}

export async function fetchInsuranceClaims(
  session: WebSession,
  assetId: string,
  policies: readonly InsurancePolicySummary[],
  focus: unknown,
  dossierDocuments?: readonly AssetDocumentSummary[],
  reviewSubmissionId?: string,
  correctionAnchor?: string,
): Promise<InsuranceClaimRead | undefined> {
  const { read, target } = await readInsuranceClaims(
    session,
    assetId,
    policies,
    focus,
    dossierDocuments,
    reviewSubmissionId ? 'display' : undefined,
    correctionAnchor,
  );
  if (read?.kind === 'OK' && target && reviewSubmissionId) {
    const row = read.data.find(({ anchor }) => anchor === focus);
    if (row?.evidence?.kind === 'OK') {
      const { status, version } = target;
      const canApprove = row.evidence.data.removed === 0;
      row.reviewForm = {
        ...(status === 'UNDER_REVIEW'
          ? { status, canApprove, description: canApprove ? target.facts.description : null }
          : { status }),
        version,
        submissionId: reviewSubmissionId,
        csrfToken: session.csrfToken,
        baseline: signPayload(
          session,
          CLAIM_REVIEW_PURPOSE,
          { assetId, claimAnchor: row.anchor, status, version, submissionId: reviewSubmissionId },
          Math.min(webServerEnv().WEB_SESSION_MAX_AGE_SECONDS, CLAIM_FORM_MAX_AGE_SECONDS),
        ),
        refreshHref: refreshClaimHref(session, assetId, row.anchor),
      };
    }
  }
  return read;
}

async function readInsuranceClaims(
  session: WebSession,
  assetId: string,
  policies: readonly InsurancePolicySummary[],
  focus: unknown,
  dossierDocuments?: readonly AssetDocumentSummary[],
  review?: 'display' | 'submit',
  correctionAnchor?: string,
): Promise<{ read?: InsuranceClaimRead; target?: ReviewTarget }> {
  const organizationId = actingOrganizationId(session);
  if (!insuranceEnabled() || !organizationId || !assetIdSchema.safeParse(assetId).success)
    return {};
  const { path, list, claim } = await readClaimList(session, assetId, organizationId);
  if (list.kind !== 'OK') {
    if (!canRetryClaimRead(list)) return { read: list };
    // A fresh document GET even on repeated outages. Reopen only the list, never a
    // claim detail or a form. Readers without comparison rights need the same scope.
    return {
      read: {
        ...list,
        retryHref: pageHref(session, `/assets/${encodeURIComponent(assetId)}#insurance-claims`, {
          claimRetry: randomUUID(),
        }),
      },
    };
  }

  const history = new Map(policies.map((policy) => [policy.id, policy]));
  const context = pageContext(session);
  const href = (key: 'claimFocus' | 'policyFocus', anchor: string, claimRetry?: string): string =>
    contextHref(context, `/assets/${encodeURIComponent(assetId)}#${anchor}`, {
      [key]: anchor,
      claimRetry,
    });
  const canReview = canReviewInsurance(session, assetId);
  // The page projection omits per-link ownership and removal flags. Offer only
  // unchanged documents present in both that projection and the scoped reply.
  const filingOptions =
    review !== 'submit' &&
    canReview &&
    dossierDocuments?.length &&
    claimPolicyOptions(policies).length
      ? filingDocumentChoices(session, assetId, dossierDocuments)
      : [];
  const rawDossier = filingOptions.length
    ? await readClaimDossier(session, organizationId, assetId)
    : undefined;
  const verified = new Set(
    rawDossier?.kind === 'OK' && rawDossier.data.asset.status !== 'DECOMMISSIONED'
      ? filingDocumentChoices(session, assetId, rawDossier.data.documents).map(({ value }) => value)
      : [],
  );
  const verifiedOptions = filingOptions.filter(({ value }) => verified.has(value));
  const filingDocuments = verifiedOptions.map(({ value, label }) => ({ value, label }));
  const data: ClaimFollowUp[] = [];
  let target: ReviewTarget | undefined;
  for (const { id, policyId: recordedId, status, incidentAt } of list.data) {
    const anchor = claimHistoryAnchor(session, assetId, id);
    const policy = history.get(recordedId);
    const period = policyCoveragePeriod.safeParse({
      validFrom: policy?.validFrom,
      validTo: policy?.validTo,
    });
    // Same inclusive instants as claim submission, even after expiry. Never substitute a renewal.
    const incident = Date.parse(incidentAt);
    if (
      !policy ||
      history.size !== policies.length ||
      policy.status === 'CANCELLED' ||
      policy.historyAnchor !== policyHistoryAnchor(session, assetId, recordedId) ||
      !period.success ||
      incident < Date.parse(policy.validFrom) ||
      incident > Date.parse(policy.validTo)
    ) {
      data.push({
        anchor,
        incidentAt,
        status,
        policy: null,
        canStartReview: false,
        evidenceHref: null,
      });
      continue;
    }

    // The query only selects a row from this fresh authorized list. Never put it in a gateway path.
    const row: ClaimFollowUp = {
      anchor,
      incidentAt,
      status,
      policy: { number: policy.policyNumber, href: href('policyFocus', policy.historyAnchor) },
      canStartReview: canReview && status === 'SUBMITTED',
      evidenceHref: href('claimFocus', anchor),
    };
    if (
      !focus &&
      canReview &&
      dossierDocuments !== undefined &&
      status === 'REJECTED' &&
      correctionAnchor === anchor
    ) {
      const references = await readCorrectionDocuments(
        session,
        organizationId,
        assetId,
        { id, policyId: recordedId, incidentAt },
        verifiedOptions,
        period.data,
      );
      if (references.kind === 'OK') row.correctionDocuments = references.data.options;
    }
    if (focus === anchor) {
      const detail = await readFromGateway(
        session,
        `${path}/${encodeURIComponent(id)}`,
        claim
          .extend({
            id: z.literal(id),
            policyId: z.literal(recordedId),
            incidentAt: z.literal(incidentAt),
            status: z.literal(status),
            coveragePeriod: policyCoveragePeriod.refine(
              ({ validFrom, validTo }) =>
                Date.parse(validFrom) === Date.parse(policy.validFrom) &&
                Date.parse(validTo) === Date.parse(policy.validTo),
            ),
            documents: claimEvidenceSchema(organizationId, assetId, id),
          })
          .loose()
          .transform((record) => ({
            documents: record.documents,
            facts: reviewFacts.safeParse(record).data,
          })),
      );
      if (detail.kind === 'OK') {
        const { documents, facts } = detail.data;
        let availableDocuments = dossierDocuments;
        const attached = documents.filter((document) => document.state === 'ATTACHED').length;
        row.evidence = {
          kind: 'OK',
          data: { coveragePeriod: period.data, attached, removed: documents.length - attached },
        };
        const attaching =
          review !== 'submit' &&
          canReview &&
          dossierDocuments !== undefined &&
          canAttachClaimDocument(status);
        const reviewing =
          review &&
          facts &&
          ((status === 'SUBMITTED' && canReview) ||
            (status === 'UNDER_REVIEW' &&
              facts.canDecide === true &&
              sessionWriteRoles(session) !== null));
        // The page projection drops row scope and is absent for some delegated
        // decision roles. Verify the raw dossier even when no filing option exists.
        if (attaching || (reviewing && review === 'display')) {
          const dossier = rawDossier ?? (await readClaimDossier(session, organizationId, assetId));
          availableDocuments =
            dossier.kind === 'OK' && dossier.data.asset.status !== 'DECOMMISSIONED'
              ? dossier.data.documents
              : undefined;
        }
        if (reviewing) {
          const matches =
            availableDocuments && matchReviewDocuments(facts.documents, availableDocuments);
          if (
            !matches ||
            (review === 'display' &&
              dossierDocuments &&
              JSON.stringify(matches.files) !==
                JSON.stringify(matchReviewDocuments(facts.documents, dossierDocuments)?.files))
          ) {
            row.evidence.data.reviewUnavailable = true;
            row.evidenceHref = refreshClaimHref(session, assetId, anchor);
            row.canStartReview = false;
            data.push(row);
            continue;
          }
          row.evidence.data.attachments = matches.attachments;
          // Neither the opaque selection nor an unchanged status alone proves
          // this is the same evidence the reviewer inspected.
          const reviewed = { id, policyId: recordedId, incidentAt, status, facts };
          const version = reviewVersion(
            session,
            assetId,
            reviewed,
            policy,
            documents,
            matches.files,
          );
          target = { ...reviewed, version };
        }
        if (attaching && availableDocuments) {
          const held = new Set(documents.map(({ documentId }) => documentId));
          const displayed = new Map(
            attachmentDocumentChoices(session, assetId, anchor, dossierDocuments).map(
              ({ value, label }) => [value, label],
            ),
          );
          row.attachmentOptions = attachmentDocumentChoices(
            session,
            assetId,
            anchor,
            availableDocuments,
          )
            .filter(
              ({ documentId, value, label }) =>
                !held.has(documentId) && displayed.get(value) === label,
            )
            .map(({ value, label }) => ({ value, label }));
        }
      } else {
        row.evidence = detail;
        // A link to the current query and fragment only scrolls, even on repeated failures.
        if (canRetryClaimRead(detail)) row.evidenceHref = href('claimFocus', anchor, randomUUID());
      }
    }
    data.push(row);
  }
  return {
    read: { kind: 'OK', data, ...(filingDocuments.length && { filingDocuments }) },
    ...(target && { target }),
  };
}

function insuranceRecoveryKey(
  session: WebSession,
  assetId: string,
  policyId: string | null,
): string {
  return insuranceDigest('slot', session, assetId, policyId).toString('base64url');
}

const sampleAmounts = insuranceOfferSchema.pick({ premiumMinor: true, deductibleMinor: true });
type SampleAmounts = z.infer<typeof sampleAmounts>;

function amountsOf({ premiumMinor, deductibleMinor }: SampleAmounts): SampleAmounts {
  return { premiumMinor, deductibleMinor };
}

const reviewSelection = z.object({
  assetId: assetIdSchema,
  renewalPolicyId: policyId.nullable(),
  source: opaqueBinding.optional(),
  sample: z.enum(['sampleA', 'sampleB']),
  terms: z.string(),
  saleView: z.enum(['PAIR', 'INDIVIDUAL']).optional(),
  original: sampleAmounts.optional(),
});
type Sample = z.infer<typeof reviewSelection>['sample'];
const SALE_COMPARISON_PREFIX = 'compare:';
const saleDraft = z.strictObject({
  sample: reviewSelection.shape.sample,
  selection: opaqueBinding,
  original: sampleAmounts,
  exp: z.int().positive(),
});
const simulationSelection = reviewSelection.extend({
  submissionId: z.uuidv4(),
  renewalPolicyId: policyId.nullable().prefault(null),
});
const confirmationSelection = simulationSelection.extend({
  renewalReference: z.string().min(1).max(RECOVERY_MAX_LENGTH).optional(),
});
const storedOffer = z.strictObject({
  window: insuranceComparisonSchema.shape.window,
  offer: insuranceOfferSchema,
});
const newSaleTerms = storedOffer.extend({
  coverageOverlap: publicQuoteSchema.shape.coverageOverlap,
  adapterBinding: opaqueBinding.optional(),
});
const renewalTerms = storedOffer.extend({
  ownershipBinding: quoteResponseSchema.shape.ownershipBinding.unwrap(),
});
type RestoredTerms = z.infer<typeof renewalTerms> | z.infer<typeof newSaleTerms>;
// Older references only contain a digest and still require a matching quote.
const recoverySelection = simulationSelection.extend({
  exp: z.int().positive(),
  renewalTerms: renewalTerms.optional(),
  newSaleTerms: newSaleTerms.optional(),
});
const simulationReceipt = z.union([
  z.strictObject({
    status: z.literal('SIMULATED'),
    reference: z.templateLiteral(['SIM-', z.uuidv4()]),
    receiptProof: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  }),
  z.strictObject({ status: z.literal('UNVERIFIED') }),
]);
const simulationStatus = z.union([
  ...simulationReceipt.options,
  z.strictObject({
    status: z.literal('PRE_DISPATCH_REFUSED'),
    refusalProof: simulationReceipt.options[0].shape.receiptProof,
  }),
]);
const saleChoice = z.string().regex(/^sc1_[a-f0-9]{64}$/);
const renewalChoice = z.string().regex(/^rc1_[a-f0-9]{64}$/);
const MAX_RECEIPT_CHOICES = 20;
const receiptChoices = z
  .strictObject({
    status: z.literal('CHOICES'),
    choices: z
      .array(z.union([saleChoice, renewalChoice]))
      .min(1)
      .max(MAX_RECEIPT_CHOICES)
      .refine((items) => new Set(items).size === items.length),
    unresolved: z.boolean().optional(),
    choicesProof: opaqueBinding,
  })
  .refine(({ choices, unresolved }) =>
    unresolved === undefined
      ? choices.length >= 2
      : !unresolved || choices.length < MAX_RECEIPT_CHOICES,
  );
const pendingRenewalTerms = z.strictObject({
  ownershipBinding: opaqueBinding,
  selection: storedOffer.extend({
    kind: z.literal('REVIEWED'),
    sample: reviewSelection.shape.sample,
  }),
});
const pendingSaleTerms = pendingRenewalTerms.extend({
  selection: pendingRenewalTerms.shape.selection.extend({
    coverageOverlap: publicQuoteSchema.shape.coverageOverlap,
  }),
});
const recoveredReceipt = z.union([
  receiptChoices,
  pendingSaleTerms.extend({
    status: z.literal('PENDING_REVIEW'),
    renewalWindowClosed: z.literal(true).optional(),
    reviewProof: opaqueBinding,
  }),
  simulationReceipt.options[0].extend({
    status: z.literal('RECOVERED'),
    ...pendingRenewalTerms.shape,
    saleAdapterProof: opaqueBinding.optional(),
  }),
  simulationReceipt.options[1],
]);

// Only these fields from the scoped policy list belong in the client comparison.
function currentTerms(
  policy: InsurancePolicySummary,
): Pick<
  InsurancePolicySummary,
  'coverage' | 'validFrom' | 'validTo' | 'premiumMinor' | 'insuredValueMinor'
> {
  const { coverage, validFrom, validTo, premiumMinor, insuredValueMinor } = policy;
  return { coverage, validFrom, validTo, premiumMinor, insuredValueMinor };
}

// Expiry or a new overlap can change eligibility without changing the original
// policy. Bind its identity and terms without exposing them in a readable token.
function renewalSourceDigest(
  session: WebSession,
  assetId: string,
  policy: InsurancePolicySummary,
): string {
  return insuranceDigest(
    'renewal-source',
    session,
    assetId,
    JSON.stringify([policy.id, policy.policyNumber, policy.insurerName, currentTerms(policy)]),
  ).toString('base64url');
}

export interface InsuranceReviewForm {
  readonly recoveryKey?: string;
  readonly assetId: string;
  readonly renewalPolicyId: string | null;
  readonly csrfToken: string;
  readonly tokens: Partial<Record<Sample, string>>;
  readonly selections?: Partial<Record<Sample, string>>;
  readonly renewalSelections?: Partial<Record<Sample, string>>;
  readonly saleDrafts?: Partial<Record<Sample, string>>;
  readonly preview?: Pick<InsuranceQuoteView, 'window' | 'offers' | 'saleCapabilities'> & {
    current: ReturnType<typeof currentTerms>;
  };
}

export type InsuranceQuoteRead =
  | (ReadResult<z.infer<typeof publicQuoteSchema>> & { readonly review?: InsuranceReviewForm })
  | {
      readonly kind: 'RECEIPT_ONLY';
      readonly review: InsuranceReviewForm & { recoveryKey: string; renewalPolicyId: string };
    };

function uniquePolicy(
  policies: ReadResult<InsurancePolicySummary[]> | undefined,
  id: unknown,
): InsurancePolicySummary | null {
  if (policies?.kind !== 'OK') return null;
  const matches = policies.data.filter((policy) => policy.id === id);
  return matches.length === 1 ? (matches[0] ?? null) : null;
}

// Prior owners' policies can also be past validTo. Require the service's explicit decision.
export function canCompareAfterExpiry(policy: InsurancePolicySummary, now: Date): boolean {
  return (
    policy.coverage === 'THIRD_PARTY' &&
    hasPolicyIdentity(policy) &&
    policy.renewalEligible === false &&
    policy.renewalUnavailableReason === 'EXPIRED' &&
    policyId.safeParse(policy.id).success &&
    (policy.status === 'EXPIRED' ||
      (policy.status === 'ACTIVE' &&
        validityWindowOf(policy.validFrom, policy.validTo, now) === 'EXPIRED'))
  );
}

// A negative decision without a reason can belong to a prior owner. Only
// expose recovery for a current owner's policy with an explicit decision.
export function canRecoverRenewal(policy: InsurancePolicySummary, now: Date): boolean {
  return (
    canPreviewRenewal(policy, now) ||
    canCompareAfterExpiry(policy, now) ||
    (policy.renewalEligible === false &&
      hasPolicyIdentity(policy) &&
      (policy.renewalUnavailableReason === 'OVERLAP' ||
        policy.renewalUnavailableReason === 'TOO_EARLY') &&
      policyId.safeParse(policy.id).success &&
      policy.coverage === 'THIRD_PARTY' &&
      policy.status === 'ACTIVE' &&
      validityWindowOf(policy.validFrom, policy.validTo, now) === 'CURRENT')
  );
}

/** Display only. Resolve against this asset's fresh list, never a URL amount or a renewal. */
export function expiredPolicyBaseline(
  policies: ReadResult<InsurancePolicySummary[]>,
  id: string,
  now: Date,
  proposedStart: string,
):
  | {
      premium: { policyNumber: string; premiumMinor: string } | undefined;
      interval: { start: number; end: number } | undefined;
    }
  | undefined {
  const policy = uniquePolicy(policies, id);
  if (!policy || !canCompareAfterExpiry(policy, now)) return undefined;
  const premium =
    policy.premiumMinor === null
      ? undefined
      : { policyNumber: policy.policyNumber, premiumMinor: policy.premiumMinor };
  // Legacy date-only values cannot establish an exact interval between two instants.
  const start = Date.parse(policy.validTo);
  const end = Date.parse(proposedStart);
  const interval =
    utcInstant.safeParse(policy.validTo).success &&
    utcInstant.safeParse(proposedStart).success &&
    Date.parse(policy.validFrom) < start &&
    start < end
      ? { start, end }
      : undefined;
  return premium || interval ? { premium, interval } : undefined;
}

/** A distinct URL forces a document GET and a new selection even at the same anchor. */
export function freshInsuranceComparisonHref(
  context: string,
  assetId: string,
  selection: string | null | { expiredPolicyId: string },
): string {
  return contextHref(context, `/assets/${encodeURIComponent(assetId)}#insurance-quotes`, {
    ...(selection !== null && typeof selection === 'object'
      ? { expiredPolicyId: selection.expiredPolicyId }
      : { renewalPolicyId: selection }),
    recompare: randomUUID(),
  });
}

/** An empty query after an organization switch must not start a new-policy comparison. */
export function insuranceComparisonTarget(
  page: PageParamsResult,
  policies: ReadResult<InsurancePolicySummary[]>,
):
  | {
      renewal: InsurancePolicySummary | null | undefined;
      requireSelection: boolean;
      expiredPolicyId?: string;
    }
  | undefined {
  if (page.kind === 'rejected') return undefined;
  const { renewalPolicyId, expiredPolicyId, recompare } = page.params;
  if (recompare !== undefined && !z.string().uuid().safeParse(recompare).success) return undefined;
  if (expiredPolicyId !== undefined) {
    const parsed = policyId.safeParse(expiredPolicyId);
    if (page.kind !== 'valid' || renewalPolicyId !== undefined || !recompare || !parsed.success)
      return undefined;
    return { renewal: undefined, requireSelection: true, expiredPolicyId: parsed.data };
  }
  return {
    renewal: renewalPolicyId === undefined ? undefined : uniquePolicy(policies, renewalPolicyId),
    requireSelection: recompare !== undefined,
  };
}

// Only the selected binding belongs in the digest and encrypted status reference.
function selectedAdapter(
  data: InsuranceQuoteResponse | RestoredTerms,
  sample: Sample,
): string | undefined {
  if ('offers' in data) {
    const binding = data.saleBindings?.[sample];
    return binding === COMPARISON_ONLY ? undefined : binding;
  }
  return 'adapterBinding' in data ? data.adapterBinding : undefined;
}

// Bind the disclosed gap or overlap even if dates and prices stay the same.
// The current policy must still match, including for a restored receipt.
function termsDigest(
  data: InsuranceQuoteResponse | RestoredTerms,
  sample: Sample,
  renewal?: InsurancePolicySummary,
  original?: SampleAmounts,
): string {
  const offer = 'offers' in data ? data.offers[sample] : data.offer;
  const ownershipBinding = 'ownershipBinding' in data ? data.ownershipBinding : undefined;
  const adapterBinding = selectedAdapter(data, sample);
  return createHash('sha256')
    .update(
      JSON.stringify([
        data.window,
        original ? { ...offer, ...original } : offer,
        // Keep the two empty date slots for existing new-policy selections.
        ...(renewal ? [currentTerms(renewal), ownershipBinding] : [null, null]),
        ...('coverageOverlap' in data && data.coverageOverlap ? [data.coverageOverlap] : []),
        ...(adapterBinding ? [adapterBinding] : []),
      ]),
    )
    .digest('base64url');
}

function saleView(data: InsuranceQuoteResponse): 'PAIR' | 'INDIVIDUAL' {
  return Object.values(data.offers).some((offer) => offer.status === 'UNAVAILABLE')
    ? 'INDIVIDUAL'
    : 'PAIR';
}

// Keep readable review tokens out of tab storage. A renewal can resume only
// against the same source policy and owner, even if the quote is unchanged.
function renewalSelectionHint(
  session: WebSession,
  assetId: string,
  data: InsuranceQuoteResponse,
  sample: Sample,
  renewal: InsurancePolicySummary,
): string | undefined {
  if (!data.ownershipBinding) return undefined;
  return insuranceDigest(
    'renewal-selection',
    session,
    assetId,
    JSON.stringify([
      renewalSourceDigest(session, assetId, renewal),
      sample,
      termsDigest(data, sample, renewal),
    ]),
  ).toString('base64url');
}

// Only an owner- and adapter-bound sale can recognize the same terms.
function saleSelectionHint(
  session: WebSession,
  assetId: string,
  data: InsuranceQuoteResponse,
  sample: Sample,
  original?: SampleAmounts,
): string | undefined {
  if (!selectedAdapter(data, sample)) return undefined;
  // Only paired choices carry sealed amounts. Reconstruct their original
  // hint even if just one offer is currently available for a separate review.
  const individual = !original && saleView(data) === 'INDIVIDUAL';
  return insuranceDigest(
    individual ? 'individual-sale-selection' : 'sale-selection',
    session,
    assetId,
    JSON.stringify([sample, termsDigest(data, sample, undefined, original)]),
  ).toString('base64url');
}

// A tab can remember a price for comparison, never a readable review token,
// submission ID or status credential. Individual offers have no pair to resume.
async function sealSaleDraft(
  session: WebSession,
  assetId: string,
  data: InsuranceQuoteResponse,
  sample: Sample,
  selection: string,
): Promise<string | undefined> {
  const offer = data.offers[sample];
  if (offer.status !== 'AVAILABLE' || saleView(data) !== 'PAIR') return undefined;
  return new EncryptJWT({ sample, selection, original: amountsOf(offer) })
    .setProtectedHeader(RECOVERY_HEADER)
    .setExpirationTime(
      Math.floor(Date.now() / MILLISECONDS_PER_SECOND) + webServerEnv().WEB_SESSION_MAX_AGE_SECONDS,
    )
    .encrypt(insuranceDigest('sale-draft', session, assetId, null));
}

async function openSaleDraft(
  session: WebSession,
  assetId: string,
  reference: unknown,
): Promise<z.infer<typeof saleDraft> | undefined> {
  if (typeof reference !== 'string' || !reference || reference.length > RECOVERY_MAX_LENGTH)
    return undefined;
  try {
    const { payload } = await jwtDecrypt(
      reference,
      insuranceDigest('sale-draft', session, assetId, null),
      {
        keyManagementAlgorithms: [RECOVERY_HEADER.alg],
        contentEncryptionAlgorithms: [RECOVERY_HEADER.enc],
        requiredClaims: ['exp'],
      },
    );
    return saleDraft.parse(payload);
  } catch {
    return undefined;
  }
}

function matchesReview(
  session: WebSession,
  selection: z.infer<typeof reviewSelection>,
  data: InsuranceQuoteResponse | RestoredTerms,
  renewal?: InsurancePolicySummary,
  original?: SampleAmounts,
): boolean {
  // Existing signed references predate the insurer and policy number binding.
  // They still require the same policy ID, ownership and original monetary terms.
  return (
    (!('offers' in data) || data.saleCapabilities?.[selection.sample] !== COMPARISON_ONLY) &&
    termsDigest(data, selection.sample, renewal, original) === selection.terms &&
    (selection.source === undefined ||
      (renewal !== undefined &&
        selection.source === renewalSourceDigest(session, selection.assetId, renewal)))
  );
}

function signReviewSelection(
  session: WebSession,
  assetId: string,
  data: InsuranceQuoteResponse,
  sample: Sample,
  renewal?: InsurancePolicySummary,
): string | undefined {
  const offer = data.offers[sample];
  if (offer.status !== 'AVAILABLE' || data.saleCapabilities?.[sample] === COMPARISON_ONLY)
    return undefined;
  return signPayload(
    session,
    REVIEW_PURPOSE,
    {
      assetId,
      renewalPolicyId: renewal?.id ?? null,
      ...(renewal && { source: renewalSourceDigest(session, assetId, renewal) }),
      sample,
      ...(!renewal && { saleView: saleView(data) }),
      terms: termsDigest(data, sample, renewal),
      // Signed payloads are readable. Keep current policy terms in the digest only.
      original: amountsOf(offer),
    },
    webServerEnv().WEB_SESSION_MAX_AGE_SECONDS,
  );
}

export async function fetchInsuranceQuotes(
  session: WebSession,
  assetId: string,
  renewal?: InsurancePolicySummary,
): Promise<InsuranceQuoteRead | undefined> {
  // Reloading the original renewal URL may outlive the offer. Only a scoped
  // policy from the current list can reopen the tab's existing status slot.
  const now = new Date();
  if (renewal && !canPreviewRenewal(renewal, now)) {
    if (!insuranceEnabled()) return undefined;
    if (
      !canRecoverRenewal(renewal, now) ||
      !canReviewInsurance(session, assetId) ||
      !renewal.renewalRecoveryKey ||
      renewal.renewalRecoveryKey !== insuranceRecoveryKey(session, assetId, renewal.id)
    )
      return { kind: 'NOT_FOUND' };
    return {
      kind: 'RECEIPT_ONLY',
      review: {
        recoveryKey: renewal.renewalRecoveryKey,
        assetId,
        renewalPolicyId: renewal.id,
        csrfToken: session.csrfToken,
        tokens: {},
      },
    };
  }
  return presentInsuranceQuotes(
    session,
    assetId,
    await readInsuranceQuotes(session, assetId, renewal),
    renewal,
  );
}

async function presentInsuranceQuotes(
  session: WebSession,
  assetId: string,
  result: ReadResult<InsuranceQuoteResponse> | undefined,
  renewal?: InsurancePolicySummary,
): Promise<InsuranceQuoteRead | undefined> {
  if (
    !result ||
    result.kind === 'FORBIDDEN' ||
    result.kind === 'NOT_FOUND' ||
    (result.kind === 'UNAVAILABLE' && result.status === HTTP_UNAUTHORIZED)
  )
    return result;

  // A pending status check needs the same tab slot even when no fresh offer can be signed.
  const renewalPolicyId = renewal?.id ?? null;
  const review: InsuranceReviewForm | undefined = canReviewInsurance(session, assetId)
    ? {
        recoveryKey: insuranceRecoveryKey(session, assetId, renewalPolicyId),
        assetId,
        renewalPolicyId,
        csrfToken: session.csrfToken,
        tokens: {},
      }
    : undefined;
  if (result.kind !== 'OK') return review ? { ...result, review } : result;

  // The binding stays on the server. Only its digest belongs in a signed form.
  const { source, window, offers, coverageOverlap, saleCapabilities } = result.data;
  const quote = { window, offers, ...(saleCapabilities && { saleCapabilities }) };
  const comparison = {
    ...result,
    data: { source, ...quote, ...(coverageOverlap && { coverageOverlap }) },
  };
  if (!review) return comparison;

  const selections: NonNullable<InsuranceReviewForm['selections']> = {};
  const saleDrafts: NonNullable<InsuranceReviewForm['saleDrafts']> = {};
  for (const sample of reviewSelection.shape.sample.options) {
    const token = signReviewSelection(session, assetId, result.data, sample, renewal);
    if (!token) continue;
    review.tokens[sample] = token;
    const hint = renewal
      ? renewalSelectionHint(session, assetId, result.data, sample, renewal)
      : saleSelectionHint(session, assetId, result.data, sample);
    if (!hint) continue;
    selections[sample] = hint;
    if (!renewal) {
      const draft = await sealSaleDraft(session, assetId, result.data, sample, hint);
      if (draft) saleDrafts[sample] = draft;
    }
  }
  const hasSelections = Object.keys(selections).length > 0;
  if (!renewal && hasSelections)
    return {
      ...comparison,
      review: { ...review, selections, ...(Object.keys(saleDrafts).length && { saleDrafts }) },
    };
  if (!renewal || !Object.keys(review.tokens).length) return { ...comparison, review };
  return {
    ...comparison,
    review: {
      ...review,
      ...(hasSelections && { renewalSelections: selections }),
      preview: { current: currentTerms(renewal), ...quote },
    },
  };
}

type ReviewFailure =
  | { kind: 'UNAVAILABLE' }
  | {
      kind: 'CHANGED';
      replacement?: FreshComparison;
      restartToken?: string;
      restartSelection?: string;
      restartDraft?: string;
      repricing?: { sample: Sample; original: SampleAmounts; fresh: SampleAmounts };
    };

async function changedQuote(
  session: WebSession,
  data: InsuranceQuoteResponse,
  selection: z.infer<typeof reviewSelection>,
  renewal?: InsurancePolicySummary,
): Promise<ReviewFailure> {
  const { assetId, sample, original } = selection;
  const offer = data.offers[sample];
  // Restore only signed fixture amounts. Policy, ownership, dates and overlap must still match.
  if (
    offer.status === 'AVAILABLE' &&
    original &&
    matchesReview(session, selection, data, renewal, original)
  ) {
    // A restart authorizes another scoped read only. Confirmation requires that read.
    const restartSelection = !renewal && saleSelectionHint(session, assetId, data, sample);
    const restartDraft =
      restartSelection && (await sealSaleDraft(session, assetId, data, sample, restartSelection));
    return {
      kind: 'CHANGED',
      repricing: { sample, original, fresh: amountsOf(offer) },
      ...(restartSelection && { restartSelection }),
      ...(restartDraft && { restartDraft }),
      ...((!renewal || data.ownershipBinding) && {
        restartToken: signReviewSelection(session, assetId, data, sample, renewal),
      }),
    };
  }
  return { kind: 'CHANGED' };
}

type ReviewedTerms = {
  sample: Sample;
  window: InsuranceComparison['window'];
  offer: Extract<InsuranceComparison['offers'][Sample], { status: 'AVAILABLE' }>;
};

type VerifiedReceipt = ReviewedTerms & { kind: 'SIMULATED'; policyLookup: string };
const receiptPolicySelection = z.object({
  scope: opaqueBinding,
  window: storedOffer.shape.window,
  source: opaqueBinding.optional(),
});

// A status check and the original dispatch must verify the same BOUND_V1
// tuple. Neither the provider reference nor its proof may cross into the UI.
function matchesSimulationProof(
  session: WebSession,
  organizationId: string,
  assetId: string,
  submissionId: string,
  receipt: Exclude<z.infer<typeof simulationStatus>, { status: 'UNVERIFIED' }>,
  {
    sample,
    window,
    offer,
    coverageOverlap,
    adapterBinding,
  }: ReviewedTerms & {
    coverageOverlap: boolean | undefined;
    adapterBinding: string | undefined;
  },
  renewal?: InsurancePolicySummary,
  ownershipBinding?: string,
): boolean {
  const expected = createHmac('sha256', session.accessToken)
    .update(
      JSON.stringify([
        receipt.status === 'SIMULATED'
          ? 'rasta:insurance-simulation:v1'
          : 'rasta:insurance-new-sale-refusal:v1',
        organizationId,
        assetId,
        submissionId,
        ...(receipt.status === 'SIMULATED' ? [receipt.reference] : []),
        sample,
        window.coverage,
        window.validFrom,
        window.validTo,
        offer.currency,
        offer.premiumMinor,
        offer.deductibleMinor,
        ...(coverageOverlap ? [coverageOverlap] : []),
        ...(adapterBinding ? [adapterBinding] : []),
        ...(renewal ? [renewal.id, ownershipBinding] : []),
      ]),
    )
    .digest('base64url');
  const proof = receipt.status === 'SIMULATED' ? receipt.receiptProof : receipt.refusalProof;
  return timingSafeEqual(Buffer.from(expected), Buffer.from(proof));
}

// Only a proof-checked receipt can start this read. No payment, provider reference,
// policy number or submission key belongs in the browser's lookup token.
function verifiedReceipt(
  session: WebSession,
  assetId: string,
  renewal: InsurancePolicySummary | undefined,
  { sample, window, offer }: ReviewedTerms,
): VerifiedReceipt {
  return {
    kind: 'SIMULATED',
    sample,
    window,
    offer,
    policyLookup: signPayload(
      session,
      RECEIPT_POLICIES_PURPOSE,
      {
        scope: insuranceRecoveryKey(session, assetId, renewal?.id ?? null),
        window,
        ...(renewal && { source: renewalSourceDigest(session, assetId, renewal) }),
      },
      webServerEnv().WEB_SESSION_MAX_AGE_SECONDS,
    ),
  };
}

export type InsuranceSimulationResult =
  | ReviewFailure
  | VerifiedReceipt
  | { kind: 'PRE_DISPATCH_REFUSED'; previousTerms: ReviewedTerms; replacement: FreshComparison }
  | { kind: 'STATUS_TERMS_CHANGED'; confirmation: string }
  | { kind: 'UNVERIFIED'; confirmation: string }
  | { kind: 'RETRY'; confirmation: string; retryConfirmation?: true };

export type InsuranceReviewResult =
  | ReviewFailure
  | ({ kind: 'REVIEWED'; confirmation?: string; recoveryReference?: string } & ReviewedTerms);

async function freshReviewContext(
  session: WebSession,
  assetId: string,
  renewalPolicyId: string | null,
  purpose: 'REVIEW' | 'RECEIPT' = 'REVIEW',
): Promise<
  | { kind: 'OK'; renewal?: InsurancePolicySummary }
  | { kind: 'UNAVAILABLE' }
  | { kind: 'READ_FAILED' }
  | undefined
> {
  // Never downgrade a missing or ambiguous renewal to a new-policy quote.
  let renewal: InsurancePolicySummary | undefined;
  if (renewalPolicyId !== null) {
    const policies = await fetchInsurancePolicies(session, assetId);
    if (policies?.kind === 'FORBIDDEN' || policies?.kind === 'NOT_FOUND') return undefined;
    if (policies?.kind === 'UNAVAILABLE') return { kind: 'READ_FAILED' };
    const policy = uniquePolicy(policies, renewalPolicyId);
    const allowed = purpose === 'RECEIPT' ? canRecoverRenewal : canPreviewRenewal;
    if (!policy || !allowed(policy, new Date())) return { kind: 'UNAVAILABLE' };
    renewal = policy;
  }
  return { kind: 'OK', renewal };
}

type FreshComparison = {
  kind: 'COMPARISON';
  quote: InsuranceQuoteView;
  tokens: InsuranceReviewForm['tokens'];
  selections?: InsuranceReviewForm['selections'];
  renewalSelections?: InsuranceReviewForm['renewalSelections'];
  saleDrafts?: InsuranceReviewForm['saleDrafts'];
  retrySaleComparison?: true;
  previousSale?: ReviewedTerms;
  current?: ReturnType<typeof currentTerms>;
};

function comparisonForReview(
  result: InsuranceQuoteRead | undefined,
  renewal?: InsurancePolicySummary,
): FreshComparison | undefined {
  if (result?.kind !== 'OK' || !result.review) return undefined;
  return {
    kind: 'COMPARISON',
    quote: result.data,
    tokens: result.review.tokens,
    ...(result.review.selections && { selections: result.review.selections }),
    ...(result.review.renewalSelections && { renewalSelections: result.review.renewalSelections }),
    ...(result.review.saleDrafts && { saleDrafts: result.review.saleDrafts }),
    ...(renewal && { current: currentTerms(renewal) }),
  };
}

export async function freshInsuranceComparison(
  session: WebSession,
  assetId: string,
  renewalPolicyId: string | null,
  recoveryKey: string,
  draftReference?: unknown,
): Promise<FreshComparison | undefined> {
  // An expired selection cannot authorize a read. Bind the open form to its
  // original scope, then check current access and renewal eligibility again.
  if (
    !insuranceEnabled() ||
    !canReviewInsurance(session, assetId) ||
    !actingOrganizationId(session) ||
    (renewalPolicyId !== null && !policyId.safeParse(renewalPolicyId).success) ||
    recoveryKey !== insuranceRecoveryKey(session, assetId, renewalPolicyId)
  )
    return undefined;
  if (draftReference !== undefined) {
    if (renewalPolicyId !== null || typeof draftReference !== 'string') return undefined;
    // The prefix requests a read after loss of a sibling, never proof of
    // selection. Only the scoped, unexpired draft can supply prior terms.
    const retry = draftReference.startsWith(SALE_COMPARISON_PREFIX);
    const draft = await openSaleDraft(
      session,
      assetId,
      retry ? draftReference.slice(SALE_COMPARISON_PREFIX.length) : draftReference,
    );
    if (!draft) return undefined;
    const quotes = await readInsuranceQuotes(session, assetId);
    if (quotes?.kind !== 'OK') return undefined;
    const { sample, selection, original } = draft;
    const { data } = quotes;
    const offer = data.offers[sample];
    // Reconstruct the bound choice by substituting only its authenticated
    // amounts. A transfer, adapter change or new UTC window invalidates it.
    const individual = saleView(data) === 'INDIVIDUAL';
    if (
      offer.status !== 'AVAILABLE' ||
      saleSelectionHint(session, assetId, data, sample, original) !== selection ||
      (!retry && (individual || saleSelectionHint(session, assetId, data, sample) === selection))
    )
      return undefined;
    const fresh = comparisonForReview(await presentInsuranceQuotes(session, assetId, quotes));
    if (!fresh?.tokens[sample]) return undefined;
    if (individual) return { ...fresh, retrySaleComparison: true };
    return {
      ...fresh,
      previousSale: { sample, window: data.window, offer: { ...offer, ...original } },
    };
  }
  const context = await freshReviewContext(session, assetId, renewalPolicyId);
  if (context?.kind !== 'OK') return undefined;
  const result = await fetchInsuranceQuotes(session, assetId, context.renewal);
  return comparisonForReview(result, context.renewal);
}

// A price can remain available for comparison after the adapter stops accepting sales.
// Only a bound sale read can replace the selection, never a legacy unbound quote.
function needsSaleReselection(data: InsuranceQuoteResponse, sample: Sample): boolean {
  return (
    !!data.saleBindings &&
    (data.offers[sample].status === 'UNAVAILABLE' ||
      data.saleCapabilities?.[sample] === COMPARISON_ONLY)
  );
}

export async function reviewInsuranceQuote(
  session: WebSession,
  assetId: string,
  renewalPolicyId: string | null,
  token: unknown,
  onSaleChange?: 'COMPARE',
): Promise<InsuranceReviewResult | undefined> {
  const selection = verifyPayload(session, REVIEW_PURPOSE, token, reviewSelection);
  if (
    !selection ||
    selection.assetId !== assetId ||
    selection.renewalPolicyId !== renewalPolicyId ||
    !canRecordAssetCompliance(sessionWriteRoles(session) ?? [])
  ) {
    // Unverified form arguments must never become a recovery URL.
    return undefined;
  }
  const fresh = await freshReviewContext(session, assetId, renewalPolicyId);
  if (fresh?.kind === 'READ_FAILED') return { kind: 'UNAVAILABLE' };
  if (!fresh || fresh.kind !== 'OK') return fresh;
  const { renewal } = fresh;
  // The scoped quote GET checks current ownership and overlaps again after the list read.
  const result = await readInsuranceQuotes(session, selection.assetId, renewal);
  if (result?.kind === 'FORBIDDEN' || result?.kind === 'NOT_FOUND') return undefined;
  if (result?.kind !== 'OK') return { kind: 'UNAVAILABLE' };
  const { sample } = selection;
  const offer = result.data.offers[sample];
  if (onSaleChange === 'COMPARE' && !renewal && needsSaleReselection(result.data, sample))
    return changedSaleComparison(session, selection, result);
  if (offer.status !== 'AVAILABLE') return { kind: 'UNAVAILABLE' };
  const adapterBinding = selectedAdapter(result.data, sample);
  // An unbound quote is still comparable, but cannot authorize a new sale.
  if (!renewal && !adapterBinding) return { kind: 'CHANGED' };
  if (!matchesReview(session, selection, result.data, renewal)) {
    return changedQuote(session, result.data, selection, renewal);
  }
  // A read may still review the surviving offer. Once the pair is back,
  // an individual choice cannot stand in for a selection from that pair.
  if (!renewal && selection.saleView === 'INDIVIDUAL' && saleView(result.data) === 'PAIR')
    return { kind: 'CHANGED' };
  const { window, ownershipBinding, coverageOverlap } = result.data;
  const reviewed = { kind: 'REVIEWED' as const, sample, window, offer };
  if (renewal && !ownershipBinding) return reviewed;
  const command = {
    assetId,
    renewalPolicyId,
    ...(renewal && { source: renewalSourceDigest(session, assetId, renewal) }),
    sample,
    terms: selection.terms,
    submissionId: randomUUID(),
  };
  const ttl = webServerEnv().WEB_SESSION_MAX_AGE_SECONDS;
  const recoveryReference = await new EncryptJWT({
    ...command,
    ...(renewal
      ? { renewalTerms: { window, offer, ownershipBinding } }
      : {
          newSaleTerms: {
            window,
            offer,
            coverageOverlap,
            adapterBinding,
          },
        }),
  })
    .setProtectedHeader(RECOVERY_HEADER)
    .setExpirationTime(Math.floor(Date.now() / MILLISECONDS_PER_SECOND) + ttl)
    .encrypt(insuranceDigest('status', session, assetId, renewalPolicyId));
  return {
    ...reviewed,
    confirmation: signPayload(
      session,
      SIMULATION_PURPOSE,
      {
        ...command,
        ...(!renewal && { saleView: saleView(result.data) }),
        original: amountsOf(offer),
        // A lost reply can leave only the signed confirmation in memory.
        // Keep the ownership binding inside the encrypted status reference.
        ...(renewal && { renewalReference: recoveryReference }),
      },
      ttl,
    ),
    recoveryReference,
  };
}

export type InsuranceRecoveryResult =
  | (VerifiedReceipt & { unresolved?: true })
  | { kind: 'CHOICES'; choices: string[]; unresolved?: boolean }
  | (ReviewedTerms & {
      kind: 'PENDING_REVIEW';
      reference: string;
      coverageOverlap?: true;
      renewalWindowClosed?: never;
    })
  | (ReviewedTerms & {
      kind: 'PENDING_REVIEW';
      renewalWindowClosed: true;
      reference?: never;
      coverageOverlap?: never;
    })
  | { kind: 'UNVERIFIED' }
  | { kind: 'EXPIRED' }
  | { kind: 'TERMS_CHANGED' }
  | { kind: 'DENIED' }
  | { kind: 'UNAVAILABLE' };

async function openInsuranceReference(
  session: WebSession,
  assetId: string,
  renewalPolicyId: string | null,
  reference: string,
): Promise<z.infer<typeof recoverySelection>> {
  const { payload } = await jwtDecrypt(
    reference,
    insuranceDigest('status', session, assetId, renewalPolicyId),
    {
      keyManagementAlgorithms: [RECOVERY_HEADER.alg],
      contentEncryptionAlgorithms: [RECOVERY_HEADER.enc],
      requiredClaims: ['exp'],
    },
  );
  return recoverySelection.parse(payload);
}

const receiptChoiceMode = z.strictObject({ choice: z.string().min(1).max(RECOVERY_MAX_LENGTH) });
const saleQuoteDay = z.iso.date();
const saleReceiptMode = z.union([
  z.enum(['PRICE_CHOICES', 'SAVED_CHOICES']),
  z.strictObject({ inspectPending: receiptChoiceMode.shape.choice }),
  z.strictObject({ reconcilePending: receiptChoiceMode.shape.choice }),
]);
export type SaleReceiptMode = z.infer<typeof saleReceiptMode>;
const renewalReceiptMode = z.union([z.literal('UNIQUE'), receiptChoiceMode, saleReceiptMode]);
export type RenewalReceiptMode = z.infer<typeof renewalReceiptMode>;

type ReceiptTarget = {
  savedOnly?: true;
  choice?: string;
  pendingAction?: 'INSPECT' | 'RECONCILE';
};

function receiptTarget(mode: RenewalReceiptMode): ReceiptTarget {
  if (typeof mode === 'string') return mode === 'SAVED_CHOICES' ? { savedOnly: true } : {};
  if ('choice' in mode) return { choice: mode.choice };
  return 'inspectPending' in mode
    ? { pendingAction: 'INSPECT', choice: mode.inspectPending }
    : { pendingAction: 'RECONCILE', choice: mode.reconcilePending };
}

export async function recoverInsuranceRenewal(
  session: WebSession,
  assetId: string,
  renewalPolicyId: string,
  mode: RenewalReceiptMode = 'UNIQUE',
): Promise<InsuranceRecoveryResult | undefined> {
  const parsed = renewalReceiptMode.safeParse(mode);
  if (!parsed.success) return { kind: 'UNVERIFIED' };
  return recoverInsuranceReceipt(session, assetId, {
    operation: 'RENEWAL_RECOVERY',
    renewalPolicyId,
    ...(parsed.data !== 'UNIQUE' && { includePriceChoices: true }),
    ...receiptTarget(parsed.data),
  });
}

const renewalRecoveryMode = z.union([
  z.enum(['REVIEW', 'SAVED', 'REVIEW_WITH_CHOICES', 'SAVED_CHOICES', 'RECONCILE_WITH_CHOICES']),
  receiptChoiceMode,
]);
export type RenewalRecoveryMode = z.infer<typeof renewalRecoveryMode>;

export async function recoverReviewedInsuranceRenewal(
  session: WebSession,
  assetId: string,
  renewalPolicyId: string,
  reference: unknown,
  mode: RenewalRecoveryMode = 'REVIEW',
): Promise<InsuranceRecoveryResult> {
  const parsed = renewalRecoveryMode.safeParse(mode);
  if (!parsed.success) return { kind: 'UNVERIFIED' };
  return (
    (await recoverInsuranceReceipt(session, assetId, {
      operation: 'RENEWAL_REVIEW_RECOVERY',
      renewalPolicyId,
      reference,
      mode: parsed.data === 'SAVED' ? 'SAVED' : 'REVIEW',
      ...(parsed.data === 'REVIEW_WITH_CHOICES' && { includeChoices: true }),
      ...(parsed.data === 'SAVED_CHOICES' && { includeChoices: true, savedOnly: true }),
      ...(parsed.data === 'RECONCILE_WITH_CHOICES' && {
        includeChoices: true,
        reconcileUnresolved: true,
      }),
      ...(typeof parsed.data === 'object' && { choice: parsed.data.choice }),
    })) ?? { kind: 'DENIED' }
  );
}

export async function recoverInsuranceNewSale(
  session: WebSession,
  assetId: string,
  recoveryKey: string,
  mode: SaleReceiptMode = 'PRICE_CHOICES',
  quoteDay?: string,
): Promise<InsuranceRecoveryResult | undefined> {
  const parsed = saleReceiptMode.safeParse(mode);
  const day = saleQuoteDay.optional().safeParse(quoteDay);
  if (!parsed.success || !day.success || (day.data && typeof parsed.data !== 'string'))
    return { kind: 'UNVERIFIED' };
  return recoverInsuranceReceipt(session, assetId, {
    operation: 'NEW_SALE_RECOVERY',
    recoveryKey,
    ...(day.data && { quoteDay: day.data }),
    ...receiptTarget(parsed.data),
  });
}

export async function recoverInsuranceSaleChoice(
  session: WebSession,
  assetId: string,
  recoveryKey: string,
  choice: unknown,
  reference: unknown,
): Promise<InsuranceRecoveryResult | undefined> {
  return recoverInsuranceReceipt(
    session,
    assetId,
    reference === null
      ? { operation: 'NEW_SALE_RECOVERY', recoveryKey, choice }
      : { operation: 'NEW_SALE_REVIEW_RECOVERY', recoveryKey, reference, mode: 'REVIEW', choice },
  );
}

export async function recoverReviewedInsuranceNewSale(
  session: WebSession,
  assetId: string,
  recoveryKey: string,
  reference: unknown,
  mode: 'REVIEW' | 'SAVED' | 'ATTEMPT' = 'REVIEW',
): Promise<InsuranceRecoveryResult> {
  if (mode !== 'REVIEW' && mode !== 'SAVED' && mode !== 'ATTEMPT') return { kind: 'UNVERIFIED' };
  return (
    (await recoverInsuranceReceipt(session, assetId, {
      operation: 'NEW_SALE_REVIEW_RECOVERY',
      recoveryKey,
      reference,
      mode,
    })) ?? { kind: 'DENIED' }
  );
}

const recoveryProofPurposes = {
  NEW_SALE_RECOVERY: 'rasta:insurance-new-sale-recovery:v1',
  NEW_SALE_REVIEW_RECOVERY: 'rasta:insurance-new-sale-review-recovery:v1',
  RENEWAL_RECOVERY: 'rasta:insurance-renewal-recovery:v1',
  RENEWAL_REVIEW_RECOVERY: 'rasta:insurance-renewal-review-recovery:v1',
} as const;

// The session slot pins an open sale form to its original scope. The optional
// quote day narrows lost-reference searches only. Only status uses the original key.
async function recoverInsuranceReceipt(
  session: WebSession,
  assetId: string,
  target:
    | {
        operation: 'RENEWAL_RECOVERY';
        renewalPolicyId: string;
        includePriceChoices?: true;
        savedOnly?: true;
        pendingAction?: 'INSPECT' | 'RECONCILE';
        choice?: unknown;
      }
    | {
        operation: 'RENEWAL_REVIEW_RECOVERY';
        renewalPolicyId: string;
        reference: unknown;
        mode: 'REVIEW' | 'SAVED';
        choice?: unknown;
        includeChoices?: true;
        savedOnly?: true;
        reconcileUnresolved?: true;
      }
    | {
        operation: 'NEW_SALE_RECOVERY';
        recoveryKey: string;
        quoteDay?: string;
        choice?: unknown;
        savedOnly?: true;
        pendingAction?: 'INSPECT' | 'RECONCILE';
      }
    | {
        operation: 'NEW_SALE_REVIEW_RECOVERY';
        recoveryKey: string;
        reference: unknown;
        mode: 'REVIEW' | 'SAVED' | 'ATTEMPT';
        choice?: unknown;
      },
): Promise<InsuranceRecoveryResult | undefined> {
  const organizationId = actingOrganizationId(session);
  const renewal = 'renewalPolicyId' in target;
  if (
    !organizationId ||
    !canReviewInsurance(session, assetId) ||
    !insuranceEnabled() ||
    (renewal
      ? !policyId.safeParse(target.renewalPolicyId).success
      : target.recoveryKey !== insuranceRecoveryKey(session, assetId, null))
  )
    return undefined;
  const renewalPolicyId = renewal ? target.renewalPolicyId : null;
  const priceChoices = target.operation === 'RENEWAL_RECOVERY' && target.includePriceChoices;
  const pendingAction = 'pendingAction' in target ? target.pendingAction : undefined;
  let review: z.infer<typeof recoverySelection> | undefined;
  if ('reference' in target) {
    const { reference } = target;
    if (typeof reference !== 'string' || !reference || reference.length > RECOVERY_MAX_LENGTH)
      return { kind: 'UNVERIFIED' };
    try {
      review = await openInsuranceReference(session, assetId, renewalPolicyId, reference);
    } catch (error) {
      return { kind: error instanceof joseErrors.JWTExpired ? 'EXPIRED' : 'UNVERIFIED' };
    }
    if (
      review.assetId !== assetId ||
      review.renewalPolicyId !== renewalPolicyId ||
      (renewal
        ? !review.source || !review.renewalTerms || review.newSaleTerms
        : review.source || review.renewalTerms || !review.newSaleTerms?.adapterBinding)
    )
      return { kind: 'UNVERIFIED' };
  }
  // A choice cannot be replayed as a different tab's signed review, or
  // silently downgraded to an automatic lookup when it fails validation.
  const choiceSchema = renewal ? renewalChoice : saleChoice;
  const choiceKey = (): Buffer =>
    renewal
      ? insuranceDigest(
          'renewal-choice',
          session,
          assetId,
          JSON.stringify([renewalPolicyId, review?.submissionId]),
        )
      : insuranceDigest('sale-choice', session, assetId, review?.submissionId ?? null);
  const pendingKey = (): Buffer =>
    insuranceDigest(
      renewal ? 'renewal-pending' : 'sale-pending',
      session,
      assetId,
      renewalPolicyId,
    );
  let selected:
    | {
        choice: string;
        exp: number;
        quoteDay?: string;
        source?: string;
        unresolved?: boolean;
        pending?: z.infer<typeof pendingSaleTerms>;
      }
    | undefined;
  if ('choice' in target) {
    const { choice } = target;
    if (
      typeof choice !== 'string' ||
      !choice ||
      choice.length > RECOVERY_MAX_LENGTH ||
      ('mode' in target && target.mode !== 'REVIEW')
    )
      return { kind: 'UNVERIFIED' };
    try {
      const key = pendingAction === 'RECONCILE' ? pendingKey() : choiceKey();
      const { payload } = await jwtDecrypt(choice, key, {
        keyManagementAlgorithms: [RECOVERY_HEADER.alg],
        contentEncryptionAlgorithms: [RECOVERY_HEADER.enc],
        requiredClaims: ['exp'],
      });
      selected = z
        .strictObject({
          choice: choiceSchema,
          exp: z.int().positive(),
          quoteDay:
            target.operation === 'NEW_SALE_RECOVERY'
              ? saleQuoteDay.optional()
              : z.never().optional(),
          source: priceChoices ? opaqueBinding : z.never().optional(),
          unresolved: pendingAction
            ? z.literal(true)
            : renewal || target.operation === 'NEW_SALE_RECOVERY'
              ? z.boolean().optional()
              : z.never().optional(),
          pending:
            pendingAction === 'RECONCILE'
              ? renewal
                ? pendingRenewalTerms
                : pendingSaleTerms
              : z.never().optional(),
        })
        .parse(payload);
    } catch (error) {
      return { kind: error instanceof joseErrors.JWTExpired ? 'EXPIRED' : 'UNVERIFIED' };
    }
  }
  if (pendingAction && !selected) return { kind: 'UNVERIFIED' };
  // Follow-up reads inherit the day exclusively from the authenticated choice.
  const quoteDay =
    target.operation === 'NEW_SALE_RECOVERY'
      ? selected
        ? selected.quoteDay
        : target.quoteDay
      : undefined;
  const dayScope = quoteDay ? [quoteDay] : [];
  // Only an authenticated choice may carry the saved-only scope into a selection.
  const savedOnly =
    !pendingAction &&
    (('savedOnly' in target && target.savedOnly === true) || selected?.unresolved !== undefined);
  // Neither the policy read nor the owner lookup may extend either lifetime.
  const expired = (): boolean =>
    (review !== undefined && Date.now() >= review.exp * MILLISECONDS_PER_SECOND) ||
    (selected !== undefined && Date.now() >= selected.exp * MILLISECONDS_PER_SECOND);
  const fresh = await freshReviewContext(session, assetId, renewalPolicyId, 'RECEIPT');
  if (expired()) return { kind: 'EXPIRED' };
  if ((review || priceChoices || savedOnly || pendingAction) && !fresh) return { kind: 'DENIED' };
  if (fresh?.kind !== 'OK' || (renewal && !fresh.renewal)) return { kind: 'UNAVAILABLE' };
  const expectedStart = quoteDay
    ? new Date(`${quoteDay}T00:00:00.000Z`).setUTCHours(24, 0, 0, 0)
    : fresh.renewal
      ? renewalStart(fresh.renewal.validTo)
      : undefined;
  // Eligibility can roll over between listing and selection. Policy identity,
  // dates and monetary terms must still match the owner's original list.
  const source =
    priceChoices && fresh.renewal
      ? renewalSourceDigest(session, assetId, fresh.renewal)
      : undefined;
  if (selected && selected.source !== source) return { kind: 'TERMS_CHANGED' };
  const terms = review?.renewalTerms ?? review?.newSaleTerms;
  if (review && terms && !matchesReview(session, review, terms, fresh.renewal))
    return { kind: 'TERMS_CHANGED' };
  if (target.operation === 'NEW_SALE_REVIEW_RECOVERY' && target.mode === 'ATTEMPT') {
    // Identical terms cannot identify a purchase. Use only the original
    // authenticated key for status, with no quote, scan or dispatch fallback.
    if (!review?.newSaleTerms?.adapterBinding) return { kind: 'UNVERIFIED' };
    const {
      sample,
      submissionId,
      newSaleTerms: { window, offer, adapterBinding, coverageOverlap },
    } = review;
    const reviewed = { sample, window, offer };
    const result = await writeThroughGateway(session, {
      path: `/v1/assets/${encodeURIComponent(assetId)}/insurance-simulations`,
      body: {
        operation: 'NEW_SALE_STATUS',
        receipt: 'BOUND_V1',
        selection: {
          kind: 'REVIEWED',
          ...reviewed,
          adapterBinding,
          ...(coverageOverlap && { coverageOverlap }),
        },
      },
      submissionId,
      unresolvedOn422: true,
      schema: simulationReceipt,
      mapping: { paths: {} },
    });
    if (expired()) return { kind: 'EXPIRED' };
    if (result.kind === 'FORBIDDEN' || result.kind === 'NOT_FOUND') return { kind: 'DENIED' };
    if (result.kind !== 'CREATED') return { kind: 'UNAVAILABLE' };
    if (result.data.status === 'UNVERIFIED') return { kind: 'UNVERIFIED' };
    if (
      !matchesSimulationProof(session, organizationId, assetId, submissionId, result.data, {
        ...reviewed,
        coverageOverlap,
        adapterBinding,
      })
    )
      return { kind: 'UNAVAILABLE' };
    return verifiedReceipt(session, assetId, undefined, reviewed);
  }
  // Match the asset service's tenant-scoped key digest. The original submission
  // key stays inside the authenticated reference and is never replayed here.
  const attemptReference =
    'mode' in target && target.mode === 'SAVED' && review
      ? createHash('sha256')
          .update(JSON.stringify({ key: review.submissionId, organizationId }))
          .digest('hex')
      : undefined;
  const submissionId = randomUUID();
  const result = await writeThroughGateway(session, {
    path: `/v1/assets/${encodeURIComponent(assetId)}/insurance-simulations`,
    body: {
      operation: target.operation,
      ...(quoteDay && { quoteDay }),
      ...(savedOnly && { savedOnly: true }),
      ...((target.operation === 'NEW_SALE_RECOVERY' || priceChoices) && {
        includePriceChoices: true,
      }),
      ...('includeChoices' in target && target.includeChoices && { includeChoices: true }),
      ...('reconcileUnresolved' in target &&
        target.reconcileUnresolved && {
          reconcileUnresolved: true,
        }),
      ...(selected && !pendingAction && { choice: selected.choice }),
      ...(selected &&
        pendingAction && {
          pendingReview: { action: pendingAction, choice: selected.choice, ...selected.pending },
        }),
      ...(renewal && { renewalPolicyId }),
      receipt: 'BOUND_V1',
      ...(review &&
        terms && {
          review: {
            ...(attemptReference && { attemptReference }),
            ...(review.renewalTerms && { ownershipBinding: review.renewalTerms.ownershipBinding }),
            selection: {
              kind: 'REVIEWED',
              sample: review.sample,
              window: terms.window,
              offer: terms.offer,
              ...(review.newSaleTerms && { adapterBinding: review.newSaleTerms.adapterBinding }),
              ...(review.newSaleTerms?.coverageOverlap && { coverageOverlap: true }),
            },
          },
        }),
    },
    submissionId,
    unresolvedOn422: true,
    schema: recoveredReceipt,
    mapping: { paths: {} },
  });
  if (expired()) return { kind: 'EXPIRED' };
  if (
    (review || priceChoices || savedOnly || pendingAction) &&
    (result.kind === 'FORBIDDEN' || result.kind === 'NOT_FOUND')
  )
    return { kind: 'DENIED' };
  if (result.kind !== 'CREATED') return { kind: 'UNAVAILABLE' };
  if (result.data.status === 'UNVERIFIED') return { kind: 'UNVERIFIED' };
  if (pendingAction === 'INSPECT' || result.data.status === 'PENDING_REVIEW') {
    if (
      result.data.status !== 'PENDING_REVIEW' ||
      pendingAction !== 'INSPECT' ||
      !selected ||
      (!renewal && result.data.renewalWindowClosed) ||
      (renewal &&
        (!source || !fresh.renewal || result.data.selection.coverageOverlap !== undefined))
    )
      return { kind: 'UNAVAILABLE' };
    const { selection, ownershipBinding, reviewProof, renewalWindowClosed } = result.data;
    const { sample, window, offer } = selection;
    if (expectedStart !== undefined && Date.parse(window.validFrom) !== expectedStart)
      return { kind: 'UNAVAILABLE' };
    const proof = createHmac('sha256', session.accessToken)
      .update(
        JSON.stringify([
          renewal
            ? 'rasta:insurance-renewal-pending-review:v1'
            : 'rasta:insurance-new-sale-pending-review:v1',
          organizationId,
          session.subject,
          assetId,
          ...(renewal ? [renewalPolicyId] : []),
          submissionId,
          ...dayScope,
          selected.choice,
          ownershipBinding,
          sample,
          window.coverage,
          window.validFrom,
          window.validTo,
          offer.currency,
          offer.premiumMinor,
          offer.deductibleMinor,
          ...(!renewal ? [selection.coverageOverlap === true] : []),
          ...(renewalWindowClosed ? [true] : []),
        ]),
      )
      .digest('base64url');
    if (!timingSafeEqual(Buffer.from(proof), Buffer.from(reviewProof)))
      return { kind: 'UNAVAILABLE' };
    // An inspection may cross the policy boundary in transit. Keep the signed
    // terms visible without issuing a reference that could authorize a lookup.
    if (renewalWindowClosed || (fresh.renewal && !canPreviewRenewal(fresh.renewal, new Date())))
      return expired()
        ? { kind: 'EXPIRED' }
        : { kind: 'PENDING_REVIEW', renewalWindowClosed: true, sample, window, offer };
    // The owner must see these exact terms before a lookup. This reference
    // cannot authorize dispatch, open a saved receipt or extend the list's life.
    const reference = await new EncryptJWT({
      choice: selected.choice,
      ...(quoteDay && { quoteDay }),
      ...(source && { source }),
      unresolved: true,
      pending: { selection, ownershipBinding },
    })
      .setProtectedHeader(RECOVERY_HEADER)
      .setExpirationTime(selected.exp)
      .encrypt(pendingKey());
    return expired()
      ? { kind: 'EXPIRED' }
      : {
          kind: 'PENDING_REVIEW',
          sample,
          window,
          offer,
          reference,
          ...(selection.coverageOverlap && { coverageOverlap: true }),
        };
  }
  if (
    (((priceChoices || savedOnly) && !selected) ||
      ('reconcileUnresolved' in target && target.reconcileUnresolved)) &&
    result.data.status !== 'CHOICES'
  )
    return { kind: 'UNAVAILABLE' };
  if (result.data.status === 'CHOICES') {
    if (
      selected ||
      attemptReference ||
      (renewal &&
        !priceChoices &&
        (!('includeChoices' in target && target.includeChoices) || !review?.renewalTerms))
    )
      return { kind: 'UNAVAILABLE' };
    const { choices, choicesProof, unresolved } = result.data;
    if (savedOnly !== (unresolved !== undefined)) return { kind: 'UNAVAILABLE' };
    if (!choices.every((choice) => choiceSchema.safeParse(choice).success))
      return { kind: 'UNAVAILABLE' };
    const proof = createHmac('sha256', session.accessToken)
      .update(
        JSON.stringify([
          renewal ? 'rasta:insurance-renewal-choices:v1' : 'rasta:insurance-new-sale-choices:v1',
          target.operation,
          organizationId,
          session.subject,
          assetId,
          ...(renewal ? [renewalPolicyId] : []),
          ...(review?.renewalTerms ? [review.renewalTerms.ownershipBinding] : []),
          submissionId,
          ...dayScope,
          ...(review && terms
            ? [
                review.sample,
                terms.window.coverage,
                terms.window.validFrom,
                terms.window.validTo,
                terms.offer.currency,
                terms.offer.premiumMinor,
                terms.offer.deductibleMinor,
                ...(review.newSaleTerms
                  ? [
                      review.newSaleTerms.adapterBinding,
                      review.newSaleTerms.coverageOverlap === true,
                    ]
                  : []),
              ]
            : []),
          ...(unresolved !== undefined ? [unresolved] : []),
          choices,
        ]),
      )
      .digest('base64url');
    if (!timingSafeEqual(Buffer.from(proof), Buffer.from(choicesProof)))
      return { kind: 'UNAVAILABLE' };
    const key = choiceKey();
    const expiry =
      Math.floor(Date.now() / MILLISECONDS_PER_SECOND) + webServerEnv().WEB_SESSION_MAX_AGE_SECONDS;
    const sealed = await Promise.all(
      choices.map((choice) =>
        new EncryptJWT({
          choice,
          ...(quoteDay && { quoteDay }),
          ...(source && { source }),
          ...(unresolved !== undefined && { unresolved }),
        })
          .setProtectedHeader(RECOVERY_HEADER)
          .setExpirationTime(Math.min(review?.exp ?? expiry, expiry))
          .encrypt(key),
      ),
    );
    return expired()
      ? { kind: 'EXPIRED' }
      : { kind: 'CHOICES', choices: sealed, ...(unresolved !== undefined && { unresolved }) };
  }
  // Only bound sales carry adapter evidence. Verify it in the receipt tuple
  // without retrying the legacy tuple if verification fails.
  const { saleAdapterProof } = result.data;
  if (!renewal && selected && !saleAdapterProof) return { kind: 'UNAVAILABLE' };
  if (renewal && saleAdapterProof !== undefined) return { kind: 'UNAVAILABLE' };
  if (review?.newSaleTerms) {
    const expectedAdapter = createHmac('sha256', session.accessToken)
      .update(
        JSON.stringify([
          'rasta:insurance-new-sale-adapter:v1',
          submissionId,
          result.data.reference,
          review.newSaleTerms.adapterBinding,
        ]),
      )
      .digest('base64url');
    if (
      !saleAdapterProof ||
      !timingSafeEqual(Buffer.from(expectedAdapter), Buffer.from(saleAdapterProof))
    )
      return { kind: 'UNAVAILABLE' };
  }
  const { sample, window, offer } = result.data.selection;
  if (
    review &&
    (sample !== review.sample ||
      !matchesReview(
        session,
        review,
        review.newSaleTerms
          ? { ...review.newSaleTerms, window, offer }
          : { window, offer, ownershipBinding: result.data.ownershipBinding },
        fresh.renewal,
      ))
  )
    return { kind: 'UNVERIFIED' };
  if (expectedStart !== undefined && Date.parse(window.validFrom) !== expectedStart)
    return { kind: 'UNAVAILABLE' };
  const expected = createHmac('sha256', session.accessToken)
    .update(
      JSON.stringify([
        recoveryProofPurposes[target.operation],
        organizationId,
        session.subject,
        assetId,
        ...(renewal ? [renewalPolicyId] : []),
        submissionId,
        ...dayScope,
        result.data.reference,
        result.data.ownershipBinding,
        sample,
        window.coverage,
        window.validFrom,
        window.validTo,
        offer.currency,
        offer.premiumMinor,
        offer.deductibleMinor,
        ...(saleAdapterProof ? [saleAdapterProof] : []),
        ...(review?.newSaleTerms ? [review.newSaleTerms.coverageOverlap === true] : []),
        ...(!renewal && selected?.pending
          ? [selected.pending.selection.coverageOverlap === true]
          : []),
        ...(attemptReference ? [attemptReference] : []),
        ...(pendingAction ? [pendingAction] : []),
        ...(selected ? [selected.choice] : []),
      ]),
    )
    .digest('base64url');
  if (!timingSafeEqual(Buffer.from(expected), Buffer.from(result.data.receiptProof)))
    return { kind: 'UNAVAILABLE' };
  if (selected?.pending) {
    const original = selected.pending;
    if (
      original.selection.sample !== sample ||
      original.ownershipBinding !== result.data.ownershipBinding ||
      termsDigest(
        {
          window: original.selection.window,
          offer: original.selection.offer,
          ownershipBinding: original.ownershipBinding,
        },
        sample,
        fresh.renewal,
      ) !==
        termsDigest(
          { window, offer, ownershipBinding: result.data.ownershipBinding },
          sample,
          fresh.renewal,
        )
    )
      return { kind: 'TERMS_CHANGED' };
  }
  return {
    ...verifiedReceipt(session, assetId, fresh.renewal, { sample, window, offer }),
    ...(selected?.unresolved && !pendingAction && { unresolved: true }),
  };
}

async function changedSaleComparison(
  session: WebSession,
  selection: z.infer<typeof reviewSelection>,
  quotes: ReadResult<InsuranceQuoteResponse> | undefined,
): Promise<ReviewFailure> {
  // A repeated snapshot or a failed read must not revive a refused selection.
  if (quotes?.kind !== 'OK' || matchesReview(session, selection, quotes.data))
    return { kind: 'UNAVAILABLE' };
  const replacement = comparisonForReview(
    await presentInsuranceQuotes(session, selection.assetId, quotes),
  );
  return replacement ? { kind: 'CHANGED', replacement } : { kind: 'UNAVAILABLE' };
}

async function comparisonAfterRenewalRepricing(
  session: WebSession,
  selection: z.infer<typeof simulationSelection>,
): Promise<ReviewFailure | undefined> {
  const { assetId, renewalPolicyId, source, sample, original } = selection;
  if (!renewalPolicyId || !source || !original) return { kind: 'UNAVAILABLE' };
  const fresh = await freshReviewContext(session, assetId, renewalPolicyId);
  if (!fresh) return undefined;
  if (fresh.kind !== 'OK' || !fresh.renewal) return { kind: 'UNAVAILABLE' };
  const { renewal } = fresh;
  const quotes = await readInsuranceQuotes(session, assetId, renewal);
  if (!quotes || quotes.kind === 'FORBIDDEN' || quotes.kind === 'NOT_FOUND') return undefined;
  // The refusal contains no prices. Replacing just the amounts with those
  // signed at review must reproduce the same policy, ownership and window.
  if (
    quotes.kind !== 'OK' ||
    !quotes.data.ownershipBinding ||
    quotes.data.offers[sample].status !== 'AVAILABLE' ||
    !matchesReview(session, selection, quotes.data, renewal, original) ||
    matchesReview(session, selection, quotes.data, renewal)
  )
    return { kind: 'UNAVAILABLE' };
  const replacement = comparisonForReview(
    await presentInsuranceQuotes(session, assetId, quotes, renewal),
    renewal,
  );
  return replacement?.tokens[sample] ? { kind: 'CHANGED', replacement } : { kind: 'UNAVAILABLE' };
}

export async function confirmInsuranceSimulation(
  session: WebSession,
  assetId: string,
  renewalPolicyId: string | null,
  token: unknown,
  reviewAction?: 'CONFIRM' | 'NEW_SALE_STATUS' | 'PENDING_SALE_STATUS' | 'RENEWAL_STATUS',
): Promise<InsuranceSimulationResult | undefined> {
  if (typeof token !== 'string' || !canReviewInsurance(session, assetId) || !insuranceEnabled())
    return undefined;
  // A standalone confirmation may submit the reviewed terms. Only an explicit
  // review action can start another comparison when those terms are unavailable.
  const pendingSale = reviewAction === 'PENDING_SALE_STATUS';
  const operation = pendingSale ? 'NEW_SALE_STATUS' : (reviewAction ?? 'CONFIRM');
  const status = renewalPolicyId === null ? 'NEW_SALE_STATUS' : 'RENEWAL_STATUS';
  if (operation !== 'CONFIRM' && operation !== status) return undefined;
  const signed = verifyPayload(session, SIMULATION_PURPOSE, token, confirmationSelection);
  let selection: z.infer<typeof simulationSelection> | null = signed;
  // Only status checks may open a reference, never a dispatch.
  const reference = signed ? signed.renewalReference : token;
  let restored: RestoredTerms | undefined;
  if (operation === status && reference && reference.length <= RECOVERY_MAX_LENGTH) {
    try {
      const recovery = await openInsuranceReference(session, assetId, renewalPolicyId, reference);
      if (
        signed &&
        (recovery.submissionId !== signed.submissionId ||
          recovery.terms !== signed.terms ||
          recovery.source !== signed.source ||
          recovery.sample !== signed.sample ||
          recovery.assetId !== signed.assetId ||
          recovery.renewalPolicyId !== signed.renewalPolicyId)
      )
        return undefined;
      selection = recovery;
      if (operation === 'RENEWAL_STATUS') {
        if (recovery.newSaleTerms) return undefined;
        restored = recovery.renewalTerms;
      } else {
        if (recovery.renewalTerms) return undefined;
        restored = recovery.newSaleTerms;
      }
    } catch {
      return undefined;
    }
  }
  const organizationId = actingOrganizationId(session);
  if (
    !selection ||
    selection.assetId !== assetId ||
    selection.renewalPolicyId !== renewalPolicyId ||
    organizationId === null
  )
    return undefined;

  const retry = { kind: 'RETRY' as const, confirmation: token };
  // Only an interrupted pre-dispatch confirmation may offer another confirmation.
  const readFailure =
    operation === 'CONFIRM' ? { ...retry, retryConfirmation: true as const } : retry;
  const fresh = await freshReviewContext(
    session,
    assetId,
    renewalPolicyId,
    operation === 'RENEWAL_STATUS' && restored ? 'RECEIPT' : 'REVIEW',
  );
  if (fresh?.kind === 'READ_FAILED') return readFailure;
  if (!fresh || fresh.kind !== 'OK') return fresh;
  const { renewal } = fresh;
  let data: InsuranceQuoteResponse | RestoredTerms;
  if (restored) {
    // Status follows the original dispatch even while the policy is eligible.
    // The asset service checks the live ownership episode and the attempt hash.
    data = restored;
  } else {
    // Confirmations and digest-only lookups still require a matching live quote.
    const quotes = await readInsuranceQuotes(session, assetId, renewal);
    if (!quotes || quotes.kind === 'FORBIDDEN' || quotes.kind === 'NOT_FOUND') return undefined;
    // The policy can become ineligible between the list and the quote. A refused
    // quote ends this review before dispatch, so do not offer to confirm it again.
    if (
      renewal &&
      operation === 'CONFIRM' &&
      quotes.kind === 'UNAVAILABLE' &&
      quotes.status === HTTP_UNPROCESSABLE_ENTITY
    )
      return { kind: 'UNAVAILABLE' };
    if (quotes.kind !== 'OK') return readFailure;
    // Reuse the scoped read that ruled out dispatch of the selected sale. The new
    // tokens authorize review only, even when just one alternative remains.
    if (
      reviewAction === 'CONFIRM' &&
      !renewal &&
      needsSaleReselection(quotes.data, selection.sample)
    )
      return changedSaleComparison(session, selection, quotes);
    data = quotes.data;
  }
  const { sample, submissionId } = selection;
  const offer = 'offers' in data ? data.offers[sample] : data.offer;
  const ownershipBinding = 'ownershipBinding' in data ? data.ownershipBinding : undefined;
  const adapterBinding = selectedAdapter(data, sample);
  // Older unbound confirmations may still look up an existing attempt.
  if (operation === 'CONFIRM' && !renewal && !adapterBinding) return { kind: 'CHANGED' };
  if (
    offer.status !== 'AVAILABLE' ||
    (renewal && !ownershipBinding) ||
    !matchesReview(session, selection, data, renewal)
  ) {
    // A changed quote cannot establish the outcome of an earlier dispatch.
    return operation === 'CONFIRM' && 'offers' in data
      ? changedQuote(session, data, selection, renewal)
      : { kind: 'STATUS_TERMS_CHANGED', confirmation: token };
  }

  // A reviewed individual offer and a paired comparison require separate
  // confirmations. Status lookups still follow the original bound submission.
  if (
    operation === 'CONFIRM' &&
    !renewal &&
    (!('offers' in data) || selection.saleView !== saleView(data))
  )
    return { kind: 'CHANGED' };

  const reviewed = { sample, window: data.window, offer };
  const coverageOverlap = !renewal && 'coverageOverlap' in data && data.coverageOverlap;
  // Only a pending lookup with an encrypted, bound snapshot can request a
  // refusal. Legacy lookups and receipt history retain their original contract.
  const includeRefusal = pendingSale && !signed && !!restored && !!adapterBinding;
  const result = await writeThroughGateway(session, {
    path: `/v1/assets/${encodeURIComponent(assetId)}/insurance-simulations`,
    body: {
      selection: {
        kind: 'REVIEWED',
        ...reviewed,
        ...(coverageOverlap && { coverageOverlap }),
        ...(adapterBinding && { adapterBinding }),
      },
      receipt: 'BOUND_V1',
      ...(operation === 'NEW_SALE_STATUS' && { operation }),
      ...(includeRefusal && { includeRefusal }),
      ...(renewal && {
        operation: operation === 'CONFIRM' ? 'RENEWAL_SIMULATION' : operation,
        renewalPolicyId: renewal.id,
        ownershipBinding,
      }),
    },
    submissionId,
    // Only the explicit consent action can consume the owner's pre-claim signal.
    // A lookup can be refused even after a renewal receipt was saved.
    unresolvedOn422:
      !!renewal && (operation === 'CONFIRM' ? reviewAction !== 'CONFIRM' : !!restored),
    schema: simulationStatus,
    mapping: {
      paths: { 'selection.offer': 'renewalOffer' },
      byDetailCode: { RENEWAL_REPRICED_BEFORE_CLAIM: REPRICED_RENEWAL },
      messages: {
        [STALE_SALE_OFFER]: STALE_SALE_REFUSAL,
        [WITHHELD_SALE_RECEIPT]: SALE_RECEIPT_RETRY,
      },
    },
  });
  switch (result.kind) {
    case 'CREATED': {
      if (result.data.status === 'UNVERIFIED') return { kind: 'UNVERIFIED', confirmation: token };
      // Match the asset API's BOUND_V1 tuple. Only the rechecked terms cross
      // the server action boundary, never the proof or provider reference.
      if (
        !matchesSimulationProof(
          session,
          organizationId,
          assetId,
          submissionId,
          result.data,
          { ...reviewed, coverageOverlap, adapterBinding },
          renewal,
          ownershipBinding,
        )
      )
        return retry;
      if (result.data.status === 'PRE_DISPATCH_REFUSED') {
        if (!includeRefusal || renewal) return retry;
        // Keep the pending lookup until a fresh, scoped read succeeds.
        const quotes = await readInsuranceQuotes(session, assetId);
        if (!quotes || quotes.kind === 'FORBIDDEN' || quotes.kind === 'NOT_FOUND') return undefined;
        if (quotes.kind !== 'OK' || !quotes.data.saleBindings) return retry;
        const next = await changedSaleComparison(session, selection, quotes);
        return next.kind === 'CHANGED' && next.replacement
          ? { kind: 'PRE_DISPATCH_REFUSED', previousTerms: reviewed, replacement: next.replacement }
          : retry;
      }
      return verifiedReceipt(session, assetId, renewal, reviewed);
    }
    case 'FORBIDDEN':
    case 'NOT_FOUND':
      return undefined;
    case 'INVALID':
      // Only a proven refusal of this confirmation permits a new selection.
      // A failed lookup alone says nothing about an earlier dispatch.
      if (renewal && reviewAction === 'CONFIRM') {
        return result.message === null && result.fieldErrors.renewalOffer === REPRICED_RENEWAL
          ? comparisonAfterRenewalRepricing(session, selection)
          : retry;
      }
      if (operation === 'CONFIRM' && !renewal) {
        if (result.message === SALE_RECEIPT_RETRY) return retry;
        if (reviewAction === 'CONFIRM' && result.message === STALE_SALE_REFUSAL)
          return changedSaleComparison(
            session,
            selection,
            await readInsuranceQuotes(session, assetId),
          );
      }
      return { kind: 'UNAVAILABLE' };
    case 'UNAVAILABLE':
      return result.replayWindowClosed ? { kind: 'UNAVAILABLE' } : retry;
    case 'IN_PROGRESS':
    case 'UNKNOWN_OUTCOME':
      return retry;
  }
}

type CheckedPolicy = InsurancePolicySummary & { documentLink?: unknown };

// Never pass an evidence envelope to the client. A bad or unrelated confirmation
// is unavailable for that row, without hiding the rest of the policy history.
function scopedPolicies(
  organizationId: string,
  assetId: string,
): z.ZodType<InsurancePolicySummary[]> {
  const scope = z.object({
    id: z.string(),
    organizationId: z.literal(organizationId).optional(),
    assetId: z.literal(assetId).optional(),
    issuance: z.unknown().optional(),
  });
  return policyListSchema.and(
    z.array(
      scope.transform(({ id, issuance }): Pick<InsurancePolicySummary, 'issuance'> => {
        if (issuance === undefined) return {};
        const { data } = policyIssuance.safeParse(issuance);
        return {
          issuance:
            data && data.assetId === assetId && data.policyId === id ? data.status : 'UNAVAILABLE',
        };
      }),
    ),
  );
}

// The display list tolerates older responses without amounts. A comparison
// must distinguish omitted fields from an explicitly empty amount.
function policyCheckSchema(organizationId: string, assetId: string): z.ZodType<CheckedPolicy[]> {
  return scopedPolicies(organizationId, assetId).and(
    z.array(
      z.object({
        id: policyId,
        premiumMinor: z.string().nullable(),
        insuredValueMinor: z.string().nullable(),
        // Validate separately against the fresh challenge and the matching row.
        documentLink: z.unknown().optional(),
      }),
    ),
  );
}

function readPolicyList<T extends InsurancePolicySummary>(
  session: WebSession,
  assetId: string,
  schema: z.ZodType<T[]>,
  query?: URLSearchParams,
): Promise<ReadResult<T[]>> {
  return readFromGateway(
    session,
    `/v1/assets/${encodeURIComponent(assetId)}/insurance-policies${query ? '?' + query.toString() : ''}`,
    schema,
  );
}

export type ReceiptPolicies = {
  kind: 'POLICIES';
  historyHref: string;
  canResume?: true;
  policies: Array<
    Pick<
      InsurancePolicySummary,
      'insurerName' | 'policyNumber' | 'status' | 'verificationRefresh'
    > & {
      href: string;
      issuance: PolicyIssuanceStatus;
      comparison?: string;
      period: { kind: 'EXACT' } | ({ kind: 'FORM_DATES' } & z.infer<typeof policyCoveragePeriod>);
    }
  >;
};

// The date-only record form saves Tehran midnight. Quote windows use UTC
// midnight. Reproduce the form conversion for discovery only, never for a
// coverage check or an assertion that the two intervals are identical.
function policyFormMidnight(instant: string): number | undefined {
  const midnight = localDateToIso(localDateFromIso(instant));
  return midnight ? Date.parse(midnight) : undefined;
}

// A history anchor identifies a row across visits. A receipt link must also
// preserve which terms were displayed and which renewal source was checked.
// Only keyed digests travel in the link, never amounts or beneficiary details.
const receiptBinding = z.strictObject({
  identity: opaqueBinding,
  terms: opaqueBinding,
});
const receiptWindow = z.strictObject({ exact: opaqueBinding, form: opaqueBinding.optional() });
const receiptSelection = receiptBinding.extend({
  source: receiptBinding.optional(),
  uniqueWindow: receiptWindow.optional(),
});

function receiptPeriodDigest(
  session: WebSession,
  assetId: string,
  coverage: string,
  start: number,
  end: number,
): string {
  return insuranceDigest(
    'receipt-window',
    session,
    assetId,
    JSON.stringify([coverage, start, end]),
  ).toString('base64url');
}

// Count the same candidates at discovery and on every return. A missing or
// revoked issuance must not make a second current-owner record disappear.
function receiptMatches(
  session: WebSession,
  assetId: string,
  policies: InsurancePolicySummary[],
  sourceId: string | null,
  window: z.infer<typeof receiptWindow>,
): { row: InsurancePolicySummary; exact: boolean }[] {
  return policies.flatMap((row) => {
    if (
      !row.verification ||
      row.id === sourceId ||
      !hasPolicyIdentity(row) ||
      !policyId.safeParse(row.id).success ||
      !policyCoveragePeriod.safeParse({ validFrom: row.validFrom, validTo: row.validTo }).success
    )
      return [];
    const period = receiptPeriodDigest(
      session,
      assetId,
      row.coverage,
      Date.parse(row.validFrom),
      Date.parse(row.validTo),
    );
    const exact = period === window.exact;
    return exact || period === window.form ? [{ row, exact }] : [];
  });
}

function receiptPolicyIdentity(
  session: WebSession,
  assetId: string,
  policy: InsurancePolicySummary,
): string {
  return insuranceDigest(
    'receipt-policy',
    session,
    assetId,
    JSON.stringify([policy.id, ...POLICY_COMPARISON_FIELDS.map((field) => policy[field])]),
  ).toString('base64url');
}

// A retry must neither echo unverified URL data nor silently turn a failed
// receipt selection into an unrestricted history selection.
export function receiptSelectionHint(session: WebSession, raw: unknown): string | undefined {
  if (raw === undefined) return;
  return typeof raw === 'string' &&
    verifyPayload(session, RECEIPT_SELECTION_PURPOSE, raw, receiptSelection)
    ? raw
    : 'invalid';
}

async function readReceiptMatches(
  session: WebSession,
  assetId: string,
  renewalPolicyId: string | null,
  token: string,
  purpose: 'discovery' | 'recovery',
): Promise<
  | {
      sourceBinding: z.infer<typeof receiptBinding> | undefined;
      window: z.infer<typeof receiptWindow>;
      matches: ReturnType<typeof receiptMatches>;
    }
  | undefined
> {
  const organizationId = actingOrganizationId(session);
  if (
    !organizationId ||
    !insuranceEnabled() ||
    !canReviewInsurance(session, assetId) ||
    (renewalPolicyId !== null && !policyId.safeParse(renewalPolicyId).success)
  )
    return;
  const selection = verifyPayload(session, RECEIPT_POLICIES_PURPOSE, token, receiptPolicySelection);
  if (
    !selection ||
    selection.scope !== insuranceRecoveryKey(session, assetId, renewalPolicyId) ||
    (renewalPolicyId !== null) !== (selection.source !== undefined)
  )
    return;
  const result = await readPolicyList(
    session,
    assetId,
    purpose === 'recovery'
      ? policyCheckSchema(organizationId, assetId)
      : scopedPolicies(organizationId, assetId),
  );
  if (result.kind !== 'OK') return;
  const { coverage, validFrom, validTo } = selection.window;
  const start = Date.parse(validFrom);
  const end = Date.parse(validTo);
  const formStart = policyFormMidnight(validFrom);
  const formEnd = policyFormMidnight(validTo);
  let sourceBinding: z.infer<typeof receiptBinding> | undefined;
  if (renewalPolicyId !== null) {
    const source = uniquePolicy(result, renewalPolicyId);
    if (
      !source ||
      !canRecoverRenewal(source, new Date()) ||
      renewalStart(source.validTo) !== start ||
      selection.source !== renewalSourceDigest(session, assetId, source)
    )
      return;
    sourceBinding = {
      identity: receiptPolicyIdentity(session, assetId, source),
      terms: selection.source,
    };
  }
  const window = {
    exact: receiptPeriodDigest(session, assetId, coverage, start, end),
    form:
      formStart !== undefined && formEnd !== undefined
        ? receiptPeriodDigest(session, assetId, coverage, formStart, formEnd)
        : undefined,
  };
  const matches = receiptMatches(session, assetId, result.data, renewalPolicyId, window);
  return { sourceBinding, window, matches };
}

// The service has no simulation-to-policy relation. Discover independent
// records without inferring issuance from a date or price.
export async function fetchReceiptPolicies(
  session: WebSession,
  assetId: string,
  renewalPolicyId: string | null,
  token: string,
): Promise<ReceiptPolicies | undefined> {
  const found = await readReceiptMatches(session, assetId, renewalPolicyId, token, 'discovery');
  if (!found) return;
  const { sourceBinding, window, matches } = found;
  // Force a fresh page read even if the buyer is already on this history fragment.
  const path = `/assets/${encodeURIComponent(assetId)}`;
  const policyRetry = randomUUID();
  const canSelect = canReadPolicyIssuance(session, assetId);
  const canResume = canSelect && matches.length === 1;
  return {
    kind: 'POLICIES',
    historyHref: pageHref(session, `${path}#policies`, { policyRetry }),
    ...(canResume && { canResume }),
    policies: matches.map(({ row, exact }) => {
      const anchor = policyHistoryAnchor(session, assetId, row.id);
      const policyEvidence = canSelect
        ? signPayload(
            session,
            RECEIPT_SELECTION_PURPOSE,
            {
              identity: receiptPolicyIdentity(session, assetId, row),
              terms: renewalSourceDigest(session, assetId, row),
              source: sourceBinding,
              uniqueWindow: canResume ? window : undefined,
            },
            webServerEnv().WEB_SESSION_MAX_AGE_SECONDS,
          )
        : undefined;
      return {
        insurerName: row.insurerName,
        policyNumber: row.policyNumber,
        status: row.status,
        issuance: row.issuance ?? 'UNAVAILABLE',
        ...(row.verification?.scope ? { comparison: comparisonMessage(row.verification) } : {}),
        verificationRefresh: verificationRefresh(session, assetId, row, 'receipt'),
        period: exact
          ? { kind: 'EXACT' }
          : { kind: 'FORM_DATES', validFrom: row.validFrom, validTo: row.validTo },
        href: pageHref(session, `${path}#${anchor}`, {
          policyRetry,
          policyFocus: anchor,
          policyEvidence,
        }),
      };
    }),
  };
}

const VERIFICATION_PURPOSE = 'insurance-fixture-status';
const verificationSelection = z.object({
  assetId: assetIdSchema,
  policyId,
  snapshot: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  view: z.string().uuid(),
});

function verificationFacts(
  session: WebSession,
  assetId: string,
  row: InsurancePolicySummary,
): string {
  // The owned asset API can match this exact row before consulting either adapter.
  // Keep the original rial strings, including the distinction between null and zero.
  return JSON.stringify([
    'rasta:insurance-policy:v1',
    actingOrganizationId(session),
    assetId,
    row.id,
    row.status,
    ...POLICY_COMPARISON_FIELDS.map((field) => row[field]),
    row.premiumMinor,
    row.insuredValueMinor,
  ]);
}

function verificationSnapshot(
  session: WebSession,
  assetId: string,
  row: InsurancePolicySummary,
): string {
  return createHmac('sha256', session.accessToken)
    .update(verificationFacts(session, assetId, row))
    .digest('base64url');
}

// Keep the receipt binding stable across access-token rotation within this login.
// The actual verification challenge always uses the current access token.
function receiptSnapshot(
  session: WebSession,
  assetId: string,
  row: InsurancePolicySummary,
): string {
  return insuranceDigest(
    'verification',
    session,
    assetId,
    verificationFacts(session, assetId, row),
  ).toString('base64url');
}

// Both history and receipt discovery sign the exact current-owner row they display.
function verificationRefresh(
  session: WebSession,
  assetId: string,
  row: InsurancePolicySummary,
  view: 'history' | 'receipt',
): NonNullable<InsurancePolicySummary['verificationRefresh']> {
  const snapshot = verificationSnapshot(session, assetId, row);
  return {
    assetId,
    policyId: row.id,
    csrfToken: session.csrfToken,
    // Match receipt views without reusing their distinct signed action tokens.
    ...(view === 'receipt' ? { receiptSnapshot: receiptSnapshot(session, assetId, row) } : {}),
    token: signPayload(
      session,
      VERIFICATION_PURPOSE,
      {
        assetId,
        policyId: row.id,
        snapshot,
        view: randomUUID(),
      },
      webServerEnv().WEB_SESSION_MAX_AGE_SECONDS,
    ),
  };
}

const receiptVerificationTarget = z.strictObject({ policyId, receiptSnapshot: opaqueBinding });
export type ReceiptVerificationTarget = z.infer<typeof receiptVerificationTarget>;

// An expired check grants no authority. Re-open only the same current-owner row
// in the signed receipt's exact interval and leave the verdict to a separate read.
export async function recoverReceiptPolicyVerification(
  session: WebSession,
  assetId: string,
  renewalPolicyId: string | null,
  token: string,
  target: ReceiptVerificationTarget,
): Promise<NonNullable<InsurancePolicySummary['verificationRefresh']> | undefined> {
  const parsed = receiptVerificationTarget.safeParse(target);
  if (!parsed.success || parsed.data.policyId === renewalPolicyId) return;
  const found = await readReceiptMatches(session, assetId, renewalPolicyId, token, 'recovery');
  const match = found?.matches.find(({ exact, row }) => exact && row.id === parsed.data.policyId);
  if (!match || receiptSnapshot(session, assetId, match.row) !== parsed.data.receiptSnapshot)
    return;
  return verificationRefresh(session, assetId, match.row, 'receipt');
}

const verificationTarget = z.strictObject({ policyId, token: z.string() });
export type VerificationTarget = z.infer<typeof verificationTarget>;
type VerificationCheck = {
  policyId: string;
  verification: NonNullable<InsurancePolicySummary['verification']>;
  issuance?: PolicyIssuanceStatus;
};

// Authenticate the whole request before the one ownership-checked list read.
// Afterwards a changed or no-longer-comparable row cannot speak for its siblings.
export async function refreshPolicyVerifications(
  session: WebSession,
  assetId: string,
  targets: readonly VerificationTarget[],
): Promise<VerificationCheck[] | undefined> {
  const organizationId = actingOrganizationId(session);
  if (!insuranceEnabled() || !organizationId || !canReviewInsurance(session, assetId)) return;
  if (!Array.isArray(targets) || !targets.length || targets.length > MAX_VERIFICATION_SELECTIONS)
    return;
  const snapshots = new Map<string, string>();
  for (const target of targets) {
    const parsed = verificationTarget.safeParse(target);
    if (!parsed.success) return;
    const { policyId: id, token } = parsed.data;
    const selection = verifyPayload(session, VERIFICATION_PURPOSE, token, verificationSelection);
    if (
      !selection ||
      selection.assetId !== assetId ||
      selection.policyId !== id ||
      snapshots.has(id)
    )
      return;
    snapshots.set(id, selection.snapshot);
  }
  // Like documentCheck, challenge each digest afresh. No policy ID, stable
  // snapshot, signed action token or policy terms belong in the request URL.
  const checkId = randomUUID();
  const verificationChecks = Array.from(snapshots.values(), (snapshot) =>
    createHmac('sha256', session.accessToken)
      .update(JSON.stringify(['rasta:insurance-verification:v1', checkId, snapshot]))
      .digest('base64url'),
  ).join('.');
  const list = await readPolicyList(
    session,
    assetId,
    policyCheckSchema(organizationId, assetId),
    new URLSearchParams({ checkId, verificationChecks }),
  );
  if (list.kind !== 'OK') return;
  const checks: VerificationCheck[] = [];
  for (const row of list.data) {
    const snapshot = snapshots.get(row.id);
    if (snapshot && row.verification && verificationSnapshot(session, assetId, row) === snapshot)
      checks.push({
        policyId: row.id,
        verification: row.verification,
        ...(row.issuance ? { issuance: row.issuance } : {}),
      });
  }
  return checks;
}

export async function fetchInsurancePolicies(
  session: WebSession,
  assetId: string,
): Promise<ReadResult<InsurancePolicySummary[]> | undefined> {
  if (!insuranceEnabled()) return undefined;
  const organizationId = actingOrganizationId(session);
  const result = await readPolicyList(
    session,
    assetId,
    scopedPolicies(organizationId ?? '', assetId),
  );
  if (result.kind !== 'OK') return result;
  const canReview = canReviewInsurance(session, assetId);
  const now = new Date();
  return {
    ...result,
    data: result.data.map(({ issuance, ...row }) => ({
      ...row,
      historyAnchor: policyHistoryAnchor(session, assetId, row.id),
      ...(canReview &&
      organizationId &&
      row.verification &&
      (row.verification.result === 'UNAVAILABLE' ||
        row.verification.result === 'MISMATCH' ||
        issuance) &&
      policyId.safeParse(row.id).success
        ? {
            ...(issuance ? { issuance } : {}),
            verificationRefresh: verificationRefresh(session, assetId, row, 'history'),
          }
        : {}),
      ...(canReview && canRecoverRenewal(row, now)
        ? { renewalRecoveryKey: insuranceRecoveryKey(session, assetId, row.id) }
        : {}),
    })),
  };
}

/** A server-only selection. Never attach the beneficiary's evidence to a policy summary. */
export type PolicyIssuanceSelection = {
  assetId: string;
  policyId: string;
  historyAnchor: string;
} & (
  | { kind: 'CONFIRMED'; evidence: OfflineIssuanceEvidence }
  | { kind: 'UNAVAILABLE'; retryable?: true }
  | { kind: 'DENIED' | 'REPRICED' | 'STALE_LINK' | 'AMBIGUOUS' }
);

function policyIssuanceOwner(
  session: WebSession,
  assetId: string,
): { organizationId: string; userId: string } | undefined {
  const organizationId = actingOrganizationId(session);
  const person = tokenPerson(session.accessToken);
  if (
    !organizationId ||
    !person?.platformUser ||
    !person.actorId ||
    !insuranceEnabled() ||
    !moduleEnabled('rewards') ||
    !canReviewInsurance(session, assetId) ||
    sessionWriteRoles(session)?.includes('AUDITOR')
  )
    return;
  return { organizationId, userId: person.actorId };
}

export function canReadPolicyIssuance(session: WebSession, assetId: string): boolean {
  return policyIssuanceOwner(session, assetId) !== undefined;
}

export async function fetchPolicyIssuance(
  session: WebSession,
  assetId: string,
  policies: ReadResult<InsurancePolicySummary[]>,
  policyFocus: string,
  receiptHint?: unknown,
): Promise<PolicyIssuanceSelection | undefined> {
  const owner = policyIssuanceOwner(session, assetId);
  if (!owner || policies.kind !== 'OK') return;

  // A fragment selects a history row. Only a fresh, signed, current-owner
  // snapshot of that exact row can be used to query the private endpoint.
  const matches = policies.data.filter((row) => row.historyAnchor === policyFocus);
  const [policy] = matches;
  if (
    !policy ||
    matches.length !== 1 ||
    uniquePolicy(policies, policy.id) !== policy ||
    !hasPolicyIdentity(policy) ||
    !policy.verification ||
    policyHistoryAnchor(session, assetId, policy.id) !== policyFocus
  )
    return;

  const target = { assetId, policyId: policy.id, historyAnchor: policyFocus };
  const unavailable = { ...target, kind: 'UNAVAILABLE' } as const;
  let expectedKind: 'NEW_SALE' | 'RENEWAL' | undefined;
  if (receiptHint !== undefined) {
    const receipt = verifyPayload(
      session,
      RECEIPT_SELECTION_PURPOSE,
      receiptHint,
      receiptSelection,
    );
    if (!receipt) return { ...target, kind: 'STALE_LINK' };
    if (receipt.identity !== receiptPolicyIdentity(session, assetId, policy)) return unavailable;
    const binding = receipt.source;
    let sourceId: string | null = null;
    if (binding) {
      const sources = policies.data.filter(
        (row) =>
          row.id !== policy.id &&
          row.verification &&
          receiptPolicyIdentity(session, assetId, row) === binding.identity,
      );
      const [source] = sources;
      if (!source || sources.length !== 1 || !canRecoverRenewal(source, new Date()))
        return unavailable;
      if (renewalSourceDigest(session, assetId, source) !== binding.terms)
        return { ...target, kind: 'REPRICED' };
      sourceId = source.id;
    }
    if (receipt.terms !== renewalSourceDigest(session, assetId, policy))
      return { ...target, kind: 'REPRICED' };
    if (receipt.uniqueWindow) {
      const candidates = receiptMatches(
        session,
        assetId,
        policies.data,
        sourceId,
        receipt.uniqueWindow,
      );
      if (candidates.length > 1) return { ...target, kind: 'AMBIGUOUS' };
      if (candidates[0]?.row !== policy) return unavailable;
    }
    expectedKind = receipt.source ? 'RENEWAL' : 'NEW_SALE';
  }

  // An interrupted receipt check can be resumed by reloading the history.
  // It cannot supply the history signature or substitute for offline evidence.
  const interrupted = expectedKind ? ({ ...unavailable, retryable: true } as const) : unavailable;
  if (policy.issuance !== 'ISSUED' && policy.issuance !== 'REVOKED')
    return expectedKind ? interrupted : undefined;
  const refresh = policy.verificationRefresh;
  if (
    !refresh ||
    refresh.assetId !== assetId ||
    refresh.policyId !== policy.id ||
    refresh.csrfToken !== session.csrfToken ||
    refresh.receiptSnapshot !== undefined
  )
    return;
  const selection = verifyPayload(
    session,
    VERIFICATION_PURPOSE,
    refresh.token,
    verificationSelection,
  );
  if (
    !selection ||
    selection.assetId !== assetId ||
    selection.policyId !== policy.id ||
    selection.snapshot !== verificationSnapshot(session, assetId, policy)
  )
    return;

  const checkId = randomUUID();
  const issuanceCheck = createHmac('sha256', session.accessToken)
    .update(JSON.stringify(['rasta:insurance-issuance:v1', checkId, selection.snapshot]))
    .digest('base64url');
  const query = new URLSearchParams({ checkId, issuanceCheck });
  const reply = await readFromGateway(
    session,
    `/v1/assets/${encodeURIComponent(assetId)}/insurance-policies/issuance?${query}`,
    z.union([
      z.strictObject({ source: z.literal('OFFLINE'), status: z.literal('UNAVAILABLE') }),
      z.strictObject({
        source: z.literal('OFFLINE'),
        checkId: z.literal(checkId),
        assetId: z.literal(assetId),
        policyId: z.literal(policy.id),
        issuance: insuranceIssuanceEvidenceSchema,
      }),
    ]),
  );
  if (reply.kind === 'FORBIDDEN') return { ...target, kind: 'DENIED' };
  if (reply.kind === 'UNAVAILABLE') return interrupted;
  if (reply.kind !== 'OK') return unavailable;
  if (!('issuance' in reply.data)) return interrupted;
  const { issuance } = reply.data;
  const effective = Date.parse(issuance.revokedAt ?? issuance.issuedAt);
  if (
    issuance.organizationId !== owner.organizationId ||
    issuance.beneficiaryUserId !== owner.userId ||
    (expectedKind !== undefined && issuance.kind !== expectedKind) ||
    issuance.status !== policy.issuance ||
    !(Date.parse(issuance.issuedAt) <= effective && effective <= Date.now())
  )
    return unavailable;
  return { ...target, kind: 'CONFIRMED', evidence: { source: 'OFFLINE', issuance } };
}

export function fetchInspections(
  session: WebSession,
  assetId: string,
): Promise<ReadResult<InspectionSummary[]>> {
  return readFromGateway(
    session,
    `/v1/assets/${encodeURIComponent(assetId)}/inspections`,
    z.array(inspectionSchema),
  );
}

/**
 * Where a record's validity stands at `now`: not begun, open, or closed.
 *
 * `now` is the clock of the server that draws the page — passed in, so a test
 * pins it and a client component, whose clock is the visitor's, never has one.
 * The window is half-open, `[from, to)`, the way the service reads it (a policy
 * whose `validTo` is not after now is expired); an instant that cannot be read
 * is `EXPIRED`, never `CURRENT`: a record whose dates are unknown must not look
 * valid.
 */
export function validityWindowOf(from: string, to: string, now: Date): ValidityWindow {
  const start = Date.parse(from);
  const end = Date.parse(to);
  const at = now.getTime();
  if (Number.isNaN(start) || Number.isNaN(end) || Number.isNaN(at)) return 'EXPIRED';
  if (at >= end) return 'EXPIRED';
  if (at < start) return 'FUTURE';
  return 'CURRENT';
}

// ---------------------------------------------------------------------------
// What a person types
// ---------------------------------------------------------------------------

export const fa = (value: number): string => toPersianDigits(String(value));

export const UNSUPPORTED_CHARACTERS = formMessage(
  'نویسهٔ غیرمجاز دارد؛ حروف فارسی و لاتین، رقم و علائم معمول مجازند',
);
export const BIDI_CONTROL_MESSAGE = formMessage('این فیلد نویسهٔ جهت‌دهی نامرئی نمی‌پذیرد');
export const DATE_MESSAGE = formMessage('تاریخ معتبر نیست');

/** The service's `displayText(min, max)`: name-like text in its character set. */
export const displayText = (label: string, min: number, max: number) =>
  z
    .string()
    .transform((raw) => normalizePersianText(raw))
    .pipe(
      z
        .string()
        .min(1, formMessage(`${label} را وارد کنید`))
        .min(min, formMessage(`${label} دست‌کم ${fa(min)} نویسه باشد`))
        .max(max, formMessage(`${label} حداکثر ${fa(max)} نویسه است`))
        .regex(ASSET_DISPLAY_TEXT, UNSUPPORTED_CHARACTERS),
    );

/** An optional `displayText`: blank is left out of the body. */
const optionalDisplayText = (label: string, min: number, max: number) =>
  z
    .string()
    .transform((raw) => normalizePersianText(raw))
    .pipe(
      z
        .string()
        .max(max, formMessage(`${label} حداکثر ${fa(max)} نویسه است`))
        .refine(
          (value) => value === '' || value.length >= min,
          formMessage(`${label} دست‌کم ${fa(min)} نویسه باشد`),
        )
        .refine((value) => value === '' || ASSET_DISPLAY_TEXT.test(value), UNSUPPORTED_CHARACTERS),
    )
    .transform((value) => (value === '' ? undefined : value));

/**
 * A number printed on a document — a policy number, a certificate number:
 * trimmed text of `min` to `max` characters, **as typed**. The service folds
 * digit and letter variants itself before it measures and stores a policy
 * number, so the portal sends what was typed; it does refuse the invisible
 * direction-control characters, which would let a value read as another number
 * than the one typed.
 */
const documentNumber = (label: string, min: number, max: number) =>
  z
    .string()
    .trim()
    .min(1, formMessage(`${label} را وارد کنید`))
    .min(min, formMessage(`${label} دست‌کم ${fa(min)} نویسه باشد`))
    .max(max, formMessage(`${label} حداکثر ${fa(max)} نویسه است`))
    .refine((value) => !BIDI_CONTROL.test(value), BIDI_CONTROL_MESSAGE);

/** A calendar day, as the Tehran-midnight instant the service takes. */
export const requiredDate = (label: string) =>
  z.string().transform((raw, ctx): string => {
    if (raw.trim() === '') {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: formMessage(`${label} را وارد کنید`) });
      return z.NEVER;
    }
    const iso = localDateToIso(raw);
    if (iso === null) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: DATE_MESSAGE });
      return z.NEVER;
    }
    return iso;
  });

/** An optional amount in rials: blank is left out; otherwise the minor-unit string the service reads. */
const optionalRials = (label: string) =>
  z.string().transform((raw, ctx): string | undefined => {
    const text = raw.trim();
    if (text === '') return undefined;
    let minor: bigint;
    try {
      minor = parseMoneyInput(text, IRR);
    } catch (cause) {
      if (cause instanceof MoneyInputError) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: moneyInputMessage(cause.failure, IRR),
        });
        return z.NEVER;
      }
      throw cause;
    }
    if (minor < 0n) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: formMessage(`${label} نمی‌تواند منفی باشد`),
      });
      return z.NEVER;
    }
    if (minor > BigInt(MAX_AMOUNT_MINOR)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: formMessage(`${label} بیش از حد بزرگ است`),
      });
      return z.NEVER;
    }
    return minor.toString();
  });

/**
 * The lengths the service bounds each text by (`createPolicySchema`,
 * `createInspectionSchema`, `dto.ts`) — pinned by the contract spec, which reads
 * them out of the service's source.
 */
export const RECORD_BOUNDS = {
  policyNumber: { min: 3, max: 64 },
  insurerName: { min: 2, max: 200 },
  certificateNo: { min: 3, max: 64 },
  centerName: { min: 2, max: 200 },
  notes: { max: 1000 },
} as const;

export const END_NOT_AFTER_START_MESSAGE = formMessage('تاریخ پایان باید پس از تاریخ شروع باشد');

export type RecordPolicyField = BasePolicyField | 'documentId';
export type RecordPolicyFormValues = BasePolicyValues & { documentId?: string };
export type PolicyDocumentOption = Pick<AssetDocumentSummary, 'documentId' | 'title'>;

const policyDocumentReference = referenceId().min(1).max(64);
const invalidPolicyDocument = 'سند بیمه‌نامه را از اسناد موجود همین دارایی انتخاب کنید.';

function validDocumentId(id: string): boolean {
  const parsed = policyDocumentReference.safeParse(id);
  return parsed.success && parsed.data === id && !BIDI_CONTROL.test(id);
}

/** Only the document id identifies a file. The dossier row id identifies its link. */
function uniqueAssetDocuments(documents: readonly AssetDocumentSummary[]): AssetDocumentSummary[] {
  const counts = new Map<string, number>();
  for (const { documentId } of documents) counts.set(documentId, (counts.get(documentId) ?? 0) + 1);
  return documents.filter(
    ({ documentId }) => counts.get(documentId) === 1 && validDocumentId(documentId),
  );
}

export function policyDocumentOptions(
  documents: readonly AssetDocumentSummary[],
): PolicyDocumentOption[] {
  return uniqueAssetDocuments(documents)
    .filter(({ kind }) => kind === 'INSURANCE_POLICY')
    .map(({ documentId, title }) => ({ documentId, title }));
}

export function recordPolicyFormValues(form: FormData): RecordPolicyFormValues {
  const fields = readFields(form, RECORD_POLICY_FIELDS);
  const ids = form.getAll('documentId');
  const [id] = ids;
  if (!ids.length || (ids.length === 1 && id === '')) return fields;
  // Fail validation on duplicate, non-text or malformed input without reflecting it.
  return {
    ...fields,
    documentId: ids.length === 1 && typeof id === 'string' && validDocumentId(id) ? id : '',
  };
}

export function recordInspectionFormValues(form: FormData): RecordInspectionFormValues {
  return readFields(form, RECORD_INSPECTION_FIELDS);
}

export const recordPolicyFormSchema = z
  .object({
    documentId: z
      .string()
      .refine(
        validDocumentId,
        formMessage('سند بیمه‌نامه را از اسناد موجود همین دارایی انتخاب کنید.'),
      )
      .optional(),
    policyNumber: documentNumber(
      'شمارهٔ بیمه‌نامه',
      RECORD_BOUNDS.policyNumber.min,
      RECORD_BOUNDS.policyNumber.max,
    ),
    insurerName: displayText(
      'نام شرکت بیمه',
      RECORD_BOUNDS.insurerName.min,
      RECORD_BOUNDS.insurerName.max,
    ),
    coverage: z.enum(POLICY_COVERAGES, {
      error: formMessage('نوع پوشش را از فهرست انتخاب کنید'),
    }),
    premium: optionalRials('حق بیمه'),
    insuredValue: optionalRials('سرمایهٔ بیمه'),
    validFrom: requiredDate('تاریخ شروع'),
    validTo: requiredDate('تاریخ پایان'),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (Date.parse(value.validTo) <= Date.parse(value.validFrom)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['validTo'],
        message: END_NOT_AFTER_START_MESSAGE,
      });
    }
  })
  // The service's names: the amounts are minor units and say so.
  .transform(({ premium, insuredValue, ...rest }) => ({
    ...rest,
    ...(premium !== undefined ? { premiumMinor: premium } : {}),
    ...(insuredValue !== undefined ? { insuredValueMinor: insuredValue } : {}),
  }));

/** What asset-service accepts on `POST /v1/assets/{id}/insurance-policies`. */
export type RecordPolicyBody = z.output<typeof recordPolicyFormSchema>;

export const recordInspectionFormSchema = z
  .object({
    certificateNo: documentNumber(
      'شمارهٔ گواهی',
      RECORD_BOUNDS.certificateNo.min,
      RECORD_BOUNDS.certificateNo.max,
    ),
    centerName: optionalDisplayText(
      'نام مرکز معاینه',
      RECORD_BOUNDS.centerName.min,
      RECORD_BOUNDS.centerName.max,
    ),
    inspectedAt: requiredDate('تاریخ معاینه'),
    validTo: requiredDate('تاریخ پایان اعتبار'),
    result: z.enum(INSPECTION_RESULTS, {
      error: formMessage('نتیجهٔ معاینه را از فهرست انتخاب کنید'),
    }),
    // The service's `plainText()`: the person's own words, as typed, less the
    // invisible direction controls.
    notes: z
      .string()
      .transform((raw) => raw.trim())
      .pipe(
        z
          .string()
          .max(
            RECORD_BOUNDS.notes.max,
            formMessage(`یادداشت حداکثر ${fa(RECORD_BOUNDS.notes.max)} نویسه است`),
          )
          .refine((value) => !BIDI_CONTROL.test(value), BIDI_CONTROL_MESSAGE),
      )
      .transform((value) => (value === '' ? undefined : value)),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (Date.parse(value.validTo) <= Date.parse(value.inspectedAt)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['validTo'],
        message: formMessage('تاریخ پایان اعتبار باید پس از تاریخ معاینه باشد'),
      });
    }
  })
  // A blank optional is absent, not `undefined`: the body is what the service reads.
  .transform(({ centerName, notes, ...rest }) => ({
    ...rest,
    ...(centerName !== undefined ? { centerName } : {}),
    ...(notes !== undefined ? { notes } : {}),
  }));

/** What asset-service accepts on `POST /v1/assets/{id}/inspections`. */
export type RecordInspectionBody = z.output<typeof recordInspectionFormSchema>;

export type ParsedRecordForm<B, F extends string> =
  | { readonly ok: true; readonly body: B }
  | { readonly ok: false; readonly fieldErrors: Partial<Record<F, string>> };

export const CLAIM_FIELDS = [
  'selection',
  'incidentAt',
  'description',
  'claimNumber',
  'claimedAmountMinor',
] as const;
export type ClaimField = (typeof CLAIM_FIELDS)[number] | 'claimDocument';
export type ClaimFormValues = Record<(typeof CLAIM_FIELDS)[number] | 'baseline', string> & {
  claimDocument?: string;
};

export function recordClaimFormValues(form: FormData): ClaimFormValues {
  const fields = readFields(form, ['baseline', ...CLAIM_FIELDS]);
  // Browser multipart text and a hidden retry field can use different newlines.
  const draft = {
    ...fields,
    description: fields.description.replace(/\r\n?/g, '\n'),
  };
  const documents = form.getAll('claimDocument');
  // Only an absent field or one blank means no attachment. Reject duplicates without echoing them.
  if (documents.length > 1) return { ...draft, claimDocument: '' };
  const [document] = documents;
  if (document === undefined || document === '') return draft;
  return { ...draft, claimDocument: claimDocumentSelection.safeParse(document).data ?? '' };
}

export const claimFiling = z.object({
  selection: z.string().regex(/^policy-[\w-]{43}$/, formMessage('بیمه‌نامه را انتخاب کنید.')),
  claimDocument: claimDocumentSelection.optional(),
  incidentAt: z
    .string()
    .regex(
      /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/,
      formMessage('تاریخ و ساعت حادثه را وارد کنید.'),
    )
    .transform((raw, ctx) => {
      const iso = localDateTimeToIso(raw);
      if (iso) return iso;
      ctx.addIssue({
        code: 'custom',
        message: formMessage('تاریخ و ساعت حادثه معتبر نیست.'),
      });
      return z.NEVER;
    })
    .refine(
      (iso) => Date.parse(iso) <= Date.now(),
      formMessage('زمان حادثه نمی‌تواند در آینده باشد.'),
    ),
  description: documentNumber('شرح حادثه', CLAIM_DESCRIPTION_MIN, CLAIM_DESCRIPTION_MAX),
  claimNumber: z
    .string()
    .trim()
    .transform((value) => value || undefined)
    .pipe(documentNumber('شمارهٔ پرونده', 1, 64).optional()),
  claimedAmountMinor: optionalRials('مبلغ درخواستی'),
});
export const claimAttachment = z.object({ selection: claimDocumentToken });
export const claimDecisionAmount = z.object({
  approvedAmountMinor: optionalRials('مبلغ تأییدشده'),
});
type ClaimCommand =
  | (z.output<typeof claimFiling> & { claimAnchor: null; baseline: string })
  | (z.output<typeof claimAttachment> & {
      claimAnchor: string;
      filingFacts?: string;
      correctionAnchor?: string;
    });

export function parseClaimForm(
  values: ClaimFormValues,
  claimAnchor: string | null,
): ParsedRecordForm<ClaimCommand, ClaimField> {
  if (claimAnchor === null) {
    const parsed = legacyParse(claimFiling, values);
    if (parsed.success)
      return { ok: true, body: { ...parsed.data, claimAnchor, baseline: values.baseline } };
    return {
      ok: false,
      fieldErrors: firstIssuePerField(
        parsed.refusal,
        (value): value is ClaimField =>
          value === 'claimDocument' || (CLAIM_FIELDS as readonly string[]).includes(value),
      ),
    };
  }
  const parsed = legacyParse(claimAttachment, values);
  if (parsed.success) return { ok: true, body: { ...parsed.data, claimAnchor } };
  return {
    ok: false,
    fieldErrors: firstIssuePerField(
      parsed.refusal,
      (value): value is ClaimField => value === 'selection',
    ),
  };
}

export function parseRecordPolicyForm(
  values: RecordPolicyFormValues,
): ParsedRecordForm<RecordPolicyBody, RecordPolicyField> {
  const parsed = legacyParse(recordPolicyFormSchema, values);
  if (parsed.success) return { ok: true, body: parsed.data };
  return {
    ok: false,
    fieldErrors: firstIssuePerField(
      parsed.refusal,
      (value): value is RecordPolicyField =>
        value === 'documentId' || (RECORD_POLICY_FIELDS as readonly string[]).includes(value),
    ),
  };
}

export function parseRecordInspectionForm(
  values: RecordInspectionFormValues,
): ParsedRecordForm<RecordInspectionBody, RecordInspectionField> {
  const parsed = legacyParse(recordInspectionFormSchema, values);
  if (parsed.success) return { ok: true, body: parsed.data };
  return {
    ok: false,
    fieldErrors: firstIssuePerField(parsed.refusal, (value): value is RecordInspectionField =>
      (RECORD_INSPECTION_FIELDS as readonly string[]).includes(value),
    ),
  };
}

// ---------------------------------------------------------------------------
// What the service says, in Persian
// ---------------------------------------------------------------------------

/**
 * Said when the service answers `409 IDEMPOTENCY_KEY_REUSED`: this very form was
 * already sent with other contents, so the first send may have been recorded.
 * Resending from the same form would be refused again, so the person is sent to
 * look at the list on a fresh page.
 */
export const RECORD_KEY_REUSED_MESSAGE =
  'این فرم پیش‌تر با اطلاعات دیگری فرستاده شده بود و ممکن است ثبت شده باشد. صفحه را تازه کنید، فهرست را ببینید و اگر لازم بود با فرم تازه دوباره ثبت کنید.';

export const POLICY_ALREADY_RECORDED_MESSAGE =
  'بیمه‌نامه‌ای با همین شماره و همین شرکت بیمه از پیش در سامانه ثبت شده است. شماره و نام شرکت را بررسی کنید.';

export const POLICY_EXPIRED_MESSAGE =
  'تاریخ پایان این بیمه‌نامه گذشته است و ثبت آن، دارایی را بیمه‌شده نشان می‌داد. بیمه‌نامهٔ جاری را ثبت کنید.';

const RECORD_MESSAGES: Readonly<Record<string, string>> = {
  'This Idempotency-Key was already used with a different request body': RECORD_KEY_REUSED_MESSAGE,
  'InsurancePolicy already exists': POLICY_ALREADY_RECORDED_MESSAGE,
  'This policy has already expired. Record the current policy instead.': POLICY_EXPIRED_MESSAGE,
};

/** What is said for a refusal whose sentence the portal does not know, by platform code. */
const RECORD_CODE_FALLBACKS: Readonly<Record<string, string>> = {
  IDEMPOTENCY_KEY_REUSED: RECORD_KEY_REUSED_MESSAGE,
  ALREADY_EXISTS: POLICY_ALREADY_RECORDED_MESSAGE,
};

function mappingOf<F extends string>(paths: Record<string, F>): FieldMapping<F> {
  return { paths, messages: RECORD_MESSAGES, byCode: RECORD_CODE_FALLBACKS };
}

export const RECORD_POLICY_FIELD_MAPPING = mappingOf<RecordPolicyField>({
  documentId: 'documentId',
  policyNumber: 'policyNumber',
  insurerName: 'insurerName',
  coverage: 'coverage',
  premiumMinor: 'premium',
  insuredValueMinor: 'insuredValue',
  validFrom: 'validFrom',
  validTo: 'validTo',
});

export const RECORD_INSPECTION_FIELD_MAPPING = mappingOf<RecordInspectionField>({
  certificateNo: 'certificateNo',
  centerName: 'centerName',
  inspectedAt: 'inspectedAt',
  validTo: 'validTo',
  result: 'result',
  notes: 'notes',
});

// ---------------------------------------------------------------------------
// Sending
// ---------------------------------------------------------------------------

export type WrittenRecord = { id: string };

export type ClaimReviewFailure =
  | { kind: 'REFUSED'; message: string; reason?: SessionRefusal }
  | { kind: 'INVALID'; message: string }
  | { kind: 'UNCONFIRMED'; correlationId: string };

type ReviewCommand =
  | { operation: 'review'; body: { notes?: string } }
  | {
      operation: 'decision';
      body: {
        decision: 'APPROVED' | 'REJECTED';
        approvedAmountMinor?: string;
        notes?: string;
      };
    };

const CLAIM_NOTE_LIMIT = 1000;
const DECISION_NOTE_MINIMUM = 3;
const REVIEW_STALE = 'وضعیت پرونده، مدارک یا دسترسی شما قابل تأیید نیست. پرونده را دوباره بخوانید.';
const ABOVE_CEILING = 'مبلغ تأییدشده از سقف مجاز نقش شما بیشتر است. تصمیم ثبت نشد.';
const reviewFields = [CSRF_FIELD, SUBMISSION_FIELD, BASELINE_FIELD, 'notes'];
const decisionFields = [...reviewFields, 'decision', 'approvedAmountMinor'];

function parseReviewCommand(
  status: ReviewTarget['status'],
  form: FormData,
): ReviewCommand | { message: string } {
  const fields = status === 'SUBMITTED' ? reviewFields : decisionFields;
  if (
    Array.from(form.keys()).some((key) => !fields.includes(key)) ||
    fields.some((key) => form.getAll(key).length !== 1 || typeof form.get(key) !== 'string')
  )
    return { message: 'فیلدهای فرم معتبر نیست. پرونده را دوباره بخوانید.' };

  const notes = String(form.get('notes')).replace(/\r\n?/g, '\n').trim();
  if (BIDI_CONTROL.test(notes)) return { message: BIDI_CONTROL_MESSAGE };
  if (notes.length > CLAIM_NOTE_LIMIT)
    return { message: `یادداشت حداکثر ${fa(CLAIM_NOTE_LIMIT)} نویسه است.` };
  const body = notes ? { notes } : {};
  if (status === 'SUBMITTED') return { operation: 'review', body };
  const decision = form.get('decision');
  if (decision !== 'APPROVED' && decision !== 'REJECTED')
    return { message: 'تأیید یا رد خسارت را انتخاب کنید.' };
  if ((decision === 'REJECTED' || notes) && notes.length < DECISION_NOTE_MINIMUM)
    return {
      message: 'یادداشت تصمیم باید دست‌کم ۳ نویسه داشته باشد. برای رد خسارت، دلیل را بنویسید.',
    };
  const raw = String(form.get('approvedAmountMinor'));
  if (decision === 'REJECTED' && raw.trim())
    return { message: 'برای رد خسارت، مبلغ تأییدشده را خالی بگذارید.' };
  const amount = legacyParse(claimDecisionAmount, { approvedAmountMinor: raw });
  if (!amount.success) {
    const errors = firstIssuePerField(amount.refusal, ['approvedAmountMinor'] as const);
    return { message: errors.approvedAmountMinor ?? 'مبلغ معتبر نیست.' };
  }
  const { approvedAmountMinor } = amount.data;
  return {
    operation: 'decision',
    body: {
      decision,
      ...body,
      ...(approvedAmountMinor === undefined ? {} : { approvedAmountMinor }),
    },
  };
}

function reviewReceipt(
  session: WebSession,
  organizationId: string,
  assetId: string,
  target: ReviewTarget,
  command: ReviewCommand,
) {
  const { facts } = target;
  const decision = command.operation === 'decision' ? command.body : null;
  return z.object({
    id: z.literal(target.id),
    assetId: z.literal(assetId),
    organizationId: z.literal(organizationId).optional(),
    policyId: z.literal(target.policyId),
    incidentAt: z.literal(target.incidentAt),
    submittedBy: z.literal(facts.submittedBy),
    createdAt: z.literal(facts.createdAt),
    updatedAt: claimInstant.refine((time) => Date.parse(time) >= Date.parse(facts.updatedAt)),
    claimNumber: z.literal(facts.claimNumber),
    description: z.literal(facts.description),
    claimedAmountMinor: z.literal(facts.claimedAmountMinor),
    status: z.literal(decision?.decision ?? 'UNDER_REVIEW'),
    approvedAmountMinor: z.literal(decision?.approvedAmountMinor ?? null),
    decisionNotes: z.literal(decision?.notes ?? null),
    decidedBy: z.literal(decision ? session.subject : null),
    decidedAt: decision ? claimInstant : z.null(),
    settledAt: z.null(),
    settlementReference: z.null(),
  });
}

const reviewHistoryEntry = z.object({
  status: claimStatus,
  actor: z.string().nullable(),
  notes: z.string().nullable(),
  occurredAt: claimInstant,
});

/** Reconcile only the transition already sent. The owner rotates its document
 * version with status and updatedAt. Rebuild the signed precondition with the
 * freshly scoped references, links and policy to detect any evidence change. */
async function confirmLostReview(
  session: WebSession,
  organizationId: string,
  assetId: string,
  target: ReviewTarget,
  command: ReviewCommand,
  receipt: ReturnType<typeof reviewReceipt>,
): Promise<boolean> {
  const dossier = await readClaimDossier(session, organizationId, assetId);
  if (dossier.kind !== 'OK' || dossier.data.asset.status === 'DECOMMISSIONED') return false;
  const matches = matchReviewDocuments(target.facts.documents, dossier.data.documents);
  if (!matches) return false;
  const policies = await fetchInsurancePolicies(session, assetId);
  if (policies?.kind !== 'OK') return false;
  const policy = policies.data.find(({ id }) => id === target.policyId);
  if (
    !policy ||
    policy.status === 'CANCELLED' ||
    new Set(policies.data.map(({ id }) => id)).size !== policies.data.length
  )
    return false;

  const { path, list } = await readClaimList(session, assetId, organizationId, 'review');
  if (list.kind !== 'OK') return false;
  // Accept a summary, but every supplied receipt field must agree with the detail.
  const listed = receipt.partial().safeParse(list.data.find(({ id }) => id === target.id));
  if (!listed.success) return false;
  const detail = await readFromGateway(
    session,
    `${path}/${encodeURIComponent(target.id)}`,
    receipt.extend({
      coveragePeriod: policyCoveragePeriod.refine(
        ({ validFrom, validTo }) =>
          Date.parse(validFrom) === Date.parse(policy.validFrom) &&
          Date.parse(validTo) === Date.parse(policy.validTo),
      ),
      documents: claimEvidenceSchema(organizationId, assetId, target.id),
      documentSetVersion: reviewFacts.shape.documentSetVersion,
      history: z.array(reviewHistoryEntry).optional(),
    }),
  );
  if (detail.kind !== 'OK') return false;
  const { updatedAt, decidedAt, status, documents, documentSetVersion, history } = detail.data;
  const previous = Date.parse(target.facts.updatedAt);
  if (
    (listed.data.updatedAt !== undefined && listed.data.updatedAt !== updatedAt) ||
    (listed.data.decidedAt !== undefined && listed.data.decidedAt !== decidedAt) ||
    Date.parse(updatedAt) <= previous ||
    (decidedAt &&
      (Date.parse(decidedAt) < previous || Date.parse(decidedAt) > Date.parse(updatedAt))) ||
    documentSetVersion === target.facts.documentSetVersion ||
    reviewVersion(session, assetId, target, policy, documents, matches.files) !== target.version
  )
    return false;

  // Only the history identifies who started a review. For a decision the
  // receipt already binds decidedBy and notes, and any history must agree.
  if (!history) return command.operation === 'decision';
  const last = history.at(-1);
  return (
    last?.status === status &&
    last.actor === session.subject &&
    last.notes === (command.body.notes ?? null) &&
    Date.parse(last.occurredAt) >= previous &&
    (!decidedAt || last.occurredAt === decidedAt) &&
    history
      .slice(0, -1)
      .every(
        (entry, index, prior) =>
          Date.parse(entry.occurredAt) <= Date.parse(last.occurredAt) &&
          ((index === 0 && entry.status === 'SUBMITTED') ||
            (index === prior.length - 1 &&
              command.operation === 'decision' &&
              entry.status === 'UNDER_REVIEW')),
      )
  );
}

/** Re-open the exact filing and attachments before the one allowed transition.
 * The owner checks authority, the approval ceiling and the atomic status guard.
 * Neither transition stores an idempotency key. Never replay a lost response. */
export async function reviewInsuranceClaim(
  session: WebSession,
  form: FormData,
): Promise<ClaimReviewFailure | { kind: 'UPDATED'; href: string }> {
  const refused = { kind: 'REFUSED', message: REVIEW_STALE } as const;
  const organizationId = actingOrganizationId(session);
  if (
    !insuranceEnabled() ||
    !organizationId ||
    sessionWriteRoles(session) === null ||
    !(form instanceof FormData) ||
    !verifyCsrf(session, form).ok
  )
    return refused;
  const submissionId = form.get(SUBMISSION_FIELD);
  if (!isBoundSubmissionId(submissionId, session)) return refused;
  const baseline = verifyPayload(
    session,
    CLAIM_REVIEW_PURPOSE,
    form.get(BASELINE_FIELD),
    reviewBaseline,
  );
  if (!baseline || submissionId !== baseline.submissionId) return refused;
  const { assetId, claimAnchor, status, version } = baseline;
  if (status === 'SUBMITTED' && !canReviewInsurance(session, assetId)) return refused;
  const command = parseReviewCommand(status, form);
  if ('message' in command) return { kind: 'INVALID', message: command.message };

  const root = `/v1/assets/${encodeURIComponent(assetId)}`;
  const dossier = await readClaimDossier(session, organizationId, assetId);
  if (dossier.kind !== 'OK' || dossier.data.asset.status === 'DECOMMISSIONED') return refused;
  const policies = await fetchInsurancePolicies(session, assetId);
  if (policies?.kind !== 'OK') return refused;
  const { target } = await readInsuranceClaims(
    session,
    assetId,
    policies.data,
    claimAnchor,
    dossier.data.documents,
    'submit',
  );
  const approving = command.operation === 'decision' && command.body.decision === 'APPROVED';
  if (
    !target ||
    target.status !== status ||
    target.version !== version ||
    (approving &&
      target.facts.documents.some(({ documentRemovedAt }) => documentRemovedAt !== null))
  )
    return refused;

  const receipt = reviewReceipt(session, organizationId, assetId, target, command);
  const result = await writeThroughGateway(session, {
    path: `${root}/insurance-claims/${encodeURIComponent(target.id)}/${command.operation}`,
    body: { ...command.body, documentSetVersion: target.facts.documentSetVersion },
    idempotency: 'NONE',
    // Keep a contradictory receipt distinct from a missing response.
    schema: receipt.transform(() => true).catch(false),
    mapping: {
      paths: {},
      messages: {
        'The approved amount is above the ceiling configured for the deciding roles; no higher approval authority is configured for this claim':
          ABOVE_CEILING,
      },
      byCode: { INVALID_STATE_TRANSITION: REVIEW_STALE, OPTIMISTIC_LOCK_FAILED: REVIEW_STALE },
      fallback: 'درخواست بررسی خسارت پذیرفته نشد. پرونده را دوباره بخوانید.',
    },
  });
  switch (result.kind) {
    case 'CREATED':
    case 'UNKNOWN_OUTCOME': {
      const confirmed =
        result.kind === 'CREATED'
          ? result.data
          : await confirmLostReview(session, organizationId, assetId, target, command, receipt);
      return confirmed
        ? { kind: 'UPDATED', href: refreshClaimHref(session, assetId, claimAnchor) }
        : { kind: 'UNCONFIRMED', correlationId: result.correlationId };
    }
    case 'IN_PROGRESS':
      return { kind: 'UNCONFIRMED', correlationId: result.correlationId };
    case 'INVALID':
      return result.message === ABOVE_CEILING
        ? { kind: 'INVALID', message: ABOVE_CEILING }
        : { kind: 'REFUSED', message: result.message ?? REVIEW_STALE };
    case 'FORBIDDEN':
      return {
        kind: 'REFUSED',
        message: 'اجازهٔ ثبت این تغییر را ندارید. دسترسی خود را بررسی کنید.',
      };
    case 'NOT_FOUND':
      return refused;
    case 'UNAVAILABLE':
      return {
        kind: 'REFUSED',
        message: 'ثبت تغییر در دسترس نیست. کمی بعد پرونده را دوباره بخوانید.',
      };
  }
}

type ClaimWrite = WriteResult<WrittenRecord & { attachmentReceipt?: string }, ClaimField>;

const CLAIM_ATTACHMENT_PURPOSE = 'insurance-filed-claim-attachment';
const attachmentReceipt = z.object({
  submissionId: z.string(),
  claimAnchor: claimBaselineSchema.shape.claimAnchor.unwrap(),
  correctionAnchor: claimAnchorSchema.optional(),
  selection: claimDocumentSelection,
  filingFacts: z.string().regex(/^[\w-]{43}$/),
});

function filingFacts(
  session: WebSession,
  assetId: string,
  claim: { id: string; policyId: string; incidentAt: string },
): string {
  return insuranceDigest(
    'claim-filing-facts',
    session,
    assetId,
    JSON.stringify([claim.id, claim.policyId, claim.incidentAt]),
  ).toString('base64url');
}

// Signed only after an exact filing acknowledgement. This continuation contains
// no incident text, amounts or record IDs and can never issue a filing command.
export async function attachFiledClaim(
  session: WebSession,
  assetId: string,
  submissionId: string,
  token: string,
): Promise<ClaimWrite | null> {
  const receipt = verifyPayload(session, CLAIM_ATTACHMENT_PURPOSE, token, attachmentReceipt);
  if (!receipt || receipt.submissionId !== submissionId) return null;
  const { claimAnchor, selection, filingFacts, correctionAnchor } = receipt;
  return recordInsuranceClaim(
    session,
    assetId,
    { claimAnchor, selection, filingFacts, ...(correctionAnchor && { correctionAnchor }) },
    submissionId,
  );
}

function claimReadFailure(read: Exclude<ReadResult<unknown>, { kind: 'OK' }>): ClaimWrite {
  if (read.kind === 'FORBIDDEN' || read.kind === 'NOT_FOUND')
    return { kind: read.kind, correlationId: randomUUID() };
  return {
    kind: 'INVALID',
    correlationId: read.correlationId,
    fieldErrors: {},
    message: 'بررسی پروندهٔ دارایی ممکن نشد. کمی بعد دوباره تلاش کنید.',
  };
}

/** Re-resolve every opaque choice against the authenticated owner's current records.
 * Only the claim endpoint can file. Retrying an attachment posts the same reference
 * to the selected claim, including when a previous response was lost. */
export async function recordInsuranceClaim(
  session: WebSession,
  assetId: string,
  command: ClaimCommand,
  submissionId: string,
): Promise<ClaimWrite> {
  const organizationId =
    insuranceEnabled() && canReviewInsurance(session, assetId)
      ? actingOrganizationId(session)
      : null;
  if (!organizationId) return { kind: 'FORBIDDEN', correlationId: randomUUID() };
  const root = `/v1/assets/${encodeURIComponent(assetId)}`;
  const missing = { kind: 'NOT_FOUND', correlationId: randomUUID() } as const;
  const baseline =
    command.claimAnchor === null
      ? openClaimBaseline(session, command.baseline, submissionId, null)
      : undefined;
  if (
    command.claimAnchor === null &&
    (baseline?.assetId !== assetId || (baseline.requiresDocument && !command.claimDocument))
  )
    return missing;
  const correctionAnchor =
    command.claimAnchor === null ? baseline?.correctionAnchor : command.correctionAnchor;
  const dossier = await readClaimDossier(session, organizationId, assetId);
  if (dossier.kind !== 'OK') return claimReadFailure(dossier);
  if (dossier.data.asset.status === 'DECOMMISSIONED') return missing;

  const selection =
    command.claimAnchor === null
      ? command.claimDocument
      : command.filingFacts
        ? command.selection
        : undefined;
  const choices = selection ? filingDocumentChoices(session, assetId, dossier.data.documents) : [];
  const history = correctionAnchor
    ? await readClaimList(session, assetId, organizationId)
    : undefined;
  const referenceIds = new Set<string>();
  let correction: readonly CorrectionDocument[] | undefined;
  if (history) {
    if (history.list.kind !== 'OK') return claimReadFailure(history.list);
    const source = history.list.data.find(
      ({ id }) => claimHistoryAnchor(session, assetId, id) === correctionAnchor,
    );
    if (source?.status !== 'REJECTED' || command.claimAnchor === correctionAnchor) return missing;
    const references = await readCorrectionDocuments(
      session,
      organizationId,
      assetId,
      source,
      choices,
    );
    if (references.kind !== 'OK') return claimReadFailure(references);
    correction = references.data.options;
    // A reused document must have a distinct attachment on the new claim,
    // even when the owner omits the parent claim ID from its response.
    for (const id of references.data.referenceIds) referenceIds.add(id);
  }
  const documents = selection ? resolveFilingDocuments(choices, selection, correction) : null;
  if (selection !== undefined && !documents) return missing;

  if (command.claimAnchor === null) {
    const policies = await readPolicyList(
      session,
      assetId,
      scopedPolicies(organizationId, assetId),
    );
    if (policies.kind !== 'OK') return claimReadFailure(policies);
    const policy = policies.data.find(
      ({ id }) => policyHistoryAnchor(session, assetId, id) === command.selection,
    );
    if (!policy || !policyId.safeParse(policy.id).success || policy.status === 'CANCELLED')
      return missing;
    const { incidentAt, description, claimNumber, claimedAmountMinor } = command;
    const body = {
      policyId: policy.id,
      description,
      incidentAt,
      ...(claimNumber === undefined ? {} : { claimNumber }),
      ...(claimedAmountMinor === undefined ? {} : { claimedAmountMinor }),
    };
    const filed = await writeThroughGateway(session, {
      path: `${root}/insurance-claims`,
      body,
      submissionId,
      // The service replays the original submission. Only a fresh GET can tell
      // the person what has since happened to this claim.
      schema: z
        .object({
          id: seedIdSchema(ID_PREFIXES.insuranceClaim).refine(
            (id) =>
              !correctionAnchor || claimHistoryAnchor(session, assetId, id) !== correctionAnchor,
          ),
          organizationId: z.literal(organizationId).optional(),
          assetId: z.literal(assetId),
          policyId: z.literal(policy.id),
          submittedBy: z.literal(session.subject),
          description: z.literal(description),
          incidentAt: z.literal(incidentAt),
          claimNumber: z.literal(claimNumber ?? null),
          claimedAmountMinor: z.literal(claimedAmountMinor ?? null),
          status: z.literal('SUBMITTED'),
          approvedAmountMinor: z.null(),
          decidedAt: z.null(),
          decidedBy: z.null(),
          decisionNotes: z.null(),
          settledAt: z.null(),
          settlementReference: z.null(),
          createdAt: claimInstant,
          updatedAt: claimInstant,
        })
        .transform(({ id }) => ({ id })),
      mapping: {
        paths: {
          policyId: 'selection',
          incidentAt: 'incidentAt',
          description: 'description',
          claimNumber: 'claimNumber',
          claimedAmountMinor: 'claimedAmountMinor',
        },
        byCode: { IDEMPOTENCY_KEY_REUSED: RECORD_KEY_REUSED_MESSAGE },
        fallback:
          'درخواست خسارت پذیرفته نشد. بیمه‌نامه، زمان حادثه و اطلاعات درخواست را بررسی کنید.',
      },
    });
    if (filed.kind !== 'CREATED' || !selection) return filed;
    const { id } = filed.data;
    const token = signPayload(
      session,
      CLAIM_ATTACHMENT_PURPOSE,
      {
        submissionId,
        claimAnchor: claimHistoryAnchor(session, assetId, id),
        ...(correctionAnchor && { correctionAnchor }),
        selection,
        filingFacts: filingFacts(session, assetId, { id, policyId: policy.id, incidentAt }),
      },
      Math.min(webServerEnv().WEB_SESSION_MAX_AGE_SECONDS, CLAIM_FORM_MAX_AGE_SECONDS),
    );
    return { ...filed, data: { id, attachmentReceipt: token } };
  }

  const {
    path,
    list,
    claim: claimSchema,
  } = history ?? (await readClaimList(session, assetId, organizationId));
  if (list.kind !== 'OK') return claimReadFailure(list);
  const claim = list.data.find(
    ({ id }) => claimHistoryAnchor(session, assetId, id) === command.claimAnchor,
  );
  if (!claim || !canAttachClaimDocument(claim.status)) return missing;
  const claimPath = `${path}/${encodeURIComponent(claim.id)}`;
  const pending: { documentId: string; key: string }[] = [];
  if (command.filingFacts) {
    if (command.filingFacts !== filingFacts(session, assetId, claim)) return missing;
    if (!documents) return missing;
    const detail = await readFromGateway(
      session,
      claimPath,
      claimSchema.extend({
        id: z.literal(claim.id),
        policyId: z.literal(claim.policyId),
        incidentAt: z.literal(claim.incidentAt),
        status: z.literal(claim.status),
        submittedBy: z.literal(session.subject),
        documents: claimEvidenceSchema(organizationId, assetId, claim.id),
      }),
    );
    if (detail.kind !== 'OK') return claimReadFailure(detail);
    // An attachment response may have been lost. Trust only a current, live
    // reference, never a removed one, and leave concurrent inserts to the owner.
    for (const row of detail.data.documents) {
      if (referenceIds.has(row.id)) return missing;
      referenceIds.add(row.id);
    }
    for (const { documentId, value } of documents) {
      const existing = detail.data.documents.find((row) => row.documentId === documentId);
      if (existing) {
        if (existing.state !== 'ATTACHED') return missing;
        continue;
      }
      // Keep the original single-document key stable across partial retries.
      const key = insuranceDigest(
        'claim-attachment-key',
        session,
        assetId,
        JSON.stringify([submissionId, command.claimAnchor, value]),
      ).toString('base64url');
      pending.push({ documentId, key });
    }
  } else {
    const doc = attachmentDocumentChoices(
      session,
      assetId,
      command.claimAnchor,
      dossier.data.documents,
    ).find(({ value }) => value === command.selection);
    if (!doc) return missing;
    pending.push({ documentId: doc.documentId, key: submissionId });
  }
  let correlationId: string | undefined;
  for (const { documentId, key } of pending) {
    const result = await writeThroughGateway(session, {
      path: `${claimPath}/documents`,
      body: { documentId },
      submissionId: key,
      schema: claimDocumentSchema(organizationId, assetId, claim.id)
        .safeExtend({
          documentId: z.literal(documentId),
          attachedBy: referenceId().min(1),
          attachedAt: claimInstant,
        })
        .transform(({ id, state }) => ({ id, state })),
      mapping: {
        paths: { documentId: 'selection' },
        fallback: 'پیوست پذیرفته نشد. وضعیت درخواست خسارت و اسناد دارایی را بررسی کنید.',
      },
    });
    if (result.kind !== 'CREATED') return result;
    // Q-128 preserves a removed reference on replay. Reread its claim without
    // acknowledging a live attachment or retrying the write.
    if (result.data.state === 'DOCUMENT_REMOVED') {
      if (command.filingFacts) return missing;
      redirect(refreshClaimHref(session, assetId, command.claimAnchor));
    }
    if (referenceIds.has(result.data.id)) return missing;
    referenceIds.add(result.data.id);
    correlationId = result.correlationId;
  }
  return { kind: 'CREATED', data: { id: claim.id }, correlationId: correlationId ?? randomUUID() };
}

// A replay carries the original countdown. Validate its shape without recalculating it.
const recordFields = {
  id: z.string().regex(/^\S+$/u),
  daysUntilExpiry: z.number().int(),
};

// The forms already produce UTC instants and exact decimal rial strings. Require
// explicit nulls for omitted inputs, even where the list reader tolerates omissions.
function inspectionConfirmation(body: RecordInspectionBody): z.ZodType<WrittenRecord> {
  // Certificate numbers keep their submitted digits in asset-service.
  return z
    .strictObject({
      ...recordFields,
      certificateNo: z.literal(body.certificateNo),
      centerName: z.literal(body.centerName ?? null),
      inspectedAt: z.literal(body.inspectedAt),
      validTo: z.literal(body.validTo),
      result: z.literal(body.result),
      notes: z.literal(body.notes ?? null),
    })
    .transform(({ id }) => ({ id }));
}

// History and receipts deliberately omit the document reference.
type PolicyTerms = Pick<InsurancePolicySummary, Exclude<keyof RecordPolicyBody, 'documentId'>>;

function samePolicyKey(row: PolicyTerms, body: RecordPolicyBody): boolean {
  return (
    row.policyNumber === canonicalAssetIdentifier(body.policyNumber) &&
    row.insurerName === canonicalAssetIdentifier(body.insurerName)
  );
}

function samePolicyTerms(row: PolicyTerms, body: RecordPolicyBody): boolean {
  return (
    row.coverage === body.coverage &&
    row.validFrom === body.validFrom &&
    row.validTo === body.validTo &&
    row.premiumMinor === (body.premiumMinor ?? null) &&
    row.insuredValueMinor === (body.insuredValueMinor ?? null)
  );
}

const linkResult = z.enum(['LINKED', 'ABSENT', 'DIFFERENT']);
export type PolicyHistoryCheck =
  | {
      readonly history: 'MATCH';
      readonly historyHref: string;
      readonly documentLink?: z.infer<typeof linkResult> | 'UNKNOWN';
    }
  | { readonly history: 'CONFLICT' | 'ABSENT' | 'UNAVAILABLE'; readonly documentLink?: 'UNKNOWN' };

function checkedDocumentLink(
  row: CheckedPolicy,
  checkId: string,
): z.infer<typeof linkResult> | 'UNKNOWN' {
  const link = z
    .strictObject({
      checkId: z.literal(checkId),
      policyId: z.literal(row.id),
      result: linkResult,
    })
    .safeParse(row.documentLink);
  return link.success ? link.data.result : 'UNKNOWN';
}

/** History cannot identify the submission that created a row or prove issuance. */
export async function checkPolicyHistory(
  session: WebSession,
  assetId: string,
  body: RecordPolicyBody,
): Promise<PolicyHistoryCheck> {
  const unknown = body.documentId === undefined ? {} : { documentLink: 'UNKNOWN' as const };
  const unavailable = { history: 'UNAVAILABLE', ...unknown } as const;
  if (!insuranceEnabled() || !canReviewInsurance(session, assetId)) return unavailable;
  const organizationId = actingOrganizationId(session);
  if (!organizationId) return unavailable;
  // Match asset-service's per-read selector. A file ID must never enter a URL.
  const checkId = body.documentId === undefined ? undefined : randomUUID();
  const query = checkId
    ? new URLSearchParams({
        checkId,
        documentCheck: createHmac('sha256', session.accessToken)
          .update(
            JSON.stringify([
              'rasta:insurance-document:v1',
              organizationId,
              assetId,
              checkId,
              body.documentId,
            ]),
          )
          .digest('base64url'),
      })
    : undefined;
  const result = await readPolicyList(
    session,
    assetId,
    policyCheckSchema(organizationId, assetId),
    query,
  );
  if (result.kind !== 'OK') return unavailable;
  // listPolicies only includes verification for comparison-authorized rows
  // in this ownership generation. Its fixture verdict is irrelevant here.
  const candidates = result.data.filter((entry) => samePolicyKey(entry, body));
  const row = candidates.find((entry) => entry.verification);
  if (!row) return { history: 'ABSENT', ...unknown };
  if (candidates.length !== 1 || !samePolicyTerms(row, body))
    return { history: 'CONFLICT', ...unknown };
  const anchor = policyHistoryAnchor(session, assetId, row.id);
  return {
    history: 'MATCH',
    ...(checkId ? { documentLink: checkedDocumentLink(row, checkId) } : {}),
    historyHref: pageHref(session, `/assets/${encodeURIComponent(assetId)}#${anchor}`, {
      policyFocus: anchor,
    }),
  };
}

function policyReceiptSchema(
  session: WebSession,
  assetId: string,
  body: RecordPolicyBody,
  submissionId: string,
): z.ZodType<WrittenRecord> {
  // Compare the stored values without changing the original, replayable request.
  // Unlike the read view, a receipt must explicitly account for both amounts.
  const organizationId = actingOrganizationId(session);
  if (organizationId === null) return z.never();
  return scopedPolicyReceiptSchema(organizationId, assetId, submissionId, session.accessToken)
    .refine((receipt) => samePolicyKey(receipt, body) && samePolicyTerms(receipt, body))
    .transform(({ id }) => ({ id }));
}

function post<F extends string>(
  session: WebSession,
  assetId: string,
  collection: 'insurance-policies' | 'inspections',
  body: object,
  submissionId: string,
  mapping: FieldMapping<F>,
  schema: z.ZodType<WrittenRecord>,
  fetchImpl?: typeof fetch,
): Promise<WriteResult<WrittenRecord, F>> {
  return writeThroughGateway(session, {
    // The id goes in a path segment, so it is encoded rather than interpolated.
    path: `/v1/assets/${encodeURIComponent(assetId)}/${collection}`,
    body,
    // The bound submission id is the `Idempotency-Key`: asset-service stores the
    // answer under it, so a second send is the first one's response.
    submissionId,
    schema,
    mapping,
    fetchImpl,
  });
}

export async function recordInsurancePolicy(
  session: WebSession,
  assetId: string,
  body: RecordPolicyBody,
  submissionId: string,
  fetchImpl?: typeof fetch,
): Promise<WriteResult<WrittenRecord, RecordPolicyField>> {
  if (!insuranceEnabled()) return { kind: 'FORBIDDEN', correlationId: randomUUID() };
  if (body.documentId !== undefined) {
    if (!canReviewInsurance(session, assetId) || !actingOrganizationId(session))
      return { kind: 'FORBIDDEN', correlationId: randomUUID() };
    // Recheck the live dossier even on retry. Asset-service verifies the file itself.
    const dossier = await fetchDossier(session, assetId);
    if (dossier.kind === 'FORBIDDEN' || dossier.kind === 'NOT_FOUND')
      return { kind: dossier.kind, correlationId: randomUUID() };
    if (dossier.kind !== 'OK')
      return {
        kind: 'INVALID',
        correlationId: dossier.correlationId,
        fieldErrors: {},
        message: 'بررسی اسناد دارایی ممکن نشد. کمی بعد دوباره تلاش کنید.',
      };
    if (
      !policyDocumentOptions(dossier.data.documents).some(
        ({ documentId }) => documentId === body.documentId,
      )
    )
      return {
        kind: 'INVALID',
        correlationId: randomUUID(),
        fieldErrors: { documentId: invalidPolicyDocument },
        message: null,
      };
  }
  return post(
    session,
    assetId,
    'insurance-policies',
    body,
    submissionId,
    RECORD_POLICY_FIELD_MAPPING,
    policyReceiptSchema(session, assetId, body, submissionId),
    fetchImpl,
  );
}

export const recordInspection = (
  session: WebSession,
  assetId: string,
  body: RecordInspectionBody,
  submissionId: string,
  fetchImpl?: typeof fetch,
): Promise<WriteResult<WrittenRecord, RecordInspectionField>> =>
  post(
    session,
    assetId,
    'inspections',
    body,
    submissionId,
    RECORD_INSPECTION_FIELD_MAPPING,
    inspectionConfirmation(body),
    fetchImpl,
  );
