/** @jest-environment jsdom */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { submitOrderRuleEditReview, submitOrderRuleEdit } from './actions';
import { OrderRuleEditForm } from './OrderRuleEditForm';

const mockRefresh = jest.fn();
jest.mock('next/navigation', () => ({ useRouter: () => ({ refresh: mockRefresh }) }));
jest.mock('./actions', () => ({
  submitOrderRuleEditReview: jest.fn(),
  submitOrderRuleEdit: jest.fn(),
}));

const review = jest.mocked(submitOrderRuleEditReview);
const submit = jest.mocked(submitOrderRuleEdit);
const before = { label: 'خرید اولیه', validTo: '2098-04-04T10:00:01.123Z' };
const props = {
  csrf: 'csrf',
  draft: {
    binding: 'session',
    revision: 'version',
    submission: { id: 'key', replay: 'stamp' },
    ...before,
  },
  ended: false,
};
const fresh = {
  ...props.draft,
  revision: 'refreshed',
  label: 'خرید تازه',
  validTo: '2099-04-04T10:00:02.321Z',
  submission: { id: 'key-2', replay: 'stamp-2' },
};
const ready = {
  kind: 'READY',
  token: 'sealed-review',
  before,
  after: { label: 'خرید قطعات', validTo: null },
} as const;
const start = 'ویرایش پیش‌نویس خرید';
const preview = 'بازبینی ویرایش';
const save = 'تأیید و ذخیرهٔ ویرایش';
const retry = 'ارسال دوبارهٔ همین ویرایش';
const endMode = 'پایان اعتبار پیش‌نویس';
const title = /عنوان پیش‌نویس/;
const endTime = /پایان اعتبار تازه به وقت تهران/;
const keepLabel = /حفظ عنوان من/;
const keepEnd = /حفظ تغییر پایان اعتبار من/;
const retain = 'حفظ انتخاب‌ها و ادامهٔ ویرایش';
const refresh = 'دریافت دوبارهٔ نسخهٔ تازه';
const storageKey = 'rewards.order-rule-edit.v1.session';

async function edit(): Promise<void> {
  await waitFor(() => expect(screen.getByText(start)).toBeEnabled());
  fireEvent.click(screen.getByText(start));
}

async function previewChanges(): Promise<void> {
  await edit();
  fireEvent.change(screen.getByLabelText(title), { target: { value: ready.after.label } });
  fireEvent.change(screen.getByLabelText(endMode), { target: { value: 'CLEAR' } });
  fireEvent.click(screen.getByText(preview));
  await screen.findByText(save);
}

async function staleReview(): Promise<void> {
  review.mockResolvedValueOnce({ kind: 'STALE' });
  fireEvent.click(screen.getByText(preview));
  await screen.findByText(refresh);
  expect(mockRefresh).toHaveBeenCalledTimes(1);
  expect(screen.queryByText(save)).toBeNull();
  expect(submit).not.toHaveBeenCalled();
}

beforeEach(() => {
  sessionStorage.clear();
  mockRefresh.mockClear();
  review.mockReset().mockResolvedValue(ready);
  submit.mockReset().mockResolvedValue({ kind: 'SAVED' });
});
afterEach(() => jest.restoreAllMocks());

it('refreshes idle rows without replacing an open revision or its submission key', async () => {
  const { rerender } = render(<OrderRuleEditForm {...props} />);
  rerender(<OrderRuleEditForm {...props} draft={fresh} />);
  expect(screen.getByText(fresh.label)).toBeVisible();
  await edit();
  expect(screen.getByLabelText(title)).toHaveValue(fresh.label);
  fireEvent.change(screen.getByLabelText(title), { target: { value: ready.after.label } });
  rerender(<OrderRuleEditForm {...props} ended />);
  review.mockResolvedValueOnce({ kind: 'STALE' });
  fireEvent.click(screen.getByText(preview));
  expect(await screen.findByRole('alert')).toHaveTextContent('پیش‌نویس تغییر کرده است');
  expect(Object.fromEntries(review.mock.calls[0]![0])).toMatchObject({
    revision: 'refreshed',
    submission: 'key-2',
    replay: 'stamp-2',
    label: ready.after.label,
  });
  expect(submit).not.toHaveBeenCalled();
});

