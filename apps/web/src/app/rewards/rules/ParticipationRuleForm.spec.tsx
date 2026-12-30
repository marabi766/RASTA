/** @jest-environment jsdom */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import {
  submitParticipationPreview,
  submitParticipationReview,
  submitParticipationRule,
} from './actions';
import { ParticipationRuleForm } from './ParticipationRuleForm';

jest.mock('./actions', () => ({
  submitParticipationPreview: jest.fn(),
  submitParticipationReview: jest.fn(),
  submitParticipationRule: jest.fn(),
}));
const refresh = jest.fn();
jest.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }));

const evaluate = jest.mocked(submitParticipationPreview);
const review = jest.mocked(submitParticipationReview);
const submit = jest.mocked(submitParticipationRule);
const props = {
  csrf: 'csrf',
  binding: 'session',
  submission: { id: 'key', replay: 'stamp', expectedCurrentVersion: 3 },
};
const fresh = {
  submission: { id: 'key-4', replay: 'stamp-4', expectedCurrentVersion: 4 },
  current: {
    version: 4,
    windowDays: 45,
    contributions: [
      { triggerEvent: 'MAINTENANCE_COMPLETED' as const, weight: 7, maxPerWindow: null },
    ],
  },
};
const ready = {
  kind: 'READY',
  token: 'sealed-review',
  expectedCurrentVersion: 3,
  windowDays: 30,
  contributions: [{ triggerEvent: 'USAGE_RECORDED' as const, weight: 5, maxPerWindow: 2 }],
} as const;
const preview = 'بازبینی قاعدهٔ مشارکت';
const confirm = 'تأیید و ثبت مشارکت برای همهٔ سازمان‌ها';
const retry = 'تلاش دوباره با همان درخواست';
const resume = 'ادامهٔ ویرایش بر پایهٔ نسخهٔ تازه';
const unavailable = { kind: 'REFUSED', reason: 'SESSION_UNAVAILABLE' } as const;
const storageKey = 'rewards.participation.v1.' + props.binding;

beforeEach(() => {
  sessionStorage.clear();
  refresh.mockClear();
  evaluate.mockReset();
  review.mockReset().mockResolvedValue({ ...ready, contributions: [...ready.contributions] });
  submit.mockReset();
});

async function enterDraft(): Promise<void> {
  await waitFor(() => expect(screen.getByText(preview)).toBeEnabled());
  for (const select of screen.getAllByRole('combobox')) expect(select).toHaveValue('');
  expect(screen.queryByText(confirm)).toBeNull();
  fireEvent.change(screen.getByLabelText(/طول بازه/), { target: { value: '۳۰' } });
  fireEvent.change(screen.getByLabelText('شمارش ثبت کارکرد'), { target: { value: 'CAPPED' } });
  fireEvent.change(screen.getByLabelText(/وزن هر رویداد ثبت کارکرد/), { target: { value: '۵' } });
  fireEvent.change(screen.getByLabelText(/سقف تعداد ثبت کارکرد/), { target: { value: '۲' } });
  fireEvent.change(screen.getByLabelText('شمارش تکمیل تعمیر و نگهداری'), {
    target: { value: 'EXCLUDED' },
  });
}

async function fill(): Promise<void> {
  await enterDraft();
  fireEvent.click(screen.getByText(preview));
  await screen.findByText(confirm);
}

