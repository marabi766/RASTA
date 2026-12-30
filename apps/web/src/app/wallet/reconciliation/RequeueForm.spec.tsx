/** @jest-environment jsdom */
import { act, fireEvent, render, screen } from '@testing-library/react';
import { CSRF_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
import { refreshRequeueStatus, submitProposal, submitRejection, submitRequeue } from './actions';
import { ReconciliationForm } from './RequeueForm';

jest.mock('./actions', () => ({
  refreshRequeueStatus: jest.fn(),
  submitRequeue: jest.fn(),
  submitProposal: jest.fn(),
  submitRejection: jest.fn(),
}));

const followUp = { name: 'پیگیری وضعیت بازپرداخت' };

describe.each([
  ['propose', 'ثبت پیشنهاد بازپرداخت', 'پیشنهاد شما ثبت شده است.'],
  ['reject', 'رد پیشنهاد', 'رد پیشنهاد از سوی شما ثبت شده است.'],
] as const)('lost %s response', (operation, label, message) => {
  const submit = jest.mocked(operation === 'propose' ? submitProposal : submitRejection);
  const submissionId = 'original-submission';
  const recordedAt = '2026-02-01T10:01:00.000Z';
  const reason = 'دلیل خصوصی\nبرای بررسی';
  const check = { name: 'بررسی وضعیت بدون ارسال دوباره' };
  const evidenceReference = 'private-evidence';
  const providerOutcome = 'NOT_REACHED';
  const lost = { kind: 'UNCONFIRMED', correlationId: '-', submissionId } as const;
  const recorded = { kind: 'RESOLUTION_RECORDED', recordedAt } as const;
  const retry = { name: 'ارسال دوبارهٔ همین درخواست' };

  beforeEach(() => {
    submit.mockReset();
  });

  function prepareDecision(): HTMLElement {
    const { container } = render(
      <ReconciliationForm
        operation={operation}
        csrfToken="form-token"
        ticket="original-ticket"
        submissionId={submissionId}
      />,
    );
    expect(screen.queryByRole('button', check)).toBeNull();
    if (operation === 'propose') {
      fireEvent.change(screen.getByRole('combobox'), { target: { value: providerOutcome } });
      fireEvent.change(screen.getByRole('textbox', { name: /شناسهٔ مدرک/ }), {
        target: { value: evidenceReference },
      });
    }
    fireEvent.change(screen.getByRole('textbox', { name: /دلیل/ }), { target: { value: reason } });
    fireEvent.click(screen.getByRole('checkbox'));
    return container;
  }

  it('checks automatically with the original fields and allows only reads while unresolved', async () => {
    submit
      .mockRejectedValueOnce(new Error('timeout'))
      .mockResolvedValueOnce({ ...lost, checked: true })
      .mockResolvedValueOnce(recorded);
    const container = prepareDecision();
    fireEvent.click(screen.getByRole('button', { name: label }));
    await screen.findByText(/نتیجه همچنان نامشخص است/);
    expect(submit).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(screen.queryByRole('button', retry)).toBeNull();
    expect(screen.queryByRole('status')).toBeNull();
    for (const field of screen.getAllByRole('textbox'))
      expect(field.hasAttribute('readonly')).toBe(true);
    if (operation === 'propose')
      expect(screen.getByRole('combobox').hasAttribute('disabled')).toBe(true);
    fireEvent.click(screen.getByRole('button', check));
    const result = await screen.findByRole('status');
    expect(result.closest('[dir="rtl"]')).not.toBeNull();
    expect(result.querySelector('time')?.dateTime).toBe(recordedAt);
    expect(result.textContent).toContain(message);
    expect(result.textContent).toContain('این به معنی تکمیل بازپرداخت نیست');
    expect(container.innerHTML).not.toContain(evidenceReference);
    expect(container.innerHTML).not.toContain(reason);
    expect(screen.queryByRole('form')).toBeNull();
    expect(screen.queryByRole('button')).toBeNull();
    expect(submit).toHaveBeenCalledTimes(3);
    expect(submit.mock.calls[0]?.[1].get('confirm')).toBe(operation);
    for (const [previous, form] of submit.mock.calls.slice(1)) {
      expect(previous).toMatchObject({ kind: 'UNCONFIRMED', submissionId });
      expect(Object.fromEntries(form)).toEqual({
        checkResolution: '1',
        [CSRF_FIELD]: 'form-token',
        [SUBMISSION_FIELD]: submissionId,
        ticket: 'original-ticket',
        reason,
        ...(operation === 'propose' && { providerOutcome, evidenceReference }),
      });
    }
  });

  it('shows a committed decision after one automatic read and never repeats the command', async () => {
    submit.mockResolvedValueOnce(lost).mockResolvedValueOnce(recorded);
    const container = prepareDecision();
    fireEvent.click(screen.getByRole('button', { name: label }));
    const result = await screen.findByRole('status');
    expect(result.textContent).toContain(message);
    expect(result.textContent).toContain('این به معنی تکمیل بازپرداخت نیست');
    expect(result.querySelector('time')?.dateTime).toBe(recordedAt);
    expect(container.innerHTML).not.toContain(evidenceReference);
    expect(container.innerHTML).not.toContain(reason);
    expect(screen.queryByRole('form')).toBeNull();
    expect(submit).toHaveBeenCalledTimes(2);
    expect(submit.mock.calls[1]?.[1].get('checkResolution')).toBe('1');
    expect(submit.mock.calls[1]?.[1].has('confirm')).toBe(false);
  });

  it('requires fresh consent after an unchanged case and checks a lost same-key retry only once', async () => {
    submit
      .mockResolvedValueOnce(lost)
      .mockResolvedValueOnce({ ...lost, checked: true, retryAllowed: true })
      .mockRejectedValueOnce(new Error('timeout'))
      .mockRejectedValueOnce(new Error('private-error'));
    const container = prepareDecision();
    const form = screen.getByRole('form');
    act(() => {
      fireEvent.submit(form);
      fireEvent.submit(form);
    });
    const resend = await screen.findByRole('button', retry);
    expect(submit).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('status')).toBeNull();
    expect(screen.getByRole('checkbox', { checked: false })).toBeTruthy();
    for (const field of screen.getAllByRole('textbox'))
      expect(field.hasAttribute('readonly')).toBe(true);
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(resend);
    await screen.findByText(/ثبت این درخواست قابل تأیید نبود/);
    expect(submit).toHaveBeenCalledTimes(4);
    expect(Object.fromEntries(submit.mock.calls[2]![1])).toEqual(
      Object.fromEntries(submit.mock.calls[0]![1]),
    );
    expect(submit.mock.calls[3]?.[1].get('checkResolution')).toBe('1');
    expect(submit.mock.calls[3]?.[1].has('confirm')).toBe(false);
    expect(container.innerHTML).not.toContain('private-error');
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(screen.queryByRole('button', retry)).toBeNull();
    expect(screen.getByRole('button', check)).toBeTruthy();
  });
});

