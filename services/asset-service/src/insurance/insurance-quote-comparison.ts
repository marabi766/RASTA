import { createHash } from 'node:crypto';
import { RastaError } from '@rasta/nest-common';
import { Counter, registry } from '@rasta/observability';
import { z } from 'zod';
import {
  insuranceOfferSchema,
  insuranceWindowSchema,
  type InsuranceComparison,
  type InsuranceWindow,
} from '@rasta/contracts/dist/common/insurance-quotes';

/** Only the coverage window leaves the service. Sync and promised replies are untrusted. */
export interface InsuranceProvider {
  quote(window: Readonly<InsuranceWindow>): unknown;
}

export interface NewSaleProvider {
  simulate(binding: string): Promise<unknown>;
  lookup(binding: string): Promise<unknown>;
}

type Sample = keyof InsuranceComparison['offers'];
export const COMPARISON_ONLY = 'COMPARISON_ONLY';
export const SIMULATION = 'SIMULATION';
// Stable across restarts. A replacement must have its own server-configured ID.
type SaleAdapter = { readonly adapterId: string } & (
  | (NewSaleProvider & { readonly capability?: typeof SIMULATION })
  | { readonly capability: typeof COMPARISON_ONLY; simulate?: never; lookup?: never }
);
export type SaleAdapters = Readonly<Record<Sample, SaleAdapter>>;
export type LocalQuoteAdapter = InsuranceProvider &
  (SaleAdapter | { adapterId?: never; capability?: never; simulate?: never; lookup?: never });

// Only an entirely unconfigured pair may use the legacy fixture.
export function simulationProvider(
  adapters: SaleAdapters | undefined,
  sample: Sample,
): (NewSaleProvider & { readonly adapterId: string }) | undefined {
  if (adapters === undefined) return undefined;
  const provider = adapters[sample];
  if (
    !provider ||
    provider.capability === COMPARISON_ONLY ||
    typeof provider.simulate !== 'function' ||
    typeof provider.lookup !== 'function'
  ) {
    throw RastaError.businessRule('Insurance offer changed or unavailable');
  }
  return provider;
}

export function saleCapabilities(
  adapters?: SaleAdapters,
): Record<Sample, typeof SIMULATION | typeof COMPARISON_ONLY> | undefined {
  if (
    adapters?.sampleA.capability !== COMPARISON_ONLY &&
    adapters?.sampleB.capability !== COMPARISON_ONLY
  ) {
    return undefined;
  }
  return {
    sampleA: adapters.sampleA.capability ?? SIMULATION,
    sampleB: adapters.sampleB.capability ?? SIMULATION,
  };
}

export function saleAdapterBinding(
  ownershipBinding: string,
  sample: Sample,
  adapter: SaleAdapter | undefined,
): string {
  // This marker is never a valid selection binding.
  if (adapter?.capability === COMPARISON_ONLY) return COMPARISON_ONLY;
  // The local fixture has no adapter ID. Keep its binding distinct from every configured ID.
  return createHash('sha256')
    .update(
      JSON.stringify([
        'rasta:insurance-adapter:v1',
        ownershipBinding,
        sample,
        adapter?.adapterId ?? null,
      ]),
    )
    .digest('base64url');
}

const responseSchema = z.strictObject({
  window: insuranceWindowSchema,
  offer: insuranceOfferSchema,
});

const deadlineReached = Symbol('quote deadline');
type QuoteOutcome =
  | { reason: 'available'; offer: z.infer<typeof insuranceOfferSchema> }
  | { reason: 'timeout' | 'rejected' | 'malformed' | 'window_mismatch' };

function registerQuoteOutcomes(): Counter<'slot' | 'reason'> | undefined {
  try {
    return new Counter({
      name: 'rasta_asset_insurance_quote_outcomes_total',
      help: 'Insurance quote replies by comparison slot and outcome',
      labelNames: ['slot', 'reason'] as const,
      registers: [registry],
    });
  } catch {
    // A registry failure must not block comparisons.
    return undefined;
  }
}

const quoteOutcomes = registerQuoteOutcomes();

function observeOutcome(slot: Sample, reason: QuoteOutcome['reason']): void {
  try {
    quoteOutcomes?.inc({ slot, reason });
  } catch {
    // Each slot stays independent even if the counter fails.
  }
}

function clientOffer(slot: Sample, outcome: QuoteOutcome): InsuranceComparison['offers'][Sample] {
  observeOutcome(slot, outcome.reason);
  return outcome.reason === 'available' ? outcome.offer : { status: 'UNAVAILABLE' };
}

