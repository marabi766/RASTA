/** @jest-environment jsdom */
import { fireEvent, render, screen } from '@testing-library/react';
import { BASELINE_FIELD, CSRF_FIELD } from '@/lib/form-fields';
import { SettingsForm } from './SettingsForm';
import { submitAggregationSetting } from './setting-actions';

const mockRefresh = jest.fn();
jest.mock('next/navigation', () => ({ useRouter: () => ({ refresh: mockRefresh }) }));
jest.mock('./setting-actions', () => ({ submitAggregationSetting: jest.fn() }));

const submit = jest.mocked(submitAggregationSetting);
const setting = {
  windowHours: 24,
  minQuantity: 0,
  shortfallPolicy: 'EXTEND',
  settingVersion: null,
  recordedAt: null,
} as const;

beforeEach(() => {
  jest.clearAllMocks();
  render(<SettingsForm setting={setting} csrfToken="csrf" baseline="signed" />);
});

it('freezes the exact form across a lost reply and prevents concurrent submissions', async () => {
  submit
    .mockRejectedValueOnce(new Error('private-marker'))
    .mockResolvedValueOnce({ kind: 'CONFIRMED', version: 1 });
  const hours = screen.getByLabelText(/طول پنجره/);
  const form = hours.closest('form');
  if (!form) throw new Error('Missing form');
  expect(form.dir).toBe('rtl');
  fireEvent.change(hours, { target: { value: '۳۶' } });
  fireEvent.change(screen.getByLabelText(/حداقل مقدار/), { target: { value: '۵' } });
  fireEvent.change(screen.getByLabelText(/تصمیم هنگام کمبود/), { target: { value: 'REFER' } });
  fireEvent.submit(form);
  fireEvent.submit(form);
  const retry = await screen.findByText('بررسی دوباره همین درخواست');
  expect(submit).toHaveBeenCalledTimes(1);
  expect(document.body.innerHTML).not.toContain('private-marker');
  expect(screen.queryByLabelText(/طول پنجره/)).toBeNull();
  const post = submit.mock.calls[0]![1];
  expect(Object.fromEntries(post)).toEqual({
    [CSRF_FIELD]: 'csrf',
    [BASELINE_FIELD]: 'signed',
    windowHours: '۳۶',
    minQuantity: '۵',
    shortfallPolicy: 'REFER',
  });
  fireEvent.click(retry);
  await screen.findByText(/ثبت نسخه ۱ تأیید شد/);
  expect(submit.mock.calls[1]![1]).toBe(post);
  expect(screen.queryByText('ثبت تنظیمات جدید')).toBeNull();
});

it('allows corrections locally but requires a fresh read after a version conflict', async () => {
  submit
    .mockResolvedValueOnce({ kind: 'INVALID', message: 'مقدار نامعتبر' })
    .mockResolvedValueOnce({ kind: 'RELOAD', message: 'نسخه تغییر کرد' });
  fireEvent.click(screen.getByText('ثبت تنظیمات جدید'));
  await screen.findByText('مقدار نامعتبر');
  fireEvent.change(screen.getByLabelText(/حداقل مقدار/), { target: { value: '۶' } });
  fireEvent.click(screen.getByText('ثبت تنظیمات جدید'));
  await screen.findByText('نسخه تغییر کرد');
  expect(submit.mock.calls[1]![1].get('minQuantity')).toBe('۶');
  expect(screen.queryByLabelText(/طول پنجره/)).toBeNull();
  fireEvent.click(screen.getByText('خواندن آخرین تنظیمات'));
  expect(mockRefresh).toHaveBeenCalledTimes(1);
  expect(submit).toHaveBeenCalledTimes(2);
});
