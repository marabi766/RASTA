import { fireEvent, render, screen } from '@testing-library/react';
import { BASELINE_FIELD } from '@/lib/form-fields';
import { QuotationForm } from './QuotationForm';
import { submitQuotation } from './quotation-actions';

jest.mock('./quotation-actions', () => ({ submitQuotation: jest.fn() }));
const submit = jest.mocked(submitQuotation);
const fields = { csrfToken: 'csrf', baseline: 'initial-token' };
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
  submit.mockReset();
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
  fireEvent.change(screen.getByLabelText(/کیفیت/), { target: { value: 'sealed-sentinel' } });
  fireEvent.submit(form);
  fireEvent.submit(form);
  const retry = await screen.findByRole('button', { name: 'تکرار همان درخواست' });
  expect(submit).toHaveBeenCalledTimes(1);
  expect(
    screen.getByRole('button', { name: 'بررسی آخرین رسید بدون ارسال دوباره' }).getAttribute('type'),
  ).toBe('button');
  expect(document.body.innerHTML).not.toContain('sealed-sentinel');
  expect(screen.queryByLabelText(/قیمت واحد/)).toBeNull();
  fireEvent.click(retry);
  await screen.findByText(receipt.receipt);
  expect(submit.mock.calls[1][1]).toBe(submit.mock.calls[0][1]);
  expect(submit.mock.calls[1][1].get('answer.QUALITY')).toBe('sealed-sentinel');
  expect(screen.queryByDisplayValue('sealed-sentinel')).toBeNull();
  expect(screen.queryByDisplayValue('۱۳۷')).toBeNull();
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

it('takes the last receipt number on return and never displays an unconfirmed revision as accepted', async () => {
  submit.mockResolvedValueOnce({ kind: 'REJECTED' });
  show();
  fireEvent.change(screen.getByRole('combobox'), { target: { value: 'REVISE' } });
  fireEvent.change(screen.getByLabelText(/شماره نسخه/), { target: { value: '۲' } });
  fireEvent.change(screen.getByLabelText(/قیمت واحد/), { target: { value: '۴۵۶' } });
  fireEvent.change(screen.getByLabelText(/کیفیت/), { target: { value: 'synthetic' } });
  fireEvent.click(screen.getByRole('button', { name: 'ثبت نسخه جدید' }));
  await screen.findByText(/درخواست پذیرفته نشد/);
  expect(submit.mock.calls[0][1].get('expectedRevision')).toBe('۲');
  expect(screen.queryByText(/آخرین رسید تأییدشده/)).toBeNull();
});
