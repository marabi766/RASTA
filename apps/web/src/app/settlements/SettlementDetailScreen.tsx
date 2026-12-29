import { ContextField } from '@/app/ContextField';
import { OrganizationReference } from '@/app/OrganizationReference';
import {
  Alert,
  Button,
  ButtonLink,
  controlClassName,
  EmptyState,
  ErrorState,
  Identifier,
  NoAccessState,
  Section,
} from '@/ui';
import { formatJalaliDateLong, formatMoney, IRR } from '@/lib/format';
import { contextHref } from '@/lib/page-context';
import { SETTLEMENT_SIMULATION_NOTICE } from '@/lib/settlement-fields';
import { formatOrderAmount } from '@/app/orders/OrdersScreen';
import type { ReadResult, Settlement, SettlementListQuery } from '@/server/settlements';
import type { ReturnRefund } from '@/server/return-refund';

import { SETTLEMENT_LIST_ORIGIN } from './settlement-href';

export const RETURN_ID_PATTERN = /^RET_[0-9A-HJKMNP-TV-Z]{26}$/;

// A bare path drops ctx. Identify the source without forwarding any refund details.
const SETTLEMENT_NAVIGATION = { from: 'settlement' } as const;

interface RefundLookup {
  readonly context: string;
  readonly list: SettlementListQuery | undefined;
  readonly stamp: string;
  readonly invalid: boolean;
  readonly evidence: { returnId: string; refund: ReturnRefund } | undefined;
}

const refundMessages = {
  UNLINKED: 'برای این بازگشت پروندهٔ بازپرداختی در تسویه ثبت نشده است.',
  PENDING: 'پروندهٔ بازپرداخت در انتظار تصمیم است. هنوز اعتباری برای این پرونده ثبت نشده است.',
  REJECTED: 'بازپرداخت این پرونده رد شده و اعتباری برای آن ثبت نشده است.',
  UNVERIFIED: 'وضعیت بازپرداخت برای این تسویه قابل تأیید نیست.',
};

function RefundSection({ id, lookup }: { id: string; lookup: RefundLookup }): React.JSX.Element {
  const { evidence, list } = lookup;
  return (
    <Section headingId="return-refund" title="پیگیری بازپرداخت کالا">
      <form
        method="get"
        action={`/settlements/${id}`}
        aria-label="پیگیری بازپرداخت کالا"
        className="flex flex-wrap items-end gap-2"
      >
        <ContextField context={lookup.context} />
        {list && (
          <>
            <input type="hidden" name="from" value={SETTLEMENT_LIST_ORIGIN} />
            <input type="hidden" name="view" value={list.view} />
            {list.cursor && <input type="hidden" name="cursor" value={list.cursor} />}
          </>
        )}
        <input type="hidden" name="lookup" value={lookup.stamp} />
        <label htmlFor="settlement-return" className="flex w-full max-w-sm flex-col gap-1 text-sm">
          <span id="settlement-return-label" className="font-medium">
            شناسهٔ درخواست بازگشت
          </span>
          <span id="settlement-return-hint" className="text-content-muted">
            شناسهٔ کامل درخواست را با پیشوند <bdi dir="ltr">RET_</bdi> وارد کنید.
          </span>
          <input
            key={evidence?.returnId}
            id="settlement-return"
            aria-labelledby="settlement-return-label"
            aria-describedby="settlement-return-hint"
            className={controlClassName}
            name="returnId"
            dir="ltr"
            autoComplete="off"
            spellCheck={false}
            defaultValue={evidence?.returnId}
            pattern={RETURN_ID_PATTERN.source}
            required
          />
        </label>
        <Button type="submit">بررسی بازپرداخت</Button>
      </form>
      {lookup.invalid && (
        <Alert tone="warning" className="mt-3">
          شناسهٔ درخواست بازگشت معتبر نیست.
        </Alert>
      )}
      {evidence && (
        <Alert
          tone={evidence.refund.status === 'UNVERIFIED' ? 'warning' : 'info'}
          className="mt-3"
          actions={
            evidence.refund.status === 'APPLIED' ? (
              <ButtonLink
                tone="quiet"
                referrerPolicy="no-referrer"
                href={contextHref(
                  lookup.context,
                  `/returns/${encodeURIComponent(evidence.returnId)}`,
                  SETTLEMENT_NAVIGATION,
                )}
              >
                مشاهدهٔ درخواست بازگشت
              </ButtonLink>
            ) : null
          }
        >
          <p>
            درخواست بازگشت <Identifier>{evidence.returnId}</Identifier>
          </p>
          {evidence.refund.status === 'APPLIED' ? (
            <p>
              در این تسویهٔ نمایشی، مبلغ <bdi>{formatMoney(evidence.refund.grossMinor, IRR)}</bdi>{' '}
              به کیف پول خریدار برگشت. هیچ انتقال بانکی واقعی انجام نشده است.
            </p>
          ) : (
            refundMessages[evidence.refund.status]
          )}
        </Alert>
      )}
    </Section>
  );
}

