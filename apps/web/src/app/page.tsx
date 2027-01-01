import { ArrowUpLeft, ClipboardCheck, LayoutGrid, ShieldCheck, UserRound } from 'lucide-react';
import { redirect } from 'next/navigation';
import {
  Alert,
  AppShell,
  ErrorState,
  Identifier,
  IsolatedText,
  Section,
  StatusBadge,
  TopBar,
} from '@/ui';
import { currentSession } from '@/server/current-session';
import { fetchDemoMode } from '@/server/demo-mode';
import { fetchOrders } from '@/server/orders';
import type { WebSession } from '@/server/session';
import { CONTEXT_PARAM } from '@/lib/page-context';
import { pageContext, pageHref } from '@/server/page-context';
import { provinceDiscoveryEnabled } from '@/server/province';
import { INBOX_PATH, readApproverInbox } from '@/server/rfq-approver-inbox';
import { canPlaceOrder } from '@/server/place-order';
import { fetchAssets } from '@/server/assets';
import { fetchShipments, fetchWarehouses } from '@/server/inventory';
import { inventoryCallerOf, mayOperateInventory, shipmentMovesFor } from '@/server/inventory-commands';
import { fetchProjects } from '@/server/projects';
import { fetchReturns, RETURN_ORDER_ID_PATTERN } from '@/server/returns';
import { EVALUATION_DISCREPANCY, fetchMyRewards, POINT_DISCREPANCY, PURCHASE_HISTORY } from '@/server/rewards';
import { roleLabel, userStatusLabel } from '@/lib/organization-fields';
import { displayName, fetchCurrentUser, membershipIn } from '@/server/identity';
import { Presentation } from '@/app/Presentation';
import { ProvinceBoard } from '@/app/platform/ProvinceBoard';
import { fetchProvinceSnapshot } from '@/server/province-overview';
import { fetchOrganization } from '@/server/organizations';
import { PortalSidebar, visiblePortalNavigation } from '@/app/PortalSidebar';
import Link, { type LinkProps } from 'next/link';
import {
  actingOrganizationId,
  actingOrganizationLabel,
  actingScope,
  sessionRoles,
} from '@/server/session-organization';

import {
  AGGREGATIONS,
  BUYER_RFQS,
  INCOMING_SHIPMENTS,
  PURCHASE_REWARDS,
  SELLER_OFFERS,
  SUPPLIER_INVITATIONS,
  portalNavAppearance,
} from './nav';
import { MembershipRecovery, OrganizationActions } from './OrganizationActions';
import { receiptQueueOrders } from './orders/OrdersScreen';
import styles from './workspace-home.module.css';

