import { getContext, getOrganizationId, RastaError } from '@rasta/nest-common';
import { z } from 'zod';
import type { EconomicEnv } from '../config/env';
import { MockPaymentProvider } from './mock.provider';
import type { ClaimedTask } from './payment-reconciliation.repository';
import type { PaymentProvider } from './provider';

// Only routing identifiers cross this boundary. Outcome, terms, kind and lease
// are never taken from the notification.
const notification = z.object({
  organizationId: z.string().min(1),
  paymentIntentId: z.string().min(1),
  providerReference: z.string().min(1),
});

/** Bind a local fixture notification to its tenant and intent. No HTTP or event ingress. */
export function localFixtureNotification(
  input: unknown,
  provider: PaymentProvider,
  env: EconomicEnv,
): z.infer<typeof notification> {
  const mode = process.env.NODE_ENV;
  const context = getContext();
  if (
    (mode !== 'test' && mode !== 'development') ||
    mode !== env.NODE_ENV ||
    context.authType !== 'SERVICE' ||
    !context.roles.includes('SYSTEM') ||
    !(provider instanceof MockPaymentProvider)
  ) {
    throw RastaError.forbidden();
  }

  const parsed = notification.safeParse(input);
  if (
    !parsed.success ||
    parsed.data.organizationId !== getOrganizationId() ||
    !provider.matchesFixtureAuthorization(
      parsed.data.organizationId,
      parsed.data.paymentIntentId,
      parsed.data.providerReference,
    )
  ) {
    throw RastaError.forbidden();
  }
  return parsed.data;
}

export function bindLocalCallback(
  input: unknown,
  task: ClaimedTask,
  provider: PaymentProvider,
  env: EconomicEnv,
): string {
  const route = localFixtureNotification(input, provider, env);
  if (
    route.organizationId !== task.organizationId ||
    route.paymentIntentId !== task.paymentIntentId
  ) {
    throw RastaError.forbidden();
  }
  return route.providerReference;
}
