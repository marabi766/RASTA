import { provinceApiModule, type ProvinceModule, type ProvinceService } from '@rasta/config';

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
