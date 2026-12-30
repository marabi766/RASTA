/** @jest-environment jsdom */
import { act, fireEvent, render, screen } from '@testing-library/react';
import type { RecognitionReview } from '@/server/rewards-rules';
import { submitRecognitionRule } from './actions';
import { RecognitionRuleForm } from './RecognitionRuleForm';

jest.mock('./actions', () => ({ submitRecognitionRule: jest.fn() }));

type Result = ReturnType<typeof submitRecognitionRule>;
const submit = jest.fn<Result, [FormData, string]>();
const preview = jest.fn<Result, [FormData]>();
const submission = { id: 'original', replay: 'stamp', expectedCurrentVersion: 3 };
const details: RecognitionReview = {
  kind: 'READY',
  token: 'reviewed',
  basis: 'REWARD_POINTS_CUMULATIVE',
  currentBasis: 'PARTICIPATION_SCORE',
  levels: {
    items: [{ name: 'همراه', threshold: 5, previous: { name: 'همراه', threshold: 3 } }],
    removed: [{ name: 'آغاز', threshold: 1 }],
  },
  badges: { items: [], removed: [{ name: 'پیشگام', threshold: 8 }] },
};

function fill(): void {
  render(<RecognitionRuleForm csrf="csrf" submission={submission} />);
  const basis = screen.getByRole('combobox');
  expect(basis).toHaveValue('');
  fireEvent.change(basis, { target: { value: 'REWARD_POINTS_CUMULATIVE' } });
  fireEvent.click(screen.getByText('افزودن سطح'));
  fireEvent.change(screen.getByLabelText('نام سطح ۱'), { target: { value: 'همراه' } });
  fireEvent.change(screen.getByLabelText('حد نصاب سطح ۱'), { target: { value: '۵' } });
}

beforeEach(() => {
  submit.mockReset();
  preview.mockReset().mockResolvedValue(details);
  jest
    .mocked(submitRecognitionRule)
    .mockReset()
    .mockImplementation((form, token) => (token == null ? preview(form) : submit(form, token)));
});

async function review(): Promise<void> {
  fireEvent.click(screen.getByText('بازبینی پیش از ثبت نسخه برای همهٔ سازمان‌ها'));
  expect(await screen.findByText('بازبینی نسخهٔ پیشنهادی')).toHaveFocus();
  expect(submit).not.toHaveBeenCalled();
}

it('shows the current and proposed terms, then discards confirmation on edit', async () => {
  fill();
  expect(screen.queryByText('ثبت نسخه برای همهٔ سازمان‌ها')).toBeNull();
  await review();
  const region = screen.getByRole('region', { name: 'بازبینی نسخهٔ پیشنهادی' });
  expect(region).toHaveTextContent('نسخهٔ پیشنهادی ۴ جایگزین نسخهٔ جاری ۳ خواهد شد.');
  expect(region).toHaveTextContent('مبنای پیشنهادی، مجموع امتیازهای پاداش');
  expect(region).toHaveTextContent('مبنای جاری، شاخص مشارکت');
  expect(region).toHaveTextContent('همراه با حد نصاب ۵');
  expect(region).toHaveTextContent('در نسخهٔ جاری، همراه با حد نصاب ۳');
  expect(region).toHaveTextContent('سطح‌های حذف‌شونده (۱)');
  expect(region).toHaveTextContent('آغاز با حد نصاب ۱');
  expect(region).toHaveTextContent('نشان‌های حذف‌شونده (۱)');
  expect(region).toHaveTextContent('پیشگام با حد نصاب ۸');
  expect(screen.getByLabelText('حد نصاب سطح ۱')).toBeDisabled();
  fireEvent.submit(screen.getByRole('form'));
  expect(submit).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('ویرایش پیش از ثبت'));
  expect(screen.getByRole('combobox')).toHaveFocus();
  expect(screen.queryByText('ثبت نسخه برای همهٔ سازمان‌ها')).toBeNull();
  expect(region).not.toBeInTheDocument();
  expect(screen.getByLabelText('نام سطح ۱')).toHaveValue('همراه');
  fireEvent.change(screen.getByLabelText('حد نصاب سطح ۱'), { target: { value: '۶' } });
  preview.mockResolvedValueOnce({
    ...details,
    token: 'revised',
    levels: { ...details.levels, items: [{ ...details.levels.items[0]!, threshold: 6 }] },
  });
  await review();
  expect(screen.getByRole('region')).toHaveTextContent('همراه با حد نصاب ۶');
  expect(preview).toHaveBeenCalledTimes(2);
  expect(preview.mock.calls[0]?.[0].get('levels.0.threshold')).toBe('۵');
  expect(preview.mock.calls[1]?.[0].get('levels.0.threshold')).toBe('۶');
  let finish!: (value: 'CREATED') => void;
  submit.mockReturnValueOnce(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  const confirm = screen.getByText('ثبت نسخه برای همهٔ سازمان‌ها');
  fireEvent.click(confirm);
  fireEvent.click(confirm);
  expect(confirm).toBeDisabled();
  expect(screen.getByText('ویرایش پیش از ثبت')).toBeDisabled();
  expect(submit).toHaveBeenCalledTimes(1);
  expect(submit.mock.calls[0]?.[0]).toBe(preview.mock.calls[1]?.[0]);
  expect(submit.mock.calls[0]?.[1]).toBe('revised');
  await act(async () => finish('CREATED'));
  expect(screen.getByText('ثبت نسخهٔ ۴ تأیید شد.')).toBeVisible();
  expect(screen.queryByText('ثبت نسخه برای همهٔ سازمان‌ها')).toBeNull();
});

