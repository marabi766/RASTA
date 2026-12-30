import {
  Activity,
  Award,
  Banknote,
  Bell,
  CalendarDays,
  Building2,
  ChartNoAxesCombined,
  CircleGauge,
  CircleHelp,
  ClipboardCheck,
  ClipboardPenLine,
  ClipboardList,
  Construction,
  Files,
  FileText,
  Gavel,
  Handshake,
  House,
  Mail,
  MapPinned,
  PackagePlus,
  Shield,
  ShoppingCart,
  Store,
  Tags,
  Truck,
  Undo2,
  Users,
  Wallet,
  Warehouse,
  Wrench,
  type LucideIcon,
} from 'lucide-react';
import { contextHref } from '@/lib/page-context';
import type { SidebarItem } from '@/ui';

/**
 * The portal's primary navigation, in one place.
 *
 * It was duplicated in each page while there was one page. A second screen is
 * the moment that stops being harmless: two copies drift, and the copy that
 * drifts is the one on the screen nobody opened while testing.
 *
 * **Only routes that exist are listed.** docs/16 § 16.6 maps many more, and a
 * link to a screen that answers 404 is a promise the product does not keep.
 * Each one joins this list when its page lands.
 *
 * ## A link is not a permission
 *
 * An entry may be shown to some roles only (`portalNavFor`), so a person is not
 * offered a screen that will refuse them. That is a courtesy and nothing more:
 * the backend decides who may read, and a person who opens the address anyway
 * is given its answer.
 */

const NAV_BEFORE_PROJECTS: readonly SidebarItem[] = [
  { href: '/', label: 'خانه' },
  { href: '/assets', label: 'ماشین‌آلات' },
  { href: '/drivers', label: 'راننده و تخصیص' },
  { href: '/usage', label: 'ثبت کارکرد' },
  { href: '/maintenance', label: 'نگهداری و تعمیرات' },
  { href: '/orders', label: 'سفارش‌ها' },
  { href: '/marketplace', label: 'بازار' },
];

/** Shown only to a role that may read return requests (`server/returns.ts`, `canReadReturns`). */
export const RETURNS_NAV_ITEM: SidebarItem = { href: '/returns', label: 'بازگشت کالا' };

/** Shown only to a role that may read projects (`server/portal-nav.ts`). */
const PROJECTS_ITEM: SidebarItem = { href: '/projects', label: 'پروژه‌های عمرانی' };

/** Shown only to a role that may read tenders, on either side (`server/portal-nav.ts`). */
const TENDERS_ITEM: SidebarItem = { href: '/tenders', label: 'مناقصه‌ها' };

/** Shown only to a role that may read contracts, on either side (`server/portal-nav.ts`). */
const CONTRACTS_ITEM: SidebarItem = { href: '/contracts', label: 'قراردادها' };

/** Shown only to a role that may read the supplier directory (`server/portal-nav.ts`). */
export const SUPPLIERS_ITEM: SidebarItem = { href: '/suppliers', label: 'تأمین‌کنندگان' };

/** Shown only to a role procurement-service admits to demands (`server/demand-commands.ts`). */
export const DEMANDS_NAV_ITEM: SidebarItem = {
  href: '/procurement/demands',
  label: 'نیازهای تدارکات',
};

export const PRESENTATION_NAV_ITEM: SidebarItem = {
  href: '/presentation',
  label: 'نقشه و گزارش استان',
};

/** The report also needs demands. Its fleet insights gate is fixed for the deployment. */
export function provinceNavigationHref(item: PortalItem): string {
  return item.href === PRESENTATION_NAV_ITEM.href ? DEMANDS_NAV_ITEM.href : item.href;
}

export const SELLER_OFFERS = '/marketplace/offers';
export const SELLER_NEW_PRODUCT = '/marketplace/products/new';
export const AGGREGATIONS = '/procurement/discovery';
export const BUYER_RFQS = 'buyer-rfqs';
export const INCOMING_SHIPMENTS = 'incoming-shipments';
export const SUPPLIER_INVITATIONS = 'supplier-invitations';
export const PURCHASE_REWARDS = '/rewards';

/** Stable destination for presentation and search, including views sharing the same route. */
export type PortalItem = SidebarItem & { readonly destination?: string };

const NAV_AFTER_PROJECTS: readonly SidebarItem[] = [
  { href: '/wallet', label: 'کیف پول' },
  { href: '/organizations', label: 'سازمان و اعضا' },
];

