import {
  INVENTORY_SHIPMENT_EVENTS,
  SHIPMENT_AGGREGATE,
  shipmentDispatchedPayloadSchema,
  type EventEnvelope,
  type ShipmentDispatchedPayload,
} from '@rasta/contracts';
import type { EventDelivery } from '@rasta/nest-common';
import { INVENTORY_EXCLUDED_ROLES, inventoryConsigneeReaderRoles } from '../config/inventory-roles';
import {
  SOURCE_TOPICS,
  TEMPLATE_CATALOGUE_VERSION,
  type ActiveRules,
  type NotificationRule,
} from '../rules/rules';
import { decideIntake, POISON_REASONS, PoisonEventError, type RoutedIntent } from './intake';

/** Pending resolution against fresh consignee memberships and scoped IN_APP consent. */
export interface ShipmentDispatchNotice extends RoutedIntent {
  readonly channel: 'IN_APP';
}

// Private to the ordered shipment adapter. A global rule would bypass the cursor.
const dispatchRule: NotificationRule<ShipmentDispatchedPayload> = {
  ruleKey: 'shipment.dispatched',
  eventName: INVENTORY_SHIPMENT_EVENTS.SHIPMENT_DISPATCHED,
  eventVersion: 1,
  topic: SOURCE_TOPICS.inventory,
  subjectProducer: 'inventory-service',
  payloadSchema: shipmentDispatchedPayloadSchema,
  organizationId: ({ organizationId }) => organizationId,
  recipientOrganizationId: ({ consigneeOrganizationId }) => consigneeOrganizationId,
  sourceIdentity: ({ shipmentId }) => ({
    aggregateId: shipmentId,
    streamKey: shipmentId,
    requireSequence: true,
  }),
  subjectType: SHIPMENT_AGGREGATE,
  subjectId: ({ shipmentId }) => shipmentId,
  // Two owners can address the same consignee with the same shipment ID.
  dedupeBucket: ({ organizationId }) => organizationId,
  contextAllowlist: [],
  severity: 'INFO',
  classification: 'ROUTINE',
  category: 'ORDERS',
  requiresScopedOptIn: true,
  mandatoryChannels: [],
  recipientRoles: inventoryConsigneeReaderRoles(),
  excludedRoles: INVENTORY_EXCLUDED_ROLES,
  template: {
    key: 'shipment.dispatched.in-app',
    version: TEMPLATE_CATALOGUE_VERSION,
    requiredVariables: [],
    title: 'محموله ارسال شد',
    body: 'محموله‌ای به مقصد سازمان شما ارسال شد.',
  },
};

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
