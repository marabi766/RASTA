import { createHmac } from 'node:crypto';

// Independent wire fixture. Include malformed fields so validation is tested
// even when the response carries a matching MAC.
export function signedTopUp(
  body: Record<string, unknown>,
  ...binding:
    | [
        context: {
          bearer: string;
          organizationId: string;
          subject: string;
          walletId: string;
          submissionId: string;
          issuer?: string;
        },
      ]
    | [
        token: string,
        organizationId: string,
        walletId: string,
        key: string,
        issuer?: string,
        subject?: string,
        options?: { tag?: string; amountFirst?: boolean },
      ]
): Record<string, unknown> {
  if (binding.length === 1) {
    const [context] = binding;
    return {
      ...signedTopUp(
        body,
        context.bearer,
        context.organizationId,
        context.walletId,
        context.submissionId,
        context.issuer,
        context.subject,
      ),
      ...body,
    };
  }
  const [
    token,
    organizationId,
    walletId,
    key,
    issuer = 'http://keycloak.test/realms/rasta',
    subject = 'USR_1',
    { tag = 'rasta:wallet-top-up:v2', amountFirst = false } = {},
  ] = binding;
  const balances = body.balances as Record<string, unknown> | null | undefined;
  const payment = [body.paymentIntentId, body.transactionId, body.journalId, body.status];
  const money = [body.amountMinor, body.currency];
  const message = JSON.stringify([
    tag,
    organizationId,
    issuer,
    subject,
    walletId,
    key,
    ...(amountFirst ? [...money, ...payment] : [...payment, ...money]),
    body.provider,
    body.simulated,
    body.failureReason ?? null,
    balances
      ? [balances.ledgerBalanceMinor, balances.pendingBalanceMinor, balances.availableBalanceMinor]
      : null,
  ]);
  return { ...body, receiptProof: createHmac('sha256', token).update(message).digest('hex') };
}
