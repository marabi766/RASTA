import { PURCHASE_ORDER_APPROVAL_AGGREGATE, RFQ_AGGREGATE } from '@rasta/contracts';
import type { ProcurementEventName } from './events';

/**
 * Where each procurement event goes on the wire, and what it shares a stream with.
 *
 * `docs/07` § 7.7 and ADR-051 § C-7 keep two questions apart: `aggregateType`/`aggregateId` say
 * what an event is **about**; `partitionKey` says which stream it belongs to. A demand's events are
 * about the demand, a window's about the aggregation — and both are keyed by `aggregationId`
 * (ADR-070 § 9), so a consumer reasoning about one window finds every demand that joined or left
 * it, and its end, on one partition.
 *
 * Co-partitioning, not ordering: several relay replicas may publish separate rows of one key
 * concurrently; that is D-027 and it is open.
 */

export const DEMAND_AGGREGATE_TYPE = 'DemandRequest';
export const AGGREGATION_AGGREGATE_TYPE = 'DemandAggregation';
export const SETTING_AGGREGATE_TYPE = 'AggregationSetting';
export const RFQ_AGGREGATE_TYPE = RFQ_AGGREGATE;

export const AGGREGATE_OF = {
  DEMAND_SUBMITTED: DEMAND_AGGREGATE_TYPE,
  DEMAND_WITHDRAWN: DEMAND_AGGREGATE_TYPE,
  DEMAND_AGGREGATED: AGGREGATION_AGGREGATE_TYPE,
  AGGREGATION_WINDOW_EXTENDED: AGGREGATION_AGGREGATE_TYPE,
  AGGREGATION_REFERRED: AGGREGATION_AGGREGATE_TYPE,
  AGGREGATION_LAPSED: AGGREGATION_AGGREGATE_TYPE,
  AGGREGATION_CANCELLED: AGGREGATION_AGGREGATE_TYPE,
  AGGREGATION_SETTING_CHANGED: SETTING_AGGREGATE_TYPE,
  PURCHASE_ORDER_POLICY_CHANGED: 'PurchaseOrderPolicy',
  PURCHASE_ORDER_APPROVAL_ACTION: PURCHASE_ORDER_APPROVAL_AGGREGATE,
  RFQ_ISSUED: RFQ_AGGREGATE_TYPE,
  RFQ_CLOSED: RFQ_AGGREGATE_TYPE,
  RFQ_CANCELLED: RFQ_AGGREGATE_TYPE,
  QUOTATION_SUBMITTED: RFQ_AGGREGATE_TYPE,
  QUOTATION_REVISED: RFQ_AGGREGATE_TYPE,
  QUOTATION_WITHDRAWN: RFQ_AGGREGATE_TYPE,
  QUOTATION_ACCESSED: RFQ_AGGREGATE_TYPE,
  RFQ_ISSUE_DENIED: AGGREGATION_AGGREGATE_TYPE,
  RFQ_BUYER_ACCESS_DENIED: RFQ_AGGREGATE_TYPE,
  RFQ_BUYER_LIST_DENIED: 'Organization',
  RFQ_CANCELLATION_DENIED: RFQ_AGGREGATE_TYPE,
  RFQ_OPENING: RFQ_AGGREGATE_TYPE,
  RFQ_QUALIFICATION: RFQ_AGGREGATE_TYPE,
  RFQ_SCORING: RFQ_AGGREGATE_TYPE,
  QUOTATIONS_EVALUATED: RFQ_AGGREGATE_TYPE,
  RFQ_EVALUATION_DENIED: RFQ_AGGREGATE_TYPE,
  QUOTATIONS_OPENED: RFQ_AGGREGATE_TYPE,
} as const satisfies Record<ProcurementEventName, string>;

/** The events keyed by the RFQ they concern (ADR-070 § 9: an RFQ and its quotations are one stream). */
const RFQ_KEYED: ReadonlySet<ProcurementEventName> = new Set([
  'PURCHASE_ORDER_APPROVAL_ACTION',
  'RFQ_ISSUED',
  'RFQ_CLOSED',
  'RFQ_CANCELLED',
  'QUOTATION_SUBMITTED',
  'QUOTATION_REVISED',
  'QUOTATION_WITHDRAWN',
  'QUOTATION_ACCESSED',
  'RFQ_BUYER_ACCESS_DENIED',
  'RFQ_CANCELLATION_DENIED',
  'RFQ_OPENING',
  'RFQ_QUALIFICATION',
  'RFQ_SCORING',
  'QUOTATIONS_EVALUATED',
  'RFQ_EVALUATION_DENIED',
  'QUOTATIONS_OPENED',
]);

export interface PartitionDecision {
  readonly key: string;
  readonly reason: string;
}

/**
 * The partition key, read off the validated payload rather than the call site, so the key and what
 * the consumer sees cannot disagree (the Q-26 failure).
 */
export function resolvePartitionKey(
  eventName: ProcurementEventName,
  payload: { aggregationId?: string; organizationId?: string; rfqId?: string },
): PartitionDecision {
  if (RFQ_KEYED.has(eventName)) {
    if (!payload.rfqId) throw new Error(`${eventName} carries no rfqId to partition by`);
    return {
      key: payload.rfqId,
      reason:
        `${eventName} is keyed by the RFQ it concerns: an RFQ and its quotations are one stream ` +
        '(docs/07 § 7.7, ADR-070 § 9)',
    };
  }
  if (
    eventName === 'PURCHASE_ORDER_POLICY_CHANGED' ||
    eventName === 'AGGREGATION_SETTING_CHANGED' ||
    eventName === 'RFQ_BUYER_LIST_DENIED'
  ) {
    if (!payload.organizationId) {
      throw new Error(`${eventName} carries no organizationId to partition by`);
    }
    return {
      key: payload.organizationId,
      reason:
        eventName === 'RFQ_BUYER_LIST_DENIED'
          ? 'A denied list is scoped to the buyer organization.'
          : `${eventName} is keyed by the organization it concerns: its versions are ` +
            'one stream, in order (docs/07 § 7.7)',
    };
  }
  if (!payload.aggregationId) {
    throw new Error(`${eventName} carries no aggregationId to partition by`);
  }
  return {
    key: payload.aggregationId,
    reason:
      `${eventName} is keyed by the aggregation it concerns: a window and the demands that ` +
      'joined it are one stream (docs/07 § 7.7, ADR-070 § 9)',
  };
}
