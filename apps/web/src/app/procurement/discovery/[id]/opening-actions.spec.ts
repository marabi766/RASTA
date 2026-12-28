/** @jest-environment node */
import { BASELINE_FIELD, CSRF_FIELD } from '@/lib/form-fields';
import type { UnconfirmedWriteState } from '@/lib/unconfirmed-write';
import type * as transport from '@/server/credential-fetch';
import { currentSession } from '@/server/current-session';
import { pageHref } from '@/server/page-context';
import { mintOpening, type OpeningFields } from '@/server/rfq-opening';
import type { RfqDetail } from '@/server/rfqs';
import type { WebSession } from '@/server/session';
import { isBoundSubmissionId } from '@/server/submission';
import { rfqProfile } from '@/test/procurement/profiles';
import { actingAccessToken } from '@/test/session-token';
import { checkRfqOpening, submitOpening } from './opening-actions';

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
const gatewayOrigin = 'http://gateway.test:3000';
const organizationId = 'ORG-A';
const buyerRole = 'ORGANIZATION_ADMIN';

function member(subject: string, org = organizationId, roles = [buyerRole]): WebSession {
  return {
    subject,
    username: subject,
    organizationId: org,
    accessToken: actingAccessToken(org, roles, { sub: subject, rasta_uid: `USR-${subject}` }),
    accessTokenExpiresAt: 2000000000,
    refreshToken: 'test-refresh',
    csrfToken: `test-csrf-${subject}`,
    issuedAt: 1900000000,
  };
}

