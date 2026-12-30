import { ID_PREFIXES, seedIdSchema } from '@rasta/contracts';
import { z } from 'zod';
import { IRR } from '@/lib/format';
import { webServerEnv } from './env';
import { positiveMinor } from './finance-amounts';
import { financialReader } from './financial-read';
import { callGateway, GatewayRequestError } from './gateway';
import { utcInstant } from './instant';
import { tokenPerson } from './realm-roles';
import type { WebSession } from './session';
import { sessionRoles, tenantCredential } from './session-organization';
import { signPayload, verifyPayload } from './signed-payload';
import { isBoundSubmissionId, mintSubmissionId } from './submission';
import { fetchTransaction } from './transactions';
import { requestDigest } from './unresolved-request';
import type { ReadResult, Wallet } from './wallet';
import { writeThroughGateway } from './write';

export const PAYMENT_PAGE_SIZE = 10;
const filterFlag = z.enum(['true', 'false']).optional();
export type PaymentHistoryFilter = 'all' | 'unresolved' | 'pendingRefund';
export const paymentHistoryFilter = z
  .object({ unresolved: filterFlag, pendingRefund: filterFlag })
  .refine(({ unresolved, pendingRefund }) => !(unresolved === 'true' && pendingRefund === 'true'))
  .transform(({ unresolved, pendingRefund }): PaymentHistoryFilter => {
    if (pendingRefund === 'true') return 'pendingRefund';
    return unresolved === 'true' ? 'unresolved' : 'all';
  });

export const paymentId = seedIdSchema(ID_PREFIXES.payment);
// Only the active filter and the position verified by paymentHistoryNavigation
// travel with a payment. Transaction filters and selectors are separate.
export const paymentHistoryFields = z.strictObject({
  unresolved: z.literal('true').optional(),
  pendingRefund: z.literal('true').optional(),
  paymentCursor: paymentId.optional(),
  paymentTrail: z.string().min(1).optional(),
});
export type PaymentHistoryFields = z.infer<typeof paymentHistoryFields>;
export const paymentCaseTarget = z.strictObject({
  paymentIntentId: paymentId,
  createdAt: utcInstant,
  refunded: z.boolean(),
});
const walletId = seedIdSchema(ID_PREFIXES.wallet);
export const pendingRefund = z.enum([
  'REFUND_REQUESTED',
  'REFUND_UNKNOWN',
  'REFUNDED_NOT_REVERSED',
  'REFUND_DECLINED_RELEASE_PENDING',
]);

export function precedes(left: string, right: string): boolean {
  const delta = Date.parse(left) - Date.parse(right);
  if (delta !== 0 || left === right) return delta < 0;
  // utcInstant allows more fractional digits than Date.parse preserves.
  const a = /\.(\d+)/.exec(left)?.[1] ?? '';
  const b = /\.(\d+)/.exec(right)?.[1] ?? '';
  const precision = Math.max(a.length, b.length);
  return a.padEnd(precision, '0') < b.padEnd(precision, '0');
}

