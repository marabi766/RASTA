import { z } from 'zod';
import type { ReadResult } from './assets';
import { webServerEnv } from './env';
import { callGateway, GatewayRequestError } from './gateway';
import { aggregationSchema } from './demands';
import { discoveryViews } from './rfq-capability';
import { discoveryCursorSchema, hasConsistentRfqLink } from './rfq-links';
import type { WebSession } from './session';
import { actingOrganizationId, tenantCredential } from './session-organization';

// Keep the window snapshot, never the buyer's free-text reason on the list.
const item = aggregationSchema.transform((row) => ({
  id: row.id,
  organizationId: row.organizationId,
  productId: row.productId,
  status: row.status,
  openedAt: row.openedAt,
  closesAt: row.closesAt,
  totalQuantity: row.totalQuantity,
  demandCount: row.demandCount,
  extensionCount: row.extensionCount,
  setting: row.setting,
  rfqId: row.rfqId,
}));
const page = z.object({ items: z.array(item), nextCursor: discoveryCursorSchema.nullable() });
export type AggregationDiscoveryPage = z.infer<typeof page>;

export async function fetchAggregations(
  session: WebSession,
  cursor?: string,
  status?: 'OPEN',
): Promise<ReadResult<AggregationDiscoveryPage>> {
  const organizationId = actingOrganizationId(session);
  if (!organizationId) return { kind: 'NOT_FOUND' };
  const views = discoveryViews(session);
  if (!views.includes('aggregations')) return { kind: 'FORBIDDEN' };
  const canReadRfq = views.includes('buyer');
  const query = new URLSearchParams({ limit: '20' });
  if (status !== undefined) query.set('status', status);
  if (cursor) query.set('cursor', cursor);
  try {
    const response = await callGateway<unknown>({
      baseUrl: webServerEnv().API_GATEWAY_URL,
      path: `/v1/aggregations?${query}`,
      credential: tenantCredential(session),
    });
    const parsed = page.safeParse(response.data);
    if (
      !parsed.success ||
      parsed.data.nextCursor === cursor ||
      parsed.data.items.some(
        (row) =>
          row.organizationId !== organizationId ||
          (status !== undefined && row.status !== status) ||
          !hasConsistentRfqLink(row, canReadRfq),
      )
    )
      return { kind: 'MALFORMED', correlationId: response.correlationId };
    if (!canReadRfq) {
      for (const window of parsed.data.items) window.rfqId = null;
    }
    return { kind: 'OK', data: parsed.data };
  } catch (error) {
    if (!(error instanceof GatewayRequestError)) throw error;
    if (error.status === 403) return { kind: 'FORBIDDEN' };
    if (error.status === 404) return { kind: 'NOT_FOUND' };
    return { kind: 'UNAVAILABLE', status: error.status, correlationId: error.correlationId };
  }
}
