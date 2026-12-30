import { act, fireEvent, render, screen } from '@testing-library/react';
import { CSRF_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
import { SESSION_REFUSAL_MESSAGES } from '@/lib/session-refusal';
import { orderPurchaseFields, type PurchaseOrder } from '@/server/rewards';
import type { WebSession } from '@/server/session';
import { actingAccessToken } from '@/test/session-token';
import { submitOrderPurchaseLookup, type OrderPurchaseState } from './order-purchase-action';
import { OrderPurchaseForm } from './OrderPurchaseForm';
import { OrderPurchaseLookup } from './OrderPurchaseLookup';

jest.mock('next/navigation', () => ({ useRouter: () => ({ refresh: mockRefresh }) }));
jest.mock('@/server/env', () => ({
  webServerEnv: () => ({ WEB_SESSION_SECRET: 'test-only-order-purchase-refresh' }),
}));
jest.mock('@/server/rewards', () => {
  const actual = jest.requireActual<typeof import('@/server/rewards')>('@/server/rewards');
  return { orderPurchaseFields: jest.fn(actual.orderPurchaseFields) };
});
jest.mock('./order-purchase-action', () => ({ submitOrderPurchaseLookup: jest.fn() }));

const mockRefresh = jest.fn();
const lookup = jest.mocked(submitOrderPurchaseLookup);
const fields = {
  orderProof: 'test-proof',
  csrfToken: 'test-csrf',
  submissionId: 'test-submission',
};
const label = 'جست‌وجوی امتیاز خرید';
const refreshLabel = 'تازه‌سازی سفارش';
const buyer: WebSession = {
  subject: 'subject',
  username: 'test',
  organizationId: 'ORG-A',
  accessToken: actingAccessToken('ORG-A', ['DRIVER'], { sub: 'subject', rasta_uid: 'USR-A' }),
  accessTokenExpiresAt: 1900000600,
  refreshToken: 'test-refresh',
  csrfToken: fields.csrfToken,
  issuedAt: 1900000000,
};
const order: PurchaseOrder = {
  id: 'ORD_' + '1'.repeat(26),
  status: 'COMPLETED',
  buyerOrganizationId: 'ORG-A',
  supplierOrganizationId: 'ORG-S',
};

beforeEach(() => {
  mockRefresh.mockReset();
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

it.each([{ kind: 'stale' }, { kind: 'UNCONFIRMED', correlationId: 'test-unconfirmed' }] as const)(
  'requires fresh owner proof and a separate click after $kind',
  async (blocked) => {
    lookup.mockResolvedValueOnce(blocked).mockResolvedValueOnce({ kind: 'ORDER_UNAVAILABLE' });
    const { container, rerender } = render(<OrderPurchaseLookup session={buyer} order={order} />);
    fireEvent.click(screen.getByRole('button', { name: label }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('صفحهٔ سفارش را تازه کنید');
    if (blocked.kind === 'UNCONFIRMED') expect(alert).toHaveTextContent('نتیجهٔ جست‌وجو تأیید نشد');
    expect(container.querySelector('form')).toBeNull();
    expect(container.querySelector('input')).toBeNull();
    expect(screen.getByRole('button', { name: label })).toBeDisabled();
    expect(mockRefresh).not.toHaveBeenCalled();
    let finish!: () => void;
    mockRefresh.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
    );
    const refresh = screen.getByRole('button', { name: refreshLabel });
    expect(refresh).toHaveAttribute('type', 'button');
    fireEvent.click(refresh);
    expect(refresh).toBeDisabled();
    expect(refresh).toHaveAttribute('aria-busy', 'true');
    fireEvent.click(refresh);
    expect(mockRefresh).toHaveBeenCalledTimes(1);
    expect(mockRefresh).toHaveBeenCalledWith();
    await act(async () => finish());

    // A new CSRF token or submission id alone cannot replace the old proof.
    const previous = lookup.mock.calls[0]![1];
    const renewed = { ...buyer, csrfToken: 'test-renewed-csrf' };
    jest.mocked(orderPurchaseFields).mockReturnValueOnce({
      orderProof: String(previous.get('orderProof')),
      submissionId: 'test-other-submission',
    });
    rerender(<OrderPurchaseLookup session={renewed} order={order} />);
    expect(screen.getByRole('button', { name: label })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: label }));
    expect(lookup).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: refreshLabel }));
    expect(mockRefresh).toHaveBeenCalledTimes(2);
    rerender(<OrderPurchaseLookup session={renewed} order={order} />);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByRole('button', { name: refreshLabel })).toBeNull();
    const retry = screen.getByRole('button', { name: label });
    expect(retry).toBeEnabled();
    expect(lookup).toHaveBeenCalledTimes(1);
    await act(async () => {
      fireEvent.click(retry);
    });
    expect(lookup).toHaveBeenCalledTimes(2);
    const [state, fresh] = lookup.mock.calls[1]!;
    expect(state).toEqual({ kind: 'READY' });
    expect(fresh.get(CSRF_FIELD)).toBe(renewed.csrfToken);
    for (const field of [SUBMISSION_FIELD, 'orderProof']) {
      expect(fresh.get(field)).toEqual(expect.any(String));
      expect(fresh.get(field)).not.toBe(previous.get(field));
    }
  },
);

it.each([
  ['buyer changes', { buyerOrganizationId: 'ORG-B' }],
  ['order is no longer completed', { status: 'AWAITING_RECEIPT_CONFIRMATION' }],
] as const)('removes the lookup on refresh if the %s', async (_, changes) => {
  lookup.mockResolvedValueOnce({ kind: 'stale' });
  const { container, rerender } = render(<OrderPurchaseLookup session={buyer} order={order} />);
  fireEvent.click(screen.getByRole('button', { name: label }));
  fireEvent.click(await screen.findByRole('button', { name: refreshLabel }));
  expect(mockRefresh).toHaveBeenCalledTimes(1);
  rerender(<OrderPurchaseLookup session={buyer} order={{ ...order, ...changes }} />);
  expect(container).toBeEmptyDOMElement();
  expect(lookup).toHaveBeenCalledTimes(1);
});