// ADR-064: a provider refund can precede the ledger reversal. Only the
// service's final transition clears the marker and records refundedAt.
const intent = z
  .object({
    id: paymentId,
    organizationId: seedIdSchema(ID_PREFIXES.organization),
    walletId,
    provider: z.literal('mock'),
    simulated: z.literal(true),
    currency: z.literal(IRR.code),
    amountMinor: positiveMinor,
    createdAt: utcInstant,
    capturedAt: utcInstant.nullable(),
    transactionId: seedIdSchema(ID_PREFIXES.transaction).nullable(),
    status: z.enum(['CREATED', 'AUTHORIZED', 'CAPTURED', 'FAILED', 'REFUNDED']),
    failureReason: z.string().nullable(),
    refundedAt: utcInstant.nullable(),
    creditJournal: z.literal('POSTED').optional().catch(undefined),
    refundJournal: z.enum(['POSTED', 'UNVERIFIED']).catch('UNVERIFIED'),
    refundJournalPostedAt: utcInstant.nullish().catch(null),
    authorizedAt: utcInstant.nullish().catch(null),
    failedAt: utcInstant.nullable().optional(),
    canRecheck: z.literal(true).optional().catch(undefined),
  })
  .refine(
    ({ createdAt, capturedAt, refundedAt, failedAt }) =>
      (capturedAt === null || !precedes(capturedAt, createdAt)) &&
      (refundedAt === null || (capturedAt !== null && !precedes(refundedAt, capturedAt))) &&
      (failedAt == null || !precedes(failedAt, createdAt)),
    { message: 'Inconsistent payment chronology' },
  )
  .transform(({ status, failureReason, refundedAt, capturedAt, transactionId, ...row }, ctx) => {
    const marker = pendingRefund.safeParse(failureReason);
    const credited = status === 'CAPTURED' || status === 'REFUNDED';
    if (
      credited !== (capturedAt !== null) ||
      credited !== (transactionId !== null) ||
      (status === 'REFUNDED') !== (refundedAt !== null) ||
      (row.failedAt != null && status !== 'FAILED') ||
      (status === 'REFUNDED' && failureReason !== null) ||
      (status === 'CAPTURED' && failureReason !== null && !marker.success)
    ) {
      ctx.addIssue({ code: 'custom', message: 'Inconsistent payment state' });
      return z.NEVER;
    }
    return {
      ...row,
      capturedAt,
      refundedAt,
      transactionId,
      canRecheck: row.canRecheck === true && failureReason === null,
      progress: status === 'CAPTURED' && marker.success ? marker.data : status,
    };
  });

type Payment = z.infer<typeof intent>;
type PaymentWallet = Pick<Wallet, 'id' | 'organizationId' | 'currency'>;
export type PaymentRow = Pick<Payment, 'id' | 'createdAt' | 'amountMinor' | 'progress'>;
type VerifiedCredit = {
  readonly originalCredit: 'POSTED';
  readonly verifiedTransactionId: string;
};
type PostingEvidence =
  | (VerifiedCredit & { readonly refundJournal: 'POSTED'; readonly refundJournalPostedAt: string })
  | (VerifiedCredit & { readonly refundJournal: 'UNVERIFIED' | null })
  | { readonly originalCredit: 'UNVERIFIED'; readonly refundJournal: 'UNVERIFIED' | null }
  | { readonly originalCredit: null; readonly refundJournal: null };
export type PaymentDetail = PaymentRow &
  Pick<Payment, 'capturedAt' | 'refundedAt'> & { readonly canRecheck?: true } & PostingEvidence;
export interface PaymentPage {
  readonly items: readonly PaymentRow[];
  readonly cursor?: string;
  readonly nextCursor?: string;
}

type ListedPayment = PaymentRow &
  Pick<Payment, 'organizationId' | 'walletId' | 'transactionId' | 'capturedAt' | 'refundedAt'>;
// Keep posting references and the lookahead row off the display DTO. The key
// is this exact validated response, never an ID shared across requests.
const pageEvidence = new WeakMap<PaymentPage, readonly ListedPayment[]>();

export function paymentPage(rows: readonly ListedPayment[], cursor?: string): PaymentPage {
  const items = rows.slice(0, PAYMENT_PAGE_SIZE).map(displayRow);
  const page = {
    items,
    cursor,
    nextCursor: rows.length > PAYMENT_PAGE_SIZE ? items.at(-1)?.id : undefined,
  };
  pageEvidence.set(page, rows);
  return page;
}

export interface PaymentSelection {
  readonly id: string;
  readonly result: ReadResult<PaymentDetail>;
}

