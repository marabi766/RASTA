import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { getOrganizationId, RastaError } from '@rasta/nest-common';
import { hashRequest } from '../asset/idempotency';
import type { PrismaService } from '../prisma/prisma.service';

const renewalEndpoint = 'insurance:renewal:fixture:v1';
const newSaleEndpoint = 'insurance:new-sale:fixture:v1';
const recoveryPageSize = 256;
const digest = /^[a-f0-9]{64}$/;
export const attemptReferenceSchema = z.string().regex(digest);
const taggedClaim = /^v2\.([a-f0-9]{64})\.(.+)$/;
// v3 adds the opaque offer (44 bytes, unpadded base64url) to a bound claim.
const pricedClaim = /^v3\.([a-f0-9]{64})\.([A-Za-z0-9_-]{59})\.(.+)$/;
const nonce = z.uuidv4();
// The generic asset sweeper deletes expired rows across endpoints. No lease
// takeover or TTL recycling is safe after a provider may have seen a request.
const retainUntil = new Date('9999-12-31T23:59:59.999Z');
const responseStatus = 200;

export const simulationSchema = z.union([
  z.strictObject({
    status: z.literal('SIMULATED'),
    reference: z.templateLiteral(['SIM-', z.uuidv4()]),
  }),
  z.strictObject({ status: z.literal('UNVERIFIED') }),
]);

// The v1 TIMED_OUT seal means dispatch without a trustworthy acknowledgement.
// UNVERIFIED rows include pre-dispatch refusals and must remain terminal.
export const unresolvedDispatch = Object.freeze({ status: 'TIMED_OUT' } as const);
export const preDispatchRefusal = Object.freeze({ status: 'UNVERIFIED' } as const);

const outcomeSchema = z.discriminatedUnion('status', [
  ...simulationSchema.options,
  z.strictObject({ status: z.literal(unresolvedDispatch.status) }),
]);

type Outcome = Readonly<z.infer<typeof outcomeSchema>>;
export type Simulation = Readonly<z.infer<typeof simulationSchema>>;
export type Receipt = Extract<Simulation, { status: 'SIMULATED' }>;
export type OfferProtection = Readonly<{
  protect: () => string;
  matches: (encoded: string) => boolean;
}>;
export type RenewalTags = Readonly<{ recoveryTag: string; legacyRecoveryTag?: string }>;
export type AttemptKey = Readonly<
  { key: string; requestHash: string; recoveryTag?: string; offer?: OfferProtection } & (
    | { recheckRenewal: () => Promise<void>; legacyRecoveryTag?: string }
    | {
        recheckNewSale: () => Promise<void>;
        unboundFixture?: true;
        matchesSaleWindow?: (createdAt: Date) => boolean;
      }
  )
>;
export type Attempt = {
  token: string;
  outcome: Outcome | null;
  createdAt?: Date;
  refusedBeforeDispatch?: true;
};
type Candidate = Pick<AttemptKey, 'key' | 'requestHash'>;
type RecoveryCandidate<T> = Candidate & { review: T; createdAtMs?: number; claimToken: string };
type RecoverySearch<T> = {
  tag: (key: string) => string | RenewalTags;
  acceptsReview?: (review: T) => boolean;
} & (
  | {
      kind: 'renewal';
      matches: (row: Candidate, offer?: string) => T[];
    }
  | {
      kind: 'newSale';
      // Undefined means a damaged protected offer. An empty list can instead
      // mean a retired adapter, even for an authenticated refusal.
      matches: (row: Candidate & { createdAt: Date }, offer?: string) => T[] | undefined;
    }
);

// Scope is independent of the reviewed terms. Salt each tag with its
// tenant-bound idempotency digest so it cannot link different keys at rest.
export function recoveryTag(
  key: string,
  userId: string,
  assetId: string,
  ownershipBinding: string,
  renewalPolicyId?: string,
): string {
  return hashRequest({ key, userId, assetId, ownershipBinding, renewalPolicyId });
}

// Preserve the v1 nonce/seal for legacy rows. A new bound claim carries
// its recovery scope from the pre-dispatch insert through every transition.
function claimToken(tag: string | undefined, value: string, offer?: string): string {
  if (tag === undefined) return value;
  return offer ? `v3.${tag}.${offer}.${value}` : `v2.${tag}.${value}`;
}

type Claim = { tag: string | undefined; value: string; offer?: string };

