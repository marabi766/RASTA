/**
 * @jest-environment node
 */
import { actingAccessToken } from '@/test/session-token';
import { MAX_STOCK_QUANTITY } from '@/lib/inventory-fields';

import {
  fetchReservation,
  issueReservation,
  mintReservationSubmission,
  releaseReservation,
  reserveStock,
  type StockReservation,
} from './inventory-reservations';
import type { WebSession } from './session';
import { isBoundSubmissionId } from './submission';

const OWNER = 'ORG-OWNER';
const OTHER = 'ORG-OTHER';
const PATH = '/v1/stock/reservations';
const ULID = '0'.repeat(25);
const session: WebSession = {
  subject: 'USR_1',
  username: 'operator',
  organizationId: OWNER,
  accessToken: actingAccessToken(OWNER),
  accessTokenExpiresAt: 2_000_000_000,
  refreshToken: 'test-refresh',
  csrfToken: 'test-csrf',
  issuedAt: 1_700_000_000,
};
const item = { stockItemId: `SKI_${ULID}1`, quantity: 3 };
const input = { lines: [item] };
const held: StockReservation = {
  ...item,
  id: `SRV_${ULID}1`,
  organizationId: OWNER,
  holderOrganizationId: OWNER,
  warehouseId: `WHS_${ULID}1`,
  orderReference: null,
  status: 'ACTIVE',
  expiresAt: null,
  createdAt: '2026-09-20T08:00:00.000Z',
  endedAt: null,
  version: 1,
};
const consumed: StockReservation = {
  ...held,
  version: 2,
  status: 'CONSUMED',
  endedAt: '2026-09-20T08:01:00.000Z',
};
const foreign = { ...held, organizationId: OTHER, holderOrganizationId: OTHER };
const expiry = '2026-09-20T08:02:00.000Z';

beforeEach(() => {
  Object.assign(process.env, {
    API_GATEWAY_URL: 'http://gateway.test:3000',
    OIDC_ISSUER_URL: 'http://keycloak.test/realms/rasta',
    OIDC_CLIENT_ID: 'rasta-web',
    WEB_PUBLIC_ORIGIN: 'http://localhost:3200',
    WEB_SESSION_SECRET: 'synthetic-reservation-spec-session-key-only',
    WEB_INVENTORY_ROLES: 'OPERATOR',
    WEB_INVENTORY_READER_ROLES: 'ORGANIZATION_ADMIN',
    WEB_INVENTORY_IDEMPOTENCY_TTL_HOURS: '1',
    WEB_INVENTORY_REPLAY_MARGIN_SECONDS: '600',
  });
  jest.spyOn(Date, 'now').mockReturnValue(Date.parse(held.createdAt));
});
afterEach(() => {
  jest.restoreAllMocks();
});

function mint(
  intent: Parameters<typeof mintReservationSubmission>[1] = { action: 'reserve' },
): string {
  const token = mintReservationSubmission(session, intent);
  if (!token) throw new Error('Expected a signed reservation submission');
  return token;
}

function gateway(...responses: Response[]): Request[] {
  const calls: Request[] = [];
  jest.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    calls.push(new Request(url, init));
    const response = responses.shift();
    if (!response) throw new Error('Unexpected request');
    return response;
  });
  return calls;
}

const receipt = (row = held): Response => Response.json({ reservations: [row] }, { status: 201 });
const route = (call: Request): string => `${call.method} ${new URL(call.url).pathname}`;
const key = (call: Request): string | null => call.headers.get('idempotency-key');

