import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { ID_PREFIXES, MAX_AMOUNT_MINOR, plainText, seedIdSchema } from '@rasta/contracts';
import { z } from 'zod';

import { toLatinDigits } from '@/lib/format';
import { BASELINE_FIELD, CSRF_FIELD } from '@/lib/form-fields';
import type { SessionRefusal } from '@/lib/session-refusal';
import { verifyCsrf } from './csrf';
import { demandReplayWindowSeconds } from './demand-replay';
import { utcInstant } from './instant';
import { canAccessQuotation } from './rfq-capability';
import { compareRfqInstants } from './rfq-instant';
import { rfqIdSchema } from './rfq-links';
import { fetchRfq, rfqLifecycleSchema, type RfqDetail } from './rfqs';
import { csrfMatches, type WebSession } from './session';
import { webServerEnv } from './env';
import { callGateway, GatewayRequestError } from './gateway';
import { actingOrganizationId, tenantCredential } from './session-organization';
import { signPayload, verifyPayload } from './signed-payload';
import { isBoundSubmissionId, mintSubmissionId } from './submission';
import { writeThroughGateway } from './write';

const PURPOSE = 'rfq-quotation';
const CORRELATION_ID = /^(?:[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}|COR-[A-Z0-9-]{1,64})$/;
const RETRYABLE_READ_STATUSES = new Set([408, 429]);

export function isQuotationCorrelationId(value: unknown): value is string {
  return typeof value === 'string' && CORRELATION_ID.test(value);
}

// procurement-service quotation/dto.ts, ADR-070 §4. Count canonical JSON, not UTF-16.
const MAX_BODY_BYTES = Math.floor((256 * 1024) / 3);
const MAX_TEXT = 2000;
const revision = z.number().int().positive().max(2_147_483_647);
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const receiptSchema = z.strictObject({
  quotationId: seedIdSchema(ID_PREFIXES.quotation),
  rfqId: rfqIdSchema,
  status: z.enum(['SUBMITTED', 'WITHDRAWN']),
  revision,
  receivedAt: utcInstant,
  contentCommitment: digest,
  receipt: digest,
  withdrawnAt: utcInstant.nullable(),
});
export type QuotationReceipt = z.infer<typeof receiptSchema>;

const baselineSchema = z.object({
  id: rfqIdSchema,
  terms: digest,
  issuedAt: z.number().int(),
  deadline: z.number().int(),
  submissionId: z.string(),
  previous: receiptSchema.nullable(),
});
export interface QuotationFields {
  csrfToken: string;
  baseline: string;
  totalQuantity: number;
}
export type QuotationRefusal = SessionRefusal | 'STALE_FORM' | 'STALE_RECEIPT' | 'WINDOW_CLOSED';
type Refused = { kind: 'REFUSED'; reason: QuotationRefusal };
const staleForm = { kind: 'REFUSED', reason: 'STALE_FORM' } as const;
const staleReceipt = { kind: 'REFUSED', reason: 'STALE_RECEIPT' } as const;
const closedWindow = { kind: 'REFUSED', reason: 'WINDOW_CLOSED' } as const;
const noSession = { kind: 'REFUSED', reason: 'NO_SESSION' } as const;
const unavailable = { kind: 'UNAVAILABLE' } as const;

export type QuotationResult =
  | { kind: 'CONFIRMED'; receipt: QuotationReceipt; next: QuotationFields | null }
  | { kind: 'UNAVAILABLE' | 'INVALID' | 'REJECTED' }
  | Refused
  | { kind: 'UNCONFIRMED'; correlationId: string };

function terms(rfq: RfqDetail): string {
  // The issuer cannot change the published criteria, quantity or deadline under a draft.
  return createHash('sha256').update(JSON.stringify(rfq)).digest('hex');
}

