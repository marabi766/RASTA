import { redirect } from 'next/navigation';
import { z } from 'zod';

import { Alert, AppShell, ButtonLink, PageHeader, TopBar } from '@/ui';
import { RETURN_LIST_SIDES, RETURN_STATUSES } from '@/lib/return-fields';
import { currentSession } from '@/server/current-session';
import { readReturnListRefunds } from '@/server/return-list-refunds';
import {
  fetchReturns,
  returnCallerOf,
  returnCommandsFor,
  RETURN_ORDER_ID_PATTERN,
} from '@/server/returns';
import { PortalSidebar } from '@/app/PortalSidebar';
import { PortalTenantName } from '@/app/PortalTenantName';

import { ReturnsScreen } from './ReturnsScreen';
import { actingScope } from '@/server/session-organization';
import { pageContext, pageParamsWithContext } from '@/server/page-context';

/**
 * The `/returns` route — درخواست‌های بازگشت کالا (EXP-003, RUN-005).
 *
 * **No role check on the read.** marketplace-service decides who may list
 * (`@Roles` of `GET /v1/returns`) and lists only the caller's own side
 * (`role`), and a refusal is rendered as an outcome. The "action needed" cue
 * is `returnCommandsFor` — a copy of the service's own checks, from the access
 * token's roles, as the request's own page uses it, so an authorized request
 * is never cued for a withdrawal the portal does not offer. The actions
 * themselves are on each request's page.
 */
export const dynamic = 'force-dynamic';

const listFilters = z.strictObject({
  role: z.enum(RETURN_LIST_SIDES).prefault('BUYER'),
  status: z.enum(RETURN_STATUSES).optional(),
  orderId: z.string().trim().regex(RETURN_ORDER_ID_PATTERN).optional(),
  cursor: z.string().trim().min(1).optional(),
});

export default async function ReturnsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}): Promise<React.JSX.Element> {
  const session = await currentSession();
  if (!session) redirect('/login?returnTo=/returns');

  const { kind, params } = await pageParamsWithContext(session, searchParams);
  const filters = listFilters.safeParse(params);
  const query =
    kind !== 'rejected' && filters.success
      ? {
          side: filters.data.role,
          status: filters.data.status,
          orderId: filters.data.orderId,
          cursor: filters.data.cursor,
        }
      : null;
  const result = query && (await fetchReturns(session, query));
  const refunds =
    query && result?.kind === 'OK'
      ? await readReturnListRefunds(session, query.side, result.data.items)
      : undefined;
  const caller = returnCallerOf(session);
  const actionable = new Set(
    result?.kind === 'OK'
      ? result.data.items
          .filter((request) => returnCommandsFor(caller, request).length > 0)
          .map((request) => request.id)
      : [],
  );

  return (
    <AppShell
      key={actingScope(session)}
      topBar={
        <TopBar
          organizationName={<PortalTenantName session={session} />}
          logoutCsrfToken={session.csrfToken}
        />
      }
      sidebar={<PortalSidebar session={session} currentHref="/returns" />}
    >
      <PageHeader
        title="بازگشت کالا"
        description="درخواست‌های بازگشت کالا که این سازمان داده یا به آن داده شده، و وضعیت هر کدام. بازپرداخت از این صفحه انجام نمی‌شود."
      />
      <div className="mt-4">
        {query && result ? (
          <ReturnsScreen
            result={result}
            query={{ ...query, context: pageContext(session) }}
            actionable={actionable}
            refunds={refunds}
          />
        ) : (
          <Alert tone="warning" actions={<ButtonLink href="/returns">بازنشانی فیلترها</ButtonLink>}>
            فیلترهای بازگشت کالا برای این سازمان معتبر نیستند. فیلترها را بازنشانی کنید و دوباره
            جست‌وجو کنید.
          </Alert>
        )}
      </div>
    </AppShell>
  );
}
