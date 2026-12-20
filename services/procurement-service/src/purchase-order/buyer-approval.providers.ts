import type { FactoryProvider } from '@nestjs/common';
import { ERROR_CODES, purchaseOrderApprovalActionPayloadSchema } from '@rasta/contracts';
import {
  allocateStreamSeqSql,
  buildOutboxRow,
  currentActor,
  getContext,
  RastaError,
  runUnscoped,
} from '@rasta/nest-common';
import { z } from 'zod';
import { ProcurementAccess } from '../access/access';
import { PROCUREMENT_TOPIC, SERVICE_NAME, type ProcurementEnv } from '../config/env';
import { EventPublisher } from '../events/publisher';
import { PolicyRepository } from '../policy/policy.repository';
import { PurchaseOrderPolicies } from '../policy/policy.service';
import { PrismaService } from '../prisma/prisma.service';
import type { RfqKeyProvider } from '../rfq/key-provider';
import { OpeningMemberships } from '../rfq/opening-memberships.client';
import { RfqEvidenceClient } from '../rfq/rfq-evidence.client';
import { RfqRepository } from '../rfq/rfq.repository';
import type { SupplierStandingSource } from '../rfq/supplier-standing.client';
import { DatabaseClock } from '../shared/clock';
import { IdempotencyStore } from '../shared/idempotency';
import { ENV, RFQ_KEY_PROVIDER, SUPPLIER_STANDING } from '../tokens';
import { createEnqueueRequestAudit } from './approval-request-audit';
import {
  BUYER_APPROVAL_DEPENDENCIES,
  type PurchaseOrderController,
} from './purchase-order.controller';

type Dependencies = ConstructorParameters<typeof PurchaseOrderController>[0];
const request = purchaseOrderApprovalActionPayloadSchema.shape;
const statusRefusal = z.strictObject({
  action: z.literal('STATUS'),
  organizationId: request.organizationId,
  actorId: request.actorId,
  requestId: request.requestId,
  correlationId: request.correlationId,
  refusalCode: z.enum(ERROR_CODES),
});

export function createStatusRefusalAudit(
  prisma: Pick<PrismaService, 'transaction'>,
  clock: DatabaseClock,
  env: Pick<ProcurementEnv, 'SERVICE_VERSION'>,
): Dependencies['auditStatusRefusal'] {
  return async (attempt): Promise<void> => {
    try {
      const context = getContext();
      const { organizationId, requestId, correlationId } = context;
      const { userId } = currentActor({ requirePlatformUserId: true });
      if (
        !organizationId ||
        attempt.organizationId !== organizationId ||
        attempt.userId !== userId ||
        attempt.requestId !== requestId ||
        attempt.correlationId !== correlationId
      ) {
        throw RastaError.internal('Approval status caller mismatch');
      }
      // A denied lookup proves nothing about the RFQ. Keep its ID off every stream.
      const payload = statusRefusal.parse({
        action: 'STATUS',
        organizationId,
        actorId: userId,
        requestId,
        correlationId,
        refusalCode: attempt.code,
      });
      // Commit separately after the status read has unwound (ADR-070 §§6,9).
      await prisma.transaction(async (tx) => {
        const occurredAt = await clock.now(tx);
        const streamSeq = await allocateStreamSeqSql(tx, PROCUREMENT_TOPIC, organizationId);
        if (getContext() !== context) throw RastaError.internal('Approval audit context changed');
        const row = buildOutboxRow(
          {
            aggregateType: 'Organization',
            aggregateId: organizationId,
            eventName: 'PURCHASE_ORDER_APPROVAL_DENIED',
            topic: PROCUREMENT_TOPIC,
            organizationId,
            partitionKey: organizationId,
            streamKey: organizationId,
            streamSeq,
            occurredAt,
            payload,
          },
          { producer: SERVICE_NAME, producerVersion: env.SERVICE_VERSION },
        );
        await runUnscoped('outbox organizationId is the authenticated status reader', () =>
          tx.outboxMessage.create({ data: { ...row, payload: row.payload as object } }),
        );
      });
    } catch {
      throw RastaError.internal('Could not audit purchase order approval status refusal');
    }
  };
}

// Isolated composition only. Production routes and denial event registration remain gated.
export const buyerApprovalProvider = {
  provide: BUYER_APPROVAL_DEPENDENCIES,
  inject: [
    ENV,
    PrismaService,
    DatabaseClock,
    ProcurementAccess,
    RfqRepository,
    OpeningMemberships,
    RFQ_KEY_PROVIDER,
    SUPPLIER_STANDING,
    RfqEvidenceClient,
    EventPublisher,
    PolicyRepository,
    PurchaseOrderPolicies,
    IdempotencyStore,
  ],
  useFactory(
    env: ProcurementEnv,
    prisma: PrismaService,
    clock: DatabaseClock,
    access: ProcurementAccess,
    repository: RfqRepository,
    memberships: OpeningMemberships,
    keys: RfqKeyProvider,
    standing: SupplierStandingSource,
    evidence: RfqEvidenceClient,
    publisher: EventPublisher,
    policyRepository: PolicyRepository,
    policies: PurchaseOrderPolicies,
    store: IdempotencyStore,
  ): Dependencies {
    return {
      env,
      prisma,
      clock,
      access,
      repository,
      memberships,
      keys,
      standing,
      evidence,
      publisher,
      policyRepository,
      policies,
      store,
      enqueueAudit: createEnqueueRequestAudit(env),
      auditStatusRefusal: createStatusRefusalAudit(prisma, clock, env),
    };
  },
} satisfies FactoryProvider<Dependencies>;
