import { runWithContext, type RequestContext } from '@rasta/nest-common';
import type { MarketplaceEnv } from '../config/env';
import type { EventPublisher } from '../events/publisher';
import type { PrismaService } from '../prisma/prisma.service';
import type { IdempotencyStore } from '../shared/idempotency';
import { DISPATCH_SOURCE_CALLER, ReturnDispatchSourceService } from './dispatch-source';
import { ReturnController } from './return.controller';
import type { ReturnRepository } from './return.repository';
import { ReturnService } from './return.service';

const id = 'return';
const key = 'key-abcdefgh';
const buyer = 'buyer';
const supplier = 'supplier';
const now = new Date('2026-01-01T00:00:00Z');
const authorized = { expectedStatus: 'AUTHORIZED' } as const;
const parts = JSON.stringify({ provinceId: 'test', modules: ['parts'] });
const selected = JSON.stringify({
  provinceId: 'test',
  modules: ['parts', 'inventory', 'return-shipments'],
});
const inventory = {
  authType: 'SERVICE',
  callerService: DISPATCH_SOURCE_CALLER,
  organizationId: supplier,
} as const;

function as<T>(overrides: Partial<RequestContext>, work: () => T): T {
  return runWithContext(
    {
      requestId: 'request',
      correlationId: 'correlation',
      startedAt: 0,
      authType: 'USER',
      organizationId: buyer,
      organizationIds: [overrides.organizationId ?? buyer],
      userId: 'actor',
      roles: ['ORGANIZATION_ADMIN'],
      ...overrides,
    },
    work,
  );
}

function fixture(profile: string | undefined, status = 'AUTHORIZED', reserved = false) {
  const row = {
    id,
    orderId: 'order',
    organizationId: buyer,
    supplierOrganizationId: supplier,
    status,
    requestedAt: now,
    updatedAt: now,
    lines: [],
    dispatchReservedAt: reserved ? now : null,
    dispatchReservationId: reserved ? 'reservation' : null,
    dispatchReservedBy: reserved ? DISPATCH_SOURCE_CALLER : null,
    dispatchReservedCorrelationId: reserved ? 'correlation' : null,
  };
  const transaction = jest.fn(async (work: (tx: object) => Promise<unknown>) => work({}));
  const prisma = { transaction } as unknown as PrismaService;
  const repo = {
    findWithLines: jest.fn().mockResolvedValue(row),
    findReturnParties: jest.fn().mockResolvedValue(row),
    lockRequest: jest.fn().mockResolvedValue(row),
    reserveDispatch: jest.fn().mockResolvedValue(true),
    releaseDispatch: jest.fn().mockResolvedValue(true),
    advance: jest.fn().mockResolvedValue(true),
    insertHistory: jest.fn(),
  };
  const repository = repo as unknown as ReturnRepository;
  const env = {
    RASTA_PROVINCE_PROFILE: profile,
    MARKETPLACE_RETURN_PARTIAL_DISPATCH_ALLOWED: false,
  } as MarketplaceEnv;
  const goods = { shipmentOf: jest.fn(), withdraw: jest.fn() };
  const enqueue = jest.fn();
  const returns = new ReturnService(
    prisma,
    repository,
    { enqueue } as unknown as EventPublisher,
    env,
    goods,
  );
  const source = new ReturnDispatchSourceService(prisma, repository, env);
  return { returns, source, repo, row, goods, transaction, enqueue };
}

