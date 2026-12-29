import { createHmac } from 'node:crypto';
import { VersioningType, type INestApplication } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import {
  scopedPolicyReceiptSchema,
  type InsurancePolicyReceiptFields,
} from '@rasta/contracts/dist/common/insurance-policy-receipt';
import {
  AllExceptionsFilter,
  RastaError,
  RolesGuard,
  createTenantGuardExtension,
} from '@rasta/nest-common';
import * as policyWire from '../../../../packages/contracts/testing/insurance-policy.json';
import { recordTestContext } from '../../test/record-context';
import request from 'supertest';
import type * as Ulid from 'ulid';
import { Prisma } from '../generated/prisma';
import { ClaimService } from '../insurance/claim.service';
import { createInsuranceService, InsuranceService } from '../insurance/insurance.service';
import { TENANT_SCOPED_MODELS } from '../prisma/prisma.service';
import {
  AssetController,
  RECORD_INSPECTION_ENDPOINT,
  RECORD_POLICY_ENDPOINT,
} from './asset.controller';
import { AssetRepository } from './asset.repository';
import { AssetService } from './asset.service';
import type { DocumentLookup } from './document-lookup';
import { hashRequest, IdempotencyStore } from './idempotency';

const ASSET = '/v1/assets/AST_1';
const POLICY = {
  policyNumber: 'POL-0001',
  insurerName: 'بیمه نمونه',
  coverage: 'THIRD_PARTY',
  validFrom: '2025-01-01T00:00:00.000Z',
  validTo: '2026-01-01T00:00:00.000Z',
};
const DOCUMENT = { documentId: 'DOC_1', title: 'مدرک نمونه', kind: 'INSURANCE_POLICY' };
const CLAIM = {
  policyId: 'INS_01J0000000000000000000000A',
  description: 'شرح خسارت نمونه',
  incidentAt: POLICY.validFrom,
};
const CLAIM_WRITES = [
  ['insurance-claims', CLAIM],
  ['insurance-claims/CLM_1/documents', { documentId: DOCUMENT.documentId }],
] as const;
const KEY = 'sample-repeat-key';
const TARGETS = [
  ['insurance-policies', POLICY],
  ['documents', DOCUMENT],
] as const;

const executeFresh = async (
  _endpoint: string,
  _key: string,
  _body: unknown,
  _status: number,
  work: (f: object) => Promise<unknown>,
): Promise<{ result: unknown }> => ({
  result: await work({}),
});

async function start(
  modules: string[],
  assets: object,
  insurance: object,
  claims: object,
  execute: jest.Mock | IdempotencyStore['execute'],
): Promise<INestApplication> {
  const prior = process.env.RASTA_PROVINCE_PROFILE;
  process.env.RASTA_PROVINCE_PROFILE = JSON.stringify({ provinceId: 'example', modules });
  try {
    const moduleRef = await Test.createTestingModule({
      controllers: [AssetController],
      providers: [
        { provide: AssetService, useValue: assets },
        { provide: InsuranceService, useValue: insurance },
        { provide: ClaimService, useValue: claims },
        { provide: IdempotencyStore, useValue: { execute } },
      ],
    }).compile();
    const app = moduleRef.createNestApplication();
    app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1' });
    app.useGlobalFilters(
      new AllExceptionsFilter({
        error: jest.fn(),
        warn: jest.fn(),
        info: jest.fn(),
        debug: jest.fn(),
      } as never),
    );
    app.useGlobalGuards(new RolesGuard(new Reflector()));
    app.use(recordTestContext);
    await app.init();
    return app;
  } finally {
    if (prior === undefined) delete process.env.RASTA_PROVINCE_PROFILE;
    else process.env.RASTA_PROVINCE_PROFILE = prior;
  }
}

describe.each([true, false])('direct dossier with insurance=%s', (enabled) => {
  let app: INestApplication;
  const dossier = jest.fn();
  beforeAll(async () => {
    app = await start(enabled ? ['insurance'] : ['parts'], { dossier }, {}, {}, jest.fn());
  });
  afterAll(async () => app.close());

  it.each([true, false])('preserves dispatch eligibility with active policy=%s', async (active) => {
    const asset = { id: 'AST_1', status: 'ACTIVE' };
    const costs = { maintenanceMinor: '12', partsAndOrdersMinor: '34' };
    const latestInspection = { result: 'PASSED' };
    const compliance = {
      operable: active,
      blockers: active ? [] : ['No insurance policy is currently in force'],
      activeInsurance: active ? POLICY : null,
      latestInspection,
    };
    const legacy = { kind: 'OTHER', documentId: 'DOC_private', title: 'private-title' };
    const activity = {
      category: 'DOCUMENT',
      detail: { kind: legacy.kind },
      description: legacy.title,
    };
    dossier.mockResolvedValueOnce({
      asset,
      costs,
      compliance,
      documents: [legacy],
      recentActivity: [activity],
    });
    await request(app.getHttpServer())
      .get(ASSET + '/dossier')
      .expect(200, {
        asset,
        costs,
        documents: enabled ? [legacy] : [],
        recentActivity: enabled ? [activity] : [],
        compliance: enabled
          ? compliance
          : {
              operable: active,
              blockers: active ? [] : ['اعزام این دستگاه محدود شده است'],
              latestInspection,
            },
      });
  });
});

