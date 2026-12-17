import { Prisma } from '../generated/prisma';
import type { PrismaService } from '../prisma/prisma.service';
import type { AuditEventRecord } from './audit.mapper';
import { AuditRepository, type IngestOutcome } from './audit.repository';

const record: AuditEventRecord = {
  id: 'audit-sample',
  occurredAt: new Date('2026-09-15T12:00:00Z'),
  actorType: 'SYSTEM',
  actorId: 'asset-service',
  actorRoles: [],
  organizationId: 'org-sample',
  action: 'asset.decommissioned',
  resourceType: 'Asset',
  resourceId: 'asset-sample',
  outcome: 'SUCCESS',
  occurrenceCount: 1,
  sourceService: 'asset-service',
  sourceServiceVersion: null,
  sourceEventId: 'event-sample',
  sourceEventName: 'ASSET_DECOMMISSIONED',
  sourceTopic: 'rasta.asset.v1',
  correlationId: 'corr-sample',
  causationId: null,
  traceparent: null,
  sourceStreamSeq: null,
};
const consumerName = 'consumer-sample';
const marker = { eventId: record.sourceEventId, consumerName };
const lookup = {
  where: { eventId_consumerName: marker },
  select: { eventId: true },
};

function collision(target: string[]): Prisma.PrismaClientKnownRequestError {
  return new Prisma.PrismaClientKnownRequestError('unique constraint', {
    code: 'P2002',
    clientVersion: 'test',
    meta: { target },
  });
}

function fixture() {
  const tx = {
    processedEvent: { findUnique: jest.fn().mockResolvedValue(null), create: jest.fn() },
    $executeRaw: jest.fn().mockResolvedValue(1),
    $queryRaw: jest
      .fn()
      .mockResolvedValue([{ head_hash: null, recorded_at: record.occurredAt, sequence_no: 1n }]),
    auditEvent: { create: jest.fn() },
    organizationRef: { upsert: jest.fn() },
    paymentReconciliationEvidence: { create: jest.fn() },
  };
  const committed = jest.fn().mockResolvedValue(null);
  const client = {
    $transaction: (work: (transaction: typeof tx) => Promise<IngestOutcome>) => work(tx),
    processedEvent: { findUnique: committed },
  };
  const repository = new AuditRepository({ client } as unknown as PrismaService);
  return { repository, tx, committed };
}

describe('AuditRepository.ingest chain head advancement', () => {
  // Exercise both optional writes so a skipped projection cannot hide a late guard.
  const projection = {
    kind: 'CREATED',
    organizationId: 'org-sample',
    parentOrganizationId: null,
    hierarchyPath: null,
    hierarchyDepth: 0,
    status: 'ACTIVE',
    observedAt: record.occurredAt,
  } as const;
  const evidence = {
    projectionVersion: 1,
    organizationId: projection.organizationId,
    eventName: 'PAYMENT_RECONCILIATION_RESOLVED',
    paymentIntentId: 'intent-sample',
    kind: 'REFUND',
    operatorAction: null,
    actor: null,
    resolution: 'REFUNDED',
    resolvedBy: 'PAYMENT_RECONCILER',
    providerOutcome: null,
    resolutionId: null,
    requeueId: null,
    proposedBy: null,
    approvedBy: null,
    evidenceReference: null,
    fourEyes: null,
  } as const;

  it.each([0, 2, -1, 1.5, NaN, '1', true, null, undefined, { count: 1 }])(
    'aborts before the marker and projections for an UPDATE count of %p',
    async (count) => {
      const { repository, tx, committed } = fixture();
      tx.$executeRaw.mockResolvedValueOnce(1).mockResolvedValueOnce(count);

      await expect(
        repository.ingest(record, consumerName, projection, evidence),
      ).rejects.toMatchObject({
        code: 'INTERNAL_ERROR',
        message: 'Audit chain head update must affect exactly one row',
      });

      expect(tx.auditEvent.create).toHaveBeenCalledTimes(1);
      expect(tx.$executeRaw).toHaveBeenCalledTimes(2);
      expect(tx.$executeRaw.mock.calls[1][0][0]).toContain('UPDATE audit_chain_head');
      expect(tx.processedEvent.create).not.toHaveBeenCalled();
      expect(tx.organizationRef.upsert).not.toHaveBeenCalled();
      expect(tx.paymentReconciliationEvidence.create).not.toHaveBeenCalled();
      expect(committed).not.toHaveBeenCalled();
    },
  );

  it('records the delivery and projections when an existing head advances once', async () => {
    const { repository, tx } = fixture();
    // ON CONFLICT DO NOTHING may affect zero rows when the head already exists.
    tx.$executeRaw.mockResolvedValueOnce(0).mockResolvedValueOnce(1);

    await expect(repository.ingest(record, consumerName, projection, evidence)).resolves.toBe(
      'WRITTEN',
    );

    expect(tx.processedEvent.create).toHaveBeenCalledWith({ data: marker });
    expect(tx.organizationRef.upsert).toHaveBeenCalledTimes(1);
    expect(tx.$executeRaw.mock.calls[2][0][0]).toContain('INSERT INTO organization_ref');
    expect(tx.paymentReconciliationEvidence.create).toHaveBeenCalledWith({
      data: {
        ...evidence,
        sourceEventId: record.sourceEventId,
        auditEventId: record.id,
        occurredAt: record.occurredAt,
      },
    });
  });
});

