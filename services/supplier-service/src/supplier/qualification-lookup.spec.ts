import { VersioningType, type INestApplication } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import {
  AllExceptionsFilter,
  createTenantGuardExtension,
  getContext,
  RolesGuard,
  runWithContext,
} from '@rasta/nest-common';
import { Prisma } from '../generated/prisma';
import { PerformanceReadService } from '../performance/performance-read.service';
import { TENANT_SCOPED_MODELS, type PrismaService } from '../prisma/prisma.service';
import { QualificationService } from './qualification.service';
import { SupplierController } from './supplier.controller';
import { SupplierRepository } from './supplier.repository';
import { SupplierService } from './supplier.service';
import { SuspensionService } from './suspension.service';
import {
  aQualification,
  aSupplier,
  asOperatorOf,
  asOwner,
  asService,
  FakeEvents,
  FakePrisma,
  FakeRepository,
  OTHER_ORG,
  PARTS_ENV,
  SUPPLIER_ORG,
} from './service-fakes';

// The role guard, pipes, service, repository and tenant guard are real.
// qualification-visibility exercises tenant selection and PostgreSQL.
describe('private qualification receipt', () => {
  const correlationId = 'c73ae54c-10b4-4f4e-9fd0-790728f0e2d9';
  const path = '/v1/suppliers/SUP_1/qualifications/lookup';
  const row = {
    ...aQualification({
      state: 'APPROVED',
      decisionNote: 'Private review',
      decidedBy: 'USR_REVIEW',
    }),
    submittedCorrelationId: correlationId,
    supplier: aSupplier(),
  };
  const guard = createTenantGuardExtension({
    scalarFkFamily: 'supplier',
    datamodel: Prisma.dmmf.datamodel,
    scopedModels: TENANT_SCOPED_MODELS,
  });
  const callerRoles = jest.fn(() => ['SUPPLIER']);
  const query = jest.fn();
  const findMany = (args: Record<string, unknown>) =>
    guard.query.$allModels.$allOperations({
      model: 'Qualification',
      operation: 'findMany',
      args,
      query,
    });
  const prisma = { client: { qualification: { findMany } } } as unknown as PrismaService;
  const service = new QualificationService(
    prisma,
    new SupplierRepository(prisma),
    new FakeEvents(new FakePrisma()).asEventPublisher(),
    PARTS_ENV,
  );
  let app: INestApplication;
  const lookup = (body: object = { correlationId }) =>
    request(app.getHttpServer()).post(path).send(body);

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [SupplierController],
      providers: [
        { provide: SupplierService, useValue: {} },
        { provide: PerformanceReadService, useValue: {} },
        { provide: QualificationService, useValue: service },
        { provide: SuspensionService, useValue: {} },
      ],
    }).compile();
    app = moduleRef.createNestApplication();
    app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1' });
    app.useGlobalGuards(new RolesGuard(app.get(Reflector)));
    const logger = { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() };
    app.useGlobalFilters(new AllExceptionsFilter(logger as never));
    app.use((_req: unknown, _res: unknown, next: () => void) => asOwner(next, callerRoles()));
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  it('recovers the original submission after approval without a second write', async () => {
    const originalId = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
    const db = new FakePrisma();
    const records = new FakeRepository();
    const supplier = records.add(aSupplier());
    const insert = jest.spyOn(records.asRepository(), 'createQualification');
    const writer = new QualificationService(
      db.asPrismaService(),
      records.asRepository(),
      new FakeEvents(db).asEventPublisher(),
      PARTS_ENV,
    );
    const original = await asOwner(() =>
      runWithContext({ ...getContext(), correlationId: originalId }, () =>
        writer.submit(supplier.id, { capability: 'WORKSHOP_SERVICE', evidence: [] }),
      ),
    );
    await asOperatorOf(OTHER_ORG, () => writer.approve(supplier.id, original.id, {}));
    // The write fixture keeps the decision but omits the correlation column.
    // Take it from the actual insert, independently of the lookup request.
    const submittedCorrelationId = insert.mock.calls[0]?.[1].submittedCorrelationId;
    query.mockResolvedValueOnce(
      supplier.qualifications.map((entry) => ({ ...entry, submittedCorrelationId, supplier })),
    );
    const response = await lookup({ correlationId: originalId }).expect(200);
    expect(response.body).toMatchObject({
      id: original.id,
      submittedAt: original.submittedAt,
      state: 'APPROVED',
      current: true,
    });
    expect(insert).toHaveBeenCalledTimes(1);
    expect(supplier.qualifications).toHaveLength(1);
  });

  it.each([
    ['APPROVED', 'ACTIVE', true],
    ['APPROVED', 'SUSPENDED', false],
    ['REJECTED', 'ACTIVE', false],
    ['SUBMITTED', 'ACTIVE', false],
  ])('returns only the receipt for %s / %s', async (state, status, current) => {
    query.mockResolvedValueOnce([{ ...row, state, supplier: { ...row.supplier, status } }]);
    const response = await lookup().expect(200).expect('Cache-Control', 'private, no-store');
    expect(response.body).toEqual({
      id: row.id,
      supplierId: row.supplierId,
      capability: row.capability,
      state,
      submittedAt: row.submittedAt.toISOString(),
      supplierStatus: status,
      current,
    });
    expect(query).toHaveBeenCalledTimes(1);
    expect(query).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          supplierId: row.supplierId,
          organizationId: SUPPLIER_ORG,
          submittedBy: 'USR_OWNER',
          submittedCorrelationId: correlationId,
          supplier: { id: row.supplierId, organizationId: SUPPLIER_ORG },
        },
        take: 2,
      }),
    );
  });

  it.each([
    ['missing', []],
    ['ambiguous', [row, { ...row, id: 'QLF_2', state: 'REJECTED' }]],
    ['another actor', [{ ...row, submittedBy: 'USR_OTHER' }]],
    ['another tenant', [{ ...row, organizationId: OTHER_ORG }]],
    ['another supplier', [{ ...row, supplierId: 'SUP_OTHER' }]],
    ['foreign parent', [{ ...row, supplier: aSupplier({ organizationId: OTHER_ORG }) }]],
    ['wrong parent', [{ ...row, supplier: aSupplier({ id: 'SUP_OTHER' }) }]],
    ['wrong submission', [{ ...row, submittedCorrelationId: 'different' }]],
  ])('discloses nothing for %s', async (_label, matches) => {
    query.mockResolvedValueOnce(matches);
    const { body } = await lookup().expect(404);
    expect(body.code).toBe('NOT_FOUND');
    for (const value of [row.id, row.decisionNote, correlationId, SUPPLIER_ORG, row.submittedBy]) {
      expect(JSON.stringify(body)).not.toContain(value);
    }
  });

  it.each([
    {},
    { correlationId: 'bad-id' },
    { correlationId, submittedBy: 'USR_OTHER' },
    { correlationId, organizationId: OTHER_ORG },
    { correlationId, supplierId: 'SUP_OTHER' },
  ])('rejects malformed or forged lookup input %j', async (body) => {
    await lookup(body).expect(400);
    expect(query).not.toHaveBeenCalled();
  });

  it('rejects a malformed supplier identifier before querying', async () => {
    await request(app.getHttpServer())
      .post(path.replace('SUP_1', 'SUP_%E2%80%AE1'))
      .send({ correlationId })
      .expect(400);
    expect(query).not.toHaveBeenCalled();
  });

  it('does not report missing or eligible when the database is unavailable', async () => {
    query.mockRejectedValueOnce(new Error('synthetic read failure'));
    const response = await lookup().expect(500);
    expect(response.body).not.toHaveProperty('current');
    expect(response.text).not.toContain('synthetic read failure');
  });

  it.each(['ORGANIZATION_ADMIN', 'WORKSHOP', 'CONTRACTOR'])(
    'also admits the original applicant acting as %s',
    async (role) => {
      callerRoles.mockReturnValueOnce([role]);
      query.mockResolvedValueOnce([row]);
      const { body } = await lookup().expect(200);
      expect(body.id).toBe(row.id);
    },
  );

  it('refuses non-applicant roles, auditors and service callers before reading', async () => {
    const recover = () => service.lookupSubmission(row.supplierId, { correlationId });
    for (const roles of [['UNION_ADMIN'], ['SUPPLIER', 'AUDITOR'], ['SYSTEM_ADMIN'], []]) {
      callerRoles.mockReturnValueOnce(roles);
      await lookup().expect(403);
      await expect(asOwner(recover, roles)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    }
    await expect(asService('marketplace-service', recover, SUPPLIER_ORG)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(query).not.toHaveBeenCalled();
  });
});
