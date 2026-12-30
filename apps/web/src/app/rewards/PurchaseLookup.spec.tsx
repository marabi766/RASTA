import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { CSRF_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
import type { PurchaseLookupIntent, PurchaseStatementResult } from '@/server/rewards';
import {
  findPurchasePoints,
  submitPurchaseReceipt,
  type PurchaseLookupActionResult,
} from './actions';
import { PurchaseDetailLookup, PurchaseLookup } from './PurchaseLookup';
import { PurchaseReversalLookup } from './ReviewedPurchases';

jest.mock('./actions', () => ({ findPurchasePoints: jest.fn(), submitPurchaseReceipt: jest.fn() }));

const lookupAction: (
  form: FormData,
  intent: PurchaseLookupIntent,
) => Promise<PurchaseLookupActionResult> = findPurchasePoints;
const lookup = jest.mocked(lookupAction);
const readReceipt = jest.mocked(submitPurchaseReceipt);
const orderId = 'ORD_' + '1'.repeat(26);
const label = 'صورت‌حساب امتیاز آزمایشی';
const recheck = 'بررسی دوبارهٔ صورت‌حساب همین سفارش';
const breakdownLabel = 'ریز پاداش‌های آزمایشی';
const recheckBreakdown = 'بررسی دوبارهٔ ریز پاداش‌ها';
const award = {
  kind: 'found',
  totals: { originalPoints: '5', compensationPoints: '0', netPoints: '5' },
} as const;
const compensated = {
  kind: 'found',
  totals: { originalPoints: '5', compensationPoints: '-5', netPoints: '0' },
} as const;
const firstRef = 'a'.repeat(64);
const secondRef = 'a'.repeat(63) + 'b';
const firstLine = { ...compensated.totals, lineRef: firstRef };
const secondLine = {
  originalPoints: '11',
  compensationPoints: '-2',
  netPoints: '9',
  lineRef: secondRef,
};
const breakdown = {
  kind: 'found',
  totals: { originalPoints: '16', compensationPoints: '-7', netPoints: '9' },
  lines: [firstLine, secondLine],
} satisfies PurchaseStatementResult;
const csrf = 'test-csrf';
const submission = 'test-submission';

function expectOrderForm(form: FormData, expectedOrderId = orderId): void {
  expect(form.getAll('orderId')).toEqual([expectedOrderId]);
  expect(form.getAll(CSRF_FIELD)).toEqual([csrf]);
  expect(form.getAll(SUBMISSION_FIELD)).toEqual([submission]);
  expect(form.has('lineRef')).toBe(false);
  expect(form.has('includeLineRefs')).toBe(false);
}

function lookupForm(boundSubmission = submission, historyReturn?: string): React.JSX.Element {
  return (
    <form dir="rtl" action={findPurchasePoints}>
      <input type="hidden" name={CSRF_FIELD} value={csrf} />
      <input type="hidden" name={SUBMISSION_FIELD} value={boundSubmission} />
      <PurchaseLookup key={boundSubmission} statements purchaseReturn={historyReturn}>
        <p>نتیجهٔ جست‌وجوی پیشین</p>
      </PurchaseLookup>
    </form>
  );
}

function enterOrder(): HTMLElement {
  render(lookupForm());
  const input = screen.getByRole('textbox');
  fireEvent.change(input, { target: { value: orderId } });
  return input;
}

function openStatement(): HTMLElement {
  const input = enterOrder();
  fireEvent.click(screen.getByRole('button', { name: label }));
  return input;
}

beforeEach(() => {
  lookup.mockReset();
  readReceipt.mockReset();
});

it('hides stale points during a session outage and retries the same private order', async () => {
  lookup
    .mockResolvedValueOnce(award)
    .mockResolvedValueOnce({ kind: 'REFUSED', reason: 'SESSION_UNAVAILABLE' })
    .mockResolvedValueOnce(compensated);
  const input = openStatement();
  expect((await screen.findByText('امتیاز خالص')).nextElementSibling).toHaveTextContent(/^۵$/);
  fireEvent.click(screen.getByRole('button', { name: recheck }));
  expect(await screen.findByRole('alert')).toHaveTextContent(
    'نشست شما همین حالا در دسترس نیست و درخواست ارسال نشد',
  );
  expect(screen.queryByRole('status')).toBeNull();
  expect(screen.queryByText('امتیاز خالص')).toBeNull();
  expect(input).toHaveValue(orderId);
  expect(document.body).not.toHaveTextContent(orderId);
  expect(window.location.href).not.toContain(orderId);
  expect(lookup).toHaveBeenCalledTimes(2);

  fireEvent.click(screen.getByRole('button', { name: 'تلاش دوباره برای دریافت صورت‌حساب' }));
  expect(await screen.findByRole('status')).toHaveTextContent('۵ امتیاز آزمایشی بابت اصلاح');
  expect(screen.getByText('امتیاز خالص').nextElementSibling).toHaveTextContent(/^۰$/);
  expect(screen.queryByRole('alert')).toBeNull();
  expect(lookup).toHaveBeenCalledTimes(3);
  for (const [form, intent] of lookup.mock.calls) {
    expectOrderForm(form);
    expect(intent).toBe('statement');
  }
});

describe('personal purchase outcome', () => {
  const open = 'نتیجهٔ آزمایشی خرید';
  const refresh = 'بررسی دوبارهٔ نتیجهٔ خرید';
  const posted = { ...award, status: 'POSTED', grantCount: 1 } as const;
  const reversed = { ...compensated, status: 'COMPENSATED', grantCount: 1 } as const;

  it('clears stale points on failure and counts a late offset only once across retries', async () => {
    lookup
      .mockResolvedValueOnce(posted)
      .mockResolvedValueOnce({ kind: 'unavailable' })
      .mockResolvedValue(reversed);
    const input = enterOrder();
    fireEvent.click(screen.getByRole('button', { name: open }));
    const result = await screen.findByRole('status');
    expect(result).toHaveTextContent('نتیجهٔ آزمایشی این سفارش');
    expect(result).toHaveTextContent('ثبت امتیاز این خرید تأیید شد');
    expect(result).toHaveTextContent('قابل خرج یا تبدیل به اعتبار نیستند');
    expect(screen.getByText('امتیاز خالص').nextElementSibling).toHaveTextContent(/^۵$/);
    fireEvent.click(screen.getByRole('button', { name: refresh }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'دریافت نتیجهٔ آزمایشی خرید انجام نشد',
    );
    expect(screen.queryByRole('status')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /تلاش دوباره/ }));
    const retry = await screen.findByRole('status');
    expect(retry).toHaveTextContent('کسر امتیاز این خرید تأیید شد');
    expect(retry).toHaveTextContent('۵ امتیاز آزمایشی بابت اصلاح');
    expect(screen.getByText('−۵')).toHaveAttribute('dir', 'ltr');
    expect(screen.getByText('امتیاز خالص').nextElementSibling).toHaveTextContent(/^۰$/);
    fireEvent.click(screen.getByRole('button', { name: refresh }));
    expect(await screen.findByRole('status')).toHaveTextContent('تغییری نکرده‌اند');
    expect(screen.queryByText(/بابت اصلاح/)).toBeNull();
    expect(lookup).toHaveBeenCalledTimes(4);
    for (const [form, intent] of lookup.mock.calls) {
      expectOrderForm(form);
      expect(intent).toBe('outcome');
    }
    fireEvent.change(input, { target: { value: '' } });
    expect(screen.queryByRole('status')).toBeNull();
    expect(window.location.href).not.toContain(orderId);
  });

  it.each([
    ['NO_ELIGIBLE_RULE', 'هیچ قاعدهٔ امتیازدهی شامل این خرید نشد'],
    ['REVERSED_BEFORE_AWARD', 'پیش از ثبت پاداش برگشت خورد'],
  ] as const)('shows %s without inferring an award', async (status, message) => {
    lookup.mockResolvedValueOnce({ kind: 'unposted', status });
    enterOrder();
    fireEvent.click(screen.getByRole('button', { name: open }));
    const result = await screen.findByRole('status');
    expect(result).toHaveTextContent('آزمایشی');
    expect(result).toHaveTextContent(message);
    expect(result).toHaveTextContent('امتیازی ثبت نشد');
    expect(result).not.toHaveTextContent(/امتیاز خالص|POSTED|ELIGIBLE|REVERSED/);
  });

  it('drops late and duplicate responses when the organization changes', async () => {
    let finish: (result: PurchaseLookupActionResult) => void;
    lookup
      .mockReturnValueOnce(
        new Promise((resolve) => {
          finish = resolve;
        }),
      )
      .mockResolvedValueOnce({ kind: 'missing' });
    const view = render(lookupForm());
    fireEvent.change(screen.getByRole('textbox'), { target: { value: orderId } });
    const button = screen.getByRole('button', { name: open });
    fireEvent.click(button);
    expect(button).toBeDisabled();
    fireEvent.click(button);
    expect(lookup).toHaveBeenCalledTimes(1);
    view.rerender(lookupForm('new-organization'));
    expect(screen.getByRole('textbox')).toHaveValue('');
    fireEvent.change(screen.getByRole('textbox'), { target: { value: orderId } });
    fireEvent.click(screen.getByRole('button', { name: open }));
    expect(await screen.findByRole('status')).toHaveTextContent('نتیجهٔ آزمایشی پیدا نشد');
    await act(async () => {
      finish(posted);
    });
    expect(screen.getByRole('status')).toHaveTextContent('نتیجهٔ آزمایشی پیدا نشد');
    expect(screen.queryByText('امتیاز خالص')).toBeNull();
  });
});

