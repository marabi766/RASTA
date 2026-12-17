import { createHmac } from 'node:crypto';
import { ORDER_PLACEMENT, RETURN_WRITE } from '@rasta/contracts';
import type { ExecutionContext } from '@nestjs/common';
import { createSystemContext, runWithContext } from '@rasta/nest-common';
import { firstValueFrom, from } from 'rxjs';
import {
  base,
  key,
  proofs,
  refreshedProofs,
} from '../../../../packages/contracts/testing/return-receipt.json';
import * as placement from '../../../../packages/contracts/testing/order-placement.json';
import { OrderController } from '../order/order.controller';
import type { OrderService } from '../order/order.service';
import type { OrderSagaClient } from '../temporal/saga.client';
import type { MarketplaceEnv } from '../config/env';
import type { PrismaService } from '../prisma/prisma.service';
import { OrderReturnsController, ReturnController } from '../returns/return.controller';
import type { ReturnService } from '../returns/return.service';
import { IdempotencyStore } from './idempotency';
import { ReturnReceiptInterceptor } from './return-receipt';

type Operation = keyof typeof proofs;
const statuses = {
  REQUEST: 'REQUESTED',
  CANCEL: 'CANCELLED',
  AUTHORIZE: 'AUTHORIZED',
  REJECT: 'REJECTED',
};
const env = { RASTA_PROVINCE_PROFILE: JSON.stringify({ provinceId: 'test', modules: ['parts'] }) };
const actor = 'test-buyer';
function controllerProof(op: Operation): string {
  const request = op === 'REQUEST';
  const cancel = op === 'CANCEL';
  const endpoint = request
    ? RETURN_WRITE.request
    : cancel
      ? RETURN_WRITE.cancel
      : RETURN_WRITE.decision;
  const organizationId = request || cancel ? base.buyerOrganizationId : base.supplierOrganizationId;
  const fields = request
    ? [
        base.orderId,
        base.id,
        base.supplierOrganizationId,
        base.reason,
        base.lines.map(({ orderLineId, quantity }) => [orderLineId, quantity]),
      ]
    : [
        base.id,
        op,
        'REQUESTED',
        statuses[op],
        base.orderId,
        base.buyerOrganizationId,
        base.supplierOrganizationId,
      ];
  return createHmac('sha256', key)
    .update(JSON.stringify([endpoint, organizationId, 'USER', actor, null, ...fields]))
    .digest('hex');
}
const directPlacementProof = createHmac('sha256', placement.key)
  .update(JSON.stringify([ORDER_PLACEMENT, placement.view.buyerOrganizationId, placement.view.id]))
  .digest('hex');
const operations = Object.keys(proofs) as Operation[];
type Row = Record<string, unknown>;

