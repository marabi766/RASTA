import { fireEvent, render, screen, within } from '@testing-library/react';
import { BASELINE_FIELD, CSRF_FIELD } from '@/lib/form-fields';
import { QuotationForm } from './QuotationForm';
import { checkQuotationReceipt, submitQuotation } from './quotation-actions';

jest.mock('./quotation-actions', () => ({
  submitQuotation: jest.fn(),
  checkQuotationReceipt: jest.fn(),
}));
const submit = jest.mocked(submitQuotation);
const check = jest.mocked(checkQuotationReceipt);
const fields = { csrfToken: 'csrf', baseline: 'initial-token', totalQuantity: 3 };
const receipt = {
  quotationId: 'QOT-1',
  rfqId: 'RFQ-1',
  revision: 1,
  status: 'SUBMITTED' as const,
  receivedAt: '2026-12-16T08:00:00.000Z',
  withdrawnAt: null,
  receipt: 'a'.repeat(64),
  contentCommitment: 'b'.repeat(64),
};

function show(): void {
  render(<QuotationForm criteria={[{ code: 'QUALITY', label: 'کیفیت' }]} fields={fields} />);
}
afterEach(() => {
  jest.restoreAllMocks();
  submit.mockReset();
  check.mockReset();
});

function reviewDraft(): ReturnType<typeof within> {
  fireEvent.click(screen.getByRole('button', { name: 'بازبینی پیشنهاد' }));
  return within(screen.getByRole('region', { name: 'بازبینی نهایی پیشنهاد' }));
}

it.each(['NEW', 'REVISE'])(
  'edits %s locally and confirms only the final reviewed snapshot once',
  async (operation) => {
    submit.mockResolvedValueOnce({ kind: 'REJECTED' });
    render(
      <QuotationForm
        fields={fields}
        criteria={[
          { code: 'QUALITY', label: 'کیفیت' },
          { code: 'DELIVERY', label: 'تحویل' },
        ]}
      />,
    );
    if (operation === 'REVISE') {
      fireEvent.change(screen.getByRole('combobox'), { target: { value: operation } });
      fireEvent.change(screen.getByLabelText(/شماره نسخه/), { target: { value: '1' } });
    }
    const price = screen.getByLabelText<HTMLInputElement>(/قیمت واحد/);
    const quality = screen.getByLabelText<HTMLTextAreaElement>(/کیفیت/);
    const note = screen.getByLabelText(/یادداشت اختیاری/);
    fireEvent.change(quality, { target: { value: 'اولیه' } });
    fireEvent.change(screen.getByLabelText(/تحویل/), { target: { value: 'سه روز' } });
    fireEvent.change(price, { target: { value: '۱۲' } });
    const first = reviewDraft();
    expect(first.getByText('۳۶ ریال')).toBeVisible();
    expect(first.getByText('بدون یادداشت')).toBeVisible();
    fireEvent.click(first.getByRole('button', { name: 'ویرایش پیشنهاد' }));
    expect(price).toHaveValue('۱۲');
    expect(quality).toHaveValue('اولیه');
    fireEvent.change(quality, { target: { value: 'synthetic' } });
    fireEvent.change(note, { target: { value: '  یادداشت آزمایشی  ' } });
    fireEvent.change(price, { target: { value: '3002399751580331' } });
    const preview = screen.getByRole('status');
    expect(preview).toHaveTextContent('مبلغ کل پیشنهاد برای ۳ واحد');
    expect(preview).toHaveTextContent('۹٬۰۰۷٬۱۹۹٬۲۵۴٬۷۴۰٬۹۹۳ ریال');
    const review = reviewDraft();
    expect(
      review.getByText(operation === 'NEW' ? /نسخه پیشنهادی ۱/ : /نسخه پیشنهادی ۲.*نسخه ۱/),
    ).toBeVisible();
    expect(review.getByText('۳٬۰۰۲٬۳۹۹٬۷۵۱٬۵۸۰٬۳۳۱ ریال')).toBeVisible();
    expect(review.getByText('۹٬۰۰۷٬۱۹۹٬۲۵۴٬۷۴۰٬۹۹۳ ریال')).toBeVisible();
    expect(review.getByText('کیفیت').closest('dt')?.nextElementSibling).toHaveTextContent(
      'synthetic',
    );
    expect(review.getByText('تحویل').closest('dt')?.nextElementSibling).toHaveTextContent('سه روز');
    expect(review.getByText('یادداشت آزمایشی')).toBeVisible();
    expect(price).toBeDisabled();
    price.value = '999';
    quality.value = 'unreviewed';
    fireEvent.submit(price.closest('form')!);
    expect(submit).not.toHaveBeenCalled();
    const confirm = review.getByRole('button', { name: /^تأیید و/ });
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    await screen.findByText(/درخواست پذیرفته نشد/);
    expect(submit).toHaveBeenCalledTimes(1);
    expect(submit.mock.calls[0][0]).toBeNull();
    expect(Object.fromEntries(submit.mock.calls[0][1])).toEqual({
      [CSRF_FIELD]: fields.csrfToken,
      [BASELINE_FIELD]: fields.baseline,
      operation,
      ...(operation === 'REVISE' ? { expectedRevision: '1' } : {}),
      unitPriceMinor: '3002399751580331',
      'answer.QUALITY': 'synthetic',
      'answer.DELIVERY': 'سه روز',
      note: '  یادداشت آزمایشی  ',
    });
  },
);

