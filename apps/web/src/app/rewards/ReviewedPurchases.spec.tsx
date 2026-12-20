import { fireEvent, render, screen } from '@testing-library/react';
import { currentSession } from '@/server/current-session';
import { pageContext } from '@/server/page-context';
import {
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
const rewards = [10, 20, 30, 40, 50, 60].map((points) => ({
  points,
  grantedAt: '2026-04-04T10:00:00.000Z',
  triggerEvent: 'ORDER_COMPLETED' as const,
}));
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
  jest.mocked(fetchMyParticipation).mockResolvedValue({ kind: 'NOT_FOUND' });
  jest.mocked(fetchMyRecognition).mockResolvedValue({ kind: 'NOT_FOUND' });
  jest.mocked(fetchMyRewards).mockResolvedValue({
    kind: 'OK',
    data: {
      balance: 1234,
      rewards,
      review,
      purchaseSummary: { grossPoints: 210, orderCount: 6, byRule: [] },
      purchaseGroups: rewards.map((grant) => ({ subtotal: grant.points, grants: [grant] })),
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
function select(name: string, numbers: string[]): void {
  const button = screen.getByRole('button', { name });
  expect(button).toHaveAttribute('type', 'button');
  fireEvent.click(button);
  expect(button).toHaveAttribute('aria-pressed', 'true');
  expect(screen.queryAllByText(/^جمع امتیازهای خرید /).map((row) => row.textContent)).toEqual(
    numbers.map((number) => `جمع امتیازهای خرید ${number}`),
  );
  expect(screen.getByText('کل امتیازهای کسب‌شده از خرید').nextElementSibling).toHaveTextContent(
    '۲۱۰',
  );
  expect(screen.getByText('۱٬۲۳۴')).toBeVisible();
}

it('filters overlapping evidence locally, including zero matches, and restores unreviewed purchases', async () => {
  render(await page(first));
  select('در دست بررسی (۲)', ['۱', '۲']);
  select('برگشت ثبت‌شده (۲)', ['۲', '۳']);
  select('وضعیت گزارش‌نشده (۱)', ['۴']);
  select('جزئیات در دسترس نیست (۱)', ['۵']);
  select('درخواست ردشده (۰)', []);
  expect(screen.getByText('در این نوبت بررسی، خریدی با این وضعیت پیدا نشد.')).toBeVisible();
  select(all, ['۱', '۲', '۳', '۴', '۵', '۶']);
  expect(screen.getByText('در این نوبت بررسی نشده است.')).toBeVisible();
  for (const read of [fetchMyRewards, fetchMyParticipation, fetchMyRecognition]) {
    expect(read).toHaveBeenCalledTimes(1);
  }
});

it('resets the selection on batch change and keeps page numbering for the last purchase', async () => {
  const view = render(await page(first));
  select('در دست بررسی (۲)', ['۱', '۲']);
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
  select('درخواست ردشده (۱)', ['۶']);
  expect(screen.getByText('درخواست ردشده (۱)')).toBeVisible();
  expect(fetchMyRewards).toHaveBeenCalledTimes(2);
});
