import { createHash, createHmac, randomUUID } from 'node:crypto';
import {
  amountMinorSchema,
  organizationIdSchema,
  plainText,
  quotationSubmittedPayloadSchema,
} from '@rasta/contracts';
import { EncryptJWT, jwtDecrypt } from 'jose';
import { z } from 'zod';
import { webServerEnv } from './env';
import { callGateway, GatewayRequestError } from './gateway';
import { pageHref, type PageParamsResult } from './page-context';
import { tokenPerson } from './realm-roles';
import { rfqEnabled } from './rfq-capability';
import type { WebSession } from './session';
import { sessionAuthority, tenantCredential } from './session-organization';

export const INBOX_PATH = '/procurement/discovery/approvals';
const LIST = '/v1/purchase-order-approvals';
const EXCLUDED = new Set(['SUPPLIER', 'SYSTEM_ADMIN', 'AUDITOR']);
const PAGE_SIZE = 20;
const MAX_STEPS = 20;
const MAX_QUANTITY = 2_147_483_647;
const MAX_JUSTIFICATION = 2000;
const approvalId = z.string().regex(/^POA_[0-7][0-9A-HJKMNP-TV-Z]{25}$/);
const cursor = z.strictObject({ approvalId, organizationId: organizationIdSchema });
type Cursor = z.infer<typeof cursor>;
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
type Inbox =
  | {
      kind: 'OK';
      items: (Approval & { refreshHref: string })[];
      nextHref: string | null;
      first: boolean;
    }
  | { kind: 'UNAVAILABLE'; correlationId: string }
  | { kind: 'FORBIDDEN' | 'EXPIRED' | 'STALE' };

// ADR-070 §6. The buyer position is confidential and never chooses the acting authority.
const HEADER = { alg: 'dir', enc: 'A256GCM' };
const link = z.string().min(1).max(1024);
const query = z.union([
  z.strictObject({ cursor: link.optional() }),
  z.strictObject({ refresh: link }),
]);
const selection = z.strictObject({ approvalId, fingerprint: z.string().regex(/^[0-9a-f]{64}$/) });

function linkKey(session: WebSession, authority: string, actorId: string): Buffer {
  return createHmac('sha256', webServerEnv().WEB_SESSION_SECRET)
    .update(JSON.stringify([LIST, authority, actorId, session.subject, session.csrfToken]))
    .digest();
}

async function readLink(
  token: string,
  key: Buffer,
  claim: 'position' | 'selection',
): Promise<unknown> {
  try {
    const { payload } = await jwtDecrypt(token, key, {
      keyManagementAlgorithms: [HEADER.alg],
      contentEncryptionAlgorithms: [HEADER.enc],
      requiredClaims: ['exp'],
    });
    return payload[claim];
  } catch {
    return null;
  }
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
): Promise<Approval & { refreshHref: string }> {
  const refresh = await new EncryptJWT({
    selection: { approvalId: approval.approvalId, fingerprint: fingerprint(approval) },
  })
    .setProtectedHeader(HEADER)
    .setExpirationTime(session.accessTokenExpiresAt)
    .encrypt(key);
  return { ...approval, refreshHref: pageHref(session, INBOX_PATH, { refresh }) };
}

export async function readApproverInbox(
  session: WebSession,
  context: PageParamsResult,
): Promise<Inbox> {
  const authority = sessionAuthority(session);
  const person = tokenPerson(session.accessToken);
  if (
    !rfqEnabled() ||
    !authority?.organizationId ||
    !person?.platformUser ||
    !person.actorId ||
    authority.roles.some((role) => EXCLUDED.has(role))
  )
    return { kind: 'FORBIDDEN' };

  const params = query.safeParse(context.params);
  if (context.kind === 'rejected' || !params.success) return { kind: 'EXPIRED' };
  const key = linkKey(session, authority.organizationId, person.actorId);
  const correlationId = randomUUID();
  const request = {
    correlationId,
    baseUrl: webServerEnv().API_GATEWAY_URL,
    credential: tenantCredential(session),
  };

  try {
    if ('refresh' in params.data) {
      const selected = selection.safeParse(await readLink(params.data.refresh, key, 'selection'));
      if (!selected.success) return { kind: 'EXPIRED' };
      const { data } = await callGateway<unknown>({
        ...request,
        path: LIST + '/' + selected.data.approvalId,
      });
      const detail = item.safeParse(data);
      if (!detail.success || !safeTerms(detail.data.terms, person.memberships))
        return { kind: 'UNAVAILABLE', correlationId };
      if (fingerprint(detail.data) !== selected.data.fingerprint) return { kind: 'STALE' };
      return {
        kind: 'OK',
        items: [await withRefresh(session, key, detail.data)],
        nextHref: null,
        first: false,
      };
    }
    let after: Cursor | null = null;
    if (params.data.cursor) {
      const position = cursor.safeParse(await readLink(params.data.cursor, key, 'position'));
      if (!position.success) return { kind: 'EXPIRED' };
      after = position.data;
    }
    const { data } = await callGateway<unknown>({
      ...request,
      path: after ? LIST + '?' + new URLSearchParams(after) : LIST,
    });
    const parsed = page.safeParse(data);
    if (!parsed.success) return { kind: 'UNAVAILABLE', correlationId };
    const { items, nextCursor } = parsed.data;
    let previous = after;
    for (const { approvalId, terms } of items) {
      if (
        !safeTerms(terms, person.memberships) ||
        (previous &&
          (approvalId < previous.approvalId ||
            (approvalId === previous.approvalId &&
              terms.organizationId <= previous.organizationId)))
      ) {
        return { kind: 'UNAVAILABLE', correlationId };
      }
      previous = { approvalId, organizationId: terms.organizationId };
    }
    let nextHref = null;
    if (nextCursor) {
      if (
        !items.length ||
        nextCursor.approvalId !== previous?.approvalId ||
        nextCursor.organizationId !== previous.organizationId
      )
        return { kind: 'UNAVAILABLE', correlationId };
      const encrypted = await new EncryptJWT({ position: nextCursor })
        .setProtectedHeader(HEADER)
        .setExpirationTime(session.accessTokenExpiresAt)
        .encrypt(key);
      nextHref = pageHref(session, INBOX_PATH, { cursor: encrypted });
    }
    const rows = await Promise.all(items.map((entry) => withRefresh(session, key, entry)));
    return { kind: 'OK', items: rows, nextHref, first: !after };
  } catch (error) {
    if ('refresh' in params.data && error instanceof GatewayRequestError && error.status === 404)
      return { kind: 'STALE' };
    if (error instanceof GatewayRequestError && [401, 403, 404].includes(error.status))
      return { kind: 'FORBIDDEN' };
    return { kind: 'UNAVAILABLE', correlationId };
  }
}
