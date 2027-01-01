import { CatalogueSearchField } from '@/app/CatalogueSearchFields';
import { notFound, redirect } from 'next/navigation';

import { Alert, AppShell, Button, ButtonLink, PageHeader, TopBar } from '@/ui';
import { PENDING_UNCHECKED_MESSAGE, PRODUCT_ID_PATTERN } from '@/lib/demand-commands';
import { toPersianDigits } from '@/lib/format';
import type { InContext } from '@/lib/page-context';
import { currentSession } from '@/server/current-session';
import { demandListNavigation, type DemandListNavigation } from '@/server/demand-list-navigation';
import { DEMAND_SUBMIT_UNRESOLVED, mintDemandSubmission } from '@/server/demand-replay';
import { fetchAggregation, fetchDemands } from '@/server/demands';
import { catalogueQuery, MAX_CATALOGUE_QUERY, searchCatalogueChoices } from '@/server/marketplace';
import { moduleEnabled } from '@/server/province';
import type { WebSession } from '@/server/session';
import { discoveryViews, procurementEnabled } from '@/server/rfq-capability';
import { aggregationSettingAccess } from '@/server/rfq-discovery-policy';
import { pageContext, pageParams, type PageParams } from '@/server/page-context';
import { actingScope, sessionAuthority } from '@/server/session-organization';
import { readReleaseFeedback } from '@/server/release-feedback';
import { readUnresolved, releaseToken } from '@/server/unresolved-request';
import { ContextField } from '@/app/ContextField';
import { PortalSidebar } from '@/app/PortalSidebar';
import { PortalTenantName } from '@/app/PortalTenantName';
import { ReleaseFeedback } from '@/app/ReleaseFeedback';

import { DemandForm } from './DemandForm';
import { DemandsScreen, demandsHref } from './DemandsScreen';
import { UnresolvedDemandNotice } from './UnresolvedDemandNotice';
import { aggregationProduct } from './aggregation-product';
import { contributionHref, contributionOrigin, signContribution } from './contribution-origin';

/**
 * The `/procurement/demands` route — نیازهای تدارکات (EXP-004, COM-007): this
 * organization's demands, and the form that registers one.
 *
 * The pinned aggregation grant covers both the list and the submission form.
 * Check it before looking up any held submission for this organization.
 */
export const dynamic = 'force-dynamic';

// Only a fresh submission may choose a new product. Keep the GET separate so the
// demand's note, quantity, CSRF token and replay credentials never enter a URL.
async function newDemand(
  session: WebSession,
  list: InContext<DemandListNavigation>,
  params: PageParams,
  recoveryHref: string,
): Promise<React.JSX.Element> {
  const formProps = { csrfToken: session.csrfToken, recoveryHref };
  // Resolve the product from an owned window, never from URL product or quantity fields.
  if (params.fromAggregation !== undefined) {
    const origin = contributionOrigin.safeParse(params).data;
    const source = origin ? await fetchAggregation(session, origin.fromAggregation) : null;
    const window = source?.kind === 'OK' ? source.data : null;
    const submission = window && aggregationProduct(window) ? mintDemandSubmission(session) : null;
    return (
      <>
        {origin && window && submission ? (
          <DemandForm
            key={`${contributionHref(list.context, origin)}:${window.productId}`}
            {...formProps}
            submission={submission}
            contribution={signContribution(session, submission.id, origin)}
            aggregation={{
              productId: window.productId,
              totalQuantity: window.totalQuantity,
              minQuantity: window.setting.minQuantity,
              closesAt: window.closesAt,
            }}
          />
        ) : (
          <Alert tone="warning">باز بودن پنجرهٔ تجمیع برای این کالا تأیید نشد.</Alert>
        )}
        <div className="flex flex-wrap gap-2">
          {origin && window && (
            <ButtonLink href={contributionHref(list.context, origin)} tone="secondary">
              بازگشت به خرید تجمیعی
            </ButtonLink>
          )}
          <ButtonLink href={demandsHref(list)} tone="secondary">
            انتخاب کالای دیگر
          </ButtonLink>
        </div>
      </>
    );
  }

  if (!moduleEnabled('parts')) {
    return <DemandForm {...formProps} submission={mintDemandSubmission(session)} />;
  }

  const query = catalogueQuery.safeParse(params.q);
  const result = query.success ? await searchCatalogueChoices(session, query.data) : null;
  const products =
    result?.kind === 'OK' ? result.data.items.filter(({ id }) => PRODUCT_ID_PATTERN.test(id)) : [];
  // A fresh catalogue read can change the unit even for the same query and ID.
  const submission = mintDemandSubmission(session);
  return (
    <>
      <form
        method="get"
        action="/procurement/demands"
        aria-label="جست‌وجوی کالا"
        className="grid gap-3 sm:grid-cols-field-action sm:items-end"
      >
        <ContextField context={list.context} />
        {list.status && <input type="hidden" name="status" value={list.status} />}
        {list.cursor && <input type="hidden" name="cursor" value={list.cursor} />}
        {list.history && <input type="hidden" name="history" value={list.history} />}
        <CatalogueSearchField
          name="q"
          label="نام، کد یا شناسه کالا"
          value={query.data ?? ''}
          maxLength={MAX_CATALOGUE_QUERY}
          required
        />
        <Button type="submit">جست‌وجو در بازار</Button>
      </form>
      {params.q !== undefined && !query.success && (
        <Alert tone="warning">
          نام، کد یا شناسه کالا را تا {toPersianDigits(String(MAX_CATALOGUE_QUERY))} نویسه وارد
          کنید.
        </Alert>
      )}
      {result && result.kind !== 'OK' && (
        <Alert tone="warning">
          {result.kind === 'FORBIDDEN'
            ? 'به فهرست بازار دسترسی ندارید.'
            : 'دریافت فهرست بازار ممکن نشد.'}{' '}
          می‌توانید شناسه کالا را دستی وارد کنید.
        </Alert>
      )}
      {result?.kind === 'OK' && !products.length && (
        <Alert tone="info">
          کالایی برای ثبت نیاز پیدا نشد. نام دیگری را جست‌وجو کنید یا شناسه کالا را وارد کنید.
        </Alert>
      )}
      {products.length > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-sm text-content-muted">
            پیش از ثبت، شناسه کالا، واحد و مقدار را بازبینی و تأیید کنید.
          </p>
          <noscript>
            برای بازبینی فهرست، جاوااسکریپت را فعال کنید یا شناسه کالا را دستی وارد کنید.
          </noscript>
          <ButtonLink href={demandsHref(list)} tone="secondary">
            ورود دستی شناسه کالا
          </ButtonLink>
        </div>
      )}
      <DemandForm
        key={products.length ? submission.id : query.data}
        {...formProps}
        submission={submission}
        products={products}
      />
    </>
  );
}

