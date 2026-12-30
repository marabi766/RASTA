import { isDeepStrictEqual } from 'node:util';
import type { FactoryProvider } from '@nestjs/common';
import { loadProvinceProfile } from '@rasta/config';
import { insuranceIssuanceEvidenceSchema, insuranceIssuedEvidenceSchema } from '@rasta/contracts';
import { RastaError, tryGetContext } from '@rasta/nest-common';
import { z } from 'zod';
import { moduleSelected } from '../config/province-profile';
import { invalidCursor } from '../shared/cursor';
import { createRewardRuleSchema } from './dto';
import {
  orderedPostingEvidence,
  type PostingEvidence,
  type PostingRange,
} from './fixture-posting-evidence';
import {
  evaluateIssuancePoints,
  previewIssuancePoints,
  previewIssuanceRule,
} from './issuance-preview';
import {
  canReadIssuanceHistory,
  type ConfirmedRevocation,
  issuanceHistoryDefaultLimit,
  issuanceHistoryRequest,
  type IssuanceReconciliationPage as ReconciliationResult,
  issuanceReversalScope,
  IssuanceReversalSimulation,
  parseIssuanceEvidence,
  type ResolveRevocation,
} from './issuance-reversal-simulation';
import { canAccessPurchaseReservation } from './purchase-reservation.repository';
import { periodKeyFor } from './rule-engine';

type Dependencies = Parameters<typeof previewIssuancePoints>[1];
type Owner = Pick<Dependencies, 'profile' | 'readIssuance'>;
type Issued = Extract<ReturnType<typeof parseIssuanceEvidence>, { status: 'ISSUED' }>;
type IssuanceIdentity = Pick<
  Issued,
  'organizationId' | 'issuanceId' | 'beneficiaryUserId' | 'kind' | 'issuedAt'
>;
type ResolveFixture = (record: Readonly<Issued>) => Pick<Dependencies, 'rule' | 'usage'> | null;
type Preview = Awaited<ReturnType<typeof previewIssuancePoints>>;
type DeliveryResult = ReturnType<typeof IssuanceReversalSimulation.deliverRevocation>;
type SimulationResult =
  | { status: 'REFUSED'; reason: Extract<Preview, { eligible: false }>['reason'] }
  | { status: 'SIMULATED' | 'REPLAY'; addedPoints: number; frozenPoints: number };
type IssuanceDeliveryResult = SimulationResult | { status: 'REFUSED'; reason: 'RULE_UNAVAILABLE' };

// Copy the terms used after the owner lookup. Preserve all remaining fields
// for the preview's strict schemas, including any disallowed extra fields.
const fixtureSchema = z.strictObject({
  rule: z.looseObject({
    kind: z.string(),
    validFrom: z.string(),
    points: z.number(),
    periodCap: z.number(),
    periodType: z.string(),
  }),
  usage: z.looseObject({ usedPoints: z.number() }),
});

// Keep the cap inputs independent of the reversal evidence. Remaining capacity
// and both cursor indexes are derived in posting order, never deserialized.
const fields = createRewardRuleSchema.shape;
export const frozenIssuanceGrantSchema = issuanceReversalScope.extend({
  ruleId: issuanceReversalScope.shape.issuanceId,
  kind: insuranceIssuedEvidenceSchema.shape.kind,
  issuedAt: insuranceIssuedEvidenceSchema.shape.issuedAt,
  periodKey: z.string(),
  opening: z.number().int().nonnegative(),
  points: fields.points,
  periodType: fields.periodType.unwrap(),
  periodCap: fields.periodCap.unwrap(),
  validFrom: fields.validFrom.unwrap(),
  validTo: fields.validTo.unwrap().nullable(),
});
type FrozenGrant = z.infer<typeof frozenIssuanceGrantSchema>;
type ReversalEvidence = NonNullable<ReturnType<IssuanceReversalSimulation['checkpoint']>>;
const tenantScope = issuanceReversalScope.pick({ organizationId: true });
const storeCheckpoint = tenantScope.extend({
  awards: z.array(z.strictObject({ grant: frozenIssuanceGrantSchema, evidence: z.unknown() })),
  retained: z.array(insuranceIssuanceEvidenceSchema),
  excluded: z.array(insuranceIssuedEvidenceSchema).nonempty().optional(),
});
interface StoreCheckpoint {
  organizationId: string;
  awards: { grant: FrozenGrant; evidence: ReversalEvidence }[];
  retained: ConfirmedRevocation[];
  excluded?: Issued[];
}

interface Period {
  readonly opening: number;
  readonly remaining: number;
}

interface Capacity {
  readonly ruleKey: string;
  readonly signature: string;
  readonly bucket: string;
  readonly period: Period;
}

interface RetainedRevocation {
  readonly record: ConfirmedRevocation;
  readonly beneficiaryPosition: number;
}

interface Award {
  readonly grant: FrozenGrant;
  readonly bucket: string;
  readonly beneficiaryUserId: string;
  readonly beneficiaryPosition: number;
  readonly tenantPosition: number;
  readonly frozenPoints: number;
  readonly kind: Extract<Preview, { eligible: true }>['kind'];
  readonly issuedAtMs: number;
  readonly reversal: IssuanceReversalSimulation;
}

const historyScope = issuanceReversalScope.omit({ issuanceId: true });
const issuanceDelivery = issuanceReversalScope.omit({ beneficiaryUserId: true });
export const issuanceStatementRequest = issuanceReversalScope.pick({ issuanceId: true });
export {
  issuanceHistoryDefaultLimit,
  issuanceHistoryMaxLimit,
  issuanceHistoryRequest,
} from './issuance-reversal-simulation';
export type IssuancePageRequest = z.input<typeof issuanceHistoryRequest>;
// Reconciliation and persisted recovery cursors always advance in posting order.
export const personalIssuanceHistoryRequest = issuanceHistoryRequest
  .extend({
    cappedOnly: z.boolean().optional(),
    compensatedOnly: z.boolean().optional(),
    retainedOnly: z.boolean().optional(),
    sortDir: z.enum(['asc', 'desc']).optional(),
  })
  .refine(({ compensatedOnly, retainedOnly }) => !(compensatedOnly && retainedOnly), {
    path: ['retainedOnly'],
    message: 'compensatedOnly and retainedOnly cannot both be true',
  });
export type PersonalIssuanceHistoryRequest = z.input<typeof personalIssuanceHistoryRequest>;

function beneficiaryKey({
  organizationId,
  beneficiaryUserId,
}: z.infer<typeof historyScope>): string {
  return JSON.stringify([organizationId, beneficiaryUserId]);
}

