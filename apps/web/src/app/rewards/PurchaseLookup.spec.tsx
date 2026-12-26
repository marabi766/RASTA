import { act, fireEvent, render, screen } from '@testing-library/react';
import { CSRF_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
import type { PurchaseStatementResult } from '@/server/rewards';
import { findPurchasePoints } from './actions';
import { PurchaseDetailLookup, PurchaseLookup } from './PurchaseLookup';

jest.mock('./actions', () => ({ findPurchasePoints: jest.fn() }));

const statementAction: (form: FormData, intent: 'statement') => Promise<PurchaseStatementResult> =
  findPurchasePoints;
const lookup = jest.mocked(statementAction);
const orderId = 'ORD_' + '1'.repeat(26);
const label = 'صورت‌حساب امتیاز آزمایشی';
const recheck = 'بررسی دوبارهٔ صورت‌حساب همین سفارش';
const award = {
  kind: 'found',
  totals: { originalPoints: '5', compensationPoints: '0', netPoints: '5' },
} as const;
const compensated = {
  kind: 'found',
  totals: { originalPoints: '5', compensationPoints: '-5', netPoints: '0' },
} as const;
const csrf = 'test-csrf';
const submission = 'test-submission';

function expectOrderForm(form: FormData): void {
  expect(form.getAll('orderId')).toEqual([orderId]);
  expect(form.getAll(CSRF_FIELD)).toEqual([csrf]);
  expect(form.getAll(SUBMISSION_FIELD)).toEqual([submission]);
}

function enterOrder(): HTMLElement {
  render(
    <form dir="rtl" action={findPurchasePoints}>
      <input type="hidden" name={CSRF_FIELD} value={csrf} />
      <input type="hidden" name={SUBMISSION_FIELD} value={submission} />
      <PurchaseLookup statements>
        <p>نتیجهٔ جست‌وجوی پیشین</p>
      </PurchaseLookup>
    </form>,
  );
  const input = screen.getByRole('textbox');
  fireEvent.change(input, { target: { value: orderId } });
  return input;
}

function openStatement(): HTMLElement {
  const input = enterOrder();
  fireEvent.click(screen.getByRole('button', { name: label }));
  return input;
}

beforeEach(() => {
  lookup.mockReset();
});

it('submits ordinary lookup without requesting a statement', async () => {
  const ordinaryLookup = jest.mocked(findPurchasePoints);
  ordinaryLookup.mockResolvedValueOnce(undefined);
  enterOrder();
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'جست‌وجوی امتیاز خرید' }));
  });
  expect(ordinaryLookup).toHaveBeenCalledTimes(1);
  expect(ordinaryLookup).toHaveBeenCalledWith(expect.any(FormData));
  for (const [form] of ordinaryLookup.mock.calls) expectOrderForm(form);
  expect(screen.queryByText('امتیاز خالص')).toBeNull();
  expect(window.location.href).not.toContain(orderId);
});

it('clears the open award and its refresh action before submitting another order', async () => {
  const ordinaryLookup = jest.mocked(findPurchasePoints);
  const purchaseReturn = 'signed-history';
  render(
    <div dir="rtl">
      <PurchaseDetailLookup csrf={csrf} submission={submission} purchaseReturn={purchaseReturn}>
        <form method="get">
          <button type="submit">بررسی دوبارهٔ این خرید</button>
        </form>
        <p>۱٬۲۰۰ امتیاز</p>
      </PurchaseDetailLookup>
    </div>,
  );
  const input = screen.getByRole('textbox', { name: 'شناسهٔ سفارش' });
  const refresh = screen.getByRole('button', { name: 'بررسی دوبارهٔ این خرید' });
  const submit = screen.getByRole('button', { name: 'جست‌وجوی امتیاز خرید' });
  expect(input.closest('form')).not.toBe(refresh.closest('form'));
  expect(screen.getByText('۱٬۲۰۰ امتیاز')).toBeVisible();
  fireEvent.change(input, { target: { value: orderId } });
  expect(screen.queryByText('۱٬۲۰۰ امتیاز')).toBeNull();
  expect(screen.getAllByRole('button')).toEqual([submit]);
  expect(ordinaryLookup).not.toHaveBeenCalled();
  await act(async () => {
    fireEvent.click(submit);
  });
  expect(ordinaryLookup).toHaveBeenCalledTimes(1);
  expect(ordinaryLookup).toHaveBeenCalledWith(expect.any(FormData));
  const [[form]] = ordinaryLookup.mock.calls;
  expectOrderForm(form);
  expect(form.getAll('purchaseReturn')).toEqual([purchaseReturn]);
  expect(screen.queryByText('۱٬۲۰۰ امتیاز')).toBeNull();
  expect(window.location.href).not.toContain(orderId);
});