it('refreshes a stale preview before allowing submission', () => {
  show();
  const price = screen.getByLabelText<HTMLInputElement>(/قیمت واحد/);
  fireEvent.change(price, { target: { value: '۱۲' } });
  expect(screen.getByText('۳۶ ریال')).toBeInTheDocument();
  price.value = '۱۳';
  fireEvent.submit(price.closest('form')!);
  expect(submit).not.toHaveBeenCalled();
  expect(screen.getByText('۳۹ ریال')).toBeInTheDocument();
});

it('blocks overflow on click and direct submit, and drops the preview on withdrawal', () => {
  show();
  const price = screen.getByLabelText(/قیمت واحد/);
  const form = price.closest('form')!;
  fireEvent.change(screen.getByLabelText(/کیفیت/), { target: { value: 'synthetic' } });
  fireEvent.change(price, { target: { value: '3074457345618258602' } });
  expect(screen.getByText('۹٬۲۲۳٬۳۷۲٬۰۳۶٬۸۵۴٬۷۷۵٬۸۰۶ ریال')).toBeInTheDocument();
  const button = screen.getByRole('button');
  expect(button).toBeEnabled();
  fireEvent.change(price, { target: { value: '3074457345618258603' } });
  expect(screen.getByRole('alert')).toHaveTextContent('از سقف مجاز بیشتر است');
  expect(screen.queryByText(/مبلغ کل پیشنهاد برای/)).toBeNull();
  expect(button).toBeDisabled();
  fireEvent.click(button);
  fireEvent.submit(form);
  expect(submit).not.toHaveBeenCalled();
  fireEvent.change(price, { target: { value: '١٢' } });
  expect(screen.getByText('۳۶ ریال')).toBeInTheDocument();
  expect(button).toBeEnabled();
  fireEvent.change(screen.getByRole('combobox'), { target: { value: 'WITHDRAW' } });
  expect(screen.queryByText('۳۶ ریال')).toBeNull();
  expect(screen.queryByLabelText(/قیمت واحد/)).toBeNull();
  fireEvent.change(screen.getByRole('combobox'), { target: { value: 'REVISE' } });
  expect(screen.getByLabelText(/قیمت واحد/)).toHaveValue('');
  expect(screen.queryByText('۳۶ ریال')).toBeNull();
  expect(screen.getByRole('button')).toBeDisabled();
});

