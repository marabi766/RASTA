import { TZDate } from '@date-fns/tz';
import { ID_PREFIXES, seedIdSchema } from '@rasta/contracts';
import type { InsuranceComparison } from '@rasta/contracts/dist/common/insurance-quotes';
import Link from 'next/link';
import type { ReactNode } from 'react';

import {
  Alert,
  EmptyState,
  ErrorState,
  Identifier,
  IsolatedText,
  Section,
  StatusBadge,
} from '@/ui';
import type { ValidityWindow } from '@/lib/asset-record-fields';
import {
  DISPLAY_TIME_ZONE,
  formatJalaliDateLong,
  formatJalaliDateTime,
  formatMoney,
  toPersianDigits,
} from '@/lib/format';
import { contextHref } from '@/lib/page-context';
import { documentKindLabel, inspectionResultLabel, policyCoverageLabel } from '@/lib/labels';
import type { ReadResult } from '@/server/assets';
import type { WebSession } from '@/server/session';
import { IssuanceHandoff } from '@/app/rewards/IssuanceHandoff';
import { localDateTimeToIso } from '@/server/usage';
import type { ClaimCorrection } from './AssetRecordForms';
import { ClaimReviewForm } from './ClaimReviewForm';
import {
  CLAIM_FORM_ID,
  activeOverlaps,
  canCompareAfterExpiry,
  canPreviewRenewal,
  canRecoverRenewal,
  canRetryClaimRead,
  expiredPolicyBaseline,
  freshInsuranceComparisonHref,
  insuranceComparisonSchemaFor,
  comparisonMessage,
  renewalBlockers,
  validityWindowOf,
  type ClaimFollowUp,
  type InspectionSummary,
  type InsuranceClaimRead,
  type InsurancePolicySummary,
  type PolicyIssuanceSelection,
  type InsuranceQuoteRead,
  type InsuranceQuoteView,
  type InsuranceReviewForm,
} from '@/server/asset-records';
import {
  VerificationProvider,
  VerificationList,
  VerificationRow,
  FixtureStatus,
  IssuanceStatus,
  type ReceiptRefresh,
} from './InsuranceVerification';
import { ownValue } from '@/lib/own-key';
import { CompareBlocker, PolicyReceiptSlot, type PolicyCard } from './AssetRecordsPolicyLookup';
import {
  HistoryReceipt,
  InsuranceReview,
  ReadOnlyOfferCeilings,
  RenewalLink,
} from './InsuranceReview';

/**
 * The machine's insurance policies and technical inspections on `/assets/[id]`
 * (EXP-002, slice 6): what is recorded, whether each record is in force, and —
 * for the roles that may — the form to record another.
 *
 * Pure, like the dossier next to it: every state is reachable in a test.
 *
 * ## "In force" is the server's judgement
 *
 * The service's terminal policy status takes precedence over recorded dates.
 * Only ACTIVE policies and inspections use the page server's `now` to decide
 * their window. Only current records show the service's `daysUntilExpiry`.
 */

export interface AssetRecordsProps {
  /** Private inputs for the server-rendered handoff only. */
  readonly issuance?:
    | {
        session: WebSession;
        selected: PolicyIssuanceSelection | undefined;
        missingReceiptPolicy?: boolean;
        receiptRetryHref?: string | undefined;
      }
    | undefined;
  readonly claimForm?:
    | {
        readonly context: string;
        readonly assetId: string;
        readonly requestedCorrection: string | null | undefined;
        readonly render: (correction: ClaimCorrection | null | undefined) => ReactNode;
      }
    | undefined;
  readonly claimPolicyLinks?: ReadonlyMap<string, string> | undefined;
  readonly claimAttachment?: { readonly anchor: string; readonly form: ReactNode } | undefined;
  readonly claims?: InsuranceClaimRead | undefined;
  readonly policyRetryHref?: string | undefined;
  readonly claimRetryHref?: string | undefined;
  readonly quotes?: InsuranceQuoteRead | undefined;
  readonly quoteLinks?:
    | {
        readonly context: string;
        readonly assetId: string;
        readonly requireSelection?: boolean;
        readonly expiredPolicyId?: string | undefined;
      }
    | undefined;
  readonly renewal?: InsurancePolicySummary | null | undefined;
  readonly policies: ReadResult<InsurancePolicySummary[]> | null | undefined;
  readonly inspections: ReadResult<InspectionSummary[]>;
  /** The server's clock when the page was drawn. */
  readonly now: Date;
  /** The form that records a policy, when this person may use it. */
  readonly policyForm?: ReactNode;
  /** The form that records an inspection, when this person may use it. */
  readonly inspectionForm?: ReactNode;
}

/**
 * Which badge a window wears, from the statuses `StatusBadge` already
 * tabulates (docs/16 § 16.5): a record in force is `ACTIVE`, one that has
 * lapsed `FAILED`, one that has not begun `PENDING`. The word is this screen's.
 */
const WINDOW_BADGE: Readonly<Record<ValidityWindow, { status: string; label: string }>> = {
  CURRENT: { status: 'ACTIVE', label: 'معتبر' },
  EXPIRED: { status: 'FAILED', label: 'منقضی' },
  FUTURE: { status: 'PENDING', label: 'هنوز آغاز نشده' },
};

/** The same tabulated statuses for an inspection's result. */
const RESULT_BADGE: Readonly<Record<string, string>> = {
  PASSED: 'APPROVED',
  CONDITIONAL: 'IN_PROGRESS',
  FAILED: 'FAILED',
};

const fa = (value: number): string => toPersianDigits(String(value));

/**
 * "N days left" / "expires today" / "N days past". The service's count is
 * positive until the instant passes, so it is read as given.
 */
function daysWording(days: number): string {
  if (days > 0) return `${fa(days)} روز مانده`;
  if (days === 0) return 'امروز منقضی می‌شود';
  return `${fa(Math.abs(days))} روز از انقضا گذشته`;
}

const MS_PER_MINUTE = 60_000;
const MINUTES_PER_HOUR = 60;
const HOURS_PER_DAY = 24;

/** Never round remaining cover up. */
function coverageDuration(milliseconds: number): string {
  const totalMinutes = Math.floor(milliseconds / MS_PER_MINUTE);
  if (totalMinutes < 1) return 'کمتر از یک دقیقه';
  const totalHours = Math.floor(totalMinutes / MINUTES_PER_HOUR);
  const days = Math.floor(totalHours / HOURS_PER_DAY);
  const hours = totalHours % HOURS_PER_DAY;
  const minutes = totalMinutes % MINUTES_PER_HOUR;
  return [
    days && `${fa(days)} روز`,
    hours && `${fa(hours)} ساعت`,
    minutes && `${fa(minutes)} دقیقه`,
  ]
    .filter(Boolean)
    .join(' و ');
}

function Pair({ term, children }: { term: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-0.5">
      <dt className="text-xs text-content-subtle">{term}</dt>
      <dd className="text-sm text-content">{children}</dd>
    </div>
  );
}

function policyRecordHref(
  links: AssetRecordsProps['quoteLinks'],
  anchor: InsurancePolicySummary['historyAnchor'],
): string | undefined {
  if (!links || !anchor) return undefined;
  return contextHref(links.context, `/assets/${encodeURIComponent(links.assetId)}#${anchor}`, {
    policyFocus: anchor,
  });
}

function renewalSource({
  coverage,
  validFrom,
  premiumMinor,
  validTo,
  insuredValueMinor,
}: InsurancePolicySummary): NonNullable<InsuranceReviewForm['preview']>['current'] {
  return { coverage, validFrom, validTo, premiumMinor, insuredValueMinor };
}

function matchesRenewalPreview(
  policy: InsurancePolicySummary,
  current: NonNullable<InsuranceReviewForm['preview']>['current'],
): boolean {
  return (
    policy.coverage === current.coverage &&
    Date.parse(policy.validFrom) === Date.parse(current.validFrom) &&
    Date.parse(policy.validTo) === Date.parse(current.validTo) &&
    policy.premiumMinor === current.premiumMinor &&
    policy.insuredValueMinor === current.insuredValueMinor
  );
}

function PolicyPeriod({ policy }: { policy: InsurancePolicySummary }): ReactNode {
  return (
    <span>
      از <Identifier>{formatJalaliDateTime(policy.validFrom)}</Identifier> تا{' '}
      <Identifier>{formatJalaliDateTime(policy.validTo)}</Identifier> به وقت تهران
    </span>
  );
}

function Failure({
  result,
  what,
}: {
  result: Exclude<ReadResult<unknown>, { kind: 'OK' }>;
  what: string;
}) {
  switch (result.kind) {
    case 'FORBIDDEN':
      return <Alert tone="info">اجازهٔ دیدن {what} این دارایی به شما داده نشده است.</Alert>;
    case 'NOT_FOUND':
      return (
        <EmptyState
          title="این دارایی پیدا نشد"
          description="شناسه اشتباه است یا در سازمان فعال شما نیست."
        />
      );
    case 'UNAVAILABLE':
      return <ErrorState correlationId={result.correlationId} code={`UPSTREAM_${result.status}`} />;
    case 'MALFORMED':
      return <ErrorState correlationId={result.correlationId} code="CONTRACT_MISMATCH" />;
  }
}

