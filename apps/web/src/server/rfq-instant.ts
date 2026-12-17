const HOUR_MS = 3_600_000;

// Date.parse normalizes the offsets of validated utcInstant values but drops
// sub-millisecond digits. Compare tied fractions at equal precision without rounding.
export function compareRfqInstants(left: string, right: string, rightOffsetHours = 0): number {
  const difference = Date.parse(left) - Date.parse(right) - rightOffsetHours * HOUR_MS;
  if (difference !== 0) return difference;
  const a = /\.(\d+)/.exec(left)?.[1] ?? '';
  const b = /\.(\d+)/.exec(right)?.[1] ?? '';
  const precision = Math.max(a.length, b.length);
  const first = a.padEnd(precision, '0');
  const second = b.padEnd(precision, '0');
  if (first === second) return 0;
  return first < second ? -1 : 1;
}

export function validRfqWindow(issuedAt: string, quotationClosingAt: string): boolean {
  return compareRfqInstants(issuedAt, quotationClosingAt) < 0;
}
