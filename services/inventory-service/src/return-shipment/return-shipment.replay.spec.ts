import { commandKeyHash } from '../shared/command';
import type { IdempotencyStore } from '../shared/idempotency';
import type { ReturnShipmentStatus, ReturnShipmentView } from './dto';
import {
  CREATE_RETURN_SHIPMENT_ENDPOINT,
  INSPECT_RETURN_SHIPMENT_ENDPOINT,
  RECEIVE_RETURN_SHIPMENT_ENDPOINT,
  RESOLVE_RETURN_SHIPMENT_ENDPOINT,
  ReturnShipmentController,
} from './return-shipment.controller';
import { ReturnShipmentService } from './return-shipment.service';

const headers = { 'idempotency-key': 'key-abcdefgh' };
const organizationId = 'owner';
const id = 'shipment';
const destinationWarehouseId = 'warehouse';
const terms = {
  destinationWarehouseId,
  buyerOrganizationId: 'buyer',
  returnRequestId: 'request',
  orderId: 'order',
  carrierName: 'carrier',
  carrierReference: 'reference',
};
const lines = [
  { orderLineId: 'a', productId: 'p', expectedQuantity: 3, receivedQuantity: 2 },
  { orderLineId: 'b', productId: 'q', expectedQuantity: 1, receivedQuantity: 0 },
];
const dispositions = [
  { orderLineId: 'a', disposition: 'REPAIR' as const, quantity: 1 },
  { orderLineId: 'a', disposition: 'RESTOCK' as const, quantity: 1 },
];
const steps = {
  IN_TRANSIT: [CREATE_RETURN_SHIPMENT_ENDPOINT, 1, 'dispatcher'],
  RECEIVED: [RECEIVE_RETURN_SHIPMENT_ENDPOINT, 2, 'receiver'],
  INSPECTED: [INSPECT_RETURN_SHIPMENT_ENDPOINT, 3, 'inspector'],
  RESOLVED: [RESOLVE_RETURN_SHIPMENT_ENDPOINT, 4, 'resolver'],
} as const;
const createdAt = new Date('2026-01-01Z');
const receivedAt = new Date('2026-01-02Z');
const inspectedAt = new Date('2026-01-03Z');
const resolvedAt = new Date('2026-01-04Z');
const inspectionNote = 'بررسی شد';
const inspectionReportDocumentId = 'report';

