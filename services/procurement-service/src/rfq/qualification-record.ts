import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { isoDateTime } from '@rasta/contracts';
import { RastaError } from '@rasta/nest-common';
import { canonicalize, SealingError } from '@rasta/sealing';
import { z } from 'zod';
import type { IdempotencyKey, Quotation, Rfq } from '../generated/prisma';
import type { ExtendedPrismaClient } from '../prisma/prisma.service';
import { evaluatorIdentity, evaluatorIdentitySchema } from './evaluator-identity';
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
  // Older receipts remain readable for replay but cannot prove selector separation.
  identity: evaluatorIdentitySchema.optional(),
  command: qualificationSchema,
  eligibleAsOf: z.string().check(isoDateTime()).nullable(),
});
type Recorded = z.infer<typeof recorded>;
type Opening = Pick<Rfq, 'id' | 'organizationId' | 'version' | 'updatedAt'>;
type Pending = { pendingHash: string };
const pending = 'PENDING';
const decided = 'DECIDED';

// One insert-only internal completion per RFQ/quotation, independent of HTTP keys,
// actors and their replay windows. The MAC also pins the opened revision.
function scope(
  rfq: Opening,
  bid: OpenBid,
): { organizationId: string; endpoint: string; key: string } {
  return {
    organizationId: rfq.organizationId,
    endpoint: `internal:rfq-qualification:v1:${rfq.id}`,
    key: bid.id,
  };
}

function headScope(rfq: Opening, bid: OpenBid): ReturnType<typeof scope> {
  return { ...scope(rfq, bid), endpoint: `internal:rfq-qualification-head:v1:${rfq.id}` };
}

function headBinding(rfq: Opening, bid: OpenBid, decisionHash: string | null): string {
  return canonicalize({
    ...headScope(rfq, bid),
    version: rfq.version,
    openedAt: rfq.updatedAt.toISOString(),
    revision: bid.revision,
    supplierOrganizationId: bid.supplierOrganizationId,
    commitment: bid.contentCommitment,
    decisionHash,
  });
}

