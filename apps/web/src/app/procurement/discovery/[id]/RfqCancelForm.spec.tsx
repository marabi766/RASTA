import { fireEvent, render, screen } from '@testing-library/react';

import { BASELINE_FIELD, CSRF_FIELD } from '@/lib/form-fields';

import { checkRfqCancel, submitRfqCancel } from './cancel-actions';
import { RfqCancelForm } from './RfqCancelForm';

jest.mock('./cancel-actions', () => ({ submitRfqCancel: jest.fn(), checkRfqCancel: jest.fn() }));

it('requires a deliberate choice, locks it on an uncertain reply and stops on reload', async () => {
  const submit = jest.mocked(submitRfqCancel);
  submit
    .mockResolvedValueOnce({ kind: 'UNCONFIRMED', correlationId: 'COR-ORIGINAL' })
    .mockResolvedValueOnce({ kind: 'RELOAD', message: 'صفحه را تازه کنید.' });
  render(
    <RfqCancelForm
      csrfToken="csrf"
      reasons={[
        { code: 'BUYER_REQUEST', baseline: 'first' },
        { code: 'CUSTOM_REASON', baseline: 'second' },
      ]}
    />,
  );
  const reason = screen.getByRole('combobox', { name: /دلیل لغو/ });
  const button = screen.getByRole('button', { name: 'تأیید لغو استعلام' });
  expect(reason).toBeRequired();
  fireEvent.click(button);
  expect(submit).not.toHaveBeenCalled();
  fireEvent.change(reason, { target: { value: 'second' } });
  fireEvent.click(button);
  await screen.findByText(/کد پیگیری: COR-ORIGINAL/);
  expect(reason).toBeDisabled();
  expect(reason).toHaveValue('second');
  fireEvent.click(screen.getByRole('button', { name: 'تلاش دوباره با همان دلیل' }));
  await screen.findByText('صفحه را تازه کنید.');
  expect(button).toBeDisabled();
  expect(submit).toHaveBeenCalledTimes(2);
  for (const [, form] of submit.mock.calls) {
    expect(form.getAll(BASELINE_FIELD)).toEqual(['second']);
    expect(form.getAll(CSRF_FIELD)).toEqual(['csrf']);
  }
});

it('checks a lost reply without resending and only shows cancellation after a confirmed read', async () => {
  const submit = jest.mocked(submitRfqCancel).mockReset();
  submit.mockResolvedValueOnce({
    kind: 'UNCONFIRMED',
    correlationId: 'COR-FIRST',
    submissionId: 'sample-choice',
  });
  const check = jest.mocked(checkRfqCancel);
  check
    .mockRejectedValueOnce(new Error('private-marker'))
    .mockResolvedValueOnce({ kind: 'UNAVAILABLE' })
    .mockResolvedValueOnce({ kind: 'UNCHANGED' })
    .mockResolvedValueOnce({ kind: 'CANCELLED' });
  render(
    <RfqCancelForm csrfToken="csrf" reasons={[{ code: 'BUYER_REQUEST', baseline: 'first' }]} />,
  );
  fireEvent.change(screen.getByRole('combobox'), { target: { value: 'first' } });
  fireEvent.click(screen.getByRole('button', { name: 'تأیید لغو استعلام' }));
  const read = await screen.findByRole('button', { name: 'بررسی وضعیت لغو' });
  for (const message of [/خوانده نشد/, /خوانده نشد/, /تغییری نکرده/]) {
    fireEvent.click(read);
    await screen.findByText(message);
    expect(screen.getByText(/COR-FIRST/)).toBeInTheDocument();
    expect(screen.queryByText(/لغو شده است|private-marker/)).toBeNull();
  }
  fireEvent.click(read);
  expect(await screen.findByRole('status')).toHaveTextContent(/استعلام لغو شده است.*COR-FIRST/);
  expect(screen.queryByRole('button')).toBeNull();
  expect(submit).toHaveBeenCalledTimes(1);
  expect(check).toHaveBeenCalledTimes(4);
  for (const [held, form] of check.mock.calls) {
    expect(held).toBe('sample-choice');
    expect(form.getAll(BASELINE_FIELD)).toEqual(['first']);
    expect(form.getAll(CSRF_FIELD)).toEqual(['csrf']);
  }
});
