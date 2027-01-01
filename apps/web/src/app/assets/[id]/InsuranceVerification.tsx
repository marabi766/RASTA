'use client';

import {
  createContext,
  useCallback,
  useContext,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from 'react';
import { CSRF_FIELD } from '@/lib/form-fields';
import { formatJalaliDateLong, toPersianDigits } from '@/lib/format';
import { policyCoverageLabel } from '@/lib/labels';
import { contextHref } from '@/lib/page-context';
import type {
  InsurancePolicySummary,
  InsuranceReviewForm,
  PolicyComparisonResult,
  PolicyIssuanceStatus,
} from '@/server/asset-records';
import { Button, Identifier, IsolatedText } from '@/ui';
import { AssetRecordsPolicyLookup } from './AssetRecordsPolicyLookup';
import {
  submitPolicyVerification,
  submitPolicyVerifications,
  submitReceiptPolicyRecovery,
  type ReceiptPolicyMatch,
  type ReceiptVerificationState,
  type VerificationState,
} from './insurance-actions';
import { MAX_VERIFICATION_SELECTIONS } from './insurance-form-fields';

type Refresh = NonNullable<InsurancePolicySummary['verificationRefresh']>;
type Dossier = { assetId: string; context: string };
export type ReceiptRefresh = Refresh & {
  evidence?: {
    issuance: PolicyIssuanceStatus;
    comparisonResult: PolicyComparisonResult;
    comparison: string;
  };
};
export type ReceiptScope = Pick<InsuranceReviewForm, 'assetId' | 'csrfToken' | 'renewalPolicyId'>;
type State = VerificationState | { kind: 'PENDING'; previous: VerificationState | undefined };
type CheckMode = 'full' | 'comparison';
type CheckRequest = { scope: Refresh; mode: CheckMode };
type PolicyState = {
  scope: Refresh;
  fixture: State;
  issuance: State | undefined;
  // Keep the original token as the mounted view's key, including for batch selection.
  checkToken: string;
  recovery?: 'PENDING' | 'READY' | 'FAILED';
};
type PolicyStates = ReadonlyMap<string, PolicyState>;
type Lookup = ComponentProps<typeof AssetRecordsPolicyLookup>;
type Row = Lookup['history'][number] & {
  refresh: Refresh | undefined;
  issuance: PolicyIssuanceStatus | undefined;
};
type Choice = { row: Row | ReceiptPolicyMatch; refresh: Refresh; pending: boolean };
const fa = (count: number): string => toPersianDigits(String(count));

function samePolicy(left: Refresh, right: Refresh): boolean {
  return (
    left.assetId === right.assetId &&
    left.policyId === right.policyId &&
    left.csrfToken === right.csrfToken &&
    left.receiptSnapshot === right.receiptSnapshot
  );
}

function sameScope(left: Refresh, right: Refresh): boolean {
  return left.token === right.token && samePolicy(left, right);
}

function policyState(states: PolicyStates | undefined, scope: Refresh): PolicyState | undefined {
  const state = states?.get(scope.token);
  return state && sameScope(state.scope, scope) ? state : undefined;
}

// A check would also update the matching row in the other receipt. Keep both
// controls idle until the requesting view has its own replacement token.
function recoveringMatch(states: PolicyStates | undefined, scope: Refresh): boolean {
  if (!states || !scope.receiptSnapshot) return false;
  for (const state of states.values()) {
    if (state.recovery === 'PENDING' && samePolicy(state.scope, scope)) return true;
  }
  return false;
}

// Keep filters and selections stable during a read, without displaying the old verdicts.
function lastCheck(state: State | undefined): VerificationState | undefined {
  return state?.kind === 'PENDING' ? state.previous : state;
}

function nextPolicyState(
  scope: Refresh,
  previous: PolicyState | undefined,
  mode: CheckMode,
  result: VerificationState | undefined,
): PolicyState {
  // A comparison can report revocation or loss of access. It cannot confer issuance
  // or discard independent evidence just because the fixture is unreachable.
  const updatesIssuance =
    mode === 'full' ||
    result?.kind === 'REFUSED' ||
    (result?.kind === 'CHECKED' && result.issuance === 'REVOKED');
  return {
    scope,
    checkToken: previous?.checkToken ?? scope.token,
    fixture: result ?? { kind: 'PENDING', previous: lastCheck(previous?.fixture) },
    issuance: updatesIssuance
      ? (result ?? { kind: 'PENDING', previous: lastCheck(previous?.issuance) })
      : previous?.issuance,
  };
}

function fixtureResult(state: State | undefined): PolicyComparisonResult | undefined {
  const check = lastCheck(state);
  if (!check) return undefined;
  return check.kind === 'CHECKED' ? check.result : 'UNAVAILABLE';
}

function issuanceResult(
  initial: PolicyIssuanceStatus,
  state: State | undefined,
): PolicyIssuanceStatus {
  const check = lastCheck(state);
  if (!check) return initial;
  // A later refusal, missing verdict or failed read invalidates an earlier confirmation.
  return check.kind === 'CHECKED' && check.issuance ? check.issuance : 'UNAVAILABLE';
}

function fixtureMessage(state: State): string {
  switch (state.kind) {
    case 'PENDING':
      return 'در حال بررسی نمونه…';
    case 'CHECKED':
      return state.message;
    case 'REFUSED':
      return 'بررسی دوبارهٔ نمونه ممکن نشد. صفحه را تازه کنید.';
    case 'UNAVAILABLE':
      return 'بررسی دوبارهٔ نمونه ممکن نشد. دوباره تلاش کنید.';
  }
}

const Verification = createContext<{
  dossier: Dossier | undefined;
  states: PolicyStates;
  registerReceipt: (scope: Refresh) => () => void;
  recover: (scope: Refresh, renewalPolicyId: string | null, receiptToken: string) => Promise<void>;
  check: (targets: readonly Refresh[], mode?: CheckMode) => Promise<void>;
} | null>(null);

export function useVerificationDossier(): Dossier | undefined {
  return useContext(Verification)?.dossier;
}

function choiceLabel(row: Choice['row'], pending: boolean, includesIssuance: boolean): ReactNode {
  if ('policyNumber' in row) {
    return (
      <>
        <Identifier>{row.policyNumber}</Identifier> — <IsolatedText>{row.insurerName}</IsolatedText>
        {pending && ' (در حال بررسی مدرک صدور…)'}
      </>
    );
  }
  return (
    <>
      <Identifier>{row.number}</Identifier> — <IsolatedText>{row.insurer}</IsolatedText> —{' '}
      {policyCoverageLabel(row.coverage)} تا {formatJalaliDateLong(row.validTo)}
      {includesIssuance && (row.issuance ? ' — مدرک صدور در دسترس نیست' : ' — نمونه در دسترس نیست')}
      {pending &&
        (includesIssuance && row.issuance
          ? ' (در حال بررسی صدور و نمونه…)'
          : ' (در حال بررسی نمونه…)')}
    </>
  );
}

function VerificationBatch({
  choices,
  check,
  mode = 'full',
}: {
  choices: readonly Choice[];
  check: (targets: readonly Refresh[], mode?: CheckMode) => Promise<void>;
  mode?: CheckMode;
}): ReactNode {
  const pickerId = useId();
  const comparison = mode === 'comparison';
  // Once picked explicitly, never expand a retry to all rows as the list shrinks.
  const [picked, setPicked] = useState<readonly string[] | null>(null);
  const manual = comparison || picked !== null || choices.length > MAX_VERIFICATION_SELECTIONS;
  const selected = manual
    ? choices.filter(({ refresh }) => picked?.includes(refresh.token))
    : choices;
  // Forget hidden, replaced and resolved tokens. Keep pending selections for partial retries.
  const tokens = selected.map(({ refresh }) => refresh.token);
  if (picked && picked.length !== tokens.length) setPicked(tokens);
  if (choices.length < (manual ? 1 : 2)) return null;
  const hasIssuance = choices.some(({ row }) => row.issuance);
  // Legacy-only lists already have a fixture action. Retain any outstanding picks
  // from a mixed comparison even after all rows with issuance have resolved.
  if (comparison && !hasIssuance && !selected.length) return null;

  const available = choices.filter(({ pending }) => !pending);
  const targets = selected.filter(({ pending }) => !pending);
  const receipt = choices.some(({ row }) => 'policyNumber' in row);
  const busy = (receipt || comparison) && selected.length > 0 && !targets.length;
  const includesIssuance = !comparison && hasIssuance;
  const checksIssuance =
    includesIssuance && (!manual || !targets.length || targets.some(({ row }) => row.issuance));
  const submit = (
    <Button
      type="button"
      tone="secondary"
      aria-busy={busy || undefined}
      disabled={!targets.length || (!manual && targets.length !== choices.length)}
      onClick={() =>
        void check(
          targets.map(({ refresh }) => refresh),
          mode,
        )
      }
    >
      {comparison
        ? 'تکرار مقایسه با نمونهٔ شبیه‌سازی‌شده'
        : receipt
          ? 'بررسی گروهی مدرک صدور'
          : checksIssuance
            ? 'بررسی گروهی مدرک صدور و نمونهٔ شبیه‌سازی‌شده'
            : 'بررسی گروهی نمونه‌های خارج از دسترس'}{' '}
      ({fa(busy ? selected.length : targets.length)}){busy && ' — در حال بررسی…'}
    </Button>
  );
  const hint = receipt
    ? 'فقط بیمه‌نامه‌هایی که مدرک صدورشان در دسترس نیست دوباره بررسی می‌شوند.'
    : 'با تغییر فیلتر، فقط انتخاب‌های قابل مشاهده باقی می‌مانند.';
  if (!manual)
    return (
      <div dir="rtl">
        {receipt && <p className="mb-2 text-sm text-content-muted">{hint}</p>}
        {submit}
      </div>
    );
  const first = available.slice(0, MAX_VERIFICATION_SELECTIONS);
  return (
    <fieldset dir="rtl" className="flex min-w-0 flex-col gap-3 rounded-lg border border-border p-4">
      <legend className="font-medium">
        {comparison
          ? 'انتخاب بیمه‌نامه برای تکرار مقایسه با نمونه'
          : receipt
            ? 'انتخاب بیمه‌نامه برای بررسی مدرک صدور'
            : includesIssuance
              ? 'انتخاب بیمه‌نامه برای بررسی مدرک صدور و مقایسهٔ شبیه‌سازی‌شده'
              : 'انتخاب بیمه‌نامه برای مقایسهٔ شبیه‌سازی‌شده'}
      </legend>
      <p className="text-sm text-content-muted">
        {comparison &&
          'فقط بیمه‌نامه‌هایی که اطلاعات نمونهٔ آن‌ها در دسترس نبود دوباره مقایسه می‌شوند. این مقایسه صدور بیمه‌نامه یا اعتبار فعلی پوشش را تأیید نمی‌کند. '}
        در هر نوبت تا {fa(MAX_VERIFICATION_SELECTIONS)} بیمه‌نامه را بررسی کنید. {hint}
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          tone="secondary"
          disabled={!first.length}
          onClick={() => setPicked(first.map(({ refresh }) => refresh.token))}
        >
          {comparison && available.length <= MAX_VERIFICATION_SELECTIONS ? (
            'انتخاب همهٔ موارد آمادهٔ مقایسه'
          ) : (
            <>انتخاب {fa(first.length)} مورد اولِ آمادهٔ بررسی</>
          )}
        </Button>
        <Button
          type="button"
          tone="secondary"
          disabled={!tokens.length}
          onClick={() => setPicked([])}
        >
          پاک کردن انتخاب‌ها
        </Button>
      </div>
      <div className="max-h-64 overflow-y-auto">
        {choices.map(({ row, refresh: { token, policyId }, pending }, index) => {
          const checked = tokens.includes(token);
          const inputId = `${pickerId}-${index}`;
          return (
            <label
              key={policyId}
              htmlFor={inputId}
              className="flex min-h-11 items-center gap-2 p-1 text-sm"
            >
              <input
                id={inputId}
                aria-labelledby={`${inputId}-label`}
                type="checkbox"
                checked={checked}
                disabled={pending || (!checked && tokens.length >= MAX_VERIFICATION_SELECTIONS)}
                onChange={() =>
                  setPicked(
                    checked ? tokens.filter((value) => value !== token) : [...tokens, token],
                  )
                }
              />
              <span id={`${inputId}-label`} className="min-w-0 break-words">
                {fa(index + 1)}. {choiceLabel(row, pending, includesIssuance)}
              </span>
            </label>
          );
        })}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <span aria-live="polite" className="text-sm">
          {fa(tokens.length)} از {fa(MAX_VERIFICATION_SELECTIONS)} مورد انتخاب شده است
        </span>
        {submit}
      </div>
    </fieldset>
  );
}

// A full check takes precedence over an outstanding comparison, even if the
// comparison finishes last.
export function VerificationProvider({
  children,
  dossier,
}: {
  children: ReactNode;
  dossier?: Dossier | undefined;
}): ReactNode {
  const inheritedDossier = useVerificationDossier();
  const [states, setStates] = useState<PolicyStates>(new Map());
  const pending = useRef(new Map<string, CheckRequest>());
  const receiptViews = useRef(new Set<Refresh>());
  const registerReceipt = useCallback((scope: Refresh): (() => void) => {
    const views = receiptViews.current;
    const checks = pending.current;
    views.add(scope);
    return () => {
      views.delete(scope);
      // Re-running a lookup retires this view, even if its response is replayed.
      // Other recipients of the same request still receive their own result.
      checks.delete(scope.token);
      setStates((previous) => {
        if (!policyState(previous, scope)) return previous;
        const next = new Map(previous);
        next.delete(scope.token);
        return next;
      });
    };
  }, []);

  async function recover(
    scope: Refresh,
    renewalPolicyId: string | null,
    receiptToken: string,
  ): Promise<void> {
    const current = policyState(states, scope);
    if (
      !scope.receiptSnapshot ||
      !receiptViews.current.has(scope) ||
      current?.issuance?.kind !== 'UNAVAILABLE' ||
      current.recovery === 'READY' ||
      Array.from(pending.current.values()).some((request) => samePolicy(request.scope, scope))
    )
      return;
    const request: CheckRequest = { scope, mode: 'full' };
    pending.current.set(scope.token, request);
    const update = (state: PolicyState): void =>
      setStates((previous) => new Map(previous).set(scope.token, state));
    update({ ...nextPolicyState(scope, current, 'full', undefined), recovery: 'PENDING' });
    const form = new FormData();
    form.set(CSRF_FIELD, scope.csrfToken);
    let result: ReceiptVerificationState;
    try {
      result = await submitReceiptPolicyRecovery(
        scope.assetId,
        renewalPolicyId,
        receiptToken,
        { policyId: scope.policyId, receiptSnapshot: scope.receiptSnapshot },
        form,
      );
    } catch {
      result = { kind: 'UNAVAILABLE' };
    }
    // A replacement lookup retires this request, even for the same policy.
    if (pending.current.get(scope.token) !== request) return;
    pending.current.delete(scope.token);
    if (result.kind === 'REFUSED') {
      update(nextPolicyState(scope, current, 'full', result));
    } else if (
      result.kind === 'READY' &&
      samePolicy(scope, result.refresh) &&
      result.refresh.token &&
      result.refresh.token !== scope.token &&
      result.refresh.token !== current.checkToken
    ) {
      update({ ...current, checkToken: result.refresh.token, recovery: 'READY' });
    } else {
      update({ ...current, recovery: 'FAILED' });
    }
  }

  async function check(targets: readonly Refresh[], mode: CheckMode = 'full'): Promise<void> {
    const first = targets[0];
    if (!first || targets.length > MAX_VERIFICATION_SELECTIONS) return;
    // Capture only current matches. A later receipt lookup has its own new
    // evidence and token. Only the user's original targets go to the server.
    const recipients = new Set(targets);
    for (const view of receiptViews.current) {
      if (view.receiptSnapshot && targets.some((scope) => samePolicy(view, scope)))
        recipients.add(view);
    }
    const requests = Array.from(recipients, (scope) => ({ scope, mode }));
    if (
      requests.some(({ scope }) => {
        const active = pending.current.get(scope.token);
        return (
          active &&
          sameScope(active.scope, scope) &&
          (active.mode === 'full' || mode === 'comparison')
        );
      })
    )
      return;
    for (const request of requests) pending.current.set(request.scope.token, request);
    const activeRequests = (): CheckRequest[] =>
      requests.filter((request) => pending.current.get(request.scope.token) === request);
    const update = (resultFor?: (id: string) => VerificationState): void => {
      const active = activeRequests();
      if (!active.length) return;
      setStates((previous) => {
        const next = new Map(previous);
        for (const { scope } of active) {
          const current = policyState(previous, scope);
          next.set(scope.token, nextPolicyState(scope, current, mode, resultFor?.(scope.policyId)));
        }
        return next;
      });
    };
    update();
    const checkToken = (scope: Refresh): string =>
      policyState(states, scope)?.checkToken ?? scope.token;
    try {
      const form = new FormData();
      form.set(CSRF_FIELD, first.csrfToken);
      if (targets.length === 1) {
        const state = await submitPolicyVerification(
          first.assetId,
          first.policyId,
          checkToken(first),
          form,
        );
        update(() => state);
        return;
      }
      const result = await submitPolicyVerifications(
        first.assetId,
        targets.map((scope) => ({ policyId: scope.policyId, token: checkToken(scope) })),
        form,
      );
      if (result.kind !== 'RESULTS') {
        update(() => result);
        return;
      }
      const checks = new Map(result.checks.map(({ policyId, state }) => [policyId, state]));
      update((id) => checks.get(id) ?? { kind: 'UNAVAILABLE' });
    } catch {
      update(() => ({ kind: 'UNAVAILABLE' }));
    } finally {
      for (const { scope } of activeRequests()) pending.current.delete(scope.token);
    }
  }

  return (
    <Verification.Provider
      value={{ states, check, recover, registerReceipt, dossier: dossier ?? inheritedDossier }}
    >
      {children}
    </Verification.Provider>
  );
}

export function VerificationList({
  history,
  ...props
}: Omit<Lookup, 'history' | 'renderVerification' | 'hasAnchor'> & {
  history: readonly Row[];
}): ReactNode {
  // Only a new server history should replay policyFocus and clear local filters.
  const hasAnchor = useCallback(
    (anchor: string) => history.some((row) => row.historyAnchor === anchor),
    [history],
  );
  const context = useContext(Verification);
  if (!context) return null;
  const { states, check } = context;
  const rows = history.map((row) => {
    const state = row.refresh && policyState(states, row.refresh)?.fixture;
    if (!state) return row;
    const result = fixtureResult(state);
    return {
      ...row,
      mismatch: result ? result === 'MISMATCH' : row.mismatch,
      unavailable: result ? result === 'UNAVAILABLE' : row.unavailable,
      verification: fixtureMessage(state),
    };
  });
  const eligible = new Map<string, Choice>();
  const comparisons = new Map<string, Choice>();
  for (const row of rows) {
    if (!row.refresh) continue;
    const state = policyState(states, row.refresh);
    if (state?.fixture.kind === 'REFUSED') continue;
    const choice = { row, refresh: row.refresh, pending: state?.fixture.kind === 'PENDING' };
    if (row.unavailable) comparisons.set(row.id, choice);
    const unresolved = row.issuance
      ? issuanceResult(row.issuance, state?.issuance) === 'UNAVAILABLE'
      : row.unavailable;
    if (unresolved) eligible.set(row.id, choice);
  }
  const renderVerification: Lookup['renderVerification'] = (visible) => (
    <>
      <VerificationBatch
        choices={visible.flatMap(({ id }) => eligible.get(id) ?? [])}
        check={check}
      />
      <VerificationBatch
        choices={visible.flatMap(({ id }) => comparisons.get(id) ?? [])}
        check={check}
        mode="comparison"
      />
    </>
  );
  return (
    <AssetRecordsPolicyLookup
      {...props}
      history={rows}
      hasAnchor={hasAnchor}
      renderVerification={renderVerification}
    />
  );
}

export function VerificationRow({
  token,
  ...props
}: ComponentProps<'li'> & { token: string | undefined }): ReactNode {
  const context = useContext(Verification);
  const result = token && fixtureResult(context?.states.get(token)?.fixture);
  if (!result) return <li {...props} />;
  return (
    <li
      {...props}
      data-mismatch={result === 'MISMATCH'}
      data-unavailable={result === 'UNAVAILABLE'}
    />
  );
}

export const issuanceText: Record<PolicyIssuanceStatus, string> = {
  ISSUED: 'مدرک آفلاین، صدور این بیمه‌نامه را تأیید می‌کند.',
  REVOKED: 'طبق مدرک آفلاین، صدور این بیمه‌نامه لغو شده است.',
  UNAVAILABLE: 'مدرک معتبری برای بررسی صدور در دسترس نیست.',
};

function IssuanceEvidence({
  initial,
  state,
  recovery,
}: {
  initial: PolicyIssuanceStatus;
  state: State | undefined;
  recovery?: PolicyState['recovery'];
}): ReactNode {
  let status = issuanceText[issuanceResult(initial, state)];
  if (recovery === 'PENDING') status = 'در حال بازیابی امکان بررسی از روی رسید…';
  else if (recovery === 'READY')
    status = 'امکان بررسی بازیابی شد. برای دیدن نتیجه، صدور را دوباره بررسی کنید.';
  else if (state?.kind === 'PENDING') status = 'در حال بررسی مدرک صدور…';
  return (
    <>
      <span role="status" className="font-medium">
        {status}
      </span>
      <span className="text-content-muted">
        رسید شبیه‌سازی، مدرک صدور نیست. این بررسی پرداخت یا اعتبار فعلی پوشش را تأیید نمی‌کند.
      </span>
    </>
  );
}

function DossierReturn({ assetId }: { assetId: string }): ReactNode {
  const dossier = useVerificationDossier();
  if (!dossier?.context || dossier.assetId !== assetId) return null;
  // This mounts only after a refused client check. Even a second return must load a
  // fresh document, since a fragment-only navigation would keep the rejected scope.
  const previous = new URLSearchParams(window.location.search).get('policyRetry');
  const href = contextHref(dossier.context, `/assets/${encodeURIComponent(assetId)}#policies`, {
    policyRetry: previous === '1' ? '2' : '1',
  });
  return (
    <a className="font-medium underline underline-offset-4" href={href}>
      بازگشت به پروندهٔ بیمه‌نامه‌ها و بررسی دوبارهٔ دسترسی
    </a>
  );
}

export function IssuanceStatus({
  initial,
  refresh,
  label = 'بررسی دوبارهٔ صدور و نمونه',
  refusalMessage,
  beneficiaryHref,
  children,
}: {
  initial: PolicyIssuanceStatus;
  refresh: Refresh;
  label?: ReactNode;
  refusalMessage?: string;
  beneficiaryHref?: string | undefined;
  children?: ReactNode;
}): ReactNode {
  const context = useContext(Verification);
  const policy = policyState(context?.states, refresh);
  const state = policy?.issuance;
  const busy = state?.kind === 'PENDING' || recoveringMatch(context?.states, refresh);
  return (
    <div dir="rtl" className="flex flex-col items-start gap-2">
      <IssuanceEvidence initial={initial} state={state} recovery={policy?.recovery} />
      {/* A public recheck cannot renew a private beneficiary confirmation. */}
      {beneficiaryHref &&
        state?.kind !== 'PENDING' &&
        issuanceResult(initial, state) !== 'UNAVAILABLE' &&
        (children ? (
          state === undefined ? (
            children
          ) : (
            <Button type="button" tone="secondary" onClick={() => window.location.reload()}>
              بازخوانی پرونده برای بررسی امتیاز صدور
            </Button>
          )
        ) : (
          <a className="underline underline-offset-4" href={beneficiaryHref}>
            بررسی امتیاز صدور آفلاین برای من
          </a>
        ))}
      {state?.kind === 'REFUSED' && refusalMessage && <span role="alert">{refusalMessage}</span>}
      {state?.kind === 'REFUSED' && <DossierReturn assetId={refresh.assetId} />}
      {context && state?.kind !== 'REFUSED' && (
        <Button
          type="button"
          tone="secondary"
          disabled={busy}
          aria-busy={busy}
          onClick={() => void context.check([refresh])}
        >
          {label}
        </Button>
      )}
    </div>
  );
}

function matchesReceiptScope(review: ReceiptScope, refresh: Refresh): boolean {
  return Boolean(
    review.assetId &&
    review.csrfToken &&
    refresh.token &&
    refresh.policyId &&
    refresh.assetId === review.assetId &&
    refresh.csrfToken === review.csrfToken &&
    refresh.policyId !== review.renewalPolicyId,
  );
}

export function MatchedPolicyBatch({
  review,
  policies,
}: {
  review: ReceiptScope;
  policies: readonly ReceiptPolicyMatch[];
}): ReactNode {
  const context = useContext(Verification);
  if (!context) return null;
  const choices: Choice[] = [];
  for (const row of policies) {
    const refresh = row.verificationRefresh;
    if (!refresh || !matchesReceiptScope(review, refresh)) continue;
    const state = policyState(context.states, refresh)?.issuance;
    if (state?.kind === 'REFUSED' || issuanceResult(row.issuance, state) !== 'UNAVAILABLE')
      continue;
    choices.push({
      row,
      refresh,
      pending: state?.kind === 'PENDING' || recoveringMatch(context.states, refresh),
    });
  }
  return <VerificationBatch choices={choices} check={context.check} />;
}

export function MatchedPolicyVerification({
  review,
  policy,
  receiptToken,
}: {
  review: ReceiptScope;
  policy: ReceiptPolicyMatch;
  receiptToken: string;
}): ReactNode {
  const context = useContext(Verification);
  const refresh = policy.verificationRefresh;
  const registerReceipt = context?.registerReceipt;
  const eligible = refresh && matchesReceiptScope(review, refresh) ? refresh : undefined;
  useLayoutEffect(() => {
    if (eligible?.receiptSnapshot) return registerReceipt?.(eligible);
  }, [eligible, registerReceipt]);
  if (!refresh) return <p>{issuanceText[policy.issuance]}</p>;
  if (!eligible) return <p>{issuanceText.UNAVAILABLE}</p>;
  // Receipt date matching is independent of the fixture and of offline issuance.
  // Only an explicit comparison scope belongs here. Retire it on any new read.
  const current = policyState(context?.states, refresh);
  const state = current?.fixture;
  const comparison = !state
    ? policy.comparison
    : state.kind === 'CHECKED' && state.scope
      ? state.message
      : undefined;
  return (
    <>
      {comparison && (
        <div dir="rtl" className="flex flex-col gap-1">
          <p className="font-medium">مقایسهٔ این بیمه‌نامه با نمونه</p>
          <p role="status">{comparison}</p>
          <p className="text-content-muted">
            این مقایسه صدور بیمه‌نامه یا ارتباط آن با رسید را تأیید نمی‌کند.
          </p>
        </div>
      )}
      <IssuanceStatus
        initial={policy.issuance}
        refresh={refresh}
        refusalMessage="بررسی دوبارهٔ صدور ممکن نشد. صفحه را تازه کنید."
        label={
          <>
            بررسی دوبارهٔ صدور بیمه‌نامهٔ <Identifier>{policy.policyNumber}</Identifier>
          </>
        }
      />
      {context &&
        receiptToken &&
        refresh.receiptSnapshot &&
        policy.period.kind === 'EXACT' &&
        current?.issuance?.kind === 'UNAVAILABLE' &&
        current.recovery !== 'READY' && (
          <div className="flex flex-col items-start gap-2">
            {current.recovery === 'FAILED' && (
              <span role="alert">
                بازیابی ممکن نشد. دسترسی و سوابق بیمه‌نامه را دوباره بررسی کنید.
              </span>
            )}
            <Button
              type="button"
              tone="secondary"
              disabled={recoveringMatch(context.states, refresh)}
              onClick={() => void context.recover(refresh, review.renewalPolicyId, receiptToken)}
            >
              بازیابی امکان بررسی از رسید برای بیمه‌نامهٔ{' '}
              <Identifier>{policy.policyNumber}</Identifier>
            </Button>
          </div>
        )}
    </>
  );
}

const receiptIssuanceLabel = 'بررسی دوبارهٔ صدور و نمونهٔ بیمه‌نامهٔ فعلی';
const fixtureUnavailableMessage = 'اطلاعات نمونه در دسترس نیست.';

function ReceiptComparison({ children }: { children: ReactNode }): ReactNode {
  return (
    <>
      <p className="font-medium">مقایسهٔ بیمه‌نامهٔ فعلی با نمونه</p>
      {children}
      <p className="text-content-muted">
        این مقایسه پوشش فعلی را تغییر نمی‌دهد و به معنی تأیید صدور یا تمدید بیمه‌نامه نیست.
      </p>
    </>
  );
}

export function RenewalPolicyVerification({
  review,
  refresh,
}: {
  review: ReceiptScope;
  refresh: ReceiptRefresh | undefined;
}): ReactNode {
  if (
    !review.renewalPolicyId ||
    !review.assetId ||
    !review.csrfToken ||
    !refresh?.token ||
    refresh.assetId !== review.assetId ||
    refresh.policyId !== review.renewalPolicyId ||
    refresh.csrfToken !== review.csrfToken
  ) {
    return null;
  }
  const { evidence } = refresh;
  // A known issuance can be revoked even when the fixture still matches.
  if (evidence && evidence.issuance !== 'UNAVAILABLE') {
    return (
      <div
        dir="rtl"
        role="group"
        aria-label="مدرک صدور بیمه‌نامهٔ فعلی"
        className="flex flex-col gap-2"
      >
        <p className="font-medium">مدرک صدور بیمه‌نامهٔ فعلی</p>
        <IssuanceStatus
          initial={evidence.issuance}
          refresh={refresh}
          label={receiptIssuanceLabel}
        />
        <div className="flex flex-col gap-2 border-t border-border pt-2">
          <ReceiptComparison>
            <FixtureStatus refresh={refresh} initial={evidence.comparison} allowRetry={false} />
          </ReceiptComparison>
        </div>
      </div>
    );
  }
  return (
    <FixtureStatus
      refresh={refresh}
      initial={evidence?.comparison ?? fixtureUnavailableMessage}
      renewalReceipt={evidence ? 'issuance' : 'fixture'}
    />
  );
}

export function FixtureStatus({
  refresh,
  initial,
  allowRetry = true,
  renewalReceipt,
}: {
  allowRetry?: boolean;
  renewalReceipt?: 'fixture' | 'issuance';
  refresh: ReceiptRefresh;
  initial: string;
}): ReactNode {
  const context = useContext(Verification);
  const policy = policyState(context?.states, refresh);
  const state = policy?.fixture;
  const result = fixtureResult(state);
  const { evidence } = refresh;
  const issuance = issuanceResult(evidence?.issuance ?? 'UNAVAILABLE', policy?.issuance);
  const retryComparison =
    issuance !== 'UNAVAILABLE' && (result ?? evidence?.comparisonResult) === 'UNAVAILABLE';
  const checksIssuance = renewalReceipt === 'issuance';
  const separateComparison = evidence !== undefined;
  const resolved =
    (result === 'MATCH' || result === 'MISMATCH') &&
    (!checksIssuance || issuance !== 'UNAVAILABLE');
  const label = resolved ? 'بررسی دوبارهٔ وضعیت نمونه' : 'بررسی دوبارهٔ نمونه';
  const renewalLabel = checksIssuance
    ? receiptIssuanceLabel
    : resolved
      ? 'بررسی دوبارهٔ وضعیت نمونهٔ بیمه‌نامهٔ فعلی'
      : 'بررسی دوبارهٔ نمونهٔ بیمه‌نامهٔ فعلی';
  const button = (text: string, mode: CheckMode): ReactNode => {
    if (!context || state?.kind === 'REFUSED') return null;
    const busy = (mode === 'full' && checksIssuance ? policy?.issuance : state)?.kind === 'PENDING';
    return (
      <Button
        type="button"
        tone="secondary"
        disabled={busy}
        aria-busy={busy}
        onClick={() => void context.check([refresh], mode)}
      >
        {text}
      </Button>
    );
  };
  const action =
    allowRetry &&
    button(
      renewalReceipt ? renewalLabel : label,
      retryComparison && !separateComparison ? 'comparison' : 'full',
    );
  const comparison = (
    <span dir="rtl" className="flex flex-wrap items-center gap-2">
      <span role="status">{state ? fixtureMessage(state) : initial}</span>
      {allowRetry && state?.kind === 'REFUSED' && <DossierReturn assetId={refresh.assetId} />}
      {retryComparison &&
        separateComparison &&
        button('تلاش دوباره برای مقایسهٔ بیمه‌نامهٔ فعلی با نمونه', 'comparison')}
      {(!renewalReceipt || !resolved) && action}
    </span>
  );
  if (!renewalReceipt) return comparison;
  return (
    <div dir="rtl" className="flex flex-col items-start gap-2">
      <div role="group" aria-label="بررسی بیمه‌نامهٔ فعلی" className="flex flex-col gap-2">
        <ReceiptComparison>{comparison}</ReceiptComparison>
        {(checksIssuance || state) && (
          <div className="flex flex-col gap-2 border-t border-border pt-2">
            <p className="font-medium">مدرک صدور بیمه‌نامهٔ فعلی</p>
            <IssuanceEvidence initial="UNAVAILABLE" state={policy?.issuance} />
          </div>
        )}
      </div>
      {resolved && action}
    </div>
  );
}
