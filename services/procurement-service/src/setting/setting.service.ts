import { isDeepStrictEqual } from 'node:util';
import { Inject, Injectable } from '@nestjs/common';
import { RastaError, currentActor, getContext } from '@rasta/nest-common';
import type { AggregationSetting } from '../generated/prisma';
import { ProcurementAccess } from '../access/access';
import { PrismaService, type ExtendedPrismaClient } from '../prisma/prisma.service';
import { EventPublisher } from '../events/publisher';
import { DatabaseClock } from '../shared/clock';
import type { ClaimFence } from '../shared/idempotency';
import { isGuardRefusal, isUniqueViolation } from '../shared/prisma-errors';
import { ENV } from '../tokens';
import type { ProcurementEnv, ShortfallPolicy } from '../config/env';
import { snapshotOf } from '../demand/demand.repository';
import type { SettingSnapshot } from '../demand/demand.state-machine';
import { AggregationSettingRepository } from './setting.repository';
import type { AggregationSettingView, RecordAggregationSettingDto } from './dto';

/**
 * An organization's aggregation settings (ADR-070 § 2, plan PR 3; docs/24 Q-10, Q-119 (2), (3)).
 *
 * One setting for the whole organization, every product (Q-119 (3)), written by the roles
 * `PROCUREMENT_AGGREGATION_SETTING_ROLES` names in the organization itself — never by the platform
 * operator or the oversight role (Q-119 (2)). Each change is a new version; none is edited. A window
 * takes the version in force when it opens and keeps it (`docs/08` § 8.9): a change reaches only
 * windows opened after it. With no version, the environment defaults of Q-10 are in force — the
 * behaviour of plan PRs 1 and 2, unchanged.
 */
