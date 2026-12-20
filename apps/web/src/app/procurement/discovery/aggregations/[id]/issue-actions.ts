'use server';

import { organizationIdSchema } from '@rasta/contracts';
import { z } from 'zod';
import { BASELINE_FIELD, CSRF_FIELD } from '@/lib/form-fields';
import { currentSession, missingSessionReason } from '@/server/current-session';
import { demandReplayWindowSeconds } from '@/server/demand-replay';
import { fetchAggregation } from '@/server/demands';
import { utcInstant } from '@/server/instant';
import { pageHref } from '@/server/page-context';
import { canIssueRfq, discoveryViews } from '@/server/rfq-capability';
import { compareRfqInstants } from '@/server/rfq-instant';
import { issueRfq, rfqDirectoryBuyer, type IssueResult } from '@/server/rfq-issue';
import { aggregationIdSchema, discoveryCursorSchema } from '@/server/rfq-links';
import { csrfMatches } from '@/server/session';
import { verifyPayload } from '@/server/signed-payload';
import { isBoundSubmissionId } from '@/server/submission';
import { fetchSuppliers } from '@/server/suppliers';
import { isUnresolvedState } from '@/server/unconfirmed-retry';

const GOODS = 'GOODS_SUPPLY';
const ACTIVE = 'ACTIVE';
const pageCursor = discoveryCursorSchema.nullable();
const issueScope = z.strictObject({
  csrfToken: z.string().min(1),
  baseline: z.string().min(1),
});
const lookup = issueScope.extend({ cursor: pageCursor });

// Match mintRfqIssue's private signed payload without requiring supplier directory access.
const ISSUE_PURPOSE = 'rfq-issue';
const issueStamp = z.object({
  id: aggregationIdSchema,
  version: z.number().int().positive(),
  aggregationClosedAt: utcInstant,
  productId: z.string().min(1),
  totalQuantity: z.number().int().positive(),
  submissionId: z.string(),
  issuedAt: z.number().int(),
  deadline: z.number().int(),
});

export async function checkRfqIssue(input: unknown): Promise<string | null> {
  try {
    const request = issueScope.safeParse(input);
    if (!request.success) return null;
    const session = await currentSession();
    if (
      !session ||
      !csrfMatches(session.csrfToken, request.data.csrfToken) ||
      !canIssueRfq(session) ||
      !discoveryViews(session).includes('buyer')
    )
      return null;

    const now = Date.now();
    const stamp = verifyPayload(session, ISSUE_PURPOSE, request.data.baseline, issueStamp, now);
    if (
      !stamp ||
      !isBoundSubmissionId(stamp.submissionId, session) ||
      now >= Math.min(stamp.deadline, stamp.issuedAt + demandReplayWindowSeconds() * 1000)
    )
      return null;

    // Only the direct READY → RFQ_ISSUED transition can resolve the link.
    // Another buyer may have issued it, so this is not a receipt for our POST.
    const result = await fetchAggregation(session, stamp.id);
    if (result.kind !== 'OK') return null;
    const row = result.data;
    if (
      row.status !== 'RFQ_ISSUED' ||
      !row.rfqId ||
      row.version !== stamp.version + 1 ||
      row.productId !== stamp.productId ||
      row.totalQuantity !== stamp.totalQuantity ||
      !row.closedAt ||
      compareRfqInstants(row.closedAt, stamp.aggregationClosedAt) !== 0
    )
      return null;
    return pageHref(session, `/procurement/discovery/${encodeURIComponent(row.rfqId)}`, {
      side: 'BUYER',
    });
  } catch {
    return null;
  }
}

export type RfqSupplierPage =
  | {
      kind: 'OK';
      items: { organizationId: string; displayName: string }[];
      nextCursor: string | null;
    }
  | { kind: 'REFUSED' | 'UNAVAILABLE' };

export async function loadRfqSuppliers(input: z.infer<typeof lookup>): Promise<RfqSupplierPage> {
  try {
    const request = lookup.safeParse(input);
    const session = await currentSession();
    if (!session || !request.success) return { kind: 'REFUSED' };
    const { csrfToken, baseline, cursor } = request.data;
    const form = new FormData();
    form.set(CSRF_FIELD, csrfToken);
    form.set(BASELINE_FIELD, baseline);
    const buyer = rfqDirectoryBuyer(session, form);
    if (!buyer) return { kind: 'REFUSED' };

    const result = await fetchSuppliers(session, {
      status: ACTIVE,
      capability: GOODS,
      cursor: cursor ?? undefined,
    });
    if (result.kind === 'FORBIDDEN') return { kind: 'REFUSED' };
    if (result.kind !== 'OK') return { kind: 'UNAVAILABLE' };
    const { items, hasMore, nextCursor } = result.data;
    if (
      !pageCursor.safeParse(nextCursor).success ||
      hasMore !== (nextCursor !== null) ||
      (hasMore && cursor === nextCursor)
    )
      return { kind: 'UNAVAILABLE' };

    // Directory qualification is a hint. Procurement rechecks standing on issue.
    const names = new Map<string, string>();
    for (const row of items) {
      const id = organizationIdSchema.safeParse(row.organizationId);
      if (
        id.success &&
        id.data !== buyer &&
        row.status === ACTIVE &&
        row.capabilities.includes(GOODS) &&
        row.qualifiedFor.includes(GOODS)
      ) {
        names.set(id.data, row.displayName);
      }
    }
    return {
      kind: 'OK',
      items: Array.from(names, ([organizationId, displayName]) => ({
        organizationId,
        displayName,
      })),
      nextCursor,
    };
  } catch {
    return { kind: 'UNAVAILABLE' };
  }
}

async function attempt(form: FormData): Promise<IssueResult> {
  try {
    const session = await currentSession();
    if (!session) return { kind: 'REFUSED', reason: await missingSessionReason() };
    return await issueRfq(session, form);
  } catch {
    return { kind: 'UNCONFIRMED', correlationId: '-' };
  }
}

export async function submitRfqIssue(
  previous: Extract<IssueResult, { kind: 'UNCONFIRMED' }> | null,
  form: FormData,
): Promise<IssueResult> {
  const result = await attempt(form);
  // A refused retry cannot settle an earlier post whose receipt was lost.
  if (result.kind !== 'CONFIRMED' && isUnresolvedState(previous)) {
    const id = previous?.correlationId;
    return {
      kind: 'UNCONFIRMED',
      correlationId:
        typeof id === 'string' &&
        /^(?:[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}|COR-[A-Z0-9-]{1,64})$/.test(id)
          ? id
          : '-',
    };
  }
  return result;
}
