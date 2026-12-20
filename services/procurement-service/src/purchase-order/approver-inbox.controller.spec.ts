import 'reflect-metadata';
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
import { AppModule } from '../app.module';
import type { ProcurementEnv } from '../config/env';
import type { Prisma } from '../generated/prisma';
import { WORKFLOW } from '../policy/policy.state-machine';
import type { ExtendedPrismaClient } from '../prisma/prisma.service';
import type { RfqKeyProvider } from '../rfq/key-provider';
import { ENV } from '../tokens';
import type { ApproverInboxDependencies } from './approver-inbox';
import { APPROVER_INBOX_DEPENDENCIES, ApproverInboxController } from './approver-inbox.controller';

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

function round(index: number, organizationId = buyer) {
  const suffix = String(index).padStart(26, '0');
  return {
    approvalId: 'POA_' + suffix,
    currentStepOrder: 1,
    terms: {
      organizationId,
      rfqId: 'RFQ_' + suffix,
      rfqVersion: 6,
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
    policy: { organizationId, workflowKey: WORKFLOW, steps: [step] },
    steps: [step],
    requester: { issuer: 'test', subject: 'selector', userId: 'USR-SELECTOR' },
    bidderOrganizationIds: [supplier],
  };
}

// A shared approval id across the page boundary forces the buyer tie-breaker.
const first = Array.from({ length: pageSize }, (_, index) => round(index + 1));
const last = round(pageSize, 'ORG-SECOND');
const cursor = { approvalId: last.approvalId, organizationId: buyer };
const target = first[0]!;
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
  // Exercise the real domain checks. Only emulate the ordered, parameterized DB page.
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
  const tx = { $queryRaw: query } as unknown as ExtendedPrismaClient;
  const dependencies: ApproverInboxDependencies = {
    env,
    access: new ProcurementAccess(env),
    keys: {} as RfqKeyProvider,
    memberships: { read },
    auditInboxRefusal: audit,
    clock: { now: async () => now },
    prisma: { transaction: async (run) => run(tx) },
  };
  const get = (token = role, route = path): request.Test =>
    request(app.getHttpServer())
      .get(route)
      .set('Authorization', 'Bearer ' + token);
  const detail = (token = role): request.Test => get(token, detailPath);

  beforeAll(async () => {
    const tokenVerifier = {
      async verifyUserToken(token: string) {
        const organizationId = token === 'foreign' ? 'ORG-OTHER' : authority;
        const localRole = ['foreign', 'unlinked', 'SYSTEM_ADMIN'].includes(token) ? role : token;
        return {
          sub: 'approver',
          issuer: 'test',
          rastaUserId: token === 'unlinked' ? undefined : 'USR-APPROVER',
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
      controllers: [ApproverInboxController],
      providers: [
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
    jest.clearAllMocks();
    audit.mockResolvedValue(undefined);
  });
  afterAll(async () => app.close());

  it('stays out of the production module', () => {
    expect(Reflect.getMetadata('controllers', AppModule)).not.toContain(ApproverInboxController);
  });

  it('returns each authorized pair exactly once with exact monetary strings and no internal fields', async () => {
    const view = ({ approvalId, currentStepOrder, terms }: ReturnType<typeof round>) => ({
      approvalId,
      currentStepOrder,
      terms,
    });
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
    query.mockResolvedValueOnce([{ ...target, bidderOrganizationIds: [] }]);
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
