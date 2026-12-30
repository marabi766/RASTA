import { redirect } from 'next/navigation';
import type { JSX } from 'react';
import { z } from 'zod';
import { contextHref } from '@/lib/page-context';
import { Alert, AppShell, ButtonLink, ErrorState, TopBar } from '@/ui';
import { currentSession } from '@/server/current-session';
import {
  pageContext,
  pageParamsWithContext,
  type PageParams,
  type PageParamsResult,
} from '@/server/page-context';
import { tokenPerson } from '@/server/realm-roles';
import type { WebSession } from '@/server/session';
import { actingScope, sessionRoles } from '@/server/session-organization';
import { signPayload, verifyPayload } from '@/server/signed-payload';
import { requestDigest } from '@/server/unresolved-request';
import {
  fetchHolds,
  fetchPaymentProvider,
  fetchWalletTransactions,
  fetchUnresolvedPaymentIntents,
  fetchWallet,
  readTopUpReference,
  type ReadResult,
} from '@/server/wallet';
import { readReleaseFeedback } from '@/server/release-feedback';
import { restoreTopUp } from '@/server/top-up-request';
import { PortalSidebar } from '@/app/PortalSidebar';
import { PortalTenantName } from '@/app/PortalTenantName';
import {
  canReadPaymentDetail,
  fetchPaymentIntents,
  fetchPaymentSelection,
  paymentTransactionLinks,
  paymentHistoryFilter,
  paymentHistoryNavigation,
  paymentId,
  paymentRecheckForm,
  type PaymentPosting,
} from '@/server/payment-intents';
import {
  fetchRefundPaymentTarget,
  mayReadRefundQueue,
  paymentRefundCaseLinks,
} from '@/server/refund-reconciliation';
import {
  readWalletHoldOrders,
  readWalletRefundReview,
  walletOrderReviews,
} from '@/server/wallet-return';
import {
  OrderRefundReview,
  PaymentHistory,
  reconcilePaymentHistory,
  refundCaseTargets,
  selectedDetail,
} from './PaymentHistory';
import {
  paymentHistoryParams,
  paymentSelectionHistory,
  REVERSAL_VIEW,
  walletFilters,
  walletListFields,
  type PaymentContext,
} from './transaction-navigation';
import { WalletScreen, type WalletScreenProps } from './WalletScreen';
import {
  readWalletOrigin,
  restoreWalletPage,
  walletQueueOrigin,
} from './reconciliation/wallet-origin';

/**
 * The `/wallet` route — کیف پول و تراکنش (docs/16 § ۱۶٫۶, role
 * `ORGANIZATION_ADMIN`).
 *
 * **No role check here**, matching every other write-carrying screen in this
 * portal: hiding a control is not a security control (`docs/16 § ۱۶٫۱۱`).
 * economic-service decides who may see this wallet and who may top it up; a
 * refusal from it is rendered as an outcome, not guarded against a second
 * time here.
 */
export const dynamic = 'force-dynamic';

const REQUEST_TIMEOUT = 408;
const TOO_MANY_REQUESTS = 429;
const SERVER_ERROR = 500;
const WALLET_RETRY_TTL_SECONDS = 15 * 60;

// The ordinary page tag follows the organization. A retry also belongs to
// the same login, actor and roles. Only the expiry is visible in the seal.
function walletRetryPurpose(session: WebSession, fields: PageParams): string {
  return requestDigest(session, 'wallet-payment-retry/v1', {
    actorId: tokenPerson(session.accessToken)?.actorId,
    roles: [...(sessionRoles(session) ?? [])].sort(),
    fields,
  });
}

function readWalletRetry(session: WebSession, page: PageParamsResult): PageParamsResult {
  const { walletRetry, ...fields } = page.params;
  if (walletRetry === undefined) return page;
  return verifyPayload(session, walletRetryPurpose(session, fields), walletRetry, z.object({}))
    ? { kind: 'valid', params: fields }
    : { kind: 'rejected', params: {} };
}

function retryableRead(status: number): boolean {
  return status >= SERVER_ERROR || status === REQUEST_TIMEOUT || status === TOO_MANY_REQUESTS;
}

