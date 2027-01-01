import { createHmac } from 'node:crypto';
import { notFound } from 'next/navigation';
import { z } from 'zod';
import { discoveryCursorSchema } from '@/server/rfq-links';
import { canAccessQuotation, canIssueRfq, rfqEnabled } from '@/server/rfq-capability';
import { discoveryPosition } from '@/server/rfq-discovery-history';
import {
  discoveryLogin,
  quotationStatusQuery,
  rfqListStateSchema,
  rfqSide,
  discoveryViews,
  requirePermittedTarget,
} from '@/server/rfq-navigation';
import {
  Alert,
  AppShell,
  ButtonLink,
  EmptyState,
  ErrorState,
  Identifier,
  IsolatedText,
  NoAccessState,
  PageHeader,
  Section,
  StatusBadge,
  TableScroll,
  TopBar,
} from '@/ui';
import { Fact, formatCount, ProcurementTime } from '../../ProcurementFacts';
import { ProcurementReadError } from '../../ProcurementReadError';
import { PRODUCT_ID_PATTERN } from '@/lib/demand-commands';
import { roleLabel } from '@/lib/organization-fields';
import { canonicalQuantity } from '@/lib/place-order-fields';
import { scoringMethodLabel, tenderNatureLabel } from '@/lib/tender-fields';
import { formatScaledDecimal, formatMoney } from '@/lib/format';
import { currentSession } from '@/server/current-session';
import type { ReadResult } from '@/server/assets';
import {
  APPROVAL_HISTORY,
  type ApprovalRound,
  canReadRfqApprovalStatus,
  fetchRfqApprovalStatus,
} from '@/server/rfq-approval-status';
import { mintRfqCancelOptions, type RfqCancelOptions } from '@/server/rfq-cancel';
import { mintRfqClose, type RfqCloseFields } from '@/server/rfq-close';
import {
  canRequestEvaluation,
  canReadEvaluation,
  canRequestReview,
  fetchBuyerEvaluation,
  fetchBuyerQuotations,
  fetchRfq,
  rankedQuotationTag,
  type BuyerEvaluation,
  type BuyerReview,
  type RfqDetail,
} from '@/server/rfqs';
import { pageContext, pageHref, pageParamsWithContext } from '@/server/page-context';
import { canPlaceOrder } from '@/server/place-order';
import { provincePageEnabled } from '@/server/province';
import { tokenPerson } from '@/server/realm-roles';
import {
  actingScope,
  actingOrganizationId,
  sessionRoles,
  sessionWriteRoles,
} from '@/server/session-organization';
import { PortalSidebar } from '@/app/PortalSidebar';
import { PortalTenantName } from '@/app/PortalTenantName';
import { AggregationLink } from '../../ProcurementLinks';
import { discoveryHref, rfqLabel } from '../DiscoveryScreen';
import { QuotationStatusRefresh } from '../QuotationStatusCheck';
import { RfqCancelForm } from './RfqCancelForm';
import { webServerEnv } from '@/server/env';
import { sessionSecondsLeft, type WebSession } from '@/server/session';
import { signPayload, verifyPayload } from '@/server/signed-payload';
import { RfqFinalizeForm } from './RfqFinalizeForm';
import { mintFinalization, prepareEvaluations } from '@/server/rfq-evaluation';
import { RfqEvaluationForm } from './RfqEvaluationForm';
import { FinalistComparison } from './FinalistComparison';
import { RfqSelectionDraft } from './RfqSelectionDraft';
import { mintOpening } from '@/server/rfq-opening';
import { RfqOpeningForm } from './RfqOpeningForm';
import { RfqCloseForm } from './RfqCloseForm';
import { readQuotation, type QuotationRead } from '@/server/rfq-quotation';
import { QuotationForm } from './QuotationForm';

export const dynamic = 'force-dynamic';
const COMPARE_PRICES = 'compare';
const COMPARE_ANSWERS = 'finalists';
const RETRYABLE_READ_STATUSES = new Set([408, 429]);

type ReadFailure = Extract<ReadResult<unknown>, { correlationId: string }>;

function isRetryableRead(failure: ReadFailure): boolean {
  return (
    failure.kind === 'UNAVAILABLE' &&
    (RETRYABLE_READ_STATUSES.has(failure.status) || (failure.status >= 500 && failure.status < 600))
  );
}

function RfqReadFailure({
  failure,
  description,
  staleContext = false,
  retryHref,
}: {
  failure: ReadFailure;
  description: string;
  staleContext?: boolean;
  retryHref?: string;
}): React.JSX.Element {
  const canRetry = !staleContext && isRetryableRead(failure);
  if (canRetry && !retryHref) {
    return <ProcurementReadError description={description} correlationId={failure.correlationId} />;
  }
  return (
    <>
      <ErrorState
        className="wrap-anywhere"
        description={description}
        correlationId={failure.correlationId}
      />
      {canRetry && retryHref && (
        <ButtonLink tone="secondary" href={retryHref}>
          تلاش دوباره
        </ButtonLink>
      )}
    </>
  );
}

type ComparisonMode = typeof COMPARE_PRICES | typeof COMPARE_ANSWERS;
const evaluationReturn = z.object({
  panel: z.union([
    z.strictObject({ evaluation: z.enum([COMPARE_PRICES, COMPARE_ANSWERS]) }),
    z.strictObject({ evaluation: z.literal('1'), ranked: z.string().min(1) }),
  ]),
});
type EvaluationReturn = z.infer<typeof evaluationReturn>['panel'];
function approvalReturnScope(rfq: RfqDetail): string {
  return `rfq-approval-return/v1/${rfq.id}/${rfq.version}`;
}

const aggregationListStateSchema = z.object({
  from: z.literal('aggregations'),
  status: z.literal('OPEN').optional(),
  cursor: discoveryCursorSchema.optional(),
});
const buyerListStateSchema = rfqListStateSchema.or(aggregationListStateSchema);
const openingQuery = z.strictObject({ side: z.literal('BUYER'), opening: z.literal('1') });
type BuyerPanelHref = (
  panel:
    | { review: '1'; assess?: '1' }
    | { approvals: string; resumeEvaluation?: string; retryApprovals?: '1' }
    | { evaluation: '1'; ranked?: string }
    | { evaluation: ComparisonMode },
) => string;

