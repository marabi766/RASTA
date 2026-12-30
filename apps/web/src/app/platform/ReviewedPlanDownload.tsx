import { Download } from 'lucide-react';
import { useLayoutEffect, useRef, useState, type MouseEvent, type ReactElement } from 'react';

import { Alert, Button } from '@/ui';

type Phase = 'ready' | 'pending' | 'interrupted';

export function ReviewedPlanDownload({
  contents,
  checkDownloadAction,
  onRefusal,
}: {
  contents: string;
  checkDownloadAction?: () => Promise<boolean>;
  onRefusal: () => void;
}): ReactElement {
  const [phase, setPhase] = useState<Phase>('ready');
  const active = useRef<symbol | null>(null);
  const pending = phase === 'pending';

  useLayoutEffect(() => {
    // A disconnected request can still resolve after the next check starts.
    function interrupt(): void {
      if (active.current === null) return;
      active.current = null;
      setPhase('interrupted');
    }

    window.addEventListener('offline', interrupt);
    return () => {
      window.removeEventListener('offline', interrupt);
      interrupt();
    };
  }, [contents, checkDownloadAction]);

  async function download(event: MouseEvent<HTMLButtonElement>): Promise<void> {
    if (active.current !== null || !checkDownloadAction) return;
    const button = event.currentTarget;
    const attempt = Symbol();
    active.current = attempt;
    setPhase('pending');
    let result: 'approved' | 'refused' | 'interrupted';
    try {
      result = (await checkDownloadAction()) === true ? 'approved' : 'refused';
    } catch {
      result = 'interrupted';
    }
    // A changed draft, closed planner or new operator unmounts this keyed button.
    if (active.current !== attempt || !button.isConnected) return;
    active.current = null;
    if (result === 'interrupted') return setPhase('interrupted');
    setPhase('ready');
    if (result === 'refused') return onRefusal();
    const link = document.createElement('a');
    link.download = 'rasta-province-change.json';
    link.href = 'data:application/json;charset=utf-8,' + encodeURIComponent(contents);
    link.click();
  }

  return (
    <>
      {phase === 'interrupted' && (
        <Alert tone="warning" title="بررسی دسترسی و تنظیمات ناتمام ماند.">
          پیش‌نویس شما در همین صفحه باقی است. برای دریافت فایل، بررسی را دوباره آغاز کنید.
        </Alert>
      )}
      <Button
        type="button"
        className="min-h-11"
        disabled={pending || !checkDownloadAction}
        aria-busy={pending}
        onClick={download}
      >
        <Download size={17} aria-hidden />
        {pending
          ? 'در حال بررسی دسترسی و تنظیمات…'
          : phase === 'interrupted'
            ? 'بررسی دوباره و دریافت فایل طرح'
            : 'دریافت فایل طرح'}
      </Button>
    </>
  );
}
