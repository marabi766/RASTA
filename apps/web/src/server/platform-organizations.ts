import { organizationIdSchema } from '@rasta/contracts';
import { z } from 'zod';

import { normalizePersianText, withoutBidiControls } from '@/lib/format';

import { webServerEnv } from './env';
import { callGateway, GatewayRequestError } from './gateway';
import { globalRealmRoles } from './realm-roles';
import type { WebSession } from './session';
import { personalCredential } from './session-organization';

export const PLATFORM_ORGANIZATIONS_PATH = '/platform/organizations';

export const ORGANIZATION_TYPE_LABELS = {
  DEHYARI: 'دهیاری',
  MUNICIPALITY: 'شهرداری',
  UNION: 'اتحادیه',
  COOPERATIVE: 'تعاونی',
  COMPANY: 'شرکت',
  GOVERNMENT: 'نهاد دولتی',
  PRIVATE: 'بخش خصوصی',
  NATIONAL_ORGANIZATION: 'سازمان ملی',
} as const;

export const ORGANIZATION_STATUS_LABELS = {
  PENDING: 'در انتظار',
  ACTIVE: 'فعال',
  SUSPENDED: 'تعلیق‌شده',
  DEACTIVATED: 'غیرفعال‌شده',
} as const;

const typeSchema = z.enum(Object.keys(ORGANIZATION_TYPE_LABELS) as (keyof typeof ORGANIZATION_TYPE_LABELS)[]);
const statusSchema = z.enum(Object.keys(ORGANIZATION_STATUS_LABELS) as (keyof typeof ORGANIZATION_STATUS_LABELS)[]);
const MAX_SEARCH_LENGTH = 100;
const MAX_CURSOR_LENGTH = 512;
const PAGE_SIZE = 25;

const organizationSchema = z.object({
  id: organizationIdSchema,
  name: z.string(),
  shortName: z.string().nullable(),
  type: typeSchema,
  status: statusSchema,
  parentId: organizationIdSchema.nullable(),
  path: z.string().nullable(),
  depth: z.number().int().nonnegative(),
});
const organizationPageSchema = z.object({
  items: z.array(organizationSchema),
  nextCursor: z.string().nullable(),
  hasMore: z.boolean(),
});

export type PlatformOrganization = z.infer<typeof organizationSchema>;
type PlatformOrganizationPage = z.infer<typeof organizationPageSchema>;
type OrganizationId = z.infer<typeof organizationIdSchema>;
type PageParams = Record<string, string | string[] | undefined>;

export interface PlatformOrganizationFilters {
  readonly q?: string;
  readonly type?: z.infer<typeof typeSchema>;
  readonly status?: z.infer<typeof statusSchema>;
  readonly parentId?: OrganizationId;
  readonly cursor?: string;
  readonly organization?: OrganizationId;
}

export type PlatformOrganizationResult<T> =
  | { readonly kind: 'OK'; readonly data: T }
  | { readonly kind: 'FORBIDDEN' }
  | { readonly kind: 'NOT_FOUND' }
  | { readonly kind: 'UNAVAILABLE'; readonly correlationId: string }
  | { readonly kind: 'BAD_QUERY'; readonly correlationId: string };

export function canReadPlatformOrganizations(session: Pick<WebSession, 'accessToken'>): boolean {
  return globalRealmRoles(session.accessToken).includes('SYSTEM_ADMIN');
}

export function readPlatformOrganizationFilters(params: PageParams): PlatformOrganizationFilters {
  const q =
    typeof params.q === 'string' ? normalizePersianText(withoutBidiControls(params.q)) : '';
  const cursor =
    typeof params.cursor === 'string' && params.cursor.length <= MAX_CURSOR_LENGTH
      ? params.cursor.trim()
      : '';
  return {
    q: q && q.length <= MAX_SEARCH_LENGTH ? q : undefined,
    type: typeSchema.safeParse(params.type).data,
    status: statusSchema.safeParse(params.status).data,
    parentId: organizationIdSchema.safeParse(params.parentId).data,
    cursor: cursor || undefined,
    organization: organizationIdSchema.safeParse(params.organization).data,
  };
}

function searchParams(filters: PlatformOrganizationFilters): URLSearchParams {
  const params = new URLSearchParams();
  if (filters.q) params.set('q', filters.q);
  if (filters.type) params.set('type', filters.type);
  if (filters.status) params.set('status', filters.status);
  if (filters.parentId) params.set('parentId', filters.parentId);
  if (filters.cursor) params.set('cursor', filters.cursor);
  return params;
}

export function platformOrganizationsHref(filters: PlatformOrganizationFilters): string {
  const params = searchParams(filters);
  if (filters.organization) params.set('organization', filters.organization);
  return params.size > 0 ? PLATFORM_ORGANIZATIONS_PATH + '?' + params : PLATFORM_ORGANIZATIONS_PATH;
}

async function read<T>(
  session: WebSession,
  path: string,
  schema: z.ZodType<T>,
): Promise<PlatformOrganizationResult<T>> {
  if (!canReadPlatformOrganizations(session)) return { kind: 'FORBIDDEN' };
  try {
    const response = await callGateway<unknown>({
      baseUrl: webServerEnv().API_GATEWAY_URL,
      path,
      credential: personalCredential(session),
    });
    const parsed = schema.safeParse(response.data);
    return parsed.success
      ? { kind: 'OK', data: parsed.data }
      : { kind: 'UNAVAILABLE', correlationId: response.correlationId };
  } catch (error) {
    if (!(error instanceof GatewayRequestError)) throw error;
    if (error.status === 403) return { kind: 'FORBIDDEN' };
    if (error.status === 404) return { kind: 'NOT_FOUND' };
    if (error.status === 400) return { kind: 'BAD_QUERY', correlationId: error.correlationId };
    return { kind: 'UNAVAILABLE', correlationId: error.correlationId };
  }
}

export function fetchPlatformOrganizations(
  session: WebSession,
  filters: PlatformOrganizationFilters,
): Promise<PlatformOrganizationResult<PlatformOrganizationPage>> {
  const params = searchParams(filters);
  params.set('limit', String(PAGE_SIZE));
  return read(session, '/v1/organizations?' + params, organizationPageSchema);
}

export function fetchPlatformOrganization(
  session: WebSession,
  organizationId: OrganizationId,
): Promise<PlatformOrganizationResult<PlatformOrganization>> {
  return read(
    session,
    '/v1/organizations/' + encodeURIComponent(organizationId),
    organizationSchema.refine(({ id }) => id === organizationId),
  );
}
