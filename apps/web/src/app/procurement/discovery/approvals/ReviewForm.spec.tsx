/** @jest-environment jsdom */
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { SESSION_REFUSAL_MESSAGES } from '@/lib/session-refusal';
import { currentSession } from '@/server/current-session';
import { readApproverInbox } from '@/server/rfq-approver-inbox';
import type { WebSession } from '@/server/session';
import { actingAccessToken } from '@/test/session-token';
import { submitDecision, submitDecisionReceipt, submitReview } from './actions';
import ApprovalsPage from './page';
import { ReviewForm } from './ReviewForm';

jest.mock('@/app/PortalSidebar', () => ({ PortalSidebar: () => null }));
jest.mock('@/app/PortalTenantName', () => ({ PortalTenantName: () => null }));
jest.mock('@/server/current-session', () => ({ currentSession: jest.fn() }));
jest.mock('@/server/env', () => ({
  webServerEnv: () => ({ WEB_SESSION_SECRET: 'test'.repeat(10) }),
}));
jest.mock('@/server/page-context', () => ({
  pageParamsWithContext: () => ({ kind: 'valid', params: {} }),
}));
jest.mock('@/server/rfq-capability', () => ({ rfqEnabled: () => true }));
jest.mock('@/server/rfq-approver-inbox', () => ({
  approverInboxHref: () => '/procurement/discovery/approvals',
  readApproverInbox: jest.fn(),
}));

jest.mock('./actions', () => ({
  submitReview: jest.fn(),
  submitDecision: jest.fn(),
  submitDecisionReceipt: jest.fn(),
}));

const refreshHref = '/procurement/discovery/approvals?refresh=opaque-step&ctx=opaque-scope';

function renderReview(): void {
  render(
    <ReviewForm
      scope="fixture-scope"
      csrf="fixture"
      review="sealed"
      refreshLink={<a href={refreshHref}>به‌روزرسانی این گام</a>}
    />,
  );
}

async function confirmedRetry(): Promise<HTMLButtonElement> {
  const retry = await screen.findByRole<HTMLButtonElement>('button', {
    name: 'تلاش دوباره برای ثبت بررسی',
  });
  expect(screen.getByRole('alert').textContent).toContain('نتیجهٔ ثبت بررسی مشخص نیست.');
  expect(screen.queryByRole('radio')).toBeNull();
  const confirmation = screen.getByRole<HTMLInputElement>('checkbox');
  if (!confirmation.checked) fireEvent.click(confirmation);
  return retry;
}

function expectSameReview(attempts: number): void {
  expect(submitReview).toHaveBeenCalledTimes(attempts);
  for (const [form] of jest.mocked(submitReview).mock.calls)
    expect(Object.fromEntries(form)).toEqual({
      csrf: 'fixture',
      review: 'sealed',
      confirmed: 'yes',
    });
  expect(submitDecision).not.toHaveBeenCalled();
  expect(submitDecisionReceipt).not.toHaveBeenCalled();
}

it('requires confirmation and keeps the same review after losing the server action reply', async () => {
  const submit = jest.mocked(submitReview);
  submit.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({ kind: 'RECORDED' });
  renderReview();
  const checkbox = screen.getByRole('checkbox', { name: /شرایط و مبلغ/ });
  const button = screen.getByRole('button', { name: 'ثبت بررسی این گام' });
  fireEvent.click(button);
  expect(submit).not.toHaveBeenCalled();

  fireEvent.click(checkbox);
  fireEvent.click(button);
  fireEvent.click(await confirmedRetry());
  const status = await screen.findByRole('status');
  expect(status.textContent).toContain('بررسی این گام ثبت شد');
  expect(status.textContent).toContain('به معنای تأیید یا رد درخواست یا صدور سفارش خرید نیست');
  expect(screen.queryByRole('button')).toBeNull();
  expectSameReview(2);
});

it('keeps an unavailable retry uncertain and offers a decision only after a recorded retry with proof', async () => {
  jest
    .mocked(submitReview)
    .mockResolvedValueOnce({ kind: 'UNKNOWN_OUTCOME' })
    .mockResolvedValueOnce({ kind: 'UNAVAILABLE' })
    .mockResolvedValueOnce({ kind: 'RECORDED', proof: 'recorded' });
  renderReview();
  fireEvent.click(screen.getByRole('checkbox'));
  fireEvent.click(screen.getByRole('button'));
  fireEvent.click(await confirmedRetry());
  fireEvent.click(await confirmedRetry());
  const decision = await screen.findByRole('button', { name: 'ثبت تصمیم این گام' });
  expect(decision.hasAttribute('disabled')).toBe(true);
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.getByRole('status').textContent).toContain(
    'به معنای تأیید یا رد درخواست یا صدور سفارش خرید نیست',
  );
  expectSameReview(3);
});

