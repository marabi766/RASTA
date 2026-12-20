import { fireEvent, render, screen } from '@testing-library/react';

import { BASELINE_FIELD, CSRF_FIELD } from '@/lib/form-fields';

import { submitRfqCancel } from './cancel-actions';
import { RfqCancelForm } from './RfqCancelForm';

jest.mock('./cancel-actions', () => ({ submitRfqCancel: jest.fn() }));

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
