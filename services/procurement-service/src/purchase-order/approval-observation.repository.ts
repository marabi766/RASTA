import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  currentActor,
  getContext,
  isWellFormedCorrelationId,
  RastaError,
  runUnscoped,
} from '@rasta/nest-common';
import { Prisma } from '../generated/prisma';
import type { ExtendedPrismaClient, PrismaService } from '../prisma/prisma.service';
import { createResolveApprovalDecisionTarget } from './approval-decision-target';
import type { ApprovalObservationRepository } from './approval-observation';
import { approvalDetailSchema } from './approver-inbox';

type Scope = Parameters<ApprovalObservationRepository['read']>[0];
type Observation = Awaited<ReturnType<ApprovalObservationRepository['read']>>[number];
type Snapshot = {
  request: Observation['request'];
  actor: Observation['scope']['actor'];
  roles: Observation['scope']['roles'];
  termsHash: string;
};

const ACCESS =
  'ADR-070 §6: signed authority, full actor and roles bind the observed step to its buyer and RFQ.';

function signedScope(scope: Scope): Scope | null {
  const { authType, organizationId, roles } = getContext();
  if (authType !== 'USER' || !organizationId || organizationId !== scope.authorityOrganizationId)
    return null;
  const actor = currentActor({ requirePlatformUserId: true });
  const signedRoles = [...new Set(roles)].sort();
  if (
    !actor.issuer ||
    !actor.subject ||
    !isDeepStrictEqual(actor, scope.actor) ||
    !signedRoles.length ||
    !isDeepStrictEqual(signedRoles, scope.roles)
  )
    return null;
  return { ...scope, actor, roles: signedRoles };
}

const termsHash = Prisma.sql`encode(sha256(convert_to(r.terms::text, 'UTF8')), 'hex')`;
const uniqueOrdinal = Prisma.sql`(SELECT count(*) FROM jsonb_array_elements(r.steps) AS candidate(item)
  WHERE candidate.item->'stepOrder' = s.item->'stepOrder') = 1`;
const snapshot = Prisma.sql`
  jsonb_build_object('id', r.id, 'organizationId', r.organization_id, 'rfqId', r.rfq_id,
    'terms', r.terms, 'step', jsonb_build_object('stepOrder', s.item->'stepOrder',
      'authorityOrganizationId', s.item->'authorityOrganizationId', 'role', s.item->'role')) AS request,
  ${termsHash} AS "termsHash"`;

function keyHash(scope: Scope): string {
  return createHash('sha256').update(scope.key).digest('hex');
}

// Apply the same strict scope, step, identity and bigint checks before writing
// and before exposing a recovered snapshot. An ambiguous step is never usable.
async function verified(scope: Scope, rows: Snapshot[]): Promise<Observation[]> {
  const row = rows[0];
  if (!row || rows.length !== 1) return [];
  const { request, actor, roles } = row;
  const observation = {
    scope: { ...scope, actor, roles },
    detail: {
      approvalId: request.id,
      currentStepOrder: request.step.stepOrder,
      terms: request.terms,
    },
    request,
  };
  const resolve = createResolveApprovalDecisionTarget(async () => [observation]);
  return (await resolve(scope)) ? [observation] : [];
}

// The observed ordinal, never the current pointer, selects the immutable step.
// The key by itself must not authorize even the lookup of a buyer's terms.
// Take shared locks in RFQ/request order for this statement. Advancement may
// change their live states, but must not invalidate an earlier observation.
async function recover(db: ExtendedPrismaClient, scope: Scope): Promise<Observation[]> {
  const rows = await db.$queryRaw<Snapshot[]>`
    SELECT ${snapshot}, o.actor, o.roles
    FROM purchase_order_approval_observation o
    JOIN rfq f ON f.organization_id = o.organization_id AND f.id = o.rfq_id
    JOIN purchase_order_approval_request r ON r.organization_id = o.organization_id
      AND r.id = o.approval_id AND r.rfq_id = o.rfq_id AND ${termsHash} = o.terms_hash
    CROSS JOIN LATERAL jsonb_array_elements(r.steps) AS s(item)
    WHERE o.authority_organization_id = ${scope.authorityOrganizationId}
      AND o.approval_id = ${scope.id} AND o.key_hash = ${keyHash(scope)}
      AND o.actor = ${JSON.stringify(scope.actor)}::jsonb AND o.roles = ${JSON.stringify(scope.roles)}::jsonb
      AND s.item->'stepOrder' = to_jsonb(o.step_order)
      AND ${uniqueOrdinal}
      AND s.item->>'authorityOrganizationId' = o.authority_organization_id
      AND s.item->>'role' = o.step_role
    LIMIT 2 FOR SHARE OF f, r`;
  return verified(scope, rows);
}

