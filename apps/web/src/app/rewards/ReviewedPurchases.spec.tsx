import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { currentSession, missingSessionReason } from '@/server/current-session';
import { pageContext } from '@/server/page-context';
import {
  fetchMyIssuance,
  fetchMyParticipation,
  fetchMyRecognition,
  fetchMyRewards,
  lookupPurchaseEvaluations,
  lookupPurchaseReversal,
  lookupPurchaseReversalDetails,
  lookupPurchaseReversals,
  readEvaluationStatement,
  readPendingRefund,
  readPostedRefund,
  readPostedRefundStatement,
  readPurchaseReceipt,
  readPurchaseReceipts,
  readPurchaseReversalReceipts,
  readPurchaseReversalStatement,
  readUnpostedRefund,
  type PendingRefundResult,
  type PostedRefundResult,
  type PurchaseEvaluationsResult,
  type PurchaseReceiptResult,
  type PurchaseReceiptsResult,
  type PurchaseReversalDetailsResult,
  type PurchaseReversalStatementResult,
  type PurchaseReversalResult,
  type PurchaseReversalsResult,
  type PurchaseStatementResult,
  type ReversalReview,
  type UnpostedRefundResult,
} from '@/server/rewards';
import { actingAccessToken } from '@/test/session-token';
import RewardsPage from './page';

jest.mock('@/server/current-session', () => ({
  currentSession: jest.fn(),
  missingSessionReason: jest.fn(),
}));
jest.mock('@/server/province', () => ({
  moduleEnabled: (name: string) => ['rewards', 'parts'].includes(name),
}));
jest.mock('@/server/env', () => ({
  webServerEnv: () => ({ WEB_SESSION_SECRET: 'test-only-review-context' }),
}));
jest.mock('@/server/rewards', () => ({
  ...jest.requireActual<typeof import('@/server/rewards')>('@/server/rewards'),
  fetchMyIssuance: jest.fn(),
  fetchMyRewards: jest.fn(),
  fetchMyParticipation: jest.fn(),
  fetchMyRecognition: jest.fn(),
  lookupPurchaseEvaluations: jest.fn(),
  lookupPurchaseReversal: jest.fn(),
  lookupPurchaseReversalDetails: jest.fn(),
  lookupPurchaseReversals: jest.fn(),
  readEvaluationStatement: jest.fn(),
  readPendingRefund: jest.fn(),
  readPostedRefund: jest.fn(),
  readPostedRefundStatement: jest.fn(),
  readPurchaseReceipt: jest.fn(),
  readPurchaseReceipts: jest.fn(),
  readPurchaseReversalReceipts: jest.fn(),
  readPurchaseReversalStatement: jest.fn(),
  readUnpostedRefund: jest.fn(),
}));
jest.mock('@/app/PortalSidebar', () => ({ PortalSidebar: () => null }));
jest.mock('@/app/PortalTenantName', () => ({ PortalTenantName: () => null }));
jest.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: jest.fn() }),
  unstable_rethrow: jest.fn(),
}));

const session = {
  subject: 'subject',
  username: 'test',
  organizationId: 'ORG-A',
  accessToken: actingAccessToken('ORG-A', ['DRIVER'], { sub: 'subject', rasta_uid: 'USR-A' }),
  accessTokenExpiresAt: 1900000600,
  refreshToken: 'refresh',
  csrfToken: 'csrf',
  issuedAt: 1900000000,
};
const grant = {
  grantedAt: '2026-04-04T10:00:00.000Z',
  triggerEvent: 'ORDER_COMPLETED' as const,
};
const purchases = [10, 20, 30, 40, 50, 60].map((points) => ({ ...grant, points }));
const extraGrant = { ...grant, points: 5 };
const first: ReversalReview = {
  token: 'first',
  start: 0,
  size: 5,
  next: 'last',
  evidence: [
    { status: 'PENDING', hasPendingCase: true },
    { status: 'PARTIALLY_APPLIED', hasPendingCase: true },
    { status: 'APPLIED', hasPendingCase: false },
    'MISSING',
    'UNAVAILABLE',
  ],
};

function setupSession(activeSession: typeof session): void {
  jest.mocked(currentSession).mockResolvedValue(activeSession);
  jest.mocked(fetchMyIssuance).mockResolvedValue(null);
  jest.mocked(fetchMyParticipation).mockResolvedValue({ kind: 'NOT_FOUND' });
  jest.mocked(fetchMyRecognition).mockResolvedValue({ kind: 'NOT_FOUND' });
}

async function page(review: ReversalReview, activeSession = session): Promise<React.JSX.Element> {
  setupSession(activeSession);
  jest.mocked(fetchMyRewards).mockResolvedValue({
    kind: 'OK',
    data: {
      balance: 1234,
      rewards: [...purchases, extraGrant],
      review,
      purchaseSummary: { grossPoints: 225, orderCount: 7, byRule: [] },
      purchaseGroups: purchases.map((grant, index) =>
        index === 0
          ? { subtotal: 15, grants: [grant, extraGrant] }
          : { subtotal: grant.points, grants: [grant] },
      ),
    },
  });
  return RewardsPage({
    searchParams: Promise.resolve({
      history: 'purchases',
      ctx: pageContext(activeSession),
      review: review.token,
    }),
  });
}

describe('selected purchase evaluations', () => {
  const lookup = jest.mocked(lookupPurchaseEvaluations);
  const statement = jest.mocked(readEvaluationStatement);
  const open = 'مشاهدهٔ صورت‌حساب امتیاز این خرید';
  const refresh = 'به‌روزرسانی صورت‌حساب این خرید';
  const linked = { kind: 'posted', statementHandle: 'private-statement' } as const;
  const awarded = { originalPoints: '11', compensationPoints: '0', netPoints: '11' };
  const submit = 'بررسی ارزیابی‌های انتخاب‌شده';
  const retry = 'تلاش دوباره برای بررسی ارزیابی‌ها';
  const posted = 'برای این خرید امتیاز ثبت شده است.';
  const missing = 'نتیجه‌ای برای این ارزیابی پیدا نشد. وضعیت امتیاز مشخص نیست.';

  beforeEach(() => {
    lookup.mockReset();
    statement.mockReset();
  });

  async function evaluationPage(activeSession = session, count = 3): Promise<React.JSX.Element> {
    setupSession(activeSession);
    const row = { evaluatedAt: grant.grantedAt, outstandingRuleCount: 2 };
    jest.mocked(fetchMyRewards).mockResolvedValue({
      kind: 'OK',
      data: {
        balance: 1234,
        rewards: [],
        purchaseSummary: { grossPoints: 0, orderCount: 0, byRule: [] },
        outstandingPurchases: [
          ...Array.from({ length: count }, (_, index) => ({
            ...row,
            lookupRef: `opaque-${index}`,
            recheckToken: `individual-${index}`,
          })),
          row,
          { ...row, detailToken: 'partial' },
        ],
      },
    });
    return RewardsPage({
      searchParams: Promise.resolve({ history: 'purchases', ctx: pageContext(activeSession) }),
    });
  }

  function view(): ReturnType<typeof within> {
    return within(document.getElementById('outstanding-purchases')!);
  }

  it('opens only the linked row and refreshes the award after compensation without exposing references', async () => {
    lookup.mockResolvedValueOnce({
      kind: 'batch',
      items: [
        { kind: 'missing' },
        linked,
        { kind: 'evaluated', notice: { evaluation: 'NO_RULE' } },
      ],
    });
    statement.mockResolvedValueOnce({ kind: 'found', totals: awarded }).mockResolvedValueOnce({
      kind: 'found',
      totals: { ...awarded, compensationPoints: '-11', netPoints: '0' },
    });
    const { container } = render(await evaluationPage());
    expect(view().queryByRole('button', { name: open })).not.toBeInTheDocument();
    for (const box of view().getAllByRole('checkbox').reverse()) fireEvent.click(box);
    fireEvent.click(view().getByRole('button', { name: submit }));
    fireEvent.click(await view().findByRole('button', { name: open }));
    const rows = view().getAllByRole('listitem');
    const row = within(rows[1]!);
    await row.findByText('امتیاز اولیه');
    expect(statement).toHaveBeenCalledWith(session, 'opaque-1', linked.statementHandle);
    expect(row.getByText('امتیاز اولیه').nextElementSibling).toHaveTextContent('۱۱');
    expect(row.getByText('امتیاز خالص').nextElementSibling).toHaveTextContent('۱۱');
    expect(row.getByText(/قابل خرج یا تبدیل به اعتبار نیستند/)).toBeVisible();
    fireEvent.click(row.getByRole('button', { name: refresh }));
    expect(await row.findByText('−۱۱')).toHaveAttribute('dir', 'ltr');
    expect(row.getByText('امتیاز خالص').nextElementSibling).toHaveTextContent('۰');
    expect(rows[0]).toHaveTextContent(missing);
    expect(rows[2]).toHaveTextContent('برای این خرید قاعدهٔ امتیازدهی اعمال نشده است.');
    expect(view().getAllByText('امتیاز اولیه')).toHaveLength(1);
    expect(statement).toHaveBeenCalledTimes(2);
    expect(container.innerHTML).not.toMatch(/opaque-|private-statement/);
  });

  it('clears stale totals on outage and removes the action when the purchase is no longer confirmed', async () => {
    lookup.mockResolvedValueOnce({ kind: 'batch', items: [linked] });
    statement
      .mockResolvedValueOnce({ kind: 'found', totals: awarded })
      .mockRejectedValueOnce(new Error('private upstream failure'))
      .mockResolvedValueOnce({ kind: 'missing' });
    render(await evaluationPage());
    fireEvent.click(view().getAllByRole('checkbox')[0]!);
    fireEvent.click(view().getByRole('button', { name: submit }));
    fireEvent.click(await view().findByRole('button', { name: open }));
    fireEvent.click(await view().findByRole('button', { name: refresh }));
    expect(await view().findByRole('alert')).toHaveTextContent('دریافت صورت‌حساب ممکن نشد.');
    expect(view().queryByText('امتیاز خالص')).not.toBeInTheDocument();
    fireEvent.click(view().getByRole('button', { name: open }));
    expect(await view().findByText(/صورت‌حساب این خرید پیدا نشد/)).toBeVisible();
    expect(view().queryByRole('button', { name: open })).not.toBeInTheDocument();
    expect(view().getByRole('button', { name: submit })).toBeEnabled();
  });

  it('drops late statement results after recheck and blocks expired selections', async () => {
    let finish!: (response: PurchaseStatementResult) => void;
    statement
      .mockReturnValueOnce(
        new Promise((resolve) => {
          finish = resolve;
        }),
      )
      .mockResolvedValueOnce({ kind: 'invalid' });
    lookup
      .mockResolvedValueOnce({ kind: 'batch', items: [linked] })
      .mockResolvedValueOnce({
        kind: 'batch',
        items: [{ kind: 'posted', statementUnavailable: true }],
      })
      .mockResolvedValueOnce({ kind: 'batch', items: [{ ...linked, statementHandle: 'fresh' }] });
    render(await evaluationPage());
    const box = view().getAllByRole('checkbox')[0]!;
    fireEvent.click(box);
    const check = view().getByRole('button', { name: submit });
    fireEvent.click(check);
    fireEvent.click(await view().findByRole('button', { name: open }));
    const pending = await view().findByRole('button', { name: 'در حال دریافت صورت‌حساب…' });
    expect(pending).toBeDisabled();
    fireEvent.click(pending);
    fireEvent.click(check);
    expect(await view().findByRole('alert')).toHaveTextContent('صورت‌حساب این خرید در دسترس نیست.');
    await act(async () => {
      finish({ kind: 'found', totals: awarded });
    });
    expect(statement).toHaveBeenCalledTimes(1);
    expect(view().queryByText('امتیاز خالص')).not.toBeInTheDocument();
    expect(view().queryByRole('button', { name: open })).not.toBeInTheDocument();
    fireEvent.click(check);
    fireEvent.click(await view().findByRole('button', { name: open }));
    expect(await view().findByRole('alert')).toHaveTextContent('زمان بررسی گذشته است.');
    expect(box).toBeDisabled();
    expect(box).not.toBeChecked();
    expect(view().queryByText(posted)).not.toBeInTheDocument();
    expect(statement).toHaveBeenLastCalledWith(session, 'opaque-0', 'fresh');
  });

  it('associates tied rows by page order and keeps missing evidence separate from reserved points', async () => {
    lookup.mockResolvedValueOnce({
      kind: 'batch',
      items: [
        { kind: 'posted', reversal: { status: 'APPLIED', hasPendingCase: true } },
        { kind: 'missing' },
        {
          kind: 'evaluated',
          notice: {
            evaluation: 'EVALUATED',
            outstandingRuleCount: 2,
            outstandingPoints: 15,
            reversal: { status: 'PARTIALLY_APPLIED', hasPendingCase: false },
          },
        },
      ],
    });
    const { container } = render(await evaluationPage());
    const boxes = view().getAllByRole('checkbox');
    expect(boxes).toHaveLength(3);
    expect(boxes[0]).toHaveAccessibleName('انتخاب ارزیابی ۱');
    expect(container.innerHTML).not.toContain('opaque-');
    expect(view().getAllByRole('button', { name: 'بررسی دوبارهٔ امتیاز این خرید' })).toHaveLength(
      3,
    );
    expect(view().getByRole('link', { name: 'امتیازهای ثبت‌شدهٔ این خرید' })).toBeInTheDocument();
    const button = view().getByRole('button', { name: submit });
    expect(button).toBeDisabled();
    for (const box of boxes.slice().reverse()) fireEvent.click(box);
    fireEvent.click(button);
    await view().findByText(missing);
    expect(view().queryByRole('button', { name: open })).not.toBeInTheDocument();
    expect(lookup).toHaveBeenCalledWith(session, ['opaque-0', 'opaque-1', 'opaque-2']);
    const rows = view().getAllByRole('listitem');
    expect(rows[0]).toHaveTextContent(posted);
    expect(rows[0]).toHaveTextContent(
      'برگشت کل مبلغ تسویه ثبت شده است. درخواست دیگری هم در دست بررسی است.',
    );
    expect(rows[1]).toHaveTextContent(missing);
    expect(rows[1]).not.toHaveTextContent(/[۰-۹0-9]+ (امتیاز|قاعده)/);
    expect(rows[2]).toHaveTextContent('۱۵ امتیاز رزرو شده و در موجودی شما لحاظ نشده است.');
    expect(rows[2]).toHaveTextContent('برگشت بخشی از مبلغ تسویه ثبت شده است.');
    fireEvent.click(boxes[1]!);
    expect(view().queryByText(posted)).not.toBeInTheDocument();
    expect(view().queryByText(missing)).not.toBeInTheDocument();
  });

  it('limits the selection, releases a slot on deselection and hides controls without signed rows', async () => {
    const { rerender } = render(await evaluationPage(session, 6));
    const boxes = view().getAllByRole('checkbox');
    for (const box of boxes.slice(0, 5)) fireEvent.click(box);
    expect(boxes[5]).toBeDisabled();
    fireEvent.click(boxes[0]!);
    expect(boxes[5]).toBeEnabled();
    rerender(await evaluationPage(session, 0));
    expect(view().queryByRole('checkbox')).not.toBeInTheDocument();
    expect(view().queryByRole('button', { name: submit })).not.toBeInTheDocument();
    expect(lookup).not.toHaveBeenCalled();
  });

  it('retries the same selection after a network error and a partial response without leaking either', async () => {
    lookup
      .mockRejectedValueOnce(new Error('private-error'))
      .mockResolvedValueOnce({ kind: 'batch', items: [{ kind: 'posted' }] })
      .mockResolvedValueOnce({
        kind: 'batch',
        items: [{ kind: 'missing' }, { kind: 'evaluated', notice: { evaluation: 'NO_RULE' } }],
      });
    render(await evaluationPage());
    const boxes = view().getAllByRole('checkbox');
    fireEvent.click(boxes[0]!);
    fireEvent.click(boxes[2]!);
    fireEvent.click(view().getByRole('button', { name: submit }));
    fireEvent.click(await view().findByRole('button', { name: retry }));
    const again = await view().findByRole('button', { name: retry });
    expect(view().queryByText(/private-error/)).not.toBeInTheDocument();
    expect(view().queryByText(posted)).not.toBeInTheDocument();
    fireEvent.click(again);
    await view().findByText(missing);
    expect(view().getByText('برای این خرید قاعدهٔ امتیازدهی اعمال نشده است.')).toBeInTheDocument();
    expect(lookup).toHaveBeenCalledTimes(3);
    for (const [, handles] of lookup.mock.calls) expect(handles).toEqual(['opaque-0', 'opaque-2']);
  });

  it('allows a retry on temporary session failure and clears the selection on sign-out', async () => {
    render(await evaluationPage());
    jest.mocked(currentSession).mockResolvedValueOnce(null).mockResolvedValueOnce(null);
    jest
      .mocked(missingSessionReason)
      .mockResolvedValueOnce('SESSION_UNAVAILABLE')
      .mockResolvedValueOnce('NO_SESSION');
    const box = view().getAllByRole('checkbox')[0]!;
    fireEvent.click(box);
    fireEvent.click(view().getByRole('button', { name: submit }));
    const again = await view().findByRole('button', { name: retry });
    expect(box).toBeChecked();
    fireEvent.click(again);
    expect(await view().findByRole('alert')).toBeInTheDocument();
    expect(box).not.toBeChecked();
    expect(box).toBeDisabled();
    expect(view().queryByRole('button', { name: retry })).not.toBeInTheDocument();
    expect(lookup).not.toHaveBeenCalled();
  });

  it('disables resubmission while pending and discards late results after an account switch', async () => {
    let finish!: (response: PurchaseEvaluationsResult) => void;
    lookup.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const { rerender } = render(await evaluationPage());
    const box = view().getAllByRole('checkbox')[0]!;
    fireEvent.click(box);
    const button = view().getByRole('button', { name: submit });
    fireEvent.click(button);
    await view().findByText('در حال بررسی ارزیابی‌ها…');
    expect(button).toBeDisabled();
    expect(box).toBeDisabled();
    rerender(
      await evaluationPage({
        ...session,
        accessToken: actingAccessToken('ORG-A', ['DRIVER'], { sub: 'subject', rasta_uid: 'USR-B' }),
      }),
    );
    await act(async () => {
      finish({ kind: 'batch', items: [{ kind: 'posted' }] });
    });
    expect(view().queryByText(posted)).not.toBeInTheDocument();
    expect(view().getAllByRole('checkbox')[0]).not.toBeChecked();
    expect(view().getByRole('button', { name: submit })).toBeDisabled();
    expect(lookup).toHaveBeenCalledTimes(1);
  });
});

