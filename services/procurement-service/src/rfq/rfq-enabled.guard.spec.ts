import { receiptLink } from '../../test/receipt-link';
import 'reflect-metadata';
import { randomBytes } from 'node:crypto';
import { VersioningType, type INestApplication } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import profiles from '@rasta/contracts/src/common/__tests__/procurement-profiles.json';
import {
  AllExceptionsFilter,
  AUTH_OPTIONS,
  AuthGuard,
  EXCEPTION_FILTER_LOGGER,
  RastaError,
  RequestContextMiddleware,
  RolesGuard,
} from '@rasta/nest-common';
import { expectNotDisclosed } from '@rasta/testing';
import { canonicalize } from '@rasta/sealing';
import request from 'supertest';
import { ProcurementAccess } from '../access/access';
import { loadProcurementEnv } from '../config/env';
import { DemandRepository } from '../demand/demand.repository';
import { EventPublisher } from '../events/publisher';
import type { IdempotencyKey, RfqCriterion, RfqInvitation } from '../generated/prisma';
import { PrismaService } from '../prisma/prisma.service';
import { QuotationController } from '../quotation/quotation.controller';
import { withdrawalProof } from '../../test/withdrawal-proof';
import { QuotationRepository, type ReceiptSnapshot } from '../quotation/quotation.repository';
import { QuotationService } from '../quotation/quotation.service';
import { authenticateReceipt, receiptKey } from '../quotation/receipt-tag';
import { DatabaseClock } from '../shared/clock';
import {
  IdempotencyStore,
  completedTargetToken,
  hashRequest,
  type ClaimFence,
  type IdempotentRequest,
} from '../shared/idempotency';
import { ruleRefusal } from '../shared/refusal';
import { ENV, RFQ_KEY_PROVIDER } from '../tokens';
import { criteriaDigest, type IssueRfqDto, type RfqView } from './dto';
import { EnvKekProvider, type RequestDigestContext } from './key-provider';
import { OpeningMemberships } from './opening-memberships.client';
import { RfqOpeningController } from './opening.controller';
import { RfqOpeningService } from './opening.service';
import { RfqQualificationController } from './qualification.controller';
import { RfqQualificationService } from './qualification.service';
import { closeProof } from './replay';
import { RfqClose } from './rfq-close';
import { AggregationRfqController, CLOSE_RFQ_ENDPOINT, RfqController } from './rfq.controller';
import { RfqRepository } from './rfq.repository';
import { RfqService } from './rfq.service';

const buyer = 'ORG_BUYER';
const testUserId = 'USR_TEST';
const supplier = 'ORG_01H00000000000000000000000';
const otherSupplier = 'ORG_01H00000000000000000000001';
const rfqId = 'RFQ_01H00000000000000000000000';
const quotationId = 'QOT_01H00000000000000000000000';
const receiptWindow = {
  issuedAt: new Date('2029-12-31T00:00:00.000Z'),
  quotationClosingAt: new Date('2030-01-01T00:00:00.000Z'),
};
const rfq = { id: rfqId, organizationId: buyer, ...receiptWindow };
const detail = `/v1/rfqs/${rfqId}`;
const mine = `${detail}/quotations/mine`;
const aggregationId = 'AGG_01H00000000000000000000000';
const issue = `/v1/aggregations/${aggregationId}/rfq`;
const issueBody: IssueRfqDto = {
  expectedVersion: 1,
  procurementNature: 'INQUIRY',
  quotationClosingAt: '2030-01-01T00:00:00.000Z',
  criteria: [
    {
      code: 'PRICE',
      label: 'Price',
      weightBp: 10000,
      scoringMethod: 'MANUAL_SCORE',
      maxScore: 100,
    },
  ],
  invitedSupplierOrganizationIds: [supplier],
};
const issued: RfqView = {
  id: rfqId,
  organizationId: buyer,
  aggregationId,
  productId: 'PRD_TEST',
  totalQuantity: 1,
  status: 'PUBLISHED',
  procurementNature: issueBody.procurementNature,
  quotationClosingAt: issueBody.quotationClosingAt,
  criteria: issueBody.criteria,
  criteriaDigest: criteriaDigest(issueBody.criteria),
  invitedSupplierOrganizationIds: [supplier],
  issuedAt: rfq.issuedAt.toISOString(),
  closedAt: null,
  cancelledAt: null,
  cancelReasonCode: null,
  version: 1,
  cancelReason: null,
};
const closed: RfqView = {
  ...issued,
  status: 'CLOSED',
  version: 2,
  closedAt: issueBody.quotationClosingAt,
};
const cancelBody = { expectedVersion: 2, reasonCode: 'BUYER_REQUEST' };
const cancelled: RfqView = {
  ...closed,
  status: 'CANCELLED',
  version: 3,
  cancelledAt: '2030-01-02T00:00:00.000Z',
  cancelReasonCode: cancelBody.reasonCode,
};
function buyerRow(view: RfqView) {
  return {
    ...view,
    criteriaCount: view.criteria.length,
    invitationCount: view.invitedSupplierOrganizationIds?.length ?? 0,
    issuedBy: testUserId,
    cancelledBy: view.status === 'CANCELLED' ? testUserId : null,
    issuedAt: new Date(view.issuedAt),
    quotationClosingAt: new Date(view.quotationClosingAt),
    closedAt: view.closedAt ? new Date(view.closedAt) : null,
    cancelledAt: view.cancelledAt ? new Date(view.cancelledAt) : null,
  };
}

type BuyerRow = ReturnType<typeof buyerRow>;

function criterionRows({ id, organizationId, criteria }: BuyerRow): RfqCriterion[] {
  return criteria.map((criterion, index) => ({
    ...criterion,
    organizationId,
    rfqId: id,
    position: index + 1,
  }));
}

function invitationRows(row: BuyerRow): RfqInvitation[] {
  return (row.invitedSupplierOrganizationIds ?? []).map((supplierOrganizationId) => ({
    organizationId: row.organizationId,
    rfqId: row.id,
    supplierOrganizationId,
    invitedAt: row.issuedAt,
  }));
}

function buyerRecord(rfq: BuyerRow) {
  return { rfq, criteria: criterionRows(rfq), invitations: invitationRows(rfq) };
}

async function criteriaOf(rows: readonly BuyerRow[]): ReturnType<RfqRepository['criteriaOf']> {
  return new Map(rows.map((row) => [row.id, criterionRows(row)]));
}

async function invitationsOf(
  rows: readonly BuyerRow[],
): ReturnType<RfqRepository['invitationsOf']> {
  return new Map(rows.map((row) => [row.id, invitationRows(row)]));
}

function quotationReplay(path: string, body: object, keys: EnvKekProvider) {
  const withdrawn = path.endsWith('/withdraw');
  const revision = !withdrawn && 'expectedRevision' in body ? 2 : 1;
  const snapshot = {
    ...receiptWindow,
    invited: true,
    quotationId,
    status: withdrawn ? ('WITHDRAWN' as const) : ('SUBMITTED' as const),
    revision,
    receivedAt: rfq.issuedAt,
    withdrawnAt: withdrawn ? rfq.issuedAt : null,
    updatedAt: rfq.issuedAt,
    updatedBy: 'USR_TEST',
    ...(withdrawn
      ? withdrawalProof(keys, {
          organizationId: buyer,
          rfqId,
          quotationId,
          supplierOrganizationId: supplier,
          revision: 1,
          withdrawnBy: 'USR_TEST',
          withdrawnAt: rfq.issuedAt.toISOString(),
        })
      : { organizationId: buyer, key: null }),
    ...receiptLink(rfqId, quotationId, revision, rfq.issuedAt),
  };
  const stored = {
    rfqId,
    quotationId,
    status: snapshot.status,
    revision: snapshot.revision,
    receivedAt: snapshot.receivedAt.toISOString(),
    withdrawnAt: snapshot.withdrawnAt?.toISOString() ?? null,
    receipt: snapshot.receipt,
    contentCommitment: snapshot.contentCommitment,
  };
  return { snapshot, stored };
}

const quote = {
  content: {
    unitPriceMinor: '82912345',
    answers: [{ criterionCode: 'PRICE', answer: 'sealed answer' }],
  },
};
const routes: ['get' | 'post' | 'put', string, string, number, object?][] = [
  ['get', '/v1/rfqs?side=BUYER', buyer, 200],
  ['get', '/v1/rfqs?side=SUPPLIER', supplier, 200],
  ['get', detail, buyer, 200],
  ['get', mine, supplier, 204],
  ['post', issue, buyer, 201, issueBody],
  ['put', mine, supplier, 200, quote],
  ['put', mine, supplier, 200, { ...quote, expectedRevision: 1 }],
  ['post', `${mine}/withdraw`, supplier, 200, { expectedRevision: 1 }],
  ['post', `${detail}/close`, buyer, 200],
  ['post', `${detail}/cancel`, buyer, 200, cancelBody],
];

function profile(...modules: string[]): string {
  return JSON.stringify({ provinceId: 'test', modules });
}

