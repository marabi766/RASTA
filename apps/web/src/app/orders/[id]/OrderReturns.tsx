import Link from 'next/link';
import { redirect } from 'next/navigation';

import { Alert, ButtonLink, Identifier, StatusBadge } from '@/ui';
import { formatJalaliDateLong, formatMoney, IRR, toPersianDigits } from '@/lib/format';
import {
  RETURN_ORDER_NOT_COMPLETED_NOTE,
  RETURN_REMAINING_UNKNOWN_NOTE,
  returnStatusLabel,
} from '@/lib/return-fields';
import type { Binding } from '@/lib/unresolved-order';
import { SETTLEMENT_READ_ROLES } from '@/lib/settlement-fields';
import type { ReadResult } from '@/server/assets';
import { currentSession } from '@/server/current-session';
import { pageContext } from '@/server/page-context';
import { readOrderReturnCredit, type OrderReturnOutcome } from '@/server/return-refund';
import { canReadReturns, returnCallerOf, type OrderReturnRequests } from '@/server/returns';
import { moduleEnabled, provincePageEnabled } from '@/server/province';
import { rolesGuardAdmits } from '@/server/roles-guard';

import type { ReturnFormLine } from '@/app/returns/ReturnCommandForm';
import { ReturnCommands, type OfferedReturnCommand } from '@/app/returns/ReturnCommands';
import { returnDetailHref } from '@/app/returns/ReturnsScreen';

/**
 * The returns part of one order (EXP-003, RUN-005): the return requests of
 * this order on the side this viewer has in it, and — for the buyer of a
 * completed order — the form that asks for one.
 *
 * Whether the form is drawn is `canRequestReturn` (`server/returns.ts`), a
 * copy of marketplace-service's checks. The return window is the service's
 * configuration and no endpoint reports it (Q-132), so a window that is not
 * configured or has elapsed is learned when the request is refused, in the
 * portal's own words.
 */

export interface OrderReturnsProps {
  readonly orderId: string;
  /** This order's requests on the viewer's side; null when the viewer is neither party. */
  readonly requests: ReadResult<OrderReturnRequests> | null;
  /**
   * The buyer may ask, but what each line still allows could not be counted —
   * not every request of the order was read — so the form is not drawn.
   */
  readonly remainingUnknown?: boolean;
  /** The request form, when the service would take one from this viewer. */
  readonly offered: readonly OfferedReturnCommand[];
  readonly lines: readonly ReturnFormLine[];
  /** The buyer of an order that is not completed: told why there is no form. */
  readonly notCompleted: boolean;
  readonly csrfToken: string;
  readonly binding: Binding;
  readonly sessionMaxAgeSeconds: number;
  readonly pageHref: string;
  readonly readHref?: string;
}

export function OrderReturns(
  props: OrderReturnsProps,
): React.JSX.Element | Promise<React.JSX.Element> {
  const { requests } = props;
  if (requests?.kind === 'OK' && requests.data.items.length > 0) {
    return orderWithLinks(props, requests.data);
  }
  return <OrderReturnsPanel {...props} />;
}

function RequestsState({
  requests,
  readHref,
}: Pick<OrderReturnsProps, 'requests' | 'readHref'>): React.JSX.Element | null {
  if (!requests) return null;
  if (
    requests.kind === 'UNAVAILABLE' ||
    requests.kind === 'MALFORMED' ||
    (requests.kind === 'OK' && !requests.data.complete)
  ) {
    return (
      <Alert tone="warning">
        <div dir="rtl" className="flex flex-col items-start gap-2">
          <p>
            {requests.kind === 'OK' ? (
              'فهرست درخواست‌های بازگشت این سفارش کامل نیست.'
            ) : (
              <>
                درخواست‌های بازگشت این سفارش اکنون خوانده نشد. کد پیگیری:{' '}
                <bdi>{requests.correlationId}</bdi>
              </>
            )}
          </p>
          {readHref && (
            <ButtonLink href={readHref} tone="quiet" referrerPolicy="no-referrer">
              بررسی دوبارهٔ درخواست‌های بازگشت
            </ButtonLink>
          )}
        </div>
      </Alert>
    );
  }
  if (requests.kind !== 'OK') {
    return (
      <p className="text-sm text-content-muted">
        درخواست‌های بازگشت این سفارش به نقش شما نشان داده نمی‌شود.
      </p>
    );
  }
  if (requests.data.items.length) return null;
  return <p className="text-sm text-content-muted">برای این سفارش درخواست بازگشتی ثبت نشده است.</p>;
}

function refundLine(outcome?: OrderReturnOutcome): React.JSX.Element | null {
  if (!outcome) return null;
  const messages = {
    UNLINKED: 'برای این بازگشت پروندهٔ بازپرداختی ثبت نشده است.',
    PENDING: 'بازپرداخت در انتظار تصمیم است.',
    REJECTED: 'بازپرداخت رد شده است.',
  };
  return (
    <p dir="rtl" className="basis-full text-content-muted">
      {outcome.status === 'APPLIED' ? (
        <>
          بازپرداخت نمایشی به کیف پول خریدار انجام شد. مبلغ اعتبار{' '}
          <bdi>{formatMoney(outcome.grossMinor, IRR)}</bdi> است.{' '}
          <ButtonLink tone="quiet" href={outcome.settlementHref} referrerPolicy="no-referrer">
            مشاهدهٔ اعتبار در تسویه
          </ButtonLink>
        </>
      ) : (
        messages[outcome.status]
      )}
    </p>
  );
}

