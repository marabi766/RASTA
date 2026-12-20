import { Plus } from 'lucide-react';
import { redirect } from 'next/navigation';

import {
  Alert,
  AppShell,
  ButtonLink,
  EmptyState,
  Identifier,
  PageHeader,
  Section,
  TopBar,
} from '@/ui';
import { DemoModeNotice } from '@/app/DemoModeNotice';
import { PortalSidebar } from '@/app/PortalSidebar';
import { PortalTenantName } from '@/app/PortalTenantName';
import { MONEY_EFFECTS, mayOffer } from '@/lib/demo-mode';
import { currentSession } from '@/server/current-session';
import { fetchAssets } from '@/server/assets';
import { fetchDemoMode } from '@/server/demo-mode';
import { fetchRecentUsage } from '@/server/recent-usage';
import { mintSubmissionId } from '@/server/submission';

import { RecentUsageSection } from './RecentUsageSection';
import { UsageForm } from './UsageForm';
import { actingScope } from '@/server/session-organization';
import { pageParams } from '@/server/page-context';
import { FLASH_PARAM } from '@/lib/form-fields';
import { readFlash } from '@/server/flash';
import { USAGE_CREATED } from '@/lib/usage-fields';

/**
 * The `/usage` route — recording machine usage (docs/16 § ۱۶٫۶).
 *
 * The page mints the submission id and hands the form the session's CSRF
 * token; both are server-side facts, and the form is a client component only
 * because it renders the result of its own action.
 *
 * **No role check here.** docs/16 § ۱۶٫۶ maps this page to OPERATOR and
 * DRIVER, and § ۱۶٫۱۱ says in the same breath that hiding a control is not a
 * security control. fleet-service decides who may record against which
 * machine — an operator is narrowed to the machine they are actually holding
 * — and a refusal is rendered as an outcome. Guarding the route here would
 * add a second, weaker copy of that rule and change nothing about what the
 * service allows.
 *
 * **It is withheld while the payment provider is unknown** (Q-14): a usage
 * record is a reward trigger, and a monetised reward rule credits the
 * organization's wallet without anybody asking (`MONEY_EFFECTS.usageRecord`).
 */
export const dynamic = 'force-dynamic';

export default async function UsagePage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const session = await currentSession();
  if (!session) redirect('/login?returnTo=/usage');

  const params = await pageParams(session, searchParams);
  // Shown only with the flash this session's own write earned for that record.
  const named = typeof params.created === 'string' ? params.created : null;
  const created =
    named !== null &&
    readFlash(session, params[FLASH_PARAM], named, [USAGE_CREATED]) === USAGE_CREATED
      ? named
      : null;
  const [demoMode, recent, assets] = await Promise.all([
    fetchDemoMode(session),
    fetchRecentUsage(session),
    fetchAssets(session),
  ]);
  const canRecord = mayOffer(demoMode, MONEY_EFFECTS.usageRecord);

  return (
    <AppShell
      key={actingScope(session)}
      topBar={
        <TopBar
          organizationName={<PortalTenantName session={session} />}
          logoutCsrfToken={session.csrfToken}
        />
      }
      sidebar={<PortalSidebar session={session} currentHref="/usage" />}
    >
      <PageHeader
        title="ثبت کارکرد"
        description="کارکرد ماشین‌آلات را در بازه‌های زمانی بررسی و ثبت کنید."
        actions={
          canRecord ? (
            <ButtonLink href="#usage-form">
              <Plus size={18} aria-hidden /> ثبت کارکرد جدید
            </ButtonLink>
          ) : undefined
        }
      />

      {demoMode === 'SIMULATED' ? <DemoModeNotice mode={demoMode} /> : null}

      {created ? (
        // After the redirect that follows a successful write, so a refresh
        // shows this rather than resubmitting the form.
        <Alert tone="success" className="mt-4">
          کارکرد ثبت شد. شمارهٔ رکورد: <Identifier>{created}</Identifier>
        </Alert>
      ) : null}

      <RecentUsageSection result={recent} assets={assets} />

      <Section headingId="usage-form" title="بازهٔ کارکرد">
        {canRecord ? (
          <UsageForm csrfToken={session.csrfToken} submissionId={mintSubmissionId(session)} />
        ) : (
          <EmptyState title="ثبت کارکرد جدید فعلاً در دسترس نیست" />
        )}
      </Section>
    </AppShell>
  );
}