export interface IssuanceHistoryEntry {
  readonly issuanceId: string;
  readonly originalPoints: number;
  /** Signed offset, matching the reversal simulation. */
  readonly compensationPoints: number;
  readonly remainingPoints: number;
}

interface IssuanceSummary {
  readonly originalPoints: bigint;
  /** Signed sum of the confirmed fixture offsets. */
  readonly compensationPoints: bigint;
  readonly remainingPoints: bigint;
}

export const issuanceEligibilityRefusal = z.enum([
  'SOURCE_UNCONFIRMED',
  'UPSTREAM_UNAVAILABLE',
  'NO_ELIGIBLE_RULE',
  'ALREADY_EVALUATED',
]);
export type PersonalIssuanceEligibility =
  | { eligible: true; points: string }
  | { eligible: false; reason: z.infer<typeof issuanceEligibilityRefusal> };
export type PersonalIssuanceStatement = Record<keyof IssuanceSummary, string>;
export type PersonalIssuanceBreakdown = PersonalIssuanceStatement & {
  /** Points specified by the grant before applying the period cap. */
  grantPoints: string;
  /** Nonnegative amount withheld at posting, independent of later compensation. */
  capReductionPoints: string;
};

/** A confirmed revocation preceded any award. No grant or compensation exists. */
export const preAwardRevocation = Object.freeze({
  status: 'REVOKED_BEFORE_AWARD',
  addedPoints: '0',
} as const);
export type PersonalIssuanceRevocation = typeof preAwardRevocation;

export const issuanceAwardStatus = Object.freeze({
  posted: 'POSTED',
  compensated: 'COMPENSATED',
} as const);
type IssuanceAwardStatus = (typeof issuanceAwardStatus)[keyof typeof issuanceAwardStatus];
type CompensatedIssuance = PersonalIssuanceBreakdown & {
  readonly status: typeof issuanceAwardStatus.compensated;
};
export type PersonalIssuanceCompensationReceipt = CompensatedIssuance & {
  readonly receiptRef: string;
};
export interface PersonalIssuanceCompensationReceiptItem {
  readonly issuanceId: string;
  readonly receipt: PersonalIssuanceCompensationReceipt | null;
}
type RevokedIssuanceOutcome = CompensatedIssuance | PersonalIssuanceRevocation;
export type PersonalIssuanceOutcome =
  | (PersonalIssuanceBreakdown & { readonly status: typeof issuanceAwardStatus.posted })
  | RevokedIssuanceOutcome;

interface IssuanceOutcomeItem<Outcome extends PersonalIssuanceOutcome> {
  readonly issuanceId: string;
  readonly outcome: Outcome;
}

export interface PersonalIssuanceOutcomePage<
  Outcome extends PersonalIssuanceOutcome = PersonalIssuanceOutcome,
> {
  readonly items: readonly IssuanceOutcomeItem<Outcome>[];
  readonly nextCursor?: string;
}

export type PersonalRevokedIssuancePage = PersonalIssuanceOutcomePage<RevokedIssuanceOutcome>;

export interface PersonalIssuanceRevocationPage {
  readonly revocations: readonly (PersonalIssuanceRevocation & { readonly issuanceId: string })[];
  readonly nextCursor?: string;
}

export interface IssuanceHistoryPage {
  readonly history: readonly IssuanceHistoryEntry[];
  readonly summary: IssuanceSummary;
  readonly nextCursor?: string;
}

/** A cap reduces the posted award. A later offset never changes that reduction. */
function frozenAwardPoints(
  award: Award,
  scope: z.infer<typeof issuanceReversalScope>,
): { capReductionPoints: number; offset: number } | null {
  const { grant, frozenPoints } = award;
  if (
    grant?.organizationId !== scope.organizationId ||
    grant.beneficiaryUserId !== scope.beneficiaryUserId ||
    grant.issuanceId !== scope.issuanceId ||
    !fields.points.safeParse(grant.points).success ||
    !Number.isSafeInteger(frozenPoints) ||
    frozenPoints <= 0 ||
    frozenPoints > grant.points
  )
    return null;
  const offset = award.reversal.compensationPoints(scope, frozenPoints);
  if (offset !== 0 && offset !== -frozenPoints) return null;
  return { capReductionPoints: grant.points - frozenPoints, offset };
}

const conflict = Object.freeze({ status: 'REFUSED', reason: 'SOURCE_UNCONFIRMED' } as const);
const exhausted = Object.freeze({ status: 'REFUSED', reason: 'NO_ELIGIBLE_RULE' } as const);
const unavailable = Object.freeze({ status: 'REFUSED', reason: 'RULE_UNAVAILABLE' } as const);

// Callers look up both records by tenant and immutable issuance ID.
function sameIssuance(prior: IssuanceIdentity, source: IssuanceIdentity): boolean {
  return (
    prior.beneficiaryUserId === source.beneficiaryUserId &&
    prior.kind === source.kind &&
    Date.parse(prior.issuedAt) === Date.parse(source.issuedAt)
  );
}

function replayAward(prior: Award, source: IssuanceIdentity): SimulationResult {
  const { organizationId, issuanceId, beneficiaryUserId, kind, issuedAt } = source;
  if (
    prior.beneficiaryUserId !== beneficiaryUserId ||
    prior.kind !== kind ||
    prior.issuedAtMs !== Date.parse(issuedAt)
  )
    return conflict;

  // An ISSUED lookup may have started before a confirmed revocation.
  const balance = prior.reversal.balance({ organizationId, issuanceId, beneficiaryUserId });
  if (!balance || balance.offsets.length) return conflict;
  return { status: 'REPLAY', addedPoints: 0, frozenPoints: prior.frozenPoints };
}

/** One in-memory fixture run. Keep the owner double with the seeded reversals
 * so a replacement handler cannot switch their evidence source (ADR-061). */
export class IssuancePostingFixtureStore {
  private readonly awardsByOrganization = new Map<string, Map<string, Award>>();
  private readonly issuanceIdsByOrganization = new Map<string, string[]>();
  private readonly issuanceIdsByBeneficiary = new Map<string, string[]>();
  private readonly revokedBeforeAward = new Map<string, Map<string, RetainedRevocation>>();
  private readonly excludedByOrganization = new Map<string, Map<string, Issued>>();
  private readonly revokedIdsByBeneficiary = new Map<string, string[]>();
  private readonly ruleTerms = new Map<string, string>();
  private readonly periods = new Map<string, Period>();

  constructor(
    readonly owner: Owner,
    private readonly resolveFixture?: ResolveFixture,
  ) {}

