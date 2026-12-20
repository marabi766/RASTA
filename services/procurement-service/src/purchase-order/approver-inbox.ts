import { isDeepStrictEqual } from 'node:util';
import { organizationIdSchema } from '@rasta/contracts';
import { getContext, RastaError, runUnscoped, type ActorIdentity } from '@rasta/nest-common';
import { z } from 'zod';
import { MAX_INVITEES_LIMIT } from '../config/env';
import type { PolicySnapshot } from '../policy/policy.state-machine';
import type { ExtendedPrismaClient } from '../prisma/prisma.service';
import { MAX_AMOUNT_MINOR } from '../quotation/dto';
import { SHA256_HEX } from '../quotation/sealing';
import { frozenEvaluation } from '../rfq/evaluation-record';
import { distinctFromSelector } from '../rfq/evaluator-identity';
import type { RfqKeyProvider } from '../rfq/key-provider';
import { assertFreshMemberships } from '../rfq/opening-memberships.client';
import { confirmsEvaluation, openingBids } from '../rfq/opening-proof';
import { inspectEvaluation } from '../rfq/scoring-record';
import { applicableApprovalSteps, prepareApprovalActor } from './approval-actors';
import type { ApprovalDependencies } from './approval-command';
import { approvalPreviewSchema } from './approval-preview';

const RESOURCE = 'PurchaseOrderApproval';
const PAGE_SIZE = 20;
const approvalId = z.string().regex(/^POA_[0-7][0-9A-HJKMNP-TV-Z]{25}$/);
const cursorSchema = z.strictObject({ approvalId, organizationId: organizationIdSchema });
const termsSchema = approvalPreviewSchema.omit({ steps: true }).extend({
  organizationId: organizationIdSchema,
  matrixDigest: z.string().regex(SHA256_HEX),
  rank: z.int().positive(),
  tied: z.boolean(),
  justification: z.string().min(1).nullable(),
});
const itemSchema = z.strictObject({
  approvalId,
  currentStepOrder: z.int().positive(),
  terms: termsSchema,
});
type Item = z.infer<typeof itemSchema>;
type Cursor = z.infer<typeof cursorSchema>;
export type ApproverInbox = { items: Item[]; nextCursor: Cursor | null };
type StoredRound = Item & {
  policy: PolicySnapshot;
  requester: ActorIdentity;
  steps: PolicySnapshot['steps'];
  bidderOrganizationIds: string[];
};

export type ApproverInboxDependencies = Pick<
  ApprovalDependencies,
  'access' | 'memberships' | 'env' | 'prisma' | 'clock'
> & {
  readonly keys: RfqKeyProvider;
  /** Persist independently under the signed authority, without buyer or bid data. */
  auditInboxRefusal(event: {
    organizationId?: string;
    userId?: string;
    requestId: string;
    correlationId: string;
    code: RastaError['code'];
  }): Promise<void>;
};

// The selector rule also covers the approver. Recheck both the final evaluator
// and the scoring history against the current actor, never the requester.
async function evaluatorConflict(
  tx: ExtendedPrismaClient,
  keys: RfqKeyProvider,
  terms: Item['terms'],
): Promise<boolean> {
  const rfq = await tx.rfq.findFirst({
    where: {
      organizationId: terms.organizationId,
      id: terms.rfqId,
      version: terms.rfqVersion,
      status: 'EVALUATED',
    },
  });
  if (!rfq || rfq.cancelledAt || !rfq.closedAt || rfq.totalQuantity !== terms.quantity)
    throw RastaError.notFound(RESOURCE);
  const bids = await openingBids(tx, rfq);
  const frozen = await frozenEvaluation(tx, keys, rfq);
  const opening = {
    ...rfq,
    status: 'EVALUATING',
    version: rfq.version - 1,
    updatedAt: new Date(frozen.openedAt),
  };
  if (
    frozen.matrixDigest !== terms.matrixDigest ||
    bids.some((bid) => bid.organizationId !== terms.organizationId || bid.rfqId !== terms.rfqId) ||
    bids.length > MAX_INVITEES_LIMIT ||
    !(await confirmsEvaluation(tx, keys, opening, bids))
  )
    throw RastaError.notFound(RESOURCE);
  if (!distinctFromSelector(keys, rfq, frozen)) return true;
  const verified = await inspectEvaluation(
    tx,
    keys,
    opening,
    bids.filter((bid) => bid.status === 'SUBMITTED' && bid.withdrawnAt === null),
    true,
  );
  if (
    !verified.matrix.ready ||
    verified.evidenceDigest !== frozen.evidenceDigest ||
    !isDeepStrictEqual(verified.matrix.rows, frozen.rows)
  )
    throw RastaError.notFound(RESOURCE);
  return verified.selectorConflict;
}

