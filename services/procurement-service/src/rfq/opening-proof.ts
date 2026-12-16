import { z } from 'zod';
import { RastaError } from '@rasta/nest-common';
import { canonicalize, SealingError } from '@rasta/sealing';
import type { Rfq } from '../generated/prisma';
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

const sequenceSchema = z.string().regex(/^[1-9]\d{0,18}$/);
const reviewProof = z.strictObject({ sequence: sequenceSchema, reviewDigest: z.string() });

// A separate domain binds the committed confirmation to the entire closed snapshot.
// Reviewers need neither participant's identity nor a retained HTTP response.
function reviewBinding(
  rfqId: string,
  snapshot: string,
  requestHash: string,
  fact: DecisionFact,
): string {
  return canonicalize({
    purpose: 'rfq-review:v1',
    rfqId,
    snapshot,
    requestHash,
    eventId: fact.eventId,
    at: fact.at.toISOString(),
    sequence: fact.sequence.toString(),
  });
}

export async function confirmsReview(
  db: ExtendedPrismaClient,
  keys: RfqKeyProvider,
  { id, organizationId, closedAt, updatedAt }: Rfq,
  snapshot: string,
): Promise<boolean> {
  const endpoint = `internal:rfq-opening:v1:${id}`;
  const rows = await db.idempotencyKey.findMany({
    where: { organizationId, endpoint, key: 'OPENED' },
    take: 2,
  });
  const [proof] = rows;
  const body = reviewProof.safeParse(proof?.responseBody);
  if (
    !proof ||
    rows.length !== 1 ||
    !body.success ||
    proof.organizationId !== organizationId ||
    proof.endpoint !== endpoint ||
    proof.key !== 'OPENED' ||
    proof.state !== COMPLETED ||
    proof.responseStatus !== ACKNOWLEDGED ||
    proof.expiresAt.getTime() !== PERMANENT.getTime() ||
    !closedAt ||
    proof.createdAt < closedAt ||
    proof.createdAt > updatedAt
  )
    return false;
  return keys.matchesRequestDigest(
    body.data.reviewDigest,
    { organizationId, userId: id },
    reviewBinding(id, snapshot, proof.requestHash, {
      at: proof.createdAt,
      eventId: proof.claimToken,
      sequence: BigInt(body.data.sequence),
    }),
  );
}

export async function writeOpeningProof(
  tx: ExtendedPrismaClient,
  keys: RfqKeyProvider,
  payload: Decision,
  proposal: OpeningProposal,
  fact: DecisionFact,
  snapshot?: string,
): Promise<void> {
  const { organizationId, actorId: userId } = payload;
  let requestHash: string;
  const sequence = fact.sequence.toString();
  let responseBody: string | z.infer<typeof reviewProof> = sequence;
  try {
    requestHash = keys.requestDigest({ organizationId, userId }, binding(payload, proposal, fact));
    if (payload.outcome === 'OPENED') {
      if (!snapshot) throw RastaError.internal('Missing opening snapshot');
      responseBody = {
        sequence,
        reviewDigest: keys.requestDigest(
          { organizationId, userId: payload.rfqId },
          reviewBinding(payload.rfqId, snapshot, requestHash, fact),
        ),
      };
    }
  } catch (error) {
    if (error instanceof SealingError && error.code === 'KEY_UNAVAILABLE')
      throw RastaError.upstreamUnavailable('rfq-key-provider');
    throw error;
  }
  await tx.idempotencyKey.create({
    data: {
      ...scope(payload, proposal),
      claimToken: fact.eventId,
      requestHash,
      state: COMPLETED,
      responseStatus: ACKNOWLEDGED,
      responseBody,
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
  const sequence =
    sequenceSchema.safeParse(proof?.responseBody).data ??
    (payload.outcome === 'OPENED'
      ? reviewProof.safeParse(proof?.responseBody).data?.sequence
      : undefined);
  if (
    !proof ||
    rows.length !== 1 ||
    proof.organizationId !== where.organizationId ||
    proof.endpoint !== where.endpoint ||
    proof.key !== where.key ||
    proof.state !== COMPLETED ||
    proof.responseStatus !== ACKNOWLEDGED ||
    proof.expiresAt.getTime() !== PERMANENT.getTime() ||
    !sequence
  )
    return undefined;
  const fact = {
    eventId: proof.claimToken,
    at: proof.createdAt,
    sequence: BigInt(sequence),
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
