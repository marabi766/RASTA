import { OrganizationReference } from '@/app/OrganizationReference';
import { cloneElement, isValidElement, type ComponentProps, type ReactNode } from 'react';

import {
  Alert,
  ButtonLink,
  EmptyState,
  ErrorState,
  Identifier,
  IsolatedText,
  NoAccessState,
  Section,
  StatusBadge,
} from '@/ui';
import { formatJalaliDateLong, toPersianDigits } from '@/lib/format';
import {
  isSupplierCapability,
  qualificationStateLabel,
  supplierCapabilityLabel,
  supplierStatusLabel,
  type SupplierCapability,
} from '@/lib/supplier-fields';
import { SUPPLIER_NOTICE_TEXT, type SupplierNotice } from '@/lib/supplier-commands';
import type { SupplierComparison } from '../supplier-record-link';
import { qualificationTarget, reviewsHref, type ReviewOrigin } from '../reviews/review-navigation';
import { NO_COMMANDS, OWN_CASE_NOTE, type SupplierCommandsView } from './SupplierCommands';
import {
  CorrectQualificationButton,
  SubmitQualificationForm,
  type QualificationCorrection,
} from '../SupplierForms';
import type {
  QualificationRecord,
  ReadResult,
  SupplierDetail,
  SupplierPerformance,
  SuspensionRecord,
} from '@/server/suppliers';
import { PerformancePanel } from './PerformancePanel';
import { canRetrySupplierRead } from './supplier-read-retry';
import { ownValue } from '@/lib/own-key';
import { contextHref } from '@/lib/page-context';

const SUPPLIER_ID_PATTERN = /^[A-Za-z0-9_-]+$/;

/**
 * The supplier's private record (docs/16 § ۱۶٫۶, `/suppliers/[id]`):
 * qualification history per category and every suspension episode, with its
 * reason and whether it is still open — and the commands the page was given
 * (`SupplierCommands.tsx`), each drawn only for a person the service would admit.
 *
 * Every outcome the server can hand back is rendered. A supplier of another
 * organization answers 404 from the service, and is shown with the same
 * words as an id that does not exist: a distinct "exists but not yours" would
 * confirm the id to somebody who should not learn it.
 */

export interface SupplierDetailScreenProps {
  readonly result: ReadResult<SupplierDetail>;
  readonly retry?: {
    readonly id: string;
    readonly context: string;
    readonly origin?:
      | SupplierComparison
      | { readonly fromOffers: string }
      | { readonly fromOrder: string }
      | { readonly fromStock: string }
      | undefined;
  };
  readonly performance?: ReadResult<SupplierPerformance> | undefined;
  readonly offersLink?: { readonly href: string; readonly intent: 'manage' | 'return' } | undefined;
  /**
   * What the write that sent the person here did — decided by the page, which
   * accepts it only from a flash the server signed for this session and this
   * supplier (`server/flash.ts`), never from a bare query value.
   */
  readonly notice?: SupplierNotice;
  readonly commands?: SupplierCommandsView;
  readonly retryDecisions?: ReadonlySet<string>;
  readonly review?: ReviewOrigin | undefined;
  readonly ownReview?: boolean;
}

export function matchesReview(application: QualificationRecord, review?: ReviewOrigin): boolean {
  if (
    (review && (application.id !== review.fromReview || application.state !== review.state)) ||
    !isSupplierCapability(application.capability) ||
    (review?.capability !== undefined && application.capability !== review.capability)
  ) {
    return false;
  }
  // Only an approved qualification can be current. A pending request must
  // still be undecided, even if a stale profile describes it as submitted.
  return (
    application.state !== 'SUBMITTED' ||
    (!application.current &&
      application.decidedAt === null &&
      application.decisionNote == null &&
      application.rejectionReason === null)
  );
}

