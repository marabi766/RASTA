import type { FactoryProvider } from '@nestjs/common';
import { ProcurementAccess } from '../access/access';
import type { ProcurementEnv } from '../config/env';
import { PrismaService } from '../prisma/prisma.service';
import type { RfqKeyProvider } from '../rfq/key-provider';
import { OpeningMemberships } from '../rfq/opening-memberships.client';
import { RfqEvidenceClient } from '../rfq/rfq-evidence.client';
import { RfqRepository } from '../rfq/rfq.repository';
import type { SupplierStandingSource } from '../rfq/supplier-standing.client';
import { DatabaseClock } from '../shared/clock';
import { IdempotencyStore } from '../shared/idempotency';
import { ENV, RFQ_KEY_PROVIDER, SUPPLIER_STANDING } from '../tokens';
import {
  APPROVAL_DEPENDENCIES,
  ApprovalCommand,
  type ApprovalDependencies,
} from './approval-command';
import { createIssuePurchaseOrder } from './issue-purchase-order';
import { createEnqueueDecisionAudit } from './approval-decision-audit';
import { createPrepareApprovalDecision } from './approval-decision-prepare';
import { createRecordApprovalDecision } from './approval-decision-store';
import { createResolveApprovalDecisionTarget } from './approval-decision-target';
import {
  APPROVAL_DECISION_TARGET,
  type ResolveApprovalDecisionTarget,
} from './approval-decision.controller';
import { APPROVAL_OBSERVATIONS, type ApprovalObservationRepository } from './approval-observation';
import { createApprovalObservationRepository } from './approval-observation.repository';
import { createApprovalRefusalAudit } from './approval-refusal-audit';

const observations = {
  provide: APPROVAL_OBSERVATIONS,
  inject: [PrismaService],
  useFactory: (prisma: PrismaService): ApprovalObservationRepository =>
    createApprovalObservationRepository(prisma),
} satisfies FactoryProvider<ApprovalObservationRepository>;

const target = {
  provide: APPROVAL_DECISION_TARGET,
  inject: [APPROVAL_OBSERVATIONS],
  useFactory: (repository: ApprovalObservationRepository): ResolveApprovalDecisionTarget =>
    createResolveApprovalDecisionTarget(repository.read),
} satisfies FactoryProvider<ResolveApprovalDecisionTarget>;

const dependencies = {
  provide: APPROVAL_DEPENDENCIES,
  inject: [
    ENV,
    PrismaService,
    DatabaseClock,
    ProcurementAccess,
    OpeningMemberships,
    IdempotencyStore,
    RfqRepository,
    RFQ_KEY_PROVIDER,
    RfqEvidenceClient,
    SUPPLIER_STANDING,
  ],
  useFactory(
    env: ProcurementEnv,
    prisma: PrismaService,
    clock: DatabaseClock,
    access: ProcurementAccess,
    memberships: OpeningMemberships,
    store: IdempotencyStore,
    repository: RfqRepository,
    keys: RfqKeyProvider,
    evidence: RfqEvidenceClient,
    standing: SupplierStandingSource,
  ): ApprovalDependencies {
    const shared = { env, prisma, clock, access, memberships };
    return {
      ...shared,
      store,
      prepare: createPrepareApprovalDecision({ ...shared, repository, keys, evidence, standing }),
      issue: createIssuePurchaseOrder(env),
      record: createRecordApprovalDecision(),
      enqueueAudit: createEnqueueDecisionAudit(env),
      auditRefusal: createApprovalRefusalAudit(shared).auditRefusal,
    };
  },
} satisfies FactoryProvider<ApprovalDependencies>;

// Isolated composition only. Durable observations, decision history and guarded
// request transitions are prerequisites for exposing the controller (ADR-070).
export const approvalDecisionProviders = [observations, target, dependencies, ApprovalCommand];
