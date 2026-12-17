import Link from 'next/link';

import { formatJalaliDateTime, toPersianDigits } from '@/lib/format';
import type { AssetPage, ReadResult } from '@/server/assets';
import type { RecentUsage } from '@/server/recent-usage';
import {
  EmptyState,
  ErrorState,
  Identifier,
  IsolatedText,
  NoAccessState,
  Section,
  TableScroll,
} from '@/ui';

export function RecentUsageSection({
  result,
  assets,
}: {
  result: ReadResult<RecentUsage>;
  assets: ReadResult<AssetPage>;
}) {
  if (result.kind === 'UNAVAILABLE' || result.kind === 'MALFORMED') {
    return (
      <Section headingId="recent-usage" title="کارکردهای اخیر">
        <ErrorState description="سابقهٔ کارکرد بارگیری نشد." correlationId={result.correlationId} />
      </Section>
    );
  }
  if (result.kind !== 'OK') {
    return (
      <Section headingId="recent-usage" title="کارکردهای اخیر">
        <NoAccessState description="سابقهٔ کارکرد برای این حساب در دسترس نیست." />
      </Section>
    );
  }

  const assetNames = new Map(
    assets.kind === 'OK' ? assets.data.items.map((asset) => [asset.id, asset.name]) : [],
  );
  return (
    <Section headingId="recent-usage" title="کارکردهای اخیر">
      {result.data.items.length === 0 ? (
        <EmptyState title="کارکردی برای نمایش وجود ندارد" />
      ) : (
        <TableScroll label="جدول کارکردهای اخیر">
          <table className="w-full text-start text-sm">
            <thead>
              <tr className="border-b border-border text-content-muted">
                {['ماشین', 'شروع', 'پایان', 'ساعت کارکرد', 'مسافت (کیلومتر)', 'یادداشت'].map(
                  (label) => (
                    <th key={label} scope="col" className="p-3 text-start font-semibold">
                      {label}
                    </th>
                  ),
                )}
              </tr>
            </thead>
            <tbody>
              {result.data.items.map((record) => {
                const assetName = assetNames.get(record.assetId);
                return (
                  <tr key={record.id} className="border-b border-border">
                    <td className="p-3">
                      <Link
                        href={`/assets/${encodeURIComponent(record.assetId)}`}
                        className="text-accent-on-surface underline underline-offset-4"
                      >
                        {assetName ? (
                          <IsolatedText>{assetName}</IsolatedText>
                        ) : (
                          <Identifier>{record.assetId}</Identifier>
                        )}
                      </Link>
                    </td>
                    <td className="whitespace-nowrap p-3">
                      {formatJalaliDateTime(record.periodStart)}
                    </td>
                    <td className="whitespace-nowrap p-3">
                      {formatJalaliDateTime(record.periodEnd)}
                    </td>
                    <td className="p-3 tabular-nums">
                      {record.hours === null ? '—' : toPersianDigits(record.hours)}
                    </td>
                    <td className="p-3 tabular-nums">
                      {record.kilometres === null ? '—' : toPersianDigits(record.kilometres)}
                    </td>
                    <td className="min-w-40 wrap-anywhere p-3 text-content-muted">
                      {record.notes ? <IsolatedText>{record.notes}</IsolatedText> : '—'}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </TableScroll>
      )}
    </Section>
  );
}
