import { organizationIdSchema } from '@rasta/contracts';
import { z } from 'zod';

import {
  ALREADY_REGISTERED_MESSAGE,
  BUSINESS_RULE_MESSAGE,
  INVALID_INPUT_MESSAGE,
  MAX_EVIDENCE_ITEMS,
  STALE_MESSAGE,
  SUPPLIER_422_PATTERNS,
  SUPPLIER_VALIDATION_MESSAGES,
  SUSPENSION_EPISODE_CHANGED,
  isSupplierCommand,
  type ApproveBody,
  type ApproveField,
  type ReasonField,
  type RegisterBody,
  type RegisterField,
  type RejectBody,
  type RejectField,
  type SubmitBody,
  type SubmitField,
  type SupplierCommand,
} from '@/lib/supplier-commands';
import {
  QUALIFICATION_STATES,
  SUPPLIER_CAPABILITIES,
  SUPPLIER_STATUSES,
  type SupplierCapability,
} from '@/lib/supplier-fields';

import { utcInstant } from './instant';
import { tokenPerson } from './realm-roles';
import type { WebSession } from './session';
import { actingOrganizationId } from './session-organization';
import { signPayload, verifyPayload } from './signed-payload';
import { submissionBinding } from './submission';
import {
  canDecideAbout,
  canRegisterSupplier,
  holds,
  PLATFORM_ROLES,
  SUPPLIER_SIDE_ROLES,
  supplierActor,
} from './supplier-access';
import {
  readRegistrationLookup,
  rememberRegistrationLookup,
} from './supplier-registration-recovery';
import { checkQualificationDecision } from './suppliers';
import {
  decisionLookupFields,
  qualificationLookupFields,
  readDecisionLookup,
  readQualificationLookup,
  readSuspensionLookup,
  rememberDecisionLookup,
  rememberQualificationLookup,
  rememberSuspensionLookup,
  supplierLookupId as lookupId,
  suspensionLookupFields,
} from './supplier-submission-recovery';
import {
  SUPPLIER_WRITE_PURPOSE,
  supplierWriteScope,
  suspensionWriteDigest,
} from './supplier-unresolved';
import { readUnresolved, requestDigest, type UnresolvedRequest } from './unresolved-request';
import { isProvenRefusal, writeThroughGateway, type FieldMapping, type WriteResult } from './write';

/**
 * Registering a supplier, submitting, approving and rejecting a qualification,
 * suspending and reinstating, through the gateway (EXP-004; ADR-058 § 3,
 * ADR-059 § 3).
 *
 * The same split as `asset-lifecycle-commands.ts`: the form's own schema says
 * what a person may type and in what words a mistake is reported;
 * supplier-service decides what is true. A rule copied here saves a round trip
 * and is never the enforcement.
 *
 * ## No Idempotency-Key, and so no retry
 *
 * None of the six endpoints takes one — the controller reads none, the OpenAPI
 * document lists none, and the gateway's `suppliers` route does not require one.
 * So every call here is `idempotency: 'NONE'` (`write.ts`: the one explicit
 * exception to a required key), a lost or ambiguous answer is `UNCONFIRMED`
 * (look at the record, then decide), and what makes a double press harmless is
 * the service's own state rules: a second registration is `409`, a second
 * submission, decision, suspension or reinstatement is `422` (or `409` for an
 * episode that moved on). The page then says the record changed and that
 * nothing was written this time (`STALE_MESSAGE`).
 *
 * ## What a command acts on
 *
 * Not a field of any form. The page signs `{supplier, command, qualification,
 * suspension}` for this session (`sealSupplierBaseline`); the action takes the
 * supplier, for a decision the qualification, and for suspend and reinstate the
 * episode, from that token alone — and supplier-service compares the episode
 * atomically with the write (Codex review of PR 366, finding 2).
 */

// ---------------------------------------------------------------------------
// Who is offered the forms
// ---------------------------------------------------------------------------

export {
  canActAsSupplier,
  canDecideAbout,
  canRegisterSupplier,
  isOwnCase,
  PLATFORM_ROLES,
  SUPPLIER_SIDE_ROLES,
  supplierActor,
  type SupplierActor,
} from './supplier-access';

/**
 * The capabilities a submission may still be sent for: every one with no
 * qualification awaiting a decision and none approved (`assertNoBlockingQualification`;
 * a rejected one blocks nothing).
 */
export function offerableCapabilities(
  qualifications: readonly { readonly capability: string; readonly state: string }[],
): SupplierCapability[] {
  const blocked = new Set(
    qualifications
      .filter((q) => q.state === 'SUBMITTED' || q.state === 'APPROVED')
      .map((q) => q.capability),
  );
  return SUPPLIER_CAPABILITIES.filter((capability) => !blocked.has(capability));
}

// ---------------------------------------------------------------------------
// What the service says, in Persian
// ---------------------------------------------------------------------------

/** `details[].path` of the service's validation answer → the form's own field. */
function evidencePaths(): Record<string, 'evidence'> {
  const paths: Record<string, 'evidence'> = { evidence: 'evidence' };
  for (let index = 0; index < MAX_EVIDENCE_ITEMS; index += 1) {
    paths[`evidence.${index}`] = 'evidence';
    paths[`evidence.${index}.documentId`] = 'evidence';
    paths[`evidence.${index}.label`] = 'evidence';
  }
  return paths;
}

function mappingOf<F extends string>(
  paths: Record<string, F>,
  patterns = SUPPLIER_422_PATTERNS,
): FieldMapping<F> {
  return {
    paths,
    messages: SUPPLIER_VALIDATION_MESSAGES,
    patterns,
    byCode: {
      ALREADY_EXISTS: ALREADY_REGISTERED_MESSAGE,
      BUSINESS_RULE_VIOLATION: BUSINESS_RULE_MESSAGE,
    },
    // 409 OPTIMISTIC_LOCK_FAILED on suspend and reinstate: the episode the form
    // was drawn on is not the supplier's newest / open one any more, and nothing
    // was written. The runner sends it to a fresh read like every stale answer.
    byDetailCode: { [SUSPENSION_EPISODE_CHANGED]: STALE_MESSAGE },
    // Never the service's own sentence: a text field could echo a stranger's
    // characters, so the list of words stays closed.
    fallback: INVALID_INPUT_MESSAGE,
  };
}

