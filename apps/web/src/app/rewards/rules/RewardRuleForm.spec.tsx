/** @jest-environment jsdom */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { submitRewardRule, submitRewardRuleReview } from './actions';
import { RewardRuleForm } from './RewardRuleForm';

jest.mock('./actions', () => ({ submitRewardRule: jest.fn(), submitRewardRuleReview: jest.fn() }));

const review = {
  kind: 'READY',
  token: 'sealed',
  remainingMs: 60_000,
  fields: {
    submission: 'original',
    replay: 'original-stamp',
    points: '۳۷',
    periodCap: '۵۰۰',
    periodType: 'WEEK',
    validFrom: '2026-04-04T13:30',
    validTo: '2026-04-05T13:30',
  },
} as const;

beforeEach(() => {
  sessionStorage.clear();
  jest.mocked(submitRewardRuleReview).mockReset().mockResolvedValue(review);
  jest.mocked(submitRewardRule).mockReset();
});

it('shows the localized conflict and leaves the rejected draft editable without a pending retry', async () => {
  const message = 'هم‌پوشانی بازهٔ اعتبار را با قواعد موجود بررسی کنید.';
  jest.mocked(submitRewardRule).mockResolvedValueOnce({ kind: 'REJECTED', message });
  render(<RewardRuleForm csrf="csrf" submission={{ id: 'original', replay: 'original-stamp' }} />);
  const points = screen.getByLabelText('امتیاز هر سفارش');
  fireEvent.change(points, { target: { value: '۳۷' } });
  fireEvent.change(screen.getByLabelText(/آغاز اعتبار/), { target: { value: '۱۴۰۵/۰۱/۱۵ ۱۳:۳۰' } });
  fireEvent.click(screen.getByRole('button', { name: 'ثبت قاعدهٔ غیرفعال' }));
  expect((await screen.findByRole('alert')).textContent).toBe(message);
  expect(screen.queryByRole('status')).toBeNull();
  expect(screen.getByDisplayValue('۳۷')).toBe(points);
  expect(points.matches(':disabled')).toBe(false);
  expect(sessionStorage.length).toBe(0);
});

it('persists before dispatch, restores a completely lost action after reload and waits for explicit retry', async () => {
  let savedAtDispatch: string | null = null;
  const submit = jest
    .mocked(submitRewardRule)
    .mockImplementationOnce(() => {
      savedAtDispatch = sessionStorage.getItem('rewards.inactive-order-rule.v1');
      return new Promise(() => {});
    })
    .mockResolvedValueOnce({ kind: 'CREATED' });
  const first = render(
    <RewardRuleForm csrf="csrf" submission={{ id: 'original', replay: 'original-stamp' }} />,
  );
  fireEvent.change(screen.getByLabelText('امتیاز هر سفارش'), { target: { value: '۳۷' } });
  fireEvent.change(screen.getByLabelText(/سقف امتیاز هر فرد/), { target: { value: '۵۰۰' } });
  fireEvent.change(screen.getByLabelText('دورهٔ سقف امتیاز'), { target: { value: 'WEEK' } });
  fireEvent.change(screen.getByLabelText(/آغاز اعتبار/), { target: { value: '۱۴۰۵/۰۱/۱۵ ۱۳:۳۰' } });
  fireEvent.change(screen.getByLabelText(/پایان اعتبار/), {
    target: { value: '۱۴۰۵/۰۱/۱۶ ۱۳:۳۰' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'ثبت قاعدهٔ غیرفعال' }));
  await waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
  expect(savedAtDispatch).toBe(review.token);
  expect(sessionStorage.length).toBe(1);
  first.unmount();

  const ordersHref = '/rewards/rules?trigger=ORDER_COMPLETED';
  render(
    <RewardRuleForm
      csrf="csrf"
      submission={{ id: 'fresh', replay: 'fresh-stamp' }}
      ordersHref={ordersHref}
    />,
  );
  const retry = await screen.findByRole('button', { name: 'ارسال دوبارهٔ همین درخواست' });
  expect(submitRewardRuleReview).toHaveBeenLastCalledWith(expect.any(FormData), review.token);
  expect(submit).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole('status')).toBeNull();
  for (const value of ['۳۷', '۵۰۰', 'هفتگی'])
    expect(screen.getByDisplayValue(value).matches(':disabled')).toBe(true);
  for (const name of ['validFrom', 'validTo'] as const) {
    expect(document.querySelector<HTMLInputElement>('input[name="' + name + '"]')?.value).toBe(
      review.fields[name],
    );
  }
  fireEvent.click(retry);
  await screen.findByRole('status');
  expect(
    screen.getByRole('link', { name: 'مشاهدهٔ همهٔ قواعد تکمیل سفارش' }).getAttribute('href'),
  ).toBe(ordersHref + '#rules');
  expect(submit).toHaveBeenCalledTimes(2);
  expect(submit.mock.calls[1]?.[0]).toEqual({
    kind: 'UNCONFIRMED',
    submissionId: 'original',
    correlationId: '-',
  });
  for (const [, form] of submit.mock.calls)
    expect(Object.fromEntries(form)).toEqual({ csrf: 'csrf', ...review.fields });
  expect(sessionStorage.length).toBe(0);
});

