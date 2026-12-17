import { randomBytes } from 'node:crypto';
import { InternalTokenService, runWithContext, type RequestContext } from '@rasta/nest-common';
import type { ProcurementEnv } from '../config/env';
import { OpeningMemberships } from './opening-memberships.client';

describe('live RFQ opening membership check', () => {
  const tokens = new InternalTokenService(randomBytes(24).toString('hex'), 'rasta-internal', 300);
  const transport = jest.fn<Promise<Response>, Parameters<typeof fetch>>();
  const client = new OpeningMemberships(
    {
      IDENTITY_SERVICE_URL: 'https://identity.test/',
      PROCUREMENT_IDENTITY_REQUEST_TIMEOUT_MS: 5000,
    } as ProcurementEnv,
    tokens,
    transport,
  );
  const membership = { organizationId: 'ORG_BUYER', roles: ['ORGANIZATION_ADMIN'] };
  const body = { userId: 'USR_TEST', asOf: new Date().toISOString(), memberships: [membership] };
  const read = (): ReturnType<typeof client.read> =>
    runWithContext({ correlationId: 'corr', organizationId: 'ORG_BUYER' } as RequestContext, () =>
      client.read(body.userId),
    );
  afterEach(() => {
    transport.mockReset();
  });
  it('requires an authenticated service lookup across all organizations', async () => {
    transport.mockResolvedValue(Response.json(body));
    await expect(read()).resolves.toEqual({ asOf: body.asOf, memberships: body.memberships });
    const [url, init] = transport.mock.calls[0]!;
    expect(url).toBe('https://identity.test/v1/users/USR_TEST/organizations');
    expect(init).toMatchObject({ method: 'GET', redirect: 'manual' });
    const headers = new Headers(init?.headers);
    expect(headers.get('x-correlation-id')).toBe('corr');
    expect(headers.has('authorization')).toBe(false);
    expect(headers.has('x-organization-id')).toBe(false);
    const claims = await tokens.verify(String(headers.get('x-internal-token')), 'identity-service');
    expect(claims).toMatchObject({ callerService: 'procurement-service', purpose: 'SERVICE' });
    expect(claims.organizationId).toBeUndefined();
  });
  it.each([
    Response.json({ ...body, asOf: undefined }),
    Response.json({ ...body, asOf: 'invalid' }),
    Response.json({ ...body, userId: 'USR_OTHER' }),
    Response.json({ ...body, memberships: [membership, membership] }),
    Response.json({ ...body, memberships: null }),
    Response.json(body, { status: 403 }),
    Response.redirect('https://elsewhere.test/', 302),
  ])('fails closed on untrusted evidence %#', async (response) => {
    transport.mockResolvedValue(response);
    await expect(read()).rejects.toMatchObject({ status: 503, code: 'UPSTREAM_UNAVAILABLE' });
  });
});
