import { createHmac } from 'node:crypto';
import { notFound, redirect } from 'next/navigation';
import { PortalSidebar } from '@/app/PortalSidebar';
import { PortalTenantName } from '@/app/PortalTenantName';
import { formatMoney } from '@/lib/format';
import { currentSession } from '@/server/current-session';
import { webServerEnv } from '@/server/env';
import { pageParamsWithContext } from '@/server/page-context';
import { tokenPerson, type TokenAuthority } from '@/server/realm-roles';
import { approverInboxHref, INBOX_PATH, readApproverInbox } from '@/server/rfq-approver-inbox';
import { approverTransportFor } from '@/server/rfq-approval-bindings';
import { rfqEnabled } from '@/server/rfq-capability';
import type { WebSession } from '@/server/session';
import { actingScope, sessionAuthority } from '@/server/session-organization';
import {
  AppShell,
  ButtonLink,
  EmptyState,
  ErrorState,
  Identifier,
  NoAccessState,
  PageHeader,
  Section,
  TopBar,
} from '@/ui';
import { Fact, formatCount } from '../../ProcurementFacts';
import { ProcurementReadError } from '../../ProcurementReadError';
import { ApprovalFinder } from './ApprovalFinder';
import { ReviewForm } from './ReviewForm';

export const dynamic = 'force-dynamic';

type InboxItem = Extract<
  Awaited<ReturnType<typeof readApproverInbox>>,
  { kind: 'OK' }
>['items'][number];

// Keep the original selection (and its submission ID) across a re-read. The
// review token is freshly sealed on each read. Only an opaque key crosses to React.
function reviewDraftKey(
  session: WebSession,
  authority: TokenAuthority,
  step: Omit<InboxItem, 'review'>,
): string {
  const person = tokenPerson(session.accessToken);
  return createHmac('sha256', webServerEnv().WEB_SESSION_SECRET)
    .update(
      JSON.stringify([
        'rasta-web/rfq-approval-review/v1',
        authority.organizationId,
        [...new Set(authority.roles)].sort(),
        session.subject,
        person?.actorId,
        person?.platformUser,
        person?.memberships.slice().sort(),
        session.csrfToken,
        step,
      ]),
    )
    .digest('base64url');
}

function StepActions({
  refreshHref,
  headingId,
  csrf,
  review,
}: {
  refreshHref: string;
  headingId: string;
  csrf: string;
  review: { scope: string; token: string } | undefined;
}): React.JSX.Element {
  const refreshLink = (
    <ButtonLink
      href={refreshHref}
      tone="secondary"
      referrerPolicy="no-referrer"
      className="mt-4"
      aria-describedby={headingId}
    >
      به‌روزرسانی این گام
    </ButtonLink>
  );
  return review ? (
    <ReviewForm scope={review.scope} csrf={csrf} review={review.token} refreshLink={refreshLink} />
  ) : (
    refreshLink
  );
}

