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
import request from 'supertest';
import { ProcurementAccess } from '../access/access';
import { AppModule } from '../app.module';
import { EventPublisher } from '../events/publisher';
import type { PurchaseOrderPolicy } from '../generated/prisma';
import { PrismaService } from '../prisma/prisma.service';
import { ENV } from '../tokens';
import { PolicyHierarchy } from './policy-hierarchy.client';
import { PolicyReadController } from './policy-read.controller';
import { PolicyQueries } from './policy.queries';
import { PolicyRepository } from './policy.repository';
import { PurchaseOrderPolicies } from './policy.service';
import { PLATFORM, UNION, WORKFLOW, type PolicyView } from './policy.state-machine';

const root = '/v1/purchase-order-policies';
const queue = root + '/pending-platform-approval';
const selected = 'ORG-A';
const buyer = 'PROCUREMENT_USER';
const pending = 'PENDING_PLATFORM_APPROVAL';
const step = {
  authorityOrganizationId: selected,
  role: 'ORGANIZATION_ADMIN' as const,
  label: 'بررسی سفارش',
  minAmountMinor: '9007199254740993',
};
const now = new Date('2026-01-01T00:00:00Z');
const actor = { userId: 'USR-PRIVATE', issuer: 'realm', subject: 'private' };
function policy(
  n: number,
  organizationId: string,
  authorOrganizationId: string,
  status = 'DRAFT',
): PurchaseOrderPolicy {
  return {
    id: 'POP_' + String(n).padStart(26, '0'),
    organizationId,
    authorOrganizationId,
    workflowKey: WORKFLOW,
    status,
    createdAt: now,
    version: 1,
    policyVersion: 3,
    hierarchyVersion: 7n,
    authorRole: UNION,
    author: actor,
    steps: [step],
    active: null,
    submittedBy: status === pending ? actor : null,
    submittedAt: status === pending ? now : null,
    decidedBy: null,
    decidedAt: null,
    rejectionReason: null,
  };
}

function view(row: PurchaseOrderPolicy): PolicyView {
  return {
    id: row.id,
    organizationId: row.organizationId,
    authorOrganizationId: row.authorOrganizationId,
    workflowKey: WORKFLOW,
    status: row.status as PolicyView['status'],
    version: 1,
    createdAt: now.toISOString(),
    submittedAt: row.submittedAt?.toISOString() ?? null,
    decidedAt: null,
    rejectionReason: null,
    steps: [{ ...step, stepOrder: 1 }],
  };
}

const foreign = policy(8, 'ORG-X', 'ORG-Y', pending);
const governed = policy(7, selected, 'ORG-B');
const first = policy(6, 'ORG-C', selected, pending);
const second = policy(6, 'ORG-B', selected, pending);
const draft = policy(5, 'ORG-B', selected);
// Fixtures in descending (id, organizationId) order. Apply the actual predicate before take.
const rows = [
  { ...policy(9, selected, selected, pending), workflowKey: 'other' },
  foreign,
  policy(7, 'ORG-Z', 'ORG-Y'),
  policy(7, 'ORG-X', 'ORG-Y'),
  governed,
  first,
  second,
  draft,
  policy(4, 'ORG-X', 'ORG-Y'),
];
type Filter = {
  OR?: Filter[];
  AND?: Filter;
} & Partial<
  Record<
    'workflowKey' | 'id' | 'organizationId' | 'authorOrganizationId' | 'status',
    string | { lt: string }
  >
>;
function matches(row: PurchaseOrderPolicy, where: Filter): boolean {
  if (where.OR && !where.OR.some((part) => matches(row, part))) return false;
  if (where.AND && !matches(row, where.AND)) return false;
  return (['workflowKey', 'id', 'organizationId', 'authorOrganizationId', 'status'] as const).every(
    (key) => {
      const value = where[key];
      return typeof value === 'string' ? row[key] === value : !value || row[key] < value.lt;
    },
  );
}

