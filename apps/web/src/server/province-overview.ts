import { organizationIdSchema } from '@rasta/contracts';
import { z } from 'zod';

import { formatJalaliDate } from '@/lib/format/datetime';
import { normalizePersianText, withoutBidiControls } from '@/lib/format';

import {
  PENDING_SUMMARY_SIZE,
  pendingCursor,
  pendingSummarySearch,
  REGISTRATION_REQUESTS,
} from './pending-registration-query';
import {
  canReadPlatformOrganizations,
  organizationSummary,
  pendingReference,
  readPlatformData,
} from './platform-organizations';
import { provinceProfile } from './province';
import { actingOrganizationId, pinnedOrganizationFor, sessionAuthority } from './session-organization';
import type { WebSession } from './session';

const DIRECTORY_LIMIT = 100;
// Never publish a partial total if pagination exceeds the server read budget.
const MAX_PAGES = 50;
const organization = organizationSummary.extend({
  metadata: z.object({
    provinceId: z.string().optional(),
    directoryCounty: z.string().nullish(),
    approvedGrade: z.number().int().nullish(),
  }).nullish(),
});

const directoryPage = z.object({
  items: z.array(organization).max(DIRECTORY_LIMIT),
  hasMore: z.boolean(),
  nextCursor: organizationIdSchema.nullable(),
}).refine(({ items, hasMore, nextCursor }) => hasMore
  ? items.length === DIRECTORY_LIMIT && items.at(-1)?.id === nextCursor
  : nextCursor === null);

const requestPage = z.object({
  items: z.array(pendingReference.extend({ createdAt: z.iso.datetime({ offset: true }).optional() })).max(PENDING_SUMMARY_SIZE),
  hasMore: z.boolean(),
  nextCursor: pendingCursor.nullable(),
}).refine(({ items, hasMore, nextCursor }) => hasMore
  ? items.length === PENDING_SUMMARY_SIZE && nextCursor !== null
  : nextCursor === null);

async function collect<T extends { id: string }>(
  session: WebSession,
  path: (cursor?: string) => string,
  page: z.ZodType<{ items: T[]; nextCursor: string | null }>,
): Promise<T[] | null> {
  const rows = new Map<string, T>();
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (let index = 0; index < MAX_PAGES; index++) {
    const result = await readPlatformData(session, path(cursor), page);
    if (result.kind !== 'OK') return null;
    const { items, nextCursor } = result.data;
    if (cursor && !items.length) return null;
    for (const row of items) {
      if (rows.has(row.id)) return null;
      rows.set(row.id, row);
    }
    if (nextCursor === null) return [...rows.values()];
    if (seen.has(nextCursor)) return null;
    seen.add(nextCursor);
    cursor = nextCursor;
  }
  return null;
}

function directoryPath(cursor?: string): string {
  const params = new URLSearchParams({ limit: String(DIRECTORY_LIMIT) });
  if (cursor) params.set('cursor', cursor);
  return '/v1/organizations?' + params;
}

interface Office {
  id: string;
  name: string;
  county: string;
  district: string;
  grade: number | null;
}

export interface ProvinceSnapshot {
  map?: 'yazd';
  total: number;
  pending: number | null;
  offices: (Office & { pending: number | null })[];
}

function provincialOffice(row: z.infer<typeof organization>, provinceId: string): Office[] {
  const { id, name, type, metadata } = row;
  if (type !== 'DEHYARI' || !metadata?.directoryCounty) return [];
  const parts = withoutBidiControls(metadata.directoryCounty).split(/[،,]/).map(part => part.trim());
  // Deployment IDs are opaque. Legacy locations can only match an exact province
  // segment when no explicit ID is supplied. Never infer a province from a county.
  const provinces = parts.filter(part => part.startsWith('استان '));
  if (provinces.length > 1 || (metadata.provinceId !== undefined
    ? metadata.provinceId !== provinceId
    : provinces[0] !== 'استان ' + provinceId)) return [];
  const counties = parts.filter(part => part.startsWith('شهرستان '));
  const county = counties[0]?.slice('شهرستان '.length);
  if (counties.length !== 1 || !county) return [];
  const district = parts.find(part => part.startsWith('بخش '))?.slice('بخش '.length) ?? '';
  return [{
    id, name: normalizePersianText(name), grade: metadata.approvedGrade ?? null,
    county: normalizePersianText(county),
    district: normalizePersianText(district),
  }];
}

async function loadCoverage(input: WebSession) {
  // Keep the directory, pending requests and configuration decision on one session pin.
  const session = { ...input };
  if (!canReadPlatformOrganizations(session)) return null;
  const authority = sessionAuthority(session);
  if (!authority) return null;
  const rows = await collect(session, directoryPath, directoryPage);
  if (!rows) return null;
  const { provinceId } = provinceProfile();
  const offices = rows.flatMap(row => provincialOffice(row, provinceId));
  const requests = offices.length
    ? await collect(session, cursor => REGISTRATION_REQUESTS + pendingSummarySearch(cursor), requestPage)
    : null;
  // Legacy location text can place an office on the board, but cannot prove a pin's province.
  const canViewConfiguration =
    !authority.roles.includes('AUDITOR') &&
    (authority.organizationId === null
      ? pinnedOrganizationFor(session.accessToken) === null
      : rows.some(
          (row) => row.id === authority.organizationId && row.metadata?.provinceId === provinceId,
        ));
  return { total: rows.length, provinceId, offices, requests, canViewConfiguration };
}

interface RegistrationDay {
  county: string;
  date: string;
  count: number;
}

export async function registrationAgenda(session: WebSession): Promise<RegistrationDay[] | null> {
  if (actingOrganizationId(session) !== null) return null;
  const coverage = await loadCoverage(session);
  if (!coverage?.requests) return null;
  const counties = new Map(coverage.offices.map(({ id, county }) => [id, county]));
  const days = new Map<string, RegistrationDay>();
  for (const request of coverage.requests) {
    const county = counties.get(request.requestedOrganizationId);
    if (!county) continue;
    if (!request.createdAt) return null;
    const date = formatJalaliDate(request.createdAt);
    const key = date + county;
    days.set(key, { county, date, count: (days.get(key)?.count ?? 0) + 1 });
  }
  return [...days.values()];
}

export async function fetchProvinceSnapshot(session: WebSession): Promise<ProvinceSnapshot | null> {
  const coverage = await loadCoverage(session);
  return coverage ? snapshot(coverage) : null;
}

export async function fetchProvinceAdministration(
  session: WebSession,
): Promise<{ board: ProvinceSnapshot | null; canViewConfiguration: boolean }> {
  const coverage = await loadCoverage(session);
  if (!coverage) return { board: null, canViewConfiguration: false };
  return { board: snapshot(coverage), canViewConfiguration: coverage.canViewConfiguration };
}

function snapshot(coverage: NonNullable<Awaited<ReturnType<typeof loadCoverage>>>): ProvinceSnapshot {
  const { total, provinceId, offices, requests } = coverage;
  if (!offices.length) return { total, offices: [], pending: null };
  const counts = new Map(offices.map(({ id }) => [id, 0]));
  let pending = 0;
  for (const { requestedOrganizationId: id } of requests ?? []) {
    const count = counts.get(id);
    if (count === undefined) continue;
    counts.set(id, count + 1);
    pending++;
  }
  return {
    ...(provinceId === 'یزد' || provinceId === 'yazd' ? { map: 'yazd' as const } : {}),
    total,
    pending: requests ? pending : null,
    offices: offices.map(office => ({ ...office, pending: requests ? counts.get(office.id) ?? 0 : null })),
  };
}