async function start(raw?: string, supplierRoles = ['SUPPLIER'], issuerRoles?: string) {
  const buyerRoles = ['ORGANIZATION_ADMIN'];
  const tokenOrganizations = [buyer];
  const memberships = jest.fn(async (_userId: string) => [
    { organizationId: buyer, roles: [...buyerRoles] },
  ]);
  const env = loadProcurementEnv({
    KAFKA_BROKERS: 'localhost:9092',
    OIDC_ISSUER_URL: 'http://localhost:8080/realms/rasta',
    OIDC_JWKS_URI: 'http://localhost:8080/realms/rasta/protocol/openid-connect/certs',
    OIDC_AUDIENCE: 'rasta-api',
    INTERNAL_TOKEN_SECRET: randomBytes(24).toString('hex'),
    DATABASE_URL: 'postgresql://localhost:5433/rasta_procurement',
    RASTA_PROVINCE_PROFILE: raw,
    PROCUREMENT_RFQ_ISSUER_ROLES: issuerRoles,
  });
  const tokenVerifier = {
    verifyUserToken: async (organizationId: string) => {
      const roles = [supplier, otherSupplier].includes(organizationId) ? supplierRoles : buyerRoles;
      return {
        sub: 'person',
        rastaUserId: testUserId,
        organizationId,
        organizationIds: organizationId === buyer ? tokenOrganizations : [organizationId],
        organizationRoles: roles.map((role) => `${organizationId}:${role}`),
        roles,
        username: 'test',
        expiresAt: Date.now() + 60_000,
      };
    },
  };
  // Simulate a cache hit, including the controller's real authorization check on replay.
  const execute = jest.fn(
    async (
      endpoint: string,
      _key: IdempotentRequest,
      _body: unknown,
      _status: number,
      _work: (fence: ClaimFence<object>) => Promise<object>,
      replay: { project(stored: unknown, proof?: string): Promise<object> },
    ): Promise<{ result: object; executed: boolean }> => {
      let stored: object;
      if (endpoint.includes('/quotations/')) {
        const quotation = quotationReplay(endpoint, _body as object, keys);
        receiptSnapshot.mockResolvedValueOnce(quotation.snapshot);
        stored = quotation.stored;
      } else {
        stored = endpoint.endsWith('/close')
          ? closed
          : endpoint.endsWith('/cancel')
            ? cancelled
            : issued;
      }
      const proof =
        endpoint === CLOSE_RFQ_ENDPOINT
          ? closeProof(keys, _key.key, 'USR_TEST', closed)
          : undefined;
      return { result: await replay.project(stored, proof), executed: false };
    },
  );
  const findAggregation = jest.fn().mockResolvedValue({
    id: aggregationId,
    organizationId: buyer,
    status: 'RFQ_ISSUED',
    rfqId,
    version: issueBody.expectedVersion + 1,
  });
  const repository = {
    listRfqs: jest.fn().mockResolvedValue([]),
    listInvited: jest.fn().mockResolvedValue([]),
    criteriaOf: jest.fn(criteriaOf),
    invitationsOf: jest.fn().mockImplementation(invitationsOf),
    // Deliberately return the buyer's row even to a different tenant.
    findRfq: jest.fn().mockResolvedValue(buyerRow(cancelled)),
    lockRfq: jest.fn().mockResolvedValue(buyerRow(cancelled)),
    bidderIds: jest.fn().mockResolvedValue(new Set([supplier])),
    moveRfq: jest.fn(),
    countStandingQuotations: jest.fn().mockResolvedValue(0),
    buyerRecord: jest.fn().mockImplementation(buyerRecord),
    invitedRecord: jest.fn(async (org: string) => (org === supplier ? { rfq } : null)),
  };
  const findOwn = jest.fn().mockResolvedValue({ id: quotationId });
  const receiptSnapshot = jest.fn(
    async (_tx: unknown, org: string, id: string): Promise<ReceiptSnapshot | null> => {
      if (org !== supplier || id !== rfqId) return null;
      return {
        ...receiptWindow,
        organizationId: buyer,
        invited: true,
        quotationId: null,
        key: null,
        updatedAt: null,
        updatedBy: null,
        status: null,
        revision: null,
        receivedAt: null,
        withdrawnAt: null,
        contentCommitment: null,
        receipt: null,
        seq: null,
        previousReceipt: null,
        ciphertextSha256: null,
      };
    },
  );
  const enqueue = jest.fn();
  const tx = {
    idempotencyKey: {
      create: jest.fn(async ({ data }: { data: IdempotencyKey }) => data),
    },
  };
  const transaction = async (work: (tx: object) => Promise<unknown>) => work(tx);
  const keys = new EnvKekProvider(`test:${randomBytes(32).toString('base64')}`, 'test');
  const review = jest.fn();
  const open = jest.fn();
  const qualify = jest.fn();
  const evaluate = jest.fn();
  const matrix = jest.fn();
  const previewApproval = jest.fn();
  const module = await Test.createTestingModule({
    controllers: [
      AggregationRfqController,
      RfqController,
      QuotationController,
      RfqOpeningController,
      RfqQualificationController,
    ],
    providers: [
      { provide: RfqOpeningService, useValue: { open, review } },
      {
        provide: RfqQualificationService,
        useValue: { qualify, matrix, evaluate, previewApproval },
      },
      {
        provide: OpeningMemberships,
        useValue: {
          read: async (userId: string) => ({
            asOf: rfq.issuedAt.toISOString(),
            memberships: await memberships(userId),
          }),
        },
      },
      RfqService,
      { provide: DemandRepository, useValue: { findAggregation } },
      RfqClose,
      ProcurementAccess,
      QuotationService,
      AllExceptionsFilter,
      { provide: ENV, useValue: env },
      { provide: RFQ_KEY_PROVIDER, useValue: keys },
      { provide: AUTH_OPTIONS, useValue: { serviceName: 'procurement-service', tokenVerifier } },
      { provide: APP_GUARD, useClass: AuthGuard },
      { provide: APP_GUARD, useClass: RolesGuard },
      {
        provide: EXCEPTION_FILTER_LOGGER,
        useValue: { debug: jest.fn(), warn: jest.fn(), error: jest.fn() },
      },
      { provide: IdempotencyStore, useValue: { execute } },
      { provide: RfqRepository, useValue: repository },
      { provide: QuotationRepository, useValue: { findOwn, receiptSnapshot } },
      { provide: PrismaService, useValue: { transaction, client: tx } },
      { provide: DatabaseClock, useValue: { now: () => rfq.issuedAt } },
      { provide: EventPublisher, useValue: { enqueue } },
    ],
  })
    .useMocker(() => ({}))
    .compile();
  const quotations = module.get(QuotationService);
  const receipt = jest.spyOn(quotations, 'readOwnReceipt');
  const hasher = jest.spyOn(quotations, 'requestHasher');
  const app = module.createNestApplication({ logger: false });
  app.enableVersioning({ type: VersioningType.URI });
  app.useGlobalFilters(module.get(AllExceptionsFilter));
  const context = new RequestContextMiddleware();
  app.use(context.use.bind(context));
  await app.init();
  return {
    app,
    keys,
    findOwn,
    repository,
    tx,
    buyerRoles,
    tokenOrganizations,
    memberships,
    findAggregation,
    findRfq: repository.findRfq,
    execute,
    receiptSnapshot,
    enqueue,
    open,
    review,
    qualify,
    evaluate,
    matrix,
    previewApproval,
    calls: [
      memberships,
      open,
      review,
      qualify,
      evaluate,
      matrix,
      previewApproval,
      execute,
      findAggregation,
      receipt,
      hasher,
      findOwn,
      receiptSnapshot,
      enqueue,
      ...Object.values(repository),
    ],
  };
}

function api(app: INestApplication, org: string) {
  return request
    .agent(app.getHttpServer())
    .set('Authorization', `Bearer ${org}`)
    .set('Idempotency-Key', 'test-key');
}

it('requires authentication and a valid RFQ id for the uncached matrix without a write key', async () => {
  const { app, matrix } = await start(profile('procurement', 'rfq'));
  const server = app.getHttpServer();
  const path = detail + '/evaluation';
  const disqualification = 'a'.repeat(64);
  try {
    await request(server).get(path).expect(401);
    await request(server).get(path).query({ disqualification }).expect(401);
    for (const query of [
      { disqualification: 'invalid' },
      { disqualification: [disqualification, disqualification] },
      { disqualification, actorId: 'USR_OTHER' },
    ]) {
      await request(server)
        .get(path)
        .query(query)
        .set('Authorization', 'Bearer ' + buyer)
        .expect(400);
    }
    await request(server)
      .get('/v1/rfqs/bad/evaluation')
      .set('Authorization', 'Bearer ' + buyer)
      .expect(400);
    expect(matrix).not.toHaveBeenCalled();
    const view = {
      rfqId,
      ready: false,
      readinessBlockedBy: 'PENDING_QUALIFICATION',
      ownScoring: [],
      rows: [],
    };
    matrix.mockResolvedValueOnce(view);
    await request(server)
      .get(path)
      .set('Authorization', 'Bearer ' + buyer)
      .expect('Cache-Control', 'private, no-store')
      .expect(200, view);
    expect(matrix).toHaveBeenCalledWith(rfqId, undefined);
    const checked = { ...view, ownDisqualification: null };
    matrix.mockResolvedValueOnce(checked);
    await request(server)
      .get(path)
      .query({ disqualification })
      .set('Authorization', 'Bearer ' + buyer)
      .expect('Cache-Control', 'private, no-store')
      .expect(200, checked);
    expect(matrix).toHaveBeenLastCalledWith(rfqId, disqualification);
  } finally {
    await app.close();
  }
});

it('only forwards a signed-in, strict selection and never replays a price preview', async () => {
  const { app, previewApproval, execute } = await start(profile('procurement', 'rfq'));
  const server = app.getHttpServer();
  const path = detail + '/purchase-order/approval-preview';
  const selection = { expectedVersion: 4, quotationId };
  const post = () =>
    request(server)
      .post(path)
      .set('Authorization', 'Bearer ' + buyer);
  const view = {
    rfqId,
    rfqVersion: 4,
    quotationId,
    revision: 2,
    supplierOrganizationId: supplier,
    quantity: 2,
    unitPriceMinor: '9007199254740993',
    amountMinor: '18014398509481986',
    steps: [
      {
        stepOrder: 2,
        authorityOrganizationId: buyer,
        role: 'ORGANIZATION_ADMIN',
        label: 'بررسی سفارش',
      },
    ],
  };
  try {
    await request(server).post(path).send(selection).expect(401);
    await post()
      .send({ ...selection, unitPriceMinor: '1' })
      .expect(400);
    expect(previewApproval).not.toHaveBeenCalled();
    previewApproval.mockResolvedValueOnce(view);
    await post().send(selection).expect('Cache-Control', 'private, no-store').expect(200, view);
    expect(previewApproval).toHaveBeenCalledWith(rfqId, selection);
    for (const error of [
      RastaError.optimisticLockFailed('Rfq', rfqId),
      RastaError.notFound('Rfq'),
      RastaError.forbidden(),
      ruleRefusal('An active policy is required', 'purchaseOrder', ['APPROVAL_POLICY_REQUIRED']),
    ]) {
      previewApproval.mockRejectedValueOnce(error);
      const response = await post().send(selection).expect(error.status);
      expectNotDisclosed(response.body, [view.unitPriceMinor, view.amountMinor, supplier]);
      expect(response.body).not.toHaveProperty('steps');
    }
    expect(execute).not.toHaveBeenCalled();
  } finally {
    await app.close();
  }
});

it('requires authenticated keyed strict evaluation', async () => {
  const { app, evaluate } = await start(profile('procurement', 'rfq'));
  const path = detail + '/evaluate';
  const body = { expectedVersion: 3 };
  try {
    await request(app.getHttpServer()).post(path).send(body).expect(401);
    await request(app.getHttpServer())
      .post(path)
      .set('Authorization', 'Bearer ' + buyer)
      .send(body)
      .expect(400);
    for (const invalid of [{}, { expectedVersion: 0 }, { ...body, winner: quotationId }])
      await api(app, buyer).post(path).send(invalid).expect(400);
    expect(evaluate).not.toHaveBeenCalled();
    const result = { id: rfqId, status: 'EVALUATED', version: 4 };
    evaluate.mockResolvedValueOnce(result);
    await api(app, buyer)
      .post(path)
      .send(body)
      .expect('Cache-Control', 'private, no-store')
      .expect(200, result);
    expect(evaluate).toHaveBeenCalledWith(rfqId, 3, expect.objectContaining({ key: 'test-key' }));
  } finally {
    await app.close();
  }
});