export const REGISTER_FIELD_MAPPING = mappingOf<RegisterField>({
  displayName: 'displayName',
  capabilities: 'capabilities',
});
export const SUBMIT_FIELD_MAPPING = mappingOf<SubmitField>({
  capability: 'capability',
  statement: 'statement',
  ...evidencePaths(),
});
// A changed authorization predicate and a lost race now share a neutral 422.
// Keep recognizing the previous refusal without disclosing either sentence.
const decisionPatterns = [
  ...SUPPLIER_422_PATTERNS,
  [/^Qualification \S+ is no longer available for this decision$/, STALE_MESSAGE],
] as const;
export const APPROVE_FIELD_MAPPING = mappingOf<ApproveField>({ note: 'note' }, decisionPatterns);
export const REJECT_FIELD_MAPPING = mappingOf<RejectField>(
  { reason: 'reason', note: 'note' },
  decisionPatterns,
);
export const REASON_FIELD_MAPPING = mappingOf<ReasonField>({ reason: 'reason' });

/**
 * Whether a failed write is **proven** not to have written anything, so the
 * form may say "nothing changed": a `4xx` that carries one of the platform's
 * documented error codes — a refusal by the gateway or the service, made before
 * any state changed (every refusal in supplier-service is thrown before its
 * transaction commits).
 *
 * Everything else is ambiguous and must be said as unconfirmed — look at the
 * record first: a `5xx` (supplier-service answers `500` when the read after a
 * committed write fails; the gateway answers `503` for an upstream connection
 * reset, which can come after the commit), a timeout, a reset connection, and
 * a `4xx` without a documented code (a proxy's page proves nothing about the
 * service). No key is sent, so a resend is a second write (Codex review of
 * PR 366, finding 3).
 */
export function provenUnwritten(status: number, code: string | undefined): boolean {
  // The shared writer's one rule (PR-830 r1 F1): a documented code under its own status.
  return isProvenRefusal(status, code);
}

// ---------------------------------------------------------------------------
// Sending
// ---------------------------------------------------------------------------

export type WrittenSupplier = { id: string };

const receiptId = z
  .string()
  .min(1)
  .refine((id) => id === id.trim());

const supplierPath = (supplierId: string): string =>
  `/v1/suppliers/${encodeURIComponent(supplierId)}`;

const LOOKUP_PURPOSE = 'supplier-qualification-lookup';
const LOOKUP_TTL_SECONDS = 30 * 60;
const supplierReference = z.strictObject({
  holdId: z.string().regex(/^[0-9a-f]{32}$/),
  supplierId: lookupId,
  correlationId: qualificationLookupFields.shape.correlationId,
});
const lookupTarget = supplierReference.pick({ supplierId: true, holdId: true });
const lookupReference = lookupTarget.extend(qualificationLookupFields.shape);

function freshAccess(session: WebSession, at: number): boolean {
  return (
    Number.isSafeInteger(session.accessTokenExpiresAt) &&
    session.accessTokenExpiresAt > Math.floor(at / 1000)
  );
}

// A refreshed login may have the same subject but a different platform actor.
// Bind both recovery paths to the applicant as well as the login and pinned tenant.
function qualificationBinding(session: WebSession, at = Date.now()): string | null {
  const actor = supplierActor(session);
  const applicant = receiptId.safeParse(tokenPerson(session.accessToken)?.actorId);
  if (
    !actor?.organizationId ||
    !holds(actor, SUPPLIER_SIDE_ROLES) ||
    !applicant.success ||
    !freshAccess(session, at)
  ) {
    return null;
  }
  return requestDigest(session, LOOKUP_PURPOSE, {
    login: submissionBinding(session).session,
    actorId: applicant.data,
  });
}

async function supplierHold(
  session: WebSession,
  supplierId: string | null,
  roles: readonly string[] = SUPPLIER_SIDE_ROLES,
): Promise<UnresolvedRequest | null> {
  const actor = supplierActor(session);
  if (!actor?.organizationId || !holds(actor, roles)) return null;
  const held = await readUnresolved(session, supplierWriteScope(supplierId));
  return held.kind === 'PENDING' && !held.request.former ? held.request : null;
}

const registrationReference = supplierReference.omit({ supplierId: true });
const registrationReceipt = z.strictObject({
  supplierId: lookupId,
  registeredAt: utcInstant,
  supplierStatus: z.enum(SUPPLIER_STATUSES),
});

// Only a safe ID from the pinned organization's profile can drive the redirect.
function registrationAnswer(
  organizationId: WebSession['organizationId'],
): z.ZodType<WrittenSupplier> {
  return z
    .object({
      id: lookupId,
      organizationId: receiptId.refine((id) => id === organizationId),
    })
    .transform(({ id }) => ({ id }));
}

// The service records the platform actor (or subject). Bind that identity in
// addition to the login and organization, without putting it in the readable token.
function registrationPurpose(session: WebSession, at = Date.now()): string | null {
  const authority = supplierActor(session);
  if (!authority || !canRegisterSupplier(authority) || !freshAccess(session, at)) return null;
  const actor = receiptId.safeParse(tokenPerson(session.accessToken)?.actorId);
  return actor.success ? `supplier-registration-lookup:${actor.data}` : null;
}

