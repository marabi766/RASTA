/** @jest-environment jsdom */
import { fireEvent, render, screen, within } from '@testing-library/react';
import { SESSION_REFUSAL_MESSAGES } from '@/lib/session-refusal';
import { submitDecision, submitDecisionReceipt, submitReview } from './actions';
import { ReviewForm } from './ReviewForm';

jest.mock('./actions', () => ({
  submitReview: jest.fn(),
  submitDecision: jest.fn(),
  submitDecisionReceipt: jest.fn(),
}));

const refreshHref = '/procurement/discovery/approvals?refresh=opaque-step&ctx=opaque-scope';

function renderReview(): void {
  render(
    <ReviewForm
      csrf="fixture"
      review="sealed"
      refreshLink={<a href={refreshHref}>به‌روزرسانی این گام</a>}
    />,
  );
}

async function confirmedRetry(): Promise<HTMLButtonElement> {
  const retry = await screen.findByRole<HTMLButtonElement>('button', {
    name: 'تلاش دوباره برای ثبت بررسی',
  });
  expect(screen.getByRole('alert').textContent).toContain('نتیجهٔ ثبت بررسی مشخص نیست.');
  expect(screen.queryByRole('radio')).toBeNull();
  const confirmation = screen.getByRole<HTMLInputElement>('checkbox');
  if (!confirmation.checked) fireEvent.click(confirmation);
  return retry;
}

function expectSameReview(attempts: number): void {
  expect(submitReview).toHaveBeenCalledTimes(attempts);
  for (const [form] of jest.mocked(submitReview).mock.calls)
    expect(Object.fromEntries(form)).toEqual({
      csrf: 'fixture',
      review: 'sealed',
      confirmed: 'yes',
    });
  expect(submitDecision).not.toHaveBeenCalled();
  expect(submitDecisionReceipt).not.toHaveBeenCalled();
}

it('requires confirmation and keeps the same review after losing the server action reply', async () => {
  const submit = jest.mocked(submitReview);
  submit.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({ kind: 'RECORDED' });
  renderReview();
  const checkbox = screen.getByRole('checkbox', { name: /شرایط و مبلغ/ });
  const button = screen.getByRole('button', { name: 'ثبت بررسی این گام' });
  fireEvent.click(button);
  expect(submit).not.toHaveBeenCalled();

  fireEvent.click(checkbox);
  fireEvent.click(button);
  fireEvent.click(await confirmedRetry());
  const status = await screen.findByRole('status');
  expect(status.textContent).toContain('بررسی این گام ثبت شد');
  expect(status.textContent).toContain('به معنای تأیید یا رد درخواست یا صدور سفارش خرید نیست');
  expect(screen.queryByRole('button')).toBeNull();
  expectSameReview(2);
});

it('keeps an unavailable retry uncertain and offers a decision only after a recorded retry with proof', async () => {
  jest
    .mocked(submitReview)
    .mockResolvedValueOnce({ kind: 'UNKNOWN_OUTCOME' })
    .mockResolvedValueOnce({ kind: 'UNAVAILABLE' })
    .mockResolvedValueOnce({ kind: 'RECORDED', proof: 'recorded' });
  renderReview();
  fireEvent.click(screen.getByRole('checkbox'));
  fireEvent.click(screen.getByRole('button'));
  fireEvent.click(await confirmedRetry());
  fireEvent.click(await confirmedRetry());
  const decision = await screen.findByRole('button', { name: 'ثبت تصمیم این گام' });
  expect(decision.hasAttribute('disabled')).toBe(true);
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.getByRole('status').textContent).toContain(
    'به معنای تأیید یا رد درخواست یا صدور سفارش خرید نیست',
  );
  expectSameReview(3);
});

