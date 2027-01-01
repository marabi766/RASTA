import { createCipheriv, createDecipheriv, hkdfSync, randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';
import { assetIdSchema, ERROR_CODES, isoDateTime } from '@rasta/contracts';
import { insuranceComparisonSchema } from '@rasta/contracts/dist/common/insurance-quotes';
import { getContext, RastaError } from '@rasta/nest-common';
import { hashRequest, requiredIdempotencyKey } from '../asset/idempotency';
import { IN_FLIGHT_WAIT_MS } from '../config/operation-budgets';
import {
  attemptReferenceSchema,
  preDispatchRefusal,
  recheckAccess,
  recoveryTag,
  unresolvedDispatch,
  type AttemptKey,
  type NewSaleAttemptStore,
  type OfferProtection,
  type Receipt,
  type Simulation,
} from './new-sale-attempt-store';
import {
  COMPARISON_ONLY,
  saleAdapterBinding,
  saleCapabilities,
  sameInsuranceWindow,
  simulationProvider,
  type NewSaleProvider,
  type SaleAdapters,
} from './insurance-quote-comparison';
import {
  fixtureOffers,
  fixtureSaleWindow,
  insuranceQuoteResponseSchema,
  newSaleSelectionSchema,
  ownershipBindingSchema,
  readSaleBindings,
  type InsuranceQuoteResponse,
  type NewSaleSelection,
} from './insurance-quotes';
import type { InsuranceService } from './insurance.service';

export const fixtureCommandSchema = z.strictObject({
  assetId: assetIdSchema,
  idempotencyKey: z.string(),
  selection: newSaleSelectionSchema.omit({ adapterBinding: true, coverageOverlap: true }),
});

const newSaleCommand = fixtureCommandSchema.extend({ selection: newSaleSelectionSchema });
export const insuranceSimulationBodySchema = newSaleCommand.pick({ selection: true });
export const newSaleReviewSchema = insuranceSimulationBodySchema.extend({
  attemptReference: attemptReferenceSchema.optional(),
});
export type NewSaleReview = z.infer<typeof newSaleReviewSchema>;
const reviewedNewSale = newSaleReviewSchema.extend({
  ownershipBinding: ownershipBindingSchema,
});
export type InsuranceSimulationBody = z.infer<typeof insuranceSimulationBodySchema>;
export const insuranceSimulationQuerySchema = z.strictObject({});
export type Recovered = {
  status: 'RECOVERED';
  reference: Receipt['reference'];
  selection: NewSaleSelection;
  ownershipBinding: string;
};
export type Recovery = Recovered | Extract<Simulation, { status: 'UNVERIFIED' }>;
// Never offer a truncated set. Bound both the response and the sealed reads
// performed when several purchases share a coverage window.
export const maxReceiptChoices = 20;
export const saleQuoteDaySchema = z.iso.date();
export const saleChoiceSchema = z.string().regex(/^sc1_[a-f0-9]{64}$/);
export const saleChoicesSchema = z.array(saleChoiceSchema).min(2).max(maxReceiptChoices);
// Publish UTC strings in the API and still apply the full midnight and duration checks.
const windowSchema = newSaleSelectionSchema.shape.window;
export const simulationSelection = newSaleSelectionSchema.extend({
  window: z
    .strictObject({
      ...windowSchema.shape,
      validFrom: z.string().check(isoDateTime()),
      validTo: z.string().check(isoDateTime()),
    })
    .pipe(windowSchema),
});
// The saved choice already commits to the adapter. Its identity stays inside the service.
export const pendingSaleSelection = simulationSelection.omit({ adapterBinding: true });
export const pendingSaleReviewSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('INSPECT'), choice: saleChoiceSchema }),
  z.strictObject({
    action: z.literal('RECONCILE'),
    choice: saleChoiceSchema,
    selection: pendingSaleSelection,
    ownershipBinding: ownershipBindingSchema,
  }),
]);
export type PendingSaleReview = z.infer<typeof pendingSaleReviewSchema>;
export type NewSaleRecovery =
  | Recovery
  | { status: 'CHOICES'; choices: string[]; unresolved?: boolean }
  | ({ status: 'PENDING_REVIEW' } & Pick<Recovered, 'selection' | 'ownershipBinding'>);

const replySchema = z.strictObject({
  source: z.literal('FIXTURE'),
  binding: z.string(),
  reference: z.uuidv4(),
});
export type FixtureReply = Readonly<z.infer<typeof replySchema>>;
export type Operation = 'simulate' | 'lookup';

export type { NewSaleProvider };

// The provider's evidence is independent of the application's dispatch claim.
// Return the first acknowledgement atomically. Reads must never create one.
export interface FixtureAcknowledgementStore {
  recordIfAbsent(reply: FixtureReply): Promise<FixtureReply>;
  lookup(binding: string): Promise<unknown>;
}

