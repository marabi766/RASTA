import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { CSRF_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
import { currentSession, missingSessionReason } from '@/server/current-session';
import {
  issuanceHandoffRef,
  type OfflineIssuanceEvidence,
  readIssuanceReceipt,
  readIssuanceStatement,
} from '@/server/rewards';
import { mintSubmissionId } from '@/server/submission';
import { writeThroughGateway } from '@/server/write';
import { issued, member, reversedStatement, revoked } from '@/test/reward-issuance';
import { actingAccessToken } from '@/test/session-token';
import {
  absentOutcome,
  issuedAfterCompensation,
  issuedBreakdown,
  preAwardRevocation,
  reversedBreakdown,
} from './__tests__/issuance-history.fixture';
import { submitIssuanceLookup, submitIssuanceReceipt, submitIssuanceStatements } from './actions';
import { IssuanceHandoff } from './IssuanceHandoff';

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

const session = member();
const evidence = {
  source: 'OFFLINE',
  issuance: {
    organizationId: 'ORG-A',
    beneficiaryUserId: 'USR-TEST',
    issuanceId: issued.issuanceId,
    status: 'ISSUED',
    kind: 'NEW_SALE',
    verified: true,
    simulated: false,
    issuedAt: '2025-01-03T00:00:00.000Z',
    revokedAt: null,
  },
} as const satisfies OfflineIssuanceEvidence;
const { issuance } = evidence;
const revocation = {
  ...issuance,
  status: 'REVOKED',
  revokedAt: '2025-01-04T00:00:00.000Z',
  issuanceId: revoked.issuanceId,
} as const;
const write = jest.mocked(writeThroughGateway);
const active = jest.mocked(currentSession);
const posted = { source: 'FIXTURE', outcome: issuedBreakdown };
const compensated = { source: 'FIXTURE', outcome: reversedBreakdown };
const receipt = { ...reversedBreakdown, receiptRef: '01'.repeat(32) };
const recheck = { name: 'بررسی دوبارهٔ امتیاز این صدور' };
const viewStatement = { name: 'مشاهدهٔ صورت‌حساب صدور' };
const viewReceipt = { name: 'مشاهدهٔ رسید کسر امتیاز' };
const privateFields = /private-|issuanceId|beneficiaryUserId|USR-TEST|ORG-A/;

function policyForm(submission: string, reference: string): FormData {
  const form = new FormData();
  form.set(CSRF_FIELD, session.csrfToken);
  form.set(SUBMISSION_FIELD, submission);
  form.set('handoffRef', reference);
  return form;
}

async function expectDenied(form: FormData): Promise<void> {
  expect(await submitIssuanceLookup(form)).toEqual({ kind: 'forbidden' });
  expect(await submitIssuanceStatements(form, 'single')).toEqual({ kind: 'forbidden' });
  expect(await submitIssuanceReceipt(form)).toEqual({ kind: 'forbidden' });
}

beforeEach(() => {
  write.mockReset();
  active.mockReset().mockResolvedValue(session);
  jest.mocked(missingSessionReason).mockReset().mockResolvedValue('NO_SESSION');
});

it('waits for an explicit lookup and sends only the sealed target through the current session', async () => {
  write.mockResolvedValueOnce({ kind: 'CREATED', correlationId: 'test', data: posted });
  const handoff = IssuanceHandoff({ session, evidence });
  expect(handoff?.props).toStrictEqual({
    csrf: session.csrfToken,
    submission: expect.any(String),
    handoffRef: expect.any(String),
  });
  expect(JSON.stringify(handoff?.props)).not.toMatch(privateFields);
  const { container } = render(handoff);
  expect(container.querySelector('form')).toHaveAttribute('method', 'post');
  expect(container.querySelector('form')).toHaveAttribute('dir', 'rtl');
  expect(container.querySelector('input, a, [action]')).toBeNull();
  expect(screen.getByText(/اعتبار قابل خرج ایجاد نمی‌کنند/)).toBeVisible();
  expect(active).not.toHaveBeenCalled();
  expect(write).not.toHaveBeenCalled();
  const button = screen.getByRole('button', { name: 'بررسی امتیاز این صدور' });
  fireEvent.click(button);
  expect(button).toBeDisabled();
  fireEvent.click(button);

  expect(await screen.findByRole('status')).toHaveTextContent('۱۲٬۳۴۵');
  expect(screen.getByRole('button', viewStatement)).toBeEnabled();
  expect(screen.queryByRole('button', viewReceipt)).toBeNull();
  expect(write).toHaveBeenCalledTimes(1);
  expect(write).toHaveBeenCalledWith(
    session,
    expect.objectContaining({
      path: '/v1/rewards/me/issuance/outcome',
      method: 'POST',
      idempotency: 'NONE',
      body: { issuanceId: issued.issuanceId },
    }),
  );
  expect(container.innerHTML).not.toMatch(privateFields);
  expect(window.location.href).not.toMatch(privateFields);
});

it('inspects the selected deduction and retries only its unavailable receipt in place', async () => {
  write
    .mockResolvedValueOnce({ kind: 'CREATED', correlationId: 'test', data: compensated })
    .mockResolvedValueOnce({
      kind: 'CREATED',
      correlationId: 'test',
      data: { source: 'FIXTURE', statement: reversedStatement },
    })
    .mockResolvedValueOnce({ kind: 'UNKNOWN_OUTCOME', correlationId: 'test' })
    .mockResolvedValueOnce({
      kind: 'CREATED',
      correlationId: 'test',
      data: { source: 'FIXTURE', receipt },
    });
  const { container } = render(
    <IssuanceHandoff session={session} evidence={{ ...evidence, issuance: revocation }} />,
  );
  fireEvent.click(screen.getByRole('button'));
  expect(await screen.findByRole('status')).toHaveTextContent('−۲٬۰۰۱');
  fireEvent.click(screen.getByRole('button', viewStatement));
  expect(await screen.findByRole('status')).toHaveTextContent('صورت‌حساب آزمایشی این صدور');
  expect(screen.getByRole('status')).toHaveTextContent('−۲٬۰۰۱');
  const button = screen.getByRole('button', viewReceipt);
  fireEvent.click(button);
  expect(button).toBeDisabled();
  expect(screen.getByRole('button', viewStatement)).toBeDisabled();
  expect(screen.queryByRole('status')).toBeNull();
  fireEvent.click(button);
  expect(await screen.findByRole('alert')).toHaveTextContent('رسید کسر امتیاز تأیید نشد');
  expect(container).not.toHaveTextContent('−۲٬۰۰۱');
  expect(container).not.toHaveTextContent(receipt.receiptRef);
  fireEvent.click(screen.getByRole('button', { name: 'تلاش دوباره برای دریافت رسید کسر امتیاز' }));
  expect(await screen.findByText(receipt.receiptRef)).toHaveAttribute('dir', 'ltr');
  expect(screen.getByRole('status')).toHaveTextContent('اعتبار قابل خرج ایجاد نمی‌کنند');
  expect(screen.getByRole('status')).toHaveTextContent('−۲٬۰۰۱');
  expect(container.querySelector('input, a, [action]')).toBeNull();
  expect(container.innerHTML).not.toMatch(privateFields);
  expect(window.location.href).not.toContain(receipt.receiptRef);
  expect(active).toHaveBeenCalledTimes(4);
  expect(write.mock.calls).toEqual(
    ['outcome', 'statement', 'compensation-receipt', 'compensation-receipt'].map((path) => [
      session,
      expect.objectContaining({
        path: '/v1/rewards/me/issuance/' + path,
        method: 'POST',
        idempotency: 'NONE',
        body: { issuanceId: revoked.issuanceId },
      }),
    ]),
  );
});

it('cannot use the handoff as proof of a posting or a compensation', async () => {
  const submission = mintSubmissionId(session);
  const ref = issuanceHandoffRef(session, evidence, submission);
  expect(ref).not.toBeNull();
  expect(await readIssuanceStatement(session, ref)).toEqual({ kind: 'forbidden' });
  expect(await readIssuanceReceipt(session, ref)).toEqual({ kind: 'forbidden' });
  expect(await readIssuanceStatement(session, ref, submission)).toEqual({ kind: 'forbidden' });
  expect(await readIssuanceReceipt(session, ref, submission)).toEqual({ kind: 'forbidden' });
  expect(write).not.toHaveBeenCalled();
});

it('rejects substitutions, mixed inputs and changes of context before any follow-up read', async () => {
  const submission = mintSubmissionId(session);
  const other = mintSubmissionId(session);
  const ref = issuanceHandoffRef(session, { ...evidence, issuance: revocation }, submission);
  const otherRef = issuanceHandoffRef(session, evidence, other);
  if (!ref || !otherRef) throw new Error('Expected both policy handoffs');
  write.mockResolvedValueOnce({ kind: 'CREATED', correlationId: 'test', data: compensated });
  const lookup = await submitIssuanceLookup(policyForm(submission, ref));
  if (lookup.kind !== 'found') throw new Error('Expected a verified deduction');
  const proof = lookup.recheckRef;
  await expectDenied(policyForm(submission, otherRef));
  await expectDenied(policyForm(other, proof));
  await expectDenied(policyForm(submission, proof + 'x'));
  for (const field of ['handoffRef', 'recheckRef', 'issuanceReference', SUBMISSION_FIELD]) {
    const mixed = policyForm(submission, proof);
    mixed.append(field, otherRef);
    await expectDenied(mixed);
  }
  const wrongCsrf = policyForm(submission, proof);
  wrongCsrf.set(CSRF_FIELD, 'invalid');
  await expectDenied(wrongCsrf);
  const manual = policyForm(submission, proof);
  manual.delete('handoffRef');
  manual.set('recheckRef', proof);
  await expectDenied(manual);
  const form = policyForm(submission, proof);
  expect(await submitIssuanceReceipt(form, 'reviewed')).toEqual({ kind: 'forbidden' });
  expect(await submitIssuanceStatements(form)).toEqual({ kind: 'forbidden' });
  active.mockResolvedValue(member('ORG-B'));
  await expectDenied(form);
  expect(write).toHaveBeenCalledTimes(1);
});

it('preserves the original policy expiry through a deduction and a confirmed receipt', async () => {
  const start = Date.now();
  const clock = jest.spyOn(Date, 'now').mockReturnValue(start);
  try {
    const submission = mintSubmissionId(session);
    const ref = issuanceHandoffRef(session, { ...evidence, issuance: revocation }, submission);
    if (!ref) throw new Error('Expected a policy handoff');
    write
      .mockResolvedValueOnce({ kind: 'CREATED', correlationId: 'test', data: compensated })
      .mockResolvedValueOnce({
        kind: 'CREATED',
        correlationId: 'test',
        data: { source: 'FIXTURE', receipt },
      });
    const minute = 60_000;
    clock.mockReturnValue(start + 30 * minute);
    const lookup = await submitIssuanceLookup(policyForm(submission, ref));
    if (lookup.kind !== 'found') throw new Error('Expected a verified deduction');
    const result = await submitIssuanceReceipt(policyForm(submission, lookup.recheckRef));
    if (result.kind !== 'receiptConfirmed') throw new Error('Expected a confirmed receipt');
    clock.mockReturnValue(start + 61 * minute);
    for (const expired of [ref, lookup.recheckRef, result.recheckRef]) {
      await expectDenied(policyForm(submission, expired));
    }
    expect(write).toHaveBeenCalledTimes(2);
  } finally {
    clock.mockRestore();
  }
});

it('hides the handoff for missing evidence, foreign owners and an ineligible role', () => {
  const view = render(<IssuanceHandoff session={session} evidence={null} />);
  expect(view.container).toBeEmptyDOMElement();
  for (const other of [member('ORG-B'), member('ORG-A', ['AUDITOR'])]) {
    view.rerender(<IssuanceHandoff session={other} evidence={evidence} />);
    expect(view.container).toBeEmptyDOMElement();
  }
  expect(write).not.toHaveBeenCalled();
});

it.each([
  [
    'policy status alone',
    { source: 'OFFLINE', status: 'ISSUED', verified: true, simulated: false },
  ],
  ['duplicate evidence', [evidence, evidence]],
  ['ambiguous target', { ...evidence, issuanceId: revoked.issuanceId }],
  ['unconfirmed source', { ...evidence, source: 'FIXTURE' }],
  ['missing beneficiary', { ...evidence, issuance: { ...issuance, beneficiaryUserId: undefined } }],
  [
    'foreign beneficiary',
    { ...evidence, issuance: { ...issuance, beneficiaryUserId: 'USR-OTHER' } },
  ],
  ['unverified issuance', { ...evidence, issuance: { ...issuance, verified: false } }],
  ['simulation', { ...evidence, issuance: { ...issuance, simulated: true } }],
  ['invalid ID', { ...evidence, issuance: { ...issuance, issuanceId: 'invalid?id' } }],
  ['future issuance', { ...evidence, issuance: { ...issuance, issuedAt: '2999-01-01T00:00:00Z' } }],
  [
    'early revocation',
    { ...evidence, issuance: { ...revocation, revokedAt: '2024-01-01T00:00:00Z' } },
  ],
  [
    'future revocation',
    { ...evidence, issuance: { ...revocation, revokedAt: '2999-01-01T00:00:00Z' } },
  ],
])('refuses %s before minting a reference', (_reason, invalid) => {
  expect(issuanceHandoffRef(session, invalid, mintSubmissionId(session))).toBeNull();
});

it.each([
  ['organization', member('ORG-B')],
  [
    'beneficiary',
    {
      ...session,
      accessToken: actingAccessToken('ORG-A', ['DRIVER'], {
        sub: session.subject,
        rasta_uid: 'USR-OTHER',
      }),
    },
  ],
  ['role', member('ORG-A', ['OPERATOR'])],
  ['session', { ...session, issuedAt: session.issuedAt + 1 }],
  ['CSRF token', { ...session, csrfToken: 'changed' }],
] as const)('retires the handoff if the %s changed before submission', async (_label, switched) => {
  render(<IssuanceHandoff session={session} evidence={evidence} />);
  active.mockResolvedValue(switched);
  fireEvent.click(screen.getByRole('button'));
  expect(await screen.findByRole('alert')).toHaveTextContent('دسترسی به سابقهٔ صدور تأیید نشد');
  expect(screen.queryByRole('button')).toBeNull();
  expect(write).not.toHaveBeenCalled();
});

it('removes previously confirmed points and the retry when the session ends', async () => {
  write.mockResolvedValueOnce({ kind: 'CREATED', correlationId: 'test', data: posted });
  const { container } = render(<IssuanceHandoff session={session} evidence={evidence} />);
  fireEvent.click(screen.getByRole('button'));
  expect(await screen.findByRole('status')).toHaveTextContent('۱۲٬۳۴۵');
  active.mockResolvedValue(null);
  fireEvent.click(screen.getByRole('button', recheck));
  expect(await screen.findByRole('alert')).toHaveTextContent('نشست شما پایان یافته است');
  expect(container).not.toHaveTextContent('۱۲٬۳۴۵');
  expect(screen.queryByRole('button')).toBeNull();
  expect(write).toHaveBeenCalledTimes(1);
});

it('requires another click for a late posting, clears it on outage and shows a confirmed offset', async () => {
  write
    .mockResolvedValueOnce({ kind: 'CREATED', correlationId: 'test', data: absentOutcome })
    .mockResolvedValueOnce({ kind: 'CREATED', correlationId: 'test', data: posted })
    .mockResolvedValueOnce({ kind: 'UNKNOWN_OUTCOME', correlationId: 'test' })
    .mockResolvedValueOnce({
      kind: 'CREATED',
      correlationId: 'test',
      data: { source: 'FIXTURE', outcome: issuedAfterCompensation },
    });
  const { container } = render(<IssuanceHandoff session={session} evidence={evidence} />);
  fireEvent.click(screen.getByRole('button'));
  expect(await screen.findByRole('alert')).toHaveTextContent('پیدا نشد');
  expect(write).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole('button'));
  expect(await screen.findByRole('status')).toHaveTextContent('۱۲٬۳۴۵');
  fireEvent.click(screen.getByRole('button', recheck));
  expect(await screen.findByRole('alert')).toHaveTextContent('دریافت امتیاز صدور ممکن نشد');
  expect(container).not.toHaveTextContent('۱۲٬۳۴۵');
  expect(screen.queryByRole('link')).toBeNull();
  fireEvent.click(screen.getByRole('button', recheck));
  expect(await screen.findByRole('status')).toHaveTextContent('به‌طور کامل کسر شده است');
  expect(
    screen
      .getAllByRole('definition')
      .map((item) => item.textContent)
      .slice(-2),
  ).toEqual(['−۱۲٬۳۴۵', '۰']);
  expect(write).toHaveBeenCalledTimes(4);
  expect(container.innerHTML).not.toMatch(privateFields);
});