export default async function RfqPage(props: {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}): Promise<React.JSX.Element> {
  if (!rfqEnabled()) notFound();
  const { id } = await props.params;
  const session = await currentSession();
  if (!session) return discoveryLogin(props, id);
  const views = discoveryViews(session);
  const buyer = views.includes('buyer');
  const supplier = views.includes('supplier');
  if (!buyer && !supplier) notFound();
  const { searchParams } = props;
  const { params: query, kind: contextKind } = await pageParamsWithContext(session, searchParams);
  await requirePermittedTarget(props, query, views, 'side');
  const quotationStatusOnly = query.quotation !== undefined;
  if (
    quotationStatusOnly &&
    (!quotationStatusQuery.safeParse(query).success || !canAccessQuotation(session))
  )
    notFound();
  const resumeOpening = query.opening !== undefined;
  if (resumeOpening && (!openingQuery.safeParse(query).success || !canIssueRfq(session)))
    notFound();
  const hint =
    rfqSide(query.side) ?? (buyer && supplier ? undefined : buyer ? 'BUYER' : 'SUPPLIER');
  const result = await fetchRfq(session, id, hint);
  // Recheck the phase before a saved opening or assessment link triggers an audited read.
  const reviewRequested = resumeOpening
    ? result.kind === 'OK' && result.data.status === 'CLOSED'
    : query.review === '1' &&
      (query.assess === undefined ||
        (query.side === 'BUYER' &&
          query.assess === '1' &&
          result.kind === 'OK' &&
          canRequestEvaluation(session, result.data))) &&
      query.approvals === undefined &&
      query.evaluation === undefined &&
      query.ranked === undefined;
  // A bare link has no side. Only the authenticated detail endpoint verifies invitations.
  const side =
    result.kind === 'OK'
      ? result.data.organizationId === actingOrganizationId(session)
        ? 'BUYER'
        : 'SUPPLIER'
      : (hint ?? 'BUYER');
  // Only restore a tagged list for the resolved side. Disclosure choices and
  // caller-provided destinations must never become part of the return link.
  const originSchema =
    buyer && side === 'BUYER' && views.includes('aggregations')
      ? buyerListStateSchema
      : rfqListStateSchema;
  const origin = query.side === side ? originSchema.safeParse(query).data : undefined;
  const fromAggregations = origin?.from === 'aggregations';
  const view = fromAggregations ? 'aggregations' : side === 'BUYER' ? 'buyer' : 'supplier';
  const { cursor, history } = discoveryPosition(
    session,
    view,
    origin?.status,
    origin?.cursor,
    query.history,
  );
  const backHref = discoveryHref(pageContext(session), view, cursor, origin?.status, history);
  const buyerPanelHref: BuyerPanelHref = (panel) =>
    pageHref(session, `/procurement/discovery/${encodeURIComponent(id)}`, {
      side: 'BUYER',
      ...origin,
      cursor,
      history,
      ...panel,
    });
  const approvalPanelHref = (
    approvals: string,
    resumeEvaluation?: string,
    retryApprovals?: '1',
  ): string => buyerPanelHref({ approvals, resumeEvaluation, retryApprovals }) + '#rfq-approvals';
  const canViewApprovals =
    result.kind === 'OK' && side === 'BUYER' && canReadRfqApprovalStatus(session, result.data);
  const canEvaluate =
    result.kind === 'OK' && side === 'BUYER' && canReadEvaluation(session, result.data);
  const rejectedReviewKey =
    canViewApprovals && canEvaluate && result.data.status === 'EVALUATED' && canIssueRfq(session)
      ? reviewerKey(session, result.data, 'rejected-quotation')
      : undefined;
  const evaluation =
    canEvaluate &&
    query.side === 'BUYER' &&
    query.approvals === undefined &&
    (query.evaluation === '1' ||
      ((query.evaluation === COMPARE_PRICES || query.evaluation === COMPARE_ANSWERS) &&
        query.ranked === undefined &&
        result.data.status === 'EVALUATED')) &&
    query.review === undefined &&
    query.assess === undefined
      ? await evaluationView({
          buyerPanelHref,
          rejectedReviewKey,
          approvalPanelHref: canViewApprovals ? approvalPanelHref : null,
          session,
          rfq: result.data,
          selection: query.ranked,
          compare: query.evaluation === '1' ? undefined : query.evaluation,
        })
      : undefined;
  const approvalHref = canViewApprovals
    ? (evaluation?.approvalHref ?? approvalPanelHref(APPROVAL_HISTORY))
    : null;
  const approvalSelection =
    query.side === 'BUYER' &&
    query.review === undefined &&
    query.assess === undefined &&
    query.evaluation === undefined &&
    query.ranked === undefined
      ? query.approvals
      : undefined;
  // History never opens bids. Following this link repeats the authorized, audited reads.
  const resume =
    approvalSelection === APPROVAL_HISTORY &&
    canViewApprovals &&
    canEvaluate &&
    result.data.status === 'EVALUATED'
      ? verifyPayload(
          session,
          approvalReturnScope(result.data),
          query.resumeEvaluation,
          evaluationReturn,
        )?.panel
      : undefined;
  // A fragment-only navigation would just scroll. Alternate a fixed flag so even a
  // second retry issues a GET, keeping only the verified return link and selection.
  const approvalRetryHref =
    canViewApprovals && typeof approvalSelection === 'string'
      ? approvalPanelHref(
          approvalSelection,
          resume && typeof query.resumeEvaluation === 'string' ? query.resumeEvaluation : undefined,
          query.retryApprovals === '1' ? undefined : '1',
        )
      : undefined;
  return (
    <AppShell
      key={actingScope(session)}
      topBar={
        <TopBar
          organizationName={<PortalTenantName session={session} />}
          logoutCsrfToken={session.csrfToken}
        />
      }
      sidebar={<PortalSidebar session={session} currentHref="/procurement/demands" />}
    >
      <PageHeader title="استعلام خرید" description="اطلاعات قابل دسترس استعلام" />
      <div className="mt-2">
        <ButtonLink tone="quiet" href={backHref}>
          {fromAggregations
            ? 'بازگشت به خریدهای تجمیعی'
            : side === 'BUYER'
              ? 'بازگشت به استعلام‌های سازمان'
              : 'بازگشت به دعوت‌های تأمین‌کننده'}
        </ButtonLink>
      </div>
      <div className="mt-4">
        {result.kind === 'FORBIDDEN' ? (
          <NoAccessState description="این استعلام برای نقش شما در دسترس نیست." />
        ) : result.kind === 'NOT_FOUND' ? (
          <EmptyState title="استعلام یافت نشد" description="استعلام در دسترس نیست یا وجود ندارد." />
        ) : result.kind === 'UNAVAILABLE' || result.kind === 'MALFORMED' ? (
          <RfqReadFailure
            description="استعلام خوانده نشد."
            failure={result}
            staleContext={contextKind === 'rejected'}
          />
        ) : (
          <>
            {' '}
            <RfqDetails
              rfq={result.data}
              quotationStatusOnly={quotationStatusOnly}
              quotation={
                contextKind !== 'rejected' &&
                query.approvals === undefined &&
                side === 'SUPPLIER' &&
                canAccessQuotation(session)
                  ? await readQuotation(session, result.data)
                  : undefined
              }
              cancelOptions={side === 'BUYER' ? mintRfqCancelOptions(session, result.data) : null}
              closeFields={
                resumeOpening || contextKind === 'rejected'
                  ? null
                  : mintRfqClose(session, result.data)
              }
              showWindow={side === 'BUYER' && views.includes('aggregations')}
            />
            {side === 'BUYER' && canRequestReview(session, result.data) && (
              <Section
                headingId="rfq-review"
                title="بررسی پیشنهادهای دریافتی"
                description="هر بار مشاهده ثبت می‌شود. تا پیش از گشایش فقط تعداد و زمان دریافت پیشنهادهای فعال نمایش داده می‌شود."
              >
                {reviewRequested ? (
                  await buyerQuotations({
                    buyerPanelHref,
                    session,
                    rfq: result.data,
                    assess: query.side === 'BUYER' && query.assess === '1',
                    result: await fetchBuyerQuotations(session, result.data),
                  })
                ) : resumeOpening ? (
                  <Alert tone="warning">
                    وضعیت استعلام تغییر کرده است. بازگشایی در دسترس نیست.
                  </Alert>
                ) : (
                  <ButtonLink
                    href={
                      buyerPanelHref({
                        review: '1',
                      }) + '#rfq-review'
                    }
                  >
                    مشاهده پیشنهادها
                  </ButtonLink>
                )}
              </Section>
            )}
            {canEvaluate && (
              <Section
                headingId="rfq-evaluation"
                title="ارزیابی پیشنهادها"
                description="هر بار مشاهده برای ارزیاب مجاز ثبت می‌شود. رتبه‌ها به معنی انتخاب برنده یا صدور سفارش خرید نیستند."
              >
                {evaluation?.view ?? (
                  <ButtonLink
                    href={
                      buyerPanelHref({
                        evaluation: '1',
                      }) + '#rfq-evaluation'
                    }
                  >
                    مشاهده ارزیابی
                  </ButtonLink>
                )}
              </Section>
            )}
            {approvalHref && (
              <Section
                headingId="rfq-approvals"
                title="پیگیری تأیید سفارش خرید"
                description="مراحل بررسی و نتیجهٔ هر درخواست را اینجا ببینید. تأیید درخواست به معنای صدور سفارش خرید نیست."
              >
                {approvalSelection !== undefined ? (
                  <div className="space-y-3">
                    {resume && (
                      <ButtonLink
                        tone="quiet"
                        href={
                          buyerPanelHref(resume) +
                          (resume.evaluation === '1' ? '#rfq-ranked-quotation' : '#rfq-evaluation')
                        }
                      >
                        {resume.evaluation === '1'
                          ? 'بازگشت به جزئیات پیشنهاد'
                          : resume.evaluation === COMPARE_ANSWERS
                            ? 'بازگشت به مقایسه پاسخ‌ها و مبلغ کل'
                            : 'بازگشت به مقایسه مبلغ کل'}{' '}
                        (مشاهده ثبت می‌شود)
                      </ButtonLink>
                    )}
                    {approvalSelection !== APPROVAL_HISTORY && (
                      <ButtonLink tone="quiet" href={approvalHref}>
                        بازگشت به همهٔ درخواست‌های تأیید
                      </ButtonLink>
                    )}
                    {await approvalProgress({
                      session,
                      rfq: result.data,
                      selection: approvalSelection,
                      approvalPanelHref,
                      retryHref: approvalRetryHref,
                      buyerPanelHref,
                      rejectedReviewKey,
                    })}
                  </div>
                ) : (
                  <ButtonLink href={approvalHref}>
                    {result.data.status === 'AWARDED'
                      ? 'مشاهده مراحل تأیید و بررسی رسید صدور'
                      : 'مشاهده مراحل تأیید'}
                  </ButtonLink>
                )}
              </Section>
            )}
          </>
        )}
      </div>
    </AppShell>
  );
}