describe('personal participation preview', () => {
  const action = 'پیش‌نمایش مشارکت من';
  const heading = 'پیش‌نمایش شاخص مشارکت من';
  const asOf = '2026-10-01T10:00:00.000Z';
  const current = {
    status: 'SCORED' as const,
    window: { from: '2026-07-03T10:00:00.000Z', to: asOf },
    score: 40,
    breakdown: [
      {
        triggerEvent: 'USAGE_RECORDED' as const,
        weight: 5,
        maxPerWindow: null,
        facts: 8,
        counted: 8,
        contribution: 40,
      },
    ],
  };
  const evidence = {
    kind: 'PREVIEW' as const,
    currentVersion: 3,
    asOf,
    current,
    proposed: {
      status: 'SCORED' as const,
      window: { from: '2026-09-01T10:00:00.000Z', to: asOf },
      score: 10,
      breakdown: [{ ...ready.contributions[0], facts: 7, counted: 2, contribution: 10 }],
    },
  };

  beforeEach(() => {
    evaluate.mockResolvedValue(evidence);
  });

  it('shows both scoped windows and the cap without reviewing, saving or confirming the draft', async () => {
    render(<ParticipationRuleForm {...props} />);
    await enterDraft();
    expect(screen.getByText(/فقط رویدادهای تأییدشدهٔ شما در سازمان جاری/)).toBeVisible();
    fireEvent.click(screen.getByText(action));
    const region = await screen.findByRole('region', { name: heading });
    expect(region).toHaveTextContent('نسخهٔ جاری ۳');
    expect(region).toHaveTextContent('شاخص مشارکت من ۴۰');
    expect(region).toHaveTextContent('بازهٔ ۹۰ روزه');
    expect(region).toHaveTextContent('نسخهٔ پیشنهادی');
    expect(region).toHaveTextContent('شاخص مشارکت من ۱۰');
    expect(region).toHaveTextContent('بازهٔ ۳۰ روزه');
    expect(region).toHaveTextContent('از ۷ رویداد، ۲ مورد محاسبه شد. سهم در شاخص ۱۰');
    expect(region).toHaveTextContent('قابل خرج کردن نیست');
    expect(Array.from(region.querySelectorAll('time'), (time) => time.dateTime)).toEqual([
      asOf,
      current.window.from,
      evidence.proposed.window.from,
    ]);
    expect(evaluate).toHaveBeenCalledTimes(1);
    expect(review).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();
    expect(sessionStorage.length).toBe(0);
    expect(screen.queryByText(confirm)).toBeNull();
    fireEvent.click(screen.getByText(preview));
    await screen.findByText(confirm);
    expect(Object.fromEntries(evaluate.mock.calls[0]![1])).toEqual(
      Object.fromEntries(review.mock.calls[0]![0]),
    );
    expect(screen.queryByText(heading)).toBeNull();
    expect(submit).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('ویرایش پیش از ثبت'));
    expect(screen.queryByText(heading)).toBeNull();
  });

  it('distinguishes no active rule from a measured zero', async () => {
    evaluate.mockResolvedValueOnce({
      ...evidence,
      currentVersion: 0,
      current: { status: 'NO_RULE', score: null, window: null, breakdown: [] },
      proposed: {
        ...evidence.proposed,
        score: 0,
        breakdown: [{ ...ready.contributions[0], facts: 0, counted: 0, contribution: 0 }],
      },
    });
    render(
      <ParticipationRuleForm
        {...props}
        submission={{ ...props.submission, expectedCurrentVersion: 0 }}
      />,
    );
    await enterDraft();
    fireEvent.click(screen.getByText(action));
    const region = await screen.findByRole('region', { name: heading });
    expect(region).toHaveTextContent('هنوز قاعده‌ای برای مشارکت ثبت نشده است');
    expect(within(region).getByText('شاخص مشارکت من ۰')).toBeVisible();
  });

  it('invalidates results for every draft edit and across permission or version changes', async () => {
    const view = render(<ParticipationRuleForm {...props} />);
    await enterDraft();
    for (const [label, value, original] of [
      [/طول بازه/, '۹۰', '۳۰'],
      [/وزن هر رویداد ثبت کارکرد/, '۸', '۵'],
      [/سقف تعداد ثبت کارکرد/, '۶', '۲'],
      [/شمارش تکمیل تعمیر/, 'UNLIMITED', 'EXCLUDED'],
    ] as const) {
      fireEvent.click(screen.getByText(action));
      await screen.findByText(heading);
      fireEvent.change(screen.getByLabelText(label), { target: { value } });
      expect(screen.queryByText(heading)).toBeNull();
      fireEvent.change(screen.getByLabelText(label), { target: { value: original } });
      expect(screen.queryByText(heading)).toBeNull();
    }
    fireEvent.click(screen.getByText(action));
    await screen.findByText(heading);
    view.rerender(<ParticipationRuleForm {...props} submission={null} />);
    expect(screen.queryByText(action)).toBeNull();
    view.rerender(<ParticipationRuleForm {...props} {...fresh} />);
    expect(screen.queryByText(heading)).toBeNull();
    expect(review).not.toHaveBeenCalled();
  });

  it('ignores a late response even if the draft returns to the same values', async () => {
    let finish!: (result: typeof evidence) => void;
    evaluate.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    render(<ParticipationRuleForm {...props} />);
    await enterDraft();
    fireEvent.click(screen.getByText(action));
    expect(screen.getByText(action)).toBeDisabled();
    expect(screen.getByText(preview)).toBeDisabled();
    fireEvent.submit(screen.getByRole('form'));
    expect(review).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText(/طول بازه/), { target: { value: '۳۱' } });
    fireEvent.change(screen.getByLabelText(/طول بازه/), { target: { value: '۳۰' } });
    expect(screen.getByText(action)).toBeEnabled();
    await act(async () => finish(evidence));
    expect(screen.queryByText(heading)).toBeNull();
    expect(submit).not.toHaveBeenCalled();
  });

  it('keeps the draft on a missed response and closes on revoked access', async () => {
    evaluate.mockRejectedValueOnce(new Error('private')).mockResolvedValueOnce({ kind: 'REFUSED' });
    render(<ParticipationRuleForm {...props} />);
    await enterDraft();
    fireEvent.click(screen.getByText(action));
    expect(await screen.findByRole('alert')).toHaveTextContent('پیش‌نمایش در دسترس نیست');
    expect(screen.getByLabelText(/طول بازه/)).toHaveValue('۳۰');
    fireEvent.click(screen.getByText(action));
    await screen.findByText('نشست یا مجوز ثبت معتبر نیست.');
    expect(screen.queryByText(action)).toBeNull();
    expect(screen.queryByText(preview)).toBeNull();
    expect(screen.queryByText(heading)).toBeNull();
    expect(review).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
  });

  it('moves a stale draft to comparison without creating a sealed attempt', async () => {
    evaluate.mockResolvedValueOnce({
      kind: 'STALE',
      draft: { windowDays: 30, contributions: [...ready.contributions] },
    });
    const view = render(<ParticipationRuleForm {...props} />);
    await enterDraft();
    fireEvent.click(screen.getByText(action));
    await screen.findByText(/نسخهٔ جاری تغییر کرده است/);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(action)).toBeNull();
    view.rerender(<ParticipationRuleForm {...props} {...fresh} />);
    expect(await screen.findByText(resume)).toBeVisible();
    expect(review).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
    expect(sessionStorage.length).toBe(0);
  });
});

