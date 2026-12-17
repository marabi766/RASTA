'use server';

import { recordAggregationSetting, type SettingResult } from '@/server/aggregation-settings';
import { currentSession, missingSessionReason } from '@/server/current-session';
import { isUnresolvedState } from '@/server/unconfirmed-retry';

const CORRELATION_ID = /^[A-Za-z0-9._:-]{1,128}$/u;

export async function submitAggregationSetting(
  previous: Extract<SettingResult, { kind: 'UNCONFIRMED' }> | null,
  form: FormData,
): Promise<SettingResult> {
  const retrying = isUnresolvedState(previous);
  const first =
    retrying &&
    typeof previous?.correlationId === 'string' &&
    CORRELATION_ID.test(previous.correlationId)
      ? previous.correlationId
      : '-';
  const unknown = { kind: 'UNCONFIRMED', correlationId: first } as const;
  try {
    const session = await currentSession();
    const result: SettingResult = session
      ? await recordAggregationSetting(session, form, previous?.digest)
      : { kind: 'REFUSED', reason: await missingSessionReason() };
    // A refused retry says nothing about whether the first attempt committed.
    if (!retrying || result.kind === 'CONFIRMED') return result;
    if (result.kind !== 'UNCONFIRMED') return unknown;
    return first === '-' ? result : { ...result, correlationId: first };
  } catch {
    return unknown;
  }
}
