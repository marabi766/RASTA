import { randomUUID } from 'node:crypto';
import { runWithContext, type RequestContext } from '@rasta/nest-common';
import type { MarketplaceEnv } from '../config/env';
import { OfferController } from '../offer/catalogue.controller';
import { CatalogueService, toOfferView } from '../offer/catalogue.service';
import { OrderController } from '../order/order.controller';
import { OrderRepository } from '../order/order.repository';
import { OrderService } from '../order/order.service';
import type { PrismaService } from '../prisma/prisma.service';
import { OrderReturnsController, ReturnController } from '../returns/return.controller';
import { ReturnRepository } from '../returns/return.repository';
import { ReturnService } from '../returns/return.service';
import { IdempotencyStore } from './idempotency';

const buyer = 'ORG_BUYER';
const seller = 'ORG_SELLER';
const outsider = 'ORG_OTHER';
const orderId = 'ORD_TEST';
const offerId = 'OFR_TEST';
const returnId = 'RET_TEST';
const parties = { organizationId: buyer, supplierOrganizationId: seller };
const offerRow = {
  id: offerId,
  organizationId: seller,
  productId: 'PRD_TEST',
  unitPriceMinor: 100n,
  currency: 'IRR',
  availableQuantity: 4,
  minimumQuantity: 1,
  leadTimeDays: 2,
  status: 'PUBLISHED',
  version: 1,
  updatedAt: new Date('2026-01-01T00:00:00Z'),
};
const edit = {
  unitPriceMinor: '100',
  expectedVersion: offerRow.version,
  expectedRevision: offerRow.updatedAt.toISOString(),
};
const offerAccessSelect = {
  id: true,
  organizationId: true,
  createdBy: false,
  productId: false,
  minimumQuantity: false,
  unitPriceMinor: false,
  currency: false,
  availableQuantity: false,
  leadTimeDays: false,
  status: false,
  version: false,
  updatedAt: false,
};
const env = {
  RASTA_PROVINCE_PROFILE: JSON.stringify({
    provinceId: 'test',
    modules: ['parts', 'inventory', 'return-shipments'],
  }),
  MARKETPLACE_IDEMPOTENCY_TTL_HOURS: 24,
  MARKETPLACE_IDEMPOTENCY_CLAIM_LEASE_SECONDS: 60,
} as MarketplaceEnv;

type KeyState = 'fresh' | 'conflicting' | 'retained';

// Exercise the real access rules and key fingerprint. Only persistence and downstream
// dependencies are replaced. A retained row matches the caller, target and body exactly.
function setup(state: KeyState, storedId: string, missing = false) {
  const key = randomUUID();
  const stored =
    storedId === offerId
      ? { ...toOfferView(offerRow), revision: edit.expectedRevision }
      : { id: storedId, reason: 'private response' };
  const idempotencyKey = { create: jest.fn(), findUnique: jest.fn() };
  if (state !== 'fresh') {
    idempotencyKey.create.mockImplementation(
      async ({ data }: { data: { requestHash: string } }) => {
        let completion = {};
        if (state === 'retained' && storedId === offerId) {
          // Use the real completed-key binding under the submitting caller.
          const updateMany = jest.fn().mockResolvedValue({ count: 1 });
          await store.complete(
            { idempotencyKey: { updateMany } } as never,
            'PATCH /v1/offers/:id',
            key,
            'lease',
            200,
            stored,
            store.hash({ dto: edit, receipt: stored }),
          );
          completion = updateMany.mock.calls[0][0].data;
        }
        idempotencyKey.findUnique.mockResolvedValue({
          ...data,
          state: 'COMPLETED',
          requestHash: state === 'retained' ? data.requestHash : 'different',
          responseBody: stored,
          ...completion,
        });
        throw Object.assign(new Error('duplicate key'), { code: 'P2002' });
      },
    );
  }
  const tx = { idempotencyKey, $queryRaw: jest.fn() };
  const order = jest.fn().mockResolvedValue(missing ? null : { id: orderId, ...parties });
  const offer = jest.fn().mockResolvedValue(missing ? null : offerRow);
  const request = jest
    .fn()
    .mockResolvedValue(missing ? null : { id: returnId, ...parties, orderId });
  const transaction = jest.fn();
  const signal = jest.fn();
  const prisma = {
    transaction,
    client: {
      idempotencyKey,
      $transaction: (fn: (client: typeof tx) => Promise<unknown>) => fn(tx),
      order: { findUnique: order },
      offer: { findUnique: offer },
      offerPriceHistory: { findMany: jest.fn().mockResolvedValue([offerRow]) },
      returnRequest: { findUnique: request },
    },
  } as unknown as PrismaService;
  const store = new IdempotencyStore(prisma, env);
  const keyAccess = [
    jest.spyOn(store, 'run'),
    jest.spyOn(store, 'execute'),
    jest.spyOn(store, 'claim'),
  ];
  const orders = new OrderService(
    prisma,
    new OrderRepository(prisma),
    {} as never,
    env,
    {} as never,
    {} as never,
    {} as never,
  );
  const returns = new ReturnService(
    prisma,
    new ReturnRepository(prisma),
    {} as never,
    env,
    {} as never,
  );
  const sales = new OrderController(orders, { signal } as never, store, env);
  const catalogue = new OfferController(new CatalogueService(prisma, {} as never), store, env);
  const filing = new OrderReturnsController(returns, store, env);
  const decisions = new ReturnController(returns, store, env);
  const commands = {
    confirm: () => sales.confirm(orderId, key),
    review: () => sales.review(orderId, { rating: 5 }, key),
    update: () => catalogue.update(offerId, edit, key),
    request: () =>
      filing.request(
        orderId,
        {
          reason: 'Incorrect quantity',
          lines: [{ orderLineId: 'LINE_TEST', quantity: 1 }],
        },
        key,
      ),
    authorize: () => decisions.decide(returnId, { decision: 'AUTHORIZE' }, key),
    reject: () => decisions.decide(returnId, { decision: 'REJECT' }, key),
    cancel: () => decisions.cancel(returnId, { expectedStatus: 'REQUESTED' }, key),
    reconcile: () => decisions.reconcileDispatch(returnId, key),
  };

  function submit(
    command: keyof typeof commands,
    organizationId: string,
    role = 'ORGANIZATION_ADMIN',
  ): Promise<unknown> {
    const context = {
      requestId: 'test',
      correlationId: 'test',
      userId: 'USR_TEST',
      authType: 'USER',
      roles: [role],
      organizationId,
      organizationIds: [organizationId],
      startedAt: 0,
    } as RequestContext;
    return runWithContext(context, commands[command] as () => Promise<unknown>);
  }
  return { submit, stored, keyAccess, idempotencyKey, transaction, signal, order, offer, request };
}

