import { ButtonLink, EmptyState, ErrorState, Identifier, NoAccessState, Section } from '@/ui';
import { membershipStatusLabel, roleLabel } from '@/lib/organization-fields';
import { memberName, type MemberListQuery, type MemberPage } from '@/server/members';
import type { ReadResult } from '@/server/assets';

import { MemberRolesForm } from './MemberRolesForm';
import { RevokeMembershipForm } from './RevokeMembershipForm';
import { contextHref, type InContext } from '@/lib/page-context';
import { ContextField } from '@/app/ContextField';

/**
 * The people in this organization, and the two changes an administrator may
 * make to one.
 *
 * A pure function of what the server read, mirroring `DriversScreen` and
 * `MaintenanceScreen`: every state — a page of members, an empty tenant, a
 * search that matched nothing, a refusal, an outage — is renderable in a test.
 *
 * Paging and search happen in the URL, as on every list in this portal: no
 * JavaScript is involved, and a filtered list is a link somebody can send.
 */

export interface MembersScreenProps {
  readonly result: ReadResult<MemberPage>;
  readonly query: InContext<MemberListQuery>;
  readonly grantableRoles: readonly string[];
  readonly csrfToken: string;
  /**
   * Issues a submission id for one form. Passed in rather than imported so this
   * stays a pure function of what the page hands it: an id is bound to the
   * signed-in session, which only the page has (`server/submission.ts`).
   */
  readonly mintSubmissionId: () => string;
}

const HTTP_SERVER_ERROR_MIN = 500;

function membersHref(query: InContext<MemberListQuery>, cursor?: string): string {
  return contextHref(query.context, '/organizations', { q: query.q, role: query.role, cursor });
}

const CONTROL =
  'rounded-md border border-border-strong bg-surface-base px-3 py-2 text-sm text-content ' +
  'focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 ' +
  'focus-visible:outline-focus';

function Search({ query }: { query: InContext<MemberListQuery> }): React.JSX.Element {
  return (
    <form
      method="get"
      action="/organizations"
      className="flex flex-wrap items-end gap-4"
      aria-label="جست‌وجوی اعضا"
    >
      <ContextField context={query.context} />
      <label htmlFor="member-q" className="flex flex-col gap-1 text-sm text-content-muted">
        نام، نام کاربری یا رایانامه
        <input
          id="member-q"
          name="q"
          aria-label="جست‌وجوی اعضا بر پایهٔ نام، نام کاربری یا رایانامه"
          defaultValue={query.q ?? ''}
          className={CONTROL}
        />
      </label>
      <button type="submit" className={CONTROL}>
        جست‌وجو
      </button>
    </form>
  );
}

function EmptyMembers({
  paged,
  filtered,
}: {
  paged: boolean;
  filtered: boolean;
}): React.JSX.Element {
  if (paged) return <EmptyState title="در این صفحه عضوی نیست" />;

  return filtered ? (
    <EmptyState
      title="عضوی با این جست‌وجو پیدا نشد"
      description="عبارت دیگری را امتحان کنید یا جست‌وجو را خالی بگذارید."
    />
  ) : (
    <EmptyState
      title="هنوز عضوی ثبت نشده است"
      description="اعضای سازمان پس از ثبت‌نام و تأیید اینجا دیده می‌شوند."
    />
  );
}

/**
 * One submission id per form, minted here.
 *
 * `submission.ts` says "one id per form, minted when the form is rendered".
 * This screen renders two per member plus one profile form beside it, so a
 * single id handed to all of them breaks that contract — and the reason it
 * looked harmless was a property of a *different* service's uniqueness key
 * (`(organizationId, endpoint, key)`), which is not a thing this file should
 * depend on staying true. A server component may mint them, so it does.
 */
