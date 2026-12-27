import type { FactoryProvider } from '@nestjs/common';
import { ProcurementAccess } from '../access/access';
import type { ProcurementEnv } from '../config/env';
import { PrismaService } from '../prisma/prisma.service';
import type { RfqKeyProvider } from '../rfq/key-provider';
import { OpeningMemberships } from '../rfq/opening-memberships.client';
import { DatabaseClock } from '../shared/clock';
import { ENV, RFQ_KEY_PROVIDER } from '../tokens';
import { APPROVAL_OBSERVATIONS, type ApprovalObservationRepository } from './approval-observation';
import { createApprovalObservationRepository } from './approval-observation.repository';
import { createApprovalRefusalAudit } from './approval-refusal-audit';
import type { ApproverInboxDependencies } from './approver-inbox';
import { APPROVER_INBOX_DEPENDENCIES } from './approver-inbox.controller';

// ADR-070 §6. The enabled RFQ profile binds reads and their refusal audit together.
export const approverInboxProvider = {
  provide: APPROVER_INBOX_DEPENDENCIES,
  inject: [
    ENV,
    PrismaService,
    DatabaseClock,
    ProcurementAccess,
    OpeningMemberships,
    RFQ_KEY_PROVIDER,
  ],
  useFactory(
    env: ProcurementEnv,
    prisma: PrismaService,
    clock: DatabaseClock,
    access: ProcurementAccess,
    memberships: OpeningMemberships,
    keys: RfqKeyProvider,
  ): ApproverInboxDependencies {
    const { auditInboxRefusal } = createApprovalRefusalAudit({ prisma, clock, env });
    return { env, prisma, clock, access, memberships, keys, auditInboxRefusal };
  },
} satisfies FactoryProvider<ApproverInboxDependencies>;

// Only the isolated HTTP fixtures register observation storage.
export const approvalObservationProvider = {
  provide: APPROVAL_OBSERVATIONS,
  inject: [PrismaService],
  useFactory: createApprovalObservationRepository,
} satisfies FactoryProvider<ApprovalObservationRepository>;
