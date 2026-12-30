import { redirect } from 'next/navigation';
import type { JSX } from 'react';
import { ContextField } from '@/app/ContextField';
import { DemoModeNotice } from '@/app/DemoModeNotice';
import { PortalSidebar } from '@/app/PortalSidebar';
import { PortalTenantName } from '@/app/PortalTenantName';
import { formatJalaliDateTime, toPersianDigits } from '@/lib/format';
import { contextHref } from '@/lib/page-context';
import { currentSession } from '@/server/current-session';
import { fetchDemoMode, type DemoMode } from '@/server/demo-mode';
import { pageContext, pageParamsWithContext, type PageParamsResult } from '@/server/page-context';
import { fetchPaymentIntent, type PaymentDetail } from '@/server/payment-intents';
import { readWalletOrigin } from './wallet-origin';
import {
  ALL_PROPOSALS,
  QUEUE_TRAIL_DEPTH,
  fetchPaymentRefundCase,
  fetchRefundQueue,
  proposalOffer,
  readQueueTrail,
  paymentRequeueOffer,
  reconciliationOffer,
  refundKind,
  refundQueuePaymentFields,
  signQueueTrail,
  type PaymentRefundCase,
  type RefundDetail,
  type RefundHistory,
  type RefundQueue,
} from '@/server/refund-reconciliation';
import { actingScope } from '@/server/session-organization';
import { fetchWallet, type ReadResult } from '@/server/wallet';
import {
  Alert,
  AppShell,
  Button,
  ButtonLink,
  EmptyState,
  ErrorState,
  Identifier,
  NoAccessState,
  PageHeader,
  Section,
  StatusBadge,
  TableScroll,
  TopBar,
} from '@/ui';
import { walletReversalHref, walletReviewHref } from '../transaction-navigation';
import { PaymentEvidence, ReconciliationForm } from './RequeueForm';

export const dynamic = 'force-dynamic';

const KIND_LABELS = {
  REFUND: 'بازپرداخت پس از واریز به کیف پول',
  UNCREDITED_REFUND: 'بازپرداخت بدون واریز به کیف پول',
} as const;
const TITLE = 'صف رسیدگی به بازپرداخت‌ها';
const PATH = '/wallet/reconciliation';
const RETRYABLE_READ_STATUSES = new Set([408, 429, 500, 502, 503, 504]);
const DETAIL_HEADING = 'refund-detail';
const PROVIDER_CLAIM: Record<RefundDetail['proposals'][number]['providerOutcome'], string> = {
  REFUNDED: 'ارائه‌دهنده وجه را بازپرداخت کرده است',
  DECLINED: 'ارائه‌دهنده درخواست بازپرداخت را رد کرده است',
  NOT_REACHED: 'درخواست بازپرداخت به ارائه‌دهنده نرسیده است',
};

function LocalTime({ instant }: { instant: string }): JSX.Element {
  return <time dateTime={instant}>{formatJalaliDateTime(instant)}</time>;
}

function PaymentDisclosure({ mode }: { mode: DemoMode }): JSX.Element {
  return (
    <>
      <DemoModeNotice mode={mode} />
      {mode === 'UNKNOWN' && (
        <p role="status" className="text-sm text-content-muted">
          وضعیت شبیه‌سازی پرداخت مشخص نیست.
        </p>
      )}
    </>
  );
}

