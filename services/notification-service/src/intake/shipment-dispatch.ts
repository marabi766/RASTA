import type { EventEnvelope } from '@rasta/contracts';
import type { EventDelivery } from '@rasta/nest-common';
import { SHIPMENT_DISPATCHED_RULE as dispatchRule, type ActiveRules } from '../rules/rules';
import { decideIntake, POISON_REASONS, PoisonEventError, type RoutedIntent } from './intake';

/** Pending resolution against fresh consignee memberships and scoped IN_APP consent. */
export interface ShipmentDispatchNotice extends RoutedIntent {
  readonly channel: 'IN_APP';
}

const dispatchRules: ActiveRules = new Map([[dispatchRule.eventName, dispatchRule]]);

export function shipmentDispatchNotice(
  event: EventEnvelope,
  delivery: EventDelivery,
  consigneeOrganizationId: string,
): ShipmentDispatchNotice {
  const result = decideIntake(event, delivery, dispatchRules);
  if (
    result.kind !== 'INTENT' ||
    result.additional ||
    result.intent.organizationId !== consigneeOrganizationId
  ) {
    throw new PoisonEventError(POISON_REASONS.TENANT_MISMATCH, 'Invalid shipment recipient');
  }
  return { channel: 'IN_APP', rule: result.rule, intent: result.intent };
}
