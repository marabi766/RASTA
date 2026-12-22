import { isDeepStrictEqual } from 'node:util';
import { organizationIdSchema, ULID_REGEX } from '@rasta/contracts';
import { envelopeHeaders } from '@rasta/nest-common';
import { z } from 'zod';
import { ECONOMIC_TOPIC, type EconomicEnv, moduleSelected } from '../config/env';
import { resolvePartitionKey } from '../events/routing';
import {
  type PurchaseCompletionResult,
  type PurchasePostingSimulation,
  purchaseReversalSignal,
  purchaseSettlementDelivery,
} from './purchase-posting-simulation';

// The create data emitted by LedgerService.enqueue, before any relay metadata.
// Cross-check the wrapper as well as the envelope before resolving an owner.
export const completionRecord = z.strictObject({
  id: z.string().regex(ULID_REGEX),
  aggregateType: purchaseSettlementDelivery.shape.aggregateType,
  aggregateId: purchaseSettlementDelivery.shape.aggregateId,
  eventName: purchaseSettlementDelivery.shape.eventName,
  eventVersion: purchaseSettlementDelivery.shape.eventVersion,
  topic: z.literal(ECONOMIC_TOPIC),
  partitionKey: z.string().min(1),
  payload: purchaseSettlementDelivery.extend({ producerVersion: z.string().min(1) }).strict(),
  headers: z.record(z.string(), z.string()),
  organizationId: organizationIdSchema,
  correlationId: z.string().min(1),
  createdAt: z.date(),
  streamSeq: z.number().int().positive(),
});

// Journal admission checks the entire batch before either stream can post.
export function matchesCompletion(source: z.infer<typeof completionRecord>): boolean {
  const event = source.payload;
  return (
    !event.anonymous &&
    source.id === event.eventId &&
    source.organizationId === event.tenantId &&
    source.aggregateId === event.aggregateId &&
    source.correlationId === event.correlationId &&
    source.createdAt.toISOString() === event.occurredAt &&
    source.streamSeq === event.streamSeq &&
    source.partitionKey === event.streamKey &&
    source.partitionKey === resolvePartitionKey(event.eventName, event.payload).key &&
    isDeepStrictEqual(source.headers, envelopeHeaders(event))
  );
}

const reversalRecord = purchaseReversalSignal.strict();

/** Explicit test harness only. Never subscribes, publishes or establishes a caller context. */
export class LocalPurchaseDispatcher {
  private readonly enabled: boolean;

  constructor(
    private readonly simulation: PurchasePostingSimulation,
    {
      NODE_ENV,
      RASTA_PROVINCE_PROFILE: profile,
    }: Pick<EconomicEnv, 'NODE_ENV' | 'RASTA_PROVINCE_PROFILE'>,
  ) {
    this.enabled =
      NODE_ENV === 'test' && moduleSelected(profile, 'parts') && moduleSelected(profile, 'rewards');
  }

  async dispatch(input: unknown): ReturnType<PurchasePostingSimulation['deliver']> {
    if (!this.enabled) return null;
    const reversal = reversalRecord.safeParse(input);
    if (!reversal.success) return this.dispatchCompletion(input);
    // The local signal is only a case pointer. deliver() re-reads the applied
    // case and frozen grants in the ambient SYSTEM tenant, including on replay.
    return reversal.data.anonymous ? null : this.simulation.deliver(reversal.data);
  }

  async dispatchCompletion(input: unknown): Promise<PurchaseCompletionResult> {
    if (!this.enabled) return null;
    const parsed = completionRecord.safeParse(input);
    if (!parsed.success) return null;
    const source = parsed.data;
    if (!matchesCompletion(source)) return null;

    const result = await this.simulation.deliver(source.payload);
    return result && 'compensatedGrants' in result ? null : result;
  }
}
