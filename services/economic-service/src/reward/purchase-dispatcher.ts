import { isDeepStrictEqual } from 'node:util';
import { organizationIdSchema, ULID_REGEX } from '@rasta/contracts';
import { envelopeHeaders } from '@rasta/nest-common';
import { z } from 'zod';
import { ECONOMIC_TOPIC, type EconomicEnv, moduleSelected } from '../config/env';
import { resolvePartitionKey } from '../events/routing';
import {
  type DirectPurchaseDelivery,
  type EarlyRefund,
  type PurchaseCompletionResult,
  type PurchaseFixture,
  type PurchasePostingFixtureStore,
  PurchasePostingSimulation,
  purchaseReversalSignal,
  purchaseSettlementDelivery,
} from './purchase-posting-simulation';
import { reversalIdSchema } from './purchase-reversal';
import type { PurchaseRefusal } from './purchase-reversal-simulation';

export type { PurchaseFixture } from './purchase-posting-simulation';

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

export const purchaseDelivery = z.union([
  completionRecord
    .refine(matchesCompletion)
    .refine(
      ({ payload: event }) =>
        event.aggregateId === event.payload.settlementId &&
        event.tenantId === event.payload.organizationId &&
        event.tenantId === event.payload.payerOrganizationId,
    ),
  reversalRecord
    .extend({ aggregateId: reversalIdSchema })
    .refine((event) => !event.anonymous && event.aggregateId === event.payload.reversalId),
]);

export type PurchaseDelivery =
  Awaited<ReturnType<PurchasePostingSimulation['deliver']>> | PurchaseRefusal;
type HeldRefund = { status: 'EARLY_REFUND'; refund: EarlyRefund };

/** Bind the entire claim to the owner's record before consulting the frozen award. */
export async function dispatchVerifiedPurchase(
  signal: z.infer<typeof purchaseDelivery>,
  store: PurchasePostingFixtureStore,
  fixture: PurchaseFixture,
  env: ConstructorParameters<typeof LocalPurchaseDispatcher>[1],
): Promise<PurchaseDelivery | HeldRefund> {
  let outcome: PurchaseRefusal | HeldRefund | undefined;
  function refuse(reason: PurchaseRefusal['reason']): null {
    outcome = { status: 'REFUSED', reason };
    return null;
  }
  const simulation = new PurchasePostingSimulation(
    async (scope, claim) => {
      try {
        const evidence = await fixture.readFixture(scope, claim);
        if (!evidence || evidence.settlementId !== claim?.settlementId)
          return refuse('SOURCE_UNCONFIRMED');
        return evidence;
      } catch {
        return refuse('UPSTREAM_UNAVAILABLE');
      }
    },
    (purchase) => {
      try {
        return fixture.readReversal(purchase) ?? refuse('SOURCE_UNCONFIRMED');
      } catch {
        return refuse('UPSTREAM_UNAVAILABLE');
      }
    },
    store,
    async (organizationId, settlementId) => {
      if (!('organizationId' in signal)) return null;
      const claim = signal.payload.payload;
      try {
        const source = await fixture.resolveSettlement(organizationId, settlementId);
        if (
          !source ||
          source.organizationId !== organizationId ||
          source.settlementId !== settlementId ||
          source.journalId !== claim.journalId ||
          source.settledAt !== claim.settledAt ||
          !isDeepStrictEqual(source.claim, claim)
        ) {
          return refuse('SOURCE_UNCONFIRMED');
        }
        const { orderId, userId, journalId, settledAt } = source;
        return { organizationId, settlementId, orderId, userId, journalId, settledAt };
      } catch {
        return refuse('UPSTREAM_UNAVAILABLE');
      }
    },
  );
  const result = await new LocalPurchaseDispatcher(simulation, env).dispatch(signal, {
    beforeAward(refund) {
      outcome ??= { status: 'EARLY_REFUND', refund };
    },
    refuse,
  });
  return outcome ?? result;
}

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

  async dispatch(
    input: unknown,
    direct?: DirectPurchaseDelivery,
  ): ReturnType<PurchasePostingSimulation['deliver']> {
    if (!this.enabled) return null;
    const reversal = reversalRecord.safeParse(input);
    if (!reversal.success) return this.dispatchCompletion(input, direct);
    // The local signal is only a case pointer. deliver() re-reads the applied
    // case and frozen grants in the ambient SYSTEM tenant, including on replay.
    return reversal.data.anonymous ? null : this.simulation.deliver(reversal.data, direct);
  }

  async dispatchCompletion(
    input: unknown,
    direct?: DirectPurchaseDelivery,
  ): Promise<PurchaseCompletionResult> {
    if (!this.enabled) return null;
    const parsed = completionRecord.safeParse(input);
    if (!parsed.success) return null;
    const source = parsed.data;
    if (!matchesCompletion(source)) return null;

    const result = await this.simulation.deliver(source.payload, direct);
    return result && 'compensatedGrants' in result ? null : result;
  }
}
