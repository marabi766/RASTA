import { createHmac, randomUUID } from 'node:crypto';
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
type Inbox =
  | { kind: 'OK'; items: z.infer<typeof item>[]; nextHref: string | null; first: boolean }
  | { kind: 'UNAVAILABLE'; correlationId: string }
  | { kind: 'FORBIDDEN' | 'EXPIRED' };

// ADR-070 §6. The buyer position is confidential and never chooses the acting authority.
const HEADER = { alg: 'dir', enc: 'A256GCM' };
const query = z.strictObject({ cursor: z.string().min(1).max(1024).optional() });

function cursorKey(session: WebSession, authority: string, actorId: string): Buffer {
  return createHmac('sha256', webServerEnv().WEB_SESSION_SECRET)
    .update(JSON.stringify([LIST, authority, actorId, session.subject, session.csrfToken]))
    .digest();
}

async function readCursor(token: string, key: Buffer): Promise<Cursor | null> {
  try {
    const { payload } = await jwtDecrypt(token, key, {
      keyManagementAlgorithms: [HEADER.alg],
      contentEncryptionAlgorithms: [HEADER.enc],
      requiredClaims: ['exp'],
    });
    return cursor.parse(payload.position);
  } catch {
    return null;
  }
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
  const key = cursorKey(session, authority.organizationId, person.actorId);
  const token = params.data.cursor;
  const after = token ? await readCursor(token, key) : null;
  if (token && !after) return { kind: 'EXPIRED' };
  const correlationId = randomUUID();

  try {
    const { data } = await callGateway<unknown>({
      correlationId,
      baseUrl: webServerEnv().API_GATEWAY_URL,
      path: after ? LIST + '?' + new URLSearchParams(after) : LIST,
      credential: tenantCredential(session),
    });
    const parsed = page.safeParse(data);
    if (!parsed.success) return { kind: 'UNAVAILABLE', correlationId };
    const { items, nextCursor } = parsed.data;
    let previous = after;
    for (const { approvalId, terms } of items) {
      if (
        person.memberships.includes(terms.supplierOrganizationId) ||
        (BigInt(terms.unitPriceMinor) * BigInt(terms.quantity)).toString() !== terms.amountMinor ||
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
    return { kind: 'OK', items, nextHref, first: !after };
  } catch (error) {
    if (error instanceof GatewayRequestError && [401, 403, 404].includes(error.status))
      return { kind: 'FORBIDDEN' };
    return { kind: 'UNAVAILABLE', correlationId };
  }
}
