import { organizationIdSchema } from '@rasta/contracts';
import { z } from 'zod';
import { contextHref } from '@/lib/page-context';
import { financialReader, transactionIdentity } from './financial-read';
import { utcInstant } from './instant';
import { fetchOrder, fetchReturnOrder, ORDERS_PER_PAGE, type ReturnOrder } from './orders';
import { pageContext, pageHref, type PageParams } from './page-context';
import { provincePageEnabled } from './province';
import {
  canReadReturnCredit,
  matchesOrderPayment,
  readOrderReturnCredit,
  type ReturnRefundEvidence,
} from './return-refund';
import { fetchReturnsOfOrder, RETURN_ORDER_ID_PATTERN, returnCallerOf } from './returns';
import type { WebSession } from './session';
import { readSettlementEvidence } from './settlement-evidence';
import { signPayload, verifyPayload } from './signed-payload';
import { fetchTransaction, isPostedStatus, type Transaction } from './transactions';
import { requestDigest } from './unresolved-request';
import { MAX_REQUEST_TIMEOUT_MS } from './unresolved-request-policy';
import {
  fetchPaymentProvider,
  fetchWallet,
  TRANSACTIONS_PER_PAGE,
  walletOrderSupplier,
  type HoldsPage,
  type TransactionPage,
  type Wallet,
  type WalletHold,
} from './wallet';

const HOLD_ORDER_BATCH_SIZE = 4;
// Each order review already batches the shipment and reversal reads within it.
const REFUND_ORDER_BATCH_SIZE = 2;

/** Navigation evidence only. A hold cannot establish a posting or a settlement. */
export async function readWalletHoldOrders(
  session: WebSession,
  wallet: Wallet,
  holds: HoldsPage,
  transactions?: TransactionPage,
): Promise<ReadonlyMap<WalletHold, string>> {
  const links = new Map<WalletHold, string>();
  if (
    financialReader(session)?.organizationId !== wallet.organizationId ||
    !provincePageEnabled('/wallet') ||
    !provincePageEnabled('/orders')
  )
    return links;

  // Only a scoped marketplace row can translate a TRANSACTION hold to an ORDER.
  // Never send the raw transaction reference to the order endpoint.
  const targets = new Map<string, { orderId: string; supplier?: string; rows: WalletHold[] }>();
  for (const hold of holds.items) {
    if (hold.walletId !== wallet.id || hold.currency !== wallet.currency) continue;
    let orderId = hold.reference;
    let supplier: string | undefined;
    if (hold.referenceType === 'TRANSACTION' && provincePageEnabled('/transactions')) {
      const row = transactions?.items.find(({ id }) => id === hold.reference);
      if (!row?.sourceReference || row.grossAmountMinor !== hold.amountMinor) continue;
      supplier = walletOrderSupplier(row);
      if (!supplier) continue;
      orderId = row.sourceReference;
    } else if (hold.referenceType !== 'ORDER') continue;
    if (!RETURN_ORDER_ID_PATTERN.test(orderId)) continue;
    const target = targets.get(hold.reference);
    if (target) target.rows.push(hold);
    else if (targets.size < ORDERS_PER_PAGE)
      targets.set(hold.reference, { orderId, supplier, rows: [hold] });
  }

  // Bound optional reads to one order page. Keep authorizations local
  // to this request and attach a destination only to the exact matching row.
  const reads = [...targets.values()];
  const context = pageContext(session);
  for (let offset = 0; offset < reads.length; offset += HOLD_ORDER_BATCH_SIZE) {
    const batch = reads.slice(offset, offset + HOLD_ORDER_BATCH_SIZE);
    const outcomes = await Promise.all(
      batch.map(async ({ orderId, supplier, rows }) => {
        const result = supplier
          ? await fetchReturnOrder(session, orderId)
          : await fetchOrder(session, orderId);
        return { result, supplier, rows };
      }),
    );
    for (const { result, supplier, rows } of outcomes) {
      if (result.kind !== 'OK') continue;
      const order: ReturnOrder = result.data;
      if (
        order.buyerOrganizationId !== wallet.organizationId ||
        order.supplierOrganizationId === wallet.organizationId ||
        !organizationIdSchema.safeParse(order.supplierOrganizationId).success ||
        (supplier && order.supplierOrganizationId !== supplier) ||
        order.currency !== wallet.currency
      )
        continue;
      const path = `/orders/${encodeURIComponent(order.id)}`;
      const href = contextHref(context, path, {}, { bindPath: true });
      for (const hold of rows) {
        if (supplier && order.economicTransactionId !== hold.reference) continue;
        if (order.totalAmountMinor === hold.amountMinor) links.set(hold, href);
      }
    }
    // Keep verified siblings, but don't wait through repeated gateway timeouts.
    if (outcomes.some(({ result }) => result.kind === 'UNAVAILABLE')) break;
  }
  return links;
}