// Bounded and process-local by default. Losing this store or evicting an
// acknowledgement leaves the attempt unverified, never eligible for reissue.
const maxFixtureReplies = 1024;

export class InMemoryFixtureAcknowledgements implements FixtureAcknowledgementStore {
  // Keep the one-shot outage with its acknowledgement across provider replacements.
  // Eviction removes both, and a duplicate dispatch cannot rearm the outage.
  private readonly replies = new Map<string, { reply: FixtureReply; failNextLookup: boolean }>();

  constructor(
    private readonly lookupScenario:
      'AVAILABLE' | 'FAIL_FIRST_LOOKUP_AFTER_ACCEPTANCE' = 'AVAILABLE',
  ) {}

  recordIfAbsent(candidate: FixtureReply): Promise<FixtureReply> {
    const { data } = replySchema.safeParse(candidate);
    if (!data) return Promise.reject(RastaError.validation([], 'Invalid fixture acknowledgement'));
    const reply = Object.freeze(data);
    const existing = this.replies.get(reply.binding);
    if (existing) return Promise.resolve(existing.reply);
    if (this.replies.size >= maxFixtureReplies) {
      const oldest = this.replies.keys().next();
      if (!oldest.done) this.replies.delete(oldest.value);
    }
    this.replies.set(reply.binding, {
      reply,
      failNextLookup: this.lookupScenario === 'FAIL_FIRST_LOOKUP_AFTER_ACCEPTANCE',
    });
    return Promise.resolve(reply);
  }

  lookup(binding: string): Promise<unknown> {
    const entry = this.replies.get(binding);
    if (entry?.failNextLookup) {
      entry.failNextLookup = false;
      return Promise.reject(RastaError.upstreamUnavailable('insurance-fixture'));
    }
    return Promise.resolve(entry?.reply);
  }
}

// Constructor-only fixture behavior. Status reads never drop or create evidence.
export type FixtureDispatchScenario = 'ACKNOWLEDGE' | 'LOSE_REPLY_AFTER_ACCEPTANCE';

// ADR-046: the double only acknowledges an opaque request. It cannot register
// a policy, collect a premium or disclose asset or customer details.
export class FixtureNewSaleProvider implements NewSaleProvider {
  constructor(
    private readonly acknowledgements: FixtureAcknowledgementStore = new InMemoryFixtureAcknowledgements(),
    private readonly scenario: FixtureDispatchScenario = 'ACKNOWLEDGE',
  ) {}

  async simulate(binding: string): Promise<FixtureReply> {
    const accepted = await this.acknowledgements.recordIfAbsent({
      source: 'FIXTURE',
      binding,
      reference: randomUUID(),
    });
    if (this.scenario === 'LOSE_REPLY_AFTER_ACCEPTANCE') {
      throw RastaError.upstreamUnavailable('insurance-fixture');
    }
    return accepted;
  }

  lookup(binding: string): Promise<unknown> {
    return this.acknowledgements.lookup(binding);
  }
}

const unverified = Object.freeze({ status: 'UNVERIFIED' } as const);
const initialPollMs = 50;
const maxPollMs = 500;

// Fixture only. No policy or payment.
export type PreparedSimulation = {
  request: AttemptKey;
  provider?: NewSaleProvider;
  validateWithoutReceipt?: () => Promise<void>;
  beforeClaim?: () => Promise<void>;
  assertSaleWindow?: (at: Date) => void;
  recheckReceipt?: () => Promise<void>;
  beforeDispatch: () => Promise<void>;
};

type PreparedAttempt = PreparedSimulation | { request: AttemptKey; savedOnly: true };

export type NewSaleStatus = Simulation | Readonly<{ status: 'PRE_DISPATCH_REFUSED' }>;

export abstract class FixtureIssuanceAdapter<
  TInsurance extends Pick<InsuranceService, 'compareQuotes'> = Pick<
    InsuranceService,
    'compareQuotes'
  >,
