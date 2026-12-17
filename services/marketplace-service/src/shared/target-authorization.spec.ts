import { createHmac, randomUUID } from 'node:crypto';
import type { ExecutionContext } from '@nestjs/common';
import { firstValueFrom, from } from 'rxjs';
import { ReturnReceiptInterceptor } from './return-receipt';
import { ReviewReceipt } from '../order/review-receipt';
import { runWithContext, type RequestContext } from '@rasta/nest-common';
import type { MarketplaceEnv } from '../config/env';
import type { Prisma } from '../generated/prisma';
import { OfferController } from '../offer/catalogue.controller';
import { CatalogueService, toOfferView } from '../offer/catalogue.service';
import { OrderController } from '../order/order.controller';
import { OrderRepository, type ReplayOrderRow } from '../order/order.repository';
import { OrderService, toView } from '../order/order.service';
import type { PrismaService } from '../prisma/prisma.service';
import type { ReturnCommand } from '../returns/return-access';
import { OrderReturnsController, ReturnController } from '../returns/return.controller';
import { ReturnRepository, type ReturnRequestRow } from '../returns/return.repository';
import { commandKeyHash, ReturnService } from '../returns/return.service';
import { versionAfter } from '../returns/state-machine';
import { toReturnView } from '../returns/views';
import { returnBinding, receiptProof } from '../../test/fixtures/return-write';
import { hashRequestBody, IdempotencyStore } from './idempotency';

const subject = 'test-subject';
const bearer = 'test-session';
const buyer = 'ORG-BUYER';
const seller = 'ORG-SELLER';
const outsider = 'ORG_OTHER';
const orderId = 'ORD_' + '1'.repeat(26);
const offerId = 'OFR_TEST';
const returnId = 'RET_' + '2'.repeat(26);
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

const cases = [
  { command: 'confirm', party: seller },
  { command: 'review', party: buyer },
  { command: 'update', party: seller },
  { command: 'request', party: buyer },
  { command: 'authorize', party: seller },
  { command: 'reject', party: seller },
  { command: 'cancel', party: buyer },
  { command: 'reconcile', party: buyer },
] as const;

type Command = (typeof cases)[number]['command'];
const userId = 'USR_TEST';
const review = { id: 'REV_' + '3'.repeat(26), rating: 5 };
const line = { orderLineId: 'LINE_TEST', quantity: 1 };
const creation = { reason: 'Incorrect quantity', lines: [line] };
const createdAt = new Date('2026-01-02T00:00:00Z');
const confirmedAt = new Date('2026-01-03T00:00:00Z');
const completedAt = new Date('2026-01-05T00:00:00Z');
const confirmed: ReplayOrderRow = {
  id: orderId,
  ...parties,
  placedBy: userId,
  status: 'CONFIRMED',
  sagaStartRequestedAt: createdAt,
  sagaStartAttemptedAt: createdAt,
  sagaStartDeliveredAt: createdAt,
  sagaStartNextAttemptAt: createdAt,
  sagaStartClaimToken: null,
  sagaStartClaimExpiresAt: null,
  holdNotAfter: null,
  holdSendClaims: 1,
  holdSendsClosedAt: null,
  totalAmountMinor: offerRow.unitPriceMinor,
  currency: offerRow.currency,
  linesSealed: true,
  economicTransactionId: 'TX_TEST',
  economicSettlementId: null,
  idempotencyKey: 'test-placement',
  correlationId: 'test',
  reminderCount: 0,
  lastReminderAt: null,
  confirmedAt,
  fulfilledAt: null,
  receiptConfirmedAt: null,
  receiptConfirmedBy: null,
  completedAt: null,
  cancelledAt: null,
  promisedDeliveryAt: null,
  cancellationReason: null,
  failureReason: null,
  cancellationCause: null,
  createdAt,
  createdBy: userId,
  updatedAt: confirmedAt,
  lines: [
    {
      id: line.orderLineId,
      organizationId: buyer,
      orderId,
      offerId,
      productId: offerRow.productId,
      unitPriceMinor: offerRow.unitPriceMinor,
      quantity: line.quantity,
      lineTotalMinor: offerRow.unitPriceMinor,
      currency: offerRow.currency,
      offerVersion: offerRow.version,
      productName: 'Test part',
      createdAt,
    },
  ],
  disputes: [],
  review: null,
};
// Confirmation retries must not disclose a later settlement or review.
const completed: ReplayOrderRow = {
  ...confirmed,
  status: 'COMPLETED',
  fulfilledAt: new Date('2026-01-04T00:00:00Z'),
  receiptConfirmedAt: completedAt,
  receiptConfirmedBy: userId,
  completedAt,
  updatedAt: completedAt,
  economicSettlementId: 'SETTLEMENT_TEST',
  review: { id: review.id },
};

