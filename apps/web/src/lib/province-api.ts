import { provinceApiModule, type ProvinceModule, type ProvinceService } from '@rasta/config';

// Transaction types and business lines are independent filters (ADR-045).
// Aggregating demand alone never grants access to confidential RFQ orders.
export const provinceTransactionRules = [
  { dimension: 'types', id: 'WALLET_TOP_UP', required: undefined },
  { dimension: 'types', id: 'MARKETPLACE_ORDER', required: 'parts' },
  { dimension: 'types', id: 'PROCUREMENT_ORDER', required: 'rfq' },
  { dimension: 'lines', id: 'PARTS', required: 'parts' },
  { dimension: 'lines', id: 'PROCUREMENT', required: 'rfq' },
  { dimension: 'lines', id: 'INSURANCE', required: 'insurance' },
] as const satisfies readonly {
  dimension: 'types' | 'lines';
  id: string;
  required: ProvinceModule | undefined;
}[];

type TransactionScopeId = (typeof provinceTransactionRules)[number]['id'];

export function provinceTransactionScope(
  moduleEnabled: (required: ProvinceModule | undefined) => boolean,
): Readonly<Record<'types' | 'lines', readonly TransactionScopeId[]>> {
  const scope: Record<'types' | 'lines', TransactionScopeId[]> = { types: [], lines: [] };
  for (const { dimension, id, required } of provinceTransactionRules) {
    if (moduleEnabled(required)) scope[dimension].push(id);
  }
  return scope;
}

/** A shared service does not grant its module-specific operations, e.g. parts returns. */
export function provinceApiAvailable(
  pathname: string,
  moduleEnabled: (required: ProvinceModule | undefined) => boolean,
  serviceEnabled: (service: ProvinceService) => boolean,
): boolean {
  if (!moduleEnabled(provinceApiModule(pathname))) return false;
  // A slash may belong to an ID or expose a gated operation. Check both readings
  // without decoding other escapes twice or changing the path sent upstream.
  const separated = pathname.replace(/%2f/gi, '/');
  if (separated !== pathname && !moduleEnabled(provinceApiModule(separated))) return false;

  let path: string;
  try {
    path = decodeURIComponent(pathname).toLowerCase();
  } catch {
    return false;
  }
  const [version, resource] = path.split('/').filter(Boolean);
  if (version !== 'v1') return true;
  switch (resource) {
    case 'suppliers':
      return serviceEnabled('supplier');
    case 'settlements':
    case 'wallets':
    case 'transactions':
    case 'payment-intents':
    case 'commissions':
    case 'ledger':
      return serviceEnabled('economic');
    default:
      return true;
  }
}
