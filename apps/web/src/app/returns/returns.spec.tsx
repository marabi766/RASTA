import { expectNotDisclosed } from '@rasta/testing';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { axe as runAxe } from 'jest-axe';
import { compile } from 'tailwindcss';

import { formatMoney } from '@/lib/format';
import {
  RETURN_CANCEL_NOT_IN_PORTAL,
  RETURN_DONE_MESSAGES,
  RETURN_ORDER_NOT_COMPLETED_NOTE,
  RETURN_REFUSAL_TEXT,
  RETURN_REMAINING_UNKNOWN_NOTE,
  RETURN_SHIPMENT_UNVERIFIED,
} from '@/lib/return-fields';
import type { ReadResult } from '@/server/assets';
import { currentSession } from '@/server/current-session';
import type { ListRefund } from '@/server/return-list-refunds';
import type {
  OrderReturnRequests,
  ReturnPage,
  ReturnRequest,
  ShipmentAssessment,
} from '@/server/returns';
import {
  AUTHORIZED,
  BUYER,
  CANCELLED,
  INSPECTED_SHIPMENT,
  LINE_A,
  LINE_B,
  ORDER_ID,
  REQUESTED,
  RETURN_ID,
} from '@/test/return-fixtures';
import { actingAccessToken } from '@/test/session-token';

import { OrderReturns } from '../orders/[id]/OrderReturns';
import { ReturnDetailScreen } from './[id]/ReturnDetailScreen';
import { ReturnCommandForm } from './ReturnCommandForm';
import { ReturnsScreen } from './ReturnsScreen';
import type { ReturnFormState } from './return-form-state';
import { bindingOf } from '@/test/unresolved-binding';
import { TEST_CONTEXT } from '@/test/page-context';

/**
 * The return screens in every state they can be in, each checked with axe:
 * the list on both sides, one request with what this viewer may do and where
 * the goods are, the returns part of an order, and every banner a form can
 * show. Only verified simulated credit, never a person's id or the service's sentence.
 */

jest.mock('./return-actions', () => ({
  submitReturnRequest: jest.fn(),
  submitReturnCommand: jest.fn(),
}));
jest.mock('@/server/current-session', () => ({ currentSession: jest.fn() }));
jest.mock('@/server/page-context', () => ({ pageContext: () => TEST_CONTEXT }));

const BINDING = bindingOf('owner-tag-A', 'session-tag-1');
const STAMP = { token: 'stamp', until: Date.now() + 50 * 60 * 1000 };
const NAMES = new Map([
  [LINE_A, 'شن و ماسه'],
  [LINE_B, 'سیمان'],
]);
const requestsOfOrder = (
  items: ReturnRequest[],
  complete = true,
): ReadResult<OrderReturnRequests> => ({
  kind: 'OK',
  data: { items, complete },
});
const page = (items: ReturnRequest[]): ReadResult<ReturnPage> => ({
  kind: 'OK',
  data: { items, nextCursor: null },
});
const UNAVAILABLE = { kind: 'UNAVAILABLE', status: 503, correlationId: 'COR-1' } as const;

// Next links update their visibility while the accessibility scan is running.
function axe(container: HTMLElement): ReturnType<typeof runAxe> {
  return act(() => runAxe(container));
}

beforeEach(() => window.sessionStorage.clear());

describe('the list', () => {
  it.each([
    [
      'the buyer’s requests, one needing action',
      page([REQUESTED, { ...CANCELLED, id: RETURN_ID.replace(/B$/, 'C') }]),
      'BUYER',
    ],
    [
      'the supplier’s, with the next page',
      { kind: 'OK', data: { items: [REQUESTED], nextCursor: 'RET_0' } },
      'SUPPLIER',
    ],
    ['none, as a buyer', page([]), 'BUYER'],
    ['none, as a supplier', page([]), 'SUPPLIER'],
    ['refused', { kind: 'FORBIDDEN' }, 'BUYER'],
    ['unavailable', UNAVAILABLE, 'BUYER'],
    ['no organization', { kind: 'NOT_FOUND' }, 'BUYER'],
  ] as const)('%s', async (_name, result, side) => {
    const { container } = render(
      <ReturnsScreen
        result={result as ReadResult<ReturnPage>}
        query={{ context: TEST_CONTEXT, side }}
        actionable={new Set([REQUESTED.id])}
      />,
    );
    expect(await axe(container)).toHaveNoViolations();
    expect(container.textContent).not.toMatch(/بازپرداخت شد|USR-/);
  });

  it('says each status in Persian and Persian digits, and cues the action', () => {
    render(
      <ReturnsScreen
        result={page([REQUESTED])}
        query={{ context: TEST_CONTEXT, side: 'SUPPLIER' }}
        actionable={new Set([RETURN_ID])}
      />,
    );
    const row = screen.getByRole('listitem');
    expect(row).toHaveTextContent('درخواست‌شده، در انتظار تصمیم تأمین‌کننده');
    expect(row).toHaveTextContent('۳ واحد');
    expect(row).toHaveTextContent('اقدامی از سوی شما لازم است');
    expect(screen.getByRole('link', { name: /درخواست‌ها از ما/ })).toHaveAttribute(
      'aria-current',
      'page',
    );
  });
});

