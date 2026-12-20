/** @jest-environment node */
import { createHmac } from 'node:crypto';
import { redirect } from 'next/navigation';
import { renderToStaticMarkup } from 'react-dom/server';

import { BASELINE_FIELD, CSRF_FIELD } from '@/lib/form-fields';
import type * as transport from '@/server/credential-fetch';
import { currentSession } from '@/server/current-session';
import { demandReplayWindowSeconds } from '@/server/demand-replay';
import { mintWithdrawal } from '@/server/demand-withdrawal';
import type { AggregationRecord, DemandRecord } from '@/server/demands';
import type { WebSession } from '@/server/session';
import { procurementProfile } from '@/test/procurement/profiles';
import { actingAccessToken } from '@/test/session-token';

import DemandPage from './page';
import {
  submitDemandWithdrawal,
  submitWithdrawalStatus,
  type WithdrawalCheck,
} from './withdraw-actions';
import { WithdrawalForm } from './WithdrawalForm';

jest.mock('@/server/credential-fetch', () => {
  const actual = jest.requireActual<typeof transport>('@/server/credential-fetch');
  const credentialFetch: typeof actual.credentialFetch = (input, init) =>
    actual.credentialFetch(input, init, gateway);
  return { ...actual, credentialFetch };
});
jest.mock('@/server/current-session', () => ({
  currentSession: jest.fn(),
  missingSessionReason: async () => 'NO_SESSION',
}));
jest.mock('@/app/PortalSidebar', () => ({ PortalSidebar: () => null }));
jest.mock('@/app/PortalTenantName', () => ({ PortalTenantName: () => null }));
jest.mock('next/navigation', () => ({
  redirect: jest.fn(() => {
    throw new Error('redirect');
  }),
}));

Object.assign(process.env, {
  RASTA_PROVINCE_PROFILE: procurementProfile,
  API_GATEWAY_URL: 'http://gateway.test:3000',
  OIDC_ISSUER_URL: 'http://keycloak.test/realms/rasta',
  OIDC_CLIENT_ID: 'rasta-web',
  WEB_PUBLIC_ORIGIN: 'http://localhost:3200',
  WEB_SESSION_SECRET: 'synthetic-key-for-demand-withdrawal-tests',
});

const buyer: WebSession = {
  subject: 'user-1',
  username: 'buyer',
  organizationId: 'ORG-BUYER',
  accessToken: actingAccessToken('ORG-BUYER', ['PROCUREMENT_USER'], {
    sub: 'user-1',
    rasta_uid: 'USR_1',
  }),
  accessTokenExpiresAt: Math.floor(Date.now() / 1000) + 600,
  refreshToken: 'test-refresh',
  csrfToken: 'csrf-token-for-this-session',
  issuedAt: 1_900_000_000,
};

const now = Date.now();
const demand: DemandRecord = {
  id: 'DMD-TEST',
  organizationId: 'ORG-BUYER',
  productId: 'PRD_01J00000000000000000000000',
  quantity: 12,
  status: 'SUBMITTED',
  aggregationId: 'AGG_1',
  note: null,
  submittedAt: new Date(now).toISOString(),
  withdrawnAt: null,
  withdrawReason: null,
  version: 3,
};
const windowRecord: AggregationRecord = {
  id: demand.aggregationId,
  organizationId: demand.organizationId,
  productId: demand.productId,
  status: 'OPEN',
  openedAt: new Date(now + 60000 - 24 * 60 * 60 * 1000).toISOString(),
  closesAt: new Date(now + 60000).toISOString(),
  totalQuantity: 29,
  demandCount: 2,
  extensionCount: 0,
  setting: { windowHours: 24, minQuantity: 100, shortfallPolicy: 'EXTEND', settingVersion: null },
  closedAt: null,
  cancelledAt: null,
  cancelReason: null,
  rfqId: null,
  version: 1,
};
const reason = 'نیاز برطرف شده است';
const withdrawn = {
  ...demand,
  status: 'WITHDRAWN',
  withdrawReason: reason,
  withdrawnAt: new Date(now).toISOString(),
  version: demand.version + 1,
};