it('issues a freshly retrieved reservation in one request and cannot reissue the receipt', async () => {
  const calls = gateway(receipt(), Response.json(held), Response.json(consumed));
  const result = await reserveStock(session, input, mint());
  if (result.kind !== 'CREATED' || !result.data.reservations[0]) throw new Error(result.kind);
  const current = await fetchReservation(session, result.data.reservations[0].id);
  if (current.kind !== 'OK') throw new Error(current.kind);
  const token = mint({ action: 'issue', reservation: current.data });
  const issued = await issueReservation(session, token);
  if (issued.kind !== 'CREATED') throw new Error(issued.kind);
  expect(issued.data).toEqual(consumed);
  expect(
    mintReservationSubmission(session, { action: 'issue', reservation: issued.data }),
  ).toBeNull();
  expect(calls.map(route)).toEqual([
    `POST ${PATH}`,
    `GET ${PATH}/${held.id}`,
    `POST ${PATH}/${held.id}/issue`,
  ]);
});

it('keeps in-flight requests unconfirmed and reports a conflicting retry without changing keys', async () => {
  const calls = gateway(
    Response.json(
      { code: 'CONFLICT', message: 'private' },
      { status: 409, headers: { 'Retry-After': '2' } },
    ),
    Response.json({ code: 'IDEMPOTENCY_KEY_REUSED', message: 'private' }, { status: 409 }),
  );
  const token = mint();
  expect(await reserveStock(session, input, token)).toMatchObject({
    kind: 'IN_PROGRESS',
    retryAfterSeconds: 2,
  });
  const changed = { lines: [{ ...item, quantity: item.quantity + 1 }] };
  const conflict = await reserveStock(session, changed, token);
  expect(conflict).toMatchObject({ kind: 'INVALID' });
  expect(JSON.stringify(conflict)).not.toContain('private');
  expect(calls).toHaveLength(2);
  expect(new Set(calls.map(key)).size).toBe(1);
});

it('reserves then issues the whole hold once, retaining a distinct bound key per command across lost replies', async () => {
  const calls = gateway(
    new Response(null, { status: 503 }),
    receipt(),
    new Response(null, { status: 503 }),
    Response.json(consumed),
    Response.json({ ...consumed, createdBy: 'private', extra: 'private' }),
  );
  const reserve = mint();
  expect(await reserveStock(session, input, reserve)).toMatchObject({
    kind: 'UNKNOWN_OUTCOME',
  });
  jest.mocked(Date.now).mockReturnValue(Date.parse(held.createdAt) + 10_000);
  const result = await reserveStock(session, input, reserve);
  if (result.kind !== 'CREATED') throw new Error(result.kind);
  expect(result.data).toEqual({ reservations: [held] });
  const [reservation] = result.data.reservations;
  if (!reservation) throw new Error('Missing receipt');
  const issue = mint({ action: 'issue', reservation });
  expect(await issueReservation(session, issue)).toMatchObject({
    kind: 'UNKNOWN_OUTCOME',
  });
  jest.mocked(Date.now).mockReturnValue(Date.parse(expiry));
  expect(await issueReservation(session, issue)).toMatchObject({
    kind: 'CREATED',
    data: consumed,
  });
  expect(await fetchReservation(session, held.id)).toEqual({
    kind: 'OK',
    data: consumed,
  });
  expect(calls.map(route)).toEqual([
    `POST ${PATH}`,
    `POST ${PATH}`,
    `POST ${PATH}/${held.id}/issue`,
    `POST ${PATH}/${held.id}/issue`,
    `GET ${PATH}/${held.id}`,
  ]);
  for (const call of calls) {
    expect(call.headers.get('authorization')).toBe(`Bearer ${session.accessToken}`);
    expect(call.headers.get('x-organization-id')).toBe(OWNER);
    expect(call.headers.get('x-correlation-id')).toBeTruthy();
  }
  const [reserveKey, , issueKey] = calls.map(key);
  expect(isBoundSubmissionId(reserveKey, session)).toBe(true);
  expect(isBoundSubmissionId(issueKey, session)).toBe(true);
  expect(issueKey).not.toBe(reserveKey);
  expect(calls.map(key)).toEqual([reserveKey, reserveKey, issueKey, issueKey, null]);
  // 1 hour of retention less a 10-minute margin, measured from signing.
  const reserveUntil = String(Date.parse('2026-09-20T08:50:00Z'));
  const issueUntil = String(Date.parse('2026-09-20T08:50:10Z'));
  expect(calls.map((call) => call.headers.get('idempotency-replay-deadline'))).toEqual([
    reserveUntil,
    reserveUntil,
    issueUntil,
    issueUntil,
    null,
  ]);
  const body = { ...input, holderOrganizationId: OWNER };
  expect(await Promise.all(calls.slice(0, 4).map((call) => call.json()))).toEqual([
    body,
    body,
    { expectedVersion: 1 },
    { expectedVersion: 1 },
  ]);
  expect(mintReservationSubmission(session, { action: 'issue', reservation: consumed })).toBeNull();
});