describe('pending refund history', () => {
  const read = jest.mocked(readPendingRefund);
  const name = 'درخواست‌های برگشت در دست بررسی';
  const open = 'نمایش درخواست‌های در دست بررسی';
  const next = 'صفحهٔ بعدی برگشت‌ها';
  const back = 'بازگشت به فهرست برگشت‌ها';
  const reversal = { status: 'PENDING', hasPendingCase: true } as const;
  const initial: PendingRefundResult = {
    kind: 'page',
    items: Array.from({ length: 5 }, (_, index) => ({
      reversal,
      lookupRef: 'pending-selection-' + index,
    })),
    nextPage: 'pending-next',
  };
  const last: PendingRefundResult = {
    kind: 'page',
    items: [
      { reversal, lookupRef: 'pending-posted' },
      { reversal, evaluatedAt: grant.grantedAt, lookupRef: 'pending-evaluation' },
    ],
  };

  beforeEach(() => {
    read.mockReset();
    jest.mocked(readPostedRefund).mockReset();
  });

  function history(): ReturnType<typeof within> {
    return within(screen.getByRole('region', { name }));
  }

  async function click(label: string): Promise<void> {
    fireEvent.click(await history().findByRole('button', { name: label }));
  }

  it('retries the interrupted page and distinguishes original grants from reservations without debits', async () => {
    read
      .mockResolvedValueOnce(initial)
      .mockRejectedValueOnce(new Error('interrupted'))
      .mockResolvedValueOnce(last)
      .mockResolvedValueOnce({
        kind: 'detail',
        reversal,
        grants: [{ points: 15, grantedAt: grant.grantedAt }],
      })
      .mockResolvedValueOnce(last)
      .mockResolvedValueOnce({
        kind: 'detail',
        reversal,
        evaluatedAt: grant.grantedAt,
        outstandingRuleCount: 2,
        outstandingPoints: 12,
      })
      .mockResolvedValueOnce(last)
      .mockResolvedValueOnce(initial);
    render(await page(first));
    const region = screen.getByRole('region', { name });
    expect(region).toHaveAttribute('dir', 'rtl');
    expect(region).toHaveTextContent('درخواست در دست بررسی به معنی کسر امتیاز نیست');
    expect(read).not.toHaveBeenCalled();
    await click(open);
    expect(await history().findAllByRole('listitem')).toHaveLength(5);
    await click(next);
    expect(await history().findByRole('alert')).toHaveTextContent('دریافت اطلاعات برگشت ممکن نشد');
    expect(history().queryByRole('list')).toBeNull();
    await click('تلاش دوباره');
    expect(await history().findByText('خرید ۶')).toBeVisible();
    expect(history().getAllByText('درخواست برگشت در دست بررسی است.')).toHaveLength(2);
    expect(history().queryByRole('button', { name: next })).toBeNull();
    expect(region.querySelector('time')).toHaveAttribute('datetime', grant.grantedAt);
    expect(region.innerHTML).not.toMatch(/pending-posted|pending-evaluation|pending-next/);
    expect(region).not.toHaveTextContent(/امتیاز باقی‌مانده|برگشت بخشی|برگشت کل|−/);
    await click('جزئیات پاداش‌های خرید ۶');
    expect(await history().findByText('۱۵ امتیاز')).toBeVisible();
    expect(region).toHaveTextContent('پیش از هرگونه کسر');
    expect(region).not.toHaveTextContent(/امتیاز باقی‌مانده|رزرو شده|−/);
    await click(back);
    await click('بررسی خرید ۷');
    expect(
      await history().findByText(/۱۲ امتیاز رزرو شده و در موجودی شما محاسبه نشده است/),
    ).toBeVisible();
    expect(region).toHaveTextContent('۲ قاعدهٔ امتیازدهی');
    expect(region).not.toHaveTextContent(/۱۵ امتیاز|امتیاز باقی‌مانده|−/);
    expect(window.location.href).not.toMatch(/pending-posted|pending-evaluation|pending-next/);
    await click(back);
    await click('صفحهٔ قبلی برگشت‌ها');
    expect(await history().findAllByRole('listitem')).toHaveLength(5);
    const start = read.mock.calls[0]?.[1];
    expect(read.mock.calls.map(([, ref]) => ref)).toEqual([
      start,
      'pending-next',
      'pending-next',
      'pending-posted',
      'pending-next',
      'pending-evaluation',
      'pending-next',
      start,
    ]);
  });

  it('reloads a changed purchase and shows deductions only in its applied history', async () => {
    read
      .mockResolvedValueOnce(last)
      .mockResolvedValueOnce({ kind: 'changed' })
      .mockResolvedValueOnce({ kind: 'page', items: [] });
    const totals = { originalPoints: '11', compensationPoints: '-2', netPoints: '9' };
    jest.mocked(readPostedRefund).mockResolvedValueOnce({
      kind: 'page',
      items: [
        {
          reversal: { status: 'PARTIALLY_APPLIED', hasPendingCase: true },
          lookupRef: 'applied-source',
          totals,
          lines: [totals],
        },
      ],
    });
    render(await page(first));
    const region = screen.getByRole('region', { name });
    await click(open);
    await click('جزئیات پاداش‌های خرید ۱');
    expect(await history().findByRole('alert')).toHaveTextContent('وضعیت خرید تغییر کرده است');
    expect(history().queryByRole('list')).toBeNull();
    await click(back);
    expect(
      await history().findByText('خریدی با درخواست در دست بررسی و بدون برگشت ثبت‌شده پیدا نشد.'),
    ).toBeVisible();
    expect(region).not.toHaveTextContent(/امتیاز باقی‌مانده|درخواست برگشت در دست بررسی است|−/);
    const posted = within(screen.getByRole('region', { name: 'برگشت‌های خرید با امتیاز ثبت‌شده' }));
    fireEvent.click(posted.getByRole('button', { name: 'نمایش برگشت‌های خریدهای امتیازدار' }));
    expect(await posted.findByRole('listitem')).toHaveTextContent('امتیاز باقی‌مانده۹');
    expect(posted.getAllByText('−۲')).toHaveLength(1);
    expect(region).not.toHaveTextContent('−۲');
  });
});

