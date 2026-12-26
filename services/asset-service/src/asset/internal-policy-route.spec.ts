import { VersioningType, type INestApplication } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import type { OperationObject } from '@nestjs/swagger/dist/interfaces/open-api-spec.interface';
import type { Logger } from '@rasta/logging';
import {
  ALLOW_SERVICE_KEY,
  AUTH_OPTIONS,
  AllExceptionsFilter,
  AuthGuard,
  RequestContextMiddleware,
  RolesGuard,
  type ServiceClaims,
  type UserClaims,
} from '@rasta/nest-common';
import request from 'supertest';
import { InsuranceService } from '../insurance/insurance.service';
import { TRANSFER_INSURANCE_POLICY } from '../insurance/ownership';
import {
  InsurancePolicyStandingService,
  notificationPolicyStandingSchema,
} from '../insurance/policy-standing';
import { AssetSnapshotService } from './asset-snapshot';
import { AssetRepository } from './asset.repository';
import type { AssetService } from './asset.service';
import { AssetInternalController, TransferRecordService } from './transfer-record';

/** Exercise both callers through the real guards. Only token verification and storage are stubbed. */
describe('GET /v1/internal/assets/{assetId}/insurance-policies/{policyId}', () => {
  const path = '/v1/internal/assets/{assetId}/insurance-policies/{policyId}';
  const assetId = 'AST-SAMPLE';
  const policyId = `INS_${'0'.repeat(26)}`;
  const fleetPath = `/v1/internal/assets/${assetId}/insurance-policies/${policyId}`;
  const notificationPath = `${fleetPath}/notification-standing`;
  const organizationId = 'ORG-A';
  const serviceHeader = { 'x-internal-token': 'synthetic' };
  const claims: ServiceClaims = {
    callerService: 'notification-service',
    targetService: 'asset-service',
    purpose: 'SERVICE',
    organizationId,
    expiresAt: Number.MAX_SAFE_INTEGER,
  };
  const profile: { provinceId: string; modules: 'insurance'[] } = {
    provinceId: 'test',
    modules: ['insurance'],
  };
  const verify = jest.fn();
  const read = jest.fn();
  const repository = { client: { $queryRaw: read } } as unknown as AssetRepository;
  let app: INestApplication;
  let operation: OperationObject | undefined;
  let notificationOperation: OperationObject | undefined;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [AssetInternalController],
      providers: [
        { provide: TransferRecordService, useValue: {} },
        { provide: AssetSnapshotService, useValue: {} },
        InsurancePolicyStandingService,
        { provide: AssetRepository, useValue: repository },
        {
          provide: InsuranceService,
          useValue: new InsuranceService(repository, {} as AssetService, 30, profile),
        },
        {
          provide: TRANSFER_INSURANCE_POLICY,
          useValue: { coveragesFollowingVehicle: ['THIRD_PARTY'] },
        },
        {
          provide: AUTH_OPTIONS,
          useValue: {
            serviceName: 'asset-service',
            internalTokens: { verify },
            tokenVerifier: {
              verifyUserToken: async (): Promise<UserClaims> => ({
                sub: 'USR-ADMIN',
                organizationIds: [organizationId],
                organizationId,
                roles: [],
                organizationRoles: [`${organizationId}:ORGANIZATION_ADMIN`],
                expiresAt: Number.MAX_SAFE_INTEGER,
              }),
            },
          },
        },
        { provide: APP_GUARD, useClass: AuthGuard },
        { provide: APP_GUARD, useClass: RolesGuard },
      ],
    }).compile();
    app = moduleRef.createNestApplication();
    app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1' });
    const middleware = new RequestContextMiddleware();
    app.use(middleware.use.bind(middleware));
    app.useGlobalFilters(
      new AllExceptionsFilter({
        debug: jest.fn(),
        info: jest.fn(),
        warn: jest.fn(),
        error: jest.fn(),
      } as unknown as Logger),
    );
    await app.init();
    const document = SwaggerModule.createDocument(
      app,
      new DocumentBuilder().setTitle('Rasta — Asset Service').setVersion('test').build(),
    );
    operation = document.paths[path]?.get;
    notificationOperation = document.paths[`${path}/notification-standing`]?.get;
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    profile.modules = ['insurance'];
    verify.mockReset().mockResolvedValue(claims);
    read.mockReset().mockResolvedValue([]);
  });

  it('is in the served document, with both ids as path parameters', () => {
    expect(operation).toBeDefined();
    expect(operation?.parameters).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ in: 'path', name: 'assetId' }),
        expect.objectContaining({ in: 'path', name: 'policyId' }),
      ]),
    );
    expect(operation?.parameters).toHaveLength(2);
  });

  it('documents the answers it gives: 200, 403 for anyone but fleet-service, 404', () => {
    expect(Object.keys(operation!.responses).sort()).toEqual(['200', '403', '404']);
    expect(operation!.description).toMatch(/fleet-service/);
    expect(operation!.description).toMatch(/counts: true/);
  });

  it('is allowed to fleet-service only', () => {
    const handler = AssetInternalController.prototype.insurancePolicy;
    expect(Reflect.getMetadata(ALLOW_SERVICE_KEY, handler)).toEqual(['fleet-service']);
  });

  it('still returns the full dispatch window to fleet-service on the original route', async () => {
    const validFrom = new Date('2026-03-01T00:00:00Z');
    const validTo = new Date('2027-03-01T00:00:00Z');
    verify.mockResolvedValueOnce({ ...claims, callerService: 'fleet-service' });
    read.mockResolvedValueOnce([
      {
        organization_id: organizationId,
        policy_id: policyId,
        asset_generation: 1,
        policy_generation: 1,
        status: 'ACTIVE',
        coverage: 'COMPREHENSIVE',
        valid_from: validFrom,
        valid_to: validTo,
        policy_deleted_at: null,
      },
    ]);
    await request(app.getHttpServer()).get(fleetPath).set(serviceHeader).expect(200, {
      transferred: false,
      counts: true,
      organizationId,
      assetId,
      policyId,
      ownershipGeneration: 1,
      coverage: 'COMPREHENSIVE',
      validFrom: validFrom.toISOString(),
      validUntil: validTo.toISOString(),
    });
  });

  it('documents a separate, notification-only read with two closed response shapes', () => {
    const handler = AssetInternalController.prototype.notificationStanding;
    expect(Reflect.getMetadata(ALLOW_SERVICE_KEY, handler)).toEqual(['notification-service']);
    expect(Object.keys(notificationOperation!.responses).sort()).toEqual([
      '200',
      '400',
      '401',
      '403',
    ]);
    const success = notificationOperation!.responses[200];
    if (!success || !('content' in success)) throw new Error('Missing notification response');
    expect(success.content?.['application/json']?.schema).toMatchObject({
      oneOf: [
        {
          additionalProperties: false,
          required: ['transferred', 'counts'],
          properties: { transferred: { enum: [false] }, counts: { enum: [false] } },
        },
        {
          additionalProperties: false,
          required: [
            'transferred',
            'counts',
            'organizationId',
            'assetId',
            'policyId',
            'ownershipGeneration',
          ],
          properties: {
            transferred: { enum: [false] },
            counts: { enum: [true] },
            policyId: { pattern: '^INS_[0-9A-HJKMNP-TV-Z]{26}$' },
            ownershipGeneration: { type: 'integer', minimum: 0 },
          },
        },
      ],
    });
  });

  it('uses the signed tenant and current asset generation, without disclosing policy details', async () => {
    read.mockResolvedValueOnce([
      { coverage: 'THIRD_PARTY', asset_generation: 2, policy_generation: 0 },
    ]);
    const response = await request(app.getHttpServer())
      .get(notificationPath)
      .set(serviceHeader)
      .expect('Cache-Control', 'no-store')
      .expect(200);
    expect(verify).toHaveBeenCalledWith('synthetic', 'asset-service');
    expect(read).toHaveBeenCalledWith(
      expect.any(Array),
      organizationId,
      assetId,
      policyId,
      expect.any(Date),
    );
    expect(notificationPolicyStandingSchema.parse(response.body)).toEqual({
      transferred: false,
      counts: true,
      organizationId,
      assetId,
      policyId,
      ownershipGeneration: 2,
    });
  });

  it('returns the same bare denial for a missing tenant match and a policy that no longer follows', async () => {
    read
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        { coverage: 'COMPREHENSIVE', asset_generation: 2, policy_generation: 0 },
      ]);
    for (const tenant of ['ORG-B', organizationId]) {
      verify.mockResolvedValueOnce({ ...claims, organizationId: tenant });
      await request(app.getHttpServer())
        .get(notificationPath)
        .set(serviceHeader)
        .expect(200, { transferred: false, counts: false });
    }
    expect(read).toHaveBeenNthCalledWith(
      1,
      expect.any(Array),
      'ORG-B',
      assetId,
      policyId,
      expect.any(Date),
    );
  });

  it('blocks disabled insurance before reading any policy', async () => {
    profile.modules = [];
    await request(app.getHttpServer()).get(notificationPath).set(serviceHeader).expect(403);
    expect(read).not.toHaveBeenCalled();
  });

  it('refuses malformed, missing, header-only and conflicting tenant claims before reading', async () => {
    verify.mockResolvedValueOnce({ ...claims, organizationId: 'invalid' });
    await request(app.getHttpServer()).get(notificationPath).set(serviceHeader).expect(403);
    verify
      .mockResolvedValueOnce({ ...claims, organizationId: undefined })
      .mockResolvedValueOnce({ ...claims, organizationId: undefined });
    await request(app.getHttpServer()).get(notificationPath).set(serviceHeader).expect(403);
    for (const header of [organizationId, 'ORG-B']) {
      await request(app.getHttpServer())
        .get(notificationPath)
        .set(serviceHeader)
        .set('x-organization-id', header)
        .expect(403);
    }
    expect(read).not.toHaveBeenCalled();
  });

  it('refuses anonymous requests, relays and user tokens including an admin with an internal hop', async () => {
    await request(app.getHttpServer()).get(notificationPath).expect(401);
    verify.mockResolvedValueOnce({ ...claims, purpose: 'RELAY' });
    await request(app.getHttpServer()).get(notificationPath).set(serviceHeader).expect(401);
    await request(app.getHttpServer())
      .get(notificationPath)
      .set(serviceHeader)
      .set('Authorization', 'Bearer synthetic')
      .expect(403);
    expect(read).not.toHaveBeenCalled();
  });

  it('keeps fleet and notification access separate', async () => {
    await request(app.getHttpServer()).get(fleetPath).set(serviceHeader).expect(403);
    for (const callerService of ['fleet-service', 'maintenance-service']) {
      verify.mockResolvedValueOnce({ ...claims, callerService });
      await request(app.getHttpServer()).get(notificationPath).set(serviceHeader).expect(403);
    }
    expect(read).not.toHaveBeenCalled();
  });

  it('does not turn a failed authority read into a standing decision or leak storage details', async () => {
    read.mockRejectedValueOnce(new Error('synthetic private data'));
    const response = await request(app.getHttpServer())
      .get(notificationPath)
      .set(serviceHeader)
      .expect(500);
    expect(response.body).not.toHaveProperty('counts');
    expect(response.text).not.toContain('synthetic private data');
  });

  it.each([
    notificationPath.replace(assetId, 'ORG-A'),
    notificationPath.replace(policyId, 'INS-X'),
  ])('rejects malformed identifiers before reading %s', async (url) => {
    await request(app.getHttpServer()).get(url).set(serviceHeader).expect(400);
    expect(read).not.toHaveBeenCalled();
  });
});
