/** @jest-environment node */
import type * as transport from '@/server/credential-fetch';
import { currentSession } from '@/server/current-session';
import { pageContext } from '@/server/page-context';
import { rankedQuotationTag, type RfqDetail } from '@/server/rfqs';
import type { WebSession } from '@/server/session';
import { rfqProfile } from '@/test/procurement/profiles';
import { actingAccessToken } from '@/test/session-token';
import { submitRfqApprovalPreview } from './selection-actions';

jest.mock('@/server/current-session', () => ({
  currentSession: jest.fn(),
  missingSessionReason: () => 'NO_SESSION',
}));
jest.mock('@/server/credential-fetch', () => {
  const actual = jest.requireActual<typeof transport>('@/server/credential-fetch');
  const credentialFetch: typeof actual.credentialFetch = (input, init) =>
    actual.credentialFetch(input, init, gateway);
  return { ...actual, credentialFetch };
});

const gateway = jest.fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>();
const buyer: WebSession = {
  subject: 'test',
  username: 'buyer',
  organizationId: 'ORG-A',
  accessToken: actingAccessToken('ORG-A', ['ORGANIZATION_ADMIN'], { rasta_uid: 'USR-test' }),
  accessTokenExpiresAt: 2000000000,
  refreshToken: 'test-refresh',
  csrfToken: 'test-csrf',
  issuedAt: 1900000000,
};
const rfq: RfqDetail = {
  id: 'RFQ_01J00000000000000000000000',
  version: 4,
  status: 'EVALUATED',
  organizationId: 'ORG-A',
  aggregationId: 'AGG-1',
  productId: 'part',
  totalQuantity: 3,
  procurementNature: 'INQUIRY',
  issuedAt: '2026-12-10T08:00:00.000Z',
  quotationClosingAt: '2026-12-15T08:00:00.000Z',
  closedAt: '2026-12-15T08:00:00.000Z',
  cancelledAt: null,
  buyerFields: false,
  criteria: [
    {
      code: 'QUALITY',
      label: 'کیفیت',
      weightBp: 10000,
      scoringMethod: 'MANUAL_SCORE',
      maxScore: 10,
    },
  ],
};
const first = {
  quotationId: 'QOT_01J00000000000000000000001',
  supplierOrganizationId: 'ORG-B',
  unitPriceMinor: '9007199254740993',
  amountMinor: '27021597764222979',
};
const second = {
  quotationId: 'QOT_01J00000000000000000000002',
  supplierOrganizationId: 'ORG-C',
  unitPriceMinor: '60',
  amountMinor: '180',
};
const step = {
  stepOrder: 2,
  authorityOrganizationId: 'ORG-D',
  role: 'ORGANIZATION_ADMIN',
  label: 'تأیید مدیر',
};
const last = { ...step, stepOrder: 4, role: 'PROCUREMENT_USER', label: 'بازبینی خرید' };
const terms = {
  rfqId: rfq.id,
  rfqVersion: 4,
  revision: 2,
  quantity: 3,
  ...first,
  steps: [step, last],
};
const unavailable = { kind: 'UNAVAILABLE' };
const root = `http://gateway.test:3000/v1/rfqs/${rfq.id}`;

beforeEach(() => {
  Object.assign(process.env, {
    API_GATEWAY_URL: 'http://gateway.test:3000',
    OIDC_ISSUER_URL: 'http://keycloak.test/realms/rasta',
    OIDC_CLIENT_ID: 'rasta-web',
    WEB_PUBLIC_ORIGIN: 'http://localhost:3200',
    WEB_SESSION_SECRET: 'synthetic-test-session-key-for-preview-only',
    RASTA_PROVINCE_PROFILE: rfqProfile,
    WEB_PROCUREMENT_RFQ_ISSUER_ROLES: 'ORGANIZATION_ADMIN',
  });
  gateway.mockReset();
  jest.mocked(currentSession).mockResolvedValue(buyer);
});

function form(id = first.quotationId, reason = ''): FormData {
  const data = new FormData();
  data.set('csrf', buyer.csrfToken);
  data.set('context', pageContext(buyer));
  data.set('rfqId', rfq.id);
  data.set('version', String(rfq.version));
  data.set('quotationTag', rankedQuotationTag(rfq, id));
  data.set('justification', reason);
  return data;
}

function answer(value: unknown, status = 200): void {
  gateway.mockImplementationOnce(async () => Response.json(value, { status }));
}

function frozen(tied = false): void {
  answer(rfq);
  answer({
    rfqId: rfq.id,
    ready: true,
    readinessBlockedBy: null,
    ownScoring: [],
    rows: [
      { quotationId: first.quotationId, rank: 1, tied, totalScaled: '10000000' },
      {
        quotationId: second.quotationId,
        rank: tied ? 1 : 2,
        tied,
        totalScaled: tied ? '10000000' : '0',
      },
    ],
  });
  answer({
    rfqId: rfq.id,
    opened: true,
    count: 2,
    items: [first, second].map(({ quotationId, supplierOrganizationId, unitPriceMinor }) => ({
      quotationId,
      supplierOrganizationId,
      status: 'SUBMITTED',
      receivedAt: '2026-12-12T08:00:00.000Z',
      content: { unitPriceMinor, answers: [{ criterionCode: 'QUALITY', answer: 'مناسب' }] },
    })),
  });
}

