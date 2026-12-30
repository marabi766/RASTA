import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import {
  DLQ_REASONS,
  ERROR_CODES,
  EVENT_HEADERS,
  RETURN_REQUEST_AGGREGATE,
  ULID_REGEX,
  eventEnvelopeSchema,
  legacyParse,
  returnInTransitPayloadSchema,
  returnReceivedPayloadSchema,
  type EventEnvelope,
  type ReturnReceivedPayload,
  type ReturnShipmentReceivedPayload,
} from '@rasta/contracts';
import {
  RastaError,
  UnprocessableEventError,
  getOrganizationId,
  type EventConsumer,
  type EventHandler,
  type HandlerOutcome,
  type OutboxStopOptions,
} from '@rasta/nest-common';
import type { Logger } from '@rasta/logging';
import { brokerConnectionIsAuthenticated, SERVICE_NAME, type MarketplaceEnv } from '../config/env';
import { returnShipmentsSelected } from '../config/return-shipments';
import { MARKETPLACE_EVENTS } from '../events/events';
import { ID_PREFIX, newId, type EventPublisher } from '../events/publisher';
import { returnMirrorEventsTotal, returnTransitionsTotal } from '../observability/metrics';
import type { PrismaService, ExtendedPrismaClient } from '../prisma/prisma.service';
import { isUniqueViolation, violatedConstraint } from '../shared/prisma-errors';
import {
  assertDispatchSourceCaller,
  DISPATCH_SOURCE_CALLER,
  hasConsistentReservation,
} from './dispatch-source';
import {
  assertLinesOfRequest,
  assertMirrorSource,
  decideMirror,
  LineEvidenceMismatch,
  MIRRORED_EVENT_VERSION,
  ownerLineEvidence,
  type MirrorDecision,
  mirrorLineEvidence,
  mirrorStepOf,
  type MirrorRules,
  type MirrorStep,
} from './return-mirror';
import type { ReceiptEvidence, ReturnGoodsClient } from './return-goods';
import type { ReturnRepository, LockedReturnRow, ReturnRequestRow } from './return.repository';
import { commandKeyHash, facts, hasBoundLines } from './return.service';
import { canMoveReturn, PHYSICAL_RETURN_STATUSES, versionAfter } from './state-machine';

function unverifiedMirror(): RastaError {
  return new RastaError(
    ERROR_CODES.INTERNAL_ERROR,
    'Return mirror transition could not be verified',
  );
}

/** The consumer group, and this consumer's key in `processed_event`. */
export const RETURN_MIRROR_CONSUMER = 'marketplace-service.return-mirror';

/** The one topic it reads. Its producer is checked by `EventConsumer` (ADR-061 § 2). */
export const RETURN_MIRROR_CONSUMED_TOPICS = ['rasta.inventory.v1'] as const;

/** Where a refused event goes: this service's own dead-letter topic (`TOPIC_CONSUMERS`). */
export const MARKETPLACE_DEAD_LETTER_TOPIC = 'rasta.marketplace.v1.dlq';

/** Built by the module; `null` while the consumer is disabled. Same shape as supplier-service's. */
type Subscription = Pick<EventConsumer, 'start' | 'stop'>;
export type EventConsumerFactory = (handler: EventHandler) => Subscription;

/** Logged at startup while the consumer is off — which is the default. */
export const RETURN_MIRROR_DISABLED =
  'Return mirror not started: requires MARKETPLACE_RETURN_MIRROR_CONSUMER_ENABLED and a valid ' +
  'RASTA_PROVINCE_PROFILE selecting return-shipments. ' +
  'It moves a buyer’s return request on an inventory-service event in the supplier’s name; ' +
  'enabling it is a deployment decision, allowed only over this service’s own SASL credential and ' +
  'TLS to a broker that enforces per-topic ACLs (ADR-061 § 3, RUN-006).';

/** Snapshot permission before joining the group. Disabled deployments leave offsets untouched. */
export function returnMirrorConsumerFactory(
  env: Pick<
    MarketplaceEnv,
    'MARKETPLACE_RETURN_MIRROR_CONSUMER_ENABLED' | 'RASTA_PROVINCE_PROFILE'
  > &
    Parameters<typeof brokerConnectionIsAuthenticated>[0],
  build: EventConsumerFactory,
): EventConsumerFactory | null {
  if (!env.MARKETPLACE_RETURN_MIRROR_CONSUMER_ENABLED || !brokerConnectionIsAuthenticated(env)) {
    return null;
  }
  return returnShipmentsSelected(env.RASTA_PROVINCE_PROFILE) ? build : null;
}

/** Thrown for a step that arrived before the one it follows: retried, never applied early. */
export class ReturnStepAheadError extends Error {
  override readonly name = 'ReturnStepAheadError';
}