// Only the opening transaction can establish that a bid has never been decided.
export async function initializeQualifications(
  tx: ExtendedPrismaClient,
  keys: RfqKeyProvider,
  rfq: Opening,
  bids: readonly OpenBid[],
): Promise<void> {
  if (!bids.length) return;
  const { count } = await tx.idempotencyKey.createMany({
    data: bids.map((bid) => ({
      ...headScope(rfq, bid),
      claimToken: randomUUID(),
      requestHash: keys.requestDigest(
        { organizationId: rfq.organizationId, userId: rfq.id },
        headBinding(rfq, bid, null),
      ),
      state: 'COMPLETED',
      responseStatus: 201,
      responseBody: pending,
      createdAt: rfq.updatedAt,
      expiresAt: permanent,
    })),
  });
  if (count !== bids.length) throw RastaError.internal('Incomplete qualification evidence');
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

type QualificationState = (Pending & { decision?: never }) | { decision: Recorded & { at: Date } };

export async function readQualification(
  db: ExtendedPrismaClient,
  keys: RfqKeyProvider,
  rfq: Rfq,
  bid: OpenBid,
): Promise<QualificationState> {
  const [record] = await readQualifications(db, keys, rfq, [bid]);
  if (!record) throw RastaError.internal('Missing qualification evidence');
  return record.state;
}

// Read decisions and their heads in one snapshot, including during unlocked preflight.
export async function readQualifications(
  db: ExtendedPrismaClient,
  keys: RfqKeyProvider,
  rfq: Rfq,
  bids: readonly OpenBid[],
): Promise<{ bid: OpenBid; state: QualificationState }[]> {
  const first = bids[0];
  if (!first) return [];
  const rows = await db.idempotencyKey.findMany({
    where: {
      organizationId: rfq.organizationId,
      endpoint: { in: [scope(rfq, first).endpoint, headScope(rfq, first).endpoint] },
      key: { in: bids.map((bid) => bid.id) },
    },
  });
  const grouped = new Map<string, IdempotencyKey[]>();
  for (const row of rows) {
    const group = grouped.get(row.key) ?? [];
    group.push(row);
    grouped.set(row.key, group);
  }
  return bids.map((bid) => ({
    bid,
    state: verifyQualification(keys, rfq, bid, grouped.get(bid.id) ?? []),
  }));
}

function verifyQualification(
  keys: RfqKeyProvider,
  rfq: Rfq,
  bid: OpenBid,
  rows: readonly IdempotencyKey[],
): QualificationState {
  const where = scope(rfq, bid);
  const headKey = headScope(rfq, bid);
  const row = rows.find((entry) => entry.endpoint === where.endpoint);
  const head = rows.find((entry) => entry.endpoint === headKey.endpoint);
  if (
    !head ||
    rows.length !== (row ? 2 : 1) ||
    head.organizationId !== headKey.organizationId ||
    head.key !== headKey.key ||
    head.state !== 'COMPLETED' ||
    head.responseStatus !== 201 ||
    head.createdAt.getTime() !== rfq.updatedAt.getTime() ||
    head.expiresAt.getTime() !== permanent.getTime() ||
    head.responseBody !== (row ? decided : pending) ||
    !keys.matchesRequestDigest(
      head.requestHash,
      { organizationId: rfq.organizationId, userId: rfq.id },
      headBinding(rfq, bid, row?.requestHash ?? null),
    )
  )
    throw RastaError.internal('Invalid qualification evidence');
  if (!row) return { pendingHash: head.requestHash };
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

  return { decision: { ...parsed.data, at: row.createdAt } };
}

export async function previousQualification(
  db: ExtendedPrismaClient,
  keys: RfqKeyProvider,
  rfq: Rfq,
  bid: OpenBid,
  actorId: string,
  command: Qualification,
): Promise<(Pending & { receipt?: never }) | { receipt: QualificationResult }> {
  const state = await readQualification(db, keys, rfq, bid);
  const prior = state.decision;
  if (!prior) return state;
  if (prior.actorId !== actorId || canonicalize(prior.command) !== canonicalize(command))
    throw new RastaError('CONFLICT', 'Quotation already decided');
  return { receipt: result(rfq, bid, command, prior.at) };
}

export async function recordQualification(
  tx: ExtendedPrismaClient,
  keys: RfqKeyProvider,
  rfq: Rfq,
  bid: OpenBid,
  decision: Omit<Recorded, 'identity'>,
  at: Date,
  pendingHash: string,
): Promise<QualificationResult> {
  let body: typeof decision & { identity: ReturnType<typeof evaluatorIdentity> };
  let requestHash: string;
  let headHash: string;
  try {
    body = { ...decision, identity: evaluatorIdentity(keys, rfq, decision.actorId) };
    requestHash = keys.requestDigest(
      { organizationId: rfq.organizationId, userId: body.actorId },
      binding(rfq, bid, body, at),
    );
    headHash = keys.requestDigest(
      { organizationId: rfq.organizationId, userId: rfq.id },
      headBinding(rfq, bid, requestHash),
    );
  } catch (error) {
    if (error instanceof SealingError && error.code === 'KEY_UNAVAILABLE')
      throw RastaError.upstreamUnavailable('rfq-key-provider');
    throw error;
  }
  const expected = {
    ...scope(rfq, bid),
    claimToken: randomUUID(),
    requestHash,
    state: 'COMPLETED',
    responseStatus: 201,
    responseBody: body,
    createdAt: at,
    expiresAt: permanent,
  } satisfies IdempotencyKey;
  // Keep the signed command and both timestamps independent of the Prisma input.
  const copy = recorded.safeParse(body);
  if (!copy.success) throw RastaError.internal('Invalid qualification record');
  const { count } = await tx.idempotencyKey.updateMany({
    where: { ...headScope(rfq, bid), state: 'COMPLETED', requestHash: pendingHash },
    data: { requestHash: headHash, responseBody: decided },
  });
  if (count !== 1) throw RastaError.internal('Qualification evidence changed');
  const inserted = await tx.idempotencyKey.create({
    data: {
      ...expected,
      responseBody: copy.data,
      createdAt: new Date(at),
      expiresAt: new Date(permanent),
    },
  });
  if (!isDeepStrictEqual(inserted, expected))
    throw RastaError.internal('Persisted RFQ qualification receipt is inconsistent');
  return result(rfq, bid, body.command, at);
}
