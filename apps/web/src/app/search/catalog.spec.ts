/** @jest-environment node */

import type { PortalItem } from '@/app/nav';
import { fetchAssets, type AssetPage } from '@/server/assets';
import { fetchWarehouses } from '@/server/inventory';
import { fetchProjects } from '@/server/projects';
import { fetchOrganization, fetchOrganizationDirectory } from '@/server/organizations';
import type { WebSession } from '@/server/session';
import { actingAccessToken } from '@/test/session-token';

import { loadSearchCatalog } from './catalog';
import { searchEntries } from './match';

jest.mock('@/server/organizations', () => ({
  fetchOrganization: jest.fn(),
  fetchOrganizationDirectory: jest.fn(),
}));

const baseline = [
  { href: '/', label: 'خانه' },
  { href: '/search', label: 'جست‌وجو' },
  { href: '/organizations', label: 'سازمان و اعضا' },
];
const operational = [
  { href: '/assets', label: 'ماشین‌آلات' },
  { href: '/projects', label: 'پروژه‌ها' },
  { href: '/inventory', label: 'انبارها' },
];
let mockVisibleLinks: PortalItem[] = baseline;
jest.mock('@/app/PortalSidebar', () => ({ visiblePortalNavigation: () => mockVisibleLinks }));
jest.mock('@/server/assets', () => ({ fetchAssets: jest.fn() }));
jest.mock('@/server/projects', () => ({ fetchProjects: jest.fn() }));
jest.mock('@/server/inventory', () => ({ fetchWarehouses: jest.fn() }));
jest.mock('@/server/env', () => ({
  webServerEnv: () => ({ WEB_SESSION_SECRET: 'operational-search-test-secret-is-not-a-real-secret' }),
}));

const readOrganization = jest.mocked(fetchOrganization);
const readDirectory = jest.mocked(fetchOrganizationDirectory);
const readAssets = jest.mocked(fetchAssets);
const readProjects = jest.mocked(fetchProjects);
const readWarehouses = jest.mocked(fetchWarehouses);

beforeEach(() => {
  mockVisibleLinks = baseline;
  readOrganization.mockReset();
  readDirectory.mockReset();
  readAssets.mockReset();
  readProjects.mockReset();
  readWarehouses.mockReset();
});

function makeSession(organizationId: string | null, roles: readonly string[]): WebSession {
  return {
    subject: 'USR_SEARCH',
    username: 'reader',
    csrfToken: 'test-csrf',
    refreshToken: 'test-refresh',
    accessTokenExpiresAt: 2000000000,
    issuedAt: 1900000000,
    organizationId,
    accessToken: actingAccessToken(
      organizationId,
      roles,
      organizationId === null ? { realm_access: { roles } } : {},
    ),
  };
}

function successfulOrganization(id: string, name: string): Awaited<ReturnType<typeof fetchOrganization>> {
  return {
    kind: 'OK',
    data: {
      id,
      name,
      shortName: null,
      externalCode: null,
      type: 'DEHYARI',
      status: 'ACTIVE',
      parentId: null,
      path: null,
      depth: 0,
      createdAt: '',
      updatedAt: '',
    },
  };
}

describe('module aliases in the search catalog', () => {
  it.each(['__proto__', 'constructor', 'toString', 'unknown-module'])(
    'keeps %s alias-free while preserving visible marketplace results',
    async (destination) => {
      mockVisibleLinks = [
        { href: '/other', label: 'سایر', destination },
        { href: '/marketplace', label: 'بازار' },
      ];
      const { entries } = await loadSearchCatalog(makeSession('ORG_SEARCH', ['PROCUREMENT_USER']));

      expect(entries.map(({ id }) => id)).toEqual([destination, '/marketplace']);
      expect(entries[0]?.aliases).toBeUndefined();
      expect(entries[1]?.aliases).toEqual(['بازارچه', 'کالا', 'خدمات', 'خرید کالا', 'خرید مستقیم قطعات']);
      expect(searchEntries(entries, 'خرید مستقیم قطعات')).toEqual([entries[1]]);
    },
  );
});