function comparisonPath(assetId: string): string {
  return `/assets/${encodeURIComponent(assetId)}#insurance-quotes`;
}

const RETRYABLE_QUOTE_ERRORS = new Set([408, 429]);

function comparisonRetryHref(
  links: NonNullable<AssetRecordsProps['quoteLinks']>,
  policies: AssetRecordsProps['policies'],
  renewal: AssetRecordsProps['renewal'],
  now: Date,
): string | undefined {
  if (policies?.kind !== 'OK' || renewal === null) return undefined;

  // A stale selection must never silently become a general comparison.
  const { context, assetId, expiredPolicyId } = links;
  const id = renewal?.id ?? expiredPolicyId;
  if (id === undefined) return freshInsuranceComparisonHref(context, assetId, null);
  const matches = policies.data.filter((policy) => policy.id === id);
  const [policy] = matches;
  if (!policy || matches.length !== 1) return undefined;
  if (renewal) {
    if (
      expiredPolicyId !== undefined ||
      !canPreviewRenewal(renewal, now) ||
      !canPreviewRenewal(policy, now)
    )
      return undefined;
    return freshInsuranceComparisonHref(context, assetId, id);
  }
  return links.requireSelection && canCompareAfterExpiry(policy, now)
    ? freshInsuranceComparisonHref(context, assetId, { expiredPolicyId: id })
    : undefined;
}

const RENEWAL_REASON: Record<
  NonNullable<InsurancePolicySummary['renewalUnavailableReason']>,
  string
> = {
  NOT_STARTED: 'دورهٔ بیمه‌نامه هنوز آغاز نشده است.',
  TOO_EARLY: 'بازهٔ بررسی تمدید هنوز آغاز نشده است.',
  EXPIRED: 'اعتبار بیمه‌نامه به پایان رسیده است.',
  INACTIVE: 'این بیمه‌نامه فعال نیست.',
  UNSUPPORTED_COVERAGE: 'مقایسهٔ تمدید فقط برای بیمهٔ شخص ثالث در دسترس است.',
  OVERLAP: 'دورهٔ پیشنهادی تمدید با بیمه‌نامهٔ فعال دیگری هم‌پوشانی دارد.',
};

function renewalLink(
  policy: InsurancePolicySummary,
  quoteLinks: AssetRecordsProps['quoteLinks'],
  now: Date,
  resumePending = false,
): ReactNode {
  if (!quoteLinks || !canPreviewRenewal(policy, now)) return null;
  return (
    <RenewalLink
      policyNumber={policy.policyNumber}
      recoveryKey={resumePending ? policy.renewalRecoveryKey : undefined}
      href={contextHref(quoteLinks.context, comparisonPath(quoteLinks.assetId), {
        renewalPolicyId: policy.id,
      })}
    />
  );
}

function PolicyTime({ instant }: { instant: string }): ReactNode {
  return (
    <>
      <time dateTime={instant}>
        <Identifier>{formatJalaliDateTime(instant)}</Identifier>
      </time>{' '}
      به وقت تهران
    </>
  );
}

const policyId = seedIdSchema(ID_PREFIXES.insurancePolicy);

/** For each expiry, find the earliest start among records ending strictly later. */
function continuityByExpiry(
  policies: readonly InsurancePolicySummary[],
  now: Date,
): ReadonlyMap<number, ReactNode> {
  const periods = activeOverlaps(policies, 'THIRD_PARTY', now.getTime(), Infinity)
    .map((policy) => ({ start: Date.parse(policy.validFrom), end: Date.parse(policy.validTo) }))
    .sort((a, b) => b.end - a.end);
  const continuity = new Map<number, ReactNode>();
  let earliest: number | undefined;
  for (const { start, end } of periods) {
    // Freeze the answer before including any periods sharing this exclusive end.
    if (!continuity.has(end)) {
      continuity.set(end, <RecordedContinuity expiry={end} nextStart={earliest} />);
    }
    if (earliest === undefined || start < earliest) earliest = start;
  }
  return continuity;
}

function RecordedContinuity({
  expiry,
  nextStart,
}: {
  expiry: number;
  nextStart: number | undefined;
}): ReactNode {
  // Visible history can span owners. Compare dates only, independently of renewal decisions.
  return (
    <Pair term="پوشش شخص ثالث پس از انقضا در سوابق قابل مشاهده">
      {nextStart === undefined ? (
        'در این سوابق دوره‌ای پس از انقضا دیده نمی‌شود.'
      ) : nextStart > expiry ? (
        <span dir="rtl">
          فاصله تا شروع بیمه‌نامهٔ بعدی{' '}
          <CoveragePeriod start={expiry} end={nextStart} showDuration />
        </span>
      ) : nextStart === expiry ? (
        'پوشش ثبت‌شده بدون وقفه، از لحظهٔ انقضا ادامه دارد.'
      ) : (
        'پوشش ثبت‌شده به دلیل هم‌پوشانی دوره‌ها بدون وقفه ادامه دارد.'
      )}
    </Pair>
  );
}

function upcomingRenewals(
  policies: readonly InsurancePolicySummary[],
  now: Date,
  continuity: ReadonlyMap<number, ReactNode>,
): PolicyCard[] {
  // Only the authorized list can supply a card. Passing the opening time never grants eligibility.
  return policies
    .filter(
      (policy): policy is InsurancePolicySummary & { renewalOpensAt: string } =>
        policy.renewalUnavailableReason === 'TOO_EARLY' &&
        policy.renewalEligible === false &&
        policy.renewalBlockingPolicyIds === undefined &&
        policy.status === 'ACTIVE' &&
        policy.coverage === 'THIRD_PARTY' &&
        policy.renewalOpensAt !== undefined &&
        Date.parse(policy.renewalOpensAt) > now.getTime() &&
        Date.parse(policy.renewalOpensAt) < Date.parse(policy.validTo) &&
        validityWindowOf(policy.validFrom, policy.validTo, now) === 'CURRENT' &&
        policyId.safeParse(policy.id).success,
    )
    .sort((a, b) => {
      const byOpening = Date.parse(a.renewalOpensAt) - Date.parse(b.renewalOpensAt);
      if (byOpening !== 0) return byOpening;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    })
    .map((policy) => ({
      id: policy.id,
      number: policy.policyNumber,
      item: (
        <li
          data-policy-number={policy.policyNumber}
          className="flex flex-col gap-3 rounded-lg border border-border p-4"
        >
          <div className="flex flex-wrap items-center gap-2">
            <IsolatedText>{policy.insurerName}</IsolatedText>
            <Identifier>{policy.policyNumber}</Identifier>
          </div>
          <dl className="grid gap-3 sm:grid-cols-2">
            <Pair term="آغاز بازهٔ بررسی تمدید">
              <PolicyTime instant={policy.renewalOpensAt} />
            </Pair>
            <Pair term="انقضای بیمه‌نامه">
              <PolicyTime instant={policy.validTo} />
            </Pair>
            {continuity.get(Date.parse(policy.validTo))}
            <Pair term="استعلام زنده از بیمه‌گر">تأیید نشده است</Pair>
          </dl>
        </li>
      ),
    }));
}

function hasUniquePolicyReferences(rows: readonly InsurancePolicySummary[]): boolean {
  const ids = new Set(rows.map((row) => row.id));
  return (
    !ids.has('') &&
    ids.size === rows.length &&
    rows.every(
      ({ id, renewalBlockingPolicyIds: blockers }) =>
        !blockers ||
        (new Set(blockers).size === blockers.length &&
          blockers.every((target) => target !== id && ids.has(target))),
    )
  );
}

// Numbers can repeat, and a duplicate fragment would focus the wrong history card.
function policyHistoryLinks(
  rows: readonly InsurancePolicySummary[],
  links: NonNullable<AssetRecordsProps['quoteLinks']>,
): ReadonlyMap<string, string> {
  const anchors = new Set<string>();
  const destinations = new Map<string, string>();
  for (const { id, historyAnchor } of rows) {
    if (!historyAnchor) continue;
    if (anchors.has(historyAnchor)) return new Map();
    anchors.add(historyAnchor);
    const href = policyRecordHref(links, historyAnchor);
    if (href) destinations.set(id, href);
  }
  return destinations;
}

function PolicyReference({
  href,
  children,
}: {
  href: string | undefined;
  children: ReactNode;
}): ReactNode {
  return href ? (
    <a className="self-start underline underline-offset-4" href={href}>
      {children}
    </a>
  ) : (
    <span>{children}</span>
  );
}

interface CorrectionOption {
  link: ReactNode;
  draft: ClaimCorrection;
}
type Corrections = ReadonlyMap<string, CorrectionOption>;

function correctionTime(instant: string): string | undefined {
  const date = new TZDate(instant, DISPLAY_TIME_ZONE);
  if (!Number.isFinite(date.getTime())) return;
  const [local] = date.toISOString().split('.');
  if (!local) return;
  // Only offer a date the filing form can send back as the very same instant.
  return localDateTimeToIso(local) === new Date(date.getTime()).toISOString() ? local : undefined;
}

