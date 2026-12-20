import {
  ID_PREFIXES,
  RETURN_REQUEST_AGGREGATE,
  assetIdSchema,
  prefixedIdSchema,
  returnResolvedPayloadSchema,
} from '@rasta/contracts';
import { z } from 'zod';

import { webServerEnv } from './env';
import { callGateway } from './gateway';
import { RETURN_ORDER_ID_PATTERN } from './returns';
import type { WebSession } from './session';
import { actingOrganizationId, tenantCredential } from './session-organization';

const INBOX_LIMIT = 100;
export const notificationId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const message = z.object({
  id: notificationId,
  state: z.enum(['READ', 'UNREAD']),
  title: z.string(),
  body: z.string(),
  severity: z.enum(['INFO', 'WARNING', 'CRITICAL']),
  createdAt: z.iso.datetime({ offset: true }),
});
const notification = message.extend({
  subjectType: z.unknown().optional(),
  subjectId: z.unknown().optional(),
  actionPath: z.unknown().optional(),
});
const claimId = prefixedIdSchema(ID_PREFIXES.insuranceClaim);
const CLAIM_PATH = /^\/assets\/([^/#]+)#insurance-claims$/;
type InboxItem = z.infer<typeof message> & {
  orderId?: string;
  returnId?: string;
  claimAssetId?: string;
};

// Keep an invalid destination inert without losing the notification or its read state.
function inboxItem({
  subjectType,
  subjectId,
  actionPath,
  ...item
}: z.infer<typeof notification>): InboxItem {
  if (
    subjectType === 'Order' &&
    typeof subjectId === 'string' &&
    RETURN_ORDER_ID_PATTERN.test(subjectId) &&
    actionPath === `/orders/${subjectId}`
  ) {
    return { ...item, orderId: subjectId };
  }
  if (subjectType === RETURN_REQUEST_AGGREGATE) {
    const id = returnResolvedPayloadSchema.shape.returnRequestId.safeParse(subjectId);
    if (id.success && actionPath === `/returns/${id.data}`) {
      return { ...item, returnId: id.data };
    }
  }
  if (
    subjectType === 'InsuranceClaim' &&
    claimId.safeParse(subjectId).success &&
    typeof actionPath === 'string'
  ) {
    const asset = assetIdSchema.safeParse(CLAIM_PATH.exec(actionPath)?.[1]);
    if (asset.success) return { ...item, claimAssetId: asset.data };
  }
  return item;
}

const inbox = z
  .object({
    items: z.array(notification).max(INBOX_LIMIT),
    hasMore: z.boolean(),
    nextCursor: z.string().min(1).nullable(),
  })
  .refine(
    ({ items, hasMore, nextCursor }) =>
      new Set(items.map((item) => item.id)).size === items.length &&
      (hasMore ? items.length === INBOX_LIMIT && nextCursor !== null : nextCursor === null),
  );

export async function personalInbox(
  session: WebSession,
  unreadOnly = false,
): Promise<{ items: InboxItem[]; hasMore: boolean } | null> {
  if (!actingOrganizationId(session)) return null;
  try {
    const query = new URLSearchParams({ limit: String(INBOX_LIMIT) });
    if (unreadOnly) query.set('state', 'UNREAD');
    const response = await callGateway<unknown>({
      baseUrl: webServerEnv().API_GATEWAY_URL,
      path: '/v1/notifications?' + query.toString(),
      credential: tenantCredential(session),
    });
    const result = inbox.parse(response.data);
    if (unreadOnly && result.items.some((item) => item.state !== 'UNREAD')) return null;
    return { items: result.items.map(inboxItem), hasMore: result.hasMore };
  } catch {
    return null;
  }
}
