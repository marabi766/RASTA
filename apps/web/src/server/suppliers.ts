import { randomUUID } from 'node:crypto';

import { z } from 'zod';
import { organizationIdSchema, plainText, referenceId } from '@rasta/contracts';

import { MAX_REASON_LENGTH, MIN_REASON_LENGTH, STALE_MESSAGE } from '@/lib/supplier-commands';
import { isQualificationState, isSupplierStatus } from '@/lib/supplier-fields';
import { callGateway, GatewayRequestError } from './gateway';
import { tokenPerson } from './realm-roles';
import { tenantCredential } from './session-organization';
import { webServerEnv } from './env';
import {
  canActAsSupplier,
  canDecideAbout,
  holds,
  PLATFORM_ROLES,
  supplierActor,
} from './supplier-access';
import type { QualificationLookup } from './supplier-commands';
import { utcInstant } from './instant';
import type { WebSession } from './session';
import type { ReadResult } from './assets';
import type { WriteResult } from './write';

export type { ReadResult };

/**
 * Reading suppliers through the gateway (EXP-004 slice 5, `docs/04` § 4.10).
 *
 * Read-only: no command is issued from this module — the six commands are in
 * `supplier-commands.ts`. Reads follow `projects.ts` and `contracts.ts`.
 *
 * ## The two views, and the wall between them (`supplier-service/views.ts`)
 *
 * `GET /v1/suppliers` is the cross-tenant **directory**: catalogue-safe
 * fields only, open to anyone holding one of supplier-service's
 * `DIRECTORY_ROLES`. `GET /v1/suppliers/{id}` answers the supplier's
 * **private** record — the caller's own organization, or a platform operator
 * (`SYSTEM_ADMIN`/`UNION_ADMIN`) — and answers `404`, never `403`, for any
 * other organization's supplier, so its existence is not disclosed; that is
 * rendered exactly like an id that does not exist at all.
 *
 * ## What is kept, and what is dropped
 *
 * Every actor identifier the private record carries — `registeredBy`, a
 * qualification's `submittedBy` and `decidedBy`, a suspension's
 * `suspendedBy` and `reinstatedBy` — is dropped here, the same choice
 * `projects.ts` made for `createdBy` and `statusChangedBy`: an id nobody
 * reads should not travel with the page. Evidence references are kept as the
 * API returns them (the write screens' reviewer reads which documents were
 * attached): document-service ids and labels, by id only.
 *
 * ## Nothing required is defaulted
 *
 * Every field supplier-service's response schemas (`supplier/dto.ts`,
 * `openapi/document.ts`) mark required is required here too, nullable ones
 * included: a missing `suspensions` would otherwise read as "never
 * suspended", a missing `open` as a closed episode, a missing `current` as
 * "not currently valid", a missing `hasMore` as the end of the directory.
 * Omission is `MALFORMED`; an explicit `[]`, `false` or `null` is a fact and
 * is rendered as one.
 */

function pageSchema<S extends z.ZodTypeAny>(item: S) {
  return z.object({
    items: z.array(item),
    nextCursor: z.string().nullable(),
    hasMore: z.boolean(),
  });
}

/**
 * The capability and status vocabularies (`@/lib/supplier-fields`) are not
 * enforced on a response, on purpose — see `assets.ts` for why.
 */
const capability = z.string();
const supplierStatus = z.string();

/**
 * What the directory renders. `organizationId` is public on purpose
 * (`views.ts`: it is the handle a buyer uses to place an order with this
 * supplier, already carried on every offer marketplace serves).
 */
const supplierSummarySchema = z.object({
  id: z.string(),
  organizationId: z.string(),
  displayName: z.string(),
  status: supplierStatus,
  capabilities: z.array(capability),
  qualifiedFor: z.array(capability),
  registeredAt: utcInstant,
});

export type SupplierSummary = z.infer<typeof supplierSummarySchema>;

const supplierPageSchema = pageSchema(supplierSummarySchema);
export type SupplierPage = z.infer<typeof supplierPageSchema>;

