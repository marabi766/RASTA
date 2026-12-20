import { randomUUID } from 'node:crypto';
import { quotationSubmittedPayloadSchema } from '@rasta/contracts';
import { runWithContext } from '@rasta/nest-common';
import request from 'supertest';
import { ulid } from 'ulid';
import type { ProcurementEnv } from '../src/config/env';
import { WORKFLOW } from '../src/policy/policy.state-machine';
import {
  createRecordApprovalDecision,
  type AppendApprovalEvidence,
} from '../src/purchase-order/approval-decision-store';
import { recordApprovalRequest } from '../src/purchase-order/approval-request';
import { createEnqueueRequestAudit } from '../src/purchase-order/approval-request-audit';
import { rfqViewSchema } from '../src/rfq/dto';
import { ENV } from '../src/tokens';
import { actor as token, key } from './api-helpers';
import { newOrganizationId } from './helpers';
import { barrier, startRfqApi, waitForLockWaiter, type RfqHarness } from './rfq-helpers';

const role = 'UNION_ADMIN';
const storageFailure = {
  status: 500,
  message: 'Could not record purchase order approval decision',
};
type RecordDecision = ReturnType<typeof createRecordApprovalDecision>;
type Scope = Parameters<RecordDecision>[1];
type Transition = Parameters<RecordDecision>[2];

function caller(organizationId: string, subject: string) {
  const actor = { userId: 'USR_' + subject, issuer: 'issuer', subject };
  const context = {
    ...actor,
    authType: 'USER' as const,
    organizationId,
    organizationIds: [organizationId],
    roles: [role],
    requestId: randomUUID(),
    correlationId: randomUUID(),
    startedAt: 0,
    platformUserId: true,
  };
  return { actor, context };
}

function decision(scope: Scope, status: Transition['status']): Transition {
  const step = {
    stepOrder: scope.currentStepOrder,
    actor: scope.actor,
    decidedAt: '2026-12-01T10:00:00.000Z',
    reason: 'نظر محرمانه',
  };
  if (status === 'PENDING')
    return { status, currentStepOrder: 3, step: { ...step, decision: 'APPROVED' } };
  if (status === 'APPROVED')
    return { status, currentStepOrder: null, step: { ...step, decision: status } };
  return { status, currentStepOrder: null, step: { ...step, decision: status } };
}

