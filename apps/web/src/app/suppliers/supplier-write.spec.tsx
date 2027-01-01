import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { axe } from 'jest-axe';

import { BASELINE_FIELD, CSRF_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
import {
  SUPPLIER_NOTICE_TEXT,
  SUPPLIER_NOTICES,
  type SupplierNotice,
} from '@/lib/supplier-commands';
import { supplierCapabilityLabel } from '@/lib/supplier-fields';
import type { ReadResult, SupplierDetail, SupplierPage } from '@/server/suppliers';
import type { WebSession } from '@/server/session';
import { openSupplierBaseline } from '@/server/supplier-commands';

import { SupplierDetailScreen } from './[id]/SupplierDetailScreen';
import { NO_COMMANDS, supplierCommandsFor } from './[id]/SupplierCommands';
import { DecisionRecovery } from './DecisionRecovery';
import { replaceDecisionPage } from './decision-navigation';
import {
  QualificationDecisionForm,
  QualificationDecisionGroup,
  RegisterSupplierForm,
  ReinstateSupplierForm,
  SubmitQualificationForm,
  SuspendSupplierForm,
} from './SupplierForms';
import { SuppliersScreen } from './SuppliersScreen';
import type { SupplierFormState } from './supplier-form-state';
import {
  reviewDecision,
  reviewSuspension,
  reviewQualification,
  reviewRegistration,
} from './supplier-registration.fixture';
import { pinnedOrganizationFor } from '@/server/session-organization';
import { TEST_CONTEXT } from '@/test/page-context';

/**
 * The supplier write screens with the real `useActionState`: server actions
 * and document navigation are scripted. Every command's form in every state its action can
 * answer, the drawing of each form from the token's roles and the record, and
 * `jest-axe` over all of it.
 */

// axe over whole forms is slow on a loaded runner; the tender specs ask for the same.
jest.setTimeout(20_000);

const act_ = jest.fn<Promise<SupplierFormState<unknown, string>>, [string, FormData, string?]>();
jest.mock('./decision-navigation', () => ({ replaceDecisionPage: jest.fn() }));
jest.mock('./supplier-actions', () => {
  const named =
    (name: string) =>
    (...args: unknown[]) =>
      act_(name, args[args.length - 1] as FormData);
  return {
    submitRegisterSupplier: named('register'),
    submitQualificationRequest: (supplierId: string, _previous: unknown, sent: FormData) =>
      act_('submit', sent, supplierId),
    submitApproveQualification: (supplierId: string, _previous: unknown, sent: FormData) =>
      act_('approve', sent, supplierId),
    submitRejectQualification: (supplierId: string, _previous: unknown, sent: FormData) =>
      act_('reject', sent, supplierId),
    submitSuspendSupplier: named('suspend'),
    submitReinstateSupplier: named('reinstate'),
  };
});
jest.mock('next/link', () => ({
  __esModule: true,
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

Object.assign(process.env, {
  API_GATEWAY_URL: 'http://gateway.test:3000',
  OIDC_ISSUER_URL: 'http://keycloak.test/realms/rasta',
  OIDC_CLIENT_ID: 'rasta-web',
  WEB_PUBLIC_ORIGIN: 'http://localhost:3200',
  WEB_SESSION_SECRET: 'a-secret-that-is-long-enough-to-be-a-key',
});

const CSRF = 'csrf-token-for-this-session';
const SUBMISSION = 'sub_AAAAAAAAAAAAAAAAAAAA';
const BASELINE = 'signed-baseline-token';
const SUPPLIER_ID = 'SUP_01J00000000000000000000000';
const BOUND = {
  supplierId: SUPPLIER_ID,
  csrfToken: CSRF,
  submissionId: SUBMISSION,
  baseline: BASELINE,
};
const SUSPENSION_BOUND = { ...BOUND, supplierName: 'کارگاه نمونه' };
const PHYSICAL_DIRECTION = /\b(?:m[lr]|p[lr]|left|right|text-left|text-right)-/;

async function press(name: string): Promise<void> {
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name }));
  });
}

async function send(container: HTMLElement): Promise<void> {
  if (container.querySelector('[name="displayName"]')) await reviewRegistration(container);
  if (container.querySelector('[name="capability"]')) await reviewQualification(container);
  if (container.querySelector('[name="note"]')) await reviewDecision(container);
  if (container.querySelector('[name="reason"]')) await reviewSuspension(container);
  await act(async () => {
    fireEvent.submit(container.querySelector('form') as HTMLElement);
  });
}

const field = (container: HTMLElement, name: string) =>
  container.querySelector(`[name="${name}"]`) as HTMLInputElement;

beforeEach(() => act_.mockReset());

const FORMS = [
  {
    name: 'register',
    render: () => render(<RegisterSupplierForm csrfToken={CSRF} submissionId={SUBMISSION} />),
    named: false,
    values: { displayName: '', capabilities: [] },
  },
  {
    name: 'submit a qualification',
    render: () =>
      render(<SubmitQualificationForm {...BOUND} capabilities={['GOODS_SUPPLY', 'CONTRACTING']} />),
    named: true,
    values: { capability: '', statement: '', evidence: [] },
  },
  {
    name: 'approve',
    render: () =>
      render(
        <QualificationDecisionGroup>
          <QualificationDecisionForm
            {...BOUND}
            command="APPROVE_QUALIFICATION"
            capabilityLabel="تأمین کالا"
          />
        </QualificationDecisionGroup>,
      ),
    named: true,
    values: { note: '' },
  },
  {
    name: 'reject',
    render: () =>
      render(
        <QualificationDecisionGroup>
          <QualificationDecisionForm
            {...BOUND}
            command="REJECT_QUALIFICATION"
            capabilityLabel="تأمین کالا"
          />
        </QualificationDecisionGroup>,
      ),
    named: true,
    values: { reason: '', note: '' },
  },
  {
    name: 'suspend',
    render: () => render(<SuspendSupplierForm {...SUSPENSION_BOUND} />),
    named: true,
    values: { reason: '' },
  },
  {
    name: 'reinstate',
    render: () => render(<ReinstateSupplierForm {...SUSPENSION_BOUND} />),
    named: true,
    values: { reason: '' },
  },
] as const;

describe.each(FORMS)('the $name form', (form) => {
  it('carries the CSRF token and the submission id, and names no supplier, organization or qualification', () => {
    const { container } = form.render();
    expect(field(container, CSRF_FIELD)).toHaveValue(CSRF);
    expect(field(container, SUBMISSION_FIELD)).toHaveValue(SUBMISSION);
    if (form.named) {
      expect(field(container, BASELINE_FIELD)).toHaveValue(BASELINE);
      expect(field(container, BASELINE_FIELD)).toHaveAttribute('type', 'hidden');
    } else {
      expect(container.querySelector(`[name="${BASELINE_FIELD}"]`)).toBeNull();
    }
    for (const name of ['supplierId', 'organizationId', 'qualificationId', 'id', 'status']) {
      expect(container.querySelector(`[name="${name}"]`)).toBeNull();
    }
  });

  it('uses a form action with no physical-direction utility', () => {
    const { container } = form.render();
    expect(container.querySelector('form')?.getAttribute('action')).not.toBeNull();
    expect(container.innerHTML).not.toMatch(PHYSICAL_DIRECTION);
  });

  it('says what the command does before it is sent', () => {
    const { container } = form.render();
    expect(container.querySelector('p.text-content-muted')?.textContent?.length).toBeGreaterThan(
      40,
    );
  });

  it('has no axe violations idle', async () => {
    const { container } = form.render();
    expect(await axe(container)).toHaveNoViolations();
  });

  it.each([
    [{ kind: 'REFUSED', reason: 'NO_SESSION' } as const, /نشست شما پایان یافته/],
    [{ kind: 'REFUSED', reason: 'SESSION_UNAVAILABLE' } as const, /همین حالا در دسترس نیست/],
    [{ kind: 'REFUSED', reason: 'BASELINE' } as const, /منقضی شده است/],
    [{ kind: 'REFUSED', reason: 'CSRF' } as const, /معتبر شناخته نشد/],
    [{ kind: 'REFUSED', reason: 'SUBMISSION' } as const, /معتبر شناخته نشد/],
    [{ kind: 'FORBIDDEN', correlationId: 'corr-403' } as const, /corr-403/],
    [{ kind: 'NOT_FOUND', correlationId: 'corr-404' } as const, /corr-404/],
    // FAILED is only ever a 4xx with a documented code (`provenUnwritten`): a
    // 5xx arrives as UNCONFIRMED (Codex review of PR 366, finding 3).
    [{ kind: 'FAILED', status: 429, correlationId: 'corr-429' } as const, /چیزی تغییر نکرد/],
    [{ kind: 'FAILED', status: 401, correlationId: 'corr-401' } as const, /نشست شما پایان/],
    [{ kind: 'UNCONFIRMED', correlationId: 'corr-unk' } as const, /corr-unk/],
  ])('says %j in Persian, as an alert with no axe violation', async (state, expected) => {
    act_.mockResolvedValueOnce(state);
    const { container } = form.render();
    await send(container);
    expect(await screen.findByRole('alert')).toHaveTextContent(expected);
    expect(await axe(container)).toHaveNoViolations();
  });

  it('says a refusal the service put on no field in a message, with no axe violation', async () => {
    act_.mockImplementationOnce(async (_name, sent) => ({
      kind: 'INVALID',
      submissionId: String(sent.get(SUBMISSION_FIELD)),
      values: form.values,
      fieldErrors: {},
      message: 'جمله ثابت',
    }));
    const { container } = form.render();
    await send(container);
    expect(await screen.findByRole('alert')).toHaveTextContent('جمله ثابت');
    expect(await axe(container)).toHaveNoViolations();
  });

  it('keeps the submission id of a refused form for the corrected one', async () => {
    act_.mockImplementationOnce(async () => ({
      kind: 'INVALID',
      submissionId: 'sub_BBBBBBBBBBBBBBBBBBBB',
      values: form.values,
      fieldErrors: {},
      message: 'x',
    }));
    const { container } = form.render();
    await send(container);
    await screen.findByRole('alert');
    expect(field(container, SUBMISSION_FIELD)).toHaveValue('sub_BBBBBBBBBBBBBBBBBBBB');
  });

  it('disables its button while it is being sent', async () => {
    let release: (state: SupplierFormState<unknown, string>) => void = () => undefined;
    act_.mockReturnValueOnce(new Promise((resolve) => (release = resolve)));
    const { container } = form.render();
    await send(container);
    expect(container.querySelector('button[type="submit"]')).toBeDisabled();
    await act(async () => release({ kind: 'IDLE' }));
  });
});

