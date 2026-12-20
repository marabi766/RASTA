'use client';

import {
  createContext,
  useContext,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from 'react';
import { CSRF_FIELD } from '@/lib/form-fields';
import type { InsurancePolicySummary } from '@/server/asset-records';
import { Button } from '@/ui';
import { AssetRecordsPolicyLookup } from './AssetRecordsPolicyLookup';
import { submitPolicyVerification, type VerificationState } from './insurance-actions';

type Refresh = NonNullable<InsurancePolicySummary['verificationRefresh']>;
type State = VerificationState | { kind: 'PENDING' };
type Lookup = ComponentProps<typeof AssetRecordsPolicyLookup>;
type Row = Lookup['history'][number] & { token: string | undefined };

const Verification = createContext<{
  states: ReadonlyMap<string, State>;
  check: (refresh: Refresh) => Promise<void>;
} | null>(null);

// The history and renewal views render separate copies of the same card.
// Index by the signed view token so a late reply cannot update another selection.
export function VerificationList({
  history,
  ...props
}: Omit<Lookup, 'history'> & { history: readonly Row[] }): ReactNode {
  const [states, setStates] = useState<ReadonlyMap<string, State>>(new Map());
  const pending = useRef(new Set<string>());
  async function check({ assetId, policyId, csrfToken, token }: Refresh): Promise<void> {
    if (pending.current.has(token)) return;
    pending.current.add(token);
    const update = (state: State): void =>
      setStates((previous) => new Map(previous).set(token, state));
    update({ kind: 'PENDING' });
    try {
      const form = new FormData();
      form.set(CSRF_FIELD, csrfToken);
      update(await submitPolicyVerification(assetId, policyId, token, form));
    } catch {
      update({ kind: 'UNAVAILABLE' });
    } finally {
      pending.current.delete(token);
    }
  }

  const rows = history.map((row) => {
    const state = row.token && states.get(row.token);
    return state && state.kind === 'CHECKED'
      ? {
          ...row,
          mismatch: state.result === 'MISMATCH',
          unavailable: state.result === 'UNAVAILABLE',
          verification: state.message,
        }
      : row;
  });
  return (
    <Verification.Provider value={{ states, check }}>
      <AssetRecordsPolicyLookup {...props} history={rows} />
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
          onClick={() => void context.check(refresh)}
        >
          بررسی دوبارهٔ نمونه
        </Button>
      )}
    </span>
  );
}
