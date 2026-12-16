import { discoveryLogin, rfqSide, defaultView } from '@/server/rfq-navigation';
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
import { actingScope, actingOrganizationId } from '@/server/session-organization';
import { PortalSidebar } from '@/app/PortalSidebar';
import { PortalTenantName } from '@/app/PortalTenantName';
import { AggregationLink } from '../../ProcurementLinks';
import { discoveryHref, rfqLabel } from '../DiscoveryScreen';

export const dynamic = 'force-dynamic';
export default async function RfqPage(props: {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}): Promise<React.JSX.Element> {
  const { id } = await props.params;
  const session = await currentSession();
  if (!session) return discoveryLogin(props, id);
  const { searchParams } = props;
  const query = await pageParams(session, searchParams);
  const hint = rfqSide(query.side);
  const result = await fetchRfq(session, id, hint);
  // A bare link has no side. Only the authenticated detail endpoint verifies invitations.
  const side =
    result.kind === 'OK'
      ? result.data.organizationId === actingOrganizationId(session)
        ? 'BUYER'
        : 'SUPPLIER'
      : (hint ?? (defaultView(session) === 'supplier' ? 'SUPPLIER' : 'BUYER'));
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
            {side === 'BUYER' ? <AggregationLink id={result.data.aggregationId} /> : null}
          </Section>
        )}
      </div>
    </AppShell>
  );
}
