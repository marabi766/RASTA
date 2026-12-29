import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { currentSession, missingSessionReason } from '@/server/current-session';
import { lookupIssuance, type IssuanceBreakdown } from '@/server/rewards';
import { mintSubmissionId } from '@/server/submission';
import { writeThroughGateway } from '@/server/write';
import {
  issued,
  issuedStatement,
  member,
  reversedStatement,
  revoked,
} from '@/test/reward-issuance';
import {
  absentOutcome,
  beforeReversal,
  issuedBreakdown,
  preAwardRevocation,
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

describe('one reviewed issuance statement', () => {
  const session = member();
  const statementButton = { name: 'مشاهدهٔ صورت‌حساب صدور' };
  const reply = (statement: typeof issuedStatement | null) => ({
    kind: 'CREATED' as const,
    correlationId: 'test',
    data: { source: 'FIXTURE', statement },
  });

  function search(issuanceId: string): ReturnType<typeof render> {
    jest.mocked(currentSession).mockResolvedValue(session);
    const view = render(
      <IssuanceLookup csrf={session.csrfToken} submission={mintSubmissionId(session)} />,
    );
    fireEvent.change(screen.getByRole('textbox'), { target: { value: issuanceId } });
    expect(screen.queryByRole('button', statementButton)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'جست‌وجوی امتیاز صدور' }));
    return view;
  }

  it.each([
    {
      ...issued,
      detail: issuedBreakdown,
      statement: issuedStatement,
      values: ['۱۲٬۳۴۵', '۰', '۱۲٬۳۴۵'],
    },
    {
      ...revoked,
      detail: reversedBreakdown,
      statement: reversedStatement,
      values: ['۲٬۰۰۱', '−۲٬۰۰۱', '۰'],
    },
  ])(
    'shows the $detail.status statement only until the input changes',
    async ({ issuanceId, detail, statement, values }) => {
      jest
        .mocked(writeThroughGateway)
        .mockResolvedValueOnce(match(detail))
        .mockResolvedValueOnce(reply(statement));
      const view = search(issuanceId);
      fireEvent.click(await screen.findByRole('button', statementButton));
      const status = await screen.findByRole('status');
      expect(status.closest('form')).toHaveAttribute('dir', 'rtl');
      expect(status).toHaveTextContent('صورت‌حساب آزمایشی این صدور');
      expect(status).toHaveTextContent(
        detail.status === 'POSTED' ? 'باقی مانده است' : 'به‌طور کامل کسر شده است',
      );
      expect(status).toHaveTextContent('اعتبار قابل خرج ایجاد نمی‌کنند');
      expect(
        within(status)
          .getAllByRole('definition')
          .map((item) => item.textContent),
      ).toEqual(values);
      expect(writeThroughGateway).toHaveBeenNthCalledWith(
        2,
        session,
        expect.objectContaining({
          path: '/v1/rewards/me/issuance/statement',
          method: 'POST',
          idempotency: 'NONE',
          body: { issuanceId },
        }),
      );
      expect(view.container.innerHTML).not.toMatch(
        /private-|recheckRef|issuanceId|POSTED|COMPENSATED/,
      );
      expect(window.location.href).not.toContain(issuanceId);
      fireEvent.change(screen.getByRole('textbox'), { target: { value: 'another-issuance' } });
      expect(screen.queryByRole('status')).toBeNull();
      expect(screen.queryByRole('button', statementButton)).toBeNull();
    },
  );

  it('distinguishes a pre-award cancellation from a posted zero balance', async () => {
    jest.mocked(writeThroughGateway).mockResolvedValueOnce({
      kind: 'CREATED',
      correlationId: 'test',
      data: preAwardRevocation,
    });
    search(revoked.issuanceId);
    expect(await screen.findByRole('status')).toHaveTextContent('پیش از ثبت امتیاز صدور');
    expect(screen.queryByRole('definition')).toBeNull();
    expect(screen.queryByRole('button', statementButton)).toBeNull();
    expect(writeThroughGateway).toHaveBeenCalledTimes(1);
  });

  it('retries the same private read, hides stale amounts and retires the proof on denial', async () => {
    jest
      .mocked(writeThroughGateway)
      .mockResolvedValueOnce(match(beforeReversal))
      .mockResolvedValueOnce(reply(null))
      .mockRejectedValueOnce(new Error('private-error'))
      .mockResolvedValueOnce(reply(reversedStatement))
      .mockResolvedValueOnce({ kind: 'FORBIDDEN', correlationId: 'test' });
    const view = search(revoked.issuanceId);
    fireEvent.click(await screen.findByRole('button', statementButton));
    for (const message of ['صورت‌حساب پیدا نشد', 'دریافت صورت‌حساب صدور ممکن نشد']) {
      expect(await screen.findByRole('alert')).toHaveTextContent(message);
      expect(view.container.innerHTML).not.toMatch(/private-|۲٬۰۰۱|۵٬۰۰۰|۲٬۹۹۹/);
      expect(screen.queryByRole('status')).toBeNull();
      fireEvent.click(
        screen.getByRole('button', { name: 'تلاش دوباره برای دریافت صورت‌حساب صدور' }),
      );
    }
    expect(await screen.findByRole('status')).toHaveTextContent('−۲٬۰۰۱');
    expect(screen.queryByRole('button', { name: 'مشاهدهٔ رسید کسر امتیاز' })).toBeNull();
    fireEvent.click(screen.getByRole('button', statementButton));
    expect(await screen.findByRole('alert')).toHaveTextContent('دسترسی به سابقهٔ صدور تأیید نشد');
    expect(screen.queryByRole('definition')).toBeNull();
    expect(screen.queryByRole('button', statementButton)).toBeNull();
    expect(jest.mocked(writeThroughGateway).mock.calls.map(([, request]) => request.path)).toEqual([
      '/v1/rewards/me/issuance/outcome',
      ...Array<string>(4).fill('/v1/rewards/me/issuance/statement'),
    ]);
  });

  it('retires a displayed statement when a different reviewed issuance arrives in the same login', async () => {
    jest.mocked(currentSession).mockResolvedValue(session);
    jest
      .mocked(writeThroughGateway)
      .mockResolvedValueOnce(match(issuedBreakdown))
      .mockResolvedValueOnce(match(reversedBreakdown))
      .mockResolvedValueOnce(reply(issuedStatement))
      .mockResolvedValueOnce(reply(reversedStatement));
    const first = await lookupIssuance(session, { reference: issued.issuanceId });
    const next = await lookupIssuance(session, { reference: revoked.issuanceId });
    const props = { csrf: session.csrfToken, submission: mintSubmissionId(session) };
    const view = render(<IssuanceLookup {...props} initialResult={first} />);
    fireEvent.click(screen.getByRole('button', statementButton));
    expect(await screen.findByRole('status')).toHaveTextContent('۱۲٬۳۴۵');
    view.rerender(<IssuanceLookup {...props} initialResult={next} />);
    expect(screen.getByRole('status')).not.toHaveTextContent(/صورت‌حساب|۱۲٬۳۴۵/);
    fireEvent.click(screen.getByRole('button', statementButton));
    expect(await screen.findByRole('status')).toHaveTextContent('−۲٬۰۰۱');
    expect(writeThroughGateway).toHaveBeenLastCalledWith(
      session,
      expect.objectContaining({
        body: { issuanceId: revoked.issuanceId },
      }),
    );
  });

  it('discards a late response after a tenant switch and blocks duplicate reads', async () => {
    const response = reply(issuedStatement);
    let finish!: (value: typeof response) => void;
    const late = new Promise<typeof response>((resolve) => {
      finish = resolve;
    });
    jest
      .mocked(writeThroughGateway)
      .mockResolvedValueOnce(match(issuedBreakdown))
      .mockReturnValueOnce(late);
    const view = search(issued.issuanceId);
    const button = await screen.findByRole('button', statementButton);
    fireEvent.click(button);
    expect(button).toBeDisabled();
    expect(screen.queryByRole('status')).toBeNull();
    fireEvent.click(button);
    await waitFor(() => expect(writeThroughGateway).toHaveBeenCalledTimes(2));
    const other = member('ORG-B');
    jest.mocked(currentSession).mockResolvedValue(other);
    view.rerender(<IssuanceLookup csrf={other.csrfToken} submission={mintSubmissionId(other)} />);
    await act(async () => finish(response));
    expect(screen.queryByRole('status')).toBeNull();
    expect(screen.queryByRole('button', statementButton)).toBeNull();
    expect(screen.getByRole('textbox')).not.toHaveAttribute('readonly');
    expect(writeThroughGateway).toHaveBeenCalledTimes(2);
  });
});

