import { act, fireEvent, render, screen } from '@testing-library/react';

import { CSRF_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
import type { SupplierFormState } from './supplier-form-state';
import {
  reviewDecision,
  reviewQualification,
  reviewRegistration,
} from './supplier-registration.fixture';
import { nonStandardSpelling } from '@/test/orthography';

/**
 * The forms and the notice for an unresolved supplier write, with the real
 * `useActionState`: a held form cannot send, and a form that came back
 * `UNCONFIRMED` cannot send again either — only the page's reconciliation
 * (a new draw of the form) re-enables it.
 */

const act_ = jest.fn<Promise<SupplierFormState<unknown, string>>, [string]>();
const reconcile = jest.fn();
const lookup = jest.fn();
jest.mock('./supplier-actions', () => ({
  submitRegisterSupplier: (...args: unknown[]) => act_('register', ...(args as [])),
  submitQualificationRequest: (...args: unknown[]) => act_('submit', ...(args as [])),
  submitApproveQualification: (...args: unknown[]) => act_('approve', ...(args as [])),
  submitRejectQualification: (...args: unknown[]) => act_('reject', ...(args as [])),
  submitSuspendSupplier: (...args: unknown[]) => act_('suspend', ...(args as [])),
  submitReinstateSupplier: (...args: unknown[]) => act_('reinstate', ...(args as [])),
  reconcileSupplierWrite: (...args: unknown[]) => reconcile(...args),
  readQualificationSubmission: (...args: unknown[]) => lookup(...args),
}));

Object.assign(process.env, {
  API_GATEWAY_URL: 'http://gateway.test:3000',
  OIDC_ISSUER_URL: 'http://keycloak.test/realms/rasta',
  OIDC_CLIENT_ID: 'rasta-web',
  WEB_PUBLIC_ORIGIN: 'http://localhost:3200',
  WEB_SESSION_SECRET: 'a-secret-that-is-long-enough-to-be-a-key',
});

/* eslint-disable @typescript-eslint/no-require-imports */
const forms = require('./SupplierForms') as typeof import('./SupplierForms');
const { UnresolvedSupplierNotice } =
  require('./UnresolvedSupplierNotice') as typeof import('./UnresolvedSupplierNotice');
/* eslint-enable @typescript-eslint/no-require-imports */

const BOUND = {
  supplierId: 'SUP_1',
  csrfToken: 'csrf',
  submissionId: 'sub_AAAAAAAAAAAAAAAAAAAA',
  baseline: 'signed-baseline-token',
};

const FORMS = {
  register: (held: boolean) => (
    <forms.RegisterSupplierForm csrfToken="csrf" submissionId={BOUND.submissionId} held={held} />
  ),
  submit: (held: boolean) => (
    <forms.SubmitQualificationForm {...BOUND} held={held} capabilities={['GOODS_SUPPLY']} />
  ),
  approve: (held: boolean) => (
    <forms.QualificationDecisionGroup>
      <forms.QualificationDecisionForm
        {...BOUND}
        command="APPROVE_QUALIFICATION"
        held={held}
        capabilityLabel="تأمین کالا"
      />
    </forms.QualificationDecisionGroup>
  ),
  reject: (held: boolean) => (
    <forms.QualificationDecisionGroup>
      <forms.QualificationDecisionForm
        {...BOUND}
        command="REJECT_QUALIFICATION"
        held={held}
        capabilityLabel="تأمین کالا"
      />
    </forms.QualificationDecisionGroup>
  ),
  suspend: (held: boolean) => <forms.SuspendSupplierForm {...BOUND} held={held} />,
  reinstate: (held: boolean) => <forms.ReinstateSupplierForm {...BOUND} held={held} />,
};

beforeEach(() => {
  act_.mockReset();
  reconcile.mockReset();
  lookup.mockReset();
});

describe.each(Object.entries(FORMS))('the %s form', (name, draw) => {
  it('has its submit button disabled while the page holds an unresolved write', () => {
    const { container } = render(draw(true));
    const submit = container.querySelector('button[type="submit"]') as HTMLButtonElement;
    expect(submit).toBeDisabled();
    expect(container.querySelector(`[name="${SUBMISSION_FIELD}"]`)).not.toBeNull();
  });

  it('is enabled when nothing is held', () => {
    const { container } = render(draw(false));
    expect(container.querySelector('button[type="submit"]')).toBeEnabled();
  });

  it('stays disabled, with the warning and correlation id, after an UNCONFIRMED answer', async () => {
    act_.mockResolvedValue({ kind: 'UNCONFIRMED', correlationId: `corr-${name}` });
    const { container } = render(draw(false));
    if (name === 'register') await reviewRegistration(container);
    if (name === 'submit') await reviewQualification(container);
    if (name === 'approve' || name === 'reject') await reviewDecision(container);
    await act(async () => {
      fireEvent.submit(container.querySelector('form') as HTMLElement);
    });
    expect(screen.getByText(new RegExp(`corr-${name}`))).toBeInTheDocument();
    expect(container.querySelector('button[type="submit"]')).toBeDisabled();
    if (name === 'register' || name === 'submit' || name === 'approve' || name === 'reject') {
      await act(async () => {
        fireEvent.submit(container.querySelector('form')!);
      });
      expect(act_).toHaveBeenCalledTimes(1);
      expect(screen.getByText(new RegExp(`corr-${name}`))).toBeInTheDocument();
      expect(container.querySelector('button[type="submit"]')).toBeDisabled();
    }
  });
});

describe.each([390, 1280])('applicant receipt at %ipx', (width) => {
  const token = 'signed-lookup-reference';
  const button = 'بررسی رسید درخواست صلاحیت';
  const found = {
    kind: 'FOUND',
    receipt: {
      id: 'QUA_' + 'A'.repeat(60),
      supplierId: BOUND.supplierId,
      capability: 'GOODS_SUPPLY',
      state: 'SUBMITTED',
      supplierStatus: 'ACTIVE',
      current: false,
      submittedAt: '2026-10-23T08:00:00.000Z',
    },
  };

  async function activate(name: string): Promise<void> {
    const control = screen.getByRole('button', { name });
    await act(async () => {
      if (width === 390) {
        fireEvent.touchStart(control);
        fireEvent.touchEnd(control);
      } else {
        control.focus();
        expect(control).toHaveFocus();
      }
      fireEvent.click(control);
    });
  }

  it('checks a lost submission privately and keeps the hold across success, misses and a late read', async () => {
    const viewport = jest.replaceProperty(window, 'innerWidth', width);
    try {
      act_.mockResolvedValueOnce({
        kind: 'UNCONFIRMED',
        correlationId: 'corr-lost',
        recoveryToken: token,
      });
      const { container, rerender } = render(<div dir="rtl">{FORMS.submit(false)}</div>);
      fireEvent.change(container.querySelector('textarea[name="statement"]')!, {
        target: { value: 'شرح خصوصی درخواست' },
      });
      await reviewQualification(container);
      await activate('ارسال درخواست صلاحیت');
      expect(screen.getByText('پیگیری درخواست صلاحیت')).toHaveFocus();
      expect(screen.getByText('corr-lost')).toHaveAttribute('dir', 'ltr');
      expect(container.querySelector('form')).toBeNull();
      expect(container.innerHTML).not.toContain(token);
      expect(container.textContent).not.toContain('شرح خصوصی درخواست');
      expect(lookup).not.toHaveBeenCalled();

      lookup.mockResolvedValueOnce(found);
      await activate(button);
      const [supplierId, reference, proof] = lookup.mock.calls[0]!;
      expect([supplierId, reference, ...proof.entries()]).toEqual([
        BOUND.supplierId,
        token,
        [CSRF_FIELD, BOUND.csrfToken],
      ]);
      const status = screen.getByRole('status');
      expect(status).toHaveTextContent('تأمین کالا');
      expect(status).toHaveTextContent('ارسال‌شده');
      expect(status).toHaveTextContent('این صلاحیت در حال حاضر معتبر نیست');
      expect(status).toHaveTextContent('وضعیت تأمین‌کننده: فعال');
      expect(status.textContent).not.toContain(found.receipt.submittedAt);
      expect(screen.getByText(found.receipt.id)).toHaveClass('break-all');
      expect(screen.getByText(found.receipt.id)).toHaveAttribute('dir', 'ltr');
      expect(screen.getByText(/برای رفع محدودیت ارسال/)).toBeInTheDocument();
      expect(nonStandardSpelling(container.textContent ?? '')).toBeNull();

      // Missing, expired and foreign all arrive as UNAVAILABLE. Transport failures look identical.
      lookup.mockResolvedValueOnce({ kind: 'UNAVAILABLE' }).mockRejectedValueOnce(new Error(token));
      await activate(button);
      const warning = status.textContent;
      expect(warning).toContain('نتوانستیم رسید این درخواست را تأیید کنیم');
      expect(warning).not.toContain(found.receipt.id);
      await activate(button);
      expect(status.textContent).toBe(warning);
      expect(container.innerHTML).not.toContain(token);

      let finish!: (value: typeof found) => void;
      lookup.mockReturnValueOnce(
        new Promise<typeof found>((resolve) => {
          finish = resolve;
        }),
      );
      await activate(button);
      expect(screen.getByRole('button')).toBeDisabled();
      expect(status).toHaveAttribute('aria-busy', 'true');
      fireEvent.click(screen.getByRole('button'));
      expect(lookup).toHaveBeenCalledTimes(4);
      rerender(<div dir="rtl">{FORMS.submit(true)}</div>);
      await act(async () => finish(found));
      expect(screen.queryByText(found.receipt.id)).toBeNull();
      expect(screen.queryByText(button)).toBeNull();
      expect(container.querySelector('button[type="submit"]')).toBeDisabled();
      expect(act_).toHaveBeenCalledTimes(1);
      expect(reconcile).not.toHaveBeenCalled();
    } finally {
      viewport.restore();
    }
  });
});

describe('the notice', () => {
  const request = {
    id: 'a'.repeat(32),
    key: 'sub_x',
    digest: 'd',
    deadline: null,
    ref: 'corr-lost',
    inFlight: false,
  };
  const notice = (over: Partial<typeof request> = {}, supplierId: string | null = 'SUP_1') => (
    <UnresolvedSupplierNotice
      request={{ ...request, ...over }}
      supplierId={supplierId}
      csrfToken="csrf"
      releaseToken="signed-release-token"
    />
  );

  it('names the correlation id, offers no resend, and asks for the confirmation', () => {
    const { container } = render(notice());
    expect(screen.getByText(/corr-lost/)).toBeInTheDocument();
    expect(container.querySelector('input[type="checkbox"]')).toBeRequired();
    expect(container.querySelector('[name="csrf"]')).toHaveValue('csrf');
    expect(screen.getAllByRole('button')).toHaveLength(1);
    expect(screen.queryByText(/ارسال دوباره همان/)).toBeNull();
  });

  it('names the held request it was drawn for, so a stale form cannot release a newer one', () => {
    const { container } = render(notice());
    expect(container.querySelector('[name="release"]')).toHaveValue('signed-release-token');
  });

  it('falls back to the key as the reference when none was kept, and says a send is under way', () => {
    render(notice({ ref: null as never, inFlight: true }));
    expect(screen.getByText(/sub_x/)).toBeInTheDocument();
    expect(screen.getByText(/هم‌اکنون در حال فرستاده شدن/)).toBeInTheDocument();
  });

  it('uses the standard orthography in what it says', () => {
    const { container } = render(notice({ inFlight: true }, null));
    expect(nonStandardSpelling(container.textContent ?? '')).toBeNull();
  });
});