async function readPage(
  { access, memberships, env, prisma, clock, keys }: ApproverInboxDependencies,
  cursor: Cursor | undefined,
): Promise<ApproverInbox> {
  const { organizationId, roles } = getContext();
  if (!organizationId) throw RastaError.notFound(RESOURCE);
  // One identity read before the transaction for both SQL narrowing and object checks.
  let asOf = '';
  let eligibleRoles: string[] = [];
  const check = await prepareApprovalActor(
    access,
    {
      async read(userId) {
        const live = await memberships.read(userId).catch(() => {
          throw RastaError.upstreamUnavailable('identity-service');
        });
        asOf = live.asOf;
        const grant = live.memberships.find((m) => m.organizationId === organizationId);
        eligibleRoles = roles.filter((role) => grant?.roles.includes(role));
        return live;
      },
    },
    env,
  );
  if (!eligibleRoles.length) throw RastaError.notFound(RESOURCE);

  return runUnscoped(
    'ADR-070 §6: signed authority and live current-step role scope cross-buyer pending requests',
    () =>
      prisma.transaction(
        async (tx) => {
          const now = await clock.now(tx);
          assertFreshMemberships(asOf, now, env);
          // The immutable request stores only the first applicable step as current.
          // Keep withdrawn and unsuccessful suppliers in the conflict set.
          const rows = await tx.$queryRaw<StoredRound[]>`
        SELECT a.id AS "approvalId", a.current_step_order AS "currentStepOrder",
               a.terms, a.policy_snapshot AS policy, a.steps, a.requester,
               ARRAY(SELECT q.supplier_organization_id FROM quotation q
                     WHERE q.organization_id = a.organization_id AND q.rfq_id = a.rfq_id)
                 AS "bidderOrganizationIds"
        FROM purchase_order_approval_request a
        JOIN quotation chosen ON chosen.organization_id = a.organization_id
          AND chosen.rfq_id = a.rfq_id AND chosen.id = a.quotation_id
          AND chosen.supplier_organization_id = a.terms->>'supplierOrganizationId'
          AND to_jsonb(chosen.revision) = a.terms->'revision'
          AND chosen.status = 'SUBMITTED' AND chosen.withdrawn_at IS NULL
        WHERE a.status = 'PENDING'
          AND a.steps->0->'stepOrder' = to_jsonb(a.current_step_order)
          AND a.steps->0->>'authorityOrganizationId' = ${organizationId}
          AND a.steps->0->>'role' = ANY(${eligibleRoles}::text[])
          AND (a.id, a.organization_id) > (${cursor?.approvalId ?? ''}, ${cursor?.organizationId ?? ''})
        ORDER BY a.id, a.organization_id LIMIT ${PAGE_SIZE}`;
          const items: Item[] = [];
          for (const row of rows) {
            const { approvalId, currentStepOrder, terms } = row;
            const item = itemSchema.parse({ approvalId, currentStepOrder, terms });
            const amount = BigInt(terms.unitPriceMinor) * BigInt(terms.quantity);
            if (
              amount > MAX_AMOUNT_MINOR ||
              amount.toString() !== terms.amountMinor ||
              !isDeepStrictEqual(row.steps, applicableApprovalSteps(row))
            )
              throw RastaError.notFound(RESOURCE);
            const selectorConflict =
              env.PROCUREMENT_COI_RULES.includes('SELECTOR_NOT_EVALUATOR') &&
              (await evaluatorConflict(tx, keys, terms));
            check({ ...row, previous: [], selectorConflict }, now);
            items.push(item);
          }
          assertFreshMemberships(asOf, await clock.now(tx), env);
          const last = items.at(-1);
          const nextCursor =
            last && items.length === PAGE_SIZE
              ? { approvalId: last.approvalId, organizationId: last.terms.organizationId }
              : null;
          return { items, nextCursor };
        },
        { isolationLevel: 'RepeatableRead' },
      ),
  );
}

export async function listApproverInbox(
  deps: ApproverInboxDependencies,
  after?: unknown,
): Promise<ApproverInbox> {
  const { organizationId, userId, requestId, correlationId } = getContext();
  try {
    const cursor = cursorSchema.optional().safeParse(after);
    if (!cursor.success) throw RastaError.validation([]);
    return await readPage(deps, cursor.data);
  } catch (error) {
    const failure =
      error instanceof RastaError ? error : RastaError.internal('Could not read approval inbox');
    try {
      await deps.auditInboxRefusal({
        organizationId,
        userId,
        requestId,
        correlationId,
        code: failure.code,
      });
    } catch {
      throw RastaError.internal('Could not audit approval inbox read');
    }
    throw failure;
  }
}
