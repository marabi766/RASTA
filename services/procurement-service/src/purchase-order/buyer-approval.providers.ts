import type { FactoryProvider } from '@nestjs/common';
import { ProcurementAccess } from '../access/access';
import type { ProcurementEnv } from '../config/env';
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

// Isolated command composition only (ADR-070 §6).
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
    };
  },
} satisfies FactoryProvider<Dependencies>;
