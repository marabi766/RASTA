/** @jest-environment node */
import profiles from '@rasta/contracts/src/common/__tests__/procurement-profiles.json';
import { renderToStaticMarkup } from 'react-dom/server';
import DiscoveryPage from '@/app/procurement/discovery/page';
import { currentSession } from './current-session';
import { pageContext, type PageParams } from './page-context';
import { startDeployment } from '@/test/procurement/deployment';
import { procurementProfile, rfqProfile } from '@/test/procurement/profiles';
import { actingAccessToken } from '@/test/session-token';
import { fetchAggregations } from './aggregations';
import { fetchAggregation, fetchDemandAggregation } from './demands';
import type * as serverEnv from './env';
import { loadWebServerEnv, webServerEnv } from './env';
import { globalRealmRoles } from './realm-roles';
import { canAccessQuotation, canIssueRfq, discoveryViews } from './rfq-capability';
import {
  aggregationSettingAccess,
  canCancelAggregation,
  provinceDiscoveryEnabled,
} from './rfq-discovery-policy';
import {
  fetchBuyerEvaluation,
  fetchBuyerQuotations,
  fetchRfq,
  fetchRfqs,
  rfqDetailSchema,
  type BuyerReview,
} from './rfqs';
import type { WebSession } from './session';
import { sessionRoles, UnresolvedSessionOrganization } from './session-organization';

jest.mock('@/server/province', () => ({ ...jest.requireActual('@/server/province') }));
jest.mock('./current-session', () => ({ currentSession: jest.fn() }));
jest.mock('@/app/PortalSidebar', () => ({ PortalSidebar: () => null }));
jest.mock('@/app/PortalTenantName', () => ({ PortalTenantName: () => null }));
jest.mock('next/navigation', () => ({
  notFound: () => {
    throw new Error('not found');
  },
  redirect: (url: string) => {
    throw new Error(url);
  },
  useRouter: () => ({ refresh: jest.fn() }),
}));
jest.mock('./env', () => {
  const env = jest.requireActual<typeof serverEnv>('./env');
  return { ...env, webServerEnv: jest.fn() };
});

beforeEach(() => {
  delete process.env.WEB_PROCUREMENT_RFQ_ISSUER_ROLES;
  delete process.env.WEB_PROCUREMENT_SUPPLIER_ROLES;
  delete process.env.WEB_PROCUREMENT_AGGREGATION_SETTING_ROLES;
  delete process.env.WEB_PROCUREMENT_DEMAND_ROLES;
  startDeployment(rfqProfile);
  // Each test represents a separate deployment with one validated startup snapshot.
  jest.mocked(webServerEnv).mockReturnValue(loadWebServerEnv());
});
Object.assign(process.env, {
  API_GATEWAY_URL: 'http://gateway.test:3000',
  OIDC_ISSUER_URL: 'http://keycloak.test/realms/rasta',
  OIDC_CLIENT_ID: 'rasta-web',
  WEB_PUBLIC_ORIGIN: 'http://localhost:3200',
  WEB_SESSION_SECRET: 'a-secret-that-is-long-enough-to-be-a-key',
});
const session: WebSession = {
  subject: 'user',
  username: 'buyer',
  organizationId: 'ORG-A',
  accessToken: actingAccessToken('ORG-A', ['PROCUREMENT_USER']),
  accessTokenExpiresAt: Math.floor(Date.now() / 1000) + 600,
  refreshToken: 'refresh',
  csrfToken: 'csrf',
  issuedAt: 1900000000,
};
const rfq = {
  version: 1,
  id: 'RFQ-1',
  organizationId: 'ORG-A',
  aggregationId: 'AGG-1',
  productId: 'P1',
  procurementNature: 'INQUIRY',
  closedAt: null,
  cancelledAt: null,
  criteria: [
    {
      code: 'QUALITY',
      label: 'کیفیت کالا',
      weightBp: 10000,
      scoringMethod: 'MANUAL_SCORE',
      maxScore: 10,
    },
  ],
  status: 'PUBLISHED',
  totalQuantity: 3,
  quotationClosingAt: '2026-12-20T08:00:00.000Z',
  issuedAt: '2026-12-16T08:00:00.000Z',
  quotations: [{ price: 'secret' }],
};
const aggregation = {
  id: 'AGG-1',
  organizationId: 'ORG-A',
  productId: 'P1',
  status: 'OPEN',
  totalQuantity: 3,
  demandCount: 1,
  extensionCount: 0,
  setting: { windowHours: 24, minQuantity: 3, shortfallPolicy: 'EXTEND', settingVersion: null },
  openedAt: '2026-12-19T08:00:00.000Z',
  closesAt: '2026-12-20T08:00:00.000Z',
  closedAt: null,
  cancelledAt: null,
  cancelReason: null,
  version: 1,
  rfqId: null,
};
const original = global.fetch;
afterEach(() => {
  global.fetch = original;
});
function reply(body: unknown, status = 200): jest.Mock {
  const mock = jest.fn().mockResolvedValue(
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    }),
  );
  global.fetch = mock;
  return mock;
}
describe('server grant snapshot', () => {
  function configuredGrants(): serverEnv.WebServerEnv {
    return loadWebServerEnv({
      ...process.env,
      WEB_PROCUREMENT_DEMAND_ROLES: 'OPERATOR',
      WEB_PROCUREMENT_RFQ_ISSUER_ROLES: 'FLEET_MANAGER',
      WEB_PROCUREMENT_SUPPLIER_ROLES: 'WORKSHOP,UNION_ADMIN',
      WEB_PROCUREMENT_AGGREGATION_SETTING_ROLES: 'CONTRACTOR',
    });
  }

  function member(...roles: string[]): WebSession {
    return { ...session, accessToken: actingAccessToken('ORG-A', roles) };
  }

  it('uses the server grants even when the process values disagree', () => {
    jest.mocked(webServerEnv).mockReturnValue(configuredGrants());
    process.env.WEB_PROCUREMENT_RFQ_ISSUER_ROLES = 'ORGANIZATION_ADMIN';
    process.env.WEB_PROCUREMENT_SUPPLIER_ROLES = 'SUPPLIER';
    expect(discoveryViews(member('ORGANIZATION_ADMIN', 'SUPPLIER'))).toEqual([]);
    expect(discoveryViews(member('OPERATOR'))).toEqual(['aggregations', 'buyer']);
    expect(discoveryViews(member('FLEET_MANAGER'))).toEqual(['buyer']);
    expect(canIssueRfq(member('FLEET_MANAGER'))).toBe(true);
    expect(canIssueRfq(member('OPERATOR'))).toBe(false);
    expect(discoveryViews(member('WORKSHOP'))).toEqual(['supplier']);
    expect(canAccessQuotation(member('WORKSHOP'))).toBe(true);
    const union = member('WORKSHOP', 'UNION_ADMIN');
    expect(discoveryViews(union)).toEqual(['supplier']);
    expect(canAccessQuotation(union)).toBe(false);
    expect(canAccessQuotation(member('UNION_ADMIN'))).toBe(false);
    const writer = { organizationId: 'ORG-A', roles: ['CONTRACTOR'] };
    expect(aggregationSettingAccess(writer)).toBe('write');
    expect(aggregationSettingAccess({ ...writer, roles: ['ORGANIZATION_ADMIN'] })).toBeNull();
  });

  it.each([[], ['SUPPLIER', 'SYSTEM_ADMIN'], ['AUDITOR'], ['UNKNOWN']])(
    'keeps windows and cancellation independent of invalid supplier grants (case %#)',
    (...roles) => {
      const grants = { ...configuredGrants(), WEB_PROCUREMENT_SUPPLIER_ROLES: roles };
      jest.mocked(webServerEnv).mockReturnValue(grants);
      expect(provinceDiscoveryEnabled()).toEqual({ procurement: true, rfq: false });
      expect(discoveryViews(member('OPERATOR', 'SUPPLIER'))).toEqual(['aggregations']);
      expect(
        canCancelAggregation({ organizationId: 'ORG-A', roles: ['OPERATOR', 'FLEET_MANAGER'] }),
      ).toBe(true);
      expect(canCancelAggregation({ organizationId: 'ORG-A', roles: ['FLEET_MANAGER'] })).toBe(
        false,
      );
    },
  );

  it('never restores a missing issuer or settings grant from a default', () => {
    // Remove the fields after startup parsing, which would otherwise supply defaults.
    const grants = loadWebServerEnv();
    Reflect.deleteProperty(grants, 'WEB_PROCUREMENT_RFQ_ISSUER_ROLES');
    Reflect.deleteProperty(grants, 'WEB_PROCUREMENT_AGGREGATION_SETTING_ROLES');
    jest.mocked(webServerEnv).mockReturnValue(grants);
    const admin = { organizationId: 'ORG-A', roles: ['ORGANIZATION_ADMIN'] };
    expect(provinceDiscoveryEnabled()).toEqual({ procurement: true, rfq: false });
    expect(canIssueRfq(member('ORGANIZATION_ADMIN'))).toBe(false);
    expect(canCancelAggregation(admin)).toBe(false);
    expect(aggregationSettingAccess(admin)).toBeNull();
  });
});