describe('posted refund history', () => {
  const read = jest.mocked(readPostedRefund);
  const name = 'برگشت‌های خرید با امتیاز ثبت‌شده';
  const open = 'نمایش برگشت‌های خریدهای امتیازدار';
  const next = 'صفحهٔ بعدی برگشت‌ها';
  const back = 'بازگشت به فهرست برگشت‌ها';
  const reversal = { status: 'PARTIALLY_APPLIED', hasPendingCase: true } as const;
  const noOffset = { originalPoints: '11', compensationPoints: null, netPoints: '11' };
  const initial: PostedRefundResult = {
    kind: 'page',
    items: Array.from({ length: 5 }, (_, index) => ({
      reversal,
      lookupRef: 'posted-selection-' + index,
      totals: noOffset,
      lines: [noOffset],
    })),
    nextPage: 'posted-next',
  };
  const last: PostedRefundResult = {
    kind: 'page',
    items: [
      {
        reversal,
        lookupRef: 'older-posted',
        totals: { originalPoints: '16', compensationPoints: '-7', netPoints: '9' },
        lines: [
          { originalPoints: '5', compensationPoints: '-5', netPoints: '0' },
          { originalPoints: '11', compensationPoints: '-2', netPoints: '9' },
        ],
      },
    ],
  };
  const detail = {
    kind: 'detail',
    reversal,
    grants: [5, 11].map((points) => ({ points, grantedAt: grant.grantedAt })),
  } satisfies PostedRefundResult;

  beforeEach(() => {
    read.mockReset();
    jest.mocked(readUnpostedRefund).mockReset();
  });

  function history(): ReturnType<typeof within> {
    return within(screen.getByRole('region', { name }));
  }

  async function click(label: string): Promise<void> {
    fireEvent.click(await history().findByRole('button', { name: label }));
  }

  it('distinguishes a partial refund without offsets, retries the failed page and opens verified grants', async () => {
    read
      .mockResolvedValueOnce(initial)
      .mockResolvedValueOnce({ kind: 'unavailable' })
      .mockResolvedValueOnce(last)
      .mockResolvedValueOnce(detail)
      .mockResolvedValueOnce(last)
      .mockResolvedValueOnce(initial);
    render(await page(first));
    const region = screen.getByRole('region', { name });
    expect(region).toHaveAttribute('dir', 'rtl');
    expect(read).not.toHaveBeenCalled();
    await click(open);
    const rows = await history().findAllByRole('listitem');
    expect(rows).toHaveLength(5);
    expect(rows[0]).toHaveTextContent('برگشت بخشی از مبلغ تسویه');
    expect(rows[0]).toHaveTextContent('درخواست دیگری هم در دست بررسی است');
    expect(rows[0]).toHaveTextContent('کسری ثبت نشده است');
    expect(rows[0]).toHaveTextContent('امتیاز باقی‌مانده۱۱');
    await click(next);
    expect(await history().findByRole('alert')).toHaveTextContent('دریافت اطلاعات برگشت ممکن نشد');
    expect(history().queryByRole('list')).toBeNull();
    await click('تلاش دوباره');
    expect(await history().findByText('خرید ۶')).toBeVisible();
    expect(history().getAllByText('−۷')).toHaveLength(1);
    expect(history().getByText('−۵')).toBeVisible();
    expect(history().getByText('−۲')).toBeVisible();
    expect(history().queryByRole('button', { name: next })).toBeNull();
    await click('جزئیات پاداش‌های خرید ۶');
    expect(await history().findByText(/پیش از هرگونه کسر/)).toBeVisible();
    expect(history().getAllByRole('listitem')).toHaveLength(2);
    expect(history().getByText('۵ امتیاز')).toBeVisible();
    expect(history().getByText('۱۱ امتیاز')).toBeVisible();
    expect(history().queryByRole('button', { name: 'بررسی رسید کسر امتیاز' })).toBeNull();
    expect(region.querySelector('time')).toHaveAttribute('datetime', grant.grantedAt);
    expect(region).not.toHaveTextContent(/−۷|امتیاز رزرو|هنوز امتیازی/);
    expect(region.innerHTML).not.toContain('older-posted');
    expect(window.location.href).not.toContain('older-posted');
    await click(back);
    await click('صفحهٔ قبلی برگشت‌ها');
    expect(await history().findAllByRole('listitem')).toHaveLength(5);
    const start = read.mock.calls[0]?.[1];
    expect(read.mock.calls.map(([, ref]) => ref)).toEqual([
      start,
      'posted-next',
      'posted-next',
      'older-posted',
      'posted-next',
      start,
    ]);
    expect(readUnpostedRefund).not.toHaveBeenCalled();
    expect(screen.getByText('۱٬۲۳۴')).toBeVisible();
  });

  describe('posted purchase statement', () => {
    const statement = jest.mocked(readPostedRefundStatement);
    const show = 'مشاهدهٔ صورت‌حساب امتیاز این خرید';
    const resume = 'ادامهٔ بررسی صورت‌حساب این خرید';
    const refresh = 'به‌روزرسانی صورت‌حساب این خرید';
    const partial = { originalPoints: '16', compensationPoints: '-7', netPoints: '9' };
    const selection = {
      ...detail,
      receiptHandle: 'sealed-receipt',
      statementHandle: 'sealed-statement',
    };

    beforeEach(() => {
      statement.mockReset();
      jest.mocked(readPurchaseReceipt).mockReset();
    });

    async function showDetail(): Promise<void> {
      read.mockResolvedValueOnce(last).mockResolvedValueOnce(selection);
      render(await page(first));
      await click(open);
      await click('جزئیات پاداش‌های خرید ۱');
      expect(await history().findByText(/به‌تنهایی کسر امتیاز را تأیید نمی‌کند/)).toBeVisible();
      expect(statement).not.toHaveBeenCalled();
    }

    it('replaces partial points on read-only retry without implying receipt confirmation', async () => {
      statement
        .mockResolvedValueOnce({ kind: 'found', totals: partial })
        .mockRejectedValueOnce(new Error('offline'))
        .mockResolvedValueOnce({
          kind: 'found',
          totals: { originalPoints: '16', compensationPoints: '-16', netPoints: '0' },
        });
      await showDetail();
      await click(show);
      expect(await history().findByText('−۷')).toHaveAttribute('dir', 'ltr');
      expect(history().getByText('امتیاز خالص').nextElementSibling).toHaveTextContent('۹');
      expect(history().getByText(/قابل خرج یا تبدیل به اعتبار نیستند/)).toBeVisible();
      await click(refresh);
      expect(await history().findByRole('alert')).toHaveTextContent('دریافت صورت‌حساب ممکن نشد');
      expect(history().queryByText('امتیاز خالص')).toBeNull();
      expect(history().getByText('۱۱ امتیاز')).toBeVisible();
      await click(show);
      expect(await history().findByText('−۱۶')).toBeVisible();
      expect(history().getByText('امتیاز خالص').nextElementSibling).toHaveTextContent('۰');
      expect(history().queryByText(/کسر کامل امتیازهای این خرید/)).toBeNull();
      expect(readPurchaseReceipt).not.toHaveBeenCalled();
      expect(statement).toHaveBeenCalledTimes(3);
      expect(statement).toHaveBeenCalledWith(session, 'older-posted', selection.statementHandle);
      expect(screen.getByRole('region', { name }).innerHTML).not.toMatch(/sealed-|older-posted/);
      expect(window.location.href).not.toContain(selection.statementHandle);
    });

    it('shows only the latest evidence while keeping the receipt retry pinned', async () => {
      const receiptRef = 'b'.repeat(64);
      const lookup = jest.mocked(readPurchaseReceipt);
      lookup
        .mockResolvedValueOnce({ kind: 'confirmed', receiptRef, recheckRef: 'pinned' })
        .mockResolvedValueOnce({ kind: 'missing' });
      statement.mockResolvedValueOnce({ kind: 'found', totals: partial });
      await showDetail();
      await click('بررسی رسید کسر امتیاز');
      expect(await history().findByText(receiptRef)).toBeVisible();
      await click(show);
      expect(await history().findByText('−۷')).toBeVisible();
      expect(history().queryByText(receiptRef)).toBeNull();
      await click('بررسی دوبارهٔ رسید کسر امتیاز');
      expect(await history().findByText(/رسید تأییدشده‌ای پیدا نشد/)).toBeVisible();
      expect(history().queryByText('امتیاز خالص')).toBeNull();
      expect(lookup.mock.calls.map(([, ref]) => ref)).toEqual(['sealed-receipt', 'pinned']);
    });

    it('continues a bounded search after an outage, then restarts when evidence is missing', async () => {
      statement
        .mockResolvedValueOnce({ kind: 'more', recheckRef: 'next-search' })
        .mockResolvedValueOnce({ kind: 'unavailable' })
        .mockResolvedValueOnce({ kind: 'missing' })
        .mockResolvedValueOnce({ kind: 'found', totals: partial });
      await showDetail();
      await click(show);
      expect(await history().findByText(/بررسی سابقهٔ خرید هنوز کامل نشده است/)).toBeVisible();
      await click(resume);
      expect(await history().findByRole('alert')).toHaveTextContent('دریافت صورت‌حساب ممکن نشد');
      await click(resume);
      expect(await history().findByText(/صورت‌حساب این خرید پیدا نشد/)).toBeVisible();
      await click(show);
      expect(await history().findByText('−۷')).toBeVisible();
      expect(statement.mock.calls.map(([, , handle]) => handle)).toEqual([
        selection.statementHandle,
        'next-search',
        'next-search',
        selection.statementHandle,
      ]);
    });

    it.each(['invalid', 'forbidden'] as const)(
      'removes grants and previous totals on %s',
      async (kind) => {
        statement
          .mockResolvedValueOnce({ kind: 'found', totals: partial })
          .mockResolvedValueOnce({ kind });
        await showDetail();
        await click(show);
        await click(refresh);
        expect(await history().findByRole('alert')).toHaveTextContent(
          /صفحهٔ پاداش‌ها را دوباره باز کنید/,
        );
        expect(history().queryByText('۱۱ امتیاز')).toBeNull();
        expect(history().queryByText('امتیاز خالص')).toBeNull();
        expect(history().queryByRole('button', { name: 'بررسی رسید کسر امتیاز' })).toBeNull();
      },
    );

    it('blocks duplicate reads and ignores a late refusal after the detail is reopened', async () => {
      let finish!: (value: PurchaseReversalStatementResult) => void;
      statement.mockReturnValueOnce(
        new Promise((resolve) => {
          finish = resolve;
        }),
      );
      await showDetail();
      await click(show);
      const busy = await history().findByRole('button', { name: 'در حال دریافت صورت‌حساب…' });
      expect(busy).toBeDisabled();
      expect(history().getByRole('button', { name: 'بررسی رسید کسر امتیاز' })).toBeDisabled();
      fireEvent.click(busy);
      expect(statement).toHaveBeenCalledTimes(1);
      read
        .mockResolvedValueOnce(last)
        .mockResolvedValueOnce({ ...selection, statementHandle: 'fresh' });
      await click(back);
      await click('جزئیات پاداش‌های خرید ۱');
      expect(await history().findByRole('button', { name: show })).toBeEnabled();
      await act(async () => {
        finish({ kind: 'forbidden' });
      });
      expect(history().getByRole('button', { name: show })).toBeEnabled();
      expect(history().queryByRole('alert')).toBeNull();
    });
  });

  describe('single compensation receipt', () => {
    const lookup = jest.mocked(readPurchaseReceipt);
    const check = 'بررسی رسید کسر امتیاز';
    const retry = 'بررسی دوبارهٔ رسید کسر امتیاز';
    const receiptRef = 'c'.repeat(64);
    const confirmed = { kind: 'confirmed', receiptRef, recheckRef: 'pinned' } as const;
    const selection = 'sealed-posted-selection';
    const applied = { status: 'APPLIED', hasPendingCase: false } as const;
    const posted: PostedRefundResult = {
      kind: 'page',
      items: [
        {
          reversal: applied,
          lookupRef: 'applied-purchase',
          totals: { originalPoints: '16', compensationPoints: '-16', netPoints: '0' },
          lines: detail.grants.map(({ points }) => ({
            originalPoints: String(points),
            compensationPoints: String(-points),
            netPoints: '0',
          })),
        },
      ],
    };

    beforeEach(() => {
      lookup.mockReset();
    });

    async function showDetail(): Promise<void> {
      read
        .mockResolvedValueOnce(posted)
        .mockResolvedValueOnce({ ...detail, reversal: applied, receiptHandle: selection });
      render(await page(first));
      await click(open);
      await click('جزئیات پاداش‌های خرید ۱');
      expect(await history().findByText(/به‌تنهایی کسر امتیاز را تأیید نمی‌کند/)).toBeVisible();
    }

    it('checks only on request, pins a confirmed receipt and clears it with the grants on role loss', async () => {
      lookup.mockResolvedValueOnce(confirmed).mockResolvedValueOnce({ kind: 'forbidden' });
      await showDetail();
      const region = screen.getByRole('region', { name });
      expect(region.innerHTML).not.toContain(selection);
      expect(history().queryByRole('textbox')).toBeNull();
      expect(history().queryByText(receiptRef)).toBeNull();
      expect(history().queryByText(/کسر کامل امتیازهای این خرید/)).toBeNull();
      expect(lookup).not.toHaveBeenCalled();
      await click(check);
      expect(await history().findByText(receiptRef)).toHaveAttribute('dir', 'ltr');
      expect(history().getByText(/کسر کامل امتیازهای این خرید/)).toBeVisible();
      expect(history().getByText('۱۱ امتیاز')).toBeVisible();
      await click(retry);
      expect(await history().findByRole('alert')).toHaveTextContent('دسترسی به رسید');
      expect(history().queryByText(receiptRef)).toBeNull();
      expect(history().queryByRole('list')).toBeNull();
      expect(history().queryByRole('button', { name: retry })).toBeNull();
      expect(lookup.mock.calls.map(([, reference]) => reference)).toEqual([selection, 'pinned']);
      expect(window.location.href).not.toContain(selection);
    });

    it('keeps missing and unavailable evidence distinct and drops stale confirmation on retry', async () => {
      lookup
        .mockResolvedValueOnce({ kind: 'missing' })
        .mockResolvedValueOnce(confirmed)
        .mockResolvedValueOnce({ kind: 'unavailable' });
      await showDetail();
      await click(check);
      expect(await history().findByText(/رسید تأییدشده‌ای پیدا نشد/)).toBeVisible();
      expect(history().queryByText(/کسر کامل امتیازهای این خرید/)).toBeNull();
      await click(retry);
      expect(await history().findByText(receiptRef)).toBeVisible();
      await click(retry);
      expect(await history().findByRole('alert')).toHaveTextContent('تطبیق رسید');
      expect(history().queryByText(receiptRef)).toBeNull();
      expect(history().queryByText(/کسر کامل امتیازهای این خرید/)).toBeNull();
      expect(history().getByText('۵ امتیاز')).toBeVisible();
    });

    it('blocks duplicate checks and ignores a late receipt after leaving and reopening a detail', async () => {
      let finish!: (value: PurchaseReceiptResult) => void;
      lookup.mockReturnValueOnce(
        new Promise((resolve) => {
          finish = resolve;
        }),
      );
      await showDetail();
      await click(check);
      expect(await history().findByText('در حال بررسی رسید کسر امتیاز…')).toBeVisible();
      expect(history().getByRole('button', { name: retry })).toBeDisabled();
      await click(retry);
      expect(lookup).toHaveBeenCalledTimes(1);
      read.mockResolvedValueOnce(last).mockResolvedValueOnce({ ...detail, receiptHandle: 'fresh' });
      await click(back);
      await click('جزئیات پاداش‌های خرید ۱');
      expect(await history().findByRole('button', { name: check })).toBeEnabled();
      await act(async () => {
        finish(confirmed);
      });
      expect(history().queryByText(receiptRef)).toBeNull();
      expect(history().queryByText(/کسر کامل امتیازهای این خرید/)).toBeNull();
      lookup.mockResolvedValueOnce({ kind: 'missing' });
      await click(check);
      expect(await history().findByText(/رسید تأییدشده‌ای پیدا نشد/)).toBeVisible();
      expect(lookup.mock.calls.map(([, reference]) => reference)).toEqual([selection, 'fresh']);
    });
  });

  it('drops a changed grant selection and rechecks the list before showing anything else', async () => {
    read
      .mockResolvedValueOnce(last)
      .mockResolvedValueOnce({ kind: 'changed' })
      .mockResolvedValueOnce({ kind: 'page', items: [] });
    render(await page(first));
    await click(open);
    await click('جزئیات پاداش‌های خرید ۱');
    expect(await history().findByRole('alert')).toHaveTextContent('اطلاعات خرید تغییر کرده است');
    expect(history().queryByRole('listitem')).toBeNull();
    await click(back);
    expect(
      await history().findByText('برگشتی برای خریدهای دارای امتیاز ثبت‌شده پیدا نشد.'),
    ).toBeVisible();
    expect(read).toHaveBeenCalledTimes(3);
  });

  it('discards late grant detail when another personal owner opens the same tenant', async () => {
    let finish!: (value: PostedRefundResult) => void;
    read.mockResolvedValueOnce(last).mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const { rerender } = render(await page(first));
    await click(open);
    await click('جزئیات پاداش‌های خرید ۱');
    await history().findByText('در حال بررسی برگشت‌ها…');
    rerender(
      await page(first, {
        ...session,
        accessToken: actingAccessToken('ORG-A', ['DRIVER'], { sub: 'subject', rasta_uid: 'USR-B' }),
      }),
    );
    await act(async () => {
      finish(detail);
    });
    expect(history().getByRole('button', { name: open })).toBeVisible();
    expect(history().queryByRole('status')).toBeNull();
    expect(history().queryByRole('listitem')).toBeNull();
    expect(read).toHaveBeenCalledTimes(2);
  });
});