function signedWithdrawal(
  init: RequestInit | undefined,
  change: object = {},
  binding: { actor?: string; subject?: string; organizationId?: string } = {},
): typeof withdrawn & { receiptTag: string } {
  const headers = new Headers(init?.headers);
  const token = headers.get('authorization')?.slice('Bearer '.length);
  const submissionId = headers.get('idempotency-key');
  if (!token || !submissionId) throw new Error('Missing withdrawal headers');
  const view = { ...withdrawn, ...change };
  const key = createHmac('sha256', token).update('demand-withdrawal-receipt:v1').digest();
  const tuple = [
    binding.actor ?? 'USR_1',
    binding.subject ?? buyer.subject,
    binding.organizationId ?? demand.organizationId,
    submissionId,
    demand.id,
    demand.version,
    reason,
    view.id,
    view.productId,
    view.quantity,
    view.note,
    view.aggregationId,
    view.status,
    view.submittedAt,
    view.withdrawnAt,
    view.withdrawReason,
    view.version,
  ];
  return {
    ...view,
    receiptTag: createHmac('sha256', key).update(JSON.stringify(tuple)).digest('hex'),
  };
}

const gateway = jest.fn<ReturnType<typeof fetch>, Parameters<typeof fetch>>();
beforeEach(() => {
  jest.clearAllMocks();
  gateway.mockReset();
  jest.mocked(currentSession).mockResolvedValue(buyer);
});

function form(baseline = mintWithdrawal(buyer, demand, windowRecord)?.baseline): FormData {
  if (!baseline) throw new Error('Expected a withdrawal baseline');
  const data = new FormData();
  data.set(CSRF_FIELD, buyer.csrfToken);
  data.set(BASELINE_FIELD, baseline);
  data.set('reason', '  ' + reason + ' ');
  return data;
}

async function detail(): Promise<string> {
  return renderToStaticMarkup(
    await DemandPage({
      params: Promise.resolve({ id: demand.id }),
      searchParams: Promise.resolve({}),
    }),
  );
}

it('posts the rendered version twice under one key and reads fresh totals after redirect', async () => {
  const stored = new Set<string>();
  const posts: RequestInit[] = [];
  gateway.mockImplementation(async (url, init) => {
    switch (new URL(String(url)).pathname) {
      case '/v1/demand-requests/DMD-TEST':
        return Response.json(stored.size ? withdrawn : demand);
      case '/v1/aggregations/AGG_1':
        return Response.json({
          ...windowRecord,
          totalQuantity: 29 - stored.size * 12,
          demandCount: 2 - stored.size,
        });
      case '/v1/demand-requests/DMD-TEST/withdraw': {
        const key = new Headers(init?.headers).get('idempotency-key');
        if (!init || !key) throw new Error('Missing withdrawal request or idempotency key');
        posts.push(init);
        stored.add(key);
        return Response.json(signedWithdrawal(init));
      }
      default:
        throw new Error('unexpected path');
    }
  });

  const before = await detail();
  expect(before).toContain('پس گرفتن نیاز');
  expect(before).toContain('<dd>۲۹</dd>');
  const stamp = before.match(new RegExp(`name="${BASELINE_FIELD}" value="([^"]+)"`))?.[1];
  expect(stamp).toBeTruthy();
  const data = form(stamp);
  for (let attempt = 0; attempt < 2; attempt++) {
    await expect(submitDemandWithdrawal(null, data)).rejects.toThrow('redirect');
  }
  expect(redirect).toHaveBeenCalledWith(
    expect.stringMatching(/^\/procurement\/demands\/DMD-TEST(\?|$)/),
  );
  expect(posts).toHaveLength(2);
  expect(stored.size).toBe(1);
  for (const post of posts) {
    expect(post.method).toBe('POST');
    expect(JSON.parse(String(post.body))).toEqual({ expectedVersion: 3, reason });
    const headers = new Headers(post.headers);
    expect(headers.get('authorization')).toBe(`Bearer ${buyer.accessToken}`);
    expect(headers.get('x-organization-id')).toBe('ORG-BUYER');
    expect(headers.get('idempotency-key')).toBeTruthy();
    expect(Number(headers.get('idempotency-replay-deadline'))).toBeGreaterThan(now);
  }
  const after = await detail();
  expect(after).toContain(reason);
  expect(after).toContain('<dd>۱۷</dd>');
  expect(after).toContain('<dd>۱</dd>');
  expect(after).not.toContain('name="reason"');
});