export async function registerSupplier(
  session: WebSession,
  body: RegisterBody,
  fetchImpl?: typeof fetch,
): Promise<WriteResult<WrittenSupplier, RegisterField> & { readonly recoveryToken?: string }> {
  // runRegister reserves the form body itself before the gateway assigns a correlation.
  const organizationId = actingOrganizationId(session);
  const purpose = registrationPurpose(session);
  const login = purpose ? submissionBinding(session).session : null;
  const held = purpose ? await supplierHold(session, null) : null;
  const holdId =
    held?.inFlight && held.digest === requestDigest(session, SUPPLIER_WRITE_PURPOSE, body)
      ? held.id
      : null;
  const dispatchedAt = Math.floor(Date.now() / 1000) * 1000;
  const result = await writeThroughGateway(session, {
    path: '/v1/suppliers',
    body,
    idempotency: 'NONE',
    schema: registrationAnswer(organizationId),
    mapping: REGISTER_FIELD_MAPPING,
    fetchImpl,
  });
  if (!purpose || !holdId || (result.kind !== 'UNKNOWN_OUTCOME' && result.kind !== 'IN_PROGRESS')) {
    return result;
  }
  const reference = registrationReference.safeParse({
    holdId,
    correlationId: result.correlationId,
  });
  // An access token can expire during dispatch. Never move the reference to
  // a different applicant, login or organization while awaiting the answer.
  if (
    !reference.success ||
    registrationPurpose(session, dispatchedAt) !== purpose ||
    submissionBinding(session).session !== login
  ) {
    return result;
  }
  const expiresAt = dispatchedAt + LOOKUP_TTL_SECONDS * 1000;
  const recoveryToken = signPayload(
    session,
    purpose,
    reference.data,
    LOOKUP_TTL_SECONDS,
    dispatchedAt,
  );
  await rememberRegistrationLookup(session, purpose, holdId, recoveryToken, expiresAt);
  return { ...result, recoveryToken };
}

export type RegistrationLookup =
  | { readonly kind: 'FOUND'; readonly receipt: z.infer<typeof registrationReceipt> }
  | { readonly kind: 'UNAVAILABLE' };

/** Recover only the service's registration receipt. Status alone grants no qualification. */
export async function lookupSupplierRegistration(
  session: WebSession,
  recoveryToken: unknown,
  fetchImpl?: typeof fetch,
): Promise<RegistrationLookup> {
  return readRegistrationReceipt(session, recoveryToken, null, fetchImpl);
}

/** Reload by the exact pending registration hold, even if the browser received no token. */
export async function recoverSupplierRegistration(
  session: WebSession,
  holdId: unknown,
  fetchImpl?: typeof fetch,
): Promise<RegistrationLookup> {
  const target = registrationReference.shape.holdId.safeParse(holdId);
  const purpose = registrationPurpose(session);
  if (!target.success || !purpose) return { kind: 'UNAVAILABLE' };
  const token = await readRegistrationLookup(session, purpose, target.data);
  if (!token) return { kind: 'UNAVAILABLE' };
  return readRegistrationReceipt(session, token, target.data, fetchImpl);
}

async function readRegistrationReceipt(
  session: WebSession,
  recoveryToken: unknown,
  expectedHoldId: string | null,
  fetchImpl?: typeof fetch,
): Promise<RegistrationLookup> {
  const authorize = (): z.infer<typeof registrationReference> | null => {
    const purpose = registrationPurpose(session);
    // The signed deadline is exclusive, just like the index's absolute expiry.
    return purpose
      ? verifyPayload(session, purpose, recoveryToken, registrationReference, Date.now() + 1)
      : null;
  };
  const reference = authorize();
  if (!reference || (expectedHoldId !== null && reference.holdId !== expectedHoldId)) {
    return { kind: 'UNAVAILABLE' };
  }
  const stillPending = async (): Promise<boolean> => {
    const held = await supplierHold(session, null);
    return held?.id === reference.holdId && !held.inFlight && authorize() !== null;
  };
  if (!(await stillPending())) return { kind: 'UNAVAILABLE' };
  const result = await writeThroughGateway(session, {
    path: '/v1/suppliers/registrations/lookup',
    body: { correlationId: reference.correlationId },
    idempotency: 'NONE',
    schema: registrationReceipt,
    mapping: { paths: {} },
    fetchImpl,
  });
  if (result.kind !== 'CREATED' || !(await stillPending())) return { kind: 'UNAVAILABLE' };
  return { kind: 'FOUND', receipt: result.data };
}

// Submission returns the applicant's private QualificationView. The supplier is
// scoped by the POST path. Only the lookup receipt below includes supplierId.
function submissionAnswer(session: WebSession, body: SubmitBody): z.ZodType<WrittenSupplier> {
  const actorId = tokenPerson(session.accessToken)?.actorId;
  return z
    .strictObject({
      id: lookupId,
      capability: z.literal(body.capability),
      state: z.literal('SUBMITTED'),
      submittedBy: receiptId.refine((id) => id === actorId),
      submittedAt: utcInstant,
      statement: z.string().nullable(),
      decidedBy: z.null(),
      decidedAt: z.null(),
      rejectionReason: z.null(),
      current: z.literal(false),
      evidence: z
        .array(z.strictObject({ documentId: z.string(), label: z.string().nullable() }))
        .max(MAX_EVIDENCE_ITEMS),
    })
    .refine(
      ({ statement, evidence }) =>
        statement === (body.statement ?? null) &&
        evidence.length === body.evidence.length &&
        evidence.every(({ documentId, label }, index) => {
          const item = body.evidence[index];
          return (
            item !== undefined &&
            documentId === item.documentId.trim() &&
            label === (item.label ?? null)
          );
        }),
    )
    .transform(({ id }) => ({ id }));
}

