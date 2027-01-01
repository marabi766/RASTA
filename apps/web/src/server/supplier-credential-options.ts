import {
  DEFAULT_PAGE_SIZE,
  ID_PREFIXES,
  organizationIdSchema,
  plainText,
  prefixedIdSchema,
  referenceId,
} from '@rasta/contracts';
import { z } from 'zod';

import { MAX_DOCUMENT_ID_LENGTH } from '@/lib/supplier-commands';
import { SUPPLIER_CAPABILITIES, type SupplierCapability } from '@/lib/supplier-fields';

import { currentSession, sessionTemporarilyUnavailable } from './current-session';
import { webServerEnv } from './env';
import { callGateway, GatewayRequestError } from './gateway';
import { utcInstant } from './instant';
import { currentReviewProfile, provinceApiEnabled } from './province';
import { rolesGuardAdmits } from './roles-guard';
import { open, seal, type WebSession } from './session';
import { tenantCredential } from './session-organization';
import { signPayload, verifyPayload } from './signed-payload';
import { canActAsSupplier, supplierActor } from './supplier-commands';
import { fetchSupplier, type SupplierDetail } from './suppliers';
import { requestDigest } from './unresolved-request';

const DOCUMENTS_PATH = '/v1/documents';
const CREDENTIAL_CLASS = 'SUPPLIER_CREDENTIAL';
const MAX_PAGES = 4;
const CURSOR_PURPOSE = 'supplier-credential-options';
const CURSOR_TTL_SECONDS = 15 * 60;
const MAX_CURSOR_LENGTH = 512;
// document-service access/access.ts. A supplier-side role alone need not admit a document read.
const DOCUMENT_ROLES = [
  'SYSTEM_ADMIN',
  'UNION_ADMIN',
  'ORGANIZATION_ADMIN',
  'PROCUREMENT_USER',
  'SUPPLIER',
  'FLEET_MANAGER',
  'TECHNICIAN',
] as const;