it('holds the original request in memory after transport loss, then clears the draft and withdraws by receipt', async () => {
  submit
    .mockRejectedValueOnce(new Error('sealed-sentinel'))
    .mockResolvedValueOnce({
      kind: 'CONFIRMED',
      receipt,
      next: { ...fields, baseline: 'next-token' },
    })
    .mockResolvedValueOnce({
      kind: 'CONFIRMED',
      receipt: { ...receipt, status: 'WITHDRAWN', withdrawnAt: receipt.receivedAt },
      next: null,
    });
  show();
  const price = screen.getByLabelText(/قیمت واحد/);
  const form = price.closest('form')!;
  expect(form.method).toBe('post');
  expect(form.getAttribute('autocomplete')).toBe('off');
  fireEvent.change(price, { target: { value: '۱۳۷' } });
  expect(screen.getByText('۴۱۱ ریال')).toBeInTheDocument();
  fireEvent.change(screen.getByLabelText(/کیفیت/), { target: { value: 'sealed-sentinel' } });
  fireEvent.submit(form);
  expect(submit).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'تأیید و ارسال پیشنهاد محرمانه' }));
  fireEvent.submit(form);
  const retry = await screen.findByRole('button', { name: 'تکرار همان درخواست' });
  expect(submit).toHaveBeenCalledTimes(1);
  const inspect = screen.getByRole('button', { name: 'بررسی آخرین رسید بدون ارسال دوباره' });
  expect(inspect).toHaveAttribute('type', 'button');
  check
    .mockResolvedValueOnce({ kind: 'ABSENT' })
    .mockRejectedValueOnce(new Error('sealed-sentinel'));
  fireEvent.click(inspect);
  await screen.findByText(/هنوز رسیدی دیده نشد/);
  fireEvent.click(inspect);
  await screen.findByText(/بررسی رسید ممکن نشد/);
  expect(screen.queryByText(/هنوز رسیدی دیده نشد/)).toBeNull();
  expect(submit).toHaveBeenCalledTimes(1);
  expect(retry).toBeEnabled();
  expect(document.body.innerHTML).not.toContain('sealed-sentinel');
  expect(screen.queryByText('۴۱۱ ریال')).toBeNull();
  expect(screen.queryByLabelText(/قیمت واحد/)).toBeNull();
  fireEvent.click(retry);
  await screen.findByText(receipt.receipt);
  expect(submit.mock.calls[1][1]).toBe(submit.mock.calls[0][1]);
  expect(submit.mock.calls[1][1].get('unitPriceMinor')).toBe('۱۳۷');
  expect(submit.mock.calls[1][1].get('answer.QUALITY')).toBe('sealed-sentinel');
  expect(screen.queryByDisplayValue('sealed-sentinel')).toBeNull();
  expect(screen.queryByDisplayValue('۱۳۷')).toBeNull();
  expect(screen.queryByText('۴۱۱ ریال')).toBeNull();
  expect(screen.getByLabelText(/شماره نسخه/).getAttribute('readonly')).not.toBeNull();
  fireEvent.change(screen.getByRole('combobox'), { target: { value: 'WITHDRAW' } });
  fireEvent.click(screen.getByRole('button', { name: 'انصراف قطعی' }));
  expect(submit).toHaveBeenCalledTimes(2);
  fireEvent.click(screen.getByRole('checkbox', { name: /پس از انصراف/ }));
  fireEvent.click(screen.getByRole('button', { name: 'انصراف قطعی' }));
  await screen.findByText('انصراف قطعی ثبت شد.');
  const post = submit.mock.calls[2][1];
  expect(post.get(BASELINE_FIELD)).toBe('next-token');
  expect(post.get('expectedRevision')).toBe('1');
  expect(post.get('confirm')).toBe('yes');
  expect(post.has('unitPriceMinor')).toBe(false);
  expect(post.has('answer.QUALITY')).toBe(false);
  expect(screen.queryByRole('button')).toBeNull();
});

function confirmPrivateDraft(name: string): void {
  fireEvent.change(screen.getByLabelText(/قیمت واحد/), { target: { value: '۳۲' } });
  fireEvent.change(screen.getByLabelText(/کیفیت/), { target: { value: 'synthetic' } });
  fireEvent.change(screen.getByLabelText(/یادداشت اختیاری/), {
    target: { value: 'synthetic-note' },
  });
  fireEvent.click(reviewDraft().getByRole('button', { name }));
}

function sendPrivateDraft(): void {
  show();
  confirmPrivateDraft('تأیید و ارسال پیشنهاد محرمانه');
}

function expectPrivateDraftHidden(): void {
  expect(document.body.innerHTML).not.toContain('synthetic');
  expect(document.body.innerHTML).not.toContain('۳۲');
  expect(document.body.innerHTML).not.toContain('۹۶ ریال');
  expect(screen.queryByLabelText(/قیمت واحد/)).toBeNull();
}

it.each([
  ['NO_SESSION', /نشست شما پایان یافته/],
  ['NO_ORGANIZATION', /همان سازمان تأمین‌کننده/],
  ['SESSION_UNAVAILABLE', /بررسی نشست شما موقتاً/],
  ['STALE_FORM', /اعتبار فرم پایان یافته/],
] as const)('protects the sealed draft on first refusal %s', async (reason, message) => {
  submit.mockResolvedValueOnce({ kind: 'REFUSED', reason });
  sendPrivateDraft();
  expect(await screen.findByText(message)).toBeVisible();
  expectPrivateDraftHidden();
  expect(screen.queryByRole('button')).toBeNull();
  expect(check).not.toHaveBeenCalled();
  expect(submit).toHaveBeenCalledTimes(1);
});