const comparableTerms = [
  ['rfqVersion', 'نسخه استعلام'],
  ['revision', 'نسخه پیشنهاد'],
  ['quantity', 'مقدار'],
  ['unitPriceMinor', 'قیمت واحد'],
  ['amountMinor', 'مبلغ کل'],
] as const;

function approvalChanges(
  terms: NonNullable<ApprovalRound['terms']>,
  previous: ApprovalRound | undefined,
  previousNumber: number,
): React.JSX.Element | null {
  const before = previous?.terms;
  if (
    previous?.status !== 'REJECTED' ||
    !before ||
    before.rfqId !== terms.rfqId ||
    before.quotationId !== terms.quotationId ||
    before.supplierOrganizationId !== terms.supplierOrganizationId
  )
    return null;

  // Both prices are canonical minor-unit strings from the two frozen snapshots.
  const changed = comparableTerms.filter(([field]) => before[field] !== terms[field]);
  return (
    <div className="space-y-1 border-s-2 border-border ps-3">
      <h5 className="font-medium">مقایسه با درخواست ردشدهٔ {formatCount(previousNumber)}</h5>
      {changed.length ? (
        <ul className="flex flex-wrap gap-x-4 gap-y-1">
          {changed.map(([field, label]) => (
            <li key={field}>{label} تغییر کرده است.</li>
          ))}
        </ul>
      ) : (
        <p>شرایط ثبت‌شده تغییری نکرده است.</p>
      )}
    </div>
  );
}

// A history link is neither a draft quotation tag nor evidence of authorization.
// Rebuild it from the same visible snapshot after navigation, before reading bids.
const REJECTED_REVIEW_PREFIX = 'v1.';
type RejectedReview = { ranked: string; terms: NonNullable<ApprovalRound['terms']> };

function rejectedReviews(
  key: string | undefined,
  rfq: RfqDetail,
  rounds: ApprovalRound[],
): Map<number, RejectedReview> {
  const reviews = new Map<number, RejectedReview>();
  if (!key || rounds.some(({ status }) => status !== 'REJECTED')) return reviews;
  const seen = new Set<string>();
  // Newest first. An older revision must not reopen a newer bid with the same ID.
  for (const { terms, requestNumber } of rounds) {
    // A redacted newer request could have superseded any older quotation.
    if (!terms) break;
    if (seen.has(terms.quotationId)) continue;
    seen.add(terms.quotationId);
    if (terms.rfqVersion !== rfq.version) continue;
    const tag = createHmac('sha256', key)
      .update(JSON.stringify([rfq.aggregationId, rounds.length, requestNumber, terms]))
      .digest('base64url');
    reviews.set(requestNumber, { ranked: REJECTED_REVIEW_PREFIX + tag, terms });
  }
  return reviews;
}