it('reconciles one simulated receipt after a late reversal and blocks repeat clicks while pending', async () => {
  const session = member();
  const receiptRef = 'ab'.repeat(32);
  const reply = {
    kind: 'CREATED' as const,
    correlationId: 'test',
    data: { source: 'FIXTURE', receipt: { ...reversedBreakdown, receiptRef } },
  };
  let finish!: (value: typeof reply) => void;
  const late = new Promise<typeof reply>((resolve) => {
    finish = resolve;
  });
  jest.mocked(currentSession).mockResolvedValue(session);
  jest
    .mocked(writeThroughGateway)
    .mockResolvedValueOnce(match(beforeReversal))
    .mockResolvedValueOnce(match(reversedBreakdown))
    .mockReturnValueOnce(late)
    .mockResolvedValueOnce({ kind: 'FORBIDDEN', correlationId: 'test' });
  const view = render(
    <IssuanceLookup csrf={session.csrfToken} submission={mintSubmissionId(session)} />,
  );
  const input = screen.getByRole('textbox');
  const lookup = screen.getByRole('button', { name: 'جست‌وجوی امتیاز صدور' });
  const receipt = { name: 'مشاهدهٔ رسید کسر امتیاز' };
  fireEvent.change(input, { target: { value: revoked.issuanceId } });
  fireEvent.click(lookup);
  const recheck = await screen.findByRole('button', { name: /بررسی دوبارهٔ امتیاز همین صدور/ });
  expect(screen.queryByRole('button', receipt)).toBeNull();
  fireEvent.click(recheck);
  const button = await screen.findByRole('button', receipt);
  expect(screen.getByRole('status')).toHaveTextContent(changed);
  fireEvent.click(button);
  expect(button).toBeDisabled();
  expect(lookup).toBeDisabled();
  expect(recheck).toBeDisabled();
  expect(screen.queryByRole('status')).toBeNull();
  fireEvent.click(button);
  finish(reply);
  expect(await screen.findByText(receiptRef)).toHaveAttribute('dir', 'ltr');
  const status = screen.getByRole('status');
  expect(status.closest('form')).toHaveAttribute('dir', 'rtl');
  expect(status).toHaveTextContent('رسید آزمایشی کسر امتیاز تأیید شد');
  expect(status).toHaveTextContent('اعتبار قابل خرج ایجاد نمی‌کنند');
  expect(status).toHaveTextContent(changed);
  expect(
    within(status)
      .getAllByRole('definition')
      .map((item) => item.textContent),
  ).toEqual(['۵٬۰۰۰', '−۲٬۹۹۹', '۲٬۰۰۱', '−۲٬۰۰۱', '۰']);
  expect(view.container.innerHTML).not.toMatch(/private-|recheckRef|issuanceId|COMPENSATED/);
  expect(window.location.href).not.toContain(receiptRef);
  expect(writeThroughGateway).toHaveBeenCalledTimes(3);
  expect(writeThroughGateway).toHaveBeenLastCalledWith(
    session,
    expect.objectContaining({
      method: 'POST',
      path: '/v1/rewards/me/issuance/compensation-receipt',
      idempotency: 'NONE',
      body: { issuanceId: revoked.issuanceId },
    }),
  );
  fireEvent.click(screen.getByRole('button', receipt));
  expect(await screen.findByRole('alert')).toHaveTextContent('دسترسی به سابقهٔ صدور تأیید نشد');
  expect(view.container.innerHTML).not.toContain(receiptRef);
  expect(view.container.innerHTML).not.toMatch(/۲٬۰۰۱|۵٬۰۰۰|۲٬۹۹۹/);
  expect(screen.queryByRole('button', receipt)).toBeNull();
});