describe('migration-gated policy reads', () => {
  const profile = { provinceId: 'test', modules: ['procurement', 'rfq'] };
  const findMany = jest.fn(({ where, take }: { where: Filter; take: number }) =>
    rows.filter((row) => matches(row, where)).slice(0, take),
  );
  let app: INestApplication;
  const get = (path: string, role: string): request.Test =>
    request(app.getHttpServer())
      .get(path)
      .set('Authorization', 'Bearer ' + role);

  beforeAll(async () => {
    const tokenVerifier = {
      verifyUserToken: async (role: string) => ({
        sub: 'person',
        rastaUserId: 'USR_TEST',
        organizationId: selected,
        organizationIds: [selected],
        // SYSTEM_ADMIN is a realm role. Its tenant membership still needs a local grant.
        organizationRoles: [selected + ':' + (role === PLATFORM ? 'DRIVER' : role)],
        roles: [role],
        username: 'test',
        expiresAt: Date.now() + 60_000,
      }),
    };
    const module = await Test.createTestingModule({
      controllers: [PolicyReadController],
      providers: [
        PolicyQueries,
        PolicyRepository,
        PurchaseOrderPolicies,
        ProcurementAccess,
        AllExceptionsFilter,
        { provide: PolicyHierarchy, useValue: {} },
        { provide: EventPublisher, useValue: {} },
        { provide: PrismaService, useValue: { client: { purchaseOrderPolicy: { findMany } } } },
        {
          provide: ENV,
          useValue: {
            RASTA_PROVINCE_PROFILE: profile,
            PROCUREMENT_DEMAND_ROLES: [buyer],
            PROCUREMENT_RFQ_ISSUER_ROLES: ['ORGANIZATION_ADMIN'],
            PROCUREMENT_SUPPLIER_ROLES: ['SUPPLIER'],
          },
        },
        { provide: AUTH_OPTIONS, useValue: { serviceName: 'procurement-service', tokenVerifier } },
        { provide: APP_GUARD, useClass: AuthGuard },
        { provide: APP_GUARD, useClass: RolesGuard },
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
    findMany.mockClear();
    profile.modules = ['procurement', 'rfq'];
  });
  afterAll(async () => app.close());

  it('keeps the production controller unregistered pending migration', () => {
    expect(Reflect.getMetadata('controllers', AppModule)).not.toContain(PolicyReadController);
  });

  it('scopes author and status before lookahead and seeks across equal policy IDs', async () => {
    const cursor = first.id + '.' + first.organizationId;
    await get(root, UNION)
      .query({ limit: 1, status: pending })
      .expect(200, {
        items: [view(first)],
        nextCursor: cursor,
      });
    expect(findMany).toHaveBeenCalledWith({
      where: { workflowKey: WORKFLOW, OR: [{ authorOrganizationId: selected }], status: pending },
      orderBy: [{ id: 'desc' }, { organizationId: 'desc' }],
      take: 2,
    });
    await get(root, UNION)
      .query({ limit: 1, status: pending, cursor })
      .expect(200, {
        items: [view(second)],
        nextCursor: null,
      });
  });
  it.each([buyer, 'ORGANIZATION_ADMIN'])(
    'limits %s to the governed buyer even with a foreign cursor',
    async (role) => {
      await get(root, role)
        .query({ limit: 1, cursor: foreign.id + '.' + foreign.organizationId })
        .expect(200, { items: [view(governed)], nextCursor: null });
      await get(root + '/' + governed.id, role).expect(200, view(governed));
      expect(findMany).toHaveBeenLastCalledWith({
        where: { workflowKey: WORKFLOW, id: governed.id, OR: [{ organizationId: selected }] },
        take: 2,
      });
      await get(root + '/' + draft.id, role).expect(404);
    },
  );
  it('returns only the author view and hides foreign or ambiguous IDs', async () => {
    await get(root + '/' + draft.id, UNION)
      .expect('Cache-Control', 'private, no-store')
      .expect(200, view(draft));
    await get(root + '/' + governed.id, UNION).expect(404);
    await get(root + '/' + foreign.id, UNION).expect(404);
    await get(root + '/' + first.id, PLATFORM).expect(404);
  });
  it('keeps even platform lists local, with cross-tenant pending review and detail', async () => {
    await get(root, PLATFORM).expect(200, {
      items: [governed, first, second, draft].map(view),
      nextCursor: null,
    });
    const cursor = first.id + '.' + first.organizationId;
    await get(queue, PLATFORM)
      .query({ limit: 2 })
      .expect(200, { items: [foreign, first].map(view), nextCursor: cursor });
    await get(queue, PLATFORM)
      .query({ cursor })
      .expect(200, { items: [view(second)], nextCursor: null });
    await get(root + '/' + foreign.id, PLATFORM).expect(200, view(foreign));
  });
  it.each([buyer, UNION, 'SUPPLIER', 'AUDITOR'])(
    'rejects %s before pending access',
    async (role) => {
      await get(queue, role).expect(403);
      expect(findMany).not.toHaveBeenCalled();
    },
  );
  it('hides detail from suppliers and denies their list', async () => {
    await get(root, 'SUPPLIER').expect(403);
    await get(root + '/' + governed.id, 'SUPPLIER').expect(404);
    expect(findMany).not.toHaveBeenCalled();
  });
  it.each([root, queue, root + '/' + draft.id])(
    'requires authentication and enabled RFQ on %s',
    async (path) => {
      await request(app.getHttpServer()).get(path).expect(401);
      profile.modules = ['procurement'];
      await get(path, PLATFORM).expect(403);
      expect(findMany).not.toHaveBeenCalled();
    },
  );
  it.each([
    root + '?limit=101',
    root + '?cursor=bad',
    root + '?cursor=' + first.id + '.bad',
    root + '?limit=0',
    root + '?status=bad',
    root + '?organizationId=ORG-X',
    queue + '?status=DRAFT',
    root + '/bad',
  ])('rejects malformed or overriding input on %s', async (path) => {
    await get(path, PLATFORM).expect(400);
    expect(findMany).not.toHaveBeenCalled();
  });
});
