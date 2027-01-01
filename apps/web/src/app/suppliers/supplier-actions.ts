'use server';

import { redirect } from 'next/navigation';
import { z } from 'zod';

import { BASELINE_FIELD } from '@/lib/form-fields';
import { isSupplierCapability, type SupplierCapability } from '@/lib/supplier-fields';
import {
  approveFormValues,
  parseApproveForm,
  parseRegisterForm,
  parseRejectForm,
  parseReinstateForm,
  parseSubmitForm,
  parseSuspendForm,
  reasonFormValues,
  registerFormValues,
  rejectFormValues,
  submitFormValues,
  type ApproveField,
  type ApproveFormValues,
  type ReasonField,
  type ReasonFormValues,
  type RegisterField,
  type RegisterFormValues,
  type RejectField,
  type RejectFormValues,
  type SubmitField,
  type SubmitFormValues,
} from '@/lib/supplier-commands';
import { verifyCsrf } from '@/server/csrf';
import { currentSession } from '@/server/current-session';
import { lookupQualificationDecision } from '@/server/supplier-decision-receipt';
import { fetchSupplier } from '@/server/suppliers';
import {
  fetchSupplierCredentialOptions,
  type SupplierCredentialOptionsResult,
} from '@/server/supplier-credential-options';
import {
  RECONCILED_FIELD,
  RECONCILED_VALUE,
  supplierReleaseScope,
  supplierWriteScope,
} from '@/server/supplier-unresolved';
import { readUnresolved } from '@/server/unresolved-request';
import { settleRelease } from '@/server/release-feedback';
import {
  approveQualification,
  canDecideAbout,
  lookupQualificationSubmission,
  lookupSupplierRegistration,
  lookupSupplierSuspension,
  openSupplierBaseline,
  PLATFORM_ROLES,
  rejectQualification,
  reinstateSupplier,
  submitQualification,
  supplierActor,
  suspendSupplier,
  type QualificationLookup,
  type RegistrationLookup,
  type SuspensionLookup,
} from '@/server/supplier-commands';

import {
  decisionSelection,
  newerApplication,
  pendingDecision,
  reviewedApplication,
  type DecisionRead,
} from './supplier-decision-recovery';
import type { SupplierFormState } from './supplier-form-state';
import { readHeldRegistration, type RegistrationReference } from './supplier-registration-notice';
import { runOnSupplier, runRegister } from './supplier-runner';
import { readHeldSubmission, type SubmissionReference } from './supplier-submission-notice';

/**
 * The six supplier commands. They run through `supplier-runner.ts`.
 *
 * None of them reads a supplier id or a qualification id from the form. The
 * supplier is the page's own, bound to the action by the form
 * (`action.bind(null, supplierId)`); the qualification of a decision comes from
 * the baseline the page signed for **that command** (`REFUSED/BASELINE` for any
 * other). Whether the command is allowed is not decided here: supplier-service
 * decides — role, the supplier's own organization, the state — and its refusal
 * is said in fixed words.
 */

type State<V, F extends string> = SupplierFormState<V, F>;

/** The reply token or the reloaded notice identifies the registration. Never accept an id. */
export async function readSupplierRegistration(
  reference: RegistrationReference,
  proof: FormData,
): Promise<RegistrationLookup> {
  try {
    const session = await currentSession();
    if (!session || !(proof instanceof FormData) || !verifyCsrf(session, proof).ok) {
      return { kind: 'UNAVAILABLE' };
    }
    if (typeof reference === 'string') return await lookupSupplierRegistration(session, reference);
    return await readHeldRegistration(session, reference);
  } catch {
    return { kind: 'UNAVAILABLE' };
  }
}

/** Signed response and reloaded notice are separate proofs. A read never clears the hold. */
export async function readQualificationSubmission(
  supplierId: string,
  reference: SubmissionReference,
  proof: FormData,
): Promise<QualificationLookup> {
  try {
    const session = await currentSession();
    if (
      !session ||
      !(proof instanceof FormData) ||
      !verifyCsrf(session, proof).ok ||
      typeof supplierId !== 'string'
    ) {
      return { kind: 'UNAVAILABLE' };
    }
    if (typeof reference === 'string') {
      return await lookupQualificationSubmission(session, supplierId, reference);
    }
    return await readHeldSubmission(session, supplierId, reference);
  } catch {
    return { kind: 'UNAVAILABLE' };
  }
}

// Match the signed-payload reader's bound before loading any supplier data.
const MAX_RECOVERY_TOKEN_LENGTH = 4096;
const OVERSIGHT_ROLE = 'AUDITOR';
const suspensionSelection = z.strictObject({
  supplierId: decisionSelection.shape.supplierId,
  command: z.enum(['SUSPEND', 'REINSTATE']),
  recoveryToken: z.string().min(1).max(MAX_RECOVERY_TOKEN_LENGTH),
});

