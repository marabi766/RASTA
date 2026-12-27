/** @jest-environment jsdom */
import { AggregationActions } from './AggregationActions';
import { submitAggregationCancel, submitAggregationCancelStatus } from './cancel-actions';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { IssueForm } from './IssueForm';
import { checkRfqIssue, loadRfqSuppliers, submitRfqIssue } from './issue-actions';

jest.mock('./issue-actions', () => ({
  checkRfqIssue: jest.fn(),
  submitRfqIssue: jest.fn(),
  loadRfqSuppliers: jest.fn(),
}));

const aggregation = {
  id: 'AGG_01H00000000000000000000000',
  productId: 'PRD_01J00000000000000000000001',
  demandCount: 2,
  totalQuantity: 5000,
};
const tokens = { csrfToken: 'csrf', baseline: 'initial-token' };
const pickerFields = { ...tokens, canBrowseSuppliers: true };
const browseLabel = 'انتخاب از فهرست تأمین‌کنندگان';
const reviewLabel = 'بازبینی استعلام محرمانه';
const confirmLabel = 'تأیید و صدور استعلام محرمانه';
const editLabel = 'ویرایش استعلام';
const checkLabel = 'بررسی وضعیت استعلام';
const retryLabel = 'ارسال دوباره همین درخواست';

function changeWeight(index: number, value: string): void {
  fireEvent.change(screen.getAllByLabelText(/وزن به واحد پایه/)[index]!, { target: { value } });
}

it('recalculates the allocation on edits, additions and removals and blocks direct invalid submits', () => {
  const submit = jest.mocked(submitRfqIssue).mockClear();
  const lock = jest.fn();
  render(
    <IssueForm
      aggregation={aggregation}
      fields={tokens}
      maxCriteria={2}
      natures={['INQUIRY']}
      onLockChange={lock}
    />,
  );
  const issue = screen.getByRole<HTMLButtonElement>('button', { name: reviewLabel });
  const status = screen.getByRole('status');
  const form = issue.form;
  if (!form) throw new Error('Missing issue form');
  expect(status.textContent).toContain('مجموع وزن‌های معتبر ۰ واحد پایه');
  expect(status.textContent).toContain('۱۰٬۰۰۰ واحد پایه باقی مانده');
  expect(issue.disabled).toBe(true);
  changeWeight(0, '۶۰۰۰');
  expect(status.textContent).toContain('۴٬۰۰۰ واحد پایه باقی مانده');
  fireEvent.submit(form);
  fireEvent.click(screen.getByText('افزودن معیار'));
  changeWeight(1, '4001');
  expect(status.textContent).toContain('مجموع وزن‌های معتبر ۱۰٬۰۰۱ واحد پایه');
  expect(status.textContent).toContain('۱ واحد پایه بیش از حد مجاز');
  expect(issue.disabled).toBe(true);
  fireEvent.submit(form);
  changeWeight(1, '4000');
  expect(issue.disabled).toBe(false);
  expect(status.textContent).toContain('۰ واحد پایه باقی مانده');
  fireEvent.click(screen.getByText('حذف معیار ۱'));
  expect(screen.getByLabelText(/وزن به واحد پایه/).getAttribute('name')).toBe('weightBp.0');
  expect(status.textContent).toContain('مجموع وزن‌های معتبر ۴٬۰۰۰ واحد پایه');
  expect(status.textContent).toContain('۶٬۰۰۰ واحد پایه باقی مانده');
  expect(issue.disabled).toBe(true);
  fireEvent.submit(form);
  expect(submit).not.toHaveBeenCalled();
  expect(lock).not.toHaveBeenCalled();
});

