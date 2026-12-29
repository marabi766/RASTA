import type { StockReservation } from '@/server/inventory-reservations';

export const RESERVATION_TARGET = 'inventory-reservation-target';
export const RESERVATION_ACTION_FIELD = 'reservationAction';
export const RESERVATION_ID_FIELD = 'reservationId';

export interface ReservationForms {
  lookup: string;
  choices: readonly {
    stockItemId: string;
    productId: string;
    availableQuantity: number;
    token: string;
  }[];
}

export type ReservationResult =
  | { kind: 'REFUSED'; message: string }
  | { kind: 'UNCONFIRMED'; retryAfterSeconds?: number }
  | {
      kind: 'CONFIRMED';
      id: string;
      stockItemId: string;
      quantity: number;
      status: StockReservation['status'] | 'UNVERIFIED';
      ends: { issue: string; release: string } | null;
    };
