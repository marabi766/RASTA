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

type Providers = Readonly<Record<keyof InsuranceComparison['offers'], InsuranceProvider>>;

/** Server-side only. Each slot must have its own explicit binding. */
export type LocalInsuranceQuoteAdapters = Providers & { readonly timeoutMs?: number };

// Keep the method and receiver stable across comparison and review, never the price.
export function bindLocalQuoteAdapter(adapter: InsuranceProvider): InsuranceProvider {
  const quote = adapter?.quote;
  if (typeof quote !== 'function') {
    throw RastaError.validation([], 'Invalid local quote adapter');
  }
  return { quote: quote.bind(adapter) };
}

export class InsuranceQuoteComparison {
  constructor(
    private readonly source: InsuranceComparison['source'],
    private readonly providers: Providers,
    private readonly timeoutMs: number,
  ) {
    if (!z.int32().positive().safeParse(timeoutMs).success) {
      throw RastaError.validation([], 'Invalid quote timeout');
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
