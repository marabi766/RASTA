/** @jest-environment node */
import { checkRfqCancel, submitRfqCancel } from '@/app/procurement/discovery/[id]/cancel-actions';
import { BASELINE_FIELD, CSRF_FIELD } from '@/lib/form-fields';
import { procurementProfile, rfqProfile } from '@/test/procurement/profiles';
import { actingAccessToken } from '@/test/session-token';

import type * as transport from './credential-fetch';
import { currentSession } from './current-session';
import { demandReplayWindowSeconds } from './demand-replay';
import type * as serverEnv from './env';
import { loadWebServerEnv, webServerEnv } from './env';
import { cancelRfq, mintRfqCancel, readRfqCancellation } from './rfq-cancel';
import type { WebSession } from './session';

jest.mock('./current-session', () => ({ currentSession: jest.fn() }));
jest.mock('./env', () => {
  const env = jest.requireActual<typeof serverEnv>('./env');
  return { ...env, webServerEnv: jest.fn() };
});

jest.mock('./credential-fetch', () => {
  const actual = jest.requireActual<typeof transport>('./credential-fetch');
  const credentialFetch: typeof actual.credentialFetch = (input, init) =>
    actual.credentialFetch(input, init, gateway);
  return { ...actual, credentialFetch };
});

const gateway = jest.fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>();
const gatewayUrl = 'http://gateway.test:3000';
Object.assign(process.env, {
  API_GATEWAY_URL: gatewayUrl,
  OIDC_ISSUER_URL: 'http://keycloak.test/realms/rasta',
  OIDC_CLIENT_ID: 'rasta-web',
  WEB_PUBLIC_ORIGIN: 'http://localhost:3200',
  WEB_SESSION_SECRET: 'a-secret-that-is-long-enough-to-be-a-key',
});

beforeEach(() => {
  process.env.RASTA_PROVINCE_PROFILE = rfqProfile;
  delete process.env.WEB_PROCUREMENT_RFQ_ISSUER_ROLES;
  delete process.env.WEB_PROCUREMENT_RFQ_CANCELLATION_CODES;
  delete process.env.PROCUREMENT_RFQ_CANCELLATION_CODES;
  delete process.env.WEB_PROCUREMENT_SUPPLIER_ROLES;
  jest.mocked(webServerEnv).mockReturnValue(loadWebServerEnv());
});
afterEach(() => {
  jest.mocked(currentSession).mockReset();
  gateway.mockReset();
  jest.useRealTimers();
});

function member(organizationId: string, ...roles: string[]): WebSession {
  return {
    subject: 'user',
    username: 'test',
    organizationId,
    accessToken: actingAccessToken(organizationId, roles),
    accessTokenExpiresAt: Math.floor(Date.now() / 1000) + 600,
    refreshToken: 'refresh',
    csrfToken: 'csrf',
    issuedAt: 1900000000,
  };
}

const buyer = member('ORG-A', 'ORGANIZATION_ADMIN');
const rfq = {
  id: 'RFQ-1',
  organizationId: 'ORG-A',
  status: 'PUBLISHED',
  issuedAt: '2026-12-01T08:00:00.000Z',
  closedAt: null,
  cancelledAt: null,
  version: 1,
  quotationClosingAt: '2026-12-02T08:00:00.000Z',
} as const;
const reasonCode = 'BUYER_REQUEST';
const privateText = 'sealed-quotation-marker';
const receipt = {
  ...rfq,
  version: 2,
  status: 'CANCELLED',
  cancelReasonCode: reasonCode,
  cancelledAt: '2026-12-03T08:00:00.000Z',
  quotations: [{ price: privateText }],
};

function cancelForm(
  target: Parameters<typeof mintRfqCancel>[1] = rfq,
  code = reasonCode,
): FormData {
  const fields = mintRfqCancel(buyer, target, code);
  if (!fields) throw new Error('Expected a signed cancellation form');
  const form = new FormData();
  form.set(CSRF_FIELD, fields.csrfToken);
  form.set(BASELINE_FIELD, fields.baseline);
  return form;
}