it.each(['NO_SESSION', 'NO_ORGANIZATION', 'SESSION_UNAVAILABLE'] as const)(
  'shows %s on a refused retry without settling the lost review or exposing stale controls',
  async (reason) => {
    jest
      .mocked(submitReview)
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ kind: 'REFUSED', reason });
    renderReview();
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button'));
    fireEvent.click(await confirmedRetry());

    await screen.findByText(SESSION_REFUSAL_MESSAGES[reason]);
    expect(screen.getByRole('alert').textContent).toContain('نتیجهٔ ثبت بررسی مشخص نیست.');
    expect(screen.queryByText(/از همین فرم دوباره تلاش کنید/)).toBeNull();
    expect(screen.queryByRole('status')).toBeNull();
    expect(screen.queryByRole('link')).toBeNull();
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(screen.queryByRole('radio')).toBeNull();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByText(/سفارش خرید|ثبت شد/)).toBeNull();
    expect(document.querySelector('form')).toBeNull();
    expect(document.body.innerHTML).not.toMatch(/fixture|sealed|opaque-step|opaque-scope/);
    expectSameReview(2);
  },
);

it('drops a queued submission when the pending review retry loses its session', async () => {
  jest
    .mocked(submitReview)
    .mockResolvedValueOnce({ kind: 'UNKNOWN_OUTCOME' })
    .mockResolvedValueOnce({ kind: 'REFUSED', reason: 'NO_SESSION' });
  renderReview();
  fireEvent.click(screen.getByRole('checkbox'));
  fireEvent.click(screen.getByRole('button'));
  const retry = await confirmedRetry();
  const form = retry.form;
  if (!form) throw new Error('Missing review form');
  fireEvent.click(retry);
  expect(retry.disabled).toBe(true);
  fireEvent.submit(form);

  await screen.findByText(SESSION_REFUSAL_MESSAGES.NO_SESSION);
  expect(screen.getByRole('alert').textContent).toContain('نتیجهٔ ثبت بررسی مشخص نیست.');
  expect(document.querySelector('form')).toBeNull();
  expectSameReview(2);
});

it('reports a first refusal without claiming a lost review', async () => {
  jest.mocked(submitReview).mockResolvedValueOnce({ kind: 'REFUSED', reason: 'NO_SESSION' });
  renderReview();
  fireEvent.click(screen.getByRole('checkbox'));
  fireEvent.click(screen.getByRole('button'));
  expect((await screen.findByRole('alert')).textContent).toBe(SESSION_REFUSAL_MESSAGES.NO_SESSION);
  expect(document.querySelector('form')).toBeNull();
  expect(screen.queryByRole('link')).toBeNull();
  expectSameReview(1);
});

function confirmStep(): void {
  fireEvent.click(screen.getByRole('checkbox'));
  fireEvent.click(screen.getByRole('button', { name: 'ثبت بررسی این گام' }));
}

async function draftRejection(): Promise<void> {
  jest.mocked(submitReview).mockResolvedValueOnce({ kind: 'RECORDED', proof: 'recorded' });
  confirmStep();
  fireEvent.click(await screen.findByRole('radio', { name: 'رد این گام' }));
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'نیاز به بازبینی' } });
}

async function submitRejection(): Promise<void> {
  renderReview();
  await draftRejection();
  fireEvent.click(screen.getByRole('button', { name: 'ثبت تصمیم این گام' }));
}