function one(value: string | string[] | undefined): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export default async function WalletPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}): Promise<JSX.Element> {
  const session = await currentSession();
  if (!session) redirect('/login?returnTo=/wallet');

  const scoped = await pageParamsWithContext(session, searchParams);
  const request = readWalletOrigin(session, readWalletRetry(session, scoped));
  const wallet = await fetchWallet(session);
  const page = restoreWalletPage(request, wallet.kind === 'OK' ? wallet.data.id : undefined);
  const { kind: scope, params } = page;
  const holds =
    wallet.kind === 'OK'
      ? await fetchHolds(session, wallet.data.id, undefined, wallet.data.currency)
      : wallet;
  const shell = (content: JSX.Element): JSX.Element => (
    <AppShell
      key={actingScope(session)}
      topBar={
        <TopBar
          organizationName={
            holds.kind === 'MALFORMED' ? 'سازمان فعال' : <PortalTenantName session={session} />
          }
          logoutCsrfToken={session.csrfToken}
        />
      }
      sidebar={<PortalSidebar session={session} currentHref="/wallet" />}
    >
      {content}
    </AppShell>
  );

  // A contract mismatch on either read invalidates the whole view. Stop before
  // requesting any more data or looking up a pending payment for this wallet.
  if (holds.kind === 'MALFORMED') {
    return shell(
      <ErrorState
        title="اطلاعات کیف پول قابل تأیید نیست"
        code="CONTRACT_MISMATCH"
        correlationId={holds.correlationId}
      />,
    );
  }

  // An order reversal is not a top-up refund. Never restore a submission or
  // fall through to a different payment when this selection cannot be read.
  if (params.walletRefund !== undefined) {
    const disclosure = wallet.kind === 'OK' ? await fetchPaymentProvider(session) : null;
    const review =
      wallet.kind === 'OK' && disclosure?.kind === 'OK' && disclosure.data.simulated
        ? await readWalletRefundReview(session, wallet.data, params)
        : null;
    return shell(<OrderRefundReview review={review} />);
  }

  const { cursor: transactionCursor, transactionTrail, ...selectionParams } = params;
  const [transactionList, provider] = await Promise.all([
    fetchWalletTransactions(session, wallet, {
      status: one(params.status),
      transactionType: one(params.transactionType),
      cursor: transactionCursor,
      transactionTrail,
    }),
    fetchPaymentProvider(session),
  ]);
  const { query, transactions } = transactionList;
  const requestedFilter = paymentHistoryFilter.safeParse(params);
  // Only an absent cursor means the first page. Never trim a position or
  // collapse repeated values before deciding whether a selection is safe.
  const paymentCursor = paymentId.optional().safeParse(params.paymentCursor);
  const simulated = provider.kind === 'OK' && provider.data.simulated;
  const canShowHistory = wallet.kind === 'OK' && simulated;
  const fromPosting = params.paymentTransactionId !== undefined;
  const fromReview =
    page.rejectedRefundCase === true ||
    params.refundCase !== undefined ||
    params.refundSelection !== undefined;
  // Keep the sealed case's strict query intact. Only a verified position
  // from a successful wallet read belongs to the separate transaction list.
  const reviewPage =
    params.refundCase !== undefined && query.transactionTrail && transactions.kind === 'OK'
      ? { ...page, params: selectionParams }
      : page;
  const review =
    fromReview && !fromPosting && canShowHistory && requestedFilter.success && paymentCursor.success
      ? await fetchRefundPaymentTarget(session, reviewPage)
      : null;
  // Only an owner-confirmed case can restore a position. Its original
  // trail is checked against the active wallet again below.
  const { paymentCursor: cursor, paymentTrail } = review?.history ?? {
    paymentCursor: paymentCursor.data,
    paymentTrail: params.paymentTrail,
  };
  const parsed = review?.history ? paymentHistoryFilter.safeParse(review.history) : requestedFilter;
  const requestedId = fromPosting ? undefined : fromReview ? review?.paymentId : params.paymentId;
  // A stale link must not offer a fresh submission in the new organization.
  // On a payment return, keep the hold intact until disclosure is confirmed.
  const topUp =
    wallet.kind === 'OK' &&
    scope !== 'rejected' &&
    (simulated || (!fromPosting && !fromReview && params.paymentId === undefined))
      ? await restoreTopUp(session, wallet.data.id)
      : undefined;

  const selected = paymentId.safeParse(requestedId).data;
  // A retry can carry the requested view. Only fresh posting evidence can open it.
  const requestedView: PaymentContext['paymentView'] =
    params.paymentView === REVERSAL_VIEW ? REVERSAL_VIEW : undefined;
  // An identical GET with a fragment can stay in the current document.
  // Alternate a UI-only flag so each recheck reads the wallet again.
  const paymentRefresh = params.paymentRefresh === 'true' ? undefined : 'true';
  const retryWallet = wallet.kind === 'UNAVAILABLE' && retryableRead(wallet.status);
  const retryProvider = provider.kind === 'UNAVAILABLE' && retryableRead(provider.status);
  let paymentRetry: WalletScreenProps['paymentRetry'];
  if (
    selected &&
    parsed.success &&
    paymentCursor.success &&
    ((retryWallet && (simulated || retryProvider)) || (wallet.kind === 'OK' && retryProvider))
  ) {
    // Neither history trail can be verified without the owner's wallet ID.
    const position =
      wallet.kind === 'OK'
        ? paymentHistoryNavigation(session, wallet.data, parsed.data, { cursor }, paymentTrail)
            .current
        : { paymentCursor: cursor };
    const fields = {
      ...(wallet.kind === 'OK' ? walletListFields(query) : walletFilters(query)),
      ...paymentHistoryParams(parsed.data, position),
      paymentId: selected,
      paymentView: requestedView,
      paymentRefresh,
    };
    // Keep the binding if the wallet recovers before the provider does.
    const walletRetry =
      retryWallet || scoped.params.walletRetry !== undefined
        ? signPayload(session, walletRetryPurpose(session, fields), {}, WALLET_RETRY_TTL_SECONDS)
        : undefined;
    paymentRetry = {
      target: retryWallet ? 'wallet' : 'provider',
      fields: { ...fields, walletRetry },
    };
  }

  const context = pageContext(session);
  const showReconciliation = mayReadRefundQueue(session);
  const holdOrders =
    scope !== 'rejected' && simulated && wallet.kind === 'OK' && holds.kind === 'OK'
      ? await readWalletHoldOrders(
          session,
          wallet.data,
          holds.data,
          transactions.kind === 'OK' ? transactions.data : undefined,
        )
      : undefined;
  const orderReviews =
    scope !== 'rejected' && simulated && wallet.kind === 'OK' && transactions.kind === 'OK'
      ? await walletOrderReviews(session, wallet.data, transactions.data)
      : undefined;
  const screen = (
    paymentTransactions?: readonly string[],
    reference?: ReadResult<string>,
    paymentContext?: PaymentContext,
    selectedPosting?: PaymentPosting,
  ): JSX.Element => (
    <WalletScreen
      scopeRejected={scope === 'rejected'}
      paymentRetry={paymentRetry}
      topUpRecheck={
        topUp
          ? {
              context,
              paymentRefresh,
              retryReference:
                reference?.kind === 'MALFORMED' ||
                (reference?.kind === 'UNAVAILABLE' && retryableRead(reference.status)),
            }
          : undefined
      }
      showReconciliation={showReconciliation}
      walletOrigin={
        showReconciliation && scope === 'valid' && wallet.kind === 'OK' && paymentContext
          ? walletQueueOrigin(
              session,
              wallet.data.id,
              transactions.kind === 'OK' ? query : {},
              paymentContext,
            )
          : undefined
      }
      wallet={wallet}
      holds={holds}
      holdOrders={holdOrders}
      transactions={transactions}
      transactionNavigation={transactionList.navigation(selectedPosting)}
      paymentContext={paymentContext}
      paymentTransactions={paymentTransactions}
      orderReviews={orderReviews}
      provider={provider}
      query={{ ...query, context }}
      csrfToken={session.csrfToken}
      submissionId={topUp?.submissionId ?? ''}
      topUpState={
        topUp?.kind === 'HELD' && reference?.kind === 'OK'
          ? { ...topUp, paymentIntentId: reference.data }
          : topUp
      }
      releaseOutcome={
        wallet.kind === 'OK' && topUp
          ? readReleaseFeedback(
              session,
              { surface: 'wallet', target: wallet.data.id },
              params,
              topUp.kind === 'IDLE',
            )
          : undefined
      }
    />
  );
  const invalidCursor = canShowHistory && parsed.success && !paymentCursor.success;
  if (invalidCursor || (fromReview && !review)) {
    const restart = invalidCursor ? paymentHistoryParams(parsed.data) : {};
    return shell(
      <>
        {screen()}
        <section dir="rtl" id="payment-history">
          <Alert>
            {fromReview
              ? 'اطلاعات پرداخت این پرونده در دسترس نیست.'
              : 'پیوند صفحهٔ سوابق پرداخت معتبر نیست.'}
          </Alert>
          <ButtonLink
            tone="secondary"
            href={contextHref(context, '/wallet#payment-history', restart)}
          >
            نمایش سوابق از ابتدا
          </ButtonLink>
        </section>
      </>,
    );
  }
  if (!canShowHistory) {
    return shell(screen());
  }

  if (!parsed.success) {
    return shell(
      <>
        {screen()}
        <section id="payment-history">
          <Alert>فیلتر سوابق پرداخت معتبر نیست</Alert>
          <ButtonLink tone="secondary" href="/wallet#payment-history">
            نمایش همهٔ سوابق
          </ButtonLink>
        </section>
      </>,
    );
  }
  const filter = parsed.data;
  const payments =
    filter === 'unresolved'
      ? await fetchUnresolvedPaymentIntents(session, wallet.data, cursor)
      : await fetchPaymentIntents(session, wallet.data, cursor, filter);
  // Only accept one selector and an exact ID from a freshly scoped page.
  const postingId =
    typeof params.paymentTransactionId === 'string' && params.paymentId === undefined && !fromReview
      ? params.paymentTransactionId
      : undefined;
  const { postings, posting } =
    scope === 'rejected' ? {} : await transactionList.paymentPostings(payments, filter, postingId);
  const selection = await fetchPaymentSelection(
    session,
    wallet.data,
    payments,
    posting?.paymentId ?? requestedId,
    posting ?? review?.caseTarget,
  );
  // Carry only the validated query field into the next GET. Neither response
  // permits a detail read or establishes a payment outcome.
  const retryPaymentId =
    payments.kind === 'UNAVAILABLE' &&
    (payments.status === REQUEST_TIMEOUT || payments.status === TOO_MANY_REQUESTS)
      ? selected
      : undefined;
  // Only the history panel's own refresh may retry an unconfirmed selection.
  const refreshPaymentId =
    selection?.result.kind === 'OK' || selection?.result.kind === 'UNAVAILABLE'
      ? selection.id
      : retryPaymentId;
  // fetchPaymentSelection withholds transaction-linked details until the credit
  // is verified. Keep the scoped transaction so each GET rechecks its reference.
  const refreshSelection =
    posting && (!selection || refreshPaymentId)
      ? { paymentTransactionId: posting.transactionId }
      : refreshPaymentId
        ? (review?.fields ?? { paymentId: refreshPaymentId })
        : undefined;
  const history = reconcilePaymentHistory(payments, filter, selection);
  // Rebuild the link from the sealed hold after every reload, even when the
  // initial response never arrived. A rejected read cannot supply a reference.
  const heldReference =
    topUp?.kind === 'HELD' &&
    canReadPaymentDetail(history) &&
    (!selection || selection.result.kind === 'OK')
      ? await readTopUpReference(
          session,
          wallet.data.id,
          topUp.submissionId,
          topUp.values.amountMinor,
        )
      : undefined;
  const navigation = paymentHistoryNavigation(
    session,
    wallet.data,
    filter,
    history.kind === 'OK'
      ? history.data
      : { cursor: history.kind === 'UNAVAILABLE' ? cursor : undefined },
    paymentTrail,
  );
  const detail = selectedDetail(selection);
  const reviewingHeldTopUp =
    topUp?.kind === 'HELD' &&
    heldReference?.kind === 'OK' &&
    detail?.id === heldReference.data &&
    detail.amountMinor === topUp.values.amountMinor;
  const source = detail ? refreshSelection : undefined;
  const paymentContext: PaymentContext = {
    ...paymentSelectionHistory(paymentHistoryParams(filter, navigation.current), source),
    ...source,
    paymentView: detail?.refundJournal === 'POSTED' ? requestedView : undefined,
  };
  const direct = !fromPosting && !fromReview ? detail : undefined;
  const recheck =
    history.kind === 'OK' && direct && (topUp?.kind === 'IDLE' || reviewingHeldTopUp)
      ? paymentRecheckForm(
          session,
          wallet.data,
          direct,
          paymentHistoryParams(filter, navigation.current),
          paymentRefresh,
        )
      : undefined;
  const targets = scope !== 'rejected' ? refundCaseTargets(history, direct) : undefined;
  const caseLinks =
    targets &&
    paymentRefundCaseLinks(
      session,
      targets.rows,
      paymentHistoryParams(filter, navigation.current),
      {
        walletId: wallet.data.id,
        page: payments.kind === 'OK' ? payments.data : undefined,
        selection,
      },
    );
  return shell(
    <>
      {screen(
        paymentTransactionLinks(postings, selection, posting),
        heldReference,
        paymentContext,
        detail ? posting : undefined,
      )}
      <PaymentHistory
        session={session}
        result={history}
        caseLinks={caseLinks}
        selectedCaseHref={targets?.offPageId && caseLinks?.get(targets.offPageId)}
        offerLookup={
          topUp?.kind === 'HELD' &&
          heldReference?.kind === 'NOT_FOUND' &&
          !fromReview &&
          !fromPosting &&
          requestedId === undefined &&
          canReadPaymentDetail(payments)
        }
        selection={selection}
        recheck={recheck}
        reviewingHeldTopUp={reviewingHeldTopUp}
        postingUnavailable={fromPosting && !selection}
        review={review ?? undefined}
        refreshSelection={refreshSelection}
        navigation={navigation}
        transactions={transactions.kind === 'OK' ? query : {}}
        context={context}
        mode={filter}
        paymentRefresh={paymentRefresh}
        showReversal={requestedView === REVERSAL_VIEW}
        restarted={filter !== 'all' && !!cursor && payments.kind === 'OK' && !payments.data.cursor}
      />
    </>,
  );
}