it('requires every weight even when the valid rows already allocate the full total', () => {
  const submit = jest.mocked(submitRfqIssue).mockClear();
  render(
    <IssueForm aggregation={aggregation} fields={tokens} maxCriteria={2} natures={['INQUIRY']} />,
  );
  const issue = screen.getByRole<HTMLButtonElement>('button', { name: reviewLabel });
  const form = issue.form;
  if (!form) throw new Error('Missing issue form');
  changeWeight(0, '10000');
  expect(issue.disabled).toBe(false);
  fireEvent.click(screen.getByText('افزودن معیار'));
  expect(issue.disabled).toBe(true);
  fireEvent.submit(form);
  for (const value of ['۰', '-1', '1.5', '1e3', '۲۵x', '10001', '  ']) {
    changeWeight(1, value);
    expect(screen.getAllByLabelText(/وزن به واحد پایه/)[1]?.getAttribute('aria-invalid')).toBe(
      'true',
    );
    expect(issue.disabled).toBe(true);
    fireEvent.submit(form);
  }
  fireEvent.click(screen.getByText('حذف معیار ۲'));
  expect(issue.disabled).toBe(false);
  expect(submit).not.toHaveBeenCalled();
});

it('reviews both weighted criteria and requires fresh confirmation after validation fails', async () => {
  const href = '/procurement/discovery/RFQ-1';
  const submit = jest
    .mocked(submitRfqIssue)
    .mockClear()
    .mockResolvedValueOnce({ kind: 'INVALID', message: 'مهلت را تغییر دهید.' })
    .mockResolvedValueOnce({ kind: 'CONFIRMED', href });
  render(
    <IssueForm aggregation={aggregation} fields={tokens} maxCriteria={2} natures={['INQUIRY']} />,
  );
  fireEvent.change(screen.getByLabelText(/ماهیت خرید/), { target: { value: 'INQUIRY' } });
  fireEvent.change(screen.getByLabelText(/مهلت دریافت پیشنهادها/), {
    target: { value: '۱۴۰۵/۰۶/۲۸ ۲۳:۵۹' },
  });
  fireEvent.change(screen.getByLabelText(/شناسه سازمان‌های دعوت/), { target: { value: 'ORG-B' } });
  fireEvent.click(screen.getByText('افزودن معیار'));
  for (const [index, code] of ['QUALITY', 'DELIVERY'].entries()) {
    fireEvent.change(screen.getAllByLabelText(/کد معیار/)[index]!, { target: { value: code } });
    fireEvent.change(screen.getAllByLabelText(/عنوان معیار/)[index]!, {
      target: { value: index === 0 ? 'کیفیت' : 'تحویل' },
    });
    fireEvent.change(screen.getAllByLabelText(/روش امتیازدهی/)[index]!, {
      target: { value: 'PASS_FAIL' },
    });
    fireEvent.change(screen.getAllByLabelText(/حداکثر امتیاز/)[index]!, { target: { value: '۱' } });
  }
  changeWeight(0, ' ۷۵۰۰ ');
  changeWeight(1, '٢٥٠٠');
  const issue = screen.getByRole<HTMLButtonElement>('button', { name: reviewLabel });
  expect(issue.disabled).toBe(false);
  fireEvent.click(issue);
  const summary = within(screen.getByRole('region', { name: reviewLabel }));
  expect(summary.getByText('ORG-B')).toBeTruthy();
  for (const [title, code, weight] of [
    ['کیفیت', 'QUALITY', '۷٬۵۰۰'],
    ['تحویل', 'DELIVERY', '۲٬۵۰۰'],
  ] as const) {
    const row = summary.getByText(title).closest('li');
    expect(row?.textContent).toContain(code);
    expect(row?.textContent).toContain(`قبول یا رد، حداکثر امتیاز ۱، وزن ${weight} واحد پایه`);
  }
  expect(submit).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: confirmLabel }));
  await screen.findByText('مهلت را تغییر دهید.');
  expect(screen.queryByRole('button', { name: confirmLabel })).toBeNull();
  fireEvent.change(screen.getByLabelText(/مهلت دریافت پیشنهادها/), {
    target: { value: '۱۴۰۵/۰۶/۲۹ ۱۲:۳۰' },
  });
  fireEvent.click(screen.getByRole('button', { name: reviewLabel }));
  expect(screen.getByText('۱۴۰۵/۰۶/۲۹ ۱۲:۳۰')).toBeTruthy();
  expect(submit).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole('button', { name: confirmLabel }));
  await screen.findByText('صدور استعلام تأیید شد.');
  expect(submit).toHaveBeenCalledTimes(2);
  const [previous, post] = submit.mock.calls[1]!;
  expect(previous).toBeNull();
  expect(post.get('quotationClosingAt')).toBe('2026-09-20T12:30');
  expect(post.get('csrf')).toBe(tokens.csrfToken);
  expect(post.get('baseline')).toBe(tokens.baseline);
  expect(post.get('weightBp.0')).toBe(' ۷۵۰۰ ');
  expect(post.get('weightBp.1')).toBe('٢٥٠٠');
});

