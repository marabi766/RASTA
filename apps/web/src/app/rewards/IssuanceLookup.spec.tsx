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

  fireEvent.change(input, { target: { value: issued.issuanceId } });
  expect(screen.queryByRole('status')).toBeNull();
  fireEvent.click(submit);
  expect(await screen.findByRole('alert')).toHaveTextContent('تأیید نشد');
  expect(input).toHaveValue('');
  expect(screen.queryByRole('status')).toBeNull();
  expect(view.container.innerHTML).not.toMatch(/private-active|private-revoked|۲٬۰۰۱|۱۲٬۳۴۵/);
  expect(writeThroughGateway).toHaveBeenCalledTimes(3);
});
