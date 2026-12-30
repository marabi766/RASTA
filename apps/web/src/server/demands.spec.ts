/**
 * @jest-environment node
 */
import {
  DEMAND_INVALID_MESSAGE,
  DEMAND_REFUSAL_MESSAGES,
  KEY_REUSED_MESSAGE,
} from '@/lib/demand-commands';
import { startDeployment } from '@/test/procurement/deployment';
import { procurementProfile, rfqProfile } from '@/test/procurement/profiles';
import { actingAccessToken } from '@/test/session-token';

import {
  canUseDemands,
  matchesDemandReceipt,
  provenUnwritten,
  submitDemand,
} from './demand-commands';
import { demandReplayWindowSeconds, demandStampTerms, mintDemandSubmission } from './demand-replay';
import {
  DEMAND_LIST_MAX_PAGES,
  fetchDemand,
  fetchDemandAggregation,
  fetchDemands,
} from './demands';
import { provinceProfile } from './province';
import type { WebSession } from './session';
import { UnresolvedSessionOrganization } from './session-organization';

jest.mock('@/server/province', () => ({ ...jest.requireActual('@/server/province') }));

/**
 * The demand reads and the submission against a fake gateway: what is asked,
 * the tenant wall (a record of another organization is never returned, whatever
 * the gateway answers), the cursor followed through empty pages, the key sent,
 * how refusals are said, and the signed deadline.
 */

Object.assign(process.env, {
  API_GATEWAY_URL: 'http://gateway.test:3000',
  OIDC_ISSUER_URL: 'http://keycloak.test/realms/rasta',
  OIDC_CLIENT_ID: 'rasta-web',
  WEB_PUBLIC_ORIGIN: 'http://localhost:3200',
  WEB_SESSION_SECRET: 'a-secret-that-is-long-enough-to-be-a-key',
});

// Validate the deployment before any test changes the live discovery grants.
beforeEach(() => {
  startDeployment(rfqProfile);
  expect(provinceProfile().modules).toContain('procurement');
});

const realFetch = global.fetch;
afterEach(() => {
  global.fetch = realFetch;
});

const session = (organizationId = 'ORG-BUYER'): WebSession => ({
  subject: 'user-1',
  username: 'buyer',
  organizationId,
  accessToken: actingAccessToken(organizationId, ['PROCUREMENT_USER']),
  accessTokenExpiresAt: Math.floor(Date.now() / 1000) + 600,
  refreshToken: 'refresh-token-value',
  csrfToken: 'csrf-token-for-this-session',
  issuedAt: 1_900_000_000,
});
const S = session();
const DEMAND_ID = 'DMD_01J00000000000000000000001';
const AGGREGATION_ID = 'AGG_01J00000000000000000000002';
const OTHER_DEMAND_ID = 'DMD_01J00000000000000000000004';

const demand = (over: Record<string, unknown> = {}) => ({
  id: DEMAND_ID,
  organizationId: 'ORG-BUYER',
  productId: 'PRD_01J00000000000000000000000',
  quantity: 12,
  status: 'SUBMITTED',
  aggregationId: AGGREGATION_ID,
  note: null,
  submittedAt: '2026-11-01T08:00:00.000Z',
  withdrawnAt: null,
  withdrawReason: null,
  version: 1,
  ...over,
});

const aggregation = (over: Record<string, unknown> = {}) => ({
  id: AGGREGATION_ID,
  organizationId: 'ORG-BUYER',
  productId: 'PRD_01J00000000000000000000000',
  status: 'OPEN',
  openedAt: '2026-11-01T08:00:00.000Z',
  closesAt: '2026-11-02T08:00:00.000Z',
  totalQuantity: 12,
  demandCount: 1,
  extensionCount: 0,
  setting: { windowHours: 24, minQuantity: 100, shortfallPolicy: 'EXTEND', settingVersion: null },
  closedAt: null,
  cancelledAt: null,
  cancelReason: null,
  rfqId: null,
  version: 1,
  ...over,
});

