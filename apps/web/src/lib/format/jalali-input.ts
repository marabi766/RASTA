import { tz } from '@date-fns/tz';
import { format, getDaysInMonth, parse } from 'date-fns-jalali';

import { DISPLAY_TIME_ZONE } from './datetime';
import { toLatinDigits, toPersianDigits } from './digits';

const UTC = { in: tz('UTC') };
const JALALI_PATTERN = 'yyyy/MM/dd';
const GREGORIAN = /^(\d{4}-\d{2}-\d{2})(?:T(\d{2}:\d{2}(?::\d{2})?))?$/;
const JALALI = /^(\d{4})[/-](\d{1,2})[/-](\d{1,2})(?:[ T](\d{1,2}:\d{2}(?::\d{2})?))?$/;

export const JALALI_MONTHS = [
  'فروردین',
  'اردیبهشت',
  'خرداد',
  'تیر',
  'مرداد',
  'شهریور',
  'مهر',
  'آبان',
  'آذر',
  'دی',
  'بهمن',
  'اسفند',
];

function two(value: number): string {
  return String(value).padStart(2, '0');
}

function parts(value: string) {
  return JALALI.exec(toLatinDigits(value).trim());
}

function jalaliMoment(year: number, month: number, day: number): Date {
  return parse(
    `${String(year).padStart(4, '0')}/${two(month)}/${two(day)}`,
    JALALI_PATTERN,
    new Date(0),
    UTC,
  );
}

export function jalaliDaysInMonth(year: number, month: number): number {
  return getDaysInMonth(jalaliMoment(year, month, 1), UTC);
}

export function currentJalaliDate(): [number, number, number] {
  const [year, month, day] = format(new Date(), JALALI_PATTERN, {
    in: tz(DISPLAY_TIME_ZONE),
  })
    .split('/')
    .map(Number);
  return [year!, month!, day!];
}

export function splitJalaliInput(value: string): [number, number, number, string] | null {
  const match = parts(value);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3]), match[4] ?? ''] : null;
}

export function displayJalaliInput(year: number, month: number, day: number, time = ''): string {
  return toPersianDigits(
    `${String(year).padStart(4, '0')}/${two(month)}/${two(day)}${time ? ` ${time}` : ''}`,
  );
}

export function toJalaliInput(value: string): string {
  const match = GREGORIAN.exec(value);
  if (!match) return '';
  const date = new Date(`${match[1]}T00:00:00Z`);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== match[1]) return '';
  return toPersianDigits(`${format(date, JALALI_PATTERN, UTC)}${match[2] ? ` ${match[2]}` : ''}`);
}

export function canonicalDateInput(value: string, withTime: boolean): string | null {
  const parsed = splitJalaliInput(value);
  if (!parsed) return null;
  const [year, month, day, time] = parsed;
  if (year < 1 || Boolean(time) !== withTime) return null;

  const date = jalaliMoment(year, month, day);
  if (!Number.isFinite(date.getTime())) return null;
  const isoDay = new Date(date.getTime()).toISOString().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(isoDay)) return null;
  if (!withTime) return isoDay;

  const [hour, minute, second] = time.split(':').map(Number);
  if (hour! > 23 || minute! > 59 || (second !== undefined && second > 59)) return null;
  const clock = [hour!, minute!, ...(second === undefined ? [] : [second])].map(two).join(':');
  return `${isoDay}T${clock}`;
}