it('keeps the draft for review and pins the same sealed confirmation through refresh outages', async () => {
  review.mockResolvedValueOnce(unavailable);
  submit.mockResolvedValueOnce(unavailable).mockResolvedValueOnce({ kind: 'CREATED', version: 4 });
  render(<ParticipationRuleForm {...props} />);
  await enterDraft();
  fireEvent.click(screen.getByText(preview));
  expect(await screen.findByRole('alert')).toHaveTextContent('در دسترس نیست');
  expect(screen.getByLabelText(/طول بازه/)).toHaveValue('۳۰');
  expect(submit).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText(preview));
  fireEvent.click(await screen.findByText(confirm));
  expect(await screen.findByRole('alert')).toHaveTextContent('در دسترس نیست');
  expect(screen.getByRole('alert')).not.toHaveTextContent('نامشخص');
  expect(sessionStorage.getItem(storageKey)).toBe(ready.token);
  expect(screen.queryByText('ویرایش پیش از ثبت')).toBeNull();
  expect(submit).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByText(retry));
  expect(await screen.findByRole('status')).toHaveTextContent('ثبت نسخهٔ ۴');
  expect(submit.mock.calls.map(([, token]) => token)).toEqual([ready.token, ready.token]);
  expect(sessionStorage.getItem(storageKey)).toBeNull();
});