const PLATFORM_WORK = ['/platform', '/platform/organizations', '/work-report', '/organizations', '/help'] as const;
const HOME_SHORTCUT_LIMIT = 6;
const BUYER_RECEIPTS = 'buyer-receipts';
const BUYER_RECEIPT_REVIEW = 'buyer-receipt-review';
const RECEIPT_QUEUE = { role: 'BUYER', status: 'AWAITING_RECEIPT_CONFIRMATION' } as const;
const BUYER_RETURNS = 'buyer-returns';
const SUPPLIER_CONFIRMATIONS = 'supplier-confirmations';
const SUPPLIER_DISPATCHES = 'supplier-dispatches';
const SUPPLIER_RETURNS = 'supplier-returns';
const OUTBOUND_SHIPMENT = 'outbound-shipment';
const SHIPMENT_ID_PATTERN = /^SHP_[0-9A-HJKMNP-TV-Z]{26}$/;
const RETURN_QUEUES = [
  {
    destination: SUPPLIER_RETURNS,
    filter: { role: 'SUPPLIER', status: 'REQUESTED' },
    label: 'بازگشت‌های در انتظار بررسی فروشنده',
  },
  {
    destination: BUYER_RETURNS,
    filter: { role: 'BUYER', status: 'RESOLVED' },
    label: 'بازگشت‌های تعیین تکلیف‌شده',
  },
] as const;
const SELLER_LOW_STOCK = 'seller-low-stock';
const EVALUATED_RFQS = 'evaluated-rfqs';
const PENDING_APPROVALS = 'pending-approvals';
const PUBLISHED_INVITATIONS = 'published-invitations';
const OUTSTANDING_PURCHASES = 'outstanding-purchases';
const LATEST_OUTSTANDING_PURCHASE = 'latest-outstanding-purchase';
const PURCHASE_DISCREPANCIES = 'purchase-discrepancies';
const PURCHASE_SHORTFALLS = 'purchase-shortfalls';
const OUTSIDE_EVALUATION = 'outside-evaluation';
const DISCREPANCY_PROBE_LIMIT = 1;
const PURCHASE_FILTERS = [
  { destination: PURCHASE_DISCREPANCIES, discrepancy: POINT_DISCREPANCY, label: 'خریدهای دارای مغایرت امتیاز' },
  { destination: PURCHASE_SHORTFALLS, discrepancy: 'shortfall', label: 'خریدهای دارای کسری امتیاز' },
  { destination: OUTSIDE_EVALUATION, discrepancy: EVALUATION_DISCREPANCY, label: 'خریدهای دارای پاداش خارج از ارزیابی' },
] as const;
const ORGANIZATION_WORK = [
  '/marketplace', '/orders', BUYER_RECEIPTS, BUYER_RECEIPT_REVIEW, BUYER_RETURNS, SUPPLIER_CONFIRMATIONS, SUPPLIER_DISPATCHES,
  SUPPLIER_RETURNS, SELLER_OFFERS, SELLER_LOW_STOCK, OUTBOUND_SHIPMENT,
  '/procurement/demands', AGGREGATIONS, PENDING_APPROVALS, BUYER_RFQS, EVALUATED_RFQS,
  SUPPLIER_INVITATIONS, PUBLISHED_INVITATIONS,
  PURCHASE_REWARDS, OUTSTANDING_PURCHASES, LATEST_OUTSTANDING_PURCHASE,
  ...PURCHASE_FILTERS.map(filter => filter.destination),
  '/suppliers', '/inventory', INCOMING_SHIPMENTS, '/returns',
  '/assets', '/usage', '/organizations', '/projects', '/maintenance', '/drivers', '/help',
] as const;