it('releases without issuing and replays the release with its original key', async () => {
  const released = { ...consumed, status: 'RELEASED' };
  const calls = gateway(receipt(), Response.json(released), Response.json(released));
  expect(await reserveStock(session, input, mint())).toMatchObject({ kind: 'CREATED' });
  const token = mint({ action: 'release', reservation: held });
  expect(await issueReservation(session, token)).toEqual({ kind: 'INVALID_SUBMISSION' });
  for (let attempt = 0; attempt < 2; attempt++) {
    expect(await releaseReservation(session, token)).toMatchObject({
      kind: 'CREATED',
      data: released,
    });
  }
  expect(calls.map(route)).toEqual([
    `POST ${PATH}`,
    `POST ${PATH}/${held.id}/release`,
    `POST ${PATH}/${held.id}/release`,
  ]);
  const [reserve, release, retry] = calls.map(key);
  expect(isBoundSubmissionId(release, session)).toBe(true);
  expect(release).not.toBe(reserve);
  expect(retry).toBe(release);
  expect(calls[1]?.headers.get('idempotency-replay-deadline')).toBe(
    String(Date.parse('2026-09-20T08:50:00Z')),
  );
});

it.each([0, -1, 1.5, Number.NaN, Infinity, MAX_STOCK_QUANTITY + 1])(
  'rejects invalid quantity %s before dispatch',
  async (quantity) => {
    const calls = gateway();
    expect(await reserveStock(session, { lines: [{ ...item, quantity }] }, mint())).toMatchObject({
      kind: 'INVALID_INPUT',
    });
    expect(calls).toHaveLength(0);
  },
);

it('rejects invalid batches, tenant injection and untrusted paths locally', async () => {
  const calls = gateway();
  const lines = Array.from({ length: 51 }, (_, i) => ({
    ...item,
    stockItemId: `SKI_${String(i).padStart(26, '0')}`,
  }));
  for (const invalid of [
    { lines: [] },
    { lines: [item, item] },
    { lines },
    { lines: [{ ...item, stockItemId: '../foreign' }] },
    { ...input, holderOrganizationId: OTHER },
    { ...input, orderReference: 'free text' },
    { ...input, expiresAt: 'tomorrow' },
  ]) {
    expect(await reserveStock(session, invalid, mint())).toMatchObject({
      kind: 'INVALID_INPUT',
    });
  }
  expect(await fetchReservation(session, `${held.id}/issue`)).toEqual({
    kind: 'NOT_FOUND',
  });
  expect(calls).toHaveLength(0);
});