describe('review scope', () => {
  function actor(
    id: string,
    role = 'UNION_ADMIN',
    claims: Record<string, unknown> = {},
  ): WebSession {
    return {
      subject: 'subject',
      username: 'test',
      organizationId: 'ORG-A',
      accessToken: actingAccessToken('ORG-A', [role], { rasta_uid: id, ...claims }),
      accessTokenExpiresAt: 2000000000,
      issuedAt: 1900000000,
      csrfToken: 'fixture',
      refreshToken: 'test',
    };
  }
  const reviewer = actor('USR-FIRST');
  const other = actor('USR-SECOND');
  const step = {
    approvalId: 'POA_' + '1'.repeat(26),
    currentStepOrder: 3,
    refreshHref,
    review: 'sealed',
    terms: {
      organizationId: 'ORG-BUYER',
      supplierOrganizationId: 'ORG-SUPPLIER',
      rfqId: 'RFQ_' + '1'.repeat(26),
      quotationId: 'QOT_' + '2'.repeat(26),
      rfqVersion: 6,
      revision: 2,
      quantity: 3,
      unitPriceMinor: '9007199254740993',
      amountMinor: '27021597764222979',
      rank: 1,
      tied: true,
      matrixDigest: 'a'.repeat(64),
      justification: 'زمان تحویل کوتاه‌تر',
    },
  };

  async function page(
    user = reviewer,
    item: typeof step | null = step,
  ): Promise<React.JSX.Element> {
    jest.mocked(currentSession).mockResolvedValueOnce(user);
    const returnHref = '/procurement/discovery/approvals';
    jest
      .mocked(readApproverInbox)
      .mockResolvedValueOnce(
        item
          ? { kind: 'OK', items: [item], returnHref, nextHref: null, first: false }
          : { kind: 'FORBIDDEN' },
      );
    return ApprovalsPage({ searchParams: Promise.resolve({}) });
  }

  function expectFreshStep(): void {
    expect(screen.getByRole<HTMLInputElement>('checkbox').checked).toBe(false);
    expect(screen.getByRole('button', { name: 'ثبت بررسی این گام' })).toBeTruthy();
    expect(screen.queryByRole('radio')).toBeNull();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(document.querySelector('input[name="proof"]')).toBeNull();
    expect(screen.queryByRole('button', { name: 'پیگیری رسید تصمیم' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'تلاش دوباره برای ثبت بررسی' })).toBeNull();
    expect(screen.queryByText('تأیید این گام ثبت شد.')).toBeNull();
    expect(document.body.innerHTML).not.toContain('نیاز به بازبینی');
  }

  it('discards the previous reviewer’s reason and proof and requires a fresh decision in the same organization', async () => {
    const { rerender } = render(await page());
    await draftRejection();
    const renewed = actor('USR-FIRST', 'UNION_ADMIN', { iat: 1900000100 });
    rerender(await page(renewed, { ...step, review: 'resealed' }));
    expect(screen.getByRole<HTMLTextAreaElement>('textbox').value).toBe('نیاز به بازبینی');
    expect(document.querySelector<HTMLInputElement>('input[name="proof"]')?.value).toBe('recorded');

    rerender(await page(other, { ...step, review: 'resealed' }));
    expectFreshStep();
    expectSameReview(1);
    jest.mocked(submitReview).mockResolvedValueOnce({ kind: 'RECORDED', proof: 'fresh-proof' });
    jest.mocked(submitDecision).mockResolvedValueOnce({ kind: 'CONFIRMED', decision: 'APPROVED' });
    confirmStep();
    fireEvent.click(await screen.findByRole('radio', { name: 'تأیید این گام' }));
    fireEvent.click(screen.getByRole('button', { name: 'ثبت تصمیم این گام' }));
    await screen.findByText('تأیید این گام ثبت شد.');
    expect(Object.fromEntries(jest.mocked(submitReview).mock.calls[1]![0])).toEqual({
      csrf: 'fixture',
      review: 'resealed',
      confirmed: 'yes',
    });
    expect(submitDecision).toHaveBeenCalledTimes(1);
    expect(Object.fromEntries(jest.mocked(submitDecision).mock.calls[0]![0])).toEqual({
      csrf: 'fixture',
      proof: 'fresh-proof',
      decision: 'GRANT',
    });
    rerender(await page(reviewer));
    expectFreshStep();
    expect(submitDecisionReceipt).not.toHaveBeenCalled();
  });

  it.each([
    ['subject', { ...reviewer, subject: 'another-subject' }, step],
    ['authority', actor('USR-FIRST', 'ORGANIZATION_ADMIN'), step],
    ['membership', actor('USR-FIRST', 'UNION_ADMIN', { org_ids: ['ORG-A', 'ORG-B'] }), step],
    ['CSRF', { ...reviewer, csrfToken: 'rotated' }, step],
    ['approval step', reviewer, { ...step, currentStepOrder: 4 }],
    ['terms', reviewer, { ...step, terms: { ...step.terms, revision: 3 } }],
    [
      'selection',
      reviewer,
      { ...step, refreshHref: refreshHref.replace('opaque-step', 'new-step') },
    ],
  ] as const)(
    'clears an uncertain review and its confirmation after a change of %s',
    async (_label, user, item) => {
      const { rerender } = render(await page());
      jest.mocked(submitReview).mockResolvedValueOnce({ kind: 'UNKNOWN_OUTCOME' });
      confirmStep();
      await confirmedRetry();
      rerender(await page(user, item));
      expectFreshStep();
      expectSameReview(1);
    },
  );

  it('drops receipt recovery on reviewer change and revocation without replaying the original decision', async () => {
    const { rerender } = render(await page());
    await draftRejection();
    jest.mocked(submitDecision).mockResolvedValueOnce({ kind: 'UNKNOWN_OUTCOME' });
    fireEvent.click(screen.getByRole('button', { name: 'ثبت تصمیم این گام' }));
    await screen.findByRole('button', { name: 'پیگیری رسید تصمیم' });
    rerender(await page(reviewer, { ...step, review: 'resealed' }));
    expect(screen.getByRole('button', { name: 'پیگیری رسید تصمیم' })).toBeTruthy();
    rerender(await page(other));
    expectFreshStep();
    await draftRejection();
    rerender(await page(actor('USR-SECOND', 'AUDITOR'), null));
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(document.querySelector('input[name="proof"]')).toBeNull();
    expect(document.body.innerHTML).not.toContain('نیاز به بازبینی');
    rerender(await page(other));
    expectFreshStep();
    expect(submitDecision).toHaveBeenCalledTimes(1);
    expect(submitDecisionReceipt).not.toHaveBeenCalled();
  });

  it('ignores a refused receipt returned after a reviewer switch', async () => {
    let resolveReceipt!: (result: Awaited<ReturnType<typeof submitDecisionReceipt>>) => void;
    jest.mocked(submitDecisionReceipt).mockReturnValueOnce(
      new Promise((resolve) => {
        resolveReceipt = resolve;
      }),
    );
    const { rerender } = render(await page());
    await draftRejection();
    jest.mocked(submitDecision).mockRejectedValueOnce(new Error('offline'));
    fireEvent.click(screen.getByRole('button', { name: 'ثبت تصمیم این گام' }));
    fireEvent.click(await screen.findByRole('button', { name: 'پیگیری رسید تصمیم' }));
    expect(submitDecisionReceipt).toHaveBeenCalledTimes(1);
    rerender(await page(other));
    await act(async () => {
      resolveReceipt({ kind: 'REFUSED', reason: 'NO_SESSION' });
    });
    expectFreshStep();
    expect(screen.queryByText('نتیجهٔ ثبت تصمیم مشخص نیست.')).toBeNull();
    expect(submitDecision).toHaveBeenCalledTimes(1);
  });

  it('ignores a proof returned after a reviewer switch', async () => {
    let resolveReview!: (result: Awaited<ReturnType<typeof submitReview>>) => void;
    jest.mocked(submitReview).mockReturnValueOnce(
      new Promise((resolve) => {
        resolveReview = resolve;
      }),
    );
    const { rerender } = render(await page());
    confirmStep();
    expectSameReview(1);
    rerender(await page(other));
    await act(async () => {
      resolveReview({ kind: 'RECORDED', proof: 'late-proof' });
    });
    expectFreshStep();
    expectSameReview(1);
  });
});

