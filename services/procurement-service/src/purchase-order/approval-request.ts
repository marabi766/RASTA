import { HttpStatus } from '@nestjs/common';
import { currentActor, getContext, RastaError } from '@rasta/nest-common';
import { isDeepStrictEqual } from 'node:util';
import { ulid } from 'ulid';
import type { ProcurementAccess } from '../access/access';
import { type ProcurementEnv, rfqEnabled } from '../config/env';
import type { ExtendedPrismaClient, PrismaService } from '../prisma/prisma.service';
import type { PolicySnapshot } from '../policy/policy.state-machine';
import { assertFreshMemberships, type OpeningMemberships } from '../rfq/opening-memberships.client';
import { openingId } from '../rfq/opening.dto';
import { qualificationResultSchema } from '../rfq/qualification.dto';
import type { RfqRepository } from '../rfq/rfq.repository';
import type { DatabaseClock } from '../shared/clock';
import {
  completedTargetToken,
  type IdempotencyStore,
  type IdempotentRequest,
} from '../shared/idempotency';
import type { ApprovalTerms } from './approval-terms';
import { selectionSchema } from './selection';

export interface ApprovalRequestPreview {
  readonly terms: ApprovalTerms;
  readonly policy: PolicySnapshot;
  readonly steps: PolicySnapshot['steps'];
}

export type ApprovalReceipt = Readonly<{ approvalId: string }>;
type Replay = Readonly<{ stored: unknown; targetId: string | undefined }>;

export const approvalRequestSchema = selectionSchema.extend({
  expectedRevision: qualificationResultSchema.shape.revision,
});