describe('AuditRepository.ingest replay confirmation', () => {
  it('skips the chain when the marker is already committed', async () => {
    const { repository, tx, committed } = fixture();
    tx.processedEvent.findUnique.mockResolvedValue(marker);
    await expect(repository.ingest(record, consumerName)).resolves.toBe('DUPLICATE');
    expect(tx.processedEvent.findUnique).toHaveBeenCalledWith(lookup);
    expect(tx.$executeRaw).not.toHaveBeenCalled();
    expect(committed).not.toHaveBeenCalled();
  });

  it('confirms the winning commit after concurrent deliveries both miss the marker', async () => {
    const { repository, tx, committed } = fixture();
    // Both initial reads miss. The losing insert waits on the winner's unique key.
    const winner = repository.ingest(record, consumerName);
    tx.auditEvent.create.mockResolvedValueOnce({}).mockImplementationOnce(async () => {
      await winner;
      committed.mockResolvedValue(marker);
      throw collision(['occurred_at', 'source_event_id', 'source_topic']);
    });
    const replay = repository.ingest({ ...record, id: 'audit-replay' }, consumerName);
    await expect(Promise.all([winner, replay])).resolves.toEqual(['WRITTEN', 'DUPLICATE']);
    expect(tx.processedEvent.findUnique).toHaveBeenCalledTimes(2);
    expect(tx.processedEvent.create).toHaveBeenCalledTimes(1);
    expect(tx.processedEvent.create).toHaveBeenCalledWith({ data: marker });
    expect(committed).toHaveBeenCalledTimes(1);
    expect(committed).toHaveBeenCalledWith(lookup);
  });

  it('propagates an unrelated audit key collision even with neighboring markers', async () => {
    const { repository, tx, committed } = fixture();
    const error = collision(['id', 'occurred_at']);
    tx.auditEvent.create.mockRejectedValue(error);
    const neighbors = [
      { ...marker, consumerName: 'another-consumer' },
      { ...marker, eventId: 'another-event' },
    ];
    committed.mockImplementation(async ({ where }: typeof lookup) => {
      const key = where.eventId_consumerName;
      return (
        neighbors.find((m) => m.eventId === key.eventId && m.consumerName === key.consumerName) ??
        null
      );
    });
    await expect(repository.ingest(record, consumerName)).rejects.toBe(error);
    expect(committed).toHaveBeenCalledWith(lookup);
  });

  it('requires a committed marker even if the reported constraint is the marker key', async () => {
    const { repository, tx, committed } = fixture();
    const error = collision(['event_id', 'consumer_name']);
    tx.processedEvent.create.mockRejectedValue(error);
    await expect(repository.ingest(record, consumerName)).rejects.toBe(error);
    expect(committed).toHaveBeenCalledWith(lookup);
  });

  it('propagates a failed confirmation read for retry', async () => {
    const { repository, tx, committed } = fixture();
    tx.auditEvent.create.mockRejectedValue(collision(['id']));
    const unavailable = new Error('marker lookup unavailable');
    committed.mockRejectedValue(unavailable);
    await expect(repository.ingest(record, consumerName)).rejects.toBe(unavailable);
  });

  it('never classifies a non-Prisma error by code alone', async () => {
    const { repository, tx, committed } = fixture();
    const error = Object.assign(new Error('write failed'), { code: 'P2002' });
    tx.auditEvent.create.mockRejectedValue(error);
    await expect(repository.ingest(record, consumerName)).rejects.toBe(error);
    expect(committed).not.toHaveBeenCalled();
  });
});