const opened = {
  ...rfqDetailSchema.parse({
    ...rfq,
    closedAt: rfq.quotationClosingAt,
    version: 3,
    status: 'EVALUATING',
  }),
  buyerFields: false,
};

describe.each([false, true])('buyer quotation window (opened=%s)', (isOpen) => {
  const issuedAt = '2026-12-16T08:00:00.000500Z';
  const quotationClosingAt = '2026-12-20T08:00:00.000900Z';
  const detail = {
    ...rfqDetailSchema.parse({
      ...(isOpen ? opened : rfq),
      issuedAt,
      quotationClosingAt,
      closedAt: isOpen ? quotationClosingAt : null,
    }),
    buyerFields: false,
  };
  const atIssue = '2026-12-16T11:30:00.0005+03:30';
  const beforeClose = '2026-12-20T03:00:00.000899-05:00';

  function review(...times: string[]): BuyerReview {
    const list = { rfqId: detail.id, count: times.length };
    if (!isOpen)
      return { ...list, opened: false, items: times.map((receivedAt) => ({ receivedAt })) };
    return {
      ...list,
      opened: true,
      items: times.map((receivedAt, index) => ({
        receivedAt,
        quotationId: `QOT-${index + 1}`,
        supplierOrganizationId: `ORG-${index + 1}`,
        status: 'SUBMITTED',
        content: {
          unitPriceMinor: '9007199254740993',
          answers: [{ criterionCode: 'QUALITY', answer: 'پاسخ محرمانه' }],
        },
      })),
    };
  }

  it('accepts issuance and the last microsecond before closing across offsets', async () => {
    const data = review(atIssue, beforeClose);
    reply(data);
    expect(await fetchBuyerQuotations(session, detail)).toStrictEqual({ kind: 'OK', data });
  });

  it.each([
    '2026-12-16T11:30:00.000499+03:30',
    '2026-12-20T03:00:00.0009-05:00',
    '2026-12-20T03:00:00.000901-05:00',
  ])('rejects the entire response without disclosing bids for receipt %s', async (invalid) => {
    reply(review(atIssue, invalid, beforeClose));
    expect(await fetchBuyerQuotations(session, detail)).toStrictEqual({
      kind: 'MALFORMED',
      correlationId: expect.any(String),
    });
  });
});

