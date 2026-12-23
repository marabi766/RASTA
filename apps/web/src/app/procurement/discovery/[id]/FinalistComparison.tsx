'use client';

import { ownValue } from '@/lib/own-key';
import { amountMinorSchema, MAX_AMOUNT_MINOR } from '@rasta/contracts';
import { useId, useState } from 'react';
import { formatMoney, toLatinDigits, toPersianDigits } from '@/lib/format';
import {
  Button,
  ButtonLink,
  Field,
  Identifier,
  IsolatedText,
  TableScroll,
  controlClassName,
} from '@/ui';

// The server supplies only audited comparison fields and authorized review links.
interface Finalist {
  quotationId: string;
  selectionHref?: string;
  rank: string;
  total: string;
  difference: string;
  answers: Readonly<Record<string, string>>;
}

const maxCeilingDigits = MAX_AMOUNT_MINOR.toString().length;

function parseCeiling(value: string): bigint | undefined {
  if (!value || value.length > maxCeilingDigits) return undefined;
  const parsed = amountMinorSchema.safeParse(toLatinDigits(value));
  return parsed.success ? BigInt(parsed.data) : undefined;
}

function ceilingDifference(ceiling: bigint, total: string): string {
  const balance = ceiling - BigInt(total);
  if (balance === 0n) return 'برابر با سقف';
  return balance > 0n
    ? `${formatMoney(balance)} کمتر از سقف`
    : `${formatMoney(-balance)} بیشتر از سقف`;
}

function TotalDifference({
  first,
  second,
}: {
  first: Finalist;
  second: Finalist;
}): React.JSX.Element {
  const delta = BigInt(first.total) - BigInt(second.total);
  return (
    <p className="font-semibold">
      مبلغ کل <Identifier>{first.quotationId}</Identifier>
      {delta === 0n ? (
        <>
          {' '}
          با مبلغ کل <Identifier>{second.quotationId}</Identifier> برابر است.
        </>
      ) : (
        <>
          {' '}
          <bdi>{formatMoney(delta < 0n ? -delta : delta)}</bdi> {delta < 0n ? 'کمتر' : 'بیشتر'} از
          مبلغ کل <Identifier>{second.quotationId}</Identifier> است.
        </>
      )}
    </p>
  );
}