it('reads the latest receipt on demand after a stale amendment without replaying it', async () => {
  const next = { ...fields, csrfToken: 'next-csrf', baseline: 'next-token' };
  const latest = {
    ...receipt,
    revision: 2,
    receipt: 'c'.repeat(64),
    contentCommitment: 'd'.repeat(64),
  };
  submit
    .mockResolvedValueOnce({ kind: 'CONFIRMED', receipt, next })
    .mockResolvedValueOnce({ kind: 'REFUSED', reason: 'STALE_RECEIPT' });
  check.mockResolvedValueOnce({ kind: 'UPDATED', receipt: latest });
  sendPrivateDraft();
  await screen.findByText(receipt.receipt);
  confirmPrivateDraft('تأیید و ثبت نسخه جدید');
  await screen.findByText(/نسخه یا وضعیت پیشنهاد تغییر کرده است/);
  expect(screen.queryByText(receipt.receipt)).toBeNull();
  expectPrivateDraftHidden();
  expect(check).not.toHaveBeenCalled();
  const inspect = screen.getByRole('button', { name: 'بررسی آخرین رسید بدون ارسال دوباره' });
  expect(inspect).toHaveAttribute('type', 'button');
  expect(inspect.closest('form')).toBeNull();
  fireEvent.click(inspect);
  expect(inspect).toBeDisabled();
  fireEvent.click(inspect);
  expect(await screen.findByText(latest.receipt)).toBeVisible();
  expect(screen.getByText(latest.contentCommitment)).toBeVisible();
  expect(screen.getByText(/این رسید نتیجه درخواست شما را تأیید نمی‌کند/)).toBeVisible();
  expect(screen.queryByText(/آخرین رسید تأییدشده/)).toBeNull();
  expect(screen.getAllByRole('button')).toEqual([inspect]);
  expect(check.mock.calls).toEqual([[{ csrfToken: next.csrfToken, baseline: next.baseline }]]);
  expect(submit).toHaveBeenCalledTimes(2);
  expectPrivateDraftHidden();
});

it('allows only receipt checks after closing, including unavailable and absent results', async () => {
  submit.mockResolvedValueOnce({ kind: 'REFUSED', reason: 'WINDOW_CLOSED' });
  check
    .mockResolvedValueOnce({ kind: 'UNAVAILABLE' })
    .mockRejectedValueOnce(new Error('synthetic transport detail'))
    .mockResolvedValueOnce({ kind: 'ABSENT' });
  sendPrivateDraft();
  await screen.findByText(/مهلت ارسال این درخواست پایان یافته/);
  expect(check).not.toHaveBeenCalled();
  const inspect = screen.getByRole('button', { name: 'بررسی آخرین رسید بدون ارسال دوباره' });
  for (const attempt of [1, 2]) {
    fireEvent.click(inspect);
    expect(await screen.findByText(/بررسی رسید ممکن نشد/)).toBeVisible();
    expect(check).toHaveBeenCalledTimes(attempt);
    expect(screen.queryByText(/پیش‌نویس|هنوز رسیدی دیده نشد/)).toBeNull();
    expect(inspect).toBeEnabled();
    expectPrivateDraftHidden();
  }
  fireEvent.click(inspect);
  expect(await screen.findByText(/هنوز رسیدی دیده نشد/)).toBeVisible();
  expect(screen.queryByText(/بررسی رسید ممکن نشد|نتیجه ارسال همچنان نامشخص/)).toBeNull();
  expect(screen.getAllByRole('button')).toEqual([inspect]);
  expect(submit).toHaveBeenCalledTimes(1);
  expectPrivateDraftHidden();
});

