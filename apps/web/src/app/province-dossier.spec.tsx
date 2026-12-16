import { randomBytes } from 'node:crypto';
import type { GatewayCall } from '@/server/gateway';
import type { WebSession } from '@/server/session';
import { actingAccessToken } from '@/test/session-token';

let mockSession: WebSession;
const mockGateway = jest.fn(async ({ path, credential }: GatewayCall) => {
  const tenant = mockSession.organizationId;
  expect(credential.organizationId).toBe(tenant);
  const policyNumber = 'POLICY_' + tenant;
  const validTo = '2031-02-01T00:00:00.000Z';
  const premiumMinor = '9007199254740993';
  const items = [
    {
      id: 'event',
      category: 'INSURANCE',
      title: policyNumber,
      amountMinor: premiumMinor,
      occurredAt: validTo,
    },
  ];
  if (path.includes('/timeline')) return { data: { items, hasMore: true, nextCursor: 'older' } };
  if (path.endsWith('/dossier'))
    return {
      data: {
        asset: { id: 'A1', name: 'لودر ' + tenant, type: 'LOADER', status: 'ACTIVE' },
        compliance: {
          operable: false,
          blockers: ['The most recent technical inspection failed'],
          activeInsurance: {
            policyNumber,
            insurerName: 'بیمه نمونه',
            validTo,
            daysUntilExpiry: 42,
            premiumMinor,
          },
        },
        costs: {
          maintenanceMinor: '12',
          partsAndOrdersMinor: '34',
          totalMinor: '9007199254741039',
          entryCount: 3,
        },
        documents: [
          { id: 'D1', documentId: 'file', kind: 'INSURANCE_POLICY', title: 'پیوست بیمه' },
        ],
        recentActivity: items,
      },
    };
  return { data: [] };
});
jest.mock('@/server/current-session', () => ({ currentSession: async () => mockSession }));
jest.mock('@/server/gateway', () => ({
  ...jest.requireActual('@/server/gateway'),
  callGateway: mockGateway,
}));
jest.mock('@/server/demo-mode', () => ({ fetchDemoMode: async () => false }));
jest.mock('@/app/PortalSidebar', () => ({ PortalSidebar: () => null }));
jest.mock('@/app/PortalTenantName', () => ({ PortalTenantName: () => null }));

afterEach(() => jest.restoreAllMocks());

describe.each(['ORG-A', 'ORG-B'])('asset portal for %s', (tenant) => {
  it.each([true, false])(
    'renders only permitted data and controls with insurance=%s',
    async (enabled) => {
      jest.resetModules();
      jest.clearAllMocks();
      jest.replaceProperty(process, 'env', {
        ...process.env,
        API_GATEWAY_URL: 'http://gateway.test:3000',
        OIDC_ISSUER_URL: 'http://keycloak.test/realms/rasta',
        OIDC_CLIENT_ID: 'rasta-web',
        WEB_PUBLIC_ORIGIN: 'http://localhost:3200',
        WEB_SESSION_SECRET: randomBytes(32).toString('hex'),
        RASTA_PROVINCE_PROFILE: JSON.stringify({
          provinceId: 'sample',
          modules: enabled ? ['parts', 'insurance'] : ['parts'],
        }),
      });
      mockSession = {
        subject: 'U1',
        username: 'test',
        organizationId: tenant,
        accessToken: actingAccessToken(tenant, ['FLEET_MANAGER']),
        accessTokenExpiresAt: 2_000_000_000,
        refreshToken: 'test-refresh',
        csrfToken: 'test-csrf',
        issuedAt: 1_900_000_000,
      };
      const { renderToStaticMarkup } = await import('react-dom/server');
      const { default: Dossier } = await import('./assets/[id]/page');
      const { default: Timeline } = await import('./assets/[id]/timeline/page');
      const { pageContext } = await import('@/server/page-context');
      const { CONTEXT_PARAM } = await import('@/lib/page-context');
      const params = Promise.resolve({ id: 'A1' });
      const html = renderToStaticMarkup(
        await Dossier({ params, searchParams: Promise.resolve({}) }),
      );
      const timeline = renderToStaticMarkup(
        await Timeline({
          params,
          searchParams: Promise.resolve({
            category: 'INSURANCE',
            [CONTEXT_PARAM]: pageContext(mockSession),
          }),
        }),
      );
      const paths = mockGateway.mock.calls.map(([call]) => call.path);
      expect(paths.includes('/v1/assets/A1/insurance-policies')).toBe(enabled);
      expect(paths).toContain('/v1/assets/A1/inspections');
      expect(paths.some((path) => path.includes('category=INSURANCE'))).toBe(enabled);
      expect(html).toContain('لودر ' + tenant);
      expect(html).toContain('قابل اعزام نیست');
      expect(html).toContain('آخرین معاینهٔ فنی');
      expect(html).toContain('قطعات و سفارش‌ها');
      expect(html).toContain('id="inspections"');
      for (const text of [
        'بیمه‌نامهٔ فعال',
        'بیمه‌نامه‌ها',
        'POLICY_' + tenant,
        'پیوست بیمه',
        'INSURANCE_POLICY',
        'رویداد ثبت‌شده روی این دارایی',
        '>مجموع<',
        'name="policyNumber"',
      ]) {
        expect(html.includes(text) ? text : '').toBe(enabled ? text : '');
      }
      expect(timeline.includes('value="INSURANCE"')).toBe(enabled);
      expect(timeline.includes('POLICY_' + tenant)).toBe(enabled);
      expect(timeline).toContain('cursor=older');
    },
  );
});