describe('organization permission in the search catalog', () => {
  it('skips the directory when the organization destination is hidden for a platform admin', async () => {
    mockVisibleLinks = baseline.filter(({ href }) => href !== '/organizations');
    const result = await loadSearchCatalog(makeSession(null, ['SYSTEM_ADMIN', 'AUDITOR']));
    expect(readOrganization).not.toHaveBeenCalled();
    expect(readDirectory).not.toHaveBeenCalled();
    expect(result.organizationsAvailable).toBe(true);
    expect(result.entries.map(({ href }) => href)).toEqual(['/']);
  });

  it('keeps an unscoped account without the platform role out of both APIs', async () => {
    const result = await loadSearchCatalog(makeSession(null, ['DRIVER']));
    expect(readOrganization).not.toHaveBeenCalled();
    expect(readDirectory).not.toHaveBeenCalled();
    expect(result.entries.map(({ href }) => href)).toEqual(['/', '/organizations']);
  });

  it('reads the existing directory only for the unscoped platform administrator', async () => {
    const session = makeSession(null, ['SYSTEM_ADMIN']);
    readDirectory.mockResolvedValueOnce({
      kind: 'OK',
      data: [{ id: 'ORG_A', name: 'الف' }],
    });
    const result = await loadSearchCatalog(session);
    expect(readDirectory).toHaveBeenCalledWith(session);
    expect(readOrganization).not.toHaveBeenCalled();
    expect(result.entries.find(({ group }) => group === 'organization')?.title).toBe('الف');
  });

  it('only reads the pinned organization after a token changes its active organization', async () => {
    const session = makeSession('ORG_A', ['ORGANIZATION_ADMIN']);
    const changed = {
      ...session,
      accessToken: actingAccessToken('ORG_B', ['ORGANIZATION_ADMIN'], {
        org_ids: ['ORG_A', 'ORG_B'],
        org_roles: ['ORG_A:ORGANIZATION_ADMIN', 'ORG_B:ORGANIZATION_ADMIN'],
      }),
    };
    readOrganization.mockResolvedValueOnce(successfulOrganization('ORG_A', 'الف'));
    const result = await loadSearchCatalog(changed);
    expect(readOrganization).toHaveBeenCalledWith(changed, 'ORG_A');
    expect(readDirectory).not.toHaveBeenCalled();
    expect(result.entries.find(({ group }) => group === 'organization')?.title).toBe('الف');
  });

  it('keeps a response with the wrong organization out of the browser catalog', async () => {
    const session = makeSession('ORG_A', ['ORGANIZATION_ADMIN']);
    readOrganization.mockResolvedValueOnce(successfulOrganization('ORG_B', 'ب'));
    const result = await loadSearchCatalog(session);
    expect(result.organizationsAvailable).toBe(false);
    expect(result.entries.every(({ group }) => group === 'module')).toBe(true);
  });

  it('does not surface details when the existing directory rejects access', async () => {
    readDirectory.mockResolvedValueOnce({ kind: 'FORBIDDEN' });
    const result = await loadSearchCatalog(makeSession(null, ['SYSTEM_ADMIN']));
    expect(result.entries.every(({ group }) => group === 'module')).toBe(true);
  });
});

function asset(index: number): AssetPage['items'][number] {
  return {
    id: 'AST-TEST-' + index,
    name: 'ماشین شماره ' + index,
    assetTag: 'field-not-for-index',
    type: 'TRUCK',
    status: 'ACTIVE',
    manufacturer: null,
    model: null,
    manufactureYear: null,
    commissionedAt: null,
  };
}

