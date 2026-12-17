import { createHmac, timingSafeEqual } from 'node:crypto';
import { ID_PREFIXES, ULID_REGEX, plainText, prefixedIdSchema } from '@rasta/contracts';
import { z } from 'zod';

import {
  DEMAND_INVALID_MESSAGE,
  DEMAND_REFUSAL_MESSAGES,
  KEY_REUSED_MESSAGE,
  MAX_QUANTITY,
  PRODUCT_ID_PATTERN,
  type DemandBody,
  type DemandField,
} from '@/lib/demand-commands';

import type { DemandRecord } from './demands';
import type { WebServerEnv } from './env';
import { utcInstant } from './instant';
import { tokenPerson } from './realm-roles';
import type { WebSession } from './session';
import { actingOrganizationId } from './session-organization';
import { isProvenRefusal, writeThroughGateway, type FieldMapping, type WriteResult } from './write';

const MIN_REASON_LENGTH = 8;
const MAX_REASON_LENGTH = 500;
export const demandReasonSchema = plainText().refine((value) => {
  const length = Array.from(value).length;
  return !value.includes('\0') && length >= MIN_REASON_LENGTH && length <= MAX_REASON_LENGTH;
});

/**
 * Submitting a demand through the gateway (EXP-004, COM-007;
 * `POST /v1/demand-requests`). The form's schema says what a person may type
 * and in what words a mistake is said; procurement-service decides what is true.
 *
 * ## A key, and so a retry — inside a deadline
 *
 * The endpoint **requires** an `Idempotency-Key` (8–255 characters): the same
 * key with the same body from the same person answers the stored first response
 * and does nothing again; another body or person under it is `409
 * IDEMPOTENCY_KEY_REUSED`; a duplicate still running is `409 CONFLICT` with
 * `Retry-After`. The key is the form's submission id, and it is sent only inside
 * the deadline the page signed (`demand-replay.ts`) — and WITH that deadline, as
 * `Idempotency-Replay-Deadline` (FU-156, PM decision D-125): procurement-service
 * refuses the request on its own clock once it has passed (`409
 * REPLAY_WINDOW_CLOSED`, nothing executed), so no pause between this portal's
 * check and the service's claim can execute it after the key was forgotten
 * (PR-830 r1 F2). The portal's margin stays as a second guard.
 */

/** Never on either side, whatever the configuration says (procurement-service `access.ts`). */
const REFUSED_ROLES: readonly string[] = ['AUDITOR', 'SYSTEM_ADMIN'];

export function hasProcurementRole(
  roles: readonly string[] | null,
  grants: readonly string[],
): boolean {
  if (roles === null || roles.some((role) => REFUSED_ROLES.includes(role))) return false;
  return roles.some((role) => grants.includes(role));
}

/**
 * Whether the demand screens and form are worth drawing: a role
 * `WEB_PROCUREMENT_DEMAND_ROLES` names (mirroring `PROCUREMENT_DEMAND_ROLES`),
 * none the service refuses, and — `roles` being `sessionWriteRoles` — an
 * organization to be the buyer. **UX, not access control**: the service decides
 * on every request; `null` (roles unreadable) draws nothing.
 */
export function canUseDemands(
  roles: readonly string[] | null,
  env: Pick<WebServerEnv, 'WEB_PROCUREMENT_DEMAND_ROLES'>,
): boolean {
  return hasProcurementRole(roles, env.WEB_PROCUREMENT_DEMAND_ROLES);
}

export const DEMAND_FIELD_MAPPING: FieldMapping<DemandField> = {
  paths: { productId: 'productId', quantity: 'quantity', note: 'note' },
  byDetailCode: DEMAND_REFUSAL_MESSAGES,
  byCode: { IDEMPOTENCY_KEY_REUSED: KEY_REUSED_MESSAGE },
  // Never the service's own sentence: a text field could echo what was typed.
  fallback: DEMAND_INVALID_MESSAGE,
};