/**
 * One capability's qualification history.
 *
 * `evidence` is the list of document-service handles the API returns
 * (`documentId`, `label`), kept as the API gives them: an id and the
 * submitter's own label, shown as text. Nothing here fetches, opens or
 * resolves a document — supplier-service never does either — so the record says
 * only which ids were attached. This private view reaches the caller's own
 * organization and platform operators; the directory carries none of it.
 */
const evidenceSchema = z.object({
  documentId: z.string(),
  label: z.string().nullable(),
});

export type EvidenceReference = z.infer<typeof evidenceSchema>;

const rawQualificationSchema = z.object({
  id: z.string(),
  capability,
  state: z.string(),
  statement: z.string().nullable(),
  submittedAt: utcInstant,
  decidedAt: utcInstant.nullable(),
  /**
   * The reviewer's private note — present only when the reader is a platform
   * reviewer outside the supplier's organization; supplier-service leaves the
   * key out for everyone else (Codex review of PR 366, finding 1).
   */
  decisionNote: z.string().nullable().optional(),
  /** Why a rejection was made, written for the supplier; null on every other state. */
  rejectionReason: z.string().nullable(),
  evidence: z.array(evidenceSchema),
  current: z.boolean(),
});

const qualificationSchema = rawQualificationSchema.transform((record) => ({
  ...record,
  evidenceCount: record.evidence.length,
}));

export type QualificationRecord = z.infer<typeof qualificationSchema>;

/** One suspension episode. */
const suspensionSchema = z.object({
  id: z.string(),
  reason: z.string(),
  suspendedAt: utcInstant,
  reinstatedAt: utcInstant.nullable(),
  reinstatementNote: z.string().nullable(),
  open: z.boolean(),
});

export type SuspensionRecord = z.infer<typeof suspensionSchema>;

/** The private record: the caller's own organization, or a platform operator. */
const supplierDetailSchema = supplierSummarySchema.extend({
  qualifications: z.array(qualificationSchema),
  suspensions: z.array(suspensionSchema),
});

export type SupplierDetail = z.infer<typeof supplierDetailSchema>;

async function read<S extends z.ZodTypeAny>(
  session: WebSession,
  path: string,
  schema: S,
  request?: { correlationId: string; fetchImpl?: typeof fetch },
): Promise<ReadResult<z.infer<S>>> {
  try {
    const response = await callGateway<unknown>({
      baseUrl: webServerEnv().API_GATEWAY_URL,
      path,
      credential: tenantCredential(session),
      ...request,
    });

    const parsed = schema.safeParse(response.data);
    if (!parsed.success) return { kind: 'MALFORMED', correlationId: response.correlationId };
    return { kind: 'OK', data: parsed.data };
  } catch (error) {
    if (error instanceof GatewayRequestError) {
      if (error.status === 403) return { kind: 'FORBIDDEN' };
      // supplier-service answers 404, never 403, for another organization's
      // supplier, so its existence is not disclosed. It is rendered as absent.
      if (error.status === 404) return { kind: 'NOT_FOUND' };
      return { kind: 'UNAVAILABLE', status: error.status, correlationId: error.correlationId };
    }
    throw error;
  }
}

export const SUPPLIERS_PER_PAGE = 20;

export interface SupplierListQuery {
  readonly status?: string;
  readonly capability?: string;
  readonly cursor?: string;
  /** A page size other than the screens' own; the service caps it at 200. */
  readonly limit?: number;
  /**
   * Only these organizations' entries (FU-019), sent as repeated
   * `organizationId`; the service refuses more than 200 or a malformed id.
   */
  readonly organizationIds?: readonly string[];
}

export function fetchSuppliers(
  session: WebSession,
  query: SupplierListQuery = {},
): Promise<ReadResult<SupplierPage>> {
  const search = new URLSearchParams({ limit: String(query.limit ?? SUPPLIERS_PER_PAGE) });
  if (query.status) search.set('status', query.status);
  if (query.capability) search.set('capability', query.capability);
  for (const id of query.organizationIds ?? []) search.append('organizationId', id);
  if (query.cursor) search.set('cursor', query.cursor);
  return read(session, `/v1/suppliers?${search.toString()}`, supplierPageSchema);
}

