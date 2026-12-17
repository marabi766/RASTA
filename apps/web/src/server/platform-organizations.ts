import { organizationIdSchema } from '@rasta/contracts';
import { z } from 'zod';

import { normalizePersianText, withoutBidiControls } from '@/lib/format';
import { ROLE_LABELS } from '@/lib/organization-fields';
import { contextHref } from '@/lib/page-context';

import { webServerEnv } from './env';
import { callGateway, GatewayRequestError } from './gateway';
import {
  DIRECTORY_PREFIX,
  directoryCursor,
  directorySearch,
  type DirectoryQuery,
} from './organization-directory-query';
import type { PageParams } from './page-context';
import {
  PENDING_PAGE_SIZE,
  pendingCursor,
  pendingSearch,
  REGISTRATION_REQUESTS,
} from './pending-registration-query';
import { globalRealmRoles } from './realm-roles';
import type { WebSession } from './session';
import { platformCredential } from './session-organization';

export const PLATFORM_ORGANIZATIONS_PATH = '/platform/organizations';

export const PENDING_MEMBERSHIPS_PATH = PLATFORM_ORGANIZATIONS_PATH + '/pending';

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

const typeSchema = z.enum(
  Object.keys(ORGANIZATION_TYPE_LABELS) as (keyof typeof ORGANIZATION_TYPE_LABELS)[],
);
const statusSchema = z.enum(
  Object.keys(ORGANIZATION_STATUS_LABELS) as (keyof typeof ORGANIZATION_STATUS_LABELS)[],
);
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
  const q = typeof params.q === 'string' ? normalizePersianText(withoutBidiControls(params.q)) : '';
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

export function platformOrganizationsHref(
  context: string,
  filters: PlatformOrganizationFilters,
): string {
  return contextHref(context, PLATFORM_ORGANIZATIONS_PATH, {
    ...Object.fromEntries(searchParams(filters)),
    organization: filters.organization,
  });
}

