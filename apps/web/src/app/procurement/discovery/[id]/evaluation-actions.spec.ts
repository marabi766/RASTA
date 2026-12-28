/** @jest-environment node */
import { createHash } from 'node:crypto';
import type * as transport from '@/server/credential-fetch';
import { currentSession } from '@/server/current-session';
import { pageHref } from '@/server/page-context';
import { mintFinalization, prepareEvaluations } from '@/server/rfq-evaluation';
import type { BuyerEvaluation, RfqDetail } from '@/server/rfqs';
import type { WebSession } from '@/server/session';
import { rfqProfile } from '@/test/procurement/profiles';
import { actingAccessToken } from '@/test/session-token';
import {
  checkFinalization,
  checkEvaluation,
  submitEvaluation,
  submitFinalization,
} from './evaluation-actions';

jest.mock('next/navigation', () => ({
  redirect(url: string): never {
    throw new Error(url);
  },
}));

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
  version: 3,
  status: 'EVALUATING',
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

function answer(value: unknown, status = 200): void {
  gateway.mockImplementationOnce(async () => Response.json(value, { status }));
}

const frozen = { ...rfq, version: 4, status: 'EVALUATED' };
const matrix = {
  rfqId: rfq.id,
  ready: true,
  readinessBlockedBy: null,
  ownScoring: [],
  rows: [
    {
      quotationId: 'QOT_01J00000000000000000000001',
      rank: 1,
      tied: false,
      totalScaled: '10000000',
    },
  ],
};

const held = { kind: 'UNCONFIRMED', correlationId: 'COR-1' } as const;
const unavailable = { ...held, status: 'UNAVAILABLE' };