it('submits the corrected ordinary order after clearing a prior result with statements disabled', async () => {
  const ordinaryLookup = jest.mocked(findPurchasePoints);
  const correctedOrderId = 'ORD_' + '2'.repeat(26);
  const priorResult = 'این سفارش بررسی شد. در زمان جست‌وجو، امتیازی برای آن ثبت نشده بود.';
  render(
    <form dir="rtl" action={findPurchasePoints}>
      <input type="hidden" name={CSRF_FIELD} value={csrf} />
      <input type="hidden" name={SUBMISSION_FIELD} value={submission} />
      <PurchaseLookup statements={false}>
        <p role="status">{priorResult}</p>
      </PurchaseLookup>
    </form>,
  );
  const input = screen.getByRole('textbox', { name: 'شناسهٔ سفارش' });
  const submit = screen.getByRole('button', { name: 'جست‌وجوی امتیاز خرید' });
  expect(screen.getByRole('status')).toHaveTextContent(priorResult);
  expect(screen.getAllByRole('button')).toEqual([submit]);

  fireEvent.change(input, { target: { value: orderId } });
  expect(screen.queryByText(priorResult)).toBeNull();
  fireEvent.change(input, { target: { value: correctedOrderId } });
  expect(input).toHaveValue(correctedOrderId);
  expect(screen.getAllByRole('button')).toEqual([submit]);
  expect(ordinaryLookup).not.toHaveBeenCalled();

  await act(async () => {
    fireEvent.click(submit);
  });
  expect(ordinaryLookup).toHaveBeenCalledTimes(1);
  expect(ordinaryLookup).toHaveBeenCalledWith(expect.any(FormData));
  const [[form]] = ordinaryLookup.mock.calls;
  expect(form.getAll('orderId')).toEqual([correctedOrderId]);
  expect(form.getAll(CSRF_FIELD)).toEqual([csrf]);
  expect(form.getAll(SUBMISSION_FIELD)).toEqual([submission]);
  expect(screen.getAllByRole('button')).toEqual([submit]);
  expect(screen.queryByRole('status')).toBeNull();
  expect(window.location.href).not.toContain(correctedOrderId);
});

it('retains the input for retry, separates simulated points and removes stale totals on edit', async () => {
  lookup.mockResolvedValueOnce({ kind: 'unavailable' }).mockResolvedValueOnce({
    kind: 'found',
    totals: { originalPoints: '5', compensationPoints: '-5', netPoints: '0' },
  });
  const input = openStatement();
  expect(await screen.findByRole('alert')).toHaveTextContent('دریافت صورت‌حساب');
  expect(input).toHaveValue(orderId);
  fireEvent.click(screen.getByRole('button', { name: /تلاش دوباره/ }));
  expect(await screen.findByRole('status')).toHaveTextContent('قابل خرج یا تبدیل به اعتبار نیستند');
  expect(screen.getByText('امتیاز اولیه').nextElementSibling).toHaveTextContent('۵');
  expect(screen.getByText('−۵')).toHaveAttribute('dir', 'ltr');
  expect(screen.getByText('امتیاز خالص').nextElementSibling).toHaveTextContent('۰');
  expect(screen.queryByRole('alert')).toBeNull();
  expect(lookup).toHaveBeenCalledTimes(2);
  for (const [form, intent] of lookup.mock.calls) {
    expectOrderForm(form);
    expect(form.get('orderId')).toBe(orderId);
    expect(intent).toBe('statement');
  }
  expect(window.location.href).not.toContain(orderId);
  fireEvent.change(input, { target: { value: '' } });
  expect(screen.queryByRole('status')).toBeNull();
  expect(screen.queryByText('نتیجهٔ جست‌وجوی پیشین')).toBeNull();
});

