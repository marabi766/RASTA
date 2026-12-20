'use client';

import {
  useEffect,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentPropsWithoutRef,
} from 'react';

import { toPersianDigits } from '@/lib/format';

import {
  canonicalDateInput,
  currentJalaliDate,
  displayJalaliInput,
  jalaliDaysInMonth,
  JALALI_MONTHS,
  splitJalaliInput,
  toJalaliInput,
} from '@/lib/format/jalali-input';

import { controlClassName } from './Field';

export type JalaliDateInputProps = Omit<ComponentPropsWithoutRef<'input'>, 'type'> & {
  type: 'date' | 'datetime-local';
};

const subscribeNever = () => () => undefined;
const FORMAT_ERROR = 'تاریخ شمسی را به قالب نشان‌داده‌شده وارد کنید.';

/** Display the Jalali calendar while submitting the form's existing Gregorian value. */
export function JalaliDateInput(props: JalaliDateInputProps) {
  const hydrated = useSyncExternalStore(
    subscribeNever,
    () => true,
    () => false,
  );
  const formatId = useId();
  const withTime = props.type === 'datetime-local';
  const describedBy = [props['aria-describedby'], formatId].filter(Boolean).join(' ');

  // Keep the native, named control functional when JavaScript is unavailable.
  if (!hydrated) {
    return (
      <>
        <input {...props} aria-describedby={describedBy} />
        <p id={formatId} className="text-xs text-content-subtle">
          تاریخ را میلادی{withTime ? ' و ساعت را به وقت تهران' : ''} وارد کنید.
        </p>
      </>
    );
  }

  return (
    <JalaliControl
      key={String(props.defaultValue ?? '')}
      {...props}
      aria-describedby={describedBy}
      formatId={formatId}
    />
  );
}

function JalaliControl({
  type,
  defaultValue,
  name,
  form,
  disabled,
  readOnly,
  min,
  max,
  formatId,
  ...input
}: JalaliDateInputProps & { formatId: string }) {
  const withTime = type === 'datetime-local';
  const initial = toJalaliInput(String(defaultValue ?? ''));
  const [value, setValue] = useState(initial);
  const [showCalendar, setShowCalendar] = useState(false);
  const control = useRef<HTMLInputElement>(null);
  const calendar = useRef<HTMLDetailsElement>(null);
  const toggle = useRef<HTMLElement>(null);
  const canonical = canonicalDateInput(value, withTime);
  const outOfRange =
    canonical !== null &&
    ((min !== undefined && canonical < String(min)) ||
      (max !== undefined && canonical > String(max)));
  const error = outOfRange
    ? 'تاریخ خارج از بازهٔ مجاز است.'
    : value.trim() !== '' && canonical === null
      ? FORMAT_ERROR
      : '';

  useEffect(() => {
    const element = control.current;
    const owner = element?.form;
    const reset = () => {
      setValue(initial);
      if (calendar.current) calendar.current.open = false;
    };
    owner?.addEventListener('reset', reset);
    return () => owner?.removeEventListener('reset', reset);
  }, [initial]);

  useEffect(() => {
    control.current?.setCustomValidity(error);
  }, [error]);

  useEffect(() => {
    const panel = calendar.current;
    if (!panel || !showCalendar) return;
    function dismiss(event: KeyboardEvent) {
      if (event.key !== 'Escape' || !panel?.open || event.defaultPrevented) return;
      event.preventDefault();
      panel.open = false;
      toggle.current?.focus();
    }
    panel.addEventListener('keydown', dismiss);
    return () => panel.removeEventListener('keydown', dismiss);
  }, [showCalendar, disabled, readOnly]);

  function selectDate(date: string) {
    setValue(date);
    if (calendar.current) calendar.current.open = false;
    control.current?.focus();
  }

  return (
    <>
      <input
        {...input}
        ref={control}
        type="text"
        form={form}
        value={value}
        onChange={(event) => {
          setValue(event.currentTarget.value);
          input.onChange?.(event);
        }}
        disabled={disabled}
        readOnly={readOnly}
        placeholder={withTime ? '۱۴۰۵/۰۶/۲۸ ۰۹:۳۰' : '۱۴۰۵/۰۶/۲۸'}
        dir="ltr"
        autoComplete="off"
        data-jalali-for={name}
        aria-invalid={error ? true : input['aria-invalid']}
      />
      <input type="hidden" name={name} form={form} value={canonical ?? ''} disabled={disabled} />
      <p id={formatId} className="text-xs text-content-subtle">
        {withTime ? 'تاریخ شمسی و ساعت به وقت تهران' : 'تاریخ شمسی به ترتیب سال، ماه و روز'}
      </p>
      {disabled || readOnly ? null : (
        <details
          ref={calendar}
          className="text-sm"
          onToggle={(event) => setShowCalendar(event.currentTarget.open)}
        >
          <summary
            ref={toggle}
            className="w-fit cursor-pointer rounded text-content underline underline-offset-4"
          >
            انتخاب از تقویم شمسی
          </summary>
          {showCalendar ? (
            <CalendarFields key={value} value={value} withTime={withTime} onSelect={selectDate} />
          ) : null}
        </details>
      )}
    </>
  );
}