it('automatically checks a lost requeue response and offers only reads after an inconclusive check', async () => {
  const submissionId = 'original-submission';
  const recordedAt = '2026-02-01T10:01:00.000Z';
  const reason = 'بررسی دوبارهٔ تراکنش';
  const check = { name: 'بررسی وضعیت بدون ارسال دوباره' };
  const submit = jest.mocked(submitRequeue);
  submit
    .mockRejectedValueOnce(new Error('timeout'))
    .mockResolvedValueOnce({ kind: 'UNCONFIRMED', correlationId: '-', submissionId, checked: true })
    .mockResolvedValueOnce({ kind: 'REQUEUE_RECORDED', recordedAt, statusTicket: 'recovered' });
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

  await screen.findByText(/نتیجه همچنان نامشخص است/);
  expect(submit).toHaveBeenCalledTimes(2);
  expect(screen.queryByRole('status')).toBeNull();
  expect(screen.queryByRole('checkbox')).toBeNull();
  expect(screen.queryByRole('button', { name: /ارسال دوبارهٔ همین درخواست/ })).toBeNull();
  expect(screen.queryByRole('button', followUp)).toBeNull();
  expect(screen.getByRole('textbox').hasAttribute('readonly')).toBe(true);
  fireEvent.click(screen.getByRole('button', check));
  const receipt = await screen.findByRole('status');
  expect(receipt.querySelector('time')?.dateTime).toBe(recordedAt);
  expect(receipt.textContent).toContain('این به معنی تکمیل بازپرداخت نیست');
  expect(refreshRequeueStatus).not.toHaveBeenCalled();
  expect(screen.queryByRole('button', check)).toBeNull();
  const doneAt = '2026-02-01T10:06:00.000Z';
  const refresh = jest.mocked(refreshRequeueStatus);
  refresh
    .mockResolvedValueOnce({ kind: 'CLOSED', doneAt, progress: null })
    .mockResolvedValueOnce({ kind: 'CLOSED', doneAt, progress: 'CAPTURED' });
  fireEvent.click(screen.getByRole('button', followUp));
  const closed = await screen.findByText(/پایان بررسی به معنی تأیید برگشت وجه نیست/);
  expect(closed.querySelector('time')?.dateTime).toBe(doneAt);
  expect(screen.getByRole('alert').textContent).toContain('وضعیت فعلی پرداخت قابل تأیید نیست');
  expect(screen.queryByText('نتیجهٔ درگاه پرداخت')).toBeNull();
  expect(screen.queryByText('سند برگشت در دفتر کل')).toBeNull();
  fireEvent.click(screen.getByRole('button', followUp));
  await screen.findByText('نتیجهٔ بازپرداخت هنوز مشخص نیست.');
  expect(screen.getByText('ثبت سند برگشت این پرداخت در دفتر کل قابل تأیید نیست.')).toBeTruthy();
  expect(
    screen.queryByText(/درگاه بازپرداخت را گزارش کرده|ثبت سند برگشت وجه در دفتر کل/),
  ).toBeNull();
  expect(screen.queryByRole('alert')).toBeNull();
  expect(receipt.isConnected).toBe(true);
  expect(refresh).toHaveBeenCalledTimes(2);
  for (const [form] of refresh.mock.calls)
    expect(Object.fromEntries(form)).toEqual({
      [CSRF_FIELD]: 'form-token',
      statusTicket: 'recovered',
    });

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

it.each(['confirmed', 'recorded', 'disconnected'])(
  'keeps the original unconfirmed requeue through automatic recovery (%s)',
  async (firstRead) => {
    const submissionId = 'original-submission';
    const lost = { kind: 'UNCONFIRMED', correlationId: 'original', submissionId } as const;
    const reason = 'بررسی دوباره\nپس از اختلال';
    const submit = jest.mocked(submitRequeue);
    submit.mockResolvedValueOnce(lost);
    if (firstRead === 'disconnected') submit.mockRejectedValueOnce(new Error('private-error'));
    if (firstRead === 'confirmed') {
      submit.mockResolvedValueOnce({ kind: 'REQUEUE_CONFIRMED', statusTicket: 'verified' });
    } else {
      submit.mockResolvedValueOnce({
        kind: 'REQUEUE_RECORDED',
        recordedAt: '2026-02-01T10:01:00.000Z',
        statusTicket: 'recovered',
      });
    }
    render(
      <ReconciliationForm
        operation="requeue"
        csrfToken="form-token"
        ticket="original-ticket"
        submissionId={submissionId}
      />,
    );
    fireEvent.change(screen.getByRole('textbox'), { target: { value: reason } });
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: 'بازگرداندن به صف بررسی' }));

    if (firstRead === 'disconnected') {
      const alert = await screen.findByRole('alert');
      expect(alert.textContent).toContain('نتیجه همچنان نامشخص است');
      expect(alert.textContent).not.toContain('private-error');
      expect(submit).toHaveBeenCalledTimes(2);
      expect(screen.queryByRole('status')).toBeNull();
      expect(screen.getAllByRole('button')).toHaveLength(1);
      fireEvent.click(screen.getByRole('button', { name: 'بررسی وضعیت بدون ارسال دوباره' }));
    }
    const receipt = await screen.findByRole('status');
    if (firstRead === 'confirmed') {
      expect(receipt.textContent).toContain('رسید درخواست اصلی شما برای بازگرداندن به صف تأیید شد');
      expect(receipt.querySelector('time')).toBeNull();
    } else {
      expect(receipt.textContent).toContain('با همین دلیل ثبت شده است');
      expect(receipt.textContent).toContain('رسید درخواست اصلی هنوز تأیید نشده است');
    }
    expect(receipt.textContent).not.toContain(reason);
    expect(receipt.textContent).toContain('این به معنی تکمیل بازپرداخت نیست');
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(submit).toHaveBeenCalledTimes(firstRead === 'disconnected' ? 3 : 2);
    expect(submit.mock.calls[0]?.[1].get('confirm')).toBe('requeue');
    for (const [previous, form] of submit.mock.calls.slice(1)) {
      expect(previous).toMatchObject(lost);
      expect(Object.fromEntries(form)).toEqual({
        checkRequeue: '1',
        [CSRF_FIELD]: 'form-token',
        [SUBMISSION_FIELD]: submissionId,
        ticket: 'original-ticket',
        reason,
      });
    }
    expect(refreshRequeueStatus).not.toHaveBeenCalled();
  },
);