function fixture(status: ReturnShipmentStatus) {
  const [endpoint, version, userId] = steps[status];
  const commandHash = commandKeyHash(endpoint, headers['idempotency-key']);
  const at = [createdAt, receivedAt, inspectedAt, resolvedAt][version - 1]!;
  const row = {
    ...terms,
    id,
    organizationId,
    lineCount: lines.length,
    status: 'RESOLVED',
    version: 4,
    commandKeyHash: commandKeyHash(CREATE_RETURN_SHIPMENT_ENDPOINT, headers['idempotency-key']),
    createdAt,
    createdBy: 'dispatcher',
    receivedAt,
    receivedBy: 'receiver',
    inspectedAt,
    inspectedBy: 'inspector',
    inspectionNote,
    inspectionReportDocumentId,
    resolvedAt,
    resolvedBy: 'resolver',
    updatedAt: resolvedAt,
  };
  const event = {
    organizationId,
    commandKeyHash: commandHash,
    returnShipmentId: id,
    type: status,
    shipmentVersion: version,
    recordedBy: userId,
    occurredAt: at,
    recordedAt: at,
  };
  const receipt: ReturnShipmentView = {
    ...terms,
    id,
    organizationId,
    status,
    version,
    updatedAt: at.toISOString(),
    createdAt: createdAt.toISOString(),
    receivedAt: version >= 2 ? receivedAt.toISOString() : null,
    inspectedAt: version >= 3 ? inspectedAt.toISOString() : null,
    inspectionNote: version >= 3 ? inspectionNote : null,
    inspectionReportDocumentId: version >= 3 ? inspectionReportDocumentId : null,
    resolvedAt: version === 4 ? resolvedAt.toISOString() : null,
    lines:
      version === 1 ? lines.map((line) => ({ ...line, receivedQuantity: null })).reverse() : lines,
    dispositions: version === 4 ? [...dispositions].reverse() : [],
  };
  const tx = {
    returnTrackingEvent: { findFirst: jest.fn().mockResolvedValue(event) },
    returnShipment: { findFirst: jest.fn().mockResolvedValue(row) },
  };
  const repo = {
    findVisible: jest.fn().mockResolvedValue(row),
    inSnapshot: (read: (client: typeof tx) => Promise<void>): Promise<void> => read(tx),
    linesOf: jest.fn().mockResolvedValue(new Map([[id, lines]])),
    dispositionsOf: jest.fn().mockResolvedValue(new Map([[id, dispositions]])),
  };
  const access = {
    assertOperator: () => ({ organizationId, userId }),
    assertReturnShipmentReader: () => ({ organizationId, asDestination: true }),
  };
  const warehouse = { id: destinationWarehouseId, organizationId };
  const warehouses = { find: jest.fn().mockResolvedValue(warehouse) };
  const service = new ReturnShipmentService(
    ...([repo, warehouses, access, {}, {}, {}, {}] as unknown as ConstructorParameters<
      typeof ReturnShipmentService
    >),
  );
  const execute = jest.fn(
    async (_path, _request, _body, _status, _work, check: (stored: unknown) => Promise<void>) => {
      await check(receipt);
      return { result: receipt };
    },
  );
  const controller = new ReturnShipmentController(
    service,
    { execute } as unknown as IdempotencyStore,
    {
      RASTA_PROVINCE_PROFILE: JSON.stringify({
        provinceId: 'test',
        modules: ['parts', 'inventory', 'return-shipments'],
      }),
    },
  );
  const create = {
    ...terms,
    lines: lines
      .map(({ orderLineId, productId, expectedQuantity }) => ({
        orderLineId,
        productId,
        quantity: expectedQuantity,
      }))
      .reverse(),
  };
  const receive = {
    expectedVersion: 1,
    lines: lines
      .map(({ orderLineId, receivedQuantity }) => ({ orderLineId, receivedQuantity }))
      .reverse(),
  };
  const inspect = {
    expectedVersion: 2,
    note: inspectionNote,
    reportDocumentId: inspectionReportDocumentId,
  };
  const resolve = {
    expectedVersion: 3,
    dispositions: dispositions.map((d) => ({ ...d })).reverse(),
  };
  const retry = (target = id): Promise<ReturnShipmentView> => {
    switch (status) {
      case 'IN_TRANSIT':
        return controller.create(create, headers);
      case 'RECEIVED':
        return controller.receive(target, receive, headers);
      case 'INSPECTED':
        return controller.inspect(target, inspect, headers);
      case 'RESOLVED':
        return controller.resolve(target, resolve, headers);
    }
  };
  return {
    retry,
    receipt,
    row,
    event,
    tx,
    repo,
    warehouse,
    commandHash,
    create,
    receive,
    inspect,
    resolve,
    execute,
  };
}

const refused = {
  code: 'INTERNAL_ERROR',
  message: 'Stored return shipment response could not be verified',
};