describe('audited evaluation after a lost response', () => {
  const decisions = ['SCORED', 'RECUSED', 'DISQUALIFIED'] as const;
  const quotationId = matrix.rows[0]!.quotationId;
  const otherId = 'QOT_01J00000000000000000000002';
  const target = {
    ...rfq,
    criteria: ['DELIVERY', 'QUALITY'].map((code) => ({
      ...rfq.criteria[0]!,
      code,
      label: code,
      weightBp: 5000,
    })),
  };
  const denied = { status: 'UNAVAILABLE' };
  const pending = {
    ...matrix,
    ready: false,
    readinessBlockedBy: 'PENDING_QUALIFICATION',
    rows: [],
  };
  const disqualification = createHash('sha256')
    .update(JSON.stringify(['rfq-disqualification:v1', 'ORG-A', 'USR-test', rfq.id, quotationId]))
    .digest('hex');

  function snapshot(revision: number | null): BuyerEvaluation {
    const revisions = [{ criterionCode: 'DELIVERY', revision: 7 }];
    if (revision) revisions.push({ criterionCode: 'QUALITY', revision });
    return {
      ...matrix,
      ready: false,
      readinessBlockedBy: 'INCOMPLETE_SCORING',
      rows: revision ? matrix.rows : [],
      ownScoring: [
        { quotationId: otherId, revisions: [{ criterionCode: 'QUALITY', revision: 9 }] },
        { quotationId, revisions: revision === null ? null : revisions },
      ],
    };
  }

  async function lostDecision(
    decision: (typeof decisions)[number],
    revision = 2,
    reply?: Response,
  ): Promise<{
    data: FormData;
    write: FormData;
    state: Awaited<ReturnType<typeof submitEvaluation>>;
    original: RequestInit;
  }> {
    answer(decision === 'DISQUALIFIED' ? pending : snapshot(revision));
    const forms = await prepareEvaluations(buyer, target, {
      opened: true,
      rfqId: target.id,
      count: 2,
      items: [quotationId, otherId].map((id) => ({
        quotationId: id,
        receivedAt: target.issuedAt,
        supplierOrganizationId: 'SUP-' + id,
        status: 'SUBMITTED' as const,
        content: {
          unitPriceMinor: '1',
          answers: target.criteria.map(({ code }) => ({ criterionCode: code, answer: 'test' })),
        },
      })),
    });
    const fields = forms?.get(quotationId);
    if (!fields) throw new Error('Expected signed evaluator form');
    const write = new FormData();
    addActionReference(write);
    write.set('csrf', fields.csrfToken);
    write.set('baseline', fields.baseline);
    write.set('decision', decision);
    if (decision === 'SCORED') {
      write.set('criterionCode', 'QUALITY');
      write.set('score', '۸');
      write.set('expectedRevision', String(revision));
    } else
      write.set('reasonCode', decision === 'RECUSED' ? 'CONFLICT_OF_INTEREST' : 'NON_RESPONSIVE');
    answer(target);
    if (reply) gateway.mockResolvedValueOnce(reply);
    else gateway.mockRejectedValueOnce(new Error('lost'));
    const state = await submitEvaluation(null, write);
    if (state.kind !== 'UNCONFIRMED' || !state.evaluationCheck)
      throw new Error('Expected unresolved evaluation');
    const original = gateway.mock.calls.at(-1)?.[1];
    if (original?.method !== 'POST') throw new Error('Expected evaluation submission');
    const data = new FormData();
    data.set('csrf', fields.csrfToken);
    data.set('baseline', state.evaluationCheck);
    gateway.mockClear();
    return { data, write, state, original };
  }

  it.each([
    [0, 0, 'UNCHANGED'],
    [0, 1, 'ADVANCED'],
    [2, 2, 'UNCHANGED'],
    [2, 3, 'ADVANCED'],
    [2, 5, 'ADVANCED'],
  ] as const)(
    'reports only own revision from %i to %i without attributing another edit',
    async (before, revision, status) => {
      const { data } = await lostDecision('SCORED', before);
      addActionReference(data);
      answer(target);
      answer(snapshot(revision));
      expect(await checkEvaluation(data)).toEqual({ status, revision });
      expect(
        gateway.mock.calls.map(([url, init]) => [
          String(url),
          init?.method ?? 'GET',
          new Headers(init?.headers).get('x-organization-id'),
        ]),
      ).toEqual([
        [root, 'GET', 'ORG-A'],
        [root + '/evaluation', 'GET', 'ORG-A'],
      ]);
    },
  );

  it('reports only a matching personal recusal with no second write or reason disclosure', async () => {
    const { data, original } = await lostDecision('RECUSED');
    expect(JSON.parse(String(original.body))).toEqual({
      kind: 'RECUSAL',
      quotationId,
      reasonCode: 'CONFLICT_OF_INTEREST',
    });
    const token = String(data.get('baseline'));
    expect(Buffer.from(token.split('.')[0]!, 'base64url').toString()).not.toContain(
      'CONFLICT_OF_INTEREST',
    );
    for (const [view, status] of [
      [snapshot(2), 'NOT_SEEN'],
      [matrix, 'NOT_SEEN'],
      [
        {
          ...matrix,
          ready: false,
          readinessBlockedBy: 'INCOMPLETE_SCORING',
          ownScoring: [{ quotationId: otherId, revisions: null }],
        },
        'NOT_SEEN',
      ],
      [snapshot(null), 'RECUSED'],
    ] as const) {
      answer(target);
      answer(view);
      expect(await checkEvaluation(data)).toEqual({ status });
      expect(
        gateway.mock.calls.map(([url, init]) => [
          String(url),
          init?.method,
          new Headers(init?.headers).get('x-organization-id'),
        ]),
      ).toEqual([
        [root, 'GET', 'ORG-A'],
        [root + '/evaluation', 'GET', 'ORG-A'],
      ]);
      gateway.mockClear();
    }
  });

  it('checks only the original disqualification without a retry or disclosing the reason', async () => {
    const { data, original, write, state } = await lostDecision('DISQUALIFIED');
    expect(JSON.parse(String(original.body))).toEqual({
      kind: 'QUALIFICATION',
      quotationId,
      qualified: false,
      reasonCode: 'NON_RESPONSIVE',
    });
    expect(state).toEqual({
      kind: 'UNCONFIRMED',
      correlationId: expect.any(String),
      evaluationCheck: data.get('baseline'),
    });
    const token = String(data.get('baseline'));
    expect(Buffer.from(token.split('.')[0]!, 'base64url').toString()).not.toMatch(
      /NON_RESPONSIVE|reasonCode|unitPriceMinor|answers|supplierOrganizationId|USR-test/,
    );
    expect(await submitEvaluation(state, write)).toEqual(state);
    write.set('decision', 'QUALIFIED');
    write.delete('reasonCode');
    expect(await submitEvaluation(state, write)).toEqual(state);
    expect(gateway).not.toHaveBeenCalled();
    addActionReference(data);
    const empty = { ...pending, readinessBlockedBy: 'NO_QUALIFIED_QUOTATIONS' };
    for (const [view, status] of [
      [{ ...pending, ownDisqualification: null }, 'NOT_SEEN'],
      [{ ...empty, ownDisqualification: null }, 'NOT_SEEN'],
      [{ ...matrix, ownDisqualification: null }, 'NOT_SEEN'],
      [{ ...empty, ownDisqualification: disqualification }, 'DISQUALIFIED'],
    ] as const) {
      answer(target);
      answer(view);
      expect(await checkEvaluation(data)).toEqual({ status });
      expect(
        gateway.mock.calls.map(([url, init]) => [
          String(url),
          init?.method,
          new Headers(init?.headers).get('x-organization-id'),
          new Headers(init?.headers).get('idempotency-key'),
          init?.body,
        ]),
      ).toEqual([
        [root, 'GET', 'ORG-A', null, undefined],
        [
          root + '/evaluation?disqualification=' + disqualification,
          'GET',
          'ORG-A',
          null,
          undefined,
        ],
      ]);
      gateway.mockClear();
    }
  });

  it('keeps an in-progress disqualification read-only and rejects evidence arriving after expiry', async () => {
    const reply = Response.json(
      { code: 'CONFLICT', message: 'busy', correlationId: 'COR-WAIT' },
      { status: 409, headers: { 'Retry-After': '1' } },
    );
    const { data, write, state, original } = await lostDecision('DISQUALIFIED', 0, reply);
    expect(state).toMatchObject({
      correlationId: new Headers(original.headers).get('x-correlation-id'),
    });
    expect(await submitEvaluation(state, write)).toEqual(state);
    write.set('baseline', String(data.get('baseline')));
    expect(await submitEvaluation(null, write)).toEqual({ kind: 'RELOAD' });
    expect(gateway).not.toHaveBeenCalled();

    const clock = jest.spyOn(Date, 'now');
    try {
      answer(target);
      gateway.mockImplementationOnce(async () => {
        clock.mockReturnValue(Date.now() + 86400000);
        return Response.json({ ...pending, ownDisqualification: disqualification });
      });
      expect(await checkEvaluation(data)).toEqual(denied);
      expect(gateway.mock.calls.map(([, request]) => request?.method)).toEqual(['GET', 'GET']);
    } finally {
      clock.mockRestore();
    }
  });

  it('withholds disqualification on lost access, outage, missing or contradictory evidence', async () => {
    const { data } = await lostDecision('DISQUALIFIED');
    const match = { ...pending, ownDisqualification: disqualification };
    for (const [status, payload] of [
      [403, { private: 'conflict' }],
      [404, { private: 'not found' }],
      [503, { private: 'unavailable' }],
      [200, pending],
      [200, { ...match, ownDisqualification: '0'.repeat(64) }],
      [200, { ...match, rfqId: 'RFQ_01J00000000000000000000001' }],
      [200, { ...matrix, ownDisqualification: disqualification }],
      [200, { ...snapshot(null), ownDisqualification: disqualification }],
      [200, { ...match, reasonCode: 'OTHER' }],
      [200, { ...match, unitPriceMinor: '123' }],
    ] as const) {
      answer(target);
      answer(payload, status);
      expect(await checkEvaluation(data)).toEqual(denied);
    }
    expect(gateway.mock.calls.every(([, init]) => init?.method === 'GET')).toBe(true);
  });

  it('keeps recusal unresolved on lost authority, outage or inconsistent matrix', async () => {
    const { data } = await lostDecision('RECUSED');
    const recused = snapshot(null);
    for (const [status, payload] of [
      [403, { private: 'conflict' }],
      [503, { private: 'unavailable' }],
      [200, { ...recused, rfqId: 'RFQ_01J00000000000000000000001' }],
      [200, { ...recused, ownScoring: [...recused.ownScoring, { quotationId, revisions: null }] }],
      [200, { ...recused, peerScores: [8] }],
    ] as const) {
      answer(target);
      answer(payload, status);
      expect(await checkEvaluation(data)).toEqual(denied);
    }
    expect(gateway.mock.calls.every(([, init]) => init?.method === 'GET')).toBe(true);
  });

  it('preserves the original request, key and check through an advanced revision and failed retry', async () => {
    const { data, write, state, original } = await lostDecision('SCORED');
    answer(target);
    answer(snapshot(4));
    expect(await checkEvaluation(data)).toEqual({ status: 'ADVANCED', revision: 4 });
    gateway.mockClear();
    write.set('expectedRevision', '4');
    expect(await submitEvaluation(state, write)).toEqual(state);
    expect(gateway).not.toHaveBeenCalled();
    write.set('expectedRevision', '2');
    answer(target);
    answer({}, 409);
    expect(await submitEvaluation(state, write)).toEqual(state);
    const retry = gateway.mock.calls.at(-1)?.[1];
    expect(retry?.body).toEqual(original.body);
    const key = new Headers(original.headers).get('idempotency-key');
    expect(key).toBeTruthy();
    expect(new Headers(retry?.headers).get('idempotency-key')).toBe(key);
  });

  it.each(decisions)('%s denies changed authority before any read', async (decision) => {
    const { data } = await lostDecision(decision);
    const actor = { rasta_uid: 'USR-test' };
    for (const session of [
      {
        ...buyer,
        accessToken: actingAccessToken('ORG-A', ['ORGANIZATION_ADMIN'], { rasta_uid: 'USR-peer' }),
      },
      {
        ...buyer,
        accessToken: actingAccessToken('ORG-A', ['SUPPLIER', 'ORGANIZATION_ADMIN'], actor),
      },
      { ...buyer, accessToken: actingAccessToken('ORG-A', ['OPERATOR'], actor) },
      {
        ...buyer,
        organizationId: 'ORG-B',
        accessToken: actingAccessToken('ORG-B', ['ORGANIZATION_ADMIN'], actor),
      },
      { ...buyer, subject: 'other' },
      null,
    ]) {
      jest.mocked(currentSession).mockResolvedValueOnce(session);
      expect(await checkEvaluation(data)).toEqual(denied);
    }
    expect(gateway).not.toHaveBeenCalled();
  });

  it.each(decisions)('%s rejects forged, expired or extra fields', async (decision) => {
    const { data, write } = await lostDecision(decision);
    for (const [key, value] of [
      ['csrf', 'bad'],
      ['baseline', 'forged'],
      ['baseline', write.get('baseline')!],
      ['quotationId', otherId],
      ['reasonCode', 'OTHER'],
      ['decision', 'RECUSED'],
      ['criterionCode', 'DELIVERY'],
      ['expectedRevision', '0'],
      ['score', '8'],
    ] as const) {
      const changed = new FormData();
      data.forEach((v, k) => changed.set(k, v));
      changed.set(key, value);
      expect(await checkEvaluation(changed)).toEqual(denied);
    }
    jest.spyOn(Date, 'now').mockReturnValueOnce(Date.now() + 86400000);
    expect(await checkEvaluation(data)).toEqual(denied);
    data.append('csrf', buyer.csrfToken);
    expect(await checkEvaluation(data)).toEqual(denied);
    expect(gateway).not.toHaveBeenCalled();
  });

  it.each(decisions)('%s rejects lifecycle, tenant or criteria changes', async (decision) => {
    const { data } = await lostDecision(decision);
    for (const detail of [
      frozen,
      { ...target, organizationId: 'ORG-B' },
      { ...target, criteria: [...target.criteria].reverse() },
    ]) {
      answer(detail);
      expect(await checkEvaluation(data)).toEqual(denied);
    }
    expect(gateway).toHaveBeenCalledTimes(3);
  });

  it('withholds all details on revoked access, outage, recusal or inconsistent scoring history', async () => {
    const { data } = await lostDecision('SCORED');
    for (const [status, payload] of [
      [403, { private: 'denied' }],
      [503, { private: 'unavailable' }],
      [200, snapshot(null)],
      [200, snapshot(1)],
      [200, snapshot(0)],
      [200, { ...snapshot(3), rfqId: 'RFQ_01J00000000000000000000001' }],
      [200, { ...snapshot(3), peerScores: [8] }],
    ] as const) {
      answer(target);
      answer(payload, status);
      expect(await checkEvaluation(data)).toEqual(denied);
    }
    expect(gateway.mock.calls.every(([, init]) => (init?.method ?? 'GET') === 'GET')).toBe(true);
  });
});

