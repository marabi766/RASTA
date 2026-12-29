import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { formatMoney } from '@/lib/format';
import { TopBar } from '@/ui';

import { RfqSelectionDraft } from './RfqSelectionDraft';
import {
  submitRfqApprovalReceiptLookup,
  submitRfqApprovalPreview,
  submitRfqApprovalRequest,
} from './selection-actions';

jest.mock('./selection-actions', () => ({
  submitRfqApprovalReceiptLookup: jest.fn(),
  submitRfqApprovalPreview: jest.fn(),
  submitRfqApprovalRequest: jest.fn(),
}));

const draft = {
  context: 'tenant-A',
  quotationTag: 'ranked-A',
  version: 4,
  required: true,
  approvalHref: null,
  recoveryHref: null,
};
const unavailable = 'پیگیری مراحل تأیید این استعلام در دسترس نیست.';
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
  const submit = jest.mocked(submitRfqApprovalRequest);
  const recover = jest.mocked(submitRfqApprovalReceiptLookup);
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
    submit.mockReset();
    recover.mockReset();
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
    expect(screen.getByRole('button', { name: 'ارسال درخواست تأیید خرید' })).toBeDisabled();
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
    expect(submit).not.toHaveBeenCalled();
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

  async function reviewTerms(): Promise<HTMLElement> {
    request.mockResolvedValueOnce({ ...reply, confirmation: 'signed-review' });
    render(<TopBar logoutCsrfToken="synthetic-csrf" />);
    render(<RfqSelectionDraft {...draft} />);
    preview(reason);
    check();
    const box = await screen.findByRole('checkbox', { name: /شرایط ثابت پیشنهاد/ });
    const send = screen.getByRole('button', { name: 'ارسال درخواست تأیید خرید' });
    expect(send).toBeDisabled();
    fireEvent.click(box);
    expect(send).toBeEnabled();
    expect(submit).not.toHaveBeenCalled();
    return send;
  }

  it('requires fresh confirmation on every preview and drops it on edits', async () => {
    await reviewTerms();
    request.mockResolvedValueOnce({ ...reply, confirmation: 'new-review' });
    check();
    expect(await screen.findByRole('checkbox')).not.toBeChecked();
    fireEvent.change(editor(), { target: { value: 'تغییر' } });
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
    expect(submit).not.toHaveBeenCalled();
  });

  it('removes a stale draft and confirmation when another selection appears on recheck', async () => {
    await reviewTerms();
    request.mockResolvedValueOnce({ kind: 'SELECTION_EXISTS' });
    check();
    expect(await screen.findByRole('alert')).toHaveTextContent('قبلاً انتخابی ثبت شده');
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(screen.queryByRole('button', { name: /ارسال درخواست/ })).toBeNull();
    expect(screen.queryByRole('link', { name: /وضعیت ثبت‌شده/ })).toBeNull();
    expect(screen.queryByText(reason)).toBeNull();
    expect(screen.queryByText(formatMoney(data.amountMinor))).toBeNull();
    expect(submit).not.toHaveBeenCalled();
    expect(recover).not.toHaveBeenCalled();
  });

  it('clears the reviewed selection if another request is found at submission', async () => {
    const send = await reviewTerms();
    submit.mockResolvedValueOnce({ kind: 'SELECTION_EXISTS' });
    fireEvent.click(send);
    expect(await screen.findByRole('alert')).toHaveTextContent('قبلاً انتخابی ثبت شده');
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(screen.queryByRole('button', { name: /ارسال درخواست/ })).toBeNull();
    expect(screen.queryByText(formatMoney(data.amountMinor))).toBeNull();
    expect(submit).toHaveBeenCalledTimes(1);
    expect(recover).not.toHaveBeenCalled();
  });

  it('discards the confirmation if the current RFQ changes before sending', async () => {
    const send = await reviewTerms();
    window.history.replaceState(null, '', '/procurement/discovery/RFQ-2');
    fireEvent.click(send);
    expect(submit).not.toHaveBeenCalled();
    expect(screen.getByText(/امکان ارسال درخواست نیست/)).toBeInTheDocument();
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
  });

  it('locks the reviewed draft during one submission and shows only a pending receipt', async () => {
    const send = await reviewTerms();
    const approvalId = 'POA_01J00000000000000000000000';
    let finish!: () => void;
    submit.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = () => resolve({ kind: 'PENDING', approvalId });
      }),
    );
    fireEvent.click(send);
    fireEvent.click(send);
    expect(submit).toHaveBeenCalledTimes(1);
    expect(Object.fromEntries(submit.mock.calls[0]?.[0] ?? [])).toEqual({
      ...Object.fromEntries(request.mock.calls[0]?.[0] ?? []),
      confirmation: 'signed-review',
      confirmed: 'yes',
    });
    expect(editor()).toBeDisabled();
    expect(screen.getByRole('button', { name: 'پاک کردن پیش‌نویس' })).toBeDisabled();
    await act(async () => finish());
    expect(screen.getByText(approvalId)).toBeInTheDocument();
    expect(screen.getByText(/در انتظار تأیید است.*سفارش خریدی صادر نشده است/)).toBeInTheDocument();
    expect(screen.getByText(unavailable)).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /پیگیری مراحل تأیید/ })).toBeNull();
    expect(
      screen.queryByRole('button', { name: 'ارسال درخواست تأیید خرید' }),
    ).not.toBeInTheDocument();
  });

  it('drops a late submission receipt and requires a fresh review after switching buyers', async () => {
    const selection = {
      ...draft,
      approvalHref: '/procurement/discovery/RFQ-1?side=BUYER&approvals=1#rfq-approvals',
    };
    const approvalId = 'POA_01J00000000000000000000000';
    let finish!: () => void;
    submit.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = () => resolve({ kind: 'PENDING', approvalId });
      }),
    );
    request.mockResolvedValueOnce({ ...reply, confirmation: 'signed-review' });
    render(<TopBar logoutCsrfToken="synthetic-csrf" />);
    const { rerender } = render(<RfqSelectionDraft {...selection} />);
    preview(reason);
    check();
    fireEvent.click(await screen.findByRole('checkbox', { name: /شرایط ثابت پیشنهاد/ }));
    fireEvent.click(screen.getByRole('button', { name: 'ارسال درخواست تأیید خرید' }));
    expect(submit).toHaveBeenCalledTimes(1);
    expect(submit.mock.calls[0]?.[0].get('context')).toBe(draft.context);
    expect(editor()).toBeDisabled();

    const nextBuyer = { ...selection, context: 'tenant-B' };
    rerender(<RfqSelectionDraft {...nextBuyer} />);
    expect(editor()).toBeEnabled();
    expect(editor()).toHaveValue('');
    await act(async () => finish());
    expect(editor()).toHaveValue('');
    expect(screen.getByRole('status')).toBeEmptyDOMElement();
    for (const previous of [
      approvalId,
      reason,
      data.quotationId,
      data.supplierOrganizationId,
      formatMoney(data.unitPriceMinor),
      formatMoney(data.amountMinor),
    ]) {
      expect(document.body.textContent).not.toContain(previous);
    }
    expect(screen.queryByText(/در انتظار تأیید|نتیجه ارسال مشخص نیست/)).toBeNull();
    expect(screen.queryByRole('link', { name: /پیگیری مراحل تأیید/ })).toBeNull();
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(screen.queryByRole('button', { name: /ارسال درخواست/ })).toBeNull();
    expect(request).toHaveBeenCalledTimes(1);
    expect(submit).toHaveBeenCalledTimes(1);
    expect(recover).not.toHaveBeenCalled();

    const newReason = 'زمان تحویل مناسب';
    preview(newReason);
    expect(screen.queryByRole('button', { name: /ارسال درخواست/ })).toBeNull();
    request.mockResolvedValueOnce({ ...reply, confirmation: 'new-review' });
    check();
    const box = await screen.findByRole('checkbox', { name: /شرایط ثابت پیشنهاد/ });
    const send = screen.getByRole('button', { name: 'ارسال درخواست تأیید خرید' });
    expect(box).not.toBeChecked();
    expect(send).toBeDisabled();
    expect(request).toHaveBeenCalledTimes(2);
    expect(request.mock.calls[1]?.[0].get('context')).toBe(nextBuyer.context);
    expect(request.mock.calls[1]?.[0].get('justification')).toBe(newReason);
    fireEvent.click(box);
    expect(send).toBeEnabled();
    expect(submit).toHaveBeenCalledTimes(1);
    expect(recover).not.toHaveBeenCalled();
  });

  it('checks only the frozen submission after a lost reply and reports registration alone', async () => {
    const send = await reviewTerms();
    submit.mockRejectedValueOnce(new Error('private'));
    fireEvent.click(send);
    expect(await screen.findByText(/نتیجه ارسال مشخص نیست/)).toBeInTheDocument();
    const bid = screen.getByLabelText('پیشنهاد بررسی‌شده برای این درخواست');
    expect(bid).toHaveTextContent(`شناسه پیشنهاد${data.quotationId}`);
    expect(bid).toHaveTextContent('نسخه پیشنهاد۲');
    expect(document.body.textContent).not.toContain(data.supplierOrganizationId);
    expect(document.body.textContent).not.toContain(formatMoney(data.amountMinor));
    expect(document.body.textContent).not.toContain(formatMoney(data.unitPriceMinor));
    expect(screen.queryByText(/private|در انتظار تأیید/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'پیش‌نمایش مراحل تأیید' })).not.toBeInTheDocument();
    expect(editor()).toBeDisabled();
    expect(submit).toHaveBeenCalledTimes(1);

    const button = screen.getByRole('button', { name: 'بررسی رسید درخواست' });
    expect(recover).not.toHaveBeenCalled();
    recover.mockResolvedValueOnce({ kind: 'UNKNOWN_OUTCOME' });
    fireEvent.click(button);
    expect(await screen.findByText(/نتیجه ارسال همچنان نامشخص است/)).toBeInTheDocument();
    expect(editor()).toBeDisabled();
    const approvalId = 'POA_01J00000000000000000000000';
    let finish!: () => void;
    recover.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = () => resolve({ kind: 'SUBMITTED', approvalId });
      }),
    );
    fireEvent.click(button);
    fireEvent.click(button);
    expect(button).toBeDisabled();
    expect(bid).toBeInTheDocument();
    await act(async () => finish());
    expect(bid).not.toBeInTheDocument();
    expect(screen.getByText(approvalId)).toBeInTheDocument();
    expect(screen.getByText(/به معنی تأیید خرید یا صدور سفارش نیست/)).toBeInTheDocument();
    expect(screen.getByText(unavailable)).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /پیگیری مراحل تأیید/ })).toBeNull();
    expect(screen.queryByText(/در انتظار تأیید|تأیید شد|صادر شد|نتیجه ارسال مشخص نیست/)).toBeNull();
    expect(document.body.textContent).not.toContain(formatMoney(data.amountMinor));
    expect(document.body.textContent).not.toContain(formatMoney(data.unitPriceMinor));
    expect(button).not.toBeInTheDocument();
    expect(editor()).toBeDisabled();
    expect(recover).toHaveBeenCalledTimes(2);
    for (const [form] of recover.mock.calls) expect(form).toBe(submit.mock.calls[0]?.[0]);
    expect(request).toHaveBeenCalledTimes(1);
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it('discards a late receipt if the RFQ changes during lookup', async () => {
    const send = await reviewTerms();
    submit.mockResolvedValueOnce({ kind: 'UNKNOWN_OUTCOME' });
    fireEvent.click(send);
    const button = await screen.findByRole('button', { name: 'بررسی رسید درخواست' });
    const approvalId = 'POA_01J00000000000000000000000';
    recover.mockResolvedValueOnce({ kind: 'SUBMITTED', approvalId });
    fireEvent.click(button);
    window.history.replaceState(null, '', '/procurement/discovery/RFQ-2');
    expect(await screen.findByText(/نتیجه ارسال همچنان نامشخص است/)).toBeInTheDocument();
    expect(screen.queryByText(approvalId)).toBeNull();
    expect(recover).toHaveBeenCalledTimes(1);
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it('stays locked on receipt refusal or failure and blocks lookup after navigation', async () => {
    const send = await reviewTerms();
    submit.mockResolvedValueOnce({ kind: 'UNKNOWN_OUTCOME' });
    fireEvent.click(send);
    const button = await screen.findByRole('button', { name: 'بررسی رسید درخواست' });
    expect(screen.getByText(data.quotationId)).toBeInTheDocument();
    expect(screen.getByLabelText('پیشنهاد بررسی‌شده برای این درخواست')).toHaveTextContent(
      'نسخه پیشنهاد۲',
    );
    recover
      .mockRejectedValueOnce(new Error('private'))
      .mockResolvedValueOnce({ kind: 'REFUSED', reason: 'NO_SESSION' });
    for (let i = 0; i < 2; i++) {
      await act(async () => fireEvent.click(button));
      expect(screen.getByText(/نتیجه ارسال همچنان نامشخص است/)).toBeInTheDocument();
      expect(screen.queryByText(/private/)).toBeNull();
      expect(editor()).toBeDisabled();
    }
    window.history.replaceState(null, '', '/procurement/discovery/RFQ-2');
    fireEvent.click(button);
    expect(recover).toHaveBeenCalledTimes(2);
    expect(submit).toHaveBeenCalledTimes(1);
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
