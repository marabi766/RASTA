import { fireEvent, render, screen } from '@testing-library/react';

import { RfqEvaluationForm } from './RfqEvaluationForm';
import { checkEvaluation, submitEvaluation } from './evaluation-actions';

jest.mock('./evaluation-actions', () => ({
  submitEvaluation: jest.fn(),
  checkEvaluation: jest.fn(),
}));

const submit = jest.mocked(submitEvaluation);
const check = jest.mocked(checkEvaluation);
beforeEach(() => {
  submit.mockReset();
  check.mockReset();
});
const fields = {
  csrfToken: 'csrf',
  baseline: 'signed-quotation',
  revisions: [2, 0],
  criteria: [
    {
      code: 'QUALITY',
      label: 'کیفیت',
      weightBp: 5000,
      scoringMethod: 'MANUAL_SCORE' as const,
      maxScore: 10,
    },
    {
      code: 'PASS',
      label: 'انطباق',
      weightBp: 5000,
      scoringMethod: 'PASS_FAIL' as const,
      maxScore: 1,
    },
  ],
};
function change(label: RegExp, value: string): void {
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
}

it('requires a decision and clears the reason between disqualification and recusal', () => {
  render(<RfqEvaluationForm {...fields} />);
  const button = screen.getByRole('button');
  expect(button).toBeDisabled();
  change(/تصمیم ارزیاب/, 'DISQUALIFIED');
  expect(button).toBeDisabled();
  change(/دلیل تصمیم/, 'OTHER');
  expect(button).toBeEnabled();
  change(/تصمیم ارزیاب/, 'RECUSED');
  expect(button).toBeDisabled();
  expect(screen.queryByText('نداشتن صلاحیت')).toBeNull();
  change(/دلیل تصمیم/, 'CONFLICT_OF_INTEREST');
  expect(button).toBeEnabled();
  change(/تصمیم ارزیاب/, 'QUALIFIED');
  expect(screen.queryByLabelText(/دلیل تصمیم/)).toBeNull();
  expect(button).toBeEnabled();
});

it('checks score bounds and restores each criterion revision when switching criteria', () => {
  render(<RfqEvaluationForm {...fields} />);
  const button = screen.getByRole('button');
  change(/تصمیم ارزیاب/, 'SCORED');
  expect(button).toBeDisabled();
  change(/^معیار/, 'QUALITY');
  for (const score of ['۱٫۰۰۱', '۱۰٫۰۱', '-1', '1e1']) {
    change(/^امتیاز/, score);
    expect(button).toBeDisabled();
  }
  change(/^امتیاز/, '۱۰');
  expect(screen.getByRole('status')).toHaveTextContent('نسخهٔ ۲');
  expect(button).toBeEnabled();
  change(/^معیار/, 'PASS');
  expect(button).toBeDisabled();
  expect(screen.getByRole('status')).toHaveTextContent('نخستین امتیاز');
  change(/^امتیاز/, '0');
  expect(button).toBeEnabled();
  change(/^معیار/, 'QUALITY');
  expect(screen.getByRole('status')).toHaveTextContent('نسخهٔ ۲');
  expect(button).toBeDisabled();
  expect(submit).not.toHaveBeenCalled();
});