// A list reference is a constraint on a later owner read, never proof of posting.
// Include the lookahead row when ruling out two claims on the same credit.
export function refundCreditReference(
  page: PaymentPage | undefined,
  selection: PaymentSelection | undefined,
  id: string,
): { transactionId: string; capturedAt: string } | undefined {
  const rows = page && pageEvidence.get(page);
  const listed = rows?.find((row) => row.id === id);
  const selected = selection?.id === id ? selection.result : undefined;
  const detail = selected?.kind === 'OK' ? selected.data : undefined;
  const verified = detail?.originalCredit === 'POSTED' ? detail : undefined;
  if (selected && !verified) return undefined;
  const transactionId = verified?.verifiedTransactionId ?? listed?.transactionId;
  const capturedAt = verified?.capturedAt ?? listed?.capturedAt;
  if (!transactionId || !capturedAt) return undefined;
  if (
    selection &&
    selection.id !== id &&
    selection.result.kind === 'OK' &&
    selection.result.data.originalCredit === 'POSTED' &&
    selection.result.data.verifiedTransactionId === transactionId
  )
    return undefined;
  if (rows?.some((row) => row.id !== id && row.transactionId === transactionId)) return undefined;
  return { transactionId, capturedAt };
}

function canRead(session: WebSession, wallet: PaymentWallet): boolean {
  const reader = financialReader(session);
  return (
    !!reader &&
    reader.organizationId === wallet.organizationId &&
    walletId.safeParse(wallet.id).success &&
    wallet.currency === IRR.code
  );
}

// The gateway pages only towards older payments. Carry a bounded set of prior
// cursors in the URL, never a payment snapshot, a selection or posting evidence.
const MAX_RETURN_CURSORS = 16;
const HISTORY_TTL_SECONDS = 15 * 60;
const historyTrail = z.object({ cursors: z.array(paymentId).min(1).max(MAX_RETURN_CURSORS) });

interface PaymentPosition {
  readonly paymentCursor?: string;
  readonly paymentTrail?: string;
}

export interface PaymentHistoryNavigation {
  readonly current: PaymentPosition;
  readonly previous?: PaymentPosition;
  readonly next?: PaymentPosition;
}

export function paymentHistoryNavigation(
  session: WebSession,
  wallet: PaymentWallet,
  mode: PaymentHistoryFilter,
  { cursor, nextCursor }: Pick<PaymentPage, 'cursor' | 'nextCursor'>,
  rawTrail: unknown,
): PaymentHistoryNavigation {
  if (!canRead(session, wallet) || !paymentId.optional().safeParse(cursor).success) {
    return { current: {} };
  }
  const purpose = (target: string): string => `wallet-history/v1:${wallet.id}:${mode}:${target}`;
  const token = typeof rawTrail === 'string' ? rawTrail : undefined;
  const verified = cursor ? verifyPayload(session, purpose(cursor), token, historyTrail) : null;
  const trail = verified?.cursors ?? [];
  const previous = trail.at(-1);
  const position = (target: string, cursors: string[]): PaymentPosition => ({
    paymentCursor: target,
    paymentTrail: cursors.length
      ? signPayload(session, purpose(target), { cursors }, HISTORY_TTL_SECONDS)
      : undefined,
  });

  return {
    current: { paymentCursor: cursor, paymentTrail: verified ? token : undefined },
    previous: previous ? position(previous, trail.slice(0, -1)) : undefined,
    next:
      nextCursor &&
      paymentId.safeParse(nextCursor).success &&
      nextCursor !== cursor &&
      !trail.includes(nextCursor)
        ? position(nextCursor, cursor ? [...trail, cursor].slice(-MAX_RETURN_CURSORS) : [])
        : undefined,
  };
}

function belongsTo(row: ListedPayment, wallet: PaymentWallet): boolean {
  return row.organizationId === wallet.organizationId && row.walletId === wallet.id;
}

function displayRow({ id, createdAt, amountMinor, progress }: PaymentRow): PaymentRow {
  return { id, createdAt, amountMinor, progress };
}

function sameInstant(left: string, right: string): boolean {
  return !precedes(left, right) && !precedes(right, left);
}

