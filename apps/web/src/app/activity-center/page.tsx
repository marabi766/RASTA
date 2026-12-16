import { Center } from './Center';

export const metadata = { title: 'مرکز اعلان‌ها | رستا' };

export default async function ActivityPage({
  searchParams,
}: {
  searchParams: Promise<{ error?: string | string[]; state?: string | string[] }>;
}): Promise<React.JSX.Element> {
  const { error, state } = await searchParams;
  return (
    <Center
      calendar={false}
      unreadOnly={state === 'UNREAD'}
      failed={error === 'state' || error === 'read'}
    />
  );
}
