/** @jest-environment jsdom */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { submitOrderRuleEditReview, submitOrderRuleEdit } from './actions';
import { OrderRuleEditForm } from './OrderRuleEditForm';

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

beforeEach(() => {
  sessionStorage.clear();
  review.mockReset().mockResolvedValue(ready);
  submit.mockReset().mockResolvedValue({ kind: 'SAVED' });
});
afterEach(() => jest.restoreAllMocks());

it('refreshes idle rows without replacing an open revision or its submission key', async () => {
  const { rerender } = render(<OrderRuleEditForm {...props} />);
  const refreshed = {
    ...props.draft,
    revision: 'refreshed',
    label: 'خرید تازه',
    submission: { id: 'key-2', replay: 'stamp-2' },
  };
  rerender(<OrderRuleEditForm {...props} draft={refreshed} />);
  expect(screen.getByText(refreshed.label)).toBeVisible();
  await edit();
  expect(screen.getByLabelText(title)).toHaveValue(refreshed.label);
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

it('keeps the first attempt uncertain after a denied retry', async () => {
  render(<OrderRuleEditForm {...props} />);
  await previewChanges();
  submit.mockResolvedValueOnce({ kind: 'UNCONFIRMED' }).mockResolvedValueOnce({ kind: 'REFUSED' });
  fireEvent.click(screen.getByText(save));
  fireEvent.click(await screen.findByText(retry));
  await screen.findByText('دریافت فهرست تازه');
  expect(screen.getByRole('alert')).toHaveTextContent('نتیجهٔ ویرایش مشخص نیست');
  expect(screen.queryByRole('status')).toBeNull();
  expect(sessionStorage.getItem(storageKey)).toBe(ready.token);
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
