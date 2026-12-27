import { actionKey } from './server-action-discovery';

type InsuranceActions = typeof import('@/app/assets/[id]/insurance-actions');
type RewardsActions = typeof import('@/app/rewards/actions');
type RuleActions = typeof import('@/app/rewards/rules/actions');
type ReconciliationActions = typeof import('@/app/wallet/reconciliation/actions');

export const INSURANCE_ACTIONS = 'apps/web/src/app/assets/[id]/insurance-actions.ts';
export const REQUEUE_STATUS = actionKey(
  'apps/web/src/app/wallet/reconciliation/actions.ts',
  'refreshRequeueStatus',
);

// These actions refuse a missing session but have no previous-state parameter.
// Keep their call sites type-checked and keyed by the exact runtime export.
export const DIRECT_REFUSALS = new Map<string, (form: FormData) => unknown[]>([
  [
    actionKey(INSURANCE_ACTIONS, 'submitRenewalRecovery'),
    (form): Parameters<InsuranceActions['submitRenewalRecovery']> => ['AST_1', 'POL_1', form],
  ],
  [
    actionKey(INSURANCE_ACTIONS, 'submitNewSaleRecovery'),
    (form): Parameters<InsuranceActions['submitNewSaleRecovery']> => [
      'AST_1',
      'recovery-key',
      form,
    ],
  ],
  [
    actionKey(INSURANCE_ACTIONS, 'refreshInsuranceComparison'),
    (form): Parameters<InsuranceActions['refreshInsuranceComparison']> => [
      'AST_1',
      null,
      'recovery-key',
      form,
    ],
  ],
  [
    actionKey('apps/web/src/app/rewards/actions.ts', 'submitHistoryPurchaseLookup'),
    (form): Parameters<RewardsActions['submitHistoryPurchaseLookup']> => [form],
  ],
  [
    actionKey('apps/web/src/app/rewards/rules/actions.ts', 'submitOrderRuleEditReview'),
    (form): Parameters<RuleActions['submitOrderRuleEditReview']> => [form, null],
  ],
  [
    // The edit uses a signed review token for replay (rewards/rules/page.spec.tsx).
    actionKey('apps/web/src/app/rewards/rules/actions.ts', 'submitOrderRuleEdit'),
    (form): Parameters<RuleActions['submitOrderRuleEdit']> => [form, 'review-token'],
  ],
]);

export function directFormArgs(key: string, form: FormData): unknown[] | undefined {
  if (key === REQUEUE_STATUS) {
    return [form] satisfies Parameters<ReconciliationActions['refreshRequeueStatus']>;
  }
  return DIRECT_REFUSALS.get(key)?.(form);
}