it('keeps the draft editable on a failed read without offering to resend a write', async () => {
  fill();
  preview.mockRejectedValueOnce(new Error('offline'));
  fireEvent.click(screen.getByText('بازبینی پیش از ثبت نسخه برای همهٔ سازمان‌ها'));
  expect(await screen.findByRole('alert')).toHaveTextContent(
    'بررسی نسخهٔ جاری و مجوز ثبت ممکن نشد',
  );
  expect(screen.getByLabelText('نام سطح ۱')).toBeEnabled();
  expect(screen.queryByText('ارسال دوبارهٔ همین درخواست')).toBeNull();
  await review();
});

it('keeps entered terms when a row is removed and sends explicit empty badges', async () => {
  submit.mockResolvedValueOnce('STALE');
  fill();
  fireEvent.click(screen.getByText('افزودن سطح'));
  fireEvent.change(screen.getByLabelText('نام سطح ۲'), { target: { value: 'پیشرو' } });
  fireEvent.change(screen.getByLabelText('حد نصاب سطح ۲'), { target: { value: '۷' } });
  fireEvent.click(screen.getByText('حذف سطح ۱'));
  await review();
  fireEvent.click(screen.getByText('ثبت نسخه برای همهٔ سازمان‌ها'));
  expect(await screen.findByRole('alert')).toHaveTextContent('نسخهٔ جاری تغییر کرده است');
  expect(Object.fromEntries(submit.mock.calls[0]![0])).toEqual({
    csrf: 'csrf',
    submission: 'original',
    replay: 'stamp',
    expectedCurrentVersion: '3',
    basis: 'REWARD_POINTS_CUMULATIVE',
    levels: '1',
    'levels.0.name': 'پیشرو',
    'levels.0.threshold': '۷',
    badges: '0',
  });
  expect(screen.queryByRole('button', { name: 'ثبت نسخه برای همهٔ سازمان‌ها' })).toBeNull();
});

it('keeps the signed draft through a refresh outage but closes on logout', async () => {
  submit
    .mockResolvedValueOnce({ kind: 'REFUSED', reason: 'SESSION_UNAVAILABLE' })
    .mockResolvedValueOnce({ kind: 'REFUSED', reason: 'NO_SESSION' });
  fill();
  await review();
  const send = screen.getByText('ثبت نسخه برای همهٔ سازمان‌ها');
  fireEvent.click(send);
  expect(await screen.findByRole('alert')).toHaveTextContent('در دسترس نیست');
  expect(screen.getByLabelText('نام سطح ۱')).toHaveValue('همراه');
  expect(send).toBeEnabled();
  fireEvent.click(send);
  expect(await screen.findByText(/نشست شما پایان یافته/)).toBeVisible();
  expect(screen.getByRole('combobox')).toBeDisabled();
  expect(screen.queryByText('ثبت نسخه برای همهٔ سازمان‌ها')).toBeNull();
  expect(Object.fromEntries(submit.mock.calls[1]![0])).toEqual(
    Object.fromEntries(submit.mock.calls[0]![0]),
  );
});

