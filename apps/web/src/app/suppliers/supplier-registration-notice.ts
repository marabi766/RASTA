import { z } from 'zod';

import { tokenPerson } from '@/server/realm-roles';
import type { WebSession } from '@/server/session';
import { submissionBinding } from '@/server/submission';
import {
  canRegisterSupplier,
  recoverSupplierRegistration,
  supplierActor,
  type RegistrationLookup,
} from '@/server/supplier-commands';
import { supplierWriteScope } from '@/server/supplier-unresolved';
import { readUnresolved, requestDigest, type UnresolvedRequest } from '@/server/unresolved-request';

const NOTICE_PURPOSE = 'supplier-registration-notice/v1';
const MILLISECONDS_PER_SECOND = 1_000;
const heldReference = z.strictObject({ pendingTag: z.string().regex(/^[A-Za-z0-9_-]{43}$/) });
export type RegistrationReference = string | z.infer<typeof heldReference>;

/** A read-only reference for this login and hold, separate from the release proof. */
export function registrationNoticeTag(
  session: WebSession,
  request: UnresolvedRequest,
): string | null {
  const actor = supplierActor(session);
  const actorId = tokenPerson(session.accessToken)?.actorId;
  const now = Date.now();
  if (
    !actor?.organizationId ||
    !canRegisterSupplier(actor) ||
    !actorId ||
    actorId !== actorId.trim() ||
    !Number.isSafeInteger(session.accessTokenExpiresAt) ||
    session.accessTokenExpiresAt * MILLISECONDS_PER_SECOND <= now ||
    request.former ||
    request.inFlight ||
    (request.deadline !== null && request.deadline <= now)
  )
    return null;

  return requestDigest(session, NOTICE_PURPOSE, {
    login: submissionBinding(session).session,
    actorId,
    holdId: request.id,
    digest: request.digest,
  });
}

/** A stale page must never select a replacement registration, even with identical details. */
export async function readHeldRegistration(
  session: WebSession,
  reference: unknown,
): Promise<RegistrationLookup> {
  const selection = heldReference.safeParse(reference);
  if (!selection.success) return { kind: 'UNAVAILABLE' };
  const pending = await readUnresolved(session, supplierWriteScope(null));
  if (
    pending.kind !== 'PENDING' ||
    registrationNoticeTag(session, pending.request) !== selection.data.pendingTag
  )
    return { kind: 'UNAVAILABLE' };
  return recoverSupplierRegistration(session, pending.request.id);
}