it.each([
  [409, 'OPTIMISTIC_LOCK_FAILED', null, 'نسخهٔ نیاز تغییر کرده'],
  [422, 'BUSINESS_RULE_VIOLATION', 'AGGREGATION_WINDOW_ENDED', 'مهلت پس گرفتن'],
  [422, 'BUSINESS_RULE_VIOLATION', 'DEMAND_NOT_SUBMITTED', 'دیگر قابل پس گرفتن نیست'],
  [409, 'IDEMPOTENCY_KEY_REUSED', null, 'اطلاعات دیگری'],
  [404, 'NOT_FOUND', null, 'در دسترس نیست'],
  [403, 'INSUFFICIENT_ROLE', null, 'در دسترس نیست'],
] as const)(
  'handles %i %s %s without echoing private text',
  async (status, code, detailCode, text) => {
    const details = detailCode
      ? [{ path: 'withdrawal', code: detailCode, message: reason }]
      : undefined;
    gateway.mockResolvedValue(
      Response.json({ code, message: reason, details, correlationId: 'corr-1' }, { status }),
    );
    const state = await submitDemandWithdrawal(null, form());
    expect(state).toEqual({ kind: 'RELOAD', message: expect.stringContaining(text) });
    expect(JSON.stringify(state)).not.toContain(reason);
    expect(redirect).not.toHaveBeenCalled();
  },
);

it('discloses no foreign record and never requests its window', async () => {
  gateway.mockResolvedValue(
    Response.json({ ...demand, organizationId: 'ORG-OTHER', note: reason }),
  );
  const html = await detail();
  expect(html).not.toContain(reason);
  expect(html).not.toContain('name="reason"');
  expect(gateway).toHaveBeenCalledTimes(1);
});

it('refuses a stamp outside the idempotency window before posting', async () => {
  const issued = now - (demandReplayWindowSeconds() + 1) * 1000;
  const stamp = mintWithdrawal(
    buyer,
    demand,
    {
      ...windowRecord,
      openedAt: new Date(issued).toISOString(),
    },
    issued,
  );
  if (!stamp) throw new Error('Expected an expired withdrawal stamp');
  expect(await submitDemandWithdrawal(null, form(stamp.baseline))).toMatchObject({
    kind: 'RELOAD',
  });
  expect(await submitWithdrawalStatus(form(stamp.baseline))).toEqual({ kind: 'UNAVAILABLE' });
  expect(gateway).not.toHaveBeenCalled();
});

it('refuses a first submission without a session', async () => {
  jest.mocked(currentSession).mockResolvedValue(null);
  expect(await submitDemandWithdrawal(null, form())).toEqual({
    kind: 'REFUSED',
    reason: 'NO_SESSION',
  });
  expect(await submitWithdrawalStatus(form())).toEqual({ kind: 'REFUSED', reason: 'NO_SESSION' });
  expect(gateway).not.toHaveBeenCalled();
});

it('preserves the tracking id from an older form after session loss', async () => {
  jest.mocked(currentSession).mockResolvedValue(null);
  const previous = { kind: 'UNKNOWN_OUTCOME', correlationId: 'COR-ORIGINAL' } as const;
  expect(await submitDemandWithdrawal(previous, form())).toEqual({
    kind: 'UNCONFIRMED',
    correlationId: previous.correlationId,
  });
  expect(gateway).not.toHaveBeenCalled();
});

it.each(['lost reply', 'in progress'])(
  'holds the first withdrawal through session loss and queued submissions (%s)',
  async (outcome) => {
    const data = form();
    gateway.mockImplementationOnce(async () => {
      if (outcome === 'lost reply') throw new Error(reason);
      return Response.json(
        { code: 'CONFLICT', message: reason, correlationId: 'corr-1' },
        { status: 409, headers: { 'Retry-After': '3' } },
      );
    });
    const first = await submitDemandWithdrawal(null, data);
    const headers = new Headers(gateway.mock.calls[0]?.[1]?.headers);
    expect(headers.get('x-correlation-id')).toBeTruthy();
    expect(headers.get('idempotency-key')).toBeTruthy();
    expect(first).toEqual({
      kind: 'UNCONFIRMED',
      correlationId: headers.get('x-correlation-id'),
      submissionId: headers.get('idempotency-key'),
    });

    jest.mocked(currentSession).mockResolvedValue(null);
    const held = await submitDemandWithdrawal(first, data);
    expect(held).toEqual(first);
    jest.mocked(currentSession).mockResolvedValue(buyer);
    gateway.mockResolvedValue(Response.json(withdrawn));
    expect(await submitDemandWithdrawal(held, data)).toEqual(first);
    expect(await submitDemandWithdrawal(held, form())).toEqual(first);
    data.set('reason', 'تغییر دلیل درخواست');
    expect(await submitDemandWithdrawal(held, data)).toEqual(first);
    data.delete(CSRF_FIELD);
    expect(await submitDemandWithdrawal(held, data)).toEqual(first);
    expect(gateway).toHaveBeenCalledTimes(1);
    expect(redirect).not.toHaveBeenCalled();

    gateway.mockResolvedValueOnce(Response.json(withdrawn));
    gateway.mockResolvedValueOnce(Response.json(windowRecord));
    const refreshed = await detail();
    expect(refreshed).toContain(reason);
    expect(refreshed).not.toContain('name="reason"');
  },
);

