import { ID_PREFIXES, ULID_REGEX } from '@rasta/contracts';
import { errorCode, expect, idempotencyKey, test, until, type Actor } from '../../src/api';
import { ORG } from '../../src/env';
import { publishedOffer, qualifySeller } from './seller';

const initialStock = 7;
const quantity = 2;
const workflowTimeoutMs = 30_000;

/** Validate opaque references before using them in a path, without logging response bodies. */
function reference(value: unknown, prefix: string): string {
  const start = `${prefix}_`;
  if (
    typeof value !== 'string' ||
    !value.startsWith(start) ||
    !ULID_REGEX.test(value.slice(start.length))
  ) {
    throw new Error(`Expected a ${prefix} identifier`);
  }
  return value;
}

interface OrderProgress {
  id: string;
  status: string;
  economicTransactionId: string | null;
  economicSettlementId: string | null;
  receiptConfirmedAt: string | null;
  trackingReference?: string;
}

async function waitForOrder(
  buyer: Actor,
  orderId: string,
  status: 'FUNDS_HELD' | 'COMPLETED',
): Promise<OrderProgress> {
  return until(
    `order ${orderId} to reach ${status}`,
    async () => {
      const response = await buyer.get(`/v1/orders/${orderId}`);
      const order = response.body as OrderProgress;
      return response.status === 200 && order.id === orderId && order.status === status
        ? order
        : undefined;
    },
    workflowTimeoutMs,
  );
}

async function confirmedPartsOrder(
  buyer: Actor,
  seller: Actor,
): Promise<{ orderId: string; productId: string; transactionId: string }> {
  const { offerId, offerVersion } = await publishedOffer(seller);
  const placed = await buyer.post('/v1/orders', {
    idempotencyKey: idempotencyKey('order'),
    body: { lines: [{ offerId, offerVersion, quantity }] },
  });
  expect(placed.status).toBe(201);
  const orderId = reference((placed.body as { id: string }).id, ID_PREFIXES.order);
  const held = await waitForOrder(buyer, orderId, 'FUNDS_HELD');
  const transactionId = reference(held.economicTransactionId, ID_PREFIXES.transaction);
  expect(held.economicSettlementId).toBeNull();

  const confirmed = await seller.post(`/v1/orders/${orderId}/confirm`, {
    idempotencyKey: idempotencyKey('confirm'),
  });
  expect(confirmed.status).toBe(200);
  const order = confirmed.body as OrderProgress & {
    buyerOrganizationId: string;
    supplierOrganizationId: string;
    lines: { offerId: string; offerVersion: number; productId: string; quantity: number }[];
  };
  expect(order.id).toBe(orderId);
  expect(order.status).toBe('CONFIRMED');
  expect(order.buyerOrganizationId).toBe(ORG.a);
  expect(order.supplierOrganizationId).toBe(ORG.b);
  expect(order.lines.length).toBe(1);
  const [line] = order.lines;
  expect(line?.offerId).toBe(offerId);
  expect(line?.offerVersion).toBe(offerVersion);
  expect(line?.quantity).toBe(quantity);
  const productId = reference(line?.productId, ID_PREFIXES.product);
  return { orderId, productId, transactionId };
}

