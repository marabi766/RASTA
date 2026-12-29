import {
  Module,
  type DynamicModule,
  type MiddlewareConsumer,
  type NestModule,
} from '@nestjs/common';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import {
  AllExceptionsFilter,
  AUTH_OPTIONS,
  AuthGuard,
  EXCEPTION_FILTER_LOGGER,
  RequestContextMiddleware,
  RolesGuard,
} from '@rasta/nest-common';
import { ApprovalDecisionController } from './approval-decision.controller';
import { approvalDecisionProviders } from './approval-decision.providers';
import { BuyerApprovalStatusController } from './approval-status.controller';
import { approvalStatusProvider } from './approval-status.providers';
import {
  ApproverInboxReadController,
  ApprovalObservationController,
} from './approver-inbox.controller';
import { approverInboxProvider } from './approver-inbox.providers';
import { buyerApprovalProvider } from './buyer-approval.providers';
import { PurchaseOrderController } from './purchase-order.controller';

const infrastructure = [...buyerApprovalProvider.inject, AUTH_OPTIONS, EXCEPTION_FILTER_LOGGER];

/** Isolated execution only. Keep commands out of AppModule pending ADR-070 §6 storage approval. */
@Module({
  controllers: [
    BuyerApprovalStatusController,
    PurchaseOrderController,
    ApproverInboxReadController,
    ApprovalObservationController,
    ApprovalDecisionController,
  ],
  providers: [
    approvalStatusProvider,
    buyerApprovalProvider,
    approverInboxProvider,
    // One observation repository for both the signed observation and the decision target.
    // The command issues the PO inside its decision transaction.
    ...approvalDecisionProviders,
    { provide: APP_GUARD, useClass: AuthGuard },
    { provide: APP_GUARD, useClass: RolesGuard },
    { provide: APP_FILTER, useClass: AllExceptionsFilter },
  ],
})
export class IsolatedApprovalModule implements NestModule {
  static register(resolve: (token: (typeof infrastructure)[number]) => unknown): DynamicModule {
    return {
      module: IsolatedApprovalModule,
      providers: infrastructure.map((provide) => ({ provide, useValue: resolve(provide) })),
    };
  }

  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(RequestContextMiddleware).forRoutes('*');
  }
}
