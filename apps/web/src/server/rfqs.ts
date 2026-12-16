import { RFQ_STATES } from '@rasta/contracts';
import { MAX_QUANTITY } from '@/lib/demand-commands';
import { z } from 'zod';
import type { ReadResult } from './assets';
import { webServerEnv } from './env';
import { callGateway, GatewayRequestError } from './gateway';
import { utcInstant } from './instant';
import type { WebSession } from './session';
import { actingOrganizationId, tenantCredential } from './session-organization';

export type RfqSide = 'BUYER' | 'SUPPLIER';
// Quotes, invitation lists, cancellation text and criteria are never retained.
const item = z
  .object({
    id: z.string().min(1),
    organizationId: z.string().min(1),
    aggregationId: z.string().min(1),
    productId: z.string(),
    status: z.enum(RFQ_STATES),
    totalQuantity: z.number().int().min(1).max(MAX_QUANTITY),
    quotationClosingAt: utcInstant,
    issuedAt: utcInstant,
    invitedSupplierOrganizationIds: z.unknown().optional(),
    cancelReason: z.unknown().optional(),
  })
  .transform(({ invitedSupplierOrganizationIds, cancelReason, ...row }) => ({
    ...row,
    // A foreign buyer projection must never be treated as an invitation.
    buyerFields: invitedSupplierOrganizationIds !== undefined || cancelReason !== undefined,
  }));
const page = z.object({ items: z.array(item), nextCursor: z.string().min(1).nullable() });
export type RfqDiscoveryPage = z.infer<typeof page>;
export type RfqDiscovery = z.infer<typeof item>;

async function read<S extends z.ZodTypeAny>(
  session: WebSession,
  path: string,
  schema: S,
  valid: (data: z.infer<S>, org: string) => boolean,
  foreign: 'NOT_FOUND' | 'MALFORMED',
): Promise<ReadResult<z.infer<S>>> {
  const org = actingOrganizationId(session);
  if (!org) return { kind: 'NOT_FOUND' };
  try {
    const response = await callGateway<unknown>({
      baseUrl: webServerEnv().API_GATEWAY_URL,
      path,
      credential: tenantCredential(session),
    });
    const parsed = schema.safeParse(response.data);
    if (!parsed.success) return { kind: 'MALFORMED', correlationId: response.correlationId };
    if (!valid(parsed.data, org))
      return foreign === 'NOT_FOUND'
        ? { kind: 'NOT_FOUND' }
        : { kind: 'MALFORMED', correlationId: response.correlationId };
    return { kind: 'OK', data: parsed.data };
  } catch (error) {
    if (!(error instanceof GatewayRequestError)) throw error;
    if (error.status === 403) return { kind: 'FORBIDDEN' };
    if (error.status === 404) return { kind: 'NOT_FOUND' };
    return { kind: 'UNAVAILABLE', status: error.status, correlationId: error.correlationId };
  }
}

const matches = (row: RfqDiscovery, org: string, side?: RfqSide): boolean => {
  if (row.organizationId === org) return side !== 'SUPPLIER';
  // Only procurement-service can verify an invitation, using the request's pinned credential.
  return side !== 'BUYER' && !row.buyerFields;
};
export function fetchRfqs(
  session: WebSession,
  side: RfqSide,
  cursor?: string,
): Promise<ReadResult<RfqDiscoveryPage>> {
  const query = new URLSearchParams({ side, limit: '20' });
  if (cursor) query.set('cursor', cursor);
  return read(
    session,
    `/v1/rfqs?${query}`,
    page,
    (data, org) => data.items.every((row) => matches(row, org, side)),
    'MALFORMED',
  );
}
export function fetchRfq(
  session: WebSession,
  id: string,
  side?: RfqSide,
): Promise<ReadResult<RfqDiscovery>> {
  return read(
    session,
    `/v1/rfqs/${encodeURIComponent(id)}`,
    item,
    (row, org) => row.id === id && matches(row, org, side),
    'NOT_FOUND',
  );
}