it('rechecks the acting tenant and conflicts before a direct evaluation read', async () => {
  const gateway = reply(rfq);
  const switched = {
    ...session,
    organizationId: 'ORG-B',
    accessToken: actingAccessToken('ORG-B', ['ORGANIZATION_ADMIN']),
  };
  expect((await fetchBuyerEvaluation(switched, opened)).kind).toBe('FORBIDDEN');
  for (const accessToken of [
    actingAccessToken('ORG-A', ['ORGANIZATION_ADMIN', 'SUPPLIER']),
    actingAccessToken('ORG-A', ['ORGANIZATION_ADMIN', 'UNION_ADMIN']),
    actingAccessToken('ORG-A', ['ORGANIZATION_ADMIN', 'AUDITOR']),
    actingAccessToken('ORG-A', ['ORGANIZATION_ADMIN'], {
      realm_access: { roles: ['SYSTEM_ADMIN'] },
    }),
  ]) {
    expect((await fetchBuyerEvaluation({ ...session, accessToken }, opened)).kind).toBe(
      'FORBIDDEN',
    );
  }
  expect(gateway).not.toHaveBeenCalled();
});
it('refuses direct RFQ reads before the gateway when disabled', async () => {
  delete process.env.RASTA_PROVINCE_PROFILE;
  const gateway = reply(rfq);
  expect(await fetchRfq(session, rfq.id)).toEqual({ kind: 'FORBIDDEN' });
  expect(await fetchBuyerEvaluation(session, opened)).toEqual({ kind: 'FORBIDDEN' });
  expect(await fetchRfqs(session, 'BUYER')).toEqual({ kind: 'FORBIDDEN' });
  expect(await fetchRfqs(session, 'SUPPLIER')).toEqual({ kind: 'FORBIDDEN' });
  expect(gateway).not.toHaveBeenCalled();
});
it.each([
  ['RFQ opt-in', procurementProfile, rfqProfile],
  ['RFQ withdrawal', rfqProfile, procurementProfile],
  [
    'province change',
    rfqProfile,
    JSON.stringify({ provinceId: 'other', modules: ['procurement', 'rfq'] }),
  ],
] as const)('rejects live %s without contacting the gateway', async (_, startup, live) => {
  startDeployment(startup);
  expect(provinceDiscoveryEnabled()).toEqual({ procurement: true, rfq: startup === rfqProfile });
  process.env.RASTA_PROVINCE_PROFILE = live;
  const gateway = reply(rfq);
  expect(provinceDiscoveryEnabled()).toEqual({ procurement: false, rfq: false });
  expect(await fetchAggregations(session)).toEqual({ kind: 'FORBIDDEN' });
  expect(await fetchRfq(session, rfq.id)).toEqual({ kind: 'FORBIDDEN' });
  expect(gateway).not.toHaveBeenCalled();
});
it('refuses unauthorized list, detail and linked reads before the gateway', async () => {
  const supplier = { ...session, accessToken: actingAccessToken('ORG-A', ['SUPPLIER']) };
  const gateway = reply(rfq);
  expect((await fetchAggregations(supplier)).kind).toBe('FORBIDDEN');
  expect((await fetchAggregation(supplier, aggregation.id)).kind).toBe('FORBIDDEN');
  expect((await fetchDemandAggregation(supplier, rfq)).kind).toBe('FORBIDDEN');
  expect((await fetchRfqs(supplier, 'BUYER')).kind).toBe('FORBIDDEN');
  expect((await fetchRfq(supplier, rfq.id, 'BUYER')).kind).toBe('FORBIDDEN');
  expect((await fetchRfqs(session, 'SUPPLIER')).kind).toBe('FORBIDDEN');
  expect((await fetchRfq(session, rfq.id, 'SUPPLIER')).kind).toBe('FORBIDDEN');
  expect(gateway).not.toHaveBeenCalled();
});
it('refuses a replaced supplier grant before either read, including a bare detail URL', async () => {
  jest
    .mocked(webServerEnv)
    .mockReturnValue(
      loadWebServerEnv({ ...process.env, WEB_PROCUREMENT_SUPPLIER_ROLES: 'WORKSHOP' }),
    );
  const supplier = { ...session, accessToken: actingAccessToken('ORG-A', ['SUPPLIER']) };
  const gateway = reply(rfq);
  expect((await fetchRfqs(supplier, 'SUPPLIER')).kind).toBe('FORBIDDEN');
  expect((await fetchRfq(supplier, rfq.id, 'SUPPLIER')).kind).toBe('FORBIDDEN');
  expect((await fetchRfq(supplier, rfq.id)).kind).toBe('FORBIDDEN');
  expect(gateway).not.toHaveBeenCalled();
  const workshop = { ...session, accessToken: actingAccessToken('ORG-A', ['WORKSHOP']) };
  const request = reply({ items: [{ ...rfq, organizationId: 'ORG-B' }], nextCursor: null });
  expect((await fetchRfqs(workshop, 'SUPPLIER')).kind).toBe('OK');
  expect(String(request.mock.calls[0]?.[0])).toContain('side=SUPPLIER');
});
it.each(['SUPPLIER,AUDITOR', 'SUPPLIER,SYSTEM_ADMIN'])(
  'rejects forbidden supplier roles at startup (%s)',
  (roles) => {
    expect(() =>
      loadWebServerEnv({ ...process.env, WEB_PROCUREMENT_SUPPLIER_ROLES: roles }),
    ).toThrow('WEB_PROCUREMENT_SUPPLIER_ROLES');
  },
);
it.each([
  ['WEB_PROCUREMENT_RFQ_ISSUER_ROLES', ' , '],
  ['WEB_PROCUREMENT_RFQ_ISSUER_ROLES', 'ORGANIZATION_ADMIN,UNKNOWN'],
  ['WEB_PROCUREMENT_SUPPLIER_ROLES', 'SUPPLIER,AUDITOR'],
  ['WEB_PROCUREMENT_SUPPLIER_ROLES', 'SUPPLIER,SYSTEM_ADMIN'],
])('disables RFQ reads for invalid %s (%s) but keeps windows available', async (key, value) => {
  // Exercise the runtime guard even for supplier roles rejected at startup.
  const grants =
    key === 'WEB_PROCUREMENT_SUPPLIER_ROLES'
      ? { ...loadWebServerEnv(), WEB_PROCUREMENT_SUPPLIER_ROLES: value.split(',') }
      : loadWebServerEnv({ ...process.env, [key]: value });
  jest.mocked(webServerEnv).mockReturnValue(grants);
  const both = {
    ...session,
    accessToken: actingAccessToken('ORG-A', ['ORGANIZATION_ADMIN', 'SUPPLIER']),
  };
  const gateway = reply(aggregation);
  for (const side of ['BUYER', 'SUPPLIER'] as const) {
    expect((await fetchRfqs(both, side)).kind).toBe('FORBIDDEN');
    expect((await fetchRfq(both, rfq.id, side)).kind).toBe('FORBIDDEN');
  }
  expect((await fetchRfqs(session, 'BUYER')).kind).toBe('FORBIDDEN');
  expect((await fetchRfq(session, rfq.id)).kind).toBe('FORBIDDEN');
  expect(gateway).not.toHaveBeenCalled();
  expect((await fetchAggregation(both, aggregation.id)).kind).toBe('OK');
  expect(gateway).toHaveBeenCalledTimes(1);
});
it.each([
  ['tenant auditor', actingAccessToken('ORG-A', ['ORGANIZATION_ADMIN', 'SUPPLIER', 'AUDITOR'])],
  [
    'realm administrator',
    actingAccessToken('ORG-A', ['ORGANIZATION_ADMIN', 'SUPPLIER'], {
      realm_access: { roles: ['SYSTEM_ADMIN'] },
    }),
  ],
] as const)('excludes %s despite other grants', async (_label, accessToken) => {
  const excluded = { ...session, accessToken };
  const gateway = reply(rfq);
  expect((await fetchAggregations(excluded)).kind).toBe('FORBIDDEN');
  expect((await fetchRfq(excluded, rfq.id)).kind).toBe('FORBIDDEN');
  for (const side of ['BUYER', 'SUPPLIER'] as const) {
    expect((await fetchRfqs(excluded, side)).kind).toBe('FORBIDDEN');
    expect((await fetchRfq(excluded, rfq.id, side)).kind).toBe('FORBIDDEN');
  }
  expect(gateway).not.toHaveBeenCalled();
});
it('does not elevate a pinned demand reader through a tenant SYSTEM_ADMIN or foreign grants', async () => {
  const reader = {
    ...session,
    accessToken: actingAccessToken('ORG-B', [], {
      org_ids: ['ORG-A', 'ORG-B'],
      org_roles: [
        'ORG-A:SYSTEM_ADMIN',
        'ORG-A:PROCUREMENT_USER',
        'ORG-B:ORGANIZATION_ADMIN',
        'ORG-B:SUPPLIER',
      ],
    }),
  };
  const gateway = reply(rfq);
  expect(globalRealmRoles(reader.accessToken)).toEqual([]);
  const roles = sessionRoles(reader);
  expect(roles).toContain('PROCUREMENT_USER');
  expect(roles).not.toContain('ORGANIZATION_ADMIN');
  expect(roles).not.toContain('SUPPLIER');
  expect(canIssueRfq(reader)).toBe(false);
  expect((await fetchRfqs(reader, 'SUPPLIER')).kind).toBe('FORBIDDEN');
  expect((await fetchRfq(reader, rfq.id, 'SUPPLIER')).kind).toBe('FORBIDDEN');
  expect(gateway).not.toHaveBeenCalled();
});
it('rejects a bare response belonging to the other side', async () => {
  reply({ ...rfq, organizationId: 'ORG-B' });
  expect((await fetchRfq(session, rfq.id)).kind).toBe('NOT_FOUND');
  reply(rfq);
  const supplier = { ...session, accessToken: actingAccessToken('ORG-A', ['SUPPLIER']) };
  expect((await fetchRfq(supplier, rfq.id)).kind).toBe('NOT_FOUND');
});
it('restores a historical RFQ link on both reads when RFQ is re-enabled alongside rewards', async () => {
  const issued = {
    ...aggregation,
    status: 'RFQ_ISSUED',
    closedAt: aggregation.closesAt,
    rfqId: rfq.id,
  };
  for (const enabled of [true, false, true]) {
    startDeployment(
      JSON.stringify({
        provinceId: 'test',
        modules: enabled ? ['rewards', 'rfq', 'procurement'] : ['rewards', 'procurement'],
      }),
    );
    const projected = { ...issued, rfqId: enabled ? rfq.id : null };
    reply({ items: [projected], nextCursor: null });
    expect(await fetchAggregations(session)).toMatchObject({
      kind: 'OK',
      data: { items: [{ status: issued.status, rfqId: projected.rfqId }] },
    });
    reply(projected);
    expect(await fetchDemandAggregation(session, rfq)).toMatchObject({
      kind: 'OK',
      data: { status: issued.status, rfqId: projected.rfqId },
    });
  }
});
it('rejects a redacted or foreign issued window when the buyer can read RFQs', async () => {
  startDeployment(
    JSON.stringify({
      provinceId: 'test',
      modules: ['procurement', 'rfq', 'rewards'],
    }),
  );
  const issued = { ...aggregation, status: 'RFQ_ISSUED', closedAt: aggregation.closesAt };
  for (const row of [issued, { ...issued, organizationId: 'ORG-B', rfqId: rfq.id }]) {
    reply({ items: [row], nextCursor: 'private' });
    expect(await fetchAggregations(session)).toEqual({
      kind: 'MALFORMED',
      correlationId: expect.any(String),
    });
    reply(row);
    expect((await fetchDemandAggregation(session, rfq)).kind).toBe(
      row.rfqId === null ? 'MALFORMED' : 'NOT_FOUND',
    );
  }
});
it.each([rfq.id, null])(
  'withholds issued links on both reads without a buyer grant (upstream %s)',
  async (rfqId) => {
    startDeployment(procurementProfile);
    const issued = {
      ...aggregation,
      status: 'RFQ_ISSUED',
      closedAt: aggregation.closesAt,
      rfqId,
    };
    const projected = { rfqId: null, status: issued.status };
    reply({ items: [issued], nextCursor: null });
    expect(await fetchAggregations(session)).toMatchObject({
      kind: 'OK',
      data: { items: [projected] },
    });
    reply(issued);
    expect(await fetchDemandAggregation(session, rfq)).toMatchObject({
      kind: 'OK',
      data: projected,
    });
  },
);
describe('aggregation readiness against the window snapshot', () => {
  const ready = { ...aggregation, status: 'READY', closedAt: aggregation.closesAt };
  const empty = { demandCount: 0, totalQuantity: 0 };
  const zero = { ...ready.setting, minQuantity: 0 };
  const close = { ...ready.setting, shortfallPolicy: 'CLOSE' };
  const refer = { ...ready.setting, shortfallPolicy: 'REFER' };
  const extended = { ...aggregation, extensionCount: 2, closesAt: '2026-12-22T08:00:00Z' };
  const cancelled = {
    ...ready,
    status: 'CANCELLED',
    cancelledAt: ready.closedAt,
    cancelReason: 'synthetic-reason',
  };

  it.each([
    { ...empty, setting: zero },
    { demandCount: 0 },
    { totalQuantity: 2 },
    { demandCount: 11, totalQuantity: 10 },
    { ...aggregation, totalQuantity: 0 },
    { ...aggregation, demandCount: 0 },
    { openedAt: ready.closesAt },
    { openedAt: ready.closesAt, closesAt: ready.openedAt },
    { closedAt: null },
    { closedAt: undefined },
    { closedAt: '2026-12-20T11:29:59.999+03:30' },
    { openedAt: '2026-12-19T08:00:00.0001Z', closesAt: '2026-12-20T08:00:00.0001Z' },
    { status: 'OPEN' },
    { extensionCount: 1 },
    { ...extended, setting: close },
    { ...extended, setting: zero },
    { status: 'REFERRED', setting: close },
    { status: 'REFERRED', setting: refer },
    { status: 'REFERRED', setting: close, totalQuantity: 2 },
    { status: 'REFERRED', setting: refer, ...empty },
    { status: 'LAPSED', setting: close },
    { status: 'LAPSED', setting: refer, totalQuantity: 2 },
    { status: 'LAPSED', totalQuantity: 2 },
    { status: 'RFQ_ISSUED', rfqId: rfq.id, totalQuantity: 2 },
    { cancelledAt: ready.closedAt },
    { ...cancelled, cancelledAt: ready.openedAt },
    { ...cancelled, totalQuantity: 2 },
  ])('rejects the detail and entire mixed page for inconsistent window %#', async (fields) => {
    const invalid = { ...ready, ...fields, id: 'AGG-2' };
    const malformed = { kind: 'MALFORMED', correlationId: expect.any(String) };
    reply(invalid);
    expect(await fetchAggregation(session, invalid.id)).toStrictEqual(malformed);
    reply({ items: [ready, invalid], nextCursor: 'more' });
    expect(await fetchAggregations(session)).toStrictEqual(malformed);
  });

  it.each([
    ready,
    { ...ready, demandCount: 3, setting: zero },
    { ...ready, status: 'LAPSED', ...empty, setting: zero },
    { ...ready, status: 'LAPSED', ...empty, setting: refer },
    { ...ready, status: 'LAPSED', totalQuantity: 2, setting: close },
    { ...ready, status: 'REFERRED', totalQuantity: 2, setting: refer },
    { ...aggregation, ...empty },
    { ...aggregation, totalQuantity: 2 },
    aggregation,
    extended,
    { ...extended, ...empty, status: 'LAPSED', closedAt: extended.closesAt },
    { ...extended, status: 'READY', closedAt: '2026-12-22T11:31:00+03:30' },
    cancelled,
  ])('preserves $status with $totalQuantity units at minimum $setting.minQuantity', async (row) => {
    reply(row);
    expect(await fetchAggregation(session, row.id)).toEqual({ kind: 'OK', data: row });
    reply({ items: [row], nextCursor: null });
    const page = await fetchAggregations(session);
    expect(page).toMatchObject({
      kind: 'OK',
      data: { items: [{ status: row.status, totalQuantity: row.totalQuantity }] },
    });
    if (page.kind === 'OK') {
      for (const field of ['cancelReason', 'cancelledAt', 'closedAt', 'version'])
        expect(page.data.items[0]).not.toHaveProperty(field);
    }
  });
});
it('rejects links on unissued windows even when RFQ is disabled', async () => {
  startDeployment(procurementProfile);
  const invalid = {
    ...aggregation,
    status: 'READY',
    closedAt: aggregation.closesAt,
    rfqId: rfq.id,
  };
  reply({ items: [invalid], nextCursor: null });
  expect((await fetchAggregations(session)).kind).toBe('MALFORMED');
  reply(invalid);
  expect((await fetchDemandAggregation(session, rfq)).kind).toBe('MALFORMED');
});
it.each(profiles.accepted)('enables RFQ discovery for opaque profile %#', (selection) => {
  startDeployment(JSON.stringify(selection));
  expect(provinceDiscoveryEnabled()).toEqual({ procurement: true, rfq: true });
});
it.each([
  ...profiles.duplicateKeys,
  ...profiles.rejected.map((selection) => JSON.stringify(selection)),
  '{',
  '{}',
  '{"capabilities":{"procurement":true,"rfq":true}}',
  '{"modules":["procurement","rfq"]}',
  '{"provinceId":"","modules":["procurement","rfq"]}',
  '{"provinceId":"test","modules":"procurement,rfq"}',
  '{"provinceId":"test","modules":["procurement","rfq","rfq"]}',
  '{"provinceId":"test","modules":["procurement","rfq","extra"]}',
  '{"provinceId":"test","modules":["procurement","rfq"],"rfq":true}',
  '{"capabilities":{"procurement":true,"rfq":true,"buyer":false}}',
])('fails closed for invalid profile %#', async (raw) => {
  process.env.RASTA_PROVINCE_PROFILE = raw;
  expect(provinceDiscoveryEnabled()).toEqual({ procurement: false, rfq: false });
  const gateway = reply(rfq);
  expect((await fetchAggregations(session)).kind).toBe('FORBIDDEN');
  expect((await fetchRfq(session, rfq.id)).kind).toBe('FORBIDDEN');
  expect(gateway).not.toHaveBeenCalled();
});
it('requests buyer RFQs and discards quotation data', async () => {
  const request = reply({ items: [rfq], nextCursor: null });
  const result = await fetchRfqs(session, 'BUYER', 'RFQ-2');
  expect(String(request.mock.calls[0]?.[0])).toContain('/v1/rfqs?side=BUYER&limit=20&cursor=RFQ-2');
  expect(result.kind).toBe('OK');
  expect(JSON.stringify(result)).not.toContain('secret');
});
it('rejects foreign buyer rows and mismatched detail', async () => {
  reply({ items: [{ ...rfq, organizationId: 'ORG-B' }], nextCursor: null });
  expect((await fetchRfqs(session, 'BUYER')).kind).toBe('MALFORMED');
  reply({ ...rfq, id: 'RFQ-2' });
  expect((await fetchRfq(session, 'RFQ-1', 'BUYER')).kind).toBe('NOT_FOUND');
});
it('uses the supplier endpoint and rejects an own-buyer row', async () => {
  const supplier = { ...session, accessToken: actingAccessToken('ORG-A', ['SUPPLIER']) };
  const request = reply({ items: [{ ...rfq, organizationId: 'ORG-B' }], nextCursor: null });
  expect((await fetchRfqs(supplier, 'SUPPLIER')).kind).toBe('OK');
  expect(String(request.mock.calls[0]?.[0])).toContain('side=SUPPLIER');
  reply({ items: [rfq], nextCursor: null });
  expect((await fetchRfqs(supplier, 'SUPPLIER')).kind).toBe('MALFORMED');
});
it('keeps only published requirements from an authorized invitation with generated IDs', async () => {
  const supplier = { ...session, accessToken: actingAccessToken('ORG-A', ['SUPPLIER']) };
  const invitation = {
    ...rfq,
    id: 'RFQ_01JABCDEFGHJKMNPQRSTVWXYZ2',
    organizationId: 'ORG_01JABCDEFGHJKMNPQRSTVWXYZ1',
    aggregationId: 'AGG_01JABCDEFGHJKMNPQRSTVWXYZ3',
    criteria: [{ ...rfq.criteria[0], answer: 'private-answer' }],
    sealedQuotation: { ciphertext: 'private-ciphertext', amountRial: '987654321' },
    quotationCount: 2,
  };
  reply({ items: [invitation], nextCursor: null });
  const list = await fetchRfqs(supplier, 'SUPPLIER');
  reply(invitation);
  const detail = await fetchRfq(supplier, invitation.id, 'SUPPLIER');
  const published = {
    id: invitation.id,
    organizationId: invitation.organizationId,
    aggregationId: null,
    productId: rfq.productId,
    status: rfq.status,
    totalQuantity: rfq.totalQuantity,
    quotationClosingAt: rfq.quotationClosingAt,
    issuedAt: rfq.issuedAt,
    buyerFields: false,
  };
  expect(list).toStrictEqual({ kind: 'OK', data: { items: [published], nextCursor: null } });
  expect(detail).toStrictEqual({
    kind: 'OK',
    data: {
      ...published,
      version: rfq.version,
      procurementNature: rfq.procurementNature,
      criteria: rfq.criteria,
      closedAt: null,
      cancelledAt: null,
    },
  });
});
it.each([undefined, '7', 0, 1.5, Number.MAX_SAFE_INTEGER + 1])(
  'rejects an invalid detail version (%s)',
  async (version) => {
    reply({ ...rfq, version });
    expect((await fetchRfq(session, rfq.id, 'BUYER')).kind).toBe('MALFORMED');
  },
);