it('offers only the supplied step refresh in the unavailable decision warning without replay', async () => {
  jest.mocked(submitDecision).mockResolvedValueOnce({ kind: 'UNAVAILABLE' });
  await submitRejection();
  const warning = await screen.findByRole('alert');
  const refresh = within(warning).getByRole('link', { name: 'به‌روزرسانی این گام' });
  expect(screen.getAllByRole('link')).toEqual([refresh]);
  expect(refresh.getAttribute('href')).toBe(refreshHref);
  expect(warning.textContent).toContain('تصمیم دوباره ارسال نمی‌شود');
  expect(warning.textContent).toContain('صدور سفارش خرید را تأیید نمی‌کند');
  expect(screen.queryByText('رد این گام ثبت شد.')).toBeNull();
  expect(document.querySelector('form')).toBeNull();
  expect(document.body.innerHTML).not.toMatch(/نیاز به بازبینی|recorded|fixture|sealed/);
  refresh.addEventListener('click', (event) => event.preventDefault(), { once: true });
  fireEvent.click(refresh);
  expect(submitReview).toHaveBeenCalledTimes(1);
  expect(submitDecision).toHaveBeenCalledTimes(1);
  expect(submitDecisionReceipt).not.toHaveBeenCalled();
});

it('withholds the previous session’s step link when a decision is refused', async () => {
  jest.mocked(submitDecision).mockResolvedValueOnce({ kind: 'REFUSED', reason: 'NO_SESSION' });
  await submitRejection();
  expect((await screen.findByRole('alert')).textContent).toBe(SESSION_REFUSAL_MESSAGES.NO_SESSION);
  expect(screen.queryByRole('link')).toBeNull();
  expect(screen.queryByRole('button')).toBeNull();
  expect(submitDecision).toHaveBeenCalledTimes(1);
  expect(submitDecisionReceipt).not.toHaveBeenCalled();
});