it.each(['UNKNOWN_OUTCOME', 'IN_PROGRESS', 'UNCONFIRMED'] as const)(
  'keeps a queued %s locked without reflecting untrusted state',
  async (kind) => {
    const previous = { kind, correlationId: reason, submissionId: reason, values: { reason } };
    expect(await submitDemandWithdrawal(previous, form())).toEqual({
      kind: 'UNCONFIRMED',
      correlationId: '-',
    });
    expect(gateway).not.toHaveBeenCalled();
  },
);

it('reconciles a lost reply using only authenticated reads, keeping the write locked throughout', async () => {
  const data = form();
  gateway.mockRejectedValueOnce(new Error(reason));
  const held = await submitDemandWithdrawal(null, data);
  expect(held.kind).toBe('UNCONFIRMED');
  data.delete('reason');
  data.set('id', 'DMD-OTHER');
  data.set('status', 'WITHDRAWN');

  gateway.mockResolvedValueOnce(Response.json(demand));
  expect(await submitWithdrawalStatus(data)).toEqual({ kind: 'SUBMITTED' });
  expect(await submitDemandWithdrawal(held, form())).toEqual(held);
  gateway.mockRejectedValueOnce(new Error(reason));
  expect(await submitWithdrawalStatus(data)).toEqual({ kind: 'UNAVAILABLE' });
  expect(await submitDemandWithdrawal(held, form())).toEqual(held);
  gateway.mockResolvedValueOnce(Response.json(withdrawn));
  expect(await submitWithdrawalStatus(data)).toEqual({
    kind: 'WITHDRAWN',
    detailHref: expect.stringMatching(/^\/procurement\/demands\/DMD-TEST(\?|$)/),
  });
  expect(await submitDemandWithdrawal(held, form())).toEqual(held);
  expect(redirect).not.toHaveBeenCalled();
  expect(gateway.mock.calls.map(([, init]) => init?.method)).toEqual(['POST', 'GET', 'GET', 'GET']);
  for (const [url, init] of gateway.mock.calls.slice(1)) {
    expect(new URL(String(url)).pathname).toBe('/v1/demand-requests/DMD-TEST');
    expect(init?.cache).toBe('no-store');
    expect(init?.body).toBeUndefined();
    const headers = new Headers(init?.headers);
    expect(headers.get('authorization')).toBe(`Bearer ${buyer.accessToken}`);
    expect(headers.get('x-organization-id')).toBe(buyer.organizationId);
    expect(headers.has('idempotency-key')).toBe(false);
  }
});

it('cannot check a lost withdrawal after switching organizations', async () => {
  const data = form();
  gateway.mockRejectedValueOnce(new Error(reason));
  const held = await submitDemandWithdrawal(null, data);
  expect(held.kind).toBe('UNCONFIRMED');
  jest.mocked(currentSession).mockResolvedValue({
    ...buyer,
    organizationId: 'ORG-OTHER',
    accessToken: actingAccessToken('ORG-OTHER', ['PROCUREMENT_USER'], {
      sub: buyer.subject,
      rasta_uid: 'USR_1',
    }),
  });
  expect(await submitWithdrawalStatus(data)).toEqual({ kind: 'UNAVAILABLE' });
  expect(await submitDemandWithdrawal(held, data)).toEqual(held);
  expect(gateway).toHaveBeenCalledTimes(1);
});

