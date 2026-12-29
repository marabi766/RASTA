import 'reflect-metadata';
import { isDeepStrictEqual } from 'node:util';
import { VersioningType, type INestApplication } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import {
  AllExceptionsFilter,
  AUTH_OPTIONS,
  AuthGuard,
  EXCEPTION_FILTER_LOGGER,
  RequestContextMiddleware,
  RolesGuard,
} from '@rasta/nest-common';
import { expectNotDisclosed } from '@rasta/testing';
import request from 'supertest';
import { ProcurementAccess } from '../access/access';
import type { ProcurementEnv } from '../config/env';
import type { Prisma, Quotation, Rfq } from '../generated/prisma';
import { WORKFLOW } from '../policy/policy.state-machine';
import type { ExtendedPrismaClient } from '../prisma/prisma.service';
import type { ReviewedQuotation } from '../quotation/dto';
import { QUOTATION_SEALING } from '../quotation/sealing';
import type { RfqKeyProvider } from '../rfq/key-provider';
import { ENV } from '../tokens';
import {
  createResolveApprovalDecisionTarget,
  type ReadApprovalDecisionObservations,
} from './approval-decision-target';
import { APPROVAL_OBSERVATIONS, type ApprovalObservationRepository } from './approval-observation';
import type { ApproverInboxDependencies } from './approver-inbox';
import {
  APPROVER_INBOX_DEPENDENCIES,
  ApproverInboxReadController,
  ApprovalObservationController,
} from './approver-inbox.controller';

const path = '/v1/purchase-order-approvals';
const authority = 'ORG-AUTHORITY';
const buyer = 'ORG-BUYER';
const supplier = 'ORG-SUPPLIER';
const role = 'UNION_ADMIN';
const grant = { organizationId: authority, roles: [role] };
const now = new Date('2031-02-02T12:00:00Z');
const pageSize = 20;
const step = { authorityOrganizationId: authority, role, label: 'بررسی سفارش', stepOrder: 1 };
const unitPriceMinor = '9007199254740993';
const justification = 'زمان تحویل کوتاه‌تر';

// Supply the signed evidence independently of the approval JSON returned by the page.
function mockRanking(rfq: Rfq) {
  const quotationId = rfq.id.replace('RFQ_', 'QOT_');
  return [{ quotationId, rank: 1, tied: true, totalScaled: '100' }];
}

jest.mock('../rfq/evaluation-record', () => ({
  ...jest.requireActual('../rfq/evaluation-record'),
  frozenEvaluation: async (_tx: unknown, _keys: unknown, rfq: Rfq) => ({
    openedAt: now.toISOString(),
    matrixDigest: 'a'.repeat(64),
    evidenceDigest: 'e'.repeat(64),
    rows: mockRanking(rfq),
  }),
}));
jest.mock('../rfq/scoring-record', () => ({
  ...jest.requireActual('../rfq/scoring-record'),
  inspectEvaluation: async (_tx: unknown, _keys: unknown, rfq: Rfq) => ({
    evidenceDigest: 'e'.repeat(64),
    matrix: { ready: true, rows: mockRanking(rfq) },
  }),
}));
jest.mock('../rfq/opening-proof', () => ({
  ...jest.requireActual('../rfq/opening-proof'),
  confirmsEvaluation: async () => true,
  confirmsReview: async () => true,
}));
jest.mock('../quotation/opening', () => ({
  ...jest.requireActual('../quotation/opening'),
  openingSnapshot: async () => 'snapshot',
  verifyEnvelopes: (
    _keys: unknown,
    _rfq: Rfq,
    rows: Quotation[],
    _chain: unknown,
    reviewed: ReviewedQuotation[],
  ) => {
    for (const row of rows)
      reviewed.push({
        quotationId: row.id,
        supplierOrganizationId: row.supplierOrganizationId,
        status: 'SUBMITTED',
        receivedAt: row.receivedAt.toISOString(),
        content: { unitPriceMinor, answers: [{ criterionCode: 'FIT', answer: 'پاسخ محرمانه' }] },
      });
  },
}));