const proposer = member('proposer');
const buyer = member('buyer');
const closed: RfqDetail = {
  id: 'RFQ_01J00000000000000000000000',
  organizationId,
  version: 2,
  status: 'CLOSED',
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
const rfqUrl = `${gatewayOrigin}/v1/rfqs/${closed.id}`;
const otherClose = '2026-12-15T08:01:00.000Z';
const evaluating = { ...closed, status: 'EVALUATING', version: closed.version + 1 };
const opened = { rfqId: closed.id, status: evaluating.status, version: evaluating.version };
const proposal = {
  rfqId: closed.id,
  version: closed.version,
  proposedBy: 'private-proposer',
  proposedAt: '2026-12-15T08:02:00.000Z',
  salt: '62a11111-1234-4567-89ab-000000000000',
  issuerHash: 'a'.repeat(64),
  subjectHash: 'b'.repeat(64),
  digest: `hmac-v1:key:${'c'.repeat(64)}:${'d'.repeat(64)}`,
};
const confirmation = { expectedVersion: closed.version, proposal };
const denied = { code: 'FORBIDDEN', message: 'private denial', correlationId: 'COR-3' };

beforeEach(() => {
  Object.assign(process.env, {
    API_GATEWAY_URL: gatewayOrigin,
    OIDC_ISSUER_URL: 'http://keycloak.test/realms/rasta',
    OIDC_CLIENT_ID: 'rasta-web',
    WEB_PUBLIC_ORIGIN: 'http://localhost:3200',
    WEB_SESSION_SECRET: 'synthetic-test-session-key-for-preview-only',
    RASTA_PROVINCE_PROFILE: rfqProfile,
    WEB_PROCUREMENT_RFQ_ISSUER_ROLES: buyerRole,
  });
  gateway.mockReset();
  jest.mocked(currentSession).mockResolvedValue(buyer);
});

function answer(value: unknown, status = 200): void {
  gateway.mockImplementationOnce(async () => Response.json(value, { status }));
}

function form(fields: OpeningFields, intent: 'propose' | 'confirm', code?: string): FormData {
  const data = new FormData();
  data.set(CSRF_FIELD, fields.csrfToken);
  data.set(BASELINE_FIELD, fields[intent]);
  if (code !== undefined) data.set('handoff', code);
  return data;
}

function evaluationHref(): string {
  const path = `/procurement/discovery/${closed.id}`;
  return pageHref(buyer, path, { side: 'BUYER', review: '1', assess: '1' }) + '#rfq-review';
}

function expectRequest(index: number, actor: WebSession, body?: object): Headers {
  const [url, init] = gateway.mock.calls[index]!;
  expect(String(url)).toBe(body ? `${rfqUrl}/open-quotations` : rfqUrl);
  expect(init).toMatchObject({
    method: body ? 'POST' : 'GET',
    cache: 'no-store',
    redirect: 'manual',
  });
  const headers = new Headers(init?.headers);
  expect(headers.get('authorization')).toBe(`Bearer ${actor.accessToken}`);
  expect(headers.get('x-organization-id')).toBe(actor.organizationId);
  expect(headers.get('x-correlation-id')).toEqual(expect.any(String));
  if (body) {
    expect(JSON.parse(String(init?.body))).toStrictEqual(body);
    expect(isBoundSubmissionId(headers.get('idempotency-key'), actor)).toBe(true);
    expect(Number(headers.get('idempotency-replay-deadline'))).toBeGreaterThan(Date.now());
  } else {
    expect(init?.body).toBeUndefined();
    expect(headers.has('idempotency-key')).toBe(false);
    expect(headers.has('idempotency-replay-deadline')).toBe(false);
  }
  return headers;
}

async function propose(): Promise<string> {
  jest.mocked(currentSession).mockResolvedValue(proposer);
  answer(proposal, 202);
  const result = await submitOpening(null, form(mintOpening(proposer, closed)!, 'propose'));
  expect(result).toStrictEqual({ kind: 'PROPOSED', code: expect.stringMatching(/^[\w-]+$/) });
  if (result.kind !== 'PROPOSED') throw new Error('Expected an encrypted handoff');
  return result.code;
}

async function loseProposal(): Promise<{
  fields: OpeningFields;
  held: UnconfirmedWriteState;
  original: Headers;
}> {
  const fields = mintOpening(buyer, closed)!;
  gateway.mockRejectedValueOnce(new Error('private upstream failure after dispatch'));
  const held = await submitOpening(null, form(fields, 'propose'), 'document');
  expect(gateway).toHaveBeenCalledTimes(1);
  const original = expectRequest(0, buyer, { expectedVersion: closed.version });
  expect(held).toStrictEqual({
    kind: 'UNCONFIRMED',
    correlationId: original.get('x-correlation-id'),
    submissionId: expect.stringMatching(/^[a-f0-9]{64}$/),
  });
  if (held.kind !== 'UNCONFIRMED') throw new Error('Expected an unresolved proposal');
  gateway.mockClear();
  return { fields, held, original };
}

describe('confidential RFQ opening after a lost proposal', () => {
  it('reports only the observed RFQ state, even if another pair subsequently opened it', async () => {
    const { fields, held } = await loseProposal();
    const check = form(fields, 'propose');
    answer(closed);
    await expect(checkRfqOpening(check, held.submissionId)).resolves.toStrictEqual({
      kind: 'CLOSED',
    });
    answer(evaluating);
    await expect(checkRfqOpening(check, held.submissionId)).resolves.toStrictEqual({
      kind: 'OPENED',
      evaluationHref: evaluationHref(),
    });
    expect(gateway).toHaveBeenCalledTimes(2);
    expectRequest(0, buyer);
    expectRequest(1, buyer);
  });

  it('keeps the original request for an explicit retry after an unavailable check', async () => {
    const { fields, held, original } = await loseProposal();
    const check = form(fields, 'propose');
    gateway.mockRejectedValueOnce(new Error('private transport failure'));
    await expect(checkRfqOpening(check, held.submissionId)).resolves.toStrictEqual({
      kind: 'UNAVAILABLE',
    });
    expect(gateway).toHaveBeenCalledTimes(1);
    expectRequest(0, buyer);
    answer(denied, 403);
    await expect(submitOpening(held, check, 'document')).resolves.toStrictEqual(held);
    expect(gateway).toHaveBeenCalledTimes(2);
    const retry = expectRequest(1, buyer, { expectedVersion: closed.version });
    expect(retry.get('idempotency-key')).toBe(original.get('idempotency-key'));
    expect(retry.get('idempotency-replay-deadline')).toBe(
      original.get('idempotency-replay-deadline'),
    );
  });

  it.each([
    ['revoked role', member(buyer.subject, organizationId, ['DRIVER'])],
    ['conflicting role', member(buyer.subject, organizationId, [buyerRole, 'SUPPLIER'])],
    ['changed organization', member(buyer.subject, 'ORG-B')],
    ['changed buyer', { ...proposer, csrfToken: buyer.csrfToken }],
    ['missing session', null],
  ] as const)('blocks status and replay before any request with a %s', async (_, actor) => {
    const { fields, held } = await loseProposal();
    jest.mocked(currentSession).mockResolvedValue(actor);
    const check = form(fields, 'propose');
    await expect(checkRfqOpening(check, held.submissionId)).resolves.toStrictEqual({
      kind: 'UNAVAILABLE',
    });
    await expect(submitOpening(held, check)).resolves.toStrictEqual(held);
    expect(gateway).not.toHaveBeenCalled();
  });

  it.each([
    ['live refusal', denied, 403],
    ['proposal payload', proposal, 200],
    ['different organization', { ...evaluating, organizationId: 'ORG-B' }, 200],
    ['different RFQ', { ...evaluating, id: 'RFQ_01J00000000000000000000001' }, 200],
    ['different close', { ...evaluating, closedAt: otherClose }, 200],
    ['stale closed version', { ...closed, version: closed.version - 1 }, 200],
    ['skipped opening version', { ...evaluating, version: evaluating.version + 1 }, 200],
  ] as const)('discloses no details or link for a %s', async (_, detail, status) => {
    const { fields, held } = await loseProposal();
    answer(detail, status);
    await expect(
      checkRfqOpening(form(fields, 'propose'), held.submissionId),
    ).resolves.toStrictEqual({
      kind: 'UNAVAILABLE',
    });
    expect(gateway).toHaveBeenCalledTimes(1);
    expectRequest(0, buyer);
  });

  it('requires the original signed proposal, matching fingerprint and CSRF without a handoff', async () => {
    const { fields, held } = await loseProposal();
    const duplicate = form(fields, 'propose');
    duplicate.append(BASELINE_FIELD, fields.propose);
    for (const check of [
      form(mintOpening(buyer, closed)!, 'propose'),
      form(fields, 'confirm'),
      form(fields, 'propose', 'private-code'),
      form({ ...fields, csrfToken: 'rotated' }, 'propose'),
      duplicate,
    ]) {
      await expect(checkRfqOpening(check, held.submissionId)).resolves.toStrictEqual({
        kind: 'UNAVAILABLE',
      });
    }
    await expect(checkRfqOpening(form(fields, 'propose'))).resolves.toStrictEqual({
      kind: 'UNAVAILABLE',
    });
    expect(gateway).not.toHaveBeenCalled();
  });
});

interface LostConfirmation {
  check: FormData;
  write: FormData;
  held: Awaited<ReturnType<typeof submitOpening>>;
  original: Headers;
}

async function loseConfirmation(): Promise<LostConfirmation> {
  const code = await propose();
  jest.mocked(currentSession).mockResolvedValue(buyer);
  const fields = mintOpening(buyer, closed)!;
  const write = form(fields, 'confirm', code);
  gateway.mockRejectedValueOnce(new Error('private upstream failure after dispatch'));
  const held = await submitOpening(null, write);
  expect(gateway).toHaveBeenCalledTimes(2);
  const first = expectRequest(0, proposer, { expectedVersion: closed.version });
  const original = expectRequest(1, buyer, confirmation);
  expect(original.get('idempotency-key')).not.toBe(first.get('idempotency-key'));
  expect(held).toStrictEqual({
    kind: 'UNCONFIRMED',
    correlationId: original.get('x-correlation-id'),
    submissionId: expect.stringMatching(/^[a-f0-9]{64}$/),
  });
  // Count every subsequent request separately from the two original writes.
  gateway.mockClear();
  return { check: form(fields, 'confirm'), write, held, original };
}

async function expectBlocked({ check, write, held }: LostConfirmation): Promise<void> {
  await expect(checkRfqOpening(check)).resolves.toStrictEqual({ kind: 'UNAVAILABLE' });
  await expect(submitOpening(held, write)).resolves.toStrictEqual(held);
  expect(gateway).not.toHaveBeenCalled();
}

function expectReplay(original: Headers): void {
  expect(gateway).toHaveBeenCalledTimes(1);
  const retry = expectRequest(0, buyer, confirmation);
  expect(retry.get('idempotency-key')).toBe(original.get('idempotency-key'));
  expect(retry.get('idempotency-replay-deadline')).toBe(
    original.get('idempotency-replay-deadline'),
  );
}

describe('confidential RFQ opening after a lost confirmation', () => {
  it('recovers the buyer link only on the observed transition without reading bids or retrying', async () => {
    const { check } = await loseConfirmation();
    answer(closed);
    await expect(checkRfqOpening(check)).resolves.toStrictEqual({ kind: 'CLOSED' });
    answer(evaluating);
    await expect(checkRfqOpening(check)).resolves.toStrictEqual({
      kind: 'OPENED',
      evaluationHref: evaluationHref(),
    });
    expect(gateway).toHaveBeenCalledTimes(2);
    expectRequest(0, buyer);
    expectRequest(1, buyer);
  });

  it.each([
    ['revoked buyer role', member(buyer.subject, organizationId, ['DRIVER'])],
    ['conflicting supplier role', member(buyer.subject, organizationId, [buyerRole, 'SUPPLIER'])],
    ['conflicting auditor role', member(buyer.subject, organizationId, [buyerRole, 'AUDITOR'])],
    ['changed organization', member(buyer.subject, 'ORG-B')],
    ['mismatched organization pin', { ...buyer, organizationId: 'ORG-B' }],
    ['changed subject', { ...member('other'), csrfToken: buyer.csrfToken }],
    ['rotated CSRF token', { ...buyer, csrfToken: 'rotated' }],
    ['missing session', null],
  ] as const)('blocks status and retry with a %s', async (_, session) => {
    const lost = await loseConfirmation();
    jest.mocked(currentSession).mockResolvedValue(session);
    await expectBlocked(lost);
  });

  it.each([
    ['duplicate', CSRF_FIELD],
    ['duplicate', BASELINE_FIELD],
    ['altered', BASELINE_FIELD],
  ] as const)('refuses %s %s fields even without previous state', async (change, field) => {
    const lost = await loseConfirmation();
    for (const data of [lost.check, lost.write]) {
      const value = String(data.get(field));
      if (change === 'duplicate') data.append(field, value);
      else data.set(field, `${value}-altered`);
    }
    await expectBlocked(lost);
    await expect(submitOpening(null, lost.write)).resolves.toStrictEqual({ kind: 'RELOAD' });
    expect(gateway).not.toHaveBeenCalled();
  });

  it.each([
    ['stale closed version', { ...closed, version: closed.version - 1 }],
    ['stale opening version', { ...evaluating, version: closed.version }],
    ['skipped opening version', { ...evaluating, version: evaluating.version + 1 }],
    ['later evaluation', { ...evaluating, status: 'EVALUATED', version: evaluating.version + 1 }],
    ['different close', { ...evaluating, closedAt: otherClose }],
    ['different RFQ', { ...evaluating, id: 'RFQ_01J00000000000000000000001' }],
    ['different organization', { ...evaluating, organizationId: 'ORG-B' }],
  ] as const)('returns no evaluation link or write for a %s', async (_, detail) => {
    const { check } = await loseConfirmation();
    answer(detail);
    await expect(checkRfqOpening(check)).resolves.toStrictEqual({ kind: 'UNAVAILABLE' });
    expect(gateway).toHaveBeenCalledTimes(1);
    expectRequest(0, buyer);
  });

  it('withholds the link and private details when the live membership check refuses access', async () => {
    const { check } = await loseConfirmation();
    answer(denied, 403);
    await expect(checkRfqOpening(check)).resolves.toStrictEqual({ kind: 'UNAVAILABLE' });
    expect(gateway).toHaveBeenCalledTimes(1);
    expectRequest(0, buyer);
  });

  it('refuses an unbound proposal or a handoff as a status request and prevents self-confirmation', async () => {
    const code = await propose();
    const fields = mintOpening(proposer, closed)!;
    await expect(checkRfqOpening(form(fields, 'propose'))).resolves.toStrictEqual({
      kind: 'UNAVAILABLE',
    });
    await expect(submitOpening(null, form(fields, 'confirm', code))).resolves.toStrictEqual({
      kind: 'RELOAD',
    });
    jest.mocked(currentSession).mockResolvedValue(buyer);
    await expect(
      checkRfqOpening(form(mintOpening(buyer, closed)!, 'confirm', code)),
    ).resolves.toStrictEqual({ kind: 'UNAVAILABLE' });
    expect(gateway).toHaveBeenCalledTimes(1);
    expectRequest(0, proposer, { expectedVersion: closed.version });
  });

  it('rejects the old handoff under a valid signature for a different closing time', async () => {
    const { write, held } = await loseConfirmation();
    const fields = mintOpening(buyer, { ...closed, closedAt: otherClose })!;
    const changed = form(fields, 'confirm', String(write.get('handoff')));
    await expect(submitOpening(held, changed)).resolves.toStrictEqual(held);
    await expect(submitOpening(null, changed)).resolves.toStrictEqual({ kind: 'RELOAD' });
    expect(gateway).not.toHaveBeenCalled();
  });

  it('requires the exact signed intent and handoff on retry', async () => {
    const { write, held } = await loseConfirmation();
    const code = String(write.get('handoff'));
    const fresh = form(mintOpening(buyer, closed)!, 'confirm', code);
    await expect(submitOpening(held, fresh)).resolves.toStrictEqual(held);
    write.set('handoff', ` ${code}`);
    await expect(submitOpening(held, write)).resolves.toStrictEqual(held);
    expect(gateway).not.toHaveBeenCalled();
  });

  it('expires both status and replay at the signed deadline', async () => {
    const lost = await loseConfirmation();
    const now = jest
      .spyOn(Date, 'now')
      .mockReturnValue(Number(lost.original.get('idempotency-replay-deadline')));
    try {
      await expectBlocked(lost);
    } finally {
      now.mockRestore();
    }
  });

  it.each([
    ['stale acknowledgement', 200, { ...opened, version: closed.version }],
    [
      'version conflict',
      409,
      { code: 'OPTIMISTIC_LOCK_FAILED', message: 'private conflict', correlationId: 'COR-4' },
    ],
    ['live refusal', 403, denied],
  ] as const)(
    'keeps the original outcome unconfirmed on explicit retry after a %s',
    async (_, status, response) => {
      const { write, held, original } = await loseConfirmation();
      answer(response, status);
      await expect(submitOpening(held, write)).resolves.toStrictEqual(held);
      expectReplay(original);
    },
  );

  it('returns only the signed-in buyer destination after an exact document-mode replay', async () => {
    const { held, write, original } = await loseConfirmation();
    const changed = form(mintOpening(buyer, closed)!, 'confirm', 'different-handoff');
    await expect(submitOpening(held, changed, 'document')).resolves.toStrictEqual(held);
    expect(gateway).not.toHaveBeenCalled();
    answer(opened);
    await expect(submitOpening(held, write, 'document')).resolves.toStrictEqual({
      kind: 'OPENED',
      evaluationHref: evaluationHref(),
    });
    expectReplay(original);
  });

  it('does not infer success from a lost document-mode reply', async () => {
    const { held, write, original } = await loseConfirmation();
    gateway.mockRejectedValueOnce(new Error('lost reply'));
    await expect(submitOpening(held, write, 'document')).resolves.toStrictEqual(held);
    expectReplay(original);
  });

  it('redirects only when an explicit replay confirms the exact transition', async () => {
    const { write, held, original } = await loseConfirmation();
    answer(opened);
    await expect(submitOpening(held, write)).rejects.toEqual(new Error(evaluationHref()));
    expectReplay(original);
  });
});