export async function submitQualification(
  session: WebSession,
  supplierId: string,
  body: SubmitBody,
  fetchImpl?: typeof fetch,
): Promise<WriteResult<WrittenSupplier, SubmitField> & { readonly recoveryToken?: string }> {
  // Capture the runner's reservation before dispatch. Its form key is NOT the
  // correlation generated by the gateway, and another command can share its slot.
  const held = await supplierHold(session, supplierId);
  const dispatchedAt = Date.now();
  const binding = held?.inFlight ? qualificationBinding(session, dispatchedAt) : null;
  const result = await writeThroughGateway(session, {
    path: `${supplierPath(supplierId)}/qualifications`,
    body,
    idempotency: 'NONE',
    schema: submissionAnswer(session, body),
    mapping: SUBMIT_FIELD_MAPPING,
    fetchImpl,
  });
  if (!held?.inFlight || (result.kind !== 'UNKNOWN_OUTCOME' && result.kind !== 'IN_PROGRESS')) {
    return result;
  }
  const digest = requestDigest(session, SUPPLIER_WRITE_PURPOSE, {
    command: 'SUBMIT_QUALIFICATION',
    supplierId,
    qualificationId: null,
    body,
  });
  // An access token can expire during dispatch. Preserve the original scope
  // in that case, but require fresh authority at the time of every lookup.
  if (
    held.digest !== digest ||
    !binding ||
    qualificationBinding(session, dispatchedAt) !== binding
  ) {
    return result;
  }

  // The token is readable. Keep the statement, evidence and all private
  // response fields out of it. signPayload binds the submitter, login and org.
  const reference = lookupReference.safeParse({
    holdId: held.id,
    supplierId,
    capability: body.capability,
    correlationId: result.correlationId,
  });
  if (!reference.success) return result;
  const expiresAt = dispatchedAt + LOOKUP_TTL_SECONDS * 1000;
  await rememberQualificationLookup(session, binding, reference.data, expiresAt);
  return {
    ...result,
    recoveryToken: signPayload(session, binding, reference.data, LOOKUP_TTL_SECONDS, dispatchedAt),
  };
}

const qualificationReceipt = z
  .strictObject({
    id: lookupId,
    supplierId: lookupId,
    capability: z.enum(SUPPLIER_CAPABILITIES),
    state: z.enum(QUALIFICATION_STATES),
    submittedAt: utcInstant,
    supplierStatus: z.enum(SUPPLIER_STATUSES),
    current: z.boolean(),
  })
  .refine(
    ({ current, state, supplierStatus }) =>
      current === (state === 'APPROVED' && supplierStatus === 'ACTIVE'),
  );

export type QualificationLookup =
  | { readonly kind: 'FOUND'; readonly receipt: z.infer<typeof qualificationReceipt> }
  | { readonly kind: 'UNAVAILABLE' };

export async function lookupQualificationSubmission(
  session: WebSession,
  supplierId: string,
  recoveryToken: unknown,
  fetchImpl?: typeof fetch,
): Promise<QualificationLookup> {
  const authorize = (): z.infer<typeof lookupReference> | null => {
    const binding = qualificationBinding(session);
    // verifyPayload includes the final millisecond. Both lookup paths must
    // stop at the deadline, including a receipt arriving at that instant.
    return binding
      ? verifyPayload(session, binding, recoveryToken, lookupReference, Date.now() + 1)
      : null;
  };
  const reference = authorize();
  if (!reference || reference.supplierId !== supplierId) return { kind: 'UNAVAILABLE' };
  return readQualificationReceipt(session, reference, () => authorize() !== null, fetchImpl);
}

/** Recover after losing the browser reply. The caller names the exact pending hold. */
export async function recoverQualificationSubmission(
  session: WebSession,
  supplierId: string,
  holdId: unknown,
  fetchImpl?: typeof fetch,
): Promise<QualificationLookup> {
  const target = lookupTarget.safeParse({ supplierId, holdId });
  const binding = qualificationBinding(session);
  if (!target.success || !binding) return { kind: 'UNAVAILABLE' };
  const fields = await readQualificationLookup(session, binding, target.data);
  if (!fields) return { kind: 'UNAVAILABLE' };
  const { expiresAt, ...reference } = fields;
  return readQualificationReceipt(
    session,
    { ...target.data, ...reference },
    () => Date.now() < expiresAt && qualificationBinding(session) === binding,
    fetchImpl,
  );
}

/**
 * Private, no-store POST through the authenticated gateway. Only the service
 * can attest to one match for this submitter. A miss, a foreign record and
 * multiple matches are indistinguishable. Reading never settles the hold.
 */
async function readQualificationReceipt(
  session: WebSession,
  reference: z.infer<typeof lookupReference>,
  authorized: () => boolean,
  fetchImpl?: typeof fetch,
): Promise<QualificationLookup> {
  const { supplierId } = reference;
  const stillPending = async (): Promise<boolean> => {
    const held = await supplierHold(session, supplierId);
    return (
      held?.id === reference.holdId &&
      !held.inFlight &&
      (held.deadline === null || held.deadline > Date.now()) &&
      authorized()
    );
  };
  if (!(await stillPending())) return { kind: 'UNAVAILABLE' };
  const result = await writeThroughGateway(session, {
    path: `${supplierPath(supplierId)}/qualifications/lookup`,
    body: { correlationId: reference.correlationId },
    idempotency: 'NONE',
    schema: qualificationReceipt,
    mapping: SUBMIT_FIELD_MAPPING,
    fetchImpl,
  });
  if (
    result.kind !== 'CREATED' ||
    result.data.supplierId !== supplierId ||
    result.data.capability !== reference.capability ||
    !(await stillPending())
  ) {
    return { kind: 'UNAVAILABLE' };
  }
  return { kind: 'FOUND', receipt: result.data };
}

const decisionPath = (
  supplierId: string,
  qualificationId: string,
  verb: 'approve' | 'reject' | 'decision/lookup',
): string =>
  `${supplierPath(supplierId)}/qualifications/${encodeURIComponent(qualificationId)}/${verb}`;

