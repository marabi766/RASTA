/** @jest-environment node */
import { CSRF_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
import type * as Transport from '@/server/credential-fetch';
import { credentialFetch } from '@/server/credential-fetch';
import { currentSession } from '@/server/current-session';
import type { WebSession } from '@/server/session';
import { mintSubmissionId } from '@/server/submission';
import { actingAccessToken } from '@/test/session-token';
import { findPurchasePoints } from './actions';

jest.mock('@/server/current-session', () => ({ currentSession: jest.fn() }));
jest.mock('@/server/env', () => ({
  webServerEnv: () => ({
    API_GATEWAY_URL: 'http://gateway.test:3000',
    WEB_SESSION_SECRET: 'test-only-statement-context',
  }),
}));
jest.mock('@/server/credential-fetch', () => ({
  ...jest.requireActual<typeof Transport>('@/server/credential-fetch'),
  credentialFetch: jest.fn(),
}));
jest.mock('next/navigation', () => ({
  redirect: (url: string) => {
    throw new Error(url);
  },
}));

const gateway = jest.mocked(credentialFetch);
const orderId = 'ORD_' + '1'.repeat(26);
const totals = { originalPoints: '5', compensationPoints: '-5', netPoints: '0' };
const fixture = { source: 'FIXTURE', statement: totals };
const originalProfile = process.env.RASTA_PROVINCE_PROFILE;

function member(organizationId = 'ORG-A', roles = ['DRIVER']): WebSession {
  return {
    subject: 'subject',
    username: 'test',
    organizationId,
    accessToken: actingAccessToken(organizationId, roles, { sub: 'subject', rasta_uid: 'USR-A' }),
    accessTokenExpiresAt: 1900000600,
    refreshToken: 'refresh',
    csrfToken: 'csrf',
    issuedAt: 1900000000,
  };
}

function submission(session = member()): FormData {
  const form = new FormData();
  form.set(CSRF_FIELD, session.csrfToken);
  form.set(SUBMISSION_FIELD, mintSubmissionId(session));
  form.set('orderId', orderId);
  return form;
}

beforeEach(() => {
  process.env.RASTA_PROVINCE_PROFILE = JSON.stringify({
    provinceId: 'test',
    modules: ['rewards', 'parts'],
  });
  gateway.mockReset();
  jest.mocked(currentSession).mockReset().mockResolvedValue(member());
});
afterEach(() => {
  if (originalProfile === undefined) delete process.env.RASTA_PROVINCE_PROFILE;
  else process.env.RASTA_PROVINCE_PROFILE = originalProfile;
});

it('retries the same private read with only the order in the body and the session tenant', async () => {
  const session = member();
  jest.mocked(currentSession).mockResolvedValue(session);
  const form = submission(session);
  gateway
    .mockResolvedValueOnce(Response.json({ orderId }, { status: 503 }))
    .mockResolvedValueOnce(Response.json(fixture));
  expect(await findPurchasePoints(form, 'statement')).toEqual({ kind: 'unavailable' });
  expect(await findPurchasePoints(form, 'statement')).toEqual({ kind: 'found', totals });
  expect(gateway).toHaveBeenCalledTimes(2);
  for (const [url, init] of gateway.mock.calls) {
    expect(String(url)).toBe('http://gateway.test:3000/v1/rewards/me/purchase/statement');
    expect(init?.method).toBe('POST');
    expect(JSON.parse(String(init?.body))).toEqual({ orderId });
    const headers = new Headers(init?.headers);
    expect(headers.get('authorization')).toBe('Bearer ' + session.accessToken);
    expect(headers.get('x-organization-id')).toBe(session.organizationId);
    expect(headers.has('idempotency-key')).toBe(false);
  }
});

it('preserves exact integer strings beyond safe JS numbers', async () => {
  const statement = {
    originalPoints: '9007199254740997',
    compensationPoints: '-4',
    netPoints: '9007199254740993',
  };
  gateway.mockResolvedValueOnce(Response.json({ ...fixture, statement }));
  expect(await findPurchasePoints(submission(), 'statement')).toEqual({
    kind: 'found',
    totals: statement,
  });
});

it.each([
  { source: 'LIVE', statement: totals },
  { ...fixture, orderId },
  ...[
    { originalPoints: 5 },
    { originalPoints: '05' },
    { originalPoints: '0', compensationPoints: '0' },
    { compensationPoints: '-0' },
    { compensationPoints: '5', netPoints: '10' },
    { netPoints: 'bad' },
    { netPoints: '1' },
    { netPoints: '-1', compensationPoints: '-6' },
    { originalPoints: '9007199254740993', compensationPoints: '0', netPoints: '9007199254740992' },
    { creditAmountMinor: '123' },
  ].map((fields) => ({ ...fixture, statement: { ...totals, ...fields } })),
])('rejects malformed or disclosing statement %#', async (reply) => {
  gateway.mockResolvedValueOnce(Response.json(reply));
  expect(await findPurchasePoints(submission(), 'statement')).toEqual({ kind: 'unavailable' });
});

it('treats unknown and unowned orders alike and never echoes a denial', async () => {
  gateway
    .mockResolvedValueOnce(Response.json({ ...fixture, statement: null }))
    .mockResolvedValueOnce(Response.json({ code: 'FORBIDDEN', message: orderId }, { status: 403 }));
  expect(await findPurchasePoints(submission(), 'statement')).toEqual({ kind: 'missing' });
  expect(await findPurchasePoints(submission(), 'statement')).toEqual({ kind: 'forbidden' });
});

it('rejects invalid input and auditor access before dispatch', async () => {
  const form = submission();
  form.set('orderId', 'bad');
  expect(await findPurchasePoints(form, 'statement')).toEqual({ kind: 'invalid' });
  const auditor = member('ORG-A', ['AUDITOR', 'DRIVER']);
  jest.mocked(currentSession).mockResolvedValue(auditor);
  expect(await findPurchasePoints(submission(auditor), 'statement')).toEqual({ kind: 'forbidden' });
  expect(gateway).not.toHaveBeenCalled();
});

it('blocks CSRF, duplicate orders, rechecks and cross-tenant forms without URL disclosure', async () => {
  const csrf = submission();
  csrf.delete(CSRF_FIELD);
  const duplicate = submission();
  duplicate.append('orderId', orderId);
  const recheck = submission();
  recheck.delete('orderId');
  recheck.set('recheck', orderId);
  for (const form of [csrf, duplicate, recheck, submission(member('ORG-B'))]) {
    const attempt = findPurchasePoints(form, 'statement');
    await expect(attempt).rejects.toThrow('lookup=stale');
    await expect(attempt).rejects.not.toThrow(orderId);
  }
  expect(gateway).not.toHaveBeenCalled();
});
