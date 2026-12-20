import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { RastaError } from '@rasta/nest-common';
import { canonicalize, SealingError } from '@rasta/sealing';
import { MAX_INVITEES_LIMIT } from '../config/env';
import type { IdempotencyKey, Quotation, Rfq } from '../generated/prisma';
import type { ProcurementEventPayload } from '../events/events';
import type { ExtendedPrismaClient } from '../prisma/prisma.service';
import type { RfqKeyProvider } from './key-provider';
import type { OpeningProposal } from './opening.dto';
import { initializeQualifications } from './qualification-record';

export type Decision = Exclude<
  ProcurementEventPayload<'RFQ_OPENING' | 'QUOTATIONS_OPENED'>,
  { outcome: 'DENIED' }
>;
export type DecisionFact = { eventId: string; at: Date; sequence: bigint };

export type SignedFact = DecisionFact & { requestHash: string };
type EvaluationBid = Pick<
  Quotation,
  'id' | 'supplierOrganizationId' | 'revision' | 'contentCommitment' | 'status' | 'withdrawnAt'
>;
export type OpeningSnapshot = {
  snapshot: string;
  proposed: SignedFact;
  closedAt: Date;
  bids: readonly EvaluationBid[];
};

// Like withdrawal proofs, these are insert-only internal completions outside
// both the HTTP claim namespace and the expired-receipt sweep.
const PERMANENT = new Date('9999-12-31T23:59:59.999Z');
const COMPLETED = 'COMPLETED';
const ACKNOWLEDGED = 200;

function openingEndpoint(rfqId: string): string {
  return `internal:rfq-opening:v1:${rfqId}`;
}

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
    endpoint: openingEndpoint(payload.rfqId),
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
const reviewProof = z.strictObject({
  sequence: sequenceSchema,
  reviewDigest: z.string(),
  // Older review receipts can still be read, but cannot authorize evaluation.
  evaluation: z.strictObject({ proposalKey: z.uuid(), digest: z.string() }).optional(),
});

async function permanentProof(
  db: ExtendedPrismaClient,
  where: ReturnType<typeof scope>,
): Promise<IdempotencyKey | undefined> {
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
    proof.expiresAt.getTime() !== PERMANENT.getTime()
  )
    return undefined;
  return proof;
}

function signedFact(proof: IdempotencyKey, sequence: string): SignedFact {
  return {
    eventId: proof.claimToken,
    at: proof.createdAt,
    sequence: BigInt(sequence),
    requestHash: proof.requestHash,
  };
}

function decisionFields(fact: SignedFact): object {
  return {
    eventId: fact.eventId,
    at: fact.at.toISOString(),
    sequence: fact.sequence.toString(),
    requestHash: fact.requestHash,
  };
}

// Only the opening transaction can attest the verified proposal and the bids it
// actually opened. Persist one MAC, without copying supplier or evaluator data.
function evaluationBinding(
  rfqId: string,
  version: number,
  closedAt: Date,
  proposalKey: string,
  proposed: SignedFact,
  opened: SignedFact,
  reviewDigest: string,
  bids: readonly EvaluationBid[],
): string {
  return canonicalize({
    purpose: 'rfq-evaluation:v1',
    rfqId,
    version,
    closedAt: closedAt.toISOString(),
    proposalKey,
    proposed: decisionFields(proposed),
    opened: decisionFields(opened),
    reviewDigest,
    bids: bids.map(
      ({ id, supplierOrganizationId, revision, contentCommitment, status, withdrawnAt }) => [
        id,
        supplierOrganizationId,
        revision,
        contentCommitment,
        status,
        withdrawnAt?.toISOString() ?? null,
      ],
    ),
  });
}

