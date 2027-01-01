import { redirect } from 'next/navigation';
import { z } from 'zod';

import { PortalSidebar, visiblePortalNavigation } from '@/app/PortalSidebar';
import { PortalTenantName } from '@/app/PortalTenantName';
import { Presentation } from '@/app/Presentation';
import {
  AGGREGATIONS,
  INVENTORY_NAV_ITEM,
  PURCHASE_REWARDS,
  SUPPLIER_INVITATIONS,
} from '@/app/nav';
import { returnDetailHref } from '@/app/returns/ReturnsScreen';
import { walletReviewHref } from '@/app/wallet/transaction-navigation';
import { CSRF_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
import { toPersianDigits, withoutBidiControls } from '@/lib/format';
import { formatJalaliDate, formatJalaliDateTime } from '@/lib/format/datetime';
import { currentJalaliDate } from '@/lib/format/jalali-input';
import { contextHref } from '@/lib/page-context';
import { disputeOrderHref } from '@/lib/transaction-dispute-fields';
import { canRecordAssetCompliance } from '@/server/asset-records';
import { financialReader } from '@/server/financial-read';
import { shipmentFilter } from '@/server/inventory';
import { personalInbox, REWARD_RULES_PATH } from '@/server/notifications';
import { pageContext, personalNoticeHref } from '@/server/page-context';
import { canReadPlatformOrganizations } from '@/server/platform-organizations';
import { moduleEnabled } from '@/server/province';
import { registrationAgenda } from '@/server/province-overview';
import { canReadRewardRules } from '@/server/rewards-rules';
import { discoveryViews } from '@/server/rfq-capability';
import type { WebSession } from '@/server/session';
import {
  actingOrganizationId,
  actingScope,
  sessionWriteRoles,
} from '@/server/session-organization';
import { verifyPayload } from '@/server/signed-payload';
import { mintSubmissionId } from '@/server/submission';
import { canActAsSupplier, supplierActor } from '@/server/supplier-commands';
import { NO_ORGANIZATION_PATH } from '@/server/tenant-gate';
import { requestDigest } from '@/server/unresolved-request';
import { Alert, AppShell, Button, ButtonLink, PageHeader, TopBar } from '@/ui';

import { markNotificationRead } from './actions';
import { Agenda, type AgendaItem, type JalaliDay } from './Agenda';

const READ_CHECK_PURPOSE = 'notification-read-recheck';
const INCOMING_SIDE = 'consignee';
const readCheckSchema = z.object({ tag: z.string().min(1) });

function supplierDetail(session: WebSession, supplierId: string): Pick<AgendaItem, 'detail'> {
  const href = personalNoticeHref(session, `/suppliers/${encodeURIComponent(supplierId)}`);
  return href ? { detail: { href, label: 'مشاهدهٔ پروندهٔ تأمین‌کننده' } } : {};
}

export async function Center({
  session,
  calendar,
  initialDate,
  unreadOnly: requestedUnread = false,
  failure,
  recheck,
}: {
  session: WebSession;
  calendar: boolean;
  initialDate?: JalaliDay;
  unreadOnly?: boolean;
  failure?: 'denied' | 'state' | 'read';
  recheck?: string;
}): Promise<React.JSX.Element> {
  const organizationId = actingOrganizationId(session);
  const personal = organizationId !== null;
  if (!personal && !canReadPlatformOrganizations(session)) redirect(NO_ORGANIZATION_PATH);

  const context = pageContext(session);
  const check =
    personal && !calendar && recheck
      ? verifyPayload(session, READ_CHECK_PURPOSE, recheck, readCheckSchema)
      : null;
  // An unread-only view cannot supply positive evidence of a read.
  const unreadOnly = requestedUnread && !check;
  const inbox = personal ? await personalInbox(session, unreadOnly) : null;
  const hasInsurance = inbox?.items.some(({ insurance }) => insurance);
  const hasPayment = inbox?.items.some(({ paymentHistory }) => paymentHistory);
  const hasRewardRules = inbox?.items.some(({ rewardRules }) => rewardRules);
  const hasRfqInvitation = inbox?.items.some(({ rfqInvitation }) => rfqInvitation);
  const hasIncomingShipments = inbox?.items.some(({ incomingShipments }) => incomingShipments);
  const hasSupplier = inbox?.items.some(({ supplierId }) => supplierId);
  const navigation =
    hasInsurance ||
    hasPayment ||
    hasRewardRules ||
    hasRfqInvitation ||
    hasIncomingShipments ||
    hasSupplier ||
    inbox?.items.some(({ orderId, returnId, reward }) => orderId || returnId || reward)
      ? visiblePortalNavigation(session)
      : [];
  const canOpenOrders = navigation.some(({ href }) => href === '/orders');
  const canOpenReturns = navigation.some(({ href }) => href === '/returns');
  // Directory readers include buyers. Decisions belong to supplier-side recipients only.
  const actor =
    hasSupplier && navigation.some(({ href }) => href === '/suppliers')
      ? supplierActor(session)
      : null;
  const canOpenSupplier = actor && organizationId && canActAsSupplier(actor, organizationId);
  // The personal invitation audience is narrower than the configurable discovery grant.
  const recipientRoles = hasRfqInvitation ? sessionWriteRoles(session) : null;
  const rfqInvitationHref =
    recipientRoles?.includes('SUPPLIER') &&
    !recipientRoles.includes('UNION_ADMIN') &&
    navigation.some(({ destination }) => destination === SUPPLIER_INVITATIONS) &&
    discoveryViews(session).includes('supplier')
      ? personalNoticeHref(session, AGGREGATIONS, { view: 'supplier' })
      : undefined;
  // Warehouse access alone does not grant incoming shipment reads.
  const incomingShipmentsHref =
    hasIncomingShipments &&
    navigation.some(({ href }) => href === INVENTORY_NAV_ITEM.href) &&
    shipmentFilter(session, INCOMING_SIDE).side === INCOMING_SIDE
      ? personalNoticeHref(session, INVENTORY_NAV_ITEM.href + '#shipments', { side: INCOMING_SIDE })
      : undefined;
  const canOpenRewards = navigation.some(({ destination }) => destination === PURCHASE_REWARDS);
  // Grants and levels cover any activity. Rule receipts require separate read access.
  const rewardsHref = canOpenRewards ? personalNoticeHref(session, PURCHASE_REWARDS) : undefined;
  const rewardRulesHref =
    hasRewardRules && canOpenRewards && canReadRewardRules(session)
      ? personalNoticeHref(session, REWARD_RULES_PATH)
      : undefined;
  const paymentHistoryHref =
    hasPayment && navigation.some(({ href }) => href === '/wallet') && financialReader(session)
      ? personalNoticeHref(session, walletReviewHref(context))
      : undefined;
  const canOpenInsurance =
    hasInsurance &&
    navigation.some(({ href }) => href === '/assets') &&
    canRecordAssetCompliance(sessionWriteRoles(session) ?? []) &&
    moduleEnabled('insurance');
  const target = check
    ? inbox?.items.find(
        ({ id }) => requestDigest(session, READ_CHECK_PURPOSE, [organizationId, id]) === check.tag,
      )
    : undefined;
  const registrations = personal ? null : await registrationAgenda(session);
  const items: AgendaItem[] = personal
    ? (inbox?.items ?? []).map((message) => ({
        key: message.id,
        title: withoutBidiControls(message.title),
        body: withoutBidiControls(message.body),
        date: formatJalaliDate(message.createdAt),
        stamp: formatJalaliDateTime(message.createdAt),
        unread: message.state === 'UNREAD',
        priority: message.severity !== 'INFO',
        ...(paymentHistoryHref && message.paymentHistory
          ? {
              detail: {
                href: paymentHistoryHref,
                label: 'مشاهدهٔ سوابق پرداخت‌های شبیه‌سازی‌شده',
              },
            }
          : {}),
        ...(rewardsHref && message.reward
          ? { detail: { href: rewardsHref, label: 'مشاهدهٔ پاداش‌ها' } }
          : {}),
        ...(rewardRulesHref && message.rewardRules
          ? { detail: { href: rewardRulesHref, label: 'مشاهدهٔ قواعد پاداش' } }
          : {}),
        ...(rfqInvitationHref && message.rfqInvitation
          ? { detail: { href: rfqInvitationHref, label: 'مشاهدهٔ دعوت‌نامه‌های استعلام قیمت' } }
          : {}),
        ...(incomingShipmentsHref && message.incomingShipments
          ? { detail: { href: incomingShipmentsHref, label: 'مشاهدهٔ محموله‌های ورودی' } }
          : {}),
        ...(canOpenOrders && message.orderId
          ? { detail: { href: disputeOrderHref(context, message.orderId), label: 'مشاهدهٔ سفارش' } }
          : {}),
        ...(canOpenSupplier && message.supplierId
          ? supplierDetail(session, message.supplierId)
          : {}),
        ...(canOpenReturns && message.returnId
          ? {
              detail: {
                href: returnDetailHref(message.returnId, context),
                label: 'مشاهدهٔ درخواست بازگشت',
              },
            }
          : {}),
        ...(canOpenInsurance && message.insurance
          ? {
              detail: {
                href: contextHref(
                  context,
                  `/assets/${encodeURIComponent(message.insurance.assetId)}${message.insurance.kind === 'claims' ? '#insurance-claims' : ''}`,
                  {},
                  { bindPath: true },
                ),
                label: (
                  <>
                    {message.insurance.kind === 'claims'
                      ? 'مشاهدهٔ خسارت‌های ماشین'
                      : 'مشاهدهٔ پروندهٔ ماشین'}{' '}
                    <bdi dir="ltr">{message.insurance.assetId}</bdi>
                  </>
                ),
              },
            }
          : {}),
        action:
          !calendar && message.id !== target?.id && message.state === 'UNREAD' ? (
            <form action={markNotificationRead}>
              <input type="hidden" name={CSRF_FIELD} value={session.csrfToken} />
              <input type="hidden" name={SUBMISSION_FIELD} value={mintSubmissionId(session)} />
              <input type="hidden" name="notification" value={message.id} />
              <Button type="submit" tone="secondary">
                علامت‌گذاری به‌عنوان خوانده‌شده
              </Button>
            </form>
          ) : null,
      }))
    : (registrations ?? [])
        .sort((a, b) => b.date.localeCompare(a.date))
        .map(({ county, date, count }) => ({
          key: date + county,
          count,
          date,
          stamp: date,
          title: 'شهرستان ' + county,
          body: toPersianDigits(String(count)) + ' درخواست در انتظار تأیید هویت',
        }));

  return (
    <AppShell
      key={actingScope(session)}
      topBar={
        <TopBar
          organizationName={<PortalTenantName session={session} />}
          logoutCsrfToken={session.csrfToken}
        />
      }
      sidebar={
        <PortalSidebar
          session={session}
          currentHref={calendar ? '/calendar' : '/activity-center'}
        />
      }
    >
      <PageHeader
        title={calendar ? 'تقویم شمسی' : 'مرکز اعلان‌ها'}
        description={
          personal
            ? 'اعلان‌های شخصی شما در سازمان جاری، به وقت تهران'
            : 'درخواست‌های در انتظار استان به تفکیک شهرستان و تاریخ ثبت، به وقت تهران'
        }
        actions={
          <>
            <Presentation />
            <ButtonLink tone="secondary" href={calendar ? '/activity-center' : '/calendar'}>
              {calendar ? 'مرکز اعلان‌ها' : 'تقویم شمسی'}
            </ButtonLink>
          </>
        }
      />
      {personal && failure && (
        <Alert tone="warning">
          {failure === 'denied'
            ? 'درخواست تغییر وضعیت اعلان پذیرفته نشد. سازمان جاری و دسترسی خود را بررسی کنید.'
            : 'تغییر وضعیت تأیید نشد. پیش از تلاش دوباره، وضعیت اعلان و سازمان جاری را بررسی کنید.'}
        </Alert>
      )}
      {check &&
        (target?.state === 'READ' ? (
          <Alert tone="success">وضعیت خوانده‌شدهٔ این اعلان تأیید شد.</Alert>
        ) : (
          <Alert
            tone="warning"
            actions={
              <ButtonLink
                tone="secondary"
                href={contextHref(context, '/activity-center', { recheck })}
              >
                بررسی دوبارهٔ وضعیت اعلان
              </ButtonLink>
            }
          >
            نتیجهٔ درخواست مشخص نیست.{' '}
            {inbox ? 'ممکن است تغییر وضعیت ثبت شده باشد.' : 'فهرست اعلان‌ها در دسترس نیست.'} با
            بررسی دوباره فقط فهرست اعلان‌ها دریافت می‌شود و درخواست تغییر وضعیت دوباره ارسال
            نمی‌شود.
          </Alert>
        ))}
      {personal && !calendar && (
        <nav aria-label="فیلتر اعلان‌ها" className="flex flex-wrap gap-2">
          <ButtonLink
            href="/activity-center"
            tone={unreadOnly ? 'secondary' : 'primary'}
            aria-current={unreadOnly ? undefined : 'page'}
          >
            همهٔ اعلان‌ها
          </ButtonLink>
          <ButtonLink
            href={contextHref(context, '/activity-center', { state: 'UNREAD' })}
            tone={unreadOnly ? 'primary' : 'secondary'}
            aria-current={unreadOnly ? 'page' : undefined}
          >
            فقط خوانده‌نشده‌ها
          </ButtonLink>
        </nav>
      )}
      {inbox?.hasMore && (
        <Alert tone="warning">
          {unreadOnly
            ? 'فقط ۱۰۰ اعلان خوانده‌نشدهٔ اخیر نمایش داده می‌شود.'
            : 'فقط ۱۰۰ اعلان اخیر در این نما نمایش داده می‌شود.'}
        </Alert>
      )}
      {inbox || registrations ? (
        <Agenda
          key={JSON.stringify([unreadOnly, initialDate])}
          context={context}
          items={items}
          personal={personal}
          calendar={calendar}
          initialDate={initialDate}
          unreadOnly={unreadOnly}
          today={currentJalaliDate()}
        />
      ) : check ? null : (
        <Alert tone="warning">دریافت اطلاعات کامل نشد. کمی بعد دوباره تلاش کنید.</Alert>
      )}
      {!personal && (
        <ButtonLink href="/platform/organizations/pending" tone="secondary">
          بررسی درخواست‌ها
        </ButtonLink>
      )}
    </AppShell>
  );
}