function addActionReference(data: FormData): void {
  data.append('$ACTION_REF_3', '');
  data.append('$ACTION_3:0', 'reference');
  data.append('$ACTION_3:1', 'arguments');
  data.append('$ACTION_KEY', 'action');
}

function form(): FormData {
  const fields = mintFinalization(buyer, rfq, matrix)!;
  const data = new FormData();
  data.set('csrf', fields.csrfToken);
  data.set('baseline', fields.baseline);
  return data;
}

it('keeps strict application fields on hydrated finalization forms', async () => {
  for (const [field, value] of [
    ['csrf', 'bad'],
    ['baseline', 'forged'],
    ['confirm', 'no'],
    ['quotationId', 'extra'],
    ['$ACTION_unknown', 'extra'],
  ] as const) {
    const data = form();
    addActionReference(data);
    data.set('confirm', 'freeze');
    data.set(field, value);
    expect(await submitFinalization(null, data)).toEqual({ kind: 'RELOAD' });
  }
  for (const field of ['csrf', 'baseline', 'confirm']) {
    const data = form();
    addActionReference(data);
    data.set('confirm', 'freeze');
    data.append(field, data.get(field)!);
    expect(await submitFinalization(null, data)).toEqual({ kind: 'RELOAD' });
  }
  expect(gateway).not.toHaveBeenCalled();
});