export async function readPlatformData<T>(
  session: WebSession,
  path: string,
  schema: z.ZodType<T>,
): Promise<PlatformOrganizationResult<T>> {
  if (!canReadPlatformOrganizations(session)) return { kind: 'FORBIDDEN' };
  try {
    const response = await callGateway<unknown>({
      baseUrl: webServerEnv().API_GATEWAY_URL,
      path,
      credential: platformCredential(session),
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
  return readPlatformData(session, '/v1/organizations?' + params, organizationPageSchema);
}

export function fetchPlatformOrganization(
  session: WebSession,
  organizationId: OrganizationId,
): Promise<PlatformOrganizationResult<PlatformOrganization>> {
  return readPlatformData(
    session,
    '/v1/organizations/' + encodeURIComponent(organizationId),
    organizationSchema.refine(({ id }) => id === organizationId),
  );
}

const pendingParams = z.strictObject({ cursor: pendingCursor.optional() });
const MISSING_ORGANIZATION_LABEL = 'یافت نشد';

// Match the organization directory's displayName contract before pairing it with an applicant.
const organizationLabel = z
  .string()
  .trim()
  .min(2)
  .max(200)
  .regex(
    /^(?![\s\S]*\p{Bidi_Control})[\p{Script=Arabic}\p{Script=Latin}\p{Nd}\p{Mark}\s‌()«»'’\-.,/\u060c]+$/u,
  );

export const organizationSummary = organizationSchema
  .pick({ id: true, type: true })
  .extend({ name: organizationLabel });

const directoryName = z
  .string()
  .trim()
  .min(1)
  .max(201)
  .refine((value) => !/\p{Nd}/u.test(value))
  .regex(/^(?![\s\S]*\p{Bidi_Control})[\p{Script=Arabic}\p{Script=Latin}\p{Mark}\s‌'’.-]+$/u);
const directoryRoles = Object.keys(ROLE_LABELS);
const directoryPerson = z.strictObject({
  name: directoryName,
  roles: z.array(z.enum(directoryRoles)).max(directoryRoles.length),
});
const DIRECTORY_PAGE_SIZE = 40;
const directorySchema = z.strictObject({
  organizationId: organizationIdSchema,
  members: z.array(directoryPerson).max(DIRECTORY_PAGE_SIZE),
  pending: z.array(directoryPerson).max(DIRECTORY_PAGE_SIZE),
  membersAfter: directoryCursor.nullable(),
  pendingAfter: directoryCursor.nullable(),
});
export type OrganizationDirectory = z.infer<typeof directorySchema>;

export function fetchOrganizationDirectory(
  session: WebSession,
  organizationId: OrganizationId,
  query: DirectoryQuery,
): Promise<PlatformOrganizationResult<OrganizationDirectory>> {
  return readPlatformData(
    session,
    DIRECTORY_PREFIX + encodeURIComponent(organizationId) + directorySearch(query),
    directorySchema.refine(
      (data) =>
        data.organizationId === organizationId &&
        data.membersAfter !== query.membersAfter &&
        data.pendingAfter !== query.pendingAfter,
    ),
  );
}

export function organizationDirectoryHref(
  context: string,
  id: OrganizationId,
  filters: PlatformOrganizationFilters,
  query: DirectoryQuery = {},
): string {
  return contextHref(context, PLATFORM_ORGANIZATIONS_PATH + '/' + id + '/members', {
    ...Object.fromEntries(searchParams(filters)),
    organization: filters.organization,
    ...query,
  });
}

// Project the identity response at the boundary. It also contains private account fields.
export const pendingReference = z.object({
  id: z.string().regex(/^REG_[0-7][0-9A-HJKMNP-TV-Z]{25}$/),
  status: z.literal('PENDING'),
  requestedOrganizationId: organizationIdSchema,
});
const pendingRequest = pendingReference.extend({ fullName: directoryName });
const pendingPage = z
  .object({
    items: z.array(pendingRequest).max(PENDING_PAGE_SIZE),
    nextCursor: pendingCursor.nullable(),
    hasMore: z.boolean(),
  })
  .refine(({ items, nextCursor, hasMore }) =>
    hasMore ? items.length === PENDING_PAGE_SIZE && nextCursor !== null : nextCursor === null,
  );

type PendingMembership = { fullName: string; organizationName: string };
type PendingResult =
  | { kind: 'FORBIDDEN' | 'UNAVAILABLE' }
  | {
      kind: 'OK';
      items: PendingMembership[];
      nextCursor: string | null;
    };

export async function fetchPendingMemberships(
  session: WebSession,
  params: PageParams,
): Promise<PendingResult> {
  if (!canReadPlatformOrganizations(session)) return { kind: 'FORBIDDEN' };
  const query = pendingParams.safeParse(params);
  if (!query.success) return { kind: 'UNAVAILABLE' };
  const { cursor } = query.data;
  const page = await readPlatformData(
    session,
    REGISTRATION_REQUESTS + pendingSearch(cursor),
    pendingPage,
  );
  if (page.kind !== 'OK') return { kind: page.kind === 'FORBIDDEN' ? 'FORBIDDEN' : 'UNAVAILABLE' };

  const { items, nextCursor } = page.data;
  if (nextCursor === cursor || new Set(items.map(({ id }) => id)).size !== items.length) {
    return { kind: 'UNAVAILABLE' };
  }

  const ids = new Set(items.map((item) => item.requestedOrganizationId));
  const results = await Promise.all(
    [...ids].map(async (id) => ({
      id,
      result: await fetchPlatformOrganization(session, id),
    })),
  );
  const labels = new Map<OrganizationId, string>();
  for (const { id, result } of results) {
    // Registration can reference an unresolved organization. Only its directory 404 is recoverable.
    if (result.kind === 'NOT_FOUND') {
      labels.set(id, MISSING_ORGANIZATION_LABEL);
      continue;
    }
    if (result.kind !== 'OK') {
      return { kind: result.kind === 'FORBIDDEN' ? 'FORBIDDEN' : 'UNAVAILABLE' };
    }
    const label = organizationLabel.safeParse(result.data.name);
    if (!label.success) return { kind: 'UNAVAILABLE' };
    labels.set(id, label.data);
  }

  const rows: PendingMembership[] = [];
  for (const { fullName, requestedOrganizationId } of items) {
    const organizationName = labels.get(requestedOrganizationId);
    if (!organizationName) return { kind: 'UNAVAILABLE' };
    rows.push({ fullName, organizationName });
  }
  return { kind: 'OK', items: rows, nextCursor };
}