describe('return dispatch deployment selection', () => {
  it.each([undefined, '{', parts])(
    'blocks source reads, reservations and reconciliation including replay for %p',
    async (profile) => {
      const { returns, source, repo, goods, transaction, enqueue } = fixture(
        profile,
        'AUTHORIZED',
        true,
      );
      const execute = jest.fn();
      const controller = new ReturnController(returns, { execute } as unknown as IdempotencyStore, {
        RASTA_PROVINCE_PROFILE: profile,
      });
      await as(inventory, async () => {
        await expect(source.read(id)).rejects.toMatchObject({ code: 'FORBIDDEN' });
        await expect(source.reserve(id)).rejects.toMatchObject({ code: 'FORBIDDEN' });
      });
      await as({}, async () => {
        await expect(controller.reconcileDispatch(id, key)).rejects.toMatchObject({
          code: 'FORBIDDEN',
        });
        await expect(returns.reconcileDispatch(id, key)).rejects.toMatchObject({
          code: 'FORBIDDEN',
        });
        await expect(returns.assertReplayVisible(id, 'reconcile')).rejects.toMatchObject({
          code: 'FORBIDDEN',
        });
      });
      for (const operation of [execute, transaction, repo.findWithLines, goods.withdraw, enqueue]) {
        expect(operation).not.toHaveBeenCalled();
      }
    },
  );

  it.each([true, false])(
    'keeps historical authorized goods unresolved without contacting inventory (reserved=%p)',
    async (reserved) => {
      const { returns, repo, goods, enqueue } = fixture(parts, 'AUTHORIZED', reserved);
      await expect(as({}, () => returns.cancel(id, authorized, key))).rejects.toMatchObject(
        reserved ? { details: [{ code: 'RETURN_DISPATCH_RESERVED' }] } : { code: 'FORBIDDEN' },
      );
      expect(goods.shipmentOf).not.toHaveBeenCalled();
      expect(repo.advance).not.toHaveBeenCalled();
      expect(enqueue).not.toHaveBeenCalled();
    },
  );

  it('still cancels a requested return with audit and outbox, then rechecks the buyer on replay', async () => {
    const { returns, repo, row, goods, enqueue } = fixture(parts, 'REQUESTED');
    repo.findWithLines.mockResolvedValue({ ...row, status: 'CANCELLED' });
    await as({}, async () => {
      await expect(returns.cancel(id, { expectedStatus: 'REQUESTED' }, key)).resolves.toMatchObject(
        { status: 'CANCELLED' },
      );
      await returns.assertReplayVisible(id, 'cancel');
    });
    await expect(
      as({ organizationId: 'other' }, () => returns.assertReplayVisible(id, 'cancel')),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(repo.insertHistory).toHaveBeenCalledTimes(1);
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(goods.shipmentOf).not.toHaveBeenCalled();
  });

  it('requires the inventory caller and supplier scope and reuses the same reservation on retry', async () => {
    const { source, repo, row } = fixture(selected);
    await expect(as({}, () => source.reserve(id))).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await as({ ...inventory, organizationId: buyer }, async () => {
      await expect(source.read(id)).rejects.toMatchObject({ code: 'NOT_FOUND' });
      await expect(source.reserve(id)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    });
    repo.reserveDispatch.mockImplementation(
      (_tx, _locked, reservation: { reservationId: string; at: Date }) => {
        row.dispatchReservedAt = reservation.at;
        row.dispatchReservationId = reservation.reservationId;
        return true;
      },
    );
    await as(inventory, async () => {
      await expect(source.read(id)).resolves.toMatchObject({ dispatchReservationId: null });
      const first = await source.reserve(id);
      expect(first.dispatchReservationId).toBeTruthy();
      await expect(source.reserve(id)).resolves.toEqual(first);
    });
    expect(repo.reserveDispatch).toHaveBeenCalledTimes(1);
  });

  it('asks only for the buyer and only cancels authorized goods on confirmed absence', async () => {
    const { returns, repo, goods, row } = fixture(selected);
    await expect(
      as({ organizationId: supplier }, () => returns.cancel(id, authorized, key)),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(goods.shipmentOf).not.toHaveBeenCalled();
    goods.shipmentOf.mockResolvedValueOnce({ id: 'shipment' }).mockResolvedValueOnce(null);
    await as({}, async () => {
      await expect(returns.cancel(id, authorized, key)).rejects.toMatchObject({
        details: [{ code: 'RETURN_DISPATCHED' }],
      });
      expect(repo.advance).not.toHaveBeenCalled();
      repo.findWithLines
        .mockResolvedValueOnce(row)
        .mockResolvedValueOnce({ ...row, status: 'CANCELLED' });
      await expect(returns.cancel(id, authorized, key)).resolves.toMatchObject({
        status: 'CANCELLED',
      });
    });
    expect(goods.shipmentOf).toHaveBeenCalledWith(supplier, id);
    expect(repo.advance).toHaveBeenCalledTimes(1);
  });

  it('releases only after withdrawal and rechecks access on reconciliation replay', async () => {
    const { returns, repo, goods, row, enqueue } = fixture(selected, 'AUTHORIZED', true);
    goods.withdraw.mockResolvedValue({ outcome: 'WITHDRAWN', withdrawnAt: now });
    repo.findWithLines
      .mockResolvedValueOnce(row)
      .mockResolvedValue({ ...row, dispatchReservedAt: null, dispatchReservationId: null });
    await as({}, async () => {
      await expect(returns.reconcileDispatch(id, key)).resolves.toMatchObject({
        dispatchReservedAt: null,
      });
      await returns.assertReplayVisible(id, 'reconcile');
    });
    await expect(
      as({ organizationId: 'other' }, () => returns.assertReplayVisible(id, 'reconcile')),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(goods.withdraw).toHaveBeenCalledWith(supplier, id, row.dispatchReservationId);
    expect(goods.withdraw).toHaveBeenCalledTimes(1);
    expect(repo.releaseDispatch).toHaveBeenCalledTimes(1);
    expect(enqueue).toHaveBeenCalledTimes(1);
  });
});