const supplierIdSchema = prefixedIdSchema(ID_PREFIXES.supplier);
const documentId = prefixedIdSchema(ID_PREFIXES.document);
const evidenceReference = referenceId().min(1).max(MAX_DOCUMENT_ID_LENGTH);
// document-service content/policy.ts and document/dto.ts
const MAX_CREDENTIAL_BYTES = 10 * 1024 * 1024;
const MAX_FILENAME_LENGTH = 200;
const MAX_OWNER_REFERENCE_LENGTH = 64;
const HISTORIC_STUB_ENGINE = 'no-op-stub';
const filename = z
  .string()
  .refine((value) => value === value.trim())
  .pipe(
    plainText()
      .min(1)
      .max(MAX_FILENAME_LENGTH)
      .regex(/^[^\p{Cc}<>:"|?*\\/]+$/u),
  );
const documentSchema = z
  .strictObject({
    id: documentId,
    organizationId: organizationIdSchema,
    documentClass: z.literal(CREDENTIAL_CLASS),
    status: z.enum(['REGISTERED', 'DELETED']),
    contentType: z.enum(['application/pdf', 'image/jpeg', 'image/png']),
    sizeBytes: z.int().positive().max(MAX_CREDENTIAL_BYTES),
    filename,
    scanState: z.enum(['PENDING', 'NOT_SCANNED', 'CLEAN', 'INFECTED', 'FAILED']),
    scanInspectedContent: z.boolean(),
    scanEngine: referenceId().nullable(),
    scanSignatureVersion: z.string().nullable(),
    scanSignature: z.string().nullable(),
    scanFailureReason: z.string().nullable(),
    quarantinedAt: utcInstant.nullable(),
    scannedAt: utcInstant.nullable(),
    // Finalization records both optional labels together. Neither one proves tenant ownership.
    ownerResourceType: plainText().min(1).max(MAX_OWNER_REFERENCE_LENGTH).nullable(),
    ownerResourceId: referenceId().min(1).max(MAX_OWNER_REFERENCE_LENGTH).nullable(),
    createdAt: utcInstant,
    createdBy: z.string().min(1),
    deletedAt: utcInstant.nullable(),
    deletionReason: z.string().nullable(),
  })
  .refine((row) => (row.ownerResourceType === null) === (row.ownerResourceId === null));
const pageSchema = z.strictObject({
  items: z.array(documentSchema).max(DEFAULT_PAGE_SIZE),
  nextCursor: documentId.nullable(),
});
const pageRequest = z.strictObject({
  capability: z.enum(SUPPLIER_CAPABILITIES).optional(),
  cursor: z.string().min(1).max(MAX_CURSOR_LENGTH).optional(),
});
const cursorPayload = z.strictObject({ target: z.string().min(1).max(MAX_CURSOR_LENGTH) });

interface Continuation {
  readonly key: string;
  readonly capability: SupplierCapability | undefined;
  readonly after: string | null;
}

function resolveContinuation(
  session: WebSession,
  provinceId: string,
  supplierId: string,
  query: unknown,
): Continuation | null {
  const parsed = pageRequest.safeParse(query);
  if (!parsed.success) return null;
  // The signature binds the person, login, acting tenant and expiry. Seal the raw
  // boundary for this deployment, supplier and capability, even when it was filtered out.
  const { cursor, capability } = parsed.data;
  const key = requestDigest(session, CURSOR_PURPOSE, { provinceId, supplierId, capability });
  if (cursor === undefined) return { key, capability, after: null };
  const payload = verifyPayload(session, CURSOR_PURPOSE, cursor, cursorPayload);
  const after = payload && open(payload.target, key, documentId);
  return after ? { key, capability, after } : null;
}

export interface SupplierCredentialOption {
  readonly documentId: string;
  readonly filename: string;
  readonly createdAt: string;
}

export type SupplierCredentialOptionsResult =
  | {
      readonly kind: 'OK';
      readonly data: {
        readonly items: readonly SupplierCredentialOption[];
        /** More documents exist beyond the read budget. Even an empty selection can be partial. */
        readonly truncated: boolean;
        /** Opaque continuation for callers that requested pagination, only while truncated. */
        readonly nextCursor?: string;
      };
    }
  | { readonly kind: 'INVALID_QUERY' }
  | { readonly kind: 'FORBIDDEN' }
  | { readonly kind: 'SUSPENDED' }
  | { readonly kind: 'UNAVAILABLE' };

function supplierStatus(supplier: SupplierDetail): 'ACTIVE' | 'SUSPENDED' | 'UNAVAILABLE' {
  let open = 0;
  for (const episode of supplier.suspensions) {
    if (episode.open !== (episode.reinstatedAt === null)) return 'UNAVAILABLE';
    if (episode.open) open++;
  }
  if (supplier.status === 'ACTIVE' && open === 0) return 'ACTIVE';
  if (supplier.status === 'SUSPENDED' && open === 1) return 'SUSPENDED';
  return 'UNAVAILABLE';
}

// Supplier-service checks every rejection for this capability. Rebuild the set from
// the authorized profile on every window, keeping private history out of the cursor.
function rejectedEvidence(
  supplier: SupplierDetail,
  capability: SupplierCapability | undefined,
): ReadonlySet<string> | null {
  const rejected = new Set<string>();
  if (capability === undefined) return rejected;
  if (supplier.qualifiedFor.includes(capability)) return null;
  for (const qualification of supplier.qualifications) {
    if (qualification.capability !== capability) continue;
    if (qualification.state !== 'REJECTED' || qualification.current) return null;
    for (const item of qualification.evidence) {
      const reference = evidenceReference.safeParse(item.documentId);
      if (!reference.success) return null;
      rejected.add(reference.data);
    }
  }
  return rejected;
}

function selectable(row: z.infer<typeof documentSchema>): boolean {
  return (
    row.status === 'REGISTERED' &&
    row.deletedAt === null &&
    row.deletionReason === null &&
    row.quarantinedAt === null &&
    row.scanState === 'CLEAN' &&
    row.scanInspectedContent &&
    row.scannedAt !== null &&
    row.scanEngine !== null &&
    row.scanEngine !== '' &&
    row.scanEngine.toLowerCase() !== HISTORIC_STUB_ENGINE &&
    row.scanSignature === null &&
    row.scanFailureReason === null
  );
}

async function readOptions(
  session: WebSession,
  organizationId: string,
  rejected: ReadonlySet<string>,
  continuation?: Continuation,
): Promise<SupplierCredentialOptionsResult> {
  const search = new URLSearchParams({
    documentClass: CREDENTIAL_CLASS,
    limit: String(DEFAULT_PAGE_SIZE),
  });
  const items: SupplierCredentialOption[] = [];
  let previous = continuation?.after ?? null;
  for (let page = 0; page < MAX_PAGES; page++) {
    if (previous !== null) search.set('cursor', previous);
    const response = await callGateway<unknown>({
      baseUrl: webServerEnv().API_GATEWAY_URL,
      path: DOCUMENTS_PATH + '?' + search.toString(),
      credential: tenantCredential(session),
    });
    const parsed = pageSchema.safeParse(response.data);
    if (!parsed.success) return { kind: 'UNAVAILABLE' };
    const { items: rows, nextCursor } = parsed.data;
    // Validate the entire descending stream, including rows the picker will never display.
    for (const row of rows) {
      if (row.organizationId !== organizationId || (previous !== null && row.id >= previous)) {
        return { kind: 'UNAVAILABLE' };
      }
      previous = row.id;
      if (!rejected.has(row.id) && selectable(row)) {
        items.push({ documentId: row.id, filename: row.filename, createdAt: row.createdAt });
      }
    }
    if (nextCursor === null) return { kind: 'OK', data: { items, truncated: false } };
    // The last raw row can be unselectable. Its id stays in this server-side traversal.
    if (rows.length !== DEFAULT_PAGE_SIZE || nextCursor !== previous)
      return { kind: 'UNAVAILABLE' };
  }
  const data = { items, truncated: true };
  if (!continuation || previous === null) return { kind: 'OK', data };
  const nextCursor = signPayload(
    session,
    CURSOR_PURPOSE,
    { target: seal(previous, continuation.key) },
    CURSOR_TTL_SECONDS,
  );
  return { kind: 'OK', data: { ...data, nextCursor } };
}

/**
 * Server-side picker for the applicant's own supplier profile. Resolve authority afresh on
 * every read. A selectable document is scan-ready only. Qualification submission (including
 * during suspension) and evidence reuse remain decisions of supplier-service.
 * Pass { capability } to exclude that capability's rejected evidence, or {} for all
 * scan-ready credentials. Repeat the same scope with cursor: data.nextCursor to resume.
 * Omitting the query keeps the single-window picker response free of continuation tokens.
 */
export async function fetchSupplierCredentialOptions(
  supplierId: string,
  query?: z.input<typeof pageRequest>,
): Promise<SupplierCredentialOptionsResult> {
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
      !canActAsSupplier(actor, actor.organizationId) ||
      !rolesGuardAdmits(actor.roles, DOCUMENT_ROLES)
    ) {
      return { kind: 'FORBIDDEN' };
    }
    const profile = currentReviewProfile();
    if (!profile) return { kind: 'UNAVAILABLE' };
    if (
      !(profile.modules.includes('parts') || profile.modules.includes('procurement')) ||
      !provinceApiEnabled('/v1/suppliers') ||
      !provinceApiEnabled(DOCUMENTS_PATH)
    ) {
      return { kind: 'FORBIDDEN' };
    }
    if (!supplierIdSchema.safeParse(supplierId).success) return { kind: 'INVALID_QUERY' };
    const continuation =
      query === undefined
        ? undefined
        : resolveContinuation(session, profile.provinceId, supplierId, query);
    if (continuation === null) return { kind: 'INVALID_QUERY' };
    const supplier = await fetchSupplier(session, supplierId);
    if (supplier.kind !== 'OK') {
      if (
        supplier.kind === 'FORBIDDEN' ||
        supplier.kind === 'NOT_FOUND' ||
        (supplier.kind === 'UNAVAILABLE' && supplier.status === 401)
      ) {
        return { kind: 'FORBIDDEN' };
      }
      return { kind: 'UNAVAILABLE' };
    }
    if (supplier.data.id !== supplierId) return { kind: 'UNAVAILABLE' };
    if (!canActAsSupplier(actor, supplier.data.organizationId)) return { kind: 'FORBIDDEN' };
    const status = supplierStatus(supplier.data);
    if (status !== 'ACTIVE') return { kind: status };
    const rejected = rejectedEvidence(supplier.data, continuation?.capability);
    if (rejected === null) return { kind: 'UNAVAILABLE' };
    return await readOptions(session, actor.organizationId, rejected, continuation);
  } catch (error) {
    if (error instanceof GatewayRequestError && [401, 403, 404].includes(error.status)) {
      return { kind: 'FORBIDDEN' };
    }
    return { kind: 'UNAVAILABLE' };
  }
}
