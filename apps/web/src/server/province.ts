import { loadProvinceProfile, type ProvinceModule, type ProvinceProfile } from '@rasta/config';

// Next may load separate server bundles for middleware, instrumentation and actions.
// Each validates the same deployment setting before its first use.
let profile: ProvinceProfile | undefined;

export function provinceProfile(): ProvinceProfile {
  return (profile ??= loadProvinceProfile());
}

export function moduleEnabled(required: ProvinceModule | undefined): boolean {
  return required === undefined || provinceProfile().modules.includes(required);
}

/** Deployment gate only. 'detail' denotes the confidential RFQ route. */
export function provinceDiscoveryEnabled(
  view: 'aggregations' | 'buyer' | 'supplier' | 'detail',
): boolean {
  return moduleEnabled(view === 'aggregations' ? 'procurement' : 'rfq');
}

export function provincePageEnabled(href: string): boolean {
  const queryAt = href.indexOf('?');
  const pathname = queryAt < 0 ? href : href.slice(0, queryAt);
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
        const views = new URLSearchParams(queryAt < 0 ? '' : href.slice(queryAt)).getAll('view');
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
    case 'assets':
      return (
        (detail !== 'insurance-policies' && detail !== 'insurance-claims') ||
        moduleEnabled('insurance')
      );
    default:
      return true;
  }
}
