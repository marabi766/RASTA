import { z } from 'zod';

export const topUpReceiptProof = {
  algorithm: 'sha256',
  encoding: 'hex',
  schema: z.string().regex(/^[0-9a-f]{64}$/),
} as const;

interface TopUpReceiptScope {
  readonly organizationId: string;
  readonly issuer: string;
  readonly subject: string;
  readonly walletId: string;
  readonly idempotencyKey: string;
}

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
  { organizationId, issuer, subject, walletId, idempotencyKey }: TopUpReceiptScope,
  receipt: TopUpReceipt,
): string {
  const { balances } = receipt;
  return JSON.stringify([
    'rasta:wallet-top-up:v2',
    organizationId,
    issuer,
    subject,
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