export function MembersScreen({
  result,
  query,
  grantableRoles,
  csrfToken,
  mintSubmissionId,
}: MembersScreenProps): React.JSX.Element {
  if (result.kind === 'FORBIDDEN') {
    return <NoAccessState description="فهرست اعضای این سازمان در اختیار شما نیست." />;
  }

  if (result.kind === 'NOT_FOUND') {
    return <EmptyState title="سازمانی یافت نشد" description="این نشست سازمان فعالی ندارد." />;
  }

  if (result.kind === 'UNAVAILABLE' || result.kind === 'MALFORMED') {
    // The adapter also reports authentication failures as UNAVAILABLE.
    const canRetry = result.kind === 'MALFORMED' || result.status >= HTTP_SERVER_ERROR_MIN;
    return (
      <div className="flex flex-col items-center gap-3">
        <ErrorState
          className="w-full"
          description="فهرست اعضا خوانده نشد."
          correlationId={result.correlationId}
        />
        {canRetry ? (
          <ButtonLink
            href={membersHref(query, query.cursor)}
            tone="secondary"
            referrerPolicy="no-referrer"
          >
            تلاش دوباره برای دریافت فهرست اعضا
          </ButtonLink>
        ) : null}
      </div>
    );
  }

  const page = result.data;
  const nextCursor = page.hasMore ? page.nextCursor?.trim() : undefined;
  const canAdvance = nextCursor && nextCursor !== query.cursor;

  return (
    <div className="flex flex-col gap-4">
      <Section headingId="members" title="اعضای سازمان">
        <Search query={query} />

        {page.items.length === 0 ? (
          <EmptyMembers
            paged={Boolean(query.cursor || canAdvance)}
            filtered={Boolean(query.q || query.role)}
          />
        ) : (
          <ul className="mt-4 flex flex-col gap-4">
            {page.items.map((member) => (
              <li key={member.id} className="rounded-lg border border-border bg-surface-raised p-4">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <h3 className="text-base font-medium">{memberName(member)}</h3>
                  <span className="text-sm text-content-muted">
                    {membershipStatusLabel(member.status)}
                  </span>
                </div>

                <p className="mt-1 text-sm text-content-muted">
                  <Identifier>{member.username}</Identifier>
                </p>

                <p className="mt-2 text-sm">
                  نقش‌های کنونی: {member.roles.map(roleLabel).join('، ') || '—'}
                </p>

                {member.membershipId === null ? (
                  // The list resolves a user *through* a membership, so a null
                  // id means the membership went away between two queries.
                  // Nothing here can act on it, and saying so beats rendering
                  // forms that would 404.
                  <p className="mt-3 text-sm text-content-muted">
                    عضویت این کاربر در فاصلهٔ خواندن این صفحه تغییر کرده است. صفحه را تازه کنید.
                  </p>
                ) : (
                  <div className="mt-4 flex flex-col gap-4 border-t border-border pt-4">
                    <MemberRolesForm
                      membershipId={member.membershipId}
                      memberName={memberName(member)}
                      currentRoles={member.roles}
                      grantableRoles={grantableRoles}
                      csrfToken={csrfToken}
                      submissionId={mintSubmissionId()}
                    />
                    <RevokeMembershipForm
                      membershipId={member.membershipId}
                      memberName={memberName(member)}
                      csrfToken={csrfToken}
                      submissionId={mintSubmissionId()}
                    />
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}

        {query.cursor || canAdvance ? (
          <nav aria-label="صفحه‌بندی اعضا" className="mt-4 flex flex-wrap gap-3">
            {query.cursor ? (
              <ButtonLink href={membersHref(query)} tone="secondary" referrerPolicy="no-referrer">
                بازگشت به صفحهٔ اول
              </ButtonLink>
            ) : null}
            {canAdvance ? (
              <ButtonLink
                href={membersHref(query, nextCursor)}
                tone="secondary"
                referrerPolicy="no-referrer"
              >
                صفحهٔ بعد
              </ButtonLink>
            ) : null}
          </nav>
        ) : null}
      </Section>
    </div>
  );
}
