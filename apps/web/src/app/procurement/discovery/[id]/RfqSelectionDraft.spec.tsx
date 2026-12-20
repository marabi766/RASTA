import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { formatMoney } from '@/lib/format';
import { TopBar } from '@/ui';

import { RfqSelectionDraft } from './RfqSelectionDraft';
import { submitRfqApprovalPreview } from './selection-actions';

jest.mock('./selection-actions', () => ({ submitRfqApprovalPreview: jest.fn() }));

const draft = { context: 'tenant-A', quotationTag: 'ranked-A', version: 4, required: true };
const reason = 'تحویل زودتر قطعات';

function editor(): HTMLElement {
  return screen.getByRole('textbox', { name: /پیش‌نویس دلیل انتخاب/ });
}

function preview(value: string): void {
  fireEvent.change(editor(), { target: { value } });
  fireEvent.click(screen.getByRole('button', { name: 'پیش‌نمایش دلیل' }));
}

it('allows a sole first without a reason and keeps the preview local and editable', () => {
  render(<RfqSelectionDraft {...draft} required={false} />);
  expect(editor().closest('form')).toBeNull();
  expect(editor()).not.toHaveAttribute('name');
  for (const button of screen.getAllByRole('button'))
    expect(button).toHaveAttribute('type', 'button');
  preview('');
  expect(screen.getByRole('status')).toHaveTextContent('بدون دلیل انتخاب');
  expect(screen.queryByRole('alert')).toBeNull();
  preview('  ' + reason + '  ');
  expect(screen.getByRole('status').textContent).toBe(reason);
  fireEvent.change(editor(), { target: { value: 'متن جدید' } });
  expect(screen.getByRole('status')).toBeEmptyDOMElement();
  fireEvent.click(screen.getByRole('button', { name: 'پاک کردن پیش‌نویس' }));
  expect(editor()).toHaveValue('');
});

it.each(['', '  \n ', '\u200c\u200d\u064e\u0001'])(
  'rejects a missing or invisible required reason (case %#) before preview',
  (value) => {
    render(<RfqSelectionDraft {...draft} />);
    preview(value);
    expect(screen.getByRole('alert')).toHaveTextContent('دلیل انتخاب را بنویسید');
    expect(editor()).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByRole('status')).toBeEmptyDOMElement();
    preview(reason);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByRole('status')).toHaveTextContent(reason);
  },
);

it('counts canonical Unicode points and rejects direction controls even for optional text', () => {
  render(<RfqSelectionDraft {...draft} required={false} />);
  const prefix = '🚚'.repeat(1999);
  preview(prefix + 'ا\u0653');
  expect(screen.getByRole('status').textContent).toBe(prefix + 'آ');
  for (const value of [prefix + 'آب', reason + '\u202e']) {
    preview(value);
    expect(screen.getByRole('alert')).toBeInTheDocument();
    expect(screen.getByRole('status')).toBeEmptyDOMElement();
  }
});

it.each([{ context: 'tenant-B' }, { quotationTag: 'ranked-B' }, { version: 5 }])(
  'discards the text and preview when the frozen context changes by %j',
  (change) => {
    const { rerender } = render(<RfqSelectionDraft {...draft} />);
    preview(reason);
    expect(screen.getByRole('status')).toHaveTextContent(reason);
    rerender(<RfqSelectionDraft {...draft} {...change} />);
    expect(editor()).toHaveValue('');
    expect(screen.getByRole('status')).toBeEmptyDOMElement();
    rerender(<RfqSelectionDraft {...draft} />);
    expect(editor()).toHaveValue('');
  },
);

