import { redirect } from 'next/navigation';
import { z } from 'zod';

import { canonicalDateInput } from '@/lib/format/jalali-input';
import { currentSession } from '@/server/current-session';
import { pageParams } from '@/server/page-context';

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
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}): Promise<React.JSX.Element> {
  const session = await currentSession();
  if (!session) redirect('/login');
  const { state, date } = await pageParams(session, searchParams);
  const parsed = selection.safeParse(date);
  return (
    <Center session={session} calendar unreadOnly={state === 'UNREAD'} initialDate={parsed.data} />
  );
}
