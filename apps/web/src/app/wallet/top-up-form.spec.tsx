import { fireEvent, render } from '@testing-library/react';
import { axe } from 'jest-axe';

import { TopUpForm } from './TopUpForm';
import type { TopUpFormState } from './form-state';

/**
 * `TopUpForm`, in every state its own action can put it in. Same technique
 * as `driver-forms.spec.tsx`: `useActionState` is stubbed so a state can be
 * rendered directly without a server action actually running.
 */

let currentState: TopUpFormState | undefined;
let pending = false;

jest.mock('react', () => {
  const actual = jest.requireActual('react');
  return {
    ...actual,
    useActionState: (_action: unknown, initial: TopUpFormState) =>
      [currentState ?? initial, '/wallet#action', pending] as const,
  };
});

const CSRF = 'csrf-token-for-this-session';
const SUBMISSION = 'sub_AAAAAAAAAAAAAAAAAAAA';

afterEach(() => {
  currentState = { kind: 'IDLE' };
  pending = false;
});

function renderForm(state: TopUpFormState = { kind: 'IDLE' }, isPending = false) {
  currentState = state;
  pending = isPending;
  return render(<TopUpForm walletId="WLT_1" csrfToken={CSRF} submissionId={SUBMISSION} />);
}

describe('TopUpForm', () => {
  it('explains a terminal decline without offering the spent submission key again', () => {
    const { container, getByText, queryByRole } = renderForm({
      kind: 'DECLINED',
      correlationId: 'COR_3',
    });
    expect(getByText(/افزایش موجودی نمایشی رد شد/)).toHaveTextContent('COR_3');
    expect(queryByRole('button')).toBeNull();
    expect(container.querySelector('form')).toBeNull();
  });

  it('keeps an unconfirmed top-up locked without claiming the balance is unchanged', () => {
    const { container, getByRole } = renderForm({
      kind: 'UNCONFIRMED',
      correlationId: 'COR_4',
      submissionId: SUBMISSION,
      values: { amountMinor: '1000' },
    });
    expect(container).toHaveTextContent('ممکن است ذخیره شده باشد');
    expect(container).toHaveTextContent('COR_4');
    expect(container).not.toHaveTextContent(/مبلغی به کیف پول اضافه نشد|موجودی تغییر نکرد/);
    expect(getByRole('button')).toBeDisabled();
  });

  it('links an unconfirmed response to a read outside the locked form before a reload', async () => {
    currentState = {
      kind: 'UNCONFIRMED',
      correlationId: 'COR_4',
      submissionId: SUBMISSION,
      values: { amountMinor: '1000' },
    };
    const href = '/wallet?unresolved=true&paymentRefresh=true&ctx=scope#payment-history';
    const { container, getByRole } = render(
      <TopUpForm
        walletId="WLT_1"
        csrfToken={CSRF}
        submissionId={SUBMISSION}
        recheck={{ context: 'scope', paymentRefresh: 'true' }}
      />,
    );
    const link = getByRole('link', { name: /بررسی دوبارهٔ پرداخت‌های تعیین‌تکلیف‌نشده/ });
    expect(link).toHaveAttribute('href', href);
    expect(link.closest('form')).toBeNull();
    expect(getByRole('button')).toBeDisabled();
    expect(container).not.toHaveTextContent('رها کردن و ثبت درخواست تازه');
    expect(await axe(container)).toHaveNoViolations();
  });

  it('has no card field, bank name or trust-badge wording — a simulation says so, not a payment box', () => {
    const { container } = renderForm();
    expect(container.querySelector('[name="cardNumber"]')).toBeNull();
    expect(container.textContent).not.toMatch(/کارت|بانک|پرداخت امن/);
  });

  it('names the one field it collects', () => {
    const { container } = renderForm();
    expect(container.querySelector('[name="amountMinor"]')).toBeInTheDocument();
  });

  it('shows the field error the service named', () => {
    const { getByText, container } = renderForm({
      kind: 'INVALID',
      submissionId: SUBMISSION,
      values: { amountMinor: '0' },
      fieldErrors: { amountMinor: 'مبلغ باید بیشتر از صفر باشد' },
      message: null,
    });
    expect(getByText('مبلغ باید بیشتر از صفر باشد')).toBeInTheDocument();
    expect(container.querySelector('[name="amountMinor"]')).toHaveAttribute('aria-invalid', 'true');
  });

  it('shows a session-expired banner distinctly from a tampered-request banner', () => {
    const expired = renderForm({ kind: 'REFUSED', reason: 'NO_SESSION' });
    expect(expired.getByText(/نشست شما پایان یافته/)).toBeInTheDocument();

    const tampered = renderForm({ kind: 'REFUSED', reason: 'CSRF' });
    expect(tampered.getByText(/این درخواست معتبر شناخته نشد/)).toBeInTheDocument();
  });

  it('says the provider could not be read and nothing was sent when the action withheld it (PR 361 r4)', () => {
    const { getByText, queryByText } = renderForm({ kind: 'REFUSED', reason: 'PROVIDER_UNKNOWN' });
    expect(getByText('درخواست ارسال نشد')).toBeInTheDocument();
    expect(getByText(/فرستاده نشد و چیزی تغییر نکرد/)).toBeInTheDocument();
    expect(queryByText(/این درخواست معتبر شناخته نشد/)).not.toBeInTheDocument();
  });

  it('a session only unavailable: says so, not "ended", with no accessibility violations', async () => {
    const { container, getByText, queryByText } = renderForm({
      kind: 'REFUSED',
      reason: 'SESSION_UNAVAILABLE',
    });
    expect(getByText(/همین حالا در دسترس نیست/)).toBeInTheDocument();
    expect(queryByText(/پایان یافته/)).toBeNull();
    expect(await axe(container)).toHaveNoViolations();
  });

  it('shows the correlation id on a forbidden or failed attempt', () => {
    const forbidden = renderForm({ kind: 'FORBIDDEN', correlationId: 'COR_1' });
    expect(forbidden.getByText(/COR_1/)).toBeInTheDocument();

    const failed = renderForm({ kind: 'FAILED', status: 503, correlationId: 'COR_2' });
    expect(failed.getByText(/COR_2/)).toBeInTheDocument();
  });

  it('offers a fresh key only after reloading the wallet following a verified decline', async () => {
    const declined = renderForm({
      kind: 'DECLINED',
      correlationId: 'corr-declined',
    });
    const notice = declined.getByText(/افزایش موجودی نمایشی رد شد/);
    expect(notice).toHaveTextContent('corr-declined');
    expect(notice).toHaveTextContent('مبلغی به کیف پول اضافه نشد');
    expect(notice).toHaveTextContent('صفحه را تازه کنید');
    expect(declined.container.querySelector('[name="submission"]')).toBeNull();
    expect(await axe(declined.container)).toHaveNoViolations();
    declined.unmount();

    currentState = undefined;
    const { container, getByRole } = render(
      <TopUpForm walletId="WLT_1" csrfToken={CSRF} submissionId="fresh-key" />,
    );
    expect(container.querySelector('[name="submission"]')).toHaveValue('fresh-key');
    expect(container.querySelector('[name="amountMinor"]')).toHaveValue('');
    expect(getByRole('button')).toBeEnabled();
    expect(await axe(container)).toHaveNoViolations();
  });

  it('disables submission while pending', () => {
    const { getByRole } = renderForm({ kind: 'IDLE' }, true);
    expect(getByRole('button', { name: /در حال ثبت/ })).toBeDisabled();
  });

  it('has no accessibility violations', async () => {
    const { container } = renderForm();
    expect(await axe(container)).toHaveNoViolations();
  });
});

