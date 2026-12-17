import type { ExtendedPrismaClient, PrismaService } from '../prisma/prisma.service';
import { ShipmentRepository, type TrackingEventRow } from './shipment.repository';

const input = {
  id: 'tracking-sample',
  organizationId: 'owner-sample',
  shipmentId: 'shipment-sample',
  type: 'DISPATCHED',
  shipmentVersion: 2,
  at: new Date('2026-10-15T10:00:00.123Z'),
  actor: 'operator-sample',
  correlationId: 'req-sample-correlation',
  commandKeyHash: 'sample-command',
} as const;

const row: TrackingEventRow = {
  id: input.id,
  shipmentId: input.shipmentId,
  type: input.type,
  shipmentVersion: input.shipmentVersion,
  occurredAt: new Date(input.at),
  recordedAt: new Date(input.at),
};

function insert(
  rows: unknown[],
  command: Parameters<ShipmentRepository['insertTrackingEvent']>[1] = input,
): Promise<TrackingEventRow> {
  const tx = { $queryRaw: jest.fn().mockResolvedValue(rows) } as unknown as ExtendedPrismaClient;
  return new ShipmentRepository({} as PrismaService).insertTrackingEvent(tx, command);
}

describe('ShipmentRepository.insertTrackingEvent', () => {
  it.each([
    { type: 'CREATED', shipmentVersion: 1 },
    { type: 'DISPATCHED', shipmentVersion: 2 },
    { type: 'DELIVERED', shipmentVersion: 3 },
  ] as const)('returns the verified $type row', async (step) => {
    const stored = { ...row, ...step };
    await expect(insert([stored], { ...input, ...step })).resolves.toEqual(stored);
  });

  const later = new Date(input.at.getTime() + 1);
  it.each([
    { reason: 'missing row', rows: [] },
    { reason: 'duplicate rows', rows: [row, { ...row }] },
    { reason: 'different generated ID', rows: [{ ...row, id: 'other-tracking' }] },
    { reason: 'different shipment', rows: [{ ...row, shipmentId: 'other-shipment' }] },
    { reason: 'different type', rows: [{ ...row, type: 'DELIVERED' }] },
    { reason: 'different version', rows: [{ ...row, shipmentVersion: 3 }] },
    { reason: 'different occurrence time', rows: [{ ...row, occurredAt: later }] },
    { reason: 'different recording time', rows: [{ ...row, recordedAt: later }] },
    { reason: 'missing occurrence time', rows: [{ ...row, occurredAt: null }] },
    { reason: 'malformed recording time', rows: [{ ...row, recordedAt: input.at.toISOString() }] },
  ])('rejects $reason before publication', async ({ rows }) => {
    await expect(insert(rows)).rejects.toMatchObject({
      code: 'INTERNAL_ERROR',
      message: 'Shipment tracking event could not be verified',
    });
  });
});
