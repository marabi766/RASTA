import { z } from 'zod';

import { tokenPerson } from '@/server/realm-roles';
import type { WebSession } from '@/server/session';
import { submissionBinding } from '@/server/submission';
import {
  canActAsSupplier,
  recoverQualificationSubmission,
  supplierActor,
  type QualificationLookup,
} from '@/server/supplier-commands';
import { readQualificationLookup, supplierLookupId } from '@/server/supplier-submission-recovery';
import { supplierWriteScope } from '@/server/supplier-unresolved';
import { fetchSupplier, type SupplierDetail } from '@/server/suppliers';
import { readUnresolved, requestDigest, type UnresolvedRequest } from '@/server/unresolved-request';

const LOOKUP_PURPOSE = 'supplier-qualification-lookup';
const NOTICE_PURPOSE = 'supplier-qualification-notice/v1';
const MILLISECONDS_PER_SECOND = 1_000;
const heldReference = z.strictObject({ pendingTag: z.string().regex(/^[A-Za-z0-9_-]{43}$/) });
export type SubmissionReference = string | z.infer<typeof heldReference>;
export type SubmissionNotice = { tag: string; correlationId: string };

// Match the adapter's applicant index. The browser gets a distinct, read-only tag for
// this generation, never the hold id, the release proof or the index binding.
function applicantReference(
  session: WebSession,
  supplierId: string,
  request: UnresolvedRequest,
): { organizationId: string; binding: string; tag: string } | null {
  const actor = supplierActor(session);
  const actorId = tokenPerson(session.accessToken)?.actorId;
  if (
    !actor?.organizationId ||
    !canActAsSupplier(actor, actor.organizationId) ||
    !actorId ||
    actorId !== actorId.trim() ||
    !Number.isSafeInteger(session.accessTokenExpiresAt) ||
    session.accessTokenExpiresAt * MILLISECONDS_PER_SECOND <= Date.now() ||
    request.former ||
    request.inFlight ||
    (request.deadline !== null && request.deadline <= Date.now())
  )
    return null;

  const binding = requestDigest(session, LOOKUP_PURPOSE, {
    login: submissionBinding(session).session,
    actorId,
  });
  const tag = requestDigest(session, NOTICE_PURPOSE, {
    binding,
    supplierId,
    holdId: request.id,
    digest: request.digest,
  });
  return { organizationId: actor.organizationId, binding, tag };
}

function activeOwnerRecord(record: SupplierDetail, organizationId: string): boolean {
  return (
    record.organizationId === organizationId &&
    record.status === 'ACTIVE' &&
    !record.suspensions.some((episode) => episode.open)
  );
}

export async function submissionNotice(
  session: WebSession,
  record: SupplierDetail,
  request: UnresolvedRequest,
): Promise<SubmissionNotice | null> {
  const applicant = applicantReference(session, record.id, request);
  if (!applicant || !activeOwnerRecord(record, applicant.organizationId)) return null;
  // The same slot also holds suspensions and decisions. Only an indexed submission qualifies.
  const saved = await readQualificationLookup(session, applicant.binding, {
    supplierId: record.id,
    holdId: request.id,
  });
  return saved ? { tag: applicant.tag, correlationId: saved.correlationId } : null;
}

export async function readHeldSubmission(
  session: WebSession,
  supplierId: string,
  reference: unknown,
): Promise<QualificationLookup> {
  const unavailable = { kind: 'UNAVAILABLE' } as const;
  const selection = heldReference.safeParse(reference);
  if (!selection.success || !supplierLookupId.safeParse(supplierId).success) return unavailable;
  const pending = await readUnresolved(session, supplierWriteScope(supplierId));
  if (pending.kind !== 'PENDING') return unavailable;
  const applicant = applicantReference(session, supplierId, pending.request);
  if (!applicant || applicant.tag !== selection.data.pendingTag) return unavailable;

  const record = await fetchSupplier(session, supplierId);
  if (
    record.kind !== 'OK' ||
    record.data.id !== supplierId ||
    !activeOwnerRecord(record.data, applicant.organizationId)
  )
    return unavailable;

  // The adapter checks the same hold again on both sides of the private lookup.
  const result = await recoverQualificationSubmission(session, supplierId, pending.request.id);
  if (result.kind !== 'FOUND' || result.receipt.supplierStatus !== 'ACTIVE') return unavailable;
  const { receipt } = result;
  const matches = record.data.qualifications.filter((row) => row.id === receipt.id);
  const [row] = matches;
  return matches.length === 1 &&
    row &&
    row.capability === receipt.capability &&
    row.submittedAt === receipt.submittedAt &&
    row.state === receipt.state &&
    row.current === receipt.current
    ? result
    : unavailable;
}