it.each([
  ['NO_SESSION', /نشست شما پایان یافته است/],
  ['NO_ORGANIZATION', /هیچ سازمانی انتخاب نشده است/],
  ['SESSION_UNAVAILABLE', /بررسی نشست شما موقتاً ممکن نیست/],
] as const)(
  'ends receipt recovery on %s without settling or replaying the lost decision',
  async (reason, message) => {
    jest.mocked(submitDecision).mockRejectedValueOnce(new Error('offline'));
    jest.mocked(submitDecisionReceipt).mockResolvedValueOnce({ kind: 'REFUSED', reason });
    await submitRejection();
    const retry = await screen.findByRole<HTMLButtonElement>('button', {
      name: 'پیگیری رسید تصمیم',
    });
    const form = retry.form;
    if (!form) throw new Error('Missing receipt form');
    fireEvent.click(retry);
    expect(retry.disabled).toBe(true);
    fireEvent.submit(form);

    await screen.findByText(message);
    const alert = screen.getByRole('alert');
    expect(alert.textContent).toContain('نتیجهٔ ثبت تصمیم مشخص نیست.');
    expect(alert.textContent).toContain('تصمیم را دوباره ارسال نکنید');
    expect(screen.queryByRole('status')).toBeNull();
    expect(screen.queryByRole('link')).toBeNull();
    expect(screen.queryByRole('button')).toBeNull();
    expect(document.querySelector('form')).toBeNull();
    expect(document.body.innerHTML).not.toMatch(
      /fixture|sealed|recorded|opaque-step|opaque-scope|نیاز به بازبینی/,
    );
    expect(screen.queryByText(/سفارش خرید|ثبت شد|ارسال نشد|دوباره بفرستید/)).toBeNull();
    expect(submitReview).toHaveBeenCalledTimes(1);
    expect(submitDecision).toHaveBeenCalledTimes(1);
    expect(submitDecisionReceipt).toHaveBeenCalledTimes(1);
    expect(jest.mocked(submitDecisionReceipt).mock.calls[0]?.[0]).toBe(
      jest.mocked(submitDecision).mock.calls[0]?.[0],
    );
  },
);

