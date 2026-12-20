import { RFQ_SCORE_SCALE } from '@/lib/rfq-evaluation';

interface Criterion {
  scoringMethod: 'MANUAL_SCORE' | 'PASS_FAIL';
  maxScore: number;
  weightBp: number;
}

// Keep bits 0, 2, 4, ... and pack them into positions 0, 1, 2, ...
// Each mask joins adjacent groups of retained bits, doubling the group size.
function carryPacker(bound: bigint): (bits: bigint) => bigint {
  const masks: bigint[] = [];
  for (let group = 1n; group <= bound; group *= 2n) {
    let mask = (1n << group) - 1n;
    for (let span = 2n * group; span <= bound; span *= 2n) mask |= mask << span;
    masks.push(mask);
  }
  return (bits) => {
    let packed = bits & masks[0]!;
    let shift = 1n;
    for (let i = 1; i < masks.length; i++) {
      packed = (packed | (packed >> shift)) & masks[i]!;
      shift *= 2n;
    }
    return packed;
  };
}

// Compile once per frozen matrix. A manual score contributes an integer number
// of hundredths. A pass contributes its entire weighted maximum in one step.
export function attainableScore(criteria: readonly Criterion[]): (total: bigint) => boolean {
  if (!criteria.length) return () => false;
  const steps = criteria.map(({ scoringMethod, maxScore, weightBp }) => {
    const limit = maxScore * RFQ_SCORE_SCALE;
    return scoringMethod === 'PASS_FAIL'
      ? { weight: BigInt(weightBp * limit), count: 1 }
      : { weight: BigInt(weightBp), count: limit };
  });
  const maximum = steps.reduce((sum, { weight, count }) => sum + weight * BigInt(count), 0n);
  const unit = steps.reduce((a, { weight: b }) => {
    while (b) [a, b] = [b, a % b];
    return a;
  }, 0n);
  if (steps.every(({ weight }) => weight === unit))
    return (total) => total >= 0n && total <= maximum && total % unit === 0n;

  // Split a count n into binary columns. Choose a digit in 0..copies
  // plus twice any count in 0..(n-copies)/2, matching copies to n's parity.
  // This covers exactly 0..n, including when n+1 isn't a power of two.
  let initial = 1n; // Bit k represents a reachable sum of k, initially just zero.
  const columns: bigint[][] = [];
  let bound = 0n;
  for (const { weight, count } of steps) {
    const step = weight / unit;
    // At most two copies per column, plus the halved previous column.
    // The bitset size depends on the weights, never the trillion-point ceiling.
    bound += 2n * step * BigInt(Math.min(count, 2));
    let remaining = count;
    for (let i = 0; remaining > 0; i++) {
      const copies = remaining % 2 === 0 ? 2 : 1;
      for (let j = 0; j < copies; j++) {
        if (i === 0) initial |= initial << step;
        else (columns[i - 1] ??= []).push(step);
      }
      remaining = (remaining - copies) / 2;
    }
  }
  const pack = carryPacker(bound);
  return (total) => {
    if (total < 0n || total > maximum || total % unit !== 0n) return false;
    let target = total / unit;
    let sums = initial;
    for (const column of columns) {
      // Discard sums with the wrong low bit, then carry into the next column.
      sums = pack(sums >> (target & 1n));
      if (!sums) return false;
      target >>= 1n;
      for (const step of column) sums |= sums << step;
    }
    return ((sums >> target) & 1n) === 1n;
  };
}