// Both transaction reads must describe the same original, fee-free credit.
// SETTLED alone says nothing about a provider payment or a later reversal.
export const paymentPosting = z
  .object({
    id: seedIdSchema(ID_PREFIXES.transaction),
    organizationId: seedIdSchema(ID_PREFIXES.organization),
    counterpartyOrganizationId: z.null(),
    transactionType: z.literal('WALLET_TOP_UP'),
    businessLine: z.null(),
    sourceType: z.literal('PAYMENT_INTENT'),
    sourceReference: paymentId,
    status: z.literal('SETTLED'),
    currency: z.literal(IRR.code),
    grossAmountMinor: positiveMinor,
    netAmountMinor: positiveMinor,
    commissionAmountMinor: z.literal('0'),
    settledAt: utcInstant,
    occurredAt: utcInstant,
  })
  .refine(
    (tx) => tx.grossAmountMinor === tx.netAmountMinor && sameInstant(tx.settledAt, tx.occurredAt),
  )
  .transform((tx) => ({
    transactionId: tx.id,
    paymentId: tx.sourceReference,
    organizationId: tx.organizationId,
    amountMinor: tx.grossAmountMinor,
    capturedAt: tx.occurredAt,
  }));
export type PaymentPosting = z.infer<typeof paymentPosting>;
type PaymentReference = PaymentPosting | z.infer<typeof paymentCaseTarget>;

function matchesCreditTerms(
  payment: Pick<Payment, 'amountMinor' | 'capturedAt'>,
  posting: PaymentPosting,
): boolean {
  return (
    payment.amountMinor === posting.amountMinor &&
    payment.capturedAt !== null &&
    sameInstant(payment.capturedAt, posting.capturedAt)
  );
}

function matchesPosting(payment: ListedPayment, posting: PaymentPosting): boolean {
  return (
    payment.organizationId === posting.organizationId &&
    payment.id === posting.paymentId &&
    payment.transactionId === posting.transactionId &&
    matchesCreditTerms(payment, posting)
  );
}

// A payment can move off the current page while its case is open. The signed
// reference still binds the original credit, even when there is no list row.
function matchesReference(payment: ListedPayment, reference: PaymentReference): boolean {
  if ('transactionId' in reference) return matchesPosting(payment, reference);
  return (
    payment.id === reference.paymentIntentId &&
    sameInstant(payment.createdAt, reference.createdAt) &&
    payment.capturedAt !== null &&
    (!reference.refunded || payment.progress === 'REFUNDED')
  );
}

// A detail read can disprove a list association from either direction. Keep
// unrelated rows available and retry a transient failure without claiming proof.
export function paymentTransactionLinks(
  postings: ReadonlyMap<string, PaymentPosting> | undefined,
  selection: PaymentSelection | undefined,
  requested?: PaymentPosting,
): string[] {
  const result = selection?.result;
  const detail = result?.kind === 'OK' ? result.data : undefined;
  const verified = detail?.originalCredit === 'POSTED' ? detail : undefined;
  const selectedId = selection?.id ?? requested?.paymentId;
  const links: string[] = [];
  for (const [id, posting] of postings ?? []) {
    if (posting.paymentId !== selectedId) {
      if (id !== verified?.verifiedTransactionId) links.push(id);
    } else if (
      result?.kind === 'UNAVAILABLE' ||
      (verified?.verifiedTransactionId === id && matchesCreditTerms(verified, posting))
    ) {
      links.push(id);
    }
  }
  return links;
}

export function allowsPaymentPosting(
  history: PaymentPage,
  wallet: PaymentWallet,
  posting: PaymentPosting,
  filter: PaymentHistoryFilter,
): boolean {
  const rows = pageEvidence.get(history);
  if (!rows || wallet.organizationId !== posting.organizationId) return false;
  const linked = rows.filter(
    (row) => row.id === posting.paymentId || row.transactionId === posting.transactionId,
  );
  // An absent row is plausible only on a partial list. Opening the link
  // still requires both owner reads, even when the visible row agrees.
  if (!linked.length) return filter !== 'all' || !!history.cursor || !!history.nextCursor;
  const [payment] = linked;
  return (
    linked.length === 1 &&
    !!payment &&
    belongsTo(payment, wallet) &&
    matchesPosting(payment, posting)
  );
}