export default async function ApprovalsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}): Promise<React.JSX.Element> {
  if (!rfqEnabled()) notFound();
  const session = await currentSession();
  if (!session) redirect('/login?returnTo=' + encodeURIComponent(INBOX_PATH));
  const authority = sessionAuthority(session);
  if (!authority?.organizationId) notFound();
  const context = await pageParamsWithContext(session, searchParams);
  // Bare visits and stripped refresh links are indistinguishable. Require the
  // same context-only link as the home shortcut to start a new list read.
  const inboxHref = approverInboxHref(session);
  const result = await readApproverInbox(
    session,
    context.kind === 'bare' ? { kind: 'rejected', params: {} } : context,
    { transport: approverTransportFor(session) },
  );
  const steps =
    result.kind === 'OK'
      ? result.items.map(({ approvalId, currentStepOrder, terms, refreshHref, review }, index) => ({
          buyerId: terms.organizationId,
          rfqId: terms.rfqId,
          card: (
            <Section
              key={terms.organizationId + ':' + approvalId}
              headingId={'approval-' + index}
              title={
                <>
                  گام {formatCount(currentStepOrder)} · درخواست{' '}
                  <Identifier>{approvalId}</Identifier>
                </>
              }
            >
              <dl className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
                <Fact label="سازمان خریدار">
                  <Identifier>{terms.organizationId}</Identifier>
                </Fact>
                <Fact label="استعلام">
                  <Identifier>{terms.rfqId}</Identifier> · نسخه {formatCount(terms.rfqVersion)}
                </Fact>
                <Fact label="سازمان تأمین‌کننده">
                  <Identifier>{terms.supplierOrganizationId}</Identifier>
                </Fact>
                <Fact label="پیشنهاد قیمت">
                  <Identifier>{terms.quotationId}</Identifier> · ویرایش{' '}
                  {formatCount(terms.revision)}
                </Fact>
                <Fact label="رتبه پیشنهاد">
                  {formatCount(terms.rank)} {terms.tied ? ' (مشترک)' : ' (منفرد)'}
                </Fact>
                <Fact label="مقدار">{formatCount(terms.quantity)}</Fact>
                <Fact label="قیمت واحد">
                  <bdi>{formatMoney(terms.unitPriceMinor)}</bdi>
                </Fact>
                <Fact label="مبلغ کل">
                  <bdi>{formatMoney(terms.amountMinor)}</bdi>
                </Fact>
                <Fact label="اثر انگشت ماتریس ارزیابی">
                  <Identifier>{terms.matrixDigest}</Identifier>
                </Fact>
                <div className="col-span-full">
                  <dt className="text-sm text-content-muted">دلیل انتخاب</dt>
                  <dd className="whitespace-pre-wrap wrap-anywhere">
                    <bdi>{terms.justification ?? 'ثبت نشده است'}</bdi>
                  </dd>
                </div>
              </dl>
              <StepActions
                refreshHref={refreshHref}
                headingId={'approval-' + index}
                csrf={session.csrfToken}
                review={
                  review
                    ? {
                        token: review,
                        scope: reviewDraftKey(session, authority, {
                          approvalId,
                          currentStepOrder,
                          terms,
                          refreshHref,
                        }),
                      }
                    : undefined
                }
              />
            </Section>
          ),
        }))
      : [];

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
      <PageHeader
        title="کارتابل تأیید سفارش خرید"
        description="شرایط ثبت‌شده هنگام درخواست را برای گام جاری ببینید."
      />
      <div dir="rtl" className="flex flex-col gap-6">
        {result.kind === 'FORBIDDEN' && (
          <NoAccessState description="کارتابل برای سازمان یا نقش فعلی در دسترس نیست." />
        )}
        {result.kind === 'UNAVAILABLE' &&
          (result.recovery ? (
            <>
              <ErrorState
                className="wrap-anywhere"
                title="دریافت جزئیات این گام ممکن نشد"
                description="کمی بعد دوباره تلاش کنید یا به کارتابل برگردید."
                correlationId={result.correlationId}
              />
              <nav aria-label="پیوندهای گام انتخاب‌شده" className="flex flex-wrap gap-3">
                <ButtonLink href={result.recovery.refreshHref} referrerPolicy="no-referrer">
                  تلاش دوباره برای مشاهدهٔ این گام
                </ButtonLink>
                <ButtonLink
                  href={result.recovery.returnHref}
                  tone="secondary"
                  referrerPolicy="no-referrer"
                >
                  بازگشت به کارتابل
                </ButtonLink>
              </nav>
            </>
          ) : (
            <ProcurementReadError
              description="دریافت کارتابل ممکن نشد. کمی بعد دوباره تلاش کنید."
              correlationId={result.correlationId}
            />
          ))}
        {result.kind === 'EXPIRED' && context.kind === 'bare' && (
          <EmptyState
            title="برای مشاهدهٔ درخواست‌ها، کارتابل سازمان فعلی را باز کنید."
            action={<ButtonLink href={inboxHref}>مشاهدهٔ کارتابل</ButtonLink>}
          />
        )}
        {(result.kind === 'STALE' || (result.kind === 'EXPIRED' && context.kind !== 'bare')) && (
          <EmptyState
            title={
              result.kind === 'STALE'
                ? 'گام انتخاب‌شده دیگر در دسترس نیست'
                : 'پیوند صفحه معتبر نیست'
            }
            action={
              <ButtonLink
                href={result.kind === 'STALE' ? result.returnHref : inboxHref}
                referrerPolicy="no-referrer"
              >
                بازگشت به کارتابل
              </ButtonLink>
            }
          />
        )}
        {result.kind === 'OK' && (
          <>
            {result.items.length === 0 && (
              <EmptyState
                title={
                  result.first
                    ? 'درخواستی در انتظار تأیید شما نیست'
                    : 'درخواست دیگری برای نمایش نیست'
                }
              />
            )}
            {result.returnHref ? (
              <>
                {steps.map(({ card }) => card)}
                <ButtonLink
                  href={result.returnHref}
                  tone="secondary"
                  referrerPolicy="no-referrer"
                  className="self-start"
                >
                  بازگشت به کارتابل
                </ButtonLink>
              </>
            ) : (
              <>
                {steps.length > 0 && (
                  <ApprovalFinder
                    key={String(context.params.cursor ?? 'first')}
                    steps={steps}
                    csrf={session.csrfToken}
                    nextHref={result.nextHref}
                    initialFilters={result.filters}
                  />
                )}
                <nav aria-label="صفحه‌های کارتابل" className="flex flex-wrap gap-3">
                  {!result.first && (
                    <ButtonLink
                      href={result.firstHref ?? inboxHref}
                      tone="secondary"
                      referrerPolicy="no-referrer"
                    >
                      صفحه اول
                    </ButtonLink>
                  )}
                  {result.previousHref && (
                    <ButtonLink
                      href={result.previousHref}
                      tone="secondary"
                      referrerPolicy="no-referrer"
                    >
                      صفحه قبل
                    </ButtonLink>
                  )}
                  {result.nextHref && (
                    <ButtonLink href={result.nextHref} referrerPolicy="no-referrer">
                      صفحه بعد
                    </ButtonLink>
                  )}
                </nav>
              </>
            )}
          </>
        )}
      </div>
    </AppShell>
  );
}