it('closes on an ended session without claiming a previously uncertain request failed', async () => {
  sessionStorage.setItem(storageKey, ready.token);
  submit.mockResolvedValueOnce({ kind: 'REFUSED', reason: 'NO_SESSION' });
  render(<ParticipationRuleForm {...props} />);
  fireEvent.click(await screen.findByText(retry));
  expect(await screen.findByText(/نشست شما پایان یافته/)).toHaveTextContent(
    'نتیجهٔ ثبت قبلی نامشخص',
  );
  expect(screen.queryByText(retry)).toBeNull();
  expect(sessionStorage.getItem(storageKey)).toBe(ready.token);
});

it('reviews the immediate global replacement and allows edits only before confirmation', async () => {
  render(<ParticipationRuleForm {...props} />);
  await fill();
  expect(Object.fromEntries(review.mock.calls[0]![0])).toEqual({
    csrf: 'csrf',
    submission: 'key',
    replay: 'stamp',
    expectedCurrentVersion: '3',
    windowDays: '۳۰',
    usage: 'CAPPED',
    usageWeight: '۵',
    usageCap: '۲',
    maintenance: 'EXCLUDED',
  });
  expect(screen.getByText(/نسخهٔ مبنا ۳/)).toHaveTextContent('بلافاصله برای همهٔ سازمان‌ها');
  expect(screen.getByText('بازبینی بازهٔ ۳۰ روزه')).toBeVisible();
  expect(screen.getByText(/وزن هر رویداد ۵، حداکثر ۲/)).toBeVisible();
  expect(screen.getByText(/محاسبه نمی‌شود/)).toBeVisible();
  fireEvent.click(screen.getByText('ویرایش پیش از ثبت'));
  expect(screen.getByLabelText(/سقف تعداد ثبت کارکرد/)).toHaveValue('۲');
  fireEvent.change(screen.getByLabelText('شمارش ثبت کارکرد'), { target: { value: 'UNLIMITED' } });
  expect(screen.queryByLabelText(/سقف تعداد ثبت کارکرد/)).toBeNull();
  expect(screen.queryByText(confirm)).toBeNull();
  expect(submit).not.toHaveBeenCalled();
  expect(sessionStorage.length).toBe(0);
});

async function conflict(
  version = props.submission.expectedCurrentVersion,
): Promise<ReturnType<typeof render>> {
  submit.mockResolvedValueOnce({ kind: 'STALE' });
  review.mockResolvedValueOnce({
    ...ready,
    expectedCurrentVersion: version,
    contributions: [...ready.contributions],
  });
  const view = render(
    <ParticipationRuleForm
      {...props}
      submission={{ ...props.submission, expectedCurrentVersion: version }}
    />,
  );
  await fill();
  fireEvent.click(screen.getByText(confirm));
  expect(await screen.findByRole('alert')).toHaveTextContent('نسخهٔ جاری تغییر کرده است');
  expect(sessionStorage.length).toBe(0);
  expect(submit).toHaveBeenCalledTimes(1);
  expect(refresh).toHaveBeenCalledTimes(1);
  return view;
}

