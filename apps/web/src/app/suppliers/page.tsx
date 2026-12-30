import { redirect } from 'next/navigation';
import type { ReactElement, ReactNode } from 'react';

import { AppShell, PageHeader, TopBar } from '@/ui';
import { currentSession } from '@/server/current-session';
import type { WebSession } from '@/server/session';
import { fetchSuppliers, type SupplierPage } from '@/server/suppliers';
import { mintSubmissionId } from '@/server/submission';
import { canActAsSupplier, canRegisterSupplier, supplierActor } from '@/server/supplier-commands';
import { supplierWriteScope } from '@/server/supplier-unresolved';
import { readUnresolved } from '@/server/unresolved-request';
import { PortalSidebar } from '@/app/PortalSidebar';
import { PortalTenantName } from '@/app/PortalTenantName';
import { ownSupplierPath } from '@/app/marketplace/offers/SellerOffersView';

import { RegisterSupplierForm } from './SupplierForms';
import { SuppliersScreen } from './SuppliersScreen';
import { supplierDirectoryParams, type SupplierDirectoryQuery } from './supplier-directory';
import { supplierRecordScope, type SupplierRecordScope } from './supplier-record-link';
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

// Two rows suffice to detect ambiguity. The detail page alone reads private performance.
const SUPPLIER_MATCH_LIMIT = 2;

async function offPageSupplierPath(
  session: WebSession,
  owner: { organizationId: string; scope: SupplierRecordScope },
  query: SupplierDirectoryQuery,
  page: SupplierPage,
): Promise<string | null> {
  if (!query.status && !query.capability && !query.cursor && !page.hasMore) return null;
  if (page.items.some((row) => row.organizationId === owner.organizationId)) return null;

  // Use only the acting organization, independent of the directory filters and cursor.
  const result = await fetchSuppliers(session, {
    organizationIds: [owner.organizationId],
    limit: SUPPLIER_MATCH_LIMIT,
  }).catch(() => undefined);
  if (result?.kind !== 'OK') return null;
  const { items, hasMore, nextCursor } = result.data;
  if (hasMore || nextCursor !== null || items.length !== 1) return null;
  const supplier = items[0];
  if (!supplier?.displayName.trim() || page.items.some((row) => row.id === supplier.id))
    return null;
  return ownSupplierPath(owner, supplier);
}

export default async function SuppliersPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}): Promise<ReactElement<{ children: ReactNode }>> {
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
  const scope = supplierRecordScope(session);
  const ownerPath =
    result.kind === 'OK' &&
    scope &&
    actor?.organizationId &&
    canActAsSupplier(actor, actor.organizationId)
      ? await offPageSupplierPath(
          session,
          { organizationId: actor.organizationId, scope },
          query,
          result.data,
        )
      : null;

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
          supplierScope={scope}
          ownerPath={ownerPath}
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
