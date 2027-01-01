import { createHmac } from 'node:crypto';
import { Logger } from '@nestjs/common';
import { z } from 'zod';
import { ERROR_CODES } from '@rasta/contracts';
import { getContext, getOrganizationId, RastaError } from '@rasta/nest-common';
import type { AssetRepository } from '../asset/asset.repository';
import { hashRequest, requiredIdempotencyKey } from '../asset/idempotency';
import { IN_FLIGHT_WAIT_MS } from '../config/operation-budgets';
import type { InsuranceService } from './insurance.service';
import { COMPARISON_ONLY, simulationProvider } from './insurance-quote-comparison';
import {
  NewSaleAttemptStore,
  attemptReferenceSchema,
  recoveryTag,
  simulationSchema,
  unresolvedDispatch,
  type Attempt,
  type Receipt,
  type RenewalTags,
  type Simulation,
} from './new-sale-attempt-store';
import {
  fixtureOffers,
  insuranceQuoteQuerySchema,
  ownershipBindingSchema,
  type NewSaleSelection,
} from './insurance-quotes';
import {
  FixtureIssuanceAdapter,
  FixtureNewSaleProvider,
  fixtureCommandSchema,
  insuranceSimulationBodySchema,
  maxReceiptChoices,
  offerProtection,
  pendingSaleReviewSchema,
  pendingSaleSelection,
  restoreOffer,
  saleChoiceSchema,
  saleChoicesSchema,
  saleQuoteDaySchema,
  simulationSelection as selection,
  type NewSaleProvider,
  type Operation,
  type PreparedSimulation,
  type Recovery,
} from './new-sale-issuance';

const renewalSchema = fixtureCommandSchema.extend({
  renewalPolicyId: insuranceQuoteQuerySchema.shape.renewalPolicyId.unwrap(),
  ownershipGeneration: z.int32().nonnegative(),
});

const boundRenewalSchema = renewalSchema.omit({ ownershipGeneration: true }).extend({
  ownershipBinding: ownershipBindingSchema,
});
const renewalCommand = z.union([renewalSchema, boundRenewalSchema]);
const reviewedRenewal = boundRenewalSchema
  .pick({ selection: true, ownershipBinding: true })
  .extend({
    attemptReference: attemptReferenceSchema.optional(),
  });
const renewalChoiceSchema = z.string().regex(/^rc1_[a-f0-9]{64}$/);
const renewalChoiceFields = {
  includeChoices: z.literal(true).optional(),
  savedOnly: z.literal(true).optional(),
  reconcileUnresolved: z.literal(true).optional(),
  choice: renewalChoiceSchema.optional(),
};
const reviewedLookup = reviewedRenewal
  .extend(renewalChoiceFields)
  .refine(
    ({ attemptReference, includeChoices, savedOnly, reconcileUnresolved, choice }) =>
      (!reconcileUnresolved || includeChoices === true) &&
      (!savedOnly || (!reconcileUnresolved && (includeChoices === true || choice !== undefined))) &&
      [attemptReference, includeChoices, choice].filter(Boolean).length <= 1,
  );
const renewalBody = renewalSchema.omit({ assetId: true, idempotencyKey: true }).extend({
  selection: selection.omit({ adapterBinding: true, coverageOverlap: true }),
  operation: z.enum(['RENEWAL_SIMULATION', 'RENEWAL_STATUS']),
});
const pendingReview = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('INSPECT'), choice: renewalChoiceSchema }),
  z.strictObject({
    action: z.literal('RECONCILE'),
    choice: renewalChoiceSchema,
    selection: renewalBody.shape.selection,
    ownershipBinding: ownershipBindingSchema,
  }),
]);
const renewalPriceLookup = z
  .strictObject({
    includePriceChoices: z.literal(true),
    savedOnly: z.literal(true).optional(),
    choice: renewalChoiceSchema.optional(),
    pendingReview: pendingReview.optional(),
  })
  .refine(({ savedOnly, choice, pendingReview }) => !pendingReview || (!savedOnly && !choice));
const renewalLookup = z.union([reviewedLookup, renewalPriceLookup]);
type RenewalRecovery =
  | Recovery
  | { status: 'CHOICES'; choices: string[]; unresolved?: boolean }
  | ({ status: 'PENDING_REVIEW'; renewalWindowClosed?: true } & Pick<
      BoundReview,
      'selection' | 'ownershipBinding'
    >);
type ReceiptContext = Awaited<ReturnType<InsuranceService['renewalReceiptContext']>>;
type BoundReview = Omit<z.infer<typeof boundRenewalSchema>, 'idempotencyKey'>;
type Review = BoundReview | Omit<z.infer<typeof renewalSchema>, 'idempotencyKey'>;
type RenewalBindings = Awaited<ReturnType<InsuranceService['assertRenewalStatusAccess']>>;