// Exercise the controllers, claim, transactional completion, replay and HTTP projection together.
// Simulate persistence, domain operations, replay permissions and saga dispatch.
function harness(op: Operation | 'PLACE', changes: Row = {}) {
  const org =
    op === 'PLACE'
      ? placement.view.buyerOrganizationId
      : op === 'REQUEST' || op === 'CANCEL'
        ? base.buyerOrganizationId
        : base.supplierOrganizationId;
  let row: Row | undefined;
  const idempotencyKey = {
    create: jest.fn(async ({ data }: { data: Row }) => {
      if (row) throw Object.assign(new Error('duplicate'), { code: 'P2002' });
      row = data;
    }),
    findUnique: jest.fn(async () => row),
    updateMany: jest.fn(async ({ data }: { data: Row }) => {
      row = { ...row, ...data };
      return { count: 1 };
    }),
    deleteMany: jest.fn(async () => ({ count: 1 })),
  };
  const tx = { idempotencyKey, $queryRaw: jest.fn().mockResolvedValue([]) };
  const prisma = {
    client: {
      idempotencyKey,
      $transaction: (fn: (client: typeof tx) => Promise<unknown>) => fn(tx),
    },
  } as unknown as PrismaService;
  const store = new IdempotencyStore(prisma, {
    MARKETPLACE_IDEMPOTENCY_TTL_HOURS: 24,
    MARKETPLACE_IDEMPOTENCY_CLAIM_LEASE_SECONDS: 60,
  } as MarketplaceEnv);
  const guard = jest.fn().mockResolvedValue(undefined);
  const decidedAt = '2026-01-02T00:00:00.000Z';
  const view =
    op === 'PLACE'
      ? { ...placement.view, ...changes }
      : {
          ...base,
          status: statuses[op],
          version: op === 'REQUEST' ? 1 : 2,
          requestedAt: '2026-01-01T00:00:00.000Z',
          requestedBy: actor,
          authorizedAt: op === 'AUTHORIZE' ? decidedAt : null,
          authorizedBy: op === 'AUTHORIZE' ? actor : null,
          rejectedAt: op === 'REJECT' ? decidedAt : null,
          rejectedBy: op === 'REJECT' ? actor : null,
          cancelledAt: op === 'CANCEL' ? decidedAt : null,
          cancelledBy: op === 'CANCEL' ? actor : null,
          returnShipmentId: null,
          inTransitAt: null,
          receivedAt: null,
          inspectedAt: null,
          inspectionReportDocumentId: null,
          resolvedAt: null,
          dispatchReservedAt: null,
          cancelledFrom: op === 'CANCEL' ? 'REQUESTED' : null,
          ...changes,
        };
  const work = jest.fn(async (...args: unknown[]) => {
    const record = args.at(-1) as (client: typeof tx, response: Row) => Promise<void>;
    await record(tx, view);
    return view;
  });
  const preflight = jest.fn().mockResolvedValue(undefined);
  const service = {
    assertRequestAllowed: preflight,
    request: work,
    cancel: work,
    authorize: work,
    reject: work,
    assertRequestReplayVisible: guard,
    assertReplayVisible: (id: string, command: string, retry?: unknown) =>
      retry ? guard(id, command, retry) : preflight(id, command),
  } as unknown as ReturnService;
  if (op === 'PLACE') guard.mockImplementation(async (_key: string, stored: Row) => stored);
  const body = {
    reason: base.reason,
    lines: base.lines.map(({ orderLineId, quantity }) => ({ orderLineId, quantity })),
  };
  const controller = new ReturnController(service, store, env);
  const orderController = new OrderController(
    { place: work, replayPlacement: guard } as unknown as OrderService,
    { start: jest.fn().mockResolvedValue(undefined) } as unknown as OrderSagaClient,
    store,
    env,
  );
  const call = () =>
    op === 'PLACE'
      ? orderController.place(placement.body, placement.key)
      : op === 'REQUEST'
        ? new OrderReturnsController(service, store, env).request(base.orderId, body, key)
        : op === 'CANCEL'
          ? controller.cancel(base.id, { expectedStatus: 'REQUESTED' }, key)
          : controller.decide(base.id, { decision: op }, key);
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const bearer =
    encode({ alg: 'none' }) +
    '.' +
    encode({
      org_id: org,
      org_ids: [org],
      org_roles: [org + (op === 'PLACE' ? ':PROCUREMENT_USER' : ':OPERATOR')],
    }) +
    '.signature';
  const refreshed = bearer.replace(/signature$/, 'refreshed');
  const invoke = (
    token = bearer,
    project: (value: object) => object = (value) => value,
    userId = actor,
    organizationId = org,
  ) =>
    runWithContext(
      createSystemContext({ correlationId: 'unit', organizationId, authType: 'USER', userId }),
      async () => {
        const context = {
          switchToHttp: () => ({
            getRequest: () => ({ headers: { authorization: 'Bearer ' + token } }),
          }),
        } as unknown as ExecutionContext;
        return firstValueFrom(
          new ReturnReceiptInterceptor().intercept(context, {
            handle: () => from(call().then(project)),
          }),
        );
      },
    );
  return { invoke, refreshed, guard, preflight, work, view, stored: () => row!, idempotencyKey };
}

// Model the parts controller's spread. Its own proof is opaque to the core signer.
const returnProof = 'a'.repeat(64);
const decorate = (value: object): object => ({ ...value, returnProof });
const placementProof = 'b'.repeat(64);
const copyPlacement = (value: object): object => ({ ...value, placementProof });

