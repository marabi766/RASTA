import { redirect } from 'next/navigation';
import {
  AppShell,
  ButtonLink,
  EmptyState,
  ErrorState,
  Identifier,
  NoAccessState,
  PageHeader,
  Section,
  StatusBadge,
  TopBar,
} from '@/ui';
import { formatJalaliDateTime, toPersianDigits } from '@/lib/format';
import { currentSession } from '@/server/current-session';
import { fetchRfq } from '@/server/rfqs';
import { pageContext, pageParams } from '@/server/page-context';
import { actingScope } from '@/server/session-organization';
import { PortalSidebar } from '@/app/PortalSidebar';
import { PortalTenantName } from '@/app/PortalTenantName';
import { discoveryHref, rfqLabel } from '../DiscoveryScreen';

export const dynamic = 'force-dynamic';
export default async function RfqPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { id } = await params;
  const session = await currentSession();
  if (!session) redirect(`/login?returnTo=${encodeURIComponent(`/procurement/discovery/${id}`)}`);
  const query = await pageParams(session, searchParams);
  const side = query.side === 'SUPPLIER' ? 'SUPPLIER' : 'BUYER';
  const result = await fetchRfq(session, id, side);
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
        <ButtonLink
          tone="quiet"
          href={discoveryHref(pageContext(session), side === 'BUYER' ? 'buyer' : 'supplier')}
        >
          بازگشت به استعلام‌ها
        </ButtonLink>
      </div>
      <div className="mt-4">
        {result.kind === 'FORBIDDEN' ? (
          <NoAccessState description="این استعلام برای نقش شما در دسترس نیست." />
        ) : result.kind === 'NOT_FOUND' ? (
          <EmptyState title="استعلام یافت نشد" description="استعلام در دسترس نیست یا وجود ندارد." />
        ) : result.kind === 'UNAVAILABLE' || result.kind === 'MALFORMED' ? (
          <ErrorState
            description="استعلام خوانده نشد. دوباره تلاش کنید."
            correlationId={result.correlationId}
          />
        ) : (
          <Section headingId="rfq-detail" title="مشخصات استعلام">
            <p>
              شناسه <Identifier>{result.data.id}</Identifier>
            </p>
            <StatusBadge status={result.data.status} label={rfqLabel(result.data.status)} />
            <p>
              کالا <Identifier>{result.data.productId}</Identifier>
            </p>
            <p>مقدار {toPersianDigits(String(result.data.totalQuantity))}</p>
            <p>مهلت پیشنهاد: {formatJalaliDateTime(result.data.quotationClosingAt)}</p>
            <p>زمان انتشار: {formatJalaliDateTime(result.data.issuedAt)}</p>
          </Section>
        )}
      </div>
    </AppShell>
  );
}