const WORK_DESCRIPTION: Record<(typeof PLATFORM_WORK | typeof ORGANIZATION_WORK)[number], string> = {
  '/platform': 'وضعیت سراسری و مدیریت سامانه',
  '/platform/organizations': 'فهرست و پروندهٔ سازمان‌ها',
  '/work-report': 'مشاهده و پیگیری فعالیت‌ها',
  '/organizations': 'اعضا، نقش‌ها و پروندهٔ سازمان',
  '/assets': 'فهرست و پروندهٔ ماشین‌آلات',
  '/usage': 'مرور و ثبت کارکرد ماشین‌آلات',
  '/projects': 'مشاهده و پیگیری پروژه‌ها',
  '/inventory': 'انبارها و موجودی کالاها',
  [INCOMING_SHIPMENTS]: 'پیگیری محموله‌های ارسالی به سازمان شما',
  [OUTBOUND_SHIPMENT]: 'بررسی وضعیت ارسال یا تحویل محموله از انبار سازمان شما',
  '/marketplace': 'جست‌وجوی قطعات و مقایسهٔ پیشنهادها',
  '/orders': 'مشاهده و پیگیری سفارش‌ها',
  [BUYER_RECEIPTS]: 'بررسی سفارش‌های ارسال‌شده پیش از تأیید دریافت قطعات',
  [BUYER_RECEIPT_REVIEW]: 'اقلام و تعداد آن‌ها را با سفارش مقایسه کنید. باز کردن جزئیات، دریافت کالا را ثبت نمی‌کند.',
  [BUYER_RETURNS]: 'برای پیگیری اعتبار، جزئیات بازگشت را ببینید. تعیین تکلیف کالا به معنی بازپرداخت وجه نیست.',
  [SUPPLIER_CONFIRMATIONS]: 'بررسی سفارش‌های دریافتی قطعات پیش از تأیید یا رد',
  [SUPPLIER_DISPATCHES]: 'پیگیری سفارش‌های پذیرفته‌شده و ثبت ارسال قطعات',
  [SUPPLIER_RETURNS]: 'بررسی درخواست‌های خریداران برای بازگشت قطعات',
  [SELLER_OFFERS]: 'ثبت پیشنهاد فروش و ویرایش قیمت و موجودی قطعات',
  [SELLER_LOW_STOCK]: 'پیشنهادهای منتشرشده با موجودی کمتر از حداقل سفارش',
  '/procurement/demands': 'ثبت و پیگیری نیازهای خرید تجمیعی',
  [AGGREGATIONS]: 'پیگیری وضعیت و مهلت تجمیع نیازها',
  [PENDING_APPROVALS]: 'مشاهدهٔ سفارش‌های خرید در انتظار تأیید، بدون امکان ثبت تصمیم',
  [BUYER_RFQS]: 'مشاهدهٔ استعلام‌های محرمانهٔ سازمان خریدار',
  [EVALUATED_RFQS]: 'مرور استعلام‌های خرید پس از پایان ارزیابی',
  [SUPPLIER_INVITATIONS]: 'استعلام‌هایی که سازمان شما به آن‌ها دعوت شده است',
  [PUBLISHED_INVITATIONS]: 'بررسی مهلت ارسال پیشنهاد محرمانه برای دعوت‌نامه‌های سازمان شما',
  [PURCHASE_REWARDS]: 'مشاهدهٔ امتیازهای شما به تفکیک خرید در این سازمان',
  [OUTSTANDING_PURCHASES]: 'بررسی ارزیابی‌های اخیر شما در این سازمان. دریافت امتیاز قطعی نیست.',
  [LATEST_OUTSTANDING_PURCHASE]: 'بررسی آخرین خرید دارای امتیاز ثبت‌شده در صف ارزیابی‌های باز',
  [PURCHASE_DISCREPANCIES]: 'بررسی خریدهایی که امتیاز ثبت‌شده با امتیاز رزروشده تفاوت دارد',
  [PURCHASE_SHORTFALLS]: 'بررسی خریدهایی که امتیاز ثبت‌شدهٔ دست‌کم یک پاداش کمتر از مقدار رزروشده برای همان پاداش است',
  [OUTSIDE_EVALUATION]: 'بررسی خریدهایی که برای آن‌ها پاداشی خارج از قواعد ارزیابی اولیه ثبت شده است',
  '/suppliers': 'بررسی مشخصات و وضعیت تأمین‌کنندگان',
  '/returns': 'پیگیری درخواست‌های بازگشت کالا',
  '/maintenance': 'برنامه و سوابق نگهداری',
  '/drivers': 'راننده‌ها و تخصیص ماشین‌آلات',
  '/help': 'راهنمای کار با بخش‌های سامانه',
};

async function receiptReviewId(session: WebSession): Promise<string | null> {
  const result = await fetchOrders(session, RECEIPT_QUEUE);
  // Check the entire queue before filtering so a second row cannot be hidden by ineligibility.
  if (result.kind !== 'OK' || result.data.nextCursor !== null || result.data.items.length !== 1) {
    return null;
  }
  const [order] = result.data.items;
  if (
    !order ||
    !RETURN_ORDER_ID_PATTERN.test(order.id) ||
    !/^\S+$/.test(order.supplierOrganizationId) ||
    order.supplierOrganizationId === order.buyerOrganizationId ||
    order.completedAt !== null ||
    order.cancelledAt !== null ||
    order.cancellationReason !== null ||
    order.failureReason !== null
  ) {
    return null;
  }
  const [eligible] = receiptQueueOrders(result.data, await fetchDemoMode(session));
  return eligible?.id ?? null;
}

export const dynamic = 'force-dynamic';

