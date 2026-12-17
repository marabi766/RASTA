import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { getOrganizationId, RastaError } from '@rasta/nest-common';
import { hashRequest } from '../asset/idempotency';
import type { PrismaService } from '../prisma/prisma.service';

const renewalEndpoint = 'insurance:renewal:fixture:v1';
const newSaleEndpoint = 'insurance:new-sale:fixture:v1';
// The generic asset sweeper deletes expired rows across endpoints. No lease
// takeover or TTL recycling is safe after a provider may have seen a request.
const retainUntil = new Date('9999-12-31T23:59:59.999Z');
const responseStatus = 200;

const outcomeSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('SIMULATED'),
    reference: z.templateLiteral(['SIM-', z.uuidv4()]),
  }),
  z.strictObject({ status: z.literal('UNVERIFIED') }),
  z.strictObject({ status: z.literal('TIMED_OUT') }),
]);

type Outcome = Readonly<z.infer<typeof outcomeSchema>>;
export type Simulation = Exclude<Outcome, { status: 'TIMED_OUT' }>;
export type AttemptKey = Readonly<{
  key: string;
  requestHash: string;
  recheckRenewal?: () => Promise<void>;
}>;
type Attempt = { token: string; outcome: Outcome | null };

function scope({ key, recheckRenewal }: AttemptKey): {
  organizationId: string;
  endpoint: string;
  key: string;
} {
  const endpoint = recheckRenewal ? renewalEndpoint : newSaleEndpoint;
  return { organizationId: getOrganizationId(), endpoint, key };
}

// As for asset registration, bind the stored response separately from the
// JSON column. A substituted reference must never be shown on replay.
function seal(request: AttemptKey, outcome: Outcome): string {
  // Keep the v1 seal stable across restarts. The live guard is never serialized.
  return hashRequest({
    ...scope(request),
    requestHash: request.requestHash,
    ...(request.recheckRenewal ? { renewal: true } : {}),
    responseStatus,
    outcome,
  });
}

export class NewSaleAttemptStore {
  constructor(private readonly prisma: Pick<PrismaService, 'client'>) {}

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
    // A competing claim may have kept this reader waiting past eligibility.
    if (data.status === 'SIMULATED') await request.recheckRenewal?.();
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
        expiresAt: retainUntil,
      },
      skipDuplicates: true,
    });
    return count === 1 ? token : null;
  }

  async finish(request: AttemptKey, token: string, outcome: Outcome): Promise<boolean> {
    // Evidence may arrive after expiry or transfer. Leave an uncertain claim
    // intact on rejection so a retry can never dispatch a second simulation.
    if (outcome.status === 'SIMULATED') await request.recheckRenewal?.();
    // Only the original claim or the exact saved timeout may be resolved.
    const resolvingTimeout = token === seal(request, { status: 'TIMED_OUT' });
    const { count } = await this.prisma.client.idempotencyKey.updateMany({
      where: {
        ...scope(request),
        requestHash: request.requestHash,
        claimToken: token,
        state: resolvingTimeout ? 'COMPLETED' : 'IN_PROGRESS',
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