describe('compensation receipt for a reversed purchase', () => {
  const openLabel = 'مشاهدهٔ رسید کسر امتیاز';
  const retryLabel = 'بررسی دوبارهٔ رسید کسر امتیاز';
  const settled = {
    kind: 'found',
    totals: { originalPoints: '16', compensationPoints: '-16', netPoints: '0' },
    lines: [firstLine, { ...secondLine, compensationPoints: '-11', netPoints: '0' }],
    receiptHandle: 'private-handle',
  } satisfies PurchaseStatementResult;
  const confirmed = {
    kind: 'confirmed',
    receiptRef: 'c'.repeat(64),
    recheckRef: 'private-recheck',
  } as const;

  describe('by settlement reversal', () => {
    const reversalId = 'SRV_' + '2'.repeat(26);
    const receiptButton = 'بررسی رسید کسر امتیاز با شناسهٔ برگشت';

    function inspectReversal(): HTMLInputElement {
      render(<PurchaseReversalLookup csrf={csrf} submission={submission} receipts />);
      const input = screen.getByRole<HTMLInputElement>('textbox', { name: 'شناسهٔ برگشت تسویه' });
      fireEvent.change(input, { target: { value: reversalId } });
      fireEvent.click(screen.getByRole('button', { name: receiptButton }));
      return input;
    }

    it('recovers late evidence by reversal alone, then keeps the private handle across outages', async () => {
      readReceipt
        .mockResolvedValueOnce({ kind: 'missing' })
        .mockResolvedValueOnce(confirmed)
        .mockRejectedValueOnce(new Error('private-error'))
        .mockResolvedValueOnce(confirmed);
      const input = inspectReversal();
      expect(input.form).toHaveAttribute('dir', 'rtl');
      await screen.findByText(/رسید تأییدشده‌ای پیدا نشد/);
      const retry = screen.getByRole('button', { name: retryLabel });
      fireEvent.click(retry);
      expect(await screen.findByText(confirmed.receiptRef)).toHaveAttribute('dir', 'ltr');
      expect(input.form).toHaveTextContent('کسر کامل امتیازهای خرید');
      expect(input.form).toHaveTextContent('قابل خرج یا تبدیل به اعتبار نیستند');
      fireEvent.click(retry);
      expect(await screen.findByRole('alert')).toHaveTextContent(/تطبیق رسید/);
      expect(screen.queryByText(confirmed.receiptRef)).toBeNull();
      expect(document.body.innerHTML).not.toContain('private-error');
      fireEvent.click(retry);
      await screen.findByText(confirmed.receiptRef);
      const proofs = { [CSRF_FIELD]: csrf, [SUBMISSION_FIELD]: submission };
      const initial = { ...proofs, reversalId };
      const pinned = { ...proofs, receiptHandle: confirmed.recheckRef };
      expect(readReceipt.mock.calls.map(([form]) => Object.fromEntries(form))).toEqual([
        initial,
        initial,
        pinned,
        pinned,
      ]);
      expect(document.body.innerHTML).not.toContain(confirmed.recheckRef);
      expect(window.location.href).not.toContain(reversalId);
      expect(window.location.href).not.toContain(confirmed.recheckRef);
      expect(lookup).not.toHaveBeenCalled();
    });

    it('continues a partial search privately and retries the same position after session unavailability', async () => {
      const position = 'private-position';
      readReceipt
        .mockResolvedValueOnce({ kind: 'more', recheckRef: position })
        .mockResolvedValueOnce({ kind: 'REFUSED', reason: 'SESSION_UNAVAILABLE' })
        .mockResolvedValueOnce(confirmed);
      inspectReversal();
      const next = await screen.findByRole('button', { name: 'ادامهٔ بررسی رسید کسر امتیاز' });
      expect(screen.getByRole('status')).toHaveTextContent('هنوز همهٔ خریدهای شما بررسی نشده‌اند');
      expect(screen.queryByText(confirmed.receiptRef)).toBeNull();
      expect(document.body.innerHTML).not.toContain(position);
      fireEvent.click(next);
      await screen.findByRole('alert');
      fireEvent.click(screen.getByRole('button', { name: retryLabel }));
      await screen.findByText(confirmed.receiptRef);
      const resume = {
        [CSRF_FIELD]: csrf,
        [SUBMISSION_FIELD]: submission,
        receiptHandle: position,
      };
      expect(readReceipt.mock.calls.slice(1).map(([form]) => Object.fromEntries(form))).toEqual([
        resume,
        resume,
      ]);
    });

    it.each(['edit', 'reset'])(
      'blocks duplicate reads and discards a late result after %s',
      async (change) => {
        let finish!: (value: typeof confirmed) => void;
        readReceipt.mockReturnValueOnce(
          new Promise((resolve) => {
            finish = resolve;
          }),
        );
        const input = inspectReversal();
        const pending = screen.getByRole('button', { name: /در حال بررسی رسید/ });
        expect(pending).toBeDisabled();
        fireEvent.click(pending);
        expect(readReceipt).toHaveBeenCalledTimes(1);
        if (change === 'edit') fireEvent.change(input, { target: { value: reversalId + '3' } });
        else fireEvent.reset(input.form!);
        await act(async () => {
          finish(confirmed);
        });
        expect(screen.queryByText(confirmed.receiptRef)).toBeNull();
        expect(screen.queryByRole('button', { name: retryLabel })).toBeNull();
        expect(screen.getByRole('button', { name: receiptButton })).toBeEnabled();
      },
    );

    it.each([
      { kind: 'forbidden' },
      { kind: 'REFUSED', reason: 'NO_SESSION' },
      { kind: 'invalid' },
    ] as const)('retires the pinned receipt on $kind', async (failure) => {
      readReceipt.mockResolvedValueOnce(confirmed).mockResolvedValueOnce(failure);
      const input = inspectReversal();
      await screen.findByText(confirmed.receiptRef);
      fireEvent.click(screen.getByRole('button', { name: retryLabel }));
      await screen.findByRole('alert');
      expect(screen.queryByText(confirmed.receiptRef)).toBeNull();
      expect(screen.queryByRole('button', { name: retryLabel })).toBeNull();
      expect(screen.queryByRole('button', { name: receiptButton })).toBeNull();
      if (failure.kind !== 'invalid') expect(input).toHaveValue('');
    });
  });

  async function openReceipt(): Promise<void> {
    const button = await screen.findByRole('button', { name: openLabel });
    await act(async () => {
      fireEvent.click(button);
    });
  }

  async function inspect(): Promise<HTMLElement> {
    lookup.mockResolvedValueOnce(settled);
    const input = enterOrder();
    fireEvent.click(screen.getByRole('button', { name: breakdownLabel }));
    await openReceipt();
    return input;
  }

  it('links the verified receipt to the original grant order after a late full offset and keeps form proofs private', async () => {
    lookup
      .mockResolvedValueOnce(breakdown)
      .mockResolvedValueOnce({ ...settled, lines: [...settled.lines].reverse() });
    readReceipt.mockResolvedValueOnce(confirmed);
    enterOrder();
    fireEvent.click(screen.getByRole('button', { name: breakdownLabel }));
    await screen.findByRole('list');
    expect(screen.queryByRole('button', { name: openLabel })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: recheckBreakdown }));
    await openReceipt();
    expect(await screen.findByText(confirmed.receiptRef)).toHaveAttribute('dir', 'ltr');
    const region = screen.getByRole('region', { name: 'بررسی رسید کسر امتیاز خرید' });
    expect(region.closest('form')).toHaveAttribute('dir', 'rtl');
    expect(region).toHaveTextContent('رسید آزمایشی کسر امتیاز بابت برگشت خرید');
    expect(region).toHaveTextContent('قابل خرج یا تبدیل به اعتبار نیستند');
    expect(within(region).getByText('اصلاح امتیاز').nextElementSibling).toHaveTextContent(/^−۱۶$/);
    expect(within(region).getByText('امتیاز خالص').nextElementSibling).toHaveTextContent(/^۰$/);
    const rows = within(region).getAllByRole('listitem');
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent('−۵');
    expect(rows[1]).toHaveTextContent('−۱۱');
    expect(readReceipt).toHaveBeenCalledTimes(1);
    expect(Array.from(readReceipt.mock.calls[0][0].entries())).toEqual([
      [CSRF_FIELD, csrf],
      [SUBMISSION_FIELD, submission],
      ['receiptHandle', settled.receiptHandle],
    ]);
    for (const value of [
      firstRef,
      secondRef,
      settled.receiptHandle,
      confirmed.recheckRef,
      orderId,
    ]) {
      expect(region.innerHTML).not.toContain(value);
      expect(window.location.href).not.toContain(value);
    }
  });

  it('removes stale confirmation on failure and retries only the last verified reference', async () => {
    readReceipt
      .mockResolvedValueOnce({ kind: 'missing' })
      .mockResolvedValueOnce(confirmed)
      .mockResolvedValueOnce({ kind: 'unavailable' })
      .mockResolvedValueOnce(confirmed);
    const input = await inspect();
    await screen.findByText(/رسید تأییدشده‌ای پیدا نشد/);
    const retry = screen.getByRole('button', { name: retryLabel });
    fireEvent.click(retry);
    await screen.findByText(confirmed.receiptRef);
    fireEvent.click(retry);
    expect(await screen.findByRole('alert')).toHaveTextContent(/تطبیق رسید/);
    expect(screen.queryByText(confirmed.receiptRef)).toBeNull();
    fireEvent.click(retry);
    await screen.findByText(confirmed.receiptRef);
    expect(readReceipt.mock.calls.map(([form]) => form.get('receiptHandle'))).toEqual([
      settled.receiptHandle,
      settled.receiptHandle,
      confirmed.recheckRef,
      confirmed.recheckRef,
    ]);
    fireEvent.change(input, { target: { value: '' } });
    expect(screen.queryByText(confirmed.receiptRef)).toBeNull();
    expect(screen.queryByRole('button', { name: retryLabel })).toBeNull();
  });

  it('blocks duplicate reads and discards a late reply after an order change', async () => {
    let finish: (value: typeof confirmed) => void;
    readReceipt.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const input = await inspect();
    const pending = screen.getByRole('button', { name: retryLabel });
    expect(pending).toBeDisabled();
    fireEvent.click(pending);
    expect(readReceipt).toHaveBeenCalledTimes(1);
    fireEvent.change(input, { target: { value: 'ORD_' + '2'.repeat(26) } });
    await act(async () => {
      finish(confirmed);
    });
    expect(screen.queryByRole('list')).toBeNull();
    expect(screen.queryByText(confirmed.receiptRef)).toBeNull();
    expect(screen.queryByRole('button', { name: retryLabel })).toBeNull();
  });

  it.each([
    { kind: 'invalid' },
    { kind: 'forbidden' },
    { kind: 'REFUSED', reason: 'NO_SESSION' },
  ] as const)('hides the breakdown and disables receipt replay on $kind', async (result) => {
    readReceipt.mockResolvedValueOnce(result);
    await inspect();
    expect(await screen.findByRole('alert')).toBeVisible();
    expect(screen.queryByRole('list')).toBeNull();
    expect(screen.queryByRole('button', { name: retryLabel })).toBeNull();
  });
});