export default async function DemandsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}): Promise<React.JSX.Element> {
  if (!procurementEnabled()) notFound();
  const session = await currentSession();
  if (!session) redirect('/login?returnTo=/procurement/demands');
  const views = discoveryViews(session);
  if (!views.includes('aggregations')) notFound();

  // Parameters drawn for another organization are dropped (`page-context.ts`):
  // a switch of organization starts from the first page, unfiltered.
  const params = await pageParams(session, searchParams);
  const { query, pagination } = demandListNavigation(session, params);
  const { status, cursor } = query;
  const context = pageContext(session);
  const recoveryHref = demandsHref({ context });

  const [result, pending] = await Promise.all([
    fetchDemands(session, { status, cursor }),
    readUnresolved(session, DEMAND_SUBMIT_UNRESOLVED),
  ]);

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
        title="نیازهای تدارکات"
        description="نیازهایی که این سازمان ثبت کرده و پنجره تجمیعی که هر کدام به آن پیوسته است."
      />
      {aggregationSettingAccess(sessionAuthority(session)) ? (
        <div className="mt-4">
          <ButtonLink href="/procurement/aggregation-settings" tone="secondary">
            تنظیمات تجمیع نیازها
          </ButtonLink>
        </div>
      ) : null}
      <div className="mt-4">
        <ButtonLink href="/procurement/discovery" tone="secondary">
          {views.includes('buyer') ? 'خریدهای تجمیعی و استعلام‌ها' : 'خریدهای تجمیعی'}
        </ButtonLink>
      </div>
      <div className="mt-4">
        <DemandsScreen
          result={result}
          query={{ ...query, context }}
          pagination={result.kind === 'OK' ? pagination(result.data.nextCursor) : undefined}
          create={
            <div className="flex flex-col gap-4">
              <ReleaseFeedback
                surface="demand-submission"
                outcome={readReleaseFeedback(
                  session,
                  { surface: 'demand-submission' },
                  params,
                  pending.kind === 'NONE',
                )}
              />
              {pending.kind === 'UNAVAILABLE' ||
              (pending.kind === 'PENDING' && result.kind !== 'OK') ? (
                // A fresh GET checks both reads under the current pin. Keep the
                // hold untouched and offer neither release nor replay meanwhile.
                <Alert tone="warning">
                  <div className="flex flex-col items-start gap-3">
                    <p>
                      {pending.kind === 'UNAVAILABLE'
                        ? PENDING_UNCHECKED_MESSAGE
                        : 'وضعیت ثبت نیاز پیشین هنوز روشن نیست. تا زمانی که فهرست نیازها در دسترس نباشد، امکان ارسال دوباره یا ثبت نیاز تازه وجود ندارد.'}
                    </p>
                    <ButtonLink href={recoveryHref} tone="secondary">
                      بررسی دوباره وضعیت ثبت نیاز
                    </ButtonLink>
                  </div>
                </Alert>
              ) : pending.kind === 'PENDING' ? (
                <>
                  <UnresolvedDemandNotice
                    request={pending.request}
                    csrfToken={session.csrfToken}
                    releaseToken={releaseToken(session, DEMAND_SUBMIT_UNRESOLVED, pending.request)}
                    now={pending.now}
                    listHref={recoveryHref}
                  />
                  {pending.request.ref ? (
                    // The held request keeps its key and its signed stamp,
                    // rebuilt from the server's record, never from a response.
                    <DemandForm
                      csrfToken={session.csrfToken}
                      recoveryHref={recoveryHref}
                      submission={{ id: pending.request.key, replay: pending.request.ref }}
                    />
                  ) : null}
                </>
              ) : (
                await newDemand(session, { ...query, context }, params, recoveryHref)
              )}
            </div>
          }
        />
      </div>
    </AppShell>
  );
}
