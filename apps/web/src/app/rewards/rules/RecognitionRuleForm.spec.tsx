/** @jest-environment jsdom */
import { fireEvent, render, screen } from '@testing-library/react';
import { submitRecognitionRule } from './actions';
import { RecognitionRuleForm } from './RecognitionRuleForm';

jest.mock('./actions', () => ({ submitRecognitionRule: jest.fn() }));

const submit = jest.mocked(submitRecognitionRule);
const submission = { id: 'original', replay: 'stamp', expectedCurrentVersion: 3 };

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
});

it('keeps entered terms when a row is removed and sends explicit empty badges', async () => {
  submit.mockResolvedValueOnce('STALE');
  fill();
  fireEvent.click(screen.getByText('افزودن سطح'));
  fireEvent.change(screen.getByLabelText('نام سطح ۲'), { target: { value: 'پیشرو' } });
  fireEvent.change(screen.getByLabelText('حد نصاب سطح ۲'), { target: { value: '۷' } });
  fireEvent.click(screen.getByText('حذف سطح ۱'));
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
  fireEvent.click(screen.getByText('ثبت نسخه برای همهٔ سازمان‌ها'));
  expect(await screen.findByRole('alert')).toHaveTextContent('نتیجهٔ ثبت مشخص نیست');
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

it('does not turn a refused retry into a definitive outcome', async () => {
  submit.mockResolvedValueOnce('UNCONFIRMED').mockResolvedValueOnce('REFUSED');
  fill();
  fireEvent.click(screen.getByText('ثبت نسخه برای همهٔ سازمان‌ها'));
  fireEvent.click(await screen.findByText('ارسال دوبارهٔ همین درخواست'));
  expect(await screen.findByText(/نتیجهٔ درخواست قبلی همچنان مشخص نیست/)).toBeVisible();
  expect(screen.getByRole('combobox')).toBeDisabled();
});