it.each(operations)(
  'preserves both proofs for %s on creation and authorized replay',
  async (op) => {
    const { invoke, refreshed, guard, work, view, stored } = harness(op);
    const expected = { ...view, returnProof, receiptProof: proofs[op] };
    await expect(invoke(undefined, decorate)).resolves.toStrictEqual(expected);
    await expect(invoke(undefined, decorate)).resolves.toStrictEqual(expected);
    await expect(invoke(refreshed, decorate)).resolves.toStrictEqual({
      ...expected,
      receiptProof: refreshedProofs[op],
    });
    expect(stored().responseBody).toEqual({
      ...view,
      binding: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    await expect(invoke(refreshed, decorate, 'other-actor')).rejects.toMatchObject({
      code: 'IDEMPOTENCY_KEY_REUSED',
    });
    await expect(invoke(refreshed, decorate, undefined, 'ORG-DEH-0003')).rejects.toThrow();
    guard.mockRejectedValueOnce(new Error('access revoked'));
    await expect(invoke(refreshed, decorate)).rejects.toThrow('access revoked');
    expect(work).toHaveBeenCalledTimes(1);
  },
);

it.each(operations)('checks current %s access before claiming even a retained key', async (op) => {
  const { invoke, preflight, idempotencyKey, work, guard } = harness(op);
  await invoke();
  preflight.mockRejectedValueOnce(new Error('access revoked'));
  await expect(invoke()).rejects.toThrow('access revoked');
  expect(idempotencyKey.create).toHaveBeenCalledTimes(1);
  expect(idempotencyKey.findUnique).not.toHaveBeenCalled();
  expect(work).toHaveBeenCalledTimes(1);
  expect(guard).not.toHaveBeenCalled();
});

it.each(operations)('filters retired fields from a visibility-only %s replay', async (op) => {
  const { invoke, refreshed, view, stored, work } = harness(op, {
    version: 1,
    requestedAt: '2026-01-01T00:00:00.000Z',
    dispatchReservedAt: null,
  });
  await invoke();
  const recorded = {
    ...(stored().responseBody as Row),
    retiredPrivateNote: 'synthetic',
    returnProof: 'stale',
    receiptProof: 'stale',
  };
  stored().responseBody = { ...recorded };
  await expect(invoke(refreshed)).resolves.toStrictEqual({
    ...view,
    returnProof: controllerProof(op),
    receiptProof: refreshedProofs[op],
  });
  expect(stored().responseBody).toStrictEqual(recorded);
  expect(work).toHaveBeenCalledTimes(1);
});

it.each(operations)(
  'signs only the reauthorized %s replay against the stored digest',
  async (op) => {
    const { invoke, refreshed, guard, view, stored, work } = harness(op);
    await invoke();
    const recorded = {
      ...(stored().responseBody as Row),
      requestedBy: 'synthetic-former-user',
      retiredPrivateNote: 'synthetic',
    };
    const changed = {
      ...view,
      lines: base.lines.map((line) => ({ ...line, productId: 'different-product' })),
    };
    // projectReplay returns the parsed object passed to the service, which authorizes by throwing.
    const authorizeAs = (projection: Row): void => {
      guard.mockImplementationOnce(async (...args: unknown[]) => {
        const input = args.at(-1) as Row;
        Object.assign(op === 'REQUEST' ? input : (input.receipt as Row), projection);
      });
    };
    stored().responseBody = view;
    guard.mockRejectedValueOnce(new Error('access revoked'));
    await expect(invoke(refreshed, decorate)).rejects.toThrow('access revoked');
    authorizeAs({ ...view });
    await expect(invoke(refreshed, decorate)).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    stored().responseBody = recorded;
    authorizeAs(changed);
    await expect(invoke(refreshed, decorate)).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    for (const invalid of [
      { ...recorded, binding: '0'.repeat(64) },
      { ...recorded, ...changed },
    ]) {
      stored().responseBody = invalid;
      authorizeAs({ ...view });
      await expect(invoke(refreshed, decorate)).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    }
    stored().responseBody = recorded;
    authorizeAs({ ...view });
    await expect(invoke(undefined, decorate)).resolves.toStrictEqual({
      ...view,
      returnProof,
      receiptProof: proofs[op],
    });
    authorizeAs({ ...view, retiredPrivateNote: 'synthetic' });
    await expect(invoke(refreshed, decorate)).resolves.toStrictEqual({
      ...view,
      returnProof,
      receiptProof: refreshedProofs[op],
    });
    expect(work).toHaveBeenCalledTimes(1);
  },
);

it('refuses to sign a changed controller copy', async () => {
  const { invoke } = harness('AUTHORIZE');
  await expect(
    invoke(undefined, (value) => ({
      ...decorate(value),
      reason: 'علت متفاوت برای مرجوعی',
    })),
  ).rejects.toThrow('Invalid write completion');
});

it.each(['AUTHORIZE', 'PLACE'] as const)(
  'rejects an unused %s completion from a previous request even on an authorized retry',
  async (op) => {
    const { invoke } = harness(op);
    let captured: object = {};
    await expect(
      invoke(undefined, (value) => {
        captured = op === 'PLACE' ? copyPlacement(value) : decorate(value);
        throw new Error('interrupted');
      }),
    ).rejects.toThrow('interrupted');
    await expect(invoke(undefined, () => captured)).rejects.toThrow('Invalid write completion');
  },
);

it.each(operations)(
  'binds %s once and rechecks access before signing a genuine replay',
  async (op) => {
    const { invoke, guard, work, view, stored, idempotencyKey } = harness(op);
    const receipt = { ...view, returnProof: controllerProof(op), receiptProof: proofs[op] };
    await expect(invoke()).resolves.toEqual(receipt);
    expect(stored().responseBody).toEqual({
      ...view,
      binding: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    await expect(invoke()).resolves.toEqual(receipt);
    await expect(invoke('refreshed')).resolves.toMatchObject({
      receiptProof: expect.not.stringMatching(proofs[op]),
    });
    guard.mockRejectedValueOnce(new Error('access revoked'));
    await expect(invoke()).rejects.toThrow('access revoked');
    expect(guard).toHaveBeenCalledTimes(3);
    expect(work).toHaveBeenCalledTimes(1);
    expect(idempotencyKey.updateMany).toHaveBeenCalledTimes(1);
    expect(idempotencyKey.findUnique).toHaveBeenCalledWith({
      where: {
        organizationId_endpoint_key: expect.objectContaining({
          key,
          organizationId:
            op === 'REQUEST' || op === 'CANCEL'
              ? base.buyerOrganizationId
              : base.supplierOrganizationId,
        }),
      },
    });
  },
);
it.each([...operations, 'PLACE'] as const)(
  'refuses missing or crossed stored evidence for %s without repeating work',
  async (op) => {
    const { invoke, work, view, stored } = harness(op);
    await invoke();
    const original = stored().responseBody as Row;
    for (const body of [
      view,
      { ...original, binding: 'wrong' },
      { ...original, id: base.id.slice(0, -1) + 'F' },
      { ...original, status: 'FOREIGN' },
    ]) {
      stored().responseBody = body;
      await expect(invoke()).rejects.toThrow();
    }
    stored().responseBody = original;
    stored().responseStatus = null;
    await expect(invoke()).rejects.toThrow();
    stored().responseStatus = 202;
    await expect(invoke()).rejects.toThrow();
    expect(work).toHaveBeenCalledTimes(1);
  },
);
it.each([
  { reason: base.reason + '\u202e' },
  { id: base.orderId },
  { buyerOrganizationId: 'invalid' },
])('does not certify malformed return fields', async (changes) => {
  const { invoke, idempotencyKey } = harness('AUTHORIZE', changes);
  await expect(invoke()).rejects.toThrow();
  expect(idempotencyKey.updateMany).not.toHaveBeenCalled();
});
it.each(['REQUEST', 'CANCEL'] as const)(
  'rejects a foreign REJECTED result before completing %s',
  async (op) => {
    const { invoke, idempotencyKey } = harness(op, {
      id: base.id.slice(0, -1) + 'F',
      status: 'REJECTED',
    });
    await expect(invoke()).rejects.toThrow();
    expect(idempotencyKey.updateMany).not.toHaveBeenCalled();
  },
);

it('signs the direct placement and refuses replay under a different organization', async () => {
  const { invoke, work } = harness('PLACE');
  await expect(invoke()).resolves.toStrictEqual({
    ...placement.view,
    placementProof: directPlacementProof,
    receiptProof: placement.proof,
  });
  await expect(invoke(undefined, copyPlacement, undefined, 'ORG-OTHER')).rejects.toThrow();
  expect(work).toHaveBeenCalledTimes(1);
});

it('signs the copied placement on first delivery and authorized replay without storing either proof', async () => {
  const { invoke, refreshed, work, view, stored, guard, idempotencyKey } = harness('PLACE');
  const expected = { ...view, placementProof, receiptProof: placement.proof };
  await expect(invoke(undefined, copyPlacement)).resolves.toStrictEqual(expected);
  expect(stored().responseBody).toEqual({
    ...view,
    binding: expect.stringMatching(/^[a-f0-9]{64}$/),
  });
  await expect(invoke(undefined, copyPlacement)).resolves.toStrictEqual(expected);
  await expect(invoke(refreshed, copyPlacement)).resolves.toStrictEqual({
    ...expected,
    receiptProof: placement.refreshedProof,
  });
  await expect(invoke(refreshed, copyPlacement, 'other-actor')).rejects.toMatchObject({
    code: 'IDEMPOTENCY_KEY_REUSED',
  });
  guard.mockRejectedValueOnce(new Error('access revoked'));
  await expect(invoke(refreshed, copyPlacement)).rejects.toThrow('access revoked');
  expect(guard).toHaveBeenCalledWith(placement.key, view);
  expect(guard).toHaveBeenCalledTimes(3);
  expect(work).toHaveBeenCalledTimes(1);
  expect(idempotencyKey.updateMany).toHaveBeenCalledTimes(1);
});

it('checks the stored and reauthorized placement against the same receipt binding', async () => {
  const { invoke, work, view, stored, guard } = harness('PLACE');
  const expected = await invoke();
  guard.mockResolvedValueOnce({ ...view });
  await expect(invoke()).resolves.toStrictEqual(expected);
  const repriced = { ...view, totalAmountMinor: '1' };
  guard.mockResolvedValueOnce(repriced);
  await expect(invoke()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
  stored().responseBody = { ...(stored().responseBody as Row), ...repriced };
  guard.mockResolvedValueOnce(view);
  await expect(invoke()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
  expect(work).toHaveBeenCalledTimes(1);
});

it('refuses repriced copies and recovers the original placement on same-key retry', async () => {
  const { invoke, work } = harness('PLACE');
  const totalAmountMinor = '27021597764222982';
  await expect(
    invoke(undefined, (value) => ({
      ...copyPlacement(value),
      totalAmountMinor,
      lines: [
        {
          ...placement.view.lines[0],
          unitPriceMinor: '9007199254740994',
          lineTotalMinor: totalAmountMinor,
        },
      ],
    })),
  ).rejects.toThrow('Invalid write completion');
  await expect(invoke()).resolves.toStrictEqual({
    ...placement.view,
    placementProof: directPlacementProof,
    receiptProof: placement.proof,
  });
  expect(work).toHaveBeenCalledTimes(1);
});

it('does not allow return metadata on a placement copy', async () => {
  const { invoke } = harness('PLACE');
  await expect(invoke(undefined, decorate)).rejects.toThrow('Invalid write completion');
});

it.each([
  { buyerOrganizationId: 'ORG-OTHER' },
  { lines: [{ ...placement.view.lines[0], offerVersion: 5 }] },
  { lines: [{ ...placement.view.lines[0], quantity: 1 }] },
  { lines: [...placement.view.lines, ...placement.view.lines] },
])('refuses a placement for a different tenant or request before completion', async (changes) => {
  const { invoke, idempotencyKey } = harness('PLACE', changes);
  await expect(invoke()).rejects.toThrow('Invalid write result');
  expect(idempotencyKey.updateMany).not.toHaveBeenCalled();
});
