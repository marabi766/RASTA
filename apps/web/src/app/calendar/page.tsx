import { z } from 'zod';

import { canonicalDateInput } from '@/lib/format/jalali-input';

import type { JalaliDay } from '../activity-center/Agenda';
import { Center } from '../activity-center/Center';

export const metadata = { title: 'تقویم شمسی | رستا' };

const selection = z
  .string()
  .regex(/^\d{4}-\d{2}(-\d{2})?$/)
  .refine((value) => canonicalDateInput(value.length === 7 ? value + '-01' : value, false))
  .transform((value): JalaliDay => {
    const [year, month, day = 0] = value.split('-').map(Number);
    return [year!, month!, day];
  });

export default async function CalendarPage({
  searchParams,
}: {
  searchParams: Promise<{ state?: string | string[]; date?: string | string[] }>;
}): Promise<React.JSX.Element> {
  const { state, date } = await searchParams;
  const parsed = selection.safeParse(date);
  return <Center calendar unreadOnly={state === 'UNREAD'} initialDate={parsed.data} />;
}