it('removes the previous check and stops reading when supplier access is revoked', async () => {
  submit.mockResolvedValueOnce({ kind: 'REFUSED', reason: 'STALE_RECEIPT' });
  check
    .mockResolvedValueOnce({ kind: 'UPDATED', receipt })
    .mockResolvedValueOnce({ kind: 'REFUSED', reason: 'STALE_FORM' });
  sendPrivateDraft();
  const inspect = await screen.findByRole('button', { name: 'بررسی آخرین رسید بدون ارسال دوباره' });
  fireEvent.click(inspect);
  await screen.findByText(receipt.receipt);
  fireEvent.click(inspect);
  expect(screen.queryByText(receipt.receipt)).toBeNull();
  expect(await screen.findByText(/دسترسی شما تغییر کرده/)).toBeVisible();
  expect(screen.queryByText(receipt.quotationId)).toBeNull();
  expect(screen.queryByText(receipt.contentCommitment)).toBeNull();
  expect(screen.queryByRole('button')).toBeNull();
  expect(check).toHaveBeenCalledTimes(2);
  expect(submit).toHaveBeenCalledTimes(1);
  expectPrivateDraftHidden();
});

it('does not revive a stale amendment after checking an uncertain receipt', async () => {
  const held = { kind: 'UNCONFIRMED', correlationId: 'COR-TEST', seal: 'f'.repeat(64) } as const;
  submit.mockResolvedValueOnce(held).mockResolvedValueOnce({ ...held, refusal: 'STALE_RECEIPT' });
  const latest = { ...receipt, revision: 2, receipt: 'c'.repeat(64) };
  check.mockResolvedValueOnce({ kind: 'UPDATED', receipt: latest });
  render(
    <QuotationForm
      fields={fields}
      initialReceipt={receipt}
      criteria={[{ code: 'QUALITY', label: 'کیفیت' }]}
    />,
  );
  confirmPrivateDraft('تأیید و ثبت نسخه جدید');
  const retry = await screen.findByRole('button', { name: 'تکرار همان درخواست' });
  fireEvent.click(retry);
  await screen.findByText(/نسخه یا وضعیت پیشنهاد تغییر کرده است/);
  expect(retry).toBeDisabled();
  fireEvent.click(screen.getByRole('button', { name: 'بررسی آخرین رسید بدون ارسال دوباره' }));
  await screen.findByText(latest.receipt);
  expect(screen.getByText(/نتیجه ارسال مشخص نیست/)).toBeVisible();
  expectPrivateDraftHidden();
  expect(retry).toBeDisabled();
  fireEvent.submit(retry.closest('form')!);
  expect(submit).toHaveBeenCalledTimes(2);
});

it('keeps the original seal across denied checks and never retries after closing', async () => {
  const held = { kind: 'UNCONFIRMED', correlationId: 'COR-TEST', seal: 'f'.repeat(64) } as const;
  submit
    .mockResolvedValueOnce(held)
    .mockResolvedValueOnce({ ...held, refusal: 'NO_SESSION' })
    .mockResolvedValueOnce({ ...held, refusal: 'WINDOW_CLOSED' });
  check
    .mockResolvedValueOnce({ ...held, check: { kind: 'REFUSED', reason: 'STALE_FORM' } })
    .mockResolvedValueOnce({ kind: 'UNAVAILABLE' })
    .mockResolvedValueOnce({ kind: 'ABSENT' })
    .mockResolvedValueOnce({ kind: 'UPDATED', receipt });
  sendPrivateDraft();
  const retry = await screen.findByRole('button', { name: 'تکرار همان درخواست' });
  const inspect = screen.getByRole('button', { name: 'بررسی آخرین رسید بدون ارسال دوباره' });
  fireEvent.click(retry);
  expect(await screen.findByText(/نشست شما پایان یافته/)).toBeVisible();
  expect(retry).toBeDisabled();
  fireEvent.click(inspect);
  expect(await screen.findByText(/اعتبار فرم پایان یافته/)).toBeVisible();
  expectPrivateDraftHidden();
  fireEvent.click(inspect);
  await screen.findByText(/بررسی رسید ممکن نشد/);
  expect(retry).toBeDisabled();
  fireEvent.click(inspect);
  await screen.findByText(/هنوز رسیدی دیده نشد/);
  expect(submit).toHaveBeenCalledTimes(2);
  expect(retry).toBeEnabled();
  fireEvent.click(retry);
  await screen.findByText(/مهلت ارسال این درخواست پایان یافته/);
  expect(submit.mock.calls[2][0]).toEqual(held);
  expect(submit.mock.calls[2][1]).toBe(submit.mock.calls[0][1]);
  fireEvent.click(inspect);
  await screen.findByText(receipt.receipt);
  expect(screen.getByText(/نتیجه ارسال مشخص نیست/)).toBeVisible();
  expect(retry).toBeDisabled();
  fireEvent.submit(retry.closest('form')!);
  expect(submit).toHaveBeenCalledTimes(3);
  expectPrivateDraftHidden();
});

