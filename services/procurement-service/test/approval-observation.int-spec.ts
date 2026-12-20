import { createHash, randomUUID } from 'node:crypto';
import { PROCUREMENT_APPROVAL_EVENTS, quotationSubmittedPayloadSchema } from '@rasta/contracts';
import { runWithContext, type RequestContext } from '@rasta/nest-common';
import { expectNotDisclosed } from '@rasta/testing';
import http from 'supertest';
import { ulid } from 'ulid';
import type { ProcurementEnv } from '../src/config/env';
import { WORKFLOW } from '../src/policy/policy.state-machine';
import type { ExtendedPrismaClient } from '../src/prisma/prisma.service';
import { createEnqueueDecisionAudit } from '../src/purchase-order/approval-decision-audit';
import { createRecordApprovalDecision } from '../src/purchase-order/approval-decision-store';
import type { ApprovalObservationRepository } from '../src/purchase-order/approval-observation';
import { createApprovalObservationRepository } from '../src/purchase-order/approval-observation.repository';
import { recordApprovalRequest } from '../src/purchase-order/approval-request';
import { createEnqueueRequestAudit } from '../src/purchase-order/approval-request-audit';
import type { ApprovalDetail } from '../src/purchase-order/approver-inbox';
import { rfqViewSchema } from '../src/rfq/dto';
import { ENV } from '../src/tokens';
import { actor, key } from './api-helpers';
import { newOrganizationId } from './helpers';
import { HOUR, startRfqApi, type RfqHarness } from './rfq-helpers';

type Scope = Parameters<ApprovalObservationRepository['read']>[0];
const reviewer = { userId: 'USR_APPROVER', issuer: 'issuer', subject: 'approver' };
const authorityOrganizationId = newOrganizationId();
const step = { authorityOrganizationId, role: 'UNION_ADMIN', stepOrder: 1 } as const;
const unitPriceMinor = '9007199254740993';

function context(scope: Scope): RequestContext {
  const { userId, issuer, subject } = scope.actor;
  if (!issuer || !subject) throw new Error('Missing reviewer identity');
  return {
    userId,
    issuer,
    subject,
    organizationId: scope.authorityOrganizationId,
    organizationIds: [scope.authorityOrganizationId],
    roles: [...scope.roles],
    authType: 'USER',
    platformUserId: true,
    requestId: randomUUID(),
    correlationId: randomUUID(),
    startedAt: 0,
  };
}

function binding(id: string): Scope {
  return { id, key: key(), actor: reviewer, roles: [step.role], authorityOrganizationId };
}

function reviewedTerms(
  organizationId: string,
  rfqId: string,
  supplierOrganizationId: string,
  quotationId: string,
  revision: number,
  quantity: number,
): ApprovalDetail['terms'] {
  return {
    organizationId,
    rfqId,
    quotationId,
    supplierOrganizationId,
    revision,
    quantity,
    rfqVersion: 4,
    matrixDigest: 'a'.repeat(64),
    rank: 1,
    tied: false,
    justification: null,
    unitPriceMinor,
    amountMinor: (BigInt(unitPriceMinor) * BigInt(quantity)).toString(),
  };
}

function fixture() {
  const scope = binding('POA_' + ulid());
  const caller = context(scope);
  const terms = reviewedTerms(
    newOrganizationId(),
    'RFQ_' + ulid(),
    newOrganizationId(),
    'QOT_' + ulid(),
    1,
    3,
  );
  const detail = { approvalId: scope.id, currentStepOrder: step.stepOrder, terms };
  const { organizationId, rfqId } = terms;
  const request = { id: scope.id, organizationId, rfqId, terms, step };
  const row = { request, actor: reviewer, roles: scope.roles, termsHash: 'b'.repeat(64) };
  const query = jest.fn();
  const write = jest.fn().mockResolvedValue(1);
  const client = { $queryRaw: query, $executeRaw: write } as unknown as ExtendedPrismaClient;
  const repo = createApprovalObservationRepository({ client });
  const append = (input = scope, reviewed: ApprovalDetail = detail, audit = caller) =>
    runWithContext(caller, () => repo.appendOnce(client, input, reviewed, audit));
  const read = (input = scope) => runWithContext(caller, () => repo.read(input));
  return { scope, caller, detail, row, query, write, append, read };
}

