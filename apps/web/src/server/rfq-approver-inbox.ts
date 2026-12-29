import { createHash, createHmac, randomUUID } from 'node:crypto';
import { refuseAlteredEnvironment } from '@rasta/config';
import {
  amountMinorSchema,
  organizationIdSchema,
  plainText,
  quotationSubmittedPayloadSchema,
} from '@rasta/contracts';
import { EncryptJWT, jwtDecrypt, type JWTPayload } from 'jose';
import { z } from 'zod';
import { CONTEXT_PARAM } from '@/lib/page-context';
import type { SessionRefusal } from '@/lib/session-refusal';
import { CSRF_FIELD, verifyCsrf } from './csrf';
import { webServerEnv } from './env';
import { callGateway, GatewayRequestError } from './gateway';
import {
  pageContext,
  pageHref,
  pageParamsWithContext,
  type PageParamsResult,
} from './page-context';
import { tokenPerson } from './realm-roles';
import type { ApproverTransport } from './rfq-approver-transport';
import { rfqEnabled } from './rfq-capability';
import type { WebSession } from './session';
import { sessionAuthority, tenantCredential } from './session-organization';
import { isBoundSubmissionId, mintSubmissionId } from './submission';
import { writeThroughGateway } from './write';

export const INBOX_PATH = '/procurement/discovery/approvals';
const INBOX_QUERY_PREFIX = INBOX_PATH + '?';
const MAX_HREF_LENGTH = 2048;
const continuationHref = z.string().max(MAX_HREF_LENGTH).startsWith(INBOX_QUERY_PREFIX);
const LIST = '/v1/purchase-order-approvals';
const RETRYABLE_READ_STATUSES = new Set([408, 429]);
const EXCLUDED = new Set(['SUPPLIER', 'SYSTEM_ADMIN', 'AUDITOR']);
const PAGE_SIZE = 20;
const MAX_STEPS = 20;
const MAX_QUANTITY = 2_147_483_647;
const MAX_JUSTIFICATION = 2000;
const REVIEW_RECORDED = 204;
const approvalId = z.string().regex(/^POA_[0-7][0-9A-HJKMNP-TV-Z]{25}$/);
const cursor = z.strictObject({ approvalId, organizationId: organizationIdSchema });
type Cursor = z.infer<typeof cursor>;
const MAX_BUYER_LENGTH = 52;
const MAX_RFQ_LENGTH = 30;
const fragment = z.string().regex(/^[A-Z0-9_-]*$/);
export const approvalFilters = z.strictObject({
  buyer: fragment.max(MAX_BUYER_LENGTH),
  rfq: fragment.max(MAX_RFQ_LENGTH),
});
type ApprovalFilters = z.infer<typeof approvalFilters>;
const quotation = quotationSubmittedPayloadSchema.shape;
const item = z.strictObject({
  approvalId,
  currentStepOrder: z.int().positive().max(MAX_STEPS),
  terms: z.strictObject({
    organizationId: organizationIdSchema,
    rfqId: quotation.rfqId,
    rfqVersion: z.int().positive(),
    quotationId: quotation.quotationId,
    revision: z.int().positive(),
    supplierOrganizationId: organizationIdSchema,
    quantity: z.int().positive().max(MAX_QUANTITY),
    unitPriceMinor: amountMinorSchema.regex(/^[1-9][0-9]*$/),
    amountMinor: amountMinorSchema,
    rank: z.int().positive(),
    tied: z.boolean(),
    matrixDigest: z.string().regex(/^[0-9a-f]{64}$/),
    justification: plainText()
      .min(1)
      .refine((t) => Array.from(t).length <= MAX_JUSTIFICATION)
      .nullable(),
  }),
});
const page = z.strictObject({ items: z.array(item).max(PAGE_SIZE), nextCursor: cursor.nullable() });
type Approval = z.infer<typeof item>;
type DetailLinks = { refreshHref: string; returnHref: string };
type Inbox =
  | {
      kind: 'OK';
      items: (Approval & { refreshHref: string; review?: string })[];
      nextHref: string | null;
      previousHref?: string;
      firstHref?: string;
      filters?: ApprovalFilters & { clearHref: string };
      returnHref: string | null;
      first: boolean;
    }
  | { kind: 'STALE'; returnHref: string }
  | { kind: 'UNAVAILABLE'; correlationId: string; recovery?: DetailLinks }
  | { kind: 'FORBIDDEN' | 'EXPIRED' };

