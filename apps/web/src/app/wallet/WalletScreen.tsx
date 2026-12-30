import Link from 'next/link';
import type { JSX } from 'react';

import {
  Alert,
  Button,
  ButtonLink,
  EmptyState,
  ErrorState,
  Grid,
  Identifier,
  NoAccessState,
  PageHeader,
  Section,
  StatusBadge,
  TableScroll,
} from '@/ui';
import {
  presentTransactionStatus,
  transactionStatusOptions,
  transactionTypeLabel,
  transactionTypeOptions,
  walletHoldStatusLabel,
} from '@/lib/labels';
import { formatJalaliDateLong, formatMoney } from '@/lib/format';
import { transactionScope } from '@/server/province';
import type {
  HoldsPage,
  PaymentProviderDisclosure,
  ReadResult,
  TransactionNavigation,
  TransactionPage,
  TransactionPosition,
  Wallet,
  WalletHold,
  WalletTransactionQuery,
} from '@/server/wallet';
import type { WalletOrderLinks } from '@/server/wallet-return';
import { DemoModeNotice, MoneyActionWithheld } from '@/app/DemoModeNotice';
import { demoModeOf } from '@/lib/demo-mode';
import { providerNotice } from '@/lib/wallet-fields';
import type { TopUpFormState } from './form-state';
import { TopUpForm } from './TopUpForm';
import { UnresolvedTopUpNotice, type TopUpRecheck } from './UnresolvedTopUpNotice';
import { ReleaseFeedback } from '@/app/ReleaseFeedback';
import {
  walletFilters,
  walletListFields,
  walletPaymentHref,
  type PaymentContext,
} from './transaction-navigation';
import { contextHref, type InContext } from '@/lib/page-context';
import { ContextField } from '@/app/ContextField';

/**
 * `/wallet` — کیف پول و تراکنش (docs/16 § ۱۶٫۶, role `ORGANIZATION_ADMIN`).
 *
 * A pure function of four independent reads, mirroring the rest of this
 * portal: balance, escrow holds, transaction history and the payment
 * provider's own disclosure — each rendered in whatever state it actually
 * came back in, not assumed to have succeeded together.
 *
 * ## Why the top-up form only appears once, with a banner above it
 *
 * `CLAUDE.md` and ADR-024 are explicit: this MVP moves no real money, and
 * that has to be visible wherever a payment-shaped control appears — not
 * mentioned once in a document nobody reading this screen will open. The
 * `provider` read is what makes that honest rather than asserted: the banner
 * says what `economic-service` itself says, so the two can never drift apart.
 * If that read fails, the form is withheld rather than shown without its
 * disclosure — an amount field with nothing above it would look like an
 * ordinary payment box.
 *
 * The same read labels the whole screen, by the rule every money screen
 * follows (`DemoModeNotice`, Q-14): «حالت نمایشی» above the balances and the
 * history while the provider is simulated, and, when it could not be read,
 * that it is unknown — the balances are shown either way, never unlabelled.
 */

export interface WalletScreenProps {
  readonly showReconciliation?: boolean;
  readonly walletOrigin?: string;
  readonly wallet: ReadResult<Wallet>;
  readonly holds: ReadResult<HoldsPage>;
  readonly holdOrders?: ReadonlyMap<WalletHold, string>;
  readonly transactions: ReadResult<TransactionPage>;
  readonly transactionNavigation?: TransactionNavigation;
  readonly paymentContext?: PaymentContext;
  readonly paymentTransactions?: readonly string[];
  readonly orderReviews?: ReadonlyMap<string, WalletOrderLinks>;
  readonly provider: ReadResult<PaymentProviderDisclosure>;
  readonly scopeRejected?: boolean;
  readonly paymentRetry?: {
    target: 'wallet' | 'provider';
    fields: Readonly<Record<string, string | undefined>>;
  };
  readonly query: InContext<WalletTransactionQuery>;
  readonly csrfToken: string;
  readonly submissionId: string;
  readonly topUpState?: TopUpFormState;
  readonly topUpRecheck?: TopUpRecheck;
  readonly releaseOutcome?: string;
}