function open(rfq: RfqDetail, now: number): boolean {
  return (
    rfq.status === 'PUBLISHED' &&
    rfqLifecycleSchema.safeParse(rfq).success &&
    compareRfqInstants(rfq.issuedAt, new Date(now).toISOString()) <= 0 &&
    now < Date.parse(rfq.quotationClosingAt)
  );
}

// Called only with the authenticated, projected supplier detail.
export function mintQuotation(
  session: WebSession,
  rfq: RfqDetail,
  previous: QuotationReceipt | null = null,
): QuotationFields | null {
  const org = actingOrganizationId(session);
  const issuedAt = Date.now();
  if (
    !org ||
    org === rfq.organizationId ||
    !canAccessQuotation(session) ||
    !open(rfq, issuedAt) ||
    !validPrevious(previous, rfq)
  )
    return null;
  const ttl = demandReplayWindowSeconds();
  const deadline = Math.min(Date.parse(rfq.quotationClosingAt), issuedAt + ttl * 1000);
  const baseline = signPayload(
    session,
    PURPOSE,
    {
      id: rfq.id,
      terms: terms(rfq),
      issuedAt,
      deadline,
      previous,
      submissionId: mintSubmissionId(session),
    },
    ttl,
    issuedAt,
  );
  return { csrfToken: session.csrfToken, baseline, totalQuantity: rfq.totalQuantity };
}

const digits = z.string().transform(toLatinDigits);
const text = plainText()
  .overwrite((value) => value.replace(/\r\n?/g, '\n').normalize('NFC'))
  .refine((value) => value.length > 0 && Array.from(value).length <= MAX_TEXT);
const expected = digits
  .pipe(z.string().regex(/^[1-9][0-9]{0,9}$/))
  .transform(Number)
  .pipe(revision);
const price = digits.pipe(z.string().regex(/^[1-9][0-9]{0,18}$/));

function command(form: FormData, rfq: RfqDetail, previous: QuotationReceipt | null) {
  const operation = form.get('operation');
  const allowed = new Set([CSRF_FIELD, BASELINE_FIELD, 'operation']);
  let expectedRevision: number | undefined;
  if (operation === 'REVISE' || operation === 'WITHDRAW') {
    allowed.add('expectedRevision');
    const parsed = expected.safeParse(form.get('expectedRevision'));
    if (!parsed.success || (previous && parsed.data !== previous.revision)) return null;
    expectedRevision = parsed.data;
  } else if (operation !== 'NEW' || previous) return null;

  if (operation === 'WITHDRAW') allowed.add('confirm');
  else {
    allowed.add('unitPriceMinor');
    allowed.add('note');
    for (const { code } of rfq.criteria) allowed.add('answer.' + code);
  }
  for (const [name, value] of form) {
    if (typeof value !== 'string' || !allowed.delete(name)) return null;
  }
  if (operation === 'WITHDRAW') {
    return form.get('confirm') === 'yes' ? { withdraw: true, body: { expectedRevision } } : null;
  }
  const unit = price.safeParse(form.get('unitPriceMinor'));
  if (!unit.success || BigInt(unit.data) * BigInt(rfq.totalQuantity) > MAX_AMOUNT_MINOR)
    return null;
  const answers = [];
  for (const { code } of rfq.criteria) {
    const answer = text.safeParse(form.get('answer.' + code));
    if (!answer.success) return null;
    answers.push({ criterionCode: code, answer: answer.data });
  }
  const note = z
    .string()
    .trim()
    .transform((value) => value || undefined)
    .pipe(text.optional())
    .safeParse(form.get('note') ?? '');
  if (!note.success) return null;
  const body = {
    expectedRevision,
    content: { unitPriceMinor: unit.data, answers, note: note.data },
  };
  return Buffer.byteLength(JSON.stringify(body)) <= MAX_BODY_BYTES
    ? { withdraw: false, body }
    : null;
}