describe('registration review', () => {
  const identity = { csrfToken: CSRF, submissionId: SUBMISSION };
  const confirm = 'ثبت پرونده تأمین‌کننده';

  it('reviews normalized identity with the proposals, restores the draft and sends only the new review', async () => {
    act_.mockResolvedValueOnce({ kind: 'FORBIDDEN', correlationId: 'corr-denied' });
    const { container } = render(<RegisterSupplierForm {...identity} />);
    const raw = '  \u0643ارگاه   عل\u064A  ';
    fireEvent.change(field(container, 'displayName'), { target: { value: raw } });
    fireEvent.click(screen.getByRole('checkbox', { name: 'تأمین کالا' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'پیمانکاری' }));
    expect(screen.queryByRole('button', { name: confirm })).toBeNull();
    await press('بازبینی اطلاعات');

    expect(screen.getByRole('heading', { name: 'بازبینی پرونده تأمین‌کننده' })).toHaveFocus();
    expect(screen.getByText('کارگاه علی')).toHaveAttribute('dir', 'auto');
    expect(screen.getAllByRole('listitem').map((item) => item.textContent)).toEqual([
      'تأمین کالا',
      'پیمانکاری',
    ]);
    expect(screen.getByText(/ثبت‌نام هیچ صلاحیتی نمی‌دهد/)).toBeInTheDocument();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(container.innerHTML).not.toMatch(PHYSICAL_DIRECTION);
    expect(await axe(container)).toHaveNoViolations();
    const firstConfirm = screen.getByRole('button', { name: confirm });
    await press('ویرایش اطلاعات');
    expect(firstConfirm).not.toBeInTheDocument();
    expect(field(container, 'displayName')).toHaveFocus();
    expect(field(container, 'displayName')).toHaveValue(raw);
    expect(screen.getByRole('checkbox', { name: 'تأمین کالا' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'پیمانکاری' })).toBeChecked();
    fireEvent.change(field(container, 'displayName'), {
      target: { value: '  شر\u0643ت   نمونه  ' },
    });
    fireEvent.click(screen.getByRole('checkbox', { name: 'پیمانکاری' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'خدمات تعمیرگاهی' }));
    await press('بازبینی اطلاعات');
    expect(screen.getByText('شرکت نمونه')).toBeInTheDocument();
    expect(screen.queryByText('پیمانکاری')).toBeNull();
    expect(screen.getByText('خدمات تعمیرگاهی')).toBeInTheDocument();
    expect(act_).not.toHaveBeenCalled();

    const form = container.querySelector('form')!;
    for (const name of ['organizationId', 'displayName', 'capabilities']) {
      form.append(Object.assign(document.createElement('input'), { name, value: 'unreviewed' }));
    }
    await press(confirm);
    expect(act_).toHaveBeenCalledTimes(1);
    expect(act_.mock.calls[0]![0]).toBe('register');
    expect(Array.from(act_.mock.calls[0]![1].entries())).toEqual([
      [CSRF_FIELD, CSRF],
      [SUBMISSION_FIELD, SUBMISSION],
      ['displayName', 'شرکت نمونه'],
      ['capabilities', 'GOODS_SUPPLY'],
      ['capabilities', 'WORKSHOP_SERVICE'],
    ]);
    expect(screen.getByRole('alert')).toHaveTextContent('corr-denied');
    expect(screen.queryByRole('button', { name: confirm })).toBeNull();
  });

  it.each([
    ['organization-bound proof', { submissionId: 'sub_BBBBBBBBBBBBBBBBBBBB' }],
    ['session', { csrfToken: 'changed-csrf' }],
    ['unresolved write', { held: true }],
  ] as const)('retires the review permanently on a change of %s', async (_label, change) => {
    const { container, rerender } = render(<RegisterSupplierForm {...identity} />);
    await reviewRegistration(container);
    rerender(<RegisterSupplierForm {...identity} {...change} />);
    expect(screen.queryByRole('button', { name: confirm })).toBeNull();
    expect(field(container, 'displayName')).toHaveValue('');
    rerender(<RegisterSupplierForm {...identity} />);
    expect(screen.queryByRole('button', { name: confirm })).toBeNull();
    expect(screen.getByRole('checkbox', { name: 'تأمین کالا' })).not.toBeChecked();
    expect(act_).not.toHaveBeenCalled();
  });

  it.each([
    [CSRF_FIELD, 'changed'],
    [SUBMISSION_FIELD, 'changed'],
    [CSRF_FIELD, 'duplicate'],
    [SUBMISSION_FIELD, 'duplicate'],
  ])('refuses a %s proof that is %s at confirmation', async (name, change) => {
    const { container } = render(<RegisterSupplierForm {...identity} />);
    await reviewRegistration(container);
    const proof = field(container, name);
    if (change === 'duplicate') proof.after(proof.cloneNode());
    else proof.value = 'changed';
    await press(confirm);
    expect(act_).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent(/معتبر شناخته نشد/);
    expect(screen.queryByRole('button', { name: confirm })).toBeNull();
  });

  it('discards a confirmation queued behind a return to editing', async () => {
    const { container } = render(<RegisterSupplierForm {...identity} />);
    await reviewRegistration(container);
    const form = container.querySelector('form')!;
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'ویرایش اطلاعات' }));
      fireEvent.submit(form);
    });
    expect(act_).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: confirm })).toBeNull();
    expect(field(container, 'displayName')).toHaveValue('کارگاه نمونه');
  });

  it('neither skips review nor replays a write when two submits are queued together', async () => {
    act_.mockResolvedValue({ kind: 'FAILED', status: 429, correlationId: 'corr-once' });
    const { container } = render(<RegisterSupplierForm {...identity} />);
    async function twice(): Promise<void> {
      const form = container.querySelector('form')!;
      await act(async () => {
        fireEvent.submit(form);
        fireEvent.submit(form);
      });
    }
    fireEvent.change(field(container, 'displayName'), { target: { value: 'کارگاه نمونه' } });
    await twice();
    expect(screen.getByRole('alert')).toHaveTextContent('دست‌کم یک دسته را انتخاب کنید');
    fireEvent.click(screen.getByRole('checkbox', { name: 'تأمین کالا' }));
    await twice();
    expect(act_).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: confirm })).toBeEnabled();
    await twice();
    expect(act_).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('alert')).toHaveTextContent('corr-once');
  });
});

