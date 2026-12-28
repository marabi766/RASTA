import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { compareActors, currentActor, RastaError } from '@rasta/nest-common';
import { canonicalize, SealingError } from '@rasta/sealing';
import { z } from 'zod';
import type { IdempotencyKey, Rfq } from '../generated/prisma';
import type { ExtendedPrismaClient } from '../prisma/prisma.service';
import type { RequestHasher } from '../shared/idempotency';
import { ruleRefusal } from '../shared/refusal';
import { criteriaDigest, issueRfqSchema, type Criterion } from './dto';
import { distinctFromSelector, evaluatorIdentity } from './evaluator-identity';
import type { RfqKeyProvider } from './key-provider';
import { readQualification, readQualifications, type OpenBid } from './qualification-record';
import {
  scoringSchema,
  type EvaluationMatrix,
  type Scoring,
  type ScoringResult,
} from './qualification.dto';
import { assertScoringAllowed, rankTotals, weightedTotal, type Evaluator } from './scoring';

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
type Head = { count: number; tailDigest: string | null };
type Qualification = { actorId: string; at: Date };
type Address = { organizationId: string; endpoint: string; key: string };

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

function evaluator(bid: OpenBid, body: Omit<RecordBody, 'command'>): Evaluator {
  return { userId: fingerprint(bid, body.actorId), issuer: body.issuer, subject: body.subject };
}

function scoringIdentity(bid: OpenBid): Omit<RecordBody, 'command'> {
  const { userId, issuer, subject } = currentActor({ requirePlatformUserId: true });
  if (!issuer?.trim() || !subject?.trim())
    throw ruleRefusal('Unknown evaluator identity', 'qualification', ['ACTOR_IDENTITY_UNKNOWN']);
  return {
    actorId: userId,
    issuer: fingerprint(bid, issuer),
    subject: fingerprint(bid, subject),
  };
}

function decision(bid: OpenBid, command: Scoring): RecordBody {
  return { ...scoringIdentity(bid), command };
}

// Match all three claims exactly. An alias rejected by the write path cannot read revisions.
function ownProgress(
  bid: OpenBid,
  entries: readonly Entry[],
): EvaluationMatrix['ownScoring'][number] | null {
  const actor = scoringIdentity(bid);
  const revisions = new Map<string, number>();
  for (const entry of entries) {
    if (
      entry.actorId !== actor.actorId ||
      entry.issuer !== actor.issuer ||
      entry.subject !== actor.subject
    )
      continue;
    if (entry.command.kind === 'RECUSAL') return { quotationId: bid.id, revisions: null };
    const { criterionCode } = entry.command;
    revisions.set(criterionCode, (revisions.get(criterionCode) ?? 0) + 1);
  }
  if (!revisions.size) return null;
  return {
    quotationId: bid.id,
    revisions: Array.from(revisions, ([criterionCode, revision]) => ({ criterionCode, revision })),
  };
}

function scope(rfq: Rfq, bid: OpenBid): { organizationId: string; endpoint: string } {
  return {
    organizationId: rfq.organizationId,
    endpoint: 'internal:rfq-scoring:v1:' + rfq.id + ':' + bid.id,
  };
}

function headScope(rfq: Rfq, bid: OpenBid): Address {
  return {
    organizationId: rfq.organizationId,
    endpoint: 'internal:rfq-scoring-head:v1:' + rfq.id,
    key: bid.id,
  };
}

function binding(
  rfq: Rfq,
  bid: OpenBid,
  address: Address,
  body: RecordBody | Head,
  at: Date,
): object {
  return {
    ...address,
    version: rfq.version,
    criteriaDigest: rfq.criteriaDigest,
    revision: bid.revision,
    commitment: bid.contentCommitment,
    supplier: bid.supplierOrganizationId,
    body,
    at: at.toISOString(),
  };
}

// Chain the salted decision MACs in sequence order. The head has its own MAC and
// lives outside the decision namespace, including when there are no decisions.
function advance(head: Head, requestHash: string): Head {
  return {
    count: head.count + 1,
    tailDigest: createHash('sha256')
      .update(canonicalize([head.tailDigest, requestHash]))
      .digest('hex'),
  };
}

function signedHead(
  keys: RfqKeyProvider,
  rfq: Rfq,
  bid: OpenBid,
  qualification: Qualification,
  body: Head,
): { responseBody: Head; requestHash: string } {
  return {
    responseBody: body,
    requestHash: scoringHasher(keys, rfq.organizationId, qualification.actorId).hash(
      binding(rfq, bid, headScope(rfq, bid), body, qualification.at),
    ),
  };
}

// Only a new positive qualification may establish an empty history. Never
// reconstruct a missing head from a potentially truncated prefix.
export async function initializeScoring(
  tx: ExtendedPrismaClient,
  keys: RfqKeyProvider,
  rfq: Rfq,
  bid: OpenBid,
  qualification: Qualification,
): Promise<void> {
  await tx.idempotencyKey.create({
    data: {
      ...headScope(rfq, bid),
      ...signedHead(keys, rfq, bid, qualification, { count: 0, tailDigest: null }),
      state: 'COMPLETED',
      responseStatus: 201,
      claimToken: randomUUID(),
      createdAt: qualification.at,
      expiresAt: permanent,
    },
  });
}

