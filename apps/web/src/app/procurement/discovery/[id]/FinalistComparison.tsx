'use client';

import { useState } from 'react';
import { formatMoney } from '@/lib/format';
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
  const first = finalists.find((bid) => bid.quotationId === firstId);
  const second = finalists.find((bid) => bid.quotationId === secondId);
  const pair = first && second && first !== second ? [first, second] : undefined;
  const columns = pair ?? finalists;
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
            onChange={(event) => change(event.currentTarget.value)}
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
        <fieldset className="grid min-w-0 items-end gap-3 sm:grid-cols-2 lg:grid-cols-[1fr_1fr_auto]">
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
            }}
          >
            نمایش همه پیشنهادهای رتبه‌دار
          </Button>
        </fieldset>
      )}
      <div role="status">
        {columns.length === 2 && <TotalDifference first={columns[0]} second={columns[1]} />}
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
            {criteria.map(({ code, label }) => (
              <tr key={code} className="border-t border-border align-top">
                <th scope="row" className={rowHeader}>
                  <IsolatedText>{label}</IsolatedText>
                  <div className="text-xs font-normal text-content-muted">
                    <Identifier>{code}</Identifier>
                  </div>
                </th>
                {columns.map(({ quotationId, answers }) => (
                  <td key={quotationId} className="max-w-80 p-3 whitespace-pre-wrap wrap-anywhere">
                    <IsolatedText>{answers[code]}</IsolatedText>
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
