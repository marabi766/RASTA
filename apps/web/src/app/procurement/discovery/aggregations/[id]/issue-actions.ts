'use server';

import { organizationIdSchema } from '@rasta/contracts';
import { z } from 'zod';
import { BASELINE_FIELD, CSRF_FIELD } from '@/lib/form-fields';
import { currentSession, missingSessionReason } from '@/server/current-session';
import { issueRfq, rfqDirectoryBuyer, type IssueResult } from '@/server/rfq-issue';
import { discoveryCursorSchema } from '@/server/rfq-links';
import { fetchSuppliers } from '@/server/suppliers';
import { isUnresolvedState } from '@/server/unconfirmed-retry';

const GOODS = 'GOODS_SUPPLY';
const ACTIVE = 'ACTIVE';
const pageCursor = discoveryCursorSchema.nullable();
const lookup = z.strictObject({
  csrfToken: z.string().min(1),
  baseline: z.string().min(1),
  cursor: pageCursor,
});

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