// No return URL, party IDs, amounts or mutable refund state in the browser.
// The first ticket selects a wallet posting. Only a verified reversal lookup
// can narrow it to a particular return on the way back.
const PURPOSE = 'wallet-order-refund/v1';
const TTL_SECONDS = 15 * 60;
const query = z.strictObject({ walletRefund: z.string() });
const ticket = z.strictObject({
  transactionId: transactionIdentity.shape.id,
  posting: z.string(),
  listing: z.string(),
  target: z.string().optional(),
});
type Ticket = z.infer<typeof ticket>;

function canReview(session: WebSession): boolean {
  return (
    !!financialReader(session) &&
    canReadReturnCredit(returnCallerOf(session).roles) &&
    provincePageEnabled('/wallet') &&
    provincePageEnabled('/returns') &&
    provincePageEnabled('/transactions')
  );
}

function readTicket(session: WebSession, params: PageParams): Ticket | null {
  const fields = query.safeParse(params);
  if (!fields.success || !canReview(session)) return null;
  return verifyPayload(session, PURPOSE, fields.data.walletRefund, ticket);
}

function postingDigest(
  session: WebSession,
  wallet: Wallet,
  orderId: string,
  supplier: string,
  grossMinor: string,
): string {
  return requestDigest(session, PURPOSE, {
    walletId: wallet.id,
    buyer: wallet.organizationId,
    orderId,
    supplier,
    grossMinor,
  });
}

// A reversal can change the status, but the original net and settlement time
// must still agree with the posting the buyer selected in the wallet.
function listingDigest(
  session: WebSession,
  { netAmountMinor, settledAt }: Pick<Transaction, 'netAmountMinor' | 'settledAt'>,
): string {
  return requestDigest(session, PURPOSE, { netAmountMinor, settledAt });
}

function targetDigest(session: WebSession, settlementId: string, returnId: string): string {
  return requestDigest(session, PURPOSE, { settlementId, returnId });
}

export interface WalletOrderLinks {
  readonly orderHref: string;
  readonly returnHref?: string;
}

export async function walletOrderReviews(
  session: WebSession,
  wallet: Wallet,
  page: TransactionPage,
): Promise<ReadonlyMap<string, WalletOrderLinks>> {
  const links = new Map<string, WalletOrderLinks>();
  if (
    page.items.length > TRANSACTIONS_PER_PAGE ||
    !canReview(session) ||
    financialReader(session)?.organizationId !== wallet.organizationId
  )
    return links;
  const reversed: { origin: Ticket; status: string; orderHref: string }[] = [];
  for (const row of page.items) {
    const supplier = walletOrderSupplier(row);
    const orderId = row.sourceReference;
    if (
      !supplier ||
      !orderId ||
      !RETURN_ORDER_ID_PATTERN.test(orderId) ||
      !isPostedStatus(row.status) ||
      !utcInstant.safeParse(row.settledAt).success ||
      !row.grossAmountMinor ||
      BigInt(row.grossAmountMinor) <= 0n ||
      BigInt(row.netAmountMinor) < 0n ||
      BigInt(row.netAmountMinor) > BigInt(row.grossAmountMinor) ||
      page.items.some(
        (other) =>
          other !== row &&
          (other.id === row.id ||
            (other.sourceType === 'ORDER' && other.sourceReference === orderId)),
      )
    )
      continue;
    const posting = postingDigest(session, wallet, orderId, supplier, row.grossAmountMinor);
    const origin = { transactionId: row.id, posting, listing: listingDigest(session, row) };
    const orderHref = pageHref(session, '/wallet#payment-history', {
      walletRefund: signPayload(session, PURPOSE, origin, TTL_SECONDS),
    });
    links.set(row.id, { orderHref });
    if (row.status === 'REVERSED' || row.status === 'PARTIALLY_REVERSED')
      reversed.push({ origin, status: row.status, orderHref });
  }

  // Keep the order links above if optional reads have already taken a gateway timeout.
  const deadline = performance.now() + MAX_REQUEST_TIMEOUT_MS;
  for (let offset = 0; offset < reversed.length; offset += REFUND_ORDER_BATCH_SIZE) {
    if (performance.now() >= deadline) break;
    const batch = reversed.slice(offset, offset + REFUND_ORDER_BATCH_SIZE);
    await Promise.all(
      batch.map(async ({ origin, status, orderHref }) => {
        const review = await verifiedReview(session, wallet, origin, status);
        // A wallet row identifies the original payment, never a reversal by amount
        // or position. Count legacy credits too, even though they have no proof link.
        const posted = review?.rows.filter(({ postedMinor }) => postedMinor !== null);
        if (posted?.length === 1 && posted[0]?.transactionHref)
          links.set(origin.transactionId, {
            orderHref,
            returnHref: `${posted[0].href}#return-summary`,
          });
      }),
    );
  }
  return links;
}

