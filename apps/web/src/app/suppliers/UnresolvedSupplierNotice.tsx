import type { ReactElement } from 'react';

import { Alert, Button, ButtonLink } from '@/ui';
import { RELEASE_FIELD } from '@/lib/release-messages';
import { CSRF_FIELD } from '@/lib/form-fields';
import { PENDING_UNCHECKED_MESSAGE } from '@/lib/supplier-commands';
import {
  RECONCILED_FIELD,
  RECONCILED_VALUE,
  supplierWriteScope,
} from '@/server/supplier-unresolved';
import { readReleaseFeedback } from '@/server/release-feedback';
import type { WebSession } from '@/server/session';
import {
  releaseToken,
  type UnresolvedRead,
  type UnresolvedRequest,
} from '@/server/unresolved-request';

import { ReleaseFeedback } from '@/app/ReleaseFeedback';

import { reconcileSupplierWrite } from './supplier-actions';
import type { DecisionNotice } from './supplier-decision-recovery';
import type { SubmissionNotice } from './supplier-submission-notice';
import {
  QualificationDecisionReceipt,
  QualificationReceiptLookup,
  RegistrationReceiptLookup,
  SupplierWriteWarning,
} from './SupplierWriteWarning';

type RegistrationReview = {
  readonly pendingTag: string | null;
  readonly recordHref: string | null;
  readonly retryHref: string;
};

const CONFIRM_ID = 'confirm-reconciled-supplier-write';

/**
 * Shown on a supplier page (or on `/suppliers`, for the registration) for as
 * long as an earlier write there is unresolved (`server/supplier-unresolved.ts`).
 *
 * supplier-service has no idempotency ledger, so the request cannot be sent
 * again, and no new one is accepted either: the person re-reads the record
 * and then confirms separately. The warning and its correlation id stay
 * through validation errors, navigation and reloads.
 *
 * The confirmation names the held request it was drawn for (`releaseToken`): a
 * form left open in another tab after that request was reconciled cannot
 * release a newer one.
 */
