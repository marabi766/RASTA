import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { axe } from 'jest-axe';
import type { ReactNode } from 'react';

import type { DemoMode } from '@/lib/demo-mode';
import { CSRF_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
import { formatMoney } from '@/lib/format';
import { EMPTY_ORDER_COMMAND_FORM, ORDER_LIST_ROLE_LABELS } from '@/lib/order-fields';
import { offerStampField } from '@/lib/place-order-fields';
import { currentSession } from '@/server/current-session';
import { callGateway, GatewayRequestError } from '@/server/gateway';
import type { Offer } from '@/server/marketplace';
import { drawnOffer, matchesPlacementTerms } from '@/server/offer-stamp';
import { pageContext, pageHref } from '@/server/page-context';
import type { WebSession } from '@/server/session';
import { credentialHeaders } from '@/server/session-organization';
import { isBoundSubmissionId } from '@/server/submission';
import { actingAccessToken } from '@/test/session-token';
import {
  ORDERS_PER_PAGE,
  ORDER_COMMAND_FIELD_MAPPING,
  RECEIPT_NOTE_REFUSAL,
  issueOrderCommand,
  type Order,
  type OrderDetail,
  type OrderPage,
  type ReadResult,
} from '@/server/orders';

import { inventoryView, type InventoryScreenProps } from '../inventory/InventoryScreen';
import ProductOffersPage from '../marketplace/[productId]/page';
import { submitPlaceOrder } from '../marketplace/[productId]/place-order-actions';
import { provincePageEnabled } from '@/server/province';
import { OrdersScreen, formatOrderAmount, orderQueueParams, ordersView } from './OrdersScreen';
import OrdersPage from './page';
import { OrderDetailScreen } from './[id]/OrderDetailScreen';
import { submitOrderCommand } from './[id]/actions';
import OrderDetailPage from './[id]/page';
import { IDLE_ORDER_COMMAND_FORM, type OrderCommandFormState } from './[id]/form-state';
import { TEST_CONTEXT } from '@/test/page-context';
import { withContext } from '@/lib/page-context';

/**
 * What `/orders` and `/orders/[id]` render.
 *
 * The rule this file exists for: **the detail screen offers exactly the
 * commands the service listed for this viewer, and no others.** The same order
 * at the same moment is rendered twice below — once as its buyer sees it and
 * once as its supplier does — and the two must differ only by what
 * `availableActions` says. In particular, a disputed order whose status would
 * let a naive client infer "confirm receipt" must not get that form unless the
 * service sent it.
 *
 * `useActionState` is stubbed, as in the other portal form specs.
 */

let currentState: OrderCommandFormState = { kind: 'IDLE' };

jest.mock('next/cache', () => ({ revalidatePath: jest.fn() }));
jest.mock('@/server/current-session', () => ({ currentSession: jest.fn() }));
jest.mock('@/server/province', () => ({
  ...jest.requireActual('@/server/province'),
  provincePageEnabled: jest.fn(() => true),
}));
jest.mock('@/server/orders', () => ({
  ...jest.requireActual<typeof import('@/server/orders')>('@/server/orders'),
  issueOrderCommand: jest.fn(),
}));
jest.mock('../marketplace/[productId]/place-order-actions', () => ({
  submitPlaceOrder: jest.fn(),
}));
jest.mock('@/server/gateway', () => ({
  ...jest.requireActual<typeof import('@/server/gateway')>('@/server/gateway'),
  callGateway: jest.fn(),
}));
jest.mock('@/server/env', () => ({
  webServerEnv: () => ({
    API_GATEWAY_URL: 'http://gateway.test',
    WEB_SESSION_SECRET: 's'.repeat(32),
    WEB_SESSION_MAX_AGE_SECONDS: 3600,
    WEB_INVENTORY_ROLES: ['OPERATOR'],
    WEB_INVENTORY_READER_ROLES: ['SUPPLIER'],
  }),
}));

jest.mock('react', () => {
  const actual = jest.requireActual('react');
  return {
    ...actual,
    useActionState: () => [currentState, '/orders/ORD_1#action', false] as const,
  };
});

const CSRF = 'csrf-token-for-this-session';

let minted = 0;
const mint = () => `sub_${String(++minted).padStart(20, 'A')}`;

const ORDER: Order = {
  id: 'ORD_1',
  status: 'AWAITING_RECEIPT_CONFIRMATION',
  buyerOrganizationId: 'ORG_BUYER',
  supplierOrganizationId: 'ORG_SUPPLIER',
  totalAmountMinor: '90000000',
  currency: 'IRR',
  lines: [
    {
      id: 'OLN_1',
      offerId: 'OFR_1',
      productId: 'PRD_1',
      productName: 'فیلتر روغن',
      quantity: 2,
      unitPriceMinor: '45000000',
      lineTotalMinor: '90000000',
      currency: 'IRR',
    },
  ],
  confirmedAt: '2026-09-20T08:00:00.000Z',
  fulfilledAt: '2026-09-21T08:00:00.000Z',
  receiptConfirmedAt: null,
  completedAt: null,
  cancelledAt: null,
  cancellationReason: null,
  failureReason: null,
  createdAt: '2026-09-19T08:00:00.000Z',
  openDisputeId: null,
  availableActions: [],
};

const ok = (order: Order): ReadResult<Order> => ({ kind: 'OK', data: order });

const detail = (order: Order, isBuyer = false, demoMode: DemoMode = 'SIMULATED') => (
  <OrderDetailScreen
    demoMode={demoMode}
    result={ok(order)}
    isBuyer={isBuyer}
    csrfToken={CSRF}
    mintSubmissionId={mint}
  />
);

const renderDetail = (order: Order, isBuyer = false) => render(detail(order, isBuyer));

const formsOffered = () =>
  screen.queryAllByRole('form').map((f) => f.getAttribute('aria-labelledby'));

beforeEach(() => {
  currentState = { kind: 'IDLE' };
  minted = 0;
});

// ---------------------------------------------------------------------------

describe('a status named like an Object.prototype member (Codex PR-439 r1 F2)', () => {
  it.each(['__proto__', 'constructor', 'toString'])(
    'renders order status %s without a branch note',
    (status) => {
      expect(() => renderDetail({ ...ORDER, status })).not.toThrow();
      expect(screen.getByText('فیلتر روغن')).toBeInTheDocument();
    },
  );
});

describe('one order, two viewers', () => {
  it('pairs same-name parts with their recorded identifiers and quantities from dispatch to receipt', () => {
    const first = ORDER.lines[0];
    const second = {
      ...first,
      id: 'OLN_2',
      productId: 'PRD_2',
      offerId: 'OFR_7',
      quantity: 3,
      lineTotalMinor: '135000000',
    };
    const order = { ...ORDER, lines: [first, second], totalAmountMinor: '225000000' };
    const { rerender } = renderDetail({
      ...order,
      status: 'CONFIRMED',
      fulfilledAt: null,
      availableActions: ['FULFILL'],
    });

    function expectParts(): void {
      const table = within(screen.getByRole('table', { name: 'اقلام سفارش' }));
      expect(table.getAllByText('فیلتر روغن')).toHaveLength(2);
      for (const [product, offer, quantity, total] of [
        ['PRD_1', 'OFR_1', '۲', '۹۰٬۰۰۰٬۰۰۰ ریال'],
        ['PRD_2', 'OFR_7', '۳', '۱۳۵٬۰۰۰٬۰۰۰ ریال'],
      ]) {
        const row = within(table.getByRole('row', { name: (name) => name.includes(product) }));
        expect(row.getByRole('rowheader')).toHaveAccessibleName(
          `فیلتر روغن شناسهٔ محصول ${product} شناسهٔ پیشنهاد ${offer}`,
        );
        for (const id of [product, offer]) {
          expect(row.getByText(id, { selector: 'bdi' })).toHaveAttribute('dir', 'auto');
        }
        expect(row.getByRole('cell', { name: quantity })).toBeVisible();
        expect(row.getByRole('cell', { name: total })).toBeVisible();
      }
    }

    expectParts();
    expect(formsOffered()).toEqual(['command-FULFILL']);
    rerender(
      detail({ ...order, lines: [second, first], availableActions: ['CONFIRM_RECEIPT'] }, true),
    );
    expectParts();
    expect(formsOffered()).toEqual(['command-CONFIRM_RECEIPT']);
  });

  it('shows the buyer the command that releases money, once the goods are delivered', () => {
    renderDetail({ ...ORDER, availableActions: ['CONFIRM_RECEIPT', 'RAISE_DISPUTE', 'CANCEL'] });

    expect(formsOffered()).toEqual([
      'command-CONFIRM_RECEIPT',
      'command-RAISE_DISPUTE',
      'command-CANCEL',
    ]);
  });

  it('shows the supplier of the same order, at the same moment, nothing to do but wait', () => {
    renderDetail({ ...ORDER, availableActions: [] });

    expect(formsOffered()).toEqual([]);
    expect(screen.getByText('در این مرحله اقدامی از سوی شما لازم نیست.')).toBeInTheDocument();
  });

  it('shows a supplier the accept command, and the buyer of that order nothing', () => {
    const atFundsHeld: Order = {
      ...ORDER,
      status: 'FUNDS_HELD',
      confirmedAt: null,
      fulfilledAt: null,
    };

    const { unmount } = renderDetail({ ...atFundsHeld, availableActions: ['CONFIRM'] });
    expect(formsOffered()).toEqual(['command-CONFIRM']);
    unmount();

    renderDetail({ ...atFundsHeld, availableActions: ['RAISE_DISPUTE', 'CANCEL'] });
    expect(formsOffered()).not.toContain('command-CONFIRM');
  });
});

describe('recorded times on the buyer’s order', () => {
  const dispatched: OrderDetail = { ...ORDER, trackingReference: 'TRACK-SAMPLE' };
  const received = {
    ...dispatched,
    status: 'RECEIPT_CONFIRMED',
    receiptConfirmedAt: '2026-09-22T09:05:00.000Z',
  };
  const completed = {
    ...received,
    status: 'COMPLETED',
    completedAt: '2026-09-22T21:40:00.000Z',
  };
  const summary = () => within(screen.getByRole('region', { name: 'وضعیت سفارش' }));

  it('uses the displayed order identifier as the buyer receipt form target', () => {
    renderDetail({ ...dispatched, availableActions: ['CONFIRM_RECEIPT'] }, true);

    const displayedOrder = summary().getByText(dispatched.id);
    expect(displayedOrder).toBeVisible();
    expect(summary().getByText('TRACK-SAMPLE')).toBeVisible();

    const receipt = screen.getByRole<HTMLFormElement>('form', { name: 'تأیید دریافت' });
    const target = new URL(receipt.action);
    expect(target.pathname).toBe(`/orders/${displayedOrder.textContent}`);

    const submittedValues = Array.from(new FormData(receipt).values());
    const lineIdentifiers = dispatched.lines.flatMap(({ id, productId, offerId }) => [
      id,
      productId,
      offerId,
    ]);
    for (const identifier of ['TRACK-SAMPLE', ...lineIdentifiers]) {
      expect(receipt.action).not.toContain(identifier);
      expect(submittedValues).not.toContain(identifier);
    }
  });

  it.each([dispatched.id, 'ORD_2'])('passes displayed order %s to the buyer receipt form', (id) => {
    const order: OrderDetail = { ...dispatched, id, availableActions: ['CONFIRM_RECEIPT'] };
    const page = OrderDetailScreen({
      result: ok(order),
      isBuyer: true,
      csrfToken: CSRF,
      mintSubmissionId: mint,
      demoMode: 'SIMULATED',
    });
    render(page);
    const displayed = summary().getByText(id);
    expect(displayed).toBeVisible();
    expect(screen.getByRole('form', { name: 'تأیید دریافت' })).toBeVisible();

    // useActionState always returns the same URL here. Check the orderId passed
    // to the command form before that stub can hide a misdirected receipt.
    type Form = React.ReactElement<{ command?: string; orderId?: string }>;
    type Actions = {
      props: unknown;
      type: (props: unknown) => React.ReactElement<{ children: (Form | Form[] | null)[] }>;
    };
    type Section = React.ReactElement<{ headingId?: string; children: Actions }>;
    const { children } = page.props as { children: (Section | null)[] };
    const next = children.find((section) => section?.props.headingId === 'order-next');
    if (!next) throw new Error('Missing order actions');
    const actions = next.props.children;
    const commands = actions.type(actions.props);
    const targets = commands.props.children
      .flat()
      .flatMap((child) =>
        child?.props.command === 'CONFIRM_RECEIPT' ? [child.props.orderId] : [],
      );
    expect(targets).toEqual([displayed.textContent]);
    const [target] = targets;
    expect(target).not.toBe(order.trackingReference);
    for (const line of order.lines) {
      expect([line.id, line.productId, line.offerId]).not.toContain(target);
    }
  });

  it('keeps tracking, receipt and completion distinct as the same order progresses', () => {
    const { rerender } = renderDetail(dispatched, true);
    const dispatch = '۱۴۰۵/۰۶/۳۰ ۱۱:۳۰';
    const receipt = '۱۴۰۵/۰۶/۳۱ ۱۲:۳۵';
    const completion = '۱۴۰۵/۰۷/۰۱ ۰۱:۱۰';

    function expectTimes(...expected: string[]): void {
      expect(summary().getByText('TRACK-SAMPLE')).toBeVisible();
      expect(
        summary()
          .getAllByRole('term')
          .map((term) => term.textContent),
      ).toEqual(['ثبت ارسال یا تحویل توسط فروشنده', 'تأیید دریافت توسط خریدار', 'تکمیل سفارش']);
      expect(
        summary()
          .getAllByRole('definition')
          .map((dd) => dd.textContent),
      ).toEqual(expected);
      expect(formsOffered()).toEqual([]);
    }

    expectTimes(dispatch, 'نامشخص', 'نامشخص');
    expect(summary().getByText(dispatch)).toHaveAttribute('datetime', dispatched.fulfilledAt);
    expect(summary().getByText(/این کد به‌معنای تأیید دریافت نیست/)).toBeVisible();
    expect(summary().getByRole('listitem', { current: 'step' })).toHaveTextContent('تحویل');
    expect(screen.queryByText(/دریافت تأیید شد|تسویه شد|پرداخت شد/)).toBeNull();

    rerender(detail(received, true));
    expectTimes(dispatch, receipt, 'نامشخص');
    expect(summary().getByText(receipt)).toHaveAttribute('datetime', received.receiptConfirmedAt);
    expect(screen.getByText(/تأیید دریافت به‌معنای تسویه نیست/)).toBeVisible();
    expect(summary().getByRole('listitem', { current: 'step' })).toHaveTextContent('تأیید دریافت');
    expect(summary().getByText('تسویه')).toHaveTextContent('پیش رو');
    expect(screen.queryByText(/تسویه شد|پرداخت شد|سفارش تکمیل شده/)).toBeNull();

    rerender(detail(completed, true));
    expectTimes(dispatch, receipt, completion);
    expect(summary().getByText(completion)).toHaveAttribute('datetime', completed.completedAt);
    expect(summary().getByRole('listitem', { current: 'step' })).toHaveTextContent('پایان');
    expect(screen.queryByText(/تسویه شد|پرداخت شد/)).toBeNull();

    rerender(detail(completed, false));
    expect(summary().queryByRole('definition')).toBeNull();
    expect(summary().queryByText(completion)).toBeNull();
  });

  it('does not fill gaps from status, neighbouring times or the creation date', () => {
    renderDetail(
      { ...ORDER, status: 'COMPLETED', fulfilledAt: null, completedAt: completed.completedAt },
      true,
    );
    expect(summary().getAllByText('نامشخص')).toHaveLength(2);
    expect(summary().getByText('۱۴۰۵/۰۷/۰۱ ۰۱:۱۰')).toBeVisible();
    expect(summary().queryByText(/کد رهگیری/)).toBeNull();
  });

  it('rejects invalid instants as both display values and evidence on a disputed order', () => {
    renderDetail(
      {
        ...ORDER,
        status: 'DISPUTED',
        fulfilledAt: '2026-02-30T10:00:00Z',
        receiptConfirmedAt: '2026-09-22T09:05:00',
        completedAt: 'invalid-private-text',
      },
      true,
    );
    expect(summary().getAllByText('نامشخص')).toHaveLength(3);
    expect(document.body.innerHTML).not.toContain('invalid-private-text');
    for (const step of ['تحویل', 'تأیید دریافت', 'تسویه', 'پایان']) {
      expect(summary().getByText(step)).toHaveTextContent('به آن نرسید');
    }
  });
});

describe('buyer follow-up', () => {
  const next = () => within(screen.getByRole('region', { name: 'اقدام بعدی شما' }));

  it.each([
    ['PENDING', /منتظر نتیجهٔ نگه‌داشت وجه/],
    ['FUNDS_HELD', /منتظر پذیرش سفارش/],
    ['CONFIRMED', /منتظر ارسال کالا/],
    ['AWAITING_RECEIPT_CONFIRMATION', /در انتظار تأیید دریافت/],
    ['RECEIPT_CONFIRMED', /وضعیت تسویه را/],
    ['SETTLING', /تسویه در جریان است/],
    ['DISPUTED', /منتظر تصمیم اپراتور/],
    ['CANCELLING', /لغو هنوز نهایی نشده/],
    ['CANCELLED', /سفارش لغو شده/],
    ['FAILED', /سفارش ناموفق بود/],
    ['COMPLETED', /سفارش تکمیل شده/],
    ['constructor', /راهنمای این مرحله در دسترس نیست/],
  ] as const)('explains %s without inferring any command', (status, guidance) => {
    renderDetail({ ...ORDER, status }, true);
    expect(next().getByText(guidance)).toBeInTheDocument();
    expect(
      next().queryByText(/تأیید کنید|اختلاف ثبت کنید|نظر بدهید|پرداخت شد|تسویه شد/),
    ).toBeNull();
    expect(next().queryByRole('link')).toBeNull();
    expect(screen.queryAllByRole('link', { name: /مقایسهٔ پیشنهادهای فعلی/ })).toHaveLength(
      status === 'COMPLETED' || status === 'CANCELLED' ? 1 : 0,
    );
    expect(formsOffered()).toEqual([]);
    expect(minted).toBe(0);
  });

  it.each(['COMPLETED', 'CANCELLED'])(
    'only links safe %s product paths for the buyer, leaving the historical rows intact',
    async (status) => {
      const line = ORDER.lines[0];
      const order = {
        ...ORDER,
        status,
        lines: [
          line,
          { ...line, offerId: 'OFR_2', id: 'OLN_2', productId: '../offers?quantity=2' },
        ],
        totalAmountMinor: '180000000',
      };
      const { container, rerender } = renderDetail(order);
      expect(screen.queryByRole('link', { name: /مقایسهٔ پیشنهادهای فعلی/ })).toBeNull();
      rerender(detail(order, true));
      expect(screen.getAllByRole('link', { name: /مقایسهٔ پیشنهادهای فعلی/ })).toHaveLength(1);
      const malformed = screen.getByRole('row', { name: /OFR_2/ });
      expect(within(malformed).queryByRole('link')).toBeNull();
      expect(malformed).toHaveTextContent('۹۰٬۰۰۰٬۰۰۰ ریال');
      expect(screen.getByText(/قیمت و موجودی ممکن است تغییر کرده باشد/)).toBeVisible();
      expect(await axe(container)).toHaveNoViolations();
    },
  );

  it('links only to the actual forms and leaves the financial acknowledgement in place', async () => {
    const { container } = renderDetail(
      {
        ...ORDER,
        availableActions: ['CONFIRM_RECEIPT', 'RAISE_DISPUTE', 'CANCEL'],
      },
      true,
    );
    expect(next().getByText(/فقط پس از دریافت و بررسی اقلام.*اختلاف ثبت کنید/)).toBeInTheDocument();
    const links = next().getAllByRole<HTMLAnchorElement>('link');
    expect(links.map((link) => link.hash)).toEqual(formsOffered().map((id) => `#${id}`));
    for (const link of links) {
      expect(container.querySelector(link.hash)).toHaveTextContent(link.textContent!);
    }
    const receipt = next().getByRole('form', { name: 'تأیید دریافت' });
    expect(within(receipt).getByRole('checkbox')).toBeRequired();
    expect(minted).toBe(3);
    expect(await axe(container)).toHaveNoViolations();
  });

  it('does not suggest a dispute when only receipt is offered', () => {
    renderDetail({ ...ORDER, availableActions: ['CONFIRM_RECEIPT'] }, true);
    expect(next().getByText(/فقط پس از دریافت/)).toBeInTheDocument();
    expect(next().queryByText(/اختلاف/)).toBeNull();
  });

  it('offers feedback only when the completed order still allows a review', () => {
    renderDetail({ ...ORDER, status: 'COMPLETED', availableActions: ['REVIEW'] }, true);
    expect(next().getByText(/نظر بدهید/)).toBeInTheDocument();
    expect(next().getByRole('link', { name: 'ثبت نظر' })).toHaveAttribute(
      'href',
      '#command-REVIEW',
    );
  });

  it('keeps buyer guidance off the supplier view', () => {
    renderDetail({ ...ORDER, status: 'CONFIRMED', availableActions: ['FULFILL'] });
    expect(next().queryByText(/منتظر ارسال کالا/)).toBeNull();
    expect(next().queryByRole('link')).toBeNull();
    expect(formsOffered()).toEqual(['command-FULFILL']);
  });

  it('does not promise settlement from a previous receipt flash during a dispute', () => {
    render(
      <OrderDetailScreen
        isBuyer
        demoMode="SIMULATED"
        result={ok({ ...ORDER, status: 'DISPUTED' })}
        csrfToken={CSRF}
        mintSubmissionId={mint}
        done="CONFIRM_RECEIPT"
      />,
    );
    expect(next().getByText(/منتظر تصمیم اپراتور/)).toBeInTheDocument();
    expect(screen.queryByText(/تسویه با فروشنده آغاز/)).toBeNull();
    expect(formsOffered()).toEqual([]);
  });
});

describe('the screen renders what the service sent, and derives nothing', () => {
  it('offers no receipt confirmation on a disputed order the service did not offer it on', () => {
    // A client reading the transition table alone would conclude the buyer
    // may confirm receipt from DISPUTED. The service says otherwise, and the
    // screen follows the service.
    // Neither exit from a dispute is the buyer's — not confirming receipt,
    // not cancelling (ADR-038) — so the service sends nothing, and the screen
    // draws nothing.
    renderDetail({ ...ORDER, status: 'DISPUTED', availableActions: [] });

    expect(formsOffered()).toEqual([]);
    expect(screen.queryByText('تأیید دریافت', { selector: 'h3' })).toBeNull();
    expect(screen.queryByText('لغو سفارش', { selector: 'h3' })).toBeNull();
  });

  it('offers nothing on an order whose status would seem to invite action', () => {
    // AWAITING_RECEIPT_CONFIRMATION "looks like" confirm-receipt time. For a
    // viewer the service gave no actions, the screen must not guess.
    renderDetail({ ...ORDER, availableActions: [] });
    expect(screen.queryAllByRole('form')).toHaveLength(0);
  });

  it('gives every form its own submission id', () => {
    const { container } = renderDetail({
      ...ORDER,
      availableActions: ['CONFIRM_RECEIPT', 'RAISE_DISPUTE', 'CANCEL'],
    });

    const ids = [...container.querySelectorAll(`input[name="${SUBMISSION_FIELD}"]`)].map(
      (input) => (input as HTMLInputElement).value,
    );
    expect(ids).toHaveLength(3);
    // On `orders` the id is a real idempotency key; a shared one would make
    // the second command replay the first's result.
    expect(new Set(ids).size).toBe(3);
  });

  it('carries the CSRF token and the command on every form', () => {
    const { container } = renderDetail({ ...ORDER, availableActions: ['CONFIRM_RECEIPT'] });
    const form = container.querySelector('form')!;
    expect(form.querySelector(`input[name="${CSRF_FIELD}"]`)).toHaveValue(CSRF);
    expect(form.querySelector('input[name="command"]')).toHaveValue('CONFIRM_RECEIPT');
  });
});

describe('the command forms', () => {
  it('keeps the unresolved receipt key even when the page supplies a fresh one', () => {
    const submissionId = mint();
    currentState = { kind: 'UNCONFIRMED', correlationId: 'corr-first', submissionId };
    const { container } = renderDetail({ ...ORDER, availableActions: ['CONFIRM_RECEIPT'] });
    expect(container.querySelector(`input[name="${SUBMISSION_FIELD}"]`)).toHaveValue(submissionId);
    expect(screen.getByText(/ممکن است ذخیره شده باشد/)).toBeInTheDocument();
    expect(screen.getByText(/دوباره ارسال نکنید/)).toBeVisible();
    expect(screen.getByText('corr-first')).toBeVisible();
    expect(screen.getByRole('checkbox')).toBeDisabled();
    expect(screen.getByRole('button', { name: 'تأیید دریافت' })).toBeDisabled();
  });

  it.each([
    ['', '۱'],
    ['3', '۳'],
  ])('focuses the radio entry point for rejected rating "%s"', (rating, label) => {
    currentState = {
      kind: 'INVALID',
      command: 'REVIEW',
      submissionId: mint(),
      values: { ...EMPTY_ORDER_COMMAND_FORM, command: 'REVIEW', rating },
      fieldErrors: { rating: 'امتیاز را بررسی کنید' },
      message: null,
    };
    renderDetail({ ...ORDER, status: 'COMPLETED', availableActions: ['REVIEW'] }, true);
    expect(screen.getByRole('radio', { name: label })).toHaveFocus();
    expect(screen.getByRole('group', { name: 'امتیاز' })).toHaveAccessibleDescription(
      'امتیاز را بررسی کنید',
    );
  });

  it.each([true, false])(
    'focuses the rejected field only while still in the form (%s)',
    (inside) => {
      const order: Order = { ...ORDER, availableActions: ['RAISE_DISPUTE'] };
      const { rerender } = renderDetail(order);
      const submit = within(screen.getByRole('form')).getByRole('button');
      const lines = screen.getByRole('group', { name: 'اقلام سفارش' });
      (inside ? submit : lines).focus();
      currentState = {
        kind: 'INVALID',
        command: 'RAISE_DISPUTE',
        submissionId: mint(),
        values: { ...EMPTY_ORDER_COMMAND_FORM, command: 'RAISE_DISPUTE' },
        fieldErrors: { reason: 'دلیل اختلاف را کامل کنید' },
        message: null,
      };
      rerender(detail(order));
      const reason = screen.getByLabelText(/دلیل اختلاف/);
      expect(reason).toHaveAccessibleDescription(/دلیل اختلاف را کامل کنید/);
      expect(inside ? reason : lines).toHaveFocus();
    },
  );

  it('asks for an acknowledgement before releasing money', () => {
    renderDetail({ ...ORDER, availableActions: ['CONFIRM_RECEIPT'] });
    expect(screen.getByLabelText('می‌دانم این اقدام بازگشت‌پذیر نیست.')).toBeRequired();
    expect(screen.getByText(/تنها اقدامی است که اجازهٔ تسویه/)).toBeInTheDocument();
  });

  it('does not ask for one on a command that can be followed by another', () => {
    renderDetail({ ...ORDER, status: 'FUNDS_HELD', availableActions: ['CONFIRM'] });
    expect(screen.queryByLabelText('می‌دانم این اقدام بازگشت‌پذیر نیست.')).toBeNull();
  });

  it('mirrors the dispute reason limits the service enforces', () => {
    renderDetail({ ...ORDER, availableActions: ['RAISE_DISPUTE'] });
    const reason = screen.getByLabelText(/دلیل اختلاف/);
    expect(reason).toHaveAttribute('minLength', '10');
    expect(reason).toHaveAttribute('maxLength', '1000');
  });

  it('states the minimum in its hint in Persian digits, the attribute staying Latin (L5-09)', () => {
    renderDetail({ ...ORDER, availableActions: ['RAISE_DISPUTE'] });
    expect(screen.getByText(/دست‌کم ۱۰ نویسه/)).toBeInTheDocument();
  });

  it('writes an amount in a currency it cannot format in Persian digits, with its code', () => {
    expect(formatOrderAmount('1250', 'USD')).toBe('۱۲۵۰ USD');
  });

  it('posts the dispute the page showed with the decision (D-083)', () => {
    const { container } = renderDetail({
      ...ORDER,
      status: 'DISPUTED',
      openDisputeId: 'DSP_01JC0000000000000000000000',
      availableActions: ['RESOLVE_DISPUTE'],
    });
    expect(container.querySelector('input[type="hidden"][name="disputeId"]')).toHaveValue(
      'DSP_01JC0000000000000000000000',
    );
  });

  it('pre-selects no responsibility when resolving a dispute (ADR-052 rule 14)', () => {
    renderDetail({ ...ORDER, status: 'DISPUTED', availableActions: ['RESOLVE_DISPUTE'] });
    const group = screen.getByRole('group', { name: 'مسئول' });
    for (const radio of within(group).getAllByRole('radio')) {
      expect(radio).not.toBeChecked();
    }
  });

  it('a session only unavailable: says so, not "ended", with no accessibility violations', async () => {
    currentState = { kind: 'REFUSED', reason: 'SESSION_UNAVAILABLE' };
    const { container } = renderDetail({ ...ORDER, availableActions: ['CONFIRM_RECEIPT'] });
    expect(screen.getByText(/همین حالا در دسترس نیست/)).toBeInTheDocument();
    expect(screen.queryByText(/پایان یافته/)).toBeNull();
    expect(await axe(container)).toHaveNoViolations();
  });

  it('says simulation was unconfirmed and nothing was sent when the action withheld a money command (PR 361 r4)', () => {
    currentState = { kind: 'REFUSED', reason: 'PROVIDER_UNKNOWN' };
    renderDetail({ ...ORDER, availableActions: ['CONFIRM_RECEIPT'] });
    expect(screen.getByText('درخواست ارسال نشد')).toBeInTheDocument();
    expect(screen.getByText(/فرستاده نشد و چیزی تغییر نکرد/)).toBeInTheDocument();
    expect(screen.queryByText(/این درخواست معتبر شناخته نشد/)).toBeNull();
  });

  it('renders a refusal with its correlation id', () => {
    currentState = { kind: 'FORBIDDEN', correlationId: 'corr-7' };
    renderDetail({ ...ORDER, availableActions: ['CONFIRM_RECEIPT'] });
    expect(screen.getByText(/corr-7/)).toBeInTheDocument();
  });

  it('renders an overtaken command as the Persian sentence the server mapped', () => {
    currentState = {
      kind: 'INVALID',
      command: 'CONFIRM',
      submissionId: 'sub_BBBBBBBBBBBBBBBBBBBB',
      values: {
        command: 'CONFIRM',
        reason: '',
        note: '',
        trackingReference: '',
        outcome: '',
        resolution: '',
        responsibility: '',
        rating: '',
        comment: '',
        disputeId: '',
        acknowledge: '',
      },
      fieldErrors: {},
      message: ORDER_COMMAND_FIELD_MAPPING.byCode!.BUSINESS_RULE_VIOLATION!,
    };
    renderDetail({ ...ORDER, status: 'FUNDS_HELD', availableActions: ['CONFIRM'] });
    expect(screen.getByText(/وضعیت سفارش اجازه‌ی این اقدام را نمی‌دهد/)).toBeInTheDocument();
    expect(within(screen.getByRole('form')).getByRole('heading')).toHaveFocus();
  });

  // Q-110: marketplace-service refuses a non-empty receipt note and has nowhere
  // to keep one, so the buyer's one money step must not offer a field that makes
  // it fail. FULFILL's note is stored and stays.
  describe('the note (Q-110)', () => {
    it('is not offered on confirm-receipt', () => {
      const { container } = renderDetail({ ...ORDER, availableActions: ['CONFIRM_RECEIPT'] });
      const form = container.querySelector('form')!;
      expect(form.querySelector('[name="note"]')).toBeNull();
      expect(within(form).queryByLabelText(/یادداشت/)).toBeNull();
      expect(form.textContent).not.toContain('Q-110');
    });

    it('is still offered on fulfil, where the service stores it', () => {
      const { container } = renderDetail({
        ...ORDER,
        status: 'CONFIRMED',
        availableActions: ['FULFILL'],
      });
      expect(container.querySelector('form [name="note"]')).toBeInTheDocument();
    });

    it('shows the Persian refusal of a stale or crafted post that still carried a note', () => {
      currentState = {
        kind: 'INVALID',
        command: 'CONFIRM_RECEIPT',
        submissionId: 'sub_CCCCCCCCCCCCCCCCCCCC',
        values: { ...EMPTY_ORDER_COMMAND_FORM, command: 'CONFIRM_RECEIPT', note: 'سلام' },
        fieldErrors: { note: RECEIPT_NOTE_REFUSAL },
        message: null,
      };
      const { container } = renderDetail({ ...ORDER, availableActions: ['CONFIRM_RECEIPT'] });
      expect(screen.getByRole('alert')).toHaveTextContent(RECEIPT_NOTE_REFUSAL);
      expect(container.querySelector('[name="note"]')).toBeNull();
    });
  });
});

describe('a failed order', () => {
  it('never shows the economic service’s English refusal text, only the Persian cause', () => {
    renderDetail({
      ...ORDER,
      status: 'FAILED',
      failureReason: 'Insufficient available balance in wallet WAL_01J (needs 90000000)',
    });
    expect(document.body.textContent).not.toContain('Insufficient');
    expect(document.body.textContent).not.toContain('WAL_01J');
    expect(
      screen.getByText(/دلیل ناکامی: نگه‌داشت وجه برای این سفارش انجام نشد/),
    ).toBeInTheDocument();
  });
});

describe('the stepper and the amounts', () => {
  it('marks the current step for assistive technology, not only by colour', () => {
    renderDetail(ORDER);
    const current = screen.getByRole('listitem', { current: 'step' });
    expect(current).toHaveTextContent('تحویل');
    expect(current).toHaveTextContent('مرحلهٔ کنونی');
  });

  it('explains why a disputed order has stopped', () => {
    renderDetail({ ...ORDER, status: 'DISPUTED' });
    expect(screen.getByText(/تسویه متوقف شده/)).toBeInTheDocument();
  });

  it('keeps long mixed-script lines keyboard reachable with distinct, exact rial amounts', () => {
    const product = 'فیلتر ' + 'AB-12'.repeat(30);
    renderDetail({
      ...ORDER,
      status: 'CANCELLED',
      cancellationReason: 'کد \u202eSKU-9',
      totalAmountMinor: '27021597764222979',
      lines: ORDER.lines.map((line) => ({
        ...line,
        productName: '\u202e' + product,
        quantity: 3,
        unitPriceMinor: '9007199254740993',
        lineTotalMinor: '27021597764222979',
      })),
    });
    const lines = screen.getByRole('group', { name: 'اقلام سفارش' });
    expect(lines).toHaveAttribute('tabindex', '0');
    lines.focus();
    expect(lines).toHaveFocus();
    expect(
      within(lines).getByRole('rowheader', { name: (name) => name.startsWith(product) }),
    ).toHaveClass('wrap-anywhere');
    expect(within(lines).getByText(product, { selector: 'bdi' })).toHaveAttribute('dir', 'auto');
    expect(screen.getByText('کد SKU-9', { selector: 'bdi' })).toHaveAttribute('dir', 'auto');
    const cells = within(lines).getAllByRole('cell');
    expect(cells.map((cell) => cell.textContent)).toEqual([
      '۳',
      '۹٬۰۰۷٬۱۹۹٬۲۵۴٬۷۴۰٬۹۹۳ ریال',
      '۲۷٬۰۲۱٬۵۹۷٬۷۶۴٬۲۲۲٬۹۷۹ ریال',
      '۲۷٬۰۲۱٬۵۹۷٬۷۶۴٬۲۲۲٬۹۷۹ ریال',
    ]);
  });

  it('formats the total from the string it arrived as, in Persian digits', () => {
    renderDetail(ORDER);
    expect(screen.getAllByText(/۹۰٬۰۰۰٬۰۰۰ ریال/).length).toBeGreaterThan(0);
  });

  it('withholds amounts, actions and placement confirmation for a malformed order', () => {
    render(
      <OrderDetailScreen
        demoMode="REAL"
        result={{ kind: 'MALFORMED', correlationId: 'corr-1' }}
        isBuyer
        placed
        csrfToken={CSRF}
        mintSubmissionId={mint}
      />,
    );
    expect(screen.getByText(/این سفارش خوانده نشد/)).toBeInTheDocument();
    expect(screen.queryByText(/ریال|سفارش ثبت شد/)).toBeNull();
    expect(formsOffered()).toEqual([]);
    expect(minted).toBe(0);
  });
});

describe('an order this viewer may not see', () => {
  it.each(['NOT_FOUND', 'FORBIDDEN'] as const)('clears the previous order on %s', (kind) => {
    const { rerender } = renderDetail(ORDER, true);
    expect(screen.getByText('PRD_1')).toBeVisible();
    rerender(
      <OrderDetailScreen
        demoMode="SIMULATED"
        result={{ kind }}
        isBuyer={false}
        csrfToken={CSRF}
        mintSubmissionId={mint}
      />,
    );
    expect(screen.queryByText(/PRD_1|OFR_1|فیلتر روغن|ریال/)).toBeNull();
    expect(formsOffered()).toEqual([]);
    expect(minted).toBe(0);
  });

  it('says the same thing whether it is absent or not theirs', () => {
    render(
      <OrderDetailScreen
        demoMode="REAL"
        result={{ kind: 'NOT_FOUND' }}
        isBuyer
        placed
        csrfToken={CSRF}
        mintSubmissionId={mint}
      />,
    );
    // marketplace-service answers 404 for both precisely so an order's
    // existence cannot be learned by asking for it.
    expect(screen.getByText('سفارشی با این شناسه یافت نشد')).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'اقدام بعدی شما' })).toBeNull();
    expect(screen.queryByText(/سفارش ثبت شد/)).toBeNull();
    expect(minted).toBe(0);
  });
});

