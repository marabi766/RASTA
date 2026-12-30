import {
  DLQ_REASONS,
  ERROR_CODES,
  RETURN_REQUEST_AGGREGATE,
  eventEnvelopeSchema,
  type EventEnvelope,
} from '@rasta/contracts';
import {
  buildOutboxRow,
  runWithContext,
  RastaError,
  UnprocessableEventError,
  type EventHandler,
  type RequestContext,
} from '@rasta/nest-common';
import { MARKETPLACE_TOPIC, SERVICE_NAME } from '../config/env';
import type { EventPublisher } from '../events/publisher';
import type { ReturnStatusHistory } from '../generated/prisma';
import {
  decideMirror,
  mirrorLineEvidence,
  mirrorStepOf,
  type MirroredRequest,
  type MirrorStep,
} from './return-mirror';
import {
  RETURN_MIRROR_CONSUMED_TOPICS,
  RETURN_MIRROR_CONSUMER,
  RETURN_MIRROR_DISABLED,
  ReturnMirrorConsumer,
  ReturnStepAheadError,
  returnMirrorConsumerFactory,
} from './return-mirror.consumer';
import { commandKeyHash } from './return.service';
import { ReturnRepository } from './return.repository';

/**
 * The return mirror's pure half (RUN-005 PR 3): what an inventory return event is, and whether it
 * may move the request it names. The database half — locks, markers, the trigger — is
 * `test/return-mirror.int-spec.ts`.
 */

const ULID = '01JBQ0000000000000000000AB';
const SUPPLIER = 'ORG-SUP';
const BUYER = 'ORG-BUY';
const SHIPMENT = `RSP_${ULID}`;
const REQUEST = `RET_${ULID}`;
const ORDER = `ORD_${ULID}`;

const facts = {
  returnShipmentId: SHIPMENT,
  organizationId: SUPPLIER,
  returnRequestId: REQUEST,
  orderId: ORDER,
  buyerOrganizationId: BUYER,
  destinationWarehouseId: `WHS_${ULID}`,
  trackingEventId: `RTK_${ULID}`,
};
const line = { orderLineId: 'OLN_1', productId: 'PRD_1', expectedQuantity: 2 };

const PAYLOADS = {
  RETURN_SHIPMENT_DISPATCHED: {
    ...facts,
    returnShipmentVersion: 1,
    lines: [line],
    dispatchedBy: 'USR-W',
    dispatchedAt: '2026-10-16T10:00:00.000Z',
  },
  RETURN_SHIPMENT_RECEIVED: {
    ...facts,
    returnShipmentVersion: 2,
    lines: [{ ...line, receivedQuantity: 1 }],
    receivedBy: 'USR-W',
    receivedAt: '2026-10-16T11:00:00.000Z',
  },
  RETURN_SHIPMENT_INSPECTED: {
    ...facts,
    returnShipmentVersion: 3,
    reportDocumentId: null,
    inspectedBy: 'USR-W',
    inspectedAt: '2026-10-16T12:00:00.000Z',
  },
  RETURN_SHIPMENT_RESOLVED: {
    ...facts,
    returnShipmentVersion: 4,
    dispositions: [{ orderLineId: 'OLN_1', disposition: 'SCRAP', quantity: 1 }],
    resolvedBy: 'USR-W',
    resolvedAt: '2026-10-16T13:00:00.000Z',
  },
} as const;
type Name = keyof typeof PAYLOADS;

function envelope(
  eventName: Name | string,
  payload: Record<string, unknown> = {},
  overrides: Partial<EventEnvelope> = {},
): EventEnvelope {
  const base = (PAYLOADS as Record<string, Record<string, unknown>>)[eventName] ?? {};
  return {
    eventId: `EVT_${eventName}`,
    eventName,
    eventVersion: 1,
    occurredAt: '2026-10-16T10:00:00.000Z',
    producer: 'inventory-service',
    producerVersion: '1.0.0',
    aggregateType: 'ReturnShipment',
    aggregateId: SHIPMENT,
    tenantId: SUPPLIER,
    correlationId: 'COR-1',
    payload: { ...base, ...payload },
    ...overrides,
  };
}

function request(overrides: Partial<MirroredRequest> = {}): MirroredRequest {
  return {
    id: REQUEST,
    organizationId: BUYER,
    supplierOrganizationId: SUPPLIER,
    orderId: ORDER,
    status: 'AUTHORIZED',
    version: 2,
    returnShipmentId: null,
    lines: [{ orderLineId: 'OLN_1', productId: 'PRD_1', quantity: 2 }],
    ...overrides,
  };
}

const STRICT = { partialDispatchAllowed: false };

function refusal(fn: () => unknown): UnprocessableEventError {
  try {
    fn();
  } catch (error) {
    if (error instanceof UnprocessableEventError) return error;
    throw error;
  }
  throw new Error('expected a refusal');
}

function step(name: Name, payload: Record<string, unknown> = {}): [EventEnvelope, MirrorStep] {
  const source = envelope(name, payload);
  return [source, mirrorStepOf(source)!];
}

describe('mirrorStepOf — what an inventory event is to the mirror', () => {
  it('maps each return shipment event to its step and the status it reaches', () => {
    expect(
      (Object.keys(PAYLOADS) as Name[]).map((name) => {
        const found = mirrorStepOf(envelope(name))!;
        return [found.eventName, found.seq, found.to];
      }),
    ).toEqual([
      ['RETURN_SHIPMENT_DISPATCHED', 1, 'IN_TRANSIT'],
      ['RETURN_SHIPMENT_RECEIVED', 2, 'RECEIVED'],
      ['RETURN_SHIPMENT_INSPECTED', 3, 'INSPECTED'],
      ['RETURN_SHIPMENT_RESOLVED', 4, 'RESOLVED'],
    ]);
  });

  it('skips every other event on the topic, without reading it', () => {
    expect(mirrorStepOf(envelope('STOCK_RESERVED', { anything: true }))).toBeNull();
    expect(mirrorStepOf(envelope('SHIPMENT_DISPATCHED'))).toBeNull();
    expect(mirrorStepOf(envelope('toString'))).toBeNull();
  });

  it('refuses a version it does not read', () => {
    const error = refusal(() =>
      mirrorStepOf(envelope('RETURN_SHIPMENT_DISPATCHED', {}, { eventVersion: 2 })),
    );
    expect(error.reason).toBe(DLQ_REASONS.SCHEMA_VERSION_UNSUPPORTED);
  });

  it('refuses a payload its contract refuses, naming the field and never its value', () => {
    const error = refusal(() =>
      mirrorStepOf(envelope('RETURN_SHIPMENT_DISPATCHED', { dispatchedBy: '', note: 'secret' })),
    );
    expect(error.reason).toBe(DLQ_REASONS.VALIDATION_FAILED);
    expect(error.message).toMatch(/dispatchedBy/);
    expect(error.message).not.toMatch(/secret/);
  });

  it('accepts a resolution with no disposition: nothing arrived (Q-133 (4))', () => {
    expect(mirrorStepOf(envelope('RETURN_SHIPMENT_RESOLVED', { dispositions: [] }))?.seq).toBe(4);
  });

  it('refuses an envelope whose tenant is not the payload organization (ADR-061 § 5)', () => {
    for (const tenantId of [undefined, BUYER, 'ORG-ELSE']) {
      const error = refusal(() =>
        mirrorStepOf(envelope('RETURN_SHIPMENT_DISPATCHED', {}, { tenantId })),
      );
      expect(error.reason).toBe(DLQ_REASONS.SOURCE_UNCONFIRMED);
    }
  });

  it.each([{ aggregateType: 'Order' }, { aggregateId: REQUEST }, { streamKey: REQUEST }])(
    'refuses a shipment envelope crossed with %j',
    (overrides) => {
      const error = refusal(() =>
        mirrorStepOf(envelope('RETURN_SHIPMENT_DISPATCHED', {}, overrides)),
      );
      expect(error.reason).toBe(DLQ_REASONS.SOURCE_UNCONFIRMED);
    },
  );

  it('refuses a stream position that is not the payload’s', () => {
    expect(mirrorStepOf(envelope('RETURN_SHIPMENT_RECEIVED', {}, { streamSeq: 2 }))?.seq).toBe(2);
    const error = refusal(() =>
      mirrorStepOf(envelope('RETURN_SHIPMENT_RECEIVED', {}, { streamSeq: 3 })),
    );
    expect(error.reason).toBe(DLQ_REASONS.VALIDATION_FAILED);
  });
});