class MissingReceiptError extends ReturnStepAheadError {
  constructor(
    message: string,
    readonly reservationId: string | null,
  ) {
    super(message);
  }
}

function pendingReservation(row: ReturnRequestRow): string | null {
  return row.status === 'AUTHORIZED' &&
    row.returnShipmentId === null &&
    row.inTransitAt === null &&
    row.receivedAt === null &&
    hasConsistentReservation(row)
    ? row.dispatchReservationId
    : null;
}

const requestPrefix = `${ID_PREFIX.returnRequest}_`;
const receiptRequestId = z
  .string()
  .refine((id) => id.startsWith(requestPrefix) && ULID_REGEX.test(id.slice(requestPrefix.length)));

function unconfirmedReceipt(): UnprocessableEventError {
  return new UnprocessableEventError(
    DLQ_REASONS.SOURCE_UNCONFIRMED,
    'Inventory receipt does not confirm the return shipment',
  );
}

/** Match the authenticated response to the original lookup before using its buyer to lock a row. */
function receiptStep(
  evidence: ReceiptEvidence,
  expected: Pick<
    MirrorStep['payload'],
    'organizationId' | 'buyerOrganizationId' | 'returnRequestId' | 'orderId' | 'returnShipmentId'
  >,
): Extract<MirrorStep, { to: 'RECEIVED' }> {
  const step = mirrorStepOf(evidence.event);
  if (
    step?.to !== 'RECEIVED' ||
    step.payload.organizationId !== expected.organizationId ||
    step.payload.buyerOrganizationId !== expected.buyerOrganizationId ||
    step.payload.returnRequestId !== expected.returnRequestId ||
    step.payload.orderId !== expected.orderId ||
    step.payload.returnShipmentId !== expected.returnShipmentId
  )
    throw unconfirmedReceipt();
  return step;
}

const LEGACY_PROOF = RETURN_MIRROR_CONSUMER + '.legacy';
const REPLAY_PREFIX = LEGACY_PROOF + '.lines.';
const EVENT_ROUTE = 'EVENT rasta.inventory.v1';
type PriorStatus = 'IN_TRANSIT' | 'RECEIVED';

interface LegacyProof {
  replay: string | null;
  retained: boolean;
  receivedLines: ReturnReceivedPayload['receivedLines'] | null;
}

function receivedLines(
  receipt: ReturnShipmentReceivedPayload,
): ReturnReceivedPayload['receivedLines'] {
  return receipt.lines.map(({ orderLineId, receivedQuantity }) => ({
    orderLineId,
    receivedQuantity,
  }));
}

function confirmsLines(
  proof: LegacyProof,
  evidence: string,
  receipt: ReturnShipmentReceivedPayload | null,
): boolean {
  return (
    (!proof.replay || proof.replay === REPLAY_PREFIX + evidence) &&
    (!proof.receivedLines ||
      (!!receipt &&
        isDeepStrictEqual(new Set(proof.receivedLines), new Set(receivedLines(receipt)))))
  );
}

function proofId(
  locked: Pick<
    LockedReturnRow,
    'organizationId' | 'supplierOrganizationId' | 'id' | 'returnShipmentId'
  >,
  status: PriorStatus,
  hash: string,
): string {
  return commandKeyHash(
    LEGACY_PROOF,
    JSON.stringify([
      locked.organizationId,
      locked.supplierOrganizationId,
      locked.id,
      locked.returnShipmentId,
      status,
    ]),
    hash,
  );
}

/** The index that keeps one shipment on one request of a buyer. */
const SHIPMENT_INDEX = 'ux_return_request_shipment';

