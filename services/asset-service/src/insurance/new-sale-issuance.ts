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

export interface NewSaleProvider {
  simulate(binding: string): Promise<unknown>;
}

// ADR-046: the double only acknowledges an opaque request. It cannot register
// a policy, collect a premium or disclose asset or customer details.
export class FixtureNewSaleProvider implements NewSaleProvider {
  simulate(binding: string): Promise<unknown> {
    return Promise.resolve({ source: 'FIXTURE', binding, reference: randomUUID() });
  }
}

type Simulation =
  { readonly status: 'SIMULATED'; readonly reference: string } | { readonly status: 'UNVERIFIED' };

const unverified = Object.freeze({ status: 'UNVERIFIED' } as const);

interface Attempt {
  readonly binding: string;
  result: Promise<Simulation> | Simulation;
}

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
      return prior.result;
    }

    const fresh = insuranceComparisonSchema.safeParse(comparison);
    const offer = fresh.data?.offers[selection.sample];
    if (
      !fresh.data ||
      offer?.status !== 'AVAILABLE' ||
      hashRequest([fresh.data.window, offer]) !== hashRequest([selection.window, selection.offer])
    ) {
      throw RastaError.businessRule('Insurance offer changed or unavailable');
    }

    // Reserve synchronously before dispatch. A timeout is sticky: even a late
    // acknowledgement must not cause another attempt or imply a verified policy.
    const result = Promise.resolve().then(() => this.simulate(binding));
    const attempt: Attempt = { binding, result };
    this.attempts.set(scope, attempt);
    // Drop the promise and its request context once the attempt settles.
    attempt.result = await result;
    return attempt.result;
  }

  private async simulate(binding: string): Promise<Simulation> {
    let timer: NodeJS.Timeout | undefined;
    try {
      const deadline = new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), this.timeoutMs);
      });
      const reply = await Promise.race([this.provider.simulate(binding), deadline]);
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