it('does not restore or replay a confirmed retry on a subsequent same-tab mount', async () => {
  sessionStorage.setItem('rewards.inactive-order-rule.v1', review.token);
  const submit = jest.mocked(submitRewardRule).mockResolvedValueOnce({ kind: 'CREATED' });
  const recovered = render(
    <RewardRuleForm csrf="csrf" submission={{ id: 'fresh', replay: 'new' }} />,
  );

  const retry = await screen.findByRole('button', { name: 'ارسال دوبارهٔ همین درخواست' });
  expect(submit).not.toHaveBeenCalled();
  fireEvent.click(retry);
  expect((await screen.findByRole('status')).textContent).toContain('تأیید شد');
  expect(submit).toHaveBeenCalledTimes(1);
  recovered.unmount();

  await act(async () => {
    render(<RewardRuleForm csrf="csrf" submission={{ id: 'fresh', replay: 'new' }} />);
  });

  expect(screen.queryByRole('button', { name: 'ارسال دوبارهٔ همین درخواست' })).toBeNull();
  expect(submitRewardRuleReview).toHaveBeenCalledTimes(1);
  expect(submit).toHaveBeenCalledTimes(1);
});

it.each(['INVALID', 'EXPIRED', 'REFUSED'] as const)(
  'discards %s recovery without exposing terms or writing',
  async (kind) => {
    sessionStorage.setItem('rewards.inactive-order-rule.v1', review.token);
    jest.mocked(submitRewardRuleReview).mockResolvedValueOnce({ kind });
    render(<RewardRuleForm csrf="csrf" submission={{ id: 'fresh', replay: 'new' }} />);
    await screen.findByRole('alert');
    expect(sessionStorage.length).toBe(0);
    expect(screen.queryByDisplayValue('۳۷')).toBeNull();
    expect(screen.getByRole('button', { name: 'ثبت قاعدهٔ غیرفعال' }).matches(':disabled')).toBe(
      true,
    );
    expect(submitRewardRule).not.toHaveBeenCalled();
  },
);

it('expires during a lost retry and ignores a late unconfirmed response', async () => {
  jest.useFakeTimers();
  try {
    sessionStorage.setItem('rewards.inactive-order-rule.v1', review.token);
    let rejectRetry!: (error: Error) => void;
    jest.mocked(submitRewardRule).mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectRetry = reject;
        }),
    );
    render(<RewardRuleForm csrf="csrf" submission={{ id: 'fresh', replay: 'new' }} />);
    fireEvent.click(await screen.findByRole('button', { name: 'ارسال دوبارهٔ همین درخواست' }));
    expect(submitRewardRule).toHaveBeenCalledTimes(1);
    act(() => {
      jest.advanceTimersByTime(review.remainingMs);
    });
    expect(screen.getByRole('alert').textContent).toContain('مهلت ارسال');
    expect(sessionStorage.length).toBe(0);
    expect(screen.queryByDisplayValue('۳۷')).toBeNull();
    await act(async () => rejectRetry(new Error('late response loss')));
    expect(screen.getByRole('alert').textContent).toContain('مهلت ارسال');
    expect(screen.getByRole('button', { name: 'ثبت قاعدهٔ غیرفعال' }).matches(':disabled')).toBe(
      true,
    );
  } finally {
    jest.useRealTimers();
  }
});

it('never dispatches if the tab cannot retain the recovery token', async () => {
  const storage = jest.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => {
    throw new Error('quota');
  });
  try {
    render(<RewardRuleForm csrf="csrf" submission={{ id: 'original', replay: 'stamp' }} />);
    fireEvent.submit(screen.getByLabelText('امتیاز هر سفارش').closest('form')!);
    expect((await screen.findByRole('alert')).textContent).toContain('نگهداری');
    expect(submitRewardRule).not.toHaveBeenCalled();
  } finally {
    storage.mockRestore();
  }
});

