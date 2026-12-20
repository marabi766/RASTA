import { TZDate } from '@date-fns/tz';
import { z } from 'zod';

import { DISPLAY_TIME_ZONE } from '@/lib/format';

import type { ReadResult } from './assets';
import { localDateFromIso, localDateToIso } from './drivers';
import { webServerEnv } from './env';
import { callGateway, GatewayRequestError } from './gateway';
import { utcInstant } from './instant';
import type { PageParams } from './page-context';
import type { WebSession } from './session';
import { sessionAuthority, tenantCredential } from './session-organization';

/** Defaults for ANALYTICS_FLEET_DASHBOARD_ROLES, plus the service's scoped system role. */
const FLEET_READER_ROLES = ['ORGANIZATION_ADMIN', 'FLEET_MANAGER', 'SYSTEM_ADMIN'];
const OVERSIGHT_ROLE = 'AUDITOR';

export function canReadFleetInsights(session: WebSession): boolean {
  const authority = sessionAuthority(session);
  return Boolean(
    authority?.organizationId &&
    !authority.roles.includes(OVERSIGHT_ROLE) &&
    FLEET_READER_ROLES.some((role) => authority.roles.includes(role)),
  );
}

const exactUnsigned = z.string().regex(/^\d+$/);
const moneyTotal = z.object({
  currency: z.string().regex(/^[A-Z]{3}$/),
  amountMinor: exactUnsigned,
});
const completedRow = z
  .object({
    type: z.string().min(1),
    count: z.number().int().positive(),
    downtime: z.object({
      knownCount: z.number().int().nonnegative(),
      totalMinutes: exactUnsigned,
    }),
    cost: z.array(moneyTotal),
  })
  .refine(
    (row) =>
      row.downtime.knownCount <= row.count &&
      (row.downtime.knownCount !== 0 || /^0+$/.test(row.downtime.totalMinutes)) &&
      new Set(row.cost.map(({ currency }) => currency)).size === row.cost.length,
  );

const fleetInsightsSchema = z
  .object({
    organizationId: z.string(),
    from: utcInstant,
    to: utcInstant,
    earliestCompletionAt: utcInstant.nullable(),
    maintenance: z.object({ completed: z.array(completedRow) }),
  })
  .refine(({ earliestCompletionAt, maintenance, to }) => {
    const { completed } = maintenance;
    if (completed.length === 0) return true;
    return (
      earliestCompletionAt !== null &&
      Date.parse(earliestCompletionAt) < Date.parse(to) &&
      new Set(completed.map(({ type }) => type)).size === completed.length
    );
  });

export type FleetInsights = z.infer<typeof fleetInsightsSchema>;

interface FleetWindow {
  readonly from: string;
  readonly to: string;
}

interface FleetCalendarDays {
  readonly start: string;
  readonly end: string;
}

export type FleetInsightsRange =
  | { readonly kind: 'OK'; readonly calendar: FleetCalendarDays; readonly window: FleetWindow }
  | {
      readonly kind: 'INVALID';
      readonly calendar: FleetCalendarDays;
      readonly reason: 'MISSING' | 'ORDER';
    };

const DEFAULT_DAYS = 30;

function shiftTehranDays(instant: Date | string, days: number): string {
  const local = new TZDate(new Date(instant), DISPLAY_TIME_ZONE);
  local.setDate(local.getDate() + days);
  return local.toISOString();
}

function calendarInstant(value: PageParams[string]): string | null {
  return typeof value === 'string' ? localDateToIso(value) : null;
}

export function fleetInsightsRange(params: PageParams, now = new Date()): FleetInsightsRange {
  const untouched = params.start === undefined && params.end === undefined;
  const start = untouched
    ? localDateToIso(localDateFromIso(shiftTehranDays(now, 1 - DEFAULT_DAYS)))
    : calendarInstant(params.start);
  const end = untouched
    ? localDateToIso(localDateFromIso(now.toISOString()))
    : calendarInstant(params.end);
  const calendar = {
    start: start ? localDateFromIso(start) : '',
    end: end ? localDateFromIso(end) : '',
  };
  if (!start || !end) return { kind: 'INVALID', calendar, reason: 'MISSING' };
  if (Date.parse(start) > Date.parse(end)) return { kind: 'INVALID', calendar, reason: 'ORDER' };

  return {
    kind: 'OK',
    calendar,
    // The chosen last day is included in the UI; analytics reads a half-open interval.
    window: {
      from: new Date(start).toISOString(),
      to: new Date(shiftTehranDays(end, 1)).toISOString(),
    },
  };
}

export async function fetchFleetInsights(
  session: WebSession,
  window: FleetWindow,
): Promise<ReadResult<FleetInsights>> {
  if (!canReadFleetInsights(session)) return { kind: 'FORBIDDEN' };

  const credential = tenantCredential(session);
  const query = new URLSearchParams({ from: window.from, to: window.to });
  try {
    const response = await callGateway<unknown>({
      baseUrl: webServerEnv().API_GATEWAY_URL,
      path: '/v1/dashboards/fleet?' + query.toString(),
      credential,
    });
    const parsed = fleetInsightsSchema.safeParse(response.data);
    if (
      !parsed.success ||
      parsed.data.organizationId !== credential.organizationId ||
      Date.parse(parsed.data.from) !== Date.parse(window.from) ||
      Date.parse(parsed.data.to) !== Date.parse(window.to)
    ) {
      return { kind: 'MALFORMED', correlationId: response.correlationId };
    }
    return { kind: 'OK', data: parsed.data };
  } catch (error) {
    if (!(error instanceof GatewayRequestError)) throw error;
    if (error.status === 403) return { kind: 'FORBIDDEN' };
    if (error.status === 404) return { kind: 'NOT_FOUND' };
    return { kind: 'UNAVAILABLE', status: error.status, correlationId: error.correlationId };
  }
}
