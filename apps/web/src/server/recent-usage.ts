import { z } from 'zod';

import { readFromGateway, type ReadResult } from './assets';
import { utcInstant } from './instant';
import type { WebSession } from './session';

const recentUsageSchema = z.object({
  items: z.array(
    z.object({
      id: z.string(),
      assetId: z.string(),
      periodStart: utcInstant,
      periodEnd: utcInstant,
      hours: z.string().nullable().prefault(null),
      kilometres: z.string().nullable().prefault(null),
      notes: z.string().nullable().prefault(null),
    }),
  ),
});

export type RecentUsage = z.infer<typeof recentUsageSchema>;

export function fetchRecentUsage(session: WebSession): Promise<ReadResult<RecentUsage>> {
  return readFromGateway(session, '/v1/usage-records?limit=12', recentUsageSchema);
}
