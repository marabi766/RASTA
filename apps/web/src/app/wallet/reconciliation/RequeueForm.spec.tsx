/** @jest-environment jsdom */
import { fireEvent, render, screen } from '@testing-library/react';
import { CSRF_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
import { submitRequeue } from './actions';
import { ReconciliationForm } from './RequeueForm';

jest.mock('./actions', () => ({
  submitRequeue: jest.fn(),
  submitProposal: jest.fn(),
  submitRejection: jest.fn(),
}));

it('checks a lost requeue response without resubmitting the command, even after an inconclusive check', async () => {
  const submissionId = 'original-submission';
  const recordedAt = '2026-02-01T10:01:00.000Z';
  const reason = 'بررسی دوبارهٔ تراکنش';
  const check = { name: 'بررسی وضعیت بدون ارسال دوباره' };
  const submit = jest.mocked(submitRequeue);
  submit
    .mockRejectedValueOnce(new Error('timeout'))
    .mockResolvedValueOnce({ kind: 'UNCONFIRMED', correlationId: '-', submissionId, checked: true })
    .mockResolvedValueOnce({ kind: 'REQUEUE_RECORDED', recordedAt });
  render(
    <ReconciliationForm
      operation="requeue"
      csrfToken="form-token"
      ticket="original-ticket"
      submissionId={submissionId}
    />,
  );
  expect(screen.queryByRole('button', check)).toBeNull();
  fireEvent.change(screen.getByRole('textbox'), { target: { value: reason } });
  fireEvent.click(screen.getByRole('checkbox'));
  fireEvent.click(screen.getByRole('button', { name: 'بازگرداندن به صف بررسی' }));

  fireEvent.click(await screen.findByRole('button', check));
  await screen.findByText(/نتیجه همچنان نامشخص است/);
  expect(screen.queryByRole('status')).toBeNull();
  expect(screen.getByRole('textbox').hasAttribute('readonly')).toBe(true);
  fireEvent.click(screen.getByRole('button', check));
  const receipt = await screen.findByRole('status');
  expect(receipt.querySelector('time')?.dateTime).toBe(recordedAt);
  expect(receipt.textContent).toContain('این به معنی تکمیل بازپرداخت نیست');
  expect(screen.queryByRole('button')).toBeNull();

  expect(submit).toHaveBeenCalledTimes(3);
  expect(submit.mock.calls[0]?.[1].get('confirm')).toBe('requeue');
  for (const [previous, form] of submit.mock.calls.slice(1)) {
    expect(previous).toMatchObject({ kind: 'UNCONFIRMED', submissionId });
    expect(Object.fromEntries(form)).toEqual({
      checkRequeue: '1',
      [CSRF_FIELD]: 'form-token',
      [SUBMISSION_FIELD]: submissionId,
      ticket: 'original-ticket',
      reason,
    });
  }
});

it('shows the confirmed requeue result and removes submission and receipt lookup controls', async () => {
  const reason = 'بررسی دوبارهٔ تراکنش';
  const submit = jest.mocked(submitRequeue);
  submit.mockResolvedValueOnce({ kind: 'CONFIRMED' });
  render(
    <ReconciliationForm
      operation="requeue"
      csrfToken="form-token"
      ticket="original-ticket"
      submissionId="original-submission"
    />,
  );

  fireEvent.change(screen.getByRole('textbox'), { target: { value: reason } });
  fireEvent.click(screen.getByRole('checkbox'));
  fireEvent.click(screen.getByRole('button', { name: 'بازگرداندن به صف بررسی' }));

  const result = await screen.findByRole('status');
  expect(result.textContent).toContain('درخواست بررسی دوباره ثبت شد.');
  expect(result.textContent).toContain('این به معنی تکمیل بازپرداخت نیست');
  expect(screen.queryByRole('form')).toBeNull();
  expect(screen.queryByRole('textbox')).toBeNull();
  expect(screen.queryByRole('checkbox')).toBeNull();
  expect(screen.queryByRole('button')).toBeNull();
  expect(screen.queryByRole('link')).toBeNull();
  expect(submit).toHaveBeenCalledTimes(1);
  expect(submit.mock.calls[0]?.[1].has('checkRequeue')).toBe(false);
});