describe('qualification review', () => {
  const props = { ...BOUND, capabilities: ['GOODS_SUPPLY', 'CONTRACTING'] } as const;
  const review = 'بازبینی درخواست صلاحیت';
  const edit = 'ویرایش درخواست';
  const confirm = 'ارسال درخواست صلاحیت';

  it('restores sparse rows for correction and sends the corrected review exactly once', async () => {
    act_.mockResolvedValueOnce({ kind: 'FORBIDDEN', correlationId: 'corr-denied' });
    const { container } = render(<SubmitQualificationForm {...props} />);
    function change(name: string, value: string): void {
      fireEvent.change(field(container, name), { target: { value } });
    }

    await press('افزودن سند');
    const raw = '  \u0643ارگاه   عل\u064A  ';
    change('capability', 'GOODS_SUPPLY');
    change('statement', '  سابقه تأمین  ');
    change('evidenceDocumentId_0', ' DOC_1 ');
    change('evidenceLabel_0', raw);
    change('evidenceDocumentId_3', 'DOC_2');
    expect(screen.queryByRole('button', { name: confirm })).toBeNull();
    await press(review);

    expect(screen.getByRole('heading', { name: review })).toHaveFocus();
    expect(screen.getByText('تأمین کالا')).toBeInTheDocument();
    expect(screen.getByText('سابقه تأمین')).toHaveAttribute('dir', 'auto');
    const items = screen.getAllByRole('listitem');
    expect(items).toHaveLength(2);
    expect(within(items[0]!).getByText('DOC_1')).toHaveAttribute('dir', 'auto');
    expect(within(items[0]!).getByText('کارگاه علی')).toHaveAttribute('dir', 'auto');
    expect(items[1]).toHaveTextContent('DOC_2');
    expect(screen.queryByRole('link')).toBeNull();
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.getByText(/سامانه سند را نمی‌گشاید/)).toBeInTheDocument();
    expect(container.innerHTML).not.toMatch(PHYSICAL_DIRECTION);
    expect(await axe(container)).toHaveNoViolations();

    await press(edit);
    expect(field(container, 'capability')).toHaveFocus();
    expect(field(container, 'capability')).toHaveValue('GOODS_SUPPLY');
    expect(field(container, 'statement')).toHaveValue('  سابقه تأمین  ');
    expect(field(container, 'evidenceDocumentId_0')).toHaveValue(' DOC_1 ');
    expect(field(container, 'evidenceLabel_0')).toHaveValue(raw);
    expect(field(container, 'evidenceDocumentId_1')).toHaveValue('');
    expect(field(container, 'evidenceDocumentId_3')).toHaveValue('DOC_2');
    change('capability', 'CONTRACTING');
    change('statement', '  سابقه اجرای طرح  ');
    change('evidenceDocumentId_3', 'DOC_3');
    await press(review);
    expect(screen.getByText('پیمانکاری')).toBeInTheDocument();
    expect(screen.getByText('سابقه اجرای طرح')).toBeInTheDocument();
    expect(screen.queryByText('DOC_2')).toBeNull();
    expect(screen.getByText('DOC_3')).toBeInTheDocument();
    expect(act_).not.toHaveBeenCalled();

    const form = container.querySelector('form')!;
    for (const name of [
      'organizationId',
      'supplierId',
      'qualificationId',
      'capability',
      'statement',
      'evidenceDocumentId_0',
    ]) {
      form.append(Object.assign(document.createElement('input'), { name, value: 'unreviewed' }));
    }
    await act(async () => {
      fireEvent.submit(form);
      fireEvent.submit(form);
    });
    expect(act_).toHaveBeenCalledTimes(1);
    const [command, body, supplierId] = act_.mock.calls[0]!;
    expect(command).toBe('submit');
    expect(supplierId).toBe(SUPPLIER_ID);
    expect(Array.from(body.entries())).toEqual([
      [CSRF_FIELD, CSRF],
      [SUBMISSION_FIELD, SUBMISSION],
      [BASELINE_FIELD, BASELINE],
      ['capability', 'CONTRACTING'],
      ['statement', 'سابقه اجرای طرح'],
      ['evidenceDocumentId_0', 'DOC_1'],
      ['evidenceLabel_0', 'کارگاه علی'],
      ['evidenceDocumentId_1', 'DOC_3'],
    ]);
    expect(screen.getByRole('alert')).toHaveTextContent('corr-denied');
    expect(screen.queryByText('DOC_3')).toBeNull();
  });

  it('retains the unresolved reference even when it differs from the page reference', async () => {
    const original = 'sub_BBBBBBBBBBBBBBBBBBBB';
    act_.mockResolvedValueOnce({
      kind: 'UNCONFIRMED',
      correlationId: 'corr-pending',
      submissionId: original,
    });
    const { container } = render(<SubmitQualificationForm {...props} />);
    await reviewQualification(container);
    expect(screen.getByText('توضیحی وارد نشده است.')).toBeInTheDocument();
    expect(screen.getByText('سندی پیوست نشده است.')).toBeInTheDocument();
    await press(confirm);
    expect(field(container, SUBMISSION_FIELD)).toHaveValue(original);
    await send(container);
    expect(act_).toHaveBeenCalledTimes(1);
  });

  it('keeps the same command on a safe retry and fences further attempts if its outcome is unknown', async () => {
    act_
      .mockResolvedValueOnce({ kind: 'NOT_CHECKED' })
      .mockResolvedValueOnce({ kind: 'UNCONFIRMED', correlationId: 'corr-unknown' });
    const { container } = render(<SubmitQualificationForm {...props} />);
    fireEvent.change(field(container, 'statement'), { target: { value: 'سابقه تأمین' } });
    fireEvent.change(field(container, 'evidenceDocumentId_1'), { target: { value: 'DOC_1' } });
    fireEvent.change(field(container, 'evidenceLabel_1'), { target: { value: 'پروانه' } });
    await reviewQualification(container);
    await press(confirm);
    expect(act_).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: confirm })).toBeEnabled();
    await press(confirm);
    expect(act_).toHaveBeenCalledTimes(2);
    for (const [, body, supplierId] of act_.mock.calls) {
      expect(supplierId).toBe(SUPPLIER_ID);
      expect(Array.from(body.entries())).toEqual([
        [CSRF_FIELD, CSRF],
        [SUBMISSION_FIELD, SUBMISSION],
        [BASELINE_FIELD, BASELINE],
        ['capability', 'GOODS_SUPPLY'],
        ['statement', 'سابقه تأمین'],
        ['evidenceDocumentId_0', 'DOC_1'],
        ['evidenceLabel_0', 'پروانه'],
      ]);
    }
    expect(screen.getByRole('alert')).toHaveTextContent('corr-unknown');
    expect(field(container, SUBMISSION_FIELD)).toHaveValue(SUBMISSION);
    expect(screen.getByRole('button', { name: edit })).toBeDisabled();
    expect(screen.getByRole('button', { name: confirm })).toBeDisabled();
    await send(container);
    expect(act_).toHaveBeenCalledTimes(2);
  });

  it('clears the reviewed statement and references on session expiry', async () => {
    act_.mockResolvedValueOnce({ kind: 'FAILED', status: 401, correlationId: 'corr-expired' });
    const { container } = render(<SubmitQualificationForm {...props} />);
    fireEvent.change(field(container, 'statement'), { target: { value: 'سابقه تأمین' } });
    fireEvent.change(field(container, 'evidenceDocumentId_0'), { target: { value: 'DOC_1' } });
    await reviewQualification(container);
    await press(confirm);
    expect(screen.getByRole('alert')).toHaveTextContent(/نشست شما پایان/);
    expect(screen.queryByRole('button', { name: confirm })).toBeNull();
    expect(field(container, 'statement')).toHaveValue('');
    expect(field(container, 'evidenceDocumentId_0')).toHaveValue('');
  });

  it('refuses a valid capability that the supplier was not offered', async () => {
    render(<SubmitQualificationForm {...props} />);
    const category = screen.getByRole('combobox');
    category.append(new Option('خدمات تعمیرگاهی', 'WORKSHOP_SERVICE'));
    fireEvent.change(category, { target: { value: 'WORKSHOP_SERVICE' } });
    await press(review);
    expect(screen.getByRole('alert')).toHaveTextContent(/منقضی شده است/);
    expect(screen.queryByRole('button', { name: confirm })).toBeNull();
    expect(act_).not.toHaveBeenCalled();
  });

  it('rejects duplicate references locally and never treats a second review click as consent', async () => {
    const { container } = render(<SubmitQualificationForm {...props} />);
    fireEvent.change(field(container, 'capability'), { target: { value: 'GOODS_SUPPLY' } });
    for (const name of ['evidenceDocumentId_0', 'evidenceDocumentId_2']) {
      fireEvent.change(field(container, name), { target: { value: 'DOC_1' } });
    }
    await press(review);
    expect(screen.getByText('هر سند را فقط یک بار پیوست کنید')).toBeInTheDocument();
    expect(field(container, 'evidenceDocumentId_0')).toHaveValue('DOC_1');
    fireEvent.change(field(container, 'evidenceDocumentId_2'), { target: { value: 'DOC_2' } });
    const form = container.querySelector('form')!;
    await act(async () => {
      fireEvent.submit(form);
      fireEvent.submit(form);
    });
    expect(screen.getByRole('button', { name: confirm })).toBeEnabled();
    expect(act_).not.toHaveBeenCalled();
  });

  it.each([CSRF_FIELD, SUBMISSION_FIELD, BASELINE_FIELD])(
    'refuses an ambiguous %s on confirmation',
    async (name) => {
      const { container } = render(<SubmitQualificationForm {...props} />);
      await reviewQualification(container);
      container.querySelector('form')!.append(field(container, name).cloneNode());
      await press(confirm);
      expect(screen.getByRole('alert')).toBeInTheDocument();
      expect(act_).not.toHaveBeenCalled();
    },
  );

  it.each([
    { supplierId: 'SUP_01J00000000000000000000001' },
    { baseline: 'new-baseline' },
    { csrfToken: 'new-csrf' },
    { submissionId: 'sub_BBBBBBBBBBBBBBBBBBBB' },
    { held: true },
    { capabilities: ['CONTRACTING'] as const },
  ])('retires the review when its scope changes to %j', async (change) => {
    const { container, rerender } = render(<SubmitQualificationForm {...props} />);
    fireEvent.change(field(container, 'statement'), { target: { value: 'سابقه تأمین' } });
    await reviewQualification(container);
    rerender(<SubmitQualificationForm {...props} {...change} />);
    expect(screen.queryByRole('button', { name: confirm })).toBeNull();
    expect(field(container, 'statement')).toHaveValue('');
    expect(act_).not.toHaveBeenCalled();
  });
});

describe('a refused form is drawn again as it was typed', () => {
  it('registration keeps the name and the ticked categories, and the corrected post carries them', async () => {
    act_.mockImplementationOnce(async (_name, sent) => ({
      kind: 'INVALID',
      submissionId: String(sent.get(SUBMISSION_FIELD)),
      values: {
        displayName: String(sent.get('displayName')),
        capabilities: sent.getAll('capabilities').map(String),
      },
      fieldErrors: { displayName: 'نام کوتاه است' },
      message: null,
    }));
    act_.mockResolvedValueOnce({ kind: 'IDLE' });
    const { container } = render(
      <RegisterSupplierForm csrfToken={CSRF} submissionId={SUBMISSION} />,
    );
    fireEvent.change(field(container, 'displayName'), { target: { value: 'ا' } });
    fireEvent.click(screen.getByRole('checkbox', { name: 'خدمات تعمیرگاهی' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'پیمانکاری' }));
    await press('بازبینی اطلاعات');
    expect(act_).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent(/نام دست‌کم/);
    expect(field(container, 'displayName')).toHaveValue('ا');
    fireEvent.change(field(container, 'displayName'), { target: { value: 'اب' } });
    await send(container);
    await screen.findByText('نام کوتاه است');

    expect(field(container, 'displayName')).toHaveValue('اب');
    expect(screen.getByRole('checkbox', { name: 'خدمات تعمیرگاهی' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'پیمانکاری' })).toBeChecked();
    expect(
      screen.getByRole('checkbox', { name: supplierCapabilityLabel('GOODS_SUPPLY') }),
    ).not.toBeChecked();

    fireEvent.change(field(container, 'displayName'), { target: { value: 'تعمیرگاه البرز' } });
    await send(container);
    const second = act_.mock.calls[1]![1];
    expect(second.get('displayName')).toBe('تعمیرگاه البرز');
    expect(second.getAll('capabilities')).toEqual(['WORKSHOP_SERVICE', 'CONTRACTING']);
    expect(second.get(SUBMISSION_FIELD)).toBe(SUBMISSION);
  });

  it('a qualification request keeps the select, the statement and every evidence row', async () => {
    act_.mockImplementationOnce(async (_name, sent) => ({
      kind: 'INVALID',
      submissionId: String(sent.get(SUBMISSION_FIELD)),
      values: {
        capability: String(sent.get('capability')),
        statement: String(sent.get('statement')),
        evidence: [
          {
            documentId: String(sent.get('evidenceDocumentId_0')),
            label: String(sent.get('evidenceLabel_0')),
          },
          {
            documentId: String(sent.get('evidenceDocumentId_1')),
            label: String(sent.get('evidenceLabel_1')),
          },
        ],
      },
      fieldErrors: { evidence: 'شناسه سند دوم را بررسی کنید' },
      message: null,
    }));
    act_.mockResolvedValueOnce({ kind: 'IDLE' });
    const { container } = render(
      <SubmitQualificationForm {...BOUND} capabilities={['GOODS_SUPPLY', 'CONTRACTING']} />,
    );
    fireEvent.change(field(container, 'capability'), { target: { value: 'CONTRACTING' } });
    fireEvent.change(field(container, 'statement'), { target: { value: 'سابقه ده ساله' } });
    fireEvent.change(field(container, 'evidenceDocumentId_0'), { target: { value: 'DOC_1' } });
    fireEvent.change(field(container, 'evidenceLabel_0'), { target: { value: 'پروانه' } });
    fireEvent.change(field(container, 'evidenceDocumentId_1'), { target: { value: 'DOC_2' } });
    await send(container);
    await screen.findByText('شناسه سند دوم را بررسی کنید');

    expect(field(container, 'capability').value).toBe('CONTRACTING');
    expect(field(container, 'statement').value).toBe('سابقه ده ساله');
    expect(field(container, 'evidenceDocumentId_0').value).toBe('DOC_1');
    expect(field(container, 'evidenceLabel_0').value).toBe('پروانه');
    expect(field(container, 'evidenceDocumentId_1').value).toBe('DOC_2');

    fireEvent.change(field(container, 'evidenceDocumentId_1'), { target: { value: 'DOC_3' } });
    await send(container);
    const second = act_.mock.calls[1]![1];
    expect(second.get('capability')).toBe('CONTRACTING');
    expect(second.get('statement')).toBe('سابقه ده ساله');
    expect(second.get('evidenceDocumentId_0')).toBe('DOC_1');
    expect(second.get('evidenceDocumentId_1')).toBe('DOC_3');
  });

  it('a reason form keeps the typed reason', async () => {
    act_.mockImplementationOnce(async (_name, sent) => ({
      kind: 'INVALID',
      submissionId: String(sent.get(SUBMISSION_FIELD)),
      values: { reason: String(sent.get('reason')) },
      fieldErrors: { reason: 'دلیل را کامل بنویسید' },
      message: null,
    }));
    const { container } = render(<SuspendSupplierForm {...SUSPENSION_BOUND} />);
    fireEvent.change(field(container, 'reason'), { target: { value: 'کوتاه' } });
    await press('بازبینی تعلیق تأمین‌کننده');
    expect(field(container, 'reason').value).toBe('کوتاه');
    expect(act_).not.toHaveBeenCalled();
    const reason = 'درخواست بررسی دوباره';
    fireEvent.change(field(container, 'reason'), { target: { value: reason } });
    await send(container);
    await screen.findByText('دلیل را کامل بنویسید');
    expect(field(container, 'reason').value).toBe(reason);
  });
});