/**
 * Mirrors the physical half of a return onto the request marketplace owns (ADR-048 § 2, § 3;
 * RUN-005 PR 3; docs/23 D-058): inventory-service's `RETURN_SHIPMENT_DISPATCHED`, `_RECEIVED`,
 * `_INSPECTED` and `_RESOLVED` move an `AUTHORIZED` request to `IN_TRANSIT`, `RECEIVED`,
 * `INSPECTED` and `RESOLVED`, and each move publishes the request's own `RETURN_*` event.
 *
 * ## Provenance and tenant, in the order they are checked
 *
 *   1. `EventConsumer` — the producer must be inventory-service, the owner of the topic the broker
 *      delivered on (ADR-061 § 2).
 *   2. `mirrorStepOf` — the version, the contract, and ADR-061 § 5: the envelope's tenant is the
 *      payload's organization (the supplier who owns the destination warehouse).
 *   3. `decideMirror`, under the request's row lock — the request exists, and its supplier is that
 *      tenant, its buyer the payload's buyer, its order the payload's order. Any mismatch is
 *      `SOURCE_UNCONFIRMED` and nothing is written: an event can never move a request of
 *      organizations it is not about. The write itself lands on the buyer's row, the request's own
 *      tenant — the same crossing the supplier's HTTP decisions make (`return.repository.ts`).
 *
 * ## No money (ADR-061 § 4)
 *
 * No step here has a financial effect: no Hold, Refund or Reversal is asked for, and `RESOLVED`
 * is not a refund (ADR-048 § 3). A settled order requires a separately approved reversal
 * (Q-76). Legacy line commitments and a lost receipt require a read from inventory.
 *
 * ## Idempotency and order (ADR-032; the contract's ordering rule)
 *
 * The request is locked first, so every delivery about it — the same event twice included —
 * serialises on that row. The request's own version says how far its shipment got (version
 * `2 + returnShipmentVersion`):
 *
 *   - the next step applies: the move, its history row, its outbox event and the
 *     `processed_event` marker commit together;
 *   - a step at or below it is a duplicate or a stale redelivery and has no effect (`SKIPPED`,
 *     an original legacy event can restore proof of its lines for the next step);
 *   - an inspection missing only its receipt can replay that original event from inventory;
 *   - any remaining gap is **not applied out of order**: it fails as retriable, the consumer
 *     retries it, and if its predecessor still has not been applied it is dead-lettered
 *     (`MAX_RETRIES_EXCEEDED`) to be replayed once that predecessor is. Nothing is parked here.
 *
 * A marker for an event whose step was not applied is a contradiction and is refused, rolled back
 * with this delivery. History is unique per request version even if a marker is lost.
 * Dispatch and receipt keys commit to line evidence; the marker and outbox retain event identity.
 */
export class ReturnMirrorConsumer {
  private consumer?: Subscription;

  constructor(
    private readonly consumerFactory: EventConsumerFactory | null,
    private readonly prisma: PrismaService,
    private readonly repository: ReturnRepository,
    private readonly events: EventPublisher,
    private readonly rules: MirrorRules,
    private readonly logger: Pick<Logger, 'info' | 'warn' | 'debug'>,
    private readonly goods?: Pick<ReturnGoodsClient, 'mirrorFacts'> &
      Partial<Pick<ReturnGoodsClient, 'receiptEvidence'>>,
  ) {}

  async start(): Promise<void> {
    if (!this.consumerFactory) {
      this.logger.warn(RETURN_MIRROR_DISABLED);
      return;
    }
    this.consumer = this.consumerFactory((envelope) => this.handle(envelope));
    await this.consumer.start();
  }

  /**
   * An `OutboxShutdown` worker: stopped in Nest's destroy phase, beside the relay, the purge and
   * the saga worker, by the shutdown's one deadline. An event still in flight is abandoned
   * uncommitted and delivered again; the request's version keeps a second step out.
   */
  stop(options?: OutboxStopOptions): Promise<void> {
    return this.consumer?.stop(options) ?? Promise.resolve();
  }

  /** Explicit supplier-scoped repair, including before inspection. Never called by a read. */
  async reconcileReceipt(id: string): Promise<void> {
    assertDispatchSourceCaller();
    const supplier = getOrganizationId();
    if (!this.consumerFactory || !this.goods?.receiptEvidence)
      throw RastaError.forbidden('Return receipt reconciliation is disabled');
    if (!receiptRequestId.safeParse(id).success)
      throw RastaError.validation([
        { path: 'id', code: 'invalid_string', message: 'A return request id is RET_<ULID>' },
      ]);
    const row = await this.repository.findWithLines(id);
    if (!row || row.id !== id || row.supplierOrganizationId !== supplier || !hasBoundLines(row))
      throw RastaError.notFound('ReturnRequest', id);
    if (
      row.returnShipmentId &&
      row.receivedAt &&
      ['RECEIVED', 'INSPECTED', 'RESOLVED'].includes(row.status)
    )
      return;
    const reservationId = pendingReservation(row);
    if (!reservationId && (row.status !== 'IN_TRANSIT' || !row.returnShipmentId || row.receivedAt))
      throw RastaError.businessRule('Receipt repair requires an in-transit or reserved return');
    const evidence = reservationId
      ? await this.goods.receiptEvidence(supplier, id, true)
      : await this.goods.receiptEvidence(supplier, id);
    if (!evidence)
      throw RastaError.businessRule('Inventory has no verifiable receipt for this return');
    try {
      const shipmentId = row.returnShipmentId ?? evidence.dispatch?.event.payload.returnShipmentId;
      if (!shipmentId) throw unconfirmedReceipt();
      const step = receiptStep(evidence, {
        organizationId: supplier,
        buyerOrganizationId: row.organizationId,
        returnRequestId: id,
        orderId: row.orderId,
        returnShipmentId: shipmentId,
      });
      await this.prisma.transaction((tx) => this.applyReceipt(tx, evidence, step, reservationId));
    } catch (error) {
      if (error instanceof UnprocessableEventError || error instanceof ReturnStepAheadError)
        throw RastaError.businessRule('Inventory receipt does not confirm this return');
      throw error;
    }
  }

