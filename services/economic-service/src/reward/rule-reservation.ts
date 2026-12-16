import { RastaError } from '@rasta/nest-common';
import { hashRequestBody } from '../shared/idempotency';

export const RULE_ENDPOINT = {
  reward: 'POST /v1/rewards/rules',
  recognition: 'POST /v1/rewards/recognition-rules',
  participation: 'POST /v1/rewards/participation-rules',
} as const;

type Reservation = {
  key: string;
  organizationId: string;
  claimToken: string | null;
  actorHash: string | null;
};

export function rewardCreationCause(reservation: Reservation): string {
  const { key, organizationId, claimToken, actorHash } = reservation;
  if (!claimToken || !actorHash) throw RastaError.idempotencyKeyReused();
  // Per-reservation salt. Neither the key nor the claim token goes onto Kafka.
  return hashRequestBody({
    endpoint: RULE_ENDPOINT.reward,
    organizationId,
    key,
    claimToken,
    actorHash,
  });
}