it('rejects foreign aggregation pages and missing cursors', async () => {
  reply({ items: [{ ...aggregation, organizationId: 'ORG-B' }], nextCursor: null });
  expect((await fetchAggregations(session)).kind).toBe('MALFORMED');
  reply({ items: [aggregation] });
  expect((await fetchAggregations(session)).kind).toBe('MALFORMED');
});
it('distinguishes refusals, missing resources and service errors', async () => {
  reply({}, 403);
  expect((await fetchAggregations(session)).kind).toBe('FORBIDDEN');
  reply({}, 404);
  expect((await fetchAggregations(session)).kind).toBe('NOT_FOUND');
  reply({}, 503);
  expect((await fetchAggregations(session)).kind).toBe('UNAVAILABLE');
  reply({}, 404);
  expect((await fetchRfq(session, 'RFQ-1', 'BUYER')).kind).toBe('NOT_FOUND');
  reply({}, 503);
  expect((await fetchRfqs(session, 'BUYER')).kind).toBe('UNAVAILABLE');
});

it('fails closed on inconsistent criteria or missing lifecycle timestamps', async () => {
  for (const fields of [
    { closedAt: undefined },
    { cancelledAt: 'bad' },
    { criteria: [{ ...rfq.criteria[0], weightBp: 9999 }] },
    { criteria: [{ ...rfq.criteria[0], scoringMethod: 'PASS_FAIL' }] },
    { criteria: [0, 1].map(() => ({ ...rfq.criteria[0], weightBp: 5000 })) },
    { totalQuantity: 2147483648 },
  ]) {
    reply({ ...rfq, ...fields });
    expect((await fetchRfq(session, rfq.id)).kind).toBe('MALFORMED');
  }
});

