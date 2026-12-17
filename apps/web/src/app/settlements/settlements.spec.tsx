import { act, render, screen } from '@testing-library/react';
import { axe } from 'jest-axe';

import { PORTAL_NAV } from '@/app/nav';
import { navForRoles } from '@/app/portal-nav';
import { SETTLEMENT_SIMULATION_NOTICE } from '@/lib/settlement-fields';
import type { ReadResult, Settlement, SettlementPage } from '@/server/settlements';

import { SettlementDetailScreen } from './SettlementDetailScreen';
import { SettlementsScreen } from './SettlementsScreen';
import { TEST_CONTEXT } from '@/test/page-context';
import { withContext } from '@/lib/page-context';

/**
 * What `/settlements` renders: every read outcome, the two sides, paging, money
 * past 2^53 shown without losing a digit, and the rule that no copy claims a
 * bank connection.
 */

jest.mock('@/server/identity', () => ({ fetchCurrentUser: jest.fn() }));

const SETTLEMENT: Settlement = {
  id: 'STL_00000000000000000000000001',
  transactionId: 'TXN-1',
  journalId: 'JRN-1',
  payerOrganizationId: 'ORG-A',
  payeeOrganizationId: 'ORG-B',
  grossAmountMinor: '9223372036854775807',
  commissionAmountMinor: '100',
  netAmountMinor: '9223372036854775707',
  currency: 'IRR',
  settledAt: '2026-09-20T08:00:00.000Z',
};

const ok = (items: Settlement[], nextCursor: string | null = null): ReadResult<SettlementPage> => ({
  kind: 'OK',
  data: { items, nextCursor },
});

describe('the list', () => {
  it('names the other party: the payee on the paid side, the payer on the received side', () => {
    const { unmount } = render(
      <SettlementsScreen
        result={ok([SETTLEMENT])}
        query={{ context: TEST_CONTEXT, view: 'PAID' }}
      />,
    );
    expect(screen.getByText('ORG-B')).toBeInTheDocument();
    expect(screen.queryByText('ORG-A')).toBeNull();
    unmount();

    render(
      <SettlementsScreen
        result={ok([SETTLEMENT])}
        query={{ context: TEST_CONTEXT, view: 'RECEIVED' }}
      />,
    );
    expect(screen.getByText('ORG-A')).toBeInTheDocument();
    expect(screen.queryByText('ORG-B')).toBeNull();
  });

  it('shows a net amount past 2^53 digit for digit, in Persian digits', () => {
    const { container } = render(
      <SettlementsScreen
        result={ok([SETTLEMENT])}
        query={{ context: TEST_CONTEXT, view: 'PAID' }}
      />,
    );
    expect(container.textContent).toContain('۹٬۲۲۳٬۳۷۲٬۰۳۶٬۸۵۴٬۷۷۵٬۷۰۷');
  });

  it('says it is simulated and never claims a bank', () => {
    const { container } = render(
      <SettlementsScreen
        result={ok([SETTLEMENT])}
        query={{ context: TEST_CONTEXT, view: 'PAID' }}
      />,
    );
    expect(screen.getByText(SETTLEMENT_SIMULATION_NOTICE)).toBeInTheDocument();
    expect(container.textContent).not.toMatch(/پرداخت بانکی|واریز شد/);
  });

  it('links the next page only when the read produced a cursor, keeping the side', () => {
    const { unmount } = render(
      <SettlementsScreen
        result={ok([SETTLEMENT], SETTLEMENT.id)}
        query={{ context: TEST_CONTEXT, view: 'RECEIVED' }}
      />,
    );
    expect(screen.getByRole('link', { name: 'صفحهٔ بعد' })).toHaveAttribute(
      'href',
      withContext(TEST_CONTEXT, `/settlements?view=RECEIVED&cursor=${SETTLEMENT.id}`),
    );
    unmount();

    render(
      <SettlementsScreen
        result={ok([SETTLEMENT])}
        query={{ context: TEST_CONTEXT, view: 'PAID' }}
      />,
    );
    expect(screen.queryByRole('link', { name: 'صفحهٔ بعد' })).toBeNull();
  });

  it('renders an empty state per side', () => {
    const { unmount } = render(
      <SettlementsScreen result={ok([])} query={{ context: TEST_CONTEXT, view: 'PAID' }} />,
    );
    expect(screen.getByText('این سازمان هنوز تسویه‌ای پرداخت نکرده است.')).toBeInTheDocument();
    unmount();
    render(
      <SettlementsScreen result={ok([])} query={{ context: TEST_CONTEXT, view: 'RECEIVED' }} />,
    );
    expect(screen.getByText('هنوز تسویه‌ای به نفع این سازمان انجام نشده است.')).toBeInTheDocument();
  });

  it('renders refusal and outage as outcomes', () => {
    const { unmount } = render(
      <SettlementsScreen
        result={{ kind: 'FORBIDDEN' }}
        query={{ context: TEST_CONTEXT, view: 'PAID' }}
      />,
    );
    expect(screen.getByText('فهرست تسویه‌های این سازمان در اختیار شما نیست.')).toBeInTheDocument();
    unmount();
    render(
      <SettlementsScreen
        result={{ kind: 'UNAVAILABLE', status: 503, correlationId: 'corr-1' }}
        query={{ context: TEST_CONTEXT, view: 'PAID' }}
      />,
    );
    expect(
      screen.getByText('فهرست تسویه‌ها خوانده نشد. کمی بعد دوباره تلاش کنید.'),
    ).toBeInTheDocument();
  });

  it('has no accessibility violations', async () => {
    const { container } = render(
      <SettlementsScreen
        result={ok([SETTLEMENT], SETTLEMENT.id)}
        query={{ context: TEST_CONTEXT, view: 'PAID' }}
      />,
    );
    await act(async () => {
      expect(await axe(container)).toHaveNoViolations();
    });
  });
});

