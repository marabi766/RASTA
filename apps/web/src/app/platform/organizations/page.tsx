import { ArrowLeft, Building2, GitBranch, Search, Users } from 'lucide-react';
import Link from 'next/link';
import { notFound, redirect } from 'next/navigation';

import { ContextField } from '@/app/ContextField';
import { PortalSidebar } from '@/app/PortalSidebar';
import { toPersianDigits } from '@/lib/format';
import { currentSession } from '@/server/current-session';
import { pageContext, pageParams } from '@/server/page-context';
import {
  canReadPlatformOrganizations,
  fetchPlatformOrganization,
  fetchPlatformOrganizations,
  ORGANIZATION_STATUS_LABELS,
  ORGANIZATION_TYPE_LABELS,
  PENDING_MEMBERSHIPS_PATH,
  PLATFORM_ORGANIZATIONS_PATH,
  organizationDirectoryHref,
  platformOrganizationsHref,
  readPlatformOrganizationFilters,
  type PlatformOrganization,
  type PlatformOrganizationFilters,
  type PlatformOrganizationResult,
} from '@/server/platform-organizations';
import { actingScope } from '@/server/session-organization';
import {
  Alert,
  AppShell,
  Button,
  ButtonLink,
  EmptyState,
  Identifier,
  NoAccessState,
  PageHeader,
  Section,
  StatusBadge,
  TopBar,
} from '@/ui';

export const dynamic = 'force-dynamic';
export const metadata = { title: 'مدیریت سازمان‌ها | رستا' };

const inputStyle =
  'min-h-11 min-w-0 w-full rounded-lg border border-border-strong bg-surface-base px-3 text-content';
const detailFragment = '#platform-organization-detail';

type FilterProps = { filters: PlatformOrganizationFilters; context: string };