// ADR-070 §6. The buyer position is confidential and never chooses the acting authority.
const HEADER = { alg: 'dir', enc: 'A256GCM' };
const link = z.string().min(1).max(1024);
// Keep one search window of page starts, never rows or nested continuation links.
const MAX_PRIOR_POSITIONS = 3;
const positionPayload = z.strictObject({
  position: cursor.nullable(),
  previous: z.array(cursor).max(MAX_PRIOR_POSITIONS).prefault([]),
  filters: approvalFilters.optional(),
  exp: z.int().positive(),
});
type Position = z.infer<typeof positionPayload>;
// A selection wraps one encrypted cursor and still fits the inbox URL budget.
const MAX_REFRESH_LENGTH = 1792;
const query = z.union([
  z.strictObject({ cursor: link.optional() }),
  z.strictObject({ refresh: z.string().min(1).max(MAX_REFRESH_LENGTH) }),
]);
const selection = z.strictObject({
  approvalId,
  fingerprint: z.string().regex(/^[0-9a-f]{64}$/),
  submissionId: z.string(),
});
const refreshSelection = selection.extend({ inboxCursor: link.optional() });
const confirmation = z.strictObject({
  [CSRF_FIELD]: z.string(),
  review: link,
  confirmed: z.literal('yes'),
});

type Scope = { key: Buffer; memberships: readonly string[] };
export function approverScope(session: WebSession): Scope | null {
  const authority = sessionAuthority(session);
  const person = tokenPerson(session.accessToken);
  if (
    !rfqEnabled() ||
    !authority?.organizationId ||
    !person?.platformUser ||
    !person.actorId ||
    authority.roles.some((role) => EXCLUDED.has(role))
  )
    return null;
  const key = createHmac('sha256', webServerEnv().WEB_SESSION_SECRET)
    .update(
      JSON.stringify([
        LIST,
        authority.organizationId,
        [...new Set(authority.roles)].sort(),
        person.actorId,
        session.subject,
        session.csrfToken,
      ]),
    )
    .digest();
  return { key, memberships: person.memberships };
}

async function readLink(token: string, key: Buffer): Promise<JWTPayload | null> {
  try {
    const { payload } = await jwtDecrypt(token, key, {
      keyManagementAlgorithms: [HEADER.alg],
      contentEncryptionAlgorithms: [HEADER.enc],
      requiredClaims: ['exp'],
    });
    return payload;
  } catch {
    return null;
  }
}

async function readPosition(token: string, key: Buffer): Promise<Position | null> {
  const position = positionPayload.safeParse(await readLink(token, key));
  return position.success ? position.data : null;
}

async function sealPosition(key: Buffer, { exp, ...claims }: Position): Promise<string> {
  return new EncryptJWT(claims).setProtectedHeader(HEADER).setExpirationTime(exp).encrypt(key);
}

// Approval IDs are buyer-scoped. Bind the entire schema-parsed, immutable round
// (including buyer and step) without carrying a copy of the terms in the link.
function fingerprint(approval: Approval): string {
  return createHash('sha256').update(JSON.stringify(approval)).digest('hex');
}

function safeTerms(terms: Approval['terms'], memberships: readonly string[]): boolean {
  return (
    !memberships.includes(terms.supplierOrganizationId) &&
    (BigInt(terms.unitPriceMinor) * BigInt(terms.quantity)).toString() === terms.amountMinor
  );
}

async function withRefresh(
  session: WebSession,
  key: Buffer,
  approval: Approval,
  inboxCursor: string | undefined,
): Promise<Approval & { refreshHref: string }> {
  // Reloading the same selection after a lost reply must preserve its key.
  // Only the distinct review claim issued after a fresh detail read can write.
  const refresh = await new EncryptJWT({
    selection: {
      approvalId: approval.approvalId,
      fingerprint: fingerprint(approval),
      submissionId: mintSubmissionId(session),
      inboxCursor,
    },
  })
    .setProtectedHeader(HEADER)
    .setExpirationTime(session.accessTokenExpiresAt)
    .encrypt(key);
  return { ...approval, refreshHref: pageHref(session, INBOX_PATH, { refresh }) };
}

async function readDetail(
  session: WebSession,
  selected: z.infer<typeof selection>,
  memberships: readonly string[],
  correlationId: string,
): Promise<Approval | 'STALE' | 'UNAVAILABLE'> {
  const { data } = await callGateway<unknown>({
    correlationId,
    baseUrl: webServerEnv().API_GATEWAY_URL,
    credential: tenantCredential(session),
    path: LIST + '/' + selected.approvalId,
  });
  const detail = item.safeParse(data);
  if (!detail.success || !safeTerms(detail.data.terms, memberships)) return 'UNAVAILABLE';
  return fingerprint(detail.data) === selected.fingerprint ? detail.data : 'STALE';
}

