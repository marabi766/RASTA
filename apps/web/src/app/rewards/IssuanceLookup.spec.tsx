import { fireEvent, render, screen, within } from '@testing-library/react';
import { currentSession, missingSessionReason } from '@/server/current-session';
import type { IssuanceBreakdown } from '@/server/rewards';
import { mintSubmissionId } from '@/server/submission';
import { writeThroughGateway } from '@/server/write';
import { issued, member, revoked } from '@/test/reward-issuance';
import {
  absentOutcome,
  beforeReversal,
  issuedBreakdown,
  reversedBreakdown,
} from './__tests__/issuance-history.fixture';
import { IssuanceLookup } from './IssuanceLookup';
import { IssuanceRefresh } from './IssuanceRefresh';

jest.mock('next/navigation', () => ({
  ...jest.requireActual<typeof import('next/navigation')>('next/navigation'),
  useRouter: () => ({ refresh: jest.fn() }),
}));
jest.mock('@/server/write', () => ({ writeThroughGateway: jest.fn() }));
jest.mock('@/server/current-session', () => ({
  currentSession: jest.fn(),
  missingSessionReason: jest.fn(),
}));
jest.mock('@/server/env', () => ({
  webServerEnv: () => ({ WEB_SESSION_SECRET: 'test-only-issuance-context' }),
}));

it('keeps a miss editable, shows only the corrected issuance and clears private details on denial', async () => {
  const session = member();
  jest.mocked(currentSession).mockResolvedValue(session);
  jest
    .mocked(writeThroughGateway)
    .mockResolvedValueOnce({
      kind: 'CREATED',
      correlationId: 'test',
      data: absentOutcome,
    })
    .mockResolvedValueOnce({
      kind: 'CREATED',
      correlationId: 'test',
      data: { source: 'FIXTURE', outcome: reversedBreakdown },
    })
    .mockResolvedValueOnce({ kind: 'FORBIDDEN', correlationId: 'test' });
  const view = render(
    <IssuanceLookup csrf={session.csrfToken} submission={mintSubmissionId(session)} />,
  );
  const input = screen.getByRole('textbox', { name: 'شناسهٔ صدور بیمه‌نامه' });
  const submit = screen.getByRole('button', { name: 'جست‌وجوی امتیاز صدور' });
  const typo = revoked.issuanceId.toUpperCase();
  fireEvent.change(input, { target: { value: typo } });
  fireEvent.click(submit);
  expect(await screen.findByRole('alert')).toHaveTextContent('پیدا نشد');
  expect(writeThroughGateway).toHaveBeenCalledTimes(1);
  expect(input).toHaveValue(typo);
  expect(input).not.toHaveAttribute('readonly');
  expect(view.container.innerHTML).not.toContain(typo);
  expect(window.location.href).not.toContain(typo);

  fireEvent.change(input, { target: { value: revoked.issuanceId } });
  expect(screen.queryByRole('alert')).toBeNull();
  fireEvent.click(submit);
  const result = await screen.findByRole('status');
  expect(result.closest('form')).toHaveAttribute('dir', 'rtl');
  expect(result).toHaveTextContent(
    'در این شبیه‌سازی، امتیاز ثبت‌شده بابت ابطال بیمه‌نامه به‌طور کامل کسر شده است.',
  );
  expect(result).not.toHaveTextContent(/POSTED|COMPENSATED/);
  expect(
    within(result)
      .getAllByRole('term')
      .map((item) => item.textContent),
  ).toEqual([
    'امتیاز پیش از اعمال سقف',
    'کاهش بابت سقف',
    'امتیاز ثبت‌شده پس از اعمال سقف',
    'اصلاح بابت ابطال',
    'امتیاز باقی‌مانده',
  ]);
  expect(Array.from(result.querySelectorAll('bdi[dir="ltr"]'), (node) => node.textContent)).toEqual(
    ['−۲٬۹۹۹', '−۲٬۰۰۱'],
  );
  expect(
    within(result)
      .getAllByRole('definition')
      .map((item) => item.textContent),
  ).toEqual(['۵٬۰۰۰', '−۲٬۹۹۹', '۲٬۰۰۱', '−۲٬۰۰۱', '۰']);
  expect(input).toHaveValue('');
  expect(writeThroughGateway).toHaveBeenNthCalledWith(
    2,
    session,
    expect.objectContaining({
      method: 'POST',
      path: '/v1/rewards/me/issuance/outcome',
      idempotency: 'NONE',
      body: { issuanceId: revoked.issuanceId },
    }),
  );
  const privateEvidence = /private-|issuanceId|recheckRef|990001|۹۹۰٬۰۰۱|12345|۱۲٬۳۴۵/i;
  expect(view.container.innerHTML).not.toMatch(privateEvidence);
  for (const link of view.container.querySelectorAll('a[href]')) {
    expect(link.getAttribute('href')).not.toMatch(privateEvidence);
  }
  expect(window.location.href).not.toMatch(privateEvidence);

  fireEvent.change(input, { target: { value: issued.issuanceId } });
  expect(screen.queryByRole('status')).toBeNull();
  expect(screen.queryByRole('button', { name: /بررسی دوباره/ })).toBeNull();
  expect(writeThroughGateway).toHaveBeenCalledTimes(2);
  fireEvent.click(submit);
  expect(await screen.findByRole('alert')).toHaveTextContent('تأیید نشد');
  expect(input).toHaveValue('');
  expect(screen.queryByRole('status')).toBeNull();
  expect(view.container.innerHTML).not.toMatch(
    /private-active|private-revoked|۵٬۰۰۰|۲٬۹۹۹|۲٬۰۰۱|۱۲٬۳۴۵/,
  );
  expect(writeThroughGateway).toHaveBeenCalledTimes(3);
});