async function approvalProgress({
  session,
  rfq,
  selection,
  approvalPanelHref,
  retryHref,
  buyerPanelHref,
  rejectedReviewKey,
}: {
  session: WebSession;
  rfq: RfqDetail;
  selection: string | string[];
  approvalPanelHref: (approvals: string) => string;
  retryHref: string | undefined;
  buyerPanelHref: BuyerPanelHref;
  rejectedReviewKey: string | undefined;
}): Promise<React.JSX.Element> {
  const result = await fetchRfqApprovalStatus(session, rfq, selection);
  if (result.kind === 'NOT_FOUND')
    return <Alert tone="warning">شرایط ثبت‌شده برای این رسید در دسترس نیست.</Alert>;
  if (result.kind === 'MALFORMED' || result.kind === 'UNAVAILABLE')
    return (
      <>
        <ErrorState
          className="wrap-anywhere"
          description="مراحل تأیید خوانده نشد."
          correlationId={result.correlationId}
        />
        {retryHref && isRetryableRead(result) && (
          <ButtonLink tone="secondary" href={retryHref}>
            بررسی دوباره مراحل تأیید
          </ButtonLink>
        )}
      </>
    );
  if (result.kind !== 'OK')
    return <Alert tone="warning">دسترسی به مراحل تأیید این استعلام امکان‌پذیر نیست.</Alert>;
  if (!result.data.items.length) return <p>درخواست تأییدی برای این استعلام ثبت نشده است.</p>;
  const reviews = rejectedReviews(rejectedReviewKey, rfq, result.data.items);
  function reviewLink(requestNumber: number): React.JSX.Element | null {
    const review = reviews.get(requestNumber);
    if (!review) return null;
    return (
      <ButtonLink
        tone="quiet"
        href={buyerPanelHref({ evaluation: '1', ranked: review.ranked }) + '#rfq-ranked-quotation'}
      >
        بررسی دوباره پیشنهاد این درخواست (مشاهده ثبت می‌شود)
      </ButtonLink>
    );
  }
  return (
    <div dir="rtl" className="space-y-4">
      {result.data.items.map(({ status, currentStepOrder, steps, terms, ...details }, index) => (
        <div key={details.requestNumber} className="space-y-3">
          <h3 className="font-semibold">درخواست {formatCount(details.requestNumber)}</h3>
          {status === 'APPROVED' && <p className="font-medium">درخواست تأیید شد.</p>}
          {'receipt' in details && (
            <>
              <h4 className="font-semibold">رسید صدور سفارش خرید</h4>
              <dl className="grid gap-3 sm:grid-cols-2">
                <Fact label="شناسه سفارش خرید">
                  <Identifier>{details.receipt.purchaseOrderId}</Identifier>
                </Fact>
                <Fact label="شناسه درخواست تأیید">
                  <Identifier>{details.receipt.approvalRequestId}</Identifier>
                </Fact>
                <Fact label="زمان صدور سفارش خرید">
                  <ProcurementTime value={details.receipt.issuedAt} />
                </Fact>
              </dl>
              {selection === APPROVAL_HISTORY && details.receiptTag && (
                <ButtonLink tone="quiet" href={approvalPanelHref(details.receiptTag)}>
                  مشاهدهٔ شرایط ثبت‌شدهٔ این سفارش
                </ButtonLink>
              )}
            </>
          )}
          {status === 'REJECTED' && (
            <Alert tone="warning">
              <strong>درخواست رد شد.</strong> مرحلهٔ رد درخواست مشخص نیست.
            </Alert>
          )}
          {terms ? (
            <>
              <h4 className="font-semibold">شرایط ثبت‌شده هنگام درخواست</h4>
              {/* Newest first. Never skip a hidden or unrelated round to infer a resubmission. */}
              {approvalChanges(terms, result.data.items[index + 1], details.requestNumber - 1)}
              <dl className="grid gap-3 sm:grid-cols-2">
                <Fact label="نسخه استعلام">{formatCount(terms.rfqVersion)}</Fact>
                <Fact label="شناسه تأمین‌کننده">
                  <Identifier>{terms.supplierOrganizationId}</Identifier>
                </Fact>
                <Fact label="شناسه پیشنهاد">
                  <Identifier>{terms.quotationId}</Identifier>
                </Fact>
                <Fact label="نسخه پیشنهاد">{formatCount(terms.revision)}</Fact>
                <Fact label="مقدار">{formatCount(terms.quantity)}</Fact>
                <Fact label="قیمت واحد">
                  <bdi>{formatMoney(terms.unitPriceMinor)}</bdi>
                </Fact>
                <Fact label="مبلغ کل">
                  <bdi>{formatMoney(terms.amountMinor)}</bdi>
                </Fact>
              </dl>
              {reviewLink(details.requestNumber)}
            </>
          ) : (
            <p>شرایط مالی این درخواست برای شما قابل نمایش نیست.</p>
          )}
          <ol className="space-y-3">
            {steps.map((step) => {
              const current = step.stepOrder === currentStepOrder;
              const completed =
                status === 'APPROVED' ||
                (status === 'PENDING' && step.stepOrder < currentStepOrder);
              return (
                <li
                  key={step.stepOrder}
                  value={step.stepOrder}
                  aria-current={current ? 'step' : undefined}
                  className="border-t pt-2 wrap-anywhere"
                >
                  <p className="font-medium">
                    مرحله {formatCount(step.stepOrder)} — <IsolatedText>{step.label}</IsolatedText>
                  </p>
                  <p>
                    {roleLabel(step.role)} در سازمان{' '}
                    <Identifier>{step.authorityOrganizationId}</Identifier>
                  </p>
                  {completed && <span>تأیید شد</span>}
                  {current && <strong>در انتظار بررسی</strong>}
                  {status === 'PENDING' && step.stepOrder > currentStepOrder && (
                    <span>در نوبت</span>
                  )}
                </li>
              );
            })}
          </ol>
        </div>
      ))}
    </div>
  );
}

// Scores in hundredths, weighted in basis points.
const WEIGHTED_TOTAL_SCALE = 6;
const FIRST_RANK = 1;
const evaluationBlockers = {
  PENDING_QUALIFICATION: 'بررسی صلاحیت برخی پیشنهادها هنوز تمام نشده است.',
  NO_QUALIFIED_QUOTATIONS: 'هیچ پیشنهادی تأیید صلاحیت نشده است.',
  INCOMPLETE_SCORING: 'امتیازدهی به برخی پیشنهادهای واجد شرایط کامل نیست.',
} satisfies Record<NonNullable<BuyerEvaluation['readinessBlockedBy']>, string>;

// ADR-070 §6. Only the service can verify live eligibility to select.
function justificationRule({ rank, tied }: BuyerEvaluation['rows'][number]): {
  required: boolean;
  guidance: string;
} {
  if (rank !== FIRST_RANK)
    return {
      required: true,
      guidance: 'برای انتخاب پیشنهادی با رتبه پایین‌تر از اول، ثبت دلیل الزامی است.',
    };
  return {
    required: tied,
    guidance: tied
      ? 'برای انتخاب یکی از پیشنهادهای با رتبه اول مشترک، ثبت دلیل الزامی است.'
      : 'این پیشنهاد به‌تنهایی رتبه اول را دارد و برای انتخاب آن ثبت دلیل الزامی نیست.',
  };
}

type OpenedItems = Extract<BuyerReview, { opened: true }>['items'];
type ComparisonColumn = {
  quotationId: string;
  total: bigint;
  answers: ReadonlyMap<string, string>;
};
type RankedPrice = ComparisonColumn & { rank: string; difference: bigint };

function comparisonColumn(
  { quotationId, content }: OpenedItems[number],
  quantity: bigint,
): ComparisonColumn {
  return {
    quotationId,
    total: BigInt(content.unitPriceMinor) * quantity,
    answers: new Map(content.answers.map(({ criterionCode, answer }) => [criterionCode, answer])),
  };
}

type RankedBid = { item: OpenedItems[number]; rank: number; tied: boolean };

async function fetchRankedBids(
  session: WebSession,
  rfq: RfqDetail,
  rows: BuyerEvaluation['rows'],
): Promise<ReadResult<RankedBid[]>> {
  const review = await fetchBuyerQuotations(session, rfq);
  if (review.kind !== 'OK') return review;
  if (!review.data.opened) return { kind: 'NOT_FOUND' };

  // Both reads validate unique IDs. Only frozen rows set column order and the baseline.
  const byId = new Map(review.data.items.map((item) => [item.quotationId, item]));
  const bids: RankedBid[] = [];
  for (const { quotationId, rank, tied } of rows) {
    const item = byId.get(quotationId);
    if (!item) return { kind: 'NOT_FOUND' };
    bids.push({ item, rank, tied });
  }
  return bids.length ? { kind: 'OK', data: bids } : { kind: 'NOT_FOUND' };
}

type SelectedQuotation = ComparisonColumn & {
  supplierOrganizationId: string;
  unitPriceMinor: string;
};

async function selectedQuotation(
  session: WebSession,
  rfq: RfqDetail,
  rows: BuyerEvaluation['rows'],
  quotationId: string | undefined,
): Promise<ReadResult<SelectedQuotation>> {
  if (!quotationId) return { kind: 'NOT_FOUND' };
  const bids = await fetchRankedBids(session, rfq, rows);
  if (bids.kind !== 'OK') return bids;
  const bid = bids.data.find(({ item }) => item.quotationId === quotationId)?.item;
  if (!bid) return { kind: 'NOT_FOUND' };
  return {
    kind: 'OK',
    data: {
      ...comparisonColumn(bid, BigInt(rfq.totalQuantity)),
      supplierOrganizationId: bid.supplierOrganizationId,
      unitPriceMinor: bid.content.unitPriceMinor,
    },
  };
}

