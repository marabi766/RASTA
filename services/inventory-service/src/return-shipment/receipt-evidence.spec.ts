import {
  RETURN_SHIPMENT_AGGREGATE,
  type ReturnShipmentDispatchedPayload,
  type ReturnShipmentReceivedPayload,
} from '@rasta/contracts';
import { buildOutboxRow, runWithContext } from '@rasta/nest-common';
import { INVENTORY_TOPIC, SERVICE_NAME } from '../config/env';
import { DISPATCH_FENCE_CALLER, ReturnDispatchFenceService } from './dispatch-fence';

const ulid = '01JBQ0000000000000000000AB';
const organizationId = 'ORG-SUP';
const returnRequestId = 'RET_' + ulid;
const id = 'RSP_' + ulid;
const receivedAt = new Date(2000);
const shipment = {
  id,
  orderId: 'ORD_' + ulid,
  buyerOrganizationId: 'ORG-BUY',
  destinationWarehouseId: 'WHS_' + ulid,
  createdAt: new Date(1000),
  receivedAt,
  receivedBy: 'USR-OPERATOR',
  status: 'INSPECTED',
  version: 3,
  lineCount: 2,
};
const tracking = {
  id: 'RTK_' + ulid,
  recordedBy: shipment.receivedBy,
  occurredAt: receivedAt,
  recordedAt: receivedAt,
  correlationId: 'corr-receive',
};
const lines = [
  { orderLineId: 'OLN_1', productId: 'PRD_1', expectedQuantity: 3, receivedQuantity: 2 },
  { orderLineId: 'OLN_2', productId: 'PRD_2', expectedQuantity: 1, receivedQuantity: 0 },
];
const context = {
  requestId: 'req',
  startedAt: 0,
  roles: [],
  organizationIds: [organizationId],
  correlationId: tracking.correlationId,
};

function fixture(change: Partial<ReturnShipmentReceivedPayload> = {}) {
  const row = runWithContext(
    { ...context, authType: 'USER', userId: tracking.recordedBy, organizationId },
    () =>
      buildOutboxRow(
        {
          eventId: ulid,
          eventName: 'RETURN_SHIPMENT_RECEIVED',
          aggregateType: RETURN_SHIPMENT_AGGREGATE,
          aggregateId: id,
          topic: INVENTORY_TOPIC,
          organizationId,
          partitionKey: id,
          streamKey: id,
          streamSeq: 2,
          occurredAt: receivedAt,
          payload: {
            returnRequestId,
            returnShipmentId: id,
            organizationId,
            orderId: shipment.orderId,
            buyerOrganizationId: shipment.buyerOrganizationId,
            destinationWarehouseId: shipment.destinationWarehouseId,
            trackingEventId: tracking.id,
            returnShipmentVersion: 2,
            receivedBy: shipment.receivedBy,
            receivedAt: receivedAt.toISOString(),
            lines,
            ...change,
          } satisfies ReturnShipmentReceivedPayload,
        },
        { producer: SERVICE_NAME },
      ),
  );
  const stored = { ...row, streamSeq: 2n };
  const tx = {
    returnShipment: {
      findFirst: jest.fn(({ where }: { where: { organizationId: string } }): unknown =>
        where.organizationId === organizationId ? shipment : null,
      ),
    },
    returnTrackingEvent: { findFirst: jest.fn().mockResolvedValue(tracking) },
    returnShipmentLine: { findMany: jest.fn().mockResolvedValue([...lines].reverse()) },
    outboxMessage: { findMany: jest.fn().mockResolvedValue([stored]) },
  };
  const inSnapshot = jest.fn((work: (client: typeof tx) => Promise<unknown>) => work(tx));
  const publisher = { enqueue: jest.fn() };
  const service = new ReturnDispatchFenceService(
    {} as never,
    { inSnapshot } as never,
    publisher as never,
    {} as never,
  );
  const read = (
    scope?: string,
    callerService = DISPATCH_FENCE_CALLER,
    authType: 'USER' | 'SERVICE' = 'SERVICE',
    request = returnRequestId,
    includeDispatch = false,
  ) =>
    runWithContext(
      { ...context, authType, callerService, ...(scope ? { organizationId: scope } : {}) },
      () => service.receiptEvidence(request, includeDispatch),
    );
  return { read, stored, tx, publisher, inSnapshot };
}

