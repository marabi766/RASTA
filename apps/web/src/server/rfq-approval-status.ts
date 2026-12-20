import { organizationIdSchema, plainText } from '@rasta/contracts';
import { z } from 'zod';
import { ROLE_LABELS } from '@/lib/organization-fields';
import type { ReadResult } from './assets';
import { webServerEnv } from './env';
import { callGateway, GatewayRequestError } from './gateway';
import { tokenPerson } from './realm-roles';
import { rfqApprovalStatusRegistered } from './rfq-capability';
import { canReadEvaluation, type RfqDetail } from './rfqs';
import type { WebSession } from './session';
import { tenantCredential } from './session-organization';

const MAX_STEPS = 20;
const MAX_LABEL_LENGTH = 200;
const step = z.strictObject({
  stepOrder: z.int().positive().max(MAX_STEPS),
  authorityOrganizationId: organizationIdSchema,
  role: z
    .string()
    .refine(
      (role) => Object.hasOwn(ROLE_LABELS, role) && role !== 'AUDITOR' && role !== 'SYSTEM_ADMIN',
    ),
  label: plainText().min(1).max(MAX_LABEL_LENGTH),
});

// The current GET only returns pending requests at the first applicable step.
// Policy thresholds can skip steps, so preserve the original numbers.
const pending = z
  .strictObject({
    status: z.literal('PENDING'),
    currentStepOrder: z.int().positive(),
    steps: z.array(step).min(1).max(MAX_STEPS),
  })
  .refine(
    ({ currentStepOrder, steps }) =>
      currentStepOrder === steps[0]?.stepOrder &&
      steps.every(({ stepOrder }, i) => stepOrder > (steps[i - 1]?.stepOrder ?? 0)),
  );
const approvals = z.strictObject({ items: z.array(pending) });

export function canReadRfqApprovalStatus(session: WebSession, rfq: RfqDetail): boolean {
  return (
    rfqApprovalStatusRegistered() &&
    rfq.status === 'EVALUATED' &&
    canReadEvaluation(session, rfq) &&
    !!tokenPerson(session.accessToken)?.platformUser
  );
}

export async function fetchRfqApprovalStatus(
  session: WebSession,
  rfq: RfqDetail,
): Promise<ReadResult<z.infer<typeof approvals>>> {
  if (!canReadRfqApprovalStatus(session, rfq)) return { kind: 'FORBIDDEN' };
  try {
    const response = await callGateway<unknown>({
      baseUrl: webServerEnv().API_GATEWAY_URL,
      path: `/v1/rfqs/${encodeURIComponent(rfq.id)}/purchase-order-approvals`,
      credential: tenantCredential(session),
    });
    const parsed = approvals.safeParse(response.data);
    if (!parsed.success) return { kind: 'MALFORMED', correlationId: response.correlationId };
    return { kind: 'OK', data: parsed.data };
  } catch (error) {
    if (!(error instanceof GatewayRequestError)) throw error;
    if (error.status === 403 || error.status === 404) return { kind: 'FORBIDDEN' };
    return { kind: 'UNAVAILABLE', status: error.status, correlationId: error.correlationId };
  }
}