describe('buyer approval preview', () => {
  const request = jest.mocked(submitRfqApprovalPreview);
  const data = {
    rfqId: 'RFQ-1',
    rfqVersion: 4,
    quotationId: 'QOT-1',
    revision: 2,
    supplierOrganizationId: 'ORG-B',
    quantity: 3,
    unitPriceMinor: '9007199254740993',
    amountMinor: '27021597764222979',
    steps: [
      {
        stepOrder: 2,
        authorityOrganizationId: 'ORG-D',
        role: 'ORGANIZATION_ADMIN',
        label: 'تأیید مدیر',
      },
      {
        stepOrder: 4,
        authorityOrganizationId: 'ORG-E',
        role: 'PROCUREMENT_USER',
        label: 'بازبینی خرید',
      },
    ],
  };
  const reply = { kind: 'PREVIEW' as const, data };

  function check(): void {
    fireEvent.click(screen.getByRole('button', { name: 'پیش‌نمایش مراحل تأیید' }));
  }

  beforeEach(() => {
    window.history.replaceState(null, '', '/procurement/discovery/RFQ-1');
  });
  afterEach(() => {
    window.history.replaceState(null, '', '/');
    request.mockReset();
  });

  it('only sends reviewed fields on demand and shows exact frozen terms in policy order', async () => {
    request.mockResolvedValueOnce(reply);
    render(<TopBar logoutCsrfToken="synthetic-csrf" />);
    render(<RfqSelectionDraft {...draft} />);
    preview('  ' + reason + '  ');
    expect(request).not.toHaveBeenCalled();
    check();
    const panel = await screen.findByRole('region', { name: 'پیش‌نمایش تأیید خرید' });
    expect(request).toHaveBeenCalledTimes(1);
    expect(Object.fromEntries(request.mock.calls[0]?.[0] ?? [])).toEqual({
      csrf: 'synthetic-csrf',
      rfqId: data.rfqId,
      context: draft.context,
      version: '4',
      quotationTag: draft.quotationTag,
      justification: reason,
    });
    expect(panel.closest('form')).toBeNull();
    for (const field of [
      data.rfqId,
      data.quotationId,
      data.supplierOrganizationId,
      formatMoney(data.unitPriceMinor),
      formatMoney(data.amountMinor),
    ]) {
      expect(panel.textContent).toContain(field);
    }
    expect(panel).toHaveTextContent('نسخه استعلام۴');
    expect(panel).toHaveTextContent('نسخه پیشنهاد۲');
    expect(panel).toHaveTextContent('مقدار۳');
    const steps = within(panel).getAllByRole('listitem');
    expect(steps).toHaveLength(2);
    expect(steps[0]).toHaveTextContent(/مرحله ۲.*تأیید مدیر.*ORG-D/);
    expect(steps[1]).toHaveTextContent(/مرحله ۴.*بازبینی خرید.*ORG-E/);
    fireEvent.change(editor(), { target: { value: 'تغییر' } });
    expect(panel).not.toBeInTheDocument();
  });

  it.each([{ context: 'tenant-B' }, { quotationTag: 'ranked-B' }, { version: 5 }])(
    'ignores a late reply after changing %j',
    async (change) => {
      let finish!: (value: typeof reply) => void;
      request.mockReturnValueOnce(
        new Promise<typeof reply>((resolve) => {
          finish = resolve;
        }),
      );
      render(<TopBar logoutCsrfToken="synthetic-csrf" />);
      const view = render(<RfqSelectionDraft {...draft} />);
      preview(reason);
      check();
      expect(screen.getByRole('button', { name: /در حال بررسی شرایط/ })).toBeDisabled();
      view.rerender(<RfqSelectionDraft {...draft} {...change} />);
      preview(reason);
      await act(async () => finish(reply));
      expect(screen.queryByText(data.quotationId)).toBeNull();
      expect(request).toHaveBeenCalledTimes(1);
    },
  );

  it('drops previous money on denial and sanitizes transport errors', async () => {
    request
      .mockResolvedValueOnce(reply)
      .mockResolvedValueOnce({ kind: 'UNAVAILABLE' })
      .mockRejectedValueOnce(new Error('private'));
    render(<TopBar logoutCsrfToken="synthetic-csrf" />);
    render(<RfqSelectionDraft {...draft} required={false} />);
    preview('');
    check();
    await screen.findByText(data.quotationId);
    for (const attempt of [2, 3]) {
      check();
      expect(await screen.findByRole('alert')).toHaveTextContent('در دسترس نیست');
      expect(request).toHaveBeenCalledTimes(attempt);
      expect(document.body.textContent).not.toContain(formatMoney(data.amountMinor));
      expect(document.body.textContent).not.toContain('private');
    }
  });

  it('refuses missing or ambiguous page CSRF before contacting the server', () => {
    render(<RfqSelectionDraft {...draft} />);
    preview(reason);
    check();
    expect(screen.getByRole('alert')).toHaveTextContent('در دسترس نیست');
    render(
      <>
        <TopBar logoutCsrfToken="one" />
        <TopBar logoutCsrfToken="two" />
      </>,
    );
    check();
    expect(request).not.toHaveBeenCalled();
  });
});