  matchesProvince(provinceId: string): boolean {
    const { profile } = this.owner;
    const selected =
      typeof profile === 'string'
        ? loadProvinceProfile({ RASTA_PROVINCE_PROFILE: profile })
        : profile;
    return selected?.provinceId === provinceId;
  }

  private canAccess(organizationId: string): boolean {
    return (
      canAccessPurchaseReservation(organizationId) &&
      moduleSelected(this.owner.profile, 'insurance') &&
      moduleSelected(this.owner.profile, 'rewards')
    );
  }

  postingEvidence(input: unknown, range: PostingRange): PostingEvidence | null {
    const scope = tenantScope.safeParse(input).data;
    if (!scope || !this.canAccess(scope.organizationId)) return null;
    const { organizationId } = scope;
    const ids = this.issuanceIdsByOrganization.get(organizationId) ?? [];
    const awards = this.awardsByOrganization.get(organizationId);
    return orderedPostingEvidence(ids, range, (issuanceId, consumed) => {
      const award = awards?.get(issuanceId);
      if (!award) return null;
      const evidence = award.reversal.checkpoint({
        organizationId,
        issuanceId,
        beneficiaryUserId: award.beneficiaryUserId,
      });
      return evidence ? [award.grant, evidence.original, consumed ? evidence.offsets : null] : null;
    });
  }

  /** Detached SYSTEM-only fixture for trusted local storage. Never an event payload. */
  checkpoint(input: unknown): StoreCheckpoint | null {
    const scope = tenantScope.safeParse(input).data;
    if (!scope || !this.canAccess(scope.organizationId)) return null;
    const { organizationId } = scope;
    const awards: StoreCheckpoint['awards'] = [];
    for (const [issuanceId, award] of this.awardsByOrganization.get(organizationId) ?? []) {
      const evidence = award.reversal.checkpoint({
        organizationId,
        issuanceId,
        beneficiaryUserId: award.beneficiaryUserId,
      });
      if (!evidence) return null;
      awards.push({ grant: { ...award.grant }, evidence });
    }
    const retained = Array.from(
      this.revokedBeforeAward.get(organizationId)?.values() ?? [],
      ({ record }) => ({ ...record }),
    );
    const excluded = Array.from(
      this.excludedByOrganization.get(organizationId)?.values() ?? [],
      (record) => ({ ...record }),
    );
    return { organizationId, awards, retained, ...(excluded.length && { excluded }) };
  }

  /** Construct privately so a bad row cannot publish a partially restored store.
   * Replays still go through the injected owner, even for compensated grants. */
  static restore(
    owner: Owner,
    input: unknown,
    snapshot: unknown,
    asOf: Date,
    resolveFixture?: ResolveFixture,
  ): IssuancePostingFixtureStore | null {
    const scope = tenantScope.safeParse(input).data;
    const store = new IssuancePostingFixtureStore(owner, resolveFixture);
    const cutoff = asOf instanceof Date ? asOf.getTime() : NaN;
    if (!scope || !store.canAccess(scope.organizationId) || !Number.isFinite(cutoff)) return null;
    const saved = storeCheckpoint.safeParse(snapshot).data;
    if (!saved || saved.organizationId !== scope.organizationId) return null;
    if (saved.excluded) {
      const excluded = new Map<string, Issued>();
      for (const record of saved.excluded) {
        if (
          record.organizationId !== scope.organizationId ||
          !parseIssuanceEvidence(record, record, cutoff) ||
          excluded.has(record.issuanceId)
        )
          return null;
        excluded.set(record.issuanceId, record);
      }
      store.excludedByOrganization.set(scope.organizationId, excluded);
    }
    for (const record of saved.retained) {
      if (
        record.organizationId !== scope.organizationId ||
        record.status !== 'REVOKED' ||
        !parseIssuanceEvidence(record, record, cutoff) ||
        store.retain(record) !== 'RETAINED'
      )
        return null;
    }
    for (const { grant, evidence } of saved.awards) {
      const { organizationId, issuanceId, beneficiaryUserId, issuedAt, validFrom, validTo } = grant;
      const at = new Date(issuedAt);
      if (
        organizationId !== scope.organizationId ||
        grant.periodKey !== periodKeyFor(grant.periodType, at) ||
        !(
          Date.parse(validFrom) <= at.getTime() &&
          (validTo === null || at.getTime() < Date.parse(validTo))
        )
      )
        return null;
      const key = { organizationId, issuanceId, beneficiaryUserId };
      const reversal = IssuanceReversalSimulation.restore(owner, key, evidence, asOf);
      const original = reversal?.checkpoint(key)?.original;
      if (
        !reversal ||
        !original ||
        original.ruleId !== grant.ruleId ||
        original.kind !== grant.kind ||
        original.issuedAt !== issuedAt ||
        store.#apply(grant, { reversal, frozenPoints: original.frozenPoints }).status !==
          'SIMULATED'
      )
        return null;
    }
    return store;
  }

  private retain(record: ConfirmedRevocation): 'RETAINED' | 'REPLAY' | null {
    const { organizationId, issuanceId } = record;
    const excluded = this.excludedByOrganization.get(organizationId)?.get(issuanceId);
    if (excluded && !sameIssuance(excluded, record)) return null;
    const retained =
      this.revokedBeforeAward.get(organizationId) ?? new Map<string, RetainedRevocation>();
    const prior = retained.get(issuanceId)?.record;
    if (prior)
      return sameIssuance(prior, record) &&
        Date.parse(prior.revokedAt) === Date.parse(record.revokedAt)
        ? 'REPLAY'
        : null;
    // Restore rebuilds this index in checkpoint order. Replays never move a cursor.
    const key = beneficiaryKey(record);
    const ids = this.revokedIdsByBeneficiary.get(key) ?? [];
    retained.set(issuanceId, { record, beneficiaryPosition: ids.length });
    this.revokedBeforeAward.set(organizationId, retained);
    ids.push(issuanceId);
    this.revokedIdsByBeneficiary.set(key, ids);
    return 'RETAINED';
  }