describe('buyer refund follow-up on the current page', () => {
  const query = { context: TEST_CONTEXT, side: 'BUYER', orderId: ORDER_ID } as const;
  const resolved = (index: number): ReturnRequest => ({
    ...AUTHORIZED,
    id: `RET_${String(index).padStart(26, '0')}`,
    status: 'RESOLVED',
    resolvedAt: '2026-10-07T08:00:00.000Z',
  });
  const applied = { status: 'APPLIED', grossMinor: '200', belowReceivedValue: false } as const;
  const below = {
    status: 'APPLIED',
    grossMinor: '150',
    belowReceivedValue: true,
    settlementHref: `/settlements/STL_test?returnId=${resolved(1).id}&lookup=test#return-refund`,
  } as const;
  function pendingFor(id: string): Extract<ListRefund, { status: 'PENDING' }> {
    return {
      status: 'PENDING',
      settlementHref: `/settlements/STL_test?returnId=${id}&lookup=test#return-refund`,
    };
  }
  const recheckName = 'بررسی دوبارهٔ وضعیت بازپرداخت';
  const recheckPageName = 'بررسی دوبارهٔ وضعیت بازپرداخت‌های این صفحه';
  const nextCursor = resolved(9).id;

  // Jest stubs global CSS. Compile the rendered utilities to exercise real filter visibility.
  async function applyFilterStyles(container: HTMLElement, filter: HTMLElement): Promise<void> {
    const utilities = await compile('@tailwind utilities;');
    const style = document.createElement('style');
    style.textContent = utilities.build(Array.from(filter.closest('div')?.classList ?? []));
    container.append(style);
  }

  it('isolates 150 of 200 IRR from full credit and follow-up cases on the same page', async () => {
    const items = [resolved(1), resolved(2), resolved(3), resolved(4), REQUESTED];
    const pending = pendingFor(items[2].id);
    const unverified = {
      status: 'UNVERIFIED',
      belowReceivedValue: true,
      settlementHref: pending.settlementHref,
    } as const;
    const refunds = new Map<string, ListRefund>([
      [items[0].id, below],
      [items[1].id, applied],
      [items[2].id, pending],
      [items[3].id, unverified],
      [REQUESTED.id, below],
    ]);
    const { container } = render(
      <ReturnsScreen query={query} result={page(items)} refunds={refunds} actionable={new Set()} />,
    );
    const filter = screen.getByRole('radio', { name: /اعتبار کمتر از ارزش.*۱/ });
    const followUp = screen.getByRole('radio', { name: /پیگیری بازپرداخت.*۲/ });
    const all = screen.getByRole('radio', { name: /همهٔ بازگشت‌های این صفحه/ });
    await applyFilterStyles(container, filter);
    const rows = screen.getAllByRole('listitem');
    expect(all).toBeChecked();
    expect(rows[1]).toHaveTextContent(formatMoney('200'));
    const review = { name: 'بررسی بازپرداخت در تسویه' };
    expect(within(rows[0]).getByRole('link', review)).toHaveAttribute('href', below.settlementHref);
    fireEvent.click(filter);
    expect(screen.getAllByRole('listitem')).toEqual([rows[0]]);
    expect(rows[0]).toHaveTextContent(formatMoney('150'));
    expect(rows[0]).not.toHaveTextContent(/بدهی|طلب|مانده/);
    fireEvent.click(followUp);
    expect(screen.getAllByRole('listitem')).toEqual([rows[2], rows[3]]);
    expect(screen.getByRole('link', review)).toHaveAttribute('href', pending.settlementHref);
    expect(within(rows[3]).queryByRole('link', review)).toBeNull();
    fireEvent.click(all);
    expect(screen.getAllByRole('listitem')).toEqual(rows);
    expect(await axe(container)).toHaveNoViolations();
  });

  it('shows verified credit only on its linked return when two resolved returns share an order', () => {
    const credited = resolved(2);
    const unverified = resolved(1);
    const unverifiedRefund = { status: 'UNVERIFIED', grossMinor: below.grossMinor } as const;
    const refunds = new Map<string, ListRefund>([
      [credited.id, applied],
      [unverified.id, unverifiedRefund],
    ]);
    render(
      <ReturnsScreen
        query={query}
        result={page([unverified, credited])}
        refunds={refunds}
        actionable={new Set()}
      />,
    );

    const rows = screen.getAllByRole('listitem');
    expect(rows).toHaveLength(2);
    const [unverifiedRow, creditedRow] = rows;
    for (const [row, request] of [
      [unverifiedRow, unverified],
      [creditedRow, credited],
    ] as const) {
      expect(within(row).getByRole('link', { name: /درخواست بازگشت/ })).toHaveAttribute(
        'href',
        `/returns/${request.id}?ctx=${TEST_CONTEXT}`,
      );
      expect(row).toHaveTextContent(ORDER_ID);
    }
    expect(creditedRow).toHaveTextContent(formatMoney(applied.grossMinor));
    expect(creditedRow).toHaveTextContent('به کیف پول خریدار');
    expect(unverifiedRow).toHaveTextContent('وضعیت بازپرداخت قابل تأیید نیست.');
    expect(unverifiedRow).not.toHaveTextContent('به کیف پول خریدار');
    expect(unverifiedRow).not.toHaveTextContent(formatMoney(applied.grossMinor));
    expect(unverifiedRow).not.toHaveTextContent(formatMoney(unverifiedRefund.grossMinor));
    expect(creditedRow).not.toHaveTextContent(formatMoney(unverifiedRefund.grossMinor));
  });

  it('toggles below-value credits alone and resets the selection on navigation', async () => {
    const items = [resolved(1), resolved(2)];
    const props = {
      result: page(items),
      actionable: new Set<string>(),
      refunds: new Map<string, ListRefund>([
        [items[0].id, below],
        [items[1].id, applied],
      ]),
    };
    const { container, rerender } = render(<ReturnsScreen {...props} query={query} />);
    expect(screen.queryByText(/این صفحه موردی برای پیگیری نیست/)).toBeNull();
    const filter = screen.getByRole('checkbox', { name: /اعتبار کمتر از ارزش.*۱/ });
    await applyFilterStyles(container, filter);
    fireEvent.click(filter);
    expect(screen.getByRole('listitem')).toHaveTextContent(formatMoney('150'));
    rerender(<ReturnsScreen {...props} query={{ ...query, cursor: nextCursor }} />);
    expect(screen.getByRole('checkbox')).not.toBeChecked();
    expect(screen.getAllByRole('listitem')).toHaveLength(2);
  });

  it('keeps the page recheck and scoped detail link visible when filtering unverified refunds', async () => {
    const items = [
      resolved(1),
      resolved(2),
      REQUESTED,
      resolved(3),
      resolved(4),
      resolved(5),
      resolved(6),
    ];
    const unverified = { status: 'UNVERIFIED', grossMinor: '123456789' } as const;
    const refunds = new Map<string, ListRefund>([
      [resolved(1).id, pendingFor(resolved(1).id)],
      [resolved(2).id, applied],
      [REQUESTED.id, unverified],
      [resolved(3).id, { status: 'REJECTED' }],
      [resolved(4).id, { status: 'UNLINKED' }],
      [resolved(5).id, unverified],
      [nextCursor, unverified],
    ]);
    const props = {
      result: { kind: 'OK' as const, data: { items, nextCursor } },
      actionable: new Set([REQUESTED.id]),
      refunds,
    };
    const { container, rerender } = render(<ReturnsScreen {...props} query={query} />);
    const filter = screen.getByRole('radio', { name: /پیگیری بازپرداخت در این صفحه.*۴/ });
    const unverifiedOnly = screen.getByRole('radio', {
      name: /وضعیت بازپرداخت.*قابل تأیید نیست.*۱/,
    });
    const all = screen.getByRole('radio', { name: /همهٔ بازگشت‌های این صفحه/ });
    await applyFilterStyles(container, filter);
    const rows = screen.getAllByRole('listitem');
    expect(rows).toHaveLength(items.length);
    expect(rows[1]).toHaveTextContent(formatMoney(applied.grossMinor));
    expect(rows[2]).not.toHaveTextContent(/بازپرداخت/);
    expect(rows[6]).not.toHaveTextContent(/بازپرداخت/);
    const recheck = screen.getByRole('link', { name: recheckName });
    expect(recheck).toHaveAttribute('href', `/returns/${items[5].id}?ctx=${TEST_CONTEXT}`);
    expect(recheck).toHaveAttribute('referrerpolicy', 'no-referrer');
    expectNotDisclosed(container.innerHTML, [
      unverified.grossMinor,
      formatMoney(unverified.grossMinor),
    ]);

    fireEvent.click(filter);
    expect(filter).toBeChecked();
    expect(rows[1]).not.toBeVisible();
    const visible = screen.getAllByRole('listitem');
    expect(visible).toEqual([rows[0], rows[3], rows[4], rows[5]]);
    expect(visible[0]).toHaveTextContent('بازپرداخت در انتظار تصمیم');
    expect(visible[1]).toHaveTextContent('بازپرداخت رد شده');
    expect(visible[2]).toHaveTextContent('پروندهٔ بازپرداختی در تسویه ثبت نشده');
    expect(visible[3]).toHaveTextContent('وضعیت بازپرداخت قابل تأیید نیست');
    for (const row of visible) expect(row).not.toHaveTextContent(/ریال|کیف پول/);
    fireEvent.click(unverifiedOnly);
    expect(screen.getAllByRole('listitem')).toEqual([rows[5]]);
    expect(recheck).toBeVisible();
    expect(screen.getByRole('button', { name: recheckPageName })).toBeVisible();
    expect(rows[5]).not.toHaveTextContent(/اعتبار|تسویه|رد شده|انتظار تصمیم/);
    expect(screen.getByRole('link', { name: 'صفحهٔ بعد' })).toHaveAttribute(
      'href',
      `/returns?role=BUYER&orderId=${ORDER_ID}&cursor=${nextCursor}&ctx=${TEST_CONTEXT}`,
    );
    expect(await axe(container)).toHaveNoViolations();
    fireEvent.click(all);
    expect(screen.getAllByRole('listitem')).toEqual(rows);
    fireEvent.click(unverifiedOnly);
    rerender(<ReturnsScreen {...props} query={{ ...query, cursor: nextCursor }} />);
    expect(screen.getByRole('radio', { name: /همهٔ بازگشت‌های این صفحه/ })).toBeChecked();
    expect(screen.getAllByRole('listitem')).toHaveLength(items.length);
  });

  it('offers one reversible toggle when all follow-ups are unverified', async () => {
    const items = [resolved(1), resolved(2), resolved(3), resolved(4)];
    const refunds = new Map<string, ListRefund>([
      [items[0].id, { status: 'UNVERIFIED' }],
      [items[1].id, applied],
      [items[2].id, { status: 'UNVERIFIED' }],
    ]);
    const { container } = render(
      <ReturnsScreen query={query} result={page(items)} refunds={refunds} actionable={new Set()} />,
    );
    const filter = screen.getByRole('checkbox', { name: /وضعیت بازپرداخت.*قابل تأیید نیست.*۲/ });
    await applyFilterStyles(container, filter);
    const rows = screen.getAllByRole('listitem');
    fireEvent.click(filter);
    expect(screen.getAllByRole('listitem')).toEqual([rows[0], rows[2]]);
    expect(screen.getByRole('button', { name: recheckPageName })).toBeVisible();
    fireEvent.click(filter);
    expect(screen.getAllByRole('listitem')).toEqual(rows);
  });

  it('limits the all-applied message to this page and preserves the resolved query', () => {
    const row = resolved(1);
    render(
      <ReturnsScreen
        query={{ ...query, status: 'RESOLVED' }}
        result={{ kind: 'OK', data: { items: [row], nextCursor } }}
        actionable={new Set()}
        refunds={new Map([[row.id, applied]])}
      />,
    );
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
    expect(screen.getByText(/این صفحه موردی برای پیگیری نیست/)).toBeVisible();
    expect(screen.queryByRole('button', { name: recheckPageName })).toBeNull();
    expect(screen.getByRole('listitem')).toHaveTextContent('هیچ انتقال بانکی واقعی');
    expect(screen.getByRole('link', { name: 'صفحهٔ بعد' })).toHaveAttribute(
      'href',
      `/returns?role=BUYER&status=RESOLVED&orderId=${ORDER_ID}&cursor=${nextCursor}&ctx=${TEST_CONTEXT}`,
    );
  });

  it.each(['SUPPLIER', 'BUYER'] as const)(
    'shows no controls or credit without matching %s access',
    (side) => {
      const rows = [resolved(1), resolved(2), resolved(3)];
      const refunds = new Map<string, ListRefund>([
        [rows[0].id, below],
        [rows[1].id, pendingFor(rows[1].id)],
        [rows[2].id, { status: 'UNVERIFIED' }],
      ]);
      const { container } = render(
        <ReturnsScreen
          query={{ ...query, side }}
          result={page(rows)}
          actionable={new Set()}
          refunds={side === 'SUPPLIER' ? refunds : new Map()}
        />,
      );
      expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
      expect(screen.queryByRole('radio')).not.toBeInTheDocument();
      expect(container).not.toHaveTextContent(/بازپرداخت|پیگیری|کیف پول|ریال|اعتبار/);
      expectNotDisclosed(container.innerHTML, [below.grossMinor, formatMoney(below.grossMinor)]);
      expect(container.querySelector('a[href^="/settlements/"]')).toBeNull();
      expect(container.querySelector('[data-follow-up]')).toBeNull();
      expect(container.querySelector('[data-below-received]')).toBeNull();
      expect(container.querySelector('[data-unverified]')).toBeNull();
      expect(screen.queryByRole('link', { name: recheckName })).toBeNull();
      expect(screen.queryByRole('button', { name: recheckPageName })).toBeNull();
    },
  );
});