it('retries missing and unavailable receipts without replaying the lookup or exposing stale amounts', async () => {
  const session = member();
  const receiptRef = '01'.repeat(32);
  jest.mocked(currentSession).mockResolvedValue(session);
  jest
    .mocked(writeThroughGateway)
    .mockResolvedValueOnce(match(reversedBreakdown))
    .mockResolvedValueOnce({
      kind: 'CREATED',
      correlationId: 'test',
      data: { source: 'FIXTURE', receipt: null },
    })
    .mockRejectedValueOnce(new Error('private-error'))
    .mockResolvedValueOnce({
      kind: 'CREATED',
      correlationId: 'test',
      data: { source: 'FIXTURE', receipt: { ...reversedBreakdown, receiptRef } },
    });
  const view = render(
    <IssuanceLookup csrf={session.csrfToken} submission={mintSubmissionId(session)} />,
  );
  const input = screen.getByRole('textbox');
  fireEvent.change(input, { target: { value: revoked.issuanceId } });
  fireEvent.click(screen.getByRole('button', { name: 'جست‌وجوی امتیاز صدور' }));
  fireEvent.click(await screen.findByRole('button', { name: 'مشاهدهٔ رسید کسر امتیاز' }));
  for (const message of ['رسید کسر امتیاز پیدا نشد', 'رسید کسر امتیاز تأیید نشد']) {
    expect(await screen.findByRole('alert')).toHaveTextContent(message);
    expect(view.container.innerHTML).not.toMatch(/private-|۲٬۰۰۱|۵٬۰۰۰|۲٬۹۹۹/);
    expect(screen.queryByRole('status')).toBeNull();
    fireEvent.click(
      screen.getByRole('button', { name: 'تلاش دوباره برای دریافت رسید کسر امتیاز' }),
    );
  }
  expect(await screen.findByText(receiptRef)).toBeVisible();
  expect(screen.getByRole('status')).not.toHaveTextContent(unchanged);
  expect(jest.mocked(writeThroughGateway).mock.calls.map(([, call]) => call.path)).toEqual([
    '/v1/rewards/me/issuance/outcome',
    ...Array<string>(3).fill('/v1/rewards/me/issuance/compensation-receipt'),
  ]);
  fireEvent.change(input, { target: { value: issued.issuanceId } });
  expect(screen.queryByText(receiptRef)).toBeNull();
  expect(screen.queryByRole('button', { name: /رسید کسر امتیاز/ })).toBeNull();
});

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
