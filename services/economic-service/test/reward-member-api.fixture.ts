import 'reflect-metadata';
import { VersioningType } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { AUTH_OPTIONS, AuthGuard, RequestContextMiddleware, RolesGuard } from '@rasta/nest-common';
import request from 'supertest';
import { RewardController } from '../src/reward/reward.controller';
import { RewardService } from '../src/reward/reward.service';

type Subject = 'buyer' | 'foreign';

/** Identical user ID in two tenants. Only the test token verifier supplies membership. */
export async function openRewardMemberApi(
  rewards: RewardService,
  { buyer, foreign, userId }: { buyer: string; foreign: string; userId: string },
): Promise<{ me: (subject: Subject) => Promise<unknown>; close: () => Promise<void> }> {
  const tokenVerifier = {
    verifyUserToken: async (sub: string) => {
      if (sub !== 'buyer' && sub !== 'foreign') throw new Error('unknown test identity');
      const organizationId = sub === 'buyer' ? buyer : foreign;
      return {
        sub,
        rastaUserId: userId,
        organizationId,
        organizationIds: [organizationId],
        organizationRoles: [organizationId + ':DRIVER'],
        roles: [],
        username: 'test',
        expiresAt: Date.now() + 60_000,
      };
    },
  };
  const module = await Test.createTestingModule({
    controllers: [RewardController],
    providers: [
      { provide: RewardService, useValue: rewards },
      { provide: AUTH_OPTIONS, useValue: { serviceName: 'economic-service', tokenVerifier } },
      { provide: APP_GUARD, useClass: AuthGuard },
      { provide: APP_GUARD, useClass: RolesGuard },
    ],
  })
    .useMocker(() => ({}))
    .compile();
  const app = module.createNestApplication({ logger: false });
  app.enableVersioning({ type: VersioningType.URI });
  const context = new RequestContextMiddleware();
  app.use(context.use.bind(context));
  await app.init();
  return {
    async me(subject: Subject): Promise<unknown> {
      const response = await request(app.getHttpServer())
        .get('/v1/rewards/me')
        .set('Authorization', 'Bearer ' + subject)
        .expect(200);
      return response.body;
    },
    close: () => app.close(),
  };
}