// A later owner read may confirm a pending attempt or complete a reversal.
// It cannot replace a credit, undo a final outcome or change the original terms.
function agreesWithListing(listed: PaymentRow | ListedPayment, detail: Payment): boolean {
  if (
    listed.id !== detail.id ||
    listed.amountMinor !== detail.amountMinor ||
    !sameInstant(listed.createdAt, detail.createdAt) ||
    (listed.progress === 'FAILED' && detail.progress !== 'FAILED') ||
    (listed.progress === 'REFUNDED' && detail.progress !== 'REFUNDED') ||
    (listed.progress === 'REFUNDED_NOT_REVERSED' &&
      detail.progress !== 'REFUNDED_NOT_REVERSED' &&
      detail.progress !== 'REFUNDED') ||
    (listed.progress === 'AUTHORIZED' && detail.progress === 'CREATED')
  )
    return false;
  if (!('transactionId' in listed)) return true;
  return (
    (listed.transactionId === null || listed.transactionId === detail.transactionId) &&
    (listed.capturedAt === null ||
      (detail.capturedAt !== null && sameInstant(listed.capturedAt, detail.capturedAt))) &&
    (listed.refundedAt === null ||
      (detail.refundedAt !== null && sameInstant(listed.refundedAt, detail.refundedAt)))
  );
}

// ADR-064: a refund reverses the journal. The original top-up remains SETTLED.
// Even a platform reader must prove the credit belongs to this wallet's tenant.
async function postingEvidence(session: WebSession, payment: Payment): Promise<PostingEvidence> {
  const { transactionId, capturedAt } = payment;
  if (!transactionId || !capturedAt) return { originalCredit: null, refundJournal: null };
  const refunded = payment.progress === 'REFUNDED';
  const unverified: PostingEvidence = {
    originalCredit: 'UNVERIFIED',
    refundJournal: refunded ? 'UNVERIFIED' : null,
  };
  // The intent and SETTLED transaction alone cannot attest to the ledger legs.
  if (payment.creditJournal !== 'POSTED') return unverified;
  const result = await fetchTransaction(session, transactionId);
  if (result.kind !== 'OK') return unverified;
  const posting = paymentPosting.safeParse(result.data).data;
  if (!posting || !matchesPosting(payment, posting)) return unverified;
  const credit: VerifiedCredit = {
    originalCredit: 'POSTED',
    verifiedTransactionId: posting.transactionId,
  };
  // Only the owner detail attests to the matching ledger reversal. Neither
  // the history row nor the provider's refund time can supply its posting time.
  const { refundJournalPostedAt, refundedAt } = payment;
  if (
    refunded &&
    payment.refundJournal === 'POSTED' &&
    refundJournalPostedAt &&
    refundedAt &&
    !precedes(refundJournalPostedAt, capturedAt) &&
    !precedes(refundedAt, refundJournalPostedAt)
  ) {
    return { ...credit, refundJournal: 'POSTED', refundJournalPostedAt };
  }
  return { ...credit, refundJournal: refunded ? 'UNVERIFIED' : null };
}

function readFailure(error: unknown): ReadResult<never> {
  if (!(error instanceof GatewayRequestError)) throw error;
  if (error.status === 401 || error.status === 403) return { kind: 'FORBIDDEN' };
  if (error.status === 404) return { kind: 'NOT_FOUND' };
  return { kind: 'UNAVAILABLE', status: error.status, correlationId: error.correlationId };
}