it('submits ordinary lookup without requesting a statement', async () => {
  const ordinaryLookup = jest.mocked(findPurchasePoints);
  ordinaryLookup.mockResolvedValueOnce(undefined);
  enterOrder();
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'جست‌وجوی امتیاز خرید' }));
  });
  expect(ordinaryLookup).toHaveBeenCalledTimes(1);
  expect(ordinaryLookup).toHaveBeenCalledWith(expect.any(FormData));
  for (const [form] of ordinaryLookup.mock.calls) expectOrderForm(form);
  expect(screen.queryByText('امتیاز خالص')).toBeNull();
  expect(window.location.href).not.toContain(orderId);
});

it('shows each simulated grant in posting order with signed deductions and remaining points', async () => {
  lookup.mockResolvedValueOnce(breakdown);
  const input = enterOrder();
  fireEvent.click(screen.getByRole('button', { name: breakdownLabel }));
  const list = await screen.findByRole('list', { name: 'ریز پاداش‌ها به ترتیب ثبت' });
  const rows = within(list).getAllByRole('listitem');
  expect(rows).toHaveLength(2);
  expect(screen.getByRole('status')).toHaveTextContent('قابل خرج یا تبدیل به اعتبار نیستند');
  expect(screen.getByText('امتیاز خالص').nextElementSibling).toHaveTextContent(/^۹$/);
  expect(screen.getByText('اصلاح امتیاز').nextElementSibling).toHaveTextContent(/^−۷$/);
  const first = within(rows[0]);
  const second = within(rows[1]);
  expect(first.getByRole('heading', { name: 'پاداش ۱' })).toBeVisible();
  expect(first.getByText('امتیاز اولیه').nextElementSibling).toHaveTextContent(/^۵$/);
  expect(first.getByText('امتیاز کسرشده').nextElementSibling).toHaveTextContent(/^−۵$/);
  expect(first.getByText('امتیاز باقی‌مانده').nextElementSibling).toHaveTextContent(/^۰$/);
  expect(second.getByRole('heading', { name: 'پاداش ۲' })).toBeVisible();
  expect(second.getByText('امتیاز اولیه').nextElementSibling).toHaveTextContent(/^۱۱$/);
  expect(second.getByText('امتیاز کسرشده').nextElementSibling).toHaveTextContent(/^−۲$/);
  expect(second.getByText('−۲')).toHaveAttribute('dir', 'ltr');
  expect(second.getByText('امتیاز باقی‌مانده').nextElementSibling).toHaveTextContent(/^۹$/);
  expect(screen.getByRole('status')).not.toHaveTextContent(orderId);
  expect(window.location.href).not.toContain(orderId);
  fireEvent.change(input, { target: { value: '' } });
  expect(screen.queryByRole('status')).toBeNull();
  expect(screen.queryByRole('button', { name: recheckBreakdown })).toBeNull();
});