it('compares both edits, retains only the selected Tehran time and saves only the new review', async () => {
  const { rerender } = render(<OrderRuleEditForm {...props} />);
  await edit();
  fireEvent.change(screen.getByLabelText(title), { target: { value: ready.after.label } });
  fireEvent.change(screen.getByLabelText(endMode), { target: { value: 'SET' } });
  const time = '۱۴۸۰/۰۱/۱۵ ۱۳:۳۰:۰۷';
  fireEvent.change(screen.getByLabelText(endTime), { target: { value: time } });
  await staleReview();
  expect(screen.queryByText(retain)).toBeNull();
  expect(sessionStorage.length).toBe(0);
  rerender(<OrderRuleEditForm {...props} draft={fresh} />);
  expect(screen.getByText(before.label)).toBeVisible();
  expect(screen.getByText(fresh.label)).toBeVisible();
  expect(screen.getByText(ready.after.label)).toBeVisible();
  expect(screen.getByText(time)).toBeVisible();
  for (const draft of [before, fresh]) {
    expect(document.querySelector(`time[datetime="${draft.validTo}"]`)).toBeVisible();
  }
  expect(screen.getByLabelText(keepLabel)).not.toBeChecked();
  expect(screen.getByLabelText(keepEnd)).not.toBeChecked();
  fireEvent.click(screen.getByLabelText(keepEnd));
  fireEvent.click(screen.getByText(retain));
  expect(screen.getByLabelText(title)).toHaveValue(fresh.label);
  expect(screen.getByLabelText(endTime)).toHaveValue(time);
  expect(review).toHaveBeenCalledTimes(1);
  expect(screen.queryByText(save)).toBeNull();
  const next = {
    ...ready,
    token: 'new-sealed-review',
    before: { label: fresh.label, validTo: fresh.validTo },
    after: { label: fresh.label, validTo: '2101-04-04T10:00:07.000Z' },
  };
  review.mockResolvedValueOnce(next);
  fireEvent.click(screen.getByText(preview));
  await screen.findByText(save);
  expect(Object.fromEntries(review.mock.calls[1]![0])).toEqual({
    csrf: props.csrf,
    binding: fresh.binding,
    revision: fresh.revision,
    submission: fresh.submission.id,
    replay: fresh.submission.replay,
    label: fresh.label,
    endMode: 'SET',
    validTo: '2101-04-04T13:30:07',
  });
  expect(review.mock.calls[1]![1]).toBeNull();
  expect(submit).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText(save));
  await screen.findByRole('status');
  expect(submit).toHaveBeenCalledTimes(1);
  expect(submit).toHaveBeenCalledWith(expect.any(FormData), next.token);
});

it('keeps a concurrent end with a retained label and drops unsent edits on cancel', async () => {
  const { rerender } = render(<OrderRuleEditForm {...props} />);
  await edit();
  fireEvent.change(screen.getByLabelText(title), { target: { value: ready.after.label } });
  await staleReview();
  rerender(
    <OrderRuleEditForm {...props} draft={{ ...fresh, submission: props.draft.submission }} />,
  );
  fireEvent.click(screen.getByText(refresh));
  expect(mockRefresh).toHaveBeenCalledTimes(2);
  rerender(<OrderRuleEditForm {...props} draft={fresh} />);
  expect(screen.queryByLabelText(keepEnd)).toBeNull();
  fireEvent.click(screen.getByLabelText(keepLabel));
  fireEvent.click(screen.getByText(retain));
  expect(screen.getByLabelText(title)).toHaveValue(ready.after.label);
  review.mockResolvedValueOnce({ kind: 'UNAVAILABLE' });
  fireEvent.click(screen.getByText(preview));
  await screen.findByRole('alert');
  expect(Object.fromEntries(review.mock.calls[1]![0])).toMatchObject({
    label: ready.after.label,
    endMode: 'KEEP',
    revision: fresh.revision,
  });
  expect(review.mock.calls[1]![0].has('validTo')).toBe(false);
  fireEvent.click(screen.getByText('انصراف'));
  await edit();
  expect(screen.getByLabelText(title)).toHaveValue(fresh.label);
  expect(submit).not.toHaveBeenCalled();
});

