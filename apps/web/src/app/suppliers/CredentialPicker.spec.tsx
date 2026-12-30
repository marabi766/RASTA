import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { axe } from 'jest-axe';
import { Suspense, use, useState, type ReactNode } from 'react';

import { BASELINE_FIELD, CSRF_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
import { INITIAL_EVIDENCE_ROWS, MAX_EVIDENCE_ITEMS } from '@/lib/supplier-commands';
import type { SupplierCredentialOptionsResult } from '@/server/supplier-credential-options';

import { SubmitQualificationForm } from './SupplierForms';

const mockRouter = { replace: jest.fn(), refresh: jest.fn() };
const mockWrite = jest.fn();
jest.mock('next/navigation', () => ({ useRouter: () => mockRouter }));
jest.mock('./supplier-actions', () => ({
  submitQualificationRequest: (id: string, previous: unknown, sent: FormData) =>
    mockWrite(id, previous, sent),
}));

const BOUND = {
  supplierId: 'SUP_01J00000000000000000000000',
  csrfToken: 'csrf-local',
  baseline: 'proof-initial',
  submissionId: 'sub_initial',
  capabilities: ['GOODS_SUPPLY', 'CONTRACTING'],
} as const;
const PICKER = {
  supplierId: BOUND.supplierId,
  context: 'test-org',
  href: `/suppliers/${BOUND.supplierId}?pickEvidence=1&ctx=test-org`,
  result: null,
};
const ITEMS = Array.from({ length: 6 }, (_, index) => ({
  documentId: `DOC_${index + 1}`,
  filename: `گواهی ${index + 1}.pdf`,
  createdAt: `2026-08-0${index + 1}T08:00:00.000Z`,
}));
const OPTIONS = { kind: 'OK', data: { items: ITEMS, truncated: true } } as const;
const CORRECTIONS = [
  { id: 'QUA_A', capability: 'GOODS_SUPPLY', reason: 'تاریخ گذشته', previousDocuments: ['DOC_1'] },
] as const;
const REVIEW = 'بازبینی درخواست صلاحیت';
const CONFIRM = 'ارسال درخواست صلاحیت';
const EDIT = 'ویرایش درخواست';
const REQUEST = 'نمایش اسناد من';
const REFRESH = 'به‌روزرسانی فهرست اسناد';

function field(name: string): HTMLInputElement {
  const input = document.querySelector<HTMLInputElement>(`[name="${name}"]`);
  if (!input) throw new Error(`Missing form control ${name}`);
  return input;
}

function change(name: string, value: string): void {
  fireEvent.change(field(name), { target: { value } });
}

async function press(name: string | RegExp): Promise<void> {
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name }));
  });
}

function choice(index: number): string {
  return `انتخاب سند گواهی ${index}.pdf، DOC_${index}`;
}

// A read returns a new server render with newly issued write proofs.
// It must neither post the form nor carry the earlier proofs into the new editor.
function ReadPage({
  result,
  corrections,
}: {
  result: SupplierCredentialOptionsResult;
  corrections?: typeof CORRECTIONS;
}): ReactNode {
  const [loaded, setLoaded] = useState(false);
  mockRouter.replace.mockImplementation(() => setLoaded(true));
  return (
    <SubmitQualificationForm
      {...BOUND}
      corrections={corrections}
      submissionId={loaded ? 'sub_fresh' : BOUND.submissionId}
      baseline={loaded ? 'proof-fresh' : BOUND.baseline}
      picker={{ ...PICKER, result: loaded ? result : null }}
    />
  );
}

beforeEach(() => {
  mockRouter.replace.mockReset();
  mockRouter.refresh.mockReset();
  mockWrite.mockReset();
});