async function compareRankedPrices(
  session: WebSession,
  rfq: RfqDetail,
  rows: BuyerEvaluation['rows'],
): Promise<ReadResult<ReadonlyMap<string, RankedPrice>>> {
  const bids = await fetchRankedBids(session, rfq, rows);
  if (bids.kind !== 'OK') return bids;
  const quantity = BigInt(rfq.totalQuantity);
  const totals = bids.data.map(({ item, rank, tied }) => ({
    ...comparisonColumn(item, quantity),
    rank: formatCount(rank) + (tied ? ' (مشترک)' : ''),
  }));
  const lowest = totals.map(({ total }) => total).reduce((a, b) => (a < b ? a : b));
  return {
    kind: 'OK',
    data: new Map(
      totals.map((column) => [
        column.quotationId,
        { ...column, difference: column.total - lowest },
      ]),
    ),
  };
}

function SelectedAnswers({
  criteria,
  answers,
}: {
  criteria: RfqDetail['criteria'];
  answers: ComparisonColumn['answers'];
}): React.JSX.Element {
  return (
    <Section headingId="rfq-ranked-answers" title="پاسخ‌های پیشنهاد به معیارها">
      <dl className="flex flex-col gap-3 wrap-anywhere">
        {criteria.map(({ code, label }) => (
          <div key={code} className="flex flex-col gap-1">
            <dt className="text-sm text-content-muted">
              <IsolatedText>{label}</IsolatedText> · <Identifier>{code}</Identifier>
            </dt>
            <dd className="whitespace-pre-wrap">
              <IsolatedText>{answers.get(code)}</IsolatedText>
            </dd>
          </div>
        ))}
      </dl>
    </Section>
  );
}

// The URL context is shared within an organization. React keys can also reach
// the browser, so bind private drafts to the actor and login with an opaque tag.
function selectionDraftKey(session: WebSession, rfq: RfqDetail, canDraft: boolean): string {
  const person = tokenPerson(session.accessToken);
  return createHmac('sha256', webServerEnv().WEB_SESSION_SECRET)
    .update(
      JSON.stringify([
        'rasta-web/rfq-draft/v1',
        actingOrganizationId(session),
        rfq.id,
        rfq.version,
        session.subject,
        person?.actorId,
        person?.platformUser,
        session.csrfToken,
        canDraft,
      ]),
    )
    .digest('base64url');
}

// Signed submissions rotate on every read. Keep local recovery state only for
// the same reviewer, login, permissions and RFQ version.
function reviewerKey(
  session: WebSession,
  rfq: RfqDetail,
  purpose: 'evaluation' | 'finalization' | 'rejected-quotation',
): string {
  const person = tokenPerson(session.accessToken);
  return createHmac('sha256', webServerEnv().WEB_SESSION_SECRET)
    .update(
      JSON.stringify([
        `rasta-web/rfq-${purpose}/v1`,
        rfq.organizationId,
        [...new Set(sessionRoles(session))].sort(),
        session.subject,
        person?.actorId,
        person?.platformUser,
        person?.memberships.slice().sort(),
        session.csrfToken,
        rfq.id,
        rfq.version,
      ]),
    )
    .digest('base64url');
}

function marketplaceProductHref(
  session: WebSession,
  { productId, totalQuantity }: Pick<RfqDetail, 'productId' | 'totalQuantity'>,
): string | undefined {
  if (!provincePageEnabled('/marketplace') || !PRODUCT_ID_PATTERN.test(productId)) return undefined;
  const roles = sessionWriteRoles(session);
  if (!roles || !canPlaceOrder(roles)) return undefined;

  // An RFQ can exceed the marketplace limit. Never substitute a smaller quantity.
  const quantity = canonicalQuantity(String(totalQuantity));
  if (!quantity) return undefined;
  return pageHref(session, `/marketplace/${encodeURIComponent(productId)}`, { quantity });
}

