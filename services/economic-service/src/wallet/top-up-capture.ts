import { ID_PREFIXES, prefixedIdSchema } from '@rasta/contracts';
import { RastaError } from '@rasta/nest-common';
import { z } from 'zod';
import type { EconomicEnv } from '../config/env';
import type { PaymentIntent } from '../generated/prisma';
import { localFixtureNotification } from '../payment/local-payment-callback';
import {
  MOCK_PROVIDER_NAME,
  MockPaymentProvider,
  type mockAuthorizationTerms,
} from '../payment/mock.provider';
import type { CaptureRequest, PaymentProvider } from '../payment/provider';
import { hashRequestBody } from '../shared/idempotency';

export interface CaptureTarget extends ReturnType<typeof mockAuthorizationTerms> {
  source: 'initial' | 'retry' | 'owner-recheck' | 'reconciliation';
  requestHash: string;
  idempotencyKey: string;
  ledgerAccountId: string;
  intentId: string;
  walletId: string;
  organizationId: string;
  amountMinor: bigint;
  currency: string;
}

export function captureRequest(target: CaptureTarget): CaptureRequest {
  return {
    paymentIntentId: target.intentId,
    providerReference: target.providerReference,
    amountMinor: target.amountMinor,
    currency: target.currency,
    idempotencyKey: target.idempotencyKey,
  };
}

const notification = z.strictObject({
  organizationId: z.string().min(1),
  paymentIntentId: prefixedIdSchema(ID_PREFIXES.payment),
  providerReference: z.string().min(1),
});

/** A local SYSTEM wake-up can identify an attempt, never supply its outcome or terms. */
export function bindCaptureNotification(
  input: unknown,
  provider: PaymentProvider,
  env: EconomicEnv,
): z.infer<typeof notification> {
  const route = notification.safeParse(input);
  if (!route.success) throw RastaError.forbidden();
  localFixtureNotification(route.data, provider, env);
  return route.data;
}

function localMock(provider: PaymentProvider, env: EconomicEnv): provider is MockPaymentProvider {
  const mode = process.env.NODE_ENV;
  return (
    (mode === 'test' || mode === 'development') &&
    mode === env?.NODE_ENV &&
    provider instanceof MockPaymentProvider &&
    provider.name === MOCK_PROVIDER_NAME &&
    provider.simulated === true
  );
}

type Creator = { createdByIssuer?: string | null; createdBySubject?: string | null };

// The fixture knows the authorization and capture terms. Also bind the wallet,
// original request (including the instrument), and stable owner at interruption.
function binding(target: CaptureTarget, creator: Creator): string {
  const { createdByIssuer, createdBySubject } = creator;
  if (!createdByIssuer?.trim() || !createdBySubject?.trim()) return '';
  return hashRequestBody({
    walletId: target.walletId,
    ledgerAccountId: target.ledgerAccountId,
    requestHash: target.requestHash,
    createdByIssuer,
    createdBySubject,
  });
}

/** Only called when capture threw before the first posting or compensation attempt. */
export function markInterruptedCapture(
  provider: PaymentProvider,
  env: EconomicEnv,
  target: CaptureTarget,
  creator: Creator,
): boolean {
  return (
    localMock(provider, env) &&
    provider.markInterruptedCapture(
      target.organizationId,
      captureRequest(target),
      binding(target, creator),
    )
  );
}

function validRecoveryState(intent: PaymentIntent): boolean {
  return (
    intent.failureReason === null &&
    intent.authorizedAt !== null &&
    intent.authorizedAt >= intent.createdAt &&
    intent.authorizedAt <= (intent.capturedAt ?? new Date()) &&
    intent.failedAt === null &&
    intent.refundedAt === null &&
    ((intent.status === 'AUTHORIZED' &&
      intent.capturedAt === null &&
      intent.transactionId === null) ||
      (intent.status === 'CAPTURED' && intent.capturedAt !== null && intent.transactionId !== null))
  );
}

/** Eligibility for a status check only. No provider lookup or claim of capture. */
export function canCheckAuthorization(
  provider: PaymentProvider,
  env: EconomicEnv,
  intent: PaymentIntent,
): boolean {
  return localMock(provider, env) && intent.status === 'AUTHORIZED' && validRecoveryState(intent);
}

/** Synchronous fixture evidence can be checked again after taking the intent lock. */
export function confirmsInterruptedCapture(
  provider: PaymentProvider,
  env: EconomicEnv,
  target: CaptureTarget,
  intent: PaymentIntent,
): boolean {
  return (
    localMock(provider, env) &&
    validRecoveryState(intent) &&
    provider.confirmsInterruptedCapture(
      target.organizationId,
      captureRequest(target),
      binding(target, intent),
    )
  );
}

/** Read-only, outside the database transaction. A timeout or an unknown answer moves nothing. */
export async function verifyInterruptedCapture(
  provider: PaymentProvider,
  env: EconomicEnv,
  target: CaptureTarget,
  intent: PaymentIntent,
): Promise<boolean> {
  if (!confirmsInterruptedCapture(provider, env, target, intent)) return false;
  let timer: NodeJS.Timeout | undefined;
  try {
    const timeout = new Promise<'UNKNOWN'>((resolve) => {
      timer = setTimeout(() => resolve('UNKNOWN'), env.ECONOMIC_PAYMENT_PROVIDER_TIMEOUT_MS);
    });
    return (
      (await Promise.race([provider.getStatus(target.providerReference), timeout])) === 'CAPTURED'
    );
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}
