import { redirect } from 'next/navigation';
import type { ReactElement } from 'react';

import { Alert, AppShell, ButtonLink, PageHeader, TopBar } from '@/ui';
import {
  directPaymentReview,
  paymentReturnLink,
  walletFilters,
  type DirectPaymentReview,
} from '@/app/wallet/transaction-navigation';
import { contextHref } from '@/lib/page-context';
import { readSettlementEvidence } from '@/server/settlement-evidence';
import { FLASH_PARAM } from '@/lib/form-fields';
import { DISPUTE_COMMANDS } from '@/lib/transaction-dispute-fields';
import { currentSession } from '@/server/current-session';
import { webServerEnv } from '@/server/env';
import { readFlash } from '@/server/flash';
import { mintDisputeSubmission } from '@/server/dispute-replay';
import { pageContext, pageParamsWithContext } from '@/server/page-context';
import { readRefundTransactionOrigin } from '@/server/return-refund';
import type { WebSession } from '@/server/session';
import { actingScope, sessionAuthority } from '@/server/session-organization';
import { submissionBinding } from '@/server/submission';
import { disputeCommandsFor, fetchTransaction } from '@/server/transactions';
import { PortalSidebar } from '@/app/PortalSidebar';
import { PortalTenantName } from '@/app/PortalTenantName';

import { TransactionDetailScreen } from './TransactionDetailScreen';

const LINK_ERRORS = {
  context: 'این پیوند برای سازمان فعلی معتبر نیست. تراکنش را از فهرست تراکنش‌های کیف پول باز کنید.',
  refund:
    'پیوند بازپرداخت معتبر نیست یا اعتبار آن پایان یافته است. تراکنش را دوباره از درخواست مرجوعی باز کنید.',
};

/**
 * The `/transactions/[id]` route — one transaction and its dispute (EXP-003).
 *
 * The portal checks the session's read authority and economic-service answers 404 for a
 * transaction the caller is not party to, exactly as for a missing one, and the
 * screen renders both the same way. Which dispute forms are drawn is
 * `disputeCommandsFor`'s mirror of what the service would refuse, from the
 * roles **the access token itself** carries for the organization it resolves to
 * (`sessionAuthority`) — the set economic-service decides on, which the
 * membership rows `/v1/users/me` reports can differ from until the token is
 * refreshed (PR 319 review 1, finding 1). UX only; the service decides again.
 *
 * The confirmation after a command is a flash token this session earned for
 * this transaction (`server/flash.ts`), never a query flag.
 */
export const dynamic = 'force-dynamic';

export default async function TransactionPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}): Promise<ReactElement> {
  const { id } = await params;
  const session = await currentSession();
  if (!session) redirect(`/login?returnTo=${encodeURIComponent(`/transactions/${id}`)}`);

  const { kind, params: query } = await pageParamsWithContext(session, searchParams);
  // Both parties can read this transaction. Only the original organization may follow a tagged link.
  if (kind === 'rejected') return renderTransactionPage(session, 'context');
  const origin =
    query.returnOrigin === undefined ? undefined : readRefundTransactionOrigin(session, id, query);
  if (origin === null) return renderTransactionPage(session, 'refund');
  const flash = query[FLASH_PARAM];
  const notice = readFlash(
    session,
    typeof flash === 'string' ? flash : undefined,
    id,
    DISPUTE_COMMANDS,
  );

  const result = await fetchTransaction(session, id);
  const returnHref = result.kind === 'OK' ? origin?.returnHrefFor(result.data) : undefined;
  if (origin && result.kind === 'OK' && !returnHref)
    return renderTransactionPage(session, 'refund');
  const settlementEvidence =
    result.kind === 'OK' ? await readSettlementEvidence(session, result.data) : undefined;

  const context = pageContext(session);
  const filters = query.from === 'wallet' ? walletFilters(query) : undefined;
  const payment =
    filters && query.paymentReturn !== undefined
      ? paymentReturnLink(session, context, id, filters, query.paymentReturn, result)
      : undefined;
  const review =
    !origin && query.paymentReturn === undefined
      ? await directPaymentReview(session, context, id, result, filters, query.paymentRefresh)
      : undefined;
  // Keep the retry tagged even for a bare detail URL. Never replay a flash or arbitrary query.
  const retryHref =
    result.kind === 'UNAVAILABLE'
      ? contextHref(
          context,
          `/transactions/${encodeURIComponent(id)}`,
          origin
            ? { returnOrigin: origin.token }
            : {
                from: filters ? 'wallet' : 'transaction',
                ...filters,
                paymentReturn: payment?.retry,
              },
        )
      : undefined;

  // Only a verified transaction can supply a dispute target.
  const authority = sessionAuthority(session);
  const commands =
    result.kind === 'OK'
      ? disputeCommandsFor(result.data, {
          roles: authority?.roles ?? null,
          organizationId: authority?.organizationId ?? null,
        })
      : [];

  return renderTransactionPage(
    session,
    <TransactionDetailScreen
      result={result}
      context={context}
      retryHref={retryHref}
      settlementEvidence={settlementEvidence}
      commands={commands}
      csrfToken={session.csrfToken}
      mintSubmission={(target) => mintDisputeSubmission(session, target)}
      binding={submissionBinding(session)}
      sessionMaxAgeSeconds={webServerEnv().WEB_SESSION_MAX_AGE_SECONDS}
      notice={notice}
    />,
    payment ?? { href: contextHref(context, '/wallet', filters) },
    settlementEvidence === 'VERIFIED' ? returnHref : undefined,
    review,
  );
}