describe('the list', () => {
  const page = (items: Order[]): ReadResult<OrderPage> => ({
    kind: 'OK',
    data: { items, nextCursor: null },
  });

  describe('navigation from the order queue', () => {
    const id = 'ORD_01K0123456789ABCDEFGHJKMNP';
    const buyer: WebSession = {
      subject: 'USR_TEST',
      username: 'test',
      organizationId: ORDER.buyerOrganizationId,
      accessToken: actingAccessToken(ORDER.buyerOrganizationId, ['PROCUREMENT_USER']),
      accessTokenExpiresAt: 2_000_000_000,
      refreshToken: 'test-refresh',
      csrfToken: CSRF,
      issuedAt: 1_900_000_000,
    };
    const supplier = {
      ...buyer,
      organizationId: ORDER.supplierOrganizationId,
      accessToken: actingAccessToken(ORDER.supplierOrganizationId, ['SUPPLIER']),
    };
    const gateway = jest.mocked(callGateway);
    const disclosure = { data: { simulated: true }, correlationId: 'disclosure-test' };
    const lookup = () => screen.getByRole('textbox', { name: 'شناسهٔ سفارش' });
    const open = { name: 'مشاهدهٔ سفارش' };
    const unavailable = {
      kind: 'UNAVAILABLE',
      status: 503,
      correlationId: 'queue-unavailable',
    } as const;

    beforeEach(() => {
      gateway.mockReset();
      jest.mocked(currentSession).mockReset();
    });

    const productId = 'PRD_01HZZZZZZZZZZZZZZZZZZZZZZZ';
    const balance = {
      id: 'SKI_01HZZZZZZZZZZZZZZZZZZZZZZZ',
      warehouseId: 'WHS_01HZZZZZZZZZZZZZZZZZZZZZZZ',
      organizationId: supplier.organizationId,
      productId,
      onHandQuantity: 10,
      reservedQuantity: 3,
      availableQuantity: 7,
      updatedAt: ORDER.createdAt,
    };
    const complete = { items: [balance], hasMore: false, nextCursor: null };
    const unknownStock = 'موجودی و کسری نامشخص است';
    function pickOrder(id: string, quantity: number): Order {
      const line = ORDER.lines[0];
      const total = (BigInt(line.unitPriceMinor) * BigInt(quantity)).toString();
      return {
        ...ORDER,
        id,
        status: 'CONFIRMED',
        fulfilledAt: null,
        availableActions: ['FULFILL'],
        lines: [{ ...line, productId, quantity, lineTotalMinor: total }],
        totalAmountMinor: total,
      };
    }
    const picks = {
      query: { context: pageContext(supplier), role: 'SUPPLIER' },
      demoMode: 'UNKNOWN',
      result: page([
        pickOrder('ORD_1', 4),
        pickOrder('ORD_2', 5),
        { ...pickOrder('ORD_BLOCKED', 8), availableActions: [] },
        { ...pickOrder('ORD_SENT', 10), status: 'AWAITING_RECEIPT_CONFIRMATION' },
      ]),
    } as const;

    it('compares 4 + 5 confirmed units with 7 available in one tenant read without reserving', async () => {
      gateway.mockResolvedValueOnce({ data: complete, correlationId: 'picking-test' });
      render(await ordersView(picks, supplier));
      const summary = screen.getByText(pickingTitle).closest('details')!;
      expect(summary).toHaveTextContent('نیاز کل محصول: ۹');
      expect(summary).toHaveTextContent('موجودی قابل استفاده: ۷');
      expect(summary).toHaveTextContent('کسری: ۲');
      expect(summary).toHaveTextContent('موجودی را رزرو نمی‌کند');
      expect(summary.querySelector('form')).toBeNull();
      expect(summary).not.toHaveTextContent(balance.warehouseId);
      expect(gateway).toHaveBeenCalledTimes(1);
      const [request] = gateway.mock.calls[0]!;
      expect(request.method ?? 'GET').toBe('GET');
      expect(request.credential).toMatchObject({ organizationId: supplier.organizationId });
      expect(request.path).toBe(`/v1/stock?limit=20&productId=${productId}`);
    });

    it('sums distinct warehouses and distinguishes verified zero from missing stock', async () => {
      const empty = { ...balance, onHandQuantity: 3, availableQuantity: 0 };
      const another = {
        ...balance,
        id: balance.id.replace(/Z$/, 'A'),
        warehouseId: balance.warehouseId.replace(/Z$/, 'A'),
        onHandQuantity: 4,
        availableQuantity: 1,
      };
      gateway
        .mockResolvedValueOnce({
          data: { ...complete, items: [balance, another] },
          correlationId: 'two',
        })
        .mockResolvedValueOnce({ data: { ...complete, items: [empty] }, correlationId: 'zero' });
      const { rerender } = render(await ordersView(picks, supplier));
      expect(screen.getByText('موجودی قابل استفاده: ۸')).toBeInTheDocument();
      expect(screen.getByText('کسری: ۱')).toBeInTheDocument();
      rerender(await ordersView(picks, supplier));
      expect(screen.getByText('موجودی قابل استفاده: ۰')).toBeInTheDocument();
      expect(screen.getByText('کسری: ۹')).toBeInTheDocument();
    });

    it('skips stock for a buyer view or a foreign supplier order even under the same page context', async () => {
      await ordersView({ ...picks, query: { ...picks.query, role: 'BUYER' } }, supplier);
      await ordersView(
        {
          ...picks,
          result: page([{ ...pickOrder('ORD_OTHER', 1), supplierOrganizationId: 'ORG_OTHER' }]),
        },
        supplier,
      );
      expect(gateway).not.toHaveBeenCalled();
    });

    it.each([
      ['empty', { ...complete, items: [] }],
      ['missing pagination', { items: [balance] }],
      ['truncated', { ...complete, hasMore: true }],
      ['cursor remains', { ...complete, nextCursor: balance.id }],
      [
        'duplicate warehouse',
        { ...complete, items: [balance, { ...balance, id: balance.id.replace(/Z$/, 'A') }] },
      ],
      ['other organization', { ...complete, items: [{ ...balance, organizationId: 'ORG_OTHER' }] }],
      [
        'other product',
        { ...complete, items: [{ ...balance, productId: productId.replace(/Z$/, 'A') }] },
      ],
      ['inconsistent quantities', { ...complete, items: [{ ...balance, availableQuantity: 10 }] }],
    ])('leaves %s stock unknown', async (_reason, data) => {
      gateway.mockResolvedValueOnce({ data, correlationId: 'picking-test' });
      render(await ordersView(picks, supplier));
      const summary = screen.getByText(pickingTitle).closest('details')!;
      expect(summary).toHaveTextContent(unknownStock);
      expect(summary).not.toHaveTextContent(/موجودی قابل استفاده:|کسری:/);
    });

    it('discards the entire preview when a second product read is denied', async () => {
      gateway
        .mockResolvedValueOnce({ data: complete, correlationId: 'picking-test' })
        .mockRejectedValueOnce(new GatewayRequestError(403, 'denied'));
      const second = pickOrder('ORD_2', 5);
      second.lines[0].productId = productId.replace(/Z$/, 'A');
      render(
        await ordersView({ ...picks, result: page([pickOrder('ORD_1', 4), second]) }, supplier),
      );
      expect(gateway).toHaveBeenCalledTimes(2);
      expect(screen.getAllByText(unknownStock)).toHaveLength(2);
      expect(screen.queryByText(/موجودی قابل استفاده:/)).toBeNull();
    });

    it('links distinct picks to one product balance only for the current warehouse reader', async () => {
      gateway.mockResolvedValueOnce({ data: complete, correlationId: 'picking-test' });
      const first = { ...ORDER.lines[0], productId };
      const props = {
        result: page([
          {
            ...ORDER,
            status: 'CONFIRMED',
            fulfilledAt: null,
            availableActions: ['FULFILL'],
            lines: [first, { ...first, id: 'OLN_2', offerId: 'OFR_2', quantity: 3 }],
          },
        ]),
        query: { context: pageContext(supplier), role: 'SUPPLIER' },
        demoMode: 'UNKNOWN',
      } as const;
      const { rerender } = render(await ordersView(props, supplier));
      const toggle = screen.getByText('جمع اقلام برای ارسال در این صفحه', { selector: 'summary' });
      fireEvent.click(toggle);
      const groups = within(toggle.closest('details')!).getAllByRole('listitem');
      expect(groups).toHaveLength(2);
      expect(groups[0]).toHaveTextContent('تعداد کل: ۲');
      expect(groups[1]).toHaveTextContent('تعداد کل: ۳');
      expect(screen.getAllByText('نیاز کل محصول: ۵')).toHaveLength(1);
      expect(screen.getAllByText('کسری: ۰')).toHaveLength(1);
      const name = 'بررسی موجودی محصول در انبار';
      expect(groups[0].id).not.toBe(groups[1].id);
      for (const group of groups) {
        const link = within(group).getByRole('link', { name });
        const url = new URL(link.getAttribute('href')!, 'https://portal.test');
        expect(url.pathname).toBe('/inventory');
        expect(Object.fromEntries(url.searchParams)).toEqual({
          productId,
          ctx: pageContext(supplier),
          pickingFocus: expect.any(String),
        });
        expect(link).toHaveAttribute('referrerpolicy', 'no-referrer');
      }

      for (const roles of [['ORGANIZATION_ADMIN'], ['SUPPLIER', 'AUDITOR'], ['OPERATOR']]) {
        rerender(
          await ordersView(props, {
            ...supplier,
            accessToken: actingAccessToken(supplier.organizationId, roles),
          }),
        );
        expect(screen.queryByText(name)).toBeNull();
      }
      rerender(
        await ordersView(props, {
          ...supplier,
          organizationId: 'ORG_OTHER',
          accessToken: actingAccessToken('ORG_OTHER', ['SUPPLIER']),
        }),
      );
      expect(screen.queryByText(name)).toBeNull();
      jest.mocked(provincePageEnabled).mockReturnValueOnce(false);
      rerender(await ordersView(props, supplier));
      expect(screen.queryByText(name)).toBeNull();
      expect(screen.getByText(unknownStock)).toBeInTheDocument();
      expect(gateway).toHaveBeenCalledTimes(1);
    });

    const backToPicks = 'بازگشت به جمع اقلام سفارش‌ها';
    const stockLink = 'بررسی موجودی محصول در انبار';
    function productInventory(target: URL): InventoryScreenProps {
      const selected = target.searchParams.get('warehouse') ?? undefined;
      const warehouse = {
        id: balance.warehouseId,
        name: 'انبار نمونه',
        createdAt: ORDER.createdAt,
      };
      return {
        query: {
          warehouse: selected,
          productId: target.searchParams.get('productId')!,
          context: target.searchParams.get('ctx')!,
          pickingFocus: target.searchParams.get('pickingFocus')!,
          shipmentSide: 'origin',
          shipmentCursor: 'SHP_A',
        },
        warehouses: { kind: 'OK', data: { items: [warehouse], hasMore: false, nextCursor: null } },
        selection:
          selected === warehouse.id
            ? { warehouse: { kind: 'OK', data: warehouse }, stock: { kind: 'OK', data: complete } }
            : null,
        shipmentSides: ['origin'],
        shipments: { kind: 'OK', data: { items: [], hasMore: false, nextCursor: null } },
      };
    }

    it('returns from product stock to the exact shortage row and seller queue after reordering', async () => {
      const first = pickOrder('ORD_1', 4);
      const second = pickOrder('ORD_2', 5);
      const other = { ...second, lines: [{ ...second.lines[0], offerId: 'OFR_2' }] };
      const filters = {
        role: 'SUPPLIER',
        status: 'CONFIRMED',
        cursor: 'SUPPLIER.CONFIRMED.ORD_A.ORD_B',
      } as const;
      const query = { ...filters, context: pageContext(supplier) };
      gateway.mockResolvedValueOnce({ data: complete, correlationId: 'picking-test' });
      const { rerender, container } = render(
        await ordersView({ ...picks, query, result: page([first, other]) }, supplier),
      );
      fireEvent.click(screen.getByText(pickingTitle));
      expect(screen.getByText('کسری: ۲')).toBeInTheDocument();
      const link = screen.getAllByRole('link', { name: stockLink })[1];
      const group = link.closest('li')!.id;
      const target = new URL(link.getAttribute('href')!, 'https://portal.test');
      expect(target.href).not.toMatch(/ORD_A|ORD_B|OFR_2|CONFIRMED/);
      const inventory = productInventory(target);
      rerender(inventoryView(inventory, supplier));
      const back = href(backToPicks);
      expect(back).toBe(`${pageHref(supplier, '/orders', filters)}#${group}`);
      const warehouse = container.querySelector<HTMLAnchorElement>('a[href*="warehouse="]')!;
      expect(new URL(warehouse.href).searchParams.get('pickingFocus')).toBe(
        inventory.query.pickingFocus,
      );
      expect(href('حذف فیلتر محصول')).not.toContain('pickingFocus');
      expect(href('خروجی')).not.toContain('pickingFocus');
      expect(href('محموله‌های قبلی')).toBe(
        `${pageHref(supplier, '/inventory', { productId, side: 'origin' })}#shipments`,
      );

      const selected = productInventory(new URL(warehouse.href));
      expect(selected.query.warehouse).toBe(balance.warehouseId);
      rerender(inventoryView(selected, supplier));
      expect(href(backToPicks)).toBe(back);
      const returned = new URL(href(backToPicks), 'https://portal.test');
      rerender(
        inventoryView(
          { ...selected, selection: { ...selected.selection!, stock: { kind: 'FORBIDDEN' } } },
          supplier,
        ),
      );
      expect(screen.queryByText(backToPicks)).toBeNull();
      expect(container.querySelector('a[href*="pickingFocus"]')).toBeNull();
      const queue = orderQueueParams(Object.fromEntries(returned.searchParams), 'SUPPLIER');
      expect(queue).toEqual(filters);
      gateway.mockResolvedValueOnce({ data: complete, correlationId: 'picking-return' });
      rerender(
        await ordersView(
          { ...picks, query: { ...queue!, context: query.context }, result: page([other, first]) },
          supplier,
        ),
      );
      expect(document.getElementById(returned.hash.slice(1))).toHaveTextContent('OFR_2');
      expect(href('صفحهٔ قبل')).toBe(
        pageHref(supplier, '/orders', { ...filters, cursor: 'ORD_A' }),
      );
      expectTenantReads(supplier);
    });

    it('keeps the plain product link when the order history belongs to another queue', async () => {
      gateway.mockResolvedValueOnce({ data: complete, correlationId: 'picking-test' });
      const query = { ...picks.query, cursor: 'BUYER.all.ORD_A.ORD_B' };
      render(await ordersView({ ...picks, query }, supplier));
      fireEvent.click(screen.getByText(pickingTitle));
      expect(href(stockLink)).toBe(pageHref(supplier, '/inventory', { productId }));
    });

    it('drops invalid or foreign picking context before rendering inventory links', async () => {
      gateway.mockResolvedValueOnce({ data: complete, correlationId: 'picking-test' });
      const { rerender, container } = render(await ordersView(picks, supplier));
      fireEvent.click(screen.getByText(pickingTitle));
      const inventory = productInventory(new URL(href(stockLink), 'https://portal.test'));
      const { query } = inventory;
      rerender(inventoryView(inventory, supplier));
      expect(href(backToPicks)).toContain('/orders?role=SUPPLIER');
      const foreign = {
        ...supplier,
        organizationId: 'ORG_OTHER',
        accessToken: actingAccessToken('ORG_OTHER', ['SUPPLIER']),
      };
      for (const [session, changes] of [
        [supplier, { pickingFocus: query.pickingFocus + 'x' }],
        [supplier, { productId: productId.replace(/Z$/, 'A') }],
        [supplier, { context: pageContext(buyer) }],
        [foreign, { context: pageContext(foreign) }],
        [{ ...supplier, subject: 'USR_OTHER' }, {}],
        [{ ...supplier, csrfToken: 'rotated' }, {}],
        [{ ...supplier, accessToken: 'invalid' }, {}],
        [
          {
            ...supplier,
            accessToken: actingAccessToken(supplier.organizationId, ['SUPPLIER', 'AUDITOR']),
          },
          {},
        ],
        [null, {}],
      ] as const) {
        rerender(inventoryView({ ...inventory, query: { ...query, ...changes } }, session));
        expect(screen.queryByText(backToPicks)).toBeNull();
        expect(container.querySelector('a[href*="pickingFocus"]')).toBeNull();
        expect(href('خروجی')).toContain('side=origin');
      }
      const later = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 60 * 60 * 1000);
      try {
        rerender(inventoryView(inventory, supplier));
        expect(screen.queryByText(backToPicks)).toBeNull();
        expect(container.querySelector('a[href*="pickingFocus"]')).toBeNull();
      } finally {
        later.mockRestore();
      }
      expect(gateway).toHaveBeenCalledTimes(1);
    });

    async function followLookup(
      session: WebSession,
      role: 'BUYER' | 'SUPPLIER',
      result: ReadResult<OrderPage> = page([]),
    ): Promise<void> {
      const filters = { role, status: 'CONFIRMED', cursor: 'ORD_PREV' };
      const query = { ...filters, context: pageContext(session) };
      const { rerender } = render(
        <OrdersScreen result={result} query={query} demoMode="SIMULATED" />,
      );
      fireEvent.change(lookup(), { target: { value: ` ${id} ` } });
      const link = screen.getByRole('link', open);
      expect(link).toHaveAttribute('href', pageHref(session, `/orders/${id}`, filters));
      rerender(await followDetail(session, link));
    }

    async function followDetail(session: WebSession, link: HTMLElement): Promise<ReactNode> {
      expect(gateway).not.toHaveBeenCalled();

      jest.mocked(currentSession).mockResolvedValueOnce(session);
      const target = new URL(link.getAttribute('href') ?? '', 'http://portal.test');
      const detailPage = await OrderDetailPage({
        params: Promise.resolve({ id: target.pathname.slice('/orders/'.length) }),
        searchParams: Promise.resolve(Object.fromEntries(target.searchParams)),
      });
      const [[request]] = gateway.mock.calls;
      expect(request.path).toBe(`/v1/orders/${id}`);
      expectTenantReads(session);
      const { children } = detailPage.props as { children: ReactNode };
      return children;
    }

    function expectTenantReads(session: WebSession): void {
      for (const [read] of gateway.mock.calls) {
        expect(read.method ?? 'GET').toBe('GET');
        expect(credentialHeaders(read.credential)).toEqual({
          authorization: `Bearer ${session.accessToken}`,
          'x-organization-id': session.organizationId,
        });
      }
    }

    function href(name: string): string {
      return screen.getByRole('link', { name }).getAttribute('href') ?? '';
    }

    async function visitQueue(
      session: WebSession,
      href: string,
      expected: string,
      items: Order[],
      nextCursor: string | null = null,
    ): Promise<void> {
      const target = new URL(href, 'http://portal.test');
      expect(target.pathname).toBe('/orders');
      jest.mocked(currentSession).mockResolvedValueOnce(session);
      gateway
        .mockClear()
        .mockResolvedValueOnce({ data: { items, nextCursor }, correlationId: 'orders-test' })
        .mockResolvedValueOnce(disclosure);
      const route = await OrdersPage({
        searchParams: Promise.resolve(Object.fromEntries(target.searchParams)),
      });
      expect(gateway).toHaveBeenCalledTimes(2);
      expect(gateway.mock.calls[0][0].path).toBe(`/v1/orders?${expected}`);
      expect(gateway.mock.calls[1][0].path).toBe('/v1/wallets/provider/disclosure');
      expectTenantReads(session);
      const { children } = route.props as { children: ReactNode };
      cleanup();
      render(<>{children}</>);
    }

    it.each([
      { session: buyer, role: 'BUYER', status: ORDER.status },
      { session: supplier, role: 'SUPPLIER', status: undefined },
    ] as const)(
      'walks three $role pages, opens an order, then walks back from the now empty last page',
      async ({ session, role, status }) => {
        const first = { ...ORDER, id: 'ORD_01K0123456789ABCDEFGHJKMNA' };
        const second = { ...ORDER, id: 'ORD_01K0123456789ABCDEFGHJKMNB' };
        const third = { ...ORDER, id };
        const start = pageHref(session, '/orders', { role, status });
        const list = `role=${role}&limit=${ORDERS_PER_PAGE}${status ? `&status=${status}` : ''}`;
        await visitQueue(session, start, list, [first], first.id);
        expect(screen.queryByRole('link', { name: 'صفحهٔ قبل' })).toBeNull();
        const middle = href('صفحهٔ بعد');
        expect(middle).toBe(pageHref(session, '/orders', { role, status, cursor: first.id }));
        await visitQueue(session, middle, `${list}&cursor=${first.id}`, [second], second.id);
        expect(href('صفحهٔ قبل')).toBe(start);
        const last = href('صفحهٔ بعد');
        await visitQueue(session, last, `${list}&cursor=${second.id}`, [third]);
        expect(href('صفحهٔ قبل')).toBe(middle);
        expect(screen.queryByRole('link', { name: 'صفحهٔ بعد' })).toBeNull();
        const other = role === 'BUYER' ? 'SUPPLIER' : 'BUYER';
        expect(href(ORDER_LIST_ROLE_LABELS[other])).toBe(
          pageHref(session, '/orders', { role: other }),
        );
        const filters = within(screen.getByRole('navigation', { name: 'فیلتر وضعیت سفارش' }));
        expect(filters.getByRole('link', { name: 'تکمیل‌شده' })).toHaveAttribute(
          'href',
          pageHref(session, '/orders', { role, status: 'COMPLETED' }),
        );

        gateway
          .mockClear()
          .mockResolvedValueOnce({ data: third, correlationId: 'order-test' })
          .mockResolvedValueOnce({
            data: { items: [], nextCursor: null },
            correlationId: 'returns-test',
          })
          .mockResolvedValueOnce(disclosure);
        const detail = await followDetail(
          session,
          screen.getByRole('link', { name: `سفارش ${id}` }),
        );
        cleanup();
        render(<>{detail}</>);
        expect(formsOffered()).toEqual([]);
        const back = href('بازگشت به فهرست سفارش‌ها');
        expect(back).toBe(last);
        await visitQueue(session, back, `${list}&cursor=${second.id}`, []);
        expect(screen.getByText('در این صفحه سفارشی نیست')).toBeVisible();
        expect(href('بازگشت به صفحهٔ اول')).toBe(start);
        expect(screen.queryByRole('link', { name: 'صفحهٔ بعد' })).toBeNull();
        await visitQueue(
          session,
          href('صفحهٔ قبل'),
          `${list}&cursor=${first.id}`,
          [second],
          second.id,
        );
        expect(screen.getByText(second.id)).toBeVisible();
        expect(href('صفحهٔ بعد')).toBe(last);
        await visitQueue(session, href('صفحهٔ قبل'), list, [first], first.id);
        expect(screen.getByText(first.id)).toBeVisible();
        expect(screen.queryByRole('link', { name: 'صفحهٔ قبل' })).toBeNull();
      },
    );

    const filteredQueue = { role: 'BUYER', status: 'CONFIRMED' } as const;
    const position = 'BUYER.CONFIRMED.ORD_A.ORD_B';

    it('keeps the latest 16 cursors and labels a jump beyond them as a return to the first page', async () => {
      const ids = Array.from({ length: 17 }, (_, i) => `ORD_${i}`);
      const list = `role=BUYER&limit=${ORDERS_PER_PAGE}&status=CONFIRMED`;
      const cursor = `BUYER.CONFIRMED.${ids.slice(0, -1).join('.')}`;
      const order = { ...ORDER, id, status: 'CONFIRMED', fulfilledAt: null };
      await visitQueue(
        buyer,
        pageHref(buyer, '/orders', { ...filteredQueue, cursor }),
        `${list}&cursor=ORD_15`,
        [order],
        'ORD_16',
      );
      let target = href('صفحهٔ بعد');
      expect(target).not.toContain('ORD_0');
      for (let i = ids.length - 1; i > 0; i--) {
        await visitQueue(buyer, target, `${list}&cursor=${ids[i]}`, [order]);
        if (i > 1) target = href('صفحهٔ قبل');
      }
      expect(screen.queryByRole('link', { name: 'صفحهٔ قبل' })).toBeNull();
      expect(href('بازگشت به صفحهٔ اول')).toBe(pageHref(buyer, '/orders', filteredQueue));
      await visitQueue(buyer, target, `${list}&cursor=ORD_1`, []);
      expect(screen.queryByRole('link', { name: 'صفحهٔ قبل' })).toBeNull();
      expect(href('بازگشت به صفحهٔ اول')).toBe(pageHref(buyer, '/orders', filteredQueue));
    });

    it.each([
      ['different side', 'SUPPLIER.CONFIRMED.ORD_A.ORD_B'],
      ['different filter', 'BUYER.all.ORD_A.ORD_B'],
      ['missing hop', 'BUYER.CONFIRMED.ORD_A..ORD_B'],
      ['repeated truncation marker', 'BUYER.CONFIRMED.~~ORD_A.ORD_B'],
      ['duplicate', 'BUYER.CONFIRMED.ORD_A.ORD_A'],
      ['extra query', `${position}&role=SUPPLIER`],
      ['oversized hop', `${position}.${'a'.repeat(65)}`],
      [
        'too many hops',
        `BUYER.CONFIRMED.${Array.from({ length: 17 }, (_, i) => `ORD_${i}`).join('.')}`,
      ],
    ])(
      'discards the entire queue history on a %s before listing or opening an order',
      async (_, cursor) => {
        await visitQueue(
          buyer,
          pageHref(buyer, '/orders', { ...filteredQueue, cursor }),
          `role=BUYER&limit=${ORDERS_PER_PAGE}&status=CONFIRMED`,
          [{ ...ORDER, id, status: 'CONFIRMED', fulfilledAt: null }],
        );
        expect(screen.queryByRole('navigation', { name: 'صفحه‌بندی سفارش‌ها' })).toBeNull();
        expect(screen.getByRole('link', { name: `سفارش ${id}` })).toHaveAttribute(
          'href',
          pageHref(buyer, `/orders/${id}`, filteredQueue),
        );
      },
    );

    it.each(['ORD_A', 'ORD_B', 'ORD_C&status=FAILED', '//other.test'])(
      'keeps the previous page when the service offers an unsafe or cyclic next cursor %s',
      async (nextCursor) => {
        await visitQueue(
          buyer,
          pageHref(buyer, '/orders', { ...filteredQueue, cursor: position }),
          `role=BUYER&limit=${ORDERS_PER_PAGE}&status=CONFIRMED&cursor=ORD_B`,
          [],
          nextCursor,
        );
        expect(screen.getByRole('link', { name: 'صفحهٔ قبل' })).toHaveAttribute(
          'href',
          pageHref(buyer, '/orders', { ...filteredQueue, cursor: 'ORD_A' }),
        );
        expect(screen.queryByRole('link', { name: 'صفحهٔ بعد' })).toBeNull();
      },
    );

    it('refuses another organization’s queue history before any read', async () => {
      const target = pageHref(buyer, '/orders', { ...filteredQueue, cursor: position });
      jest.mocked(currentSession).mockResolvedValueOnce(supplier);
      const { searchParams } = new URL(target, 'http://portal.test');
      const route = await OrdersPage({
        searchParams: Promise.resolve(Object.fromEntries(searchParams)),
      });
      expect(gateway).not.toHaveBeenCalled();
      const { children } = route.props as { children: ReactNode };
      render(<>{children}</>);
      expect(screen.getByRole('link', { name: 'بازگشت به فهرست سفارش‌ها' })).toHaveAttribute(
        'href',
        '/orders',
      );
      expect(screen.queryByRole('navigation', { name: 'صفحه‌بندی سفارش‌ها' })).toBeNull();
    });

    it('waits for cancellation, then compares each line at current prices without replaying checkout', async () => {
      const first = ORDER.lines[0];
      const second = {
        ...first,
        id: 'OLN_2',
        productId: 'PRD_2',
        productName: 'تسمه دینام',
        offerId: 'OFR_2',
        quantity: 3,
        lineTotalMinor: '135000000',
      };
      const held: Order = {
        ...ORDER,
        id,
        supplierOrganizationId: 'ORG-SELLER',
        status: 'FUNDS_HELD',
        confirmedAt: null,
        fulfilledAt: null,
        lines: [first, second],
        totalAmountMinor: '225000000',
        availableActions: ['CANCEL'],
      };
      async function view(order: Order): Promise<void> {
        cleanup();
        gateway
          .mockClear()
          .mockResolvedValueOnce({ data: order, correlationId: 'order-test' })
          .mockResolvedValueOnce({
            data: { items: [], nextCursor: null },
            correlationId: 'returns-test',
          })
          .mockResolvedValueOnce(disclosure);
        await followLookup(buyer, 'BUYER');
      }

      await view(held);
      const cancel = screen.getByRole<HTMLFormElement>('form', { name: 'لغو سفارش' });
      const reason = 'تعداد مورد نیاز تغییر کرده است';
      fireEvent.change(within(cancel).getByRole('textbox'), { target: { value: reason } });
      const acknowledgement = within(cancel).getByRole('checkbox');
      expect(acknowledgement).toBeRequired();
      expect(acknowledgement).not.toBeChecked();
      fireEvent.click(acknowledgement);
      const cancellation = new FormData(cancel);
      jest.mocked(currentSession).mockResolvedValueOnce(buyer);
      gateway.mockResolvedValueOnce(disclosure);
      jest.mocked(issueOrderCommand).mockResolvedValueOnce({
        kind: 'CREATED',
        data: { id },
        correlationId: 'cancel-test',
      });
      await expect(submitOrderCommand(id, IDLE_ORDER_COMMAND_FORM, cancellation)).rejects.toThrow(
        'NEXT_REDIRECT',
      );
      expect(issueOrderCommand).toHaveBeenCalledWith(
        buyer,
        id,
        { command: 'CANCEL', body: { reason } },
        cancellation.get(SUBMISSION_FIELD),
      );

      const pending: Order = {
        ...held,
        status: 'CANCELLING',
        cancellationReason: reason,
        availableActions: [],
      };
      await view(pending);
      const compare = { name: /مقایسهٔ پیشنهادهای فعلی/ };
      expect(screen.queryByRole('link', compare)).toBeNull();
      await view({ ...pending, status: 'CANCELLED', cancelledAt: '2026-09-20T08:00:00.000Z' });
      expect(formsOffered()).toEqual([]);
      expect(screen.getByText(/برای خرید دوباره/)).toBeVisible();
      const links = screen.getAllByRole<HTMLAnchorElement>('link', compare);
      expect(links).toHaveLength(held.lines.length);
      held.lines.forEach((line, index) => {
        expect(links[index]).toHaveAccessibleName(expect.stringContaining(line.productId));
        expect(links[index]).toHaveAttribute('referrerpolicy', 'no-referrer');
        expect(links[index]).toHaveAttribute(
          'href',
          pageHref(buyer, `/marketplace/${line.productId}`, {
            sort: 'PRICE_ASC',
            quantity: String(line.quantity),
          }),
        );
        expect(links[index].closest('tr')).toHaveTextContent(formatMoney(line.lineTotalMinor));
      });

      const target = new URL(links[1].href);
      async function followComparison(session: WebSession): Promise<void> {
        jest.mocked(currentSession).mockResolvedValueOnce(session);
        const offers = await ProductOffersPage({
          params: Promise.resolve({ productId: target.pathname.slice('/marketplace/'.length) }),
          searchParams: Promise.resolve(Object.fromEntries(target.searchParams)),
        });
        cleanup();
        render(<>{(offers.props as { children: ReactNode }).children}</>);
      }
      gateway.mockClear();
      await followComparison(supplier);
      expect(gateway).not.toHaveBeenCalled();
      expect(screen.getByText(/این پیوند برای سازمان فعلی معتبر نیست/)).toBeVisible();
      expect(document.getElementsByName(SUBMISSION_FIELD)).toHaveLength(0);

      const repriced: Offer = {
        id: second.offerId,
        productId: second.productId,
        supplierOrganizationId: held.supplierOrganizationId,
        unitPriceMinor: '73000',
        currency: 'IRR',
        availableQuantity: 6,
        leadTimeDays: 5,
        minimumQuantity: 1,
        version: 7,
        supplierQualification: 'QUALIFIED',
      };
      const product = {
        id: second.productId,
        sku: 'SKU-2',
        name: second.productName,
        category: 'PARTS',
        kind: 'GOOD',
        unit: 'عدد',
      };
      const seller = {
        id: 'SUP_1',
        organizationId: held.supplierOrganizationId,
        displayName: 'بازرگانی البرز',
        status: 'ACTIVE',
        capabilities: ['GOODS_SUPPLY'],
        qualifiedFor: ['GOODS_SUPPLY'],
        registeredAt: '2026-08-01T08:00:00.000Z',
      };
      gateway
        .mockResolvedValueOnce({ data: product, correlationId: 'product' })
        .mockResolvedValueOnce({ data: { items: [repriced] }, correlationId: 'offers' })
        .mockResolvedValueOnce(disclosure)
        .mockResolvedValueOnce({
          data: { items: [seller], nextCursor: null, hasMore: false },
          correlationId: 'directory',
        });
      await followComparison(buyer);
      const path = `/v1/products/${second.productId}`;
      expect(gateway.mock.calls.slice(0, 2).map(([read]) => read.path)).toEqual([
        path,
        `${path}/offers?sort=PRICE_ASC`,
      ]);
      const form = screen.getByRole<HTMLFormElement>('form', { name: 'ثبت سفارش' });
      expect(screen.getByText(/پولی جابه‌جا نمی‌شود/)).toBeVisible();
      const onSubmit = jest.fn();
      form.addEventListener('submit', onSubmit);
      const submit = within(form).getByRole('button', { name: 'ثبت سفارش' });
      expect(within(form).getByRole('textbox')).toHaveValue('3');
      expect(within(form).getByRole('combobox')).toHaveValue('');
      expect(submit).toBeDisabled();
      fireEvent.click(within(screen.getByRole('table')).getByRole('button'));
      expect(within(form).getByRole('combobox')).toHaveValue(second.offerId);
      expect(form).toHaveTextContent(formatMoney(219000n));
      expect(form).not.toHaveTextContent(formatMoney(second.unitPriceMinor));
      const fields = new FormData(form);
      expect(fields.get(CSRF_FIELD)).toBe(buyer.csrfToken);
      expect(fields.get(SUBMISSION_FIELD)).not.toBe(cancellation.get(SUBMISSION_FIELD));
      expect(isBoundSubmissionId(fields.get(SUBMISSION_FIELD), buyer)).toBe(true);
      expect(isBoundSubmissionId(fields.get(SUBMISSION_FIELD), supplier)).toBe(false);
      const stamp = drawnOffer(buyer, fields.get(offerStampField(second.offerId)), second.offerId);
      expect(matchesPlacementTerms(buyer, stamp!, repriced)).toBe(true);
      expect(
        matchesPlacementTerms(buyer, stamp!, {
          ...repriced,
          unitPriceMinor: second.unitPriceMinor,
        }),
      ).toBe(false);
      expect(submit).toBeEnabled();
      expect(onSubmit).not.toHaveBeenCalled();
      expect(submitPlaceOrder).not.toHaveBeenCalled();
      expect(issueOrderCommand).toHaveBeenCalledTimes(1);
      expectTenantReads(buyer);
    });

    it('pairs each supplier confirmation with its own recorded same-name parts and amounts', () => {
      const first = ORDER.lines[0];
      const second = {
        ...first,
        id: 'OLN_2',
        productId: 'PRD_2',
        offerId: 'OFR_7',
        quantity: 3,
        lineTotalMinor: '135000000',
      };
      const third = {
        ...first,
        id: 'OLN_3',
        offerId: 'OFR_8',
        quantity: 12,
        unitPriceMinor: '40000000',
        lineTotalMinor: '480000000',
      };
      const held: Order = {
        ...ORDER,
        status: 'FUNDS_HELD',
        confirmedAt: null,
        fulfilledAt: null,
        availableActions: ['CONFIRM'],
      };
      const filters = { role: 'SUPPLIER', status: held.status, cursor: 'ORD_PREV' } as const;
      render(
        <OrdersScreen
          demoMode="UNKNOWN"
          result={page([
            { ...held, lines: [first, second], totalAmountMinor: '225000000' },
            { ...held, id, lines: [third], totalAmountMinor: third.lineTotalMinor },
          ])}
          query={{ ...filters, context: pageContext(supplier) }}
        />,
      );

      function review(orderId: string): HTMLElement[] {
        const title = screen.getByRole('link', { name: `سفارش ${orderId}` });
        const row = within(title.closest('li')!);
        const summary = row.getByText('بررسی اقلام پیش از پذیرش سفارش', { selector: 'summary' });
        expect(summary).toHaveAccessibleDescription(`سفارش ${orderId}`);
        const confirm = row.getByRole('link', { name: 'پذیرش سفارش' });
        expect(confirm).toHaveAccessibleDescription(`سفارش ${orderId}`);
        expect(confirm).toHaveAttribute(
          'href',
          `${pageHref(supplier, `/orders/${orderId}`, filters)}#command-CONFIRM`,
        );
        return within(summary.closest('details')!).getAllByRole('listitem');
      }

      const one = review(held.id);
      const two = review(id);
      expect(one).toHaveLength(2);
      expect(two).toHaveLength(1);
      expectLine(one[0]!, first, '۲', '۹۰٬۰۰۰٬۰۰۰ ریال');
      expectLine(one[1]!, second, '۳', '۱۳۵٬۰۰۰٬۰۰۰ ریال');
      expectLine(two[0]!, third, '۱۲', '۴۸۰٬۰۰۰٬۰۰۰ ریال');
      expect(screen.getByText(/نمایش مبلغ به معنی تأیید پرداخت نیست/)).toBeVisible();
      expect(screen.queryByText('فهرست اقلام برای ارسال')).toBeNull();
      expect(screen.queryByRole('link', { name: 'ثبت تحویل' })).toBeNull();
      expect(document.querySelector('form')).toBeNull();
    });

    it('checks a multi-line delivery before explicit receipt or dispute on the same queue page', async () => {
      const first = ORDER.lines[0];
      const second = {
        ...first,
        id: 'OLN_2',
        productName: 'تسمه دینام',
        productId: 'PRD_2',
        offerId: 'OFR_2',
        quantity: 12,
        lineTotalMinor: '540000000',
      };
      const delivery: Order = {
        ...ORDER,
        id,
        lines: [first, second],
        totalAmountMinor: '630000000',
        availableActions: ['CONFIRM_RECEIPT', 'RAISE_DISPUTE'],
      };
      const filters = { role: 'BUYER', status: delivery.status, cursor: 'ORD_PREV' } as const;
      const { rerender } = render(
        <OrdersScreen
          demoMode="SIMULATED"
          result={page([ORDER, delivery])}
          query={{ ...filters, context: pageContext(buyer) }}
        />,
      );
      const title = screen.getByRole('link', { name: `سفارش ${id}` });
      const row = within(title.closest('li')!);
      const summary = row.getByText('مقایسهٔ اقلام دریافتی با سفارش', { selector: 'summary' });
      expect(summary).toHaveAccessibleDescription(`سفارش ${id}`);
      const items = within(summary.closest('details')!).getAllByRole('listitem');
      expect(items).toHaveLength(2);
      expectLine(items[0]!, first, '۲');
      expectLine(items[1]!, second, '۱۲');
      expect(screen.getAllByText(first.productName)).toHaveLength(1);
      expect(document.querySelector('form')).toBeNull();
      const detailHref = pageHref(buyer, `/orders/${id}`, filters);
      const confirm = row.getByRole('link', { name: 'تأیید دریافت' });
      const dispute = row.getByRole('link', { name: 'ثبت اختلاف' });
      expect(confirm).toHaveAttribute('href', `${detailHref}#command-CONFIRM_RECEIPT`);
      expect(dispute).toHaveAttribute('href', `${detailHref}#command-RAISE_DISPUTE`);
      expect(row.queryByText(/در جزئیات سفارش: ثبت اختلاف/)).toBeNull();

      gateway
        .mockResolvedValueOnce({ data: delivery, correlationId: 'order-test' })
        .mockResolvedValueOnce({
          data: { items: [], nextCursor: null },
          correlationId: 'returns-test',
        })
        .mockResolvedValueOnce(disclosure);
      rerender(await followDetail(buyer, confirm));
      expect(screen.getByRole('link', { name: 'بازگشت به فهرست سفارش‌ها' })).toHaveAttribute(
        'href',
        pageHref(buyer, '/orders', filters),
      );
      const receipt = screen.getByRole<HTMLFormElement>('form', { name: 'تأیید دریافت' });
      const issue = screen.getByRole<HTMLFormElement>('form', { name: 'ثبت اختلاف' });
      expect(document.getElementById('command-CONFIRM_RECEIPT')?.closest('form')).toBe(receipt);
      expect(document.getElementById('command-RAISE_DISPUTE')?.closest('form')).toBe(issue);
      expect(within(issue).getByRole('textbox', { name: /دلیل اختلاف/ })).toBeRequired();
      const ack = within(receipt).getByRole('checkbox');
      expect(ack).toBeRequired();
      expect(ack).not.toBeChecked();
      expect(receipt.checkValidity()).toBe(false);
      fireEvent.click(ack);
      expect(receipt.checkValidity()).toBe(true);
      const fields = new FormData(receipt);
      expect(fields.get('acknowledge')).toBe('yes');
      expect(fields.get('command')).toBe('CONFIRM_RECEIPT');
      expect(fields.get(CSRF_FIELD)).toBe(CSRF);
      expect(isBoundSubmissionId(fields.get(SUBMISSION_FIELD), buyer)).toBe(true);
      expect(fields.get('orderQueue')).toBeTruthy();
      const disputeFields = new FormData(issue);
      expect(disputeFields.get('orderQueue')).toBe(fields.get('orderQueue'));
      expect(disputeFields.get('command')).toBe('RAISE_DISPUTE');
      expect(disputeFields.get(CSRF_FIELD)).toBe(CSRF);
      expect(isBoundSubmissionId(disputeFields.get(SUBMISSION_FIELD), buyer)).toBe(true);
      expect(disputeFields.get(SUBMISSION_FIELD)).not.toBe(fields.get(SUBMISSION_FIELD));
    });

    it.each([
      { role: 'BUYER', result: page([]) },
      { role: 'SUPPLIER', result: page([]) },
      { role: 'BUYER', result: unavailable },
      { role: 'SUPPLIER', result: unavailable },
    ] as const)(
      'opens a known dispatched order from the $role queue ($result.kind) with only authorized controls',
      async ({ role, result }) => {
        const session = role === 'BUYER' ? buyer : supplier;
        const availableActions = role === 'BUYER' ? ['CONFIRM_RECEIPT', 'RAISE_DISPUTE'] : [];
        gateway
          .mockResolvedValueOnce({
            data: { ...ORDER, id, availableActions },
            correlationId: 'order-test',
          })
          .mockResolvedValueOnce({
            data: { items: [], nextCursor: null },
            correlationId: 'returns-test',
          })
          .mockResolvedValueOnce(disclosure);
        await followLookup(session, role, result);
        expect(screen.getByText(id)).toBeVisible();
        expect(screen.getByRole('link', { name: 'بازگشت به فهرست سفارش‌ها' })).toHaveAttribute(
          'href',
          pageHref(session, '/orders', { role, status: 'CONFIRMED', cursor: 'ORD_PREV' }),
        );
        if (role === 'SUPPLIER') {
          expect(formsOffered()).toEqual([]);
          return;
        }
        const receipt = screen.getByRole<HTMLFormElement>('form', { name: 'تأیید دریافت' });
        const acknowledgment = within(receipt).getByRole('checkbox');
        expect(acknowledgment).toBeRequired();
        expect(acknowledgment).not.toBeChecked();
        const form = new FormData(receipt);
        expect(form.get(CSRF_FIELD)).toBe(CSRF);
        expect(isBoundSubmissionId(form.get(SUBMISSION_FIELD), buyer)).toBe(true);
        expect(isBoundSubmissionId(form.get(SUBMISSION_FIELD), supplier)).toBe(false);
        expect(form.get('orderQueue')).toBeTruthy();
        expect(form.get('command')).toBe('CONFIRM_RECEIPT');
      },
    );

    function replaceActionableQueue(result: ReadResult<OrderPage>): void {
      const query = { role: 'BUYER', context: pageContext(buyer) } as const;
      const actionable = page([{ ...ORDER, availableActions: ['CONFIRM_RECEIPT'] }]);
      const { rerender } = render(
        <OrdersScreen result={actionable} query={query} demoMode="SIMULATED" />,
      );
      expect(screen.getByRole('link', { name: 'تأیید دریافت' })).toBeVisible();
      fireEvent.change(lookup(), { target: { value: id } });
      expect(screen.getByRole('link', open)).toBeVisible();

      rerender(<OrdersScreen result={result} query={query} demoMode="SIMULATED" />);
      expect(screen.queryByRole('link', { name: 'تأیید دریافت' })).toBeNull();
      expect(document.body).not.toHaveTextContent(ORDER.id);
      expect(document.body).not.toHaveTextContent(
        formatOrderAmount(ORDER.totalAmountMinor, ORDER.currency),
      );
    }

    it('keeps only the validated lookup during a queue outage', () => {
      replaceActionableQueue(unavailable);
      expect(screen.getByText(unavailable.correlationId)).toBeVisible();
      expect(screen.getByText('حالت نمایشی')).toBeVisible();
      expect(lookup()).toHaveValue(id);
      expect(screen.getByRole('link', open)).toHaveAttribute(
        'href',
        pageHref(buyer, `/orders/${id}`, { role: 'BUYER' }),
      );
      fireEvent.change(lookup(), { target: { value: `${id}?ctx=other` } });
      fireEvent.keyDown(lookup(), { key: 'Enter' });
      expect(lookup()).toHaveAttribute('aria-invalid', 'true');
      expect(screen.getByText('شناسهٔ سفارش معتبر نیست.')).toBeVisible();
      expect(screen.queryByRole('link', open)).toBeNull();
      expect(gateway).not.toHaveBeenCalled();
    });

    it.each([
      { kind: 'FORBIDDEN' },
      { kind: 'NOT_FOUND' },
      { ...unavailable, status: 401 },
      { ...unavailable, status: 400 },
      { kind: 'MALFORMED', correlationId: 'queue-mismatch' },
    ] as const)('removes the lookup and stale actions on %j', (result) => {
      replaceActionableQueue(result);
      expect(screen.queryByRole('textbox', { name: 'شناسهٔ سفارش' })).toBeNull();
      expect(screen.queryByRole('link', open)).toBeNull();
      expect(screen.queryByRole('button', open)).toBeNull();
      expect(gateway).not.toHaveBeenCalled();
    });

    it.each([page([]), unavailable])('clears lookup across organizations ($kind)', (result) => {
      const queue = (session: WebSession) => (
        <OrdersScreen
          result={result}
          query={{ role: 'BUYER', context: pageContext(session) }}
          demoMode="REAL"
        />
      );
      const { rerender } = render(queue(buyer));
      fireEvent.change(lookup(), { target: { value: id } });
      expect(screen.getByRole('link', open)).toBeVisible();
      rerender(queue(supplier));
      expect(lookup()).toHaveValue('');
      expect(screen.queryByRole('link', open)).toBeNull();
      fireEvent.click(screen.getByRole('button', open));
      expect(lookup()).toHaveAttribute('aria-invalid', 'true');
      expect(gateway).not.toHaveBeenCalled();
    });

    it.each([
      '',
      'ORD_1',
      id.replace('ORD_', 'OFR_'),
      id.replace('K', 'I'),
      `${id}0`,
      `${id}/..`,
      `${id}?ctx=other`,
    ])('rejects malformed input %j without leaving the previous link active', (value) => {
      render(
        <OrdersScreen
          result={page([ORDER])}
          query={{ role: 'BUYER', context: TEST_CONTEXT }}
          demoMode="REAL"
        />,
      );
      fireEvent.change(lookup(), { target: { value: id } });
      expect(screen.getByRole('link', open)).toBeVisible();
      fireEvent.change(lookup(), { target: { value } });
      fireEvent.keyDown(lookup(), { key: 'Enter' });
      expect(lookup()).toHaveAttribute('aria-invalid', 'true');
      expect(screen.queryByRole('link', open)).toBeNull();
      expect(gateway).not.toHaveBeenCalled();
    });

    it.each([
      { response: 'absent', queue: page([]) },
      { response: 'misrouted', queue: page([]) },
      { response: 'absent', queue: unavailable },
      { response: 'misrouted', queue: unavailable },
    ])('conceals $response foreign orders ($queue.kind)', async ({ response, queue }) => {
      if (response === 'absent') {
        gateway.mockRejectedValueOnce(new GatewayRequestError(404, 'missing-test'));
      } else {
        gateway.mockResolvedValueOnce({
          data: {
            ...ORDER,
            id,
            buyerOrganizationId: 'ORG_OTHER',
            availableActions: ['CONFIRM_RECEIPT'],
          },
          correlationId: 'misrouted-test',
        });
      }
      gateway.mockResolvedValueOnce(disclosure);
      await followLookup(buyer, 'BUYER', queue);
      expect(gateway.mock.calls.map(([read]) => read.path)).toEqual([
        `/v1/orders/${id}`,
        '/v1/wallets/provider/disclosure',
      ]);
      if (response === 'absent')
        expect(screen.getByText('سفارشی با این شناسه یافت نشد')).toBeVisible();
      expect(document.body).not.toHaveTextContent(id);
      expect(document.body).not.toHaveTextContent('فیلتر روغن');
      expect(document.body).not.toHaveTextContent(
        formatOrderAmount(ORDER.totalAmountMinor, ORDER.currency),
      );
      expect(formsOffered()).toEqual([]);
    });
  });

  function expectLine(
    item: HTMLElement,
    line: Order['lines'][number],
    quantity: string,
    amount?: string,
  ): void {
    const part = within(item);
    expect(part.getByText(line.productName, { selector: 'bdi' })).toBeVisible();
    expect(part.getByText('شناسهٔ محصول')).toHaveTextContent(`شناسهٔ محصول ${line.productId}`);
    expect(part.getByText('شناسهٔ پیشنهاد')).toHaveTextContent(`شناسهٔ پیشنهاد ${line.offerId}`);
    expect(part.getByText(`تعداد: ${quantity}`)).toBeVisible();
    if (amount) {
      expect(part.getByText(amount, { selector: 'bdi' })).toBeVisible();
    } else {
      expect(item).not.toHaveTextContent(/ریال/);
    }
  }

  it.each([
    ['BUYER', 'FUNDS_HELD', ['CONFIRM']],
    ['SUPPLIER', 'FUNDS_HELD', []],
    ['SUPPLIER', 'CONFIRMED', ['CONFIRM']],
  ] as const)('hides confirmation and its review for %s in %s with %j', (role, status, actions) => {
    render(
      <OrdersScreen
        demoMode="SIMULATED"
        result={page([{ ...ORDER, status, availableActions: [...actions] }])}
        query={{ context: TEST_CONTEXT, role }}
      />,
    );
    expect(screen.queryByRole('link', { name: 'پذیرش سفارش' })).toBeNull();
    expect(screen.queryByText('بررسی اقلام پیش از پذیرش سفارش')).toBeNull();
    expect(screen.queryByText(ORDER.lines[0].productId)).toBeNull();
    expect(screen.queryByText(ORDER.lines[0].offerId)).toBeNull();
  });

  const pickingTitle = 'جمع اقلام برای ارسال در این صفحه';

  it('totals the current supplier page by product and offer and links each share to its order', () => {
    const first = ORDER.lines[0];
    const otherOffer = { ...first, id: 'OLN_2', offerId: 'OFR_2' };
    const more = { ...first, id: 'OLN_3', quantity: 12, lineTotalMinor: '540000000' };
    const dispatch: Order = {
      ...ORDER,
      status: 'CONFIRMED',
      fulfilledAt: null,
      availableActions: ['FULFILL'],
    };
    const queue = (items: Order[], cursor?: string) => (
      <OrdersScreen
        demoMode="UNKNOWN"
        result={page(items)}
        query={{ context: TEST_CONTEXT, role: 'SUPPLIER', cursor }}
      />
    );
    const { rerender } = render(
      queue([
        { ...dispatch, lines: [first, otherOffer], totalAmountMinor: '180000000' },
        { ...dispatch, id: 'ORD_2', lines: [more], totalAmountMinor: more.lineTotalMinor },
        { ...dispatch, id: 'ORD_NO_ACTION', availableActions: [] },
        { ...ORDER, id: 'ORD_SENT', availableActions: ['FULFILL'] },
      ]),
    );
    const toggle = screen.getByText(pickingTitle, { selector: 'summary' });
    fireEvent.click(toggle);
    const summary = toggle.closest('details')!;
    const groups = within(summary).getAllByRole('listitem');
    expect(groups).toHaveLength(2);
    expect(within(summary).getAllByText(first.productName, { selector: 'bdi' })).toHaveLength(2);
    expect(groups[0]).toHaveTextContent('تعداد کل: ۱۴');
    expect(groups[0]).toHaveTextContent('شناسهٔ محصول PRD_1');
    expect(groups[0]).toHaveTextContent('شناسهٔ پیشنهاد OFR_1');
    expect(groups[1]).toHaveTextContent('تعداد کل: ۲');
    expect(groups[1]).toHaveTextContent('شناسهٔ پیشنهاد OFR_2');
    expect(within(groups[1]!).getByRole('link')).toHaveTextContent('سفارش ORD_1، تعداد: ۲');
    const shares = within(groups[0]!).getAllByRole('link');
    expect(shares).toHaveLength(2);
    expect(shares[0]).toHaveTextContent('سفارش ORD_1، تعداد: ۲');
    expect(shares[1]).toHaveTextContent('سفارش ORD_2، تعداد: ۱۲');
    for (const [index, id] of ['ORD_1', 'ORD_2'].entries()) {
      const title = screen.getByRole('link', { name: `سفارش ${id}` });
      expect(shares[index]).toHaveAttribute('href', `#${title.id}`);
    }
    expect(summary).not.toHaveTextContent(/ORD_NO_ACTION|ORD_SENT|ریال|ORG_BUYER/);
    expect(document.querySelector('form')).toBeNull();

    rerender(queue([{ ...dispatch, id: 'ORD_NEXT' }], 'ORD_SENT'));
    const next = screen.getByText(pickingTitle).closest('details')!;
    expect(next).toHaveTextContent('تعداد کل: ۲');
    expect(next).toHaveTextContent('ORD_NEXT');
    expect(next).not.toHaveTextContent(/ORD_1|ORD_2|OFR_2/);
  });

  it('keeps each supplier picking list and delivery shortcut with its own order', () => {
    const first = ORDER.lines[0];
    const dispatch: Order = {
      ...ORDER,
      status: 'CONFIRMED',
      fulfilledAt: null,
      availableActions: ['FULFILL'],
    };
    const second = {
      ...first,
      id: 'OLN_2',
      productName: 'فیلتر روغن موتور',
      productId: 'PRD_2',
      offerId: 'OFR_7',
      quantity: 3,
      lineTotalMinor: '135000000',
    };
    const third = { ...first, id: 'OLN_3', quantity: 12, lineTotalMinor: '540000000' };
    render(
      <OrdersScreen
        demoMode="UNKNOWN"
        result={page([
          { ...dispatch, lines: [first, second], totalAmountMinor: '225000000' },
          { ...dispatch, id: 'ORD_2', lines: [third], totalAmountMinor: third.lineTotalMinor },
        ])}
        query={{ context: TEST_CONTEXT, role: 'SUPPLIER' }}
      />,
    );

    function pickingSummary(id: string): HTMLElement {
      const title = screen.getByRole('link', { name: `سفارش ${id}` });
      const row = within(title.closest('li')!);
      expect(row.getByRole('link', { name: 'ثبت تحویل' })).toHaveAttribute(
        'href',
        withContext(TEST_CONTEXT, `/orders/${id}?role=SUPPLIER#command-FULFILL`),
      );
      const summary = row.getByText('فهرست اقلام برای ارسال', { selector: 'summary' });
      expect(summary).toHaveAccessibleDescription(`سفارش ${id}`);
      return summary;
    }

    const one = pickingSummary('ORD_1');
    const two = pickingSummary('ORD_2');
    expect(one.closest('details')).not.toHaveAttribute('open');
    fireEvent.click(one);
    expect(two.closest('details')).not.toHaveAttribute('open');
    fireEvent.click(two);
    const items = within(one.closest('details')!).getAllByRole('listitem');
    expect(items).toHaveLength(2);
    expectLine(items[0]!, first, '۲');
    expectLine(items[1]!, second, '۳');
    expectLine(within(two.closest('details')!).getByRole('listitem'), third, '۱۲');
    fireEvent.click(one);
    expect(one.closest('details')).not.toHaveAttribute('open');
    expect(two.closest('details')).toHaveAttribute('open');
    expect(document.querySelector('form')).toBeNull();
  });

  it.each([
    ['BUYER', 'CONFIRMED', ['FULFILL']],
    ['SUPPLIER', 'CONFIRMED', []],
    ['SUPPLIER', 'AWAITING_RECEIPT_CONFIRMATION', ['FULFILL']],
    ['SUPPLIER', 'AWAITING_RECEIPT_CONFIRMATION', ['CONFIRM_RECEIPT']],
  ] as const)('omits dispatch details for %s in %s with %j', (role, status, actions) => {
    render(
      <OrdersScreen
        demoMode="SIMULATED"
        result={page([{ ...ORDER, status, availableActions: [...actions] }])}
        query={{ context: TEST_CONTEXT, role }}
      />,
    );
    expect(screen.queryByRole('link', { name: 'ثبت تحویل' })).toBeNull();
    expect(screen.queryByText(pickingTitle)).toBeNull();
    expect(screen.queryByText('فهرست اقلام برای ارسال')).toBeNull();
    expect(screen.queryByText(ORDER.lines[0].productName)).toBeNull();
  });

  it('keeps receipt available without suggesting an unauthorized dispute', () => {
    render(
      <OrdersScreen
        demoMode="SIMULATED"
        result={page([{ ...ORDER, availableActions: ['CONFIRM_RECEIPT'] }])}
        query={{ context: TEST_CONTEXT, role: 'BUYER' }}
      />,
    );
    const row = within(screen.getByRole('link', { name: 'سفارش ORD_1' }).closest('li')!);
    expect(row.getByText(ORDER.lines[0].productName)).toBeVisible();
    expect(row.getByRole('link', { name: 'تأیید دریافت' })).toBeVisible();
    expect(row.queryByText(/اختلاف/)).toBeNull();
  });

  it.each([
    { status: 'CONFIRMED' },
    { status: 'DISPUTED' },
    { status: 'COMPLETED' },
    { openDisputeId: 'DSP_TEST' },
    { receiptConfirmedAt: '2026-09-22T08:00:00.000Z' },
  ])('does not trust stale receipt actions with %j', (state) => {
    const order: Order = {
      ...ORDER,
      ...state,
      availableActions: ['CONFIRM_RECEIPT', 'RAISE_DISPUTE'],
    };
    render(
      <OrdersScreen
        demoMode="SIMULATED"
        result={page([order])}
        query={{ context: TEST_CONTEXT, role: 'BUYER' }}
      />,
    );
    expect(document.querySelector('a[href*="#command-"], details')).toBeNull();
    expect(screen.queryByText(ORDER.lines[0].productName)).toBeNull();
  });

  it('marks the side being shown, and links to the other', () => {
    render(
      <OrdersScreen
        demoMode="REAL"
        result={page([ORDER])}
        query={{ context: TEST_CONTEXT, role: 'SUPPLIER' }}
      />,
    );
    expect(screen.getByRole('link', { current: 'page' })).toHaveTextContent('به ما داده شده');
    expect(screen.getByRole('link', { name: 'سفارش‌هایی که ثبت کرده‌ایم' })).toHaveAttribute(
      'href',
      withContext(TEST_CONTEXT, '/orders?role=BUYER'),
    );
  });

  it.each([
    ['SIMULATED', 'BUYER', ['CONFIRM', 'FULFILL']],
    ['SIMULATED', 'SUPPLIER', ['CONFIRM_RECEIPT', 'RAISE_DISPUTE']],
    ['SIMULATED', 'BUYER', ['RAISE_DISPUTE']],
    ['SIMULATED', 'BUYER', []],
    ['SIMULATED', 'SUPPLIER', []],
    ['REAL', 'BUYER', ['CONFIRM_RECEIPT', 'CANCEL', 'RAISE_DISPUTE']],
    ['UNKNOWN', 'BUYER', ['CONFIRM_RECEIPT', 'CANCEL', 'RAISE_DISPUTE']],
  ] as const)('withholds shortcuts in %s for %s with %j', (demoMode, role, actions) => {
    render(
      <OrdersScreen
        demoMode={demoMode}
        result={page([{ ...ORDER, availableActions: [...actions] }])}
        query={{ context: TEST_CONTEXT, role }}
      />,
    );
    expect(document.querySelector('a[href*="#command-"]')).toBeNull();
    expect(screen.queryByText(ORDER.lines[0].productName)).toBeNull();
    expect(screen.queryByText('مقایسهٔ اقلام دریافتی با سفارش')).toBeNull();
    if (role === 'SUPPLIER') expect(screen.queryByText(/ثبت اختلاف/)).toBeNull();
    expect(screen.queryByText(/پذیرش سفارش|ثبت تحویل|تأیید دریافت$|لغو سفارش/)).toBeNull();
    if (demoMode !== 'SIMULATED')
      expect(screen.getByText(/در جزئیات سفارش: ثبت اختلاف/)).toBeVisible();
  });

  it.each([
    ['REAL', 'FUNDS_HELD', 'CONFIRM', 'پذیرش سفارش'],
    ['UNKNOWN', 'CONFIRMED', 'FULFILL', 'ثبت تحویل'],
  ] as const)('keeps supplier navigation available in %s', (demoMode, status, command, name) => {
    const order = { ...ORDER, id: 'ORD_1#2?', status, availableActions: [command] };
    render(
      <OrdersScreen
        demoMode={demoMode}
        result={page([order])}
        query={{ context: TEST_CONTEXT, role: 'SUPPLIER' }}
      />,
    );
    expect(screen.getByRole('link', { name })).toHaveAttribute(
      'href',
      withContext(TEST_CONTEXT, `/orders/ORD_1%232%3F?role=SUPPLIER#command-${command}`),
    );
    expect(document.querySelector('form')).toBeNull();
  });

  describe.each([
    ['BUYER', 'این سازمان هنوز سفارشی ثبت نکرده است.'],
    ['SUPPLIER', 'هنوز سفارشی به این سازمان داده نشده است.'],
  ] as const)('empty %s list', (role, initialMessage) => {
    const query = { context: TEST_CONTEXT, role };

    it('keeps the original message on the unfiltered first page', () => {
      render(<OrdersScreen demoMode="REAL" result={page([])} query={query} />);
      const empty = within(screen.getByRole('status'));
      expect(empty.getByText('سفارشی نیست')).toBeInTheDocument();
      expect(empty.getByText(initialMessage)).toBeInTheDocument();
      expect(empty.queryByRole('link')).toBeNull();
    });

    it.each([undefined, 'COMPLETED'])('returns to page one with status %s', (status) => {
      render(
        <OrdersScreen
          demoMode="REAL"
          result={page([])}
          query={{ ...query, cursor: 'sample-cursor', status }}
        />,
      );
      const empty = within(screen.getByRole('status'));
      expect(empty.getByText('در این صفحه سفارشی نیست')).toBeInTheDocument();
      expect(empty.queryByText(initialMessage)).toBeNull();
      expect(empty.getByRole('link', { name: 'بازگشت به صفحهٔ اول' })).toHaveAttribute(
        'href',
        withContext(TEST_CONTEXT, `/orders?role=${role}${status ? '&status=COMPLETED' : ''}`),
      );
    });

    it('clears only the status on a filtered first page', () => {
      render(
        <OrdersScreen demoMode="REAL" result={page([])} query={{ ...query, status: 'FAILED' }} />,
      );
      const empty = within(screen.getByRole('status'));
      expect(empty.getByText('سفارشی با این وضعیت پیدا نشد')).toBeInTheDocument();
      expect(empty.queryByText(initialMessage)).toBeNull();
      expect(empty.getByRole('link', { name: 'حذف فیلتر وضعیت' })).toHaveAttribute(
        'href',
        withContext(TEST_CONTEXT, `/orders?role=${role}`),
      );
    });
  });

  it.each([
    [{ kind: 'FORBIDDEN' }, 'فهرست سفارش‌های این سازمان در اختیار شما نیست.'],
    [{ kind: 'NOT_FOUND' }, 'این نشست سازمان فعالی ندارد.'],
    [
      { kind: 'UNAVAILABLE', status: 503, correlationId: 'sample-unavailable' },
      'فهرست سفارش‌ها خوانده نشد. کمی بعد دوباره تلاش کنید.',
    ],
    [
      { kind: 'MALFORMED', correlationId: 'sample-malformed' },
      'فهرست سفارش‌ها خوانده نشد. کمی بعد دوباره تلاش کنید.',
    ],
  ] as const)('keeps %j separate from empty results', (result, message) => {
    render(
      <OrdersScreen
        demoMode="REAL"
        result={result}
        query={{
          context: TEST_CONTEXT,
          role: 'SUPPLIER',
          cursor: 'sample-cursor',
          status: 'FAILED',
        }}
      />,
    );
    expect(screen.getByText(message)).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /بازگشت به صفحهٔ اول|حذف فیلتر وضعیت/ })).toBeNull();
  });
});