export function SupplierDetailScreen({
  result,
  retry,
  notice,
  performance,
  offersLink,
  commands = NO_COMMANDS,
  retryDecisions,
  review,
  ownReview = false,
}: SupplierDetailScreenProps): React.ReactElement {
  if (result.kind === 'FORBIDDEN') {
    return <NoAccessState description="این تأمین‌کننده در اختیار شما نیست." />;
  }

  if (result.kind === 'NOT_FOUND') {
    return (
      <EmptyState
        title="این تأمین‌کننده پیدا نشد"
        description="شناسه اشتباه است یا در سازمان فعال شما نیست."
      />
    );
  }

  // Keep the checked selection in the query, without the queue's fragment.
  // A same-document fragment link could scroll instead of retrying the GET.
  const retryHref =
    retry?.context && SUPPLIER_ID_PATTERN.test(retry.id)
      ? contextHref(
          retry.context,
          `/suppliers/${encodeURIComponent(retry.id)}`,
          review ?? retry.origin,
          {
            bindPath: true,
          },
        )
      : undefined;

  if (result.kind === 'UNAVAILABLE' || result.kind === 'MALFORMED') {
    return (
      <div className="flex flex-col items-center gap-3">
        <ErrorState
          className="w-full"
          description="پرونده‌ی تأمین‌کننده خوانده نشد. کمی بعد دوباره تلاش کنید."
          correlationId={result.correlationId}
        />
        {canRetrySupplierRead(result) && retryHref ? (
          <ButtonLink href={retryHref} tone="secondary" referrerPolicy="no-referrer">
            تلاش دوباره برای دریافت پرونده‌ی تأمین‌کننده
          </ButtonLink>
        ) : null}
      </div>
    );
  }

  const supplier = result.data;
  const matches = review
    ? supplier.qualifications.filter((application) => application.id === review.fromReview)
    : [];
  const selected = matches.length === 1 ? matches[0] : undefined;
  const changed = review && selected && !matchesReview(selected, review);
  // Queue navigation can only narrow the commands already granted by the page.
  const selectedDecision =
    selected?.state === 'SUBMITTED' && !changed && !ownReview
      ? ownValue(commands.decisions, selected.id)
      : null;
  function decisionFor(id: string): ReactNode {
    if (review && (id !== selected?.id || changed || ownReview)) return null;
    if (retryDecisions?.has(id) && retryHref) {
      return (
        <Alert
          tone="warning"
          actions={
            <ButtonLink href={retryHref} tone="secondary" referrerPolicy="no-referrer">
              تلاش دوباره برای بررسی دسترسی
            </ButtonLink>
          }
        >
          بررسی دسترسی به تأیید یا رد این درخواست ممکن نشد.
        </Alert>
      );
    }
    return review ? selectedDecision : ownValue(commands.decisions, id);
  }
  const queueReturn =
    review && !selectedDecision && retry?.id === supplier.id && retry.context ? (
      <ButtonLink
        href={reviewsHref(retry.context, review)}
        tone="quiet"
        referrerPolicy="no-referrer"
      >
        انتخاب درخواست دیگری از صف
      </ButtonLink>
    ) : null;
  const performanceRetryHref =
    supplier.organizationId && retry?.id === supplier.id ? retryHref : undefined;

  return (
    <div className="flex flex-col gap-6">
      {review && !selected ? (
        <Alert tone="warning" actions={queueReturn}>
          درخواست انتخاب‌شده در این پرونده پیدا نشد. برای بررسی دوباره به صف برگردید.
        </Alert>
      ) : null}
      {notice ? (
        <Alert tone={SUPPLIER_NOTICE_TEXT[notice].tone}>{SUPPLIER_NOTICE_TEXT[notice].text}</Alert>
      ) : null}
      <Section headingId="supplier-summary" title={supplier.displayName}>
        <div className="flex flex-wrap items-center gap-3">
          <StatusBadge status={supplier.status} label={supplierStatusLabel(supplier.status)} />
          <span className="text-sm text-content-muted">
            شناسه <Identifier>{supplier.id}</Identifier>
          </span>
          <span className="text-sm text-content-muted">
            شناسه‌ی سازمان <OrganizationReference id={supplier.organizationId} />
          </span>
        </div>
        <dl className="mt-4 grid gap-3 sm:grid-cols-2">
          <div>
            <dt className="text-sm text-content-muted">دسته‌های اعلام‌شده</dt>
            <dd>
              {supplier.capabilities.length === 0
                ? 'بدون دسته‌ی اعلام‌شده'
                : supplier.capabilities
                    .map((capability) => supplierCapabilityLabel(capability))
                    .join(' · ')}
            </dd>
          </div>
          <div>
            <dt className="text-sm text-content-muted">صلاحیت فعال برای</dt>
            <dd>
              {supplier.qualifiedFor.length === 0
                ? 'در حال حاضر هیچ دسته‌ای'
                : supplier.qualifiedFor
                    .map((capability) => supplierCapabilityLabel(capability))
                    .join(' · ')}
            </dd>
          </div>
          <div>
            <dt className="text-sm text-content-muted">ثبت در</dt>
            <dd>{formatJalaliDateLong(supplier.registeredAt)}</dd>
          </div>
        </dl>
      </Section>

      <PerformancePanel supplier={supplier} result={performance} retryHref={performanceRetryHref} />
      {offersLink ? (
        <ButtonLink href={offersLink.href} tone="quiet" referrerPolicy="no-referrer">
          {offersLink.intent === 'manage' ? 'مدیریت پیشنهادهای فروش' : 'بازگشت به پیشنهادهای فروش'}
        </ButtonLink>
      ) : null}
      <QualificationsSection
        supplierId={supplier.id}
        qualifications={supplier.qualifications}
        decisionFor={decisionFor}
        submit={commands.submit}
        selected={selected}
        selectionNotice={
          <>
            {changed ? (
              <Alert tone="warning" className="mt-2">
                {selected.state !== review.state
                  ? 'وضعیت درخواست با آنچه در صف دیدید تفاوت دارد. وضعیت فعلی پرونده را بررسی کنید.'
                  : 'اطلاعات درخواست با صف بررسی مطابقت ندارد. درخواست را دوباره از صف انتخاب کنید.'}
              </Alert>
            ) : null}
            {ownReview ? (
              <Alert tone="info" className="mt-2">
                {OWN_CASE_NOTE}
              </Alert>
            ) : null}
            {queueReturn}
          </>
        }
      />
      <SuspensionsSection suspensions={supplier.suspensions} suspension={commands.suspension} />
      {commands.note && !(selected && ownReview) ? (
        <p className="text-sm text-content-muted">{commands.note}</p>
      ) : null}
    </div>
  );
}