interface Seen {
  readonly url: string;
  readonly method: string;
  readonly headers: Headers;
  readonly body: unknown;
}

/** Answers each call with the next of `answers` (the last one repeats). */
function gateway(
  ...answers: { status: number; body: unknown; headers?: Record<string, string> }[]
) {
  const seen: Seen[] = [];
  const impl = (async (url: RequestInfo | URL, init?: RequestInit) => {
    seen.push({
      url: String(url),
      method: init?.method ?? 'GET',
      headers: new Headers(init?.headers),
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    });
    const answer = answers[Math.min(seen.length - 1, answers.length - 1)]!;
    return new Response(JSON.stringify(answer.body), {
      status: answer.status,
      headers: { 'content-type': 'application/json', ...answer.headers },
    });
  }) as typeof fetch;
  global.fetch = impl;
  return { impl, seen };
}

const ok = (body: unknown) => ({ status: 200, body });
const problem = (status: number, code: string, details?: object[]) => ({
  status,
  body: { code, message: 'English sentence nobody shows', details, correlationId: 'corr-1' },
});

describe('demand read access', () => {
  const revoked = {
    ...S,
    accessToken: actingAccessToken('ORG-OTHER', ['PROCUREMENT_USER'], {
      org_ids: ['ORG-BUYER', 'ORG-OTHER'],
      org_roles: ['ORG-BUYER:SUPPLIER', 'ORG-OTHER:PROCUREMENT_USER'],
    }),
  };
  it.each([
    ['disabled', JSON.stringify({ provinceId: 'test', modules: ['parts'] }), S],
    ['malformed', JSON.stringify({ provinceId: 'test', modules: ['procurement', true] }), S],
    ['revoked at the pin', rfqProfile, revoked],
  ] as const)('blocks both readers before gateway access when %s', async (_, profile, actor) => {
    process.env.RASTA_PROVINCE_PROFILE = profile;
    const { seen } = gateway(ok(demand()));
    const results = await Promise.all([fetchDemands(actor), fetchDemand(actor, DEMAND_ID)]);
    expect(seen).toHaveLength(0);
    expect(results).toEqual([{ kind: 'FORBIDDEN' }, { kind: 'FORBIDDEN' }]);
  });

  it('refuses both readers after losing membership in the pinned organization', async () => {
    const lost = { ...S, organizationId: 'ORG-OTHER' };
    const { seen } = gateway(ok(demand()));
    await expect(fetchDemands(lost)).rejects.toThrow(UnresolvedSessionOrganization);
    await expect(fetchDemand(lost, DEMAND_ID)).rejects.toThrow(UnresolvedSessionOrganization);
    expect(seen).toHaveLength(0);
  });
});

