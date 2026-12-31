import { randomUUID } from 'node:crypto';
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

// Keep the role guard, DTO pipe, service, repository and tenant guard on the
// HTTP path. The API integration suite supplies real tokens and PostgreSQL.
describe('private supplier registration receipt', () => {
  const correlationId = randomUUID();
  const row = { ...aSupplier(), registeredCorrelationId: correlationId };
  const guard = createTenantGuardExtension({
    scalarFkFamily: 'supplier',
    datamodel: Prisma.dmmf.datamodel,
    scopedModels: TENANT_SCOPED_MODELS,
  });
  const query = jest.fn();
  const findUnique = (args: Record<string, unknown>) =>
    guard.query.$allModels.$allOperations({
      model: 'Supplier',
      operation: 'findUnique',
      args,
      query,
    });
  const prisma = { client: { supplier: { findUnique } } } as unknown as PrismaService;
  const events = new FakeEvents(new FakePrisma());
  const enqueue = jest.spyOn(events, 'enqueue');
  const service = new SupplierService(
    prisma,
    new SupplierRepository(prisma),
    events.asEventPublisher(),
    PARTS_ENV,
  );
  const callerRoles = jest.fn(() => ['SUPPLIER']);
  let app: INestApplication;
  const lookup = (body: object = { correlationId }) =>
    request(app.getHttpServer()).post('/v1/suppliers/registrations/lookup').send(body);

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [SupplierController],
      providers: [
        { provide: SupplierService, useValue: service },
        { provide: PerformanceReadService, useValue: {} },
        { provide: QualificationService, useValue: {} },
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

  it('recovers the stored registration twice after approval without replaying a write', async () => {
    const originalId = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
    const db = new FakePrisma();
    const records = new FakeRepository();
    const insert = jest.spyOn(records.asRepository(), 'createSupplier');
    const deps = [
      db.asPrismaService(),
      records.asRepository(),
      new FakeEvents(db).asEventPublisher(),
      PARTS_ENV,
    ] as const;
    const writer = new SupplierService(...deps);
    const qualifications = new QualificationService(...deps);
    const registered = await asOwner(() =>
      runWithContext({ ...getContext(), correlationId: originalId }, () =>
        writer.register({ displayName: 'Sample', capabilities: ['GOODS_SUPPLY'] }),
      ),
    );
    const submitted = await asOwner(() =>
      qualifications.submit(registered.id, { capability: 'GOODS_SUPPLY', evidence: [] }),
    );
    await asOperatorOf(OTHER_ORG, () => qualifications.approve(registered.id, submitted.id, {}));

    // The write fixture omits the correlation column. Read it and the original
    // database instant from the actual insert, independently of the lookup.
    const stored = { ...records.suppliers[0], ...insert.mock.calls[0]?.[1] };
    query.mockResolvedValueOnce(stored).mockResolvedValueOnce(stored);
    const receipt = {
      supplierId: registered.id,
      registeredAt: db.transactionInstant.toISOString(),
      supplierStatus: 'ACTIVE',
    };
    await lookup({ correlationId: originalId }).expect(200, receipt);
    await lookup({ correlationId: originalId }).expect(200, receipt);
    expect(insert).toHaveBeenCalledTimes(1);
    expect(records.suppliers).toHaveLength(1);
    expect(records.suppliers[0]?.qualifications).toMatchObject([
      { id: submitted.id, state: 'APPROVED' },
    ]);
    expect(db.committed.map((event) => event.eventName)).toEqual([
      'SUPPLIER_REGISTERED',
      'SUPPLIER_QUALIFIED',
    ]);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it.each(['SUPPLIER', 'WORKSHOP', 'CONTRACTOR', 'ORGANIZATION_ADMIN'])(
    'returns only a private receipt with the current suspension to the original %s',
    async (role) => {
      callerRoles.mockReturnValueOnce([role]);
      query.mockResolvedValueOnce({ ...row, status: 'SUSPENDED' });
      const response = await lookup().expect(200).expect('Cache-Control', 'private, no-store');
      expect(response.body).toEqual({
        supplierId: row.id,
        registeredAt: row.registeredAt.toISOString(),
        supplierStatus: 'SUSPENDED',
      });
      expect(query).toHaveBeenCalledTimes(1);
      expect(query).toHaveBeenCalledWith({
        where: {
          organizationId: SUPPLIER_ORG,
          registeredBy: row.registeredBy,
          registeredCorrelationId: correlationId,
        },
        select: {
          id: true,
          organizationId: true,
          registeredBy: true,
          registeredCorrelationId: true,
          registeredAt: true,
          status: true,
        },
      });
    },
  );

  it.each([
    ['unknown registration', null],
    ['another organization', { ...row, organizationId: OTHER_ORG }],
    ['another actor', { ...row, registeredBy: 'USR_OTHER' }],
    ['another correlation', { ...row, registeredCorrelationId: randomUUID() }],
  ])('discloses nothing for %s even with an additional platform role', async (_label, result) => {
    callerRoles.mockReturnValueOnce(['SUPPLIER', 'SYSTEM_ADMIN']);
    query.mockResolvedValueOnce(result);
    const response = await lookup().expect(404);
    expect(response.body.code).toBe('NOT_FOUND');
    for (const value of [row.id, row.registeredBy, row.displayName, SUPPLIER_ORG, correlationId]) {
      expect(response.text).not.toContain(value);
    }
  });

  it.each([
    {},
    { correlationId: 'bad-id' },
    { correlationId, registeredBy: 'USR_OTHER' },
    { correlationId, organizationId: OTHER_ORG },
    { correlationId, supplierId: 'SUP_OTHER' },
  ])('refuses invalid or forged input %j before reading', async (body) => {
    await lookup(body).expect(400);
    expect(query).not.toHaveBeenCalled();
  });

  it('requires a current registration role and a human actor before reading', async () => {
    const recover = () => service.lookupRegistration({ correlationId });
    for (const roles of [['UNION_ADMIN'], ['SYSTEM_ADMIN'], ['SUPPLIER', 'AUDITOR'], []]) {
      callerRoles.mockReturnValueOnce(roles);
      await lookup().expect(403);
      await expect(asOwner(recover, roles)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    }
    await expect(asService('marketplace-service', recover, SUPPLIER_ORG)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await expect(
      asOwner(() => runWithContext({ ...getContext(), userId: undefined }, recover)),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(query).not.toHaveBeenCalled();
  });

  it('keeps a failed read distinct from a missing supplier without exposing the cause', async () => {
    query.mockRejectedValueOnce(new Error('synthetic read failure'));
    const response = await lookup().expect(500);
    expect(response.body).not.toHaveProperty('supplierStatus');
    expect(response.text).not.toContain('synthetic read failure');
  });
});
