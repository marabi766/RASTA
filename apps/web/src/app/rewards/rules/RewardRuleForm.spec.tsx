/** @jest-environment jsdom */
import { fireEvent, render, screen } from '@testing-library/react';
import { submitRewardRule } from './actions';
import { RewardRuleForm } from './RewardRuleForm';

jest.mock('./actions', () => ({ submitRewardRule: jest.fn() }));

it('keeps the original controls and signed request together until a retry confirms creation', async () => {
  const submit = jest.mocked(submitRewardRule);
  submit
    .mockRejectedValueOnce(new Error('lost response'))
    .mockResolvedValueOnce({ kind: 'REJECTED' })
    .mockResolvedValueOnce({ kind: 'CREATED' });
  render(<RewardRuleForm csrf="csrf" submission={{ id: 'id', replay: 'stamp' }} />);
  const points = screen.getByLabelText('امتیاز هر سفارش');
  fireEvent.change(points, { target: { value: '۳۷' } });
  fireEvent.change(screen.getByLabelText(/آغاز اعتبار/), { target: { value: '۱۴۰۵/۰۱/۱۵ ۱۳:۳۰' } });
  fireEvent.click(screen.getByRole('button', { name: 'ثبت قاعدهٔ غیرفعال' }));
  const retry = () => screen.findByRole('button', { name: 'ارسال دوبارهٔ همین درخواست' });
  await retry();
  expect(points.matches(':disabled')).toBe(true);
  expect(screen.queryByRole('status')).toBeNull();
  fireEvent.click(await retry());
  fireEvent.click(await retry());
  expect((await screen.findByRole('status')).textContent).toContain('تأیید شد');
  expect(submit).toHaveBeenCalledTimes(3);
  for (const [form] of submit.mock.calls) {
    expect(Object.fromEntries(form)).toEqual({
      csrf: 'csrf',
      submission: 'id',
      replay: 'stamp',
      points: '۳۷',
      periodType: '',
      periodCap: '',
      validFrom: '2026-04-04T13:30',
      validTo: '',
    });
  }
});
