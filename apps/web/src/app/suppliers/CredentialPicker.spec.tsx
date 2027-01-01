import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { axe } from 'jest-axe';
import { Suspense, use, useState, type ReactNode } from 'react';

import { BASELINE_FIELD, CSRF_FIELD, SUBMISSION_FIELD } from '@/lib/form-fields';
import { INITIAL_EVIDENCE_ROWS, MAX_EVIDENCE_ITEMS } from '@/lib/supplier-commands';
import type { SupplierCredentialOptionsResult } from '@/server/supplier-credential-options';

import { SubmitQualificationForm } from './SupplierForms';

const mockRouter = { replace: jest.fn(), refresh: jest.fn() };
const mockWrite = jest.fn();
const mockReadMore = jest.fn();
jest.mock('next/navigation', () => ({ useRouter: () => mockRouter }));
jest.mock('./supplier-actions', () => ({
  readMoreSupplierCredentials: (id: string, cursor: string, proof: FormData, capability?: string) =>
    mockReadMore(id, cursor, proof, capability),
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
  links: BOUND.capabilities.map((capability, index) => ({
    capability,
    href: `/suppliers/${BOUND.supplierId}?pickEvidence=opaque-${index}&ctx=test-org`,
  })),
  result: null,
};
const ITEMS = Array.from({ length: 6 }, (_, index) => ({
  documentId: `DOC_${index + 1}`,
  filename: `گواهی ${index + 1}.pdf`,
  createdAt: `2026-08-0${index + 1}T08:00:00.000Z`,
}));
const OPTIONS = { kind: 'OK', data: { items: ITEMS, truncated: true } } as const;
const FIRST_WINDOW = {
  kind: 'OK',
  data: { items: ITEMS.slice(0, 5), truncated: true, nextCursor: 'opaque-fourth-page' },
} as const;
const FIFTH_PAGE = {
  kind: 'OK',
  data: { items: [ITEMS[1]!, ITEMS[5]!], truncated: false },
} as const;
const REFRESHED_WINDOW = {
  kind: 'OK',
  data: { ...FIRST_WINDOW.data, nextCursor: 'fresh-first-cursor' },
} as const;
const INTERRUPTED_CURSOR = 'interrupted-cursor';
const DEVICES = [
  { device: 'desktop', width: 1280 },
  { device: 'mobile', width: 390 },
];
const CORRECTIONS = [
  { id: 'QUA_A', capability: 'GOODS_SUPPLY', reason: 'تاریخ گذشته', previousDocuments: ['DOC_1'] },
] as const;
const REVIEW = 'بازبینی درخواست صلاحیت';
const CONFIRM = 'ارسال درخواست صلاحیت';
const EDIT = 'ویرایش درخواست';
const REQUEST = 'نمایش اسناد من';
const REFRESH = 'به‌روزرسانی فهرست اسناد';
const MORE = 'دریافت اسناد بیشتر';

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

function activateOn(device: string): (name: string) => Promise<void> {
  return async (name) => {
    const control = screen.getByRole('button', { name });
    expect(control).toBeEnabled();
    await act(async () => {
      if (device === 'mobile') {
        fireEvent.touchStart(control);
        fireEvent.touchEnd(control);
      } else {
        control.focus();
        expect(control).toHaveFocus();
      }
      fireEvent.click(control);
    });
  };
}

// A read returns a new server render with newly issued write proofs.
// It must neither post the form nor carry the earlier proofs into the new editor.
function ReadPage({
  result,
  corrections,
  refreshed = result,
  refreshedContext = PICKER.context,
}: {
  result: SupplierCredentialOptionsResult;
  corrections?: typeof CORRECTIONS;
  refreshed?: SupplierCredentialOptionsResult;
  refreshedContext?: string;
}): ReactNode {
  const [href, setHref] = useState<string>();
  const [revision, setRevision] = useState(0);
  mockRouter.replace.mockImplementation((url: string) => setHref(url));
  mockRouter.refresh.mockImplementation(() => setRevision((previous) => previous + 1));
  const stamp = revision ? `retry-${revision}` : 'fresh';
  return (
    <SubmitQualificationForm
      {...BOUND}
      corrections={corrections}
      submissionId={href ? `sub_${stamp}` : BOUND.submissionId}
      baseline={href ? `proof-${stamp}` : BOUND.baseline}
      picker={{
        ...PICKER,
        context: revision ? refreshedContext : PICKER.context,
        capability: PICKER.links.find((link) => link.href === href)?.capability,
        result: href ? (revision ? refreshed : result) : null,
      }}
    />
  );
}

async function interruptSearch({
  activate = press,
  correction = true,
  refreshedContext,
}: {
  activate?: (name: string) => Promise<void>;
  correction?: boolean;
  refreshedContext?: string;
} = {}): Promise<HTMLElement> {
  const { container } = render(
    <ReadPage
      result={FIRST_WINDOW}
      corrections={correction ? CORRECTIONS : undefined}
      refreshed={REFRESHED_WINDOW}
      refreshedContext={refreshedContext}
    />,
  );
  mockReadMore
    .mockResolvedValueOnce({
      kind: 'OK',
      data: { ...FIFTH_PAGE.data, truncated: true, nextCursor: 'filtered-cursor' },
    })
    .mockResolvedValueOnce({
      kind: 'OK',
      data: { items: [], truncated: true, nextCursor: INTERRUPTED_CURSOR },
    })
    .mockResolvedValueOnce({ kind: 'UNAVAILABLE' });
  await act(async () => change('capability', 'GOODS_SUPPLY'));
  await activate(REQUEST);
  await activate(choice(2));
  await activate(MORE);
  await activate(choice(6));
  change('evidenceLabel_1', 'برچسب خصوصی');
  change('evidenceDocumentId_2', 'DOC_Manual');
  change('statement', 'توضیح اصلاح');
  await activate(MORE);
  await activate(MORE);
  expect(mockReadMore.mock.calls.map(([, cursor]) => cursor)).toEqual([
    FIRST_WINDOW.data.nextCursor,
    'filtered-cursor',
    INTERRUPTED_CURSOR,
  ]);
  return container;
}

beforeEach(() => {
  mockRouter.replace.mockReset();
  mockRouter.refresh.mockReset();
  mockWrite.mockReset();
  mockReadMore.mockReset();
});

describe('private supplier credentials', () => {
  it.each(DEVICES)(
    'selects fifth-page correction evidence once on $device through review and edit',
    async ({ device, width }) => {
      const viewport = jest.replaceProperty(window, 'innerWidth', width);
      const activate = activateOn(device);

      try {
        mockReadMore.mockResolvedValueOnce(FIFTH_PAGE);
        const { container } = render(<ReadPage result={FIRST_WINDOW} corrections={CORRECTIONS} />);
        await act(async () => change('capability', 'GOODS_SUPPLY'));
        await activate(REQUEST);
        expect(screen.queryByRole('button', { name: choice(1) })).toBeNull();
        await activate(choice(2));
        change('evidenceLabel_0', 'برچسب خصوصی');
        change('statement', 'توضیح اصلاح');
        await activate(MORE);
        expect(mockReadMore).toHaveBeenCalledTimes(1);
        const [supplier, cursor, proof] = mockReadMore.mock.calls[0] as [string, string, FormData];
        expect([supplier, cursor]).toEqual([BOUND.supplierId, FIRST_WINDOW.data.nextCursor]);
        expect([...proof.entries()]).toEqual([
          [CSRF_FIELD, BOUND.csrfToken],
          [BASELINE_FIELD, 'proof-fresh'],
        ]);
        expect(mockRouter.replace).toHaveBeenCalledTimes(1);
        expect(mockRouter.replace).toHaveBeenCalledWith(PICKER.links[0]!.href, { scroll: false });
        expect(mockReadMore.mock.calls[0]?.[3]).toBe('GOODS_SUPPLY');
        expect(mockRouter.refresh).not.toHaveBeenCalled();
        expect(container.innerHTML).not.toContain(cursor);
        expect(screen.queryByRole('button', { name: MORE })).toBeNull();
        expect(screen.getByRole('status')).toHaveTextContent('۶ سند');
        await activate(choice(6));
        await activate('اسناد قبلی');
        const chosen = screen.getByRole('button', { name: /انتخاب شده گواهی 2/ });
        expect(chosen).toHaveAttribute('aria-disabled', 'true');
        fireEvent.click(chosen);
        expect(field('evidenceDocumentId_0')).toHaveValue('DOC_2');
        expect(field('evidenceLabel_0')).toHaveValue('برچسب خصوصی');
        expect(field('evidenceDocumentId_1')).toHaveValue('DOC_6');
        expect(field('evidenceDocumentId_2')).toHaveValue('');
        await activate(REVIEW);
        expect(screen.getByText('گواهی 2.pdf')).toBeInTheDocument();
        expect(screen.getByText('گواهی 6.pdf')).toBeInTheDocument();
        expect(screen.getByText('توضیح اصلاح')).toBeInTheDocument();
        await activate(EDIT);
        expect(field('evidenceDocumentId_1')).toHaveValue('DOC_6');
        await activate(REVIEW);
        expect(mockWrite).not.toHaveBeenCalled();
        mockWrite.mockResolvedValueOnce({ kind: 'FORBIDDEN', correlationId: 'refusal' });
        await activate(CONFIRM);
        expect(mockWrite).toHaveBeenCalledTimes(1);
        const sent = mockWrite.mock.calls[0]![2] as FormData;
        expect([...sent.entries()]).toEqual([
          [CSRF_FIELD, BOUND.csrfToken],
          [SUBMISSION_FIELD, 'sub_fresh'],
          [BASELINE_FIELD, 'proof-fresh'],
          ['capability', 'GOODS_SUPPLY'],
          ['statement', 'توضیح اصلاح'],
          ['evidenceDocumentId_0', 'DOC_2'],
          ['evidenceLabel_0', 'برچسب خصوصی'],
          ['evidenceDocumentId_1', 'DOC_6'],
        ]);
      } finally {
        viewport.restore();
      }
    },
  );

  it('resubmits once with fresh evidence after windows containing only rejected documents', async () => {
    const empty = { ...FIRST_WINDOW.data, items: [] };
    mockReadMore
      .mockResolvedValueOnce({ kind: 'OK', data: { ...empty, nextCursor: 'next-window' } })
      .mockResolvedValueOnce(FIFTH_PAGE);
    render(<ReadPage result={{ kind: 'OK', data: empty }} corrections={CORRECTIONS} />);
    await act(async () => change('capability', 'GOODS_SUPPLY'));
    change('statement', 'اصلاح درخواست');
    await press(REQUEST);
    expect(screen.queryByRole('list')).toBeNull();
    await press(MORE);
    expect(screen.queryByRole('list')).toBeNull();
    await press(MORE);
    expect(mockReadMore.mock.calls.map(([, cursor, , capability]) => [cursor, capability])).toEqual(
      [
        [FIRST_WINDOW.data.nextCursor, 'GOODS_SUPPLY'],
        ['next-window', 'GOODS_SUPPLY'],
      ],
    );
    await press(choice(6));
    await press(REVIEW);
    expect(screen.getByText('گواهی 6.pdf')).toBeInTheDocument();
    expect(mockWrite).not.toHaveBeenCalled();
    mockWrite.mockResolvedValueOnce({ kind: 'NOT_CHECKED' });
    const confirm = screen.getByRole('button', { name: CONFIRM });
    await act(async () => {
      fireEvent.click(confirm);
      fireEvent.click(confirm);
    });
    expect(mockWrite).toHaveBeenCalledTimes(1);
    const sent = mockWrite.mock.calls[0]![2] as FormData;
    expect([...sent.entries()]).toEqual([
      [CSRF_FIELD, BOUND.csrfToken],
      [SUBMISSION_FIELD, 'sub_fresh'],
      [BASELINE_FIELD, 'proof-fresh'],
      ['capability', 'GOODS_SUPPLY'],
      ['statement', 'اصلاح درخواست'],
      ['evidenceDocumentId_0', 'DOC_6'],
    ]);
    await press(EDIT);
    expect(field('statement')).toHaveValue('اصلاح درخواست');
    expect(field('evidenceDocumentId_0')).toHaveValue('DOC_6');
  });

  it('hides private names on a failed continuation but retains manual entries for a refresh', async () => {
    mockReadMore.mockRejectedValueOnce(new Error('private transport detail'));
    const { container } = render(<ReadPage result={FIRST_WINDOW} corrections={CORRECTIONS} />);
    await act(async () => change('capability', 'GOODS_SUPPLY'));
    await press(REQUEST);
    await press(choice(2));
    change('evidenceLabel_0', 'گواهی تازه');
    change('evidenceDocumentId_1', 'DOC_Manual');
    await press(MORE);
    expect(screen.getByRole('status')).toHaveTextContent('دریافت فهرست اسناد ممکن نشد');
    expect(container.innerHTML).not.toMatch(
      /گواهی 2\.pdf|private transport detail|opaque-fourth-page/,
    );
    expect(screen.queryByRole('button', { name: MORE })).toBeNull();
    expect(field('evidenceDocumentId_0')).toHaveValue('DOC_2');
    expect(field('evidenceLabel_0')).toHaveValue('گواهی تازه');
    expect(field('evidenceDocumentId_1')).toHaveValue('DOC_Manual');
    await press(REFRESH);
    expect(mockRouter.refresh).toHaveBeenCalledTimes(1);
    expect(field('capability')).toHaveValue('GOODS_SUPPLY');
    expect(field('evidenceDocumentId_0')).toHaveValue('DOC_2');
    expect(field('evidenceLabel_0')).toHaveValue('گواهی تازه');
    expect(field('evidenceDocumentId_1')).toHaveValue('DOC_Manual');
    mockReadMore.mockResolvedValueOnce(FIFTH_PAGE);
    await press(MORE);
    expect((mockReadMore.mock.calls[1]?.[2] as FormData).get(BASELINE_FIELD)).toBe('proof-retry-1');
    expect(mockReadMore.mock.calls[1]?.[3]).toBe('GOODS_SUPPLY');
    await press(choice(6));
    expect(field('evidenceDocumentId_2')).toHaveValue('DOC_6');
    expect(mockWrite).not.toHaveBeenCalled();
  });

  it.each(DEVICES)(
    'resumes the interrupted correction window with fresh proof on $device',
    async ({ device, width }) => {
      const viewport = jest.replaceProperty(window, 'innerWidth', width);
      const activate = activateOn(device);
      try {
        const container = await interruptSearch({ activate });
        expect(screen.getByRole('status')).toHaveTextContent('دریافت فهرست اسناد ممکن نشد');
        expect(screen.queryByRole('button', { name: MORE })).toBeNull();
        expect(container.innerHTML).not.toMatch(/گواهی \d\.pdf|interrupted-cursor|filtered-cursor/);
        await activate(REFRESH);
        expect(mockRouter.refresh).toHaveBeenCalledTimes(1);
        expect(mockRouter.replace).toHaveBeenCalledTimes(1);
        expect(mockRouter.replace).toHaveBeenCalledWith(PICKER.links[0]!.href, { scroll: false });
        expect(mockReadMore).toHaveBeenCalledTimes(3);
        expect(screen.getByRole('status')).toHaveTextContent('برای ادامه از محل توقف');
        expect(field('capability')).toHaveValue('GOODS_SUPPLY');
        expect(field('statement')).toHaveValue('توضیح اصلاح');
        expect(field('evidenceDocumentId_0')).toHaveValue('DOC_2');
        expect(field('evidenceDocumentId_1')).toHaveValue('DOC_6');
        expect(field('evidenceLabel_1')).toHaveValue('برچسب خصوصی');
        expect(field('evidenceDocumentId_2')).toHaveValue('DOC_Manual');
        expect(screen.queryByText('گواهی 6.pdf')).toBeNull();
        mockReadMore.mockResolvedValueOnce({
          kind: 'OK',
          data: {
            items: [ITEMS[1], { ...ITEMS[5], documentId: 'DOC_7', filename: 'گواهی 7.pdf' }],
            truncated: false,
          },
        });
        await activate(MORE);
        expect(mockReadMore).toHaveBeenCalledTimes(4);
        expect(mockReadMore).toHaveBeenLastCalledWith(
          BOUND.supplierId,
          INTERRUPTED_CURSOR,
          expect.any(FormData),
          'GOODS_SUPPLY',
        );
        const proof = mockReadMore.mock.calls[3]![2] as FormData;
        expect([...proof.entries()]).toEqual([
          [CSRF_FIELD, BOUND.csrfToken],
          [BASELINE_FIELD, 'proof-retry-1'],
        ]);
        expect(screen.queryByRole('button', { name: MORE })).toBeNull();
        expect(screen.getByRole('status')).toHaveTextContent('۶ سند');
        expect(screen.getByRole('status')).toHaveTextContent('جست‌وجو از محل توقف ادامه یافت');
        expect(container.innerHTML).not.toMatch(
          /گواهی 6\.pdf|interrupted-cursor|fresh-first-cursor/,
        );
        await activate(choice(7));
        await activate(REVIEW);
        expect(screen.getByText('گواهی 7.pdf')).toBeInTheDocument();
        expect(screen.queryByText('گواهی 6.pdf')).toBeNull();
        expect(mockWrite).not.toHaveBeenCalled();
        mockWrite.mockResolvedValueOnce({ kind: 'NOT_CHECKED' });
        await activate(CONFIRM);
        expect(mockWrite).toHaveBeenCalledTimes(1);
        expect([...(mockWrite.mock.calls[0]![2] as FormData).entries()]).toEqual([
          [CSRF_FIELD, BOUND.csrfToken],
          [SUBMISSION_FIELD, 'sub_retry-1'],
          [BASELINE_FIELD, 'proof-retry-1'],
          ['capability', 'GOODS_SUPPLY'],
          ['statement', 'توضیح اصلاح'],
          ['evidenceDocumentId_0', 'DOC_2'],
          ['evidenceDocumentId_1', 'DOC_6'],
          ['evidenceLabel_1', 'برچسب خصوصی'],
          ['evidenceDocumentId_2', 'DOC_Manual'],
          ['evidenceDocumentId_3', 'DOC_7'],
        ]);
      } finally {
        viewport.restore();
      }
    },
  );

  it('keeps only the interrupted position across a second outage, then advances normally', async () => {
    const container = await interruptSearch();
    await press(REFRESH);
    mockReadMore.mockRejectedValueOnce(new Error('private transport details'));
    await press(MORE);
    expect(container.innerHTML).not.toMatch(/گواهی \d\.pdf|private transport|interrupted-cursor/);
    await press(REFRESH);
    expect(field('statement')).toHaveValue('توضیح اصلاح');
    mockReadMore
      .mockResolvedValueOnce({
        kind: 'OK',
        data: { items: [], truncated: true, nextCursor: 'following-cursor' },
      })
      .mockResolvedValueOnce(FIFTH_PAGE);
    await press(MORE);
    await press(MORE);
    expect(mockReadMore.mock.calls.slice(3).map(([, cursor]) => cursor)).toEqual([
      INTERRUPTED_CURSOR,
      INTERRUPTED_CURSOR,
      'following-cursor',
    ]);
    expect((mockReadMore.mock.calls[4]![2] as FormData).get(BASELINE_FIELD)).toBe('proof-retry-2');
    expect(mockWrite).not.toHaveBeenCalled();
  });

  it.each([
    [{ kind: 'FORBIDDEN' }, 'دیگر مجاز نیست'],
    [{ kind: 'SUSPENDED' }, 'تعلیق شده است'],
    [{ kind: 'INVALID_QUERY' }, 'دیگر معتبر نیست'],
    [
      { kind: 'OK', data: { ...FIRST_WINDOW.data, nextCursor: INTERRUPTED_CURSOR } },
      'دیگر معتبر نیست',
    ],
    [REFRESHED_WINDOW, 'دیگر معتبر نیست'],
  ] as const)(
    'retires the interrupted cursor and draft on retry refusal %j',
    async (reply, message) => {
      const container = await interruptSearch();
      await press(REFRESH);
      mockReadMore.mockResolvedValueOnce(reply);
      await press(MORE);
      expect(mockReadMore.mock.calls[3]?.[1]).toBe(INTERRUPTED_CURSOR);
      expect(screen.getByRole('alert')).toHaveTextContent(message);
      expect(container.querySelector('form')).toBeNull();
      expect(container.innerHTML).not.toMatch(/گواهی \d|DOC_6|برچسب خصوصی|interrupted-cursor/);
      await press('دریافت دوباره پرونده');
      expect(field('statement')).toHaveValue('');
      mockReadMore.mockResolvedValueOnce(FIFTH_PAGE);
      await press(MORE);
      expect(mockReadMore.mock.calls[4]?.[1]).toBe(REFRESHED_WINDOW.data.nextCursor);
      expect(mockWrite).not.toHaveBeenCalled();
    },
  );

  it('discards the interrupted position and private draft when refresh changes authority', async () => {
    const container = await interruptSearch({ refreshedContext: 'other-organization' });
    await press(REFRESH);
    expect(field('statement')).toHaveValue('');
    expect(field('evidenceDocumentId_0')).toHaveValue('');
    expect(container.innerHTML).not.toMatch(/گواهی 6|DOC_6|برچسب خصوصی|ادامه از محل توقف/);
    mockReadMore.mockResolvedValueOnce(FIFTH_PAGE);
    await press(MORE);
    expect(mockReadMore.mock.calls[3]?.[1]).toBe(REFRESHED_WINDOW.data.nextCursor);
    expect(mockWrite).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    'allows an ordinary restart with the draft intact (correction %s)',
    async (correction) => {
      await interruptSearch({ correction });
      await press(REFRESH);
      if (correction) await press(REFRESH);
      expect(screen.getByRole('status')).not.toHaveTextContent('ادامه از محل توقف');
      expect(field('statement')).toHaveValue('توضیح اصلاح');
      mockReadMore.mockResolvedValueOnce(FIFTH_PAGE);
      await press(MORE);
      expect(mockReadMore.mock.calls[3]?.[1]).toBe(REFRESHED_WINDOW.data.nextCursor);
      expect(mockWrite).not.toHaveBeenCalled();
    },
  );

  it('drops names and cursors on every capability switch, including a return to the original one', async () => {
    render(<ReadPage result={FIRST_WINDOW} />);
    await act(async () => change('capability', 'GOODS_SUPPLY'));
    await press(REQUEST);
    change('statement', 'پیش‌نویس');
    mockReadMore.mockResolvedValueOnce({
      kind: 'OK',
      data: { ...FIFTH_PAGE.data, truncated: true, nextCursor: 'later-window' },
    });
    await press(MORE);
    expect(screen.getByRole('button', { name: choice(6) })).toBeEnabled();
    for (const capability of ['CONTRACTING', 'GOODS_SUPPLY']) {
      await act(async () => change('capability', capability));
      expect(screen.queryByRole('button', { name: MORE })).toBeNull();
      expect(screen.queryByRole('list')).toBeNull();
      expect(field('statement')).toHaveValue('پیش‌نویس');
    }
    await press(REQUEST);
    expect(mockRouter.refresh).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: choice(1) })).toBeEnabled();
    await act(async () => change('capability', 'CONTRACTING'));
    await press(REQUEST);
    expect(mockRouter.replace).toHaveBeenLastCalledWith(PICKER.links[1]!.href, { scroll: false });
    mockReadMore.mockResolvedValueOnce(FIFTH_PAGE);
    await press(MORE);
    expect(mockReadMore.mock.calls[1]?.[1]).toBe(FIRST_WINDOW.data.nextCursor);
    expect(mockReadMore.mock.calls[1]?.[3]).toBe('CONTRACTING');
    expect(field('statement')).toHaveValue('پیش‌نویس');
    expect(mockWrite).not.toHaveBeenCalled();
  });

  it('starts fresh when a refused cursor is replaced for the same supplier', async () => {
    mockReadMore.mockResolvedValueOnce({ kind: 'INVALID_QUERY' });
    const picker = { ...PICKER, result: FIRST_WINDOW };
    const { rerender } = render(<SubmitQualificationForm {...BOUND} picker={picker} />);
    await press(choice(2));
    await press(MORE);
    await press('دریافت دوباره پرونده');
    const result = { ...FIRST_WINDOW, data: { ...FIRST_WINDOW.data, nextCursor: 'fresh-window' } };
    rerender(<SubmitQualificationForm {...BOUND} picker={{ ...picker, result }} />);
    expect(field('evidenceDocumentId_0')).toHaveValue('');
    mockReadMore.mockResolvedValueOnce(FIFTH_PAGE);
    await press(MORE);
    expect(mockReadMore.mock.calls[1]?.[1]).toBe('fresh-window');
    await press(choice(6));
    expect(field('evidenceDocumentId_0')).toHaveValue('DOC_6');
    expect(mockWrite).not.toHaveBeenCalled();
  });

  it.each([
    [{ kind: 'INVALID_QUERY' }, 'دیگر معتبر نیست'],
    [FIRST_WINDOW, 'دیگر معتبر نیست'],
    [{ kind: 'FORBIDDEN' }, 'دیگر مجاز نیست'],
    [{ kind: 'SUSPENDED' }, 'تعلیق شده است'],
  ] as const)(
    'closes the draft without submitting on continuation refusal %j',
    async (reply, message) => {
      mockReadMore.mockResolvedValueOnce(reply);
      const { container } = render(<ReadPage result={FIRST_WINDOW} corrections={CORRECTIONS} />);
      await act(async () => change('capability', 'GOODS_SUPPLY'));
      await press(REQUEST);
      await press(choice(2));
      change('statement', 'پیش‌نویس خصوصی');
      await press(MORE);
      expect(screen.getByRole('alert')).toHaveTextContent(message);
      expect(container.innerHTML).not.toMatch(/گواهی 2|DOC_2|پیش‌نویس خصوصی|opaque-fourth-page/);
      expect(container.querySelector('form')).toBeNull();
      await press('دریافت دوباره پرونده');
      expect(mockRouter.refresh).toHaveBeenCalledTimes(1);
      expect(mockWrite).not.toHaveBeenCalled();
    },
  );

  it('blocks editing during continuation and discards a late page after the scope changes', async () => {
    let finish!: (value: SupplierCredentialOptionsResult) => void;
    mockReadMore.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const picker = { ...PICKER, result: FIRST_WINDOW };
    const { rerender } = render(<SubmitQualificationForm {...BOUND} picker={picker} />);
    await press(choice(2));
    await press(MORE);
    expect(screen.getByRole('status')).toHaveTextContent('در حال دریافت');
    expect(screen.getByRole('button', { name: REVIEW })).toBeDisabled();
    expect(screen.getByRole('button', { name: MORE })).toBeDisabled();
    expect(field('evidenceDocumentId_0')).toBeDisabled();
    expect(screen.queryAllByText('گواهی 2.pdf')).toHaveLength(0);
    rerender(<SubmitQualificationForm {...BOUND} csrfToken="rotated" picker={PICKER} />);
    await act(async () => finish(FIFTH_PAGE));
    expect(field('evidenceDocumentId_0')).toHaveValue('');
    expect(screen.queryByText('گواهی 6.pdf')).toBeNull();
    expect(mockWrite).not.toHaveBeenCalled();
  });

  it('keeps sparse manual rows on read, pages by name and date, and sends only reviewed references after confirmation', async () => {
    const { container } = render(<ReadPage result={OPTIONS} />);
    await act(async () => change('capability', 'GOODS_SUPPLY'));
    change('statement', '  توضیح  ');
    change('evidenceLabel_0', ' برچسب دستی ');
    await press('افزودن سند');
    change('evidenceDocumentId_3', ' DOC_3 ');
    expect(mockRouter.replace).not.toHaveBeenCalled();
    expect(screen.queryByText('گواهی 1.pdf')).toBeNull();

    await press(REQUEST);
    expect(mockRouter.replace.mock.calls).toEqual([[PICKER.links[0]!.href, { scroll: false }]]);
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
      await press(REFRESH);
      expect(mockRouter.refresh).toHaveBeenCalledTimes(1);
      await act(async () => change('capability', 'GOODS_SUPPLY'));
      change('evidenceDocumentId_0', 'DOC_Manual');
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