function renderDetail(overrides: Partial<Parameters<typeof ReturnDetailScreen>[0]> = {}) {
  return render(
    <ReturnDetailScreen
      context={TEST_CONTEXT}
      result={{ kind: 'OK', data: REQUESTED }}
      orderLinks={null}
      productNames={NAMES}
      shipments={{ kind: 'KNOWN', verified: [], unverified: 0 }}
      offered={[]}
      csrfToken="csrf"
      binding={BINDING}
      sessionMaxAgeSeconds={43_200}
      pageHref={`/returns/${RETURN_ID}`}
      {...overrides}
    />,
  );
}

describe('one request', () => {
  it('labels the recorded wallet credit as simulated', () => {
    const { container } = renderDetail({
      result: { kind: 'OK', data: { ...AUTHORIZED, status: 'RESOLVED' } },
      refund: { status: 'APPLIED', grossMinor: '8900000', receivedValueMinor: '17800000' },
    });
    expect(container.textContent).toContain('هیچ انتقال بانکی واقعی');
    expect(container.textContent).toContain('۸٬۹۰۰٬۰۰۰');
    expect(container.textContent).toContain('۱۷٬۸۰۰٬۰۰۰');
  });
  it.each([
    ['UNLINKED', 'تصمیم جداگانه'],
    ['PENDING', 'در انتظار تصمیم'],
    ['REJECTED', 'رد شده'],
    ['UNVERIFIED', 'قابل تأیید نیست'],
  ] as const)('reports %s without claiming money moved', (status, message) => {
    const { container } = renderDetail({
      result: { kind: 'OK', data: { ...AUTHORIZED, status: 'RESOLVED' } },
      refund: { status },
    });
    expect(container.textContent).toContain(message);
    expect(container.textContent).not.toContain('به کیف پول خریدار برگشت');
    expect(container.textContent).not.toContain('به قیمت خرید');
  });

  it('the supplier, offered both decisions', async () => {
    const { container } = renderDetail({
      offered: [
        { command: 'AUTHORIZE', submission: { id: 'sub_AUTHORIZEAUTHORIZEAU', replay: STAMP } },
        { command: 'REJECT', submission: { id: 'sub_REJECTREJECTREJECTR', replay: STAMP } },
      ],
    });
    expect(await screen.findByRole('form', { name: 'پذیرفتن بازگشت' })).toBeInTheDocument();
    expect(screen.getByRole('form', { name: 'رد درخواست بازگشت' })).toBeInTheDocument();
    expect(await axe(container)).toHaveNoViolations();
  });

  it('the buyer of a request not yet authorized, offered the withdrawal', async () => {
    const { container } = renderDetail({
      result: { kind: 'OK', data: REQUESTED },
      offered: [
        { command: 'CANCEL', submission: { id: 'sub_CANCELCANCELCANCELC', replay: STAMP } },
      ],
    });
    expect(await screen.findByRole('form', { name: 'لغو درخواست بازگشت' })).toBeInTheDocument();
    expect(screen.queryByText(RETURN_CANCEL_NOT_IN_PORTAL)).toBeNull();
    expect(await axe(container)).toHaveNoViolations();
  });

  it('the buyer of an authorized request, nothing known to move: no withdrawal, and why', async () => {
    const { container } = renderDetail({
      result: { kind: 'OK', data: AUTHORIZED },
      shipments: { kind: 'KNOWN', verified: [], unverified: 0 },
      cancelNotInPortal: true,
    });
    expect(screen.queryByRole('form', { name: 'لغو درخواست بازگشت' })).toBeNull();
    expect(screen.queryByRole('button', { name: /لغو/ })).toBeNull();
    expect(screen.getByRole('region', { name: 'اقدام بعدی شما' })).toHaveTextContent(
      RETURN_CANCEL_NOT_IN_PORTAL,
    );
    expect(screen.queryByText(/اقدامی از سوی شما لازم نیست/)).toBeNull();
    expect(await axe(container)).toHaveNoViolations();
  });

  it('the buyer of an authorized request whose goods are on their way: the same, and the goods', async () => {
    const { container } = renderDetail({
      result: { kind: 'OK', data: AUTHORIZED },
      shipments: { kind: 'KNOWN', verified: [INSPECTED_SHIPMENT], unverified: 0 },
      cancelNotInPortal: true,
    });
    expect(screen.queryByRole('form', { name: 'لغو درخواست بازگشت' })).toBeNull();
    expect(screen.getByRole('region', { name: 'اقدام بعدی شما' })).toHaveTextContent(
      RETURN_CANCEL_NOT_IN_PORTAL,
    );
    expect(screen.queryByText(/اقدامی از سوی شما لازم نیست/)).toBeNull();
    const goods = screen.getByRole('region', { name: 'جابه‌جایی و بازرسی کالا' });
    expect(goods).toHaveTextContent('بازرسی‌شده، در انتظار تعیین تکلیف');
    expect(goods).toHaveTextContent('هر سه کیسه نم کشیده بود.');
    expect(within(goods).getByRole('list', { name: 'مراحل محمولهٔ بازگشت' })).toBeInTheDocument();
    expect(await axe(container)).toHaveNoViolations();
  });

  it('its history in the order it happened, and the line names from the order', () => {
    renderDetail({ result: { kind: 'OK', data: CANCELLED } });
    const steps = within(screen.getByRole('list', { name: 'سابقهٔ درخواست بازگشت' }))
      .getAllByRole('listitem')
      .map((item) => item.textContent ?? '');
    expect(steps.map((step) => step.split(' — ')[0])).toEqual([
      'درخواست بازگشت ثبت شد',
      'تأمین‌کننده بازگشت را پذیرفت',
      'خریدار درخواست را لغو کرد',
    ]);
    expect(screen.getByRole('region', { name: 'کالای درخواستی برای بازگشت' })).toHaveTextContent(
      'شن و ماسه',
    );
    expect(screen.getByText(/اقدامی از سوی شما لازم نیست/)).toBeInTheDocument();
  });

  it('never a refund: it says none happens here', () => {
    renderDetail();
    expect(screen.getByText(/درخواست بازگشت بازپرداخت نیست/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /بازپرداخت/ })).toBeNull();
  });

  it('just confirmed: the signed flash’s sentence', async () => {
    const { container } = renderDetail({
      notice: 'AUTHORIZE',
      result: { kind: 'OK', data: AUTHORIZED },
    });
    expect(screen.getByText(RETURN_DONE_MESSAGES.AUTHORIZE)).toBeInTheDocument();
    expect(await axe(container)).toHaveNoViolations();
  });

  it('the goods’ side unknown: no withdrawal, and the same notice', async () => {
    const { container } = renderDetail({
      result: { kind: 'OK', data: AUTHORIZED },
      shipments: { kind: 'UNKNOWN', reason: 'FORBIDDEN' },
      cancelNotInPortal: true,
    });
    expect(screen.queryByRole('form', { name: 'لغو درخواست بازگشت' })).toBeNull();
    expect(screen.getByRole('region', { name: 'اقدام بعدی شما' })).toHaveTextContent(
      RETURN_CANCEL_NOT_IN_PORTAL,
    );
    expect(await axe(container)).toHaveNoViolations();
  });

  it('a shipment the request does not bear out: a notice, and nothing of it shown as progress', async () => {
    const { container } = renderDetail({
      result: { kind: 'OK', data: AUTHORIZED },
      shipments: { kind: 'KNOWN', verified: [], unverified: 1 },
    });
    const goods = screen.getByRole('region', { name: 'جابه‌جایی و بازرسی کالا' });
    expect(goods).toHaveTextContent('هنوز محموله‌ای');
    expect(goods).toHaveTextContent(RETURN_SHIPMENT_UNVERIFIED);
    expect(within(goods).queryByRole('list', { name: 'مراحل محمولهٔ بازگشت' })).toBeNull();
    expect(await axe(container)).toHaveNoViolations();
  });

  it('the physical steps marketplace mirrored, in the history', () => {
    renderDetail({
      result: {
        kind: 'OK',
        data: {
          ...AUTHORIZED,
          status: 'RECEIVED',
          returnShipmentId: INSPECTED_SHIPMENT.id,
          inTransitAt: '2026-10-08T08:00:00.000Z',
          receivedAt: '2026-10-09T08:00:00.000Z',
        },
      },
    });
    expect(screen.getByText('کالا دریافت شد، در انتظار بازرسی')).toBeInTheDocument();
    const steps = within(screen.getByRole('list', { name: 'سابقهٔ درخواست بازگشت' }))
      .getAllByRole('listitem')
      .map((item) => (item.textContent ?? '').split(' — ')[0]);
    expect(steps.slice(-2)).toEqual(['کالا در راه بازگشت است', 'کالا دریافت شد']);
  });

  it.each([
    ['no shipment yet', { kind: 'KNOWN', verified: [], unverified: 0 }, 'هنوز محموله‌ای'],
    [
      'the goods’ side not shown to this role',
      { kind: 'UNKNOWN', reason: 'FORBIDDEN' },
      'نشان داده نمی‌شود',
    ],
    [
      'the goods’ side unavailable',
      { kind: 'UNKNOWN', reason: 'UNAVAILABLE', correlationId: 'COR-1' },
      'اکنون خوانده نشد',
    ],
    ['the goods’ side not read in full', { kind: 'UNKNOWN', reason: 'INCOMPLETE' }, 'به‌طور کامل'],
  ] as const)('%s', async (_name, shipments, text) => {
    const { container } = renderDetail({
      shipments: shipments as ShipmentAssessment,
    });
    expect(screen.getByRole('region', { name: 'جابه‌جایی و بازرسی کالا' })).toHaveTextContent(text);
    expect(await axe(container)).toHaveNoViolations();
  });

  it('without the order’s names, the product ids', () => {
    renderDetail({ productNames: null });
    expect(screen.getByRole('region', { name: 'کالای درخواستی برای بازگشت' })).toHaveTextContent(
      'PRD_A',
    );
  });

  it.each([
    [
      'absent — missing, or another organization’s',
      { kind: 'NOT_FOUND' },
      'این درخواست بازگشت پیدا نشد',
    ],
    ['refused', { kind: 'FORBIDDEN' }, 'در اختیار نقش شما نیست'],
    ['unavailable', UNAVAILABLE, 'خوانده نشد'],
  ] as const)('%s', async (_name, result, text) => {
    const { container } = renderDetail({
      result: result as ReadResult<ReturnRequest>,
      shipments: null,
    });
    expect(container).toHaveTextContent(text);
    expect(await axe(container)).toHaveNoViolations();
  });
});