function claimFollowUps(
  policies: readonly InsurancePolicySummary[],
  claims: AssetRecordsProps['claims'],
  filing: AssetRecordsProps['claimForm'],
  policyLinks: AssetRecordsProps['claimPolicyLinks'],
): {
  links: ReadonlyMap<string, ReactNode[]>;
  claims: AssetRecordsProps['claims'];
  corrections: Corrections;
} {
  const links = new Map<string, ReactNode[]>();
  const corrections = new Map<string, CorrectionOption>();
  if (claims?.kind !== 'OK') return { links, claims, corrections };

  // The server verifies the incident against the policy. Only its scoped history
  // fragment identifies the record, including for readers without quote access.
  const history = new Map<string, InsurancePolicySummary | null>();
  for (const policy of policies) {
    const anchor = policy.historyAnchor;
    if (anchor) history.set(anchor, history.has(anchor) ? null : policy);
  }
  const path = filing && `/assets/${encodeURIComponent(filing.assetId)}`;
  const unique =
    filing &&
    hasUniquePolicyReferences(policies) &&
    new Set(claims.data.map(({ anchor }) => anchor)).size === claims.data.length;
  const data = claims.data.map((claim, index): ClaimFollowUp => {
    if (!claim.policy) return claim;
    const [, anchor, extra] = claim.policy.href.split('#');
    const policy = anchor && history.get(anchor);
    if (
      !claim.anchor ||
      !anchor ||
      extra !== undefined ||
      (filing &&
        claim.policy.href !==
          contextHref(filing.context, `${path}#${anchor}`, { policyFocus: anchor })) ||
      !policy ||
      policy.policyNumber !== claim.policy.number ||
      policy.status === 'CANCELLED'
    ) {
      // Both directions must belong to this history before showing evidence or a retry.
      const { anchor, incidentAt, status } = claim;
      return {
        anchor,
        incidentAt,
        status,
        policy: null,
        canStartReview: false,
        evidenceHref: null,
      };
    }

    if (filing && unique && claim.status === 'REJECTED' && policyLinks?.has(anchor)) {
      const incidentAt = correctionTime(claim.incidentAt);
      if (incidentAt) {
        corrections.set(claim.anchor, {
          link: (
            <Link
              href={contextHref(filing.context, `${path}#${CLAIM_FORM_ID}`, {
                claimCorrection: claim.anchor,
              })}
              prefetch={false}
              className="self-start text-sm font-medium underline underline-offset-4"
            >
              ثبت درخواست اصلاح‌شده
            </Link>
          ),
          draft: {
            anchor: claim.anchor,
            policy: anchor,
            incidentAt,
            documents: claim.correctionDocuments ?? null,
          },
        });
      }
    }

    const items = links.get(anchor) ?? [];
    items.push(
      <li key={claim.anchor}>
        <a className="font-medium underline underline-offset-4" href={`#${claim.anchor}`}>
          پیگیری خسارت {fa(index + 1)} ·{' '}
          <Identifier>{formatJalaliDateTime(claim.incidentAt)}</Identifier>
        </a>
      </li>,
    );
    links.set(anchor, items);
    return claim;
  });
  return { links, claims: { ...claims, data }, corrections };
}

function policyRefresh(
  policy: InsurancePolicySummary,
  assetId: string | undefined,
): InsurancePolicySummary['verificationRefresh'] {
  const refresh = policy.verificationRefresh;
  return policy.verification &&
    (policy.verification.result === 'UNAVAILABLE' ||
      policy.verification.result === 'MISMATCH' ||
      policy.issuance) &&
    refresh &&
    refresh.assetId === assetId &&
    refresh.policyId === policy.id
    ? refresh
    : undefined;
}

function receiptRefresh(
  policy: InsurancePolicySummary | undefined,
  assetId: string | undefined,
): ReceiptRefresh | undefined {
  if (!policy?.verification) return undefined;
  const refresh = policyRefresh(policy, assetId);
  if (!refresh || !policy.issuance) return refresh;
  return {
    ...refresh,
    evidence: {
      issuance: policy.issuance,
      comparisonResult: policy.verification.result,
      comparison: comparisonMessage(policy.verification),
    },
  };
}

function beneficiaryHandoff(
  issuance: AssetRecordsProps['issuance'],
  policy: InsurancePolicySummary,
  assetId: string | undefined,
  expired: boolean,
): ReactNode {
  const selected = issuance?.selected;
  if (
    !selected ||
    selected.assetId !== assetId ||
    selected.policyId !== policy.id ||
    selected.historyAnchor !== policy.historyAnchor
  )
    return null;
  if (selected.kind === 'DENIED')
    return <span role="alert">دسترسی به سابقهٔ امتیاز صدور تأیید نشد.</span>;
  if (selected.kind === 'STALE_LINK')
    return (
      <span role="status">
        پیوند بررسی رسید معتبر نیست یا مهلت آن گذشته است. سوابق رسید را دوباره بخوانید.
      </span>
    );
  if (selected.kind === 'REPRICED')
    return (
      <span role="status">
        مبلغ‌های ثبت‌شده از زمان بررسی رسید تغییر کرده‌اند. برای بررسی امتیاز، سوابق رسید را دوباره
        بخوانید.
      </span>
    );
  if (selected.kind === 'AMBIGUOUS')
    return (
      <span role="status">
        چند بیمه‌نامه با پوشش و تاریخ‌های رسید پیدا شد. سوابق رسید را دوباره بخوانید و بیمه‌نامهٔ
        موردنظر را انتخاب کنید.
      </span>
    );
  if (selected.kind !== 'CONFIRMED' || selected.evidence.issuance.status !== policy.issuance)
    return (
      <>
        <span role="status">مدرک آفلاین برای بررسی امتیاز شما تأیید نشد.</span>
        {selected.kind === 'UNAVAILABLE' && selected.retryable && issuance.receiptRetryHref && (
          <a className="underline underline-offset-4" href={issuance.receiptRetryHref}>
            ادامهٔ بررسی با بازخوانی سوابق
          </a>
        )}
      </>
    );
  return (
    <>
      {expired && (
        <span>اعتبار این پوشش به پایان رسیده است. بررسی امتیاز فقط به سابقهٔ صدور مربوط است.</span>
      )}
      <IssuanceHandoff session={issuance.session} evidence={selected.evidence} />
    </>
  );
}

