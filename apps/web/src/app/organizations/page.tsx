import { redirect } from 'next/navigation';

import {
  AppShell,
  Alert,
  EmptyState,
  ErrorState,
  NoAccessState,
  PageHeader,
  Section,
  TopBar,
} from '@/ui';
import { currentSession } from '@/server/current-session';
import { fetchCurrentUser } from '@/server/identity';
import {
  fetchOrganization,
  fetchOrganizationDirectory,
  type Organization,
  type ReadResult,
} from '@/server/organizations';
import { fetchMembers, type MemberListQuery } from '@/server/members';
import { mintSubmissionId } from '@/server/submission';
import { PortalSidebar } from '@/app/PortalSidebar';

import { MembersScreen } from './MembersScreen';
import { OrganizationProfileForm } from './OrganizationProfileForm';
import { actingOrganizationId, actingScope, sessionRoles } from '@/server/session-organization';
import { pageContext, pageParams } from '@/server/page-context';
import { FLASH_PARAM } from '@/lib/form-fields';
import { readFlash } from '@/server/flash';
import {
  ORGANIZATION_FLASH_SUBJECT,
  ORGANIZATION_NOTICES,
  type OrganizationNotice,
} from './notices';

/**
 * The `/organizations` route — سازمان و اعضا (docs/16 § ۱۶٫۶, role
 * `ORGANIZATION_ADMIN`).
 *
 * The organization this session is acting for, its profile, and its members.
 * **Not** the hierarchy: `docs/16` § ۱۶٫۶ gives that its own `/organizations`
 * in `apps/admin` for `UNION_ADMIN`, and organization-service agrees —
 * `:id/move`, `:id/status` and `:id/policies` all carry `@Roles('UNION_ADMIN')`.
 * `apps/admin` does not exist yet (ADR-058 § ۲), so those live nowhere, which
 * is better than living here under the wrong role.
 *
 * **No role check here**, for the reason `/usage` and `/drivers` have none:
 * hiding a control is not a security control (`docs/16` § ۱۶٫۱۱). Both
 * services decide, and a refusal from either is rendered as an outcome.
 *
 * Three reads, in parallel — none depends on another, and doing them in
 * sequence would make the page as slow as their sum.
 */
export const dynamic = 'force-dynamic';

function one(value: string | string[] | undefined): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * What a successful write left behind: the flash the action's redirect carries,
 * signed for this session and organization (`server/flash.ts`) — a link
 * somebody sends, or a URL drawn while the person acted for another
 * organization, shows no banner.
 */
function Confirmation({ notice }: { notice: OrganizationNotice | undefined }) {
  if (notice === 'revoked') return <Alert tone="success">عضویت باطل شد.</Alert>;
  if (notice === 'roles') return <Alert tone="success">نقش‌های عضو ذخیره شد.</Alert>;
  if (notice === 'profile') return <Alert tone="success">مشخصات سازمان ذخیره شد.</Alert>;
  return null;
}

/**
 * The profile section's four outcomes, kept apart.
 *
 * A refusal and an outage are different things and read differently to the
 * person: one says the door is closed, the other says come back. Collapsing
 * them into one "could not load" — and inventing a correlation id for the
 * half that has none — would lose that.
 *
 * The members list below renders either way: an administrator who cannot see
 * the profile can still have work to do with the people.
 */
function OrganizationProfile({
  result,
  csrfToken,
  submissionId,
}: {
  result: ReadResult<Organization> | null;
  csrfToken: string;
  submissionId: string;
}) {
  if (result === null || result.kind === 'NOT_FOUND') {
    return <EmptyState title="سازمانی یافت نشد" description="این نشست سازمان فعالی ندارد." />;
  }

  if (result.kind === 'FORBIDDEN') {
    return <NoAccessState description="مشخصات این سازمان در اختیار شما نیست." />;
  }

  if (result.kind === 'UNAVAILABLE' || result.kind === 'MALFORMED') {
    return (
      <ErrorState
        description="مشخصات سازمان خوانده نشد. اعضا در ادامه همچنان نمایش داده می‌شوند."
        correlationId={result.correlationId}
      />
    );
  }

  return (
    <OrganizationProfileForm
      organizationId={result.data.id}
      csrfToken={csrfToken}
      submissionId={submissionId}
      initialValues={{
        name: result.data.name,
        shortName: result.data.shortName ?? '',
        externalCode: result.data.externalCode ?? '',
      }}
    />
  );
}