it('requires authentication, a key and a strict qualification decision', async () => {
  const { app, qualify } = await start(profile('procurement', 'rfq'));
  const path = detail + '/evaluations';
  const body = { kind: 'QUALIFICATION', quotationId, qualified: true };
  const result = {
    rfqId,
    quotationId,
    decision: 'QUALIFIED',
    revision: 1,
    decidedAt: rfq.issuedAt.toISOString(),
  };
  try {
    await request(app.getHttpServer()).post(path).send(body).expect(401);
    await request(app.getHttpServer())
      .post(path)
      .set('Authorization', 'Bearer ' + buyer)
      .send(body)
      .expect(400);
    await api(app, buyer)
      .post(path)
      .send({ ...body, qualified: false })
      .expect(400);
    await api(app, buyer)
      .post(path)
      .send({ ...body, actorId: 'USR_OTHER' })
      .expect(400);
    const score = { kind: 'SCORE', quotationId, criterionCode: 'fit', scoreScaled: 0 };
    const recusal = { kind: 'RECUSAL', quotationId, reasonCode: 'OTHER' };
    const decisionCommandTag = 'a'.repeat(64);
    for (const invalid of [
      { ...body, decisionCommandTag },
      { ...recusal, decisionCommandTag },
      { ...score, actorId: 'USR_OTHER' },
      { ...score, weightBp: 100 },
      { ...score, price: '1' },
      { ...score, scoreScaled: -1 },
      { ...score, scoreScaled: 0.5 },
      { ...score, scoreScaled: 100_000_001 },
      { ...score, expectedRevision: -1 },
      { ...score, scoreCommandTag: 'a'.repeat(64) },
      { ...recusal, reasonCode: 'arbitrary' },
      { ...recusal, scoreScaled: 0 },
    ])
      await api(app, buyer).post(path).send(invalid).expect(400);
    expect(qualify).not.toHaveBeenCalled();
    const qualified = { ...result, decisionCommandTag };
    qualify.mockResolvedValueOnce(qualified);
    await api(app, buyer).post(path).send(body).expect(201, qualified);
    expect(qualify).toHaveBeenCalledWith(rfqId, body, expect.objectContaining({ key: 'test-key' }));
    for (const [command, receipt] of [
      [score, { ...result, decision: 'SCORED', scoreRevision: 1, scoreCommandTag: 'a'.repeat(64) }],
      [recusal, { ...result, decision: 'RECUSED', decisionCommandTag }],
    ] as const) {
      qualify.mockResolvedValueOnce(receipt);
      await api(app, buyer).post(path).send(command).expect(201, receipt);
      expect(qualify).toHaveBeenLastCalledWith(
        rfqId,
        command,
        expect.objectContaining({ key: 'test-key' }),
      );
    }
  } finally {
    await app.close();
  }
});

it('requires authentication, a key and a strict proposal before forwarding an opening command', async () => {
  const { app, open } = await start(profile('procurement', 'rfq'));
  const path = detail + '/open-quotations';
  const body = { expectedVersion: 2 };
  const proposal = {
    rfqId,
    version: 2,
    proposedBy: 'USR_FIRST',
    proposedAt: rfq.issuedAt.toISOString(),
    salt: 'a0133580-ddf9-45af-bdc3-69b8261fcd61',
    issuerHash: 'a'.repeat(64),
    subjectHash: 'b'.repeat(64),
    digest: ['hmac-v1', 'test', 'c'.repeat(64), 'd'.repeat(64)].join(':'),
  };
  const result = { rfqId, status: 'EVALUATING', version: 3 };
  try {
    await request(app.getHttpServer()).post(path).send(body).expect(401);
    await request(app.getHttpServer())
      .post(path)
      .set('Authorization', 'Bearer ' + buyer)
      .send(body)
      .expect(400);
    await api(app, buyer)
      .post(path)
      .send({ ...body, proposal: { ...proposal, digest: proposal.digest + '!' } })
      .expect(400);
    expect(open).not.toHaveBeenCalled();
    open.mockResolvedValueOnce(proposal).mockResolvedValueOnce(result);
    await api(app, buyer).post(path).send(body).expect(202, proposal);
    await api(app, buyer)
      .post(path)
      .set('Idempotency-Key', 'confirm-key')
      .send({ ...body, proposal })
      .expect(200, result);
    expect(open).toHaveBeenLastCalledWith(
      rfqId,
      { ...body, proposal },
      expect.objectContaining({ key: 'confirm-key' }),
    );
  } finally {
    await app.close();
  }
});
function keyStore(
  app: INestApplication,
  stored: object,
  status: number,
  digest: (requester: RequestDigestContext) => string,
  closeResult?: RfqView,
) {
  const fresh = 'test-fresh';
  const conflict = 'test-conflict';
  const inFlight = 'test-in-flight';
  const retained = 'test-retained';
  const idempotencyKey = {
    create: jest.fn(async ({ data }: { data: { key: string } }) => {
      if (data.key !== fresh) throw Object.assign(new Error('duplicate'), { code: 'P2002' });
    }),
    findFirst: jest.fn(async ({ where }: { where: { key: string; organizationId: string } }) => ({
      state: where.key === inFlight ? 'IN_PROGRESS' : 'COMPLETED',
      expiresAt: new Date('2099-01-01T00:00:00Z'),
      requestHash: digest({
        organizationId: where.organizationId,
        userId: where.key === conflict ? 'USR_OTHER' : 'USR_TEST',
      }),
      claimToken: closeResult
        ? completedTargetToken(
            where.organizationId,
            CLOSE_RFQ_ENDPOINT,
            where.key,
            closeProof(app.get(RFQ_KEY_PROVIDER), where.key, 'USR_TEST', closeResult),
          )
        : 'legacy',
      responseBody: stored,
      responseStatus: status,
    })),
    deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
  };
  const client = { idempotencyKey, $queryRaw: jest.fn() };
  const transaction = jest.fn((work: (tx: typeof client) => Promise<unknown>) => work(client));
  const store = new IdempotencyStore(
    { client, transaction } as unknown as PrismaService,
    app.get(ENV),
    app.get(DatabaseClock),
  );
  return { fresh, conflict, inFlight, retained, idempotencyKey, transaction, store };
}

it('conceals foreign invitations on receipt reads and audits only the related denial', async () => {
  const { app, receiptSnapshot, enqueue, tx } = await start(profile('procurement', 'rfq'), [
    'FLEET_MANAGER',
  ]);
  try {
    const client = api(app, supplier);
    const invited = await client.get(mine);
    expect(tx.idempotencyKey.create).toHaveBeenCalledTimes(1);
    expect(enqueue).toHaveBeenCalledTimes(1);
    const uninvited = await api(app, otherSupplier).get(mine);
    const absent = mine.replace(rfqId, 'RFQ_01H00000000000000000000001');
    const missing = await client.get(absent);
    receiptSnapshot.mockResolvedValueOnce(null);
    const revoked = await client.get(mine);
    for (const response of [invited, uninvited, revoked, missing]) {
      expect(response.status).toBe(404);
      expect(response.body).toStrictEqual({
        code: 'NOT_FOUND',
        message: 'Rfq not found',
        path: response === missing ? absent : mine,
        correlationId: expect.any(String),
        timestamp: expect.any(String),
      });
    }
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(tx.idempotencyKey.create).toHaveBeenCalledTimes(1);
    expect(tx.idempotencyKey.create.mock.calls[0][0].data).toMatchObject({
      organizationId: buyer,
      responseBody: {
        rfqId,
        accessorOrganizationId: supplier,
        outcome: 'DENIED',
        refusalCode: 'INSUFFICIENT_ROLE',
      },
    });
    expect(enqueue).toHaveBeenCalledWith(tx, {
      eventName: 'QUOTATION_ACCESSED',
      aggregateId: rfqId,
      organizationId: buyer,
      occurredAt: rfq.issuedAt,
      payload: {
        rfqId,
        organizationId: buyer,
        action: 'READ_OWN_RECEIPT',
        outcome: 'DENIED',
        accessedAt: rfq.issuedAt.toISOString(),
      },
    });
  } finally {
    await app.close();
  }
});

it.each(['missing withdrawal proof', 'corrupt submission digest'])(
  'audits a %s without disclosing receipt or actor data',
  async (fault) => {
    const { app, keys, receiptSnapshot, enqueue } = await start(profile('procurement', 'rfq'));
    try {
      const invalid =
        fault === 'missing withdrawal proof'
          ? {
              ...quotationReplay(mine + '/withdraw', { expectedRevision: 1 }, keys).snapshot,
              key: null,
            }
          : { ...quotationReplay(mine, {}, keys).snapshot, receipt: '0'.repeat(64) };
      receiptSnapshot.mockResolvedValueOnce(invalid);
      const response = await api(app, supplier).get(mine).expect(500);
      expect(response.body.code).toBe('INTERNAL_ERROR');
      expect(response.text).not.toContain(quotationId);
      expect(response.text).not.toContain(invalid.updatedBy);
      expect(response.text).not.toContain(invalid.receipt);
      expect(response.text).not.toContain(invalid.previousReceipt);
      expect(response.text).not.toContain(invalid.ciphertextSha256);
      expect(response.text).not.toContain(invalid.contentCommitment);
      expect(enqueue).toHaveBeenCalledTimes(1);
      expect(enqueue.mock.calls[0][1].payload).toStrictEqual({
        rfqId,
        organizationId: buyer,
        action: 'READ_OWN_RECEIPT',
        outcome: 'INCONSISTENT',
        accessedAt: rfq.issuedAt.toISOString(),
      });
    } finally {
      await app.close();
    }
  },
);

it('withholds the receipt and actor when the inserted access record names another tenant', async () => {
  const { app, keys, receiptSnapshot, enqueue, tx } = await start(profile('procurement', 'rfq'));
  try {
    const { snapshot } = quotationReplay(mine, {}, keys);
    receiptSnapshot.mockResolvedValueOnce(snapshot);
    tx.idempotencyKey.create.mockImplementationOnce(async ({ data }) => ({
      ...data,
      organizationId: otherSupplier,
    }));
    const response = await api(app, supplier).get(mine).expect(500);
    expect(response.body.code).toBe('INTERNAL_ERROR');
    for (const value of [quotationId, snapshot.receipt, testUserId, otherSupplier])
      expect(response.text).not.toContain(value);
    expect(enqueue).not.toHaveBeenCalled();
  } finally {
    await app.close();
  }
});

it('returns only receipt metadata to the invited supplier and conceals a revoked invitation', async () => {
  const { app, keys, receiptSnapshot, enqueue, tx } = await start(profile('procurement', 'rfq'));
  try {
    const { snapshot, stored } = quotationReplay(mine, {}, keys);
    receiptSnapshot.mockResolvedValueOnce(snapshot);
    const client = api(app, supplier);
    const response = await client.get(mine).expect(200);
    expect(response.headers['cache-control']).toBe('private, no-store');
    expect(response.body).toStrictEqual(
      authenticateReceipt(
        receiptKey(`Bearer ${supplier}`),
        { organizationId: buyer, supplierOrganizationId: supplier },
        stored,
      ),
    );
    const access = {
      rfqId,
      organizationId: buyer,
      action: 'READ_OWN_RECEIPT',
      outcome: 'READ',
      accessedAt: rfq.issuedAt.toISOString(),
    };
    expect(enqueue.mock.calls[0][1].payload).toStrictEqual(access);
    expect(tx.idempotencyKey.create.mock.calls[0][0].data.responseBody).toStrictEqual({
      ...access,
      accessorType: 'USER',
      accessorOrganizationId: supplier,
      accessorId: testUserId,
      correlationId: expect.any(String),
      refusalCode: null,
    });
    receiptSnapshot.mockResolvedValueOnce(null);
    await client.get(mine).expect(404);
    await api(app, otherSupplier).get(mine).expect(404);
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(tx.idempotencyKey.create).toHaveBeenCalledTimes(1);
  } finally {
    await app.close();
  }
});