function PolicyList({
  issuance,
  context,
  policies,
  historyLinks,
  followUps,
  claimPolicyLinks,
  now,
  quoteLinks,
  verificationAssetId,
  showRenewalDetails,
  recovery,
  rejectedRenewalId,
}: {
  policies: readonly InsurancePolicySummary[];
  historyLinks: ReadonlyMap<string, string> | undefined;
  followUps: ReadonlyMap<string, ReactNode[]>;
  claimPolicyLinks: AssetRecordsProps['claimPolicyLinks'];
  now: Date;
  context: string | undefined;
  quoteLinks: AssetRecordsProps['quoteLinks'];
  verificationAssetId: string | undefined;
  issuance: AssetRecordsProps['issuance'];
  showRenewalDetails: boolean;
  recovery: { assetId: string; csrfToken: string } | undefined;
  rejectedRenewalId: string | undefined;
}): ReactNode {
  if (policies.length === 0) {
    return (
      <EmptyState
        title="بیمه‌نامه‌ای ثبت نشده"
        description="تا بیمه‌نامهٔ معتبر ثبت نشود، دارایی قابل فعال‌سازی و اعزام نیست."
      />
    );
  }
  if (!hasUniquePolicyReferences(policies)) {
    return (
      <Alert tone="warning">سوابق بیمه‌نامه‌ها ناقص یا تکراری است. مقایسه در دسترس نیست.</Alert>
    );
  }
  const continuity = continuityByExpiry(policies, now);
  // Count exactly the links this snapshot can offer, including a late rejection.
  const rows = policies.map((policy) => ({
    policy,
    mismatch: policy.verification?.result === 'MISMATCH',
    unavailable: policy.verification?.result === 'UNAVAILABLE',
    link: policy.id === rejectedRenewalId ? null : renewalLink(policy, quoteLinks, now, !!recovery),
  }));
  // Keep history intact. DOM order in the ready view also sets keyboard and reading order.
  const ready = rows
    .filter(({ link }) => link !== null)
    .sort(({ policy: a }, { policy: b }) => {
      const byExpiry = Date.parse(a.validTo) - Date.parse(b.validTo);
      if (byExpiry !== 0) return byExpiry;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
  // A missing legacy result says nothing about fixture availability.
  const hasVerification = policies.some((policy) => policy.verification !== undefined);
  const policyItems = (items: typeof rows, view: 'history' | 'ready') =>
    items.map(({ policy, link, mismatch, unavailable }) => {
      const window =
        policy.status === 'ACTIVE'
          ? validityWindowOf(policy.validFrom, policy.validTo, now)
          : policy.status;
      const badge =
        window === 'CANCELLED' ? { status: 'CANCELLED', label: 'لغوشده' } : WINDOW_BADGE[window];
      const reason =
        window === 'EXPIRED' && policy.renewalOpensAt ? 'EXPIRED' : policy.renewalUnavailableReason;
      const blockers =
        showRenewalDetails && reason === 'OVERLAP' ? renewalBlockers(policy, policies) : [];
      const newSaleHref =
        quoteLinks && canCompareAfterExpiry(policy, now)
          ? freshInsuranceComparisonHref(quoteLinks.context, quoteLinks.assetId, {
              expiredPolicyId: policy.id,
            })
          : undefined;
      const simulationLink =
        link ??
        (newSaleHref ? (
          <a
            className="self-start text-sm font-medium underline underline-offset-4"
            aria-label={`مقایسهٔ آزمایشی برای خرید بیمهٔ شخص ثالث جدید پس از انقضای بیمه‌نامهٔ ${policy.policyNumber}`}
            href={newSaleHref}
          >
            مقایسهٔ آزمایشی برای خرید بیمهٔ شخص ثالث جدید
          </a>
        ) : null);
      const historyAnchor = view === 'history' ? policy.historyAnchor : undefined;
      const incidents = historyAnchor && followUps.get(historyAnchor);
      const claimHref = historyAnchor && claimPolicyLinks?.get(historyAnchor);
      const verification = policy.verification ? comparisonMessage(policy.verification) : undefined;
      const refresh = policyRefresh(policy, verificationAssetId);
      const handoff =
        historyAnchor && historyLinks?.has(policy.id)
          ? beneficiaryHandoff(issuance, policy, verificationAssetId, window === 'EXPIRED')
          : null;
      const item = (
        <VerificationRow
          token={refresh?.token}
          id={historyAnchor}
          tabIndex={historyAnchor ? -1 : undefined}
          data-policy-number={policy.policyNumber}
          data-mismatch={hasVerification ? mismatch : undefined}
          data-unavailable={hasVerification ? unavailable : undefined}
          data-renewal-ready={quoteLinks ? link !== null : undefined}
          data-window={window}
          className="flex scroll-mt-24 flex-col gap-3 rounded-lg border border-border p-4 target:ring-2 target:ring-accent focus:ring-2 focus:ring-accent"
        >
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm text-content-muted">وضعیت بر اساس سوابق</span>
            <StatusBadge status={badge.status} label={badge.label} />
            <span className="font-medium text-content">{policy.insurerName}</span>
            <Identifier>{policy.policyNumber}</Identifier>
          </div>
          <dl className="grid gap-3 sm:grid-cols-2">
            <Pair term="پوشش">{policyCoverageLabel(policy.coverage)}</Pair>
            {view === 'ready' ? (
              <>
                <Pair term="زمان باقی‌مانده از پوشش">
                  <strong>{coverageDuration(Date.parse(policy.validTo) - now.getTime())}</strong>
                </Pair>
                <Pair term="دورهٔ بیمه‌نامه">
                  <PolicyPeriod policy={policy} />
                </Pair>
              </>
            ) : (
              <Pair term="دورهٔ بیمه‌نامه">
                {formatJalaliDateLong(policy.validFrom)} تا {formatJalaliDateLong(policy.validTo)}
                {window === 'CURRENT' ? (
                  <span className="block text-content-muted">
                    {daysWording(policy.daysUntilExpiry)}
                  </span>
                ) : null}
              </Pair>
            )}
            {window === 'CURRENT' && policy.coverage === 'THIRD_PARTY'
              ? continuity.get(Date.parse(policy.validTo))
              : null}
            <Pair term="استعلام زنده از بیمه‌گر">تأیید نشده است</Pair>
            {incidents && (
              <Pair term="پرونده‌های خسارت">
                <ul dir="rtl" className="flex flex-col gap-2">
                  {incidents}
                </ul>
              </Pair>
            )}
            {verification ? (
              <Pair term="مقایسهٔ شبیه‌سازی‌شده">
                {refresh ? (
                  <FixtureStatus
                    refresh={refresh}
                    initial={verification}
                    allowRetry={!policy.issuance}
                  />
                ) : (
                  verification
                )}
              </Pair>
            ) : null}
            {refresh && policy.issuance ? (
              <Pair term="مدرک صدور بیمه‌نامه">
                <IssuanceStatus
                  initial={policy.issuance}
                  refresh={refresh}
                  beneficiaryHref={
                    historyAnchor && issuance ? historyLinks?.get(policy.id) : undefined
                  }
                >
                  {handoff}
                </IssuanceStatus>
              </Pair>
            ) : null}
            {handoff && (!policy.issuance || policy.issuance === 'UNAVAILABLE') ? (
              <Pair term="پیگیری رسید">{handoff}</Pair>
            ) : null}
            {showRenewalDetails && reason ? (
              <Pair term="علت در دسترس نبودن مقایسهٔ آزمایشی تمدید">{RENEWAL_REASON[reason]}</Pair>
            ) : null}
            {blockers.length > 0 ? (
              <Pair term="بیمه‌نامه‌های مانع تمدید">
                <ul dir="rtl" aria-label="بیمه‌نامه‌های مانع تمدید" className="flex flex-col gap-2">
                  {blockers.map(({ policy: blocker }) => (
                    <li key={blocker.id} className="flex flex-col gap-1">
                      <PolicyReference href={historyLinks?.get(blocker.id)}>
                        شمارهٔ <Identifier>{blocker.policyNumber}</Identifier>
                      </PolicyReference>
                      <PolicyPeriod policy={blocker} />
                      <CompareBlocker sourceId={policy.id} blockerId={blocker.id} />
                    </li>
                  ))}
                </ul>
              </Pair>
            ) : null}
            {showRenewalDetails && policy.renewalOpensAt && window !== 'EXPIRED' ? (
              <Pair term="آغاز بازهٔ بررسی تمدید">
                <PolicyTime instant={policy.renewalOpensAt} />
              </Pair>
            ) : null}
            {policy.premiumMinor !== null ? (
              <Pair term="حق بیمه">{formatMoney(policy.premiumMinor)}</Pair>
            ) : null}
            {policy.insuredValueMinor !== null ? (
              <Pair term="سرمایهٔ بیمه">{formatMoney(policy.insuredValueMinor)}</Pair>
            ) : null}
          </dl>
          {claimHref && (
            // Read the current membership on a fresh request, even during hydration.
            <a
              href={claimHref}

              className="self-start text-sm font-medium underline underline-offset-4"
              aria-label={`ثبت خسارت برای بیمه‌نامهٔ ${policy.policyNumber}`}
            >
              ثبت خسارت برای بیمه‌نامه
            </a>
          )}
          {simulationLink}
          {recovery && policy.renewalRecoveryKey && <PolicyReceiptSlot />}
        </VerificationRow>
      );
      return {
        refresh,
        issuance: refresh ? policy.issuance : undefined,
        receipt: view === 'history' && recovery && policy.renewalRecoveryKey && (
          <HistoryReceipt
            key={policy.renewalRecoveryKey}
            recoveryKey={policy.renewalRecoveryKey}
            review={{ ...recovery, renewalPolicyId: policy.id }}
            allowPending={!canPreviewRenewal(policy, now) && canRecoverRenewal(policy, now)}
            renewalComparisonHref={
              link && quoteLinks && quoteLinks.assetId === recovery.assetId
                ? freshInsuranceComparisonHref(quoteLinks.context, quoteLinks.assetId, policy.id)
                : undefined
            }
            policyNumber={policy.policyNumber}
            refresh={receiptRefresh(policy, verificationAssetId)}
            source={renewalSource(policy)}
            renewalHref={policyRecordHref(quoteLinks, policy.historyAnchor)}
            samples={samples}
          />
        ),
        id: policy.id,
        number: policy.policyNumber,
        historyAnchor,
        blockers: blockers.map(({ policy: row, start, end }) => ({ id: row.id, start, end })),
        mismatch,
        unavailable,
        insurer: policy.insurerName,
        coverage: policy.coverage,
        status: badge.label,
        verification,
        validFrom: policy.validFrom,
        validTo: policy.validTo,
        period: (
          <CoveragePeriod start={Date.parse(policy.validFrom)} end={Date.parse(policy.validTo)} />
        ),
        premium: policy.premiumMinor,
        insuredValue: policy.insuredValueMinor,
        simulationLink,
        item,
      };
    });
  return (
    <VerificationList
      context={context}
      history={policyItems(rows, 'history')}
      renewals={
        quoteLinks
          ? {
              ready: policyItems(ready, 'ready').map(({ id, number, validTo, item }) => ({
                id,
                number,
                validTo,
                item,
              })),
              upcoming: upcomingRenewals(policies, now, continuity),
            }
          : null
      }
      hasVerification={hasVerification}
    />
  );
}

function InspectionList({
  inspections,
  now,
}: {
  inspections: readonly InspectionSummary[];
  now: Date;
}) {
  if (inspections.length === 0) {
    return (
      <EmptyState
        title="معاینهٔ فنی‌ای ثبت نشده"
        description="گواهی معاینهٔ فنی را ثبت کنید تا اعتبار آن زیر نظر باشد."
      />
    );
  }
  return (
    <ul className="flex flex-col gap-4" data-testid="inspection-list">
      {inspections.map((inspection) => {
        const window = validityWindowOf(inspection.inspectedAt, inspection.validTo, now);
        const wear = WINDOW_BADGE[window];
        return (
          <li
            key={inspection.id}
            data-certificate-no={inspection.certificateNo}
            data-window={window}
            className="flex flex-col gap-3 rounded-lg border border-border p-4"
          >
            <div className="flex flex-wrap items-center gap-2">
              <StatusBadge
                status={ownValue(RESULT_BADGE, inspection.result) ?? inspection.result}
                label={inspectionResultLabel(inspection.result)}
              />
              <StatusBadge status={wear.status} label={wear.label} />
              <Identifier>{inspection.certificateNo}</Identifier>
            </div>
            <dl className="grid gap-3 sm:grid-cols-2">
              <Pair term="تاریخ معاینه">{formatJalaliDateLong(inspection.inspectedAt)}</Pair>
              <Pair term="معاینهٔ بعدی تا">
                {formatJalaliDateLong(inspection.validTo)}
                {window === 'CURRENT' ? (
                  <span className="block text-content-muted">
                    {daysWording(inspection.daysUntilExpiry)}
                  </span>
                ) : null}
              </Pair>
              {inspection.centerName ? (
                <Pair term="مرکز معاینه">{inspection.centerName}</Pair>
              ) : null}
              {inspection.notes ? (
                <Pair term="یادداشت">
                  <IsolatedText>{inspection.notes}</IsolatedText>
                </Pair>
              ) : null}
            </dl>
          </li>
        );
      })}
    </ul>
  );
}

const samples = { sampleA: 'بیمه‌گر نمونهٔ الف', sampleB: 'بیمه‌گر نمونهٔ ب' } as const;

function sampleDifference(first: string, second: string): string {
  const delta = BigInt(first) - BigInt(second);
  if (delta === 0n) return 'هر دو نمونه برابرند.';
  const amount = formatMoney(delta < 0n ? -delta : delta);
  return `نمونهٔ الف ${amount} ${delta < 0n ? 'کمتر' : 'بیشتر'} از نمونهٔ ب است.`;
}

function OfferDifferences({ offers }: { offers: InsuranceComparison['offers'] }): ReactNode {
  const { sampleA, sampleB } = offers;
  if (sampleA.status !== 'AVAILABLE' || sampleB.status !== 'AVAILABLE') return null;

  return (
    <div dir="rtl" className="flex flex-col gap-3">
      <h3 className="font-medium text-content">تفاوت پیشنهادهای نمونه در همین دورهٔ پوشش</h3>
      <dl className="grid gap-3 sm:grid-cols-2">
        <Pair term="حق بیمه">{sampleDifference(sampleA.premiumMinor, sampleB.premiumMinor)}</Pair>
        <Pair term="فرانشیز">
          {sampleDifference(sampleA.deductibleMinor, sampleB.deductibleMinor)}
        </Pair>
      </dl>
    </div>
  );
}

function CoverageTime({ instant }: { instant: number }): ReactNode {
  const date = new Date(instant);
  // Minute-only labels can make a short intersection look like two touching periods.
  const seconds = date.getUTCSeconds();
  const milliseconds = date.getUTCMilliseconds();
  const suffix = seconds || milliseconds ? `:${String(seconds).padStart(2, '0')}` : '';
  const fraction = milliseconds ? `٫${String(milliseconds).padStart(3, '0')}` : '';
  return (
    <time dir="ltr" dateTime={date.toISOString()}>
      {formatJalaliDateTime(date)}
      {toPersianDigits(suffix + fraction)}
    </time>
  );
}

function CoveragePeriod({
  start,
  end,
  showDuration = false,
}: {
  start: number;
  end: number;
  showDuration?: boolean;
}): ReactNode {
  const duration = end - start;
  return (
    <>
      <span>
        از <CoverageTime instant={start} /> تا پیش از <CoverageTime instant={end} /> به وقت تهران
      </span>
      {showDuration && duration % MS_PER_MINUTE === 0 && (
        <strong className="block">{coverageDuration(duration)}</strong>
      )}
    </>
  );
}

function ComparisonOverlap({
  period,
  renewalId,
  historyLinks,
  policies,
  quoteLinks,
  now,
}: Pick<AssetRecordsProps, 'policies' | 'quoteLinks' | 'now'> & {
  period: InsuranceComparison['window'];
  renewalId: string | undefined;
  historyLinks: ReadonlyMap<string, string> | undefined;
}): ReactNode {
  // Visible asset history can span ownership changes. A date match is not a
  // service decision about renewal eligibility (see renewalBlockers).
  const start = Date.parse(period.validFrom);
  const end = Date.parse(period.validTo);
  const matches =
    policies?.kind === 'OK'
      ? activeOverlaps(policies.data, period.coverage, start, end).filter(
          (policy) => policy.id !== renewalId,
        )
      : [];
  // Only a new sale has an independent overlap flag from the quote service.
  if (renewalId !== undefined && matches.length === 0) return null;

  return (
    <Alert tone="warning">
      {renewalId !== undefined ? (
        <p>
          دورهٔ پیشنهادی تمدید با دورهٔ بیمه‌نامه‌های فعال دیگری برای همین پوشش در سوابق این دارایی
          هم‌پوشانی دارد. این مقایسه فقط تاریخ‌های ثبت‌شده را نشان می‌دهد.
        </p>
      ) : (
        <p>
          دورهٔ پیشنهادی با دورهٔ بیمهٔ فعال شخص ثالث این دارایی هم‌پوشانی دارد. پیش از انتخاب
          پیشنهاد، تاریخ‌های پوشش را بررسی کنید.
        </p>
      )}
      {matches.length > 0 && (
        <div dir="rtl" className="mt-2">
          <p className="font-medium">بیمه‌نامه‌های دارای هم‌پوشانی زمانی در سوابق قابل مشاهده</p>
          <ul className="mt-2 flex flex-col gap-3">
            {matches.map((policy) => {
              const from = Date.parse(policy.validFrom);
              const to = Date.parse(policy.validTo);
              const overlapStart = Math.max(start, from);
              const overlapEnd = Math.min(end, to);
              return (
                <li key={policy.id} className="flex flex-col gap-1">
                  <PolicyReference href={historyLinks?.get(policy.id)}>
                    <IsolatedText>{policy.insurerName}</IsolatedText>، شمارهٔ{' '}
                    <Identifier>{policy.policyNumber}</Identifier>
                  </PolicyReference>
                  <dl dir="rtl" className="grid gap-2 sm:grid-cols-2">
                    <Pair term="دورهٔ بیمه‌نامه">
                      <CoveragePeriod start={from} end={to} />
                    </Pair>
                    <Pair term="بازهٔ هم‌پوشانی">
                      <CoveragePeriod start={overlapStart} end={overlapEnd} showDuration />
                    </Pair>
                  </dl>
                  {renewalId === undefined && renewalLink(policy, quoteLinks, now)}
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </Alert>
  );
}

function recordedPremiumDifference(proposed: string, recorded: string): string {
  const delta = BigInt(proposed) - BigInt(recorded);
  if (delta === 0n) return 'برابر است';
  return `${formatMoney(delta < 0n ? -delta : delta)} ${delta < 0n ? 'کمتر' : 'بیشتر'}`;
}

function InsuranceQuotes({
  data,
  baseline,
}: {
  data: InsuranceQuoteView;
  baseline: ReturnType<typeof expiredPolicyBaseline>;
}) {
  const premium = baseline?.premium;
  const interval = baseline?.interval;
  return (
    <div dir="rtl" className="flex flex-col gap-3">
      {interval && (
        <dl>
          <Pair term="فاصلهٔ پایان ثبت‌شدهٔ بیمه‌نامهٔ انتخابی تا شروع پیشنهادی بیمهٔ جدید">
            <CoveragePeriod {...interval} showDuration />
            <span className="block text-content-muted">
              این فاصله فقط بر اساس تاریخ‌هاست و وضعیت واقعی پوشش را نشان نمی‌دهد.
            </span>
          </Pair>
        </dl>
      )}
      {premium ? (
        <p className="text-sm text-content">
          حق بیمهٔ ثبت‌شده برای بیمه‌نامهٔ منقضی‌شدهٔ{' '}
          <Identifier>{premium.policyNumber}</Identifier> {formatMoney(premium.premiumMinor)} است.
        </p>
      ) : null}
      <ul className="grid gap-3 sm:grid-cols-2">
        {(['sampleA', 'sampleB'] as const).map((id) => {
          const offer = data.offers[id];
          return (
            <li key={id} className="flex flex-col gap-3 rounded-lg border border-border p-4">
              <h3 className="font-medium text-content">{samples[id]}</h3>
              {offer.status === 'AVAILABLE' &&
                data.saleCapabilities?.[id] === 'COMPARISON_ONLY' && (
                  <p className="text-sm text-content-muted">
                    فقط برای مقایسه. امکان شبیه‌سازی برای این پیشنهاد وجود ندارد.
                  </p>
                )}
              {offer.status === 'AVAILABLE' ? (
                <dl className="grid gap-3">
                  <Pair term="حق بیمه">{formatMoney(offer.premiumMinor)}</Pair>
                  {premium ? (
                    <Pair term="تفاوت با حق بیمهٔ ثبت‌شده">
                      {recordedPremiumDifference(offer.premiumMinor, premium.premiumMinor)}
                    </Pair>
                  ) : null}
                  <Pair term="فرانشیز">{formatMoney(offer.deductibleMinor)}</Pair>
                </dl>
              ) : (
                <p className="text-sm text-content-muted">پیشنهاد در دسترس نیست.</p>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

const CLAIM_STAGES: Record<ClaimFollowUp['status'], [string, string]> = {
  SUBMITTED: ['ثبت شده', 'در انتظار آغاز بررسی توسط مسئول مجاز.'],
  UNDER_REVIEW: ['در حال بررسی', 'نتیجهٔ تصمیم مسئول مجاز را پیگیری کنید.'],
  APPROVED: ['تأیید ثبت شده', 'ثبت تسویه را از مسئول مجاز پیگیری کنید.'],
  REJECTED: ['رد ثبت شده', 'پرونده بسته شده است.'],
  SETTLED: ['تسویه ثبت شده', 'پرونده بسته شده است.'],
};

function ClaimEvidenceRetry({ href }: { href: string }): ReactNode {
  return (
    <a className="font-medium underline underline-offset-4" href={href}>
      تلاش دوباره برای بررسی مدارک پرونده
    </a>
  );
}

function ClaimEvidence({ claim }: { claim: ClaimFollowUp }): ReactNode {
  const { evidence, evidenceHref } = claim;
  if (!evidence) {
    return (
      evidenceHref && (
        <a
          className="self-start text-sm font-medium underline underline-offset-4"
          href={evidenceHref}
        >
          بررسی مدارک پرونده
        </a>
      )
    );
  }
  if (evidence.kind === 'FORBIDDEN') {
    return <Alert tone="info">اجازهٔ مشاهدهٔ مدارک پرونده را ندارید.</Alert>;
  }
  if (evidence.kind !== 'OK') {
    return (
      <Alert tone="warning">
        وضعیت مدارک نامشخص است.{' '}
        {evidenceHref && canRetryClaimRead(evidence) && <ClaimEvidenceRetry href={evidenceHref} />}
      </Alert>
    );
  }
  const { coveragePeriod, attached, removed, attachments, reviewUnavailable } = evidence.data;
  return (
    <>
      <p>
        دورهٔ اعتبار بیمه‌نامه در زمان حادثه: از{' '}
        <CoverageTime instant={Date.parse(coveragePeriod.validFrom)} /> تا{' '}
        <CoverageTime instant={Date.parse(coveragePeriod.validTo)} /> به وقت تهران
      </p>
      {attached + removed === 0 ? (
        <Alert tone="warning">
          در سازمان فعلی مدرکی برای این پرونده دیده نمی‌شود. مدارک لازم را از مسئول پرونده بپرسید.
        </Alert>
      ) : (
        <p>پیوست‌های ثبت‌شده: {fa(attached)}. کامل بودن مدارک مشخص نیست.</p>
      )}
      {removed > 0 && (
        <Alert tone="warning">
          {fa(removed)} مدرک حذف شده است. امکان ارائهٔ جایگزین را با مسئول پرونده بررسی کنید.
        </Alert>
      )}
      {reviewUnavailable && (
        <Alert tone="warning">
          تطبیق پیوست‌ها با مدارک این دارایی ممکن نشد. پیش از بررسی یا تصمیم، پرونده را بازخوانی
          کنید.
        </Alert>
      )}
      {attachments && attachments.length > 0 && (
        <div className="flex flex-col gap-1">
          <p>زمان پیوست‌ها به وقت تهران است. محتوای مدارک را در سامانهٔ اسناد بررسی کنید.</p>
          <ol aria-label="زمان ثبت و حذف مدارک" className="flex flex-col gap-1">
            {attachments.map(({ attachedAt, documentRemovedAt, document }, index) => (
              <li key={index} className="break-words">
                مدرک {fa(index + 1)} ·{' '}
                {document && (
                  <>
                    <strong>
                      <IsolatedText>{document.title}</IsolatedText>
                    </strong>{' '}
                    ({documentKindLabel(document.kind)}) ·{' '}
                  </>
                )}
                ثبت در <CoverageTime instant={Date.parse(attachedAt)} />
                {documentRemovedAt && (
                  <>
                    {' '}
                    · حذف در <CoverageTime instant={Date.parse(documentRemovedAt)} />
                  </>
                )}
              </li>
            ))}
          </ol>
        </div>
      )}
      {removed > 0 && claim.reviewForm && (
        <p>
          {claim.reviewForm.status === 'UNDER_REVIEW'
            ? 'به‌دلیل حذف مدرک، تأیید خسارت ممکن نیست. برای رد خسارت، دلیل را بنویسید.'
            : 'با وجود مدرک حذف‌شده، آغاز بررسی غیرفعال است.'}
        </p>
      )}
      {reviewUnavailable && evidenceHref && <ClaimEvidenceRetry href={evidenceHref} />}
      {removed > 0 && claim.reviewForm && (
        <ClaimEvidenceRetry href={claim.reviewForm.refreshHref} />
      )}
      {!claim.reviewForm && !reviewUnavailable && (
        <p>
          {claim.canStartReview
            ? 'با نقش فعلی می‌توانید بررسی پرونده را آغاز کنید.'
            : CLAIM_STAGES[claim.status][1]}
        </p>
      )}
    </>
  );
}

type OpenClaimStatus = Exclude<ClaimFollowUp['status'], 'REJECTED' | 'SETTLED'>;

function ClaimStages({ claims }: { claims: readonly ClaimFollowUp[] }): ReactNode {
  const stages: Record<OpenClaimStatus, { label: string; links: ReactNode[] }> = {
    SUBMITTED: { label: CLAIM_STAGES.SUBMITTED[0], links: [] },
    UNDER_REVIEW: { label: CLAIM_STAGES.UNDER_REVIEW[0], links: [] },
    APPROVED: { label: 'تأیید شده، در انتظار ثبت تسویه', links: [] },
  };
  let closed = 0;
  claims.forEach(({ status, anchor }, index) => {
    if (status === 'REJECTED' || status === 'SETTLED') {
      closed += 1;
      return;
    }

    // Keep the dossier's numbering and leave its scoped focus query intact.
    const stage = stages[status];
    stage.links.push(
      <a
        key={anchor}
        href={`#${anchor}`}
        className="inline-flex min-h-11 min-w-11 items-center font-medium underline underline-offset-4"
      >
        خسارت {fa(index + 1)}
        <span className="sr-only">، {stage.label}</span>
      </a>,
    );
  });

  const Summary = closed === claims.length ? 'section' : 'nav';
  return (
    <Summary
      dir="rtl"
      aria-label="پرونده‌های خسارت به تفکیک مرحله"
      className="rounded-lg border border-border p-4"
    >
      <dl className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        {Object.values(stages).map(({ label, links }) => (
          <Pair key={label} term={label}>
            {fa(links.length)} پرونده
            {links.length > 0 && <div className="flex flex-wrap gap-x-3">{links}</div>}
          </Pair>
        ))}
        <Pair term="بسته (رد یا تسویه)">{fa(closed)} پرونده</Pair>
      </dl>
    </Summary>
  );
}

function ClaimList({
  claims,
  attachment,
  corrections,
}: {
  claims: InsuranceClaimRead;
  attachment: AssetRecordsProps['claimAttachment'];
  corrections: Corrections;
}): ReactNode {
  if (claims.kind === 'NOT_FOUND') return <Alert tone="info">سوابق خسارت در دسترس نیست.</Alert>;
  if (claims.kind !== 'OK') {
    return (
      <>
        <Failure result={claims} what="پرونده‌های خسارت" />
        {claims.kind === 'UNAVAILABLE' && claims.retryHref && (
          <a className="font-medium underline underline-offset-4" href={claims.retryHref}>
            تلاش دوباره برای دریافت پرونده‌های خسارت
          </a>
        )}
      </>
    );
  }
  if (claims.data.length === 0) {
    return (
      <EmptyState
        title="پروندهٔ خسارتی ثبت نشده"
        description="هنوز سابقهٔ خسارتی برای این دارایی وجود ندارد."
      />
    );
  }
  return (
    <>
      <ClaimStages claims={claims.data} />
      <ClaimRows claims={claims.data} attachment={attachment} corrections={corrections} />
    </>
  );
}

function ClaimRows({
  claims,
  attachment,
  corrections,
}: {
  claims: readonly ClaimFollowUp[];
  attachment: AssetRecordsProps['claimAttachment'];
  corrections: Corrections;
}): ReactNode {
  return (
    <ul dir="rtl" className="flex flex-col gap-3">
      {claims.map((claim, index) => (
        <li
          key={claim.anchor}
          id={claim.anchor}
          tabIndex={-1}
          aria-labelledby={`${claim.anchor}-title`}
          className="flex scroll-mt-24 flex-col gap-3 rounded-lg border border-border p-4 target:ring-2 target:ring-accent focus:ring-2 focus:ring-accent"
        >
          <h3 id={`${claim.anchor}-title`} className="font-medium">
            خسارت {fa(index + 1)} · {CLAIM_STAGES[claim.status][0]}
          </h3>
          <p>
            زمان حادثه: <Identifier>{formatJalaliDateTime(claim.incidentAt)}</Identifier> به وقت
            تهران
          </p>
          {claim.policy ? (
            <>
              <a
                className="self-start text-sm font-medium underline underline-offset-4"
                href={claim.policy.href}
              >
                بیمه‌نامهٔ زمان حادثه <Identifier>{claim.policy.number}</Identifier>
              </a>
              <ClaimEvidence claim={claim} />
              {corrections.get(claim.anchor)?.link}
              {claim.evidence?.kind === 'OK' && claim.reviewForm?.status === claim.status && (
                <fieldset
                  disabled={claim.status === 'SUBMITTED' && claim.evidence.data.removed > 0}
                  className="min-w-0"
                >
                  <ClaimReviewForm key={claim.reviewForm.version} form={claim.reviewForm} />
                </fieldset>
              )}
              {claim.evidence?.kind === 'OK' &&
                attachment?.anchor === claim.anchor &&
                attachment.form}
            </>
          ) : (
            <Alert tone="warning">
              تطبیق بیمه‌نامهٔ ثبت‌شده با زمان حادثه ممکن نیست. سوابق را با مسئول پرونده بررسی کنید.
            </Alert>
          )}
        </li>
      ))}
    </ul>
  );
}

export function AssetRecords({
  issuance,
  policies,
  claims: claimRead,
  claimForm,
  claimPolicyLinks,
  claimAttachment,
  policyRetryHref,
  claimRetryHref,
  quotes,
  renewal,
  quoteLinks,
  inspections,
  now,
  policyForm,
  inspectionForm,
}: AssetRecordsProps) {
  const {
    links: followUps,
    claims,
    corrections,
  } = claimFollowUps(
    policies?.kind === 'OK' ? policies.data : [],
    claimRead,
    claimForm,
    claimPolicyLinks,
  );
  // Coverage may have changed between the policy list and the comparison request.
  const rejectedRenewalId =
    quotes?.kind === 'UNAVAILABLE' && quotes.status === 422 ? renewal?.id : undefined;
  const showComparison = quotes
    ? quotes.kind !== 'FORBIDDEN' && quotes.kind !== 'NOT_FOUND' && quotes.kind !== 'RECEIPT_ONLY'
    : renewal === null && !!quoteLinks;
  const history =
    policies?.kind === 'OK' && hasUniquePolicyReferences(policies.data) ? policies.data : undefined;
  const originalPolicy = renewal ? history?.find((policy) => policy.id === renewal.id) : undefined;
  // Losing the unique source during a refresh must not restore the original
  // signed choices when the review component remounts.
  const signedPreview = quotes?.review?.preview;
  const matchesSource =
    !renewal?.renewalRecoveryKey ||
    !signedPreview ||
    (!!originalPolicy &&
      renewal.renewalRecoveryKey === originalPolicy.renewalRecoveryKey &&
      renewal.renewalRecoveryKey === quotes?.review?.recoveryKey &&
      canPreviewRenewal(originalPolicy, now) &&
      matchesRenewalPreview(renewal, signedPreview.current) &&
      matchesRenewalPreview(originalPolicy, signedPreview.current));
  const validComparison =
    renewal !== null &&
    matchesSource &&
    originalPolicy?.renewalUnavailableReason !== 'OVERLAP' &&
    quotes?.kind === 'OK' &&
    insuranceComparisonSchemaFor(() => now, renewal).safeParse(quotes.data).success;
  const newSale =
    validComparison && renewal === undefined
      ? {
          window: quotes.data.window,
          offers: quotes.data.offers,
          saleCapabilities: quotes.data.saleCapabilities,
        }
      : undefined;
  const review =
    quoteLinks &&
    quotes?.review?.assetId === quoteLinks.assetId &&
    quotes.review.renewalPolicyId === (renewal?.id ?? null)
      ? quotes.review
      : undefined;
  const recoveryOnly =
    renewal !== null &&
    (quotes?.kind === 'UNAVAILABLE' || quotes?.kind === 'MALFORMED') &&
    review?.recoveryKey &&
    Object.keys(review.tokens).length === 0;
  const historyRecovery =
    renewal === undefined && review?.recoveryKey && (validComparison || recoveryOnly)
      ? { assetId: review.assetId, csrfToken: review.csrfToken }
      : undefined;
  const showRenewalDetails = !!quoteLinks && quotes?.kind !== 'FORBIDDEN';
  const reviewMatches = !quotes?.review || !!review;
  const canCompareHistory = !!quoteLinks && quotes?.kind !== 'RECEIPT_ONLY' && reviewMatches;
  const verificationDossier =
    quoteLinks && reviewMatches && quotes?.kind !== 'FORBIDDEN' && quotes?.kind !== 'NOT_FOUND'
      ? { assetId: quoteLinks.assetId, context: quoteLinks.context }
      : undefined;
  const verificationAssetId = canCompareHistory ? verificationDossier?.assetId : undefined;
  // A blocked policy can still have visible history even when no quote can be issued.
  const historyLinks =
    showRenewalDetails && reviewMatches && history && (renewal === undefined || originalPolicy)
      ? policyHistoryLinks(history, quoteLinks)
      : undefined;
  const recoveryPolicy =
    review?.recoveryKey &&
    originalPolicy?.renewalRecoveryKey === review.recoveryKey &&
    canRecoverRenewal(originalPolicy, now)
      ? originalPolicy
      : undefined;
  const receiptPolicy =
    quotes?.kind === 'RECEIPT_ONLY' && recoveryPolicy && !canPreviewRenewal(recoveryPolicy, now)
      ? recoveryPolicy
      : undefined;
  const retryableComparison = validComparison
    ? !!review && Object.values(quotes.data.offers).some((offer) => offer.status === 'UNAVAILABLE')
    : quotes?.kind === 'UNAVAILABLE' &&
      (quotes.status >= 500 || RETRYABLE_QUOTE_ERRORS.has(quotes.status));
  // Use the same policy and expiry checks for retries and receipt recovery.
  const unsignedSale = historyRecovery && review && Object.keys(review.tokens).length === 0;
  const comparisonHref =
    canCompareHistory &&
    (retryableComparison || ((historyRecovery || recoveryPolicy) && validComparison))
      ? comparisonRetryHref(quoteLinks, policies, renewal, now)
      : undefined;
  const retryHref = retryableComparison ? comparisonHref : undefined;
  // Only the unique, eligible history row may anchor a complete renewal read.
  const renewalWindow =
    validComparison &&
    comparisonHref &&
    renewal &&
    recoveryPolicy &&
    review?.preview &&
    renewal.renewalRecoveryKey === review.recoveryKey
      ? quotes.data.window
      : undefined;
  // The reviewed or recovered window may differ from the comparison. Exclude
  // the renewal source by ID before dropping IDs and financial details.
  const overlapCandidates =
    (historyRecovery || (renewal && review && validComparison)) &&
    quoteLinks &&
    policies?.kind === 'OK'
      ? policies.data
          .filter((policy) => policy.status === 'ACTIVE' && policy.id !== renewal?.id)
          .map(
            ({ id, coverage, validFrom, validTo, insurerName, policyNumber, historyAnchor }) => ({
              coverage,
              start: Date.parse(validFrom),
              end: Date.parse(validTo),
              insurerName,
              policyNumber,
              href: renewal ? undefined : policyRecordHref(quoteLinks, historyAnchor),
              renewalReviewHref: renewal ? historyLinks?.get(id) : undefined,
            }),
          )
      : undefined;
  const baseline =
    policies &&
    renewal === undefined &&
    quoteLinks?.requireSelection &&
    quoteLinks.expiredPolicyId &&
    validComparison &&
    canCompareHistory &&
    (quotes.data.offers.sampleA.status === 'AVAILABLE' ||
      quotes.data.offers.sampleB.status === 'AVAILABLE')
      ? expiredPolicyBaseline(
          policies,
          quoteLinks.expiredPolicyId,
          now,
          quotes.data.window.validFrom,
        )
      : undefined;
  return (
    <VerificationProvider dossier={verificationDossier}>
      {policies ? (
        <Section
          headingId="policies"
          title="بیمه‌نامه‌ها"
          description="اعتبار هر بیمه‌نامه بر پایهٔ وضعیت ثبت‌شده و ساعت سرور هنگام نمایش صفحه سنجیده می‌شود."
        >
          {policies.kind === 'OK' && quoteLinks && historyRecovery && review?.recoveryKey && (
            <HistoryReceipt
              key={JSON.stringify([
                quoteLinks.context,
                historyRecovery.assetId,
                review.recoveryKey,
              ])}
              recoveryKey={review.recoveryKey}
              review={{ ...historyRecovery, renewalPolicyId: null }}
              allowPending
              newSale={newSale}
              saleComparisonHref={unsignedSale ? comparisonHref : undefined}
              overlapCandidates={overlapCandidates}
              samples={samples}
            />
          )}
          {policies.kind === 'OK' && issuance?.missingReceiptPolicy && (
            <Alert tone="info">
              بیمه‌نامهٔ انتخاب‌شده در سوابق قابل بررسی مالک فعلی پیدا نشد. سوابق رسید را دوباره
              بخوانید.
            </Alert>
          )}
          {policies.kind === 'OK' ? (
            <PolicyList
              context={quoteLinks?.context}
              key={
                quoteLinks
                  ? JSON.stringify([quoteLinks.context, quoteLinks.assetId])
                  : (policies.data[0]?.historyAnchor ?? policies.data[0]?.id)
              }
              policies={policies.data}
              historyLinks={historyLinks}
              followUps={followUps}
              claimPolicyLinks={claims?.kind === 'OK' ? claimPolicyLinks : undefined}
              now={now}
              quoteLinks={showComparison ? quoteLinks : undefined}
              verificationAssetId={verificationAssetId}
              issuance={
                renewal === undefined && !quoteLinks?.requireSelection ? issuance : undefined
              }
              showRenewalDetails={showRenewalDetails}
              recovery={historyRecovery}
              rejectedRenewalId={rejectedRenewalId}
            />
          ) : (
            <Failure result={policies} what="بیمه‌نامه‌های" />
          )}
          {policies.kind === 'UNAVAILABLE' && policyRetryHref && (
            <a className="font-medium underline underline-offset-4" href={policyRetryHref}>
              تلاش دوباره برای دریافت سوابق بیمه‌نامه‌ها
            </a>
          )}
          {policies.kind === 'UNAVAILABLE' && claimRetryHref && (
            <Alert tone="warning">
              بیمه‌نامه‌ها موقتاً در دسترس نیستند. وضعیت مدارک پروندهٔ انتخابی هنوز بررسی نشده است.{' '}
              <ClaimEvidenceRetry href={claimRetryHref} />
            </Alert>
          )}
          {policyForm}
        </Section>
      ) : null}

      {policies?.kind === 'OK' && policies.data.length > 0 && claims && (
        <Section
          headingId="insurance-claims"
          title="پیگیری پرونده‌های خسارت"
          description="زمان حادثه با دورهٔ بیمه‌نامهٔ ثبت‌شده سنجیده می‌شود. وضعیت پرونده در رستا به معنی پذیرش بیمه‌گر یا پرداخت واقعی نیست."
        >
          <ClaimList claims={claims} attachment={claimAttachment} corrections={corrections} />
          {claims.kind === 'OK' &&
            claimForm?.render(
              claimForm.requestedCorrection === undefined
                ? undefined
                : (corrections.get(claimForm.requestedCorrection ?? '')?.draft ?? null),
            )}
        </Section>
      )}

      {receiptPolicy && review?.recoveryKey && quoteLinks ? (
        <Section
          headingId="insurance-quotes"
          title="پیگیری شبیه‌سازی تمدید"
          description="این بیمه‌نامه اکنون شرایط تمدید را ندارد. فقط وضعیت درخواست قبلی بررسی می‌شود. هیچ پرداخت، صدور یا تمدید واقعی انجام نمی‌شود."
        >
          <p>
            بیمه‌نامهٔ <Identifier>{receiptPolicy.policyNumber}</Identifier>
          </p>
          <HistoryReceipt
            review={review}
            recoveryKey={review.recoveryKey}
            allowPending
            policyNumber={receiptPolicy.policyNumber}
            source={renewalSource(receiptPolicy)}
            renewalHref={policyRecordHref(quoteLinks, receiptPolicy.historyAnchor)}
            samples={samples}
            emptyMessage="برای پیگیری، این صفحه را در همان زبانه‌ای باز کنید که درخواست را فرستادید."
          />
        </Section>
      ) : policies && showComparison ? (
        <Section
          headingId="insurance-quotes"
          title={renewal === undefined ? 'مقایسهٔ آزمایشی بیمه' : 'مقایسهٔ آزمایشی تمدید'}
          description={
            baseline
              ? 'پیشنهادها نمونه و برای خرید بیمهٔ جدیدند. استعلام واقعی، صدور، تمدید و پرداخت انجام نمی‌شود.'
              : 'همهٔ نام‌ها و مبالغ نمونه‌اند. استعلام واقعی، صدور، تمدید و پرداخت انجام نمی‌شود.'
          }
        >
          {renewal && (
            <p>
              پایان ثبت‌شدهٔ بیمه‌نامهٔ <Identifier>{renewal.policyNumber}</Identifier> در{' '}
              <Identifier>{formatJalaliDateTime(renewal.validTo)}</Identifier> به وقت تهران
            </p>
          )}
          {validComparison ? (
            <>
              <dl dir="rtl" className="grid gap-3 sm:grid-cols-2">
                <Pair term="پوشش">{policyCoverageLabel(quotes.data.window.coverage)}</Pair>
                <Pair term="دورهٔ پوشش پیشنهادی نمونه">
                  <CoveragePeriod
                    start={Date.parse(quotes.data.window.validFrom)}
                    end={Date.parse(quotes.data.window.validTo)}
                  />
                </Pair>
              </dl>
              {(renewal ? canCompareHistory : quotes.data.coverageOverlap) ? (
                <ComparisonOverlap
                  period={quotes.data.window}
                  renewalId={renewal?.id}
                  historyLinks={renewal ? historyLinks : undefined}
                  policies={policies}
                  quoteLinks={quoteLinks}
                  now={now}
                />
              ) : null}
              {renewal && Date.parse(renewal.validTo) < Date.parse(quotes.data.window.validFrom) ? (
                <Alert tone="info">
                  فاصلهٔ پایان بیمه‌نامه تا شروع دورهٔ نمونه در{' '}
                  <Identifier>{formatJalaliDateTime(quotes.data.window.validFrom)}</Identifier> در
                  این مقایسه پوشش داده نمی‌شود.
                </Alert>
              ) : null}
              <InsuranceQuotes data={quotes.data} baseline={baseline} />
              <OfferDifferences offers={quotes.data.offers} />
              {!review && (
                <ReadOnlyOfferCeilings
                  key={JSON.stringify([
                    quoteLinks?.context,
                    quoteLinks?.assetId,
                    renewal?.id,
                    quotes.data.window,
                  ])}
                  offers={quotes.data.offers}
                  samples={samples}
                />
              )}
            </>
          ) : rejectedRenewalId ? (
            <Alert tone="info">
              مقایسهٔ تمدید فقط برای بیمهٔ شخص ثالث معتبر در بازهٔ هشدار انقضا و بدون هم‌پوشانی با
              بیمه‌نامهٔ دیگر امکان‌پذیر است.
            </Alert>
          ) : (
            <Alert tone="info">
              مقایسهٔ بیمه در دسترس نیست.
              {retryHref && (
                <a className="mt-2 block font-medium underline underline-offset-4" href={retryHref}>
                  تلاش دوباره برای مقایسهٔ بیمه
                </a>
              )}
            </Alert>
          )}
          {quoteLinks && review && (validComparison || recoveryOnly) ? (
            <InsuranceReview
              key={JSON.stringify([
                quoteLinks.context,
                quoteLinks.assetId,
                review.renewalPolicyId,
                quoteLinks.requireSelection,
                quoteLinks.expiredPolicyId,
                review.tokens,
              ])}
              requireSelection={quoteLinks.requireSelection ?? false}
              canRecoverWithoutQuotes={!!recoveryPolicy}
              canRefreshSale={!!(newSale && comparisonHref)}
              renewalWindow={renewalWindow}
              comparisonRetryHref={validComparison ? retryHref : undefined}
              newSale={newSale}
              reopenedSale={
                quoteLinks.requireSelection && validComparison && renewal === undefined
                  ? {
                      context: quoteLinks.context,
                      expiredPolicyId: quoteLinks.expiredPolicyId,
                      quote: quotes.data,
                    }
                  : undefined
              }
              overlapCandidates={overlapCandidates}
              refresh={receiptRefresh(originalPolicy, verificationAssetId)}
              source={renewal ? renewalSource(renewal) : undefined}
              renewalHref={policyRecordHref(quoteLinks, renewal?.historyAnchor)}
              renewalComparisonHref={recoveryPolicy ? comparisonHref : undefined}
              review={review}
              samples={samples}
            />
          ) : null}
          {renewal !== undefined && quoteLinks ? (
            <a
              className="text-sm underline underline-offset-4"
              href={freshInsuranceComparisonHref(quoteLinks.context, quoteLinks.assetId, null)}
            >
              بازگشت به مقایسهٔ عمومی بیمه
            </a>
          ) : null}
        </Section>
      ) : null}

      <Section
        headingId="inspections"
        title="معاینهٔ فنی"
        description="اعتبار هر گواهی بر پایهٔ ساعت سرور هنگام نمایش صفحه سنجیده می‌شود."
      >
        {inspections.kind === 'OK' ? (
          <InspectionList inspections={inspections.data} now={now} />
        ) : (
          <Failure result={inspections} what="معاینه‌های فنی" />
        )}
        {inspectionForm}
      </Section>
    </VerificationProvider>
  );
}
