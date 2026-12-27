import { TZDate } from '@date-fns/tz';
import {
  DISPLAY_TIME_ZONE,
  formatGregorianUtc,
  formatJalaliDateTime,
  toPersianDigits,
} from '@/lib/format';

export function instant(value: string, precise = false): React.JSX.Element {
  let label = formatJalaliDateTime(value);
  if (precise) {
    // Two rule boundaries can fall in the same displayed minute.
    const time = new TZDate(value, DISPLAY_TIME_ZONE);
    const seconds = String(time.getSeconds()).padStart(2, '0');
    const millis = time.getMilliseconds();
    label += toPersianDigits(`:${seconds}${millis ? '.' + String(millis).padStart(3, '0') : ''}`);
  }
  return (
    <time dir="ltr" dateTime={value} title={formatGregorianUtc(value)}>
      {label}
    </time>
  );
}