describe('the evidence rows', () => {
  it('draw three rows, add one at a time, and stop at the service’s twenty', () => {
    const { container } = render(
      <SubmitQualificationForm {...BOUND} capabilities={['GOODS_SUPPLY']} />,
    );
    const rows = () => container.querySelectorAll('[name^="evidenceDocumentId_"]').length;
    expect(rows()).toBe(3);
    for (let i = 0; i < 40; i += 1) {
      const add = screen.queryByRole('button', { name: 'افزودن سند' });
      if (add) fireEvent.click(add);
    }
    expect(rows()).toBe(20);
    expect(screen.queryByRole('button', { name: 'افزودن سند' })).toBeNull();
  });

  it('say that a document is only an id in the document service and nothing is required', () => {
    render(<SubmitQualificationForm {...BOUND} capabilities={['GOODS_SUPPLY']} />);
    expect(screen.getByText(/فقط شناسه سند در سرویس اسناد/)).toBeInTheDocument();
    expect(screen.getByText(/هیچ سندی اجباری نیست/)).toBeInTheDocument();
  });
});

// ---------------------------------------------------------------------------
// What the page draws, from the token and the record
// ---------------------------------------------------------------------------

const SUPPLIER_ORG = 'ORG-SUP';

function tokenFor(organizationId: string | null, roles: string[], memberships?: string[]): string {
  const claims = {
    ...(organizationId === null
      ? {}
      : {
          org_id: organizationId,
          org_roles: roles.filter((r) => r !== 'SYSTEM_ADMIN').map((r) => `${organizationId}:${r}`),
        }),
    org_ids: memberships ?? (organizationId === null ? [] : [organizationId]),
    realm_access: { roles: roles.includes('SYSTEM_ADMIN') ? ['SYSTEM_ADMIN'] : [] },
  };
  return `h.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.s`;
}

const sessionFor = (token: string): WebSession => ({
  subject: 'user-1',
  username: 'u',
  // The copy every stored session carries: the token's own organization.
  organizationId: pinnedOrganizationFor(token),
  accessToken: token,
  accessTokenExpiresAt: Math.floor(Date.now() / 1000) + 600,
  refreshToken: 'refresh-token-value',
  csrfToken: CSRF,
  issuedAt: 1_900_000_000,
});

const DETAIL: SupplierDetail = {
  id: SUPPLIER_ID,
  organizationId: SUPPLIER_ORG,
  displayName: 'تعمیرگاه البرز',
  status: 'ACTIVE',
  capabilities: ['WORKSHOP_SERVICE'],
  qualifiedFor: ['WORKSHOP_SERVICE'],
  registeredAt: '2026-08-01T08:00:00.000Z',
  qualifications: [
    {
      id: 'QUA_APPROVED',
      capability: 'WORKSHOP_SERVICE',
      state: 'APPROVED',
      statement: null,
      submittedAt: '2026-08-02T08:00:00.000Z',
      decidedAt: '2026-08-03T08:00:00.000Z',
      decisionNote: null,
      rejectionReason: null,
      evidence: [],
      evidenceCount: 0,
      current: true,
    },
    {
      id: 'QUA_OPEN',
      capability: 'GOODS_SUPPLY',
      state: 'SUBMITTED',
      statement: 'تأمین لوازم یدکی',
      submittedAt: '2026-09-02T08:00:00.000Z',
      decidedAt: null,
      decisionNote: null,
      rejectionReason: null,
      evidence: [
        { documentId: 'DOC_LICENCE_1', label: 'پروانه کسب' },
        { documentId: 'DOC_NO_LABEL', label: null },
      ],
      evidenceCount: 2,
      current: false,
    },
  ],
  suspensions: [],
};

const SUSPENDED: SupplierDetail = {
  ...DETAIL,
  status: 'SUSPENDED',
  qualifiedFor: [],
  suspensions: [
    {
      id: 'SUS_1',
      reason: 'شکایت تکراری',
      suspendedAt: '2026-09-01T08:00:00.000Z',
      reinstatedAt: null,
      reinstatementNote: null,
      open: true,
    },
  ],
};

const ALLOWED_DECISIONS = new Set(['QUA_OPEN']);

function drawn(
  detail: SupplierDetail,
  organizationId: string | null,
  roles: string[],
  memberships?: string[],
) {
  const session = sessionFor(tokenFor(organizationId, roles, memberships));
  const commands = supplierCommandsFor(session, detail, false, ALLOWED_DECISIONS);
  return render(<SupplierDetailScreen result={{ kind: 'OK', data: detail }} commands={commands} />);
}

const buttons = () => screen.queryAllByRole('button').map((b) => b.textContent);

function decisionPanel(summary: string, index = 0): HTMLElement {
  const toggle = screen.getAllByText(summary)[index]!;
  fireEvent.click(toggle);
  return toggle.closest('details')!;
}

const publicReason = 'تصویر پروانه کسب خوانا نیست';
const privateNote = 'پیگیری داخلی با بازبین دوم';

describe('private decision recovery across cookie revalidation', () => {
  const path = `/suppliers/${SUPPLIER_ID}`;
  const target = `${path}?ctx=scope&noticeOwner=reviewer`;
  const unknown = { kind: 'UNCONFIRMED', correlationId: 'corr-unknown' } as const;

  function page(href: string | null = target) {
    const session = sessionFor(tokenFor('ORG-UNION', ['UNION_ADMIN']));
    return (
      <DecisionRecovery key={href} href={href}>
        <SupplierDetailScreen
          result={{ kind: 'OK', data: DETAIL }}
          commands={supplierCommandsFor(session, DETAIL, href === null, ALLOWED_DECISIONS)}
        />
      </DecisionRecovery>
    );
  }

  beforeEach(() => {
    jest.useFakeTimers({ doNotFake: ['queueMicrotask'] });
    jest.mocked(replaceDecisionPage).mockClear();
    window.history.replaceState(null, '', path);
  });
  afterEach(() => {
    jest.useRealTimers();
    window.history.replaceState(null, '', '/');
  });

  async function advance(ms: number): Promise<void> {
    await act(async () => {
      jest.advanceTimersByTime(ms);
    });
  }

  async function confirm(reject = false) {
    const decision = reject ? 'رد صلاحیت' : 'تأیید صلاحیت';
    const panel = decisionPanel(`${decision}…`);
    async function review(): Promise<void> {
      if (reject) fireEvent.change(field(panel, 'reason'), { target: { value: publicReason } });
      fireEvent.change(field(panel, 'note'), { target: { value: privateNote } });
      await press(`بازبینی ${decision}`);
    }
    await review();
    await press('لغو تصمیم');
    await review();
    await advance(20_000);
    expect(replaceDecisionPage).not.toHaveBeenCalled();
    expect(act_).not.toHaveBeenCalled();
    let release!: (result: SupplierFormState<unknown, string>) => void;
    act_.mockReturnValueOnce(
      new Promise((resolve) => {
        release = resolve;
      }),
    );
    const form = panel.querySelector('form')!;
    await act(async () => {
      fireEvent.submit(form);
      fireEvent.submit(form);
    });
    expect(act_).toHaveBeenCalledTimes(1);
    expect(act_.mock.calls[0]![0]).toBe(reject ? 'reject' : 'approve');
    expect(act_.mock.calls[0]![1].get('note')).toBe(privateNote);
    return release;
  }

  it.each([false, true])(
    'recovers a stalled send once, even after a late reply (reject=%s)',
    async (reject) => {
      const view = render(page());
      const release = await confirm(reject);
      if (reject) view.rerender(page());
      await advance(2_000);
      expect(replaceDecisionPage).not.toHaveBeenCalled();
      await advance(16_000);
      expect(replaceDecisionPage).toHaveBeenCalledWith(target);
      const link = screen.getByRole('link', { name: /بررسی وضعیت تصمیم/ });
      expect(link).toHaveAttribute('href', target);
      expect(link).toHaveAttribute('referrerpolicy', 'no-referrer');
      await act(async () => release(unknown));
      await advance(20_000);
      expect(replaceDecisionPage).toHaveBeenCalledTimes(1);
      expect(act_).toHaveBeenCalledTimes(1);
    },
  );

  it('keeps the send lock and reads after an unknown reply to a retired editor', async () => {
    const view = render(page());
    const release = await confirm();
    view.rerender(page());
    expect(screen.queryByText(privateNote)).toBeNull();
    const reject = decisionPanel('رد صلاحیت…');
    expect(field(reject, 'reason')).toBeDisabled();
    await act(async () => {
      fireEvent.submit(reject.querySelector('form')!);
    });
    await act(async () => release(unknown));
    await advance(2_000);
    expect(replaceDecisionPage).toHaveBeenCalledWith(target);
    expect(act_).toHaveBeenCalledTimes(1);
  });

  it('cancels a scheduled read when the private hold renders just after the reply', async () => {
    const view = render(page());
    const release = await confirm();
    await act(async () => release(unknown));
    await advance(200);
    view.rerender(page(null));
    await advance(20_000);
    expect(replaceDecisionPage).not.toHaveBeenCalled();
    expect(act_).toHaveBeenCalledTimes(1);
  });

  it('never arms recovery for a confirmation with invalid CSRF proof', async () => {
    render(page());
    const panel = decisionPanel('تأیید صلاحیت…');
    await press('بازبینی تأیید صلاحیت');
    field(panel, CSRF_FIELD).value = 'invalid';
    await act(async () => {
      fireEvent.submit(panel.querySelector('form')!);
    });
    await advance(20_000);
    expect(replaceDecisionPage).not.toHaveBeenCalled();
    expect(act_).not.toHaveBeenCalled();
  });

  it.each(['unmount', 'hold', 'navigation', 'scope'])(
    'does not follow a stale reply after %s',
    async (change) => {
      const view = render(page());
      const release = await confirm(true);
      if (change === 'unmount') view.unmount();
      if (change === 'hold') view.rerender(page(null));
      if (change === 'navigation') window.history.replaceState(null, '', `${path}?ctx=other`);
      if (change === 'scope') view.rerender(page(`${path}?ctx=other`));
      await act(async () => release(unknown));
      await advance(20_000);
      expect(replaceDecisionPage).not.toHaveBeenCalled();
      expect(act_).toHaveBeenCalledTimes(1);
    },
  );

  it('leaves a known refusal editable without a recovery GET', async () => {
    render(page());
    const release = await confirm();
    await act(async () => release({ kind: 'FAILED', status: 429, correlationId: 'corr-429' }));
    await advance(20_000);
    expect(field(decisionPanel('رد صلاحیت…'), 'reason')).toBeEnabled();
    expect(replaceDecisionPage).not.toHaveBeenCalled();
    expect(act_).toHaveBeenCalledTimes(1);
  });
});

