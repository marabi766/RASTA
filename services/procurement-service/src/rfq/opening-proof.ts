import { RastaError } from '@rasta/nest-common';
import { canonicalize, SealingError } from '@rasta/sealing';
import type { ProcurementEventPayload } from '../events/events';
import type { ExtendedPrismaClient } from '../prisma/prisma.service';
import type { RfqKeyProvider } from './key-provider';
import type { OpeningProposal } from './opening.dto';

export type Decision = Exclude<
  ProcurementEventPayload<'RFQ_OPENING' | 'QUOTATIONS_OPENED'>,
  { outcome: 'DENIED' }
>;
export type DecisionFact = { eventId: string; at: Date; sequence: bigint };

// Like withdrawal proofs, these are insert-only internal completions outside
// both the HTTP claim namespace and the expired-receipt sweep.
const PERMANENT = new Date('9999-12-31T23:59:59.999Z');
const COMPLETED = 'COMPLETED';
const ACKNOWLEDGED = 200;

function scope(
  payload: Decision,
  proposal: OpeningProposal,
): {
  organizationId: string;
  endpoint: string;
  key: string;
} {
  return {
    organizationId: payload.organizationId,
    endpoint: `internal:rfq-opening:v1:${payload.rfqId}`,
    key: payload.outcome === 'PROPOSED' ? proposal.salt : payload.outcome,
  };
}

function binding(payload: Decision, proposal: OpeningProposal, fact: DecisionFact): string {
  return canonicalize({
    ...scope(payload, proposal),
    payload,
    proposalDigest: proposal.digest,
    eventId: fact.eventId,
    at: fact.at.toISOString(),
    sequence: fact.sequence.toString(),
  });
}

export async function writeOpeningProof(
  tx: ExtendedPrismaClient,
  keys: RfqKeyProvider,
  payload: Decision,
  proposal: OpeningProposal,
  fact: DecisionFact,
): Promise<void> {
  const { organizationId, actorId: userId } = payload;
  let requestHash: string;
  try {
    requestHash = keys.requestDigest({ organizationId, userId }, binding(payload, proposal, fact));
  } catch (error) {
    if (error instanceof SealingError && error.code === 'KEY_UNAVAILABLE')
      throw RastaError.upstreamUnavailable('rfq-key-provider');
    throw error;
  }
  // The event ID is the unique token for this completion. Keep only its
  // sequence in the body, never another copy of the actor or proposal.
  await tx.idempotencyKey.create({
    data: {
      ...scope(payload, proposal),
      claimToken: fact.eventId,
      requestHash,
      state: COMPLETED,
      responseStatus: ACKNOWLEDGED,
      responseBody: fact.sequence.toString(),
      createdAt: fact.at,
      expiresAt: PERMANENT,
    },
  });
}

export async function readOpeningProof(
  db: ExtendedPrismaClient,
  keys: RfqKeyProvider,
  payload: Decision,
  proposal: OpeningProposal,
): Promise<DecisionFact | undefined> {
  const where = scope(payload, proposal);
  const rows = await db.idempotencyKey.findMany({ where, take: 2 });
  const [proof] = rows;
  if (
    !proof ||
    rows.length !== 1 ||
    proof.organizationId !== where.organizationId ||
    proof.endpoint !== where.endpoint ||
    proof.key !== where.key ||
    proof.state !== COMPLETED ||
    proof.responseStatus !== ACKNOWLEDGED ||
    proof.expiresAt.getTime() !== PERMANENT.getTime() ||
    typeof proof.responseBody !== 'string' ||
    !/^[1-9]\d{0,18}$/.test(proof.responseBody)
  )
    return undefined;
  const fact = {
    eventId: proof.claimToken,
    at: proof.createdAt,
    sequence: BigInt(proof.responseBody),
  };
  const { organizationId, actorId: userId } = payload;
  return keys.matchesRequestDigest(
    proof.requestHash,
    { organizationId, userId },
    binding(payload, proposal, fact),
  )
    ? fact
    : undefined;
}