it('reports a confirmed compensation once and compares replays with the latest success', async () => {
  lookup.mockResolvedValueOnce(award).mockResolvedValue(compensated);
  const input = openStatement();
  expect(await screen.findByRole('status')).not.toHaveTextContent('آخرین بررسی موفق');
  fireEvent.click(screen.getByRole('button', { name: recheck }));
  expect(await screen.findByRole('status')).toHaveTextContent(
    'از آخرین بررسی موفق، ۵ امتیاز آزمایشی بابت اصلاح این سفارش کسر شده است.',
  );
  expect(screen.getByText('−۵')).toHaveAttribute('dir', 'ltr');
  expect(screen.getByText('امتیاز خالص').nextElementSibling).toHaveTextContent(/^۰$/);

  fireEvent.click(screen.getByRole('button', { name: recheck }));
  expect(await screen.findByRole('status')).toHaveTextContent('تغییری نکرده‌اند');
  expect(screen.queryByText(/کسر شده/)).toBeNull();
  expect(screen.getByText('−۵')).toBeVisible();
  expect(input).toHaveValue(orderId);
  expect(lookup).toHaveBeenCalledTimes(3);
  for (const [form, intent] of lookup.mock.calls) {
    expectOrderForm(form);
    expect(intent).toBe('statement');
  }
  expect(window.location.href).not.toContain(orderId);
});

it('compares exact offsets independently of changes to the award or net points', async () => {
  lookup
    .mockResolvedValueOnce({
      kind: 'found',
      totals: {
        originalPoints: '9007199254740997',
        compensationPoints: '-9007199254740992',
        netPoints: '5',
      },
    })
    .mockResolvedValueOnce({
      kind: 'found',
      totals: {
        originalPoints: '9007199254740998',
        compensationPoints: '-9007199254740993',
        netPoints: '5',
      },
    })
    .mockResolvedValueOnce({
      kind: 'found',
      totals: {
        originalPoints: '9007199254740997',
        compensationPoints: '-9007199254740993',
        netPoints: '4',
      },
    });
  openStatement();
  fireEvent.click(await screen.findByRole('button', { name: recheck }));
  expect(await screen.findByRole('status')).toHaveTextContent('۱ امتیاز آزمایشی بابت اصلاح');
  fireEvent.click(screen.getByRole('button', { name: recheck }));
  expect(await screen.findByRole('status')).toHaveTextContent('تغییر کرده است');
  expect(screen.queryByText(/کسر شده/)).toBeNull();
});

it('clears stale totals on failed refresh and shows zero after a full reversal on retry', async () => {
  lookup
    .mockResolvedValueOnce(award)
    .mockRejectedValueOnce(new Error('statement unavailable'))
    .mockResolvedValueOnce({ kind: 'unavailable' })
    .mockResolvedValueOnce(compensated);
  const input = openStatement();
  expect((await screen.findByText('امتیاز خالص')).nextElementSibling).toHaveTextContent(/^۵$/);
  expect(screen.getByText('اصلاح امتیاز').nextElementSibling).toHaveTextContent(/^۰$/);
  expect(lookup).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole('button', { name: recheck }));
  expect(await screen.findByRole('alert')).toHaveTextContent('دریافت صورت‌حساب');
  expect(lookup).toHaveBeenCalledTimes(2);
  expect(screen.queryByRole('status')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: /تلاش دوباره/ }));
  expect(await screen.findByRole('alert')).toHaveTextContent('دریافت صورت‌حساب');
  expect(screen.queryByText(/کسر شده|آخرین بررسی موفق/)).toBeNull();
  expect(screen.queryByText('امتیاز خالص')).toBeNull();
  expect(screen.queryByText('امتیاز اولیه')).toBeNull();
  expect(screen.queryByText('اصلاح امتیاز')).toBeNull();
  expect(screen.queryAllByText(/^[۵۰]$/)).toHaveLength(0);
  expect(input).toHaveValue(orderId);
  fireEvent.click(screen.getByRole('button', { name: /تلاش دوباره/ }));
  expect((await screen.findByText('امتیاز خالص')).nextElementSibling).toHaveTextContent(/^۰$/);
  expect(screen.getByRole('status')).toHaveTextContent('۵ امتیاز آزمایشی بابت اصلاح');
  expect(screen.getByText('−۵')).toBeVisible();
  expect(screen.queryByRole('alert')).toBeNull();
  expect(lookup).toHaveBeenCalledTimes(4);
  for (const [form, intent] of lookup.mock.calls) {
    expectOrderForm(form);
    expect(intent).toBe('statement');
  }
  expect(window.location.href).not.toContain(orderId);
});

