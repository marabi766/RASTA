import { createHmac } from 'node:crypto';
import {
  amountMinorSchema,
  organizationIdSchema,
  plainText,
  quotationSubmittedPayloadSchema,
} from '@rasta/contracts';
import { z } from 'zod';
import { ROLE_LABELS } from '@/lib/organization-fields';
import type { ReadResult } from './assets';
import { webServerEnv } from './env';
import { callGateway, GatewayRequestError } from './gateway';
import { utcInstant } from './instant';
import { tokenPerson } from './realm-roles';
import { rfqApprovalStatusRegistered } from './rfq-capability';
import { compareRfqInstants } from './rfq-instant';
import { rfqIdSchema } from './rfq-links';
import { canRequestReview, type RfqDetail } from './rfqs';
import type { WebSession } from './session';
import { tenantCredential } from './session-organization';

const MAX_STEPS = 20;
const MAX_LABEL_LENGTH = 200;
const terms = z
  .strictObject({
    rfqId: quotationSubmittedPayloadSchema.shape.rfqId,
    rfqVersion: z.int().positive(),
    quotationId: quotationSubmittedPayloadSchema.shape.quotationId,
    revision: z.int().positive(),
    supplierOrganizationId: organizationIdSchema,
    quantity: z.int().positive(),
    unitPriceMinor: amountMinorSchema,
    amountMinor: amountMinorSchema,
  })
  .refine(
    ({ unitPriceMinor, quantity, amountMinor }) =>
      /^[1-9]\d*$/.test(unitPriceMinor) &&
      (BigInt(unitPriceMinor) * BigInt(quantity)).toString() === amountMinor,
  )
  .nullable();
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

// The cursor names an applicable policy step, even when thresholds skip ordinals.
const steps = z
  .array(step)
  .min(1)
  .max(MAX_STEPS)
  .refine((chain) => chain.every((item, i) => item.stepOrder > (chain[i - 1]?.stepOrder ?? 0)));
const approval = z.union([
  z
    .strictObject({
      status: z.literal('PENDING'),
      currentStepOrder: step.shape.stepOrder,
      steps,
      terms,
    })
    .refine(({ currentStepOrder, steps: chain }) =>
      chain.some((item) => item.stepOrder === currentStepOrder),
    ),
  z.strictObject({
    status: z.enum(['APPROVED', 'REJECTED']),
    currentStepOrder: z.literal(null),
    steps,
    terms,
  }),
  z.strictObject({
    status: z.literal('APPROVED'),
    currentStepOrder: z.literal(null),
    steps,
    terms: terms.unwrap(),
    receipt: z.strictObject({
      purchaseOrderId: z.string().regex(/^PO_[0-7][0-9A-HJKMNP-TV-Z]{25}$/),
      approvalRequestId: z.string().regex(/^POA_[0-7][0-9A-HJKMNP-TV-Z]{25}$/),
      issuedAt: utcInstant,
    }),
  }),
]);
const approvals = z.strictObject({ items: z.array(approval) });

// A single panel value keeps receipt links distinct from an explicit request for all rounds.
export const APPROVAL_HISTORY = '1';
const receiptSelection = z.string().regex(/^[A-Za-z0-9_-]{43}$/u);
export type ApprovalRound = z.infer<typeof approval> & {
  requestNumber: number;
  receiptTag?: string;
};

// Only match against the freshly authorized, validated history. No receipt IDs or prices in URLs.
function issuedTermsTag(
  rfq: RfqDetail,
  item: Extract<z.infer<typeof approval>, { receipt: unknown }>,
): string {
  return createHmac('sha256', webServerEnv().WEB_SESSION_SECRET)
    .update(
      JSON.stringify(['rfq-issued-terms/v1', rfq.organizationId, rfq.id, item.receipt, item.terms]),
    )
    .digest('base64url');
}

export function canReadRfqApprovalStatus(session: WebSession, rfq: RfqDetail): boolean {
  return (
    rfqApprovalStatusRegistered() &&
    (rfq.status === 'EVALUATED' || rfq.status === 'AWARDED') &&
    rfqIdSchema.safeParse(rfq.id).success &&
    canRequestReview(session, rfq) &&
    !!tokenPerson(session.accessToken)?.platformUser
  );
}

export async function fetchRfqApprovalStatus(
  session: WebSession,
  rfq: RfqDetail,
  selection: unknown = APPROVAL_HISTORY,
): Promise<ReadResult<{ items: ApprovalRound[] }>> {
  if (!canReadRfqApprovalStatus(session, rfq)) return { kind: 'FORBIDDEN' };
  if (
    selection !== APPROVAL_HISTORY &&
    (rfq.status !== 'AWARDED' || !receiptSelection.safeParse(selection).success)
  )
    return { kind: 'NOT_FOUND' };
  try {
    const response = await callGateway<unknown>({
      baseUrl: webServerEnv().API_GATEWAY_URL,
      path: `/v1/rfqs/${encodeURIComponent(rfq.id)}/purchase-order-approvals`,
      credential: tenantCredential(session),
    });
    const parsed = approvals.safeParse(response.data);
    if (
      !parsed.success ||
      parsed.data.items.filter((item) => 'receipt' in item).length > 1 ||
      parsed.data.items.some((item) => {
        const snapshot = item.terms;
        if (!snapshot) return false;
        if (
          snapshot.rfqId !== rfq.id ||
          snapshot.supplierOrganizationId === rfq.organizationId ||
          snapshot.quantity !== rfq.totalQuantity
        )
          return true;
        if (!('receipt' in item)) return rfq.status === 'AWARDED';
        return (
          rfq.status !== 'AWARDED' ||
          snapshot.rfqVersion + 1 !== rfq.version ||
          !rfq.closedAt ||
          compareRfqInstants(item.receipt.issuedAt, rfq.closedAt) < 0
        );
      })
    )
      return { kind: 'MALFORMED', correlationId: response.correlationId };
    const items = parsed.data.items.map((item, index): ApprovalRound => ({
      ...item,
      requestNumber: parsed.data.items.length - index,
      ...('receipt' in item ? { receiptTag: issuedTermsTag(rfq, item) } : {}),
    }));
    if (selection === APPROVAL_HISTORY) return { kind: 'OK', data: { items } };
    const selected = items.find((item) => item.receiptTag === selection);
    if (!selected) return { kind: 'NOT_FOUND' };
    return { kind: 'OK', data: { items: [selected] } };
  } catch (error) {
    if (!(error instanceof GatewayRequestError)) throw error;
    if (error.status === 403 || error.status === 404) return { kind: 'FORBIDDEN' };
    return { kind: 'UNAVAILABLE', status: error.status, correlationId: error.correlationId };
  }
}
