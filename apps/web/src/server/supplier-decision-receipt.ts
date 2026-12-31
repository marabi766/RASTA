import { organizationIdSchema } from '@rasta/contracts';
import { z } from 'zod';

import { SUPPLIER_CAPABILITIES, SUPPLIER_STATUSES } from '@/lib/supplier-fields';

import { utcInstant } from './instant';
import type { WebSession } from './session';
import { canDecideAbout, pendingQualificationDecision, supplierActor } from './supplier-commands';
import { writeThroughGateway } from './write';

const reviewTarget = z.strictObject({
  supplierId: z.string(),
  qualificationId: z.string(),
  supplierOrganizationId: organizationIdSchema,
  capability: z.enum(SUPPLIER_CAPABILITIES),
});

const decisionReceipt = z
  .strictObject({
    id: z.string(),
    supplierId: z.string(),
    capability: z.enum(SUPPLIER_CAPABILITIES),
    state: z.enum(['APPROVED', 'REJECTED']),
    decidedAt: utcInstant,
    supplierStatus: z.enum(SUPPLIER_STATUSES),
    current: z.boolean(),
  })
  .refine(
    ({ current, state, supplierStatus }) =>
      current === (state === 'APPROVED' && supplierStatus === 'ACTIVE'),
  );

export type QualificationDecisionLookup =
  | { readonly kind: 'FOUND'; readonly receipt: z.infer<typeof decisionReceipt> }
  | { readonly kind: 'UNAVAILABLE' };

/**
 * Take the target from the authorized supplier record. Its organization only
 * narrows the lookup. The gateway credential always acts for the pinned session.
 * The service verifies the original reviewer and current authority. A historical
 * approval does not imply order eligibility, and reading never clears the hold.
 */
export async function lookupQualificationDecision(
  session: WebSession,
  target: z.input<typeof reviewTarget>,
  recoveryToken: unknown,
  fetchImpl?: typeof fetch,
): Promise<QualificationDecisionLookup> {
  const parsed = reviewTarget.safeParse(target);
  const actor = supplierActor(session);
  if (!parsed.success || !actor || !canDecideAbout(actor, parsed.data.supplierOrganizationId)) {
    return { kind: 'UNAVAILABLE' };
  }
  const { supplierId, qualificationId, supplierOrganizationId, capability } = parsed.data;
  const pending = () =>
    pendingQualificationDecision(session, supplierId, qualificationId, recoveryToken);
  const reference = await pending();
  if (!reference) return { kind: 'UNAVAILABLE' };

  const result = await writeThroughGateway(session, {
    path: reference.path,
    body: { supplierOrganizationId, correlationId: reference.correlationId },
    idempotency: 'NONE',
    schema: decisionReceipt,
    mapping: { paths: {} },
    fetchImpl,
  });
  if (
    result.kind !== 'CREATED' ||
    result.data.supplierId !== supplierId ||
    result.data.id !== qualificationId ||
    result.data.capability !== capability ||
    result.data.state !== reference.state ||
    !(await pending())
  ) {
    return { kind: 'UNAVAILABLE' };
  }
  return { kind: 'FOUND', receipt: result.data };
}
