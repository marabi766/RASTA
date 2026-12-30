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

type DiscoveryView = 'aggregations' | 'buyer' | 'supplier' | 'detail';

function discoveryModule(view: DiscoveryView): ProvinceModule {
  return view === 'aggregations' ? 'procurement' : 'rfq';
}

/** Deployment gate only. 'detail' denotes the confidential RFQ route. */
export function provinceDiscoveryEnabled(view: DiscoveryView): boolean {
  return moduleEnabled(discoveryModule(view));
}

export function provincePageEnabled(href: string): boolean {
  return pageAvailable(provincePageRequirement(href), moduleEnabled, serviceEnabled);
}

type PageRequirement = boolean | { module: ProvinceModule } | { service: ProvinceService };

function pageAvailable(
  requirement: PageRequirement,
  hasModule: (id: ProvinceModule) => boolean,
  hasService: (id: ProvinceService) => boolean,
): boolean {
  if (typeof requirement === 'boolean') return requirement;
  return 'module' in requirement ? hasModule(requirement.module) : hasService(requirement.service);
}

/** Project the live gate onto each module's services without changing the deployment profile. */
export function provincePageProviders(
  href: string,
  dependencies: readonly { id: ProvinceModule; services: ReadonlySet<ProvinceService> }[],
): { providers: ProvinceModule[]; service?: ProvinceService } | null {
  const requirement = provincePageRequirement(href);
  if (
    typeof requirement === 'boolean' ||
    !pageAvailable(requirement, moduleEnabled, serviceEnabled)
  )
    return null;
  const providers = dependencies
    .filter(({ id, services }) =>
      pageAvailable(
        requirement,
        (required) => required === id,
        (service) => services.has(service),
      ),
    )
    .map(({ id }) => id);
  // Fixed services survive every valid selection, including existing operations.
  if (!providers.length || providers.length === dependencies.length) return null;
  return 'service' in requirement ? { providers, service: requirement.service } : { providers };
}

/** The live gate and the planner resolve the same route, including contextual discovery views. */
export function provincePageRequirement(href: string): PageRequirement {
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
      return { service: 'fleet' };
    case 'maintenance':
      return { service: 'maintenance' };
    case 'fleet-insights':
      return { service: 'analytics' };
    case 'projects':
    case 'tenders':
      return { service: 'construction' };
    case 'contracts':
      return { service: 'contract' };
    case 'suppliers':
      return { service: 'supplier' };
    case 'wallet':
    case 'transactions':
    case 'settlements':
      return { service: 'economic' };
    case 'marketplace':
    case 'orders':
    case 'returns':
      return { module: 'parts' };
    case 'procurement':
      if (section === 'discovery') {
        // An encoded slash in a single RFQ id must never create a window route.
        const isAggregationWindow =
          detail === 'aggregations' &&
          operation !== undefined &&
          operation !== 'rfq' &&
          !child &&
          !/%2f/i.test(pathname);
        if (detail && !isAggregationWindow) return { module: discoveryModule('detail') };
        const views = new URLSearchParams(queryAt < 0 ? '' : target.slice(queryAt)).getAll('view');
        for (const value of views) {
          const view = value.trim().toLowerCase();
          if (view === 'buyer' || view === 'supplier') return { module: discoveryModule(view) };
        }
        return { module: discoveryModule('aggregations') };
      }
      return {
        module:
          section === 'rfqs' || section === 'rfq' || operation === 'rfq' ? 'rfq' : 'procurement',
      };
    case 'rfqs':
    case 'purchase-orders':
      return { module: 'rfq' };
    case 'inventory':
      return { module: section === 'return-shipments' ? 'return-shipments' : 'inventory' };
    case 'warehouses':
    case 'stock':
    case 'shipments':
      return { module: 'inventory' };
    case 'return-shipments':
      return { module: 'return-shipments' };
    case 'rewards':
      return { module: 'rewards' };
    case 'insurance':
    case 'insurance-policies':
      return { module: 'insurance' };
    case 'assets': {
      // Strip Next.js's suffix only on the last segment. Decoding the whole
      // path first could shift the operation when an asset ID contains %2F.
      const segments = pathname.split('/');
      const last = decodeURIComponent(segments.pop() ?? '').replace(/\.rsc$/i, '');
      segments.push(encodeURIComponent(last));
      const required = provinceApiModule(`/v1/${segments.join('/')}`);
      return required === undefined ? true : { module: required };
    }
    default:
      return true;
  }
}
