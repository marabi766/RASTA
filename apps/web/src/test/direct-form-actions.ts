import { createHash } from 'node:crypto';

import { BASELINE_FIELD, CSRF_FIELD } from '@/lib/form-fields';

import { SESSION_REFUSAL_MESSAGES, type SessionRefusal } from '@/lib/session-refusal';
import { actionKey } from './server-action-discovery';

import type * as InventoryActions from '@/app/inventory/inventory-actions';
import type * as ShipmentActions from '@/app/inventory/shipment-reservation-action';
import type * as ProposalActions from '@/server/rfq-policy-proposal-actions';

import type * as InsuranceActionsModule from '@/app/assets/[id]/insurance-actions';
import type * as RecordActionsModule from '@/app/assets/[id]/record-actions';
import type * as PlatformActions from '@/app/platform/actions';
import type * as CancelActionsModule from '@/app/procurement/discovery/[id]/cancel-actions';
import type * as EvaluationActionsModule from '@/app/procurement/discovery/[id]/evaluation-actions';
import type * as QuotationActionsModule from '@/app/procurement/discovery/[id]/quotation-actions';
import type * as AggregationCancelActionsModule from '@/app/procurement/discovery/aggregations/[id]/cancel-actions';
import type * as IssueActionsModule from '@/app/procurement/discovery/aggregations/[id]/issue-actions';
import type * as QuotationStatusActionsModule from '@/app/procurement/discovery/quotation-status-actions';
import type * as RewardsActionsModule from '@/app/rewards/actions';
import type * as RuleActionsModule from '@/app/rewards/rules/actions';
import type * as ReconciliationActionsModule from '@/app/wallet/reconciliation/actions';

type InsuranceActions = typeof InsuranceActionsModule;
type RecordActions = typeof RecordActionsModule;
type CancelActions = typeof CancelActionsModule;
type EvaluationActions = typeof EvaluationActionsModule;
type QuotationActions = typeof QuotationActionsModule;
type AggregationCancelActions = typeof AggregationCancelActionsModule;
type IssueActions = typeof IssueActionsModule;
type QuotationStatusActions = typeof QuotationStatusActionsModule;
type RewardsActions = typeof RewardsActionsModule;
type RuleActions = typeof RuleActionsModule;
type ReconciliationActions = typeof ReconciliationActionsModule;

export const INSURANCE_ACTIONS = 'apps/web/src/app/assets/[id]/insurance-actions.ts';
export const PROVINCE_PLAN = actionKey('apps/web/src/app/platform/actions.ts', 'checkProvincePlan');
export const PROVINCE_DESTINATION = actionKey(
  'apps/web/src/app/platform/actions.ts',
  'openProvinceDestination',
);
export const REQUEUE_STATUS = actionKey(
  'apps/web/src/app/wallet/reconciliation/actions.ts',
  'refreshRequeueStatus',
);

const DISCOVERY = 'apps/web/src/app/procurement/discovery';
const RFQ_SCOPE = { baseline: 'test-baseline', csrfToken: 'test-csrf' } as const;

const SHIPMENT = 'apps/web/src/app/inventory/shipment-reservation-action.ts';
const PROPOSAL = 'apps/web/src/server/rfq-policy-proposal-actions.ts';
export const ORDER_REWARD_READ = actionKey(
  'apps/web/src/app/rewards/order-purchase-action.ts',
  'submitOrderPurchaseLookup',
);
const WITH_MESSAGE = new Set([
  actionKey(SHIPMENT, 'submitShipmentReservation'),
  actionKey(SHIPMENT, 'reviewShipmentReservation'),
  actionKey(SHIPMENT, 'issueShipmentReservation'),
  actionKey('apps/web/src/app/assets/[id]/claim-review-actions.ts', 'submitClaimReview'),
]);

export function expectedSessionRefusal(key: string, reason: SessionRefusal) {
  return {
    kind: 'REFUSED',
    reason,
    ...(WITH_MESSAGE.has(key) ? { message: SESSION_REFUSAL_MESSAGES[reason] } : {}),
  };
}