function renewalTags(
  key: string,
  userId: string,
  assetId: string,
  renewalPolicyId: string,
  current: RenewalBindings,
  reviewed = current.ownershipBinding,
): RenewalTags {
  const tag = recoveryTag(key, userId, assetId, reviewed, renewalPolicyId);
  if (reviewed === current.receiptBinding) return { recoveryTag: tag };
  // Seal both the adapter-bound review and the independent ownership history.
  // Older paired claims only prove ownership while their original pair matches.
  return {
    recoveryTag: hashRequest({ tag, receiptBinding: current.receiptBinding }),
    ...(reviewed === current.ownershipBinding && { legacyRecoveryTag: tag }),
  };
}

function customOffer({ offer, sample }: BoundReview['selection']): boolean {
  return hashRequest(offer) !== hashRequest(fixtureOffers[sample]);
}

function renewalHash(
  scope: string,
  userId: string,
  review: BoundReview & { ownershipGeneration?: number; adapterId?: string },
): string {
  return hashRequest({ scope, userId, ...review });
}

function repricedBeforeClaim(): RastaError {
  return new RastaError(
    ERROR_CODES.BUSINESS_RULE_VIOLATION,
    'Insurance offer changed or unavailable',
    {
      details: [
        {
          path: 'selection.offer',
          code: 'RENEWAL_REPRICED_BEFORE_CLAIM',
          message: 'Renewal offer repriced before claim',
        },
      ],
    },
  );
}

// ADR-046: isolated fixture only. No issuance, policy write, event or payment.
export class RenewalIssuanceAdapter extends FixtureIssuanceAdapter<
  Pick<
    InsuranceService,
    | 'compareQuotes'
    | 'assertRenewalStatusAccess'
    | 'renewalReceiptContext'
    | 'renewalAdapters'
    | 'isCurrentRenewalAdapter'
  >