describe('observation guards', () => {
  it('refuses substituted signed claims and trace IDs before looking up a buyer', async () => {
    const { scope, caller, detail, query, write, append, read } = fixture();
    for (const change of [
      { authorityOrganizationId: newOrganizationId() },
      { roles: ['ORGANIZATION_ADMIN', step.role] },
      { actor: { ...reviewer, issuer: 'other' } },
      { actor: { ...reviewer, subject: 'other' } },
      { actor: { ...reviewer, userId: 'USR_OTHER' } },
    ]) {
      const changed = { ...scope, ...change };
      await expect(append(changed)).resolves.toEqual([]);
      await expect(read(changed)).resolves.toEqual([]);
    }
    await expect(append(scope, detail, context(scope))).resolves.toEqual([]);
    await expect(append(scope, { ...detail, approvalId: caller.requestId })).resolves.toEqual([]);
    expect(query).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
  });

  it('locks the RFQ before the request, persists digests and recovers by the observed ordinal', async () => {
    const { scope, row, detail, query, write, append, read } = fixture();
    query.mockResolvedValueOnce([{ id: detail.terms.rfqId }]).mockResolvedValue([row]);
    const expected = [{ scope, detail, request: row.request }];
    await expect(append()).resolves.toEqual(expected);
    await expect(read()).resolves.toEqual(expected);
    const sql = query.mock.calls.map(([parts]: [TemplateStringsArray]) => parts.join('?'));
    expect(sql[0]).toMatch(/FROM rfq .*organization_id[\s\S]*FOR UPDATE/);
    expect(sql[1]).toMatch(/current_step_order[\s\S]*FOR UPDATE OF r/);
    expect(sql[3]).toContain('to_jsonb(o.step_order)');
    expect(sql[3]).toMatch(
      /JOIN rfq f[\s\S]*JOIN purchase_order_approval_request r[\s\S]*FOR SHARE OF f, r/,
    );
    expect(sql[3]).not.toMatch(/current_step_order|PENDING/);
    expect(sql[3]).toContain('r.organization_id = o.organization_id');
    expect(sql[3]).toContain('r.id = o.approval_id AND r.rfq_id = o.rfq_id');
    expect(write).toHaveBeenCalledTimes(1);
    const [insert] = write.mock.calls[0] as [TemplateStringsArray, ...unknown[]];
    expect(insert.join('?')).toContain('ON CONFLICT (approval_id, key_hash) DO NOTHING');
    expect(write.mock.calls[0]).toContain(createHash('sha256').update(scope.key).digest('hex'));
    expectNotDisclosed(write.mock.calls, [unitPriceMinor]);
    expectNotDisclosed([query.mock.calls, write.mock.calls], [scope.key]);
  });

  it('rejects stale RFQs, ambiguous steps, changed terms and inconsistent bigint totals before insertion', async () => {
    const { row, detail, query, write, append } = fixture();
    const rfq = [{ id: detail.terms.rfqId }];
    query.mockResolvedValueOnce([]);
    await expect(append()).resolves.toEqual([]);
    for (const rows of [
      [],
      [row, row],
      [{ ...row, request: { ...row.request, step: { ...step, stepOrder: 2 } } }],
    ]) {
      query.mockResolvedValueOnce(rfq).mockResolvedValueOnce(rows);
      await expect(append()).resolves.toEqual([]);
    }
    for (const terms of [
      { ...detail.terms, rank: 2 },
      { ...detail.terms, amountMinor: '1' },
    ]) {
      query
        .mockResolvedValueOnce(rfq)
        .mockResolvedValueOnce([{ ...row, request: { ...row.request, terms } }]);
      await expect(
        append(undefined, terms.rank === 2 ? detail : { ...detail, terms }),
      ).resolves.toEqual([]);
    }
    expect(write).not.toHaveBeenCalled();
  });

  it('returns an identical winner on retry and aborts a new insert if the audit cannot be recovered', async () => {
    const { scope, row, detail, query, write, append } = fixture();
    const rfq = [{ id: detail.terms.rfqId }];
    query.mockResolvedValueOnce(rfq).mockResolvedValueOnce([row]).mockResolvedValueOnce([row]);
    write.mockResolvedValueOnce(0);
    await expect(append()).resolves.toEqual([{ scope, detail, request: row.request }]);
    query.mockResolvedValueOnce(rfq).mockResolvedValueOnce([row]).mockResolvedValueOnce([]);
    await expect(append()).rejects.toThrow('Could not record approval observation');
  });

  it('never replaces or discloses a conflicting winner and sanitizes storage errors', async () => {
    const { row, detail, query, write, append, read } = fixture();
    query
      .mockResolvedValueOnce([{ id: detail.terms.rfqId }])
      .mockResolvedValueOnce([row])
      .mockResolvedValueOnce([{ ...row, actor: { ...reviewer, subject: 'other' } }]);
    write.mockResolvedValueOnce(0);
    await expect(append()).resolves.toEqual([]);
    expect(write).toHaveBeenCalledTimes(1);
    query.mockRejectedValueOnce(new Error(unitPriceMinor));
    await expect(read()).rejects.toThrow('Could not read approval observation');
  });
});

