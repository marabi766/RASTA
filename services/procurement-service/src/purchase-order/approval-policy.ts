import { isDeepStrictEqual } from 'node:util';
import { currentActor, getContext, RastaError } from '@rasta/nest-common';
import type { ProcurementAccess } from '../access/access';
import { rfqEnabled, type ProcurementEnv } from '../config/env';
import { policyCommand, policyId } from '../policy/dto';
import type { PolicyRepository } from '../policy/policy.repository';
import type { PurchaseOrderPolicies } from '../policy/policy.service';
import { RESOURCE, type PolicySnapshot } from '../policy/policy.state-machine';
import type { ExtendedPrismaClient, PrismaService } from '../prisma/prisma.service';
import type { ApprovalTerms } from './approval-terms';

interface PolicyDependencies {
  readonly access: ProcurementAccess;
  readonly env: ProcurementEnv;
  readonly prisma: Pick<PrismaService, 'client'>;
  readonly repository: Pick<PolicyRepository, 'active' | 'lock'>;
  readonly policies: Pick<PurchaseOrderPolicies, 'snapshot'>;
}

type BindPolicy = (
  tx: ExtendedPrismaClient,
  terms: Pick<ApprovalTerms, 'organizationId'>,
) => Promise<PolicySnapshot>;

/**
 * ADR-070 §6. Confirm hierarchy before opening the transaction. Bind the snapshot
 * inside withBuyerApprovalTerms and persist it with the request in that same
 * READ COMMITTED transaction. The snapshot grants no approval or issuance.
 */
export async function prepareApprovalPolicy({
  access,
  env,
  prisma,
  repository,
  policies,
}: PolicyDependencies): Promise<BindPolicy> {
  const context = getContext();
  if (context.authType !== 'USER' || !rfqEnabled(env.RASTA_PROVINCE_PROFILE))
    throw RastaError.forbidden();
  const { organizationId } = access.assertRfqIssuer();
  currentActor({ requirePlatformUserId: true });

  const before = await repository.active(prisma.client, organizationId);
  if (
    before &&
    (!policyId.safeParse(before.view.id).success ||
      !policyCommand.shape.expectedVersion.safeParse(before.policyVersion).success)
  )
    throw RastaError.internal('Invalid stored policy identity');
  const snapshot = before && (await policies.snapshot(before));

  return async (tx, terms) => {
    if (
      getContext() !== context ||
      context.organizationId !== organizationId ||
      terms.organizationId !== organizationId
    )
      throw RastaError.notFound(RESOURCE);
    if (tx === prisma.client) throw RastaError.internal('Policy binding requires a transaction');

    // Serialize even an empty slot. Re-read after the lock so a concurrent suspension
    // yields the standard missing-policy refusal and a replacement needs fresh authority.
    await repository.lock(tx, organizationId, null);
    const active = await repository.active(tx, organizationId);
    if (!active) return policies.snapshot(null);
    if (!snapshot || !isDeepStrictEqual(before, active))
      throw RastaError.optimisticLockFailed(RESOURCE, active.view.id);
    return snapshot;
  };
}