> {
  // Coalesce overlapping calls here only. The database owns every decision
  // to dispatch, including on another replica or after a restart.
  private readonly inFlight = new Map<string, Promise<NewSaleStatus>>();

  constructor(
    protected readonly insurance: TInsurance,
    private readonly provider: NewSaleProvider,
    private readonly timeoutMs: number,
    protected readonly attempts: NewSaleAttemptStore,
    protected readonly saleAdapters?: SaleAdapters,
  ) {
    if (!z.int32().positive().safeParse(timeoutMs).success) {
      throw RastaError.validation([], 'Invalid simulation timeout');
    }
  }

  async issue(input: unknown): Promise<Simulation> {
    return this.runPrepared(await this.prepare(input, 'simulate'), 'simulate');
  }

  async status(input: unknown): Promise<Simulation> {
    return this.runPrepared(await this.prepare(input, 'lookup'), 'lookup');
  }

  protected abstract prepare(input: unknown, operation: Operation): Promise<PreparedAttempt>;

  protected async runPrepared(
    prepared: PreparedAttempt,
    operation: Operation,
  ): Promise<Simulation> {
    // Issuance and receipt-only reads cannot authorize a replacement.
    const result = await this.inspectAttempt(prepared, operation);
    return result.status === 'PRE_DISPATCH_REFUSED' ? unverified : result;
  }

  protected async inspectAttempt(
    prepared: PreparedAttempt,
    operation: Operation,
  ): Promise<NewSaleStatus> {
    try {
      // A retired simulator can only replay owner evidence. Never join a
      // running dispatch or reconcile an unresolved claim through a fallback.
      if ('savedOnly' in prepared) {
        const receipt = await this.attempts.savedReceipt(prepared.request);
        if (!receipt) throw RastaError.businessRule('Insurance offer changed or unavailable');
        await recheckAccess(prepared.request);
        return receipt;
      }
      const flight = operation + prepared.request.requestHash;
      let pending = this.inFlight.get(flight);
      if (!pending) {
        pending = this.resolveAttempt(prepared, operation).finally(() =>
          this.inFlight.delete(flight),
        );
        this.inFlight.set(flight, pending);
      }
      const result = await pending;
      // Share the durable outcome, never the caller's authorization. A transfer
      // can happen during provider I/O, the completion write or a replay read.
      if (result.status === 'SIMULATED' || result.status === 'PRE_DISPATCH_REFUSED') {
        await (prepared.recheckReceipt?.() ?? recheckAccess(prepared.request));
      }
      return result;
    } catch (error) {
      if (error instanceof RastaError) throw error;
      throw RastaError.internal('Insurance simulation store unavailable');
    }
  }

  protected assertFresh(
    comparison: unknown,
    selection: z.infer<typeof fixtureCommandSchema>['selection'],
    onRepriced?: () => RastaError,
  ): void {
    const fresh = insuranceComparisonSchema.safeParse(comparison);
    const offer = fresh.data?.offers[selection.sample];
    if (!fresh.data || offer?.status !== 'AVAILABLE') {
      throw RastaError.businessRule('Insurance offer changed or unavailable');
    }
    if (
      hashRequest([fresh.data.window, offer]) === hashRequest([selection.window, selection.offer])
    )
      return;
    if (
      onRepriced &&
      hashRequest(fresh.data.window) === hashRequest(selection.window) &&
      (offer.premiumMinor !== selection.offer.premiumMinor ||
        offer.deductibleMinor !== selection.offer.deductibleMinor)
    ) {
      throw onRepriced();
    }
    throw RastaError.businessRule('Insurance offer changed or unavailable');
  }

  private async resolveAttempt(
    prepared: PreparedSimulation,
    operation: Operation,
  ): Promise<NewSaleStatus> {
    const { request } = prepared;
    let prior = await this.attempts.read(request);
    const beforeClaim = !prior && operation === 'simulate' ? prepared.beforeClaim : undefined;
    // An unresolved replay still requires its usual validation. Only a
    // missing claim can use the more specific pre-claim refusal below.
    if (!beforeClaim && prior?.outcome?.status !== 'SIMULATED') {
      await prepared.validateWithoutReceipt?.();
    }
    if (!prior && operation === 'lookup') return unverified;
    let claimedAt: Date | undefined;
    if (beforeClaim) {
      try {
        await beforeClaim();
        claimedAt = new Date();
        prepared.assertSaleWindow?.(claimedAt);
      } catch (error) {
        if (!(error instanceof RastaError) || error.code !== ERROR_CODES.BUSINESS_RULE_VIOLATION) {
          throw error;
        }
        // A competing confirmation can commit while the quote expires. Only
        // the exact durable request can supersede a failed terms check.
        prior = await this.attempts.read(request);
        if (!prior) throw error;
      }
    }
    if (!prior) {
      const token = await this.attempts.claim(request, claimedAt);
      if (token) {
        try {
          await prepared.beforeDispatch();
          prepared.assertSaleWindow?.(new Date());
        } catch (error) {
          // Close a claim invalidated while waiting for the durable insert.
          await this.attempts.finish(request, token, preDispatchRefusal);
          throw error;
        }
        const receipt = await this.request(prepared, 'simulate');
        if (await this.attempts.finish(request, token, receipt ?? unresolvedDispatch)) {
          return receipt ?? unverified;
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
    if (operation === 'lookup' && prior.refusedBeforeDispatch)
      return { status: 'PRE_DISPATCH_REFUSED' };
    if (prior.outcome && prior.outcome.status !== unresolvedDispatch.status) return prior.outcome;
    if (operation !== 'lookup') return unverified;

    // A missing or invalid lookup reply leaves the original claim recoverable.
    await recheckAccess(request);
    const reply = await this.request(prepared, 'lookup');
    if (!reply) return unverified;
    return (await this.attempts.confirmLookup(request, prior, reply)) ?? unverified;
  }

  private async request(
    { request: { requestHash: binding }, provider = this.provider }: PreparedSimulation,
    operation: Operation,
  ): Promise<Receipt | null> {
    let timer: NodeJS.Timeout | undefined;
    try {
      const deadline = performance.now() + this.timeoutMs;
      const timeout = new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), this.timeoutMs);
      });
      const reply = await Promise.race([provider[operation](binding), timeout]);
      // A stalled event loop can resume the provider promise before the overdue timer.
      if (performance.now() >= deadline) return null;
      const { data } = replySchema.safeParse(reply);
      // Reading the evidence must also finish within the original request budget.
      if (!data || data.binding !== binding || performance.now() >= deadline) return null;
      return Object.freeze({ status: 'SIMULATED', reference: `SIM-${data.reference}` } as const);
    } catch {
      // Transport failures and unreadable replies cannot prove non-acceptance.
      // Never retain or disclose provider error details.
      return null;
    } finally {
      clearTimeout(timer);
    }
  }
}

