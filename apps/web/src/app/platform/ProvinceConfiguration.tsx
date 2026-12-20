import { PROVINCE_MODULE_REGISTRY, type ProvinceModule } from '@rasta/config';
import type { ReactElement } from 'react';

import { provinceProfile } from '@/server/province';
import { Section, StatusBadge } from '@/ui';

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

// Server-only projection. Keep the profile out of the interactive board and the home page.
export function ProvinceConfiguration(): ReactElement {
  const enabled = new Set(provinceProfile().modules);
  return (
    <Section headingId="province-configuration" title="پیکربندی استان">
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
    </Section>
  );
}
