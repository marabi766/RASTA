import {
  PROVINCE_MODULE_REGISTRY,
  provinceServices,
  type ProvinceModule,
  type ProvinceService,
} from '@rasta/config';
import type { ReactElement } from 'react';

import type { PortalItem } from '@/app/nav';
import { provinceProfile } from '@/server/province';
import { StatusBadge } from '@/ui';
import { checkProvincePlan, openProvinceDestination } from './actions';
import { groups, plannerScope } from './planner-scope';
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

export function ProvinceConfiguration({
  operatorScope,
  csrfToken,
  navigation = [],
  visibleNavigation = [],
}: {
  operatorScope?: string;
  csrfToken?: string;
  navigation?: readonly PortalItem[];
  visibleNavigation?: readonly PortalItem[];
} = {}): ReactElement {
  const profile = provinceProfile();
  const { enabled, dependencies, source, companions, scoped, plannerKey, editorKey, sessionKey } =
    plannerScope(profile, operatorScope, navigation, visibleNavigation, csrfToken);
  const options: ModuleOption[] = dependencies.map(({ id, services }) => ({
    id,
    label: labels[id],
    selected: enabled.has(id),
    requires: PROVINCE_MODULE_REGISTRY[id],
    services: [...services].map((service) => ({ service, label: serviceLabels[service] })),
  }));
  const permitted: NavigationFunction[] = scoped.map(
    ({ label, providers, service, entryKey, liveHref }) => ({
      label,
      providers,
      ...(service && { service: serviceLabels[service] }),
      ...(liveHref &&
        operatorScope &&
        csrfToken && {
          openAction: openProvinceDestination.bind(null, {
            reviewKey: plannerKey,
            csrfToken,
            entryKey,
          }),
        }),
    }),
  );
  return (
    <ProvincePlanner
      options={options}
      companions={companions}
      navigation={permitted}
      checkDownloadAction={
        operatorScope && csrfToken
          ? checkProvincePlan.bind(null, { reviewKey: plannerKey, csrfToken })
          : undefined
      }
      source={source}
      key={sessionKey}
      editorKey={editorKey}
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
