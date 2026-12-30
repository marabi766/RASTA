import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { OpenAPIObject } from '@nestjs/swagger';
import { Test, type TestingModule } from '@nestjs/testing';
import { runWithContext } from '@rasta/nest-common';
import { responseSchemaOf, validateBody } from '../../test/openapi-body';
import { ProcurementAccess } from '../access/access';
import { PolicyHierarchy } from '../policy/policy-hierarchy.client';
import { PolicyWriteController } from '../policy/policy-write.controller';
import { PolicyCommands } from '../policy/policy.commands';
import { PolicyQueries } from '../policy/policy.queries';
import { PolicyRepository } from '../policy/policy.repository';
import { PurchaseOrderPolicies } from '../policy/policy.service';
import { PLATFORM, UNION, WORKFLOW, type PolicyRecord } from '../policy/policy.state-machine';
import { PrismaService } from '../prisma/prisma.service';
import { DatabaseClock } from '../shared/clock';
import { IdempotencyStore, type ClaimFence } from '../shared/idempotency';
import { ENV } from '../tokens';

const docs = join(__dirname, '../../../../docs/api');
function document(name: string): OpenAPIObject {
  return JSON.parse(readFileSync(join(docs, name), 'utf8')) as OpenAPIObject;
}
const planned = document('procurement-service.planned.openapi.json');
const published = document('procurement-service.openapi.json');
const id = 'POP_00000000000000000000000001';
const now = new Date('2026-01-03T00:00:00Z');
const pending: PolicyRecord = {
  view: {
    id,
    organizationId: 'ORG-BUYER',
    authorOrganizationId: 'ORG-UNION',
    workflowKey: WORKFLOW,
    status: 'PENDING_PLATFORM_APPROVAL',
    version: 2,
    createdAt: '2026-01-01T00:00:00Z',
    submittedAt: '2026-01-02T00:00:00Z',
    decidedAt: null,
    rejectionReason: null,
    steps: [
      {
        stepOrder: 1,
        authorityOrganizationId: 'ORG-BUYER',
        role: 'ORGANIZATION_ADMIN',
        label: 'بررسی سفارش',
        minAmountMinor: '9007199254740993',
      },
    ],
  },
  policyVersion: 8,
  hierarchyVersion: 1,
  authorRole: UNION,
  author: { userId: 'USR-AUTHOR', issuer: 'test', subject: 'author' },
  submittedBy: { userId: 'USR-SUBMITTER', issuer: 'test', subject: 'submitter' },
  decidedBy: null,
};

// Run the real decision and receipt projection without registering any HTTP routes.
describe('planned policy decision responses', () => {
  let module: TestingModule;
  let stored: PolicyRecord;
  beforeEach(() => {
    stored = pending;
  });
  beforeAll(async () => {
    module = await Test.createTestingModule({
      providers: [
        PolicyWriteController,
        PolicyCommands,
        PolicyQueries,
        PurchaseOrderPolicies,
        ProcurementAccess,
        {
          provide: ENV,
          useValue: {
            RASTA_PROVINCE_PROFILE: { provinceId: 'test', modules: ['procurement', 'rfq'] },
          },
        },
        { provide: PolicyHierarchy, useValue: { withinVersion: () => pending.hierarchyVersion } },
        { provide: DatabaseClock, useValue: { now: () => now } },
        {
          provide: PrismaService,
          useValue: { transaction: (run: (tx: object) => Promise<unknown>) => run({}) },
        },
        {
          provide: PolicyRepository,
          useValue: {
            detail: () => stored,
            get: () => stored,
            active: () => null,
            lock: jest.fn(),
            update(_tx: unknown, _before: PolicyRecord, after: PolicyRecord): void {
              stored = after;
            },
          },
        },
        {
          provide: IdempotencyStore,
          useValue: {
            async execute(
              _endpoint: string,
              _request: unknown,
              _input: unknown,
              status: number,
              work: (fence: ClaimFence<unknown>) => Promise<unknown>,
            ) {
              expect(status).toBe(200);
              return {
                result: await work({
                  hold: async () => undefined,
                  complete: async (_tx, result) => result,
                }),
              };
            },
          },
        },
      ],
    }).compile();
  });
  afterAll(async () => module.close());

  it('limits the shared receipt to a policy ID and a positive row version', () => {
    const schema = planned.components!.schemas!.PolicyCommandReceipt!;
    if ('$ref' in schema) throw new Error('Expected the receipt schema definition');
    expect(schema.additionalProperties).toBe(false);
    expect(Object.keys(schema.properties!).sort()).toEqual(['id', 'version']);
    expect(schema.required?.slice().sort()).toEqual(['id', 'version']);
  });

  const actions = ['approve', 'reject', 'retire'] as const;
  it.each(actions)('%s returns only the command receipt', async (action) => {
    const path = '/v1/purchase-order-policies/{id}/' + action;
    expect(published.paths[path]).toBeUndefined();
    const operation = planned.paths[path]!.post!;
    const { 200: success, ...errors } = operation.responses;
    expect(success).toBeDefined();
    expect(errors).toEqual({
      403: { $ref: '#/components/responses/Forbidden' },
      404: { $ref: '#/components/responses/NotFound' },
      409: { $ref: '#/components/responses/Conflict' },
      422: { $ref: '#/components/responses/BusinessRule' },
      ...(action === 'approve' && { 503: { $ref: '#/components/responses/Unavailable' } }),
    });

    const controller = module.get(PolicyWriteController);
    const headers = { 'idempotency-key': 'sample-decision-' + action };
    const input = { expectedVersion: pending.view.version };
    const reason = 'دلیل محرمانه رد سیاست';
    const receipt = await runWithContext(
      {
        authType: 'USER',
        platformUserId: true,
        userId: 'USR-REVIEWER',
        issuer: 'test',
        subject: 'reviewer',
        roles: [PLATFORM],
        organizationId: 'ORG-PLATFORM',
        organizationIds: ['ORG-PLATFORM'],
        requestId: 'sample-request',
        correlationId: 'sample-correlation',
        startedAt: now.getTime(),
      },
      async () => {
        if (action === 'reject') return controller.reject(id, { ...input, reason }, headers, {});
        const approved = await controller.approve(
          id,
          input,
          { 'idempotency-key': 'sample-decision-approve' },
          {},
        );
        if (action === 'approve') return approved;
        return controller.retire(id, { expectedVersion: approved.version }, headers, {});
      },
    );
    expect(receipt).toStrictEqual({ id, version: action === 'retire' ? 4 : 3 });

    const schema = responseSchemaOf(planned, 'post', path, 200);
    expect(schema).toEqual({ $ref: '#/components/schemas/PolicyCommandReceipt' });
    expect(validateBody(planned, schema, receipt)).toEqual([]);
    for (const invalid of [
      { id },
      { version: receipt.version },
      { ...receipt, version: 0 },
      { ...receipt, version: 1.5 },
      { ...receipt, id: 'invalid' },
      { ...receipt, rejectionReason: reason },
      { ...receipt, steps: pending.view.steps },
    ]) {
      expect(validateBody(planned, schema, invalid)).not.toEqual([]);
    }
  });
});