export default async function OrganizationsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const session = await currentSession();
  if (!session) redirect('/login?returnTo=/organizations');

  const params = await pageParams(session, searchParams);
  const query: MemberListQuery = {
    q: one(params.q),
    role: one(params.role),
    cursor: one(params.cursor),
  };

  const organizationId = actingOrganizationId(session);

  const roles = sessionRoles(session) ?? [];
  const showDirectory = organizationId === null && roles.includes('SYSTEM_ADMIN');
  const canReadMembers =
    !roles.includes('AUDITOR') &&
    roles.some((role) => ['ORGANIZATION_ADMIN', 'UNION_ADMIN', 'SYSTEM_ADMIN'].includes(role));
  const [currentUser, organization, members, directory] = await Promise.all([
    fetchCurrentUser(session),
    organizationId ? fetchOrganization(session, organizationId) : null,
    organizationId && canReadMembers ? fetchMembers(session, query) : null,
    showDirectory ? fetchOrganizationDirectory(session) : null,
  ]);

  // The caller's own ladder, as identity-service computed it. Empty when the
  // read failed, which renders a picker that offers nothing rather than one
  // that guesses — the form says so in words.
  const grantableRoles = currentUser.kind === 'USER' ? currentUser.user.grantableRoles : [];

  return (
    <AppShell
      key={actingScope(session)}
      topBar={
        <TopBar
          organizationName={
            organization?.kind === 'OK' && organization.data.id === organizationId
              ? organization.data.name
              : organizationId
                ? 'سازمان فعال'
                : 'بدون سازمان فعال'
          }
          logoutCsrfToken={session.csrfToken}
        />
      }
      sidebar={<PortalSidebar session={session} currentHref="/organizations" />}
    >
      <PageHeader
        title={showDirectory ? 'فهرست سازمان‌ها' : canReadMembers ? 'سازمان و اعضا' : 'سازمان من'}
        description={
          showDirectory
            ? 'سازمان‌های ثبت‌شده در سامانهٔ رستا.'
            : 'مشخصات و دسترسی‌های سازمان فعال شما.'
        }
      />

      <Confirmation
        notice={readFlash(
          session,
          one(params[FLASH_PARAM]),
          ORGANIZATION_FLASH_SUBJECT,
          ORGANIZATION_NOTICES,
        )}
      />

      {organizationId === null ? (
        <Alert tone="warning">
          برای مشاهده و مدیریت اعضای یک سازمان، این حساب باید در آن سازمان عضویت فعال داشته باشد.
        </Alert>
      ) : (
        <Section headingId="organization-profile" title="مشخصات سازمان" className="mt-4">
          <OrganizationProfile
            result={organization}
            csrfToken={session.csrfToken}
            submissionId={mintSubmissionId(session)}
          />
        </Section>
      )}

      {directory ? (
        <Section headingId="organization-directory" title="سازمان‌های ثبت‌شده" className="mt-4">
          {directory.kind === 'OK' && directory.data.length > 0 ? (
            <ul className="grid gap-3 sm:grid-cols-2">
              {directory.data.map((entry) => (
                <li
                  key={entry.id}
                  className="rounded-xl border border-border bg-surface-raised p-4"
                >
                  <h3 className="font-bold text-content">{entry.name}</h3>
                  {entry.metadata?.directoryOffice ? (
                    <p className="mt-1 text-sm text-content-muted">
                      {entry.metadata.directoryOffice}
                    </p>
                  ) : null}
                  {entry.metadata?.directoryCounty ? (
                    <p className="text-sm text-content-muted">{entry.metadata.directoryCounty}</p>
                  ) : null}
                  {entry.metadata?.directorySource ? (
                    <a
                      className="mt-2 inline-block text-sm underline underline-offset-4"
                      href={entry.metadata.directorySource}
                    >
                      منبع ثبت سازمان
                    </a>
                  ) : null}
                </li>
              ))}
            </ul>
          ) : directory.kind === 'OK' ? (
            <Alert tone="info">هنوز سازمانی در فهرست ثبت نشده است.</Alert>
          ) : (
            <Alert tone="warning">فهرست سازمان‌ها در دسترس نیست.</Alert>
          )}
        </Section>
      ) : null}

      {members ? (
        <div className="mt-4">
          <MembersScreen
            result={members}
            query={{ ...query, context: pageContext(session) }}
            grantableRoles={grantableRoles}
            csrfToken={session.csrfToken}
            mintSubmissionId={() => mintSubmissionId(session)}
          />
        </div>
      ) : null}
    </AppShell>
  );
}