describe('immutable return receipt evidence', () => {
  it('requires the signed supplier, marketplace caller and a valid request before reading', async () => {
    const f = fixture();
    await expect(f.read()).rejects.toMatchObject({ code: 'SERVICE_TENANT_CONTEXT_INVALID' });
    await expect(f.read(organizationId, 'other-service')).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await expect(f.read(organizationId, DISPATCH_FENCE_CALLER, 'USER')).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await expect(
      f.read(organizationId, DISPATCH_FENCE_CALLER, 'SERVICE', 'invalid'),
    ).rejects.toThrow();
    expect(f.inSnapshot).not.toHaveBeenCalled();
  });

  it('cannot distinguish a foreign shipment from a missing one', async () => {
    const { read, tx } = fixture();
    await expect(read('ORG-other')).resolves.toEqual({ receipt: null });
    expect(tx.returnShipment.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { organizationId: 'ORG-other', returnRequestId },
      }),
    );
    expect(tx.returnTrackingEvent.findFirst).not.toHaveBeenCalled();
    expect(tx.outboxMessage.findMany).not.toHaveBeenCalled();
  });

  it('returns the original cause and exact short and zero lines on repeat reads without publishing', async () => {
    const { read, stored, tx, publisher } = fixture();
    const expected = {
      receipt: { dispatchedAt: shipment.createdAt.toISOString(), event: stored.payload },
    };
    await expect(read(organizationId)).resolves.toStrictEqual(expected);
    await expect(read(organizationId)).resolves.toStrictEqual(expected);
    const scope = { organizationId, returnShipmentId: id };
    expect(tx.returnTrackingEvent.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { ...scope, type: 'RECEIVED', shipmentVersion: 2 },
      }),
    );
    expect(tx.returnShipmentLine.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: scope }),
    );
    expect(tx.outboxMessage.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          organizationId,
          aggregateId: id,
          eventName: 'RETURN_SHIPMENT_RECEIVED',
        }),
      }),
    );
    expect(publisher.enqueue).not.toHaveBeenCalled();
  });

  it('never synthesizes an event from a dispatch, an empty history or a purged outbox', async () => {
    const { read, tx } = fixture();
    tx.returnShipment.findFirst.mockReturnValueOnce({ ...shipment, receivedAt: null });
    await expect(read(organizationId)).resolves.toEqual({ receipt: null });
    tx.returnTrackingEvent.findFirst.mockResolvedValueOnce(null);
    await expect(read(organizationId)).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    tx.outboxMessage.findMany.mockResolvedValueOnce([]);
    await expect(read(organizationId)).resolves.toEqual({ receipt: null });
  });

  it.each([
    { organizationId: 'ORG-other' },
    { buyerOrganizationId: 'ORG-other' },
    { orderId: 'ORD_' + ulid.slice(0, -1) + 'C' },
    { trackingEventId: 'RTK_' + ulid.slice(0, -1) + 'C' },
    { receivedBy: 'USR-other' },
    { receivedAt: new Date(2001).toISOString() },
    { lines: lines.slice(0, 1) },
    { lines: lines.map((line) => ({ ...line, productId: 'PRD_2' })) },
    { lines: lines.map((line) => ({ ...line, expectedQuantity: line.expectedQuantity + 1 })) },
    { lines: lines.map((line) => ({ ...line, receivedQuantity: 1 })) },
  ])('refuses a delivery that contradicts physical evidence (%#)', async (change) => {
    await expect(fixture(change).read(organizationId)).rejects.toMatchObject({
      code: 'INTERNAL_ERROR',
    });
  });

  it('refuses conflicting provenance, ambiguous delivery or incomplete receipt lines', async () => {
    const { read, tx, stored } = fixture();
    for (const change of [
      { id: 'unverified' },
      { headers: {} },
      { correlationId: 'other' },
      { streamSeq: 3n },
    ]) {
      tx.outboxMessage.findMany.mockResolvedValueOnce([{ ...stored, ...change }]);
      await expect(read(organizationId)).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    }
    tx.outboxMessage.findMany.mockResolvedValueOnce([stored, stored]);
    await expect(read(organizationId)).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    tx.returnShipmentLine.findMany.mockResolvedValueOnce(lines.slice(0, 1));
    await expect(read(organizationId)).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
  });
});