const decisionReference = lookupTarget.extend(decisionLookupFields.shape);
type PendingDecision = z.infer<typeof decisionLookupFields> & { path: string };
type ReviewerDecision = 'qualification-decision' | 'suspension';

// The service records rasta_uid. Bind it even if the login subject stays the
// same on refresh, without putting the reviewer in the readable payload.
function reviewerBinding(
  session: WebSession,
  decision: ReviewerDecision = 'qualification-decision',
): { actorId: string; purpose: string } | null {
  const person = tokenPerson(session.accessToken);
  if (!person?.platformUser || !person.actorId) return null;
  return {
    actorId: person.actorId,
    purpose: `supplier-${decision}-lookup:${person.actorId}`,
  };
}

function activeReviewer(
  session: WebSession,
  at: number,
  decision?: ReviewerDecision,
): ReturnType<typeof reviewerBinding> {
  const reviewer = reviewerBinding(session, decision);
  const actor = supplierActor(session);
  if (
    !reviewer ||
    !receiptId.safeParse(reviewer.actorId).success ||
    !actor?.organizationId ||
    !holds(actor, PLATFORM_ROLES) ||
    !freshAccess(session, at)
  ) {
    return null;
  }
  return reviewer;
}

// Scope the supplier's private index to the reviewer, login and pinned tenant.
function decisionBinding(
  session: WebSession,
  at = Date.now(),
  decision?: ReviewerDecision,
): string | null {
  const reviewer = activeReviewer(session, at, decision);
  return reviewer
    ? requestDigest(session, reviewer.purpose, { login: submissionBinding(session).session })
    : null;
}

export async function pendingQualificationDecision(
  session: WebSession,
  supplierId: string,
  qualificationId: string,
  recoveryToken: unknown,
): Promise<PendingDecision | null> {
  const authorize = (): z.infer<typeof decisionReference> | null => {
    const now = Date.now();
    const purpose = activeReviewer(session, now)?.purpose;
    // verifyPayload includes its final millisecond. The index expires at that instant.
    return purpose
      ? verifyPayload(session, purpose, recoveryToken, decisionReference, now + 1)
      : null;
  };
  const reference = authorize();
  if (
    !reference ||
    reference.supplierId !== supplierId ||
    reference.qualificationId !== qualificationId
  ) {
    return null;
  }
  const held = await supplierHold(session, supplierId, PLATFORM_ROLES);
  if (
    held?.id !== reference.holdId ||
    held.inFlight ||
    (held.deadline !== null && held.deadline <= Date.now()) ||
    !authorize()
  ) {
    return null;
  }
  return {
    path: decisionPath(supplierId, qualificationId, 'decision/lookup'),
    qualificationId,
    correlationId: reference.correlationId,
    state: reference.state,
  };
}

/** Restore the lost cookie reference without renewing the original lookup window. */
export async function recoverQualificationDecisionReference(
  session: WebSession,
  supplierId: string,
  holdId: unknown,
): Promise<(PendingDecision & { token: string }) | null> {
  const target = lookupTarget.safeParse({ supplierId, holdId });
  if (!target.success) return null;
  const binding = decisionBinding(session);
  if (!binding) return null;
  const fields = await readDecisionLookup(session, binding, target.data);
  const reviewer = reviewerBinding(session);
  if (!fields || !reviewer || decisionBinding(session) !== binding) return null;
  const { expiresAt, ...decision } = fields;
  const token = signPayload(
    session,
    reviewer.purpose,
    { ...target.data, ...decision },
    LOOKUP_TTL_SECONDS,
    expiresAt - LOOKUP_TTL_SECONDS * 1000,
  );
  const pending = await pendingQualificationDecision(
    session,
    supplierId,
    decision.qualificationId,
    token,
  );
  return pending ? { ...pending, token } : null;
}

// Check the reviewer's private decision evidence before reducing the view to its ID.
function decisionAnswer(
  qualificationId: string,
  state: 'APPROVED' | 'REJECTED',
  reviewerId: string | undefined,
  submittedReason: string | null,
): z.ZodType<WrittenSupplier> {
  return z
    .object({
      id: z.literal(qualificationId).refine((id) => id.trim().length > 0),
      state: z.literal(state),
      decidedBy: receiptId.refine((id) => id === reviewerId),
      decidedAt: utcInstant,
      rejectionReason:
        state === 'APPROVED' ? z.null() : z.string().refine((reason) => reason === submittedReason),
    })
    .transform(({ id }) => ({ id }));
}

type DecisionResult<F extends string> = WriteResult<WrittenSupplier, F> & {
  readonly recoveryToken?: string;
};

