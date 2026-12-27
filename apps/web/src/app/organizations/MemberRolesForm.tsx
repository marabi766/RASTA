'use client';

import { useActionState, useState, useSyncExternalStore, type ReactElement } from 'react';

import { Alert, Button, Field, controlClassName } from '@/ui';
import { UnconfirmedWriteAlert } from '@/app/UnconfirmedWriteAlert';
import { CSRF_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
import { roleLabel } from '@/lib/organization-fields';
import { isSessionRefusal, SESSION_REFUSAL_MESSAGES } from '@/lib/session-refusal';

import { submitUpdateMemberRoles } from './actions';
import { IDLE_UPDATE_MEMBER_ROLES_FORM, type UpdateMemberRolesFormState } from './form-state';

interface MemberRolesFormProps {
  membershipId: string;
  memberName: string;
  currentRoles: readonly string[];
  grantableRoles: readonly string[];
  csrfToken: string;
  submissionId: string;
}

const subscribeNever = (): (() => void) => () => undefined;

/**
 * The roles one member holds.
 *
 * ## Where the options come from
 *
 * `grantableRoles` is the caller's own set, as identity-service computed it
 * from the configured ladder (`docs/24` Q-60) and handed back on
 * `GET /v1/users/me`. This component renders that and nothing else. It does
 * **not** hold a list of platform roles: the ladder is deployment
 * configuration, so a hardcoded list would disagree with the service the
 * moment anyone changed `ROLE_GRANTS_BY_*` — offering a role that gets
 * refused, or hiding one that would have worked.
 *
 * That is a correctness choice, not a security one. The service refuses a
 * role outside the ladder whatever this form sends, and `docs/16` § ۱۶٫۱۱ is
 * explicit that hiding a control is not a control. What this buys is a form
 * that does not lie to the person using it.
 *
 * ## Roles the caller cannot grant, that the member already holds
 *
 * Named on screen and posted as hidden inputs — so saving a change to the
 * roles an administrator *can* set does not silently strip one they cannot.
 * The service checks the whole resulting set, so leaving them out would turn
 * every edit into an attempted removal, and be refused anyway.
 */
export function MemberRolesForm(props: MemberRolesFormProps): ReactElement {
  // A draft belongs to one membership and one set of grants. Don't turn a
  // refreshed role into an unintended removal, or reset on a new page key.
  const baseline = JSON.stringify([
    props.membershipId,
    [...props.currentRoles].sort(),
    [...props.grantableRoles].sort(),
  ]);
  return <MemberRolesEditor key={baseline} {...props} />;
}

function MemberRolesEditor({
  membershipId,
  memberName,
  currentRoles,
  grantableRoles,
  csrfToken,
  submissionId,
}: MemberRolesFormProps): ReactElement {
  const [result, action, pending] = useActionState(
    submitUpdateMemberRoles,
    IDLE_UPDATE_MEMBER_ROLES_FORM,
  );

  // Only validation echoes carry a membership. Session and CSRF refusals
  // must still be shown even though they have no membership id.
  const state =
    result.kind === 'INVALID' && result.values.membershipId !== membershipId
      ? IDLE_UPDATE_MEMBER_ROLES_FORM
      : result;
  const invalid = state.kind === 'INVALID';
  const [selected, setSelected] = useState(invalid ? state.values.roles : currentRoles);
  const [reason, setReason] = useState(invalid ? state.values.reason : '');
  const errors = invalid ? state.fieldErrors : {};
  const currentSubmissionId =
    invalid || state.kind === 'UNCONFIRMED' ? (state.submissionId ?? submissionId) : submissionId;

  // Compare only editable roles. Locked roles always come from the member record.
  const grantable = [...new Set(grantableRoles)];
  const locked = currentRoles.filter((role) => !grantable.includes(role));
  const checked = grantable.filter((role) => selected.includes(role));
  const added = checked.filter((role) => !currentRoles.includes(role));
  const removed = currentRoles.filter(
    (role) => grantable.includes(role) && !checked.includes(role),
  );
  const empty = checked.length + locked.length === 0;
  const changed = added.length + removed.length > 0;

  // Without JS the checkboxes still post to the server action. A disabled
  // submit button in the initial HTML could never be enabled by editing them.
  const hydrated = useSyncExternalStore(
    subscribeNever,
    () => true,
    () => false,
  );
  const blocked = pending || (hydrated && (empty || !changed));

  if (grantableRoles.length === 0) {
    return (
      <p className="text-sm text-muted">
        شما اجازهٔ تغییر نقش‌های اعضا را ندارید. نقش‌های فعلی:{' '}
        {currentRoles.map(roleLabel).join('، ') || '—'}
      </p>
    );
  }

  return (
    <form
      action={action}
      onSubmit={(event) => {
        if (blocked) event.preventDefault();
      }}
      className="flex flex-col gap-3"
    >
      <input type="hidden" name={CSRF_FIELD} value={csrfToken} />
      <input type="hidden" name={SUBMISSION_FIELD} value={currentSubmissionId} />
      <input type="hidden" name="membershipId" value={membershipId} />
      {locked.map((role) => (
        <input key={role} type="hidden" name="roles" value={role} />
      ))}

      <RolesBanner state={state} />

      <fieldset disabled={pending} className="flex flex-col gap-2">
        <legend className="text-sm font-medium">نقش‌های {memberName}</legend>

        <div className="flex flex-wrap gap-x-4 gap-y-2">
          {grantable.map((role) => {
            // The label both wraps the checkbox and names it by id: the
            // repo's a11y rule asks for both forms of association. The id
            // carries the membership as well as the role, so two members'
            // pickers on one page cannot collide on it.
            const id = `role-${membershipId}-${role}`;
            return (
              <label key={role} htmlFor={id} className="flex items-center gap-2 text-sm">
                <input
                  id={id}
                  type="checkbox"
                  name="roles"
                  value={role}
                  aria-label={roleLabel(role)}
                  checked={checked.includes(role)}
                  onChange={(event) =>
                    setSelected(
                      event.target.checked ? [...checked, role] : checked.filter((r) => r !== role),
                    )
                  }
                />
                {roleLabel(role)}
              </label>
            );
          })}
        </div>

        {locked.length > 0 ? (
          <p className="text-xs text-muted">
            نقش‌های {locked.map(roleLabel).join('، ')} بالاتر از اختیار شماست و بدون تغییر می‌مانند.
          </p>
        ) : null}

        {errors.roles ? (
          <p role="alert" className="text-sm text-danger">
            {errors.roles}
          </p>
        ) : null}
      </fieldset>

      {hydrated ? (
        <div role="status" aria-atomic="true" className="space-y-1 text-sm">
          {changed && (
            <p className="font-medium">
              تغییرات پیشنهادی برای <bdi>{memberName}</bdi>
            </p>
          )}
          {added.length > 0 && <p>افزودن «{added.map(roleLabel).join('»، «')}»</p>}
          {removed.length > 0 && (
            <>
              <p>حذف «{removed.map(roleLabel).join('»، «')}»</p>
              <p className="text-muted">
                با ثبت تغییر، این عضو دسترسی‌هایی را که فقط از نقش‌های حذف‌شده می‌گیرد از دست
                می‌دهد. عضویت او لغو نمی‌شود.
              </p>
            </>
          )}
          {!changed && !empty && <p className="text-muted">تغییری در نقش‌ها انتخاب نشده است.</p>}
          {empty && !errors.roles && <p className="text-danger">دست‌کم یک نقش را انتخاب کنید.</p>}
        </div>
      ) : (
        <p className="text-sm text-muted">
          دست‌کم یک نقش را انتخاب کنید. با برداشتن علامت یک نقش و ذخیره، دسترسی‌های ویژهٔ آن نقش حذف
          می‌شوند.
        </p>
      )}

      <Field label="دلیل تغییر" error={errors.reason}>
        {(control) => (
          <input
            {...control}
            name="reason"
            value={reason}
            onChange={(event) => setReason(event.target.value)}
            readOnly={pending}
            required
            minLength={3}
            maxLength={500}
            className={controlClassName}
          />
        )}
      </Field>

      <div>
        <Button type="submit" tone="secondary" disabled={blocked}>
          {pending ? 'در حال ذخیره…' : 'ذخیرهٔ نقش‌ها'}
        </Button>
      </div>
    </form>
  );
}

function RolesBanner({ state }: { state: UpdateMemberRolesFormState }): ReactElement | null {
  if (state.kind === 'INVALID' && state.message) {
    return <Alert tone="warning">{state.message}</Alert>;
  }

  if (state.kind === 'REFUSED') {
    return (
      <Alert tone="danger">
        {isSessionRefusal(state.reason)
          ? SESSION_REFUSAL_MESSAGES[state.reason]
          : 'این درخواست معتبر شناخته نشد. صفحه را تازه کنید و دوباره تلاش کنید.'}
      </Alert>
    );
  }

  if (state.kind === 'FORBIDDEN') {
    // The ladder refused it: either a role above this administrator, or a
    // membership that already holds one. Said plainly — the person did
    // nothing wrong and an unexplained failure would be worse.
    return (
      <Alert tone="danger">
        این تغییر نقش در اختیار شما نیست. کد پیگیری: {state.correlationId}
      </Alert>
    );
  }

  if (state.kind === 'NOT_FOUND') {
    return <Alert tone="warning">این عضویت دیگر وجود ندارد. صفحه را تازه کنید.</Alert>;
  }

  if (state.kind === 'UNCONFIRMED') {
    return <UnconfirmedWriteAlert correlationId={state.correlationId} />;
  }

  if (state.kind === 'FAILED') {
    return (
      <Alert tone="danger">
        ذخیره انجام نشد و نقشی تغییر نکرد. کد پیگیری: {state.correlationId}
      </Alert>
    );
  }

  return null;
}