async function discovery(reader: WebSession | null, query: PageParams): Promise<string> {
  jest.mocked(currentSession).mockResolvedValueOnce(reader);
  return renderToStaticMarkup(await DiscoveryPage({ searchParams: Promise.resolve(query) }));
}

function expectQueueRead(
  request: jest.Mock,
  organizationId: string,
  query: Record<string, string>,
): void {
  expect(request).toHaveBeenCalledTimes(1);
  const [url, init] = request.mock.calls[0] as [string, RequestInit];
  const target = new URL(url);
  expect(target.pathname).toBe('/v1/rfqs');
  expect(Object.fromEntries(target.searchParams)).toEqual({ limit: '20', ...query });
  expect(init).toMatchObject({ method: 'GET', cache: 'no-store', redirect: 'manual' });
  const headers = new Headers(init.headers);
  expect(headers.get('x-organization-id')).toBe(organizationId);
  expect(headers.has('authorization')).toBe(true);
}

it('drops the previous organization’s view, status and cursor before reading the new queue', async () => {
  const switched = {
    ...session,
    organizationId: 'ORG-B',
    accessToken: actingAccessToken('ORG-B', ['SUPPLIER']),
  };
  const request = reply({ items: [], nextCursor: null });
  const html = await discovery(switched, {
    ctx: pageContext(session),
    view: 'buyer',
    status: 'EVALUATED',
    cursor: 'RFQ-11',
  });
  expectQueueRead(request, 'ORG-B', { side: 'SUPPLIER' });
  expect(html).toContain(pageContext(switched));
  expect(html).not.toContain(pageContext(session));
  expect(html).not.toContain('RFQ-11');
  expect(html).toContain('دعوت‌نامه‌ای برای سازمان فعال یافت نشد');
});