it.each(['RESTRICTED', 'UNAVAILABLE'] as const)('locks a stale form after %s', async (kind) => {
  const submit = jest.mocked(submitRewardRule).mockReset().mockResolvedValueOnce({ kind });
  render(<RewardRuleForm csrf="csrf" submission={{ id: 'id', replay: 'stamp' }} />);
  const button = screen.getByRole('button', { name: 'ثبت قاعدهٔ غیرفعال' });
  const form = button.closest('form');
  if (!form) throw new Error('Missing rule form');
  fireEvent.submit(form);
  expect((await screen.findByRole('alert')).textContent).toContain('ثبت قاعده');
  expect(button.matches(':disabled')).toBe(true);
  expect(screen.getByLabelText('امتیاز هر سفارش').matches(':disabled')).toBe(true);
  fireEvent.submit(form);
  expect(submit).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole('status')).toBeNull();
});

it('keeps the original controls and signed request together until a retry confirms creation', async () => {
  const submit = jest.mocked(submitRewardRule).mockReset();
  submit
    .mockRejectedValueOnce(new Error('lost response'))
    .mockResolvedValueOnce({ kind: 'REJECTED' })
    .mockResolvedValueOnce({ kind: 'CREATED' });
  render(<RewardRuleForm csrf="csrf" submission={{ id: 'id', replay: 'stamp' }} />);
  const points = screen.getByLabelText('امتیاز هر سفارش');
  fireEvent.change(points, { target: { value: '۳۷' } });
  fireEvent.change(screen.getByLabelText(/آغاز اعتبار/), { target: { value: '۱۴۰۵/۰۱/۱۵ ۱۳:۳۰' } });
  fireEvent.click(screen.getByRole('button', { name: 'ثبت قاعدهٔ غیرفعال' }));
  const retry = () => screen.findByRole('button', { name: 'ارسال دوبارهٔ همین درخواست' });
  await retry();
  expect(points.matches(':disabled')).toBe(true);
  expect(screen.queryByRole('status')).toBeNull();
  fireEvent.click(await retry());
  fireEvent.click(await retry());
  expect((await screen.findByRole('status')).textContent).toContain('تأیید شد');
  expect(submit).toHaveBeenCalledTimes(3);
  const held = { kind: 'UNCONFIRMED', submissionId: 'id', correlationId: '-' };
  expect(submit.mock.calls.map(([state]) => state)).toEqual([{ kind: 'IDLE' }, held, held]);
  for (const [, form] of submit.mock.calls) {
    expect(Object.fromEntries(form)).toEqual({
      csrf: 'csrf',
      submission: 'id',
      replay: 'stamp',
      points: '۳۷',
      periodType: '',
      periodCap: '',
      validFrom: '2026-04-04T13:30',
      validTo: '',
    });
  }
});

it.each(['UNCONFIRMED', 'IN_PROGRESS'] as const)(
  'keeps the first %s trace and signed fields through refusal and a lost retry',
  async (kind) => {
    const first = { kind, submissionId: 'first', correlationId: 'COR-FIRST' };
    const held = { ...first, kind: 'UNCONFIRMED' } as const;
    const submit = jest
      .mocked(submitRewardRule)
      .mockReset()
      .mockResolvedValueOnce(first)
      .mockResolvedValueOnce(held)
      .mockRejectedValueOnce(new Error('lost retry'))
      .mockResolvedValueOnce({ ...held, expired: true });
    const { rerender } = render(
      <RewardRuleForm csrf="csrf" submission={{ id: 'first', replay: 'stamp' }} />,
    );
    const points = screen.getByLabelText('امتیاز هر سفارش');
    fireEvent.change(points, { target: { value: '۳۷' } });
    fireEvent.change(screen.getByLabelText(/آغاز اعتبار/), {
      target: { value: '۱۴۰۵/۰۱/۱۵ ۱۳:۳۰' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'ثبت قاعدهٔ غیرفعال' }));
    const retry = () => screen.findByRole('button', { name: 'ارسال دوبارهٔ همین درخواست' });
    await retry();
    rerender(<RewardRuleForm csrf="new" submission={{ id: 'new', replay: 'new' }} />);
    for (let attempt = 0; attempt < 3; attempt++) {
      expect(points.matches(':disabled')).toBe(true);
      fireEvent.click(await retry());
    }
    await screen.findByText(/مهلت ارسال/);
    expect((await retry()).matches(':disabled')).toBe(true);
    expect(screen.queryByRole('status')).toBeNull();
    expect(submit.mock.calls.map(([state]) => state)).toEqual([
      { kind: 'IDLE' },
      first,
      held,
      held,
    ]);
    for (const [, form] of submit.mock.calls) {
      expect(form).toBe(submit.mock.calls[0]?.[1]);
      expect(Object.fromEntries(form)).toMatchObject({
        csrf: 'csrf',
        submission: 'first',
        replay: 'stamp',
        points: '۳۷',
      });
    }
  },
);