it('keeps manual entries editable without a directory grant', () => {
  render(
    <IssueForm aggregation={aggregation} fields={tokens} maxCriteria={50} natures={['INQUIRY']} />,
  );
  expect(screen.queryByText(browseLabel)).toBeNull();
  const field = screen.getByLabelText(/شناسه سازمان‌های دعوت/);
  fireEvent.change(field, { target: { value: 'ORG-B' } });
  expect(screen.getByDisplayValue('ORG-B')).toBe(field);
});

it('keeps the draft through empty pages and lookup failure', async () => {
  jest
    .mocked(loadRfqSuppliers)
    .mockResolvedValueOnce({ kind: 'OK', items: [], nextCursor: 'next' })
    .mockRejectedValueOnce(new Error('private-error'));
  render(
    <IssueForm
      aggregation={aggregation}
      fields={pickerFields}
      maxCriteria={50}
      natures={['INQUIRY']}
    />,
  );
  const field = screen.getByLabelText(/شناسه سازمان‌های دعوت/);
  fireEvent.change(field, { target: { value: 'ORG-B' } });
  fireEvent.click(screen.getByText(browseLabel));
  fireEvent.click(await screen.findByText('صفحه بعد'));
  await screen.findByText(/دریافت فهرست ممکن نشد/);
  expect(document.body.innerHTML).not.toContain('private-error');
  expect(screen.getByDisplayValue('ORG-B')).toBe(field);
});

it('shows only the linked RFQ after a lost reply without confirming or reposting', async () => {
  const submit = jest.mocked(submitRfqIssue).mockClear().mockResolvedValueOnce({
    kind: 'UNCONFIRMED',
    correlationId: 'COR-1',
  });
  const href = '/procurement/discovery/RFQ-1?side=BUYER&ctx=scope';
  const check = jest.mocked(checkRfqIssue).mockClear().mockResolvedValueOnce(href);
  render(
    <AggregationActions
      issue={{ aggregation, fields: tokens, maxCriteria: 2, natures: ['INQUIRY'] }}
      cancel={tokens}
    />,
  );
  fireEvent.change(screen.getByLabelText(/ماهیت خرید/), { target: { value: 'INQUIRY' } });
  fireEvent.change(screen.getByLabelText(/مهلت دریافت پیشنهادها/), {
    target: { value: '۱۴۰۵/۰۶/۲۸ ۲۳:۵۹' },
  });
  fireEvent.change(screen.getByLabelText(/شناسه سازمان‌های دعوت/), { target: { value: 'ORG-B' } });
  fireEvent.change(screen.getByLabelText(/کد معیار/), { target: { value: 'QUALITY' } });
  fireEvent.change(screen.getByLabelText(/عنوان معیار/), { target: { value: 'کیفیت' } });
  fireEvent.change(screen.getByLabelText(/روش امتیازدهی/), { target: { value: 'PASS_FAIL' } });
  fireEvent.change(screen.getByLabelText(/حداکثر امتیاز/), { target: { value: '۱' } });
  changeWeight(0, '۱۰۰۰۰');
  fireEvent.click(screen.getByText(reviewLabel));
  fireEvent.click(screen.getByText(confirmLabel));
  const button = await screen.findByText(checkLabel);
  fireEvent.click(button);
  fireEvent.click(button);
  expect((await screen.findByRole('link', { name: 'مشاهده استعلام' })).getAttribute('href')).toBe(
    href,
  );
  expect(check.mock.calls).toEqual([[tokens]]);
  expect(submit).toHaveBeenCalledTimes(1);
  expect(screen.queryByText('صدور استعلام تأیید شد.')).toBeNull();
  expect(screen.queryByText(retryLabel)).toBeNull();
  expect(screen.queryByLabelText(/دلیل لغو خرید تجمیعی/)).toBeNull();
  expect(document.body.innerHTML).not.toContain('ORG-B');
});

