import { getContext, RastaError } from '@rasta/nest-common';
import type { ExtendedPrismaClient } from '../prisma/prisma.service';
import { completedTargetToken, hashRequest } from '../shared/idempotency';
import { ApprovalCommand, type ApprovalDependencies } from './approval-command';

const missing = (): RastaError => RastaError.notFound('PurchaseOrderApproval');

/**
 * Use the decision's canonical request, original endpoint and confidential replay
 * projection. This store has no claim path. Even a missing or expired key can
 * never invoke the transition callback or take over an in-flight decision.
 */
function receiptOnly(
  { prisma, clock }: ApprovalDependencies,
  approvalId: string,
): ApprovalDependencies['store'] {
  return {
    async execute(endpoint, { key, replayDeadlineMs }, body, status, _work, projection, hasher) {
      const { organizationId, authType, userId } = getContext();
      if (authType !== 'USER' || !organizationId || typeof projection === 'function')
        throw missing();

      const checkWindow = async (tx: ExtendedPrismaClient): Promise<Date> => {
        const now = await clock.now(tx);
        if (replayDeadlineMs !== undefined && !(now.getTime() <= replayDeadlineMs))
          throw new RastaError(
            'REPLAY_WINDOW_CLOSED',
            'The time allowed for this request has passed',
          );
        return now;
      };

      // The key belongs to the signed authority, which may differ from the buyer.
      const row = await prisma.transaction(async (tx) => {
        const now = await checkWindow(tx);
        return tx.idempotencyKey
          .findFirst({
            where: {
              organizationId,
              endpoint,
              key,
              state: 'COMPLETED',
              responseStatus: status,
              claimToken: completedTargetToken(organizationId, endpoint, key, approvalId),
              expiresAt: { gt: now },
            },
            select: { requestHash: true, responseBody: true, expiresAt: true },
          })
          .catch(() => {
            throw RastaError.internal('Could not read approval decision receipt');
          });
      });
      if (!row) throw missing();
      // Same signed-caller envelope as IdempotencyStore.hash.
      const matches = hasher
        ? hasher.matches(row.requestHash, body)
        : row.requestHash === hashRequest({ caller: userId ?? null, body });
      if (!matches) throw missing();

      // Rechecks the exact receipt and live authority at the observed step
      // under the same locks as a replay, even after the round advanced.
      const result = await projection.project(row.responseBody, approvalId);
      if (!(row.expiresAt > (await prisma.transaction(checkWindow)))) throw missing();
      return { result, executed: false };
    },
  };
}

export function recoverApprovalDecision(
  deps: ApprovalDependencies,
  ...[target, input, request]: Parameters<ApprovalCommand['execute']>
): ReturnType<ApprovalCommand['execute']> {
  const recovery = new ApprovalCommand({ ...deps, store: receiptOnly(deps, target.id) });
  return recovery.execute(target, input, request);
}
