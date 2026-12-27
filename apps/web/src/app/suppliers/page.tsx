import { redirect } from 'next/navigation';

import { AppShell, PageHeader, TopBar } from '@/ui';
import { currentSession } from '@/server/current-session';
import { fetchSuppliers } from '@/server/suppliers';
import { mintSubmissionId } from '@/server/submission';
import { canRegisterSupplier, supplierActor } from '@/server/supplier-commands';
import { supplierWriteScope } from '@/server/supplier-unresolved';
import { readUnresolved } from '@/server/unresolved-request';
import { PortalSidebar } from '@/app/PortalSidebar';
import { PortalTenantName } from '@/app/PortalTenantName';

import { RegisterSupplierForm } from './SupplierForms';
import { SuppliersScreen } from './SuppliersScreen';
import { supplierDirectoryParams } from './supplier-directory';
import { supplierRecordScope } from './supplier-record-link';
import { actingScope } from '@/server/session-organization';
import { SupplierPendingNotices } from './UnresolvedSupplierNotice';
import { pageContext, pageParams } from '@/server/page-context';

/**
 * The `/suppliers` route — تأمین‌کنندگان (docs/16 § ۱۶٫۶): the directory, and
 * the form that registers this organization's own profile.
 *
 * **No access decision for the directory here**, as on every portal route:
 * whether this caller may browse it is supplier-service's answer, against the
 * roles in their token, and a refusal is rendered as an outcome
 * (`docs/16` § ۱۶٫۱۱). The registration form is drawn only for a person the
 * service would admit (`canRegisterSupplier`: a supplier-side role and an
 * organization); the service refuses again on the send.
 */
export const dynamic = 'force-dynamic';

export default async function SuppliersPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const session = await currentSession();
  if (!session) redirect('/login?returnTo=/suppliers');

  const params = await pageParams(session, searchParams);
  const query = supplierDirectoryParams(params);

  const [result, unresolved] = await Promise.all([
    fetchSuppliers(session, query),
    // A registration whose answer was lost: it keeps its warning until reconciled.
    readUnresolved(session, supplierWriteScope(null)),
  ]);
  const actor = supplierActor(session);

  return (
    <AppShell
      key={actingScope(session)}
      topBar={
        <TopBar
          organizationName={<PortalTenantName session={session} />}
          logoutCsrfToken={session.csrfToken}
        />
      }
      sidebar={<PortalSidebar session={session} currentHref="/suppliers" />}
    >
      <PageHeader
        title="تأمین‌کنندگان"
        description="تأمین‌کنندگان کالا، تعمیرگاه‌ها و پیمانکارانی که این سازمان می‌تواند ببیند."
      />
      <div className="mt-4">
        <SuppliersScreen
          result={result}
          query={{ ...query, context: pageContext(session) }}
          ownOrganizationId={actor?.organizationId ?? null}
          supplierScope={supplierRecordScope(session)}
          register={
            actor && canRegisterSupplier(actor) ? (
              <div className="flex flex-col gap-4">
                <SupplierPendingNotices
                  session={session}
                  pending={unresolved}
                  supplierId={null}
                  query={params}
                />
                <RegisterSupplierForm
                  key={unresolved.kind === 'NONE' ? 'open' : 'held'}
                  csrfToken={session.csrfToken}
                  submissionId={mintSubmissionId(session)}
                  held={unresolved.kind !== 'NONE'}
                />
              </div>
            ) : null
          }
        />
      </div>
    </AppShell>
  );
}