function ReconciliationHistory({
  action,
  detail,
  pendingOnly,
  historyHref,
  paymentLink,
}: {
  detail: RefundHistory;
  pendingOnly: boolean;
  action: JSX.Element | null;
  historyHref?: string;
  paymentLink?: JSX.Element;
}): JSX.Element {
  const hasPriorProposals =
    detail.earlierRejections.length > 0 ||
    detail.proposals.some(({ status }) => status === 'REJECTED');
  return (
    <Section
      headingId={action === null ? 'refund-case-history' : DETAIL_HEADING}
      actions={
        (historyHref || paymentLink) && (
          <div className="flex flex-wrap gap-2">
            {historyHref && (
              <ButtonLink tone="secondary" href={historyHref}>
                {pendingOnly ? 'مشاهدهٔ همهٔ پیشنهادها' : 'بازگشت به پیشنهاد در انتظار تأیید'}
              </ButtonLink>
            )}
            {paymentLink}
          </div>
        )
      }
      title={
        <>
          {pendingOnly ? 'پیشنهاد در انتظار تأیید برای پرداخت' : 'سابقهٔ پیشنهادها برای پرداخت'}{' '}
          <Identifier>{detail.paymentIntentId}</Identifier>
        </>
      }
      description={
        action === null
          ? 'این سابقه فقط برای مشاهده است.'
          : historyHref
            ? 'فقط پیشنهاد در انتظار تأیید قابل رسیدگی است. پیشنهادهای ردشده فقط برای مشاهده‌اند.'
            : 'اقدام‌های این صفحه فقط برای نوبت فعلی ارجاع هستند.'
      }
    >
      {(detail.proposals.length > 0 || detail.earlierRejections.length > 0) && (
        <p className="text-sm">
          نتیجهٔ گزارش‌شده بر پایهٔ شواهد هر پیشنهاد است و به معنی تأیید تسویه نیست.
        </p>
      )}
      {historyHref && !pendingOnly && !hasPriorProposals && (
        <p className="text-sm text-content-muted">برای این مورد پیشنهاد قبلی ثبت نشده است.</p>
      )}
      {!pendingOnly && <h3 className="font-semibold">پیشنهادهای نوبت فعلی</h3>}
      {detail.proposals.length === 0 ? (
        <p>برای این نوبت ارجاع پیشنهادی ثبت نشده است.</p>
      ) : (
        <ol className="divide-y divide-border text-sm">
          {detail.proposals.map(({ status, providerOutcome, proposedAt, decidedAt }, index) => (
            <li key={index} className="flex flex-wrap items-center gap-3 py-3">
              <StatusBadge
                status={status}
                label={status === 'PENDING_APPROVAL' ? 'در انتظار تأیید' : 'پیشنهاد رد شده'}
              />
              <span className="font-medium">
                طبق ادعای پیشنهاددهنده، {PROVIDER_CLAIM[providerOutcome]}.
              </span>
              <span>
                زمان پیشنهاد <LocalTime instant={proposedAt} />
              </span>
              {decidedAt && (
                <span>
                  زمان تصمیم <LocalTime instant={decidedAt} />
                </span>
              )}
            </li>
          ))}
        </ol>
      )}
      {action}
      {detail.earlierRejections.length > 0 && (
        <div className="space-y-2 border-t border-border pt-3 text-sm">
          <h3 className="font-semibold">پیشنهادهای ردشده در ارجاع‌های قبلی</h3>
          <ol className="divide-y divide-border">
            {detail.earlierRejections.map(({ providerOutcome, decidedAt }, index) => (
              <li key={index} className="flex flex-wrap items-center gap-3 py-3">
                <span>طبق ادعای پیشنهاددهنده، {PROVIDER_CLAIM[providerOutcome]}.</span>
                <span>
                  زمان تصمیم <LocalTime instant={decidedAt} />
                </span>
              </li>
            ))}
          </ol>
        </div>
      )}
      <div className="space-y-2 border-t border-border pt-3 text-sm">
        <h3 className="font-semibold">سابقهٔ بازگشت به صف بررسی</h3>
        {detail.requeuedAt.length === 0 ? (
          <p>برای این مورد بازگشتی به صف ثبت نشده است.</p>
        ) : (
          <>
            <p>
              این مورد پیش از ارجاع فعلی {toPersianDigits(String(detail.requeuedAt.length))} بار به
              صف بررسی بازگشته است.
            </p>
            <ol className="list-inside list-disc space-y-1">
              {detail.requeuedAt.map((instant, index) => (
                <li key={index}>
                  <LocalTime instant={instant} />
                </li>
              ))}
            </ol>
          </>
        )}
      </div>
    </Section>
  );
}