// pageHref omits the tag for an empty query. The inbox requires it even on first entry.
export function approverInboxHref(session: WebSession): string {
  const query = new URLSearchParams({ [CONTEXT_PARAM]: pageContext(session) });
  return INBOX_QUERY_PREFIX + query.toString();
}

export async function readApproverContinuation(
  session: WebSession,
  href: string,
  filters: ApprovalFilters,
): Promise<Inbox | { kind: 'INVALID' }> {
  if (!continuationHref.safeParse(href).success) return { kind: 'INVALID' };
  const params = new URLSearchParams(href.slice(INBOX_QUERY_PREFIX.length));
  // Require exactly one tag and one position before converting repeated keys to a record.
  if (params.size !== 2 || !params.has(CONTEXT_PARAM) || !params.get('cursor'))
    return { kind: 'EXPIRED' };
  const context = await pageParamsWithContext(session, Object.fromEntries(params));
  if (context.kind !== 'valid') return { kind: 'EXPIRED' };
  return readApproverInbox(session, context, { search: filters });
}

export async function readApproverInbox(
  session: WebSession,
  context: PageParamsResult,
  { search, transport }: { search?: ApprovalFilters; transport?: ApproverTransport | null } = {},
): Promise<Inbox> {
  const scope = approverScope(session);
  if (!scope) return { kind: 'FORBIDDEN' };

  const params = query.safeParse(context.params);
  if (context.kind === 'rejected' || !params.success) return { kind: 'EXPIRED' };
  const { key, memberships } = scope;
  const correlationId = randomUUID();
  let recovery: DetailLinks | undefined;

  try {
    if ('refresh' in params.data) {
      const selected = refreshSelection.safeParse(
        (await readLink(params.data.refresh, key))?.['selection'],
      );
      if (!selected.success) return { kind: 'EXPIRED' };
      // The incoming position can expire before a renewed session's selection.
      // Keep navigation out of the review and decision proofs.
      const { inboxCursor, ...step } = selected.data;
      if (inboxCursor && !(await readPosition(inboxCursor, key))) return { kind: 'EXPIRED' };
      const returnHref = inboxCursor
        ? pageHref(session, INBOX_PATH, { cursor: inboxCursor })
        : approverInboxHref(session);
      // Reuse the validated selection, including its original expiry and submission ID.
      const refreshHref = pageHref(session, INBOX_PATH, { refresh: params.data.refresh });
      recovery = { refreshHref, returnHref };
      const detail = await readDetail(session, step, memberships, correlationId);
      if (detail === 'UNAVAILABLE') return { kind: 'UNAVAILABLE', correlationId };
      if (detail === 'STALE') return { kind: 'STALE', returnHref };
      const review = transport
        ? await new EncryptJWT({ review: step })
            .setProtectedHeader(HEADER)
            .setExpirationTime(session.accessTokenExpiresAt)
            .encrypt(key)
        : undefined;
      return {
        kind: 'OK',
        items: [{ ...detail, refreshHref, ...(review && { review }) }],
        nextHref: null,
        returnHref,
        first: false,
      };
    }
    const inboxCursor = params.data.cursor;
    const incoming = inboxCursor ? await readPosition(inboxCursor, key) : null;
    if (inboxCursor && !incoming) return { kind: 'EXPIRED' };
    const after = incoming?.position ?? null;
    if (search && !after) return { kind: 'EXPIRED' };
    const { data } = await callGateway<unknown>({
      correlationId,
      baseUrl: webServerEnv().API_GATEWAY_URL,
      credential: tenantCredential(session),
      path: after ? LIST + '?' + new URLSearchParams(after) : LIST,
    });
    const parsed = page.safeParse(data);
    if (!parsed.success) return { kind: 'UNAVAILABLE', correlationId };
    const { items, nextCursor } = parsed.data;
    let previous = after;
    for (const { approvalId, terms } of items) {
      if (
        !safeTerms(terms, memberships) ||
        (previous &&
          (approvalId < previous.approvalId ||
            (approvalId === previous.approvalId &&
              terms.organizationId <= previous.organizationId)))
      ) {
        return { kind: 'UNAVAILABLE', correlationId };
      }
      previous = { approvalId, organizationId: terms.organizationId };
    }
    if (
      nextCursor &&
      (!items.length ||
        nextCursor.approvalId !== previous?.approvalId ||
        nextCursor.organizationId !== previous.organizationId)
    )
      return { kind: 'UNAVAILABLE', correlationId };

    // Only carry an explicitly submitted search. Never send its fragments to the gateway.
    const history = incoming?.previous ?? [];
    const filters = search ?? incoming?.filters;
    const exp = Math.min(
      incoming?.exp ?? session.accessTokenExpiresAt,
      session.accessTokenExpiresAt,
    );
    async function href(
      position: Cursor | null,
      previous: Cursor[],
      criteria?: ApprovalFilters,
    ): Promise<string> {
      const token = await sealPosition(key, { position, previous, filters: criteria, exp });
      return pageHref(session, INBOX_PATH, { cursor: token });
    }
    const nextHref = nextCursor
      ? await href(
          nextCursor,
          after ? [...history, after].slice(-MAX_PRIOR_POSITIONS) : [],
          filters,
        )
      : null;
    const prior = history.at(-1);
    const previousHref = prior ? await href(prior, history.slice(0, -1), filters) : undefined;
    const firstHref = after && filters ? await href(null, [], filters) : undefined;
    const restored = filters && {
      ...filters,
      clearHref: after ? await href(after, history) : approverInboxHref(session),
    };
    const origin = search
      ? await sealPosition(key, { position: after, previous: history, filters, exp })
      : inboxCursor;
    const rows = await Promise.all(items.map((entry) => withRefresh(session, key, entry, origin)));
    return {
      kind: 'OK',
      items: rows,
      nextHref,
      previousHref,
      firstHref,
      filters: restored,
      returnHref: null,
      first: !after,
    };
  } catch (error) {
    if (error instanceof GatewayRequestError) {
      const { status } = error;
      if (recovery && status === 404) return { kind: 'STALE', returnHref: recovery.returnHref };
      if ([401, 403, 404].includes(status)) return { kind: 'FORBIDDEN' };
      const transient = RETRYABLE_READ_STATUSES.has(status) || (status >= 500 && status < 600);
      if (recovery && transient) return { kind: 'UNAVAILABLE', correlationId, recovery };
    }
    return { kind: 'UNAVAILABLE', correlationId };
  }
}