export async function fetchPaymentIntent(
  session: WebSession,
  wallet: PaymentWallet,
  id: string,
  listed?: PaymentRow | ListedPayment,
  reference?: PaymentReference,
): Promise<ReadResult<PaymentDetail>> {
  if (!canRead(session, wallet) || !paymentId.safeParse(id).success) return { kind: 'FORBIDDEN' };
  try {
    const response = await callGateway<unknown>({
      baseUrl: webServerEnv().API_GATEWAY_URL,
      path: `/v1/payment-intents/${encodeURIComponent(id)}`,
      method: 'GET',
      credential: tenantCredential(session),
    });
    const parsed = intent.safeParse(response.data);
    // Progress can change between the two reads. The payment's identity,
    // original amount and creation time cannot.
    if (
      !parsed.success ||
      parsed.data.id !== id ||
      !belongsTo(parsed.data, wallet) ||
      (listed && !agreesWithListing(listed, parsed.data)) ||
      (reference && !matchesReference(parsed.data, reference))
    ) {
      return { kind: 'MALFORMED', correlationId: response.correlationId };
    }
    const { capturedAt, refundedAt, authorizedAt, createdAt, failedAt } = parsed.data;
    const canRecheck =
      parsed.data.canRecheck &&
      parsed.data.progress === 'AUTHORIZED' &&
      failedAt === null &&
      authorizedAt != null &&
      !precedes(authorizedAt, createdAt);
    const evidence = await postingEvidence(session, parsed.data);
    return {
      kind: 'OK',
      data: {
        ...displayRow(parsed.data),
        capturedAt,
        refundedAt,
        ...(canRecheck && { canRecheck: true as const }),
        ...evidence,
      },
    };
  } catch (error) {
    return readFailure(error);
  }
}

// A recheck completes only an existing authorization. It needs neither the
// original top-up form nor its submission key. Sign the terms the user saw,
// keeping amounts and provider references out of the form and the return URL.
export const PAYMENT_RECHECK_FIELD = 'paymentRecheck';
const recheckTarget = z.strictObject({
  walletId,
  paymentId,
  terms: z.string().min(1),
  history: paymentHistoryFields,
  paymentRefresh: z.literal('true').optional(),
});
type RecheckTarget = z.infer<typeof recheckTarget>;
export interface PaymentRecheckForm {
  readonly submissionId: string;
  readonly ticket: string;
}

function recheckPurpose(session: WebSession, submissionId: string): string {
  return requestDigest(session, 'wallet-recheck/v1', {
    submissionId,
    actorId: tokenPerson(session.accessToken)?.actorId,
    roles: [...(sessionRoles(session) ?? [])].sort(),
  });
}

function recheckTerms(session: WebSession, payment: PaymentDetail): string {
  return requestDigest(session, 'wallet-recheck-terms/v1', {
    id: payment.id,
    createdAt: payment.createdAt,
    amountMinor: payment.amountMinor,
  });
}

export function paymentRecheckForm(
  session: WebSession,
  wallet: PaymentWallet,
  payment: PaymentDetail,
  history: PaymentHistoryFields,
  paymentRefresh?: 'true',
): PaymentRecheckForm | undefined {
  if (!canRead(session, wallet) || !payment.canRecheck || payment.progress !== 'AUTHORIZED') {
    return undefined;
  }
  const submissionId = mintSubmissionId(session);
  const ticket = signPayload(
    session,
    recheckPurpose(session, submissionId),
    {
      walletId: wallet.id,
      paymentId: payment.id,
      terms: recheckTerms(session, payment),
      history,
      paymentRefresh,
    },
    HISTORY_TTL_SECONDS,
  );
  return { submissionId, ticket };
}

export function readPaymentRecheck(
  session: WebSession,
  submissionId: unknown,
  ticket: unknown,
): (RecheckTarget & { submissionId: string }) | null {
  if (!financialReader(session) || !isBoundSubmissionId(submissionId, session)) return null;
  const target = verifyPayload(
    session,
    recheckPurpose(session, submissionId),
    ticket,
    recheckTarget,
  );
  return target && { ...target, submissionId };
}

