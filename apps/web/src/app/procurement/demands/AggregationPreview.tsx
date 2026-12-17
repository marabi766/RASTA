import { useCallback, useSyncExternalStore } from 'react';

import { MAX_QUANTITY, demandFormSchema } from '@/lib/demand-commands';
import { toLatinDigits } from '@/lib/format';
import { Alert, Button } from '@/ui';
import { Fact, formatCount, ProcurementTime } from '../ProcurementFacts';

export interface AggregationSnapshot {
  readonly productId: string;
  readonly totalQuantity: number;
  readonly minQuantity: number;
  readonly closesAt: string;
}

// A configured window can outlast the browser's signed 32-bit timer delay.
const MAX_TIMER_MS = 2_147_483_647;

function useWindowOpen(closesAt: string): boolean {
  const deadline = Date.parse(closesAt);
  const subscribe = useCallback(
    (notify: () => void) => {
      let timer: ReturnType<typeof setTimeout>;
      function check(): void {
        const remaining = deadline - Date.now();
        if (remaining > 0) timer = setTimeout(check, Math.min(remaining, MAX_TIMER_MS));
        else notify();
      }
      check();
      return () => clearTimeout(timer);
    },
    [deadline],
  );

  // The server already checked the window. Recheck at hydration, on edits
  // (even in a throttled tab), and when the exclusive deadline arrives.
  return useSyncExternalStore(
    subscribe,
    () => Date.now() < deadline,
    () => true,
  );
}

function projection(snapshot: AggregationSnapshot, quantity: string): React.JSX.Element | null {
  const parsed = demandFormSchema.safeParse({
    productId: snapshot.productId,
    quantity: toLatinDigits(quantity).trim(),
    note: '',
  });
  if (!parsed.success) return null;
  const total = snapshot.totalQuantity + parsed.data.quantity;
  if (total > MAX_QUANTITY) {
    return (
      <p>با این مقدار، جمع نیازها از سقف مجاز پنجره ({formatCount(MAX_QUANTITY)}) بیشتر می‌شود.</p>
    );
  }
  return (
    <dl className="grid gap-3 sm:grid-cols-2">
      <Fact label="جمع برآوردی با نیاز شما">{formatCount(total)}</Fact>
      <Fact label="مقدار باقی‌مانده تا آستانه">
        {formatCount(Math.max(0, snapshot.minQuantity - total))}
      </Fact>
    </dl>
  );
}

export function AggregationPreview({
  snapshot,
  productId,
  quantity,
  onFill,
}: {
  snapshot: AggregationSnapshot;
  productId: string;
  quantity: string;
  onFill: (form: HTMLFormElement, amount: number) => void;
}): React.JSX.Element | null {
  const open = useWindowOpen(snapshot.closesAt);
  if (productId !== snapshot.productId) return null;
  if (!open) {
    return (
      <Alert tone="warning">
        مهلت این پنجره گذشته است. برای بررسی وضعیت تجمیع، صفحه را تازه کنید.
      </Alert>
    );
  }

  // Replace the draft with the snapshot shortfall, regardless of earlier edits.
  const shortfall = snapshot.minQuantity - snapshot.totalQuantity;
  return (
    <section aria-label="برآورد تجمیع" className="grid gap-3 rounded-lg border border-border p-3">
      <dl className="grid gap-3 sm:grid-cols-3">
        <Fact label="جمع هنگام بارگذاری">{formatCount(snapshot.totalQuantity)}</Fact>
        <Fact label="آستانه">{formatCount(snapshot.minQuantity)}</Fact>
        <Fact label="پایان پنجره به وقت تهران">
          <ProcurementTime value={snapshot.closesAt} />
        </Fact>
      </dl>
      {shortfall > 0 && (
        <Button
          type="button"
          tone="secondary"
          className="justify-self-start"
          onClick={({ currentTarget }) => {
            // A background tab may still show the button after the deadline.
            if (currentTarget.form && Date.now() < Date.parse(snapshot.closesAt)) {
              onFill(currentTarget.form, shortfall);
            }
          }}
        >
          درج مقدار باقی‌مانده تا آستانه ({formatCount(shortfall)})
        </Button>
      )}
      <div role="status" aria-atomic="true">
        {projection(snapshot, quantity)}
      </div>
      <p className="text-sm text-content-muted">
        جمع نیازها ممکن است تغییر کند. رسیدن به آستانه در این برآورد، نیاز را ثبت نمی‌کند و استعلامی
        صادر نمی‌شود.
      </p>
    </section>
  );
}
