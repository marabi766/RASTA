import { plainText } from '@rasta/contracts';
import {
  codePointLength,
  compareActors,
  currentActor,
  getContext,
  RastaError,
  type ActorIdentity,
} from '@rasta/nest-common';
import type { ProcurementAccess } from '../access/access';
import { MAX_INVITEES_LIMIT, type ProcurementEnv } from '../config/env';
import type { Quotation, Rfq } from '../generated/prisma';
import type { ExtendedPrismaClient } from '../prisma/prisma.service';
import { canonicalText } from '../quotation/dto';
import { rfqViewSchema } from '../rfq/dto';
import { frozenEvaluation } from '../rfq/evaluation-record';
import type { RfqKeyProvider } from '../rfq/key-provider';
import { assertFreshMemberships, type OpeningMemberships } from '../rfq/opening-memberships.client';
import { confirmsEvaluation, type OpeningSnapshot } from '../rfq/opening-proof';
import { evaluateSchema, qualificationResultSchema } from '../rfq/qualification.dto';
import type { DatabaseClock } from '../shared/clock';
import { ruleRefusal } from '../shared/refusal';

const MAX_JUSTIFICATION_LENGTH = 2000;
const selectionSchema = evaluateSchema.extend({
  quotationId: qualificationResultSchema.shape.quotationId,
  justification: codePointLength(
    plainText().overwrite(canonicalText),
    0,
    MAX_JUSTIFICATION_LENGTH,
  ).optional(),
});

type Bid = OpeningSnapshot['bids'][number] & Pick<Quotation, 'organizationId' | 'rfqId'>;
interface SelectionDependencies {
  readonly keys: RfqKeyProvider;
  readonly env: ProcurementEnv;
  readonly access: ProcurementAccess;
  readonly clock: DatabaseClock;
}

export interface SelectionEvidence {
  readonly bids: readonly Bid[];
  readonly live: Awaited<ReturnType<OpeningMemberships['read']>>;
  /** Verified participants for this RFQ, including qualification, scoring, recusal and freeze. */
  readonly evaluators: readonly ActorIdentity[];
}

export type SelectionBinding = Readonly<{
  organizationId: string;
  rfqId: string;
  rfqVersion: number;
  matrixDigest: string;
  quotationId: string;
  revision: number;
  supplierOrganizationId: string;
  quantity: number;
  rank: number;
  tied: boolean;
  justification: string | null;
}>;

function conflict(): never {
  throw new RastaError('FORBIDDEN', 'Selection is not permitted', {
    details: [
      { path: 'purchaseOrder', code: 'CONFLICT_OF_INTEREST', message: 'Conflict of interest' },
    ],
  });
}

/**
 * ADR-070 §6. The authorized buyer service supplies locked RFQ data, all bids in opening
 * order and fresh server-side identity evidence. Only command comes from the requester.
 * Buyer read access is a prerequisite. The caller must enforce selection permission.
 * This binding grants no approval, price access or authority to issue an order.
 */
export async function bindSelection(
  tx: ExtendedPrismaClient,
  { keys, env, access, clock }: SelectionDependencies,
  rfq: Rfq,
  evidence: SelectionEvidence,
  command: unknown,
): Promise<SelectionBinding> {
  const context = getContext();
  if (context.organizationId !== rfq.organizationId) throw RastaError.notFound('Rfq');
  access.assertRfqBuyerReader();
  const selector = currentActor({ requirePlatformUserId: true });
  const { bids, evaluators, live } = evidence;
  assertFreshMemberships(live.asOf, await clock.now(tx), env);
  access.assertRfqBuyerRole(
    {
      organizationId: rfq.organizationId,
      roles: live.memberships.find((m) => m.organizationId === rfq.organizationId)?.roles ?? [],
    },
    'read',
  );
  const parsed = selectionSchema.safeParse(command);
  if (!parsed.success) throw RastaError.validation([]);
  const { expectedVersion, quotationId, justification } = parsed.data;
  if (expectedVersion !== rfq.version) throw RastaError.optimisticLockFailed('Rfq', rfq.id);
  if (
    rfq.status !== 'EVALUATED' ||
    rfq.cancelledAt ||
    !rfq.closedAt ||
    !rfqViewSchema.shape.totalQuantity.safeParse(rfq.totalQuantity).success
  )
    throw new RastaError('CONFLICT', 'Selection requires an evaluated RFQ');

  if (bids.some((bid) => bid.organizationId !== rfq.organizationId || bid.rfqId !== rfq.id))
    throw RastaError.notFound('Rfq');
  const frozen = await frozenEvaluation(tx, keys, rfq);
  const opening = { ...rfq, version: rfq.version - 1, updatedAt: new Date(frozen.openedAt) };
  if (bids.length > MAX_INVITEES_LIMIT || !(await confirmsEvaluation(tx, keys, opening, bids)))
    throw new RastaError('CONFLICT', 'Selection requires verified opening evidence');

  // Withdrawals still count for conflicts. Check before resolving any requested ID.
  const organizations = new Set([
    ...context.organizationIds,
    ...live.memberships.map((m) => m.organizationId),
  ]);
  if (bids.some((bid) => organizations.has(bid.supplierOrganizationId))) conflict();
  if (
    env.PROCUREMENT_COI_RULES.includes('SELECTOR_NOT_EVALUATOR') &&
    (!evaluators.some((actor) => actor.userId === frozen.actorId) ||
      evaluators.some((actor) => compareActors(selector, actor) !== 'DISTINCT'))
  )
    conflict();

  const bid = bids.find((item) => item.id === quotationId);
  if (!bid) throw RastaError.notFound('Quotation');
  // The frozen matrix contains only qualified bids. Never rank anew or infer a winner.
  const row = frozen.rows.find((item) => item.quotationId === quotationId);
  if (!row || bid.status !== 'SUBMITTED' || bid.withdrawnAt !== null)
    throw ruleRefusal('Quotation is not qualified', 'qualification', ['QUOTATION_NOT_QUALIFIED']);

  const reason =
    justification &&
    /[^\p{White_Space}\p{Default_Ignorable_Code_Point}\p{C}\p{M}]/u.test(justification)
      ? justification
      : null;
  if ((row.rank !== 1 || row.tied) && !reason)
    throw new RastaError('BUSINESS_RULE_VIOLATION', 'Selection requires justification', {
      details: [
        {
          path: 'justification',
          code: 'JUSTIFICATION_REQUIRED',
          message: 'Justification required',
        },
      ],
      internalContext: { refusals: ['JUSTIFICATION_REQUIRED'] },
    });

  return Object.freeze({
    organizationId: rfq.organizationId,
    rfqId: rfq.id,
    rfqVersion: rfq.version,
    matrixDigest: frozen.matrixDigest,
    quotationId: bid.id,
    revision: bid.revision,
    supplierOrganizationId: bid.supplierOrganizationId,
    quantity: rfq.totalQuantity,
    rank: row.rank,
    tied: row.tied,
    justification: reason,
  });
}