/**
 * One settlement (`/settlements/[id]`).
 *
 * A settlement the caller was not party to arrives as `NOT_FOUND`, the same
 * answer as one that does not exist (economic-service: "404, never 403"), and
 * is rendered identically — the screen has no way to tell the two apart and
 * does not try.
 */

export interface SettlementDetailScreenProps {
  readonly result: ReadResult<Settlement>;
  readonly retryHref?: string | undefined;
  readonly lookup?: RefundLookup | undefined;
  readonly transactionContext?: string | undefined;
}

function Row({ term, children }: { term: string; children: React.ReactNode }) {
  return (
    <div className="flex flex-wrap justify-between gap-2 border-b border-border py-2">
      <dt className="text-content-muted">{term}</dt>
      <dd className="font-medium">{children}</dd>
    </div>
  );
}

export function SettlementDetailScreen({
  result,
  retryHref,
  lookup,
  transactionContext,
}: SettlementDetailScreenProps): React.JSX.Element {
  if (result.kind === 'FORBIDDEN') {
    return <NoAccessState description="این تسویه در اختیار شما نیست." />;
  }
  if (result.kind === 'NOT_FOUND') {
    return (
      <EmptyState title="تسویه‌ای یافت نشد" description="چنین تسویه‌ای برای شما وجود ندارد." />
    );
  }
  if (result.kind === 'UNAVAILABLE' || result.kind === 'MALFORMED') {
    return (
      <div className="flex flex-col items-center gap-3">
        <ErrorState
          className="w-full"
          description="این تسویه خوانده نشد. کمی بعد دوباره تلاش کنید."
          correlationId={result.correlationId}
        />
        {result.kind === 'UNAVAILABLE' && retryHref ? (
          <ButtonLink href={retryHref} referrerPolicy="no-referrer">
            تلاش دوباره برای خواندن تسویه
          </ButtonLink>
        ) : null}
      </div>
    );
  }

  const s = result.data;
  const money = (minor: string) => formatOrderAmount(minor, s.currency);

  return (
    <div className="flex flex-col gap-4">
      <Alert tone="info" title="حالت نمایشی">
        {SETTLEMENT_SIMULATION_NOTICE}
      </Alert>
      <Section headingId="settlement" title="مبلغ‌ها">
        <dl className="text-sm">
          <Row term="مبلغ کل">{money(s.grossAmountMinor)}</Row>
          <Row term="کارمزد">{money(s.commissionAmountMinor)}</Row>
          <Row term="مبلغ خالص">{money(s.netAmountMinor)}</Row>
        </dl>
      </Section>
      <Section headingId="parties" title="طرف‌ها و شناسه‌ها">
        <dl className="text-sm">
          <Row term="پرداخت‌کننده">
            <OrganizationReference id={s.payerOrganizationId} />
          </Row>
          <Row term="دریافت‌کننده">
            <OrganizationReference id={s.payeeOrganizationId} />
          </Row>
          <Row term="تراکنش">
            <div className="flex flex-wrap items-center gap-2">
              <Identifier>{s.transactionId}</Identifier>
              {transactionContext ? (
                <ButtonLink
                  tone="secondary"
                  href={contextHref(
                    transactionContext,
                    `/transactions/${encodeURIComponent(s.transactionId)}`,
                    SETTLEMENT_NAVIGATION,
                  )}
                >
                  مشاهدهٔ تراکنش و وضعیت اعتراض
                </ButtonLink>
              ) : (
                <span className="text-content-muted">جزئیات تراکنش در دسترس نیست.</span>
              )}
            </div>
          </Row>
          <Row term="سند دفتر کل">
            <Identifier>{s.journalId}</Identifier>
          </Row>
          <Row term="زمان تسویه">{formatJalaliDateLong(s.settledAt)}</Row>
        </dl>
      </Section>
      {lookup && <RefundSection id={s.id} lookup={lookup} />}
    </div>
  );
}
