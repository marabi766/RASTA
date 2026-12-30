import {
  loadProvinceProfile,
  provinceApiModule,
  provinceServices,
  type ProvinceModule,
  type ProvinceProfile,
  type ProvinceService,
} from '@rasta/config';

import { parseProcurementProfile } from '@rasta/contracts/dist/common/procurement-profile';

import { provinceApiAvailable } from '@/lib/province-api';

// Next may load separate server bundles for middleware, instrumentation and actions.
// Each validates the same deployment setting before its first use.
let profile: ProvinceProfile | undefined;
let services: ReadonlySet<ProvinceService> | undefined;

export function provinceProfile(): ProvinceProfile {
  return (profile ??= loadProvinceProfile());
}

/** An open review must still match both this bundle and the deployment setting. */
export function currentReviewProfile(): ProvinceProfile | null {
  const loaded = provinceProfile();
  const current = loadProvinceProfile();
  if (
    current.provinceId !== loaded.provinceId ||
    current.modules.length !== loaded.modules.length ||
    !current.modules.every((id) => loaded.modules.includes(id))
  ) {
    return null;
  }
  // An installed profile can include companion services for the same module set.
  const installed = provinceServices(loaded);
  const active = provinceServices(current);
  return active.size === installed.size && [...active].every((id) => installed.has(id))
    ? loaded
    : null;
}

/** An explicit opt-in must still match the deployment this bundle validated. */
export function procurementSelection(): ProvinceProfile | undefined {
  const selected = parseProcurementProfile(process.env.RASTA_PROVINCE_PROFILE);
  if (!selected) return undefined;

  const loaded = provinceProfile();
  // Both validators reject duplicates, so membership and size compare sets without reordering.
  if (
    selected.provinceId !== loaded.provinceId ||
    selected.modules.length !== loaded.modules.length ||
    !selected.modules.every((id) => loaded.modules.includes(id))
  ) {
    return undefined;
  }
  return loaded;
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

/** Live requests always use the validated deployment, never a planner selection. */
export function provinceApiEnabled(pathname: string): boolean {
  return provinceApiAvailable(pathname, moduleEnabled, serviceEnabled);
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

/** Map a role-permitted route to its providers, including modules the plan could enable. */
export function provincePageProviders(
  href: string,
  dependencies: readonly { id: ProvinceModule; services: ReadonlySet<ProvinceService> }[],
): { providers: ProvinceModule[]; service?: ProvinceService } | null {
  const requirement = provincePageRequirement(href);
  if (typeof requirement === 'boolean') return null;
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