describe.each([390, 1280])('qualification decisions at %i px', (width) => {
  beforeEach(() => {
    jest.replaceProperty(window, 'innerWidth', width);
  });
  afterEach(() => jest.restoreAllMocks());

  async function activate(panel: HTMLElement, name: string): Promise<void> {
    const button = within(panel).getByRole('button', { name });
    await act(async () => {
      if (width === 390) {
        fireEvent.touchStart(button);
        fireEvent.touchEnd(button);
      }
      fireEvent.click(button);
    });
  }

  it('only offers a new eligible capability to the applicant and no decisions to conflicted or unrelated users', () => {
    const applicant = drawn(DETAIL, SUPPLIER_ORG, ['SUPPLIER']);
    const select = screen.getByRole('combobox', { name: /دسته/ });
    expect(within(select).getByRole('option', { name: 'پیمانکاری' })).toBeEnabled();
    expect(within(select).queryByRole('option', { name: 'تأمین کالا' })).toBeNull();
    expect(screen.queryAllByText(/^(رد|تأیید) صلاحیت…$/)).toHaveLength(0);
    applicant.unmount();
    const conflicted = drawn(DETAIL, 'ORG-UNION', ['UNION_ADMIN'], ['ORG-UNION', SUPPLIER_ORG]);
    expect(screen.queryAllByText(/^(رد|تأیید) صلاحیت…$/)).toHaveLength(0);
    conflicted.unmount();
    drawn(DETAIL, 'ORG-OTHER', ['FLEET_MANAGER']);
    expect(screen.queryByRole('combobox', { name: /دسته/ })).toBeNull();
    expect(screen.queryAllByText(/^(رد|تأیید) صلاحیت…$/)).toHaveLength(0);
    expect(act_).not.toHaveBeenCalled();
  });

  it('reviews the exact public and private text, supports edit and cancel, and sends only the reviewed rejection', async () => {
    drawn(DETAIL, 'ORG-UNION', ['UNION_ADMIN']);
    expect(screen.queryByRole('combobox', { name: /دسته/ })).toBeNull();
    const approve = decisionPanel('تأیید صلاحیت…');
    const reject = decisionPanel('رد صلاحیت…');
    const baseline = field(reject, BASELINE_FIELD).value;
    const submission = field(reject, SUBMISSION_FIELD).value;
    fireEvent.change(field(approve, 'note'), { target: { value: privateNote } });
    fireEvent.change(field(reject, 'reason'), { target: { value: 'کوتاه' } });
    await act(async () => {
      fireEvent.submit(reject.querySelector('form')!);
    });
    expect(field(reject, 'reason')).toHaveAttribute('aria-invalid', 'true');
    fireEvent.change(field(reject, 'reason'), { target: { value: publicReason } });
    fireEvent.change(field(reject, 'note'), { target: { value: privateNote } });
    await activate(reject, 'بازبینی رد صلاحیت');
    expect(within(reject).getByRole('heading', { name: 'بازبینی رد صلاحیت' })).toHaveFocus();
    expect(within(reject).getByText('تأمین کالا')).toBeInTheDocument();
    expect(within(reject).getByText(publicReason).closest('dd')).toHaveTextContent(publicReason);
    expect(within(reject).getByText(privateNote).closest('dd')).toHaveTextContent(privateNote);
    expect(await axe(reject)).toHaveNoViolations();
    expect(field(approve, 'note')).toBeDisabled();
    await activate(reject, 'ویرایش تصمیم');
    expect(field(reject, 'reason')).toHaveValue(publicReason);
    expect(field(reject, 'note')).toHaveValue(privateNote);
    const correctedReason = 'تصویر پروانه کسب کامل نیست';
    fireEvent.change(field(reject, 'reason'), { target: { value: correctedReason } });
    await activate(reject, 'بازبینی رد صلاحیت');
    expect(within(reject).getByText(correctedReason)).toBeInTheDocument();
    expect(within(reject).queryByText(publicReason)).toBeNull();
    await activate(reject, 'لغو تصمیم');
    expect(field(reject, 'reason')).toHaveValue('');
    expect(field(reject, 'note')).toHaveValue('');
    expect(field(approve, 'note')).toBeEnabled();
    fireEvent.change(field(reject, 'reason'), { target: { value: '  ' + publicReason + '  ' } });
    await activate(reject, 'بازبینی رد صلاحیت');
    expect(within(reject).getByText('بدون یادداشت')).toBeInTheDocument();
    expect(act_).not.toHaveBeenCalled();
    const confirmation = reject.querySelector('form')!;
    for (const name of ['reason', 'note', 'qualificationId']) {
      const injected = document.createElement('input');
      injected.name = name;
      injected.value = 'changed-after-review';
      confirmation.append(injected);
    }
    act_.mockResolvedValueOnce({ kind: 'FORBIDDEN', correlationId: 'corr-denied' });
    await activate(reject, 'رد صلاحیت تأمین کالا');
    expect(act_).toHaveBeenCalledTimes(1);
    expect(act_).toHaveBeenCalledWith('reject', expect.any(FormData), SUPPLIER_ID);
    expect(Object.fromEntries(act_.mock.calls[0]![1])).toEqual({
      [BASELINE_FIELD]: baseline,
      [SUBMISSION_FIELD]: submission,
      [CSRF_FIELD]: CSRF,
      reason: publicReason,
    });
    expect(field(approve, 'note')).toBeDisabled();
    expect(field(approve, 'note')).toHaveValue('');
    expect(field(reject, 'reason')).toBeDisabled();
    expect(screen.getByRole('alert')).toHaveTextContent('corr-denied');
    expect(screen.getByRole('alert').closest('details')).toBeNull();
  });

  it('serializes competing reviews and confirmations, with no replay on failure or unknown outcome', async () => {
    drawn(DETAIL, 'ORG-UNION', ['UNION_ADMIN']);
    const approve = decisionPanel('تأیید صلاحیت…');
    const reject = decisionPanel('رد صلاحیت…');
    const submission = field(approve, SUBMISSION_FIELD).value;
    fireEvent.change(field(approve, 'note'), { target: { value: privateNote } });
    fireEvent.change(field(reject, 'reason'), { target: { value: publicReason } });
    async function compete(): Promise<void> {
      await act(async () => {
        const form = approve.querySelector('form')!;
        fireEvent.submit(form);
        fireEvent.submit(form);
        fireEvent.submit(reject.querySelector('form')!);
      });
    }
    await compete();
    expect(within(approve).getByText(privateNote)).toBeInTheDocument();
    expect(within(approve).getByText('تأمین کالا')).toBeInTheDocument();
    expect(field(reject, 'reason')).toBeDisabled();
    await activate(approve, 'ویرایش تصمیم');
    expect(field(approve, 'note')).toHaveValue(privateNote);
    await activate(approve, 'بازبینی تأیید صلاحیت');
    await activate(approve, 'لغو تصمیم');
    expect(field(approve, 'note')).toHaveValue('');
    expect(field(reject, 'reason')).toBeEnabled();
    fireEvent.change(field(approve, 'note'), { target: { value: privateNote } });
    await activate(approve, 'بازبینی تأیید صلاحیت');
    expect(act_).not.toHaveBeenCalled();
    let release!: (result: SupplierFormState<unknown, string>) => void;
    act_.mockReturnValueOnce(
      new Promise((resolve) => {
        release = resolve;
      }),
    );
    await compete();
    expect(act_).toHaveBeenCalledTimes(1);
    expect(within(approve).getByRole('button', { name: 'لغو تصمیم' })).toBeDisabled();
    expect(field(reject, 'reason')).toBeDisabled();
    await act(async () => release({ kind: 'FAILED', status: 429, correlationId: 'corr-429' }));
    expect(within(approve).getByText(/چیزی تغییر نکرد/)).toBeInTheDocument();
    expect(field(approve, 'note')).toHaveValue(privateNote);
    expect(field(reject, 'reason')).toBeEnabled();
    await activate(approve, 'بازبینی تأیید صلاحیت');
    expect(act_).toHaveBeenCalledTimes(1);
    act_.mockResolvedValueOnce({ kind: 'UNCONFIRMED', correlationId: 'corr-unknown' });
    await activate(approve, 'تأیید صلاحیت تأمین کالا');
    expect(field(approve, 'note')).toBeDisabled();
    expect(field(approve, 'note')).toHaveValue('');
    expect(field(reject, 'reason')).toBeDisabled();
    expect(field(reject, 'reason')).toHaveValue('');
    await compete();
    expect(act_).toHaveBeenCalledTimes(2);
    for (const [command, request, supplier] of act_.mock.calls) {
      expect([command, supplier]).toEqual(['approve', SUPPLIER_ID]);
      expect(request.get(SUBMISSION_FIELD)).toBe(submission);
      expect(request.get('note')).toBe(privateNote);
      expect(request.has('reason')).toBe(false);
    }
  });
});

describe.each(['تأیید صلاحیت', 'رد صلاحیت'])('%s confirmation', (decision) => {
  it.each([CSRF_FIELD, BASELINE_FIELD, SUBMISSION_FIELD])(
    'refuses changed %s and locks both decisions',
    async (proof) => {
      drawn(DETAIL, 'ORG-UNION', ['UNION_ADMIN']);
      const approve = decisionPanel('تأیید صلاحیت…');
      const reject = decisionPanel('رد صلاحیت…');
      const target = decision === 'رد صلاحیت' ? reject : approve;
      if (target === reject)
        fireEvent.change(field(reject, 'reason'), { target: { value: publicReason } });
      await press(`بازبینی ${decision}`);
      field(target, proof).value += '-changed';
      await press(`${decision} تأمین کالا`);
      expect(field(approve, 'note')).toBeDisabled();
      expect(field(reject, 'reason')).toBeDisabled();
      expect(act_).not.toHaveBeenCalled();
    },
  );
});