describe('visible order stages', () => {
  const summaryName = 'تعداد سفارش‌ها در این صفحه به تفکیک وضعیت';
  const summary = () => screen.getByRole('region', { name: summaryName });

  it('links only supported buyer counts in lifecycle order and resets pagination', () => {
    const items = ['DISPUTED', 'FUNDS_HELD', 'COMPLETED', 'FUNDS_HELD', 'FUTURE_STATUS'].map(
      (status, index) => ({ ...ORDER, id: `ORD_STAGE_${index}`, status, availableActions: [] }),
    );
    render(
      <OrdersScreen
        result={{ kind: 'OK', data: { items, nextCursor: 'another-page' } }}
        query={{ context: TEST_CONTEXT, role: 'BUYER', cursor: 'prior-page' }}
        demoMode="REAL"
      />,
    );

    expect(summary()).toHaveAttribute('dir', 'rtl');
    expect(
      within(summary())
        .getAllByRole('term')
        .map((term) => term.textContent),
    ).toEqual(['وجه نگه‌داشته شد', 'تکمیل‌شده', 'در اختلاف', 'وضعیت ناشناخته']);
    const counts = within(summary()).getAllByRole('definition');
    expect(counts.map((count) => count.textContent)).toEqual([
      '۲ سفارش',
      '۱ سفارش',
      '۱ سفارش',
      '۱ سفارش',
    ]);
    const links = within(summary()).getAllByRole('link');
    expect(links.map((link) => link.getAttribute('href'))).toEqual([
      withContext(TEST_CONTEXT, '/orders?role=BUYER&status=FUNDS_HELD'),
      withContext(TEST_CONTEXT, '/orders?role=BUYER&status=COMPLETED'),
      withContext(TEST_CONTEXT, '/orders?role=BUYER&status=DISPUTED'),
    ]);
    expect(links[0]).toHaveAccessibleName(/۲ سفارش.*وجه نگه‌داشته شد/);
    expect(within(counts[3]).queryByRole('link')).toBeNull();
    expect(summary().querySelector('button, form')).toBeNull();
  });

  it('links the filtered supplier count back to the first page of the same queue', () => {
    render(
      <OrdersScreen
        result={{
          kind: 'OK',
          data: { items: [{ ...ORDER, status: 'FAILED' }], nextCursor: 'another-page' },
        }}
        query={{ context: TEST_CONTEXT, role: 'SUPPLIER', status: 'FAILED', cursor: 'prior-page' }}
        demoMode="REAL"
      />,
    );

    expect(within(summary()).getByRole('term')).toHaveTextContent('ناموفق');
    expect(within(summary()).getByRole('definition')).toHaveTextContent('۱ سفارش');
    expect(within(summary()).getByRole('link', { name: /۱ سفارش.*ناموفق/ })).toHaveAttribute(
      'href',
      withContext(TEST_CONTEXT, '/orders?role=SUPPLIER&status=FAILED'),
    );
    expect(summary().querySelector('button, form')).toBeNull();
  });

  it.each([
    { kind: 'OK', data: { items: [], nextCursor: 'another-page' } },
    { kind: 'FORBIDDEN' },
    { kind: 'NOT_FOUND' },
    { kind: 'UNAVAILABLE', status: 503, correlationId: 'sample-unavailable' },
    { kind: 'MALFORMED', correlationId: 'sample-malformed' },
  ] satisfies ReadResult<OrderPage>[])('omits the summary for %j', (result) => {
    render(
      <OrdersScreen
        result={result}
        query={{ context: TEST_CONTEXT, role: 'BUYER' }}
        demoMode="REAL"
      />,
    );

    expect(screen.queryByRole('region', { name: summaryName })).toBeNull();
  });
});

