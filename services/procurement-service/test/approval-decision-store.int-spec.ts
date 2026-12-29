import { randomUUID } from 'node:crypto';
import { PROCUREMENT_APPROVAL_EVENTS, quotationSubmittedPayloadSchema } from '@rasta/contracts';
import { runWithContext } from '@rasta/nest-common';
import request from 'supertest';
import { ulid } from 'ulid';
import type { ProcurementEnv } from '../src/config/env';
import { WORKFLOW } from '../src/policy/policy.state-machine';
import { createEnqueueDecisionAudit } from '../src/purchase-order/approval-decision-audit';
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

function decision(
  scope: Scope,
  status: Transition['status'],
  decidedAt = '2026-12-01T10:00:00.000Z',
  reason: string | null = 'نظر محرمانه',
): Transition {
  const step = {
    stepOrder: scope.currentStepOrder,
    actor: scope.actor,
    decidedAt,
    reason,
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
    const update = jest
      .fn<Promise<number>, [TemplateStringsArray, ...unknown[]]>()
      .mockResolvedValue(1);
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
      context.organizationId,
      role,
      JSON.stringify(scope.actor),
      transition.step.decision,
      transition.step.reason,
      transition.step.decidedAt,
      context.requestId,
      context.correlationId,
    );
  });

  it.each([null, 'نظر محرمانه'])(
    'binds private evidence before advancing (#%#)',
    async (reason) => {
      const { tx, context, scope, update } = fixture();
      const grant = decision(scope, 'PENDING', undefined, reason);
      const write = () =>
        runWithContext(context, () => createRecordApprovalDecision()(tx, scope, grant));
      await expect(write()).resolves.toBe(1);
      const values = [
        scope.organizationId,
        scope.rfqId,
        scope.id,
        scope.currentStepOrder,
        context.organizationId,
        role,
        JSON.stringify(scope.actor),
        'APPROVED',
        reason,
        grant.step.decidedAt,
        context.requestId,
        context.correlationId,
      ];
      expect(update).toHaveBeenNthCalledWith(1, expect.anything(), ...values);
      expect(update).toHaveBeenCalledTimes(2);
      expect(update.mock.calls[0]![0].join('')).toMatch(
        /INSERT INTO purchase_order_approval_decision/,
      );
      expect(update.mock.calls[1]![0].join('')).toMatch(/AND EXISTS/);
      update.mockClear().mockResolvedValueOnce(0);
      await expect(write()).rejects.toMatchObject(storageFailure);
      expect(update).toHaveBeenCalledTimes(1);
    },
  );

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
// The commit tests require the append-only decision table and guarded cursor
// transition. Never disable history guards or emulate these with test DDL.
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
      append: AppendApprovalEvidence | undefined,
      status: Transition['status'],
      patch: Partial<typeof target> = {},
      roles = [role] as string[],
      afterAudit?: () => Promise<void>,
    ): Promise<number> {
      const observed = { ...target, ...patch };
      const { actor, context } = caller(observed.authorityOrganizationId, ulid());
      const scope = { ...observed, roles, actor };
      return runWithContext({ ...context, roles }, () =>
        prisma.transaction(
          async (tx) => {
            const decidedAt = (await h.clock.now(tx)).toISOString();
            const transition = decision(scope, status, decidedAt);
            const changed = await createRecordApprovalDecision(append)(tx, scope, transition);
            if (changed === 1) {
              await createEnqueueDecisionAudit(h.api.app.get<ProcurementEnv>(ENV))(tx, {
                organizationId: scope.organizationId,
                rfqId: scope.rfqId,
                approvalId: scope.id,
                authorityOrganizationId: scope.authorityOrganizationId,
                stepOrder: scope.currentStepOrder,
                decision: transition.step.decision,
                actorId: actor.userId,
                decidedAt,
                requestId: context.requestId,
                correlationId: context.correlationId,
              });
              await afterAudit?.();
            }
            return changed;
          },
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
    const frozen = () =>
      prisma.client.$queryRaw`
        SELECT requester, terms, policy_snapshot, steps FROM purchase_order_approval_request
        WHERE organization_id=${organizationId} AND rfq_id=${rfqId} AND id=${approvalId}`;
    const evidence = () =>
      prisma.client.$queryRaw`
        SELECT step_order, decision, authority_organization_id, step_role, reason
        FROM purchase_order_approval_decision
        WHERE organization_id=${organizationId} AND rfq_id=${rfqId} AND approval_id=${approvalId}
        ORDER BY step_order`;
    const audits = async () =>
      (
        await h.events(organizationId, PROCUREMENT_APPROVAL_EVENTS.PURCHASE_ORDER_APPROVAL_ACTION)
      ).filter((event) => event.approvalId === approvalId && event.action === 'DECIDED');
    return { attempt, read, frozen, evidence, audits, target };
  }

  it('commits only the winning step, then accepts the last approval exactly once', async () => {
    const { attempt, read, frozen, evidence, audits, target } = await pending();
    const original = await frozen();
    const held = barrier();
    const first = attempt(undefined, 'PENDING', {}, [role], async () => {
      held.arrive();
      await held.wait;
    });
    await Promise.race([
      held.reached,
      first.then(() => {
        throw new Error('Missing audit');
      }),
    ]);
    const second = attempt(undefined, 'REJECTED').catch((error: unknown) => error);
    try {
      await waitForLockWaiter(
        h.api,
        /FROM purchase_order_approval_request AS r .*FOR UPDATE OF r/i,
      );
    } finally {
      held.release();
      await Promise.all([first, second]);
    }
    expect(await first).toBe(1);
    expect(await second).toBe(0);
    await expect(read()).resolves.toEqual([{ status: 'PENDING', current_step_order: 3 }]);
    const grant = {
      step_order: 1,
      authority_organization_id: target.authorityOrganizationId,
      step_role: role,
      decision: 'APPROVED',
      reason: 'نظر محرمانه',
    };
    await expect(evidence()).resolves.toEqual([grant]);
    const events = await audits();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ stepOrder: 1, decision: 'APPROVED' });
    expect(JSON.stringify(events)).not.toContain(grant.reason);

    const last = { currentStepOrder: 3 };
    await expect(attempt(undefined, 'APPROVED', last)).resolves.toBe(1);
    await expect(attempt(undefined, 'REJECTED', last)).resolves.toBe(0);
    await expect(read()).resolves.toEqual([{ status: 'APPROVED', current_step_order: null }]);
    await expect(evidence()).resolves.toEqual([grant, { ...grant, step_order: 3 }]);
    await expect(audits()).resolves.toHaveLength(2);
    await expect(frozen()).resolves.toEqual(original);
  });

  it('rolls back an orphaned decision and a consumed grant without an issued order', async () => {
    const { target, read, evidence, attempt, audits } = await pending();
    const { organizationId, rfqId, id, authorityOrganizationId } = target;
    const { actor, context } = caller(authorityOrganizationId, ulid());
    const db = h.api.prisma.client;
    // This row has a valid binding. The missing cursor advance is detected
    // at commit, after the append, and the entire write is rolled back.
    await expect(db.$executeRaw`
      INSERT INTO purchase_order_approval_decision
        (organization_id, rfq_id, approval_id, step_order, authority_organization_id,
         step_role, actor, decision, decided_at, request_id, correlation_id)
      VALUES (${organizationId}, ${rfqId}, ${id}, 1, ${authorityOrganizationId},
              ${role}, ${JSON.stringify(actor)}::jsonb, 'APPROVED', clock_timestamp(),
              ${context.requestId}, ${context.correlationId})
    `).rejects.toThrow('decision and cursor must commit together');
    await expect(read()).resolves.toEqual([{ status: 'PENDING', current_step_order: 1 }]);
    await expect(evidence()).resolves.toEqual([]);
    await expect(audits()).resolves.toEqual([]);
    await expect(attempt(undefined, 'PENDING')).resolves.toBe(1);
    await expect(attempt(undefined, 'APPROVED', { currentStepOrder: 3 })).resolves.toBe(1);
    const committed = await evidence();
    await expect(db.$executeRaw`
      UPDATE purchase_order_approval_request SET status='CONSUMED'
      WHERE organization_id=${organizationId} AND rfq_id=${rfqId} AND id=${id}
    `).rejects.toThrow('incomplete or inconsistent award');
    await expect(read()).resolves.toEqual([{ status: 'APPROVED', current_step_order: null }]);
    await expect(evidence()).resolves.toEqual(committed);
    await expect(audits()).resolves.toHaveLength(2);
  });

  it('rolls back evidence, cursor and outbox on audit failure and permits a retry', async () => {
    const { attempt, read, evidence, audits } = await pending();
    const failure = new Error('audit failed after enqueue');
    await expect(
      attempt(undefined, 'REJECTED', {}, [role], async () => {
        throw failure;
      }),
    ).rejects.toBe(failure);
    await expect(read()).resolves.toEqual([{ status: 'PENDING', current_step_order: 1 }]);
    await expect(evidence()).resolves.toEqual([]);
    await expect(audits()).resolves.toEqual([]);
    await expect(attempt(undefined, 'REJECTED')).resolves.toBe(1);
    await expect(read()).resolves.toEqual([{ status: 'REJECTED', current_step_order: null }]);
    await expect(evidence()).resolves.toEqual([
      expect.objectContaining({ step_order: 1, decision: 'REJECTED' }),
    ]);
    await expect(audits()).resolves.toHaveLength(1);
  });

  it('rejects direct advances, frozen price edits and mutation of committed evidence', async () => {
    const { attempt, frozen, evidence, target } = await pending();
    const { organizationId, rfqId, id } = target;
    const db = h.api.prisma.client;
    const protectedRow = /Code: `(?:23514|42501)`/;
    const original = await frozen();
    await expect(db.$executeRaw`
      UPDATE purchase_order_approval_request SET current_step_order=3
      WHERE organization_id=${organizationId} AND rfq_id=${rfqId} AND id=${id}
    `).rejects.toThrow(protectedRow);
    await expect(db.$executeRaw`
      UPDATE purchase_order_approval_request SET status='REJECTED', current_step_order=NULL
      WHERE organization_id=${organizationId} AND rfq_id=${rfqId} AND id=${id}
    `).rejects.toThrow(protectedRow);
    await expect(attempt(undefined, 'PENDING')).resolves.toBe(1);
    const committed = await evidence();
    // The first grant cannot stand in for the final grant.
    await expect(db.$executeRaw`
      UPDATE purchase_order_approval_request SET status='APPROVED', current_step_order=NULL
      WHERE organization_id=${organizationId} AND rfq_id=${rfqId} AND id=${id}
    `).rejects.toThrow(protectedRow);
    // Exercise the database boundary directly, without the adapter's scoped lock.
    const foreign = (await pending()).target;
    for (const [buyer, rfq, ordinal, violation] of [
      [organizationId, rfqId, 1, /Code: `(?:23505|23514|42501)`/],
      [foreign.organizationId, rfqId, 3, /Code: `(?:23503|23514|42501)`/],
      [organizationId, foreign.rfqId, 3, /Code: `(?:23503|23514|42501)`/],
    ] as const) {
      const { actor, context } = caller(target.authorityOrganizationId, ulid());
      await expect(db.$executeRaw`
        INSERT INTO purchase_order_approval_decision
          (organization_id, rfq_id, approval_id, step_order, authority_organization_id,
           step_role, actor, decision, reason, decided_at, request_id, correlation_id)
        SELECT ${buyer}, ${rfq}, approval_id, ${ordinal}::int, authority_organization_id,
               step_role, ${JSON.stringify(actor)}::jsonb, decision, reason, decided_at,
               ${context.requestId}, ${context.correlationId}
        FROM purchase_order_approval_decision
        WHERE organization_id=${organizationId} AND rfq_id=${rfqId} AND approval_id=${id} AND step_order=1
      `).rejects.toThrow(violation);
    }
    await expect(db.$executeRaw`
      UPDATE purchase_order_approval_request SET terms=jsonb_set(terms, '{amountMinor}', '"1"'::jsonb)
      WHERE organization_id=${organizationId} AND rfq_id=${rfqId} AND id=${id}
    `).rejects.toThrow(protectedRow);
    await expect(db.$executeRaw`
      UPDATE purchase_order_approval_decision SET reason=NULL
      WHERE organization_id=${organizationId} AND rfq_id=${rfqId} AND approval_id=${id} AND step_order=1
    `).rejects.toThrow(protectedRow);
    await expect(db.$executeRaw`
      DELETE FROM purchase_order_approval_decision
      WHERE organization_id=${organizationId} AND rfq_id=${rfqId} AND approval_id=${id} AND step_order=1
    `).rejects.toThrow(protectedRow);
    await expect(frozen()).resolves.toEqual(original);
    await expect(evidence()).resolves.toEqual(committed);
  });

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