  /** No await between checking for a concurrent posting and retaining the
   * revocation or offsetting its frozen award. Neither path touches capacity. */
  readonly #resolveRevocation: ResolveRevocation = (record) => {
    const award = this.awardsByOrganization.get(record.organizationId)?.get(record.issuanceId);
    return award ? award.reversal : this.retain(record);
  };

  deliverRevocation(input: unknown, asOf: Date): DeliveryResult {
    return IssuanceReversalSimulation.deliverRevocation(
      this.owner,
      input,
      asOf,
      this.#resolveRevocation,
    );
  }

  /** All deliveries for one award share its offset, independent of period usage. */
  reversal(input: unknown): IssuanceReversalSimulation | null {
    const scope = issuanceReversalScope.safeParse(input).data;
    if (!scope || !canAccessPurchaseReservation(scope.organizationId)) return null;
    const reversal = this.awardsByOrganization
      .get(scope.organizationId)
      ?.get(scope.issuanceId)?.reversal;
    return reversal?.balance(scope) ? reversal : null;
  }

  /** One owner read per award. ACTIVE confirms the frozen award still stands.
   * After an outage, apply retryPage to the same scope before advancing. */
  async reconcile(input: unknown, asOf: Date): Promise<ReconciliationResult | null> {
    return this.#reconcilePage('BENEFICIARY', input, asOf);
  }

  /** Explicit SYSTEM sweep. Missing beneficiary data on reconcile() must never
   * widen its scope. Only stored awards identify the owners for this page. */
  async reconcileTenant(input: unknown, asOf: Date): Promise<ReconciliationResult | null> {
    return this.#reconcilePage('TENANT', input, asOf);
  }

  #reconcilePage(
    selection: 'TENANT' | 'BENEFICIARY',
    input: unknown,
    asOf: Date,
  ): Promise<ReconciliationResult | null> {
    return IssuanceReversalSimulation.reconcilePostedPage(
      this.owner,
      selection,
      input,
      asOf,
      (scope) => {
        const awards = this.awardsByOrganization.get(scope.organizationId);
        const ids =
          'beneficiaryUserId' in scope
            ? this.issuanceIdsByBeneficiary.get(beneficiaryKey(scope))
            : this.issuanceIdsByOrganization.get(scope.organizationId);
        return { ids: ids ?? [], get: (id) => awards?.get(id) };
      },
    );
  }

  /** One beneficiary-bound read. Delivery and reconciliation can retain decisions
   * or apply offsets, so neither is safe to call from an advisory preview. */
  async myEligibility(
    issuanceId: string,
    provinceId: string,
  ): Promise<PersonalIssuanceEligibility> {
    const scope = this.personalScope(issuanceId);
    if (!this.resolveFixture || !this.matchesProvince(provinceId)) throw RastaError.forbidden();
    const { organizationId } = scope;
    const cutoff = new Date().getTime();
    const unconfirmed = { eligible: false, reason: 'SOURCE_UNCONFIRMED' } as const;
    const unavailableSource = { eligible: false, reason: 'UPSTREAM_UNAVAILABLE' } as const;
    const noRule = { eligible: false, reason: 'NO_ELIGIBLE_RULE' } as const;
    let record: ReturnType<typeof parseIssuanceEvidence>;
    try {
      const evidence = await this.owner.readIssuance(organizationId, issuanceId);
      record = parseIssuanceEvidence(evidence, scope, cutoff);
    } catch {
      return unavailableSource;
    }

    // Read decisions and capacity together after the await. A concurrent award
    // or a retained revocation takes precedence over stale ISSUED evidence.
    if (
      !isDeepStrictEqual(scope, this.personalScope(issuanceId)) ||
      !this.matchesProvince(provinceId)
    )
      throw RastaError.forbidden();
    if (record?.status !== 'ISSUED' || this.revokedBeforeAward.get(organizationId)?.has(issuanceId))
      return unconfirmed;
    const prior =
      this.awardsByOrganization.get(organizationId)?.get(issuanceId)?.grant ??
      this.excludedByOrganization.get(organizationId)?.get(issuanceId);
    if (prior)
      return sameIssuance(prior, record)
        ? { eligible: false, reason: 'ALREADY_EVALUATED' }
        : unconfirmed;

    let terms: z.infer<typeof fixtureSchema> | undefined;
    try {
      terms = fixtureSchema.safeParse(this.resolveFixture(Object.freeze(record))).data;
    } catch {
      return unavailableSource;
    }
    if (!terms) return noRule;
    const preview = previewIssuanceRule(record, terms);
    if (!preview.eligible) return preview;
    const grant = this.#grant(preview, terms);
    const capacity = grant && this.#capacity(grant);
    if (!capacity) return unconfirmed;
    const points = Math.min(preview.points, capacity.period.remaining);
    return points > 0 ? { eligible: true, points: String(points) } : noRule;
  }

  myStatement(issuanceId: string): PersonalIssuanceStatement | null {
    const points = this.myBreakdown(issuanceId);
    if (!points) return null;
    const { originalPoints, compensationPoints, remainingPoints } = points;
    return { originalPoints, compensationPoints, remainingPoints };
  }

  private personalBeneficiary(): z.infer<typeof historyScope> {
    const caller = tryGetContext();
    if (caller?.authType !== 'USER') throw RastaError.forbidden();
    const scope = historyScope.safeParse({
      organizationId: caller.organizationId,
      beneficiaryUserId: caller.userId,
    }).data;
    if (!scope || !canReadIssuanceHistory(this.owner, scope)) throw RastaError.forbidden();
    return scope;
  }

  private personalScope(issuanceId: string): z.infer<typeof issuanceReversalScope> {
    const scope = this.personalBeneficiary();
    const key = issuanceStatementRequest.safeParse({ issuanceId }).data;
    if (!key) throw RastaError.forbidden();
    return { ...scope, ...key };
  }

  private retainedFor(
    scope: z.infer<typeof historyScope>,
    issuanceId: string,
  ): RetainedRevocation | undefined {
    const retained = this.revokedBeforeAward.get(scope.organizationId)?.get(issuanceId);
    const record = retained?.record;
    if (
      record?.organizationId !== scope.organizationId ||
      record.issuanceId !== issuanceId ||
      record.beneficiaryUserId !== scope.beneficiaryUserId
    )
      return undefined;
    return retained;
  }

  /** Expose only the points outcome. The authenticated owner record stays private. */
  myRevocation(issuanceId: string): PersonalIssuanceRevocation | null {
    const scope = this.personalScope(issuanceId);
    return this.retainedFor(scope, scope.issuanceId) ? preAwardRevocation : null;
  }

  /** First retention order within the authenticated beneficiary, separate from posted grants. */
  myRevocations(request: unknown): PersonalIssuanceRevocationPage {
    const scope = this.personalBeneficiary();
    const page = issuanceHistoryRequest.safeParse(request).data;
    if (!page) throw RastaError.forbidden();
    const ids = this.revokedIdsByBeneficiary.get(beneficiaryKey(scope)) ?? [];
    const { cursor, limit = issuanceHistoryDefaultLimit } = page;
    let start = 0;
    if (cursor !== undefined) {
      const anchor = this.retainedFor(scope, cursor);
      if (!anchor || ids[anchor.beneficiaryPosition] !== cursor) throw invalidCursor();
      start = anchor.beneficiaryPosition + 1;
    }
    const end = start + limit;
    const revocations = ids.slice(start, end).map((issuanceId, index) => {
      if (this.retainedFor(scope, issuanceId)?.beneficiaryPosition !== start + index)
        throw RastaError.forbidden();
      return { issuanceId, ...preAwardRevocation };
    });
    const last = revocations.at(-1);
    return { revocations, ...(last && end < ids.length ? { nextCursor: last.issuanceId } : {}) };
  }

  /** Look up only the caller's frozen award. No history scan, repricing or owner request. */
  private postedFor(scope: z.infer<typeof issuanceReversalScope>): {
    award: Award;
    status: IssuanceAwardStatus;
    breakdown: PersonalIssuanceBreakdown;
  } | null {
    const award = this.awardsByOrganization.get(scope.organizationId)?.get(scope.issuanceId);
    if (!award || award.beneficiaryUserId !== scope.beneficiaryUserId) return null;
    const points = frozenAwardPoints(award, scope);
    if (!points || this.retainedFor(scope, scope.issuanceId)) throw RastaError.forbidden();
    return {
      award,
      status: points.offset === 0 ? issuanceAwardStatus.posted : issuanceAwardStatus.compensated,
      breakdown: {
        grantPoints: award.grant.points.toString(),
        capReductionPoints: points.capReductionPoints.toString(),
        originalPoints: award.frozenPoints.toString(),
        compensationPoints: points.offset.toString(),
        remainingPoints: (award.frozenPoints + points.offset).toString(),
      },
    };
  }

  myBreakdown(issuanceId: string): PersonalIssuanceBreakdown | null {
    return this.postedFor(this.personalScope(issuanceId))?.breakdown ?? null;
  }

  /** A retained cancellation has no award. Only an exact offset earns a receipt. */
  myCompensationReceipt(issuanceId: string): PersonalIssuanceCompensationReceipt | null {
    const scope = this.personalScope(issuanceId);
    const posted = this.postedFor(scope);
    if (posted?.status !== issuanceAwardStatus.compensated) return null;
    const { grant, frozenPoints, reversal } = posted.award;
    const receiptRef = reversal.compensationReference({
      ...scope,
      source: 'FIXTURE',
      ruleId: grant.ruleId,
      kind: grant.kind,
      issuedAt: grant.issuedAt,
      frozenPoints,
    });
    if (!receiptRef) throw RastaError.forbidden();
    return { receiptRef, status: posted.status, ...posted.breakdown };
  }

  /** Resolve both mutually exclusive outcomes from the same authorized snapshot. */
  private outcomeFor(
    scope: z.infer<typeof issuanceReversalScope>,
  ): { beneficiaryPosition: number; outcome: PersonalIssuanceOutcome } | null {
    const posted = this.postedFor(scope);
    if (posted)
      return {
        beneficiaryPosition: posted.award.beneficiaryPosition,
        outcome: { status: posted.status, ...posted.breakdown },
      };
    const retained = this.retainedFor(scope, scope.issuanceId);
    return retained
      ? { beneficiaryPosition: retained.beneficiaryPosition, outcome: preAwardRevocation }
      : null;
  }

  myOutcome(issuanceId: string): PersonalIssuanceOutcome | null {
    return this.outcomeFor(this.personalScope(issuanceId))?.outcome ?? null;
  }

  myOutcomeHistory(request: unknown): PersonalIssuanceOutcomePage {
    return this.outcomePage(request, (outcome) => outcome);
  }

  myRevokedOutcomes(request: unknown): PersonalRevokedIssuancePage {
    return this.outcomePage(request, (outcome) =>
      outcome.status === issuanceAwardStatus.posted ? null : outcome,
    );
  }

  /** Checkpoints preserve two beneficiary orders. Visit the refusal then the grant
   * at each position. Compensation changes the grant in place, including at a cursor.
   * The unfiltered view needs only the requested outcomes and one lookahead. */
  private outcomePage<Outcome extends PersonalIssuanceOutcome>(
    request: unknown,
    select: (outcome: PersonalIssuanceOutcome) => Outcome | null,
  ): PersonalIssuanceOutcomePage<Outcome> {
    const scope = this.personalBeneficiary();
    const page = issuanceHistoryRequest.safeParse(request).data;
    if (!page) throw RastaError.forbidden();
    const { cursor, limit = issuanceHistoryDefaultLimit } = page;
    const key = beneficiaryKey(scope);
    const refusals = this.revokedIdsByBeneficiary.get(key) ?? [];
    const awards = this.issuanceIdsByBeneficiary.get(key) ?? [];
    let start = 0;
    if (cursor !== undefined) {
      const anchor = this.outcomeFor({ ...scope, issuanceId: cursor });
      if (!anchor || !select(anchor.outcome)) throw invalidCursor();
      const retained = anchor.outcome.status === preAwardRevocation.status;
      if ((retained ? refusals : awards)[anchor.beneficiaryPosition] !== cursor)
        throw invalidCursor();
      // A refusal can still have a grant at the same position.
      start = retained ? anchor.beneficiaryPosition : anchor.beneficiaryPosition + 1;
    }

    const items: IssuanceOutcomeItem<Outcome>[] = [];
    const indexes = [refusals, awards];
    const end = Math.max(refusals.length, awards.length);
    for (let position = start; position < end; position += 1) {
      for (const ids of indexes) {
        const issuanceId = ids[position];
        if (issuanceId === undefined || issuanceId === cursor) continue;
        const row = this.outcomeFor({ ...scope, issuanceId });
        if (
          !row ||
          row.beneficiaryPosition !== position ||
          (ids === refusals) !== (row.outcome.status === preAwardRevocation.status)
        )
          throw RastaError.forbidden();
        const outcome = select(row.outcome);
        if (!outcome) continue;
        const last = items.at(-1);
        if (last && items.length === limit) return { items, nextCursor: last.issuanceId };
        items.push({ issuanceId, outcome });
      }
    }
    return { items };
  }

  /** Detached snapshot in posting order. A denied read is distinct from an empty history. */
  history(input: unknown): readonly IssuanceHistoryEntry[] | null {
    return this.historyPage(input, {})?.history ?? null;
  }

  /** Across all rules and periods. Opening usage is a cap input, never an award. */
  summary(input: unknown): IssuanceSummary | null {
    return this.historyPage(input, {})?.summary ?? null;
  }

  /** The index is append-only. Compensation changes totals, never the position
   * of an award. Read all offsets once but materialize only the requested rows. */
  historyPage(input: unknown, request: unknown): IssuanceHistoryPage | null {
    const scope = historyScope.safeParse(input).data;
    if (!scope || !canReadIssuanceHistory(this.owner, scope)) return null;
    const page = personalIssuanceHistoryRequest.safeParse(request).data;
    if (!page) return null;

    const ids = this.issuanceIdsByBeneficiary.get(beneficiaryKey(scope)) ?? [];
    const awards = this.awardsByOrganization.get(scope.organizationId);
    const { cursor, limit, sortDir, cappedOnly, compensatedOnly, retainedOnly } = page;
    // Mirroring converts between the stable posting position and the traversal
    // position in either direction, even after new awards have been appended.
    const indexInOrder = (position: number): number =>
      sortDir === 'desc' ? ids.length - 1 - position : position;
    let start = 0;
    if (cursor !== undefined) {
      const anchor = awards?.get(cursor);
      if (
        anchor?.beneficiaryUserId !== scope.beneficiaryUserId ||
        ids[anchor.beneficiaryPosition] !== cursor
      )
        throw invalidCursor();
      start = indexInOrder(anchor.beneficiaryPosition) + 1;
    }
    const size = limit ?? (cursor === undefined ? ids.length : issuanceHistoryDefaultLimit);
    const history: IssuanceHistoryEntry[] = [];
    let hasMore = false;
    let originalPoints = 0n;
    let compensationPoints = 0n;
    for (let position = 0; position < ids.length; position += 1) {
      const issuanceId = ids[indexInOrder(position)];
      const award = awards?.get(issuanceId);
      if (!award || award.beneficiaryUserId !== scope.beneficiaryUserId) return null;
      const points = frozenAwardPoints(award, { ...scope, issuanceId });
      if (!points) return null;
      const { offset, capReductionPoints } = points;
      originalPoints += BigInt(award.frozenPoints);
      compensationPoints += BigInt(offset);
      // Totals cover all awards. Only matching rows can anchor or fill a page.
      if (
        (cappedOnly && capReductionPoints === 0) ||
        (compensatedOnly && offset >= 0) ||
        (retainedOnly && offset !== 0)
      ) {
        if (issuanceId === cursor) throw invalidCursor();
        continue;
      }
      if (position < start) continue;
      if (history.length === size) {
        hasMore = true;
        continue;
      }
      history.push({
        issuanceId,
        originalPoints: award.frozenPoints,
        compensationPoints: offset,
        remainingPoints: award.frozenPoints + offset,
      });
    }
    const last = history.at(-1);
    return {
      history,
      summary: {
        originalPoints,
        compensationPoints,
        remainingPoints: originalPoints + compensationPoints,
      },
      ...(last && hasMore ? { nextCursor: last.issuanceId } : {}),
    };
  }

  /** SYSTEM delivery is opt-in. Only authenticated owner evidence can select
   * the beneficiary and the local rule/usage snapshot (ADR-061). */
  async deliverIssuance(
    input: unknown,
    asOf: Date,
    purpose: 'DELIVERY' | 'SIMULATION' = 'DELIVERY',
  ): Promise<IssuanceDeliveryResult> {
    const key = issuanceDelivery.safeParse(input).data;
    const cutoff = asOf instanceof Date ? asOf.getTime() : NaN;
    if (!key || !Number.isFinite(cutoff) || !canAccessPurchaseReservation(key.organizationId))
      return conflict;
    const { organizationId } = key;
    if (!this.resolveFixture || !this.canAccess(organizationId))
      return { status: 'REFUSED', reason: 'DISABLED' };

    const record = await IssuanceReversalSimulation.resolveDelivery(
      this.owner,
      key,
      new Date(cutoff),
      this.#resolveRevocation,
    );
    if (record.status === 'REFUSED') return record;
    // A verified revocation has already been retained or applied. It can never
    // authorize an issuance, including a replay of the compensated award.
    if (record.status !== 'ISSUED') return conflict;

    // Recheck the owner on every delivery. Existing decisions need no resolver.
    const prior = this.#priorDecision(record);
    if (prior) return prior;

    const issued = Object.freeze(record);
    const exclude = (): SimulationResult =>
      purpose === 'DELIVERY' ? this.#exclude(issued) : exhausted;
    let terms: z.infer<typeof fixtureSchema> | undefined;
    try {
      const resolved = this.resolveFixture(issued);
      if (resolved === null) return exclude();
      terms = fixtureSchema.safeParse(resolved).data;
    } catch {
      // No rule decision was made. Never expose the resolver's error or consume the cap.
      return unavailable;
    }
    if (!terms) return unavailable;
    // Reuse the same verified snapshot for preview. A second owner read could
    // change the beneficiary or kind after the rule has been selected.
    const preview = await evaluateIssuancePoints(
      { ...key, beneficiaryUserId: issued.beneficiaryUserId },
      { ...terms, profile: this.owner.profile, readIssuance: async () => issued },
      new Date(cutoff),
    );
    if (!preview.eligible)
      return preview.reason === 'NO_ELIGIBLE_RULE'
        ? exclude()
        : { status: 'REFUSED', reason: preview.reason };
    const result = this.#record(preview, terms);
    return result.status === 'REFUSED' && result.reason === 'NO_ELIGIBLE_RULE' ? exclude() : result;
  }

  #refusal(record: IssuanceIdentity): typeof conflict | typeof exhausted | undefined {
    const { organizationId, issuanceId } = record;
    if (
      !this.canAccess(organizationId) ||
      this.revokedBeforeAward.get(organizationId)?.has(issuanceId)
    )
      return conflict;
    const excluded = this.excludedByOrganization.get(organizationId)?.get(issuanceId);
    if (excluded) return sameIssuance(excluded, record) ? exhausted : conflict;
    return undefined;
  }

  #priorDecision(record: Issued): SimulationResult | undefined {
    const refusal = this.#refusal(record);
    if (refusal) return refusal;
    const prior = this.awardsByOrganization.get(record.organizationId)?.get(record.issuanceId);
    return prior ? replayAward(prior, record) : undefined;
  }

  #exclude(record: Issued): SimulationResult {
    // A concurrent delivery may have won while previewing the rule.
    const prior = this.#priorDecision(record);
    if (prior) return prior;
    const excluded =
      this.excludedByOrganization.get(record.organizationId) ?? new Map<string, Issued>();
    excluded.set(record.issuanceId, record);
    this.excludedByOrganization.set(record.organizationId, excluded);
    return exhausted;
  }

  async simulate(input: unknown, fixture: unknown, asOf: Date): Promise<SimulationResult> {
    const terms = fixtureSchema.safeParse(fixture).data;
    if (!terms) return exhausted;
    const scope = issuanceReversalScope.safeParse(input).data;
    if (!scope) return conflict;
    const preview = await previewIssuancePoints(
      scope,
      {
        ...terms,
        profile: this.owner.profile,
        readIssuance: async (organizationId, issuanceId) => {
          // Existing awards use explicit reversal. A first posting attempt can
          // race another grant while awaiting the owner, so resolve it on return.
          const posted = this.awardsByOrganization.get(organizationId)?.has(issuanceId);
          const result = await IssuanceReversalSimulation.resolveDelivery(
            this.owner,
            { organizationId, issuanceId },
            asOf,
            (record) => {
              if (
                posted ||
                record.beneficiaryUserId !== scope.beneficiaryUserId ||
                record.kind !== terms.rule.kind
              )
                return null;
              return this.#resolveRevocation(record);
            },
          );
          // Preview distinguishes a failed lookup from unconfirmed evidence.
          if (result.status === 'REFUSED' && result.reason === 'UPSTREAM_UNAVAILABLE')
            throw new Error(result.reason);
          return result.status === 'ISSUED' ? result : undefined;
        },
      },
      asOf,
    );
    if (!preview.eligible) return { status: 'REFUSED', reason: preview.reason };
    return this.#record(preview, terms);
  }

  #record(
    preview: Extract<Preview, { eligible: true }>,
    terms: z.infer<typeof fixtureSchema>,
  ): SimulationResult {
    const grant = this.#grant(preview, terms);
    return grant ? this.#apply(grant) : conflict;
  }

  #grant(
    preview: Extract<Preview, { eligible: true }>,
    terms: z.infer<typeof fixtureSchema>,
  ): FrozenGrant | undefined {
    const { ruleId, beneficiaryUserId, periodKey, kind, issuedAt } = preview;
    const { validFrom, validTo, points, periodType, periodCap } = terms.rule;
    return frozenIssuanceGrantSchema.safeParse({
      ...preview.replayIdentity,
      ruleId,
      beneficiaryUserId,
      periodKey,
      kind,
      issuedAt,
      validFrom,
      validTo,
      points,
      periodType,
      periodCap,
      opening: terms.usage.usedPoints,
    }).data;
  }

  /** Inspect the same pinned terms and opening usage without allocating a bucket. */
  #capacity(grant: FrozenGrant): Capacity | undefined {
    const { organizationId, ruleId, beneficiaryUserId, periodKey, kind } = grant;
    const ruleKey = JSON.stringify([organizationId, ruleId]);
    const bucket = JSON.stringify([organizationId, ruleId, beneficiaryUserId, periodKey]);
    const { validFrom, points, periodType, periodCap, opening } = grant;
    const signature = JSON.stringify([kind, Date.parse(validFrom), points, periodType, periodCap]);
    const pinned = this.ruleTerms.get(ruleKey);
    if (pinned !== undefined && pinned !== signature) return;
    const period = this.periods.get(bucket) ?? { opening, remaining: periodCap - opening };
    if (period.opening !== opening) return;
    return { ruleKey, signature, bucket, period };
  }

  #apply(
    grant: FrozenGrant,
    restored?: Pick<Award, 'reversal' | 'frozenPoints'>,
  ): SimulationResult {
    const {
      organizationId,
      issuanceId,
      ruleId,
      beneficiaryUserId,
      points,
      opening,
      kind,
      issuedAt,
    } = grant;
    // No await from the first state read through the award.
    const refusal = this.#refusal(grant);
    if (refusal) return refusal;
    const awards = this.awardsByOrganization.get(organizationId) ?? new Map<string, Award>();
    const capacity = this.#capacity(grant);
    if (!capacity) return conflict;
    const { ruleKey, signature, bucket, period } = capacity;
    // Another delivery may have posted while the preview was in flight.
    const prior = awards.get(issuanceId);
    if (prior && prior.bucket !== bucket) return conflict;

    const scope = { organizationId, issuanceId, beneficiaryUserId };
    if (prior) return replayAward(prior, { ...scope, kind, issuedAt });

    const frozenPoints = Math.min(points, period.remaining);
    if (restored && restored.frozenPoints !== frozenPoints) return conflict;
    if (frozenPoints <= 0) return exhausted;
    // Capture the actual capped amount before consuming capacity. Reversal has
    // no reference to the period and cannot release it, even on duplicate delivery.
    const reversal =
      restored?.reversal ??
      IssuanceReversalSimulation.seed(this.owner, [
        { ...scope, source: 'FIXTURE', ruleId, kind, issuedAt, frozenPoints },
      ]);
    if (!reversal) return conflict;
    this.ruleTerms.set(ruleKey, signature);
    this.periods.set(bucket, { opening, remaining: period.remaining - frozenPoints });
    const key = beneficiaryKey(scope);
    const ids = this.issuanceIdsByBeneficiary.get(key) ?? [];
    const tenantIds = this.issuanceIdsByOrganization.get(organizationId) ?? [];
    awards.set(issuanceId, {
      grant,
      bucket,
      beneficiaryUserId,
      beneficiaryPosition: ids.length,
      tenantPosition: tenantIds.length,
      frozenPoints,
      kind,
      issuedAtMs: Date.parse(issuedAt),
      reversal,
    });
    ids.push(issuanceId);
    tenantIds.push(issuanceId);
    this.issuanceIdsByOrganization.set(organizationId, tenantIds);
    this.issuanceIdsByBeneficiary.set(key, ids);
    this.awardsByOrganization.set(organizationId, awards);
    return { status: 'SIMULATED', addedPoints: frozenPoints, frozenPoints };
  }
}

