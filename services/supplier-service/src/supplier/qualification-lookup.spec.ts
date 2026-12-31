import { VersioningType, type INestApplication } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import {
  AllExceptionsFilter,
  createTenantGuardExtension,
  getContext,
  type RequestContext,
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
  const caller = jest.fn((next: () => void) => asOwner(next, callerRoles()));
  const query = jest.fn();
  const decisionQuery = jest.fn();
  const findMany = (args: Record<string, unknown>) =>
    guard.query.$allModels.$allOperations({
      model: 'Qualification',
      operation: 'findMany',
      args,
      query,
    });
  const findUnique = (args: Record<string, unknown>) =>
    guard.query.$allModels.$allOperations({
      model: 'Qualification',
      operation: 'findUnique',
      args,
      query: decisionQuery,
    });
  const prisma = {
    client: { qualification: { findMany, findUnique } },
  } as unknown as PrismaService;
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
    app.use((_req: unknown, _res: unknown, next: () => void) => caller(next));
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

  describe('private reviewer decision', () => {
    const decisionPath = '/v1/suppliers/SUP_1/qualifications/QLF_1/decision/lookup';
    const input = { correlationId, supplierOrganizationId: SUPPLIER_ORG };
    const decided = {
      ...row,
      decidedBy: 'USR_OPERATOR',
      decidedAt: new Date('2026-02-02T00:00:00Z'),
      decidedCorrelationId: correlationId,
      rejectionReason: 'Private reason',
      evidence: [{ documentId: 'DOC-PRIVATE' }],
    };
    function recover(
      overrides: Partial<RequestContext> = {},
      body: object = input,
      url = decisionPath,
    ): request.Test {
      caller.mockImplementationOnce((next) =>
        asOperatorOf(OTHER_ORG, () => runWithContext({ ...getContext(), ...overrides }, next)),
      );
      return request(app.getHttpServer()).post(url).send(body);
    }

    it.each(['APPROVED', 'REJECTED'])(
      'recovers a lost %s response from the recorded decision without another write or event',
      async (state) => {
        const db = new FakePrisma();
        const records = new FakeRepository();
        const application = aQualification();
        const supplier = records.add(aSupplier({ qualifications: [application] }));
        const record = jest.spyOn(records, 'recordDecision');
        const writer = new QualificationService(
          db.asPrismaService(),
          records.asRepository(),
          new FakeEvents(db).asEventPublisher(),
          PARTS_ENV,
        );
        await asOperatorOf(OTHER_ORG, () =>
          runWithContext({ ...getContext(), correlationId }, () =>
            state === 'APPROVED'
              ? writer.approve(supplier.id, application.id, { note: 'Private note' })
              : writer.reject(supplier.id, application.id, { reason: 'Private reason' }),
          ),
        );

        for (const status of ['ACTIVE', 'SUSPENDED'] as const) {
          decisionQuery.mockResolvedValueOnce({
            ...application,
            supplier: { ...supplier, status },
          });
          const response = await recover().expect(200).expect('Cache-Control', 'private, no-store');
          expect(response.body).toEqual({
            id: application.id,
            supplierId: supplier.id,
            capability: application.capability,
            state,
            decidedAt: application.decidedAt?.toISOString(),
            supplierStatus: status,
            current: state === 'APPROVED' && status === 'ACTIVE',
          });
        }
        expect(record).toHaveBeenCalledTimes(1);
        expect(db.committed).toHaveLength(1);
        expect(decisionQuery).toHaveBeenCalledTimes(2);
      },
    );

    it('binds both tenants, the supplier, application, original reviewer and decision before reading', async () => {
      decisionQuery.mockResolvedValueOnce(decided);
      await recover({
        roles: ['SYSTEM_ADMIN'],
        organizationId: undefined,
        organizationIds: [],
      }).expect(200);
      expect(decisionQuery).toHaveBeenCalledWith({
        where: {
          id: decided.id,
          supplierId: decided.supplierId,
          organizationId: SUPPLIER_ORG,
          decidedBy: decided.decidedBy,
          decidedCorrelationId: correlationId,
          state: { in: ['APPROVED', 'REJECTED'] },
          decidedAt: { not: null },
          supplier: { id: decided.supplierId, organizationId: SUPPLIER_ORG },
        },
        select: {
          id: true,
          supplierId: true,
          organizationId: true,
          submittedBy: true,
          decidedBy: true,
          decidedCorrelationId: true,
          decidedAt: true,
          capability: true,
          state: true,
          supplier: { select: { id: true, organizationId: true, status: true } },
        },
      });
    });

    it('uses the current platform user even if the subject is unchanged', async () => {
      decisionQuery.mockResolvedValueOnce(decided);
      const { body } = await recover({ userId: 'USR_ANOTHER' }).expect(404);
      expect(body.code).toBe('NOT_FOUND');
      expect(decisionQuery).toHaveBeenCalledWith(
        expect.objectContaining({ where: expect.objectContaining({ decidedBy: 'USR_ANOTHER' }) }),
      );
    });

    it.each([
      ['absent', null],
      ['foreign reviewer', { ...decided, decidedBy: 'USR_OTHER' }],
      ['foreign tenant', { ...decided, organizationId: OTHER_ORG }],
      ['foreign supplier', { ...decided, supplierId: 'SUP_OTHER' }],
      ['foreign parent tenant', { ...decided, supplier: aSupplier({ organizationId: OTHER_ORG }) }],
      ['foreign parent', { ...decided, supplier: aSupplier({ id: 'SUP_OTHER' }) }],
      ['missing parent', { ...decided, supplier: null }],
      ['unconfirmed standing', { ...decided, supplier: { ...decided.supplier, status: null } }],
      ['another application', { ...decided, id: 'QLF_OTHER' }],
      ['unmatched decision', { ...decided, decidedCorrelationId: '01ARZ3NDEKTSV4RRFFQ69G5FAV' }],
      ['submission only', { ...decided, decidedCorrelationId: null }],
      ['undecided', { ...decided, state: 'SUBMITTED' }],
      ['missing instant', { ...decided, decidedAt: null }],
      ['submitter', { ...decided, submittedBy: 'USR_OPERATOR' }],
      ['submitter by subject', { ...decided, submittedBy: 'sub-operator' }],
    ])('gives the same private miss for %s', async (_label, match) => {
      decisionQuery.mockResolvedValueOnce(match);
      const { body, text } = await recover().expect(404);
      expect(body.code).toBe('NOT_FOUND');
      expect(body).not.toHaveProperty('current');
      for (const value of [
        decided.id,
        decided.decidedBy,
        SUPPLIER_ORG,
        correlationId,
        'DOC-PRIVATE',
        'Private',
      ]) {
        expect(text).not.toContain(value);
      }
    });

    it('refuses revoked, conflicted, subject-only and service callers before looking up a receipt', async () => {
      for (const overrides of [
        { roles: [] },
        { roles: ['SUPPLIER'] },
        { roles: ['UNION_ADMIN', 'AUDITOR'] },
        { platformUserId: false },
        { organizationId: SUPPLIER_ORG },
        { roles: ['SYSTEM_ADMIN'], organizationIds: [OTHER_ORG, SUPPLIER_ORG] },
      ]) {
        await recover(overrides).expect(403);
      }
      const read = () => service.lookupDecision(decided.supplierId, decided.id, input);
      await expect(asService('marketplace-service', read, OTHER_ORG)).rejects.toMatchObject({
        code: 'FORBIDDEN',
      });
      expect(decisionQuery).not.toHaveBeenCalled();
    });

    it('rejects malformed or forged keys before reading', async () => {
      for (const body of [
        { correlationId },
        { ...input, supplierOrganizationId: 'bad org' },
        { ...input, correlationId: 'bad-id' },
        { ...input, decidedBy: 'USR_OPERATOR' },
        { ...input, organizationId: OTHER_ORG },
      ]) {
        await recover({}, body).expect(400);
      }
      for (const id of ['SUP_1', 'QLF_1']) {
        await recover({}, input, decisionPath.replace(id, 'BAD%E2%80%AEID')).expect(400);
      }
      expect(decisionQuery).not.toHaveBeenCalled();
    });

    it('keeps an unavailable read distinct from a missing receipt or any confirmed status', async () => {
      decisionQuery.mockRejectedValueOnce(new Error('synthetic read failure'));
      const { body, text } = await recover().expect(500);
      expect(body).not.toHaveProperty('current');
      expect(body).not.toHaveProperty('supplierStatus');
      expect(text).not.toContain('synthetic read failure');
    });
  });
});
