import { Injectable } from '@nestjs/common';
import { ulid } from 'ulid';
import { assertRolesAdmitted, getContext, getOrganizationId, RastaError } from '@rasta/nest-common';
import { assertNotAuditor, RULE_ADMIN_ROLES } from '../access/access';
import { PrismaService, type ExtendedPrismaClient } from '../prisma/prisma.service';
import { assertOwnRewardRows, RewardService } from './reward.service';
import { LedgerService } from '../ledger/ledger.service';
import { ECONOMIC_EVENTS } from '../events/events';
import { SERVICE_NAME } from '../config/env';
import type { Prisma } from '../generated/prisma';
import type { IdempotentAnswer } from '../shared/idempotency';
import { ParticipationService, assertReplacing } from './participation.service';
import { databaseNow } from '../shared/database-clock';
import {
  parseRecognitionTerms,
  recognise,
  recogniseTerms,
  type Recognition,
  type RecognitionBasisValue,
  type RecognitionOutcome,
  type RecognitionRuleView,
} from './recognition';
import type { CreateRecognitionRuleDto } from './dto';
import { lockReadCommitted } from '../prisma/read-committed-lock';

export interface RecognitionPreview {
  organizationId: string;
  userId: string;
  asOf: Date;
  currentVersion: number;
  current: RecognitionOutcome | { status: 'NO_RULE' };
  proposed: RecognitionOutcome;
}

/** Rank the submitted levels identically for a preview and a new version. */
function proposedTerms(dto: CreateRecognitionRuleDto) {
  return {
    basis: dto.basis,
    levels: dto.levels.map((level, index) => ({
      rank: index + 1,
      name: level.name,
      threshold: level.threshold,
    })),
    badges: dto.badges.map((badge) => ({
      code: badge.code,
      name: badge.name,
      threshold: badge.threshold,
    })),
    label: dto.label ?? null,
  };
}

/**
 * Levels and badges: their versions and what the caller holds (COM-012
 * criterion 2, ADR-047 § 1). The arithmetic is `recognition.ts`; this class
 * reads the version in force and the caller's basis value, and records new
 * versions.
 *
 * ## One configuration, platform-wide, the latest version
 *
 * As the participation rule (docs/24 Q-139): the version in force is the
 * highest, created never edited, in force from the instant it is created for
 * every organization. A person's standing is that version read on their
 * current basis value in the active organization; nothing per person is
 * stored, so a new version re-reads everyone at once and says which version
 * it is.
 *
 * ## Who sees it
 *
 * The person, and nobody else (docs/24 Q-30's temporary decision: no public
 * ranking, no other person's detail). There is no route naming a user, and no
 * list of who holds what. Administrators see the versions — the thresholds and
 * names — not people.
 */
