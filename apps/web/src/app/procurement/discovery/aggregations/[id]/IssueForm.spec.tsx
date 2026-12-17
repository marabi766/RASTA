/** @jest-environment jsdom */
import { AggregationActions } from './AggregationActions';
import { submitAggregationCancel } from './cancel-actions';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { IssueForm } from './IssueForm';
import { submitRfqIssue } from './issue-actions';

jest.mock('./issue-actions', () => ({ submitRfqIssue: jest.fn() }));

it('preserves the remaining criterion and retries a lost reply with the frozen original form', async () => {
  const submit = jest.mocked(submitRfqIssue);
  const href = '/procurement/discovery/RFQ-1';
  submit
    .mockRejectedValueOnce(new Error('sealed-sentinel'))
    .mockResolvedValueOnce({ kind: 'CONFIRMED', href });
  render(
    <IssueForm
      fields={{ csrfToken: 'csrf', baseline: 'initial-token' }}
      maxCriteria={50}
      natures={['INQUIRY']}
    />,
  );
  const field = screen.getByLabelText(/شناسه سازمان‌های دعوت/);
  const form = field.closest('form');
  if (!form) throw new Error('Missing issue form');
  fireEvent.change(field, { target: { value: 'ORG-B' } });
  fireEvent.change(screen.getByLabelText(/ماهیت خرید/), { target: { value: 'INQUIRY' } });
  fireEvent.change(screen.getByLabelText(/مهلت دریافت پیشنهادها/), {
    target: { value: '۱۴۰۵/۰۶/۲۸ ۲۳:۵۹' },
  });
  fireEvent.click(screen.getByText('افزودن معیار'));
  fireEvent.change(screen.getAllByLabelText(/کد معیار/)[1]!, { target: { value: 'QUALITY' } });
  fireEvent.click(screen.getByText('حذف معیار ۱'));
  fireEvent.change(screen.getByLabelText(/عنوان معیار/), { target: { value: 'کیفیت' } });
  fireEvent.change(screen.getByLabelText(/روش امتیازدهی/), { target: { value: 'PASS_FAIL' } });
  fireEvent.change(screen.getByLabelText(/حداکثر امتیاز/), { target: { value: '۱' } });
  fireEvent.change(screen.getByLabelText(/وزن به واحد پایه/), { target: { value: '۱۰۰۰۰' } });
  expect(form.checkValidity()).toBe(true);
  fireEvent.submit(form);
  fireEvent.submit(form);
  const retry = await screen.findByRole('button', { name: 'بررسی دوباره همین درخواست' });
  expect(submit).toHaveBeenCalledTimes(1);
  expect(document.body.innerHTML).not.toContain('sealed-sentinel');
  expect(screen.queryByLabelText(/شناسه سازمان‌های دعوت/)).toBeNull();
  fireEvent.click(retry);
  expect((await screen.findByText('مشاهده استعلام')).closest('a')?.getAttribute('href')).toBe(href);
  const post = submit.mock.calls[0]![1];
  expect(post.get('quotationClosingAt')).toBe('2026-09-19T23:59');
  expect(post.get('invitedSupplierOrganizationIds')).toBe('ORG-B');
  expect(post.get('code.0')).toBe('QUALITY');
  expect(post.has('code.1')).toBe(false);
  expect(submit.mock.calls[1]![1]).toBe(post);
});

const mockRefresh = jest.fn();
jest.mock('next/navigation', () => ({ useRouter: () => ({ refresh: mockRefresh }) }));
jest.mock('./cancel-actions', () => ({ submitAggregationCancel: jest.fn() }));

it('locks issuance and retries only the frozen cancellation after a lost response', async () => {
  const submit = jest.mocked(submitAggregationCancel);
  submit
    .mockRejectedValueOnce(new Error('private-error'))
    .mockResolvedValueOnce({ kind: 'CONFIRMED' });
  const fields = { csrfToken: 'csrf', baseline: 'signed-cancel' };
  render(
    <AggregationActions
      issue={{ fields, maxCriteria: 50, natures: ['INQUIRY'] }}
      cancel={fields}
    />,
  );
  const field = screen.getByLabelText(/دلیل لغو خرید تجمیعی/);
  const form = field.closest('form');
  if (!form) throw new Error('Missing cancel form');
  fireEvent.change(field, { target: { value: 'synthetic-reason' } });
  fireEvent.submit(form);
  fireEvent.submit(form);
  const retry = await screen.findByRole('button', { name: 'بررسی دوباره همین درخواست' });
  expect(submit).toHaveBeenCalledTimes(1);
  expect(mockRefresh).not.toHaveBeenCalled();
  expect(screen.queryByLabelText(/دلیل لغو خرید تجمیعی/)).toBeNull();
  expect(screen.queryByLabelText(/شناسه سازمان‌های دعوت/)).toBeNull();
  expect(document.body.innerHTML).not.toContain('private-error');
  fireEvent.click(retry);
  await screen.findByText('لغو خرید تجمیعی تأیید شد.');
  expect(mockRefresh).toHaveBeenCalledTimes(1);
  const post = submit.mock.calls[0]![1];
  expect(post.get('reason')).toBe('synthetic-reason');
  expect(submit.mock.calls[1]![1]).toBe(post);
});

it('preserves the RFQ draft after reason validation and observes the digest retry delay', async () => {
  jest.useFakeTimers();
  try {
    const submit = jest.mocked(submitAggregationCancel).mockClear();
    submit
      .mockResolvedValueOnce({ kind: 'INVALID', message: 'دلیل نامعتبر است' })
      .mockResolvedValueOnce({ kind: 'UNCONFIRMED', correlationId: '-', retryAfterSeconds: 1 });
    const fields = { csrfToken: 'csrf', baseline: 'signed-cancel' };
    render(
      <AggregationActions
        issue={{ fields, maxCriteria: 50, natures: ['INQUIRY'] }}
        cancel={fields}
      />,
    );
    const invitees = screen.getByLabelText(/شناسه سازمان‌های دعوت/);
    fireEvent.change(invitees, { target: { value: 'ORG-B' } });
    const field = screen.getByLabelText(/دلیل لغو خرید تجمیعی/);
    const form = field.closest('form');
    if (!form) throw new Error('Missing cancel form');
    fireEvent.change(field, { target: { value: '        ' } });
    await act(async () => {
      fireEvent.submit(form);
    });
    expect(screen.getByDisplayValue('ORG-B')).toBe(invitees);
    fireEvent.change(field, { target: { value: 'synthetic-reason' } });
    await act(async () => {
      fireEvent.submit(form);
    });
    const button = screen.getByRole<HTMLButtonElement>('button', {
      name: 'بررسی دوباره همین درخواست',
    });
    expect(button.disabled).toBe(true);
    fireEvent.submit(form);
    expect(submit).toHaveBeenCalledTimes(2);
    act(() => {
      jest.advanceTimersByTime(1000);
    });
    expect(button.disabled).toBe(false);
  } finally {
    jest.useRealTimers();
  }
});