/** Read the original episode without treating today's standing as proof of the write. */
export async function readSupplierSuspension(
  supplierId: string,
  command: 'SUSPEND' | 'REINSTATE',
  recoveryToken: string,
  proof: FormData,
): Promise<SuspensionLookup> {
  const unavailable = { kind: 'UNAVAILABLE' } as const;
  try {
    const session = await currentSession();
    if (
      !session ||
      !(proof instanceof FormData) ||
      !verifyCsrf(session, proof).ok ||
      !suspensionSelection.safeParse({ supplierId, command, recoveryToken }).success
    )
      return unavailable;

    const actor = supplierActor(session);
    if (
      !actor?.organizationId ||
      actor.roles.includes(OVERSIGHT_ROLE) ||
      !PLATFORM_ROLES.some((role) => actor.roles.includes(role))
    )
      return unavailable;
    const pending = await readUnresolved(session, supplierWriteScope(supplierId));
    if (pending.kind !== 'PENDING' || pending.request.inFlight || pending.request.former)
      return unavailable;

    // Only the authorized record supplies the organization filter. The adapter
    // binds the proof to the reviewer and rechecks the hold around the lookup.
    const record = await fetchSupplier(session, supplierId);
    if (
      record.kind !== 'OK' ||
      record.data.id !== supplierId ||
      !canDecideAbout(actor, record.data.organizationId)
    )
      return unavailable;
    return await lookupSupplierSuspension(
      session,
      { supplierId, supplierOrganizationId: record.data.organizationId, command },
      recoveryToken,
    );
  } catch {
    return unavailable;
  }
}

/** The original decision and a later application are different facts. Neither releases a hold. */
export async function readQualificationDecision(
  supplierId: string,
  tag: string,
  proof: FormData,
): Promise<DecisionRead> {
  const unavailable = { kind: 'UNAVAILABLE' } as const;
  try {
    const session = await currentSession();
    if (
      !session ||
      !(proof instanceof FormData) ||
      !verifyCsrf(session, proof).ok ||
      !decisionSelection.safeParse({ supplierId, tag }).success
    )
      return unavailable;

    const pending = await readUnresolved(session, supplierWriteScope(supplierId));
    if (pending.kind !== 'PENDING') return unavailable;
    const saved = await pendingDecision(session, supplierId, pending.request, tag);
    if (!saved) return unavailable;

    const record = await fetchSupplier(session, supplierId);
    if (record.kind !== 'OK' || record.data.id !== supplierId) return unavailable;
    const original = reviewedApplication(session, record.data, saved.qualificationId);
    if (!original) return unavailable;
    const result = await lookupQualificationDecision(
      session,
      {
        supplierId,
        qualificationId: original.id,
        supplierOrganizationId: record.data.organizationId,
        capability: original.capability,
      },
      saved.token,
    );
    if (result.kind !== 'FOUND') return unavailable;
    const newer = newerApplication(record.data, original);
    return newer ? { ...result, newer } : result;
  } catch {
    return unavailable;
  }
}

/** A read only. The reader rechecks the signed cursor, active owner and document role. */
export async function readMoreSupplierCredentials(
  supplierId: string,
  cursor: string,
  proof: FormData,
  capability?: SupplierCapability,
): Promise<SupplierCredentialOptionsResult> {
  const session = await currentSession();
  if (!session || !(proof instanceof FormData) || !verifyCsrf(session, proof).ok) {
    return { kind: 'FORBIDDEN' };
  }
  const baseline = openSupplierBaseline(session, proof.get(BASELINE_FIELD), 'SUBMIT_QUALIFICATION');
  // An absent cursor would start the reader over. Only the detail page can start a list.
  if (
    !baseline ||
    baseline.supplierId !== supplierId ||
    baseline.qualificationId !== null ||
    baseline.suspensionId !== null ||
    typeof cursor !== 'string' ||
    !cursor ||
    (capability !== undefined && !isSupplierCapability(capability))
  ) {
    return { kind: 'INVALID_QUERY' };
  }
  const hold = await readUnresolved(session, supplierWriteScope(supplierId));
  if (hold.kind === 'UNAVAILABLE') return { kind: 'UNAVAILABLE' };
  if (hold.kind !== 'NONE') return { kind: 'INVALID_QUERY' };
  return fetchSupplierCredentialOptions(supplierId, { cursor, capability });
}

export async function submitRegisterSupplier(
  _previous: State<RegisterFormValues, RegisterField>,
  form: FormData,
): Promise<State<RegisterFormValues, RegisterField>> {
  return runRegister({ valuesOf: registerFormValues, parse: parseRegisterForm }, form);
}