async function evaluationView({
  buyerPanelHref,
  rejectedReviewKey,
  approvalPanelHref,
  session,
  rfq,
  selection,
  compare,
}: {
  buyerPanelHref: BuyerPanelHref;
  rejectedReviewKey: string | undefined;
  approvalPanelHref: ((approvals: string, resumeEvaluation?: string) => string) | null;
  session: WebSession;
  rfq: RfqDetail;
  selection: unknown;
  compare: ComparisonMode | undefined;
}): Promise<{ view: React.JSX.Element; approvalHref?: string }> {
  const comparisonPanelHref = (mode: ComparisonMode): string =>
    buyerPanelHref({ evaluation: mode });
  // Retry links omit fragments so clicking them makes a new request on the same panel URL.
  const comparisonHref = compare ? comparisonPanelHref(compare) : undefined;
  let rejected: RejectedReview | undefined;
  const unavailable = (
    <Alert tone="warning">بررسی دوباره پیشنهاد این درخواست امکان‌پذیر نیست.</Alert>
  );
  if (typeof selection === 'string' && selection.startsWith(REJECTED_REVIEW_PREFIX)) {
    if (!rejectedReviewKey) return { view: unavailable };
    const history = await fetchRfqApprovalStatus(session, rfq);
    if (history.kind === 'MALFORMED' || history.kind === 'UNAVAILABLE')
      return {
        view: <RfqReadFailure description="مراحل تأیید خوانده نشد." failure={history} />,
      };
    if (history.kind !== 'OK') return { view: unavailable };
    const reviews = rejectedReviews(rejectedReviewKey, rfq, history.data.items);
    rejected = [...reviews.values()].find(({ ranked }) => ranked === selection);
    if (!rejected) return { view: unavailable };
  }
  const result = await fetchBuyerEvaluation(session, rfq);
  if (result.kind === 'MALFORMED' || result.kind === 'UNAVAILABLE')
    return {
      view: (
        <RfqReadFailure
          description="مشاهده ارزیابی ممکن نشد."
          failure={result}
          retryHref={comparisonHref}
        />
      ),
    };
  if (result.kind !== 'OK')
    return { view: <Alert tone="warning">دسترسی به ارزیابی این استعلام امکان‌پذیر نیست.</Alert> };
  const { readinessBlockedBy, rows } = result.data;
  const frozen = rfq.status === 'EVALUATED';
  const selectedId =
    frozen && typeof selection === 'string'
      ? rows.find(({ quotationId }) =>
          rejected
            ? quotationId === rejected.terms.quotationId
            : rankedQuotationTag(rfq, quotationId) === selection,
        )?.quotationId
      : undefined;
  const quotation =
    frozen && selection !== undefined
      ? await selectedQuotation(session, rfq, rows, selectedId)
      : undefined;
  const comparable = frozen && rows.length > 1 && !quotation;
  const comparison =
    comparable && compare ? await compareRankedPrices(session, rfq, rows) : undefined;
  const bid = quotation?.kind === 'OK' ? quotation.data : undefined;
  if (rejected) {
    if (quotation?.kind === 'MALFORMED' || quotation?.kind === 'UNAVAILABLE')
      return {
        view: <RfqReadFailure description="خواندن جزئیات پیشنهاد ممکن نشد." failure={quotation} />,
      };
    if (
      !bid ||
      bid.supplierOrganizationId !== rejected.terms.supplierOrganizationId ||
      bid.unitPriceMinor !== rejected.terms.unitPriceMinor ||
      bid.total.toString() !== rejected.terms.amountMinor
    )
      return { view: unavailable };
  }
  // Sign only the mode or the opaque tag of a row we actually opened. Never copy query values.
  const panel: EvaluationReturn | undefined = bid
    ? { evaluation: '1', ranked: rejected?.ranked ?? rankedQuotationTag(rfq, bid.quotationId) }
    : comparison?.kind === 'OK' && compare
      ? { evaluation: compare }
      : undefined;
  const approvalHref =
    approvalPanelHref && panel
      ? approvalPanelHref(
          APPROVAL_HISTORY,
          signPayload(
            session,
            approvalReturnScope(rfq),
            { panel },
            sessionSecondsLeft(session, webServerEnv().WEB_SESSION_MAX_AGE_SECONDS),
          ),
        )
      : undefined;
  const canDraft = frozen && canIssueRfq(session);
  const draftKey = selectionDraftKey(session, rfq, canDraft);
  const details = canDraft
    ? 'تأمین‌کننده، قیمت واحد، مبلغ کل و پاسخ‌ها'
    : 'تأمین‌کننده، قیمت واحد و مبلغ کل';
  function rankedPanelHref(quotationId?: string): string {
    return buyerPanelHref({
      evaluation: '1',
      ranked: quotationId === undefined ? undefined : rankedQuotationTag(rfq, quotationId),
    });
  }
  function evaluationHref(quotationId?: string): string {
    return (
      rankedPanelHref(quotationId) +
      (quotationId === undefined ? '#rfq-evaluation' : '#rfq-ranked-quotation')
    );
  }
  const fields = mintFinalization(session, rfq, result.data);
  const requestedReview = quotation ?? comparison;
  const productHref =
    !requestedReview || requestedReview.kind === 'OK'
      ? marketplaceProductHref(session, rfq)
      : undefined;
  const view = (
    <div className="flex flex-col gap-3">
      {readinessBlockedBy ? (
        <Alert tone="warning">{evaluationBlockers[readinessBlockedBy]}</Alert>
      ) : (
        <p>
          {frozen
            ? 'ارزیابی نهایی شده است و امکان ویرایش وجود ندارد.'
            : 'ارزیابی برای بررسی نهایی آماده است.'}
        </p>
      )}
      {productHref && (
        <div className="flex flex-wrap items-center gap-2">
          <ButtonLink tone="quiet" href={productHref} referrerPolicy="no-referrer">
            مشاهدهٔ همین کالا در بازار
          </ButtonLink>
          <p className="text-sm text-content-muted">
            قیمت بازار را برای کل مقدار استعلام ({formatCount(rfq.totalQuantity)}) بررسی کنید. شرایط
            استعلام تغییر نمی‌کند.
          </p>
        </div>
      )}
      {rows.length ? (
        <>
          <p>فقط پیشنهادهای واجد شرایط با امتیازدهی کامل نمایش داده می‌شوند.</p>
          {frozen && <p>مشاهدهٔ {details} برای هر پیشنهاد جداگانه ثبت می‌شود.</p>}
          {comparable && !comparison && (
            <div className="flex flex-wrap gap-2">
              <ButtonLink
                tone="quiet"
                href={comparisonPanelHref(COMPARE_PRICES) + '#rfq-evaluation'}
              >
                مقایسه مبلغ کل پیشنهادهای رتبه‌دار (مشاهده ثبت می‌شود)
              </ButtonLink>
              <ButtonLink
                tone="quiet"
                href={comparisonPanelHref(COMPARE_ANSWERS) + '#rfq-evaluation'}
              >
                مقایسه پاسخ‌ها و مبلغ کل پیشنهادهای رتبه‌دار (مشاهده ثبت می‌شود)
              </ButtonLink>
            </div>
          )}
          {comparison && (
            <>
              {comparison.kind === 'OK' ? (
                <>
                  <p>
                    {compare === COMPARE_ANSWERS
                      ? 'مبلغ کل برای مقدار درخواستی محاسبه شده است. در نمای همه پیشنهادها، مبنای اختلاف کمترین مبلغ کل بین پیشنهادهای رتبه‌دار است.'
                      : 'اختلاف‌ها برای مقدار درخواستی و نسبت به کمترین مبلغ کل بین پیشنهادهای رتبه‌دار محاسبه شده‌اند.'}{' '}
                    رتبه‌ها تغییر نمی‌کنند و انتخاب برنده با خریدار است.
                  </p>
                  {compare === COMPARE_ANSWERS && (
                    <FinalistComparison
                      key={draftKey}
                      criteria={rfq.criteria.map(({ code, label }) => ({ code, label }))}
                      finalists={Array.from(comparison.data.values(), (column) => ({
                        quotationId: column.quotationId,
                        selectionHref: canDraft ? evaluationHref(column.quotationId) : undefined,
                        rank: column.rank,
                        total: column.total.toString(),
                        difference: formatMoney(column.difference),
                        answers: Object.fromEntries(column.answers),
                      }))}
                    />
                  )}
                </>
              ) : comparison.kind === 'MALFORMED' || comparison.kind === 'UNAVAILABLE' ? (
                <RfqReadFailure
                  description="خواندن مبلغ پیشنهادها برای مقایسه ممکن نشد."
                  failure={comparison}
                  retryHref={comparisonHref}
                />
              ) : (
                <Alert tone="warning">مقایسه مبلغ پیشنهادها در دسترس نیست.</Alert>
              )}
              <ButtonLink tone="quiet" href={evaluationHref()}>
                بازگشت به رتبه‌بندی
              </ButtonLink>
            </>
          )}
          {quotation && quotation.kind !== 'OK' && (
            <div id="rfq-ranked-quotation">
              {quotation.kind === 'MALFORMED' || quotation.kind === 'UNAVAILABLE' ? (
                <RfqReadFailure
                  description="خواندن جزئیات پیشنهاد ممکن نشد."
                  failure={quotation}
                  retryHref={selectedId ? rankedPanelHref(selectedId) : undefined}
                />
              ) : (
                <Alert tone="warning">جزئیات این پیشنهاد در دسترس نیست.</Alert>
              )}
              <ButtonLink tone="quiet" href={evaluationHref()}>
                بازگشت به رتبه‌بندی
              </ButtonLink>
            </div>
          )}
          <ul className="flex flex-col gap-3">
            {rows.map((row) => {
              const selected = bid?.quotationId === row.quotationId;
              const rule = justificationRule(row);
              const price =
                compare === COMPARE_PRICES && comparison?.kind === 'OK'
                  ? comparison.data.get(row.quotationId)
                  : undefined;
              const facts = (
                <dl className="grid gap-3 sm:grid-cols-3">
                  <Fact label="شناسه پیشنهاد">
                    <Identifier>{row.quotationId}</Identifier>
                  </Fact>
                  <Fact label="امتیاز وزنی کل">
                    <bdi dir="ltr">
                      {formatScaledDecimal(row.totalScaled, WEIGHTED_TOTAL_SCALE)}
                    </bdi>
                  </Fact>
                  <Fact label={frozen ? 'رتبه نهایی' : 'رتبه موقت'}>
                    {formatCount(row.rank)}
                    {row.tied && ' (مشترک)'}
                  </Fact>
                </dl>
              );
              return (
                <li key={row.quotationId} id={selected ? 'rfq-ranked-quotation' : undefined}>
                  {selected ? (
                    <Section
                      headingId="rfq-bid-review"
                      title="بررسی پیشنهاد نهایی"
                      description="این بررسی فقط برای مشاهده است و سفارشی ثبت نمی‌کند."
                      className="gap-3 p-4"
                    >
                      {facts}
                      <dl className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                        <Fact label="شناسه تأمین‌کننده">
                          <Identifier>{bid.supplierOrganizationId}</Identifier>
                        </Fact>
                        <Fact label="مقدار درخواستی">{formatCount(rfq.totalQuantity)}</Fact>
                        <Fact label="قیمت واحد">
                          <bdi>{formatMoney(bid.unitPriceMinor)}</bdi>
                        </Fact>
                        <Fact label="مبلغ کل برای مقدار درخواستی">
                          <bdi>{formatMoney(bid.total)}</bdi>
                        </Fact>
                      </dl>
                      <p className="text-sm font-semibold">{rule.guidance}</p>
                    </Section>
                  ) : (
                    facts
                  )}
                  {selected && canDraft && (
                    <div className="my-3 grid gap-4 lg:grid-cols-2" dir="rtl">
                      <SelectedAnswers criteria={rfq.criteria} answers={bid.answers} />
                      <RfqSelectionDraft
                        key={draftKey}
                        approvalHref={approvalHref ?? null}
                        recoveryHref={approvalPanelHref?.(APPROVAL_HISTORY) ?? null}
                        context={pageContext(session)}
                        quotationTag={rankedQuotationTag(rfq, row.quotationId)}
                        version={rfq.version}
                        required={rule.required}
                      />
                    </div>
                  )}
                  {price && (
                    <dl className="mt-3 grid gap-3 sm:grid-cols-2">
                      <Fact label="مبلغ کل برای مقدار درخواستی">
                        <bdi>{formatMoney(price.total)}</bdi>
                      </Fact>
                      <Fact label="اختلاف با کمترین مبلغ کل">
                        <bdi>{formatMoney(price.difference)}</bdi>
                      </Fact>
                    </dl>
                  )}
                  {frozen && (
                    <ButtonLink
                      tone="quiet"
                      href={evaluationHref(selected ? undefined : row.quotationId)}
                    >
                      {selected ? 'پنهان کردن جزئیات' : `مشاهده ${details}`}
                      <span className="sr-only"> پیشنهاد {row.quotationId}</span>
                    </ButtonLink>
                  )}
                </li>
              );
            })}
          </ul>
        </>
      ) : (
        <p>هنوز امتیاز کاملی برای نمایش وجود ندارد.</p>
      )}
      {/* A fragment-free GET drops the action state and keeps only the validated list origin. */}
      {fields && (
        <RfqFinalizeForm
          key={reviewerKey(session, rfq, 'finalization')}
          {...fields}
          refreshHref={rankedPanelHref()}
        />
      )}
    </div>
  );
  return { view, approvalHref };
}

