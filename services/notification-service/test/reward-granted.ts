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

export function rewardRuleChanged(
  organizationId: string | null,
  changedBy: string,
  ruleId: string,
  streamSeq: number,
): EventEnvelope<{
  ruleId: string;
  change: 'CREATED' | 'UPDATED';
  changedBy: string;
  changedAt: string;
  before: Record<string, unknown> | null;
  after: Record<string, unknown>;
}> {
  const changedAt = '2026-09-17T06:00:00.000Z';
  const terms = (revision: number): Record<string, unknown> => ({
    organizationId,
    triggerEvent: 'ORDER_COMPLETED',
    rewardType: 'POINTS',
    condition: { privateCondition: 'private-value' },
    points: 98765,
    creditPerPointMinor: null,
    periodCap: 76543,
    periodType: 'MONTH',
    validFrom: '2026-10-01T00:00:00.000Z',
    validTo: null,
    status: 'INACTIVE',
    label: 'private-label-' + revision,
  });
  return {
    eventId: ulid(),
    eventName: 'REWARD_RULE_CHANGED',
    eventVersion: 1,
    occurredAt: changedAt,
    producer: 'economic-service',
    producerVersion: '0.1.0',
    tenantId: organizationId ?? 'ORG-ADMIN',
    correlationId: 'COR_' + ulid(),
    aggregateType: 'RewardRule',
    aggregateId: ruleId,
    streamKey: ruleId,
    streamSeq,
    payload: {
      ruleId,
      change: streamSeq === 1 ? 'CREATED' : 'UPDATED',
      changedBy,
      changedAt,
      before: streamSeq === 1 ? null : terms(streamSeq - 1),
      after: terms(streamSeq),
    },
  };
}

interface ParticipationTerms {
  version: number;
  windowDays: number;
  contributions: { triggerEvent: string; weight: number; maxPerWindow: number | null }[];
  label: string | null;
}

interface RecognitionTerms {
  version: number;
  basis: 'REWARD_POINTS_CUMULATIVE' | 'PARTICIPATION_SCORE';
  levels: { rank: number; name: string; threshold: number }[];
  badges: { code: string; name: string; threshold: number }[];
  label: string | null;
}

type VersionedRuleChanged<T> = EventEnvelope<{
  ruleId: string;
  change: 'CREATED';
  changedBy: string;
  changedAt: string;
  before: T | null;
  after: T;
}>;

export function participationRuleChanged(
  organizationId: string,
  changedBy: string,
  version: number,
): VersionedRuleChanged<ParticipationTerms> {
  return versionedRuleChanged(organizationId, changedBy, version, {
    ruleId: 'PRL_' + ulid(),
    eventName: 'PARTICIPATION_RULE_CHANGED',
    aggregateType: 'ParticipationRule',
    terms: (revision): ParticipationTerms => ({
      version: revision,
      windowDays: 30,
      contributions: [{ triggerEvent: 'ORDER_COMPLETED', weight: 98765, maxPerWindow: 76543 }],
      label: 'private-label-' + revision,
    }),
  });
}

export const privateRecognitionTerms = [
  'REWARD_POINTS_CUMULATIVE',
  'PARTICIPATION_SCORE',
  'private-level',
  'private-badge',
  'PRIVATE_BADGE',
];

export function recognitionRuleChanged(
  organizationId: string,
  changedBy: string,
  version: number,
): VersionedRuleChanged<RecognitionTerms> {
  return versionedRuleChanged(organizationId, changedBy, version, {
    ruleId: 'RCR_' + ulid(),
    eventName: 'RECOGNITION_RULE_CHANGED',
    aggregateType: 'RecognitionRule',
    terms: (revision): RecognitionTerms => ({
      version: revision,
      basis: revision === 1 ? 'REWARD_POINTS_CUMULATIVE' : 'PARTICIPATION_SCORE',
      levels: [{ rank: 1, name: 'private-level-' + revision, threshold: 98765 }],
      badges: [{ code: 'PRIVATE_BADGE', name: 'private-badge-' + revision, threshold: 76543 }],
      label: 'private-label-' + revision,
    }),
  });
}

function versionedRuleChanged<T>(
  organizationId: string,
  changedBy: string,
  version: number,
  {
    ruleId,
    eventName,
    aggregateType,
    terms,
  }: {
    ruleId: string;
    eventName: string;
    aggregateType: string;
    terms: (revision: number) => T;
  },
): VersionedRuleChanged<T> {
  const changedAt = '2026-09-17T06:00:00.000Z';
  return {
    eventId: ulid(),
    eventName,
    eventVersion: 1,
    occurredAt: changedAt,
    producer: 'economic-service',
    producerVersion: '0.1.0',
    tenantId: organizationId,
    actor: { type: 'USER', id: changedBy },
    correlationId: 'COR_' + ulid(),
    aggregateType,
    aggregateId: ruleId,
    streamKey: ruleId,
    streamSeq: 1,
    payload: {
      ruleId,
      change: 'CREATED',
      changedBy,
      changedAt,
      before: version === 1 ? null : terms(version - 1),
      after: terms(version),
    },
  };
}
