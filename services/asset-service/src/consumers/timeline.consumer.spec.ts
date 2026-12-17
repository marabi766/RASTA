import { parseProvinceProfile, provinceServices, type ProvinceService } from '@rasta/config';
import type { EventEnvelope } from '@rasta/contracts';
import { TimelineConsumer } from './timeline.consumer';
import type { AssetRepository } from '../asset/asset.repository';
import type { AssetService } from '../asset/asset.service';
import { timelineEventsSkippedTotal } from '../observability/metrics';

/**
 * The dossier projector.
 *
 * Driven directly with hand-built envelopes rather than through a broker: the
 * rules worth testing are which events become history, what happens when the
 * same event arrives twice, and whether an event may move an asset's status.
 * None of those need Kafka to be running.
 */

const DEH1 = 'ORG-DEH-0001';
const ASSET_ID = 'AST_01JASSET0000000000000001';

function envelope(overrides: Partial<EventEnvelope> = {}): EventEnvelope {
  return {
    eventId: 'EVT_1',
    eventName: 'USAGE_RECORDED',
    eventVersion: 1,
    occurredAt: new Date('2026-01-01T08:00:00.000Z').toISOString(),
    producer: 'fleet-service',
    producerVersion: '0.1.0',
    aggregateType: 'UsageRecord',
    aggregateId: 'USG_1',
    tenantId: DEH1,
    correlationId: 'CORR_1',
    payload: { assetId: ASSET_ID, organizationId: DEH1 },
    ...overrides,
  };
}

interface Harness {
  consumer: TimelineConsumer;
  appended: Array<Record<string, unknown>>;
  statusChanges: Array<{ assetId: string; status: string; tx: unknown }>;
  findById: AssetRepository['findById'];
  markProcessed: jest.Mock;
  lockAsset: jest.Mock;
  transaction: jest.Mock;
  /** The transaction object the harness hands out, one per `transaction` call. */
  txs: unknown[];
}

function harness(
  options: {
    services?: ReadonlySet<ProvinceService>;
    alreadyProcessed?: boolean;
    assetExists?: boolean;
    /** The asset changed owner between the read and the lock. */
    lockFails?: boolean;
    /** The asset exists, but under another organization than the event's. */
    elsewhere?: boolean;
    statusChangeError?: Error;
  } = {},
): Harness {
  const appended: Harness['appended'] = [];
  const statusChanges: Harness['statusChanges'] = [];
  const txs: unknown[] = [];

  const markProcessed = jest.fn(async (tx: unknown) => {
    expect(txs).toContain(tx);
    return !options.alreadyProcessed;
  });
  const lockAsset = jest.fn(async () => (options.lockFails ? null : { status: 'ACTIVE' }));
  const transaction = jest.fn(async (fn: (tx: unknown) => Promise<unknown>) => {
    const tx = { id: `TX_${txs.length + 1}` };
    txs.push(tx);
    return fn(tx);
  });

  const repository = {
    findById: jest.fn(async () =>
      options.assetExists === false ? null : { id: ASSET_ID, organizationId: DEH1 },
    ),
    transaction,
    markEventProcessed: markProcessed,
    lockAsset,
    assetExistsInAnyTenant: jest.fn(async () => options.elsewhere ?? options.lockFails ?? false),
  } as unknown as AssetRepository;

  const assets = {
    appendTimeline: jest.fn(async (_tx: unknown, entry: Record<string, unknown>) => {
      appended.push(entry);
    }),
    applyEventStatusChange: jest.fn(async (tx: unknown, assetId: string, status: string) => {
      if (options.statusChangeError) throw options.statusChangeError;
      statusChanges.push({ assetId, status, tx });
    }),
  } as unknown as AssetService;

  // `null` for the factory: no broker, no kafkajs, just the projection rules.
  return {
    consumer: new TimelineConsumer(
      null,
      repository,
      assets,
      undefined,
      options.services ?? new Set(['fleet', 'maintenance', 'construction', 'marketplace']),
    ),
    findById: repository.findById,
    appended,
    statusChanges,
    markProcessed,
    lockAsset,
    transaction,
    txs,
  };
}

