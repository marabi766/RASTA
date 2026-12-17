import type { Criterion } from './dto';
import { rankTotals, weightedTotal, type Decision } from './scoring';

const criteria: Criterion[] = [
  { code: 'fit', label: 'تناسب', scoringMethod: 'MANUAL_SCORE', weightBp: 8000, maxScore: 10 },
  { code: 'pass', label: 'پذیرش', scoringMethod: 'PASS_FAIL', weightBp: 2000, maxScore: 1 },
];
const evaluator = { userId: 'one', issuer: 'issuer', subject: 'one' };
const quotationId = 'QOT_1';
function score(criterionCode: string, scoreScaled: number, expectedRevision = 0): Decision {
  return {
    evaluator,
    command: { kind: 'SCORE', quotationId, criterionCode, scoreScaled, expectedRevision },
  };
}

describe('RFQ score arithmetic', () => {
  it('counts only complete, current, non-recused cells, including zero', () => {
    const first = score('fit', 735);
    expect(weightedTotal(criteria, [first])).toBeNull();
    const complete = [first, score('pass', 0), score('fit', 736, 1)];
    expect(weightedTotal(criteria, complete)).toBe(5_888_000n);
    const recused: Decision[] = [
      ...complete,
      { evaluator, command: { kind: 'RECUSAL', quotationId, reasonCode: 'OTHER' } },
    ];
    expect(weightedTotal(criteria, recused)).toBeNull();
    const replacement = { ...evaluator, userId: 'two', subject: 'two' };
    const next = [...recused, { ...score('pass', 100), evaluator: replacement }];
    expect(weightedTotal(criteria, next)).toBeNull();
    expect(weightedTotal(criteria, [...next, { ...score('fit', 0), evaluator: replacement }])).toBe(
      200_000n,
    );
  });

  it('multiplies as bigint even for a synthetic sum beyond the current API bounds', () => {
    const total = weightedTotal(criteria, [score('fit', 1_200_000_000_001), score('pass', 100)]);
    expect(total).toBe(9_600_000_000_208_000n);
  });

  it('counts strictly better totals without breaking ties or rounding adjacent bigint values', () => {
    const leading = 2n ** 54n + 1n;
    expect(
      rankTotals(
        new Map([
          ['C', leading - 1n],
          ['B', leading],
          ['A', leading],
        ]),
      ),
    ).toEqual(
      new Map([
        ['A', { rank: 1, tied: true }],
        ['B', { rank: 1, tied: true }],
        ['C', { rank: 3, tied: false }],
      ]),
    );
  });
});
