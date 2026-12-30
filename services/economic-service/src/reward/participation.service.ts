import { Injectable } from '@nestjs/common';
import { ulid } from 'ulid';
import { assertRolesAdmitted, getContext, getOrganizationId, RastaError } from '@rasta/nest-common';
import { assertNotAuditor, RULE_ADMIN_ROLES } from '../access/access';
import { PrismaService, type ExtendedPrismaClient } from '../prisma/prisma.service';
import { assertOwnRewardRows, type RewardOwner, RewardService } from './reward.service';
import { LedgerService } from '../ledger/ledger.service';
import { ECONOMIC_EVENTS } from '../events/events';
import { SERVICE_NAME } from '../config/env';
import type { Prisma } from '../generated/prisma';
import type { IdempotentAnswer } from '../shared/idempotency';
import { databaseNow } from '../shared/database-clock';
import {
  parseContributions,
  participationWindow,
  scoreParticipation,
  scoreParticipationTerms,
  type ParticipationBreakdown,
  type ParticipationFact,
  type ParticipationFactRow,
  type ParticipationRuleView,
  type ParticipationScore,
} from './participation';
import type { CreateParticipationRuleDto } from './dto';
import { lockReadCommitted } from '../prisma/read-committed-lock';

export interface ParticipationPreview extends RewardOwner {
  asOf: Date;
  currentVersion: number;
  current: ParticipationScore | null;
  proposed: ParticipationScore;
}

/**
 * The participation score: its rule versions and the caller's breakdown
 * (ADR-047 § 1, COM-012). The arithmetic is `participation.ts`; this class
 * reads the facts and the rule and records new versions.
 *
 * ## Whose facts
 *
 * The reward consumer's evaluation rows, which say whose behaviour each
 * confirmed fact was (`subject_user_id`, from the owner's `recordedBy` or
 * `completedBy`, never the envelope) and when it happened. A fact the owner
 * did not confirm never has a row, so it cannot count (ADR-061 § 4).
 *
 * ## One rule, platform-wide, the latest version
 *
 * The rule in force is the highest version. Versions are created, never
 * edited, and each is in force from the instant it is created: no backdating,
 * no scheduling ahead. A score is the current version applied to the current
 * window, so changing the rule changes how the window is read and says so —
 * the breakdown names the version.
 */
