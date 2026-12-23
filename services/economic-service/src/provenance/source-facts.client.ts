import { InternalHttpClient } from '@rasta/nest-common';
import { z } from 'zod';
import {
  amountMinorSchema,
  digitsToBigInt,
  ID_PREFIXES,
  isoDateTime,
  MAX_AMOUNT_MINOR,
  organizationIdSchema,
  prefixedIdSchema,
  userIdSchema,
} from '@rasta/contracts';
import {
  RastaError,
  readBoundedJson,
  tryGetContext,
  upstreamExchange,
  type InternalTokenService,
} from '@rasta/nest-common';
import { SERVICE_NAME } from '../config/env';

/** Byte ceiling of the peer's answer, decoded (PR #722 r1 F1). */
const MAX_ANSWER_BYTES = 1024 * 1024;

/**
 * Asks a fact's owning service what it actually recorded (ADR-061 § 4).
 *
 * ## Why a consumer with a financial effect cannot take the event's word
 *
 * A Kafka envelope is written entirely by its publisher (`producer`, `tenantId`,
 * `actor`, the payload), and the broker does not yet authenticate publishers.
 * Anything that reaches it can publish `MAINTENANCE_APPROVED` for any
 * organization and any amount, or `USAGE_RECORDED` naming any user as the
 * actor. So before this service records an obligation or grants a reward, it
 * reads the fact from the service that owns it, and acts on that.
 *
 * ## The boundary
 *
 * REST to the owner's `/v1/internal/…` read, never its database (A-01/A-02),
 * and no import from its source tree. The response shapes are declared below,
 * on this side of the wire.
 *
 * ## Authentication (ADR-020, ADR-035)
 *
 * A fresh `SERVICE` internal token per call, minted for exactly the owning
 * service and **signed with the organization the event names**. The owner reads
 * the record inside that organization only, so an event that names the wrong
 * one finds nothing. The organization travels in the signature, never in a
 * header, because a header is exactly the kind of claim this exists to stop
 * trusting.
 *
 * ## Three answers, and only three
 *
 * - the fact, parsed against the declared shape;
 * - `null`: the owner answered `404` **with the platform error body naming the
 *   resource it was asked for** (`{ code: 'NOT_FOUND', message: 'UsageRecord not
 *   found' }`), meaning no such record in that organization. Any other `404` (a
 *   route missing during a rolling deploy, a wrong base path, a proxy) proves
 *   nothing about the record and is treated as unavailable (PR #110 review #4).
 *   Only the purchase preview also treats explicit denial (401/403) as null;
 * - a thrown `UPSTREAM_UNAVAILABLE` or `UPSTREAM_TIMEOUT` for everything else:
 *   transport errors, timeouts, a `403` from a misconfigured allowlist, a `5xx`,
 *   a body that does not parse. The consumer retries those and never acts on
 *   them. Fail closed: an owner that cannot be asked never means yes.
 *
 * Nothing from a failure leaks into the error (no URL, token, body or
 * status), because the error ends up in a DLQ header.
 */

export const MAINTENANCE_SERVICE = 'maintenance-service';
export const FLEET_SERVICE = 'fleet-service';
export const CONTRACT_SERVICE = 'contract-service';
const MARKETPLACE_SERVICE = 'marketplace-service';

/** Identifier characters only; anything else is not forwarded as a correlation id. */
const SAFE_CORRELATION_ID = /^[A-Za-z0-9_.:-]{1,128}$/;
const TRACE_ID = /^[0-9a-f]{32}$/;
const SPAN_ID = /^[0-9a-f]{16}$/;

const minorAmount = z.string().regex(/^\d+$/);
const instant = z.string().check(isoDateTime({ offset: true }));

const maintenanceRequestFactSchema = z.object({
  id: z.string().min(1),
  organizationId: z.string().min(1),
  assetId: z.string().min(1),
  type: z.string().min(1),
  scheduleId: z.string().nullable(),
  status: z.string().min(1),
  completedAt: instant.nullable(),
  completedBy: z.string().nullable(),
  downtimeMinutes: z.number().int().nullable(),
  approvedAt: instant.nullable(),
  approvedBy: z.string().nullable(),
  totalCostMinor: minorAmount,
  currency: z.string().min(3),
  workshopOrganizationId: z.string().nullable(),
});

export type MaintenanceRequestFact = z.infer<typeof maintenanceRequestFactSchema>;

const decimal = z
  .string()
  .regex(/^-?\d+(\.\d+)?$/)
  .nullable();

const usageRecordFactSchema = z.object({
  id: z.string().min(1),
  organizationId: z.string().min(1),
  assetId: z.string().min(1),
  driverId: z.string().nullable(),
  assignmentId: z.string().nullable(),
  periodStart: instant,
  periodEnd: instant,
  hours: decimal,
  kilometres: decimal,
  hourMeter: decimal,
  odometer: decimal,
  source: z.string().min(1),
  recordedAt: instant,
  recordedBy: z.string().min(1),
});