describe('unposted refund history', () => {
  const read = jest.mocked(readUnpostedRefund);
  const name = 'برگشت‌های خرید پیش از ثبت امتیاز';
  const open = 'نمایش سابقهٔ برگشت‌ها';
  const back = 'بازگشت به فهرست برگشت‌ها';
  const retry = 'تلاش دوباره';
  const next = 'صفحهٔ بعدی برگشت‌ها';
  const previous = 'صفحهٔ قبلی برگشت‌ها';
  const row = {
    evaluatedAt: grant.grantedAt,
    reversal: { status: 'PARTIALLY_APPLIED', hasPendingCase: true },
  } as const;
  const initial: UnpostedRefundResult = {
    kind: 'page',
    items: Array.from({ length: 5 }, (_, index) => ({
      ...row,
      lookupRef: 'initial-selection-' + (index + 1),
    })),
    nextPage: 'next-page',
  };
  const older = {
    evaluatedAt: '2026-03-03T08:00:00.000Z',
    reversal: { status: 'APPLIED', hasPendingCase: false },
  } as const;
  const last = { kind: 'page' as const, items: [{ ...older, lookupRef: 'older-selection' }] };
  const detail = {
    kind: 'detail' as const,
    ...older,
    outstandingRuleCount: 2,
    outstandingPoints: 12,
  };

  beforeEach(() => {
    read.mockReset();
  });

  function history(): ReturnType<typeof within> {
    return within(screen.getByRole('region', { name }));
  }

  async function click(label: string): Promise<void> {
    fireEvent.click(await history().findByRole('button', { name: label }));
  }

  it('browses and rechecks pages, shows the chosen purchase and keeps reservations outside balances', async () => {
    read
      .mockResolvedValueOnce(initial)
      .mockResolvedValueOnce(last)
      .mockResolvedValueOnce(detail)
      .mockResolvedValueOnce(last)
      .mockResolvedValueOnce(initial);
    render(await page(first));
    const region = screen.getByRole('region', { name });
    expect(region).toHaveAttribute('dir', 'rtl');
    expect(region).toHaveTextContent('برگشت تسویه به معنی کسر امتیاز یا تغییر موجودی نیست');
    expect(read).not.toHaveBeenCalled();
    await click(open);
    const rows = await history().findAllByRole('listitem');
    expect(rows).toHaveLength(5);
    const item = rows[0];
    expect(item).toHaveTextContent('برگشت بخشی از مبلغ تسویه');
    expect(item).toHaveTextContent('درخواست دیگری هم در دست بررسی است');
    expect(item?.querySelector('time')).toHaveAttribute('datetime', row.evaluatedAt);
    expect(history().queryByRole('button', { name: previous })).toBeNull();
    await click(next);
    expect(await history().findByRole('listitem')).toHaveTextContent('برگشت کل مبلغ تسویه');
    expect(history().queryByRole('button', { name: next })).toBeNull();
    await click('بررسی خرید ۶');
    expect(await history().findByText(/۱۲ امتیاز رزرو شده/)).toHaveTextContent(
      'در موجودی شما محاسبه نشده است',
    );
    expect(history().getByRole('status')).toHaveTextContent('هنوز امتیازی ثبت نشده است');
    expect(region.querySelector('time')).toHaveAttribute('datetime', older.evaluatedAt);
    expect(region).not.toHaveTextContent('درخواست دیگری');
    expect(region.innerHTML).not.toContain('older-selection');
    expect(window.location.href).not.toContain('older-selection');
    expect(screen.getByText('کل امتیازهای کسب‌شده از خرید').nextElementSibling).toHaveTextContent(
      '۲۲۵',
    );
    expect(screen.getByText('۱٬۲۳۴')).toBeVisible();
    await click(back);
    await click(previous);
    expect(await history().findAllByRole('listitem')).toHaveLength(5);
    expect(history().getAllByRole('listitem')[0]).toHaveTextContent('برگشت بخشی از مبلغ تسویه');
    const start = read.mock.calls[0]?.[1];
    expect(read.mock.calls.map(([, ref]) => ref)).toEqual([
      start,
      'next-page',
      'older-selection',
      'next-page',
      start,
    ]);
  });

  it('retries failed reads, clears changed evidence and distinguishes empty history from missing points', async () => {
    read
      .mockRejectedValueOnce(new Error('private-error'))
      .mockResolvedValueOnce(initial)
      .mockResolvedValueOnce({ kind: 'unavailable' })
      .mockResolvedValueOnce({ kind: 'changed' })
      .mockResolvedValueOnce({ kind: 'page', items: [] })
      .mockResolvedValueOnce(initial)
      .mockResolvedValueOnce({ kind: 'detail', ...row, outstandingRuleCount: 1 });
    render(await page(first));
    await click(open);
    expect(await history().findByRole('alert')).toHaveTextContent('دریافت اطلاعات برگشت ممکن نشد');
    expect(document.body).not.toHaveTextContent('private-error');
    await click(retry);
    await click('بررسی خرید ۱');
    expect(await history().findByRole('alert')).toHaveTextContent('دریافت اطلاعات برگشت ممکن نشد');
    expect(history().queryByRole('listitem')).toBeNull();
    await click(retry);
    expect(await history().findByRole('alert')).toHaveTextContent('اطلاعات خرید تغییر کرده است');
    expect(read.mock.calls.slice(2, 4).map(([, ref]) => ref)).toEqual([
      'initial-selection-1',
      'initial-selection-1',
    ]);
    await click(back);
    expect(await history().findByText(/برگشتی برای خریدهای بدون امتیاز/)).toBeVisible();
    expect(history().queryByRole('button', { name: next })).toBeNull();
    await click('به‌روزرسانی فهرست برگشت‌ها');
    await click('بررسی خرید ۱');
    expect(await history().findByText('مقدار امتیاز رزروشده نامشخص است.')).toBeVisible();
    expect(history().getByRole('status')).not.toHaveTextContent('۰ امتیاز');
  });

  it('recovers from expired and newly empty later pages without keeping old rows', async () => {
    read
      .mockResolvedValueOnce(initial)
      .mockResolvedValueOnce({ kind: 'stale' })
      .mockResolvedValueOnce(initial)
      .mockResolvedValueOnce({ kind: 'page', items: [] })
      .mockResolvedValueOnce(initial);
    render(await page(first));
    await click(open);
    await click(next);
    expect(await history().findByRole('alert')).toHaveTextContent('فهرست دیگر معتبر نیست');
    await click('شروع از صفحهٔ اول');
    await click(next);
    expect(await history().findByText('در این صفحه برگشتی پیدا نشد.')).toBeVisible();
    await click(previous);
    expect(await history().findAllByRole('listitem')).toHaveLength(5);
  });

  it('clears rows before a tenant switch can submit an earlier selection', async () => {
    read.mockResolvedValueOnce(initial);
    render(await page(first));
    await click(open);
    expect(await history().findAllByRole('listitem')).toHaveLength(5);
    jest.mocked(currentSession).mockResolvedValueOnce({
      ...session,
      organizationId: 'ORG-B',
      accessToken: actingAccessToken('ORG-B', ['DRIVER'], { sub: 'subject', rasta_uid: 'USR-A' }),
    });
    await click('بررسی خرید ۱');
    expect(await history().findByRole('alert')).toHaveTextContent(
      'دسترسی به سابقهٔ خرید تأیید نشد',
    );
    expect(history().queryByRole('listitem')).toBeNull();
    expect(history().queryByRole('button', { name: back })).toBeNull();
    expect(read).toHaveBeenCalledTimes(1);
  });

  it.each(['close', 'owner'])('ignores a late result after %s changes the view', async (change) => {
    let finish!: (value: UnpostedRefundResult) => void;
    read.mockResolvedValueOnce(initial).mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const { rerender } = render(await page(first));
    await click(open);
    await click('بررسی خرید ۱');
    await history().findByText('در حال بررسی برگشت‌ها…');
    expect(read).toHaveBeenCalledTimes(2);
    if (change === 'close') {
      await click('بستن سابقهٔ برگشت‌ها');
    } else {
      rerender(
        await page(first, {
          ...session,
          accessToken: actingAccessToken('ORG-A', ['DRIVER'], {
            sub: 'subject',
            rasta_uid: 'USR-B',
          }),
        }),
      );
    }
    await act(async () => {
      finish(detail);
    });
    expect(history().getByRole('button', { name: open })).toBeVisible();
    expect(history().queryByRole('status')).toBeNull();
  });
});

