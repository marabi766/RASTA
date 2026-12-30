/** @jest-environment jsdom */
import { act, fireEvent, render, screen, type RenderResult } from '@testing-library/react';
import type { RecognitionPreview, RecognitionReview } from '@/server/rewards-rules';
import { previewRecognitionRule, submitRecognitionRule } from './actions';
import { RecognitionRuleForm } from './RecognitionRuleForm';

const refresh = jest.fn();
jest.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }));
jest.mock('./actions', () => ({
  previewRecognitionRule: jest.fn(),
  submitRecognitionRule: jest.fn(),
}));

type Result = ReturnType<typeof submitRecognitionRule>;
const submit = jest.fn<Result, [FormData, string]>();
const reviewDraft = jest.fn<Result, [FormData]>();
const preview = jest.mocked(previewRecognitionRule);
const submission = { id: 'original', replay: 'stamp', expectedCurrentVersion: 3 };
const personal: Extract<RecognitionPreview, { kind: 'PREVIEW' }> = {
  kind: 'PREVIEW',
  asOf: '2026-01-02T03:04:05.000Z',
  currentVersion: 3,
  current: {
    status: 'EVALUATED',
    basis: { kind: 'PARTICIPATION_SCORE', value: 19, participationRuleVersion: 2 },
    level: null,
    badges: [{ name: 'پیشگام', threshold: 8 }],
  },
  proposed: {
    status: 'EVALUATED',
    basis: { kind: 'REWARD_POINTS_CUMULATIVE', value: 41, participationRuleVersion: null },
    level: { name: 'همراه', threshold: 5 },
    badges: [],
  },
};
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

function fill(): RenderResult {
  const view = render(<RecognitionRuleForm csrf="csrf" submission={submission} />);
  const basis = screen.getByRole('combobox');
  expect(basis).toHaveValue('');
  fireEvent.change(basis, { target: { value: 'REWARD_POINTS_CUMULATIVE' } });
  fireEvent.click(screen.getByText('افزودن سطح'));
  fireEvent.change(screen.getByLabelText('نام سطح ۱'), { target: { value: 'همراه' } });
  fireEvent.change(screen.getByLabelText('حد نصاب سطح ۱'), { target: { value: '۵' } });
  return view;
}

beforeEach(() => {
  refresh.mockReset();
  submit.mockReset();
  preview.mockReset().mockResolvedValue(personal);
  reviewDraft.mockReset().mockResolvedValue(details);
  jest
    .mocked(submitRecognitionRule)
    .mockReset()
    .mockImplementation((form, token) => (token == null ? reviewDraft(form) : submit(form, token)));
});

async function review(): Promise<void> {
  fireEvent.click(screen.getByText('بازبینی پیش از ثبت نسخه برای همهٔ سازمان‌ها'));
  expect(await screen.findByText('بازبینی نسخهٔ پیشنهادی')).toHaveFocus();
  expect(submit).not.toHaveBeenCalled();
}