function TransactionPages({
  query,
  transactionNavigation,
  paymentContext,
}: Pick<
  WalletScreenProps,
  'query' | 'transactionNavigation' | 'paymentContext'
>): JSX.Element | null {
  const { previous, newest, next } = transactionNavigation ?? {};
  if (!previous && !newest && !next) return null;
  const href = ({ cursor, transactionTrail }: TransactionPosition): string =>
    contextHref(
      query.context,
      '/wallet#transactions',
      { ...walletFilters(query), cursor, transactionTrail, ...paymentContext },
      { bindPath: true },
    );
  return (
    <nav aria-label="صفحه‌های تراکنش‌ها" dir="rtl" className="mt-4 flex flex-wrap gap-2">
      {previous && (
        <ButtonLink tone="secondary" href={href(previous)}>
          صفحهٔ قبلی تراکنش‌ها
        </ButtonLink>
      )}
      {newest && (
        <ButtonLink tone="secondary" href={href(newest)}>
          جدیدترین تراکنش‌ها
        </ButtonLink>
      )}
      {next && (
        <ButtonLink tone="secondary" href={href(next)}>
          صفحهٔ بعد
        </ButtonLink>
      )}
    </nav>
  );
}

const CONTROL =
  'rounded-md border border-border-strong bg-surface-base px-3 py-2 text-sm text-content ' +
  'focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 ' +
  'focus-visible:outline-focus';

function Balances({ wallet }: { wallet: Wallet }) {
  return (
    <Section headingId="balances" title="موجودی">
      <Grid columns={3}>
        <div className="flex flex-col gap-1">
          <span className="text-sm text-content-subtle">قابل برداشت</span>
          <span className="text-xl text-content">{formatMoney(wallet.availableBalanceMinor)}</span>
        </div>
        <div className="flex flex-col gap-1">
          <span className="text-sm text-content-subtle">در وثیقه</span>
          <span className="text-xl text-content">{formatMoney(wallet.pendingBalanceMinor)}</span>
        </div>
        <div className="flex flex-col gap-1">
          <span className="text-sm text-content-subtle">مجموع</span>
          <span className="text-xl text-content">{formatMoney(wallet.ledgerBalanceMinor)}</span>
        </div>
      </Grid>
    </Section>
  );
}

