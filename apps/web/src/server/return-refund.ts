import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';

import { contextHref } from '@/lib/page-context';
import { isReturnStatus, RETURN_DISPOSITIONS } from '@/lib/return-fields';
import { SETTLEMENT_READ_ROLES } from '@/lib/settlement-fields';
import { webServerEnv } from './env';
import { financialReader } from './financial-read';
import { fetchReturnOrder, type ReturnOrder } from './orders';
import { pageContext, pageHref, type PageParams } from './page-context';
import { moduleEnabled, provincePageEnabled } from './province';
import { tokenPerson } from './realm-roles';
import {
  assessShipments,
  canReadReturns,
  fetchReturnShipments,
  isShipmentOfRequest,
  RETURN_ID_PATTERN,
  returnCallerOf,
  type OrderReturnRequests,
  type ReturnRequest,
  type ShipmentAssessment,
} from './returns';
import { rolesGuardAdmits } from './roles-guard';
import { open, seal, type WebSession } from './session';
import { readSettlementEvidence } from './settlement-evidence';
import { fetchReturnReversal, type ReturnReversal } from './settlements';
import { signPayload, verifyPayload } from './signed-payload';
import { fetchTransaction, type Transaction } from './transactions';
import { requestDigest } from './unresolved-request';

type Outcome = ReturnReversal['outcome'];
export type ReturnRefund =
  | { status: 'UNVERIFIED' }
  | Exclude<Outcome, { status: 'APPLIED' }>
  | (Extract<Outcome, { status: 'APPLIED' }> & {
      readonly receivedValueMinor: string;
      readonly transactionHref?: string;
    });

export function canReadReturnCredit(roles: readonly string[]): boolean {
  return (
    canReadReturns(roles) &&
    rolesGuardAdmits(roles, SETTLEMENT_READ_ROLES) &&
    moduleEnabled('parts') &&
    provincePageEnabled('/settlements')
  );
}

// Q-133(7) remains open. This is a ceiling for displaying existing evidence,
// never an eligibility rule, a price proposal, or a command to move funds.
function disposedValue(
  request: ReturnRequest,
  order: ReturnOrder,
  shipments: ShipmentAssessment | null,
): bigint | null {
  if (
    order.status !== 'COMPLETED' ||
    !order.completedAt ||
    order.id !== request.orderId ||
    order.buyerOrganizationId !== request.buyerOrganizationId ||
    order.supplierOrganizationId !== request.supplierOrganizationId ||
    order.currency !== 'IRR' ||
    !request.returnShipmentId ||
    !request.resolvedAt ||
    shipments?.kind !== 'KNOWN' ||
    shipments.verified.length !== 1 ||
    shipments.unverified !== 0
  )
    return null;
  const [shipment] = shipments.verified;
  if (
    !shipment ||
    !isShipmentOfRequest(shipment, request) ||
    shipment.status !== 'RESOLVED' ||
    !shipment.resolvedAt ||
    Date.parse(shipment.resolvedAt) !== Date.parse(request.resolvedAt)
  )
    return null;

  const original = new Map(order.lines.map((line) => [line.id, line]));
  if (original.size !== order.lines.length) return null;
  let total = 0n;
  for (const line of order.lines) {
    if (
      !line.id ||
      line.quantity < 1 ||
      line.currency !== order.currency ||
      BigInt(line.unitPriceMinor) < 0n ||
      BigInt(line.unitPriceMinor) * BigInt(line.quantity) !== BigInt(line.lineTotalMinor)
    )
      return null;
    total += BigInt(line.lineTotalMinor);
  }
  if (total !== BigInt(order.totalAmountMinor)) return null;
  const requested = new Set<string>();
  for (const line of request.lines) {
    const source = original.get(line.orderLineId);
    if (
      !source ||
      requested.has(line.orderLineId) ||
      source.productId !== line.productId ||
      line.quantity > source.quantity
    )
      return null;
    requested.add(line.orderLineId);
  }

  const disposed = new Map<string, number>();
  const seen = new Set<string>();
  for (const row of shipment.dispositions) {
    const key = JSON.stringify([row.orderLineId, row.disposition]);
    if (seen.has(key) || !RETURN_DISPOSITIONS.some((d) => d === row.disposition)) return null;
    seen.add(key);
    disposed.set(row.orderLineId, (disposed.get(row.orderLineId) ?? 0) + row.quantity);
  }
  let value = 0n;
  for (const line of shipment.lines) {
    const source = original.get(line.orderLineId);
    if (
      !source ||
      line.receivedQuantity === null ||
      (disposed.get(line.orderLineId) ?? 0) !== line.receivedQuantity
    )
      return null;
    value += BigInt(source.unitPriceMinor) * BigInt(line.receivedQuantity);
  }
  return value;
}

