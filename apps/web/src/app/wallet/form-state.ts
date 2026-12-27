import type { RequestNotChecked } from '@/lib/request-not-checked';
import type { ProviderRefusal } from '@/lib/demo-mode';
import type { SessionRefusal } from '@/lib/session-refusal';
import type { UnconfirmedWriteState } from '@/lib/unconfirmed-write';
import type { TopUpFormField, TopUpFormValues } from '@/lib/wallet-fields';

/**
 * What the top-up form knows after an attempt.
 *
 * `actions.ts` is a `'use server'` file and may export only async functions,
 * so the form component needs this type without importing its runtime
 * (`drivers/[id]/form-state.ts` documents the same split).
 *
 * No success state to render: a successful top-up redirects rather than
 * returning one, back to `/wallet` — a fresh read of the balance
 * this form just changed, and a refresh that cannot resubmit it.
 */
export type TopUpFormState =
  | { readonly kind: 'IDLE' }
  | RequestNotChecked
  | {
      readonly kind: 'HELD';
      readonly paymentIntentId?: string;
      readonly releaseToken?: string;
      readonly submissionId: string;
      readonly values: TopUpFormValues;
    }
  | {
      readonly kind: 'INVALID';
      readonly submissionId: string;
      readonly values: TopUpFormValues;
      readonly fieldErrors: Partial<Record<TopUpFormField, string>>;
      readonly message: string | null;
    }
  | {
      readonly kind: 'REFUSED';
      readonly reason: SessionRefusal | 'CSRF' | 'SUBMISSION' | ProviderRefusal;
    }
  | { readonly kind: 'FORBIDDEN'; readonly correlationId: string }
  // The key is spent. Only a fresh wallet read can offer another submission.
  | { readonly kind: 'DECLINED'; readonly correlationId: string }
  | { readonly kind: 'FAILED'; readonly status: number; readonly correlationId: string }
  | (UnconfirmedWriteState & {
      readonly values?: TopUpFormValues;
      readonly paymentIntentId?: string;
    });

export const IDLE_TOP_UP_FORM: TopUpFormState = { kind: 'IDLE' };

export const CONFIRM_DUPLICATE_FIELD = 'confirmDuplicate';
export const CONFIRM_DUPLICATE_VALUE = 'yes';