function parseClaim(token: string): Claim | undefined {
  const priced = pricedClaim.exec(token);
  const tagged = taggedClaim.exec(token);
  const value = priced?.[3] ?? tagged?.[2] ?? token;
  if (!digest.test(value) && !nonce.safeParse(value).success) return undefined;
  return { tag: priced?.[1] ?? tagged?.[1], value, offer: priced?.[2] };
}

function matchesTag(tag: string, expected: string | Partial<RenewalTags>): boolean {
  return typeof expected === 'string'
    ? tag === expected
    : tag === expected.recoveryTag || tag === expected.legacyRecoveryTag;
}

function claimForRequest(request: AttemptKey, token: string): Claim | undefined {
  const claim = parseClaim(token);
  if (!claim || (claim.tag !== undefined && !matchesTag(claim.tag, request))) return undefined;
  // An interrupted insert has only a nonce. Authenticate its terms even on
  // direct status reads, which do not go through the recovery scan.
  if (claim.offer !== undefined && !request.offer?.matches(claim.offer)) return undefined;
  return claim;
}

export function recheckAccess(request: AttemptKey): Promise<void> {
  return 'recheckRenewal' in request ? request.recheckRenewal() : request.recheckNewSale();
}

function scope(request: AttemptKey): {
  organizationId: string;
  endpoint: string;
  key: string;
} {
  const endpoint = 'recheckRenewal' in request ? renewalEndpoint : newSaleEndpoint;
  return { organizationId: getOrganizationId(), endpoint, key: request.key };
}

// As for asset registration, bind the stored response separately from the
// JSON column. A substituted reference must never be shown on replay.
function seal(
  request: AttemptKey,
  outcome: Outcome,
  tag: string | undefined,
  offer?: string,
): string {
  return storedSeal({ ...scope(request), requestHash: request.requestHash }, outcome, tag, offer);
}

function storedSeal(
  identity: ReturnType<typeof scope> & Candidate,
  outcome: Outcome,
  tag: string | undefined,
  offer?: string,
): string {
  // Keep the v1 seal stable across restarts. The live guard is never serialized.
  const value = hashRequest({
    ...identity,
    ...(tag && { recoveryTag: tag }),
    ...(offer && { offer }),
    ...(identity.endpoint === renewalEndpoint ? { renewal: true } : {}),
    responseStatus,
    outcome,
  });
  return claimToken(tag, value, offer);
}

export class NewSaleAttemptStore {
  constructor(private readonly prisma: Pick<PrismaService, 'client'>) {}

  async uniqueRecovery<T>(
    search: RecoverySearch<T>,
  ): Promise<(Candidate & { review: T }) | undefined> {
    return (await this.recoveryCandidates(search, 1))?.[0];
  }

  async recoveryCandidates<T>(
    search: RecoverySearch<T>,
    limit: number,
  ): Promise<RecoveryCandidate<T>[] | undefined> {
    const where = {
      organizationId: getOrganizationId(),
      endpoint: search.kind === 'newSale' ? newSaleEndpoint : renewalEndpoint,
    };
    try {
      // Count this scope on both sides of the scan to catch even inserts
      // behind the cursor.
      const attempts = this.prisma.client.idempotencyKey;
      const total = await attempts.count({ where });
      if (!Number.isSafeInteger(total) || total < 1) return undefined;
      const withTime = search.kind === 'newSale' || limit > 1;
      let after: string | undefined;
      const found: RecoveryCandidate<T>[] = [];
      for (let remaining = total; remaining > 0; remaining -= recoveryPageSize) {
        const take = Math.min(remaining, recoveryPageSize);
        const page = await attempts.findMany({
          where: { ...where, ...(after && { key: { gt: after } }) },
          orderBy: { key: 'asc' },
          select: {
            key: true,
            requestHash: true,
            claimToken: true,
            createdAt: withTime,
          },
          take,
        });
        if (page.length !== take) return undefined;
        const refusals: (Candidate & { claimToken: string })[] = [];
        for (const row of page) {
          const { key, requestHash, claimToken } = row;
          if (!digest.test(key) || !digest.test(requestHash) || (after && key <= after))
            return undefined;
          if (withTime && !Number.isFinite(row.createdAt?.getTime())) return undefined;
          after = key;
          const claim = parseClaim(claimToken);
          if (!claim) return undefined;
          if (claim.tag !== undefined && !matchesTag(claim.tag, search.tag(key))) continue;
          const reviews = search.matches(row, claim.offer);
          if (!reviews) return undefined;
          // A priced new sale can seal UNVERIFIED only before dispatch. A lost
          // reply leaves a nonce or TIMED_OUT, both of which must still count.
          if (
            search.kind === 'newSale' &&
            claim.offer !== undefined &&
            digest.test(claim.value) &&
            claimToken ===
              storedSeal({ ...where, key, requestHash }, preDispatchRefusal, claim.tag, claim.offer)
          ) {
            refusals.push({ key, requestHash, claimToken });
            continue;
          }
          // A scoped attempt with unreconstructable terms still counts.
          // Untagged v1 attempts can only be identified by their exact hash.
          if (claim.tag !== undefined && reviews.length === 0) return undefined;
          for (const review of reviews) {
            // Only exclude a different review after verifying the stored claim.
            // A damaged scoped claim must still prevent a unique match.
            if (search.acceptsReview && !search.acceptsReview(review)) continue;
            if (found.length >= limit) return undefined;
            found.push({
              key,
              requestHash,
              review,
              claimToken,
              ...(withTime && { createdAtMs: row.createdAt.getTime() }),
            });
          }
        }
        // Check the sealed refusals as a batch, without reading other actors'
        // response bodies. A missing, changed or inconsistent row fails closed.
        if (refusals.length) {
          const verified = await attempts.count({
            where: {
              ...where,
              OR: refusals,
              state: 'COMPLETED',
              responseStatus,
              responseBody: { equals: preDispatchRefusal },
            },
          });
          if (verified !== refusals.length) return undefined;
        }
      }
      if (!found.length || (await attempts.count({ where })) !== total) return undefined;
      return found;
    } catch {
      throw RastaError.internal('Insurance simulation store unavailable');
    }
  }