test('only explicit issue moves stock out, once through shipment and buyer receipt', async ({
  tenantA: buyer,
  tenantB: seller,
  systemAdmin,
}) => {
  await qualifySeller(seller, systemAdmin);
  const { orderId, productId, transactionId } = await confirmedPartsOrder(buyer, seller);
  const orderPath = `/v1/orders/${orderId}`;

  // The offer's available quantity and physical warehouse stock are independent.
  const warehouse = await seller.post('/v1/warehouses', {
    idempotencyKey: idempotencyKey('warehouse'),
    body: { name: 'انبار آزمایشی قطعات' },
  });
  expect(warehouse.status).toBe(201);
  const warehouseId = reference((warehouse.body as { id: string }).id, ID_PREFIXES.warehouse);
  const received = await seller.post('/v1/stock/receipts', {
    idempotencyKey: idempotencyKey('stock-receipt'),
    body: { warehouseId, productId, quantity: initialStock },
  });
  expect(received.status).toBe(201);
  const { stockItem, movement } = received.body as {
    stockItem: { id: string };
    movement: { id: string };
  };
  const stockItemId = reference(stockItem.id, 'SKI');
  const item = { id: stockItemId, organizationId: ORG.b, warehouseId, productId };
  expect(stockItem).toMatchObject({
    ...item,
    onHandQuantity: initialStock,
    reservedQuantity: 0,
    version: 1,
  });

  const reservationsPath = '/v1/stock/reservations';
  const reserved = await seller.post(reservationsPath, {
    idempotencyKey: idempotencyKey('reserve'),
    body: { orderReference: orderId, lines: [{ stockItemId, quantity }] },
  });
  expect(reserved.status).toBe(201);
  const { reservations } = reserved.body as { reservations: { id: string }[] };
  expect(reservations.length).toBe(1);
  const reservationId = reference(reservations[0]?.id, 'SRV');
  const reservation = {
    id: reservationId,
    organizationId: ORG.b,
    holderOrganizationId: ORG.b,
    warehouseId,
    stockItemId,
    orderReference: orderId,
    quantity,
  };
  const active = { ...reservation, status: 'ACTIVE', version: 1 };
  expect(reservations[0]).toMatchObject(active);
  const reservationPath = `${reservationsPath}/${reservationId}`;
  const issuePath = `${reservationPath}/issue`;
  const issue = {
    idempotencyKey: idempotencyKey('issue'),
    body: { expectedVersion: active.version },
  };

  // An order party has no authority over the other organization's stock, even with its key.
  const expectForeignRefusal = async (key: string): Promise<void> => {
    const denied = await buyer.post(issuePath, { ...issue, idempotencyKey: key });
    expect(denied.status).toBe(404);
    expect(errorCode(denied.body)).toBe('NOT_FOUND');
  };
  await expectForeignRefusal(idempotencyKey('foreign-issue'));
  const unchanged = await seller.get(reservationPath);
  expect(unchanged.status).toBe(200);
  expect(unchanged.body).toMatchObject(active);
  const stockPath = `/v1/stock/${stockItemId}`;
  const before = await seller.get(stockPath);
  expect(before.status).toBe(200);
  expect(before.body).toMatchObject({
    ...item,
    onHandQuantity: initialStock,
    reservedQuantity: quantity,
    availableQuantity: initialStock - quantity,
    version: 2,
  });

  const consumed = { ...reservation, status: 'CONSUMED', version: 2 };
  const issued = await seller.post(issuePath, issue);
  expect(issued.status).toBe(200);
  expect(issued.body).toMatchObject(consumed);

  // Check every movement as well as the balance so a second issue and a compensating
  // adjustment cannot cancel each other out. Compare by ledger version, independent of timestamps.
  const checkIssuedStock = async (stage: string): Promise<string[]> => {
    const stock = await seller.get(stockPath);
    expect(stock.status, stage).toBe(200);
    expect(stock.body, stage).toMatchObject({
      ...item,
      onHandQuantity: initialStock - quantity,
      reservedQuantity: 0,
      availableQuantity: initialStock - quantity,
      version: 3,
    });
    const page = await seller.get(`/v1/stock/movements?stockItemId=${stockItemId}`);
    expect(page.status, stage).toBe(200);
    const { items, hasMore } = page.body as {
      items: { id: string; itemVersion: number }[];
      hasMore: boolean;
    };
    expect(hasMore, stage).toBe(false);
    expect(items.length, stage).toBe(3);
    const linked = { stockItemId, warehouseId, reservationId, sourceReference: orderId };
    items.sort((a, b) => a.itemVersion - b.itemVersion);
    expect(items, stage).toMatchObject([
      {
        id: movement.id,
        stockItemId,
        warehouseId,
        type: 'RECEIPT',
        itemVersion: 1,
        onHandDelta: initialStock,
        reservedDelta: 0,
      },
      { ...linked, type: 'RESERVE', itemVersion: 2, onHandDelta: 0, reservedDelta: quantity },
      {
        ...linked,
        type: 'ISSUE',
        itemVersion: 3,
        onHandDelta: -quantity,
        reservedDelta: -quantity,
        onHandAfter: initialStock - quantity,
        reservedAfter: 0,
      },
    ]);
    return items.map(({ id }) => reference(id, 'SMV'));
  };
  const movementIds = await checkIssuedStock('issue');
  expect(new Set(movementIds).size).toBe(movementIds.length);
  const replay = await seller.post(issuePath, issue);
  expect(replay.status).toBe(200);
  expect(replay.body).toMatchObject(consumed);
  expect(await checkIssuedStock('issue replay')).toEqual(movementIds);
  await expectForeignRefusal(issue.idempotencyKey);
  const duplicate = await seller.post(issuePath, {
    ...issue,
    idempotencyKey: idempotencyKey('second-issue'),
  });
  expect(duplicate.status).toBe(409);
  expect(errorCode(duplicate.body)).toBe('INVALID_STATE_TRANSITION');
  expect(await checkIssuedStock('refused issues')).toEqual(movementIds);

  const shipment = {
    originWarehouseId: warehouseId,
    consigneeOrganizationId: ORG.a,
    orderReference: orderId,
  };
  const created = await seller.post('/v1/shipments', {
    idempotencyKey: idempotencyKey('shipment'),
    body: { ...shipment, legs: [{ carrierName: 'حمل آزمایشی قطعات' }] },
  });
  expect(created.status).toBe(201);
  const shipmentId = reference((created.body as { id: string }).id, ID_PREFIXES.shipment);
  const shipmentPath = `/v1/shipments/${shipmentId}`;
  const consignment = { ...shipment, id: shipmentId, organizationId: ORG.b };
  expect(created.body).toMatchObject({ ...consignment, status: 'CREATED', version: 1 });
  const dispatched = await seller.post(`${shipmentPath}/dispatch`, {
    idempotencyKey: idempotencyKey('dispatch'),
    body: { expectedVersion: 1 },
  });
  expect(dispatched.status).toBe(200);
  expect(dispatched.body).toMatchObject({ ...consignment, status: 'DISPATCHED', version: 2 });
  const fulfilled = await seller.post(`${orderPath}/fulfill`, {
    idempotencyKey: idempotencyKey('fulfill'),
    body: { trackingReference: shipmentId },
  });
  expect(fulfilled.status).toBe(200);
  expect((fulfilled.body as OrderProgress).status).toBe('AWAITING_RECEIPT_CONFIRMATION');
  expect(await checkIssuedStock('dispatch and fulfillment')).toEqual(movementIds);

  const delivered = await seller.post(`${shipmentPath}/deliver`, {
    idempotencyKey: idempotencyKey('deliver'),
    body: { expectedVersion: 2 },
  });
  expect(delivered.status).toBe(200);
  expect(delivered.body).toMatchObject({ ...consignment, status: 'DELIVERED', version: 3 });
  const inbound = await buyer.get(shipmentPath);
  expect(inbound.status).toBe(200);
  expect(inbound.body).toMatchObject({ ...consignment, status: 'DELIVERED', version: 3 });
  expect(await checkIssuedStock('delivery')).toEqual(movementIds);

  // Delivery alone cannot acknowledge receipt or authorize settlement.
  const pending = await buyer.get(orderPath);
  expect(pending.status).toBe(200);
  const waiting = pending.body as OrderProgress;
  expect(waiting.id).toBe(orderId);
  expect(waiting.trackingReference).toBe(shipmentId);
  expect(waiting.status).toBe('AWAITING_RECEIPT_CONFIRMATION');
  expect(waiting.receiptConfirmedAt).toBeNull();
  expect(waiting.economicSettlementId).toBeNull();
  const receipt = await buyer.post(`${orderPath}/confirm-receipt`, {
    idempotencyKey: idempotencyKey('buyer-receipt'),
    body: {},
  });
  expect(receipt.status).toBe(200);
  expect((receipt.body as OrderProgress).status).toBe('RECEIPT_CONFIRMED');
  const completed = await waitForOrder(buyer, orderId, 'COMPLETED');
  expect(completed.receiptConfirmedAt).toBeTruthy();
  expect(completed.economicTransactionId === transactionId).toBe(true);
  reference(completed.economicSettlementId, 'STL');
  expect(await checkIssuedStock('buyer receipt and completion')).toEqual(movementIds);
});