/** Usage is the opening snapshot. No persistence, events, credit or authority
 * to post (ADR-033). Passing just an owner starts an isolated fixture. */
export class IssuancePostingSimulation {
  private readonly store: IssuancePostingFixtureStore;

  constructor(fixture: Owner | IssuancePostingFixtureStore) {
    this.store =
      fixture instanceof IssuancePostingFixtureStore
        ? fixture
        : new IssuancePostingFixtureStore(fixture);
  }

  /** A retry can append decisions and revocations or apply a first offset.
   * Never replace a durable decision, undo an offset or forget a revocation. */
  checkpointTenant(scope: unknown, provinceId: string, previous?: unknown): StoreCheckpoint | null {
    const current = this.store.checkpoint(scope);
    if (!current || !this.store.matchesProvince(provinceId)) return null;
    if (previous === undefined) return current;
    const saved = storeCheckpoint.safeParse(previous).data;
    if (!saved || saved.organizationId !== current.organizationId) return null;
    const excluded = saved.excluded ?? [];
    if (!isDeepStrictEqual(excluded, (current.excluded ?? []).slice(0, excluded.length)))
      return null;
    for (const [index, record] of saved.retained.entries()) {
      if (!isDeepStrictEqual(record, current.retained[index])) return null;
    }
    for (const [index, award] of saved.awards.entries()) {
      const live = current.awards[index];
      if (!live) return null;
      if (isDeepStrictEqual(award, live)) continue;
      const beforeOffset = { grant: live.grant, evidence: { ...live.evidence, offsets: [] } };
      if (!live.evidence.offsets.length || !isDeepStrictEqual(award, beforeOffset)) return null;
    }
    return current;
  }

