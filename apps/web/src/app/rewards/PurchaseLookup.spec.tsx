import { act, fireEvent, render, screen } from '@testing-library/react';
import { CSRF_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
import type { PurchaseStatementResult } from '@/server/rewards';
import { findPurchasePoints } from './actions';
import { PurchaseLookup } from './PurchaseLookup';

jest.mock('./actions', () => ({ findPurchasePoints: jest.fn() }));

const statementAction: (form: FormData, intent: 'statement') => Promise<PurchaseStatementResult> =
  findPurchasePoints;
const lookup = jest.mocked(statementAction);
const orderId = 'ORD_' + '1'.repeat(26);
const label = 'صورت‌حساب امتیاز آزمایشی';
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

it('clears stale totals on failed refresh and shows zero after a full reversal on retry', async () => {
  lookup
    .mockResolvedValueOnce({
      kind: 'found',
      totals: { originalPoints: '5', compensationPoints: '0', netPoints: '5' },
    })
    .mockRejectedValueOnce(new Error('statement unavailable'))
    .mockResolvedValueOnce({
      kind: 'found',
      totals: { originalPoints: '5', compensationPoints: '-5', netPoints: '0' },
    });
  const input = openStatement();
  expect((await screen.findByText('امتیاز خالص')).nextElementSibling).toHaveTextContent(/^۵$/);
  expect(screen.getByText('اصلاح امتیاز').nextElementSibling).toHaveTextContent(/^۰$/);
  expect(lookup).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole('button', { name: label }));
  expect(await screen.findByRole('alert')).toHaveTextContent('دریافت صورت‌حساب');
  expect(lookup).toHaveBeenCalledTimes(2);
  expect(screen.queryByText('امتیاز خالص')).toBeNull();
  expect(screen.queryByText('امتیاز اولیه')).toBeNull();
  expect(screen.queryByText('اصلاح امتیاز')).toBeNull();
  expect(screen.queryAllByText(/^[۵۰]$/)).toHaveLength(0);
  expect(input).toHaveValue(orderId);
  fireEvent.click(screen.getByRole('button', { name: /تلاش دوباره/ }));
  expect((await screen.findByText('امتیاز خالص')).nextElementSibling).toHaveTextContent(/^۰$/);
  expect(screen.getByText('−۵')).toBeVisible();
  expect(screen.queryByRole('alert')).toBeNull();
  expect(lookup).toHaveBeenCalledTimes(3);
  for (const [form, intent] of lookup.mock.calls) {
    expectOrderForm(form);
    expect(intent).toBe('statement');
  }
  expect(window.location.href).not.toContain(orderId);
});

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