it.each([
  member('ORG-A', 'SUPPLIER'),
  member('ORG-A', 'PROCUREMENT_USER'),
  member('ORG-A', 'ORGANIZATION_ADMIN', 'AUDITOR'),
  {
    ...buyer,
    accessToken: actingAccessToken('ORG-A', ['ORGANIZATION_ADMIN'], {
      realm_access: { roles: ['SYSTEM_ADMIN'] },
    }),
  },
  member('ORG-B', 'ORGANIZATION_ADMIN'),
  { ...buyer, organizationId: 'ORG-B' },
])('requires current buyer issuer authority at mint and submit (case %#)', async (viewer) => {
  expect(mintRfqCancel(viewer, rfq, reasonCode)).toBeNull();
  expect(await cancelRfq(viewer, cancelForm())).toMatchObject({ kind: 'RELOAD' });
  expect(await readRfqCancellation(viewer, cancelForm())).toEqual({ kind: 'UNAVAILABLE' });
  expect(gateway).not.toHaveBeenCalled();
});

it('rechecks the issuer after a deployment replaces the grant', async () => {
  const form = cancelForm();
  jest
    .mocked(webServerEnv)
    .mockReturnValue(
      loadWebServerEnv({ ...process.env, WEB_PROCUREMENT_RFQ_ISSUER_ROLES: 'OPERATOR' }),
    );
  expect(mintRfqCancel(buyer, rfq, reasonCode)).toBeNull();
  expect(await cancelRfq(buyer, form)).toMatchObject({ kind: 'RELOAD' });
  expect(gateway).not.toHaveBeenCalled();
  expect(mintRfqCancel(member('ORG-A', 'OPERATOR'), rfq, reasonCode)).not.toBeNull();
});

it.each(['WEB_PROCUREMENT_RFQ_ISSUER_ROLES', 'WEB_PROCUREMENT_SUPPLIER_ROLES'])(
  'refuses mint and submit when the server snapshot lacks %s',
  async (key) => {
    const form = cancelForm();
    const grants = loadWebServerEnv();
    Reflect.deleteProperty(grants, key);
    jest.mocked(webServerEnv).mockReturnValue(grants);
    expect(mintRfqCancel(buyer, rfq, reasonCode)).toBeNull();
    expect(await cancelRfq(buyer, form)).toMatchObject({ kind: 'RELOAD' });
    expect(gateway).not.toHaveBeenCalled();
  },
);

it('rejects a different subject, disabled RFQs and an expired replay before dispatch', async () => {
  jest.useFakeTimers({ now: Date.now() });
  const form = cancelForm();
  expect(await cancelRfq({ ...buyer, subject: 'other' }, form)).toMatchObject({ kind: 'RELOAD' });
  process.env.RASTA_PROVINCE_PROFILE = procurementProfile;
  expect(mintRfqCancel(buyer, rfq, reasonCode)).toBeNull();
  expect(await cancelRfq(buyer, form)).toMatchObject({ kind: 'RELOAD' });
  process.env.RASTA_PROVINCE_PROFILE = rfqProfile;
  jest.setSystemTime(Date.now() + demandReplayWindowSeconds() * 1000);
  expect(await readRfqCancellation(buyer, form)).toEqual({ kind: 'UNAVAILABLE' });
  expect(await cancelRfq(buyer, form)).toMatchObject({ kind: 'RELOAD' });
  expect(gateway).not.toHaveBeenCalled();
});

it.each([CSRF_FIELD, BASELINE_FIELD])('refuses missing, forged or duplicate %s', async (field) => {
  const form = cancelForm();
  const original = String(form.get(field));
  form.delete(field);
  expect(await readRfqCancellation(buyer, form)).toEqual({ kind: 'UNAVAILABLE' });
  expect(await cancelRfq(buyer, form)).toMatchObject({ kind: 'RELOAD' });
  form.set(field, original + 'x');
  expect(await readRfqCancellation(buyer, form)).toEqual({ kind: 'UNAVAILABLE' });
  expect(await cancelRfq(buyer, form)).toMatchObject({ kind: 'RELOAD' });
  form.set(field, original);
  form.append(field, original);
  expect(await readRfqCancellation(buyer, form)).toEqual({ kind: 'UNAVAILABLE' });
  expect(await cancelRfq(buyer, form)).toMatchObject({ kind: 'RELOAD' });
  expect(gateway).not.toHaveBeenCalled();
});

it.each([{ expectedVersion: 8 }, { reasonCode: 'OTHER' }])(
  'refuses a changed command under the original signature (case %#)',
  async (change) => {
    const form = cancelForm();
    const [body, mac] = String(form.get(BASELINE_FIELD)).split('.');
    if (!body || !mac) throw new Error('Expected a signed baseline');
    const original: Record<string, unknown> = JSON.parse(Buffer.from(body, 'base64url').toString());
    const altered = Buffer.from(JSON.stringify({ ...original, ...change })).toString('base64url');
    form.set(BASELINE_FIELD, altered + '.' + mac);
    expect(await cancelRfq(buyer, form)).toMatchObject({ kind: 'RELOAD' });
    expect(gateway).not.toHaveBeenCalled();
  },
);