const cases = [
  { command: 'confirm', party: seller, storedId: orderId },
  { command: 'review', party: buyer, storedId: orderId },
  { command: 'update', party: seller, storedId: offerId },
  { command: 'request', party: buyer, storedId: returnId },
  { command: 'authorize', party: seller, storedId: returnId },
  { command: 'reject', party: seller, storedId: returnId },
  { command: 'cancel', party: buyer, storedId: returnId },
  { command: 'reconcile', party: buyer, storedId: returnId },
] as const;

describe.each(cases)('$command target authorization', ({ command, party, storedId }) => {
  const denied = [
    { target: 'foreign', actor: outsider, role: 'ORGANIZATION_ADMIN', code: 'NOT_FOUND' },
    { target: 'missing', actor: party, role: 'ORGANIZATION_ADMIN', code: 'NOT_FOUND' },
    {
      target: 'wrong role',
      actor: party,
      role: party === seller ? 'PROCUREMENT_USER' : 'SUPPLIER',
      code: 'FORBIDDEN',
    },
  ];
  if (command !== 'update' && command !== 'reconcile') {
    denied.push({
      target: 'wrong party',
      role: 'ORGANIZATION_ADMIN',
      actor: party === buyer ? seller : buyer,
      code: 'FORBIDDEN',
    });
  }

  describe.each(denied)('$target', ({ target, actor, role, code }) => {
    it.each<KeyState>(['fresh', 'conflicting', 'retained'])(
      'never accesses a %s key',
      async (state) => {
        const h = setup(state, storedId, target === 'missing');
        await expect(h.submit(command, actor, role)).rejects.toMatchObject({ code });
        const scope = [{ organizationId: actor }, { supplierOrganizationId: actor }];
        const select = { id: true, organizationId: true, supplierOrganizationId: true };
        if (command === 'update') {
          expect(h.offer).toHaveBeenCalledWith({
            where: { id: offerId, organizationId: actor },
            select: offerAccessSelect,
          });
        } else if (command === 'request' || storedId === orderId) {
          expect(h.order).toHaveBeenCalledWith({ where: { id: orderId, OR: scope }, select });
        } else {
          expect(h.request).toHaveBeenCalledWith({
            where: { id: returnId, OR: scope },
            select: { ...select, orderId: true },
          });
        }
        for (const effect of [
          ...h.keyAccess,
          ...Object.values(h.idempotencyKey),
          h.transaction,
          h.signal,
        ]) {
          expect(effect).not.toHaveBeenCalled();
        }
      },
    );
  });

  it('preserves conflicts for an authorized caller', async () => {
    const h = setup('conflicting', storedId);
    await expect(h.submit(command, party)).rejects.toMatchObject({
      code: 'IDEMPOTENCY_KEY_REUSED',
    });
    expect(h.idempotencyKey.findUnique).toHaveBeenCalledTimes(1);
    expect(h.transaction).not.toHaveBeenCalled();
    expect(h.signal).not.toHaveBeenCalled();
  });

  it('rechecks access before disclosing a retained response', async () => {
    const h = setup('retained', storedId);
    await expect(h.submit(command, party)).resolves.toEqual(h.stored);
    expect(
      h.order.mock.calls.length + h.offer.mock.calls.length + h.request.mock.calls.length,
    ).toBe(2);
    expect(h.transaction).not.toHaveBeenCalled();
    expect(h.signal).not.toHaveBeenCalled();
  });
});

it('scopes the parent order lookup and withholds a return that is no longer visible', async () => {
  const h = setup('retained', returnId);
  h.request.mockResolvedValueOnce(null);
  await expect(h.submit('request', buyer)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  expect(h.order).toHaveBeenCalledWith({
    where: { id: orderId, OR: [{ organizationId: buyer }, { supplierOrganizationId: buyer }] },
    select: { id: true, organizationId: true, supplierOrganizationId: true },
  });
  expect(h.idempotencyKey.findUnique).toHaveBeenCalledTimes(1);
  expect(h.transaction).not.toHaveBeenCalled();
});

it('preserves explicit platform authority to edit an offer across tenants', async () => {
  const h = setup('conflicting', offerId);
  await expect(h.submit('update', outsider, 'SYSTEM_ADMIN')).rejects.toMatchObject({
    code: 'IDEMPOTENCY_KEY_REUSED',
  });
  expect(h.offer).toHaveBeenCalledWith({
    where: { id: offerId },
    select: offerAccessSelect,
  });
});