// These actions refuse a missing session but have no previous-state parameter.
// Keep their call sites type-checked and keyed by the exact runtime export.
export const DIRECT_REFUSALS = new Map<string, (form: FormData) => unknown[]>([
  [
    actionKey('apps/web/src/app/inventory/inventory-actions.ts', 'submitStockReservation'),
    (form): Parameters<typeof InventoryActions.submitStockReservation> => [form],
  ],
  [
    actionKey(SHIPMENT, 'submitShipmentReservation'),
    (form): Parameters<typeof ShipmentActions.submitShipmentReservation> => [form],
  ],
  [
    actionKey(SHIPMENT, 'reviewShipmentReservation'),
    (form): Parameters<typeof ShipmentActions.reviewShipmentReservation> => [form],
  ],
  [
    actionKey(SHIPMENT, 'issueShipmentReservation'),
    (form): Parameters<typeof ShipmentActions.issueShipmentReservation> => [form],
  ],
  [
    actionKey(PROPOSAL, 'submitRfqPolicyDraft'),
    (form): Parameters<typeof ProposalActions.submitRfqPolicyDraft> => [form],
  ],
  [
    actionKey(PROPOSAL, 'submitRfqPolicyProposal'),
    (form): Parameters<typeof ProposalActions.submitRfqPolicyProposal> => [form],
  ],
  [
    actionKey(INSURANCE_ACTIONS, 'submitReceiptPolicies'),
    (form): Parameters<InsuranceActions['submitReceiptPolicies']> => [
      'AST_1',
      null,
      'receipt-lookup',
      form,
    ],
  ],
  [
    actionKey(INSURANCE_ACTIONS, 'submitReceiptPolicyRecovery'),
    (form): Parameters<InsuranceActions['submitReceiptPolicyRecovery']> => [
      'AST_1',
      null,
      'receipt-lookup',
      { policyId: 'POL_1', receiptSnapshot: 'R'.repeat(43) },
      form,
    ],
  ],
  [
    actionKey(INSURANCE_ACTIONS, 'submitRenewalRecovery'),
    (form): Parameters<InsuranceActions['submitRenewalRecovery']> => ['AST_1', 'POL_1', form],
  ],
  [
    actionKey(INSURANCE_ACTIONS, 'submitReviewedRenewalRecovery'),
    (form): Parameters<InsuranceActions['submitReviewedRenewalRecovery']> => [
      'AST_1',
      'POL_1',
      'review-reference',
      form,
    ],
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
    actionKey(INSURANCE_ACTIONS, 'submitNewSaleChoice'),
    (form): Parameters<InsuranceActions['submitNewSaleChoice']> => [
      'AST_1',
      'recovery-key',
      'sale-choice',
      'review-reference',
      form,
    ],
  ],
  [
    actionKey(INSURANCE_ACTIONS, 'submitReviewedNewSaleRecovery'),
    (form): Parameters<InsuranceActions['submitReviewedNewSaleRecovery']> => [
      'AST_1',
      'recovery-key',
      'review-reference',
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
    actionKey('apps/web/src/app/rewards/rules/actions.ts', 'submitParticipationReview'),
    (form): Parameters<RuleActions['submitParticipationReview']> => [form, null],
  ],
  [
    actionKey('apps/web/src/app/rewards/rules/actions.ts', 'submitRewardRuleReview'),
    (form): Parameters<RuleActions['submitRewardRuleReview']> => [form, null],
  ],
  [
    actionKey('apps/web/src/app/rewards/rules/actions.ts', 'submitParticipationRule'),
    (form): Parameters<RuleActions['submitParticipationRule']> => [form, 'review-token'],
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
  [
    actionKey(`${DISCOVERY}/aggregations/[id]/cancel-actions.ts`, 'submitAggregationCancelStatus'),
    (): Parameters<AggregationCancelActions['submitAggregationCancelStatus']> => [{ ...RFQ_SCOPE }],
  ],
]);

// Several reads return the same private fallback for invalid input and a missing
// session. Pass their actual request shape, including the held cancellation choice.
const READ_ARGS = new Map<string, (form: FormData) => unknown[]>([
  [
    PROVINCE_PLAN,
    (): Parameters<typeof PlatformActions.checkProvincePlan> => [
      { reviewKey: 'a'.repeat(64), csrfToken: 'test-csrf' },
    ],
  ],
  [
    PROVINCE_DESTINATION,
    (): Parameters<typeof PlatformActions.openProvinceDestination> => [
      { reviewKey: 'a'.repeat(64), csrfToken: 'test-csrf', entryKey: 'b'.repeat(64) },
    ],
  ],
  [REQUEUE_STATUS, (form): Parameters<ReconciliationActions['refreshRequeueStatus']> => [form]],
  [
    actionKey('apps/web/src/app/assets/[id]/record-actions.ts', 'preflightPolicy'),
    (form): Parameters<RecordActions['preflightPolicy']> => ['AST_1', form],
  ],
  [
    actionKey(`${DISCOVERY}/[id]/cancel-actions.ts`, 'checkRfqCancel'),
    (form): Parameters<CancelActions['checkRfqCancel']> => {
      form.set(BASELINE_FIELD, RFQ_SCOPE.baseline);
      form.set(CSRF_FIELD, RFQ_SCOPE.csrfToken);
      const heldChoice = createHash('sha256').update(RFQ_SCOPE.baseline).digest('hex');
      return [heldChoice, form];
    },
  ],
  [
    actionKey(`${DISCOVERY}/[id]/evaluation-actions.ts`, 'checkFinalization'),
    (form): Parameters<EvaluationActions['checkFinalization']> => [
      { kind: 'UNCONFIRMED', correlationId: 'test-finalization' },
      form,
    ],
  ],
  [
    actionKey(`${DISCOVERY}/[id]/quotation-actions.ts`, 'checkQuotationReceipt'),
    (): Parameters<QuotationActions['checkQuotationReceipt']> => [{ ...RFQ_SCOPE }],
  ],
  [
    actionKey(`${DISCOVERY}/aggregations/[id]/issue-actions.ts`, 'checkRfqIssue'),
    (): Parameters<IssueActions['checkRfqIssue']> => [{ ...RFQ_SCOPE }],
  ],
  [
    actionKey(`${DISCOVERY}/aggregations/[id]/issue-actions.ts`, 'loadRfqSuppliers'),
    (): Parameters<IssueActions['loadRfqSuppliers']> => [{ ...RFQ_SCOPE, cursor: null }],
  ],
  [
    actionKey(`${DISCOVERY}/quotation-status-actions.ts`, 'checkQuotationStatus'),
    (): Parameters<QuotationStatusActions['checkQuotationStatus']> => [
      { rfqId: 'RFQ-7', context: 'test-context', csrfToken: RFQ_SCOPE.csrfToken },
    ],
  ],
]);

export function directFormArgs(key: string, form: FormData): unknown[] | undefined {
  return DIRECT_REFUSALS.get(key)?.(form) ?? READ_ARGS.get(key)?.(form);
}