function round(index: number, organizationId = buyer) {
  const suffix = String(index).padStart(26, '0');
  return {
    approvalId: 'POA_' + suffix,
    organizationId,
    rfqId: 'RFQ_' + suffix,
    quotationId: 'QOT_' + suffix,
    currentStepOrder: 1,
    terms: {
      organizationId,
      rfqId: 'RFQ_' + suffix,
      rfqVersion: 4,
      quotationId: 'QOT_' + suffix,
      supplierOrganizationId: supplier,
      revision: 1,
      quantity: 3,
      unitPriceMinor,
      amountMinor: (BigInt(unitPriceMinor) * 3n).toString(),
      rank: 1,
      tied: true,
      matrixDigest: 'a'.repeat(64),
      justification,
    },
    policy: {
      organizationId,
      workflowKey: WORKFLOW,
      policyId: 'POP_' + suffix,
      policyVersion: 3,
      hierarchyVersion: 2,
      steps: [step],
    },
    steps: [step],
    requester: { issuer: 'test', subject: 'selector', userId: 'USR-SELECTOR' },
  };
}

// A shared approval id across the page boundary forces the buyer tie-breaker.
const first = Array.from({ length: pageSize }, (_, index) => round(index + 1));
const last = round(pageSize, 'ORG-SECOND');
const cursor = { approvalId: last.approvalId, organizationId: buyer };
const target = first[0]!;
const reviewed = {
  approvalId: target.approvalId,
  currentStepOrder: target.currentStepOrder,
  terms: target.terms,
};
const key = 'review-key-001';
type Observation = Awaited<ReturnType<ReadApprovalDecisionObservations>>[number];
type Append = ApprovalObservationRepository['appendOnce'];
const detailPath = path + '/' + target.approvalId;