describe('private reversal investigation', () => {
  const lookup = jest.mocked(lookupPurchaseReversal);
  const batch = jest.mocked(lookupPurchaseReversals);
  const details = jest.mocked(lookupPurchaseReversalDetails);
  beforeEach(() => {
    lookup.mockReset();
    batch.mockReset();
    details.mockReset();
  });
  const reference = 'SRV_' + '1'.repeat(26);
  const sibling = 'SRV_' + '2'.repeat(26);
  const unposted: PurchaseReversalResult = {
    kind: 'unposted',
    reversal: { status: 'APPLIED', hasPendingCase: false },
  };
  const snapshot: PurchaseReversalResult = {
    kind: 'found',
    detailRef: 'sealed-award',
    reversal: { status: 'PARTIALLY_APPLIED', hasPendingCase: true },
    totals: { originalPoints: '16', compensationPoints: '-7', netPoints: '9' },
    lines: [
      { originalPoints: '5', compensationPoints: '-5', netPoints: '0' },
      { originalPoints: '11', compensationPoints: '-2', netPoints: '9' },
    ],
  };

  function groupForm(): {
    form: HTMLFormElement;
    input: HTMLTextAreaElement;
    view: ReturnType<typeof within>;
  } {
    fireEvent.click(screen.getByText('بررسی گروهی برگشت‌ها'));
    const input = screen.getByRole<HTMLTextAreaElement>('textbox', {
      name: 'شناسه‌های برگشت تسویه',
    });
    const { form } = input;
    if (!form) throw new Error('Missing group lookup form');
    return { form, input, view: within(form) };
  }

  function expectPrivateBatch(form: HTMLFormElement, ids: string, references: string[]): void {
    for (const value of [...ids.split('\n'), ...references]) {
      expect(form.innerHTML).not.toContain(value);
      expect(window.location.href).not.toContain(value);
    }
  }

  it('keeps mixed results in entry order and retries only checked positions with opaque selections', async () => {
    const ids = [reference, sibling, 'SRV_' + '3'.repeat(26), 'SRV_' + '4'.repeat(26)].join('\n');
    const references = ['sealed-first', 'sealed-second', 'sealed-third', 'sealed-fourth'];
    batch
      .mockResolvedValueOnce({
        kind: 'batch',
        references,
        items: [{ kind: 'pending', hasGrant: true }, snapshot, { kind: 'missing' }, unposted],
      })
      .mockRejectedValueOnce(new Error(reference))
      .mockResolvedValueOnce({
        kind: 'batch',
        items: [unposted, { kind: 'pending', hasGrant: false }],
      });
    render(await page(first));
    const { form, input, view } = groupForm();
    expect(form).toHaveAttribute('method', 'post');
    expect(input).toHaveAttribute('dir', 'ltr');
    expect(input).toHaveAttribute('autocomplete', 'off');
    fireEvent.change(input, { target: { value: ids } });
    fireEvent.submit(form);
    expect(await view.findByText('−۷')).toBeVisible();
    expect(view.queryByRole('textbox')).toBeNull();
    const results = (): (HTMLElement | null)[] =>
      view
        .getAllByRole('heading', { level: 3 })
        .map((heading: HTMLElement) => heading.closest('li'));
    const initial = results();
    expect(view.getByRole('heading', { level: 4 })).toHaveTextContent('جمع امتیاز همین خرید');
    expect(initial[0]).toHaveTextContent(/نتیجهٔ برگشت ۱.*در دست بررسی است.*امتیاز ثبت شده است/);
    expect(initial[1]).toHaveTextContent(/نتیجهٔ برگشت ۲.*−۷/);
    expect(initial[2]).toHaveTextContent(/نتیجهٔ برگشت ۳.*برگشت تأییدشده‌ای پیدا نشد/);
    expect(initial[3]).toHaveTextContent(/نتیجهٔ برگشت ۴.*برگشت کل مبلغ تسویه/);
    expectPrivateBatch(form, ids, references);
    fireEvent.click(view.getByRole('checkbox', { name: 'برگشت ۲' }));
    fireEvent.click(view.getByRole('checkbox', { name: 'برگشت ۳' }));
    expect(view.queryByRole('heading')).toBeNull();
    fireEvent.submit(form);
    expect(await view.findByRole('alert')).toHaveTextContent('دریافت اطلاعات برگشت ممکن نشد');
    expectPrivateBatch(form, ids, references);
    expect(form).not.toHaveTextContent('−۷');
    fireEvent.click(view.getByRole('button', { name: 'تلاش دوباره برای بررسی گروهی' }));
    await view.findByText('نتیجهٔ برگشت ۴');
    const retry = results();
    expect(retry).toHaveLength(2);
    expect(retry[0]).toHaveTextContent(/نتیجهٔ برگشت ۱.*برگشت کل مبلغ تسویه/);
    expect(retry[1]).toHaveTextContent(/نتیجهٔ برگشت ۴.*هنوز امتیازی برای آن ثبت نشده است/);
    const selected = { references: ['sealed-first', 'sealed-fourth'] };
    expect(batch.mock.calls).toEqual([
      [session, { ids }],
      [session, selected],
      [session, selected],
    ]);
    expectPrivateBatch(form, ids, references);
    expect(form).not.toHaveTextContent('−۷');
  });

  it('discards the entire prior snapshot and its selections on denied access', async () => {
    batch
      .mockResolvedValueOnce({ kind: 'batch', references: ['sealed-first'], items: [snapshot] })
      .mockResolvedValueOnce({ kind: 'forbidden' });
    render(await page(first));
    const { input, form, view } = groupForm();
    fireEvent.change(input, { target: { value: reference } });
    fireEvent.submit(form);
    expect(await view.findByText('−۷')).toBeVisible();
    fireEvent.submit(form);
    expect(view.queryByRole('status')).toBeNull();
    expect(await view.findByRole('alert')).toHaveTextContent('دسترسی به سابقهٔ خرید تأیید نشد');
    expect(view.queryByRole('checkbox')).toBeNull();
    expectPrivateBatch(form, reference, ['sealed-first']);
    expect(form).not.toHaveTextContent('−۷');
    fireEvent.submit(form);
    expect(batch).toHaveBeenCalledTimes(2);
    fireEvent.click(view.getByRole('button', { name: 'پاک کردن شناسه‌ها و نتایج' }));
    expect(view.getByRole('textbox')).toHaveValue('');
    expect(view.queryByRole('alert')).toBeNull();
  });

  it('requires fresh input after a selection expires and forgets the previous result', async () => {
    batch
      .mockResolvedValueOnce({ kind: 'batch', references: ['sealed-first'], items: [snapshot] })
      .mockResolvedValueOnce({ kind: 'invalid' });
    render(await page(first));
    const { input, form, view } = groupForm();
    fireEvent.change(input, { target: { value: reference } });
    fireEvent.submit(form);
    expect(await view.findByText('−۷')).toBeVisible();
    fireEvent.submit(form);
    expect(await view.findByRole('alert')).toHaveTextContent('این انتخاب‌ها دیگر معتبر نیستند');
    expect(view.getByRole('textbox')).toHaveValue('');
    expect(view.queryByRole('checkbox')).toBeNull();
    expect(form).not.toHaveTextContent('−۷');
    expectPrivateBatch(form, reference, ['sealed-first']);
  });

  it('retires outstanding results on a selection change or reset, even after reselecting', async () => {
    let finish!: (value: PurchaseReversalsResult) => void;
    batch
      .mockResolvedValueOnce({ kind: 'unavailable', references: ['sealed-first'] })
      .mockImplementation(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      );
    render(await page(first));
    const { input, form, view } = groupForm();
    fireEvent.change(input, { target: { value: reference } });
    fireEvent.submit(form);
    const checkbox = await view.findByRole('checkbox');
    expect(view.queryByRole('textbox')).toBeNull();
    expect(view.getByRole('alert')).toHaveTextContent('دریافت اطلاعات برگشت ممکن نشد');
    for (const change of ['selection', 'reset']) {
      await act(async () => {
        fireEvent.submit(form);
      });
      expect(form).toHaveAttribute('aria-busy', 'true');
      if (change === 'selection') {
        fireEvent.click(checkbox);
        expect(view.getByRole('button', { name: 'بررسی دوبارهٔ انتخاب‌ها' })).toBeDisabled();
        fireEvent.submit(form);
        fireEvent.click(checkbox);
      } else {
        fireEvent.click(view.getByRole('button', { name: 'پاک کردن شناسه‌ها و نتایج' }));
        expect(view.getByRole('textbox')).toHaveValue('');
      }
      await act(async () => {
        finish({ kind: 'batch', items: [snapshot] });
      });
      expect(form).toHaveAttribute('aria-busy', 'false');
      expect(view.queryByRole('status')).toBeNull();
      expect(view.queryByRole('alert')).toBeNull();
    }
    expect(batch).toHaveBeenCalledTimes(3);
  });

  function investigation(): {
    form: HTMLFormElement;
    input: HTMLInputElement;
    view: ReturnType<typeof within>;
  } {
    const input = screen.getByRole<HTMLInputElement>('textbox', { name: 'شناسهٔ برگشت تسویه' });
    const { form } = input;
    if (!form) throw new Error('Missing reversal form');
    return { form, input, view: within(form) };
  }

  describe('receipts for the manual selection', () => {
    const read = jest.mocked(readPurchaseReversalReceipts);
    const settled = {
      ...snapshot,
      reversal: { status: 'APPLIED', hasPendingCase: false },
    } as const;
    const start = 'بررسی رسید کسر امتیاز برگشت‌ها';
    const retry = 'بررسی دوبارهٔ رسید برگشت‌ها';
    const missing = 'برای این برگشت رسید کسر کامل امتیاز تأیید نشد.';
    const receipt = 'f'.repeat(64);
    const receiptHandle = 'sealed-reversal-selection';
    const confirmed = { kind: 'batch', receipts: [receipt], recheckRef: 'sealed-retry' } as const;
    beforeEach(() => {
      read.mockReset();
    });

    it('places receipts beside the correct reversal and clears stale evidence before retrying', async () => {
      const ids = [
        reference,
        sibling,
        'SRV_' + '3'.repeat(26),
        'SRV_' + '4'.repeat(26),
        'SRV_' + '5'.repeat(26),
      ].join('\n');
      const references = ids.split('\n').map((_, i) => 'sealed-slot-' + i);
      batch.mockResolvedValueOnce({
        kind: 'batch',
        references,
        receiptHandle,
        items: [{ kind: 'pending', hasGrant: true }, settled, snapshot, unposted, settled],
      });
      read
        .mockResolvedValueOnce({ ...confirmed, receipts: [null, receipt] })
        .mockRejectedValueOnce(new Error(reference))
        .mockResolvedValueOnce({ ...confirmed, receipts: [receipt, null] })
        .mockResolvedValueOnce({ kind: 'forbidden' });
      render(await page(first));
      const { form, input, view } = groupForm();
      fireEvent.change(input, { target: { value: ids } });
      fireEvent.submit(form);
      const button = await view.findByRole('button', { name: start });
      expect(button).toHaveAttribute('type', 'button');
      expect(read).not.toHaveBeenCalled();
      fireEvent.click(button);
      expect(await view.findByText(receipt)).toHaveAttribute('dir', 'ltr');
      expect(view.getByText(receipt).closest('li')).toHaveTextContent('نتیجهٔ برگشت ۵');
      expect(view.getByText(missing).closest('li')).toHaveTextContent('نتیجهٔ برگشت ۲');
      expect(view.getByText('نتیجهٔ برگشت ۱').closest('li')).toHaveTextContent('در دست بررسی است');
      expect(view.getByText('نتیجهٔ برگشت ۳').closest('li')).toHaveTextContent('−۷');
      expectPrivateBatch(form, ids, [...references, receiptHandle, confirmed.recheckRef]);
      fireEvent.click(view.getByRole('button', { name: retry }));
      expect(await view.findByRole('alert')).toHaveTextContent('تطبیق رسیدهای این نوبت ممکن نشد');
      expect(form).not.toHaveTextContent(receipt);
      expect(form).not.toHaveTextContent(missing);
      fireEvent.click(view.getByRole('button', { name: retry }));
      expect((await view.findByText(receipt)).closest('li')).toHaveTextContent('نتیجهٔ برگشت ۲');
      expect(view.getByText(missing).closest('li')).toHaveTextContent('نتیجهٔ برگشت ۵');
      fireEvent.click(view.getByRole('button', { name: retry }));
      expect(await view.findByRole('alert')).toHaveTextContent('دسترسی به سابقهٔ خرید تأیید نشد');
      expect(form).not.toHaveTextContent(/−۷|نتیجهٔ برگشت/);
      expect(form).not.toHaveTextContent(receipt);
      expect(view.queryByRole('checkbox')).toBeNull();
      expect(read.mock.calls).toEqual([
        [session, receiptHandle],
        [session, confirmed.recheckRef],
        [session, confirmed.recheckRef],
        [session, confirmed.recheckRef],
      ]);
      expect(batch).toHaveBeenCalledTimes(1);
      expect(details).not.toHaveBeenCalled();
    });

    it('continues a private single lookup and retires it if the input changes during retry', async () => {
      let finish!: (value: PurchaseReceiptsResult) => void;
      lookup.mockResolvedValueOnce({ ...settled, receiptHandle });
      read
        .mockResolvedValueOnce({ kind: 'more', recheckRef: 'sealed-next' })
        .mockResolvedValueOnce({ ...confirmed, receipts: [null] })
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              finish = resolve;
            }),
        );
      render(await page(first));
      const { form, input, view } = investigation();
      fireEvent.change(input, { target: { value: reference } });
      fireEvent.submit(form);
      fireEvent.click(await view.findByRole('button', { name: start }));
      fireEvent.click(await view.findByRole('button', { name: 'ادامهٔ بررسی رسید برگشت‌ها' }));
      expect(await view.findByText(missing)).toBeVisible();
      expect(form).not.toHaveTextContent('−۷');
      expect(form).not.toHaveTextContent('تطبیق داده شد');
      await act(async () => {
        fireEvent.click(view.getByRole('button', { name: retry }));
      });
      expect(view.getByRole('button', { name: 'در حال بررسی رسید برگشت‌ها…' })).toBeDisabled();
      fireEvent.change(input, { target: { value: sibling } });
      await act(async () => {
        finish({ ...confirmed, receipts: [receipt] });
      });
      expect(form).not.toHaveTextContent(receipt);
      expect(form).not.toHaveTextContent(missing);
      expect(view.queryByRole('button', { name: retry })).toBeNull();
      expect(read.mock.calls).toEqual([
        [session, receiptHandle],
        [session, 'sealed-next'],
        [session, confirmed.recheckRef],
      ]);
      expect(lookup).toHaveBeenCalledTimes(1);
    });
  });

  describe('details of posted awards', () => {
    const open = 'نمایش جزئیات پاداش خرید';
    const recheck = 'بررسی دوبارهٔ جزئیات پاداش خرید';
    const fresh = {
      kind: 'found',
      reversal: { status: 'APPLIED', hasPendingCase: false },
      outstandingRuleCount: 1,
      outstandingPoints: 8,
      totals: { originalPoints: '16', compensationPoints: '-16', netPoints: '0' },
      grants: [5, 11].map((points) => ({
        points,
        grantedAt: '2026-04-04T10:00:00.000Z',
        matchesEvaluation: true as const,
        matchesReservationPoints: true as const,
        reservedPoints: points,
        line: {
          originalPoints: String(points),
          compensationPoints: String(-points),
          netPoints: '0',
        },
      })),
    } as const;
    const success: PurchaseReversalDetailsResult = { kind: 'batch', balance: 0, items: [fresh] };

    describe('statement for the posted purchase', () => {
      const read = jest.mocked(readPurchaseReversalStatement);
      const original = process.env.WEB_REWARDS_PURCHASE_STATEMENT_FIXTURE;
      const start = 'مشاهدهٔ صورت‌حساب امتیاز این خرید';
      const heading = 'صورت‌حساب آزمایشی امتیاز همین خرید';
      const refresh = 'به‌روزرسانی صورت‌حساب این خرید';
      const retry = 'تلاش دوباره برای دریافت صورت‌حساب این خرید';
      const statement = { kind: 'found', totals: fresh.totals } as const;

      beforeEach(() => {
        process.env.WEB_REWARDS_PURCHASE_STATEMENT_FIXTURE = 'true';
        read.mockReset();
      });
      afterEach(() => {
        if (original === undefined) delete process.env.WEB_REWARDS_PURCHASE_STATEMENT_FIXTURE;
        else process.env.WEB_REWARDS_PURCHASE_STATEMENT_FIXTURE = original;
      });

      it('shows the original, deduction and remainder only for the fresh read, clearing them on failure', async () => {
        lookup.mockResolvedValueOnce(snapshot);
        read
          .mockResolvedValueOnce({
            kind: 'found',
            totals: { originalPoints: '16', compensationPoints: '-7', netPoints: '9' },
          })
          .mockResolvedValueOnce(statement)
          .mockRejectedValueOnce(new Error(reference))
          .mockResolvedValueOnce({ kind: 'missing' })
          .mockResolvedValueOnce({ kind: 'forbidden' });
        render(await page(first));
        const { input, form, view } = investigation();
        fireEvent.change(input, { target: { value: reference } });
        fireEvent.submit(form);
        const button = await view.findByRole('button', { name: start });
        expect(button).toHaveAttribute('type', 'button');
        expect(read).not.toHaveBeenCalled();
        fireEvent.click(button);
        expect(view.queryByText('−۷')).toBeNull();
        const block = (await view.findByText(heading)).closest('[role="status"]');
        expect(block).toHaveTextContent(/امتیاز اولیه۱۶.*امتیاز کسرشده−۷.*امتیاز باقی‌مانده۹/);
        for (const value of ['۱۶', '−۷', '۹'])
          expect(view.getByText(value)).toHaveAttribute('dir', 'ltr');
        fireEvent.click(view.getByRole('button', { name: refresh }));
        expect(await view.findByText('−۱۶')).toHaveAttribute('dir', 'ltr');
        expect(form).toHaveTextContent(/امتیاز اولیه۱۶.*امتیاز کسرشده−۱۶.*امتیاز باقی‌مانده۰/);
        expect(view.queryByText('−۷')).toBeNull();
        fireEvent.click(view.getByRole('button', { name: refresh }));
        expect(await view.findByRole('alert')).toHaveTextContent(
          'دریافت صورت‌حساب امتیاز این خرید ممکن نشد',
        );
        expect(form).not.toHaveTextContent(/−۱۶|−۷|امتیاز باقی‌مانده/);
        fireEvent.click(view.getByRole('button', { name: retry }));
        await view.findByText('صورت‌حساب امتیاز این خرید تأیید نشد.');
        expectPrivateBatch(form, reference, [snapshot.detailRef]);
        fireEvent.click(view.getByRole('button', { name: retry }));
        await view.findByText(/دسترسی/);
        expect(input).toHaveValue('');
        expect(view.queryByRole('button', { name: retry })).toBeNull();
        expect(read.mock.calls).toEqual(Array(5).fill([session, snapshot.detailRef, undefined]));
        expect(lookup).toHaveBeenCalledTimes(1);
        expect(details).not.toHaveBeenCalled();
      });

      it('continues only the selected grant after a temporary failure and removes shared balances', async () => {
        const ids = [reference, sibling, 'SRV_' + '3'.repeat(26), 'SRV_' + '4'.repeat(26)].join(
          '\n',
        );
        const references = ids.split('\n').map((_, i) => 'sealed-slot-' + i);
        batch.mockResolvedValueOnce({
          kind: 'batch',
          references,
          items: [
            { kind: 'pending', hasGrant: true },
            snapshot,
            unposted,
            { ...snapshot, detailRef: 'shared-grant' },
          ],
        });
        details.mockResolvedValueOnce({ ...success, items: [fresh, { kind: 'same', index: 0 }] });
        read
          .mockResolvedValueOnce({ kind: 'more', recheckRef: 'private-page' })
          .mockResolvedValueOnce({ kind: 'unavailable' })
          .mockResolvedValueOnce(statement);
        render(await page(first));
        const { form, input, view } = groupForm();
        fireEvent.change(input, { target: { value: ids } });
        fireEvent.submit(form);
        fireEvent.click(await view.findByRole('button', { name: open }));
        await view.findByText('موجودی هنگام بررسی ۰ امتیاز');
        const button = view.getByRole('button', { name: start });
        expect(button.closest('li')).toHaveTextContent('نتیجهٔ برگشت ۲');
        fireEvent.click(button);
        fireEvent.click(
          await view.findByRole('button', { name: 'ادامهٔ بررسی صورت‌حساب این خرید' }),
        );
        expect(form).not.toHaveTextContent(/−۱۶|−۷|موجودی هنگام بررسی/);
        fireEvent.click(await view.findByRole('button', { name: retry }));
        expect((await view.findByText(heading)).closest('li')).toHaveTextContent('نتیجهٔ برگشت ۲');
        expect(view.getByText('−۱۶')).toBeVisible();
        expect(read.mock.calls).toEqual([
          [session, snapshot.detailRef, undefined],
          [session, snapshot.detailRef, 'private-page'],
          [session, snapshot.detailRef, 'private-page'],
        ]);
        expectPrivateBatch(form, ids, [
          ...references,
          snapshot.detailRef,
          'shared-grant',
          'private-page',
        ]);
      });

      it('retires a late statement and denial when the input changes to an unposted refund', async () => {
        const late: ((response: PurchaseReversalStatementResult) => void)[] = [];
        read.mockImplementation(() => new Promise((resolve) => late.push(resolve)));
        lookup
          .mockResolvedValueOnce(snapshot)
          .mockResolvedValueOnce({ ...snapshot, detailRef: 'second-ref' })
          .mockResolvedValueOnce(unposted);
        render(await page(first));
        const { input, form, view } = investigation();
        for (const value of [reference, sibling]) {
          fireEvent.change(input, { target: { value } });
          fireEvent.submit(form);
          fireEvent.click(await view.findByRole('button', { name: start }));
          expect(view.getByRole('button', { name: 'در حال بررسی صورت‌حساب…' })).toBeDisabled();
        }
        fireEvent.change(input, { target: { value: reference } });
        fireEvent.submit(form);
        await view.findByText(/هنوز امتیازی برای آن ثبت نشده است/);
        await act(async () => {
          late[1]!(statement);
          late[0]!({ kind: 'forbidden' });
        });
        expect(input).toHaveValue(reference);
        expect(view.queryByRole('button', { name: start })).toBeNull();
        expect(view.queryByRole('alert')).toBeNull();
        expect(form).not.toHaveTextContent(/−۱۶|−۷|امتیاز باقی‌مانده/);
      });

      it('hides the fixture read when disabled, even with a posted match', async () => {
        delete process.env.WEB_REWARDS_PURCHASE_STATEMENT_FIXTURE;
        lookup.mockResolvedValueOnce(snapshot);
        render(await page(first));
        const { input, form, view } = investigation();
        fireEvent.change(input, { target: { value: reference } });
        fireEvent.submit(form);
        await view.findByText('−۷');
        expect(view.queryByRole('button', { name: start })).toBeNull();
        expect(read).not.toHaveBeenCalled();
      });
    });

    it('replaces older offsets, separates reservations and retries only the sealed detail read', async () => {
      lookup.mockResolvedValueOnce(snapshot);
      details
        .mockResolvedValueOnce(success)
        .mockRejectedValueOnce(new Error(reference))
        .mockResolvedValueOnce({ kind: 'batch', items: [{ kind: 'missing' }] });
      render(await page(first));
      const { input, form, view } = investigation();
      fireEvent.change(input, { target: { value: reference } });
      fireEvent.submit(form);
      await view.findByText('−۷');
      fireEvent.click(view.getByRole('button', { name: open }));
      expect(view.queryByText('−۷')).toBeNull();
      expect(await view.findByText('موجودی هنگام بررسی ۰ امتیاز')).toBeVisible();
      expect(view.getByText('−۱۶')).toHaveAttribute('dir', 'ltr');
      expect(form).toHaveTextContent('برگشت کل مبلغ تسویه');
      expect(form).not.toHaveTextContent('درخواست دیگری');
      expect(form).toHaveTextContent(
        '۸ امتیاز برای ۱ قاعده رزرو شده و هنوز به موجودی اضافه نشده است.',
      );
      const [firstGrant, secondGrant] = view.getAllByRole('listitem');
      expect(firstGrant).toHaveTextContent(
        /ثبت‌شده۵ امتیاز.*امتیاز رزروشده۵.*امتیاز کسرشده−۵.*امتیاز باقی‌مانده۰/,
      );
      expect(secondGrant).toHaveTextContent(
        /ثبت‌شده۱۱ امتیاز.*امتیاز رزروشده۱۱.*امتیاز کسرشده−۱۱.*امتیاز باقی‌مانده۰/,
      );
      expect(form.querySelector('time')).toHaveAttribute('datetime', fresh.grants[0]!.grantedAt);
      expect(form.innerHTML).not.toContain(snapshot.detailRef);
      fireEvent.click(view.getByRole('button', { name: recheck }));
      expect(await view.findByRole('alert')).toHaveTextContent('دریافت جزئیات پاداش خرید ممکن نشد');
      expect(form).not.toHaveTextContent(/−۱۶|−۷|موجودی هنگام بررسی|امتیاز رزروشده/);
      expect(form).not.toHaveTextContent(reference);
      fireEvent.click(
        view.getByRole('button', { name: 'تلاش دوباره برای دریافت جزئیات پاداش خرید' }),
      );
      expect(await view.findByRole('status')).toHaveTextContent(
        'در این بررسی پاداشی برای این برگشت تأیید نشد',
      );
      expect(form).not.toHaveTextContent(/−۱۶|−۷|موجودی هنگام بررسی|جمع امتیاز/);
      expect(lookup).toHaveBeenCalledTimes(1);
      expect(details.mock.calls).toEqual(Array(3).fill([session, [snapshot.detailRef]]));
      expect(window.location.href).not.toContain(reference);
    });

    it('retains the original row numbers, skips pending evidence and shows each shared award only once', async () => {
      const ids = ['1', '2', '3', '4', '5'].map((digit) => 'SRV_' + digit.repeat(26)).join('\n');
      const references = ['one', 'two', 'three', 'four', 'five'].map((name) => 'sealed-' + name);
      const refs = [snapshot.detailRef, 'sealed-second-award', 'sealed-third-award'];
      batch.mockResolvedValueOnce({
        kind: 'batch',
        references,
        items: [
          { kind: 'pending', hasGrant: true },
          snapshot,
          unposted,
          { ...snapshot, detailRef: refs[1]! },
          { ...snapshot, detailRef: refs[2]! },
        ],
      });
      details
        .mockResolvedValueOnce({
          kind: 'batch',
          balance: 14,
          items: [fresh, { kind: 'missing' }, { kind: 'same', index: 0 }],
        })
        .mockResolvedValueOnce({ kind: 'forbidden' });
      render(await page(first));
      const { form, input, view } = groupForm();
      fireEvent.change(input, { target: { value: ids } });
      fireEvent.submit(form);
      fireEvent.click(await view.findByRole('button', { name: open }));
      await view.findByText('موجودی هنگام بررسی ۱۴ امتیاز');
      expect(details).toHaveBeenCalledWith(session, refs);
      expect(batch).toHaveBeenCalledTimes(1);
      expectPrivateBatch(form, ids, [...references, ...refs]);
      const rows = view
        .getAllByRole('heading', { level: 3 })
        .map((node: HTMLElement) => node.closest('li'));
      expect(rows).toHaveLength(5);
      expect(rows[0]).toHaveTextContent(/نتیجهٔ برگشت ۱.*در دست بررسی است/);
      expect(rows[1]).toHaveTextContent(/نتیجهٔ برگشت ۲.*−۱۶/);
      expect(rows[2]).toHaveTextContent(/نتیجهٔ برگشت ۳.*هنوز امتیازی/);
      expect(rows[3]).toHaveTextContent(/نتیجهٔ برگشت ۴.*پاداشی برای این برگشت تأیید نشد/);
      expect(rows[4]).toHaveTextContent(/نتیجهٔ برگشت ۵.*در نتیجهٔ برگشت ۲ آمده است/);
      expect(view.getAllByText('جمع امتیاز همین خرید')).toHaveLength(1);
      expect(view.queryByText('−۷')).toBeNull();
      fireEvent.click(view.getByRole('button', { name: recheck }));
      await view.findByRole('alert');
      expect(view.queryByRole('checkbox')).toBeNull();
      expect(view.queryByRole('heading')).toBeNull();
      expect(form).not.toHaveTextContent(/−۱۶|−۷|موجودی هنگام بررسی|هنوز امتیازی/);
      expectPrivateBatch(form, ids, [...references, ...refs]);
    });

    it('retires late results after edits or resets, including a denial for a previous selection', async () => {
      const late: ((response: PurchaseReversalDetailsResult) => void)[] = [];
      details.mockImplementation(() => new Promise((resolve) => late.push(resolve)));
      lookup
        .mockResolvedValueOnce(snapshot)
        .mockResolvedValueOnce({ ...snapshot, detailRef: 'new-ref' })
        .mockResolvedValueOnce(unposted);
      render(await page(first));
      const { input, form, view } = investigation();
      for (const value of [reference, sibling]) {
        fireEvent.change(input, { target: { value } });
        fireEvent.submit(form);
        fireEvent.click(await view.findByRole('button', { name: open }));
        expect(view.getByRole('button', { name: 'در حال دریافت جزئیات پاداش…' })).toBeDisabled();
        expect(view.queryByText('−۷')).toBeNull();
      }
      fireEvent.click(view.getByRole('button', { name: 'پاک کردن شناسه و نتیجه' }));
      fireEvent.change(input, { target: { value: reference } });
      fireEvent.submit(form);
      await view.findByText(/هنوز امتیازی برای آن ثبت نشده است/);
      await act(async () => {
        late[1]!(success);
        late[0]!({ kind: 'forbidden' });
      });
      expect(input).toHaveValue(reference);
      expect(view.queryByRole('button', { name: open })).toBeNull();
      expect(view.queryByRole('alert')).toBeNull();
      expect(form).not.toHaveTextContent(/−۱۶|−۷|موجودی هنگام بررسی/);
      expect(form).toHaveTextContent('هنوز امتیازی برای آن ثبت نشده است');
      expect(details.mock.calls).toEqual([
        [session, [snapshot.detailRef]],
        [session, ['new-ref']],
      ]);
    });
  });

  it('replaces shared offsets across references without changing gross totals or echoing IDs', async () => {
    lookup.mockResolvedValue(snapshot);
    render(await page(first));
    const { input, form, view } = investigation();
    expect(form).toHaveAttribute('method', 'post');
    expect(form).toHaveAttribute('dir', 'rtl');
    expect(input).toHaveAttribute('autocomplete', 'off');
    expect(input).toHaveAttribute('dir', 'ltr');
    for (const value of [reference, sibling]) {
      fireEvent.change(input, { target: { value } });
      expect(view.queryByRole('status')).toBeNull();
      fireEvent.submit(form);
      const result = await view.findByRole('status');
      expect(lookup).toHaveBeenLastCalledWith(session, value);
      expect(result).toHaveTextContent('برگشت بخشی از مبلغ تسویه');
      expect(result).toHaveTextContent('درخواست دیگری هم در دست بررسی است');
      expect(view.getByText('−۷')).toHaveAttribute('dir', 'ltr');
      expect(view.getByText('۱۶')).toBeVisible();
      const [firstGrant, secondGrant] = view.getAllByRole('listitem');
      expect(firstGrant).toHaveTextContent('−۵');
      expect(secondGrant).toHaveTextContent('−۲');
      expect(secondGrant).toHaveTextContent('۹');
      expect(document.body).not.toHaveTextContent(value);
      expect(window.location.href).not.toContain(value);
      expect(screen.getByText('کل امتیازهای کسب‌شده از خرید').nextElementSibling).toHaveTextContent(
        '۲۲۵',
      );
      expect(screen.getByText('۱٬۲۳۴')).toBeVisible();
    }
    fireEvent.click(view.getByRole('button', { name: 'پاک کردن شناسه و نتیجه' }));
    expect(input).toHaveValue('');
    expect(view.queryByRole('status')).toBeNull();
  });

  it('rechecks a pending reference before the first grant without inferring any deduction', async () => {
    lookup
      .mockResolvedValueOnce({ kind: 'pending', hasGrant: false })
      .mockResolvedValueOnce(unposted);
    render(await page(first));
    const { input, form, view } = investigation();
    fireEvent.change(input, { target: { value: reference } });
    fireEvent.submit(form);
    const result = await view.findByRole('status');
    expect(result).toHaveTextContent('درخواست برگشت با این شناسه در دست بررسی است');
    expect(result).toHaveTextContent('هنوز امتیازی برای آن ثبت نشده است');
    expect(result).not.toHaveTextContent(
      /برگشت بخشی|برگشت کل|درخواست دیگری|جمع امتیاز|کسر|[۰-۹0-9]/,
    );
    expect(input).toHaveValue(reference);
    fireEvent.click(view.getByRole('button', { name: 'بررسی دوبارهٔ برگشت' }));
    expect(await view.findByRole('status')).toHaveTextContent('برگشت کل مبلغ تسویه');
    expect(form).not.toHaveTextContent(/در دست بررسی|جمع امتیاز|کسر/);
    expect(lookup.mock.calls).toEqual([
      [session, reference],
      [session, reference],
    ]);
  });

  it('clears sibling amounts and rechecks the pending reference across an interrupted read', async () => {
    lookup
      .mockResolvedValueOnce(snapshot)
      .mockResolvedValueOnce({ kind: 'pending', hasGrant: true })
      .mockRejectedValueOnce(new Error(reference))
      .mockResolvedValueOnce({
        ...snapshot,
        reversal: { status: 'APPLIED', hasPendingCase: false },
      });
    render(await page(first));
    const { input, form, view } = investigation();
    fireEvent.change(input, { target: { value: sibling } });
    fireEvent.submit(form);
    await view.findByText('−۷');
    fireEvent.change(input, { target: { value: reference } });
    fireEvent.submit(form);
    const result = await view.findByRole('status');
    expect(result).toHaveTextContent('درخواست برگشت با این شناسه در دست بررسی است');
    expect(result).toHaveTextContent('برای این خرید امتیاز ثبت شده است');
    expect(result).not.toHaveTextContent(
      /برگشت بخشی|برگشت کل|درخواست دیگری|هنوز امتیازی|جمع امتیاز|کسر|[۰-۹0-9]/,
    );
    expect(view.queryByRole('list')).toBeNull();
    fireEvent.click(view.getByRole('button', { name: 'بررسی دوبارهٔ برگشت' }));
    expect(await view.findByRole('alert')).toHaveTextContent('دریافت اطلاعات برگشت ممکن نشد');
    expect(view.queryByRole('status')).toBeNull();
    expect(input).toHaveValue(reference);
    expect(form).not.toHaveTextContent(/جمع امتیاز|کسر|−۷|SRV_/);
    fireEvent.click(view.getByRole('button', { name: 'تلاش دوباره برای بررسی برگشت' }));
    expect(await view.findByRole('status')).toHaveTextContent('برگشت کل مبلغ تسویه');
    expect(view.getByText('−۷')).toBeVisible();
    expect(form).not.toHaveTextContent('در دست بررسی');
    expect(screen.getByText('۱٬۲۳۴')).toBeVisible();
    expect(document.body).not.toHaveTextContent(reference);
    expect(window.location.href).not.toContain(reference);
    expect(lookup.mock.calls).toEqual([
      [session, sibling],
      [session, reference],
      [session, reference],
      [session, reference],
    ]);
  });

  it('shows an evaluated reversal without point amounts and retries for newly posted grants', async () => {
    lookup
      .mockResolvedValueOnce({
        kind: 'unposted',
        reversal: { status: 'PARTIALLY_APPLIED', hasPendingCase: true },
      })
      .mockResolvedValueOnce({ kind: 'unavailable' })
      .mockResolvedValueOnce(snapshot);
    render(await page(first));
    const { input, form, view } = investigation();
    fireEvent.change(input, { target: { value: reference } });
    fireEvent.submit(form);
    const result = await view.findByRole('status');
    expect(result).toHaveTextContent('برگشت بخشی از مبلغ تسویه');
    expect(result).toHaveTextContent('درخواست دیگری هم در دست بررسی است');
    expect(result).toHaveTextContent('این خرید ارزیابی شده است');
    expect(result).toHaveTextContent('هنوز امتیازی برای آن ثبت نشده است');
    expect(result).not.toHaveTextContent(/جمع امتیاز|کسری ثبت نشده|امتیاز کسرشده|[۰-۹0-9]/);
    expect(view.queryByRole('list')).toBeNull();
    expect(screen.getByText('۱٬۲۳۴')).toBeVisible();
    fireEvent.click(view.getByRole('button', { name: 'بررسی دوبارهٔ برگشت' }));
    expect(await view.findByRole('alert')).toHaveTextContent('دریافت اطلاعات برگشت ممکن نشد');
    expect(view.queryByRole('status')).toBeNull();
    expect(input).toHaveValue(reference);
    fireEvent.click(view.getByRole('button', { name: 'تلاش دوباره برای بررسی برگشت' }));
    expect(await view.findByRole('status')).toHaveTextContent('جمع امتیاز همین خرید');
    expect(view.getByText('−۷')).toBeVisible();
    expect(form).not.toHaveTextContent('هنوز امتیازی');
    expect(lookup).toHaveBeenCalledTimes(3);
    expect(lookup).toHaveBeenLastCalledWith(session, reference);
    expect(document.body).not.toHaveTextContent(reference);
    expect(window.location.href).not.toContain(reference);
  });

  it('clears stale amounts on a failed refresh and retries without inferring an offset', async () => {
    const points = { originalPoints: '5', compensationPoints: null, netPoints: '5' };
    lookup
      .mockResolvedValueOnce(snapshot)
      .mockRejectedValueOnce(new Error(reference))
      .mockResolvedValueOnce({
        kind: 'found',
        detailRef: 'sealed-award',
        reversal: { status: 'APPLIED', hasPendingCase: false },
        totals: points,
        lines: [points],
      });
    render(await page(first));
    const { input, form, view } = investigation();
    fireEvent.change(input, { target: { value: reference } });
    fireEvent.submit(form);
    await view.findByText('−۷');
    fireEvent.click(view.getByRole('button', { name: 'بررسی دوبارهٔ برگشت' }));
    expect(view.queryByRole('status')).toBeNull();
    expect(await view.findByRole('alert')).toHaveTextContent('دریافت اطلاعات برگشت ممکن نشد');
    expect(form).not.toHaveTextContent(reference);
    expect(input).toHaveValue(reference);
    fireEvent.click(view.getByRole('button', { name: 'تلاش دوباره برای بررسی برگشت' }));
    expect(await view.findByRole('status')).toHaveTextContent('برگشت کل مبلغ تسویه');
    expect(view.getByText('کسری ثبت نشده است')).toBeVisible();
    expect(view.queryByText('−۷')).toBeNull();
    expect(view.queryByRole('list')).toBeNull();
  });

  it('ignores a late reply after an edit and a newer missing result', async () => {
    let finish!: (value: PurchaseReversalResult) => void;
    lookup
      .mockReturnValueOnce(
        new Promise((resolve) => {
          finish = resolve;
        }),
      )
      .mockResolvedValueOnce({ kind: 'missing' });
    render(await page(first));
    const { input, form, view } = investigation();
    fireEvent.change(input, { target: { value: reference } });
    fireEvent.submit(form);
    expect(view.getByRole('button', { name: 'در حال بررسی…' })).toBeDisabled();
    fireEvent.change(input, { target: { value: sibling } });
    fireEvent.submit(form);
    const error = await view.findByRole('alert');
    expect(error).toHaveTextContent('برگشت تأییدشده‌ای پیدا نشد');
    await act(async () => {
      finish(snapshot);
    });
    expect(error).toBeVisible();
    expect(view.queryByRole('status')).toBeNull();
    expect(form).not.toHaveTextContent(sibling);
  });

  it('discards the reference and result on a fresh page submission context', async () => {
    lookup.mockResolvedValueOnce(snapshot);
    const { rerender } = render(await page(first));
    const { input, form, view } = investigation();
    fireEvent.change(input, { target: { value: reference } });
    fireEvent.submit(form);
    await view.findByRole('status');
    rerender(await page(first));
    expect(investigation().input).toHaveValue('');
    expect(investigation().view.queryByRole('status')).toBeNull();
  });

  it('keeps the input through a transient session failure but clears it at sign-out', async () => {
    render(await page(first));
    const { input, form, view } = investigation();
    jest.mocked(currentSession).mockResolvedValueOnce(null).mockResolvedValueOnce(null);
    jest
      .mocked(missingSessionReason)
      .mockResolvedValueOnce('SESSION_UNAVAILABLE')
      .mockResolvedValueOnce('NO_SESSION');
    fireEvent.change(input, { target: { value: reference } });
    fireEvent.submit(form);
    await view.findByText(/نشست شما همین حالا در دسترس نیست/);
    expect(input).toHaveValue(reference);
    fireEvent.submit(form);
    await view.findByText(/نشست شما پایان یافته است/);
    expect(input).toHaveValue('');
    expect(lookup).not.toHaveBeenCalled();
  });

  it('clears the unposted result and private input when the session switches tenants', async () => {
    lookup.mockResolvedValueOnce(unposted);
    render(await page(first));
    const { input, form, view } = investigation();
    fireEvent.change(input, { target: { value: reference } });
    fireEvent.submit(form);
    const result = await view.findByRole('status');
    expect(result).toHaveTextContent('برگشت کل مبلغ تسویه');
    expect(result).not.toHaveTextContent('در دست بررسی');
    expect(result).toHaveTextContent('هنوز امتیازی برای آن ثبت نشده است');
    jest.mocked(currentSession).mockResolvedValueOnce({
      ...session,
      organizationId: 'ORG-B',
      accessToken: actingAccessToken('ORG-B', ['DRIVER'], { sub: 'subject', rasta_uid: 'USR-A' }),
    });
    fireEvent.submit(form);
    expect(await view.findByRole('alert')).toHaveTextContent('دسترسی به سابقهٔ خرید تأیید نشد');
    expect(view.queryByRole('status')).toBeNull();
    expect(input).toHaveValue('');
    expect(lookup).toHaveBeenCalledTimes(1);
  });

  it('retires an in-flight unposted result when the person changes within the tenant', async () => {
    let finish!: (value: PurchaseReversalResult) => void;
    lookup.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const { rerender } = render(await page(first));
    const { input, form, view } = investigation();
    fireEvent.change(input, { target: { value: reference } });
    await act(async () => {
      fireEvent.submit(form);
    });
    expect(lookup).toHaveBeenCalledWith(session, reference);
    expect(view.getByRole('button', { name: 'در حال بررسی…' })).toBeDisabled();
    rerender(
      await page(first, {
        ...session,
        subject: 'other',
        accessToken: actingAccessToken('ORG-A', ['DRIVER'], { sub: 'other', rasta_uid: 'USR-B' }),
      }),
    );
    await act(async () => {
      finish(unposted);
    });
    const current = investigation();
    expect(current.input).toHaveValue('');
    expect(current.view.queryByRole('status')).toBeNull();
    expect(current.view.queryByRole('alert')).toBeNull();
    expect(current.form).toHaveAttribute('aria-busy', 'false');
  });
});

