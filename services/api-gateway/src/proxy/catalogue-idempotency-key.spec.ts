import { parseProvinceProfile, type ProvinceModule } from '@rasta/config';
import { EventEmitter } from 'node:events';
import { randomBytes } from 'node:crypto';
import { testProfile } from '../../test/province';
import { GatewayController } from './gateway.controller';
import { runWithContext, type RequestContext } from '@rasta/nest-common';
import type { RateLimiter, RateLimitRule } from './rate-limiter';
import type { ProxyService } from './proxy.service';
import type { GatewayEnv } from '../config/env';
import { RevocationGate } from '../revocation/revocation-gate';

/**
 * The catalogue's writes require an `Idempotency-Key` at the gateway; its reads
 * do not (docs/06 § 6.8 lists publishing an offer — a double submit published
 * two). Driven through `GatewayController.handle`, so what is asserted is what
 * reaches the upstream, not only the routing table's flag.
 */

/** Generated, not written down: a literal Idempotency-Key reads as a secret to the scanner. */
const KEY = `catalogue-${randomBytes(8).toString('hex')}`;

const env = {
  GATEWAY_RATE_LIMIT_MAX: 300,
  GATEWAY_RATE_LIMIT_WINDOW_MS: 60_000,
  GATEWAY_TENANT_RATE_LIMIT_MAX: 3000,
  GATEWAY_ANON_RATE_LIMIT_MAX: 60,
} as unknown as GatewayEnv;

const context: RequestContext = {
  correlationId: 'COR-CAT',
  requestId: 'REQ-CAT',
  organizationId: 'ORG-CAT',
  userId: 'USR-CAT',
  roles: ['SUPPLIER'],
  organizationIds: [],
  authType: 'USER',
  startedAt: 0,
};

const limiter = {
  consume: async (_scope: string, _identifier: string, rule: RateLimitRule) => ({
    allowed: true,
    limit: rule.limit,
    remaining: 1,
    resetAt: 0,
    retryAfterSeconds: 0,
  }),
} as unknown as RateLimiter;

function requestFor(method: string, path: string, headers: Record<string, string> = {}) {
  return {
    method,
    path,
    originalUrl: path,
    headers,
    body: {},
    ip: '127.0.0.1',
    socket: { remoteAddress: '127.0.0.1' },
  } as never;
}

// An open connection: the controller listens for the caller going away.
const response = () =>
  Object.assign(new EventEmitter(), {
    closed: false,
    writableFinished: false,
    setHeader: () => undefined,
    status: () => response(),
    json: () => undefined,
    end: () => undefined,
  }) as never;

/** Sends one request; resolves with whether the upstream was reached. */
async function send(
  method: string,
  path: string,
  headers?: Record<string, string>,
): Promise<boolean> {
  const forward = jest.fn(async () => ({ status: 200, headers: {}, body: {} }));
  const controller = new GatewayController(
    { forward } as unknown as ProxyService,
    limiter,
    env,
    RevocationGate.off(),
    testProfile,
  );
  await runWithContext(context, () =>
    controller.handle(requestFor(method, path, headers), response()),
  );
  return forward.mock.calls.length === 1;
}

describe('the catalogue at the gateway: Idempotency-Key on writes, never on reads', () => {
  it.each([
    ['POST', '/v1/products'],
    ['POST', '/v1/offers'],
    ['PATCH', '/v1/offers/OFR_1'],
  ])('refuses %s %s without a key, before the upstream', async (method, path) => {
    await expect(send(method, path)).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    await expect(send(method, path, { 'idempotency-key': '   ' })).rejects.toMatchObject({
      code: 'VALIDATION_FAILED',
    });
  });

  it.each([
    ['POST', '/v1/products'],
    ['POST', '/v1/offers'],
    ['PATCH', '/v1/offers/OFR_1'],
  ])('forwards %s %s with a key', async (method, path) => {
    expect(await send(method, path, { 'idempotency-key': KEY })).toBe(true);
  });

  it.each([
    ['GET', '/v1/products'],
    ['GET', '/v1/products/PRD_1'],
    ['GET', '/v1/products/PRD_1/offers'],
    ['GET', '/v1/offers'],
  ])('forwards %s %s with no key at all', async (method, path) => {
    expect(await send(method, path)).toBe(true);
  });
});