describe('approval decision adapter contract', () => {
  function fixture(order = 1) {
    const authorityOrganizationId = newOrganizationId();
    const { actor, context } = caller(authorityOrganizationId, 'reviewer' + order);
    const scope = {
      id: 'POA_' + ulid(),
      organizationId: newOrganizationId(),
      rfqId: 'RFQ_' + ulid(),
      authorityOrganizationId,
      currentStepOrder: order,
      roles: [role],
      actor,
    };
    const lock = jest.fn().mockResolvedValue([{ role, nextOrder: order === 1 ? 3 : null }]);
    const update = jest.fn().mockResolvedValue(1);
    const append = jest
      .fn<Promise<number>, Parameters<AppendApprovalEvidence>>()
      .mockResolvedValue(1);
    const tx = { $queryRaw: lock, $executeRaw: update } as unknown as Parameters<RecordDecision>[0];
    const record = createRecordApprovalDecision(append);
    const write = (transition: Transition, target: Scope = scope): Promise<number> =>
      runWithContext(context, () => record(tx, target, transition));
    return { tx, context, scope, lock, append, update, write };
  }

  it.each([
    [1, 'PENDING', 3],
    [3, 'APPROVED', null],
    [1, 'REJECTED', null],
  ] as const)('binds evidence and cursor for step %i going to %s', async (order, status, next) => {
    const { tx, context, scope, append, update, write } = fixture(order);
    const transition = decision(scope, status);
    await expect(write(transition)).resolves.toBe(1);
    expect(append).toHaveBeenCalledTimes(1);
    expect(append).toHaveBeenCalledWith(tx, {
      ...transition.step,
      approvalId: scope.id,
      organizationId: scope.organizationId,
      rfqId: scope.rfqId,
      authorityOrganizationId: context.organizationId,
      role,
      requestId: context.requestId,
      correlationId: context.correlationId,
    });
    expect(update).toHaveBeenCalledWith(
      expect.anything(),
      status,
      next,
      scope.organizationId,
      scope.rfqId,
      scope.id,
      order,
      JSON.stringify([{ stepOrder: order, authorityOrganizationId: context.organizationId, role }]),
    );
  });

  it('refuses substituted identities, unsigned roles and mismatched ordinals before locking', async () => {
    const { scope, lock, append, update, write } = fixture();
    const grant = decision(scope, 'PENDING');
    const other = caller(newOrganizationId(), 'other').actor;
    for (const patch of [
      { authorityOrganizationId: newOrganizationId() },
      { roles: ['ORGANIZATION_ADMIN'] },
      { actor: other },
      { currentStepOrder: 3 },
    ])
      await expect(write(grant, { ...scope, ...patch })).resolves.toBe(0);
    await expect(write(decision({ ...scope, actor: other }, 'PENDING'))).resolves.toBe(0);
    expect(lock).not.toHaveBeenCalled();
    expect(append).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  it('refuses missing, ambiguous, unauthorized, skipped and prematurely closed steps', async () => {
    const { scope, lock, append, update, write } = fixture();
    const grant = decision(scope, 'PENDING');
    lock
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce(Array(2).fill({ role, nextOrder: 3 }))
      .mockResolvedValueOnce([{ role: 'ORGANIZATION_ADMIN', nextOrder: 3 }])
      .mockResolvedValueOnce([{ role, nextOrder: 2 }]);
    for (const input of [grant, grant, grant, grant, decision(scope, 'APPROVED')])
      await expect(write(input)).resolves.toBe(0);
    expect(append).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  it('aborts on evidence or cursor failure and redacts database errors', async () => {
    const { scope, lock, append, update, write } = fixture();
    const reject = decision(scope, 'REJECTED');
    const error = new Error(reject.step.reason!);
    lock.mockRejectedValueOnce(error);
    await expect(write(reject)).rejects.toMatchObject(storageFailure);
    expect(append).not.toHaveBeenCalled();
    append.mockRejectedValueOnce(error).mockResolvedValueOnce(0);
    await expect(write(reject)).rejects.toMatchObject(storageFailure);
    await expect(write(reject)).rejects.toMatchObject(storageFailure);
    expect(update).not.toHaveBeenCalled();
    update.mockRejectedValueOnce(error).mockResolvedValueOnce(0);
    await expect(write(reject)).rejects.toMatchObject(storageFailure);
    await expect(write(reject)).rejects.toMatchObject(storageFailure);
  });
});

// Fresh buyers on disposable migrated PostgreSQL. Retain the immutable requests.
// Exercise real authority predicates and locks without replacing the schema's
// history guard or claiming that it can already commit a decision.
describe('PostgreSQL approval decision scope', () => {
  let h: RfqHarness;
  beforeAll(async () => {
    h = await startRfqApi();
  });
  afterAll(async () => {
    await h?.close();
  });

  async function pending() {
    const { organizationId, aggregation } = await h.readyAggregation(newOrganizationId());
    const body = h.issueBody(aggregation);
    const { id: rfqId, totalQuantity } = rfqViewSchema.parse(
      (await h.admin(organizationId).issueRfq(aggregation.id, body).expect(201)).body,
    );
    const supplierOrganizationId = body.invitedSupplierOrganizationIds[0]!;
    const unitPriceMinor = '9007199254740993';
    await request(h.api.app.getHttpServer())
      .put('/v1/rfqs/' + rfqId + '/quotations/mine')
      .set('authorization', 'Bearer ' + token(supplierOrganizationId, ['SUPPLIER']))
      .set('idempotency-key', key())
      .send({
        content: {
          unitPriceMinor,
          answers: [
            { criterionCode: 'PRICE', answer: 'تحویل در محل' },
            { criterionCode: 'ISO', answer: 'بله' },
          ],
        },
      })
      .expect(200);
    const { quotationId, revision } = quotationSubmittedPayloadSchema.parse(
      (await h.events(organizationId, 'QUOTATION_SUBMITTED')).find((row) => row.rfqId === rfqId),
    );
    const authorityOrganizationId = newOrganizationId();
    const step = { authorityOrganizationId, role, label: 'بررسی سفارش' } as const;
    const steps = [
      { ...step, stepOrder: 1 },
      { ...step, stepOrder: 3 },
    ];
    const requester = {
      ...caller(organizationId, 'selector').context,
      roles: ['ORGANIZATION_ADMIN'],
    };
    const { prisma } = h.api;
    const { approvalId } = await runWithContext(requester, () =>
      prisma.transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM rfq WHERE organization_id=${organizationId} AND id=${rfqId} FOR UPDATE`;
        return recordApprovalRequest(
          tx,
          {
            terms: {
              organizationId,
              rfqId,
              rfqVersion: 6,
              matrixDigest: 'a'.repeat(64),
              quotationId,
              revision,
              supplierOrganizationId,
              quantity: totalQuantity,
              rank: 1,
              tied: false,
              justification: null,
              unitPriceMinor,
              amountMinor: (BigInt(unitPriceMinor) * BigInt(totalQuantity)).toString(),
            },
            policy: {
              organizationId,
              workflowKey: WORKFLOW,
              policyId: 'POP_' + ulid(),
              policyVersion: 2,
              hierarchyVersion: 1,
              steps: [steps[0]!, { ...step, stepOrder: 2, maxAmountMinor: '100' }, steps[1]!],
            },
            steps,
          },
          {
            clock: h.clock,
            enqueueAudit: createEnqueueRequestAudit(h.api.app.get<ProcurementEnv>(ENV)),
          },
        );
      }),
    );
    const target = {
      organizationId,
      rfqId,
      id: approvalId,
      currentStepOrder: 1,
      authorityOrganizationId,
    };
    function attempt(
      append: AppendApprovalEvidence,
      status: Transition['status'],
      patch: Partial<typeof target> = {},
      roles = [role] as string[],
    ): Promise<number> {
      const observed = { ...target, ...patch };
      const { actor, context } = caller(observed.authorityOrganizationId, ulid());
      const scope = { ...observed, roles, actor };
      return runWithContext({ ...context, roles }, () =>
        prisma.transaction(
          (tx) => createRecordApprovalDecision(append)(tx, scope, decision(scope, status)),
          { timeoutMs: 30_000 },
        ),
      );
    }
    const read = () =>
      runWithContext(
        requester,
        () =>
          prisma.client.$queryRaw`
        SELECT status, current_step_order FROM purchase_order_approval_request
        WHERE organization_id=${organizationId} AND rfq_id=${rfqId} AND id=${approvalId}`,
      );
    return { attempt, read };
  }

  it('conceals foreign or stale targets, including a different signed authority or role', async () => {
    const { attempt } = await pending();
    const append = jest.fn<Promise<number>, Parameters<AppendApprovalEvidence>>();
    for (const patch of [
      { organizationId: newOrganizationId() },
      { rfqId: 'RFQ_' + ulid() },
      { id: 'POA_' + ulid() },
      { authorityOrganizationId: newOrganizationId() },
      { currentStepOrder: 3 },
    ])
      await expect(attempt(append, 'REJECTED', patch)).resolves.toBe(0);
    await expect(attempt(append, 'REJECTED', {}, ['ORGANIZATION_ADMIN'])).resolves.toBe(0);
    await expect(attempt(append, 'APPROVED')).resolves.toBe(0);
    expect(append).not.toHaveBeenCalled();
  });

  it('serializes competing grant and rejection and releases the lock on failed append', async () => {
    const { attempt, read } = await pending();
    const held = barrier();
    const append = jest
      .fn<Promise<number>, Parameters<AppendApprovalEvidence>>()
      .mockImplementationOnce(async () => {
        held.arrive();
        await held.wait;
        throw new Error('evidence unavailable');
      })
      .mockResolvedValueOnce(0);
    const first = attempt(append, 'PENDING').catch((error: unknown) => error);
    await Promise.race([held.reached, first]);
    expect(append).toHaveBeenCalledTimes(1);
    const second = attempt(append, 'REJECTED').catch((error: unknown) => error);
    try {
      await waitForLockWaiter(
        h.api,
        /FROM purchase_order_approval_request AS r .*FOR UPDATE OF r/i,
      );
      expect(append).toHaveBeenCalledTimes(1);
    } finally {
      held.release();
      await Promise.all([first, second]);
    }
    expect(await first).toMatchObject(storageFailure);
    expect(await second).toMatchObject(storageFailure);
    expect(append.mock.calls.map(([, evidence]) => evidence.decision)).toEqual([
      'APPROVED',
      'REJECTED',
    ]);
    await expect(read()).resolves.toEqual([{ status: 'PENDING', current_step_order: 1 }]);
  });
});
