import { redirect } from 'next/navigation';
import type { JSX } from 'react';
import { ContextField } from '@/app/ContextField';
import { DemoModeNotice } from '@/app/DemoModeNotice';
import { PortalSidebar } from '@/app/PortalSidebar';
import { PortalTenantName } from '@/app/PortalTenantName';
import { formatJalaliDateTime, toPersianDigits } from '@/lib/format';
import { currentSession } from '@/server/current-session';
import { fetchDemoMode, type DemoMode } from '@/server/demo-mode';
import { pageContext, pageParamsWithContext } from '@/server/page-context';
import { fetchRefundQueue, type RefundQueue } from '@/server/refund-reconciliation';
import { actingScope } from '@/server/session-organization';
import {
  AppShell,
  Button,
  ButtonLink,
  EmptyState,
  ErrorState,
  Identifier,
  NoAccessState,
  PageHeader,
  TableScroll,
  TopBar,
} from '@/ui';

export const dynamic = 'force-dynamic';
const TITLE = 'صف رسیدگی به بازپرداخت‌ها';

function Queue({ result, mode }: { result: RefundQueue; mode: DemoMode }): JSX.Element {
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
        <ErrorState
          title="دریافت صف بازپرداخت‌ها ممکن نشد"
          correlationId={result.correlationId}
          code={result.kind === 'MALFORMED' ? 'CONTRACT_MISMATCH' : `UPSTREAM_${result.status}`}
        />
      );
    case 'OK':
      return (
        <>
          <DemoModeNotice mode={mode} />
          {mode === 'UNKNOWN' && (
            <p role="status" className="text-sm text-content-muted">
              وضعیت شبیه‌سازی پرداخت مشخص نیست.
            </p>
          )}
          {result.items.length === 0 ? (
            <EmptyState title="در این صفحه موردی برای رسیدگی وجود ندارد" />
          ) : (
            <TableScroll label={TITLE}>
              <table dir="rtl" className="w-full text-start text-sm">
                <thead>
                  <tr>
                    {['شناسهٔ پرداخت', 'نوع بازپرداخت', 'تعداد تلاش‌ها', 'زمان ارجاع'].map(
                      (title) => (
                        <th scope="col" className="p-3 text-start" key={title}>
                          {title}
                        </th>
                      ),
                    )}
                  </tr>
                </thead>
                <tbody>
                  {result.items.map((row) => (
                    <tr key={row.id} className="border-t border-border">
                      <td className="p-3">
                        <Identifier>{row.paymentIntentId}</Identifier>
                      </td>
                      <td className="p-3">
                        {row.kind === 'REFUND'
                          ? 'بازپرداخت پس از واریز به کیف پول'
                          : 'بازپرداخت بدون واریز به کیف پول'}
                      </td>
                      <td className="p-3">{toPersianDigits(String(row.attempts))}</td>
                      <td className="p-3">
                        <time dateTime={row.escalatedAt}>
                          {formatJalaliDateTime(row.escalatedAt)}
                        </time>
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

export default async function ReconciliationPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}): Promise<JSX.Element> {
  const session = await currentSession();
  if (!session) redirect('/login?returnTo=/wallet/reconciliation');
  const page = await pageParamsWithContext(session, searchParams);
  const result = await fetchRefundQueue(session, page);
  const mode = result.kind === 'OK' ? await fetchDemoMode(session) : 'UNKNOWN';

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
        title={TITLE}
        description="این صف فقط برای مشاهده است. ارجاع برای بررسی به معنی تکمیل بازپرداخت نیست."
        actions={
          <ButtonLink tone="secondary" href="/wallet">
            بازگشت به کیف پول
          </ButtonLink>
        }
      />
      <Queue result={result} mode={mode} />
      {result.kind !== 'FORBIDDEN' && (
        <form method="get" action="/wallet/reconciliation" className="flex flex-wrap gap-3">
          <ContextField context={pageContext(session)} />
          <Button type="submit" tone="secondary">
            تازه‌سازی از ابتدای صف
          </Button>
          {result.kind === 'OK' && result.nextCursor && (
            <Button type="submit" name="cursor" value={result.nextCursor}>
              صفحهٔ بعد
            </Button>
          )}
        </form>
      )}
    </AppShell>
  );
}