describe('province profile at the last gateway check before forwarding', () => {
  function harness(modules: ProvinceModule[]) {
    const forward = jest.fn(async () => ({ status: 200, headers: {}, body: {} }));
    const controller = new GatewayController(
      { forward } as unknown as ProxyService,
      limiter,
      env,
      RevocationGate.off(),
      parseProvinceProfile({ provinceId: 'isolated', modules }),
    );
    const actor: RequestContext = {
      ...context,
      roles: ['ORGANIZATION_ADMIN', 'PROCUREMENT_USER', 'SUPPLIER'],
    };
    const call = (
      method: string,
      path: string,
      headers: Record<string, string> = { 'idempotency-key': KEY },
    ) =>
      runWithContext(actor, () => controller.handle(requestFor(method, path, headers), response()));
    return { forward, call };
  }

  it.each([
    ['procurement', 'GET', '/v1/rfqs'],
    ['procurement', 'GET', '/v1/rfqs/R1'],
    ['procurement', 'GET', '/v1/rfqs/R1/quotations'],
    ['procurement', 'POST', '/v1/rfqs/R1/open-quotations'],
    ['procurement', 'GET', '/v1/rfqs/R1/evaluation'],
    ['procurement', 'POST', '/v1/rfqs/R1/evaluations'],
    ['procurement', 'POST', '/v1/rfqs/R1/evaluate'],
    ['procurement', 'GET', '/v1/rfqs/R1/quotations/mine'],
    ['procurement', 'POST', '/v1/rfqs/R1/quotations/mine/withdraw'],
    ['procurement', 'POST', '/v1/aggregations/A1/rfq'],
    ['procurement', 'POST', '/v1//aggregations/A1/RFQ/'],
    ['procurement', 'GET', '/v1/orders/O1'],
    ['procurement', 'POST', '/v1/orders'],
    ['procurement', 'GET', '/v1/warehouses'],
    ['procurement', 'GET', '/v1/stock/movements'],
    ['procurement', 'POST', '/v1/stock/receipts'],
    ['procurement', 'GET', '/v1/shipments/S1/tracking'],
    ['procurement', 'POST', '/v1/shipments'],
    ['parts', 'GET', '/v1/return-shipments'],
    ['inventory', 'POST', '/v1/return-shipments/R1/receive'],
    ['procurement', 'GET', '/v1/rewards/me'],
    ['procurement', 'POST', '/v1/rewards/rules'],
    ['procurement', 'GET', '/v1/insurance-policies'],
    ['parts', 'GET', '/v1/assets/A1/insurance-claims'],
    ['parts', 'POST', '/v1/assets/A1/insurance-claims/C1/settlement'],
    ['procurement', 'GET', '/v1/assets/A1/insurance-policies'],
    ['procurement', 'POST', '/v1/assets/A1/insurance-policies'],
    ['parts', 'GET', '/v1/aggregations'],
    ['parts', 'GET', '/v1/aggregations/A1'],
    ['parts', 'GET', '/v1/demand-requests/D1'],
    ['parts', 'POST', '/v1/demand-requests'],
    ['parts', 'POST', '/v1/demand-requests/D1/withdraw'],
    ['parts', 'POST', '/v1/aggregations/A1/rfq'],
  ] as const)(
    'with only %s, denies %s %s even with the same key',
    async (enabled, method, path) => {
      const { call, forward } = harness([enabled]);
      await expect(call(method, path)).rejects.toMatchObject({ code: 'FORBIDDEN' });
      await expect(call(method, path)).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(forward).not.toHaveBeenCalled();
    },
  );

  it('keeps return transport opt-in even when both dependencies are selected', async () => {
    const { call, forward } = harness(['parts', 'inventory']);
    await expect(call('GET', '/v1/return-shipments')).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(forward).not.toHaveBeenCalled();
    await call('GET', '/v1/returns');
    await call('POST', '/v1/shipments');
    expect(forward).toHaveBeenCalledTimes(2);
  });

  it('forwards selected services and keeps asset inspections independent of insurance', async () => {
    const inventory = harness(['parts', 'inventory', 'return-shipments']);
    await inventory.call('GET', '/v1/warehouses');
    await inventory.call('POST', '/v1/stock/receipts');
    await inventory.call('POST', '/v1/return-shipments');
    expect(inventory.forward).toHaveBeenCalledTimes(3);
    const rewards = harness(['rewards']);
    await rewards.call('GET', '/v1/rewards/me');
    await rewards.call('GET', '/v1/assets/A1/inspections');
    expect(rewards.forward).toHaveBeenCalledTimes(2);
    const insurance = harness(['insurance']);
    await insurance.call('GET', '/v1/insurance-policies');
    await insurance.call('POST', '/v1/assets/A1/insurance-policies');
    expect(insurance.forward).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['POST', '/v1/demand-requests'],
    ['POST', '/v1/demand-requests/D1/withdraw'],
    ['POST', '/v1/aggregations/A1/cancel'],
    ['POST', '/v1/aggregations/A1/rfq'],
    ['POST', '/v1/rfqs/R1/close'],
    ['POST', '/v1/rfqs/R1/cancel'],
    ['POST', '/v1/rfqs/R1/open-quotations'],
    ['POST', '/v1/rfqs/R1/evaluations'],
    ['POST', '/v1/rfqs/R1/evaluate'],
    ['PUT', '/v1/rfqs/R1/quotations/mine'],
    ['POST', '/v1/rfqs/R1/quotations/mine/withdraw'],
  ] as const)('requires a key for %s %s', async (method, path) => {
    const { call, forward } = harness(['procurement', 'rfq']);
    const invalidHeaders: Record<string, string>[] = [{}, { 'idempotency-key': '   ' }];
    for (const headers of invalidHeaders) {
      await expect(call(method, path, headers)).rejects.toMatchObject({
        code: 'VALIDATION_FAILED',
      });
    }
    expect(forward).not.toHaveBeenCalled();
    await call(method, path);
    expect(forward).toHaveBeenCalledTimes(1);
  });

  it('lets each selection through independently of the others', async () => {
    const parts = harness(['parts']);
    await parts.call('POST', '/v1/orders');
    expect(parts.forward).toHaveBeenCalledTimes(1);
    const grouped = harness(['procurement']);
    await grouped.call('GET', '/v1/demand-requests/D1', {});
    await grouped.call('GET', '/v1/aggregations/A1', {});
    await grouped.call('POST', '/v1/demand-requests');
    await grouped.call('POST', '/v1/aggregations/A1/cancel');
    await grouped.call('POST', '/v1/demand-requests/D1/withdraw');
    expect(grouped.forward).toHaveBeenCalledTimes(5);
    const confidential = harness(['procurement', 'rfq']);
    await confidential.call('POST', '/v1/aggregations/A1/rfq');
    await confidential.call('GET', '/v1/rfqs/R1', {});
    await confidential.call('GET', '/v1/rfqs/R1/quotations', {});
    await confidential.call('GET', '/v1/rfqs/R1/evaluation', {});
    await expect(confidential.call('POST', '/v1/orders')).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(confidential.forward).toHaveBeenCalledTimes(4);
  });
});
