'use client';

import { useState } from 'react';
import { Button } from '@/ui';

export function CopyReversalReference({
  reversalId,
}: {
  readonly reversalId: string;
}): React.JSX.Element {
  const [copy, setCopy] = useState<'idle' | 'copying' | 'copied' | 'manual'>('idle');

  async function copyReference(): Promise<void> {
    setCopy('copying');
    try {
      await navigator.clipboard.writeText(reversalId);
      setCopy('copied');
    } catch {
      setCopy('manual');
    }
  }

  return (
    <>
      <Button type="button" tone="quiet" disabled={copy === 'copying'} onClick={copyReference}>
        کپی شناسهٔ برگشت تسویه
      </Button>
      <span role="status" className="basis-full text-sm text-content-muted">
        {copy === 'copying' && 'در حال کپی…'}
        {copy === 'copied' && 'شناسهٔ برگشت تسویه کپی شد.'}
        {copy === 'manual' && 'کپی خودکار انجام نشد. شناسه را انتخاب و دستی کپی کنید.'}
      </span>
    </>
  );
}