const PERCENT_SCALE = 2;

function RfqDetails({
  rfq,
  cancelOptions,
  closeFields,
  quotation,
  quotationStatusOnly,
  showWindow,
}: {
  cancelOptions: RfqCancelOptions | null;
  closeFields: RfqCloseFields | null;
  quotation: QuotationRead | undefined;
  quotationStatusOnly: boolean;
  rfq: RfqDetail;
  showWindow: boolean;
}): React.JSX.Element {
  const verifiedQuotation = quotation && !('kind' in quotation) ? quotation : null;
  const fields = quotationStatusOnly ? null : (verifiedQuotation?.fields ?? null);
  const canRefreshQuotation =
    quotation && ('kind' in quotation ? quotation.kind === 'UNAVAILABLE' : quotationStatusOnly);
  return (
    <div className="flex flex-col gap-4">
      <Section
        headingId="rfq-detail"
        title="مشخصات استعلام"
        description="مهلت به وقت تهران است. از لحظه پایان مهلت، پیشنهاد پذیرفته نمی‌شود. وضعیت نمایش‌داده‌شده آخرین وضعیت ثبت‌شده است."
      >
        <dl className="grid gap-4 sm:grid-cols-2">
          <Fact label="وضعیت">
            <StatusBadge status={rfq.status} label={rfqLabel(rfq.status)} />
          </Fact>
          <Fact label="شناسه استعلام">
            <Identifier>{rfq.id}</Identifier>
          </Fact>
          <Fact label="کالا">
            <Identifier>{rfq.productId}</Identifier>
          </Fact>
          <Fact label="مقدار هنگام انتشار">{formatCount(rfq.totalQuantity)}</Fact>
          <Fact label="زمان انتشار">
            <ProcurementTime value={rfq.issuedAt} />
          </Fact>
          <Fact label="پایان مهلت پیشنهاد">
            <ProcurementTime value={rfq.quotationClosingAt} />
          </Fact>
          {rfq.closedAt ? (
            <Fact label="زمان بسته شدن">
              <ProcurementTime value={rfq.closedAt} />
            </Fact>
          ) : null}
          {rfq.cancelledAt ? (
            <Fact label="زمان لغو">
              <ProcurementTime value={rfq.cancelledAt} />
            </Fact>
          ) : null}
          <Fact label="نوع خرید">{tenderNatureLabel(rfq.procurementNature)}</Fact>
          {showWindow && rfq.aggregationId ? (
            <Fact label="منبع استعلام">
              <AggregationLink id={rfq.aggregationId} />
            </Fact>
          ) : null}
        </dl>
      </Section>
      {closeFields && (
        <Section headingId="rfq-close" title="بستن استعلام">
          <RfqCloseForm key={closeFields.baseline} {...closeFields} />
        </Section>
      )}
      <Section
        headingId="rfq-criteria"
        title="معیارهای اعلام‌شده در استعلام"
        description="محتوای پیشنهادها محرمانه است."
      >
        <ul className="flex flex-col gap-3">
          {rfq.criteria.map((criterion) => (
            <li key={criterion.code} className="rounded-lg border border-border p-3 wrap-anywhere">
              <p>
                <IsolatedText>{criterion.label}</IsolatedText> ·{' '}
                <Identifier>{criterion.code}</Identifier>
              </p>
              <p className="text-sm text-content-muted">
                وزن{' '}
                <bdi dir="ltr">
                  {formatScaledDecimal(String(criterion.weightBp), PERCENT_SCALE)}٪
                </bdi>{' '}
                · {scoringMethodLabel(criterion.scoringMethod)} · سقف امتیاز{' '}
                {formatCount(criterion.maxScore)}
              </p>
            </li>
          ))}
        </ul>
      </Section>
      {cancelOptions && (
        <Section headingId="rfq-cancel" title="لغو استعلام">
          <RfqCancelForm key={cancelOptions.reasons[0]?.baseline} {...cancelOptions} />
        </Section>
      )}
      {quotation !== undefined && (
        <Section
          headingId="rfq-quotation"
          title="پیشنهاد محرمانه"
          actions={canRefreshQuotation ? <QuotationStatusRefresh /> : undefined}
          description={
            quotationStatusOnly
              ? 'این بخش فقط برای پیگیری است. آخرین وضعیت ثبت‌شده لزوماً نتیجه آخرین تلاش شما برای ارسال را مشخص نمی‌کند.'
              : undefined
          }
        >
          {quotation === null ? (
            <ProcurementReadError
              description="وضعیت پیشنهاد خوانده نشد. دسترسی خود را بررسی کنید و دوباره تلاش کنید."
              correlationId="در دسترس نیست"
            />
          ) : 'kind' in quotation ? (
            <ErrorState
              className="wrap-anywhere"
              description="وضعیت پیشنهاد خوانده نشد. به‌روزرسانی وضعیت، پیشنهاد را دوباره ارسال نمی‌کند."
              correlationId={quotation.correlationId}
            />
          ) : fields || quotation.receipt ? (
            <QuotationForm
              // Withdrawal keeps the receipt digest. Refresh the form's local copy on status changes.
              key={fields?.baseline ?? `${quotation.receipt?.receipt}:${quotation.receipt?.status}`}
              fields={fields}
              initialReceipt={quotation.receipt}
              criteria={rfq.criteria}
            />
          ) : quotationStatusOnly ? (
            <p>
              هنوز رسیدی برای سازمان شما یافت نشد. اگر پاسخ ارسال قبلی را نگرفته‌اید، دوباره وضعیت
              را بررسی کنید.
            </p>
          ) : (
            <p>تا این لحظه پیشنهادی از سازمان شما ثبت نشده است.</p>
          )}
        </Section>
      )}
    </div>
  );
}

