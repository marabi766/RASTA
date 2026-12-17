import { runWithContext, type RequestContext } from '@rasta/nest-common';
import type { MarketplaceEnv } from '../config/env';
import type { EventPublisher } from '../events/publisher';
import type { ReturnDispatchRelease } from '../generated/prisma';
import type { ExtendedPrismaClient, PrismaService } from '../prisma/prisma.service';
import { IdempotencyStore, targeted } from '../shared/idempotency';
import { DISPATCH_SOURCE_CALLER, ReturnDispatchSourceService } from './dispatch-source';
import { ReturnController } from './return.controller';
import { ReturnRepository, type ReturnRequestRow } from './return.repository';
import { commandKeyHash, ReturnService } from './return.service';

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

function fixture(
  profile: string | undefined,
  status: 'REQUESTED' | 'AUTHORIZED' = 'AUTHORIZED',
  reserved = false,
) {
  const row: ReturnRequestRow = {
    id,
    orderId: 'order',
    organizationId: buyer,
    supplierOrganizationId: supplier,
    status,
    requestedAt: now,
    updatedAt: now,
    version: status === 'AUTHORIZED' ? 2 : 1,
    reason: 'علت خصوصی',
    requestedBy: 'requester',
    requestedCorrelationId: 'original',
    commandKeyHash: 'hash',
    authorizedAt: status === 'AUTHORIZED' ? now : null,
    authorizedBy: status === 'AUTHORIZED' ? 'approver' : null,
    rejectedAt: null,
    rejectedBy: null,
    cancelledAt: null,
    cancelledBy: null,
    cancelledFrom: null,
    returnShipmentId: null,
    inTransitAt: null,
    receivedAt: null,
    inspectedAt: null,
    inspectionReportDocumentId: null,
    resolvedAt: null,
    lines: ['a', 'b'].map((line) => ({
      id: line,
      organizationId: buyer,
      returnRequestId: id,
      orderLineId: 'order-' + line,
      productId: 'product-' + line,
      quantity: 1,
      createdAt: now,
    })),
    dispatchReservedAt: reserved ? now : null,
    dispatchReservationId: reserved ? 'reservation' : null,
    dispatchReservedBy: reserved ? DISPATCH_SOURCE_CALLER : null,
    dispatchReservedCorrelationId: reserved ? 'correlation' : null,
  };
  let pendingReservation: ReturnRequestRow | undefined;
  const commit = jest.fn();
  const reread = jest.fn((after: ReturnRequestRow): ReturnRequestRow | null => after);
  const findWithLines = jest.fn().mockResolvedValue(row);
  const createRelease = jest.fn(
    async ({ data }: { data: ReturnDispatchRelease }): Promise<unknown> => ({ ...data }),
  );
  const clearReservation = jest.fn(async ({ data }: { data: Partial<ReturnRequestRow> }) => {
    pendingReservation = { ...row, ...data };
    findWithLines.mockResolvedValueOnce(reread(pendingReservation));
    return { count: 1 };
  });
  const transaction = jest.fn(async (work: (tx: object) => Promise<unknown>) => {
    pendingReservation = undefined;
    const result = await work({
      returnDispatchRelease: { create: createRelease },
      returnRequest: { updateMany: clearReservation },
    });
    if (pendingReservation) Object.assign(row, pendingReservation);
    commit();
    return result;
  });
  const prisma = { transaction } as unknown as PrismaService;
  const real = new ReturnRepository(prisma);
  const repo = {
    findWithLines,
    snapshotForDecision: jest.fn().mockResolvedValue(row),
    findReturnParties: jest.fn().mockResolvedValue(row),
    lockRequest: jest.fn().mockResolvedValue(row),
    reserveDispatch: jest.fn(
      (
        _tx: unknown,
        _locked: unknown,
        data: Parameters<ReturnRepository['reserveDispatch']>[2],
      ) => {
        pendingReservation = {
          ...row,
          dispatchReservationId: data.reservationId,
          dispatchReservedAt: data.at,
          dispatchReservedBy: data.by,
          dispatchReservedCorrelationId: data.correlationId,
          updatedAt: data.at,
        };
        findWithLines.mockResolvedValueOnce(reread(pendingReservation));
        return true;
      },
    ),
    releaseDispatch: jest.fn(real.releaseDispatch.bind(real)),
    advance: jest.fn(async (_tx: unknown, _locked: unknown, data: Partial<ReturnRequestRow>) => {
      findWithLines.mockResolvedValue(reread({ ...row, ...data }));
      return true;
    }),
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
  return {
    returns,
    source,
    repo,
    row,
    goods,
    transaction,
    enqueue,
    commit,
    reread,
    createRelease,
    clearReservation,
  };
}

describe('return decision verification', () => {
  it.each([
    ['authorize', 'AUTHORIZED', supplier],
    ['reject', 'REJECTED', supplier],
    ['cancel', 'CANCELLED', buyer],
  ] as const)(
    'aborts %s on a crossed row and allows the same key to retry',
    async (command, status, organizationId) => {
      const { returns, repo, reread, commit, enqueue } = fixture(parts, 'REQUESTED');
      const record = jest.fn();
      const attempt = () =>
        as({ organizationId }, () =>
          command === 'cancel'
            ? returns.cancel(id, { expectedStatus: 'REQUESTED' }, key, record)
            : returns[command](id, key, record),
        );
      reread.mockImplementationOnce((after) => ({
        ...after,
        organizationId: 'other',
        reason: 'foreign private reason',
      }));
      await expect(attempt()).rejects.toMatchObject({
        code: 'INTERNAL_ERROR',
        message: 'Return decision could not be verified',
      });
      expect(repo.advance).toHaveBeenCalledTimes(1);
      expect(commit).not.toHaveBeenCalled();
      expect(enqueue).not.toHaveBeenCalled();
      expect(record).not.toHaveBeenCalled();

      const view = await attempt();
      expect(view).toMatchObject({ id, status, version: 2, reason: 'علت خصوصی' });
      expect(record).toHaveBeenCalledWith(expect.anything(), view);
      expect(commit).toHaveBeenCalledTimes(1);
      expect(enqueue).toHaveBeenCalledTimes(1);
      const event = enqueue.mock.calls[0]![1];
      expect(event).toMatchObject({
        aggregateId: id,
        organizationId: buyer,
        eventName: 'RETURN_' + status,
      });
      expect(event.payload).not.toHaveProperty('reason');
    },
  );

  it('refuses a snapshot outside the locked order before writing', async () => {
    const { returns, row, repo } = fixture(parts, 'REQUESTED');
    repo.snapshotForDecision.mockResolvedValueOnce({ ...row, orderId: 'other' });
    await expect(
      as({ organizationId: supplier }, () => returns.reject(id, key)),
    ).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    expect(repo.advance).not.toHaveBeenCalled();
    expect(repo.insertHistory).not.toHaveBeenCalled();
  });

  it.each([null, { rejectedBy: 'other' }, { rejectedAt: new Date(0) }])(
    'rejects a missing or misattributed rejection %j',
    async (patch) => {
      const { returns, reread, enqueue } = fixture(parts, 'REQUESTED');
      reread.mockImplementationOnce((after) => patch && { ...after, ...patch });
      await expect(
        as({ organizationId: supplier }, () => returns.reject(id, key)),
      ).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
      expect(enqueue).not.toHaveBeenCalled();
    },
  );

  it.each([
    { id: 'other' },
    { orderId: 'other' },
    { organizationId: 'other' },
    { supplierOrganizationId: 'other' },
    { reason: 'foreign' },
    { requestedBy: 'other' },
    { status: 'REQUESTED' },
    { version: 3 },
    { authorizedBy: 'other' },
    { authorizedAt: new Date(0) },
    { updatedAt: new Date(0) },
    { lines: [] },
  ])('rejects a changed decision field %j', async (patch) => {
    const { returns, reread, enqueue } = fixture(parts, 'REQUESTED');
    reread.mockImplementationOnce((after) => ({ ...after, ...patch }));
    await expect(
      as({ organizationId: supplier }, () => returns.authorize(id, key)),
    ).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    expect(enqueue).not.toHaveBeenCalled();
  });

  it.each([
    { id: 'other' },
    { organizationId: 'other' },
    { returnRequestId: 'other' },
    { orderLineId: 'other' },
    { productId: 'other' },
    { quantity: 2 },
  ])('rejects an altered second line %j', async (patch) => {
    const { returns, reread, enqueue } = fixture(parts, 'REQUESTED');
    reread.mockImplementationOnce((after) => ({
      ...after,
      lines: after.lines.map((line, i) => (i === 1 ? { ...line, ...patch } : line)),
    }));
    await expect(
      as({ organizationId: supplier }, () => returns.reject(id, key)),
    ).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    expect(enqueue).not.toHaveBeenCalled();
  });

  it.each([
    { cancelledFrom: 'REQUESTED' },
    { authorizedBy: 'other' },
    { cancelledBy: 'other' },
    { cancelledAt: new Date(0) },
  ] as const)('preserves the authorization on cancellation %j', async (patch) => {
    const { returns, goods, reread, enqueue } = fixture(selected);
    goods.shipmentOf.mockResolvedValue(null);
    reread.mockImplementationOnce((after) => ({ ...after, ...patch }));
    await expect(as({}, () => returns.cancel(id, authorized, key))).rejects.toMatchObject({
      code: 'INTERNAL_ERROR',
    });
    expect(enqueue).not.toHaveBeenCalled();
  });
});

describe('return dispatch source verification', () => {
  it('pins the supplier in the lock and both parties in the conditional write', async () => {
    const { row } = fixture(selected);
    const $queryRaw = jest.fn().mockResolvedValue([]);
    const updateMany = jest.fn().mockResolvedValue({ count: 1 });
    const tx = { $queryRaw, returnRequest: { updateMany } } as unknown as ExtendedPrismaClient;
    const repository = new ReturnRepository({} as PrismaService);
    await as(inventory, async () => {
      await repository.lockRequest(tx, id, { supplierOrganizationId: supplier });
      expect($queryRaw).toHaveBeenCalledWith(
        expect.anything(),
        id,
        expect.objectContaining({ sql: 'AND supplier_organization_id = ?', values: [supplier] }),
      );
      await repository.reserveDispatch(
        tx,
        { ...row, status: 'AUTHORIZED' },
        {
          reservationId: 'reservation',
          at: now,
          by: DISPATCH_SOURCE_CALLER,
          correlationId: 'correlation',
        },
      );
      expect(updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            id,
            organizationId: buyer,
            supplierOrganizationId: supplier,
            orderId: row.orderId,
            status: 'AUTHORIZED',
            version: row.version,
            dispatchReservedAt: null,
            dispatchReservationId: null,
          },
        }),
      );
    });
  });

  it.each([
    { dispatchReservedBy: 'other' },
    { dispatchReservationId: null },
    { dispatchReservedAt: null },
    { dispatchReservedCorrelationId: null },
  ])('refuses inconsistent reservation metadata %j before writing', async (patch) => {
    const { source, repo, row, commit } = fixture(selected, 'AUTHORIZED', true);
    Object.assign(row, patch);
    await as(inventory, async () => {
      await expect(source.read(id)).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
      await expect(source.reserve(id)).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    });
    expect(repo.reserveDispatch).not.toHaveBeenCalled();
    expect(commit).not.toHaveBeenCalled();
  });

  it.each([{ id: 'other' }, { supplierOrganizationId: 'other' }])(
    'hides a substituted read or lock %j before reserving',
    async (patch) => {
      const { source, repo, row, commit } = fixture(selected);
      repo.findWithLines.mockResolvedValueOnce({ ...row, ...patch });
      repo.lockRequest.mockResolvedValueOnce({ ...row, ...patch });
      await as(inventory, async () => {
        await expect(source.read(id)).rejects.toMatchObject({ code: 'NOT_FOUND' });
        await expect(source.reserve(id)).rejects.toMatchObject({ code: 'NOT_FOUND' });
      });
      expect(repo.snapshotForDecision).not.toHaveBeenCalled();
      expect(repo.reserveDispatch).not.toHaveBeenCalled();
      expect(commit).not.toHaveBeenCalled();
    },
  );

  it.each([null, { organizationId: 'other' }, { returnRequestId: 'other' }])(
    'refuses a read and a locked filing with missing or crossed lines %#',
    async (patch) => {
      const { source, repo, row } = fixture(selected);
      row.lines = patch ? row.lines.map((line) => ({ ...line, ...patch })) : [];
      await as(inventory, async () => {
        await expect(source.read(id)).rejects.toMatchObject({ code: 'NOT_FOUND' });
        await expect(source.reserve(id)).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
      });
      expect(repo.reserveDispatch).not.toHaveBeenCalled();
    },
  );

  it('refuses a filing outside the locked order before writing', async () => {
    const { source, repo, row } = fixture(selected);
    repo.snapshotForDecision.mockResolvedValueOnce({ ...row, orderId: 'other' });
    await expect(as(inventory, () => source.reserve(id))).rejects.toMatchObject({
      code: 'INTERNAL_ERROR',
    });
    expect(repo.reserveDispatch).not.toHaveBeenCalled();
  });

  it.each([
    null,
    { id: 'other' },
    { supplierOrganizationId: 'other' },
    { organizationId: 'other' },
    { orderId: 'other' },
    { status: 'CANCELLED' },
    { version: 3 },
    { reason: 'foreign private reason' },
    { dispatchReservationId: 'other' },
    { dispatchReservedAt: new Date(0) },
    { dispatchReservedBy: 'other' },
    { dispatchReservedCorrelationId: 'other' },
    { updatedAt: new Date(0) },
  ])('aborts a new reservation on a missing or substituted reread %j', async (patch) => {
    const { source, repo, row, reread, commit } = fixture(selected);
    reread.mockImplementationOnce((after) => patch && { ...after, ...patch });
    const attempt = () => as(inventory, () => source.reserve(id));
    await expect(attempt()).rejects.toMatchObject({
      code: 'INTERNAL_ERROR',
      message: 'Return dispatch reservation could not be verified',
    });
    expect(repo.reserveDispatch).toHaveBeenCalledTimes(1);
    expect(repo.findWithLines).toHaveBeenCalledWith(id, expect.anything(), buyer);
    expect(commit).not.toHaveBeenCalled();
    expect(row.dispatchReservationId).toBeNull();
    const retry = await attempt();
    expect(retry.dispatchReservationId).toEqual(expect.any(String));
    expect(retry).not.toHaveProperty('reason');
    expect(commit).toHaveBeenCalledTimes(1);
  });

  it.each([
    { dispatchReservationId: 'other' },
    { dispatchReservedAt: null },
    { supplierOrganizationId: 'other' },
    { status: 'IN_TRANSIT' },
  ])('rejects a substituted existing reservation %j without rewriting it', async (patch) => {
    const { source, repo, row, commit } = fixture(selected, 'AUTHORIZED', true);
    repo.findWithLines.mockResolvedValueOnce({ ...row, ...patch });
    const attempt = () => as(inventory, () => source.reserve(id));
    await expect(attempt()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    expect(commit).not.toHaveBeenCalled();
    await expect(attempt()).resolves.toMatchObject({ dispatchReservationId: 'reservation' });
    expect(repo.reserveDispatch).not.toHaveBeenCalled();
  });

  it.each([true, false])('rejects replaced goods on reread (reserved=%s)', async (reserved) => {
    const { source, repo, row, reread, commit } = fixture(selected, 'AUTHORIZED', reserved);
    const changed = (after: ReturnRequestRow) => ({
      ...after,
      lines: after.lines.map((line) => ({ ...line, quantity: line.quantity + 1 })),
    });
    if (reserved) repo.findWithLines.mockResolvedValueOnce(changed(row));
    else reread.mockImplementationOnce(changed);
    await expect(as(inventory, () => source.reserve(id))).rejects.toMatchObject({
      code: 'INTERNAL_ERROR',
    });
    expect(commit).not.toHaveBeenCalled();
  });
});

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
    const { returns, repo, goods, enqueue } = fixture(parts, 'REQUESTED');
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
    const { source, repo } = fixture(selected);
    await expect(as({}, () => source.reserve(id))).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await as({ ...inventory, organizationId: buyer }, async () => {
      await expect(source.read(id)).rejects.toMatchObject({ code: 'NOT_FOUND' });
      await expect(source.reserve(id)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    });
    await as(inventory, async () => {
      await expect(source.read(id)).resolves.toMatchObject({ dispatchReservationId: null });
      const first = await source.reserve(id);
      expect(first.dispatchReservationId).toBeTruthy();
      await expect(
        as({ ...inventory, correlationId: 'retry' }, () => source.reserve(id)),
      ).resolves.toEqual(first);
      expect(repo.lockRequest).toHaveBeenCalledWith(expect.anything(), id, {
        supplierOrganizationId: supplier,
      });
    });
    expect(repo.reserveDispatch).toHaveBeenCalledTimes(1);
  });

  it('asks only for the buyer and only cancels authorized goods on confirmed absence', async () => {
    const { returns, repo, goods } = fixture(selected);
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
      await expect(returns.cancel(id, authorized, key)).resolves.toMatchObject({
        status: 'CANCELLED',
      });
    });
    expect(goods.shipmentOf).toHaveBeenCalledWith(supplier, id);
    expect(repo.advance).toHaveBeenCalledTimes(1);
  });

  const releaseFields = [
    'id',
    'organizationId',
    'returnRequestId',
    'reservationId',
    'reservedAt',
    'reservedBy',
    'reservedCorrelationId',
    'withdrawnAt',
    'releasedAt',
    'releasedBy',
    'releasedCorrelationId',
    'commandKeyHash',
  ] as const satisfies readonly (keyof ReturnDispatchRelease)[];

  it.each([
    { fault: 'missing', field: null },
    ...releaseFields.flatMap((field) => [
      { fault: 'missing', field },
      { fault: 'altered', field },
    ]),
  ])(
    'refuses $fault release evidence ($field) before clearing, then retries once',
    async ({ fault, field }) => {
      const { returns, goods, row, createRelease, clearReservation, enqueue, commit } = fixture(
        selected,
        'AUTHORIZED',
        true,
      );
      const reservedAt = new Date(now.getTime() + 1);
      const withdrawnAt = new Date(now.getTime() + 2);
      row.dispatchReservedAt = reservedAt;
      row.dispatchReservedCorrelationId = 'reservation-correlation';
      const reservationId = row.dispatchReservationId;
      goods.withdraw.mockResolvedValue({ outcome: 'WITHDRAWN', withdrawnAt });
      const record = jest.fn();
      const attempt = () =>
        as({ organizationId: supplier }, () => returns.reconcileDispatch(id, key, record));
      createRelease.mockImplementationOnce(async ({ data }) => {
        if (!field) return null;
        if (fault === 'missing') return { ...data, [field]: undefined };
        // Mutate even a shared Date in place to catch comparisons against aliased input.
        const value = data[field];
        if (value instanceof Date) value.setTime(value.getTime() + 1);
        else Object.assign(data, { [field]: 'other' });
        return data;
      });

      await expect(attempt()).rejects.toMatchObject({
        code: 'INTERNAL_ERROR',
        message: 'Return dispatch release could not be verified',
      });
      expect(createRelease).toHaveBeenCalledTimes(1);
      expect(clearReservation).not.toHaveBeenCalled();
      expect(commit).not.toHaveBeenCalled();
      expect(enqueue).not.toHaveBeenCalled();
      expect(record).not.toHaveBeenCalled();
      expect(row.dispatchReservationId).toBe(reservationId);

      const view = await attempt();
      expect(createRelease).toHaveBeenCalledTimes(2);
      expect(clearReservation).toHaveBeenCalledTimes(1);
      expect(commit).toHaveBeenCalledTimes(1);
      expect(row.dispatchReservationId).toBeNull();
      expect(record).toHaveBeenCalledTimes(1);
      expect(record).toHaveBeenCalledWith(expect.anything(), view);
      expect(enqueue).toHaveBeenCalledTimes(1);
      const event = enqueue.mock.calls[0]![1];
      expect(event).toMatchObject({ organizationId: buyer, eventName: 'RETURN_DISPATCH_RELEASED' });
      expect(createRelease.mock.calls[1]![0].data).toEqual({
        id: event.payload.releaseId,
        organizationId: buyer,
        returnRequestId: id,
        reservationId,
        reservedAt: new Date(now.getTime() + 1),
        reservedBy: DISPATCH_SOURCE_CALLER,
        reservedCorrelationId: 'reservation-correlation',
        withdrawnAt: new Date(now.getTime() + 2),
        releasedAt: new Date(event.payload.releasedAt),
        releasedBy: 'actor',
        releasedCorrelationId: 'correlation',
        commandKeyHash: commandKeyHash('POST /v1/returns/:id/dispatch-reconciliation', id, key),
      });
    },
  );

  it('aborts a crossed release after withdrawal and frees the same key for retry', async () => {
    const { returns, repo, goods, row, reread, enqueue, commit } = fixture(
      selected,
      'AUTHORIZED',
      true,
    );
    goods.withdraw.mockResolvedValue({ outcome: 'WITHDRAWN', withdrawnAt: now });
    const create = jest.fn().mockResolvedValue(undefined);
    const tx = { idempotencyKey: { create }, $queryRaw: jest.fn() };
    const store = new IdempotencyStore(
      {
        client: { $transaction: (work: (client: typeof tx) => Promise<unknown>) => work(tx) },
      } as unknown as PrismaService,
      { MARKETPLACE_IDEMPOTENCY_CLAIM_LEASE_SECONDS: 60 } as MarketplaceEnv,
    );
    const release = jest.spyOn(store, 'release').mockResolvedValue(undefined);
    const complete = jest.spyOn(store, 'complete').mockResolvedValue(undefined);
    const controller = new ReturnController(returns, store, { RASTA_PROVINCE_PROFILE: selected });
    const attempt = () => as({}, () => controller.reconcileDispatch(id, key));
    reread.mockImplementationOnce((after) => ({
      ...after,
      organizationId: 'other',
      reason: 'foreign private reason',
      lines: after.lines.map((line) => ({ ...line, organizationId: 'other' })),
    }));

    await expect(attempt()).rejects.toMatchObject({
      code: 'INTERNAL_ERROR',
      message: 'Return dispatch release could not be verified',
    });
    expect(repo.releaseDispatch).toHaveBeenCalledTimes(1);
    expect(commit).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
    expect(complete).not.toHaveBeenCalled();
    const endpoint = 'POST /v1/returns/:id/dispatch-reconciliation';
    const first = create.mock.calls[0][0].data;
    const requestHash = as({}, () => store.hash(targeted(id)));
    expect(first).toMatchObject({
      organizationId: buyer,
      endpoint,
      key,
      requestHash,
      state: 'IN_PROGRESS',
    });
    expect(release).toHaveBeenCalledWith(endpoint, key, first.claimToken);

    const reservationId = row.dispatchReservationId;
    const view = await attempt();
    expect(goods.withdraw.mock.calls).toEqual([
      [supplier, id, reservationId],
      [supplier, id, reservationId],
    ]);
    expect(view).toMatchObject({
      buyerOrganizationId: buyer,
      reason: row.reason,
      dispatchReservedAt: null,
    });
    expect(repo.findWithLines).toHaveBeenLastCalledWith(id, expect.anything(), buyer);
    expect(commit).toHaveBeenCalledTimes(1);
    expect(complete).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledTimes(2);
    const second = create.mock.calls[1][0].data;
    expect(second).toMatchObject({
      organizationId: buyer,
      endpoint,
      key,
      requestHash,
      state: 'IN_PROGRESS',
    });
    expect(second.claimToken).not.toBe(first.claimToken);
    expect(complete).toHaveBeenCalledWith(
      expect.anything(),
      endpoint,
      key,
      second.claimToken,
      200,
      view,
      undefined,
      requestHash,
    );
    expect(enqueue).toHaveBeenCalledTimes(1);
    const event = enqueue.mock.calls[0]![1];
    expect(event).toMatchObject({
      organizationId: buyer,
      eventName: 'RETURN_DISPATCH_RELEASED',
      payload: {
        returnRequestId: id,
        reservationId,
        withdrawnAt: now.toISOString(),
      },
    });
    expect(event.payload).not.toHaveProperty('reason');
  });

  it.each(['lock', 'filing'])('refuses a crossed %s before attempting release', async (step) => {
    const { returns, repo, goods, row, commit, enqueue } = fixture(selected, 'AUTHORIZED', true);
    goods.withdraw.mockResolvedValue({ outcome: 'WITHDRAWN', withdrawnAt: now });
    if (step === 'lock')
      repo.lockRequest.mockResolvedValueOnce({ ...row, organizationId: 'other' });
    else
      repo.snapshotForDecision.mockResolvedValueOnce({ ...row, reason: 'foreign private reason' });
    await expect(
      as({ organizationId: supplier }, () => returns.reconcileDispatch(id, key)),
    ).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    expect(repo.lockRequest).toHaveBeenCalledWith(expect.anything(), id, buyer);
    expect(repo.releaseDispatch).not.toHaveBeenCalled();
    expect(commit).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
  });

  it.each([
    null,
    { id: 'other' },
    { organizationId: 'other' },
    { supplierOrganizationId: 'other' },
    { orderId: 'other' },
    { reason: 'foreign' },
    { lines: [] },
    { status: 'CANCELLED' },
    { version: 3 },
    { dispatchReservationId: 'reservation' },
    { dispatchReservedAt: now },
    { dispatchReservedBy: DISPATCH_SOURCE_CALLER },
    { dispatchReservedCorrelationId: 'correlation' },
    { updatedAt: new Date(0) },
  ])('refuses release before audit and receipt on a mismatched reread %j', async (patch) => {
    const { returns, goods, reread, commit, enqueue } = fixture(selected, 'AUTHORIZED', true);
    goods.withdraw.mockResolvedValue({ outcome: 'WITHDRAWN', withdrawnAt: now });
    const record = jest.fn();
    reread.mockImplementationOnce((after) => patch && { ...after, ...patch });
    await expect(
      as({ organizationId: supplier }, () => returns.reconcileDispatch(id, key, record)),
    ).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    expect(commit).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
    expect(record).not.toHaveBeenCalled();
  });

  it.each([
    { organizationId: 'other' },
    { returnRequestId: 'other' },
    { productId: 'other' },
    { quantity: 2 },
  ])('refuses a changed second line on release %j', async (patch) => {
    const { returns, goods, reread, enqueue } = fixture(selected, 'AUTHORIZED', true);
    goods.withdraw.mockResolvedValue({ outcome: 'WITHDRAWN', withdrawnAt: now });
    reread.mockImplementationOnce((after) => ({
      ...after,
      lines: after.lines.map((line, index) => (index === 1 ? { ...line, ...patch } : line)),
    }));
    await expect(as({}, () => returns.reconcileDispatch(id, key))).rejects.toMatchObject({
      code: 'INTERNAL_ERROR',
    });
    expect(enqueue).not.toHaveBeenCalled();
  });

  it('releases only after withdrawal and rechecks access on reconciliation replay', async () => {
    const { returns, repo, goods, row, enqueue } = fixture(selected, 'AUTHORIZED', true);
    const reservationId = row.dispatchReservationId;
    goods.withdraw.mockResolvedValue({ outcome: 'WITHDRAWN', withdrawnAt: now });
    await as({}, async () => {
      await expect(returns.reconcileDispatch(id, key)).resolves.toMatchObject({
        dispatchReservedAt: null,
      });
      await returns.assertReplayVisible(id, 'reconcile');
    });
    await expect(
      as({ organizationId: 'other' }, () => returns.assertReplayVisible(id, 'reconcile')),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(goods.withdraw).toHaveBeenCalledWith(supplier, id, reservationId);
    expect(goods.withdraw).toHaveBeenCalledTimes(1);
    expect(repo.releaseDispatch).toHaveBeenCalledTimes(1);
    expect(enqueue).toHaveBeenCalledTimes(1);
  });
});
