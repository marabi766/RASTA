import { isDeepStrictEqual } from 'node:util';
import { Injectable } from '@nestjs/common';
import { getOrganizationId, RastaError } from '@rasta/nest-common';
import { ulid } from 'ulid';
import { PrismaService, type ExtendedPrismaClient } from '../prisma/prisma.service';
import { transactionNow } from '../shared/clock';
import type { PerformanceReplay } from './performance-replay';
import { assertValidScoreSnapshot, type ScoreSnapshotInput } from './score-snapshot';

/**
 * The score-snapshot store (ADR-052 step 4).
 *
 * A snapshot is never updated or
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
    organizationId: string;
    performanceEventIds: string[];
  } & (
    | { kind: 'LEGACY_EVENT_ONLY'; concludedOutcomeEventIds: null }
    | { kind: 'PRIVATE_SNAPSHOT'; supplierId: string; concludedOutcomeEventIds: string[] }
  );
}

export interface PrivateSnapshotEvidence {
  supplierId: string;
  /** Stable internal operation identifier, never a request token. */
  replayKey: string;
  provenance: Extract<PerformanceReplay, { provenance: unknown }>['provenance'];
}

type StoredRow = Omit<ScoreSnapshotRow, 'provenance'> & {
  privateSnapshot: {
    supplierId: string;
    replayKey: string;
    sourceOutcomes: { sourceEventId: string }[];
  } | null;
};

function withProvenance(row: StoredRow | null): ScoreSnapshotRow | null {
  if (!row || row.organizationId !== getOrganizationId()) return null;
  const { privateSnapshot, ...snapshot } = row;
  const common = {
    organizationId: row.organizationId,
    performanceEventIds: row.sourceEvents.map((event) => event.sourceEventId),
  };
  return {
    ...snapshot,
    // Historical rows cannot establish even an empty set of completions.
    provenance:
      privateSnapshot === null
        ? { ...common, kind: 'LEGACY_EVENT_ONLY', concludedOutcomeEventIds: null }
        : {
            ...common,
            kind: 'PRIVATE_SNAPSHOT',
            supplierId: privateSnapshot.supplierId,
            concludedOutcomeEventIds: privateSnapshot.sourceOutcomes.map(
              (outcome) => outcome.sourceEventId,
            ),
          },
  };
}

function sameIds(left: readonly string[], right: readonly string[]): boolean {
  return isDeepStrictEqual([...left].sort(), [...right].sort());
}

function sameReplay(
  row: StoredRow,
  input: ScoreSnapshotInput,
  evidence: PrivateSnapshotEvidence,
): boolean {
  const { provenance } = evidence;
  // The trace and database clock belong to the first successful attempt.
  return (
    row.organizationId === input.organizationId &&
    row.privateSnapshot?.supplierId === evidence.supplierId &&
    row.privateSnapshot.replayKey === evidence.replayKey &&
    row.formulaVersionId === input.formulaVersionId &&
    row.formulaVersion === input.formulaVersion &&
    row.windowStart.getTime() === input.windowStart.getTime() &&
    row.windowEnd.getTime() === input.windowEnd.getTime() &&
    row.status === input.status &&
    row.scoreCentis === input.scoreCentis &&
    row.eligibleSampleCount === input.eligibleSampleCount &&
    row.coverageBp === input.coverageBp &&
    row.components.length === input.components.length &&
    row.components.every((item) =>
      isDeepStrictEqual(
        item,
        input.components.find((c) => c.component === item.component),
      ),
    ) &&
    sameIds(
      row.sourceEvents.map((e) => e.sourceEventId),
      provenance.performanceEventIds,
    ) &&
    sameIds(
      row.privateSnapshot.sourceOutcomes.map((e) => e.sourceEventId),
      provenance.concludedOutcomeEventIds,
    )
  );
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
  privateSnapshot: {
    select: {
      supplierId: true,
      replayKey: true,
      sourceOutcomes: { select: { sourceEventId: true }, orderBy: { sourceEventId: 'asc' } },
    },
  },
  sourceEvents: { select: { sourceEventId: true }, orderBy: { sourceEventId: 'asc' } },
} as const;