export async function recheckPaymentAuthorization(
  session: WebSession,
  wallet: PaymentWallet,
  target: RecheckTarget & { submissionId: string },
  mayCheckProvider: () => Promise<boolean>,
): Promise<void> {
  if (wallet.id !== target.walletId) return;
  const current = await fetchPaymentIntent(session, wallet, target.paymentId);
  if (
    current.kind !== 'OK' ||
    !current.data.canRecheck ||
    recheckTerms(session, current.data) !== target.terms ||
    !(await mayCheckProvider())
  )
    return;

  // Even a valid acknowledgement is not proof of credit. The redirect reads
  // the owner and the posted journal afresh, including after a lost reply.
  await writeThroughGateway(session, {
    path: `/v1/payment-intents/${encodeURIComponent(target.paymentId)}/recheck`,
    body: { walletId: wallet.id },
    submissionId: target.submissionId,
    unresolvedOn422: true,
    schema: z.strictObject({
      paymentIntentId: z.literal(target.paymentId),
      simulated: z.literal(true),
    }),
    mapping: { paths: {} },
  });
}

const SERVER_ERROR_STATUS = 500;

export function canReadPaymentDetail(history: ReadResult<PaymentPage>): boolean {
  // A filtered row may disappear on settlement, or the list may be down.
  // Keep the independent owner read closed on rejected or inconsistent lists.
  return (
    history.kind === 'OK' ||
    (history.kind === 'UNAVAILABLE' && history.status >= SERVER_ERROR_STATUS)
  );
}

export async function fetchPaymentSelection(
  session: WebSession,
  wallet: PaymentWallet,
  history: ReadResult<PaymentPage>,
  requestedId: unknown,
  reference?: PaymentReference,
): Promise<PaymentSelection | undefined> {
  if (!canReadPaymentDetail(history)) return undefined;
  const id = paymentId.safeParse(requestedId).data;
  if (!id) return undefined;
  const listed =
    history.kind === 'OK'
      ? (pageEvidence.get(history.data) ?? history.data.items).find((row) => row.id === id)
      : undefined;
  const result = await fetchPaymentIntent(session, wallet, id, listed, reference);
  if (
    reference &&
    'transactionId' in reference &&
    result.kind === 'OK' &&
    (result.data.originalCredit !== 'POSTED' ||
      result.data.verifiedTransactionId !== reference.transactionId)
  )
    return undefined;
  return { id, result };
}

export async function fetchPaymentIntents(
  session: WebSession,
  wallet: PaymentWallet,
  cursor?: string,
  filter: 'all' | 'pendingRefund' = 'all',
): Promise<ReadResult<PaymentPage>> {
  if (!canRead(session, wallet) || !paymentId.optional().safeParse(cursor).success)
    return { kind: 'FORBIDDEN' };

  // The list has no hasMore field. Validate the extra row too, then advance
  // from the last visible one so the next page never skips a payment.
  const limit = PAYMENT_PAGE_SIZE + 1;
  const query = new URLSearchParams({ limit: String(limit) });
  if (filter === 'pendingRefund') query.set('pendingRefund', 'true');
  if (cursor) query.set('cursor', cursor);
  try {
    const response = await callGateway<unknown>({
      baseUrl: webServerEnv().API_GATEWAY_URL,
      path: `/v1/payment-intents?${query}`,
      method: 'GET',
      credential: tenantCredential(session),
    });
    const parsed = z.object({ items: z.array(intent).max(limit) }).safeParse(response.data);
    if (!parsed.success) return { kind: 'MALFORMED', correlationId: response.correlationId };
    const { items } = parsed.data;
    const seen = new Set(cursor ? [cursor] : []);
    for (const row of items) {
      if (
        !belongsTo(row, wallet) ||
        seen.has(row.id) ||
        (filter === 'pendingRefund' && !pendingRefund.safeParse(row.progress).success)
      ) {
        return { kind: 'MALFORMED', correlationId: response.correlationId };
      }
      seen.add(row.id);
    }
    return { kind: 'OK', data: paymentPage(items, cursor) };
  } catch (error) {
    // A reversal can remove the boundary while the user is paging.
    if (
      filter === 'pendingRefund' &&
      cursor &&
      error instanceof GatewayRequestError &&
      error.status === 400 &&
      error.problem?.code === 'VALIDATION_FAILED' &&
      error.problem.details?.length === 1 &&
      error.problem.details[0]?.path === 'cursor'
    ) {
      return fetchPaymentIntents(session, wallet, undefined, filter);
    }
    return readFailure(error);
  }
}