it('keeps the reviewed draft across failed reads and requires a newer matching version and new credentials', async () => {
  const view = await conflict();
  fireEvent.click(screen.getByRole('button', { name: 'دریافت نسخهٔ جاری' }));
  expect(refresh).toHaveBeenCalledTimes(2);
  view.rerender(<ParticipationRuleForm {...props} submission={fresh.submission} />);
  expect(screen.queryByText(resume)).toBeNull();
  view.rerender(
    <ParticipationRuleForm
      {...props}
      submission={{ ...fresh.submission, expectedCurrentVersion: 3 }}
      current={{ ...fresh.current, version: 3 }}
    />,
  );
  expect(screen.queryByText(resume)).toBeNull();
  for (const submission of [
    null,
    props.submission,
    { ...fresh.submission, expectedCurrentVersion: 5 },
    { ...fresh.submission, id: props.submission.id },
    { ...fresh.submission, replay: props.submission.replay },
  ]) {
    view.rerender(
      <ParticipationRuleForm {...props} current={fresh.current} submission={submission} />,
    );
    expect(screen.getByText(/وزن هر رویداد ۵، حداکثر ۲/)).toBeVisible();
    expect(screen.queryByText(resume)).toBeNull();
    expect(screen.queryByText(confirm)).toBeNull();
  }
  view.rerender(<ParticipationRuleForm {...props} {...fresh} />);
  expect(screen.getByText(resume)).toBeDisabled();
  expect(review).toHaveBeenCalledTimes(1);
  expect(submit).toHaveBeenCalledTimes(1);
});

it('compares by event, reconciles changed membership, then requires a new sealed review and confirmation', async () => {
  const view = await conflict();
  view.rerender(<ParticipationRuleForm {...props} {...fresh} />);
  expect(screen.getByText(/نسخهٔ مبنا ۳/)).toBeVisible();
  expect(screen.getByText(/نسخهٔ تازه ۴/)).toBeVisible();
  const days = within(screen.getByRole('group', { name: 'طول بازه' }));
  const usage = within(screen.getByRole('group', { name: 'ثبت کارکرد' }));
  const maintenance = within(screen.getByRole('group', { name: 'تکمیل تعمیر و نگهداری' }));
  expect(days.getByLabelText(/پیش‌نویس من.*۳۰ روز/)).not.toBeChecked();
  fireEvent.click(days.getByLabelText(/نسخهٔ تازه.*۴۵ روز/));
  expect(usage.getByLabelText(/نسخهٔ تازه.*محاسبه نمی‌شود/)).not.toBeChecked();
  fireEvent.click(usage.getByLabelText(/پیش‌نویس من.*وزن هر رویداد ۵، حداکثر ۲/));
  expect(maintenance.getByLabelText(/پیش‌نویس من.*محاسبه نمی‌شود/)).not.toBeChecked();
  expect(screen.getByText(resume)).toBeDisabled();
  fireEvent.click(maintenance.getByLabelText(/نسخهٔ تازه.*وزن هر رویداد ۷، بدون سقف تعداد/));
  fireEvent.click(screen.getByText(resume));
  expect(screen.getByLabelText(/طول بازه/)).toHaveValue('۴۵');
  expect(screen.getByLabelText(/سقف تعداد ثبت کارکرد/)).toHaveValue('۲');
  expect(screen.getByLabelText('شمارش تکمیل تعمیر و نگهداری')).toHaveValue('UNLIMITED');
  expect(screen.queryByText(confirm)).toBeNull();
  expect(review).toHaveBeenCalledTimes(1);
  expect(sessionStorage.length).toBe(0);
  review.mockResolvedValueOnce({
    ...ready,
    token: 'new-review',
    expectedCurrentVersion: 4,
    windowDays: 45,
    contributions: [...ready.contributions, { triggerEvent: 'MAINTENANCE_COMPLETED', weight: 7 }],
  });
  fireEvent.click(screen.getByText(preview));
  await screen.findByText(confirm);
  expect(Object.fromEntries(review.mock.calls[1]![0])).toEqual({
    csrf: props.csrf,
    submission: 'key-4',
    replay: 'stamp-4',
    expectedCurrentVersion: '4',
    windowDays: '۴۵',
    usage: 'CAPPED',
    usageWeight: '۵',
    usageCap: '۲',
    maintenance: 'UNLIMITED',
    maintenanceWeight: '۷',
  });
  expect(review.mock.calls[1]![1]).toBeNull();
  expect(submit).toHaveBeenCalledTimes(1);
  expect(screen.getByText(/نسخهٔ مبنا ۴/)).toHaveTextContent('بلافاصله برای همهٔ سازمان‌ها');
  submit.mockResolvedValueOnce({ kind: 'CREATED', version: 5 });
  fireEvent.click(screen.getByText(confirm));
  expect(await screen.findByRole('status')).toHaveTextContent('ثبت نسخهٔ ۵');
  expect(submit.mock.calls.map(([, token]) => token)).toEqual([ready.token, 'new-review']);
  expect(Object.fromEntries(submit.mock.calls[1]![0])).toEqual({ csrf: props.csrf });
  expect(sessionStorage.length).toBe(0);
});