const match = (outcome: IssuanceBreakdown) => ({
  kind: 'CREATED' as const,
  correlationId: 'test',
  data: { source: 'FIXTURE', outcome },
});
const changed = 'اصلاح بابت ابطال این صدور از آخرین بررسی موفق تغییر کرده است.';
const unchanged = 'اصلاح بابت ابطال این صدور از آخرین بررسی موفق تغییری نکرده است.';

it('offers a manual history refresh only for a confirmed change and clears it on refusal', async () => {
  const session = member();
  jest.mocked(currentSession).mockResolvedValue(session);
  jest
    .mocked(writeThroughGateway)
    .mockResolvedValueOnce(match(beforeReversal))
    .mockResolvedValueOnce(match(beforeReversal))
    .mockResolvedValueOnce(match(reversedBreakdown));
  render(
    <IssuanceRefresh readId="history" summary={null} rows={[]}>
      <IssuanceLookup csrf={session.csrfToken} submission={mintSubmissionId(session)} />
    </IssuanceRefresh>,
  );
  const input = screen.getByRole('textbox');
  const form = input.closest('form');
  if (!form) throw new Error('Missing issuance lookup form');
  const lookup = within(form);
  const refresh = { name: 'به‌روزرسانی سابقهٔ صدور' };
  fireEvent.change(input, { target: { value: revoked.issuanceId } });
  fireEvent.click(lookup.getByRole('button', { name: 'جست‌وجوی امتیاز صدور' }));
  expect(await lookup.findByRole('status')).toHaveTextContent('امتیاز باقی‌مانده۲٬۰۰۱');
  expect(lookup.queryByRole('button', refresh)).toBeNull();
  const recheck = lookup.getByRole('button', { name: /بررسی دوباره/ });
  fireEvent.click(recheck);
  expect(await lookup.findByRole('status')).toHaveTextContent(unchanged);
  expect(lookup.queryByRole('button', refresh)).toBeNull();
  fireEvent.click(recheck);
  expect(await lookup.findByRole('status')).toHaveTextContent(changed);
  expect(lookup.getByRole('status')).toHaveTextContent('برای دیدن تغییرات در فهرست و جمع امتیازها');
  expect(lookup.getByRole('button', refresh)).toBeEnabled();

  jest.mocked(currentSession).mockResolvedValueOnce(null);
  jest.mocked(missingSessionReason).mockResolvedValueOnce('NO_SESSION');
  fireEvent.click(recheck);
  expect(lookup.queryByRole('button', refresh)).toBeNull();
  expect(await lookup.findByRole('alert')).toHaveTextContent('نشست شما پایان یافته است');
  expect(lookup.queryByRole('status')).toBeNull();
  expect(lookup.queryByRole('button', refresh)).toBeNull();
  expect(recheck).not.toBeInTheDocument();
  expect(writeThroughGateway).toHaveBeenCalledTimes(3);
});