describe('an order that was just placed', () => {
  it('says it was placed and that it is not settled, claiming no payment and no acceptance', () => {
    const { container } = render(
      <OrderDetailScreen
        demoMode="REAL"
        result={ok({ ...ORDER, status: 'PENDING' })}
        csrfToken={CSRF}
        mintSubmissionId={mint}
        placed
      />,
    );
    expect(screen.getByText(/سفارش ثبت شد/)).toBeInTheDocument();
    expect(container.textContent).toMatch(/هنوز قطعی نیست/);
    expect(container.textContent).not.toMatch(/پرداخت شد|پذیرفته شد/);
  });

  it('does not describe a completed order as pending on a return to the signed placement URL', () => {
    render(
      <OrderDetailScreen
        demoMode="SIMULATED"
        result={ok({ ...ORDER, status: 'COMPLETED' })}
        csrfToken={CSRF}
        mintSubmissionId={mint}
        placed
        isBuyer
      />,
    );
    expect(screen.getByText(/سفارش ثبت شد/)).toBeInTheDocument();
    expect(screen.queryByText(/هنوز قطعی نیست/)).toBeNull();
  });

  it('says nothing of the kind on an ordinary visit', () => {
    renderDetail(ORDER);
    expect(screen.queryByText(/سفارش ثبت شد/)).toBeNull();
  });
});

