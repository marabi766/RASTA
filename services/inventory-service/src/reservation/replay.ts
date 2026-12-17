import { isDeepStrictEqual } from 'node:util';
import { RastaError } from '@rasta/nest-common';
import type { Acting } from '../access/access';
import type { StockMovement, StockReservation } from '../generated/prisma';
import {
  reservationBatchViewSchema,
  reservationViewSchema,
  type EndReservationDto,
  type ReserveStockDto,
} from './dto';
import { EXPIRY_ACTOR } from './expiry';
import type { ReservationRow } from './reservation.repository';
import { canMove, isDue } from './reservation.state-machine';
import { toReservationView } from './views';

interface Replay {
  acting: Acting;
  keyHash: string;
  movements: StockMovement[];
  stored: unknown;
}

const INITIAL_VERSION = 1;

function requireEvidence(valid: unknown): asserts valid {
  if (!valid) throw RastaError.internal('Stored reservation response could not be verified');
}

function verifyLifecycle(row: ReservationRow): void {
  requireEvidence(row.quantity > 0 && row.holderOrganizationId === row.organizationId);
  requireEvidence(row.expiresAt === null || row.expiresAt > row.createdAt);
  if (row.status === 'ACTIVE') {
    requireEvidence(
      row.version === INITIAL_VERSION &&
        row.endedAt === null &&
        row.endedBy === null &&
        row.updatedAt.getTime() === row.createdAt.getTime(),
    );
    return;
  }
  requireEvidence(
    canMove('ACTIVE', row.status) &&
      row.version === INITIAL_VERSION + 1 &&
      row.endedAt &&
      row.endedBy &&
      row.endedAt >= row.createdAt &&
      row.updatedAt.getTime() === row.endedAt.getTime(),
  );
  const due = isDue({ status: 'ACTIVE', expiresAt: row.expiresAt }, row.endedAt);
  requireEvidence(due === (row.status === 'EXPIRED') && (!due || row.endedBy === EXPIRY_ACTOR));
}

function verifyMovement(
  replay: Replay,
  row: ReservationRow,
  type: 'RESERVE' | 'RELEASE' | 'ISSUE',
): StockMovement {
  const movement = replay.movements.find((entry) => entry.stockItemId === row.stockItemId);
  requireEvidence(
    movement &&
      movement.type === type &&
      movement.organizationId === replay.acting.organizationId &&
      row.organizationId === replay.acting.organizationId &&
      movement.commandKeyHash === replay.keyHash &&
      movement.reservationId === row.id &&
      movement.warehouseId === row.warehouseId &&
      movement.sourceReference === row.orderReference &&
      movement.createdBy === replay.acting.userId &&
      movement.createdAt.getTime() ===
        (type === 'RESERVE' ? row.createdAt : row.endedAt)?.getTime() &&
      movement.reservedDelta === (type === 'RESERVE' ? row.quantity : -row.quantity) &&
      movement.onHandDelta === (type === 'ISSUE' ? -row.quantity : 0),
  );
  return movement;
}

export function verifyReserveReplay(
  replay: Replay,
  dto: ReserveStockDto,
  rows: StockReservation[],
): void {
  const first = rows[0];
  requireEvidence(
    first &&
      rows.length === dto.lines.length &&
      replay.movements.length === rows.length &&
      new Set(rows.map((row) => row.id)).size === rows.length,
  );
  requireEvidence(
    dto.holderOrganizationId === undefined ||
      dto.holderOrganizationId === replay.acting.organizationId,
  );
  const expiresAt = dto.expiresAt === undefined ? undefined : new Date(dto.expiresAt).getTime();
  const byItem = new Map(rows.map((row) => [row.stockItemId, row]));
  const reservations = dto.lines.map(({ stockItemId, quantity }) => {
    const row = byItem.get(stockItemId);
    requireEvidence(row);
    byItem.delete(stockItemId);
    verifyLifecycle(row);
    const movement = verifyMovement(replay, row, 'RESERVE');
    requireEvidence(
      row.quantity === quantity &&
        row.orderReference === (dto.orderReference ?? null) &&
        row.expiresAt?.getTime() === expiresAt &&
        row.createdBy === replay.acting.userId &&
        row.commandKeyHash === replay.keyHash &&
        row.createdCorrelationId === movement.correlationId &&
        row.warehouseId === first.warehouseId &&
        row.createdCorrelationId === first.createdCorrelationId &&
        row.createdAt.getTime() === first.createdAt.getTime(),
    );

    // Reserve returned the creation snapshot even if a later command or expiry ended the hold.
    return toReservationView({
      ...row,
      status: 'ACTIVE',
      version: INITIAL_VERSION,
      endedBy: null,
      endedAt: null,
      updatedAt: row.createdAt,
    });
  });
  requireEvidence(
    reservationBatchViewSchema.safeParse(replay.stored).success &&
      isDeepStrictEqual(replay.stored, { reservations }),
  );
}

export function verifyEndReplay(
  replay: Replay,
  kind: 'release' | 'issue',
  id: string,
  dto: EndReservationDto,
  row: ReservationRow,
): void {
  verifyLifecycle(row);
  requireEvidence(
    row.id === id &&
      row.endedBy === replay.acting.userId &&
      row.status === (kind === 'issue' ? 'CONSUMED' : 'RELEASED') &&
      (dto.expectedVersion === undefined || dto.expectedVersion === row.version - 1),
  );
  requireEvidence(replay.movements.length === 1);
  verifyMovement(replay, row, kind === 'issue' ? 'ISSUE' : 'RELEASE');
  requireEvidence(
    reservationViewSchema.safeParse(replay.stored).success &&
      isDeepStrictEqual(replay.stored, toReservationView(row)),
  );
}
