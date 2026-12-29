import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { CSRF_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
import { SESSION_REFUSAL_MESSAGES } from '@/lib/session-refusal';
import {
  submitPurchaseDetails,
  submitPurchaseStatementRefresh,
  type PurchaseDetailsActionResult,
} from './actions';
import { PurchaseGrantChoice, PurchaseGrantDetails } from './PurchaseGrantDetails';

jest.mock('./actions', () => ({
  submitPurchaseDetails: jest.fn(),
  submitPurchaseStatementRefresh: jest.fn(),
}));

const lookup = jest.mocked(submitPurchaseDetails);
const refresh = jest.mocked(submitPurchaseStatementRefresh);
const grantedAt = '2026-04-04T10:00:00.000Z';
const shared = {
  purchaseNumber: 1,
  grantedAt,
  matchesEvaluation: true,
  matchesReservationPoints: false,
};
const batch = {
  kind: 'batch',
  balance: 7,
  purchases: [{ purchaseNumber: 1, grossPoints: 17, outstandingPoints: 4 }],
  items: [
    { ...shared, grantNumber: 2, points: 5, reservedPoints: 7 },
    { ...shared, grantNumber: 1, points: 12, reservedPoints: 10 },
  ],
} satisfies PurchaseDetailsActionResult;
const linked = {
  ...batch,
  items: batch.items.map((item, index) => ({ ...item, statementHandle: 'statement-' + index })),
};
const found = {
  kind: 'found',
  totals: { originalPoints: '17', compensationPoints: '-5', netPoints: '12' },
} as const;
const submit = 'بررسی پاداش‌های انتخاب‌شده';
const retry = 'تلاش دوباره برای بررسی پاداش‌ها';
const ordered = 'جزئیات پاداش‌ها به ترتیب انتخاب';

function history(submission = 'page-a'): React.JSX.Element {
  return (
    <PurchaseGrantDetails key={submission} csrf="test-csrf" submission={submission} limit={2}>
      <div dir="rtl">
        <PurchaseGrantChoice reference="first" purchaseNumber={1} grantNumber={1} />
        <PurchaseGrantChoice reference="sibling" purchaseNumber={1} grantNumber={2} />
        <PurchaseGrantChoice reference="other" purchaseNumber={2} grantNumber={1} />
      </div>
    </PurchaseGrantDetails>
  );
}

function button(name = submit): HTMLElement {
  return screen.getByRole('button', { name });
}

function choice(grant: string, purchase = '۱'): HTMLElement {
  return screen.getByRole('checkbox', { name: 'انتخاب پاداش ' + grant + ' از خرید ' + purchase });
}

async function check(name = submit): Promise<void> {
  await act(async () => {
    fireEvent.click(button(name));
  });
}

function selectSiblings(): void {
  fireEvent.click(choice('۲'));
  fireEvent.click(choice('۱'));
}

beforeEach(() => {
  lookup.mockReset();
  refresh.mockReset();
});

it('refreshes only the clicked grant in selection order and clears totals on unavailable evidence', async () => {
  lookup.mockResolvedValueOnce(linked);
  refresh.mockResolvedValueOnce(found).mockResolvedValueOnce({ kind: 'unavailable' });
  render(history());
  selectSiblings();
  await check();
  const grants = within(screen.getByRole('list', { name: ordered })).getAllByRole('listitem');
  await act(async () => {
    fireEvent.click(within(grants[0]!).getByRole('button'));
  });
  expect(Object.fromEntries(refresh.mock.calls[0]![0])).toStrictEqual({
    [CSRF_FIELD]: 'test-csrf',
    [SUBMISSION_FIELD]: 'page-a',
    grantHandle: 'sibling',
    statementHandle: 'statement-0',
  });
  expect(grants[0]).toHaveTextContent(/امتیاز اولیه\s*۱۷.*اصلاح امتیاز\s*−۵.*امتیاز خالص\s*۱۲/);
  expect(grants[0]).toHaveTextContent('قابل خرج یا تبدیل به اعتبار نیستند');
  expect(grants[1]).not.toHaveTextContent('امتیاز خالص');
  await check('به‌روزرسانی صورت‌حساب این خرید');
  expect(refresh).toHaveBeenCalledTimes(2);
  expect(Array.from(refresh.mock.calls[1]![0])).toEqual(Array.from(refresh.mock.calls[0]![0]));
  expect(grants[0]).not.toHaveTextContent('امتیاز خالص');
  expect(within(grants[0]!).getByRole('alert')).toHaveTextContent('دریافت صورت‌حساب ممکن نشد');
});

it('ignores a late refusal after changing the selection and blocks a current invalid handle', async () => {
  type Result = Awaited<ReturnType<typeof submitPurchaseStatementRefresh>>;
  let finish!: (value: Result) => void;
  const pending = new Promise<Result>((resolve) => {
    finish = resolve;
  });
  lookup.mockResolvedValue(linked);
  refresh.mockReturnValueOnce(pending).mockResolvedValueOnce({ kind: 'invalid' });
  render(history());
  selectSiblings();
  await check();
  fireEvent.click(screen.getAllByRole('button', { name: 'مشاهدهٔ صورت‌حساب امتیاز این خرید' })[0]!);
  expect(button('در حال دریافت صورت‌حساب…')).toBeDisabled();
  fireEvent.click(choice('۱'));
  fireEvent.click(choice('۱'));
  await check();
  await act(async () => {
    finish({ kind: 'forbidden' });
    await pending;
  });
  expect(choice('۱')).toBeChecked();
  await act(async () => {
    fireEvent.click(
      screen.getAllByRole('button', { name: 'مشاهدهٔ صورت‌حساب امتیاز این خرید' })[1]!,
    );
  });
  expect(refresh.mock.calls[1]![0].get('grantHandle')).toBe('first');
  expect(refresh.mock.calls[1]![0].get('statementHandle')).toBe('statement-1');
  expect(screen.queryByRole('list')).toBeNull();
  expect(choice('۱')).toBeDisabled();
});

it('limits the selection, retries in click order and shows reservations separately with a single shared total', async () => {
  lookup.mockResolvedValueOnce({ kind: 'unavailable' }).mockResolvedValueOnce(batch);
  render(history());
  expect(button()).toBeDisabled();
  selectSiblings();
  expect(choice('۱', '۲')).toBeDisabled();
  expect(screen.getByRole('status')).toHaveTextContent('۲ پاداش انتخاب شده است');
  await check();
  expect(screen.getByRole('alert')).toHaveTextContent('دوباره تلاش کنید');
  expect(screen.queryByRole('list')).toBeNull();
  await check(retry);
  expect(lookup).toHaveBeenCalledTimes(2);
  for (const [form] of lookup.mock.calls) {
    expect(form.getAll(CSRF_FIELD)).toEqual(['test-csrf']);
    expect(form.getAll(SUBMISSION_FIELD)).toEqual(['page-a']);
    expect(form.getAll('grantHandle')).toEqual(['sibling', 'first']);
  }
  expect(screen.getAllByText('موجودی هنگام بررسی ۷ امتیاز')).toHaveLength(1);
  const purchases = screen.getByRole('list', { name: 'جمع هر خرید' });
  expect(within(purchases).getAllByRole('listitem')).toHaveLength(1);
  expect(purchases).toHaveTextContent('جمع ناخالص ثبت‌شده ۱۷ امتیاز');
  expect(purchases).toHaveTextContent('در انتظار ثبت ۴ امتیاز');
  const grants = within(screen.getByRole('list', { name: ordered })).getAllByRole('listitem');
  expect(grants).toHaveLength(2);
  expect(within(grants[0]!).queryByRole('button')).toBeNull();
  expect(grants[0]).toHaveTextContent('پاداش ۲ از خرید ۱');
  expect(grants[0]).toHaveTextContent(/ثبت‌شده\s*۵ امتیاز.*امتیاز رزروشده\s*۷.*−۲/);
  expect(grants[1]).toHaveTextContent('پاداش ۱ از خرید ۱');
  expect(grants[1]).toHaveTextContent(/ثبت‌شده\s*۱۲ امتیاز.*امتیاز رزروشده\s*۱۰.*\+۲/);
  fireEvent.click(choice('۲'));
  expect(screen.queryByRole('list')).toBeNull();
  expect(choice('۱', '۲')).toBeEnabled();
  fireEvent.click(button('پاک کردن انتخاب‌ها'));
  expect(button()).toBeDisabled();
  expect(choice('۱')).not.toBeChecked();
});

it('does not assume zero for missing reservation or pending points and drops incomplete responses', async () => {
  const unknown = {
    ...batch,
    purchases: [{ purchaseNumber: 2, grossPoints: 9 }],
    items: [{ purchaseNumber: 2, grantNumber: 1, points: 9, grantedAt, matchesEvaluation: true }],
  } satisfies PurchaseDetailsActionResult;
  lookup.mockResolvedValueOnce(unknown).mockResolvedValueOnce(unknown);
  render(history());
  fireEvent.click(choice('۱', '۲'));
  await check();
  expect(screen.getByText('در انتظار ثبت نامشخص')).toBeInTheDocument();
  expect(screen.getByText('مقدار امتیاز رزروشده نامشخص است')).toBeInTheDocument();
  expect(screen.queryByText('اختلاف با رزرو')).toBeNull();
  fireEvent.click(choice('۱'));
  await check();
  expect(screen.getByRole('alert')).toHaveTextContent('در دسترس نیست');
  expect(screen.queryByRole('list')).toBeNull();
});

it.each<PurchaseDetailsActionResult>([
  { kind: 'forbidden' },
  { kind: 'invalid' },
  { kind: 'REFUSED', reason: 'NO_SESSION' },
  { kind: 'REFUSED', reason: 'NO_ORGANIZATION' },
])('removes previous points and selections on a refused recheck ($kind)', async (result) => {
  lookup.mockResolvedValueOnce(batch).mockResolvedValueOnce(result);
  render(history());
  selectSiblings();
  await check();
  expect(screen.getByRole('list', { name: ordered })).toBeInTheDocument();
  await check();
  expect(screen.getByRole('alert')).toBeInTheDocument();
  expect(screen.queryByRole('list')).toBeNull();
  expect(screen.queryByText(/موجودی هنگام بررسی/)).toBeNull();
  expect(button()).toBeDisabled();
  for (const checkbox of screen.getAllByRole('checkbox')) {
    expect(checkbox).not.toBeChecked();
    expect(checkbox).toBeDisabled();
  }
});

it('clears prior values while the session is unavailable and allows retry without reselecting', async () => {
  lookup
    .mockResolvedValueOnce(batch)
    .mockResolvedValueOnce({ kind: 'REFUSED', reason: 'SESSION_UNAVAILABLE' })
    .mockResolvedValueOnce(batch);
  render(history());
  selectSiblings();
  await check();
  await check();
  expect(screen.getByRole('alert')).toHaveTextContent(SESSION_REFUSAL_MESSAGES.SESSION_UNAVAILABLE);
  expect(screen.queryByRole('list')).toBeNull();
  expect(choice('۲')).toBeChecked();
  await check(retry);
  expect(screen.getByRole('list', { name: ordered })).toBeInTheDocument();
});

it('clears results during recheck and ignores late replies when the organization page changes', async () => {
  let finish!: (value: PurchaseDetailsActionResult) => void;
  const pending = new Promise<PurchaseDetailsActionResult>((resolve) => {
    finish = resolve;
  });
  lookup.mockResolvedValueOnce(batch).mockReturnValueOnce(pending);
  const { rerender } = render(history());
  selectSiblings();
  await check();
  expect(screen.getByRole('list', { name: ordered })).toBeInTheDocument();
  fireEvent.click(button());
  expect(screen.queryByRole('list')).toBeNull();
  expect(button()).toBeDisabled();
  expect(choice('۱')).toBeDisabled();
  rerender(history('page-b'));
  await act(async () => {
    finish(batch);
    await pending;
  });
  expect(screen.queryByRole('list')).toBeNull();
  expect(screen.queryByText(/موجودی هنگام بررسی/)).toBeNull();
  expect(choice('۱')).not.toBeChecked();
  expect(choice('۱')).toBeEnabled();
  expect(button()).toBeDisabled();
});