it('matches a reordered compensation to the second of two equal awards only once', async () => {
  const first = { ...award.totals, lineRef: firstRef };
  const second = { ...award.totals, lineRef: secondRef };
  const corrected = { ...compensated.totals, lineRef: secondRef };
  const totals = { originalPoints: '10', compensationPoints: '-5', netPoints: '5' };
  lookup
    .mockResolvedValueOnce({
      kind: 'found',
      totals: { originalPoints: '10', compensationPoints: '0', netPoints: '10' },
      lines: [first, second],
    })
    .mockResolvedValueOnce({ kind: 'found', totals, lines: [corrected, first] })
    .mockResolvedValueOnce({ kind: 'found', totals, lines: [first, corrected] });
  enterOrder();
  fireEvent.click(screen.getByRole('button', { name: breakdownLabel }));
  expect(await screen.findByRole('list')).not.toHaveTextContent('بررسی پیشین');
  fireEvent.click(screen.getByRole('button', { name: recheckBreakdown }));
  const rows = await screen.findAllByRole('listitem');
  expect(rows).toHaveLength(2);
  expect(rows[0]).toHaveTextContent('پاداش ۱');
  expect(rows[0]).not.toHaveTextContent('بررسی پیشین');
  expect(within(rows[0]).getByText('امتیاز باقی‌مانده').nextElementSibling).toHaveTextContent(
    /^۵$/,
  );
  expect(rows[1]).toHaveTextContent('پاداش ۲');
  expect(rows[1]).toHaveTextContent(
    'از بررسی پیشین، ۵ امتیاز آزمایشی دیگر از این پاداش کسر شده است.',
  );
  expect(within(rows[1]).getByText('−۵')).toHaveAttribute('dir', 'ltr');
  expect(screen.getByRole('status')).toHaveTextContent('قابل خرج یا تبدیل به اعتبار نیستند');
  for (const ref of [firstRef, secondRef]) {
    expect(document.body.innerHTML).not.toContain(ref);
    expect(window.location.href).not.toContain(ref);
  }
  fireEvent.click(screen.getByRole('button', { name: recheckBreakdown }));
  expect(await screen.findByRole('list')).not.toHaveTextContent('بررسی پیشین');
  expect(screen.getAllByRole('listitem')[1]).toHaveTextContent('−۵');
  for (const [form] of lookup.mock.calls) expectOrderForm(form);
});

it('replaces changed grant rows even when the totals are identical and clears them for a summary', async () => {
  lookup
    .mockResolvedValueOnce(breakdown)
    .mockResolvedValueOnce({
      ...breakdown,
      lines: [
        { ...award.totals, lineRef: firstRef },
        { ...secondLine, compensationPoints: '-7', netPoints: '4' },
      ],
    })
    .mockResolvedValueOnce({ kind: 'found', totals: breakdown.totals });
  enterOrder();
  fireEvent.click(screen.getByRole('button', { name: breakdownLabel }));
  expect(await screen.findByText('−۲')).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: recheckBreakdown }));
  expect(await screen.findByText('۴')).toBeVisible();
  expect(screen.queryByText('−۲')).toBeNull();
  const rows = screen.getAllByRole('listitem');
  expect(rows[0]).toHaveTextContent('۵ امتیاز آزمایشی کمتر شده است');
  expect(rows[1]).toHaveTextContent('۵ امتیاز آزمایشی دیگر از این پاداش کسر شده است');
  expect(screen.queryByText(/آخرین بررسی موفق/)).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: label }));
  expect(await screen.findByRole('button', { name: recheck })).toBeVisible();
  expect(screen.queryByRole('list')).toBeNull();
  expect(screen.queryByText(/آخرین بررسی موفق/)).toBeNull();
});