export async function submitQualificationRequest(
  supplierId: string,
  _previous: State<SubmitFormValues, SubmitField>,
  form: FormData,
): Promise<State<SubmitFormValues, SubmitField>> {
  return runOnSupplier(
    {
      command: 'SUBMIT_QUALIFICATION',
      notice: 'submitted',
      valuesOf: submitFormValues,
      parse: parseSubmitForm,
      send: (session, baseline, body) => submitQualification(session, baseline.supplierId, body),
    },
    supplierId,
    form,
  );
}

/** A decision names its qualification only through the baseline. */
const qualificationOf = (baseline: { qualificationId: string | null }): string =>
  baseline.qualificationId ?? '';

/** Never empty for REINSTATE: the runner refuses a baseline without its episode. */
const episodeOf = (baseline: { suspensionId: string | null }): string =>
  baseline.suspensionId ?? '';

export async function submitApproveQualification(
  supplierId: string,
  _previous: State<ApproveFormValues, ApproveField>,
  form: FormData,
): Promise<State<ApproveFormValues, ApproveField>> {
  return runOnSupplier(
    {
      command: 'APPROVE_QUALIFICATION',
      notice: 'approved',
      valuesOf: approveFormValues,
      parse: parseApproveForm,
      send: (session, baseline, body) =>
        approveQualification(session, baseline.supplierId, qualificationOf(baseline), body),
    },
    supplierId,
    form,
  );
}

export async function submitRejectQualification(
  supplierId: string,
  _previous: State<RejectFormValues, RejectField>,
  form: FormData,
): Promise<State<RejectFormValues, RejectField>> {
  return runOnSupplier(
    {
      command: 'REJECT_QUALIFICATION',
      notice: 'rejected',
      valuesOf: rejectFormValues,
      parse: parseRejectForm,
      send: (session, baseline, body) =>
        rejectQualification(session, baseline.supplierId, qualificationOf(baseline), body),
    },
    supplierId,
    form,
  );
}

export async function submitSuspendSupplier(
  supplierId: string,
  _previous: State<ReasonFormValues, ReasonField>,
  form: FormData,
): Promise<State<ReasonFormValues, ReasonField>> {
  return runOnSupplier(
    {
      command: 'SUSPEND',
      notice: 'suspended',
      valuesOf: reasonFormValues,
      parse: parseSuspendForm,
      // The newest episode the page showed, as signed; the service refuses the
      // suspension if a newer one was recorded since.
      send: (session, baseline, body) =>
        suspendSupplier(session, baseline.supplierId, {
          ...body,
          latestSuspensionId: baseline.suspensionId,
        }),
    },
    supplierId,
    form,
  );
}

export async function submitReinstateSupplier(
  supplierId: string,
  _previous: State<ReasonFormValues, ReasonField>,
  form: FormData,
): Promise<State<ReasonFormValues, ReasonField>> {
  return runOnSupplier(
    {
      command: 'REINSTATE',
      notice: 'reinstated',
      valuesOf: reasonFormValues,
      parse: parseReinstateForm,
      // The open episode the page showed, as signed; the service refuses the
      // lifting if another episode is open now.
      send: (session, baseline, body) =>
        reinstateSupplier(session, baseline.supplierId, {
          ...body,
          suspensionId: episodeOf(baseline),
        }),
    },
    supplierId,
    form,
  );
}

/**
 * "I re-read the record": lets go of the unresolved write of `supplierId` (null:
 * the registration) so a new one may be sent. There is no key to send again, so
 * this is the only way out, and only with the confirmation that names what the
 * person did — without it nothing changes. It sends nothing to the service.
 *
 * The form names the held request it was drawn for (a signed token, bound to
 * this login); the record goes only if it is still that one, compared and
 * deleted in one step on the server. A stale form — the request it concerned was
 * reconciled in another tab and a newer one is held now — is refused and the
 * newer one stays.
 */
export async function reconcileSupplierWrite(
  supplierId: string | null,
  form: FormData,
): Promise<void> {
  const back = supplierId === null ? '/suppliers' : `/suppliers/${encodeURIComponent(supplierId)}`;
  const session = await currentSession();
  if (!session) redirect(`/login?returnTo=${encodeURIComponent(back)}`);
  return settleRelease({
    session,
    form,
    back,
    subject:
      supplierId === null
        ? { surface: 'supplier-write' }
        : { surface: 'supplier-record', target: supplierId },
    scope: supplierReleaseScope(supplierId),
    quietSuccess: true,
    // The box on this form says "I re-read the record", not the duplicate-risk box.
    consent: { field: RECONCILED_FIELD, value: RECONCILED_VALUE },
  });
}