export type UsageRecordFact = z.infer<typeof usageRecordFactSchema>;

/**
 * A statement as contract-service states it for settlement
 * (`GET /v1/internal/statements/{id}`, ADR-068 § 6 (2)): the stored row,
 * whatever its status. The net is a decimal string of minor units, and one
 * past PostgreSQL `BIGINT` is not an answer any owner can give, so it does not
 * parse. The status and the currency are kept as strings: a value this side
 * does not know is the consumer's refusal to make, not a parse failure to
 * retry.
 */
const statementFactSchema = z.object({
  statementId: z.string().min(1),
  contractId: z.string().min(1),
  status: z.string().min(1),
  // zod runs this even when the pattern failed: only digits are converted, so a malformed net is a
  // body that does not parse — UPSTREAM_UNAVAILABLE — and never a SyntaxError quoting it.
  netMinor: minorAmount.refine((value) => {
    const amount = digitsToBigInt(value);
    return amount === undefined || amount <= MAX_AMOUNT_MINOR;
  }),
  currency: z.string().min(3),
  payerOrganizationId: z.string().min(1),
  beneficiaryOrganizationId: z.string().min(1),
  approvedAt: instant.nullable(),
});

export type StatementFact = z.infer<typeof statementFactSchema>;

// Marketplace serializes Dates with toISOString and bigint with toString.
// Keep both spellings intact for comparison with the completion claim.
const orderIdSchema = prefixedIdSchema(ID_PREFIXES.order);
const purchaseInstant = z.string().check(isoDateTime({ precision: 3 }));
const orderPurchaseFactSchema = z
  .strictObject({
    id: orderIdSchema,
    buyerOrganizationId: organizationIdSchema,
    supplierOrganizationId: organizationIdSchema,
    placedBy: userIdSchema,
    status: z.literal('COMPLETED'),
    totalAmountMinor: amountMinorSchema.regex(/^[1-9]\d*$/),
    currency: z.literal('IRR'),
    economicSettlementId: z.string().regex(/^STL_[0-9A-HJKMNP-TV-Z]{26}$/),
    economicTransactionId: prefixedIdSchema(ID_PREFIXES.transaction),
    confirmedAt: purchaseInstant,
    receiptConfirmedAt: purchaseInstant,
    completedAt: purchaseInstant,
    cancelledAt: z.null(),
    openDisputeId: z.null(),
    returnClear: z.literal(true),
  })
  .refine(
    (order) =>
      order.buyerOrganizationId !== order.supplierOrganizationId &&
      order.confirmedAt <= order.receiptConfirmedAt &&
      order.receiptConfirmedAt <= order.completedAt,
  );

export type OrderPurchaseFact = z.infer<typeof orderPurchaseFactSchema>;

/**
 * What the consumers depend on. An interface so a test can stand in for the
 * owning services without a network.
 */
export interface SourceFacts {
  /** The maintenance request as maintenance-service records it, or `null`. */
  maintenanceRequest(organizationId: string, id: string): Promise<MaintenanceRequestFact | null>;
  /** The usage record as fleet-service records it, or `null`. */
  usageRecord(organizationId: string, id: string): Promise<UsageRecordFact | null>;
  /** The statement as contract-service records it, for its employer, or `null`. */
  statement(organizationId: string, id: string): Promise<StatementFact | null>;
}

export interface SourceFactsClientOptions {
  /** `MAINTENANCE_SERVICE_URL`. */
  readonly maintenanceBaseUrl: string | undefined;
  /** `FLEET_SERVICE_URL`. */
  readonly fleetBaseUrl: string | undefined;
  /** `CONTRACT_SERVICE_URL`. */
  readonly contractBaseUrl: string | undefined;
  /**
   * Disabled until deployment permits the internal marketplace read. Supply its
   * validated base URL and inject this client as the preview's marketplace
   * reader independently of the maintenance, fleet and contract consumer gate.
   */
  readonly marketplaceBaseUrl?: string | undefined;
  /** `ECONOMIC_SOURCE_REQUEST_TIMEOUT_MS`: the whole exchange, body included. */
  readonly timeoutMs: number;
  readonly tokens: Pick<InternalTokenService, 'issue'>;
  /** Injection seam for tests. */
  readonly fetch?: typeof fetch;
}

export class SourceFactsClient implements SourceFacts {
  /** Absent: internalFetch's own fetch, the only raw one (Q-155 boundary). */
  private readonly fetchImpl: typeof fetch | undefined;

  constructor(private readonly options: SourceFactsClientOptions) {
    this.fetchImpl = options.fetch;
  }

  maintenanceRequest(organizationId: string, id: string): Promise<MaintenanceRequestFact | null> {
    return this.read(
      MAINTENANCE_SERVICE,
      this.options.maintenanceBaseUrl,
      `/v1/internal/maintenance-requests/${encodeURIComponent(id)}`,
      'MaintenanceRequest',
      organizationId,
      id,
      maintenanceRequestFactSchema,
      (fact) => fact.id,
    );
  }