function sequence(index: number): string {
  return String(index + 1).padStart(String(Number.MAX_SAFE_INTEGER).length, '0');
}

type ScoringHistory = {
  entries: Entry[];
  head: Head;
  headHash: string;
  qualification: Qualification;
};

async function history(
  db: ExtendedPrismaClient,
  keys: RfqKeyProvider,
  rfq: Rfq,
  bid: OpenBid,
): Promise<ScoringHistory> {
  const { decision: qualification } = await readQualification(db, keys, rfq, bid);
  if (!qualification?.command.qualified)
    throw ruleRefusal('Qualified quotation required', 'qualification', ['QUOTATION_NOT_QUALIFIED']);
  const rows = await db.idempotencyKey.findMany({
    where: scope(rfq, bid),
    orderBy: { key: 'asc' },
  });
  const stored = await db.idempotencyKey.findFirst({ where: headScope(rfq, bid) });
  return verifyHistory(keys, rfq, bid, qualification, rows, stored);
}

function verifyHistory(
  keys: RfqKeyProvider,
  rfq: Rfq,
  bid: OpenBid,
  qualification: Qualification,
  rows: readonly IdempotencyKey[],
  stored: IdempotencyKey | null | undefined,
): ScoringHistory {
  const where = scope(rfq, bid);
  let head: Head = { count: 0, tailDigest: null };
  const entries = rows.map((row, index) => {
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
        binding(rfq, bid, { ...where, key: row.key }, parsed.data, row.createdAt),
      )
    )
      throw RastaError.internal('Invalid scoring history');
    head = advance(head, row.requestHash);
    return { ...parsed.data, at: row.createdAt };
  });
  const address = headScope(rfq, bid);
  if (
    !stored ||
    stored.organizationId !== address.organizationId ||
    stored.endpoint !== address.endpoint ||
    stored.key !== address.key ||
    stored.state !== 'COMPLETED' ||
    stored.responseStatus !== 201 ||
    stored.createdAt.getTime() !== qualification.at.getTime() ||
    stored.expiresAt.getTime() !== permanent.getTime() ||
    !isDeepStrictEqual(stored.responseBody, head) ||
    !scoringHasher(keys, rfq.organizationId, qualification.actorId).matches(
      stored.requestHash,
      binding(rfq, bid, address, head, qualification.at),
    )
  )
    throw RastaError.internal('Invalid scoring history');
  return { entries, head, headHash: stored.requestHash, qualification };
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
  const { entries } = await history(db, keys, rfq, bid);
  const match = entries.find(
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
  const { entries, head, headHash, qualification } = await history(tx, keys, rfq, bid);
  const criteria = await frozenCriteria(tx, rfq);
  assertScoringAllowed(
    entries.map((row) => ({ evaluator: evaluator(bid, row), command: row.command })),
    { evaluator: evaluator(bid, body), command },
    criteria,
  );
  const at = await freshTime();
  const address = { ...scope(rfq, bid), key: sequence(head.count) };
  const requestHash = scoringHasher(keys, rfq.organizationId, body.actorId).hash(
    binding(rfq, bid, address, body, at),
  );
  const expected = {
    ...address,
    requestHash,
    responseBody: body,
    state: 'COMPLETED',
    responseStatus: 201,
    claimToken: randomUUID(),
    createdAt: at,
    expiresAt: permanent,
  } satisfies IdempotencyKey;
  // Keep the signed command and timestamps independent of mutable Prisma input.
  const copy = recordSchema.safeParse(body);
  if (!copy.success) throw RastaError.internal('Invalid scoring entry');
  const updated = await tx.idempotencyKey.updateMany({
    where: { ...headScope(rfq, bid), requestHash: headHash, state: 'COMPLETED' },
    data: signedHead(keys, rfq, bid, qualification, advance(head, requestHash)),
  });
  if (updated.count !== 1) throw RastaError.internal('Invalid scoring history');
  const inserted = await tx.idempotencyKey.create({
    data: {
      ...expected,
      responseBody: copy.data,
      createdAt: new Date(at),
      expiresAt: new Date(permanent),
    },
  });
  if (!isDeepStrictEqual(inserted, expected))
    throw RastaError.internal('Persisted RFQ scoring entry is inconsistent');
  return receipt(rfq, bid, command, at);
}

async function frozenCriteria(tx: ExtendedPrismaClient, rfq: Rfq): Promise<Criterion[]> {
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
  return frozen.data;
}

// The tag selects one quotation. It is not proof of identity or authorization.
function disqualificationTag(rfq: Rfq, actorId: string, quotationId: string): string {
  return createHash('sha256')
    .update(
      JSON.stringify(['rfq-disqualification:v1', rfq.organizationId, actorId, rfq.id, quotationId]),
    )
    .digest('hex');
}