  /** One event. Public so a test can drive it without a broker. */
  async handle(envelope: EventEnvelope): Promise<HandlerOutcome> {
    // Even a direct delivery must not enter a transaction while this deployment is disabled.
    if (!this.consumerFactory) return 'SKIPPED';
    let step: MirrorStep | null;
    try {
      step = mirrorStepOf(envelope);
    } catch (error) {
      this.count(envelope, 'refused');
      throw error;
    }
    if (step === null) return 'SKIPPED';

    let outcome: 'applied' | 'duplicate' | 'stale';
    try {
      outcome = await this.deliver(envelope, step);
    } catch (error) {
      if (error instanceof ReturnStepAheadError) {
        this.count(envelope, 'ahead');
        throw error;
      }
      const verdict = asVerdict(envelope, error);
      this.count(envelope, verdict instanceof UnprocessableEventError ? 'refused' : 'failed');
      throw verdict;
    }
    this.count(envelope, outcome);
    if (outcome === 'applied') return undefined;
    this.logger.debug(
      `${envelope.eventName} ${envelope.eventId} has no effect: return request already past it (${outcome})`,
    );
    return 'SKIPPED';
  }

  private async deliver(
    envelope: EventEnvelope,
    step: MirrorStep,
  ): Promise<'applied' | 'duplicate' | 'stale'> {
    try {
      return await this.prisma.transaction((tx) => this.apply(tx, envelope, step));
    } catch (error) {
      if (
        !(error instanceof MissingReceiptError) ||
        (step.to !== 'INSPECTED' && step.to !== 'RECEIVED') ||
        !this.goods?.receiptEvidence
      )
        throw error;
      // The first transaction has released its lock. Neither a slow nor a missing owner
      // response can hold it. Recheck both transitions together under the same lock.
      const { organizationId, returnRequestId } = step.payload;
      const evidence = error.reservationId
        ? await this.goods.receiptEvidence(organizationId, returnRequestId, true)
        : await this.goods.receiptEvidence(organizationId, returnRequestId);
      if (!evidence) throw error;
      const receipt = receiptStep(evidence, step.payload);
      if (step.to === 'RECEIVED') {
        if (
          envelope.eventId !== evidence.event.eventId ||
          !isDeepStrictEqual(step.payload, receipt.payload)
        )
          throw unconfirmedReceipt();
        return this.prisma.transaction((tx) =>
          this.applyReceipt(tx, evidence, receipt, error.reservationId),
        );
      }
      if (
        receipt.payload.destinationWarehouseId !== step.payload.destinationWarehouseId ||
        receipt.payload.trackingEventId === step.payload.trackingEventId ||
        evidence.event.eventId === envelope.eventId ||
        evidence.dispatch?.event.eventId === envelope.eventId ||
        evidence.dispatch?.event.payload.trackingEventId === step.payload.trackingEventId ||
        Date.parse(receipt.payload.receivedAt) > Date.parse(step.payload.inspectedAt)
      )
        throw unconfirmedReceipt();
      return this.prisma.transaction(async (tx) => {
        await this.applyReceipt(tx, evidence, receipt, error.reservationId);
        return this.apply(tx, envelope, step);
      });
    }
  }

  /** Apply both deliveries with their original actors, history, outbox causes and markers. */
  private async applyReceipt(
    tx: ExtendedPrismaClient,
    evidence: ReceiptEvidence,
    receipt: Extract<MirrorStep, { to: 'RECEIVED' }>,
    reservationId: string | null,
  ): Promise<'applied' | 'duplicate' | 'stale'> {
    if (reservationId) {
      const dispatch = evidence.dispatch;
      if (!dispatch || dispatch.reservationId !== reservationId) throw unconfirmedReceipt();
      const sent = mirrorStepOf(dispatch.event);
      if (
        sent?.to !== 'IN_TRANSIT' ||
        sent.payload.organizationId !== receipt.payload.organizationId ||
        sent.payload.buyerOrganizationId !== receipt.payload.buyerOrganizationId ||
        sent.payload.returnRequestId !== receipt.payload.returnRequestId ||
        sent.payload.orderId !== receipt.payload.orderId ||
        sent.payload.returnShipmentId !== receipt.payload.returnShipmentId ||
        sent.payload.destinationWarehouseId !== receipt.payload.destinationWarehouseId ||
        sent.payload.dispatchedAt !== evidence.dispatchedAt ||
        sent.payload.trackingEventId === receipt.payload.trackingEventId ||
        dispatch.event.eventId === evidence.event.eventId
      )
        throw unconfirmedReceipt();
      await this.apply(tx, dispatch.event, sent, { reservationId });
    }
    return this.apply(tx, evidence.event, receipt, { dispatchedAt: evidence.dispatchedAt });
  }