it('discards the breakdown on a transient failure and retries the same order without stale rows', async () => {
  lookup
    .mockResolvedValueOnce(breakdown)
    .mockResolvedValueOnce({ kind: 'unavailable' })
    .mockResolvedValueOnce({
      kind: 'found',
      totals: { originalPoints: '16', compensationPoints: '-16', netPoints: '0' },
      lines: [{ ...secondLine, compensationPoints: '-11', netPoints: '0' }, firstLine],
    });
  const input = enterOrder();
  fireEvent.click(screen.getByRole('button', { name: breakdownLabel }));
  fireEvent.click(await screen.findByRole('button', { name: recheckBreakdown }));
  expect(screen.queryByRole('list')).toBeNull();
  expect(await screen.findByRole('alert')).toHaveTextContent('دوباره تلاش کنید');
  expect(screen.queryByText('امتیاز خالص')).toBeNull();
  expect(input).toHaveValue(orderId);
  fireEvent.click(screen.getByRole('button', { name: 'تلاش دوباره برای دریافت ریز پاداش‌ها' }));
  expect(await screen.findByText('−۱۱')).toBeVisible();
  expect(screen.getAllByRole('listitem')[1]).toHaveTextContent('۹ امتیاز آزمایشی دیگر');
  expect(screen.queryByText('−۲')).toBeNull();
  expect(screen.getByText('امتیاز خالص').nextElementSibling).toHaveTextContent(/^۰$/);
  expect(lookup).toHaveBeenCalledTimes(3);
  for (const [form, intent] of lookup.mock.calls) {
    expectOrderForm(form);
    expect(intent).toBe('breakdown');
  }
});

it.each([
  {
    mismatch: 'substituted reference',
    response: { ...breakdown, lines: [firstLine, { ...secondLine, lineRef: 'c'.repeat(64) }] },
  },
  {
    mismatch: 'swapped original amounts',
    response: {
      ...breakdown,
      lines: [
        { ...firstLine, lineRef: secondRef },
        { ...secondLine, lineRef: firstRef },
      ],
    },
  },
  {
    mismatch: 'missing award',
    response: { ...compensated, lines: [firstLine] },
  },
  {
    mismatch: 'extra award',
    response: {
      ...breakdown,
      totals: { originalPoints: '21', compensationPoints: '-7', netPoints: '14' },
      lines: [firstLine, secondLine, { ...award.totals, lineRef: 'c'.repeat(64) }],
    },
  },
  { mismatch: 'summary only', response: { kind: 'found' as const, totals: breakdown.totals } },
])('withholds a $mismatch and retries against the last valid awards', async ({ response }) => {
  lookup
    .mockResolvedValueOnce(breakdown)
    .mockResolvedValueOnce(response)
    .mockResolvedValueOnce({
      kind: 'found',
      totals: { originalPoints: '16', compensationPoints: '-8', netPoints: '8' },
      lines: [firstLine, { ...secondLine, compensationPoints: '-3', netPoints: '8' }],
    });
  enterOrder();
  fireEvent.click(screen.getByRole('button', { name: breakdownLabel }));
  fireEvent.click(await screen.findByRole('button', { name: recheckBreakdown }));
  expect(await screen.findByRole('alert')).toHaveTextContent('دوباره تلاش کنید');
  expect(screen.queryByRole('list')).toBeNull();
  expect(screen.queryByText('امتیاز خالص')).toBeNull();
  expect(document.body.innerHTML).not.toContain('c'.repeat(64));
  fireEvent.click(screen.getByRole('button', { name: 'تلاش دوباره برای دریافت ریز پاداش‌ها' }));
  expect((await screen.findAllByRole('listitem'))[1]).toHaveTextContent('۱ امتیاز آزمایشی دیگر');
});

it('keeps single-point changes above safe integer precision scoped to the same order', async () => {
  const before = {
    originalPoints: '9007199254740997',
    compensationPoints: '-9007199254740992',
    netPoints: '5',
  };
  const after = { ...before, compensationPoints: '-9007199254740993', netPoints: '4' };
  lookup
    .mockResolvedValueOnce({
      kind: 'found',
      totals: before,
      lines: [{ ...before, lineRef: firstRef }],
    })
    .mockResolvedValueOnce({
      kind: 'found',
      totals: after,
      lines: [{ ...after, lineRef: firstRef }],
    })
    .mockResolvedValueOnce(breakdown);
  const input = enterOrder();
  fireEvent.click(screen.getByRole('button', { name: breakdownLabel }));
  fireEvent.click(await screen.findByRole('button', { name: recheckBreakdown }));
  expect(await screen.findByRole('listitem')).toHaveTextContent('۱ امتیاز آزمایشی دیگر');
  fireEvent.change(input, { target: { value: 'ORD_' + '2'.repeat(26) } });
  fireEvent.click(screen.getByRole('button', { name: breakdownLabel }));
  expect(await screen.findByRole('list')).not.toHaveTextContent('بررسی پیشین');
  expect(screen.getAllByRole('listitem')).toHaveLength(2);
});

it.each(['forbidden', 'missing'] as const)(
  'drops all breakdown data on a %s recheck',
  async (kind) => {
    lookup
      .mockResolvedValueOnce(breakdown)
      .mockResolvedValueOnce({ kind })
      .mockResolvedValueOnce({ ...compensated, lines: [firstLine] });
    enterOrder();
    fireEvent.click(screen.getByRole('button', { name: breakdownLabel }));
    fireEvent.click(await screen.findByRole('button', { name: recheckBreakdown }));
    expect(await screen.findByRole('button', { name: breakdownLabel })).toBeEnabled();
    expect(screen.queryByRole('list')).toBeNull();
    expect(screen.queryByText('امتیاز اولیه')).toBeNull();
    expect(screen.queryByText('امتیاز خالص')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: breakdownLabel }));
    expect(await screen.findByRole('listitem')).not.toHaveTextContent('بررسی پیشین');
  },
);

it('keeps a late breakdown response out of a new session-bound lookup', async () => {
  let resolveRead: (result: PurchaseStatementResult) => void;
  lookup.mockReturnValueOnce(
    new Promise((resolve) => {
      resolveRead = resolve;
    }),
  );
  const view = render(lookupForm());
  fireEvent.change(screen.getByRole('textbox'), { target: { value: orderId } });
  fireEvent.click(screen.getByRole('button', { name: breakdownLabel }));
  expect(screen.getByRole('button', { name: label })).toBeDisabled();
  view.rerender(lookupForm('another-bound-submission'));
  await act(async () => {
    resolveRead(breakdown);
  });
  expect(screen.getByRole('textbox')).toHaveValue('');
  expect(screen.queryByRole('list')).toBeNull();
  expect(screen.queryByText('امتیاز خالص')).toBeNull();
  expect(screen.getByRole('button', { name: breakdownLabel })).toBeEnabled();
});

const purchaseReturn = 'signed-history';