it('keeps reviews independent across qualifications and drops them on a fresh evidence read', async () => {
  const open = DETAIL.qualifications[1]!;
  const detail: SupplierDetail = {
    ...DETAIL,
    qualifications: [open, { ...open, id: 'QUA_OTHER', capability: 'CONTRACTING' }],
  };
  const session = sessionFor(tokenFor('ORG-UNION', ['UNION_ADMIN']));
  const screenFor = (data: SupplierDetail) => (
    <SupplierDetailScreen
      result={{ kind: 'OK', data }}
      commands={supplierCommandsFor(session, data, false, new Set([open.id, 'QUA_OTHER']))}
    />
  );
  const { rerender } = render(screenFor(detail));
  const approve = decisionPanel('تأیید صلاحیت…');
  const rejectOther = decisionPanel('رد صلاحیت…', 1);
  fireEvent.change(field(approve, 'note'), { target: { value: privateNote } });
  await act(async () => {
    fireEvent.submit(approve.querySelector('form')!);
  });
  const stale = approve.querySelector('form')!;
  fireEvent.change(field(rejectOther, 'reason'), { target: { value: publicReason } });
  await act(async () => {
    fireEvent.submit(rejectOther.querySelector('form')!);
  });
  expect(screen.getAllByRole('button', { name: 'لغو تصمیم' })).toHaveLength(2);
  rerender(
    screenFor({
      ...detail,
      qualifications: [
        { ...open, evidence: [{ documentId: 'DOC_NEW', label: 'سند تازه' }], evidenceCount: 1 },
      ],
    }),
  );
  expect(screen.getByText('سند تازه')).toBeInTheDocument();
  expect(screen.queryByText(privateNote)).toBeNull();
  expect(screen.queryByText(publicReason)).toBeNull();
  expect(stale).not.toBeInTheDocument();
  await act(async () => {
    fireEvent.submit(stale);
  });
  expect(act_).not.toHaveBeenCalled();
});

describe('who is drawn which form on a supplier', () => {
  it('a supplier-side person of the supplier’s own organization may send a request for what is still open — and decide nothing', () => {
    drawn(DETAIL, SUPPLIER_ORG, ['SUPPLIER']);
    // GOODS_SUPPLY awaits a decision and WORKSHOP_SERVICE is approved: only CONTRACTING is open.
    const select = screen.getByRole('combobox', { name: /دسته/ });
    expect(
      within(select)
        .getAllByRole('option')
        .map((o) => o.textContent),
    ).toEqual(['انتخاب کنید…', 'پیمانکاری']);
    expect(buttons()).toContain('بازبینی درخواست صلاحیت');
    expect(buttons().join()).not.toMatch(/تأیید صلاحیت|رد صلاحیت|تعلیق/);
  });

  it('offers no request when every capability is awaiting a decision or approved', () => {
    drawn(
      {
        ...DETAIL,
        qualifications: [
          ...DETAIL.qualifications,
          { ...DETAIL.qualifications[1]!, id: 'QUA_3', capability: 'CONTRACTING' },
        ],
      },
      SUPPLIER_ORG,
      ['SUPPLIER'],
    );
    expect(screen.queryByRole('combobox', { name: /دسته/ })).toBeNull();
  });

  it('a platform operator may decide a request awaiting a decision and suspend — and cannot submit', () => {
    drawn(DETAIL, 'ORG-UNION', ['UNION_ADMIN']);
    expect(screen.getByText('تأیید صلاحیت…')).toBeInTheDocument();
    expect(screen.getByText('رد صلاحیت…')).toBeInTheDocument();
    expect(screen.getByText('تعلیق این تأمین‌کننده…')).toBeInTheDocument();
    expect(screen.queryByRole('combobox', { name: /دسته/ })).toBeNull();
    // Only the one request awaiting a decision has the decision forms.
    expect(screen.getAllByText('تأیید صلاحیت…')).toHaveLength(1);
  });

  it('draws a reinstatement, and no suspension, for a suspended supplier', async () => {
    const { container } = drawn(SUSPENDED, 'ORG-UNION', ['UNION_ADMIN']);
    expect(buttons()).toContain('بازبینی رفع تعلیق');
    await reviewSuspension(container);
    expect(buttons()).toContain('رفع تعلیق');
    expect(screen.queryByText('تعلیق این تأمین‌کننده…')).toBeNull();
  });

  it('a platform operator who belongs to the supplier’s organization is offered no decision and is told why', () => {
    drawn(DETAIL, 'ORG-UNION', ['UNION_ADMIN'], ['ORG-UNION', SUPPLIER_ORG]);
    expect(screen.queryByText('تأیید صلاحیت…')).toBeNull();
    expect(screen.queryByText('تعلیق این تأمین‌کننده…')).toBeNull();
    expect(screen.getByText(/سازمان شما صاحب این پرونده است/)).toBeInTheDocument();
  });

  it('a platform administrator whose session acts for no organization is drawn no form at all (task 118)', () => {
    // Such a session never reaches this page (`tenant-gate.ts` sends it to
    // `/account/no-organization`), and every form here is bound to an
    // organization: none is minted for it, so nothing could be sent
    // header-less and answered for the token's active organization.
    expect(() => drawn(DETAIL, null, ['SYSTEM_ADMIN'])).toThrow(/no known organization/);
  });

  it.each([
    ['a fleet manager', 'ORG-X', ['FLEET_MANAGER']],
    ['a procurement user', 'ORG-X', ['PROCUREMENT_USER']],
    ['an auditor', 'ORG-UNION', ['UNION_ADMIN', 'AUDITOR']],
    ['a supplier-side person of another organization', 'ORG-OTHER', ['SUPPLIER']],
  ])('draws %s no form at all and says the role only reads', (_name, org, roles) => {
    drawn(DETAIL, org, roles);
    expect(screen.queryAllByRole('button')).toHaveLength(0);
    expect(screen.getByText('نقش شما در این پرونده فقط خواندن را می‌دهد.')).toBeInTheDocument();
  });

  it('cannot be asked for its forms without saying whether a write is held', () => {
    const session = sessionFor('not-a-jwt');
    // @ts-expect-error `held` is required: omitting it must not draw the forms open.
    expect(() => supplierCommandsFor(session, DETAIL)).not.toThrow();
  });

  it('draws nothing for a token it cannot read', () => {
    const session = sessionFor('not-a-jwt');
    expect(supplierCommandsFor(session, DETAIL, false)).toEqual(NO_COMMANDS);
  });

  it('signs neither decision for a reviewer without a positive application check', () => {
    const session = sessionFor(tokenFor('ORG-UNION', ['UNION_ADMIN']));
    expect(supplierCommandsFor(session, DETAIL, false).decisions).toEqual({});
  });

  it('signs every form for its own command, supplier and — for a decision — qualification', () => {
    const { container } = drawn(DETAIL, 'ORG-UNION', ['UNION_ADMIN']);
    const opened = [...container.querySelectorAll(`input[name="${BASELINE_FIELD}"]`)].map(
      (input) => (input as HTMLInputElement).value,
    );
    // approve, reject and suspend: three forms, three different signed tokens.
    expect(opened).toHaveLength(3);
    expect(new Set(opened).size).toBe(3);
  });

  it.each([
    ['the supplier’s own person', DETAIL, SUPPLIER_ORG, ['SUPPLIER']],
    ['the operator', DETAIL, 'ORG-UNION', ['UNION_ADMIN']],
    ['the reinstating operator', SUSPENDED, 'ORG-UNION', ['UNION_ADMIN']],
    ['the read-only person', DETAIL, 'ORG-X', ['FLEET_MANAGER']],
  ] as const)('has no axe violations for %s', async (_name, detail, org, roles) => {
    const { container } = drawn(detail, org, [...roles]);
    for (const summary of container.querySelectorAll('summary')) fireEvent.click(summary);
    expect(await axe(container)).toHaveNoViolations();
  });
});

describe('the suspension episode each form is signed with (Codex review of PR 366, finding 2)', () => {
  const CLOSED = (id: string, suspendedAt: string) => ({
    id,
    reason: 'شکایت تکراری',
    suspendedAt,
    reinstatedAt: '2026-09-20T08:00:00.000Z',
    reinstatementNote: 'رفع شد',
    open: false,
  });

  function signed(detail: SupplierDetail, command: 'SUSPEND' | 'REINSTATE') {
    const session = sessionFor(tokenFor('ORG-UNION', ['UNION_ADMIN']));
    const { container } = render(
      <SupplierDetailScreen
        result={{ kind: 'OK', data: detail }}
        commands={supplierCommandsFor(session, detail, false)}
      />,
    );
    return [...container.querySelectorAll(`input[name="${BASELINE_FIELD}"]`)]
      .map((input) => openSupplierBaseline(session, (input as HTMLInputElement).value, command))
      .filter((baseline) => baseline !== null);
  }

  it('signs the reinstatement with the open episode it lifts', () => {
    expect(signed(SUSPENDED, 'REINSTATE')).toEqual([
      expect.objectContaining({ command: 'REINSTATE', suspensionId: 'SUS_1' }),
    ]);
    // A second suspension: the open one, never an earlier closed one.
    const again = {
      ...SUSPENDED,
      suspensions: [
        { ...SUSPENDED.suspensions[0]!, id: 'SUS_2', suspendedAt: '2026-10-01T08:00:00.000Z' },
        CLOSED('SUS_1', '2026-09-01T08:00:00.000Z'),
      ],
    };
    expect(signed(again, 'REINSTATE')).toEqual([
      expect.objectContaining({ command: 'REINSTATE', suspensionId: 'SUS_2' }),
    ]);
  });

  it('signs the suspension with the newest episode on the record, or none', () => {
    expect(signed(DETAIL, 'SUSPEND')).toEqual([
      expect.objectContaining({ command: 'SUSPEND', suspensionId: null }),
    ]);
    const history = {
      ...DETAIL,
      suspensions: [
        CLOSED('SUS_OLD', '2026-06-01T08:00:00.000Z'),
        CLOSED('SUS_NEW', '2026-09-01T08:00:00.000Z'),
      ],
    };
    expect(signed(history, 'SUSPEND')).toEqual([
      expect.objectContaining({ command: 'SUSPEND', suspensionId: 'SUS_NEW' }),
    ]);
  });

  it('draws no reinstatement on a suspended record that shows no open episode', () => {
    drawn(
      { ...SUSPENDED, suspensions: [CLOSED('SUS_1', '2026-09-01T08:00:00.000Z')] },
      'ORG-UNION',
      ['UNION_ADMIN'],
    );
    expect(buttons()).not.toContain('رفع تعلیق');
    expect(buttons()).not.toContain('بازبینی رفع تعلیق');
  });
});