  private async apply(
    tx: ExtendedPrismaClient,
    envelope: EventEnvelope,
    step: MirrorStep,
    recovery?: { reservationId: string } | { dispatchedAt: string },
  ): Promise<'applied' | 'duplicate' | 'stale'> {
    const payload = step.payload;
    // The row lock serialises every delivery about this request, the same event twice included.
    const locked = await this.repository.lockRequest(
      tx,
      payload.returnRequestId,
      payload.buyerOrganizationId,
    );
    assertMirrorSource(envelope, step, locked);
    const before = await this.repository.findWithLines(locked.id, tx, locked.organizationId);
    const physical = PHYSICAL_RETURN_STATUSES.some((status) => status === locked.status);
    if (
      !before ||
      !isDeepStrictEqual(before, { ...before, ...locked }) ||
      !hasBoundLines(before) ||
      new Set(before.lines.map((line) => line.orderLineId)).size !== before.lines.length ||
      (physical && !locked.returnShipmentId) ||
      (locked.status === 'AUTHORIZED' && locked.returnShipmentId !== null) ||
      ((physical || locked.status === 'AUTHORIZED') &&
        locked.version !== versionAfter(locked.status, locked.status))
    ) {
      throw unverifiedMirror();
    }
    const request = { ...before, ...locked };
    if (
      recovery &&
      'reservationId' in recovery &&
      (step.to !== 'IN_TRANSIT' ||
        !hasConsistentReservation(before) ||
        before.dispatchReservationId !== recovery.reservationId ||
        (locked.status === 'AUTHORIZED' && !pendingReservation(before)))
    )
      throw unconfirmedReceipt();
    if (
      recovery &&
      'dispatchedAt' in recovery &&
      (step.to !== 'RECEIVED' ||
        before.inTransitAt?.getTime() !== Date.parse(recovery.dispatchedAt) ||
        (locked.status === 'IN_TRANSIT' && before.receivedAt !== null))
    )
      throw unconfirmedReceipt();
    const prior =
      locked.status === 'IN_TRANSIT' && step.to === 'RECEIVED'
        ? 'IN_TRANSIT'
        : locked.status === 'INSPECTED' && step.to === 'RESOLVED'
          ? 'RECEIVED'
          : null;
    const hash = prior && (await this.repository.mirrorLineHash(tx, locked, prior));
    let decision: MirrorDecision;
    try {
      decision = decideMirror(envelope, step, request, this.rules, hash);
    } catch (error) {
      if (
        recovery !== undefined ||
        !(error instanceof LineEvidenceMismatch) ||
        !prior ||
        !hash ||
        !this.goods
      )
        throw error;
      const proof = await this.legacyProof(tx, before, prior, hash);
      if (!proof || (!proof.retained && !proof.replay)) throw error;
      const source = await this.goods.mirrorFacts(locked.supplierOrganizationId, locked.id);
      const recovered = source && ownerLineEvidence(step, source, request, before.receivedAt);
      if (!recovered || !confirmsLines(proof, recovered, source.receipt))
        throw new UnprocessableEventError(
          DLQ_REASONS.SOURCE_UNCONFIRMED,
          `Return shipment ${payload.returnShipmentId} could not be confirmed by inventory`,
        );
      decision = decideMirror(envelope, step, request, this.rules, recovered);
    }
    const marked = await this.isMarked(tx, envelope.eventId);

    if (decision === 'STALE') {
      if (recovery && 'reservationId' in recovery) {
        if (
          !marked ||
          step.to !== 'IN_TRANSIT' ||
          before.inTransitAt?.getTime() !== Date.parse(step.payload.dispatchedAt) ||
          (await this.repository.mirrorLineHash(tx, locked, 'IN_TRANSIT')) !==
            mirrorLineEvidence(step)
        )
          throw unconfirmedReceipt();
      } else if (recovery) {
        // A live delivery won the race. Only an identical committed receipt can close the gap.
        if (
          !marked ||
          step.to !== 'RECEIVED' ||
          before.receivedAt?.getTime() !== Date.parse(step.payload.receivedAt) ||
          (await this.repository.mirrorLineHash(tx, locked, 'RECEIVED')) !==
            mirrorLineEvidence(step)
        )
          throw unconfirmedReceipt();
        // The receipt commitment omits zero counts. Its dispatch commitment binds
        // every expected line and product, even where nothing arrived.
        assertLinesOfRequest(
          envelope,
          step,
          request,
          this.rules,
          await this.repository.mirrorLineHash(tx, locked, 'IN_TRANSIT'),
        );
      } else await this.rememberReplay(tx, envelope, step, request);
      return marked ? 'duplicate' : 'stale';
    }
    if (decision === 'AHEAD') {
      const message =
        `${envelope.eventName} ${envelope.eventId} is step ${step.seq} of return shipment ` +
        `${payload.returnShipmentId}, but return request ${locked.id} is at version ` +
        `${locked.version}: its earlier step has not been applied; replay it after that one`;
      const reservationId = pendingReservation(before);
      if (
        !marked &&
        envelope.producer === DISPATCH_SOURCE_CALLER &&
        ((locked.status === 'IN_TRANSIT' && step.to === 'INSPECTED') ||
          (reservationId && (step.to === 'RECEIVED' || step.to === 'INSPECTED')))
      )
        throw new MissingReceiptError(message, reservationId);
      throw new ReturnStepAheadError(message);
    }
    if (marked) {
      throw new UnprocessableEventError(
        DLQ_REASONS.BUSINESS_RULE_VIOLATION,
        `${envelope.eventName} ${envelope.eventId} is marked processed but its step was never applied`,
      );
    }

    await this.move(tx, envelope, step, locked, before);
    await tx.processedEvent.create({
      data: { eventId: envelope.eventId, consumerName: RETURN_MIRROR_CONSUMER },
    });
    return 'applied';
  }

