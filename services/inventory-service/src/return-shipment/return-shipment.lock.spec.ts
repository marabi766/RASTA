import { runWithContext, type RequestContext } from '@rasta/nest-common';
import { InventoryAccess } from '../access/access';
import type { InventoryEnv } from '../config/env';
import type { EventPublisher } from '../events/publisher';
import type { PrismaService } from '../prisma/prisma.service';
import { CommandRunner } from '../shared/command-runner';
import type { ReceiveReturnShipmentDto, ReturnShipmentView } from './dto';
import type { ReturnShipmentRepository, ReturnShipmentRow } from './return-shipment.repository';
import { ReturnShipmentService } from './return-shipment.service';
import { RETURN_SHIPMENT_VERSION_OF } from './return-shipment.state-machine';

const organizationId = 'ORG-A';
const otherOrganizationId = 'ORG-B';
const id = 'RSP_00000000000000000000000001';
const role = 'ORGANIZATION_ADMIN';
const context = {
  organizationId,
  organizationIds: [organizationId, otherOrganizationId],
  roles: [role],
  userId: 'USR_1',
  platformUserId: true,
  authType: 'USER',
  requestId: 'req-test',
  correlationId: 'corr-test',
  startedAt: 0,
} as RequestContext;
const testConfig: Partial<InventoryEnv> = {
  RASTA_PROVINCE_PROFILE: JSON.stringify({
    provinceId: 'test',
    modules: ['parts', 'inventory', 'return-shipments'],
  }),
  INVENTORY_OPERATOR_ROLES: [role],
  INVENTORY_READER_ROLES: [],
  INVENTORY_CONSIGNEE_READER_ROLES: [role],
  INVENTORY_LOCK_TIMEOUT_MS: 1000,
  INVENTORY_RETURN_DISPOSITIONS_ALLOWED: ['REPAIR'],
};
const env = testConfig as InventoryEnv;
const received = {
  id: 'item',
  orderLineId: 'line',
  productId: 'part',
  expectedQuantity: 1,
  receivedQuantity: 1,
};
const moves = [
  {
    action: 'receive',
    from: 'IN_TRANSIT',
    to: 'RECEIVED',
    write: 'markReceived',
    by: 'receivedBy',
    at: 'receivedAt',
  },
  {
    action: 'inspect',
    from: 'RECEIVED',
    to: 'INSPECTED',
    write: 'markInspected',
    by: 'inspectedBy',
    at: 'inspectedAt',
  },
  {
    action: 'resolve',
    from: 'INSPECTED',
    to: 'RESOLVED',
    write: 'markResolved',
    by: 'resolvedBy',
    at: 'resolvedAt',
  },
] as const;