async function readOffer(
  provider: InsuranceProvider,
  window: Readonly<InsuranceWindow>,
  timeoutMs: number,
): Promise<QuoteOutcome> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expiresAt = performance.now() + timeoutMs;
  let reply: unknown;
  try {
    const deadline = new Promise<typeof deadlineReached>((resolve) => {
      timer = setTimeout(() => resolve(deadlineReached), timeoutMs);
    });
    reply = await Promise.race([provider.quote(window), deadline]);
  } catch {
    // Never forward the provider exception, even to internal telemetry.
    return { reason: performance.now() >= expiresAt ? 'timeout' : 'rejected' };
  } finally {
    clearTimeout(timer);
  }
  // Timer dispatch can lag behind a provider's promise on a busy event loop.
  if (reply === deadlineReached || performance.now() >= expiresAt) return { reason: 'timeout' };
  // Reading untrusted fields can exhaust the remaining budget, even when validation throws.
  const outcome = validateOffer(reply, window);
  return performance.now() >= expiresAt ? { reason: 'timeout' } : outcome;
}

// A resumed sale must match the exact period shown to the buyer, including
// both UTC boundaries. Never roll a selection forward to the next quote day.
export function sameInsuranceWindow(
  left: Readonly<InsuranceWindow>,
  right: Readonly<InsuranceWindow>,
): boolean {
  return (
    left.coverage === right.coverage &&
    left.validFrom === right.validFrom &&
    left.validTo === right.validTo
  );
}

function validateOffer(reply: unknown, window: Readonly<InsuranceWindow>): QuoteOutcome {
  try {
    const { data } = responseSchema.safeParse(reply);
    if (!data) return { reason: 'malformed' };
    if (!sameInsuranceWindow(data.window, window)) {
      return { reason: 'window_mismatch' };
    }
    return { reason: 'available', offer: data.offer };
  } catch {
    // Accessing an untrusted reply can itself throw during validation.
    return { reason: 'malformed' };
  }
}

type Providers = Readonly<Record<Sample, LocalQuoteAdapter>>;

/** Server-side only. Each slot must have its own explicit binding. */
export type LocalInsuranceQuoteAdapters = Providers & { readonly timeoutMs?: number };

// Keep the method and receiver stable across comparison and review, never the price.
function bindLocalQuoteAdapter(adapter: LocalQuoteAdapter): LocalQuoteAdapter {
  const quote = adapter?.quote;
  if (typeof quote !== 'function') {
    throw RastaError.validation([], 'Invalid local quote adapter');
  }
  if (!(
    'adapterId' in adapter ||
    'simulate' in adapter ||
    'lookup' in adapter ||
    'capability' in adapter
  )) {
    return { quote: quote.bind(adapter) };
  }
  const { adapterId, simulate, lookup, capability } = adapter;
  if (typeof adapterId !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(adapterId)) {
    throw RastaError.validation([], 'Invalid local sale adapter');
  }
  if (capability === COMPARISON_ONLY && !('simulate' in adapter || 'lookup' in adapter)) {
    return Object.freeze({ quote: quote.bind(adapter), adapterId, capability });
  }
  if (
    ('capability' in adapter && capability !== SIMULATION) ||
    typeof simulate !== 'function' ||
    typeof lookup !== 'function'
  ) {
    throw RastaError.validation([], 'Invalid local sale adapter');
  }
  return Object.freeze({
    quote: quote.bind(adapter),
    adapterId,
    simulate: simulate.bind(adapter),
    lookup: lookup.bind(adapter),
  });
}

export class InsuranceQuoteComparison {
  private readonly providers: Providers;
  readonly newSaleAdapters?: SaleAdapters;

  constructor(
    private readonly source: InsuranceComparison['source'],
    providers: Providers,
    private readonly timeoutMs: number,
  ) {
    if (!z.int32().positive().safeParse(timeoutMs).success) {
      throw RastaError.validation([], 'Invalid quote timeout');
    }
    const sampleA = bindLocalQuoteAdapter(providers.sampleA);
    const sampleB = bindLocalQuoteAdapter(providers.sampleB);
    this.providers = Object.freeze({ sampleA, sampleB });
    if (sampleA.adapterId !== undefined || sampleB.adapterId !== undefined) {
      if (!sampleA.adapterId || !sampleB.adapterId || sampleA.adapterId === sampleB.adapterId) {
        throw RastaError.validation([], 'Invalid local sale adapter pair');
      }
      this.newSaleAdapters = Object.freeze({ sampleA, sampleB });
    }
  }

  async compareWindow(requested: Readonly<InsuranceWindow>): Promise<InsuranceComparison> {
    // Snapshot only the shared terms, even if the caller holds a richer object.
    const { coverage, validFrom, validTo } = requested;
    const terms = insuranceWindowSchema.safeParse({ coverage, validFrom, validTo });
    if (!terms.success) throw RastaError.validation([], 'Invalid quote window');
    const window = Object.freeze(terms.data);
    const [sampleA, sampleB] = await Promise.all([
      readOffer(this.providers.sampleA, window, this.timeoutMs),
      readOffer(this.providers.sampleB, window, this.timeoutMs),
    ]);
    return {
      source: this.source,
      window,
      offers: {
        sampleA: clientOffer('sampleA', sampleA),
        sampleB: clientOffer('sampleB', sampleB),
      },
    };
  }
}
