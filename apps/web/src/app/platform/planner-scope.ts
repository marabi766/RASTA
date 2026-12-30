import { createHash } from 'node:crypto';
import {
  provinceServices,
  type ProvinceModule,
  type ProvinceProfile,
  type ProvinceService,
} from '@rasta/config';

import { provinceNavigationHref, type PortalItem } from '@/app/nav';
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
  scoped: { label: string; providers: ProvinceModule[]; service?: ProvinceService }[];
  plannerKey: string;
}

// The public source matches scripts/province-start.mjs. Only the private review
// key also binds the administrator, installation companions and permitted operations.
export function plannerScope(
  profile: ProvinceProfile,
  operatorScope: string | undefined,
  navigation: readonly PortalItem[],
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
  // Include role-permitted destinations before the live profile filter. Keep contextual URLs
  // and role data on the server, including for modules that are currently disabled.
  const scoped: PlannerScope['scoped'] = [];
  for (const item of navigation) {
    const gate = provincePageProviders(provinceNavigationHref(item), dependencies);
    if (!gate) continue;
    scoped.push({ label: item.label, ...gate });
  }
  // Remount the whole planner, including file reviews, on operator or access changes.
  // Keep the scope out of the client props and the canonical export fingerprint.
  const permitted = scoped.map((item) => JSON.stringify(item)).sort();
  const plannerKey = createHash('sha256')
    .update(JSON.stringify([operatorScope, source, [...companions].sort(), permitted]))
    .digest('hex');
  return { enabled, source, companions, dependencies, scoped, plannerKey };
}
