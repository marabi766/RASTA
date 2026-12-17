import { currentActor, RastaError } from '@rasta/nest-common';
import { rfqEnabled } from '../config/env';
import type { ExtendedPrismaClient, PrismaService } from '../prisma/prisma.service';
import type { OpeningMemberships } from '../rfq/opening-memberships.client';
import { openingId } from '../rfq/opening.dto';
import type { RfqRepository } from '../rfq/rfq.repository';
import { bindSelection, type SelectionBinding } from './selection';

type BuyerSelectionDependencies = Parameters<typeof bindSelection>[1] & {
  readonly prisma: Pick<PrismaService, 'transaction'>;
  readonly repository: Pick<RfqRepository, 'findRfq' | 'lockRfq'>;
  readonly memberships: Pick<OpeningMemberships, 'read'>;
};

/**
 * ADR-070 §6. Only the RFQ id and choice come from the buyer. Consume the binding
 * under the same RFQ lock. It is neither an approval nor a reusable credential.
 */
export async function withBuyerSelection<T>(
  deps: BuyerSelectionDependencies,
  rfqId: string,
  command: unknown,
  consume: (tx: ExtendedPrismaClient, binding: SelectionBinding) => Promise<T>,
): Promise<T> {
  const { access, env, memberships, prisma, repository } = deps;
  if (!rfqEnabled(env.RASTA_PROVINCE_PROFILE)) throw RastaError.forbidden('RFQ is disabled');
  access.assertProcurementEnabled();
  const caller = access.assertRfqCaller();
  const { userId } = currentActor({ requirePlatformUserId: true });
  if (!openingId.safeParse(rfqId).success) throw RastaError.validation([]);

  // Preserve the buyer's 404 for foreign RFQs before checking command roles.
  const rfq = await repository.findRfq(rfqId);
  if (!rfq || rfq.id !== rfqId || rfq.organizationId !== caller.organizationId)
    throw RastaError.notFound('Rfq');
  access.assertRfqBuyerRole(caller, 'command');

  // Keep the identity call outside the lock. bindSelection checks freshness
  // against the database clock after locking and again after verifying evidence.
  const live = await memberships.read(userId).catch(() => {
    throw RastaError.upstreamUnavailable('identity-service');
  });
  const roles = live.memberships.find((m) => m.organizationId === caller.organizationId)?.roles;
  access.assertRfqBuyerRole(
    { organizationId: caller.organizationId, roles: roles ?? [] },
    'command',
  );

  return prisma.transaction(async (tx) => {
    const binding = await bindSelection(tx, deps, rfqId, { live }, command);
    return consume(tx, binding);
  });
}