describe('the list', () => {
  const withdrawn = demand({
    id: OTHER_DEMAND_ID,
    status: 'WITHDRAWN',
    withdrawnAt: '2026-11-01T09:00:00.000Z',
    version: 2,
  });

  it('asks for this organization’s demands, a page at a time, filtered by status', async () => {
    const { seen } = gateway(ok({ items: [demand()], nextCursor: 'C2' }));
    const result = await fetchDemands(S, { status: 'SUBMITTED', cursor: 'C1' });
    expect(result).toEqual({ kind: 'OK', data: { items: [demand()], nextCursor: 'C2' } });
    const url = new URL(seen[0]!.url);
    expect(url.pathname).toBe('/v1/demand-requests');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      limit: '20',
      status: 'SUBMITTED',
      cursor: 'C1',
    });
    expect(seen[0]!.headers.get('x-organization-id')).toBe('ORG-BUYER');
  });

  it.each([
    { page: 'initial', before: [] },
    { page: 'follow-up', before: [ok({ items: [], nextCursor: 'C2' })] },
  ])(
    'rejects the whole $page page if a same-organization row contradicts the status',
    async ({ before }) => {
      const { seen } = gateway(...before, ok({ items: [demand(), withdrawn], nextCursor: 'MORE' }));
      const result = await fetchDemands(S, { status: 'SUBMITTED' });
      expect(seen).toHaveLength(before.length + 1);
      expect(result).toEqual({
        kind: 'MALFORMED',
        correlationId: seen[before.length]!.headers.get('x-correlation-id'),
      });
    },
  );

  it('keeps the requested status across empty pages and returns matching rows', async () => {
    const data = { items: [withdrawn], nextCursor: 'MORE' };
    const { seen } = gateway(ok({ items: [], nextCursor: 'C2' }), ok(data));
    expect(await fetchDemands(S, { status: 'WITHDRAWN' })).toEqual({ kind: 'OK', data });
    expect(seen.map((call) => new URL(call.url).searchParams.get('status'))).toEqual([
      'WITHDRAWN',
      'WITHDRAWN',
    ]);
  });

  it('returns mixed statuses intact when no filter was requested', async () => {
    const data = { items: [demand(), withdrawn], nextCursor: 'MORE' };
    gateway(ok(data));
    expect(await fetchDemands(S)).toEqual({ kind: 'OK', data });
  });

  it('follows the cursor past empty pages and stops at the first page with demands', async () => {
    const { seen } = gateway(
      ok({ items: [], nextCursor: 'C2' }),
      ok({ items: [], nextCursor: 'C3' }),
      ok({ items: [demand()], nextCursor: null }),
    );
    expect(await fetchDemands(S)).toEqual({
      kind: 'OK',
      data: { items: [demand()], nextCursor: null },
    });
    expect(seen.map((call) => new URL(call.url).searchParams.get('cursor'))).toEqual([
      null,
      'C2',
      'C3',
    ]);
  });

  describe.each([
    { page: 'populated page', position: 1, items: [demand()] },
    { page: 'empty follow-up', position: 2, items: [] },
    { page: 'last allowed empty page', position: DEMAND_LIST_MAX_PAGES, items: [] },
  ])('$page', ({ position, items }) => {
    it.each([' \t', ' C', 'C\u00a0', 'x'.repeat(513), 'C\ud800', '\udfffC'])(
      'rejects %j before returning or following it',
      async (nextCursor) => {
        const before = Array.from({ length: position - 1 }, (_, index) =>
          ok({ items: [], nextCursor: String(index) }),
        );
        const { seen } = gateway(...before, ok({ items, nextCursor }));
        const result = await fetchDemands(S);
        expect(seen).toHaveLength(position);
        expect(result).toEqual({
          kind: 'MALFORMED',
          correlationId: seen[position - 1]!.headers.get('x-correlation-id'),
        });
      },
    );
  });

  it('preserves opaque cursors when following and returning them', async () => {
    const cursor = 'A +/%&=';
    const data = { items: [demand()], nextCursor: 'B +/%&=' };
    const { seen } = gateway(ok({ items: [], nextCursor: cursor }), ok(data));
    expect(await fetchDemands(S)).toEqual({ kind: 'OK', data });
    expect(seen).toHaveLength(2);
    expect(new URL(seen[1]!.url).searchParams.get('cursor')).toBe(cursor);
  });

  it('rejects even a populated page that echoes the requested cursor', async () => {
    const { seen } = gateway(ok({ items: [demand()], nextCursor: 'A' }));
    const result = await fetchDemands(S, { cursor: 'A' });
    expect(seen).toHaveLength(1);
    expect(result).toEqual({
      kind: 'MALFORMED',
      correlationId: seen[0]!.headers.get('x-correlation-id'),
    });
  });

  it('stops at the first repeated cursor in an empty A–B–A cycle', async () => {
    const { seen } = gateway(
      ok({ items: [], nextCursor: 'A' }),
      ok({ items: [], nextCursor: 'B' }),
      ok({ items: [], nextCursor: 'A' }),
    );
    const result = await fetchDemands(S);
    expect(seen.map((call) => new URL(call.url).searchParams.get('cursor'))).toEqual([
      null,
      'A',
      'B',
    ]);
    expect(result).toEqual({
      kind: 'MALFORMED',
      correlationId: seen[2]!.headers.get('x-correlation-id'),
    });
  });

  it('keeps a fresh continuation after five advancing empty pages', async () => {
    const { seen } = gateway(
      ...['A', 'B', 'C', 'D', 'MORE'].map((nextCursor) => ok({ items: [], nextCursor })),
    );
    expect(await fetchDemands(S)).toEqual({
      kind: 'OK',
      data: { items: [], nextCursor: 'MORE' },
    });
    expect(seen).toHaveLength(DEMAND_LIST_MAX_PAGES);
    expect(seen.map((call) => new URL(call.url).searchParams.get('cursor'))).toEqual([
      null,
      'A',
      'B',
      'C',
      'D',
    ]);
  });

  it('rejects a return to the initial cursor even at the five-page cap', async () => {
    const { seen } = gateway(
      ...['B', 'C', 'D', 'E', 'A'].map((nextCursor) => ok({ items: [], nextCursor })),
    );
    const result = await fetchDemands(S, { cursor: 'A' });
    expect(seen).toHaveLength(DEMAND_LIST_MAX_PAGES);
    expect(result).toEqual({
      kind: 'MALFORMED',
      correlationId: seen[DEMAND_LIST_MAX_PAGES - 1]!.headers.get('x-correlation-id'),
    });
  });

  it('a page holding another organization’s demand is refused whole — none of it is returned', async () => {
    gateway(
      ok({
        items: [demand(), demand({ id: OTHER_DEMAND_ID, organizationId: 'ORG-OTHER' })],
        nextCursor: null,
      }),
    );
    const result = await fetchDemands(S);
    expect(result.kind).toBe('MALFORMED');
    expect(JSON.stringify(result)).not.toContain(OTHER_DEMAND_ID);
  });

  it('a refusal stays a refusal (unknown), never an empty list', async () => {
    gateway(problem(403, 'INSUFFICIENT_ROLE'));
    expect(await fetchDemands(S)).toEqual({ kind: 'FORBIDDEN' });
  });

  it('a missing nextCursor is malformed, not the end of the list', async () => {
    gateway(ok({ items: [demand()] }));
    expect((await fetchDemands(S)).kind).toBe('MALFORMED');
  });

  it('a session with no organization reads nothing', async () => {
    const { seen } = gateway(ok({ items: [], nextCursor: null }));
    const none = { ...session(), organizationId: null, accessToken: actingAccessToken(null) };
    expect(await fetchDemands(none)).toEqual({ kind: 'NOT_FOUND' });
    expect(seen).toHaveLength(0);
  });
});

