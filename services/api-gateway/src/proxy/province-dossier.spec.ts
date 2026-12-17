import { randomUUID } from 'node:crypto';
import { ExpressAdapter } from '@nestjs/platform-express';
import { parseProvinceProfile } from '@rasta/config';
import { getContext, runWithContext } from '@rasta/nest-common';
import type { Request, Response } from 'express';
import request from 'supertest';
import { RevocationGate } from '../revocation/revocation-gate';
import { GatewayController } from './gateway.controller';
import type { ProxyRequest, ProxyResponse, ProxyService } from './proxy.service';
import type { RateLimiter } from './rate-limiter';

const blockers = ['The most recent technical inspection failed'];
const costs = { maintenanceMinor: '12', partsAndOrdersMinor: '34' };
const premiumMinor = '9007199254740993';
const inspection = { category: 'INSPECTION', title: 'معاینه' };
const document = { kind: 'OTHER', documentClass: 'OTHER', title: 'مدرک' };
const legacy = { kind: 'OTHER', documentId: 'DOC_legacy', title: 'legacy-policy' };
const regular = {
  category: 'DOCUMENT',
  detail: { kind: 'OTHER', documentClass: 'OTHER' },
  description: 'مدرک',
};
const tenants = ['ORG_A', 'ORG_B'];

function dossier(tenant: string) {
  const policyNumber = 'POLICY_' + tenant;
  return {
    asset: { id: tenant + '_asset', organizationId: tenant },
    compliance: {
      operable: false,
      blockers,
      latestInspection: { result: 'FAILED' },
      activeInsurance: {
        policyNumber,
        insurerName: 'Insurer',
        premiumMinor,
        insuredValueMinor: '99999999999999999',
      },
    },
    costs: { ...costs, totalMinor: '9007199254741039', entryCount: 3 },
    documents: [
      document,
      legacy,
      { ...legacy, documentClass: 'INSURANCE_POLICY' },
      { kind: 'INSURANCE_POLICY', title: policyNumber },
    ],
    recentActivity: [
      inspection,
      regular,
      { category: 'DOCUMENT', detail: { kind: 'OTHER' }, description: legacy.title },
      {
        category: 'DOCUMENT',
        detail: { kind: 'OTHER', documentClass: 'INSURANCE_POLICY' },
        description: legacy.title,
      },
      { category: 'INSURANCE', amountMinor: premiumMinor, detail: { policyNumber } },
      { category: 'DOCUMENT', description: policyNumber, detail: { kind: 'INSURANCE_POLICY' } },
      { category: 'DOCUMENT', detail: { claimId: 'private' } },
    ],
  };
}

function gateway(enabled: boolean, tenant: string) {
  const forward = jest.fn(async ({ path }: ProxyRequest): Promise<ProxyResponse> => {
    const owner = getContext().organizationId;
    if (!owner || path.split('/')[3] !== owner + '_asset')
      return { status: 404, headers: {}, body: { code: 'NOT_FOUND' } };
    const data = dossier(owner);
    const body = path.endsWith('documents')
      ? document
      : path.endsWith('timeline')
        ? { items: data.recentActivity, hasMore: true, nextCursor: 'next' }
        : data;
    return { status: 200, headers: { etag: '"original"' }, body };
  });
  const controller = new GatewayController(
    { forward } as unknown as ProxyService,
    {
      consume: async () => ({ allowed: true, limit: 100, remaining: 99, resetAt: 0 }),
    } as unknown as RateLimiter,
    {
      GATEWAY_RATE_LIMIT_MAX: 100,
      GATEWAY_RATE_LIMIT_WINDOW_MS: 60000,
      GATEWAY_TENANT_RATE_LIMIT_MAX: 100,
    } as never,
    RevocationGate.off(),
    parseProvinceProfile({ provinceId: 'test', modules: enabled ? ['insurance'] : ['parts'] }),
  );
  const adapter = new ExpressAdapter();
  adapter.registerParserMiddleware('', false);
  const edge = adapter.getInstance();
  edge.use((req: Request, res: Response) => {
    void runWithContext(
      {
        correlationId: 'COR_TEST',
        requestId: 'REQ_TEST',
        startedAt: 0,
        authType: 'USER',
        userId: 'USR_' + tenant,
        roles: ['FLEET_MANAGER'],
        organizationId: tenant,
        organizationIds: [tenant],
      },
      () => controller.handle(req, res),
    ).catch((error: Error & { code?: string; status?: number }) =>
      res.status(error.status ?? 500).json({ code: error.code }),
    );
  });
  return { api: request(edge), forward };
}