const supplierPath = (supplierId: string): string =>
  `/v1/suppliers/${encodeURIComponent(supplierId)}`;

export function fetchSupplier(
  session: WebSession,
  supplierId: string,
): Promise<ReadResult<SupplierDetail>> {
  return read(session, supplierPath(supplierId), supplierDetailSchema);
}

// Only the two private checks below see the applicant. Neither returns the
// raw record and the page's SupplierDetail still strips every actor identifier.
const authoredQualification = rawQualificationSchema.extend({ submittedBy: z.string() });
const authoredDetailSchema = supplierDetailSchema.extend({
  qualifications: z.array(authoredQualification),
});
const decisionDetailSchema = authoredDetailSchema.extend({
  qualifications: z.array(authoredQualification.extend({ decidedBy: z.string().nullable() })),
});
const correctionReason = plainText().min(MIN_REASON_LENGTH).max(MAX_REASON_LENGTH);
// Match the supplier and qualification identifiers accepted by the recovery lookup.
const LOOKUP_ID = /^[A-Za-z0-9_-]{1,64}$/;
const MILLISECONDS_PER_SECOND = 1_000;
const exactActorId = z
  .string()
  .refine((id) => id === id.trim())
  .pipe(referenceId().min(1));

type QualificationAccess =
  | { kind: 'ALLOWED'; correlationId: string }
  | Extract<
      WriteResult<never, never>,
      { kind: 'FORBIDDEN' | 'NOT_FOUND' | 'UNAVAILABLE' | 'INVALID' }
    >;

/**
 * A former member can pass the organization check and still be the applicant.
 * Read the signed target afresh with the reviewer's tenant credential. A lost
 * read is safe to retry because no decision has been sent.
 */
export async function checkQualificationDecision(
  session: WebSession,
  supplierId: string,
  qualificationId: string,
  fetchImpl?: typeof fetch,
): Promise<QualificationAccess> {
  const correlationId = randomUUID();
  const actor = supplierActor(session);
  const person = tokenPerson(session.accessToken);
  const expiresAt = session.accessTokenExpiresAt * MILLISECONDS_PER_SECOND;
  if (
    !actor?.organizationId ||
    !holds(actor, PLATFORM_ROLES) ||
    !person?.platformUser ||
    !exactActorId.safeParse(person.actorId).success ||
    !exactActorId.safeParse(session.subject).success ||
    !Number.isSafeInteger(session.accessTokenExpiresAt) ||
    Date.now() >= expiresAt ||
    !LOOKUP_ID.test(supplierId) ||
    !LOOKUP_ID.test(qualificationId)
  ) {
    return { kind: 'FORBIDDEN', correlationId };
  }

  const detail = await read(session, supplierPath(supplierId), decisionDetailSchema, {
    correlationId,
    fetchImpl,
  });
  if (detail.kind === 'FORBIDDEN' || detail.kind === 'NOT_FOUND')
    return { ...detail, correlationId };
  if (detail.kind === 'UNAVAILABLE') return { ...detail, correlationId, neverSent: true };
  const malformed = { kind: 'UNAVAILABLE', status: 502, correlationId, neverSent: true } as const;
  if (detail.kind === 'MALFORMED') return malformed;
  const supplier = detail.data;
  if (
    supplier.id !== supplierId ||
    !organizationIdSchema.safeParse(supplier.organizationId).success ||
    !isSupplierStatus(supplier.status)
  )
    return malformed;
  if (Date.now() >= expiresAt || !canDecideAbout(actor, supplier.organizationId)) {
    return { kind: 'FORBIDDEN', correlationId };
  }

  // Match by ID before inspecting authorship so a conflicting duplicate cannot
  // turn a self-review into an independent one.
  const matches = supplier.qualifications.filter((row) => row.id === qualificationId);
  const [target] = matches;
  if (!target) return { kind: 'NOT_FOUND', correlationId };
  if (matches.length !== 1 || !exactActorId.safeParse(target.submittedBy).success) return malformed;
  if (target.submittedBy === person.actorId || target.submittedBy === session.subject) {
    return { kind: 'FORBIDDEN', correlationId };
  }
  if (!isQualificationState(target.state)) return malformed;
  if (target.state !== 'SUBMITTED') {
    return { kind: 'INVALID', fieldErrors: {}, message: STALE_MESSAGE, correlationId };
  }
  if (
    target.current ||
    target.decidedAt !== null ||
    target.decidedBy !== null ||
    target.rejectionReason !== null ||
    target.decisionNote != null
  ) {
    return malformed;
  }
  return { kind: 'ALLOWED', correlationId };
}