it('rechecks each finalist and posts only the preview command without a replay key', async () => {
  for (const bid of [first, second]) {
    const reason = bid === first ? '' : '  ا\u0653ماده\r\nتحویل  ';
    frozen();
    answer({ ...terms, ...bid });
    expect(await submitRfqApprovalPreview(form(bid.quotationId, reason))).toEqual({
      kind: 'PREVIEW',
      data: { ...terms, ...bid },
    });
    expect(gateway.mock.calls.map(([url, init]) => [String(url), init?.method ?? 'GET'])).toEqual([
      [root, 'GET'],
      [root + '/evaluation', 'GET'],
      [root + '/quotations', 'GET'],
      [root + '/purchase-order/approval-preview', 'POST'],
    ]);
    for (const [, init] of gateway.mock.calls) {
      const headers = new Headers(init?.headers);
      expect(headers.get('authorization')).toBe('Bearer ' + buyer.accessToken);
      expect(headers.get('x-organization-id')).toBe('ORG-A');
      expect(headers.has('idempotency-key')).toBe(false);
    }
    expect(JSON.parse(String(gateway.mock.calls[3]?.[1]?.body))).toEqual({
      expectedVersion: 4,
      quotationId: bid.quotationId,
      ...(reason ? { justification: 'آماده\nتحویل' } : {}),
    });
    gateway.mockClear();
  }
});

it.each([
  ['csrf', 'wrong'],
  ['context', 'wrong'],
  ['rfqId', '../RFQ-1'],
  ['quotationId', first.quotationId],
  ['justification', '\u202e'],
  ['justification', 'ف'.repeat(2001)],
])('rejects invalid or injected %s before any read', async (field, value) => {
  const data = form();
  data.set(field, value);
  expect(await submitRfqApprovalPreview(data)).toEqual(unavailable);
  expect(gateway).not.toHaveBeenCalled();
});

it('refuses duplicate fields, expired sessions, changed organizations and unauthorized principals', async () => {
  const data = form();
  data.append('csrf', buyer.csrfToken);
  expect(await submitRfqApprovalPreview(data)).toEqual(unavailable);
  const session = jest.mocked(currentSession);
  session.mockResolvedValueOnce(null);
  expect(await submitRfqApprovalPreview(form())).toEqual({ kind: 'REFUSED', reason: 'NO_SESSION' });
  for (const [org, roles, claims] of [
    ['ORG-E', ['ORGANIZATION_ADMIN'], { rasta_uid: 'USR-test' }],
    ['ORG-A', ['ORGANIZATION_ADMIN'], {}],
    ['ORG-A', ['PROCUREMENT_USER'], { rasta_uid: 'USR-test' }],
    ['ORG-A', ['ORGANIZATION_ADMIN', 'AUDITOR'], { rasta_uid: 'USR-test' }],
    ['ORG-A', ['SUPPLIER'], { rasta_uid: 'USR-test' }],
  ] as const) {
    session.mockResolvedValueOnce({
      ...buyer,
      organizationId: org,
      accessToken: actingAccessToken(org, roles, claims),
    });
    expect(await submitRfqApprovalPreview(form())).toEqual(unavailable);
  }
  expect(gateway).not.toHaveBeenCalled();
});

it.each([{ organizationId: 'ORG-E' }, { version: 5, status: 'AWARDED' }])(
  'stops at a foreign or changed RFQ %j',
  async (change) => {
    answer({ ...rfq, ...change });
    expect(await submitRfqApprovalPreview(form())).toEqual(unavailable);
    expect(gateway).toHaveBeenCalledTimes(1);
  },
);

it('rejects stale input and an unranked tag before price reads', async () => {
  answer(rfq);
  const stale = form();
  stale.set('version', '3');
  expect(await submitRfqApprovalPreview(stale)).toEqual(unavailable);
  expect(gateway).toHaveBeenCalledTimes(1);
  frozen();
  expect(await submitRfqApprovalPreview(form('QOT-other'))).toEqual(unavailable);
  expect(gateway).toHaveBeenCalledTimes(3);
});

it.each([first, second])(
  'requires visible justification for tied or lower ranked $quotationId',
  async (bid) => {
    frozen(bid === first);
    expect(await submitRfqApprovalPreview(form(bid.quotationId, '\u200c\u064e'))).toEqual(
      unavailable,
    );
    expect(gateway).toHaveBeenCalledTimes(3);
  },
);

it.each([403, 409, 422, 503])(
  'withholds stale or denied preview without retry on %i',
  async (status) => {
    frozen();
    answer({ message: 'private', ...terms }, status);
    expect(await submitRfqApprovalPreview(form())).toEqual(unavailable);
    expect(gateway).toHaveBeenCalledTimes(4);
  },
);

it.each([
  { rfqId: 'RFQ_01J00000000000000000000003' },
  { rfqVersion: 3 },
  { quotationId: second.quotationId },
  { revision: 0 },
  { supplierOrganizationId: 'ORG-E' },
  { quantity: 4 },
  { unitPriceMinor: '9007199254740992' },
  { amountMinor: '27021597764222978' },
  { steps: [] },
  { steps: [last, step] },
  { steps: [{ ...step, stepOrder: 21 }] },
  { steps: [step, step] },
  { steps: [{ ...step, role: 'AUDITOR' }] },
  { steps: [{ ...step, minAmountMinor: '1' }] },
  { justification: 'private' },
])('withholds malformed or mismatched terms (case %#)', async (change) => {
  frozen();
  answer({ ...terms, ...change });
  expect(await submitRfqApprovalPreview(form())).toEqual(unavailable);
  expect(gateway).toHaveBeenCalledTimes(4);
});
