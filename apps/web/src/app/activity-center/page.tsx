import { redirect } from 'next/navigation';

import { currentSession } from '@/server/current-session';
import { pageParams } from '@/server/page-context';

import { Center } from './Center';

export const metadata = { title: 'مرکز اعلان‌ها | رستا' };

export default async function ActivityPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}): Promise<React.JSX.Element> {
  const session = await currentSession();
  if (!session) redirect('/login');
  const { error, state, recheck } = await pageParams(session, searchParams);
  return (
    <Center
      session={session}
      calendar={false}
      unreadOnly={state === 'UNREAD'}
      failure={error === 'denied' || error === 'state' || error === 'read' ? error : undefined}
      recheck={error === undefined && typeof recheck === 'string' ? recheck : undefined}
    />
  );
}