function compareInstants(left: string, right: string): number {
  const millis = Date.parse(left) - Date.parse(right);
  if (millis !== 0 || left === right) return millis;
  // utcInstant allows offsets and fractions finer than Date.parse retains.
  const a = /\.(\d+)/.exec(left)?.[1] ?? '';
  const b = /\.(\d+)/.exec(right)?.[1] ?? '';
  const precision = Math.max(a.length, b.length);
  const x = a.padEnd(precision, '0');
  const y = b.padEnd(precision, '0');
  if (x === y) return 0;
  return x > y ? 1 : -1;
}

/**
 * Pass the server's signed-reference or held-submission lookup directly.
 * A missing explanation leaves that receipt and the submission hold unchanged.
 * Only the supplier-facing reason may leave this read (docs/04 § 4.10).
 */
export async function fetchQualificationCorrectionReason(
  session: WebSession,
  supplierId: string,
  lookup: QualificationLookup,
): Promise<string | null> {
  if (lookup.kind !== 'FOUND') return null;
  const { receipt } = lookup;
  if (
    receipt.state !== 'REJECTED' ||
    receipt.current !== false ||
    receipt.supplierId !== supplierId ||
    !LOOKUP_ID.test(supplierId) ||
    !LOOKUP_ID.test(receipt.id)
  )
    return null;

  const actor = supplierActor(session);
  const applicant = tokenPerson(session.accessToken)?.actorId;
  const organizationId = actor?.organizationId;
  const expiresAt = session.accessTokenExpiresAt * MILLISECONDS_PER_SECOND;
  if (
    !actor ||
    !organizationId ||
    !canActAsSupplier(actor, organizationId) ||
    !applicant ||
    applicant !== applicant.trim() ||
    !Number.isSafeInteger(session.accessTokenExpiresAt) ||
    Date.now() >= expiresAt
  )
    return null;

  const detail = await read(session, supplierPath(supplierId), authoredDetailSchema);
  if (
    detail.kind !== 'OK' ||
    Date.now() >= expiresAt ||
    detail.data.id !== supplierId ||
    detail.data.organizationId !== organizationId ||
    detail.data.status !== receipt.supplierStatus
  )
    return null;

  // Count by identity first. A conflicting duplicate must never be filtered
  // away by checking the applicant, capability or decision first.
  const matches = detail.data.qualifications.filter((row) => row.id === receipt.id);
  const [submission] = matches;
  if (
    matches.length !== 1 ||
    !submission ||
    submission.submittedBy !== applicant ||
    submission.capability !== receipt.capability ||
    compareInstants(submission.submittedAt, receipt.submittedAt) !== 0 ||
    submission.state !== 'REJECTED' ||
    submission.current ||
    !submission.decidedAt ||
    compareInstants(submission.decidedAt, submission.submittedAt) < 0
  )
    return null;

  const reason = correctionReason.safeParse(submission.rejectionReason);
  return reason.success ? reason.data : null;
}

