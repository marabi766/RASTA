import { ERROR_CODES } from '@rasta/contracts';
import type { EventDelivery, RequestContext } from '@rasta/nest-common';
import { PoisonEventError } from './intake';
import {
  decideShipmentIntake,
  type ShipmentCursor,
  type ShipmentIntakeDecision,
  type ShipmentScope,
} from './shipment-intake';

export interface ShipmentCursorTransaction {
  readonly current: ShipmentCursor | null;
  advance(next: ShipmentCursor): Promise<void>;
}

/**
 * Serialize read, decision and advance for (organizationId, shipmentId), including
 * concurrent first inserts. The adapter must constrain writes to the locked scope,
 * commit the advance and audit together, roll back on error and resolve after commit.
 */
export interface ShipmentCursorStore {
  transaction<T>(
    scope: ShipmentScope,
    work: (tx: ShipmentCursorTransaction) => Promise<T>,
  ): Promise<T>;
}

export type ShipmentIntakeOutcome =
  { readonly kind: 'ACCEPTED' } | Exclude<ShipmentIntakeDecision, { kind: 'ACCEPTED' }>;

/** Isolated from the dispatcher. GAP must remain eligible for redelivery. */
export class ShipmentIntakeCaller {
  constructor(private readonly cursors: ShipmentCursorStore) {}

  async handle(
    raw: unknown,
    delivery: EventDelivery,
    source: RequestContext | undefined,
  ): Promise<ShipmentIntakeOutcome> {
    const { scope, decide } = decideShipmentIntake(raw, delivery, source);
    try {
      return await this.cursors.transaction<ShipmentIntakeOutcome>(scope, async (tx) => {
        const decision = decide(tx.current);
        if (decision.kind !== 'ACCEPTED') return decision;
        await tx.advance(decision.cursor);
        return { kind: 'ACCEPTED' };
      });
    } catch (error) {
      if (error instanceof PoisonEventError) throw error;
      // Storage errors may include row data. Keep the error retryable and payload-free.
      throw new Error(`${ERROR_CODES.INTERNAL_ERROR}: Shipment cursor transaction failed`);
    }
  }
}
