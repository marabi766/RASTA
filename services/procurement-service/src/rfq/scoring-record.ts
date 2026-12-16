import { createHash, randomUUID } from 'node:crypto';
import { currentActor, RastaError } from '@rasta/nest-common';
import { canonicalize, SealingError } from '@rasta/sealing';
import { z } from 'zod';
import type { Rfq } from '../generated/prisma';
import type { ExtendedPrismaClient } from '../prisma/prisma.service';
import type { RequestHasher } from '../shared/idempotency';
import { ruleRefusal } from '../shared/refusal';
import { criteriaDigest, issueRfqSchema } from './dto';
import type { RfqKeyProvider } from './key-provider';
import { readQualification, type OpenBid } from './qualification-record';
import { scoringSchema, type Scoring, type ScoringResult } from './qualification.dto';
import { assertScoringAllowed, type Evaluator } from './scoring';

const permanent = new Date('9999-12-31T23:59:59.999Z');
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const recordSchema = z.strictObject({
  actorId: z.string().min(1),
  issuer: digest,
  subject: digest,
  command: scoringSchema,
});
type RecordBody = z.infer<typeof recordSchema>;
type Entry = RecordBody & { at: Date };

export function scoringHasher(
  keys: RfqKeyProvider,
  organizationId: string,
  userId: string,
): RequestHasher {
  const requester = { organizationId, userId };
  return {
    hash: (body) => {
      try {
        return keys.requestDigest(requester, canonicalize(body));
      } catch (error) {
        if (error instanceof SealingError && error.code === 'KEY_UNAVAILABLE')
          throw RastaError.upstreamUnavailable('rfq-key-provider');
        throw error;
      }
    },
    matches: (stored, body) => keys.matchesRequestDigest(stored, requester, canonicalize(body)),
  };
}

// Preserve compareActors' cross-claim equality without retaining raw OIDC claims.
function fingerprint(bid: OpenBid, value: string): string {
  return createHash('sha256')
    .update(canonicalize([bid.id, value]))
    .digest('hex');
}

function evaluator(bid: OpenBid, body: RecordBody): Evaluator {
  return { userId: fingerprint(bid, body.actorId), issuer: body.issuer, subject: body.subject };
}

function decision(bid: OpenBid, command: Scoring): RecordBody {
  const { userId, issuer, subject } = currentActor({ requirePlatformUserId: true });
  if (!issuer || !subject)
    throw ruleRefusal('Unknown evaluator identity', 'qualification', ['ACTOR_IDENTITY_UNKNOWN']);
  return {
    actorId: userId,
    issuer: fingerprint(bid, issuer),
    subject: fingerprint(bid, subject),
    command,
  };
}

function scope(rfq: Rfq, bid: OpenBid): { organizationId: string; endpoint: string } {
  return {
    organizationId: rfq.organizationId,
    endpoint: 'internal:rfq-scoring:v1:' + rfq.id + ':' + bid.id,
  };
}

function binding(rfq: Rfq, bid: OpenBid, key: string, body: RecordBody, at: Date): object {
  return {
    ...scope(rfq, bid),
    key,
    version: rfq.version,
    criteriaDigest: rfq.criteriaDigest,
    revision: bid.revision,
    commitment: bid.contentCommitment,
    supplier: bid.supplierOrganizationId,
    body,
    at: at.toISOString(),
  };
}

function sequence(index: number): string {
  return String(index + 1).padStart(String(Number.MAX_SAFE_INTEGER).length, '0');
}

