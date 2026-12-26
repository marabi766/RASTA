import { createHash } from 'node:crypto';
import { RastaError } from '@rasta/nest-common';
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
// Stable across restarts. A replacement must have its own server-configured ID.
type SaleAdapter = NewSaleProvider & { readonly adapterId: string };
export type SaleAdapters = Readonly<Record<Sample, SaleAdapter>>;
export type LocalQuoteAdapter = InsuranceProvider &
  (SaleAdapter | { adapterId?: never; simulate?: never; lookup?: never });

export function saleAdapterBinding(
  ownershipBinding: string,
  sample: Sample,
  adapter: SaleAdapter,
): string {
  return createHash('sha256')
    .update(
      JSON.stringify(['rasta:insurance-adapter:v1', ownershipBinding, sample, adapter.adapterId]),
    )
    .digest('base64url');
}

const responseSchema = z.strictObject({
  window: insuranceWindowSchema,
  offer: insuranceOfferSchema,
});

async function readOffer(
  provider: InsuranceProvider,
  window: Readonly<InsuranceWindow>,
  timeoutMs: number,
): Promise<InsuranceComparison['offers']['sampleA']> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const expiresAt = performance.now() + timeoutMs;
    const deadline = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), timeoutMs);
    });
    const reply = await Promise.race([provider.quote(window), deadline]);
    // Timer dispatch can lag behind a provider's promise on a busy event loop.
    if (performance.now() >= expiresAt) return { status: 'UNAVAILABLE' };
    const { data } = responseSchema.safeParse(reply);
    if (
      data &&
      data.window.coverage === window.coverage &&
      data.window.validFrom === window.validFrom &&
      data.window.validTo === window.validTo
    ) {
      return data.offer;
    }
  } catch {
    // A provider exception can contain confidential material. Never forward it.
  } finally {
    clearTimeout(timer);
  }
  return { status: 'UNAVAILABLE' };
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
  if (!('adapterId' in adapter || 'simulate' in adapter || 'lookup' in adapter)) {
    return { quote: quote.bind(adapter) };
  }
  const { adapterId, simulate, lookup } = adapter;
  if (
    typeof adapterId !== 'string' ||
    !/^[a-zA-Z0-9_-]{1,64}$/.test(adapterId) ||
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
    return { source: this.source, window, offers: { sampleA, sampleB } };
  }
}