  /** Rebase only verified terminal facts after another worker committed. The
   * winner must extend the same history. Never publish a losing grant or cap. */
  reconcileRevocations(
    scope: unknown,
    provinceId: string,
    previous: unknown,
    latest: unknown,
    asOf: Date,
  ): {
    before: IssuancePostingSimulation;
    after: IssuancePostingSimulation;
    checkpoint: StoreCheckpoint;
  } | null {
    const live = this.checkpointTenant(scope, provinceId, previous);
    if (!live) return null;
    const owner = this.store.owner;
    const restored = IssuancePostingFixtureStore.restore(owner, scope, latest, asOf);
    if (!restored) return null;
    const before = new IssuancePostingSimulation(restored);
    const winner = before.checkpointTenant(scope, provinceId, previous);
    if (!winner) return null;
    const awards = new Map(winner.awards.map((award) => [award.grant.issuanceId, award]));
    const retained = new Set(winner.retained.map((record) => record.issuanceId));
    let changed = false;
    for (const { grant, evidence } of live.awards) {
      if (!evidence.offsets.length) continue;
      const target = awards.get(grant.issuanceId);
      if (!target || target.evidence.offsets.length) continue;
      if (
        !isDeepStrictEqual(target.grant, grant) ||
        !isDeepStrictEqual(target.evidence.original, evidence.original)
      )
        return null;
      target.evidence.offsets = evidence.offsets;
      changed = true;
    }
    for (const record of live.retained) {
      if (retained.has(record.issuanceId)) continue;
      const target = awards.get(record.issuanceId);
      if (!target) {
        winner.retained.push(record);
      } else {
        if (target.evidence.offsets.length) continue;
        const { organizationId, issuanceId, beneficiaryUserId } = target.grant;
        const key = { organizationId, issuanceId, beneficiaryUserId };
        const reversal = IssuanceReversalSimulation.restore(
          owner,
          key,
          target.evidence,
          asOf,
          record,
        );
        const evidence = reversal?.checkpoint(key);
        if (!evidence) return null;
        target.evidence = evidence;
      }
      changed = true;
    }
    if (!changed) return null;
    const updated = IssuancePostingFixtureStore.restore(owner, scope, winner, asOf);
    return updated
      ? { before, after: new IssuancePostingSimulation(updated), checkpoint: winner }
      : null;
  }