export default async function HomePage() {
  const session = await currentSession();
  // Not a guard in the security sense — the gateway and every service decide
  // that independently. This is so a signed-out person sees a way in instead
  // of an error (docs/16 § 16.11).
  if (!session) redirect('/login');

  // The organisation's name when the page already has it (the membership the
  // user is acting under); the code stays as secondary text, and is all the
  // header has before — or without — that read. Acting under: the
  // organization the session is pinned to, the one every request names — not
  // identity's `activeOrganizationId`, nor the token's `org_id`, which a switch
  // made elsewhere moves (task 118).
  const actingOrganization = actingOrganizationId(session);
  // The roles drawn are the ones every request is decided on: the token's for
  // the organization this session is pinned to and every call names
  // (`sessionRoles`, task 118) — not the membership rows, and never the
  // token's active organization's, which a switch made elsewhere moves.
  const roles = sessionRoles(session) ?? [];
  const isPlatform = roles.includes('SYSTEM_ADMIN') && actingOrganization === null;
  const portalRole = roles.includes('SYSTEM_ADMIN')
    ? roles.includes('ORGANIZATION_ADMIN') ? 'مدیر سامانه و سازمان' : 'مدیر سامانه'
    : roles.includes('ORGANIZATION_ADMIN') ? 'مدیر سازمان' : null;
  // Identity can withdraw a membership before token renewal. Check only the
  // pinned membership before any tenant probes. Its rows never grant actions.
  const result = await fetchCurrentUser(session);
  const membership =
    result.kind === 'USER' ? membershipIn(result.user, actingOrganization) : undefined;
  if (actingOrganization && membership?.status !== 'ACTIVE') {
    return <MembershipRecovery context={pageContext(session)} session={session} result={result} />;
  }
  const navigation = visiblePortalNavigation(session, actingOrganization ? 'organization' : 'all');
  const visibleDestinations = new Set(navigation.map(({ destination, href }) => destination ?? href));
  const seller = visibleDestinations.has(SELLER_OFFERS);
  const buyer = canPlaceOrder(roles);
  const ordersVisible = actingOrganization && visibleDestinations.has('/orders');
  const returnQueues = actingOrganization && visibleDestinations.has('/returns')
    ? RETURN_QUEUES.filter(({ filter }) => filter.role === 'BUYER' ? buyer : seller)
    : [];
  const canReadPurchaseRewards = actingOrganization && visibleDestinations.has(PURCHASE_REWARDS);
  const inventoryCaller = inventoryCallerOf(session);
  const canFollowOutbound =
    actingOrganization && visibleDestinations.has('/inventory') && mayOperateInventory(inventoryCaller);
  const overviewRequests = actingOrganization ? [
    {href:'/assets', label:'ماشین‌آلات', read:fetchAssets},
    {href:'/projects', label:'پروژه‌های عمرانی', read:fetchProjects},
    {href:'/inventory', label:'انبارها', read:fetchWarehouses},
  ].filter(({ href }) => visibleDestinations.has(href)) : [];
  const [
    province, overview, returns, rewards, discrepancies, shipments, hasPendingApprovals, reviewOrderId,
  ] = await Promise.all([
    isPlatform ? fetchProvinceSnapshot(session) : null,
    Promise.all(overviewRequests.map(async ({ href, label, read }) => {
      const response = await read(session);
      if (response.kind !== 'OK') return null;
      return { href, label, count: response.data.items.length, more: response.data.hasMore };
    })),
    Promise.all(returnQueues.map(async ({ destination, filter, label }) => {
      const response = await fetchReturns(session, { side: filter.role, status: filter.status });
      if (response.kind !== 'OK') return null;
      const { items, nextCursor } = response.data;
      if (destination === BUYER_RETURNS && !items.length) return null;
      // One page bounds dashboard work. A cursor means the count is a lower bound.
      const count = items.length.toLocaleString('fa-IR');
      return {
        destination,
        href: pageHref(session, '/returns', filter),
        label: `${label} (${nextCursor ? 'دست‌کم ' : ''}${count})`,
      };
    })),
    canReadPurchaseRewards
      ? fetchMyRewards(session, undefined, undefined, PURCHASE_HISTORY)
      : null,
    // Each filter needs its own posted match, independent of outstanding evaluations.
    canReadPurchaseRewards
      ? Promise.all(PURCHASE_FILTERS.map(async filter => {
          const match = await fetchMyRewards(
            session, DISCREPANCY_PROBE_LIMIT, undefined, PURCHASE_HISTORY,
            undefined, {}, undefined, undefined, filter.discrepancy,
          );
          return match.kind === 'OK' && match.data.purchaseGroups?.length ? filter : null;
        }))
      : [],
    canFollowOutbound ? fetchShipments(session, { side: 'origin' }) : null,
    // The inbox checks RFQ access and validates the whole page. Keep only visibility here.
    actingOrganization && process.env.WEB_HAS_DISCOVERY_PAGES === 'true' && provinceDiscoveryEnabled('detail')
      ? readApproverInbox(session, { kind: 'bare', params: {} })
          .then(inbox => inbox.kind === 'OK' && inbox.items.length > 0)
      : false,
    ordersVisible && buyer ? receiptReviewId(session) : null,
  ]);
  const membershipName = membership?.organizationName ?? null;
  const organization =
    !membershipName && actingOrganization && visibleDestinations.has('/organizations')
      ? await fetchOrganization(session, actingOrganization)
      : null;
  const organizationName = membershipName ??
    (organization?.kind === 'OK' && organization.data.id === actingOrganization ? organization.data.name : null);
  const workOrder = isPlatform ? PLATFORM_WORK : ORGANIZATION_WORK;
  const queues = new Map<string, { href: LinkProps['href']; label: string }>();
  if (hasPendingApprovals) {
    queues.set(PENDING_APPROVALS, {
      // Pin even the first page so an old shortcut expires on an organization switch.
      href: { pathname: INBOX_PATH, query: { [CONTEXT_PARAM]: pageContext(session) } },
      label: 'کارتابل تأیید سفارش خرید',
    });
  }
  if (ordersVisible) {
    if (buyer) {
      queues.set(BUYER_RECEIPTS, {
        href: pageHref(session, '/orders', RECEIPT_QUEUE),
        label: 'سفارش‌های در انتظار تأیید دریافت',
      });
      if (reviewOrderId) {
        queues.set(BUYER_RECEIPT_REVIEW, {
          href: pageHref(session, `/orders/${encodeURIComponent(reviewOrderId)}`, RECEIPT_QUEUE),
          label: 'بررسی سفارش پیش از تأیید دریافت',
        });
      }
    }
    if (seller) {
      queues.set(SUPPLIER_CONFIRMATIONS, {
        href: pageHref(session, '/orders', { role: 'SUPPLIER', status: 'FUNDS_HELD' }),
        label: 'سفارش‌های در انتظار تأیید فروشنده',
      });
      queues.set(SUPPLIER_DISPATCHES, {
        href: pageHref(session, '/orders', { role: 'SUPPLIER', status: 'CONFIRMED' }),
        label: 'سفارش‌های آمادهٔ ارسال',
      });
    }
  }
  for (const queue of returns) {
    if (queue) queues.set(queue.destination, queue);
  }
  if (shipments?.kind === 'OK') {
    // Keep the dashboard to one page and use the same move rules as shipment detail.
    const shipment = shipments.data.items.find(item =>
      SHIPMENT_ID_PATTERN.test(item.id) && shipmentMovesFor(inventoryCaller, item).length > 0,
    );
    if (shipment) {
      queues.set(OUTBOUND_SHIPMENT, {
        href: pageHref(session, `/inventory/shipments/${encodeURIComponent(shipment.id)}`, { from: 'home' }),
        label: 'پیگیری محمولهٔ خروجی',
      });
    }
  }
  if (actingOrganization && seller) {
    queues.set(SELLER_LOW_STOCK, {
      href: pageHref(session, SELLER_OFFERS, { status: 'LOW_STOCK' }),
      label: 'کمبود موجودی قطعات',
    });
  }
  if (actingOrganization && visibleDestinations.has(BUYER_RFQS)) {
    queues.set(EVALUATED_RFQS, {
      href: pageHref(session, AGGREGATIONS, { view: 'buyer', status: 'EVALUATED' }),
      label: 'استعلام‌های ارزیابی‌شده',
    });
  }
  if (actingOrganization && visibleDestinations.has(SUPPLIER_INVITATIONS)) {
    queues.set(PUBLISHED_INVITATIONS, {
      href: pageHref(session, AGGREGATIONS, { view: 'supplier', status: 'PUBLISHED' }),
      label: 'دعوت‌نامه‌های استعلام منتشرشده',
    });
  }
  // Outstanding evaluations have their own cursor, so the page length is not a total.
  if (rewards?.kind === 'OK' && rewards.data.outstandingPurchases?.length) {
    queues.set(OUTSTANDING_PURCHASES, {
      href: pageHref(session, `${PURCHASE_REWARDS}#${OUTSTANDING_PURCHASES}`, { history: PURCHASE_HISTORY }),
      label: 'ارزیابی‌های خرید با امتیاز ثبت‌نشده',
    });
    // The reader validates newest-first order. Some evaluations have no linked grant yet.
    const latest = rewards.data.outstandingPurchases.find(row => row.detailToken);
    if (latest?.detailToken) {
      queues.set(LATEST_OUTSTANDING_PURCHASE, {
        href: pageHref(session, `${PURCHASE_REWARDS}#recent-grants`, {
          history: PURCHASE_HISTORY, detail: latest.detailToken,
        }),
        label: 'جزئیات آخرین خرید امتیازدار در صف',
      });
    }
  }
  for (const filter of discrepancies) {
    if (!filter) continue;
    queues.set(filter.destination, {
      href: pageHref(session, PURCHASE_REWARDS, { history: PURCHASE_HISTORY, discrepancy: filter.discrepancy }),
      label: filter.label,
    });
  }
  // Filtered queues must not displace the full RFQ lists or other shortcuts.
  const shortcutLimit =
    HOME_SHORTCUT_LIMIT + (seller ? 1 : 0) + queues.size + (visibleDestinations.has(PURCHASE_REWARDS) ? 1 : 0);
  const shortcuts = workOrder.flatMap(href => {
    const item = queues.get(href) ?? navigation.find(entry => (entry.destination ?? entry.href) === href);
    if (!item) return [];
    const label = href === '/marketplace' ? 'بازارگاه قطعات'
      : href === '/procurement/demands' ? 'خرید تجمیعی' : item.label;
    return [{ ...item, destination: href, label }];
  }).slice(0, shortcutLimit);
  const scopeName = organizationName ?? (
    actingOrganization ? 'سازمان فعال' : isPlatform ? 'مدیریت سراسری رستا' : 'حساب کاربری رستا'
  );

  return (
    <AppShell
      key={actingScope(session)}
      topBar={
        <TopBar
          organizationName={organizationName ?? (actingOrganization ? 'سازمان فعال' : actingOrganizationLabel(session))}
          logoutCsrfToken={session.csrfToken}
        />
      }
      sidebar={<PortalSidebar session={session} currentHref="/" />}
    >
      {navigation.some(item => item.href === '/presentation') && (
        <div className="flex flex-wrap items-center gap-3 font-bold text-accent-on-surface">
          <Link href="/presentation">نقشه و گزارش استان</Link>
          {navigation.some(item => item.href === '/procurement/insights') && (
            <Link href="/procurement/insights">تحلیل خرید تجمیعی</Link>
          )}
        </div>
      )}
      {isPlatform ? (
        <>
          <header className="flex flex-wrap items-center justify-between gap-2 text-content">
            <h1 className="flex items-center gap-2 text-xl font-bold"><LayoutGrid size={18} aria-hidden /> خانه</h1>
            {result.kind === 'USER' && (
              <span className="inline-flex flex-wrap items-center gap-2">
                <IsolatedText>{displayName(result.user)}</IsolatedText>
                <span data-portal-role className="text-sm text-accent-on-surface">{portalRole}</span>
              </span>
            )}
            <Presentation />
          </header>
          <ProvinceBoard data={province} compact />
        </>
      ) : (
        <header className={styles.hero}>
          <div className={styles.heroContent}>
            <h1 className={styles.eyebrow}><LayoutGrid size={18} aria-hidden /> خانه</h1>
            <p className={styles.scopeName}>{scopeName}</p>
            {result.kind === 'USER' ? (
              <p className={styles.welcome}>
                <UserRound size={17} aria-hidden />
                <IsolatedText>{displayName(result.user)}</IsolatedText>
                {portalRole && (
                  <span data-portal-role className="text-primary-200 text-xs font-semibold">
                    <span aria-hidden="true" className="me-2">·</span>{portalRole}
                  </span>
                )}
              </p>
            ) : null}
          </div>
          <div className={styles.network} aria-hidden="true" />
        </header>
      )}

      {result.kind === 'USER' && !actingOrganization && !isPlatform ? (
        <Alert tone="info">
          دسترسی به بخش‌های عملیاتی به عضویت سازمانی نیاز دارد.{' '}
          <Link href="/help" className="font-semibold underline underline-offset-4">راهنمای دسترسی</Link>
        </Alert>
      ) : null}

      {result.kind === 'UNAVAILABLE' ? (
        <ErrorState correlationId={result.correlationId} code={`UPSTREAM_${result.status}`} />
      ) : null}
      {result.kind === 'MALFORMED' ? (
        <ErrorState correlationId={result.correlationId} code="CONTRACT_MISMATCH" />
      ) : null}

      {overview.some(item => item !== null) ? (
        <ul className={styles.overview} aria-label="خلاصهٔ سازمان">
          {overview.map(item => {
            if (!item) return null;
            const Icon = portalNavAppearance(item.href)?.icon;
            const count = item.count.toLocaleString('fa-IR');
            return (
              <li key={item.href}>
                <Link href={item.href} className={styles.overviewLink}>
                  {Icon ? <Icon size={19} strokeWidth={1.8} aria-hidden /> : null}
                  <span>{item.label}</span>
                  <bdi>{item.more ? `${count}+` : count}</bdi>
                </Link>
              </li>
            );
          })}
        </ul>
      ) : null}

      {shortcuts.length > 0 ? (
        <section className={styles.shortcuts} aria-labelledby="home-shortcuts">
          <h2 id="home-shortcuts" className="text-lg font-bold text-content">دسترسی سریع</h2>
          <ul className={styles.shortcutGrid}>
            {shortcuts.map(({ href, label, destination }) => {
              const Icon = queues.has(destination) ? ClipboardCheck : portalNavAppearance(destination)?.icon;
              const descriptionId = `shortcut-${destination.replace(/^\//, '').replace(/[^a-z0-9-]/g, '-')}`;
              return (
                <li key={destination}>
                  <Link
                    href={href}
                    prefetch={
                      destination === PENDING_APPROVALS || destination === BUYER_RECEIPT_REVIEW
                        ? false
                        : null
                    }
                    className={styles.shortcut}
                    aria-label={label}
                    aria-describedby={descriptionId}
                  >
                    <span className={styles.shortcutIcon}>{Icon ? <Icon size={22} strokeWidth={1.8} aria-hidden /> : null}</span>
                    <span className={styles.shortcutText}>
                      <strong>{label}</strong>
                      <small id={descriptionId}>{WORK_DESCRIPTION[destination]}</small>
                    </span>
                    <ArrowUpLeft size={17} className={styles.shortcutArrow} aria-hidden />
                  </Link>
                </li>
              );
            })}
          </ul>
        </section>
      ) : null}

      {actingOrganization ? (
        <OrganizationActions navigation={navigation} hasPendingApprovals={hasPendingApprovals} />
      ) : null}

      {result.kind === 'USER' ? (
        <div className={styles.detailGrid}>
          <Section headingId="account" title={<span className={styles.sectionTitle}><UserRound size={19} aria-hidden /> حساب شما</span>}>
            <dl className={styles.account}>
              <div>
                <dt>نام کاربری</dt>
                <dd><Identifier>{result.user.username}</Identifier></dd>
              </div>
              <div>
                <dt>وضعیت حساب</dt>
                <dd><StatusBadge status={result.user.status} label={userStatusLabel(result.user.status)} /></dd>
              </div>
            </dl>
          </Section>
          <Section
            headingId="roles"
            title={
              <span className={styles.sectionTitle}>
                <ShieldCheck size={19} aria-hidden />
                {actingOrganization === null ? 'دسترسی سراسری حساب' : 'دسترسی شما در این سازمان'}
              </span>
            }
          >
            {roles.length > 0 ? (
              <ul className="flex flex-wrap gap-2">
                {roles.map(role => <li key={role} className={styles.role}>{roleLabel(role)}</li>)}
              </ul>
            ) : (
              <Alert tone="info" title="نقشی در این سازمان ثبت نشده">
                برای فعال شدن دسترسی، با مدیر سازمان تماس بگیرید.
              </Alert>
            )}
          </Section>
        </div>
      ) : null}
    </AppShell>
  );
}
