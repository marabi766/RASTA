import { createHash } from 'node:crypto';

// Both processed_event and notification_intent use globally unique VARCHAR(64) keys.
const SOURCE_EVENT_ID_LIMIT = 64;

/**
 * Keep the original ULID for tracing. The opaque suffix distinguishes tenants
 * even when a replay changes the order of the validated invitation list.
 */
export function organizationReceiptId(
  eventId: string,
  ruleKey: string,
  organizationId: string,
): string {
  const suffix = createHash('sha256')
    .update(JSON.stringify([eventId, ruleKey, organizationId]))
    .digest('base64url');
  return `${eventId}:${suffix}`.slice(0, SOURCE_EVENT_ID_LIMIT);
}
