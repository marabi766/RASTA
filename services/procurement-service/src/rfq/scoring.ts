import { compareActors, RastaError } from '@rasta/nest-common';
import { ruleRefusal } from '../shared/refusal';
import type { Criterion } from './dto';
import { SCORE_SCALE, type Scoring } from './qualification.dto';

export type Evaluator = { userId: string; issuer: string; subject: string };
export type Decision = { evaluator: Evaluator; command: Scoring };

function forbidden(code: 'RECUSED' | 'SAME_PERSON_AS_EVALUATOR'): never {
  throw new RastaError('FORBIDDEN', 'Evaluator cannot participate', {
    details: [{ path: 'qualification', code, message: 'Evaluator cannot participate' }],
  });
}

// ADR-070 §5 / Q-92. One active evaluator per quotation. Recusing before
// claiming a slot is also permanent and cannot vacate another person's slot.
export function assertScoringAllowed(
  history: readonly Decision[],
  { evaluator, command }: Decision,
  criteria: readonly Criterion[],
): void {
  const recused = new Set<string>();
  const active = new Set<string>();
  let revision = 0;
  for (const prior of history) {
    const actor = prior.evaluator;
    const comparison = compareActors(actor, evaluator);
    if (comparison === 'UNKNOWN')
      throw ruleRefusal('Unknown evaluator identity', 'qualification', ['ACTOR_IDENTITY_UNKNOWN']);
    if (comparison === 'SAME') {
      if (prior.command.kind === 'RECUSAL') forbidden('RECUSED');
      if (
        actor.userId !== evaluator.userId ||
        actor.subject !== evaluator.subject ||
        actor.issuer !== evaluator.issuer
      )
        forbidden('SAME_PERSON_AS_EVALUATOR');
      if (command.kind === 'SCORE' && prior.command.criterionCode === command.criterionCode)
        revision++;
    }
    if (prior.command.kind === 'RECUSAL') recused.add(actor.userId);
    else active.add(actor.userId);
  }
  if (command.kind === 'RECUSAL') return;
  for (const id of active) {
    if (!recused.has(id) && id !== evaluator.userId)
      throw new RastaError('CONFLICT', 'Quotation already has an evaluator');
  }
  const criterion = criteria.find((c) => c.code === command.criterionCode);
  if (!criterion) throw ruleRefusal('Unknown criterion', 'qualification', ['INVALID_CRITERION']);
  const maximum = criterion.maxScore * SCORE_SCALE;
  if (
    command.scoreScaled > maximum ||
    (criterion.scoringMethod === 'PASS_FAIL' &&
      command.scoreScaled !== 0 &&
      command.scoreScaled !== maximum)
  )
    throw ruleRefusal('Score outside criterion bounds', 'qualification', ['SCORE_OUT_OF_RANGE']);
  if ((command.expectedRevision ?? 0) !== revision)
    throw RastaError.optimisticLockFailed('Quotation', command.quotationId);
}

// Only the latest cells of a complete, non-recused evaluator count.
export function weightedTotal(
  criteria: readonly Criterion[],
  history: readonly Decision[],
): bigint | null {
  const cells = new Map<string, number>();
  const recused = new Set(
    history.filter((d) => d.command.kind === 'RECUSAL').map((d) => d.evaluator.userId),
  );
  let active: string | undefined;
  for (const { evaluator, command } of history) {
    if (command.kind !== 'SCORE' || recused.has(evaluator.userId)) continue;
    if (active && active !== evaluator.userId) throw RastaError.internal('Ambiguous evaluator');
    active = evaluator.userId;
    const { criterionCode, scoreScaled } = command;
    cells.set(criterionCode, scoreScaled);
  }
  if (!active || cells.size !== criteria.length) return null;
  let total = 0n;
  for (const criterion of criteria) {
    const cell = cells.get(criterion.code);
    if (cell === undefined) return null;
    total += BigInt(criterion.weightBp) * BigInt(cell);
  }
  return total;
}

export function rankTotals(
  totals: ReadonlyMap<string, bigint>,
): Map<string, { rank: number; tied: boolean }> {
  const groups = new Map<bigint, string[]>();
  for (const [id, total] of totals) {
    const group = groups.get(total);
    if (group) group.push(id);
    else groups.set(total, [id]);
  }
  const result = new Map<string, { rank: number; tied: boolean }>();
  for (const [, ids] of [...groups].sort(([a], [b]) => (a > b ? -1 : a < b ? 1 : 0))) {
    const rank = result.size + 1;
    for (const id of ids) result.set(id, { rank, tied: ids.length > 1 });
  }
  return result;
}