@Injectable()
export class ScoreSnapshotRepository {
  constructor(private readonly prisma: PrismaService) {}

  /** Writes a snapshot and its provenance in the caller's transaction. Returns its id. */
  async insert(tx: ExtendedPrismaClient, input: ScoreSnapshotInput): Promise<string> {
    return this.write(tx, input);
  }

  /** Internal snapshot command. sourceEventIds is the combined replay list.
   * The typed partition, never an id convention, chooses each FK. */
  async insertPrivate(
    tx: ExtendedPrismaClient,
    input: ScoreSnapshotInput,
    evidence: PrivateSnapshotEvidence,
  ): Promise<string> {
    if (!evidence) throw RastaError.businessRule('Private snapshot evidence is required');
    return this.write(tx, input, evidence);
  }

  private async write(
    tx: ExtendedPrismaClient,
    input: ScoreSnapshotInput,
    evidence?: PrivateSnapshotEvidence,
  ): Promise<string> {
    const organizationId = getOrganizationId();
    if (input.organizationId !== organizationId) {
      throw RastaError.tenantMismatch(input.organizationId, [organizationId]);
    }
    assertValidScoreSnapshot(input);
    if (evidence) {
      const { supplierId, replayKey, provenance } = evidence;
      if (
        provenance?.kind !== 'PRIVATE_REPLAY' ||
        provenance.organizationId !== organizationId ||
        typeof supplierId !== 'string' ||
        !supplierId.trim() ||
        typeof replayKey !== 'string' ||
        !replayKey.trim() ||
        !Array.isArray(provenance.performanceEventIds) ||
        !Array.isArray(provenance.concludedOutcomeEventIds) ||
        input.sourceEventIds.some((id) => typeof id !== 'string' || !id.trim()) ||
        !sameIds(input.sourceEventIds, [
          ...provenance.performanceEventIds,
          ...provenance.concludedOutcomeEventIds,
        ])
      ) {
        throw RastaError.businessRule('Invalid private snapshot provenance');
      }
      const supplier = await tx.supplier.findFirst({
        where: { organizationId, id: supplierId },
        select: { id: true },
      });
      if (!supplier) throw RastaError.notFound('Supplier', supplierId);
    }
    const sourceEventIds = evidence?.provenance.performanceEventIds ?? [...input.sourceEventIds];
    const outcomeIds = evidence?.provenance.concludedOutcomeEventIds ?? [];
    // Even a flattened source list can be ambiguous: the two stores
    // enforce uniqueness separately. Never let a coincident event satisfy
    // the FK for a completion. The FK still guards missing/foreign events.
    if (!evidence && sourceEventIds.length > 0) {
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

    const data = {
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
    };
    if (evidence) {
      const { supplierId, replayKey } = evidence;
      const created = await tx.performanceScorePrivateSnapshot.createMany({
        data: [{ organizationId, snapshotId: id, supplierId, replayKey }],
        skipDuplicates: true,
      });
      if (!created.count) {
        const previous = await tx.performanceScoreSnapshot.findFirst({
          where: {
            organizationId,
            privateSnapshot: { is: { organizationId, supplierId, replayKey } },
          },
          include: WITH_PROVENANCE,
        });
        if (!previous || !sameReplay(previous, input, evidence)) {
          throw RastaError.businessRule('Conflicting private snapshot replay');
        }
        return previous.id;
      }
    }
    await tx.performanceScoreSnapshot.create({ data });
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
    if (evidence && outcomeIds.length) {
      await tx.performanceScoreSourceOutcome.createMany({
        data: outcomeIds.map((sourceEventId) => ({
          organizationId,
          supplierId: evidence.supplierId,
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
    return withProvenance(row);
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
    return withProvenance(row);
  }
}