// Both submission and closure are guarded by the database's own clock.
const SUBMISSION_WINDOW_MS = 5000;
const POLL_MS = 50;
const nextStepOrder = 2;
const protectedHistory = /Code: `(?:23514|42501)`/;

async function pending(h: RfqHarness): Promise<ApprovalDetail> {
  const { prisma, app } = h.api;
  const now = (): Promise<Date> => h.clock.now(prisma.client);
  h.clock.set(null);
  const started = await now();
  // Fresh buyer outside shared cleanup: guarded snapshots retain the quotation.
  const { organizationId, aggregation } = await h.readyAggregation(
    newOrganizationId(),
    new Date(started.getTime() - 13 * HOUR),
  );
  h.clock.set(null);
  const deadline = new Date((await now()).getTime() + SUBMISSION_WINDOW_MS);
  const body = h.issueBody(aggregation, { quotationClosingAt: deadline.toISOString() });
  // Issue one hour before the database clock, matching the RFQ deadline fixture.
  h.clock.set(new Date(started.getTime() - HOUR));
  const { id: rfqId, totalQuantity } = rfqViewSchema.parse(
    (await h.admin(organizationId).issueRfq(aggregation.id, body).expect(201)).body,
  );
  h.clock.set(null);
  const [supplier] = body.invitedSupplierOrganizationIds;
  if (!supplier) throw new Error('Missing invited supplier');
  await http(app.getHttpServer())
    .put('/v1/rfqs/' + rfqId + '/quotations/mine')
    .set('authorization', 'Bearer ' + actor(supplier, ['SUPPLIER']))
    .set('idempotency-key', key())
    .send({
      content: {
        unitPriceMinor,
        answers: [
          { criterionCode: 'PRICE', answer: 'پاسخ محرمانه' },
          { criterionCode: 'ISO', answer: 'بله' },
        ],
      },
    })
    .expect(200);
  const { quotationId, revision } = quotationSubmittedPayloadSchema.parse(
    (await h.events(organizationId, 'QUOTATION_SUBMITTED')).find((event) => event.rfqId === rfqId),
  );
  while ((await now()) < deadline) await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  await h.admin(organizationId).closeRfq(rfqId).expect(200);
  const terms = reviewedTerms(
    organizationId,
    rfqId,
    supplier,
    quotationId,
    revision,
    totalQuantity,
  );
  const first = { ...step, label: 'بررسی سفارش' };
  const steps = [
    first,
    { ...first, stepOrder: nextStepOrder, role: 'ORGANIZATION_ADMIN' },
  ] as const;
  const policy = {
    organizationId,
    workflowKey: WORKFLOW,
    policyVersion: 1,
    hierarchyVersion: 1,
    policyId: 'POP_' + ulid(),
    steps,
  } as const;
  const buyer: RequestContext = {
    ...context(binding('POA_' + ulid())),
    userId: 'USR_SELECTOR',
    subject: 'selector',
    organizationId,
    organizationIds: [organizationId],
    roles: ['ORGANIZATION_ADMIN'],
  };
  const { approvalId } = await runWithContext(buyer, () =>
    prisma.transaction(async (tx) => {
      for (const status of ['EVALUATING', 'EVALUATED']) {
        expect(
          await tx.$executeRaw`UPDATE rfq SET status = ${status}, version = version + 1,
        updated_at = clock_timestamp() WHERE organization_id = ${organizationId} AND id = ${rfqId}`,
        ).toBe(1);
      }
      return recordApprovalRequest(
        tx,
        { terms, policy, steps },
        {
          clock: h.clock,
          enqueueAudit: createEnqueueRequestAudit(app.get<ProcurementEnv>(ENV)),
        },
      );
    }),
  );
  return { approvalId, terms, currentStepOrder: step.stepOrder };
}

