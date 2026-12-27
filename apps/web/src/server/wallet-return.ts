import { z } from 'zod';
import { financialReader, transactionIdentity } from './financial-read';
import { utcInstant } from './instant';
import type { ReturnOrder } from './orders';
import { pageHref, type PageParams } from './page-context';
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
import {
  fetchPaymentProvider,
  fetchWallet,
  TRANSACTIONS_PER_PAGE,
  walletOrderSupplier,
  type TransactionPage,
  type Wallet,
} from './wallet';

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

export function walletOrderReviews(
  session: WebSession,
  wallet: Wallet,
  page: TransactionPage,
): ReadonlyMap<string, string> {
  const links = new Map<string, string>();
  if (
    page.items.length > TRANSACTIONS_PER_PAGE ||
    !canReview(session) ||
    financialReader(session)?.organizationId !== wallet.organizationId
  )
    return links;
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
    links.set(
      row.id,
      pageHref(session, '/wallet#payment-history', {
        walletRefund: signPayload(
          session,
          PURPOSE,
          { transactionId: row.id, posting, listing: listingDigest(session, row) },
          TTL_SECONDS,
        ),
      }),
    );
  }
  return links;
}

async function verifiedPayment(
  session: WebSession,
  wallet: Wallet,
  origin: Ticket,
): Promise<Transaction | null> {
  const result = await fetchTransaction(session, origin.transactionId);
  if (result.kind !== 'OK') return null;
  const payment = result.data;
  const supplier = payment.counterpartyOrganizationId;
  const orderId = payment.sourceReference;
  if (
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
    /** A pending reversal never carries an estimated amount. */
    readonly postedMinor: string | null;
  }[];
}

export async function readWalletRefundReview(
  session: WebSession,
  wallet: Wallet,
  params: PageParams,
): Promise<WalletRefundReview | null> {
  const origin = readTicket(session, params);
  if (!origin || financialReader(session)?.organizationId !== wallet.organizationId) return null;
  const payment = await verifiedPayment(session, wallet, origin);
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
    rows.push({
      returnId,
      href,
      postedMinor: outcome.status === 'APPLIED' ? outcome.grossMinor : null,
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