/**
 * Requires append-only purchase_order_approval_observation with a unique
 * (approval_id, key_hash) and a buyer-scoped FK to the immutable request.
 * The binding itself is the local review audit. Only the first writer records
 * actor, authority, step, time and trace IDs. No raw key, bid or decision event.
 */
export function createApprovalObservationRepository(
  prisma: Pick<PrismaService, 'client'>,
): ApprovalObservationRepository {
  return {
    async read(input) {
      const scope = signedScope(input);
      if (!scope) return [];
      try {
        return await runUnscoped(ACCESS, () => recover(prisma.client, scope));
      } catch {
        throw RastaError.internal('Could not read approval observation');
      }
    },
    async appendOnce(tx, input, reviewed, audit) {
      const scope = signedScope(input);
      const { requestId, correlationId } = getContext();
      const parsed = approvalDetailSchema.safeParse(reviewed);
      if (
        !scope ||
        !parsed.success ||
        parsed.data.approvalId !== scope.id ||
        requestId !== audit.requestId ||
        correlationId !== audit.correlationId ||
        !isWellFormedCorrelationId(requestId) ||
        !isWellFormedCorrelationId(correlationId)
      )
        return [];
      const { terms, currentStepOrder } = parsed.data;
      const { organizationId, rfqId, quotationId, quantity, rfqVersion } = terms;
      const actor = JSON.stringify(scope.actor);
      const roles = JSON.stringify(scope.roles);
      try {
        return await runUnscoped(ACCESS, async () => {
          const rfqs = await tx.$queryRaw<{ id: string }[]>`
            SELECT id FROM rfq WHERE organization_id = ${organizationId} AND id = ${rfqId}
              AND status = 'EVALUATED' AND version = ${rfqVersion} AND total_quantity = ${quantity}
              AND closed_at IS NOT NULL AND cancelled_at IS NULL FOR UPDATE`;
          if (rfqs.length !== 1 || rfqs[0]?.id !== rfqId) return [];
          const locked = await tx.$queryRaw<Snapshot[]>`
            SELECT ${snapshot}, ${actor}::jsonb AS actor, ${roles}::jsonb AS roles
            FROM purchase_order_approval_request r
            CROSS JOIN LATERAL jsonb_array_elements(r.steps) AS s(item)
            WHERE r.organization_id = ${organizationId} AND r.rfq_id = ${rfqId} AND r.id = ${scope.id}
              AND r.status = 'PENDING' AND r.current_step_order = ${currentStepOrder}
              AND r.quotation_id = ${quotationId} AND r.terms = ${JSON.stringify(terms)}::jsonb
              AND s.item->'stepOrder' = to_jsonb(r.current_step_order)
              AND ${uniqueOrdinal}
              AND s.item->>'authorityOrganizationId' = ${scope.authorityOrganizationId}
              AND s.item->>'role' = ANY(${scope.roles}::text[])
            FOR UPDATE OF r`;
          const [match] = await verified(scope, locked);
          const lockedRow = locked[0];
          if (!lockedRow || !match || !isDeepStrictEqual(match.detail, parsed.data)) return [];
          const inserted = await tx.$executeRaw`
            INSERT INTO purchase_order_approval_observation
              (organization_id, rfq_id, approval_id, key_hash, authority_organization_id,
               actor, roles, step_order, step_role, terms_hash, observed_at, request_id, correlation_id)
            VALUES (${organizationId}, ${rfqId}, ${scope.id}, ${keyHash(scope)}, ${scope.authorityOrganizationId},
              ${actor}::jsonb, ${roles}::jsonb, ${currentStepOrder}, ${match.request.step.role},
              ${lockedRow.termsHash}, clock_timestamp(), ${requestId}, ${correlationId})
            ON CONFLICT (approval_id, key_hash) DO NOTHING`;
          // A separate statement sees a concurrent winner at READ COMMITTED.
          const winner = await recover(tx, scope);
          if (isDeepStrictEqual(winner[0], match)) return winner;
          if (inserted !== 0) throw RastaError.internal('Invalid approval observation');
          return [];
        });
      } catch {
        throw RastaError.internal('Could not record approval observation');
      }
    },
  };
}