it('checks the configured issuer before fresh, conflicting and replayed keys after role loss', async () => {
  const { app, buyerRoles, execute, findRfq } = await start(
    profile('procurement', 'rfq'),
    ['SUPPLIER'],
    'PROCUREMENT_USER',
  );
  try {
    const client = api(app, buyer);
    const issueRfq = jest.spyOn(app.get(RfqService), 'issue').mockResolvedValue(issued);
    // One buyer and actor. Run the controller's work on a miss and its ownership check on a hit.
    const stored = new Map<string, { hash: string; result: object }>();
    execute.mockImplementation(async (_endpoint, { key }, body, _status, work, replay) => {
      const hash = hashRequest(body);
      const hit = stored.get(key);
      if (hit) {
        if (hit.hash !== hash) throw RastaError.idempotencyKeyReused();
        return { result: await replay.project(hit.result), executed: false };
      }
      const result = await work({ hold: jest.fn(), complete: jest.fn() });
      stored.set(key, { hash, result });
      return { result, executed: true };
    });

    buyerRoles[0] = 'PROCUREMENT_USER';
    const first = await client.post(issue).send(issueBody).expect(201);
    await client.post(issue).send(issueBody).expect(201, first.body);
    expect(findRfq).toHaveBeenCalledWith(rfqId);
    const conflict = { ...issueBody, expectedVersion: 2 };
    await client.post(issue).send(conflict).expect(409);
    expect(issueRfq).toHaveBeenCalledTimes(1);

    buyerRoles[0] = 'ORGANIZATION_ADMIN';
    execute.mockClear();
    findRfq.mockClear();
    const responses = [
      await client.post(issue).set('Idempotency-Key', 'test-fresh').send(issueBody),
      await client.post(issue).send(conflict),
      await client.post(issue).send(issueBody),
    ];
    expect(execute).not.toHaveBeenCalled();
    expect(findRfq).not.toHaveBeenCalled();
    expect(issueRfq).toHaveBeenCalledTimes(1);
    for (const response of responses) {
      expect(response.status).toBe(403);
      expect(response.body.code).toBe('INSUFFICIENT_ROLE');
      expect(response.text).not.toContain(rfqId);
      expect(response.text).not.toContain(supplier);
    }
  } finally {
    await app.close();
  }
});

const readyAggregation = {
  id: aggregationId,
  organizationId: buyer,
  status: 'READY',
  rfqId: null,
  version: issueBody.expectedVersion,
};

const buyerCommands = [
  { path: issue, id: aggregationId, body: issueBody, status: 201, stored: issued },
  { path: `${detail}/close`, id: rfqId, body: {}, status: 200, stored: closed },
  { path: `${detail}/cancel`, id: rfqId, body: cancelBody, status: 200, stored: cancelled },
];

