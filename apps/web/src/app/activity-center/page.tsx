import { Center } from './Center';

export const metadata = { title: 'مرکز اعلان‌ها | رستا' };

export default async function ActivityPage({
  searchParams,
}: {
  searchParams: Promise<{ error?: string }>;
}): Promise<React.JSX.Element> {
  const { error } = await searchParams;
  return <Center calendar={false} failed={error === 'state' || error === 'read'} />;
}
