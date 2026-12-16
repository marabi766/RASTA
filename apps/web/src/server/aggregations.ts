import { z } from 'zod';
import type { ReadResult } from './assets';
import { webServerEnv } from './env';
import { callGateway, GatewayRequestError } from './gateway';
import { utcInstant } from './instant';
import type { WebSession } from './session';
import { actingOrganizationId, tenantCredential } from './session-organization';

// Only fields displayed by discovery; private reasons and settings are discarded.
const item = z.object({
  id: z.string().min(1),
  organizationId: z.string().min(1),
  productId: z.string(),
  status: z.string(),
  totalQuantity: z.number().int().min(0),
  demandCount: z.number().int().min(0),
  closesAt: utcInstant,
  rfqId: z.string().nullable(),
});
const page = z.object({ items: z.array(item), nextCursor: z.string().min(1).nullable() });
export type AggregationDiscoveryPage = z.infer<typeof page>;

export async function fetchAggregations(
  session: WebSession,
  cursor?: string,
): Promise<ReadResult<AggregationDiscoveryPage>> {
  const organizationId = actingOrganizationId(session);
  if (!organizationId) return { kind: 'NOT_FOUND' };
  const query = new URLSearchParams({ limit: '20' });
  if (cursor) query.set('cursor', cursor);
  try {
    const response = await callGateway<unknown>({
      baseUrl: webServerEnv().API_GATEWAY_URL,
      path: `/v1/aggregations?${query}`,
      credential: tenantCredential(session),
    });
    const parsed = page.safeParse(response.data);
    if (!parsed.success || parsed.data.items.some((row) => row.organizationId !== organizationId))
      return { kind: 'MALFORMED', correlationId: response.correlationId };
    return { kind: 'OK', data: parsed.data };
  } catch (error) {
    if (!(error instanceof GatewayRequestError)) throw error;
    if (error.status === 403) return { kind: 'FORBIDDEN' };
    if (error.status === 404) return { kind: 'NOT_FOUND' };
    return { kind: 'UNAVAILABLE', status: error.status, correlationId: error.correlationId };
  }
}