  usageRecord(organizationId: string, id: string): Promise<UsageRecordFact | null> {
    return this.read(
      FLEET_SERVICE,
      this.options.fleetBaseUrl,
      `/v1/internal/usage-records/${encodeURIComponent(id)}`,
      'UsageRecord',
      organizationId,
      id,
      usageRecordFactSchema,
      (fact) => fact.id,
    );
  }

  /**
   * Signed for the employer — the statement's own organization, the only one
   * contract-service answers it for; any other organization's token, the
   * contractor's included, finds nothing (`404 Statement not found`).
   */
  statement(organizationId: string, id: string): Promise<StatementFact | null> {
    return this.read(
      CONTRACT_SERVICE,
      this.options.contractBaseUrl,
      `/v1/internal/statements/${encodeURIComponent(id)}`,
      'Statement',
      organizationId,
      id,
      statementFactSchema,
      (fact) => fact.statementId,
    );
  }

  /** PurchasePointsReader.order: sign only for the requested buyer and verify the reply. */
  async order(organizationId: string, orderId: string): Promise<OrderPurchaseFact | null> {
    const context = tryGetContext();
    if (
      (context && context.organizationId !== organizationId) ||
      !organizationIdSchema.safeParse(organizationId).success ||
      !orderIdSchema.safeParse(orderId).success
    )
      return null;

    return this.read(
      MARKETPLACE_SERVICE,
      this.options.marketplaceBaseUrl,
      `/v1/internal/orders/${encodeURIComponent(orderId)}/purchase-evidence`,
      'Order',
      organizationId,
      orderId,
      orderPurchaseFactSchema.refine((order) => order.buyerOrganizationId === organizationId),
      (fact) => fact.id,
      'absent',
    );
  }

  private async read<T>(
    service: string,
    baseUrl: string | undefined,
    path: string,
    resourceType: string,
    organizationId: string,
    id: string,
    schema: z.ZodType<T>,
    idOf: (fact: T) => string,
    onDenial: 'unavailable' | 'absent' = 'unavailable',
  ): Promise<T | null> {
    if (baseUrl === undefined) throw RastaError.upstreamUnavailable(service);
    const sender = await new InternalHttpClient(this.options.tokens, this.fetchImpl).authorize({
      from: SERVICE_NAME,
      to: service,
      purpose: 'SERVICE',
      organizationId,
    });

    const headers: Record<string, string> = { accept: 'application/json' };
    const context = tryGetContext();
    if (context && SAFE_CORRELATION_ID.test(context.correlationId)) {
      headers['x-correlation-id'] = context.correlationId;
    }
    if (context?.traceId && context.spanId && TRACE_ID.test(context.traceId)) {
      if (SPAN_ID.test(context.spanId)) {
        headers.traceparent = `00-${context.traceId}-${context.spanId}-01`;
      }
    }

    // One deadline for the whole exchange, body included; a status that is no
    // answer is refused at once and its body cancelled, not awaited.
    return upstreamExchange(
      service,
      this.options.timeoutMs,
      (signal) =>
        sender.send(`${baseUrl.replace(/\/+$/, '')}${path}`, { method: 'GET', headers, signal }),
      async (response) => {
        if (onDenial === 'absent' && (response.status === 401 || response.status === 403)) {
          return null;
        }
        if (response.status === 404) {
          // Absence only when the owner's own handler said so, about this kind
          // of record. Unavailable otherwise: retried, never taken as "no".
          if (isRecordNotFound(await readBoundedJson(response, MAX_ANSWER_BYTES), resourceType))
            return null;
          throw RastaError.upstreamUnavailable(service);
        }
        if (response.status !== 200) throw RastaError.upstreamUnavailable(service);

        const parsed = schema.safeParse(await readBoundedJson(response, MAX_ANSWER_BYTES));
        if (!parsed.success) throw RastaError.upstreamUnavailable(service);

        // The purchase schema also checks the buyer. Other consumers compare
        // the organization themselves to report a distinct mismatch.
        if (idOf(parsed.data) !== id) throw RastaError.upstreamUnavailable(service);

        return parsed.data;
      },
    );
  }
}

/**
 * The platform's error body for a record the owner looked for and did not
 * find: `RastaError.notFound(resourceType, id)` rendered by the global
 * exception filter. A route-level 404 goes through the same filter with the
 * same code, but its message is Nest's `Cannot GET …`, so the message is what
 * tells the two apart.
 */
const notFoundBodySchema = z.object({ code: z.literal('NOT_FOUND'), message: z.string() });

export function isRecordNotFound(body: unknown, resourceType: string): boolean {
  const parsed = notFoundBodySchema.safeParse(body);
  return parsed.success && parsed.data.message === `${resourceType} not found`;
}