it('requires a complete ordered batch for one warehouse with matching reference, quantities and expiry', async () => {
  const orderReference = `ORD_${ULID}1`;
  const second = { stockItemId: `SKI_${ULID}2`, quantity: MAX_STOCK_QUANTITY };
  const batch = { lines: [item, second], orderReference, expiresAt: '2026-09-20T11:32:00+03:30' };
  const a = { ...held, orderReference, expiresAt: expiry };
  const b = { ...a, ...second, id: `SRV_${ULID}2` };
  gateway(Response.json({ reservations: [a, b] }, { status: 201 }));
  expect(await reserveStock(session, batch, mint())).toMatchObject({
    kind: 'CREATED',
    data: { reservations: [a, b] },
  });
  for (const reservations of [
    [a],
    [b, a],
    [a, { ...b, id: a.id }],
    [a, { ...b, warehouseId: `WHS_${ULID}2` }],
    [a, { ...b, quantity: 1 }],
    [a, { ...b, expiresAt: null }],
    [a, { ...b, orderReference: null }],
  ]) {
    gateway(Response.json({ reservations }, { status: 201 }));
    expect(await reserveStock(session, batch, mint())).toMatchObject({
      kind: 'UNKNOWN_OUTCOME',
    });
  }
});

it('refuses foreign owners and holders on read, signing and write receipts', async () => {
  for (const row of [foreign, { ...held, holderOrganizationId: OTHER }]) {
    gateway(
      Response.json(row),
      receipt(row),
      Response.json({
        ...consumed,
        ...row,
        version: 2,
        status: 'CONSUMED',
        endedAt: consumed.endedAt,
      }),
    );
    expect(await fetchReservation(session, held.id)).toEqual({
      kind: 'MALFORMED',
      correlationId: expect.any(String),
    });
    expect(mintReservationSubmission(session, { action: 'issue', reservation: row })).toBeNull();
    expect(mintReservationSubmission(session, { action: 'release', reservation: row })).toBeNull();
    expect(await reserveStock(session, input, mint())).toMatchObject({
      kind: 'UNKNOWN_OUTCOME',
    });
    expect(
      await issueReservation(session, mint({ action: 'issue', reservation: held })),
    ).toMatchObject({ kind: 'UNKNOWN_OUTCOME' });
  }
});

it('preserves non-disclosing 404s and refuses mismatched reservation evidence', async () => {
  const absent = (): Response =>
    Response.json({ code: 'NOT_FOUND', message: 'private' }, { status: 404 });
  const otherId = `SRV_${ULID}2`;
  gateway(absent(), absent(), Response.json({ ...held, id: otherId }));
  expect(await fetchReservation(session, held.id)).toEqual({ kind: 'NOT_FOUND' });
  const token = mint({ action: 'issue', reservation: held });
  expect(await issueReservation(session, token)).toEqual({
    kind: 'NOT_FOUND',
    correlationId: expect.any(String),
  });
  expect(await fetchReservation(session, held.id)).toMatchObject({ kind: 'MALFORMED' });
  for (const change of [
    { id: otherId },
    { status: 'RELEASED' },
    { quantity: 1 },
    { version: 1 },
    { endedAt: null },
  ]) {
    gateway(Response.json({ ...consumed, ...change }));
    expect(await issueReservation(session, token)).toMatchObject({
      kind: 'UNKNOWN_OUTCOME',
    });
  }
});

it('cannot move a signed submission across organizations, logins, users or actions', async () => {
  const calls = gateway();
  const token = mint({ action: 'issue', reservation: held });
  for (const changed of [
    { ...session, organizationId: OTHER, accessToken: actingAccessToken(OTHER) },
    { ...session, subject: 'USR_2' },
    { ...session, csrfToken: 'another-login' },
  ]) {
    expect(await issueReservation(changed, token)).toEqual({
      kind: 'INVALID_SUBMISSION',
    });
  }
  expect(await issueReservation(session, token + 'x')).toEqual({
    kind: 'INVALID_SUBMISSION',
  });
  expect(await reserveStock(session, input, token)).toEqual({
    kind: 'INVALID_SUBMISSION',
  });
  expect(await releaseReservation(session, token)).toEqual({
    kind: 'INVALID_SUBMISSION',
  });
  jest.mocked(Date.now).mockReturnValue(Date.parse(held.createdAt) + 3_600_000);
  expect(await issueReservation(session, token)).toEqual({ kind: 'INVALID_SUBMISSION' });
  expect(calls).toHaveLength(0);
});