const WEIGHT_TOTAL_BP = 10_000;
const bp = z.int().min(0).max(WEIGHT_TOTAL_BP);
const component = z.strictObject({
  component: z.enum([
    'QUALITY',
    'ON_TIME',
    'CUSTOMER_SATISFACTION',
    'DISPUTE_ABSENCE',
    'CANCELLATION_ABSENCE',
  ]),
  configuredWeightBp: bp.min(1),
  effectiveWeightBp: bp.nullable(),
  componentScoreCentis: bp.nullable(),
  sampleCount: z.int().nonnegative(),
});
const performanceIdentity = { supplierId: z.string().min(1), organizationId: z.string().min(1) };
const performanceSummary = z
  .union([
    // Older supplier services send only a reason. Never infer observations from it.
    z.strictObject({
      ...performanceIdentity,
      status: z.literal('UNAVAILABLE'),
      reason: z.enum([
        'NO_ACTIVE_FORMULA',
        'INCOMPATIBLE_FORMULA',
        'INCOMPATIBLE_EVIDENCE',
        'INSUFFICIENT_DATA',
        'INSUFFICIENT_COVERAGE',
      ]),
    }),
    z.strictObject({
      ...performanceIdentity,
      status: z.literal('UNAVAILABLE'),
      reason: z.enum(['INSUFFICIENT_DATA', 'INSUFFICIENT_COVERAGE']),
      eligibleSampleCount: z.int().nonnegative(),
      minSampleCount: z.int().positive(),
      coverageBp: bp,
      minCoverageBp: bp,
    }),
    z.strictObject({
      ...performanceIdentity,
      status: z.literal('MEASURED'),
      score: z.string().regex(/^(?:(?:0|[1-9][0-9]?)\.[0-9]{2}|100\.00)$/),
      formulaVersion: z.int().positive(),
      windowStart: utcInstant,
      windowEnd: utcInstant,
      calculatedAt: utcInstant,
      eligibleSampleCount: z.int().positive(),
      coverageBp: bp.min(1),
      components: z.array(component).min(1).max(5),
    }),
  ])
  .refine((row) => {
    if (row.status === 'UNAVAILABLE') {
      if (!('eligibleSampleCount' in row)) return true;
      if (row.eligibleSampleCount === 0 && row.coverageBp !== 0) return false;
      if (row.reason === 'INSUFFICIENT_DATA') return row.eligibleSampleCount < row.minSampleCount;
      return (
        row.eligibleSampleCount >= row.minSampleCount &&
        (row.coverageBp === 0 || row.coverageBp < row.minCoverageBp)
      );
    }
    const parts = row.components;
    if (
      Date.parse(row.windowStart) >= Date.parse(row.windowEnd) ||
      Date.parse(row.windowEnd) > Date.parse(row.calculatedAt) ||
      new Set(parts.map((x) => x.component)).size !== parts.length ||
      parts.reduce((sum, x) => sum + x.configuredWeightBp, 0) !== WEIGHT_TOTAL_BP
    )
      return false;
    const covered = parts
      .filter((x) => x.sampleCount > 0)
      .reduce((sum, x) => sum + x.configuredWeightBp, 0);
    return (
      covered === row.coverageBp &&
      parts.every((x) =>
        x.sampleCount === 0
          ? x.componentScoreCentis === null && x.effectiveWeightBp === null
          : x.sampleCount <= row.eligibleSampleCount &&
            x.componentScoreCentis !== null &&
            x.effectiveWeightBp === Math.round((x.configuredWeightBp * WEIGHT_TOTAL_BP) / covered),
      )
    );
  });

export type SupplierPerformance = z.infer<typeof performanceSummary>;

/** The directory and the private score have different audiences. Never request
 * a preview solely on the basis of a platform role or a directory match. */
export async function fetchOwnPerformance(
  session: WebSession,
  requestedId: string,
  record: ReadResult<SupplierDetail>,
): Promise<ReadResult<SupplierPerformance> | undefined> {
  if (
    record.kind !== 'OK' ||
    record.data.id !== requestedId ||
    !/^[A-Za-z0-9_-]+$/.test(requestedId)
  )
    return;
  const actor = supplierActor(session);
  const org = record.data.organizationId;
  if (!actor || !org || !canActAsSupplier(actor, org)) return;
  return read(
    session,
    '/v1/suppliers/' + encodeURIComponent(requestedId) + '/performance',
    performanceSummary.refine(
      (row) => row.supplierId === requestedId && row.organizationId === org,
    ),
  );
}