describe('the detail', () => {
  it('shows the three amounts and both parties', () => {
    const { container } = render(
      <SettlementDetailScreen result={{ kind: 'OK', data: SETTLEMENT }} />,
    );
    expect(screen.getByText('ORG-A')).toBeInTheDocument();
    expect(screen.getByText('ORG-B')).toBeInTheDocument();
    expect(container.textContent).toContain('۹٬۲۲۳٬۳۷۲٬۰۳۶٬۸۵۴٬۷۷۵٬۸۰۷');
    expect(container.textContent).toContain('۱۰۰');
    expect(container.textContent).toContain('۹٬۲۲۳٬۳۷۲٬۰۳۶٬۸۵۴٬۷۷۵٬۷۰۷');
    expect(screen.getByText(SETTLEMENT_SIMULATION_NOTICE)).toBeInTheDocument();
  });

  it('renders a not-found settlement without hinting that it exists', () => {
    const { container } = render(<SettlementDetailScreen result={{ kind: 'NOT_FOUND' }} />);
    expect(screen.getByText('تسویه‌ای یافت نشد')).toBeInTheDocument();
    expect(container.textContent).not.toMatch(/دسترسی|ممنوع/);
  });

  it('has no accessibility violations', async () => {
    const { container } = render(
      <SettlementDetailScreen result={{ kind: 'OK', data: SETTLEMENT }} />,
    );
    await act(async () => {
      expect(await axe(container)).toHaveNoViolations();
    });
  });
});

describe('the navigation entry', () => {
  const hrefs = (roles: readonly string[] | null) => navForRoles(roles).map((i) => i.href);

  it.each(['SYSTEM_ADMIN', 'UNION_ADMIN', 'ORGANIZATION_ADMIN'])('is offered to %s', (role) => {
    expect(hrefs([role])).toContain('/settlements');
  });

  it('is not offered to other roles, or when roles are unknown', () => {
    expect(hrefs(['OPERATOR'])).not.toContain('/settlements');
    expect(hrefs([])).not.toContain('/settlements');
    expect(hrefs(null)).toEqual(PORTAL_NAV.map((i) => i.href));
  });

  it.each([
    [['AUDITOR'], false],
    [['AUDITOR', 'ORGANIZATION_ADMIN'], false],
    [['ORGANIZATION_ADMIN', 'AUDITOR'], false],
    [['AUDITOR', 'SYSTEM_ADMIN'], false],
    [['AUDITOR', 'UNION_ADMIN', 'OPERATOR'], false],
    [['OPERATOR', 'ORGANIZATION_ADMIN'], true],
    [['UNION_ADMIN', 'SYSTEM_ADMIN'], true],
    [['OPERATOR', 'DRIVER'], false],
  ])(
    'for roles %j offers it: %s (AUDITOR is refused by the service, even with an admin role)',
    (roles, offered) => {
      expect(hrefs(roles).includes('/settlements')).toBe(offered);
    },
  );

  it('sits after the wallet and leaves the rest in order', () => {
    const list = hrefs(['ORGANIZATION_ADMIN']);
    expect(list.indexOf('/settlements')).toBe(list.indexOf('/wallet') + 1);
    expect(list.filter((h) => h !== '/settlements')).toEqual(PORTAL_NAV.map((i) => i.href));
  });
});