it('pins the chosen version through further edits and preserves the latest draft on a second conflict', async () => {
  const view = await conflict(0);
  const current = {
    version: 4,
    windowDays: 30,
    contributions: [{ ...ready.contributions[0], maxPerWindow: null }],
  };
  view.rerender(
    <ParticipationRuleForm {...props} submission={fresh.submission} current={current} />,
  );
  expect(screen.getByText(/پیش از ثبت نخستین نسخه/)).toBeVisible();
  expect(screen.getAllByRole('radio')).toHaveLength(2);
  fireEvent.click(screen.getByLabelText(/نسخهٔ تازه.*بدون سقف تعداد/));
  fireEvent.click(screen.getByText(resume));
  expect(screen.getByLabelText('شمارش ثبت کارکرد')).toHaveValue('UNLIMITED');
  expect(screen.getByLabelText('شمارش تکمیل تعمیر و نگهداری')).toHaveValue('EXCLUDED');
  fireEvent.change(screen.getByLabelText(/وزن هر رویداد ثبت کارکرد/), { target: { value: '۹' } });
  view.rerender(
    <ParticipationRuleForm
      {...props}
      current={{ ...current, version: 5 }}
      submission={{ id: 'key-5', replay: 'stamp-5', expectedCurrentVersion: 5 }}
    />,
  );
  review.mockResolvedValueOnce({
    ...ready,
    token: 'second',
    expectedCurrentVersion: 4,
    contributions: [{ triggerEvent: 'USAGE_RECORDED', weight: 9 }],
  });
  fireEvent.click(screen.getByText(preview));
  await screen.findByText(confirm);
  const form = review.mock.calls[1]![0];
  expect(form.get('expectedCurrentVersion')).toBe('4');
  expect(form.get('submission')).toBe('key-4');
  expect(form.get('usageWeight')).toBe('۹');
  expect(form.has('usageCap')).toBe(false);
  expect(form.has('maintenanceWeight')).toBe(false);
  submit.mockResolvedValueOnce({ kind: 'STALE' });
  fireEvent.click(screen.getByText(confirm));
  expect(await screen.findByText(/نسخهٔ تازه ۵/)).toBeVisible();
  expect(screen.getByLabelText(/پیش‌نویس من.*وزن هر رویداد ۹، بدون سقف تعداد/)).not.toBeChecked();
  expect(screen.getByText(resume)).toBeDisabled();
  expect(submit.mock.calls.map(([, token]) => token)).toEqual([ready.token, 'second']);
  expect(sessionStorage.length).toBe(0);
});

it('blocks a different pending attempt even if the latest rules already match the draft', async () => {
  const view = await conflict();
  view.rerender(
    <ParticipationRuleForm
      {...props}
      submission={fresh.submission}
      current={{ version: 4, windowDays: 30, contributions: ready.contributions }}
    />,
  );
  expect(screen.queryByRole('radio')).toBeNull();
  sessionStorage.setItem(storageKey, 'another-attempt');
  fireEvent.click(screen.getByText(resume));
  expect(screen.getByRole('alert')).toHaveTextContent('نتیجهٔ ثبت قبلی نامشخص');
  expect(sessionStorage.getItem(storageKey)).toBe('another-attempt');
  expect(screen.queryByText(preview)).toBeNull();
  expect(review).toHaveBeenCalledTimes(1);
  expect(submit).toHaveBeenCalledTimes(1);
});

