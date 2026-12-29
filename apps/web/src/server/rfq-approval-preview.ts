import {
  amountMinorSchema,
  organizationIdSchema,
  plainText,
  quotationSubmittedPayloadSchema,
} from '@rasta/contracts';
import { z } from 'zod';

import { CSRF_FIELD } from '@/lib/form-fields';
import { ROLE_LABELS } from '@/lib/organization-fields';
import type { SessionRefusal } from '@/lib/session-refusal';
import { verifyCsrf } from './csrf';
import { pageContext } from './page-context';
import { tokenPerson } from './realm-roles';
import { fetchRfqApprovalStatus } from './rfq-approval-status';
import { canIssueRfq } from './rfq-capability';
import { rfqIdSchema } from './rfq-links';
import { canRequestReview, fetchEvaluationView, fetchRfqForApproval, type RfqDetail } from './rfqs';
import type { WebSession } from './session';
import { actingOrganizationId } from './session-organization';
import { writeThroughGateway } from './write';

const MAX_JUSTIFICATION_LENGTH = 2000;
const MAX_STEPS = 20;
const MAX_LABEL_LENGTH = 200;
const input = z.strictObject({
  [CSRF_FIELD]: z.string(),
  context: z.string(),
  rfqId: rfqIdSchema,
  version: z
    .string()
    .regex(/^[1-9]\d*$/)
    .transform(Number)
    .pipe(z.int().positive()),
  quotationTag: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  justification: plainText()
    .overwrite((text) => text.replace(/\r\n?/g, '\n').normalize('NFC'))
    .refine((text) => Array.from(text).length <= MAX_JUSTIFICATION_LENGTH)
    .transform((text) =>
      /[^\p{White_Space}\p{Default_Ignorable_Code_Point}\p{C}\p{M}]/u.test(text) ? text : '',
    ),
});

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

// Policy thresholds can leave gaps. Never sort or renumber an inconsistent chain.
const preview = z.strictObject({
  rfqId: quotationSubmittedPayloadSchema.shape.rfqId,
  rfqVersion: z.int().positive(),
  quotationId: quotationSubmittedPayloadSchema.shape.quotationId,
  revision: z.int().positive(),
  supplierOrganizationId: organizationIdSchema,
  quantity: z.int().positive(),
  unitPriceMinor: amountMinorSchema,
  amountMinor: amountMinorSchema,
  steps: z
    .array(step)
    .min(1)
    .max(MAX_STEPS)
    .refine((steps) =>
      steps.every(({ stepOrder }, i) => stepOrder > (steps[i - 1]?.stepOrder ?? 0)),
    ),
});

export type ApprovalPreviewState =
  | { kind: 'REFUSED'; reason: SessionRefusal }
  | { kind: 'UNAVAILABLE' }
  | { kind: 'SELECTION_EXISTS' }
  | { kind: 'PREVIEW'; data: z.infer<typeof preview>; group: string };

const unavailable = { kind: 'UNAVAILABLE' } as const;

// A competing request can freeze the winner without advancing the RFQ version.
async function selectionBlocker(
  session: WebSession,
  rfq: RfqDetail,
): Promise<{ kind: 'SELECTION_EXISTS' } | { kind: 'UNAVAILABLE' } | null> {
  const history = await fetchRfqApprovalStatus(session, rfq);
  if (history.kind !== 'OK') return unavailable;
  return history.data.items.some((round) => round.status !== 'REJECTED')
    ? { kind: 'SELECTION_EXISTS' }
    : null;
}

export async function previewRfqApproval(
  session: WebSession,
  form: FormData,
  phase: 'REVIEW' | { expectedGroup: string },
): Promise<ApprovalPreviewState> {
  if (!(form instanceof FormData) || !verifyCsrf(session, form).ok || !canIssueRfq(session))
    return unavailable;
  const organizationId = actingOrganizationId(session);
  if (
    !tokenPerson(session.accessToken)?.platformUser ||
    !organizationId ||
    !canRequestReview(session, { organizationId })
  )
    return unavailable;
  const fields = Object.fromEntries(form);
  if (Object.keys(fields).length !== Array.from(form.keys()).length) return unavailable;
  const parsed = input.safeParse(fields);
  if (!parsed.success || parsed.data.context !== pageContext(session)) return unavailable;

  const { rfqId, version, quotationTag, justification } = parsed.data;
  const result = await fetchRfqForApproval(session, rfqId);
  if (result.kind !== 'OK') return unavailable;
  const rfq = result.data;
  if (
    rfq.id !== rfqId ||
    rfq.organizationId !== organizationId ||
    rfq.status !== 'EVALUATED' ||
    rfq.version !== version
  )
    return unavailable;
  const { group } = rfq;
  if (phase !== 'REVIEW') {
    // On confirmation, stop before reopening bids or posting even the policy preview.
    if (group !== phase.expectedGroup) return unavailable;
    const blocker = await selectionBlocker(session, rfq);
    if (blocker) return blocker;
  }

  // Resolve the opaque tag against the same audited reads as the ranked buyer view.
  const { evaluation, quotation } = await fetchEvaluationView(session, rfq, quotationTag);
  if (evaluation.kind !== 'OK' || quotation?.kind !== 'OK') return unavailable;
  const { quotationId, supplierOrganizationId, unitPriceMinor } = quotation.data;
  const row = evaluation.data.rows.find((item) => item.quotationId === quotationId);
  if (!row || ((row.tied || row.rank !== 1) && !justification)) return unavailable;

  // This read-only POST is explicitly excluded from replay by the gateway (ADR-070 §6).
  const response = await writeThroughGateway(session, {
    path: `/v1/rfqs/${encodeURIComponent(rfq.id)}/purchase-order/approval-preview`,
    idempotency: 'NONE',
    body: {
      expectedVersion: rfq.version,
      quotationId,
      ...(justification ? { justification } : {}),
    },
    mapping: { paths: {} },
    schema: preview.refine(
      (terms) =>
        terms.rfqId === rfq.id &&
        terms.rfqVersion === rfq.version &&
        terms.quotationId === quotationId &&
        terms.supplierOrganizationId === supplierOrganizationId &&
        terms.quantity === rfq.totalQuantity &&
        terms.unitPriceMinor === unitPriceMinor &&
        terms.amountMinor === (BigInt(unitPriceMinor) * BigInt(rfq.totalQuantity)).toString(),
    ),
  });
  if (response.kind !== 'CREATED') return unavailable;
  if (phase === 'REVIEW') {
    // Only issue a proof for a still-current buyer selection after the policy read.
    const current = await fetchRfqForApproval(session, rfq.id);
    if (
      current.kind !== 'OK' ||
      current.data.status !== 'EVALUATED' ||
      current.data.version !== rfq.version ||
      current.data.group !== group
    )
      return unavailable;
    const blocker = await selectionBlocker(session, current.data);
    if (blocker) return blocker;
  }
  return { kind: 'PREVIEW', data: response.data, group };
}