it('never signs a final, malformed or foreign target or an invalid or reserved reason', () => {
  for (const patch of [
    { status: 'CANCELLED' },
    { status: 'AWARDED', version: 5, closedAt: rfq.quotationClosingAt },
    { status: 'CLOSED', version: 2 },
    { status: 'CLOSED', closedAt: rfq.quotationClosingAt },
    { status: 'CLOSED', version: 2, closedAt: '2026-12-02T07:59:59.9999Z' },
    { version: 999 },
    { quotationClosingAt: rfq.issuedAt },
    { status: 'CLOSED', closedAt: '2026-11-30T08:00:00.000Z' },
    {
      status: 'CLOSED',
      issuedAt: '2026-12-01T08:00:00.0009Z',
      closedAt: '2026-12-01T08:00:00.0001Z',
    },
    { cancelledAt: receipt.cancelledAt },
    { organizationId: 'ORG-B' },
    { id: '../other' },
    { version: 0 },
    { version: 1.5 },
    { version: Number.MAX_SAFE_INTEGER },
  ] as const) {
    expect(mintRfqCancel(buyer, { ...rfq, ...patch }, reasonCode)).toBeNull();
  }
  for (const code of ['', 'free text', 'NO_QUALIFIED_QUOTATION']) {
    expect(mintRfqCancel(buyer, rfq, code)).toBeNull();
  }
});

it.each(['lost reply', 'in progress', 'gateway timeout'])(
  'replays the exact signed cancellation with the same key and deadline after %s',
  async (outcome) => {
    const form = cancelForm();
    gateway.mockImplementationOnce(async () => {
      if (outcome === 'lost reply') throw new Error(privateText);
      if (outcome === 'gateway timeout')
        return Response.json({ message: privateText }, { status: 504 });
      return Response.json(
        { code: 'CONFLICT', message: privateText, correlationId: 'corr-1' },
        { status: 409, headers: { 'Retry-After': '3' } },
      );
    });
    const first = await cancelRfq(buyer, form);
    const headers = new Headers(gateway.mock.calls[0]?.[1]?.headers);
    const key = headers.get('idempotency-key');
    const deadline = headers.get('idempotency-replay-deadline');
    expect(key).toBeTruthy();
    expect(Number(deadline)).toBeGreaterThan(Date.now());
    expect(first).toEqual({ kind: 'UNCONFIRMED', correlationId: headers.get('x-correlation-id') });

    form.set('id', 'RFQ-2');
    form.set('organizationId', 'ORG-B');
    form.set('expectedVersion', '9');
    form.set('reasonCode', 'OTHER');
    form.set('reason', privateText);
    gateway.mockResolvedValueOnce(Response.json(receipt));
    expect(await cancelRfq(buyer, form)).toEqual({ kind: 'CANCELLED', id: rfq.id });
    expect(gateway).toHaveBeenCalledTimes(2);
    for (const [url, init] of gateway.mock.calls) {
      expect(String(url)).toBe(gatewayUrl + '/v1/rfqs/RFQ-1/cancel');
      expect(init?.method).toBe('POST');
      expect(init?.body).toBe(JSON.stringify({ expectedVersion: rfq.version, reasonCode }));
      const sent = new Headers(init?.headers);
      expect(sent.get('authorization')).toBe('Bearer ' + buyer.accessToken);
      expect(sent.get('x-organization-id')).toBe(rfq.organizationId);
      expect(sent.get('idempotency-key')).toBe(key);
      expect(sent.get('idempotency-replay-deadline')).toBe(deadline);
    }
  },
);

