import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { getOrganizationId, RastaError } from '@rasta/nest-common';
import { hashRequest } from '../asset/idempotency';
import type { PrismaService } from '../prisma/prisma.service';

const renewalEndpoint = 'insurance:renewal:fixture:v1';
const newSaleEndpoint = 'insurance:new-sale:fixture:v1';
const recoveryPageSize = 256;
const digest = /^[a-f0-9]{64}$/;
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

const outcomeSchema = z.discriminatedUnion('status', [
  ...simulationSchema.options,
  z.strictObject({ status: z.literal(unresolvedDispatch.status) }),
]);

type Outcome = Readonly<z.infer<typeof outcomeSchema>>;
export type Simulation = Readonly<z.infer<typeof simulationSchema>>;
export type Receipt = Extract<Simulation, { status: 'SIMULATED' }>;
export type AttemptKey = Readonly<
  { key: string; requestHash: string } & (
    { recheckRenewal: () => Promise<void> } | { recheckNewSale: () => Promise<void> }
  )
>;
type Attempt = { token: string; outcome: Outcome | null };
type Candidate = Pick<AttemptKey, 'key' | 'requestHash'>;
type RecoverySearch<T> =
  | { kind: 'renewal'; matches: (row: Candidate) => T[] }
  | { kind: 'newSale'; matches: (row: Candidate & { createdAt: Date }) => T[] };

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
function seal(request: AttemptKey, outcome: Outcome): string {
  // Keep the v1 seal stable across restarts. The live guard is never serialized.
  return hashRequest({
    ...scope(request),
    requestHash: request.requestHash,
    ...('recheckRenewal' in request ? { renewal: true } : {}),
    responseStatus,
    outcome,
  });
}

export class NewSaleAttemptStore {
  constructor(private readonly prisma: Pick<PrismaService, 'client'>) {}

  async uniqueRecovery<T>(
    search: RecoverySearch<T>,
  ): Promise<(Candidate & { review: T }) | undefined> {
    const where = {
      organizationId: getOrganizationId(),
      endpoint: search.kind === 'newSale' ? newSaleEndpoint : renewalEndpoint,
    };
    try {
      // V1 retains immutable keys, request hashes and claim times. Count this
      // scope on both sides of the scan to catch even inserts behind the cursor.
      const attempts = this.prisma.client.idempotencyKey;
      const total = await attempts.count({ where });
      if (!Number.isSafeInteger(total) || total < 1) return undefined;
      let after: string | undefined;
      let found: (Candidate & { review: T }) | undefined;
      for (let remaining = total; remaining > 0; remaining -= recoveryPageSize) {
        const take = Math.min(remaining, recoveryPageSize);
        const page = await attempts.findMany({
          where: { ...where, ...(after && { key: { gt: after } }) },
          orderBy: { key: 'asc' },
          select: { key: true, requestHash: true, createdAt: search.kind === 'newSale' },
          take,
        });
        if (page.length !== take) return undefined;
        for (const row of page) {
          const { key, requestHash } = row;
          if (!digest.test(key) || !digest.test(requestHash) || (after && key <= after))
            return undefined;
          if (search.kind === 'newSale' && !Number.isFinite(row.createdAt?.getTime()))
            return undefined;
          after = key;
          for (const review of search.matches(row)) {
            if (found) return undefined;
            found = { key, requestHash, review };
          }
        }
      }
      if (!found || (await attempts.count({ where })) !== total) return undefined;
      return found;
    } catch {
      throw RastaError.internal('Insurance simulation store unavailable');
    }
  }

  async read(request: AttemptKey): Promise<Attempt | null> {
    const row = await this.prisma.client.idempotencyKey.findFirst({
      where: scope(request),
    });
    if (!row) return null;
    if (row.requestHash !== request.requestHash) throw RastaError.idempotencyKeyReused();
    const token = row.claimToken;
    if (
      row.state === 'IN_PROGRESS' &&
      row.responseBody === null &&
      row.responseStatus === null &&
      z.uuidv4().safeParse(token).success
    ) {
      return { token, outcome: null };
    }
    const { data } = outcomeSchema.safeParse(row.responseBody);
    if (
      row.state !== 'COMPLETED' ||
      row.responseStatus !== responseStatus ||
      !data ||
      token !== seal(request, data)
    ) {
      throw RastaError.internal('Invalid insurance simulation record');
    }
    // The adapter checks access for each caller after the shared read completes.
    return { token, outcome: Object.freeze(data) };
  }

  // This insert must commit independently BEFORE dispatch. A process loss
  // leaves an uncertain claim, never a transaction rollback permitting reissue.
  async claim(request: AttemptKey): Promise<string | null> {
    const token = randomUUID();
    const { count } = await this.prisma.client.idempotencyKey.createMany({
      data: {
        ...scope(request),
        requestHash: request.requestHash,
        claimToken: token,
        state: 'IN_PROGRESS',
        // Use the same UTC clock as the new-sale window checks on both sides
        // of this insert, including when the database clock crosses midnight.
        ...('recheckNewSale' in request && { createdAt: new Date() }),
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
    if (await this.finish(request, pending.token, receipt)) return receipt;
    let winner = await this.read(request);
    // The dispatch may have timed out while lookup was in flight. Its sealed
    // timeout is the only successor that can accept the same evidence.
    if (!pending.outcome && winner?.outcome?.status === unresolvedDispatch.status) {
      if (await this.finish(request, winner.token, receipt)) return receipt;
      winner = await this.read(request);
    }
    return winner?.outcome?.status === 'SIMULATED' ? winner.outcome : null;
  }

  async finish(request: AttemptKey, token: string, outcome: Outcome): Promise<boolean> {
    // Evidence may arrive after expiry or transfer. Leave an uncertain claim
    // intact on rejection so a retry can never dispatch a second simulation.
    if (outcome.status === 'SIMULATED' && 'recheckRenewal' in request) {
      await request.recheckRenewal();
    }
    // Only the original claim or an exact unresolved dispatch can be completed.
    const resolving = token === seal(request, unresolvedDispatch);
    if (resolving && outcome.status !== 'SIMULATED') return false;
    const { count } = await this.prisma.client.idempotencyKey.updateMany({
      where: {
        ...scope(request),
        requestHash: request.requestHash,
        claimToken: token,
        state: resolving ? 'COMPLETED' : 'IN_PROGRESS',
      },
      data: {
        state: 'COMPLETED',
        claimToken: seal(request, outcome),
        responseStatus,
        responseBody: outcome,
      },
    });
    return count === 1;
  }
}