  reversal(input: unknown): IssuanceReversalSimulation | null {
    return this.store.reversal(input);
  }

  deliverRevocation(input: unknown, asOf: Date): DeliveryResult {
    return this.store.deliverRevocation(input, asOf);
  }

  /** Direct simulations retain their original refusal contract. Dispatchers
   * need the precise outcome before acknowledging a pending signal. */
  async deliverIssuance(input: unknown, asOf: Date): Promise<SimulationResult> {
    // Standalone simulations can try another fixture. Only pending deliveries
    // acknowledge exclusions, and all entry points honor them once recorded.
    const result = await this.store.deliverIssuance(input, asOf, 'SIMULATION');
    return result.status === 'REFUSED' && result.reason === 'RULE_UNAVAILABLE' ? exhausted : result;
  }

  deliverPendingIssuance(input: unknown, asOf: Date): Promise<IssuanceDeliveryResult> {
    return this.store.deliverIssuance(input, asOf);
  }

  reconcile(input: unknown, asOf: Date): Promise<ReconciliationResult | null> {
    return this.store.reconcile(input, asOf);
  }

  postingEvidence(scope: unknown, range: PostingRange): PostingEvidence | null {
    return this.store.postingEvidence(scope, range);
  }

  reconcileTenant(input: unknown, asOf: Date): Promise<ReconciliationResult | null> {
    return this.store.reconcileTenant(input, asOf);
  }

