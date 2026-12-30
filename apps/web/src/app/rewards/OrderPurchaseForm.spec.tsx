import { act, fireEvent, render, screen } from '@testing-library/react';
import { CSRF_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
import { SESSION_REFUSAL_MESSAGES } from '@/lib/session-refusal';
import { submitOrderPurchaseLookup, type OrderPurchaseState } from './order-purchase-action';
import { OrderPurchaseForm } from './OrderPurchaseForm';

jest.mock('./order-purchase-action', () => ({ submitOrderPurchaseLookup: jest.fn() }));

const lookup = jest.mocked(submitOrderPurchaseLookup);
const fields = {
  orderProof: 'test-proof',
  csrfToken: 'test-csrf',
  submissionId: 'test-submission',
};
const label = 'جست‌وجوی امتیاز خرید';

beforeEach(() => {
  lookup.mockReset();
});

it.each([
  [
    { kind: 'REFUSED', reason: 'SESSION_UNAVAILABLE' },
    SESSION_REFUSAL_MESSAGES.SESSION_UNAVAILABLE,
  ],
  [{ kind: 'ORDER_UNAVAILABLE' }, 'بررسی سفارش موقتاً ممکن نیست. دوباره تلاش کنید.'],
  [{ kind: 'REWARD_UNAVAILABLE' }, 'جست‌وجوی امتیاز خرید موقتاً ممکن نیست. دوباره تلاش کنید.'],
] as const)('reuses the protected form after %j', async (refused, message) => {
  let finish!: (state: OrderPurchaseState) => void;
  const retry = new Promise<OrderPurchaseState>((resolve) => {
    finish = resolve;
  });
  lookup.mockResolvedValueOnce(refused).mockReturnValueOnce(retry);
  render(<OrderPurchaseForm {...fields} />);
  const button = screen.getByRole('button', { name: label });
  fireEvent.click(button);
  expect(await screen.findByRole('alert')).toHaveTextContent(message);
  expect(button).toBeEnabled();
  expect(lookup).toHaveBeenCalledTimes(1);
  for (const value of Object.values(fields)) expect(document.body).not.toHaveTextContent(value);

  fireEvent.click(button);
  expect(button).toBeDisabled();
  expect(screen.queryByRole('alert')).toBeNull();
  fireEvent.click(button);
  expect(lookup).toHaveBeenCalledTimes(2);
  expect(lookup.mock.calls.map(([state]) => state)).toEqual([{ kind: 'READY' }, refused]);
  for (const [, form] of lookup.mock.calls) {
    expect([...form.entries()]).toEqual([
      [CSRF_FIELD, fields.csrfToken],
      [SUBMISSION_FIELD, fields.submissionId],
      ['orderProof', fields.orderProof],
    ]);
  }
  await act(async () => finish(refused));
  expect(button).toBeEnabled();
  expect(screen.getByRole('alert')).toHaveTextContent(message);
});

it('requires a page refresh for a stale action state', async () => {
  lookup.mockResolvedValueOnce({ kind: 'stale' });
  render(<OrderPurchaseForm {...fields} />);
  const button = screen.getByRole('button', { name: label });
  fireEvent.click(button);
  expect(await screen.findByRole('alert')).toHaveTextContent('صفحهٔ سفارش را تازه کنید');
  expect(button).toBeDisabled();
});