it('recovers a lost reply through buyer reads alone, even after pending and an outage', async () => {
  const data = form();
  addActionReference(data);
  data.set('confirm', 'freeze');
  gateway.mockRejectedValueOnce(new Error('lost response'));
  const state = await submitFinalization(null, data);
  expect(state).toMatchObject({ kind: 'UNCONFIRMED', baseline: data.get('baseline') });
  data.delete('confirm');
  answer(rfq);
  if (state.kind !== 'UNCONFIRMED') throw new Error('Expected unresolved send');
  const pending = await checkFinalization(state, data);
  expect(pending).toEqual({
    kind: 'UNCONFIRMED',
    correlationId: state.correlationId,
    status: 'PENDING',
  });
  gateway.mockRejectedValueOnce(new Error('private upstream detail'));
  const outage = await checkFinalization(pending, data);
  expect(outage).toEqual({ ...pending, status: 'UNAVAILABLE' });
  answer(frozen);
  answer(matrix);
  const target =
    pageHref(buyer, '/procurement/discovery/' + rfq.id, { side: 'BUYER', evaluation: '1' }) +
    '#rfq-evaluation';
  await expect(checkFinalization(outage, data)).rejects.toThrow(target);
  expect(
    gateway.mock.calls.map(([url, init]) => [
      String(url),
      init?.method ?? 'GET',
      new Headers(init?.headers).get('x-organization-id'),
    ]),
  ).toEqual([
    [root + '/evaluate', 'POST', 'ORG-A'],
    [root, 'GET', 'ORG-A'],
    [root, 'GET', 'ORG-A'],
    [root, 'GET', 'ORG-A'],
    [root + '/evaluation', 'GET', 'ORG-A'],
  ]);
  expect(new Headers(gateway.mock.calls[0]?.[1]?.headers).get('idempotency-key')).toBeTruthy();
});

