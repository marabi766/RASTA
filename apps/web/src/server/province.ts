import {
  loadProvinceProfile,
  provinceApiModule,
  provinceServices,
  type ProvinceModule,
  type ProvinceProfile,
  type ProvinceService,
} from '@rasta/config';

import { parseProcurementProfile } from '@rasta/contracts/dist/common/procurement-profile';

// RFQ discovery must reject invalid or absent opt-in without enabling defaults.
export function procurementSelection() {
  return parseProcurementProfile(process.env.RASTA_PROVINCE_PROFILE);
}

// Next may load separate server bundles for middleware, instrumentation and actions.
// Each validates the same deployment setting before its first use.
let profile: ProvinceProfile | undefined;
let services: ReadonlySet<ProvinceService> | undefined;

export function provinceProfile(): ProvinceProfile {
  return (profile ??= loadProvinceProfile());
}

export function moduleEnabled(required: ProvinceModule | undefined): boolean {
  return required === undefined || provinceProfile().modules.includes(required);
}

/** Mirror economic-service history visibility. A type never grants a separate line (ADR-045). */
export function transactionScope(): {
  readonly types: readonly string[];
  readonly lines: readonly string[];
} {
  const types = ['WALLET_TOP_UP'];
  const lines: string[] = [];
  if (moduleEnabled('parts')) {
    types.push('MARKETPLACE_ORDER');
    lines.push('PARTS');
  }
  // Demand aggregation alone does not enable confidential RFQ orders.
  if (moduleEnabled('rfq')) {
    types.push('PROCUREMENT_ORDER');
    lines.push('PROCUREMENT');
  }
  if (moduleEnabled('insurance')) lines.push('INSURANCE');
  return { types, lines };
}

function serviceEnabled(service: ProvinceService): boolean {
  return (services ??= provinceServices(provinceProfile())).has(service);
}

/** A shared service does not grant its module-specific operations, e.g. parts returns. */
export function provinceApiEnabled(pathname: string): boolean {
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

/** Deployment gate only. 'detail' denotes the confidential RFQ route. */
export function provinceDiscoveryEnabled(
  view: 'aggregations' | 'buyer' | 'supplier' | 'detail',
): boolean {
  return moduleEnabled(view === 'aggregations' ? 'procurement' : 'rfq');
}

export function provincePageEnabled(href: string): boolean {
  const [target = ''] = href.split('#', 1);
  const queryAt = target.indexOf('?');
  const pathname = queryAt < 0 ? target : target.slice(0, queryAt);
  let path: string;
  try {
    path = decodeURIComponent(pathname)
      .toLowerCase()
      .replace(/\.rsc$/, '');
  } catch {
    return false;
  }
  const [root, section, detail, operation, child] = path.split('/').filter(Boolean);
  switch (root) {
    case 'drivers':
    case 'usage':
      return serviceEnabled('fleet');
    case 'maintenance':
      return serviceEnabled('maintenance');
    case 'fleet-insights':
      return serviceEnabled('analytics');
    case 'projects':
    case 'tenders':
      return serviceEnabled('construction');
    case 'contracts':
      return serviceEnabled('contract');
    case 'suppliers':
      return serviceEnabled('supplier');
    case 'wallet':
    case 'transactions':
    case 'settlements':
      return serviceEnabled('economic');
    case 'marketplace':
    case 'orders':
    case 'returns':
      return moduleEnabled('parts');
    case 'procurement':
      if (section === 'discovery') {
        // An encoded slash in a single RFQ id must never create a window route.
        const isAggregationWindow =
          detail === 'aggregations' &&
          operation !== undefined &&
          operation !== 'rfq' &&
          !child &&
          !/%2f/i.test(pathname);
        if (detail && !isAggregationWindow) return provinceDiscoveryEnabled('detail');
        const views = new URLSearchParams(queryAt < 0 ? '' : target.slice(queryAt)).getAll('view');
        for (const value of views) {
          const view = value.trim().toLowerCase();
          if (view === 'buyer' || view === 'supplier') return provinceDiscoveryEnabled(view);
        }
        return provinceDiscoveryEnabled('aggregations');
      }
      return moduleEnabled(
        section === 'rfqs' || section === 'rfq' || operation === 'rfq' ? 'rfq' : 'procurement',
      );
    case 'rfqs':
    case 'purchase-orders':
      return moduleEnabled('rfq');
    case 'inventory':
      return moduleEnabled(section === 'return-shipments' ? 'return-shipments' : 'inventory');
    case 'warehouses':
    case 'stock':
    case 'shipments':
      return moduleEnabled('inventory');
    case 'return-shipments':
      return moduleEnabled('return-shipments');
    case 'rewards':
      return moduleEnabled('rewards');
    case 'insurance':
    case 'insurance-policies':
      return moduleEnabled('insurance');
    case 'assets': {
      // Strip Next.js's suffix only on the last segment. Decoding the whole
      // path first could shift the operation when an asset ID contains %2F.
      const segments = pathname.split('/');
      const last = decodeURIComponent(segments.pop() ?? '').replace(/\.rsc$/i, '');
      segments.push(encodeURIComponent(last));
      return moduleEnabled(provinceApiModule(`/v1/${segments.join('/')}`));
    }
    default:
      return true;
  }
}