describe('PostgreSQL approval observations', () => {
  let h: RfqHarness;
  beforeAll(async () => {
    h = await startRfqApi();
  });
  afterAll(async () => {
    await h?.close();
  });

  it('rolls back with the caller, serializes retries into one immutable audit and refuses rebinding', async () => {
    const detail = await pending(h);
    const { approvalId, terms } = detail;
    const { prisma } = h.api;
    const repo = createApprovalObservationRepository(prisma);
    const scope = binding(approvalId);
    const save = (input: Scope, caller = context(input), reviewed = detail) =>
      runWithContext(caller, () =>
        prisma.transaction((tx) => repo.appendOnce(tx, input, reviewed, caller)),
      );
    const read = (input: Scope) => runWithContext(context(input), () => repo.read(input));
    const rollback = context(scope);
    await expect(
      runWithContext(rollback, () =>
        prisma.transaction(async (tx) => {
          expect(await repo.appendOnce(tx, scope, detail, rollback)).toHaveLength(1);
          throw new Error('test rollback');
        }),
      ),
    ).rejects.toThrow('test rollback');
    await expect(read(scope)).resolves.toEqual([]);

    const callers = [context(scope), context(scope), context(scope)];
    const results = await Promise.all(callers.map((caller) => save(scope, caller)));
    const expected = [
      {
        scope,
        detail,
        request: {
          id: approvalId,
          organizationId: terms.organizationId,
          rfqId: terms.rfqId,
          terms,
          step,
        },
      },
    ];
    for (const result of results) expect(result).toEqual(expected);
    const audits = () => prisma.client.$queryRaw<
      { requestId: string; correlationId: string; observedAt: Date }[]
    >`
      SELECT request_id AS "requestId", correlation_id AS "correlationId", observed_at AS "observedAt"
      FROM purchase_order_approval_observation WHERE organization_id = ${terms.organizationId}
        AND rfq_id = ${terms.rfqId} AND approval_id = ${approvalId}`;
    const original = await audits();
    expect(original).toHaveLength(1);
    const winner = callers.find((c) => c.requestId === original[0]?.requestId);
    expect(winner).toBeDefined();
    expect(original[0]?.correlationId).toBe(winner?.correlationId);
    expect(original[0]?.observedAt).toBeInstanceOf(Date);

    // Probe the database independently of appendOnce's validation and ON CONFLICT.
    const db = prisma.client;
    const copy = (buyer: string, rfq: string, reviewKey: string) => db.$executeRaw`
      INSERT INTO purchase_order_approval_observation
        (organization_id, rfq_id, approval_id, key_hash, authority_organization_id,
         actor, roles, step_order, step_role, terms_hash, observed_at, request_id, correlation_id)
      SELECT ${buyer}, ${rfq}, approval_id, ${createHash('sha256').update(reviewKey).digest('hex')},
        authority_organization_id, actor, roles, step_order, step_role, terms_hash,
        clock_timestamp(), ${randomUUID()}, ${randomUUID()}
      FROM purchase_order_approval_observation
      WHERE organization_id = ${terms.organizationId} AND rfq_id = ${terms.rfqId}
        AND approval_id = ${approvalId}`;
    await expect(copy(terms.organizationId, terms.rfqId, scope.key)).rejects.toThrow(
      /Code: `23505`/,
    );
    await expect(copy(newOrganizationId(), terms.rfqId, key())).rejects.toThrow(/Code: `23503`/);
    await expect(copy(terms.organizationId, 'RFQ_' + ulid(), key())).rejects.toThrow(
      /Code: `23503`/,
    );
    await expect(db.$executeRaw`
      UPDATE purchase_order_approval_observation SET request_id = ${randomUUID()}
      WHERE organization_id = ${terms.organizationId} AND rfq_id = ${terms.rfqId}
        AND approval_id = ${approvalId}`).rejects.toThrow(protectedHistory);
    await expect(db.$executeRaw`
      DELETE FROM purchase_order_approval_observation
      WHERE organization_id = ${terms.organizationId} AND rfq_id = ${terms.rfqId}
        AND approval_id = ${approvalId}`).rejects.toThrow(protectedHistory);

    for (const changed of [
      { ...scope, actor: { ...reviewer, userId: 'USR_OTHER' } },
      { ...scope, actor: { ...reviewer, subject: 'other' } },
      { ...scope, actor: { ...reviewer, issuer: 'other' } },
      { ...scope, authorityOrganizationId: newOrganizationId() },
      { ...scope, roles: ['ORGANIZATION_ADMIN', step.role] },
    ]) {
      await expect(read(changed)).resolves.toEqual([]);
      await expect(save(changed)).resolves.toEqual([]);
    }
    const unused = { ...scope, key: key() };
    for (const change of [
      { matrixDigest: 'c'.repeat(64) },
      { organizationId: newOrganizationId() },
      { unitPriceMinor: '1', amountMinor: String(terms.quantity) },
    ]) {
      for (const attempt of [scope, unused]) {
        await expect(
          save(attempt, context(attempt), { ...detail, terms: { ...terms, ...change } }),
        ).resolves.toEqual([]);
      }
    }
    await expect(read(unused)).resolves.toEqual([]);
    await expect(read(scope)).resolves.toEqual(expected);
    await expect(audits()).resolves.toEqual(original);
  });

  it('rejects direct advancement and replays only the original review after a recorded decision', async () => {
    const detail = await pending(h);
    const { approvalId, terms } = detail;
    const { prisma } = h.api;
    const repo = createApprovalObservationRepository(prisma);
    const scope = binding(approvalId);
    const caller = context(scope);
    await runWithContext(caller, async () => {
      const original = await prisma.transaction((tx) => repo.appendOnce(tx, scope, detail, caller));
      expect(original).toHaveLength(1);
      await expect(prisma.client.$executeRaw`UPDATE purchase_order_approval_request
        SET current_step_order = ${nextStepOrder} WHERE organization_id = ${terms.organizationId}
        AND rfq_id = ${terms.rfqId} AND id = ${approvalId} AND status = 'PENDING'
        AND current_step_order = ${step.stepOrder}`).rejects.toThrow(protectedHistory);

      const { organizationId, rfqId } = terms;
      const decisionCaller = context(scope);
      const record = createRecordApprovalDecision();
      const enqueue = createEnqueueDecisionAudit(h.api.app.get<ProcurementEnv>(ENV));
      await runWithContext(decisionCaller, () =>
        prisma.transaction(async (tx) => {
          const locked = await tx.$queryRaw<{ id: string }[]>`
            SELECT id FROM rfq WHERE organization_id = ${organizationId} AND id = ${rfqId}
              AND status = 'EVALUATED' AND version = ${terms.rfqVersion} FOR UPDATE`;
          expect(locked).toEqual([{ id: rfqId }]);
          const decidedAt = (await h.clock.now(tx)).toISOString();
          const target = {
            id: approvalId,
            organizationId,
            rfqId,
            authorityOrganizationId,
            roles: scope.roles,
            actor: scope.actor,
            currentStepOrder: detail.currentStepOrder,
          };
          const decision = { stepOrder: step.stepOrder, decision: 'APPROVED', decidedAt } as const;
          const changed = await record(tx, target, {
            status: 'PENDING',
            currentStepOrder: nextStepOrder,
            step: { ...decision, actor: scope.actor, reason: null },
          });
          expect(changed).toBe(1);
          await enqueue(tx, {
            ...decision,
            organizationId,
            rfqId,
            approvalId,
            authorityOrganizationId,
            actorId: scope.actor.userId,
            requestId: decisionCaller.requestId,
            correlationId: decisionCaller.correlationId,
          });
        }),
      );
      await expect(prisma.client.$queryRaw`
        SELECT r.current_step_order, d.decision
        FROM purchase_order_approval_request r
        JOIN purchase_order_approval_decision d ON d.organization_id = r.organization_id
          AND d.rfq_id = r.rfq_id AND d.approval_id = r.id
        WHERE r.organization_id = ${organizationId} AND r.rfq_id = ${rfqId}
          AND r.id = ${approvalId} AND r.status = 'PENDING' AND d.step_order = ${step.stepOrder}
          AND d.request_id = ${decisionCaller.requestId}`).resolves.toEqual([
        { current_step_order: nextStepOrder, decision: 'APPROVED' },
      ]);
      const events = await h.events(
        organizationId,
        PROCUREMENT_APPROVAL_EVENTS.PURCHASE_ORDER_APPROVAL_ACTION,
      );
      expect(events.filter((event) => event.action === 'DECIDED')).toEqual([
        expect.objectContaining({
          approvalId,
          rfqId,
          stepOrder: step.stepOrder,
          decision: 'APPROVED',
          requestId: decisionCaller.requestId,
        }),
      ]);
      await expect(repo.read(scope)).resolves.toEqual(original);
      await expect(
        prisma.transaction((tx) => repo.appendOnce(tx, { ...scope, key: key() }, detail, caller)),
      ).resolves.toEqual([]);
    });
  });
});