it('resets decisions on another concurrent revision and discards the draft on a session change', async () => {
  const view = await conflict();
  view.rerender(<ParticipationRuleForm {...props} {...fresh} />);
  fireEvent.click(screen.getByLabelText(/پیش‌نویس من.*۳۰ روز/));
  const newer = {
    submission: { id: 'key-5', replay: 'stamp-5', expectedCurrentVersion: 5 },
    current: { ...fresh.current, version: 5, windowDays: 60 },
  };
  view.rerender(<ParticipationRuleForm {...props} {...newer} />);
  expect(screen.getByLabelText(/پیش‌نویس من.*۳۰ روز/)).not.toBeChecked();
  expect(screen.getByLabelText(/نسخهٔ تازه.*۶۰ روز/)).not.toBeChecked();
  expect(screen.getByText(resume)).toBeDisabled();
  view.rerender(<ParticipationRuleForm {...props} {...newer} binding="other-session" />);
  await waitFor(() => expect(screen.getByText(preview)).toBeEnabled());
  expect(screen.getByLabelText(/طول بازه/)).toHaveValue('');
  expect(screen.queryByText(resume)).toBeNull();
  expect(submit).toHaveBeenCalledTimes(1);
});

it('never treats a stale retry after an uncertain write as a definitive conflict', async () => {
  submit.mockResolvedValueOnce({ kind: 'UNCONFIRMED' }).mockResolvedValueOnce({ kind: 'STALE' });
  const view = render(<ParticipationRuleForm {...props} />);
  await fill();
  fireEvent.click(screen.getByText(confirm));
  await screen.findByText(retry);
  view.rerender(<ParticipationRuleForm {...props} {...fresh} />);
  expect(submit).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByText(retry));
  expect(await screen.findByText(/نتیجهٔ ثبت قبلی نامشخص/)).toBeVisible();
  expect(sessionStorage.getItem(storageKey)).toBe(ready.token);
  expect(screen.queryByText(resume)).toBeNull();
  expect(screen.queryByText(preview)).toBeNull();
  expect(screen.queryByRole('status')).toBeNull();
  expect(refresh).not.toHaveBeenCalled();
  expect(review).toHaveBeenCalledTimes(1);
  expect(submit.mock.calls.map(([, token]) => token)).toEqual([ready.token, ready.token]);
});

it('recovers only the sealed attempt on reload, replays explicitly and shows a single confirmed version', async () => {
  submit
    .mockRejectedValueOnce(new Error('timeout'))
    .mockResolvedValueOnce(unavailable)
    .mockResolvedValueOnce({ kind: 'CREATED', version: 4 });
  const view = render(<ParticipationRuleForm {...props} />);
  await fill();
  fireEvent.click(screen.getByText(confirm));
  expect(await screen.findByRole('alert')).toHaveTextContent('نامشخص');
  expect(sessionStorage.length).toBe(1);
  expect(sessionStorage.getItem(sessionStorage.key(0)!)).toBe(ready.token);
  view.unmount();
  review.mockResolvedValueOnce(unavailable);
  render(
    <ParticipationRuleForm
      {...props}
      submission={{ id: 'new', replay: 'new', expectedCurrentVersion: 4 }}
    />,
  );
  expect(await screen.findByRole('alert')).toHaveTextContent('در دسترس نیست');
  expect(sessionStorage.getItem(storageKey)).toBe(ready.token);
  expect(submit).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByText('بازیابی دوبارهٔ درخواست'));
  fireEvent.click(await screen.findByText(retry));
  expect(await screen.findByText(/در دسترس نیست/)).toHaveTextContent('نتیجهٔ ثبت نامشخص');
  expect(sessionStorage.getItem(storageKey)).toBe(ready.token);
  const button = screen.getByText(retry);
  expect(submit).toHaveBeenCalledTimes(2);
  expect(review.mock.calls[1]?.[1]).toBe(ready.token);
  expect(review.mock.calls[2]?.[1]).toBe(ready.token);
  expect(screen.queryByText('ویرایش پیش از ثبت')).toBeNull();
  expect(screen.getByText(/نسخهٔ مبنا ۳/)).toBeVisible();
  fireEvent.click(button);
  fireEvent.click(button);
  expect(await screen.findByRole('status')).toHaveTextContent('ثبت نسخهٔ ۴ شاخص مشارکت تأیید شد');
  expect(submit).toHaveBeenCalledTimes(3);
  for (const [form, token] of submit.mock.calls) {
    expect(Object.fromEntries(form)).toEqual({ csrf: 'csrf' });
    expect(token).toBe(ready.token);
  }
  expect(screen.queryByRole('button')).toBeNull();
  expect(sessionStorage.length).toBe(0);
});

