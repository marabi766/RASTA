import Link from 'next/link';

import {
  Alert,
  Button,
  ButtonLink,
  EmptyState,
  ErrorState,
  Identifier,
  NoAccessState,
  Section,
  StatusBadge,
  TableScroll,
} from '@/ui';
import type { ReturnRefund } from '@/server/return-refund';
import {
  IRR,
  formatMoney,
  formatJalaliDateLong,
  formatJalaliDateTime,
  toPersianDigits,
} from '@/lib/format';
import {
  RETURN_CANCEL_NOT_IN_PORTAL,
  RETURN_DONE_MESSAGES,
  RETURN_SHIPMENT_UNVERIFIED,
  isReturnStatus,
  returnDispositionLabel,
  returnShipmentStatusLabel,
  returnStatusLabel,
  type ReturnCommand,
} from '@/lib/return-fields';
import type { Binding } from '@/lib/unresolved-order';
import { contextHref } from '@/lib/page-context';
import type { ReadResult } from '@/server/assets';
import type { ReturnRequest, ReturnShipment, ShipmentAssessment } from '@/server/returns';
import { ContextField } from '@/app/ContextField';

import { ReturnCommands, type OfferedReturnCommand } from '../ReturnCommands';
import { CopyReversalReference } from './CopyReversalReference';

const HTTP_UNAUTHORIZED = 401;

/**
 * One return request (EXP-003, `/returns/[id]`): where it is, what it asks
 * for, what **this viewer** may do with it now, and — when inventory-service
 * shows it to this person — where the goods are.
 *
 * Read-only for every party marketplace-service lets read; a third
 * organization is told exactly what an id that does not exist is told. The
 * forms are the ones `server/returns.ts` says the service would accept. Only
 * a separately posted reversal can evidence a simulated credit (Q-76).
 */

export interface ReturnDetailScreenProps {
  readonly refund?: ReturnRefund | null;
  readonly reversalLookupHref?: string | null;
  readonly walletRefund?: string;
  readonly returnQueue?: string;
  readonly context: string;
  readonly settlementHref?: string | null;
  readonly orderLinks: { readonly order: string; readonly returns: string } | null;
  readonly result: ReadResult<ReturnRequest>;
  /** Each order line's product name, from the order, when it could be read. */
  readonly productNames: ReadonlyMap<string, string> | null;
  /**
   * inventory-service's account of the goods, each shipment checked against
   * this request (`assessShipments`); null when the request itself was not read.
   */
  readonly shipments: ShipmentAssessment | null;
  /**
   * The viewer is the buyer of an authorized request, which the service would
   * let it withdraw but this portal does not (`cancelNotInPortal`): told so.
   */
  readonly cancelNotInPortal?: boolean;
  readonly offered: readonly OfferedReturnCommand[];
  readonly csrfToken: string;
  readonly binding: Binding;
  readonly sessionMaxAgeSeconds: number;
  /** The command a signed flash confirms just happened, if any. */
  readonly notice?: ReturnCommand;
  readonly pageHref: string;
}

interface Step {
  readonly label: string;
  readonly at: string;
}

/** What happened to the request, in the order it happened (its own timestamps). */
function historyOf(request: ReturnRequest): Step[] {
  const steps: Step[] = [{ label: 'درخواست بازگشت ثبت شد', at: request.requestedAt }];
  if (request.authorizedAt) {
    steps.push({ label: 'تأمین‌کننده بازگشت را پذیرفت', at: request.authorizedAt });
  }
  if (request.rejectedAt) {
    steps.push({ label: 'تأمین‌کننده درخواست را رد کرد', at: request.rejectedAt });
  }
  if (request.cancelledAt) {
    steps.push({ label: 'خریدار درخواست را لغو کرد', at: request.cancelledAt });
  }
  // The physical steps marketplace-service mirrored, each checked against this
  // request before it moved it (RUN-005 PR 3).
  if (request.inTransitAt) steps.push({ label: 'کالا در راه بازگشت است', at: request.inTransitAt });
  if (request.receivedAt) steps.push({ label: 'کالا دریافت شد', at: request.receivedAt });
  if (request.inspectedAt) steps.push({ label: 'کالا بازرسی شد', at: request.inspectedAt });
  if (request.resolvedAt) steps.push({ label: 'تکلیف کالا تعیین شد', at: request.resolvedAt });
  return steps;
}