it('denies finalization and readback outside the signed buyer context', async () => {
  const data = form();
  const write = new FormData();
  for (const [field, value] of data) write.set(field, value);
  write.set('confirm', 'freeze');
  const actor = { rasta_uid: 'USR-test' };
  for (const session of [
    {
      ...buyer,
      organizationId: 'ORG-B',
      accessToken: actingAccessToken('ORG-B', ['ORGANIZATION_ADMIN'], actor),
    },
    { ...buyer, accessToken: actingAccessToken('ORG-A', ['OPERATOR'], actor) },
    ...['SUPPLIER', 'AUDITOR', 'UNION_ADMIN'].map((role) => ({
      ...buyer,
      accessToken: actingAccessToken('ORG-A', ['ORGANIZATION_ADMIN', role], actor),
    })),
    {
      ...buyer,
      accessToken: actingAccessToken('ORG-A', ['ORGANIZATION_ADMIN'], {
        ...actor,
        realm_access: { roles: ['SYSTEM_ADMIN'] },
      }),
    },
    { ...buyer, subject: 'other' },
    null,
  ]) {
    jest.mocked(currentSession).mockResolvedValue(session);
    expect(await submitFinalization(null, write)).toEqual(
      session ? { kind: 'RELOAD' } : { kind: 'REFUSED', reason: 'NO_SESSION' },
    );
    expect(await checkFinalization(held, data)).toEqual(unavailable);
  }
  expect(gateway).not.toHaveBeenCalled();
});