describe('accessibility', () => {
  async function checkAccessibility(container: HTMLElement): Promise<void> {
    // Next links update their visibility during the asynchronous axe scan.
    await act(async () => {
      expect(await axe(container)).toHaveNoViolations();
    });
  }

  it('has no violations on the detail screen with every form a buyer can see', async () => {
    const { container } = renderDetail({
      ...ORDER,
      availableActions: ['CONFIRM_RECEIPT', 'RAISE_DISPUTE', 'CANCEL'],
    });
    await checkAccessibility(container);
  });

  it('has no violations on the dispute resolution form', async () => {
    const { container } = renderDetail({
      ...ORDER,
      status: 'DISPUTED',
      availableActions: ['RESOLVE_DISPUTE'],
    });
    await checkAccessibility(container);
  });

  it('has no violations on the list', async () => {
    const order: Order = { ...ORDER, availableActions: ['CONFIRM_RECEIPT', 'RAISE_DISPUTE'] };
    const { container } = render(
      <OrdersScreen
        demoMode="SIMULATED"
        result={{ kind: 'OK', data: { items: [order], nextCursor: null } }}
        query={{ context: TEST_CONTEXT, role: 'BUYER' }}
      />,
    );
    await checkAccessibility(container);
  });

  it('keeps the lookup accessible alongside a queue error', async () => {
    const { container } = render(
      <OrdersScreen
        demoMode="UNKNOWN"
        result={{ kind: 'UNAVAILABLE', status: 502, correlationId: 'queue-gateway' }}
        query={{ context: TEST_CONTEXT, role: 'SUPPLIER' }}
      />,
    );
    expect(screen.getByRole('textbox', { name: 'شناسهٔ سفارش' })).toBeVisible();
    await checkAccessibility(container);
  });
});