it('does not switch attempts when storage changes during a restore outage', async () => {
  sessionStorage.setItem(storageKey, ready.token);
  review.mockResolvedValueOnce(unavailable);
  render(<ParticipationRuleForm {...props} />);
  const restore = await screen.findByText('بازیابی دوبارهٔ درخواست');
  sessionStorage.setItem(storageKey, 'other-attempt');
  fireEvent.click(restore);
  expect(await screen.findByRole('alert')).toHaveTextContent('نتیجهٔ ثبت قبلی نامشخص');
  expect(sessionStorage.getItem(storageKey)).toBe('other-attempt');
  expect(review).toHaveBeenCalledTimes(1);
  expect(submit).not.toHaveBeenCalled();
});

it('preserves a different pending attempt in this tab without dispatching', async () => {
  render(<ParticipationRuleForm {...props} />);
  await fill();
  sessionStorage.setItem(storageKey, 'other-attempt');
  fireEvent.click(screen.getByText(confirm));
  expect(await screen.findByRole('alert')).toHaveTextContent('نتیجهٔ ثبت قبلی نامشخص');
  expect(sessionStorage.getItem(storageKey)).toBe('other-attempt');
  expect(submit).not.toHaveBeenCalled();
});

it('does not send a write when the attempt cannot be saved', async () => {
  render(<ParticipationRuleForm {...props} />);
  await fill();
  const save = jest.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new Error('storage unavailable');
  });
  try {
    fireEvent.click(screen.getByText(confirm));
    expect(await screen.findByRole('alert')).toHaveTextContent('درخواستی ارسال نشد');
    expect(submit).not.toHaveBeenCalled();
  } finally {
    save.mockRestore();
  }
});

it('closes an expired restored request without sending or claiming an outcome', async () => {
  sessionStorage.setItem('rewards.participation.v1.' + props.binding, ready.token);
  review.mockResolvedValueOnce({ kind: 'EXPIRED' });
  render(<ParticipationRuleForm {...props} />);
  expect(await screen.findByRole('alert')).toHaveTextContent('نتیجهٔ ثبت قبلی نامشخص');
  expect(screen.queryByRole('status')).toBeNull();
  expect(submit).not.toHaveBeenCalled();
  expect(sessionStorage.length).toBe(0);
});

it('keeps the original outcome unknown after expiry while retiring the unusable token', async () => {
  submit.mockResolvedValueOnce({ kind: 'UNCONFIRMED' }).mockResolvedValueOnce({ kind: 'EXPIRED' });
  render(<ParticipationRuleForm {...props} />);
  await fill();
  fireEvent.click(screen.getByText(confirm));
  fireEvent.click(await screen.findByText(retry));
  expect(await screen.findByText(/نتیجهٔ ثبت قبلی نامشخص/)).toBeVisible();
  expect(screen.queryByRole('status')).toBeNull();
  expect(sessionStorage.length).toBe(0);
});