it('locks ambiguous requests across rerenders and a refresh outage and retries the same form only', async () => {
  submit
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce({ kind: 'REFUSED', reason: 'SESSION_UNAVAILABLE' })
    .mockResolvedValueOnce('CREATED');
  const view = render(<RecognitionRuleForm csrf="csrf" submission={submission} />);
  fireEvent.change(screen.getByRole('combobox'), { target: { value: 'PARTICIPATION_SCORE' } });
  fireEvent.click(screen.getByText('افزودن نشان'));
  fireEvent.change(screen.getByLabelText('نام نشان ۱'), { target: { value: 'همراه' } });
  fireEvent.change(screen.getByLabelText('کد نشان ۱'), { target: { value: 'EXAMPLE' } });
  fireEvent.change(screen.getByLabelText('حد نصاب نشان ۱'), { target: { value: '۰' } });
  preview.mockResolvedValueOnce({
    ...details,
    basis: 'PARTICIPATION_SCORE',
    levels: { items: [], removed: [] },
    badges: {
      items: [{ name: 'همراه', code: 'EXAMPLE', threshold: 0, previous: null }],
      removed: [],
    },
  });
  await review();
  expect(screen.getByRole('region')).toHaveTextContent('همراه (EXAMPLE) با حد نصاب ۰');
  fireEvent.click(screen.getByText('ثبت نسخه برای همهٔ سازمان‌ها'));
  expect(await screen.findByRole('alert')).toHaveTextContent('نتیجهٔ ثبت مشخص نیست');
  expect(screen.queryByText('ویرایش پیش از ثبت')).toBeNull();
  view.rerender(
    <RecognitionRuleForm
      csrf="csrf"
      submission={{ id: 'fresh', replay: 'new', expectedCurrentVersion: 4 }}
    />,
  );
  expect(screen.getByRole('combobox')).toBeDisabled();
  fireEvent.click(screen.getByText('ارسال دوبارهٔ همین درخواست'));
  expect(await screen.findByText(/در دسترس نیست/)).toHaveTextContent('نتیجهٔ ثبت مشخص نیست');
  expect(screen.getByRole('combobox')).toBeDisabled();
  fireEvent.click(screen.getByText('ارسال دوبارهٔ همین درخواست'));
  expect(await screen.findByText('ثبت نسخهٔ ۴ تأیید شد.')).toBeVisible();
  expect(submit).toHaveBeenCalledTimes(3);
  expect(submit.mock.calls.map(([, token]) => token)).toEqual(['reviewed', 'reviewed', 'reviewed']);
  expect(submit.mock.calls[2]?.[0]).toBe(submit.mock.calls[0]?.[0]);
  expect(submit.mock.calls[1]?.[0]).toBe(submit.mock.calls[0]?.[0]);
  expect(Object.fromEntries(submit.mock.calls[1]![0])).toMatchObject({
    submission: 'original',
    replay: 'stamp',
    expectedCurrentVersion: '3',
    levels: '0',
    badges: '1',
    'badges.0.code': 'EXAMPLE',
  });
});

it.each(['REFUSED', 'STALE'] as const)(
  'does not turn a %s retry into a definitive outcome',
  async (reason) => {
    submit.mockResolvedValueOnce('UNCONFIRMED').mockResolvedValueOnce(reason);
    fill();
    await review();
    fireEvent.click(screen.getByText('ثبت نسخه برای همهٔ سازمان‌ها'));
    fireEvent.click(await screen.findByText('ارسال دوبارهٔ همین درخواست'));
    expect(await screen.findByText(/نتیجهٔ درخواست قبلی همچنان مشخص نیست/)).toBeVisible();
    expect(screen.getByRole('combobox')).toBeDisabled();
    expect(screen.queryByText('ارسال دوبارهٔ همین درخواست')).toBeNull();
    expect(screen.queryByText(/ثبت نسخهٔ ۴ تأیید شد/)).toBeNull();
  },
);