> {
  async recover(
    assetId: string,
    renewalPolicyId: string,
    review?: z.infer<typeof renewalLookup>,
  ): Promise<RenewalRecovery> {
    const { organizationId, userId, authType } = getContext();
    if (authType !== 'USER' || !organizationId || !userId) throw RastaError.forbidden();
    const target = renewalLookup.optional().safeParse(review);
    if (!target.success) throw RastaError.validation([], 'Invalid renewal review');
    const context = await this.insurance.renewalReceiptContext(assetId, renewalPolicyId);
    const { window } = context;
    const { data } = target;
    const priceChoices = data !== undefined && 'includePriceChoices' in data;
    const reviewed = priceChoices ? undefined : data;
    const requested = priceChoices ? data.pendingReview : undefined;
    const choice = data?.choice;
    const allowChoices = priceChoices || reviewed?.includeChoices || choice !== undefined;
    const ownershipBinding = reviewed?.ownershipBinding ?? context.ownershipBinding;
    const adapters = this.insurance.renewalAdapters;
    const retiredAdapter = ownershipBinding !== context.ownershipBinding;
    const removedPair =
      retiredAdapter && !adapters && context.ownershipBinding === context.receiptBinding;
    let renewalWindowClosed = context.renewalWindowClosed;
    const recheckRenewal = async (): Promise<void> => {
      const current = await this.insurance.renewalReceiptContext(assetId, renewalPolicyId);
      if (
        current.receiptBinding !== context.receiptBinding ||
        ((allowChoices || removedPair) && current.ownershipBinding !== context.ownershipBinding) ||
        hashRequest(current.window) !== hashRequest(window)
      )
        throw RastaError.notFound('Asset', assetId);
      // The policy may roll over while the saved attempts are being read.
      renewalWindowClosed ||= current.renewalWindowClosed;
    };
    const recoverSaved = async (
      key: string,
      matched: BoundReview,
      stillUnique?: (token: string) => Promise<boolean>,
    ): Promise<Recovery> => {
      const attempt = await this.readReviewAttempt(key, userId, context, matched, recheckRenewal);
      if (
        attempt?.outcome?.status !== 'SIMULATED' ||
        (stillUnique && !(await stillUnique(attempt.token)))
      )
        return { status: 'UNVERIFIED' };
      await recheckRenewal();
      const { selection, ownershipBinding } = matched;
      return {
        status: 'RECOVERED',
        reference: attempt.outcome.reference,
        selection,
        ownershipBinding,
      };
    };
    if (reviewed?.attemptReference) {
      return recoverSaved(reviewed.attemptReference, {
        assetId,
        renewalPolicyId,
        selection: reviewed.selection,
        ownershipBinding: reviewed.ownershipBinding,
      });
    }
    // Without a signed review we need the original adapter pair as well as the owner.
    if (priceChoices && ownershipBinding === context.receiptBinding)
      return { status: 'UNVERIFIED' };
    // Retirement changes the adapter binding. Only a paired claim that also
    // proves today's ownership history can be read under the original review.
    if (
      retiredAdapter &&
      (!reviewed ||
        ownershipBinding === context.receiptBinding ||
        (!removedPair && adapters?.[reviewed.selection.sample]?.capability !== COMPARISON_ONLY))
    )
      return { status: 'UNVERIFIED' };
    const selected = reviewed && hashRequest(reviewed.selection);
    const match = () =>
      this.attempts.recoveryCandidates<BoundReview>(
        {
          kind: 'renewal',
          tag: (key) =>
            renewalTags(key, userId, assetId, renewalPolicyId, context, ownershipBinding),
          acceptsReview: (candidate) =>
            selected === undefined || hashRequest(candidate.selection) === selected,
          matches: ({ key, requestHash }, protectedOffer) => {
            // Legacy claims can only be reconstructed from known fixture terms.
            // Never substitute a current quote for missing or damaged evidence.
            if (protectedOffer && !adapters && !removedPair) return [];
            const offer = protectedOffer
              ? restoreOffer('renewal', protectedOffer, ownershipBinding, requestHash)
              : undefined;
            if (protectedOffer && !offer) return [];
            return (['sampleA', 'sampleB'] as const)
              .filter(
                (sample) => retiredAdapter || adapters?.[sample]?.capability !== COMPARISON_ONLY,
              )
              .map((sample): BoundReview => ({
                assetId,
                renewalPolicyId,
                ownershipBinding,
                selection: {
                  kind: 'REVIEWED',
                  sample,
                  window,
                  offer: offer ?? fixtureOffers[sample],
                },
              }))
              .filter((review) => renewalHash(key, userId, review) === requestHash);
          },
        },
        allowChoices ? maxReceiptChoices : 1,
      );
    const candidates = await match();
    // With neither the pair nor an attempt reference, a signed review may
    // recover exactly one sealed claim, even when the caller requests choices.
    if (!candidates?.[0] || (removedPair && candidates.length !== 1))
      return { status: 'UNVERIFIED' };
    const candidate = candidates[0];
    const { key, review: matched } = candidate;
    if (candidates.length > 1 || data?.savedOnly) {
      // The request hash already proves the exact current policy window. Only
      // the two stored rial amounts may differ within a price-choice set.
      if (
        priceChoices &&
        candidates.some(
          ({ review: { selection } }) =>
            selection.sample !== matched.selection.sample ||
            selection.offer.currency !== matched.selection.offer.currency,
        )
      )
        return { status: 'UNVERIFIED' };
      // Listing and selecting are read-only. Even on explicit reconciliation,
      // validate every sibling before consulting the original simulator once.
      const sealed: {
        createdAtMs: number;
        reference: Receipt['reference'];
        selection: BoundReview['selection'];
      }[] = [];
      let pending: { row: typeof candidate; index: number; createdAtMs: number } | undefined;
      for (const row of candidates) {
        const attempt = await this.readReviewAttempt(
          row.key,
          userId,
          context,
          row.review,
          recheckRenewal,
        );
        if (!attempt || attempt.token !== row.claimToken || row.createdAtMs === undefined)
          return { status: 'UNVERIFIED' };
        if (attempt.outcome?.status === 'SIMULATED') {
          sealed.push({
            createdAtMs: row.createdAtMs,
            reference: attempt.outcome.reference,
            selection: row.review.selection,
          });
          continue;
        }
        // A bare claim or a damaged seal is not proof of a timeout. Only
        // explicit reconciliation may look up a claim without an outcome.
        const timedOut = attempt.outcome?.status === unresolvedDispatch.status;
        const savedTimeout = (data?.savedOnly || requested) && timedOut;
        const mayReconcile =
          reviewed?.reconcileUnresolved && !retiredAdapter && (!attempt.outcome || timedOut);
        if (pending || (!savedTimeout && !mayReconcile)) return { status: 'UNVERIFIED' };
        pending = { row, index: sealed.length, createdAtMs: row.createdAtMs };
      }
      const references = new Set(sealed.map(({ reference }) => reference));
      if (!sealed.length || references.size !== sealed.length) return { status: 'UNVERIFIED' };
      const choiceFor = (snapshot: string): ((reference: string) => string) => {
        const scope = hashRequest({
          purpose: priceChoices
            ? 'rasta:insurance-renewal-price-choice:v1'
            : 'rasta:insurance-renewal-choice:v1',
          organizationId,
          userId,
          assetId,
          renewalPolicyId,
          ownershipBinding,
          receiptBinding: context.receiptBinding,
          currentBinding: context.ownershipBinding,
          ...((data?.savedOnly || requested) && { savedOnly: true }),
          selected,
          snapshot,
        });
        return (reference) => `rc1_${hashRequest({ scope, reference })}`;
      };
      if (requested) {
        // A saved choice binds the entire set, including the unresolved claim.
        // It never supplies that claim's terms or selects a sibling receipt.
        const savedChoice = choiceFor(hashRequest(candidates));
        if (
          !pending ||
          !sealed.some(({ reference }) => savedChoice(reference) === requested.choice)
        )
          return { status: 'UNVERIFIED' };
        const { review } = pending.row;
        if (
          requested.action === 'RECONCILE' &&
          (requested.ownershipBinding !== review.ownershipBinding ||
            hashRequest(requested.selection) !== hashRequest(review.selection))
        )
          return { status: 'UNVERIFIED' };
      }
      let reconciled: Receipt['reference'] | undefined;
      if (pending && (reviewed?.reconcileUnresolved || requested?.action === 'RECONCILE')) {
        const { row, index, createdAtMs } = pending;
        const before = await match();
        if (!before || hashRequest(before) !== hashRequest(candidates))
          return { status: 'UNVERIFIED' };
        const prepared = await this.prepareReview(row.key, userId, row.review, 'lookup');
        const result = await this.runPrepared(prepared, 'lookup');
        if (result.status !== 'SIMULATED' || references.has(result.reference))
          return { status: 'UNVERIFIED' };
        const confirmed = await this.readReviewAttempt(
          row.key,
          userId,
          context,
          row.review,
          recheckRenewal,
        );
        if (
          confirmed?.outcome?.status !== 'SIMULATED' ||
          confirmed.outcome.reference !== result.reference
        )
          return { status: 'UNVERIFIED' };
        // Only this claim may have acquired a new seal. Preserve key order
        // for tied timestamps and bind every selection to the final set.
        reconciled = result.reference;
        candidates[index] = { ...row, claimToken: confirmed.token };
        sealed.splice(index, 0, {
          createdAtMs,
          reference: result.reference,
          selection: row.review.selection,
        });
      }
      const snapshot = hashRequest(candidates);
      const current = await match();
      if (!current || hashRequest(current) !== snapshot) return { status: 'UNVERIFIED' };
      await recheckRenewal();
      if (requested && pending) {
        const { selection } = pending.row.review;
        if (requested.action === 'INSPECT')
          return {
            status: 'PENDING_REVIEW',
            selection,
            ownershipBinding,
            ...(renewalWindowClosed && { renewalWindowClosed }),
          };
        if (!reconciled) return { status: 'UNVERIFIED' };
        return { status: 'RECOVERED', reference: reconciled, selection, ownershipBinding };
      }
      const savedChoice = choiceFor(snapshot);
      // The key-ordered scan breaks ties for attempts in the same millisecond.
      sealed.sort((left, right) => left.createdAtMs - right.createdAtMs);
      const choices = sealed.map(({ reference }) => savedChoice(reference));
      if (choice === undefined)
        return {
          status: 'CHOICES',
          choices,
          ...(data?.savedOnly && { unresolved: pending !== undefined }),
        };
      const receipt = sealed[choices.indexOf(choice)];
      if (!receipt) return { status: 'UNVERIFIED' };
      return {
        status: 'RECOVERED',
        reference: receipt.reference,
        selection: receipt.selection,
        ownershipBinding,
      };
    }
    // A changed set must not silently select the last remaining receipt.
    if (priceChoices || choice !== undefined || reviewed?.reconcileUnresolved)
      return { status: 'UNVERIFIED' };
    const stillUnique = async (savedToken?: string): Promise<boolean> => {
      const current = await match();
      return (
        current?.length === 1 &&
        current[0]?.key === key &&
        current[0].requestHash === candidate.requestHash &&
        (savedToken === undefined ||
          (candidate.claimToken === savedToken && current[0].claimToken === savedToken))
      );
    };
    if (retiredAdapter) return recoverSaved(key, matched, stillUnique);
    const prepared = await this.prepareReview(key, userId, matched, 'lookup');
    const result = await this.runPrepared(prepared, 'lookup');
    if (result.status !== 'SIMULATED') return result;
    // A second attempt or transfer may have arrived during reconciliation.
    if (!(await stillUnique())) return { status: 'UNVERIFIED' };
    await prepared.recheckReceipt?.();
    return {
      status: 'RECOVERED',
      reference: result.reference,
      selection: matched.selection,
      ownershipBinding,
    };
  }

  private async readReviewAttempt(
    key: string,
    userId: string,
    context: ReceiptContext,
    review: BoundReview,
    recheckRenewal: () => Promise<void>,
  ): Promise<Attempt | null> {
    const { assetId, renewalPolicyId, selection, ownershipBinding } = review;
    if (hashRequest(selection.window) !== hashRequest(context.window)) return null;
    // The reference only locates a row. Verify its exact sealed review without
    // preparing a dispatch, requesting a fresh price or consulting a provider.
    const requestHash = renewalHash(key, userId, review);
    return this.attempts.readReceiptAttempt({
      key,
      requestHash,
      ...renewalTags(key, userId, assetId, renewalPolicyId, context, ownershipBinding),
      ...(ownershipBinding !== context.receiptBinding &&
        customOffer(selection) && {
          offer: offerProtection('renewal', selection.offer, ownershipBinding, requestHash),
        }),
      recheckRenewal,
    });
  }

  protected async prepare(input: unknown, operation: Operation): Promise<PreparedSimulation> {
    const { organizationId, userId, authType } = getContext();
    if (authType !== 'USER' || !organizationId || !userId) throw RastaError.forbidden();
    const { data } = renewalCommand.safeParse(input);
    if (!data) throw RastaError.validation([], 'Invalid renewal selection');
    const { idempotencyKey, ...review } = data;
    const key = requiredIdempotencyKey(idempotencyKey);
    const scope = hashRequest({ organizationId, key });
    return this.prepareReview(scope, userId, review, operation);
  }

  private async prepareReview(
    scope: string,
    userId: string,
    review: Review,
    operation: Operation,
  ): Promise<PreparedSimulation> {
    const { assetId, renewalPolicyId, selection } = review;
    const adapters = this.insurance.renewalAdapters;
    const pinned = adapters?.[selection.sample];
    const ownership =
      'ownershipBinding' in review ? review.ownershipBinding : review.ownershipGeneration;
    const boundLookup = operation === 'lookup' && typeof ownership === 'string';
    // The signed review binds adapter IDs across requests. Within this request,
    // a replacement using the same ID cannot authorize the old adapter's reply.
    const checkAdapter = (): void => {
      if (!this.insurance.isCurrentRenewalAdapter(selection.sample, pinned)) {
        throw RastaError.notFound('Asset', assetId);
      }
    };
    const checkPolicy = async (
      reviewed: number | string,
      purpose: 'RECEIPT' | 'RECONCILE',
    ): Promise<RenewalBindings> => {
      const binding = await this.insurance.assertRenewalStatusAccess(
        assetId,
        renewalPolicyId,
        reviewed,
        selection,
        purpose,
      );
      checkAdapter();
      return binding;
    };
    // Generation-only clients cannot attest to the source before submission.
    // Pin it at the first authorized read for this attempt and all later retries.
    const receiptPurpose = boundLookup ? 'RECEIPT' : 'RECONCILE';
    const bindings = await checkPolicy(ownership, receiptPurpose);
    const { ownershipBinding } = bindings;
    const provider = simulationProvider(adapters, selection.sample);
    const requestHash = renewalHash(scope, userId, {
      ...review,
      ownershipBinding,
      ...('ownershipGeneration' in review && provider && { adapterId: provider.adapterId }),
    });
    const validateTerms = async (onRepriced?: () => RastaError): Promise<void> => {
      const { saleCapabilities, ...current } = await this.insurance.compareQuotes(
        assetId,
        renewalPolicyId,
        ownershipBinding,
      );
      checkAdapter();
      if (saleCapabilities?.[selection.sample] === COMPARISON_ONLY) {
        throw RastaError.businessRule('Insurance offer changed or unavailable');
      }
      this.assertFresh(current, selection, onRepriced);
    };
    // Only explicit bound status can outlive policy eligibility. On a retry the
    // stored request hash proves the original terms, never current ownership.
    const recheckReceipt = async (): Promise<void> => {
      await checkPolicy(ownershipBinding, receiptPurpose);
    };
    const recheck = boundLookup
      ? async (): Promise<void> => {
          await checkPolicy(ownershipBinding, 'RECONCILE');
        }
      : validateTerms;
    // Only paired adapters have identities bound to the policy review.
    // Quote-only custom terms still require the original key and full review.
    const storeOffer = provider !== undefined && customOffer(selection);
    return {
      ...(provider && { provider }),
      request: {
        key: scope,
        requestHash,
        ...('ownershipBinding' in review && {
          ...(storeOffer && {
            offer: offerProtection('renewal', selection.offer, ownershipBinding, requestHash),
          }),
          ...renewalTags(scope, userId, assetId, renewalPolicyId, bindings),
        }),
        recheckRenewal: recheck,
      },
      ...(!boundLookup && { validateWithoutReceipt: validateTerms }),
      ...(operation === 'simulate' &&
        typeof ownership === 'string' && {
          beforeClaim: () => validateTerms(repricedBeforeClaim),
        }),
      beforeDispatch: recheck,
      recheckReceipt,
    };
  }
}