/** The entries every signed-in person is offered, none of them role-gated. */
export const PORTAL_NAV: readonly SidebarItem[] = [...NAV_BEFORE_PROJECTS, ...NAV_AFTER_PROJECTS];

/**
 * Offered only to the roles `GET /v1/settlements` admits, so it is not in
 * `PORTAL_NAV`; `portalNavFor` adds it for them.
 */
export const SETTLEMENTS_NAV_ITEM: SidebarItem = { href: '/settlements', label: 'تسویه‌ها' };

/** Shown only to a role that may read warehouses (`server/portal-nav.ts`). */
export const INVENTORY_NAV_ITEM: SidebarItem = { href: '/inventory', label: 'انبار' };
const INCOMING_SHIPMENTS_NAV_ITEM: PortalItem = {
  href: INVENTORY_NAV_ITEM.href,
  destination: INCOMING_SHIPMENTS,
  label: 'محموله‌های دریافتی',
};

/** The navigation for a caller, with role-gated entries only when they apply. */
export function portalNavFor(options: {
  readonly canReadProjects: boolean;
  readonly canReadTenders?: boolean;
  readonly canReadContracts?: boolean;
  readonly canReadSettlements?: boolean;
  readonly canReadInventory?: boolean;
  readonly canReadIncomingShipments?: boolean;
  readonly canReadSuppliers?: boolean;
  readonly canReadReturns?: boolean;
  readonly canManageSellerOffers?: boolean;
  readonly purchaseRewardsHref?: string;
  readonly canReadDemands?: boolean;
  readonly discoveryContext?: string;
  readonly canReadBuyerRfqs?: boolean;
  readonly canReadSupplierInvitations?: boolean;
}): readonly PortalItem[] {
  const context = options.discoveryContext;
  const before = options.canReadReturns
    ? NAV_BEFORE_PROJECTS.flatMap((item) =>
        item.href === '/orders' ? [item, RETURNS_NAV_ITEM] : [item],
      )
    : NAV_BEFORE_PROJECTS;
  const items = [
    ...before,
    ...(options.canManageSellerOffers
      ? [
          { href: SELLER_OFFERS, label: 'پیشنهادهای فروش سازمان' },
          { href: SELLER_NEW_PRODUCT, label: 'ثبت کالا یا خدمت جدید' },
        ]
      : []),
    ...(options.purchaseRewardsHref
      ? [
          {
            destination: PURCHASE_REWARDS,
            href: options.purchaseRewardsHref,
            label: 'پاداش خریدهای تکمیل‌شده',
          },
        ]
      : []),
    ...(options.canReadProjects ? [PROJECTS_ITEM] : []),
    ...(options.canReadTenders ? [TENDERS_ITEM] : []),
    ...(options.canReadContracts ? [CONTRACTS_ITEM] : []),
    ...(options.canReadInventory ? [INVENTORY_NAV_ITEM] : []),
    ...(!options.canReadInventory && options.canReadIncomingShipments
      ? [INCOMING_SHIPMENTS_NAV_ITEM]
      : []),
    ...(options.canReadSuppliers ? [SUPPLIERS_ITEM] : []),
    ...(options.canReadDemands ? [DEMANDS_NAV_ITEM] : []),
    ...(context && options.canReadDemands
      ? [{ href: AGGREGATIONS, label: 'تجمیع نیازهای خرید' }]
      : []),
    ...(context && options.canReadBuyerRfqs
      ? [
          {
            destination: BUYER_RFQS,
            href: contextHref(context, AGGREGATIONS, { view: 'buyer' }),
            label: 'استعلام‌های خرید',
          },
        ]
      : []),
    ...(context && options.canReadSupplierInvitations
      ? [
          {
            destination: SUPPLIER_INVITATIONS,
            href: contextHref(context, AGGREGATIONS, { view: 'supplier' }),
            label: 'دعوت‌نامه‌های استعلام قیمت',
          },
        ]
      : []),
    ...NAV_AFTER_PROJECTS,
  ];
  if (!options.canReadSettlements) return items;

  // After the wallet, the other money screen.
  const at = items.findIndex((item) => item.href === '/wallet');
  const index = at === -1 ? items.length : at + 1;
  return [...items.slice(0, index), SETTLEMENTS_NAV_ITEM, ...items.slice(index)];
}