describe('the returns part of an order', () => {
  const LINES = [
    {
      orderLineId: LINE_A,
      productName: 'شن و ماسه',
      identifiers: { productId: 'PRD_A', offerId: 'OFR_A' },
      sold: 10,
      available: 7,
    },
    {
      orderLineId: LINE_B,
      productName: 'سیمان',
      identifiers: { productId: 'PRD_B', offerId: 'OFR_B' },
      sold: 20,
      available: 20,
    },
  ];
  const props = {
    orderId: ORDER_ID,
    lines: LINES,
    csrfToken: 'csrf',
    binding: BINDING,
    sessionMaxAgeSeconds: 43_200,
    pageHref: `/orders/${ORDER_ID}`,
    notCompleted: false,
  };

  beforeEach(() => {
    jest.mocked(currentSession).mockResolvedValue({
      subject: 'USR_TEST',
      username: 'test',
      organizationId: BUYER,
      accessToken: actingAccessToken(BUYER, ['PROCUREMENT_USER']),
      accessTokenExpiresAt: 2_000_000_000,
      refreshToken: 'test-refresh',
      csrfToken: props.csrfToken,
      issuedAt: 1_900_000_000,
    });
  });

  it('redirects instead of drawing order links when the session has expired', async () => {
    jest.mocked(currentSession).mockResolvedValueOnce(null);
    await expect(
      OrderReturns({ ...props, requests: requestsOfOrder([REQUESTED]), offered: [] }),
    ).rejects.toMatchObject({ digest: expect.stringContaining(';replace;/returns;') });
  });

  it('the buyer of a completed order: its requests and the form, each line with what it allows', async () => {
    const { container } = render(
      await OrderReturns({
        ...props,
        requests: requestsOfOrder([REQUESTED]),
        offered: [
          { command: 'REQUEST', submission: { id: 'sub_REQUESTREQUESTREQUE', replay: STAMP } },
        ],
      }),
    );
    const form = await screen.findByRole('form', { name: 'درخواست بازگشت کالا' });
    expect(
      within(form).getByRole('textbox', {
        name: 'تعداد بازگشتی — شن و ماسه شناسهٔ محصول PRD_A شناسهٔ پیشنهاد OFR_A',
      }),
    ).toHaveAccessibleDescription('فروخته‌شده: ۱۰ · قابل بازگشت: ۷');
    expect(screen.getByRole('list', { name: 'درخواست‌های بازگشت این سفارش' })).toBeInTheDocument();
    expect(await axe(container)).toHaveNoViolations();
  });

  it.each([
    [
      'the buyer of an order not completed',
      { notCompleted: true, requests: requestsOfOrder([]) },
      RETURN_ORDER_NOT_COMPLETED_NOTE,
    ],
    ['the supplier, none asked', { requests: requestsOfOrder([]) }, 'درخواست بازگشتی ثبت نشده'],
    [
      'the buyer, when not every request of the order could be read',
      {
        requests: requestsOfOrder([REQUESTED], false),
        remainingUnknown: true,
      },
      RETURN_REMAINING_UNKNOWN_NOTE,
    ],
    ['the requests unavailable', { requests: UNAVAILABLE }, 'اکنون خوانده نشد'],
    ['the requests refused to this role', { requests: { kind: 'FORBIDDEN' } }, 'نشان داده نمی‌شود'],
  ] as const)('%s', async (_name, overrides, text) => {
    const { container } = render(
      await OrderReturns({
        ...props,
        offered: [],
        ...overrides,
      }),
    );
    expect(container).toHaveTextContent(text);
    expect(screen.queryByRole('form')).toBeNull();
    expect(await axe(container)).toHaveNoViolations();
  });
});

