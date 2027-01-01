import { organizationIdSchema } from '@rasta/contracts';
import { z } from 'zod';

import { SUPPLIER_CAPABILITIES, SUPPLIER_STATUSES } from '@/lib/supplier-fields';

import { utcInstant } from './instant';
import type { WebSession } from './session';
import {
  canDecideAbout,
  pendingQualificationDecision,
  recoverQualificationDecisionReference,
  supplierActor,
} from './supplier-commands';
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

export function lookupQualificationDecision(
  session: WebSession,
  target: z.input<typeof reviewTarget>,
  recoveryToken: unknown,
  fetchImpl?: typeof fetch,
): Promise<QualificationDecisionLookup> {
  return readQualificationDecision(session, target, { recoveryToken }, fetchImpl);
}

/** The browser lost the entire reply. Require the exact hold from the current session. */
export function recoverQualificationDecision(
  session: WebSession,
  target: z.input<typeof reviewTarget>,
  holdId: unknown,
  fetchImpl?: typeof fetch,
): Promise<QualificationDecisionLookup> {
  return readQualificationDecision(session, target, { holdId }, fetchImpl);
}

/**
 * Take the target from the authorized supplier record. Its organization only
 * narrows the lookup. The gateway credential always acts for the pinned session.
 * The service verifies the original reviewer and current authority. A historical
 * approval does not imply order eligibility, and reading never clears the hold.
 */
async function readQualificationDecision(
  session: WebSession,
  target: z.input<typeof reviewTarget>,
  proof: { recoveryToken: unknown } | { holdId: unknown },
  fetchImpl?: typeof fetch,
): Promise<QualificationDecisionLookup> {
  const parsed = reviewTarget.safeParse(target);
  if (!parsed.success) return { kind: 'UNAVAILABLE' };
  const { supplierId, qualificationId, supplierOrganizationId, capability } = parsed.data;
  const authorized = (): boolean => {
    const actor = supplierActor(session);
    return !!actor && canDecideAbout(actor, supplierOrganizationId);
  };
  if (!authorized()) return { kind: 'UNAVAILABLE' };
  const restored =
    'holdId' in proof
      ? await recoverQualificationDecisionReference(session, supplierId, proof.holdId)
      : null;
  const token = 'recoveryToken' in proof ? proof.recoveryToken : restored?.token;
  const pending = () => pendingQualificationDecision(session, supplierId, qualificationId, token);
  const reference = 'holdId' in proof ? restored : await pending();
  if (reference?.qualificationId !== qualificationId || !authorized()) {
    return { kind: 'UNAVAILABLE' };
  }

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
    result.data.state !== reference.state
  ) {
    return { kind: 'UNAVAILABLE' };
  }
  const current = await pending();
  if (
    current?.correlationId !== reference.correlationId ||
    current.state !== reference.state ||
    !authorized()
  ) {
    return { kind: 'UNAVAILABLE' };
  }
  return { kind: 'FOUND', receipt: result.data };
}
