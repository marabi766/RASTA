'use server';

import { z } from 'zod';
import { CONTEXT_PARAM } from '@/lib/page-context';
import type { SessionRefusal } from '@/lib/session-refusal';
import { CSRF_FIELD, verifyCsrf } from '@/server/csrf';
import { currentSession, missingSessionReason } from '@/server/current-session';
import { pageParamsWithContext } from '@/server/page-context';
import {
  decideApproval,
  decisionTransport,
  reviewForDecision,
  type DecisionResult,
  type ReviewResult,
} from '@/server/rfq-approver-decision';
import { INBOX_PATH, readApproverInbox } from '@/server/rfq-approver-inbox';
import { sessionAuthority } from '@/server/session-organization';

const PAGE_LIMIT = 3;
const MAX_HREF_LENGTH = 2048;
const MAX_BUYER_LENGTH = 52;
const MAX_RFQ_LENGTH = 30;
const fragment = z.string().regex(/^[A-Z0-9_-]*$/);
const search = z.strictObject({
  [CSRF_FIELD]: z.string(),
  href: z
    .string()
    .max(MAX_HREF_LENGTH)
    .startsWith(INBOX_PATH + '?'),
  buyer: fragment.max(MAX_BUYER_LENGTH),
  rfq: fragment.max(MAX_RFQ_LENGTH),
});

export type MatchResult =
  | { kind: 'REFUSED'; reason: SessionRefusal }
  | { kind: 'EXPIRED' | 'END' | 'INVALID' }
  | { kind: 'MORE' | 'UNAVAILABLE'; nextHref: string }
  | {
      kind: 'FOUND';
      nextHref: string | null;
      matches: { buyerId: string; rfqId: string; approvalId: string; refreshHref: string }[];
    };

export async function submitNextMatch(form: FormData): Promise<MatchResult> {
  const session = await currentSession();
  if (!session) return { kind: 'REFUSED', reason: await missingSessionReason() };
  if (!sessionAuthority(session)?.organizationId) return { kind: 'EXPIRED' };
  if (!(form instanceof FormData) || !verifyCsrf(session, form).ok) return { kind: 'EXPIRED' };
  const input = search.safeParse(Object.fromEntries(form));
  if (!input.success || [...form.keys()].length !== Object.keys(search.shape).length)
    return { kind: 'INVALID' };
  const { buyer, rfq } = input.data;
  if (!buyer && !rfq) return { kind: 'INVALID' };

  // Only the inbox reader may open a position or choose the gateway request.
  let nextHref = input.data.href;
  for (let count = 0; count < PAGE_LIMIT; count++) {
    const query = new URLSearchParams(nextHref.slice(INBOX_PATH.length + 1));
    if (query.size !== 2 || !query.has(CONTEXT_PARAM) || !query.get('cursor'))
      return { kind: 'EXPIRED' };
    const context = await pageParamsWithContext(session, Object.fromEntries(query));
    if (context.kind !== 'valid') return { kind: 'EXPIRED' };
    const page = await readApproverInbox(session, context);
    if (page.kind === 'UNAVAILABLE') return { kind: 'UNAVAILABLE', nextHref };
    if (page.kind !== 'OK') return { kind: 'EXPIRED' };
    const matches = page.items
      .filter(({ terms }) => terms.organizationId.includes(buyer) && terms.rfqId.includes(rfq))
      .map(({ terms, approvalId, refreshHref }) => ({
        buyerId: terms.organizationId,
        rfqId: terms.rfqId,
        approvalId,
        refreshHref,
      }));
    if (matches.length) return { kind: 'FOUND', matches, nextHref: page.nextHref };
    if (!page.nextHref) return { kind: 'END' };
    nextHref = page.nextHref;
  }
  return { kind: 'MORE', nextHref };
}

export async function submitReview(form: FormData): Promise<ReviewResult> {
  const session = await currentSession();
  if (!session) return { kind: 'REFUSED', reason: await missingSessionReason() };
  return reviewForDecision(session, form, decisionTransport());
}

async function decision(form: FormData, mode: 'DECIDE' | 'RECEIPT'): Promise<DecisionResult> {
  const session = await currentSession();
  if (!session) return { kind: 'REFUSED', reason: await missingSessionReason() };
  return decideApproval(session, form, mode, decisionTransport());
}

export async function submitDecision(form: FormData): Promise<DecisionResult> {
  return decision(form, 'DECIDE');
}

export async function submitDecisionReceipt(form: FormData): Promise<DecisionResult> {
  return decision(form, 'RECEIPT');
}