it.each(['NO_SESSION', 'NO_ORGANIZATION', 'SESSION_UNAVAILABLE'] as const)(
  'shows %s on a refused retry without settling the lost review or exposing stale controls',
  async (reason) => {
    jest
      .mocked(submitReview)
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ kind: 'REFUSED', reason });
    renderReview();
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button'));
    fireEvent.click(await confirmedRetry());

    await screen.findByText(SESSION_REFUSAL_MESSAGES[reason]);
    expect(screen.getByRole('alert').textContent).toContain('نتیجهٔ ثبت بررسی مشخص نیست.');
    expect(screen.queryByText(/از همین فرم دوباره تلاش کنید/)).toBeNull();
    expect(screen.queryByRole('status')).toBeNull();
    expect(screen.queryByRole('link')).toBeNull();
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(screen.queryByRole('radio')).toBeNull();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByText(/سفارش خرید|ثبت شد/)).toBeNull();
    expect(document.querySelector('form')).toBeNull();
    expect(document.body.innerHTML).not.toMatch(/fixture|sealed|opaque-step|opaque-scope/);
    expectSameReview(2);
  },
);

it('drops a queued submission when the pending review retry loses its session', async () => {
  jest
    .mocked(submitReview)
    .mockResolvedValueOnce({ kind: 'UNKNOWN_OUTCOME' })
    .mockResolvedValueOnce({ kind: 'REFUSED', reason: 'NO_SESSION' });
  renderReview();
  fireEvent.click(screen.getByRole('checkbox'));
  fireEvent.click(screen.getByRole('button'));
  const retry = await confirmedRetry();
  const form = retry.form;
  if (!form) throw new Error('Missing review form');
  fireEvent.click(retry);
  expect(retry.disabled).toBe(true);
  fireEvent.submit(form);

  await screen.findByText(SESSION_REFUSAL_MESSAGES.NO_SESSION);
  expect(screen.getByRole('alert').textContent).toContain('نتیجهٔ ثبت بررسی مشخص نیست.');
  expect(document.querySelector('form')).toBeNull();
  expectSameReview(2);
});

it('reports a first refusal without claiming a lost review', async () => {
  jest.mocked(submitReview).mockResolvedValueOnce({ kind: 'REFUSED', reason: 'NO_SESSION' });
  renderReview();
  fireEvent.click(screen.getByRole('checkbox'));
  fireEvent.click(screen.getByRole('button'));
  expect((await screen.findByRole('alert')).textContent).toBe(SESSION_REFUSAL_MESSAGES.NO_SESSION);
  expect(document.querySelector('form')).toBeNull();
  expect(screen.queryByRole('link')).toBeNull();
  expectSameReview(1);
});

async function submitRejection(): Promise<void> {
  jest.mocked(submitReview).mockResolvedValueOnce({ kind: 'RECORDED', proof: 'recorded' });
  renderReview();
  fireEvent.click(screen.getByRole('checkbox'));
  fireEvent.click(screen.getByRole('button', { name: 'ثبت بررسی این گام' }));
  fireEvent.click(await screen.findByRole('radio', { name: 'رد این گام' }));
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'نیاز به بازبینی' } });
  fireEvent.click(screen.getByRole('button', { name: 'ثبت تصمیم این گام' }));
}

it('offers only the supplied step refresh in the unavailable decision warning without replay', async () => {
  jest.mocked(submitDecision).mockResolvedValueOnce({ kind: 'UNAVAILABLE' });
  await submitRejection();
  const warning = await screen.findByRole('alert');
  const refresh = within(warning).getByRole('link', { name: 'به‌روزرسانی این گام' });
  expect(screen.getAllByRole('link')).toEqual([refresh]);
  expect(refresh.getAttribute('href')).toBe(refreshHref);
  expect(warning.textContent).toContain('تصمیم دوباره ارسال نمی‌شود');
  expect(warning.textContent).toContain('صدور سفارش خرید را تأیید نمی‌کند');
  expect(screen.queryByText('رد این گام ثبت شد.')).toBeNull();
  expect(document.querySelector('form')).toBeNull();
  expect(document.body.innerHTML).not.toMatch(/نیاز به بازبینی|recorded|fixture|sealed/);
  refresh.addEventListener('click', (event) => event.preventDefault(), { once: true });
  fireEvent.click(refresh);
  expect(submitReview).toHaveBeenCalledTimes(1);
  expect(submitDecision).toHaveBeenCalledTimes(1);
  expect(submitDecisionReceipt).not.toHaveBeenCalled();
});

