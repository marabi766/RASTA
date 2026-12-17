import { createHmac } from 'node:crypto';

// Synthetic economic-service counterpart for wallet action tests.
export function signedTopUp(
  receipt: Record<string, unknown>,
  context: {
    bearer: string;
    organizationId: string;
    subject: string;
    walletId: string;
    submissionId: string;
    issuer?: string;
  },
): Record<string, unknown> {
  const balances = receipt.balances as Record<string, unknown> | null;
  const message = [
    'rasta/wallet/top-up/v1',
    context.organizationId,
    context.issuer ?? 'http://keycloak.test/realms/rasta',
    context.subject,
    context.walletId,
    context.submissionId,
    receipt.amountMinor,
    receipt.currency,
    receipt.provider,
    receipt.simulated,
    receipt.paymentIntentId,
    receipt.status,
    receipt.transactionId,
    receipt.journalId,
    receipt.failureReason ?? null,
    balances
      ? [balances.ledgerBalanceMinor, balances.pendingBalanceMinor, balances.availableBalanceMinor]
      : null,
  ];
  return {
    receiptProof: createHmac('sha256', context.bearer)
      .update(JSON.stringify(message))
      .digest('hex'),
    ...receipt,
  };
}