// Called under the RFQ lock with the standing subset of the authenticated opening.
// Never short-circuit on an incomplete bid: all other evidence must still verify.
export async function evaluationMatrix(
  tx: ExtendedPrismaClient,
  keys: RfqKeyProvider,
  rfq: Rfq,
  bids: readonly OpenBid[],
  disqualification?: string,
): Promise<EvaluationMatrix> {
  return (await inspectEvaluation(tx, keys, rfq, bids, false, disqualification)).matrix;
}

// Bind decisions and authenticated scoring heads, including revisions and recusals
// that do not affect rank. Never expose this commitment or conflict state via the matrix API.
export async function inspectEvaluation(
  tx: ExtendedPrismaClient,
  keys: RfqKeyProvider,
  rfq: Rfq,
  bids: readonly OpenBid[],
  checkSelector = false,
  disqualification?: string,
): Promise<{ matrix: EvaluationMatrix; evidenceDigest: string; selectorConflict: boolean }> {
  const historyDigest = createHash('sha256');
  let selectorConflict = false;
  const criteria = await frozenCriteria(tx, rfq);
  const qualifications = await readQualifications(tx, keys, rfq, bids);
  const heads = new Map<string, IdempotencyKey>();
  const scores = new Map<string, IdempotencyKey[]>();
  const first = bids[0];
  if (first) {
    const headEndpoint = headScope(rfq, first).endpoint;
    for (const bid of bids) scores.set(scope(rfq, bid).endpoint, []);
    const records = await tx.idempotencyKey.findMany({
      where: {
        organizationId: rfq.organizationId,
        endpoint: { in: [headEndpoint, ...scores.keys()] },
      },
      orderBy: { key: 'asc' },
    });
    for (const record of records) {
      if (record.endpoint === headEndpoint) {
        if (heads.has(record.key)) throw RastaError.internal('Duplicate scoring head');
        heads.set(record.key, record);
      } else {
        const entries = scores.get(record.endpoint);
        if (!entries) throw RastaError.internal('Unexpected scoring history');
        entries.push(record);
      }
    }
  }

  const ownScoring: EvaluationMatrix['ownScoring'] = [];
  const actorId = disqualification
    ? currentActor({ requirePlatformUserId: true }).userId
    : undefined;
  let ownDisqualification: string | null = null;
  const totals = new Map<string, bigint>();
  let pending = false;
  let qualified = 0;
  for (const {
    bid,
    state: { decision },
  } of qualifications) {
    const head = heads.get(bid.id);
    const rows = scores.get(scope(rfq, bid).endpoint) ?? [];
    if (decision) {
      historyDigest.update(canonicalize([bid.id, { ...decision, at: decision.at.toISOString() }]));
      if (checkSelector && !distinctFromSelector(keys, rfq, decision)) selectorConflict = true;
    }
    if (!decision?.command.qualified) {
      if (head || rows.length) throw RastaError.internal('Unexpected scoring history');
      if (!decision) pending = true;
      else if (
        disqualification &&
        decision.actorId === actorId &&
        decision.identity &&
        disqualificationTag(rfq, actorId, bid.id) === disqualification &&
        isDeepStrictEqual(decision.identity, evaluatorIdentity(keys, rfq, actorId))
      ) {
        ownDisqualification = disqualification;
      }
      continue;
    }
    qualified++;
    const { entries, headHash } = verifyHistory(keys, rfq, bid, decision, rows, head);
    historyDigest.update(canonicalize([bid.id, headHash]));
    if (checkSelector) {
      const selector = evaluator(bid, scoringIdentity(bid));
      if (entries.some((entry) => compareActors(selector, evaluator(bid, entry)) !== 'DISTINCT'))
        selectorConflict = true;
    }
    const progress = ownProgress(bid, entries);
    if (progress) ownScoring.push(progress);
    const total = weightedTotal(
      criteria,
      entries.map((row) => ({ evaluator: evaluator(bid, row), command: row.command })),
    );
    if (total !== null) totals.set(bid.id, total);
  }

  const readinessBlockedBy = pending
    ? 'PENDING_QUALIFICATION'
    : !qualified
      ? 'NO_QUALIFIED_QUOTATIONS'
      : totals.size !== qualified
        ? 'INCOMPLETE_SCORING'
        : null;
  const matrix: EvaluationMatrix = {
    rfqId: rfq.id,
    ...(disqualification ? { ownDisqualification } : {}),
    ready: readinessBlockedBy === null,
    readinessBlockedBy,
    ownScoring,
    rows: Array.from(rankTotals(totals), ([quotationId, rank]) => {
      const total = totals.get(quotationId);
      if (total === undefined) throw RastaError.internal('Missing ranked total');
      return { quotationId, totalScaled: total.toString(), ...rank };
    }),
  };
  return { matrix, evidenceDigest: historyDigest.digest('hex'), selectorConflict };
}
