'use server';

import { notFound, redirect } from 'next/navigation';
import { CSRF_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
import { verifyCsrf } from '@/server/csrf';
import { currentSession } from '@/server/current-session';
import { pageHref } from '@/server/page-context';
import {
  lookupPurchase,
  lookupPurchaseStatement,
  type PurchaseStatementResult,
  PURCHASE_HISTORY,
  recheckPurchase,
  rewardsEnabled,
} from '@/server/rewards';
import { sessionOrganization } from '@/server/session-organization';
import { isBoundSubmissionId } from '@/server/submission';

export async function findPurchasePoints(
  form: FormData,
  intent: 'statement',
): Promise<PurchaseStatementResult>;
export async function findPurchasePoints(form: FormData): Promise<void>;
export async function findPurchasePoints(
  form: FormData,
  intent?: 'statement',
): Promise<void | PurchaseStatementResult> {
  if (!rewardsEnabled()) notFound();
  const session = await currentSession();
  if (!session) redirect('/login?returnTo=/rewards');
  if (!sessionOrganization(session)) notFound();
  const path = '/rewards#recent-grants';
  const history = PURCHASE_HISTORY;
  if (
    !(form instanceof FormData) ||
    (intent !== undefined && (intent !== 'statement' || form.has('recheck'))) ||
    [CSRF_FIELD, SUBMISSION_FIELD].some((field) => form.getAll(field).length !== 1) ||
    form.getAll('orderId').length + form.getAll('recheck').length !== 1 ||
    !verifyCsrf(session, form).ok ||
    !isBoundSubmissionId(form.get(SUBMISSION_FIELD), session)
  ) {
    redirect(pageHref(session, path, { history, lookup: 'stale' }));
  }
  if (intent === 'statement') return lookupPurchaseStatement(session, form.get('orderId'));
  const result = form.has('recheck')
    ? await recheckPurchase(session, form.get('recheck'))
    : await lookupPurchase(session, form.get('orderId'));
  redirect(pageHref(session, path, { history, ...result }));
}