interface PostingReads {
  readonly transactions: Map<string, ReturnType<typeof fetchTransaction>>;
  readonly evidence: Map<string, ReturnType<typeof readSettlementEvidence>>;
}

// A return reverses the original order transaction. Its cumulative status can
// include other reversals, so even a small credit can belong to a full reversal.
async function postedTransaction(
  session: WebSession,
  record: ReturnReversal,
  reads?: PostingReads,
): Promise<Transaction | undefined> {
  if (record.outcome.status !== 'APPLIED' || !provincePageEnabled('/transactions')) return;
  const pending =
    reads?.transactions.get(record.transactionId) ??
    fetchTransaction(session, record.transactionId);
  reads?.transactions.set(record.transactionId, pending);
  const result = await pending;
  if (result.kind !== 'OK') return;
  const transaction = result.data;
  const coversCredit =
    transaction.status === 'REVERSED' ||
    (transaction.status === 'PARTIALLY_REVERSED' &&
      record.outcome.grossMinor !== record.grossAmountMinor);
  if (
    !coversCredit ||
    transaction.transactionType !== 'MARKETPLACE_ORDER' ||
    (transaction.businessLine !== null && transaction.businessLine !== 'PARTS') ||
    transaction.sourceType !== 'ORDER' ||
    transaction.sourceReference !== record.orderId ||
    transaction.organizationId !== record.payerOrganizationId ||
    transaction.counterpartyOrganizationId !== record.payeeOrganizationId ||
    transaction.currency !== record.currency ||
    transaction.grossAmountMinor !== record.grossAmountMinor ||
    transaction.settlement?.id !== record.settlementId
  )
    return;

  const evidence =
    reads?.evidence.get(transaction.id) ?? readSettlementEvidence(session, transaction);
  reads?.evidence.set(transaction.id, evidence);
  if ((await evidence) !== 'VERIFIED') return;
  return transaction;
}

const ORIGIN_PURPOSE = 'return-refund-transaction/v1';
const ORIGIN_TTL_SECONDS = 15 * 60;
const originQuery = z.strictObject({ returnOrigin: z.string() });
const envelope = z.strictObject({ sealed: z.string() });
const originFields = z.strictObject({
  returnId: z.string().regex(RETURN_ID_PATTERN),
  posting: z.string(),
  fullyReversed: z.boolean(),
});

// signPayload binds the subject, login and organization. Scope the sealed
// return to the service actor and transaction before either party can read it.
function originKey(session: WebSession, transactionId: string): string {
  return requestDigest(session, `${ORIGIN_PURPOSE}/seal`, {
    actorId: tokenPerson(session.accessToken)?.actorId,
    transactionId,
  });
}

function postingDigest(session: WebSession, transaction: Transaction): string {
  return requestDigest(session, ORIGIN_PURPOSE, {
    id: transaction.id,
    payer: transaction.organizationId,
    payee: transaction.counterpartyOrganizationId,
    transactionType: transaction.transactionType,
    businessLine: transaction.businessLine,
    sourceType: transaction.sourceType,
    sourceReference: transaction.sourceReference,
    settlement: transaction.settlement,
    settledAt: transaction.settledAt,
    currency: transaction.currency,
    gross: transaction.grossAmountMinor,
    commission: transaction.commissionAmountMinor,
    net: transaction.netAmountMinor,
  });
}

function refundTransactionHref(
  session: WebSession,
  returnId: string,
  transaction: Transaction,
): string {
  // Signed payloads are readable. Keep the return identifier out of the transaction URL.
  const sealed = seal(
    {
      returnId,
      posting: postingDigest(session, transaction),
      fullyReversed: transaction.status === 'REVERSED',
    },
    originKey(session, transaction.id),
  );
  return pageHref(session, `/transactions/${encodeURIComponent(transaction.id)}`, {
    returnOrigin: signPayload(session, ORIGIN_PURPOSE, { sealed }, ORIGIN_TTL_SECONDS),
  });
}

