import { HttpStatus } from '@nestjs/common';
import { ERROR_CODES, ID_PREFIXES, organizationIdSchema, prefixedIdSchema } from '@rasta/contracts';
import { internalGet, RastaError, type InternalGetOptions } from '@rasta/nest-common';
import { z } from 'zod';
import { SERVICE_NAME } from '../config/env';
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

const ASSET_SERVICE = 'asset-service';

export function assetPolicyStandingReader(
  options: Pick<InternalGetOptions, 'baseUrl' | 'timeoutMs' | 'tokens'>,
): ReadPolicyStanding {
  return async ({ organizationId, assetId, policyId }) => {
    const { status, body } = await internalGet(
      { ...options, from: SERVICE_NAME, to: ASSET_SERVICE },
      `/v1/internal/assets/${encodeURIComponent(assetId)}/insurance-policies/${encodeURIComponent(policyId)}`,
      organizationId,
    ).catch((error: unknown) => {
      const timeout = error instanceof RastaError && error.code === ERROR_CODES.UPSTREAM_TIMEOUT;
      throw new RecipientResolutionError(
        timeout ? 'TIMEOUT' : 'UNREACHABLE',
        'Policy authority unavailable',
      );
    });
    if (status !== HttpStatus.OK) {
      throw new RecipientResolutionError('REFUSED', 'Policy standing request refused');
    }
    return body;
  };
}

const policyIdSchema = prefixedIdSchema(ID_PREFIXES.insurancePolicy);
const countingPolicy = policyRecordingContext.extend({
  transferred: z.literal(false),
  counts: z.literal(true),
  organizationId: organizationIdSchema,
  policyId: policyIdSchema,
});

// NOT_CURRENT_OWNER deliberately reveals no current organization.
const notCounting = policyRecordingContext.pick({ assetId: true }).extend({
  transferred: z.literal(false),
  counts: z.literal(false),
  policyId: policyIdSchema,
  reason: z.enum(['NOT_CURRENT_OWNER', 'NOT_ACTIVE', 'NOT_FOLLOWING_VEHICLE']),
  organizationId: organizationIdSchema.optional(),
});

export async function isCurrentPolicyOwner(
  intent: NotificationIntent,
  read: ReadPolicyStanding | undefined,
): Promise<boolean> {
  const context = policyRecordingContext.safeParse(intent.contextData);
  if (!context.success || !policyIdSchema.safeParse(intent.subjectId).success) return false;
  if (!read) throw new RecipientResolutionError('UNREACHABLE', 'Policy authority unavailable');

  const { assetId, ownershipGeneration } = context.data;
  const response = await read({
    organizationId: intent.organizationId,
    assetId,
    policyId: intent.subjectId,
    correlationId: intent.correlationId,
  });
  const negative = notCounting.safeParse(response);
  if (
    negative.success &&
    negative.data.assetId === assetId &&
    negative.data.policyId === intent.subjectId &&
    (negative.data.reason === 'NOT_CURRENT_OWNER'
      ? negative.data.organizationId === undefined
      : negative.data.organizationId === intent.organizationId)
  ) {
    return false;
  }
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