describe('parts-only asset HTTP surface', () => {
  let app: INestApplication;
  const blocked = jest.fn();
  const assets = {
    list: blocked,
    checkAttachmentAccess: jest.fn(),
    attachDocument: jest.fn(),
    dossier: jest.fn(),
    timeline: jest.fn(),
  };
  const insurance = {
    checkRecordAccess: jest.fn(),
    listPolicies: blocked,
    recordPolicy: blocked,
    listInspections: jest.fn(),
    recordInspection: jest.fn(),
  };
  const claims = {
    listClaims: blocked,
    getClaim: blocked,
    submitClaim: blocked,
    attachDocument: blocked,
    startReview: blocked,
    decide: blocked,
    recordSettlement: blocked,
  };
  const execute = jest.fn().mockResolvedValue({ result: { id: 'stored' } });
  beforeAll(async () => {
    app = await start(['parts'], assets, insurance, claims, execute);
  });
  afterAll(async () => app.close());

  it.each(['insurance-policies', 'insurance-claims', 'insurance-claims/CLM_1'])(
    'denies reading %s before service entry',
    async (path) => {
      await request(app.getHttpServer())
        .get(ASSET + '/' + path)
        .expect(403);
      await request(app.getHttpServer())
        .head(ASSET + '/' + path.toUpperCase())
        .expect(403);
      expect(blocked).not.toHaveBeenCalled();
    },
  );

  it.each([
    ...TARGETS,
    ...CLAIM_WRITES,
    ['insurance-claims/CLM_1/review', {}],
    ['insurance-claims/CLM_1/decision', { decision: 'APPROVED', approvedAmountMinor: '25' }],
    ['insurance-claims/CLM_1/settlement', {}],
  ] as const)('denies writing %s before mutations or replay', async (path, body) => {
    await request(app.getHttpServer())
      .post(ASSET + '/' + path)
      .set('Idempotency-Key', KEY)
      .send(body)
      .expect(403);
    expect(execute).not.toHaveBeenCalled();
    expect(blocked).not.toHaveBeenCalled();
    expect(assets.attachDocument).not.toHaveBeenCalled();
  });

  it.each(['/v1/assets?expiringWithinDays=10', ASSET + '/timeline?category=INSURANCE'])(
    'rejects insurance filter on %s',
    async (path) => {
      await request(app.getHttpServer()).get(path).expect(403);
      await request(app.getHttpServer()).head(path).expect(403);
      expect(blocked).not.toHaveBeenCalled();
      expect(assets.timeline).not.toHaveBeenCalled();
    },
  );

  it('removes policy totals and claim attachments even with cache validators', async () => {
    const visible = { maintenanceMinor: '1', partsAndOrdersMinor: '2' };
    assets.dossier.mockResolvedValue({
      asset: {},
      compliance: { operable: true, activeInsurance: {} },
      costs: { ...visible, totalMinor: '9', entryCount: 2 },
      recentActivity: [{ category: 'INSURANCE' }],
      documents: [DOCUMENT],
    });
    assets.timeline.mockResolvedValue({
      items: [{ category: 'DOCUMENT', detail: { claimId: 'CLM_1', kind: 'OTHER' } }],
      nextCursor: 'next',
    });
    await request(app.getHttpServer())
      .get(ASSET + '/dossier')
      .set('If-None-Match', '*')
      .expect(200)
      .expect('Cache-Control', 'private, no-store')
      .expect({
        asset: {},
        compliance: { operable: true },
        costs: visible,
        recentActivity: [],
        documents: [],
      });
    await request(app.getHttpServer())
      .get(ASSET + '/timeline')
      .expect(200)
      .expect({ items: [], nextCursor: 'next' });
  });

  it('fails closed on an unexpected dossier shape', async () => {
    assets.dossier.mockResolvedValueOnce({ costs: { totalMinor: '917' } });
    const response = await request(app.getHttpServer())
      .get(ASSET + '/dossier')
      .expect(503);
    expect(response.text).not.toContain('totalMinor');
  });

  it('protects stored attachments that predate verification without repeating the write', async () => {
    const legacy = { ...DOCUMENT, kind: 'OTHER' };
    execute.mockResolvedValueOnce({ result: legacy });
    const response = await request(app.getHttpServer())
      .post(ASSET + '/documents')
      .set('Idempotency-Key', KEY)
      .send(legacy)
      .expect(503);
    expect(response.body.code).toBe('UPSTREAM_UNAVAILABLE');
    expect(response.text).not.toContain(legacy.documentId);
    expect(assets.attachDocument).not.toHaveBeenCalled();
  });

  it('still lists and records technical inspections and attaches their documents', async () => {
    assets.attachDocument.mockResolvedValueOnce({
      ...DOCUMENT,
      kind: 'TECHNICAL_INSPECTION',
      documentClass: 'INSPECTION_REPORT',
    });
    insurance.listInspections.mockResolvedValue([]);
    await request(app.getHttpServer())
      .get(ASSET + '/inspections')
      .expect(200, []);
    const inspection = {
      certificateNo: 'ABC',
      inspectedAt: POLICY.validFrom,
      validTo: POLICY.validTo,
      result: 'PASSED',
    };
    for (const [path, body] of [
      ['inspections', inspection],
      ['documents', { ...DOCUMENT, kind: 'TECHNICAL_INSPECTION' }],
    ] as const) {
      execute.mockImplementationOnce(executeFresh);
      await request(app.getHttpServer())
        .post(ASSET + '/' + path)
        .set('Idempotency-Key', KEY)
        .send(body)
        .expect(201);
    }
    expect(insurance.recordInspection).toHaveBeenCalledTimes(1);
    expect(assets.attachDocument).toHaveBeenCalledTimes(1);
  });
});

describe('insurance-enabled asset HTTP surface', () => {
  let app: INestApplication;
  const owner = {
    id: 'AST_1',
    organizationId: 'org-a',
    ownershipGeneration: 0,
    status: 'ACTIVE',
    deletedAt: null,
  };
  const scope = createTenantGuardExtension({
    scalarFkFamily: 'asset',
    scopedModels: TENANT_SCOPED_MODELS,
    datamodel: Prisma.dmmf.datamodel,
  }).query.$allModels.$allOperations;
  const findMany = jest.fn().mockResolvedValue([]);
  const findRefs = jest.fn().mockResolvedValue([]);
  const repository = new AssetRepository({
    client: {
      asset: {
        findFirst: (args: Record<string, unknown>) =>
          scope({
            model: 'Asset',
            operation: 'findFirst',
            args,
            query: async ({ where }) =>
              (where as { organizationId: string }).organizationId === owner.organizationId
                ? owner
                : null,
          }),
      },
      insurancePolicy: { findMany },
      insuranceClaim: { findMany },
      assetDocumentRef: { findMany: findRefs },
    },
  } as never);
  const assets = new AssetService(repository);
  const execute = jest.fn();
  beforeEach(() => {
    execute.mockReset().mockImplementation(executeFresh);
  });
  beforeAll(async () => {
    const insurance = createInsuranceService(repository, assets, {
      EXPIRY_WARNING_DAYS: 30,
      RASTA_PROVINCE_PROFILE: { provinceId: 'example', modules: ['insurance'] },
    });
    const claims = new ClaimService(repository, assets, insurance, {
      decisionRoles: [],
      approvalCeilingMinor: null,
    });
    app = await start(['insurance'], assets, insurance, claims, execute);
  });
  afterAll(async () => app.close());

  it.each(['insurance-policies', 'insurance-claims'])(
    'limits %s reads to the asset tenant',
    async (path) => {
      await request(app.getHttpServer())
        .get(ASSET + '/' + path)
        .expect(200, []);
      await request(app.getHttpServer())
        .get(ASSET + '/' + path)
        .set('test-org', 'org-b')
        .expect(404);
      expect(findMany).toHaveBeenCalledTimes(1);
    },
  );

  it.each([false, true])(
    'restricts populated history to the owner when no document is available (compare=%s)',
    async (compare) => {
      const where = { assetId: owner.id, organizationId: owner.organizationId, deletedAt: null };
      const { premiumMinor } = policyTerms;
      const row = {
        ...POLICY,
        ...where,
        id: CLAIM.policyId,
        ownershipGeneration: owner.ownershipGeneration,
        status: 'ACTIVE',
        validFrom: new Date(POLICY.validFrom),
        validTo: new Date(POLICY.validTo),
        documentId: DOCUMENT.documentId,
        premiumMinor: BigInt(premiumMinor),
        insuredValueMinor: null,
      };
      // After verification, the service rechecks coverage with a smaller
      // projection. Supply a stable second read without document or money data.
      const coverage = {
        ...where,
        id: row.id,
        ownershipGeneration: row.ownershipGeneration,
        coverage: row.coverage,
        insurerName: row.insurerName,
        policyNumber: row.policyNumber,
        status: row.status,
        validFrom: row.validFrom,
        validTo: row.validTo,
      };
      findMany.mockResolvedValueOnce([row]).mockResolvedValueOnce([coverage]);
      const bearer = 'synthetic-current';
      const checkId = 'c60497c9-57c5-45eb-8e38-b20496d66a36';
      const documentCheck = createHmac('sha256', bearer)
        .update(
          JSON.stringify([
            'rasta:insurance-document:v1',
            owner.organizationId,
            owner.id,
            checkId,
            DOCUMENT.documentId,
          ]),
        )
        .digest('base64url');
      const read = (organizationId: string) =>
        request(app.getHttpServer())
          .get(ASSET + '/insurance-policies')
          .set('test-org', organizationId)
          .set('Authorization', 'Bearer ' + bearer)
          .query(compare ? { checkId, documentCheck } : {});

      const response = await read(owner.organizationId).expect(200);
      expect(response.body).toMatchObject([{ id: CLAIM.policyId, premiumMinor }]);
      expect(response.headers['cache-control']).toContain('no-store');
      expect(response.body[0]).not.toHaveProperty('documentLink');
      expect(response.text).not.toContain(DOCUMENT.documentId);
      expect(response.text).not.toContain(documentCheck);
      expect(findMany.mock.calls).toEqual([
        [{ where, orderBy: { validTo: 'desc' } }],
        [{ where, select: Object.fromEntries(Object.keys(coverage).map((key) => [key, true])) }],
      ]);
      expect(findRefs).toHaveBeenCalledTimes(compare ? 1 : 0);
      const denied = await read('org-b').expect(404);
      expect(denied.text).not.toContain(premiumMinor);
      // A foreign tenant must not perform either read or a document lookup.
      expect(findMany).toHaveBeenCalledTimes(2);
      expect(findRefs).toHaveBeenCalledTimes(compare ? 1 : 0);
      if (compare) expect(findRefs).toHaveBeenCalledWith(expect.objectContaining({ where }));
      expect(execute).not.toHaveBeenCalled();
    },
  );

  it.each([...TARGETS, ...CLAIM_WRITES] as const)(
    'rejects new %s writes for another tenant',
    async (path, body) => {
      await request(app.getHttpServer())
        .post(ASSET + '/' + path)
        .set('test-org', 'org-b')
        .set('Idempotency-Key', KEY)
        .send(body)
        .expect(404);
    },
  );
});

