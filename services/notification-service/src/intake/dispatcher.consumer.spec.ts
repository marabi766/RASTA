import { expectNotDisclosed } from '@rasta/testing';
import { ulid } from 'ulid';
import { parseProvinceProfile } from '@rasta/config';
import { createSystemContext, getOrganizationId, runWithContext } from '@rasta/nest-common';
import { fundsHeld } from '../../test/funds-held';
import { fundsReleased } from '../../test/funds-released';
import { offerPublished, offerUpdated } from '../../test/offer-published';
import { purchaseOrderIssued } from '../../test/purchase-order-issued';
import { quotationEvidence, quotationSubmitted } from '../../test/quotation-submitted';
import { reviewSubmitted } from '../../test/review-submitted';
import { rfqCancelled } from '../../test/rfq-cancelled';
import { procurementDelivery, rfqIssued } from '../../test/rfq-issued';
import { inventoryDelivery, stockReleased } from '../../test/stock-released';
import { walletOpened } from '../../test/wallet-opened';
import {
  disputeResolutions,
  orderCancelled,
  orderCompleted,
  orderConfirmed,
  orderCreated,
  orderDisputes,
  orderFailed,
  orderFulfilled,
  orderFundsHeld,
  orderFundsHolds,
  orderReceiptConfirmed,
  orderSettlementStarted,
} from '../../test/order-fulfilled';
import { insuranceExpired } from '../../test/insurance-expired';
import {
  participationRuleChanged,
  privateRecognitionTerms,
  recognitionRuleChanged,
} from '../../test/reward-granted';
import { expectPrivateAuthorization, paymentAuthorized } from '../../test/payment-authorized';
import { returnAuthorization, returnDecisions } from '../../test/return-decisions';
import { returnInTransit } from '../../test/return-in-transit';
import { returnInspected } from '../../test/return-inspected';
import { cancellationCases, returnReceipts } from '../../test/return-receipts';
import { returnReceived } from '../../test/return-received';
import { returnResolved } from '../../test/return-resolved';
import {
  privateActor,
  privateReason,
  supplierDecisions,
  supplierDelivery,
  supplierTransition,
  supplierTransitions,
} from '../../test/supplier-suspension';
import { emailTemplateForRule } from '../channels/email-templates';
import { renderInApp } from '../rules/render';
import {
  ORDER_CANCELLED_RULE,
  ORDER_CANCELLED_SUPPLIER_RULE,
  ORDER_COMPLETED_RULE,
  ORDER_COMPLETED_SUPPLIER_RULE,
  ORDER_CONFIRMED_RULE,
  ORDER_CONFIRMED_SUPPLIER_RULE,
  ORDER_CREATED_RULE,
  ORDER_CREATED_SUPPLIER_RULE,
  ORDER_DISPUTED_RULE,
  ORDER_DISPUTED_SUPPLIER_RULE,
  ORDER_DISPUTE_RESOLVED_RULE,
  ORDER_DISPUTE_RESOLVED_SUPPLIER_RULE,
  ORDER_FAILED_RULE,
  ORDER_FAILED_SUPPLIER_RULE,
  ORDER_SETTLEMENT_FAILED_RULE,
  ORDER_SETTLEMENT_FAILED_SUPPLIER_RULE,
  ORDER_SETTLEMENT_STARTED_RULE,
  ORDER_SETTLEMENT_STARTED_SUPPLIER_RULE,
  ORDER_FULFILLED_RULE,
  ORDER_FULFILLED_SUPPLIER_RULE,
  ORDER_FUNDS_HELD_RULE,
  ORDER_RECEIPT_CONFIRMED_RULE,
  ORDER_RECEIPT_CONFIRMED_SUPPLIER_RULE,
  RETURN_RESOLVED_RULE,
  ruleForKey,
  rulesForProfile,
} from '../rules/rules';
import { RFQ_MAX_INVITEES_LIMIT, type EventEnvelope } from '@rasta/contracts';
import { registry } from '@rasta/observability';
import { refundEvents } from '../../test/refund-events';
import { DispatcherConsumer } from './dispatcher.consumer';
import { POISON_REASONS, PoisonEventError } from './intake';
import type {
  IngestOutcome,
  NotificationRepository,
} from '../notification/notification.repository';
import type { ScrubbedLogger } from '../logging/scrub';

const delivery = Object.freeze({ topic: 'rasta.maintenance.v1', partition: 1 });

function envelope(overrides: Partial<EventEnvelope> = {}): EventEnvelope {
  return {
    eventId: ulid(),
    eventName: 'MAINTENANCE_DUE',
    eventVersion: 1,
    occurredAt: '2026-09-17T06:00:00.000Z',
    producer: 'maintenance-service',
    producerVersion: '0.1.0',
    aggregateType: 'MaintenanceSchedule',
    aggregateId: 'SCH_1',
    tenantId: 'ORG_A',
    correlationId: 'COR_1',
    payload: {
      scheduleId: 'SCH_1',
      assetId: 'AST-SEED-1',
      organizationId: 'ORG_A',
      title: 'تعویض روغن',
      basis: 'HOURS',
      state: 'DUE_SOON',
      dueBy: null,
      dueAtMeter: '1200',
    },
    ...overrides,
  };
}

const expiryDelivery = { topic: 'rasta.insurance.v1', partition: 0 };

function expiry(organizationId: string, inspection = false): EventEnvelope {
  const id = inspection ? 'INSP_1' : 'POL_1';
  return envelope({
    eventName: inspection ? 'INSPECTION_EXPIRING' : 'INSURANCE_EXPIRING',
    producer: 'asset-service',
    aggregateType: inspection ? 'TechnicalInspection' : 'InsurancePolicy',
    aggregateId: id,
    tenantId: organizationId,
    payload: {
      assetId: 'AST-SEED-1',
      organizationId,
      validTo: '2026-09-22T06:00:00.000Z',
      daysRemaining: 5,
      ...(inspection ? { inspectionId: id } : { policyId: id, insurerName: 'نمونه' }),
    },
  });
}

function inspection(overrides: Partial<EventEnvelope> = {}): EventEnvelope {
  return { ...expiry('ORG_A', true), ...overrides };
}

function silent(): ScrubbedLogger & { lines: string[] } {
  const lines: string[] = [];
  const push = (message: string) => void lines.push(message);
  return { lines, info: push, warn: push, error: push, debug: push };
}

function fakeRepository(outcome: IngestOutcome): {
  repository: NotificationRepository;
  calls: unknown[];
} {
  const calls: unknown[] = [];
  const repository = {
    ingest: jest.fn(async (intent: unknown, days: number) => {
      calls.push({ intent, days });
      return outcome;
    }),
  } as unknown as NotificationRepository;
  return { repository, calls };
}

async function counter(name: string, labels: Record<string, string>): Promise<number> {
  const metric = await registry.getSingleMetric(name)?.get();
  const sample = metric?.values.find((value) =>
    Object.entries(labels).every(([key, expected]) => value.labels[key] === expected),
  );
  return sample?.value ?? 0;
}