  // A saved-only read can only disclose a previously sealed receipt. It must
  // never turn an open claim or an uncertain dispatch into a provider lookup.
  async savedReceipt(request: AttemptKey): Promise<Receipt | null> {
    const saved = await this.readReceiptAttempt(request);
    return saved?.outcome?.status === 'SIMULATED' ? saved.outcome : null;
  }

  // Keep the exact hash and recovery-tag checks when inspecting a group
  // for an open claim or a sealed timeout before a status-only lookup.
  async readReceiptAttempt(request: AttemptKey): Promise<Attempt | null> {
    if (!request.recoveryTag) return null;
    try {
      return await this.readAttempt(request, 'RECEIPT');
    } catch (error) {
      if (error instanceof RastaError) throw error;
      throw RastaError.internal('Insurance simulation store unavailable');
    }
  }

  read(request: AttemptKey): Promise<Attempt | null> {
    return this.readAttempt(request, 'STATUS');
  }

  private async readAttempt(
    request: AttemptKey,
    purpose: 'STATUS' | 'RECEIPT',
  ): Promise<Attempt | null> {
    const identity = scope(request);
    const row = await this.prisma.client.idempotencyKey.findFirst({
      where: {
        ...identity,
        ...(purpose === 'RECEIPT' && { requestHash: request.requestHash }),
      },
    });
    if (!row) return null;
    if (
      row.organizationId !== identity.organizationId ||
      row.endpoint !== identity.endpoint ||
      row.key !== identity.key
    )
      return null;
    if (row.requestHash !== request.requestHash) {
      if (purpose === 'RECEIPT') return null;
      throw RastaError.idempotencyKeyReused();
    }
    const token = row.claimToken;
    const claim = claimForRequest(request, token);
    if (
      purpose === 'RECEIPT' &&
      'recheckRenewal' in request &&
      (!claim?.tag || (request.offer && !claim.offer))
    )
      return null;
    if (!claim) {
      throw RastaError.internal('Invalid insurance simulation record');
    }
    if (purpose === 'RECEIPT' && !claim.tag) return null;
    // A nonce alone cannot authorize a bound lookup. Check the original UTC
    // day and protected price before provider I/O and on every race re-read.
    const sale = 'recheckNewSale' in request;
    const protectedSale =
      sale &&
      claim.offer &&
      Number.isFinite(row.createdAt?.getTime()) &&
      request.matchesSaleWindow?.(row.createdAt);
    if (sale && purpose === 'RECEIPT' && !protectedSale) return null;
    const boundLookup = sale && purpose === 'STATUS' && request.matchesSaleWindow;
    if (
      row.state === 'IN_PROGRESS' &&
      row.responseBody === null &&
      row.responseStatus === null &&
      nonce.safeParse(claim.value).success
    ) {
      if (boundLookup && !protectedSale) return null;
      return { token, outcome: null, ...(boundLookup && { createdAt: row.createdAt }) };
    }
    const { data } = outcomeSchema.safeParse(row.responseBody);
    if (
      row.state !== 'COMPLETED' ||
      row.responseStatus !== responseStatus ||
      !data ||
      token !== seal(request, data, claim.tag, claim.offer)
    ) {
      throw RastaError.internal('Invalid insurance simulation record');
    }
    // Already sealed legacy receipts remain readable by exact request hash.
    if (boundLookup && data.status === unresolvedDispatch.status) {
      return protectedSale ? { token, outcome: data, createdAt: row.createdAt } : null;
    }
    // Only an exact, sealed v3 sale can prove non-dispatch. A legacy
    // UNVERIFIED row, a nonce or an absent acknowledgement cannot do so.
    if (
      boundLookup &&
      protectedSale &&
      !request.unboundFixture &&
      data.status === preDispatchRefusal.status
    ) {
      return { token, outcome: preDispatchRefusal, refusedBeforeDispatch: true };
    }
    // The adapter checks access for each caller after the shared read completes.
    return { token, outcome: Object.freeze(data) };
  }