describe('what a decided qualification shows (Codex review of PR 366, findings 1 and 4)', () => {
  const REJECTED = (over: Partial<SupplierDetail['qualifications'][number]>) => ({
    ...DETAIL,
    qualifications: [
      {
        ...DETAIL.qualifications[1]!,
        state: 'REJECTED',
        decidedAt: '2026-09-05T08:00:00.000Z',
        rejectionReason: 'پروانه کسب منقضی شده است',
        ...over,
      },
    ],
  });

  const correct = 'اصلاح درخواست تأمین کالا';
  const review = 'بازبینی درخواست صلاحیت';
  const confirm = 'ارسال درخواست صلاحیت';
  const cancel = 'انصراف از تغییر دسته';
  const discard = 'حذف پیش‌نویس و تغییر دسته';
  const publicReason = 'پروانه کسب منقضی شده است';

  async function selectCategory(container: HTMLElement, value: string): Promise<void> {
    await act(async () => {
      fireEvent.change(field(container, 'capability'), { target: { value } });
    });
  }

  it('cancels a history shortcut and reviews the latest edits in their original category', async () => {
    const { container } = drawn(REJECTED({}), SUPPLIER_ORG, ['SUPPLIER']);
    await selectCategory(container, 'CONTRACTING');
    await press('افزودن سند');
    fireEvent.change(field(container, 'statement'), { target: { value: 'متن اولیه' } });
    await press(review);
    await press('ویرایش درخواست');
    const edits = {
      statement: '  توضیح ویرایش شده  ',
      evidenceDocumentId_3: ' DOC_DRAFT ',
      evidenceLabel_3: '  مدرک پیمانکاری  ',
    };
    for (const [name, value] of Object.entries(edits)) {
      fireEvent.change(field(container, name), { target: { value } });
    }

    await press(correct);
    expect(screen.getByRole('heading', { name: 'تغییر دسته درخواست صلاحیت' })).toHaveFocus();
    expect(screen.getByRole('alert')).toHaveTextContent('تأمین کالا');
    expect(screen.queryByRole('button', { name: review })).toBeNull();
    expect(screen.queryByRole('button', { name: correct })).toBeNull();
    expect(await axe(container)).toHaveNoViolations();
    await press(cancel);
    expect(field(container, 'capability')).toHaveValue('CONTRACTING');
    expect(field(container, 'capability')).toHaveFocus();
    expect(field(container, 'evidenceDocumentId_0')).toHaveValue('');
    for (const [name, value] of Object.entries(edits)) {
      expect(field(container, name)).toHaveValue(value);
    }
    await press(review);
    const preview = container.querySelector('form')!;
    expect(preview).toHaveTextContent('پیمانکاری');
    expect(preview).toHaveTextContent(edits.statement.trim());
    expect(preview).not.toHaveTextContent(publicReason);
    expect(within(preview).getByRole('listitem')).toHaveTextContent('DOC_DRAFT');
    expect(within(preview).getByRole('listitem')).toHaveTextContent(edits.evidenceLabel_3.trim());
    expect(act_).not.toHaveBeenCalled();
  });

  it('discards only by choice between corrections and holds the new reviewed command if unresolved', async () => {
    const goods = REJECTED({});
    const contracting = REJECTED({
      id: 'QUA_CONTRACT',
      capability: 'CONTRACTING',
      rejectionReason: 'سند پیمانکاری ناقص است',
      evidence: [{ documentId: 'DOC_CONTRACT_OLD', label: null }],
      evidenceCount: 1,
    });
    const { container } = drawn(
      { ...goods, qualifications: [...goods.qualifications, ...contracting.qualifications] },
      SUPPLIER_ORG,
      ['SUPPLIER'],
    );
    const submission = field(container, SUBMISSION_FIELD).value;
    const baseline = field(container, BASELINE_FIELD).value;
    await press(correct);
    fireEvent.change(field(container, 'statement'), { target: { value: 'فقط برای کالا' } });
    fireEvent.change(field(container, 'evidenceDocumentId_1'), { target: { value: 'DOC_GOODS' } });
    fireEvent.change(field(container, 'evidenceLabel_1'), { target: { value: 'سند کالا' } });
    await selectCategory(container, 'CONTRACTING');
    expect(screen.getByRole('alert')).toHaveTextContent('پیمانکاری');
    expect(screen.queryByRole('button', { name: 'اصلاح درخواست پیمانکاری' })).toBeNull();
    await press(discard);
    expect(field(container, 'capability')).toHaveValue('CONTRACTING');
    expect(field(container, 'statement')).toHaveValue('');
    expect(field(container, 'evidenceDocumentId_1')).toHaveValue('');
    expect(field(container, 'evidenceLabel_1')).toHaveValue('');
    await press(review);
    expect(screen.getByRole('alert')).toHaveTextContent(/سند تازه/);
    fireEvent.change(field(container, 'evidenceDocumentId_0'), {
      target: { value: 'DOC_CONTRACT' },
    });
    await press(review);
    const preview = container.querySelector('form')!;
    expect(preview).toHaveTextContent('سند پیمانکاری ناقص است');
    expect(preview).toHaveTextContent('DOC_CONTRACT');
    expect(preview).not.toHaveTextContent(/DOC_GOODS|فقط برای کالا|سند کالا/);
    expect(act_).not.toHaveBeenCalled();
    act_.mockResolvedValueOnce({ kind: 'UNCONFIRMED', correlationId: 'corr-switch' });
    await press(confirm);
    expect(container).toHaveTextContent('corr-switch');
    expect(screen.getByRole('button', { name: confirm })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'ویرایش درخواست' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: correct })).toBeNull();
    await send(container);
    expect(act_).toHaveBeenCalledTimes(1);
    expect(Array.from(act_.mock.calls[0]![1].entries())).toEqual([
      [CSRF_FIELD, CSRF],
      [SUBMISSION_FIELD, submission],
      [BASELINE_FIELD, baseline],
      ['capability', 'CONTRACTING'],
      ['evidenceDocumentId_0', 'DOC_CONTRACT'],
    ]);
  });

  it.each(['statement', 'evidenceDocumentId_0', 'evidenceLabel_2'])(
    'protects a partial %s even before selecting a category',
    async (name) => {
      const { container } = drawn(REJECTED({}), SUPPLIER_ORG, ['SUPPLIER']);
      fireEvent.change(field(container, name), { target: { value: '  پیش‌نویس  ' } });
      await selectCategory(container, 'GOODS_SUPPLY');
      await press(cancel);
      expect(field(container, 'capability')).toHaveValue('');
      expect(field(container, name)).toHaveValue('  پیش‌نویس  ');
      expect(act_).not.toHaveBeenCalled();
    },
  );

  it('refuses a category changed outside the switch even when the evidence is invalid', async () => {
    const { container } = drawn(REJECTED({}), SUPPLIER_ORG, ['SUPPLIER']);
    await press(correct);
    fireEvent.change(field(container, 'evidenceLabel_0'), { target: { value: 'فقط برای کالا' } });
    field(container, 'capability').value = 'CONTRACTING';
    await press(review);
    expect(screen.getByRole('alert')).toHaveTextContent(/منقضی شده است/);
    expect(field(container, 'capability')).toHaveValue('');
    expect(field(container, 'evidenceLabel_0')).toHaveValue('');
    expect(screen.queryByRole('button', { name: confirm })).toBeNull();
    expect(act_).not.toHaveBeenCalled();
  });

  it('starts a clean correction from the rejection and sends only the confirmed new evidence', async () => {
    act_.mockResolvedValueOnce({ kind: 'FORBIDDEN', correlationId: 'corr-denied' });
    const privateNote = 'پیگیری داخلی بازبین';
    const { container } = drawn(REJECTED({ decisionNote: privateNote }), SUPPLIER_ORG, [
      'SUPPLIER',
    ]);
    const row = screen.getByText(/دلیل رد:/).closest('li')!;
    expect(within(row).getByRole('button', { name: correct })).toBeEnabled();
    expect(container.innerHTML).not.toContain(privateNote);
    const submission = field(container, SUBMISSION_FIELD).value;
    const baseline = field(container, BASELINE_FIELD).value;
    await press(correct);
    expect(field(container, 'capability')).toHaveValue('GOODS_SUPPLY');
    expect(field(container, 'statement')).toHaveValue('');
    expect(field(container, 'evidenceDocumentId_0')).toHaveValue('');
    const editor = container.querySelector('form')!;
    expect(editor).toHaveTextContent(publicReason);
    expect(editor).not.toHaveTextContent('DOC_LICENCE_1');
    await press(review);
    expect(screen.getByRole('alert')).toHaveTextContent(/سند تازه/);
    fireEvent.change(field(container, 'evidenceDocumentId_0'), {
      target: { value: ' DOC_LICENCE_1 ' },
    });
    await press(review);
    expect(screen.getByRole('alert')).toHaveTextContent(/سند تازه/);
    fireEvent.change(field(container, 'evidenceDocumentId_0'), { target: { value: ' DOC_NEW ' } });
    await press(review);
    const preview = container.querySelector('form')!;
    expect(preview).toHaveTextContent(publicReason);
    expect(preview).toHaveTextContent('DOC_NEW');
    expect(preview).not.toHaveTextContent('DOC_LICENCE_1');
    expect(act_).not.toHaveBeenCalled();
    await press('ویرایش درخواست');
    expect(field(container, 'evidenceDocumentId_0')).toHaveValue(' DOC_NEW ');
    await press(review);
    await press(confirm);
    expect(act_).toHaveBeenCalledTimes(1);
    const [command, body, supplierId] = act_.mock.calls[0]!;
    expect([command, supplierId]).toEqual(['submit', SUPPLIER_ID]);
    expect(Array.from(body.entries())).toEqual([
      [CSRF_FIELD, CSRF],
      [SUBMISSION_FIELD, submission],
      [BASELINE_FIELD, baseline],
      ['capability', 'GOODS_SUPPLY'],
      ['evidenceDocumentId_0', 'DOC_NEW'],
    ]);
    expect(screen.getByRole('alert')).toHaveTextContent('corr-denied');
    expect(row).toHaveTextContent(publicReason);
    expect(row).toHaveTextContent('DOC_LICENCE_1');
    expect(container.innerHTML).not.toContain(privateNote);
  });

  it('uses the latest reason on manual selection and rejects evidence from any earlier attempt', async () => {
    const older = REJECTED({
      id: 'QUA_EARLIER',
      submittedAt: '2026-08-20T08:00:00.000Z',
      decidedAt: '2026-08-21T08:00:00.000Z',
      rejectionReason: 'سند ناخوانا است',
      evidence: [{ documentId: 'DOC_EARLIER', label: null }],
      evidenceCount: 1,
    });
    const detail = REJECTED({});
    const { container } = drawn(
      { ...detail, qualifications: [...older.qualifications, ...detail.qualifications] },
      SUPPLIER_ORG,
      ['SUPPLIER'],
    );
    expect(screen.getByRole('button', { name: correct }).closest('li')).toHaveTextContent(
      publicReason,
    );
    await selectCategory(container, 'GOODS_SUPPLY');
    expect(container.querySelector('form')).toHaveTextContent(publicReason);
    fireEvent.change(field(container, 'evidenceDocumentId_0'), { target: { value: 'DOC_NEW' } });
    fireEvent.change(field(container, 'evidenceDocumentId_1'), {
      target: { value: 'DOC_EARLIER' },
    });
    await press(review);
    expect(screen.getByRole('alert')).toHaveTextContent(/سند تازه/);
    await selectCategory(container, '');
    await press(cancel);
    expect(field(container, 'capability')).toHaveValue('GOODS_SUPPLY');
    expect(field(container, 'evidenceDocumentId_1')).toHaveValue('DOC_EARLIER');
    expect(screen.getByRole('alert')).toHaveTextContent(/سند تازه/);
    await selectCategory(container, 'CONTRACTING');
    await press(discard);
    expect(container.querySelector('form')).not.toHaveTextContent(publicReason);
    expect(field(container, 'evidenceDocumentId_0')).toHaveValue('');
    expect(field(container, 'evidenceDocumentId_1')).toHaveValue('');
    await press(review);
    expect(screen.getByRole('button', { name: confirm })).toBeEnabled();
    expect(screen.getByText('سندی پیوست نشده است.')).toBeInTheDocument();
    expect(act_).not.toHaveBeenCalled();
  });

  it('keeps corrections blocked on a held command or after an unconfirmed submission', async () => {
    const detail = REJECTED({});
    const session = sessionFor(tokenFor(SUPPLIER_ORG, ['SUPPLIER']));
    const view = (held: boolean) => (
      <SupplierDetailScreen
        result={{ kind: 'OK', data: detail }}
        commands={supplierCommandsFor(session, detail, held)}
      />
    );
    const { container, rerender } = render(view(true));
    expect(screen.queryByRole('button', { name: correct })).toBeNull();
    expect(screen.getByRole('button', { name: review })).toBeDisabled();
    rerender(view(false));
    await selectCategory(container, 'CONTRACTING');
    fireEvent.change(field(container, 'statement'), { target: { value: 'پیش‌نویس پیمانکاری' } });
    await press(correct);
    await press(cancel);
    expect(field(container, 'capability')).toHaveValue('CONTRACTING');
    expect(field(container, 'statement')).toHaveValue('پیش‌نویس پیمانکاری');
    await press(correct);
    expect(screen.getByRole('button', { name: discard })).toBeEnabled();
    rerender(view(true));
    expect(screen.queryByRole('button', { name: discard })).toBeNull();
    expect(screen.queryByRole('button', { name: cancel })).toBeNull();
    expect(screen.getByRole('button', { name: review })).toBeDisabled();
    expect(field(container, 'statement')).toHaveValue('');
    expect(act_).not.toHaveBeenCalled();
    rerender(view(false));
    act_.mockResolvedValueOnce({ kind: 'UNCONFIRMED', correlationId: 'corr-pending' });
    await press(correct);
    fireEvent.change(field(container, 'evidenceDocumentId_0'), { target: { value: 'DOC_NEW' } });
    await press(review);
    await press(confirm);
    expect(screen.queryByRole('button', { name: correct })).toBeNull();
    expect(screen.getByRole('button', { name: confirm })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'ویرایش درخواست' })).toBeDisabled();
    await send(container);
    expect(act_).toHaveBeenCalledTimes(1);
    expect(container).toHaveTextContent('corr-pending');
  });

  it.each(['SUBMITTED', 'APPROVED'])(
    'retires a reviewed correction once the category is %s',
    async (state) => {
      const detail = REJECTED({});
      const session = sessionFor(tokenFor(SUPPLIER_ORG, ['SUPPLIER']));
      const commands = supplierCommandsFor(session, detail, false);
      const view = (data: SupplierDetail) => (
        <SupplierDetailScreen result={{ kind: 'OK', data }} commands={commands} />
      );
      const { container, rerender } = render(view(detail));
      await press(correct);
      fireEvent.change(field(container, 'evidenceDocumentId_0'), { target: { value: 'DOC_NEW' } });
      await press(review);
      expect(screen.getByRole('button', { name: confirm })).toBeEnabled();
      // Even a previously minted form must narrow to the latest history.
      rerender(
        view({
          ...detail,
          qualifications: [
            ...detail.qualifications,
            { ...DETAIL.qualifications[1]!, id: 'QUA_NEW', state },
          ],
        }),
      );
      expect(screen.queryByRole('button', { name: correct })).toBeNull();
      expect(screen.queryByRole('button', { name: confirm })).toBeNull();
      expect(screen.queryByRole('option', { name: 'تأمین کالا' })).toBeNull();
      expect(container).not.toHaveTextContent('DOC_NEW');
      expect(container).toHaveTextContent(publicReason);
      expect(act_).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['ORG-OTHER', ['SUPPLIER']],
    ['ORG-UNION', ['UNION_ADMIN']],
    [SUPPLIER_ORG, ['FLEET_MANAGER']],
    [SUPPLIER_ORG, ['SUPPLIER', 'AUDITOR']],
  ] as const)('offers no correction to %s with roles %j', (org, roles) => {
    drawn(REJECTED({}), org, [...roles]);
    expect(screen.queryByRole('button', { name: correct })).toBeNull();
    expect(screen.queryByRole('button', { name: review })).toBeNull();
    expect(act_).not.toHaveBeenCalled();
  });

  it('shows the rejection reason written for the supplier', () => {
    render(<SupplierDetailScreen result={{ kind: 'OK', data: REJECTED({}) }} />);
    expect(screen.getByText(/دلیل رد:/)).toHaveTextContent('پروانه کسب منقضی شده است');
  });

  it('says plainly when a rejection carries no recorded reason', () => {
    render(
      <SupplierDetailScreen result={{ kind: 'OK', data: REJECTED({ rejectionReason: null }) }} />,
    );
    expect(screen.getByText(/دلیل رد:/)).toHaveTextContent('دلیلی روی این پرونده ثبت نشده است.');
  });

  it('shows no reviewer note when the service sent none — the supplier’s own reading', () => {
    const { container } = render(
      <SupplierDetailScreen result={{ kind: 'OK', data: REJECTED({ decisionNote: undefined }) }} />,
    );
    expect(container).not.toHaveTextContent('یادداشت خصوصی بازبین');
  });

  it('shows the reviewer note, marked as the reviewers’ own, when the service sent it', () => {
    render(
      <SupplierDetailScreen
        result={{ kind: 'OK', data: REJECTED({ decisionNote: 'با دفتر ثبت تماس گرفته شد' }) }}
      />,
    );
    expect(screen.getByText(/یادداشت خصوصی بازبین/)).toHaveTextContent(
      'فقط بازبینان پلتفرم می‌بینند',
    );
    expect(screen.getByText(/یادداشت خصوصی بازبین/)).toHaveTextContent('با دفتر ثبت تماس گرفته شد');
  });
});