function EvidenceList({ evidence }: { evidence: QualificationRecord['evidence'] }) {
  if (evidence.length === 0) return null;
  return (
    <div className="mt-2">
      <p className="text-sm text-content-muted">
        سند پیوست‌شده (فقط شناسه در سرویس اسناد؛ سامانه آن را نگشوده و نسنجیده است):
      </p>
      <ul className="mt-1 flex flex-col gap-1 text-sm">
        {evidence.map((item) => (
          <li key={item.documentId} className="flex flex-wrap items-baseline gap-2">
            {item.label ? <span>{item.label}</span> : null}
            <Identifier>{item.documentId}</Identifier>
          </li>
        ))}
      </ul>
    </div>
  );
}

function QualificationRow({
  qualification,
  decision,
  owner,
  selectionNotice,
}: {
  qualification: QualificationRecord;
  decision: ReactNode;
  owner: boolean;
  selectionNotice: ReactNode;
}) {
  return (
    <li
      id={qualificationTarget(qualification.id)}
      tabIndex={-1}
      className="scroll-mt-24 rounded-lg border border-border bg-surface-raised p-4 outline-offset-2 outline-focus target:outline-2 focus-visible:outline-2"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <span className="font-medium">{supplierCapabilityLabel(qualification.capability)}</span>
        <StatusBadge
          status={qualification.state}
          label={qualificationStateLabel(qualification.state)}
        />
      </div>
      {selectionNotice}
      <p className="mt-1 text-sm text-content-muted">
        {qualification.current ? 'در حال حاضر معتبر' : 'در حال حاضر معتبر نیست'}
      </p>
      {qualification.statement ? <p className="mt-2 text-sm">{qualification.statement}</p> : null}
      {qualification.state === 'REJECTED' ? (
        <>
          <p className="mt-2 text-sm [overflow-wrap:anywhere]">
            دلیل رد:{' '}
            <IsolatedText>
              {qualification.rejectionReason ?? 'دلیلی روی این پرونده ثبت نشده است.'}
            </IsolatedText>
          </p>
          {owner ? <CorrectQualificationButton id={qualification.id} /> : null}
        </>
      ) : null}
      {!owner && qualification.decisionNote ? (
        <p className="mt-2 text-sm text-content-muted">
          یادداشت خصوصی بازبین (فقط بازبینان پلتفرم می‌بینند): {qualification.decisionNote}
        </p>
      ) : null}
      <p className="mt-1 text-sm text-content-muted">
        ارسال در {formatJalaliDateLong(qualification.submittedAt)}
        {qualification.decidedAt
          ? ` · تصمیم در ${formatJalaliDateLong(qualification.decidedAt)}`
          : ''}
        {' · '}
        {qualification.evidenceCount === 0
          ? 'بدون سند پیوست‌شده'
          : `${toPersianDigits(String(qualification.evidenceCount))} سند پیوست‌شده`}
      </p>
      <EvidenceList evidence={qualification.evidence} />
      {decision ? <div className="mt-4 border-t border-border pt-4">{decision}</div> : null}
    </li>
  );
}