describe('one demand, and the aggregation it joined (tenant isolation)', () => {
  it('reads the demand and the aggregation it names with procurement alone', async () => {
    startDeployment(procurementProfile);
    const { seen } = gateway(ok(demand()), ok(aggregation()));
    const read = await fetchDemand(S, DEMAND_ID);
    expect(read).toEqual({ kind: 'OK', data: demand() });
    expect(await fetchDemandAggregation(S, demand())).toEqual({ kind: 'OK', data: aggregation() });
    expect(seen.map((call) => call.headers.get('x-organization-id'))).toEqual([
      S.organizationId,
      S.organizationId,
    ]);
    expect(seen.map((call) => new URL(call.url).pathname)).toEqual([
      `/v1/demand-requests/${DEMAND_ID}`,
      `/v1/aggregations/${AGGREGATION_ID}`,
    ]);
  });

  it('rejects a linked READY window below its snapshot even with RFQ disabled', async () => {
    startDeployment(procurementProfile);
    gateway(ok(aggregation({ status: 'READY', closedAt: aggregation().closesAt })));
    expect(await fetchDemandAggregation(S, demand())).toStrictEqual({
      kind: 'MALFORMED',
      correlationId: expect.any(String),
    });
  });

  it('another organization’s demand is absent — the service’s 404 …', async () => {
    gateway(problem(404, 'NOT_FOUND'));
    expect(await fetchDemand(S, OTHER_DEMAND_ID)).toEqual({ kind: 'NOT_FOUND' });
  });

  it('… and the same if the gateway ever answered it: nothing of it is returned', async () => {
    gateway(ok(demand({ id: OTHER_DEMAND_ID, organizationId: 'ORG-OTHER', note: 'secret' })));
    expect(await fetchDemand(S, OTHER_DEMAND_ID)).toEqual({ kind: 'NOT_FOUND' });
  });

  it('an answer for another id than asked is absent too', async () => {
    gateway(ok(demand({ id: OTHER_DEMAND_ID })));
    expect(await fetchDemand(S, DEMAND_ID)).toEqual({ kind: 'NOT_FOUND' });
  });

  it.each([
    { organizationId: 'ORG-OTHER' },
    { id: 'AGG_01J00000000000000000000005' },
    { productId: 'PRD_01J00000000000000000000001' },
  ])('returns no quantities, settings or RFQ for a mismatched aggregation %j', async (fields) => {
    const issued = aggregation({
      status: 'RFQ_ISSUED',
      closedAt: '2026-11-02T08:00:00.000Z',
      totalQuantity: 125,
      rfqId: 'RFQ-1',
      ...fields,
    });
    gateway(ok(issued));
    expect(await fetchDemandAggregation(S, demand())).toStrictEqual({ kind: 'NOT_FOUND' });
  });

  it('the same demand read by a session of another organization is absent', async () => {
    gateway(ok(demand()));
    expect(await fetchDemand(session('ORG-OTHER'), DEMAND_ID)).toEqual({ kind: 'NOT_FOUND' });
  });

  it('never sends another organization’s demand link to the gateway', async () => {
    const { seen } = gateway(ok(aggregation()));
    const foreign = demand({ organizationId: 'ORG-OTHER' });
    expect(await fetchDemandAggregation(S, foreign)).toStrictEqual({ kind: 'NOT_FOUND' });
    expect(seen).toHaveLength(0);
  });

  it.each(['.', '..', DEMAND_ID, 'AGG_../other', 'AGG_1%2F..%2Fother'])(
    'rejects an invalid linked aggregation id %s before gateway access',
    async (aggregationId) => {
      const { seen } = gateway(ok(aggregation({ id: aggregationId })));
      expect(await fetchDemandAggregation(S, demand({ aggregationId }))).toStrictEqual({
        kind: 'NOT_FOUND',
      });
      expect(seen).toHaveLength(0);
    },
  );

  it('a required nullable field left out is malformed, never defaulted', async () => {
    const rest: Record<string, unknown> = demand();
    delete rest.withdrawnAt;
    gateway(ok(rest));
    expect((await fetchDemand(S, DEMAND_ID)).kind).toBe('MALFORMED');
  });

  it.each([
    '../aggregations/AGG_1',
    '..\\aggregations\\AGG_1',
    `${DEMAND_ID}/../other`,
    `${DEMAND_ID}/./other`,
  ])('refuses a decoded dot segment in %s before sending credentials', async (id) => {
    const { seen } = gateway(ok(demand()));
    expect(await fetchDemand(S, id)).toStrictEqual({ kind: 'FORBIDDEN' });
    expect(seen).toHaveLength(0);
  });

  it('keeps separators, query and fragment characters inside the escaped id', async () => {
    const { seen } = gateway(problem(404, 'NOT_FOUND'));
    expect(await fetchDemand(S, `${DEMAND_ID}/other?limit=1#part`)).toStrictEqual({
      kind: 'NOT_FOUND',
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe(
      `http://gateway.test:3000/v1/demand-requests/${DEMAND_ID}%2Fother%3Flimit%3D1%23part`,
    );
  });
});

describe('the submission', () => {
  const BODY = { productId: 'PRD_01J00000000000000000000000', quantity: 12 };
  const DEADLINE = 1_767_225_600_000;
  const created = demand();
  const pinned = {
    ...S,
    accessToken: actingAccessToken('ORG-OTHER', ['PROCUREMENT_USER'], {
      org_ids: ['ORG-BUYER', 'ORG-OTHER'],
      org_roles: ['ORG-BUYER:PROCUREMENT_USER', 'ORG-OTHER:PROCUREMENT_USER'],
      sub: S.subject,
      rasta_uid: 'USR_1',
    }),
  };

  // Known answers shared with procurement's receipt-tag.spec.ts.
  const receipt = {
    ...created,
    receiptTag: '1ea4b62fd2e283b2e8692172dc8e3efc3a16ad4cbd3ad9451d4abc0f2e25a5ec',
  };
  const refreshed = { ...pinned, accessToken: pinned.accessToken + '2' };

  it('verifies the procurement withdrawal vector only for the precise command and result', () => {
    const command = { id: created.id, expectedVersion: 1, reason: 'نیاز برطرف شده است' };
    const result = {
      ...created,
      status: 'WITHDRAWN' as const,
      withdrawnAt: '2026-11-01T08:05:00.000Z',
      withdrawReason: command.reason,
      version: 2,
      receiptTag: 'd47984bcbcd9026b35021d9826e9f34a584b8464918e2f8032029d10902a9894',
    };
    const verify = (change: Partial<typeof command>): boolean =>
      matchesDemandReceipt(pinned, 'sub-key-0001', result, { ...command, ...change });
    expect(verify({})).toBe(true);
    expect(verify({ id: 'DMD_other' })).toBe(false);
    expect(verify({ expectedVersion: 2 })).toBe(false);
    expect(verify({ reason: 'another reason' })).toBe(false);
    expect(matchesDemandReceipt(pinned, 'sub-key-0001', result)).toBe(false);
  });

  it('posts the body with the submission id as the Idempotency-Key', async () => {
    const { impl, seen } = gateway({ status: 201, body: receipt });
    expect(await submitDemand(pinned, BODY, 'sub-key-0001', DEADLINE, impl)).toStrictEqual({
      kind: 'CREATED',
      data: { id: created.id },
      correlationId: expect.any(String),
    });
    expect(seen[0]!.headers.get('x-organization-id')).toBe('ORG-BUYER');
    expect(seen[0]!.method).toBe('POST');
    expect(new URL(seen[0]!.url).pathname).toBe('/v1/demand-requests');
    expect(seen[0]!.body).toEqual(BODY);
    expect(seen[0]!.headers.get('idempotency-key')).toBe('sub-key-0001');
    // The stored deadline goes with it: procurement-service refuses it on its own clock (FU-156).
    expect(seen[0]!.headers.get('idempotency-replay-deadline')).toBe(String(DEADLINE));
  });

  it.each([
    ['key', pinned, 'sub-key-0002'],
    ['subject', { ...pinned, subject: 'user-2' }, 'sub-key-0001'],
    ['credential', refreshed, 'sub-key-0001'],
    [
      'buyer',
      {
        ...pinned,
        subject: 'user-2',
        accessToken: actingAccessToken('ORG-BUYER', ['PROCUREMENT_USER'], {
          sub: 'user-2',
          rasta_uid: 'USR_2',
        }),
      },
      'sub-key-0001',
    ],
  ] as const)('rejects a valid receipt crossed to another %s', async (_label, caller, key) => {
    const { impl } = gateway({ status: 201, body: receipt });
    expect(await submitDemand(caller, BODY, key, DEADLINE, impl)).toStrictEqual({
      kind: 'UNKNOWN_OUTCOME',
      correlationId: expect.any(String),
    });
  });

  it('accepts the same creation reauthenticated after a token refresh', async () => {
    const { impl } = gateway({
      status: 201,
      body: {
        ...created,
        receiptTag: 'c15571db57afc41bcb3ae4249fef3f6ca9082c1e4f226093832a998cf7c77785',
      },
    });
    expect(await submitDemand(refreshed, BODY, 'sub-key-0001', DEADLINE, impl)).toStrictEqual({
      kind: 'CREATED',
      data: { id: created.id },
      correlationId: expect.any(String),
    });
  });

  it('rejects a relabelled receipt even when tenant and terms match the new request', async () => {
    const other = { ...pinned, organizationId: 'ORG-OTHER' };
    const changed = { ...BODY, note: 'نیاز فوری' };
    for (const [caller, body] of [
      [other, BODY],
      [pinned, changed],
    ] as const) {
      const { impl } = gateway({
        status: 201,
        body: { ...receipt, ...body, organizationId: caller.organizationId },
      });
      expect(await submitDemand(caller, body, 'sub-key-0001', DEADLINE, impl)).toStrictEqual({
        kind: 'UNKNOWN_OUTCOME',
        correlationId: expect.any(String),
      });
    }
  });

  it.each([
    { receiptTag: undefined },
    { receiptTag: 'bad' },
    { receiptTag: '0'.repeat(64) },
    { id: 'DMD_01J00000000000000000000004' },
    { aggregationId: 'AGG_01J00000000000000000000005' },
    { submittedAt: '2026-11-01T08:01:00.000Z' },
    { organizationId: 'ORG-OTHER' },
    { productId: 'PRD_01J00000000000000000000003' },
    { quantity: BODY.quantity + 1 },
    { note: 'یادداشت دیگری' },
    { note: undefined },
    { status: 'WITHDRAWN' },
    { withdrawnAt: created.submittedAt },
    { withdrawReason: 'انصراف از درخواست' },
    { version: 2 },
    { submittedAt: 'invalid' },
    { id: '   ' },
    { id: 'DMD_1' },
    { id: created.aggregationId },
    { id: `${created.id}/other` },
    { aggregationId: ' ' },
    { aggregationId: 'AGG_1' },
    { aggregationId: created.id },
  ])('keeps a mismatched creation response private and unconfirmed (%p)', async (change) => {
    const { impl } = gateway({ status: 201, body: { ...receipt, ...change } });
    expect(await submitDemand(pinned, BODY, 'sub-key-0001', DEADLINE, impl)).toStrictEqual({
      kind: 'UNKNOWN_OUTCOME',
      correlationId: expect.any(String),
    });
  });

  it.each(Object.entries(DEMAND_REFUSAL_MESSAGES))(
    'says the %s refusal in its own fixed words, never the service’s sentence',
    async (code, text) => {
      const { impl } = gateway(
        problem(422, 'BUSINESS_RULE_VIOLATION', [
          { path: 'Demand cannot be submitted', code, message: 'English' },
        ]),
      );
      expect(await submitDemand(S, BODY, 'sub-key-0001', DEADLINE, impl)).toMatchObject({
        kind: 'INVALID',
        message: text,
      });
    },
  );

  it('says a reused key and an unknown detail reason in fixed words', async () => {
    let { impl } = gateway(problem(409, 'IDEMPOTENCY_KEY_REUSED'));
    expect(await submitDemand(S, BODY, 'sub-key-0001', DEADLINE, impl)).toMatchObject({
      kind: 'INVALID',
      message: KEY_REUSED_MESSAGE,
    });
    ({ impl } = gateway(
      problem(422, 'BUSINESS_RULE_VIOLATION', [
        { path: 'Demand cannot be submitted', code: 'SOMETHING_NEW', message: 'English' },
      ]),
    ));
    expect(await submitDemand(S, BODY, 'sub-key-0001', DEADLINE, impl)).toMatchObject({
      kind: 'INVALID',
      message: DEMAND_INVALID_MESSAGE,
    });
  });

  it('an undocumented top-level code is not a refusal: unconfirmed (PR-830 r1 F1)', async () => {
    for (const status of [400, 409, 422]) {
      const { impl } = gateway(problem(status, 'SOMETHING_NEW'));
      expect(await submitDemand(S, BODY, 'sub-key-0001', DEADLINE, impl)).toMatchObject({
        kind: 'UNKNOWN_OUTCOME',
      });
    }
  });

  it('only a 4xx with a documented code proves nothing was written', () => {
    expect(provenUnwritten(413, 'PAYLOAD_TOO_LARGE')).toBe(true);
    expect(provenUnwritten(409, 'IDEMPOTENCY_KEY_REUSED')).toBe(true);
    expect(provenUnwritten(413, undefined)).toBe(false);
    // A documented code under another status than its own proves nothing either.
    expect(provenUnwritten(409, 'PAYLOAD_TOO_LARGE')).toBe(false);
    expect(provenUnwritten(404, 'VALIDATION_FAILED')).toBe(false);
    expect(provenUnwritten(418, 'MADE_UP')).toBe(false);
    expect(provenUnwritten(500, 'INTERNAL_ERROR')).toBe(false);
    expect(provenUnwritten(503, 'SERVICE_UNAVAILABLE')).toBe(false);
  });
});

describe('who is offered the demand screens', () => {
  const env = { WEB_PROCUREMENT_DEMAND_ROLES: ['PROCUREMENT_USER', 'ORGANIZATION_ADMIN'] };

  it.each([
    [['PROCUREMENT_USER']],
    [['ORGANIZATION_ADMIN']],
    [['FLEET_MANAGER', 'PROCUREMENT_USER']],
  ])('%j is offered them', (roles) => expect(canUseDemands(roles, env)).toBe(true));

  it.each([
    [['FLEET_MANAGER']],
    [['PROCUREMENT_USER', 'AUDITOR']],
    [['ORGANIZATION_ADMIN', 'SYSTEM_ADMIN']],
    [[]],
    [null],
  ])('%j is not', (roles) => expect(canUseDemands(roles, env)).toBe(false));
});

describe('the signed deadline of the form', () => {
  const env = {
    WEB_PROCUREMENT_IDEMPOTENCY_TTL_HOURS: 1,
    WEB_PROCUREMENT_REPLAY_MARGIN_SECONDS: 600,
  };
  const NOW = 1_900_000_000_000;

  it('is the mirrored retention less the margin, from when the form was drawn', () => {
    expect(demandReplayWindowSeconds(env)).toBe(3000);
    const { id, replay } = mintDemandSubmission(S, NOW, env);
    expect(demandStampTerms(S, replay, id, NOW + 3_000_000, env)).toEqual({
      issuedAt: NOW,
      deadline: NOW + 3_000_000,
      windowMs: 3_000_000,
      expired: false,
    });
    expect(demandStampTerms(S, replay, id, NOW + 3_000_001, env)?.expired).toBe(true);
  });

  it('a setting lowered later shortens it; one raised later never lengthens it', () => {
    const { id, replay } = mintDemandSubmission(S, NOW, env);
    const lower = { ...env, WEB_PROCUREMENT_REPLAY_MARGIN_SECONDS: 1200 };
    expect(demandStampTerms(S, replay, id, NOW, lower)?.deadline).toBe(NOW + 2_400_000);
    const higher = { ...env, WEB_PROCUREMENT_IDEMPOTENCY_TTL_HOURS: 24 };
    expect(demandStampTerms(S, replay, id, NOW, higher)?.deadline).toBe(NOW + 3_000_000);
  });

  it('is refused for another submission id, another login, or a forged token', () => {
    const { id, replay } = mintDemandSubmission(S, NOW, env);
    expect(demandStampTerms(S, replay, 'other-id', NOW, env)).toBeNull();
    expect(demandStampTerms({ ...S, subject: 'user-2' }, replay, id, NOW, env)).toBeNull();
    expect(demandStampTerms(S, `${replay}x`, id, NOW, env)).toBeNull();
    expect(demandStampTerms(S, undefined, id, NOW, env)).toBeNull();
  });
});