describe.each(Object.keys(steps) as ReturnShipmentStatus[])('%s replay', (status) => {
  it('returns only the original receipt from a now resolved shipment', async () => {
    const { retry, receipt, tx, repo, commandHash } = fixture(status);
    await expect(retry()).resolves.toStrictEqual(receipt);
    expect(tx.returnTrackingEvent.findFirst).toHaveBeenCalledWith({
      where: { organizationId, commandKeyHash: commandHash },
    });
    expect(tx.returnShipment.findFirst).toHaveBeenCalledWith({ where: { organizationId, id } });
    expect(repo.dispositionsOf).toHaveBeenCalledTimes(status === 'RESOLVED' ? 1 : 0);
  });

  it.each([
    { id: 'substituted' },
    { status: 'INVALID' },
    { privateNote: 'hidden' },
    { organizationId: 'another' },
    { updatedAt: 'changed' },
    { carrierReference: 'other' },
    { lines: [{ ...lines[0], privateNote: 'hidden' }, lines[1]] },
  ])('refuses substituted or extended receipts %#', async (patch) => {
    const { retry, receipt } = fixture(status);
    Object.assign(receipt, patch);
    await expect(retry()).rejects.toMatchObject(refused);
  });

  it.each([
    { organizationId: 'another' },
    { commandKeyHash: 'unrelated' },
    { returnShipmentId: 'substituted' },
    { recordedBy: 'another' },
    { type: 'other' },
    { shipmentVersion: 0 },
    { occurredAt: new Date(0) },
  ])('requires the exact keyed tracking event %#', async (patch) => {
    const { retry, event } = fixture(status);
    Object.assign(event, patch);
    await expect(retry()).rejects.toMatchObject(refused);
  });

  it('fails closed without a tracking event', async () => {
    const { retry, tx } = fixture(status);
    tx.returnTrackingEvent.findFirst.mockResolvedValue(null);
    await expect(retry()).rejects.toMatchObject(refused);
  });

  it('rechecks the destination tenant in the snapshot', async () => {
    const { retry, warehouse } = fixture(status);
    warehouse.organizationId = 'another';
    await expect(retry()).rejects.toMatchObject(refused);
  });

  it('checks submitted terms independently of the stored result', async () => {
    const { retry, create, receive, inspect, resolve } = fixture(status);
    create.lines[0]!.productId = 'other';
    receive.lines[0]!.receivedQuantity = 1;
    inspect.reportDocumentId = 'other';
    resolve.dispositions[0]!.quantity = 2;
    await expect(retry()).rejects.toMatchObject(refused);
  });
});

it.each(['RECEIVED', 'INSPECTED', 'RESOLVED'] as const)(
  'binds %s to the route and predecessor version',
  async (status) => {
    const { retry, receive, inspect, resolve } = fixture(status);
    await expect(retry('another-visible-shipment')).rejects.toMatchObject(refused);
    receive.expectedVersion = inspect.expectedVersion = resolve.expectedVersion = 4;
    await expect(retry()).rejects.toMatchObject(refused);
  },
);

it('refuses later inspection content added to the receipt of goods', async () => {
  const { retry, receipt } = fixture('RECEIVED');
  receipt.inspectionNote = inspectionNote;
  await expect(retry()).rejects.toMatchObject(refused);
});

it('rejects a conflicting inspection actor even when the keyed event matches', async () => {
  const { retry, row } = fixture('INSPECTED');
  row.inspectedBy = 'other';
  await expect(retry()).rejects.toMatchObject(refused);
});

it.each([true, false])(
  'accepts an empty resolution only when nothing arrived (empty delivery %s)',
  async (empty) => {
    const { retry, resolve, repo, receipt } = fixture('RESOLVED');
    resolve.dispositions = [];
    receipt.dispositions = [];
    repo.dispositionsOf.mockResolvedValue(new Map([[id, []]]));
    if (empty) {
      receipt.lines = lines.map((line) => ({ ...line, receivedQuantity: 0 }));
      repo.linesOf.mockResolvedValue(new Map([[id, receipt.lines]]));
      await expect(retry()).resolves.toStrictEqual(receipt);
    } else {
      await expect(retry()).rejects.toMatchObject(refused);
    }
  },
);

it('refuses a sender before consulting completed keys', async () => {
  const { retry, row, execute } = fixture('INSPECTED');
  row.organizationId = 'another';
  await expect(retry()).rejects.toMatchObject({ code: 'FORBIDDEN' });
  expect(execute).not.toHaveBeenCalled();
});
