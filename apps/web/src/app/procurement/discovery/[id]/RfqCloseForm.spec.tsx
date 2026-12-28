import { fireEvent, render, screen } from '@testing-library/react';

import { BASELINE_FIELD, CSRF_FIELD } from '@/lib/form-fields';
import { SESSION_REFUSAL_MESSAGES } from '@/lib/session-refusal';

import { checkRfqClose, submitRfqClose } from './close-actions';
import { RfqCloseForm } from './RfqCloseForm';

jest.mock('./close-actions', () => ({ submitRfqClose: jest.fn(), checkRfqClose: jest.fn() }));

const returnLabel = 'بازگشت به تأیید بستن استعلام';
const closeButton = (): HTMLElement => screen.getByRole('button', { name: 'بستن استعلام' });
const checkButton = (): HTMLElement => screen.getByRole('button', { name: 'بررسی وضعیت استعلام' });

it('loads the confirmed document once and retains a link without a second close control', async () => {
  const previous = window.location.href;
  try {
    const detailHref = '#closed-document';
    const submit = jest
      .mocked(submitRfqClose)
      .mockResolvedValueOnce({ kind: 'CLOSED', detailHref });
    render(<RfqCloseForm csrfToken="csrf" baseline="sample-baseline" />);
    fireEvent.click(closeButton());
    expect(await screen.findByRole('link', { name: 'مشاهدهٔ استعلام' })).toHaveAttribute(
      'href',
      detailHref,
    );
    expect(window.location.hash).toBe(detailHref);
    expect(screen.queryByRole('button')).toBeNull();
    expect(submit).toHaveBeenCalledTimes(1);
    expect(submit.mock.calls[0]?.[2]).toBe('document');
    expect(checkRfqClose).not.toHaveBeenCalled();
  } finally {
    window.history.replaceState(null, '', previous);
  }
});

it('requires a new confirmation after a lost reply and consumes the published read only once', async () => {
  const submit = jest
    .mocked(submitRfqClose)
    .mockRejectedValueOnce(new Error('sealed-marker'))
    .mockResolvedValueOnce({ kind: 'UNCONFIRMED', correlationId: 'COR-RETRY' });
  const check = jest.mocked(checkRfqClose).mockResolvedValueOnce({ kind: 'PUBLISHED' });
  render(<RfqCloseForm csrfToken="csrf" baseline="sample-baseline" />);

  fireEvent.click(closeButton());
  await screen.findByText(/کد پیگیری: -/);
  expect(screen.queryByText(/sealed-marker/)).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: returnLabel })).not.toBeInTheDocument();
  expect(check).not.toHaveBeenCalled();
  fireEvent.click(checkButton());
  const back = await screen.findByRole('button', { name: returnLabel });
  expect(back).toHaveAttribute('type', 'button');
  expect(closeButton()).toBeDisabled();
  expect(submit).toHaveBeenCalledTimes(1);
  fireEvent.click(back);

  expect(screen.getByText(/برای تأیید و ارسال دوبارهٔ همان درخواست/)).toBeInTheDocument();
  expect(screen.queryByText(/کد پیگیری قبلی/)).not.toBeInTheDocument();
  expect(closeButton()).toBeEnabled();
  expect(screen.queryByRole('button', { name: returnLabel })).not.toBeInTheDocument();
  expect(submit).toHaveBeenCalledTimes(1);
  expect(check).toHaveBeenCalledTimes(1);
  fireEvent.click(closeButton());
  await screen.findByText(/کد پیگیری: COR-RETRY/);
  expect(closeButton()).toBeDisabled();
  expect(checkButton()).toBeEnabled();
  expect(screen.queryByRole('button', { name: returnLabel })).not.toBeInTheDocument();
  expect(screen.queryByRole('link')).not.toBeInTheDocument();
  expect(submit).toHaveBeenCalledTimes(2);
  expect(check).toHaveBeenCalledTimes(1);
  expect(submit.mock.calls.map(([previous]) => previous)).toEqual([null, null]);
  for (const form of [
    ...submit.mock.calls.map(([, data]) => data),
    ...check.mock.calls.map(([data]) => data),
  ]) {
    expect([...form.entries()]).toEqual([
      [CSRF_FIELD, 'csrf'],
      [BASELINE_FIELD, 'sample-baseline'],
    ]);
  }
});