// The original strict new-sale body remains valid. Partial renewal commands
// must never fall through to a new sale.
export const simulationRequestSchema = z.union([
  insuranceSimulationBodySchema.extend({ selection, receipt: z.literal('BOUND_V1').optional() }),
  insuranceSimulationBodySchema.extend({
    selection,
    operation: z.literal('NEW_SALE_STATUS'),
    receipt: z.literal('BOUND_V1'),
    includeRefusal: z.literal(true).optional(),
  }),
  z
    .strictObject({
      operation: z.literal('NEW_SALE_RECOVERY'),
      quoteDay: saleQuoteDaySchema.optional(),
      choice: saleChoiceSchema.optional(),
      includePriceChoices: z.literal(true).optional(),
      savedOnly: z.literal(true).optional(),
      pendingReview: pendingSaleReviewSchema.optional(),
      receipt: z.literal('BOUND_V1'),
    })
    .refine(
      ({ savedOnly, includePriceChoices, pendingReview, choice }) =>
        (!savedOnly || includePriceChoices === true) &&
        (!pendingReview || (includePriceChoices === true && !savedOnly && !choice)),
    ),
  renewalBody,
  renewalBody.omit({ ownershipGeneration: true }).extend({
    ownershipBinding: ownershipBindingSchema,
    receipt: z.literal('BOUND_V1'),
  }),
  z.strictObject({
    operation: z.literal('RENEWAL_RECOVERY'),
    renewalPolicyId: renewalSchema.shape.renewalPolicyId,
    receipt: z.literal('BOUND_V1'),
  }),
  renewalPriceLookup.safeExtend({
    operation: z.literal('RENEWAL_RECOVERY'),
    renewalPolicyId: renewalSchema.shape.renewalPolicyId,
    receipt: z.literal('BOUND_V1'),
  }),
  z
    .strictObject({
      operation: z.literal('RENEWAL_REVIEW_RECOVERY'),
      renewalPolicyId: renewalSchema.shape.renewalPolicyId,
      review: reviewedRenewal.extend({ selection: renewalBody.shape.selection }),
      ...renewalChoiceFields,
      receipt: z.literal('BOUND_V1'),
    })
    .refine(
      ({ review, includeChoices, savedOnly, reconcileUnresolved, choice }) =>
        reviewedLookup.safeParse({
          ...review,
          includeChoices,
          savedOnly,
          reconcileUnresolved,
          choice,
        }).success,
    ),
  z
    .strictObject({
      operation: z.literal('NEW_SALE_REVIEW_RECOVERY'),
      choice: saleChoiceSchema.optional(),
      review: z.strictObject({
        selection: selection.extend({ adapterBinding: ownershipBindingSchema }),
        attemptReference: attemptReferenceSchema.optional(),
      }),
      receipt: z.literal('BOUND_V1'),
    })
    .refine(({ choice, review }) => !choice || !review.attemptReference),
]);
export type SimulationRequest = z.infer<typeof simulationRequestSchema>;
const recoveryProofPurposes = {
  NEW_SALE_RECOVERY: 'rasta:insurance-new-sale-recovery:v1',
  NEW_SALE_REVIEW_RECOVERY: 'rasta:insurance-new-sale-review-recovery:v1',
  RENEWAL_RECOVERY: 'rasta:insurance-renewal-recovery:v1',
  RENEWAL_REVIEW_RECOVERY: 'rasta:insurance-renewal-review-recovery:v1',
} as const;
const receiptProofSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
export const simulationResponseSchema = z.union([
  ...simulationSchema.options,
  simulationSchema.options[0].extend({ receiptProof: receiptProofSchema }),
  z.strictObject({
    status: z.literal('PRE_DISPATCH_REFUSED'),
    refusalProof: receiptProofSchema,
  }),
  z.strictObject({
    status: z.literal('PENDING_REVIEW'),
    renewalWindowClosed: z.literal(true).optional(),
    selection: pendingSaleSelection,
    ownershipBinding: ownershipBindingSchema,
    reviewProof: receiptProofSchema,
  }),
  z
    .strictObject({
      status: z.literal('CHOICES'),
      choices: z.union([
        z.array(saleChoiceSchema).min(1).max(maxReceiptChoices),
        z.array(renewalChoiceSchema).min(1).max(maxReceiptChoices),
      ]),
      unresolved: z.boolean(),
      choicesProof: receiptProofSchema,
    })
    .refine(
      ({ choices, unresolved }) =>
        new Set(choices).size === choices.length &&
        (!unresolved || choices.length < maxReceiptChoices),
    ),
  z.strictObject({
    status: z.literal('CHOICES'),
    choices: z.union([
      saleChoicesSchema,
      z.array(renewalChoiceSchema).min(2).max(maxReceiptChoices),
    ]),
    choicesProof: receiptProofSchema,
  }),
  simulationSchema.options[0].extend({
    status: z.literal('RECOVERED'),
    selection: renewalBody.shape.selection,
    ownershipBinding: ownershipBindingSchema,
    saleAdapterProof: receiptProofSchema
      .optional()
      .describe('Request-specific proof of the reviewed sale adapter, covered by receiptProof.'),
    receiptProof: receiptProofSchema,
  }),
]);
export type SimulationResponse = z.infer<typeof simulationResponseSchema>;

