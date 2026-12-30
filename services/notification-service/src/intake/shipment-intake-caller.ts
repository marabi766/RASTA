import { ERROR_CODES } from '@rasta/contracts';
import type { EventDelivery, RequestContext } from '@rasta/nest-common';
import { PoisonEventError } from './intake';
import type { ShipmentDispatchNotice } from './shipment-dispatch';
import {
  decideShipmentIntake,
  type ShipmentCursor,
  type ShipmentIntakeDecision,
  type ShipmentProvenance,
  type ShipmentScope,
} from './shipment-intake';

export interface ShipmentCursorTransaction {
  readonly current: ShipmentCursor | null;
  advance(next: ShipmentCursor, provenance: ShipmentProvenance): Promise<void>;
  stageDispatch(notice: ShipmentDispatchNotice): Promise<void>;
}

/**
 * Serialize read, decision and advance for (organizationId, shipmentId), including
 * concurrent first inserts. Constrain the cursor to the locked owner and shipment,
 * the pending intent to its consignee. Commit both with the audit, roll back on
 * error and resolve after commit. No recipient lookup or sending in this transaction.
 */
export interface ShipmentCursorStore {
  transaction<T>(
    scope: ShipmentScope,
    work: (tx: ShipmentCursorTransaction) => Promise<T>,
  ): Promise<T>;
}

export type ShipmentIntakeOutcome =
  { readonly kind: 'ACCEPTED' } | Exclude<ShipmentIntakeDecision, { kind: 'ACCEPTED' }>;

/** GAP must remain eligible for redelivery. */
export class ShipmentIntakeCaller {
  constructor(private readonly cursors: ShipmentCursorStore) {}

  async handle(
    raw: unknown,
    delivery: EventDelivery,
    source: RequestContext | undefined,
  ): Promise<ShipmentIntakeOutcome> {
    const { scope, decide, provenance } = decideShipmentIntake(raw, delivery, source);
    try {
      return await this.cursors.transaction<ShipmentIntakeOutcome>(scope, async (tx) => {
        const decision = decide(tx.current);
        if (decision.kind !== 'ACCEPTED') return decision;
        await tx.advance(decision.cursor, provenance);
        if (decision.dispatch) await tx.stageDispatch(decision.dispatch);
        return { kind: 'ACCEPTED' };
      });
    } catch (error) {
      if (error instanceof PoisonEventError) throw error;
      // Storage errors may include row data. Keep the error retryable and payload-free.
      throw new Error(`${ERROR_CODES.INTERNAL_ERROR}: Shipment cursor transaction failed`);
    }
  }
}