it.each([
  ['RECUSED', 'CONFLICT_OF_INTEREST', 'کناره‌گیری', /کناره‌گیری شما .* ثبت شده است/],
  [
    'DISQUALIFIED',
    'NON_RESPONSIVE',
    'رد صلاحیت',
    /تصمیم شما برای رد صلاحیت این پیشنهاد .* ثبت شده است/,
  ],
] as const)(
  'checks a lost %s without resubmitting and shows only confirmed personal status',
  async (decision, reason, label, confirmation) => {
    submit.mockResolvedValueOnce({
      kind: 'UNCONFIRMED',
      correlationId: 'COR-1',
      evaluationCheck: 'signed-check',
    });
    check
      .mockResolvedValueOnce({ status: 'NOT_SEEN' })
      .mockRejectedValueOnce(new Error('private detail'))
      .mockResolvedValueOnce({ status: decision });
    const { rerender, container } = render(<RfqEvaluationForm {...fields} />);
    change(/تصمیم ارزیاب/, decision);
    change(/دلیل تصمیم/, reason);
    fireEvent.click(screen.getByRole('button'));
    const read = await screen.findByRole('button', {
      name: `بررسی وضعیت ${label} بدون ارسال دوباره`,
    });
    expect(screen.getAllByRole('button')).toHaveLength(1);
    expect(container.querySelector('form, input, select')).toBeNull();
    if (decision === 'DISQUALIFIED')
      expect(screen.getByText(/درخواست را دوباره نفرستید/)).toBeInTheDocument();
    expect(screen.getByText(/COR-1/)).toBeInTheDocument();
    rerender(<RfqEvaluationForm {...fields} csrfToken="new-login" baseline="new" />);
    fireEvent.click(read);
    expect(read).toBeDisabled();
    expect(await screen.findByText(/دیده نشد/)).toHaveTextContent('هنوز مشخص نیست');
    fireEvent.click(read);
    expect(
      await screen.findByText(`بررسی وضعیت ${label} ممکن نشد. نتیجهٔ درخواست هنوز مشخص نیست.`),
    ).toBeInTheDocument();
    expect(screen.queryByText(/دیده نشد|private detail|ثبت شده است/)).toBeNull();
    fireEvent.click(read);
    expect(await screen.findByText(confirmation)).toBeInTheDocument();
    expect(screen.queryByText(/COR-1|تأیید شد/)).toBeNull();
    expect(screen.queryByRole('button')).toBeNull();
    expect(check).toHaveBeenCalledTimes(3);
    for (const [data] of check.mock.calls) {
      expect(Object.fromEntries(data)).toEqual({
        csrf: fields.csrfToken,
        baseline: 'signed-check',
      });
    }
    expect(submit).toHaveBeenCalledTimes(1);
  },
);

it('locks an unconfirmed score to the original request and shows the confirmed revision once', async () => {
  submit
    .mockResolvedValueOnce({
      kind: 'UNCONFIRMED',
      correlationId: 'COR-1',
      evaluationCheck: 'signed-cell',
    })
    .mockResolvedValueOnce({ kind: 'RECORDED', decision: 'SCORED', scoreRevision: 3 });
  check
    .mockResolvedValueOnce({ status: 'UNCHANGED', revision: 2 })
    .mockResolvedValueOnce({ status: 'ADVANCED', revision: 3 })
    .mockRejectedValueOnce(new Error('private detail'));
  const { rerender } = render(<RfqEvaluationForm {...fields} />);
  change(/تصمیم ارزیاب/, 'SCORED');
  change(/^معیار/, 'QUALITY');
  change(/^امتیاز/, '۸٫۷۵');
  fireEvent.click(screen.getByRole('button'));
  const retry = await screen.findByRole('button', { name: /تلاش دوباره/ });
  expect(screen.getByLabelText(/^امتیاز/)).toBeDisabled();
  expect(screen.getByLabelText(/تصمیم ارزیاب/)).toBeDisabled();
  rerender(<RfqEvaluationForm {...fields} baseline="new" revisions={[3, 0]} />);
  const read = screen.getByRole('button', { name: /بررسی نسخه/ });
  fireEvent.click(read);
  expect(retry).toBeDisabled();
  expect(await screen.findByText(/همچنان ۲ بود/)).toBeInTheDocument();
  fireEvent.click(read);
  expect(await screen.findByText(/به ۳ رسیده است/)).toHaveTextContent('تأیید نمی‌کند');
  expect(screen.queryByText(/تأیید شد/)).toBeNull();
  fireEvent.click(read);
  expect(await screen.findByText(/بررسی نسخه ممکن نشد/)).toBeInTheDocument();
  expect(screen.queryByText(/به ۳ رسیده است|private detail/)).toBeNull();
  expect(check).toHaveBeenCalledTimes(3);
  for (const [data] of check.mock.calls) {
    expect(Object.fromEntries(data)).toEqual({ csrf: fields.csrfToken, baseline: 'signed-cell' });
  }
  expect(submit).toHaveBeenCalledTimes(1);
  fireEvent.click(retry);
  expect(await screen.findByText(/نسخه امتیاز.*۳/)).toBeInTheDocument();
  expect(screen.queryByLabelText(/تصمیم ارزیاب/)).toBeNull();
  expect(submit).toHaveBeenCalledTimes(2);
  for (const [, form] of submit.mock.calls) {
    expect(Object.fromEntries(form)).toEqual({
      csrf: fields.csrfToken,
      baseline: fields.baseline,
      decision: 'SCORED',
      criterionCode: 'QUALITY',
      score: '۸٫۷۵',
      expectedRevision: '2',
    });
  }
});