function reservedFixture(change: Partial<ReturnShipmentDispatchedPayload> = {}) {
  const f = fixture();
  const reserved = {
    ...shipment,
    dispatchReservationId: 'RDR_' + ulid,
    createdBy: 'USR-SENDER',
    createdCorrelationId: 'corr-dispatch',
    commandKeyHash: 'dispatch-hash',
  };
  const dispatchTracking = {
    id: 'RTK_' + ulid.slice(0, -1) + 'C',
    occurredAt: reserved.createdAt,
    recordedAt: reserved.createdAt,
    recordedBy: reserved.createdBy,
    correlationId: reserved.createdCorrelationId,
    commandKeyHash: reserved.commandKeyHash,
  };
  const row = runWithContext(
    {
      ...context,
      authType: 'USER',
      userId: reserved.createdBy,
      organizationId,
      correlationId: reserved.createdCorrelationId,
    },
    () =>
      buildOutboxRow(
        {
          eventId: ulid.slice(0, -1) + 'D',
          eventName: 'RETURN_SHIPMENT_DISPATCHED',
          aggregateType: RETURN_SHIPMENT_AGGREGATE,
          aggregateId: id,
          topic: INVENTORY_TOPIC,
          organizationId,
          partitionKey: id,
          streamKey: id,
          streamSeq: 1,
          occurredAt: reserved.createdAt,
          payload: {
            returnRequestId,
            returnShipmentId: id,
            organizationId,
            orderId: shipment.orderId,
            buyerOrganizationId: shipment.buyerOrganizationId,
            destinationWarehouseId: shipment.destinationWarehouseId,
            trackingEventId: dispatchTracking.id,
            returnShipmentVersion: 1,
            dispatchedBy: reserved.createdBy,
            dispatchedAt: reserved.createdAt.toISOString(),
            lines: lines.map(({ orderLineId, productId, expectedQuantity }) => ({
              orderLineId,
              productId,
              expectedQuantity,
            })),
            ...change,
          } satisfies ReturnShipmentDispatchedPayload,
        },
        { producer: SERVICE_NAME },
      ),
  );
  const dispatch = { ...row, streamSeq: 1n };
  const deliveries = [dispatch];
  f.tx.returnShipment.findFirst.mockImplementation(({ where }) =>
    where.organizationId === organizationId ? reserved : null,
  );
  f.tx.returnTrackingEvent.findFirst.mockImplementation(({ where }: { where: { type: string } }) =>
    where.type === 'IN_TRANSIT' ? dispatchTracking : tracking,
  );
  f.tx.outboxMessage.findMany.mockImplementation(({ where }: { where: { eventName: string } }) =>
    where.eventName === 'RETURN_SHIPMENT_DISPATCHED' ? deliveries : [f.stored],
  );
  const readBoth = (scope = organizationId) =>
    f.read(scope, DISPATCH_FENCE_CALLER, 'SERVICE', returnRequestId, true);
  return { ...f, readBoth, reserved, dispatch, deliveries, dispatchTracking };
}

describe('reserved return dispatch and receipt evidence', () => {
  it('binds distinct original deliveries to one tenant, reservation and shipment snapshot', async () => {
    const f = reservedFixture();
    await expect(f.readBoth()).resolves.toStrictEqual({
      receipt: {
        dispatchedAt: shipment.createdAt.toISOString(),
        event: f.stored.payload,
        dispatch: { reservationId: f.reserved.dispatchReservationId, event: f.dispatch.payload },
      },
    });
    expect(f.inSnapshot).toHaveBeenCalledTimes(1);
    expect(f.tx.returnTrackingEvent.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { organizationId, returnShipmentId: id, type: 'IN_TRANSIT', shipmentVersion: 1 },
      }),
    );
    expect(f.tx.outboxMessage.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          organizationId,
          aggregateId: id,
          eventName: 'RETURN_SHIPMENT_DISPATCHED',
        }),
      }),
    );
    await expect(f.readBoth('ORG-other')).resolves.toStrictEqual({ receipt: null });
    expect(f.tx.outboxMessage.findMany).toHaveBeenCalledTimes(2);
    expect(f.publisher.enqueue).not.toHaveBeenCalled();
  });

  it('fails closed without a single original dispatch and preserves receipt-only reads', async () => {
    const f = reservedFixture();
    f.deliveries.push(f.dispatch);
    await expect(f.readBoth()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    f.deliveries.length = 0;
    await expect(f.readBoth()).resolves.toStrictEqual({ receipt: null });
    await expect(f.read(organizationId)).resolves.toStrictEqual({
      receipt: { dispatchedAt: shipment.createdAt.toISOString(), event: f.stored.payload },
    });
    expect(f.publisher.enqueue).not.toHaveBeenCalled();
  });

  it('rejects dispatch tracking from a different command', async () => {
    const f = reservedFixture();
    f.dispatchTracking.commandKeyHash = 'different';
    await expect(f.readBoth()).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
  });

  it.each([
    { organizationId: 'ORG-other' },
    { buyerOrganizationId: 'ORG-other' },
    { destinationWarehouseId: 'WHS_' + ulid.slice(0, -1) + 'C' },
    { trackingEventId: tracking.id },
    { dispatchedBy: shipment.receivedBy },
    { dispatchedAt: receivedAt.toISOString() },
    { lines: [{ orderLineId: 'OLN_1', productId: 'PRD_1', expectedQuantity: 3 }] },
    {
      lines: lines.map(({ orderLineId, productId, expectedQuantity }) => ({
        orderLineId,
        productId,
        expectedQuantity: expectedQuantity + 1,
      })),
    },
    {
      lines: lines.map(({ orderLineId, expectedQuantity }) => ({
        orderLineId,
        productId: 'PRD_2',
        expectedQuantity,
      })),
    },
  ])('rejects a conflicting original dispatch (%#)', async (change) => {
    await expect(reservedFixture(change).readBoth()).rejects.toMatchObject({
      code: 'INTERNAL_ERROR',
    });
  });
});