const all = 'همهٔ خریدهای این صفحه';
function select(name: string, numbers: string[], summary: string): void {
  const button = screen.getByRole('button', { name });
  expect(button).toHaveAttribute('type', 'button');
  fireEvent.click(button);
  expect(button).toHaveAttribute('aria-pressed', 'true');
  expect(screen.queryAllByText(/^جمع امتیازهای خرید /).map((row) => row.textContent)).toEqual(
    numbers.map((number) => `جمع امتیازهای خرید ${number}`),
  );
  expect(screen.getByText(summary)).toBeVisible();
  expect(screen.getByText('کل امتیازهای کسب‌شده از خرید').nextElementSibling).toHaveTextContent(
    '۲۲۵',
  );
  expect(screen.getByText('۱٬۲۳۴')).toBeVisible();
}

describe('reviewed purchase receipts', () => {
  const original = process.env.WEB_REWARDS_PURCHASE_STATEMENT_FIXTURE;
  const lookup = jest.mocked(readPurchaseReceipts);
  const review = { ...first, receiptsHandle: 'private-selection' };
  const receipt = 'a'.repeat(64);
  const confirmed = {
    kind: 'batch' as const,
    receipts: [null, null, receipt, null, null],
    recheckRef: 'private-recheck',
  };
  const start = 'دریافت رسیدهای کسر امتیاز این نوبت';
  const retry = 'بررسی دوبارهٔ رسیدهای کسر امتیاز';
  const missing = 'برای این خرید رسید تأییدشده‌ای پیدا نشد.';
  const button = (name: string): HTMLElement => screen.getByRole('button', { name });

  beforeEach(() => {
    process.env.WEB_REWARDS_PURCHASE_STATEMENT_FIXTURE = 'true';
    lookup.mockReset();
  });
  afterEach(() => {
    if (original === undefined) delete process.env.WEB_REWARDS_PURCHASE_STATEMENT_FIXTURE;
    else process.env.WEB_REWARDS_PURCHASE_STATEMENT_FIXTURE = original;
  });

  it('keeps receipt positions across filters and clears stale evidence on outage or role loss', async () => {
    lookup
      .mockResolvedValueOnce(confirmed)
      .mockRejectedValueOnce(new Error('private upstream failure'))
      .mockResolvedValueOnce(confirmed)
      .mockResolvedValueOnce({ kind: 'forbidden' });
    const { container } = render(await page(review));
    expect(lookup).not.toHaveBeenCalled();
    expect(button(start)).toHaveAttribute('type', 'button');
    expect(screen.getByText(/اعتبار قابل‌خرج ایجاد نمی‌کند/)).toBeVisible();
    select('برگشت ثبت‌شده (۲)', ['۲', '۳'], '۲ خرید متمایز در فهرست فعلی، ۵۰ امتیاز ناخالص');
    fireEvent.click(button(start));
    expect(await screen.findByText(receipt)).toHaveAttribute('dir', 'ltr');
    expect(screen.getByText(missing).closest('li')).toHaveTextContent('جمع امتیازهای خرید ۲');
    expect(screen.getByText(receipt).closest('li')).toHaveTextContent('جمع امتیازهای خرید ۳');
    select(all, ['۱', '۲', '۳', '۴', '۵', '۶'], '۶ خرید متمایز در فهرست فعلی، ۲۱۵ امتیاز ناخالص');
    expect(screen.getAllByText(missing)).toHaveLength(4);
    expect(screen.getByText(/برای ۱ خرید از ۵ خرید/)).toBeVisible();
    expect(container.innerHTML).not.toContain('private-');
    fireEvent.click(button(retry));
    expect(await screen.findByText(/تطبیق رسیدهای این نوبت ممکن نشد/)).toBeVisible();
    expect(screen.queryByText(receipt)).toBeNull();
    expect(container).not.toHaveTextContent('private upstream failure');
    fireEvent.click(button(retry));
    expect(await screen.findByText(receipt)).toBeVisible();
    fireEvent.click(button(retry));
    expect(await screen.findByText(/دسترسی به رسیدهای این خریدها تأیید نشد/)).toBeVisible();
    expect(button(retry)).toBeDisabled();
    expect(screen.queryByText(receipt)).toBeNull();
    expect(screen.queryByText(missing)).toBeNull();
    const visible = [[10, 5], [20], [30], [40], [50]];
    expect(lookup.mock.calls).toEqual([
      [session, review.receiptsHandle, visible],
      [session, confirmed.recheckRef, visible],
      [session, confirmed.recheckRef, visible],
      [session, confirmed.recheckRef, visible],
    ]);
  });

  it('ignores a late response from the previous review and uses the next batch offset', async () => {
    let finish!: (value: PurchaseReceiptsResult) => void;
    lookup.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const { rerender } = render(await page(review));
    await act(async () => {
      fireEvent.click(button(start));
    });
    expect(button(retry)).toBeDisabled();
    rerender(
      await page({
        token: 'last',
        start: 5,
        size: 1,
        evidence: ['UNAVAILABLE'],
        receiptsHandle: 'new-selection',
      }),
    );
    await act(async () => {
      finish(confirmed);
    });
    expect(screen.queryByText(receipt)).toBeNull();
    lookup.mockResolvedValueOnce({ ...confirmed, receipts: [receipt] });
    fireEvent.click(button(start));
    expect((await screen.findByText(receipt)).closest('li')).toHaveTextContent(
      'جمع امتیازهای خرید ۶',
    );
    expect(lookup).toHaveBeenLastCalledWith(session, 'new-selection', [[60]]);
  });

  it('requires an enabled fixture and a reviewed selection, and stops on sign-out', async () => {
    const { rerender } = render(await page(first));
    expect(screen.queryByRole('button', { name: start })).toBeNull();
    delete process.env.WEB_REWARDS_PURCHASE_STATEMENT_FIXTURE;
    rerender(await page(review));
    expect(screen.queryByRole('button', { name: start })).toBeNull();
    process.env.WEB_REWARDS_PURCHASE_STATEMENT_FIXTURE = 'true';
    rerender(await page(review));
    jest.mocked(currentSession).mockResolvedValueOnce(null).mockResolvedValueOnce(null);
    jest
      .mocked(missingSessionReason)
      .mockResolvedValueOnce('SESSION_UNAVAILABLE')
      .mockResolvedValueOnce('NO_SESSION');
    fireEvent.click(button(start));
    await screen.findByText(/نشست شما همین حالا در دسترس نیست/);
    fireEvent.click(button(retry));
    await screen.findByText(/نشست شما پایان یافته است/);
    expect(button(retry)).toBeDisabled();
    expect(lookup).not.toHaveBeenCalled();
  });
});