it('withholds the previous session’s step link when a decision is refused', async () => {
  jest.mocked(submitDecision).mockResolvedValueOnce({ kind: 'REFUSED', reason: 'NO_SESSION' });
  await submitRejection();
  expect((await screen.findByRole('alert')).textContent).toBe(SESSION_REFUSAL_MESSAGES.NO_SESSION);
  expect(screen.queryByRole('link')).toBeNull();
  expect(screen.queryByRole('button')).toBeNull();
  expect(submitDecision).toHaveBeenCalledTimes(1);
  expect(submitDecisionReceipt).not.toHaveBeenCalled();
});

it('requires a decision after review and only recovers the original rejection after a lost reply', async () => {
  jest.mocked(submitReview).mockResolvedValueOnce({ kind: 'RECORDED', proof: 'recorded' });
  jest.mocked(submitDecision).mockRejectedValueOnce(new Error('offline'));
  jest
    .mocked(submitDecisionReceipt)
    .mockRejectedValueOnce(new TypeError('interrupted receipt read'))
    .mockResolvedValueOnce({ kind: 'UNAVAILABLE' })
    .mockResolvedValueOnce({ kind: 'CONFIRMED', decision: 'REJECTED' });
  renderReview();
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
  for (const priorLookups of [0, 1, 2]) {
    const retry = await screen.findByRole('button', lookup);
    expect(submitDecisionReceipt).toHaveBeenCalledTimes(priorLookups);
    expect(screen.getByText('نتیجهٔ ثبت تصمیم مشخص نیست.')).toBeTruthy();
    expect(screen.queryByRole('link')).toBeNull();
    expect(screen.queryByRole('radio')).toBeNull();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByText('نیاز به بازبینی')).toBeNull();
    fireEvent.click(retry);
  }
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
  expect(submitDecisionReceipt).toHaveBeenCalledTimes(3);
  for (const [form] of jest.mocked(submitDecisionReceipt).mock.calls) expect(form).toBe(original);
});

it('keeps the reviewed step until a rejection is corrected to 500 normalized code points', async () => {
  jest.mocked(submitReview).mockResolvedValueOnce({ kind: 'RECORDED', proof: 'recorded' });
  jest.mocked(submitDecision).mockResolvedValueOnce({ kind: 'CONFIRMED', decision: 'REJECTED' });
  renderReview();
  fireEvent.click(screen.getByRole('checkbox'));
  fireEvent.click(screen.getByRole('button', { name: 'ثبت بررسی این گام' }));
  const submit = await screen.findByRole('button', { name: 'ثبت تصمیم این گام' });
  fireEvent.click(screen.getByRole('radio', { name: 'رد این گام' }));
  const reason = screen.getByRole<HTMLTextAreaElement>('textbox', { name: /دلیل رد/ });
  const form = reason.form;
  if (!form) throw new Error('Missing decision form');

  // The decomposed alef and the supplementary character each count as one.
  const limit = `ا\u0653${'ب'.repeat(498)}📋`;
  for (const [value, message] of [
    ['', 'دلیل رد را وارد کنید'],
    ['  \n ', 'دلیل رد را وارد کنید'],
    ['دلیل\u202e', 'کنترل جهت متن'],
    [`${limit}ت`, '۱ نویسه کم کنید'],
  ] as const) {
    fireEvent.change(reason, { target: { value } });
    const alert = screen.getByRole('alert');
    expect(alert.textContent).toContain(message);
    expect(reason.getAttribute('aria-describedby')?.split(' ')).toContain(alert.id);
    expect(reason.getAttribute('aria-invalid')).toBe('true');
    expect(reason.value).toBe(value);
    expect(submit.hasAttribute('disabled')).toBe(true);
    fireEvent.click(submit);
    expect(fireEvent.submit(form)).toBe(false);
    expect(submitDecision).not.toHaveBeenCalled();
    expect(submitDecisionReceipt).not.toHaveBeenCalled();
  }

  const corrected = ` ${limit} `;
  fireEvent.change(reason, { target: { value: corrected } });
  expect(screen.queryByRole('alert')).toBeNull();
  expect(reason.hasAttribute('aria-invalid')).toBe(false);
  expect(submit.hasAttribute('disabled')).toBe(false);
  fireEvent.click(submit);
  await screen.findByText('رد این گام ثبت شد.');
  expect(submitReview).toHaveBeenCalledTimes(1);
  expect(submitDecision).toHaveBeenCalledTimes(1);
  expect(submitDecisionReceipt).not.toHaveBeenCalled();
  const decision = jest.mocked(submitDecision).mock.calls[0]?.[0];
  if (!decision) throw new Error('Missing decision form');
  expect(Object.fromEntries(decision)).toEqual({
    csrf: 'fixture',
    proof: 'recorded',
    decision: 'REJECT',
    reason: corrected,
  });
});

