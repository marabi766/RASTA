import { z } from 'zod';
import {
  MAX_AMOUNT_MINOR,
  MIN_SIGNED_AMOUNT_MINOR,
  amountMinorSchema,
  signedAmountMinorSchema,
} from '@rasta/contracts';

// Bound gateway strings before the contracts' BigInt refinement. The signed
// minimum needs one more character for the minus sign.
const unsigned = z.string().max(MAX_AMOUNT_MINOR.toString().length, { abort: true });
export const nonNegativeMinor = unsigned.pipe(amountMinorSchema);
export const positiveMinor = unsigned.regex(/^[1-9]\d*$/).pipe(amountMinorSchema);

export const financeAmounts = {
  grossAmountMinor: positiveMinor,
  commissionAmountMinor: nonNegativeMinor,
  netAmountMinor: z
    .string()
    .max(MIN_SIGNED_AMOUNT_MINOR.toString().length, { abort: true })
    .pipe(signedAmountMinorSchema),
};