const policyTerms = { ...POLICY, premiumMinor: '9007199254740993', insuredValueMinor: '0' };
const policyRecordedAt = '2025-12-25T00:00:00.000Z'; // Seven days before POLICY.validTo.
const inspectionTerms = {
  certificateNo: 'CERT-1',
  centerName: 'مرکز نمونه',
  inspectedAt: POLICY.validFrom,
  validTo: POLICY.validTo,
  result: 'PASSED',
  notes: 'شرح نمونه',
};
describe.each([
  {
    path: 'insurance-policies',
    endpoint: RECORD_POLICY_ENDPOINT,
    version: 'policy-v1',
    otherId: 'INS_01J0000000000000000000000B',
    terms: policyTerms,
    snapshot: { id: CLAIM.policyId, ...policyTerms, status: 'ACTIVE' },
    columns: {
      premiumMinor: BigInt(policyTerms.premiumMinor),
      insuredValueMinor: 0n,
      validFrom: new Date(POLICY.validFrom),
      createdAt: new Date(policyRecordedAt),
      deletedAt: null,
      status: 'EXPIRED',
    },
    mismatches: [
      { premiumMinor: '9007199254740992' },
      { insuredValueMinor: null },
      { status: 'EXPIRED' },
      { recordedAt: '2025-12-25T00:00:00.001Z' },
    ],
    corruptRows: [
      { premiumMinor: 9007199254740992n },
      { deletedAt: new Date() },
      { insurerName: 'دیگر' },
      { createdAt: new Date(Date.parse(policyRecordedAt) + 1) },
    ],
  },
  {
    path: 'inspections',
    endpoint: RECORD_INSPECTION_ENDPOINT,
    version: 'inspection-v1',
    otherId: 'INP_01J0000000000000000000000B',
    terms: inspectionTerms,
    snapshot: { id: 'INP_1', ...inspectionTerms },
    columns: { inspectedAt: new Date(inspectionTerms.inspectedAt) },
    mismatches: [{ notes: 'private' }, { result: 'FAILED' }, { centerName: null }],
    corruptRows: [{ certificateNo: 'other' }, { notes: null }, { result: 'FAILED' }],
  },
])('$path record replay', (fixture) => {
  const { path, endpoint, version, otherId, terms, snapshot, columns, mismatches, corruptRows } =
    fixture;
  let app: INestApplication;
  const asset = { id: 'AST_1', organizationId: 'org-a', deletedAt: null };
  const dto = { ...terms, documentId: DOCUMENT.documentId };
  const isPolicy = endpoint === RECORD_POLICY_ENDPOINT;
  const view = {
    ...snapshot,
    daysUntilExpiry: 7,
    ...(isPolicy ? { recordedAt: policyRecordedAt } : {}),
  };
  const scope = {
    assetId: asset.id,
    organizationId: asset.organizationId,
    createdBy: 'user-sample',
  };
  const binding = `${version}:${hashRequest({
    organizationId: scope.organizationId,
    caller: scope.createdBy,
    endpoint,
    key: KEY,
    request: { assetId: asset.id, ...dto },
    status: 201,
    view,
  })}`;
  const completion = { kind: 'REPLAY', status: 201, body: view, binding } as const;
  const row = {
    ...snapshot,
    ...columns,
    ...scope,
    documentId: dto.documentId,
    validTo: new Date(dto.validTo),
  };
  const findById = jest.fn();
  const findFirst = jest.fn();
  const create = jest.fn(({ data }: { data: object }) => {
    const inserted = { ...data, deletedAt: null };
    findFirst.mockResolvedValue(inserted);
    return inserted;
  });
  const updateMany = jest.fn().mockResolvedValue({ count: 1 });
  const tx = {
    insurancePolicy: { create },
    technicalInspection: { create },
    $queryRaw: jest.fn().mockResolvedValue([{ held: 1 }]),
    idempotencyKey: { updateMany },
  };
  const transaction = jest.fn((work: (client: typeof tx) => Promise<unknown>) => work(tx));
  const repository = {
    findById,
    transaction,
    lockAsset: jest.fn().mockResolvedValue({ ownershipGeneration: 1 }),
    enqueueEvent: jest.fn(),
    client: { insurancePolicy: { findFirst }, technicalInspection: { findFirst } },
  } as unknown as AssetRepository;
  const findDocument: jest.MockedFunction<DocumentLookup['find']> = jest.fn();
  findDocument.mockResolvedValue({
    id: dto.documentId,
    organizationId: asset.organizationId,
    status: 'REGISTERED',
    ownerResourceType: 'Asset',
    ownerResourceId: asset.id,
    documentClass: DOCUMENT.kind,
  });
  const assets = new AssetService(repository, undefined, undefined, { find: findDocument });
  jest.spyOn(assets, 'appendTimeline').mockResolvedValue(undefined);
  const insurance = new InsuranceService(repository, assets, 30, {
    provinceId: 'example',
    modules: ['insurance'],
  });
  const readCompletion = jest.fn();
  const insertClaim = jest.fn().mockRejectedValue({ code: 'P2002' });
  const claimDb = {
    client: { idempotencyKey: { findFirst: readCompletion } },
    transaction: (work: (client: object) => Promise<unknown>) =>
      work({
        $queryRaw: jest.fn(),
        idempotencyKey: { create: insertClaim },
      }),
  };
  const store = new IdempotencyStore(claimDb as never, {
    ASSET_IDEMPOTENCY_TTL_HOURS: 24,
    ASSET_IDEMPOTENCY_CLAIM_LEASE_SECONDS: 120,
  });
  const readClaim = store.claim.bind(store);
  const claim = jest.spyOn(store, 'claim');
  const bearer = 'synthetic-current';
  function signedReceipt(receipt: InsurancePolicyReceiptFields, token: string): object {
    // Independent v2 wire order from docs/runbooks/insurance-policy-receipts.md.
    const message = JSON.stringify([
      'rasta:insurance-policy-receipt:v2',
      asset.organizationId,
      asset.id,
      KEY.trim(),
      receipt.id,
      receipt.status,
      receipt.policyNumber,
      receipt.insurerName,
      receipt.coverage,
      receipt.validFrom,
      receipt.validTo,
      receipt.premiumMinor,
      receipt.insuredValueMinor,
      receipt.daysUntilExpiry,
    ]);
    const receiptProof = createHmac('sha256', token).update(message).digest('base64url');
    return { ...receipt, receiptProof };
  }

  function expectedReceipt(record: typeof view, token = bearer): object {
    if (!('policyNumber' in record)) return record;
    const { recordedAt, ...receipt } = record;
    expect(recordedAt).toBe(policyRecordedAt);
    return signedReceipt(receipt, token);
  }

  const retry = (body: object = dto) =>
    request(app.getHttpServer())
      .post(ASSET + '/' + path)
      .set('Authorization', 'Bearer ' + bearer)
      .set('Idempotency-Key', KEY)
      .send(body);

  beforeAll(async () => {
    app = await start(['insurance'], assets, insurance, {}, store.execute.bind(store));
  });
  beforeEach(() => {
    // Both new Date() (policy) and Date.now() (inspection) must see the same instant.
    jest.useFakeTimers({
      now: Date.parse(policyRecordedAt),
      doNotFake: ['nextTick', 'setImmediate'],
    });
    transaction.mockClear();
    updateMany.mockClear();
    findById.mockReset().mockResolvedValue(asset);
    findFirst.mockReset().mockResolvedValue(row);
    claim.mockReset().mockResolvedValue(completion);
  });
  afterEach(() => {
    jest.useRealTimers();
  });
  afterAll(async () => app.close());

  if (endpoint === RECORD_POLICY_ENDPOINT) {
    it('issues the portal contract on creation and verified replay with a rotated bearer', async () => {
      const { body, receipt, original, rotated } = policyWire;
      const snapshot = { ...body, ...receipt };
      const send = async (credential: typeof original): Promise<void> => {
        const verify = scopedPolicyReceiptSchema(
          policyWire.scope.organizationId,
          policyWire.scope.assetId,
          policyWire.scope.idempotencyKey,
          credential.bearer,
        );
        // The portal still accepts the shared v1 vectors while new replies must use v2.
        expect(
          verify.safeParse({ ...snapshot, receiptProof: credential.receiptProof }).success,
        ).toBe(true);
        const issued = await retry(body)
          .set('Authorization', 'Bearer ' + credential.bearer)
          .expect(201, signedReceipt(snapshot, credential.bearer));
        expect(verify.safeParse(issued.body).success).toBe(true);
      };
      // Pin only the generated ID and countdown. Both requests go through the
      // real claim, completion binding, policy service and HTTP serializer.
      const ids = jest.requireActual<typeof Ulid>('ulid');
      const nextId = jest.spyOn(ids, 'ulid').mockReturnValueOnce(receipt.id.slice('INS_'.length));
      const expiry = Date.parse(body.validTo);
      jest.setSystemTime(expiry - 1);
      try {
        claim.mockImplementation(readClaim);
        insertClaim.mockResolvedValueOnce({});
        await send(original);
        const [{ data: pending }] = insertClaim.mock.calls[0];
        const [{ data: completed }] = updateMany.mock.calls[0];
        expect(pending).toMatchObject({
          organizationId: policyWire.scope.organizationId,
          key: policyWire.scope.idempotencyKey,
          endpoint,
        });
        expect(completed.responseBody).toStrictEqual({
          ...snapshot,
          recordedAt: new Date(expiry - 1).toISOString(),
        });
        readCompletion.mockResolvedValueOnce({ ...pending, ...completed });
        jest.setSystemTime(expiry + 1);
        await send(rotated);
        expect(findFirst).toHaveBeenCalledTimes(2);
        expect(findDocument).not.toHaveBeenCalled();
        expect(create).toHaveBeenCalledTimes(1);
        expect(updateMany).toHaveBeenCalledTimes(1);
        expect(repository.enqueueEvent).toHaveBeenCalledTimes(1);
        expect(assets.appendTimeline).toHaveBeenCalledTimes(1);
      } finally {
        nextId.mockRestore();
      }
    });

    it('requires a single bearer before claiming or replaying a policy', async () => {
      await retry().unset('Authorization').expect(401);
      await retry().set('Authorization', 'Bearer one, Bearer two').expect(401);
      expect(claim).not.toHaveBeenCalled();
      expect(transaction).not.toHaveBeenCalled();
    });
  }

  it('rejects unauthorized roles and invisible assets before consulting the key', async () => {
    await retry().set('test-role', 'DRIVER').expect(403);
    expect(findById).not.toHaveBeenCalled();
    findById.mockResolvedValueOnce(null);
    await retry().expect(404);
    await retry().set('test-org', 'org-b').expect(404);
    findById.mockResolvedValueOnce({ ...asset, deletedAt: new Date() });
    await retry().expect(404);
    findById.mockResolvedValueOnce({ ...asset, id: 'AST_2' });
    await retry().expect(404);
    expect(claim).not.toHaveBeenCalled();
    expect(findFirst).not.toHaveBeenCalled();
  });

  it('checks ownership again after waiting for a completion', async () => {
    findById.mockResolvedValueOnce(asset).mockResolvedValueOnce(null);
    await retry().expect(404);
    expect(claim).toHaveBeenCalledTimes(1);
    expect(findFirst).not.toHaveBeenCalled();
  });

  it('rejects corrupt completions without disclosing stored values', async () => {
    for (const patch of [
      ...mismatches,
      ...(isPolicy ? [{ ...scope, private: 'hidden' }] : []),
      { validTo: POLICY.validFrom },
      { daysUntilExpiry: 'private' },
      { id: '' },
    ]) {
      claim.mockResolvedValueOnce({ ...completion, body: { ...view, ...patch } });
      const response = await retry().expect(503);
      expect(response.text).not.toMatch(/private|hidden|recordedAt|receiptProof/);
    }
    expect(transaction).not.toHaveBeenCalled();
  });

  it('rejects a matching record and snapshot for different submitted terms', async () => {
    await retry({ ...dto, validTo: '2027-01-01T00:00:00Z' }).expect(503);
    expect(transaction).not.toHaveBeenCalled();
  });

  it('requires the matching live record even if the lookup returns a foreign row', async () => {
    // Policy rows are checked at signing (500), inspections in the replay guard (503).
    for (const patch of [
      null,
      ...corruptRows,
      { id: 'other' },
      { organizationId: 'org-b' },
      { assetId: 'AST_2' },
      { createdBy: 'other' },
      { documentId: null },
      { validTo: new Date(POLICY.validFrom) },
      { validTo: null },
    ]) {
      findFirst.mockResolvedValueOnce(patch === null ? null : { ...row, ...patch });
      const rejected = await retry().expect(isPolicy ? 500 : 503);
      expect(rejected.body.code).toBe(isPolicy ? 'INTERNAL_ERROR' : 'UPSTREAM_UNAVAILABLE');
      expect(rejected.text).not.toMatch(/receiptProof|recordedAt|900719925474099/);
    }
    expect(transaction).not.toHaveBeenCalled();
  });

  it('projects only the original public snapshot from a scoped lookup', async () => {
    if (!isPolicy) {
      claim.mockResolvedValueOnce({
        ...completion,
        body: { ...view, ...scope, private: 'hidden' },
      });
    }
    await retry().expect(201, expectedReceipt(view));
    expect(findFirst).toHaveBeenCalledWith({
      where: expect.objectContaining({
        ...scope,
        id: view.id,
        asset: { organizationId: asset.organizationId, deletedAt: null },
      }),
    });
    expect(transaction).not.toHaveBeenCalled();
  });

  describe('committed response binding', () => {
    it('replays the original countdown across expiry without duplicating effects', async () => {
      const halfHour = 30 * 60 * 1000;
      const expiry = Date.now() + halfHour;
      const body = { ...dto, validTo: new Date(expiry).toISOString() };
      claim.mockResolvedValueOnce({ kind: 'PROCEED', token: 'test-token' });
      const first = await retry(body).expect(201);
      expect(first.body.daysUntilExpiry).toBe(1);
      const [{ where, data }] = updateMany.mock.calls[0];
      expect(data.responseBody).not.toHaveProperty('receiptProof');
      expect(first.body).toEqual(expectedReceipt(data.responseBody));
      expect(where).toMatchObject({
        organizationId: scope.organizationId,
        endpoint,
        key: KEY,
        state: 'IN_PROGRESS',
        claimToken: 'test-token',
      });
      expect(data).toMatchObject({
        state: 'COMPLETED',
        claimToken: expect.stringMatching(new RegExp(`^${version}:[0-9a-f]{64}$`)),
        responseStatus: 201,
        responseBody: expect.objectContaining({ id: first.body.id, daysUntilExpiry: 1 }),
      });
      jest.setSystemTime(expiry + halfHour);
      const completed = {
        ...data,
        requestHash: hashRequest({
          caller: scope.createdBy,
          body: { assetId: asset.id, ...body },
        }),
      };
      readCompletion.mockResolvedValueOnce(completed);
      claim.mockImplementationOnce(readClaim);
      const refreshed = 'synthetic-refreshed';
      await retry(body)
        .set('Authorization', 'Bearer ' + refreshed)
        .expect(201, expectedReceipt(data.responseBody, refreshed));
      expect(readCompletion).toHaveBeenCalledWith({
        where: { organizationId: scope.organizationId, endpoint, key: KEY },
      });
      // Even a countdown that matches the retry clock was never issued.
      readCompletion.mockResolvedValueOnce({
        ...completed,
        responseBody: { ...data.responseBody, daysUntilExpiry: 0 },
      });
      claim.mockImplementationOnce(readClaim);
      await retry(body).expect(503);
      if (isPolicy) {
        expect(findDocument).toHaveBeenCalledTimes(1);
        expect(findDocument).toHaveBeenCalledWith(dto.documentId, scope.organizationId);
      }
      expect(findFirst).toHaveBeenCalledTimes(isPolicy ? 2 : 1);
      expect(create).toHaveBeenCalledTimes(1);
      expect(repository.enqueueEvent).toHaveBeenCalledTimes(1);
      expect(assets.appendTimeline).toHaveBeenCalledTimes(1);
      expect(transaction).toHaveBeenCalledTimes(1);
      expect(updateMany).toHaveBeenCalledTimes(1);
    });

    it('rejects a complete snapshot and binding copied from a different key', async () => {
      await retry().set('Idempotency-Key', 'another-record-key').expect(503);
      expect(findFirst).not.toHaveBeenCalled();
      expect(transaction).not.toHaveBeenCalled();
    });

    it('rejects a substituted record ID even when all other fields match', async () => {
      const id = otherId;
      findFirst.mockResolvedValue({ ...row, id });
      claim.mockResolvedValue({ ...completion, body: { ...view, id } });
      const rejected = await retry().expect(503);
      expect(rejected.body.code).toBe('UPSTREAM_UNAVAILABLE');
      expect(rejected.text).not.toContain(id);
      expect(findFirst).not.toHaveBeenCalled();
      expect(transaction).not.toHaveBeenCalled();
    });

    it('rejects changed historical countdowns and unbound legacy completions', async () => {
      for (const daysUntilExpiry of [view.daysUntilExpiry + 1, 999999]) {
        claim.mockResolvedValueOnce({ ...completion, body: { ...view, daysUntilExpiry } });
        const rejected = await retry().expect(503);
        expect(rejected.body.code).toBe('UPSTREAM_UNAVAILABLE');
        expect(rejected.text).not.toContain(view.id);
        expect(rejected.text).not.toContain(policyTerms.premiumMinor);
      }
      claim.mockResolvedValueOnce({ ...completion, binding: undefined });
      await retry().expect(503);
      claim.mockResolvedValueOnce({ ...completion, binding: 'legacy-claim-token' });
      await retry().expect(503);
      expect(findFirst).not.toHaveBeenCalled();
      expect(transaction).not.toHaveBeenCalled();
    });
  });

  it('replays the actual fenced 201 without a second write', async () => {
    const body = {
      ...terms,
      validTo: '2099-01-01T00:00:00Z',
      premiumMinor: undefined,
      insuredValueMinor: undefined,
      centerName: undefined,
      notes: undefined,
    };
    claim.mockResolvedValueOnce({ kind: 'PROCEED', token: 'test-token' });
    const first = await retry(body).expect(201);
    const [{ data }] = updateMany.mock.calls[0];
    claim.mockResolvedValueOnce({
      kind: 'REPLAY',
      status: data.responseStatus,
      body: data.responseBody,
      binding: data.claimToken,
    });
    await retry(body).expect(201, first.body);
    expect(transaction).toHaveBeenCalledTimes(1);
    expect(findFirst).toHaveBeenCalledTimes(isPolicy ? 2 : 1);
  });
});