const requestRoute = 'POST /v1/orders/:id/returns';
function returnRow(command: ReturnCommand, key: string): ReturnRequestRow {
  const status = (
    {
      request: 'REQUESTED',
      authorize: 'AUTHORIZED',
      reject: 'REJECTED',
      cancel: 'CANCELLED',
      reconcile: 'AUTHORIZED',
    } as const
  )[command];
  const requestedAt = new Date('2026-01-06T00:00:00Z');
  const decidedAt = new Date('2026-01-07T00:00:00Z');
  return {
    id: returnId,
    ...parties,
    orderId,
    status,
    version: versionAfter(status, 'REQUESTED'),
    reason: creation.reason,
    commandKeyHash: commandKeyHash(
      requestRoute,
      orderId,
      command === 'request' ? key : 'original-request',
    ),
    requestedAt,
    requestedBy: command === 'authorize' || command === 'reject' ? 'USR_BUYER' : userId,
    requestedCorrelationId: 'test',
    authorizedAt: status === 'AUTHORIZED' ? decidedAt : null,
    authorizedBy:
      status === 'AUTHORIZED' ? (command === 'reconcile' ? 'USR_SUPPLIER' : userId) : null,
    rejectedAt: status === 'REJECTED' ? decidedAt : null,
    rejectedBy: status === 'REJECTED' ? userId : null,
    cancelledAt: status === 'CANCELLED' ? decidedAt : null,
    cancelledBy: status === 'CANCELLED' ? userId : null,
    cancelledFrom: status === 'CANCELLED' ? 'REQUESTED' : null,
    returnShipmentId: null,
    inTransitAt: null,
    receivedAt: null,
    inspectedAt: null,
    inspectionReportDocumentId: null,
    resolvedAt: null,
    dispatchReservationId: null,
    dispatchReservedAt: null,
    dispatchReservedBy: null,
    dispatchReservedCorrelationId: null,
    updatedAt: status === 'REQUESTED' ? requestedAt : decidedAt,
    lines: [
      {
        id: 'RL_TEST',
        organizationId: buyer,
        returnRequestId: returnId,
        ...line,
        productId: offerRow.productId,
        createdAt: requestedAt,
      },
    ],
  };
}

function context(organizationId: string, role = 'ORGANIZATION_ADMIN'): RequestContext {
  return {
    requestId: 'test',
    correlationId: 'test',
    userId,
    authType: 'USER',
    subject,
    roles: [role],
    organizationId,
    organizationIds: [organizationId],
    startedAt: 0,
  } as RequestContext;
}

function receiptFor(command: Command, key: string) {
  switch (command) {
    case 'confirm':
      return { stored: runWithContext(context(seller), () => toView(confirmed)) };
    case 'review':
      return { stored: review };
    case 'update':
      return { stored: { ...toOfferView(offerRow), revision: edit.expectedRevision } };
    default: {
      const row = returnRow(command, key);
      return { stored: toReturnView(row), row };
    }
  }
}

