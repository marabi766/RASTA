import { runWithContext, type RequestContext } from '@rasta/nest-common';
import { InventoryAccess } from '../access/access';
import type { InventoryEnv } from '../config/env';
import type { EventPublisher } from '../events/publisher';
import type { PrismaService } from '../prisma/prisma.service';
import { CommandRunner } from '../shared/command-runner';
import type { ReturnShipmentView } from './dto';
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
const moves = [
  { action: 'receive', from: 'IN_TRANSIT', to: 'RECEIVED', write: 'markReceived' },
  { action: 'inspect', from: 'RECEIVED', to: 'INSPECTED', write: 'markInspected' },
  { action: 'resolve', from: 'INSPECTED', to: 'RESOLVED', write: 'markResolved' },
] as const;

function fixture({ action, from, to }: (typeof moves)[number]) {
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
    lineCount: 1,
    status: from,
    version: expectedVersion,
    createdAt: now,
    createdBy: 'dispatcher',
    receivedAt: from === 'IN_TRANSIT' ? null : now,
    inspectedAt: from === 'INSPECTED' ? now : null,
    inspectionNote: null,
    inspectionReportDocumentId: null,
    resolvedAt: null,
    updatedAt: now,
  };
  const moved: ReturnShipmentRow = {
    ...locked,
    status: to,
    version: RETURN_SHIPMENT_VERSION_OF[to],
    receivedAt: now,
    inspectedAt: to === 'RECEIVED' ? null : now,
    resolvedAt: to === 'RESOLVED' ? now : null,
  };
  const orderLineId = 'line';
  const line = {
    id: 'item',
    orderLineId,
    productId: 'part',
    expectedQuantity: 1,
    receivedQuantity: 1,
  };
  const disposition = { orderLineId, disposition: 'REPAIR' as const, quantity: 1 };
  const repo = {
    lock: jest.fn().mockResolvedValue(locked),
    findVisible: jest.fn().mockResolvedValue(null),
    linesOf: jest.fn(
      async ([shipment]: [ReturnShipmentRow]) =>
        new Map([[shipment.id, [{ ...line, receivedQuantity: action === 'receive' ? null : 1 }]]]),
    ),
    markReceived: jest.fn().mockResolvedValue(moved),
    markInspected: jest.fn().mockResolvedValue(moved),
    markResolved: jest.fn().mockResolvedValue(moved),
    receiveLine: jest.fn().mockResolvedValue(line),
    insertDisposition: jest.fn().mockResolvedValue(disposition),
    insertTrackingEvent: jest.fn().mockResolvedValue({ id: 'tracking' }),
  };
  const tx = {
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
    new InventoryAccess(env),
    { enqueue } as unknown as EventPublisher,
    new CommandRunner(prisma, {} as never, env),
    env,
    {} as never,
  );
  const fence = {
    hold: jest.fn(),
    complete: jest.fn(async (_tx: unknown, result: ReturnShipmentView) => result),
  };
  const command = { fence, keyHash: 'test-hash' };
  const invoke = () =>
    runWithContext(context, () => {
      switch (action) {
        case 'receive':
          return service.receive(
            id,
            { expectedVersion, lines: [{ orderLineId, receivedQuantity: 1 }] },
            command,
          );
        case 'inspect':
          return service.inspect(id, { expectedVersion }, command);
        case 'resolve':
          return service.resolve(id, { expectedVersion, dispositions: [disposition] }, command);
      }
    });
  const expectNoEffects = (): void => {
    for (const effect of [
      repo.linesOf,
      repo.markReceived,
      repo.markInspected,
      repo.markResolved,
      repo.receiveLine,
      repo.insertDisposition,
      repo.insertTrackingEvent,
      enqueue,
      fence.complete,
    ]) {
      expect(effect).not.toHaveBeenCalled();
    }
  };
  return { invoke, locked, tx, repo, enqueue, fence, expectNoEffects };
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

  it('moves the requested shipment and records its tracking and outbox event once', async () => {
    const p = fixture(move);
    await expect(p.invoke()).resolves.toMatchObject({ organizationId, id, status: move.to });
    expect(p.repo[move.write]).toHaveBeenCalledTimes(1);
    expect(p.repo.insertTrackingEvent).toHaveBeenCalledTimes(1);
    expect(p.repo.insertTrackingEvent).toHaveBeenCalledWith(
      p.tx,
      expect.objectContaining({ organizationId, returnShipmentId: id, type: move.to }),
    );
    expect(p.enqueue).toHaveBeenCalledTimes(1);
    expect(p.enqueue).toHaveBeenCalledWith(
      p.tx,
      expect.objectContaining({
        organizationId,
        aggregateId: id,
        eventName: `RETURN_SHIPMENT_${move.to}`,
      }),
    );
    expect(p.fence.complete).toHaveBeenCalledTimes(1);
  });
});