it('edits paged and manual invitations before confirming and retries only the exact signed post', async () => {
  const load = jest.mocked(loadRfqSuppliers).mockClear();
  const first = {
    kind: 'OK' as const,
    items: [{ organizationId: 'ORG-C', displayName: 'قطعه ساز' }],
    nextCursor: 'next',
  };
  load
    .mockResolvedValueOnce(first)
    .mockResolvedValueOnce({
      kind: 'OK',
      items: [{ organizationId: 'ORG-D', displayName: 'تجهیزات' }],
      nextCursor: null,
    })
    .mockResolvedValueOnce(first);
  const submit = jest.mocked(submitRfqIssue).mockClear();
  const href = '/procurement/discovery/RFQ-1';
  submit
    .mockRejectedValueOnce(new Error('sealed-sentinel'))
    .mockResolvedValueOnce({ kind: 'CONFIRMED', href });
  const lock = jest.fn();
  render(
    <IssueForm
      aggregation={aggregation}
      fields={pickerFields}
      maxCriteria={50}
      natures={['INQUIRY', 'RFP']}
      onLockChange={lock}
    />,
  );
  const field = screen.getByLabelText(/شناسه سازمان‌های دعوت/);
  const form = field.closest('form');
  if (!form) throw new Error('Missing issue form');
  fireEvent.change(field, { target: { value: 'ORG-B' } });
  fireEvent.click(screen.getByText(browseLabel));
  fireEvent.click(await screen.findByRole('checkbox', { name: /قطعه ساز/ }));
  fireEvent.click(screen.getByText('صفحه بعد'));
  fireEvent.click(await screen.findByRole('checkbox', { name: /تجهیزات/ }));
  fireEvent.click(screen.getByText('صفحه قبل'));
  const previous = await screen.findByRole('checkbox', { name: /قطعه ساز/, checked: true });
  expect(load.mock.calls).toEqual([null, 'next', null].map((cursor) => [{ ...tokens, cursor }]));
  fireEvent.click(previous);
  expect(screen.getByDisplayValue(/ORG-B\s+ORG-D/)).toBe(field);
  fireEvent.change(field, { target: { value: 'ORG-B\nORG-D\n ORG-C ' } });
  expect(screen.getByRole('checkbox', { checked: true })).toBe(previous);
  fireEvent.click(previous);
  fireEvent.click(previous);
  fireEvent.change(screen.getByLabelText(/ماهیت خرید/), { target: { value: 'INQUIRY' } });
  fireEvent.change(screen.getByLabelText(/مهلت دریافت پیشنهادها/), {
    target: { value: '۱۴۰۵/۰۶/۲۸ ۲۳:۵۹' },
  });
  fireEvent.click(screen.getByText('افزودن معیار'));
  fireEvent.change(screen.getAllByLabelText(/کد معیار/)[1]!, { target: { value: 'QUALITY' } });
  fireEvent.click(screen.getByText('حذف معیار ۱'));
  fireEvent.change(screen.getByLabelText(/عنوان معیار/), { target: { value: 'کیفیت' } });
  fireEvent.change(screen.getByLabelText(/روش امتیازدهی/), { target: { value: 'PASS_FAIL' } });
  fireEvent.change(screen.getByLabelText(/حداکثر امتیاز/), { target: { value: '۱' } });
  fireEvent.change(screen.getByLabelText(/وزن به واحد پایه/), { target: { value: '۱۰۰۰۰' } });
  expect(form.checkValidity()).toBe(true);
  fireEvent.submit(form);
  fireEvent.submit(form);
  const review = within(screen.getByRole('region', { name: reviewLabel }));
  expect(review.getByText(aggregation.id)).toBeTruthy();
  expect(review.getByText(aggregation.productId)).toBeTruthy();
  expect(review.getByText('شمار نیازهای زنده').nextElementSibling?.textContent).toBe('۲');
  expect(review.getByText('جمع مقدار نیازهای زنده').nextElementSibling?.textContent).toBe('۵٬۰۰۰');
  expect(review.getByText('استعلام')).toBeTruthy();
  expect(review.getByText('مهلت دریافت پیشنهادها به وقت تهران')).toBeTruthy();
  expect(review.getByText('۱۴۰۵/۰۶/۲۸ ۲۳:۵۹')).toBeTruthy();
  expect(review.getByText('ORG-B')).toBeTruthy();
  expect(review.getByText('ORG-C').closest('li')?.textContent).toContain('قطعه ساز');
  expect(review.getByText('ORG-D').closest('li')?.textContent).toContain('تجهیزات');
  expect(review.getByText('کیفیت').closest('li')?.textContent).toContain('۱۰٬۰۰۰ واحد پایه');
  expect(submit).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: editLabel }));
  expect(screen.queryByRole('button', { name: confirmLabel })).toBeNull();
  expect(screen.getByRole('checkbox', { checked: true })).toBe(previous);
  fireEvent.change(field, { target: { value: 'ORG-D\nORG-C\n ORG-D ' } });
  fireEvent.click(screen.getByRole('button', { name: reviewLabel }));
  expect(screen.getByText(/شناسهٔ غیرتکراری/)).toBeTruthy();
  fireEvent.change(field, { target: { value: 'ORG-D\nORG-C' } });
  fireEvent.change(screen.getByLabelText(/ماهیت خرید/), { target: { value: 'RFP' } });
  fireEvent.change(screen.getByLabelText(/عنوان معیار/), { target: { value: 'کیفیت ساخت' } });
  fireEvent.click(screen.getByRole('button', { name: reviewLabel }));
  const revised = within(screen.getByRole('region', { name: reviewLabel }));
  expect(revised.queryByText('ORG-B')).toBeNull();
  expect(revised.getByText('ORG-D')).toBeTruthy();
  expect(revised.getByText('ORG-C')).toBeTruthy();
  expect(revised.getByText('درخواست پیشنهاد')).toBeTruthy();
  expect(revised.getByText('کیفیت ساخت')).toBeTruthy();
  expect(submit).not.toHaveBeenCalled();
  expect(lock).not.toHaveBeenCalled();
  // Neither later DOM changes nor an implicit submission can replace the reviewed post.
  fireEvent.change(field, { target: { value: 'ORG-X' } });
  const confirm = screen.getByRole('button', { name: confirmLabel });
  fireEvent.click(confirm);
  fireEvent.click(confirm);
  const retry = await screen.findByRole<HTMLButtonElement>('button', { name: retryLabel });
  expect(submit).toHaveBeenCalledTimes(1);
  expect(lock).toHaveBeenLastCalledWith('locked');
  expect(screen.queryByRole('button', { name: editLabel })).toBeNull();
  expect(screen.queryByText('مشاهده استعلام')).toBeNull();
  expect(document.body.innerHTML).not.toContain('sealed-sentinel');
  expect(screen.queryByLabelText(/شناسه سازمان‌های دعوت/)).toBeNull();
  expect(screen.queryByLabelText(/وزن به واحد پایه/)).toBeNull();
  expect(screen.queryByText(/مجموع وزن‌های معتبر/)).toBeNull();
  const post = submit.mock.calls[0]![1];
  for (const name of Object.keys(aggregation)) expect(post.has(name)).toBe(false);
  const submitted = Array.from(post.entries());
  expect(submit.mock.calls[0]![0]).toBeNull();
  expect(post.get('csrf')).toBe(tokens.csrfToken);
  expect(post.get('baseline')).toBe(tokens.baseline);
  expect(post.get('procurementNature')).toBe('RFP');
  expect(post.get('quotationClosingAt')).toBe('2026-09-19T23:59');
  expect(post.getAll('invitedSupplierOrganizationIds')).toEqual(['ORG-D\nORG-C']);
  expect(post.get('code.0')).toBe('QUALITY');
  expect(post.get('label.0')).toBe('کیفیت ساخت');
  expect(post.get('weightBp.0')).toBe('۱۰۰۰۰');
  expect(post.has('code.1')).toBe(false);
  const check = jest
    .mocked(checkRfqIssue)
    .mockClear()
    .mockResolvedValueOnce(null)
    .mockRejectedValueOnce(new Error('private-error'));
  for (const attempt of [1, 2]) {
    fireEvent.click(screen.getByText(checkLabel));
    expect(retry.disabled).toBe(true);
    fireEvent.click(retry);
    await screen.findByText(/وضعیت استعلام هنوز مشخص نیست/);
    expect(check).toHaveBeenNthCalledWith(attempt, tokens);
    expect(submit).toHaveBeenCalledTimes(1);
    expect(lock).toHaveBeenLastCalledWith('locked');
    expect(screen.queryByText('مشاهده استعلام')).toBeNull();
    expect(screen.queryByLabelText(/شناسه سازمان‌های دعوت/)).toBeNull();
    expect(document.body.innerHTML).not.toContain('private-error');
  }
  fireEvent.click(retry);
  expect((await screen.findByText('مشاهده استعلام')).closest('a')?.getAttribute('href')).toBe(href);
  expect(submit).toHaveBeenCalledTimes(2);
  expect(submit.mock.calls[1]![0]).toEqual({ kind: 'UNCONFIRMED', correlationId: '-' });
  expect(submit.mock.calls[1]![1]).toBe(post);
  // The signed baseline is the only carrier of the server-minted submission ID.
  expect(submit.mock.calls[1]![1].get('baseline')).toBe(tokens.baseline);
  expect(Array.from(submit.mock.calls[1]![1].entries())).toEqual(submitted);
});

