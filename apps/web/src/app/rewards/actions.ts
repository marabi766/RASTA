'use server';

import { notFound, redirect } from 'next/navigation';
import { CSRF_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
import type { SessionRefusal } from '@/lib/session-refusal';
import { verifyCsrf } from '@/server/csrf';
import { currentSession, missingSessionReason } from '@/server/current-session';
import { pageHref } from '@/server/page-context';
import {
  fetchMyIssuanceRevocations,
  readIssuanceReceipt,
  readIssuanceReceipts,
  readIssuanceStatement,
  readPendingRefund,
  readPostedRefund,
  readPostedRefundStatement,
  readPurchaseHistory,
  readPurchaseReceipt,
  readPurchaseReceipts,
  readPurchaseReversalReceipts,
  readPurchaseReversalStatement,
  readUnpostedRefund,
  type PendingRefundResult,
  type PostedRefundResult,
  type UnpostedRefundResult,
  type HistoryReadFailure,
  type PurchaseHistoryResult,
  type IssuanceLookupResult,
  type IssuanceOutcomesResult,
  type IssuanceReceiptResult,
  type IssuanceReceiptsResult,
  type IssuanceRevocationsResult,
  type IssuanceStatementResult,
  type IssuanceStatementsResult,
  lookupHistoryPurchase,
  lookupIssuance,
  lookupPurchase,
  lookupPurchaseDetails,
  lookupPurchaseEvaluations,
  lookupPurchaseOutcome,
  lookupPurchaseReversal,
  lookupPurchaseReversalDetails,
  lookupPurchaseReversals,
  lookupPurchaseStatement,
  type PurchaseDetailsResult,
  type PurchaseEvaluationsResult,
  type PurchaseLookupIntent,
  type PurchaseLookupResult,
  type PurchaseOutcomesResult,
  type PurchaseReceiptResult,
  type PurchaseReceiptsResult,
  type PurchaseReversalDetailsResult,
  type PurchaseReversalStatementResult,
  type PurchaseReversalResult,
  type PurchaseReversalsResult,
  type PurchaseStatementIntent,
  type PurchaseStatementResult,
  type PurchaseStatementsResult,
  PURCHASE_HISTORY,
  readEvaluationStatement,
  readGrantStatement,
  readPurchaseReturn,
  recheckPurchase,
  refreshHistoryOutcomes,
  refreshHistoryStatement,
  refreshHistoryStatements,
  refreshIssuanceOutcomes,
  refreshIssuanceStatements,
  rewardsEnabled,
} from '@/server/rewards';
import type { WebSession } from '@/server/session';
import { sessionOrganization } from '@/server/session-organization';
import { isBoundSubmissionId } from '@/server/submission';

const purchasePath = '/rewards#recent-grants';

export async function submitHistoryPurchaseLookup(
  form: FormData,
): Promise<
  { kind: 'found'; href: string } | HistoryReadFailure | { kind: 'REFUSED'; reason: SessionRefusal }
> {
  const session = await currentSession();
  if (!session) return { kind: 'REFUSED', reason: await missingSessionReason() };
  const result = await lookupHistoryPurchase(session, form);
  if ('kind' in result) return result;
  return {
    kind: 'found',
    href: pageHref(session, purchasePath, { history: PURCHASE_HISTORY, ...result }),
  };
}

export async function submitPurchaseStatementRefresh(
  form: FormData,
  mode: 'posted',
): Promise<PurchaseReversalStatementActionResult>;
export async function submitPurchaseStatementRefresh(
  form: FormData,
): Promise<PurchaseStatementResult | { kind: 'REFUSED'; reason: SessionRefusal }>;
export async function submitPurchaseStatementRefresh(
  form: FormData,
  mode?: 'posted',
): Promise<PurchaseStatementResult | PurchaseReversalStatementActionResult> {
  const session = await currentSession();
  if (!session) return { kind: 'REFUSED', reason: await missingSessionReason() };
  if (mode !== undefined && mode !== 'posted') return { kind: 'invalid' };
  if (
    mode === undefined &&
    (!(form instanceof FormData) ||
      (!form.has('evaluationHandle') && !form.has('grantHandle') && !form.has('statementHandle')))
  )
    return refreshHistoryStatement(session, form);
  if (!boundLookupForm(session, form)) return { kind: 'forbidden' };
  const [field, allowed, read] =
    mode === 'posted'
      ? (['refundRef', refundFields, readPostedRefundStatement] as const)
      : form.has('grantHandle')
        ? (['grantHandle', purchaseDetailFields, readGrantStatement] as const)
        : (['evaluationHandle', evaluationFields, readEvaluationStatement] as const);
  const sources = form.getAll(field);
  const statements = form.getAll('statementHandle');
  if (
    sources.length !== 1 ||
    typeof sources[0] !== 'string' ||
    statements.length !== 1 ||
    typeof statements[0] !== 'string' ||
    Array.from(form.keys()).some((field) => !allowed.has(field) && field !== 'statementHandle')
  )
    return { kind: 'invalid' };
  return read(session, sources[0], statements[0]);
}

export async function submitPurchaseStatements(
  form: FormData,
): Promise<PurchaseStatementsResult | { kind: 'REFUSED'; reason: SessionRefusal }> {
  const session = await currentSession();
  if (!session) return { kind: 'REFUSED', reason: await missingSessionReason() };
  return refreshHistoryStatements(session, form);
}

export async function submitPurchaseOutcomes(
  form: FormData,
): Promise<PurchaseOutcomesResult | { kind: 'REFUSED'; reason: SessionRefusal }> {
  const session = await currentSession();
  if (!session) return { kind: 'REFUSED', reason: await missingSessionReason() };
  return refreshHistoryOutcomes(session, form);
}

function boundLookupForm(session: WebSession, form: FormData): boolean {
  return (
    form instanceof FormData &&
    [CSRF_FIELD, SUBMISSION_FIELD].every((field) => form.getAll(field).length === 1) &&
    verifyCsrf(session, form).ok &&
    isBoundSubmissionId(form.get(SUBMISSION_FIELD), session)
  );
}

export type UnpostedRefundActionResult =
  UnpostedRefundResult | { kind: 'REFUSED'; reason: SessionRefusal };
export type PendingRefundActionResult =
  PendingRefundResult | { kind: 'REFUSED'; reason: SessionRefusal };
export type PostedRefundActionResult =
  PostedRefundResult | { kind: 'REFUSED'; reason: SessionRefusal };

const refundFields = new Set<string>([CSRF_FIELD, SUBMISSION_FIELD, 'refundRef']);

async function submitRefund<T>(
  form: FormData,
  read: (session: WebSession, reference: string) => Promise<T>,
): Promise<T | { kind: 'forbidden' } | { kind: 'REFUSED'; reason: SessionRefusal }> {
  const session = await currentSession();
  if (!session) return { kind: 'REFUSED', reason: await missingSessionReason() };
  if (!boundLookupForm(session, form)) return { kind: 'forbidden' };
  const references = form.getAll('refundRef');
  if (
    references.length !== 1 ||
    typeof references[0] !== 'string' ||
    Array.from(form.keys()).some((field) => !refundFields.has(field))
  )
    return { kind: 'forbidden' };
  return read(session, references[0]);
}

export async function submitUnpostedRefund(form: FormData): Promise<UnpostedRefundActionResult> {
  return submitRefund(form, readUnpostedRefund);
}

export async function submitPendingRefund(form: FormData): Promise<PendingRefundActionResult> {
  return submitRefund(form, readPendingRefund);
}

export async function submitPostedRefund(form: FormData): Promise<PostedRefundActionResult> {
  return submitRefund(form, readPostedRefund);
}

export type PurchaseDetailsActionResult =
  PurchaseDetailsResult | { kind: 'REFUSED'; reason: SessionRefusal };

const purchaseDetailFields = new Set<string>([CSRF_FIELD, SUBMISSION_FIELD, 'grantHandle']);

export async function submitPurchaseDetails(form: FormData): Promise<PurchaseDetailsActionResult> {
  const session = await currentSession();
  if (!session) return { kind: 'REFUSED', reason: await missingSessionReason() };
  if (!boundLookupForm(session, form)) return { kind: 'forbidden' };
  if (Array.from(form.keys()).some((field) => !purchaseDetailFields.has(field)))
    return { kind: 'invalid' };
  return lookupPurchaseDetails(session, form.getAll('grantHandle'));
}

export type PurchaseReceiptActionResult =
  PurchaseReceiptResult | { kind: 'REFUSED'; reason: SessionRefusal };
export type PurchaseReceiptsActionResult =
  PurchaseReceiptsResult | { kind: 'REFUSED'; reason: SessionRefusal };

const reversalReferenceField = 'reversalId';
const reversalFields = new Set<string>([CSRF_FIELD, SUBMISSION_FIELD, reversalReferenceField]);
const receiptFields = new Set<string>([CSRF_FIELD, SUBMISSION_FIELD, 'receiptHandle']);

function receiptReference(form: FormData, byReversal: boolean): string | undefined {
  const fields = byReversal ? reversalFields : receiptFields;
  const references = form.getAll(byReversal ? reversalReferenceField : 'receiptHandle');
  if (
    references.length !== 1 ||
    typeof references[0] !== 'string' ||
    Array.from(form.keys()).some((field) => !fields.has(field))
  )
    return undefined;
  return references[0];
}

export async function submitPurchaseReceipt(form: FormData): Promise<PurchaseReceiptActionResult> {
  const session = await currentSession();
  if (!session) return { kind: 'REFUSED', reason: await missingSessionReason() };
  if (!boundLookupForm(session, form)) return { kind: 'forbidden' };
  const byReversal = form.has(reversalReferenceField);
  const reference = receiptReference(form, byReversal);
  if (reference === undefined) return { kind: 'invalid' };
  return readPurchaseReceipt(session, byReversal ? { reversalId: reference } : reference);
}

export async function submitPurchaseReceipts(
  form: FormData,
  selection: number[][] | 'reversals',
): Promise<PurchaseReceiptsActionResult> {
  const session = await currentSession();
  if (!session) return { kind: 'REFUSED', reason: await missingSessionReason() };
  if (!boundLookupForm(session, form)) return { kind: 'forbidden' };
  const reference = receiptReference(form, false);
  if (reference === undefined) return { kind: 'invalid' };
  return selection === 'reversals'
    ? readPurchaseReversalReceipts(session, reference)
    : readPurchaseReceipts(session, reference, selection);
}

export type PurchaseEvaluationsActionResult =
  PurchaseEvaluationsResult | { kind: 'REFUSED'; reason: SessionRefusal };

const evaluationFields = new Set<string>([CSRF_FIELD, SUBMISSION_FIELD, 'evaluationHandle']);

export async function submitPurchaseEvaluations(
  form: FormData,
): Promise<PurchaseEvaluationsActionResult> {
  const session = await currentSession();
  if (!session) return { kind: 'REFUSED', reason: await missingSessionReason() };
  if (!boundLookupForm(session, form)) return { kind: 'forbidden' };
  if (Array.from(form.keys()).some((field) => !evaluationFields.has(field)))
    return { kind: 'invalid' };
  return lookupPurchaseEvaluations(session, form.getAll('evaluationHandle'));
}

export type PurchaseReversalLookupActionResult =
  PurchaseReversalResult | { kind: 'REFUSED'; reason: SessionRefusal };

// Rechecks submit only the reference and proofs. Both inclusion flags belong to the server.
export async function submitPurchaseReversalLookup(
  form: FormData,
): Promise<PurchaseReversalLookupActionResult> {
  const session = await currentSession();
  if (!session) return { kind: 'REFUSED', reason: await missingSessionReason() };
  if (!boundLookupForm(session, form)) return { kind: 'forbidden' };
  const references = form.getAll(reversalReferenceField);
  if (
    references.length !== 1 ||
    typeof references[0] !== 'string' ||
    Array.from(form.keys()).some((field) => !reversalFields.has(field))
  )
    return { kind: 'invalid' };
  return lookupPurchaseReversal(session, references[0]);
}

export type PurchaseReversalsActionResult =
  PurchaseReversalsResult | { kind: 'REFUSED'; reason: SessionRefusal };

const reversalBatchFields = new Set<string>([
  CSRF_FIELD,
  SUBMISSION_FIELD,
  'reversalIds',
  'reversalRef',
]);

export async function submitPurchaseReversalLookups(
  form: FormData,
): Promise<PurchaseReversalsActionResult> {
  const session = await currentSession();
  if (!session) return { kind: 'REFUSED', reason: await missingSessionReason() };
  if (!boundLookupForm(session, form)) return { kind: 'forbidden' };
  if (Array.from(form.keys()).some((field) => !reversalBatchFields.has(field)))
    return { kind: 'invalid' };
  const ids = form.getAll('reversalIds');
  const references = form.getAll('reversalRef');
  if (!ids.length) return lookupPurchaseReversals(session, { references });
  if (references.length || ids.length !== 1 || typeof ids[0] !== 'string')
    return { kind: 'invalid' };
  return lookupPurchaseReversals(session, { ids: ids[0] });
}

export type PurchaseReversalDetailsActionResult =
  PurchaseReversalDetailsResult | { kind: 'REFUSED'; reason: SessionRefusal };

export type PurchaseReversalStatementActionResult =
  PurchaseReversalStatementResult | { kind: 'REFUSED'; reason: SessionRefusal };

const reversalDetailFields = new Set([CSRF_FIELD, SUBMISSION_FIELD, 'reversalDetailRef']);

export async function submitPurchaseReversalDetails(
  form: FormData,
  mode: 'statement',
): Promise<PurchaseReversalStatementActionResult>;
export async function submitPurchaseReversalDetails(
  form: FormData,
): Promise<PurchaseReversalDetailsActionResult>;
export async function submitPurchaseReversalDetails(
  form: FormData,
  mode?: 'statement',
): Promise<PurchaseReversalDetailsActionResult | PurchaseReversalStatementActionResult> {
  const session = await currentSession();
  if (!session) return { kind: 'REFUSED', reason: await missingSessionReason() };
  if (!boundLookupForm(session, form)) return { kind: 'forbidden' };
  const references = form.getAll('reversalDetailRef');
  if (mode === undefined) {
    if (Array.from(form.keys()).some((field) => !reversalDetailFields.has(field)))
      return { kind: 'invalid' };
    return lookupPurchaseReversalDetails(session, references);
  }
  const pages = form.getAll('statementContinuation');
  if (
    mode !== 'statement' ||
    references.length !== 1 ||
    typeof references[0] !== 'string' ||
    pages.length > 1 ||
    (pages[0] !== undefined && typeof pages[0] !== 'string') ||
    Array.from(form.keys()).some(
      (field) => !reversalDetailFields.has(field) && field !== 'statementContinuation',
    )
  )
    return { kind: 'invalid' };
  return readPurchaseReversalStatement(session, references[0], pages[0]);
}

export type IssuanceRevocationsActionResult =
  IssuanceRevocationsResult | { kind: 'REFUSED'; reason: SessionRefusal };

const revocationFields = new Set([
  CSRF_FIELD,
  SUBMISSION_FIELD,
  'issuanceScope',
  'revocationPage',
  'revocationView',
]);

export async function submitIssuanceRevocations(
  form: FormData,
): Promise<IssuanceRevocationsActionResult> {
  const session = await currentSession();
  if (!session) return { kind: 'REFUSED', reason: await missingSessionReason() };
  if (
    !boundLookupForm(session, form) ||
    form.getAll('issuanceScope').length !== 1 ||
    form.getAll('revocationPage').length > 1 ||
    form.getAll('revocationView').length > 1 ||
    Array.from(form.keys()).some((field) => !revocationFields.has(field))
  )
    return { kind: 'forbidden' };
  const scope = form.get('issuanceScope');
  const page = form.get('revocationPage') ?? undefined;
  const view = form.get('revocationView');
  return view === null
    ? fetchMyIssuanceRevocations(session, scope, page)
    : fetchMyIssuanceRevocations(session, scope, page, view);
}

export type IssuanceOutcomesActionResult =
  IssuanceOutcomesResult | { kind: 'REFUSED'; reason: SessionRefusal };

const issuanceRecheckFields = new Set([CSRF_FIELD, SUBMISSION_FIELD, 'recheckRef']);
const issuanceHandoffFields = new Set([CSRF_FIELD, SUBMISSION_FIELD, 'handoffRef']);

function policyRecheck(
  session: WebSession,
  form: FormData,
): { recheckRef: unknown; handoffSubmission: string } | null {
  const handoffSubmission = form.get(SUBMISSION_FIELD);
  if (
    !boundLookupForm(session, form) ||
    typeof handoffSubmission !== 'string' ||
    form.getAll('handoffRef').length !== 1 ||
    Array.from(form.keys()).some((field) => !issuanceHandoffFields.has(field))
  )
    return null;
  return { recheckRef: form.get('handoffRef'), handoffSubmission };
}

function boundIssuanceRecheck(session: WebSession, form: FormData): boolean {
  return (
    boundLookupForm(session, form) &&
    Array.from(form.keys()).every((field) => issuanceRecheckFields.has(field))
  );
}

export async function submitIssuanceOutcomes(
  form: FormData,
): Promise<IssuanceOutcomesActionResult> {
  const session = await currentSession();
  if (!session) return { kind: 'REFUSED', reason: await missingSessionReason() };
  if (!boundIssuanceRecheck(session, form)) return { kind: 'forbidden' };
  return refreshIssuanceOutcomes(session, form.getAll('recheckRef'));
}

export type IssuanceStatementActionResult =
  IssuanceStatementResult | { kind: 'REFUSED'; reason: SessionRefusal };

export type IssuanceStatementsActionResult =
  IssuanceStatementsResult | { kind: 'REFUSED'; reason: SessionRefusal };

export async function submitIssuanceStatements(
  form: FormData,
): Promise<IssuanceStatementsActionResult>;
export async function submitIssuanceStatements(
  form: FormData,
  mode: 'single',
): Promise<IssuanceStatementActionResult>;
export async function submitIssuanceStatements(
  form: FormData,
  mode?: 'single',
): Promise<IssuanceStatementsActionResult | IssuanceStatementActionResult> {
  const session = await currentSession();
  if (!session) return { kind: 'REFUSED', reason: await missingSessionReason() };
  if (form instanceof FormData && form.has('handoffRef')) {
    const target = policyRecheck(session, form);
    return target && mode === 'single'
      ? readIssuanceStatement(session, target.recheckRef, target.handoffSubmission)
      : { kind: 'forbidden' };
  }
  if (!boundIssuanceRecheck(session, form)) return { kind: 'forbidden' };
  const references = form.getAll('recheckRef');
  if (mode === undefined) return refreshIssuanceStatements(session, references);
  if (mode !== 'single' || references.length !== 1) return { kind: 'forbidden' };
  return readIssuanceStatement(session, references[0]);
}

export type IssuanceReceiptActionResult =
  IssuanceReceiptResult | { kind: 'REFUSED'; reason: SessionRefusal };

export type IssuanceReceiptsActionResult =
  IssuanceReceiptsResult | { kind: 'REFUSED'; reason: SessionRefusal };

export async function submitIssuanceReceipt(form: FormData): Promise<IssuanceReceiptActionResult>;
export async function submitIssuanceReceipt(
  form: FormData,
  mode: 'reviewed',
): Promise<IssuanceReceiptsActionResult>;
export async function submitIssuanceReceipt(
  form: FormData,
  mode?: 'reviewed',
): Promise<IssuanceReceiptActionResult | IssuanceReceiptsActionResult> {
  const session = await currentSession();
  if (!session) return { kind: 'REFUSED', reason: await missingSessionReason() };
  if (form instanceof FormData && form.has('handoffRef')) {
    const target = policyRecheck(session, form);
    return target && mode === undefined
      ? readIssuanceReceipt(session, target.recheckRef, target.handoffSubmission)
      : { kind: 'forbidden' };
  }
  if (!boundIssuanceRecheck(session, form)) return { kind: 'forbidden' };
  const references = form.getAll('recheckRef');
  if (mode === 'reviewed') return readIssuanceReceipts(session, references);
  if (mode !== undefined || references.length !== 1) return { kind: 'forbidden' };
  return readIssuanceReceipt(session, references[0]);
}

export type IssuanceLookupActionResult =
  IssuanceLookupResult | { kind: 'REFUSED'; reason: SessionRefusal };

export async function submitIssuanceLookup(form: FormData): Promise<IssuanceLookupActionResult> {
  const session = await currentSession();
  if (!session) return { kind: 'REFUSED', reason: await missingSessionReason() };
  if (form instanceof FormData && form.has('handoffRef')) {
    const target = policyRecheck(session, form);
    return target ? lookupIssuance(session, target) : { kind: 'forbidden' };
  }
  if (!boundLookupForm(session, form)) return { kind: 'forbidden' };
  const references = form.getAll('issuanceReference');
  const rechecks = form.getAll('recheckRef');
  if (references.length + rechecks.length !== 1) return { kind: 'invalid' };
  // The owner supplies both the award and any retained revocation. Forward only the target.
  return lookupIssuance(
    session,
    rechecks.length ? { recheckRef: rechecks[0] } : { reference: references[0] },
  );
}

type PurchaseLookupRefusal = { kind: 'REFUSED'; reason: 'SESSION_UNAVAILABLE' };
export type PurchaseLookupActionResult = PurchaseLookupResult | PurchaseLookupRefusal;

export async function findPurchasePoints(
  form: FormData,
  intent: PurchaseStatementIntent,
): Promise<PurchaseStatementResult | PurchaseLookupRefusal>;
export async function findPurchasePoints(
  form: FormData,
  intent: PurchaseLookupIntent,
): Promise<PurchaseLookupActionResult>;
export async function findPurchasePoints(form: FormData): Promise<void>;
export async function findPurchasePoints(
  form: FormData,
  intent?: PurchaseLookupIntent,
): Promise<void | PurchaseLookupActionResult> {
  if (!rewardsEnabled()) notFound();
  const session = await currentSession();
  if (!session) {
    if (intent !== undefined) {
      const reason = await missingSessionReason();
      if (reason === 'SESSION_UNAVAILABLE') return { kind: 'REFUSED', reason };
    }
    redirect('/login?returnTo=/rewards');
  }
  if (!sessionOrganization(session)) notFound();
  const history = PURCHASE_HISTORY;
  const returns = form instanceof FormData ? form.getAll('purchaseReturn') : [];
  const [token] = returns;
  const purchaseReturn =
    returns.length === 1 && typeof token === 'string' && readPurchaseReturn(session, token)
      ? token
      : undefined;
  if (
    !(form instanceof FormData) ||
    (returns.length > 0 && (!purchaseReturn || intent !== undefined || form.has('recheck'))) ||
    (intent !== undefined &&
      ((intent !== 'statement' && intent !== 'breakdown' && intent !== 'outcome') ||
        form.has('recheck'))) ||
    [CSRF_FIELD, SUBMISSION_FIELD].some((field) => form.getAll(field).length !== 1) ||
    form.getAll('orderId').length + form.getAll('recheck').length !== 1 ||
    !verifyCsrf(session, form).ok ||
    !isBoundSubmissionId(form.get(SUBMISSION_FIELD), session)
  ) {
    redirect(pageHref(session, purchasePath, { history, purchaseReturn, lookup: 'stale' }));
  }
  if (intent === 'outcome') return lookupPurchaseOutcome(session, form.get('orderId'));
  if (intent !== undefined) return lookupPurchaseStatement(session, form.get('orderId'), intent);
  const result = form.has('recheck')
    ? await recheckPurchase(session, form.get('recheck'))
    : await lookupPurchase(session, form.get('orderId'));
  redirect(pageHref(session, purchasePath, { history, purchaseReturn, ...result }));
}

export async function purchaseHistoryAction(form: FormData): Promise<PurchaseHistoryResult> {
  return readPurchaseHistory(form);
}
