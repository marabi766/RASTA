import { VersioningType, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import type { Logger } from '@rasta/logging';
import { AllExceptionsFilter, RolesGuard, runWithContext } from '@rasta/nest-common';
import type { NextFunction, Request, Response } from 'express';
import request from 'supertest';
import { SettlementController } from './settlement.controller';
import { SettlementService } from './settlement.service';

const settlementId = 'STL_' + 'A'.repeat(26);
const returnId = 'RET_' + 'B'.repeat(26);
const path = `/v1/settlements/${settlementId}/returns/${returnId}`;

describe('return reversal HTTP boundary with synthetic authenticated context', () => {
  let app: INestApplication;
  let roles: string[];
  const read = jest.fn().mockResolvedValue({ outcome: { status: 'PENDING' } });
  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [SettlementController],
      providers: [{ provide: SettlementService, useValue: { returnReversal: read } }, RolesGuard],
    })
      .useMocker(() => ({}))
      .compile();
    app = moduleRef.createNestApplication();
    app.enableVersioning({ type: VersioningType.URI });
    app.use((_req: Request, _res: Response, next: NextFunction) =>
      runWithContext(
        {
          correlationId: 'COR_1',
          requestId: 'REQ_1',
          startedAt: Date.now(),
          authType: 'USER',
          userId: 'user',
          organizationId: 'payer',
          organizationIds: ['payer'],
          roles,
        },
        next,
      ),
    );
    app.useGlobalGuards(app.get(RolesGuard));
    app.useGlobalFilters(
      new AllExceptionsFilter({
        error: jest.fn(),
        warn: jest.fn(),
        debug: jest.fn(),
      } as unknown as Logger),
    );
    await app.init();
  });
  afterAll(async () => {
    await app?.close();
  });
  beforeEach(() => {
    read.mockClear();
    roles = ['ORGANIZATION_ADMIN'];
  });
  it.each(['ORGANIZATION_ADMIN', 'UNION_ADMIN', 'SYSTEM_ADMIN'])(
    'scopes %s to the acting payer',
    async (role) => {
      roles = [role];
      await request(app.getHttpServer())
        .get(path + '?organizationId=other')
        .expect(200, { outcome: { status: 'PENDING' } });
      expect(read).toHaveBeenCalledWith('payer', settlementId, returnId);
    },
  );
  it.each([['PROCUREMENT_USER'], ['SUPPLIER'], ['SYSTEM_ADMIN', 'AUDITOR']])(
    'denies %s without a service read',
    async (...denied) => {
      roles = denied;
      await request(app.getHttpServer()).get(path).expect(403);
      expect(read).not.toHaveBeenCalled();
    },
  );
  it.each([settlementId, returnId])('validates %s before the service read', async (id) => {
    await request(app.getHttpServer()).get(path.replace(id, 'invalid')).expect(400);
    expect(read).not.toHaveBeenCalled();
  });
});