export function UnresolvedSupplierNotice({
  request,
  supplierId,
  csrfToken,
  releaseToken: held,
  registrationReview = null,
  decision = null,
  submission = null,
}: {
  request: UnresolvedRequest;
  /** The supplier the write was about; null for the registration. */
  supplierId: string | null;
  csrfToken: string;
  /** Signed name of `request`, bound to this login. */
  releaseToken: string;
  registrationReview?: RegistrationReview | null;
  decision?: DecisionNotice | null;
  submission?: SubmissionNotice | null;
}): ReactElement {
  const registration =
    supplierId === null && !request.inFlight && !request.former
      ? registrationReview?.pendingTag
      : null;
  const review = supplierId && !request.inFlight && !request.former ? decision : null;
  const application =
    supplierId && !review && !request.inFlight && !request.former ? submission : null;
  return (
    <Alert tone="warning">
      <div className="flex flex-col gap-3" data-testid="unresolved-supplier-write">
        <SupplierWriteWarning
          correlationId={
            review?.correlationId ?? application?.correlationId ?? request.ref ?? request.key
          }
          inFlight={request.inFlight}
          lookup={application ? 'qualification' : registration ? 'registration' : undefined}
        />
        {review && supplierId ? (
          <QualificationDecisionReceipt
            key={review.tag}
            supplierId={supplierId}
            tag={review.tag}
            csrfToken={csrfToken}
          />
        ) : application && supplierId ? (
          <QualificationReceiptLookup
            key={application.tag}
            supplierId={supplierId}
            recoveryToken={{ pendingTag: application.tag }}
            csrfToken={csrfToken}
          />
        ) : null}
        {supplierId === null && request.former ? (
          <p>سازمان این درخواست مشخص نیست. پیش از تأیید بررسی، نتیجه را با کد پیگیری دنبال کنید.</p>
        ) : supplierId === null && registrationReview ? (
          <>
            {registration ? (
              <RegistrationReceiptLookup
                key={registration}
                reference={{ pendingTag: registration }}
                csrfToken={csrfToken}
              />
            ) : null}
            <p>
              {registrationReview.recordHref
                ? 'اطلاعات پرونده را با درخواست ثبت مقایسه کنید و به این صفحه برگردید. وجود پرونده به‌تنهایی نتیجهٔ این درخواست را مشخص نمی‌کند.'
                : 'فعلاً نمی‌توانیم پروندهٔ سازمان شما را شناسایی کنیم. ممکن است درخواست ثبت شده باشد. تا روشن شدن نتیجه، بررسی را تأیید نکنید.'}
            </p>
            <div>
              <ButtonLink
                href={registrationReview.recordHref ?? registrationReview.retryHref}
                tone="secondary"
                referrerPolicy="no-referrer"
              >
                {registrationReview.recordHref
                  ? 'بررسی پروندهٔ سازمان شما'
                  : 'جست‌وجوی دوبارهٔ پروندهٔ سازمان شما'}
              </ButtonLink>
            </div>
          </>
        ) : null}
        <form
          action={reconcileSupplierWrite.bind(null, supplierId)}
          className="flex flex-col gap-2"
        >
          <input type="hidden" name={CSRF_FIELD} value={csrfToken} />
          <input type="hidden" name={RELEASE_FIELD} value={held} />
          <label htmlFor={CONFIRM_ID} className="flex items-start gap-2">
            <input
              id={CONFIRM_ID}
              type="checkbox"
              name={RECONCILED_FIELD}
              value={RECONCILED_VALUE}
              aria-labelledby={`${CONFIRM_ID}-text`}
              required
            />
            <span id={`${CONFIRM_ID}-text`}>
              پرونده را دوباره خواندم و بررسی کردم که این درخواست اعمال شده است یا نه.
            </span>
          </label>
          <div>
            <Button type="submit" tone="secondary">
              بررسی کردم؛ ارسال تازه مجاز شود
            </Button>
          </div>
        </form>
      </div>
    </Alert>
  );
}

/**
 * What a supplier page shows of its slot: the notice for a held write, the
 * "could not check" warning when the store cannot say (never "nothing held"),
 * and — back from a release — what happened, from the signed `release` token
 * (`readReleaseFeedback`: this login, this supplier, never a bare word from the URL).
 */
export function SupplierPendingNotices({
  session,
  pending,
  supplierId,
  query,
  registrationReview = null,
  decision = null,
  submission = null,
}: {
  session: WebSession;
  pending: UnresolvedRead;
  supplierId: string | null;
  /** The page's query (already bound to the organization it was drawn for). */
  query: Readonly<Record<string, string | string[] | undefined>>;
  registrationReview?: RegistrationReview | null;
  decision?: DecisionNotice | null;
  submission?: SubmissionNotice | null;
}): ReactElement {
  const outcome = readReleaseFeedback(
    session,
    supplierId === null
      ? { surface: 'supplier-write' }
      : { surface: 'supplier-record', target: supplierId },
    query,
    pending.kind === 'NONE',
  );
  return (
    <>
      <ReleaseFeedback
        surface={supplierId === null ? 'supplier-write' : 'supplier-record'}
        outcome={outcome}
      />
      {pending.kind === 'UNAVAILABLE' ? (
        <Alert tone="warning">{PENDING_UNCHECKED_MESSAGE}</Alert>
      ) : pending.kind === 'PENDING' ? (
        <UnresolvedSupplierNotice
          request={pending.request}
          supplierId={supplierId}
          registrationReview={registrationReview}
          decision={decision}
          submission={submission}
          csrfToken={session.csrfToken}
          releaseToken={releaseToken(session, supplierWriteScope(supplierId), pending.request)}
        />
      ) : null}
    </>
  );
}