it('retains explicit removals but cannot save after access is revoked on the new review', async () => {
  const { rerender } = render(<OrderRuleEditForm {...props} />);
  await edit();
  fireEvent.change(screen.getByLabelText(title), { target: { value: '' } });
  fireEvent.change(screen.getByLabelText(endMode), { target: { value: 'CLEAR' } });
  await staleReview();
  rerender(<OrderRuleEditForm {...props} draft={fresh} />);
  fireEvent.click(screen.getByLabelText(keepLabel));
  fireEvent.click(screen.getByLabelText(keepEnd));
  fireEvent.click(screen.getByText(retain));
  expect(screen.getByLabelText(title)).toHaveValue('');
  expect(screen.getByLabelText(endMode)).toHaveValue('CLEAR');
  review.mockResolvedValueOnce({ kind: 'REFUSED' });
  fireEvent.click(screen.getByText(preview));
  expect(await screen.findByRole('alert')).toHaveTextContent('مجوز ویرایش این پیش‌نویس تأیید نشد');
  expect(screen.queryByText(save)).toBeNull();
  expect(screen.queryByText(retain)).toBeNull();
  expect(submit).not.toHaveBeenCalled();
  expect(sessionStorage.length).toBe(0);
});

it('retains a non-overlapping label without requesting a second removal of the same end', async () => {
  const { rerender } = render(<OrderRuleEditForm {...props} />);
  await edit();
  fireEvent.change(screen.getByLabelText(title), { target: { value: ready.after.label } });
  fireEvent.change(screen.getByLabelText(endMode), { target: { value: 'CLEAR' } });
  await staleReview();
  rerender(
    <OrderRuleEditForm {...props} draft={{ ...fresh, label: before.label, validTo: null }} />,
  );
  expect(screen.getByLabelText(keepLabel)).toBeChecked();
  expect(screen.getByLabelText(keepEnd)).toBeDisabled();
  expect(screen.getByText('تاریخ پایان در نسخهٔ تازه حذف شده است.')).toBeVisible();
  fireEvent.click(screen.getByText(retain));
  expect(screen.getByLabelText(title)).toHaveValue(ready.after.label);
  expect(screen.getByLabelText(endMode)).toHaveValue('KEEP');
  expect(review).toHaveBeenCalledTimes(1);
  expect(submit).not.toHaveBeenCalled();
});

it('resets choices on another revision and cannot remove an end that has passed', async () => {
  const { rerender } = render(<OrderRuleEditForm {...props} />);
  await edit();
  fireEvent.change(screen.getByLabelText(endMode), { target: { value: 'CLEAR' } });
  await staleReview();
  rerender(<OrderRuleEditForm {...props} draft={fresh} />);
  expect(screen.queryByLabelText(keepLabel)).toBeNull();
  fireEvent.click(screen.getByLabelText(keepEnd));
  rerender(<OrderRuleEditForm {...props} draft={{ ...fresh, revision: 'newer' }} />);
  expect(screen.getByLabelText(keepEnd)).not.toBeChecked();
  const latest = { ...fresh, revision: 'last', validTo: '2020-01-01T00:00:00.000Z' };
  rerender(<OrderRuleEditForm {...props} draft={latest} ended />);
  expect(screen.getByLabelText(keepEnd)).toBeDisabled();
  expect(screen.getByLabelText(keepEnd)).not.toBeChecked();
  fireEvent.click(screen.getByText('ادامه با نسخهٔ تازه'));
  expect(screen.getByLabelText(title)).toHaveValue(latest.label);
  expect(screen.queryByRole('combobox')).toBeNull();
  expect(review).toHaveBeenCalledTimes(1);
  expect(submit).not.toHaveBeenCalled();
});

