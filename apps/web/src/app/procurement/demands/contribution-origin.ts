import { z } from 'zod';

import { contextHref } from '@/lib/page-context';
import { demandReplayWindowSeconds } from '@/server/demand-replay';
import { aggregationIdSchema, discoveryCursorSchema } from '@/server/rfq-links';
import type { WebSession } from '@/server/session';
import { signPayload, verifyPayload } from '@/server/signed-payload';
import { aggregationHref } from '../ProcurementLinks';

// Keep both discovery cursors separate from the demand list's own status and cursor.
export const contributionOrigin = z
  .object({
    fromAggregation: aggregationIdSchema,
    fromStatus: z.literal('OPEN').optional(),
    fromListCursor: discoveryCursorSchema.optional(),
    fromContributions: z.literal('1').optional(),
    fromCursor: discoveryCursorSchema.optional(),
  })
  .refine(({ fromCursor, fromContributions }) => !fromCursor || !!fromContributions);

type ContributionOrigin = z.infer<typeof contributionOrigin>;

export function contributionHref(context: string, origin: ContributionOrigin): string {
  const { fromAggregation, fromStatus, fromListCursor, fromContributions, fromCursor } = origin;
  if (!fromStatus && !fromListCursor && !fromContributions) {
    return contextHref(context, aggregationHref(fromAggregation), {}, { bindPath: true });
  }
  return aggregationHref(
    fromAggregation,
    { context, status: fromStatus, listCursor: fromListCursor },
    fromContributions ? { cursor: fromCursor } : undefined,
  );
}

const PURPOSE = 'demand-contribution';
const contributionSchema = z.object({ submissionId: z.string(), origin: contributionOrigin });

export function signContribution(
  session: WebSession,
  submissionId: string,
  origin: ContributionOrigin,
): string {
  return signPayload(session, PURPOSE, { submissionId, origin }, demandReplayWindowSeconds());
}

export function readContribution(
  session: WebSession,
  submissionId: string,
  token: string,
): ContributionOrigin | null {
  const data = verifyPayload(session, PURPOSE, token, contributionSchema);
  return data?.submissionId === submissionId ? data.origin : null;
}
