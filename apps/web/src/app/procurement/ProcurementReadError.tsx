'use client';

import { useRouter } from 'next/navigation';
import { ErrorState } from '@/ui';

export function ProcurementReadError({
  description,
  correlationId,
}: {
  description: string;
  correlationId: string;
}): React.JSX.Element {
  const router = useRouter();
  return (
    <ErrorState
      className="wrap-anywhere"
      description={description}
      correlationId={correlationId}
      onRetry={() => router.refresh()}
    />
  );
}
