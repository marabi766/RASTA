import { redirect } from 'next/navigation';
import type { ReactElement } from 'react';
import { DemoModeNotice } from '@/app/DemoModeNotice';
import { PortalSidebar } from '@/app/PortalSidebar';
import { PortalTenantName } from '@/app/PortalTenantName';
import { formatMoney, groupDigits, toPersianDigits } from '@/lib/format';
import { currentSession } from '@/server/current-session';
import { fetchDemoMode } from '@/server/demo-mode';
import { pageHref, pageParams } from '@/server/page-context';
import { FLASH_PARAM } from '@/lib/form-fields';
import { readFlash } from '@/server/flash';
import type { WebSession } from '@/server/session';
import { OfferForm } from './OfferForm';
import {
  listSellerOffers,
  mintSellerForm,
  OFFER_SAVED,
  type SellerOffer,
} from '@/server/seller-offers';
import { actingScope } from '@/server/session-organization';
import {
  Alert,
  AppShell,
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

export const dynamic = 'force-dynamic';

const STATUS_LABELS: Record<SellerOffer['status'], string> = {
  DRAFT: 'پیش‌نویس',
  PUBLISHED: 'منتشرشده',
  SUSPENDED: 'تعلیق‌شده',
  WITHDRAWN: 'پس‌گرفته‌شده',
};

function sellerForm(session: WebSession, offer: SellerOffer | null = null): ReactElement {
  const form = mintSellerForm(session, offer);
  return (
    <OfferForm key={form.submissionId} csrfToken={session.csrfToken} offer={offer} {...form} />
  );
}

function OffersTable({
  session,
  offers,
}: {
  session: WebSession;
  offers: readonly SellerOffer[];
}): ReactElement {
  return (
    <TableScroll label="پیشنهادهای فروش سازمان">
      <table className="w-full border-collapse text-sm">
        <caption className="sr-only">وضعیت، قیمت و موجودی پیشنهادهای فروش سازمان</caption>
        <thead>
          <tr className="border-b border-border text-content-muted">
            {[
              'شناسه پیشنهاد',
              'شناسه کالا یا خدمت',
              'وضعیت',
              'قیمت واحد',
              'موجودی اعلام‌شده',
              'ویرایش',
            ].map((title) => (
              <th key={title} scope="col" className="p-3 text-start font-medium">
                {title}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {offers.map((offer) => (
            <tr key={offer.id} className="border-b border-border">
              <th scope="row" className="p-3 text-start font-medium">
                <Identifier>{offer.id}</Identifier>
              </th>
              <td className="p-3">
                <Identifier>{offer.productId}</Identifier>
              </td>
              <td className="p-3">
                <StatusBadge status={offer.status} label={STATUS_LABELS[offer.status]} />
              </td>
              <td className="whitespace-nowrap p-3">{formatMoney(offer.unitPriceMinor)}</td>
              <td className="p-3">
                {toPersianDigits(groupDigits(String(offer.availableQuantity)))}
              </td>
              <td className="p-3 align-top">
                {(offer.status === 'DRAFT' || offer.status === 'PUBLISHED') && (
                  <details>
                    <summary className="cursor-pointer text-accent-on-surface">
                      ویرایش پیشنهاد
                    </summary>
                    <div className="min-w-60">{sellerForm(session, offer)}</div>
                  </details>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </TableScroll>
  );
}

export default async function SellerOffersPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}): Promise<ReactElement> {
  const session = await currentSession();
  if (!session) redirect('/login?returnTo=/marketplace/offers');

  const params = await pageParams(session, searchParams);
  const { cursor } = params;
  const result = await listSellerOffers(session, cursor);
  const nextCursor = result.kind === 'OK' ? result.data.nextCursor : null;
  const showFirst = cursor !== undefined && result.kind !== 'FORBIDDEN';
  const mode = result.kind === 'OK' ? await fetchDemoMode(session) : null;

  return (
    <AppShell
      key={actingScope(session)}
      topBar={
        <TopBar
          organizationName={<PortalTenantName session={session} />}
          logoutCsrfToken={session.csrfToken}
        />
      }
      sidebar={<PortalSidebar session={session} currentHref="/marketplace" />}
    >
      <PageHeader
        title="پیشنهادهای فروش سازمان"
        description="پیشنهادهای سازمان فعال را اینجا بررسی کنید. پیش‌نویس‌ها برای خریداران نمایش داده نمی‌شوند."
      />
      {mode && <DemoModeNotice mode={mode} />}
      {mode === 'UNKNOWN' && (
        <Alert tone="warning" title="وضعیت پرداخت مشخص نیست">
          مشخص نیست پرداخت‌ها شبیه‌سازی‌شده‌اند یا واقعی.
        </Alert>
      )}
      {readFlash(session, params[FLASH_PARAM], 'offers', [OFFER_SAVED]) && (
        <Alert tone="success" title="درخواست شما ثبت شد">
          وضعیت فعلی پیشنهاد را در فهرست بررسی کنید.
        </Alert>
      )}
      {result.kind === 'OK' && (
        <Section headingId="seller-offer-create" title="انتشار پیشنهاد جدید">
          <p className="text-sm text-content-muted">
            موجودی اعلام‌شده، توان تأمین شماست و موجودی انبار را تغییر نمی‌دهد. قیمت سفارش‌های
            ثبت‌شده با ویرایش پیشنهاد تغییر نمی‌کند.
          </p>
          {sellerForm(session)}
        </Section>
      )}
      <Section headingId="seller-offers" title="فهرست پیشنهادها">
        {result.kind === 'FORBIDDEN' && <NoAccessState />}
        {result.kind === 'INVALID_CURSOR' && (
          <Alert tone="warning" title="پیوند این صفحه معتبر نیست">
            فهرست پیشنهادها را از صفحهٔ نخست باز کنید.
          </Alert>
        )}
        {(result.kind === 'UNAVAILABLE' || result.kind === 'MALFORMED') && (
          <ErrorState
            title="دریافت پیشنهادها ممکن نشد"
            correlationId={result.correlationId}
            code={result.kind === 'MALFORMED' ? 'CONTRACT_MISMATCH' : `UPSTREAM_${result.status}`}
          />
        )}
        {result.kind === 'OK' &&
          (result.data.items.length === 0 ? (
            <EmptyState
              title={showFirst ? 'به پایان فهرست رسیدید' : 'هنوز پیشنهادی ثبت نشده است'}
              description={
                showFirst
                  ? 'پیشنهاد دیگری برای نمایش وجود ندارد.'
                  : 'این سازمان فعلاً پیشنهاد فروشی ندارد.'
              }
            />
          ) : (
            <>
              <p className="mb-3 text-sm text-content-muted">
                پیشنهادها به ترتیب نزولی شناسه نمایش داده می‌شوند. موجودی را فروشنده اعلام کرده است
                و ممکن است با موجودی انبار متفاوت باشد.
              </p>
              <OffersTable session={session} offers={result.data.items} />
            </>
          ))}
        {(showFirst || nextCursor) && (
          <nav aria-label="صفحه‌بندی پیشنهادها" className="mt-4 flex flex-wrap gap-3">
            {showFirst && (
              <ButtonLink href="/marketplace/offers" tone="quiet">
                صفحهٔ نخست
              </ButtonLink>
            )}
            {nextCursor && (
              <ButtonLink
                href={pageHref(session, '/marketplace/offers', { cursor: nextCursor })}
                tone="secondary"
                rel="next"
              >
                صفحهٔ بعد
              </ButtonLink>
            )}
          </nav>
        )}
      </Section>
    </AppShell>
  );
}
