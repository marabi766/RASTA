/** @jest-environment jsdom */
import { fireEvent, render, screen } from '@testing-library/react';
import { submitReview } from './actions';
import { ReviewForm } from './ReviewForm';

jest.mock('./actions', () => ({ submitReview: jest.fn() }));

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
