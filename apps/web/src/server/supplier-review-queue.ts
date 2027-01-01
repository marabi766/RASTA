import {
  ID_PREFIXES,
  MAX_PAGE_SIZE,
  ULID_REGEX,
  organizationIdSchema,
  plainText,
  prefixedIdSchema,
  referenceId,
  type CursorPage,
} from '@rasta/contracts';
import { z } from 'zod';

import {
  MAX_DISPLAY_NAME_LENGTH,
  MAX_DOCUMENT_ID_LENGTH,
  MAX_EVIDENCE_ITEMS,
  MAX_EVIDENCE_LABEL_LENGTH,
  MAX_NOTE_LENGTH,
  MAX_REASON_LENGTH,
  MAX_STATEMENT_LENGTH,
  MIN_DISPLAY_NAME_LENGTH,
  MIN_REASON_LENGTH,
} from '@/lib/supplier-commands';
import { QUALIFICATION_STATES, SUPPLIER_CAPABILITIES } from '@/lib/supplier-fields';

import { currentSession, sessionTemporarilyUnavailable } from './current-session';
import { webServerEnv } from './env';
import { callGateway, GatewayRequestError } from './gateway';
import { utcInstant } from './instant';
import { currentReviewProfile, provinceApiEnabled } from './province';
import { tokenPerson } from './realm-roles';
import { tenantCredential } from './session-organization';
import {
  canDecideAbout,
  PLATFORM_ROLES,
  supplierActor,
  type SupplierActor,
} from './supplier-commands';
import { SUPPLIERS_PER_PAGE } from './suppliers';

const QUEUE_PATH = '/v1/suppliers/qualifications';
const QUALIFICATION_PREFIX = 'QLF_';
const qualificationId = z
  .string()
  .startsWith(QUALIFICATION_PREFIX)
  .refine((value) => ULID_REGEX.test(value.slice(QUALIFICATION_PREFIX.length)));
const state = z.enum(QUALIFICATION_STATES);
const capability = z.enum(SUPPLIER_CAPABILITIES);
const querySchema = z.strictObject({
  state: state.prefault('SUBMITTED'),
  capability: capability.optional(),
  cursor: qualificationId.optional(),
  limit: z.number().int().min(1).max(MAX_PAGE_SIZE).prefault(SUPPLIERS_PER_PAGE),
});

export type SupplierReviewQueueQuery = z.input<typeof querySchema>;

const exactReference = z
  .string()
  .refine((value) => value === value.trim())
  .pipe(referenceId().min(1));
const evidence = z.strictObject({
  documentId: exactReference.pipe(z.string().max(MAX_DOCUMENT_ID_LENGTH)),
  label: plainText().min(1).max(MAX_EVIDENCE_LABEL_LENGTH).nullable(),
});
const rowSchema = z.strictObject({
  id: qualificationId,
  supplierId: prefixedIdSchema(ID_PREFIXES.supplier),
  supplierOrganizationId: organizationIdSchema,
  supplierDisplayName: plainText().min(MIN_DISPLAY_NAME_LENGTH).max(MAX_DISPLAY_NAME_LENGTH),
  state,
  capability,
  submittedAt: utcInstant,
  submittedBy: exactReference,
  statement: plainText().min(1).max(MAX_STATEMENT_LENGTH).nullable(),
  decidedAt: utcInstant.nullable(),
  decidedBy: exactReference.nullable(),
  decisionNote: plainText().min(1).max(MAX_NOTE_LENGTH).nullable().optional(),
  rejectionReason: plainText().min(MIN_REASON_LENGTH).max(MAX_REASON_LENGTH).nullable(),
  evidence: z
    .array(evidence)
    .max(MAX_EVIDENCE_ITEMS)
    .refine((items) => new Set(items.map((item) => item.documentId)).size === items.length),
  current: z.boolean(),
});
const pageSchema = z.strictObject({
  items: z.array(rowSchema).max(MAX_PAGE_SIZE),
  hasMore: z.boolean(),
  nextCursor: qualificationId.nullable(),
});
type ReviewRow = z.infer<typeof rowSchema>;

/**
 * Use id for the queue row and supplierId for /suppliers/[id]. Only an
 * APPROVED row distinguishes current from suspended, for this capability.
 * The queue grants no authority to decide a case or place an order.
 */
export type SupplierReviewQueueItem = Pick<
  ReviewRow,
  'id' | 'supplierId' | 'supplierDisplayName' | 'state' | 'capability' | 'submittedAt' | 'current'
>;
export type SupplierReviewQueueResult =
  | { kind: 'OK'; data: CursorPage<SupplierReviewQueueItem> }
  | { kind: 'FORBIDDEN' }
  | { kind: 'INVALID_QUERY' }
  | { kind: 'UNAVAILABLE' };

interface QueueReviewer extends SupplierActor {
  readonly excludedSubmitters: readonly string[] | null;
}