it('keeps a lost send unresolved on refusal and blocks changed terms even without a server response', async () => {
  submit
    .mockRejectedValueOnce(new Error('lost'))
    .mockResolvedValueOnce({ kind: 'REFUSED', reason: 'NO_SESSION' });
  sendPrivateDraft();
  const retry = await screen.findByRole('button', { name: 'تکرار همان درخواست' });
  fireEvent.click(retry);
  expect(await screen.findByText(/نشست شما پایان یافته/)).toBeVisible();
  expectPrivateDraftHidden();
  expect(retry).toBeDisabled();
  check.mockResolvedValueOnce({ kind: 'ABSENT' });
  fireEvent.click(screen.getByRole('button', { name: 'بررسی آخرین رسید بدون ارسال دوباره' }));
  await screen.findByText(/هنوز رسیدی دیده نشد/);
  expect(retry).toBeEnabled();
  expect(submit).toHaveBeenCalledTimes(2);
  const post = submit.mock.calls[0][1];
  expect(submit.mock.calls[1][1]).toBe(post);
  post.set('unitPriceMinor', '۹۹');
  post.set(BASELINE_FIELD, 'different-token');
  fireEvent.click(retry);
  expect(await screen.findByText(/ارسال دوباره متوقف شد/)).toBeVisible();
  expect(retry).toBeDisabled();
  check.mockResolvedValueOnce({ kind: 'ABSENT' });
  fireEvent.click(screen.getByRole('button', { name: 'بررسی آخرین رسید بدون ارسال دوباره' }));
  await screen.findByText(/هنوز رسیدی دیده نشد/);
  expect(check).toHaveBeenCalledWith(
    { kind: 'UNCONFIRMED', correlationId: '-' },
    { csrfToken: fields.csrfToken, baseline: fields.baseline },
  );
  expect(submit).toHaveBeenCalledTimes(2);
  expect(screen.queryByText(/آخرین رسید تأییدشده/)).toBeNull();
});

