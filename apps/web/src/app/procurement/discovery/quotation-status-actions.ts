'use server';

import { z } from 'zod';
import { CONTEXT_PARAM } from '@/lib/page-context';
import { currentSession } from '@/server/current-session';
import { pageParamsWithContext } from '@/server/page-context';
import { canAccessQuotation } from '@/server/rfq-capability';
import { rfqIdSchema } from '@/server/rfq-links';
import { readQuotation } from '@/server/rfq-quotation';
import { fetchRfq } from '@/server/rfqs';
import { csrfMatches } from '@/server/session';

const requestSchema = z.strictObject({
  rfqId: rfqIdSchema,
  context: z.string().min(1),
  csrfToken: z.string().min(1),
});

export type QuotationStatus =
  { kind: 'SUBMITTED'; revision: number } | { kind: 'WITHDRAWN' | 'ABSENT' | 'UNAVAILABLE' };

const unavailable = { kind: 'UNAVAILABLE' } as const;

export async function checkQuotationStatus(input: unknown): Promise<QuotationStatus> {
  const request = requestSchema.safeParse(input);
  if (!request.success) return unavailable;
  const { rfqId, context, csrfToken } = request.data;
  try {
    const session = await currentSession();
    if (!session || !csrfMatches(session.csrfToken, csrfToken) || !canAccessQuotation(session))
      return unavailable;
    const scope = await pageParamsWithContext(session, { [CONTEXT_PARAM]: context });
    if (scope.kind !== 'valid') return unavailable;

    // Recheck the invitation and verify the receipt against the current RFQ.
    const detail = await fetchRfq(session, rfqId, 'SUPPLIER');
    if (detail.kind !== 'OK') return unavailable;
    const snapshot = await readQuotation(session, detail.data);
    if (!snapshot || 'kind' in snapshot) return unavailable;
    const { receipt } = snapshot;
    if (receipt === null) return { kind: 'ABSENT' };
    return receipt.status === 'SUBMITTED'
      ? { kind: 'SUBMITTED', revision: receipt.revision }
      : { kind: 'WITHDRAWN' };
  } catch {
    return unavailable;
  }
}
