/** @jest-environment jsdom */

import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { render, screen } from '@testing-library/react';

import { visiblePortalNavigation } from '@/app/PortalSidebar';
import { currentSession } from '@/server/current-session';
import { presentationView } from '@/server/presentation-view';
import type { WebSession } from '@/server/session';
import { actingAccessToken } from '@/test/session-token';

import Overview from './page';

jest.mock('node:fs/promises', () => ({ readFile: jest.fn() }));
jest.mock('@/app/PortalTenantName', () => ({ PortalTenantName: () => null }));
jest.mock('@/server/current-session', () => ({ currentSession: jest.fn() }));

const primary = 'test-presenter';
const additional = '11111111-2222-4333-8444-555555555555';
const tenant = 'ORG-A';
const office = 'دفتر نمونه';

function presenter(subject: string, roles: readonly string[], organizationId = tenant): WebSession {
  return {
    subject,
    username: 'test-presenter',
    organizationId,
    accessToken: actingAccessToken(organizationId, roles),
    refreshToken: 'test-refresh',
    csrfToken: 'test-csrf',
    accessTokenExpiresAt: 1_900_000_000,
    issuedAt: 1_890_000_000,
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  jest.replaceProperty(process, 'env', {
    ...process.env,
    API_GATEWAY_URL: 'http://gateway.test:3000',
    OIDC_ISSUER_URL: 'http://keycloak.test/realms/rasta',
    OIDC_CLIENT_ID: 'rasta-web',
    WEB_PUBLIC_ORIGIN: 'http://localhost:3200',
    WEB_SESSION_SECRET: randomBytes(32).toString('hex'),
    WEB_HAS_DISCOVERY_PAGES: 'true',
    WEB_PROCUREMENT_DEMAND_ROLES: 'PROCUREMENT_USER',
    RASTA_PROVINCE_PROFILE: JSON.stringify({
      provinceId: 'test',
      modules: ['parts', 'procurement', 'rfq', 'inventory'],
    }),
    RASTA_INSTALLED_OPERATIONS_FOR: 'test',
    RASTA_VIEW_SUBJECT: primary,
    RASTA_VIEW_ADDITIONAL_SUBJECTS: JSON.stringify([additional]),
    RASTA_VIEW_ORG: tenant,
  });
  jest.mocked(readFile).mockResolvedValue(
    JSON.stringify({
      asOf: '2026-12-01T00:00:00.000Z',
      offices: [
        {
          id: '00000000000001',
          name: office,
          county: 'شهرستان',
          district: 'بخش',
          grade: null,
          pending: 2,
        },
      ],
      agenda: [],
      groups: [],
    }),
  );
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe.each([
  [
    'primary administrator with auditor access',
    presenter(primary, ['ORGANIZATION_ADMIN', 'AUDITOR']),
  ],
  [
    'additional auditor with buyer and admin roles',
    presenter(additional, ['AUDITOR', 'PROCUREMENT_USER', 'ORGANIZATION_ADMIN']),
  ],
  [
    'auditor pinned to the report tenant after switching the token to another organization',
    {
      ...presenter(primary, ['ORGANIZATION_ADMIN', 'AUDITOR']),
      accessToken: actingAccessToken('ORG-B', [], {
        org_ids: [tenant, 'ORG-B'],
        org_roles: [
          `${tenant}:ORGANIZATION_ADMIN`,
          `${tenant}:AUDITOR`,
          'ORG-B:ORGANIZATION_ADMIN',
        ],
      }),
    },
  ],
  ['administrator in another tenant', presenter(primary, ['ORGANIZATION_ADMIN'], 'ORG-B')],
] as const)('%s', (_, session) => {
  it('omits the provincial report from portal navigation', () => {
    expect(visiblePortalNavigation(session).map((item) => item.href)).not.toContain(
      '/presentation',
    );
    expect(readFile).not.toHaveBeenCalled();
  });

  it('returns 404 for a direct request before reading pending counts', async () => {
    jest.mocked(currentSession).mockResolvedValue(session);
    await expect(
      Overview({ searchParams: Promise.resolve({ pending: '1' }) }),
    ).rejects.toMatchObject({
      digest: 'NEXT_HTTP_ERROR_FALLBACK;404',
    });
    expect(readFile).not.toHaveBeenCalled();
  });

  it('also denies the report reader when called independently', async () => {
    expect(await presentationView(session)).toBeNull();
    expect(readFile).not.toHaveBeenCalled();
  });
});

it.each([
  { session: presenter(primary, ['ORGANIZATION_ADMIN']), buyer: false },
  { session: presenter(primary, ['ORGANIZATION_ADMIN', 'PROCUREMENT_USER']), buyer: true },
  { session: presenter(additional, ['ORGANIZATION_ADMIN', 'PROCUREMENT_USER']), buyer: true },
])(
  'shows the report for $session.subject and respects buyer access ($buyer) for purchase insights',
  async ({ session, buyer }) => {
    jest.mocked(currentSession).mockResolvedValue(session);
    expect(visiblePortalNavigation(session).map((item) => item.href)).toContain('/presentation');
    render(await Overview({ searchParams: Promise.resolve({}) }));
    expect(screen.getByText(office)).toBeInTheDocument();
    if (buyer) {
      expect(screen.getByRole('link', { name: 'تحلیل خرید' })).toHaveAttribute(
        'href',
        '/procurement/insights',
      );
    } else {
      expect(document.querySelector('a[href="/procurement/insights"]')).toBeNull();
    }
  },
);
