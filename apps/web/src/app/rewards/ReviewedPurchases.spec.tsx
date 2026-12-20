import { fireEvent, render, screen } from '@testing-library/react';
import { currentSession } from '@/server/current-session';
import { pageContext } from '@/server/page-context';
import {
  fetchMyIssuance,
  fetchMyParticipation,
  fetchMyRecognition,
  fetchMyRewards,
  type ReversalReview,
} from '@/server/rewards';
import { actingAccessToken } from '@/test/session-token';
import RewardsPage from './page';

jest.mock('@/server/current-session', () => ({ currentSession: jest.fn() }));
jest.mock('@/server/env', () => ({
  webServerEnv: () => ({ WEB_SESSION_SECRET: 'test-only-review-context' }),
}));
jest.mock('@/server/rewards', () => ({
  ...jest.requireActual<typeof import('@/server/rewards')>('@/server/rewards'),
  fetchMyIssuance: jest.fn(),
  fetchMyRewards: jest.fn(),
  fetchMyParticipation: jest.fn(),
  fetchMyRecognition: jest.fn(),
}));
jest.mock('@/app/PortalSidebar', () => ({ PortalSidebar: () => null }));
jest.mock('@/app/PortalTenantName', () => ({ PortalTenantName: () => null }));
jest.mock('next/navigation', () => ({ useRouter: () => ({ refresh: jest.fn() }) }));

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

async function page(review: ReversalReview): Promise<React.JSX.Element> {
  jest.mocked(currentSession).mockResolvedValue(session);
  jest.mocked(fetchMyIssuance).mockResolvedValue(null);
  jest.mocked(fetchMyParticipation).mockResolvedValue({ kind: 'NOT_FOUND' });
  jest.mocked(fetchMyRecognition).mockResolvedValue({ kind: 'NOT_FOUND' });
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
      ctx: pageContext(session),
      review: review.token,
    }),
  });
}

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