it('keeps the receipt through retries, a verified reversal and failed reads without resubmitting', async () => {
  const reason = 'بررسی دوبارهٔ تراکنش';
  const submit = jest.mocked(submitRequeue);
  submit.mockResolvedValueOnce({ kind: 'CONFIRMED', statusTicket: 'status-only' });
  const nextAttemptAt = '2026-02-01T10:03:00.000Z';
  const doneAt = '2026-02-01T10:04:00.000Z';
  const postedAt = '2026-02-01T10:04:00.020Z';
  const refresh = jest.mocked(refreshRequeueStatus);
  refresh
    .mockResolvedValueOnce({ kind: 'PENDING', attempts: 2, nextAttemptAt })
    .mockResolvedValueOnce({ kind: 'POSTED', doneAt, postedAt, progress: 'REFUNDED' })
    .mockRejectedValueOnce(new Error('private-error'))
    .mockResolvedValueOnce({ kind: 'UNAVAILABLE' })
    .mockResolvedValueOnce({ kind: 'POSTED', doneAt, postedAt, progress: 'REFUNDED' });
  render(
    <ReconciliationForm
      operation="requeue"
      csrfToken="form-token"
      ticket="original-ticket"
      submissionId="original-submission"
      paymentLink={<a href="/wallet?refundSelection=signed">مشاهدهٔ پرداخت در کیف پول</a>}
    />,
  );

  expect(screen.getByRole('link').getAttribute('href')).toBe('/wallet?refundSelection=signed');
  fireEvent.change(screen.getByRole('textbox'), { target: { value: reason } });
  fireEvent.click(screen.getByRole('checkbox'));
  fireEvent.click(screen.getByRole('button', { name: 'بازگرداندن به صف بررسی' }));

  const result = await screen.findByRole('status');
  expect(result.textContent).toContain('درخواست بررسی دوباره ثبت شد.');
  expect(result.textContent).toContain('این به معنی تکمیل بازپرداخت نیست');
  expect(screen.queryByRole('form')).toBeNull();
  expect(screen.queryByRole('textbox')).toBeNull();
  expect(screen.queryByRole('checkbox')).toBeNull();
  expect(screen.getAllByRole('button')).toHaveLength(1);
  expect(screen.queryByRole('link')).toBeNull();
  const check = screen.getByRole('button', followUp);
  expect(check.closest('[dir="rtl"]')).not.toBeNull();
  fireEvent.click(check);
  const pending = await screen.findByText(/پرونده در صف بررسی است/);
  expect(pending.textContent).toContain('۲');
  expect(pending.querySelector('time')?.dateTime).toBe(nextAttemptAt);
  expect(screen.queryByText('نتیجهٔ درگاه پرداخت')).toBeNull();
  fireEvent.click(check);
  const posted = await screen.findByText(/ثبت سند برگشت وجه در دفتر کل شبیه‌سازی‌شده تأیید شد/);
  const gateway = screen.getByText('درگاه بازپرداخت را گزارش کرده است.');
  expect(gateway.closest('dl')).toBe(posted.closest('dl'));
  expect(
    Array.from(
      posted.closest('[role="status"]')!.querySelectorAll('time'),
      (time) => time.dateTime,
    ),
  ).toEqual([doneAt, postedAt]);
  expect(pending.isConnected).toBe(false);
  for (const readCount of [3, 4]) {
    fireEvent.click(check);
    const alert = await screen.findByRole('alert');
    expect(refresh).toHaveBeenCalledTimes(readCount);
    expect(alert.textContent).toContain('وضعیت کنونی یا سند برگشت وجه');
    expect(alert.textContent).not.toContain('private-error');
    expect(posted.isConnected).toBe(false);
    expect(gateway.isConnected).toBe(false);
    expect(result.isConnected).toBe(true);
  }
  fireEvent.click(check);
  await screen.findByText('درگاه بازپرداخت را گزارش کرده است.');
  expect(screen.getByText(/ثبت سند برگشت وجه در دفتر کل/).querySelector('time')?.dateTime).toBe(
    postedAt,
  );
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.queryByRole('link')).toBeNull();
  for (const [form] of refresh.mock.calls)
    expect(Object.fromEntries(form)).toEqual({
      [CSRF_FIELD]: 'form-token',
      statusTicket: 'status-only',
    });
  expect(submit).toHaveBeenCalledTimes(1);
  expect(submit.mock.calls[0]?.[1].has('checkRequeue')).toBe(false);
});