  // This insert must commit independently BEFORE dispatch. A process loss
  // leaves an uncertain claim, never a transaction rollback permitting reissue.
  async claim(request: AttemptKey, createdAt = new Date()): Promise<string | null> {
    const offer = request.offer?.protect();
    const token = claimToken(request.recoveryTag, randomUUID(), offer);
    const { count } = await this.prisma.client.idempotencyKey.createMany({
      data: {
        ...scope(request),
        requestHash: request.requestHash,
        claimToken: token,
        state: 'IN_PROGRESS',
        // Recovery reconstructs the reviewed window from this exact check time,
        // even if the insert completes on the next UTC day.
        ...('recheckNewSale' in request && { createdAt }),
        expiresAt: retainUntil,
      },
      skipDuplicates: true,
    });
    return count === 1 ? token : null;
  }

  // Two replicas can receive different replies for the same pending dispatch.
  // Only disclose the receipt that won the original claim's conditional write.
  async confirmLookup(
    request: AttemptKey,
    pending: Attempt,
    receipt: Receipt,
  ): Promise<Receipt | null> {
    if (pending.outcome && pending.outcome.status !== unresolvedDispatch.status) return null;
    const confirm = async ({ token, createdAt }: Attempt): Promise<boolean> => {
      // Revalidate the reviewed adapter after lookup and again on a timeout
      // race. Legacy fixtures have no adapter binding. Renewals check in finish.
      if ('recheckNewSale' in request && !request.unboundFixture) await request.recheckNewSale();
      return this.finish(createdAt ? { ...request, createdAt } : request, token, receipt);
    };
    if (await confirm(pending)) return receipt;
    let winner = await this.read(request);
    // The dispatch may have timed out while lookup was in flight. Its sealed
    // timeout is the only successor that can accept the same evidence.
    if (!pending.outcome && winner?.outcome?.status === unresolvedDispatch.status) {
      if (await confirm(winner)) return receipt;
      winner = await this.read(request);
    }
    return winner?.outcome?.status === 'SIMULATED' ? winner.outcome : null;
  }

  async finish(
    request: AttemptKey & { createdAt?: Date },
    token: string,
    outcome: Outcome,
  ): Promise<boolean> {
    // Evidence may arrive after expiry or transfer. Leave an uncertain claim
    // intact on rejection so a retry can never dispatch a second simulation.
    if (outcome.status === 'SIMULATED' && 'recheckRenewal' in request) {
      await request.recheckRenewal();
    }
    // Only the original claim or an exact unresolved dispatch can be completed.
    const claim = claimForRequest(request, token);
    if (!claim) return false;
    const resolving = token === seal(request, unresolvedDispatch, claim.tag, claim.offer);
    if (resolving && outcome.status !== 'SIMULATED') return false;
    const { count } = await this.prisma.client.idempotencyKey.updateMany({
      where: {
        ...scope(request),
        requestHash: request.requestHash,
        claimToken: token,
        ...(request.createdAt && { createdAt: request.createdAt }),
        state: resolving ? 'COMPLETED' : 'IN_PROGRESS',
      },
      data: {
        state: 'COMPLETED',
        claimToken: seal(request, outcome, request.recoveryTag, claim.offer),
        responseStatus,
        responseBody: outcome,
      },
    });
    return count === 1;
  }
}
