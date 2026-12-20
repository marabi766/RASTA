import { z } from 'zod';

import { callGateway, GatewayRequestError } from './gateway';
import { webServerEnv } from './env';
import { platformCredential, tenantCredential, workReportScope } from './session-organization';
import type { WebSession } from './session';

const outcomes = ['SUCCESS', 'FAILURE', 'REFUSED'] as const;
const actorTypes = ['USER', 'SERVICE', 'SYSTEM', 'ANONYMOUS'] as const;

const eventsSchema = z.object({
  items: z.array(
    z.object({
      id: z.string(),
      occurredAt: z.iso.datetime({ offset: true }),
      actorType: z.enum(actorTypes),
      actorId: z.string().nullable(),
      sourceService: z.string(),
      action: z.string(),
      resourceType: z.string(),
      outcome: z.enum(outcomes),
    }),
  ),
  nextCursor: z.string().nullable(),
});

export type WorkEvent = z.infer<typeof eventsSchema>['items'][number];

type Query = Record<string, string | string[] | undefined>;
const DAY_MS = 86400000;

export function workReportFilters(query: Query, now = Date.now()) {
  const days = query.days === '7' ? '7' : '30';
  const outcome =
    typeof query.outcome === 'string' ? outcomes.find((x) => x === query.outcome) : undefined;
  const actorType =
    typeof query.actorType === 'string' ? actorTypes.find((x) => x === query.actorType) : undefined;
  const encodedEnd = typeof query.end === 'string' ? Date.parse(query.end) : NaN;
  const cursor =
    typeof query.cursor === 'string' && /^[a-zA-Z0-9_-]{1,4096}$/.test(query.cursor)
      ? query.cursor
      : undefined;
  const end =
    Number.isFinite(encodedEnd) && encodedEnd <= now && encodedEnd >= now - DAY_MS * 90
      ? encodedEnd
      : now;
  return { days, outcome, actorType, end, cursor: end === encodedEnd ? cursor : undefined };
}

export async function fetchWorkReport(
  session: WebSession,
  filters: ReturnType<typeof workReportFilters>,
) {
  const scope = workReportScope(session);
  if (!scope) return { kind: 'FORBIDDEN' as const };
  const params = new URLSearchParams({
    from: new Date(filters.end - DAY_MS * Number(filters.days)).toISOString(),
    to: new Date(filters.end).toISOString(),
    limit: '25',
  });
  if (filters.outcome) params.set('outcome', filters.outcome);
  if (filters.actorType) params.set('actorType', filters.actorType);
  if (filters.cursor) params.set('cursor', filters.cursor);
  try {
    const response =
      scope === 'platform'
        ? await callGateway<unknown>({
            baseUrl: webServerEnv().API_GATEWAY_URL,
            path: '/v1/audit-events?' + params,
            credential: platformCredential(session),
          })
        : await callGateway<unknown>({
            baseUrl: webServerEnv().API_GATEWAY_URL,
            path: '/v1/audit-events?' + params,
            credential: tenantCredential(session),
          });
    const result = eventsSchema.safeParse(response.data);
    return result.success
      ? { kind: 'OK' as const, data: result.data }
      : { kind: 'UNAVAILABLE' as const, correlationId: response.correlationId };
  } catch (error) {
    if (error instanceof GatewayRequestError) {
      return error.status === 403
        ? { kind: 'FORBIDDEN' as const }
        : { kind: 'UNAVAILABLE' as const, correlationId: error.correlationId };
    }
    throw error;
  }
}
