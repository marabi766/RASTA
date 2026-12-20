import { fireEvent, render, screen, within } from '@testing-library/react';
import { currentSession } from '@/server/current-session';
import { mintSubmissionId } from '@/server/submission';
import { writeThroughGateway } from '@/server/write';
import { issued, member, reversedStatement, revoked } from './issuance.fixtures';
import { IssuanceLookup } from './IssuanceLookup';

jest.mock('@/server/write', () => ({ writeThroughGateway: jest.fn() }));
jest.mock('@/server/current-session', () => ({ currentSession: jest.fn() }));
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
      data: { source: 'FIXTURE', statement: null },
    })
    .mockResolvedValueOnce({
      kind: 'CREATED',
      correlationId: 'test',
      data: { source: 'FIXTURE', statement: reversedStatement },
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
  expect(input).toHaveValue(typo);
  expect(input).not.toHaveAttribute('readonly');
  expect(view.container.innerHTML).not.toContain(typo);
  expect(window.location.href).not.toContain(typo);

  fireEvent.change(input, { target: { value: revoked.issuanceId } });
  expect(screen.queryByRole('alert')).toBeNull();
  fireEvent.click(submit);
  const result = await screen.findByRole('status');
  expect(
    within(result)
      .getAllByRole('definition')
      .map((item) => item.textContent),
  ).toEqual(['۲٬۰۰۱', '−۲٬۰۰۱', '۰']);
  expect(input).toHaveValue('');
  expect(writeThroughGateway).toHaveBeenNthCalledWith(
    2,
    session,
    expect.objectContaining({
      method: 'POST',
      path: '/v1/rewards/me/issuance/statement',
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
  expect(view.container.innerHTML).not.toMatch(/private-active|private-revoked|۲٬۰۰۱|۱۲٬۳۴۵/);
  expect(writeThroughGateway).toHaveBeenCalledTimes(3);
});

it('clears points during rechecks, retries without retyping and drops the target on denial', async () => {
  const session = member();
  jest.mocked(currentSession).mockResolvedValue(session);
  const award = { originalPoints: '2001', compensationPoints: '0', remainingPoints: '2001' };
  const match = (statement: typeof award) => ({
    kind: 'CREATED' as const,
    correlationId: 'test',
    data: { source: 'FIXTURE', statement },
  });
  jest
    .mocked(writeThroughGateway)
    .mockResolvedValueOnce(match(award))
    .mockResolvedValueOnce({ kind: 'UNAVAILABLE', status: 503, correlationId: 'test' })
    .mockResolvedValueOnce(match(reversedStatement))
    .mockResolvedValueOnce(match(reversedStatement))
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
  expect(view.container.innerHTML).not.toContain('۲٬۰۰۱');
  for (let read = 0; read < 2; read++) {
    fireEvent.click(recheck);
    const result = await screen.findByRole('status');
    expect(
      within(result)
        .getAllByRole('definition')
        .map((item) => item.textContent),
    ).toEqual(['۲٬۰۰۱', '−۲٬۰۰۱', '۰']);
    expect(view.container.innerHTML).not.toMatch(/private-revoked|recheckRef/);
    expect(window.location.href).not.toContain(revoked.issuanceId);
  }
  fireEvent.click(recheck);
  expect(await screen.findByRole('alert')).toHaveTextContent('تأیید نشد');
  expect(screen.queryByRole('status')).toBeNull();
  expect(screen.queryByRole('button', { name: /بررسی دوباره/ })).toBeNull();
  expect(writeThroughGateway).toHaveBeenCalledTimes(5);
});