describe.each(['parts', 'insurance'])('attachment replay with %s enabled', (moduleName) => {
  let app: INestApplication;
  const asset = { id: 'AST_1', organizationId: 'org-a' };
  const kind = moduleName === 'parts' ? 'OTHER' : 'INSURANCE_POLICY';
  const dto = { ...DOCUMENT, kind, issuedAt: POLICY.validFrom };
  const document = {
    id: dto.documentId,
    organizationId: asset.organizationId,
    status: 'REGISTERED',
    ownerResourceType: 'Asset',
    ownerResourceId: asset.id,
    documentClass: kind,
  };
  let view: typeof dto & { id: string; documentClass: string; expiresAt: null };
  const claims = new Map<string, Record<string, unknown>>();
  const refs = new Map<string, object>();
  const idempotencyKey = {
    create: jest.fn(({ data }: { data: { key: string } }) => {
      if (claims.has(data.key)) throw Object.assign(new Error('duplicate'), { code: 'P2002' });
      claims.set(data.key, { ...data });
    }),
    updateMany: jest.fn(({ where, data }: { where: { key: string }; data: object }) => {
      claims.set(where.key, { ...claims.get(where.key), ...data });
      return { count: 1 };
    }),
    findFirst: jest.fn(({ where }: { where: { key: string } }) => claims.get(where.key)),
  };
  const create = jest.fn(({ data }: { data: { id: string } }) => {
    refs.set(data.id, { ...data, deletedAt: null });
    return data;
  });
  const tx = {
    assetDocumentRef: { create },
    idempotencyKey,
    $queryRaw: jest.fn().mockResolvedValue([{ held: 1 }]),
  };
  const transaction = (work: (client: typeof tx) => Promise<unknown>): Promise<unknown> => work(tx);
  const findById = jest.fn();
  const findFirst = jest.fn();
  const find = jest.fn();
  const enqueueEvent = jest.fn();
  const assets = new AssetService(
    {
      findById,
      transaction,
      enqueueEvent,
      lockAsset: jest.fn().mockResolvedValue(asset),
      client: { assetDocumentRef: { findFirst } },
    } as never,
    undefined,
    undefined,
    { find },
  );
  const attach = jest.spyOn(assets, 'attachDocument');
  const store = new IdempotencyStore({ transaction, client: { idempotencyKey } } as never, {
    ASSET_IDEMPOTENCY_TTL_HOURS: 24,
    ASSET_IDEMPOTENCY_CLAIM_LEASE_SECONDS: 120,
  });
  const claim = jest.spyOn(store, 'claim');
  const retry = (key = KEY) =>
    request(app.getHttpServer())
      .post(ASSET + '/documents')
      .set('Idempotency-Key', key)
      .send(dto);

  beforeAll(async () => {
    jest.spyOn(assets, 'appendTimeline').mockResolvedValue(undefined);
    app = await start([moduleName], assets, {}, {}, store.execute.bind(store));
  });
  beforeEach(async () => {
    claims.clear();
    refs.clear();
    findById.mockReset().mockResolvedValue(asset);
    find.mockReset().mockResolvedValue(document);
    findFirst
      .mockReset()
      .mockImplementation(({ where }: { where: { id: string } }) => refs.get(where.id));
    const first = await retry().expect(201);
    view = { ...dto, id: first.body.id, documentClass: kind, expiresAt: null };
    expect(first.body).toEqual(view);
    jest.clearAllMocks();
  });
  afterEach(() => {
    expect(attach).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
    expect(enqueueEvent).not.toHaveBeenCalled();
    expect(assets.appendTimeline).not.toHaveBeenCalled();
    expect(idempotencyKey.updateMany).not.toHaveBeenCalled();
  });
  afterAll(async () => app.close());

  it('rejects swapped IDs across identical attachments by one actor', async () => {
    const otherKey = 'second-attachment-key';
    const second = await retry(otherKey).expect(201);
    expect(second.body.id).not.toBe(view.id);
    expect(second.body).toEqual({ ...view, id: expect.any(String) });
    expect(create).toHaveBeenCalledTimes(1);
    expect(idempotencyKey.updateMany).toHaveBeenCalledTimes(1);
    jest.clearAllMocks();
    await retry().expect(201, view);
    await retry(otherKey).expect(201, second.body);
    findFirst.mockClear();

    const firstClaim = claims.get(KEY)!;
    const secondClaim = claims.get(otherKey)!;
    claims.set(KEY, { ...firstClaim, responseBody: secondClaim.responseBody });
    claims.set(otherKey, { ...secondClaim, responseBody: firstClaim.responseBody });
    for (const key of [KEY, otherKey]) {
      const rejected = await retry(key).expect(503);
      expect(rejected.body.code).toBe('UPSTREAM_UNAVAILABLE');
      expect(rejected.text).not.toContain(view.id);
      expect(rejected.text).not.toContain(second.body.id);
    }
    claims.set(KEY, { ...secondClaim, key: KEY });
    await retry().expect(503);
    expect(findFirst).not.toHaveBeenCalled();
  });

  it('fails closed on a legacy key without a response binding', async () => {
    claims.set(KEY, { ...claims.get(KEY), claimToken: 'legacy-claim-token' });
    await retry().expect(503);
    expect(findFirst).not.toHaveBeenCalled();
  });

  it('refuses another caller and revokes replay after an ownership transfer', async () => {
    await retry().expect(201, view);
    await retry().set('test-user', 'another-user').expect(409);
    findById.mockResolvedValue({ ...asset, organizationId: 'org-b' });
    const answer = await retry().expect(404);
    expect(answer.text).not.toContain(view.id);
    expect(claim).toHaveBeenCalledTimes(2);
    expect(findFirst).toHaveBeenCalledTimes(1);
  });

  it('rejects unauthorized roles and missing or foreign assets before key lookup', async () => {
    await retry().set('test-role', 'DRIVER').expect(403);
    expect(findById).not.toHaveBeenCalled();
    findById.mockResolvedValueOnce(null);
    await retry().expect(404);
    await retry().set('test-org', 'org-b').expect(404);
    expect(find).not.toHaveBeenCalled();
    expect(claim).not.toHaveBeenCalled();
  });

  it.each([
    null,
    { ...document, organizationId: 'org-b' },
    { ...document, ownerResourceId: 'AST_2' },
    { ...document, status: 'DELETED' },
    { ...document, documentClass: kind === 'OTHER' ? 'INSURANCE_POLICY' : 'OTHER' },
  ])('refuses inaccessible documents before key lookup %#', async (result) => {
    find.mockResolvedValueOnce(result);
    await retry().expect(404);
    expect(claim).not.toHaveBeenCalled();
  });

  it.each(['asset', 'document'])('rechecks the %s after waiting for the key', async (target) => {
    claim.mockImplementationOnce(async () => {
      (target === 'asset' ? findById : find).mockResolvedValue(null);
      return { kind: 'REPLAY', status: 201, body: view };
    });
    await retry().expect(404);
    expect(claim).toHaveBeenCalledTimes(1);
    expect(findFirst).not.toHaveBeenCalled();
  });

  it.each([null, 200, 500])('rejects a stored status of %s', async (status) => {
    claims.set(KEY, { ...claims.get(KEY), responseStatus: status });
    await retry().expect(503);
    expect(findFirst).not.toHaveBeenCalled();
  });

  it.each([
    null,
    { id: '' },
    { documentId: 'DOC_private' },
    { kind: 'MANUAL' },
    { documentClass: kind === 'OTHER' ? 'INSURANCE_POLICY' : 'OTHER' },
    { title: 'private' },
    { issuedAt: null },
    { expiresAt: POLICY.validTo },
  ])('rejects corrupt stored terms %# without disclosing the body', async (change) => {
    const body = change && { ...view, ...change, private: 'private' };
    claims.set(KEY, { ...claims.get(KEY), responseBody: body });
    const answer = await retry().expect(503);
    expect(answer.text).not.toContain('private');
    expect(findFirst).not.toHaveBeenCalled();
  });

  it.each([
    null,
    { deletedAt: new Date(POLICY.validTo) },
    { id: 'ADR_2' },
    { organizationId: 'org-b' },
    { assetId: 'AST_2' },
    { createdBy: 'another-user' },
    { documentId: 'DOC_2' },
    { kind: 'MANUAL' },
    { title: 'عنوان دیگر' },
    { issuedAt: null },
    { expiresAt: new Date(POLICY.validTo) },
  ])('requires the matching committed reference and terms %#', async (change) => {
    findFirst.mockResolvedValueOnce(change && { ...refs.get(view.id), ...change });
    await retry().expect(503);
    expect(findFirst).toHaveBeenCalledTimes(1);
  });

  it('projects only the original public fields of a verified reference', async () => {
    claims.set(KEY, {
      ...claims.get(KEY),
      responseBody: { ...view, claimId: 'private', amountMinor: '123' },
    });
    await retry().expect(201, view);
    expect(find).toHaveBeenCalledTimes(2);
    expect(find).toHaveBeenCalledWith(dto.documentId, asset.organizationId);
    expect(findFirst).toHaveBeenCalledWith({
      where: {
        organizationId: asset.organizationId,
        assetId: asset.id,
        id: view.id,
        createdBy: 'user-sample',
        deletedAt: null,
        asset: { organizationId: asset.organizationId, deletedAt: null },
      },
    });
  });
});