function QuotationComparison({
  rfq,
  items,
}: {
  rfq: Pick<RfqDetail, 'criteria' | 'totalQuantity'>;
  items: OpenedItems;
}): React.JSX.Element {
  const columns = items.map((item) => ({
    ...comparisonColumn(item, BigInt(rfq.totalQuantity)),
    price: formatMoney(item.content.unitPriceMinor),
  }));
  const title = 'مقایسه پیشنهادهای گشوده‌شده';
  const rowHeader = 'sticky start-0 w-32 min-w-28 bg-surface-base p-3 text-start wrap-anywhere';
  return (
    <TableScroll label={title}>
      <table className="w-full text-start text-sm">
        <caption className="py-2 text-start font-semibold">{title}</caption>
        <thead>
          <tr>
            <th scope="col" className={rowHeader}>
              شناسه پیشنهاد
            </th>
            {columns.map(({ quotationId }) => (
              <th key={quotationId} scope="col" className="min-w-52 p-3 text-start wrap-anywhere">
                <Identifier>{quotationId}</Identifier>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          <tr className="border-t border-border">
            <th scope="row" className={rowHeader}>
              قیمت واحد
            </th>
            {columns.map((column) => (
              <td key={column.quotationId} className="p-3 whitespace-nowrap">
                <bdi>{column.price}</bdi>
              </td>
            ))}
          </tr>
          <tr className="border-t border-border">
            <th scope="row" className={rowHeader}>
              قیمت کل
            </th>
            {columns.map(({ quotationId, total }) => (
              <td key={quotationId} className="p-3 whitespace-nowrap">
                <bdi>{formatMoney(total)}</bdi>
              </td>
            ))}
          </tr>
          {rfq.criteria.map(({ code, label }) => (
            <tr key={code} className="border-t border-border align-top">
              <th scope="row" className={rowHeader}>
                <IsolatedText>{label}</IsolatedText>
                <div className="text-xs font-normal text-content-muted">
                  <Identifier>{code}</Identifier>
                </div>
              </th>
              {columns.map(({ quotationId, answers }) => (
                <td key={quotationId} className="max-w-80 p-3 whitespace-pre-wrap wrap-anywhere">
                  <IsolatedText>{answers.get(code)}</IsolatedText>
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </TableScroll>
  );
}

async function buyerQuotations({
  buyerPanelHref,
  assess,
  session,
  rfq,
  result,
}: {
  buyerPanelHref: BuyerPanelHref;
  session: WebSession;
  rfq: RfqDetail;
  assess: boolean;
  result: Awaited<ReturnType<typeof fetchBuyerQuotations>>;
}): Promise<React.JSX.Element> {
  if (result.kind === 'MALFORMED' || result.kind === 'UNAVAILABLE')
    return <RfqReadFailure failure={result} description="بررسی پیشنهادها ممکن نشد." />;
  if (result.kind !== 'OK')
    return <Alert tone="warning">دسترسی به پیشنهادهای این استعلام امکان‌پذیر نیست.</Alert>;
  const { data } = result;
  const fields = !data.opened && mintOpening(session, rfq);
  const opening = fields && <RfqOpeningForm key={fields.propose} {...fields} />;
  if (!data.count)
    return (
      <>
        <p>پیشنهاد فعالی ثبت نشده است.</p>
        {opening}
      </>
    );
  const eligible = data.opened && canRequestEvaluation(session, rfq);
  // Both reads are audited. Only request the matrix on explicit evaluator intent.
  const evaluations = eligible && assess ? await prepareEvaluations(session, rfq, data) : null;
  // The enclosing list item keys each form by quotation, even if bids reorder.
  const evaluationKey = evaluations && reviewerKey(session, rfq, 'evaluation');
  return (
    <>
      {opening}
      {eligible && !assess && (
        <ButtonLink
          href={
            buyerPanelHref({
              review: '1',
              assess: '1',
            }) + '#rfq-review'
          }
        >
          بررسی دسترسی و ثبت ارزیابی (مشاهده دوباره ثبت می‌شود)
        </ButtonLink>
      )}
      {eligible && assess && !evaluations && (
        <Alert tone="warning">دسترسی به ثبت ارزیابی تأیید نشد.</Alert>
      )}
      <p>تعداد پیشنهادهای فعال: {formatCount(data.count)}</p>
      {data.opened && data.items.length > 1 && <QuotationComparison rfq={rfq} items={data.items} />}
      <ol className="flex flex-col gap-3">
        {data.opened
          ? data.items.map((item) => {
              const fields = evaluations?.get(item.quotationId);
              return (
                <li
                  key={item.quotationId}
                  className="rounded-lg border border-border p-3 wrap-anywhere"
                >
                  <dl className="grid gap-3 sm:grid-cols-2">
                    <Fact label="شناسه تأمین‌کننده">
                      <Identifier>{item.supplierOrganizationId}</Identifier>
                    </Fact>
                    <Fact label="شناسه پیشنهاد">
                      <Identifier>{item.quotationId}</Identifier>
                    </Fact>
                    <Fact label="زمان دریافت">
                      <ProcurementTime value={item.receivedAt} />
                    </Fact>
                    <Fact label="قیمت واحد">
                      <bdi>{formatMoney(item.content.unitPriceMinor)}</bdi>
                    </Fact>
                  </dl>
                  {item.content.answers.map((answer) => (
                    <p key={answer.criterionCode} className="mt-2 whitespace-pre-wrap">
                      <strong>
                        <IsolatedText>
                          {rfq.criteria.find((c) => c.code === answer.criterionCode)?.label ??
                            answer.criterionCode}
                        </IsolatedText>
                      </strong>{' '}
                      — <IsolatedText>{answer.answer}</IsolatedText>
                    </p>
                  ))}
                  {item.content.note && (
                    <p className="mt-2 whitespace-pre-wrap">
                      یادداشت تأمین‌کننده — <IsolatedText>{item.content.note}</IsolatedText>
                    </p>
                  )}
                  {fields === null && <p>شما از ارزیابی این پیشنهاد کناره‌گیری کرده‌اید.</p>}
                  {fields && (
                    <RfqEvaluationForm key={evaluationKey} {...fields} criteria={rfq.criteria} />
                  )}
                </li>
              );
            })
          : data.items.map(({ receivedAt }, index) => (
              <li key={index}>
                زمان دریافت پیشنهاد {formatCount(index + 1)} —{' '}
                <ProcurementTime value={receivedAt} />
              </li>
            ))}
      </ol>
    </>
  );
}