describe('decideMirror — whether a step may move the request it names', () => {
  it('applies the next step, and only the next', () => {
    const [dispatched, first] = step('RETURN_SHIPMENT_DISPATCHED');
    expect(decideMirror(dispatched, first, request(), STRICT)).toBe('APPLY');

    const [received, second] = step('RETURN_SHIPMENT_RECEIVED');
    const inTransit = request({ status: 'IN_TRANSIT', version: 3, returnShipmentId: SHIPMENT });
    expect(decideMirror(received, second, inTransit, STRICT, mirrorLineEvidence(first))).toBe(
      'APPLY',
    );

    const [resolved, fourth] = step('RETURN_SHIPMENT_RESOLVED');
    const inspected = request({ status: 'INSPECTED', version: 5, returnShipmentId: SHIPMENT });
    expect(decideMirror(resolved, fourth, inspected, STRICT, mirrorLineEvidence(second))).toBe(
      'APPLY',
    );
  });

  it('calls a step at or below the one reached stale, and one beyond the next ahead', () => {
    const received = request({ status: 'RECEIVED', version: 4, returnShipmentId: SHIPMENT });
    const [d, dispatched] = step('RETURN_SHIPMENT_DISPATCHED');
    const [r, again] = step('RETURN_SHIPMENT_RECEIVED');
    const [x, resolved] = step('RETURN_SHIPMENT_RESOLVED');
    expect(decideMirror(d, dispatched, received, STRICT)).toBe('STALE');
    expect(decideMirror(r, again, received, STRICT)).toBe('STALE');
    expect(decideMirror(x, resolved, received, STRICT)).toBe('AHEAD');

    const [r2, early] = step('RETURN_SHIPMENT_RECEIVED');
    expect(decideMirror(r2, early, request(), STRICT)).toBe('AHEAD');
    const done = request({ status: 'RESOLVED', version: 6, returnShipmentId: SHIPMENT });
    expect(decideMirror(x, resolved, done, STRICT)).toBe('STALE');
  });

  it('does not distinguish a missing request from another buyer’s', () => {
    const [source, first] = step('RETURN_SHIPMENT_DISPATCHED');
    const error = refusal(() => decideMirror(source, first, null, STRICT));
    expect(error.reason).toBe(DLQ_REASONS.SOURCE_UNCONFIRMED);
  });

  it('refuses, before telling anything apart, a request of other organizations or order', () => {
    const [source, first] = step('RETURN_SHIPMENT_DISPATCHED');
    for (const other of [
      request({ id: 'RET_OTHER' }),
      request({ supplierOrganizationId: 'ORG-OTHER-SUPPLIER' }),
      request({ organizationId: 'ORG-OTHER-BUYER' }),
      request({ orderId: `ORD_${'1'.repeat(26)}` }),
      // Even a request that is over: the parties are compared first.
      request({ supplierOrganizationId: 'ORG-OTHER-SUPPLIER', status: 'CANCELLED', version: 3 }),
    ]) {
      expect(refusal(() => decideMirror(source, first, other, STRICT)).reason).toBe(
        DLQ_REASONS.SOURCE_UNCONFIRMED,
      );
    }
  });

  it('refuses goods for a request not authorized, or withdrawn, or refused (Q-133 (5))', () => {
    const [source, first] = step('RETURN_SHIPMENT_DISPATCHED');
    for (const [status, version] of [
      ['REQUESTED', 1],
      ['REJECTED', 2],
      ['CANCELLED', 3],
    ] as const) {
      const error = refusal(() =>
        decideMirror(source, first, request({ status, version }), STRICT),
      );
      expect(error.reason).toBe(DLQ_REASONS.BUSINESS_RULE_VIOLATION);
      expect(error.message).toMatch(new RegExp(status));
    }
  });

  it('refuses a second shipment for a request — even a stale step of it', () => {
    const elsewhere = request({
      status: 'IN_TRANSIT',
      version: 3,
      returnShipmentId: `RSP_${'2'.repeat(26)}`,
    });
    for (const name of ['RETURN_SHIPMENT_DISPATCHED', 'RETURN_SHIPMENT_RECEIVED'] as const) {
      const [source, found] = step(name);
      expect(refusal(() => decideMirror(source, found, elsewhere, STRICT)).reason).toBe(
        DLQ_REASONS.BUSINESS_RULE_VIOLATION,
      );
    }
  });

  describe('the lines are the request’s', () => {
    it('refuses a line the request does not return, or another product', () => {
      for (const lines of [
        [{ ...line, orderLineId: 'OLN_9' }],
        [{ ...line, productId: 'PRD_9' }],
      ]) {
        const [source, first] = step('RETURN_SHIPMENT_DISPATCHED', { lines });
        expect(refusal(() => decideMirror(source, first, request(), STRICT)).message).toMatch(
          /is not returned by/,
        );
      }
    });

    it('refuses more than was authorized, whatever the configuration', () => {
      const [source, first] = step('RETURN_SHIPMENT_DISPATCHED', {
        lines: [{ ...line, expectedQuantity: 3 }],
      });
      for (const rules of [STRICT, { partialDispatchAllowed: true }]) {
        expect(refusal(() => decideMirror(source, first, request(), rules)).message).toMatch(
          /exceeds/,
        );
      }
    });

    it('by default, refuses a shipment of fewer units or fewer lines than authorized (Q-133 (8))', () => {
      const two = request({
        lines: [
          { orderLineId: 'OLN_1', productId: 'PRD_1', quantity: 2 },
          { orderLineId: 'OLN_2', productId: 'PRD_2', quantity: 1 },
        ],
      });
      const [fewerUnits, a] = step('RETURN_SHIPMENT_DISPATCHED', {
        lines: [
          { ...line, expectedQuantity: 1 },
          { orderLineId: 'OLN_2', productId: 'PRD_2', expectedQuantity: 1 },
        ],
      });
      const [fewerLines, b] = step('RETURN_SHIPMENT_DISPATCHED', { lines: [line] });
      expect(refusal(() => decideMirror(fewerUnits, a, two, STRICT)).message).toMatch(
        /Q-133 \(8\)/,
      );
      expect(refusal(() => decideMirror(fewerLines, b, two, STRICT)).message).toMatch(
        /Q-133 \(8\)/,
      );

      const partial = { partialDispatchAllowed: true };
      expect(decideMirror(fewerUnits, a, two, partial)).toBe('APPLY');
      expect(decideMirror(fewerLines, b, two, partial)).toBe('APPLY');
    });

    it('refuses a receipt or a resolution about a line the request does not return', () => {
      const inTransit = request({ status: 'IN_TRANSIT', version: 3, returnShipmentId: SHIPMENT });
      const [received, r] = step('RETURN_SHIPMENT_RECEIVED', {
        lines: [{ ...line, orderLineId: 'OLN_9', receivedQuantity: 1 }],
      });
      expect(refusal(() => decideMirror(received, r, inTransit, STRICT)).reason).toBe(
        DLQ_REASONS.BUSINESS_RULE_VIOLATION,
      );

      const inspected = request({ status: 'INSPECTED', version: 5, returnShipmentId: SHIPMENT });
      const [foreign, f] = step('RETURN_SHIPMENT_RESOLVED', {
        dispositions: [{ orderLineId: 'OLN_9', disposition: 'SCRAP', quantity: 1 }],
      });
      expect(refusal(() => decideMirror(foreign, f, inspected, STRICT)).message).toMatch(
        /is not returned by/,
      );
      const [tooMany, t] = step('RETURN_SHIPMENT_RESOLVED', {
        dispositions: [
          { orderLineId: 'OLN_1', disposition: 'SCRAP', quantity: 2 },
          { orderLineId: 'OLN_1', disposition: 'RECYCLE', quantity: 1 },
        ],
      });
      expect(refusal(() => decideMirror(tooMany, t, inspected, STRICT)).message).toMatch(/exceeds/);
    });

    it('requires evidence even for an empty resolution and refuses legacy event-only hashes', () => {
      const inTransit = request({ status: 'IN_TRANSIT', version: 3, returnShipmentId: SHIPMENT });
      const inspected = request({ status: 'INSPECTED', version: 5, returnShipmentId: SHIPMENT });
      const receipt = step('RETURN_SHIPMENT_RECEIVED');
      const empty = step('RETURN_SHIPMENT_RESOLVED', { dispositions: [] });
      for (const hash of [null, 'a'.repeat(64)]) {
        expect(() => decideMirror(...receipt, inTransit, STRICT, hash)).toThrow(
          UnprocessableEventError,
        );
        expect(() => decideMirror(...empty, inspected, STRICT, hash)).toThrow(
          UnprocessableEventError,
        );
      }
    });

    it('matches even zero receipts to partial dispatch and compares outcomes per line regardless of order', () => {
      const other = { ...line, orderLineId: 'OLN_2', productId: 'PRD_2' };
      const lines = [line, other].map(({ orderLineId, productId }) => ({
        orderLineId,
        productId,
        quantity: 3,
      }));
      const partial = { partialDispatchAllowed: true };
      const inTransit = request({
        lines,
        status: 'IN_TRANSIT',
        version: 3,
        returnShipmentId: SHIPMENT,
      });
      const dispatched = mirrorLineEvidence(
        step('RETURN_SHIPMENT_DISPATCHED', { lines: [line, other] })[1],
      );
      const first = { ...line, receivedQuantity: 2 };
      const second = { ...other, receivedQuantity: 0 };
      const receipt = step('RETURN_SHIPMENT_RECEIVED', { lines: [second, first] });
      expect(decideMirror(...receipt, inTransit, partial, dispatched)).toBe('APPLY');
      for (const invalid of [[first], [first, { ...second, expectedQuantity: 3 }]]) {
        const changed = step('RETURN_SHIPMENT_RECEIVED', { lines: invalid });
        expect(() => decideMirror(...changed, inTransit, partial, dispatched)).toThrow(/dispatch/);
      }
      const onlyFirst = mirrorLineEvidence(step('RETURN_SHIPMENT_DISPATCHED')[1]);
      expect(() => decideMirror(...receipt, inTransit, partial, onlyFirst)).toThrow(/dispatch/);

      const inspected = request({
        lines,
        status: 'INSPECTED',
        version: 5,
        returnShipmentId: SHIPMENT,
      });
      const received = mirrorLineEvidence(receipt[1]);
      const outcome = { orderLineId: line.orderLineId, disposition: 'RESTOCK', quantity: 2 };
      const moved = step('RETURN_SHIPMENT_RESOLVED', {
        dispositions: [{ ...outcome, orderLineId: other.orderLineId }],
      });
      expect(() => decideMirror(...moved, inspected, partial, received)).toThrow(/receipt/);
      const exact = step('RETURN_SHIPMENT_RESOLVED', { dispositions: [outcome] });
      expect(decideMirror(...exact, inspected, partial, received)).toBe('APPLY');
    });
  });
});

