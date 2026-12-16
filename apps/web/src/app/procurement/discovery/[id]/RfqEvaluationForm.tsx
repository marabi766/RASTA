'use client';

import { useActionState, useState } from 'react';
import { UnconfirmedWriteAlert } from '@/app/UnconfirmedWriteAlert';
import { BASELINE_FIELD, CSRF_FIELD } from '@/lib/form-fields';
import { toPersianDigits } from '@/lib/format';
import {
  DISQUALIFICATION_REASONS,
  RECUSAL_REASONS,
  parseRfqScore,
  parseScoreRevision,
} from '@/lib/rfq-evaluation';
import { SESSION_REFUSAL_MESSAGES } from '@/lib/session-refusal';
import type { EvaluationFields } from '@/server/rfq-evaluation';
import type { RfqDetail } from '@/server/rfqs';
import { Alert, Button, Field, controlClassName } from '@/ui';
import { submitEvaluation } from './evaluation-actions';

const decisions = {
  QUALIFIED: 'تأیید صلاحیت',
  DISQUALIFIED: 'رد صلاحیت',
  SCORED: 'ثبت امتیاز',
  RECUSED: 'کناره‌گیری از ارزیابی',
};

export function RfqEvaluationForm({
  csrfToken,
  baseline,
  criteria,
}: EvaluationFields & Pick<RfqDetail, 'criteria'>): React.JSX.Element {
  const [state, action, pending] = useActionState(submitEvaluation, null);
  const [decision, setDecision] = useState('');
  const [reason, setReason] = useState('');
  const [code, setCode] = useState('');
  const [score, setScore] = useState('');
  const [revision, setRevision] = useState('0');
  const retry = state?.kind === 'UNCONFIRMED';
  const reasons =
    decision === 'DISQUALIFIED'
      ? DISQUALIFICATION_REASONS
      : decision === 'RECUSED'
        ? RECUSAL_REASONS
        : null;
  const scoring = decision === 'SCORED';
  const criterion = criteria.find((c) => c.code === code);
  const validScore =
    criterion && parseRfqScore(score, criterion) !== null && parseScoreRevision(revision) !== null;

  if (state?.kind === 'REFUSED')
    return <Alert tone="danger">{SESSION_REFUSAL_MESSAGES[state.reason]}</Alert>;
  if (state?.kind === 'RELOAD')
    return (
      <Alert tone="warning">
        ثبت ارزیابی تأیید نشد. صفحه را تازه کنید و وضعیت پیشنهاد و شماره نسخه را بررسی کنید.
      </Alert>
    );
  if (state?.kind === 'RECORDED')
    return (
      <div dir="rtl" className="mt-4 flex flex-col gap-2">
        <p role="status">
          {decisions[state.decision]} تأیید شد.
          {state.scoreRevision !== null && (
            <>
              {' '}
              نسخه امتیاز این معیار برای اصلاح بعدی {toPersianDigits(
                String(state.scoreRevision),
              )}{' '}
              است.
            </>
          )}
        </p>
        <div>
          <Button type="button" onClick={() => window.location.reload()}>
            تازه‌سازی صفحه برای ارزیابی بعدی
          </Button>
        </div>
      </div>
    );

  return (
    <form
      action={action}
      dir="rtl"
      className="mt-4 flex flex-col gap-3 border-t border-border pt-3"
      autoComplete="off"
      onReset={(event) => event.preventDefault()}
    >
      <input type="hidden" name={CSRF_FIELD} value={csrfToken} />
      <input type="hidden" name={BASELINE_FIELD} value={baseline} />
      <input type="hidden" name="decision" value={decision} />
      {reasons && <input type="hidden" name="reasonCode" value={reason} />}
      {scoring && (
        <>
          <input type="hidden" name="criterionCode" value={code} />
          <input type="hidden" name="score" value={score} />
          <input type="hidden" name="expectedRevision" value={revision} />
        </>
      )}
      <fieldset disabled={pending || retry} className="flex flex-col gap-3">
        <legend className="font-bold">ارزیابی این پیشنهاد</legend>
        <Field label="تصمیم ارزیاب" required>
          {(control) => (
            <select
              {...control}
              className={controlClassName}
              value={decision}
              required
              onChange={(event) => {
                setDecision(event.currentTarget.value);
                setReason('');
                setScore('');
                setCode('');
                setRevision('0');
              }}
            >
              <option value="">انتخاب کنید</option>
              {Object.entries(decisions).map(([key, label]) => (
                <option key={key} value={key}>
                  {label}
                </option>
              ))}
            </select>
          )}
        </Field>
        {(decision === 'QUALIFIED' || decision === 'DISQUALIFIED') && (
          <p>تصمیم درباره صلاحیت نهایی است و قابل تغییر نیست.</p>
        )}
        {decision === 'RECUSED' && (
          <p>
            فقط برای پیشنهاد واجد صلاحیت می‌توانید کنار بروید. پس از کناره‌گیری دیگر نمی‌توانید این
            پیشنهاد را ارزیابی کنید و امتیازهای شما برای آن محاسبه نمی‌شوند.
          </p>
        )}
        {reasons && (
          <Field label="دلیل تصمیم" required>
            {(control) => (
              <select
                {...control}
                className={controlClassName}
                value={reason}
                required
                onChange={(event) => setReason(event.currentTarget.value)}
              >
                <option value="">دلیل را انتخاب کنید</option>
                {Object.entries(reasons).map(([key, label]) => (
                  <option key={key} value={key}>
                    {label}
                  </option>
                ))}
              </select>
            )}
          </Field>
        )}
        {scoring && (
          <>
            <p>امتیازدهی فقط پس از تأیید صلاحیت پیشنهاد ممکن است.</p>
            <Field label="معیار" required>
              {(control) => (
                <select
                  {...control}
                  className={controlClassName}
                  value={code}
                  required
                  onChange={(event) => {
                    setCode(event.currentTarget.value);
                    setScore('');
                    setRevision('0');
                  }}
                >
                  <option value="">معیار را انتخاب کنید</option>
                  {criteria.map((c) => (
                    <option key={c.code} value={c.code}>
                      {c.label} ({c.code})
                    </option>
                  ))}
                </select>
              )}
            </Field>
            {criterion && (
              <>
                <Field label="امتیاز" required>
                  {(control) =>
                    criterion.scoringMethod === 'PASS_FAIL' ? (
                      <select
                        {...control}
                        className={controlClassName}
                        value={score}
                        required
                        onChange={(event) => setScore(event.currentTarget.value)}
                      >
                        <option value="">انتخاب کنید</option>
                        <option value="0">رد (۰)</option>
                        <option value="1">قبول (۱)</option>
                      </select>
                    ) : (
                      <input
                        {...control}
                        className={controlClassName}
                        dir="ltr"
                        inputMode="decimal"
                        maxLength={32}
                        required
                        value={score}
                        onChange={(event) => setScore(event.currentTarget.value)}
                      />
                    )
                  }
                </Field>
                {criterion.scoringMethod === 'MANUAL_SCORE' && (
                  <p>
                    از ۰ تا {toPersianDigits(String(criterion.maxScore))} با حداکثر دو رقم اعشار
                  </p>
                )}
                <Field label="نسخه قبلی امتیاز" required>
                  {(control) => (
                    <input
                      {...control}
                      className={controlClassName}
                      dir="ltr"
                      inputMode="numeric"
                      maxLength={16}
                      required
                      value={revision}
                      onChange={(event) => setRevision(event.currentTarget.value)}
                    />
                  )}
                </Field>
                <p>
                  برای نخستین امتیاز ۰ و برای اصلاح، شماره نسخه آخرین امتیاز خود برای همین معیار و
                  پیشنهاد را بنویسید.
                </p>
                {score && !validScore && (
                  <Alert tone="warning">امتیاز یا شماره نسخه معتبر نیست.</Alert>
                )}
              </>
            )}
          </>
        )}
      </fieldset>
      {retry && <UnconfirmedWriteAlert correlationId={state.correlationId} />}
      <div>
        <Button
          type="submit"
          disabled={pending || !decision || (!!reasons && !reason) || (scoring && !validScore)}
        >
          {pending ? 'در حال ارسال…' : retry ? 'تلاش دوباره با همان درخواست' : 'ثبت تصمیم ارزیابی'}
        </Button>
      </div>
    </form>
  );
}