/** Share owner reads within one buyer page, but match and sign each verified reversal separately. */
export function createRefundTransactionLinkReader(
  session: WebSession,
): (record: ReturnReversal) => Promise<string | undefined> {
  const caller = returnCallerOf(session);
  const reads: PostingReads = { transactions: new Map(), evidence: new Map() };
  return async (record) => {
    if (
      !canReadReturnCredit(caller.roles) ||
      !caller.organizationId ||
      caller.organizationId !== record.payerOrganizationId ||
      caller.organizationId === record.payeeOrganizationId ||
      record.outcome.status !== 'APPLIED' ||
      !record.outcome.reversalId
    )
      return;
    const transaction = await postedTransaction(session, record, reads);
    if (transaction) return refundTransactionHref(session, record.returnRequestId, transaction);
  };
}

interface RefundTransactionOrigin {
  readonly token: string;
  readonly returnHrefFor: (transaction: Transaction) => string | undefined;
}

export function readRefundTransactionOrigin(
  session: WebSession,
  transactionId: string,
  query: PageParams,
): RefundTransactionOrigin | null {
  const parsed = originQuery.safeParse(query);
  const reader = financialReader(session);
  if (
    !parsed.success ||
    !reader ||
    !canReadReturnCredit(returnCallerOf(session).roles) ||
    !provincePageEnabled('/transactions') ||
    !provincePageEnabled('/returns')
  )
    return null;

  const token = parsed.data.returnOrigin;
  const signed = verifyPayload(session, ORIGIN_PURPOSE, token, envelope);
  if (!signed) return null;
  const origin = open(signed.sealed, originKey(session, transactionId), originFields);
  if (!origin) return null;

  return {
    token,
    returnHrefFor(transaction): string | undefined {
      // Other credits can complete a partial reversal. Never accept a regression
      // or rely on the origin for the current amount or status of this return.
      if (
        transaction.organizationId !== reader.organizationId ||
        postingDigest(session, transaction) !== origin.posting ||
        (transaction.status !== 'REVERSED' &&
          (origin.fullyReversed || transaction.status !== 'PARTIALLY_REVERSED'))
      )
        return undefined;
      return contextHref(
        pageContext(session),
        `/returns/${encodeURIComponent(origin.returnId)}#return-summary`,
        {},
        { bindPath: true },
      );
    },
  };
}

export interface ReturnRefundEvidence {
  readonly refund: ReturnRefund;
  // Server-only comparison with the selected wallet row. Only refund goes to the UI.
  readonly posting?: Pick<Transaction, 'settledAt' | 'netAmountMinor'>;
}

/** Server-side evidence only. Project the permitted fields before rendering a refund. */
export async function readVerifiedReversal(
  session: WebSession,
  id: string,
  request: ReturnRequest,
  order: ReturnOrder | null,
  shipments: ShipmentAssessment | null,
): Promise<{ readonly record: ReturnReversal; readonly ceiling: bigint } | 'UNVERIFIED' | null> {
  const caller = returnCallerOf(session);
  if (
    request.status !== 'RESOLVED' ||
    !caller.organizationId ||
    caller.organizationId !== request.buyerOrganizationId ||
    caller.organizationId === request.supplierOrganizationId ||
    !canReadReturnCredit(caller.roles)
  )
    return null;

  if (request.id !== id || !order?.economicSettlementId || !order.economicTransactionId)
    return 'UNVERIFIED';
  const ceiling = disposedValue(request, order, shipments);
  if (ceiling === null || ceiling <= 0n) return 'UNVERIFIED';

  // Only the settlement owner verifies this return's posted reversal journal
  // before reporting APPLIED. A provider refund cannot establish that credit.
  const result = await fetchReturnReversal(session, order.economicSettlementId, id);
  if (result?.kind !== 'OK') return 'UNVERIFIED';
  const record = result.data;
  if (
    record.orderId !== order.id ||
    record.returnRequestId !== id ||
    record.transactionId !== order.economicTransactionId ||
    record.settlementId !== order.economicSettlementId ||
    record.payerOrganizationId !== order.buyerOrganizationId ||
    record.payeeOrganizationId !== order.supplierOrganizationId ||
    record.grossAmountMinor !== order.totalAmountMinor ||
    (record.outcome.status === 'APPLIED' && BigInt(record.outcome.grossMinor) > ceiling)
  )
    return 'UNVERIFIED';
  return { record, ceiling };
}