describe.each([false, true])('direct lifecycle refusals with insurance=%s', (enabled) => {
  let app: INestApplication;
  const asset = { id: 'AST_1', organizationId: 'org-a', version: 1 };
  const transfer = { toOrganizationId: 'ORG-TEST-0002', reason: 'درخواست انتقال مالکیت' };
  const findById = jest.fn();
  const findActivePolicy = jest.fn();
  const findFirst = jest.fn();
  const create = jest.fn();
  const transaction = jest.fn(async (work: (tx: object) => Promise<unknown>) =>
    work({ assetTransfer: { create } }),
  );
  const hasOpenClaims = jest.fn(async () => true);
  const release = jest.fn(async () => undefined);
  beforeAll(async () => {
    const repository = {
      findById,
      ownershipGeneration: async () => 0,
      findActivePolicy,
      client: { assetDocumentRef: { findFirst } },
      findOrganizationRef: async () => ({ status: 'ACTIVE' }),
      transaction,
      compareAndSetStatus: async () => 1,
      databaseClock: async () => new Date(POLICY.validFrom),
      hasOpenClaims,
    };
    const service = new AssetService(repository as unknown as AssetRepository, undefined, {
      now: () => 0,
      fenceTtlSeconds: 600,
      ask: async () => ({ clear: true }),
      release,
    });
    app = await start(enabled ? ['insurance'] : ['parts'], service, {}, {}, jest.fn());
  });
  afterAll(async () => app.close());

  describe.each(['activate', 'status'])('POST %s', (operation) => {
    const dto =
      operation === 'activate'
        ? { expectedVersion: 1 }
        : { expectedVersion: 1, status: 'ACTIVE', reason: 'بازگشت به خدمت' };

    it.each([
      { policy: false, document: true },
      { policy: false, document: false },
      { policy: true, document: false },
    ])('still refuses policy=$policy, ownership=$document', async ({ policy, document }) => {
      findById.mockResolvedValue({
        ...asset,
        status: operation === 'activate' ? 'REGISTERED' : 'IDLE',
      });
      findActivePolicy.mockResolvedValue(policy ? POLICY : null);
      findFirst.mockResolvedValue(document ? { kind: 'OWNERSHIP_TITLE' } : null);
      const response = await request(app.getHttpServer())
        .post(ASSET + '/' + operation)
        .send(dto)
        .expect(422);
      const missing = [];
      if (!policy) missing.push('an insurance policy currently in force');
      if (!document) missing.push('an ownership title or registration card');
      const restricted = document
        ? 'شرایط فعال‌سازی دستگاه کامل نیست.'
        : 'برای فعال‌سازی دستگاه، سند مالکیت یا کارت شناسایی دستگاه را ثبت کنید.';
      expect(response.body).toEqual({
        code: 'BUSINESS_RULE_VIOLATION',
        message: enabled
          ? 'The asset cannot be activated without ' + missing.join(' and ') + '.'
          : restricted,
        correlationId: 'corr-sample',
        timestamp: expect.any(String),
      });
      expect(findActivePolicy).toHaveBeenCalledTimes(1);
      expect(transaction).not.toHaveBeenCalled();
    });

    it('preserves optimistic locking before checking the policy', async () => {
      findById.mockResolvedValue({ ...asset, version: 2 });
      const response = await request(app.getHttpServer())
        .post(ASSET + '/' + operation)
        .send(dto)
        .expect(409);
      expect(response.body.code).toBe('OPTIMISTIC_LOCK_FAILED');
      expect(findActivePolicy).not.toHaveBeenCalled();
    });
  });

  it('keeps the role gate and refuses a transfer with an open claim under the lock', async () => {
    findById.mockResolvedValue({ ...asset, status: 'ACTIVE' });
    await request(app.getHttpServer())
      .post(ASSET + '/transfer')
      .send(transfer)
      .expect(403);
    expect(findById).not.toHaveBeenCalled();
    const response = await request(app.getHttpServer())
      .post(ASSET + '/transfer')
      .set('test-role', 'ORGANIZATION_ADMIN')
      .send(transfer)
      .expect(422);
    expect(response.body).toEqual({
      code: 'BUSINESS_RULE_VIOLATION',
      message: enabled
        ? 'The asset has an insurance claim that is still open. Decide or settle it before transferring the asset.'
        : 'در حال حاضر انتقال مالکیت دستگاه امکان‌پذیر نیست.',
      correlationId: 'corr-sample',
      timestamp: expect.any(String),
    });
    expect(hasOpenClaims).toHaveBeenCalledTimes(1);
    expect(create).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledTimes(2);
  });
});

