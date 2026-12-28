import { randomUUID } from 'node:crypto';
import { organizationIdSchema } from '@rasta/contracts';
import { RastaError, tryGetContext } from '@rasta/nest-common';
import { z } from 'zod';
import { SERVICE_NAME } from './config/env';
import type { PendingFixtureStore } from './reward/fixture-journal';
import { canAccessPurchaseReservation } from './reward/purchase-reservation.repository';
import { reversalIdSchema } from './reward/purchase-reversal';
import type {
  PurchaseReversalCatchUp,
  PurchaseReversalPage,
} from './settlement/purchase-reversal-catch-up';

/** Use openPendingFixtureStore on a dedicated private directory, reused across restarts. */
export type ReversalCheckpoints = Pick<PendingFixtureStore, 'read' | 'create' | 'replace'>;

const maxPageSize = 25;
const requestSchema = z.strictObject({
  organizationId: organizationIdSchema,
  limit: z.number().int().positive().max(maxPageSize).optional(),
});
const checkpoint = z.strictObject({
  kind: z.literal('purchase-reversal'),
  provinceId: z.string().min(1),
  organizationId: organizationIdSchema,
  reversalId: reversalIdSchema.nullable(),
  revision: z.uuid(),
});

/** Q-76. One bounded page per call, always under the caller's economic SYSTEM identity. */
export class LocalPurchaseReversalRunner {
  constructor(
    private readonly scanner: PurchaseReversalCatchUp,
    private readonly provinceId: string,
    private readonly checkpoints: ReversalCheckpoints,
  ) {}

  async runPage(request: unknown): Promise<PurchaseReversalPage & { checkpointed: boolean }> {
    const parsed = requestSchema.safeParse(request);
    if (!parsed.success) throw RastaError.validation([]);
    const { organizationId, limit } = parsed.data;
    const actor = tryGetContext();
    if (
      !canAccessPurchaseReservation(organizationId) ||
      !actor?.correlationId ||
      actor.userId !== undefined
    )
      throw RastaError.forbidden();

    const { raw, reversalId } = this.load(organizationId, true);
    const cursor = reversalId === null ? null : { organizationId, reversalId };
    const page = await this.scanner.runPage({ organizationId, cursor, limit });

    // Each case has already committed or rolled back. Advance past individual failures
    // and persist null at the end so the next call revisits them from the newest case.
    const next = this.encode(organizationId, page.nextCursor?.reversalId ?? null);
    let checkpointed: boolean;
    try {
      checkpointed = this.checkpoints.replace(organizationId, raw, next);
    } catch {
      throw RastaError.upstreamUnavailable(SERVICE_NAME);
    }
    // Report a competing advance separately from a storage failure.
    if (!checkpointed && this.load(organizationId, false).raw === raw)
      throw RastaError.upstreamUnavailable(SERVICE_NAME);
    return { ...page, checkpointed };
  }

  private load(
    organizationId: string,
    initialize: boolean,
  ): { raw: string; reversalId: string | null } {
    try {
      let raw = this.checkpoints.read(organizationId);
      if (raw === null && initialize) {
        // Conditional creation also rules out an unreadable store or existing posting history.
        this.checkpoints.create(organizationId, this.encode(organizationId, null), {
          purchases: true,
          issuances: true,
        });
        raw = this.checkpoints.read(organizationId);
      }
      if (raw !== null) {
        const saved = checkpoint.parse(JSON.parse(raw));
        if (saved.organizationId === organizationId && saved.provinceId === this.provinceId)
          return { raw, reversalId: saved.reversalId };
      }
    } catch {
      // Never expose stored content or silently reset a malformed checkpoint.
    }
    throw RastaError.upstreamUnavailable(SERVICE_NAME);
  }

  private encode(organizationId: string, reversalId: string | null): string {
    // A fresh revision fences off slow replays even when two sweeps end at null.
    return JSON.stringify({
      kind: 'purchase-reversal',
      provinceId: this.provinceId,
      organizationId,
      reversalId,
      revision: randomUUID(),
    });
  }
}