@Injectable()
export class ParticipationService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly ledger: LedgerService,
    private readonly rewards: RewardService,
  ) {}

  /**
   * `GET /v1/rewards/me/participation` — the caller's own score and its
   * explanation, in the active organization.
   *
   * There is no way to name another person: the subject is the token's user,
   * and the organization is the request's. A user who belongs to two
   * organizations has two scores, each counting only that organization's
   * facts.
   */
  async myParticipation(limit: number): Promise<{
    organizationId: string;
    userId: string;
    breakdown: ParticipationBreakdown;
  }> {
    const { organizationId, userId } = this.rewards.standingReader();

    // One snapshot, so the counts and the recent facts describe the same
    // window under the same rule.
    const breakdown = await this.prisma.client.$transaction(
      async (client) => {
        const tx = client as ExtendedPrismaClient;
        return this.breakdownIn(tx, await databaseNow(tx), limit);
      },
      { isolationLevel: 'RepeatableRead' },
    );

    return { organizationId, userId, breakdown };
  }

  /** Compare only the author's measured activity. Submission still checks the version under lock. */
  async previewRule(dto: CreateParticipationRuleDto): Promise<ParticipationPreview> {
    assertNotAuditor();
    const owner = this.rewards.standingReader();
    const caller = getContext();
    if (caller.authType !== 'USER' || caller.platformUserId !== true) throw RastaError.forbidden();
    assertRolesAdmitted(caller.roles, { required: RULE_ADMIN_ROLES });

    try {
      return await this.prisma.client.$transaction(
        async (client): Promise<ParticipationPreview> => {
          const tx = client as ExtendedPrismaClient;
          const asOf = await databaseNow(tx);
          const rule = await this.ruleInForce(tx);
          const currentVersion = rule?.version ?? 0;
          assertReplacing(currentVersion, dto.expectedCurrentVersion);

          const proposed = {
            windowDays: dto.windowDays,
            contributions: parseContributions(dto.contributions),
          };
          // A cap changes what counts, never which facts were measured. Equal
          // windows can share a single read, including newly proposed kinds.
          const sameWindow = rule?.windowDays === proposed.windowDays;
          const currentEvents = rule?.contributions.map((c) => c.triggerEvent) ?? [];
          const proposedEvents = proposed.contributions.map((c) => c.triggerEvent);
          const currentCounts = rule
            ? await this.factCountsIn(
                tx,
                owner,
                participationWindow(rule, asOf),
                sameWindow ? [...new Set([...currentEvents, ...proposedEvents])] : currentEvents,
              )
            : new Map<string, number>();
          const proposedCounts = sameWindow
            ? currentCounts
            : await this.factCountsIn(
                tx,
                owner,
                participationWindow(proposed, asOf),
                proposedEvents,
              );
          return {
            ...owner,
            asOf,
            currentVersion,
            current: rule ? scoreParticipationTerms(rule, asOf, currentCounts) : null,
            proposed: scoreParticipationTerms(proposed, asOf, proposedCounts),
          };
        },
        { isolationLevel: 'RepeatableRead' },
      );
    } catch (error) {
      if (error instanceof RastaError) throw error;
      throw RastaError.upstreamUnavailable(SERVICE_NAME);
    }
  }

  /**
   * The authenticated reader's score at `asOf`, read in the caller's
   * transaction — so a reader that needs the score with something else (the
   * levels and badges read on it) sees both in one snapshot. `limit` recent
   * facts are explained; 0 explains none and skips that read.
   */
  async breakdownIn(
    tx: ExtendedPrismaClient,
    asOf: Date,
    limit: number,
  ): Promise<ParticipationBreakdown> {
    const owner = this.rewards.standingReader();
    const { organizationId, userId } = owner;
    const rule = await this.ruleInForce(tx);
    if (!rule) return scoreParticipation({ rule, asOf, factCounts: new Map(), recentFacts: [] });

    const { from, to } = participationWindow(rule, asOf);
    const events = rule.contributions.map((contribution) => contribution.triggerEvent);

    const factCounts = await this.factCountsIn(tx, owner, { from, to }, events);

    // Each fact's place among its kind in the window decides whether it
    // counted, so the ordinal is taken over the whole window before the
    // most recent few are kept.
    const recentFacts =
      limit === 0
        ? []
        : await tx.$queryRaw<(RewardOwner & ParticipationFactRow)[]>`
      SELECT "organizationId", "userId", "triggerEvent", "sourceReference", "occurredAt", "ordinal"::int AS "ordinal"
        FROM (
          SELECT organization_id AS "organizationId", subject_user_id AS "userId",
                 trigger_event AS "triggerEvent", source_reference AS "sourceReference",
                 occurred_at AS "occurredAt",
                 row_number() OVER (PARTITION BY trigger_event
                                    ORDER BY occurred_at, source_reference) AS "ordinal"
            FROM reward_source_evaluation
           WHERE organization_id = ${organizationId}
             AND subject_user_id = ${userId}
             AND occurred_at > ${from} AND occurred_at <= ${to}
             AND trigger_event = ANY(${events}::text[])
        ) AS window_facts
       ORDER BY "occurredAt" DESC, "sourceReference" DESC
       LIMIT ${limit}
    `;
    assertOwnRewardRows(recentFacts);

    return scoreParticipation({ rule, asOf, factCounts, recentFacts });
  }

  private async factCountsIn(
    tx: ExtendedPrismaClient,
    { organizationId, userId }: RewardOwner,
    { from, to }: ParticipationScore['window'],
    events: ParticipationFact[],
  ): Promise<ReadonlyMap<string, number>> {
    const counts = await tx.$queryRaw<(RewardOwner & { triggerEvent: string; facts: number })[]>`
      SELECT organization_id AS "organizationId", subject_user_id AS "userId",
             trigger_event AS "triggerEvent", count(*)::int AS "facts"
        FROM reward_source_evaluation
       WHERE organization_id = ${organizationId}
         AND subject_user_id = ${userId}
         AND occurred_at > ${from} AND occurred_at <= ${to}
         AND trigger_event = ANY(${events}::text[])
       GROUP BY organization_id, subject_user_id, trigger_event
    `;
    assertOwnRewardRows(counts);
    return new Map(counts.map((row) => [row.triggerEvent, row.facts]));
  }

  /**
   * A new rule version, in force from now, recorded with who created it
   * (`PARTICIPATION_RULE_CHANGED`) and answered for its `Idempotency-Key`
   * (`answer`), all in one transaction.
   *
   * Versions are numbered under a transaction-scoped advisory lock, so two
   * administrators creating one at once never collide on a number, and the
   * event's `before` is the version actually replaced. The lock serialises;
   * it does not decide. What decides is `expectedCurrentVersion`, read under
   * the lock: a request made against a version that is no longer the latest is
   * refused, so of two administrators who both saw version N only the first
   * replaces it (review of #328, r1).
   */
  async createRule(
    dto: CreateParticipationRuleDto,
    answer: IdempotentAnswer<ParticipationRuleRow>,
  ): Promise<ParticipationRuleRow> {
    this.rewards.assertAwardsAvailable();
    const actor = getContext().userId ?? SERVICE_NAME;

    return this.prisma.transaction(async (tx) => {
      await lockReadCommitted(tx, PARTICIPATION_RULE_LOCK_KEY);
      const previous = await this.ruleInForce(tx);
      assertReplacing(previous?.version ?? 0, dto.expectedCurrentVersion);

      const created = await tx.participationRule.create({
        data: {
          id: `PRL_${ulid()}`,
          version: (previous?.version ?? 0) + 1,
          windowDays: dto.windowDays,
          contributions: dto.contributions.map((contribution) => ({
            triggerEvent: contribution.triggerEvent,
            weight: contribution.weight,
            maxPerWindow: contribution.maxPerWindow ?? null,
          })) as Prisma.InputJsonValue,
          label: dto.label ?? null,
          createdBy: actor,
        },
      });

      await this.ledger.enqueue(tx, {
        eventName: ECONOMIC_EVENTS.PARTICIPATION_RULE_CHANGED,
        aggregateId: created.id,
        // A platform-wide rule has no tenant of its own: the envelope names
        // the organization the administrator acted from, as for a
        // platform-wide reward rule.
        organizationId: getOrganizationId(),
        payload: {
          ruleId: created.id,
          change: 'CREATED',
          changedBy: actor,
          changedAt: created.createdAt.toISOString(),
          before: previous ? ruleTerms(previous) : null,
          after: ruleTerms(toRuleView(created)),
        },
      });

      // With the version and its event: a retry whose first response was lost
      // replays this version, never creates another.
      await answer.respond(tx, created);
      return created;
    });
  }

  /** Every version, newest first. Platform-wide, so the same for every tenant. */
  async listRules() {
    return this.prisma.client.participationRule.findMany({ orderBy: { version: 'desc' } });
  }

  private async ruleInForce(tx: ExtendedPrismaClient): Promise<ParticipationRuleView | null> {
    const row = await tx.participationRule.findFirst({ orderBy: { version: 'desc' } });
    return row ? toRuleView(row) : null;
  }
}