describe('isolated purchase order approver inbox', () => {
  let app: INestApplication;
  const profile = { provinceId: 'test', modules: ['procurement', 'rfq'] };
  const env = {
    RASTA_PROVINCE_PROFILE: profile,
    PROCUREMENT_RFQ_MEMBERSHIP_MAX_AGE_MS: 30000,
    PROCUREMENT_RFQ_MEMBERSHIP_MAX_FUTURE_MS: 5000,
    PROCUREMENT_COI_RULES: [],
  } as unknown as ProcurementEnv;
  const read = jest.fn(async (_userId: string) => ({
    asOf: now.toISOString(),
    memberships: [grant],
  }));
  const audit = jest.fn<
    Promise<void>,
    Parameters<ApproverInboxDependencies['auditInboxRefusal']>
  >();
  // Emulate the ordered, parameterized DB page and its scoped evidence reads.
  const query = jest.fn(
    async (
      _sql: TemplateStringsArray,
      organizationId: string,
      roles: string[],
      position: Prisma.Sql,
    ) => {
      if (organizationId !== authority || !roles.includes(role)) return [];
      if (position.values.length === 2)
        return [...first, last].filter(({ approvalId }) => approvalId === position.values[0]);
      const [afterId, afterBuyer, limit] = position.values as [string, string, number];
      return [...first, last]
        .filter(
          ({ approvalId, terms }) =>
            approvalId > afterId || (approvalId === afterId && terms.organizationId > afterBuyer),
        )
        .slice(0, limit);
    },
  );
  type BidQuery = { where: { organizationId: string; rfqId: string } };
  const receivedAt = new Date('2031-02-01T11:00:00Z');
  const bids = jest.fn(async ({ where }: BidQuery) => [
    {
      ...where,
      id: where.rfqId.replace('RFQ_', 'QOT_'),
      supplierOrganizationId: supplier,
      revision: 1,
      receivedAt,
      status: 'SUBMITTED',
      withdrawnAt: null,
    },
  ]);
  const tx = {
    $queryRaw: query,
    rfq: {
      findFirst: async ({ where }: { where: { id: string; organizationId: string } }) => ({
        ...where,
        status: 'EVALUATED',
        version: 4,
        totalQuantity: 3,
        issuedAt: new Date('2031-02-01T10:00:00Z'),
        quotationClosingAt: now,
        closedAt: now,
      }),
    },
    quotation: { findMany: bids },
    quotationReceipt: {
      findMany: async ({ where }: BidQuery) => {
        const { rfqId } = where;
        const quotationId = rfqId.replace('RFQ_', 'QOT_');
        const previousReceipt = QUOTATION_SEALING.genesisReceipt(rfqId);
        const facts = {
          revision: 1,
          receivedAt,
          ciphertextSha256: 'c'.repeat(64),
          contentCommitment: 'b'.repeat(64),
        };
        const receipt = QUOTATION_SEALING.nextReceipt(rfqId, previousReceipt, {
          ...facts,
          entryId: quotationId,
        });
        return [{ ...where, ...facts, seq: 1, quotationId, previousReceipt, receipt }];
      },
    },
  } as unknown as ExtendedPrismaClient;
  const dependencies: ApproverInboxDependencies = {
    env,
    access: new ProcurementAccess(env),
    keys: {} as RfqKeyProvider,
    memberships: { read },
    auditInboxRefusal: audit,
    clock: { now: async () => now },
    prisma: { transaction: async (run) => run(tx) },
  };
  let original: Observation | undefined;
  const inserted = jest.fn();
  const observations: ReadApprovalDecisionObservations = async (scope) =>
    original && isDeepStrictEqual(original.scope, scope) ? [original] : [];
  const appendOnce = jest.fn<ReturnType<Append>, Parameters<Append>>(
    async (_tx, scope, detail, trace) => {
      const { issuer, subject, userId } = scope.actor;
      if (!issuer || !subject) return [];
      // Emulate the unique insert, including a yield before contention.
      await new Promise<void>((resolve) => setImmediate(resolve));
      if (!original) {
        original = {
          scope: { ...scope, actor: { issuer, subject, userId }, roles: [role] },
          detail,
          request: {
            id: scope.id,
            organizationId: target.terms.organizationId,
            rfqId: target.terms.rfqId,
            terms: target.terms,
            step: { stepOrder: step.stepOrder, authorityOrganizationId: authority, role },
          },
        };
        inserted(trace);
      }
      return observations(scope);
    },
  );
  const repository: ApprovalObservationRepository = { appendOnce, read: observations };
  const resolve = createResolveApprovalDecisionTarget(repository.read);
  const scope = {
    id: target.approvalId,
    key,
    authorityOrganizationId: authority,
    roles: [role],
    actor: { issuer: 'test', subject: 'approver', userId: 'USR-APPROVER' },
  };
  const observe = (body: object = reviewed, token = role): request.Test =>
    request(app.getHttpServer())
      .post(detailPath + '/observation')
      .set('Authorization', 'Bearer ' + token)
      .set('Idempotency-Key', key)
      .send(body);
  const get = (token = role, route = path): request.Test =>
    request(app.getHttpServer())
      .get(route)
      .set('Authorization', 'Bearer ' + token);
  const detail = (token = role): request.Test => get(token, detailPath);

  beforeAll(async () => {
    const tokenVerifier = {
      async verifyUserToken(token: string) {
        const organizationId = token === 'foreign' ? 'ORG-OTHER' : authority;
        const localRole = ['foreign', 'unlinked', 'SYSTEM_ADMIN', 'peer'].includes(token)
          ? role
          : token;
        return {
          sub: token === 'peer' ? 'peer' : 'approver',
          issuer: 'test',
          rastaUserId:
            token === 'unlinked' ? undefined : token === 'peer' ? 'USR-PEER' : 'USR-APPROVER',
          organizationId,
          organizationIds: [organizationId],
          organizationRoles: [organizationId + ':' + localRole],
          roles: [token === 'SYSTEM_ADMIN' ? token : localRole],
          username: 'test',
          expiresAt: Date.now() + 60_000,
        };
      },
    };
    const internalTokens = {
      verify: async () => ({ callerService: 'test-service', organizationId: authority }),
    };
    const module = await Test.createTestingModule({
      controllers: [ApproverInboxReadController, ApprovalObservationController],
      providers: [
        { provide: APPROVAL_OBSERVATIONS, useValue: repository },
        { provide: APPROVER_INBOX_DEPENDENCIES, useValue: dependencies },
        { provide: ENV, useValue: env },
        {
          provide: AUTH_OPTIONS,
          useValue: { serviceName: 'procurement-service', tokenVerifier, internalTokens },
        },
        { provide: APP_GUARD, useClass: AuthGuard },
        { provide: APP_GUARD, useClass: RolesGuard },
        AllExceptionsFilter,
        {
          provide: EXCEPTION_FILTER_LOGGER,
          useValue: { debug: jest.fn(), warn: jest.fn(), error: jest.fn() },
        },
      ],
    }).compile();
    app = module.createNestApplication({ logger: false });
    app.enableVersioning({ type: VersioningType.URI });
    app.useGlobalFilters(module.get(AllExceptionsFilter));
    const context = new RequestContextMiddleware();
    app.use(context.use.bind(context));
    await app.init();
  });

  beforeEach(() => {
    profile.modules = ['procurement', 'rfq'];
    original = undefined;
    jest.clearAllMocks();
    audit.mockResolvedValue(undefined);
  });
  afterAll(async () => app.close());

  it('returns an empty private page without recording an observation', async () => {
    query.mockResolvedValueOnce([]);
    await get()
      .expect('Cache-Control', 'private, no-store')
      .expect(200, { items: [], nextCursor: null });
    expect(read).toHaveBeenCalledTimes(1);
    expect(appendOnce).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });

  it('binds concurrent reviews once and resolves the original after the inbox advances', async () => {
    await Promise.all(
      [observe(), observe()].map((call) =>
        call.expect('Cache-Control', 'private, no-store').expect(204, ''),
      ),
    );
    expect(read).toHaveBeenCalledTimes(2);
    expect(appendOnce).toHaveBeenCalledTimes(2);
    expect(inserted).toHaveBeenCalledTimes(1);
    expect(inserted).toHaveBeenCalledWith({
      requestId: expect.any(String),
      correlationId: expect.any(String),
    });
    expect(original?.detail).toEqual(reviewed);
    expect(original?.scope).toEqual(scope);
    query.mockResolvedValueOnce([]);
    await denied(observe(), 404);
    expect(appendOnce).toHaveBeenCalledTimes(2);
    const resolved = {
      id: scope.id,
      organizationId: buyer,
      rfqId: target.terms.rfqId,
      currentStepOrder: 1,
    };
    await expect(Promise.all([resolve(scope), resolve(scope)])).resolves.toEqual([
      resolved,
      resolved,
    ]);
    expect(audit).toHaveBeenCalledTimes(1);
  });

  it('requires an authenticated platform user, exact body, empty query and valid key', async () => {
    await denied(observe().unset('Authorization'), 401);
    await denied(observe(reviewed, 'unlinked'), 403);
    await denied(observe().unset('Idempotency-Key'), 400);
    await denied(observe().set('Idempotency-Key', 'short'), 400);
    await denied(observe().query({ organizationId: buyer }), 400);
    await denied(observe({ ...reviewed, actor: scope.actor }), 400);
    expect(read).not.toHaveBeenCalled();
    expect(appendOnce).not.toHaveBeenCalled();
  });

  it('rejects changed review fields and revoked standing before append', async () => {
    const { terms } = reviewed;
    for (const body of [
      { ...reviewed, approvalId: cursor.approvalId },
      { ...reviewed, currentStepOrder: 2 },
      { ...reviewed, terms: { ...terms, justification: null } },
      {
        ...reviewed,
        terms: { ...terms, amountMinor: (BigInt(terms.amountMinor) + 1n).toString() },
      },
    ])
      await denied(observe(body), 404);
    read.mockResolvedValueOnce({ asOf: now.toISOString(), memberships: [] });
    await denied(observe(), 404);
    expect(appendOnce).not.toHaveBeenCalled();
    expect(audit).toHaveBeenCalledTimes(5);
  });

  it('refuses a one-rial price change with a matching total and leaves the key unbound', async () => {
    const { terms } = reviewed;
    const price = BigInt(terms.unitPriceMinor) - 1n;
    const altered = {
      ...terms,
      unitPriceMinor: price.toString(),
      amountMinor: (price * BigInt(terms.quantity)).toString(),
    };
    const result = await observe({ ...reviewed, terms: altered }).expect(404);
    expect(result.body).toMatchObject({ code: 'NOT_FOUND' });
    expect(audit).toHaveBeenCalledTimes(1);
    expectNotDisclosed(
      [result.body, audit.mock.calls],
      [
        key,
        buyer,
        supplier,
        unitPriceMinor,
        terms.amountMinor,
        altered.unitPriceMinor,
        altered.amountMinor,
      ],
    );
    expect(appendOnce).not.toHaveBeenCalled();
    await expect(resolve(scope)).resolves.toBeNull();
    await observe().expect(204);
    expect(original?.detail).toStrictEqual(reviewed);
  });

  it('rejects a stale quotation revision even when the submitted review matches the page', async () => {
    const terms = { ...reviewed.terms, revision: reviewed.terms.revision + 1 };
    query.mockResolvedValueOnce([{ ...target, terms }]);
    await denied(observe({ ...reviewed, terms }), 404);
    expect(appendOnce).not.toHaveBeenCalled();
    expect(audit).toHaveBeenCalledTimes(1);
  });

  it('cannot rebind the key to different live terms, a peer or a different live authority', async () => {
    await observe().expect(204);
    const winner = original;
    const terms = { ...reviewed.terms, justification: 'تحویل در محل' };
    query.mockResolvedValueOnce([{ ...target, terms }]);
    await denied(observe({ ...reviewed, terms }), 404);
    await denied(observe(reviewed, 'peer'), 404);
    const foreign = 'ORG-OTHER';
    const steps = [{ ...step, authorityOrganizationId: foreign }];
    read.mockResolvedValueOnce({
      asOf: now.toISOString(),
      memberships: [{ organizationId: foreign, roles: [role] }],
    });
    query.mockResolvedValueOnce([{ ...target, steps, policy: { ...target.policy, steps } }]);
    await denied(observe(reviewed, 'foreign'), 404);
    expect(appendOnce).toHaveBeenCalledTimes(4);
    expect(original).toBe(winner);
    expect(inserted).toHaveBeenCalledTimes(1);
    expect(audit).toHaveBeenCalledTimes(3);
    await expect(resolve({ ...scope, authorityOrganizationId: foreign })).resolves.toBeNull();
    await expect(
      resolve({ ...scope, actor: { ...scope.actor, userId: 'USR-PEER', subject: 'peer' } }),
    ).resolves.toBeNull();
    await expect(resolve(scope)).resolves.toMatchObject({ id: scope.id, currentStepOrder: 1 });
  });

  it('rejects ambiguous or cross-scope winners and rechecks the deadline after contention', async () => {
    await observe().expect(204);
    const winner = original!;
    appendOnce.mockResolvedValueOnce([winner, winner]).mockResolvedValueOnce([
      {
        ...winner,
        scope: { ...winner.scope, actor: { ...winner.scope.actor, subject: 'different' } },
      },
    ]);
    await denied(observe(), 404);
    await denied(observe(), 404);
    const clock = jest.spyOn(dependencies.clock, 'now');
    try {
      appendOnce.mockImplementationOnce(async () => {
        clock.mockResolvedValueOnce(new Date(now.getTime() + 1));
        return [winner];
      });
      await denied(observe().set('Idempotency-Replay-Deadline', String(now.getTime())), 409);
    } finally {
      clock.mockRestore();
    }
    expect(inserted).toHaveBeenCalledTimes(1);
    expect(audit).toHaveBeenCalledTimes(3);
  });

  it('refuses expired attempts and suppresses storage and audit error details', async () => {
    await denied(observe().set('Idempotency-Replay-Deadline', String(now.getTime() - 1)), 409);
    expect(appendOnce).not.toHaveBeenCalled();
    appendOnce.mockRejectedValueOnce(new Error(justification + key));
    await denied(observe(), 500);
    audit.mockRejectedValueOnce(new Error(unitPriceMinor));
    appendOnce.mockResolvedValueOnce([]);
    await denied(observe(), 500);
    expect(audit).toHaveBeenCalledTimes(3);
    expectNotDisclosed(audit.mock.calls, [key, buyer, justification, unitPriceMinor]);
    expect(original).toBeUndefined();
  });

  const view = ({ approvalId, currentStepOrder, terms }: ReturnType<typeof round>) => ({
    approvalId,
    currentStepOrder,
    terms,
  });

  const conflicted = (row: ReturnType<typeof round>) => ({
    ...row,
    requester: { ...row.requester, subject: 'approver' },
  });

  it('keeps a trailing conflict out of the cursor and rechecks it on continuation', async () => {
    const visible = first.slice(0, -1);
    const hidden = conflicted(first[pageSize - 1]!);
    const after = { approvalId: visible.at(-1)!.approvalId, organizationId: buyer };
    query.mockResolvedValueOnce([...visible, hidden]).mockResolvedValueOnce([hidden, last]);
    await get().expect(200, { items: visible.map(view), nextCursor: after });
    await get()
      .query(after)
      .expect(200, { items: [view(last)], nextCursor: null });
    expect(query.mock.calls[1]![3].values).toEqual([after.approvalId, buyer, pageSize]);
    expect(read).toHaveBeenCalledTimes(2);
    expect(audit).toHaveBeenCalledTimes(2);
    expectNotDisclosed(audit.mock.calls, [buyer, hidden.approvalId, justification, unitPriceMinor]);
  });

  it('crosses a full conflict page privately and returns the eligible buyer with the same ID', async () => {
    query.mockResolvedValueOnce(first.map(conflicted));
    await get()
      .expect('Cache-Control', 'private, no-store')
      .expect(200, {
        items: [view(last)],
        nextCursor: null,
      });
    expect(
      query.mock.calls.map(([, org, roles, position]) => [org, roles, ...position.values]),
    ).toEqual([
      [authority, [role], '', '', pageSize],
      [authority, [role], cursor.approvalId, buyer, pageSize],
    ]);
    expect(read).toHaveBeenCalledTimes(1);
    expect(audit).toHaveBeenCalledTimes(1);
    expectNotDisclosed(audit.mock.calls, [buyer, cursor.approvalId, justification, unitPriceMinor]);
  });

  it('bounds consecutive conflict pages and denies without a private cursor', async () => {
    for (let page = 0; page < 3; page++)
      query.mockResolvedValueOnce(first.map((_, i) => conflicted(round(page * pageSize + i + 1))));
    await denied(get(), 403);
    expect(query).toHaveBeenCalledTimes(3);
    expect(audit).toHaveBeenCalledTimes(1);
  });

  it('stops a non-advancing conflict scan and withholds all terms', async () => {
    const hidden = first.map(conflicted);
    query.mockResolvedValueOnce(hidden).mockResolvedValueOnce(hidden);
    await denied(get(), 500);
    expect(query).toHaveBeenCalledTimes(2);
    expect(audit).toHaveBeenCalledTimes(1);
  });

  it('fails closed if a mixed read cannot record its refusal', async () => {
    query.mockResolvedValueOnce([conflicted(target), last]);
    audit.mockRejectedValueOnce(new Error(unitPriceMinor));
    await denied(get(), 500);
    expect(audit).toHaveBeenCalledTimes(1);
  });

  it('returns each authorized pair exactly once with exact monetary strings and no internal fields', async () => {
    const page = await get()
      .expect('Cache-Control', 'private, no-store')
      .expect(200, {
        items: first.map(view),
        nextCursor: cursor,
      });
    await get()
      .query(page.body.nextCursor)
      .expect('Cache-Control', 'private, no-store')
      .expect(200, {
        items: [view(last)],
        nextCursor: null,
      });
    expect(
      query.mock.calls.map(([, org, roles, position]) => [org, roles, ...position.values]),
    ).toEqual([
      [authority, [role], '', '', pageSize],
      [authority, [role], cursor.approvalId, buyer, pageSize],
    ]);
    expect(read).toHaveBeenCalledTimes(2);
    expect(audit).not.toHaveBeenCalled();
  });

  it('returns only the exact frozen terms of the requested approval under the live step', async () => {
    const { approvalId, currentStepOrder, terms } = target;
    await detail()
      .expect('Cache-Control', 'private, no-store')
      .expect(200, { approvalId, currentStepOrder, terms });
    expect(query).toHaveBeenCalledWith(
      expect.anything(),
      authority,
      [role],
      expect.objectContaining({ values: [approvalId, 2] }),
    );
    expect(read).toHaveBeenCalledTimes(1);
    expect(audit).not.toHaveBeenCalled();
  });

  it('gives the same absence response for missing, foreign, revoked, stale and conflicted detail', async () => {
    query.mockResolvedValueOnce([]);
    const missing = await detail().expect(404);
    const absent = async (call: request.Test): Promise<void> => {
      const response = await call.expect(404);
      expect(response.body).toEqual({
        ...missing.body,
        correlationId: expect.any(String),
        timestamp: expect.any(String),
      });
      expectNotDisclosed(
        [response.body, audit.mock.calls],
        [
          buyer,
          supplier,
          justification,
          unitPriceMinor,
          target.terms.amountMinor,
          'CONFLICT_OF_INTEREST',
        ],
      );
    };
    await absent(detail('foreign'));
    read.mockResolvedValueOnce({
      asOf: now.toISOString(),
      memberships: [{ organizationId: authority, roles: ['DRIVER'] }],
    });
    await absent(detail());
    query.mockResolvedValueOnce([{ ...target, terms: { ...target.terms, amountMinor: '1' } }]);
    await absent(detail());
    bids.mockResolvedValueOnce([]);
    await absent(detail());
    const steps = [{ ...step, stepOrder: 2 }];
    query.mockResolvedValueOnce([{ ...target, steps, policy: { ...target.policy, steps } }]);
    await absent(detail());
    read.mockResolvedValueOnce({
      asOf: now.toISOString(),
      memberships: [grant, { organizationId: supplier, roles: [] }],
    });
    await absent(detail());
    expect(audit.mock.calls.map(([event]) => event.code)).toEqual([
      'NOT_FOUND',
      'NOT_FOUND',
      'NOT_FOUND',
      'NOT_FOUND',
      'NOT_FOUND',
      'CONFLICT',
      'FORBIDDEN',
    ]);
    expectNotDisclosed(audit.mock.calls, [target.approvalId, target.terms.rfqId]);
  });

  it('never chooses between buyers or returns a different approval', async () => {
    await get(role, path + '/' + last.approvalId).expect(404);
    query.mockResolvedValueOnce([last]);
    await detail().expect(404);
    expect(audit).toHaveBeenCalledTimes(2);
  });

  it('rejects invalid IDs and buyer overrides before identity or storage', async () => {
    await get(role, path + '/invalid').expect(400);
    await detail().query({ organizationId: buyer }).expect(400);
    expect(audit).toHaveBeenCalledTimes(2);
    expect(read).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
  });

  it('keeps detail authenticated and decisions unavailable', async () => {
    await request(app.getHttpServer()).get(detailPath).expect(401);
    await detail('unlinked').expect(403);
    await request(app.getHttpServer())
      .post(detailPath + '/decision')
      .set('Authorization', 'Bearer ' + role)
      .expect(404);
    expect(read).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
  });

  it.each([
    { approvalId: cursor.approvalId },
    { organizationId: buyer },
    { ...cursor, approvalId: 'invalid' },
    { ...cursor, organizationId: '' },
    { ...cursor, organizationId: [buyer, authority] },
    { ...cursor, role },
    { ...cursor, authorityOrganizationId: buyer },
  ])('audits malformed cursor %j before identity or storage', async (input) => {
    const response = await get().query(input).expect(400);
    expect(audit).toHaveBeenCalledWith(
      expect.objectContaining({
        organizationId: authority,
        userId: 'USR-APPROVER',
        code: 'VALIDATION_FAILED',
      }),
    );
    expectNotDisclosed(
      [response.body, audit.mock.calls],
      [buyer, cursor.approvalId, unitPriceMinor],
    );
    expect(read).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
  });

  async function denied(call: request.Test, status: number): Promise<void> {
    const response = await call.expect(status);
    expectNotDisclosed(
      [response.body, audit.mock.calls],
      ['terms', cursor.approvalId, supplier, justification, unitPriceMinor, last.terms.amountMinor],
    );
  }

  it('rejects anonymous, service, unlinked, auditor and unsigned tenant requests before reading', async () => {
    await denied(request(app.getHttpServer()).get(path), 401);
    await denied(request(app.getHttpServer()).get(path).set('x-internal-token', 'service'), 403);
    await denied(get('unlinked'), 403);
    await denied(get('AUDITOR'), 403);
    await denied(get('foreign').set('x-organization-id', authority), 403);
    expect(read).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
  });

  it.each(['procurement', 'rfq'])('blocks access with only %s enabled', async (enabled) => {
    profile.modules = [enabled];
    await denied(get(), 403);
    expect(audit).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
  });

  it.each(['foreign', 'SUPPLIER', 'SYSTEM_ADMIN', 'DRIVER'])(
    'denies cursor replay by %s',
    async (token) => {
      await denied(get(token).query(cursor), 404);
      expect(audit).toHaveBeenCalledTimes(1);
      expect(query).not.toHaveBeenCalled();
    },
  );

  it('rechecks authority on continuation and withholds terms after role loss or identity failure', async () => {
    read.mockResolvedValueOnce({
      asOf: now.toISOString(),
      memberships: [{ organizationId: authority, roles: ['DRIVER'] }],
    });
    await denied(get().query(cursor), 404);
    read.mockRejectedValueOnce(new Error(justification));
    await denied(get().query(cursor), 503);
    expect(query).not.toHaveBeenCalled();
    expect(audit).toHaveBeenCalledTimes(2);
  });

  it('withholds the entire page on a bidder conflict even when refusal audit fails', async () => {
    const conflict = {
      asOf: now.toISOString(),
      memberships: [grant, { organizationId: supplier, roles: ['DRIVER'] }],
    };
    read.mockResolvedValueOnce(conflict).mockResolvedValueOnce(conflict);
    await denied(get(), 403);
    audit.mockRejectedValueOnce(new Error(unitPriceMinor));
    await denied(get(), 500);
    expect(audit).toHaveBeenCalledTimes(2);
  });
});
