'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';
import type { RfqDiscovery } from '@/server/rfqs';
import { Button, Identifier } from '@/ui';
import { formatCount } from '../ProcurementFacts';
import { rfqHref } from '../ProcurementLinks';
import { checkQuotationStatus, type QuotationStatus } from './quotation-status-actions';

type State = QuotationStatus | { kind: 'PENDING' };

export function QuotationStatusRefresh(): React.JSX.Element {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  return (
    <Button
      type="button"
      tone="secondary"
      disabled={pending}
      onClick={() => startTransition(() => router.refresh())}
    >
      {pending ? 'در حال بررسی وضعیت…' : 'به‌روزرسانی وضعیت پیشنهاد'}
    </Button>
  );
}

function description(state: State): string {
  switch (state.kind) {
    case 'PENDING':
      return 'در حال بررسی وضعیت پیشنهاد…';
    case 'SUBMITTED':
      return `پیشنهاد سازمان شما ثبت شده است (نسخه ${formatCount(state.revision)}).`;
    case 'WITHDRAWN':
      return 'انصراف سازمان شما از پیشنهاد ثبت شده است.';
    case 'ABSENT':
      return 'هنوز رسیدی برای سازمان شما یافت نشد. اگر پاسخ ارسال قبلی را نگرفته‌اید، نتیجه آن همچنان نامشخص است.';
    case 'UNAVAILABLE':
      return 'وضعیت پیشنهاد خوانده نشد. دوباره تلاش کنید.';
  }
}

export function QuotationStatusCheck({
  rfqId,
  context,
  origin,
  csrfToken,
}: {
  rfqId: string;
  context: string;
  origin: { status?: RfqDiscovery['status']; cursor?: string };
  csrfToken: string;
}): React.JSX.Element {
  const [state, setState] = useState<State | null>(null);
  const canInspect =
    state?.kind === 'SUBMITTED' || state?.kind === 'WITHDRAWN' || state?.kind === 'ABSENT';
  async function check(): Promise<void> {
    setState({ kind: 'PENDING' });
    try {
      setState(await checkQuotationStatus({ rfqId, context, csrfToken }));
    } catch {
      setState({ kind: 'UNAVAILABLE' });
    }
  }

  return (
    <div className="mt-2">
      <Button type="button" tone="secondary" disabled={state?.kind === 'PENDING'} onClick={check}>
        بررسی وضعیت پیشنهاد من
        <span className="sr-only">
          {' '}
          برای استعلام <Identifier>{rfqId}</Identifier>
        </span>
      </Button>
      <p role="status">{state && description(state)}</p>
      {canInspect && (
        <Link
          className="font-medium underline"
          prefetch={false}
          href={`${rfqHref(context, rfqId, 'SUPPLIER', origin)}&quotation=status#rfq-quotation`}
        >
          مشاهده آخرین وضعیت پیشنهاد در استعلام <Identifier>{rfqId}</Identifier>
        </Link>
      )}
    </div>
  );
}
