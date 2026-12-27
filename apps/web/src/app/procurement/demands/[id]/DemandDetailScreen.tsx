import { Fact, formatCount } from '../../ProcurementFacts';
import { AggregationSection } from '../../AggregationSection';

import {
  Alert,
  ButtonLink,
  EmptyState,
  ErrorState,
  Identifier,
  IsolatedText,
  NoAccessState,
  Section,
  StatusBadge,
} from '@/ui';
import { DEMAND_NOTICE_TEXT, type DemandNotice } from '@/lib/demand-commands';
import { formatJalaliDateTime, toPersianDigits } from '@/lib/format';
import { demandStatusLabel } from '@/lib/labels';
import type { AggregationRecord, DemandRecord, ReadResult } from '@/server/demands';
import type { WithdrawalFields } from '@/server/demand-withdrawal';
import { WithdrawalForm } from './WithdrawalForm';

/**
 * One demand (`/procurement/demands/[id]`): its status and what it carries, and
 * the aggregation window it joined, with withdrawal when the server permits it.
 *
 * Another organization's demand answers 404 from the service — and the read
 * module answers it so too for any record that does not name this session's
 * organization — and is shown in the same words as an id that does not exist.
 */

export interface DemandDetailScreenProps {
  readonly context: string;
  readonly result: ReadResult<DemandRecord>;
  readonly retryHref?: string;
  readonly allowBuyerRfq?: boolean;
  /** Null when the window was not requested for the active organization. */
  readonly aggregation: ReadResult<AggregationRecord> | null;
  readonly withdrawal?: WithdrawalFields | null;
  /** From a flash the server signed for this session and this demand only. */
  readonly notice?: DemandNotice;
}

export function DemandDetailScreen({
  result,
  retryHref,
  aggregation,
  withdrawal,
  allowBuyerRfq = false,
  notice,
  context,
}: DemandDetailScreenProps): React.JSX.Element {
  if (result.kind === 'FORBIDDEN') {
    return <NoAccessState description="نیازهای این سازمان برای نقش شما در دسترس نیست." />;
  }
  if (result.kind === 'NOT_FOUND') {
    return (
      <EmptyState
        title="این نیاز پیدا نشد"
        description="شناسه اشتباه است یا نیاز در سازمان فعال شما نیست."
      />
    );
  }
  if (result.kind === 'UNAVAILABLE' || result.kind === 'MALFORMED') {
    return (
      <div className="flex flex-col items-center gap-3">
        <ErrorState
          className="w-full wrap-anywhere"
          title="جزئیات نیاز خوانده نشد"
          description="وضعیت نیاز از روی این صفحه مشخص نیست."
          correlationId={result.correlationId}
        />
        {retryHref && (
          <ButtonLink tone="secondary" href={retryHref}>
            تلاش دوباره برای خواندن نیاز
          </ButtonLink>
        )}
      </div>
    );
  }

  const demand = result.data;
  return (
    <div className="flex flex-col gap-4">
      {notice ? <Alert tone="success">{DEMAND_NOTICE_TEXT[notice]}</Alert> : null}
      <Section headingId="demand" title="نیاز">
        <dl className="grid gap-4 sm:grid-cols-2">
          <Fact label="وضعیت">
            <StatusBadge status={demand.status} label={demandStatusLabel(demand.status)} />
          </Fact>
          <Fact label="شناسه">
            <Identifier>{demand.id}</Identifier>
          </Fact>
          <Fact label="کالا">
            <Identifier>{demand.productId}</Identifier>
          </Fact>
          <Fact label="مقدار درخواستی شما">{formatCount(demand.quantity)} واحد پایه کالا</Fact>
          <Fact label="ثبت در">{formatJalaliDateTime(demand.submittedAt)}</Fact>
          <Fact label="نسخه">{toPersianDigits(String(demand.version))}</Fact>
          <Fact label="یادداشت">
            {demand.note === null ? 'ندارد' : <IsolatedText>{demand.note}</IsolatedText>}
          </Fact>
          {demand.withdrawnAt === null ? null : (
            <Fact label="پس گرفته در">{formatJalaliDateTime(demand.withdrawnAt)}</Fact>
          )}
          {demand.withdrawReason === null ? null : (
            <Fact label="دلیل پس گرفتن">
              <IsolatedText>{demand.withdrawReason}</IsolatedText>
            </Fact>
          )}
        </dl>
      </Section>
      <AggregationSection
        allowBuyerRfq={allowBuyerRfq}
        result={aggregation}
        context={context}
        embedded
      />
      {withdrawal && (
        <Section headingId="withdraw" title="پس گرفتن نیاز">
          <WithdrawalForm key={withdrawal.baseline} {...withdrawal} />
        </Section>
      )}
    </div>
  );
}