describe('DispatcherConsumer.handle', () => {
  const noConsumer = () => {
    throw new Error('the consumer factory is not exercised by these tests');
  };

  function setup(module = 'parts', ...additionalModules: string[]) {
    const { repository } = fakeRepository({ kind: 'CREATED' });
    const rules = rulesForProfile(
      parseProvinceProfile({ provinceId: 'example', modules: [module, ...additionalModules] }),
    );
    const logger = silent();
    return {
      ingest: jest.mocked(repository.ingest),
      logger,
      consumer: new DispatcherConsumer(noConsumer, repository, 45, logger, rules),
    };
  }

  describe('inventory reservation expiry', () => {
    const owner = 'ORG_' + ulid();
    const foreign = 'ORG_' + ulid();
    const event = stockReleased(owner);
    const source = createSystemContext({
      organizationId: owner,
      callerService: event.producer,
      correlationId: event.correlationId,
    });
    const released = { ...inventoryDelivery, key: event.aggregateId };
    const privateFields = [
      event.payload.productId,
      event.payload.warehouseId,
      event.payload.movementId,
      String(event.payload.orderReference),
    ];

    it('routes a private reservation intent under the owner on the original item stream', async () => {
      const { consumer, ingest, logger } = setup('inventory');
      ingest.mockImplementation(async (intent) => {
        expect(getOrganizationId()).toBe(owner);
        expect(intent).toMatchObject({
          organizationId: owner,
          sourceEventId: event.eventId,
          sourceTopic: released.topic,
          sourcePartitionKey: event.aggregateId,
          sourceStreamSeq: 5n,
          subjectType: 'StockReservation',
          subjectId: event.payload.reservationId,
          ruleKey: 'stock-reservation.expired',
          contextData: {},
        });
        expectNotDisclosed({ ...intent, sourceStreamSeq: undefined }, privateFields);
        return { kind: 'CREATED' };
      });
      const retry = { ...released, topic: released.topic + '.retry' };
      await expect(
        runWithContext(source, () => consumer.handle(event, retry)),
      ).resolves.toBeUndefined();
      expect(ingest).toHaveBeenCalledTimes(1);
      expectNotDisclosed(logger.lines, privateFields);
    });

    it('ignores manual releases and leaves profiles without inventory unsubscribed', async () => {
      const enabled = setup('inventory');
      const disabled = setup('parts');
      const user = 'USR_' + ulid();
      const manual = {
        ...event,
        actor: { type: 'USER' as const, id: user },
        payload: { ...event.payload, reason: 'RELEASED', releasedBy: user },
      };
      await runWithContext(source, async () => {
        await expect(enabled.consumer.handle(manual, released)).resolves.toBe('SKIPPED');
        await expect(disabled.consumer.handle(event, released)).resolves.toBe('SKIPPED');
      });
      expect(enabled.ingest).not.toHaveBeenCalled();
      expect(disabled.ingest).not.toHaveBeenCalled();
    });

    it('rejects foreign tenants, holders and caller contexts before ingest', async () => {
      const { consumer, ingest, logger } = setup('inventory');
      for (const change of [{ organizationId: foreign }, { callerService: 'other-service' }]) {
        await expect(
          runWithContext({ ...source, ...change }, () => consumer.handle(event, released)),
        ).rejects.toBeInstanceOf(PoisonEventError);
      }
      for (const change of [
        { tenantId: foreign },
        { payload: { ...event.payload, holderOrganizationId: foreign } },
        { payload: { ...event.payload, organizationId: foreign, holderOrganizationId: foreign } },
      ]) {
        await expect(
          runWithContext(source, () => consumer.handle({ ...event, ...change }, released)),
        ).rejects.toBeInstanceOf(PoisonEventError);
      }
      expect(ingest).not.toHaveBeenCalled();
      expectNotDisclosed(logger.lines, [...privateFields, foreign]);
    });

    it('requires an authentic system expiry on the original stock item stream', async () => {
      const { consumer, ingest, logger } = setup('inventory');
      const user = 'USR_' + ulid();
      const wrongItem = 'SKI_' + ulid();
      const invalid: Partial<EventEnvelope>[] = [
        { producer: 'other-service' },
        { eventVersion: 2 },
        { aggregateType: 'StockReservation' },
        { aggregateId: wrongItem },
        { streamKey: wrongItem },
        { streamSeq: 0 },
        { actor: { type: 'USER', id: user } },
        { actor: { type: 'SERVICE', id: 'other-service' } },
        { payload: { ...event.payload, releasedBy: user } },
        { payload: { ...event.payload, releasedAt: '2026-11-02T09:00:00.000Z' } },
        { payload: { ...event.payload, reason: 'UNKNOWN' } },
        { payload: { ...event.payload, reservationId: event.aggregateId } },
      ];
      await runWithContext(source, async () => {
        for (const change of invalid) {
          await expect(consumer.handle({ ...event, ...change }, released)).rejects.toBeInstanceOf(
            PoisonEventError,
          );
        }
        await expect(
          consumer.handle(event, { ...released, key: wrongItem }),
        ).rejects.toBeInstanceOf(PoisonEventError);
      });
      expect(ingest).not.toHaveBeenCalled();
      expectNotDisclosed(logger.lines, [...privateFields, user, wrongItem]);
    });
  });

  describe('buyer purchase order receipts', () => {
    const buyer = 'ORG-BUYER';
    const supplier = 'ORG-SUPPLIER';
    const outsider = 'ORG-OUTSIDER';
    const event = purchaseOrderIssued(buyer, supplier);
    const source = createSystemContext({
      organizationId: buyer,
      callerService: event.producer,
      correlationId: event.correlationId,
    });
    const issued = { ...procurementDelivery, key: event.aggregateId };
    const retry = { ...issued, topic: issued.topic + '.retry' };
    const privateFields = [
      supplier,
      event.payload.rfqId,
      event.payload.quotationId,
      event.payload.approvalRequestId,
    ];

    it('binds retries to one buyer receipt and drops the underlying quotation', async () => {
      const { consumer, ingest, logger } = setup('procurement', 'rfq');
      const markers = new Set<string>();
      const receipts = new Set<string>();
      ingest.mockImplementation(async (intent) => {
        expect(getOrganizationId()).toBe(buyer);
        if (markers.has(intent.sourceEventId)) return { kind: 'DUPLICATE_EVENT' };
        markers.add(intent.sourceEventId);
        if (receipts.has(intent.dedupeKey)) return { kind: 'DEDUPED', seenCount: 2 };
        receipts.add(intent.dedupeKey);
        return { kind: 'CREATED' };
      });
      await runWithContext(source, async () => {
        await expect(consumer.handle(event, issued)).resolves.toBeUndefined();
        await expect(consumer.handle(event, retry)).resolves.toBe('SKIPPED');
        await expect(consumer.handle({ ...event, eventId: ulid() }, retry)).resolves.toBe(
          'SKIPPED',
        );
      });
      expect(markers.size).toBe(2);
      expect(receipts.size).toBe(1);
      expect(ingest).toHaveBeenCalledTimes(3);
      for (const [{ sourceStreamSeq, ...intent }] of ingest.mock.calls) {
        expect(sourceStreamSeq).toBe(1n);
        expect(intent).toMatchObject({
          organizationId: buyer,
          sourceTopic: issued.topic,
          sourcePartitionKey: event.aggregateId,
          subjectType: 'PurchaseOrder',
          subjectId: event.payload.purchaseOrderId,
          ruleKey: 'purchase-order.issued',
          contextData: {},
          correlationId: event.correlationId,
        });
        expectNotDisclosed(intent, privateFields);
      }
      expectNotDisclosed(logger.lines, privateFields);
    });

    it('requires the procurement service context for this buyer and the PO partition', async () => {
      const { consumer, ingest } = setup('procurement', 'rfq');
      await expect(consumer.handle(event, issued)).rejects.toBeInstanceOf(PoisonEventError);
      for (const change of [
        { organizationId: supplier },
        { organizationId: outsider },
        { callerService: 'other-service' },
        { authType: 'USER' as const },
        { roles: ['PROCUREMENT_USER'] },
      ]) {
        await expect(
          runWithContext({ ...source, ...change }, () => consumer.handle(event, issued)),
        ).rejects.toBeInstanceOf(PoisonEventError);
      }
      for (const change of [{ key: null }, { key: 'PO_' + ulid() }, { topic: delivery.topic }]) {
        await expect(
          runWithContext(source, () => consumer.handle(event, { ...issued, ...change })),
        ).rejects.toBeInstanceOf(PoisonEventError);
      }
      expect(ingest).not.toHaveBeenCalled();
    });

    it.each([
      { tenantId: undefined },
      { tenantId: outsider },
      { tenantId: supplier },
      { producer: 'other-service' },
      { eventVersion: 2 },
      { eventId: 'invalid' },
      { aggregateType: 'Order' },
      { aggregateId: 'PO_' + ulid() },
      { streamKey: undefined },
      { streamKey: 'PO_' + ulid() },
      { streamSeq: 0 },
      { streamSeq: undefined },
      { anonymous: true as const },
      { actor: undefined },
      ...[
        { purchaseOrderId: 'PO_' + ulid() },
        { purchaseOrderId: event.payload.approvalRequestId },
        { supplierOrganizationId: buyer },
        { organizationId: outsider },
        { quantity: 0 },
        { issuedAt: '2026-11-02T09:00:00.000Z' },
        { amountMinor: '918273645' },
      ].map((change) => ({ payload: { ...event.payload, ...change } })),
    ])('refuses invalid purchase order evidence %# before ingest', async (change) => {
      const { consumer, ingest, logger } = setup('procurement', 'rfq');
      const message = { ...event, ...change };
      await expect(
        runWithContext({ ...source, callerService: message.producer }, () =>
          consumer.handle(message, retry),
        ),
      ).rejects.toBeInstanceOf(PoisonEventError);
      expect(ingest).not.toHaveBeenCalled();
      expectNotDisclosed(logger.lines, [...privateFields, outsider, '918273645']);
    });
  });

  describe('grouped RFQ cancellation', () => {
    const buyer = 'ORG_' + ulid();
    const supplier = 'ORG_' + ulid();
    const event = rfqCancelled(buyer, supplier);
    const source = createSystemContext({
      organizationId: buyer,
      callerService: event.producer,
      correlationId: event.correlationId,
    });
    const cancelled = { ...procurementDelivery, key: event.aggregateId };
    const privateText = 'توضیحات خصوصی خریدار';
    const privateFields = [
      supplier,
      privateText,
      event.payload.reasonCode,
      event.payload.cancelledBy,
      event.payload.aggregationId,
    ];

    it('does not log buyer cancellation details on acceptance', async () => {
      const { consumer, ingest, logger } = setup('procurement', 'rfq');
      await runWithContext(source, () => consumer.handle(event, cancelled));
      expect(ingest).toHaveBeenCalledTimes(1);
      expectNotDisclosed([ingest.mock.calls, logger.lines], privateFields);
    });

    it('requires procurement service authority and the correct RFQ partition key', async () => {
      const { consumer, ingest, logger } = setup('procurement', 'rfq');
      await expect(consumer.handle(event, cancelled)).rejects.toBeInstanceOf(PoisonEventError);
      for (const change of [
        { callerService: 'other-service' },
        { authType: 'USER' as const },
        { roles: ['SUPPLIER'] },
      ]) {
        await expect(
          runWithContext({ ...source, ...change }, () => consumer.handle(event, cancelled)),
        ).rejects.toMatchObject({ reason: POISON_REASONS.TENANT_MISMATCH });
      }
      await expect(
        runWithContext(source, () => consumer.handle(event, { ...cancelled, key: supplier })),
      ).rejects.toMatchObject({ reason: POISON_REASONS.PAYLOAD_INVALID });
      expect(ingest).not.toHaveBeenCalled();
      expectNotDisclosed(logger.lines, privateFields);
    });

    it.each([
      { tenantId: supplier, owner: buyer, caller: supplier },
      { tenantId: buyer, owner: supplier, caller: buyer },
      { tenantId: buyer, owner: buyer, caller: supplier },
    ])('requires agreement between envelope, owner and service context %#', async (parties) => {
      const { consumer, ingest, logger } = setup('procurement', 'rfq');
      const message = {
        ...event,
        tenantId: parties.tenantId,
        payload: { ...event.payload, organizationId: parties.owner },
      };
      await expect(
        runWithContext({ ...source, organizationId: parties.caller }, () =>
          consumer.handle(message, cancelled),
        ),
      ).rejects.toMatchObject({ reason: POISON_REASONS.TENANT_MISMATCH });
      expect(ingest).not.toHaveBeenCalled();
      expectNotDisclosed(logger.lines, privateFields);
    });

    it.each([
      { producer: 'other-service' },
      { eventVersion: 2 },
      { eventId: 'invalid' },
      { aggregateType: 'PurchaseOrder' },
      { aggregateId: 'RFQ_' + ulid() },
      { streamKey: 'RFQ_' + ulid() },
      { streamSeq: undefined },
      { anonymous: true as const },
      { actor: { type: 'USER' as const, id: 'USR_' + ulid() } },
      { occurredAt: '2026-10-24T08:00:00.000Z' },
      ...[
        { aggregationId: undefined },
        { previousStatus: 'AWARDED' },
        { reasonCode: privateText },
        { cancelReason: privateText },
        { invitedSupplierOrganizationIds: [supplier] },
        { supplierOrganizationId: supplier },
        { amountMinor: '918273645' },
      ].map((change) => ({ payload: { ...event.payload, ...change } })),
    ])(
      'rejects invalid or over-disclosing cancellation evidence %# before ingest',
      async (change) => {
        const { consumer, ingest, logger } = setup('procurement', 'rfq');
        const message = { ...event, ...change };
        await expect(
          runWithContext(source, () => consumer.handle(message, cancelled)),
        ).rejects.toMatchObject({ reason: POISON_REASONS.PAYLOAD_INVALID });
        expect(ingest).not.toHaveBeenCalled();
        expectNotDisclosed(logger.lines, [...privateFields, '918273645']);
      },
    );
  });

  describe('confidential quotation acknowledgements', () => {
    const buyer = 'ORG_' + ulid();
    const supplier = 'ORG_' + ulid();
    const event = quotationSubmitted(buyer, supplier);
    const submitted = { ...procurementDelivery, key: event.aggregateId };
    const source = createSystemContext({
      organizationId: buyer,
      callerService: event.producer,
      correlationId: event.correlationId,
    });
    const confidential = [...quotationEvidence(event.payload), supplier, event.payload.submittedBy];

    it('keeps the supplier, submitter and receipt evidence out of the acceptance log', async () => {
      const { consumer, ingest, logger } = setup('procurement', 'rfq');
      await runWithContext(source, () => consumer.handle(event, submitted));
      expect(ingest).toHaveBeenCalledTimes(1);
      expectNotDisclosed(logger.lines, [...confidential, event.payload.rfqId]);
    });

    it('requires procurement service authority in the buyer tenant and a bound RFQ key', async () => {
      const { consumer, ingest, logger } = setup('procurement', 'rfq');
      await expect(consumer.handle(event, submitted)).rejects.toBeInstanceOf(PoisonEventError);
      for (const change of [
        { organizationId: supplier },
        { callerService: 'other-service' },
        { authType: 'USER' as const },
        { roles: ['SUPPLIER'] },
      ]) {
        await expect(
          runWithContext({ ...source, ...change }, () => consumer.handle(event, submitted)),
        ).rejects.toBeInstanceOf(PoisonEventError);
      }
      for (const change of [{ key: null }, { key: 'RFQ_' + ulid() }, { topic: delivery.topic }]) {
        await expect(
          runWithContext(source, () => consumer.handle(event, { ...submitted, ...change })),
        ).rejects.toBeInstanceOf(PoisonEventError);
      }
      expect(ingest).not.toHaveBeenCalled();
      expectNotDisclosed(logger.lines, confidential);
    });

    it.each([
      { tenantId: undefined },
      { tenantId: supplier },
      { producer: 'other-service' },
      { eventVersion: 2 },
      { eventId: 'invalid' },
      { aggregateType: 'Quotation' },
      { aggregateId: 'RFQ_' + ulid() },
      { streamKey: undefined },
      { streamKey: 'RFQ_' + ulid() },
      { streamSeq: 0 },
      { anonymous: true as const },
      { actor: undefined },
      { actor: { type: 'USER' as const, id: 'USR_' + ulid() } },
      { actor: { type: 'SERVICE' as const, id: event.payload.submittedBy } },
      {
        actor: { type: 'USER' as const, id: 'malformed' },
        payload: { ...event.payload, submittedBy: 'malformed' },
      },
      { occurredAt: '2026-10-22T09:00:01.000Z' },
      ...[
        { organizationId: 'ORG_' + ulid() },
        { supplierOrganizationId: buyer },
        { supplierOrganizationId: 'malformed' },
        { submittedBy: 'USR_' + ulid() },
        { revision: 2 },
        { receipt: event.payload.previousReceipt },
        { contentCommitment: 'invalid' },
        { unitPriceMinor: '123456789' },
        { ciphertext: 'private-sealed' },
        { note: 'private-bid' },
      ].map((change) => ({ payload: { ...event.payload, ...change } })),
    ])(
      'refuses inconsistent or excessive evidence %# without persisting or logging it',
      async (change) => {
        const { consumer, ingest, logger } = setup('procurement', 'rfq');
        await expect(
          runWithContext(source, () => consumer.handle({ ...event, ...change }, submitted)),
        ).rejects.toBeInstanceOf(PoisonEventError);
        expect(ingest).not.toHaveBeenCalled();
        expectNotDisclosed(logger.lines, [
          ...confidential,
          '123456789',
          'private-sealed',
          'private-bid',
        ]);
      },
    );
  });

  describe('confidential RFQ invitations', () => {
    const buyer = 'ORG-BUYER';
    const first = 'ORG-FIRST';
    const second = 'ORG-SECOND';
    const outsider = 'ORG-OUTSIDER';
    const event = rfqIssued(buyer, [first, second]);
    const source = createSystemContext({
      organizationId: buyer,
      callerService: event.producer,
      correlationId: event.correlationId,
    });
    const issued = { ...procurementDelivery, key: event.aggregateId };
    const retry = { ...issued, topic: issued.topic + '.retry' };
    const confidential = [
      buyer,
      first,
      second,
      event.payload.issuedBy,
      event.payload.productId,
      event.payload.aggregationId,
      event.payload.criteriaDigest,
      event.payload.keyId,
      event.payload.quotationClosingAt,
    ];

    it('resumes a partial commit per invitee even on a reordered replay', async () => {
      const { consumer, ingest, logger } = setup('procurement', 'rfq');
      const markers = new Set<string>();
      const committed: string[] = [];
      let interrupted = false;
      ingest.mockImplementation(async (intent) => {
        expect(getOrganizationId()).toBe(intent.organizationId);
        if (intent.organizationId === second && !interrupted) {
          interrupted = true;
          throw new Error('transaction interrupted');
        }
        if (markers.has(intent.sourceEventId)) return { kind: 'DUPLICATE_EVENT' };
        markers.add(intent.sourceEventId);
        committed.push(intent.organizationId);
        return { kind: 'CREATED' };
      });
      await runWithContext(source, async () => {
        await expect(consumer.handle(event, issued)).rejects.toThrow('transaction interrupted');
        expect(getOrganizationId()).toBe(buyer);
        expect(committed).toEqual([first]);
        const reordered = {
          ...event,
          payload: { ...event.payload, invitedSupplierOrganizationIds: [second, first] },
        };
        await expect(consumer.handle(reordered, retry)).resolves.toBeUndefined();
        await expect(consumer.handle(event, issued)).resolves.toBe('SKIPPED');
        expect(getOrganizationId()).toBe(buyer);
      });
      expect(committed).toEqual([first, second]);
      const receipts = ingest.mock.calls.map(([intent]) => intent);
      expect(receipts.map(({ organizationId }) => organizationId)).toEqual([
        first,
        second,
        second,
        first,
        first,
        second,
      ]);
      expect(new Set(receipts.map(({ dedupeKey }) => dedupeKey)).size).toBe(2);
      for (const { organizationId, sourceStreamSeq, ...intent } of receipts) {
        expect(intent).toMatchObject({
          sourceTopic: issued.topic,
          sourcePartitionKey: event.aggregateId,
          subjectType: 'Rfq',
          subjectId: event.aggregateId,
          ruleKey: 'rfq.invited',
          contextData: {},
          correlationId: event.correlationId,
        });
        expect(sourceStreamSeq).toBe(1n);
        expect(intent.sourceEventId.startsWith(event.eventId + ':')).toBe(true);
        expect(intent.sourceEventId.length).toBeLessThanOrEqual(64);
        expectNotDisclosed(
          intent,
          confidential.filter((value) => value !== organizationId),
        );
      }
      expectNotDisclosed(logger.lines, confidential);
    });

    it('visits the full contract limit with distinct receipt keys and heartbeats', async () => {
      const { consumer, ingest } = setup('procurement', 'rfq');
      const invitees = Array.from({ length: RFQ_MAX_INVITEES_LIMIT }, () => 'ORG_' + ulid());
      const heartbeat = jest.fn();
      const payload = { ...event.payload, invitedSupplierOrganizationIds: invitees };
      await runWithContext(source, () =>
        consumer.handle({ ...event, payload }, { ...issued, heartbeat }),
      );
      expect(ingest.mock.calls.map(([intent]) => intent.organizationId)).toEqual(invitees);
      expect(new Set(ingest.mock.calls.map(([intent]) => intent.sourceEventId)).size).toBe(
        invitees.length,
      );
      expect(heartbeat).toHaveBeenCalledTimes(invitees.length);
    });

    it('requires the authenticated issuing service in the buyer tenant and a bound source', async () => {
      const { consumer, ingest, logger } = setup('procurement', 'rfq');
      await expect(consumer.handle(event, issued)).rejects.toBeInstanceOf(PoisonEventError);
      for (const change of [
        { organizationId: first },
        { organizationId: outsider },
        { callerService: 'other-service' },
        { authType: 'USER' as const },
        { roles: ['SUPPLIER'] },
      ]) {
        await expect(
          runWithContext({ ...source, ...change }, () => consumer.handle(event, issued)),
        ).rejects.toBeInstanceOf(PoisonEventError);
      }
      for (const change of [
        { key: null },
        { key: 'RFQ_' + ulid() },
        { topic: 'rasta.economic.v1' },
      ]) {
        await expect(
          runWithContext(source, () => consumer.handle(event, { ...issued, ...change })),
        ).rejects.toBeInstanceOf(PoisonEventError);
      }
      expect(ingest).not.toHaveBeenCalled();
      expectNotDisclosed(logger.lines, [...confidential, outsider]);
    });

    it.each([
      { tenantId: undefined },
      { tenantId: first },
      { producer: 'other-service' },
      { eventVersion: 2 },
      { eventId: 'invalid' },
      { aggregateType: 'Order' },
      { aggregateId: 'RFQ_' + ulid() },
      { streamKey: undefined },
      { streamKey: 'RFQ_' + ulid() },
      { streamSeq: undefined },
      { streamSeq: 0 },
      { anonymous: true as const },
      { actor: undefined },
      { actor: { type: 'USER' as const, id: 'USR-OTHER' } },
      { actor: { type: 'SERVICE' as const, id: event.payload.issuedBy } },
      ...[
        { organizationId: outsider },
        { invitedSupplierOrganizationIds: [] },
        { invitedSupplierOrganizationIds: [first, buyer] },
        { invitedSupplierOrganizationIds: [first, first] },
        { invitedSupplierOrganizationIds: [first, 'malformed'] },
        {
          invitedSupplierOrganizationIds: Array.from(
            { length: RFQ_MAX_INVITEES_LIMIT + 1 },
            () => 'ORG_' + ulid(),
          ),
        },
        { confidentialBid: 'private-bid' },
        { criteriaDigest: 'private-digest' },
      ].map((change) => ({ payload: { ...event.payload, ...change } })),
    ])('refuses invalid evidence %# before writing any invitation', async (change) => {
      const { consumer, ingest, logger } = setup('procurement', 'rfq');
      await expect(
        runWithContext(source, () => consumer.handle({ ...event, ...change }, retry)),
      ).rejects.toBeInstanceOf(PoisonEventError);
      expect(ingest).not.toHaveBeenCalled();
      expectNotDisclosed(logger.lines, [
        ...confidential,
        outsider,
        'private-bid',
        'private-digest',
      ]);
    });
  });

  describe.each([
    { event: participationRuleChanged('ORG-ONE', 'USR-ONE', 2), terms: ['ORDER_COMPLETED'] },
    { event: recognitionRuleChanged('ORG-ONE', 'USR-ONE', 2), terms: privateRecognitionTerms },
  ])('$event.eventName receipts', ({ event, terms }) => {
    const economic = { topic: 'rasta.economic.v1', partition: 0 };
    const retry = { ...economic, topic: economic.topic + '.retry' };

    it('never persists or logs the actor or rule terms, including on refusal', async () => {
      const { consumer, ingest, logger } = setup('rewards');
      await consumer.handle(event, economic);
      const mismatch = { ...event, payload: { ...event.payload, changedBy: 'USR-TWO' } };
      const foreign = { ...event, payload: { ...event.payload, organizationId: 'ORG-TWO' } };
      await expect(consumer.handle(mismatch, retry)).rejects.toBeInstanceOf(PoisonEventError);
      await expect(consumer.handle(foreign, economic)).rejects.toBeInstanceOf(PoisonEventError);
      await expect(consumer.handle({ ...event, actor: undefined }, retry)).rejects.toBeInstanceOf(
        PoisonEventError,
      );
      expect(ingest).toHaveBeenCalledTimes(1);
      const [intent] = ingest.mock.calls[0]!;
      expectNotDisclosed(
        [{ ...intent, sourceStreamSeq: String(intent.sourceStreamSeq) }, logger.lines],
        ['USR-ONE', 'USR-TWO', 'ORG-TWO', 'private-label', ...terms, /\b98765\b/, /\b76543\b/],
        { input: [mismatch, foreign] },
      );
    });

    it('skips both live and retry deliveries without rewards', async () => {
      const { consumer, ingest } = setup('parts');
      for (const delivery of [economic, retry]) {
        await expect(consumer.handle(event, delivery)).resolves.toBe('SKIPPED');
      }
      expect(ingest).not.toHaveBeenCalled();
    });
  });

  describe('supplier notices', () => {
    const retry = { ...supplierDelivery, topic: supplierDelivery.topic + '.retry' };

    it.each(supplierTransitions)(
      'retries %s privately and skips both forms of replay',
      async (name) => {
        const { consumer, ingest, logger } = setup('procurement');
        const source = supplierTransition(name);
        const event = { ...source, payload: { ...source.payload, internalNote: privateReason } };
        const replay = { ...event, eventId: ulid(), streamSeq: 4 };
        const unavailable = new Error('ingest unavailable');
        const processed = new Set<string>();
        const created = new Set<string>();
        ingest
          .mockRejectedValueOnce(unavailable)
          .mockImplementation(async ({ sourceEventId, dedupeKey }): Promise<IngestOutcome> => {
            if (processed.has(sourceEventId)) return { kind: 'DUPLICATE_EVENT' };
            processed.add(sourceEventId);
            if (created.has(dedupeKey)) return { kind: 'DEDUPED', seenCount: 2 };
            created.add(dedupeKey);
            return { kind: 'CREATED' };
          });
        await expect(consumer.handle(event, supplierDelivery)).rejects.toBe(unavailable);
        await expect(consumer.handle(event, retry)).resolves.toBeUndefined();
        await expect(consumer.handle(event, supplierDelivery)).resolves.toBe('SKIPPED');
        await expect(consumer.handle(replay, retry)).resolves.toBe('SKIPPED');

        expect(ingest).toHaveBeenCalledTimes(4);
        expect(processed).toEqual(new Set([event.eventId, replay.eventId]));
        const intent = ingest.mock.calls[0]![0];
        expect(intent).toMatchObject({
          organizationId: event.tenantId,
          subjectType: event.aggregateType,
          subjectId: event.aggregateId,
          sourcePartitionKey: event.streamKey,
          sourceTopic: supplierDelivery.topic,
        });
        expect(intent.contextData).toEqual({ supplierId: event.streamKey });
        expect(created).toEqual(new Set([intent.dedupeKey]));
        expect(emailTemplateForRule(intent.ruleKey)).toBeUndefined();
        const rule = ruleForKey(intent.ruleKey)!;
        if (event.aggregateType === 'Qualification') {
          expect(rule.payloadSchema.parse(event.payload)).toEqual({
            supplierId: event.streamKey,
            organizationId: event.tenantId,
            qualificationId: event.aggregateId,
          });
        }
        const notice = renderInApp(rule.template, intent.contextData);
        expect(notice.actionPath).toBe('/suppliers/' + event.streamKey);
        expectNotDisclosed(
          [{ ...intent, sourceStreamSeq: String(intent.sourceStreamSeq) }, notice, logger.lines],
          [privateReason, privateActor],
          { input: event.payload },
        );
      },
    );

    it('keeps the two transitions and later episodes distinct on one supplier stream', async () => {
      const { consumer, ingest } = setup();
      const first = supplierTransition('SUPPLIER_SUSPENDED');
      const supplierId = first.streamKey!;
      const lifted = supplierTransition('SUPPLIER_REINSTATED', {
        supplierId,
        aggregateId: first.aggregateId,
      });
      const next = supplierTransition('SUPPLIER_SUSPENDED', { supplierId });
      for (const event of [first, lifted, { ...next, streamSeq: 4 }]) {
        await consumer.handle(event, supplierDelivery);
      }
      expect(new Set(ingest.mock.calls.map(([row]) => row.dedupeKey)).size).toBe(3);
    });

    it.each(supplierDecisions)('scopes %s to the qualification and tenant', async (name) => {
      const { consumer, ingest } = setup('parts');
      const first = supplierTransition(name);
      const supplierId = first.streamKey!;
      const next = supplierTransition(name, { supplierId });
      const foreign = supplierTransition(name, {
        supplierId,
        aggregateId: first.aggregateId,
        organizationId: 'ORG-FOREIGN',
      });
      for (const event of [first, { ...next, streamSeq: 4 }, foreign]) {
        await consumer.handle(event, supplierDelivery);
      }
      expect(new Set(ingest.mock.calls.map(([row]) => row.dedupeKey)).size).toBe(3);
    });

    it.each(supplierDecisions)(
      'fails closed on invalid %s decisions without exposing them',
      async (name) => {
        const { consumer, ingest, logger } = setup();
        const event = supplierTransition(name);
        const invalid =
          name === 'SUPPLIER_QUALIFIED'
            ? [{ qualifiedFor: [] }, { qualifiedFor: [privateReason] }]
            : [
                { rejectedFor: [] },
                { rejectedFor: [privateReason] },
                { reason: '' },
                { reason: privateReason.repeat(30) },
              ];
        for (const change of [...invalid, { decidedBy: '' }, { decidedAt: privateReason }]) {
          const payload = { ...event.payload, ...change };
          await expect(
            consumer.handle({ ...event, payload }, supplierDelivery),
          ).rejects.toMatchObject({
            name: 'PoisonEventError',
            message: expect.not.stringMatching(new RegExp(privateReason + '|' + privateActor)),
          });
        }
        expect(ingest).not.toHaveBeenCalled();
        expectNotDisclosed(logger.lines, [privateReason, privateActor], {
          input: [event.payload, invalid],
        });
      },
    );

    it.each(supplierTransitions)(
      'rejects misrouted or malformed %s before ingest',
      async (name) => {
        const { consumer, ingest, logger } = setup();
        const event = supplierTransition(name);
        const other = {
          SUPPLIER_QUALIFIED: 'SUPPLIER_REJECTED',
          SUPPLIER_REJECTED: 'SUPPLIER_QUALIFIED',
          SUPPLIER_SUSPENDED: 'SUPPLIER_REINSTATED',
          SUPPLIER_REINSTATED: 'SUPPLIER_SUSPENDED',
        }[name];
        const qualification = event.aggregateType === 'Qualification';
        const aggregateField = qualification ? 'qualificationId' : 'suspensionId';
        const unsafePath = event.streamKey + '/../other';
        for (const override of [
          { tenantId: 'ORG-FOREIGN' },
          { producer: 'marketplace-service' },
          { eventVersion: 2 },
          { aggregateType: 'Supplier' },
          { aggregateId: (qualification ? 'QLF_' : 'SSP_') + ulid() },
          { streamKey: 'SUP_' + ulid() },
          { streamKey: undefined },
          { streamSeq: 0 },
          { streamSeq: undefined },
          { eventName: other },
          {
            payload: { ...event.payload, [aggregateField]: privateActor },
            aggregateId: privateActor,
          },
          { payload: { ...event.payload, supplierId: privateActor }, streamKey: privateActor },
          { payload: { ...event.payload, supplierId: unsafePath }, streamKey: unsafePath },
        ]) {
          await expect(consumer.handle({ ...event, ...override }, retry)).rejects.toBeInstanceOf(
            PoisonEventError,
          );
        }
        await expect(consumer.handle(event, delivery)).rejects.toBeInstanceOf(PoisonEventError);
        expect(ingest).not.toHaveBeenCalled();
        const canaries =
          name === 'SUPPLIER_QUALIFIED' ? [privateActor] : [privateReason, privateActor];
        expectNotDisclosed(logger.lines, canaries, { input: event.payload });
      },
    );
  });

  it('keeps offer details out of dispatcher logs and rejected retry messages', async () => {
    const { consumer, ingest, logger } = setup();
    const marketplace = { topic: 'rasta.marketplace.v1', partition: 0 };
    const retry = { ...marketplace, topic: marketplace.topic + '.retry' };
    const supplier = 'ORG_' + ulid();
    const event = offerPublished(supplier);
    const { productId, unitPriceMinor } = event.payload;
    const invalid = {
      ...event,
      eventId: ulid(),
      payload: { ...event.payload, unitPriceMinor: String(unitPriceMinor) + '.50' },
    };

    await expect(consumer.handle(event, marketplace)).resolves.toBeUndefined();
    const refusal = await consumer.handle(invalid, retry).catch((error: unknown) => {
      if (!(error instanceof PoisonEventError)) throw error;
      return error.message;
    });
    expect(refusal).toContain('unitPriceMinor');
    expect(ingest).toHaveBeenCalledTimes(1);
    expectNotDisclosed(
      [logger.lines, refusal],
      [supplier, event.aggregateId, String(productId), String(unitPriceMinor)],
      { input: [event, invalid] },
    );
  });

  describe('supplier receipts when a published offer becomes unavailable', () => {
    const supplier = 'ORG_' + ulid();
    const foreign = 'ORG_' + ulid();
    const event = offerUpdated(supplier);
    const marketplace = { topic: 'rasta.marketplace.v1', partition: 0, key: event.aggregateId };
    const source = createSystemContext({
      organizationId: supplier,
      callerService: event.producer,
      correlationId: event.correlationId,
    });
    const privateValues = ['productId', 'unitPriceMinor', 'updatedBy'].map((key) =>
      String(event.payload[key]),
    );

    it.each(['DRAFT', 'SUSPENDED', 'WITHDRAWN'])(
      'keeps only the offer link for %s',
      async (status) => {
        const { consumer, ingest, logger } = setup();
        const payload = {
          ...event.payload,
          status,
          changedFields: ['availableQuantity', 'status'],
        };
        await runWithContext(source, () => consumer.handle({ ...event, payload }, marketplace));
        expect(ingest).toHaveBeenCalledTimes(1);
        const intent = ingest.mock.calls[0]![0];
        expect(intent).toMatchObject({
          organizationId: supplier,
          ruleKey: 'offer.updated',
          subjectType: 'Offer',
          subjectId: event.aggregateId,
          sourceStreamSeq: 2n,
        });
        expect(intent.contextData).toEqual({});
        expectNotDisclosed(
          [{ ...intent, sourceStreamSeq: intent.sourceStreamSeq?.toString() }, logger.lines],
          privateValues,
          { input: payload },
        );
      },
    );

    it.each([
      { previousStatus: 'DRAFT', changedFields: ['availableQuantity'] },
      { previousStatus: 'SUSPENDED', status: 'WITHDRAWN' },
    ])('ignores edits to unavailable offers %#', async (change) => {
      const { consumer, ingest } = setup();
      const payload = { ...event.payload, ...change };
      await expect(
        runWithContext(source, () => consumer.handle({ ...event, payload }, marketplace)),
      ).resolves.toBe('SKIPPED');
      expect(ingest).not.toHaveBeenCalled();
    });

    it.each([
      { tenantId: foreign },
      { producer: 'other-service' },
      { eventVersion: 2 },
      { aggregateType: 'Order' },
      { aggregateId: 'OFR_' + ulid() },
      { streamKey: 'OFR_' + ulid() },
      { streamKey: undefined },
      ...[undefined, 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1].map((streamSeq) => ({ streamSeq })),
      ...[
        { supplierOrganizationId: foreign },
        { offerId: 'OFR_' + ulid() },
        { status: 'PUBLISHED' },
        { changedFields: ['unitPriceMinor'] },
        { changedFields: ['status', 'status'] },
        { unitPriceMinor: 123 },
        { updatedBy: '' },
      ].map((change) => ({ payload: { ...event.payload, ...change } })),
    ])('rejects invalid offer evidence %# without disclosing terms', async (change) => {
      const { consumer, ingest, logger } = setup();
      await expect(
        runWithContext(source, () => consumer.handle({ ...event, ...change }, marketplace)),
      ).rejects.toBeInstanceOf(PoisonEventError);
      expect(ingest).not.toHaveBeenCalled();
      expectNotDisclosed(logger.lines, privateValues);
    });

    it('requires the marketplace service, supplier context and matching delivery key', async () => {
      const { consumer, ingest } = setup();
      await expect(consumer.handle(event, marketplace)).rejects.toBeInstanceOf(PoisonEventError);
      for (const change of [
        { organizationId: foreign },
        { callerService: 'other-service' },
        { authType: 'USER' as const },
        { roles: ['SUPPLIER'] },
      ]) {
        await expect(
          runWithContext({ ...source, ...change }, () => consumer.handle(event, marketplace)),
        ).rejects.toBeInstanceOf(PoisonEventError);
      }
      for (const change of [
        { key: null },
        { key: 'OFR_' + ulid() },
        { topic: 'rasta.economic.v1' },
      ]) {
        await expect(
          runWithContext(source, () => consumer.handle(event, { ...marketplace, ...change })),
        ).rejects.toBeInstanceOf(PoisonEventError);
      }
      expect(ingest).not.toHaveBeenCalled();
    });
  });

  describe('supplier receipts for submitted reviews', () => {
    const buyer = 'ORG_' + ulid();
    const supplier = 'ORG_' + ulid();
    const event = reviewSubmitted(supplier, buyer);
    const marketplace = {
      topic: 'rasta.marketplace.v1',
      partition: 0,
      key: event.streamKey ?? null,
    };
    const source = createSystemContext({
      organizationId: buyer,
      callerService: event.producer,
      correlationId: event.correlationId,
    });

    it('writes in supplier scope, restores buyer scope and retains only the order link', async () => {
      const { consumer, ingest, logger } = setup();
      const privateFields = {
        buyerName: 'PRIVATE-BUYER',
        comment: 'PRIVATE-REVIEW',
        totalAmountMinor: '918273645',
      };
      const payload = { ...event.payload, qualityRating: 3, ...privateFields };
      ingest.mockImplementationOnce(async () => {
        expect(getOrganizationId()).toBe(supplier);
        return { kind: 'CREATED' };
      });
      await runWithContext(source, async () => {
        await expect(consumer.handle({ ...event, payload }, marketplace)).resolves.toBeUndefined();
        expect(getOrganizationId()).toBe(buyer);
      });
      const intent = ingest.mock.calls[0]![0];
      expect(intent).toMatchObject({
        organizationId: supplier,
        ruleKey: 'review.submitted',
        subjectType: 'Review',
        subjectId: event.aggregateId,
        sourcePartitionKey: event.streamKey,
      });
      expect(intent.contextData).toEqual({ orderId: event.streamKey });
      expectNotDisclosed(
        [{ ...intent, sourceStreamSeq: intent.sourceStreamSeq?.toString() }, logger.lines],
        [buyer, ...Object.values(privateFields)],
        { input: payload },
      );
    });

    it('restores buyer scope when the supplier write fails', async () => {
      const { consumer, ingest } = setup();
      const failure = new Error('Synthetic write failure');
      ingest.mockImplementationOnce(async () => {
        expect(getOrganizationId()).toBe(supplier);
        throw failure;
      });
      await runWithContext(source, async () => {
        await expect(consumer.handle(event, marketplace)).rejects.toBe(failure);
        expect(getOrganizationId()).toBe(buyer);
      });
    });

    it('refuses an unsafe order link even if all source keys match', async () => {
      const { consumer, ingest, logger } = setup();
      const orderId = event.streamKey + '/../private';
      const invalid = { ...event, streamKey: orderId, payload: { ...event.payload, orderId } };
      await expect(
        runWithContext(source, () => consumer.handle(invalid, { ...marketplace, key: orderId })),
      ).rejects.toBeInstanceOf(PoisonEventError);
      expect(ingest).not.toHaveBeenCalled();
      expectNotDisclosed(logger.lines, [orderId]);
    });

    it.each([
      { tenantId: supplier },
      { payload: { ...event.payload, buyerOrganizationId: 'ORG_' + ulid() } },
      { payload: { ...event.payload, supplierOrganizationId: buyer } },
      { payload: { ...event.payload, supplierOrganizationId: '' } },
      { payload: { ...event.payload, orderId: 'ORD_' + ulid() } },
      { streamKey: 'ORD_' + ulid() },
      { aggregateId: 'REV_' + ulid() },
      { aggregateId: 'REV-invalid', payload: { ...event.payload, reviewId: 'REV-invalid' } },
      { aggregateType: 'Order' },
      { producer: 'other-service' },
      { streamSeq: 0 },
      { eventVersion: 2 },
      { payload: { ...event.payload, rating: 0 } },
      { payload: { ...event.payload, qualityRating: 6 } },
      { payload: { ...event.payload, submittedAt: 'invalid' } },
    ])('refuses inconsistent or malformed review evidence #%#', async (change) => {
      const { consumer, ingest, logger } = setup();
      const invalid = { ...event, ...change };
      await expect(
        runWithContext(source, () => consumer.handle(invalid, marketplace)),
      ).rejects.toBeInstanceOf(PoisonEventError);
      expect(ingest).not.toHaveBeenCalled();
      expectNotDisclosed(logger.lines, [buyer, supplier, event.aggregateId]);
    });

    it.each([{ key: null }, { key: 'ORD_' + ulid() }, { topic: 'rasta.economic.v1' }])(
      'rejects a conflicting transport route %#',
      async (change) => {
        const { consumer, ingest } = setup();
        await expect(
          runWithContext(source, () => consumer.handle(event, { ...marketplace, ...change })),
        ).rejects.toBeInstanceOf(PoisonEventError);
        expect(ingest).not.toHaveBeenCalled();
      },
    );

    it.each([
      { organizationId: supplier },
      { callerService: 'other-service' },
      { authType: 'USER' as const },
      { roles: ['SUPPLIER'] },
    ])('rejects a conflicting consumer context %#', async (change) => {
      const { consumer, ingest } = setup();
      await expect(
        runWithContext({ ...source, ...change }, () => consumer.handle(event, marketplace)),
      ).rejects.toBeInstanceOf(PoisonEventError);
      expect(ingest).not.toHaveBeenCalled();
    });

    it('requires the originating consumer context and the parts module', async () => {
      const { consumer, ingest } = setup();
      await expect(consumer.handle(event, marketplace)).rejects.toBeInstanceOf(PoisonEventError);
      expect(ingest).not.toHaveBeenCalled();
      const disabled = setup('rewards');
      await expect(
        runWithContext(source, () => disabled.consumer.handle(event, marketplace)),
      ).resolves.toBe('SKIPPED');
      expect(disabled.ingest).not.toHaveBeenCalled();
    });
  });

  describe('parts order notifications', () => {
    const buyer = 'ORG-BUYER';
    const supplier = 'ORG-SUPPLIER';
    const confirmation = orderConfirmed(buyer, supplier);
    const awaitingConfirmation = orderFundsHeld.makeEvent(buyer, supplier);
    const event = orderFulfilled(buyer, supplier);
    const receipt = orderReceiptConfirmed(event);
    const completion = orderCompleted(receipt);
    const failed = orderFailed(buyer, supplier);
    const failure = {
      ...failed,
      payload: { ...failed.payload, refusalReason: 'PRIVATE-REFUSAL' },
    };
    const start = orderSettlementStarted(buyer, supplier);
    const started = {
      ...start,
      payload: {
        ...start.payload,
        refusalReason: 'PRIVATE-REFUSAL',
        settlementId: 'PRIVATE-SETTLEMENT',
        recipientOrganizationId: 'ORG-FOREIGN',
      },
    };
    const settlement = {
      ...failure,
      eventName: 'ORDER_SETTLEMENT_FAILED',
      payload: {
        ...failure.payload,
        settlementId: 'PRIVATE-SETTLEMENT',
        recipientOrganizationId: 'ORG-FOREIGN',
      },
    };
    const marketplace = { topic: 'rasta.marketplace.v1', partition: 0 };
    const retry = { ...marketplace, topic: marketplace.topic + '.retry' };
    const marketplaceContext = createSystemContext({
      organizationId: buyer,
      callerService: 'marketplace-service',
      correlationId: ulid(),
    });

    it.each(orderFundsHolds)(
      'keeps $scenario private and prompts the supplier only for a confirmable order',
      async ({ makeEvent, status }) => {
        const { consumer, ingest, logger } = setup();
        const held = makeEvent(buyer, supplier);
        const { payload } = held;
        await runWithContext(marketplaceContext, async () => {
          await consumer.handle(held, { ...marketplace, key: held.aggregateId });
          await consumer.handle({ ...held, eventId: ulid() }, { ...retry, key: held.aggregateId });
        });
        const recipients = status === 'FUNDS_HELD' ? [buyer, supplier] : [buyer];
        expect(ingest.mock.calls.map(([row]) => row.organizationId)).toEqual([
          ...recipients,
          ...recipients,
        ]);
        const intent = ingest.mock.calls[0]![0];
        expect(ingest.mock.calls[recipients.length]![0].dedupeKey).toBe(intent.dedupeKey);
        expect(intent).toMatchObject({
          organizationId: buyer,
          ruleKey: 'order.funds-held',
          subjectType: 'Order',
          subjectId: held.aggregateId,
          classification: 'ROUTINE',
        });
        expect(intent.contextData).toEqual({ orderId: held.aggregateId, status });
        expect(emailTemplateForRule(intent.ruleKey)).toBeUndefined();
        const notice = renderInApp(ORDER_FUNDS_HELD_RULE.template, intent.contextData);
        expect(notice).toEqual({
          title: 'رزرو وجه سفارش قطعات',
          body:
            status === 'CANCELLING'
              ? 'وجه سفارش رزرو شد و لغو سفارش در جریان است. آزادسازی وجه هنوز تأیید نشده است.'
              : 'وجه سفارش رزرو شد. برای پیگیری، جزئیات سفارش را ببینید.',
          actionPath: '/orders/' + held.aggregateId,
        });
        const financial = [String(payload.transactionId), String(payload.totalAmountMinor), 'IRR'];
        expectNotDisclosed(
          [{ ...intent, sourceStreamSeq: String(intent.sourceStreamSeq) }, notice, logger.lines],
          [supplier, ...financial],
          { input: payload },
        );
        if (status === 'FUNDS_HELD') {
          const seller = ingest.mock.calls[1]![0];
          expect(seller).toMatchObject({
            ruleKey: 'order.funds-held-supplier',
            subjectType: 'Order',
            subjectId: held.aggregateId,
            sourceEventId: held.eventId + ':order.funds-held-supplier',
          });
          expect(seller.contextData).toEqual({ orderId: held.aggregateId });
          expect(seller.dedupeKey).not.toBe(intent.dedupeKey);
          expect(ingest.mock.calls[3]![0].dedupeKey).toBe(seller.dedupeKey);
          expect(emailTemplateForRule(seller.ruleKey)).toBeUndefined();
          expectNotDisclosed(
            { ...seller, sourceStreamSeq: String(seller.sourceStreamSeq) },
            [buyer, ...financial],
            { input: payload },
          );
        }
      },
    );

    it('rejects misrouted or invalid holds before ingest without logging payment details', async () => {
      const { consumer, ingest, logger } = setup();
      const held = awaitingConfirmation;
      const { payload } = held;
      for (const override of [
        { eventId: held.eventId + ':order.funds-held-supplier' },
        { streamKey: undefined },
        { streamSeq: undefined },
        { streamSeq: 0 },
        { streamSeq: 1.5 },
        { tenantId: supplier },
        { tenantId: 'ORG-FOREIGN' },
        { producer: 'economic-service' },
        { eventVersion: 2 },
        { aggregateType: 'Transaction' },
        { aggregateId: 'ORD_' + ulid() },
        { streamKey: 'ORD_' + ulid() },
        { payload: { ...payload, supplierOrganizationId: buyer } },
        { payload: { ...payload, status: 'CANCELLED' } },
        { payload: { ...payload, heldAt: 'invalid' } },
        { payload: { ...payload, transactionId: 'PRIVATE-INVALID' } },
        { payload: { ...payload, totalAmountMinor: '1.5' } },
      ]) {
        await expect(
          runWithContext(marketplaceContext, () =>
            consumer.handle({ ...held, ...override }, retry),
          ),
        ).rejects.toBeInstanceOf(PoisonEventError);
      }
      await expect(
        runWithContext(marketplaceContext, () => consumer.handle(held, delivery)),
      ).rejects.toBeInstanceOf(PoisonEventError);
      expect(ingest).not.toHaveBeenCalled();
      expectNotDisclosed(
        logger.lines,
        [
          supplier,
          String(payload.transactionId),
          String(payload.totalAmountMinor),
          'PRIVATE-INVALID',
        ],
        { input: { ...payload, invalid: 'PRIVATE-INVALID' } },
      );
    });

    it.each(returnDecisions)(
      'keeps $scenario private and keys retries by recipient, return and outcome',
      async ({ makeEvent, ruleKey, title, supplierNotice }) => {
        const { consumer, ingest, logger } = setup();
        const decision = makeEvent(buyer, supplier);
        const { payload } = decision;
        await runWithContext(marketplaceContext, async () => {
          await consumer.handle(decision, marketplace);
          await consumer.handle(decision, retry);
          await consumer.handle({ ...decision, eventId: ulid(), streamSeq: 3 }, retry);
          await consumer.handle(makeEvent(buyer, supplier, payload.orderId), marketplace);
        });

        const intents = ingest.mock.calls.map(([entry]) => entry);
        const recipients = [buyer, supplier];
        expect(intents.map((entry) => entry.organizationId)).toEqual(
          Array(4).fill(recipients).flat(),
        );
        expect(new Set(intents.map((entry) => entry.dedupeKey)).size).toBe(2 * recipients.length);
        for (const organizationId of recipients) {
          const isBuyer = organizationId === buyer;
          const entries = intents.filter((entry) => entry.organizationId === organizationId);
          const intent = entries[0]!;
          expect(entries.slice(0, 3).map((entry) => entry.dedupeKey)).toEqual(
            Array(3).fill(intent.dedupeKey),
          );
          expect(entries[3]!.dedupeKey).not.toBe(intent.dedupeKey);
          const recipientRule = isBuyer ? ruleKey : ruleKey + '-supplier';
          expect(intent).toMatchObject({
            ruleKey: recipientRule,
            templateKey: recipientRule + '.in-app',
            subjectType: 'ReturnRequest',
            subjectId: payload.returnRequestId,
            sourceTopic: marketplace.topic,
            classification: 'ROUTINE',
          });
          expect(intent.contextData).toEqual({ returnRequestId: payload.returnRequestId });
          const rule = ruleForKey(recipientRule)!;
          expect(rule.recipientRoles).toEqual([
            'ORGANIZATION_ADMIN',
            isBuyer ? 'PROCUREMENT_USER' : 'SUPPLIER',
          ]);
          expect(emailTemplateForRule(recipientRule)).toBeUndefined();
          const notice = renderInApp(rule.template, intent.contextData);
          expect(notice).toEqual({
            ...(isBuyer
              ? { title, body: 'برای مشاهدهٔ نتیجه، صفحهٔ درخواست مرجوعی را ببینید.' }
              : supplierNotice),
            actionPath: '/returns/' + payload.returnRequestId,
          });
          expectNotDisclosed(
            [{ ...intent, sourceStreamSeq: String(intent.sourceStreamSeq) }, notice, logger.lines],
            [
              isBuyer ? supplier : buyer,
              payload.orderId,
              'PRIVATE-ACTOR',
              'PRIVATE-LINE',
              'PRIVATE-PRODUCT',
            ],
            { input: payload },
          );
        }
      },
    );

    it.each(returnDecisions)(
      'refuses a foreign or malformed $scenario before ingest',
      async ({ makeEvent, ruleKey }) => {
        const { consumer, ingest, logger } = setup();
        const decision = makeEvent(buyer, supplier);
        const { payload } = decision;
        for (const override of [
          { tenantId: supplier },
          { tenantId: 'ORG-FOREIGN' },
          { producer: 'inventory-service' },
          { eventVersion: 2 },
          {
            eventName:
              decision.eventName === 'RETURN_AUTHORIZED' ? 'RETURN_REJECTED' : 'RETURN_AUTHORIZED',
          },
          { aggregateType: 'Order' },
          { aggregateId: 'RET_' + ulid() },
          { streamKey: payload.orderId },
          { eventId: decision.eventId + ':' + ruleKey + '-supplier' },
          { streamKey: undefined },
          { streamSeq: undefined },
          { streamSeq: 0 },
          { streamSeq: 1.5 },
          { payload: { ...payload, buyerOrganizationId: 'ORG-FOREIGN' } },
          { payload: { ...payload, recipientOrganizationId: 'ORG-FOREIGN' } },
          { payload: { ...payload, supplierOrganizationId: undefined } },
          { payload: { ...payload, supplierOrganizationId: buyer } },
          { payload: { ...payload, returnVersion: 1 } },
          { payload: { ...payload, lines: [] } },
          { payload: { ...payload, reason: 'PRIVATE-REASON' } },
        ]) {
          await expect(
            runWithContext(marketplaceContext, () =>
              consumer.handle({ ...decision, ...override }, retry),
            ),
          ).rejects.toBeInstanceOf(PoisonEventError);
        }
        await expect(
          runWithContext(marketplaceContext, () => consumer.handle(decision, delivery)),
        ).rejects.toBeInstanceOf(PoisonEventError);
        expect(ingest).not.toHaveBeenCalled();
        expectNotDisclosed(
          logger.lines,
          [supplier, 'PRIVATE-ACTOR', 'PRIVATE-LINE', 'PRIVATE-PRODUCT', 'PRIVATE-REASON'],
          { input: { ...payload, reason: 'PRIVATE-REASON' } },
        );
      },
    );

    it('keeps transit and receipt notices distinct for each party', async () => {
      const { consumer, ingest, logger } = setup();
      const transit = returnInTransit(buyer, supplier);
      const { payload } = transit;
      const { returnRequestId, orderId, returnShipmentId, lines } = payload;
      const received = returnReceived(buyer, supplier, orderId);
      await runWithContext(marketplaceContext, async () => {
        await consumer.handle(transit, marketplace);
        await consumer.handle({ ...transit, eventId: ulid() }, retry);
        await consumer.handle(
          {
            ...received,
            aggregateId: returnRequestId,
            streamKey: returnRequestId,
            payload: { ...received.payload, returnRequestId, returnShipmentId, lines },
          },
          marketplace,
        );
      });
      const intents = ingest.mock.calls.map(([intent]) => intent);
      expect(intents.map(({ ruleKey }) => ruleKey)).toEqual([
        'return.in-transit',
        'return.in-transit-supplier',
        'return.in-transit',
        'return.in-transit-supplier',
        'return.received',
        'return.received-supplier',
      ]);
      const intent = intents[0]!;
      expect(intents[1]!.organizationId).toBe(supplier);
      expect(intents[2]!.dedupeKey).toBe(intent.dedupeKey);
      expect(intents[3]!.dedupeKey).toBe(intents[1]!.dedupeKey);
      expect(intents[4]!.organizationId).toBe(buyer);
      expect(intents[4]!.dedupeKey).not.toBe(intent.dedupeKey);
      expect(intents[5]!.organizationId).toBe(supplier);
      expect(intents[5]!.dedupeKey).not.toBe(intents[1]!.dedupeKey);
      expect(intent).toMatchObject({
        organizationId: buyer,
        subjectType: 'ReturnRequest',
        subjectId: returnRequestId,
        templateKey: 'return.in-transit.in-app',
        sourceStreamSeq: 3n,
      });
      expect(intent.contextData).toEqual({ returnRequestId });
      expect(emailTemplateForRule(intent.ruleKey)).toBeUndefined();
      const notice = renderInApp(ruleForKey(intent.ruleKey)!.template, intent.contextData);
      expect(notice).toEqual({
        title: 'مرسولهٔ مرجوعی در راه است',
        body: 'برای پیگیری مرسوله، صفحهٔ درخواست مرجوعی را ببینید.',
        actionPath: '/returns/' + returnRequestId,
      });
      expectNotDisclosed(
        [{ ...intent, sourceStreamSeq: String(intent.sourceStreamSeq) }, notice, logger.lines],
        [supplier, orderId, returnShipmentId, 'PRIVATE-RETURN-LINE', 'PRIVATE-PRODUCT'],
        { input: payload },
      );
    });

    it('rejects mismatched parties, sources and invalid transit details before ingest', async () => {
      const { consumer, ingest, logger } = setup();
      const transit = returnInTransit(buyer, supplier);
      const { payload } = transit;
      for (const override of [
        { tenantId: supplier },
        { tenantId: 'ORG-FOREIGN' },
        { payload: { ...payload, buyerOrganizationId: 'ORG-FOREIGN' } },
        { payload: { ...payload, supplierOrganizationId: buyer } },
        { producer: 'inventory-service' },
        { aggregateId: 'RET_' + ulid() },
        { streamKey: payload.orderId },
        { payload: { ...payload, returnVersion: 4 } },
        { payload: { ...payload, returnShipmentId: payload.orderId } },
        { payload: { ...payload, inTransitAt: 'invalid' } },
        { payload: { ...payload, trackingCode: 'PRIVATE-TRACKING' } },
        { payload: { ...payload, refund: 'PRIVATE-REFUND' } },
      ]) {
        await expect(
          runWithContext(marketplaceContext, () =>
            consumer.handle({ ...transit, ...override }, retry),
          ),
        ).rejects.toBeInstanceOf(PoisonEventError);
      }
      expect(ingest).not.toHaveBeenCalled();
      expectNotDisclosed(
        logger.lines,
        [supplier, payload.orderId, payload.returnShipmentId, 'PRIVATE-TRACKING', 'PRIVATE-REFUND'],
        { input: { ...payload, trackingCode: 'PRIVATE-TRACKING', refund: 'PRIVATE-REFUND' } },
      );
    });

    it('keeps a partial receipt distinct from authorization and resolution for the same return', async () => {
      const { consumer, ingest, logger } = setup();
      const received = returnReceived(buyer, supplier);
      const { payload } = received;
      const { returnRequestId, orderId, lines, returnShipmentId } = payload;
      const authorized = returnAuthorization.makeEvent(buyer, supplier, orderId);
      const resolved = returnResolved(buyer, supplier, orderId);
      const subject = { aggregateId: returnRequestId, streamKey: returnRequestId };
      await runWithContext(marketplaceContext, async () => {
        await consumer.handle(
          {
            ...authorized,
            ...subject,
            payload: { ...authorized.payload, returnRequestId, lines },
          },
          marketplace,
        );
        await consumer.handle(received, marketplace);
        await consumer.handle({ ...received, eventId: ulid() }, retry);
        await consumer.handle(
          {
            ...resolved,
            ...subject,
            payload: { ...resolved.payload, returnRequestId, returnShipmentId, outcomes: [] },
          },
          marketplace,
        );
      });
      const intents = ingest.mock.calls.map(([intent]) => intent);
      expect(intents.map(({ ruleKey }) => ruleKey)).toEqual([
        'return.authorized',
        'return.authorized-supplier',
        'return.received',
        'return.received-supplier',
        'return.received',
        'return.received-supplier',
        'return.resolved',
        'return.resolved-supplier',
      ]);
      expect(intents[4]!.dedupeKey).toBe(intents[2]!.dedupeKey);
      expect(intents[5]!.dedupeKey).toBe(intents[3]!.dedupeKey);
      expect(new Set(intents.map(({ dedupeKey }) => dedupeKey)).size).toBe(6);
      for (const [intent, organizationId, counterparty, title] of [
        [intents[2]!, buyer, supplier, 'تأمین‌کننده دریافت مرسولهٔ مرجوعی را ثبت کرد'],
        [intents[3]!, supplier, buyer, 'دریافت مرسولهٔ مرجوعی ثبت شد'],
      ] as const) {
        expect(intent).toMatchObject({
          organizationId,
          subjectType: 'ReturnRequest',
          subjectId: returnRequestId,
          templateKey: intent.ruleKey + '.in-app',
          sourceStreamSeq: 4n,
        });
        expect(intent.contextData).toEqual({ returnRequestId });
        expect(emailTemplateForRule(intent.ruleKey)).toBeUndefined();
        const notice = renderInApp(ruleForKey(intent.ruleKey)!.template, intent.contextData);
        expect(notice).toEqual({
          title,
          body: 'برای مشاهدهٔ جزئیات، صفحهٔ درخواست مرجوعی را ببینید.',
          actionPath: '/returns/' + returnRequestId,
        });
        expectNotDisclosed(
          [{ ...intent, sourceStreamSeq: String(intent.sourceStreamSeq) }, notice, logger.lines],
          [counterparty, orderId, returnShipmentId, 'PRIVATE-RETURN-LINE', 'PRIVATE-PRODUCT'],
          { input: payload },
        );
      }
    });

    it('rejects mismatched parties and invalid return receipts before ingest', async () => {
      const { consumer, ingest, logger } = setup();
      const received = returnReceived(buyer, supplier);
      const { payload } = received;
      for (const override of [
        { eventId: received.eventId + ':return.received-supplier' },
        { tenantId: supplier },
        { tenantId: 'ORG-FOREIGN' },
        { payload: { ...payload, buyerOrganizationId: 'ORG-FOREIGN' } },
        { payload: { ...payload, supplierOrganizationId: buyer } },
        { producer: 'inventory-service' },
        { aggregateId: 'RET_' + ulid() },
        { streamKey: payload.orderId },
        { streamKey: undefined },
        { streamSeq: undefined },
        { streamSeq: 0 },
        { payload: { ...payload, recipientOrganizationId: 'ORG-FOREIGN' } },
        { payload: { ...payload, returnVersion: 6 } },
        { payload: { ...payload, receivedLines: [] } },
        {
          payload: {
            ...payload,
            receivedLines: [...payload.receivedLines, ...payload.receivedLines],
          },
        },
        { payload: { ...payload, refund: 'PRIVATE-REFUND' } },
      ]) {
        await expect(
          runWithContext(marketplaceContext, () =>
            consumer.handle({ ...received, ...override }, retry),
          ),
        ).rejects.toBeInstanceOf(PoisonEventError);
      }
      expect(ingest).not.toHaveBeenCalled();
      expectNotDisclosed(logger.lines, [supplier, payload.orderId, 'PRIVATE-REFUND'], {
        input: { ...payload, refund: 'PRIVATE-REFUND' },
      });
    });

    it('keys resolution replays by party and return and reveals only the return link', async () => {
      const { consumer, ingest, logger } = setup();
      const resolved = returnResolved(buyer, supplier);
      const { payload } = resolved;
      const other = returnResolved(buyer, supplier, payload.orderId);
      await runWithContext(marketplaceContext, async () => {
        await consumer.handle(resolved, marketplace);
        await consumer.handle(resolved, retry);
        // A dispatch release can advance the stream independently of returnVersion.
        await consumer.handle({ ...resolved, eventId: ulid(), streamSeq: 7 }, retry);
        await consumer.handle(
          { ...other, payload: { ...other.payload, outcomes: [] } },
          marketplace,
        );
      });
      const intents = ingest.mock.calls.map(([entry]) => entry);
      const keys = intents.map(({ dedupeKey }) => dedupeKey);
      expect(keys).toHaveLength(8);
      expect(keys.slice(2, 4)).toEqual(keys.slice(0, 2));
      expect(keys.slice(4, 6)).toEqual(keys.slice(0, 2));
      expect(new Set(keys).size).toBe(4);
      expect(RETURN_RESOLVED_RULE.recipientRoles).toEqual([
        'ORGANIZATION_ADMIN',
        'PROCUREMENT_USER',
      ]);
      for (const [intent, organizationId, counterparty, ruleKey] of [
        [intents[0]!, buyer, supplier, 'return.resolved'],
        [intents[1]!, supplier, buyer, 'return.resolved-supplier'],
      ] as const) {
        expect(intent).toMatchObject({
          organizationId,
          ruleKey,
          templateKey: ruleKey + '.in-app',
          subjectType: 'ReturnRequest',
          subjectId: payload.returnRequestId,
          sourceTopic: marketplace.topic,
          sourceStreamSeq: 6n,
          classification: 'ROUTINE',
        });
        expect(intent.contextData).toEqual({ returnRequestId: payload.returnRequestId });
        expect(emailTemplateForRule(ruleKey)).toBeUndefined();
        const notice = renderInApp(ruleForKey(ruleKey)!.template, intent.contextData);
        expect(notice).toEqual({
          title: 'تکلیف کالای مرجوعی مشخص شد',
          body: 'برای مشاهدهٔ نتیجه، صفحهٔ درخواست مرجوعی را ببینید.',
          actionPath: '/returns/' + payload.returnRequestId,
        });
        expectNotDisclosed(
          [{ ...intent, sourceStreamSeq: String(intent.sourceStreamSeq) }, notice, logger.lines],
          [
            counterparty,
            payload.orderId,
            payload.returnShipmentId,
            'PRIVATE-RETURN-LINE',
            'PRIVATE-PRODUCT',
            'RESTOCK',
          ],
          { input: payload },
        );
      }
    });

    it('refuses mismatched return envelopes and malformed physical resolutions before ingest', async () => {
      const { consumer, ingest, logger } = setup();
      const resolved = returnResolved(buyer, supplier);
      const { payload } = resolved;
      for (const override of [
        { eventId: 'invalid' },
        { tenantId: supplier },
        { tenantId: 'ORG-FOREIGN' },
        { producer: 'inventory-service' },
        { eventVersion: 6 },
        { aggregateType: 'Order' },
        { aggregateId: 'RET_' + ulid() },
        { streamKey: payload.orderId },
        { streamKey: undefined },
        { streamSeq: undefined },
        { streamSeq: 0 },
        { payload: { ...payload, supplierOrganizationId: buyer } },
        { payload: { ...payload, recipientOrganizationId: 'ORG-FOREIGN' } },
        { payload: { ...payload, returnVersion: 5 } },
        { payload: { ...payload, returnRequestId: '../orders' } },
        { payload: { ...payload, lines: [] } },
        { payload: { ...payload, outcomes: [...payload.outcomes, ...payload.outcomes] } },
        { payload: { ...payload, outcomes: [{ ...payload.outcomes[0], quantity: 0 }] } },
        { payload: { ...payload, reason: 'PRIVATE-REASON' } },
        { payload: { ...payload, refund: 'PRIVATE-REFUND' } },
      ]) {
        await expect(
          runWithContext(marketplaceContext, () =>
            consumer.handle({ ...resolved, ...override }, retry),
          ),
        ).rejects.toBeInstanceOf(PoisonEventError);
      }
      await expect(
        runWithContext(marketplaceContext, () => consumer.handle(resolved, delivery)),
      ).rejects.toBeInstanceOf(PoisonEventError);
      expect(ingest).not.toHaveBeenCalled();
      expectNotDisclosed(
        logger.lines,
        [supplier, 'PRIVATE-RETURN-LINE', 'PRIVATE-PRODUCT', 'PRIVATE-REASON', 'PRIVATE-REFUND'],
        {
          input: { ...payload, reason: 'PRIVATE-REASON', refund: 'PRIVATE-REFUND' },
        },
      );
    });

    it('shows placement and the Tehran promise date separately from acceptance, without prices', async () => {
      const { consumer, ingest, logger } = setup();
      const placed = orderCreated(buyer, supplier);
      const orderId = placed.aggregateId;
      const payload = { ...placed.payload, quotationAmount: '123456789', note: 'PRIVATE-NOTE' };
      await runWithContext(marketplaceContext, async () => {
        await consumer.handle({ ...placed, payload }, marketplace);
        await consumer.handle(
          {
            ...confirmation,
            aggregateId: orderId,
            streamKey: orderId,
            streamSeq: 2,
            payload: { ...confirmation.payload, orderId },
          },
          marketplace,
        );
      });
      expect(ingest).toHaveBeenCalledTimes(4);
      const intent = ingest.mock.calls[0]![0];
      const received = ingest.mock.calls[1]![0];
      const accepted = ingest.mock.calls[2]![0];
      const acknowledged = ingest.mock.calls[3]![0];
      expect(intent).toMatchObject({
        organizationId: buyer,
        ruleKey: 'order.created',
        sourceEventId: placed.eventId,
        subjectType: 'Order',
        subjectId: orderId,
        classification: 'ROUTINE',
        severity: 'INFO',
      });
      expect(accepted.ruleKey).toBe('order.confirmed');
      expect(acknowledged.ruleKey).toBe('order.confirmed-supplier');
      expect(acknowledged.dedupeKey).not.toBe(received.dedupeKey);
      expect(received).toMatchObject({
        organizationId: supplier,
        ruleKey: 'order.created-supplier',
        sourceEventId: placed.eventId + ':order.created-supplier',
        subjectType: 'Order',
        subjectId: orderId,
        classification: 'ROUTINE',
        severity: 'INFO',
      });
      expect(received.contextData).toEqual({ orderId });
      expect(received.dedupeKey).not.toBe(intent.dedupeKey);
      expect(emailTemplateForRule(received.ruleKey)).toBeUndefined();
      const sellerNotice = renderInApp(ORDER_CREATED_SUPPLIER_RULE.template, received.contextData);
      expect(sellerNotice).toEqual({
        title: 'سفارش جدید قطعات دریافت شد',
        body: 'برای بررسی سفارش، جزئیات آن را ببینید.',
        actionPath: '/orders/' + orderId,
      });
      expect(intent.dedupeKey).not.toBe(accepted.dedupeKey);
      expect(intent.contextData).toEqual({
        orderId,
        promisedDeliveryAt: placed.payload.promisedDeliveryAt,
      });
      expect(emailTemplateForRule(intent.ruleKey)).toBeUndefined();
      const notice = renderInApp(ORDER_CREATED_RULE.template, intent.contextData);
      expect(notice).toEqual({
        title: 'سفارش قطعات ثبت شد',
        body: `شمارهٔ سفارش شما ${orderId} است. تاریخ وعده‌داده‌شده برای تحویل 1405/06/30 است.`,
        actionPath: '/orders/' + orderId,
      });
      expectNotDisclosed(
        [
          { ...intent, sourceStreamSeq: intent.sourceStreamSeq?.toString() },
          notice,
          sellerNotice,
          received.contextData,
          logger.lines,
        ],
        [
          supplier,
          'PRIVATE-OFFER',
          'PRIVATE-PRODUCT',
          '918273646',
          '459136823',
          '123456789',
          'PRIVATE-NOTE',
        ],
        { input: payload },
      );
    });

    it('keeps legacy placement undated and deduplicates a zero-lead-time replay', async () => {
      const { consumer, ingest } = setup();
      const placed = orderCreated(buyer, supplier);
      const payload = { ...placed.payload };
      delete payload.promisedDeliveryAt;
      await runWithContext(marketplaceContext, async () => {
        await consumer.handle({ ...placed, payload }, marketplace);
        await consumer.handle(
          {
            ...placed,
            eventId: ulid(),
            payload: { ...payload, promisedDeliveryAt: placed.occurredAt },
          },
          retry,
        );
      });
      const legacy = ingest.mock.calls[0]![0];
      const replay = ingest.mock.calls[2]![0];
      expect(ingest.mock.calls[3]![0].dedupeKey).toBe(ingest.mock.calls[1]![0].dedupeKey);
      expect(legacy.contextData).toEqual({ orderId: placed.aggregateId });
      expect(renderInApp(ORDER_CREATED_RULE.template, legacy.contextData).body).toBe(
        `شمارهٔ سفارش شما ${placed.aggregateId} است.`,
      );
      expect(replay.contextData.promisedDeliveryAt).toBe(placed.occurredAt);
      expect(replay.dedupeKey).toBe(legacy.dedupeKey);
    });

    const supplierReturns = [
      {
        record: returnReceipts(buyer, supplier, 'REQUESTED').requested,
        ruleKey: 'return.requested-supplier',
      },
      ...returnDecisions.map(({ makeEvent, ruleKey }) => ({
        record: makeEvent(buyer, supplier),
        ruleKey: ruleKey + '-supplier',
      })),
      ...cancellationCases.map(({ cancelledFrom }) => ({
        record: returnReceipts(buyer, supplier, cancelledFrom).cancelled,
        ruleKey: 'return.cancelled-supplier',
      })),
      { record: returnInTransit(buyer, supplier), ruleKey: 'return.in-transit-supplier' },
      { record: returnReceived(buyer, supplier), ruleKey: 'return.received-supplier' },
      { record: returnInspected(buyer, supplier), ruleKey: 'return.inspected-supplier' },
      { record: returnResolved(buyer, supplier), ruleKey: 'return.resolved-supplier' },
    ];
    const failureAndSettlementReceipts = [
      { record: failure, ruleKey: 'order.failed-supplier' },
      { record: started, ruleKey: 'order.settlement-started-supplier' },
      { record: settlement, ruleKey: 'order.settlement-failed-supplier' },
    ];

    it.each([
      { record: orderCreated(buyer, supplier), ruleKey: 'order.created-supplier' },
      { record: awaitingConfirmation, ruleKey: 'order.funds-held-supplier' },
      { record: confirmation, ruleKey: 'order.confirmed-supplier' },
      { record: event, ruleKey: 'order.fulfilled-supplier' },
      { record: receipt, ruleKey: 'order.receipt-confirmed-supplier' },
      { record: completion, ruleKey: 'order.completed-supplier' },
      ...failureAndSettlementReceipts,
      ...supplierReturns,
    ])(
      'finishes a failed $ruleKey write on replay and restores buyer scope',
      async ({ record, ruleKey }) => {
        const { consumer, ingest } = setup();
        const scopes: string[] = [];
        ingest.mockImplementation(async () => {
          scopes.push(getOrganizationId());
          if (scopes.length === 2) throw new Error('Supplier write unavailable');
          return {
            kind: scopes.length === 1 || scopes.length === 4 ? 'CREATED' : 'DUPLICATE_EVENT',
          };
        });
        await runWithContext(marketplaceContext, async () => {
          await expect(consumer.handle(record, marketplace)).rejects.toThrow(
            'Supplier write unavailable',
          );
          expect(getOrganizationId()).toBe(buyer);
          await expect(consumer.handle(record, retry)).resolves.toBeUndefined();
          await expect(consumer.handle(record, retry)).resolves.toBe('SKIPPED');
          expect(getOrganizationId()).toBe(buyer);
        });
        expect(scopes).toEqual([buyer, supplier, buyer, supplier, buyer, supplier]);
        expect(ingest.mock.calls.map(([row]) => row.sourceEventId)).toEqual(
          Array(3)
            .fill([record.eventId, record.eventId + ':' + ruleKey])
            .flat(),
        );
      },
    );

    const dualReceipts = [
      orderCreated(buyer, supplier),
      ...supplierReturns.map(({ record }) => record),
      awaitingConfirmation,
      confirmation,
      failure,
      event,
      receipt,
      completion,
      started,
      settlement,
      orderCancelled(event),
      orderDisputes[0]!.makeEvent(buyer, supplier),
    ];
    it.each(dualReceipts)('rejects misbound $eventName before either write', async (record) => {
      const { consumer, ingest } = setup();
      await expect(consumer.handle(record, marketplace)).rejects.toBeInstanceOf(PoisonEventError);
      for (const context of [
        { ...marketplaceContext, organizationId: supplier },
        { ...marketplaceContext, organizationId: 'ORG-FOREIGN' },
        { ...marketplaceContext, callerService: 'economic-service' },
        { ...marketplaceContext, authType: 'USER' as const },
        { ...marketplaceContext, roles: [] },
      ]) {
        await expect(
          runWithContext(context, () => consumer.handle(record, marketplace)),
        ).rejects.toBeInstanceOf(PoisonEventError);
      }
      await runWithContext(marketplaceContext, async () => {
        await expect(
          consumer.handle(record, { ...marketplace, key: 'ORD_' + ulid() }),
        ).rejects.toBeInstanceOf(PoisonEventError);
        await expect(consumer.handle(record, { ...marketplace, key: null })).rejects.toBeInstanceOf(
          PoisonEventError,
        );
      });
      expect(ingest).not.toHaveBeenCalled();
    });

    it.each(dualReceipts)('skips both sides of $eventName without parts', async (record) => {
      const { consumer, ingest } = setup('procurement');
      await expect(
        runWithContext(marketplaceContext, () => consumer.handle(record, marketplace)),
      ).resolves.toBe('SKIPPED');
      expect(ingest).not.toHaveBeenCalled();
    });

    it('refuses foreign, mismatched and malformed placements before ingest', async () => {
      const { consumer, ingest, logger } = setup();
      const placed = orderCreated(buyer, supplier);
      const { payload } = placed;
      for (const override of [
        { eventId: placed.eventId + ':order.created-supplier' },
        { streamSeq: undefined },
        { streamSeq: 0 },
        { streamSeq: 1.5 },
        { tenantId: supplier },
        { tenantId: 'ORG-FOREIGN' },
        { producer: 'economic-service' },
        { eventVersion: 2 },
        { aggregateType: 'Offer' },
        { aggregateId: 'ORD_' + ulid() },
        { streamKey: 'ORD_' + ulid() },
        { payload: { ...payload, supplierOrganizationId: buyer } },
        { payload: { ...payload, supplierOrganizationId: '../unauthorized' } },
        { payload: { ...payload, supplierOrganizationId: undefined } },
        { payload: { ...payload, buyerOrganizationId: 'ORG-FOREIGN' } },
        { payload: { ...payload, orderId: '../offers' } },
        { payload: { ...payload, createdAt: undefined } },
        ...[null, 'PRIVATE-DATE', '2026-02-30T06:00:00Z', '2026-09-17T05:59:59Z'].map(
          (promisedDeliveryAt) => ({ payload: { ...payload, promisedDeliveryAt } }),
        ),
      ]) {
        await expect(
          runWithContext(marketplaceContext, () =>
            consumer.handle({ ...placed, ...override }, retry),
          ),
        ).rejects.toBeInstanceOf(PoisonEventError);
      }
      await expect(
        runWithContext(marketplaceContext, () => consumer.handle(placed, delivery)),
      ).rejects.toBeInstanceOf(PoisonEventError);
      expect(ingest).not.toHaveBeenCalled();
      expectNotDisclosed(logger.lines, [supplier, 'PRIVATE-DATE', 'PRIVATE-OFFER', '459136823'], {
        input: { ...payload, promisedDeliveryAt: 'PRIVATE-DATE' },
      });
    });

    it('announces acceptance to both parties with only their order link', async () => {
      const { consumer, ingest, logger } = setup();
      const payload = {
        ...confirmation.payload,
        recipientOrganizationId: 'ORG-FOREIGN',
        totalAmountMinor: '918273645',
        note: 'PRIVATE-NOTE',
      };
      await runWithContext(marketplaceContext, () =>
        consumer.handle({ ...confirmation, payload }, marketplace),
      );
      expect(ingest).toHaveBeenCalledTimes(2);
      const intent = ingest.mock.calls[0]![0];
      expect(intent).toMatchObject({
        organizationId: buyer,
        ruleKey: 'order.confirmed',
        sourceEventId: confirmation.eventId,
        subjectType: 'Order',
        subjectId: confirmation.aggregateId,
        sourceTopic: marketplace.topic,
      });
      expect(intent.contextData).toEqual({ orderId: confirmation.aggregateId });
      expect(emailTemplateForRule(intent.ruleKey)).toBeUndefined();
      const notice = renderInApp(ORDER_CONFIRMED_RULE.template, intent.contextData);
      expect(notice).toMatchObject({
        title: 'تأمین‌کننده سفارش قطعات را پذیرفت',
        body: 'برای پیگیری سفارش، جزئیات آن را ببینید.',
        actionPath: '/orders/' + confirmation.aggregateId,
      });
      expectNotDisclosed(
        [{ ...intent, sourceStreamSeq: intent.sourceStreamSeq?.toString() }, notice, logger.lines],
        [supplier, 'ORG-FOREIGN', 'PRIVATE-NOTE', '918273645'],
        { input: payload },
      );
      const seller = ingest.mock.calls[1]![0];
      expect(seller).toMatchObject({
        organizationId: supplier,
        ruleKey: 'order.confirmed-supplier',
        sourceEventId: confirmation.eventId + ':order.confirmed-supplier',
        subjectType: 'Order',
        subjectId: confirmation.aggregateId,
        sourceTopic: marketplace.topic,
      });
      expect(seller.dedupeKey).not.toBe(intent.dedupeKey);
      expect(seller.contextData).toEqual({ orderId: confirmation.aggregateId });
      expect(emailTemplateForRule(seller.ruleKey)).toBeUndefined();
      const sellerNotice = renderInApp(ORDER_CONFIRMED_SUPPLIER_RULE.template, seller.contextData);
      expect(sellerNotice).toEqual({
        title: 'پذیرش سفارش قطعات ثبت شد',
        body: 'برای پیگیری سفارش، جزئیات آن را ببینید.',
        actionPath: '/orders/' + confirmation.aggregateId,
      });
      expectNotDisclosed(
        [
          { ...seller, sourceStreamSeq: seller.sourceStreamSeq?.toString() },
          sellerNotice,
          logger.lines,
        ],
        [buyer, 'ORG-FOREIGN', 'PRIVATE-NOTE', '918273645'],
        { input: payload },
      );
    });

    it('rejects invalid confirmation timestamps, parties, sources and aggregates', async () => {
      const { consumer, ingest, logger } = setup();
      const { payload } = confirmation;
      const invalidTimes = [
        undefined,
        null,
        'PRIVATE-DATE',
        '2026-02-30T06:00:00Z',
        '2026-09-17T06:00:00',
      ];
      for (const override of [
        { tenantId: supplier },
        { tenantId: 'ORG-OTHER' },
        { producer: 'economic-service' },
        { eventVersion: 2 },
        { aggregateType: 'Offer' },
        { aggregateId: 'ORD_' + ulid() },
        { eventId: confirmation.eventId + ':order.confirmed-supplier' },
        { streamKey: 'ORD_' + ulid() },
        { streamKey: undefined },
        { streamSeq: undefined },
        { streamSeq: 0 },
        { streamSeq: 1.5 },
        { payload: { ...payload, supplierOrganizationId: buyer } },
        { payload: { ...payload, supplierOrganizationId: '../unauthorized' } },
        ...invalidTimes.map((confirmedAt) => ({ payload: { ...payload, confirmedAt } })),
      ]) {
        await expect(
          runWithContext(marketplaceContext, () =>
            consumer.handle({ ...confirmation, ...override }, retry),
          ),
        ).rejects.toBeInstanceOf(PoisonEventError);
      }
      await expect(
        runWithContext(marketplaceContext, () => consumer.handle(confirmation, delivery)),
      ).rejects.toBeInstanceOf(PoisonEventError);
      expect(ingest).not.toHaveBeenCalled();
      expectNotDisclosed(logger.lines, ['PRIVATE-DATE', supplier], {
        input: { ...payload, confirmedAt: 'PRIVATE-DATE' },
      });
    });

    it.each([
      { record: event, ruleKey: 'order.fulfilled' },
      { record: confirmation, ruleKey: 'order.confirmed' },
    ])(
      'keeps legacy $ruleKey without stream metadata in the buyer organization',
      async ({ record, ruleKey }) => {
        const { consumer, ingest } = setup();
        const legacy = { ...record, streamKey: undefined, streamSeq: undefined };
        await runWithContext(marketplaceContext, () => consumer.handle(legacy, marketplace));
        expect(ingest).toHaveBeenCalledTimes(1);
        expect(ingest.mock.calls[0]![0]).toMatchObject({
          organizationId: buyer,
          ruleKey,
          sourceEventId: record.eventId,
          sourceStreamSeq: null,
        });
      },
    );

    it('sends each party a private receipt-pending notice with only the order link', async () => {
      const { consumer, ingest, logger } = setup();
      await runWithContext(marketplaceContext, () => consumer.handle(event, marketplace));
      expect(ingest).toHaveBeenCalledTimes(2);
      const intent = ingest.mock.calls[0]![0];
      expect(intent).toMatchObject({
        organizationId: buyer,
        sourceEventId: event.eventId,
        ruleKey: 'order.fulfilled',
        subjectType: 'Order',
        subjectId: event.aggregateId,
        sourceTopic: marketplace.topic,
      });
      expect(intent.contextData).toEqual({ orderId: event.aggregateId });
      expect(ORDER_FULFILLED_RULE.recipientRoles).toEqual([
        'ORGANIZATION_ADMIN',
        'PROCUREMENT_USER',
      ]);
      expect(emailTemplateForRule(intent.ruleKey)).toBeUndefined();
      const notice = renderInApp(ORDER_FULFILLED_RULE.template, intent.contextData);
      expect(notice).toMatchObject({
        title: 'سفارش قطعات در انتظار تأیید دریافت است',
        actionPath: '/orders/' + event.aggregateId,
      });
      expectNotDisclosed(
        [{ ...intent, sourceStreamSeq: intent.sourceStreamSeq?.toString() }, notice, logger.lines],
        ['PRIVATE-TRACK', supplier],
        { input: event.payload },
      );
      const seller = ingest.mock.calls[1]![0];
      expect(seller).toMatchObject({
        organizationId: supplier,
        sourceEventId: event.eventId + ':order.fulfilled-supplier',
        ruleKey: 'order.fulfilled-supplier',
        subjectType: 'Order',
        subjectId: event.aggregateId,
        sourceTopic: marketplace.topic,
      });
      expect(seller.contextData).toEqual({ orderId: event.aggregateId });
      expect(emailTemplateForRule(seller.ruleKey)).toBeUndefined();
      const pending = renderInApp(ORDER_FULFILLED_SUPPLIER_RULE.template, seller.contextData);
      expect(pending).toEqual({
        title: 'سفارش قطعات در انتظار تأیید دریافت از سوی خریدار است',
        body: 'انجام سفارش ثبت شد. وضعیت تأیید دریافت را در صفحهٔ سفارش پیگیری کنید.',
        actionPath: '/orders/' + event.aggregateId,
      });
      expectNotDisclosed(
        [{ ...seller, sourceStreamSeq: seller.sourceStreamSeq?.toString() }, pending, logger.lines],
        ['PRIVATE-TRACK', buyer],
        { input: event.payload },
      );
    });

    it('deduplicates fulfilment by recipient organization and order across both replay layers', async () => {
      const { consumer, ingest } = setup();
      await runWithContext(marketplaceContext, async () => {
        await consumer.handle(event, marketplace);
        await consumer.handle(event, retry);
        await consumer.handle(
          { ...event, eventId: ulid(), payload: { ...event.payload, trackingReference: null } },
          retry,
        );
        await consumer.handle(orderFulfilled(buyer, supplier), marketplace);
      });
      const other = 'ORG-OTHER';
      await runWithContext({ ...marketplaceContext, organizationId: other }, () =>
        consumer.handle(
          {
            ...event,
            eventId: ulid(),
            tenantId: other,
            payload: { ...event.payload, buyerOrganizationId: other },
          },
          marketplace,
        ),
      );
      const keys = ingest.mock.calls.map(([intent]) => intent.dedupeKey);
      expect(keys).toHaveLength(10);
      expect(keys.slice(0, 6)).toEqual(Array(3).fill([keys[0], keys[1]]).flat());
      expect(keys[9]).toBe(keys[1]);
      expect(new Set(keys).size).toBe(5);
    });

    it('keeps one private receipt key per party and order across retries', async () => {
      const { consumer, ingest, logger } = setup();
      await runWithContext(marketplaceContext, async () => {
        await consumer.handle(receipt, marketplace);
        await consumer.handle(receipt, retry);
        await consumer.handle({ ...receipt, eventId: ulid() }, retry);
        await consumer.handle(event, marketplace);
        await consumer.handle(orderReceiptConfirmed(orderFulfilled(buyer, supplier)), marketplace);
      });
      const intent = ingest.mock.calls[0]![0];
      const received = ingest.mock.calls[1]![0];
      const keys = ingest.mock.calls.map(([entry]) => entry.dedupeKey);
      expect(keys).toHaveLength(10);
      expect(keys.slice(0, 6)).toEqual(
        Array(3).fill([intent.dedupeKey, received.dedupeKey]).flat(),
      );
      expect(new Set(keys).size).toBe(6);
      expect(intent).toMatchObject({
        organizationId: buyer,
        sourceEventId: receipt.eventId,
        ruleKey: 'order.receipt-confirmed',
        subjectType: 'Order',
        subjectId: event.aggregateId,
        sourceTopic: marketplace.topic,
      });
      expect(intent.contextData).toEqual({ orderId: event.aggregateId });
      expect(ORDER_RECEIPT_CONFIRMED_RULE.recipientRoles).toEqual(
        ORDER_FULFILLED_RULE.recipientRoles,
      );
      expect(received).toMatchObject({
        organizationId: supplier,
        sourceEventId: receipt.eventId + ':order.receipt-confirmed-supplier',
        ruleKey: 'order.receipt-confirmed-supplier',
        subjectType: 'Order',
        subjectId: event.aggregateId,
        sourceTopic: marketplace.topic,
      });
      expect(received.contextData).toEqual({ orderId: event.aggregateId });
      expect(emailTemplateForRule(received.ruleKey)).toBeUndefined();
      expect(emailTemplateForRule(intent.ruleKey)).toBeUndefined();
      const sellerNotice = renderInApp(
        ORDER_RECEIPT_CONFIRMED_SUPPLIER_RULE.template,
        received.contextData,
      );
      expect(sellerNotice).toEqual({
        title: 'خریدار دریافت سفارش قطعات را تأیید کرد',
        body: 'برای بررسی جزئیات، صفحهٔ سفارش را ببینید.',
        actionPath: '/orders/' + event.aggregateId,
      });
      expectNotDisclosed(
        [{ ...received, sourceStreamSeq: received.sourceStreamSeq?.toString() }, sellerNotice],
        [buyer, 'USR_PRIVATE', '918273645', 'IRR'],
        { input: receipt.payload },
      );
      const notice = renderInApp(ORDER_RECEIPT_CONFIRMED_RULE.template, intent.contextData);
      expect(notice).toMatchObject({
        title: 'دریافت سفارش قطعات تأیید شد',
        body: 'تأیید دریافت این سفارش ثبت شد. جزئیات را در صفحه سفارش ببینید.',
        actionPath: '/orders/' + event.aggregateId,
      });
      expectNotDisclosed(
        [{ ...intent, sourceStreamSeq: intent.sourceStreamSeq?.toString() }, notice, logger.lines],
        [supplier, 'USR_PRIVATE', '918273645', 'IRR'],
        { input: receipt.payload },
      );
    });

    it('rejects a supplier tenant, mismatched source and invalid receipt data', async () => {
      const { consumer, ingest, logger } = setup();
      for (const override of [
        { eventId: receipt.eventId + ':order.receipt-confirmed-supplier' },
        { tenantId: supplier },
        { producer: 'economic-service' },
        { eventVersion: 2 },
        { aggregateType: 'Settlement' },
        { aggregateId: 'ORD_' + ulid() },
        { streamKey: 'ORD_' + ulid() },
        { streamKey: undefined },
        { streamSeq: undefined },
        { streamSeq: 0 },
        { streamSeq: 1.5 },
        { payload: { ...receipt.payload, buyerOrganizationId: 'ORG-OTHER' } },
        { payload: { ...receipt.payload, supplierOrganizationId: buyer } },
        { payload: { ...receipt.payload, supplierOrganizationId: '../unauthorized' } },
        { payload: { ...receipt.payload, supplierOrganizationId: undefined } },
        { payload: { ...receipt.payload, totalAmountMinor: '1.50' } },
        { payload: { ...receipt.payload, confirmedAt: null } },
      ]) {
        await expect(
          runWithContext(marketplaceContext, () =>
            consumer.handle({ ...receipt, ...override }, marketplace),
          ),
        ).rejects.toBeInstanceOf(PoisonEventError);
      }
      expect(ingest).not.toHaveBeenCalled();
      expectNotDisclosed(logger.lines, [supplier, 'USR_PRIVATE', '918273645'], {
        input: receipt.payload,
      });
    });

    it('alerts both parties privately when the buyer cancels', async () => {
      const cancellation = orderCancelled(event);
      const { consumer, ingest, logger } = setup();
      await runWithContext(marketplaceContext, () => consumer.handle(cancellation, marketplace));
      expect(ingest).toHaveBeenCalledTimes(2);
      const intent = ingest.mock.calls[0]![0];
      const received = ingest.mock.calls[1]![0];
      expect(intent).toMatchObject({
        organizationId: buyer,
        sourceEventId: cancellation.eventId,
        ruleKey: 'order.cancelled',
        subjectType: 'Order',
        subjectId: event.aggregateId,
        sourceTopic: marketplace.topic,
      });
      expect(received).toMatchObject({
        organizationId: supplier,
        sourceEventId: cancellation.eventId + ':order.cancelled-supplier',
        ruleKey: 'order.cancelled-supplier',
        subjectType: 'Order',
        subjectId: event.aggregateId,
        sourceTopic: marketplace.topic,
      });
      expect(received.dedupeKey).not.toBe(intent.dedupeKey);
      expect(received.contextData).toEqual({ orderId: event.aggregateId });
      expect(intent.contextData).toEqual({ orderId: event.aggregateId });
      expect(ORDER_CANCELLED_RULE.recipientRoles).toEqual([
        'ORGANIZATION_ADMIN',
        'PROCUREMENT_USER',
      ]);
      expect(emailTemplateForRule(intent.ruleKey)).toBeUndefined();
      const notice = renderInApp(ORDER_CANCELLED_RULE.template, intent.contextData);
      expect(notice).toMatchObject({
        title: 'سفارش قطعات لغو شد',
        body: 'برای بررسی جزئیات لغو، صفحه سفارش را ببینید.',
        actionPath: '/orders/' + event.aggregateId,
      });
      expectNotDisclosed(
        [{ ...intent, sourceStreamSeq: intent.sourceStreamSeq?.toString() }, notice, logger.lines],
        [supplier, 'PRIVATE-REASON', 'PRIVATE-ACTOR', '918273645', 'IRR'],
        { input: cancellation.payload },
      );
      const sellerNotice = renderInApp(
        ORDER_CANCELLED_SUPPLIER_RULE.template,
        received.contextData,
      );
      expectNotDisclosed(
        [{ ...received, sourceStreamSeq: received.sourceStreamSeq?.toString() }, sellerNotice],
        [buyer, 'PRIVATE-REASON', 'PRIVATE-ACTOR', '918273645', 'IRR'],
        { input: cancellation.payload },
      );
    });

    it.each(['SUPPLIER', 'PLATFORM', 'UNDETERMINED', undefined])(
      'preserves only the buyer receipt for cancellation cause %s',
      async (cancellationCause) => {
        const { consumer, ingest } = setup();
        const cancellation = orderCancelled(event);
        const record = {
          ...cancellation,
          ...(cancellationCause === undefined && { streamKey: undefined, streamSeq: undefined }),
          payload: { ...cancellation.payload, cancellationCause },
        };
        await consumer.handle(record, marketplace);
        await consumer.handle({ ...record, eventId: ulid() }, retry);
        expect(ingest).toHaveBeenCalledTimes(2);
        const { dedupeKey } = ingest.mock.calls[0]![0];
        for (const [intent] of ingest.mock.calls) {
          expect(intent).toMatchObject({
            organizationId: buyer,
            ruleKey: 'order.cancelled',
            dedupeKey,
          });
        }
      },
    );

    it('rejects misbound or malformed cancellations before creating an intent', async () => {
      const cancellation = orderCancelled(event);
      const { consumer, ingest, logger } = setup();
      const { payload } = cancellation;
      for (const override of [
        { eventId: cancellation.eventId + ':order.cancelled-supplier' },
        { streamKey: undefined },
        { streamSeq: undefined },
        { streamSeq: 0 },
        { streamSeq: 1.5 },
        { tenantId: supplier },
        { tenantId: 'ORG-FOREIGN' },
        { producer: 'economic-service' },
        { eventVersion: 2 },
        { aggregateType: 'Settlement' },
        { aggregateId: 'ORD_' + ulid() },
        { streamKey: 'ORD_' + ulid() },
        { payload: { ...payload, buyerOrganizationId: 'ORG-OTHER' } },
        { payload: { ...payload, supplierOrganizationId: buyer } },
        { payload: { ...payload, supplierOrganizationId: '../unauthorized' } },
        { payload: { ...payload, supplierOrganizationId: undefined } },
        { payload: { ...payload, totalAmountMinor: '1.50' } },
        { payload: { ...payload, cancelledAt: null } },
        { payload: { ...payload, reason: '  ' } },
        { payload: { ...payload, cancellationCause: 'UNKNOWN' } },
      ]) {
        await expect(
          runWithContext(marketplaceContext, () =>
            consumer.handle({ ...cancellation, ...override }, marketplace),
          ),
        ).rejects.toBeInstanceOf(PoisonEventError);
      }
      expect(ingest).not.toHaveBeenCalled();
      expectNotDisclosed(logger.lines, ['PRIVATE-REASON', 'PRIVATE-ACTOR', '918273645'], {
        input: payload,
      });
    });

    it('deduplicates completion per party and order separately from receipt and hides settlement data', async () => {
      const { consumer, ingest, logger } = setup();
      await runWithContext(marketplaceContext, async () => {
        await consumer.handle(receipt, marketplace);
        await consumer.handle(completion, marketplace);
        await consumer.handle(completion, retry);
        await consumer.handle({ ...completion, eventId: ulid() }, retry);
        await consumer.handle(orderCompleted(orderFulfilled(buyer, supplier)), marketplace);
      });
      expect(ingest).toHaveBeenCalledTimes(10);
      const buyerIntent = ingest.mock.calls[2]![0];
      const supplierIntent = ingest.mock.calls[3]![0];
      const keys = ingest.mock.calls.map(([entry]) => entry.dedupeKey);
      expect(keys.slice(2, 8)).toEqual(
        Array(3).fill([buyerIntent.dedupeKey, supplierIntent.dedupeKey]).flat(),
      );
      expect(new Set(keys).size).toBe(6);
      expect(buyerIntent).toMatchObject({
        organizationId: buyer,
        sourceEventId: completion.eventId,
        ruleKey: 'order.completed',
      });
      expect(supplierIntent).toMatchObject({
        organizationId: supplier,
        sourceEventId: completion.eventId + ':order.completed-supplier',
        ruleKey: 'order.completed-supplier',
      });
      expect(ORDER_COMPLETED_RULE.recipientRoles).toEqual([
        'ORGANIZATION_ADMIN',
        'PROCUREMENT_USER',
      ]);
      for (const [intent, rule, otherParty] of [
        [buyerIntent, ORDER_COMPLETED_RULE, supplier],
        [supplierIntent, ORDER_COMPLETED_SUPPLIER_RULE, buyer],
      ] as const) {
        expect(intent).toMatchObject({
          subjectType: 'Order',
          subjectId: event.aggregateId,
          sourceTopic: marketplace.topic,
        });
        expect(intent.contextData).toEqual({ orderId: event.aggregateId });
        expect(emailTemplateForRule(intent.ruleKey)).toBeUndefined();
        const notice = renderInApp(rule.template, intent.contextData);
        expect(notice).toEqual({
          title: 'سفارش قطعات تکمیل شد',
          body: 'جزئیات سفارش تکمیل‌شده را در صفحه سفارش ببینید.',
          actionPath: '/orders/' + event.aggregateId,
        });
        expectNotDisclosed(
          [
            { ...intent, sourceStreamSeq: intent.sourceStreamSeq?.toString() },
            notice,
            logger.lines,
          ],
          [
            otherParty,
            String(completion.payload.settlementId),
            '918273645',
            '12123456',
            '906150189',
            'IRR',
          ],
          { input: completion.payload },
        );
      }
    });

    it('rejects misbound or malformed completions before creating an intent', async () => {
      const { consumer, ingest, logger } = setup();
      const { payload } = completion;
      for (const override of [
        { eventId: completion.eventId + ':order.completed-supplier' },
        { streamKey: undefined },
        { streamSeq: undefined },
        { streamSeq: 0 },
        { streamSeq: 1.5 },
        { tenantId: supplier },
        { tenantId: 'ORG-FOREIGN' },
        { producer: 'economic-service' },
        { eventVersion: 2 },
        { aggregateType: 'Settlement' },
        { aggregateId: 'ORD_' + ulid() },
        { streamKey: 'ORD_' + ulid() },
        { payload: { ...payload, buyerOrganizationId: 'ORG-OTHER' } },
        { payload: { ...payload, supplierOrganizationId: buyer } },
        { payload: { ...payload, supplierOrganizationId: '../unauthorized' } },
        { payload: { ...payload, supplierOrganizationId: undefined } },
        { payload: { ...payload, commissionAmountMinor: '1.50' } },
        { payload: { ...payload, netAmountMinor: '-1' } },
        { payload: { ...payload, settlementId: 'PRIVATE-INVALID' } },
        { payload: { ...payload, completedAt: null } },
      ]) {
        await expect(
          runWithContext(marketplaceContext, () =>
            consumer.handle({ ...completion, ...override }, marketplace),
          ),
        ).rejects.toBeInstanceOf(PoisonEventError);
      }
      await expect(
        runWithContext(marketplaceContext, () => consumer.handle(completion, delivery)),
      ).rejects.toBeInstanceOf(PoisonEventError);
      expect(ingest).not.toHaveBeenCalled();
      expectNotDisclosed(
        logger.lines,
        [supplier, String(payload.settlementId), '918273645', '12123456', '906150189'],
        { input: payload },
      );
    });

    it('keeps reservation failures private and deduplicates each party by order', async () => {
      const { consumer, ingest, logger } = setup();
      await runWithContext(marketplaceContext, async () => {
        await consumer.handle(failure, marketplace);
        await consumer.handle(failure, retry);
        await consumer.handle({ ...failure, eventId: ulid() }, retry);
        await consumer.handle(orderFailed(buyer, supplier), marketplace);
      });
      expect(ingest).toHaveBeenCalledTimes(8);
      const [buyerIntent] = ingest.mock.calls[0]!;
      const [supplierIntent] = ingest.mock.calls[1]!;
      const keys = ingest.mock.calls.map(([entry]) => entry.dedupeKey);
      expect(keys.slice(2, 4)).toEqual(keys.slice(0, 2));
      expect(keys.slice(4, 6)).toEqual(keys.slice(0, 2));
      expect(new Set(keys).size).toBe(4);
      expect(buyerIntent).toMatchObject({
        organizationId: buyer,
        sourceEventId: failure.eventId,
        ruleKey: 'order.failed',
      });
      expect(supplierIntent).toMatchObject({
        organizationId: supplier,
        sourceEventId: failure.eventId + ':order.failed-supplier',
        ruleKey: 'order.failed-supplier',
      });
      expect(ORDER_FAILED_RULE.recipientRoles).toEqual(['ORGANIZATION_ADMIN', 'PROCUREMENT_USER']);
      expect(renderInApp(ORDER_FAILED_RULE.template, buyerIntent.contextData)).toEqual({
        title: 'سفارش قطعات ناموفق بود',
        body: 'رزرو وجه برای این سفارش انجام نشد. جزئیات را در صفحه سفارش ببینید.',
        actionPath: '/orders/' + failure.aggregateId,
      });
      for (const [intent, rule, otherParty] of [
        [buyerIntent, ORDER_FAILED_RULE, supplier],
        [supplierIntent, ORDER_FAILED_SUPPLIER_RULE, buyer],
      ] as const) {
        expect(intent).toMatchObject({
          subjectType: 'Order',
          subjectId: failure.aggregateId,
          sourceTopic: marketplace.topic,
          sourceStreamSeq: BigInt(failure.streamSeq!),
          severity: 'WARNING',
        });
        expect(intent.contextData).toEqual({ orderId: failure.aggregateId });
        expect(emailTemplateForRule(intent.ruleKey)).toBeUndefined();
        const notice = renderInApp(rule.template, intent.contextData);
        expect(notice.actionPath).toBe('/orders/' + failure.aggregateId);
        expectNotDisclosed(
          [
            { ...intent, sourceStreamSeq: intent.sourceStreamSeq?.toString() },
            notice,
            logger.lines,
          ],
          ['PRIVATE-REFUSAL', otherParty, '918273645', 'IRR'],
          { input: failure.payload },
        );
      }
    });

    it('announces only a settlement attempt to both parties with private order links', async () => {
      const { consumer, ingest, logger } = setup();
      await runWithContext(marketplaceContext, () =>
        consumer.handle(started, { ...marketplace, key: started.aggregateId }),
      );
      expect(ingest).toHaveBeenCalledTimes(2);
      const [buyerIntent] = ingest.mock.calls[0]!;
      const [supplierIntent] = ingest.mock.calls[1]!;
      expect(buyerIntent).toMatchObject({
        organizationId: buyer,
        sourceEventId: started.eventId,
        ruleKey: 'order.settlement-started',
      });
      expect(supplierIntent).toMatchObject({
        organizationId: supplier,
        sourceEventId: started.eventId + ':order.settlement-started-supplier',
        ruleKey: 'order.settlement-started-supplier',
      });
      for (const [intent, rule, otherParty] of [
        [buyerIntent, ORDER_SETTLEMENT_STARTED_RULE, supplier],
        [supplierIntent, ORDER_SETTLEMENT_STARTED_SUPPLIER_RULE, buyer],
      ] as const) {
        expect(intent).toMatchObject({
          subjectType: 'Order',
          subjectId: started.aggregateId,
          sourceTopic: marketplace.topic,
          sourceStreamSeq: BigInt(started.streamSeq!),
          severity: 'INFO',
        });
        expect(intent.contextData).toEqual({ orderId: started.aggregateId });
        expect(emailTemplateForRule(intent.ruleKey)).toBeUndefined();
        const notice = renderInApp(rule.template, intent.contextData);
        expect(notice).toEqual({
          title: 'تلاش برای تسویهٔ سفارش قطعات آغاز شد',
          body: 'برای بررسی نتیجه، جزئیات سفارش را ببینید.',
          actionPath: '/orders/' + started.aggregateId,
        });
        expectNotDisclosed(
          [
            { ...intent, sourceStreamSeq: intent.sourceStreamSeq?.toString() },
            notice,
            logger.lines,
          ],
          ['PRIVATE-REFUSAL', 'PRIVATE-SETTLEMENT', 'ORG-FOREIGN', otherParty, '918273645', 'IRR'],
          { input: started.payload },
        );
      }
    });

    const settlementNotice = {
      title: 'نتیجهٔ تلاش برای تسویهٔ سفارش قطعات تأیید نشد',
      body: 'برای بررسی وضعیت فعلی، جزئیات سفارش را ببینید.',
      actionPath: '/orders/' + settlement.aggregateId,
    };

    it('reports only an unconfirmed attempt to both parties when the settlement reply is lost', async () => {
      const { consumer, ingest, logger } = setup();
      await runWithContext(marketplaceContext, () => consumer.handle(settlement, marketplace));
      expect(ingest).toHaveBeenCalledTimes(2);
      const [buyerIntent] = ingest.mock.calls[0]!;
      const [supplierIntent] = ingest.mock.calls[1]!;
      expect(buyerIntent).toMatchObject({
        organizationId: buyer,
        sourceEventId: settlement.eventId,
        ruleKey: 'order.settlement-failed',
      });
      expect(supplierIntent).toMatchObject({
        organizationId: supplier,
        sourceEventId: settlement.eventId + ':order.settlement-failed-supplier',
        ruleKey: 'order.settlement-failed-supplier',
      });
      expect(ORDER_SETTLEMENT_FAILED_RULE.recipientRoles).toEqual([
        'ORGANIZATION_ADMIN',
        'PROCUREMENT_USER',
      ]);
      for (const [intent, rule, otherParty] of [
        [buyerIntent, ORDER_SETTLEMENT_FAILED_RULE, supplier],
        [supplierIntent, ORDER_SETTLEMENT_FAILED_SUPPLIER_RULE, buyer],
      ] as const) {
        expect(intent).toMatchObject({
          subjectType: 'Order',
          subjectId: settlement.aggregateId,
          sourceTopic: marketplace.topic,
          sourceStreamSeq: BigInt(settlement.streamSeq!),
          severity: 'WARNING',
        });
        expect(intent.contextData).toEqual({ orderId: settlement.aggregateId });
        expect(emailTemplateForRule(intent.ruleKey)).toBeUndefined();
        const notice = renderInApp(rule.template, intent.contextData);
        expect(notice).toEqual(settlementNotice);
        expectNotDisclosed(
          [
            { ...intent, sourceStreamSeq: intent.sourceStreamSeq?.toString() },
            notice,
            logger.lines,
          ],
          ['PRIVATE-REFUSAL', 'PRIVATE-SETTLEMENT', 'ORG-FOREIGN', otherParty, '918273645', 'IRR'],
          { input: settlement.payload },
        );
      }
    });

    it('keeps the warning about the earlier attempt when a retry completes before rendering', async () => {
      const { consumer, ingest, logger } = setup();
      const completed = orderCompleted(settlement);
      await runWithContext(marketplaceContext, () => consumer.handle(settlement, marketplace));
      await runWithContext(marketplaceContext, () => consumer.handle(completed, marketplace));
      expect(ingest.mock.calls.map(([entry]) => entry.ruleKey)).toEqual([
        'order.settlement-failed',
        'order.settlement-failed-supplier',
        'order.completed',
        'order.completed-supplier',
      ]);
      const notices = [ORDER_SETTLEMENT_FAILED_RULE, ORDER_SETTLEMENT_FAILED_SUPPLIER_RULE].map(
        (rule, index) => renderInApp(rule.template, ingest.mock.calls[index]![0].contextData),
      );
      expect(notices).toEqual([settlementNotice, settlementNotice]);
      expectNotDisclosed(
        [notices, logger.lines],
        [
          supplier,
          String(completed.payload.settlementId),
          '918273645',
          '12123456',
          '906150189',
          'IRR',
        ],
        { input: completed.payload },
      );
    });

    it('keys both settlement starts by attempt even when timestamps repeat', async () => {
      const { consumer, ingest } = setup();
      await runWithContext(marketplaceContext, async () => {
        await consumer.handle(started, marketplace);
        await consumer.handle({ ...started, eventId: ulid() }, retry);
        await consumer.handle({ ...started, eventId: ulid(), streamSeq: 3 }, marketplace);
      });
      const keys = ingest.mock.calls.map(([intent]) => intent.dedupeKey);
      expect(keys).toHaveLength(6);
      expect(keys.slice(2, 4)).toEqual(keys.slice(0, 2));
      expect(new Set(keys).size).toBe(4);
    });

    it.each(failureAndSettlementReceipts)(
      'requires a verified order stream for $ruleKey before either write',
      async ({ record, ruleKey }) => {
        const { consumer, ingest } = setup();
        const { payload } = record;
        for (const override of [
          { eventId: record.eventId + ':' + ruleKey },
          { eventVersion: 2 },
          { streamKey: undefined, streamSeq: undefined },
          { streamKey: undefined },
          { streamSeq: undefined },
          { streamSeq: 0 },
          { streamSeq: 1.5 },
          { streamSeq: Number.MAX_SAFE_INTEGER + 1 },
          { payload: { ...payload, buyerOrganizationId: 'ORG-OTHER' } },
          { payload: { ...payload, supplierOrganizationId: '../unauthorized' } },
          { payload: { ...payload, supplierOrganizationId: undefined } },
        ]) {
          await expect(
            runWithContext(marketplaceContext, () =>
              consumer.handle({ ...record, ...override }, marketplace),
            ),
          ).rejects.toBeInstanceOf(PoisonEventError);
        }
        expect(ingest).not.toHaveBeenCalled();
      },
    );

    it.each([
      { candidate: failure, timestamp: 'failedAt' },
      { candidate: settlement, timestamp: 'failedAt' },
      { candidate: started, timestamp: 'startedAt' },
    ])(
      'rejects misbound or malformed $candidate.eventName before storing an intent',
      async ({ candidate, timestamp }) => {
        const { consumer, ingest, logger } = setup();
        const invalidId = '../private';
        for (const override of [
          { tenantId: supplier },
          { tenantId: 'ORG-OTHER' },
          { producer: 'economic-service' },
          { aggregateType: 'Payment' },
          { aggregateId: 'ORD_' + ulid() },
          { streamKey: 'ORD_' + ulid() },
          {
            aggregateId: invalidId,
            streamKey: invalidId,
            payload: { ...candidate.payload, orderId: invalidId },
          },
          { payload: { ...candidate.payload, supplierOrganizationId: buyer } },
          { payload: { ...candidate.payload, totalAmountMinor: '1.50' } },
          { payload: { ...candidate.payload, currency: '' } },
          { payload: { ...candidate.payload, [timestamp]: null } },
        ]) {
          await expect(
            runWithContext(marketplaceContext, () =>
              consumer.handle({ ...candidate, ...override }, retry),
            ),
          ).rejects.toBeInstanceOf(PoisonEventError);
        }
        await expect(
          runWithContext(marketplaceContext, () => consumer.handle(candidate, delivery)),
        ).rejects.toBeInstanceOf(PoisonEventError);
        expect(ingest).not.toHaveBeenCalled();
        expectNotDisclosed(logger.lines, ['PRIVATE-REFUSAL', supplier, '918273645', 'IRR'], {
          input: candidate.payload,
        });
      },
    );

    it.each(orderDisputes)(
      'shows both parties only the order link for $scenario',
      async ({ makeEvent }) => {
        const { consumer, ingest, logger } = setup();
        const candidate = makeEvent(buyer, supplier);
        const payload = {
          ...candidate.payload,
          totalAmountMinor: '918273646',
          recipientOrganizationId: 'ORG-OTHER',
        };
        await runWithContext(marketplaceContext, () =>
          consumer.handle(
            { ...candidate, payload },
            { ...marketplace, key: candidate.aggregateId },
          ),
        );
        expect(ingest).toHaveBeenCalledTimes(2);
        const original = ingest.mock.calls[0]![0];
        const received = ingest.mock.calls[1]![0];
        expect(original).toMatchObject({
          organizationId: buyer,
          ruleKey: 'order.disputed',
          sourceEventId: candidate.eventId,
        });
        expect(received).toMatchObject({
          organizationId: supplier,
          ruleKey: 'order.disputed-supplier',
          sourceEventId: candidate.eventId + ':order.disputed-supplier',
        });
        expect(received.dedupeKey).not.toBe(original.dedupeKey);
        const { reason, raisedBy, disputeId } = candidate.payload;
        for (const [intent, rule, otherParty] of [
          [original, ORDER_DISPUTED_RULE, supplier],
          [received, ORDER_DISPUTED_SUPPLIER_RULE, buyer],
        ] as const) {
          expect(intent).toMatchObject({
            subjectType: 'Order',
            subjectId: candidate.aggregateId,
            severity: 'WARNING',
            templateKey: rule.template.key,
          });
          expect(intent.contextData).toEqual({ orderId: candidate.aggregateId });
          expect(emailTemplateForRule(intent.ruleKey)).toBeUndefined();
          const notice = renderInApp(rule.template, intent.contextData);
          expect(notice).toEqual({
            title: 'برای سفارش قطعات اختلاف ثبت شد',
            body: 'برای بررسی وضعیت اختلاف، جزئیات سفارش را ببینید.',
            actionPath: '/orders/' + candidate.aggregateId,
          });
          expectNotDisclosed(
            [
              { ...intent, sourceStreamSeq: intent.sourceStreamSeq?.toString() },
              notice,
              logger.lines,
            ],
            [
              String(reason),
              String(raisedBy),
              String(disputeId),
              otherParty,
              payload.totalAmountMinor,
              payload.recipientOrganizationId,
            ],
            { input: payload },
          );
        }
      },
    );

    it.each(orderDisputes)('rejects misbound or malformed $scenario', async ({ makeEvent }) => {
      const { consumer, ingest, logger } = setup();
      const candidate = makeEvent(buyer, supplier);
      const { payload } = candidate;
      const handle = (record: EventEnvelope, source = retry) =>
        runWithContext(marketplaceContext, () => consumer.handle(record, source));
      for (const override of [
        { eventId: candidate.eventId + ':order.disputed-supplier' },
        { eventVersion: 2 },
        { tenantId: supplier },
        { tenantId: 'ORG-OTHER' },
        { producer: 'economic-service' },
        { aggregateType: 'Payment' },
        { aggregateId: 'ORD_' + ulid() },
        { streamKey: 'ORD_' + ulid() },
        { streamKey: undefined },
        { streamSeq: undefined },
        { streamSeq: 0 },
        { payload: { ...payload, supplierOrganizationId: '' } },
        { payload: { ...payload, supplierOrganizationId: buyer } },
        { payload: { ...payload, disputeId: candidate.aggregateId } },
        { payload: { ...payload, disputeId: 'DSP_invalid' } },
        { payload: { ...payload, reason: '' } },
        { payload: { ...payload, reason: 'short' } },
        { payload: { ...payload, raisedBy: '' } },
        { payload: { ...payload, raisedAt: null } },
      ]) {
        await expect(handle({ ...candidate, ...override })).rejects.toBeInstanceOf(
          PoisonEventError,
        );
      }
      await expect(handle(candidate, delivery)).rejects.toBeInstanceOf(PoisonEventError);
      expect(ingest).not.toHaveBeenCalled();
      expectNotDisclosed(
        logger.lines,
        [String(payload.reason), String(payload.raisedBy), supplier],
        {
          input: payload,
        },
      );
    });

    const resumedStatuses = [
      'FUNDS_HELD',
      'CONFIRMED',
      'AWAITING_RECEIPT_CONFIRMATION',
      'RECEIPT_CONFIRMED',
    ];

    it.each(disputeResolutions)(
      'renders only the order link and decision for current and legacy $scenario',
      async ({ makeEvent, outcome }) => {
        const candidate = makeEvent(buyer, supplier);
        const legacy = { ...candidate.payload };
        delete legacy.orderStatus;
        const statuses = outcome === 'SETTLE' ? resumedStatuses : ['CANCELLING'];
        for (const payload of [
          legacy,
          ...statuses.map((orderStatus) => ({ ...legacy, orderStatus })),
        ]) {
          const { consumer, ingest, logger } = setup();
          await runWithContext(marketplaceContext, () =>
            consumer.handle(
              { ...candidate, payload },
              { ...marketplace, key: candidate.aggregateId },
            ),
          );
          expect(ingest).toHaveBeenCalledTimes(2);
          const decision =
            outcome === 'SETTLE'
              ? 'روند انجام سفارش از سر گرفته شد.'
              : 'فرایند لغو سفارش آغاز شد. این پیام تأیید بازگشت وجه نیست.';
          const { reason, resolution, resolvedBy, disputeId, responsibility } = legacy;
          for (const [intent, rule, organizationId, otherParty] of [
            [ingest.mock.calls[0]![0], ORDER_DISPUTE_RESOLVED_RULE, buyer, supplier],
            [ingest.mock.calls[1]![0], ORDER_DISPUTE_RESOLVED_SUPPLIER_RULE, supplier, buyer],
          ] as const) {
            expect(intent).toMatchObject({
              organizationId,
              ruleKey: rule.ruleKey,
              templateKey: rule.template.key,
              subjectType: 'Order',
              subjectId: candidate.aggregateId,
              severity: 'INFO',
            });
            expect(intent.contextData).toEqual({ orderId: candidate.aggregateId, outcome });
            expect(emailTemplateForRule(intent.ruleKey)).toBeUndefined();
            const notice = renderInApp(rule.template, intent.contextData);
            expect(notice).toMatchObject({
              title: 'نتیجهٔ رسیدگی به اختلاف سفارش قطعات ثبت شد',
              body: decision + ' برای پیگیری، جزئیات سفارش را ببینید.',
              actionPath: '/orders/' + candidate.aggregateId,
            });
            expectNotDisclosed(
              [
                { ...intent, sourceStreamSeq: intent.sourceStreamSeq?.toString() },
                notice,
                logger.lines,
              ],
              [
                String(reason),
                String(resolution),
                String(resolvedBy),
                String(disputeId),
                String(responsibility),
                otherParty,
              ],
              { input: payload },
            );
          }
        }
      },
    );

    it.each(disputeResolutions)(
      'rejects incompatible statuses and malformed or misbound $scenario on retry',
      async ({ makeEvent, outcome }) => {
        const { consumer, ingest, logger } = setup();
        const candidate = makeEvent(buyer, supplier);
        const { payload } = candidate;
        const incompatible = outcome === 'SETTLE' ? ['CANCELLING'] : resumedStatuses;
        for (const override of [
          ...[...incompatible, 'COMPLETED', null].map((orderStatus) => ({
            payload: { ...payload, orderStatus },
          })),
          { eventVersion: 2 },
          { tenantId: supplier },
          { tenantId: 'ORG-OTHER' },
          { producer: 'economic-service' },
          { aggregateType: 'Payment' },
          { aggregateId: 'ORD_' + ulid() },
          { streamKey: 'ORD_' + ulid() },
          { payload: { ...payload, supplierOrganizationId: buyer } },
          { payload: { ...payload, disputeId: 'DSP_invalid' } },
          { payload: { ...payload, outcome: 'UNKNOWN' } },
          { payload: { ...payload, responsibility: 'UNKNOWN' } },
          { payload: { ...payload, resolvedBy: '' } },
          { payload: { ...payload, resolvedAt: null } },
        ]) {
          await expect(
            consumer.handle({ ...candidate, ...override }, retry),
          ).rejects.toBeInstanceOf(PoisonEventError);
        }
        await expect(consumer.handle(candidate, delivery)).rejects.toBeInstanceOf(PoisonEventError);
        expect(ingest).not.toHaveBeenCalled();
        expectNotDisclosed(
          logger.lines,
          [
            String(payload.reason),
            String(payload.resolution),
            String(payload.resolvedBy),
            supplier,
          ],
          { input: payload },
        );
      },
    );

    it('ignores live and retry deliveries without parts', async () => {
      const { consumer, ingest } = setup('rewards');
      for (const source of [marketplace, retry]) {
        await expect(consumer.handle(confirmation, source)).resolves.toBe('SKIPPED');
        await expect(consumer.handle(event, source)).resolves.toBe('SKIPPED');
        await expect(consumer.handle(receipt, source)).resolves.toBe('SKIPPED');
        await expect(consumer.handle(completion, source)).resolves.toBe('SKIPPED');
        await expect(consumer.handle(failure, source)).resolves.toBe('SKIPPED');
        await expect(consumer.handle(started, source)).resolves.toBe('SKIPPED');
        await expect(consumer.handle(settlement, source)).resolves.toBe('SKIPPED');
        for (const { makeEvent } of [...orderDisputes, ...disputeResolutions]) {
          await expect(consumer.handle(makeEvent(buyer, supplier), source)).resolves.toBe(
            'SKIPPED',
          );
        }
      }
      expect(ingest).not.toHaveBeenCalled();
    });

    it('rejects foreign tenants, suppliers and mismatched sources or aggregates', async () => {
      const { consumer, ingest, logger } = setup();
      for (const override of [
        { eventId: event.eventId + ':order.fulfilled-supplier' },
        { eventVersion: 2 },
        { streamKey: undefined },
        { streamSeq: undefined },
        { streamSeq: 0 },
        { streamSeq: 1.5 },
        { tenantId: supplier },
        { tenantId: 'ORG-OTHER', payload: { ...event.payload, organizationId: 'ORG-OTHER' } },
        { producer: 'economic-service' },
        { aggregateType: 'Offer' },
        { aggregateId: 'ORD_' + ulid() },
        { streamKey: 'ORD_' + ulid() },
      ]) {
        await expect(
          runWithContext(marketplaceContext, () =>
            consumer.handle({ ...event, ...override }, marketplace),
          ),
        ).rejects.toBeInstanceOf(PoisonEventError);
      }
      await expect(
        runWithContext(marketplaceContext, () => consumer.handle(event, delivery)),
      ).rejects.toBeInstanceOf(PoisonEventError);
      expect(ingest).not.toHaveBeenCalled();
      expectNotDisclosed(logger.lines, ['PRIVATE-TRACK', supplier], { input: event.payload });
    });

    it.each([
      ['buyerOrganizationId', undefined],
      ['supplierOrganizationId', undefined],
      ['supplierOrganizationId', buyer],
      ['supplierOrganizationId', 'bad'],
      ['fulfillmentId', 'bad'],
      ['trackingReference', 'PRIVATE-TRACK'.repeat(12)],
      ['fulfilledAt', 'bad'],
      ['receiptDueAt', event.occurredAt],
      ['orderId', '../orders/another'],
    ] as const)('rejects malformed %s without disclosure', async (key, value) => {
      const { consumer, ingest, logger } = setup();
      const payload = { ...event.payload, [key]: value };
      const subject = key === 'orderId' ? { aggregateId: value, streamKey: value } : {};
      await expect(
        runWithContext(marketplaceContext, () =>
          consumer.handle({ ...event, ...subject, payload }, retry),
        ),
      ).rejects.toBeInstanceOf(PoisonEventError);
      expect(ingest).not.toHaveBeenCalled();
      expect(logger.lines.join(' ')).not.toContain('PRIVATE-TRACK');
    });
  });

  describe('economic transitions', () => {
    const economic = { topic: 'rasta.economic.v1', partition: 0 };
    const retry = { ...economic, topic: economic.topic + '.retry' };
    const {
      capture,
      compensated,
      pending,
      declined,
      refunded,
      resolved,
      escalated,
      uncreditedEscalated,
    } = refundEvents('ORG_A', 'PAY_1');

    it('retries a wallet opening under the same opaque subject only for that organization and wallet', async () => {
      const { consumer, ingest, logger } = setup();
      const event = walletOpened('ORG-ONE');
      event.payload.balanceMinor = '9007199254740993';
      ingest.mockRejectedValueOnce(new Error('connection reset'));
      await expect(consumer.handle(event, economic)).rejects.toThrow('connection reset');
      await consumer.handle(event, retry);
      await consumer.handle(walletOpened('ORG-ONE'), economic);
      await consumer.handle(
        {
          ...event,
          eventId: ulid(),
          tenantId: 'ORG-TWO',
          payload: { ...event.payload, organizationId: 'ORG-TWO' },
        },
        economic,
      );
      const [first, replay, otherWallet, otherTenant] = ingest.mock.calls.map(([intent]) => intent);
      expect(first).toMatchObject({
        organizationId: 'ORG-ONE',
        ruleKey: 'wallet.opened',
        sourceTopic: economic.topic,
        sourcePartitionKey: event.aggregateId,
        sourceStreamSeq: 1n,
        subjectType: 'Wallet',
        subjectId: expect.stringMatching(/^[a-f0-9]{64}$/),
      });
      expect(first!.contextData).toEqual({});
      expect(replay).toMatchObject({
        sourceTopic: economic.topic,
        sourceEventId: event.eventId,
        subjectId: first!.subjectId,
        dedupeKey: first!.dedupeKey,
      });
      for (const other of [otherWallet, otherTenant]) {
        expect(other!.subjectId).not.toBe(first!.subjectId);
        expect(other!.dedupeKey).not.toBe(first!.dedupeKey);
      }
      expectNotDisclosed(
        [first!.subjectId, first!.dedupeKey, logger.lines],
        Object.values(event.payload),
        {
          input: event.payload,
        },
      );
    });

    it('refuses mismatched or invalid wallet openings without storing or logging their values', async () => {
      const { consumer, ingest, logger } = setup();
      const event = walletOpened('ORG-ONE');
      await expect(
        consumer.handle({ ...event, tenantId: undefined }, economic),
      ).rejects.toMatchObject({
        reason: 'MISSING_TENANT',
      });
      await expect(
        consumer.handle({ ...event, tenantId: 'ORG-TWO' }, economic),
      ).rejects.toMatchObject({
        reason: 'TENANT_MISMATCH',
      });
      await expect(consumer.handle(event, expiryDelivery)).rejects.toMatchObject({
        reason: 'PAYLOAD_INVALID',
      });
      const invalidId = 'WLT_invalid';
      const otherWalletId = 'WLT_' + ulid();
      const invalidPatches = [
        { producer: 'marketplace-service' },
        { eventVersion: 2 },
        { aggregateType: 'WalletHold' },
        { aggregateId: otherWalletId },
        { streamKey: otherWalletId },
        { streamKey: undefined },
        { streamSeq: undefined },
        { streamSeq: 0 },
        { streamSeq: 1.5 },
        {
          aggregateId: invalidId,
          streamKey: invalidId,
          payload: { ...event.payload, walletId: invalidId },
        },
        { payload: { ...event.payload, organizationId: '' } },
        { payload: { ...event.payload, currency: 'USD' } },
        { payload: { ...event.payload, openedAt: 'bad-opening-date' } },
      ];
      for (const patch of invalidPatches) {
        await expect(consumer.handle({ ...event, ...patch }, retry)).rejects.toMatchObject({
          reason: 'PAYLOAD_INVALID',
        });
      }
      expect(ingest).not.toHaveBeenCalled();
      expectNotDisclosed(
        logger.lines,
        [...Object.values(event.payload), invalidId, otherWalletId, 'USD', 'bad-opening-date'],
        { input: [event.payload, invalidPatches] },
      );
    });

    describe.each([
      {
        ruleKey: 'funds.held',
        makeEvent: (transactionId?: string) => fundsHeld('ORG-ONE', 'TRANSACTION', transactionId),
        context: {},
        invalid: [
          { referenceType: 'PRIVATE_STATUS' },
          { referenceType: 'PAYMENT_REFUND' },
          { reference: 'TXN_' + ulid() },
          { heldAt: 'invalid' },
        ],
      },
      {
        ruleKey: 'funds.released',
        makeEvent: (transactionId?: string) => fundsReleased('ORG-ONE', 'REFUNDED', transactionId),
        context: { resolution: 'REFUNDED' },
        invalid: [{ resolution: 'PRIVATE_STATUS' }, { resolvedAt: 'invalid' }],
      },
    ])('$ruleKey', ({ ruleKey, makeEvent, context, invalid }) => {
      it('keeps one opaque subject per tenant and hold on a shared transaction stream', async () => {
        const { consumer, ingest, logger } = setup();
        const transactionId = 'TXN_' + ulid();
        const event = makeEvent(transactionId);
        await consumer.handle(event, economic);
        await consumer.handle({ ...event, eventId: ulid(), streamSeq: 3 }, retry);
        await consumer.handle(makeEvent(transactionId), economic);
        await consumer.handle(
          {
            ...event,
            eventId: ulid(),
            tenantId: 'ORG-TWO',
            payload: { ...event.payload, organizationId: 'ORG-TWO' },
          },
          economic,
        );
        const [first, replay, otherHold, otherTenant] = ingest.mock.calls.map(([intent]) => intent);
        expect(first).toMatchObject({
          organizationId: 'ORG-ONE',
          ruleKey,
          sourceTopic: economic.topic,
          sourcePartitionKey: transactionId,
          sourceStreamSeq: BigInt(event.streamSeq!),
          subjectType: 'WalletHold',
          subjectId: expect.stringMatching(/^[a-f0-9]{64}$/),
        });
        expect(first!.contextData).toEqual(context);
        expect(emailTemplateForRule(ruleKey)).toBeUndefined();
        expect(replay).toMatchObject({
          sourceTopic: economic.topic,
          subjectId: first!.subjectId,
          dedupeKey: first!.dedupeKey,
        });
        for (const other of [otherHold, otherTenant]) {
          expect(other!.subjectId).not.toBe(first!.subjectId);
          expect(other!.dedupeKey).not.toBe(first!.dedupeKey);
        }
        expectNotDisclosed([first!.subjectId, logger.lines], Object.values(event.payload), {
          input: event.payload,
        });
      });

      it('rejects mismatched sources, tenants and invalid facts before storage without logging values', async () => {
        const { consumer, ingest, logger } = setup();
        const event = makeEvent();
        await expect(
          consumer.handle({ ...event, tenantId: undefined }, economic),
        ).rejects.toMatchObject({ reason: 'MISSING_TENANT' });
        await expect(
          consumer.handle({ ...event, tenantId: 'ORG-TWO' }, economic),
        ).rejects.toMatchObject({ reason: 'TENANT_MISMATCH' });
        await expect(consumer.handle(event, expiryDelivery)).rejects.toMatchObject({
          reason: 'PAYLOAD_INVALID',
        });
        for (const patch of [
          { producer: 'marketplace-service' },
          { eventVersion: 2 },
          { aggregateType: 'Wallet' },
          { aggregateId: 'HLD_' + ulid() },
          { streamKey: 'TXN_' + ulid() },
          { streamKey: undefined },
          { streamSeq: undefined },
          { streamSeq: 0 },
          { streamSeq: 1.5 },
          ...[
            { holdId: 'HLD_invalid' },
            { walletId: 'WLT_invalid' },
            { transactionId: 'TXN_invalid' },
            { reference: '' },
            ...invalid,
            { amountMinor: 123 },
            { amountMinor: '0' },
            { amountMinor: '1.2' },
            { currency: undefined },
          ].map((fields) => ({ payload: { ...event.payload, ...fields } })),
        ]) {
          await expect(consumer.handle({ ...event, ...patch }, economic)).rejects.toMatchObject({
            reason: 'PAYLOAD_INVALID',
          });
        }
        expect(ingest).not.toHaveBeenCalled();
        expectNotDisclosed(logger.lines, Object.values(event.payload), { input: event.payload });
        expect(logger.lines.join(' ')).not.toContain('PRIVATE_STATUS');
      });
    });

    describe('simulated wallet top-up', () => {
      const payload = {
        organizationId: 'ORG_A',
        paymentIntentId: 'PAY_' + ulid(),
        transactionId: 'TXN_' + ulid(),
        journalId: 'JRN_' + ulid(),
        walletId: 'WAL_' + ulid(),
        amountMinor: '92001234',
        currency: 'IRR',
        provider: 'PRIVATE_PROVIDER',
        simulated: true,
        completedAt: '2026-09-17T06:00:00.000Z',
      };
      const event = envelope({
        eventName: 'PAYMENT_COMPLETED',
        producer: 'economic-service',
        aggregateType: 'PaymentIntent',
        aggregateId: payload.paymentIntentId,
        streamKey: payload.transactionId,
        streamSeq: 1,
        payload,
      });
      const sensitive = [
        payload.paymentIntentId,
        payload.transactionId,
        payload.journalId,
        payload.walletId,
        payload.amountMinor,
        payload.currency,
        payload.provider,
      ];

      it('keeps authorization retries private and distinct from other intents, tenants and completion', async () => {
        const { consumer, ingest, logger } = setup();
        const authorization = paymentAuthorized('ORG_A', payload.paymentIntentId);
        await consumer.handle(authorization, economic);
        await consumer.handle({ ...authorization, eventId: ulid() }, retry);
        await consumer.handle(paymentAuthorized('ORG_A'), economic);
        await consumer.handle(paymentAuthorized('ORG_B', payload.paymentIntentId), economic);
        await consumer.handle(event, economic);
        const intents = ingest.mock.calls.map(([intent]) => intent);
        expect(intents).toHaveLength(5);
        const [first, replay, otherPayment, otherTenant, completion] = intents;
        expect(first).toMatchObject({
          organizationId: 'ORG_A',
          ruleKey: 'payment.authorized',
          sourceTopic: economic.topic,
          sourcePartitionKey: payload.paymentIntentId,
          sourceStreamSeq: 1n,
          contextData: {},
        });
        expect(replay).toMatchObject({
          sourceTopic: economic.topic,
          subjectId: first!.subjectId,
          dedupeKey: first!.dedupeKey,
        });
        for (const other of [otherPayment, otherTenant]) {
          expect(other!.subjectId).not.toBe(first!.subjectId);
          expect(other!.dedupeKey).not.toBe(first!.dedupeKey);
        }
        expect(completion).toMatchObject({
          ruleKey: 'payment.completed',
          subjectId: first!.subjectId,
        });
        expect(completion!.dedupeKey).not.toBe(first!.dedupeKey);
        expectPrivateAuthorization(
          [first!.subjectId, first!.contextData, logger.lines],
          authorization,
        );
      });

      it('rejects misrouted, cross-tenant or incomplete simulated authorizations before ingest', async () => {
        const { consumer, ingest, logger } = setup();
        const authorization = paymentAuthorized('ORG_A');
        await expect(
          consumer.handle({ ...authorization, tenantId: 'ORG_B' }, economic),
        ).rejects.toMatchObject({ reason: 'TENANT_MISMATCH' });
        await expect(consumer.handle(authorization, expiryDelivery)).rejects.toMatchObject({
          reason: 'PAYLOAD_INVALID',
        });
        for (const patch of [
          { producer: 'marketplace-service' },
          { eventVersion: 2 },
          { aggregateType: 'Wallet' },
          { aggregateId: 'PAY_' + ulid() },
          { streamKey: 'TXN_' + ulid() },
          { streamKey: undefined },
          { streamSeq: undefined },
          { streamSeq: 0 },
          ...[
            { simulated: false },
            { simulated: undefined },
            { paymentIntentId: 'PAY_invalid' },
            { authorizedAt: 'invalid' },
            { amountMinor: 123 },
            { currency: undefined },
            { walletId: undefined },
            { provider: undefined },
          ].map((fields) => ({ payload: { ...authorization.payload, ...fields } })),
        ]) {
          await expect(
            consumer.handle({ ...authorization, ...patch }, economic),
          ).rejects.toMatchObject({
            reason: 'PAYLOAD_INVALID',
          });
        }
        expect(ingest).not.toHaveBeenCalled();
        expectPrivateAuthorization(logger.lines, authorization);
      });

      it('deduplicates privately by tenant and intent, retaining the ledger stream for ordering', async () => {
        const { consumer, ingest, logger } = setup();
        await consumer.handle(event, economic);
        await consumer.handle({ ...event, eventId: ulid() }, retry);
        const another = 'PAY_' + ulid();
        await consumer.handle(
          {
            ...event,
            eventId: ulid(),
            aggregateId: another,
            payload: { ...payload, paymentIntentId: another },
          },
          economic,
        );
        await consumer.handle(
          {
            ...event,
            eventId: ulid(),
            tenantId: 'ORG_B',
            payload: { ...payload, organizationId: 'ORG_B' },
          },
          economic,
        );
        const intents = ingest.mock.calls.map(([intent]) => intent);
        expect(intents).toHaveLength(4);
        expect(intents[0]).toMatchObject({
          ruleKey: 'payment.completed',
          organizationId: 'ORG_A',
          sourcePartitionKey: payload.transactionId,
          contextData: {},
        });
        expect(intents[1]!.dedupeKey).toBe(intents[0]!.dedupeKey);
        for (const other of intents.slice(2)) {
          expect(other.dedupeKey).not.toBe(intents[0]!.dedupeKey);
          expect(other.subjectId).not.toBe(intents[0]!.subjectId);
        }
        expectNotDisclosed([intents.map((i) => i.subjectId), logger.lines], sensitive, {
          input: payload,
        });
      });

      it('refuses mismatched sources, tenants and incomplete or unsimulated evidence before ingest', async () => {
        const { consumer, ingest, logger } = setup();
        await expect(
          consumer.handle({ ...event, tenantId: 'ORG_B' }, economic),
        ).rejects.toMatchObject({
          reason: 'TENANT_MISMATCH',
        });
        const { streamKey: _key, ...withoutStream } = event;
        await expect(consumer.handle(withoutStream, economic)).rejects.toMatchObject({
          reason: 'PAYLOAD_INVALID',
        });
        await expect(consumer.handle(event, expiryDelivery)).rejects.toMatchObject({
          reason: 'PAYLOAD_INVALID',
        });
        for (const patch of [
          { producer: 'marketplace-service' },
          { eventVersion: 2 },
          { aggregateType: 'Wallet' },
          { aggregateId: 'PAY_' + ulid() },
          { streamKey: payload.paymentIntentId },
          { streamKey: 'TXN_' + ulid() },
          { payload: { ...payload, simulated: false } },
          { payload: { ...payload, simulated: undefined } },
          { payload: { ...payload, transactionId: undefined } },
          { payload: { ...payload, journalId: undefined } },
          { payload: { ...payload, journalId: payload.transactionId } },
          { payload: { ...payload, transactionId: 'TXN_invalid' }, streamKey: 'TXN_invalid' },
          { payload: { ...payload, completedAt: 'invalid' } },
        ]) {
          await expect(consumer.handle({ ...event, ...patch }, economic)).rejects.toMatchObject({
            reason: 'PAYLOAD_INVALID',
          });
        }
        expect(ingest).not.toHaveBeenCalled();
        expectNotDisclosed(logger.lines, sensitive, { input: payload });
      });
    });

    it('skips dedicated refund outcomes and no-op reconciliations', async () => {
      const { consumer, ingest } = setup();
      for (const variant of [
        { kind: 'REFUND', marker: 'REFUND_UNKNOWN', resolution: 'REFUNDED' },
        { marker: null, providerRefund: null, resolution: 'NOTHING_TO_RECONCILE' },
      ]) {
        await expect(
          consumer.handle({ ...resolved, payload: { ...resolved.payload, ...variant } }, economic),
        ).resolves.toBe('SKIPPED');
      }
      expect(ingest).not.toHaveBeenCalled();
    });

    it('rejects inconsistent reconciliation evidence without logging the payload', async () => {
      const { consumer, ingest, logger } = setup();
      for (const variant of [
        { kind: 'REFUND' },
        { marker: 'REFUND_UNKNOWN' },
        { providerRefund: null },
        { providerRefund: 'DECLINED' },
        { resolution: 'REFUNDED' },
        { kind: 'REFUND', marker: 'REFUND_UNKNOWN', resolution: 'REFUND_NOT_REACHED' },
        { resolution: 'REFUND_NOT_REACHED', providerRefund: 'NOT_FOUND' },
        { resolution: 'PRIVATE_INVALID' },
        { resolvedAt: 'PRIVATE_INVALID' },
      ]) {
        await expect(
          consumer.handle({ ...resolved, payload: { ...resolved.payload, ...variant } }, economic),
        ).rejects.toMatchObject({ reason: 'PAYLOAD_INVALID' });
      }
      expect(ingest).not.toHaveBeenCalled();
      expect(logger.lines.join(' ')).not.toContain('PRIVATE');
    });

    it('rejects invalid escalation evidence without logging the payload', async () => {
      const { consumer, ingest, logger } = setup();
      for (const variant of [
        { kind: 'PRIVATE_INVALID' },
        { marker: 'PRIVATE_INVALID' },
        { attempts: -1 },
        { lastOutcome: 'PRIVATE text' },
        { escalatedAt: 'PRIVATE_INVALID' },
      ]) {
        await expect(
          consumer.handle(
            { ...escalated, payload: { ...escalated.payload, ...variant } },
            economic,
          ),
        ).rejects.toMatchObject({ reason: 'PAYLOAD_INVALID' });
      }
      expect(ingest).not.toHaveBeenCalled();
      expect(logger.lines.join(' ')).not.toContain('PRIVATE');
    });

    it('suppresses reconciled capture failures and rejects private reasons before ingest', async () => {
      const { consumer, ingest, logger } = setup();
      const privateReason = 'PRIVATE_PROVIDER_DIAGNOSTIC';
      for (const source of [economic, retry]) {
        await expect(
          consumer.handle(
            { ...compensated, payload: { ...compensated.payload, reason: 'CAPTURE_NOT_CREDITED' } },
            source,
          ),
        ).resolves.toBe('SKIPPED');
        const payload = { ...compensated.payload, reason: privateReason };
        await expect(consumer.handle({ ...compensated, payload }, source)).rejects.toMatchObject({
          reason: 'PAYLOAD_INVALID',
          message: expect.not.stringContaining(privateReason),
        });
        expectNotDisclosed(logger.lines, [privateReason], { input: payload });
      }
      expect(ingest).not.toHaveBeenCalled();
    });

    const privateFields = ['WAL_PRIVATE', /\b92001234\b/, 'private-pg'];
    describe.each([
      [
        'payment.reconciliation-resolved',
        resolved,
        ['USR_PRIVATE', 'REF_PRIVATE', 'CAPTURED_REFUND_UNKNOWN'],
      ],
      ['payment.reconciliation-escalated', escalated, ['REFUND_UNKNOWN', 'PROVIDER_UNKNOWN']],
      [
        'payment.reconciliation-escalated',
        uncreditedEscalated,
        ['CAPTURED_REFUND_UNKNOWN', 'PROVIDER_UNKNOWN'],
      ],
      ['payment.capture-unreconciled', capture, ['CAPTURE_NOT_CREDITED', 'UNKNOWN']],
      ['payment.failed', compensated, ['CAPTURE_COMPENSATED']],
      ['payment.refund-unreconciled', pending, ['PROVIDER_DECLINED_RELEASE_PENDING']],
      ['payment.refund-failed', declined, ['PROVIDER_DECLINED']],
      ['payment.refunded', refunded, ['JRN_PRIVATE', 'USR_PRIVATE']],
    ] as const)('handles %s', (ruleKey, event, sensitive) => {
      const payload = event.payload;
      it('replays the same tenant-scoped fact without storing financial context', async () => {
        const { consumer, ingest, logger } = setup();
        ingest
          .mockResolvedValueOnce({ kind: 'CREATED' })
          .mockResolvedValueOnce({ kind: 'DUPLICATE_EVENT' });
        await expect(consumer.handle(event, economic)).resolves.toBeUndefined();
        await expect(consumer.handle(event, retry)).resolves.toBe('SKIPPED');
        await consumer.handle(
          {
            ...event,
            eventId: ulid(),
            tenantId: 'ORG_B',
            payload: { ...payload, organizationId: 'ORG_B' },
          },
          economic,
        );
        const intents = ingest.mock.calls.map(([intent]) => intent);
        expect(intents).toHaveLength(3);
        expect(intents[0]).toMatchObject({
          organizationId: 'ORG_A',
          ruleKey,
          sourceTopic: economic.topic,
          subjectType: 'PaymentIntent',
          subjectId: event.aggregateId,
        });
        expect(intents[0]!.contextData).toEqual(
          event === resolved
            ? { resolution: 'UNCREDITED_REFUNDED' }
            : event === escalated || event === uncreditedEscalated
              ? { kind: payload.kind }
              : event === compensated
                ? { reason: 'COMPENSATED' }
                : {},
        );
        expect(intents[1]!.dedupeKey).toBe(intents[0]!.dedupeKey);
        expect(intents[2]!.dedupeKey).not.toBe(intents[0]!.dedupeKey);
        expectNotDisclosed(
          [
            intents.map((i) => ({ ...i, sourceStreamSeq: i.sourceStreamSeq?.toString() })),
            logger.lines,
          ],
          [...privateFields, ...sensitive],
          { input: payload },
        );
      });

      it('ignores backlog and retries when finance is disabled', async () => {
        const { consumer, ingest } = setup('procurement');
        for (const source of [economic, retry]) {
          await expect(consumer.handle(event, source)).resolves.toBe('SKIPPED');
        }
        expect(ingest).not.toHaveBeenCalled();
      });

      it('rejects tenant, source, subject and simulation mismatches without exposing values', async () => {
        const { consumer, ingest, logger } = setup();
        await expect(
          consumer.handle({ ...event, tenantId: 'ORG_B' }, economic),
        ).rejects.toMatchObject({ reason: 'TENANT_MISMATCH' });
        for (const change of [
          { producer: 'other-service' },
          { aggregateType: 'Wallet' },
          { aggregateId: 'PAY_2' },
          { streamKey: 'PAY_2' },
          { payload: { ...payload, simulated: false } },
          { payload: { ...payload, simulated: undefined } },
          { payload: { ...payload, paymentIntentId: '|' } },
          { aggregateId: 'PAY_\0', payload: { ...payload, paymentIntentId: 'PAY_\0' } },
        ]) {
          await expect(consumer.handle({ ...event, ...change }, economic)).rejects.toMatchObject({
            reason: 'PAYLOAD_INVALID',
          });
        }
        await expect(consumer.handle(event, expiryDelivery)).rejects.toMatchObject({
          reason: 'PAYLOAD_INVALID',
        });
        expect(ingest).not.toHaveBeenCalled();
        expectNotDisclosed(logger.lines, [...privateFields, ...sensitive], { input: payload });
      });
    });

    it.each([
      ['pending refund', pending, 'detectedAt'],
      ['decline', declined, 'failedAt'],
      ['ordinary escalation', escalated, 'escalatedAt'],
      ['uncredited escalation', uncreditedEscalated, 'escalatedAt'],
    ] as const)(
      'uses the recorded time for a legacy %s without a stream position',
      async (_, event, field) => {
        const { consumer, ingest } = setup();
        const { streamSeq: _seq, streamKey: _key, ...legacy } = event;
        await consumer.handle(legacy, economic);
        await consumer.handle({ ...legacy, eventId: ulid() }, retry);
        await consumer.handle(
          {
            ...legacy,
            eventId: ulid(),
            payload: { ...legacy.payload, [field]: '2026-09-17T06:01:00.000Z' },
          },
          economic,
        );
        const keys = ingest.mock.calls.map(([intent]) => intent.dedupeKey);
        expect(keys).toHaveLength(3);
        expect(keys[1]).toBe(keys[0]);
        expect(keys[2]).not.toBe(keys[0]);
      },
    );

    it.each([undefined, 'invalid', '2026-02-30T06:00:00Z'])(
      'rejects a legacy refund warning with invalid detectedAt %s',
      async (detectedAt) => {
        const { consumer, ingest } = setup();
        const { streamSeq: _seq, streamKey: _key, ...legacy } = pending;
        await expect(
          consumer.handle({ ...legacy, payload: { ...legacy.payload, detectedAt } }, retry),
        ).rejects.toMatchObject({ reason: 'PAYLOAD_INVALID' });
        expect(ingest).not.toHaveBeenCalled();
      },
    );

    it('rejects unconfirmed outcomes and invalid attempt times', async () => {
      const { consumer, ingest } = setup();
      for (const [event, change] of [
        [capture, { reason: 'invalid' }],
        [capture, { reason: 'CAPTURE_COMPENSATED' }],
        [capture, { providerRefund: 'ACCEPTED' }],
        [capture, { detectedAt: 'invalid' }],
        [refunded, { reversalJournalId: undefined }],
        [refunded, { refundedAt: 'invalid' }],
        [declined, { reason: 'UNKNOWN' }],
        [declined, { failedAt: 'invalid' }],
      ] as const) {
        await expect(
          consumer.handle({ ...event, payload: { ...event.payload, ...change } }, economic),
        ).rejects.toMatchObject({ reason: 'PAYLOAD_INVALID' });
      }
      expect(ingest).not.toHaveBeenCalled();
    });
  });

  describe('expired insurance policies', () => {
    const organizationId = 'ORG_' + ulid();
    const foreign = 'ORG_' + ulid();
    const event = insuranceExpired(organizationId);
    const retry = { ...expiryDelivery, topic: expiryDelivery.topic + '.retry' };

    it('keys retries by tenant and policy independently of reminder bands', async () => {
      const { consumer, ingest, logger } = setup('insurance');
      const payload = {
        ...event.payload,
        policyNumber: 'PRIVATE-POLICY',
        premiumMinor: '987654321',
        recipientOrganizationId: foreign,
      };
      await consumer.handle({ ...event, payload }, expiryDelivery);
      await consumer.handle({ ...event, eventId: ulid(), streamSeq: 2 }, retry);
      await consumer.handle(insuranceExpired(organizationId), expiryDelivery);
      await consumer.handle(insuranceExpired(foreign, event.aggregateId), expiryDelivery);
      await consumer.handle(
        {
          ...event,
          eventId: ulid(),
          eventName: 'INSURANCE_EXPIRING',
          payload: { ...event.payload, insurerName: 'نمونه', daysRemaining: 1 },
        },
        expiryDelivery,
      );

      const [intent, replay, otherPolicy, otherTenant, reminder] = ingest.mock.calls.map(
        ([row]) => row,
      );
      expect(intent).toMatchObject({
        organizationId,
        subjectType: 'InsurancePolicy',
        subjectId: event.aggregateId,
        ruleKey: 'insurance.expired',
        severity: 'WARNING',
      });
      expect(intent?.contextData).toEqual({
        assetId: 'AST-SEED-1',
        coverage: 'THIRD_PARTY',
        validTo: '2026-10-17T06:00:00.000Z',
      });
      expectNotDisclosed(
        [intent?.contextData, logger.lines],
        [foreign, payload.policyNumber, payload.premiumMinor],
        { input: payload },
      );
      expect(ingest).toHaveBeenCalledTimes(5);
      expect(replay?.dedupeKey).toBe(intent?.dedupeKey);
      for (const other of [otherPolicy, otherTenant, reminder]) {
        expect(other?.dedupeKey).not.toBe(intent?.dedupeKey);
      }
    });

    it('refuses tenant, source and policy substitutions before persistence', async () => {
      const { consumer, ingest } = setup('insurance');
      await expect(
        consumer.handle({ ...event, tenantId: foreign }, expiryDelivery),
      ).rejects.toMatchObject({ reason: 'TENANT_MISMATCH' });
      const other = 'INS_' + ulid();
      for (const change of [
        { producer: 'other-service' },
        { eventVersion: 2 },
        { aggregateType: 'Asset' },
        { aggregateId: other },
        { streamKey: other },
      ]) {
        await expect(
          consumer.handle({ ...event, ...change }, expiryDelivery),
        ).rejects.toMatchObject({ reason: 'PAYLOAD_INVALID' });
      }
      await expect(consumer.handle(event, delivery)).rejects.toMatchObject({
        reason: 'PAYLOAD_INVALID',
      });
      for (const change of [
        { assetId: '../private' },
        { coverage: 'constructor' },
        { validTo: 'invalid' },
        { policyId: '' },
      ]) {
        await expect(
          consumer.handle({ ...event, payload: { ...event.payload, ...change } }, expiryDelivery),
        ).rejects.toMatchObject({ reason: 'PAYLOAD_INVALID' });
      }
      expect(ingest).not.toHaveBeenCalled();
    });

    it('skips the initial event and retry when insurance is disabled', async () => {
      const { consumer, ingest } = setup();
      for (const source of [expiryDelivery, retry]) {
        await expect(consumer.handle(event, source)).resolves.toBe('SKIPPED');
      }
      expect(ingest).not.toHaveBeenCalled();
    });
  });

  it.each([['parts'], ['insurance']])(
    'skips maintenance backlog and retries across tenants with %s enabled',
    async (module) => {
      const { repository } = fakeRepository({ kind: 'CREATED' });
      const rules = rulesForProfile(
        parseProvinceProfile({ provinceId: 'example', modules: [module] }),
      );
      const logger = silent();
      const consumer = new DispatcherConsumer(noConsumer, repository, 45, logger, rules);
      for (const tenantId of ['ORG_A', 'ORG_B']) {
        const event = envelope({
          tenantId,
          payload: { ...(envelope().payload as object), organizationId: tenantId },
        });
        for (const source of [
          delivery,
          delivery,
          { ...delivery, topic: delivery.topic + '.retry' },
          expiryDelivery,
        ]) {
          await expect(consumer.handle(event, source)).resolves.toBe('SKIPPED');
        }
      }
      expect(repository.ingest).not.toHaveBeenCalled();
      expect(logger.lines).toEqual([]);

      for (const tenantId of ['ORG_A', 'ORG_B']) {
        await expect(
          consumer.handle(expiry(tenantId, true), expiryDelivery),
        ).resolves.toBeUndefined();
      }
      const intents = jest.mocked(repository.ingest).mock.calls.map(([intent]) => intent);
      expect(intents.map((intent) => intent.organizationId)).toEqual(['ORG_A', 'ORG_B']);
      expect(intents[0]!.dedupeKey).not.toEqual(intents[1]!.dedupeKey);
    },
  );

  it('skips disabled policy backlog and replays while still validating inspection tenancy', async () => {
    const { repository } = fakeRepository({ kind: 'CREATED' });
    const rules = rulesForProfile(
      parseProvinceProfile({
        provinceId: 'example',
        modules: ['parts', 'procurement', 'rfq'],
      }),
    );
    const consumer = new DispatcherConsumer(noConsumer, repository, 45, silent(), rules);
    const policy = expiry('ORG_A');
    for (const event of [policy, policy, expiry('ORG_B')]) {
      await expect(consumer.handle(event, expiryDelivery)).resolves.toBe('SKIPPED');
    }
    const inspection = expiry('ORG_B', true);
    await expect(
      consumer.handle({ ...inspection, tenantId: 'ORG_A' }, expiryDelivery),
    ).rejects.toThrow(PoisonEventError);
    expect(repository.ingest).not.toHaveBeenCalled();
    await expect(consumer.handle(inspection, expiryDelivery)).resolves.toBeUndefined();
    expect(repository.ingest).toHaveBeenCalledWith(
      expect.objectContaining({ organizationId: 'ORG_B' }),
      45,
    );
  });

  it('keeps enabled policy deduplication scoped to the organization', async () => {
    const { repository } = fakeRepository({ kind: 'CREATED' });
    const ingest = jest.mocked(repository.ingest);
    ingest
      .mockResolvedValueOnce({ kind: 'CREATED' })
      .mockResolvedValueOnce({ kind: 'DEDUPED', seenCount: 2 });
    const consumer = new DispatcherConsumer(noConsumer, repository, 45, silent());
    await expect(consumer.handle(expiry('ORG_A'), expiryDelivery)).resolves.toBeUndefined();
    await expect(consumer.handle(expiry('ORG_A'), expiryDelivery)).resolves.toBe('SKIPPED');
    await expect(consumer.handle(expiry('ORG_B'), expiryDelivery)).resolves.toBeUndefined();
    const [first, repeat, other] = ingest.mock.calls.map(([intent]) => intent.dedupeKey);
    expect(first).toBeDefined();
    expect(repeat).toEqual(first);
    expect(other).not.toEqual(first);
  });

  it('skips an event no rule claims without touching the repository', async () => {
    const { repository } = fakeRepository({ kind: 'CREATED' });
    const consumer = new DispatcherConsumer(noConsumer, repository, 45, silent());

    await expect(
      consumer.handle(envelope({ eventName: 'MAINTENANCE_CREATED' }), delivery),
    ).resolves.toBe('SKIPPED');
    expect(repository.ingest).not.toHaveBeenCalled();
  });

  it('writes an intent for a supported event and counts it', async () => {
    const { repository, calls } = fakeRepository({ kind: 'CREATED' });
    const logger = silent();
    const consumer = new DispatcherConsumer(noConsumer, repository, 45, logger);
    const before = await counter('rasta_notification_intents_total', {
      event_name: 'INSPECTION_EXPIRING',
      rule_key: 'inspection.expiring',
    });

    await expect(consumer.handle(inspection(), expiryDelivery)).resolves.toBeUndefined();

    expect(calls).toHaveLength(1);
    expect((calls[0] as { days: number }).days).toBe(45);
    expect(
      await counter('rasta_notification_intents_total', {
        event_name: 'INSPECTION_EXPIRING',
        rule_key: 'inspection.expiring',
      }),
    ).toBe(before + 1);
    expect(logger.lines.some((line) => line.includes('pending resolution'))).toBe(true);
  });

  it('reports a semantic repeat as skipped and counts the dedupe', async () => {
    const { repository } = fakeRepository({ kind: 'DEDUPED', seenCount: 7 });
    const consumer = new DispatcherConsumer(noConsumer, repository, 45, silent());
    const before = await counter('rasta_notification_deduped_total', {
      rule_key: 'inspection.expiring',
    });

    await expect(consumer.handle(inspection(), expiryDelivery)).resolves.toBe('SKIPPED');
    expect(
      await counter('rasta_notification_deduped_total', { rule_key: 'inspection.expiring' }),
    ).toBe(before + 1);
  });

  it('reports a stale event as skipped and counts the discard', async () => {
    const { repository } = fakeRepository({ kind: 'DISCARDED_STALE' });
    const consumer = new DispatcherConsumer(noConsumer, repository, 45, silent());
    const before = await counter('rasta_notification_intents_discarded_total', {
      reason: 'STALE_STREAM_SEQ',
    });

    await expect(consumer.handle(inspection(), expiryDelivery)).resolves.toBe('SKIPPED');
    expect(
      await counter('rasta_notification_intents_discarded_total', { reason: 'STALE_STREAM_SEQ' }),
    ).toBe(before + 1);
  });

  it('reports an already-processed event as skipped', async () => {
    const { repository } = fakeRepository({ kind: 'DUPLICATE_EVENT' });
    const consumer = new DispatcherConsumer(noConsumer, repository, 45, silent());
    await expect(consumer.handle(inspection(), expiryDelivery)).resolves.toBe('SKIPPED');
  });

  it('throws a poison event so the shared consumer dead-letters it, and counts it', async () => {
    const { repository } = fakeRepository({ kind: 'CREATED' });
    const logger = silent();
    const consumer = new DispatcherConsumer(noConsumer, repository, 45, logger);
    const before = await counter('rasta_notification_poison_events_total', {
      reason: 'PAYLOAD_INVALID',
    });

    await expect(
      consumer.handle(
        inspection({ payload: { inspectionId: 'INSP_1', daysRemaining: 'invalid' } }),
        expiryDelivery,
      ),
    ).rejects.toBeInstanceOf(PoisonEventError);

    expect(repository.ingest).not.toHaveBeenCalled();
    expect(
      await counter('rasta_notification_poison_events_total', { reason: 'PAYLOAD_INVALID' }),
    ).toBe(before + 1);
    expect(logger.lines.join('\n')).toContain('Refusing INSPECTION_EXPIRING');
  });

  it.each(['.', '..', 'AST-SEED-1\u0000', 'AST-SEED-1/../private', 'AST-SEED-1?private'])(
    'rejects unsafe asset destinations before ingestion (case %#)',
    async (assetId) => {
      const { repository } = fakeRepository({ kind: 'CREATED' });
      const logger = silent();
      const consumer = new DispatcherConsumer(noConsumer, repository, 45, logger);
      const event = inspection();
      const payload = { ...(event.payload as object), assetId };
      await expect(consumer.handle({ ...event, payload }, expiryDelivery)).rejects.toMatchObject({
        reason: 'PAYLOAD_INVALID',
        message: expect.stringContaining('assetId'),
      });
      expect(repository.ingest).not.toHaveBeenCalled();
      expect(logger.lines.join('\n')).not.toContain('AST-SEED-1');
    },
  );

  it('counts refused context keys without logging them', async () => {
    const { repository } = fakeRepository({ kind: 'CREATED' });
    const logger = silent();
    const consumer = new DispatcherConsumer(noConsumer, repository, 45, logger);
    const before = await counter('rasta_notification_context_keys_dropped_total', {
      rule_key: 'inspection.expiring',
    });

    // A value that cannot occur in anything else the log line carries: the
    // event id is a ULID, whose Crockford base32 alphabet has no I, L, O or U.
    // '999' was used before and failed once, when a random ULID contained it.
    const bidValue = 'bid-value-ILOU';
    expect(bidValue).toMatch(/[ILOU]/);

    await consumer.handle(
      inspection({
        payload: { ...(inspection().payload as object), bidAmount: bidValue, extra: 'x' },
      }),
      expiryDelivery,
    );

    // organizationId, bidAmount and extra are all refused: three keys.
    expect(
      await counter('rasta_notification_context_keys_dropped_total', {
        rule_key: 'inspection.expiring',
      }),
    ).toBe(before + 3);
    expect(logger.lines.join('\n')).not.toContain(bidValue);
    expect(logger.lines.join('\n')).not.toContain('bidAmount');
  });

  it('lets a database failure propagate so nothing is marked processed', async () => {
    const repository = {
      ingest: jest.fn(async () => {
        throw new Error('connection reset');
      }),
    } as unknown as NotificationRepository;
    const consumer = new DispatcherConsumer(noConsumer, repository, 45, silent());

    await expect(consumer.handle(inspection(), expiryDelivery)).rejects.toThrow('connection reset');
  });

  it('reports not running until a consumer has started', () => {
    const consumer = new DispatcherConsumer(
      noConsumer,
      fakeRepository({ kind: 'CREATED' }).repository,
      45,
      silent(),
    );
    expect(consumer.isRunning()).toBe(false);
  });
});