it('rechecks roles on use and limits reads to the owner-side roles', async () => {
  const calls = gateway(Response.json(held));
  const token = mint({ action: 'issue', reservation: held });
  for (const accessToken of [
    actingAccessToken(OWNER, ['OPERATOR', 'AUDITOR']),
    actingAccessToken(OWNER, ['OPERATOR'], { realm_access: { roles: ['SYSTEM_ADMIN'] } }),
    actingAccessToken(OWNER, ['PROCUREMENT_USER']),
    actingAccessToken(OTHER, ['OPERATOR'], {
      org_ids: [OWNER, OTHER],
      org_roles: [`${OWNER}:SUPPLIER`, `${OTHER}:OPERATOR`],
    }),
  ]) {
    const changed = { ...session, accessToken };
    expect(mintReservationSubmission(changed, { action: 'reserve' })).toBeNull();
    expect(await issueReservation(changed, token)).toMatchObject({ kind: 'FORBIDDEN' });
    expect(await fetchReservation(changed, held.id)).toEqual({ kind: 'FORBIDDEN' });
  }
  const reader = { ...session, accessToken: actingAccessToken(OWNER, ['ORGANIZATION_ADMIN']) };
  expect(mintReservationSubmission(reader, { action: 'reserve' })).toBeNull();
  expect(await issueReservation(reader, token)).toMatchObject({ kind: 'FORBIDDEN' });
  expect(await fetchReservation(reader, held.id)).toEqual({ kind: 'OK', data: held });
  expect(calls.map(route)).toEqual([`GET ${PATH}/${held.id}`]);
});

it('refuses a due hold even before sweeping and respects a service refusal after signing', async () => {
  const pending = { ...held, expiresAt: expiry };
  const token = mint({ action: 'issue', reservation: pending });
  jest.mocked(Date.now).mockReturnValue(Date.parse(expiry));
  const expired: StockReservation = { ...pending, status: 'EXPIRED', endedAt: expiry, version: 2 };
  for (const reservation of [pending, expired]) {
    expect(mintReservationSubmission(session, { action: 'issue', reservation })).toBeNull();
    expect(mintReservationSubmission(session, { action: 'release', reservation })).toBeNull();
  }
  gateway(
    Response.json(
      {
        code: 'INVALID_STATE_TRANSITION',
        message: 'private',
        details: [{ path: 'status', code: 'RESERVATION_NOT_ACTIVE', message: 'private' }],
      },
      { status: 409 },
    ),
    Response.json(expired),
  );
  const result = await issueReservation(session, token);
  expect(result).toMatchObject({ kind: 'INVALID', message: expect.stringContaining('فعال نیست') });
  expect(JSON.stringify(result)).not.toContain('private');
  expect(await fetchReservation(session, held.id)).toEqual({
    kind: 'OK',
    data: expired,
  });
});

it('can recover a pre-expiry issue after expiry, but never confirms a late issue', async () => {
  const token = mint({ action: 'issue', reservation: { ...held, expiresAt: expiry } });
  const prior = { ...consumed, expiresAt: expiry };
  const calls = gateway(
    new Response(null, { status: 503 }),
    Response.json(prior),
    Response.json({ ...prior, endedAt: expiry }),
  );
  expect(await issueReservation(session, token)).toMatchObject({
    kind: 'UNKNOWN_OUTCOME',
  });
  jest.mocked(Date.now).mockReturnValue(Date.parse(expiry));
  expect(await issueReservation(session, token)).toMatchObject({
    kind: 'CREATED',
    data: prior,
  });
  expect(await issueReservation(session, token)).toMatchObject({
    kind: 'UNKNOWN_OUTCOME',
  });
  expect(new Set(calls.map(key)).size).toBe(1);
});
