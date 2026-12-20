import { z } from 'zod';
import { moduleSelected } from '../config/province-profile';
import { previewIssuancePoints } from './issuance-preview';
import {
  canReadIssuanceHistory,
  issuanceReversalScope,
  IssuanceReversalSimulation,
  parseIssuanceEvidence,
} from './issuance-reversal-simulation';
import { canAccessPurchaseReservation } from './purchase-reservation.repository';

type Dependencies = Parameters<typeof previewIssuancePoints>[1];
type Owner = Pick<Dependencies, 'profile' | 'readIssuance'>;
type Preview = Awaited<ReturnType<typeof previewIssuancePoints>>;
type SimulationResult =
  | { status: 'REFUSED'; reason: Extract<Preview, { eligible: false }>['reason'] }
  | { status: 'SIMULATED' | 'REPLAY'; addedPoints: number; frozenPoints: number };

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

interface Period {
  readonly opening: number;
  readonly remaining: number;
}

interface Award {
  readonly bucket: string;
  readonly beneficiaryUserId: string;
  readonly frozenPoints: number;
  readonly kind: Extract<Preview, { eligible: true }>['kind'];
  readonly issuedAtMs: number;
  readonly reversal: IssuanceReversalSimulation;
}

const historyScope = issuanceReversalScope.omit({ issuanceId: true });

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

const conflict = { status: 'REFUSED', reason: 'SOURCE_UNCONFIRMED' } as const;
const exhausted = { status: 'REFUSED', reason: 'NO_ELIGIBLE_RULE' } as const;

/** One in-memory fixture run. Keep the owner double with the seeded reversals
 * so a replacement handler cannot switch their evidence source (ADR-061). */
export class IssuancePostingFixtureStore {
  private readonly awardsByOrganization = new Map<string, Map<string, Award>>();
  private readonly revokedBeforeAward = new Set<string>();
  private readonly ruleTerms = new Map<string, string>();
  private readonly periods = new Map<string, Period>();

  constructor(readonly owner: Owner) {}