it('hydrates the held key and amount, and disables editing and submission after a reload', () => {
  currentState = undefined;
  const { container, getByRole } = render(
    <TopUpForm
      walletId="WLT_1"
      csrfToken={CSRF}
      submissionId="fresh-key"
      initialState={{ kind: 'HELD', submissionId: SUBMISSION, values: { amountMinor: '1000' } }}
    />,
  );
  expect(container.querySelector('[name="submission"]')).toHaveValue(SUBMISSION);
  expect(container.querySelector('[name="amountMinor"]')).toHaveValue('1000');
  expect(container.querySelector('[name="amountMinor"]')).toHaveAttribute('readonly');
  expect(getByRole('button')).toBeDisabled();
});

it('replaces edited values with the server-held amount when another tab wins the reservation', () => {
  const view = renderForm();
  const input = view.container.querySelector('[name="amountMinor"]')!;
  fireEvent.change(input, { target: { value: '2000' } });
  currentState = { kind: 'HELD', submissionId: SUBMISSION, values: { amountMinor: '1000' } };
  view.rerender(<TopUpForm walletId="WLT_1" csrfToken={CSRF} submissionId="other-tab-key" />);
  expect(view.container.querySelector('[name="amountMinor"]')).toHaveValue('1000');
  expect(view.container.querySelector('[name="submission"]')).toHaveValue(SUBMISSION);
  expect(view.getByRole('button')).toBeDisabled();
});
