import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { assetIdSchema } from '@rasta/contracts';
import {
  insuranceComparisonSchema,
  insuranceOfferSchema,
  insuranceWindowSchema,
} from '@rasta/contracts/dist/common/insurance-quotes';
import { getContext, RastaError } from '@rasta/nest-common';
import { hashRequest, requiredIdempotencyKey } from '../asset/idempotency';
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

type Simulation =
  { readonly status: 'SIMULATED'; readonly reference: string } | { readonly status: 'UNVERIFIED' };

const unverified = Object.freeze({ status: 'UNVERIFIED' } as const);

type Attempt = { readonly binding: string } & (
  | { state: 'PENDING'; result: Promise<Simulation> }
  | { state: 'TIMED_OUT' }
  | { state: 'SETTLED'; result: Simulation }
);

const timeout = Symbol('timeout');

// Isolated fixture lifetime only. No HTTP/module registration: a live command
// would require a durable request record, reconciliation and audit.
export class NewSaleIssuanceAdapter {
  private readonly attempts = new Map<string, Attempt>();

  constructor(
    private readonly insurance: Pick<InsuranceService, 'compareQuotes'>,
    private readonly provider: NewSaleProvider,
    private readonly timeoutMs: number,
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
    const prior = this.attempts.get(scope);
    if (prior) {
      if (prior.binding !== binding) throw RastaError.idempotencyKeyReused();
      // Replaying history does not accept a new quote, even across UTC midnight.
      if (prior.state !== 'TIMED_OUT') return prior.result;
      if (operation === 'simulate') return unverified;
    } else {
      if (operation === 'lookup') return unverified;
      this.assertFresh(comparison, selection);
    }

    // Reserve before dispatch so concurrent checks share one bounded request.
    const result = Promise.resolve().then(() => this.resolveAttempt(scope, binding, operation));
    this.attempts.set(scope, { state: 'PENDING', binding, result });
    return result;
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
    scope: string,
    binding: string,
    operation: Operation,
  ): Promise<Simulation> {
    const result = await this.request(binding, operation);
    // Only a timeout admits further lookups. Missing evidence never closes it.
    if (result === timeout || (operation === 'lookup' && result.status === 'UNVERIFIED')) {
      this.attempts.set(scope, { state: 'TIMED_OUT', binding });
      return unverified;
    }
    this.attempts.set(scope, { state: 'SETTLED', binding, result });
    return result;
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