it.each([
  { organizationId: 'ORG-OTHER' },
  { id: 'DMD-OTHER' },
  { aggregationId: 'AGG_2' },
  { quantity: demand.quantity + 1 },
  { version: demand.version + 2 },
  { withdrawnAt: new Date(now - 1).toISOString() },
  { withdrawReason: null },
  { status: 'SUBMITTED', version: demand.version },
])('does not disclose or confirm an inconsistent status read (%#)', async (change) => {
  gateway.mockResolvedValueOnce(Response.json({ ...withdrawn, note: reason, ...change }));
  expect(await submitWithdrawalStatus(form())).toEqual({ kind: 'UNAVAILABLE' });
});

it('replaces the write form with a read-only check until withdrawal is confirmed', () => {
  const fields = mintWithdrawal(buyer, demand, windowRecord);
  if (!fields) throw new Error('Expected withdrawal fields');
  const react = jest.requireActual<typeof import('react')>('react');
  const states = jest.spyOn(react, 'useActionState');
  const render = (check: WithdrawalCheck | null): string => {
    states.mockReturnValueOnce([
      { kind: 'UNCONFIRMED', correlationId: 'COR-LOST' },
      jest.fn(),
      false,
    ]);
    states.mockReturnValueOnce([check, jest.fn(), false]);
    return renderToStaticMarkup(<WithdrawalForm {...fields} />);
  };
  try {
    for (const check of [null, { kind: 'SUBMITTED' }, { kind: 'UNAVAILABLE' }] as const) {
      const html = render(check);
      expect(html).toContain('COR-LOST');
      expect(html).toContain('بررسی وضعیت پس گرفتن نیاز');
      expect(html).toContain(fields.baseline);
      expect(html).not.toContain('name="reason"');
      expect(html).not.toContain('این نیاز پس گرفته شده است');
    }
    const detailHref = '/procurement/demands/DMD-TEST';
    const html = render({ kind: 'WITHDRAWN', detailHref });
    expect(html).toContain(detailHref);
    expect(html).toContain('این نیاز پس گرفته شده است');
    expect(html).not.toContain('<form');
  } finally {
    states.mockRestore();
  }
});

it('leaves a gateway timeout unconfirmed without disclosing the upstream body', async () => {
  gateway.mockResolvedValue(Response.json({ message: reason }, { status: 504 }));
  const state = await submitDemandWithdrawal(null, form());
  expect(state).toMatchObject({ kind: 'UNCONFIRMED' });
  expect(JSON.stringify(state)).not.toContain(reason);
  expect(redirect).not.toHaveBeenCalled();
});

describe('withdrawal form eligibility within the aggregation window', () => {
  const aggregation = {
    ...windowRecord,
    openedAt: '2026-01-01T10:00:00.123456Z',
    closesAt: '2026-01-02T10:00:00.123456Z',
  };
  const beforeClosing = Date.parse('2026-01-02T10:00:00.123Z');

  it.each([
    ['just before opening', '2026-01-01T13:30:00.123455+03:30'],
    ['at closing', '2026-01-02T08:00:00.1234560-02:00'],
    ['just after closing', '2026-01-02T10:00:00.123457Z'],
  ])('refuses a demand submitted %s', (_label, submittedAt) => {
    const during = Date.parse('2026-01-01T12:00:00Z');
    expect(mintWithdrawal(buyer, { ...demand, submittedAt }, aggregation, during)).toBeNull();
  });

  it.each([
    ['at opening', '2026-01-01T13:30:00.1234560+03:30'],
    ['just before closing', '2026-01-02T08:00:00.123000-02:00'],
  ])('signs a demand submitted %s', (_label, submittedAt) => {
    const fields = mintWithdrawal(buyer, { ...demand, submittedAt }, aggregation, beforeClosing);
    expect(fields?.baseline).toBeTruthy();
  });

  it('refuses to sign before the precise opening instant', () => {
    const submitted = { ...demand, submittedAt: aggregation.openedAt };
    const beforeOpening = Date.parse('2026-01-01T10:00:00.123Z');
    expect(mintWithdrawal(buyer, submitted, aggregation, beforeOpening)).toBeNull();
  });
});