it('refreshes the original batch with one current context even when a local filter hides rows', async () => {
  const refreshRef = 'opaque-test';
  render(await page({ ...first, refreshRef }));
  select('در دست بررسی (۲)', ['۱', '۲'], '۲ خرید متمایز در فهرست فعلی، ۳۵ امتیاز ناخالص');

  const { form } = screen.getByRole<HTMLButtonElement>('button', {
    name: 'بررسی دوبارهٔ همین خریدها',
  });
  if (!form) throw new Error('Missing batch refresh form');
  expect(form).toHaveAttribute('method', 'get');
  expect(form).toHaveAttribute('action', '/rewards#recent-grants');
  const fields = new FormData(form);
  expect(fields.getAll('ctx')).toEqual([pageContext(session)]);
  expect(Object.fromEntries(fields)).toEqual({
    ctx: pageContext(session),
    history: 'purchases',
    review: first.token,
    reviewRef: refreshRef,
  });
});

it('omits the refresh form when the batch has no comparison reference', async () => {
  render(await page(first));
  const filters = screen.getByRole('group', { name: 'نمایش خریدها بر اساس وضعیت برگشت' });
  expect(filters.closest('section')?.querySelector('form')).toBeNull();
  expect(screen.queryByRole('button', { name: 'بررسی دوبارهٔ همین خریدها' })).toBeNull();
});