it.each([{ status: 'UNKNOWN' }, { status: ['PUBLISHED', 'EVALUATED'] }])(
  'rejects malformed or repeated status before a gateway read %#',
  async ({ status }) => {
    const request = reply({});
    await expect(
      discovery(session, { ctx: pageContext(session), view: 'buyer', status }),
    ).rejects.toThrow('not found');
    expect(request).not.toHaveBeenCalled();
  },
);

it('keeps only tagged queue navigation on the page login redirect', async () => {
  const ctx = pageContext(session);
  const path = `/procurement/discovery?view=supplier&status=PUBLISHED&cursor=RFQ-11&ctx=${ctx}`;
  await expect(
    discovery(null, {
      ctx,
      view: 'supplier',
      status: 'PUBLISHED',
      cursor: 'RFQ-11',
      price: 'private',
    }),
  ).rejects.toThrow(new Error(`/login?returnTo=${encodeURIComponent(path)}`));
});

describe.each(['BUYER', 'SUPPLIER'] as const)('%s RFQ reads', (side) => {
  const reader =
    side === 'BUYER'
      ? session
      : { ...session, accessToken: actingAccessToken('ORG-A', ['SUPPLIER']) };
  const organizationId = side === 'BUYER' ? 'ORG-A' : 'ORG-B';
  const deadline = rfq.quotationClosingAt;
  const early = '2026-12-20T11:29:59.999+03:30';
  const late = '2026-12-20T08:01:00.000Z';

  describe('discovery pagination', () => {
    const full = Array.from({ length: 20 }, (_, index) => `RFQ-${30 - index}`);
    const short = full.slice(0, -1);
    const evaluated = { ...rfq, version: 4, closedAt: deadline, status: 'EVALUATED' };
    const filtered = side === 'BUYER' ? evaluated : rfq;
    const status = side === 'BUYER' ? 'EVALUATED' : 'PUBLISHED';

    it(`renders two ${status} pages without exposing sealed quotations`, async () => {
      for (const { ids, cursor, nextCursor } of [
        { ids: full, cursor: undefined, nextCursor: 'RFQ-11' },
        { ids: ['RFQ-10'], cursor: 'RFQ-11', nextCursor: null },
      ]) {
        const items = ids.map((id) => ({ ...filtered, organizationId, id }));
        const request = reply({ items, nextCursor });
        const html = await discovery(reader, {
          ctx: pageContext(reader),
          view: side.toLowerCase(),
          status,
          cursor,
        });
        expectQueueRead(request, 'ORG-A', { side, status, ...(cursor ? { cursor } : {}) });
        for (const id of ids) expect(html).toContain(`/procurement/discovery/${id}?`);
        expect(html).not.toContain('secret');
        if (side === 'SUPPLIER') expect(html).not.toContain(rfq.aggregationId);
      }
    });

    it('projects only permitted fields before a filtered page reaches the screen', async () => {
      reply({ items: [{ ...filtered, organizationId }], nextCursor: null });
      const result = await fetchRfqs(reader, side, undefined, status);
      expect(result.kind).toBe('OK');
      expect(JSON.stringify(result)).not.toMatch(/quotations|secret|criteria/);
      if (side === 'SUPPLIER') expect(JSON.stringify(result)).not.toContain(rfq.aggregationId);
    });

    it('withholds the page and cursor if a valid last row has another status', async () => {
      const items = short.map((id) => ({ ...filtered, organizationId, id }));
      const other = side === 'BUYER' ? rfq : evaluated;
      const last = { ...other, organizationId, id: 'RFQ-11' };
      reply({ items: [...items, last], nextCursor: last.id });
      expect(await fetchRfqs(reader, side, undefined, status)).toStrictEqual({
        kind: 'MALFORMED',
        correlationId: expect.any(String),
      });
    });

    it('withholds the entire first page and continuation for an unauthorized last row', async () => {
      const unauthorized =
        side === 'BUYER'
          ? { organizationId: 'ORG-B' }
          : { invitedSupplierOrganizationIds: ['ORG-A'] };
      const items = short.map((id) => ({ ...rfq, organizationId, id }));
      const last = { ...rfq, organizationId, id: 'RFQ-11', ...unauthorized };
      reply({ items: [...items, last], nextCursor: last.id });
      expect(await fetchRfqs(reader, side)).toStrictEqual({
        kind: 'MALFORMED',
        correlationId: expect.any(String),
      });
    });

    it.each([
      { ids: [], nextCursor: null },
      { ids: short, nextCursor: null },
      { ids: full, nextCursor: null },
      { ids: full, nextCursor: 'RFQ-11' },
    ])('accepts a consistent page %#', async ({ ids, nextCursor }) => {
      reply({ items: ids.map((id) => ({ ...rfq, organizationId, id })), nextCursor });
      const result = await fetchRfqs(reader, side, 'RFQ-31');
      expect(result).toMatchObject({
        kind: 'OK',
        data: { items: ids.map((id) => ({ id })), nextCursor },
      });
      expect(JSON.stringify(result)).not.toContain('secret');
    });

    it.each([
      { problem: 'oversized', ids: [...full, 'RFQ-10'], nextCursor: null },
      { problem: 'duplicate', ids: ['RFQ-30', 'RFQ-29', 'RFQ-29'], nextCursor: null },
      { problem: 'out of order', ids: ['RFQ-30', 'RFQ-28', 'RFQ-29'], nextCursor: null },
      { problem: 'at cursor', ids: ['RFQ-31', 'RFQ-30'], nextCursor: null },
      { problem: 'above cursor', ids: ['RFQ-32', 'RFQ-30'], nextCursor: null },
      { problem: 'empty with continuation', ids: [], nextCursor: 'RFQ-11' },
      { problem: 'short with continuation', ids: short, nextCursor: 'RFQ-12' },
      { problem: 'continuation before last row', ids: full, nextCursor: 'RFQ-12' },
      { problem: 'continuation past last row', ids: full, nextCursor: 'RFQ-10' },
    ])('rejects $problem without returning data', async ({ ids, nextCursor }) => {
      reply({ items: ids.map((id) => ({ ...rfq, organizationId, id })), nextCursor });
      expect(await fetchRfqs(reader, side, 'RFQ-31')).toStrictEqual({
        kind: 'MALFORMED',
        correlationId: expect.any(String),
      });
    });
  });

  it.each([
    ['2026-12-20T11:30:00.0001+03:30', 'OK'],
    ['2026-12-20T11:30:00.00090+03:30', 'MALFORMED'],
    ['2026-12-20T03:00:00.00091-05:00', 'MALFORMED'],
    [late, 'MALFORMED'],
  ])(
    'checks issuance %s against the same strict deadline on both reads',
    async (issuedAt, kind) => {
      const row = {
        ...rfq,
        organizationId,
        issuedAt,
        quotationClosingAt: '2026-12-20T08:00:00.0009Z',
      };
      reply({ items: [{ ...rfq, organizationId, id: 'RFQ-2' }, row], nextCursor: null });
      const page = await fetchRfqs(reader, side);
      expect(page.kind).toBe(kind);
      if (kind === 'MALFORMED') expect(page).not.toHaveProperty('data');
      reply(row);
      expect((await fetchRfq(reader, rfq.id, side)).kind).toBe(kind);
    },
  );

  function readDetail(fields: {
    status: string;
    version?: number;
    issuedAt?: string;
    closedAt?: string | null;
    cancelledAt?: string | null;
  }): ReturnType<typeof fetchRfq> {
    reply({ ...rfq, organizationId, ...fields });
    return fetchRfq(reader, rfq.id, side);
  }

  it.each([
    { status: 'PUBLISHED', issuedAt: deadline },
    { status: 'PUBLISHED', issuedAt: late },
    { status: 'PUBLISHED', closedAt: deadline },
    { status: 'PUBLISHED', cancelledAt: early },
    { status: 'CANCELLED', version: 2, cancelledAt: null },
    { status: 'CANCELLED', version: 3, closedAt: deadline, cancelledAt: null },
    { status: 'CANCELLED', version: 2, cancelledAt: '2026-12-16T07:59:59.999Z' },
    { status: 'CANCELLED', version: 3, closedAt: early, cancelledAt: late },
    { status: 'CANCELLED', version: 3, closedAt: late, cancelledAt: deadline },
    {
      status: 'CANCELLED',
      version: 3,
      closedAt: '2026-12-20T08:00:00.0001Z',
      cancelledAt: deadline,
    },
  ])('rejects inconsistent timestamps %j', async (fields) => {
    expect(await readDetail(fields)).toMatchObject({ kind: 'MALFORMED' });
  });

  it.each([
    { status: 'PUBLISHED', version: 999 },
    { status: 'CLOSED', version: 1, closedAt: deadline },
    { status: 'EVALUATING', version: 2, closedAt: deadline },
    { status: 'EVALUATED', version: 3, closedAt: deadline },
    { status: 'AWARDED', version: 4, closedAt: deadline },
    { status: 'CANCELLED', version: 3, cancelledAt: late },
    { status: 'CANCELLED', version: 2, closedAt: deadline, cancelledAt: late },
    { status: 'CANCELLED', version: 6, closedAt: deadline, cancelledAt: late },
  ])('rejects unreachable $status v$version in detail and mixed pages', async (fields) => {
    expect((await readDetail(fields)).kind).toBe('MALFORMED');
    const row = { ...rfq, organizationId };
    reply({
      items: [
        { ...row, id: 'RFQ-2' },
        { ...row, ...fields },
      ],
      nextCursor: null,
    });
    expect(await fetchRfqs(reader, side)).toEqual({
      kind: 'MALFORMED',
      correlationId: expect.any(String),
    });
  });

  it.each([
    ['CLOSED', 2],
    ['EVALUATING', 3],
    ['EVALUATED', 4],
    ['AWARDED', 5],
  ] as const)(
    'requires closure at or after the deadline and no cancellation for %s',
    async (status, version) => {
      for (const closedAt of [null, early]) {
        expect((await readDetail({ status, version, closedAt })).kind).toBe('MALFORMED');
      }
      expect(
        (await readDetail({ status, version, closedAt: deadline, cancelledAt: late })).kind,
      ).toBe('MALFORMED');
      expect((await readDetail({ status, version, closedAt: deadline })).kind).toBe('OK');
    },
  );

  it.each([
    { version: 2, closedAt: null, cancelledAt: rfq.issuedAt },
    { version: 2, closedAt: null, cancelledAt: early },
    { version: 2, closedAt: null, cancelledAt: late },
    { version: 3, closedAt: deadline, cancelledAt: late },
    { version: 4, closedAt: '2026-12-20T11:30:00+03:30', cancelledAt: deadline },
    { version: 5, closedAt: late, cancelledAt: late },
  ])('accepts cancellation %j', async (timestamps) => {
    const fields = { status: 'CANCELLED', ...timestamps };
    const result = await readDetail(fields);
    expect(result).toMatchObject({ kind: 'OK', data: fields });
    expect(result).not.toHaveProperty('data.quotations');
  });
});

