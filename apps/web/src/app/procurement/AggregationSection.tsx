import Link from 'next/link';
import type { ReactNode } from 'react';
import {
  EmptyState,
  ErrorState,
  Identifier,
  IsolatedText,
  NoAccessState,
  Section,
  StatusBadge,
} from '@/ui';
import { formatJalaliDateTime, toPersianDigits } from '@/lib/format';
import { aggregationStatusLabel, shortfallPolicyLabel } from '@/lib/labels';
import { ownText } from '@/lib/own-key';
import type { AggregationRecord, ReadResult } from '@/server/demands';
import { AggregationLink, rfqHref } from './ProcurementLinks';

const progress: Record<AggregationRecord['status'], string> = {
  OPEN: 'نتیجه پس از پایان پنجره ثبت می‌شود. رسیدن به آستانه به‌تنهایی به معنای صدور استعلام نیست.',
  READY: 'پنجره بسته شده و تجمیع آماده صدور استعلام است.',
  RFQ_ISSUED: 'برای این تجمیع استعلام صادر شده است. وضعیت آن را در صفحه استعلام ببینید.',
  REFERRED: 'پنجره بدون رسیدن به آستانه پایان یافته و نیازهای آن ارجاع شده‌اند.',
  LAPSED: 'پنجره بدون صدور استعلام پایان یافته است.',
  CANCELLED: 'تجمیع پیش از صدور استعلام لغو شده است.',
};

export function Fact({
  label,
  children,
}: {
  label: string;
  children: ReactNode;
}): React.JSX.Element {
  return (
    <div className="flex flex-col gap-1">
      <dt className="text-sm text-content-muted">{label}</dt>
      <dd>{children}</dd>
    </div>
  );
}

const count = (value: number): string => toPersianDigits(String(value));

export function AggregationSection({
  result,
  context,
  embedded = false,
}: {
  result: ReadResult<AggregationRecord> | null;
  context: string;
  embedded?: boolean;
}): React.JSX.Element | null {
  if (result === null) return null;
  if (result.kind !== 'OK') {
    return (
      <Section headingId="aggregation" title="پنجره تجمیع">
        {result.kind === 'UNAVAILABLE' || result.kind === 'MALFORMED' ? (
          <ErrorState
            description={
              embedded
                ? 'پنجره تجمیع این نیاز خوانده نشد. کمی بعد دوباره تلاش کنید.'
                : 'پنجره تجمیع خوانده نشد. کمی بعد دوباره تلاش کنید.'
            }
            correlationId={result.correlationId}
          />
        ) : result.kind === 'FORBIDDEN' ? (
          <NoAccessState description="مشاهده پنجره تجمیع برای نقش شما مجاز نیست." />
        ) : (
          <EmptyState
            title="پنجره تجمیع یافت نشد"
            description="این پنجره در سازمان فعال وجود ندارد یا در دسترس نیست."
          />
        )}
      </Section>
    );
  }

  const window = result.data;
  return (
    <Section
      headingId="aggregation"
      title="پنجره تجمیع"
      description={ownText(progress, window.status)}
    >
      <dl className="grid gap-4 sm:grid-cols-2">
        <Fact label="وضعیت">
          <StatusBadge status={window.status} label={aggregationStatusLabel(window.status)} />
        </Fact>
        <Fact label="شناسه">
          {embedded ? <AggregationLink id={window.id} /> : <Identifier>{window.id}</Identifier>}
        </Fact>
        <Fact label="کالا">
          <Identifier>{window.productId}</Identifier>
        </Fact>
        <Fact label="باز شده در">{formatJalaliDateTime(window.openedAt)}</Fact>
        <Fact label="پایان پنجره (نیاز از این لحظه به بعد نمی‌پیوندد)">
          {formatJalaliDateTime(window.closesAt)}
        </Fact>
        <Fact label="جمع مقدار نیازهای زنده">{count(window.totalQuantity)}</Fact>
        <Fact label="شمار نیازهای زنده">{count(window.demandCount)}</Fact>
        <Fact label="آستانه">{count(window.setting.minQuantity)}</Fact>
        {window.status === 'OPEN' && window.demandCount > 0 ? (
          <Fact label="مقدار باقی‌مانده تا آستانه">
            {count(Math.max(0, window.setting.minQuantity - window.totalQuantity))}
          </Fact>
        ) : null}
        <Fact label="سیاست کمبود مقدار در پایان پنجره">
          {shortfallPolicyLabel(window.setting.shortfallPolicy)}
        </Fact>
        <Fact label="طول پنجره (ساعت)">{count(window.setting.windowHours)}</Fact>
        <Fact label="نسخه تنظیمات هنگام آغاز">
          {window.setting.settingVersion === null
            ? 'پیش‌فرض سامانه'
            : count(window.setting.settingVersion)}
        </Fact>
        <Fact label="شمار تمدیدها">{count(window.extensionCount)}</Fact>
        {window.closedAt === null ? null : (
          <Fact label="پایان یافته در">{formatJalaliDateTime(window.closedAt)}</Fact>
        )}
        {window.cancelledAt === null ? null : (
          <Fact label="لغو شده در">{formatJalaliDateTime(window.cancelledAt)}</Fact>
        )}
        {!embedded || window.cancelReason === null ? null : (
          <Fact label="دلیل لغو">
            <IsolatedText>{window.cancelReason}</IsolatedText>
          </Fact>
        )}
        {window.rfqId === null ? null : (
          <Fact label="استعلام">
            <Link className="underline" href={rfqHref(context, window.rfqId, 'BUYER')}>
              مشاهده استعلام <Identifier>{window.rfqId}</Identifier>
            </Link>
          </Fact>
        )}
      </dl>
    </Section>
  );
}