it('requires a decision after review and only recovers the original rejection after a lost reply', async () => {
  jest.mocked(submitReview).mockResolvedValueOnce({ kind: 'RECORDED', proof: 'recorded' });
  jest.mocked(submitDecision).mockRejectedValueOnce(new Error('offline'));
  jest
    .mocked(submitDecisionReceipt)
    .mockRejectedValueOnce(new TypeError('interrupted receipt read'))
    .mockResolvedValueOnce({ kind: 'UNAVAILABLE' })
    .mockResolvedValueOnce({ kind: 'UNKNOWN_OUTCOME' })
    .mockResolvedValueOnce({ kind: 'CONFIRMED', decision: 'REJECTED' });
  renderReview();
  expect(screen.queryByRole('radio')).toBeNull();
  fireEvent.click(screen.getByRole('checkbox'));
  fireEvent.click(screen.getByRole('button'));
  const button = await screen.findByRole('button', { name: 'ثبت تصمیم این گام' });
  expect(button.hasAttribute('disabled')).toBe(true);
  const grant = screen.getByRole('radio', { name: 'تأیید این گام' });
  const reject = screen.getByRole('radio', { name: 'رد این گام' });
  expect(grant.id).not.toBe(reject.id);
  expect(screen.getByText('تأیید این گام').getAttribute('for')).toBe(grant.id);
  expect(screen.getByText('رد این گام').getAttribute('for')).toBe(reject.id);
  fireEvent.click(grant);
  expect(button.hasAttribute('disabled')).toBe(false);
  fireEvent.click(reject);
  expect(button.hasAttribute('disabled')).toBe(true);
  fireEvent.change(screen.getByRole('textbox', { name: /دلیل رد/ }), {
    target: { value: 'نیاز به بازبینی' },
  });
  fireEvent.click(button);
  const lookup = { name: 'پیگیری رسید تصمیم' };
  for (const priorLookups of [0, 1, 2, 3]) {
    const retry = await screen.findByRole('button', lookup);
    expect(screen.getAllByRole('button')).toEqual([retry]);
    expect(submitDecision).toHaveBeenCalledTimes(1);
    expect(submitDecisionReceipt).toHaveBeenCalledTimes(priorLookups);
    expect(screen.getByText('نتیجهٔ ثبت تصمیم مشخص نیست.')).toBeTruthy();
    expect(screen.queryByText(/(تأیید|رد) این گام ثبت شد|سفارش خرید صادر شد/)).toBeNull();
    expect(screen.queryByRole('link')).toBeNull();
    expect(screen.queryByRole('radio')).toBeNull();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByText('نیاز به بازبینی')).toBeNull();
    fireEvent.click(retry);
  }
  const receipt = await screen.findByText('رد این گام ثبت شد.');
  expect(receipt.closest('[role="status"]')?.textContent).toContain(
    'این رسید فقط مربوط به تصمیم همین گام است و صدور سفارش خرید را تأیید نمی‌کند.',
  );
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.queryByRole('button')).toBeNull();
  expect(submitDecision).toHaveBeenCalledTimes(1);
  const original = jest.mocked(submitDecision).mock.calls[0]?.[0];
  if (!original) throw new Error('Missing decision form');
  expect(Object.fromEntries(original)).toEqual({
    csrf: 'fixture',
    proof: 'recorded',
    decision: 'REJECT',
    reason: 'نیاز به بازبینی',
  });
  expect(submitDecisionReceipt).toHaveBeenCalledTimes(4);
  for (const [form] of jest.mocked(submitDecisionReceipt).mock.calls) expect(form).toBe(original);
});

it('keeps the reviewed step until a rejection is corrected to 500 normalized code points', async () => {
  jest.mocked(submitReview).mockResolvedValueOnce({ kind: 'RECORDED', proof: 'recorded' });
  jest.mocked(submitDecision).mockResolvedValueOnce({ kind: 'CONFIRMED', decision: 'REJECTED' });
  renderReview();
  fireEvent.click(screen.getByRole('checkbox'));
  fireEvent.click(screen.getByRole('button', { name: 'ثبت بررسی این گام' }));
  const submit = await screen.findByRole('button', { name: 'ثبت تصمیم این گام' });
  fireEvent.click(screen.getByRole('radio', { name: 'رد این گام' }));
  const reason = screen.getByRole<HTMLTextAreaElement>('textbox', { name: /دلیل رد/ });
  const form = reason.form;
  if (!form) throw new Error('Missing decision form');

  // The decomposed alef and the supplementary character each count as one.
  const limit = `ا\u0653${'ب'.repeat(498)}📋`;
  for (const [value, message] of [
    ['', 'دلیل رد را وارد کنید'],
    ['  \n ', 'دلیل رد را وارد کنید'],
    ['دلیل\u202e', 'کنترل جهت متن'],
    [`${limit}ت`, '۱ نویسه کم کنید'],
  ] as const) {
    fireEvent.change(reason, { target: { value } });
    const alert = screen.getByRole('alert');
    expect(alert.textContent).toContain(message);
    expect(reason.getAttribute('aria-describedby')?.split(' ')).toContain(alert.id);
    expect(reason.getAttribute('aria-invalid')).toBe('true');
    expect(reason.value).toBe(value);
    expect(submit.hasAttribute('disabled')).toBe(true);
    fireEvent.click(submit);
    expect(fireEvent.submit(form)).toBe(false);
    expect(submitDecision).not.toHaveBeenCalled();
    expect(submitDecisionReceipt).not.toHaveBeenCalled();
  }

  const corrected = ` ${limit} `;
  fireEvent.change(reason, { target: { value: corrected } });
  expect(screen.queryByRole('alert')).toBeNull();
  expect(reason.hasAttribute('aria-invalid')).toBe(false);
  expect(submit.hasAttribute('disabled')).toBe(false);
  fireEvent.click(submit);
  await screen.findByText('رد این گام ثبت شد.');
  expect(submitReview).toHaveBeenCalledTimes(1);
  expect(submitDecision).toHaveBeenCalledTimes(1);
  expect(submitDecisionReceipt).not.toHaveBeenCalled();
  const decision = jest.mocked(submitDecision).mock.calls[0]?.[0];
  if (!decision) throw new Error('Missing decision form');
  expect(Object.fromEntries(decision)).toEqual({
    csrf: 'fixture',
    proof: 'recorded',
    decision: 'REJECT',
    reason: corrected,
  });
});

