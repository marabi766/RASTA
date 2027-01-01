import { redirect } from 'next/navigation';
import type { ReactElement, ReactNode } from 'react';

import { AppShell, ButtonLink, PageHeader, TopBar } from '@/ui';
import { contextHref } from '@/lib/page-context';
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
import { reviewsHref, supplierReviewsAvailable } from './reviews/review-navigation';
import { supplierDirectoryParams } from './supplier-directory';
import { supplierRecordScope, type SupplierRecordScope } from './supplier-record-link';
import { registrationNoticeTag } from './supplier-registration-notice';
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

type OwnerLookup = { kind: 'OK'; path: string | null } | { kind: 'UNCONFIRMED' };

async function lookupOwnerPath(
  session: WebSession,
  owner: { organizationId: string; scope: SupplierRecordScope },
  page: SupplierPage,
): Promise<OwnerLookup> {
  // Use only the acting organization, independent of the directory filters and cursor.
  const result = await fetchSuppliers(session, {
    organizationIds: [owner.organizationId],
    limit: SUPPLIER_MATCH_LIMIT,
  }).catch(() => undefined);
  if (result?.kind !== 'OK') return { kind: 'UNCONFIRMED' };
  const { items, hasMore, nextCursor } = result.data;
  if (hasMore || nextCursor !== null || items.length > 1) return { kind: 'UNCONFIRMED' };
  if (items.length === 0 && !page.items.some((row) => row.organizationId === owner.organizationId))
    return { kind: 'OK', path: null };
  const supplier = items[0];
  if (!supplier?.displayName.trim()) return { kind: 'UNCONFIRMED' };

  // A visible row can corroborate the scoped read, never replace or contradict it.
  const related = page.items.filter(
    (row) => row.id === supplier.id || row.organizationId === owner.organizationId,
  );
  if (
    related.length > 1 ||
    related.some((row) => row.id !== supplier.id || row.organizationId !== owner.organizationId)
  )
    return { kind: 'UNCONFIRMED' };
  const path = ownSupplierPath(owner, supplier);
  return path ? { kind: 'OK', path } : { kind: 'UNCONFIRMED' };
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
  const context = pageContext(session);
  const offPage =
    result.kind === 'OK' &&
    (query.status || query.capability || query.cursor || result.data.hasMore) &&
    !result.data.items.some((row) => row.organizationId === actor?.organizationId);
  // An older session cookie may have held a registration for a different organization.
  const reviewRegistration = unresolved.kind === 'PENDING' && !unresolved.request.former;
  const ownerLookup =
    result.kind === 'OK' &&
    (offPage || reviewRegistration) &&
    scope &&
    actor?.organizationId &&
    canActAsSupplier(actor, actor.organizationId)
      ? await lookupOwnerPath(session, { organizationId: actor.organizationId, scope }, result.data)
      : null;
  const ownerPath = ownerLookup?.kind === 'OK' ? ownerLookup.path : null;
  // Don't offer a private hand-off on a refused or contradictory organization lookup.
  const showReviews =
    result.kind === 'OK' &&
    ownerLookup?.kind !== 'UNCONFIRMED' &&
    scope?.kind === 'PLATFORM' &&
    supplierReviewsAvailable();
  const registrationReview = reviewRegistration
    ? {
        pendingTag: registrationNoticeTag(session, unresolved.request),
        recordHref: ownerPath ? contextHref(context, ownerPath, query, { bindPath: true }) : null,
        retryHref: contextHref(context, '/suppliers', query, { bindPath: true }),
      }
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
      {showReviews ? (
        <div className="mt-4">
          <ButtonLink href={reviewsHref(context)} referrerPolicy="no-referrer">
            صف بررسی صلاحیت‌ها
          </ButtonLink>
        </div>
      ) : null}
      <div className="mt-4">
        <SuppliersScreen
          result={result}
          query={{ ...query, context }}
          ownOrganizationId={actor?.organizationId ?? null}
          supplierScope={scope}
          ownerPath={offPage ? ownerPath : null}
          register={
            actor && canRegisterSupplier(actor) ? (
              <div className="flex flex-col gap-4">
                <SupplierPendingNotices
                  session={session}
                  pending={unresolved}
                  supplierId={null}
                  query={params}
                  registrationReview={registrationReview}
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