describe('private supplier credentials', () => {
  it('keeps sparse manual rows on read, pages by name and date, and sends only reviewed references after confirmation', async () => {
    const { container } = render(<ReadPage result={OPTIONS} />);
    change('capability', 'GOODS_SUPPLY');
    change('statement', '  توضیح  ');
    change('evidenceLabel_0', ' برچسب دستی ');
    await press('افزودن سند');
    change('evidenceDocumentId_3', ' DOC_3 ');
    expect(mockRouter.replace).not.toHaveBeenCalled();
    expect(screen.queryByText('گواهی 1.pdf')).toBeNull();

    await press(REQUEST);
    expect(mockRouter.replace.mock.calls).toEqual([[PICKER.href, { scroll: false }]]);
    expect(screen.getByRole('status')).toHaveFocus();
    expect(field('statement')).toHaveValue('  توضیح  ');
    expect(field('capability')).toHaveValue('GOODS_SUPPLY');
    expect(field('evidenceDocumentId_3')).toHaveValue(' DOC_3 ');
    const list = screen.getByRole('list', { name: 'اسناد صلاحیت' });
    expect(within(list).getAllByRole('listitem')).toHaveLength(5);
    expect(list.querySelector('time')).toHaveAttribute('dateTime', ITEMS[0]!.createdAt);
    expect(list.querySelector('time')).toHaveTextContent('۱۴۰۵');
    expect(within(list).queryByRole('link')).toBeNull();
    expect(screen.queryByRole('button', { name: choice(3) })).toBeNull();
    expect(screen.getByText(/فهرست کامل نیست/)).toBeInTheDocument();
    expect(await axe(container)).toHaveNoViolations();

    const firstOption = screen.getByRole('button', { name: choice(1) });
    firstOption.focus();
    await press(choice(1));
    expect(firstOption).toHaveFocus();
    expect(firstOption).toHaveAttribute('aria-disabled', 'true');
    expect(field('evidenceDocumentId_0')).toHaveValue('');
    expect(field('evidenceLabel_0')).toHaveValue(' برچسب دستی ');
    expect(field('evidenceDocumentId_1')).toHaveValue('DOC_1');
    expect(field('evidenceLabel_1')).toHaveValue('');
    expect(screen.queryByRole('button', { name: choice(1) })).toBeNull();
    change('evidenceLabel_1', 'برای حذف');
    await press('حذف سند ۲');
    expect(field('evidenceDocumentId_1')).toHaveValue('');
    expect(field('evidenceLabel_1')).toHaveValue('');
    change('evidenceDocumentId_0', ' DOC_Manual ');
    await press('اسناد بعدی');
    await press(choice(6));
    expect(field('evidenceDocumentId_1')).toHaveValue('DOC_6');
    await press('اسناد قبلی');
    await press(REVIEW);
    expect(screen.getByText('گواهی 6.pdf')).toBeInTheDocument();
    expect(screen.getByText('DOC_Manual')).toBeInTheDocument();
    expect(screen.queryByText('گواهی 1.pdf')).toBeNull();
    expect(screen.queryByRole('button', { name: REFRESH })).toBeNull();
    expect(await axe(container)).toHaveNoViolations();
    await press(EDIT);
    expect(field('evidenceDocumentId_1')).toHaveValue('DOC_6');
    await press(REVIEW);
    expect(mockWrite).not.toHaveBeenCalled();
    mockWrite.mockResolvedValueOnce({ kind: 'FORBIDDEN', correlationId: 'refusal' });
    await press(CONFIRM);
    expect(mockWrite).toHaveBeenCalledTimes(1);
    const [supplierId, , sent] = mockWrite.mock.calls[0] as [string, unknown, FormData];
    expect(supplierId).toBe(BOUND.supplierId);
    expect([...sent.entries()]).toEqual([
      [CSRF_FIELD, BOUND.csrfToken],
      [SUBMISSION_FIELD, 'sub_fresh'],
      [BASELINE_FIELD, 'proof-fresh'],
      ['capability', 'GOODS_SUPPLY'],
      ['statement', 'توضیح'],
      ['evidenceDocumentId_0', 'DOC_Manual'],
      ['evidenceLabel_0', 'برچسب دستی'],
      ['evidenceDocumentId_1', 'DOC_6'],
      ['evidenceDocumentId_2', 'DOC_3'],
    ]);
    expect(screen.queryByText('گواهی 6.pdf')).toBeNull();
    expect(screen.queryByRole('button', { name: REFRESH })).toBeNull();
    expect(field('evidenceDocumentId_0')).toHaveValue('');
  });

  it('refuses old evidence and duplicate references, preserves a server correction, and requires a new review', async () => {
    render(<ReadPage result={OPTIONS} corrections={CORRECTIONS} />);
    await act(async () => change('capability', 'GOODS_SUPPLY'));
    await press(REQUEST);
    expect(screen.getByText(/در درخواست ردشده این دسته استفاده شده/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: choice(1) })).toBeNull();
    await press(REVIEW);
    expect(screen.getByRole('alert')).toHaveTextContent('سند تازه');
    change('evidenceDocumentId_0', ' DOC_1 ');
    await press(choice(2));
    await press(REVIEW);
    expect(screen.getByRole('alert')).toHaveTextContent('سند تازه');
    change('evidenceDocumentId_0', ' DOC_2 ');
    await press(REVIEW);
    expect(screen.getByRole('alert')).toHaveTextContent('هر سند را فقط یک بار پیوست کنید');
    await press('حذف سند ۱');
    await press(REVIEW);
    expect(mockWrite).not.toHaveBeenCalled();
    mockWrite.mockResolvedValueOnce({
      kind: 'INVALID',
      submissionId: 'sub_retry',
      values: {
        capability: 'GOODS_SUPPLY',
        statement: '',
        evidence: [{ documentId: 'DOC_2', label: '' }],
      },
      fieldErrors: { evidence: 'این سند قابل پیوست نیست.' },
      message: null,
    });
    await press(CONFIRM);
    expect(screen.getByRole('alert')).toHaveTextContent('این سند قابل پیوست نیست.');
    expect(field('evidenceDocumentId_1')).toHaveValue('DOC_2');
    expect(field(SUBMISSION_FIELD)).toHaveValue('sub_retry');
    await press('حذف سند ۲');
    await press(choice(4));
    await press(REVIEW);
    expect(screen.getByText('گواهی 4.pdf')).toBeInTheDocument();
    expect(mockWrite).toHaveBeenCalledTimes(1);
    expect((mockWrite.mock.calls[0]![2] as FormData).get('evidenceDocumentId_0')).toBe('DOC_2');
  });

  it.each([
    [{ kind: 'FORBIDDEN' }, 'دسترسی به فهرست اسناد'],
    [{ kind: 'SUSPENDED' }, 'در زمان تعلیق'],
    [{ kind: 'UNAVAILABLE' }, 'دریافت فهرست اسناد ممکن نشد'],
    [{ kind: 'INVALID_QUERY' }, 'دریافت فهرست اسناد ممکن نشد'],
    [{ kind: 'OK', data: { items: [], truncated: false } }, 'سند قابل انتخابی پیدا نشد'],
  ] as const)(
    'shows a safe state for %j and leaves manual entry available',
    async (result, message) => {
      render(<ReadPage result={result} />);
      change('statement', 'پیش‌نویس');
      await press(REQUEST);
      expect(screen.getByRole('status')).toHaveTextContent(message);
      expect(screen.queryByRole('list', { name: 'اسناد صلاحیت' })).toBeNull();
      expect(field('statement')).toHaveValue(
        result.kind === 'UNAVAILABLE' || result.kind === 'OK' ? 'پیش‌نویس' : '',
      );
      change('capability', 'GOODS_SUPPLY');
      change('evidenceDocumentId_0', 'DOC_Manual');
      await press(REFRESH);
      expect(mockRouter.refresh).toHaveBeenCalledTimes(1);
      await press(REVIEW);
      expect(screen.getByText('DOC_Manual')).toBeInTheDocument();
      expect(mockWrite).not.toHaveBeenCalled();
    },
  );

  it('hides stale names and blocks review during a read without transferring fields to a different supplier', async () => {
    let finish!: () => void;
    const ready = new Promise<void>((resolve) => {
      finish = resolve;
    });
    function Refreshing(): ReactNode {
      const [changed, setChanged] = useState(false);
      mockRouter.refresh.mockImplementation(() => setChanged(true));
      if (changed) use(ready);
      const supplierId = changed ? 'SUP_B' : BOUND.supplierId;
      return (
        <SubmitQualificationForm
          {...BOUND}
          supplierId={supplierId}
          submissionId={changed ? 'sub_other' : BOUND.submissionId}
          picker={{
            ...PICKER,
            supplierId,
            result: changed ? { kind: 'OK', data: { items: [], truncated: false } } : OPTIONS,
          }}
        />
      );
    }

    render(
      <Suspense fallback={null}>
        <Refreshing />
      </Suspense>,
    );
    change('statement', 'پیش‌نویس');
    await press(choice(1));
    await press(REFRESH);
    expect(screen.getByRole('status')).toHaveTextContent('در حال دریافت');
    expect(screen.queryAllByText('گواهی 1.pdf')).toHaveLength(0);
    expect(screen.getByRole('button', { name: REVIEW })).toBeDisabled();
    expect(field('evidenceDocumentId_0')).toBeDisabled();
    await act(async () => {
      finish();
      await ready;
    });
    expect(field('statement')).toHaveValue('');
    expect(field('evidenceDocumentId_0')).toHaveValue('');
    expect(mockWrite).not.toHaveBeenCalled();
  });

  it('clears private results and selected references across changes of record, authority or hold', async () => {
    const picker = { ...PICKER, result: OPTIONS };
    const { rerender } = render(<SubmitQualificationForm {...BOUND} picker={picker} />);
    for (const next of [
      { ...BOUND, supplierId: 'SUP_B', picker },
      { ...BOUND, csrfToken: 'new-session' },
      { ...BOUND, held: true, picker },
      { ...BOUND, picker: { ...picker, result: { kind: 'FORBIDDEN' as const } } },
    ]) {
      rerender(<SubmitQualificationForm {...BOUND} picker={picker} />);
      await press(choice(1));
      expect(field('evidenceDocumentId_0')).toHaveValue('DOC_1');
      rerender(<SubmitQualificationForm {...next} />);
      expect(screen.queryByText('گواهی 1.pdf')).toBeNull();
      expect(field('evidenceDocumentId_0')).toHaveValue('');
      expect(screen.queryByRole('button', { name: choice(2) })).toBeNull();
    }
    expect(mockWrite).not.toHaveBeenCalled();
  });

  it('appends without overwriting manual rows and never exceeds the evidence limit', async () => {
    render(<SubmitQualificationForm {...BOUND} picker={{ ...PICKER, result: OPTIONS }} />);
    for (let i = 0; i < MAX_EVIDENCE_ITEMS; i++) {
      if (i === INITIAL_EVIDENCE_ROWS) {
        await press(choice(2));
        expect(field(`evidenceDocumentId_${i}`)).toHaveValue('DOC_2');
        continue;
      }
      if (i > INITIAL_EVIDENCE_ROWS) await press('افزودن سند');
      change(`evidenceDocumentId_${i}`, `DOC_manual_${i}`);
    }
    expect(screen.getByRole('button', { name: choice(1) })).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'افزودن سند' })).toBeNull();
    await press('حذف سند ۲');
    await press(choice(1));
    expect(field('evidenceDocumentId_1')).toHaveValue('DOC_1');
    expect(field('evidenceDocumentId_0')).toHaveValue('DOC_manual_0');
    expect(mockWrite).not.toHaveBeenCalled();
  });
});