it.each([
  { status: 'PUBLISHED', version: 1, issuedAt: '2026-12-02T08:00:00.0009Z', closedAt: null },
  { status: 'CLOSED', version: 2, issuedAt: rfq.issuedAt, closedAt: '2026-12-02T08:00:00.0009Z' },
] as const)('checks the precise cancellation lower bound for $status', async (state) => {
  const quotationClosingAt = state.closedAt ?? '2026-12-02T08:00:00.001Z';
  const form = cancelForm({ ...rfq, ...state, quotationClosingAt });
  const response = {
    ...receipt,
    issuedAt: state.issuedAt,
    closedAt: state.closedAt,
    quotationClosingAt,
    version: state.version + 1,
  };
  gateway.mockResolvedValueOnce(
    Response.json({ ...response, cancelledAt: '2026-12-02T08:00:00.0001Z' }),
  );
  expect(await cancelRfq(buyer, form)).toEqual({
    kind: 'UNCONFIRMED',
    correlationId: expect.any(String),
  });
  gateway.mockResolvedValueOnce(
    Response.json({ ...response, cancelledAt: '2026-12-02T11:30:00.00090+03:30' }),
  );
  expect(await cancelRfq(buyer, form)).toEqual({ kind: 'CANCELLED', id: rfq.id });
});

it.each([
  ['CLOSED', 2],
  ['EVALUATING', 3],
  ['EVALUATED', 4],
] as const)('confirms cancellation after %s', async (status, version) => {
  const closedAt = '2026-12-02T08:00:00.000Z';
  const target = { ...rfq, status, closedAt, version };
  const code = 'CUSTOM_REASON';
  process.env.PROCUREMENT_RFQ_CANCELLATION_CODES = code;
  gateway.mockResolvedValueOnce(
    Response.json({ ...receipt, closedAt, version: version + 1, cancelReasonCode: code }),
  );
  expect(await cancelRfq(buyer, cancelForm(target, code))).toEqual({
    kind: 'CANCELLED',
    id: rfq.id,
  });
  expect(gateway.mock.calls[0]?.[1]?.body).toBe(
    JSON.stringify({ expectedVersion: target.version, reasonCode: code }),
  );
});

it.each([
  { id: 'RFQ-2' },
  { organizationId: 'ORG-B' },
  { status: 'CLOSED' },
  { version: 1 },
  { version: 3 },
  { quotationClosingAt: undefined },
  { quotationClosingAt: receipt.cancelledAt },
  { cancelReasonCode: 'OTHER' },
  { issuedAt: receipt.cancelledAt },
  { quotationClosingAt: rfq.issuedAt },
  { closedAt: receipt.cancelledAt },
  { cancelledAt: null },
  { cancelledAt: 'invalid' },
  { cancelledAt: '2026-11-30T08:00:00.000Z' },
])('leaves a mismatching 2xx reply unconfirmed (case %#)', async (patch) => {
  gateway.mockResolvedValueOnce(Response.json({ ...receipt, ...patch }));
  expect(await cancelRfq(buyer, cancelForm())).toEqual({
    kind: 'UNCONFIRMED',
    correlationId: expect.any(String),
  });
});

it('withholds cancellation if the receipt reports a close before its deadline', async () => {
  const closedAt = '2026-12-02T08:00:00.0001Z';
  const form = cancelForm({ ...rfq, status: 'CLOSED', version: 2, closedAt });
  gateway.mockResolvedValueOnce(
    Response.json({
      ...receipt,
      version: 3,
      closedAt,
      quotationClosingAt: '2026-12-02T08:00:00.0009Z',
    }),
  );
  expect(await cancelRfq(buyer, form)).toEqual({
    kind: 'UNCONFIRMED',
    correlationId: expect.any(String),
  });
});

it.each([
  [409, 'OPTIMISTIC_LOCK_FAILED', null, 'نسخهٔ استعلام'],
  [422, 'BUSINESS_RULE_VIOLATION', 'RFQ_NOT_CANCELLABLE', 'قابل لغو نیست'],
  [422, 'BUSINESS_RULE_VIOLATION', 'CANCELLATION_CODE_NOT_ALLOWED', 'دلیل لغو'],
  [403, 'INSUFFICIENT_ROLE', null, 'در دسترس نیست'],
  [404, 'NOT_FOUND', null, 'در دسترس نیست'],
] as const)('maps %i %s %s without disclosure', async (status, code, reason, message) => {
  const details = reason
    ? [{ path: 'rfqCancellation', code: reason, message: privateText }]
    : undefined;
  gateway.mockResolvedValueOnce(
    Response.json({ code, message: privateText, details, correlationId: 'corr-1' }, { status }),
  );
  const result = await cancelRfq(buyer, cancelForm());
  expect(result).toEqual({ kind: 'RELOAD', message: expect.stringContaining(message) });
  expect(JSON.stringify(result)).not.toContain(privateText);
});