describe('ReturnMirrorConsumer without a database', () => {
  const silent = () => ({ info: jest.fn(), warn: jest.fn(), debug: jest.fn() });
  const untouchable = new Proxy(
    {},
    {
      get: () => {
        throw new Error('the database must not be touched');
      },
    },
  );

  const selection = (provinceId: string, ...modules: string[]): string =>
    JSON.stringify({ provinceId, modules });
  const profile = (...modules: string[]): string => selection('region:01', ...modules);
  const required = ['parts', 'inventory', 'return-shipments'];
  const enabled = {
    SERVICE_NAME: 'marketplace-service',
    KAFKA_SASL_USERNAME: 'marketplace-service',
    KAFKA_SASL_PASSWORD: 'synthetic',
    KAFKA_SSL: true,
    KAFKA_ALLOW_PLAINTEXT: false,
    MARKETPLACE_RETURN_MIRROR_CONSUMER_ENABLED: true,
    RASTA_PROVINCE_PROFILE: profile(...required),
  };
  const backlog = Object.keys(PAYLOADS).map((name) => envelope(name));

  it.each([
    'یزد',
    'ir.yazd',
    'ir.یزد',
    'region:01',
    'ir+01',
    'ir..yazd',
    '.یزد',
    'ir.yazd.',
    'ir/یزد',
  ])('selects the mirror for %s with only the required modules', (provinceId) => {
    const build = jest.fn();
    const env = { ...enabled, RASTA_PROVINCE_PROFILE: selection(provinceId, ...required) };
    expect(returnMirrorConsumerFactory(env, build)).toBe(build);
  });

  it.each([
    ['parts only', profile('parts')],
    ['parts with inventory', profile('parts', 'inventory')],
    ['direct orders, grouped demands and RFQ', profile('parts', 'procurement', 'rfq')],
    ['absent profile', undefined],
    ['malformed JSON', '{'],
    ['missing province', JSON.stringify({ modules: required })],
    ['empty province', JSON.stringify({ provinceId: ' ', modules: required })],
    ['non-string province', JSON.stringify({ provinceId: 1, modules: required })],
    ['extra field', JSON.stringify({ provinceId: 'یزد', modules: required, extra: true })],
    ['empty string', selection('', ...required)],
    ['leading whitespace', selection(' region:01', ...required)],
    ['trailing whitespace', selection('ir+01\n', ...required)],
    ['embedded whitespace', selection('ir. یزد', ...required)],
    ['non-breaking space', selection('ir\u00a001', ...required)],
    ['control', selection('ir\u000001', ...required)],
    ['C1 control', selection('ir\u008001', ...required)],
    ['bidi override', selection('ir\u202e01', ...required)],
    ['missing inventory in dotted profile', selection('ir.yazd', 'parts', 'return-shipments')],
    ['missing parts in Unicode profile', selection('یزد', 'inventory', 'return-shipments')],
    ['missing parts', profile('inventory', 'return-shipments')],
    ['missing inventory', profile('parts', 'return-shipments')],
    ['duplicate module', profile(...required, 'parts')],
    ['unknown module', profile(...required, 'unknown')],
    ['RFQ without procurement', profile(...required, 'rfq')],
  ])('does not subscribe or touch persistence for %s', async (_label, raw) => {
    const build = jest.fn();
    const factory = returnMirrorConsumerFactory({ ...enabled, RASTA_PROVINCE_PROFILE: raw }, build);
    expect(factory).toBeNull();
    const logger = silent();
    const consumer = new ReturnMirrorConsumer(
      factory,
      untouchable as never,
      untouchable as never,
      untouchable as never,
      STRICT,
      logger,
    );
    await consumer.start();
    for (const event of backlog) {
      await expect(consumer.handle(event)).resolves.toBe('SKIPPED');
    }
    await consumer.stop();
    expect(build).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(RETURN_MIRROR_DISABLED);
  });

  it.each([
    { MARKETPLACE_RETURN_MIRROR_CONSUMER_ENABLED: false },
    { KAFKA_SSL: false },
    { KAFKA_ALLOW_PLAINTEXT: true },
    { KAFKA_SASL_USERNAME: 'inventory-service' },
    { KAFKA_SASL_PASSWORD: '' },
  ])('selection cannot override the flag or broker policy %j', (override) => {
    expect(returnMirrorConsumerFactory({ ...enabled, ...override }, jest.fn())).toBeNull();
  });

  it('skips another event, and refuses a forged tenant, before any transaction', async () => {
    const consumer = new ReturnMirrorConsumer(
      returnMirrorConsumerFactory(enabled, jest.fn()),
      untouchable as never,
      untouchable as never,
      untouchable as never,
      STRICT,
      silent(),
    );
    await expect(consumer.handle(envelope('STOCK_RESERVED'))).resolves.toBe('SKIPPED');
    await expect(
      consumer.handle(envelope('RETURN_SHIPMENT_DISPATCHED', {}, { tenantId: BUYER })),
    ).rejects.toMatchObject({ reason: DLQ_REASONS.SOURCE_UNCONFIRMED });
  });

  function fixture(quantity = ownLine.quantity) {
    let history = new Map<string, string>();
    const historyResult = jest.fn((data: ReturnStatusHistory) => ({
      ...data,
      occurredAt: new Date(data.occurredAt),
    }));
    type Marker = { eventId: string; consumerName: string };
    const marked = new Map<string, string>();
    const processedEvent = {
      findUnique: ({ where }: { where: { eventId_consumerName: Marker } }) => {
        const { eventId, consumerName } = where.eventId_consumerName;
        return marked.get(eventId) === consumerName ? { eventId } : null;
      },
      findFirst: ({
        where,
      }: {
        where: { eventId: string; consumerName: { startsWith: string } };
      }) => {
        const consumerName = marked.get(where.eventId);
        return consumerName?.startsWith(where.consumerName.startsWith) ? { consumerName } : null;
      },
      create: jest.fn(({ data }: { data: Marker }) => marked.set(data.eventId, data.consumerName)),
    };
    const goods = {
      receiptEvidence: jest.fn().mockResolvedValue(null),
      mirrorFacts: jest.fn().mockResolvedValue({
        receipt: PAYLOADS.RETURN_SHIPMENT_RECEIVED,
        resolution: PAYLOADS.RETURN_SHIPMENT_RESOLVED,
      }),
    };
    const tx = {
      outboxMessage: { findFirst: jest.fn().mockResolvedValue(null) },
      processedEvent,
      returnStatusHistory: {
        create: ({ data }: { data: ReturnStatusHistory }) => {
          history.set(data.toStatus, data.commandKeyHash);
          return historyResult(data);
        },
        findFirst: jest.fn(({ where }: { where: { toStatus: string } }) => {
          const commandKeyHash = history.get(where.toStatus);
          return commandKeyHash ? { commandKeyHash } : null;
        }),
      },
    };
    const committedEvents: Parameters<EventPublisher['enqueue']>[1][] = [];
    const prisma = {
      transaction: jest.fn(async (work: (client: typeof tx) => Promise<unknown>) => {
        const before = row;
        const outboxSize = committedEvents.length;
        const previousHistory = new Map(history);
        const previousMarkers = new Map(marked);
        try {
          return await work(tx);
        } catch (error) {
          row = before;
          committedEvents.length = outboxSize;
          history = previousHistory;
          marked.clear();
          previousMarkers.forEach((value, key) => marked.set(key, value));
          throw error;
        }
      }),
    };
    let row = {
      ...request(),
      lines: [{ ...ownLine, quantity }],
      receivedAt: null as Date | null,
      updatedAt: new Date(0),
    };
    const persisted = new ReturnRepository(prisma as never);
    const repository = {
      lockRequest: jest.fn(() => {
        const { lines: _lines, ...locked } = row;
        return locked;
      }),
      findWithLines: jest.fn(() => row),
      advance: jest.fn((_tx: unknown, _locked: unknown, update: Partial<typeof row>) => {
        row = { ...row, ...update };
        return true;
      }),
      insertHistory: jest.fn(persisted.insertHistory.bind(persisted)),
      mirrorLineHash: persisted.mirrorLineHash.bind(persisted),
    };
    const events = {
      enqueue: jest.fn<void, Parameters<EventPublisher['enqueue']>>((_tx, event) => {
        committedEvents.push(event);
      }),
    };
    const subscription = { start: jest.fn(), stop: jest.fn() };
    const build = jest.fn((_handler: EventHandler) => subscription);
    const mirror = (raw: string): ReturnMirrorConsumer =>
      new ReturnMirrorConsumer(
        returnMirrorConsumerFactory({ ...enabled, RASTA_PROVINCE_PROFILE: raw }, build),
        prisma as never,
        repository as never,
        events as never,
        STRICT,
        silent(),
        goods,
      );

    return {
      get history() {
        return history;
      },
      historyResult,
      goods,
      mirror,
      repository,
      prisma,
      tx,
      processedEvent,
      marked,
      events,
      committedEvents,
      subscription,
      build,
      get row() {
        return row;
      },
    };
  }

  it.each([
    [1, 'RETURN_SHIPMENT_RECEIVED', 'receivedAt', PAYLOADS.RETURN_SHIPMENT_DISPATCHED.dispatchedAt],
    [2, 'RETURN_SHIPMENT_INSPECTED', 'inspectedAt', PAYLOADS.RETURN_SHIPMENT_RECEIVED.receivedAt],
    [3, 'RETURN_SHIPMENT_RESOLVED', 'resolvedAt', PAYLOADS.RETURN_SHIPMENT_INSPECTED.inspectedAt],
  ] as const)(
    'rejects a backwards inventory timestamp after step %i and accepts an equal instant once',
    async (index, name, field, previous) => {
      const f = fixture();
      const consumer = f.mirror(profile(...required));
      for (const prior of backlog.slice(0, index)) await consumer.handle(prior);
      const early = envelope(name, { [field]: new Date(Date.parse(previous) - 1).toISOString() });
      await expect(consumer.handle(early)).rejects.toMatchObject({
        reason: DLQ_REASONS.BUSINESS_RULE_VIOLATION,
      });
      expect(f.marked.has(early.eventId)).toBe(false);
      const writes = [
        f.repository.advance,
        f.repository.insertHistory,
        f.processedEvent.create,
        f.events.enqueue,
      ];
      for (const write of writes) expect(write).toHaveBeenCalledTimes(index);
      const corrected = envelope(name, { [field]: previous });
      await expect(consumer.handle(corrected)).resolves.toBeUndefined();
      await expect(f.mirror(profile(...required)).handle(corrected)).resolves.toBe('SKIPPED');
      for (const write of writes) expect(write).toHaveBeenCalledTimes(index + 1);
    },
  );

  const ownLine = {
    ...request().lines[0]!,
    id: 'RLN_1',
    organizationId: BUYER,
    returnRequestId: REQUEST,
  };

  describe('missing receipt recovery', () => {
    const inspection = envelope('RETURN_SHIPMENT_INSPECTED', {
      trackingEventId: 'RTK_01JBQ0000000000000000000AC',
    });
    const received = PAYLOADS.RETURN_SHIPMENT_RECEIVED;
    function original(changes: Record<string, unknown> = {}) {
      return {
        dispatchedAt: PAYLOADS.RETURN_SHIPMENT_DISPATCHED.dispatchedAt,
        event: envelope(
          'RETURN_SHIPMENT_RECEIVED',
          {
            trackingEventId: 'RTK_01JBQ0000000000000000000AD',
            ...changes,
          },
          {
            eventId: ULID,
            occurredAt: received.receivedAt,
            correlationId: 'original-receipt',
            actor: { type: 'USER', id: received.receivedBy },
            streamKey: SHIPMENT,
            streamSeq: 2,
          },
        ),
      };
    }

    async function inTransit() {
      const f = fixture();
      const consumer = f.mirror(profile(...required));
      await consumer.handle(backlog[0]!);
      f.goods.receiptEvidence.mockResolvedValue(original());
      return { f, consumer };
    }

    function repair(
      consumer: ReturnMirrorConsumer,
      overrides: Partial<RequestContext> = {},
      id = REQUEST,
    ) {
      return runWithContext(
        {
          requestId: 'repair',
          correlationId: 'repair',
          startedAt: 0,
          authType: 'SERVICE',
          callerService: 'inventory-service',
          organizationId: SUPPLIER,
          organizationIds: [overrides.organizationId ?? SUPPLIER],
          roles: [],
          ...overrides,
        },
        () => consumer.reconcileReceipt(id),
      );
    }

    const reservationId = 'RDR_' + ULID;
    const dispatchId = '01JBQ0000000000000000000AE';
    function reserved() {
      const f = fixture();
      Object.assign(f.row, {
        inTransitAt: null,
        dispatchReservationId: reservationId,
        dispatchReservedBy: 'inventory-service',
        dispatchReservedAt: new Date('2026-10-16T09:00:00.000Z'),
        dispatchReservedCorrelationId: 'original-reservation',
      });
      const dispatch = {
        reservationId,
        event: envelope(
          'RETURN_SHIPMENT_DISPATCHED',
          { dispatchedBy: 'USR-SENDER' },
          {
            eventId: dispatchId,
            actor: { type: 'USER', id: 'USR-SENDER' },
            correlationId: 'original-dispatch',
            streamKey: SHIPMENT,
            streamSeq: 1,
          },
        ),
      };
      const pair = { ...original(), dispatch };
      f.goods.receiptEvidence.mockResolvedValue(pair);
      return { f, consumer: f.mirror(profile(...required)), pair };
    }

    function stillReserved(f: ReturnType<typeof fixture>): void {
      expect(f.row).toMatchObject({
        status: 'AUTHORIZED',
        version: 2,
        returnShipmentId: null,
        inTransitAt: null,
        receivedAt: null,
      });
      expect(f.history.size).toBe(0);
      expect(f.marked.size).toBe(0);
      expect(f.committedEvents).toEqual([]);
    }

    it.each(['repair', 'receipt', 'inspection'] as const)(
      'recovers a reserved dispatch before receipt via %s once, with no refund on replay',
      async (via) => {
        const { f, consumer, pair } = reserved();
        if (via === 'repair') await repair(consumer);
        else await consumer.handle(via === 'inspection' ? inspection : pair.event);
        await repair(consumer);
        await expect(consumer.handle(pair.dispatch.event)).resolves.toBe('SKIPPED');
        await expect(consumer.handle(pair.event)).resolves.toBe('SKIPPED');
        expect(f.goods.receiptEvidence).toHaveBeenCalledTimes(1);
        expect(f.goods.receiptEvidence).toHaveBeenCalledWith(SUPPLIER, REQUEST, true);
        expect(f.row).toMatchObject({
          status: via === 'inspection' ? 'INSPECTED' : 'RECEIVED',
          version: via === 'inspection' ? 5 : 4,
          returnShipmentId: SHIPMENT,
          inTransitAt: new Date(pair.dispatchedAt),
          receivedAt: new Date(received.receivedAt),
        });
        expect(f.historyResult.mock.calls[0]![0]).toMatchObject({
          fromStatus: 'AUTHORIZED',
          toStatus: 'IN_TRANSIT',
          actorId: 'USR-SENDER',
          correlationId: 'original-dispatch',
          organizationId: BUYER,
          version: 3,
        });
        expect(f.historyResult.mock.calls[1]![0]).toMatchObject({
          fromStatus: 'IN_TRANSIT',
          toStatus: 'RECEIVED',
          actorId: received.receivedBy,
          correlationId: 'original-receipt',
          organizationId: BUYER,
          version: 4,
        });
        expect(f.marked.get(dispatchId)).toBe(RETURN_MIRROR_CONSUMER);
        expect(f.marked.get(ULID)).toBe(RETURN_MIRROR_CONSUMER);
        expect(f.committedEvents.map((event) => [event.eventName, event.causationId])).toEqual([
          ['RETURN_IN_TRANSIT', dispatchId],
          ['RETURN_RECEIVED', ULID],
          ...(via === 'inspection' ? [['RETURN_INSPECTED', inspection.eventId]] : []),
        ]);
      },
    );

    it.each([
      ['missing dispatch', original()],
      ['missing originals', null],
      ['foreign receipt', original({ buyerOrganizationId: SUPPLIER })],
      [
        'wrong product',
        original({ lines: [{ ...line, productId: 'PRD_2', receivedQuantity: 1 }] }),
      ],
      [
        'different expected count',
        original({ lines: [{ ...line, expectedQuantity: 1, receivedQuantity: 1 }] }),
      ],
    ] as const)('leaves no committed dispatch for %s', async (reason, source) => {
      const { f, consumer, pair } = reserved();
      f.goods.receiptEvidence.mockResolvedValueOnce(
        !source || reason === 'missing dispatch' ? source : { ...source, dispatch: pair.dispatch },
      );
      await expect(repair(consumer)).rejects.toBeInstanceOf(RastaError);
      stillReserved(f);
      if (reason === 'different expected count')
        expect(f.repository.advance).toHaveBeenCalledTimes(1);
      await repair(consumer);
      expect(f.row.status).toBe('RECEIVED');
    });

    it.each([
      { buyerOrganizationId: SUPPLIER },
      { organizationId: BUYER },
      { lines: [{ ...line, productId: 'PRD_2' }] },
      { lines: [{ ...line, expectedQuantity: 3 }] },
    ])('refuses another tenant or inconsistent dispatch lines %#', async (changes) => {
      const { f, consumer, pair } = reserved();
      f.goods.receiptEvidence.mockResolvedValueOnce({
        ...pair,
        dispatch: { reservationId, event: envelope('RETURN_SHIPMENT_DISPATCHED', changes) },
      });
      await expect(repair(consumer)).rejects.toBeInstanceOf(RastaError);
      stillReserved(f);
    });

    it('does not request original deliveries for an unreserved authorization', async () => {
      const { f, consumer } = reserved();
      Object.assign(f.row, {
        dispatchReservationId: null,
        dispatchReservedBy: null,
        dispatchReservedAt: null,
        dispatchReservedCorrelationId: null,
      });
      await expect(repair(consumer)).rejects.toBeInstanceOf(RastaError);
      expect(f.goods.receiptEvidence).not.toHaveBeenCalled();
      stillReserved(f);
    });

    it('rejects original deliveries belonging to a different reservation', async () => {
      const { f, consumer, pair } = reserved();
      f.goods.receiptEvidence.mockResolvedValueOnce({
        ...pair,
        dispatch: { ...pair.dispatch, reservationId: 'RDR_' + dispatchId },
      });
      await expect(repair(consumer)).rejects.toBeInstanceOf(RastaError);
      expect(f.repository.advance).not.toHaveBeenCalled();
      stillReserved(f);
    });

    it('rechecks the reservation after the owner lookup under the request lock', async () => {
      const { f, consumer, pair } = reserved();
      f.goods.receiptEvidence.mockImplementationOnce(async () => {
        Object.assign(f.row, { dispatchReservationId: 'RDR_' + dispatchId });
        return pair;
      });
      await expect(repair(consumer)).rejects.toBeInstanceOf(RastaError);
      stillReserved(f);
      expect(f.repository.advance).not.toHaveBeenCalled();
    });

    it('accepts a matching concurrent dispatch only with the original processed marker', async () => {
      const { f, consumer, pair } = reserved();
      f.goods.receiptEvidence.mockImplementationOnce(async () => {
        await consumer.handle(pair.dispatch.event);
        return pair;
      });
      await repair(consumer);
      expect(f.committedEvents.map((event) => event.eventName)).toEqual([
        'RETURN_IN_TRANSIT',
        'RETURN_RECEIVED',
      ]);
    });

    it('leaves a concurrent dispatch alone when its original event id differs', async () => {
      const { f, consumer, pair } = reserved();
      f.goods.receiptEvidence.mockImplementationOnce(async () => {
        await consumer.handle({ ...pair.dispatch.event, eventId: '01JBQ0000000000000000000AF' });
        return pair;
      });
      await expect(repair(consumer)).rejects.toBeInstanceOf(RastaError);
      onlyDispatch(f);
      expect(f.committedEvents.map((event) => event.eventName)).toEqual(['RETURN_IN_TRANSIT']);
    });

    it('does not repeat either transition when both deliveries win the race', async () => {
      const { f, consumer, pair } = reserved();
      f.goods.receiptEvidence.mockImplementationOnce(async () => {
        await consumer.handle(pair.dispatch.event);
        await consumer.handle(pair.event);
        return pair;
      });
      await repair(consumer);
      expect(f.row).toMatchObject({ status: 'RECEIVED', version: 4 });
      expect(f.repository.advance).toHaveBeenCalledTimes(2);
      expect(f.marked.size).toBe(2);
      expect(f.committedEvents.map((event) => event.eventName)).toEqual([
        'RETURN_IN_TRANSIT',
        'RETURN_RECEIVED',
      ]);
    });

    it('does not use a different receipt delivery to trigger repair', async () => {
      const { f, consumer, pair } = reserved();
      await expect(consumer.handle({ ...pair.event, eventId: dispatchId })).rejects.toBeInstanceOf(
        UnprocessableEventError,
      );
      stillReserved(f);
    });

    function onlyDispatch(f: ReturnType<typeof fixture>): void {
      expect(f.row).toMatchObject({ status: 'IN_TRANSIT', version: 3, receivedAt: null });
      expect(f.marked.size).toBe(1);
      for (const write of [
        f.repository.advance,
        f.repository.insertHistory,
        f.processedEvent.create,
        f.events.enqueue,
      ])
        expect(write).toHaveBeenCalledTimes(1);
    }

    it('replays the original cause and short count once, even before inspection or a late delivery', async () => {
      const { f, consumer } = await inTransit();
      await repair(consumer);
      await repair(consumer);
      await expect(consumer.handle(original().event)).resolves.toBe('SKIPPED');
      expect(f.goods.receiptEvidence).toHaveBeenCalledTimes(1);
      expect(f.goods.receiptEvidence).toHaveBeenCalledWith(SUPPLIER, REQUEST);
      expect(f.row).toMatchObject({
        status: 'RECEIVED',
        version: 4,
        receivedAt: new Date(received.receivedAt),
      });
      expect(f.marked.get(ULID)).toBe(RETURN_MIRROR_CONSUMER);
      expect(f.repository.insertHistory).toHaveBeenCalledTimes(2);
      expect(f.historyResult).toHaveBeenLastCalledWith(
        expect.objectContaining({
          organizationId: BUYER,
          returnRequestId: REQUEST,
          fromStatus: 'IN_TRANSIT',
          toStatus: 'RECEIVED',
          actorId: received.receivedBy,
          correlationId: 'original-receipt',
          version: 4,
        }),
      );
      expect(f.events.enqueue).toHaveBeenCalledTimes(2);
      expect(f.events.enqueue.mock.calls[1]![1]).toMatchObject({
        eventName: 'RETURN_RECEIVED',
        organizationId: BUYER,
        aggregateId: REQUEST,
        causationId: ULID,
        payload: {
          returnVersion: 4,
          receivedAt: received.receivedAt,
          receivedLines: [{ orderLineId: line.orderLineId, receivedQuantity: 1 }],
        },
      });
    });

    it('rechecks the gap, then mirrors receipt and inspection in order, never a reimbursement', async () => {
      const { f, consumer } = await inTransit();
      await consumer.handle(inspection);
      await expect(consumer.handle(inspection)).resolves.toBe('SKIPPED');
      await expect(consumer.handle(original().event)).resolves.toBe('SKIPPED');
      await repair(consumer);
      expect(f.goods.receiptEvidence).toHaveBeenCalledTimes(1);
      expect(f.row).toMatchObject({ status: 'INSPECTED', version: 5 });
      const over = envelope('RETURN_SHIPMENT_RESOLVED', {
        dispositions: [{ orderLineId: line.orderLineId, quantity: 2, disposition: 'SCRAP' }],
      });
      await expect(consumer.handle(over)).rejects.toBeInstanceOf(UnprocessableEventError);
      expect(f.row.status).toBe('INSPECTED');
      await consumer.handle(backlog[3]!);
      await repair(consumer);
      expect(
        f.events.enqueue.mock.calls.map(([, event]) => [event.eventName, event.causationId]),
      ).toEqual([
        ['RETURN_IN_TRANSIT', backlog[0]!.eventId],
        ['RETURN_RECEIVED', ULID],
        ['RETURN_INSPECTED', inspection.eventId],
        ['RETURN_RESOLVED', backlog[3]!.eventId],
      ]);
    });

    it('leaves a concurrent matching live receipt in place without a second write', async () => {
      const { f, consumer } = await inTransit();
      f.goods.receiptEvidence.mockImplementationOnce(async () => {
        await consumer.handle(original().event);
        return original();
      });
      await consumer.handle(inspection);
      expect(f.row.status).toBe('INSPECTED');
      expect(f.events.enqueue).toHaveBeenCalledTimes(3);
      expect(f.marked.size).toBe(3);
    });

    it('refuses a concurrent receipt with the same positive count but different dispatch', async () => {
      const { f, consumer } = await inTransit();
      f.goods.receiptEvidence.mockImplementationOnce(async () => {
        await consumer.handle(original().event);
        return original({ lines: [{ ...line, expectedQuantity: 1, receivedQuantity: 1 }] });
      });
      await expect(consumer.handle(inspection)).rejects.toBeInstanceOf(UnprocessableEventError);
      expect(f.row.status).toBe('RECEIVED');
      expect(f.events.enqueue).toHaveBeenCalledTimes(2);
      expect(f.marked.has(inspection.eventId)).toBe(false);
    });

    it('rolls back both moves and the receipt marker if inspection fails, then allows a retry', async () => {
      const { f, consumer } = await inTransit();
      const advance = f.repository.advance.getMockImplementation()!;
      f.repository.advance.mockImplementationOnce(advance).mockReturnValueOnce(false);
      await expect(consumer.handle(inspection)).rejects.toThrow('changed under its own lock');
      expect(f.row).toMatchObject({ status: 'IN_TRANSIT', version: 3, receivedAt: null });
      expect(f.history.has('RECEIVED')).toBe(false);
      expect(f.marked.has(ULID)).toBe(false);
      expect(f.marked.has(inspection.eventId)).toBe(false);
      await consumer.handle(inspection);
      expect(f.row).toMatchObject({ status: 'INSPECTED', version: 5 });
      expect(f.marked.size).toBe(3);
    });

    it.each([
      { buyerOrganizationId: SUPPLIER },
      { organizationId: BUYER },
      { orderId: 'ORD_01JBQ0000000000000000000AC' },
      { returnRequestId: 'RET_01JBQ0000000000000000000AC' },
      { returnShipmentId: 'RSP_01JBQ0000000000000000000AC' },
      { destinationWarehouseId: 'WHS_01JBQ0000000000000000000AC' },
      { trackingEventId: 'RTK_01JBQ0000000000000000000AC' },
      { receivedAt: '2026-10-16T13:00:00.000Z' },
      { lines: [{ ...line, productId: 'PRD_2', receivedQuantity: 1 }] },
      { lines: [{ ...line, expectedQuantity: 1, receivedQuantity: 1 }] },
      { lines: [{ ...line, receivedQuantity: 3 }] },
    ])('refuses conflicting owner facts %# without a write', async (changes) => {
      const { f, consumer } = await inTransit();
      f.goods.receiptEvidence.mockResolvedValue(original(changes));
      await expect(consumer.handle(inspection)).rejects.toBeInstanceOf(UnprocessableEventError);
      onlyDispatch(f);
    });

    it('cannot substitute a different dispatch instant or bypass a missing dispatch commitment', async () => {
      const { f, consumer } = await inTransit();
      f.goods.receiptEvidence.mockResolvedValueOnce({
        ...original(),
        dispatchedAt: '2026-10-16T09:00:00.000Z',
      });
      await expect(repair(consumer)).rejects.toMatchObject({
        code: ERROR_CODES.BUSINESS_RULE_VIOLATION,
      });
      f.history.delete('IN_TRANSIT');
      await expect(repair(consumer)).rejects.toMatchObject({
        code: ERROR_CODES.BUSINESS_RULE_VIOLATION,
      });
      expect(f.goods.mirrorFacts).not.toHaveBeenCalled();
      onlyDispatch(f);
    });

    it('leaves missing history retryable and never constructs a receipt from an inspection', async () => {
      const { f, consumer } = await inTransit();
      f.goods.receiptEvidence.mockResolvedValue(null);
      await expect(consumer.handle(inspection)).rejects.toBeInstanceOf(ReturnStepAheadError);
      await expect(repair(consumer)).rejects.toMatchObject({
        code: ERROR_CODES.BUSINESS_RULE_VIOLATION,
      });
      f.goods.receiptEvidence.mockRejectedValue(
        RastaError.upstreamUnavailable('inventory-service'),
      );
      await expect(consumer.handle(inspection)).rejects.toMatchObject({
        code: ERROR_CODES.UPSTREAM_UNAVAILABLE,
      });
      await expect(repair(consumer)).rejects.toMatchObject({
        code: ERROR_CODES.UPSTREAM_UNAVAILABLE,
      });
      onlyDispatch(f);
    });

    it('does not use a resolution, unrelated source or processed inspection to prompt a recovery', async () => {
      const { f, consumer } = await inTransit();
      await expect(consumer.handle(backlog[3]!)).rejects.toBeInstanceOf(ReturnStepAheadError);
      await expect(consumer.handle({ ...inspection, producer: 'other' })).rejects.toBeInstanceOf(
        ReturnStepAheadError,
      );
      f.marked.set(inspection.eventId, RETURN_MIRROR_CONSUMER);
      await expect(consumer.handle(inspection)).rejects.toBeInstanceOf(ReturnStepAheadError);
      expect(f.goods.receiptEvidence).not.toHaveBeenCalled();
      expect(f.events.enqueue).toHaveBeenCalledTimes(1);
    });

    it('requires an enabled mirror, authenticated supplier and a valid request before calling inventory', async () => {
      const { f, consumer } = await inTransit();
      f.repository.findWithLines.mockClear();
      await expect(repair(f.mirror(profile('parts')))).rejects.toMatchObject({
        code: ERROR_CODES.FORBIDDEN,
      });
      await expect(repair(consumer, { authType: 'USER' })).rejects.toMatchObject({
        code: ERROR_CODES.FORBIDDEN,
      });
      await expect(repair(consumer, { callerService: 'other' })).rejects.toMatchObject({
        code: ERROR_CODES.FORBIDDEN,
      });
      await expect(repair(consumer, {}, 'bad-id')).rejects.toBeInstanceOf(RastaError);
      expect(f.repository.findWithLines).not.toHaveBeenCalled();
      for (const organizationId of [BUYER, 'ORG-OTHER'])
        await expect(repair(consumer, { organizationId })).rejects.toMatchObject({
          code: ERROR_CODES.NOT_FOUND,
        });
      expect(f.goods.receiptEvidence).not.toHaveBeenCalled();
      onlyDispatch(f);
    });
  });
  async function upgraded(index: number, extra?: typeof line) {
    const f = fixture();
    const consumer = f.mirror(profile(...required));
    const deliveries = backlog.slice(0, index);
    if (extra) {
      f.row.lines.push({
        ...ownLine,
        id: 'RLN_2',
        orderLineId: extra.orderLineId,
        productId: extra.productId,
      });
      deliveries[0] = envelope('RETURN_SHIPMENT_DISPATCHED', { lines: [line, extra] });
      deliveries[1] = envelope('RETURN_SHIPMENT_RECEIVED', {
        lines: [...receipt.lines, { ...extra, receivedQuantity: 0 }],
      });
    }
    for (const event of deliveries) await consumer.handle(event);
    const prior = index === 1 ? deliveries[0]! : deliveries[1]!;
    const status = index === 1 ? 'IN_TRANSIT' : 'RECEIVED';
    const hash = commandKeyHash('EVENT rasta.inventory.v1', SHIPMENT, prior.eventId);
    f.history.set(status, hash);
    const published = f.events.enqueue.mock.calls[index === 1 ? 0 : 1]![1];
    const retained = buildOutboxRow(
      { ...published, topic: MARKETPLACE_TOPIC, aggregateType: RETURN_REQUEST_AGGREGATE },
      { producer: SERVICE_NAME },
    );
    f.tx.outboxMessage.findFirst.mockResolvedValue(retained);
    return { f, consumer, prior, status, hash, next: backlog[index]!, retained };
  }

  it.each([1, 3])(
    'recovers legacy evidence once at backlog index %i without rewriting history',
    async (index) => {
      const { f, consumer, status, hash, next } = await upgraded(index);
      await expect(consumer.handle(next)).resolves.toBeUndefined();
      await expect(f.mirror(profile(...required)).handle(next)).resolves.toBe('SKIPPED');
      expect(f.tx.outboxMessage.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ organizationId: BUYER, aggregateId: REQUEST }),
        }),
      );
      expect(f.goods.mirrorFacts).toHaveBeenCalledWith(SUPPLIER, REQUEST);
      expect(f.goods.mirrorFacts).toHaveBeenCalledTimes(1);
      expect(f.history.get(status)).toBe(hash);
      for (const write of [
        f.events.enqueue,
        f.repository.insertHistory,
        f.repository.advance,
        f.processedEvent.create,
      ])
        expect(write).toHaveBeenCalledTimes(index + 1);
    },
  );

  it('skips an early dispatch duplicate without saving unconfirmed evidence before receipt', async () => {
    const { f, consumer, prior, next } = await upgraded(1);
    f.tx.outboxMessage.findFirst.mockResolvedValue(null);
    f.goods.mirrorFacts.mockResolvedValueOnce(null);
    await expect(consumer.handle(prior)).resolves.toBe('SKIPPED');
    expect(f.processedEvent.create).toHaveBeenCalledTimes(1);
    await expect(consumer.handle(next)).rejects.toMatchObject({
      reason: DLQ_REASONS.BUSINESS_RULE_VIOLATION,
    });
    await expect(consumer.handle(prior)).resolves.toBe('SKIPPED');
    await expect(f.mirror(profile(...required)).handle(next)).resolves.toBeUndefined();
    expect(f.events.enqueue).toHaveBeenCalledTimes(2);
  });

  it.each([1, 3])('uses an exact stale replay after outbox cleanup at index %i', async (index) => {
    const { f, consumer, prior, status, hash, next } = await upgraded(index);
    f.tx.outboxMessage.findFirst.mockResolvedValue(null);
    await consumer.handle({ ...prior, eventId: 'EVT_OTHER' });
    await expect(consumer.handle(next)).rejects.toMatchObject({
      reason: DLQ_REASONS.BUSINESS_RULE_VIOLATION,
    });
    expect(f.goods.mirrorFacts).not.toHaveBeenCalled();
    for (const event of [prior, prior])
      await expect(consumer.handle(event)).resolves.toBe('SKIPPED');
    expect(f.processedEvent.create).toHaveBeenCalledTimes(index + 1);
    expect(f.events.enqueue).toHaveBeenCalledTimes(index);
    await expect(f.mirror(profile(...required)).handle(next)).resolves.toBeUndefined();
    expect(f.history.get(status)).toBe(hash);
    expect(f.events.enqueue).toHaveBeenCalledTimes(index + 1);
  });

  it.each([1, 3])(
    'never overrides a modern commitment with owner facts at index %i',
    async (index) => {
      const { f, consumer, status, prior } = await upgraded(index);
      const step = mirrorStepOf(prior)!;
      f.history.set(status, mirrorLineEvidence(step)!);
      const changed =
        index === 1
          ? envelope('RETURN_SHIPMENT_RECEIVED', {
              lines: [{ ...line, expectedQuantity: 1, receivedQuantity: 1 }],
            })
          : envelope('RETURN_SHIPMENT_RESOLVED', { dispositions: [] });
      await expect(consumer.handle(changed)).rejects.toMatchObject({
        reason: DLQ_REASONS.BUSINESS_RULE_VIOLATION,
      });
      expect(f.goods.mirrorFacts).not.toHaveBeenCalled();
      expect(f.events.enqueue).toHaveBeenCalledTimes(index);
    },
  );

  const receipt = PAYLOADS.RETURN_SHIPMENT_RECEIVED;
  const resolution = PAYLOADS.RETURN_SHIPMENT_RESOLVED;
  it.each([
    ['buyer', { tenantId: SUPPLIER }],
    ['causation', { causationId: 'EVT_OTHER' }],
    ['missing receipt', { payload: null }],
  ] as const)(
    'rejects inconsistent retained %s even with replay evidence',
    async (_reason, change) => {
      const { f, consumer, prior, next, retained } = await upgraded(3);
      await expect(consumer.handle(prior)).resolves.toBe('SKIPPED');
      f.tx.outboxMessage.findFirst.mockResolvedValueOnce({
        ...retained,
        payload: { ...eventEnvelopeSchema.parse(retained.payload), ...change },
      });
      await expect(consumer.handle(next)).rejects.toBeInstanceOf(UnprocessableEventError);
      expect(f.marked.has(next.eventId)).toBe(false);
      expect(f.goods.mirrorFacts).toHaveBeenCalledTimes(1);
      expect(f.events.enqueue).toHaveBeenCalledTimes(3);
      await expect(consumer.handle(next)).resolves.toBeUndefined();
    },
  );

  it('refuses moving a unit to a zero-received line even if the total and owner snapshot agree', async () => {
    const extra = { ...line, orderLineId: 'OLN_2', productId: 'PRD_2' };
    const { f, consumer, next } = await upgraded(3, extra);
    const moved = {
      ...resolution,
      dispositions: [{ ...resolution.dispositions[0], orderLineId: extra.orderLineId }],
    };
    f.goods.mirrorFacts.mockResolvedValueOnce({
      receipt: {
        ...receipt,
        lines: [
          { ...line, receivedQuantity: 0 },
          { ...extra, receivedQuantity: 1 },
        ],
      },
      resolution: moved,
    });
    await expect(consumer.handle({ ...next, payload: moved })).rejects.toMatchObject({
      reason: DLQ_REASONS.SOURCE_UNCONFIRMED,
    });
    expect(f.row.status).toBe('INSPECTED');
    expect(f.marked.has(next.eventId)).toBe(false);
    f.goods.mirrorFacts.mockResolvedValueOnce({
      receipt: { ...receipt, lines: [{ ...extra, receivedQuantity: 0 }, ...receipt.lines] },
      resolution,
    });
    await expect(consumer.handle(next)).resolves.toBeUndefined();
    expect(f.events.enqueue).toHaveBeenCalledTimes(4);
  });

  it.each([
    [
      1,
      envelope('RETURN_SHIPMENT_DISPATCHED', {
        destinationWarehouseId: `WHS_${ULID.slice(0, -1)}C`,
      }),
    ],
    [3, envelope('RETURN_SHIPMENT_RECEIVED', { lines: [{ ...line, receivedQuantity: 2 }] })],
  ] as const)(
    'refuses a conflicting first replay after purge at index %i without poisoning a genuine retry',
    async (index, changed) => {
      const { f, consumer, prior, next } = await upgraded(index);
      f.tx.outboxMessage.findFirst.mockResolvedValue(null);
      await expect(consumer.handle(changed)).rejects.toMatchObject({
        reason: DLQ_REASONS.SOURCE_UNCONFIRMED,
      });
      expect(f.processedEvent.create).toHaveBeenCalledTimes(index);
      await expect(consumer.handle(prior)).resolves.toBe('SKIPPED');
      await expect(consumer.handle(changed)).rejects.toMatchObject({
        reason: DLQ_REASONS.SOURCE_UNCONFIRMED,
      });
      expect(f.processedEvent.create).toHaveBeenCalledTimes(index + 1);
      await expect(f.mirror(profile(...required)).handle(next)).resolves.toBeUndefined();
      expect(f.events.enqueue).toHaveBeenCalledTimes(index + 1);
    },
  );

  it.each(['outbox only', 'outbox and replay', 'replay after purge'])(
    'rejects a larger resolution for a partial receipt (%s), then retries once',
    async (outbox) => {
      const { f, consumer, prior, next, status, hash } = await upgraded(3);
      if (outbox === 'replay after purge') f.tx.outboxMessage.findFirst.mockResolvedValue(null);
      if (outbox !== 'outbox only') await expect(consumer.handle(prior)).resolves.toBe('SKIPPED');
      const excess = {
        ...resolution,
        dispositions: [{ ...resolution.dispositions[0], quantity: 2 }],
      };
      f.goods.mirrorFacts.mockResolvedValue({
        receipt: { ...receipt, lines: [{ ...line, receivedQuantity: 2 }] },
        resolution: excess,
      });
      const restarted = f.mirror(profile(...required));
      await expect(restarted.handle({ ...next, payload: excess })).rejects.toMatchObject({
        reason: DLQ_REASONS.SOURCE_UNCONFIRMED,
      });
      expect(f.row.status).toBe('INSPECTED');
      expect(f.history.get(status)).toBe(hash);
      expect(f.marked.has(next.eventId)).toBe(false);
      expect(f.repository.advance).toHaveBeenCalledTimes(3);
      expect(f.events.enqueue).toHaveBeenCalledTimes(3);

      f.goods.mirrorFacts.mockResolvedValue({ receipt, resolution });
      await expect(restarted.handle(next)).resolves.toBeUndefined();
      await expect(f.mirror(profile(...required)).handle(next)).resolves.toBe('SKIPPED');
      expect(f.row.status).toBe('RESOLVED');
      expect(f.marked.has(next.eventId)).toBe(true);
      expect(f.repository.advance).toHaveBeenCalledTimes(4);
      expect(f.repository.insertHistory).toHaveBeenCalledTimes(4);
      expect(f.events.enqueue).toHaveBeenCalledTimes(4);
    },
  );
  it.each<[number, string, unknown]>([
    [1, 'absent receipt', null],
    [1, 'supplier', { receipt: { ...receipt, organizationId: BUYER } }],
    [1, 'buyer', { receipt: { ...receipt, buyerOrganizationId: SUPPLIER } }],
    [1, 'quantity', { receipt: { ...receipt, lines: [{ ...line, receivedQuantity: 2 }] } }],
    [3, 'warehouse', { receipt: { ...receipt, destinationWarehouseId: 'WHS_other' }, resolution }],
    [3, 'order', { receipt: { ...receipt, orderId: 'ORD_other' }, resolution }],
    [3, 'receipt time', { receipt: { ...receipt, receivedAt: resolution.resolvedAt }, resolution }],
    [
      3,
      'product',
      { receipt: { ...receipt, lines: [{ ...receipt.lines[0], productId: 'PRD_2' }] }, resolution },
    ],
    [
      3,
      'receipt total',
      { receipt: { ...receipt, lines: [{ ...line, receivedQuantity: 2 }] }, resolution },
    ],
    [3, 'shipment', { receipt, resolution: { ...resolution, returnShipmentId: 'RSP_other' } }],
    [
      3,
      'disposition',
      {
        receipt,
        resolution: {
          ...resolution,
          dispositions: [{ ...resolution.dispositions[0], disposition: 'RESTOCK' }],
        },
      },
    ],
    [3, 'missing resolution', { receipt, resolution: null }],
  ])('refuses legacy step %i on inconsistent %s', async (index, _reason, answer) => {
    const { f, consumer, status, hash, next } = await upgraded(index);
    f.goods.mirrorFacts.mockResolvedValue(answer);
    await expect(consumer.handle(next)).rejects.toBeInstanceOf(UnprocessableEventError);
    expect(f.history.get(status)).toBe(hash);
    expect(f.marked.has(next.eventId)).toBe(false);
    expect(f.repository.advance).toHaveBeenCalledTimes(index);
    expect(f.events.enqueue).toHaveBeenCalledTimes(index);
  });

  it('leaves inventory failure retryable with no second effect', async () => {
    const { f, consumer, next } = await upgraded(1);
    f.goods.mirrorFacts.mockRejectedValueOnce(new Error('offline'));
    await expect(consumer.handle(next)).rejects.not.toBeInstanceOf(UnprocessableEventError);
    expect(f.marked.has(next.eventId)).toBe(false);
    await expect(consumer.handle(next)).resolves.toBeUndefined();
    expect(f.events.enqueue).toHaveBeenCalledTimes(2);
  });

  const foreignLine = { ...ownLine, organizationId: 'ORG-OTHER', returnRequestId: 'RET_OTHER' };
  const crossed = {
    id: foreignLine.returnRequestId,
    organizationId: foreignLine.organizationId,
    lines: [foreignLine],
  };

  it.each<[string, (data: ReturnStatusHistory) => ReturnStatusHistory]>([
    ['id', (data) => ({ ...data, id: 'RSH_OTHER' })],
    ['tenant', (data) => ({ ...data, organizationId: SUPPLIER })],
    ['request', (data) => ({ ...data, returnRequestId: 'RET_OTHER' })],
    ['from status', (data) => ({ ...data, fromStatus: null })],
    ['to status', (data) => ({ ...data, toStatus: 'RECEIVED' })],
    ['version', (data) => ({ ...data, version: data.version + 1 })],
    ['actor', (data) => ({ ...data, actorId: 'USR-OTHER' })],
    ['correlation', (data) => ({ ...data, correlationId: 'COR-OTHER' })],
    ['evidence hash', (data) => ({ ...data, commandKeyHash: '0'.repeat(64) })],
    ['timestamp', (data) => ({ ...data, occurredAt: new Date(data.occurredAt.getTime() + 1) })],
    ['mutated input', (data) => Object.assign(data, { organizationId: SUPPLIER })],
    [
      'mutated input timestamp',
      (data) => {
        data.occurredAt.setTime(data.occurredAt.getTime() + 1);
        return data;
      },
    ],
  ])(
    'rolls back a substituted history %s and accepts valid retry once',
    async (_field, replace) => {
      const f = fixture();
      const consumer = f.mirror(profile(...required));
      const [source, dispatch] = step('RETURN_SHIPMENT_DISPATCHED');
      const before = f.row;
      f.historyResult.mockImplementationOnce(replace);

      await expect(consumer.handle(source)).rejects.toMatchObject({
        code: ERROR_CODES.INTERNAL_ERROR,
        message: 'Return status history could not be verified',
      });
      expect(f.repository.advance).toHaveBeenCalledTimes(1);
      expect(f.row).toEqual(before);
      expect(f.history.size).toBe(0);
      expect(f.processedEvent.create).not.toHaveBeenCalled();
      expect(f.events.enqueue).not.toHaveBeenCalled();

      await expect(consumer.handle(source)).resolves.toBeUndefined();
      await expect(consumer.handle(source)).resolves.toBe('SKIPPED');
      expect(f.row).toMatchObject({
        organizationId: BUYER,
        id: REQUEST,
        status: 'IN_TRANSIT',
        version: 3,
      });
      expect(f.history).toEqual(new Map([['IN_TRANSIT', mirrorLineEvidence(dispatch)]]));
      expect(f.processedEvent.create).toHaveBeenCalledTimes(1);
      expect(f.events.enqueue).toHaveBeenCalledTimes(1);
      expect(f.events.enqueue).toHaveBeenCalledWith(
        f.tx,
        expect.objectContaining({
          organizationId: BUYER,
          aggregateId: REQUEST,
          causationId: source.eventId,
          eventName: 'RETURN_IN_TRANSIT',
        }),
      );
    },
  );

  it.each<[string, number, Record<string, unknown>]>([
    ['initial request', 1, crossed],
    ['initial empty lines', 1, { lines: [] }],
    ['initial duplicate line', 1, { lines: [ownLine, ownLine] }],
    ['initial line buyer', 1, { lines: [{ ...ownLine, organizationId: 'ORG-OTHER' }] }],
    ['initial line request', 1, { lines: [{ ...ownLine, returnRequestId: 'RET_OTHER' }] }],
    ['initial version', 1, { version: 3 }],
    ['persisted request', 2, crossed],
    ['shipment', 2, { returnShipmentId: 'RSP_OTHER' }],
    ['version', 2, { version: 4 }],
    ['status', 2, { status: 'AUTHORIZED' }],
    ['dispatch instant', 2, { inTransitAt: new Date(0) }],
    ['line quantity', 2, { lines: [{ ...ownLine, quantity: 1 }] }],
    ['line ownership', 2, { lines: [foreignLine] }],
    ['reservation', 2, { dispatchReservationId: 'OTHER' }],
  ])('rejects a substituted %s and accepts genuine redelivery once', async (_name, read, patch) => {
    const f = fixture();
    const consumer = f.mirror(profile(...required));
    const source = envelope('RETURN_SHIPMENT_DISPATCHED');
    const before = f.row;
    if (read === 2) f.repository.findWithLines.mockImplementationOnce(() => f.row);
    f.repository.findWithLines.mockImplementationOnce(() => ({ ...f.row, ...patch }));
    await expect(consumer.handle(source)).rejects.toThrow(
      'Return mirror transition could not be verified',
    );
    expect(f.repository.advance).toHaveBeenCalledTimes(read - 1);
    expect(f.row).toEqual(before);
    expect(f.processedEvent.create).not.toHaveBeenCalled();
    expect(f.events.enqueue).not.toHaveBeenCalled();
    await expect(consumer.handle(source)).resolves.toBeUndefined();
    await expect(consumer.handle(source)).resolves.toBe('SKIPPED');
    expect(f.repository.lockRequest).toHaveBeenCalledWith(f.tx, REQUEST, BUYER);
    expect(f.repository.findWithLines).toHaveBeenCalledWith(REQUEST, f.tx, BUYER);
    expect(f.processedEvent.create).toHaveBeenCalledTimes(1);
    expect(f.events.enqueue).toHaveBeenCalledTimes(1);
    expect(f.events.enqueue).toHaveBeenCalledWith(
      f.tx,
      expect.objectContaining({
        organizationId: BUYER,
        aggregateId: REQUEST,
        eventName: 'RETURN_IN_TRANSIT',
        payload: expect.objectContaining({
          returnRequestId: REQUEST,
          returnShipmentId: SHIPMENT,
          returnVersion: 3,
        }),
      }),
    );
  });

  it.each<[number, Record<string, unknown>]>([
    [1, { receivedAt: new Date(0) }],
    [2, { inspectionReportDocumentId: 'DOC_OTHER' }],
    [3, { resolvedAt: new Date(0) }],
  ])('verifies the persisted fields after %i prior steps', async (index, patch) => {
    const f = fixture();
    const consumer = f.mirror(profile(...required));
    for (const prior of backlog.slice(0, index)) await consumer.handle(prior);
    const source = backlog[index]!;
    f.repository.findWithLines
      .mockImplementationOnce(() => f.row)
      .mockImplementationOnce(() => ({ ...f.row, ...patch }));
    await expect(consumer.handle(source)).rejects.toThrow(
      'Return mirror transition could not be verified',
    );
    expect(f.marked.has(source.eventId)).toBe(false);
    expect(f.events.enqueue).toHaveBeenCalledTimes(index);
    await expect(consumer.handle(source)).resolves.toBeUndefined();
    await expect(consumer.handle(source)).resolves.toBe('SKIPPED');
    expect(f.events.enqueue).toHaveBeenCalledTimes(index + 1);
  });

  it.each([0, 1, 3])(
    'accounts for exactly %i units received out of five across restarts and redelivery',
    async (receivedQuantity) => {
      const f = fixture(5);
      const consumer = f.mirror(profile(...required));
      const shipped = { ...line, expectedQuantity: 5 };
      await consumer.handle(envelope('RETURN_SHIPMENT_DISPATCHED', { lines: [shipped] }));

      const rejectTwice = async (event: EventEnvelope, applied: number): Promise<void> => {
        const restarted = f.mirror(profile(...required));
        for (const attempt of [event, event]) {
          await expect(restarted.handle(attempt)).rejects.toMatchObject({
            reason: DLQ_REASONS.BUSINESS_RULE_VIOLATION,
          });
        }
        expect(f.marked.has(event.eventId)).toBe(false);
        expect(f.repository.advance).toHaveBeenCalledTimes(applied);
        expect(f.repository.insertHistory).toHaveBeenCalledTimes(applied);
        expect(f.processedEvent.create).toHaveBeenCalledTimes(applied);
        expect(f.events.enqueue).toHaveBeenCalledTimes(applied);
      };

      await rejectTwice(
        envelope('RETURN_SHIPMENT_RECEIVED', {
          lines: [{ ...shipped, expectedQuantity: 4, receivedQuantity }],
        }),
        1,
      );
      await consumer.handle(
        envelope('RETURN_SHIPMENT_RECEIVED', { lines: [{ ...shipped, receivedQuantity }] }),
      );
      await consumer.handle(envelope('RETURN_SHIPMENT_INSPECTED'));
      const restock = { orderLineId: line.orderLineId, disposition: 'RESTOCK', quantity: 1 };
      const resolve = (dispositions: (typeof restock)[]): EventEnvelope =>
        envelope('RETURN_SHIPMENT_RESOLVED', { dispositions });
      await rejectTwice(resolve([{ ...restock, quantity: 5 }]), 3);
      if (receivedQuantity > 0) await rejectTwice(resolve([]), 3);
      if (receivedQuantity === 3) {
        await rejectTwice(resolve([restock, { ...restock, disposition: 'SCRAP', quantity: 3 }]), 3);
      }
      expect(f.row.status).toBe('INSPECTED');
      const outcomes = receivedQuantity === 0 ? [] : [restock];
      if (receivedQuantity > 1)
        outcomes.push({ ...restock, disposition: 'SCRAP', quantity: receivedQuantity - 1 });
      const corrected = resolve(outcomes);
      await expect(consumer.handle(corrected)).resolves.toBeUndefined();
      await expect(consumer.handle(corrected)).resolves.toBe('SKIPPED');
      expect(f.row.status).toBe('RESOLVED');
      for (const [toStatus, version] of [
        ['IN_TRANSIT', 3],
        ['RECEIVED', 4],
      ] as const) {
        expect(f.tx.returnStatusHistory.findFirst).toHaveBeenCalledWith({
          where: { organizationId: BUYER, returnRequestId: REQUEST, toStatus, version },
          select: { commandKeyHash: true },
        });
      }
      expect(f.events.enqueue).toHaveBeenCalledTimes(4);
      expect(f.processedEvent.create).toHaveBeenCalledTimes(4);
    },
  );

  async function replayBacklog(provinceId: string): Promise<void> {
    const f = fixture();
    const { mirror, repository, prisma, tx, processedEvent, marked, events, subscription, build } =
      f;
    const disabled = mirror(selection(provinceId, 'parts', 'inventory'));
    await disabled.start();
    for (const event of backlog) await disabled.handle(event);
    await disabled.stop();
    expect(prisma.transaction).not.toHaveBeenCalled();
    expect(build).not.toHaveBeenCalled();

    const active = mirror(selection(provinceId, ...required, 'procurement', 'rfq'));
    await active.start();
    expect(subscription.start).toHaveBeenCalledTimes(1);
    const [handle] = build.mock.calls[0]!;
    const delivery = { topic: RETURN_MIRROR_CONSUMED_TOPICS[0], partition: 0 };
    for (const forged of [
      envelope('RETURN_SHIPMENT_DISPATCHED', { buyerOrganizationId: 'ORG-OTHER' }),
      envelope(
        'RETURN_SHIPMENT_DISPATCHED',
        { organizationId: 'ORG-OTHER' },
        { tenantId: 'ORG-OTHER' },
      ),
    ]) {
      await expect(handle(forged, delivery)).rejects.toMatchObject({
        reason: DLQ_REASONS.SOURCE_UNCONFIRMED,
      });
    }
    await expect(handle(envelope('RETURN_SHIPMENT_RECEIVED'), delivery)).rejects.toThrow(
      ReturnStepAheadError,
    );
    expect(repository.advance).not.toHaveBeenCalled();
    expect(marked.size).toBe(0);

    for (const event of backlog) {
      await expect(handle(event, delivery)).resolves.toBeUndefined();
      expect(processedEvent.create).toHaveBeenCalledWith({
        data: { eventId: event.eventId, consumerName: RETURN_MIRROR_CONSUMER },
      });
      expect(events.enqueue).toHaveBeenCalledWith(
        tx,
        expect.objectContaining({
          organizationId: BUYER,
          causationId: event.eventId,
        }),
      );
      await expect(handle(event, delivery)).resolves.toBe('SKIPPED');
    }
    for (const event of backlog) {
      await expect(handle({ ...event, eventId: event.eventId + '_STALE' }, delivery)).resolves.toBe(
        'SKIPPED',
      );
    }
    expect(f.row).toMatchObject({ status: 'RESOLVED', version: 6, organizationId: BUYER });
    expect(repository.advance).toHaveBeenCalledTimes(backlog.length);
    expect(repository.insertHistory).toHaveBeenCalledTimes(backlog.length);
    expect(events.enqueue).toHaveBeenCalledTimes(backlog.length);
    expect(processedEvent.create).toHaveBeenCalledTimes(backlog.length);
    await active.stop();
    expect(subscription.stop).toHaveBeenCalledTimes(1);
  }

  it.each(['test', 'یزد', 'ir.yazd', 'ir.یزد', 'region:01', 'ir+01'])(
    'resumes the backlog for %s after re-enablement, applying only the buyer’s ordered steps once',
    replayBacklog,
  );
});
