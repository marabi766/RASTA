import { randomBytes } from 'node:crypto';
import { InternalTokenService, runWithContext, type RequestContext } from '@rasta/nest-common';
import type { ProcurementEnv } from '../config/env';
import { PolicyHierarchy } from './policy-hierarchy.client';

describe('purchase order policy hierarchy', () => {
  const tokens = new InternalTokenService(randomBytes(24).toString('hex'), 'rasta-internal', 300);
  const transport = jest.fn<Promise<Response>, Parameters<typeof fetch>>();
  const client = new PolicyHierarchy(
    {
      ORGANIZATION_SERVICE_URL: 'https://organization.test/',
      PROCUREMENT_ORGANIZATION_REQUEST_TIMEOUT_MS: 5000,
    } as ProcurementEnv,
    tokens,
    transport,
  );
  const scope = 'ORG-UNION';
  const id = 'ORG-BUYER';
  const missing = { code: 'NOT_FOUND', message: 'Organization not found' };
  const unavailable = { status: 503, code: 'UPSTREAM_UNAVAILABLE' };
  function check(target = id): Promise<number | null> {
    return runWithContext(
      { correlationId: 'corr', organizationId: 'ORG-UNRELATED' } as RequestContext,
      () => client.withinVersion(scope, target),
    );
  }
  afterEach(() => {
    transport.mockReset();
  });
  it('signs the author scope independently of the caller', async () => {
    transport.mockResolvedValue(Response.json({ id, hierarchyVersion: 7 }));
    await expect(check()).resolves.toBe(7);
    const [url, init] = transport.mock.calls[0]!;
    expect(url).toBe('https://organization.test/v1/organizations/ORG-BUYER');
    expect(init).toMatchObject({ method: 'GET', redirect: 'manual' });
    const headers = new Headers(init?.headers);
    expect(headers.get('x-correlation-id')).toBe('corr');
    expect(headers.has('authorization')).toBe(false);
    expect(headers.has('x-organization-id')).toBe(false);
    const claims = await tokens.verify(
      String(headers.get('x-internal-token')),
      'organization-service',
    );
    expect(claims).toMatchObject({
      callerService: 'procurement-service',
      purpose: 'SERVICE',
      organizationId: scope,
    });
  });
  it('accepts only a confirmed organization absence as outside scope', async () => {
    transport.mockResolvedValue(Response.json(missing, { status: 404 }));
    await expect(check()).resolves.toBeNull();
  });
  it.each([
    Response.json({ id }),
    Response.json({ id: 'ORG-OTHER', hierarchyVersion: 7 }),
    Response.json({ id, hierarchyVersion: 0 }),
    Response.json({ id, hierarchyVersion: 1.5 }),
    Response.json({ id, hierarchyVersion: 7, extra: 'x'.repeat(2048) }),
    Response.json(missing, { status: 403 }),
    Response.json(missing, { status: 503 }),
    Response.json({ ...missing, message: 'Route not found' }, { status: 404 }),
    new Response('bad response', { status: 404 }),
    new Response(null, { status: 302 }),
  ])('refuses unavailable or malformed answers %#', async (response) => {
    transport.mockResolvedValue(response);
    await expect(check()).rejects.toMatchObject(unavailable);
  });
  it('refuses invalid targets before transport', async () => {
    await expect(check('..')).rejects.toMatchObject(unavailable);
    expect(transport).not.toHaveBeenCalled();
  });
  it('maps transport failures to a closed error', async () => {
    transport.mockRejectedValue(new Error('private upstream details'));
    await expect(check()).rejects.toMatchObject({
      ...unavailable,
      message: expect.not.stringContaining('private'),
    });
  });
});