describe('order payment disclosure and pilot commands (Q-14)', () => {
  const renderUnknown = (order: Order, isBuyer = false) =>
    render(detail(order, isBuyer, 'UNKNOWN'));
  const WITHHELD = 'اقدام‌های مالی این سفارش اکنون در دسترس نیست';
  const UNKNOWN = 'وضعیت درگاه پرداخت معلوم نیست';

  it('withholds what releases money but not the dispute that stops it', () => {
    renderUnknown(
      { ...ORDER, availableActions: ['CONFIRM_RECEIPT', 'RAISE_DISPUTE', 'CANCEL'] },
      true,
    );
    expect(screen.getByRole('link', { name: 'ثبت اختلاف' })).toHaveAttribute(
      'href',
      '#command-RAISE_DISPUTE',
    );
    expect(screen.queryByRole('link', { name: /تأیید دریافت|لغو سفارش/ })).toBeNull();
    expect(screen.queryByText(/دریافت را تأیید کنید/)).toBeNull();
    const amounts = within(screen.getByRole('region', { name: 'اقلام و مبلغ' }));
    expect(amounts.getByText(UNKNOWN)).toBeInTheDocument();
    expect(amounts.getByText('فیلتر روغن')).toBeInTheDocument();
    expect(screen.queryByText('حالت نمایشی')).toBeNull();
    expect(screen.getByText(WITHHELD)).toBeInTheDocument();
    expect(formsOffered()).toEqual(['command-RAISE_DISPUTE']);
  });

  // Codex PR-361 r2: accepting and recording delivery move no money — the saga
  // only waits on — so a disclosure outage must not stop a supplier's work.
  it.each([
    ['FUNDS_HELD', 'CONFIRM'],
    ['CONFIRMED', 'FULFILL'],
  ] as const)('offers the supplier of a %s order %s, and withholds nothing', (status, command) => {
    renderUnknown({ ...ORDER, status, availableActions: [command] });
    expect(screen.getByText(UNKNOWN)).toBeInTheDocument();
    expect(screen.queryByText(WITHHELD)).toBeNull();
    expect(formsOffered()).toEqual([`command-${command}`]);
  });

  it.each([
    ['UNKNOWN', 'DISPUTED', 'RESOLVE_DISPUTE'],
    ['REAL', 'DISPUTED', 'RESOLVE_DISPUTE'],
    ['UNKNOWN', 'AWAITING_RECEIPT_CONFIRMATION', 'CONFIRM_RECEIPT'],
    ['UNKNOWN', 'CONFIRMED', 'CANCEL'],
  ] as const)('in %s withholds %s → %s, which settles or refunds', (demoMode, status, command) => {
    const order: Order = {
      ...ORDER,
      status,
      openDisputeId: status === 'DISPUTED' ? 'DSP_01JC0000000000000000000000' : null,
      availableActions: [command],
    };
    render(detail(order, false, demoMode));
    expect(screen.getByText(WITHHELD)).toBeInTheDocument();
    expect(formsOffered()).toEqual([]);
    expect(minted).toBe(0);
  });

  it('only offers financial commands in simulation and keeps dispute reporting available', () => {
    for (const demoMode of ['SIMULATED', 'REAL'] as const) {
      const { unmount } = render(
        <OrderDetailScreen
          result={ok({
            ...ORDER,
            availableActions: ['CONFIRM_RECEIPT', 'CANCEL', 'RAISE_DISPUTE'],
          })}
          csrfToken={CSRF}
          mintSubmissionId={mint}
          demoMode={demoMode}
        />,
      );
      expect(screen.queryByText(UNKNOWN)).toBeNull();
      if (demoMode === 'SIMULATED') {
        expect(screen.queryByText(WITHHELD)).toBeNull();
        expect(formsOffered()).toEqual([
          'command-CONFIRM_RECEIPT',
          'command-CANCEL',
          'command-RAISE_DISPUTE',
        ]);
      } else {
        expect(
          screen.getByText(/اقدام‌های مالی سفارش فقط در حالت نمایشی مجاز است/),
        ).toBeInTheDocument();
        expect(formsOffered()).toEqual(['command-RAISE_DISPUTE']);
      }
      unmount();
    }
  });

  it('withholds nothing when only a review is offered', () => {
    renderUnknown({ ...ORDER, status: 'COMPLETED', availableActions: ['REVIEW'] });
    expect(screen.queryByText(/اکنون در دسترس نیست/)).toBeNull();
    expect(formsOffered()).toEqual(['command-REVIEW']);
  });

  it('labels order totals even when no financial commands are available', () => {
    render(
      <OrdersScreen
        result={{ kind: 'OK', data: { items: [ORDER], nextCursor: null } }}
        query={{ context: TEST_CONTEXT, role: 'BUYER' }}
        demoMode="UNKNOWN"
      />,
    );
    const orders = within(screen.getByRole('region', { name: 'سفارش‌هایی که ثبت کرده‌ایم' }));
    expect(orders.getByText(UNKNOWN)).toBeInTheDocument();
    expect(orders.getByText(/مبلغ کل/)).toBeInTheDocument();
  });

  it('omits the amount notice on an empty list', () => {
    render(
      <OrdersScreen
        result={{ kind: 'OK', data: { items: [], nextCursor: null } }}
        query={{ context: TEST_CONTEXT, role: 'BUYER' }}
        demoMode="UNKNOWN"
      />,
    );
    expect(screen.queryByText(UNKNOWN)).toBeNull();
  });
});

