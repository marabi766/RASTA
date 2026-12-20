import type { EventEnvelope } from '@rasta/contracts';
import { ulid } from 'ulid';

export function rewardGranted(
  organizationId: string,
  userId: string,
): EventEnvelope<Record<string, unknown>> {
  const rewardId = 'RWD_' + ulid();
  const grantedAt = new Date().toISOString();
  return {
    eventId: ulid(),
    eventName: 'REWARD_GRANTED',
    eventVersion: 1,
    occurredAt: grantedAt,
    producer: 'economic-service',
    producerVersion: '0.1.0',
    tenantId: organizationId,
    correlationId: 'COR_' + ulid(),
    aggregateType: 'Reward',
    aggregateId: rewardId,
    streamKey: rewardId,
    streamSeq: 1,
    payload: {
      organizationId,
      userId,
      rewardId,
      ruleId: 'RULE_' + ulid(),
      sourceReference: 'private-reference',
      triggerEvent: 'ORDER_COMPLETED',
      points: 98765,
      creditAmountMinor: '45678901',
      currency: 'IRR',
      monetised: true,
      journalId: 'JRN_' + ulid(),
      grantedAt,
    },
  };
}

export function rewardLevelChanged(
  organizationId: string,
  userId: string,
  from: string | null,
  to: string,
  streamSeq: number,
  totalPoints = 98765,
): EventEnvelope<Record<string, unknown>> {
  const changedAt = new Date().toISOString();
  const streamKey = organizationId + ':' + userId;
  return {
    eventId: ulid(),
    eventName: 'REWARD_LEVEL_CHANGED',
    eventVersion: 1,
    occurredAt: changedAt,
    producer: 'economic-service',
    producerVersion: '0.1.0',
    tenantId: organizationId,
    correlationId: 'COR_' + ulid(),
    aggregateType: 'RewardBalance',
    aggregateId: streamKey,
    streamKey,
    streamSeq,
    payload: { organizationId, userId, from, to, totalPoints, changedAt },
  };
}