describe('asset registration replay', () => {
  const path = '/v1/assets';
  const registration = {
    name: 'لودر نمونه',
    type: 'LOADER',
    specifications: { engine: { cylinders: 6, model: 'test' } },
  };
  const createdAt = new Date('2026-01-01T00:00:00.000Z');
  let app: INestApplication;
  let claim: Record<string, unknown> | undefined;
  let original: Record<string, unknown>;
  let row: Record<string, unknown>;
  // Prisma materializes Json inputs before either the registration row or
  // its completed receipt can be read. Preserve Date objects in other columns.
  const storedJson = (value: unknown): unknown => JSON.parse(JSON.stringify(value));
  const create = jest.fn(({ data }: { data: { specifications: unknown } }) => {
    row = {
      ...data,
      specifications: storedJson(data.specifications),
      version: 1,
      createdAt,
      updatedAt: createdAt,
      deletedAt: null,
    };
    return row;
  });
  const idempotencyKey = {
    create: jest.fn(({ data }: { data: object }) => {
      if (claim) throw Object.assign(new Error('duplicate'), { code: 'P2002' });
      claim = { ...data };
    }),
    updateMany: jest.fn(({ data }: { data: { responseBody?: unknown } }) => {
      claim = {
        ...claim,
        ...data,
        ...('responseBody' in data ? { responseBody: storedJson(data.responseBody) } : {}),
      };
      return { count: 1 };
    }),
    findFirst: jest.fn(() => claim),
  };
  const tx = {
    asset: { create },
    idempotencyKey,
    $queryRaw: jest.fn().mockResolvedValue([{ held: 1 }]),
  };
  const transaction = (work: (client: typeof tx) => Promise<unknown>): Promise<unknown> => work(tx);
  const findById = jest.fn(async (id: string): Promise<object | null> => ({ ...row, id }));
  const enqueueEvent = jest.fn();
  const assets = new AssetService({
    transaction,
    findById,
    enqueueEvent,
  } as unknown as AssetRepository);
  const store = new IdempotencyStore({ transaction, client: { idempotencyKey } } as never, {
    ASSET_IDEMPOTENCY_TTL_HOURS: 24,
    ASSET_IDEMPOTENCY_CLAIM_LEASE_SECONDS: 120,
  });
  const post = (body: object = registration, key = KEY) =>
    request(app.getHttpServer()).post(path).set('Idempotency-Key', key).send(body);

  beforeAll(async () => {
    jest.spyOn(assets, 'appendTimeline').mockResolvedValue(undefined);
    app = await start(['parts'], assets, {}, {}, store.execute.bind(store));
  });
  afterAll(async () => app.close());
  beforeEach(async () => {
    jest.clearAllMocks();
    claim = undefined;
    original = (await post().expect(201)).body;
  });
  afterEach(() => {
    expect(create).toHaveBeenCalledTimes(1);
    expect(enqueueEvent).toHaveBeenCalledTimes(1);
    expect(assets.appendTimeline).toHaveBeenCalledTimes(1);
    expect(idempotencyKey.updateMany).toHaveBeenCalledTimes(1);
  });

  it('rejects another visible ID even for the same creator and creation time', async () => {
    const id = 'AST_01J0000000000000000000000A';
    claim = { ...claim, responseBody: { ...original, id } };
    await post().expect(503);
    expect(findById).not.toHaveBeenCalled();
  });

  it('returns only the original public 201 after edits and reordered request fields', async () => {
    row = { ...row, name: 'نام جدید', version: 2, status: 'ACTIVE', specifications: {} };
    claim = { ...claim, responseBody: { ...original, privateNote: 'hidden', createdBy: 'other' } };
    const response = await post({
      ...registration,
      specifications: { engine: { model: 'test', cylinders: 6 } },
    }).expect(201);
    expect(response.body).toEqual(original);
    expect(findById).toHaveBeenCalledWith(original.id);
  });

  it.each([
    { organizationId: 'org-b' },
    { name: 'hidden' },
    { version: 2 },
    { specifications: { privateNote: 'hidden' } },
    { updatedAt: '2026-02-01T00:00:00.000Z' },
  ])('refuses substituted registration fields %j', async (changes) => {
    claim = { ...claim, responseBody: { ...original, ...changes, privateNote: 'hidden' } };
    const response = await post().expect(503);
    expect(response.text).not.toContain('hidden');
  });

  it.each([{ responseBody: null }, { responseStatus: 200 }, { claimToken: 'unbound' }])(
    'fails closed on a malformed or unbound completed claim %j',
    async (changes) => {
      claim = { ...claim, ...changes };
      await post().expect(503);
    },
  );

  it('rechecks tenant ownership and deletion, including transfer away', async () => {
    expect(row.specifications).toStrictEqual(registration.specifications);
    expect(claim?.responseBody).toStrictEqual(original);
    findById.mockResolvedValueOnce(null);
    await post().expect(404);
    expect(findById).toHaveBeenCalledWith(original.id);
    row = { ...row, organizationId: 'org-b' };
    await post().expect(404);
    row = { ...row, organizationId: 'org-a', deletedAt: createdAt };
    await post().expect(404);
    await post().set('test-org', 'org-b').expect(503);
    expect(idempotencyKey.findFirst).toHaveBeenLastCalledWith({
      where: { organizationId: 'org-b', endpoint: 'POST /v1/assets', key: KEY },
    });
  });

  it('rejects a snapshot copied to a claim for a different location or actor', async () => {
    const body = { ...registration, location: { siteName: 'محل نمونه' } };
    claim = { ...claim, requestHash: hashRequest({ caller: 'user-sample', body }) };
    await post(body).expect(503);

    const caller = 'another-user';
    claim = { ...claim, requestHash: hashRequest({ caller, body: registration }) };
    row = { ...row, createdBy: caller };
    await post().set('test-user', caller).expect(503);
    expect(findById).not.toHaveBeenCalled();
  });

  it('rejects a replaced asset, a transplanted claim, changed input and unauthorized callers', async () => {
    await post().set('test-role', 'DRIVER').expect(403);
    await post().set('test-user', 'another-user').expect(409);
    await post({ ...registration, name: 'نام دیگر' }).expect(409);
    await post(registration, 'another-key').expect(503);
    row = { ...row, createdBy: 'another-user' };
    await post().expect(503);
    row = { ...row, createdBy: 'user-sample', createdAt: new Date('2026-02-01T00:00:00.000Z') };
    await post().expect(503);
  });
});