  myEligibility(issuanceId: string, provinceId: string): Promise<PersonalIssuanceEligibility> {
    return this.store.myEligibility(issuanceId, provinceId);
  }

  myStatement(issuanceId: string): PersonalIssuanceStatement | null {
    return this.store.myStatement(issuanceId);
  }

  myBreakdown(issuanceId: string): PersonalIssuanceBreakdown | null {
    return this.store.myBreakdown(issuanceId);
  }

  myOutcome(issuanceId: string): PersonalIssuanceOutcome | null {
    return this.store.myOutcome(issuanceId);
  }

  myCompensationReceipt(issuanceId: string): PersonalIssuanceCompensationReceipt | null {
    return this.store.myCompensationReceipt(issuanceId);
  }

  myRevocation(issuanceId: string): PersonalIssuanceRevocation | null {
    return this.store.myRevocation(issuanceId);
  }

  myRevocations(request: unknown): PersonalIssuanceRevocationPage {
    return this.store.myRevocations(request);
  }

  myOutcomeHistory(request: unknown): PersonalIssuanceOutcomePage {
    return this.store.myOutcomeHistory(request);
  }

  myRevokedOutcomes(request: unknown): PersonalRevokedIssuancePage {
    return this.store.myRevokedOutcomes(request);
  }

  history(input: unknown): readonly IssuanceHistoryEntry[] | null {
    return this.store.history(input);
  }

  summary(input: unknown): IssuanceSummary | null {
    return this.store.summary(input);
  }

  historyPage(input: unknown, request: unknown): IssuanceHistoryPage | null {
    return this.store.historyPage(input, request);
  }

  simulate(input: unknown, fixture: unknown, asOf: Date): Promise<SimulationResult> {
    return this.store.simulate(input, fixture, asOf);
  }
}

/**
 * Register once with a tenant-bound, authenticated issuance reader. SYSTEM
 * posting, revocation delivery and the beneficiary controller all inject
 * IssuancePostingSimulation. Each Nest app starts with its own empty store.
 */
export function issuancePostingFixtureProvider(
  owner: Owner,
  resolveFixture?: ResolveFixture,
): FactoryProvider<IssuancePostingSimulation> {
  return {
    provide: IssuancePostingSimulation,
    useFactory: () =>
      new IssuancePostingSimulation(new IssuancePostingFixtureStore(owner, resolveFixture)),
  };
}
