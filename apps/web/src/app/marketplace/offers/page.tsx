import { redirect } from 'next/navigation';
import type { ReactElement } from 'react';
import { DemoModeNotice } from '@/app/DemoModeNotice';
import { PortalSidebar } from '@/app/PortalSidebar';
import { PortalTenantName } from '@/app/PortalTenantName';
import { formatMoney, groupDigits, toPersianDigits } from '@/lib/format';
import { currentSession } from '@/server/current-session';
import { fetchDemoMode } from '@/server/demo-mode';
import { listSellerOffers, type SellerOffer } from '@/server/seller-offers';
import { actingScope } from '@/server/session-organization';
import {
  Alert,
  AppShell,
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

function OffersTable({ offers }: { offers: readonly SellerOffer[] }): ReactElement {
  return (
    <TableScroll label="پیشنهادهای فروش سازمان">
      <table className="w-full border-collapse text-sm">
        <caption className="sr-only">وضعیت، قیمت و موجودی پیشنهادهای فروش سازمان</caption>
        <thead>
          <tr className="border-b border-border text-content-muted">
            {['شناسه پیشنهاد', 'شناسه کالا یا خدمت', 'وضعیت', 'قیمت واحد', 'موجودی اعلام‌شده'].map(
              (title) => (
                <th key={title} scope="col" className="p-3 text-start font-medium">
                  {title}
                </th>
              ),
            )}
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
            </tr>
          ))}
        </tbody>
      </table>
    </TableScroll>
  );
}

export default async function SellerOffersPage(): Promise<ReactElement> {
  const session = await currentSession();
  if (!session) redirect('/login?returnTo=/marketplace/offers');

  const result = await listSellerOffers(session);
  const mode =
    result.kind === 'OK' && result.data.items.length > 0 ? await fetchDemoMode(session) : null;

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
      <Section headingId="seller-offers" title="فهرست پیشنهادها">
        {result.kind === 'FORBIDDEN' && <NoAccessState />}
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
              title="هنوز پیشنهادی ثبت نشده است"
              description="این سازمان فعلاً پیشنهاد فروشی ندارد."
            />
          ) : (
            <>
              <p className="mb-3 text-sm text-content-muted">
                این فهرست حداکثر ۱۰۰ پیشنهاد را نشان می‌دهد. موجودی را فروشنده اعلام کرده است و ممکن
                است با موجودی انبار متفاوت باشد.
              </p>
              <OffersTable offers={result.data.items} />
            </>
          ))}
      </Section>
    </AppShell>
  );
}