export async function readReturnRefundEvidence(
  session: WebSession,
  id: string,
  request: ReturnRequest,
  order: ReturnOrder | null,
  shipments: ShipmentAssessment | null,
  options?: { readonly includeTransaction: boolean },
): Promise<ReturnRefundEvidence | null> {
  const checked = await readVerifiedReversal(session, id, request, order, shipments);
  if (!checked) return null;
  if (checked === 'UNVERIFIED') return { refund: { status: 'UNVERIFIED' } };
  const { record, ceiling } = checked;
  const { outcome } = record;
  if (outcome.status !== 'APPLIED') return { refund: { status: outcome.status } };
  // Transaction navigation is optional and cannot change the verified journal credit.
  const transaction = options?.includeTransaction
    ? await postedTransaction(session, record)
    : undefined;
  const refund = {
    status: outcome.status,
    grossMinor: outcome.grossMinor,
    receivedValueMinor: ceiling.toString(),
  } as const;
  if (!transaction) return { refund };
  const transactionHref = refundTransactionHref(session, id, transaction);
  // Only the payer's detail view can carry a lookup reference. A posted
  // reversal says nothing about whether a reward was granted or adjusted.
  const showReference =
    outcome.reversalId && transaction.businessLine === 'PARTS' && provincePageEnabled('/rewards');
  return {
    refund: {
      ...refund,
      transactionHref,
      ...(showReference ? { reversalId: outcome.reversalId } : {}),
    },
    posting: { netAmountMinor: transaction.netAmountMinor, settledAt: transaction.settledAt },
  };
}

export async function readReturnRefund(
  ...args: Parameters<typeof readReturnRefundEvidence>
): Promise<ReturnRefund | null> {
  return (await readReturnRefundEvidence(...args))?.refund ?? null;
}

// Bound the extra reads on an order page. Never present a prefix as the total.
const MAX_RESOLVED_RETURNS = 20;
const REFUND_BATCH_SIZE = 4;
const SHIPMENT_PAGES_PER_RETURN = 1;

/** Repeated pages may overlap. Conflicting versions cannot establish a single outcome. */
function resolvedReturns(
  requests: OrderReturnRequests,
  orderId: string,
  buyerId: string,
): ReturnRequest[] | null {
  const distinct = new Map<string, ReturnRequest>();
  const shipments = new Set<string>();
  const resolved: ReturnRequest[] = [];
  for (const request of requests.items) {
    if (
      request.orderId !== orderId ||
      request.buyerOrganizationId !== buyerId ||
      request.supplierOrganizationId === buyerId ||
      !isReturnStatus(request.status)
    )
      return null;
    const previous = distinct.get(request.id);
    if (previous) {
      if (!isDeepStrictEqual(previous, request)) return null;
      continue;
    }
    distinct.set(request.id, request);
    if (request.returnShipmentId) {
      if (shipments.has(request.returnShipmentId)) return null;
      shipments.add(request.returnShipmentId);
    }
    if (request.status !== 'RESOLVED') continue;
    if (!request.returnShipmentId || resolved.length >= MAX_RESOLVED_RETURNS) return null;
    resolved.push(request);
  }
  return resolved;
}

export function settlementReturnPurpose(settlementId: string): string {
  return `settlement-return/${settlementId}`;
}

export function settlementReturnHref(
  session: WebSession,
  settlementId: string,
  returnId: string,
): string {
  const lookup = signPayload(
    session,
    settlementReturnPurpose(settlementId),
    { returnId },
    webServerEnv().WEB_SESSION_MAX_AGE_SECONDS,
  );
  return pageHref(session, `/settlements/${encodeURIComponent(settlementId)}#return-refund`, {
    returnId,
    lookup,
  });
}

export type OrderReturnOutcome =
  | Exclude<Outcome, { status: 'APPLIED' }>
  | (Pick<Extract<Outcome, { status: 'APPLIED' }>, 'status' | 'grossMinor'> & {
      readonly settlementHref: string;
      readonly transactionHref?: string;
    });

export interface OrderReturnCredit {
  /** Only applied reversals reduce the original value. The difference is not a receivable. */
  readonly summary: {
    readonly originalMinor: string;
    readonly appliedMinor: string;
    readonly uncreditedMinor: string;
  } | null;
  readonly byRequest: ReadonlyMap<string, OrderReturnOutcome>;
}