function FilterForm({ filters, context }: FilterProps): React.JSX.Element {
  const resetHref = platformOrganizationsHref(context, { parentId: filters.parentId });

  return (
    <form
      action={PLATFORM_ORGANIZATIONS_PATH}
      method="get"
      className="grid items-end gap-3 sm:grid-cols-2 xl:grid-cols-[2fr_1fr_1fr_auto]"
    >
      <ContextField context={context} />
      {filters.parentId ? <input name="parentId" value={filters.parentId} type="hidden" /> : null}
      <label htmlFor="organization-query" className="grid min-w-0 gap-2 text-sm">
        <span id="organization-query-label">نام کوتاه، نام کامل یا کد سازمان</span>
        <input
          id="organization-query"
          aria-labelledby="organization-query-label"
          name="q"
          type="search"
          defaultValue={filters.q}
          maxLength={100}
          className={inputStyle}
        />
      </label>
      <label htmlFor="organization-type" className="grid min-w-0 gap-2 text-sm">
        <span id="organization-type-label">نوع سازمان</span>
        <select
          id="organization-type"
          aria-labelledby="organization-type-label"
          name="type"
          defaultValue={filters.type ?? ''}
          className={inputStyle}
        >
          <option value="">همهٔ انواع</option>
          {Object.entries(ORGANIZATION_TYPE_LABELS).map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </select>
      </label>
      <label htmlFor="organization-status" className="grid min-w-0 gap-2 text-sm">
        <span id="organization-status-label">وضعیت</span>
        <select
          id="organization-status"
          aria-labelledby="organization-status-label"
          name="status"
          defaultValue={filters.status ?? ''}
          className={inputStyle}
        >
          <option value="">همهٔ وضعیت‌ها</option>
          {Object.entries(ORGANIZATION_STATUS_LABELS).map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </select>
      </label>
      <div className="flex flex-wrap gap-2">
        <Button type="submit" className="min-h-11">
          <Search size={17} aria-hidden="true" />
          جست‌وجو
        </Button>
        {filters.q || filters.type || filters.status ? (
          <ButtonLink href={resetHref} tone="quiet" className="min-h-11">
            پاک‌کردن فیلترها
          </ButtonLink>
        ) : null}
      </div>
    </form>
  );
}

function OrganizationCard({
  organization,
  parentName,
  filters,
  context,
}: FilterProps & {
  organization: PlatformOrganization;
  parentName?: string;
}): React.JSX.Element {
  const detailLink =
    platformOrganizationsHref(context, { ...filters, organization: organization.id }) +
    detailFragment;
  const childrenLink = platformOrganizationsHref(context, { parentId: organization.id });
  return (
    <li className="flex min-w-0 flex-col gap-3 rounded-xl border border-border bg-surface-base p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 items-start gap-3">
          <span className="grid size-10 shrink-0 place-items-center rounded-lg bg-muted-surface text-accent-on-surface">
            <Building2 size={20} aria-hidden="true" />
          </span>
          <div className="min-w-0">
            <h3 dir="auto" className="break-words text-base font-bold text-content">
              {organization.name}
            </h3>
            <p className="mt-1 text-sm text-content-muted">
              {ORGANIZATION_TYPE_LABELS[organization.type]}
            </p>
          </div>
        </div>
        <StatusBadge
          status={organization.status}
          label={ORGANIZATION_STATUS_LABELS[organization.status]}
        />
      </div>
      <dl className="grid min-w-0 gap-2 text-sm">
        <div className="flex flex-wrap items-baseline gap-x-2">
          <dt className="text-content-muted">شناسه</dt>
          <dd className="min-w-0 break-all">
            <Identifier>{organization.id}</Identifier>
          </dd>
        </div>
        <div className="flex flex-wrap items-baseline gap-x-2">
          <dt className="text-content-muted">سازمان بالادست</dt>
          <dd className="min-w-0 break-words">
            {parentName ??
              (organization.parentId ? <Identifier>{organization.parentId}</Identifier> : 'ریشه')}
          </dd>
        </div>
      </dl>
      <div className="mt-auto flex flex-wrap gap-x-3 gap-y-1">
        <Link
          href={organizationDirectoryHref(context, organization.id, filters)}
          prefetch={false}
          className="inline-flex min-h-11 items-center gap-2 rounded text-sm font-bold text-accent-on-surface"
        >
          <Users aria-hidden="true" size={16} />
          اعضا و متقاضیان<span className="sr-only"> {organization.name}</span>
        </Link>
        <Link
          href={detailLink}
          className="inline-flex min-h-11 items-center gap-2 rounded text-sm font-bold text-accent-on-surface"
        >
          <GitBranch size={16} aria-hidden="true" />
          مسیر سازمان
          <span className="sr-only">{organization.name}</span>
        </Link>
        <Link
          href={childrenLink}
          className="inline-flex min-h-11 items-center rounded text-sm text-content-muted underline underline-offset-4"
        >
          زیرمجموعه‌ها
          <span className="sr-only">{organization.name}</span>
        </Link>
      </div>
    </li>
  );
}

function OrganizationDetail({
  report,
  closeHref,
}: {
  report: PlatformOrganizationResult<PlatformOrganization>;
  closeHref: string;
}): React.JSX.Element {
  return (
    <Section
      headingId="platform-organization-detail"
      title={report.kind === 'OK' ? report.data.name : 'مسیر سازمان'}
      actions={
        <ButtonLink href={closeHref} tone="secondary" className="min-h-11">
          بستن جزئیات
        </ButtonLink>
      }
    >
      {report.kind === 'OK' ? (
        <dl className="grid gap-4 text-sm sm:grid-cols-2">
          <div className="min-w-0">
            <dt className="mb-1 text-content-muted">مسیر سلسله‌مراتب</dt>
            <dd className="break-all">
              {report.data.path ? <Identifier>{report.data.path}</Identifier> : 'مسیر ثبت نشده است'}
            </dd>
          </div>
          <div className="min-w-0">
            <dt className="mb-1 text-content-muted">سطح در سلسله‌مراتب</dt>
            <dd>{toPersianDigits(String(report.data.depth))}</dd>
          </div>
        </dl>
      ) : report.kind === 'FORBIDDEN' ? (
        <NoAccessState />
      ) : report.kind === 'NOT_FOUND' ? (
        <Alert tone="info">سازمان در فهرست سرویس پیدا نشد.</Alert>
      ) : (
        <Alert tone="warning">
          جزئیات خوانده نشد. کد پیگیری <Identifier>{report.correlationId}</Identifier>
        </Alert>
      )}
    </Section>
  );
}

type PageProps = { searchParams: Promise<Record<string, string | string[] | undefined>> };

export default async function PlatformOrganizationsPage({
  searchParams,
}: PageProps): Promise<React.JSX.Element> {
  const session = await currentSession();
  if (!session) redirect('/login?returnTo=/platform/organizations');
  if (!canReadPlatformOrganizations(session)) notFound();

  const filters = readPlatformOrganizationFilters(await pageParams(session, searchParams));
  const context = pageContext(session);
  const [report, detail] = await Promise.all([
    fetchPlatformOrganizations(session, filters),
    filters.organization ? fetchPlatformOrganization(session, filters.organization) : null,
  ]);
  const closeHref = platformOrganizationsHref(context, { ...filters, organization: undefined });
  const firstPageHref = platformOrganizationsHref(context, {
    ...filters,
    cursor: undefined,
    organization: undefined,
  });
  const organizationNames = new Map(
    report.kind === 'OK' ? report.data.items.map(({ id, name }) => [id, name] as const) : [],
  );

  return (
    <AppShell
      key={actingScope(session)}
      topBar={<TopBar organizationName="مدیریت سامانه" logoutCsrfToken={session.csrfToken} />}
      sidebar={<PortalSidebar session={session} currentHref="/platform" />}
    >
      <PageHeader
        title="مدیریت سازمان‌ها"
        actions={
          <ButtonLink href={PENDING_MEMBERSHIPS_PATH} tone="secondary">
            درخواست‌های عضویت در انتظار بررسی
          </ButtonLink>
        }
        description="فهرست سازمان‌های ثبت‌شده و جایگاه هر سازمان در سلسله‌مراتب رستا."
        breadcrumb={
          <Link
            href="/platform"
            className="w-fit rounded text-sm text-accent-on-surface underline underline-offset-4"
          >
            مدیریت سامانه
          </Link>
        }
      />
      <Section headingId="platform-organization-filters" title="پالایش فهرست">
        {filters.parentId ? (
          <div className="flex min-w-0 flex-wrap items-center gap-3 text-sm">
            <p className="min-w-0 break-all">
              زیرمجموعه‌های <Identifier>{filters.parentId}</Identifier>
            </p>
            <ButtonLink href={PLATFORM_ORGANIZATIONS_PATH} tone="quiet" className="min-h-11">
              همهٔ سازمان‌ها
            </ButtonLink>
          </div>
        ) : null}
        <FilterForm filters={filters} context={context} />
      </Section>
      {detail ? <OrganizationDetail report={detail} closeHref={closeHref} /> : null}
      <Section headingId="platform-organization-list" title="سازمان‌های ثبت‌شده">
        {report.kind === 'FORBIDDEN' ? (
          <NoAccessState />
        ) : report.kind === 'NOT_FOUND' ? (
          <Alert tone="warning">مسیر فهرست در سرویس سازمان پیدا نشد.</Alert>
        ) : report.kind === 'BAD_QUERY' || report.kind === 'UNAVAILABLE' ? (
          <div className="flex flex-col items-start gap-3">
            <Alert tone="warning">
              فهرست سازمان‌ها خوانده نشد. کد پیگیری <Identifier>{report.correlationId}</Identifier>
            </Alert>
            <ButtonLink href={firstPageHref} tone="secondary">
              بازخوانی از ابتدای فهرست
            </ButtonLink>
          </div>
        ) : report.data.items.length === 0 ? (
          <EmptyState
            title="سازمانی در این فهرست پیدا نشد"
            description="فیلترها را تغییر دهید یا به فهرست همهٔ سازمان‌ها بروید."
            action={<ButtonLink href={PLATFORM_ORGANIZATIONS_PATH}>همهٔ سازمان‌ها</ButtonLink>}
          />
        ) : (
          <>
            <ul className="grid gap-3 lg:grid-cols-2">
              {report.data.items.map((organization) => (
                <OrganizationCard
                  key={organization.id}
                  organization={organization}
                  parentName={
                    organization.parentId ? organizationNames.get(organization.parentId) : undefined
                  }
                  filters={filters}
                  context={context}
                />
              ))}
            </ul>
            {report.data.hasMore && report.data.nextCursor ? (
              <ButtonLink
                href={platformOrganizationsHref(context, {
                  ...filters,
                  cursor: report.data.nextCursor,
                  organization: undefined,
                })}
                tone="secondary"
                className="min-h-11 self-start"
              >
                صفحهٔ بعد
                <ArrowLeft size={17} aria-hidden="true" />
              </ButtonLink>
            ) : null}
          </>
        )}
      </Section>
    </AppShell>
  );
}
