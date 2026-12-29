import {
  Module,
  type DynamicModule,
  type MiddlewareConsumer,
  type NestModule,
} from '@nestjs/common';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import type { Logger } from '@rasta/logging';
import {
  AllExceptionsFilter,
  AUTH_OPTIONS,
  AuthGuard,
  EXCEPTION_FILTER_LOGGER,
  InternalTokenService,
  RequestContextMiddleware,
  RolesGuard,
  StrictQueryParserInstaller,
  type TokenVerifier,
} from '@rasta/nest-common';
import { ProcurementAccess } from '../access/access';
import { SERVICE_NAME, type ProcurementEnv } from '../config/env';
import { EventPublisher } from '../events/publisher';
import { PrismaService } from '../prisma/prisma.service';
import { DatabaseClock } from '../shared/clock';
import { IdempotencyStore } from '../shared/idempotency';
import { ENV } from '../tokens';
import { POLICY_HIERARCHY_TRANSPORT, PolicyHierarchy } from './policy-hierarchy.client';
import { PolicyReadController } from './policy-read.controller';
import { PolicyWriteController } from './policy-write.controller';
import { PolicyCommands } from './policy.commands';
import { PolicyQueries } from './policy.queries';
import { PolicyRepository } from './policy.repository';
import { PurchaseOrderPolicies } from './policy.service';

interface PolicyAuthOptions {
  readonly serviceName: typeof SERVICE_NAME;
  readonly tokenVerifier: Pick<TokenVerifier, 'verifyUserToken'>;
  readonly internalTokens: InternalTokenService;
}

interface IsolatedPolicyInfrastructure {
  readonly prisma: PrismaService;
  readonly env: ProcurementEnv;
  readonly tokens: InternalTokenService;
  readonly tokenVerifier: PolicyAuthOptions['tokenVerifier'];
  readonly logger: Pick<Logger, 'debug' | 'warn' | 'error'>;
  readonly hierarchyTransport: typeof fetch;
}

/** Disposable policy execution only. ADR-070 §6 keeps these routes out of AppModule. */
@Module({
  controllers: [PolicyReadController, PolicyWriteController],
  providers: [
    StrictQueryParserInstaller,
    DatabaseClock,
    EventPublisher,
    ProcurementAccess,
    PurchaseOrderPolicies,
    PolicyCommands,
    PolicyQueries,
    PolicyRepository,
    PolicyHierarchy,
    {
      provide: IdempotencyStore,
      inject: [PrismaService, ENV, DatabaseClock],
      useFactory: (
        db: PrismaService,
        env: ProcurementEnv,
        clock: DatabaseClock,
      ): IdempotencyStore => new IdempotencyStore(db, env, clock),
    },
    { provide: APP_GUARD, useClass: AuthGuard },
    { provide: APP_GUARD, useClass: RolesGuard },
    { provide: APP_FILTER, useClass: AllExceptionsFilter },
  ],
})
export class IsolatedPolicyModule implements NestModule {
  static register(deps: IsolatedPolicyInfrastructure): DynamicModule {
    // The hierarchy client normally falls back to fetch. Never default to live I/O here.
    if (typeof deps.hierarchyTransport !== 'function')
      throw new TypeError('An isolated hierarchy transport is required');
    return {
      module: IsolatedPolicyModule,
      providers: [
        { provide: PrismaService, useValue: deps.prisma },
        { provide: ENV, useValue: deps.env },
        { provide: InternalTokenService, useFactory: (): InternalTokenService => deps.tokens },
        { provide: POLICY_HIERARCHY_TRANSPORT, useValue: deps.hierarchyTransport },
        {
          provide: AUTH_OPTIONS,
          inject: [InternalTokenService],
          useFactory: (internalTokens: InternalTokenService): PolicyAuthOptions => ({
            serviceName: SERVICE_NAME,
            tokenVerifier: deps.tokenVerifier,
            internalTokens,
          }),
        },
        { provide: EXCEPTION_FILTER_LOGGER, useValue: deps.logger },
      ],
    };
  }

  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(RequestContextMiddleware).forRoutes('*');
  }
}
