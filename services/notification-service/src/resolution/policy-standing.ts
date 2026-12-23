import { ID_PREFIXES, organizationIdSchema, prefixedIdSchema } from '@rasta/contracts';
import { z } from 'zod';
import type { NotificationIntent } from '../generated/prisma';
import { RecipientResolutionError } from '../recipients/recipient.port';
import { policyRecordingContext } from '../rules/rules';

/** Uncached asset-service read with the intent tenant signed into the service token. */
export type ReadPolicyStanding = (query: {
  organizationId: string;
  assetId: string;
  policyId: string;
  correlationId: string;
}) => Promise<unknown>;

const countingPolicy = policyRecordingContext.extend({
  transferred: z.literal(false),
  counts: z.literal(true),
  organizationId: organizationIdSchema,
  policyId: prefixedIdSchema(ID_PREFIXES.insurancePolicy),
});

// NOT_CURRENT_OWNER deliberately reveals no current organization.
const notCounting = z.object({ transferred: z.literal(false), counts: z.literal(false) });

export async function isCurrentPolicyOwner(
  intent: NotificationIntent,
  read: ReadPolicyStanding | undefined,
): Promise<boolean> {
  const context = policyRecordingContext.safeParse(intent.contextData);
  if (!context.success) return false;
  if (!read) throw new RecipientResolutionError('UNREACHABLE', 'Policy authority unavailable');

  const { assetId, ownershipGeneration } = context.data;
  const response = await read({
    organizationId: intent.organizationId,
    assetId,
    policyId: intent.subjectId,
    correlationId: intent.correlationId,
  });
  if (notCounting.safeParse(response).success) return false;
  const result = countingPolicy.safeParse(response);
  if (!result.success) {
    throw new RecipientResolutionError('MALFORMED_RESPONSE', 'Invalid policy standing');
  }
  const standing = result.data;
  // The tenant can be the same again after A → B → A.
  return (
    standing.organizationId === intent.organizationId &&
    standing.assetId === assetId &&
    standing.policyId === intent.subjectId &&
    standing.ownershipGeneration === ownershipGeneration
  );
}