  /** Bind the original legacy delivery once under the request lock, without rewriting history. */
  private async rememberReplay(
    tx: ExtendedPrismaClient,
    envelope: EventEnvelope,
    step: MirrorStep,
    before: ReturnRequestRow & LockedReturnRow,
  ): Promise<void> {
    if (
      !(step.to === 'IN_TRANSIT' && before.status === 'IN_TRANSIT') &&
      !(step.to === 'RECEIVED' && (before.status === 'RECEIVED' || before.status === 'INSPECTED'))
    )
      return;
    const stored = await this.repository.mirrorLineHash(tx, before, step.to);
    if (stored !== commandKeyHash(EVENT_ROUTE, step.payload.returnShipmentId, envelope.eventId))
      return;
    const proof = await this.legacyProof(tx, before, step.to, stored);
    const evidence = mirrorLineEvidence(step);
    const receipt = step.to === 'RECEIVED' ? step.payload : null;
    const sameInstant =
      step.to === 'RECEIVED'
        ? before.receivedAt?.getTime() === Date.parse(step.payload.receivedAt)
        : before.inTransitAt?.getTime() === Date.parse(step.payload.dispatchedAt);
    const contradiction = new UnprocessableEventError(
      DLQ_REASONS.SOURCE_UNCONFIRMED,
      `Return event ${envelope.eventId} contradicts the recorded shipment`,
    );
    if (!proof || !sameInstant || !evidence || !confirmsLines(proof, evidence, receipt))
      throw contradiction;
    if (proof.replay) return;

    // A replayed event id alone cannot authenticate a quantity or a warehouse.
    const source = await this.goods?.mirrorFacts(before.supplierOrganizationId, before.id);
    // Inventory has no public receipt yet for an in-flight dispatch. Leave it unproven.
    if (!source && step.to === 'IN_TRANSIT') return;
    const dispatch = source && ownerLineEvidence(step, source, before, before.receivedAt);
    if (!dispatch || (step.to === 'IN_TRANSIT' && evidence !== dispatch)) throw contradiction;
    assertLinesOfRequest(envelope, step, before, this.rules, dispatch);
    const eventId = proofId(before, step.to, stored);
    await tx.processedEvent.create({ data: { eventId, consumerName: REPLAY_PREFIX + evidence } });
  }