describe('buyer cancellation status after a lost reply', () => {
  const detail = {
    ...receipt,
    aggregationId: 'AGG-1',
    productId: 'sample',
    procurementNature: 'INQUIRY',
    totalQuantity: 3,
    criteria: [
      {
        code: 'QUALITY',
        label: 'کیفیت',
        weightBp: 10000,
        scoringMethod: 'MANUAL_SCORE',
        maxScore: 10,
      },
    ],
    cancelReason: privateText,
    invitedSupplierOrganizationIds: ['ORG-PRIVATE'],
  };

  it('uses only the held choice and returns only the status from one fresh buyer GET', async () => {
    const form = cancelForm();
    jest.mocked(currentSession).mockResolvedValue(buyer);
    gateway.mockRejectedValueOnce(new Error(privateText));
    const held = await submitRfqCancel(null, form);
    if (held.kind !== 'UNCONFIRMED') throw new Error('Expected an uncertain write');
    const check = (input = form) => checkRfqCancel(held.submissionId, input);
    expect(await check(cancelForm())).toEqual({ kind: 'UNAVAILABLE' });
    expect(await checkRfqCancel(undefined, form)).toEqual({ kind: 'UNAVAILABLE' });
    jest.mocked(currentSession).mockResolvedValueOnce(null);
    expect(await check()).toEqual({ kind: 'UNAVAILABLE' });
    jest.mocked(currentSession).mockResolvedValueOnce(member('ORG-B', 'ORGANIZATION_ADMIN'));
    expect(await check()).toEqual({ kind: 'UNAVAILABLE' });
    expect(gateway).toHaveBeenCalledTimes(1);

    form.set('id', 'RFQ-2');
    gateway.mockResolvedValueOnce(Response.json(detail));
    expect(await check()).toEqual({ kind: 'CANCELLED' });
    expect(gateway.mock.calls.map(([, init]) => init?.method)).toEqual(['POST', 'GET']);
    const [url, init] = gateway.mock.calls[1] ?? [];
    expect(String(url)).toBe(gatewayUrl + '/v1/rfqs/RFQ-1');
    expect(init?.cache).toBe('no-store');
    expect(init?.body).toBeUndefined();
    const headers = new Headers(init?.headers);
    expect(headers.get('authorization')).toBe('Bearer ' + buyer.accessToken);
    expect(headers.has('idempotency-key')).toBe(false);
  });

  it.each([401, 403, 404, 503])('never treats a %i body as proof', async (status) => {
    gateway.mockResolvedValueOnce(Response.json(detail, { status }));
    expect(await readRfqCancellation(buyer, cancelForm())).toEqual({ kind: 'UNAVAILABLE' });
  });

  it('keeps a failed GET unconfirmed without disclosing transport errors', async () => {
    gateway.mockRejectedValueOnce(new Error(privateText));
    expect(await readRfqCancellation(buyer, cancelForm())).toEqual({ kind: 'UNAVAILABLE' });
    expect(gateway.mock.calls.map(([, init]) => init?.method)).toEqual(['GET']);
  });

  it('requires the same recorded close for cancellation after closing', async () => {
    const closedAt = rfq.quotationClosingAt;
    const form = cancelForm({ ...rfq, status: 'CLOSED', version: 2, closedAt });
    const cancelled = { ...detail, version: 3, closedAt };
    gateway.mockResolvedValueOnce(Response.json({ ...cancelled, closedAt: receipt.cancelledAt }));
    expect(await readRfqCancellation(buyer, form)).toEqual({ kind: 'UNAVAILABLE' });
    gateway.mockResolvedValueOnce(Response.json(cancelled));
    expect(await readRfqCancellation(buyer, form)).toEqual({ kind: 'CANCELLED' });
  });

  it.each([
    [{ organizationId: 'ORG-B' }, 'UNAVAILABLE'],
    [{ id: 'RFQ-2' }, 'UNAVAILABLE'],
    [{ issuedAt: '2026-12-01T09:00:00.000Z' }, 'UNAVAILABLE'],
    [{ quotationClosingAt: receipt.cancelledAt }, 'UNAVAILABLE'],
    [{ cancelledAt: null }, 'UNAVAILABLE'],
    [rfq, 'UNCHANGED'],
    [{ closedAt: rfq.quotationClosingAt, version: 3 }, 'CHANGED'],
  ] as const)('does not confirm a different lifecycle or scope (case %#)', async (patch, kind) => {
    gateway.mockResolvedValueOnce(Response.json({ ...detail, ...patch }));
    expect(await readRfqCancellation(buyer, cancelForm())).toEqual({ kind });
  });
});
