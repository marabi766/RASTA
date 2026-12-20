import { Injectable } from '@nestjs/common';
import { getOrganizationId, RastaError } from '@rasta/nest-common';
import { ulid } from 'ulid';
import { PrismaService, type ExtendedPrismaClient } from '../prisma/prisma.service';
import { transactionNow } from '../shared/clock';
import { assertValidScoreSnapshot, type ScoreSnapshotInput } from './score-snapshot';

/**
 * The score-snapshot store (ADR-052 step 4).
 *
 * `insert` and two reads, and nothing else: a snapshot is never updated or
 * deleted, and the database refuses both. A recomputation — after a late
 * event, a correction or a new formula version — is a new row; the earlier
 * one stays exactly as it was (ADR-052 § 12, § 13, § 15).
 *
 * Tenant-scoped by the supplier organization through the guard, on every
 * write and every read. The snapshot and all of its provenance rows are
 * written in one transaction, which the database also requires.
 */

export interface ScoreSnapshotRow {
  id: string;
  organizationId: string;
  formulaVersionId: string;
  formulaVersion: number;
  windowStart: Date;
  windowEnd: Date;
  calculatedAt: Date;
  status: ScoreSnapshotInput['status'];
  scoreCentis: number | null;
  eligibleSampleCount: number;
  coverageBp: number;
  correlationId: string;
  components: {
    component: ScoreSnapshotInput['components'][number]['component'];
    configuredWeightBp: number;
    effectiveWeightBp: number | null;
    componentScoreCentis: number | null;
    sampleCount: number;
  }[];
  sourceEvents: { sourceEventId: string }[];
  provenance: {
    kind: 'LEGACY_EVENT_ONLY';
    organizationId: string;
    performanceEventIds: string[];
    concludedOutcomeEventIds: null;
  };
}

// A sealed row cannot prove even an empty set of completions. Never infer
// historical membership from today's window, sample count or matching IDs.
function withLegacyProvenance(
  row: Omit<ScoreSnapshotRow, 'provenance'> | null,
): ScoreSnapshotRow | null {
  if (!row || row.organizationId !== getOrganizationId()) return null;
  return {
    ...row,
    provenance: {
      kind: 'LEGACY_EVENT_ONLY',
      organizationId: row.organizationId,
      performanceEventIds: row.sourceEvents.map((event) => event.sourceEventId),
      concludedOutcomeEventIds: null,
    },
  };
}

const WITH_PROVENANCE = {
  components: {
    select: {
      component: true,
      configuredWeightBp: true,
      effectiveWeightBp: true,
      componentScoreCentis: true,
      sampleCount: true,
    },
    orderBy: { component: 'asc' },
  },
  sourceEvents: { select: { sourceEventId: true }, orderBy: { sourceEventId: 'asc' } },
} as const;

@Injectable()
export class ScoreSnapshotRepository {
  constructor(private readonly prisma: PrismaService) {}

  /** Writes a snapshot and its provenance in the caller's transaction. Returns its id. */
  async insert(tx: ExtendedPrismaClient, input: ScoreSnapshotInput): Promise<string> {
    const organizationId = getOrganizationId();
    if (input.organizationId !== organizationId) {
      throw RastaError.tenantMismatch(input.organizationId, [organizationId]);
    }
    assertValidScoreSnapshot(input);
    const sourceEventIds = [...input.sourceEventIds];
    // Even a flattened source list can be ambiguous: the two stores
    // enforce uniqueness separately. Never let a coincident event satisfy
    // the FK for a completion. The FK still guards missing/foreign events.
    if (sourceEventIds.length > 0) {
      const completion = await tx.performanceConcludedOutcome.findFirst({
        where: {
          organizationId,
          sourceEventId: { in: sourceEventIds },
        },
        select: { id: true },
      });
      if (completion) {
        throw RastaError.businessRule('An event-only snapshot cannot cite a concluded outcome');
      }
    }
    const id = `PSS_${ulid()}`;
    // Prisma supplies @default(now()) on create instead of using the DB default.
    // ADR-052 § 8 / D-5 require the caller's stable database transaction clock.
    const calculatedAt = await transactionNow(tx);

    await tx.performanceScoreSnapshot.create({
      data: {
        id,
        organizationId,
        formulaVersionId: input.formulaVersionId,
        formulaVersion: input.formulaVersion,
        windowStart: input.windowStart,
        windowEnd: input.windowEnd,
        calculatedAt,
        status: input.status,
        scoreCentis: input.scoreCentis,
        eligibleSampleCount: input.eligibleSampleCount,
        coverageBp: input.coverageBp,
        correlationId: input.correlationId,
      },
    });
    await tx.performanceScoreComponent.createMany({
      data: input.components.map((row) => ({
        organizationId,
        snapshotId: id,
        component: row.component,
        configuredWeightBp: row.configuredWeightBp,
        effectiveWeightBp: row.effectiveWeightBp,
        componentScoreCentis: row.componentScoreCentis,
        sampleCount: row.sampleCount,
      })),
    });
    if (sourceEventIds.length > 0) {
      await tx.performanceScoreSourceEvent.createMany({
        data: sourceEventIds.map((sourceEventId) => ({
          organizationId,
          snapshotId: id,
          sourceEventId,
        })),
      });
    }
    return id;
  }

  /** One snapshot of the caller's tenant, with its provenance, or `null`. */
  async findById(id: string): Promise<ScoreSnapshotRow | null> {
    const row = await this.prisma.client.performanceScoreSnapshot.findFirst({
      where: { id, organizationId: getOrganizationId() },
      include: WITH_PROVENANCE,
    });
    return withLegacyProvenance(row);
  }

  /**
   * The caller's tenant's most recent snapshot, or `null`.
   *
   * `(calculatedAt, id)` descending — a total order, because two snapshots in
   * one millisecond would otherwise tie.
   */
  async findLatest(): Promise<ScoreSnapshotRow | null> {
    const row = await this.prisma.client.performanceScoreSnapshot.findFirst({
      where: { organizationId: getOrganizationId() },
      orderBy: [{ calculatedAt: 'desc' }, { id: 'desc' }],
      include: WITH_PROVENANCE,
    });
    return withLegacyProvenance(row);
  }
}
