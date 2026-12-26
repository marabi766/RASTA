import { redirect } from 'next/navigation';
import type { JSX } from 'react';
import { Alert, AppShell, ButtonLink, ErrorState, TopBar } from '@/ui';
import { currentSession } from '@/server/current-session';
import {
  fetchHolds,
  fetchPaymentProvider,
  fetchTransactions,
  fetchUnresolvedPaymentIntents,
  fetchWallet,
  type TransactionListQuery,
} from '@/server/wallet';
import { readReleaseFeedback } from '@/server/release-feedback';
import { restoreTopUp } from '@/server/top-up-request';
import { PortalSidebar } from '@/app/PortalSidebar';
import { PortalTenantName } from '@/app/PortalTenantName';
import {
  canReadPaymentDetail,
  fetchPaymentIntents,
  fetchPaymentSelection,
  paymentHistoryFilter,
  paymentId,
} from '@/server/payment-intents';
import { fetchRefundPaymentTarget, mayReadRefundQueue } from '@/server/refund-reconciliation';
import { PAYMENT_REFRESH_FORM_ID, PaymentHistory } from './PaymentHistory';
import { WalletScreen } from './WalletScreen';
import { actingScope } from '@/server/session-organization';
import { pageContext, pageParamsWithContext } from '@/server/page-context';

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

  const page = await pageParamsWithContext(session, searchParams);
  const { kind: scope, params } = page;
  const query: TransactionListQuery = {
    status: one(params.status),
    transactionType: one(params.transactionType),
    cursor: one(params.cursor),
  };

  const wallet = await fetchWallet(session);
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

  const [transactions, provider] = await Promise.all([
    fetchTransactions(session, query),
    fetchPaymentProvider(session),
  ]);
  const parsed = paymentHistoryFilter.safeParse(params);
  const simulated = provider.kind === 'OK' && provider.data.simulated;
  const fromReview = params.refundSelection !== undefined;
  const review =
    fromReview && wallet.kind === 'OK' && simulated && parsed.success
      ? await fetchRefundPaymentTarget(session, page)
      : null;
  const requestedId = fromReview ? review?.paymentId : params.paymentId;
  // A stale link must not offer a fresh submission in the new organization.
  // On a payment return, keep the hold intact until disclosure is confirmed.
  const topUp =
    wallet.kind === 'OK' &&
    scope !== 'rejected' &&
    (simulated || (!fromReview && params.paymentId === undefined))
      ? await restoreTopUp(session, wallet.data.id)
      : undefined;

  const selected = paymentId.safeParse(requestedId).data;
  const paymentCursor = paymentId.optional().safeParse(params.paymentCursor);
  const providerRetry =
    wallet.kind === 'OK' &&
    provider.kind === 'UNAVAILABLE' &&
    (provider.status >= SERVER_ERROR ||
      provider.status === REQUEST_TIMEOUT ||
      provider.status === TOO_MANY_REQUESTS) &&
    selected &&
    parsed.success &&
    paymentCursor.success
      ? {
          paymentId: selected,
          paymentCursor: paymentCursor.data,
          mode: parsed.data,
          refreshRequested: params.paymentRefresh === 'true',
        }
      : undefined;

  const context = pageContext(session);
  const screen = (paymentRefreshFormId?: string): JSX.Element => (
    <WalletScreen
      scopeRejected={scope === 'rejected'}
      providerRetry={providerRetry}
      paymentRefreshFormId={paymentRefreshFormId}
      showReconciliation={mayReadRefundQueue(session)}
      wallet={wallet}
      holds={holds}
      transactions={transactions}
      provider={provider}
      query={{ ...query, context }}
      csrfToken={session.csrfToken}
      submissionId={topUp?.submissionId ?? ''}
      topUpState={topUp}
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
  if (fromReview && !review) {
    return shell(
      <>
        {screen()}
        <section dir="rtl" id="payment-history">
          <Alert>اطلاعات پرداخت این پرونده در دسترس نیست.</Alert>
        </section>
      </>,
    );
  }
  if (wallet.kind !== 'OK' || !simulated) {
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
  const cursor = one(params.paymentCursor);
  const payments =
    filter === 'unresolved'
      ? await fetchUnresolvedPaymentIntents(session, wallet.data, cursor)
      : await fetchPaymentIntents(session, wallet.data, cursor, filter);
  const selection = await fetchPaymentSelection(session, wallet.data, payments, requestedId);
  // Carry only the validated query field into the next GET. Neither response
  // permits a detail read or establishes a payment outcome.
  const retryPaymentId =
    payments.kind === 'UNAVAILABLE' &&
    (payments.status === REQUEST_TIMEOUT || payments.status === TOO_MANY_REQUESTS)
      ? selected
      : undefined;
  // A held submission has no payment ID. Recheck only the user's selection,
  // never infer a match from the amount or release the hold based on a read.
  const refreshPaymentId =
    selection?.result.kind === 'OK' || selection?.result.kind === 'UNAVAILABLE'
      ? selection.id
      : retryPaymentId;
  return shell(
    <>
      {screen(refreshPaymentId ? PAYMENT_REFRESH_FORM_ID : undefined)}
      <PaymentHistory
        result={payments}
        offerLookup={
          topUp?.kind === 'HELD' &&
          !fromReview &&
          requestedId === undefined &&
          paymentCursor.success &&
          canReadPaymentDetail(payments)
        }
        selection={selection}
        review={review ?? undefined}
        refreshPaymentId={refreshPaymentId}
        retryCursor={payments.kind === 'UNAVAILABLE' ? cursor : undefined}
        transactions={transactions.kind === 'OK' ? query : {}}
        context={context}
        mode={filter}
        refreshRequested={params.paymentRefresh === 'true'}
        restarted={filter !== 'all' && !!cursor && payments.kind === 'OK' && !payments.data.cursor}
      />
    </>,
  );
}
