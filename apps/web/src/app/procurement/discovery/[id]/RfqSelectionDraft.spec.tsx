import { fireEvent, render, screen } from '@testing-library/react';

import { RfqSelectionDraft } from './RfqSelectionDraft';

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
