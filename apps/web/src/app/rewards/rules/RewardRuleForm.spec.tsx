/** @jest-environment jsdom */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { submitRewardRule, submitRewardRuleReview } from './actions';
import { RewardRuleForm } from './RewardRuleForm';

jest.mock('./actions', () => ({ submitRewardRule: jest.fn(), submitRewardRuleReview: jest.fn() }));

const review = {
  kind: 'READY',
  token: 'sealed',
  remainingMs: 60_000,
  draft: {
    points: 37,
    periodCap: 500,
    periodType: 'WEEK',
    validFrom: '2026-04-04T10:00:00.000Z',
    validTo: '2026-04-05T10:00:00.000Z',
  },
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

function fillDraft(): void {
  fireEvent.change(screen.getByLabelText('امتیاز هر سفارش'), { target: { value: '۳۷' } });
  fireEvent.change(screen.getByLabelText(/سقف امتیاز هر فرد/), { target: { value: '۵۰۰' } });
  fireEvent.change(screen.getByLabelText('دورهٔ سقف امتیاز'), { target: { value: 'WEEK' } });
  fireEvent.change(screen.getByLabelText(/آغاز اعتبار/), { target: { value: '۱۴۰۵/۰۱/۱۵ ۱۳:۳۰' } });
  fireEvent.change(screen.getByLabelText(/پایان اعتبار/), {
    target: { value: '۱۴۰۵/۰۱/۱۶ ۱۳:۳۰' },
  });
}

function confirmButton(): HTMLElement {
  return screen.getByRole('button', { name: 'ثبت قاعدهٔ غیرفعال' });
}

async function reviewDraft(): Promise<void> {
  fireEvent.click(screen.getByRole('button', { name: 'بازبینی و مقایسه' }));
  await screen.findByRole('heading', { name: 'بازبینی پیش‌نویس قاعدهٔ خرید' });
}

beforeEach(() => {
  sessionStorage.clear();
  jest.mocked(submitRewardRuleReview).mockReset().mockResolvedValue(review);
  jest.mocked(submitRewardRule).mockReset();
});

const formProps = {
  csrf: 'csrf',
  submission: { id: 'original', replay: 'original-stamp' },
  existingRules: [],
};
const orderRule = { ...review.draft, status: 'INACTIVE', platform: false } as const;

it('compares precise, end-exclusive periods and caps without submitting or persisting a draft', async () => {
  render(
    <RewardRuleForm
      {...formProps}
      existingRules={[
        {
          ...orderRule,
          platform: true,
          status: 'ACTIVE',
          validFrom: '2026-04-03T10:00:00Z',
          validTo: review.draft.validFrom,
          periodCap: null,
          periodType: null,
        },
        {
          ...orderRule,
          validFrom: '2026-04-05T09:59:59.999Z',
          validTo: null,
          periodCap: 70,
          periodType: 'DAY',
        },
        { ...orderRule, validFrom: review.draft.validTo, validTo: null },
        { ...orderRule, validFrom: '2026-04-05T10:00:00.001Z', validTo: null },
        orderRule,
      ]}
    />,
  );
  fillDraft();
  expect(confirmButton().matches(':disabled')).toBe(true);
  await reviewDraft();
  const table = screen.getByRole('table');
  const rows = Array.from(table.querySelectorAll<HTMLTableRowElement>('tbody tr'));
  expect(rows.map((row) => row.cells[1]?.textContent)).toEqual([
    'مبنای مقایسه',
    'مجاور، بدون هم‌پوشانی',
    'هم‌پوشان',
    'مجاور، بدون هم‌پوشانی',
    'جدا',
    'هم‌پوشان',
  ]);
  expect(rows[0]?.textContent).toContain('هفتگی ۵۰۰ امتیاز');
  expect(rows[0]?.textContent).toContain('۳۷ امتیاز');
  expect(Array.from(rows[0]!.querySelectorAll('time'), (time) => time.dateTime)).toEqual([
    review.draft.validFrom,
    review.draft.validTo,
  ]);
  expect(rows[1]?.textContent).toContain('سراسری');
  expect(rows[1]?.textContent).toContain('بدون سقف دوره‌ای');
  expect(rows[2]?.textContent).toContain('غیرفعال');
  expect(rows[2]?.textContent).toContain('روزانه ۷۰ امتیاز');
  expect(rows[2]?.textContent).toContain('۵۹.۹۹۹');
  expect(rows[2]?.textContent).toContain('بدون تاریخ پایان');
  expect(screen.getByText(/تأیید مستقل/).textContent).toContain('هنوز ثبت نشده');
  expect(confirmButton().matches(':disabled')).toBe(false);
  fireEvent.submit(confirmButton().closest('form')!);
  expect(submitRewardRuleReview).toHaveBeenCalledTimes(1);
  expect(submitRewardRule).not.toHaveBeenCalled();
  expect(sessionStorage.length).toBe(0);
});

it.each([
  [/امتیاز هر سفارش/, '۴۰'],
  [/سقف امتیاز هر فرد/, '۲۵۰'],
  [/دورهٔ سقف امتیاز/, 'DAY'],
  [/آغاز اعتبار/, '۱۴۰۵/۰۱/۱۵ ۱۴:۳۰'],
  [/پایان اعتبار/, ''],
] as const)(
  'withdraws review when %s changes and requires a fresh comparison',
  async (label, value) => {
    render(<RewardRuleForm {...formProps} />);
    fillDraft();
    await reviewDraft();
    expect(screen.getByText(/قاعده‌ای برای تکمیل سفارش/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText(label), { target: { value } });
    expect(screen.queryByRole('table')).toBeNull();
    expect(confirmButton().matches(':disabled')).toBe(true);
    fireEvent.click(confirmButton());
    expect(submitRewardRule).not.toHaveBeenCalled();
    expect(sessionStorage.length).toBe(0);
  },
);

it('uses newly reviewed open-ended terms and sends only the explicitly confirmed request', async () => {
  const submit = jest.mocked(submitRewardRule).mockResolvedValueOnce({ kind: 'CREATED' });
  render(
    <RewardRuleForm
      {...formProps}
      existingRules={[{ ...orderRule, validFrom: review.draft.validTo, validTo: null }]}
    />,
  );
  fillDraft();
  await reviewDraft();
  expect(screen.getByText('مجاور، بدون هم‌پوشانی')).toBeTruthy();
  fireEvent.change(screen.getByLabelText(/پایان اعتبار/), { target: { value: '' } });
  jest.mocked(submitRewardRuleReview).mockResolvedValueOnce({
    ...review,
    draft: { ...review.draft, validTo: null },
    fields: { ...review.fields, validTo: '' },
  });
  await reviewDraft();
  expect(screen.getByText('هم‌پوشان')).toBeTruthy();
  expect(submit).not.toHaveBeenCalled();
  fireEvent.click(confirmButton());
  await screen.findByRole('status');
  expect(submit).toHaveBeenCalledTimes(1);
  expect(Object.fromEntries(submit.mock.calls[0]![1])).toEqual({
    csrf: 'csrf',
    ...review.fields,
    validTo: '',
  });
});

it('invalidates a comparison if the authorized snapshot changes or hidden fields drift', async () => {
  const { rerender } = render(<RewardRuleForm {...formProps} existingRules={[orderRule]} />);
  fillDraft();
  await reviewDraft();
  rerender(<RewardRuleForm {...formProps} />);
  expect(screen.queryByRole('table')).toBeNull();
  expect(confirmButton().matches(':disabled')).toBe(true);
  await reviewDraft();
  const replay = document.querySelector<HTMLInputElement>('input[name="replay"]')!;
  replay.value = 'changed';
  fireEvent.click(confirmButton());
  expect(screen.getByRole('alert').textContent).toContain('درخواستی برای ثبت ارسال نشد');
  expect(screen.queryByRole('table')).toBeNull();
  expect(submitRewardRule).not.toHaveBeenCalled();
  expect(sessionStorage.length).toBe(0);
});

it('keeps unsent inputs editable after a lost comparison without entering write recovery', async () => {
  jest.mocked(submitRewardRuleReview).mockRejectedValueOnce(new Error('offline'));
  render(<RewardRuleForm {...formProps} />);
  fillDraft();
  fireEvent.click(screen.getByRole('button', { name: 'بازبینی و مقایسه' }));
  expect((await screen.findByRole('alert')).textContent).toContain('درخواستی برای ثبت ارسال نشد');
  expect(screen.queryByRole('table')).toBeNull();
  expect(screen.getByDisplayValue('۵۰۰').matches(':disabled')).toBe(false);
  expect(confirmButton().matches(':disabled')).toBe(true);
  await reviewDraft();
  expect(screen.queryByRole('alert')).toBeNull();
  expect(confirmButton().matches(':disabled')).toBe(false);
  expect(submitRewardRule).not.toHaveBeenCalled();
  expect(sessionStorage.length).toBe(0);
});

it.each(['INVALID', 'REFUSED'] as const)('withholds comparison after %s review', async (kind) => {
  jest.mocked(submitRewardRuleReview).mockResolvedValueOnce({ kind });
  render(<RewardRuleForm {...formProps} existingRules={[orderRule]} />);
  fillDraft();
  fireEvent.click(screen.getByRole('button', { name: 'بازبینی و مقایسه' }));
  await screen.findByRole('alert');
  expect(screen.queryByRole('table')).toBeNull();
  expect(screen.getByLabelText('امتیاز هر سفارش').matches(':disabled')).toBe(kind === 'REFUSED');
  expect(confirmButton().matches(':disabled')).toBe(true);
  expect(submitRewardRule).not.toHaveBeenCalled();
  expect(sessionStorage.length).toBe(0);
});

it('drops review when applying the calendar updates the hidden Tehran time', async () => {
  render(<RewardRuleForm {...formProps} />);
  fillDraft();
  fireEvent.click(screen.getAllByText('انتخاب از تقویم شمسی')[0]!);
  fireEvent.change(await screen.findByLabelText('ساعت به وقت تهران'), {
    target: { value: '۱۴:۳۰' },
  });
  await reviewDraft();
  fireEvent.click(screen.getByRole('button', { name: 'اعمال تاریخ' }));
  expect(document.querySelector<HTMLInputElement>('input[name="validFrom"]')?.value).toBe(
    '2026-04-04T14:30',
  );
  expect(screen.queryByRole('table')).toBeNull();
  expect(confirmButton().matches(':disabled')).toBe(true);
  expect(submitRewardRule).not.toHaveBeenCalled();
});

it('does not reinstate a late review after the form was reset', async () => {
  let resolve!: (value: typeof review) => void;
  jest.mocked(submitRewardRuleReview).mockImplementationOnce(
    () =>
      new Promise((done) => {
        resolve = done;
      }),
  );
  render(<RewardRuleForm {...formProps} />);
  fillDraft();
  fireEvent.click(screen.getByRole('button', { name: 'بازبینی و مقایسه' }));
  fireEvent.reset(confirmButton().closest('form')!);
  await act(async () => resolve(review));
  expect(screen.queryByRole('table')).toBeNull();
  expect(confirmButton().matches(':disabled')).toBe(true);
  expect(submitRewardRule).not.toHaveBeenCalled();
  expect(sessionStorage.length).toBe(0);
});

it('expires an unsent comparison without creating a retry', async () => {
  jest.useFakeTimers();
  try {
    render(<RewardRuleForm {...formProps} />);
    fillDraft();
    await reviewDraft();
    act(() => {
      jest.advanceTimersByTime(review.remainingMs);
    });
    expect(screen.getByRole('alert').textContent).toContain('مهلت ارسال');
    expect(screen.queryByRole('table')).toBeNull();
    expect(confirmButton().matches(':disabled')).toBe(true);
    expect(sessionStorage.length).toBe(0);
    expect(submitRewardRule).not.toHaveBeenCalled();
  } finally {
    jest.useRealTimers();
  }
});

it('shows the localized conflict and leaves the rejected draft editable without a pending retry', async () => {
  const message = 'هم‌پوشانی بازهٔ اعتبار را با قواعد موجود بررسی کنید.';
  jest.mocked(submitRewardRule).mockResolvedValueOnce({ kind: 'REJECTED', message });
  render(
    <RewardRuleForm
      existingRules={[]}
      csrf="csrf"
      submission={{ id: 'original', replay: 'original-stamp' }}
    />,
  );
  const points = screen.getByLabelText('امتیاز هر سفارش');
  fireEvent.change(points, { target: { value: '۳۷' } });
  fireEvent.change(screen.getByLabelText(/آغاز اعتبار/), { target: { value: '۱۴۰۵/۰۱/۱۵ ۱۳:۳۰' } });
  await reviewDraft();
  fireEvent.click(confirmButton());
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
    <RewardRuleForm
      existingRules={[]}
      csrf="csrf"
      submission={{ id: 'original', replay: 'original-stamp' }}
    />,
  );
  fillDraft();
  await reviewDraft();
  fireEvent.click(confirmButton());
  await waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
  expect(savedAtDispatch).toBe(review.token);
  expect(sessionStorage.length).toBe(1);
  first.unmount();

  const ordersHref = '/rewards/rules?trigger=ORDER_COMPLETED';
  render(
    <RewardRuleForm
      existingRules={[]}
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
    <RewardRuleForm existingRules={[]} csrf="csrf" submission={{ id: 'fresh', replay: 'new' }} />,
  );

  const retry = await screen.findByRole('button', { name: 'ارسال دوبارهٔ همین درخواست' });
  expect(submit).not.toHaveBeenCalled();
  fireEvent.click(retry);
  expect((await screen.findByRole('status')).textContent).toContain('تأیید شد');
  expect(submit).toHaveBeenCalledTimes(1);
  recovered.unmount();

  await act(async () => {
    render(
      <RewardRuleForm existingRules={[]} csrf="csrf" submission={{ id: 'fresh', replay: 'new' }} />,
    );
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
    render(
      <RewardRuleForm existingRules={[]} csrf="csrf" submission={{ id: 'fresh', replay: 'new' }} />,
    );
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
    render(
      <RewardRuleForm existingRules={[]} csrf="csrf" submission={{ id: 'fresh', replay: 'new' }} />,
    );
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
    render(
      <RewardRuleForm
        existingRules={[]}
        csrf="csrf"
        submission={{ id: 'original', replay: 'stamp' }}
      />,
    );
    fillDraft();
    await reviewDraft();
    fireEvent.click(confirmButton());
    expect((await screen.findByRole('alert')).textContent).toContain('نگهداری');
    expect(submitRewardRule).not.toHaveBeenCalled();
  } finally {
    storage.mockRestore();
  }
});

it.each(['RESTRICTED', 'UNAVAILABLE'] as const)('locks a stale form after %s', async (kind) => {
  const submit = jest.mocked(submitRewardRule).mockReset().mockResolvedValueOnce({ kind });
  render(
    <RewardRuleForm existingRules={[]} csrf="csrf" submission={{ id: 'id', replay: 'stamp' }} />,
  );
  fillDraft();
  await reviewDraft();
  const button = screen.getByRole('button', { name: 'ثبت قاعدهٔ غیرفعال' });
  const form = button.closest('form');
  if (!form) throw new Error('Missing rule form');
  fireEvent.click(button);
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
  render(
    <RewardRuleForm existingRules={[]} csrf="csrf" submission={{ id: 'id', replay: 'stamp' }} />,
  );
  const points = screen.getByLabelText('امتیاز هر سفارش');
  fireEvent.change(points, { target: { value: '۳۷' } });
  fireEvent.change(screen.getByLabelText(/آغاز اعتبار/), { target: { value: '۱۴۰۵/۰۱/۱۵ ۱۳:۳۰' } });
  await reviewDraft();
  fireEvent.click(confirmButton());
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
      <RewardRuleForm
        existingRules={[]}
        csrf="csrf"
        submission={{ id: 'first', replay: 'stamp' }}
      />,
    );
    const points = screen.getByLabelText('امتیاز هر سفارش');
    fireEvent.change(points, { target: { value: '۳۷' } });
    fireEvent.change(screen.getByLabelText(/آغاز اعتبار/), {
      target: { value: '۱۴۰۵/۰۱/۱۵ ۱۳:۳۰' },
    });
    await reviewDraft();
    fireEvent.click(confirmButton());
    const retry = () => screen.findByRole('button', { name: 'ارسال دوبارهٔ همین درخواست' });
    await retry();
    rerender(
      <RewardRuleForm existingRules={[]} csrf="new" submission={{ id: 'new', replay: 'new' }} />,
    );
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