function fixture(
  { action, from, to, by, at }: (typeof moves)[number],
  {
    inspection,
    receiptLines = [{ orderLineId: received.orderLineId, receivedQuantity: 1 }],
    lineCount = receiptLines.length,
    allowNothingReceived = false,
  }: {
    inspection?: { note: string; reportDocumentId: string };
    receiptLines?: ReceiveReturnShipmentDto['lines'];
    lineCount?: number;
    allowNothingReceived?: boolean;
  } = {},
) {
  const config = { ...env, INVENTORY_RETURN_RESOLVE_NOTHING_RECEIVED: allowNothingReceived };
  const earlier = new Date('2026-01-02T00:00:00Z');
  const now = new Date('2026-01-03T00:00:00Z');
  const expectedVersion = RETURN_SHIPMENT_VERSION_OF[from];
  const locked: ReturnShipmentRow = {
    id,
    organizationId,
    destinationWarehouseId: 'warehouse',
    buyerOrganizationId: 'buyer',
    returnRequestId: 'request',
    orderId: 'order',
    carrierName: null,
    carrierReference: null,
    lineCount,
    status: from,
    version: expectedVersion,
    createdAt: earlier,
    createdBy: 'dispatcher',
    receivedAt: from === 'IN_TRANSIT' ? null : earlier,
    inspectedAt: from === 'INSPECTED' ? earlier : null,
    inspectionNote: null,
    inspectionReportDocumentId: null,
    resolvedAt: null,
    updatedAt: earlier,
  };
  const moved: ReturnShipmentRow = {
    ...locked,
    status: to,
    version: RETURN_SHIPMENT_VERSION_OF[to],
    [at]: new Date(now),
    updatedAt: new Date(now),
    inspectionNote: inspection?.note ?? null,
    inspectionReportDocumentId: inspection?.reportDocumentId ?? null,
  };
  const persisted = { ...moved, [by]: context.userId };
  const { orderLineId } = received;
  const disposition = { orderLineId, disposition: 'REPAIR' as const, quantity: 1 };
  const repo = {
    lock: jest.fn().mockResolvedValue(locked),
    findVisible: jest.fn().mockResolvedValue(null),
    linesOf: jest.fn(
      async ([shipment]: [ReturnShipmentRow]) =>
        new Map([
          [shipment.id, [{ ...received, receivedQuantity: action === 'receive' ? null : 1 }]],
        ]),
    ),
    markReceived: jest.fn().mockResolvedValue(moved),
    markInspected: jest.fn().mockResolvedValue(moved),
    markResolved: jest.fn().mockResolvedValue(moved),
    receiveLine: jest.fn().mockResolvedValue(received),
    insertDisposition: jest.fn().mockResolvedValue(disposition),
    insertTrackingEvent: jest.fn().mockResolvedValue({ id: 'tracking' }),
  };
  const tx = {
    returnShipment: { findFirst: jest.fn().mockResolvedValue(persisted) },
    $queryRaw: jest.fn().mockResolvedValue([]),
    $queryRawUnsafe: jest.fn().mockResolvedValue([{ now }]),
  };
  const prisma = {
    transaction: (work: (client: typeof tx) => Promise<unknown>) => work(tx),
  } as unknown as PrismaService;
  const enqueue = jest.fn();
  const service = new ReturnShipmentService(
    repo as unknown as ReturnShipmentRepository,
    {} as never,
    new InventoryAccess(config),
    { enqueue } as unknown as EventPublisher,
    new CommandRunner(prisma, {} as never, config),
    config,
    {} as never,
  );
  const fence = {
    hold: jest.fn(),
    complete: jest.fn(async (_tx: unknown, result: ReturnShipmentView) => result),
  };
  const command = { fence, keyHash: 'test-hash' };
  const invoke = (dispositions = [disposition]) =>
    runWithContext(context, () => {
      switch (action) {
        case 'receive':
          return service.receive(id, { expectedVersion, lines: receiptLines }, command);
        case 'inspect':
          return service.inspect(id, { expectedVersion, ...inspection }, command);
        case 'resolve':
          return service.resolve(id, { expectedVersion, dispositions }, command);
      }
    });
  const expectNoDependentWrites = (): void => {
    for (const effect of [
      repo.receiveLine,
      repo.insertDisposition,
      repo.insertTrackingEvent,
      enqueue,
      fence.complete,
    ]) {
      expect(effect).not.toHaveBeenCalled();
    }
  };
  const expectNoEffects = (): void => {
    for (const effect of [
      repo.linesOf,
      repo.markReceived,
      repo.markInspected,
      repo.markResolved,
      tx.returnShipment.findFirst,
    ]) {
      expect(effect).not.toHaveBeenCalled();
    }
    expectNoDependentWrites();
  };
  return {
    invoke,
    locked,
    moved,
    persisted,
    now,
    tx,
    repo,
    enqueue,
    fence,
    expectNoEffects,
    expectNoDependentWrites,
  };
}

