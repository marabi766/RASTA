import type { ReactNode } from 'react';
import {
  formatGregorianUtc,
  formatJalaliDateTime,
  groupDigits,
  toPersianDigits,
} from '@/lib/format';

export function formatCount(value: number): string {
  return toPersianDigits(groupDigits(String(value)));
}

export function Fact({
  label,
  children,
}: {
  label: string;
  children: ReactNode;
}): React.JSX.Element {
  return (
    <div className="flex min-w-0 flex-col gap-1 wrap-anywhere">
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
    <time className="inline-block max-w-full" dir="ltr" dateTime={utc} title={utc}>
      {formatJalaliDateTime(value)}
      {toPersianDigits(seconds)}
    </time>
  );
}