describe('personal preview', () => {
  const button = 'پیش‌نمایش برای من';
  const region = 'پیش‌نمایش سطح و نشان‌های من';

  async function showPreview(): Promise<HTMLElement> {
    fireEvent.click(screen.getByRole('button', { name: button }));
    return screen.findByRole('region', { name: region });
  }

  afterEach(() => {
    expect(submitRecognitionRule).not.toHaveBeenCalled();
    expect(screen.queryByText('ثبت نسخه برای همهٔ سازمان‌ها')).toBeNull();
  });

  it('only reads on demand and shows the two standings with their own basis and date', async () => {
    fill();
    expect(preview).not.toHaveBeenCalled();
    const result = await showPreview();
    expect(preview).toHaveBeenCalledTimes(1);
    expect(Object.fromEntries(preview.mock.calls[0]![1])).toMatchObject({
      submission: 'original',
      replay: 'stamp',
      expectedCurrentVersion: '3',
      basis: 'REWARD_POINTS_CUMULATIVE',
      'levels.0.threshold': '۵',
    });
    expect(result).toHaveTextContent('به وقت تهران');
    expect(result).toHaveTextContent('نسخهٔ جاری ۳');
    expect(result).toHaveTextContent('شاخص مشارکت شما، ۱۹ (نسخهٔ ۲ قواعد مشارکت)');
    expect(result).toHaveTextContent('بدون سطح');
    expect(result).toHaveTextContent('نشان پیشگام با حد نصاب ۸');
    expect(result).toHaveTextContent('نسخهٔ پیشنهادی');
    expect(result).toHaveTextContent('مجموع امتیازهای پاداش شما، ۴۱');
    expect(result).toHaveTextContent('سطح همراه با حد نصاب ۵');
    expect(result).toHaveTextContent('بدون نشان');
  });

  it('distinguishes a missing rule from a missing score without inventing a zero', async () => {
    render(
      <RecognitionRuleForm csrf="csrf" submission={{ ...submission, expectedCurrentVersion: 0 }} />,
    );
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'PARTICIPATION_SCORE' } });
    fireEvent.click(screen.getByText('افزودن سطح'));
    fireEvent.change(screen.getByLabelText('نام سطح ۱'), { target: { value: 'همراه' } });
    fireEvent.change(screen.getByLabelText('حد نصاب سطح ۱'), { target: { value: '۵' } });
    preview.mockResolvedValueOnce({
      ...personal,
      currentVersion: 0,
      current: { status: 'NO_RULE' },
      proposed: { status: 'NO_BASIS' },
    });
    const result = await showPreview();
    expect(result).toHaveTextContent('هنوز نسخه‌ای ثبت نشده است.');
    expect(result).toHaveTextContent('شاخص مشارکت برای این ارزیابی موجود نیست.');
    expect(result).not.toHaveTextContent('بدون نشان');
    expect(result).not.toHaveTextContent('شما، ۰');
  });

  it.each([
    [
      'term',
      () => fireEvent.change(screen.getByLabelText('حد نصاب سطح ۱'), { target: { value: '۶' } }),
    ],
    [
      'basis',
      () =>
        fireEvent.change(screen.getByRole('combobox'), {
          target: { value: 'PARTICIPATION_SCORE' },
        }),
    ],
    ['added row', () => fireEvent.click(screen.getByText('افزودن نشان'))],
    ['removed row', () => fireEvent.click(screen.getByText('حذف سطح ۱'))],
  ] as const)('discards the evidence immediately after editing a %s', async (_, edit) => {
    fill();
    const result = await showPreview();
    edit();
    expect(result).not.toBeInTheDocument();
    expect(preview).toHaveBeenCalledTimes(1);
  });

  it('drops a late reply if the draft has been edited, even if changed back', async () => {
    fill();
    let finish!: () => void;
    preview.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = () => resolve(personal);
      }),
    );
    fireEvent.click(screen.getByText(button));
    expect(screen.getByText(button)).toBeDisabled();
    fireEvent.submit(screen.getByRole('form'));
    const term = screen.getByLabelText('حد نصاب سطح ۱');
    fireEvent.change(term, { target: { value: '۶' } });
    fireEvent.change(term, { target: { value: '۵' } });
    expect(screen.getByText(button)).toBeEnabled();
    await act(async () => finish());
    expect(screen.queryByText(region)).toBeNull();
    expect(screen.queryByText('۴۱')).toBeNull();
  });

  it('removes the preview and blocks the old draft after a refreshed version', async () => {
    const view = fill();
    const result = await showPreview();
    view.rerender(
      <RecognitionRuleForm csrf="new" submission={{ ...submission, expectedCurrentVersion: 4 }} />,
    );
    expect(result).not.toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('نسخهٔ جاری تغییر کرده است');
    expect(screen.getByRole('combobox')).toBeDisabled();
    expect(screen.queryByText(button)).toBeNull();
    fireEvent.submit(screen.getByRole('form'));
  });

  it.each(['REFUSED', 'UNAVAILABLE', 'STALE', 'offline'] as const)(
    'clears previous evidence and reveals no details on %s',
    async (kind) => {
      fill();
      const result = await showPreview();
      if (kind === 'offline') preview.mockRejectedValueOnce(new Error('private data'));
      else preview.mockResolvedValueOnce({ kind });
      fireEvent.click(screen.getByText(button));
      expect(result).not.toBeInTheDocument();
      const alert = await screen.findByRole('alert');
      expect(alert).not.toHaveTextContent('private data');
      expect(screen.queryByText('۴۱')).toBeNull();
      expect(screen.queryByText(region)).toBeNull();
      expect(screen.queryByText('ارسال دوبارهٔ همین درخواست')).toBeNull();
    },
  );
});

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
  reviewDraft.mockResolvedValueOnce({
    ...details,
    token: 'revised',
    levels: { ...details.levels, items: [{ ...details.levels.items[0]!, threshold: 6 }] },
  });
  await review();
  expect(screen.getByRole('region')).toHaveTextContent('همراه با حد نصاب ۶');
  expect(reviewDraft).toHaveBeenCalledTimes(2);
  expect(reviewDraft.mock.calls[0]?.[0].get('levels.0.threshold')).toBe('۵');
  expect(reviewDraft.mock.calls[1]?.[0].get('levels.0.threshold')).toBe('۶');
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
  expect(submit.mock.calls[0]?.[0]).toBe(reviewDraft.mock.calls[1]?.[0]);
  expect(submit.mock.calls[0]?.[1]).toBe('revised');
  await act(async () => finish('CREATED'));
  expect(screen.getByText('ثبت نسخهٔ ۴ تأیید شد.')).toBeVisible();
  expect(screen.queryByText('ثبت نسخه برای همهٔ سازمان‌ها')).toBeNull();
});

