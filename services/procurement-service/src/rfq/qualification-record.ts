import { randomUUID } from 'node:crypto';
import { isoDateTime } from '@rasta/contracts';
import { RastaError } from '@rasta/nest-common';
import { canonicalize, SealingError } from '@rasta/sealing';
import { z } from 'zod';
import type { Quotation, Rfq } from '../generated/prisma';
import type { ExtendedPrismaClient } from '../prisma/prisma.service';
import type { RfqKeyProvider } from './key-provider';
import {
  qualificationSchema,
  type Qualification,
  type QualificationResult,
} from './qualification.dto';

export type OpenBid = Pick<
  Quotation,
  'id' | 'supplierOrganizationId' | 'revision' | 'contentCommitment'
>;
const permanent = new Date('9999-12-31T23:59:59.999Z');
const recorded = z.strictObject({
  actorId: z.string().min(1),
  command: qualificationSchema,
  eligibleAsOf: z.string().check(isoDateTime()).nullable(),
});
type Recorded = z.infer<typeof recorded>;

// One insert-only internal completion per RFQ/quotation, independent of HTTP keys,
// actors and their replay windows. The MAC also pins the opened revision.
function scope(rfq: Rfq, bid: OpenBid): { organizationId: string; endpoint: string; key: string } {
  return {
    organizationId: rfq.organizationId,
    endpoint: `internal:rfq-qualification:v1:${rfq.id}`,
    key: bid.id,
  };
}

function binding(rfq: Rfq, bid: OpenBid, body: Recorded, at: Date): string {
  return canonicalize({
    ...scope(rfq, bid),
    version: rfq.version,
    revision: bid.revision,
    supplierOrganizationId: bid.supplierOrganizationId,
    commitment: bid.contentCommitment,
    body,
    at: at.toISOString(),
  });
}

function result(rfq: Rfq, bid: OpenBid, command: Qualification, at: Date): QualificationResult {
  return {
    rfqId: rfq.id,
    quotationId: bid.id,
    revision: bid.revision,
    decision: command.qualified ? 'QUALIFIED' : 'DISQUALIFIED',
    decidedAt: at.toISOString(),
  };
}

export async function readQualification(
  db: ExtendedPrismaClient,
  keys: RfqKeyProvider,
  rfq: Rfq,
  bid: OpenBid,
): Promise<(Recorded & { at: Date }) | undefined> {
  const where = scope(rfq, bid);
  const row = await db.idempotencyKey.findFirst({ where });
  if (!row) return undefined;
  const parsed = recorded.safeParse(row.responseBody);
  if (
    !parsed.success ||
    row.organizationId !== where.organizationId ||
    row.endpoint !== where.endpoint ||
    row.key !== bid.id ||
    row.state !== 'COMPLETED' ||
    row.responseStatus !== 201 ||
    row.expiresAt.getTime() !== permanent.getTime() ||
    parsed.data.command.quotationId !== bid.id ||
    parsed.data.command.qualified !== (parsed.data.eligibleAsOf !== null) ||
    !keys.matchesRequestDigest(
      row.requestHash,
      { organizationId: rfq.organizationId, userId: parsed.data.actorId },
      binding(rfq, bid, parsed.data, row.createdAt),
    )
  )
    throw RastaError.internal('Invalid qualification record');

  return { ...parsed.data, at: row.createdAt };
}

export async function previousQualification(
  db: ExtendedPrismaClient,
  keys: RfqKeyProvider,
  rfq: Rfq,
  bid: OpenBid,
  actorId: string,
  command: Qualification,
): Promise<QualificationResult | undefined> {
  const prior = await readQualification(db, keys, rfq, bid);
  if (!prior) return undefined;
  if (prior.actorId !== actorId || canonicalize(prior.command) !== canonicalize(command))
    throw new RastaError('CONFLICT', 'Quotation already decided');
  return result(rfq, bid, command, prior.at);
}

export async function recordQualification(
  tx: ExtendedPrismaClient,
  keys: RfqKeyProvider,
  rfq: Rfq,
  bid: OpenBid,
  body: Recorded,
  at: Date,
): Promise<QualificationResult> {
  let requestHash: string;
  try {
    requestHash = keys.requestDigest(
      { organizationId: rfq.organizationId, userId: body.actorId },
      binding(rfq, bid, body, at),
    );
  } catch (error) {
    if (error instanceof SealingError && error.code === 'KEY_UNAVAILABLE')
      throw RastaError.upstreamUnavailable('rfq-key-provider');
    throw error;
  }
  await tx.idempotencyKey.create({
    data: {
      ...scope(rfq, bid),
      claimToken: randomUUID(),
      requestHash,
      state: 'COMPLETED',
      responseStatus: 201,
      responseBody: body,
      createdAt: at,
      expiresAt: permanent,
    },
  });
  return result(rfq, bid, body.command, at);
}