it('drops the comparison on order edits even after a failed recheck', async () => {
  lookup
    .mockResolvedValueOnce(award)
    .mockResolvedValueOnce({ kind: 'unavailable' })
    .mockResolvedValueOnce(compensated);
  const input = openStatement();
  fireEvent.click(await screen.findByRole('button', { name: recheck }));
  expect(await screen.findByRole('alert')).toBeVisible();
  const otherOrder = 'ORD_' + '2'.repeat(26);
  fireEvent.change(input, { target: { value: otherOrder } });
  expect(screen.queryByRole('alert')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: label }));
  expect(await screen.findByRole('status')).not.toHaveTextContent(/آخرین بررسی موفق|کسر شده/);
  expect(screen.getByText('−۵')).toBeVisible();
  expect(lookup.mock.calls[2][0].getAll('orderId')).toEqual([otherOrder]);
  expect(window.location.href).not.toContain(otherOrder);
});

it.each(['missing', 'forbidden', 'invalid'] as const)(
  'forgets prior evidence after %s on recheck',
  async (kind) => {
    lookup
      .mockResolvedValueOnce(award)
      .mockResolvedValueOnce({ kind })
      .mockResolvedValueOnce(compensated);
    openStatement();
    fireEvent.click(await screen.findByRole('button', { name: recheck }));
    const retry = await screen.findByRole('button', { name: label });
    expect(screen.queryByText('امتیاز خالص')).toBeNull();
    expect(screen.queryByText(/کسر شده/)).toBeNull();
    fireEvent.click(retry);
    expect(await screen.findByRole('status')).not.toHaveTextContent(/آخرین بررسی موفق|کسر شده/);
    expect(screen.getByText('−۵')).toBeVisible();
  },
);

it('groups large totals without rounding', async () => {
  lookup.mockResolvedValueOnce({
    kind: 'found',
    totals: {
      originalPoints: '9007199254740997',
      compensationPoints: '-4',
      netPoints: '9007199254740993',
    },
  });
  openStatement();
  expect(await screen.findByText('۹٬۰۰۷٬۱۹۹٬۲۵۴٬۷۴۰٬۹۹۳')).toBeVisible();
  expect(screen.getByText('۹٬۰۰۷٬۱۹۹٬۲۵۴٬۷۴۰٬۹۹۷')).toBeVisible();
  expect(screen.getByText('امتیاز اولیه').nextElementSibling).toHaveTextContent(
    /^۹٬۰۰۷٬۱۹۹٬۲۵۴٬۷۴۰٬۹۹۷$/,
  );
  expect(screen.getByText('اصلاح امتیاز').nextElementSibling).toHaveTextContent(/^−۴$/);
  expect(screen.getByText('−۴')).toBeVisible();
  expect(screen.getByText('−۴')).toHaveAttribute('dir', 'ltr');
  expect(screen.getByText('امتیاز خالص').nextElementSibling).toHaveTextContent(
    /^۹٬۰۰۷٬۱۹۹٬۲۵۴٬۷۴۰٬۹۹۳$/,
  );
  expect(screen.getByRole('status')).not.toHaveTextContent('کامل');
  expect(window.location.href).not.toContain(orderId);
});

it.each(['missing', 'forbidden'] as const)('shows no totals for %s', async (kind) => {
  lookup.mockResolvedValueOnce({ kind });
  openStatement();
  const message = await screen.findByRole(kind === 'missing' ? 'status' : 'alert');
  expect(message).not.toHaveTextContent(orderId);
  expect(screen.queryByText('امتیاز خالص')).toBeNull();
});
