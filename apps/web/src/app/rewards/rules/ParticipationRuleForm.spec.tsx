/** @jest-environment jsdom */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { submitParticipationReview, submitParticipationRule } from './actions';
import { ParticipationRuleForm } from './ParticipationRuleForm';

jest.mock('./actions', () => ({
  submitParticipationReview: jest.fn(),
  submitParticipationRule: jest.fn(),
}));

const review = jest.mocked(submitParticipationReview);
const submit = jest.mocked(submitParticipationRule);
const props = {
  csrf: 'csrf',
  binding: 'session',
  submission: { id: 'key', replay: 'stamp', expectedCurrentVersion: 3 },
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
const unavailable = { kind: 'REFUSED', reason: 'SESSION_UNAVAILABLE' } as const;
const storageKey = 'rewards.participation.v1.' + props.binding;

beforeEach(() => {
  sessionStorage.clear();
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

it('closes stale drafts and offers refresh without automatic resubmission', async () => {
  submit.mockResolvedValueOnce({ kind: 'STALE' });
  render(<ParticipationRuleForm {...props} />);
  await fill();
  fireEvent.click(screen.getByText(confirm));
  expect(await screen.findByRole('alert')).toHaveTextContent('نسخهٔ جاری تغییر کرده است');
  expect(screen.getByRole('button')).toHaveTextContent('دریافت نسخهٔ جاری');
  expect(sessionStorage.length).toBe(0);
  expect(submit).toHaveBeenCalledTimes(1);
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