  /** A mismatch alone cannot distinguish a bad modern event from an old command hash. */
  private async legacyProof(
    tx: ExtendedPrismaClient,
    locked: ReturnRequestRow,
    prior: PriorStatus,
    hash: string,
  ): Promise<LegacyProof | null> {
    if (!locked.returnShipmentId) return null;
    // The scoped event id is the leading primary key column. A legacy id-only marker
    // cannot attest to quantities after purge and requires another exact replay.
    const marker = await tx.processedEvent.findFirst({
      where: { eventId: proofId(locked, prior, hash), consumerName: { startsWith: REPLAY_PREFIX } },
      select: { consumerName: true },
    });
    const replay = marker?.consumerName ?? null;
    const eventName =
      prior === 'IN_TRANSIT'
        ? MARKETPLACE_EVENTS.RETURN_IN_TRANSIT
        : MARKETPLACE_EVENTS.RETURN_RECEIVED;
    const row = await tx.outboxMessage.findFirst({
      where: {
        organizationId: locked.organizationId,
        aggregateId: locked.id,
        eventName,
      },
      select: { headers: true, payload: true },
    });
    if (!row) return { replay, retained: false, receivedLines: null };
    const { headers } = row;
    if (!headers || typeof headers !== 'object' || Array.isArray(headers)) return null;
    const eventId = headers[EVENT_HEADERS.causationId];
    const envelope = eventEnvelopeSchema.safeParse(row.payload);
    if (!envelope.success) return null;
    const payload = envelope.data;
    if (
      typeof eventId !== 'string' ||
      hash !== commandKeyHash(EVENT_ROUTE, locked.returnShipmentId, eventId) ||
      payload.causationId !== eventId ||
      payload.producer !== SERVICE_NAME ||
      payload.eventName !== eventName ||
      payload.eventVersion !== MIRRORED_EVENT_VERSION ||
      payload.tenantId !== locked.organizationId ||
      payload.aggregateType !== RETURN_REQUEST_AGGREGATE ||
      payload.aggregateId !== locked.id
    )
      return null;
    const parsed =
      prior === 'IN_TRANSIT'
        ? legacyParse(returnInTransitPayloadSchema, payload.payload)
        : legacyParse(returnReceivedPayloadSchema, payload.payload);
    if (!parsed.success) return null;
    const saved = parsed.data;
    if (
      saved.buyerOrganizationId !== locked.organizationId ||
      saved.supplierOrganizationId !== locked.supplierOrganizationId ||
      saved.returnRequestId !== locked.id ||
      saved.orderId !== locked.orderId ||
      saved.returnShipmentId !== locked.returnShipmentId ||
      ('receivedAt' in saved
        ? Date.parse(saved.receivedAt) !== locked.receivedAt?.getTime()
        : Date.parse(saved.inTransitAt) !== locked.inTransitAt?.getTime()) ||
      !isDeepStrictEqual(new Set(saved.lines), new Set(facts(locked).lines))
    )
      return null;
    return {
      replay,
      retained: true,
      receivedLines: 'receivedLines' in saved ? saved.receivedLines : null,
    };
  }

  private async isMarked(tx: ExtendedPrismaClient, eventId: string): Promise<boolean> {
    const marker = await tx.processedEvent.findUnique({
      where: { eventId_consumerName: { eventId, consumerName: RETURN_MIRROR_CONSUMER } },
      select: { eventId: true },
    });
    return marker !== null;
  }

  private async move(
    tx: ExtendedPrismaClient,
    envelope: EventEnvelope,
    step: MirrorStep,
    locked: LockedReturnRow,
    before: ReturnRequestRow,
  ): Promise<void> {
    // The mirror's own clock orders the history (never before the step it follows); the step's
    // instant is inventory's fact and is stored as reported.
    const at = new Date(Math.max(Date.now(), locked.updatedAt.getTime()));
    const version = versionAfter(step.to, locked.status);
    if (!canMoveReturn(locked.status, step.to) || version !== locked.version + 1) {
      throw unverifiedMirror();
    }
    const change = {
      status: step.to,
      version,
      updatedAt: at,
      ...stepColumns(step),
    };
    const expected = { ...before, ...change, lines: before.lines.map((line) => ({ ...line })) };
    if (!orderedInventoryTimes(expected, step)) {
      throw new UnprocessableEventError(
        DLQ_REASONS.BUSINESS_RULE_VIOLATION,
        `Return event ${envelope.eventId} conflicts with the inventory timeline`,
      );
    }
    const moved = await this.repository.advance(tx, locked, { ...change });
    if (!moved) throw new Error(`Return request ${locked.id} changed under its own lock`);

    await this.repository.insertHistory(tx, {
      id: newId(ID_PREFIX.returnHistory),
      organizationId: locked.organizationId,
      returnRequestId: locked.id,
      fromStatus: locked.status,
      toStatus: step.to,
      version,
      actorId: actorOf(step),
      correlationId: envelope.correlationId,
      commandKeyHash:
        mirrorLineEvidence(step) ??
        commandKeyHash(EVENT_ROUTE, step.payload.returnShipmentId, envelope.eventId),
      occurredAt: at,
    });

    const row = await this.repository.findWithLines(locked.id, tx, locked.organizationId);
    if (
      !row ||
      row.returnShipmentId !== step.payload.returnShipmentId ||
      !isDeepStrictEqual(row, expected)
    ) {
      throw unverifiedMirror();
    }
    await this.publish(tx, envelope, step, row);
    returnTransitionsTotal.inc({ service: SERVICE_NAME, to: step.to });
  }