it('compares consecutive successful offsets only until the member enters another reference', async () => {
  const session = member();
  jest.mocked(currentSession).mockResolvedValue(session);
  jest
    .mocked(writeThroughGateway)
    .mockResolvedValueOnce(match(beforeReversal))
    .mockResolvedValueOnce(match(beforeReversal))
    .mockResolvedValueOnce(match(reversedBreakdown))
    .mockResolvedValueOnce(match(issuedBreakdown));
  render(<IssuanceLookup csrf={session.csrfToken} submission={mintSubmissionId(session)} />);
  const input = screen.getByRole('textbox');
  const submit = screen.getByRole('button', { name: 'جست‌وجوی امتیاز صدور' });
  fireEvent.change(input, { target: { value: revoked.issuanceId } });
  fireEvent.click(submit);
  expect(await screen.findByRole('status')).not.toHaveTextContent('آخرین بررسی موفق');
  const recheck = screen.getByRole('button', { name: /بررسی دوباره/ });
  fireEvent.click(recheck);
  expect(await screen.findByRole('status')).toHaveTextContent(unchanged);
  fireEvent.click(recheck);
  const result = await screen.findByRole('status');
  expect(result).toHaveTextContent(changed);
  expect(result).toHaveTextContent('−۲٬۰۰۱');
  expect(result).not.toHaveTextContent(unchanged);

  fireEvent.change(input, { target: { value: issued.issuanceId } });
  expect(screen.queryByRole('status')).toBeNull();
  expect(screen.queryByRole('button', { name: /بررسی دوباره/ })).toBeNull();
  fireEvent.click(submit);
  const fresh = await screen.findByRole('status');
  expect(fresh).toHaveTextContent('در این شبیه‌سازی، امتیاز صدور ثبت شده است.');
  expect(fresh).not.toHaveTextContent(/کسر شده است|POSTED|COMPENSATED/);
  expect(fresh).toHaveTextContent('امتیاز باقی‌مانده۱۲٬۳۴۵');
  expect(fresh).not.toHaveTextContent(/آخرین بررسی موفق|۲٬۰۰۱/);
  expect(jest.mocked(writeThroughGateway).mock.calls.map(([, request]) => request.body)).toEqual([
    { issuanceId: revoked.issuanceId },
    { issuanceId: revoked.issuanceId },
    { issuanceId: revoked.issuanceId },
    { issuanceId: issued.issuanceId },
  ]);
});

it('compares against the last success after an outage and drops the comparison on denial', async () => {
  const session = member();
  jest.mocked(currentSession).mockResolvedValue(session);
  jest
    .mocked(writeThroughGateway)
    .mockResolvedValueOnce(match(beforeReversal))
    .mockResolvedValueOnce({ kind: 'UNAVAILABLE', status: 503, correlationId: 'test' })
    .mockResolvedValueOnce(match(reversedBreakdown))
    .mockResolvedValueOnce(match(reversedBreakdown))
    .mockResolvedValueOnce({ kind: 'FORBIDDEN', correlationId: 'test' });
  const view = render(
    <IssuanceLookup csrf={session.csrfToken} submission={mintSubmissionId(session)} />,
  );
  const input = screen.getByRole('textbox');
  fireEvent.change(input, { target: { value: revoked.issuanceId } });
  fireEvent.click(screen.getByRole('button', { name: 'جست‌وجوی امتیاز صدور' }));
  expect(await screen.findByRole('status')).toHaveTextContent('امتیاز باقی‌مانده۲٬۰۰۱');
  expect(input).toHaveValue('');
  const recheck = screen.getByRole('button', { name: /بررسی دوباره/ });
  fireEvent.click(recheck);
  expect(recheck).toBeDisabled();
  expect(screen.queryByRole('status')).toBeNull();
  expect(await screen.findByRole('alert')).toHaveTextContent('دریافت امتیاز صدور ممکن نشد');
  expect(view.container.innerHTML).not.toMatch(/۵٬۰۰۰|۲٬۹۹۹|۲٬۰۰۱|آخرین بررسی موفق/);
  for (const comparison of [changed, unchanged]) {
    fireEvent.click(recheck);
    const result = await screen.findByRole('status');
    expect(result).toHaveTextContent(comparison);
    expect(
      within(result)
        .getAllByRole('definition')
        .map((item) => item.textContent),
    ).toEqual(['۵٬۰۰۰', '−۲٬۹۹۹', '۲٬۰۰۱', '−۲٬۰۰۱', '۰']);
    expect(view.container.innerHTML).not.toMatch(/private-revoked|recheckRef/);
    expect(window.location.href).not.toContain(revoked.issuanceId);
  }
  fireEvent.click(recheck);
  expect(await screen.findByRole('alert')).toHaveTextContent('تأیید نشد');
  expect(screen.queryByRole('status')).toBeNull();
  expect(view.container.innerHTML).not.toMatch(
    /۵٬۰۰۰|۲٬۹۹۹|۲٬۰۰۱|آخرین بررسی موفق|private-revoked|recheckRef/,
  );
  expect(screen.queryByRole('button', { name: /بررسی دوباره/ })).toBeNull();
  expect(writeThroughGateway).toHaveBeenCalledTimes(5);
});
