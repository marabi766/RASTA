import { Inject, Injectable } from '@nestjs/common';
import { RastaError, getContext, getOrganizationId } from '@rasta/nest-common';
import { assertActingAsSupplier } from '../access/access';
import type { SupplierEnv } from '../config/env';
import { assertSuppliersEnabled } from '../config/province-profile';
import { PrismaService, type ExtendedPrismaClient } from '../prisma/prisma.service';
import { transactionNow } from '../shared/clock';
import { ENV } from '../tokens';
import { ConcludedOutcomeRepository } from './concluded-outcome.repository';
import { formulaDraftProblems } from './formula';
import { PerformanceFormulaRepository } from './formula.repository';
import { PerformanceEventRepository } from './performance-event.repository';
import { replayPerformance, type PerformanceReplay } from './performance-replay';

export type OwnPerformance =
  | PerformanceReplay
  | { status: 'UNAVAILABLE'; reason: 'NO_ACTIVE_FORMULA' | 'INCOMPATIBLE_FORMULA' };

/** Only a valid replay carries observations and the thresholds from the same transaction. */
export type UnavailablePerformance = Extract<OwnPerformance, { status: 'UNAVAILABLE' }>;

/**
 * ADR-052 §§9,12,16. Read-only owner preview, never publication. A legacy
 * snapshot cannot establish which ORDER_COMPLETED rows contributed because
 * its source links target only performance_event.
 */
@Injectable()
export class PerformanceReadService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly formulas: PerformanceFormulaRepository,
    private readonly outcomes: ConcludedOutcomeRepository,
    private readonly events: PerformanceEventRepository,
    @Inject(ENV) private readonly env: Pick<SupplierEnv, 'RASTA_PROVINCE_PROFILE'>,
  ) {}

  async readOwn(supplierId: string): Promise<OwnPerformance> {
    assertSuppliersEnabled(this.env.RASTA_PROVINCE_PROFILE);
    const context = getContext();
    if (context.authType !== 'USER' || !context.userId)
      throw RastaError.forbidden('A supplier user is required');
    const organizationId = getOrganizationId();
    assertActingAsSupplier({ id: supplierId, organizationId });

    return this.prisma.client.$transaction(
      async (client): Promise<OwnPerformance> => {
        const tx = client as ExtendedPrismaClient;
        const supplier = await tx.supplier.findFirst({
          where: { id: supplierId, organizationId },
          select: { id: true, organizationId: true },
        });
        if (!supplier || supplier.id !== supplierId || supplier.organizationId !== organizationId) {
          throw RastaError.notFound('Supplier', supplierId);
        }

        const formula = await this.formulas.findActive(tx);
        if (!formula || formula.status !== 'ACTIVE')
          return { status: 'UNAVAILABLE', reason: 'NO_ACTIVE_FORMULA' };
        const windowEnd = await transactionNow(tx);
        const windowStart = new Date(windowEnd);
        windowStart.setUTCDate(windowStart.getUTCDate() - formula.windowDays);
        if (
          !formula.id.trim() ||
          !Number.isSafeInteger(formula.formulaVersion) ||
          formula.formulaVersion < 1 ||
          !formula.activatedBy?.trim() ||
          !formula.activatedAt ||
          !Number.isFinite(formula.activatedAt.getTime()) ||
          formula.activatedAt > windowEnd ||
          formula.retiredAt !== null ||
          formula.retiredBy !== null ||
          !Number.isFinite(windowStart.getTime()) ||
          formulaDraftProblems({
            ...formula,
            ratingMapping: {
              scaleMin: formula.ratingScaleMin,
              scaleMax: formula.ratingScaleMax,
              minScoreCentis: formula.ratingMinScoreCentis,
              maxScoreCentis: formula.ratingMaxScoreCentis,
            },
          }).length
        )
          return { status: 'UNAVAILABLE', reason: 'INCOMPATIBLE_FORMULA' };

        const completions = await this.outcomes.listInWindow(windowStart, windowEnd, tx);
        const events = await this.events.listInWindow(windowStart, windowEnd, tx);
        return replayPerformance(
          organizationId,
          formula,
          windowStart,
          windowEnd,
          completions,
          events,
        );
      },
      { isolationLevel: 'RepeatableRead' },
    );
  }
}
