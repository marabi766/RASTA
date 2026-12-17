import { VersioningType, type INestApplication } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import {
  AllExceptionsFilter,
  RolesGuard,
  runWithContext,
  type RequestContext,
} from '@rasta/nest-common';
import {
  insuranceComparisonSchema,
  type InsuranceWindow,
} from '@rasta/contracts/dist/common/insurance-quotes';
import { AssetController } from '../asset/asset.controller';
import type { AssetRepository } from '../asset/asset.repository';
import { AssetService } from '../asset/asset.service';
import { IdempotencyStore } from '../asset/idempotency';
import { assetEnvSchema } from '../config/env';
import { ClaimService } from './claim.service';
import { createInsuranceService, InsuranceService } from './insurance.service';
import { FixtureInsuranceComparison } from './insurance-quotes';

const now = new Date('2028-02-28T23:59:59.999Z');
const expectedWindow = {
  coverage: 'THIRD_PARTY',
  validFrom: '2028-02-29T00:00:00.000Z',
  validTo: '2029-02-28T00:00:00.000Z',
};
const unavailable = { status: 'UNAVAILABLE' };

describe('fixture comparison', () => {
  it('uses the same next UTC day and 365-day term for both samples', () => {
    const fixtures = new FixtureInsuranceComparison();
    const result = insuranceComparisonSchema.parse(fixtures.compare(now));
    expect(result.window).toEqual(expectedWindow);
    expect(result.offers.sampleA).toMatchObject({
      premiumMinor: '12000000',
      deductibleMinor: '2000000',
    });
    expect(result.offers.sampleB).toMatchObject({
      premiumMinor: '14000000',
      deductibleMinor: '1000000',
    });
    expect(fixtures.compare(now)).toEqual(result);
  });

  it.each([
    { validFrom: '2028-03-01T00:00:00.000Z' },
    { validTo: '2029-03-01T00:00:00.000Z' },
    { coverage: 'LIABILITY' },
  ])('does not compare different coverage or terms %#', (other) => {
    const quote = jest.fn((window: InsuranceWindow) => ({
      window: { ...window, ...other },
      offer: { status: 'AVAILABLE', currency: 'IRR', premiumMinor: '1', deductibleMinor: '0' },
    }));
    const result = new FixtureInsuranceComparison({ quote }).compare(now);
    expect(quote).toHaveBeenCalledWith(expectedWindow);
    expect(result.offers.sampleA).toEqual(unavailable);
    expect(result.offers.sampleB.status).toBe('AVAILABLE');
  });

  it('never falls back to a price or exposes provider errors when both fail', () => {
    const comparison = new FixtureInsuranceComparison(
      {
        quote: () => {
          throw new Error('confidential');
        },
      },
      {
        quote: (window) => ({
          window,
          offer: {
            status: 'AVAILABLE',
            currency: 'IRR',
            premiumMinor: '9223372036854775808',
            deductibleMinor: '0',
          },
        }),
      },
    );
    expect(comparison.compare(now)).toEqual({
      source: 'FIXTURE',
      window: expectedWindow,
      offers: { sampleA: unavailable, sampleB: unavailable },
    });
  });
});

const actor: RequestContext = {
  requestId: 'req-test',
  correlationId: 'corr-test',
  startedAt: 0,
  authType: 'USER',
  userId: 'USR_A',
  roles: ['FLEET_MANAGER'],
  organizationId: 'ORG_A',
  organizationIds: ['ORG_A', 'ORG_B'],
};
const assetId = 'AST_01J00000000000000000000000';
const path = `/v1/assets/${assetId}/insurance-quotes`;
const enabled = '{"provinceId":"sample","modules":["insurance"]}';
const findFirst = jest.fn();
function service(profile: string | undefined): InsuranceService {
  const selection = assetEnvSchema.shape.RASTA_PROVINCE_PROFILE.parse(profile);
  return createInsuranceService(
    { client: { asset: { findFirst } } } as unknown as AssetRepository,
    {} as AssetService,
    { EXPIRY_WARNING_DAYS: 30, RASTA_PROVINCE_PROFILE: selection },
  );
}