async function verifiedPayment(
  session: WebSession,
  wallet: Wallet,
  origin: Ticket,
  listedStatus?: string,
): Promise<Transaction | null> {
  const result = await fetchTransaction(session, origin.transactionId);
  if (result.kind !== 'OK') return null;
  const payment = result.data;
  const supplier = payment.counterpartyOrganizationId;
  const orderId = payment.sourceReference;
  if (
    (listedStatus !== undefined && payment.status !== listedStatus) ||
    payment.transactionType !== 'MARKETPLACE_ORDER' ||
    (payment.businessLine !== null && payment.businessLine !== 'PARTS') ||
    payment.sourceType !== 'ORDER' ||
    !orderId ||
    !RETURN_ORDER_ID_PATTERN.test(orderId) ||
    payment.organizationId !== wallet.organizationId ||
    !supplier ||
    supplier === wallet.organizationId ||
    payment.currency !== wallet.currency ||
    origin.listing !== listingDigest(session, payment) ||
    origin.posting !==
      postingDigest(session, wallet, orderId, supplier, payment.grossAmountMinor) ||
    (await readSettlementEvidence(session, payment)) !== 'VERIFIED'
  )
    return null;
  return payment;
}

export interface WalletRefundReview {
  readonly orderId: string;
  readonly transactionId: string;
  readonly rows: readonly {
    readonly returnId: string;
    readonly href: string;
    /** A pending reversal carries neither an estimated amount nor evidence links. */
    readonly postedMinor: string | null;
    readonly settlementHref: string | null;
    readonly transactionHref: string | null;
  }[];
}

export async function readWalletRefundReview(
  session: WebSession,
  wallet: Wallet,
  params: PageParams,
): Promise<WalletRefundReview | null> {
  const origin = readTicket(session, params);
  if (!origin || financialReader(session)?.organizationId !== wallet.organizationId) return null;
  return verifiedReview(session, wallet, origin);
}

async function verifiedReview(
  session: WebSession,
  wallet: Wallet,
  origin: Ticket,
  listedStatus?: string,
): Promise<WalletRefundReview | null> {
  const payment = await verifiedPayment(session, wallet, origin, listedStatus);
  if (!payment?.settlement || !payment.sourceReference) return null;
  const orderId = payment.sourceReference;
  const settlementId = payment.settlement.id;
  const requests = await fetchReturnsOfOrder(session, orderId, 'BUYER', 1);
  if (requests.kind !== 'OK') return null;
  // A stale selection must not trigger detail reads for a different return.
  if (
    origin.target &&
    !requests.data.items.some(
      (request) =>
        request.status === 'RESOLVED' &&
        targetDigest(session, settlementId, request.id) === origin.target,
    )
  )
    return null;
  const credit = await readOrderReturnCredit(session, orderId, requests.data, payment);
  if (!credit) return null;
  if (
    credit.summary &&
    (payment.status === 'SETTLED' ||
      (payment.status === 'PARTIALLY_REVERSED' && credit.summary.uncreditedMinor === '0'))
  )
    return null;

  const rows = [];
  for (const [returnId, outcome] of credit.byRequest) {
    if (outcome.status !== 'PENDING' && outcome.status !== 'APPLIED') continue;
    const target = targetDigest(session, settlementId, returnId);
    if (origin.target && target !== origin.target) continue;
    const href = pageHref(session, `/returns/${encodeURIComponent(returnId)}`, {
      walletRefund: signPayload(session, PURPOSE, { ...origin, target }, TTL_SECONDS),
    });
    const posted = outcome.status === 'APPLIED' ? outcome : null;
    rows.push({
      returnId,
      href,
      postedMinor: posted?.grossMinor ?? null,
      settlementHref: posted?.settlementHref ?? null,
      transactionHref: posted?.transactionHref ?? null,
    });
  }
  return rows.length ? { orderId, transactionId: payment.id, rows } : null;
}

/** Never offer a handoff solely on the strength of the incoming ticket. */
export async function walletRefundOrigin(
  session: WebSession,
  params: PageParams,
  returnId: string,
  order: ReturnOrder | null,
  evidence: ReturnRefundEvidence | null,
): Promise<string | undefined> {
  const refund = evidence?.refund;
  if (
    !order?.economicSettlementId ||
    (refund?.status !== 'PENDING' && refund?.status !== 'APPLIED')
  )
    return;
  const origin = readTicket(session, params);
  if (
    !origin ||
    origin.transactionId !== order.economicTransactionId ||
    origin.target !== targetDigest(session, order.economicSettlementId, returnId) ||
    (refund.status === 'APPLIED' &&
      (!evidence?.posting || origin.listing !== listingDigest(session, evidence.posting))) ||
    financialReader(session)?.organizationId !== order.buyerOrganizationId
  )
    return;
  const wallet = await fetchWallet(session);
  if (
    wallet.kind !== 'OK' ||
    origin.posting !==
      postingDigest(
        session,
        wallet.data,
        order.id,
        order.supplierOrganizationId,
        order.totalAmountMinor,
      )
  )
    return;
  const provider = await fetchPaymentProvider(session);
  if (provider.kind !== 'OK' || !provider.data.simulated) return;

  // Only APPLIED came with verified posting and settlement evidence.
  if (refund.status === 'PENDING') {
    const payment = await verifiedPayment(session, wallet.data, origin);
    if (!payment || !matchesOrderPayment(order, payment)) return;
  }
  return typeof params.walletRefund === 'string' ? params.walletRefund : undefined;
}
