import { fireEvent, render, screen } from '@testing-library/react';

import { BASELINE_FIELD } from '@/lib/form-fields';
import { RfqOpeningForm } from './RfqOpeningForm';
import { submitOpening } from './opening-actions';

jest.mock('./opening-actions', () => ({ submitOpening: jest.fn() }));

const submit = jest.mocked(submitOpening);
beforeEach(() => {
  submit.mockReset();
});
const fields = { csrfToken: 'csrf', propose: 'signed-propose', confirm: 'signed-confirm' };

it('shows only a read-only handoff after proposing and drops it on navigation', async () => {
  submit.mockResolvedValueOnce({ kind: 'PROPOSED', code: 'temporary-code' });
  const view = render(<RfqOpeningForm {...fields} />);
  fireEvent.change(screen.getByRole('combobox'), { target: { value: fields.propose } });
  fireEvent.click(screen.getByRole('button'));
  const output = await screen.findByRole('textbox');
  expect(output).toHaveValue('temporary-code');
  expect(output).toHaveAttribute('readonly');
  expect(output).toHaveAttribute('autocomplete', 'off');
  expect(screen.queryByRole('button')).toBeNull();
  expect(submit.mock.calls[0]?.[1].has('handoff')).toBe(false);
  view.unmount();
  render(<RfqOpeningForm {...fields} />);
  expect(screen.queryByDisplayValue('temporary-code')).toBeNull();
  expect(
    [location.href, JSON.stringify(localStorage), JSON.stringify(sessionStorage)].join(''),
  ).not.toContain('temporary-code');
});

it('locks the confirmation and retries it unchanged, then clears the handoff on refusal', async () => {
  submit
    .mockResolvedValueOnce({ kind: 'UNCONFIRMED', correlationId: 'COR-ORIGINAL' })
    .mockResolvedValueOnce({ kind: 'RELOAD' });
  render(<RfqOpeningForm {...fields} />);
  const step = screen.getByRole('combobox');
  fireEvent.change(step, { target: { value: fields.confirm } });
  expect(screen.getByRole('button')).toBeDisabled();
  const input = screen.getByRole('textbox');
  expect(input).toHaveAttribute('autocomplete', 'off');
  expect(input.closest('form')).toHaveAttribute('dir', 'rtl');
  fireEvent.change(input, { target: { value: 'temporary-code' } });
  fireEvent.click(screen.getByRole('button'));
  await screen.findByText(/COR-ORIGINAL/);
  expect(step).toBeDisabled();
  expect(input).toHaveAttribute('readonly');
  fireEvent.click(screen.getByRole('button', { name: /تلاش دوباره/ }));
  await screen.findByText(/بازگشایی تأیید نشد/);
  expect(screen.queryByRole('textbox')).toBeNull();
  for (const [, form] of submit.mock.calls) {
    expect(form.getAll(BASELINE_FIELD)).toEqual([fields.confirm]);
    expect(form.getAll('handoff')).toEqual(['temporary-code']);
  }
});
