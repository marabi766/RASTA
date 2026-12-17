import { parseScaledDecimalInput } from './format';

export const DISQUALIFICATION_REASONS = {
  NOT_ELIGIBLE: 'نداشتن صلاحیت',
  NON_RESPONSIVE: 'برآورده نکردن الزامات استعلام',
  INTEGRITY_VIOLATION: 'نقض یکپارچگی پیشنهاد',
  OTHER: 'دلیل دیگر',
};
export const RECUSAL_REASONS = {
  CONFLICT_OF_INTEREST: 'تعارض منافع',
  OTHER: 'دلیل دیگر',
};

type Criterion = { scoringMethod: 'MANUAL_SCORE' | 'PASS_FAIL'; maxScore: number };
const SCORE_DECIMALS = 2;
export const RFQ_SCORE_SCALE = 10 ** SCORE_DECIMALS;

export function parseRfqScore(input: string, criterion: Criterion): number | null {
  const score = parseScaledDecimalInput(input, SCORE_DECIMALS);
  const maximum = criterion.maxScore * RFQ_SCORE_SCALE;
  if (score === null || score > maximum) return null;
  if (criterion.scoringMethod === 'PASS_FAIL' && score !== 0 && score !== maximum) return null;
  return score;
}

export function parseScoreRevision(input: string): number | null {
  return parseScaledDecimalInput(input, 0);
}
