import { visiblePortalNavigation } from '@/app/PortalSidebar';
import {
  AGGREGATIONS,
  BUYER_RFQS,
  INCOMING_SHIPMENTS,
  PURCHASE_REWARDS,
  SELLER_OFFERS,
  SUPPLIER_INVITATIONS,
} from '@/app/nav';
import { ownValue } from '@/lib/own-key';
import { fetchOrganization, fetchOrganizationDirectory } from '@/server/organizations';
import type { WebSession } from '@/server/session';
import { actingOrganizationId, sessionRoles } from '@/server/session-organization';

import type { SearchEntry } from './match';
import {
  readOperationalSearchSources,
  readWithinSearchDeadline,
  SUPPLIER_DIRECTORY,
  type SearchRecordCoverage,
} from './records';

const MODULE_ALIASES: Readonly<Record<string, readonly string[]>> = {
  '/': ['خانه', 'میز کار', 'پیشخوان', 'داشبورد'],
  '/assets': ['دارایی', 'ماشین آلات', 'ماشین', 'تجهیزات'],
  '/drivers': ['ناوگان', 'رانندگان', 'تخصیص خودرو'],
  '/usage': ['کارکرد ماشین', 'ساعت کار', 'بهره برداری'],
  '/maintenance': ['تعمیر', 'سرویس', 'درخواست تعمیر'],
  '/orders': ['سفارش خرید', 'خرید'],
  [PURCHASE_REWARDS]: ['پاداش خرید', 'تاریخچهٔ پاداش خرید', 'امتیاز خرید'],
  '/marketplace': ['بازارچه', 'کالا', 'خدمات', 'خرید کالا', 'خرید مستقیم قطعات'],
  [SELLER_OFFERS]: ['پیشنهاد فروش', 'فروش قطعات'],
  '/returns': ['مرجوعی', 'عودت', 'بازگشت خرید'],
  '/projects': ['عمران', 'پروژه', 'پیمان'],
  '/tenders': ['مناقصه', 'فراخوان', 'پیشنهاد قیمت'],
  '/contracts': ['قرارداد', 'پیمان', 'صورت وضعیت'],
  '/inventory': ['موجودی', 'انبارداری', 'محموله'],
  [INCOMING_SHIPMENTS]: ['محموله', 'دریافت', 'انبار'],
  [SUPPLIER_DIRECTORY]: ['تأمین کننده', 'فروشنده'],
  '/procurement/demands': ['درخواست خرید', 'نیاز', 'تدارکات', 'خرید تجمیعی'],
  [AGGREGATIONS]: ['تجمیع تقاضا', 'خرید تجمیعی'],
  [BUYER_RFQS]: ['استعلام محرمانه', 'استعلام قیمت خریدار', 'RFQ'],
  [SUPPLIER_INVITATIONS]: ['استعلام محرمانه', 'دعوت تأمین‌کننده', 'RFQ'],
  '/wallet': ['پرداخت', 'مالی', 'کیف پول'],
  '/settlements': ['تسویه حساب', 'مطالبات'],
  '/organizations': ['اعضا', 'عضویت', 'نقش سازمانی', 'سازمان‌ها'],
  '/help': ['راهنما', 'آموزش', 'پشتیبانی'],
  '/work-report': ['گزارش فعالیت', 'گزارش کار', 'رویدادها'],
};

type OrganizationResults = { entries: SearchEntry[]; available: boolean };

async function readOrganizations(session: WebSession): Promise<OrganizationResults> {
  const organizationId = actingOrganizationId(session);
  if (organizationId !== null) {
    const result = await fetchOrganization(session, organizationId);
    if (result.kind !== 'OK') {
      return { entries: [], available: result.kind === 'FORBIDDEN' || result.kind === 'NOT_FOUND' };
    }
    if (result.data.id !== organizationId) return { entries: [], available: false };
    return {
      entries: [
        {
          id: 'active-organization',
          title: result.data.name,
          description: 'سازمان فعال',
          href: '/organizations#organization-profile',
          group: 'organization',
        },
      ],
      available: true,
    };
  }

  if (!sessionRoles(session)?.includes('SYSTEM_ADMIN')) return { entries: [], available: true };

  const directory = await fetchOrganizationDirectory(session);
  if (directory.kind !== 'OK') {
    return { entries: [], available: directory.kind === 'FORBIDDEN' };
  }
  return {
    entries: directory.data.map((entry) => ({
      id: entry.id,
      title: entry.name,
      description: [entry.metadata?.directoryOffice, entry.metadata?.directoryCounty]
        .filter(Boolean)
        .join(' · '),
      href: '/organizations#organization-directory',
      group: 'organization',
    })),
    available: true,
  };
}

export async function loadSearchCatalog(
  session: WebSession,
): Promise<{
  entries: SearchEntry[];
  organizationsAvailable: boolean;
  recordCoverage: SearchRecordCoverage[];
}> {
  const navigation = visiblePortalNavigation(session).filter(({ href }) => href !== '/search');
  const visibleDestinations = new Set(
    navigation.map(({ href, destination = href }) => destination),
  );
  const operationalReads = readOperationalSearchSources(session, visibleDestinations);
  const [organizations, ...records] = await Promise.all([
    visibleDestinations.has('/organizations')
      ? readWithinSearchDeadline(readOrganizations(session))
      : { entries: [], available: true },
    ...operationalReads,
  ]);
  const recordCoverage = records.flatMap(({ coverage }) => (coverage ? [coverage] : []));
  // The supplier reader owns the context-bound directory link. A denied read has no shortcut.
  const directory = recordCoverage.find(({ group }) => group === 'supplier');
  const modules = navigation.flatMap(({ href, label, destination = href }): SearchEntry[] => {
    const target = destination === SUPPLIER_DIRECTORY ? directory?.href : href;
    if (!target) return [];
    return [
      {
        id: destination,
        title: label,
        href: target,
        group: 'module',
        aliases: ownValue(MODULE_ALIASES, destination),
      },
    ];
  });
  return {
    entries: [
      ...modules,
      ...(organizations?.entries ?? []),
      ...records.flatMap(({ entries }) => entries),
    ],
    organizationsAvailable: organizations?.available ?? false,
    recordCoverage,
  };
}
