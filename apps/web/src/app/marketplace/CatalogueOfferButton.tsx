'use client';

import type { ReactElement, ReactNode } from 'react';
import { Button } from '@/ui';
import {
  saveSortedChoice,
  type CataloguePick,
  type SortChoice,
} from './[productId]/offer-sort-choice';

export function CatalogueOfferButton({
  pick,
  choice,
  children,
}: {
  pick: CataloguePick;
  choice: SortChoice;
  children: ReactNode;
}): ReactElement {
  return (
    <Button
      type="submit"
      name="pick"
      value={pick}
      tone="secondary"
      onClick={() => saveSortedChoice(choice)}
    >
      {children}
    </Button>
  );
}
