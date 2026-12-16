import { fireEvent, render, screen } from '@testing-library/react';

import { submitRfqClose } from './close-actions';
import { RfqCloseForm } from './RfqCloseForm';

jest.mock('./close-actions', () => ({ submitRfqClose: jest.fn() }));

it('shows the tracking ID and keeps close disabled while the outcome is uncertain', async () => {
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
  expect(submitRfqClose).toHaveBeenCalledTimes(1);
});
