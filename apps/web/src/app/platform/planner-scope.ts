import { createHash } from 'node:crypto';
import {
  provinceServices,
  type ProvinceModule,
  type ProvinceProfile,
  type ProvinceService,
} from '@rasta/config';

import { portalNavAppearance, provinceNavigationHref, type PortalItem } from '@/app/nav';
import { withContext } from '@/lib/page-context';
import { provincePageProviders } from '@/server/province';

export const groups = [
  { title: 'خرید و تدارکات', modules: ['parts', 'procurement', 'rfq'] },
  { title: 'انبار و حمل', modules: ['inventory', 'return-shipments'] },
  { title: 'خدمات', modules: ['rewards', 'insurance'] },
] as const satisfies readonly { title: string; modules: readonly ProvinceModule[] }[];

interface PlannerScope {
  enabled: Set<ProvinceModule>;
  source: string;
  companions: ProvinceService[];
  dependencies: { id: ProvinceModule; services: Set<ProvinceService> }[];
  scoped: {
    label: string;
    providers: ProvinceModule[];
    service?: ProvinceService;
    entryKey: string;
    liveHref: string | null;
  }[];
  plannerKey: string;
}

// Keep different discovery views distinct, but resolve the current context only at open time.
function navigationKey(item: PortalItem): string {
  return createHash('sha256')
    .update(JSON.stringify([item.label, item.destination, withContext('', item.href)]))
    .digest('hex');
}

// The public source matches scripts/province-start.mjs. Only the private review
// key also binds the administrator, installation companions and permitted operations.
export function plannerScope(
  profile: ProvinceProfile,
  operatorScope: string | undefined,
  navigation: readonly PortalItem[],
  visibleNavigation: readonly PortalItem[] = [],
): PlannerScope {
  const enabled = new Set(profile.modules);
  const source = createHash('sha256')
    .update(JSON.stringify([profile.provinceId, [...enabled].sort()]))
    .digest('hex');
  // Only the validated deployment can supply companions. The installation marker
  // and province identifier never cross the server/client boundary.
  const explicit = provinceServices({ provinceId: profile.provinceId, modules: profile.modules });
  const companions = [...provinceServices(profile)].filter((service) => !explicit.has(service));
  const dependencies = groups.flatMap(({ modules }) =>
    modules.map((id) => ({
      id,
      services: new Set([
        ...provinceServices({ provinceId: profile.provinceId, modules: [id] }),
        ...companions,
      ]),
    })),
  );
  // Only registered portal paths from the current live menu can ever be opened.
  const live = new Map<string, string>();
  for (const item of visibleNavigation) {
    const [path] = item.href.split(/[?#]/, 1);
    if (path?.startsWith('/') && portalNavAppearance(path))
      live.set(navigationKey(item), item.href);
  }
  // Keep the wider prospective menu for the change preview, including disabled modules.
  const scoped: PlannerScope['scoped'] = [];
  for (const item of navigation) {
    const gate = provincePageProviders(provinceNavigationHref(item), dependencies);
    if (!gate) continue;
    const entryKey = navigationKey(item);
    const active = gate.providers.some((id) => enabled.has(id));
    scoped.push({
      label: item.label,
      ...gate,
      entryKey,
      liveHref: active ? (live.get(entryKey) ?? null) : null,
    });
  }
  // Remount the whole planner, including file reviews, on operator or access changes.
  // Keep the scope out of the client props and the canonical export fingerprint.
  const permitted = scoped
    .map(({ liveHref, ...item }) => JSON.stringify([item, liveHref !== null]))
    .sort();
  const plannerKey = createHash('sha256')
    .update(JSON.stringify([operatorScope, source, [...companions].sort(), permitted]))
    .digest('hex');
  return { enabled, source, companions, dependencies, scoped, plannerKey };
}
