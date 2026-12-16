import { fireEvent, render, screen } from '@testing-library/react';

import { RfqEvaluationForm } from './RfqEvaluationForm';
import { submitEvaluation } from './evaluation-actions';

jest.mock('./evaluation-actions', () => ({ submitEvaluation: jest.fn() }));

const submit = jest.mocked(submitEvaluation);
beforeEach(() => {
  submit.mockReset();
});
const fields = {
  csrfToken: 'csrf',
  baseline: 'signed-quotation',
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

it('rejects excess precision, out-of-range points and fractional revisions and resets on criterion changes', () => {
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
  change(/نسخه قبلی امتیاز/, '۲٫۵');
  expect(button).toBeDisabled();
  change(/نسخه قبلی امتیاز/, '۲');
  expect(button).toBeEnabled();
  change(/^معیار/, 'PASS');
  expect(button).toBeDisabled();
  expect(screen.getByLabelText(/نسخه قبلی امتیاز/)).toHaveValue('0');
  change(/^امتیاز/, '0');
  expect(button).toBeEnabled();
  expect(submit).not.toHaveBeenCalled();
});

it('locks an unconfirmed score to the original request and shows the confirmed revision once', async () => {
  submit
    .mockResolvedValueOnce({ kind: 'UNCONFIRMED', correlationId: 'COR-1' })
    .mockResolvedValueOnce({ kind: 'RECORDED', decision: 'SCORED', scoreRevision: 3 });
  render(<RfqEvaluationForm {...fields} />);
  change(/تصمیم ارزیاب/, 'SCORED');
  change(/^معیار/, 'QUALITY');
  change(/^امتیاز/, '۸٫۷۵');
  change(/نسخه قبلی امتیاز/, '۲');
  fireEvent.click(screen.getByRole('button'));
  const retry = await screen.findByRole('button', { name: /تلاش دوباره/ });
  expect(screen.getByLabelText(/^امتیاز/)).toBeDisabled();
  expect(screen.getByLabelText(/تصمیم ارزیاب/)).toBeDisabled();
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
      expectedRevision: '۲',
    });
  }
});