// Mirror procurement's response-only receipt-tag.ts protocol. Validate before
// projecting to UI state or minting a signed baseline. Never forward the tag.
function authenticatedReceipt(
  session: WebSession,
  rfq: RfqDetail,
  submission?: { id: string; body: NonNullable<ReturnType<typeof command>>['body'] },
): z.ZodType<QuotationReceipt> {
  const key = createHmac('sha256', session.accessToken).update('rfq-quotation-receipt:v1').digest();
  const body = submission?.body;
  const content = body && 'content' in body ? body.content : undefined;
  const operation = !body
    ? 'READ'
    : !content
      ? 'WITHDRAW'
      : body.expectedRevision === undefined
        ? 'NEW'
        : 'REVISE';
  return receiptSchema
    .extend({ receiptTag: digest })
    .refine(({ receiptTag, ...receipt }) => {
      const tuple = [
        rfq.organizationId,
        actingOrganizationId(session),
        rfq.id,
        operation,
        submission?.id,
        body?.expectedRevision,
        content?.unitPriceMinor,
        content?.answers.map(({ criterionCode, answer }) => [criterionCode, answer]),
        content?.note,
        receipt.quotationId,
        receipt.status,
        receipt.revision,
        receipt.receivedAt,
        receipt.contentCommitment,
        receipt.receipt,
        receipt.withdrawnAt,
      ];
      const expected = createHmac('sha256', key).update(JSON.stringify(tuple)).digest();
      const actual = Buffer.from(receiptTag, 'hex');
      return actual.length === expected.length && timingSafeEqual(actual, expected);
    }, 'Unverified quotation receipt')
    .transform((value) => ({
      quotationId: value.quotationId,
      rfqId: value.rfqId,
      status: value.status,
      revision: value.revision,
      receivedAt: value.receivedAt,
      contentCommitment: value.contentCommitment,
      receipt: value.receipt,
      withdrawnAt: value.withdrawnAt,
    }));
}

export interface QuotationSnapshot {
  receipt: QuotationReceipt | null;
  fields: QuotationFields | null;
}

type ReadUnavailable = { kind: 'UNAVAILABLE'; correlationId: string };
export type QuotationRead = QuotationSnapshot | ReadUnavailable | null;

export async function readQuotation(session: WebSession, rfq: RfqDetail): Promise<QuotationRead> {
  const snapshot = await readReceipt(session, rfq);
  if (!snapshot) return null;
  if ('kind' in snapshot) return snapshot.kind === 'UNAVAILABLE' ? snapshot : null;
  return { ...snapshot, fields: mintQuotation(session, rfq, snapshot.receipt) };
}

async function readReceipt(
  session: WebSession,
  rfq: RfqDetail,
): Promise<Pick<QuotationSnapshot, 'receipt'> | Refused | ReadUnavailable | null> {
  const org = actingOrganizationId(session);
  if (!org || org === rfq.organizationId || !canAccessQuotation(session)) return null;
  try {
    const { data } = await callGateway<unknown>({
      baseUrl: webServerEnv().API_GATEWAY_URL,
      path: '/v1/rfqs/' + encodeURIComponent(rfq.id) + '/quotations/mine',
      credential: tenantCredential(session),
    });
    if (data === undefined) return { receipt: null };
    const parsed = authenticatedReceipt(session, rfq).safeParse(data);
    if (!parsed.success || !validSnapshot(parsed.data, rfq)) return null;
    return { receipt: parsed.data };
  } catch (error) {
    if (error instanceof GatewayRequestError) {
      if (error.status === 401) return noSession;
      if (error.status === 403) return staleForm;
      const { status, correlationId } = error;
      const transient = RETRYABLE_READ_STATUSES.has(status) || (status >= 500 && status < 600);
      if (transient && isQuotationCorrelationId(correlationId))
        return { kind: 'UNAVAILABLE', correlationId };
      return null;
    }
    throw error;
  }
}

