/** Synthetic gateway amounts at the PostgreSQL BIGINT limits, beyond Number precision. */
export const MAX_MINOR = '9223372036854775807';
export const MIN_MINOR = '-9223372036854775808';
export const OVERFLOW_MINOR = '9223372036854775808';

export const validAmounts = [
  { grossAmountMinor: '1', commissionAmountMinor: '2', netAmountMinor: '-1' },
  { grossAmountMinor: '1', commissionAmountMinor: '0', netAmountMinor: MIN_MINOR },
  { grossAmountMinor: MAX_MINOR, commissionAmountMinor: MAX_MINOR, netAmountMinor: '0' },
  { grossAmountMinor: MAX_MINOR, commissionAmountMinor: '0', netAmountMinor: MAX_MINOR },
];

export const invalidAmounts = [
  { grossAmountMinor: '-1' },
  { grossAmountMinor: '0' },
  { grossAmountMinor: OVERFLOW_MINOR },
  { commissionAmountMinor: '-1' },
  { commissionAmountMinor: '1.5' },
  { commissionAmountMinor: OVERFLOW_MINOR },
  { netAmountMinor: OVERFLOW_MINOR },
  { netAmountMinor: '-9223372036854775809' },
  { netAmountMinor: '-1e3' },
  { netAmountMinor: '0'.repeat(1000) },
];
