import { Download } from 'lucide-react';
import { useState, type MouseEvent, type ReactElement } from 'react';

import { Button } from '@/ui';

export function ReviewedPlanDownload({
  contents,
  checkDownloadAction,
  onRefusal,
}: {
  contents: string;
  checkDownloadAction?: () => Promise<boolean>;
  onRefusal: () => void;
}): ReactElement {
  const [pending, setPending] = useState(false);

  async function download(event: MouseEvent<HTMLButtonElement>): Promise<void> {
    if (pending || !checkDownloadAction) return;
    const button = event.currentTarget;
    setPending(true);
    let confirmed = false;
    try {
      confirmed = (await checkDownloadAction()) === true;
    } catch {
      // An expired action or a network failure must also require fresh review.
    }
    // A changed draft, closed planner or new operator unmounts this keyed button.
    if (!button.isConnected) return;
    setPending(false);
    if (!confirmed) return onRefusal();
    const link = document.createElement('a');
    link.download = 'rasta-province-change.json';
    link.href = 'data:application/json;charset=utf-8,' + encodeURIComponent(contents);
    link.click();
  }

  return (
    <Button
      type="button"
      className="min-h-11"
      disabled={pending || !checkDownloadAction}
      aria-busy={pending}
      onClick={download}
    >
      <Download size={17} aria-hidden />
      {pending ? 'در حال بررسی دسترسی و تنظیمات…' : 'دریافت فایل طرح'}
    </Button>
  );
}