async function history(
  db: ExtendedPrismaClient,
  keys: RfqKeyProvider,
  rfq: Rfq,
  bid: OpenBid,
): Promise<Entry[]> {
  const qualification = await readQualification(db, keys, rfq, bid);
  if (!qualification?.command.qualified)
    throw ruleRefusal('Qualified quotation required', 'qualification', ['QUOTATION_NOT_QUALIFIED']);
  const where = scope(rfq, bid);
  const rows = await db.idempotencyKey.findMany({ where, orderBy: { key: 'asc' } });
  return rows.map((row, index) => {
    const parsed = recordSchema.safeParse(row.responseBody);
    if (
      !parsed.success ||
      row.organizationId !== where.organizationId ||
      row.endpoint !== where.endpoint ||
      row.key !== sequence(index) ||
      row.state !== 'COMPLETED' ||
      row.responseStatus !== 201 ||
      row.expiresAt.getTime() !== permanent.getTime() ||
      parsed.data.command.quotationId !== bid.id ||
      !scoringHasher(keys, rfq.organizationId, parsed.data.actorId).matches(
        row.requestHash,
        binding(rfq, bid, row.key, parsed.data, row.createdAt),
      )
    )
      throw RastaError.internal('Invalid scoring history');
    return { ...parsed.data, at: row.createdAt };
  });
}

function receipt(rfq: Rfq, bid: OpenBid, command: Scoring, at: Date): ScoringResult {
  const common = {
    rfqId: rfq.id,
    quotationId: bid.id,
    revision: bid.revision,
    decidedAt: at.toISOString(),
  };
  return command.kind === 'RECUSAL'
    ? { ...common, decision: 'RECUSED' }
    : { ...common, decision: 'SCORED', scoreRevision: (command.expectedRevision ?? 0) + 1 };
}

export async function replayScoring(
  db: ExtendedPrismaClient,
  keys: RfqKeyProvider,
  rfq: Rfq,
  bid: OpenBid,
  command: Scoring,
): Promise<ScoringResult> {
  const requested = decision(bid, command);
  const rows = await history(db, keys, rfq, bid);
  const match = rows.find(
    (row) =>
      row.actorId === requested.actorId && canonicalize(row.command) === canonicalize(command),
  );
  if (!match) throw RastaError.internal('Invalid scoring replay');
  if (match.issuer !== requested.issuer || match.subject !== requested.subject)
    throw RastaError.forbidden('Evaluator identity changed');
  return receipt(rfq, bid, command, match.at);
}

// Called under the same RFQ lock and HTTP fence as qualification.
export async function recordScoring(
  tx: ExtendedPrismaClient,
  keys: RfqKeyProvider,
  rfq: Rfq,
  bid: OpenBid,
  command: Scoring,
  freshTime: () => Promise<Date>,
): Promise<ScoringResult> {
  const body = decision(bid, command);
  const rows = await history(tx, keys, rfq, bid);
  const criteria = await tx.rfqCriterion.findMany({
    where: { organizationId: rfq.organizationId, rfqId: rfq.id },
    orderBy: { position: 'asc' },
    select: { code: true, label: true, weightBp: true, maxScore: true, scoringMethod: true },
  });
  const frozen = issueRfqSchema.shape.criteria.safeParse(criteria);
  if (
    !frozen.success ||
    frozen.data.length !== rfq.criteriaCount ||
    criteriaDigest(frozen.data) !== rfq.criteriaDigest
  )
    throw RastaError.internal('Invalid frozen criteria');
  assertScoringAllowed(
    rows.map((row) => ({ evaluator: evaluator(bid, row), command: row.command })),
    { evaluator: evaluator(bid, body), command },
    frozen.data,
  );
  const at = await freshTime();
  const key = sequence(rows.length);
  const requestHash = scoringHasher(keys, rfq.organizationId, body.actorId).hash(
    binding(rfq, bid, key, body, at),
  );
  await tx.idempotencyKey.create({
    data: {
      ...scope(rfq, bid),
      key,
      requestHash,
      responseBody: body,
      state: 'COMPLETED',
      responseStatus: 201,
      claimToken: randomUUID(),
      createdAt: at,
      expiresAt: permanent,
    },
  });
  return receipt(rfq, bid, command, at);
}