// Exercise the real access rules and key fingerprint. Only persistence and downstream
// dependencies are replaced. A retained row matches the caller, target and body exactly.
function setup(
  state: KeyState,
  command: Command,
  visibility: 'visible' | 'missing' | 'revoked' = 'visible',
  headers: { authorization?: string } = { authorization: 'Bearer ' + bearer },
) {
  const key = randomUUID();
  const { stored, row } = receiptFor(command, key);
  const binding =
    row && command !== 'reconcile' ? returnBinding(key, toReturnView(row), creation) : undefined;
  const missing = visibility === 'missing';
  const idempotencyKey = { create: jest.fn(), findUnique: jest.fn() };
  if (state !== 'fresh') {
    idempotencyKey.create.mockImplementation(
      async ({ data }: { data: { requestHash: string; endpoint: string; claimToken: string } }) => {
        let completion = {};
        if (state === 'retained') {
          // Use the real completed-key binding under the submitting caller.
          const updateMany = jest.fn().mockResolvedValue({ count: 1 });
          await store.complete(
            { idempotencyKey: { updateMany } } as never,
            data.endpoint,
            key,
            data.claimToken,
            command === 'review' || command === 'request' ? 201 : 200,
            command === 'review'
              ? new ReviewReceipt(buyer, orderId, key, { rating: review.rating }).bind(review)
              : binding
                ? { ...stored, binding }
                : stored,
            command === 'update' ? store.hash({ dto: edit, receipt: stored }) : undefined,
            data.requestHash,
          );
          completion = updateMany.mock.calls[0][0].data;
        }
        idempotencyKey.findUnique.mockImplementation(async () => {
          if (visibility === 'revoked') target.mockResolvedValue(null);
          return {
            ...data,
            state: 'COMPLETED',
            requestHash: state === 'retained' ? data.requestHash : 'different',
            responseBody: stored,
            ...completion,
          };
        });
        throw Object.assign(new Error('duplicate key'), { code: 'P2002' });
      },
    );
  }
  const tx = { idempotencyKey, $queryRaw: jest.fn() };
  const order = jest.fn().mockImplementation(async (args: Prisma.OrderFindUniqueArgs) => {
    if (missing) return null;
    if (args.include) return completed;
    const target = { id: orderId, ...parties };
    if (!args.select?.review) return target;
    return {
      ...target,
      review: {
        ...review,
        ...parties,
        orderId,
        submittedBy: userId,
        qualityRating: null,
        comment: null,
      },
    };
  });
  const offer = jest.fn().mockResolvedValue(missing ? null : offerRow);
  const prices = jest.fn().mockResolvedValue([offerRow]);
  const request = jest
    .fn()
    .mockResolvedValue(missing ? null : { id: returnId, ...parties, orderId });
  const recorded = jest.fn().mockResolvedValue(row);
  const transaction = jest.fn();
  const signal = jest.fn();
  const prisma = {
    transaction,
    client: {
      idempotencyKey,
      $transaction: (fn: (client: typeof tx) => Promise<unknown>) => fn(tx),
      order: { findUnique: order },
      offer: { findUnique: offer },
      offerPriceHistory: { findMany: prices },
      returnRequest: {
        findUnique: (args: Prisma.ReturnRequestFindUniqueArgs) =>
          args.include ? recorded(args) : request(args),
      },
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
  const catalogue = new OfferController(
    new CatalogueService(prisma, {} as never, { isEligible: async () => false }),
    store,
    env,
  );
  const filing = new OrderReturnsController(returns, store, env);
  const decisions = new ReturnController(returns, store, env);
  const http = {
    switchToHttp: () => ({ getRequest: () => ({ headers }) }),
  } as unknown as ExecutionContext;
  const commands = {
    confirm: () => sales.confirm(orderId, key),
    review: () => sales.review(orderId, { rating: review.rating }, key, headers),
    update: () => catalogue.update(offerId, edit, key),
    request: () => filing.request(orderId, creation, key),
    authorize: () => decisions.decide(returnId, { decision: 'AUTHORIZE' }, key),
    reject: () => decisions.decide(returnId, { decision: 'REJECT' }, key),
    cancel: () => decisions.cancel(returnId, { expectedStatus: 'REQUESTED' }, key),
    reconcile: () => decisions.reconcileDispatch(returnId, key),
  };

  function submit(organizationId: string, role?: string): Promise<unknown> {
    return runWithContext(context(organizationId, role), () =>
      firstValueFrom(
        new ReturnReceiptInterceptor().intercept(http, {
          handle: () => from((commands[command] as () => Promise<unknown>)()),
        }),
      ),
    );
  }
  const target = command === 'update' ? offer : !row || command === 'request' ? order : request;
  return {
    submit,
    binding,
    stored,
    keyAccess,
    idempotencyKey,
    transaction,
    signal,
    order,
    offer,
    prices,
    request,
    recorded,
    target,
    row,
    key,
  };
}

it.each(['v1', 'v2'])(
  'replays a retained %s seller edit only while authorized, without rewriting the receipt',
  async (version) => {
    const h = setup('fresh', 'update');
    const edited = { ...offerRow, version: 2, updatedAt: new Date('2026-01-02T00:00:00Z') };
    const receipt = { ...toOfferView(edited), revision: edited.updatedAt.toISOString() };
    const current = {
      ...edited,
      version: 3,
      updatedAt: new Date('2026-01-03T00:00:00Z'),
      unitPriceMinor: 9007199254740993n,
    };
    h.offer.mockResolvedValue(current);
    h.prices.mockResolvedValue([
      { ...offerRow, unitPriceMinor: 99n },
      { ...edited, changedBy: userId },
    ]);

    // Keep a single persisted row independent of the current writer and retry inputs.
    const caller = { authType: 'USER', userId, service: null };
    const requestHash = hashRequestBody({ caller, body: { id: offerId, body: edit } });
    const resultId = hashRequestBody({ caller, body: { dto: edit, receipt } });
    const scope = {
      organizationId: seller,
      endpoint: 'PATCH /v1/offers/:id',
      key: h.key,
      resultId,
    };
    const digest = hashRequestBody(
      version === 'v1' ? scope : { ...scope, requestHash, status: 200 },
    );
    const retained = Object.freeze({
      state: 'COMPLETED',
      expiresAt: new Date('2100-01-01T00:00:00Z'),
      requestHash,
      claimToken: ['result', version, resultId, digest].join(':'),
      responseStatus: 200,
      responseBody: Object.freeze({ ...receipt, privateNote: 'SENTINEL', resultId: 'untrusted' }),
    });
    h.idempotencyKey.create.mockRejectedValue(
      Object.assign(new Error('duplicate key'), { code: 'P2002' }),
    );
    h.idempotencyKey.findUnique.mockResolvedValue(retained);

    await expect(h.submit(seller)).resolves.toStrictEqual(receipt);
    await expect(h.submit(seller)).resolves.toStrictEqual(receipt);
    expect(h.prices).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { organizationId: seller, offerId, version: { in: [1, 2] } },
      }),
    );

    h.idempotencyKey.findUnique.mockResolvedValueOnce({
      ...retained,
      responseBody: { ...receipt, unitPriceMinor: current.unitPriceMinor.toString() },
    });
    await expect(h.submit(seller)).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    // Access can be revoked between the preflight and the replay projection.
    h.offer.mockResolvedValueOnce(current).mockResolvedValueOnce(null);
    await expect(h.submit(seller)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(h.prices).toHaveBeenCalledTimes(2);
    expect(h.transaction).not.toHaveBeenCalled();
    expect(h.signal).not.toHaveBeenCalled();
  },
);

