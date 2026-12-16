import type { ReactNode } from 'react';
import { formatGregorianUtc, formatJalaliDateTime, toPersianDigits } from '@/lib/format';

export function Fact({
  label,
  children,
}: {
  label: string;
  children: ReactNode;
}): React.JSX.Element {
  return (
    <div className="flex flex-col gap-1">
      <dt className="text-sm text-content-muted">{label}</dt>
      <dd>{children}</dd>
    </div>
  );
}

// A minute-only deadline can hide the actual exclusive cutoff. The portal's
// Tehran clock shares UTC's seconds and milliseconds.
export function ProcurementTime({ value }: { value: string }): React.JSX.Element {
  const utc = formatGregorianUtc(value);
  const seconds = utc.slice(16, -1).replace(/\.000$/, '');
  return (
    <time dir="ltr" dateTime={utc} title={utc}>
      {formatJalaliDateTime(value)}
      {toPersianDigits(seconds)}
    </time>
  );
}