const mockRefresh = jest.fn();
jest.mock('next/navigation', () => ({ useRouter: () => ({ refresh: mockRefresh }) }));
jest.mock('./cancel-actions', () => ({
  submitAggregationCancel: jest.fn(),
  submitAggregationCancelStatus: jest.fn(),
}));

const checkCancelLabel = 'بررسی وضعیت خرید تجمیعی';

it.each([
  ['CANCELLED', 'این خرید تجمیعی لغو شده است.'],
  ['RFQ_ISSUED', 'برای این خرید تجمیعی استعلام صادر شده است.'],
] as const)(
  'shows %s without claiming the lost cancellation succeeded or replaying it',
  async (kind, message) => {
    mockRefresh.mockClear();
    const submit = jest
      .mocked(submitAggregationCancel)
      .mockClear()
      .mockRejectedValueOnce(new Error('lost'));
    const check = jest
      .mocked(submitAggregationCancelStatus)
      .mockClear()
      .mockResolvedValueOnce({ kind });
    const fields = { csrfToken: 'csrf', baseline: 'signed-cancel' };
    render(
      <AggregationActions
        issue={{ aggregation, fields, maxCriteria: 50, natures: ['INQUIRY'] }}
        cancel={fields}
      />,
    );
    const field = screen.getByLabelText(/دلیل لغو خرید تجمیعی/);
    const form = field.closest('form');
    if (!form) throw new Error('Missing cancel form');
    fireEvent.change(field, { target: { value: 'private-reason' } });
    fireEvent.submit(form);
    const button = await screen.findByRole('button', { name: checkCancelLabel });
    expect(check).not.toHaveBeenCalled();
    fireEvent.click(button);
    fireEvent.submit(form);
    await screen.findByText(message + ' درخواست لغو دوباره ارسال نشد.');
    expect(check.mock.calls).toEqual([[fields]]);
    expect(submit).toHaveBeenCalledTimes(1);
    expect(mockRefresh).not.toHaveBeenCalled();
    expect(screen.queryByText('لغو خرید تجمیعی تأیید شد.')).toBeNull();
    expect(screen.queryByRole('button', { name: retryLabel })).toBeNull();
    expect(screen.queryByLabelText(/شناسه سازمان‌های دعوت/)).toBeNull();
    expect(document.body.innerHTML).not.toContain('private-reason');
  },
);