describe('the supplier page itself', () => {
  it.each(SUPPLIER_NOTICES)(
    'says the %s notice once, in its own words, as a status',
    async (notice: SupplierNotice) => {
      const { container } = render(
        <SupplierDetailScreen result={{ kind: 'OK', data: DETAIL }} notice={notice} />,
      );
      expect(screen.getByText(SUPPLIER_NOTICE_TEXT[notice].text)).toBeInTheDocument();
      expect(await axe(container)).toHaveNoViolations();
    },
  );

  it('shows each evidence document by its id and label only — no link, nothing opened or resolved', () => {
    const { container } = render(<SupplierDetailScreen result={{ kind: 'OK', data: DETAIL }} />);
    expect(screen.getByText('DOC_LICENCE_1')).toBeInTheDocument();
    expect(screen.getByText('پروانه کسب')).toBeInTheDocument();
    expect(screen.getByText('DOC_NO_LABEL')).toBeInTheDocument();
    expect(container.querySelectorAll('a[href]')).toHaveLength(0);
    expect(screen.getByText(/سامانه آن را نگشوده و نسنجیده است/)).toBeInTheDocument();
  });

  it('shows no commands and no note when it was given none', () => {
    render(<SupplierDetailScreen result={{ kind: 'OK', data: DETAIL }} />);
    expect(screen.queryAllByRole('button')).toHaveLength(0);
  });

  it('draws the empty states with the request form below them for an organization with nothing sent yet', () => {
    const empty = { ...DETAIL, qualifications: [], suspensions: [] };
    drawn(empty, SUPPLIER_ORG, ['ORGANIZATION_ADMIN']);
    expect(screen.getByText('هیچ درخواست صلاحیتی ثبت نشده')).toBeInTheDocument();
    expect(screen.getByText('هیچ تعلیقی ثبت نشده')).toBeInTheDocument();
    expect(buttons()).toContain('بازبینی درخواست صلاحیت');
  });

  it.each([
    [{ kind: 'FORBIDDEN' } as const, /در اختیار شما نیست/],
    [{ kind: 'NOT_FOUND' } as const, /پیدا نشد/],
    [{ kind: 'UNAVAILABLE', status: 503, correlationId: 'corr-down' } as const, /corr-down/],
  ])('draws no command when the read is %j', (result, expected) => {
    const { container } = render(
      <SupplierDetailScreen result={result as ReadResult<SupplierDetail>} commands={NO_COMMANDS} />,
    );
    expect(container).toHaveTextContent(expected);
    expect(screen.queryAllByRole('button')).toHaveLength(0);
  });
});

describe('the directory page', () => {
  const PAGE: ReadResult<SupplierPage> = {
    kind: 'OK',
    data: {
      items: [
        {
          id: 'SUP_OWN',
          organizationId: SUPPLIER_ORG,
          displayName: 'تعمیرگاه ما',
          status: 'ACTIVE',
          capabilities: ['WORKSHOP_SERVICE'],
          qualifiedFor: [],
          registeredAt: '2026-08-01T08:00:00.000Z',
        },
        {
          id: 'SUP_OTHER',
          organizationId: 'ORG-OTHER',
          displayName: 'تعمیرگاه دیگر',
          status: 'ACTIVE',
          capabilities: ['WORKSHOP_SERVICE'],
          qualifiedFor: [],
          registeredAt: '2026-08-01T08:00:00.000Z',
        },
      ],
      nextCursor: null,
      hasMore: false,
    },
  };

  it('marks the row of the organization the session acts for — the API has no “my supplier”', () => {
    render(
      <SuppliersScreen
        result={PAGE}
        query={{ context: TEST_CONTEXT }}
        ownOrganizationId={SUPPLIER_ORG}
      />,
    );
    expect(screen.getAllByText('سازمان شما')).toHaveLength(1);
    expect(screen.getByText('سازمان شما').closest('li')).toHaveTextContent('تعمیرگاه ما');
  });

  it('draws the registration form only when it was given one, above the directory', async () => {
    const { container } = render(
      <SuppliersScreen
        result={PAGE}
        query={{ context: TEST_CONTEXT }}
        register={<RegisterSupplierForm csrfToken={CSRF} submissionId={SUBMISSION} />}
      />,
    );
    expect(
      screen.getByRole('heading', { name: 'ثبت پرونده تأمین‌کننده برای سازمان شما' }),
    ).toBeInTheDocument();
    expect(await axe(container)).toHaveNoViolations();
  });

  it('draws no registration and no mark by default', () => {
    render(<SuppliersScreen result={PAGE} query={{ context: TEST_CONTEXT }} />);
    expect(screen.queryByText('سازمان شما')).toBeNull();
    expect(screen.queryByRole('heading', { name: /ثبت پرونده/ })).toBeNull();
  });
});