// Narrow the server's offer against the entire history. Only the latest rejection
// starts a correction, but an older attachment is not fresh evidence either.
function qualificationOptions(
  offered: readonly SupplierCapability[],
  qualifications: readonly QualificationRecord[],
): { capabilities: SupplierCapability[]; corrections: QualificationCorrection[] } {
  const capabilities: SupplierCapability[] = [];
  const corrections: QualificationCorrection[] = [];
  for (const capability of offered) {
    const history = qualifications.filter((q) => q.capability === capability);
    if (history.some((q) => q.state !== 'REJECTED' || q.current)) continue;
    capabilities.push(capability);
    const latest = history.sort((a, b) => Date.parse(b.submittedAt) - Date.parse(a.submittedAt))[0];
    if (latest) {
      corrections.push({
        capability,
        id: latest.id,
        reason: latest.rejectionReason,
        previousDocuments: history.flatMap((q) => q.evidence.map((item) => item.documentId.trim())),
      });
    }
  }
  return { capabilities, corrections };
}

function QualificationsSection({
  supplierId,
  qualifications,
  decisionFor,
  submit,
  selected,
  selectionNotice,
}: {
  supplierId: string;
  qualifications: readonly QualificationRecord[];
  decisionFor: (id: string) => ReactNode;
  submit: ReactNode;
  selected: QualificationRecord | undefined;
  selectionNotice: ReactNode;
}) {
  const history =
    qualifications.length === 0 ? (
      <EmptyState
        title="هیچ درخواست صلاحیتی ثبت نشده"
        description="این تأمین‌کننده هنوز برای هیچ دسته‌ای صلاحیت ارسال نکرده است."
      />
    ) : (
      <ul className="flex flex-col gap-3">
        {qualifications.map((qualification) => (
          <QualificationRow
            key={qualification.id}
            qualification={qualification}
            owner={Boolean(submit)}
            decision={decisionFor(qualification.id)}
            selectionNotice={qualification === selected ? selectionNotice : null}
          />
        ))}
      </ul>
    );
  // Keep the single bound command, including its proof, submission id and hold.
  let content = history;
  if (
    isValidElement<ComponentProps<typeof SubmitQualificationForm>>(submit) &&
    submit.type === SubmitQualificationForm &&
    submit.props.supplierId === supplierId
  ) {
    const options = qualificationOptions(submit.props.capabilities, qualifications);
    if (options.capabilities.length > 0) content = cloneElement(submit, options, history);
  }
  return (
    <Section headingId="supplier-qualifications" title="صلاحیت‌ها">
      {content}
    </Section>
  );
}

function SuspensionRow({ suspension }: { suspension: SuspensionRecord }) {
  return (
    <li className="rounded-lg border border-border bg-surface-raised p-4">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <span className="text-sm font-medium">{suspension.open ? 'باز' : 'بسته‌شده'}</span>
        <span className="text-sm text-content-muted">
          تعلیق در {formatJalaliDateLong(suspension.suspendedAt)}
        </span>
      </div>
      <p className="mt-2 text-sm">{suspension.reason}</p>
      {suspension.reinstatedAt ? (
        <p className="mt-1 text-sm text-content-muted">
          رفع تعلیق در {formatJalaliDateLong(suspension.reinstatedAt)}
          {suspension.reinstatementNote ? ` — ${suspension.reinstatementNote}` : ''}
        </p>
      ) : null}
    </li>
  );
}

function SuspensionsSection({
  suspensions,
  suspension,
}: {
  suspensions: readonly SuspensionRecord[];
  suspension: ReactNode;
}) {
  return (
    <Section headingId="supplier-suspensions" title="تاریخچه‌ی تعلیق">
      {suspensions.length === 0 ? (
        <EmptyState
          title="هیچ تعلیقی ثبت نشده"
          description="این تأمین‌کننده تا کنون تعلیق نشده است."
        />
      ) : (
        <ul className="flex flex-col gap-3">
          {suspensions.map((episode) => (
            <SuspensionRow key={episode.id} suspension={episode} />
          ))}
        </ul>
      )}
      {suspension ? <div className="mt-6 border-t border-border pt-4">{suspension}</div> : null}
    </Section>
  );
}