describe('insurance claim submission receipts', () => {
  const path = ASSET + '/insurance-claims';
  const dto = { ...CLAIM, claimedAmountMinor: '9007199254740993', claimNumber: 'CASE-1' };
  const asset = { id: 'AST_1', organizationId: 'org-a', deletedAt: null };
  let app: INestApplication;
  let receipt: Record<string, unknown> | undefined;
  let row: Record<string, unknown>;
  const idempotencyKey = {
    create: jest.fn(({ data }: { data: object }) => {
      if (receipt) throw Object.assign(new Error('duplicate'), { code: 'P2002' });
      receipt = { ...data };
    }),
    updateMany: jest.fn(({ data }: { data: object }) => {
      receipt = { ...receipt, ...data };
      return { count: 1 };
    }),
    findFirst: jest.fn(() => receipt),
    deleteMany: jest.fn(({ where }: { where: Record<string, unknown> }) => {
      if (!receipt || !Object.entries(where).every(([key, value]) => receipt?.[key] === value)) {
        return { count: 0 };
      }
      receipt = undefined;
      return { count: 1 };
    }),
  };
  const inserted = (data: object) => ({
    approvedAmountMinor: null,
    decidedAt: null,
    decidedBy: null,
    decisionNotes: null,
    settledAt: null,
    settlementReference: null,
    ...data,
    createdAt: new Date(),
    updatedAt: new Date(),
  });
  const insuranceClaim = {
    create: jest.fn(({ data }: { data: object }) => {
      row = inserted(data);
      return row;
    }),
    findFirst: jest.fn(() => row),
  };
  const tx = {
    idempotencyKey,
    insuranceClaim,
    insurancePolicy: {
      findFirst: jest.fn().mockResolvedValue({
        ...asset,
        id: CLAIM.policyId,
        assetId: asset.id,
        status: 'ACTIVE',
        coverage: POLICY.coverage,
        ownershipGeneration: 0,
        validFrom: new Date(POLICY.validFrom),
        validTo: new Date(POLICY.validTo),
      }),
    },
    $queryRaw: jest.fn().mockResolvedValue([{ held: 1 }]),
  };
  const transaction = (work: (client: typeof tx) => Promise<unknown>): Promise<unknown> => work(tx);
  const findById = jest.fn();
  const enqueueEvent = jest.fn();
  const repository = {
    client: tx,
    transaction,
    findById,
    enqueueEvent,
    lockAsset: jest.fn().mockResolvedValue({ ownershipGeneration: 0 }),
  } as unknown as AssetRepository;
  const assets = new AssetService(repository);
  const append = jest.spyOn(assets, 'appendTimeline').mockResolvedValue(undefined);
  const insurance = new InsuranceService(repository, assets, 30, {
    provinceId: 'example',
    modules: ['insurance'],
  });
  const claims = new ClaimService(repository, assets, insurance, {
    decisionRoles: [],
    approvalCeilingMinor: null,
  });
  const store = new IdempotencyStore({ transaction, client: tx } as never, {
    ASSET_IDEMPOTENCY_TTL_HOURS: 24,
    ASSET_IDEMPOTENCY_CLAIM_LEASE_SECONDS: 120,
  });
  const submit = (body: object = dto, url = path) =>
    request(app.getHttpServer()).post(url).set('Idempotency-Key', KEY).send(body);

  beforeAll(async () => {
    app = await start(['insurance'], assets, insurance, claims, store.execute.bind(store));
  });
  afterAll(async () => app.close());
  beforeEach(() => {
    receipt = undefined;
    findById.mockReset().mockResolvedValue(asset);
    jest.clearAllMocks();
  });

  it.each([undefined, 'short', 'x'.repeat(256)])(
    'rejects invalid key %# before reservation',
    async (key) => {
      const req = request(app.getHttpServer()).post(path);
      if (key) req.set('Idempotency-Key', key);
      const response = await req.send(dto).expect(400);
      expect(response.body.code).toBe('VALIDATION_FAILED');
      expect(idempotencyKey.create).not.toHaveBeenCalled();
    },
  );

  it('releases the key on a substituted settlement reference and publishes only the retry', async () => {
    insuranceClaim.create.mockImplementationOnce(({ data }) => ({
      ...inserted(data),
      settlementReference: 'private-test-reference',
    }));
    const failure = await submit().expect(500);
    expect(failure.body.code).toBe('INTERNAL_ERROR');
    expect(failure.text).not.toContain('private-test-reference');
    expect(failure.text).not.toContain(dto.claimedAmountMinor);
    expect(receipt).toBeUndefined();
    expect(idempotencyKey.updateMany).not.toHaveBeenCalled();
    expect(enqueueEvent).not.toHaveBeenCalled();
    expect(append).not.toHaveBeenCalled();

    const retry = await submit().expect(201);
    expect(retry.body).toMatchObject({ ...dto, status: 'SUBMITTED', settlementReference: null });
    await submit().expect(201, retry.body);
    expect(insuranceClaim.create).toHaveBeenCalledTimes(2);
    expect(idempotencyKey.updateMany).toHaveBeenCalledTimes(1);
    expect(enqueueEvent).toHaveBeenCalledTimes(1);
    expect(append).toHaveBeenCalledTimes(1);
  });

  it('coalesces overlapping filings and recovers a lost response after review', async () => {
    // Hold the writer until its contender has read the in-progress reservation.
    let resume!: () => void;
    const pending = new Promise<void>((resolve) => {
      resume = resolve;
    });
    tx.insurancePolicy.findFirst.mockImplementationOnce(async () => {
      await pending;
      return tx.insurancePolicy.findFirst();
    });
    idempotencyKey.findFirst.mockImplementationOnce(() => {
      resume();
      return receipt;
    });
    const [first, concurrent] = await Promise.all([submit().expect(201), submit().expect(201)]);
    expect(concurrent.body).toEqual(first.body);
    expect(first.body).toMatchObject({ ...dto, status: 'SUBMITTED', submittedBy: 'user-sample' });
    expect(receipt?.responseBody).toEqual({
      id: first.body.id,
      createdAt: first.body.createdAt,
      updatedAt: first.body.updatedAt,
    });
    row = {
      ...row,
      status: 'APPROVED',
      decisionNotes: 'محرمانه',
      approvedAmountMinor: 123n,
      updatedAt: new Date(),
    };
    await submit().expect(201, first.body);
    expect(insuranceClaim.create).toHaveBeenCalledTimes(1);
    expect(enqueueEvent).toHaveBeenCalledTimes(1);
    expect(append).toHaveBeenCalledTimes(1);
    expect(idempotencyKey.updateMany).toHaveBeenCalledTimes(1);
  });

  it('rejects changes to the caller, request or asset without reading the claim', async () => {
    await submit().expect(201);
    await submit().set('test-user', 'another-user').expect(409);
    await submit({ ...dto, claimedAmountMinor: '9007199254740992' }).expect(409);
    await submit({ ...dto, description: 'شرح متفاوت خسارت' }).expect(409);
    findById.mockResolvedValueOnce({ ...asset, id: 'AST_2' });
    await submit(dto, '/v1/assets/AST_2/insurance-claims').expect(409);
    expect(insuranceClaim.findFirst).not.toHaveBeenCalled();
    expect(insuranceClaim.create).toHaveBeenCalledTimes(1);
  });

  it('rechecks roles, tenant, insurance and asset access before returning a stored filing', async () => {
    await submit().expect(201);
    await submit().set('test-role', 'DRIVER').expect(403);
    await submit().set('test-org', 'org-b').expect(404);
    findById.mockResolvedValueOnce(asset).mockResolvedValueOnce(null);
    await submit().expect(404);
    const enabled = jest.spyOn(insurance, 'assertInsuranceEnabled');
    try {
      enabled
        .mockImplementationOnce(() => undefined)
        .mockImplementationOnce(() => {
          throw RastaError.forbidden('Insurance unavailable');
        });
      await submit().expect(403);
    } finally {
      enabled.mockRestore();
    }
    expect(insuranceClaim.findFirst).not.toHaveBeenCalled();
    expect(insuranceClaim.create).toHaveBeenCalledTimes(1);
  });

  it('fails closed on a substituted receipt before any claim lookup', async () => {
    const first = await submit().expect(201);
    receipt = {
      ...receipt,
      responseBody: {
        id: 'CLM_other',
        createdAt: first.body.createdAt,
        updatedAt: first.body.updatedAt,
      },
    };
    await submit().expect(503);
    expect(insuranceClaim.findFirst).not.toHaveBeenCalled();
  });

  it('refuses a replay if the scoped filing no longer matches the original', async () => {
    await submit().expect(201);
    const original = row;
    row = { ...original, organizationId: 'org-b' };
    await submit().expect(404);
    row = { ...original, createdBy: 'another-user' };
    await submit().expect(503);
    row = { ...original, claimedAmountMinor: 9007199254740992n };
    await submit().expect(503);
    expect(insuranceClaim.create).toHaveBeenCalledTimes(1);
  });
});
