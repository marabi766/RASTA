import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';
import { assetIdSchema } from '@rasta/contracts';
import {
  insuranceComparisonSchema,
  insuranceOfferSchema,
  insuranceWindowSchema,
} from '@rasta/contracts/dist/common/insurance-quotes';
import { getContext, RastaError } from '@rasta/nest-common';
import { hashRequest, requiredIdempotencyKey } from '../asset/idempotency';
import { IN_FLIGHT_WAIT_MS } from '../config/operation-budgets';
import type { AttemptKey, NewSaleAttemptStore, Simulation } from './new-sale-attempt-store';
import type { InsuranceService } from './insurance.service';

const newSaleSchema = z.strictObject({
  assetId: assetIdSchema,
  idempotencyKey: z.string(),
  selection: z.strictObject({
    kind: z.literal('REVIEWED'),
    sample: z.enum(['sampleA', 'sampleB']),
    window: insuranceWindowSchema,
    offer: insuranceOfferSchema,
  }),
});

const replySchema = z.strictObject({
  source: z.literal('FIXTURE'),
  binding: z.string(),
  reference: z.uuidv4(),
});
type FixtureReply = Readonly<z.infer<typeof replySchema>>;
type Operation = 'simulate' | 'lookup';

export interface NewSaleProvider {
  simulate(binding: string): Promise<unknown>;
  lookup(binding: string): Promise<unknown>;
}

// ADR-046: the double only acknowledges an opaque request. It cannot register
// a policy, collect a premium or disclose asset or customer details.
export class FixtureNewSaleProvider implements NewSaleProvider {
  private readonly replies = new Map<string, FixtureReply>();

  simulate(binding: string): Promise<FixtureReply> {
    const reply =
      this.replies.get(binding) ??
      Object.freeze({ source: 'FIXTURE', binding, reference: randomUUID() } as const);
    this.replies.set(binding, reply);
    return Promise.resolve(reply);
  }

  lookup(binding: string): Promise<unknown> {
    return Promise.resolve(this.replies.get(binding));
  }
}

const unverified = Object.freeze({ status: 'UNVERIFIED' } as const);
const timeout = Symbol('timeout');
const initialPollMs = 50;
const maxPollMs = 500;

// Isolated fixture only. No HTTP/module registration, policy or payment.
export class NewSaleIssuanceAdapter {
  // Coalesce overlapping calls here only. The database owns every decision
  // to dispatch, including on another replica or after a restart.
  private readonly inFlight = new Map<string, Promise<Simulation>>();

  constructor(
    private readonly insurance: Pick<InsuranceService, 'compareQuotes'>,
    private readonly provider: NewSaleProvider,
    private readonly timeoutMs: number,
    private readonly attempts: NewSaleAttemptStore,
  ) {
    if (!z.int32().positive().safeParse(timeoutMs).success) {
      throw RastaError.validation([], 'Invalid simulation timeout');
    }
  }

  async issue(input: unknown): Promise<Simulation> {
    return this.run(input, 'simulate');
  }

  async status(input: unknown): Promise<Simulation> {
    return this.run(input, 'lookup');
  }

  private async run(input: unknown, operation: Operation): Promise<Simulation> {
    const { organizationId, userId, authType } = getContext();
    if (authType !== 'USER' || !organizationId || !userId) throw RastaError.forbidden();
    const { data } = newSaleSchema.safeParse(input);
    if (!data) throw RastaError.validation([], 'Invalid new-sale selection');
    const { assetId, selection } = data;
    const key = requiredIdempotencyKey(data.idempotencyKey);

    // Recheck the module, role and current asset ownership even on replay.
    // Omitting renewalPolicyId always obtains the new-sale window.
    const comparison = await this.insurance.compareQuotes(assetId);
    const scope = hashRequest({ organizationId, key });
    const binding = hashRequest({ scope, userId, assetId, selection });
    const flight = operation + binding;
    const pending = this.inFlight.get(flight);
    if (pending) return pending;
    const request = { key: scope, requestHash: binding };
    const result = this.resolveAttempt(request, operation, () =>
      this.assertFresh(comparison, selection),
    );
    const safe = result
      .catch((error: unknown) => {
        if (error instanceof RastaError) throw error;
        throw RastaError.internal('Insurance simulation store unavailable');
      })
      .finally(() => this.inFlight.delete(flight));
    this.inFlight.set(flight, safe);
    return safe;
  }

  private assertFresh(
    comparison: unknown,
    selection: z.infer<typeof newSaleSchema>['selection'],
  ): void {
    const fresh = insuranceComparisonSchema.safeParse(comparison);
    const offer = fresh.data?.offers[selection.sample];
    if (
      !fresh.data ||
      offer?.status !== 'AVAILABLE' ||
      hashRequest([fresh.data.window, offer]) !== hashRequest([selection.window, selection.offer])
    ) {
      throw RastaError.businessRule('Insurance offer changed or unavailable');
    }
  }

  private async resolveAttempt(
    request: AttemptKey,
    operation: Operation,
    assertFresh: () => void,
  ): Promise<Simulation> {
    let prior = await this.attempts.read(request);
    if (!prior) {
      if (operation === 'lookup') return unverified;
      assertFresh();
      const token = await this.attempts.claim(request);
      if (token) {
        const reply = await this.request(request.requestHash, 'simulate');
        const outcome = reply === timeout ? ({ status: 'TIMED_OUT' } as const) : reply;
        if (await this.attempts.finish(request, token, outcome)) {
          return reply === timeout ? unverified : reply;
        }
      }
      prior = await this.attempts.read(request);
    }

    // Wait for a concurrent writer, but never take over a stranded claim.
    const deadline = performance.now() + IN_FLIGHT_WAIT_MS;
    let pollMs = initialPollMs;
    while (prior && !prior.outcome) {
      const remaining = deadline - performance.now();
      if (remaining <= 0) break;
      await sleep(Math.min(pollMs, remaining));
      pollMs = Math.min(maxPollMs, pollMs * 2);
      prior = await this.attempts.read(request);
    }
    if (!prior) return unverified;
    if (prior.outcome && prior.outcome.status !== 'TIMED_OUT') return prior.outcome;
    if (operation !== 'lookup') return unverified;

    // Only explicit status checks may recover timeouts or a crashed writer.
    const reply = await this.request(request.requestHash, 'lookup');
    if (reply === timeout || reply.status !== 'SIMULATED') return unverified;
    if (await this.attempts.finish(request, prior.token, reply)) return reply;
    const winner = await this.attempts.read(request);
    return winner?.outcome?.status === 'SIMULATED' ? winner.outcome : unverified;
  }

  private async request(
    binding: string,
    operation: Operation,
  ): Promise<Simulation | typeof timeout> {
    let timer: NodeJS.Timeout | undefined;
    try {
      const deadline = new Promise<typeof timeout>((resolve) => {
        timer = setTimeout(() => resolve(timeout), this.timeoutMs);
      });
      const reply = await Promise.race([this.provider[operation](binding), deadline]);
      if (reply === timeout) return timeout;
      const { data } = replySchema.safeParse(reply);
      if (!data || data.binding !== binding) return unverified;
      return Object.freeze({ status: 'SIMULATED', reference: `SIM-${data.reference}` } as const);
    } catch {
      // Provider exceptions may contain credentials, identifiers or money.
      return unverified;
    } finally {
      clearTimeout(timer);
    }
  }
}
