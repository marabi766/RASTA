import { createHash } from 'node:crypto';
import {
  PROVINCE_MODULE_REGISTRY,
  provinceServices,
  type ProvinceModule,
  type ProvinceService,
} from '@rasta/config';
import type { ReactElement } from 'react';

import { provinceNavigationHref, type PortalItem } from '@/app/nav';
import { provincePageProviders, provinceProfile } from '@/server/province';
import { StatusBadge } from '@/ui';
import { ProvinceBackup } from './ProvinceBackup';
import { ProvincePlanner, type ModuleOption, type NavigationFunction } from './ProvincePlanner';

const labels: Record<ProvinceModule, string> = {
  parts: 'سفارش مستقیم قطعات',
  procurement: 'تجمیع تقاضاها',
  rfq: 'استعلام محرمانهٔ قیمت',
  inventory: 'مدیریت موجودی انبار',
  'return-shipments': 'حمل مرجوعی قطعات',
  rewards: 'پاداش‌ها',
  insurance: 'بیمه',
};

const groups = [
  { title: 'خرید و تدارکات', modules: ['parts', 'procurement', 'rfq'] },
  { title: 'انبار و حمل', modules: ['inventory', 'return-shipments'] },
  { title: 'خدمات', modules: ['rewards', 'insurance'] },
] as const satisfies readonly { title: string; modules: readonly ProvinceModule[] }[];

const serviceLabels: Record<ProvinceService, string> = {
  identity: 'هویت',
  organization: 'سازمان‌ها',
  asset: 'دارایی‌ها',
  fleet: 'ناوگان',
  maintenance: 'نگهداری',
  marketplace: 'بازارگاه',
  procurement: 'تدارکات',
  supplier: 'تأمین‌کنندگان',
  inventory: 'انبار',
  construction: 'عمران',
  contract: 'قراردادها',
  economic: 'مالی',
  notification: 'اعلان‌ها',
  document: 'اسناد',
  audit: 'ممیزی',
  analytics: 'تحلیل داده',
};

// Keep deployment identifiers, service URLs and credentials on the server.
// The fingerprint must use the same canonical input as scripts/province-start.mjs.
// It detects an outdated or mismatched plan, never authorizes a change.

export function ProvinceConfiguration({
  operatorScope,
  navigation = [],
}: {
  operatorScope?: string;
  navigation?: readonly PortalItem[];
} = {}): ReactElement {
  const profile = provinceProfile();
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
  const options: ModuleOption[] = dependencies.map(({ id, services }) => ({
    id,
    label: labels[id],
    selected: enabled.has(id),
    requires: PROVINCE_MODULE_REGISTRY[id],
    services: [...services].map((service) => ({ service, label: serviceLabels[service] })),
  }));
  // Include role-permitted destinations before the live profile filter. Keep contextual URLs
  // and role data on the server, including for modules that are currently disabled.
  const scoped: NavigationFunction[] = [];
  for (const item of navigation) {
    const gate = provincePageProviders(provinceNavigationHref(item), dependencies);
    if (!gate) continue;
    scoped.push({
      label: item.label,
      providers: gate.providers,
      ...(gate.service && { service: serviceLabels[gate.service] }),
    });
  }
  // Remount the whole planner, including file reviews, on operator or access changes.
  // Keep the scope out of the client props and the canonical export fingerprint.
  const permitted = scoped.map((item) => JSON.stringify(item)).sort();
  const plannerKey = createHash('sha256')
    .update(JSON.stringify([operatorScope, source, [...companions].sort(), permitted]))
    .digest('hex');
  return (
    <ProvincePlanner
      options={options}
      companions={companions}
      navigation={scoped}
      source={source}
      key={plannerKey}
    >
      <p className="text-sm text-content-muted">
        این وضعیت‌ها از تنظیمات وب خوانده می‌شوند. دسترسی هر کاربر به نقش و مجوزهای او بستگی دارد.
      </p>
      <div dir="rtl" className="grid gap-4 lg:grid-cols-3">
        {groups.map(({ title, modules }) => (
          <div key={title}>
            <h3 className="font-semibold text-content">{title}</h3>
            <ul className="mt-2 space-y-3 text-sm">
              {modules.map((id) => {
                const active = enabled.has(id);
                const missing = PROVINCE_MODULE_REGISTRY[id].filter((dep) => !enabled.has(dep));
                return (
                  <li key={id}>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span>{labels[id]}</span>
                      <StatusBadge
                        status={active ? 'ACTIVE' : 'INACTIVE'}
                        label={active ? 'فعال' : 'غیرفعال'}
                      />
                    </div>
                    {missing.length > 0 && (
                      <p className="mt-1 text-content-muted">
                        برای فعال‌سازی، ابتدا {missing.map((dep) => labels[dep]).join(' و ')} را
                        فعال کنید.
                      </p>
                    )}
                  </li>
                );
              })}
            </ul>
          </div>
        ))}
      </div>
      <ProvinceBackup
        source={source}
        services={[...provinceServices(profile)].sort().map((service) => ({
          service,
          label: serviceLabels[service],
        }))}
      />
    </ProvincePlanner>
  );
}
