import { isDeepStrictEqual } from 'node:util';
import { RastaError } from '@rasta/nest-common';
import type { DatabaseClock } from '../shared/clock';
import type { RfqKeyProvider } from './key-provider';
import {
  readOpeningProof,
  writeOpeningProof,
  type Decision,
  type DecisionFact,
  type SignedFact,
  type OpeningSnapshot,
} from './opening-proof';
import type { Rfq } from '../generated/prisma';
import type { ExtendedPrismaClient } from '../prisma/prisma.service';
import type { OpeningProposal } from './opening.dto';
import { openingFact, openingFactScope, openingFactSelect } from './opening-evidence';
import { canTransitionRfq, CLOSED_RFQ_STATES } from './rfq.state-machine';

export const CLOSED_VERSION = 2;

export function invalidOpeningResult(): never {
  throw RastaError.internal('Invalid stored opening result');
}

/** Issue starts at v1. Cancellation consumes a version and can precede opening. */
export function closedAtProposal(current: Rfq, proposal: OpeningProposal, confirmed: boolean): Rfq {
  const { status, version, closedAt, updatedAt, cancelledAt } = current;
  const cancelled = status === 'CANCELLED';
  const state = CLOSED_RFQ_STATES[version - CLOSED_VERSION - Number(cancelled)];
  const proposedAt = Date.parse(proposal.proposedAt);
  if (
    !state ||
    (cancelled ? !canTransitionRfq(state, 'CANCELLED') : state !== status) ||
    (confirmed && state === 'CLOSED') ||
    proposal.version !== CLOSED_VERSION ||
    !closedAt ||
    proposedAt < closedAt.getTime() ||
    (status === 'CLOSED'
      ? updatedAt.getTime() !== closedAt.getTime()
      : proposedAt > updatedAt.getTime()) ||
    (cancelled ? cancelledAt?.getTime() !== updatedAt.getTime() : cancelledAt !== null)
  )
    invalidOpeningResult();

  // The close wrote both instants together. Later transitions advance updatedAt only.
  return { ...current, status: 'CLOSED', version: CLOSED_VERSION, updatedAt: closedAt };
}

type Confirmation = { actorId: string; quotationCount: number };
type Verification = { keys: RfqKeyProvider; clock: DatabaseClock };

// D-052 permits retention as short as one hour. Today's configured duration
// cannot establish the policy that applied when an older event was purged.
const MIN_PURGE_AGE_MS = 60 * 60 * 1000;

function decisionPayload(
  current: Rfq,
  proposal: OpeningProposal,
  confirmation?: Confirmation,
): Decision {
  const scope = { rfqId: current.id, organizationId: current.organizationId };
  return confirmation
    ? {
        ...scope,
        ...confirmation,
        rfqVersion: proposal.version + 1,
        proposedBy: proposal.proposedBy,
        outcome: 'OPENED',
      }
    : {
        ...scope,
        rfqVersion: proposal.version,
        actorId: proposal.proposedBy,
        outcome: 'PROPOSED',
      };
}

/** A missing relay row is distinct from a contradictory or ambiguous one. */
async function relayDecision(
  db: ExtendedPrismaClient,
  expected: Decision,
  proposal: OpeningProposal,
): Promise<DecisionFact | null | undefined> {
  const proposalTime = expected.outcome === 'PROPOSED' ? new Date(proposal.proposedAt) : undefined;
  const { organizationId, rfqId, actorId } = expected;
  const eventName = proposalTime ? 'RFQ_OPENING' : 'QUOTATIONS_OPENED';
  const scope = openingFactScope(organizationId, rfqId, eventName);
  const rows = await db.outboxMessage.findMany({
    where: {
      ...scope,
      ...(proposalTime && {
        createdAt: proposalTime,
        payload: { path: ['payload'], equals: expected },
      }),
    },
    // Other proposals are legal. Two matches for this exact actor, version and instant
    // would leave the committed evidence ambiguous.
    orderBy: { streamSeq: 'asc' },
    take: 2,
    select: openingFactSelect,
  });
  if (!rows.length) return null;
  const [row] = rows;
  if (!row || rows.length !== 1) return undefined;
  const fact = openingFact(row, scope);
  if (
    !fact ||
    (proposalTime && fact.at.getTime() !== proposalTime.getTime()) ||
    fact.actorId !== actorId ||
    !isDeepStrictEqual(fact.payload, expected)
  )
    return undefined;
  return { eventId: row.id, at: fact.at, sequence: fact.sequence };
}

/** Read the validated, allocated event inside its transaction, before the relay can see it. */
export async function recordOpeningDecision(
  tx: ExtendedPrismaClient,
  keys: RfqKeyProvider,
  current: Rfq,
  proposal: OpeningProposal,
  confirmation?: Confirmation,
  opening?: OpeningSnapshot,
): Promise<void> {
  const payload = decisionPayload(current, proposal, confirmation);
  const fact = await relayDecision(tx, payload, proposal);
  if (!fact || (confirmation && fact.at.getTime() !== current.updatedAt.getTime()))
    invalidOpeningResult();
  await writeOpeningProof(tx, keys, payload, proposal, fact, opening);
}

async function decision(
  db: ExtendedPrismaClient,
  verification: Verification,
  current: Rfq,
  proposal: OpeningProposal,
  confirmation?: Confirmation,
): Promise<SignedFact | undefined> {
  const payload = decisionPayload(current, proposal, confirmation);
  const proof = await readOpeningProof(db, verification.keys, payload, proposal);
  if (!proof || (!confirmation && proof.at.toISOString() !== proposal.proposedAt)) return undefined;
  const retained = await relayDecision(db, payload, proposal);
  if (retained !== null) {
    const { eventId, at, sequence } = proof;
    return isDeepStrictEqual(retained, { eventId, at, sequence }) ? proof : undefined;
  }

  // A changed timestamp, routing field or payload can escape the exact lookup.
  // Never interpret that as cleanup while the original event ID still exists.
  const now = await verification.clock.now(db);
  if (now.getTime() - proof.at.getTime() < MIN_PURGE_AGE_MS) return undefined;
  const conflict = await db.outboxMessage.findFirst({
    where: { organizationId: current.organizationId, id: proof.eventId },
    select: { id: true },
  });
  return conflict ? undefined : proof;
}

export function proposalEvidence(
  db: ExtendedPrismaClient,
  verification: Verification,
  current: Rfq,
  proposal: OpeningProposal,
): Promise<SignedFact | undefined> {
  return decision(db, verification, current, proposal);
}

export async function assertOpeningEvidence(
  db: ExtendedPrismaClient,
  verification: Verification,
  current: Rfq,
  proposal: OpeningProposal,
  confirmation?: Confirmation,
): Promise<void> {
  const proposed = await proposalEvidence(db, verification, current, proposal);
  if (!proposed) invalidOpeningResult();
  if (!confirmation) return;
  const opened = await decision(db, verification, current, proposal, confirmation);
  if (
    !opened ||
    opened.sequence <= proposed.sequence ||
    opened.at < proposed.at ||
    opened.at > current.updatedAt ||
    (current.status === 'EVALUATING' && opened.at.getTime() !== current.updatedAt.getTime())
  )
    invalidOpeningResult();
}