it('keeps the draft editable on a failed read without offering to resend a write', async () => {
  fill();
  reviewDraft.mockRejectedValueOnce(new Error('offline'));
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

describe('recognition draft recovery', () => {
  const fresh = { id: 'fresh', replay: 'new-stamp', expectedCurrentVersion: 4 };
  const resume = 'ادامهٔ ویرایش پیش‌نویس';
  const confirm = 'ثبت نسخه برای همهٔ سازمان‌ها';
  const compare = 'بازبینی پیش از ثبت نسخه برای همهٔ سازمان‌ها';

  it('keeps raw edits after a competing write and requires a fresh comparison and explicit confirmation', async () => {
    const view = fill();
    fireEvent.click(screen.getByText('افزودن نشان'));
    fireEvent.change(screen.getByLabelText('نام نشان ۱'), { target: { value: 'پویا' } });
    fireEvent.change(screen.getByLabelText('کد نشان ۱'), { target: { value: 'ACTIVE_2' } });
    fireEvent.change(screen.getByLabelText('حد نصاب نشان ۱'), { target: { value: '١٢' } });
    const badge = { name: 'پویا', code: 'ACTIVE_2', threshold: 12 };
    reviewDraft.mockResolvedValueOnce({
      ...details,
      badges: { items: [{ ...badge, previous: null }], removed: [] },
    });
    submit.mockResolvedValueOnce('STALE').mockResolvedValueOnce('CREATED');
    await review();
    fireEvent.click(screen.getByText(confirm));
    expect(await screen.findByRole('alert')).toHaveTextContent('نسخهٔ جاری تغییر کرده است');
    expect(screen.queryByRole('region')).toBeNull();
    expect(screen.queryByText(confirm)).toBeNull();
    fireEvent.click(screen.getByText('دریافت نسخهٔ جاری'));
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(resume)).toBeNull();
    view.rerender(<RecognitionRuleForm csrf="csrf" submission={fresh} />);
    expect(screen.getByLabelText('کد نشان ۱')).toBeDisabled();
    fireEvent.submit(screen.getByRole('form'));
    fireEvent.click(screen.getByText(resume));
    expect(screen.getByRole('combobox')).toHaveFocus();
    expect(screen.getByRole('combobox')).toHaveValue('REWARD_POINTS_CUMULATIVE');
    expect(screen.getByLabelText('حد نصاب سطح ۱')).toHaveValue('۵');
    expect(screen.getByLabelText('نام نشان ۱')).toHaveValue('پویا');
    expect(screen.getByLabelText('کد نشان ۱')).toHaveValue('ACTIVE_2');
    expect(screen.getByLabelText('حد نصاب نشان ۱')).toHaveValue('١٢');
    expect(screen.queryByText(confirm)).toBeNull();
    expect(reviewDraft).toHaveBeenCalledTimes(1);
    expect(submit).toHaveBeenCalledTimes(1);
    expect(preview).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText('حد نصاب سطح ۱'), { target: { value: '۶' } });
    reviewDraft.mockResolvedValueOnce({
      ...details,
      token: 'reviewed-again',
      levels: {
        items: [{ name: 'همراه', threshold: 6, previous: { name: 'همراه', threshold: 4 } }],
        removed: [{ name: 'تازه‌وارد', threshold: 2 }],
      },
      badges: { items: [{ ...badge, previous: { name: 'فعال', threshold: 9 } }], removed: [] },
    });
    fireEvent.click(screen.getByText(compare));
    const impact = await screen.findByRole('region');
    expect(impact).toHaveTextContent('نسخهٔ پیشنهادی ۵ جایگزین نسخهٔ جاری ۴');
    expect(impact).toHaveTextContent('در نسخهٔ جاری، همراه با حد نصاب ۴');
    expect(impact).toHaveTextContent('تازه‌وارد با حد نصاب ۲');
    expect(impact).toHaveTextContent('در نسخهٔ جاری، فعال با حد نصاب ۹');
    const request = reviewDraft.mock.calls[1]![0];
    expect(Object.fromEntries(request)).toEqual({
      ...Object.fromEntries(submit.mock.calls[0]![0]),
      submission: fresh.id,
      replay: fresh.replay,
      expectedCurrentVersion: '4',
      'levels.0.threshold': '۶',
    });
    fireEvent.submit(screen.getByRole('form'));
    expect(submit).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByText(confirm));
    expect(await screen.findByText('ثبت نسخهٔ ۵ تأیید شد.')).toBeVisible();
    expect(submit).toHaveBeenCalledTimes(2);
    expect(submit.mock.calls[1]![0]).toBe(request);
    expect(submit.mock.calls[1]![1]).toBe('reviewed-again');
  });

  it('never restores a superseded review or accepts older or partially recycled stamps', async () => {
    const view = fill();
    await review();
    for (const candidate of [
      { ...fresh, id: submission.id },
      { ...fresh, replay: submission.replay },
      { ...fresh, id: '' },
      { ...fresh, replay: '' },
      submission,
      { ...fresh, expectedCurrentVersion: 2 },
    ]) {
      view.rerender(<RecognitionRuleForm csrf="csrf" submission={candidate} />);
      expect(screen.queryByText(resume)).toBeNull();
      expect(screen.queryByText(confirm)).toBeNull();
      fireEvent.submit(screen.getByRole('form'));
    }
    view.rerender(<RecognitionRuleForm csrf="csrf" submission={fresh} />);
    fireEvent.click(screen.getByText(resume));
    expect(screen.queryByRole('region')).toBeNull();
    expect(reviewDraft).toHaveBeenCalledTimes(1);
    expect(submit).not.toHaveBeenCalled();
  });

  it('keeps partially edited rows but drops a late personal preview across refreshes', async () => {
    const view = fill();
    let finish!: () => void;
    preview.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = () => resolve(personal);
      }),
    );
    fireEvent.click(screen.getByText('پیش‌نمایش برای من'));
    view.rerender(<RecognitionRuleForm csrf="csrf" submission={fresh} />);
    fireEvent.click(screen.getByText(resume));
    await act(async () => finish());
    expect(screen.queryByText('۴۱')).toBeNull();
    expect(preview).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByText('افزودن نشان'));
    fireEvent.change(screen.getByLabelText('نام نشان ۱'), { target: { value: 'ناتمام' } });
    const newer = { id: 'later', replay: 'later-stamp', expectedCurrentVersion: 5 };
    view.rerender(<RecognitionRuleForm csrf="csrf" submission={newer} />);
    fireEvent.click(screen.getByText(resume));
    expect(screen.getByLabelText('نام نشان ۱')).toHaveValue('ناتمام');
    expect(screen.getByLabelText('کد نشان ۱')).toBeInvalid();
    fireEvent.click(screen.getByText(compare));
    expect(submitRecognitionRule).not.toHaveBeenCalled();
  });

  it('does not expose a late review when another edit wins during recovery', async () => {
    const view = fill();
    view.rerender(<RecognitionRuleForm csrf="csrf" submission={fresh} />);
    fireEvent.click(screen.getByText(resume));
    let finish!: () => void;
    reviewDraft.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = () => resolve(details);
      }),
    );
    fireEvent.click(screen.getByText(compare));
    const newer = { id: 'latest', replay: 'latest-stamp', expectedCurrentVersion: 5 };
    view.rerender(<RecognitionRuleForm csrf="csrf" submission={newer} />);
    expect(screen.queryByText(resume)).toBeNull();
    await act(async () => finish());
    expect(screen.queryByText(confirm)).toBeNull();
    fireEvent.click(screen.getByText(resume));
    expect(screen.getByLabelText('نام سطح ۱')).toHaveValue('همراه');
    expect(screen.queryByRole('region')).toBeNull();
    expect(reviewDraft).toHaveBeenCalledTimes(1);
    expect(submit).not.toHaveBeenCalled();
  });

  it('drops the draft on a changed login even if the old props return', () => {
    const view = fill();
    view.rerender(<RecognitionRuleForm csrf="another-login" submission={fresh} />);
    expect(screen.queryByDisplayValue('همراه')).toBeNull();
    expect(screen.queryByDisplayValue(submission.replay)).toBeNull();
    expect(screen.queryByText(resume)).toBeNull();
    view.rerender(<RecognitionRuleForm csrf="csrf" submission={fresh} />);
    expect(screen.queryByText(resume)).toBeNull();
    expect(screen.getByRole('combobox')).toBeDisabled();
    expect(submitRecognitionRule).not.toHaveBeenCalled();
  });

  it('never restores drafts into a replacement actor or organization scope', () => {
    const view = fill();
    view.rerender(<RecognitionRuleForm csrf="csrf" submission={fresh} />);
    expect(screen.getByText(resume)).toBeVisible();
    view.rerender(
      <RecognitionRuleForm key="another-actor-or-org" csrf="csrf" submission={fresh} />,
    );
    expect(screen.getByRole('combobox')).toHaveValue('');
    expect(screen.queryByLabelText('نام سطح ۱')).toBeNull();
    expect(screen.queryByText(resume)).toBeNull();
    expect(submitRecognitionRule).not.toHaveBeenCalled();
  });

  it('closes recovery on role loss even if later props carry a newer submission', async () => {
    const view = fill();
    reviewDraft.mockResolvedValueOnce('REFUSED');
    fireEvent.click(screen.getByText(compare));
    expect(await screen.findByRole('alert')).toHaveTextContent('دسترسی');
    view.rerender(<RecognitionRuleForm csrf="csrf" submission={fresh} />);
    expect(screen.getByRole('alert')).toHaveTextContent('دسترسی');
    expect(screen.queryByDisplayValue('همراه')).toBeNull();
    expect(screen.queryByText(resume)).toBeNull();
    expect(screen.queryByText(compare)).toBeNull();
    fireEvent.submit(screen.getByRole('form'));
    expect(reviewDraft).toHaveBeenCalledTimes(1);
    expect(submit).not.toHaveBeenCalled();
  });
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
  reviewDraft.mockResolvedValueOnce({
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
  expect(screen.queryByText('پیش‌نمایش برای من')).toBeNull();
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
    const view = fill();
    await review();
    fireEvent.click(screen.getByText('ثبت نسخه برای همهٔ سازمان‌ها'));
    view.rerender(
      <RecognitionRuleForm
        csrf="csrf"
        submission={{ id: 'fresh', replay: 'new', expectedCurrentVersion: 4 }}
      />,
    );
    expect(screen.queryByText('ادامهٔ ویرایش پیش‌نویس')).toBeNull();
    fireEvent.click(await screen.findByText('ارسال دوبارهٔ همین درخواست'));
    expect(await screen.findByText(/نتیجهٔ درخواست قبلی همچنان مشخص نیست/)).toBeVisible();
    expect(screen.getByRole('combobox')).toBeDisabled();
    expect(screen.queryByText('ارسال دوبارهٔ همین درخواست')).toBeNull();
    expect(screen.queryByText(/ثبت نسخهٔ ۴ تأیید شد/)).toBeNull();
    expect(screen.queryByText('ادامهٔ ویرایش پیش‌نویس')).toBeNull();
    expect(submit).toHaveBeenCalledTimes(2);
    expect(submit.mock.calls[1]?.[0]).toBe(submit.mock.calls[0]?.[0]);
    if (reason === 'REFUSED') expect(screen.queryByDisplayValue('همراه')).toBeNull();
  },
);