it('separates changed pending flags from incomplete comparisons without changing gross totals', async () => {
  render(
    await page({
      ...first,
      refreshRef: 'opaque-test',
      priorEvidence: [
        { status: 'PENDING', hasPendingCase: true },
        { status: 'PARTIALLY_APPLIED', hasPendingCase: false },
        'UNAVAILABLE',
        'MISSING',
        { status: 'APPLIED', hasPendingCase: false },
      ],
    }),
  );
  expect(screen.getByRole('button', { name: 'بررسی دوبارهٔ همین خریدها' })).toBeVisible();
  select('وضعیت تغییر کرده (۱)', ['۲'], '۱ خرید متمایز در فهرست فعلی، ۲۰ امتیاز ناخالص');
  select('مقایسه ممکن نیست (۳)', ['۳', '۴', '۵'], '۳ خرید متمایز در فهرست فعلی، ۱۲۰ امتیاز ناخالص');
});

it('counts visible grants once per cohort, including overlap, unavailable evidence and empty filters', async () => {
  render(await page(first));
  const allSummary = '۶ خرید متمایز در فهرست فعلی، ۲۱۵ امتیاز ناخالص';
  expect(screen.getByText(allSummary)).toBeVisible();
  expect(screen.getByText(/موجودی حساب یا میزان کسر امتیاز را نشان نمی‌دهد/)).toBeVisible();
  select('در دست بررسی (۲)', ['۱', '۲'], '۲ خرید متمایز در فهرست فعلی، ۳۵ امتیاز ناخالص');
  select('برگشت ثبت‌شده (۲)', ['۲', '۳'], '۲ خرید متمایز در فهرست فعلی، ۵۰ امتیاز ناخالص');
  select('وضعیت گزارش‌نشده (۱)', ['۴'], '۱ خرید متمایز در فهرست فعلی، ۴۰ امتیاز ناخالص');
  select('جزئیات در دسترس نیست (۱)', ['۵'], '۱ خرید متمایز در فهرست فعلی، ۵۰ امتیاز ناخالص');
  select('درخواست ردشده (۰)', [], '۰ خرید متمایز در فهرست فعلی، ۰ امتیاز ناخالص');
  expect(screen.getByText('در این نوبت بررسی، خریدی با این وضعیت پیدا نشد.')).toBeVisible();
  select(all, ['۱', '۲', '۳', '۴', '۵', '۶'], allSummary);
  expect(screen.getByText('در این نوبت بررسی نشده است.')).toBeVisible();
  for (const read of [fetchMyRewards, fetchMyParticipation, fetchMyRecognition, fetchMyIssuance]) {
    expect(read).toHaveBeenCalledTimes(1);
  }
});

it('keeps one filter pressed when switching overlapping filters and returning to all', async () => {
  render(await page(first));
  const status = screen.getByRole('status');
  const allSummary = '۶ خرید متمایز در فهرست فعلی، ۲۱۵ امتیاز ناخالص';
  expect(screen.getAllByRole('button', { pressed: true })).toEqual([
    screen.getByRole('button', { name: all }),
  ]);
  expect(status).toHaveAttribute('aria-atomic', 'true');
  expect(status).toHaveTextContent(allSummary);

  const selections = [
    {
      name: 'در دست بررسی (۲)',
      rows: ['۱', '۲'],
      summary: '۲ خرید متمایز در فهرست فعلی، ۳۵ امتیاز ناخالص',
    },
    {
      name: 'برگشت ثبت‌شده (۲)',
      rows: ['۲', '۳'],
      summary: '۲ خرید متمایز در فهرست فعلی، ۵۰ امتیاز ناخالص',
    },
    { name: all, rows: ['۱', '۲', '۳', '۴', '۵', '۶'], summary: allSummary },
  ];
  for (const { name, rows, summary } of selections) {
    select(name, rows, summary);
    expect(screen.getAllByRole('button', { pressed: true })).toEqual([
      screen.getByRole('button', { name }),
    ]);
    expect(status).toHaveTextContent(summary);
  }
  expect(fetchMyRewards).toHaveBeenCalledTimes(1);
});

it('resets the selection on batch change and keeps page numbering for the last purchase', async () => {
  const view = render(await page(first));
  select('در دست بررسی (۲)', ['۱', '۲'], '۲ خرید متمایز در فهرست فعلی، ۳۵ امتیاز ناخالص');
  view.rerender(
    await page({
      token: 'last',
      previous: 'first',
      start: 5,
      size: 1,
      evidence: [{ status: 'REJECTED', hasPendingCase: false }],
    }),
  );
  expect(screen.getByRole('button', { name: all, pressed: true })).toBeVisible();
  expect(screen.getByText('۶ خرید متمایز در فهرست فعلی، ۲۱۵ امتیاز ناخالص')).toBeVisible();
  select('درخواست ردشده (۱)', ['۶'], '۱ خرید متمایز در فهرست فعلی، ۶۰ امتیاز ناخالص');
  expect(screen.getByText('درخواست ردشده (۱)')).toBeVisible();
  expect(fetchMyRewards).toHaveBeenCalledTimes(2);
});