it('clears a refunded statement on failed refresh without losing the outage form return', async () => {
  lookup.mockResolvedValueOnce(compensated).mockResolvedValueOnce({ kind: 'unavailable' });
  render(lookupForm(submission, purchaseReturn));
  fireEvent.change(screen.getByRole('textbox'), { target: { value: orderId } });
  fireEvent.click(screen.getByRole('button', { name: label }));
  expect(await screen.findByRole('status')).toHaveTextContent('قابل خرج یا تبدیل به اعتبار نیستند');
  expect(screen.getByText('امتیاز خالص').nextElementSibling).toHaveTextContent(/^۰$/);
  expect(screen.getByText('−۵')).toHaveAttribute('dir', 'ltr');
  fireEvent.click(screen.getByRole('button', { name: recheck }));
  expect(await screen.findByRole('alert')).toBeVisible();
  expect(screen.queryByText('امتیاز خالص')).toBeNull();
  expect(screen.queryByText('−۵')).toBeNull();
  expect(lookup).toHaveBeenCalledTimes(2);
  for (const [form, intent] of lookup.mock.calls) {
    expectOrderForm(form);
    expect(form.has('purchaseReturn')).toBe(false);
    expect(intent).toBe('statement');
  }
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'جست‌وجوی امتیاز خرید' }));
  });
  const [submitted] = jest.mocked(findPurchasePoints).mock.calls[2];
  expectOrderForm(submitted);
  expect(submitted.getAll('purchaseReturn')).toEqual([purchaseReturn]);
  expect(window.location.href).not.toContain(orderId);
});

function renderDetail(statements: boolean): void {
  render(
    <div dir="rtl">
      <PurchaseDetailLookup
        csrf={csrf}
        submission={submission}
        purchaseReturn={purchaseReturn}
        statements={statements}
      >
        <form method="get">
          <button type="submit">بررسی دوبارهٔ این خرید</button>
        </form>
        <p>۱٬۲۰۰ امتیاز</p>
      </PurchaseDetailLookup>
    </div>,
  );
}

it('clears the open award and its refresh action before submitting another order', async () => {
  const ordinaryLookup = jest.mocked(findPurchasePoints);
  renderDetail(false);
  const input = screen.getByRole('textbox', { name: 'شناسهٔ سفارش' });
  const refresh = screen.getByRole('button', { name: 'بررسی دوبارهٔ این خرید' });
  const submit = screen.getByRole('button', { name: 'جست‌وجوی امتیاز خرید' });
  expect(input.closest('form')).not.toBe(refresh.closest('form'));
  expect(screen.getByText('۱٬۲۰۰ امتیاز')).toBeVisible();
  fireEvent.change(input, { target: { value: orderId } });
  expect(screen.queryByText('۱٬۲۰۰ امتیاز')).toBeNull();
  expect(screen.getAllByRole('button')).toEqual([submit]);
  expect(ordinaryLookup).not.toHaveBeenCalled();
  await act(async () => {
    fireEvent.click(submit);
  });
  expect(ordinaryLookup).toHaveBeenCalledTimes(1);
  expect(ordinaryLookup).toHaveBeenCalledWith(expect.any(FormData));
  const [[form]] = ordinaryLookup.mock.calls;
  expectOrderForm(form);
  expect(form.getAll('purchaseReturn')).toEqual([purchaseReturn]);
  expect(screen.queryByText('۱٬۲۰۰ امتیاز')).toBeNull();
  expect(window.location.href).not.toContain(orderId);
});

it('reads a refunded replacement inline and preserves the signed history for ordinary lookup', async () => {
  lookup.mockResolvedValueOnce(compensated).mockResolvedValueOnce({
    ...compensated,
    lines: [firstLine],
    receiptHandle: 'private-handle',
  });
  renderDetail(true);
  const input = screen.getByRole('textbox');
  fireEvent.change(input, { target: { value: orderId } });
  expect(screen.queryByText('۱٬۲۰۰ امتیاز')).toBeNull();
  expect(screen.queryByRole('button', { name: 'بررسی دوبارهٔ این خرید' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: label }));
  expect(await screen.findByRole('status')).toHaveTextContent('قابل خرج یا تبدیل به اعتبار نیستند');
  expect(screen.getByText('امتیاز خالص').nextElementSibling).toHaveTextContent(/^۰$/);
  expect(screen.getByText('−۵')).toHaveAttribute('dir', 'ltr');
  fireEvent.click(screen.getByRole('button', { name: breakdownLabel }));
  expect(await screen.findByRole('listitem')).toHaveTextContent('−۵');
  expect(screen.getByRole('button', { name: 'مشاهدهٔ رسید کسر امتیاز' })).toBeEnabled();
  expect(lookup.mock.calls.map(([, intent]) => intent)).toEqual(['statement', 'breakdown']);
  for (const [form] of lookup.mock.calls) {
    expectOrderForm(form);
    expect(form.has('purchaseReturn')).toBe(false);
  }
  expect(document.body).not.toHaveTextContent(firstRef);
  expect(document.body).not.toHaveTextContent('private-handle');
  expect(readReceipt).not.toHaveBeenCalled();

  const corrected = 'ORD_' + '2'.repeat(26);
  fireEvent.change(input, { target: { value: corrected } });
  expect(screen.queryByRole('list')).toBeNull();
  expect(screen.queryByText('امتیاز خالص')).toBeNull();
  expect(screen.queryByRole('button', { name: 'مشاهدهٔ رسید کسر امتیاز' })).toBeNull();
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'جست‌وجوی امتیاز خرید' }));
  });
  const ordinary = jest.mocked(findPurchasePoints);
  expect(ordinary).toHaveBeenLastCalledWith(expect.any(FormData));
  const [submitted] = ordinary.mock.calls[2];
  expectOrderForm(submitted, corrected);
  expect(submitted.getAll('purchaseReturn')).toEqual([purchaseReturn]);
  expect(window.location.href).not.toContain(orderId);
  expect(window.location.href).not.toContain(corrected);
});

it('drops denied detail rows and retries a transient read without comparing to the denied result', async () => {
  lookup
    .mockResolvedValueOnce(breakdown)
    .mockResolvedValueOnce({ kind: 'forbidden' })
    .mockResolvedValueOnce({ kind: 'unavailable' })
    .mockResolvedValueOnce({ ...compensated, lines: [firstLine] });
  renderDetail(true);
  const input = screen.getByRole('textbox');
  fireEvent.change(input, { target: { value: orderId } });
  fireEvent.click(screen.getByRole('button', { name: breakdownLabel }));
  expect(await screen.findAllByRole('listitem')).toHaveLength(2);
  fireEvent.click(screen.getByRole('button', { name: recheckBreakdown }));
  expect(await screen.findByRole('alert')).toHaveTextContent('دسترسی ندارید');
  expect(screen.queryByRole('list')).toBeNull();
  expect(screen.queryByText('امتیاز خالص')).toBeNull();
  expect(screen.queryByText('۱٬۲۰۰ امتیاز')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: breakdownLabel }));
  const retry = await screen.findByRole('button', { name: 'تلاش دوباره برای دریافت ریز پاداش‌ها' });
  expect(input).toHaveValue(orderId);
  expect(screen.queryByRole('list')).toBeNull();
  fireEvent.click(retry);
  expect(await screen.findByRole('listitem')).toHaveTextContent('−۵');
  expect(screen.queryByText(/بررسی پیشین/)).toBeNull();
  expect(screen.queryByRole('alert')).toBeNull();
  expect(lookup).toHaveBeenCalledTimes(4);
  for (const [form, intent] of lookup.mock.calls) {
    expectOrderForm(form);
    expect(form.has('purchaseReturn')).toBe(false);
    expect(intent).toBe('breakdown');
  }
});