it('locks issuance and retries only the frozen cancellation after a lost response', async () => {
  mockRefresh.mockClear();
  const submit = jest.mocked(submitAggregationCancel).mockClear();
  submit
    .mockRejectedValueOnce(new Error('private-error'))
    .mockResolvedValueOnce({ kind: 'CONFIRMED' });
  const fields = { csrfToken: 'csrf', baseline: 'signed-cancel' };
  render(
    <AggregationActions
      issue={{ aggregation, fields, maxCriteria: 50, natures: ['INQUIRY'] }}
      cancel={fields}
    />,
  );
  const field = screen.getByLabelText(/دلیل لغو خرید تجمیعی/);
  const form = field.closest('form');
  if (!form) throw new Error('Missing cancel form');
  fireEvent.change(field, { target: { value: 'synthetic-reason' } });
  fireEvent.submit(form);
  fireEvent.submit(form);
  const retry = await screen.findByRole('button', { name: retryLabel });
  jest.mocked(submitAggregationCancelStatus).mockRejectedValueOnce(new Error('private-error'));
  fireEvent.click(screen.getByRole('button', { name: checkCancelLabel }));
  await screen.findByText(/وضعیت خرید تجمیعی مشخص نشد/);
  expect(submit).toHaveBeenCalledTimes(1);
  expect(mockRefresh).not.toHaveBeenCalled();
  expect(screen.queryByLabelText(/دلیل لغو خرید تجمیعی/)).toBeNull();
  expect(screen.queryByLabelText(/شناسه سازمان‌های دعوت/)).toBeNull();
  expect(document.body.innerHTML).not.toContain('private-error');
  fireEvent.click(retry);
  await screen.findByText('لغو خرید تجمیعی تأیید شد.');
  expect(mockRefresh).toHaveBeenCalledTimes(1);
  const post = submit.mock.calls[0]![1];
  expect(post.get('reason')).toBe('synthetic-reason');
  expect(submit.mock.calls[1]![1]).toBe(post);
});