describe('TimelineConsumer', () => {
  describe('provincial sources', () => {
    const selected = (modules: string[]): ReadonlySet<ProvinceService> =>
      provinceServices(parseProvinceProfile({ provinceId: 'example', modules }));

    it.each([
      ['MAINTENANCE_STARTED', 'maintenance-service', 'rasta.maintenance.v1'],
      ['ASSET_ASSIGNED', 'fleet-service', 'rasta.fleet.v1'],
      ['MISSION_STARTED', 'construction-service', 'rasta.construction.v1'],
      ['MAINTENANCE_STARTED', 'marketplace-service', 'rasta.marketplace.v1'],
    ])(
      'parts ignores %s from %s before storage, including retry',
      async (eventName, producer, topic) => {
        const h = harness({ services: selected(['parts']) });
        const event = envelope({ eventName, producer });
        for (const delivery of [
          undefined,
          { topic, partition: 0 },
          { topic: topic + '.retry', partition: 0 },
        ]) {
          await expect(h.consumer.handle(event, delivery)).resolves.toBe('SKIPPED');
        }
        expect(h.findById).not.toHaveBeenCalled();
        expect(h.transaction).not.toHaveBeenCalled();
        expect(h.markProcessed).not.toHaveBeenCalled();
        expect(h.appended).toEqual([]);
        expect(h.statusChanges).toEqual([]);
      },
    );

    it('requires the producer and delivery topic to match the projection even on retry', async () => {
      const h = harness();
      const retry = { topic: 'rasta.maintenance.v1.retry', partition: 0 };
      await expect(h.consumer.handle(envelope(), retry)).resolves.toBe('SKIPPED');
      await expect(h.consumer.handle(envelope({ producer: 'maintenance-service' }))).resolves.toBe(
        'SKIPPED',
      );
      expect(h.findById).not.toHaveBeenCalled();
      await h.consumer.handle(envelope(), { topic: 'rasta.fleet.v1.retry', partition: 0 });
      expect(h.appended).toHaveLength(1);
    });
  });

  describe('what becomes history', () => {
    it('projects a known event onto the timeline', async () => {
      const h = harness();
      await h.consumer.handle(envelope());

      expect(h.appended).toHaveLength(1);
      expect(h.appended[0]).toMatchObject({
        assetId: ASSET_ID,
        organizationId: DEH1,
        category: 'USAGE',
        eventName: 'USAGE_RECORDED',
        sourceService: 'fleet-service',
      });
    });

    it('records when the event happened, not when it was consumed', async () => {
      // A dossier ordered by consumption time would reorder itself after any
      // replay or backlog.
      const h = harness();
      await h.consumer.handle(envelope());

      expect(h.appended[0]?.occurredAt).toEqual(new Date('2026-01-01T08:00:00.000Z'));
    });

    it('ignores an event it does not project', async () => {
      // Topics carry more than this service cares about; skipping the rest is
      // normal operation.
      const h = harness();
      const result = await h.consumer.handle(envelope({ eventName: 'DRIVER_CREATED' }));

      expect(result).toBe('SKIPPED');
      expect(h.appended).toHaveLength(0);
    });

    it('dead-letters, rather than skips, a projected event that names no asset (L7-26)', async () => {
      // A producer defect no retry fixes: refused at once as VALIDATION_FAILED,
      // before the marker, so a corrected replay of the same id still applies.
      const h = harness();
      const SENTINEL = 'SENTINEL-free-text-0012345678';

      const refusal = h.consumer.handle(
        envelope({ payload: { organizationId: DEH1, assetId: 7, notes: SENTINEL } }),
      );

      await expect(refusal).rejects.toMatchObject({
        name: 'UnprocessableEventError',
        reason: 'VALIDATION_FAILED',
        message: 'USAGE_RECORDED EVT_1 payload fails its schema: assetId invalid_type',
      });
      expect(h.markProcessed).not.toHaveBeenCalled();
      expect(h.appended).toHaveLength(0);
    });

    it('applies the corrected event replayed from the DLQ, once (L7-26)', async () => {
      const h = harness();
      const marked = new Set<string>();
      h.markProcessed.mockImplementation(async (_tx: unknown, eventId: string) => {
        if (marked.has(eventId)) return false;
        marked.add(eventId);
        return true;
      });
      const replay = { topic: 'rasta.fleet.v1.retry', partition: 0 };

      await expect(
        h.consumer.handle(envelope({ payload: { organizationId: DEH1 } })),
      ).rejects.toMatchObject({ reason: 'VALIDATION_FAILED' });
      await expect(h.consumer.handle(envelope(), replay)).resolves.toBeUndefined();
      await expect(h.consumer.handle(envelope(), replay)).resolves.toBe('SKIPPED');

      expect(h.appended).toHaveLength(1);
      expect(h.appended[0]?.sourceEventId).toBe('EVT_1');
    });

    it('still skips an event it does not project, however malformed (forward compatibility)', async () => {
      const h = harness();
      const result = await h.consumer.handle(
        envelope({ eventName: 'ASSET_LOCATION_UPDATED', payload: {} }),
      );

      expect(result).toBe('SKIPPED');
      expect(h.markProcessed).not.toHaveBeenCalled();
    });

    it('dead-letters, rather than skips, a projected event carrying no tenant (L7-26)', async () => {
      // Without a tenant there is no organization to scope the write to, and
      // guessing one would put another dehyari's history on this machine. For
      // an event this service projects that is a broken producer: refused at
      // once, before the marker, so the dossier entry is not lost.
      const h = harness();
      const untenanted = envelope({ tenantId: undefined, payload: { assetId: ASSET_ID } });

      await expect(h.consumer.handle(untenanted)).rejects.toMatchObject({
        name: 'UnprocessableEventError',
        reason: 'VALIDATION_FAILED',
        message: 'USAGE_RECORDED EVT_1 carries no tenant',
      });
      expect(h.markProcessed).not.toHaveBeenCalled();
      expect(h.appended).toHaveLength(0);

      // The corrected event, replayed with the same id, is applied.
      await h.consumer.handle(envelope({ payload: { assetId: ASSET_ID } }));
      expect(h.markProcessed).toHaveBeenCalledTimes(1);
      expect(h.appended).toHaveLength(1);
    });

    it('still skips an event it does not project, with no tenant (forward compatibility)', async () => {
      const h = harness();
      const result = await h.consumer.handle(
        envelope({ eventName: 'ASSET_LOCATION_UPDATED', tenantId: undefined, payload: {} }),
      );

      expect(result).toBe('SKIPPED');
      expect(h.markProcessed).not.toHaveBeenCalled();
    });

    it('skips an event about an asset this service does not hold', async () => {
      const h = harness({ assetExists: false });
      const result = await h.consumer.handle(envelope());

      expect(result).toBe('SKIPPED');
      expect(h.appended).toHaveLength(0);
    });
  });

  describe('idempotency', () => {
    it('writes nothing when the event has already been handled', async () => {
      // Delivery is at-least-once (ADR-021), so a duplicate is expected
      // traffic, not an error.
      const h = harness({ alreadyProcessed: true });
      const result = await h.consumer.handle(envelope());

      expect(result).toBe('SKIPPED');
      expect(h.appended).toHaveLength(0);
      expect(h.statusChanges).toHaveLength(0);
    });

    it('marks the event handled inside the same transaction as the entry', async () => {
      // Separately committed, a crash between them would mark an event handled
      // with no history to show for it.
      const h = harness();
      await h.consumer.handle(envelope());

      expect(h.markProcessed).toHaveBeenCalledTimes(1);
      expect(h.appended).toHaveLength(1);
    });

    it('keys idempotency on the event id, not on the payload', async () => {
      const h = harness();
      await h.consumer.handle(envelope());

      expect(h.markProcessed).toHaveBeenCalledWith(
        expect.anything(),
        'EVT_1',
        'asset-service.timeline',
      );
      expect(h.appended[0]?.sourceEventId).toBe('EVT_1');
    });
  });

  describe('status consequences', () => {
    it('moves the asset to ASSIGNED when fleet-service assigns it', async () => {
      const h = harness();
      await h.consumer.handle(envelope({ eventName: 'ASSET_ASSIGNED' }));

      expect(h.statusChanges).toMatchObject([{ assetId: ASSET_ID, status: 'ASSIGNED' }]);
    });

    it('moves the asset into maintenance when a repair starts', async () => {
      const h = harness();
      await h.consumer.handle(
        envelope({ eventName: 'MAINTENANCE_STARTED', producer: 'maintenance-service' }),
      );

      expect(h.statusChanges).toMatchObject([{ assetId: ASSET_ID, status: 'IN_MAINTENANCE' }]);
    });

    it('leaves the status alone for events that only add history', async () => {
      const h = harness();
      await h.consumer.handle(
        envelope({ eventName: 'BREAKDOWN_REPORTED', producer: 'maintenance-service' }),
      );

      expect(h.appended).toHaveLength(1);
      expect(h.statusChanges).toHaveLength(0);
    });

    it('records the history before applying the status change', async () => {
      // The history is what happened; the status is a consequence. If the
      // transition turns out to be illegal, the record must survive anyway.
      const h = harness();
      await h.consumer.handle(envelope({ eventName: 'ASSET_ASSIGNED' }));

      expect(h.appended).toHaveLength(1);
      expect(h.statusChanges).toHaveLength(1);
    });

    it('applies the status change in the same transaction as the marker and the entry', async () => {
      // Audit L4-03. With the status change in a second transaction, a crash
      // after the first commit left the event marked handled and the status
      // never applied: the redelivery found the marker and skipped.
      const h = harness();
      await h.consumer.handle(
        envelope({ eventName: 'MAINTENANCE_STARTED', producer: 'maintenance-service' }),
      );

      expect(h.transaction).toHaveBeenCalledTimes(1);
      expect(h.markProcessed.mock.calls[0]?.[0]).toBe(h.txs[0]);
      expect(h.statusChanges[0]?.tx).toBe(h.txs[0]);
    });

    it('fails the whole handling when the status change fails, so the event is redelivered', async () => {
      // The error escapes the transaction, and that is what rolls the marker
      // back with it. The integration test proves the rollback on PostgreSQL.
      const h = harness({ statusChangeError: new Error('conflict') });

      await expect(
        h.consumer.handle(
          envelope({ eventName: 'MAINTENANCE_STARTED', producer: 'maintenance-service' }),
        ),
      ).rejects.toThrow('conflict');
      expect(h.transaction).toHaveBeenCalledTimes(1);
    });

    it('locks the row exclusively when a status change follows, and shared otherwise', async () => {
      const withStatus = harness();
      await withStatus.consumer.handle(envelope({ eventName: 'ASSET_ASSIGNED' }));
      expect(withStatus.lockAsset).toHaveBeenCalledWith(
        withStatus.txs[0],
        ASSET_ID,
        DEH1,
        'EXCLUSIVE',
      );

      const historyOnly = harness();
      await historyOnly.consumer.handle(envelope({ eventName: 'USAGE_RECORDED' }));
      expect(historyOnly.lockAsset).toHaveBeenCalledWith(
        historyOnly.txs[0],
        ASSET_ID,
        DEH1,
        'SHARE',
      );
    });

    it('skips without a marker when the asset changed owner before the lock', async () => {
      // A transfer that commits between the read and the lock would otherwise
      // get this entry filed under the previous owner.
      const h = harness({ lockFails: true });
      const result = await h.consumer.handle(envelope({ eventName: 'ASSET_ASSIGNED' }));

      expect(result).toBe('SKIPPED');
      expect(h.markProcessed).not.toHaveBeenCalled();
      expect(h.appended).toHaveLength(0);
      expect(h.statusChanges).toHaveLength(0);
    });

    // PR #108 review #1: an event that lost a race with a transfer is not
    // applied, and that is no longer silent.
    const skippedCount = async (reason: string) =>
      (await timelineEventsSkippedTotal.get()).values.find(
        (value) => value.labels.reason === reason && value.labels.event === 'ASSET_ASSIGNED',
      )?.value ?? 0;

    it('counts and warns about an event from an organization that no longer owns the asset', async () => {
      const before = await skippedCount('owner_changed');
      const h = harness({ assetExists: false, elsewhere: true });

      const result = await h.consumer.handle(envelope({ eventName: 'ASSET_ASSIGNED' }));

      expect(result).toBe('SKIPPED');
      expect(h.appended).toHaveLength(0);
      expect(await skippedCount('owner_changed')).toBe(before + 1);
    });

    it('counts the lock-time race as an ownership change too', async () => {
      const before = await skippedCount('owner_changed');
      const h = harness({ lockFails: true });

      await h.consumer.handle(envelope({ eventName: 'ASSET_ASSIGNED' }));

      expect(await skippedCount('owner_changed')).toBe(before + 1);
    });

    it('counts an event about an asset that exists nowhere as unknown', async () => {
      const before = await skippedCount('asset_unknown');
      const h = harness({ assetExists: false });

      await h.consumer.handle(envelope({ eventName: 'ASSET_ASSIGNED' }));

      expect(await skippedCount('asset_unknown')).toBe(before + 1);
    });
  });

  describe('cost projection', () => {
    it('reads a money field as a string in minor units', async () => {
      const h = harness();
      await h.consumer.handle(
        envelope({
          eventName: 'REPAIR_COMPLETED',
          producer: 'maintenance-service',
          payload: { assetId: ASSET_ID, totalCostMinor: '125000000' },
        }),
      );

      expect(h.appended[0]?.amountMinor).toBe(125_000_000n);
      expect(h.appended[0]?.category).toBe('MAINTENANCE');
    });

    it('refuses a money value that arrived as a number', async () => {
      // Silently coercing a float is how a rounding error enters a cost report
      // (ADR-022). Better to record the event with no amount than a wrong one.
      const h = harness();
      await h.consumer.handle(
        envelope({
          eventName: 'REPAIR_COMPLETED',
          producer: 'maintenance-service',
          payload: { assetId: ASSET_ID, totalCostMinor: 125000000 },
        }),
      );

      expect(h.appended[0]?.amountMinor).toBeNull();
    });

    it('leaves the amount null when the event carries no cost', async () => {
      const h = harness();
      await h.consumer.handle(envelope());

      expect(h.appended[0]?.amountMinor).toBeNull();
    });
  });

  describe('ADR-052 phase-2 contract: the marketplace payload changes do not break this consumer', () => {
    // marketplace-service's ORDER_CREATED, ORDER_CANCELLED and the new
    // ORDER_DISPUTE_RESOLVED are not in `PROJECTIONS` — this service has
    // never read any of them — so every shape below must still be a plain
    // 'SKIPPED', unchanged by the new fields marketplace-service now adds.
    // A break here would mean this consumer's "ignore what I don't know"
    // guarantee (the same one the generic test above covers) had quietly
    // stopped holding for this producer's real payloads.

    it('still skips ORDER_CREATED now that it carries promisedDeliveryAt', async () => {
      const h = harness();
      const result = await h.consumer.handle(
        envelope({
          eventName: 'ORDER_CREATED',
          producer: 'marketplace-service',
          aggregateType: 'Order',
          payload: {
            orderId: 'ORD_1',
            buyerOrganizationId: DEH1,
            supplierOrganizationId: 'ORG-SUP',
            totalAmountMinor: '250000',
            currency: 'IRR',
            lines: [],
            createdAt: '2026-09-17T00:00:00.000Z',
            promisedDeliveryAt: '2026-09-23T00:00:00.000Z',
          },
        }),
      );

      expect(result).toBe('SKIPPED');
      expect(h.appended).toHaveLength(0);
    });

    it('still skips ORDER_CANCELLED now that it carries cancellationCause', async () => {
      const h = harness();
      const result = await h.consumer.handle(
        envelope({
          eventName: 'ORDER_CANCELLED',
          producer: 'marketplace-service',
          aggregateType: 'Order',
          payload: {
            orderId: 'ORD_1',
            buyerOrganizationId: DEH1,
            supplierOrganizationId: 'ORG-SUP',
            totalAmountMinor: '250000',
            currency: 'IRR',
            reason: 'no longer needed',
            cancelledBy: 'USR-1',
            cancelledAt: '2026-09-17T00:00:00.000Z',
            cancellationCause: 'SUPPLIER',
          },
        }),
      );

      expect(result).toBe('SKIPPED');
      expect(h.appended).toHaveLength(0);
    });

    it('skips the brand new ORDER_DISPUTE_RESOLVED like any other unprojected event', async () => {
      const h = harness();
      const result = await h.consumer.handle(
        envelope({
          eventName: 'ORDER_DISPUTE_RESOLVED',
          producer: 'marketplace-service',
          aggregateType: 'Order',
          payload: {
            orderId: 'ORD_1',
            disputeId: 'DSP_1',
            buyerOrganizationId: DEH1,
            supplierOrganizationId: 'ORG-SUP',
            outcome: 'REFUND',
            responsibility: 'SUPPLIER',
            resolvedBy: 'USR-OPS',
            resolvedAt: '2026-09-17T00:00:00.000Z',
          },
        }),
      );

      expect(result).toBe('SKIPPED');
      expect(h.appended).toHaveLength(0);
    });

    it('skips a real-shaped ORDER_COMPLETED: it names no asset, so it is not projected (review #205 r1)', async () => {
      // marketplace's `orderCompletedPayload` as published. Projected, every
      // order completion would have been dead-lettered for want of an asset.
      const h = harness();
      const result = await h.consumer.handle(
        envelope({
          eventName: 'ORDER_COMPLETED',
          producer: 'marketplace-service',
          aggregateType: 'Order',
          payload: {
            orderId: 'ORD_1',
            buyerOrganizationId: DEH1,
            supplierOrganizationId: 'ORG-SUP',
            totalAmountMinor: '250000',
            commissionAmountMinor: '5000',
            netAmountMinor: '245000',
            currency: 'IRR',
            settlementId: 'STL_1',
            completedAt: '2026-09-17T00:00:00.000Z',
          },
        }),
      );

      expect(result).toBe('SKIPPED');
      expect(h.markProcessed).not.toHaveBeenCalled();
      expect(h.appended).toHaveLength(0);
    });
  });

  describe('description', () => {
    it('uses a human-readable field from the payload when there is one', async () => {
      const h = harness();
      await h.consumer.handle(
        envelope({
          eventName: 'BREAKDOWN_REPORTED',
          producer: 'maintenance-service',
          payload: { assetId: ASSET_ID, description: 'نشتی روغن موتور' },
        }),
      );

      expect(h.appended[0]?.description).toBe('نشتی روغن موتور');
    });

    it('does not spill the raw payload into the timeline line', async () => {
      const h = harness();
      await h.consumer.handle(
        envelope({ payload: { assetId: ASSET_ID, hoursOperated: 7, fuelLitres: 42 } }),
      );

      expect(h.appended[0]?.description).toBeUndefined();
      // The full body is still available for anyone who needs it.
      expect(h.appended[0]?.detail).toMatchObject({ hoursOperated: 7, fuelLitres: 42 });
    });
  });
});
