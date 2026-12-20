import { Injectable } from '@nestjs/common';
import { RastaError } from '@rasta/nest-common';
import type { Rfq } from '../generated/prisma';
import type { ExtendedPrismaClient } from '../prisma/prisma.service';
import { EventPublisher } from '../events/publisher';
import { RfqRepository } from './rfq.repository';

/**
 * PUBLISHED → CLOSED with its `RFQ_CLOSED` (ADR-070 § 3): the one transition the close sweeper and a
 * person of the buyer both make — the same command, so they cannot disagree on what a close is.
 *
 * The caller holds the RFQ's lock and has judged, on the database clock read after it, that the
 * deadline has passed; `rfq_guard` refuses a close before `quotation_closing_at` on the database's
 * own clock, whatever writes it.
 * `closedBy` is the person, or null for the sweeper.
 */
@Injectable()
export class RfqClose {
  constructor(
    private readonly repository: RfqRepository,
    private readonly publisher: EventPublisher,
  ) {}

  async close(
    tx: ExtendedPrismaClient,
    rfq: Rfq,
    now: Date,
    closedBy: string | null,
  ): Promise<Rfq> {
    const closed = await this.repository.moveRfq(tx, rfq, 'CLOSED', {
      closedAt: now,
      closedBy,
      updatedAt: now,
    });
    // Both callers must abort the transaction if the read-back cannot attest this exact close.
    if (
      closed.id !== rfq.id ||
      closed.organizationId !== rfq.organizationId ||
      closed.aggregationId !== rfq.aggregationId ||
      closed.status !== 'CLOSED' ||
      closed.version !== rfq.version + 1 ||
      !(closed.closedAt instanceof Date) ||
      closed.closedAt.getTime() !== now.getTime() ||
      closed.closedBy !== closedBy
    ) {
      throw RastaError.internal('Persisted RFQ close is inconsistent');
    }

    await this.publisher.enqueue(tx, {
      eventName: 'RFQ_CLOSED',
      aggregateId: rfq.id,
      organizationId: rfq.organizationId,
      occurredAt: now,
      payload: {
        rfqId: rfq.id,
        organizationId: rfq.organizationId,
        aggregationId: rfq.aggregationId,
        rfqVersion: closed.version,
        quotationClosingAt: rfq.quotationClosingAt.toISOString(),
        trigger: closedBy === null ? 'SWEEPER' : 'MANUAL',
        closedBy,
        closedAt: now.toISOString(),
        // ADR-070 § 9: the sealed quotations standing at its close. Every quotation command holds
        // the RFQ `FOR SHARE` and the caller holds it `FOR UPDATE`, so this count is exactly what
        // the close shuts in: a withdrawal that committed first is out, one queued behind is
        // refused at the deadline (plan PR 8).
        quotationCount: await this.repository.countStandingQuotations(tx, rfq),
      },
    });
    return closed;
  }
}