// Preserve the v1 request hash, including the original adapter when paired.
function newSaleHash(
  scope: string,
  userId: string,
  assetId: string,
  selection: NewSaleSelection,
  ownershipBinding: string,
): string {
  return hashRequest({ scope, userId, assetId, selection, ownershipBinding });
}

function matchesSaleWindow(selection: NewSaleSelection, createdAt: Date): boolean {
  return sameInsuranceWindow(fixtureSaleWindow(createdAt), selection.window);
}

// Only choice discovery permits price revisions. Receipt verification, explicit
// reviews and the choice snapshot always use the complete original selection.
function saleChoiceContext(selection: NewSaleSelection, includePriceChoices?: true): string {
  if (!includePriceChoices) return hashRequest(selection);
  const { premiumMinor: _premium, deductibleMinor: _deductible, ...terms } = selection.offer;
  return hashRequest({ ...selection, offer: terms });
}

// Both an explicit attempt reference and an exact keyed replay must prove
// the original adapter, actor, ownership history, overlap, price and UTC day.
function savedSaleRequest(
  key: string,
  userId: string,
  assetId: string,
  selection: NewSaleSelection,
  ownershipBinding: string,
  recheckNewSale: () => Promise<void>,
): AttemptKey {
  const requestHash = newSaleHash(key, userId, assetId, selection, ownershipBinding);
  return {
    key,
    requestHash,
    recoveryTag: recoveryTag(key, userId, assetId, ownershipBinding),
    offer: offerProtection('newSale', selection.offer, ownershipBinding, requestHash),
    matchesSaleWindow: (createdAt) => matchesSaleWindow(selection, createdAt),
    recheckNewSale,
  };
}

// Only the two rial amounts vary outside the closed set of review candidates.
// Keep them opaque in the claim and bind them to the live ownership context
// and this exact request. Access checks and the full review hash still apply.
const ivBytes = 12;
const amountBytes = 8; // Each validated amount has at most 19 decimal digits.
const authTagBytes = 16;
const keyBytes = 32;
const offerCipher = 'aes-256-gcm';
const offerContexts = {
  newSale: 'rasta:insurance-new-sale-offer:v3',
  renewal: 'rasta:insurance-renewal-offer:v3',
} as const;
type OfferKind = keyof typeof offerContexts;

function offerKey(kind: OfferKind, ownershipBinding: string, requestHash: string): Buffer {
  return Buffer.from(
    hkdfSync('sha256', ownershipBinding, requestHash, offerContexts[kind], keyBytes),
  );
}

function protectOffer(
  kind: OfferKind,
  offer: NewSaleSelection['offer'],
  ownershipBinding: string,
  requestHash: string,
): string {
  const iv = randomBytes(ivBytes);
  const cipher = createCipheriv(offerCipher, offerKey(kind, ownershipBinding, requestHash), iv);
  const amounts = Buffer.alloc(2 * amountBytes);
  amounts.writeBigUInt64BE(BigInt(offer.premiumMinor));
  amounts.writeBigUInt64BE(BigInt(offer.deductibleMinor), amountBytes);
  return Buffer.concat([iv, cipher.update(amounts), cipher.final(), cipher.getAuthTag()]).toString(
    'base64url',
  );
}

