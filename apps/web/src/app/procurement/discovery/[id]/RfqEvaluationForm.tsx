'use client';

import { useActionState, useState, useTransition } from 'react';
import { UnconfirmedWriteAlert } from '@/app/UnconfirmedWriteAlert';
import { BASELINE_FIELD, CSRF_FIELD } from '@/lib/form-fields';
import { toPersianDigits } from '@/lib/format';
import { DISQUALIFICATION_REASONS, RECUSAL_REASONS, parseRfqScore } from '@/lib/rfq-evaluation';
import { SESSION_REFUSAL_MESSAGES } from '@/lib/session-refusal';
import type { EvaluationFields, EvaluationCheck } from '@/server/rfq-evaluation';
import type { RfqDetail } from '@/server/rfqs';
import { Alert, Button, Field, controlClassName } from '@/ui';
import { checkEvaluation, submitEvaluation } from './evaluation-actions';

const decisions = {
  QUALIFIED: 'تأیید صلاحیت',
  DISQUALIFIED: 'رد صلاحیت',
  SCORED: 'ثبت امتیاز',
  RECUSED: 'کناره‌گیری از ارزیابی',
};

function revisionMessage(result: EvaluationCheck): string {
  if (!('revision' in result)) return 'بررسی نسخه ممکن نشد. نتیجهٔ ثبت امتیاز همچنان نامشخص است.';
  const revision = toPersianDigits(String(result.revision));
  if (result.status === 'ADVANCED')
    return `نسخهٔ امتیاز شما برای این معیار به ${revision} رسیده است. این تغییر ممکن است از پنجرهٔ دیگری باشد و ثبت این درخواست را تأیید نمی‌کند.`;
  return result.revision === 0
    ? 'در آخرین بررسی، امتیازی از شما برای این معیار دیده نشد. نتیجهٔ درخواست هنوز مشخص نیست.'
    : `در آخرین بررسی، نسخهٔ امتیاز شما برای این معیار همچنان ${revision} بود. نتیجهٔ درخواست هنوز مشخص نیست.`;
}

export function RfqEvaluationForm(
  props: EvaluationFields & Pick<RfqDetail, 'criteria'>,
): React.JSX.Element {
  const [state, action, pending] = useActionState(submitEvaluation, null);
  const [submitted, setSubmitted] = useState<typeof props | null>(null);
  const { csrfToken, baseline, revisions, criteria } = submitted ?? props;
  const [result, setResult] = useState<EvaluationCheck | null>(null);
  const [checking, startCheck] = useTransition();
  const [decision, setDecision] = useState('');
  const [reason, setReason] = useState('');
  const [code, setCode] = useState('');
  const [score, setScore] = useState('');
  const retry = state?.kind === 'UNCONFIRMED';
  const recusing = decision === 'RECUSED';
  const readOnly = recusing || decision === 'DISQUALIFIED';
  const scoring = decision === 'SCORED';
  const checkToken = retry && (scoring || readOnly) && state.evaluationCheck;
  function checkStatus(): void {
    if (!checkToken || pending || checking) return;
    const data = new FormData();
    data.set(CSRF_FIELD, csrfToken);
    data.set(BASELINE_FIELD, checkToken);
    startCheck(async () => {
      try {
        setResult(await checkEvaluation(data));
      } catch {
        setResult({ status: 'UNAVAILABLE' });
      }
    });
  }
  const reasons =
    decision === 'DISQUALIFIED'
      ? DISQUALIFICATION_REASONS
      : decision === 'RECUSED'
        ? RECUSAL_REASONS
        : null;
  const index = criteria.findIndex((c) => c.code === code);
  const criterion = criteria[index];
  const revision = revisions[index];
  const validScore =
    criterion && parseRfqScore(score, criterion) !== null && revision !== undefined;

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

  if (retry && readOnly) {
    const label = recusing ? 'کناره‌گیری' : 'رد صلاحیت';
    const outcome = recusing
      ? 'کناره‌گیری شما از ارزیابی این پیشنهاد'
      : 'تصمیم شما برای رد صلاحیت این پیشنهاد';
    return (
      <div dir="rtl" className="mt-4 flex flex-col gap-2">
        {result?.status === decision ? (
          <p role="status">{outcome} در سامانه ثبت شده است.</p>
        ) : (
          <>
            {recusing ? (
              <UnconfirmedWriteAlert correlationId={state.correlationId} />
            ) : (
              <Alert tone="warning">
                نتیجهٔ رد صلاحیت هنوز مشخص نیست. درخواست را دوباره نفرستید. وضعیت را همین‌جا بررسی
                کنید. کد پیگیری <bdi dir="ltr">{state.correlationId}</bdi>
              </Alert>
            )}
            <Button
              type="button"
              disabled={!checkToken || pending || checking}
              onClick={checkStatus}
            >
              {checking ? 'در حال بررسی…' : `بررسی وضعیت ${label} بدون ارسال دوباره`}
            </Button>
            <p role="status">
              {!checking &&
                result &&
                (result.status === 'NOT_SEEN'
                  ? `در آخرین بررسی، ${outcome} دیده نشد. نتیجهٔ درخواست هنوز مشخص نیست.`
                  : `بررسی وضعیت ${label} ممکن نشد. نتیجهٔ درخواست هنوز مشخص نیست.`)}
            </p>
          </>
        )}
      </div>
    );
  }

  return (
    <form
      action={action}
      dir="rtl"
      className="mt-4 flex flex-col gap-3 border-t border-border pt-3"
      autoComplete="off"
      onSubmit={() => {
        // A refresh must not replace the signed target of a check or an exact retry.
        if ((scoring || readOnly) && !retry) setSubmitted(props);
        setResult(null);
      }}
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
          <input type="hidden" name="expectedRevision" value={revision ?? ''} />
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
                <p role="status">
                  {retry
                    ? 'نسخهٔ مبنای درخواست شما برای این معیار ' +
                      toPersianDigits(String(revision)) +
                      ' است.'
                    : revision === 0
                      ? 'این نخستین امتیاز شما برای این معیار است.'
                      : 'با ثبت امتیاز، نسخهٔ ' +
                        toPersianDigits(String(revision)) +
                        ' امتیاز شما برای این معیار اصلاح می‌شود.'}
                </p>
                {score && !validScore && <Alert tone="warning">امتیاز معتبر نیست.</Alert>}
              </>
            )}
          </>
        )}
      </fieldset>
      {retry && <UnconfirmedWriteAlert correlationId={state.correlationId} />}
      {checkToken && (
        <div>
          <Button type="button" disabled={pending || checking} onClick={checkStatus}>
            {checking ? 'در حال بررسی…' : 'بررسی نسخهٔ امتیاز بدون ارسال دوباره'}
          </Button>
          <p role="status">{!checking && !pending && result && revisionMessage(result)}</p>
        </div>
      )}
      <div>
        <Button
          type="submit"
          disabled={
            pending || checking || !decision || (!!reasons && !reason) || (scoring && !validScore)
          }
        >
          {pending ? 'در حال ارسال…' : retry ? 'تلاش دوباره با همان درخواست' : 'ثبت تصمیم ارزیابی'}
        </Button>
      </div>
    </form>
  );
}