// Both operations take only an opaque binding. The adapter validates all
// replies, including those from a provider supplied by the service factory.
export type RenewalIssuanceProvider = NewSaleProvider;

export class InsuranceSimulations {
  private readonly logger = new Logger(InsuranceSimulations.name);
  private readonly renewals?: RenewalIssuanceAdapter;

  constructor(
    private readonly insurance: InsuranceService,
    repository?: AssetRepository,
    // The offline default needs shared evidence to recover across instances.
    renewalAcknowledgements = insurance.simulationFixture?.acknowledgements,
    renewalScenario = insurance.simulationFixture?.scenario,
  ) {
    if (repository) {
      this.renewals = new RenewalIssuanceAdapter(
        insurance,
        insurance.renewalProvider ??
          new FixtureNewSaleProvider(renewalAcknowledgements, renewalScenario),
        IN_FLIGHT_WAIT_MS,
        new NewSaleAttemptStore(repository),
      );
    }
  }

  async run(
    assetId: string,
    idempotencyKey: string,
    body: SimulationRequest,
    token?: string,
  ): Promise<SimulationResponse> {
    const bound = 'receipt' in body && body.receipt === 'BOUND_V1';
    if (bound && !token) throw RastaError.unauthenticated('Missing bearer token');
    if ('operation' in body && body.operation === 'NEW_SALE_REVIEW_RECOVERY' && !body.review)
      throw RastaError.validation([], 'Missing new-sale review');
    const result =
      'renewalPolicyId' in body
        ? await this.runRenewal(assetId, idempotencyKey, body)
        : !('selection' in body)
          ? await this.insurance.recoverNewSale(
              assetId,
              body.operation === 'NEW_SALE_REVIEW_RECOVERY' ? body.review : undefined,
              body.choice,
              body.operation === 'NEW_SALE_RECOVERY' ? body.includePriceChoices : undefined,
              body.operation === 'NEW_SALE_RECOVERY' ? body.savedOnly : undefined,
              body.operation === 'NEW_SALE_RECOVERY' ? body.pendingReview : undefined,
              body.operation === 'NEW_SALE_RECOVERY' ? body.quoteDay : undefined,
            )
          : await this.insurance.simulateNewSale(
              assetId,
              idempotencyKey,
              body.selection,
              'operation' in body ? body.operation : undefined,
            );
    const pending = 'pendingReview' in body ? body.pendingReview : undefined;
    // Keep the original proof tuple for unfiltered recovery and renewals.
    const dayScope = 'quoteDay' in body && body.quoteDay ? [body.quoteDay] : [];
    if (result.status === 'PENDING_REVIEW') {
      if (!token || pending?.action !== 'INSPECT') throw RastaError.forbidden();
      const renewal = 'renewalPolicyId' in body;
      const closed = 'renewalWindowClosed' in result && result.renewalWindowClosed;
      const { adapterBinding, ...terms }: NewSaleSelection = result.selection;
      if (
        renewal
          ? adapterBinding !== undefined || terms.coverageOverlap !== undefined
          : !adapterBinding || closed
      )
        throw RastaError.forbidden();
      const { sample, window, offer } = terms;
      const reviewProof = createHmac('sha256', token)
        .update(
          JSON.stringify([
            renewal
              ? 'rasta:insurance-renewal-pending-review:v1'
              : 'rasta:insurance-new-sale-pending-review:v1',
            getOrganizationId(),
            getContext().userId,
            assetId,
            ...(renewal ? [body.renewalPolicyId] : []),
            idempotencyKey,
            ...dayScope,
            pending.choice,
            result.ownershipBinding,
            sample,
            window.coverage,
            window.validFrom,
            window.validTo,
            offer.currency,
            offer.premiumMinor,
            offer.deductibleMinor,
            ...(!renewal ? [terms.coverageOverlap === true] : []),
            ...(closed ? [true] : []),
          ]),
        )
        .digest('base64url');
      return { ...result, selection: terms, reviewProof };
    }
    if (result.status === 'CHOICES') {
      if (
        !token ||
        pending ||
        'selection' in body ||
        (body.operation === 'RENEWAL_RECOVERY' && !('includePriceChoices' in body)) ||
        (body.operation === 'RENEWAL_REVIEW_RECOVERY' && !body.includeChoices) ||
        'unresolved' in result !== ('savedOnly' in body && body.savedOnly === true) ||
        body.choice ||
        ('review' in body && body.review.attemptReference)
      )
        throw RastaError.forbidden();
      const terms = 'review' in body ? body.review.selection : undefined;
      const renewal = 'renewalPolicyId' in body;
      const sale =
        body.operation === 'NEW_SALE_REVIEW_RECOVERY' ? body.review.selection : undefined;
      const choicesProof = createHmac('sha256', token)
        .update(
          JSON.stringify([
            renewal ? 'rasta:insurance-renewal-choices:v1' : 'rasta:insurance-new-sale-choices:v1',
            body.operation,
            getOrganizationId(),
            getContext().userId,
            assetId,
            ...(renewal ? [body.renewalPolicyId] : []),
            ...(body.operation === 'RENEWAL_REVIEW_RECOVERY' ? [body.review.ownershipBinding] : []),
            idempotencyKey,
            ...dayScope,
            ...(terms
              ? [
                  terms.sample,
                  terms.window.coverage,
                  terms.window.validFrom,
                  terms.window.validTo,
                  terms.offer.currency,
                  terms.offer.premiumMinor,
                  terms.offer.deductibleMinor,
                  ...(sale ? [sale.adapterBinding, sale.coverageOverlap === true] : []),
                ]
              : []),
            ...('unresolved' in result ? [result.unresolved] : []),
            result.choices,
          ]),
        )
        .digest('base64url');
      return { ...result, choicesProof };
    }
    if (result.status === 'RECOVERED') {
      if (
        !token ||
        pending?.action === 'INSPECT' ||
        'selection' in body ||
        ('savedOnly' in body && body.savedOnly && !body.choice)
      )
        throw RastaError.forbidden();
      const { adapterBinding, coverageOverlap, ...reviewed } = result.selection;
      const { sample, window, offer } = reviewed;
      const renewal = 'renewalPolicyId' in body;
      const reviewedSale = body.operation === 'NEW_SALE_REVIEW_RECOVERY';
      const boundSale = reviewedSale || (!renewal && pending !== undefined);
      if (boundSale && !adapterBinding) throw RastaError.forbidden();
      if (renewal && (adapterBinding !== undefined || coverageOverlap !== undefined))
        throw RastaError.forbidden();
      // Only a request-specific proof of the matched sale adapter crosses HTTP.
      // Separate explicit reviews from automatic recovery even for identical terms.
      const saleAdapterProof =
        adapterBinding === undefined
          ? undefined
          : createHmac('sha256', token)
              .update(
                JSON.stringify([
                  'rasta:insurance-new-sale-adapter:v1',
                  idempotencyKey,
                  result.reference,
                  adapterBinding,
                ]),
              )
              .digest('base64url');
      const receiptProof = createHmac('sha256', token)
        .update(
          JSON.stringify([
            recoveryProofPurposes[body.operation],
            getOrganizationId(),
            getContext().userId,
            assetId,
            ...(renewal ? [body.renewalPolicyId] : []),
            idempotencyKey,
            ...dayScope,
            result.reference,
            result.ownershipBinding,
            sample,
            window.coverage,
            window.validFrom,
            window.validTo,
            offer.currency,
            offer.premiumMinor,
            offer.deductibleMinor,
            ...(saleAdapterProof ? [saleAdapterProof] : []),
            ...(boundSale ? [coverageOverlap === true] : []),
            ...('review' in body && body.review.attemptReference
              ? [body.review.attemptReference]
              : []),
            ...('choice' in body && body.choice ? [body.choice] : []),
            ...(pending ? [pending.action, pending.choice] : []),
          ]),
        )
        .digest('base64url');
      return {
        ...result,
        selection: reviewed,
        ...(saleAdapterProof && { saleAdapterProof }),
        receiptProof,
      };
    }
    if (result.status === 'UNVERIFIED') return result;
    if (!bound || !token || !('selection' in body))
      return result.status === 'SIMULATED' ? result : { status: 'UNVERIFIED' };
    if (
      result.status === 'PRE_DISPATCH_REFUSED' &&
      (!('operation' in body) ||
        body.operation !== 'NEW_SALE_STATUS' ||
        !body.includeRefusal ||
        !body.selection.adapterBinding)
    )
      return { status: 'UNVERIFIED' };

    // Domain-separate a durable refusal from a receipt. Both proofs bind
    // the exact original selection, even after the UTC quote window expires.
    const { sample, window, offer } = body.selection;
    const proof = createHmac('sha256', token)
      .update(
        JSON.stringify([
          result.status === 'SIMULATED'
            ? 'rasta:insurance-simulation:v1'
            : 'rasta:insurance-new-sale-refusal:v1',
          getOrganizationId(),
          assetId,
          idempotencyKey,
          ...(result.status === 'SIMULATED' ? [result.reference] : []),
          sample,
          window.coverage,
          window.validFrom,
          window.validTo,
          offer.currency,
          offer.premiumMinor,
          offer.deductibleMinor,
          ...('coverageOverlap' in body.selection && body.selection.coverageOverlap
            ? [body.selection.coverageOverlap]
            : []),
          ...('adapterBinding' in body.selection && body.selection.adapterBinding
            ? [body.selection.adapterBinding]
            : []),
          ...('ownershipBinding' in body ? [body.renewalPolicyId, body.ownershipBinding] : []),
        ]),
      )
      .digest('base64url');
    return result.status === 'SIMULATED'
      ? { ...result, receiptProof: proof }
      : { ...result, refusalProof: proof };
  }