async function decideQualification<F extends ApproveField | RejectField>(
  session: WebSession,
  supplierId: string,
  qualificationId: string,
  change:
    | { command: 'APPROVE_QUALIFICATION'; body: ApproveBody }
    | { command: 'REJECT_QUALIFICATION'; body: RejectBody },
  mapping: FieldMapping<F>,
  fetchImpl?: typeof fetch,
): Promise<DecisionResult<F>> {
  const { command, body } = change;
  const approving = command === 'APPROVE_QUALIFICATION';
  const state = approving ? 'APPROVED' : 'REJECTED';
  const { accessToken } = session;
  const reviewer = reviewerBinding(session);
  const binding = decisionBinding(session);
  const held = binding ? await supplierHold(session, supplierId, PLATFORM_ROLES) : null;
  const access = await checkQualificationDecision(session, supplierId, qualificationId, fetchImpl);
  if (access.kind !== 'ALLOWED') return access;
  // Never use a different credential or login for the POST than for the private read.
  if (session.accessToken !== accessToken || decisionBinding(session) !== binding) {
    return { kind: 'FORBIDDEN', correlationId: access.correlationId };
  }

  // Match signPayload's whole-second expiry, including for a slow gateway reply.
  const dispatchedAt = Math.floor(Date.now() / 1000) * 1000;
  const result = await writeThroughGateway(session, {
    path: decisionPath(supplierId, qualificationId, approving ? 'approve' : 'reject'),
    body,
    idempotency: 'NONE',
    schema: decisionAnswer(
      qualificationId,
      state,
      reviewer?.actorId,
      approving ? null : body.reason,
    ),
    mapping,
    fetchImpl,
  });
  if (
    !reviewer ||
    !held?.inFlight ||
    (result.kind !== 'UNKNOWN_OUTCOME' && result.kind !== 'IN_PROGRESS')
  ) {
    return result;
  }

  // Every supplier command shares this slot. Only the exact reserved decision
  // may carry its original request correlation into the private lookup.
  const digest = requestDigest(session, SUPPLIER_WRITE_PURPOSE, {
    command,
    supplierId,
    qualificationId,
    body,
  });
  if (held.digest !== digest || !binding || decisionBinding(session, dispatchedAt) !== binding) {
    return result;
  }
  const reference = decisionReference.safeParse({
    holdId: held.id,
    supplierId,
    qualificationId,
    state,
    correlationId: result.correlationId,
  });
  if (!reference.success) return result;
  const expiresAt = dispatchedAt + LOOKUP_TTL_SECONDS * 1000;
  await rememberDecisionLookup(session, binding, reference.data, expiresAt);
  if (decisionBinding(session, dispatchedAt) !== binding || Date.now() >= expiresAt) return result;
  return {
    ...result,
    recoveryToken: signPayload(
      session,
      reviewer.purpose,
      reference.data,
      LOOKUP_TTL_SECONDS,
      dispatchedAt,
    ),
  };
}

export const approveQualification = (
  session: WebSession,
  supplierId: string,
  qualificationId: string,
  body: ApproveBody,
  fetchImpl?: typeof fetch,
): Promise<DecisionResult<ApproveField>> =>
  decideQualification(
    session,
    supplierId,
    qualificationId,
    { command: 'APPROVE_QUALIFICATION', body },
    APPROVE_FIELD_MAPPING,
    fetchImpl,
  );

export const rejectQualification = (
  session: WebSession,
  supplierId: string,
  qualificationId: string,
  body: RejectBody,
  fetchImpl?: typeof fetch,
): Promise<DecisionResult<RejectField>> =>
  decideQualification(
    session,
    supplierId,
    qualificationId,
    { command: 'REJECT_QUALIFICATION', body },
    REJECT_FIELD_MAPPING,
    fetchImpl,
  );

const receiptEpisode = z
  .object({
    id: receiptId,
    suspendedBy: receiptId,
    reason: z.string(),
    suspendedAt: utcInstant,
    reinstatedBy: receiptId.nullable(),
    reinstatementNote: z.string().nullable(),
    reinstatedAt: utcInstant.nullable(),
    open: z.boolean(),
  })
  .refine(({ open, suspendedAt, reinstatedAt, reinstatedBy, reinstatementNote }) =>
    reinstatedAt === null
      ? open && reinstatedBy === null && reinstatementNote === null
      : !open && compareInstants(reinstatedAt, suspendedAt) >= 0,
  );

/**
 * The service reads the full detail after commit. A later transition can already
 * be visible. The immediate successor of the signed history must also match
 * this reviewer's action and text. Only the supplier ID leaves the adapter.
 */
function suspensionAnswer(
  supplierId: string,
  expected:
    | { status: 'SUSPENDED'; latestSuspensionId: string | null }
    | { status: 'ACTIVE'; suspensionId: string },
  reviewerId: string | undefined,
  submittedReason: string,
): z.ZodType<WrittenSupplier> {
  return z
    .object({
      id: receiptId.refine((id) => id === supplierId),
      status: z.literal(expected.status),
      suspensions: z.array(receiptEpisode).min(1),
    })
    .refine(({ suspensions }) => {
      if (new Set(suspensions.map(({ id }) => id)).size !== suspensions.length) return false;
      const history = suspensions.toSorted(compareSuspensions);
      // Only the final episode can be open. A new one may start at the instant of reinstatement.
      for (let index = 1; index < history.length; index++) {
        const end = history[index - 1]!.reinstatedAt;
        if (end === null || compareInstants(end, history[index]!.suspendedAt) > 0) return false;
      }
      const latest = history.at(-1);
      if (!latest || !reviewerId) return false;
      if (expected.status === 'ACTIVE') {
        return (
          !latest.open &&
          latest.id === expected.suspensionId &&
          latest.reinstatedBy === reviewerId &&
          latest.reinstatementNote === submittedReason
        );
      }
      return (
        latest.open &&
        (history.at(-2)?.id ?? null) === expected.latestSuspensionId &&
        latest.suspendedBy === reviewerId &&
        latest.reason === submittedReason
      );
    })
    .transform(({ id }) => ({ id }));
}

const suspensionCommand = suspensionLookupFields.shape.command;
const suspensionReference = lookupTarget.extend(suspensionLookupFields.shape);
const suspensionBinding = (session: WebSession, at = Date.now()): string | null =>
  decisionBinding(session, at, 'suspension');
type SuspensionBody = { readonly reason: string; readonly latestSuspensionId: string | null };
type ReinstatementBody = { readonly reason: string; readonly suspensionId: string };