describe('GET insurance-quotes', () => {
  let app: INestApplication;
  let context: RequestContext;
  let insurance: InsuranceService;
  const compare = jest.spyOn(FixtureInsuranceComparison.prototype, 'compare');
  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [AssetController],
      providers: [
        { provide: AssetService, useValue: {} },
        {
          provide: InsuranceService,
          useValue: { compareQuotes: (id: string) => insurance.compareQuotes(id) },
        },
        { provide: ClaimService, useValue: {} },
        { provide: IdempotencyStore, useValue: {} },
      ],
    }).compile();
    app = moduleRef.createNestApplication();
    app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1' });
    app.use((_req: unknown, _res: unknown, next: () => void) => runWithContext(context, next));
    app.useGlobalGuards(new RolesGuard(new Reflector()));
    const logger = { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() };
    app.useGlobalFilters(new AllExceptionsFilter(logger as never));
    await app.init();
  });

  beforeEach(() => {
    compare.mockClear();
    context = actor;
    insurance = service(enabled);
    findFirst.mockReset().mockResolvedValue({ organizationId: 'ORG_A', status: 'ACTIVE' });
  });

  afterAll(async () => {
    compare.mockRestore();
    await app.close();
  });

  it.each(['FLEET_MANAGER', 'ORGANIZATION_ADMIN', 'UNION_ADMIN', RolesGuard.SUPER_ROLE])(
    'returns only non-cacheable sample prices to an owner with %s',
    async (role) => {
      context = { ...actor, roles: [role] };
      const response = await request(app.getHttpServer())
        .get(path)
        .expect(200)
        .expect('Cache-Control', 'private, no-store');
      expect(findFirst).toHaveBeenCalledWith({
        where: { id: assetId, organizationId: 'ORG_A', deletedAt: null },
        select: { organizationId: true, status: true },
      });
      expect(insuranceComparisonSchema.parse(response.body).offers.sampleA.status).toBe(
        'AVAILABLE',
      );
    },
  );

  it.each([
    undefined,
    'invalid',
    '{"provinceId":"sample","modules":["parts"]}',
    '{"provinceId":"sample","modules":["insurance","insurance"]}',
  ])('fails closed before any lookup for disabled profile %#', async (profile) => {
    insurance = service(profile);
    await request(app.getHttpServer()).get(path).expect(403);
    expect(findFirst).not.toHaveBeenCalled();
    expect(compare).not.toHaveBeenCalled();
  });

  it.each<Partial<RequestContext>>([
    { authType: 'SERVICE' },
    { roles: ['DRIVER'] },
    { roles: ['AUDITOR', 'FLEET_MANAGER'] },
    { organizationId: '' },
    { userId: '' },
  ])('requires an admitted user in an acting tenant %#', async (overrides) => {
    context = { ...actor, ...overrides };
    await request(app.getHttpServer()).get(path).expect(403);
    expect(findFirst).not.toHaveBeenCalled();
    expect(compare).not.toHaveBeenCalled();
  });

  it.each([
    null,
    { organizationId: 'ORG_B', status: 'ACTIVE' },
    { organizationId: 'ORG_A', status: 'DECOMMISSIONED' },
  ])('hides absent, foreign (even with dual membership) and retired assets %#', async (asset) => {
    findFirst.mockResolvedValueOnce(asset);
    const response = await request(app.getHttpServer()).get(path).expect(404);
    expect(response.text).not.toMatch(/ORG_B|premiumMinor/);
    expect(compare).not.toHaveBeenCalled();
  });

  it('rejects invalid asset identifiers before lookup', async () => {
    await request(app.getHttpServer()).get('/v1/assets/invalid/insurance-quotes').expect(400);
    expect(findFirst).not.toHaveBeenCalled();
  });
});