export const FLEET_INSIGHTS_NAV_ITEM: SidebarItem = {
  href: '/fleet-insights',
  label: 'تحلیل ناوگان',
};
export const PLATFORM_ORGANIZATIONS_NAV_ITEM: SidebarItem = {
  href: '/platform/organizations',
  label: 'مدیریت سازمان‌ها',
};
export const PLATFORM_ADMIN_NAV_ITEM: SidebarItem = { href: '/platform', label: 'مدیریت سامانه' };
export const WORK_REPORT_NAV_ITEM: SidebarItem = { href: '/work-report', label: 'گزارش کار' };
export const ACTIVITY_NAV_ITEMS: readonly SidebarItem[] = [
  { href: '/activity-center', label: 'مرکز اعلان‌ها' },
  { href: '/calendar', label: 'تقویم شمسی' },
];
export const PORTAL_HELP_NAV_ITEM: SidebarItem = { href: '/help', label: 'راهنما' };

const FLEET_GROUP = 'ناوگان';
const PROCUREMENT_GROUP = 'تدارکات و بازار';
const CONSTRUCTION_GROUP = 'عملیات عمرانی';
const FINANCE_GROUP = 'مالی';
const ADMINISTRATION_GROUP = 'مدیریت';

interface NavigationAppearance {
  readonly icon: LucideIcon;
  readonly group?: string;
}

const NAVIGATION_APPEARANCE: Readonly<Partial<Record<string, NavigationAppearance>>> = {
  '/': { icon: House },
  '/assets': { icon: Truck, group: FLEET_GROUP },
  '/drivers': { icon: Users, group: FLEET_GROUP },
  '/usage': { icon: CircleGauge, group: FLEET_GROUP },
  '/fleet-insights': { icon: ChartNoAxesCombined, group: FLEET_GROUP },
  '/maintenance': { icon: Wrench, group: FLEET_GROUP },
  '/orders': { icon: ShoppingCart, group: PROCUREMENT_GROUP },
  [PURCHASE_REWARDS]: { icon: Award, group: PROCUREMENT_GROUP },
  '/returns': { icon: Undo2, group: PROCUREMENT_GROUP },
  '/marketplace': { icon: Store, group: PROCUREMENT_GROUP },
  [SELLER_OFFERS]: { icon: Tags, group: PROCUREMENT_GROUP },
  [SELLER_NEW_PRODUCT]: { icon: PackagePlus, group: PROCUREMENT_GROUP },
  '/inventory': { icon: Warehouse, group: PROCUREMENT_GROUP },
  [INCOMING_SHIPMENTS]: { icon: Truck, group: PROCUREMENT_GROUP },
  '/suppliers': { icon: Handshake, group: PROCUREMENT_GROUP },
  '/suppliers/reviews': { icon: ClipboardCheck, group: PROCUREMENT_GROUP },
  '/procurement/demands': { icon: ClipboardList, group: PROCUREMENT_GROUP },
  [AGGREGATIONS]: { icon: Files, group: PROCUREMENT_GROUP },
  [BUYER_RFQS]: { icon: FileText, group: PROCUREMENT_GROUP },
  [SUPPLIER_INVITATIONS]: { icon: Mail, group: PROCUREMENT_GROUP },
  '/projects': { icon: Construction, group: CONSTRUCTION_GROUP },
  '/tenders': { icon: Gavel, group: CONSTRUCTION_GROUP },
  '/contracts': { icon: FileText, group: CONSTRUCTION_GROUP },
  '/wallet': { icon: Wallet, group: FINANCE_GROUP },
  '/settlements': { icon: Banknote, group: FINANCE_GROUP },
  '/organizations': { icon: Building2, group: ADMINISTRATION_GROUP },
  '/presentation': { icon: MapPinned, group: ADMINISTRATION_GROUP },
  '/procurement/insights': { icon: ChartNoAxesCombined, group: PROCUREMENT_GROUP },
  '/platform': { icon: Shield, group: ADMINISTRATION_GROUP },
  '/platform/organizations': { icon: Building2, group: ADMINISTRATION_GROUP },
  '/work-report': { icon: Activity, group: ADMINISTRATION_GROUP },
  '/activity-center': { icon: Bell, group: 'پیگیری' },
  '/calendar': { icon: CalendarDays, group: 'پیگیری' },
  '/my-forms': { icon: ClipboardPenLine, group: 'پیگیری' },
  '/help': { icon: CircleHelp, group: 'پشتیبانی' },
};

export function portalNavAppearance(href: string): NavigationAppearance | undefined {
  return Object.hasOwn(NAVIGATION_APPEARANCE, href) ? NAVIGATION_APPEARANCE[href] : undefined;
}