function validSnapshot(receipt: QuotationReceipt, rfq: RfqDetail): boolean {
  const { receivedAt, withdrawnAt } = receipt;
  if (
    receipt.rfqId !== rfq.id ||
    compareRfqInstants(receivedAt, rfq.issuedAt) < 0 ||
    compareRfqInstants(receivedAt, rfq.quotationClosingAt) >= 0
  )
    return false;
  return receipt.status === 'SUBMITTED'
    ? withdrawnAt === null
    : withdrawnAt !== null &&
        compareRfqInstants(withdrawnAt, receivedAt) >= 0 &&
        compareRfqInstants(withdrawnAt, rfq.quotationClosingAt) < 0;
}

// A signed form can outlive a change to the receipt validation rules.
function validPrevious(previous: QuotationReceipt | null, rfq: RfqDetail): boolean {
  return previous === null || (previous.status === 'SUBMITTED' && validSnapshot(previous, rfq));
}

// Withdrawal preserves the receipt, commitment and timestamp of the submitted revision.
function sameSubmission(previous: QuotationReceipt, receipt: QuotationReceipt): boolean {
  return (
    previous.receipt === receipt.receipt &&
    previous.contentCommitment === receipt.contentCommitment &&
    compareRfqInstants(previous.receivedAt, receipt.receivedAt) === 0
  );
}

function matches(
  receipt: QuotationReceipt,
  rfq: RfqDetail,
  previous: QuotationReceipt | null,
  withdraw: boolean,
  expectedRevision = 0,
): boolean {
  if (!validSnapshot(receipt, rfq) || (previous && previous.quotationId !== receipt.quotationId))
    return false;
  if (!withdraw)
    return (
      receipt.status === 'SUBMITTED' &&
      receipt.revision === expectedRevision + 1 &&
      (!previous ||
        (compareRfqInstants(receipt.receivedAt, previous.receivedAt) >= 0 &&
          previous.receipt !== receipt.receipt))
    );
  return (
    receipt.status === 'WITHDRAWN' &&
    receipt.revision === expectedRevision &&
    (!previous || sameSubmission(previous, receipt))
  );
}

function boundBaseline(
  session: WebSession,
  token: unknown,
  now: number,
): z.infer<typeof baselineSchema> | null {
  const stamp = verifyPayload(session, PURPOSE, token, baselineSchema, now);
  return stamp && isBoundSubmissionId(stamp.submissionId, session) ? stamp : null;
}

const checkSchema = z.strictObject({ baseline: z.string(), csrfToken: z.string().min(1) });
export type ReceiptCheck =
  | Refused
  | { kind: 'UNAVAILABLE' | 'ABSENT' }
  | { kind: 'UNCHANGED' | 'UPDATED'; receipt: QuotationReceipt };

function readFailure(
  result: Exclude<Awaited<ReturnType<typeof fetchRfq>>, { kind: 'OK' }>,
): Refused | typeof unavailable {
  if (result.kind === 'FORBIDDEN') return staleForm;
  if (result.kind === 'UNAVAILABLE' && result.status === 401) return noSession;
  return unavailable;
}

// A READ tag authenticates the supplier's record, never the held command. The signed
// baseline can still identify the RFQ after closing, without extending the write window.
export async function checkReceipt(session: WebSession, input: unknown): Promise<ReceiptCheck> {
  const request = checkSchema.safeParse(input);
  if (!request.success) return unavailable;
  if (!csrfMatches(session.csrfToken, request.data.csrfToken)) return staleForm;
  const stamp = boundBaseline(session, request.data.baseline, Date.now());
  if (!stamp || !canAccessQuotation(session)) return staleForm;
  const detail = await fetchRfq(session, stamp.id, 'SUPPLIER');
  if (detail.kind !== 'OK') return readFailure(detail);
  if (!validPrevious(stamp.previous, detail.data)) return unavailable;
  const snapshot = await readReceipt(session, detail.data);
  if (!snapshot) return unavailable;
  if ('kind' in snapshot) return snapshot.kind === 'REFUSED' ? snapshot : unavailable;
  const { receipt } = snapshot;
  const { previous } = stamp;
  if (!receipt) return previous ? unavailable : { kind: 'ABSENT' };
  if (!previous) return { kind: 'UPDATED', receipt };
  if (
    receipt.quotationId !== previous.quotationId ||
    receipt.revision < previous.revision ||
    compareRfqInstants(receipt.receivedAt, previous.receivedAt) < 0
  )
    return unavailable;
  if (receipt.revision === previous.revision) {
    if (!sameSubmission(previous, receipt)) return unavailable;
    if (receipt.status === 'SUBMITTED') return { kind: 'UNCHANGED', receipt };
  } else if (receipt.receipt === previous.receipt) return unavailable;
  return { kind: 'UPDATED', receipt };
}