function Queue({
  action,
  result,
  mode,
  context,
  walletOrigin,
  queueTrail,
  cursor,
  selection,
  paymentLink,
  kind,
  awaitingReview,
  showHistory,
}: {
  result: RefundQueue;
  mode: DemoMode;
  context: string;
  walletOrigin: string | undefined;
  queueTrail: string | undefined;
  cursor: string | undefined;
  selection: string | undefined;
  paymentLink: JSX.Element | undefined;
  kind: keyof typeof KIND_LABELS | undefined;
  awaitingReview: boolean;
  showHistory: boolean;
  action: JSX.Element | null;
}): JSX.Element {
  const queueParams = {
    queueTrail,
    walletOrigin,
    awaitingReview: awaitingReview ? 'true' : undefined,
    kind,
    cursor,
  };
  switch (result.kind) {
    case 'FORBIDDEN':
      return <NoAccessState />;
    case 'STALE':
      return (
        <EmptyState
          title="این صفحه از صف دیگر معتبر نیست"
          description="برای دیدن موارد فعلی سازمان فعال، صف را از ابتدا بخوانید."
        />
      );
    case 'UNAVAILABLE':
    case 'MALFORMED':
      return (
        <>
          <ErrorState
            title={
              showHistory ? 'دریافت سابقهٔ پیشنهادها ممکن نشد' : 'دریافت صف بازپرداخت‌ها ممکن نشد'
            }
            correlationId={result.correlationId}
            code={result.kind === 'MALFORMED' ? 'CONTRACT_MISMATCH' : `UPSTREAM_${result.status}`}
          />
          {showHistory && (
            <ButtonLink tone="secondary" href={contextHref(context, PATH, queueParams)}>
              بازگشت به صف در انتظار تأیید
            </ButtonLink>
          )}
        </>
      );
    case 'OK':
      return (
        <>
          <PaymentDisclosure mode={mode} />
          {result.detail && (
            <ReconciliationHistory
              action={action}
              detail={result.detail}
              pendingOnly={awaitingReview && !showHistory}
              historyHref={
                awaitingReview && selection
                  ? contextHref(context, `${PATH}#${DETAIL_HEADING}`, {
                      ...queueParams,
                      selection,
                      history: showHistory ? undefined : ALL_PROPOSALS,
                    })
                  : undefined
              }
              paymentLink={paymentLink}
            />
          )}
          {result.detail && cursor && (
            <div dir="rtl" className="flex flex-wrap items-center gap-3">
              <ButtonLink
                tone="secondary"
                href={contextHref(context, PATH, queueParams)}
                target="_blank"
                rel="noopener noreferrer"
              >
                ادامهٔ رسیدگی در زبانهٔ جدید
              </ButtonLink>
              <p className="text-sm text-content-muted">
                صف با همین فیلترها تازه می‌شود. پرونده و نتیجهٔ بررسی در این زبانه می‌مانند.
              </p>
            </div>
          )}
          {result.items.length === 0 ? (
            <EmptyState
              title={
                awaitingReview
                  ? 'در این صفحه پیشنهادی در انتظار تأیید نیست'
                  : 'در این صفحه موردی برای رسیدگی وجود ندارد'
              }
            />
          ) : (
            <TableScroll label={TITLE}>
              <table dir="rtl" className="w-full text-start text-sm">
                <thead>
                  <tr>
                    {[
                      'شناسهٔ پرداخت',
                      'نوع بازپرداخت',
                      'تعداد تلاش‌ها',
                      'زمان ارجاع',
                      'رسیدگی',
                    ].map((title) => (
                      <th scope="col" className="p-3 text-start" key={title}>
                        {title}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {result.items.map((row) => (
                    <tr key={row.selection} className="border-t border-border">
                      <td className="p-3">
                        <Identifier>{row.paymentIntentId}</Identifier>
                      </td>
                      <td className="p-3">{KIND_LABELS[row.kind]}</td>
                      <td className="p-3">{toPersianDigits(String(row.attempts))}</td>
                      <td className="p-3">
                        <LocalTime instant={row.escalatedAt} />
                      </td>
                      <td className="p-3">
                        <ButtonLink
                          tone="secondary"
                          href={contextHref(context, `${PATH}#${DETAIL_HEADING}`, {
                            ...queueParams,
                            selection: row.selection,
                          })}
                          aria-label={`مشاهدهٔ جزئیات بازپرداخت ${row.paymentIntentId}`}
                        >
                          مشاهدهٔ جزئیات
                        </ButtonLink>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </TableScroll>
          )}
        </>
      );
  }
}

function canReviewPayment(payment: ReadResult<PaymentDetail> | undefined): boolean {
  return (
    !payment ||
    payment.kind === 'OK' ||
    (payment.kind === 'UNAVAILABLE' && RETRYABLE_READ_STATUSES.has(payment.status))
  );
}

function ClosedPaymentStatus({
  payment,
  context,
  refundCase,
}: {
  payment: ReadResult<PaymentDetail>;
  context: string;
  refundCase: string;
}): JSX.Element {
  switch (payment.kind) {
    case 'FORBIDDEN':
    case 'NOT_FOUND':
      return <Alert>اطلاعات این پرداخت در دسترس نیست.</Alert>;
    case 'MALFORMED':
    case 'UNAVAILABLE':
      return (
        <ErrorState
          title={
            payment.kind === 'MALFORMED'
              ? 'اطلاعات این پرداخت قابل تأیید نیست'
              : 'وضعیت فعلی پرداخت دریافت نشد'
          }
          code={payment.kind === 'MALFORMED' ? 'CONTRACT_MISMATCH' : `UPSTREAM_${payment.status}`}
          correlationId={payment.correlationId}
        />
      );
  }
  const row = payment.data;
  return (
    <PaymentEvidence
      progress={row.progress}
      posting={
        row.refundJournal === 'POSTED' ? (
          <>
            سند برگشت این پرداخت در دفتر کل ثبت شد.{' '}
            <LocalTime instant={row.refundJournalPostedAt} />
            <div className="mt-2">
              <ButtonLink
                tone="secondary"
                href={walletReversalHref(context, {}, { refundCase })}
                referrerPolicy="no-referrer"
              >
                مشاهدهٔ سند برگشت
              </ButtonLink>
            </div>
          </>
        ) : undefined
      }
    />
  );
}

function PaymentCase({
  result,
  mode,
  context,
  payment,
  action,
}: {
  result: PaymentRefundCase;
  mode: DemoMode;
  context: string;
  payment: ReadResult<PaymentDetail> | undefined;
  action: JSX.Element | null;
}): JSX.Element {
  function statusForm(refundCase: string, label: string): JSX.Element {
    return (
      <form method="get" action={PATH} dir="rtl" className="flex justify-center">
        <ContextField context={context} />
        <input type="hidden" name="refundCase" value={refundCase} />
        <Button type="submit" tone="secondary">
          {label}
        </Button>
      </form>
    );
  }

  switch (result.kind) {
    case 'FORBIDDEN':
      return <NoAccessState />;
    case 'STALE':
      return (
        <div id={DETAIL_HEADING} dir="rtl">
          <EmptyState
            title="پیوند پروندهٔ بازپرداخت دیگر معتبر نیست"
            description="از سوابق کیف پول، پرداخت را دوباره انتخاب کنید. شناسه و زمان درخواست را در همان ردیف بررسی کنید."
            action={
              <ButtonLink href={walletReviewHref(context)} referrerPolicy="no-referrer">
                انتخاب دوبارهٔ پرداخت از سوابق
              </ButtonLink>
            }
          />
        </div>
      );
    case 'MISSING':
      return (
        <EmptyState
          title="پروندهٔ بازپرداخت برای این پرداخت پیدا نشد"
          description="از نبود پرونده نمی‌توان نتیجهٔ بازپرداخت را تعیین کرد."
        />
      );
    case 'MALFORMED':
    case 'UNAVAILABLE':
      return (
        <div className="space-y-4" dir="rtl">
          <ErrorState
            title="دریافت پروندهٔ بازپرداخت ممکن نشد"
            code={result.kind === 'MALFORMED' ? 'CONTRACT_MISMATCH' : `UPSTREAM_${result.status}`}
            correlationId={result.correlationId}
          />
          {result.kind === 'UNAVAILABLE' &&
            RETRYABLE_READ_STATUSES.has(result.status) &&
            statusForm(result.retryCase, 'تلاش دوباره برای دریافت وضعیت پرونده')}
        </div>
      );
  }
  const { paymentIntentId } = result.selection.caseTarget;
  const { refundCase } = result.selection.fields;
  function statusAction(): JSX.Element | null {
    if (mode === 'UNKNOWN') return statusForm(refundCase, 'بررسی دوبارهٔ وضعیت شبیه‌سازی پرداخت');
    if (mode !== 'SIMULATED') return null;
    if (result.kind !== 'DONE') return statusForm(refundCase, 'به‌روزرسانی وضعیت پرونده');
    if (payment?.kind === 'OK' && payment.data.refundJournal !== 'POSTED')
      return statusForm(refundCase, 'به‌روزرسانی وضعیت پرداخت');
    if (payment?.kind === 'UNAVAILABLE' && RETRYABLE_READ_STATUSES.has(payment.status))
      return statusForm(refundCase, 'تلاش دوباره برای دریافت وضعیت پرداخت');
    return null;
  }
  return (
    <div className="space-y-4" dir="rtl">
      <PaymentDisclosure mode={mode} />
      <Section
        headingId={DETAIL_HEADING}
        title={
          canReviewPayment(payment) ? (
            <>
              وضعیت رسیدگی به پرداخت <Identifier>{paymentIntentId}</Identifier>
            </>
          ) : (
            'وضعیت رسیدگی به پروندهٔ بازپرداخت'
          )
        }
        description={
          action
            ? 'واریز اولیهٔ این پرداخت در دفتر کل شبیه‌سازی‌شده بررسی شد. بازگرداندن پرونده به صف به معنی برگشت وجه نیست.'
            : 'این پرونده فقط برای مشاهده است.'
        }
        actions={statusAction()}
      >
        {result.kind === 'DONE' ? (
          <>
            <p>
              رسیدگی در <LocalTime instant={result.doneAt} /> بسته شد.
            </p>
            <p>بسته شدن پرونده به معنی تأیید تسویه نیست.</p>
            {payment && (
              <ClosedPaymentStatus payment={payment} context={context} refundCase={refundCase} />
            )}
          </>
        ) : result.kind === 'PENDING' ? (
          <p>
            پرونده در <LocalTime instant={result.createdAt} /> ثبت شده و در انتظار بررسی است.
          </p>
        ) : (
          <p>
            ارجاع برای بررسی در <LocalTime instant={result.escalatedAt} /> پس از{' '}
            {toPersianDigits(String(result.attempts))} بار تلاش
          </p>
        )}
      </Section>
      {result.kind === 'ESCALATED' && (
        <ReconciliationHistory action={null} detail={result.detail} pendingOnly={false} />
      )}
      {action ??
        (mode === 'SIMULATED' && result.kind === 'ESCALATED' && result.review && (
          <ButtonLink
            href={contextHref(context, `${PATH}#${DETAIL_HEADING}`, {
              refundCase,
              requeueReview: result.review,
            })}
          >
            بررسی بازگرداندن همین پرونده به صف
          </ButtonLink>
        ))}
    </div>
  );
}

export default async function ReconciliationPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}): Promise<JSX.Element> {
  const session = await currentSession();
  if (!session) redirect('/login?returnTo=/wallet/reconciliation');
  const { page, origin } = readWalletOrigin(
    session,
    await pageParamsWithContext(session, searchParams),
  );
  const fromPayment =
    page.rejectedRefundCase === true ||
    page.params.refundCase !== undefined ||
    page.params.requeueReview !== undefined;
  const shell = (children: JSX.Element, walletHref = '/wallet'): JSX.Element => (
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
        title={fromPayment ? 'پروندهٔ بازپرداخت' : TITLE}
        description="ارجاع برای بررسی به معنی تکمیل بازپرداخت نیست."
        actions={
          <ButtonLink tone="secondary" href={walletHref} referrerPolicy="no-referrer">
            بازگشت به کیف پول
          </ButtonLink>
        }
      />
      {children}
    </AppShell>
  );
  if (fromPayment) {
    const result = await fetchPaymentRefundCase(session, page);
    const context = pageContext(session);
    const selection = 'selection' in result ? result.selection : undefined;
    const mode =
      result.kind === 'ESCALATED' && result.reviewedMode
        ? result.reviewedMode
        : selection
          ? await fetchDemoMode(session)
          : 'UNKNOWN';
    const offer = paymentRequeueOffer(session, result);
    let payment: ReadResult<PaymentDetail> | undefined;
    if (result.kind === 'DONE' && mode === 'SIMULATED') {
      const { caseTarget } = result.selection;
      const wallet = await fetchWallet(session);
      payment =
        wallet.kind === 'OK'
          ? await fetchPaymentIntent(
              session,
              wallet.data,
              caseTarget.paymentIntentId,
              undefined,
              caseTarget,
            )
          : wallet;
    }
    const walletHref = walletReviewHref(
      context,
      mode === 'SIMULATED' && canReviewPayment(payment) ? selection?.fields : undefined,
    );
    return shell(
      <PaymentCase
        result={result}
        mode={mode}
        context={context}
        payment={payment}
        action={
          offer ? (
            <ReconciliationForm key={offer.ticket} {...offer} csrfToken={session.csrfToken} />
          ) : null
        }
      />,
      walletHref,
    );
  }

  const { queueTrail: token } = page.params;
  const trail = readQueueTrail(session, page, origin?.token);
  const requested = await fetchRefundQueue(
    session,
    trail ? page : { kind: 'rejected', params: {} },
  );
  // Only an authenticated, empty page proves that this boundary has no more rows.
  // A stale selection or an unreadable queue must never trigger a wider read.
  const restart =
    requested.kind === 'OK' &&
    requested.items.length === 0 &&
    typeof page.params.cursor === 'string';
  const queuePage: PageParamsResult = restart
    ? {
        kind: page.kind,
        params: { kind: page.params.kind, awaitingReview: page.params.awaitingReview },
      }
    : page;
  const result = restart ? await fetchRefundQueue(session, queuePage) : requested;
  const mode = result.kind === 'OK' ? await fetchDemoMode(session) : 'UNKNOWN';
  const proposal = proposalOffer(session, queuePage, result, mode);
  const offer = reconciliationOffer(session, queuePage, result, mode);
  const context = pageContext(session);
  const kind = refundKind.safeParse(queuePage.params.kind).data;
  const awaitingReview = queuePage.params.awaitingReview === 'true';
  const showHistory = queuePage.params.history === ALL_PROPOSALS;
  const { cursor, selection } = queuePage.params;
  const walletOrigin = result.kind === 'FORBIDDEN' ? undefined : origin?.token;
  const queueTrail = !restart && trail && typeof token === 'string' ? token : undefined;
  const paymentHref =
    mode === 'SIMULATED' && result.kind === 'OK' && result.detail && typeof selection === 'string'
      ? walletReviewHref(
          context,
          refundQueuePaymentFields(
            session,
            {
              refundSelection: selection,
              refundCursor: typeof cursor === 'string' ? cursor : undefined,
              refundKind: kind,
              refundReview: awaitingReview ? 'true' : undefined,
            },
            {
              queueTrail,
              history: showHistory ? ALL_PROPOSALS : undefined,
              origin: origin && { token: origin.token, expiresAt: origin.expiresAt },
            },
          ),
        )
      : undefined;
  const paymentLink = paymentHref ? (
    <ButtonLink tone="secondary" href={paymentHref}>
      مشاهدهٔ پرداخت در کیف پول
    </ButtonLink>
  ) : undefined;
  const prior = trail?.previous.at(-1);
  const previousHref =
    result.kind === 'OK' && typeof cursor === 'string' && trail && (prior || !trail.truncated)
      ? contextHref(context, PATH, {
          walletOrigin,
          kind,
          awaitingReview: awaitingReview ? 'true' : undefined,
          cursor: prior,
          queueTrail: prior
            ? signQueueTrail(session, prior, walletOrigin, {
                ...trail,
                previous: trail.previous.slice(0, -1),
              })
            : undefined,
        })
      : undefined;
  const nextTrail =
    result.kind === 'OK' && result.nextCursor && typeof cursor === 'string' && trail
      ? signQueueTrail(session, result.nextCursor, walletOrigin, {
          previous: [...trail.previous, cursor].slice(-QUEUE_TRAIL_DEPTH),
          truncated: trail.truncated || trail.previous.length >= QUEUE_TRAIL_DEPTH,
        })
      : undefined;
  const originField = walletOrigin && (
    <input type="hidden" name="walletOrigin" value={walletOrigin} />
  );

  return shell(
    <>
      {result.kind !== 'FORBIDDEN' && (
        <form
          method="get"
          action={PATH}
          aria-label="فیلتر صف بازپرداخت‌ها"
          className="flex flex-wrap gap-3"
          dir="rtl"
        >
          <ContextField context={context} />
          {originField}
          {kind && <input type="hidden" name="kind" value={kind} />}
          <Button
            type="submit"
            name="awaitingReview"
            value="false"
            aria-pressed={!awaitingReview}
            tone={awaitingReview ? 'secondary' : 'primary'}
          >
            {kind ? 'همهٔ وضعیت‌ها' : 'همهٔ بازپرداخت‌های ارجاع‌شده'}
          </Button>
          <Button
            type="submit"
            name="awaitingReview"
            value="true"
            aria-pressed={awaitingReview}
            tone={awaitingReview ? 'primary' : 'secondary'}
          >
            فقط در انتظار تأیید
          </Button>
        </form>
      )}
      {result.kind !== 'FORBIDDEN' && (
        <form
          method="get"
          action={PATH}
          aria-label="فیلتر نوع بازپرداخت"
          className="flex flex-wrap gap-3"
          dir="rtl"
        >
          <ContextField context={context} />
          {originField}
          {awaitingReview && <input type="hidden" name="awaitingReview" value="true" />}
          <Button type="submit" aria-pressed={!kind} tone={kind ? 'secondary' : 'primary'}>
            همهٔ انواع بازپرداخت
          </Button>
          {refundKind.options.map((value) => (
            <Button
              key={value}
              type="submit"
              name="kind"
              value={value}
              aria-pressed={kind === value}
              tone={kind === value ? 'primary' : 'secondary'}
            >
              {KIND_LABELS[value]}
            </Button>
          ))}
        </form>
      )}
      {restart && result.kind === 'OK' && (
        <p dir="rtl" role="status" className="text-sm text-content-muted">
          صفحهٔ درخواستی خالی بود. ابتدای صف با همان فیلترها نمایش داده می‌شود.
        </p>
      )}
      <Queue
        kind={kind}
        action={
          <>
            {proposal && (
              <ReconciliationForm
                key={proposal.ticket}
                {...proposal}
                csrfToken={session.csrfToken}
              />
            )}
            {offer && (
              <ReconciliationForm
                key={offer.ticket}
                {...offer}
                csrfToken={session.csrfToken}
                paymentLink={offer.operation === 'requeue' ? paymentLink : undefined}
              />
            )}
          </>
        }
        result={result}
        mode={mode}
        context={context}
        walletOrigin={walletOrigin}
        queueTrail={queueTrail}
        paymentLink={offer?.operation === 'requeue' ? undefined : paymentLink}
        awaitingReview={awaitingReview}
        showHistory={showHistory}
        cursor={typeof cursor === 'string' ? cursor : undefined}
        selection={typeof selection === 'string' ? selection : undefined}
      />
      {/* Only an attempted read has passed the scope, filter and signed link checks. */}
      {result.kind === 'UNAVAILABLE' && RETRYABLE_READ_STATUSES.has(result.status) && (
        <form method="get" action={PATH} dir="rtl" className="flex justify-center">
          <ContextField context={context} />
          {originField}
          {kind && <input type="hidden" name="kind" value={kind} />}
          {queuePage.params.awaitingReview !== undefined && (
            <input type="hidden" name="awaitingReview" value={String(awaitingReview)} />
          )}
          {queueTrail && <input type="hidden" name="queueTrail" value={queueTrail} />}
          {typeof cursor === 'string' && <input type="hidden" name="cursor" value={cursor} />}
          {typeof selection === 'string' && (
            <input type="hidden" name="selection" value={selection} />
          )}
          {showHistory && <input type="hidden" name="history" value={ALL_PROPOSALS} />}
          <Button type="submit">
            {showHistory
              ? 'تلاش دوباره برای دریافت سابقهٔ پیشنهادها'
              : 'تلاش دوباره برای دریافت صف'}
          </Button>
        </form>
      )}
      {result.kind !== 'FORBIDDEN' && (
        <nav dir="rtl" aria-label="صفحه‌بندی صف بازپرداخت‌ها" className="flex flex-wrap gap-3">
          <form method="get" action={PATH}>
            <ContextField context={context} />
            {originField}
            {kind && <input type="hidden" name="kind" value={kind} />}
            {awaitingReview && <input type="hidden" name="awaitingReview" value="true" />}
            <Button type="submit" tone="secondary">
              تازه‌سازی از ابتدای صف
            </Button>
          </form>
          {previousHref && (
            <ButtonLink tone="secondary" href={previousHref}>
              صفحهٔ قبل
            </ButtonLink>
          )}
          {result.kind === 'OK' && result.nextCursor && (
            <form method="get" action={PATH}>
              <ContextField context={context} />
              {originField}
              {kind && <input type="hidden" name="kind" value={kind} />}
              {awaitingReview && <input type="hidden" name="awaitingReview" value="true" />}
              {nextTrail && <input type="hidden" name="queueTrail" value={nextTrail} />}
              <Button type="submit" name="cursor" value={result.nextCursor}>
                صفحهٔ بعد
              </Button>
            </form>
          )}
        </nav>
      )}
    </>,
    walletOrigin ? contextHref(context, '/wallet#payment-history', { walletOrigin }) : undefined,
  );
}