it('does not offer a form for a foreign, unrelated, final or elapsed window or demand', () => {
  for (const other of [
    { organizationId: 'ORG-OTHER' },
    { id: 'AGG_2' },
    { productId: 'other' },
    { status: 'READY' as const },
  ]) {
    expect(mintWithdrawal(buyer, demand, { ...windowRecord, ...other })).toBeNull();
  }
  expect(mintWithdrawal(buyer, demand, windowRecord, Date.parse(windowRecord.closesAt))).toBeNull();
  for (const other of [
    { organizationId: 'ORG-OTHER' },
    { id: '..' },
    { status: 'REFERRED' },
    { submittedAt: 'invalid' },
    withdrawn,
  ]) {
    expect(mintWithdrawal(buyer, { ...demand, ...other }, windowRecord)).toBeNull();
  }
});

it.each([
  {
    organizationId: 'ORG-OTHER',
    accessToken: actingAccessToken('ORG-OTHER', ['PROCUREMENT_USER']),
  },
  { accessToken: actingAccessToken('ORG-BUYER', ['SUPPLIER']) },
  { accessToken: actingAccessToken('ORG-BUYER', ['PROCUREMENT_USER', 'AUDITOR']) },
  {
    accessToken: actingAccessToken('ORG-BUYER', ['PROCUREMENT_USER'], {
      realm_access: { roles: ['SYSTEM_ADMIN'] },
    }),
  },
  { accessToken: actingAccessToken('ORG-BUYER', ['SYSTEM_ADMIN', 'SUPPLIER']) },
  { accessToken: actingAccessToken('ORG-OTHER', ['PROCUREMENT_USER']) },
  { subject: 'other-user' },
])('rejects a changed principal, tenant or permission before any mutation (%#)', async (change) => {
  jest.mocked(currentSession).mockResolvedValue({ ...buyer, ...change });
  expect(await submitDemandWithdrawal(null, form())).toMatchObject({ kind: 'RELOAD' });
  expect(await submitWithdrawalStatus(form())).toEqual({ kind: 'UNAVAILABLE' });
  expect(gateway).not.toHaveBeenCalled();
});

it.each([CSRF_FIELD, BASELINE_FIELD])('refuses tampered %s before the gateway', async (field) => {
  const data = form();
  data.set(field, String(data.get(field)) + 'x');
  expect(await submitDemandWithdrawal(null, data)).toMatchObject({ kind: 'RELOAD' });
  expect(await submitWithdrawalStatus(data)).toEqual({ kind: 'UNAVAILABLE' });
  const duplicate = form();
  duplicate.append(field, String(duplicate.get(field)));
  expect(await submitWithdrawalStatus(duplicate)).toEqual({ kind: 'UNAVAILABLE' });
  expect(gateway).not.toHaveBeenCalled();
});

it.each(['  کوتاه  ', '😀'.repeat(7), 'آ'.repeat(501), reason + '\u202e', reason + '\0'])(
  'validates the trimmed reason before posting (%#)',
  async (value) => {
    const data = form();
    data.set('reason', value);
    expect(await submitDemandWithdrawal(null, data)).toMatchObject({ kind: 'INVALID_REASON' });
    expect(gateway).not.toHaveBeenCalled();
  },
);

it.each([
  { organizationId: 'ORG-OTHER' },
  { id: 'DMD-OTHER' },
  { version: 3 },
  { status: 'SUBMITTED' },
  { withdrawReason: 'other' },
])('never confirms a mismatched success response (%#)', async (change) => {
  gateway.mockImplementation(async (_url, init) => Response.json(signedWithdrawal(init, change)));
  expect(await submitDemandWithdrawal(null, form())).toMatchObject({ kind: 'UNCONFIRMED' });
  expect(redirect).not.toHaveBeenCalled();
});

it.each([
  { receiptTag: undefined },
  { receiptTag: 'bad' },
  { receiptTag: '0'.repeat(64) },
  { note: 'private altered note' },
  { withdrawnAt: new Date(now + 1).toISOString() },
])('does not disclose or confirm an unverified result on either attempt (%#)', async (change) => {
  const data = form();
  gateway.mockImplementation(async (_url, init) =>
    Response.json({ ...signedWithdrawal(init), ...change }),
  );
  for (let attempt = 0; attempt < 2; attempt++) {
    const state = await submitDemandWithdrawal(null, data);
    const headers = new Headers(gateway.mock.calls[attempt]?.[1]?.headers);
    expect(state).toStrictEqual({
      kind: 'UNCONFIRMED',
      correlationId: headers.get('x-correlation-id'),
      submissionId: headers.get('idempotency-key'),
    });
  }
  expect(redirect).not.toHaveBeenCalled();
});

