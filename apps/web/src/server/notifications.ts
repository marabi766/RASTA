import { z } from 'zod';

import { webServerEnv } from './env';
import { callGateway } from './gateway';
import type { WebSession } from './session';
import { actingOrganizationId, tenantCredential } from './session-organization';

const INBOX_LIMIT = 100;
export const notificationId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const inbox = z
  .object({
    items: z
      .array(
        z.object({
          id: notificationId,
          state: z.enum(['READ', 'UNREAD']),
          title: z.string(),
          body: z.string(),
          severity: z.enum(['INFO', 'WARNING', 'CRITICAL']),
          createdAt: z.iso.datetime({ offset: true }),
        }),
      )
      .max(INBOX_LIMIT),
    hasMore: z.boolean(),
    nextCursor: z.string().min(1).nullable(),
  })
  .refine(
    ({ items, hasMore, nextCursor }) =>
      new Set(items.map((item) => item.id)).size === items.length &&
      (hasMore ? items.length === INBOX_LIMIT && nextCursor !== null : nextCursor === null),
  )
  .transform(({ items, hasMore }) => ({ items, hasMore }));

export async function personalInbox(
  session: WebSession,
  unreadOnly = false,
): Promise<z.infer<typeof inbox> | null> {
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
    return result;
  } catch {
    return null;
  }
}