it('omits a discarded rejection reason when granting and recovering the reviewed step', async () => {
  jest.mocked(submitReview).mockResolvedValueOnce({ kind: 'RECORDED', proof: 'recorded' });
  const decision = jest.mocked(submitDecision);
  decision.mockRejectedValueOnce(new Error('offline'));
  const receipt = jest.mocked(submitDecisionReceipt);
  receipt.mockResolvedValueOnce({ kind: 'CONFIRMED', decision: 'APPROVED' });

  renderReview();
  fireEvent.click(screen.getByRole('checkbox'));
  fireEvent.click(screen.getByRole('button', { name: 'ثبت بررسی این گام' }));
  const submit = await screen.findByRole('button', { name: 'ثبت تصمیم این گام' });
  fireEvent.click(screen.getByRole('radio', { name: 'رد این گام' }));
  fireEvent.change(screen.getByRole('textbox', { name: /دلیل رد/ }), {
    target: { value: 'ب'.repeat(501) },
  });
  expect(submit.hasAttribute('disabled')).toBe(true);
  fireEvent.click(screen.getByRole('radio', { name: 'تأیید این گام' }));
  expect(screen.queryByRole('textbox')).toBeNull();
  expect(screen.queryByRole('alert')).toBeNull();
  fireEvent.click(submit);

  const recover = await screen.findByRole('button', { name: 'پیگیری رسید تصمیم' });
  expect(screen.getAllByRole('button')).toEqual([recover]);
  expect(screen.queryByRole('checkbox')).toBeNull();
  expect(screen.queryByRole('radio')).toBeNull();
  expect(screen.queryByRole('textbox')).toBeNull();
  expect(screen.queryByText(/recorded/)).toBeNull();
  expect(screen.queryByText(/سفارش خرید .*صادر شد|صدور سفارش خرید .*ثبت شد/)).toBeNull();
  const confirmation = 'تأیید این گام ثبت شد.';
  expect(screen.queryByText(confirmation)).toBeNull();
  expect(receipt).not.toHaveBeenCalled();
  const original = decision.mock.calls[0]?.[0];
  if (!original) throw new Error('Missing decision form');

  fireEvent.click(recover);
  const status = (await screen.findByText(confirmation)).closest('[role="status"]');
  expect(status?.textContent).toContain(
    'این رسید فقط مربوط به تصمیم همین گام است و صدور سفارش خرید را تأیید نمی‌کند.',
  );
  expect(screen.queryByRole('button')).toBeNull();
  expect(screen.queryByRole('checkbox')).toBeNull();
  expect(screen.queryByRole('radio')).toBeNull();
  expect(screen.queryByRole('textbox')).toBeNull();
  expect(screen.queryByText(/recorded/)).toBeNull();
  expect(screen.queryByText(/سفارش خرید .*صادر شد|صدور سفارش خرید .*ثبت شد/)).toBeNull();
  expect(decision).toHaveBeenCalledTimes(1);
  expect(receipt).toHaveBeenCalledTimes(1);
  expect(receipt.mock.calls[0]?.[0]).toBe(original);
  expect(Object.fromEntries(original)).toEqual({
    csrf: 'fixture',
    proof: 'recorded',
    decision: 'GRANT',
  });
});
