import { fireEvent, render, screen } from '@testing-library/react';

import { RfqFinalizeForm } from './RfqFinalizeForm';
import { checkFinalization, submitFinalization } from './evaluation-actions';

jest.mock('./evaluation-actions', () => ({
  submitFinalization: jest.fn(),
  checkFinalization: jest.fn(),
}));

it('replaces uncertain finalization with read-only checks of the original target', async () => {
  const write = jest.mocked(submitFinalization);
  const check = jest.mocked(checkFinalization);
  write.mockResolvedValueOnce({ kind: 'UNCONFIRMED', correlationId: 'COR-1', baseline: 'signed' });
  const original = { kind: 'UNCONFIRMED', correlationId: 'COR-1' } as const;
  check
    .mockResolvedValueOnce({ ...original, status: 'PENDING' })
    .mockResolvedValueOnce({ ...original, status: 'UNAVAILABLE' });
  const view = render(<RfqFinalizeForm csrfToken="csrf" baseline="signed" />);
  fireEvent.click(screen.getByRole('checkbox'));
  fireEvent.click(screen.getByRole('button'));
  const button = await screen.findByRole('button', { name: /بررسی وضعیت ارزیابی/ });
  expect(screen.queryByRole('checkbox')).toBeNull();
  expect(button.closest('form')).toHaveAttribute('dir', 'rtl');
  view.rerender(<RfqFinalizeForm csrfToken="csrf" baseline="replacement" />);
  fireEvent.click(button);
  await screen.findByText(/هنوز نهایی نشده/);
  fireEvent.click(button);
  await screen.findByText(/بررسی وضعیت ممکن نشد/);
  expect(screen.queryByText(/هنوز نهایی نشده/)).toBeNull();
  expect(screen.getByText(/COR-1/)).toBeVisible();
  expect(write).toHaveBeenCalledTimes(1);
  expect(check).toHaveBeenCalledTimes(2);
  for (const [previous, data] of check.mock.calls) {
    expect(previous).toMatchObject(original);
    expect([...data.entries()]).toEqual([
      ['csrf', 'csrf'],
      ['baseline', 'signed'],
    ]);
  }
});