/**
 * Whether a failed write is **proven** not to have written anything: the shared
 * writer's one rule ({@link isProvenRefusal}: a `4xx` whose documented code is
 * answered with its own status; procurement-service refuses before the demand
 * is written — `AGGREGATION_DEMAND_LIMIT_REACHED` may still commit the window's
 * EXTEND end, never the demand, and releases the key). Everything else — a
 * `5xx` (a post-commit read can fail; the gateway's `503` can follow an upstream
 * reset after the commit), a timeout, a reset, a `4xx` without a documented code
 * (a proxy's page proves nothing) — is unconfirmed. It proves only that THIS
 * attempt did nothing: a retry's refusal says nothing about the earlier one.
 */
export function provenUnwritten(status: number, code: string | undefined): boolean {
  return isProvenRefusal(status, code);
}

// A replay returns the original creation snapshot, even after a later withdrawal.
// Only a matching snapshot may release the submission key.
const AGGREGATION_PREFIX = 'AGG_';
export const demandReceiptTag = z.string().regex(/^[0-9a-f]{64}$/);

const creationSchema = z.strictObject({
  id: prefixedIdSchema(ID_PREFIXES.demandRequest),
  organizationId: z.string(),
  productId: z.string().regex(PRODUCT_ID_PATTERN),
  quantity: z.number().int().min(1).max(MAX_QUANTITY),
  note: z.string().nullable(),
  aggregationId: z
    .string()
    .startsWith(AGGREGATION_PREFIX)
    .refine((id) => ULID_REGEX.test(id.slice(AGGREGATION_PREFIX.length))),
  status: z.literal('SUBMITTED'),
  submittedAt: utcInstant,
  withdrawnAt: z.null(),
  withdrawReason: z.null(),
  version: z.literal(1),
  receiptTag: demandReceiptTag,
});

// Mirror procurement's demand/receipt-tag.ts. A replay uses the current bearer
// and the original submission key, even when the buyer has refreshed the token.
export function matchesDemandReceipt(
  session: WebSession,
  submissionId: string,
  view: DemandRecord & { receiptTag: string },
  withdrawal?: { id: string; expectedVersion: number; reason: string },
): boolean {
  const actor = tokenPerson(session.accessToken);
  if (!actor?.platformUser || !actor.actorId || !session.subject) return false;
  const key = createHmac('sha256', session.accessToken)
    .update(withdrawal ? 'demand-withdrawal-receipt:v1' : 'demand-submission-receipt:v1')
    .digest();
  const tuple = [
    actor.actorId,
    session.subject,
    view.organizationId,
    submissionId,
    ...(withdrawal ? [withdrawal.id, withdrawal.expectedVersion, withdrawal.reason] : []),
    view.id,
    view.productId,
    view.quantity,
    view.note,
    view.aggregationId,
    view.status,
    view.submittedAt,
    view.withdrawnAt,
    view.withdrawReason,
    view.version,
  ];
  const expected = createHmac('sha256', key).update(JSON.stringify(tuple)).digest();
  const received = Buffer.from(view.receiptTag, 'hex');
  return received.length === expected.length && timingSafeEqual(received, expected);
}

export type WrittenDemand = Pick<z.infer<typeof creationSchema>, 'id'>;

export const submitDemand = (
  session: WebSession,
  body: DemandBody,
  submissionId: string,
  replayDeadline: number,
  fetchImpl?: typeof fetch,
): Promise<WriteResult<WrittenDemand, DemandField>> =>
  writeThroughGateway(session, {
    path: '/v1/demand-requests',
    body,
    submissionId,
    replayDeadline,
    schema: creationSchema
      .refine(
        (view) =>
          view.organizationId === actingOrganizationId(session) &&
          view.productId === body.productId &&
          view.quantity === body.quantity &&
          view.note === (body.note ?? null) &&
          matchesDemandReceipt(session, submissionId, view),
      )
      .transform(({ id }) => ({ id })),
    mapping: DEMAND_FIELD_MAPPING,
    fetchImpl,
  });