async function changeSuspension(
  session: WebSession,
  supplierId: string,
  change:
    | { command: 'SUSPEND'; body: SuspensionBody }
    | { command: 'REINSTATE'; body: ReinstatementBody },
  fetchImpl?: typeof fetch,
): Promise<DecisionResult<ReasonField>> {
  const { command, body } = change;
  const reviewer = reviewerBinding(session, 'suspension');
  const binding = suspensionBinding(session);
  const held = binding ? await supplierHold(session, supplierId, PLATFORM_ROLES) : null;
  const suspending = command === 'SUSPEND';
  const suspensionId = suspending ? body.latestSuspensionId : body.suspensionId;
  const reserved =
    held?.inFlight &&
    held.digest === suspensionWriteDigest(session, supplierId, command, body.reason);
  const dispatchedAt = Math.floor(Date.now() / 1000) * 1000;
  const result = await writeThroughGateway(session, {
    path: `${supplierPath(supplierId)}/${suspending ? 'suspend' : 'reinstate'}`,
    body,
    idempotency: 'NONE',
    schema: suspensionAnswer(
      supplierId,
      suspending
        ? { status: 'SUSPENDED', latestSuspensionId: body.latestSuspensionId }
        : { status: 'ACTIVE', suspensionId: body.suspensionId },
      reviewer?.actorId,
      body.reason,
    ),
    mapping: REASON_FIELD_MAPPING,
    fetchImpl,
  });
  if (
    !reviewer ||
    !reserved ||
    !binding ||
    suspensionBinding(session, dispatchedAt) !== binding ||
    (result.kind !== 'UNKNOWN_OUTCOME' && result.kind !== 'IN_PROGRESS')
  ) {
    return result;
  }
  const reference = suspensionReference.safeParse({
    holdId: held.id,
    supplierId,
    command,
    suspensionId,
    correlationId: result.correlationId,
  });
  if (!reference.success) return result;
  const expiresAt = dispatchedAt + LOOKUP_TTL_SECONDS * 1000;
  await rememberSuspensionLookup(session, binding, reference.data, expiresAt);
  if (suspensionBinding(session, dispatchedAt) !== binding || Date.now() >= expiresAt)
    return result;
  return {
    ...result,
    recoveryToken: signPayload(
      session,
      reviewer.purpose,
      reference.data,
      LOOKUP_TTL_SECONDS,
      dispatchedAt,
    ),
  };
}

export const suspendSupplier = (
  session: WebSession,
  supplierId: string,
  body: SuspensionBody,
  fetchImpl?: typeof fetch,
): Promise<DecisionResult<ReasonField>> =>
  changeSuspension(session, supplierId, { command: 'SUSPEND', body }, fetchImpl);

export const reinstateSupplier = (
  session: WebSession,
  supplierId: string,
  body: ReinstatementBody,
  fetchImpl?: typeof fetch,
): Promise<DecisionResult<ReasonField>> =>
  changeSuspension(session, supplierId, { command: 'REINSTATE', body }, fetchImpl);

const suspensionTarget = z.strictObject({
  supplierId: lookupId,
  supplierOrganizationId: organizationIdSchema,
  command: suspensionCommand,
});
const suspensionRecoveryTarget = suspensionTarget.partial({ command: true });
const suspensionReceipt = z.strictObject({
  supplierId: lookupId,
  suspensionId: lookupId,
  command: suspensionCommand,
  occurredAt: utcInstant,
  supplierStatus: z.enum(SUPPLIER_STATUSES),
});

export type SuspensionLookup =
  | { readonly kind: 'FOUND'; readonly receipt: z.infer<typeof suspensionReceipt> }
  | { readonly kind: 'UNAVAILABLE' };

/** After a lost response the hold alone cannot tell the reviewer which command ran.
 * Restore the original proof, including its episode and expiry, then use the same
 * authorized receipt read as a browser that still has its token. */
export async function recoverSupplierSuspension(
  session: WebSession,
  target: z.input<typeof suspensionRecoveryTarget>,
  holdId: unknown,
  fetchImpl?: typeof fetch,
): Promise<SuspensionLookup> {
  const parsed = suspensionRecoveryTarget.safeParse(target);
  const actor = supplierActor(session);
  if (!parsed.success || !actor || !canDecideAbout(actor, parsed.data.supplierOrganizationId)) {
    return { kind: 'UNAVAILABLE' };
  }
  const slot = lookupTarget.safeParse({ supplierId: parsed.data.supplierId, holdId });
  const binding = suspensionBinding(session);
  if (!slot.success || !binding) return { kind: 'UNAVAILABLE' };
  const fields = await readSuspensionLookup(session, binding, slot.data);
  const reviewer = reviewerBinding(session, 'suspension');
  if (
    !fields ||
    !reviewer ||
    suspensionBinding(session) !== binding ||
    (parsed.data.command !== undefined && parsed.data.command !== fields.command)
  ) {
    return { kind: 'UNAVAILABLE' };
  }
  const { expiresAt, ...reference } = fields;
  const token = signPayload(
    session,
    reviewer.purpose,
    { ...slot.data, ...reference },
    LOOKUP_TTL_SECONDS,
    expiresAt - LOOKUP_TTL_SECONDS * 1000,
  );
  return lookupSupplierSuspension(
    session,
    { ...parsed.data, command: fields.command },
    token,
    fetchImpl,
  );
}

/**
 * Use the authorized supplier's organization only as a filter. The service
 * verifies the original operator and correlation. A newer decision may have
 * changed standing. Neither the receipt nor standing proves order eligibility.
 * This read never retries the write or releases the supplier's shared slot.
 */