describe('the order list and the order page: «حالت نمایشی» (Q-14)', () => {
  it('is drawn when the provider is simulated', () => {
    render(
      <OrdersScreen
        result={{ kind: 'OK', data: { items: [ORDER], nextCursor: null } }}
        query={{ context: TEST_CONTEXT, role: 'BUYER' }}
        demoMode="SIMULATED"
      />,
    );
    expect(screen.getByText('حالت نمایشی')).toBeInTheDocument();
  });

  it('is absent when it is not', () => {
    render(
      <OrdersScreen
        result={{ kind: 'OK', data: { items: [ORDER], nextCursor: null } }}
        query={{ context: TEST_CONTEXT, role: 'BUYER' }}
        demoMode="REAL"
      />,
    );
    expect(screen.queryByText('حالت نمایشی')).toBeNull();
  });

  it('is drawn on the order page too, and only when simulated', () => {
    const { unmount } = render(
      <OrderDetailScreen
        result={ok(ORDER)}
        csrfToken={CSRF}
        mintSubmissionId={mint}
        demoMode="SIMULATED"
      />,
    );
    expect(screen.getByText('حالت نمایشی')).toBeInTheDocument();
    unmount();
    render(
      <OrderDetailScreen
        demoMode="REAL"
        result={ok(ORDER)}
        csrfToken={CSRF}
        mintSubmissionId={mint}
      />,
    );
    expect(screen.queryByText('حالت نمایشی')).toBeNull();
  });
});