export function FinalistComparison({
  finalists,
  criteria,
}: {
  finalists: readonly Finalist[];
  criteria: readonly { code: string; label: string }[];
}): React.JSX.Element {
  const [firstId, setFirstId] = useState('');
  const [secondId, setSecondId] = useState('');
  const [differencesOnly, setDifferencesOnly] = useState(false);
  const filterId = useId();
  const [ceilingInput, setCeilingInput] = useState('');
  const ceiling = parseCeiling(ceilingInput);
  const first = finalists.find((bid) => bid.quotationId === firstId);
  const second = finalists.find((bid) => bid.quotationId === secondId);
  const pair = first && second && first !== second ? [first, second] : undefined;
  const columns = pair ?? finalists;
  const filterAnswers = columns.length === 2 && differencesOnly;
  const visibleCriteria = filterAnswers
    ? criteria.filter(
        ({ code }) => ownValue(columns[0].answers, code) !== ownValue(columns[1].answers, code),
      )
    : criteria;
  const title = pair ? 'مقایسه دو پیشنهاد' : 'مقایسه پیشنهادهای رتبه‌دار';
  const rowHeader = 'sticky start-0 w-32 min-w-28 bg-surface-base p-3 text-start wrap-anywhere';

  function picker(
    label: string,
    value: string,
    other: string,
    change: (id: string) => void,
  ): React.JSX.Element {
    return (
      <Field label={label}>
        {(props) => (
          <select
            {...props}
            className={controlClassName}
            autoComplete="off"
            value={value}
            onChange={(event) => {
              const id = event.currentTarget.value;
              change(id);
              if (!id) setDifferencesOnly(false);
            }}
          >
            <option value="">انتخاب پیشنهاد</option>
            {finalists.map(({ quotationId, rank }) => (
              <option key={quotationId} value={quotationId} disabled={quotationId === other}>
                رتبه {rank} ـ {quotationId}
              </option>
            ))}
          </select>
        )}
      </Field>
    );
  }

  return (
    <div dir="rtl" className="flex flex-col gap-3">
      {finalists.length > 2 && (
        <fieldset className="grid min-w-0 items-end gap-3 sm:grid-cols-2 lg:grid-cols-pair-action">
          <legend className="mb-2 font-semibold">دو پیشنهاد را برای مقایسه انتخاب کنید</legend>
          {picker('پیشنهاد اول', firstId, secondId, setFirstId)}
          {picker('پیشنهاد دوم', secondId, firstId, setSecondId)}
          <Button
            type="button"
            tone="quiet"
            disabled={!firstId && !secondId}
            onClick={() => {
              setFirstId('');
              setSecondId('');
              setDifferencesOnly(false);
            }}
          >
            نمایش همه پیشنهادهای رتبه‌دار
          </Button>
        </fieldset>
      )}
      <Field
        label="سقف بودجه برای کل مقدار درخواستی (ریال، اختیاری)"
        hint="فقط رقم وارد کنید. این سقف فقط برای مقایسه در همین صفحه است و در رتبه‌بندی یا انتخاب برنده اثری ندارد."
        error={
          ceilingInput && ceiling === undefined
            ? `سقف را با حداکثر ${toPersianDigits(String(maxCeilingDigits))} رقم و بدون جداکننده، از صفر تا ${formatMoney(MAX_AMOUNT_MINOR)} وارد کنید.`
            : undefined
        }
      >
        {(props) => (
          <input
            {...props}
            className={`${controlClassName} max-w-sm`}
            dir="ltr"
            inputMode="numeric"
            autoComplete="off"
            value={ceilingInput}
            onChange={(event) => setCeilingInput(event.currentTarget.value)}
          />
        )}
      </Field>
      {columns.length === 2 && (
        <label htmlFor={filterId} className="flex items-center gap-2 self-start">
          <input
            id={filterId}
            aria-labelledby={`${filterId}-text`}
            type="checkbox"
            autoComplete="off"
            checked={differencesOnly}
            onChange={(event) => setDifferencesOnly(event.currentTarget.checked)}
          />
          <span id={`${filterId}-text`}>فقط معیارهایی را نشان بده که پاسخ‌های متفاوت دارند</span>
        </label>
      )}
      <div role="status">
        {columns.length === 2 && <TotalDifference first={columns[0]} second={columns[1]} />}
        {filterAnswers && visibleCriteria.length === 0 && (
          <p>پاسخ‌های دو پیشنهاد به همه معیارها یکسان است.</p>
        )}
      </div>
      <TableScroll label={title}>
        <table className="w-full text-start text-sm">
          <caption className="py-2 text-start font-semibold">{title}</caption>
          <thead>
            <tr>
              <th scope="col" className={rowHeader}>
                شناسه پیشنهاد
              </th>
              {columns.map(({ quotationId }) => (
                <th key={quotationId} scope="col" className="min-w-52 p-3 text-start wrap-anywhere">
                  <Identifier>{quotationId}</Identifier>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            <tr className="border-t border-border">
              <th scope="row" className={rowHeader}>
                رتبه نهایی
              </th>
              {columns.map(({ quotationId, rank }) => (
                <td key={quotationId} className="p-3">
                  <bdi>{rank}</bdi>
                </td>
              ))}
            </tr>
            <tr className="border-t border-border">
              <th scope="row" className={rowHeader}>
                مبلغ کل برای مقدار درخواستی
              </th>
              {columns.map(({ quotationId, total }) => (
                <td key={quotationId} className="p-3 whitespace-nowrap">
                  <bdi>{formatMoney(total)}</bdi>
                </td>
              ))}
            </tr>
            {ceiling !== undefined && (
              <tr className="border-t border-border">
                <th scope="row" className={rowHeader}>
                  اختلاف با سقف بودجه
                </th>
                {columns.map(({ quotationId, total }) => (
                  <td key={quotationId} className="p-3 whitespace-nowrap">
                    <bdi>{ceilingDifference(ceiling, total)}</bdi>
                  </td>
                ))}
              </tr>
            )}
            {!pair && (
              <tr className="border-t border-border">
                <th scope="row" className={rowHeader}>
                  اختلاف با کمترین مبلغ کل
                </th>
                {columns.map(({ quotationId, difference }) => (
                  <td key={quotationId} className="p-3 whitespace-nowrap">
                    <bdi>{difference}</bdi>
                  </td>
                ))}
              </tr>
            )}
            {visibleCriteria.map(({ code, label }) => (
              <tr key={code} className="border-t border-border align-top">
                <th scope="row" className={rowHeader}>
                  <IsolatedText>{label}</IsolatedText>
                  <div className="text-xs font-normal text-content-muted">
                    <Identifier>{code}</Identifier>
                  </div>
                </th>
                {columns.map(({ quotationId, answers }) => (
                  <td key={quotationId} className="max-w-80 p-3 whitespace-pre-wrap wrap-anywhere">
                    <IsolatedText>{ownValue(answers, code)}</IsolatedText>
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </TableScroll>
      {finalists.some((bid) => bid.selectionHref) && (
        <div hidden={columns.length !== 2}>
          <p className="mb-2 text-sm">
            برای نوشتن دلیل انتخاب و پیش‌نمایش مراحل تأیید، یکی از دو پیشنهاد را باز کنید. مشاهده
            ثبت می‌شود و سفارش خریدی صادر نمی‌شود.
          </p>
          <ul className="flex flex-wrap gap-2">
            {finalists.map((bid) =>
              bid.selectionHref ? (
                <li key={bid.quotationId} hidden={pair && !pair.includes(bid)}>
                  <ButtonLink
                    className="flex-wrap wrap-anywhere"
                    tone="secondary"
                    href={bid.selectionHref}
                  >
                    بررسی پیشنهاد رتبه {bid.rank} <Identifier>{bid.quotationId}</Identifier>
                  </ButtonLink>
                </li>
              ) : null,
            )}
          </ul>
        </div>
      )}
    </div>
  );
}