it('preserves the RFQ draft after reason validation and observes the digest retry delay', async () => {
  jest.useFakeTimers();
  try {
    const submit = jest.mocked(submitAggregationCancel).mockClear();
    submit
      .mockResolvedValueOnce({ kind: 'INVALID', message: 'دلیل نامعتبر است' })
      .mockResolvedValueOnce({
        kind: 'UNCONFIRMED',
        correlationId: 'ref-1',
        digest: 'a'.repeat(43),
        retryAfterSeconds: 1,
      });
    const fields = { csrfToken: 'csrf', baseline: 'signed-cancel' };
    render(
      <AggregationActions
        issue={{ aggregation, fields, maxCriteria: 50, natures: ['INQUIRY'] }}
        cancel={fields}
      />,
    );
    const invitees = screen.getByLabelText(/شناسه سازمان‌های دعوت/);
    fireEvent.change(invitees, { target: { value: 'ORG-B' } });
    const field = screen.getByLabelText(/دلیل لغو خرید تجمیعی/);
    const form = field.closest('form');
    if (!form) throw new Error('Missing cancel form');
    fireEvent.change(field, { target: { value: '        ' } });
    await act(async () => {
      fireEvent.submit(form);
    });
    expect(screen.getByDisplayValue('ORG-B')).toBe(invitees);
    fireEvent.change(field, { target: { value: 'synthetic-reason' } });
    await act(async () => {
      fireEvent.submit(form);
    });
    const button = screen.getByRole<HTMLButtonElement>('button', {
      name: retryLabel,
    });
    expect(button.disabled).toBe(true);
    jest.mocked(submitAggregationCancelStatus).mockResolvedValueOnce({ kind: 'UNRESOLVED' });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: checkCancelLabel }));
    });
    expect(screen.getByText(/وضعیت خرید تجمیعی مشخص نشد/)).toBeTruthy();
    expect(screen.getByText('ref-1')).toBeTruthy();
    expect(button.disabled).toBe(true);
    fireEvent.submit(form);
    expect(submit).toHaveBeenCalledTimes(2);
    act(() => {
      jest.advanceTimersByTime(1000);
    });
    expect(button.disabled).toBe(false);
    submit.mockResolvedValueOnce({ kind: 'UNCONFIRMED', correlationId: 'ref-1' });
    await act(async () => {
      fireEvent.click(button);
    });
    expect(submit.mock.calls[2]![0]).toMatchObject({
      digest: 'a'.repeat(43),
      correlationId: 'ref-1',
    });
    expect(submit.mock.calls[2]![1]).toBe(submit.mock.calls[1]![1]);
  } finally {
    jest.useRealTimers();
  }
});
