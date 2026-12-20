import { fireEvent, render, screen } from '@testing-library/react';
import { axe } from 'jest-axe';

import { BASELINE_FIELD, CSRF_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
import { POLICY_COVERAGES } from '@/lib/asset-record-fields';

import { RecordInspectionForm, RecordPolicyForm } from './AssetRecordForms';
import { submitRecordPolicy } from './record-actions';
import type { RecordFormState } from './record-form-state';

/**
 * The two record forms in every state their own actions can put them in.
 * `useActionState` is stubbed so a state can be rendered without a server action
 * running (the technique of `lifecycle-forms.spec.tsx`).
 */

let currentState: RecordFormState<unknown, string> = { kind: 'IDLE' };
let pending = false;

jest.mock('react', () => {
  const actual = jest.requireActual('react');
  return {
    ...actual,
    useActionState: () => [currentState, '/assets/AST#action', pending] as const,
  };
});
jest.mock('./record-actions', () => ({
  submitRecordPolicy: jest.fn(),
  submitRecordInspection: jest.fn(),
}));

const CSRF = 'csrf-token-for-this-session';
const SUBMISSION = 'sub_AAAAAAAAAAAAAAAAAAAA';
const ASSET = 'AST_01J00000000000000000000000';
/** Opaque to the form: it renders the token the page signed and nothing else of it. */
const BASELINE = 'eyJzaWduZWQiOiJieS10aGUtcGFnZSJ9.sig';
const IDENTITY = {
  assetId: ASSET,
  csrfToken: CSRF,
  submissionId: SUBMISSION,
  baseline: BASELINE,
};

/** Physical-direction utilities that would break the right-to-left layout. */
const PHYSICAL_DIRECTION = /\b(?:m[lr]|p[lr]|left|right|text-left|text-right)-/;

afterEach(() => {
  currentState = { kind: 'IDLE' };
  pending = false;
});

function setState(state: RecordFormState<unknown, string>, isPending = false) {
  currentState = state;
  pending = isPending;
}

const FORMS = [
  {
    name: 'the policy form',
    render: () => render(<RecordPolicyForm {...IDENTITY} />),
    button: 'ثبت بیمه‌نامه',
    busy: 'در حال ثبت…',
    fields: ['policyNumber', 'insurerName', 'coverage', 'validFrom', 'validTo'],
  },
  {
    name: 'the inspection form',
    render: () => render(<RecordInspectionForm {...IDENTITY} />),
    button: 'ثبت معاینهٔ فنی',
    busy: 'در حال ثبت…',
    fields: ['certificateNo', 'result', 'inspectedAt', 'validTo'],
  },
] as const;

describe.each(FORMS)('$name', (form) => {
  it('carries the CSRF token, the submission id and the signed baseline — and no field that names an asset', () => {
    const { container } = form.render();
    expect(container.querySelector(`input[name="${CSRF_FIELD}"]`)).toHaveValue(CSRF);
    expect(container.querySelector(`input[name="${SUBMISSION_FIELD}"]`)).toHaveValue(SUBMISSION);
    expect(container.querySelector(`input[name="${BASELINE_FIELD}"]`)).toHaveValue(BASELINE);
    for (const name of ['assetId', 'id', 'asset', 'expectedVersion', 'documentId']) {
      expect(container.querySelector(`[name="${name}"]`)).toBeNull();
    }
    expect(container.innerHTML).not.toContain(ASSET);
  });

  it('is a plain form post to a server action, so it works before any bundle loads', () => {
    const { container } = form.render();
    expect(container.querySelector('form')?.getAttribute('action')).toBe('/assets/AST#action');
  });

  it('stays closed on a fresh page, and opens once an attempt came back', () => {
    const closed = form.render();
    expect(closed.container.querySelector('details')).not.toHaveAttribute('open');
    closed.unmount();

    setState({ kind: 'UNCONFIRMED', correlationId: 'corr' });
    const reopened = form.render();
    expect(reopened.container.querySelector('details')).toHaveAttribute('open');
  });

  it('requires what the service requires', () => {
    const { container } = form.render();
    for (const name of form.fields) {
      expect(
        container.querySelector(`[data-jalali-for="${name}"]`) ??
          container.querySelector(`[name="${name}"]`),
      ).toBeRequired();
    }
  });

  it('keeps the same submission id when the form comes back invalid', () => {
    setState({
      kind: 'INVALID',
      submissionId: 'sub_BBBBBBBBBBBBBBBBBBBB',
      values: {},
      fieldErrors: {},
      message: 'جمله‌ای از سرویس',
    });
    const { container } = form.render();
    expect(container.querySelector(`input[name="${SUBMISSION_FIELD}"]`)).toHaveValue(
      'sub_BBBBBBBBBBBBBBBBBBBB',
    );
    expect(screen.getByRole('alert')).toHaveTextContent('جمله‌ای از سرویس');
  });

  it('keeps the same submission id after an attempt that could not be confirmed, so a resend is a replay', () => {
    setState({ kind: 'UNCONFIRMED', correlationId: 'corr-unk', submissionId: SUBMISSION });
    const { container } = form.render();
    expect(container.querySelector(`input[name="${SUBMISSION_FIELD}"]`)).toHaveValue(SUBMISSION);
  });

  it('disables the button while a submit is in flight, so a double click is one send', () => {
    setState({ kind: 'IDLE' }, true);
    form.render();
    expect(screen.getByRole('button', { name: form.busy })).toBeDisabled();
  });

  it.each([
    [{ kind: 'REFUSED', reason: 'NO_SESSION' } as const, /نشست شما پایان یافته/],
    [{ kind: 'REFUSED', reason: 'CSRF' } as const, /معتبر شناخته نشد/],
    [{ kind: 'REFUSED', reason: 'SUBMISSION' } as const, /معتبر شناخته نشد/],
    [{ kind: 'FORBIDDEN', correlationId: 'corr-403' } as const, /corr-403/],
    [
      { kind: 'NOT_FOUND', correlationId: 'corr-404' } as const,
      /پیدا نشد یا در سازمان فعال شما نیست/,
    ],
    [{ kind: 'FAILED', status: 503, correlationId: 'corr-503' } as const, /corr-503/],
    [{ kind: 'UNCONFIRMED', correlationId: 'corr-unk' } as const, /corr-unk/],
  ])('says so in Persian for %j', (state, expected) => {
    setState(state);
    form.render();
    expect(screen.getByRole('alert')).toHaveTextContent(expected);
  });

  it('a session only unavailable: says so, not "ended", with no accessibility violations', async () => {
    setState({ kind: 'REFUSED', reason: 'SESSION_UNAVAILABLE' });
    const { container } = form.render();
    expect(screen.getByRole('alert')).toHaveTextContent(/همین حالا در دسترس نیست/);
    expect(screen.getByRole('alert')).not.toHaveTextContent(/پایان یافته/);
    expect(await axe(container)).toHaveNoViolations();
  });

  it('never claims nothing was saved when the outcome is unknown, and does when it is known', () => {
    setState({ kind: 'UNCONFIRMED', correlationId: 'corr-unk' });
    const unknown = form.render();
    expect(screen.getByRole('alert')).not.toHaveTextContent('چیزی ثبت نشد');
    unknown.unmount();

    setState({ kind: 'FAILED', status: 503, correlationId: 'corr-503' });
    form.render();
    expect(screen.getByRole('alert')).toHaveTextContent('چیزی ثبت نشد');
  });

  it('uses no physical-direction utility, and has no accessibility violations', async () => {
    setState({ kind: 'UNCONFIRMED', correlationId: 'corr' });
    const { container } = form.render();
    expect(container.innerHTML).not.toMatch(PHYSICAL_DIRECTION);
    expect(await axe(container)).toHaveNoViolations();
  });
});

describe('the policy form', () => {
  const policy = {
    policyNumber: 'POL-1405-77',
    insurerName: 'بیمه ایران',
    coverage: 'THIRD_PARTY',
    validFrom: '2026-10-01T00:00:00.000Z',
    validTo: '2027-10-01T00:00:00.000Z',
  };

  function enterKey(container: HTMLElement, number: string, insurer: string): void {
    fireEvent.change(container.querySelector('input[name="policyNumber"]')!, {
      target: { value: number },
    });
    fireEvent.change(container.querySelector('input[name="insurerName"]')!, {
      target: { value: insurer },
    });
  }

  it('identifies a normalized match without submitting, rewriting or blocking the draft', () => {
    const { container } = render(<RecordPolicyForm {...IDENTITY} policies={[policy]} />);
    fireEvent.click(screen.getByText('ثبت بیمه‌نامه…'));
    const form = container.querySelector('form')!;
    const submitted = jest.fn();
    form.addEventListener('submit', submitted);
    const number = '  ＰOL-۱۴٠٥-۷۷  ';
    const insurer = ' بيـمه   ايران ';
    enterKey(container, number, insurer);

    const warning = screen.getByRole('alert');
    expect(warning).toHaveTextContent('با همین شماره و شرکت بیمه');
    expect(warning).toHaveTextContent(policy.policyNumber);
    expect(warning).toHaveTextContent(policy.insurerName);
    expect(warning).toHaveTextContent('شخص ثالث');
    expect(warning).toHaveTextContent(/۱۴۰۵.*۱۴۰۶/);
    expect(screen.getByRole('button', { name: 'ثبت بیمه‌نامه' })).toBeEnabled();
    const draft = new FormData(form);
    expect(draft.getAll('policyNumber')).toEqual([number]);
    expect(draft.getAll('insurerName')).toEqual([insurer]);
    expect(draft.getAll(SUBMISSION_FIELD)).toEqual([SUBMISSION]);
    expect(submitted).not.toHaveBeenCalled();
    expect(submitRecordPolicy).not.toHaveBeenCalled();
  });

  it('requires both identifiers on one record and clears the warning as the draft changes', () => {
    const other = { ...policy, insurerName: 'بیمه آسیا', policyNumber: 'POL-1405-78' };
    const { container } = render(<RecordPolicyForm {...IDENTITY} policies={[other, policy]} />);
    enterKey(container, policy.policyNumber, other.insurerName);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    enterKey(container, policy.policyNumber, policy.insurerName);
    expect(screen.getByRole('alert')).toHaveTextContent(policy.insurerName);
    for (const number of ['pol-1405-77', 'POL140577', 'POL‌-1405-77', '']) {
      enterKey(container, number, policy.insurerName);
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    }
  });

  it.each([{ assetId: 'AST_01J00000000000000000000001' }, { csrfToken: 'another-session' }])(
    'drops the draft on an identity switch %o and uses only current history',
    (change) => {
      const { container, rerender } = render(
        <RecordPolicyForm {...IDENTITY} policies={[policy]} />,
      );
      enterKey(container, policy.policyNumber, policy.insurerName);
      expect(screen.getByRole('alert')).toBeInTheDocument();
      rerender(<RecordPolicyForm {...IDENTITY} {...change} policies={[policy]} />);
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      expect(container.querySelector('input[name="policyNumber"]')).toHaveValue('');
      expect(container.querySelector('input[name="insurerName"]')).toHaveValue('');
      enterKey(container, policy.policyNumber, policy.insurerName);
      expect(screen.getByRole('alert')).toBeInTheDocument();
      rerender(<RecordPolicyForm {...IDENTITY} {...change} policies={[]} />);
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    },
  );

  it('replays the exact policy after a lost reply even when the page supplies a fresh key', () => {
    const values = {
      policyNumber: 'POL-1405-77',
      insurerName: 'بیمه ایران',
      coverage: 'THIRD_PARTY',
      premium: '۱۲۰٬۰۰۰٬۰۰۰',
      insuredValue: '9007199254740993',
      validFrom: '2026-10-01',
      validTo: '2027-10-01',
    };
    const { container, rerender } = render(<RecordPolicyForm {...IDENTITY} policies={[policy]} />);
    enterKey(container, 'POL-۱۴۰۵-۷۷', policy.insurerName);
    expect(screen.getByRole('alert')).toHaveTextContent('با همین شماره');
    setState({ kind: 'UNCONFIRMED', correlationId: 'corr-lost', submissionId: SUBMISSION, values });
    rerender(
      <RecordPolicyForm
        {...IDENTITY}
        policies={[policy]}
        submissionId="sub_BBBBBBBBBBBBBBBBBBBB"
      />,
    );

    expect(screen.queryByText(/با همین شماره/)).not.toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('corr-lost');
    expect(screen.getByRole('alert')).toHaveTextContent('بدون ارسال دوبارهٔ درخواست');
    expect(screen.getByRole('alert')).not.toHaveTextContent('صفحه را تازه کنید');
    expect(screen.getByRole('button', { name: 'ارسال دوبارهٔ همین بیمه‌نامه' })).toBeEnabled();
    const form = container.querySelector('form')!;
    const refresh = screen.getByRole('button', { name: 'بررسی دوبارهٔ سوابق بیمه' });
    const replay = screen.getByRole('button', { name: 'ارسال دوبارهٔ همین بیمه‌نامه' });
    expect(refresh).toMatchObject({ type: 'submit', name: 'policyIntent', value: 'refresh' });
    expect(form).toContainElement(refresh);
    expect(replay).toMatchObject({ type: 'submit', name: 'policyIntent', value: 'retry' });
    expect(form).toContainElement(replay);
    const posted = new FormData(form);
    for (const [name, value] of Object.entries({
      ...values,
      [SUBMISSION_FIELD]: SUBMISSION,
      [BASELINE_FIELD]: BASELINE,
      [CSRF_FIELD]: CSRF,
    })) {
      expect(posted.getAll(name)).toEqual([value]);
    }
    for (const [name, value] of Object.entries(values)) {
      const control = form.querySelector(`fieldset [name="${name}"]`);
      expect(control).toBeDisabled();
      expect(control).toHaveValue(value);
    }
    for (const [history, message] of [
      ['MATCH', 'همین مشخصات پیدا شد'],
      ['CONFLICT', 'مشخصات متفاوت است'],
      ['ABSENT', 'پیدا نشد'],
      ['UNAVAILABLE', 'بررسی سوابق ممکن نشد'],
    ] as const) {
      const state = {
        kind: 'UNCONFIRMED',
        correlationId: 'corr-lost',
        submissionId: SUBMISSION,
        values,
        history,
      } as const;
      setState(state);
      rerender(<RecordPolicyForm {...IDENTITY} submissionId="sub_BBBBBBBBBBBBBBBBBBBB" />);
      const alert = screen.getByRole('alert');
      expect(alert).toHaveTextContent(message);
      expect(alert).toHaveTextContent('صدور بیمه‌نامه را تأیید نمی‌کند');
      expect(alert).toHaveTextContent('corr-lost');
      expect(new FormData(form).get(SUBMISSION_FIELD)).toBe(SUBMISSION);
      expect(refresh).toBeEnabled();
      expect(replay).toBeEnabled();
      setState(state, true);
      rerender(<RecordPolicyForm {...IDENTITY} />);
      expect(refresh).toBeDisabled();
      expect(replay).toBeDisabled();
    }
  });

  it('never substitutes the page key when the unresolved request is unavailable', () => {
    setState({ kind: 'UNCONFIRMED', correlationId: 'corr-lost' });
    const { container } = render(<RecordPolicyForm {...IDENTITY} />);
    expect(screen.getByRole('button', { name: 'ارسال دوبارهٔ همین بیمه‌نامه' })).toBeDisabled();
    expect(new FormData(container.querySelector('form')!).get(SUBMISSION_FIELD)).toBe('');
  });

  it('offers exactly the service’s coverages, in Persian, with none chosen', () => {
    const { container } = render(<RecordPolicyForm {...IDENTITY} />);
    const select = container.querySelector('select[name="coverage"]') as HTMLSelectElement;
    expect([...select.options].map((option) => option.value)).toEqual(['', ...POLICY_COVERAGES]);
    expect(select).toHaveValue('');
    expect([...select.options].map((option) => option.text).join(' ')).not.toMatch(/[A-Za-z]/);
  });

  it('takes the two dates as calendar days, and says what the end date means', () => {
    const { container } = render(<RecordPolicyForm {...IDENTITY} />);
    expect(container.querySelector('input[data-jalali-for="validFrom"]')).toHaveAttribute(
      'type',
      'text',
    );
    expect(container.querySelector('input[data-jalali-for="validTo"]')).toHaveAttribute(
      'type',
      'text',
    );
    expect(screen.getByText(/از آغاز این روز دیگر معتبر شمرده نمی‌شود/)).toBeInTheDocument();
  });

  it('leaves the amounts optional, as the service does', () => {
    const { container } = render(<RecordPolicyForm {...IDENTITY} />);
    expect(container.querySelector('input[name="premium"]')).not.toBeRequired();
    expect(container.querySelector('input[name="insuredValue"]')).not.toBeRequired();
  });

  it('puts the field problems at the fields and keeps what was typed', async () => {
    setState({
      kind: 'INVALID',
      submissionId: SUBMISSION,
      values: {
        policyNumber: 'ab',
        insurerName: 'بیمه ایران',
        coverage: 'LIABILITY',
        premium: '۱۲۰',
        insuredValue: '',
        validFrom: '2026-10-01',
        validTo: '2026-09-01',
      },
      fieldErrors: {
        policyNumber: 'شمارهٔ بیمه‌نامه دست‌کم ۳ نویسه باشد',
        validTo: 'تاریخ پایان باید پس از تاریخ شروع باشد',
      },
      message: null,
    });
    const { container } = render(<RecordPolicyForm {...IDENTITY} />);
    expect(screen.getByText('شمارهٔ بیمه‌نامه دست‌کم ۳ نویسه باشد')).toBeInTheDocument();
    expect(screen.getByText('تاریخ پایان باید پس از تاریخ شروع باشد')).toBeInTheDocument();
    expect(container.querySelector('input[name="policyNumber"]')).toHaveValue('ab');
    expect(container.querySelector('select[name="coverage"]')).toHaveValue('LIABILITY');
    expect(container.querySelector('input[name="validTo"]')).toHaveValue('2026-09-01');
    expect(container.querySelector('input[name="premium"]')).toHaveValue('۱۲۰');
    expect(await axe(container)).toHaveNoViolations();
  });
});

describe('the inspection form', () => {
  it('offers exactly the service’s results, in Persian, with none chosen', () => {
    const { container } = render(<RecordInspectionForm {...IDENTITY} />);
    const select = container.querySelector('select[name="result"]') as HTMLSelectElement;
    expect([...select.options].map((option) => option.value)).toEqual([
      '',
      'PASSED',
      'CONDITIONAL',
      'FAILED',
    ]);
    expect(select).toHaveValue('');
    expect([...select.options].map((option) => option.text).join(' ')).not.toMatch(/[A-Za-z]/);
  });

  it('says the end date is the next inspection due, and leaves centre and notes optional', () => {
    const { container } = render(<RecordInspectionForm {...IDENTITY} />);
    expect(screen.getByText(/موعد معاینهٔ بعدی/)).toBeInTheDocument();
    expect(container.querySelector('input[name="centerName"]')).not.toBeRequired();
    expect(container.querySelector('textarea[name="notes"]')).not.toBeRequired();
  });

  it('puts the field problems at the fields and keeps what was typed', async () => {
    setState({
      kind: 'INVALID',
      submissionId: SUBMISSION,
      values: {
        certificateNo: 'INSP-1',
        centerName: '',
        inspectedAt: '2026-09-20',
        validTo: '2026-01-01',
        result: 'FAILED',
        notes: 'لنت',
      },
      fieldErrors: {
        validTo: 'تاریخ پایان اعتبار باید پس از تاریخ معاینه باشد',
      },
      message: null,
    });
    const { container } = render(<RecordInspectionForm {...IDENTITY} />);
    expect(screen.getByText('تاریخ پایان اعتبار باید پس از تاریخ معاینه باشد')).toBeInTheDocument();
    expect(container.querySelector('select[name="result"]')).toHaveValue('FAILED');
    expect(container.querySelector('textarea[name="notes"]')).toHaveValue('لنت');
    expect(await axe(container)).toHaveNoViolations();
  });
});
