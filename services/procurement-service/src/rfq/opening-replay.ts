import { isDeepStrictEqual } from 'node:util';
import { RastaError } from '@rasta/nest-common';
import type { ProcurementEventPayload } from '../events/events';
import type { Rfq } from '../generated/prisma';
import type { ExtendedPrismaClient } from '../prisma/prisma.service';
import type { OpeningProposal } from './opening.dto';
import { openingFact, openingFactScope, openingFactSelect } from './opening-evidence';
import { canTransitionRfq, CLOSED_RFQ_STATES } from './rfq.state-machine';

const CLOSED_VERSION = 2;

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

type Decision = ProcurementEventPayload<'RFQ_OPENING' | 'QUOTATIONS_OPENED'>;
type DecisionFact = { at: Date; sequence: bigint };

/** Read the local transaction's evidence even if the relay has not published it yet. */
async function decision(
  db: ExtendedPrismaClient,
  expected: Decision,
  proposalTime?: Date,
): Promise<DecisionFact | undefined> {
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
  return { at: fact.at, sequence: fact.sequence };
}

export function proposalEvidence(
  db: ExtendedPrismaClient,
  current: Rfq,
  proposal: OpeningProposal,
): Promise<DecisionFact | undefined> {
  return decision(
    db,
    {
      rfqId: current.id,
      organizationId: current.organizationId,
      rfqVersion: proposal.version,
      actorId: proposal.proposedBy,
      outcome: 'PROPOSED',
    },
    new Date(proposal.proposedAt),
  );
}

export async function assertOpeningEvidence(
  db: ExtendedPrismaClient,
  current: Rfq,
  proposal: OpeningProposal,
  confirmation?: { actorId: string; quotationCount: number },
): Promise<void> {
  const proposed = await proposalEvidence(db, current, proposal);
  if (!proposed) invalidOpeningResult();
  if (!confirmation) return;
  const opened = await decision(db, {
    rfqId: current.id,
    organizationId: current.organizationId,
    ...confirmation,
    rfqVersion: proposal.version + 1,
    proposedBy: proposal.proposedBy,
    outcome: 'OPENED',
  });
  if (
    !opened ||
    opened.sequence <= proposed.sequence ||
    opened.at < proposed.at ||
    opened.at > current.updatedAt ||
    (current.status === 'EVALUATING' && opened.at.getTime() !== current.updatedAt.getTime())
  )
    invalidOpeningResult();
}