function HoldRows({
  holds,
  holdOrders,
}: {
  holds: HoldsPage;
  holdOrders?: WalletScreenProps['holdOrders'];
}): JSX.Element {
  if (holds.items.length === 0) {
    return (
      <EmptyState
        title="هیچ وجهی در وثیقه نیست"
        description="با ثبت هر سفارش یا تعهدی که وجه آن رزرو شود، اینجا دیده می‌شود."
      />
    );
  }

  return (
    <TableScroll label="فهرست وجوه در وثیقه">
      <table className="w-full border-collapse text-sm">
        <caption className="sr-only">فهرست وجوه در وثیقه</caption>
        <thead>
          <tr className="border-b border-border text-start text-content-muted">
            <th scope="col" className="p-3 text-start font-medium">
              مبلغ
            </th>
            <th scope="col" className="p-3 text-start font-medium">
              وضعیت
            </th>
            <th scope="col" className="p-3 text-start font-medium">
              مرجع
            </th>
            <th scope="col" className="p-3 text-start font-medium">
              تاریخ
            </th>
          </tr>
        </thead>
        <tbody>
          {holds.items.map((hold) => (
            <tr key={hold.id} className="border-b border-border">
              <td className="p-3">{formatMoney(hold.amountMinor)}</td>
              <td className="p-3">
                <StatusBadge status={hold.status} label={walletHoldStatusLabel(hold.status)} />
              </td>
              <td className="p-3 text-content-muted">
                <Identifier>{hold.reference}</Identifier>
                <OrderLink href={holdOrders?.get(hold)}>مشاهدهٔ سفارش</OrderLink>
              </td>
              <td className="p-3 text-content-muted">{formatJalaliDateLong(hold.placedAt)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </TableScroll>
  );
}

function CollectionUnavailable({
  collection,
  failure,
  query,
  paymentContext,
}: {
  collection: 'تراکنش‌ها' | 'وجوه در وثیقه';
  failure: Extract<ReadResult<unknown>, { kind: 'UNAVAILABLE' }>;
  query: InContext<WalletTransactionQuery>;
  paymentContext?: PaymentContext;
}): JSX.Element {
  return (
    <>
      <ErrorState
        title={`فهرست ${collection} در دسترس نیست`}
        description="دریافت دوبارهٔ فهرست، پرداخت را تکرار نمی‌کند."
        correlationId={failure.correlationId}
        code={`UPSTREAM_${failure.status}`}
      />
      {/* Omit the fragment so even identical retries make a fresh request. */}
      <form method="get" action="/wallet" className="flex justify-center">
        <ContextField context={query.context} />
        {Object.entries({ ...walletListFields(query), ...paymentContext }).map(([name, value]) =>
          value ? <input key={name} type="hidden" name={name} value={value} /> : null,
        )}
        <Button type="submit" tone="secondary">
          تلاش دوباره برای دریافت {collection}
        </Button>
      </form>
    </>
  );
}

function PaymentReadRetry({
  query,
  retry,
}: {
  query: InContext<WalletTransactionQuery>;
  retry: NonNullable<WalletScreenProps['paymentRetry']>;
}): JSX.Element {
  const { fields, target } = retry;
  return (
    <div id="payment-history" dir="rtl" className="space-y-2">
      <Alert tone="warning">
        {target === 'wallet'
          ? 'اطلاعات کیف پول دریافت نشد. نتیجهٔ پرداخت یا بازپرداخت هنوز مشخص نیست. بررسی دوباره، پرداخت یا بازپرداخت را تکرار نمی‌کند.'
          : 'اطلاعات روش پرداخت دریافت نشد. نتیجهٔ پرداخت هنوز مشخص نیست. بررسی دوباره، پرداخت را تکرار نمی‌کند.'}
      </Alert>
      <form method="get" action="/wallet#payment-history">
        <ContextField context={query.context} />
        {Object.entries(fields).map(([name, value]) =>
          value ? <input key={name} type="hidden" name={name} value={value} /> : null,
        )}
        <Button type="submit" tone="secondary">
          {target === 'wallet'
            ? 'تلاش دوباره برای دریافت کیف پول'
            : 'تلاش دوباره برای دریافت اطلاعات روش پرداخت'}
        </Button>
      </form>
    </div>
  );
}

function TransactionFilters({ query }: { query: InContext<WalletTransactionQuery> }) {
  const { types } = transactionScope();
  return (
    <form
      method="get"
      action="/wallet"
      className="flex flex-wrap items-end gap-4"
      aria-label="پالایش تراکنش‌ها"
    >
      <ContextField context={query.context} />
      <label htmlFor="filter-status" className="flex flex-col gap-1 text-sm text-content-muted">
        وضعیت
        <select
          id="filter-status"
          name="status"
          defaultValue={query.status ?? ''}
          className={CONTROL}
        >
          <option value="">همه</option>
          {transactionStatusOptions.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
      </label>

      <label htmlFor="filter-type" className="flex flex-col gap-1 text-sm text-content-muted">
        نوع
        <select
          id="filter-type"
          name="transactionType"
          defaultValue={query.transactionType ?? ''}
          className={CONTROL}
        >
          <option value="">همه</option>
          {transactionTypeOptions
            .filter(({ value }) => types.includes(value))
            .map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
        </select>
      </label>

      <Button type="submit">اعمال</Button>
    </form>
  );
}

function OrderLink({ href, children }: { href?: string; children: string }): JSX.Element | null {
  if (!href) return null;
  return (
    <Link
      prefetch={false}
      referrerPolicy="no-referrer"
      href={href}
      className="mt-1 block text-xs underline"
    >
      {children}
    </Link>
  );
}

function TransactionRows({
  page,
  query,
  paymentTransactions,
  orderReviews,
}: {
  page: TransactionPage;
  query: InContext<WalletTransactionQuery>;
  paymentTransactions?: readonly string[];
  orderReviews?: WalletScreenProps['orderReviews'];
}) {
  return (
    <>
      <TableScroll label="فهرست تراکنش‌ها">
        <table className="w-full border-collapse text-sm">
          <caption className="sr-only">فهرست تراکنش‌ها</caption>
          <thead>
            <tr className="border-b border-border text-start text-content-muted">
              <th scope="col" className="p-3 text-start font-medium">
                نوع
              </th>
              <th scope="col" className="p-3 text-start font-medium">
                مبلغ خالص
              </th>
              <th scope="col" className="p-3 text-start font-medium">
                وضعیت
              </th>
              <th scope="col" className="p-3 text-start font-medium">
                تاریخ
              </th>
            </tr>
          </thead>
          <tbody>
            {page.items.map((transaction) => (
              <tr key={transaction.id} className="border-b border-border">
                <td className="p-3">
                  <Link
                    href={contextHref(
                      query.context,
                      `/transactions/${encodeURIComponent(transaction.id)}`,
                      { from: 'wallet', ...walletFilters(query) },
                    )}
                    className="underline"
                  >
                    {transactionTypeLabel(transaction.transactionType)}
                  </Link>
                  {paymentTransactions?.includes(transaction.id) && (
                    // Read the current membership on a fresh request, even during hydration.
                    <a
                      href={walletPaymentHref(query, transaction.id)}
                      className="mt-1 block text-xs underline"
                    >
                      بررسی پرداخت و بازپرداخت
                    </a>
                  )}
                  <OrderLink href={orderReviews?.get(transaction.id)?.returnHref}>
                    مشاهدهٔ جزئیات بازگشت کالا
                  </OrderLink>
                  <OrderLink href={orderReviews?.get(transaction.id)?.orderHref}>
                    بررسی بازپرداخت سفارش
                  </OrderLink>
                </td>
                <td className="p-3">
                  {formatMoney(transaction.netAmountMinor)}
                  {/* The gross, labelled as the gross: never the net, and no claim
                    about a hold (net is zero until settlement, ADR-028). */}
                  <span className="block text-xs text-content-muted">
                    مبلغ کل:{' '}
                    {transaction.grossAmountMinor === null
                      ? '—'
                      : formatMoney(transaction.grossAmountMinor)}
                  </span>
                </td>
                <td className="p-3">
                  <StatusBadge
                    status={transaction.status}
                    label={presentTransactionStatus(transaction)}
                  />
                </td>
                <td className="p-3 text-content-muted">
                  {formatJalaliDateLong(transaction.occurredAt)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </TableScroll>
      <p className="mt-3 text-xs text-content-muted">
        مبلغ کل همان مبلغ ثبت‌شدهٔ تراکنش است. مبلغ خالص هنگام تسویه محاسبه می‌شود و تا آن زمان صفر
        نشان داده می‌شود؛ صفر به معنی «مبلغی در تعهد نیست» نیست و وجه در وثیقه را نشان نمی‌دهد.
      </p>
    </>
  );
}

export function WalletScreen({
  showReconciliation,
  walletOrigin,
  wallet,
  holds,
  holdOrders,
  transactions,
  transactionNavigation,
  paymentContext,
  paymentTransactions,
  orderReviews,
  provider,
  paymentRetry,
  scopeRejected,
  query,
  csrfToken,
  submissionId,
  topUpState,
  topUpRecheck,
  releaseOutcome,
}: WalletScreenProps): JSX.Element {
  const filtered = Boolean(query.status || query.transactionType);
  const releaseKey =
    topUpState && 'releaseToken' in topUpState ? topUpState.releaseToken : undefined;

  return (
    <>
      <PageHeader
        title="کیف پول و تراکنش"
        description="موجودی سازمان فعال شما و تاریخچهٔ آن."
        actions={
          showReconciliation ? (
            <ButtonLink
              tone="secondary"
              href={contextHref(query.context, '/wallet/reconciliation', { walletOrigin })}
            >
              صف رسیدگی به بازپرداخت‌ها
            </ButtonLink>
          ) : undefined
        }
      />
      {/* Over the balances and the history too, whichever of them read (Q-14): «حالت نمایشی», or
          that the provider is unknown — never an unlabelled balance. */}
      <DemoModeNotice mode={demoModeOf(provider)} />
      {demoModeOf(provider) === 'UNKNOWN' ? (
        <p role="status" className="text-sm text-content-muted">
          اطلاعات پرداخت موقتاً در دسترس نیست.
        </p>
      ) : null}

      {wallet.kind === 'FORBIDDEN' ? <NoAccessState /> : null}
      {wallet.kind === 'UNAVAILABLE' ? (
        <>
          <ErrorState correlationId={wallet.correlationId} code={`UPSTREAM_${wallet.status}`} />
          {!scopeRejected && paymentRetry?.target === 'wallet' ? (
            <PaymentReadRetry query={query} retry={paymentRetry} />
          ) : null}
        </>
      ) : null}
      {wallet.kind === 'MALFORMED' ? (
        <ErrorState correlationId={wallet.correlationId} code="CONTRACT_MISMATCH" />
      ) : null}
      {wallet.kind === 'NOT_FOUND' ? (
        <EmptyState title="کیف پولی یافت نشد" description="این سازمان هنوز کیف پولی ندارد." />
      ) : null}

      {wallet.kind === 'OK' ? (
        <>
          <Balances wallet={wallet.data} />

          <Section headingId="holds" title="وجوه در وثیقه">
            {holds.kind === 'OK' ? (
              <>
                {holdOrders?.size ? (
                  <p className="mb-2 text-sm text-content-muted">
                    وجه در وثیقه به‌تنهایی ثبت در دفتر کل، پرداخت یا تسویهٔ سفارش را تأیید نمی‌کند.
                  </p>
                ) : null}
                <HoldRows holds={holds.data} holdOrders={holdOrders} />
              </>
            ) : null}
            {holds.kind === 'FORBIDDEN' ? <NoAccessState /> : null}
            {holds.kind === 'UNAVAILABLE' ? (
              <CollectionUnavailable collection="وجوه در وثیقه" failure={holds} query={query} />
            ) : null}
          </Section>

          <Section headingId="top-up" title="افزایش موجودی">
            <ReleaseFeedback surface="wallet" outcome={releaseOutcome} />
            {provider.kind !== 'OK' && releaseKey ? (
              <UnresolvedTopUpNotice
                walletId={wallet.data.id}
                csrfToken={csrfToken}
                releaseToken={releaseKey}
                recheck={topUpRecheck}
              />
            ) : null}
            {scopeRejected ? (
              <Alert tone="warning">
                این پیوند برای سازمان فعال معتبر نیست. برای ادامه، کیف پول سازمان فعال را باز کنید.
                <ButtonLink tone="secondary" href="/wallet">
                  کیف پول سازمان فعال
                </ButtonLink>
              </Alert>
            ) : provider.kind === 'OK' && provider.data.simulated ? (
              <>
                {/* Worded here from the provider's `simulated` flag, never the service's
                    English sentence; the «حالت نمایشی» label itself is drawn once, above. */}
                <Alert tone="info">{providerNotice(provider.data.simulated)}</Alert>
                <TopUpForm
                  key={JSON.stringify([
                    releaseKey ?? submissionId,
                    topUpState?.kind === 'HELD' ? topUpState.paymentIntentId : undefined,
                  ])}
                  walletId={wallet.data.id}
                  csrfToken={csrfToken}
                  submissionId={submissionId}
                  initialState={topUpState}
                  recheck={topUpRecheck}
                />
              </>
            ) : provider.kind === 'UNAVAILABLE' && paymentRetry?.target === 'provider' ? (
              <PaymentReadRetry query={query} retry={paymentRetry} />
            ) : (
              // Withheld rather than shown without its disclosure — an amount
              // field with nothing above it would look like an ordinary
              // payment box (docs/16 § ۱۶٫۱۱, ADR-024).
              <MoneyActionWithheld title="افزایش موجودی اکنون در دسترس نیست" />
            )}
          </Section>
        </>
      ) : null}

      <Section headingId="transactions" title="تراکنش‌ها">
        <TransactionFilters query={query} />
        {transactionNavigation?.restarted && (
          <Alert tone="warning">
            پیوند صفحهٔ تراکنش‌ها معتبر نبود. فهرست را از ابتدا می‌خوانیم.
          </Alert>
        )}

        {transactions.kind === 'FORBIDDEN' ? <NoAccessState /> : null}
        {transactions.kind === 'UNAVAILABLE' ? (
          <CollectionUnavailable
            collection="تراکنش‌ها"
            failure={transactions}
            query={query}
            paymentContext={paymentContext}
          />
        ) : null}
        {transactions.kind === 'MALFORMED' ? (
          <ErrorState correlationId={transactions.correlationId} code="CONTRACT_MISMATCH" />
        ) : null}

        {transactions.kind === 'OK' && transactions.data.items.length === 0 ? (
          query.cursor ? (
            <EmptyState
              title="در این صفحه تراکنشی نیست"
              description="به صفحهٔ قبل یا جدیدترین تراکنش‌ها برگردید."
            />
          ) : filtered ? (
            <EmptyState
              title="چیزی با این پالایش پیدا نشد"
              description="پالایه‌ها را بردارید یا ترکیب دیگری را امتحان کنید."
              action={<ButtonLink href="/wallet">نمایش همه</ButtonLink>}
            />
          ) : (
            <EmptyState
              title="هیچ تراکنشی ثبت نشده"
              description="هر سفارش یا تعهد مالی که ثبت شود، اینجا دیده می‌شود."
            />
          )
        ) : null}

        {transactions.kind === 'OK' && transactions.data.items.length > 0 ? (
          <TransactionRows
            page={transactions.data}
            query={query}
            paymentTransactions={paymentTransactions}
            orderReviews={orderReviews}
          />
        ) : null}
        {transactions.kind === 'OK' && (
          <TransactionPages
            query={query}
            transactionNavigation={transactionNavigation}
            paymentContext={paymentContext}
          />
        )}
      </Section>
    </>
  );
}
