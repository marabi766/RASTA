import { cookies } from 'next/headers';
import { z } from 'zod';

import {
  isQualificationState,
  isSupplierCapability,
  type QualificationState,
  type SupplierCapability,
} from '@/lib/supplier-fields';
import { webServerEnv } from '@/server/env';
import type { WebSession } from '@/server/session';
import { submissionBinding } from '@/server/submission';
import {
  canDecideAbout,
  pendingQualificationDecision,
  supplierActor,
} from '@/server/supplier-commands';
import type { QualificationDecisionLookup } from '@/server/supplier-decision-receipt';
import type { SupplierDetail } from '@/server/suppliers';
import { requestDigest, type UnresolvedRequest } from '@/server/unresolved-request';

const PURPOSE = 'supplier-decision-receipt/v1';
// The command's signed reference expires independently, even if a browser retains this cookie.
const RECEIPT_SECONDS = 30 * 60;
const lookupId = z
  .string()
  .max(64)
  .regex(/^[A-Za-z0-9_-]+$/);
const reference = z.strictObject({ qualificationId: lookupId, token: z.string().min(1) });
export const decisionSelection = z.strictObject({
  supplierId: lookupId,
  tag: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
});

export type DecisionNotice = { tag: string; correlationId: string };
type ReviewedApplication = { id: string; capability: SupplierCapability };
type NewerApplication = { id: string; state: QualificationState; submittedAt: string };
export type DecisionRead = QualificationDecisionLookup & { newer?: NewerApplication };

// A tab drawn for one hold must never silently switch to another decision.
function receiptTag(session: WebSession, supplierId: string, holdId: string): string {
  return requestDigest(session, PURPOSE, {
    login: submissionBinding(session).session,
    supplierId,
    holdId,
  });
}

export async function rememberDecision(
  session: WebSession,
  supplierId: string,
  holdId: string,
  qualificationId: string,
  token: string,
): Promise<void> {
  try {
    if (!(await pendingQualificationDecision(session, supplierId, qualificationId, token))) return;
    const tag = receiptTag(session, supplierId, holdId);
    (await cookies()).set(`rasta-review-${tag}`, JSON.stringify({ qualificationId, token }), {
      path: `/suppliers/${encodeURIComponent(supplierId)}`,
      httpOnly: true,
      secure: webServerEnv().WEB_COOKIE_SECURE,
      sameSite: 'strict',
      maxAge: RECEIPT_SECONDS,
    });
  } catch {
    // The server hold and the ordinary unconfirmed warning survive a lost cookie.
  }
}

export async function pendingDecision(
  session: WebSession,
  supplierId: string,
  request: UnresolvedRequest,
  expectedTag?: string,
): Promise<(DecisionNotice & z.infer<typeof reference>) | null> {
  if (request.inFlight || request.former) return null;
  try {
    const tag = receiptTag(session, supplierId, request.id);
    if (expectedTag !== undefined && tag !== expectedTag) return null;
    const saved = (await cookies()).get(`rasta-review-${tag}`)?.value;
    if (!saved) return null;
    const { qualificationId, token } = reference.parse(JSON.parse(saved));
    const held = await pendingQualificationDecision(session, supplierId, qualificationId, token);
    return held ? { tag, correlationId: held.correlationId, qualificationId, token } : null;
  } catch {
    return null;
  }
}

export function reviewedApplication(
  session: WebSession,
  supplier: SupplierDetail,
  qualificationId: string,
): ReviewedApplication | undefined {
  const actor = supplierActor(session);
  if (!actor || !canDecideAbout(actor, supplier.organizationId)) return;
  const matches = supplier.qualifications.filter((q) => q.id === qualificationId);
  const match = matches[0];
  if (matches.length !== 1 || !match || !isSupplierCapability(match.capability)) return;
  return { id: match.id, capability: match.capability };
}

export async function decisionNotice(
  session: WebSession,
  supplier: SupplierDetail,
  request: UnresolvedRequest,
): Promise<DecisionNotice | null> {
  const saved = await pendingDecision(session, supplier.id, request);
  if (!saved || !reviewedApplication(session, supplier, saved.qualificationId)) return null;
  return { tag: saved.tag, correlationId: saved.correlationId };
}

/** Only a distinct, unambiguous later application for this capability can be compared. */
export function newerApplication(
  supplier: SupplierDetail,
  original: ReviewedApplication,
): NewerApplication | undefined {
  const [latest, previous] = supplier.qualifications
    .filter((q) => q.capability === original.capability)
    .sort((a, b) => Date.parse(b.submittedAt) - Date.parse(a.submittedAt));
  if (
    !latest ||
    latest.id === original.id ||
    !previous ||
    !lookupId.safeParse(latest.id).success ||
    supplier.qualifications.filter((q) => q.id === latest.id).length !== 1 ||
    Date.parse(latest.submittedAt) === Date.parse(previous.submittedAt) ||
    !isQualificationState(latest.state)
  )
    return;
  return { id: latest.id, state: latest.state, submittedAt: latest.submittedAt };
}
