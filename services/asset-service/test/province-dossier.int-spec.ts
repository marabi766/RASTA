import { VersioningType, type INestApplication } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { parseProvinceProfile } from '@rasta/config';
import {
  AllExceptionsFilter,
  AuthGuard,
  createTenantGuardExtension,
  RequestContextMiddleware,
  RolesGuard,
  type TokenVerifier,
} from '@rasta/nest-common';
import request from 'supertest';
import { AssetController } from '../src/asset/asset.controller';
import { AssetRepository } from '../src/asset/asset.repository';
import { AssetService } from '../src/asset/asset.service';
import { IdempotencyStore } from '../src/asset/idempotency';
import { SERVICE_NAME } from '../src/config/env';
import { Prisma } from '../src/generated/prisma';
import { ClaimService } from '../src/insurance/claim.service';
import { InsuranceService } from '../src/insurance/insurance.service';
import { PrismaService, TENANT_SCOPED_MODELS } from '../src/prisma/prisma.service';

const OWNER = 'ORG_A';
const FOREIGN = 'ORG_B';
const ASSET = 'AST_TEST';
const PATH = `/v1/assets/${ASSET}/dossier`;
const PREMIUM = 9_007_199_254_740_993n;
const AUTH = { authorization: 'Bearer test-user' };

// Keep the real repository and tenant extension. Only the terminal reads
// supplying synthetic records are substituted, so an unscoped lookup fails.
function syntheticClient() {
  const scope = createTenantGuardExtension({
    scalarFkFamily: 'asset',
    scopedModels: TENANT_SCOPED_MODELS,
    datamodel: Prisma.dmmf.datamodel,
  }).query.$allModels.$allOperations;
  const asset = {
    id: ASSET,
    organizationId: OWNER,
    status: 'ACTIVE',
    ownershipGeneration: 0,
    createdAt: new Date(0),
    updatedAt: new Date(0),
  };
  const lookup = jest.fn((args: Record<string, unknown>) =>
    scope({
      model: 'Asset',
      operation: 'findFirst',
      args,
      query: async ({ where }) => {
        const { id, organizationId } = where as Prisma.AssetWhereInput;
        return id === ASSET && organizationId === OWNER ? asset : null;
      },
    }),
  );
  const policy = jest.fn((args: Record<string, unknown>) =>
    scope({
      model: 'InsurancePolicy',
      operation: 'findFirst',
      args,
      query: async ({ where }) => {
        expect(where).toMatchObject({ organizationId: OWNER, assetId: ASSET });
        return {
          id: 'POL_TEST',
          policyNumber: 'PRIVATE_POLICY',
          premiumMinor: PREMIUM,
          validFrom: new Date(0),
          validTo: new Date('2100-01-01T00:00:00Z'),
        };
      },
    }),
  );
  return {
    asset: { findFirst: lookup },
    insurancePolicy: { findFirst: policy },
    assetLocation: { findFirst: async () => null },
    technicalInspection: { findFirst: async () => null },
    organizationRef: { findFirst: async () => null },
    assetDocumentRef: { findMany: async () => [] },
    assetTimelineEntry: { findMany: async () => [] },
    assetTransfer: { count: async () => 0 },
    $queryRaw: jest
      .fn()
      .mockResolvedValue([
        { category: 'INSURANCE', total_minor: PREMIUM.toString(), entry_count: 1 },
      ]),
  };
}

describe.each([false, true])('asset dossier HTTP with insurance=%s', (enabled) => {
  const client = syntheticClient();
  let app: INestApplication;
  beforeAll(async () => {
    const prior = process.env.RASTA_PROVINCE_PROFILE;
    process.env.RASTA_PROVINCE_PROFILE = JSON.stringify(
      parseProvinceProfile({
        provinceId: 'example',
        modules: enabled ? ['insurance'] : ['parts', 'procurement', 'rfq'],
      }),
    );
    try {
      const moduleRef = await Test.createTestingModule({
        controllers: [AssetController],
        providers: [
          AssetService,
          AssetRepository,
          { provide: PrismaService, useValue: { client } },
          { provide: ClaimService, useValue: {} },
          { provide: InsuranceService, useValue: {} },
          { provide: IdempotencyStore, useValue: {} },
        ],
      }).compile();
      app = moduleRef.createNestApplication();
      app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1' });
      const middleware = new RequestContextMiddleware();
      app.use(middleware.use.bind(middleware));
      const reflector = new Reflector();
      const tokenVerifier = {
        verifyUserToken: async () => ({
          sub: 'test-subject',
          rastaUserId: 'USR_TEST',
          organizationId: OWNER,
          organizationIds: [OWNER, FOREIGN],
          organizationRoles: [OWNER, FOREIGN].map((id) => `${id}:FLEET_MANAGER`),
          roles: [],
          expiresAt: Date.now() + 60_000,
        }),
      } as unknown as TokenVerifier;
      app.useGlobalGuards(
        new AuthGuard(reflector, { serviceName: SERVICE_NAME, tokenVerifier }),
        new RolesGuard(reflector),
      );
      app.useGlobalFilters(
        new AllExceptionsFilter({
          error: jest.fn(),
          warn: jest.fn(),
          info: jest.fn(),
          debug: jest.fn(),
        } as never),
      );
      await app.init();
    } finally {
      if (prior === undefined) delete process.env.RASTA_PROVINCE_PROFILE;
      else process.env.RASTA_PROVINCE_PROFILE = prior;
    }
  });
  afterAll(async () => app.close());

  it.each(['get', 'head'] as const)('rejects unauthorized %s before any lookup', async (method) => {
    const api = request(app.getHttpServer());
    await api[method](PATH).set('x-organization-id', OWNER).expect(401);
    await api[method](PATH).set(AUTH).set('x-organization-id', 'ORG_C').expect(403);
    expect(client.asset.findFirst).not.toHaveBeenCalled();
  });

  it.each(['get', 'head'] as const)(
    'stops foreign %s before reading policy or costs',
    async (method) => {
      const result = await request(app.getHttpServer())
        [method](PATH)
        .set(AUTH)
        .set('x-organization-id', FOREIGN)
        .expect(404);
      expect(client.asset.findFirst).toHaveBeenCalledTimes(1);
      expect(client.insurancePolicy.findFirst).not.toHaveBeenCalled();
      expect(client.$queryRaw).not.toHaveBeenCalled();
      if (method === 'get') expect(result.body.code).toBe('NOT_FOUND');
    },
  );

  it('scopes owner reads and discloses the exact premium only when enabled', async () => {
    const api = request(app.getHttpServer());
    const response = await api.get(PATH).set(AUTH).expect(200);
    expect(response.body.asset).toMatchObject({ id: ASSET, organizationId: OWNER });
    expect(client.$queryRaw).toHaveBeenCalledWith(expect.anything(), ASSET, OWNER);
    expect(client.insurancePolicy.findFirst).toHaveBeenCalledTimes(1);
    if (enabled) {
      expect(response.body.compliance.activeInsurance.premiumMinor).toBe(PREMIUM.toString());
      expect(response.body.costs.totalMinor).toBe(PREMIUM.toString());
    } else {
      expect(response.body.compliance).not.toHaveProperty('activeInsurance');
      expect(response.body.costs).not.toHaveProperty('totalMinor');
      expect(response.body.costs).not.toHaveProperty('entryCount');
      expect(response.text).not.toContain(PREMIUM.toString());
      expect(response.text).not.toContain('PRIVATE_POLICY');
    }
    await api.head(PATH).set(AUTH).expect(200);
  });
});