describe.each(moves)('return shipment $action lock', (move) => {
  it.each([
    { field: 'organizationId', value: otherOrganizationId },
    { field: 'id', value: 'RSP_00000000000000000000000002' },
  ])('refuses a substituted $field before processing the row', async ({ field, value }) => {
    const p = fixture(move);
    const readStatus = jest.fn(() => p.locked.status);
    const readVersion = jest.fn(() => p.locked.version);
    p.repo.lock.mockResolvedValue(
      Object.defineProperties(
        { ...p.locked, [field]: value },
        {
          status: { get: readStatus },
          version: { get: readVersion },
        },
      ),
    );
    await expect(p.invoke()).rejects.toMatchObject({
      status: 404,
      code: 'NOT_FOUND',
      message: 'ReturnShipment not found',
    });
    expect(p.repo.lock).toHaveBeenCalledWith(p.tx, organizationId, id);
    expect(readStatus).not.toHaveBeenCalled();
    expect(readVersion).not.toHaveBeenCalled();
    expect(p.repo.findVisible).not.toHaveBeenCalled();
    p.expectNoEffects();
  });

  it.each([true, false])('preserves a missing lock refusal for sender=%s', async (sender) => {
    const p = fixture(move);
    p.repo.lock.mockResolvedValue(null);
    if (sender) {
      p.repo.findVisible.mockResolvedValue({
        ...p.locked,
        organizationId: otherOrganizationId,
        buyerOrganizationId: organizationId,
      });
    }
    await expect(p.invoke()).rejects.toMatchObject(
      sender ? { status: 403, code: 'FORBIDDEN' } : { status: 404, code: 'NOT_FOUND' },
    );
    p.expectNoEffects();
  });

  it('preserves a lost compare-and-set conflict', async () => {
    const p = fixture(move);
    p.repo[move.write].mockResolvedValue(null);
    await expect(p.invoke()).rejects.toMatchObject({ code: 'OPTIMISTIC_LOCK_FAILED' });
    expect(p.tx.returnShipment.findFirst).not.toHaveBeenCalled();
    p.expectNoDependentWrites();
  });

  it.each([
    ['organizationId', otherOrganizationId],
    ['id', 'RSP_00000000000000000000000002'],
    ['destinationWarehouseId', 'other-warehouse'],
    ['buyerOrganizationId', 'other-buyer'],
    ['returnRequestId', 'other-request'],
    ['orderId', 'other-order'],
    ['status', move.from],
    ['version', RETURN_SHIPMENT_VERSION_OF[move.from]],
    ['version', RETURN_SHIPMENT_VERSION_OF[move.to] + 1],
    [move.at, null],
    [move.at, new Date('2026-01-03T00:00:00.001Z')],
    ['updatedAt', new Date('2026-01-03T00:00:00.001Z')],
    ['inspectionReportDocumentId', 'other-report'],
    ['inspectionNote', 'other-note'],
  ] as const)('rejects a changed %s in the update result (%#)', async (field, value) => {
    const p = fixture(move);
    p.repo[move.write].mockResolvedValue({ ...p.moved, [field]: value });
    await expect(p.invoke()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    expect(p.tx.returnShipment.findFirst).not.toHaveBeenCalled();
    p.expectNoDependentWrites();
  });

  it.each([
    null,
    { [move.by]: 'other-operator' },
    { [move.by]: null },
    { organizationId: otherOrganizationId },
    { id: 'RSP_00000000000000000000000002' },
    { status: move.from },
    { version: RETURN_SHIPMENT_VERSION_OF[move.from] },
  ])('refuses missing or inconsistent actor evidence (%#)', async (change) => {
    const p = fixture(move);
    p.tx.returnShipment.findFirst.mockResolvedValue(change && { ...p.persisted, ...change });
    await expect(p.invoke()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    p.expectNoDependentWrites();
  });

  it('moves the requested shipment and records its tracking and outbox event once', async () => {
    const p = fixture(move);
    const version = p.locked.version + 1;
    await expect(p.invoke()).resolves.toMatchObject({
      organizationId,
      id,
      status: move.to,
      version,
    });
    expect(p.repo[move.write]).toHaveBeenCalledTimes(1);
    expect(p.tx.returnShipment.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ organizationId, id }),
        select: expect.objectContaining({ [move.by]: true }),
      }),
    );
    expect(p.repo.receiveLine).toHaveBeenCalledTimes(move.action === 'receive' ? 1 : 0);
    expect(p.repo.insertDisposition).toHaveBeenCalledTimes(move.action === 'resolve' ? 1 : 0);
    expect(p.repo.insertTrackingEvent).toHaveBeenCalledTimes(1);
    expect(p.repo.insertTrackingEvent).toHaveBeenCalledWith(
      p.tx,
      expect.objectContaining({
        organizationId,
        returnShipmentId: id,
        type: move.to,
        shipmentVersion: version,
        actor: context.userId,
        at: p.now,
      }),
    );
    expect(p.enqueue).toHaveBeenCalledTimes(1);
    expect(p.enqueue).toHaveBeenCalledWith(
      p.tx,
      expect.objectContaining({
        organizationId,
        aggregateId: id,
        eventName: `RETURN_SHIPMENT_${move.to}`,
        payload: expect.objectContaining({
          returnShipmentVersion: version,
          [move.by]: context.userId,
          [move.at]: p.now.toISOString(),
        }),
      }),
    );
    expect(p.fence.complete).toHaveBeenCalledTimes(1);
  });
});