  private publish(
    tx: ExtendedPrismaClient,
    envelope: EventEnvelope,
    step: MirrorStep,
    row: ReturnRequestRow,
  ): Promise<void> {
    const common = {
      aggregateId: row.id,
      organizationId: row.organizationId,
      causationId: envelope.eventId,
    };
    const stated = {
      ...facts(row),
      returnVersion: row.version,
      returnShipmentId: step.payload.returnShipmentId,
    };
    switch (step.eventName) {
      case 'RETURN_SHIPMENT_DISPATCHED':
        return this.events.enqueue(tx, {
          ...common,
          eventName: MARKETPLACE_EVENTS.RETURN_IN_TRANSIT,
          payload: { ...stated, inTransitAt: step.payload.dispatchedAt },
        });
      case 'RETURN_SHIPMENT_RECEIVED':
        return this.events.enqueue(tx, {
          ...common,
          eventName: MARKETPLACE_EVENTS.RETURN_RECEIVED,
          payload: {
            ...stated,
            receivedLines: receivedLines(step.payload),
            receivedAt: step.payload.receivedAt,
          },
        });
      case 'RETURN_SHIPMENT_INSPECTED':
        return this.events.enqueue(tx, {
          ...common,
          eventName: MARKETPLACE_EVENTS.RETURN_INSPECTED,
          payload: {
            ...stated,
            reportDocumentId: step.payload.reportDocumentId,
            inspectedAt: step.payload.inspectedAt,
          },
        });
      case 'RETURN_SHIPMENT_RESOLVED':
        return this.events.enqueue(tx, {
          ...common,
          eventName: MARKETPLACE_EVENTS.RETURN_RESOLVED,
          payload: {
            ...stated,
            outcomes: step.payload.dispositions.map((row) => ({
              orderLineId: row.orderLineId,
              disposition: row.disposition,
              quantity: row.quantity,
            })),
            resolvedAt: step.payload.resolvedAt,
          },
        });
    }
  }

  private count(envelope: EventEnvelope, result: string): void {
    returnMirrorEventsTotal.inc({ service: SERVICE_NAME, event: envelope.eventName, result });
  }
}

/** Match inventory's shipment constraint without comparing clocks across services. */
function orderedInventoryTimes(row: ReturnRequestRow, step: MirrorStep): boolean {
  const times = [row.inTransitAt, row.receivedAt, row.inspectedAt, row.resolvedAt];
  let previous: Date | null = null;
  for (const time of times.slice(0, step.seq)) {
    if (!time || !Number.isFinite(time.getTime()) || (previous && time < previous)) return false;
    previous = time;
  }
  return true;
}

/** The request columns a step writes: the shipment once, and the step's own instant. */
function stepColumns(step: MirrorStep) {
  switch (step.eventName) {
    case 'RETURN_SHIPMENT_DISPATCHED':
      return {
        returnShipmentId: step.payload.returnShipmentId,
        inTransitAt: new Date(step.payload.dispatchedAt),
      };
    case 'RETURN_SHIPMENT_RECEIVED':
      return { receivedAt: new Date(step.payload.receivedAt) };
    case 'RETURN_SHIPMENT_INSPECTED':
      return {
        inspectedAt: new Date(step.payload.inspectedAt),
        inspectionReportDocumentId: step.payload.reportDocumentId,
      };
    case 'RETURN_SHIPMENT_RESOLVED':
      return { resolvedAt: new Date(step.payload.resolvedAt) };
  }
}

/** Who did the step, as inventory names them by user id. */
function actorOf(step: MirrorStep): string {
  switch (step.eventName) {
    case 'RETURN_SHIPMENT_DISPATCHED':
      return step.payload.dispatchedBy;
    case 'RETURN_SHIPMENT_RECEIVED':
      return step.payload.receivedBy;
    case 'RETURN_SHIPMENT_INSPECTED':
      return step.payload.inspectedBy;
    case 'RETURN_SHIPMENT_RESOLVED':
      return step.payload.resolvedBy;
  }
}

/**
 * A second request for a shipment already on another request of the same buyer is a verdict
 * about the event, not a failure to retry. Anything else — the database, a timeout — is rethrown
 * and retried by `EventConsumer`.
 */
function asVerdict(envelope: EventEnvelope, error: unknown): unknown {
  if (error instanceof UnprocessableEventError) return error;
  const constraint = violatedConstraint(error);
  if (
    isUniqueViolation(error) &&
    constraint !== undefined &&
    (constraint === SHIPMENT_INDEX ||
      constraint.includes('return_shipment_id') ||
      constraint.includes('returnShipmentId'))
  ) {
    return new UnprocessableEventError(
      DLQ_REASONS.BUSINESS_RULE_VIOLATION,
      `${envelope.eventName} ${envelope.eventId}: its return shipment is already on another return request`,
    );
  }
  return error;
}
