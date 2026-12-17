import { RFQ_SCORE_SCALE } from '@/lib/rfq-evaluation';
import { attainableScore } from './rfq-score-totals';

describe('attainable RFQ totals', () => {
  it('matches exhaustive manual scores and pass/fail choices, including gaps and endpoints', () => {
    const manual = { scoringMethod: 'MANUAL_SCORE', maxScore: 1 } as const;
    const pass = { scoringMethod: 'PASS_FAIL', maxScore: 1 } as const;
    const unit = 1000;
    const attainable = attainableScore([
      { ...manual, weightBp: 2 * unit },
      { ...manual, weightBp: 3 * unit },
      { ...pass, weightBp: 5 * unit },
    ]);
    const expected = new Set<number>();
    for (let a = 0; a <= RFQ_SCORE_SCALE; a++) {
      for (let b = 0; b <= RFQ_SCORE_SCALE; b++) {
        for (const c of [0, RFQ_SCORE_SCALE]) expected.add(2 * a + 3 * b + 5 * c);
      }
    }
    const actual = new Set<number>();
    for (let i = -1; i <= 10 * RFQ_SCORE_SCALE + 1; i++) {
      if (attainable(BigInt(i * unit))) actual.add(i);
    }
    expect(actual).toEqual(expected);
  });
});