describe('return shipment receipt under lock', () => {
  const missing = { ...received, receivedQuantity: 0 };
  const partial = {
    id: 'second-item',
    orderLineId: 'second-line',
    productId: 'second-part',
    expectedQuantity: 4,
    receivedQuantity: 2,
  };
  const lines = [missing, partial];

  function receipt() {
    // The operator may report quantities in a different order than the dispatch.
    const receiptLines = [partial, missing].map(({ orderLineId, receivedQuantity }) => ({
      orderLineId,
      receivedQuantity,
    }));
    const p = fixture(moves[0], { receiptLines });
    const dispatched = lines.map((line) => ({ ...line, receivedQuantity: null }));
    p.repo.linesOf.mockResolvedValue(new Map([[id, dispatched]]));
    p.repo.receiveLine.mockResolvedValueOnce(missing);
    return p;
  }

  it.each([
    ['id', missing.id],
    ['orderLineId', missing.orderLineId],
    ['productId', missing.productId],
    ['expectedQuantity', partial.expectedQuantity + 1],
    ['receivedQuantity', null],
    ['receivedQuantity', 1],
    ['receivedQuantity', partial.expectedQuantity],
  ] as const)('rejects a changed %s on the second line (%#)', async (field, value) => {
    const p = receipt();
    p.repo.receiveLine.mockResolvedValueOnce({ ...partial, [field]: value });
    await expect(p.invoke()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    expect(p.repo.receiveLine).toHaveBeenCalledTimes(2);
    expect(p.repo.insertTrackingEvent).not.toHaveBeenCalled();
    expect(p.enqueue).not.toHaveBeenCalled();
    expect(p.fence.complete).not.toHaveBeenCalled();
  });

  it('preserves a lost line update as a conflict', async () => {
    const p = receipt();
    p.repo.receiveLine.mockResolvedValueOnce(null);
    await expect(p.invoke()).rejects.toMatchObject({ code: 'OPTIMISTIC_LOCK_FAILED' });
    expect(p.repo.insertTrackingEvent).not.toHaveBeenCalled();
    expect(p.enqueue).not.toHaveBeenCalled();
    expect(p.fence.complete).not.toHaveBeenCalled();
  });

  it('publishes the partial receipt and explicit zero once in dispatch order', async () => {
    const p = receipt();
    p.repo.receiveLine.mockResolvedValueOnce(partial);
    const reported = lines.map(
      ({ orderLineId, productId, expectedQuantity, receivedQuantity }) => ({
        orderLineId,
        productId,
        expectedQuantity,
        receivedQuantity,
      }),
    );
    const result = await p.invoke();
    expect(result.lines).toEqual(reported);
    expect(p.repo.receiveLine).toHaveBeenCalledTimes(2);
    for (const { orderLineId, receivedQuantity } of lines) {
      expect(p.repo.receiveLine).toHaveBeenCalledWith(p.tx, {
        organizationId,
        returnShipmentId: id,
        orderLineId,
        received: receivedQuantity,
      });
    }
    expect(p.repo.insertTrackingEvent).toHaveBeenCalledTimes(1);
    expect(p.enqueue).toHaveBeenCalledTimes(1);
    expect(p.enqueue).toHaveBeenCalledWith(
      p.tx,
      expect.objectContaining({
        organizationId,
        aggregateId: id,
        eventName: 'RETURN_SHIPMENT_RECEIVED',
        payload: expect.objectContaining({ lines: reported }),
      }),
    );
    expect(p.fence.complete).toHaveBeenCalledTimes(1);
    expect(p.fence.complete).toHaveBeenCalledWith(p.tx, result);
  });
});

describe('return shipment resolution under lock', () => {
  const zero = { ...received, id: 'second', orderLineId: 'second', receivedQuantity: 0 };

  it.each([
    { reason: 'missing all lines', lineCount: 1, lines: [] },
    { reason: 'empty shipment', lineCount: 0, lines: [] },
    { reason: 'missing one line', lineCount: 2, lines: [received] },
    { reason: 'extra line', lineCount: 1, lines: [received, zero] },
    {
      reason: 'duplicate order line',
      lineCount: 2,
      lines: [received, { ...received, id: 'second' }],
    },
    { reason: 'duplicate row', lineCount: 2, lines: [received, { ...zero, id: received.id }] },
    { reason: 'missing receipt', lineCount: 1, lines: [{ ...zero, receivedQuantity: null }] },
    {
      reason: 'partial receipt data',
      lineCount: 2,
      lines: [received, { ...zero, receivedQuantity: null }],
    },
    { reason: 'negative receipt', lineCount: 1, lines: [{ ...received, receivedQuantity: -1 }] },
    { reason: 'fractional receipt', lineCount: 1, lines: [{ ...received, receivedQuantity: 0.5 }] },
    { reason: 'excess receipt', lineCount: 1, lines: [{ ...received, receivedQuantity: 2 }] },
    {
      reason: 'invalid expected quantity',
      lineCount: 1,
      lines: [{ ...zero, expectedQuantity: 0 }],
    },
  ])('refuses $reason even when zero receipts are allowed', async ({ lineCount, lines }) => {
    const p = fixture(moves[2], { lineCount, allowNothingReceived: true });
    p.repo.linesOf.mockResolvedValue(new Map([[id, lines]]));
    const result = lines.some((line) => line.orderLineId === received.orderLineId)
      ? p.invoke()
      : p.invoke([]);
    await expect(result).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    expect(p.repo.linesOf).toHaveBeenCalledWith([p.locked], p.tx);
    expect(p.repo.markResolved).not.toHaveBeenCalled();
    p.expectNoDependentWrites();
  });

  it('refuses a recorded zero when the deployment disallows it', async () => {
    const p = fixture(moves[2]);
    p.repo.linesOf.mockResolvedValue(new Map([[id, [zero]]]));
    await expect(p.invoke([])).rejects.toMatchObject({
      code: 'BUSINESS_RULE_VIOLATION',
      details: [expect.objectContaining({ code: 'NOTHING_RECEIVED_TO_RESOLVE' })],
    });
    expect(p.repo.markResolved).not.toHaveBeenCalled();
    p.expectNoDependentWrites();
  });

  it('resolves a recorded zero without dispositions only when enabled', async () => {
    const p = fixture(moves[2], { allowNothingReceived: true });
    p.repo.linesOf.mockResolvedValue(new Map([[id, [zero]]]));
    await expect(p.invoke([])).resolves.toMatchObject({
      status: 'RESOLVED',
      lines: [{ receivedQuantity: 0 }],
      dispositions: [],
    });
    expect(p.repo.markResolved).toHaveBeenCalledTimes(1);
    expect(p.repo.insertDisposition).not.toHaveBeenCalled();
    expect(p.repo.insertTrackingEvent).toHaveBeenCalledTimes(1);
    expect(p.enqueue).toHaveBeenCalledTimes(1);
    expect(p.fence.complete).toHaveBeenCalledTimes(1);
  });

  it('balances a partial delivery with an explicit zero on another line', async () => {
    const p = fixture(moves[2], { lineCount: 2 });
    p.repo.linesOf.mockResolvedValue(new Map([[id, [{ ...received, expectedQuantity: 2 }, zero]]]));
    await expect(p.invoke()).resolves.toMatchObject({ status: 'RESOLVED' });
  });

  it.each([
    { reason: 'unallocated units', dispositions: [] },
    {
      reason: 'an unknown line alongside a balanced line',
      dispositions: [received.orderLineId, 'unknown'].map((orderLineId) => ({
        orderLineId,
        disposition: 'REPAIR' as const,
        quantity: 1,
      })),
    },
  ])('keeps the balance refusal for $reason', async ({ dispositions }) => {
    const p = fixture(moves[2]);
    await expect(p.invoke(dispositions)).rejects.toMatchObject({
      code: 'BUSINESS_RULE_VIOLATION',
      details: [expect.objectContaining({ code: 'DISPOSITIONS_DO_NOT_BALANCE' })],
    });
    expect(p.repo.markResolved).not.toHaveBeenCalled();
    p.expectNoDependentWrites();
  });
});

it('keeps the inspection note private while publishing the report reference', async () => {
  const inspection = {
    note: 'Private inspection finding',
    reportDocumentId: 'DOC_00000000000000000000000001',
  };
  const p = fixture(moves[1], { inspection });
  await expect(p.invoke()).resolves.toMatchObject({
    inspectionNote: inspection.note,
    inspectionReportDocumentId: inspection.reportDocumentId,
  });
  expect(p.enqueue).toHaveBeenCalledTimes(1);
  expect(p.enqueue).toHaveBeenCalledWith(
    p.tx,
    expect.objectContaining({
      payload: expect.objectContaining({ reportDocumentId: inspection.reportDocumentId }),
    }),
  );
  expect(JSON.stringify(p.enqueue.mock.calls[0]?.[1])).not.toContain(inspection.note);
});
