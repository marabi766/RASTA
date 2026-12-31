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
import { TENANT_SCOPED_MODELS } from '../prisma/prisma.service';
import { suspensionReceiptSchema } from './dto';
import { QualificationService } from './qualification.service';
import { SupplierController } from './supplier.controller';
import { SupplierRepository } from './supplier.repository';
import { SupplierService } from './supplier.service';
import { SuspensionService } from './suspension.service';
import {
  aSupplier,
  asOperatorOf,
  asService,
  FakeEvents,
  FakePrisma,
  FakeRepository,
  OTHER_ORG,
  PARTS_ENV,
  SUPPLIER_ORG,
} from './service-fakes';

describe('private suspension command receipt', () => {
  const path = '/v1/suppliers/SUP_1/suspensions/lookup';
  const suspend = {
    command: 'SUSPEND',
    supplierOrganizationId: SUPPLIER_ORG,
    correlationId: 'c73ae54c-10b4-4f4e-9fd0-790728f0e2d9',
  } as const;
  const reinstate = {
    ...suspend,
    command: 'REINSTATE',
    correlationId: '01ARZ3NDEKTSV4RRFFQ69G5FAV',
  } as const;
  const episode = {
    id: 'SSP_FIRST',
    supplierId: 'SUP_1',
    organizationId: SUPPLIER_ORG,
    suspendedBy: 'USR_OPERATOR',
    suspendedCorrelationId: suspend.correlationId,
    suspendedAt: new Date('2026-03-01T12:00:00Z'),
    reinstatedBy: 'USR_OPERATOR',
    reinstatedCorrelationId: reinstate.correlationId,
    reinstatedAt: new Date('2026-03-02T12:00:00Z'),
    reason: 'Private reason',
    reinstatementNote: 'Private note',
    supplier: aSupplier(),
  };

  // Exercise the HTTP boundary, authorization and tenant-scoped Prisma query together.
  const guard = createTenantGuardExtension({
    scalarFkFamily: 'supplier',
    datamodel: Prisma.dmmf.datamodel,
    scopedModels: TENANT_SCOPED_MODELS,
  });
  const query = jest.fn();
  const findMany = (args: Record<string, unknown>) =>
    guard.query.$allModels.$allOperations({
      model: 'Suspension',
      operation: 'findMany',
      args,
      query,
    });
  const db = Object.assign(new FakePrisma(), { client: { suspension: { findMany } } });
  const prisma = db.asPrismaService();
  const events = new FakeEvents(db).asEventPublisher();
  const repository = new SupplierRepository(prisma);
  const service = new SuspensionService(prisma, repository, events, PARTS_ENV);
  const caller = jest.fn((next: () => void) => asOperatorOf(OTHER_ORG, next));
  let app: INestApplication;

  function recover(
    body: object,
    overrides: Partial<RequestContext> = {},
    url = path,
  ): request.Test {
    caller.mockImplementationOnce((next) =>
      asOperatorOf(OTHER_ORG, () => runWithContext({ ...getContext(), ...overrides }, next)),
    );
    return request(app.getHttpServer()).post(url).send(body);
  }

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [SupplierController],
      providers: [
        { provide: SupplierService, useValue: {} },
        { provide: PerformanceReadService, useValue: {} },
        { provide: QualificationService, useValue: {} },
        { provide: SuspensionService, useValue: service },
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

  it('recovers both interrupted responses after later transitions without repeating a write', async () => {
    const records = new FakeRepository();
    const supplier = records.add(aSupplier());
    const read = jest.spyOn(records, 'findSupplier');
    const open = jest.spyOn(records, 'openSuspension');
    const close = jest.spyOn(records, 'closeSuspension');
    const writer = new SuspensionService(prisma, records.asRepository(), events, PARTS_ENV);
    const interrupted = async (correlationId: string, command: () => Promise<unknown>) => {
      // The command commits. Building the detail response then fails.
      read.mockResolvedValueOnce(supplier).mockRejectedValueOnce(new Error('lost response'));
      await expect(
        asOperatorOf(OTHER_ORG, () => runWithContext({ ...getContext(), correlationId }, command)),
      ).rejects.toThrow('lost response');
    };

    db.transactionInstant = episode.suspendedAt;
    await interrupted(suspend.correlationId, () =>
      writer.suspend(supplier.id, { reason: episode.reason, latestSuspensionId: null }),
    );
    const first = supplier.suspensions[0];
    if (!first) throw new Error('Expected the committed suspension');
    db.transactionInstant = episode.reinstatedAt;
    await interrupted(reinstate.correlationId, () =>
      writer.reinstate(supplier.id, { reason: episode.reinstatementNote, suspensionId: first.id }),
    );
    const recorded = { ...open.mock.calls[0]?.[1], ...close.mock.calls[0]?.[1], supplier };
    db.transactionInstant = new Date('2026-03-03T12:00:00Z');
    await asOperatorOf(OTHER_ORG, () =>
      writer.suspend(supplier.id, { reason: 'Later reason', latestSuspensionId: first.id }),
    );
    const second = supplier.suspensions[0];
    if (!second || second.id === first.id) throw new Error('Expected a new episode');

    query.mockResolvedValueOnce([recorded]);
    const lifted = await recover(reinstate)
      .expect(200)
      .expect('Cache-Control', 'private, no-store');
    expect(lifted.body).toEqual({
      supplierId: supplier.id,
      suspensionId: first.id,
      command: 'REINSTATE',
      occurredAt: episode.reinstatedAt.toISOString(),
      supplierStatus: 'SUSPENDED',
    });
    suspensionReceiptSchema.parse(lifted.body);

    await asOperatorOf(OTHER_ORG, () =>
      writer.reinstate(supplier.id, { reason: 'Later lifting', suspensionId: second.id }),
    );
    const history = structuredClone(supplier.suspensions);
    for (let attempt = 0; attempt < 2; attempt++) {
      query.mockResolvedValueOnce([recorded]);
      const opened = await recover(suspend)
        .expect(200)
        .expect('Cache-Control', 'private, no-store');
      expect(opened.body).toEqual({
        supplierId: supplier.id,
        suspensionId: first.id,
        command: 'SUSPEND',
        occurredAt: episode.suspendedAt.toISOString(),
        supplierStatus: 'ACTIVE',
      });
      suspensionReceiptSchema.parse(opened.body);
    }
    expect(supplier.suspensions).toEqual(history);
    expect(open).toHaveBeenCalledTimes(2);
    expect(close).toHaveBeenCalledTimes(2);
    expect(db.committed).toHaveLength(4);
    expect(db.pending).toEqual([]);
    expect(query).toHaveBeenCalledTimes(3);
  });

  it.each([suspend, reinstate])(
    'binds $command to the operator and both tenant keys',
    async (input) => {
      query.mockResolvedValueOnce([episode]);
      await recover(input, {
        roles: ['SYSTEM_ADMIN'],
        organizationId: undefined,
        organizationIds: [],
      }).expect(200);
      const suspending = input.command === 'SUSPEND';
      expect(query).toHaveBeenCalledWith({
        where: {
          supplierId: episode.supplierId,
          organizationId: SUPPLIER_ORG,
          supplier: { id: episode.supplierId, organizationId: SUPPLIER_ORG },
          ...(suspending
            ? { suspendedBy: episode.suspendedBy, suspendedCorrelationId: suspend.correlationId }
            : {
                reinstatedBy: episode.reinstatedBy,
                reinstatedCorrelationId: reinstate.correlationId,
              }),
        },
        take: 2,
        select: {
          id: true,
          supplierId: true,
          organizationId: true,
          suspendedAt: true,
          suspendedBy: suspending,
          suspendedCorrelationId: suspending,
          reinstatedBy: !suspending,
          reinstatedCorrelationId: !suspending,
          reinstatedAt: !suspending,
          supplier: { select: { id: true, organizationId: true, status: true } },
        },
      });
    },
  );

  it.each([suspend, reinstate])(
    'refuses another platform user for $command, even with the same subject',
    async (input) => {
      query.mockResolvedValueOnce([episode]);
      const response = await recover(input, { userId: 'USR_OTHER' }).expect(404);
      expect(response.body.code).toBe('NOT_FOUND');
      const field = input.command === 'SUSPEND' ? 'suspendedBy' : 'reinstatedBy';
      expect(query).toHaveBeenCalledWith(
        expect.objectContaining({ where: expect.objectContaining({ [field]: 'USR_OTHER' }) }),
      );
    },
  );

  it.each([
    ['absent', suspend, []],
    ['ambiguous suspension', suspend, [episode, { ...episode, id: 'SSP_OTHER' }]],
    ['ambiguous reinstatement', reinstate, [episode, { ...episode, id: 'SSP_OTHER' }]],
    ['foreign tenant', suspend, [{ ...episode, organizationId: OTHER_ORG }]],
    ['foreign supplier', reinstate, [{ ...episode, supplierId: 'SUP_OTHER' }]],
    [
      'foreign parent tenant',
      suspend,
      [{ ...episode, supplier: aSupplier({ organizationId: OTHER_ORG }) }],
    ],
    ['foreign parent', reinstate, [{ ...episode, supplier: aSupplier({ id: 'SUP_OTHER' }) }]],
    ['missing parent', suspend, [{ ...episode, supplier: null }]],
    [
      'unknown standing',
      reinstate,
      [{ ...episode, supplier: { ...episode.supplier, status: null } }],
    ],
    ['missing episode id', suspend, [{ ...episode, id: '' }]],
    [
      'wrong suspension correlation',
      suspend,
      [{ ...episode, suspendedCorrelationId: reinstate.correlationId }],
    ],
    [
      'wrong reinstatement correlation',
      reinstate,
      [{ ...episode, reinstatedCorrelationId: suspend.correlationId }],
    ],
    ['open episode', reinstate, [{ ...episode, reinstatedAt: null }]],
    ['missing suspension time', suspend, [{ ...episode, suspendedAt: null }]],
    ['invalid instant', reinstate, [{ ...episode, reinstatedAt: new Date(NaN) }]],
    ['reversed instants', reinstate, [{ ...episode, suspendedAt: new Date('2026-04-01') }]],
  ] as const)(
    'leaves %s unconfirmed without disclosing evidence',
    async (_label, input, matches) => {
      query.mockResolvedValueOnce(matches);
      const { body, text } = await recover(input).expect(404);
      expect(body.code).toBe('NOT_FOUND');
      expect(body).not.toHaveProperty('supplierStatus');
      for (const value of [
        episode.id,
        episode.suspendedBy,
        SUPPLIER_ORG,
        input.correlationId,
        'Private',
      ]) {
        expect(text).not.toContain(value);
      }
    },
  );

  it('refuses revoked, conflicted, subject-only and service callers before any read', async () => {
    for (const overrides of [
      { roles: [] },
      { roles: ['SUPPLIER'] },
      { roles: ['UNION_ADMIN', 'AUDITOR'] },
      { platformUserId: false },
      { organizationId: SUPPLIER_ORG },
      { roles: ['SYSTEM_ADMIN'], organizationIds: [OTHER_ORG, SUPPLIER_ORG] },
    ]) {
      await recover(suspend, overrides).expect(403);
    }
    const read = () => service.lookupSuspension(episode.supplierId, reinstate);
    await expect(asService('marketplace-service', read, OTHER_ORG)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(query).not.toHaveBeenCalled();
  });

  it('rejects malformed or forged inputs before reading', async () => {
    for (const body of [
      { correlationId: suspend.correlationId },
      { ...suspend, command: 'APPROVE' },
      { ...suspend, supplierOrganizationId: 'bad org' },
      { ...suspend, correlationId: 'bad-id' },
      { ...suspend, suspendedBy: 'USR_OPERATOR' },
      { ...reinstate, organizationId: OTHER_ORG },
    ]) {
      await recover(body).expect(400);
    }
    await recover(suspend, {}, path.replace('SUP_1', 'BAD%E2%80%AEID')).expect(400);
    expect(query).not.toHaveBeenCalled();
  });

  it('keeps an unavailable read distinct from any confirmed outcome or standing', async () => {
    query.mockRejectedValueOnce(new Error('synthetic read failure'));
    const { body, text } = await recover(reinstate).expect(500);
    expect(body).not.toHaveProperty('supplierStatus');
    expect(body).not.toHaveProperty('command');
    expect(text).not.toContain('synthetic read failure');
  });
});