it('requires a valid signature, CSRF, live deadline and only the read fields', async () => {
  for (const [key, value] of [
    ['baseline', 'forged'],
    ['csrf', 'wrong'],
    ['confirm', 'freeze'],
  ] as const) {
    const data = form();
    data.set(key, value);
    expect(await checkFinalization(held, data)).toEqual(unavailable);
  }
  const expired = form();
  jest.spyOn(Date, 'now').mockReturnValueOnce(Date.now() + 86400000);
  expect(await checkFinalization(held, expired)).toEqual(unavailable);
  expect(gateway).not.toHaveBeenCalled();
});

it.each([
  { ...frozen, organizationId: 'ORG-B' },
  { ...frozen, id: 'RFQ-2' },
  { ...frozen, version: 5 },
  { ...rfq, version: 4 },
])('rejects inconsistent RFQ detail %# before reading rankings', async (detail) => {
  answer(detail);
  expect(await checkFinalization(held, form())).toEqual(unavailable);
  expect(gateway).toHaveBeenCalledTimes(1);
});

it.each([
  [403, { private: 'denied' }],
  [503, { private: 'down' }],
  [200, { ...matrix, rfqId: 'RFQ-2' }],
  [200, { ...matrix, rows: [] }],
] as const)('does not open or expose an unverified matrix %#', async (status, payload) => {
  answer(frozen);
  answer(payload, status);
  expect(await checkFinalization(held, form())).toEqual(unavailable);
  expect(gateway).toHaveBeenCalledTimes(2);
});