it('never carries unsent edits to another session, organization or rule binding', async () => {
  const { rerender } = render(<OrderRuleEditForm {...props} />);
  await edit();
  fireEvent.change(screen.getByLabelText(title), { target: { value: ready.after.label } });
  await staleReview();
  rerender(<OrderRuleEditForm {...props} draft={{ ...fresh, binding: 'other' }} />);
  await edit();
  expect(screen.getByLabelText(title)).toHaveValue(fresh.label);
  expect(screen.queryByText(ready.after.label)).toBeNull();
  expect(screen.queryByText(before.label)).toBeNull();
  expect(review).toHaveBeenCalledTimes(1);
});

it('shows both sides of the review and saves only the sealed edit on explicit confirmation', async () => {
  render(<OrderRuleEditForm {...props} />);
  await previewChanges();
  expect(Object.fromEntries(review.mock.calls[0]![0])).toEqual({
    csrf: props.csrf,
    binding: 'session',
    revision: 'version',
    submission: 'key',
    replay: 'stamp',
    label: ready.after.label,
    endMode: 'CLEAR',
  });
  expect(review.mock.calls[0]![1]).toBeNull();
  expect(screen.getByText('پیش از ویرایش')).toBeVisible();
  expect(screen.getByText('پس از ویرایش')).toBeVisible();
  expect(screen.getByText(before.label)).toBeVisible();
  expect(screen.getByText(ready.after.label)).toBeVisible();
  expect(screen.getByText('بدون تاریخ پایان')).toBeVisible();
  expect(screen.getByText(/اعتبار مالی ایجاد نمی‌کند/)).toBeVisible();
  expect(submit).not.toHaveBeenCalled();
  expect(sessionStorage.length).toBe(0);
  fireEvent.click(screen.getByText(save));
  expect(await screen.findByRole('status')).toHaveTextContent(
    'ذخیرهٔ ویرایش پیش‌نویس غیرفعال خرید تأیید شد.',
  );
  expect(submit).toHaveBeenCalledTimes(1);
  expect(Object.fromEntries(submit.mock.calls[0]![0])).toEqual({
    csrf: 'csrf',
    binding: 'session',
  });
  expect(submit.mock.calls[0]![1]).toBe(ready.token);
  expect(sessionStorage.length).toBe(0);
});

it('passes the canonical Tehran value for review and allows correction or cancellation before saving', async () => {
  render(<OrderRuleEditForm {...props} />);
  await edit();
  fireEvent.change(screen.getByLabelText(endMode), { target: { value: 'SET' } });
  fireEvent.change(screen.getByLabelText(/پایان اعتبار تازه به وقت تهران/), {
    target: { value: '۱۴۰۵/۰۱/۱۵ ۱۳:۳۰' },
  });
  fireEvent.change(screen.getByLabelText(title), { target: { value: ready.after.label } });
  fireEvent.click(screen.getByText(preview));
  fireEvent.click(await screen.findByText('بازگشت به ویرایش'));
  expect(review.mock.calls[0]![0].get('validTo')).toBe('2026-04-04T13:30');
  expect(screen.getByLabelText(title)).toHaveValue(ready.after.label);
  fireEvent.click(screen.getByText('انصراف'));
  await edit();
  expect(screen.getByLabelText(title)).toHaveValue(before.label);
  expect(screen.getByLabelText(endMode)).toHaveValue('KEEP');
  expect(submit).not.toHaveBeenCalled();
});