export function restoreOffer(
  kind: OfferKind,
  encoded: string,
  ownershipBinding: string,
  requestHash: string,
): NewSaleSelection['offer'] | undefined {
  try {
    const bytes = Buffer.from(encoded, 'base64url');
    if (bytes.toString('base64url') !== encoded) return undefined;
    const decipher = createDecipheriv(
      offerCipher,
      offerKey(kind, ownershipBinding, requestHash),
      bytes.subarray(0, ivBytes),
    );
    decipher.setAuthTag(bytes.subarray(-authTagBytes));
    const amounts = Buffer.concat([
      decipher.update(bytes.subarray(ivBytes, -authTagBytes)),
      decipher.final(),
    ]);
    return newSaleSelectionSchema.shape.offer.safeParse({
      status: 'AVAILABLE',
      currency: 'IRR',
      premiumMinor: amounts.readBigUInt64BE().toString(),
      deductibleMinor: amounts.readBigUInt64BE(amountBytes).toString(),
    }).data;
  } catch {
    return undefined;
  }
}

export function offerProtection(
  kind: OfferKind,
  offer: NewSaleSelection['offer'],
  ownershipBinding: string,
  requestHash: string,
): OfferProtection {
  return {
    protect: () => protectOffer(kind, offer, ownershipBinding, requestHash),
    matches: (encoded) => {
      const restored = restoreOffer(kind, encoded, ownershipBinding, requestHash);
      return (
        restored?.premiumMinor === offer.premiumMinor &&
        restored.deductibleMinor === offer.deductibleMinor
      );
    },
  };
}

export class NewSaleIssuanceAdapter extends FixtureIssuanceAdapter<
  Pick<InsuranceService, 'compareQuotes' | 'newSaleStatusAccess'>
