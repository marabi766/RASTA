'use client';

import { Minimize2, Presentation as Screen } from 'lucide-react';
import { useEffect, useState } from 'react';

import { Button } from '@/ui';

export function Presentation(): React.JSX.Element {
  const [active, setActive] = useState(false);
  useEffect(() => {
    if (!active) return;
    function leave(event: KeyboardEvent): void {
      if (event.key === 'Escape') setActive(false);
    }
    window.addEventListener('keydown', leave);
    return () => window.removeEventListener('keydown', leave);
  }, [active]);

  const Icon = active ? Minimize2 : Screen;
  return (
    <Button
      type="button"
      tone="secondary"
      data-present
      aria-pressed={active}
      onClick={() => setActive((value) => !value)}
    >
      <Icon aria-hidden size={17} /> {active ? 'خروج از ارائه' : 'نمای ارائه'}
    </Button>
  );
}