const APPROVAL_ID = /^POA_[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
// The original command's namespace in requestBuyerApproval, never the lookup route.
export const APPROVAL_ENDPOINT = 'POST /v1/rfqs/{id}/purchase-order';

interface ReceiptDependencies {
  readonly env: ProcurementEnv;
  readonly access: ProcurementAccess;
  readonly repository: Pick<RfqRepository, 'findRfq'>;
  readonly memberships: Pick<OpeningMemberships, 'read'>;
  readonly clock: Pick<DatabaseClock, 'now'>;
  readonly prisma: Pick<PrismaService, 'client'>;
  readonly store: Pick<IdempotencyStore, 'hash'>;
}

/** Recover evidence of submission only. Never claim a key, open a bid or advance a round. */
export async function recoverApprovalReceipt(
  { env, access, repository, memberships, clock, prisma, store }: ReceiptDependencies,
  rfqId: string,
  command: unknown,
  { key, replayDeadlineMs }: IdempotentRequest,
): Promise<ApprovalReceipt> {
  if (!rfqEnabled(env.RASTA_PROVINCE_PROFILE)) throw RastaError.forbidden('RFQ is disabled');
  access.assertProcurementEnabled();
  const caller = access.assertRfqCaller();
  const { organizationId } = caller;
  const actor = currentActor({ requirePlatformUserId: true });
  const parsed = approvalRequestSchema.safeParse(command);
  if (!openingId.safeParse(rfqId).success || !parsed.success) throw RastaError.validation([]);
  const rfq = await repository.findRfq(rfqId);
  if (!rfq || rfq.organizationId !== organizationId || rfq.id !== rfqId)
    throw RastaError.notFound('PurchaseOrderApproval');

  function authorize(roles: readonly string[]): void {
    access.assertRfqBuyerRole({ organizationId, roles }, 'command');
    access.assertRfqBuyerRole({ organizationId, roles }, 'read');
    if (
      roles.includes('UNION_ADMIN') ||
      !env.PROCUREMENT_RFQ_OPEN_ROLES.some((role) => roles.includes(role))
    )
      throw RastaError.forbidden('RFQ opening role required');
  }
  authorize(caller.roles);
  const live = await memberships.read(actor.userId).catch(() => {
    throw RastaError.upstreamUnavailable('identity-service');
  });
  authorize(live.memberships.find((m) => m.organizationId === organizationId)?.roles ?? []);
  const checkWindow = async (): Promise<Date> => {
    const now = await clock.now(prisma.client);
    assertFreshMemberships(live.asOf, now, env);
    if (replayDeadlineMs !== undefined && now.getTime() > replayDeadlineMs)
      throw new RastaError('REPLAY_WINDOW_CLOSED', 'The time allowed for this request has passed');
    return now;
  };
  await checkWindow();
  const hash = store.hash({ rfqId, actor, command: parsed.data });
  // As in selection, even a withdrawn bid disqualifies a supplier-side member.
  const organizations = [
    ...new Set([...getContext().organizationIds, ...live.memberships.map((m) => m.organizationId)]),
  ];
  const rows = await prisma.client.$queryRaw<{ id: string; token: string; expiresAt: Date }[]>`
    SELECT a.id, k.claim_token AS token, k.expires_at AS "expiresAt"
    FROM idempotency_key k
    JOIN purchase_order_approval_request a ON a.organization_id = k.organization_id
      AND k.response_body = jsonb_build_object('approvalId', a.id)
    WHERE k.organization_id = ${organizationId} AND k.endpoint = ${APPROVAL_ENDPOINT}
      AND k.key = ${key} AND k.request_hash = ${hash}
      AND k.state = 'COMPLETED' AND k.response_status = ${HttpStatus.ACCEPTED}
      AND a.organization_id = ${organizationId} AND a.rfq_id = ${rfqId}
      AND a.quotation_id = ${parsed.data.quotationId} AND a.requester = ${JSON.stringify(actor)}::jsonb
      AND NOT EXISTS (
        SELECT 1 FROM quotation q WHERE q.organization_id = a.organization_id AND q.rfq_id = a.rfq_id
          AND q.supplier_organization_id = ANY(${organizations}::text[])
      )`.catch(() => {
    throw RastaError.internal('Could not read purchase order approval');
  });
  const now = await checkWindow();
  const row = rows[0];
  if (
    !row ||
    rows.length !== 1 ||
    !APPROVAL_ID.test(row.id) ||
    !(row.expiresAt > now) ||
    row.token !== completedTargetToken(organizationId, APPROVAL_ENDPOINT, key, row.id)
  )
    throw RastaError.notFound('PurchaseOrderApproval');
  return { approvalId: row.id };
}

export interface ApprovalRequestAudit {
  readonly action: 'REQUESTED';
  readonly organizationId: string;
  readonly rfqId: string;
  readonly approvalId: string;
  readonly actorId: string;
  readonly requestedAt: string;
  readonly requestId: string;
  readonly correlationId: string;
}

export type EnqueueRequestAudit = (
  tx: ExtendedPrismaClient,
  audit: ApprovalRequestAudit,
) => Promise<void>;

function stale(): never {
  const message = 'Purchase order approval changed';
  throw new RastaError('CONFLICT', message, {
    details: [{ path: 'purchaseOrder', code: 'APPROVAL_STALE', message }],
    internalContext: { refusals: ['APPROVAL_STALE'] },
  });
}

/**
 * Internal writer, after the buyer, selection and policy checks under the RFQ lock.
 * Serialize even different keys on that RFQ. Compare inside PostgreSQL so reads
 * never bring a different requester's terms into the response or replay cache.
 */
export async function recordApprovalRequest(
  tx: ExtendedPrismaClient,
  { terms, policy, steps }: ApprovalRequestPreview,
  deps: { readonly clock: Pick<DatabaseClock, 'now'>; readonly enqueueAudit: EnqueueRequestAudit },
  replay?: Replay,
): Promise<ApprovalReceipt> {
  const { organizationId, requestId, correlationId, authType } = getContext();
  if (
    authType !== 'USER' ||
    !organizationId ||
    organizationId !== terms.organizationId ||
    organizationId !== policy.organizationId
  )
    throw RastaError.notFound('PurchaseOrderApproval');
  const actor = currentActor({ requirePlatformUserId: true });
  const { rfqId, quotationId } = terms;
  const first = steps[0];
  if (!first) stale();
  const requester = JSON.stringify(actor);
  const frozen = JSON.stringify(terms);
  const snapshot = JSON.stringify(policy);
  const ordered = JSON.stringify(steps);
  const rows = await tx.$queryRaw<{ id: string; matches: boolean }[]>`
    SELECT id, (status = 'PENDING' AND quotation_id = ${quotationId}
      AND requester = ${requester}::jsonb AND terms = ${frozen}::jsonb
      AND policy_snapshot = ${snapshot}::jsonb AND steps = ${ordered}::jsonb) AS matches
    FROM purchase_order_approval_request
    WHERE organization_id = ${organizationId} AND rfq_id = ${rfqId}
      AND status IN ('PENDING', 'APPROVED', 'CONSUMED')
    FOR UPDATE`.catch(() => {
    throw RastaError.internal('Could not read purchase order approval');
  });
  const existing = rows[0];
  if (existing) {
    if (rows.length !== 1 || existing.matches !== true || !APPROVAL_ID.test(existing.id)) stale();
    const receipt = { approvalId: existing.id };
    if (replay && (replay.targetId !== existing.id || !isDeepStrictEqual(replay.stored, receipt)))
      stale();
    return receipt;
  }
  // An old key must never resurrect a rejected or superseded round.
  if (replay) stale();

  const now = await deps.clock.now(tx);
  const approvalId = 'POA_' + ulid();
  const inserted = await tx.$executeRaw`
    INSERT INTO purchase_order_approval_request
      (organization_id, id, rfq_id, quotation_id, status, current_step_order,
       requester, terms, policy_snapshot, steps, requested_at, request_id, correlation_id)
    VALUES (${organizationId}, ${approvalId}, ${rfqId}, ${quotationId}, 'PENDING',
      ${first.stepOrder}, ${requester}::jsonb, ${frozen}::jsonb, ${snapshot}::jsonb,
      ${ordered}::jsonb, ${now}, ${requestId}, ${correlationId})`.catch(() => {
    throw RastaError.internal('Could not store purchase order approval');
  });
  if (inserted !== 1) stale();
  await deps.enqueueAudit(tx, {
    action: 'REQUESTED',
    organizationId,
    rfqId,
    approvalId,
    actorId: actor.userId,
    requestedAt: now.toISOString(),
    requestId,
    correlationId,
  });
  return { approvalId };
}
