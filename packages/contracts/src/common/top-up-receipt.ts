/** Public projection only. Neither provider references nor bearer credentials enter the message. */
interface TopUpReceipt {
  readonly paymentIntentId: string;
  readonly transactionId: string | null;
  readonly journalId: string | null;
  readonly status: 'CAPTURED' | 'FAILED';
  readonly amountMinor: string;
  readonly currency: string;
  readonly provider: string;
  readonly simulated: boolean;
  readonly failureReason?: string | null;
  readonly balances: {
    readonly ledgerBalanceMinor: string;
    readonly pendingBalanceMinor: string;
    readonly availableBalanceMinor: string;
  } | null;
}

/** Fixed tuple for HMAC-SHA256. Independent of JSON property order and extra response fields. */
export function topUpReceiptMessage(
  organizationId: string,
  walletId: string,
  idempotencyKey: string,
  receipt: TopUpReceipt,
): string {
  const { balances } = receipt;
  return JSON.stringify([
    'rasta:wallet-top-up:v1',
    organizationId,
    walletId,
    idempotencyKey,
    receipt.paymentIntentId,
    receipt.transactionId,
    receipt.journalId,
    receipt.status,
    receipt.amountMinor,
    receipt.currency,
    receipt.provider,
    receipt.simulated,
    receipt.failureReason ?? null,
    balances
      ? [balances.ledgerBalanceMinor, balances.pendingBalanceMinor, balances.availableBalanceMinor]
      : null,
  ]);
}