describe('operational records', () => {
  it('never calls tenant gateways for an unscoped session, even if a menu exposes those doors', async () => {
    mockVisibleLinks = [...baseline, ...operational];
    const result = await loadSearchCatalog(makeSession(null, ['FLEET_MANAGER']));
    expect(readAssets).not.toHaveBeenCalled();
    expect(readProjects).not.toHaveBeenCalled();
    expect(readWarehouses).not.toHaveBeenCalled();
    expect(result.recordCoverage).toEqual([]);
  });

  it('checks the actual menu and skips any operational module absent for the caller', async () => {
    mockVisibleLinks = [...baseline, operational[0]!];
    readOrganization.mockResolvedValue({ kind: 'FORBIDDEN' });
    readAssets.mockResolvedValue({ kind: 'FORBIDDEN' });
    const session = makeSession('ORG_A', ['FLEET_MANAGER']);
    const result = await loadSearchCatalog(session);
    expect(readAssets).toHaveBeenCalledWith(session);
    expect(readProjects).not.toHaveBeenCalled();
    expect(readWarehouses).not.toHaveBeenCalled();
    expect(result.recordCoverage).toEqual([]);
    expect(result.entries.every(({ group }) => group === 'module')).toBe(true);
  });

  it('indexes only whitelisted fields and caps each source, preserving pinned warehouse links', async () => {
    mockVisibleLinks = [...baseline, ...operational];
    readOrganization.mockResolvedValue({ kind: 'FORBIDDEN' });
    readAssets.mockResolvedValue({ kind: 'OK', data: {
      items: Array.from({ length: 21 }, (_, index) => asset(index)),
      nextCursor: 'a-next-page',
      hasMore: true,
    } });
    readProjects.mockResolvedValue({ kind: 'OK', data: {
      items: [{
        id: 'PROJECT-1',
        title: 'مرمت پل',
        operationType: 'REPAIR',
        status: 'ACTIVE',
        estimatedCostMinor: '1234567',
        locationDescription: 'field-not-for-index',
        statusChangedAt: '2026-11-18T00:00:00Z',
      }],
      nextCursor: null,
      hasMore: false,
    } });
    readWarehouses.mockResolvedValue({ kind: 'OK', data: {
      items: [{ id: 'WH-TEST-1', name: 'انبار قطعات', createdAt: '2026-11-18T00:00:00Z' }],
      nextCursor: null,
      hasMore: false,
    } });
    const session = makeSession('ORG_A', ['ORGANIZATION_ADMIN']);
    const result = await loadSearchCatalog(session);
    expect(readAssets).toHaveBeenCalledTimes(1);
    expect(readProjects).toHaveBeenCalledWith(session);
    expect(readWarehouses).toHaveBeenCalledWith(session);
    expect(result.recordCoverage).toEqual([
      { group: 'asset', label: 'ماشین‌آلات', href: '/assets', state: 'READY', count: 20, limited: true },
      { group: 'project', label: 'پروژه‌ها', href: '/projects', state: 'READY', count: 1, limited: false },
      { group: 'warehouse', label: 'انبارها', href: '/inventory', state: 'READY', count: 1, limited: false },
    ]);
    expect(result.entries.find(({ group }) => group === 'asset')).toEqual({
      id: 'asset:AST-TEST-0', title: 'ماشین شماره 0', identifier: 'AST-TEST-0', group: 'asset', href: '/assets/AST-TEST-0',
    });
    expect(result.entries.find(({ group }) => group === 'project')).toEqual({
      id: 'project:PROJECT-1', title: 'مرمت پل', identifier: 'PROJECT-1', group: 'project', href: '/projects/PROJECT-1',
    });
    const warehouse = result.entries.find(({ group }) => group === 'warehouse');
    const destination = new URL(warehouse!.href, 'https://example.test');
    expect(destination.pathname).toBe('/inventory');
    expect(destination.searchParams.get('warehouse')).toBe('WH-TEST-1');
    expect(destination.searchParams.get('ctx')).toBeTruthy();
    expect(JSON.stringify(result)).not.toMatch(/field-not-for-index|1234567/);
  });

  it('returns working and empty sources on deadline when another upstream stalls', async () => {
    jest.useFakeTimers();
    try {
      mockVisibleLinks = [...baseline, ...operational];
      readOrganization.mockResolvedValue({ kind: 'FORBIDDEN' });
      readAssets.mockResolvedValue({ kind: 'OK', data: { items: [asset(0)], hasMore: false, nextCursor: null } });
      readProjects.mockImplementation(() => new Promise(() => undefined));
      readWarehouses.mockResolvedValue({ kind: 'OK', data: { items: [], hasMore: false, nextCursor: null } });
      const pending = loadSearchCatalog(makeSession('ORG_A', ['ORGANIZATION_ADMIN']));
      await jest.advanceTimersByTimeAsync(1200);
      const result = await pending;
      expect(result.entries.some(({ group }) => group === 'asset')).toBe(true);
      expect(result.entries.some(({ group }) => group === 'project')).toBe(false);
      expect(result.recordCoverage.map(({ group, state, count }) => ({ group, state, count }))).toEqual([
        { group: 'asset', state: 'READY', count: 1 },
        { group: 'project', state: 'UNAVAILABLE', count: 0 },
        { group: 'warehouse', state: 'READY', count: 0 },
      ]);
    } finally {
      jest.useRealTimers();
    }
  });
});
