import {
  EnvValidationError,
  loadProvinceProfile,
  parseProvinceProfile,
  type ProvinceModule,
} from '@rasta/config';
import type { BusinessLine, TransactionType } from '../generated/prisma';

export type ProvinceProfileInput =
  { readonly provinceId: string; readonly modules: readonly string[] } | string | undefined;

/** Standalone order checks must reject the same invalid selections as startup. */
export function moduleSelected(input: ProvinceProfileInput, name: ProvinceModule): boolean {
  try {
    const profile =
      typeof input === 'string'
        ? loadProvinceProfile({ RASTA_PROVINCE_PROFILE: input })
        : parseProvinceProfile(input);
    return profile.modules.includes(name);
  } catch (error) {
    if (error instanceof EnvValidationError) return false;
    throw error;
  }
}

/** Core payment history survives module changes. No legacy or unknown domain is implicit. */
export function visibleTransactionTypes(profile: ProvinceProfileInput): TransactionType[] {
  const types: TransactionType[] = ['WALLET_TOP_UP'];
  if (moduleSelected(profile, 'parts')) types.push('MARKETPLACE_ORDER');
  // Procurement alone enables demand aggregation. A valid RFQ selection includes procurement.
  if (moduleSelected(profile, 'rfq')) types.push('PROCUREMENT_ORDER');
  return types;
}

export interface HistoryDimensions {
  types: TransactionType[];
  lines: BusinessLine[];
}

/** A selected type never grants access to a separately disabled line (ADR-045). */
export function visibleHistoryDimensions(profile: ProvinceProfileInput): HistoryDimensions {
  const types = visibleTransactionTypes(profile);
  const lines: BusinessLine[] = [];
  if (types.includes('MARKETPLACE_ORDER')) lines.push('PARTS');
  if (types.includes('PROCUREMENT_ORDER')) lines.push('PROCUREMENT');
  if (moduleSelected(profile, 'insurance')) lines.push('INSURANCE');
  return { lines, types };
}
