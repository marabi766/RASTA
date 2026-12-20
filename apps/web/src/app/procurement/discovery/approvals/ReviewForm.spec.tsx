/** @jest-environment jsdom */
import { fireEvent, render, screen } from '@testing-library/react';
import { submitDecision, submitDecisionReceipt, submitReview } from './actions';
import { ReviewForm } from './ReviewForm';

jest.mock('./actions', () => ({
  submitReview: jest.fn(),
  submitDecision: jest.fn(),
  submitDecisionReceipt: jest.fn(),
}));

it('requires confirmation and keeps the same review after losing the server action reply', async () => {
  const submit = jest.mocked(submitReview);
  submit.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({ kind: 'RECORDED' });
  render(<ReviewForm csrf="fixture" review="sealed" />);
  const checkbox = screen.getByRole('checkbox', { name: /شرایط و مبلغ/ });
  const button = screen.getByRole('button', { name: 'ثبت بررسی این گام' });
  fireEvent.click(button);
  expect(submit).not.toHaveBeenCalled();

  fireEvent.click(checkbox);
  fireEvent.click(button);
  expect((await screen.findByRole('alert')).textContent).toContain('مشخص نیست');
  if (!(checkbox as HTMLInputElement).checked) fireEvent.click(checkbox);
  fireEvent.click(screen.getByRole('button', { name: /تلاش دوباره/ }));
  const status = await screen.findByRole('status');
  expect(status.textContent).toContain('بررسی این گام ثبت شد');
  expect(status.textContent).toContain('به معنای تأیید یا رد درخواست یا صدور سفارش خرید نیست');
  expect(screen.queryByRole('button')).toBeNull();
  expect(submit).toHaveBeenCalledTimes(2);
  for (const [form] of submit.mock.calls)
    expect(Object.fromEntries(form)).toEqual({
      csrf: 'fixture',
      review: 'sealed',
      confirmed: 'yes',
    });
});

it('requires a decision after review and only recovers the original rejection after a lost reply', async () => {
  jest.mocked(submitReview).mockResolvedValueOnce({ kind: 'RECORDED', proof: 'recorded' });
  jest.mocked(submitDecision).mockRejectedValueOnce(new Error('offline'));
  jest
    .mocked(submitDecisionReceipt)
    .mockResolvedValueOnce({ kind: 'UNAVAILABLE' })
    .mockResolvedValueOnce({ kind: 'CONFIRMED', decision: 'REJECTED' });
  render(<ReviewForm csrf="fixture" review="sealed" />);
  expect(screen.queryByRole('radio')).toBeNull();
  fireEvent.click(screen.getByRole('checkbox'));
  fireEvent.click(screen.getByRole('button'));
  const button = await screen.findByRole('button', { name: 'ثبت تصمیم این گام' });
  expect(button.hasAttribute('disabled')).toBe(true);
  const grant = screen.getByRole('radio', { name: 'تأیید این گام' });
  const reject = screen.getByRole('radio', { name: 'رد این گام' });
  expect(grant.id).not.toBe(reject.id);
  expect(screen.getByText('تأیید این گام').getAttribute('for')).toBe(grant.id);
  expect(screen.getByText('رد این گام').getAttribute('for')).toBe(reject.id);
  fireEvent.click(grant);
  expect(button.hasAttribute('disabled')).toBe(false);
  fireEvent.click(reject);
  expect(button.hasAttribute('disabled')).toBe(true);
  fireEvent.change(screen.getByRole('textbox', { name: /دلیل رد/ }), {
    target: { value: 'نیاز به بازبینی' },
  });
  fireEvent.click(button);
  const lookup = { name: 'پیگیری رسید تصمیم' };
  const retry = await screen.findByRole('button', lookup);
  expect(screen.queryByRole('radio')).toBeNull();
  expect(screen.queryByRole('textbox')).toBeNull();
  fireEvent.click(retry);
  fireEvent.click(await screen.findByRole('button', lookup));
  await screen.findByText('رد این گام ثبت شد.');
  expect(screen.getByText(/صدور سفارش خرید را تأیید نمی‌کند/)).toBeTruthy();
  expect(screen.queryByRole('button')).toBeNull();
  expect(submitDecision).toHaveBeenCalledTimes(1);
  const original = jest.mocked(submitDecision).mock.calls[0]?.[0];
  if (!original) throw new Error('Missing decision form');
  expect(Object.fromEntries(original)).toEqual({
    csrf: 'fixture',
    proof: 'recorded',
    decision: 'REJECT',
    reason: 'نیاز به بازبینی',
  });
  expect(submitDecisionReceipt).toHaveBeenCalledTimes(2);
  for (const [form] of jest.mocked(submitDecisionReceipt).mock.calls) expect(form).toBe(original);
});

it('recovers the original grant after a lost reply and confirms only the reviewed step', async () => {
  jest.mocked(submitReview).mockResolvedValueOnce({ kind: 'RECORDED', proof: 'recorded' });
  const decision = jest.mocked(submitDecision);
  decision.mockRejectedValueOnce(new Error('offline'));
  const receipt = jest.mocked(submitDecisionReceipt);
  receipt.mockResolvedValueOnce({ kind: 'CONFIRMED', decision: 'APPROVED' });

  render(<ReviewForm csrf="fixture" review="sealed" />);
  fireEvent.click(screen.getByRole('checkbox'));
  fireEvent.click(screen.getByRole('button', { name: 'ثبت بررسی این گام' }));
  const submit = await screen.findByRole('button', { name: 'ثبت تصمیم این گام' });
  fireEvent.click(screen.getByRole('radio', { name: 'تأیید این گام' }));
  fireEvent.click(submit);

  const recover = await screen.findByRole('button', { name: 'پیگیری رسید تصمیم' });
  expect(screen.queryByRole('radio')).toBeNull();
  const confirmation = 'تأیید این گام ثبت شد.';
  expect(screen.queryByText(confirmation)).toBeNull();
  expect(receipt).not.toHaveBeenCalled();
  const original = decision.mock.calls[0]?.[0];
  if (!original) throw new Error('Missing decision form');

  fireEvent.click(recover);
  const status = (await screen.findByText(confirmation)).closest('[role="status"]');
  expect(status?.textContent).toContain(
    'این رسید فقط مربوط به تصمیم همین گام است و صدور سفارش خرید را تأیید نمی‌کند.',
  );
  expect(screen.queryByRole('button')).toBeNull();
  expect(decision).toHaveBeenCalledTimes(1);
  expect(receipt).toHaveBeenCalledTimes(1);
  expect(receipt.mock.calls[0]?.[0]).toBe(original);
  expect(Object.fromEntries(original)).toEqual({
    csrf: 'fixture',
    proof: 'recorded',
    decision: 'GRANT',
  });
});