function renderTransactionPage(
  session: WebSession,
  detail: ReactElement | keyof typeof LINK_ERRORS,
  back: { href: string; selected?: boolean; retry?: string } = { href: '/wallet' },
  returnHref?: string,
  review?: DirectPaymentReview,
): ReactElement {
  return (
    <AppShell
      key={actingScope(session)}
      topBar={
        <TopBar
          organizationName={<PortalTenantName session={session} />}
          logoutCsrfToken={session.csrfToken}
        />
      }
      sidebar={<PortalSidebar session={session} currentHref="/wallet" />}
    >
      <PageHeader
        title="جزئیات تراکنش"
        description={
          typeof detail === 'string'
            ? LINK_ERRORS[detail]
            : 'وضعیت این تراکنش و اعتراض آن، همان‌طور که سامانهٔ مالی ثبت کرده است.'
        }
      />
      <div className="mt-2" dir="rtl">
        {returnHref && (
          <ButtonLink href={returnHref} tone="quiet" referrerPolicy="no-referrer">
            بازگشت به درخواست مرجوعی
          </ButtonLink>
        )}
        {back.selected === false && !back.retry && (
          <Alert>پیوند بازگشت به پرداخت معتبر نیست. پرداخت را دوباره از سوابق انتخاب کنید.</Alert>
        )}
        <ButtonLink href={back.href} tone="quiet" referrerPolicy="no-referrer">
          {back.selected === undefined
            ? 'بازگشت به کیف پول و تراکنش‌ها'
            : back.selected
              ? 'بازگشت به همین پرداخت'
              : 'بازگشت به سوابق پرداخت'}
        </ButtonLink>
        {review && (
          <div className="mt-2">
            <Alert tone={review.kind === 'MATCHED' ? 'info' : 'warning'}>
              ثبت افزایش موجودی در دفتر کل به‌تنهایی وضعیت پرداخت یا بازپرداخت در درگاه
              شبیه‌سازی‌شده را مشخص نمی‌کند.
              {review.kind === 'UNVERIFIED' && ' تطبیق این تراکنش با پرداخت فعلاً ممکن نیست.'}
            </Alert>
            <ButtonLink href={review.href} tone="secondary" referrerPolicy="no-referrer">
              {review.kind === 'MATCHED'
                ? 'بررسی پرداخت و بازپرداخت'
                : 'تلاش دوباره برای بررسی پرداخت'}
            </ButtonLink>
          </div>
        )}
      </div>
      {typeof detail !== 'string' && <div className="mt-4">{detail}</div>}
    </AppShell>
  );
}
