import { canPresent } from '@/server/presentation-view';
import { Sidebar } from '@/ui';
import { canReadFleetInsights } from '@/server/fleet-insights';
import { pageContext } from '@/server/page-context';
import { hasSellerRole, portalNavForPlan, portalNavForSession } from '@/server/portal-nav';
import { provincePageEnabled } from '@/server/province';
import { globalRealmRoles } from '@/server/realm-roles';
import { canRegisterProduct } from '@/server/seller-products';
import type { WebSession } from '@/server/session';
import { actingOrganizationId, sessionRoles } from '@/server/session-organization';
import { PLATFORM_ROLES } from '@/server/supplier-commands';

import { PageThemeOwner } from './PageThemeOwner';
import {
  ACTIVITY_NAV_ITEMS,
  DEMANDS_NAV_ITEM,
  FLEET_INSIGHTS_NAV_ITEM,
  PLATFORM_ADMIN_NAV_ITEM,
  PLATFORM_ORGANIZATIONS_NAV_ITEM,
  PORTAL_HELP_NAV_ITEM,
  PRESENTATION_NAV_ITEM,
  SELLER_NEW_PRODUCT,
  SUPPLIERS_ITEM,
  WORK_REPORT_NAV_ITEM,
  type PortalItem,
  portalNavAppearance,
  provinceNavigationHref,
} from './nav';
import {
  REVIEW_PATH,
  reviewsHref,
  supplierReviewsAvailable,
} from './suppliers/reviews/review-navigation';

export function visiblePortalNavigation(
  session: WebSession,
  scope: 'all' | 'organization' = 'all',
): readonly PortalItem[] {
  return scopedPortalNavigation(session, scope);
}

/** Only ProvinceConfiguration projects these candidates into labels and module requirements. */
export function prospectivePortalNavigation(session: WebSession): readonly PortalItem[] {
  return scopedPortalNavigation(session, 'plan');
}

function scopedPortalNavigation(
  session: WebSession,
  scope: 'all' | 'organization' | 'plan',
): readonly PortalItem[] {
  const planning = scope === 'plan';
  const items = planning ? portalNavForPlan(session) : portalNavForSession(session);
  const hasOrganization = actingOrganizationId(session) !== null;
  const organizationOnly = scope === 'organization';
  if (organizationOnly && !hasOrganization) return [];
  const isSystemAdmin = globalRealmRoles(session.accessToken).includes('SYSTEM_ADMIN');
  const roles = sessionRoles(session) ?? [];
  const isAuditor = roles.includes('AUDITOR');
  const canUseMarketplace = roles.includes('PROCUREMENT_USER') || hasSellerRole(roles);
  const scopedItems = items.filter(({ href }) => {
    if (href === '/') return !organizationOnly;
    if (isAuditor) return false;
    if (!hasOrganization) return href === '/organizations' && isSystemAdmin;
    // Both seller entries already require a seller role. Registration also checks live parts.
    if (href === SELLER_NEW_PRODUCT && !planning) return canRegisterProduct(session);
    if (href === '/orders' || href === '/marketplace') return canUseMarketplace;
    if (href === '/wallet' || href === '/settlements') {
      return process.env.WEB_ECONOMIC_NAV_AVAILABLE !== 'false';
    }
    return true;
  });
  // The scoped directory already requires a tenant and excludes auditors.
  const directory = scopedItems.findIndex(({ href }) => href === SUPPLIERS_ITEM.href);
  if (
    directory !== -1 &&
    roles.some((role) => PLATFORM_ROLES.includes(role)) &&
    (planning || supplierReviewsAvailable())
  ) {
    scopedItems.splice(directory + 1, 0, {
      destination: REVIEW_PATH,
      href: reviewsHref(pageContext(session)),
      label: 'صف بررسی صلاحیت تأمین‌کنندگان',
    });
  }
  const canReadWorkReport =
    !roles.includes('AUDITOR') &&
    (isSystemAdmin || (hasOrganization && roles.includes('UNION_ADMIN')));

  if (provincePageEnabled(FLEET_INSIGHTS_NAV_ITEM.href) && canReadFleetInsights(session)) {
    scopedItems.push(FLEET_INSIGHTS_NAV_ITEM);
  }
  // For a platform administrator the work report is platform-wide.
  if (isSystemAdmin && !organizationOnly) {
    scopedItems.push(PLATFORM_ADMIN_NAV_ITEM, PLATFORM_ORGANIZATIONS_NAV_ITEM);
  }
  if (canReadWorkReport && !(organizationOnly && isSystemAdmin)) {
    scopedItems.push(WORK_REPORT_NAV_ITEM);
  }
  if (organizationOnly) return scopedItems;

  return [
    ...scopedItems,
    ...(provincePageEnabled(FLEET_INSIGHTS_NAV_ITEM.href) &&
    canPresent(session) &&
    (planning || provincePageEnabled(provinceNavigationHref(PRESENTATION_NAV_ITEM)))
      ? [PRESENTATION_NAV_ITEM]
      : []),
    ...(provincePageEnabled(FLEET_INSIGHTS_NAV_ITEM.href) &&
    hasOrganization &&
    scopedItems.some((item) => (item.destination ?? item.href) === DEMANDS_NAV_ITEM.href)
      ? [{ href: '/procurement/insights', label: 'تحلیل خرید تجمیعی' }]
      : []),
    ...(hasOrganization || isSystemAdmin ? ACTIVITY_NAV_ITEMS : []),
    { href: '/my-forms', label: 'فرم‌های من' },
    PORTAL_HELP_NAV_ITEM,
  ];
}

/**
 * The portal sidebar, with the navigation this person may be offered.
 *
 * A server component: the session stays on the server and only the rendered
 * links reach the page. The links are drawn from the access token's own roles
 * (`portalNavForSession`), so no page has to read `/v1/users/me` for them.
 *
 * It also carries the page's theme owner (`PageThemeOwner`): every shell page
 * draws this, and it is rendered by the page's own request, which the root
 * layout is not.
 */
export function PortalSidebar({
  session,
  currentHref,
}: {
  session: WebSession;
  currentHref: string;
}): React.JSX.Element {
  const navigation = visiblePortalNavigation(session).map((item) => {
    const appearance = portalNavAppearance(item.destination ?? item.href);
    if (!appearance) return item;

    const { icon: Icon, group } = appearance;
    return { ...item, icon: <Icon size={19} strokeWidth={1.8} />, group };
  });

  return (
    <>
      <PageThemeOwner subject={session.subject} />
      <Sidebar
        items={navigation}
        currentHref={
          navigation.find((item) => item.destination === currentHref)?.href ?? currentHref
        }
        collapsible
      />
    </>
  );
}