export async function writeQuotation(
  session: WebSession,
  form: FormData,
): Promise<QuotationResult> {
  const now = Date.now();
  if (
    form.getAll(CSRF_FIELD).length !== 1 ||
    !verifyCsrf(session, form).ok ||
    form.getAll(BASELINE_FIELD).length !== 1
  )
    return staleForm;
  const stamp = boundBaseline(session, form.get(BASELINE_FIELD), now);
  if (!stamp || !canAccessQuotation(session)) return staleForm;
  const replayDeadline = Math.min(
    stamp.deadline,
    stamp.issuedAt + demandReplayWindowSeconds() * 1000,
  );
  if (now >= replayDeadline) return closedWindow;

  // Check current roles and invitation again. Procurement still owns the locked clock and CAS.
  const read = await fetchRfq(session, stamp.id, 'SUPPLIER');
  if (read.kind !== 'OK') return readFailure(read);
  if (read.data.status !== 'PUBLISHED' || Date.now() >= replayDeadline) return closedWindow;
  if (
    !open(read.data, Date.now()) ||
    terms(read.data) !== stamp.terms ||
    !validPrevious(stamp.previous, read.data)
  )
    return { kind: 'UNAVAILABLE' };
  const request = command(form, read.data, stamp.previous);
  if (!request) return { kind: 'INVALID' };
  if (Date.now() >= replayDeadline) return closedWindow;
  const result = await writeThroughGateway(session, {
    path: `/v1/rfqs/${encodeURIComponent(stamp.id)}/quotations/mine${request.withdraw ? '/withdraw' : ''}`,
    method: request.withdraw ? 'POST' : 'PUT',
    body: request.body,
    submissionId: stamp.submissionId,
    replayDeadline,
    schema: authenticatedReceipt(session, read.data, {
      id: stamp.submissionId,
      body: request.body,
    }).refine((value) =>
      matches(value, read.data, stamp.previous, request.withdraw, request.body.expectedRevision),
    ),
    mapping: {
      paths: {},
      byCode: { OPTIMISTIC_LOCK_FAILED: staleReceipt.reason },
      byDetailCode: {
        QUOTATION_NOT_SUBMITTED: staleReceipt.reason,
        QUOTATION_WINDOW_CLOSED: closedWindow.reason,
      },
      fallback: 'درخواست پذیرفته نشد.',
    },
  });
  // Never return a problem document, echoed field, raw transport error or unverified receipt.
  switch (result.kind) {
    case 'CREATED':
      return {
        kind: 'CONFIRMED',
        receipt: result.data,
        next: mintQuotation(session, read.data, result.data),
      };
    case 'UNKNOWN_OUTCOME':
    case 'IN_PROGRESS':
      return { kind: 'UNCONFIRMED', correlationId: result.correlationId };
    case 'INVALID':
      if (result.message === staleReceipt.reason) return staleReceipt;
      return result.message === closedWindow.reason ? closedWindow : { kind: 'REJECTED' };
    case 'FORBIDDEN':
      return staleForm;
    case 'UNAVAILABLE':
      if (result.replayWindowClosed) return closedWindow;
      return result.status === 401 ? noSession : unavailable;
    default:
      return unavailable;
  }
}