export async function confirmsEvaluation(
  db: ExtendedPrismaClient,
  keys: RfqKeyProvider,
  {
    id,
    organizationId,
    version,
    closedAt,
    updatedAt,
  }: Pick<Rfq, 'id' | 'organizationId' | 'version' | 'closedAt' | 'updatedAt'>,
  bids: readonly EvaluationBid[],
): Promise<boolean> {
  const endpoint = openingEndpoint(id);
  const opened = await permanentProof(db, { organizationId, endpoint, key: 'OPENED' });
  const body = reviewProof.safeParse(opened?.responseBody).data;
  if (
    !opened ||
    !body?.evaluation ||
    !closedAt ||
    opened.createdAt.getTime() !== updatedAt.getTime()
  )
    return false;
  const { proposalKey, digest } = body.evaluation;
  const proposed = await permanentProof(db, { organizationId, endpoint, key: proposalKey });
  const sequence = sequenceSchema.safeParse(proposed?.responseBody).data;
  if (
    !proposed ||
    !sequence ||
    proposed.createdAt < closedAt ||
    proposed.createdAt > opened.createdAt ||
    BigInt(sequence) >= BigInt(body.sequence)
  )
    return false;
  return keys.matchesRequestDigest(
    digest,
    { organizationId, userId: id },
    evaluationBinding(
      id,
      version,
      closedAt,
      proposalKey,
      signedFact(proposed, sequence),
      signedFact(opened, body.sequence),
      body.reviewDigest,
      bids,
    ),
  );
}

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
  const endpoint = openingEndpoint(id);
  const proof = await permanentProof(db, { organizationId, endpoint, key: 'OPENED' });
  const body = reviewProof.safeParse(proof?.responseBody);
  if (
    !proof ||
    !body.success ||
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
  opening?: OpeningSnapshot,
): Promise<void> {
  const { organizationId, actorId: userId } = payload;
  let requestHash: string;
  const sequence = fact.sequence.toString();
  let responseBody: string | z.infer<typeof reviewProof> = sequence;
  try {
    requestHash = keys.requestDigest({ organizationId, userId }, binding(payload, proposal, fact));
    if (payload.outcome === 'OPENED') {
      if (!opening || opening.proposed.sequence >= fact.sequence)
        throw RastaError.internal('Missing opening snapshot');
      const context = { organizationId, userId: payload.rfqId };
      const reviewDigest = keys.requestDigest(
        context,
        reviewBinding(payload.rfqId, opening.snapshot, requestHash, fact),
      );
      responseBody = {
        sequence,
        reviewDigest,
        evaluation: {
          proposalKey: proposal.salt,
          digest: keys.requestDigest(
            context,
            evaluationBinding(
              payload.rfqId,
              payload.rfqVersion,
              opening.closedAt,
              proposal.salt,
              opening.proposed,
              { ...fact, requestHash },
              reviewDigest,
              opening.bids,
            ),
          ),
        },
      };
      await initializeQualifications(
        tx,
        keys,
        { organizationId, id: payload.rfqId, version: payload.rfqVersion, updatedAt: fact.at },
        opening.bids.filter((bid) => bid.status === 'SUBMITTED' && bid.withdrawnAt === null),
      );
    }
  } catch (error) {
    if (error instanceof SealingError && error.code === 'KEY_UNAVAILABLE')
      throw RastaError.upstreamUnavailable('rfq-key-provider');
    throw error;
  }
  const expected = {
    ...scope(payload, proposal),
    claimToken: fact.eventId,
    requestHash,
    state: COMPLETED,
    responseStatus: ACKNOWLEDGED,
    responseBody,
    createdAt: fact.at,
    expiresAt: PERMANENT,
  } satisfies IdempotencyKey;
  // Keep the intended proof independent of the mutable dates and nested JSON sent to Prisma.
  const inserted = await tx.idempotencyKey.create({
    data: {
      ...expected,
      responseBody:
        typeof responseBody === 'string' ? responseBody : reviewProof.parse(responseBody),
      createdAt: new Date(fact.at),
      expiresAt: new Date(PERMANENT),
    },
  });
  if (!isDeepStrictEqual(inserted, expected))
    throw RastaError.internal('Persisted RFQ opening proof is inconsistent');
}

export async function readOpeningProof(
  db: ExtendedPrismaClient,
  keys: RfqKeyProvider,
  payload: Decision,
  proposal: OpeningProposal,
): Promise<SignedFact | undefined> {
  const proof = await permanentProof(db, scope(payload, proposal));
  const sequence =
    sequenceSchema.safeParse(proof?.responseBody).data ??
    (payload.outcome === 'OPENED'
      ? reviewProof.safeParse(proof?.responseBody).data?.sequence
      : undefined);
  if (!proof || !sequence) return undefined;
  const fact = signedFact(proof, sequence);
  const { organizationId, actorId: userId } = payload;
  return keys.matchesRequestDigest(
    proof.requestHash,
    { organizationId, userId },
    binding(payload, proposal, fact),
  )
    ? fact
    : undefined;
}

export async function openingBids(
  db: ExtendedPrismaClient,
  rfq: Rfq,
): Promise<(EvaluationBid & Pick<Quotation, 'organizationId' | 'rfqId'>)[]> {
  return db.quotation.findMany({
    where: { organizationId: rfq.organizationId, rfqId: rfq.id },
    orderBy: { id: 'asc' },
    take: MAX_INVITEES_LIMIT + 1,
    select: {
      id: true,
      organizationId: true,
      rfqId: true,
      supplierOrganizationId: true,
      revision: true,
      contentCommitment: true,
      status: true,
      withdrawnAt: true,
    },
  });
}
