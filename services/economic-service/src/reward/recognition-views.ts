import type { Prisma } from '../generated/prisma';
import type { Recognition } from './recognition';
import { type RecognitionPreview, toRecognitionRuleView } from './recognition.service';
import type { RecognitionRuleApiView, RecognitionView } from './dto';

type RecognitionRuleRow = Prisma.RecognitionRuleGetPayload<Record<string, never>>;

export function toRecognitionRuleApiView(row: RecognitionRuleRow): RecognitionRuleApiView {
  const rule = toRecognitionRuleView(row);
  return {
    id: rule.id,
    version: rule.version,
    basis: rule.basis,
    levels: rule.levels.map((level) => ({ ...level })),
    badges: rule.badges.map((badge) => ({ ...badge })),
    label: rule.label,
    createdAt: rule.createdAt.toISOString(),
    createdBy: row.createdBy,
  };
}

type OutcomeView = Pick<RecognitionView, 'status' | 'basis' | 'level' | 'badges'>;

export interface RecognitionPreviewView {
  previewOnly: true;
  organizationId: string;
  userId: string;
  asOf: string;
  currentVersion: number;
  current: OutcomeView;
  proposed: OutcomeView;
}

export function toRecognitionPreviewView(result: RecognitionPreview): RecognitionPreviewView {
  return {
    previewOnly: true,
    organizationId: result.organizationId,
    userId: result.userId,
    asOf: result.asOf.toISOString(),
    currentVersion: result.currentVersion,
    current: outcomeView(result.current),
    proposed: outcomeView(result.proposed),
  };
}

export function toRecognitionView(result: {
  organizationId: string;
  userId: string;
  recognition: Recognition;
}): RecognitionView {
  const { organizationId, userId, recognition } = result;
  const rule = recognition.status === 'NO_RULE' ? null : recognition.rule;
  return {
    organizationId,
    userId,
    asOf: recognition.asOf.toISOString(),
    rule: rule
      ? {
          id: rule.id,
          version: rule.version,
          basis: rule.basis,
          label: rule.label,
          createdAt: rule.createdAt.toISOString(),
        }
      : null,
    ...outcomeView(recognition),
  };
}

/** Show only what the caller holds and why, including in previews (docs/10 § 10.8). */
function outcomeView(recognition: RecognitionPreview['current']): OutcomeView {
  if (recognition.status === 'NO_RULE') {
    return { status: 'NO_RULE', basis: null, level: null, badges: [] };
  }
  const { basis } = recognition;
  return {
    status: recognition.status,
    basis: {
      kind: basis.basis,
      value: basis.value,
      participationRuleVersion:
        basis.basis === 'PARTICIPATION_SCORE' ? basis.participationRuleVersion : null,
    },
    level:
      recognition.status === 'EVALUATED' && recognition.level ? { ...recognition.level } : null,
    badges:
      recognition.status === 'EVALUATED' ? recognition.badges.map((badge) => ({ ...badge })) : [],
  };
}