/** A payment selected in the wallet must be the order owner's original posting. */
export function matchesOrderPayment(order: ReturnOrder, payment: Transaction): boolean {
  return (
    order.id === payment.sourceReference &&
    order.economicTransactionId === payment.id &&
    order.economicSettlementId === payment.settlement?.id &&
    order.buyerOrganizationId === payment.organizationId &&
    order.supplierOrganizationId === payment.counterpartyOrganizationId &&
    order.totalAmountMinor === payment.grossAmountMinor &&
    order.currency === payment.currency
  );
}

/** Publish rows and sum together only after verifying the entire order. */
export async function readOrderReturnCredit(
  session: WebSession,
  orderId: string,
  requests: OrderReturnRequests,
  payment?: Transaction,
): Promise<OrderReturnCredit | null> {
  if (!requests.complete || !requests.items.some((request) => request.status === 'RESOLVED'))
    return null;
  const caller = returnCallerOf(session);
  if (!caller.organizationId || !canReadReturnCredit(caller.roles)) return null;
  const resolved = resolvedReturns(requests, orderId, caller.organizationId);
  if (!resolved?.length) return null;

  const result = await fetchReturnOrder(session, orderId);
  if (result.kind !== 'OK') return null;
  const order = result.data;
  if (
    (payment && !matchesOrderPayment(order, payment)) ||
    order.status !== 'COMPLETED' ||
    !order.completedAt ||
    order.buyerOrganizationId !== caller.organizationId ||
    !order.economicSettlementId ||
    !order.economicTransactionId ||
    requests.items.some(
      (request) => request.supplierOrganizationId !== order.supplierOrganizationId,
    )
  )
    return null;

  // The per-return ceiling alone cannot detect two returns claiming the same sold units.
  const remaining = new Map(order.lines.map((line) => [line.id, line.quantity]));
  for (const request of resolved) {
    for (const line of request.lines) {
      const available = remaining.get(line.orderLineId);
      if (available === undefined || line.quantity > available) return null;
      remaining.set(line.orderLineId, available - line.quantity);
    }
  }

  const settlementId = order.economicSettlementId;
  const byRequest = new Map<string, OrderReturnOutcome>();
  const seenReversals = new Set<string>();
  let applied = 0n;
  for (let offset = 0; offset < resolved.length; offset += REFUND_BATCH_SIZE) {
    const batch = resolved.slice(offset, offset + REFUND_BATCH_SIZE);
    const refunds = await Promise.all(
      batch.map(async (request) => {
        const listed = await fetchReturnShipments(session, request.id, SHIPMENT_PAGES_PER_RETURN);
        if (listed.kind !== 'OK' || listed.data.items.length !== 1) return null;
        const checked = await readVerifiedReversal(
          session,
          request.id,
          request,
          order,
          assessShipments(request, listed),
        );
        if (!checked || checked === 'UNVERIFIED') return null;
        return { id: request.id, outcome: checked.record.outcome };
      }),
    );
    for (const refund of refunds) {
      if (!refund) return null;
      const { id, outcome } = refund;
      if (outcome.status !== 'APPLIED') {
        byRequest.set(id, { status: outcome.status });
        continue;
      }
      // Check the whole order before the wallet narrows it to a selected return.
      // One posted journal cannot account for two credits, even in separate batches.
      const { reversalId, grossMinor } = outcome;
      if (reversalId) {
        if (seenReversals.has(reversalId)) return null;
        seenReversals.add(reversalId);
      }
      byRequest.set(id, {
        status: outcome.status,
        grossMinor,
        settlementHref: settlementReturnHref(session, settlementId, id),
        // The wallet already verified this payment. Legacy credits without a
        // reversal reference establish an amount only.
        ...(payment &&
        reversalId &&
        (payment.status === 'REVERSED' || payment.status === 'PARTIALLY_REVERSED')
          ? { transactionHref: refundTransactionHref(session, id, payment) }
          : {}),
      });
      applied += BigInt(grossMinor);
    }
  }
  const original = BigInt(order.totalAmountMinor);
  if (applied > original) return null;
  return {
    byRequest,
    summary:
      applied > 0n
        ? {
            originalMinor: order.totalAmountMinor,
            appliedMinor: applied.toString(),
            uncreditedMinor: (original - applied).toString(),
          }
        : null,
  };
}
