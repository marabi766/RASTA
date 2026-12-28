import { fireEvent, render, screen } from '@testing-library/react';

import { BASELINE_FIELD, CSRF_FIELD } from '@/lib/form-fields';
import { RfqOpeningForm } from './RfqOpeningForm';
import { checkRfqOpening, submitOpening } from './opening-actions';

jest.mock('./opening-actions', () => ({ submitOpening: jest.fn(), checkRfqOpening: jest.fn() }));

const submit = jest.mocked(submitOpening);
const check = jest.mocked(checkRfqOpening);
const fields = { csrfToken: 'csrf', propose: 'signed-propose', confirm: 'signed-confirm' };
beforeEach(() => {
  submit.mockReset();
  check.mockReset();
});

it('explains audited evaluation before confirmation and offers no access on refusal', async () => {
  submit.mockResolvedValueOnce({ kind: 'RELOAD' });
  render(<RfqOpeningForm {...fields} />);
  const step = screen.getByRole('combobox');
  fireEvent.change(step, { target: { value: fields.propose } });
  expect(screen.queryByText(/اطلاعات ارزیابی ثبت می‌شود/)).toBeNull();
  fireEvent.change(step, { target: { value: fields.confirm } });
  expect(screen.getByText(/اطلاعات ارزیابی ثبت می‌شود/)).toBeInTheDocument();
  expect(screen.queryByRole('link')).toBeNull();
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'temporary-code' } });
  fireEvent.click(screen.getByRole('button', { name: 'تأیید بازگشایی و ورود به ارزیابی' }));
  await screen.findByText(/بازگشایی تأیید نشد/);
  expect(screen.queryByRole('link')).toBeNull();
  expect(screen.queryByRole('textbox')).toBeNull();
  expect(check).not.toHaveBeenCalled();
});

it('navigates once after confirmation and leaves a link instead of the consumed code', async () => {
  const previous = window.location.href;
  try {
    submit.mockResolvedValueOnce({ kind: 'OPENED', evaluationHref: '#rfq-review' });
    render(<RfqOpeningForm {...fields} />);
    fireEvent.change(screen.getByRole('combobox'), { target: { value: fields.confirm } });
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'temporary-code' } });
    fireEvent.click(screen.getByRole('button'));
    expect(await screen.findByRole('link', { name: 'ادامهٔ ارزیابی' })).toHaveAttribute(
      'href',
      '#rfq-review',
    );
    expect(window.location.hash).toBe('#rfq-review');
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByRole('button')).toBeNull();
    expect(submit).toHaveBeenCalledTimes(1);
    expect(submit.mock.calls[0]?.[2]).toBe('document');
    expect(check).not.toHaveBeenCalled();
  } finally {
    window.history.replaceState(null, '', previous);
  }
});

it('rechecks a lost confirmation without resending the handoff and offers an explicit evaluation link', async () => {
  const evaluationHref = '/procurement/discovery/RFQ-1?side=BUYER&review=1&assess=1#rfq-review';
  submit.mockResolvedValueOnce({ kind: 'UNCONFIRMED', correlationId: 'COR-ORIGINAL' });
  check
    .mockRejectedValueOnce(new Error('private-error'))
    .mockResolvedValueOnce({ kind: 'CLOSED' })
    .mockResolvedValueOnce({ kind: 'OPENED', evaluationHref });
  render(<RfqOpeningForm {...fields} />);
  fireEvent.change(screen.getByRole('combobox'), { target: { value: fields.confirm } });
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'temporary-code' } });
  fireEvent.click(screen.getByRole('button'));
  const button = await screen.findByRole('button', { name: 'بررسی وضعیت بازگشایی' });
  fireEvent.click(button);
  await screen.findByText(/بررسی وضعیت ممکن نشد/);
  expect(screen.queryByText(/private-error/)).toBeNull();
  expect(screen.queryByRole('link')).toBeNull();
  fireEvent.click(button);
  await screen.findByText(/هنوز باز نشده/);
  expect(screen.queryByRole('link')).toBeNull();
  expect(screen.getByText(/COR-ORIGINAL/)).toBeInTheDocument();
  fireEvent.click(button);
  const link = await screen.findByRole('link', { name: /ادامهٔ ارزیابی/ });
  expect(link).toHaveAttribute('href', evaluationHref);
  expect(link.closest('[dir]')).toHaveAttribute('dir', 'rtl');
  expect(screen.getByText(/اطلاعات ارزیابی ثبت می‌شود/)).toBeInTheDocument();
  expect(screen.queryByRole('button')).toBeNull();
  expect(screen.queryByRole('textbox')).toBeNull();
  expect(submit).toHaveBeenCalledTimes(1);
  expect(check).toHaveBeenCalledTimes(3);
  for (const [form] of check.mock.calls) {
    expect(Array.from(form.entries())).toEqual([
      [CSRF_FIELD, fields.csrfToken],
      [BASELINE_FIELD, fields.confirm],
    ]);
  }
});

it('keeps proposal recovery on the original request', async () => {
  submit.mockResolvedValueOnce({ kind: 'UNCONFIRMED', correlationId: 'COR-PROPOSE' });
  render(<RfqOpeningForm {...fields} />);
  fireEvent.change(screen.getByRole('combobox'), { target: { value: fields.propose } });
  fireEvent.click(screen.getByRole('button'));
  await screen.findByText(/COR-PROPOSE/);
  expect(screen.getByRole('button')).toHaveTextContent(/تلاش دوباره/);
  expect(check).not.toHaveBeenCalled();
});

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