export async function lookupSupplierSuspension(
  session: WebSession,
  target: z.input<typeof suspensionTarget>,
  recoveryToken: unknown,
  fetchImpl?: typeof fetch,
): Promise<SuspensionLookup> {
  const parsed = suspensionTarget.safeParse(target);
  if (!parsed.success) return { kind: 'UNAVAILABLE' };
  const { supplierId, supplierOrganizationId, command } = parsed.data;
  const authorize = (): z.infer<typeof suspensionReference> | null => {
    const now = Date.now();
    const actor = supplierActor(session);
    const purpose = activeReviewer(session, now, 'suspension')?.purpose;
    return purpose && actor && canDecideAbout(actor, supplierOrganizationId)
      ? verifyPayload(session, purpose, recoveryToken, suspensionReference, now + 1)
      : null;
  };
  const pending = async (): Promise<z.infer<typeof suspensionReference> | null> => {
    const ref = authorize();
    if (!ref || ref.supplierId !== supplierId || ref.command !== command) return null;
    const held = await supplierHold(session, supplierId, PLATFORM_ROLES);
    if (
      held?.id !== ref.holdId ||
      held.inFlight ||
      (held.deadline !== null && held.deadline <= Date.now())
    )
      return null;
    return authorize();
  };
  const reference = await pending();
  if (!reference) return { kind: 'UNAVAILABLE' };

  const result = await writeThroughGateway(session, {
    path: `${supplierPath(supplierId)}/suspensions/lookup`,
    body: { supplierOrganizationId, command, correlationId: reference.correlationId },
    idempotency: 'NONE',
    schema: suspensionReceipt,
    mapping: { paths: {} },
    fetchImpl,
  });
  if (
    result.kind !== 'CREATED' ||
    result.data.supplierId !== supplierId ||
    result.data.command !== command ||
    (command === 'REINSTATE'
      ? result.data.suspensionId !== reference.suspensionId
      : result.data.suspensionId === reference.suspensionId) ||
    !(await pending())
  ) {
    return { kind: 'UNAVAILABLE' };
  }
  return { kind: 'FOUND', receipt: result.data };
}

// ---------------------------------------------------------------------------
// What a command was drawn from
// ---------------------------------------------------------------------------

const BASELINE_PURPOSE = 'supplier-baseline';

/**
 * Half an hour, like the asset lifecycle baseline: a decision about another
 * organization is read and thought about before it is sent, but a page left open
 * for a morning is not what the person decided on. The service decides again on
 * every send, so this bounds how stale a *confirmation* can be, not how stale a
 * write can be.
 */
const BASELINE_TTL_SECONDS = 30 * 60;

const baselineSchema = z.object({
  supplierId: z.string().min(1).max(200),
  command: z.string().refine(isSupplierCommand),
  /** The qualification a decision is about; null for every other command. */
  qualificationId: z.string().min(1).max(200).nullable(),
  /** See {@link SupplierBaseline.suspensionId}. */
  suspensionId: z.string().min(1).max(200).nullable(),
});

export interface SupplierBaseline {
  readonly supplierId: string;
  readonly command: SupplierCommand;
  readonly qualificationId: string | null;
  /**
   * The suspension episode the form was drawn on: for `REINSTATE` the open one
   * it lifts, for `SUSPEND` the newest one the page showed (null when it showed
   * none), null for every other command. Sent as `suspensionId` /
   * `latestSuspensionId`, which supplier-service compares with the episode in
   * the same transaction as the write — so a form read during one episode
   * cannot act on another (Codex review of PR 366, finding 2).
   */
  readonly suspensionId: string | null;
}

/**
 * The supplier a command is for, the command, and what it was decided on — the
 * qualification for a decision, the suspension episode for suspend and
 * reinstate — signed for this session. Bound to the **command** too, so the
 * token minted beside "approve" cannot be posted to the form that rejects, to
 * the **qualification**, so approving one cannot be redirected to another, and
 * to the **episode**, so lifting one cannot become lifting the next.
 */
export function sealSupplierBaseline(session: WebSession, baseline: SupplierBaseline): string {
  return signPayload(session, BASELINE_PURPOSE, { ...baseline }, BASELINE_TTL_SECONDS);
}

/**
 * The baseline, if `token` is one this session was given for `command`;
 * otherwise `null` — one answer for forged, somebody else's, expired, minted for
 * another command, and from an earlier login.
 */
export function openSupplierBaseline(
  session: WebSession,
  token: unknown,
  command: SupplierCommand,
): SupplierBaseline | null {
  const payload = verifyPayload(session, BASELINE_PURPOSE, token, baselineSchema);
  if (!payload || payload.command !== command) return null;
  return {
    supplierId: payload.supplierId,
    command,
    qualificationId: payload.qualificationId,
    suspensionId: payload.suspensionId,
  };
}

/** One suspension episode as the supplier read returns it. */
interface EpisodeOnRecord {
  readonly id: string;
  readonly suspendedAt: string;
  readonly open: boolean;
}

function compareInstants(a: string, b: string): number {
  const delta = Date.parse(a) - Date.parse(b);
  if (delta !== 0 || a === b) return delta;
  // Date.parse normalizes offsets but truncates fractional seconds to milliseconds.
  const left = /\.(\d+)/.exec(a)?.[1] ?? '';
  const right = /\.(\d+)/.exec(b)?.[1] ?? '';
  const precision = Math.max(left.length, right.length);
  const x = left.padEnd(precision, '0');
  const y = right.padEnd(precision, '0');
  if (x === y) return 0;
  return x > y ? 1 : -1;
}

function compareSuspensions(a: EpisodeOnRecord, b: EpisodeOnRecord): number {
  const delta = compareInstants(a.suspendedAt, b.suspendedAt);
  if (delta !== 0 || a.id === b.id) return delta;
  return a.id > b.id ? 1 : -1;
}

/**
 * The newest episode on the record — what supplier-service compares a
 * suspension's `latestSuspensionId` with (newest `suspendedAt`, then the larger
 * id, its own order) — or null when there is none.
 */
export function latestSuspensionIdOf(suspensions: readonly EpisodeOnRecord[]): string | null {
  let latest: EpisodeOnRecord | null = null;
  for (const episode of suspensions) {
    if (latest === null || compareSuspensions(episode, latest) > 0) latest = episode;
  }
  return latest?.id ?? null;
}

/** The open episode a reinstatement lifts, or null when the record shows none. */
export function openSuspensionIdOf(suspensions: readonly EpisodeOnRecord[]): string | null {
  return suspensions.find((episode) => episode.open)?.id ?? null;
}