/**
 * The key the version numbering serialises on. Any fixed bigint will do; this
 * one is `participation_rule` in ASCII, so it is recognisable in `pg_locks`.
 */
export const PARTICIPATION_RULE_LOCK_KEY = BigInt('0x7061727469636970');

type ParticipationRuleRow = Prisma.ParticipationRuleGetPayload<Record<string, never>>;

/**
 * Refuses a new version decided against one that is no longer in force — the
 * platform's stale-precondition answer, `409 OPTIMISTIC_LOCK_FAILED`, with
 * nothing written. Exported for the recognition rule, which is versioned the
 * same way.
 */
export function assertReplacing(current: number, expected: number): void {
  if (current !== expected) {
    throw new RastaError(
      'OPTIMISTIC_LOCK_FAILED',
      'Another version was created since; read the versions again and decide against the latest',
      { internalContext: { current, expected } },
    );
  }
}

export function toRuleView(row: ParticipationRuleRow): ParticipationRuleView {
  return {
    id: row.id,
    version: row.version,
    windowDays: row.windowDays,
    contributions: parseContributions(row.contributions),
    label: row.label,
    createdAt: row.createdAt,
  };
}

function ruleTerms(rule: ParticipationRuleView) {
  return {
    version: rule.version,
    windowDays: rule.windowDays,
    contributions: rule.contributions.map((contribution) => ({ ...contribution })),
    label: rule.label,
  };
}