it('never sends a discovery request without an acting organization', async () => {
  const empty = { ...session, organizationId: null, accessToken: actingAccessToken(null) };
  const request = reply({});
  expect(await fetchRfqs(empty, 'SUPPLIER')).toEqual({ kind: 'NOT_FOUND' });
  expect(await fetchRfq(empty, rfq.id)).toEqual({ kind: 'NOT_FOUND' });
  expect(await fetchAggregations(empty)).toEqual({ kind: 'NOT_FOUND' });
  expect(await fetchDemandAggregation(empty, rfq)).toEqual({ kind: 'NOT_FOUND' });
  expect(request).not.toHaveBeenCalled();
});

it('refuses all reads when the refreshed token has lost access to the pinned organization', async () => {
  const lost = { ...session, accessToken: actingAccessToken('ORG-B', ['SUPPLIER']) };
  const request = reply(rfq);
  await expect(fetchRfqs(lost, 'SUPPLIER')).rejects.toThrow(UnresolvedSessionOrganization);
  await expect(fetchRfq(lost, rfq.id)).rejects.toThrow(UnresolvedSessionOrganization);
  await expect(fetchAggregations(lost)).rejects.toThrow(UnresolvedSessionOrganization);
  await expect(fetchDemandAggregation(lost, rfq)).rejects.toThrow(UnresolvedSessionOrganization);
  expect(request).not.toHaveBeenCalled();
});