it.each([{ actor: 'USR_2' }, { subject: 'user-2' }, { organizationId: 'ORG-OTHER' }])(
  'rejects a proof for a different buyer or tenant even with matching headers (%#)',
  async (binding) => {
    gateway.mockImplementation(async (_url, init) =>
      Response.json(signedWithdrawal(init, {}, binding)),
    );
    expect(await submitDemandWithdrawal(null, form())).toMatchObject({ kind: 'UNCONFIRMED' });
    expect(redirect).not.toHaveBeenCalled();
  },
);

it('rejects a copied receipt for another submission or buyer in the same organization', async () => {
  let original: ReturnType<typeof signedWithdrawal> | undefined;
  gateway.mockImplementation(async (_url, init) => {
    original ??= signedWithdrawal(init);
    return Response.json(original);
  });
  await expect(submitDemandWithdrawal(null, form())).rejects.toThrow('redirect');
  expect(await submitDemandWithdrawal(null, form())).toMatchObject({ kind: 'UNCONFIRMED' });
  const other = {
    ...buyer,
    subject: 'user-2',
    accessToken: actingAccessToken('ORG-BUYER', ['PROCUREMENT_USER'], {
      sub: 'user-2',
      rasta_uid: 'USR_2',
    }),
  };
  jest.mocked(currentSession).mockResolvedValue(other);
  const fields = mintWithdrawal(other, demand, windowRecord);
  if (!fields) throw new Error('Expected another buyer baseline');
  expect(await submitDemandWithdrawal(null, form(fields.baseline))).toMatchObject({
    kind: 'UNCONFIRMED',
  });
  const keys = gateway.mock.calls.map(([, init]) =>
    new Headers(init?.headers).get('idempotency-key'),
  );
  expect(new Set(keys).size).toBe(3);
  expect(redirect).toHaveBeenCalledTimes(1);
});

it('requires a new proof after refresh and accepts the authenticated same-key retry', async () => {
  const data = form();
  gateway.mockImplementation(async (_url, init) => Response.json(signedWithdrawal(init)));
  await expect(submitDemandWithdrawal(null, data)).rejects.toThrow('redirect');
  const first = gateway.mock.calls[0]![1];
  jest.mocked(currentSession).mockResolvedValue({ ...buyer, accessToken: buyer.accessToken + '2' });
  gateway.mockResolvedValueOnce(Response.json(signedWithdrawal(first)));
  expect(await submitDemandWithdrawal(null, data)).toMatchObject({ kind: 'UNCONFIRMED' });
  await expect(submitDemandWithdrawal(null, data)).rejects.toThrow('redirect');
  const keys = gateway.mock.calls.map(([, init]) =>
    new Headers(init?.headers).get('idempotency-key'),
  );
  expect(keys).toEqual([keys[0], keys[0], keys[0]]);
  expect(redirect).toHaveBeenCalledTimes(2);
});