it('ignores a late detail breakdown after an edit and a new order denial', async () => {
  let finish: (result: PurchaseStatementResult) => void;
  lookup
    .mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    )
    .mockResolvedValueOnce({ kind: 'forbidden' });
  renderDetail(true);
  const input = screen.getByRole('textbox');
  fireEvent.change(input, { target: { value: orderId } });
  fireEvent.click(screen.getByRole('button', { name: breakdownLabel }));
  expect(screen.getByRole('button', { name: label })).toBeDisabled();
  expect(input).not.toHaveAttribute('readonly');
  const replacement = 'ORD_' + '2'.repeat(26);
  fireEvent.change(input, { target: { value: replacement } });
  fireEvent.click(screen.getByRole('button', { name: label }));
  expect(await screen.findByRole('alert')).toHaveTextContent('دسترسی ندارید');
  await act(async () => {
    finish(breakdown);
  });
  expectOrderForm(lookup.mock.calls[1][0], replacement);
  expect(input).toHaveValue(replacement);
  expect(screen.getByRole('alert')).toHaveTextContent('دسترسی ندارید');
  expect(screen.queryByRole('list')).toBeNull();
  expect(screen.queryByText('امتیاز خالص')).toBeNull();
  expect(screen.queryByText('۱٬۲۰۰ امتیاز')).toBeNull();
});

it('submits the corrected ordinary order after clearing a prior result with statements disabled', async () => {
  const ordinaryLookup = jest.mocked(findPurchasePoints);
  const correctedOrderId = 'ORD_' + '2'.repeat(26);
  const priorResult = 'این سفارش بررسی شد. در زمان جست‌وجو، امتیازی برای آن ثبت نشده بود.';
  render(
    <form dir="rtl" action={findPurchasePoints}>
      <input type="hidden" name={CSRF_FIELD} value={csrf} />
      <input type="hidden" name={SUBMISSION_FIELD} value={submission} />
      <PurchaseLookup statements={false}>
        <p role="status">{priorResult}</p>
      </PurchaseLookup>
    </form>,
  );
  const input = screen.getByRole('textbox', { name: 'شناسهٔ سفارش' });
  const submit = screen.getByRole('button', { name: 'جست‌وجوی امتیاز خرید' });
  expect(screen.getByRole('status')).toHaveTextContent(priorResult);
  expect(screen.getAllByRole('button')).toEqual([submit]);

  fireEvent.change(input, { target: { value: orderId } });
  expect(screen.queryByText(priorResult)).toBeNull();
  fireEvent.change(input, { target: { value: correctedOrderId } });
  expect(input).toHaveValue(correctedOrderId);
  expect(screen.getAllByRole('button')).toEqual([submit]);
  expect(ordinaryLookup).not.toHaveBeenCalled();

  await act(async () => {
    fireEvent.click(submit);
  });
  expect(ordinaryLookup).toHaveBeenCalledTimes(1);
  expect(ordinaryLookup).toHaveBeenCalledWith(expect.any(FormData));
  const [[form]] = ordinaryLookup.mock.calls;
  expect(form.getAll('orderId')).toEqual([correctedOrderId]);
  expect(form.getAll(CSRF_FIELD)).toEqual([csrf]);
  expect(form.getAll(SUBMISSION_FIELD)).toEqual([submission]);
  expect(screen.getAllByRole('button')).toEqual([submit]);
  expect(screen.queryByRole('status')).toBeNull();
  expect(window.location.href).not.toContain(correctedOrderId);
});

it('retains the input for retry, separates simulated points and removes stale totals on edit', async () => {
  lookup.mockResolvedValueOnce({ kind: 'unavailable' }).mockResolvedValueOnce({
    kind: 'found',
    totals: { originalPoints: '5', compensationPoints: '-5', netPoints: '0' },
  });
  const input = openStatement();
  expect(await screen.findByRole('alert')).toHaveTextContent('دریافت صورت‌حساب');
  expect(input).toHaveValue(orderId);
  fireEvent.click(screen.getByRole('button', { name: /تلاش دوباره/ }));
  expect(await screen.findByRole('status')).toHaveTextContent('قابل خرج یا تبدیل به اعتبار نیستند');
  expect(screen.getByText('امتیاز اولیه').nextElementSibling).toHaveTextContent('۵');
  expect(screen.getByText('−۵')).toHaveAttribute('dir', 'ltr');
  expect(screen.getByText('امتیاز خالص').nextElementSibling).toHaveTextContent('۰');
  expect(screen.queryByRole('alert')).toBeNull();
  expect(lookup).toHaveBeenCalledTimes(2);
  for (const [form, intent] of lookup.mock.calls) {
    expectOrderForm(form);
    expect(form.get('orderId')).toBe(orderId);
    expect(intent).toBe('statement');
  }
  expect(window.location.href).not.toContain(orderId);
  fireEvent.change(input, { target: { value: '' } });
  expect(screen.queryByRole('status')).toBeNull();
  expect(screen.queryByText('نتیجهٔ جست‌وجوی پیشین')).toBeNull();
});

it('reports a confirmed compensation once and compares replays with the latest success', async () => {
  lookup.mockResolvedValueOnce(award).mockResolvedValue(compensated);
  const input = openStatement();
  expect(await screen.findByRole('status')).not.toHaveTextContent('آخرین بررسی موفق');
  fireEvent.click(screen.getByRole('button', { name: recheck }));
  expect(await screen.findByRole('status')).toHaveTextContent(
    'از آخرین بررسی موفق، ۵ امتیاز آزمایشی بابت اصلاح این سفارش کسر شده است.',
  );
  expect(screen.getByText('−۵')).toHaveAttribute('dir', 'ltr');
  expect(screen.getByText('امتیاز خالص').nextElementSibling).toHaveTextContent(/^۰$/);

  fireEvent.click(screen.getByRole('button', { name: recheck }));
  expect(await screen.findByRole('status')).toHaveTextContent('تغییری نکرده‌اند');
  expect(screen.queryByText(/کسر شده/)).toBeNull();
  expect(screen.getByText('−۵')).toBeVisible();
  expect(input).toHaveValue(orderId);
  expect(lookup).toHaveBeenCalledTimes(3);
  for (const [form, intent] of lookup.mock.calls) {
    expectOrderForm(form);
    expect(intent).toBe('statement');
  }
  expect(window.location.href).not.toContain(orderId);
});