> {
  async reviewStatus(input: unknown): Promise<NewSaleStatus> {
    return this.inspectAttempt(await this.prepare(input, 'lookup'), 'lookup');
  }

  async recover(
    assetId: string,
    review?: z.infer<typeof reviewedNewSale>,
    choice?: string,
    includePriceChoices?: true,
    savedOnly?: true,
    pendingReview?: PendingSaleReview,
    quoteDay?: string,
  ): Promise<NewSaleRecovery> {
    const { organizationId, userId, authType } = getContext();
    if (authType !== 'USER' || !organizationId || !userId) throw RastaError.forbidden();
    const target = reviewedNewSale.optional().safeParse(review);
    const request = pendingSaleReviewSchema.optional().safeParse(pendingReview);
    const day = saleQuoteDaySchema.optional().safeParse(quoteDay);
    if (
      !target.success ||
      !request.success ||
      !day.success ||
      (day.data !== undefined && target.data) ||
      (request.data && (includePriceChoices !== true || savedOnly || choice !== undefined)) ||
      (includePriceChoices && target.data) ||
      (savedOnly && includePriceChoices !== true) ||
      (choice !== undefined &&
        (!saleChoiceSchema.safeParse(choice).success || target.data?.attemptReference))
    )
      throw RastaError.validation([], 'Invalid new-sale review');
    const requested = request.data;
    const { ownershipBinding, saleBindings } = await this.insurance.newSaleStatusAccess(assetId);
    if (!ownershipBinding || !ownershipBindingSchema.safeParse(ownershipBinding).success) {
      throw RastaError.notFound('Asset', assetId);
    }
    if (target.data && target.data.ownershipBinding !== ownershipBinding) return unverified;
    const recheckNewSale = async (): Promise<void> => {
      const current = await this.insurance.newSaleStatusAccess(assetId, ownershipBinding);
      if (current.ownershipBinding !== ownershipBinding)
        throw RastaError.notFound('Asset', assetId);
    };
    const receiptRequest = (key: string, selection: NewSaleSelection): AttemptKey =>
      savedSaleRequest(key, userId, assetId, selection, ownershipBinding, recheckNewSale);
    if (target.data?.attemptReference) {
      const { selection, attemptReference: key } = target.data;
      if (!selection.adapterBinding) return unverified;
      const receipt = await this.attempts.savedReceipt(receiptRequest(key, selection));
      if (!receipt) return unverified;
      await recheckNewSale();
      return { status: 'RECOVERED', reference: receipt.reference, selection, ownershipBinding };
    }
    const bindings = readSaleBindings(saleBindings, saleCapabilities(this.saleAdapters));
    if (!bindings) return unverified;
    const reviewed = target.data?.selection;
    const selected = reviewed && hashRequest(reviewed);
    // Filter the verified window, never an unverified claim timestamp. Coverage
    // starts at the next UTC midnight, even for a quote made exactly at midnight.
    const quotedWindow = day.data && fixtureSaleWindow(new Date(`${day.data}T00:00:00.000Z`));
    // A retired sample has no live binding. Use the reviewed binding only
    // to reconstruct its original request hash, never to select a provider.
    const retired =
      reviewed && bindings[reviewed.sample] === COMPARISON_ONLY ? reviewed : undefined;

    // The claim predates dispatch. Only older or fixed fixture claims can
    // omit the price. Match the original UTC day, adapter and overlap by hash.
    const match = () =>
      this.attempts.recoveryCandidates<NewSaleSelection>(
        {
          kind: 'newSale',
          tag: (key) => recoveryTag(key, userId, assetId, ownershipBinding),
          acceptsReview: (candidate) =>
            (!quotedWindow || sameInsuranceWindow(candidate.window, quotedWindow)) &&
            (selected === undefined || hashRequest(candidate) === selected),
          matches: ({ key, requestHash, createdAt }, protectedOffer) => {
            const offer = protectedOffer
              ? restoreOffer('newSale', protectedOffer, ownershipBinding, requestHash)
              : undefined;
            if (protectedOffer && !offer) return undefined;
            const window = fixtureSaleWindow(createdAt);
            return (['sampleA', 'sampleB'] as const)
              .flatMap((sample): NewSaleSelection[] => {
                const adapterBinding =
                  retired?.sample === sample ? retired.adapterBinding : bindings[sample];
                if (!adapterBinding || adapterBinding === COMPARISON_ONLY) return [];
                const selection: NewSaleSelection = {
                  kind: 'REVIEWED',
                  sample,
                  window,
                  offer: offer ?? fixtureOffers[sample],
                };
                const bound = { ...selection, adapterBinding };
                // Older fixture receipts have no adapter binding. Their complete
                // request hash must still match this actor and ownership history.
                return this.saleAdapters ? [bound] : [bound, selection];
              })
              .flatMap((selection): NewSaleSelection[] => [
                selection,
                { ...selection, coverageOverlap: true },
              ])
              .filter(
                (selection) =>
                  newSaleHash(key, userId, assetId, selection, ownershipBinding) === requestHash,
              );
          },
        },
        maxReceiptChoices,
      );
    const candidates = await match();
    if (!candidates?.[0]) return unverified;
    const candidate = candidates[0];
    const prepareLookup = (row: typeof candidate): Promise<PreparedAttempt> =>
      this.prepareReview(row.key, userId, assetId, row.review, 'lookup', ownershipBinding);
    if (candidates.length > 1 || savedOnly || requested) {
      const context = saleChoiceContext(candidate.review, includePriceChoices);
      if (
        !candidate.review.adapterBinding ||
        candidates.some((row) => saleChoiceContext(row.review, includePriceChoices) !== context)
      )
        return unverified;

      // A sealed receipt selection never authorizes a sibling lookup. A pending
      // review must identify the one proven timeout in the same saved set.
      const sealed: {
        createdAtMs: number;
        reference: Receipt['reference'];
        selection: NewSaleSelection;
      }[] = [];
      let pending: { row: typeof candidate; index: number; createdAtMs: number } | undefined;
      for (const row of candidates) {
        const attempt = await this.attempts.readReceiptAttempt(receiptRequest(row.key, row.review));
        if (!attempt || attempt.token !== row.claimToken || row.createdAtMs === undefined)
          return unverified;
        if (attempt.outcome?.status === 'SIMULATED') {
          sealed.push({
            createdAtMs: row.createdAtMs,
            reference: attempt.outcome.reference,
            selection: row.review,
          });
          continue;
        }
        // A saved-only read can skip one proven timeout. A bare claim is
        // insufficient, and the skipped row stays in the choice snapshot.
        const timedOut = attempt.outcome?.status === unresolvedDispatch.status;
        const mayReconcile = !target.data && choice === undefined && (!attempt.outcome || timedOut);
        if (pending || (savedOnly || requested ? !timedOut : !mayReconcile)) return unverified;
        pending = { row, index: sealed.length, createdAtMs: row.createdAtMs };
      }
      const references = new Set(sealed.map(({ reference }) => reference));
      if (!sealed.length || references.size !== sealed.length) return unverified;
      const choiceFor = (snapshot: string): ((reference: string) => string) => {
        const scope = hashRequest({
          purpose: 'rasta:insurance-new-sale-choice:v1',
          organizationId,
          userId,
          assetId,
          ownershipBinding,
          ...(day.data && { quoteDay: day.data }),
          ...((savedOnly || requested) && { savedOnly: true }),
          selected,
          snapshot,
        });
        return (reference) => `sc1_${hashRequest({ scope, reference })}`;
      };
      if (requested) {
        // Authenticate the complete saved set before revealing terms or looking up a timeout.
        const savedChoice = choiceFor(hashRequest(candidates));
        if (
          !pending ||
          !sealed.some(({ reference }) => savedChoice(reference) === requested.choice)
        )
          return unverified;
        const { adapterBinding, ...original } = pending.row.review;
        if (
          !adapterBinding ||
          (requested.action === 'RECONCILE' &&
            (requested.ownershipBinding !== ownershipBinding ||
              hashRequest(requested.selection) !== hashRequest(original)))
        )
          return unverified;
      }
      let reconciled: Receipt['reference'] | undefined;
      let recheckChoices = recheckNewSale;
      if (pending && !savedOnly && requested?.action !== 'INSPECT') {
        const { row, index, createdAtMs } = pending;
        // An owner-wide lookup still requires identical amounts. Only the exact
        // timeout reviewed above can be checked beside a differently priced sale.
        if (includePriceChoices && !requested) {
          const terms = hashRequest(row.review);
          if (candidates.some(({ review }) => hashRequest(review) !== terms)) return unverified;
        }
        const before = await match();
        if (!before || hashRequest(before) !== hashRequest(candidates)) return unverified;
        const prepared = await prepareLookup(row);
        if ('savedOnly' in prepared || !prepared.provider) return unverified;
        const result = await this.runPrepared(prepared, 'lookup');
        if (result.status !== 'SIMULATED' || references.has(result.reference)) return unverified;
        const confirmed = await this.attempts.readReceiptAttempt(
          receiptRequest(row.key, row.review),
        );
        if (
          confirmed?.outcome?.status !== 'SIMULATED' ||
          confirmed.outcome.reference !== result.reference
        )
          return unverified;

        // Only this seal may change. Keep key order for tied timestamps so
        // the next cold read produces exactly the same choices.
        reconciled = result.reference;
        candidates[index] = { ...row, claimToken: confirmed.token };
        sealed.splice(index, 0, {
          createdAtMs,
          reference: result.reference,
          selection: row.review,
        });
        recheckChoices = () => recheckAccess(prepared.request);
      }
      const snapshot = hashRequest(candidates);
      const current = await match();
      if (!current || hashRequest(current) !== snapshot) return unverified;
      await recheckChoices();
      if (requested && pending) {
        const selection = pending.row.review;
        if (requested.action === 'INSPECT')
          return { status: 'PENDING_REVIEW', selection, ownershipBinding };
        if (!reconciled) return unverified;
        return { status: 'RECOVERED', reference: reconciled, selection, ownershipBinding };
      }
      const savedChoice = choiceFor(snapshot);
      sealed.sort((left, right) => left.createdAtMs - right.createdAtMs);
      const choices = sealed.map(({ reference }) => savedChoice(reference));
      if (choice === undefined)
        return {
          status: 'CHOICES',
          choices,
          ...(savedOnly && { unresolved: pending !== undefined }),
        };
      const purchase = sealed[choices.indexOf(choice)];
      if (!purchase) return unverified;
      return {
        status: 'RECOVERED',
        reference: purchase.reference,
        selection: purchase.selection,
        ownershipBinding,
      };
    }
    // A forged or stale selection must never fall back to reconciliation.
    if (choice !== undefined) return unverified;
    const { key, review: selection } = candidate;
    const prepared = await prepareLookup(candidate);
    // A local status read can predate a seal committed by another replica.
    // Check the exact reviewed receipt before joining that in-flight lookup.
    const saved =
      target.data && selection.adapterBinding
        ? await this.attempts.readReceiptAttempt(receiptRequest(key, selection))
        : undefined;
    if (saved && saved.token !== candidate.claimToken) return unverified;
    const receipt = saved?.outcome?.status === 'SIMULATED' ? saved.outcome : undefined;
    if (!receipt && (retired || 'savedOnly' in prepared)) return unverified;
    const result = receipt ?? (await this.runPrepared(prepared, 'lookup'));
    if (result.status !== 'SIMULATED') return result;

    // Only reconciliation may have changed the selected claim's seal.
    const current = await match();
    if (
      current?.length !== 1 ||
      current[0]?.key !== key ||
      current[0].requestHash !== candidate.requestHash ||
      (receipt && current[0].claimToken !== candidate.claimToken)
    )
      return unverified;
    await recheckAccess(prepared.request);
    return {
      status: 'RECOVERED',
      reference: result.reference,
      selection,
      ownershipBinding,
    };
  }

  protected async prepare(input: unknown, operation: Operation): Promise<PreparedAttempt> {
    const { organizationId, userId, authType } = getContext();
    if (authType !== 'USER' || !organizationId || !userId) throw RastaError.forbidden();
    const { data } = newSaleCommand.safeParse(input);
    if (!data) throw RastaError.validation([], 'Invalid new-sale selection');
    const { assetId, selection } = data;
    const key = requiredIdempotencyKey(data.idempotencyKey);
    return this.prepareReview(
      hashRequest({ organizationId, key }),
      userId,
      assetId,
      selection,
      operation,
    );
  }

  private async prepareReview(
    scope: string,
    userId: string,
    assetId: string,
    selection: NewSaleSelection,
    operation: Operation,
    expectedOwnership?: string,
  ): Promise<PreparedAttempt> {
    // Both issue and status can replay a durable receipt after the quote expires.
    const { ownershipBinding, ownershipGeneration, saleBindings } =
      await this.insurance.newSaleStatusAccess(assetId, expectedOwnership);
    if (!ownershipBinding || !ownershipBindingSchema.safeParse(ownershipBinding).success) {
      throw RastaError.notFound('Asset', assetId);
    }
    const legacy = this.saleAdapters === undefined && selection.adapterBinding === undefined;
    const expected = saleAdapterBinding(
      ownershipBinding,
      selection.sample,
      this.saleAdapters?.[selection.sample],
    );
    const matchesAdapter = (bindings: InsuranceQuoteResponse['saleBindings']): boolean =>
      readSaleBindings(bindings, saleCapabilities(this.saleAdapters))?.[selection.sample] ===
      expected;
    if (!matchesAdapter(saleBindings)) {
      throw RastaError.businessRule('Insurance offer changed or unavailable');
    }

    const recheckReceipt = async (): Promise<void> => {
      const current = await this.insurance.newSaleStatusAccess(assetId, ownershipBinding);
      if (current.ownershipBinding !== ownershipBinding)
        throw RastaError.notFound('Asset', assetId);
      // The command can already be durable. A withheld receipt must never
      // tell the caller it is safe to start a new sale.
      if (!matchesAdapter(current.saleBindings)) {
        throw RastaError.businessRule('Insurance sale receipt unavailable');
      }
    };
    if (!legacy && selection.adapterBinding !== expected) {
      // A different live simulator still requires a new review. When the
      // original is retired, only the bound, sealed request can be replayed.
      if (selection.adapterBinding && (expected === COMPARISON_ONLY || !this.saleAdapters)) {
        return {
          savedOnly: true,
          request: savedSaleRequest(
            scope,
            userId,
            assetId,
            selection,
            ownershipBinding,
            recheckReceipt,
          ),
        };
      }
      throw RastaError.businessRule('Insurance offer changed or unavailable');
    }
    const provider = simulationProvider(this.saleAdapters, selection.sample);
    // Check both price and coverage on each side of the durable claim. A
    // completed receipt still belongs to the review that authorized dispatch.
    const validateTerms = async (): Promise<void> => {
      // Unbound fixture commands can only start a claim for the original
      // owner. Existing receipts remain readable by their exact request hash.
      if (legacy && ownershipGeneration !== 0) {
        throw RastaError.businessRule('Insurance offer changed or unavailable');
      }
      const current = insuranceQuoteResponseSchema.safeParse(
        await this.insurance.compareQuotes(assetId, undefined, ownershipBinding, true),
      ).data;
      if (!current) throw RastaError.businessRule('Insurance offer changed or unavailable');
      const {
        saleBindings: bindings,
        saleCapabilities: _capabilities,
        coverageOverlap,
        ...comparison
      } = current;
      if (!matchesAdapter(bindings) || coverageOverlap !== selection.coverageOverlap) {
        throw RastaError.businessRule('Insurance offer changed or unavailable');
      }
      this.assertFresh(comparison, selection);
    };

    const requestHash = newSaleHash(scope, userId, assetId, selection, ownershipBinding);
    const storeOffer =
      provider !== undefined ||
      hashRequest(selection.offer) !== hashRequest(fixtureOffers[selection.sample]);
    return {
      ...(provider && { provider }),
      // Reconciliation checks the original adapter and owner even when current prices change.
      request: {
        key: scope,
        requestHash,
        ...(storeOffer && {
          offer: offerProtection('newSale', selection.offer, ownershipBinding, requestHash),
        }),
        recoveryTag: recoveryTag(scope, userId, assetId, ownershipBinding),
        recheckNewSale: recheckReceipt,
        ...(provider &&
          operation === 'lookup' && {
            matchesSaleWindow: (createdAt: Date) => matchesSaleWindow(selection, createdAt),
          }),
        ...(legacy && { unboundFixture: true }),
      },
      recheckReceipt,
      beforeClaim: validateTerms,
      beforeDispatch: validateTerms,
      assertSaleWindow: (at) => {
        if (!matchesSaleWindow(selection, at)) {
          throw RastaError.businessRule('Insurance offer changed or unavailable');
        }
      },
    };
  }
}