function CalendarFields({
  value,
  withTime,
  onSelect,
}: {
  value: string;
  withTime: boolean;
  onSelect: (date: string) => void;
}) {
  const calendarId = useId();
  const [todayYear, todayMonth, todayDay] = currentJalaliDate();
  const parsed = canonicalDateInput(value, withTime) ? splitJalaliInput(value) : null;
  const [year, setYear] = useState(parsed?.[0] ?? todayYear);
  const [month, setMonth] = useState(parsed?.[1] ?? todayMonth);
  const [day, setDay] = useState(parsed?.[2] ?? todayDay);
  const [time, setTime] = useState(toPersianDigits(parsed?.[3] ?? ''));
  const lastDay = jalaliDaysInMonth(year, month);
  const selection = displayJalaliInput(year, month, Math.min(day, lastDay), time);
  const firstYear = todayYear - 100;
  const lastYear = todayYear + 25;
  const years = Array.from({ length: lastYear - firstYear + 1 }, (_, index) => firstYear + index);
  if (year < firstYear) years.unshift(year);
  if (year > lastYear) years.push(year);

  return (
    <fieldset className="mt-2 rounded-lg border border-border bg-surface-raised p-3">
      <legend className="px-1 font-medium">تقویم شمسی</legend>
      <div className="grid grid-cols-3 gap-2">
        <label htmlFor={calendarId + '-year'} className="flex min-w-0 flex-col gap-1">
          سال
          <select
            id={calendarId + '-year'}
            value={year}
            onChange={(event) => setYear(Number(event.target.value))}
            className={controlClassName}
          >
            {years.map((option) => (
              <option key={option} value={option}>
                {toPersianDigits(String(option))}
              </option>
            ))}
          </select>
        </label>
        <label htmlFor={calendarId + '-month'} className="flex min-w-0 flex-col gap-1">
          ماه
          <select
            id={calendarId + '-month'}
            value={month}
            onChange={(event) => setMonth(Number(event.target.value))}
            className={controlClassName}
          >
            {JALALI_MONTHS.map((label, index) => (
              <option key={label} value={index + 1}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <label htmlFor={calendarId + '-day'} className="flex min-w-0 flex-col gap-1">
          روز
          <select
            id={calendarId + '-day'}
            value={Math.min(day, lastDay)}
            onChange={(event) => setDay(Number(event.target.value))}
            className={controlClassName}
          >
            {Array.from({ length: lastDay }, (_, index) => index + 1).map((option) => (
              <option key={option} value={option}>
                {toPersianDigits(String(option))}
              </option>
            ))}
          </select>
        </label>
      </div>
      {withTime ? (
        <label htmlFor={calendarId + '-time'} className="mt-2 flex flex-col gap-1">
          ساعت به وقت تهران
          <input
            id={calendarId + '-time'}
            aria-label="ساعت به وقت تهران"
            className={controlClassName}
            dir="ltr"
            autoComplete="off"
            placeholder="۰۹:۳۰"
            value={time}
            onChange={(event) => setTime(event.target.value)}
          />
        </label>
      ) : null}
      <button
        type="button"
        className="mt-2 min-h-10 rounded-md border border-border px-3 font-medium disabled:opacity-50"
        onClick={() => onSelect(selection)}
        disabled={!canonicalDateInput(selection, withTime)}
      >
        اعمال تاریخ
      </button>
    </fieldset>
  );
}
