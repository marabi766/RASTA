import { RastaError } from '@rasta/nest-common';
import { hashRequestBody } from '../shared/idempotency';

export const RULE_ENDPOINT = {
  reward: 'POST /v1/rewards/rules',
  updateReward: 'PATCH /v1/rewards/rules/:id',
  recognition: 'POST /v1/rewards/recognition-rules',
  participation: 'POST /v1/rewards/participation-rules',
} as const;

type Reservation = {
  endpoint: string;
  requestHash: string;
  canonicalHash: string | null;
  key: string;
  organizationId: string;
  claimToken: string | null;
  actorHash: string | null;
};

export function rewardRuleCause(reservation: Reservation): string {
  const { key, organizationId, claimToken, actorHash } = reservation;
  if (!claimToken || !actorHash) throw RastaError.idempotencyKeyReused();
  // Per-reservation salt. Neither the key nor the claim token goes onto Kafka.
  return hashRequestBody({
    endpoint: reservation.endpoint,
    // Preserve existing POST receipts. PATCH binds the target and both request spellings.
    ...(reservation.endpoint === RULE_ENDPOINT.updateReward
      ? { requestHash: reservation.requestHash, canonicalHash: reservation.canonicalHash }
      : {}),
    organizationId,
    key,
    claimToken,
    actorHash,
  });
}