it('discards a late response after changing the policy and shows only the new confirmed outcome', async () => {
  let release!: () => void;
  const waiting = new Promise<void>((resolve) => {
    release = resolve;
  });
  write
    .mockImplementationOnce(async () => {
      await waiting;
      return { kind: 'CREATED', correlationId: 'test', data: posted };
    })
    .mockResolvedValueOnce({ kind: 'CREATED', correlationId: 'test', data: preAwardRevocation });
  const view = render(<IssuanceHandoff session={session} evidence={evidence} />);
  fireEvent.click(screen.getByRole('button'));
  await waitFor(() => expect(write).toHaveBeenCalledTimes(1));
  view.rerender(
    <IssuanceHandoff session={session} evidence={{ ...evidence, issuance: revocation }} />,
  );
  fireEvent.click(screen.getByRole('button'));
  expect(await screen.findByRole('status')).toHaveTextContent('هیچ امتیازی اضافه نشده است');
  await act(async () => {
    release();
    await waiting;
  });
  expect(view.container).not.toHaveTextContent('۱۲٬۳۴۵');
  expect(screen.getByRole('status')).toHaveTextContent('هیچ امتیازی اضافه نشده است');
  expect(screen.queryByRole('button', viewStatement)).toBeNull();
  expect(screen.queryByRole('button', viewReceipt)).toBeNull();
  expect(write).toHaveBeenLastCalledWith(
    session,
    expect.objectContaining({ body: { issuanceId: revoked.issuanceId } }),
  );
});
