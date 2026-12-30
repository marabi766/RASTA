import type { EventEnvelope } from '@rasta/contracts';
import { ulid } from 'ulid';

export const inventoryDelivery = { topic: 'rasta.inventory.v1', partition: 0 };

// Synthetic inventory v1 reservation expiry. The stream belongs to the item.
interface StockReleased {
  stockItemId: string;
  warehouseId: string;
  productId: string;
  organizationId: string;
  movementId: string;
  itemVersion: number;
  onHandAfter: number;
  reservedAfter: number;
  reservationId: string;
  holderOrganizationId: string;
  orderReference: string | null;
  quantity: number;
  reason: 'EXPIRED' | 'RELEASED';
  releasedBy: string | null;
  releasedAt: string;
}

export function stockReleased(
  organizationId: string,
  stockItemId = 'SKI_' + ulid(),
): EventEnvelope<StockReleased> {
  const releasedAt = '2026-11-02T08:00:00.000Z';
  return {
    eventId: ulid(),
    eventName: 'STOCK_RELEASED',
    eventVersion: 1,
    occurredAt: releasedAt,
    producer: 'inventory-service',
    producerVersion: '0.1.0',
    tenantId: organizationId,
    correlationId: 'COR_' + ulid(),
    aggregateType: 'StockItem',
    aggregateId: stockItemId,
    streamKey: stockItemId,
    streamSeq: 5,
    actor: { type: 'SERVICE', id: 'inventory-service' },
    payload: {
      stockItemId,
      warehouseId: 'WHS_' + ulid(),
      productId: 'PRD_' + ulid(),
      organizationId,
      movementId: 'SMV_' + ulid(),
      itemVersion: 5,
      onHandAfter: 50000,
      reservedAfter: 53,
      reservationId: 'SRV_' + ulid(),
      holderOrganizationId: organizationId,
      orderReference: 'ORD_' + ulid(),
      quantity: 23719,
      reason: 'EXPIRED',
      releasedBy: null,
      releasedAt,
    },
  };
}
