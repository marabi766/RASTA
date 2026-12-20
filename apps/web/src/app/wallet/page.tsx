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
  fetchPaymentIntents,
  fetchPaymentSelection,
  paymentHistoryFilter,
  paymentId,
} from '@/server/payment-intents';
import { mayReadRefundQueue } from '@/server/refund-reconciliation';
import { PAYMENT_REFRESH_FORM_ID, PaymentHistory } from './PaymentHistory';
import { WalletScreen } from './WalletScreen';
import { actingScope } from '@/server/session-organization';
import { pageContext, pageParams } from '@/server/page-context';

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

  const params = await pageParams(session, searchParams);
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
  const topUp = wallet.kind === 'OK' ? await restoreTopUp(session, wallet.data.id) : undefined;

  const context = pageContext(session);
  const screen = (paymentRefreshFormId?: string): JSX.Element => (
    <WalletScreen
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
        wallet.kind === 'OK'
          ? readReleaseFeedback(
              session,
              { surface: 'wallet', target: wallet.data.id },
              params,
              topUp?.kind === 'IDLE',
            )
          : undefined
      }
    />
  );
  if (wallet.kind !== 'OK' || provider.kind !== 'OK' || !provider.data.simulated) {
    return shell(screen());
  }

  const parsed = paymentHistoryFilter.safeParse(params);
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
  const selection = await fetchPaymentSelection(session, wallet.data, payments, params.paymentId);
  // Carry only the validated query field into the next GET. Neither response
  // permits a detail read or establishes a payment outcome.
  const retryPaymentId =
    payments.kind === 'UNAVAILABLE' &&
    (payments.status === REQUEST_TIMEOUT || payments.status === TOO_MANY_REQUESTS)
      ? paymentId.safeParse(params.paymentId).data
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
        selection={selection}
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
