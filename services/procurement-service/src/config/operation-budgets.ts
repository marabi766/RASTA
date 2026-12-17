/**
 * procurement-service's operation budgets (#268 r4): how long each operation
 * it runs on its database may take. A configured `DATABASE_STATEMENT_TIMEOUT_MS`
 * must be above every one of them, or `loadProcurementEnv` refuses it — a
 * statement timeout never cancels an operation the service supports.
 *
 * The fixed budgets are declared here and imported by the code they bound, so
 * the list cannot fall behind it. A leaf module: nothing here imports the code
 * that uses it.
 */
import {
  PRISMA_DEFAULT_TRANSACTION_BUDGET,
  idempotencyClaimOperationBudget,
  type OperationBudget,
} from '@rasta/config';
import { outboxRenewalOperationBudget } from '@rasta/nest-common';
import type { ProcurementEnv } from './env';

/**
 * How long a request waits on a key another request is still working on, before it
 * answers `409 CONFLICT` with `Retry-After`. A command takes a fraction of a second, so a
 * double submit is normally answered with the first request's own response.
 */
export const IN_FLIGHT_WAIT_MS = 5_000;

/** Slack for the waiting transaction beyond its lock wait, so the wait ends first. */
export const WAIT_TRANSACTION_SLACK_MS = 2_000;

/**
 * The replay fence's slack (FU-156, PM decision D-125; construction's D-065): a claim reads its clock
 * once per attempt, and the insert it decides can run up to a claim's whole wait
 * (`IN_FLIGHT_WAIT_MS` plus its transaction slack) later.
 */
export const REPLAY_FENCE_MARGIN_MS = IN_FLIGHT_WAIT_MS + WAIT_TRANSACTION_SLACK_MS;

/**
 * B, the fence budget in ms: how much earlier than the retention a replay deadline must end, and how
 * long after its deadline a completed response is still kept. `B = 2·skew + margin` — two replicas'
 * clocks may each be off by `skew` in opposite directions (the one that stored, the one that asks).
 */
export function replayFenceBudgetMs(clockSkewSeconds: number): number {
  return 2 * clockSkewSeconds * 1000 + REPLAY_FENCE_MARGIN_MS;
}

export function procurementOperationBudgets(env: ProcurementEnv): readonly OperationBudget[] {
  return [
    // Submitting and withdrawing a demand: one transaction under the aggregation's row lock.
    PRISMA_DEFAULT_TRANSACTION_BUDGET,
    idempotencyClaimOperationBudget(
      'IN_FLIGHT_WAIT_MS',
      IN_FLIGHT_WAIT_MS,
      WAIT_TRANSACTION_SLACK_MS,
    ),
    outboxRenewalOperationBudget(env),
    ...(env.RASTA_PROVINCE_PROFILE?.modules.includes('rfq')
      ? [
          {
            name: 'PROCUREMENT_RFQ_OPEN_TIMEOUT_MS',
            budgetMs: env.PROCUREMENT_RFQ_OPEN_TIMEOUT_MS,
            derivation: 'Opening and verifying sealed quotations under the RFQ lock',
          },
        ]
      : []),
  ];
}
