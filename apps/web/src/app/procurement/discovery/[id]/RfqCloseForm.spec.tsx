import { fireEvent, render, screen } from '@testing-library/react';

import { checkRfqClose, submitRfqClose } from './close-actions';
import { RfqCloseForm } from './RfqCloseForm';

jest.mock('./close-actions', () => ({ submitRfqClose: jest.fn(), checkRfqClose: jest.fn() }));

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
  const close = screen.getByRole('button', { name: 'بستن استعلام' });
  fireEvent.click(close);
  await screen.findByText(/کد پیگیری: COR-ORIGINAL/);
  expect(close).toBeDisabled();
  fireEvent.click(close);
  expect(checkRfqClose).not.toHaveBeenCalled();
  const check = screen.getByRole('button', { name: 'بررسی وضعیت استعلام' });
  fireEvent.click(check);
  await screen.findByText(/وضعیت استعلام خوانده نشد/);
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
  expect(screen.getByRole('button', { name: 'بستن استعلام' })).toBeDisabled();
  expect(checkRfqClose).toHaveBeenCalledTimes(3);
  expect(submitRfqClose).toHaveBeenCalledTimes(1);
});