describe('what a form says after an attempt', () => {
  it.each<[string, ReturnFormState, RegExp]>([
    ['session ended', { kind: 'REFUSED', reason: 'NO_SESSION' }, /نشست/],
    ['session unavailable for now', { kind: 'REFUSED', reason: 'SESSION_UNAVAILABLE' }, /نشست/],
    ['the form’s deadline passed', { kind: 'REFUSED', reason: 'REPLAY' }, /مهلت این فرم/],
    [
      'refused for this organization or role',
      { kind: 'FORBIDDEN', correlationId: 'COR-9' },
      /COR-9/,
    ],
    ['gone', { kind: 'NOT_FOUND' }, /دیگر در دسترس نیست/],
    ['not remembered, not sent', { kind: 'STORAGE_UNAVAILABLE' }, /دو بار ثبت شود/],
    ['another command in doubt', { kind: 'HELD' }, /نتیجه‌اش هنوز معلوم نیست/],
    [
      'a refusal in fixed words',
      {
        kind: 'INVALID',
        command: 'AUTHORIZE',
        submissionId: 'sub_AUTHORIZEAUTHORIZEAU',
        values: null,
        fieldErrors: {},
        message: 'بازگشت کالا هنوز در این سامانه باز نیست',
      },
      /هنوز در این سامانه باز نیست/,
    ],
  ])('%s', async (_name, initial, text) => {
    const { container } = render(
      <ReturnCommandForm
        scope={{ kind: 'RETURN', returnId: RETURN_ID }}
        command="AUTHORIZE"
        csrfToken="csrf"
        submissionId="sub_AUTHORIZEAUTHORIZEAU"
        replay={STAMP}
        binding={BINDING}
        sessionMaxAgeSeconds={43_200}
        pageHref={`/returns/${RETURN_ID}`}
        initial={initial}
      />,
    );
    expect(container.textContent).toMatch(text);
    expect(await axe(container)).toHaveNoViolations();
  });

  it.each<[string, ReturnFormState, string]>([
    [
      'a withdrawal of a request authorized meanwhile',
      { kind: 'REFUSED', reason: 'CANCEL_NOT_IN_PORTAL' },
      RETURN_REFUSAL_TEXT.CANCEL_NOT_IN_PORTAL,
    ],
    [
      'a withdrawal whose request could not be re-read',
      { kind: 'REFUSED', reason: 'CANCEL_UNCHECKED' },
      RETURN_REFUSAL_TEXT.CANCEL_UNCHECKED,
    ],
  ])('%s: refused in fixed words, nothing sent', async (_name, initial, text) => {
    const { container } = render(
      <ReturnCommandForm
        scope={{ kind: 'RETURN', returnId: RETURN_ID }}
        command="CANCEL"
        csrfToken="csrf"
        submissionId="sub_CANCELCANCELCANCELC"
        replay={STAMP}
        binding={BINDING}
        sessionMaxAgeSeconds={43_200}
        pageHref={`/returns/${RETURN_ID}`}
        initial={initial}
      />,
    );
    expect(container).toHaveTextContent(text);
    expect(await axe(container)).toHaveNoViolations();
  });

  it.each<[string, Partial<Extract<ReturnFormState, { kind: 'UNCONFIRMED' }>>]>([
    ['retryable', {}],
    ['from another login', { viewOnly: true }],
    ['past the deadline', { viewOnly: true, replayExpired: true, replay: null }],
    ['the logout marker', { viewOnly: true, marker: true, replay: null, body: null }],
    ['the session ended', { sessionEnded: true }],
  ])('unconfirmed, %s', async (_name, overrides) => {
    const { container } = render(
      <ReturnCommandForm
        scope={{ kind: 'ORDER', orderId: ORDER_ID }}
        command="REQUEST"
        csrfToken="csrf"
        submissionId="sub_REQUESTREQUESTREQUE"
        replay={STAMP}
        binding={BINDING}
        sessionMaxAgeSeconds={43_200}
        pageHref={`/orders/${ORDER_ID}`}
        initial={{
          kind: 'UNCONFIRMED',
          command: 'REQUEST',
          correlationId: 'COR-1',
          submissionId: 'sub_REQUESTREQUESTREQUE',
          body: { reason: REQUESTED.reason, lines: [{ orderLineId: LINE_A, quantity: 3 }] },
          replay: STAMP,
          ...overrides,
        }}
      />,
    );
    expect(container.textContent).toMatch(/ممکن است انجام شده باشد/);
    expect(await axe(container)).toHaveNoViolations();
  });
});
