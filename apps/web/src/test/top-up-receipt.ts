import { createHmac } from 'node:crypto';

// Independent wire fixture. Include malformed fields so validation is tested
// even when the response carries a matching MAC.
export function signedTopUp(
  body: Record<string, unknown>,
  token: string,
  organizationId: string,
  walletId: string,
  key: string,
  issuer = 'http://keycloak.test/realms/rasta',
  subject = 'USR_1',
): Record<string, unknown> {
  const balances = body.balances as Record<string, unknown> | null | undefined;
  const message = JSON.stringify([
    'rasta:wallet-top-up:v2',
    organizationId,
    issuer,
    subject,
    walletId,
    key,
    body.paymentIntentId,
    body.transactionId,
    body.journalId,
    body.status,
    body.amountMinor,
    body.currency,
    body.provider,
    body.simulated,
    body.failureReason ?? null,
    balances
      ? [balances.ledgerBalanceMinor, balances.pendingBalanceMinor, balances.availableBalanceMinor]
      : null,
  ]);
  return { ...body, receiptProof: createHmac('sha256', token).update(message).digest('hex') };
}