function History({ request }: { request: ReturnRequest }) {
  return (
    <ol aria-label="سابقهٔ درخواست بازگشت" className="flex flex-col gap-2">
      {historyOf(request).map((step) => (
        <li key={step.label} className="border-s-2 border-border ps-3 text-sm">
          <span className="font-medium">{step.label}</span>
          <span className="text-content-muted"> — {formatJalaliDateTime(step.at)}</span>
        </li>
      ))}
    </ol>
  );
}

function nameOf(names: ReadonlyMap<string, string> | null, orderLineId: string, productId: string) {
  return names?.get(orderLineId) ?? productId;
}

function Lines({
  request,
  productNames,
}: {
  request: ReturnRequest;
  productNames: ReadonlyMap<string, string> | null;
}) {
  return (
    <TableScroll label="ردیف‌های درخواست بازگشت">
      <table className="w-full text-sm">
        <caption className="sr-only">ردیف‌های درخواست بازگشت</caption>
        <thead>
          <tr className="text-content-muted">
            <th scope="col" className="py-2 text-start font-normal">
              کالا یا خدمت
            </th>
            <th scope="col" className="py-2 text-start font-normal">
              تعداد بازگشتی
            </th>
          </tr>
        </thead>
        <tbody>
          {request.lines.map((line) => (
            <tr key={line.orderLineId} className="border-t border-border">
              <td className="py-2">{nameOf(productNames, line.orderLineId, line.productId)}</td>
              <td className="py-2">{toPersianDigits(String(line.quantity))}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </TableScroll>
  );
}

function Shipment({
  shipment,
  productNames,
}: {
  shipment: ReturnShipment;
  productNames: ReadonlyMap<string, string> | null;
}) {
  const steps: Step[] = [{ label: 'کالا در راه بازگشت ثبت شد', at: shipment.createdAt }];
  if (shipment.receivedAt) steps.push({ label: 'کالا دریافت شد', at: shipment.receivedAt });
  if (shipment.inspectedAt) steps.push({ label: 'کالا بازرسی شد', at: shipment.inspectedAt });
  if (shipment.resolvedAt) {
    steps.push({ label: 'تکلیف کالای دریافت‌شده تعیین شد', at: shipment.resolvedAt });
  }
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <p className="text-sm">
          محمولهٔ بازگشت <Identifier>{shipment.id}</Identifier>
        </p>
        <StatusBadge status={shipment.status} label={returnShipmentStatusLabel(shipment.status)} />
      </div>
      <ol aria-label="مراحل محمولهٔ بازگشت" className="flex flex-col gap-2">
        {steps.map((step) => (
          <li key={step.label} className="border-s-2 border-border ps-3 text-sm">
            <span className="font-medium">{step.label}</span>
            <span className="text-content-muted"> — {formatJalaliDateTime(step.at)}</span>
          </li>
        ))}
      </ol>
      {shipment.carrierName ? (
        <p className="text-sm">
          حمل‌کننده: {shipment.carrierName}
          {shipment.carrierReference ? (
            <>
              {' '}
              · کد رهگیری: <Identifier>{shipment.carrierReference}</Identifier>
            </>
          ) : null}
        </p>
      ) : null}
      <TableScroll label="ردیف‌های محمولهٔ بازگشت">
        <table className="w-full text-sm">
          <caption className="sr-only">ردیف‌های محمولهٔ بازگشت</caption>
          <thead>
            <tr className="text-content-muted">
              <th scope="col" className="py-2 text-start font-normal">
                کالا یا خدمت
              </th>
              <th scope="col" className="py-2 text-start font-normal">
                فرستاده‌شده
              </th>
              <th scope="col" className="py-2 text-start font-normal">
                دریافت‌شده
              </th>
            </tr>
          </thead>
          <tbody>
            {shipment.lines.map((line) => (
              <tr key={line.orderLineId} className="border-t border-border">
                <td className="py-2">{nameOf(productNames, line.orderLineId, line.productId)}</td>
                <td className="py-2">{toPersianDigits(String(line.expectedQuantity))}</td>
                <td className="py-2">
                  {line.receivedQuantity === null
                    ? 'هنوز دریافت نشده'
                    : toPersianDigits(String(line.receivedQuantity))}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </TableScroll>
      {shipment.inspectionNote ? (
        <p className="text-sm">یادداشت بازرسی: {shipment.inspectionNote}</p>
      ) : null}
      {shipment.dispositions.length > 0 ? (
        <div className="text-sm">
          <p className="font-medium">تعیین تکلیف:</p>
          <ul className="mt-1 flex flex-col gap-1">
            {shipment.dispositions.map((disposition) => (
              <li key={`${disposition.orderLineId}-${disposition.disposition}`}>
                {nameOf(productNames, disposition.orderLineId, disposition.orderLineId)}:{' '}
                {toPersianDigits(String(disposition.quantity))} واحد —{' '}
                {returnDispositionLabel(disposition.disposition)}
              </li>
            ))}
          </ul>
          <p className="mt-1 text-content-muted">
            تعیین تکلیف فقط ثبت سرنوشت کالاست؛ نه کالایی به موجودی افزوده می‌شود و نه بازپرداختی
            انجام می‌شود.
          </p>
        </div>
      ) : null}
    </div>
  );
}

function Goods({
  shipments,
  productNames,
}: {
  shipments: ShipmentAssessment;
  productNames: ReadonlyMap<string, string> | null;
}) {
  if (shipments.kind === 'UNKNOWN') {
    if (shipments.reason === 'FORBIDDEN') {
      // inventory-service opens a return shipment only to configured roles of
      // its two organizations; this is about the goods' side, not the request.
      return (
        <p className="text-sm text-content-muted">
          وضعیت جابه‌جایی کالا به نقش شما نشان داده نمی‌شود.
        </p>
      );
    }
    return (
      <Alert tone="warning">
        {shipments.reason === 'INCOMPLETE'
          ? 'محموله‌های ثبت‌شده برای این بازگشت به‌طور کامل خوانده نشد؛ کمی بعد دوباره ببینید.'
          : 'وضعیت جابه‌جایی کالا اکنون خوانده نشد؛ کمی بعد دوباره ببینید.'}
        {shipments.correlationId ? ` کد پیگیری: ${shipments.correlationId}` : ''}
      </Alert>
    );
  }
  return (
    <div className="flex flex-col gap-4">
      {shipments.verified.length === 0 ? (
        <p className="text-sm text-content-muted">هنوز محموله‌ای برای این بازگشت ثبت نشده است.</p>
      ) : (
        shipments.verified.map((shipment) => (
          <Shipment key={shipment.id} shipment={shipment} productNames={productNames} />
        ))
      )}
      {shipments.unverified > 0 ? (
        // A claim this request does not bear out — never its progress, and
        // nothing of it (carrier, dates, notes) is shown.
        <Alert tone="warning">{RETURN_SHIPMENT_UNVERIFIED}</Alert>
      ) : null}
    </div>
  );
}

function RefreshReturn({
  pageHref,
  context,
  walletRefund,
  returnQueue,
  label,
}: Pick<ReturnDetailScreenProps, 'pageHref' | 'context' | 'walletRefund' | 'returnQueue'> & {
  label: string;
}): React.JSX.Element {
  return (
    <form method="get" action={pageHref} rel="noreferrer">
      <ContextField context={context} />
      {walletRefund && <input type="hidden" name="walletRefund" value={walletRefund} />}
      {returnQueue && <input type="hidden" name="returnQueue" value={returnQueue} />}
      <Button type="submit" tone="secondary">
        {label}
      </Button>
    </form>
  );
}

function RefundNotice({
  refund,
  reversalLookupHref,
  pageHref,
  context,
  walletRefund,
  returnQueue,
  settlementHref,
}: Pick<ReturnDetailScreenProps, 'pageHref' | 'context' | 'walletRefund' | 'returnQueue'> & {
  refund: ReturnRefund;
  reversalLookupHref: string | null;
  settlementHref: string | null;
}): React.JSX.Element {
  const messages = {
    UNLINKED:
      'برای این بازگشت پروندهٔ بازپرداختی در تسویه ثبت نشده است. بازپرداخت به تصمیم جداگانه نیاز دارد.',
    PENDING: 'پروندهٔ بازپرداخت در انتظار تصمیم است. ثبت اعتبار در کیف پول هنوز تأیید نشده است.',
    REJECTED: 'بازپرداخت این پرونده رد شده و اعتباری برای آن ثبت نشده است.',
    UNVERIFIED: 'وضعیت بازپرداخت قابل تأیید نیست. بسته شدن بازگشت کالا به معنی بازگشت وجه نیست.',
  };
  const canRecheckStatus =
    refund.status === 'UNLINKED' || refund.status === 'PENDING' || refund.status === 'UNVERIFIED';
  const canRecheckTransaction = refund.status === 'APPLIED' && !refund.transactionHref;
  return (
    <Alert
      tone={refund.status === 'UNVERIFIED' ? 'warning' : 'info'}
      className="mt-3"
      actions={
        <>
          {canRecheckStatus || canRecheckTransaction ? (
            <RefreshReturn
              pageHref={pageHref}
              context={context}
              walletRefund={walletRefund}
              returnQueue={returnQueue}
              label={
                canRecheckTransaction
                  ? 'بررسی دوبارهٔ تراکنش بازپرداخت'
                  : 'بررسی دوبارهٔ وضعیت بازپرداخت'
              }
            />
          ) : null}
          {walletRefund ? (
            <ButtonLink
              href={contextHref(context, '/wallet#payment-history', { walletRefund })}
              tone="secondary"
              referrerPolicy="no-referrer"
            >
              بازگشت به کیف پول و بررسی دوبارهٔ بازپرداخت
            </ButtonLink>
          ) : null}
          {refund.status !== 'UNVERIFIED' && settlementHref ? (
            <ButtonLink href={settlementHref} tone="quiet" referrerPolicy="no-referrer">
              مشاهدهٔ تسویهٔ این سفارش
            </ButtonLink>
          ) : null}
          {refund.status === 'APPLIED' && refund.transactionHref ? (
            <ButtonLink href={refund.transactionHref} tone="secondary" referrerPolicy="no-referrer">
              مشاهدهٔ تراکنش بازپرداخت
            </ButtonLink>
          ) : null}
          {refund.status === 'APPLIED' && refund.reversalId && reversalLookupHref ? (
            <ButtonLink href={reversalLookupHref} tone="quiet" referrerPolicy="no-referrer">
              پیگیری امتیاز خرید با شناسهٔ برگشت
            </ButtonLink>
          ) : null}
        </>
      }
    >
      {refund.status === 'APPLIED' ? (
        <>
          <p>
            ثبت سند برگشت در دفتر کل تأیید شد. در تسویهٔ نمایشی این سفارش، مبلغ{' '}
            <bdi>{formatMoney(refund.grossMinor, IRR)}</bdi> برای این بازگشت به کیف پول خریدار
            برگشت. هیچ انتقال بانکی واقعی انجام نشده است.
          </p>
          <p className="mt-2">
            ارزش اقلام مرجوعی دریافت‌شده به قیمت خرید{' '}
            <bdi>{formatMoney(refund.receivedValueMinor, IRR)}</bdi> است. این مقایسه نشان‌دهندهٔ
            بدهی یا طلب نیست.
          </p>
          {refund.reversalId ? (
            <p className="mt-2">
              {reversalLookupHref
                ? 'برای پیگیری امتیازها، شناسهٔ برگشت تسویه را کپی کنید و در صفحهٔ پاداش‌ها وارد کنید.'
                : 'برای پیگیری امتیازها از این شناسهٔ برگشت تسویه استفاده کنید.'}
              <span className="my-1 flex flex-wrap items-center gap-x-2">
                <span className="max-w-full select-all break-all">
                  <Identifier>{refund.reversalId}</Identifier>
                </span>
                {reversalLookupHref ? (
                  <CopyReversalReference key={refund.reversalId} reversalId={refund.reversalId} />
                ) : null}
              </span>
              این شناسه تغییر امتیازها را تأیید نمی‌کند.
            </p>
          ) : null}
          {canRecheckTransaction ? (
            <p className="mt-2">
              پیوند تراکنش در دسترس نیست. بررسی دوباره درخواست بازپرداخت تازه‌ای ثبت نمی‌کند.
            </p>
          ) : null}
        </>
      ) : (
        <>
          <p>{messages[refund.status]}</p>
          {canRecheckStatus ? (
            <p className="mt-2">
              مبلغ بازپرداخت پس از تأیید سند برگشت در دفتر کل نمایش داده می‌شود. بررسی دوباره
              درخواست بازپرداخت تازه‌ای ثبت نمی‌کند.
            </p>
          ) : null}
        </>
      )}
    </Alert>
  );
}

export function ReturnDetailScreen({
  refund,
  reversalLookupHref = null,
  walletRefund,
  returnQueue,
  context,
  settlementHref = null,
  orderLinks,
  result,
  productNames,
  shipments,
  cancelNotInPortal = false,
  offered,
  csrfToken,
  binding,
  sessionMaxAgeSeconds,
  notice,
  pageHref,
}: ReturnDetailScreenProps): React.JSX.Element {
  if (result.kind === 'NOT_FOUND') {
    // One sentence for "does not exist" and "not yours": marketplace-service
    // answers 404 for both, and this screen must not tell them apart.
    return (
      <EmptyState
        title="این درخواست بازگشت پیدا نشد"
        description="یا این درخواست وجود ندارد، یا سازمان شما طرف آن نیست."
      />
    );
  }
  if (result.kind === 'FORBIDDEN') {
    return <NoAccessState description="درخواست‌های بازگشت در اختیار نقش شما نیست." />;
  }
  if (result.kind === 'UNAVAILABLE' && result.status === HTTP_UNAUTHORIZED) {
    return (
      <NoAccessState
        description="برای دیدن درخواست بازگشت دوباره وارد شوید."
        correlationId={result.correlationId}
      />
    );
  }
  if (result.kind === 'UNAVAILABLE' || result.kind === 'MALFORMED') {
    return (
      <div className="flex flex-col gap-3">
        <ErrorState
          description="این درخواست بازگشت خوانده نشد. کمی بعد دوباره تلاش کنید."
          correlationId={result.correlationId}
        />
        {result.kind === 'UNAVAILABLE' ? (
          <RefreshReturn
            pageHref={pageHref}
            context={context}
            label="تلاش دوباره برای خواندن درخواست بازگشت"
          />
        ) : null}
      </div>
    );
  }

  const request = result.data;
  const isOpen =
    isReturnStatus(request.status) &&
    request.status !== 'REJECTED' &&
    request.status !== 'CANCELLED' &&
    request.status !== 'RESOLVED';
  return (
    <div className="flex flex-col gap-4">
      {notice ? <Alert tone="success">{RETURN_DONE_MESSAGES[notice]}</Alert> : null}

      <Section headingId="return-summary" title="وضعیت درخواست بازگشت">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <p className="text-sm">
            درخواست <Identifier>{request.id}</Identifier> · ثبت در{' '}
            {formatJalaliDateLong(request.requestedAt)}
          </p>
          <StatusBadge status={request.status} label={returnStatusLabel(request.status)} />
        </div>
        <div className="mt-2 flex flex-wrap items-center gap-3 text-sm">
          <p>
            سفارش:{' '}
            {orderLinks ? (
              <Link href={orderLinks.order} className="underline" referrerPolicy="no-referrer">
                <Identifier>{request.orderId}</Identifier>
              </Link>
            ) : (
              <Identifier>{request.orderId}</Identifier>
            )}
          </p>
          {orderLinks ? (
            <ButtonLink href={orderLinks.returns} tone="quiet" referrerPolicy="no-referrer">
              همهٔ درخواست‌های بازگشت این سفارش
            </ButtonLink>
          ) : null}
        </div>
        <p className="mt-2 text-sm text-content-muted">
          درخواست بازگشت بازپرداخت نیست: هیچ وضعیتی از آن وجهی جابه‌جا نمی‌کند و بازپرداخت از این
          صفحه ممکن نیست.
        </p>
        {isOpen ? (
          <div className="mt-3">
            <RefreshReturn
              pageHref={pageHref}
              context={context}
              returnQueue={returnQueue}
              label="بررسی دوبارهٔ وضعیت بازگشت کالا"
            />
          </div>
        ) : null}
        {request.status === 'RESOLVED' && refund ? (
          <RefundNotice
            refund={refund}
            reversalLookupHref={reversalLookupHref}
            walletRefund={walletRefund}
            returnQueue={returnQueue}
            pageHref={pageHref}
            context={context}
            settlementHref={settlementHref}
          />
        ) : null}
        <div className="mt-4">
          <History request={request} />
        </div>
      </Section>

      <Section headingId="return-next" title="اقدام بعدی شما">
        {cancelNotInPortal ? (
          <Alert tone="info" className="mb-3">
            {RETURN_CANCEL_NOT_IN_PORTAL}
          </Alert>
        ) : null}
        <ReturnCommands
          scope={{ kind: 'RETURN', returnId: request.id }}
          offered={offered}
          csrfToken={csrfToken}
          binding={binding}
          sessionMaxAgeSeconds={sessionMaxAgeSeconds}
          pageHref={pageHref}
          {...(cancelNotInPortal ? {} : { emptyNote: 'در این مرحله اقدامی از سوی شما لازم نیست.' })}
        />
      </Section>

      <Section headingId="return-reason" title="دلیل بازگشت">
        <p className="whitespace-pre-line text-sm">{request.reason}</p>
      </Section>

      <Section headingId="return-lines" title="کالای درخواستی برای بازگشت">
        <Lines request={request} productNames={productNames} />
      </Section>

      <Section headingId="return-goods" title="جابه‌جایی و بازرسی کالا">
        {shipments ? <Goods shipments={shipments} productNames={productNames} /> : null}
      </Section>
    </div>
  );
}
