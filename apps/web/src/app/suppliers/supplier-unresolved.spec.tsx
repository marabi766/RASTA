import { act, fireEvent, render, screen, within } from '@testing-library/react';

import { CSRF_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
import type { SupplierFormState } from './supplier-form-state';
import {
  reviewDecision,
  reviewSuspension,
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
const registrationLookup = jest.fn();
const readDecision = jest.fn();
const suspensionLookup = jest.fn();
jest.mock('./supplier-actions', () => ({
  submitRegisterSupplier: (...args: unknown[]) => act_('register', ...(args as [])),
  submitQualificationRequest: (...args: unknown[]) => act_('submit', ...(args as [])),
  submitApproveQualification: (...args: unknown[]) => act_('approve', ...(args as [])),
  submitRejectQualification: (...args: unknown[]) => act_('reject', ...(args as [])),
  submitSuspendSupplier: (...args: unknown[]) => act_('suspend', ...(args as [])),
  submitReinstateSupplier: (...args: unknown[]) => act_('reinstate', ...(args as [])),
  reconcileSupplierWrite: (...args: unknown[]) => reconcile(...args),
  readQualificationSubmission: (...args: unknown[]) => lookup(...args),
  readSupplierRegistration: (...args: unknown[]) => registrationLookup(...args),
  readQualificationDecision: (...args: unknown[]) => readDecision(...args),
  readSupplierSuspension: (...args: unknown[]) => suspensionLookup(...args),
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
const SUSPENSION_BOUND = { ...BOUND, supplierName: 'کارگاه نمونه' };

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
  suspend: (held: boolean) => <forms.SuspendSupplierForm {...SUSPENSION_BOUND} held={held} />,
  reinstate: (held: boolean) => <forms.ReinstateSupplierForm {...SUSPENSION_BOUND} held={held} />,
};

beforeEach(() => {
  act_.mockReset();
  reconcile.mockReset();
  lookup.mockReset();
  registrationLookup.mockReset();
  suspensionLookup.mockReset();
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
    if (name === 'suspend' || name === 'reinstate') await reviewSuspension(container);
    await act(async () => {
      fireEvent.submit(container.querySelector('form') as HTMLElement);
    });
    expect(screen.getByText(new RegExp(`corr-${name}`))).toBeInTheDocument();
    expect(container.querySelector('button[type="submit"]')).toBeDisabled();
    await act(async () => {
      fireEvent.submit(container.querySelector('form')!);
    });
    expect(act_).toHaveBeenCalledTimes(1);
    expect(screen.getByText(new RegExp(`corr-${name}`))).toBeInTheDocument();
    expect(container.querySelector('button[type="submit"]')).toBeDisabled();
  });
});

describe.each([390, 1280])('private receipt at %ipx', (width) => {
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

  it('checks only the selected applicant notice after reload and clears the receipt when it changes', async () => {
    const viewport = jest.replaceProperty(window, 'innerWidth', width);
    const tag = 'a'.repeat(43);
    const draw = (reference: string) => (
      <div dir="rtl">
        <UnresolvedSupplierNotice
          request={{
            id: 'a'.repeat(32),
            key: 'sub_x',
            digest: 'd',
            deadline: null,
            ref: null,
            inFlight: false,
          }}
          supplierId={BOUND.supplierId}
          csrfToken={BOUND.csrfToken}
          releaseToken="signed-release-token"
          submission={{ tag: reference, correlationId: 'corr-submission' }}
        />
        {FORMS.submit(true)}
      </div>
    );
    try {
      const { container, rerender } = render(draw(tag));
      const control = screen.getByRole('button', { name: button });
      expect(control).toHaveAttribute('type', 'button');
      expect(control.closest('form')).toBeNull();
      expect(screen.getByText('corr-submission')).toBeInTheDocument();
      expect(container.innerHTML).not.toContain(tag);
      expect(lookup).not.toHaveBeenCalled();
      lookup.mockResolvedValueOnce(found);
      await activate(button);
      const [supplierId, reference, proof] = lookup.mock.calls[0]!;
      expect([supplierId, reference, ...proof.entries()]).toEqual([
        BOUND.supplierId,
        { pendingTag: tag },
        [CSRF_FIELD, BOUND.csrfToken],
      ]);
      expect(screen.getByText(found.receipt.id)).toHaveAttribute('dir', 'ltr');
      expect(screen.getByText(/در انتظار بررسی است/)).toBeInTheDocument();
      expect(screen.getByText(/بررسی خود را جداگانه تأیید کنید/)).toBeInTheDocument();
      rerender(draw('b'.repeat(43)));
      expect(screen.queryByText(found.receipt.id)).toBeNull();
      lookup.mockResolvedValueOnce({ kind: 'UNAVAILABLE' });
      await activate(button);
      expect(screen.getByText(/درخواست را دوباره نفرستید/)).toBeInTheDocument();
      expect(screen.getByRole('checkbox', { name: /پرونده را دوباره خواندم/ })).not.toBeChecked();
      expect(screen.getByRole('button', { name: 'بازبینی درخواست صلاحیت' })).toBeDisabled();
      expect(nonStandardSpelling(container.textContent ?? '')).toBeNull();
      expect(act_).not.toHaveBeenCalled();
      expect(reconcile).not.toHaveBeenCalled();
    } finally {
      viewport.restore();
    }
  });

  it.each(['suspend', 'reinstate'] as const)(
    'recovers the original %s episode separately from the later standing and keeps the hold',
    async (verb) => {
      const viewport = jest.replaceProperty(window, 'innerWidth', width);
      try {
        const suspending = verb === 'suspend';
        const command = suspending ? 'SUSPEND' : 'REINSTATE';
        const check = suspending ? 'بررسی رسید تعلیق' : 'بررسی رسید رفع تعلیق';
        const reason = 'دلیل خصوصی بازبین';
        const result = {
          kind: 'FOUND',
          receipt: {
            supplierId: BOUND.supplierId,
            command,
            suspensionId: 'SSP_' + 'A'.repeat(60),
            occurredAt: '2026-10-23T08:00:00.000Z',
            supplierStatus: suspending ? 'ACTIVE' : 'SUSPENDED',
          },
        };
        act_.mockResolvedValue({
          kind: 'UNCONFIRMED',
          correlationId: 'corr-held',
          recoveryToken: token,
        });
        const { container, rerender } = render(FORMS[verb](false));
        fireEvent.change(screen.getByRole('textbox'), { target: { value: reason } });
        await reviewSuspension(container);
        const form = container.querySelector('form')!;
        await act(async () => {
          fireEvent.submit(form);
          fireEvent.submit(form);
        });
        expect(act_).toHaveBeenCalledTimes(1);
        const heading = screen.getByRole('heading', {
          name: suspending ? 'پیگیری تعلیق تأمین‌کننده' : 'پیگیری رفع تعلیق تأمین‌کننده',
        });
        expect(heading).toHaveFocus();
        expect(heading.closest('[dir="rtl"]')).not.toBeNull();
        expect(container.querySelector('form')).toBeNull();
        expect(container.innerHTML).not.toContain(reason);
        expect(container.innerHTML).not.toContain(token);
        expect(screen.getByText(/corr-held/)).toBeInTheDocument();
        expect(suspensionLookup).not.toHaveBeenCalled();

        suspensionLookup.mockRejectedValueOnce(new Error(token)).mockResolvedValueOnce(result);
        await activate(check);
        const status = screen.getByRole('status');
        expect(status).toHaveTextContent('نتوانستیم رسید این درخواست را تأیید کنیم');
        expect(container.innerHTML).not.toContain(token);
        await activate(check);
        for (const [id, requestedCommand, reference, proof] of suspensionLookup.mock.calls) {
          expect([id, requestedCommand, reference, ...proof.entries()]).toEqual([
            BOUND.supplierId,
            command,
            token,
            [CSRF_FIELD, BOUND.csrfToken],
          ]);
        }
        expect(status).toHaveTextContent(suspending ? 'رسید ثبت تعلیق' : 'رسید ثبت رفع تعلیق');
        expect(status).toHaveTextContent(/زمان ثبت این درخواست: .*۱۴۰۵/);
        expect(status).toHaveTextContent(
          `وضعیت تأمین‌کننده هنگام بررسی رسید: ${suspending ? 'فعال' : 'معلق'}`,
        );
        expect(status).toHaveTextContent('این رسید مجوز ثبت سفارش نیست');
        const identifier = within(status).getByText(result.receipt.suspensionId);
        expect(identifier).toHaveAttribute('dir', 'ltr');
        expect(identifier).toHaveClass('break-all');
        expect(nonStandardSpelling(container.textContent ?? '')).toBeNull();

        let finish!: (value: typeof result) => void;
        suspensionLookup.mockReturnValueOnce(
          new Promise<typeof result>((resolve) => {
            finish = resolve;
          }),
        );
        await activate(check);
        expect(status).toHaveAttribute('aria-busy', 'true');
        expect(status).not.toHaveTextContent(result.receipt.suspensionId);
        const busy = screen.getByRole('button');
        expect(busy).toBeDisabled();
        fireEvent.click(busy);
        expect(suspensionLookup).toHaveBeenCalledTimes(3);
        rerender(FORMS[verb](true));
        await act(async () => finish(result));
        expect(container.innerHTML).not.toContain(result.receipt.suspensionId);
        expect(container.querySelector('button[type="submit"]')).toBeDisabled();
        expect(act_).toHaveBeenCalledTimes(1);
        expect(reconcile).not.toHaveBeenCalled();
      } finally {
        viewport.restore();
      }
    },
  );

  it('recovers a registration privately without resubmission or releasing the hold', async () => {
    const viewport = jest.replaceProperty(window, 'innerWidth', width);
    try {
      const check = 'بررسی رسید ثبت تأمین‌کننده';
      const registration = {
        kind: 'FOUND',
        receipt: {
          supplierId: 'SUP_' + 'A'.repeat(60),
          supplierStatus: 'SUSPENDED',
          registeredAt: '2026-09-18T21:30:00.000Z',
        },
      };
      act_.mockResolvedValueOnce({
        kind: 'UNCONFIRMED',
        correlationId: 'corr-lost',
        recoveryToken: token,
      });
      const { container, rerender } = render(FORMS.register(false));
      await reviewRegistration(container);
      await activate('ثبت پرونده تأمین‌کننده');
      const heading = screen.getByText('پیگیری ثبت تأمین‌کننده');
      expect(heading).toHaveFocus();
      expect(heading.closest('[dir="rtl"]')).not.toBeNull();
      expect(container.querySelector('form')).toBeNull();
      expect(container.innerHTML).not.toContain(token);
      expect(container.textContent).not.toContain('کارگاه نمونه');
      expect(registrationLookup).not.toHaveBeenCalled();

      registrationLookup.mockResolvedValueOnce(registration);
      await activate(check);
      const [reference, proof] = registrationLookup.mock.calls[0]!;
      expect([reference, ...proof.entries()]).toEqual([token, [CSRF_FIELD, BOUND.csrfToken]]);
      const status = screen.getByRole('status');
      expect(status).toHaveTextContent('تاریخ ثبت: ۲۸ شهریور ۱۴۰۵');
      expect(status).toHaveTextContent('وضعیت تأمین‌کننده: معلق');
      expect(status).toHaveTextContent('این رسید به معنی تأیید صلاحیت نیست');
      expect(screen.getByText(registration.receipt.supplierId)).toHaveClass('break-all');
      expect(screen.getByText(registration.receipt.supplierId)).toHaveAttribute('dir', 'ltr');
      expect(screen.getByText(/برای رفع محدودیت ارسال/)).toBeInTheDocument();
      expect(nonStandardSpelling(container.textContent ?? '')).toBeNull();

      registrationLookup
        .mockResolvedValueOnce({ kind: 'UNAVAILABLE' })
        .mockRejectedValueOnce(new Error(token));
      await activate(check);
      const warning = status.textContent;
      expect(warning).toContain('نتوانستیم رسید ثبت را تأیید کنیم');
      expect(warning).not.toContain(registration.receipt.supplierId);
      await activate(check);
      expect(status.textContent).toBe(warning);
      expect(container.innerHTML).not.toContain(token);

      let finish!: (value: typeof registration) => void;
      registrationLookup.mockReturnValueOnce(
        new Promise<typeof registration>((resolve) => {
          finish = resolve;
        }),
      );
      await activate(check);
      expect(screen.getByRole('button')).toBeDisabled();
      expect(status).toHaveAttribute('aria-busy', 'true');
      fireEvent.click(screen.getByRole('button'));
      expect(registrationLookup).toHaveBeenCalledTimes(4);
      rerender(FORMS.register(true));
      await act(async () => finish(registration));
      expect(screen.queryByText(registration.receipt.supplierId)).toBeNull();
      expect(screen.queryByText(check)).toBeNull();
      expect(container.querySelector('button[type="submit"]')).toBeDisabled();
      expect(act_).toHaveBeenCalledTimes(1);
      expect(reconcile).not.toHaveBeenCalled();
    } finally {
      viewport.restore();
    }
  });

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

  const decisionButton = 'بررسی رسید تصمیم صلاحیت';
  const retry = 'بررسی دوبارهٔ رسید تصمیم';
  const tag = 'a'.repeat(43);
  const heldDecision = (reference = tag, flags: { inFlight?: boolean; former?: true } = {}) => (
    <div dir="rtl">
      <UnresolvedSupplierNotice
        request={{ ...request, ref: null, ...flags }}
        supplierId={BOUND.supplierId}
        csrfToken={BOUND.csrfToken}
        releaseToken="signed-release-token"
        decision={{ tag: reference, correlationId: 'corr-review' }}
      />
      {FORMS.approve(true)}
      {FORMS.reject(true)}
    </div>
  );

  it.each([{ inFlight: true }, { former: true } as const])(
    'does not offer a reviewer lookup when the hold is %o',
    (flags) => {
      render(heldDecision(tag, flags));
      expect(screen.queryByRole('button', { name: decisionButton })).toBeNull();
      expect(screen.queryByText('corr-review')).toBeNull();
    },
  );

  describe.each([390, 1280])('reviewer receipt at %ipx', (width) => {
    async function check(name: string): Promise<void> {
      const control = screen.getByRole('button', { name });
      expect(control).toHaveAttribute('type', 'button');
      expect(control.closest('form')).toBeNull();
      await act(async () => {
        if (width === 390) {
          fireEvent.touchStart(control);
          fireEvent.touchEnd(control);
          fireEvent.click(control);
        } else {
          control.focus();
          expect(control).toHaveFocus();
          control.click();
        }
      });
    }

    it.each(['APPROVED', 'REJECTED'])(
      'keeps the original %s separate on retry and ignores a reply for a previous hold',
      async (state) => {
        const viewport = jest.replaceProperty(window, 'innerWidth', width);
        try {
          const receipt = {
            id: 'QUA_' + 'X'.repeat(60),
            supplierId: BOUND.supplierId,
            capability: 'GOODS_SUPPLY',
            state,
            decidedAt: '2026-10-22T09:00:00.000Z',
            supplierStatus: state === 'APPROVED' ? 'SUSPENDED' : 'ACTIVE',
            current: false,
          };
          const found = {
            kind: 'FOUND',
            receipt,
            newer: {
              id: 'QUA_NEW',
              state: state === 'APPROVED' ? 'SUBMITTED' : 'APPROVED',
              submittedAt: '2026-10-23T08:00:00.000Z',
            },
          };
          const { container, rerender } = render(heldDecision());
          const notice = within(screen.getByTestId('unresolved-supplier-write'));
          expect(notice.getByText('corr-review')).toHaveAttribute('dir', 'ltr');
          expect(readDecision).not.toHaveBeenCalled();
          readDecision
            .mockResolvedValueOnce({ kind: 'UNAVAILABLE' })
            .mockRejectedValueOnce(new Error('private transport detail'))
            .mockResolvedValueOnce(found);
          await check(decisionButton);
          const [id, reference, proof] = readDecision.mock.calls[0]!;
          expect([id, reference, ...proof.entries()]).toEqual([
            BOUND.supplierId,
            tag,
            [CSRF_FIELD, BOUND.csrfToken],
          ]);
          const status = notice.getByRole('status');
          const warning = status.textContent;
          expect(warning).toContain('نتوانستیم رسید این تصمیم را تأیید کنیم');
          await check(retry);
          expect(status.textContent).toBe(warning);
          expect(container.innerHTML).not.toContain('private transport detail');
          await check(retry);
          const original = within(status).getByText(
            'رسید تصمیم شما برای درخواست اصلی',
          ).parentElement!;
          const newer = within(status).getByText('آخرین درخواست همین صلاحیت').parentElement!;
          expect(within(original).getByText(receipt.id)).toHaveAttribute('dir', 'ltr');
          expect(within(original).getByText(receipt.id)).toHaveClass('break-all');
          expect(original).toHaveTextContent(state === 'APPROVED' ? 'تأییدشده' : 'ردشده');
          expect(original).not.toHaveTextContent(found.newer.id);
          expect(newer).toHaveTextContent(found.newer.id);
          expect(newer).toHaveTextContent(state === 'APPROVED' ? 'ارسال‌شده' : 'تأییدشده');
          if (state === 'APPROVED') {
            expect(original).toHaveTextContent('این تأیید اکنون معتبر نیست');
            expect(original).toHaveTextContent('معلق');
          }
          expect(status.textContent).not.toContain(receipt.decidedAt);
          expect(status.textContent).not.toContain(found.newer.submittedAt);
          expect(nonStandardSpelling(container.textContent ?? '')).toBeNull();
          expect(notice.getByRole('checkbox')).not.toBeChecked();
          expect(notice.getByRole('checkbox')).toBeRequired();
          const submits = container.querySelectorAll(
            'form:not(:has([name="release"])) button[type="submit"]',
          );
          expect(submits).toHaveLength(2);
          submits.forEach((control) => expect(control).toBeDisabled());

          let finish!: (result: typeof found) => void;
          readDecision.mockReturnValueOnce(
            new Promise<typeof found>((resolve) => {
              finish = resolve;
            }),
          );
          await check(retry);
          expect(status).toHaveAttribute('aria-busy', 'true');
          expect(status).not.toHaveTextContent(receipt.id);
          const busy = notice.getByRole('button', { name: 'در حال بررسی رسید…' });
          expect(busy).toBeDisabled();
          fireEvent.click(busy);
          expect(readDecision).toHaveBeenCalledTimes(4);
          rerender(heldDecision('b'.repeat(43)));
          await act(async () => finish(found));
          expect(screen.getByRole('button', { name: decisionButton })).toBeEnabled();
          expect(container.textContent).not.toContain(receipt.id);
          expect(container.textContent).not.toContain(found.newer.id);
          expect(lookup).not.toHaveBeenCalled();
          expect(reconcile).not.toHaveBeenCalled();
          expect(act_).not.toHaveBeenCalled();
        } finally {
          viewport.restore();
        }
      },
    );
  });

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
