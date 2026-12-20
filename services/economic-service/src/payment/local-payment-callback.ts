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

/** For an already claimed task in a local fixture. No HTTP or event ingress. */
export function bindLocalCallback(
  input: unknown,
  task: ClaimedTask,
  provider: PaymentProvider,
  env: EconomicEnv,
): string {
  const mode = process.env.NODE_ENV;
  const context = getContext();
  if (
    (mode !== 'test' && mode !== 'development') ||
    mode !== env.NODE_ENV ||
    context.authType !== 'SERVICE' ||
    !context.roles.includes('SYSTEM') ||
    task.organizationId !== getOrganizationId() ||
    !(provider instanceof MockPaymentProvider)
  ) {
    throw RastaError.forbidden();
  }

  const parsed = notification.safeParse(input);
  if (
    !parsed.success ||
    parsed.data.organizationId !== task.organizationId ||
    parsed.data.paymentIntentId !== task.paymentIntentId ||
    !provider.matchesFixtureAuthorization(
      task.organizationId,
      task.paymentIntentId,
      parsed.data.providerReference,
    )
  ) {
    throw RastaError.forbidden();
  }
  return parsed.data.providerReference;
}