async function orderWithLinks(
  props: OrderReturnsProps,
  requests: OrderReturnRequests,
): Promise<React.JSX.Element> {
  // The order panel receives no organization tag. Resolve it once for the whole list.
  const session = await currentSession();
  if (!session) redirect('/returns');
  const context = pageContext(session);
  const credit = await readOrderReturnCredit(session, props.orderId, requests);
  // The reader also returns null when no credit check is available to this viewer.
  const caller = returnCallerOf(session);
  const retryCredit =
    !credit &&
    props.readHref &&
    requests.complete &&
    requests.items.some((request) => request.status === 'RESOLVED') &&
    caller.organizationId &&
    requests.items.every(
      (request) =>
        request.orderId === props.orderId && request.buyerOrganizationId === caller.organizationId,
    ) &&
    canReadReturns(caller.roles) &&
    rolesGuardAdmits(caller.roles, SETTLEMENT_READ_ROLES) &&
    moduleEnabled('parts') &&
    provincePageEnabled('/settlements');
  const items = new Map(requests.items.map((request) => [request.id, request]));
  return (
    <OrderReturnsPanel {...props}>
      {retryCredit && props.readHref && (
        <Alert tone="warning">
          <div dir="rtl" className="flex flex-col items-start gap-2">
            <p>اعتبار بازگشت‌های این سفارش قابل تأیید نیست.</p>
            <ButtonLink href={props.readHref} tone="quiet" referrerPolicy="no-referrer">
              بررسی دوبارهٔ اعتبار بازگشت‌ها
            </ButtonLink>
          </div>
        </Alert>
      )}
      {credit?.summary ? (
        <Alert tone="info">
          <div dir="rtl" className="flex flex-col gap-3">
            <dl aria-label="خلاصهٔ اعتبار بازگشت‌های سفارش" className="grid gap-3 lg:grid-cols-3">
              <div>
                <dt>مبلغ اولیهٔ سفارش</dt>
                <dd className="font-semibold">
                  <bdi>{formatMoney(credit.summary.originalMinor, IRR)}</bdi>
                </dd>
              </div>
              <div>
                <dt>مجموع اعتبار بازگشت در کیف پول خریدار</dt>
                <dd className="font-semibold">
                  <bdi>{formatMoney(credit.summary.appliedMinor, IRR)}</bdi>
                </dd>
              </div>
              <div>
                <dt>ماندهٔ سفارش پس از کسر اعتبار بازگشت</dt>
                <dd className="font-semibold">
                  <bdi>{formatMoney(credit.summary.uncreditedMinor, IRR)}</bdi>
                </dd>
              </div>
            </dl>
            <p>
              فقط اعتبارهای تأییدشده و ثبت‌شده از مبلغ سفارش کسر شده‌اند. درخواست‌های در انتظار
              تصمیم در این محاسبه نمی‌آیند. ماندهٔ سفارش به معنی تعهد به بازپرداخت نیست. تسویه
              نمایشی است و هیچ انتقال بانکی واقعی انجام نشده است.
            </p>
          </div>
        </Alert>
      ) : null}
      <ul aria-label="درخواست‌های بازگشت این سفارش" className="flex flex-col gap-2">
        {Array.from(items.values(), (request) => (
          <li
            key={request.id}
            className="flex flex-wrap items-baseline justify-between gap-2 rounded-md border border-border p-3 text-sm"
          >
            <span>
              <Link href={returnDetailHref(request.id, context)} className="underline">
                درخواست <Identifier>{request.id}</Identifier>
              </Link>{' '}
              · {toPersianDigits(String(request.lines.length))} ردیف · ثبت در{' '}
              {formatJalaliDateLong(request.requestedAt)}
            </span>
            <StatusBadge status={request.status} label={returnStatusLabel(request.status)} />
            {refundLine(credit?.byRequest.get(request.id))}
          </li>
        ))}
      </ul>
    </OrderReturnsPanel>
  );
}

function OrderReturnsPanel({
  orderId,
  requests,
  readHref,
  children,
  offered,
  lines,
  notCompleted,
  remainingUnknown = false,
  csrfToken,
  binding,
  sessionMaxAgeSeconds,
  pageHref,
}: React.PropsWithChildren<OrderReturnsProps>): React.JSX.Element {
  return (
    <div className="flex flex-col gap-4">
      <RequestsState requests={requests} readHref={readHref} />
      {children}
      {notCompleted ? (
        <p className="text-sm text-content-muted">{RETURN_ORDER_NOT_COMPLETED_NOTE}</p>
      ) : null}
      {remainingUnknown ? <Alert tone="warning">{RETURN_REMAINING_UNKNOWN_NOTE}</Alert> : null}
      <ReturnCommands
        scope={{ kind: 'ORDER', orderId }}
        offered={offered}
        csrfToken={csrfToken}
        binding={binding}
        sessionMaxAgeSeconds={sessionMaxAgeSeconds}
        lines={lines}
        pageHref={pageHref}
      />
    </div>
  );
}