it('refuses review issuance without a bearer before looking up an existing key', async () => {
  const h = setup('retained', 'review', 'visible', {});
  await expect(h.submit(buyer)).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
  for (const effect of [
    ...h.keyAccess,
    h.order,
    h.idempotencyKey.create,
    h.idempotencyKey.findUnique,
    h.transaction,
  ]) {
    expect(effect).not.toHaveBeenCalled();
  }
});

describe.each(cases)('$command target authorization', ({ command, party }) => {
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
        const h = setup(state, command, target === 'missing' ? 'missing' : 'visible');
        await expect(h.submit(actor, role)).rejects.toMatchObject({ code });
        const scope = [{ organizationId: actor }, { supplierOrganizationId: actor }];
        const select = { id: true, organizationId: true, supplierOrganizationId: true };
        if (command === 'update') {
          expect(h.offer).toHaveBeenCalledWith({
            where: { id: offerId, organizationId: actor },
            select: offerAccessSelect,
          });
        } else if (command === 'request' || command === 'confirm' || command === 'review') {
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
          h.recorded,
          h.transaction,
          h.signal,
        ]) {
          expect(effect).not.toHaveBeenCalled();
        }
      },
    );
  });

  it('preserves conflicts for an authorized caller', async () => {
    const h = setup('conflicting', command);
    await expect(h.submit(party)).rejects.toMatchObject({
      code: 'IDEMPOTENCY_KEY_REUSED',
    });
    expect(h.idempotencyKey.findUnique).toHaveBeenCalledTimes(1);
    expect(h.transaction).not.toHaveBeenCalled();
    expect(h.signal).not.toHaveBeenCalled();
  });

  it('rechecks access before disclosing a retained response', async () => {
    const h = setup('retained', command);
    // The controller adds a correlation proof only to the revalidated HTTP response.
    const proofFor = (fields: readonly unknown[]): string =>
      createHmac('sha256', h.key).update(JSON.stringify(fields)).digest('hex');
    const expected: typeof h.stored & {
      commandProof?: string;
      receiptProof?: string;
      returnProof?: string;
    } = { ...h.stored };
    if (command === 'confirm') {
      expected.commandProof = proofFor([
        'POST /v1/orders/:id/confirm',
        seller,
        'USER',
        userId,
        null,
        orderId,
        buyer,
        seller,
        confirmed.status,
      ]);
    }
    if (command === 'review') {
      expected.receiptProof = createHmac('sha256', bearer)
        .update(
          JSON.stringify([
            'rasta:order-review:v2',
            subject,
            buyer,
            orderId,
            h.key,
            review.id,
            review.rating,
            null,
            null,
          ]),
        )
        .digest('base64url');
    }
    if (h.binding) {
      expected.receiptProof = receiptProof(bearer, h.binding);
    }
    if (command === 'request') {
      expected.returnProof = proofFor([
        'POST /v1/orders/:id/returns',
        buyer,
        'USER',
        userId,
        null,
        orderId,
        returnId,
        seller,
        creation.reason,
        [[line.orderLineId, line.quantity]],
      ]);
    }
    if (command === 'authorize' || command === 'reject' || command === 'cancel') {
      expected.returnProof = proofFor([
        command === 'cancel'
          ? 'POST /v1/returns/:id/cancellation'
          : 'POST /v1/returns/:id/decisions',
        party,
        'USER',
        userId,
        null,
        returnId,
        command.toUpperCase(),
        'REQUESTED',
        h.row!.status,
        orderId,
        buyer,
        seller,
      ]);
    }
    await expect(h.submit(party)).resolves.toEqual(expected);
    expect(h.idempotencyKey.findUnique).toHaveBeenCalledTimes(1);
    expect(h.target).toHaveBeenCalledTimes(2);
    expect(
      h.order.mock.calls.length + h.offer.mock.calls.length + h.request.mock.calls.length,
    ).toBe(2);
    if (command === 'confirm' || command === 'review') {
      expect(h.order).toHaveBeenLastCalledWith(
        expect.objectContaining({
          where: { id: orderId, organizationId: buyer },
        }),
      );
    }
    if (h.row) {
      const action = command === 'reconcile' ? 'dispatch-reconciliation' : command;
      const proof = {
        organizationId: buyer,
        returnRequestId: returnId,
        commandKeyHash:
          command === 'request'
            ? h.row.commandKeyHash
            : commandKeyHash(`POST /v1/returns/:id/${action}`, returnId, h.key),
      };
      const evidence =
        command === 'reconcile'
          ? { releases: { some: { ...proof, releasedBy: userId } } }
          : {
              history: {
                some: { ...proof, actorId: userId, toStatus: h.row.status, version: h.row.version },
              },
            };
      expect(h.recorded).toHaveBeenCalledTimes(1);
      expect(h.recorded).toHaveBeenCalledWith({
        where: { id: returnId, ...parties, orderId, ...evidence },
        include: { lines: { where: { organizationId: buyer }, orderBy: { id: 'asc' } } },
      });
    }
    expect(h.transaction).not.toHaveBeenCalled();
    expect(h.signal).not.toHaveBeenCalled();
  });

  it('withholds the receipt when access is revoked after key lookup', async () => {
    const h = setup('retained', command, 'revoked');
    await expect(h.submit(party)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(h.idempotencyKey.findUnique).toHaveBeenCalledTimes(1);
    expect(h.target).toHaveBeenCalledTimes(2);
    if (command === 'request') {
      const scopedParent = {
        where: { id: orderId, OR: [{ organizationId: buyer }, { supplierOrganizationId: buyer }] },
        select: { id: true, organizationId: true, supplierOrganizationId: true },
      };
      expect(h.order).toHaveBeenNthCalledWith(1, scopedParent);
      expect(h.order).toHaveBeenNthCalledWith(2, scopedParent);
    }
    expect(h.recorded).not.toHaveBeenCalled();
    expect(h.transaction).not.toHaveBeenCalled();
    expect(h.signal).not.toHaveBeenCalled();
  });
});

it('withholds the return if its recorded request is missing despite a visible parent', async () => {
  const h = setup('retained', 'request');
  h.recorded.mockResolvedValueOnce(null);
  await expect(h.submit(buyer)).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
  expect(h.idempotencyKey.findUnique).toHaveBeenCalledTimes(1);
  expect(h.order).toHaveBeenCalledTimes(2);
  expect(h.recorded).toHaveBeenCalledTimes(1);
  expect(h.transaction).not.toHaveBeenCalled();
  expect(h.signal).not.toHaveBeenCalled();
});

it('preserves explicit platform authority to edit an offer across tenants', async () => {
  const h = setup('conflicting', 'update');
  await expect(h.submit(outsider, 'SYSTEM_ADMIN')).rejects.toMatchObject({
    code: 'IDEMPOTENCY_KEY_REUSED',
  });
  expect(h.offer).toHaveBeenCalledWith({
    where: { id: offerId },
    select: offerAccessSelect,
  });
});