export type ObservationResult =
  | { kind: 'REFUSED'; reason: SessionRefusal }
  | { kind: 'RECORDED' }
  | { kind: 'UNAVAILABLE' }
  | { kind: 'UNKNOWN_OUTCOME' };

export async function recordApprovalReview(
  session: WebSession,
  form: FormData,
  transport: ApproverTransport | null,
): Promise<ObservationResult> {
  if (!transport || !(form instanceof FormData) || !verifyCsrf(session, form).ok)
    return { kind: 'UNAVAILABLE' };
  const input = confirmation.safeParse(Object.fromEntries(form));
  if (!input.success || [...form.keys()].length !== Object.keys(confirmation.shape).length)
    return { kind: 'UNAVAILABLE' };
  const scope = approverScope(session);
  if (!scope) return { kind: 'UNAVAILABLE' };
  const proof = selection.safeParse((await readLink(input.data.review, scope.key))?.['review']);
  if (!proof.success || !isBoundSubmissionId(proof.data.submissionId, session))
    return { kind: 'UNAVAILABLE' };

  // Recheck the live step and all terms. Never post amounts or identifiers from form fields.
  let detail: Awaited<ReturnType<typeof readDetail>>;
  try {
    detail = await readDetail(session, proof.data, scope.memberships, randomUUID());
  } catch {
    return { kind: 'UNAVAILABLE' };
  }
  if (typeof detail === 'string') return { kind: 'UNAVAILABLE' };

  // The shared writer also accepts other empty 2xx replies.
  const { fetchImpl } = transport;
  let recorded = false;
  const result = await writeThroughGateway(session, {
    path: LIST + '/' + detail.approvalId + '/observation',
    body: detail,
    submissionId: proof.data.submissionId,
    mapping: { paths: {} },
    schema: z.undefined(),
    fetchImpl: async (url, init) => {
      refuseAlteredEnvironment(fetchImpl);
      const response = await fetchImpl(url, init);
      recorded = response.status === REVIEW_RECORDED;
      return response;
    },
  });
  if (result.kind === 'CREATED' && recorded) return { kind: 'RECORDED' };
  return result.kind === 'CREATED' ||
    result.kind === 'UNKNOWN_OUTCOME' ||
    result.kind === 'IN_PROGRESS'
    ? { kind: 'UNKNOWN_OUTCOME' }
    : { kind: 'UNAVAILABLE' };
}
