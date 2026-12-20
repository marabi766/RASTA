import { z } from 'zod';
import { previewIssuancePoints } from './issuance-preview';
import { issuanceReversalScope, IssuanceReversalSimulation } from './issuance-reversal-simulation';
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
  readonly kind: Extract<Preview, { eligible: true }>['kind'];
  readonly issuedAtMs: number;
  readonly reversal: IssuanceReversalSimulation;
}

const conflict = { status: 'REFUSED', reason: 'SOURCE_UNCONFIRMED' } as const;
const exhausted = { status: 'REFUSED', reason: 'NO_ELIGIBLE_RULE' } as const;

// Only the handler below can submit an owner-confirmed preview.
const record = Symbol('record');

/** One in-memory fixture run. Keep the owner double with the seeded reversals
 * so a replacement handler cannot switch their evidence source (ADR-061). */
export class IssuancePostingFixtureStore {
  private readonly awards = new Map<string, Award>();
  private readonly ruleTerms = new Map<string, string>();
  private readonly periods = new Map<string, Period>();

  constructor(readonly owner: Owner) {}

  /** All deliveries for one award share its offset, independent of period usage. */
  reversal(input: unknown): IssuanceReversalSimulation | null {
    const scope = issuanceReversalScope.safeParse(input).data;
    if (!scope || !canAccessPurchaseReservation(scope.organizationId)) return null;
    const key = JSON.stringify([scope.organizationId, scope.issuanceId]);
    const reversal = this.awards.get(key)?.reversal;
    return reversal?.balance(scope) ? reversal : null;
  }

  [record](
    preview: Extract<Preview, { eligible: true }>,
    terms: z.infer<typeof fixtureSchema>,
  ): SimulationResult {
    const { organizationId, issuanceId } = preview.replayIdentity;
    const { ruleId, beneficiaryUserId, periodKey, kind, issuedAt } = preview;
    if (!canAccessPurchaseReservation(organizationId)) return conflict;
    // No await from the first state read through the award.
    const issuanceKey = JSON.stringify([organizationId, issuanceId]);
    const ruleKey = JSON.stringify([organizationId, ruleId]);
    const bucket = JSON.stringify([organizationId, ruleId, beneficiaryUserId, periodKey]);
    const issuedAtMs = Date.parse(issuedAt);
    // Keep the lookup key stable. A changed owner record must never create a second award.
    const prior = this.awards.get(issuanceKey);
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
    this.awards.set(issuanceKey, { bucket, kind, issuedAtMs, reversal });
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

  async simulate(input: unknown, fixture: unknown, asOf: Date): Promise<SimulationResult> {
    const terms = fixtureSchema.safeParse(fixture).data;
    if (!terms) return exhausted;
    const { owner } = this.store;
    const preview = await previewIssuancePoints(
      input,
      {
        ...terms,
        profile: owner.profile,
        readIssuance: (tenant, issuance) => owner.readIssuance(tenant, issuance),
      },
      asOf,
    );
    if (!preview.eligible) return { status: 'REFUSED', reason: preview.reason };
    return this.store[record](preview, terms);
  }
}
