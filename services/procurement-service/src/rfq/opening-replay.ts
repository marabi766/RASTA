import { isDeepStrictEqual } from 'node:util';
import { eventEnvelopeSchema } from '@rasta/contracts';
import { RastaError } from '@rasta/nest-common';
import { PROCUREMENT_TOPIC, SERVICE_NAME } from '../config/env';
import type { ProcurementEventPayload } from '../events/events';
import { RFQ_AGGREGATE_TYPE } from '../events/routing';
import type { Rfq } from '../generated/prisma';
import type { ExtendedPrismaClient } from '../prisma/prisma.service';
import type { OpeningProposal } from './opening.dto';
import { canTransitionRfq, CLOSED_RFQ_STATES } from './rfq.state-machine';

const CLOSED_VERSION = 2;
const OPENING_EVENT_VERSION = 1;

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

/** Read the local transaction's evidence even if the relay has not published it yet. */
async function decision(
  db: ExtendedPrismaClient,
  expected: Decision,
  proposalTime?: Date,
): Promise<{ at: Date; sequence: bigint }> {
  const { organizationId, rfqId, actorId } = expected;
  const eventName = proposalTime ? 'RFQ_OPENING' : 'QUOTATIONS_OPENED';
  const rows = await db.outboxMessage.findMany({
    where: {
      organizationId,
      aggregateType: RFQ_AGGREGATE_TYPE,
      aggregateId: rfqId,
      topic: PROCUREMENT_TOPIC,
      partitionKey: rfqId,
      eventName,
      ...(proposalTime && {
        createdAt: proposalTime,
        payload: { path: ['payload'], equals: expected },
      }),
    },
    // Multiple proposals are legal, but only one opening can commit.
    orderBy: { streamSeq: 'asc' },
    take: proposalTime ? 1 : 2,
    select: { id: true, eventVersion: true, payload: true, createdAt: true, streamSeq: true },
  });
  const [row] = rows;
  if (!row?.streamSeq || rows.length !== 1) invalidOpeningResult();
  const parsed = eventEnvelopeSchema.safeParse(row.payload);
  if (!parsed.success) invalidOpeningResult();
  const event = parsed.data;
  if (
    event.eventId !== row.id ||
    event.eventName !== eventName ||
    event.eventVersion !== OPENING_EVENT_VERSION ||
    event.eventVersion !== row.eventVersion ||
    event.producer !== SERVICE_NAME ||
    event.tenantId !== organizationId ||
    event.aggregateType !== RFQ_AGGREGATE_TYPE ||
    event.aggregateId !== rfqId ||
    event.streamKey !== rfqId ||
    event.streamSeq !== Number(row.streamSeq) ||
    event.occurredAt !== row.createdAt.toISOString() ||
    (proposalTime && event.occurredAt !== proposalTime.toISOString()) ||
    event.actor?.type !== 'USER' ||
    event.actor.id !== actorId ||
    event.anonymous ||
    !isDeepStrictEqual(event.payload, expected)
  )
    invalidOpeningResult();
  return { at: row.createdAt, sequence: row.streamSeq };
}

export async function assertOpeningEvidence(
  db: ExtendedPrismaClient,
  current: Rfq,
  proposal: OpeningProposal,
  confirmation?: { actorId: string; quotationCount: number },
): Promise<void> {
  const { rfqId, version, proposedBy, proposedAt } = proposal;
  const scope = { rfqId, organizationId: current.organizationId };
  const proposed = await decision(
    db,
    {
      ...scope,
      rfqVersion: version,
      actorId: proposedBy,
      outcome: 'PROPOSED',
    },
    new Date(proposedAt),
  );
  if (!confirmation) return;
  const opened = await decision(db, {
    ...scope,
    ...confirmation,
    rfqVersion: version + 1,
    proposedBy,
    outcome: 'OPENED',
  });
  if (
    opened.sequence <= proposed.sequence ||
    opened.at < proposed.at ||
    opened.at > current.updatedAt ||
    (current.status === 'EVALUATING' && opened.at.getTime() !== current.updatedAt.getTime())
  )
    invalidOpeningResult();
}
