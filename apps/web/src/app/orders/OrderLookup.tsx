'use client';

import { useState } from 'react';
import { z } from 'zod';

import { contextHref, type InContext } from '@/lib/page-context';
import type { OrderListQuery } from '@/server/orders';
import { Button, ButtonLink, Field, controlClassName } from '@/ui';

// Marketplace order IDs follow the same ORD_ + ULID contract as return requests.
const exactOrderId = z
  .string()
  .trim()
  .regex(/^ORD_[0-9A-HJKMNP-TV-Z]{26}$/);
const OPEN_ORDER = 'مشاهدهٔ سفارش';

export function OrderLookup({ query }: { query: InContext<OrderListQuery> }): React.JSX.Element {
  const [value, setValue] = useState('');
  const [showError, setShowError] = useState(false);
  const { context, ...queue } = query;
  const id = exactOrderId.safeParse(value);
  const href = id.success
    ? contextHref(context, `/orders/${encodeURIComponent(id.data)}`, queue)
    : undefined;

  return (
    <div className="my-4 flex flex-wrap items-start gap-2">
      <Field
        className="w-full max-w-sm"
        label="شناسهٔ سفارش"
        hint={
          <>
            شناسهٔ کامل سفارش را با پیشوند <bdi dir="ltr">ORD_</bdi> وارد کنید.
          </>
        }
        error={showError && !href ? 'شناسهٔ سفارش معتبر نیست.' : undefined}
      >
        {(control) => (
          <input
            {...control}
            className={controlClassName}
            dir="ltr"
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            value={value}
            onChange={(event) => {
              setValue(event.target.value);
              setShowError(false);
            }}
            onBlur={() => setShowError(value.length > 0)}
            onKeyDown={(event) => {
              if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
              event.preventDefault();
              if (href) window.location.assign(href);
              else setShowError(true);
            }}
          />
        )}
      </Field>
      {href ? (
        <ButtonLink className="sm:mt-6" href={href}>
          {OPEN_ORDER}
        </ButtonLink>
      ) : (
        <Button className="sm:mt-6" type="button" onClick={() => setShowError(true)}>
          {OPEN_ORDER}
        </Button>
      )}
    </div>
  );
}