describe('withdrawal timestamps on the first response and same-key replay', () => {
  // Keep the submission between milliseconds to catch rounding in either direction.
  const millisecond = new Date(now - 1).toISOString();
  const submittedAt = millisecond.replace('Z', '5Z');
  const receipt = { ...withdrawn, submittedAt };

  function signedForm(aggregation = windowRecord): FormData {
    const fields = mintWithdrawal(buyer, { ...demand, submittedAt }, aggregation);
    if (!fields) throw new Error('Expected a signed submission time');
    return form(fields.baseline);
  }

  function expectSameKeyReplay(): void {
    const keys = gateway.mock.calls.map(([, init]) =>
      new Headers(init?.headers).get('idempotency-key'),
    );
    expect(keys[0]).toBeTruthy();
    expect(keys).toEqual([keys[0], keys[0]]);
  }

  const fixedWindow = {
    ...windowRecord,
    openedAt: windowRecord.openedAt.replace('Z', '5Z'),
    closesAt: windowRecord.closesAt.replace('Z', '5Z'),
    setting: { ...windowRecord.setting, shortfallPolicy: 'CLOSE' as const },
  };
  const afterClosing = Date.parse(windowRecord.closesAt) + 60_000;

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('accepts a timely receipt on a same-key replay after a fixed cutoff', async () => {
    const data = signedForm(fixedWindow);
    const withdrawnAt = fixedWindow.closesAt.replace('5Z', '4Z');
    gateway.mockImplementation(async (_url, init) =>
      Response.json(signedWithdrawal(init, { ...receipt, withdrawnAt })),
    );
    const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.parse(withdrawnAt));
    await expect(submitDemandWithdrawal(null, data)).rejects.toThrow('redirect');
    clock.mockReturnValue(afterClosing);
    await expect(submitDemandWithdrawal(null, data)).rejects.toThrow('redirect');
    expectSameKeyReplay();
  });

  it('allows extension when other demands can leave and create a shortfall', async () => {
    const data = signedForm({ ...windowRecord, totalQuantity: windowRecord.setting.minQuantity });
    const withdrawnAt = new Date(afterClosing).toISOString();
    gateway.mockImplementation(async (_url, init) =>
      Response.json(signedWithdrawal(init, { ...receipt, withdrawnAt })),
    );
    jest.spyOn(Date, 'now').mockReturnValue(afterClosing);
    await expect(submitDemandWithdrawal(null, data)).rejects.toThrow('redirect');
    await expect(submitDemandWithdrawal(null, data)).rejects.toThrow('redirect');
    expectSameKeyReplay();
  });

  it.each([
    ['CLOSE', 100, fixedWindow.closesAt.replace('Z', '0+00:00')],
    ['CLOSE', 100, fixedWindow.closesAt.replace('5Z', '6Z')],
    ['CLOSE', 100, new Date(afterClosing).toISOString()],
    ['REFER', 100, fixedWindow.closesAt],
    ['EXTEND', demand.quantity, fixedWindow.closesAt],
  ] as const)(
    'rejects a late %s receipt (threshold %i, withdrawal %s)',
    async (shortfallPolicy, minQuantity, withdrawnAt) => {
      const data = signedForm({
        ...fixedWindow,
        setting: { ...fixedWindow.setting, shortfallPolicy, minQuantity },
      });
      jest.spyOn(Date, 'now').mockReturnValue(afterClosing);
      await expectUnconfirmedReplay(data, { withdrawnAt });
    },
  );

  it.each([
    ['missing submission', { submittedAt: undefined }],
    ['changed submission', { submittedAt: millisecond }],
    ['reformatted submission', { submittedAt: submittedAt.replace('Z', '0Z') }],
    ['missing withdrawal', { withdrawnAt: undefined }],
    ['malformed withdrawal', { withdrawnAt: 'invalid' }],
    ['earlier withdrawal', { withdrawnAt: millisecond }],
    ['earlier instant with an offset', { withdrawnAt: demand.submittedAt.replace('Z', '+01:00') }],
  ] as const)('leaves a receipt with %s unconfirmed', async (_label, change) => {
    await expectUnconfirmedReplay(signedForm(), change);
  });

  async function expectUnconfirmedReplay(
    data: FormData,
    change: { submittedAt?: string | undefined; withdrawnAt?: string | undefined },
  ): Promise<void> {
    gateway.mockImplementation(async (_url, init) =>
      Response.json(signedWithdrawal(init, { ...receipt, ...change })),
    );
    for (let attempt = 0; attempt < 2; attempt++) {
      const state = await submitDemandWithdrawal(null, data);
      const headers = new Headers(gateway.mock.calls[attempt]?.[1]?.headers);
      expect(state).toEqual({
        kind: 'UNCONFIRMED',
        correlationId: headers.get('x-correlation-id'),
        submissionId: headers.get('idempotency-key'),
      });
    }
    expectSameKeyReplay();
    expect(redirect).not.toHaveBeenCalled();
  }

  it.each([submittedAt, withdrawn.withdrawnAt])(
    'confirms withdrawal at %s',
    async (withdrawnAt) => {
      const data = signedForm();
      gateway.mockImplementation(async (_url, init) =>
        Response.json(signedWithdrawal(init, { ...receipt, withdrawnAt })),
      );
      for (let attempt = 0; attempt < 2; attempt++) {
        await expect(submitDemandWithdrawal(null, data)).rejects.toThrow('redirect');
      }
      expectSameKeyReplay();
      expect(redirect).toHaveBeenCalledTimes(2);
    },
  );
});