it('restores only the sealed pending review after transport loss and retries without using the new submission', async () => {
  const view = render(<OrderRuleEditForm {...props} />);
  await previewChanges();
  let tokenAtDispatch: string | null = null;
  submit.mockImplementationOnce(async () => {
    tokenAtDispatch = sessionStorage.getItem(storageKey);
    throw new Error('lost response');
  });
  fireEvent.click(screen.getByText(save));
  expect(await screen.findByText(retry)).toBeVisible();
  expect(tokenAtDispatch).toBe(ready.token);
  expect(screen.queryByRole('textbox')).toBeNull();
  expect(screen.queryByText('بازگشت به ویرایش')).toBeNull();
  expect(sessionStorage.length).toBe(1);
  expect(sessionStorage.getItem(storageKey)).toBe(ready.token);
  view.unmount();
  render(
    <OrderRuleEditForm
      {...props}
      draft={{ ...props.draft, ...ready.after, submission: { id: 'new-key', replay: 'new-stamp' } }}
    />,
  );
  expect(await screen.findByText(retry)).toBeVisible();
  expect(review).toHaveBeenLastCalledWith(expect.any(FormData), ready.token);
  expect(Object.fromEntries(review.mock.calls[1]![0])).toEqual({
    csrf: 'csrf',
    binding: 'session',
  });
  expect(submit).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByText(retry));
  expect(await screen.findByRole('status')).toHaveTextContent('تأیید شد');
  expect(submit).toHaveBeenCalledTimes(2);
  for (const [form, token] of submit.mock.calls) {
    expect(Object.fromEntries(form)).toEqual({ csrf: 'csrf', binding: 'session' });
    expect(token).toBe(ready.token);
  }
  expect(sessionStorage.length).toBe(0);
});

it.each(['REFUSED', 'STALE'] as const)(
  'keeps the first attempt uncertain after a %s retry',
  async (kind) => {
    render(<OrderRuleEditForm {...props} />);
    await previewChanges();
    submit.mockResolvedValueOnce({ kind: 'UNCONFIRMED' }).mockResolvedValueOnce({ kind });
    fireEvent.click(screen.getByText(save));
    fireEvent.click(await screen.findByText(retry));
    await screen.findByText('دریافت فهرست تازه');
    expect(screen.getByRole('alert')).toHaveTextContent('نتیجهٔ ویرایش مشخص نیست');
    expect(screen.queryByRole('status')).toBeNull();
    expect(mockRefresh).not.toHaveBeenCalled();
    expect(screen.queryByText(retain)).toBeNull();
    expect(submit.mock.calls.map(([, token]) => token)).toEqual([ready.token, ready.token]);
    expect(sessionStorage.getItem(storageKey)).toBe(ready.token);
  },
);

it('keeps a stale restored request sealed and never offers to retain or resubmit its values', async () => {
  sessionStorage.setItem(storageKey, ready.token);
  review.mockResolvedValueOnce({ kind: 'STALE' });
  render(<OrderRuleEditForm {...props} draft={fresh} />);
  expect(await screen.findByRole('alert')).toHaveTextContent('نتیجهٔ ویرایش مشخص نیست');
  expect(review).toHaveBeenCalledWith(expect.any(FormData), ready.token);
  expect(mockRefresh).not.toHaveBeenCalled();
  expect(screen.queryByText(retain)).toBeNull();
  expect(screen.queryByText(start)).toBeNull();
  expect(submit).not.toHaveBeenCalled();
  expect(sessionStorage.getItem(storageKey)).toBe(ready.token);
});

it('blocks comparison when another request becomes uncertain during review', async () => {
  render(<OrderRuleEditForm {...props} />);
  await edit();
  review.mockImplementationOnce(async () => {
    sessionStorage.setItem(storageKey, ready.token);
    return { kind: 'STALE' };
  });
  fireEvent.click(screen.getByText(preview));
  expect(await screen.findByRole('alert')).toHaveTextContent('نتیجهٔ ویرایش مشخص نیست');
  expect(mockRefresh).not.toHaveBeenCalled();
  expect(submit).not.toHaveBeenCalled();
  expect(sessionStorage.getItem(storageKey)).toBe(ready.token);
});