it.each(buyerCommands)(
  'rejects inconsistent retained responses for $path even when both RFQs are visible',
  async ({ path, id, body, status, stored }) => {
    const { app, execute, repository, enqueue } = await start(profile('procurement', 'rfq'));
    try {
      const other = 'RFQ_01H00000000000000000000001';
      repository.findRfq.mockImplementation((target: string) =>
        buyerRow({ ...cancelled, id: target }),
      );
      const wrongOutcome = stored.status === 'PUBLISHED' ? closed : issued;
      const cases = [
        { response: stored, http: 500 },
        { response: { ...stored, id: other } },
        { response: { ...stored, organizationId: 'ORG_OTHER' } },
        { response: { ...stored, aggregationId: 'AGG_OTHER' } },
        { response: wrongOutcome },
        { response: { ...stored, version: stored.version + 1 } },
        { response: { ...stored, privateKey: 'private-extra' } },
        { response: { ...stored, criteria: [{ ...stored.criteria[0], note: 'private-extra' }] } },
        { response: { ...stored, invitedSupplierOrganizationIds: [otherSupplier] } },
        { response: { ...stored, cancelReason: 'private-extra' } },
        { response: { id: rfqId } },
      ];
      for (const { response, http } of cases) {
        const { store, retained } = keyStore(
          app,
          response,
          http ?? status,
          ({ userId }) => hashRequest({ caller: userId, body: { id, ...body } }),
          stored === closed ? closed : undefined,
        );
        execute.mockImplementation((...args) => store.execute(...args));
        const denied = await api(app, buyer)
          .post(path)
          .set('Idempotency-Key', retained)
          .send(body)
          .expect(500);
        expect(denied.body.code).toBe('INTERNAL_ERROR');
        expect(denied.text).not.toMatch(/private-extra|ORG_OTHER|AGG_OTHER/);
        expect(denied.text).not.toContain(other);
        expect(denied.text).not.toContain(supplier);
      }
      expect(repository.findRfq).not.toHaveBeenCalledWith(other);
      expect(repository.moveRfq).not.toHaveBeenCalled();
      expect(enqueue).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  },
);

it('rejects intact receipts that do not match the issue or cancellation request', async () => {
  const { app, findRfq, enqueue } = await start(profile('procurement', 'rfq'));
  try {
    for (const change of [
      { expectedVersion: issueBody.expectedVersion + 1 },
      { invitedSupplierOrganizationIds: [otherSupplier] },
      { criteria: [{ ...issueBody.criteria[0], label: 'Different criterion' }] },
      { quotationClosingAt: '2031-01-01T00:00:00.000Z' },
    ]) {
      await api(app, buyer)
        .post(issue)
        .send({ ...issueBody, ...change })
        .expect(500);
    }
    findRfq.mockResolvedValueOnce(buyerRow({ ...cancelled, aggregationId: 'AGG_OTHER' }));
    await api(app, buyer).post(issue).send(issueBody).expect(500);
    for (const change of [
      { expectedVersion: 1 },
      { reasonCode: 'OTHER' },
      { reason: 'different reason' },
    ]) {
      await api(app, buyer)
        .post(`${detail}/cancel`)
        .send({ ...cancelBody, ...change })
        .expect(500);
    }
    expect(enqueue).not.toHaveBeenCalled();
  } finally {
    await app.close();
  }
});

it('pins each close to its fenced outcome across advancement, including an eventless no-op', async () => {
  const { app, repository, execute, tx, memberships, enqueue } = await start(
    profile('procurement', 'rfq'),
  );
  try {
    const evaluating: RfqView = { ...closed, status: 'EVALUATING', version: 3 };
    const requestHash = hashRequest({ caller: 'USR_TEST', body: { id: rfqId } });
    const { store, idempotencyKey, retained } = keyStore(app, closed, 200, () => requestHash);
    execute.mockImplementation((...args) => store.execute(...args));
    jest.spyOn(app.get(DatabaseClock), 'now').mockResolvedValue(rfq.quotationClosingAt);
    jest.spyOn(app.get(OpeningMemberships), 'read').mockResolvedValue({
      asOf: issueBody.quotationClosingAt,
      memberships: await memberships('USR_TEST'),
    });
    type Completion = {
      state: string;
      responseBody: RfqView;
      responseStatus: number;
      expiresAt: Date;
      claimToken: string;
    };
    const updateMany = jest.fn(async (_write: { data: Completion }) => ({ count: 1 }));
    Object.assign(tx, {
      $queryRaw: jest.fn().mockResolvedValue([{ held: 1 }]),
      idempotencyKey: { updateMany },
    });
    const send = (key: string) =>
      api(app, buyer).post(`${detail}/close`).set('Idempotency-Key', key);
    const noOp = 'test-no-op';
    idempotencyKey.create.mockResolvedValueOnce(undefined).mockResolvedValueOnce(undefined);
    repository.findRfq.mockResolvedValue(buyerRow(issued));
    repository.lockRfq.mockResolvedValue(buyerRow(issued));
    repository.moveRfq.mockResolvedValue({ ...buyerRow(closed), closedBy: testUserId });
    await send(retained).expect(200, closed);
    repository.findRfq.mockResolvedValue(buyerRow(evaluating));
    repository.lockRfq.mockResolvedValue(buyerRow(evaluating));
    await send(noOp).expect(200, evaluating);

    const advanced = buyerRow({ ...evaluating, status: 'EVALUATED', version: 4 });
    repository.findRfq.mockResolvedValue(advanced);
    repository.lockRfq.mockResolvedValue(advanced);
    for (const [index, key, original, substitute] of [
      [0, retained, closed, evaluating],
      [1, noOp, evaluating, closed],
    ] as const) {
      const row = { ...updateMany.mock.calls[index]![0].data, requestHash };
      idempotencyKey.findFirst.mockResolvedValueOnce({ ...row, responseBody: substitute });
      const rejected = await send(key).expect(500);
      expect(rejected.body.code).toBe('INTERNAL_ERROR');
      expect(rejected.text).not.toContain(supplier);
      idempotencyKey.findFirst.mockResolvedValueOnce(row);
      await send(key).expect(200, original);
    }
    expect(updateMany).toHaveBeenCalledTimes(2);
    expect(repository.moveRfq).toHaveBeenCalledTimes(1);
    expect(enqueue).toHaveBeenCalledTimes(1);
  } finally {
    await app.close();
  }
});

it('refuses missing or transplanted close proofs even with a recomputed completion checksum', async () => {
  const { app, keys, execute, enqueue } = await start(profile('procurement', 'rfq'));
  try {
    const { store, retained, idempotencyKey } = keyStore(app, closed, 200, ({ userId }) =>
      hashRequest({ caller: userId, body: { id: rfqId } }),
    );
    execute.mockImplementation((...args) => store.execute(...args));
    const retry = () => api(app, buyer).post(`${detail}/close`).set('Idempotency-Key', retained);
    const row = await idempotencyKey.findFirst({ where: { organizationId: buyer, key: retained } });
    await retry().expect(500);
    for (const proof of [
      closeProof(keys, 'another-key', 'USR_TEST', closed),
      closeProof(keys, retained, 'USR_OTHER', closed),
      closeProof(keys, retained, 'USR_TEST', { ...closed, organizationId: 'ORG_OTHER' }),
      closeProof(keys, retained, 'USR_TEST', { ...closed, id: 'RFQ_OTHER' }),
      closeProof(keys, retained, 'USR_TEST', { ...closed, closedAt: issued.issuedAt }),
      // Relabel a valid signature to agree with the retained CLOSED v2 response.
      closeProof(keys, retained, 'USR_TEST', {
        ...closed,
        status: 'EVALUATING',
        version: 3,
      }).replace('EVALUATING.', 'CLOSED.'),
    ]) {
      idempotencyKey.findFirst.mockResolvedValueOnce({
        ...row,
        claimToken: completedTargetToken(buyer, CLOSE_RFQ_ENDPOINT, retained, proof),
      });
      const denied = await retry().expect(500);
      expect(denied.text).not.toContain(proof);
    }
    expect(enqueue).not.toHaveBeenCalled();
  } finally {
    await app.close();
  }
});

it.each([
  { status: 'EVALUATING', version: 3 },
  { status: 'EVALUATED', version: 4 },
  { status: 'AWARDED', version: 5 },
] as const)(
  'replays a no-op close at $status only when that version was reached',
  async ({ status, version }) => {
    const { app, repository, execute, enqueue } = await start(profile('procurement', 'rfq'));
    try {
      const outcome: RfqView = { ...closed, status, version };
      const { store, retained } = keyStore(
        app,
        outcome,
        200,
        ({ userId }) => hashRequest({ caller: userId, body: { id: rfqId } }),
        outcome,
      );
      execute.mockImplementation((...args) => store.execute(...args));
      const retry = () => api(app, buyer).post(`${detail}/close`).set('Idempotency-Key', retained);
      // Cancellation at version 3 rules out evaluation at that same version.
      await retry().expect(500);
      const awarded = buyerRow({ ...closed, status: 'AWARDED', version: 5 });
      repository.findRfq.mockResolvedValue(awarded);
      repository.lockRfq.mockResolvedValue(awarded);
      await retry().expect(200, outcome);
      expect(enqueue).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  },
);

it.each(buyerCommands)(
  'authorizes $path before fresh, conflicting and retained keys',
  async ({ path, id, body, status, stored }) => {
    const issuer = 'PROCUREMENT_USER';
    const { app, buyerRoles, execute, findRfq, findAggregation, calls, enqueue } = await start(
      profile('procurement', 'rfq'),
      ['SUPPLIER'],
      issuer,
    );
    try {
      // All three original responses must still replay after cancellation.
      const { fresh, conflict, retained, idempotencyKey, transaction, store } = keyStore(
        app,
        stored,
        status,
        ({ userId }) => hashRequest({ caller: userId, body: { id, ...body } }),
        stored === closed ? closed : undefined,
      );
      execute.mockImplementation((...args) => store.execute(...args));
      const send = (key: string, org = buyer) =>
        api(app, org).post(path).set('Idempotency-Key', key).send(body);

      buyerRoles[0] = issuer;
      await send(retained).expect(status, stored);
      const reused = await send(conflict).expect(409);
      expect(reused.body.code).toBe('IDEMPOTENCY_KEY_REUSED');
      expect(reused.text).not.toContain(supplier);

      jest.clearAllMocks();
      const findTarget = path === issue ? findAggregation : findRfq;
      for (const role of ['SYSTEM_ADMIN', 'SUPPLIER', 'AUDITOR']) {
        buyerRoles.splice(0, buyerRoles.length, issuer, role);
        const responses = [await send(fresh), await send(conflict), await send(retained)];
        expect(responses.map((response) => response.status)).toEqual([403, 403, 403]);
        for (const denied of responses) expect(denied.text).not.toContain(supplier);
      }
      for (const call of calls) {
        if (call === findTarget || call === enqueue) {
          // The global guard stops AUDITOR. Both other roles reach the service on all three keys.
          expect(call).toHaveBeenCalledTimes(6);
        } else expect(call).not.toHaveBeenCalled();
      }

      buyerRoles.splice(0, buyerRoles.length, 'ORGANIZATION_ADMIN');
      for (const key of [fresh, conflict, retained]) {
        const denied = await send(key).expect(403);
        expect(denied.body.code).toBe('INSUFFICIENT_ROLE');
        expect(denied.text).not.toContain(supplier);
        // On buyer commands ownership precedes the role check, even for an invited supplier.
        await send(key, supplier).expect(404);
      }
      buyerRoles.splice(0, buyerRoles.length, issuer);
      if (path === issue) expect(findRfq).not.toHaveBeenCalled();
      jest.clearAllMocks();
      for (const key of [conflict, fresh, retained]) {
        const foreign = await send(key, 'ORG_OTHER').expect(404);
        findTarget.mockResolvedValueOnce(null);
        const missing = await send(key).expect(404);
        for (const response of [foreign, missing]) {
          expect(response.body).toStrictEqual({
            code: 'NOT_FOUND',
            message: path === issue ? 'DemandAggregation not found' : 'Rfq not found',
            path,
            correlationId: expect.any(String),
            timestamp: expect.any(String),
          });
        }
      }
      expect(findTarget).toHaveBeenCalledWith(id);
      if (path === issue) {
        findRfq.mockResolvedValueOnce({ ...buyerRow(cancelled), organizationId: supplier });
        await send(conflict).expect(404);
      }
      expect(execute).not.toHaveBeenCalled();
      expect(transaction).not.toHaveBeenCalled();
      for (const operation of Object.values(idempotencyKey))
        expect(operation).not.toHaveBeenCalled();

      // The RFQ can disappear from view while a duplicate waits for the original claim.
      findRfq.mockResolvedValueOnce(buyerRow(cancelled));
      findRfq.mockResolvedValueOnce(null);
      await send(retained).expect(404);
      expect(execute).toHaveBeenCalledTimes(1);
    } finally {
      await app.close();
    }
  },
);

describe.each(buyerCommands)('before key access on $path', ({ path, id, body, status, stored }) => {
  it.each([
    ['token bidder', 403, 'FORBIDDEN'],
    ['live bidder', 403, 'FORBIDDEN'],
    ['bidder arriving during identity lookup', 403, 'FORBIDDEN'],
    ['revoked issuer', 403, 'INSUFFICIENT_ROLE'],
    ['identity outage', 503, 'UPSTREAM_UNAVAILABLE'],
    ...(path === issue
      ? ([
          ['revoked issuer before issue', 403, 'INSUFFICIENT_ROLE'],
          ['bidder on concurrently issued RFQ', 403, 'FORBIDDEN'],
        ] as const)
      : []),
  ] as const)('audits %s once for every key state', async (scenario, http, code) => {
    const {
      app,
      repository,
      execute,
      tokenOrganizations,
      buyerRoles,
      memberships,
      enqueue,
      tx,
      findAggregation,
    } = await start(profile('procurement', 'rfq'));
    try {
      const { fresh, conflict, inFlight, retained, idempotencyKey, transaction, store } = keyStore(
        app,
        stored,
        status,
        ({ userId }) => hashRequest({ caller: userId, body: { id, ...body } }),
      );
      execute.mockImplementation((...args) => store.execute(...args));
      if (scenario === 'token bidder') tokenOrganizations.push(supplier);
      else if (scenario.startsWith('revoked issuer')) memberships.mockResolvedValue([]);
      else if (scenario === 'identity outage')
        memberships.mockRejectedValue(new Error('private upstream details'));
      else
        memberships.mockResolvedValue([
          { organizationId: buyer, roles: buyerRoles },
          { organizationId: supplier, roles: [] },
        ]);

      for (const key of [conflict, fresh, inFlight, retained]) {
        if (
          scenario === 'revoked issuer before issue' ||
          scenario === 'bidder on concurrently issued RFQ'
        )
          findAggregation.mockResolvedValueOnce(readyAggregation);
        if (scenario === 'bidder arriving during identity lookup')
          repository.bidderIds.mockResolvedValueOnce(new Set());
        const denied = await api(app, buyer)
          .post(path)
          .set('Idempotency-Key', key)
          .send(body)
          .expect(http);
        expect(denied.body.code).toBe(code);
        if (scenario.includes('bidder'))
          expect(denied.body.details).toMatchObject([{ code: 'CONFLICT_OF_INTEREST' }]);
        expect(denied.headers['retry-after']).toBeUndefined();
        expect(denied.text).not.toContain(supplier);
        expect(denied.text).not.toContain('private');
        expect(enqueue).toHaveBeenCalledTimes(1);
        const cancel = path.endsWith('/cancel');
        const target =
          path === issue
            ? { eventName: 'RFQ_ISSUE_DENIED', fields: { aggregationId } }
            : {
                eventName: cancel ? 'RFQ_CANCELLATION_DENIED' : 'RFQ_BUYER_ACCESS_DENIED',
                fields: {
                  rfqId: id,
                  rfqVersion: cancelled.version,
                  ...(cancel ? {} : { action: 'close' }),
                },
              };
        expect(enqueue).toHaveBeenCalledWith(
          tx,
          expect.objectContaining({
            eventName: target.eventName,
            aggregateId: id,
            organizationId: buyer,
            payload: {
              ...target.fields,
              organizationId: buyer,
              actorId: 'USR_TEST',
              refusalCode: code,
            },
          }),
        );
        enqueue.mockClear();
      }
      expect(memberships).toHaveBeenCalledTimes(scenario === 'token bidder' ? 0 : 4);
      expect(execute).not.toHaveBeenCalled();
      expect(transaction).not.toHaveBeenCalled();
      for (const operation of Object.values(idempotencyKey))
        expect(operation).not.toHaveBeenCalled();
      expect(repository.lockRfq).not.toHaveBeenCalled();
      expect(repository.moveRfq).not.toHaveBeenCalled();
      expect(repository.buyerRecord).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });
});

it('checks one live reader membership per buyer page and only the RFQs shown', async () => {
  const { app, repository, buyerRoles, memberships } = await start(profile('procurement', 'rfq'));
  try {
    buyerRoles.splice(0, buyerRoles.length, 'PROCUREMENT_USER');
    const current = buyerRow({ ...cancelled, cancelReason: 'private reason' });
    const criteria: RfqView['criteria'] = [
      { ...issued.criteria[0], weightBp: 6000 },
      { code: 'DELIVERY', label: 'تحویل', weightBp: 4000, scoringMethod: 'PASS_FAIL', maxScore: 1 },
    ];
    const second = buyerRow({
      ...cancelled,
      id: 'RFQ_01G00000000000000000000001',
      invitedSupplierOrganizationIds: [otherSupplier],
      criteria,
      criteriaDigest: criteriaDigest(criteria),
    });
    const extra = { ...current, id: 'RFQ_01G00000000000000000000000' };
    repository.listRfqs.mockResolvedValue([current, second, extra]);
    repository.findRfq.mockResolvedValue(current);
    const client = api(app, buyer);
    const page = await client.get('/v1/rfqs?side=BUYER&limit=2').expect(200);
    expect(page.body.items).toHaveLength(2);
    expect(page.body.nextCursor).toBe(second.id);
    expect(repository.criteriaOf).toHaveBeenCalledWith([current, second], false);
    expect(repository.invitationsOf).toHaveBeenCalledWith([current, second]);
    expect(page.body.items[1].invitedSupplierOrganizationIds).toStrictEqual([otherSupplier]);
    expect(page.body.items[0].criteria).toStrictEqual(current.criteria);
    expect(page.body.items[1].criteria).toStrictEqual(second.criteria);
    expect(repository.bidderIds).toHaveBeenLastCalledWith({
      organizationId: buyer,
      ids: [rfqId, second.id],
    });
    expect(memberships).toHaveBeenCalledTimes(1);
    const response = await client.get(detail).expect(200);
    expect(memberships).toHaveBeenCalledTimes(2);
    for (const view of [page.body.items[0], response.body]) {
      expect(view).toMatchObject({
        cancelReason: 'private reason',
        invitedSupplierOrganizationIds: [supplier],
      });
    }
  } finally {
    await app.close();
  }
});

describe.each(['read', 'list', 'issueReplay'] as const)('unlocked RFQ %s', (action) => {
  it.each([
    ['token', 'SUBMITTED', 403],
    ['live', 'WITHDRAWN', 403],
    ['unrelated', 'SUBMITTED', action === 'issueReplay' ? 201 : 200],
    ['expired', 'SUBMITTED', 503],
  ] as const)('checks a late bid against %s membership (%s)', async (source, status, expected) => {
    const { app, repository, tokenOrganizations, buyerRoles, memberships, enqueue, tx } =
      await start(profile('procurement', 'rfq'));
    try {
      if (source === 'token') tokenOrganizations.push(supplier);
      if (source === 'live')
        memberships.mockResolvedValue([
          { organizationId: buyer, roles: buyerRoles },
          { organizationId: supplier, roles: [] },
        ]);
      const current = buyerRow(issued);
      repository.findRfq.mockResolvedValue(current);
      repository.listRfqs.mockResolvedValue([current]);
      const list = action === 'list';
      let fetched = false;
      repository.invitationsOf.mockImplementation(async () => {
        fetched = true;
        return invitationsOf([current]);
      });
      repository.buyerRecord.mockImplementation(async () => {
        fetched = true;
        return buyerRecord(current);
      });

      // Exercise the real scoped query. The first quotation appears during the private read,
      // possibly already withdrawn. The final query can itself outlast the identity snapshot.
      let age = 0;
      jest
        .spyOn(app.get(DatabaseClock), 'now')
        .mockImplementation(async () => new Date(rfq.issuedAt.getTime() + age));
      const findMany = jest.fn(async () => {
        if (!fetched) return [];
        if (source === 'expired') age = 30_001;
        return [{ organizationId: buyer, rfqId, supplierOrganizationId: supplier, status }];
      });
      Object.assign(tx, { quotation: { findMany } });
      const real = new RfqRepository(app.get(PrismaService));
      repository.bidderIds.mockImplementation(real.bidderIds.bind(real));

      const client = api(app, buyer);
      const response = await (
        action === 'issueReplay'
          ? client.post(issue).send(issueBody)
          : client.get(list ? '/v1/rfqs?side=BUYER' : detail)
      ).expect(expected);
      expect(fetched).toBe(true);
      expect(findMany).toHaveBeenLastCalledWith({
        where: { organizationId: buyer, rfqId: list ? { in: [rfqId] } : rfqId },
        select: { organizationId: true, rfqId: true, supplierOrganizationId: true },
      });
      if (source === 'unrelated') {
        expect(list ? response.body.items[0] : response.body).toMatchObject({
          invitedSupplierOrganizationIds: [supplier],
        });
        expect(enqueue).not.toHaveBeenCalled();
        return;
      }
      if (expected === 403)
        expect(response.body.details).toMatchObject([{ code: 'CONFLICT_OF_INTEREST' }]);
      expect(response.text).not.toContain(supplier);
      expect(response.text).not.toContain(issued.criteriaDigest);
      expect(enqueue).toHaveBeenCalledTimes(1);
      expect(enqueue).toHaveBeenCalledWith(
        tx,
        expect.objectContaining({
          eventName: list ? 'RFQ_BUYER_LIST_DENIED' : 'RFQ_BUYER_ACCESS_DENIED',
          aggregateId: list ? buyer : rfqId,
          organizationId: buyer,
          payload: {
            ...(list ? {} : { rfqId, rfqVersion: current.version, action }),
            organizationId: buyer,
            actorId: 'USR_TEST',
            refusalCode: expected === 403 ? 'FORBIDDEN' : 'UPSTREAM_UNAVAILABLE',
          },
        }),
      );
    } finally {
      await app.close();
    }
  });
});

describe('supplier invitation scope', () => {
  const first = buyerRow(issued);
  const secondCriteria = issued.criteria.map((criterion) => ({ ...criterion, label: 'قیمت' }));
  const second = buyerRow({
    ...issued,
    criteria: secondCriteria,
    criteriaDigest: criteriaDigest(secondCriteria),
    organizationId: 'ORG_SECOND_BUYER',
    id: 'RFQ_01H00000000000000000000001',
  });
  const [invitation] = invitationRows(first);
  const [other] = invitationRows(second);
  const list = '/v1/rfqs?side=SUPPLIER';
  const closedFirst = buyerRow(closed);
  const closedSecond = {
    ...second,
    status: closedFirst.status,
    closedAt: closedFirst.closedAt,
    version: closedFirst.version,
  };

  // Exercise the real cross-tenant queries and projection. The synthetic database can
  // return unrelated rows even for a correct predicate.
  async function setup() {
    const { app, repository, tx } = await start(profile('procurement', 'rfq'));
    const db = {
      $queryRaw: jest.fn().mockResolvedValue([other, invitation]),
      rfqInvitation: { findFirst: jest.fn().mockResolvedValue(invitation) },
      rfq: {
        findFirst: jest.fn().mockResolvedValue(first),
        findMany: jest.fn().mockResolvedValue([first, second]),
      },
      rfqCriterion: { findMany: jest.fn().mockResolvedValue(criterionRows(first)) },
    };
    Object.assign(tx, db);
    const reads = new RfqRepository(app.get(PrismaService));
    repository.findRfq.mockResolvedValue(null);
    Object.assign(repository, {
      invitedRecord: reads.invitedRecord.bind(reads),
      listInvited: reads.listInvited.bind(reads),
      criteriaOf: reads.criteriaOf.bind(reads),
    });
    return { app, db, client: api(app, supplier) };
  }

  it.each([
    { change: 'supplier', row: { ...invitation, supplierOrganizationId: otherSupplier } },
    { change: 'requested RFQ', row: { ...invitation, rfqId: second.id } },
  ])('refuses a substituted $change on the detail invitation', async ({ row }) => {
    const { app, db, client } = await setup();
    try {
      db.rfqInvitation.findFirst.mockResolvedValue(row);
      await client.get(detail).expect(404);
      expect(db.rfq.findFirst).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it.each([
    { change: 'buyer', row: { ...first, organizationId: second.organizationId } },
    { change: 'RFQ', row: { ...first, id: second.id } },
    { change: 'buyer and RFQ', row: second },
  ])('refuses a substituted $change before loading detail criteria', async ({ row }) => {
    const { app, db, client } = await setup();
    try {
      db.rfq.findFirst.mockResolvedValue(row);
      db.rfqCriterion.findMany.mockResolvedValue(criterionRows(row));
      await client.get(detail).expect(404);
      expect(db.rfqCriterion.findMany).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it.each([
    { change: 'uninvited RFQ', rows: [second, { ...first, id: 'RFQ_OTHER' }] },
    { change: 'wrong buyer', rows: [second, { ...first, organizationId: second.organizationId }] },
    {
      change: 'crossed buyers',
      rows: [
        { ...second, organizationId: first.organizationId },
        { ...first, organizationId: second.organizationId },
      ],
    },
    { change: 'duplicate RFQ', rows: [second, second] },
    { change: 'missing RFQ', rows: [second] },
  ])('rejects the whole page including lookahead for $change', async ({ rows }) => {
    const { app, db, client } = await setup();
    try {
      db.rfq.findMany.mockResolvedValue(rows);
      db.rfqCriterion.findMany.mockResolvedValue(criterionRows(rows[0]));
      const response = await client.get(list + '&limit=1').expect(500);
      expect(response.body.code).toBe('INTERNAL_ERROR');
      expect(response.body).not.toHaveProperty('items');
      expect(db.rfqCriterion.findMany).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it.each([
    { position: 'visible', rows: [first, closedSecond] },
    { position: 'lookahead', rows: [closedFirst, second] },
  ])(
    'rejects the page when the $position RFQ closes after the invitation query',
    async ({ rows }) => {
      const { app, db, client } = await setup();
      try {
        db.rfq.findMany.mockResolvedValueOnce(rows);
        db.rfqCriterion.findMany.mockResolvedValueOnce(criterionRows(second));
        const response = await client
          .get(list)
          .query({ status: 'PUBLISHED', limit: 1 })
          .expect(500);
        expect(response.body.code).toBe('INTERNAL_ERROR');
        expect(response.body).not.toHaveProperty('items');
        expect(response.body).not.toHaveProperty('nextCursor');
        expect(db.rfqCriterion.findMany).not.toHaveBeenCalled();
      } finally {
        await app.close();
      }
    },
  );

  it.each([
    { scope: 'filtered', filter: { status: 'CLOSED' }, lookahead: closedFirst },
    { scope: 'unfiltered', filter: {}, lookahead: first },
  ])('keeps a valid $scope supplier page redacted', async ({ filter, lookahead }) => {
    const { app, db, client } = await setup();
    try {
      db.rfq.findMany.mockResolvedValueOnce([lookahead, closedSecond]);
      db.rfqCriterion.findMany.mockResolvedValueOnce(criterionRows(closedSecond));
      const page = await client
        .get(list)
        .query({ ...filter, limit: 1 })
        .expect(200);
      const pairs = [second, first].map(({ organizationId, id }) => ({ organizationId, id }));
      expect(db.rfq.findMany).toHaveBeenCalledWith({ where: { ...filter, OR: pairs } });
      expect(page.body.nextCursor).toBe(second.id);
      expect(page.body.items).toMatchObject([
        { id: second.id, status: 'CLOSED', criteria: secondCriteria },
      ]);
      expect(page.body.items[0]).not.toHaveProperty('invitedSupplierOrganizationIds');
      expect(page.body.items[0]).not.toHaveProperty('cancelReason');
    } finally {
      await app.close();
    }
  });

  it.each([
    {
      change: 'mixed suppliers',
      rows: [other, { ...invitation, supplierOrganizationId: otherSupplier }],
    },
    { change: 'duplicate RFQ IDs', rows: [other, { ...invitation, rfqId: second.id }] },
    {
      change: 'more than one lookahead',
      rows: [{ ...other, rfqId: 'RFQ_01H00000000000000000000002' }, other, invitation],
    },
    { change: 'an ID equal to the cursor', rows: [other, invitation], cursor: second.id },
    { change: 'an ID above the cursor', rows: [other], cursor: first.id },
    { change: 'ascending lookahead', rows: [invitation, other] },
  ])('rejects $change in the invitation join before loading RFQs', async ({ rows, cursor }) => {
    const { app, db, client } = await setup();
    try {
      db.$queryRaw.mockResolvedValue(rows);
      const response = await client.get(list).query({ limit: 1, cursor }).expect(500);
      expect(response.body.code).toBe('INTERNAL_ERROR');
      expect(response.body).not.toHaveProperty('items');
      expect(db.rfq.findMany).not.toHaveBeenCalled();
      expect(db.rfqCriterion.findMany).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it('rejects a matching criterion under another buyer before returning the record', async () => {
    const { app, db } = await setup();
    try {
      db.rfqCriterion.findMany.mockResolvedValue(
        criterionRows({ ...first, organizationId: second.organizationId }),
      );
      await expect(app.get(RfqRepository).invitedRecord(supplier, rfqId)).rejects.toBeInstanceOf(
        RastaError,
      );
    } finally {
      await app.close();
    }
  });

  it('rejects criteria outside the shown invitation even alongside complete criteria', async () => {
    const { app, db, client } = await setup();
    try {
      db.rfqCriterion.findMany.mockResolvedValue([
        ...criterionRows(second),
        ...criterionRows(first),
      ]);
      await client.get(list + '&limit=1').expect(500);
      await client.get(detail).expect(500);
    } finally {
      await app.close();
    }
  });

  it('loads exact buyer/RFQ pairs across buyers and preserves order, cursor and redaction', async () => {
    const { app, db, client } = await setup();
    try {
      const pairs = [second, first].map(({ organizationId, id }) => ({ organizationId, id }));
      db.rfqCriterion.findMany.mockResolvedValueOnce([
        ...criterionRows(first),
        ...criterionRows(second),
      ]);
      const page = await client.get(list).expect(200);
      expect(db.rfq.findMany).toHaveBeenCalledWith({ where: { OR: pairs } });
      expect(page.body.items).toMatchObject(pairs);
      expect(page.body.items[0].criteria).toEqual(secondCriteria);
      expect(page.body.items[1].criteria).toEqual(issued.criteria);
      db.rfqCriterion.findMany.mockResolvedValueOnce(criterionRows(second));
      const limited = await client.get(list + '&limit=1').expect(200);
      expect(limited.body).toEqual({ items: [page.body.items[0]], nextCursor: second.id });
      db.$queryRaw.mockResolvedValueOnce([invitation]);
      db.rfq.findMany.mockResolvedValueOnce([first]);
      const next = await client
        .get(list)
        .query({ limit: 1, cursor: limited.body.nextCursor })
        .expect(200);
      expect(next.body).toEqual({ items: [page.body.items[1]], nextCursor: null });
      const read = await client.get(detail).expect(200);
      expect(read.body).toEqual(page.body.items[1]);
      for (const item of page.body.items) {
        expect(item).not.toHaveProperty('invitedSupplierOrganizationIds');
        expect(item).not.toHaveProperty('cancelReason');
      }
    } finally {
      await app.close();
    }
  });
});

it('keeps invited supplier views redacted and independent of buyer membership checks', async () => {
  const { app, repository, memberships } = await start(profile('procurement', 'rfq'));
  try {
    const current = buyerRow({
      ...cancelled,
      cancelReason: 'private reason',
      invitedSupplierOrganizationIds: [supplier, otherSupplier],
    });
    repository.findRfq.mockResolvedValue(null);
    repository.listInvited.mockResolvedValue([current]);
    repository.invitedRecord.mockResolvedValueOnce(buyerRecord(current));
    memberships.mockRejectedValue(new Error('private upstream details'));
    const client = api(app, supplier);
    const page = await client.get('/v1/rfqs?side=SUPPLIER').expect(200);
    expect(repository.criteriaOf).toHaveBeenCalledWith([current], true);
    const response = await client.get(detail).expect(200);
    for (const view of [page.body.items[0], response.body]) {
      expect(view.id).toBe(rfqId);
      expect(view.criteria).toStrictEqual(issued.criteria);
      expect(view.criteriaDigest).toBe(issued.criteriaDigest);
      expect(view).not.toHaveProperty('issuedBy');
      expect(view).not.toHaveProperty('cancelledBy');
      expect(view).not.toHaveProperty('cancelReason');
      expect(view).not.toHaveProperty('invitedSupplierOrganizationIds');
    }
    expect(memberships).not.toHaveBeenCalled();
    expect(repository.bidderIds).not.toHaveBeenCalled();
  } finally {
    await app.close();
  }
});

it.each([
  ['live supplier', 403, 'FORBIDDEN'],
  ['revoked membership', 403, 'INSUFFICIENT_ROLE'],
  ['identity outage', 503, 'UPSTREAM_UNAVAILABLE'],
] as const)('checks %s on fresh issue after claiming the key', async (scenario, status, code) => {
  const { app, findAggregation, execute, memberships, enqueue, tx, repository, buyerRoles } =
    await start(profile('procurement', 'rfq'));
  try {
    findAggregation.mockResolvedValue(readyAggregation);
    memberships.mockResolvedValueOnce([{ organizationId: buyer, roles: buyerRoles }]);
    const hold = jest.fn();
    const complete = jest.fn();
    execute.mockImplementationOnce(async (_endpoint, _key, _body, _status, work) => ({
      result: await work({ hold, complete }),
      executed: true,
    }));
    if (scenario === 'identity outage')
      memberships.mockRejectedValueOnce(new Error('private upstream details'));
    else
      memberships.mockResolvedValueOnce(
        scenario === 'live supplier'
          ? [{ organizationId: buyer, roles: ['SUPPLIER', 'ORGANIZATION_ADMIN'] }]
          : [],
      );
    const response = await api(app, buyer).post(issue).send(issueBody).expect(status);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(memberships).toHaveBeenCalledTimes(2);
    expect(response.body.code).toBe(code);
    expect(response.text).not.toContain('private');
    expect(response.text).not.toContain(supplier);
    expect(memberships).toHaveBeenCalledWith('USR_TEST');
    expect(hold).not.toHaveBeenCalled();
    expect(complete).not.toHaveBeenCalled();
    expect(repository.buyerRecord).not.toHaveBeenCalled();
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(enqueue).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({
        eventName: 'RFQ_ISSUE_DENIED',
        aggregateId: aggregationId,
        organizationId: buyer,
        payload: { aggregationId, organizationId: buyer, actorId: 'USR_TEST', refusalCode: code },
      }),
    );
  } finally {
    await app.close();
  }
});

describe.each(['cancel', 'cancel replay', 'close', 'close replay', 'read', 'list', 'issue replay'])(
  'RFQ buyer access on %s',
  (mode) => {
    const cancel = mode.startsWith('cancel');
    const list = mode === 'list';
    const read = mode === 'read';
    const replayIssue = mode === 'issue replay';
    const locked = cancel || mode.startsWith('close');
    it.each([
      ['dual role', 403],
      ['live SUPPLIER', 403],
      ['live SYSTEM_ADMIN', 403],
      ['live AUDITOR', 403],
      ['revoked issuer', 403],
      ['token bidder', 403],
      ['live bidder', 403],
      ['new bidder during verification', 403],
      ['identity outage', 503],
      ['stale membership', 503],
      ['future membership', 503],
      ['expired during scope recheck', 503],
      ...(locked ? [['expired at lock', 503] as const] : []),
      ...(read || list || mode.endsWith('replay')
        ? [['expired before disclosure', 503] as const]
        : []),
      ...(list ? [] : [['foreign dual role', 404] as const]),
    ] as const)('rejects %s without disclosing the buyer response', async (scenario, status) => {
      const { app, repository, execute, tokenOrganizations, buyerRoles, memberships, enqueue, tx } =
        await start(profile('procurement', 'rfq'));
      try {
        const current = buyerRow(
          mode === 'cancel'
            ? { ...closed, status: 'EVALUATING', version: 3 }
            : mode === 'close'
              ? issued
              : { ...cancelled, cancelReason: 'private reason' },
        );
        repository.listRfqs.mockResolvedValue([current]);
        repository.findRfq.mockResolvedValue(current);
        repository.lockRfq.mockResolvedValue(current);
        const complete = jest.fn();
        if (replayIssue) {
          // Access changes while waiting for the receipt, after a valid issue preflight.
          jest.spyOn(app.get(OpeningMemberships), 'read').mockResolvedValueOnce({
            asOf: rfq.issuedAt.toISOString(),
            memberships: [{ organizationId: buyer, roles: buyerRoles }],
          });
          repository.bidderIds.mockResolvedValueOnce(new Set()).mockResolvedValueOnce(new Set());
        }
        if (mode === 'cancel' || mode === 'close') {
          execute.mockImplementation(async (_endpoint, _key, _body, _status, work) => ({
            result: await work({ hold: jest.fn(), complete }),
            executed: true,
          }));
        }
        if (scenario.endsWith('dual role')) buyerRoles.push('SUPPLIER');
        if (scenario.startsWith('live ') && scenario !== 'live bidder')
          memberships.mockResolvedValue([
            { organizationId: buyer, roles: [...buyerRoles, scenario.slice('live '.length)] },
          ]);
        if (scenario === 'revoked issuer') {
          // A valid issuer can lose access while waiting for a claim or replay.
          if (locked)
            memberships.mockResolvedValueOnce([{ organizationId: buyer, roles: buyerRoles }]);
          memberships.mockResolvedValue([]);
        }
        if (scenario === 'token bidder' || scenario === 'dual role')
          tokenOrganizations.push(supplier);
        if (scenario === 'identity outage')
          memberships.mockRejectedValue(new Error('private upstream details'));
        if (scenario.startsWith('expired ')) {
          let age = 29_900;
          jest
            .spyOn(app.get(DatabaseClock), 'now')
            .mockImplementation(async () => new Date(rfq.issuedAt.getTime() + age));
          let wait = list ? repository.invitationsOf : repository.buyerRecord;
          if (scenario === 'expired at lock') wait = repository.lockRfq;
          if (scenario === 'expired during scope recheck') {
            wait = repository.bidderIds;
            wait.mockResolvedValueOnce(new Set([supplier]));
          }
          const readResult = wait.getMockImplementation()!;
          wait.mockImplementationOnce((...args: unknown[]) => {
            age += 101;
            return readResult(...args);
          });
        }
        if (scenario === 'stale membership' || scenario === 'future membership') {
          const offset = scenario === 'stale membership' ? -30_001 : 5001;
          jest.spyOn(app.get(OpeningMemberships), 'read').mockResolvedValueOnce({
            asOf: new Date(rfq.issuedAt.getTime() + offset).toISOString(),
            memberships: [{ organizationId: buyer, roles: buyerRoles }],
          });
        }
        if (scenario === 'live bidder' || scenario === 'new bidder during verification') {
          memberships.mockResolvedValue([
            { organizationId: buyer, roles: buyerRoles },
            { organizationId: supplier, roles: [] },
          ]);
          if (scenario === 'new bidder during verification') {
            if (locked) {
              // The bidder only becomes visible once the command or replay locks the RFQ.
              repository.bidderIds.mockImplementation(async (_scope: unknown, client?: unknown) =>
                client === tx ? new Set([supplier]) : new Set(),
              );
            } else repository.bidderIds.mockResolvedValueOnce(new Set());
          }
        }
        const client = api(app, status === 404 ? 'ORG_OTHER' : buyer);
        const response = await (
          read
            ? client.get(detail)
            : list
              ? client.get('/v1/rfqs?side=BUYER')
              : replayIssue
                ? client.post(issue).send(issueBody)
                : !cancel
                  ? client.post(detail + '/close')
                  : client.post(detail + '/cancel').send({
                      ...cancelBody,
                      expectedVersion: current.version - (mode === 'cancel replay' ? 1 : 0),
                      reason: 'private reason',
                    })
        ).expect(status);
        if (status === 503) expect(response.body.code).toBe('UPSTREAM_UNAVAILABLE');
        if (scenario.includes('bidder'))
          expect(response.body.details).toMatchObject([{ code: 'CONFLICT_OF_INTEREST' }]);
        expect(response.text).not.toContain(supplier);
        expect(response.text).not.toContain('private');
        expect(repository.moveRfq).not.toHaveBeenCalled();
        if (scenario.startsWith('expired ')) {
          expect(response.text).not.toContain(issued.criteriaDigest);
          expect(response.body).not.toHaveProperty('data');
        }
        if (locked && scenario === 'expired during scope recheck')
          expect(execute).not.toHaveBeenCalled();
        const disclosing = scenario === 'expired before disclosure';
        expect(repository.buyerRecord).toHaveBeenCalledTimes(disclosing && !list ? 1 : 0);
        expect(complete).not.toHaveBeenCalled();
        expect(repository.invitationsOf).toHaveBeenCalledTimes(disclosing && list ? 1 : 0);
        if (scenario.endsWith('dual role')) expect(execute).not.toHaveBeenCalled();
        else if (replayIssue) expect(execute).toHaveBeenCalledTimes(1);
        if (locked && scenario === 'revoked issuer') {
          expect(execute).toHaveBeenCalledTimes(1);
          expect(memberships).toHaveBeenCalledTimes(2);
        }
        if (scenario.endsWith('dual role') || scenario === 'token bidder')
          expect(memberships).not.toHaveBeenCalled();
        if (
          locked &&
          (scenario === 'new bidder during verification' ||
            scenario === 'expired at lock' ||
            disclosing)
        ) {
          expect(repository.bidderIds).toHaveBeenLastCalledWith(current, tx);
          expect(repository.lockRfq.mock.invocationCallOrder[0]).toBeLessThan(
            repository.bidderIds.mock.invocationCallOrder.at(-1)!,
          );
        } else expect(repository.lockRfq).not.toHaveBeenCalled();
        if (status === 404) expect(enqueue).not.toHaveBeenCalled();
        else if (replayIssue && scenario === 'dual role') {
          expect(enqueue).toHaveBeenCalledTimes(1);
          expect(enqueue).toHaveBeenCalledWith(
            tx,
            expect.objectContaining({
              eventName: 'RFQ_ISSUE_DENIED',
              aggregateId: aggregationId,
              payload: {
                aggregationId,
                organizationId: buyer,
                actorId: 'USR_TEST',
                refusalCode: 'FORBIDDEN',
              },
            }),
          );
        } else {
          expect(enqueue).toHaveBeenCalledTimes(1);
          expect(enqueue).toHaveBeenCalledWith(
            tx,
            expect.objectContaining({
              eventName: cancel
                ? 'RFQ_CANCELLATION_DENIED'
                : list
                  ? 'RFQ_BUYER_LIST_DENIED'
                  : 'RFQ_BUYER_ACCESS_DENIED',
              aggregateId: list ? buyer : rfqId,
              payload: {
                ...(list ? {} : { rfqId, rfqVersion: current.version }),
                ...(cancel || list
                  ? {}
                  : { action: read ? 'read' : replayIssue ? 'issueReplay' : 'close' }),
                organizationId: buyer,
                actorId: 'USR_TEST',
                refusalCode: response.body.code,
              },
            }),
          );
        }
      } finally {
        await app.close();
      }
    });
  },
);

it.each([
  { command: 'close', body: {}, status: 'CLOSED' },
  {
    command: 'cancel',
    body: { expectedVersion: 3, reasonCode: 'BUYER_REQUEST' },
    status: 'CANCELLED',
  },
])(
  'accepts $command at exactly 30,000 ms and replays with one transition and one outbox event',
  async ({ command, body, status }) => {
    const { app, repository, tx, execute, enqueue } = await start(profile('procurement', 'rfq'));
    try {
      const initial = {
        ...buyerRow(issued),
        quotationClosingAt: rfq.issuedAt,
        status: command === 'cancel' ? 'EVALUATING' : 'PUBLISHED',
        version: command === 'cancel' ? 3 : 1,
      };
      repository.findRfq.mockResolvedValue(initial);
      let age = 29_900;
      jest
        .spyOn(app.get(DatabaseClock), 'now')
        .mockImplementation(async () => new Date(rfq.issuedAt.getTime() + age));
      repository.lockRfq.mockImplementationOnce(async () => {
        age += 100;
        return initial;
      });
      repository.moveRfq.mockImplementation(
        (...[_tx, current, next, changes]: Parameters<RfqRepository['moveRfq']>) => {
          // Replay reads the persisted actor, which the HTTP receipt omits.
          const persisted = { ...current, ...changes, status: next, version: current.version + 1 };
          repository.findRfq.mockResolvedValue(persisted);
          repository.lockRfq.mockResolvedValue(persisted);
          return persisted;
        },
      );

      // Keep the single claim and the response written by the real command's fence.
      let row: object | undefined;
      const idempotencyKey = {
        create: jest.fn(({ data }: { data: object }) => {
          if (row) throw Object.assign(new Error('duplicate'), { code: 'P2002' });
          row = data;
        }),
        findFirst: jest.fn(() => row),
        updateMany: jest.fn(({ data }: { data: object }) => {
          row = { ...row, ...data };
          return { count: 1 };
        }),
      };
      Object.assign(tx, { idempotencyKey, $queryRaw: jest.fn().mockResolvedValue([{ held: 1 }]) });
      const store = new IdempotencyStore(
        app.get(PrismaService),
        app.get(ENV),
        app.get(DatabaseClock),
      );
      execute.mockImplementation((...args) => store.execute(...args));

      const send = () => api(app, buyer).post(`${detail}/${command}`).send(body);
      const first = await send().expect(200);
      expect(first.body).toMatchObject({ id: rfqId, status, version: initial.version + 1 });
      await send().expect(200, first.body);
      expect(repository.lockRfq).toHaveBeenCalledWith(tx, buyer, rfqId);
      expect(repository.lockRfq).toHaveBeenCalledTimes(2);
      expect(repository.moveRfq).toHaveBeenCalledTimes(1);
      expect(enqueue).toHaveBeenCalledTimes(1);
      expect(enqueue).toHaveBeenCalledWith(
        tx,
        expect.objectContaining({
          eventName: `RFQ_${status}`,
          organizationId: buyer,
          aggregateId: rfqId,
        }),
      );
      expect(idempotencyKey.updateMany).toHaveBeenCalledTimes(1);
      expect(idempotencyKey.findFirst).toHaveBeenCalledTimes(1);
    } finally {
      await app.close();
    }
  },
);

it.each([
  { command: 'submission', method: 'put', path: mine, body: quote },
  { command: 'revision', method: 'put', path: mine, body: { ...quote, expectedRevision: 1 } },
  {
    command: 'withdrawal',
    method: 'post',
    path: `${mine}/withdraw`,
    body: { expectedRevision: 1 },
  },
] as const)(
  'checks the invitation before key access for quotation $command',
  async ({ method, path, body }) => {
    const { app, keys, repository, execute, findOwn, receiptSnapshot, enqueue } = await start(
      profile('procurement', 'rfq'),
    );
    try {
      const { stored, snapshot } = quotationReplay(path, body, keys);
      receiptSnapshot.mockResolvedValueOnce(snapshot);
      const retainedBody = { ...stored };
      const { fresh, conflict, retained, idempotencyKey, transaction, store } = keyStore(
        app,
        retainedBody,
        200,
        (requester) => keys.requestDigest(requester, canonicalize({ id: rfqId, ...body })),
      );
      execute.mockImplementation((...args) => store.execute(...args));
      const send = (key: string, org = supplier) =>
        api(app, org)[method](path).set('Idempotency-Key', key).send(body);

      const expected = authenticateReceipt(
        receiptKey(`Bearer ${supplier}`),
        { organizationId: buyer, supplierOrganizationId: supplier },
        stored,
        { id: retained, body },
      );
      const replay = await send(retained).expect(200);
      expect(replay.body).toStrictEqual(expected);
      expect(retainedBody).toStrictEqual(stored);
      expect(receiptSnapshot).toHaveBeenCalledWith(expect.anything(), supplier, rfqId, true);
      const reused = await send(conflict).expect(409);
      expect(reused.body.code).toBe('IDEMPOTENCY_KEY_REUSED');

      jest.clearAllMocks();
      for (const key of [fresh, conflict, retained]) {
        const uninvited = await send(key, otherSupplier);
        expect(repository.invitedRecord).toHaveBeenLastCalledWith(otherSupplier, rfqId);
        repository.invitedRecord.mockResolvedValueOnce(null);
        const missing = await send(key);
        expect(repository.invitedRecord).toHaveBeenLastCalledWith(supplier, rfqId);
        for (const response of [uninvited, missing]) {
          expect(response.status).toBe(404);
          expect(response.body).toStrictEqual({
            code: 'NOT_FOUND',
            message: 'Rfq not found',
            path,
            correlationId: expect.any(String),
            timestamp: expect.any(String),
          });
        }
      }
      for (const call of [
        execute,
        transaction,
        ...Object.values(idempotencyKey),
        findOwn,
        receiptSnapshot,
        enqueue,
      ])
        expect(call).not.toHaveBeenCalled();

      // Access can change while a duplicate waits for the original claim.
      receiptSnapshot.mockResolvedValueOnce(null);
      await send(retained).expect(404);
      expect(execute).toHaveBeenCalledTimes(1);
      expect(findOwn).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  },
);

it.each(['UNION_ADMIN', 'SYSTEM_ADMIN', 'AUDITOR'])(
  'blocks an invited supplier with %s before claiming or replaying a quotation key',
  async (role) => {
    const { app, execute } = await start(profile('procurement', 'rfq'), ['SUPPLIER', role]);
    try {
      const client = api(app, supplier);
      const responses = [
        await client.put(mine).send(quote),
        await client.put(mine).send({ ...quote, expectedRevision: 1 }),
        await client.post(`${mine}/withdraw`).send({ expectedRevision: 1 }),
      ];
      expect(execute).not.toHaveBeenCalled();
      for (const response of responses) {
        expect(response.status).toBe(403);
        expect(response.text).not.toMatch(/(?<![\w-])82912345(?!\w)|sealed answer|QOT_/);
      }
    } finally {
      await app.close();
    }
  },
);

it.each([
  ...profiles.duplicateKeys,
  ...profiles.rejected.map((selection) => JSON.stringify(selection)),
  undefined,
  '{',
  profile('procurement'),
  profile('procurement', 'rewards'),
  profile('rfq'),
  profile('procurement', 'rfq', 'unknown'),
  profile('rfq', 'procurement', 'rfq'),
])('blocks every RFQ route without storage or replay for profile %#', async (raw) => {
  const { app, calls } = await start(raw);
  try {
    await api(app, buyer)
      .post(detail + '/purchase-order/approval-preview')
      .send({ expectedVersion: 4, quotationId })
      .expect(403);
    await api(app, buyer)
      .get(detail + '/evaluation')
      .expect(403);
    await api(app, buyer)
      .post(detail + '/evaluate')
      .send({ expectedVersion: 3 })
      .expect(403);
    await api(app, buyer)
      .post(detail + '/evaluations')
      .send({ kind: 'QUALIFICATION', quotationId, qualified: true })
      .expect(403);
    await api(app, buyer)
      .post(detail + '/open-quotations')
      .send({ expectedVersion: 2 })
      .expect(403);
    await request(app.getHttpServer()).get(detail).expect(401);
    await request(app.getHttpServer())
      .post(issue)
      .set('Authorization', `Bearer ${buyer}`)
      .send(issueBody)
      .expect(403);
    for (const [method, path, org, , body] of routes) {
      const response = await api(app, org)[method](path).send(body).expect(403);
      expect(response.body.code).toBe('FORBIDDEN');
      expect(response.text).not.toContain('profile-probe');
      expect(response.text).not.toMatch(/(?<![\w-])82912345(?!\w)|sealed answer|QOT_/);
    }
    for (const call of calls) expect(call).not.toHaveBeenCalled();
  } finally {
    await app.close();
  }
});

it.each([
  ...profiles.accepted.map((selection) => JSON.stringify(selection)),
  profile('procurement', 'rfq'),
  profile('rfq', 'rewards', 'procurement'),
])(
  'allows authorized reads and replays while keeping tenant and role checks for profile %#',
  async (raw) => {
    const { app, execute } = await start(raw);
    try {
      for (const [method, path, org, status, body] of routes) {
        const response = await api(app, org)[method](path).send(body).expect(status);
        expect(response.text).not.toMatch(/(?<![\w-])82912345(?!\w)|sealed answer/);
      }
      expect(execute).toHaveBeenCalledTimes(6);
      await request(app.getHttpServer())
        .post(issue)
        .set('Authorization', `Bearer ${buyer}`)
        .send(issueBody)
        .expect(400);
      const other = api(app, 'ORG_OTHER');
      await other.get(detail).expect(404);
      await other.post(issue).send(issueBody).expect(404);
      await other.post(`${detail}/close`).expect(404);
      await other
        .post(`${detail}/cancel`)
        .send({ expectedVersion: 1, reasonCode: 'BUYER_REQUEST' })
        .expect(404);
      await api(app, otherSupplier).put(mine).send(quote).expect(404);
      await api(app, otherSupplier)
        .post(`${mine}/withdraw`)
        .send({ expectedRevision: 1 })
        .expect(404);
      await api(app, buyer).put(mine).send(quote).expect(403);
      await api(app, supplier).get('/v1/rfqs?side=BUYER').expect(403);
    } finally {
      await app.close();
    }
  },
);

it('authenticates buyer quotation review and prohibits caching', async () => {
  const { app, review } = await start(profile('procurement', 'rfq'));
  try {
    const path = detail + '/quotations';
    const body = { rfqId, opened: false, count: 0, items: [] };
    review.mockResolvedValueOnce(body);
    await request(app.getHttpServer()).get(path).expect(401);
    await api(app, buyer).get(path).expect('Cache-Control', 'private, no-store').expect(200, body);
    expect(review).toHaveBeenCalledTimes(1);
  } finally {
    await app.close();
  }
});