describe.each(tenants)('asset views for %s', (tenant) => {
  const path = '/v1/assets/' + tenant + '_asset/';
  it.each([true, false])(
    'protects missing-policy reasons alongside inspection failures with insurance=%s',
    async (enabled) => {
      const { api, forward } = gateway(enabled, tenant);
      const { asset } = dossier(tenant);
      const latestInspection = { result: 'FAILED' };
      const compliance = {
        operable: false,
        blockers: ['No insurance policy is currently in force', ...blockers],
        activeInsurance: null,
        latestInspection,
      };
      forward.mockResolvedValueOnce({
        status: 200,
        headers: {},
        body: { asset, costs, compliance },
      });
      await api.get(path + 'dossier').expect(200, {
        asset,
        costs,
        compliance: enabled
          ? compliance
          : {
              operable: false,
              blockers: ['اعزام این دستگاه محدود شده است', ...blockers],
              latestInspection,
            },
      });
    },
  );

  it('refuses policy-sensitive list filters before dispatch on every page without insurance', async () => {
    const { api, forward } = gateway(false, tenant);
    for (const url of [
      '/v1/assets?expiringWithinDays=1',
      '/v1/assets?expiringWithinDays=2',
      '/v1/assets/?limit=1&cursor=next&%65xpiringWithinDays=2',
      '/v1/assets?expiringWithinDays=&expiringWithinDays=2',
    ]) {
      await api.get(url).expect(403, { code: 'FORBIDDEN' });
    }
    await api.head('/v1/assets?expiringWithinDays=2').expect(403);
    expect(forward).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    'preserves tenant scope and pagination for allowed asset lists with insurance=%s',
    async (enabled) => {
      const { api, forward } = gateway(enabled, tenant);
      const other = tenants.find((id) => id !== tenant);
      const query = enabled ? '?limit=1&expiringWithinDays=2' : '?limit=1&q=expiringWithinDays';
      forward.mockImplementation(async ({ query: search }) => {
        const owner = getContext().organizationId;
        const first = !new URLSearchParams(search).has('cursor');
        return {
          status: 200,
          headers: {},
          body: {
            items: [{ id: owner + (first ? '_first' : '_last') }],
            nextCursor: first ? owner + '_first' : null,
            hasMore: first,
          },
        };
      });
      const first = await api
        .get('/v1/assets' + query)
        .set('x-organization-id', String(other))
        .expect(200, {
          items: [{ id: tenant + '_first' }],
          nextCursor: tenant + '_first',
          hasMore: true,
        });
      const next = query + '&cursor=' + first.body.nextCursor;
      await api
        .get('/v1/assets' + next)
        .set('x-organization-id', String(other))
        .expect(200, { items: [{ id: tenant + '_last' }], nextCursor: null, hasMore: false });
      expect(forward.mock.calls.map(([call]) => call.query)).toEqual([query, next]);
    },
  );

  it.each([true, false])(
    'keeps tenant scope and lifecycle decisions with insurance=%s',
    async (enabled) => {
      const { api } = gateway(enabled, tenant);
      const data = dossier(tenant);
      const other = tenants.find((id) => id !== tenant);
      await api
        .get('/v1/assets/' + other + '_asset/dossier')
        .set('x-organization-id', String(other))
        .expect(404, { code: 'NOT_FOUND' });
      await api.head('/v1/assets/' + other + '_asset/dossier').expect(404);
      await api
        .head(path + 'dossier')
        .expect(200)
        .expect('Cache-Control', 'private, no-store');
      const response = await api.get(path + 'DoSsIeR/').expect(200);
      expect(response.body).toEqual(
        enabled
          ? data
          : {
              asset: data.asset,
              compliance: { operable: false, blockers, latestInspection: { result: 'FAILED' } },
              costs,
              documents: [document],
              recentActivity: [inspection, regular],
            },
      );
      await api.get(path + 'timeline').expect(200, {
        items: enabled ? data.recentActivity : [inspection, regular],
        hasMore: true,
        nextCursor: 'next',
      });
    },
  );
  it.each([true, false])(
    'rejects unconfirmed dossier ownership with insurance=%s',
    async (enabled) => {
      const { api, forward } = gateway(enabled, tenant);
      const other = String(tenants.find((id) => id !== tenant));
      const { id } = dossier(tenant).asset;
      for (const asset of [
        { id, organizationId: other },
        { id: id.toLowerCase(), organizationId: tenant },
        { id },
        { organizationId: tenant },
      ]) {
        forward.mockResolvedValueOnce({
          status: 200,
          headers: {},
          body: { ...dossier(other), asset },
        });
        await api
          .get(path + 'dossier')
          .set('x-organization-id', other)
          .expect(503, { code: 'UPSTREAM_UNAVAILABLE' });
      }
    },
  );

  it.each([true, false])(
    'binds the decoded dossier ID exactly once with insurance=%s',
    async (enabled) => {
      const { api, forward } = gateway(enabled, tenant);
      const asset = { id: 'A/B%2Fc', organizationId: tenant };
      forward.mockResolvedValueOnce({
        status: 200,
        headers: {},
        body: { ...dossier(tenant), asset },
      });
      const response = await api
        .get('/v1/assets/A%2FB%252Fc/dossier')
        .set('If-None-Match', '*')
        .expect(200)
        .expect('Cache-Control', 'private, no-store');
      expect(response.body.asset).toEqual(asset);
    },
  );

  it('refuses malformed IDs before dispatch and unsolicited cache reuse', async () => {
    const { api, forward } = gateway(true, tenant);
    await api.get('/v1/assets/%FF/dossier').expect(400);
    expect(forward).not.toHaveBeenCalled();
    forward.mockResolvedValueOnce({ status: 304, headers: {}, body: undefined });
    await api.get(path + 'dossier').expect(503, { code: 'UPSTREAM_UNAVAILABLE' });
  });

  it('cannot revalidate an unrestricted representation or select hidden events', async () => {
    const { api, forward } = gateway(false, tenant);
    const response = await api
      .get(path + 'dossier')
      .set('If-None-Match', '*')
      .expect(200);
    expect(response.headers.etag).not.toBe('"original"');
    expect(response.headers['cache-control']).toContain('no-store');
    expect(response.text).not.toContain(premiumMinor);
    await api.get(path + 'timeline?category=INSURANCE').expect(403);
    await api
      .post(path + 'documents')
      .set('Idempotency-Key', randomUUID())
      .send({ kind: 'INSURANCE_POLICY' })
      .expect(403);
    expect(forward).toHaveBeenCalledTimes(1);
    await api
      .head(path + 'dossier')
      .expect(200)
      .expect('Cache-Control', 'private, no-store');
    await api
      .post(path + 'documents')
      .set('Idempotency-Key', randomUUID())
      .send({ kind: 'OTHER' })
      .expect(200);
    expect(forward).toHaveBeenCalledTimes(3);
  });
  it('blocks legacy replay disclosure after insurance is disabled', async () => {
    const key = randomUUID();
    for (const enabled of [true, false]) {
      const { api, forward } = gateway(enabled, tenant);
      forward.mockResolvedValueOnce({ status: 201, headers: {}, body: legacy });
      const result = await api
        .post(path + 'documents')
        .set('Idempotency-Key', key)
        .send(legacy)
        .expect(enabled ? 201 : 503);
      if (enabled) expect(result.body).toEqual(legacy);
      else {
        expect(result.body.code).toBe('UPSTREAM_UNAVAILABLE');
        expect(result.text).not.toContain(legacy.documentId);
        expect(result.text).not.toContain(legacy.title);
      }
    }
  });

  it('fails closed on malformed activity', async () => {
    const { api, forward } = gateway(false, tenant);
    forward.mockResolvedValueOnce({
      status: 200,
      headers: {},
      body: { ...dossier(tenant), recentActivity: [{ detail: { policyNumber: 'private' } }] },
    });
    await api.get(path + 'dossier').expect(503, { code: 'UPSTREAM_UNAVAILABLE' });
  });
});

describe.each([false, true])('proxied lifecycle refusals with insurance=%s', (enabled) => {
  const path = '/v1/assets/ORG_A_asset/';
  const metadata = {
    correlationId: 'COR_TEST',
    timestamp: '2026-01-02T00:00:00.000Z',
    traceId: '0123456789abcdef0123456789abcdef',
  };
  const ownership = 'برای فعال‌سازی دستگاه، سند مالکیت یا کارت شناسایی دستگاه را ثبت کنید.';
  const refusal = 'در حال حاضر انتقال مالکیت دستگاه امکان‌پذیر نیست.';
  const sameOwner = 'The asset already belongs to that organization';

  describe.each(['activate', 'status'])('POST %s', (operation) => {
    it.each([
      ['an insurance policy currently in force', 'شرایط فعال‌سازی دستگاه کامل نیست.'],
      ['an ownership title or registration card', ownership],
      [
        'an insurance policy currently in force and an ownership title or registration card',
        ownership,
      ],
    ])('projects the missing items for %s', async (missing, message) => {
      const { api, forward } = gateway(enabled, 'ORG_A');
      const body = {
        ...metadata,
        code: 'BUSINESS_RULE_VIOLATION',
        message: 'The asset cannot be activated without ' + missing + '.',
        details: [{ path: 'missing', code: 'INCOMPLETE_DOSSIER', message: missing }],
      };
      forward.mockResolvedValueOnce({ status: 422, headers: { etag: '"original"' }, body });
      const dto =
        operation === 'activate'
          ? { expectedVersion: 1 }
          : { expectedVersion: 1, status: 'ACTIVE', reason: 'بازگشت به خدمت' };
      const key = randomUUID();
      const response = await api
        .post(path + operation)
        .set('Idempotency-Key', key)
        .send(dto)
        .expect(422);
      expect(response.body).toEqual(enabled ? body : { ...metadata, code: body.code, message });
      expect(forward).toHaveBeenCalledWith(
        expect.objectContaining({
          body: dto,
          headers: expect.objectContaining({ 'idempotency-key': key }),
        }),
      );
      if (!enabled) {
        expect(response.headers.etag).not.toBe('"original"');
        expect(response.headers['cache-control']).toContain('no-store');
      }
    });
  });

  it.each([
    ['OPEN_INSURANCE_CLAIM', 'The asset has an insurance claim that is still open.', refusal],
    ['STORED_INSURANCE_AMOUNT_INVALID', 'An insurance record holds an invalid amount.', refusal],
    ['BUSINESS_RULE_VIOLATION', sameOwner, sameOwner],
  ])('projects the transfer refusal %s', async (code, message, projected) => {
    const { api, forward } = gateway(enabled, 'ORG_A');
    const body = {
      ...metadata,
      code,
      message,
      details: [{ path: 'transfer', code, message }],
    };
    forward.mockResolvedValueOnce({ status: 422, headers: {}, body });
    const response = await api
      .post(path + 'transfer')
      .set('Idempotency-Key', randomUUID())
      .send({ toOrganizationId: 'ORG-TEST-0002', reason: 'درخواست انتقال مالکیت' })
      .expect(422);
    expect(response.body).toEqual(
      enabled
        ? body
        : {
            ...metadata,
            code: 'BUSINESS_RULE_VIOLATION',
            message: projected,
          },
    );
  });

  it('preserves tenant concealment and non-insurance conflict reasons', async () => {
    const { api, forward } = gateway(enabled, 'ORG_B');
    await api
      .post(path + 'activate')
      .set('Idempotency-Key', randomUUID())
      .send({ expectedVersion: 1 })
      .expect(404, { code: 'NOT_FOUND' });
    const conflict = {
      ...metadata,
      code: 'INVALID_STATE_TRANSITION',
      message: 'Open assignment',
      details: [{ path: 'status', code: 'OPEN_ASSIGNMENT', message: 'Open assignment' }],
    };
    forward.mockResolvedValueOnce({ status: 409, headers: {}, body: conflict });
    await api
      .post('/v1/assets/ORG_B_asset/status')
      .set('Idempotency-Key', randomUUID())
      .send({ expectedVersion: 1, status: 'OUT_OF_SERVICE', reason: 'خروج از خدمت' })
      .expect(409, conflict);
  });
});