function consistentDecision(row: ReviewRow, actor: QueueReviewer): boolean {
  const independent = canDecideAbout(actor, row.supplierOrganizationId);
  // An unfiltered response cannot supply a reliable cursor for actionable work.
  if (
    actor.excludedSubmitters &&
    (!independent || actor.excludedSubmitters.includes(row.submittedBy))
  ) {
    return false;
  }
  // The service omits even a null note for a member of the supplier's organization.
  if (independent !== Object.hasOwn(row, 'decisionNote')) {
    return false;
  }
  if (row.state !== 'APPROVED' && row.current) return false;
  // Older rejections may have no recorded reason.
  if (row.state !== 'REJECTED' && row.rejectionReason !== null) return false;
  if (row.state === 'SUBMITTED') {
    return row.decidedAt === null && row.decidedBy === null && row.decisionNote == null;
  }
  return (
    row.decidedAt !== null &&
    row.decidedBy !== null &&
    Date.parse(row.decidedAt) >= Date.parse(row.submittedAt)
  );
}

function reviewPage(
  payload: unknown,
  query: z.output<typeof querySchema>,
  actor: QueueReviewer,
): SupplierReviewQueueResult {
  const parsed = pageSchema.safeParse(payload);
  if (!parsed.success) return { kind: 'UNAVAILABLE' };
  const { items, nextCursor, hasMore } = parsed.data;
  if (
    items.length > query.limit ||
    (hasMore
      ? items.length !== query.limit || nextCursor !== items.at(-1)?.id
      : nextCursor !== null)
  ) {
    return { kind: 'UNAVAILABLE' };
  }

  // One profile per organization. A supplier can have several capabilities and
  // repeated rejections, but never two open or approved rows for one capability.
  const suppliers = new Map<string, ReviewRow>();
  const organizations = new Set<string>();
  const qualifications = new Set<string>();
  const summaries: SupplierReviewQueueItem[] = [];
  let previous = query.cursor;
  for (const row of items) {
    const { id, supplierId, supplierDisplayName, state, capability, submittedAt, current } = row;
    if (
      (previous !== undefined && id <= previous) ||
      state !== query.state ||
      (query.capability !== undefined && capability !== query.capability) ||
      !consistentDecision(row, actor)
    ) {
      return { kind: 'UNAVAILABLE' };
    }
    const supplier = suppliers.get(supplierId);
    if (supplier) {
      if (
        supplier.supplierOrganizationId !== row.supplierOrganizationId ||
        supplier.supplierDisplayName !== supplierDisplayName ||
        supplier.current !== current
      ) {
        return { kind: 'UNAVAILABLE' };
      }
    } else {
      if (organizations.has(row.supplierOrganizationId)) return { kind: 'UNAVAILABLE' };
      suppliers.set(supplierId, row);
      organizations.add(row.supplierOrganizationId);
    }
    const key = `${supplierId}:${capability}`;
    if (state !== 'REJECTED' && qualifications.has(key)) return { kind: 'UNAVAILABLE' };
    qualifications.add(key);
    previous = id;
    summaries.push({
      id,
      supplierId,
      supplierDisplayName,
      state,
      capability,
      submittedAt,
      current,
    });
  }
  return { kind: 'OK', data: { items: summaries, nextCursor, hasMore } };
}

/** Server-only. The service authorizes this cross-organization queue on every read. */
export async function fetchSupplierReviewQueue(
  query: SupplierReviewQueueQuery = {},
): Promise<SupplierReviewQueueResult> {
  try {
    const session = await currentSession();
    if (!session) {
      return (await sessionTemporarilyUnavailable())
        ? { kind: 'UNAVAILABLE' }
        : { kind: 'FORBIDDEN' };
    }
    const actor = supplierActor(session);
    if (
      !actor?.organizationId ||
      actor.roles.includes('AUDITOR') ||
      !PLATFORM_ROLES.some((role) => actor.roles.includes(role))
    ) {
      return { kind: 'FORBIDDEN' };
    }

    const profile = currentReviewProfile();
    if (!profile) return { kind: 'UNAVAILABLE' };
    if (
      !(profile.modules.includes('parts') || profile.modules.includes('procurement')) ||
      !provinceApiEnabled(QUEUE_PATH)
    ) {
      return { kind: 'FORBIDDEN' };
    }

    const parsed = querySchema.safeParse(query);
    if (!parsed.success) return { kind: 'INVALID_QUERY' };
    const { state, capability, cursor, limit } = parsed.data;
    const search = new URLSearchParams({ state, limit: String(limit) });
    // Only a platform user can decide. Keep the existing read-only queue and
    // decided history available without sending identity filters in the URL.
    const person = state === 'SUBMITTED' ? tokenPerson(session.accessToken) : null;
    const excludedSubmitters =
      person?.platformUser && person.actorId ? [person.actorId, session.subject] : null;
    if (excludedSubmitters) search.set('actionable', 'true');
    if (capability) search.set('capability', capability);
    if (cursor) search.set('cursor', cursor);
    const response = await callGateway<unknown>({
      baseUrl: webServerEnv().API_GATEWAY_URL,
      path: `${QUEUE_PATH}?${search.toString()}`,
      credential: tenantCredential(session),
    });
    return reviewPage(response.data, parsed.data, { ...actor, excludedSubmitters });
  } catch (error) {
    if (error instanceof GatewayRequestError && [401, 403, 404].includes(error.status)) {
      return { kind: 'FORBIDDEN' };
    }
    return { kind: 'UNAVAILABLE' };
  }
}
