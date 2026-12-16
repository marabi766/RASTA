import { Sidebar } from '@/ui';
import { canReadFleetInsights } from '@/server/fleet-insights';
import { portalNavForSession } from '@/server/portal-nav';
import { provincePageEnabled } from '@/server/province';
import { globalRealmRoles } from '@/server/realm-roles';
import type { WebSession } from '@/server/session';
import { actingOrganizationId, sessionRoles } from '@/server/session-organization';

import { PageThemeOwner } from './PageThemeOwner';
import {
  ACTIVITY_NAV_ITEMS,
  FLEET_INSIGHTS_NAV_ITEM,
  PLATFORM_ADMIN_NAV_ITEM,
  PLATFORM_ORGANIZATIONS_NAV_ITEM,
  PORTAL_HELP_NAV_ITEM,
  WORK_REPORT_NAV_ITEM,
  type PortalItem,
  portalNavAppearance,
} from './nav';

export function visiblePortalNavigation(session: WebSession): readonly PortalItem[] {
  const items = portalNavForSession(session);
  const hasOrganization = actingOrganizationId(session) !== null;
  const isSystemAdmin = globalRealmRoles(session.accessToken).includes('SYSTEM_ADMIN');
  const roles = sessionRoles(session) ?? [];
  const isAuditor = roles.includes('AUDITOR');
  const canUseMarketplace = roles.some(role =>
    ['SYSTEM_ADMIN', 'UNION_ADMIN', 'ORGANIZATION_ADMIN', 'PROCUREMENT_USER', 'SUPPLIER'].includes(role),
  );
  const scopedItems = items.filter(({ href }) => {
    if (href === '/') return true;
    if (isAuditor) return false;
    if (!hasOrganization) return href === '/organizations' && isSystemAdmin;
    if (href === '/orders' || href === '/marketplace') return canUseMarketplace;
    if (href === '/wallet' || href === '/settlements') {
      return process.env.WEB_ECONOMIC_NAV_AVAILABLE !== 'false';
    }
    return true;
  });
  const canReadWorkReport =
    !roles.includes('AUDITOR') &&
    (isSystemAdmin || (hasOrganization && roles.includes('UNION_ADMIN')));

  return [
    ...scopedItems,
    ...(provincePageEnabled(FLEET_INSIGHTS_NAV_ITEM.href) && canReadFleetInsights(session)
      ? [FLEET_INSIGHTS_NAV_ITEM]
      : []),
    ...(isSystemAdmin ? [PLATFORM_ADMIN_NAV_ITEM, PLATFORM_ORGANIZATIONS_NAV_ITEM] : []),
    ...(canReadWorkReport ? [WORK_REPORT_NAV_ITEM] : []),
    ...(hasOrganization || isSystemAdmin ? ACTIVITY_NAV_ITEMS : []),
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
        currentHref={navigation.find((item) => item.destination === currentHref)?.href ?? currentHref}
        collapsible
      />
    </>
  );
}