it('compares exact offsets independently of changes to the award or net points', async () => {
  lookup
    .mockResolvedValueOnce({
      kind: 'found',
      totals: {
        originalPoints: '9007199254740997',
        compensationPoints: '-9007199254740992',
        netPoints: '5',
      },
    })
    .mockResolvedValueOnce({
      kind: 'found',
      totals: {
        originalPoints: '9007199254740998',
        compensationPoints: '-9007199254740993',
        netPoints: '5',
      },
    })
    .mockResolvedValueOnce({
      kind: 'found',
      totals: {
        originalPoints: '9007199254740997',
        compensationPoints: '-9007199254740993',
        netPoints: '4',
      },
    });
  openStatement();
  fireEvent.click(await screen.findByRole('button', { name: recheck }));
  expect(await screen.findByRole('status')).toHaveTextContent('۱ امتیاز آزمایشی بابت اصلاح');
  fireEvent.click(screen.getByRole('button', { name: recheck }));
  expect(await screen.findByRole('status')).toHaveTextContent('تغییر کرده است');
  expect(screen.queryByText(/کسر شده/)).toBeNull();
});

it('clears stale totals on failed refresh and shows zero after a full reversal on retry', async () => {
  lookup
    .mockResolvedValueOnce(award)
    .mockRejectedValueOnce(new Error('statement unavailable'))
    .mockResolvedValueOnce({ kind: 'unavailable' })
    .mockResolvedValueOnce(compensated);
  const input = openStatement();
  expect((await screen.findByText('امتیاز خالص')).nextElementSibling).toHaveTextContent(/^۵$/);
  expect(screen.getByText('اصلاح امتیاز').nextElementSibling).toHaveTextContent(/^۰$/);
  expect(lookup).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole('button', { name: recheck }));
  expect(await screen.findByRole('alert')).toHaveTextContent('دریافت صورت‌حساب');
  expect(lookup).toHaveBeenCalledTimes(2);
  expect(screen.queryByRole('status')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: /تلاش دوباره/ }));
  expect(await screen.findByRole('alert')).toHaveTextContent('دریافت صورت‌حساب');
  expect(screen.queryByText(/کسر شده|آخرین بررسی موفق/)).toBeNull();
  expect(screen.queryByText('امتیاز خالص')).toBeNull();
  expect(screen.queryByText('امتیاز اولیه')).toBeNull();
  expect(screen.queryByText('اصلاح امتیاز')).toBeNull();
  expect(screen.queryAllByText(/^[۵۰]$/)).toHaveLength(0);
  expect(input).toHaveValue(orderId);
  fireEvent.click(screen.getByRole('button', { name: /تلاش دوباره/ }));
  expect((await screen.findByText('امتیاز خالص')).nextElementSibling).toHaveTextContent(/^۰$/);
  expect(screen.getByRole('status')).toHaveTextContent('۵ امتیاز آزمایشی بابت اصلاح');
  expect(screen.getByText('−۵')).toBeVisible();
  expect(screen.queryByRole('alert')).toBeNull();
  expect(lookup).toHaveBeenCalledTimes(4);
  for (const [form, intent] of lookup.mock.calls) {
    expectOrderForm(form);
    expect(intent).toBe('statement');
  }
  expect(window.location.href).not.toContain(orderId);
});

it('drops the comparison on order edits even after a failed recheck', async () => {
  lookup
    .mockResolvedValueOnce(award)
    .mockResolvedValueOnce({ kind: 'unavailable' })
    .mockResolvedValueOnce(compensated);
  const input = openStatement();
  fireEvent.click(await screen.findByRole('button', { name: recheck }));
  expect(await screen.findByRole('alert')).toBeVisible();
  const otherOrder = 'ORD_' + '2'.repeat(26);
  fireEvent.change(input, { target: { value: otherOrder } });
  expect(screen.queryByRole('alert')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: label }));
  expect(await screen.findByRole('status')).not.toHaveTextContent(/آخرین بررسی موفق|کسر شده/);
  expect(screen.getByText('−۵')).toBeVisible();
  expect(lookup.mock.calls[2][0].getAll('orderId')).toEqual([otherOrder]);
  expect(window.location.href).not.toContain(otherOrder);
});

it.each(['missing', 'forbidden', 'invalid'] as const)(
  'forgets prior evidence after %s on recheck',
  async (kind) => {
    lookup
      .mockResolvedValueOnce(award)
      .mockResolvedValueOnce({ kind })
      .mockResolvedValueOnce(compensated);
    openStatement();
    fireEvent.click(await screen.findByRole('button', { name: recheck }));
    const retry = await screen.findByRole('button', { name: label });
    expect(screen.queryByText('امتیاز خالص')).toBeNull();
    expect(screen.queryByText(/کسر شده/)).toBeNull();
    fireEvent.click(retry);
    expect(await screen.findByRole('status')).not.toHaveTextContent(/آخرین بررسی موفق|کسر شده/);
    expect(screen.getByText('−۵')).toBeVisible();
  },
);

it('groups large totals without rounding', async () => {
  lookup.mockResolvedValueOnce({
    kind: 'found',
    totals: {
      originalPoints: '9007199254740997',
      compensationPoints: '-4',
      netPoints: '9007199254740993',
    },
  });
  openStatement();
  expect(await screen.findByText('۹٬۰۰۷٬۱۹۹٬۲۵۴٬۷۴۰٬۹۹۳')).toBeVisible();
  expect(screen.getByText('۹٬۰۰۷٬۱۹۹٬۲۵۴٬۷۴۰٬۹۹۷')).toBeVisible();
  expect(screen.getByText('امتیاز اولیه').nextElementSibling).toHaveTextContent(
    /^۹٬۰۰۷٬۱۹۹٬۲۵۴٬۷۴۰٬۹۹۷$/,
  );
  expect(screen.getByText('اصلاح امتیاز').nextElementSibling).toHaveTextContent(/^−۴$/);
  expect(screen.getByText('−۴')).toBeVisible();
  expect(screen.getByText('−۴')).toHaveAttribute('dir', 'ltr');
  expect(screen.getByText('امتیاز خالص').nextElementSibling).toHaveTextContent(
    /^۹٬۰۰۷٬۱۹۹٬۲۵۴٬۷۴۰٬۹۹۳$/,
  );
  expect(screen.getByRole('status')).not.toHaveTextContent('کامل');
  expect(window.location.href).not.toContain(orderId);
});

it.each(['missing', 'forbidden'] as const)('shows no totals for %s', async (kind) => {
  lookup.mockResolvedValueOnce({ kind });
  openStatement();
  const message = await screen.findByRole(kind === 'missing' ? 'status' : 'alert');
  expect(message).not.toHaveTextContent(orderId);
  expect(screen.queryByText('امتیاز خالص')).toBeNull();
});