  private async runRenewal(
    assetId: string,
    idempotencyKey: string,
    body: Extract<SimulationRequest, { renewalPolicyId: string }>,
  ): Promise<Simulation | RenewalRecovery> {
    const { operation, renewalPolicyId } = body;
    const { userId, organizationId, requestId, correlationId } = getContext();
    let result: Simulation | RenewalRecovery | undefined;
    try {
      if (!this.renewals) throw RastaError.upstreamUnavailable('asset');
      if (operation === 'RENEWAL_RECOVERY') {
        result = await this.renewals.recover(
          assetId,
          renewalPolicyId,
          'includePriceChoices' in body
            ? {
                includePriceChoices: true,
                savedOnly: body.savedOnly,
                choice: body.choice,
                pendingReview: body.pendingReview,
              }
            : undefined,
        );
        return result;
      }
      if (operation === 'RENEWAL_REVIEW_RECOVERY') {
        if (!body.review) throw RastaError.validation([], 'Missing renewal review');
        result = await this.renewals.recover(assetId, renewalPolicyId, {
          ...body.review,
          includeChoices: body.includeChoices,
          savedOnly: body.savedOnly,
          reconcileUnresolved: body.reconcileUnresolved,
          choice: body.choice,
        });
        return result;
      }
      const command = {
        assetId,
        idempotencyKey,
        selection: body.selection,
        renewalPolicyId,
        ...('ownershipBinding' in body
          ? { ownershipBinding: body.ownershipBinding }
          : { ownershipGeneration: body.ownershipGeneration }),
      };
      result =
        operation === 'RENEWAL_STATUS'
          ? await this.renewals.status(command)
          : await this.renewals.issue(command);
      return result;
    } finally {
      this.logger.log({
        action: 'insurance.renewal.simulation',
        operation,
        userId,
        organizationId,
        assetId,
        requestId,
        correlationId,
        status: result?.status ?? 'FAILED',
      });
    }
  }
}