@Injectable()
export class AggregationSettingService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly repository: AggregationSettingRepository,
    private readonly access: ProcurementAccess,
    private readonly publisher: EventPublisher,
    private readonly clock: DatabaseClock,
    @Inject(ENV) private readonly env: ProcurementEnv,
  ) {}

  /** The settings in force for the caller organization's next windows. */
  async current(): Promise<AggregationSettingView> {
    const acting = this.access.assertSettingReader();
    return this.viewOf(await this.currentFor(acting.organizationId));
  }

  /**
   * A new version, the next after the one the caller saw (`expectedCurrentVersion`), with its
   * `AGGREGATION_SETTING_CHANGED` in the same transaction. Any other current version — another
   * writer got there first — is 409 OPTIMISTIC_LOCK_FAILED and nothing is written; so is the loser
   * of two writers that both read the same version, whichever way their transactions interleave
   * (READ COMMITTED; {@link isLostVersionRace}).
   */
  async record(
    dto: RecordAggregationSettingDto,
    fence: ClaimFence<AggregationSettingView>,
  ): Promise<AggregationSettingView> {
    const acting = this.access.assertSettingWriter();
    const actor = currentActor({ requirePlatformUserId: true });
    const correlationId = getContext().correlationId;

    try {
      return await this.prisma.transaction(async (tx) => {
        await fence.hold(tx);

        const current = await this.currentFor(acting.organizationId, tx);
        if ((current?.version ?? null) !== dto.expectedCurrentVersion) {
          throw RastaError.optimisticLockFailed('AggregationSetting', acting.organizationId);
        }

        const now = await this.clock.now(tx);
        const version = (current?.version ?? 0) + 1;
        const intended = {
          organizationId: acting.organizationId,
          version,
          windowHours: dto.windowHours,
          // JSON accepts -0, but the integer column returns 0 and deep equality distinguishes them.
          minQuantity: Object.is(dto.minQuantity, -0) ? 0 : dto.minQuantity,
          shortfallPolicy: dto.shortfallPolicy,
          recordedBy: actor.userId,
          recordedAt: now,
          correlationId,
        } satisfies AggregationSetting;
        // Keep the command independent of the insert argument, including its mutable Date.
        const recorded = await this.repository.record(tx, {
          ...intended,
          recordedAt: new Date(now),
        });
        if (!isDeepStrictEqual(recorded, intended)) {
          throw RastaError.internal('Inconsistent aggregation setting');
        }

        const view = this.viewOf(intended);
        await this.publisher.enqueue(tx, {
          eventName: 'AGGREGATION_SETTING_CHANGED',
          aggregateId: intended.organizationId,
          organizationId: intended.organizationId,
          occurredAt: now,
          payload: {
            ...view,
            organizationId: intended.organizationId,
            previousVersion: current?.version ?? null,
            recordedBy: intended.recordedBy,
          },
        });
        return fence.complete(tx, view);
      });
    } catch (error) {
      if (isLostVersionRace(error)) {
        throw RastaError.optimisticLockFailed('AggregationSetting', acting.organizationId);
      }
      throw error;
    }
  }

  /** Check permission before looking up an idempotency key. */
  assertMayRecord(): string {
    return this.access.assertSettingWriter().organizationId;
  }

  /** Recheck the writer after the claim wait and rebuild only the version this command wrote. */
  async replayRecord(
    dto: RecordAggregationSettingDto,
    stored: unknown,
  ): Promise<AggregationSettingView> {
    const { organizationId } = this.access.assertSettingWriter();
    const { userId } = currentActor({ requirePlatformUserId: true });
    const version = (dto.expectedCurrentVersion ?? 0) + 1;
    const row = await this.repository.byVersion(organizationId, version);
    if (
      !row ||
      row.organizationId !== organizationId ||
      row.recordedBy !== userId ||
      row.version !== version ||
      row.windowHours !== dto.windowHours ||
      row.minQuantity !== dto.minQuantity ||
      row.shortfallPolicy !== dto.shortfallPolicy
    ) {
      throw RastaError.internal('Aggregation setting does not match the command');
    }

    // Exact equality also requires the original UTC timestamp and excludes any private fields.
    const view = this.viewOf(row);
    if (!isDeepStrictEqual(stored, view)) {
      throw RastaError.internal('Aggregation setting response is inconsistent');
    }
    return view;
  }

  /**
   * What a window opening now in `organizationId` takes: the version in force, read in the
   * opening transaction, or the environment defaults (Q-10) when the organization has none.
   */
  async snapshotFor(tx: ExtendedPrismaClient, organizationId: string): Promise<SettingSnapshot> {
    const current = await this.currentFor(organizationId, tx);
    return current ? settingOf(current) : { ...snapshotOf(this.env), settingVersion: null };
  }

  /** Only a missing row permits defaults or version one. Check ownership before using even the version. */
  private async currentFor(
    organizationId: string,
    tx?: ExtendedPrismaClient,
  ): Promise<AggregationSetting | null> {
    const current = await this.repository.current(organizationId, tx);
    if (current !== null && current.organizationId !== organizationId) {
      throw RastaError.internal('Inconsistent aggregation setting');
    }
    return current;
  }

  private viewOf(setting: AggregationSetting | null): AggregationSettingView {
    const snapshot = setting
      ? settingOf(setting)
      : { ...snapshotOf(this.env), settingVersion: null };
    return { ...snapshot, recordedAt: setting ? setting.recordedAt.toISOString() : null };
  }
}

/**
 * The insert of version n + 1 lost to another writer's n + 1 — after this transaction read n and
 * matched `expectedCurrentVersion`, so the caller's precondition no longer holds: 409, as if the
 * other version had been read. Two refusals mean exactly that, one per order of commit:
 *
 * - the other writer committed before this insert: `aggregation_setting_guard`, a BEFORE trigger,
 *   sees n + 1 and refuses with `ck_aggregation_setting_next_version` (check_violation) — the
 *   primary key is never reached;
 * - the other writer's row was not yet committed when the guard ran: the guard sees n and passes,
 *   then the primary key waits on that row and, once it commits, is a unique violation (P2002).
 *
 * Nothing else is: the guard's other refusal (append-only) or any other check_violation stays the
 * 500 it is. The transaction rolls back either way, and the idempotency claim is released.
 */
function isLostVersionRace(error: unknown): boolean {
  return isUniqueViolation(error) || isGuardRefusal(error, 'ck_aggregation_setting_next_version');
}

function settingOf(setting: AggregationSetting): SettingSnapshot {
  return {
    windowHours: setting.windowHours,
    minQuantity: setting.minQuantity,
    shortfallPolicy: setting.shortfallPolicy as ShortfallPolicy,
    settingVersion: setting.version,
  };
}
