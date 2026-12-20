import { fireEvent, render, screen } from '@testing-library/react';
import type { PurchaseStatementResult } from '@/server/rewards';
import { findPurchasePoints } from './actions';
import { PurchaseLookup } from './PurchaseLookup';

jest.mock('./actions', () => ({ findPurchasePoints: jest.fn() }));

const statementAction: (form: FormData, intent: 'statement') => Promise<PurchaseStatementResult> =
  findPurchasePoints;
const lookup = jest.mocked(statementAction);
const orderId = 'ORD_' + '1'.repeat(26);
const label = 'صورت‌حساب امتیاز آزمایشی';

function openStatement(): HTMLElement {
  render(
    <form dir="rtl">
      <PurchaseLookup statements>
        <p>نتیجهٔ جست‌وجوی پیشین</p>
      </PurchaseLookup>
    </form>,
  );
  const input = screen.getByRole('textbox');
  fireEvent.change(input, { target: { value: orderId } });
  fireEvent.click(screen.getByRole('button', { name: label }));
  return input;
}

beforeEach(() => {
  lookup.mockReset();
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
    expect(form.get('orderId')).toBe(orderId);
    expect(intent).toBe('statement');
  }
  expect(window.location.href).not.toContain(orderId);
  fireEvent.change(input, { target: { value: '' } });
  expect(screen.queryByRole('status')).toBeNull();
  expect(screen.queryByText('نتیجهٔ جست‌وجوی پیشین')).toBeNull();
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
});

it.each(['missing', 'forbidden'] as const)('shows no totals for %s', async (kind) => {
  lookup.mockResolvedValueOnce({ kind });
  openStatement();
  const message = await screen.findByRole(kind === 'missing' ? 'status' : 'alert');
  expect(message).not.toHaveTextContent(orderId);
  expect(screen.queryByText('امتیاز خالص')).toBeNull();
});