it('stops before retaining changes if a pending request appears during comparison', async () => {
  const { rerender } = render(<OrderRuleEditForm {...props} />);
  await edit();
  fireEvent.change(screen.getByLabelText(title), { target: { value: ready.after.label } });
  await staleReview();
  rerender(<OrderRuleEditForm {...props} draft={fresh} />);
  fireEvent.click(screen.getByLabelText(keepLabel));
  sessionStorage.setItem(storageKey, ready.token);
  fireEvent.click(screen.getByText(retain));
  expect(screen.getByRole('alert')).toHaveTextContent('نتیجهٔ ویرایش مشخص نیست');
  expect(screen.queryByRole('button', { name: preview })).toBeNull();
  expect(screen.queryByText(save)).toBeNull();
  expect(sessionStorage.getItem(storageKey)).toBe(ready.token);
  expect(review).toHaveBeenCalledTimes(1);
  expect(submit).not.toHaveBeenCalled();
});

it('closes expired recovery without silently starting another edit', async () => {
  sessionStorage.setItem(storageKey, ready.token);
  review.mockResolvedValueOnce({ kind: 'EXPIRED' });
  render(<OrderRuleEditForm {...props} />);
  expect(await screen.findByRole('alert')).toHaveTextContent(
    'مهلت ارسال این ویرایش پایان یافته است',
  );
  expect(screen.queryByText(start)).toBeNull();
  expect(screen.queryByText(retry)).toBeNull();
  expect(submit).not.toHaveBeenCalled();
  expect(sessionStorage.length).toBe(0);
});

it('stops before dispatch when the tab cannot retain the sealed retry', async () => {
  render(<OrderRuleEditForm {...props} />);
  await previewChanges();
  jest.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new Error('blocked');
  });
  fireEvent.click(screen.getByText(save));
  expect(await screen.findByRole('alert')).toHaveTextContent('نگهداری یا بازیابی درخواست');
  expect(submit).not.toHaveBeenCalled();
});

it('does not replace a different pending edit that appeared after review', async () => {
  render(<OrderRuleEditForm {...props} />);
  await previewChanges();
  sessionStorage.setItem(storageKey, 'another-sealed-review');
  fireEvent.click(screen.getByText(save));
  expect(await screen.findByRole('alert')).toHaveTextContent('نتیجهٔ ویرایش مشخص نیست');
  expect(sessionStorage.getItem(storageKey)).toBe('another-sealed-review');
  expect(submit).not.toHaveBeenCalled();
});

it('requires a new review after a proven refusal and makes no success claim', async () => {
  render(<OrderRuleEditForm {...props} />);
  await previewChanges();
  submit.mockResolvedValueOnce({ kind: 'REFUSED' });
  fireEvent.click(screen.getByText(save));
  expect(await screen.findByRole('alert')).toHaveTextContent('مجوز ویرایش این پیش‌نویس تأیید نشد');
  expect(screen.queryByRole('status')).toBeNull();
  expect(screen.queryByText(retry)).toBeNull();
  expect(sessionStorage.length).toBe(0);
});

it('offers only a label edit after the end and keeps invalid input editable', async () => {
  review.mockResolvedValueOnce({ kind: 'INVALID' });
  render(<OrderRuleEditForm {...props} ended />);
  await edit();
  expect(screen.queryByRole('combobox')).toBeNull();
  fireEvent.click(screen.getByText(preview));
  expect(await screen.findByRole('alert')).toHaveTextContent(
    'عنوان یا پایان اعتبار باید تغییر کند',
  );
  expect(screen.getByLabelText(title)).toBeEnabled();
  expect(review.mock.calls[0]![0].get('endMode')).toBe('KEEP');
  expect(submit).not.toHaveBeenCalled();
});