it.each(['.', '..', 'RFQ-1/../RFQ-2', 'AGG-1', 'aggregations'])(
  'does not forward invalid RFQ target %s to the gateway',
  async (id) => {
    const request = reply(rfq);
    expect(await fetchRfq(session, id)).toEqual({ kind: 'NOT_FOUND' });
    expect(request).not.toHaveBeenCalled();
  },
);

it.each(['.', '..', 'AGG-1%2Fother', 'RFQ-1'])(
  'does not forward invalid window target %s to the gateway',
  async (aggregationId) => {
    const request = reply(aggregation);
    expect(await fetchAggregation(session, aggregationId)).toEqual({ kind: 'NOT_FOUND' });
    expect(await fetchDemandAggregation(session, { ...rfq, aggregationId })).toEqual({
      kind: 'NOT_FOUND',
    });
    expect(request).not.toHaveBeenCalled();
  },
);

it('rejects mixed pages without returning a partial list or cursor', async () => {
  const foreign = { ...rfq, organizationId: 'ORG-B' };
  reply({ items: [{ ...rfq, id: 'RFQ-2' }, foreign], nextCursor: null });
  expect(await fetchRfqs(session, 'BUYER')).toEqual({
    kind: 'MALFORMED',
    correlationId: expect.any(String),
  });
  reply({
    items: [aggregation, { ...aggregation, id: 'AGG-2', organizationId: 'ORG-B' }],
    nextCursor: 'private',
  });
  expect(await fetchAggregations(session)).toEqual({
    kind: 'MALFORMED',
    correlationId: expect.any(String),
  });
});

it('rejects invalid outbound links in otherwise authorized records', async () => {
  for (const fields of [{ id: 'aggregations' }, { aggregationId: '..' }]) {
    reply({ items: [{ ...rfq, ...fields }], nextCursor: null });
    expect((await fetchRfqs(session, 'BUYER')).kind).toBe('MALFORMED');
  }
  reply({ ...rfq, aggregationId: 'RFQ-2' });
  expect((await fetchRfq(session, rfq.id)).kind).toBe('MALFORMED');
  reply({ items: [{ ...aggregation, id: '..' }], nextCursor: null });
  expect((await fetchAggregations(session)).kind).toBe('MALFORMED');
});