it('keeps an uncertain revision and its signed submission key together only in memory', async () => {
  const store = jest.spyOn(Storage.prototype, 'setItem');
  const uncertain = {
    kind: 'UNCONFIRMED',
    correlationId: 'COR-TEST',
    seal: 'f'.repeat(64),
  } as const;
  submit.mockResolvedValueOnce(uncertain).mockResolvedValueOnce({
    kind: 'CONFIRMED',
    receipt: { ...receipt, revision: 2, receipt: 'c'.repeat(64) },
    next: { ...fields, baseline: 'next-token' },
  });
  render(
    <QuotationForm
      fields={fields}
      initialReceipt={receipt}
      criteria={[{ code: 'QUALITY', label: 'کیفیت' }]}
    />,
  );
  const answer = 'پاسخ آزمایشی\nسطر دوم';
  const note = '  test-e\u0301  ';
  fireEvent.change(screen.getByLabelText(/قیمت واحد/), { target: { value: '۴۵۶' } });
  fireEvent.change(screen.getByLabelText(/کیفیت/), { target: { value: answer } });
  fireEvent.change(screen.getByLabelText(/یادداشت اختیاری/), { target: { value: note } });
  const review = reviewDraft();
  expect(review.getByText('test-é')).toBeVisible();
  fireEvent.click(review.getByRole('button', { name: 'تأیید و ثبت نسخه جدید' }));
  const retry = await screen.findByRole('button', { name: 'تکرار همان درخواست' });
  const original = submit.mock.calls[0][1];
  const entries = Array.from(original.entries());
  expect(Object.fromEntries(entries)).toEqual({
    [BASELINE_FIELD]: fields.baseline,
    [CSRF_FIELD]: fields.csrfToken,
    operation: 'REVISE',
    expectedRevision: '1',
    unitPriceMinor: '۴۵۶',
    'answer.QUALITY': answer,
    note,
  });
  expect(document.body.innerHTML).not.toContain('پاسخ آزمایشی');
  expect(document.body.innerHTML).not.toContain('test-é');
  expect(screen.queryByRole('textbox')).toBeNull();
  expect(screen.queryByText('۱٬۳۶۸ ریال')).toBeNull();
  const inspect = screen.getByRole('button', { name: 'بررسی آخرین رسید بدون ارسال دوباره' });
  check
    .mockResolvedValueOnce({ ...uncertain, check: { kind: 'UNCHANGED', receipt } })
    .mockResolvedValueOnce({
      ...uncertain,
      check: { kind: 'UPDATED', receipt: { ...receipt, revision: 2, receipt: 'd'.repeat(64) } },
    });
  expect(screen.queryByText(receipt.receipt)).toBeNull();
  fireEvent.click(inspect);
  expect(inspect).toBeDisabled();
  expect(retry).toBeDisabled();
  fireEvent.submit(retry.closest('form')!);
  await screen.findByText(/رسید نسبت به پیش از ارسال/);
  expect(screen.getByText(receipt.receipt)).toBeVisible();
  fireEvent.click(inspect);
  await screen.findByText('d'.repeat(64));
  expect(screen.queryByText(receipt.receipt)).toBeNull();
  expect(screen.getByText(/نتیجه ارسال مشخص نیست/)).toBeVisible();
  expect(screen.getByText(/این رسید نتیجه درخواست شما را تأیید نمی‌کند/)).toBeVisible();
  expect(screen.queryByText(/آخرین رسید تأییدشده/)).toBeNull();
  const reference = { csrfToken: fields.csrfToken, baseline: fields.baseline };
  expect(check.mock.calls).toEqual([
    [uncertain, reference],
    [uncertain, reference],
  ]);
  expect(document.body.innerHTML).not.toContain(uncertain.seal);
  expect(submit).toHaveBeenCalledTimes(1);
  expect(document.body.innerHTML).not.toContain('پاسخ آزمایشی');
  expect(document.body.innerHTML).not.toContain('test-é');
  fireEvent.click(retry);
  await screen.findByText('c'.repeat(64));
  expect(submit).toHaveBeenCalledTimes(2);
  expect(submit.mock.calls[1][0]).toEqual(uncertain);
  expect(submit.mock.calls[1][1]).toBe(original);
  expect(Array.from(submit.mock.calls[1][1])).toEqual(entries);
  expect(store).not.toHaveBeenCalled();
  expect(localStorage).toHaveLength(0);
  expect(sessionStorage).toHaveLength(0);
});

it.each([
  ['۰۲', 'پاسخ'],
  ['۲', '   '],
  ['۲', 'متن\u202e'],
  ['۲', 'الف'.repeat(2000)],
])('refuses invalid revision or criterion text before review (case %#)', (revision, answer) => {
  show();
  fireEvent.change(screen.getByRole('combobox'), { target: { value: 'REVISE' } });
  fireEvent.change(screen.getByLabelText(/شماره نسخه/), { target: { value: revision } });
  fireEvent.change(screen.getByLabelText(/قیمت واحد/), { target: { value: '۱' } });
  fireEvent.change(screen.getByLabelText(/کیفیت/), { target: { value: answer } });
  fireEvent.click(screen.getByRole('button', { name: 'بازبینی پیشنهاد' }));
  expect(screen.getByRole('alert')).toHaveTextContent(/پاسخ به همه معیارها الزامی است/);
  expect(screen.queryByRole('button', { name: /^تأیید و/ })).toBeNull();
  expect(submit).not.toHaveBeenCalled();
});

it('takes the last receipt number on return and never displays an unconfirmed revision as accepted', async () => {
  submit.mockResolvedValueOnce({ kind: 'REJECTED' });
  show();
  fireEvent.change(screen.getByRole('combobox'), { target: { value: 'REVISE' } });
  fireEvent.change(screen.getByLabelText(/شماره نسخه/), { target: { value: '۲' } });
  fireEvent.change(screen.getByLabelText(/قیمت واحد/), { target: { value: '۴۵۶' } });
  fireEvent.change(screen.getByLabelText(/کیفیت/), { target: { value: 'synthetic' } });
  const review = reviewDraft();
  expect(review.getByText(/نسخه پیشنهادی ۳.*نسخه ۲/)).toBeVisible();
  fireEvent.click(review.getByRole('button', { name: 'تأیید و ثبت نسخه جدید' }));
  await screen.findByText(/درخواست پذیرفته نشد/);
  expect(submit.mock.calls[0][1].get('expectedRevision')).toBe('۲');
  expect(screen.queryByText(/آخرین رسید تأییدشده/)).toBeNull();
});
