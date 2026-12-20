'use client';

import {
  createContext,
  useCallback,
  useContext,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from 'react';
import { CSRF_FIELD } from '@/lib/form-fields';
import { toPersianDigits } from '@/lib/format';
import type { InsurancePolicySummary } from '@/server/asset-records';
import { Button } from '@/ui';
import { AssetRecordsPolicyLookup } from './AssetRecordsPolicyLookup';
import {
  submitPolicyVerification,
  submitPolicyVerifications,
  type VerificationState,
} from './insurance-actions';
import { MAX_VERIFICATION_SELECTIONS } from './insurance-form-fields';

type Refresh = NonNullable<InsurancePolicySummary['verificationRefresh']>;
type State = VerificationState | { kind: 'PENDING' };
type Lookup = ComponentProps<typeof AssetRecordsPolicyLookup>;
type Row = Lookup['history'][number] & { refresh: Refresh | undefined };

const Verification = createContext<{
  states: ReadonlyMap<string, State>;
  check: (targets: readonly Refresh[]) => Promise<void>;
} | null>(null);

// The history and renewal views render separate copies of the same card.
// Index by the signed view token so a late reply cannot update another selection.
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
  const [states, setStates] = useState<ReadonlyMap<string, State>>(new Map());
  const pending = useRef(new Set<string>());
  async function check(targets: readonly Refresh[]): Promise<void> {
    const first = targets[0];
    if (!first || targets.some(({ token }) => pending.current.has(token))) return;
    for (const { token } of targets) pending.current.add(token);
    const update = (stateFor: (id: string) => State): void =>
      setStates((previous) => {
        const next = new Map(previous);
        for (const { token, policyId } of targets) next.set(token, stateFor(policyId));
        return next;
      });
    update(() => ({ kind: 'PENDING' }));
    try {
      const form = new FormData();
      form.set(CSRF_FIELD, first.csrfToken);
      if (targets.length === 1) {
        const state = await submitPolicyVerification(
          first.assetId,
          first.policyId,
          first.token,
          form,
        );
        update(() => state);
        return;
      }
      const result = await submitPolicyVerifications(
        first.assetId,
        targets.map(({ policyId, token }) => ({ policyId, token })),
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
      for (const { token } of targets) pending.current.delete(token);
    }
  }

  const rows = history.map((row) => {
    const state = row.refresh && states.get(row.refresh.token);
    return state && state.kind === 'CHECKED'
      ? {
          ...row,
          mismatch: state.result === 'MISMATCH',
          unavailable: state.result === 'UNAVAILABLE',
          verification: state.message,
        }
      : row;
  });
  const eligible = new Map<string, Refresh>();
  for (const row of rows) {
    if (row.unavailable && row.refresh) eligible.set(row.id, row.refresh);
  }
  const renderVerification: Lookup['renderVerification'] = (visible) => {
    const targets = visible.flatMap(({ id }) => eligible.get(id) ?? []);
    if (targets.length < 2) return null;
    if (targets.length > MAX_VERIFICATION_SELECTIONS)
      return (
        <p dir="rtl" className="text-sm text-content-muted">
          برای بررسی گروهی، تعداد نمونه‌های خارج از دسترس را با جست‌وجو به{' '}
          {toPersianDigits(String(MAX_VERIFICATION_SELECTIONS))} یا کمتر برسانید.
        </p>
      );
    return (
      <div dir="rtl">
        <Button
          type="button"
          tone="secondary"
          disabled={targets.some(({ token }) => states.get(token)?.kind === 'PENDING')}
          onClick={() => void check(targets)}
        >
          بررسی گروهی نمونه‌های خارج از دسترس ({toPersianDigits(String(targets.length))})
        </Button>
      </div>
    );
  };
  return (
    <Verification.Provider value={{ states, check }}>
      <AssetRecordsPolicyLookup
        {...props}
        history={rows}
        hasAnchor={hasAnchor}
        renderVerification={renderVerification}
      />
    </Verification.Provider>
  );
}

export function VerificationRow({
  token,
  ...props
}: ComponentProps<'li'> & { token: string | undefined }): ReactNode {
  const context = useContext(Verification);
  const state = token && context?.states.get(token);
  if (!state || state.kind !== 'CHECKED') return <li {...props} />;
  return (
    <li
      {...props}
      data-mismatch={state.result === 'MISMATCH'}
      data-unavailable={state.result === 'UNAVAILABLE'}
    />
  );
}

export function FixtureStatus({
  refresh,
  initial,
}: {
  refresh: Refresh;
  initial: string;
}): ReactNode {
  const context = useContext(Verification);
  const state = context?.states.get(refresh.token);
  const pending = state?.kind === 'PENDING';
  const resolved = state?.kind === 'CHECKED' && state.result !== 'UNAVAILABLE';
  return (
    <span dir="rtl" className="flex flex-wrap items-center gap-2">
      <span role="status">
        {!state
          ? initial
          : pending
            ? 'در حال بررسی نمونه…'
            : state.kind === 'CHECKED'
              ? state.message
              : 'بررسی دوبارهٔ نمونه ممکن نشد. صفحه را تازه کنید.'}
      </span>
      {context && !resolved && (
        <Button
          type="button"
          tone="secondary"
          disabled={pending}
          onClick={() => void context.check([refresh])}
        >
          بررسی دوبارهٔ نمونه
        </Button>
      )}
    </span>
  );
}