it('omits a discarded rejection reason when granting and recovering the reviewed step', async () => {
  jest.mocked(submitReview).mockResolvedValueOnce({ kind: 'RECORDED', proof: 'recorded' });
  const decision = jest.mocked(submitDecision);
  decision.mockRejectedValueOnce(new Error('offline'));
  const receipt = jest.mocked(submitDecisionReceipt);
  receipt.mockResolvedValueOnce({ kind: 'CONFIRMED', decision: 'APPROVED' });

  renderReview();
  fireEvent.click(screen.getByRole('checkbox'));
  fireEvent.click(screen.getByRole('button', { name: 'ثبت بررسی این گام' }));
  const submit = await screen.findByRole('button', { name: 'ثبت تصمیم این گام' });
  fireEvent.click(screen.getByRole('radio', { name: 'رد این گام' }));
  fireEvent.change(screen.getByRole('textbox', { name: /دلیل رد/ }), {
    target: { value: 'ب'.repeat(501) },
  });
  expect(submit.hasAttribute('disabled')).toBe(true);
  fireEvent.click(screen.getByRole('radio', { name: 'تأیید این گام' }));
  expect(screen.queryByRole('textbox')).toBeNull();
  expect(screen.queryByRole('alert')).toBeNull();
  fireEvent.click(submit);

  const recover = await screen.findByRole('button', { name: 'پیگیری رسید تصمیم' });
  expect(screen.getAllByRole('button')).toEqual([recover]);
  expect(screen.queryByRole('checkbox')).toBeNull();
  expect(screen.queryByRole('radio')).toBeNull();
  expect(screen.queryByRole('textbox')).toBeNull();
  expect(screen.queryByText(/recorded/)).toBeNull();
  expect(screen.queryByText(/سفارش خرید .*صادر شد|صدور سفارش خرید .*ثبت شد/)).toBeNull();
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
  expect(screen.queryByRole('checkbox')).toBeNull();
  expect(screen.queryByRole('radio')).toBeNull();
  expect(screen.queryByRole('textbox')).toBeNull();
  expect(screen.queryByText(/recorded/)).toBeNull();
  expect(screen.queryByText(/سفارش خرید .*صادر شد|صدور سفارش خرید .*ثبت شد/)).toBeNull();
  expect(decision).toHaveBeenCalledTimes(1);
  expect(receipt).toHaveBeenCalledTimes(1);
  expect(receipt.mock.calls[0]?.[0]).toBe(original);
  expect(Object.fromEntries(original)).toEqual({
    csrf: 'fixture',
    proof: 'recorded',
    decision: 'GRANT',
  });
});