  private canAccess(organizationId: string): boolean {
    return (
      canAccessPurchaseReservation(organizationId) &&
      moduleSelected(this.owner.profile, 'insurance') &&
      moduleSelected(this.owner.profile, 'rewards')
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

  /** Detached snapshot in posting order. A denied read is distinct from an empty history. */
  history(input: unknown): readonly IssuanceHistoryEntry[] | null {
    const scope = historyScope.safeParse(input).data;
    if (!scope || !canReadIssuanceHistory(this.owner, scope)) return null;

    const rows: IssuanceHistoryEntry[] = [];
    const awards = this.awardsByOrganization.get(scope.organizationId);
    if (!awards) return rows;
    for (const [issuanceId, award] of awards) {
      if (award.beneficiaryUserId !== scope.beneficiaryUserId) continue;
      const compensationPoints = award.reversal.compensationPoints({ ...scope, issuanceId });
      if (compensationPoints === null) return null;
      rows.push({
        issuanceId,
        originalPoints: award.frozenPoints,
        compensationPoints,
        remainingPoints: award.frozenPoints + compensationPoints,
      });
    }
    return rows;
  }

  /** Across all rules and periods. Opening usage is a cap input, never an award. */
  summary(input: unknown): IssuanceSummary | null {
    const rows = this.history(input);
    if (!rows) return null;

    let originalPoints = 0n;
    let compensationPoints = 0n;
    for (const row of rows) {
      originalPoints += BigInt(row.originalPoints);
      compensationPoints += BigInt(row.compensationPoints);
    }
    return {
      originalPoints,
      compensationPoints,
      remainingPoints: originalPoints + compensationPoints,
    };
  }

  async simulate(input: unknown, fixture: unknown, asOf: Date): Promise<SimulationResult> {
    const terms = fixtureSchema.safeParse(fixture).data;
    if (!terms) return exhausted;
    const scope = issuanceReversalScope.safeParse(input).data;
    if (!scope) return conflict;
    const cutoff = asOf.getTime();
    const preview = await previewIssuancePoints(
      scope,
      {
        ...terms,
        profile: this.owner.profile,
        readIssuance: async (tenant, issuance) => {
          const evidence = parseIssuanceEvidence(
            await this.owner.readIssuance(tenant, issuance),
            scope,
            cutoff,
          );
          // Preview refuses REVOKED. Remember it before returning, without seeding
          // an award or an offset. Existing awards use the explicit reversal path.
          if (
            evidence?.status === 'REVOKED' &&
            evidence.kind === terms.rule.kind &&
            this.canAccess(tenant) &&
            !this.awardsByOrganization.get(tenant)?.has(issuance)
          )
            this.revokedBeforeAward.add(JSON.stringify([tenant, issuance]));
          return evidence;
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
    const { organizationId, issuanceId } = preview.replayIdentity;
    const { ruleId, beneficiaryUserId, periodKey, kind, issuedAt } = preview;
    if (!this.canAccess(organizationId)) return conflict;
    // No await from the first state read through the award.
    if (this.revokedBeforeAward.has(JSON.stringify([organizationId, issuanceId]))) return conflict;
    const awards = this.awardsByOrganization.get(organizationId) ?? new Map<string, Award>();
    const ruleKey = JSON.stringify([organizationId, ruleId]);
    const bucket = JSON.stringify([organizationId, ruleId, beneficiaryUserId, periodKey]);
    const issuedAtMs = Date.parse(issuedAt);
    // Keep the lookup key stable. A changed owner record must never create a second award.
    const prior = awards.get(issuanceId);
    if (
      prior &&
      (prior.bucket !== bucket || prior.kind !== kind || prior.issuedAtMs !== issuedAtMs)
    )
      return conflict;

    const { validFrom, points, periodType, periodCap } = terms.rule;
    const signature = JSON.stringify([kind, Date.parse(validFrom), points, periodType, periodCap]);
    const pinned = this.ruleTerms.get(ruleKey);
    if (pinned !== undefined && pinned !== signature) return conflict;

    const opening = terms.usage.usedPoints;
    const period = this.periods.get(bucket) ?? { opening, remaining: periodCap - opening };
    if (period.opening !== opening) return conflict;
    const scope = { organizationId, issuanceId, beneficiaryUserId };
    if (prior) {
      // An ISSUED lookup may have started before a confirmed revocation.
      const balance = prior.reversal.balance(scope);
      if (!balance || balance.offsets.length) return conflict;
      return { status: 'REPLAY', addedPoints: 0, frozenPoints: balance.netPoints };
    }

    const frozenPoints = Math.min(preview.points, period.remaining);
    if (frozenPoints <= 0) return exhausted;
    // Capture the actual capped amount before consuming capacity. Reversal has
    // no reference to the period and cannot release it, even on duplicate delivery.
    const reversal = IssuanceReversalSimulation.seed(this.owner, [
      { ...scope, source: 'FIXTURE', ruleId, kind, issuedAt, frozenPoints },
    ]);
    if (!reversal) return conflict;
    this.ruleTerms.set(ruleKey, signature);
    this.periods.set(bucket, { opening, remaining: period.remaining - frozenPoints });
    awards.set(issuanceId, { bucket, beneficiaryUserId, frozenPoints, kind, issuedAtMs, reversal });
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

  reversal(input: unknown): IssuanceReversalSimulation | null {
    return this.store.reversal(input);
  }

  history(input: unknown): readonly IssuanceHistoryEntry[] | null {
    return this.store.history(input);
  }

  summary(input: unknown): IssuanceSummary | null {
    return this.store.summary(input);
  }

  simulate(input: unknown, fixture: unknown, asOf: Date): Promise<SimulationResult> {
    return this.store.simulate(input, fixture, asOf);
  }
}
