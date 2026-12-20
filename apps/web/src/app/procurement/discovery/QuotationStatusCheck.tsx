'use client';

import { useState } from 'react';
import { Button, Identifier } from '@/ui';
import { formatCount } from '../ProcurementFacts';
import { checkQuotationStatus, type QuotationStatus } from './quotation-status-actions';

type State = QuotationStatus | { kind: 'PENDING' };

function description(state: State): string {
  switch (state.kind) {
    case 'PENDING':
      return 'در حال بررسی وضعیت پیشنهاد…';
    case 'SUBMITTED':
      return `پیشنهاد سازمان شما ثبت شده است (نسخه ${formatCount(state.revision)}).`;
    case 'WITHDRAWN':
      return 'انصراف سازمان شما از پیشنهاد ثبت شده است.';
    case 'ABSENT':
      return 'تاکنون پیشنهادی از سازمان شما ثبت نشده است.';
    case 'UNAVAILABLE':
      return 'وضعیت پیشنهاد خوانده نشد. دوباره تلاش کنید.';
  }
}

export function QuotationStatusCheck({
  rfqId,
  context,
  csrfToken,
}: {
  rfqId: string;
  context: string;
  csrfToken: string;
}): React.JSX.Element {
  const [state, setState] = useState<State | null>(null);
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
    </div>
  );
}