@Injectable()
export class RecognitionService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly ledger: LedgerService,
    private readonly rewards: RewardService,
    private readonly participation: ParticipationService,
  ) {}

  /**
   * `GET /v1/rewards/me/recognition` — the level and badges the caller holds
   * in the active organization, the basis value that decides them, and the
   * version they were read under.
   */
  async myRecognition(): Promise<{
    organizationId: string;
    userId: string;
    recognition: Recognition;
  }> {
    const { organizationId, userId } = this.rewards.standingReader();

    // One snapshot: the version and the value it is read on are of one instant.
    const recognition = await this.prisma.client.$transaction(
      async (client) => {
        const tx = client as ExtendedPrismaClient;
        const asOf = await databaseNow(tx);
        const rule = await this.ruleInForce(tx);
        if (!rule) return recognise({ rule, asOf, basis: null });
        const basis = await this.basisValue(tx, rule, organizationId, userId, asOf);
        return recognise({ rule, asOf, basis });
      },
      { isolationLevel: 'RepeatableRead' },
    );

    return { organizationId, userId, recognition };
  }

  /** Compare the author's own standing in one snapshot. Submission still checks the version under lock. */
  async previewRule(dto: CreateRecognitionRuleDto): Promise<RecognitionPreview> {
    assertNotAuditor();
    const { organizationId, userId } = this.rewards.standingReader();
    const caller = getContext();
    if (caller.authType !== 'USER' || caller.platformUserId !== true) throw RastaError.forbidden();
    assertRolesAdmitted(caller.roles, { required: RULE_ADMIN_ROLES });

    try {
      return await this.prisma.client.$transaction(
        async (client): Promise<RecognitionPreview> => {
          const tx = client as ExtendedPrismaClient;
          const asOf = await databaseNow(tx);
          const rule = await this.ruleInForce(tx);
          const currentVersion = rule?.version ?? 0;
          assertReplacing(currentVersion, dto.expectedCurrentVersion);

          const proposed = proposedTerms(dto);
          const currentBasis = rule
            ? await this.basisValue(tx, rule, organizationId, userId, asOf)
            : null;
          const proposedBasis =
            currentBasis?.basis === proposed.basis
              ? currentBasis
              : await this.basisValue(tx, proposed, organizationId, userId, asOf);
          return {
            organizationId,
            userId,
            asOf,
            currentVersion,
            current: rule ? recogniseTerms(rule, currentBasis) : { status: 'NO_RULE' },
            proposed: recogniseTerms(proposed, proposedBasis),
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
   * A new version, in force from now, recorded with who created it
   * (`RECOGNITION_RULE_CHANGED`) and answered for its `Idempotency-Key`
   * (`answer`), in one transaction. Numbered under a transaction-scoped
   * advisory lock, and refused under it when `expectedCurrentVersion` is no
   * longer the latest — exactly as the participation rule (review of #328, r1),
   * so a retry or a stale administrator never replaces a version they did not
   * see.
   */
  async createRule(
    dto: CreateRecognitionRuleDto,
    answer: IdempotentAnswer<RecognitionRuleRow>,
  ): Promise<RecognitionRuleRow> {
    this.rewards.assertAwardsAvailable();
    const actor = getContext().userId ?? SERVICE_NAME;

    return this.prisma.transaction(async (tx) => {
      await lockReadCommitted(tx, RECOGNITION_RULE_LOCK_KEY);
      const previous = await this.ruleInForce(tx);
      assertReplacing(previous?.version ?? 0, dto.expectedCurrentVersion);

      const created = await tx.recognitionRule.create({
        data: {
          id: `RCR_${ulid()}`,
          version: (previous?.version ?? 0) + 1,
          ...proposedTerms(dto),
          createdBy: actor,
        },
      });

      await this.ledger.enqueue(tx, {
        eventName: ECONOMIC_EVENTS.RECOGNITION_RULE_CHANGED,
        aggregateId: created.id,
        // Platform-wide: the envelope names the organization the
        // administrator acted from, as for the participation rule.
        organizationId: getOrganizationId(),
        payload: {
          ruleId: created.id,
          change: 'CREATED',
          changedBy: actor,
          changedAt: created.createdAt.toISOString(),
          before: previous ? ruleTerms(previous) : null,
          after: ruleTerms(toRecognitionRuleView(created)),
        },
      });

      // With the version and its event: a retry replays this version.
      await answer.respond(tx, created);
      return created;
    });
  }

  /** Every version, newest first. Platform-wide, so the same for every tenant. */
  async listRules() {
    return this.prisma.client.recognitionRule.findMany({ orderBy: { version: 'desc' } });
  }

  private async ruleInForce(tx: ExtendedPrismaClient): Promise<RecognitionRuleView | null> {
    const row = await tx.recognitionRule.findFirst({ orderBy: { version: 'desc' } });
    return row ? toRecognitionRuleView(row) : null;
  }

  /** The caller's value on the basis the version names, never on another. */
  private async basisValue(
    tx: ExtendedPrismaClient,
    rule: Pick<RecognitionRuleView, 'basis'>,
    organizationId: string,
    userId: string,
    asOf: Date,
  ): Promise<RecognitionBasisValue> {
    if (rule.basis === 'REWARD_POINTS_CUMULATIVE') {
      const balance = await tx.rewardBalance.findUnique({
        where: { organizationId_userId: { organizationId, userId } },
        select: { organizationId: true, userId: true, totalPoints: true },
      });
      // No balance row is no points granted yet: zero is the fact, not a guess.
      if (balance === null) return { basis: rule.basis, value: 0 };
      assertOwnRewardRows([balance]);
      return { basis: rule.basis, value: balance.totalPoints };
    }
    const breakdown = await this.participation.breakdownIn(tx, asOf, 0);
    return breakdown.status === 'NO_RULE'
      ? { basis: rule.basis, value: null, participationRuleVersion: null }
      : {
          basis: rule.basis,
          value: breakdown.score,
          participationRuleVersion: breakdown.rule.version,
        };
  }
}

/**
 * The key the version numbering serialises on: `recognit` in ASCII, so it is
 * recognisable in `pg_locks` and apart from the participation rule's.
 */
export const RECOGNITION_RULE_LOCK_KEY = BigInt('0x7265636f676e6974');

type RecognitionRuleRow = Prisma.RecognitionRuleGetPayload<Record<string, never>>;

export function toRecognitionRuleView(row: RecognitionRuleRow): RecognitionRuleView {
  return {
    id: row.id,
    version: row.version,
    ...parseRecognitionTerms(row),
    label: row.label,
    createdAt: row.createdAt,
  };
}

function ruleTerms(rule: RecognitionRuleView) {
  return {
    version: rule.version,
    basis: rule.basis,
    levels: rule.levels.map((level) => ({ ...level })),
    badges: rule.badges.map((badge) => ({ ...badge })),
    label: rule.label,
  };
}
