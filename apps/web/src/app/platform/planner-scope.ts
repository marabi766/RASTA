import { createHash } from 'node:crypto';
import {
  PROVINCE_MODULE_REGISTRY,
  provinceServices,
  type ProvinceModule,
  type ProvinceProfile,
  type ProvinceService,
} from '@rasta/config';

import { portalNavAppearance, provinceNavigationHref, type PortalItem } from '@/app/nav';
import { REVIEW_PATH, reviewsHref } from '@/app/suppliers/reviews/review-navigation';
import { CONTEXT_PARAM, withContext } from '@/lib/page-context';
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
  editorKey: string;
  sessionKey: string;
  plannerKey: string;
}

// Insurance is on an individual machine's page. Start at the authorized list
// without picking an asset for the operator or granting access to any record.
const ASSET_LIST = '/assets';
const INSURANCE_GATE = '/insurance-policies';
const INSURANCE_DESTINATION = 'بیمهٔ ماشین‌آلات (انتخاب ماشین)';

// Keep different discovery views distinct, but resolve the current context only at open time.
function navigationKey(item: PortalItem): string {
  return createHash('sha256')
    .update(JSON.stringify([item.label, item.destination, withContext('', item.href)]))
    .digest('hex');
}

function currentLiveHref(item: PortalItem, href: string | undefined): string | null {
  if (!href) return null;
  const [path, query] = href.split(/[?#]/, 2);
  if (path !== REVIEW_PATH && item.destination !== REVIEW_PATH) return href;
  // The stable key omits ctx. Only open the default inbox bound to this same tenant.
  const context = new URLSearchParams(query).get(CONTEXT_PARAM);
  return item.destination === REVIEW_PATH &&
    context &&
    href === item.href &&
    href === reviewsHref(context)
    ? href
    : null;
}

// The public source matches scripts/province-start.mjs. Local review keys are
// separate so neither administrator identity nor permissions enter the export.
export function plannerScope(
  profile: ProvinceProfile,
  operatorScope: string | undefined,
  navigation: readonly PortalItem[],
  visibleNavigation: readonly PortalItem[] = [],
  csrfToken?: string,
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
    const entryKey = navigationKey(item);
    const insurance =
      item.href === ASSET_LIST && !item.destination && live.get(entryKey) === ASSET_LIST;
    const gate = provincePageProviders(
      insurance ? INSURANCE_GATE : provinceNavigationHref(item),
      dependencies,
    );
    if (!gate) continue;
    const active = gate.providers.some((id) => enabled.has(id));
    const liveHref = active ? currentLiveHref(item, live.get(entryKey)) : null;
    // A provider alone cannot establish that this operator can currently see an entry.
    // Keep prospective entries for modules the draft would enable.
    if (active && operatorScope && !liveHref) continue;
    scoped.push({
      label: insurance ? INSURANCE_DESTINATION : item.label,
      ...gate,
      entryKey,
      liveHref,
    });
  }
  // A new catalog or menu invalidates the editor, including imported evidence.
  const permitted = scoped
    .map(({ liveHref, ...item }) => JSON.stringify([item, liveHref !== null]))
    .sort();
  const catalog = dependencies.map(({ id, services }) => [
    id,
    [...PROVINCE_MODULE_REGISTRY[id]].sort(),
    [...services].sort(),
  ]);
  const editorKey = createHash('sha256')
    .update(JSON.stringify([source, catalog, [...companions].sort(), permitted]))
    .digest('hex');
  const plannerKey = createHash('sha256')
    .update(JSON.stringify([operatorScope, editorKey]))
    .digest('hex');
  // Only an explicit review may carry module edits across editor versions.
  // The operator scope already binds the acting organization and verified account.
  const sessionKey =
    operatorScope && csrfToken
      ? createHash('sha256')
          .update(JSON.stringify([operatorScope, profile.provinceId, csrfToken]))
          .digest('hex')
      : plannerKey;
  return { enabled, source, companions, dependencies, scoped, editorKey, sessionKey, plannerKey };
}