it.each([
  { kind: 'RELOAD', message: 'بستن این استعلام در دسترس نیست. صفحه را تازه کنید.' },
  { kind: 'REFUSED', reason: 'NO_SESSION' },
] as const)('locks confirmation when access is lost on the retry ($kind)', async (result) => {
  jest
    .mocked(submitRfqClose)
    .mockResolvedValueOnce({ kind: 'UNCONFIRMED', correlationId: 'COR-ORIGINAL' })
    .mockResolvedValueOnce(result);
  jest.mocked(checkRfqClose).mockResolvedValueOnce({ kind: 'PUBLISHED' });
  render(<RfqCloseForm csrfToken="csrf" baseline="sample-baseline" />);
  fireEvent.click(closeButton());
  await screen.findByText(/کد پیگیری: COR-ORIGINAL/);
  fireEvent.click(checkButton());
  fireEvent.click(await screen.findByRole('button', { name: returnLabel }));
  expect(screen.getByRole('status')).toHaveTextContent('کد پیگیری قبلی: COR-ORIGINAL');
  expect(submitRfqClose).toHaveBeenCalledTimes(1);
  fireEvent.click(closeButton());
  await screen.findByText(
    result.kind === 'RELOAD' ? result.message : SESSION_REFUSAL_MESSAGES[result.reason],
  );
  expect(closeButton()).toBeDisabled();
  expect(screen.queryByRole('button', { name: returnLabel })).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'بررسی وضعیت استعلام' })).not.toBeInTheDocument();
  expect(screen.queryByRole('link')).not.toBeInTheDocument();
  expect(submitRfqClose).toHaveBeenCalledTimes(2);
  expect(checkRfqClose).toHaveBeenCalledTimes(1);
});

it.each([
  ['UNAVAILABLE', /وضعیت استعلام خوانده نشد/],
  ['CHANGED', /وضعیت استعلام تغییر کرده است/],
] as const)(
  'withdraws a published result during a later check that returns %s',
  async (kind, message) => {
    jest
      .mocked(submitRfqClose)
      .mockResolvedValueOnce({ kind: 'UNCONFIRMED', correlationId: 'COR-1' });
    jest
      .mocked(checkRfqClose)
      .mockResolvedValueOnce({ kind: 'PUBLISHED' })
      .mockResolvedValueOnce({ kind });
    render(<RfqCloseForm csrfToken="csrf" baseline="sample-baseline" />);
    fireEvent.click(closeButton());
    await screen.findByText(/کد پیگیری: COR-1/);
    fireEvent.click(checkButton());
    await screen.findByRole('button', { name: returnLabel });
    fireEvent.click(checkButton());
    expect(screen.queryByRole('button', { name: returnLabel })).not.toBeInTheDocument();
    await screen.findByText(message);
    expect(screen.queryByRole('button', { name: returnLabel })).not.toBeInTheDocument();
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
    expect(closeButton()).toBeDisabled();
    expect(checkRfqClose).toHaveBeenCalledTimes(2);
    expect(submitRfqClose).toHaveBeenCalledTimes(1);
  },
);

it('keeps the original close locked through failed and published reads until a manual handoff', async () => {
  const openingHref = '/procurement/discovery/RFQ-1?side=BUYER&opening=1&ctx=test#rfq-review';
  jest
    .mocked(checkRfqClose)
    .mockRejectedValueOnce(new Error('sealed-marker'))
    .mockResolvedValueOnce({ kind: 'PUBLISHED' })
    .mockResolvedValueOnce({ kind: 'CLOSED', openingHref });
  jest.mocked(submitRfqClose).mockResolvedValueOnce({
    kind: 'UNCONFIRMED',
    correlationId: 'COR-ORIGINAL',
  });
  render(<RfqCloseForm csrfToken="csrf" baseline="sample-baseline" />);
  const close = closeButton();
  fireEvent.click(close);
  await screen.findByText(/کد پیگیری: COR-ORIGINAL/);
  expect(close).toBeDisabled();
  fireEvent.click(close);
  expect(checkRfqClose).not.toHaveBeenCalled();
  const check = checkButton();
  fireEvent.click(check);
  await screen.findByText(/وضعیت استعلام خوانده نشد/);
  expect(screen.queryByRole('button', { name: returnLabel })).not.toBeInTheDocument();
  expect(screen.queryByText(/sealed-marker/)).not.toBeInTheDocument();
  fireEvent.click(check);
  await screen.findByText(/استعلام هنوز باز است/);
  expect(screen.queryByRole('link')).not.toBeInTheDocument();
  expect(close).toBeDisabled();
  fireEvent.click(check);
  expect(await screen.findByRole('link', { name: 'مشاهده مراحل بازگشایی' })).toHaveAttribute(
    'href',
    openingHref,
  );
  expect(screen.getByText(/کد پیگیری: COR-ORIGINAL/)).toBeInTheDocument();
  expect(closeButton()).toBeDisabled();
  expect(screen.queryByRole('button', { name: returnLabel })).not.toBeInTheDocument();
  expect(checkRfqClose).toHaveBeenCalledTimes(3);
  expect(submitRfqClose).toHaveBeenCalledTimes(1);
});
